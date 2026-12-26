const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { execSync } = require("child_process");
const { EventEmitter } = require("events");
const { app, safeStorage } = require("electron");

const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days offline grace for already-activated devices
const DEFAULT_SERVER_URL = "https://daily-campfire-relatable.ngrok-free.dev";
let _cachedHwid = null;

function computeHwidHash() {
  if (_cachedHwid) return _cachedHwid;
  let machineGuid = "";
  try {
    if (process.platform === "win32") {
      const out = execSync(
        'reg query "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
        { encoding: "utf8", windowsHide: true, timeout: 2500 }
      );
      const m = out.match(/MachineGuid\s+REG_SZ\s+([a-fA-F0-9-]+)/);
      if (m) machineGuid = m[1].trim().toLowerCase();
    } else if (process.platform === "darwin") {
      const out = execSync("ioreg -rd1 -c IOPlatformExpertDevice", {
        encoding: "utf8",
        timeout: 2500,
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([a-fA-F0-9-]+)"/);
      if (m) machineGuid = m[1].trim().toLowerCase();
    } else {
      for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (fs.existsSync(p)) {
          machineGuid = fs.readFileSync(p, "utf8").trim().toLowerCase();
          if (machineGuid) break;
        }
      }
    }
  } catch {}

  const raw = [
    machineGuid || os.hostname(),
    os.platform(),
    os.arch(),
    (os.cpus()[0] && os.cpus()[0].model) || "",
    "teacher-pet-v2-hwid",
  ].join("|");

  _cachedHwid = crypto.createHash("sha256").update(raw).digest("hex");
  return _cachedHwid;
}

function httpJson(urlStr, { method = "POST", headers = {}, body = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === "https:" ? https : http;
      const payload = body !== null ? JSON.stringify(body) : null;
      const reqHeaders = {
        Accept: "application/json",
        "ngrok-skip-browser-warning": "1",
        ...headers,
      };
      if (payload !== null) {
        reqHeaders["Content-Type"] = "application/json";
        reqHeaders["Content-Length"] = Buffer.byteLength(payload);
      }

      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method,
          headers: reqHeaders,
          timeout: timeoutMs,
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            let data = null;
            try { data = JSON.parse(raw); } catch { data = { detail: raw }; }
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
          });
        }
      );
      req.on("error", () => resolve({ ok: false, status: 0, data: { detail: "Chưa kết nối được máy chủ xác thực. Kiểm tra lại mạng Internet rồi thử lại." } }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, status: 0, data: { detail: "Máy chủ phản hồi chậm. Kiểm tra lại mạng Internet rồi thử lại." } });
      });
      if (payload !== null) req.write(payload);
      req.end();
    } catch (err) {
      resolve({ ok: false, status: 0, data: { detail: err.message } });
    }
  });
}

class AuthManager extends EventEmitter {
  constructor(assistantDir, serverUrl = "") {
    super();
    this.assistantDir = assistantDir;
    this.vaultPath = path.join(assistantDir, "auth.dat");
    this.serverUrl = (process.env.TEACHER_PET_SERVER_URL || serverUrl || DEFAULT_SERVER_URL).trim().replace(/\/+$/, "");
    this.hwidHash = computeHwidHash();
    this.deviceName = os.hostname();
    this.appVersion = app.getVersion ? app.getVersion() : "0.2.0";

    this.accessToken = null;
    this.refreshToken = null;
    this.entitlements = null;
    this.lastVerifiedAt = 0;
    this.offlineGraceActive = false;
    this.lastError = "";
    this.heartbeatTimer = null;

    this.loadVault();
  }

  isEnforced() {
    return Boolean(this.serverUrl);
  }

  setServerUrl(url) {
    const clean = (url || "").trim().replace(/\/+$/, "");
    if (clean !== this.serverUrl) {
      this.serverUrl = clean;
      this.lastError = "";
      this.emitState();
      if (this.serverUrl && this.refreshToken) {
        this.heartbeat();
      }
    }
  }

  _macVaultKey() {
    return crypto.createHash("sha256").update(`${this.hwidHash}|eduagent-mac-vault-v1`).digest();
  }

  _encryptMacVault(jsonStr) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this._macVaultKey(), iv);
    const enc = Buffer.concat([cipher.update(jsonStr, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from("EAV1", "ascii"), iv, tag, enc]);
  }

  _decryptMacVault(rawBuf) {
    if (!rawBuf || rawBuf.length < 32 || rawBuf.subarray(0, 4).toString("ascii") !== "EAV1") {
      throw new Error("Invalid mac vault header");
    }
    const iv = rawBuf.subarray(4, 16);
    const tag = rawBuf.subarray(16, 32);
    const enc = rawBuf.subarray(32);
    const decipher = crypto.createDecipheriv("aes-256-gcm", this._macVaultKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  }

  loadVault() {
    try {
      if (!fs.existsSync(this.vaultPath)) return;
      const rawBuf = fs.readFileSync(this.vaultPath);
      let jsonStr = "";
      if (process.platform === "darwin") {
        // Use hardware-bound AES-256-GCM on macOS to avoid ad-hoc Keychain password loops
        jsonStr = this._decryptMacVault(rawBuf);
      } else if (safeStorage && safeStorage.isEncryptionAvailable()) {
        jsonStr = safeStorage.decryptString(rawBuf);
      } else {
        jsonStr = rawBuf.toString("utf8");
      }
      const saved = JSON.parse(jsonStr);
      this.accessToken = saved.accessToken || null;
      this.refreshToken = saved.refreshToken || null;
      this.entitlements = saved.entitlements || null;
      this.lastVerifiedAt = Number(saved.lastVerifiedAt) || (this.accessToken ? Date.now() : 0);
    } catch {
      // Corrupted or copied from another machine (DPAPI/GCM decryption rejected) -> wipe cleanly
      this.clearVault();
    }
  }

  saveVault() {
    try {
      fs.mkdirSync(this.assistantDir, { recursive: true });
      const payload = JSON.stringify({
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        entitlements: this.entitlements,
        lastVerifiedAt: this.lastVerifiedAt || Date.now(),
      });
      if (process.platform === "darwin") {
        fs.writeFileSync(this.vaultPath, this._encryptMacVault(payload));
      } else if (safeStorage && safeStorage.isEncryptionAvailable()) {
        fs.writeFileSync(this.vaultPath, safeStorage.encryptString(payload));
      } else {
        fs.writeFileSync(this.vaultPath, payload, "utf8");
      }
    } catch {}
  }

  clearVault() {
    this.accessToken = null;
    this.refreshToken = null;
    this.entitlements = null;
    this.lastVerifiedAt = 0;
    this.offlineGraceActive = false;
    try { if (fs.existsSync(this.vaultPath)) fs.unlinkSync(this.vaultPath); } catch {}
  }

  isWithinOfflineGrace() {
    if (!this.accessToken || !this.entitlements || this.entitlements.status !== "active") return false;
    if (this.entitlements.expires_at) {
      const expMs = new Date(this.entitlements.expires_at).getTime();
      if (Number.isFinite(expMs) && Date.now() > expMs) return false;
    }
    if (!this.lastVerifiedAt) return false;
    return Date.now() - this.lastVerifiedAt <= OFFLINE_GRACE_MS;
  }

  getState() {
    const graceRemainingMs = this.lastVerifiedAt ? Math.max(0, OFFLINE_GRACE_MS - (Date.now() - this.lastVerifiedAt)) : 0;
    const hasValidVault = Boolean(this.accessToken && this.entitlements && this.entitlements.status === "active");
    const activated = !this.isEnforced() || (hasValidVault && (!this.offlineGraceActive || this.isWithinOfflineGrace()));
    return {
      enforced: this.isEnforced(),
      activated,
      offlineGrace: this.offlineGraceActive,
      graceDaysLeft: Math.ceil(graceRemainingMs / (24 * 60 * 60 * 1000)),
      hwidShort: this.hwidHash.slice(0, 10),
      entitlements: this.entitlements,
      lastError: this.lastError,
    };
  }

  emitState() {
    this.emit("auth-updated", this.getState());
  }

  startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.isEnforced() && this.refreshToken) {
      this.heartbeat();
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.isEnforced() && (this.accessToken || this.refreshToken)) {
        this.heartbeat();
      }
    }, 15 * 60 * 1000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async activate({ serverUrl, licenseKey, loginId, password }) {
    if (serverUrl !== undefined) this.setServerUrl(serverUrl);
    if (!this.serverUrl) {
      return { ok: false, error: "Chưa nhập địa chỉ máy chủ Control Plane" };
    }
    const res = await httpJson(`${this.serverUrl}/v1/auth/activate`, {
      method: "POST",
      body: {
        license_key: licenseKey || null,
        login_id: loginId || null,
        password: password || null,
        hwid_hash: this.hwidHash,
        device_name: this.deviceName,
        app_version: this.appVersion,
      },
    });
    if (!res.ok) {
      this.lastError = res.data?.detail || "Kích hoạt thất bại";
      this.emitState();
      return { ok: false, error: this.lastError, state: this.getState() };
    }
    this.accessToken = res.data.access_token;
    this.refreshToken = res.data.refresh_token;
    this.entitlements = res.data.entitlements;
    this.lastVerifiedAt = Date.now();
    this.offlineGraceActive = false;
    this.lastError = "";
    this.saveVault();
    this.emitState();
    return { ok: true, state: this.getState() };
  }

  async refresh() {
    if (!this.serverUrl || !this.refreshToken) return false;
    const res = await httpJson(`${this.serverUrl}/v1/auth/refresh`, {
      method: "POST",
      body: {
        refresh_token: this.refreshToken,
        hwid_hash: this.hwidHash,
        device_name: this.deviceName,
        app_version: this.appVersion,
      },
    });
    if (res.ok && res.data?.access_token) {
      this.accessToken = res.data.access_token;
      this.refreshToken = res.data.refresh_token || this.refreshToken;
      this.entitlements = res.data.entitlements || this.entitlements;
      this.lastVerifiedAt = Date.now();
      this.offlineGraceActive = false;
      this.lastError = "";
      this.saveVault();
      this.emitState();
      return true;
    }
    if (res.status === 401 || res.status === 403) {
      this.clearVault();
      this.lastError = res.data?.detail || "Tài khoản đã bị khóa hoặc hết hạn";
      this.emitState();
    } else if (res.status === 0 && this.isWithinOfflineGrace()) {
      this.offlineGraceActive = true;
      this.emitState();
    }
    return false;
  }

  async heartbeat() {
    if (!this.isEnforced()) return this.getState();
    if (!this.accessToken) {
      if (this.refreshToken) await this.refresh();
      return this.getState();
    }
    let res = await httpJson(`${this.serverUrl}/v1/auth/heartbeat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.accessToken}` },
      body: {
        device_name: this.deviceName,
        app_version: this.appVersion,
      },
    });
    if (res.status === 401 && this.refreshToken) {
      const ok = await this.refresh();
      if (ok) return this.getState();
    }
    if (res.ok && res.data?.entitlements) {
      this.entitlements = res.data.entitlements;
      this.lastVerifiedAt = Date.now();
      this.offlineGraceActive = false;
      this.lastError = "";
      this.saveVault();
      this.emitState();
    } else if (res.status === 403) {
      this.clearVault();
      this.lastError = res.data?.detail || "Quyền truy cập đã bị thu hồi";
      this.emitState();
    } else if (res.status === 0) {
      if (this.isWithinOfflineGrace()) {
        this.offlineGraceActive = true;
        this.lastError = "";
      } else {
        this.offlineGraceActive = true;
        this.lastError = "Đã quá 7 ngày chưa đồng bộ máy chủ. Vui lòng kết nối Internet rồi thử lại.";
      }
      this.emitState();
    }
    return this.getState();
  }

  async authorizeRun(feature = "chat", model = null) {
    if (!this.isEnforced()) return { allowed: true };
    if (!this.accessToken && this.refreshToken) {
      await this.refresh();
    }
    if (!this.accessToken) {
      return { allowed: false, reason: "Vui lòng nhập mã kích hoạt hoặc đăng nhập tài khoản." };
    }

    let res = await httpJson(`${this.serverUrl}/v1/auth/check-run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.accessToken}` },
      body: { feature, model, hwid_hash: this.hwidHash },
    });

    if (res.status === 401 && this.refreshToken) {
      const refreshed = await this.refresh();
      if (refreshed) {
        res = await httpJson(`${this.serverUrl}/v1/auth/check-run`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.accessToken}` },
          body: { feature, model, hwid_hash: this.hwidHash },
        });
      }
    }

    if (res.ok && res.data?.allowed) {
      if (res.data.entitlements) {
        this.entitlements = res.data.entitlements;
      }
      this.lastVerifiedAt = Date.now();
      this.offlineGraceActive = false;
      this.lastError = "";
      this.saveVault();
      this.emitState();
      return { allowed: true };
    }

    if (res.status === 0) {
      if (this.isWithinOfflineGrace()) {
        this.offlineGraceActive = true;
        this.emitState();
        return { allowed: true, offlineGrace: true };
      }
      return {
        allowed: false,
        reason: "Chưa kết nối được máy chủ xác thực (đã quá hạn 7 ngày ngoại tuyến). Kiểm tra mạng Internet rồi thử lại.",
      };
    }

    const reason = res.data?.detail || "Không được phép thực thi tác vụ này";
    if (res.status === 403 && /khóa|hết hạn|thu hồi|không tồn tại/i.test(reason)) {
      this.clearVault();
      this.lastError = reason;
      this.emitState();
    }
    return { allowed: false, reason };
  }

  async refundRun(reason = "upstream_429") {
    if (!this.isEnforced() || !this.serverUrl || !this.accessToken) return false;
    let res = await httpJson(`${this.serverUrl}/v1/auth/refund-run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.accessToken}` },
      body: { reason },
    });
    if (res.status === 401 && this.refreshToken) {
      const refreshed = await this.refresh();
      if (refreshed) {
        res = await httpJson(`${this.serverUrl}/v1/auth/refund-run`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.accessToken}` },
          body: { reason },
        });
      }
    }
    if (res.ok && res.data?.entitlements) {
      this.entitlements = res.data.entitlements;
      this.saveVault();
      this.emitState();
      return true;
    }
    return false;
  }

  async getGatewayCredentials() {
    if (!this.serverUrl) return null;
    if (!this.accessToken && this.refreshToken) {
      await this.refresh();
    }
    if (!this.accessToken) return null;
    // Proactively refresh JWT if older than 12 minutes (TTL is 15m)
    if (this.refreshToken && this.lastVerifiedAt && Date.now() - this.lastVerifiedAt > 12 * 60 * 1000) {
      await this.refresh();
    }
    if (!this.accessToken) return null;
    return {
      serverUrl: this.serverUrl,
      accessToken: this.accessToken,
    };
  }

  logout() {
    this.clearVault();
    this.lastError = "";
    this.emitState();
    return this.getState();
  }
}

module.exports = { AuthManager, computeHwidHash, DEFAULT_SERVER_URL };
