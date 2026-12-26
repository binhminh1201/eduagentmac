const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const net = require("net");
const os = require("os");
const path = require("path");
const tls = require("tls");
const { spawn } = require("child_process");
const { getUserWireproxyCachePath, getWireproxyCandidates } = require("./platform-paths");

// Vietnam-ISP empirically verified Cloudflare WARP endpoints (NAT-T UDP 4500/500/2408/854).
// Default 162.159.192.1:2408 is intentionally excluded from primary slots because major VN ISPs
// drop raw WireGuard handshakes on that IP:port.
const WARP_ENDPOINTS = [
  "188.114.97.1:4500",
  "188.114.98.1:4500",
  "188.114.96.1:2408",
  "188.114.99.1:500",
  "162.159.195.1:2408",
  "162.159.192.1:854",
];

const WARP_STICKY_TTL_MS = 45 * 60 * 1000;      // Keep warm WARP tunnel for 45m once school NAT IP is burned
const WARP_BLOCKED_COOLDOWN_MS = 10 * 60 * 1000; // Circuit breaker if school firewall blocks 100% of UDP
const REG_BLOCKED_COOLDOWN_MS = 12 * 60 * 1000;  // Cooldown if Cloudflare /reg returns 429
const HANDSHAKE_BUDGET_MS = 3800;                // Fast probe budget per parallel endpoint batch
const MAX_BURNED_IPS = 64;

const WIREPROXY_RELEASE_BY_TARGET = {
  "win32-x64": {
    url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_windows_amd64.tar.gz",
    tarSha256: "bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f",
    binSha256: "b176b561fd8bf15d828fcab484cfd5b4fb941cb9f61807901ca64b955af27e1f",
    binName: "wireproxy.exe",
  },
  "darwin-arm64": {
    url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_darwin_arm64.tar.gz",
    tarSha256: "28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5",
    binSha256: "37889c2f0ea4a9f2f59fc1bfefc372b24ffc4e56e2e34a0188aabe3a4e8c1ec3",
    binName: "wireproxy",
  },
  "darwin-x64": {
    url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_darwin_amd64.tar.gz",
    tarSha256: "5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd",
    binSha256: "1e76b051e47fa34d40904712484ae94b82d9a9ee01afe0a5ceb8f7eac555c7b4",
    binName: "wireproxy",
  },
};

function getWireproxyReleaseSpec() {
  const key = `${process.platform}-${process.arch}`;
  return WIREPROXY_RELEASE_BY_TARGET[key] || null;
}

function resolveWireproxyPaths() {
  const candidates = getWireproxyCandidates(path.join(__dirname, ".."));
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return "";
}

function downloadWithRedirects(urlStr, destPath, timeoutMs = 25000, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      { headers: { "User-Agent": "EduAgent-Updater/1.0" }, timeout: timeoutMs },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return resolve(downloadWithRedirects(nextUrl, destPath, timeoutMs, redirectsLeft - 1));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const hash = crypto.createHash("sha256");
        const out = fs.createWriteStream(destPath);
        res.on("data", (c) => hash.update(c));
        res.pipe(out);
        out.on("finish", () => out.close(() => resolve(hash.digest("hex").toLowerCase())));
        out.on("error", reject);
      }
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("download timeout")); });
  });
}

function generateWireGuardKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    publicKey: pubDer.subarray(pubDer.length - 32).toString("base64"),
    privateKey: privDer.subarray(privDer.length - 32).toString("base64"),
  };
}

function getFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("No free port"))));
    });
    srv.on("error", reject);
  });
}

function registerWarpIdentity(publicKey, timeoutMs = 5500) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      key: publicKey,
      install_id: "",
      fcm_token: "",
      tos: new Date().toISOString(),
      model: "PC",
      serial_number: "",
      locale: "en_US",
      type: "Windows",
      warp_enabled: true,
    });

    const req = https.request(
      "https://api.cloudflareclient.com/v0a2158/reg",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Client-Version": "a-6.10-2158",
          "User-Agent": "okhttp/3.12.1",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          if (res.statusCode === 429) {
            const err = new Error("WARP registration HTTP 429");
            err.rateLimited = true;
            return reject(err);
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`WARP registration HTTP ${res.statusCode}`));
          }
          try {
            const parsed = JSON.parse(raw);
            const iface = parsed?.config?.interface?.addresses || {};
            const peer = parsed?.config?.peers?.[0] || {};
            if (!iface.v4 || !peer.public_key) {
              return reject(new Error("Malformed WARP registration response"));
            }
            resolve({
              v4: iface.v4,
              v6: iface.v6 || "",
              peerPublicKey: peer.public_key,
            });
          } catch (e) {
            reject(e);
          }
        });
      }
    );

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("WARP registration timeout"));
    });
    req.write(payload);
    req.end();
  });
}

function probeWarpTrace(proxyPort, timeoutMs = 2400) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      reject(err);
    };

    sock.setTimeout(timeoutMs, () => fail(new Error("proxy socket timeout")));
    sock.on("error", fail);
    sock.on("connect", () => {
      sock.write("CONNECT www.cloudflare.com:443 HTTP/1.1\r\nHost: www.cloudflare.com:443\r\n\r\n");
    });

    let head = "";
    const onData = (chunk) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      sock.removeListener("data", onData);
      if (!head.startsWith("HTTP/1.1 200") && !head.startsWith("HTTP/1.0 200")) {
        return fail(new Error("CONNECT non-200"));
      }
      const tlsSock = tls.connect({
        socket: sock,
        servername: "www.cloudflare.com",
      });
      tlsSock.setTimeout(timeoutMs, () => {
        try { tlsSock.destroy(); } catch {}
        fail(new Error("TLS trace timeout"));
      });
      tlsSock.on("error", fail);

      const req = https.request(
        {
          host: "www.cloudflare.com",
          servername: "www.cloudflare.com",
          path: "/cdn-cgi/trace",
          method: "GET",
          createConnection: () => tlsSock,
          timeout: timeoutMs,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () => {
            if (settled) return;
            const warpMatch = body.match(/warp=([^\r\n]+)/);
            const ipMatch = body.match(/ip=([^\r\n]+)/);
            const warpMode = warpMatch ? warpMatch[1].trim() : "";
            const exitIp = ipMatch ? ipMatch[1].trim() : "";
            if ((warpMode === "on" || warpMode === "plus") && exitIp) {
              settled = true;
              resolve({ exitIp, warpMode });
            } else {
              fail(new Error(`Unexpected trace warp=${warpMode}`));
            }
          });
        }
      );
      req.on("error", fail);
      req.end();
    };

    sock.on("data", onData);
  });
}

function buildWireproxyConfig({ v4, v6, privateKey, peerPublicKey, endpoint, port }) {
  const addressLine = v6 ? `${v4}/32, ${v6}/128` : `${v4}/32`;
  return [
    "[Interface]",
    `Address = ${addressLine}`,
    `PrivateKey = ${privateKey}`,
    "DNS = 1.1.1.1",
    "MTU = 1280",
    "",
    "[Peer]",
    `PublicKey = ${peerPublicKey}`,
    `Endpoint = ${endpoint}`,
    "AllowedIPs = 0.0.0.0/0, ::/0",
    "PersistentKeepalive = 15",
    "",
    "[HTTP]",
    `BindAddress = 127.0.0.1:${port}`,
    "",
  ].join("\n");
}

class EgressRotator {
  constructor() {
    this.wireproxyExe = resolveWireproxyPaths();
    this.workDir = path.join(os.tmpdir(), "eduagent-warp");
    this.child = null;
    this.proxyPort = 0;
    this.exitIp = "";
    this.activeEndpoint = "";
    this.preferredEndpoint = "";
    this.activatedAt = 0;
    this.lastUsedAt = 0;
    this.epoch = 0; // Increments every time egress identity changes (Direct <-> WARP1 <-> WARP2)
    this.burnedIps = new Set();
    this.warpBlockedUntil = 0;
    this.regBlockedUntil = 0;
    this.rotatingPromise = null;
    this.idleTimer = null;

    this.sweepTempConfigs();
  }

  isAvailable() {
    if (!this.wireproxyExe || !fs.existsSync(this.wireproxyExe)) {
      this.wireproxyExe = resolveWireproxyPaths();
    }
    const now = Date.now();
    if (now < this.warpBlockedUntil || now < this.regBlockedUntil) return false;
    // Allow on-demand fetch on supported platforms (Windows x64 + macOS arm64/x64).
    return Boolean(this.wireproxyExe) || Boolean(getWireproxyReleaseSpec());
  }

  async ensureBinary() {
    if (this.wireproxyExe && fs.existsSync(this.wireproxyExe)) return this.wireproxyExe;
    this.wireproxyExe = resolveWireproxyPaths();
    if (this.wireproxyExe && fs.existsSync(this.wireproxyExe)) return this.wireproxyExe;

    const spec = getWireproxyReleaseSpec();
    if (!spec) return "";

    const targetExe = getUserWireproxyCachePath();
    const targetDir = path.dirname(targetExe);
    const tmpTar = path.join(os.tmpdir(), `wireproxy_ota_${Date.now()}.tar.gz`);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      const tarSha = await downloadWithRedirects(spec.url, tmpTar, 25000);
      if (spec.tarSha256 && tarSha !== spec.tarSha256) {
        throw new Error("wireproxy archive SHA-256 mismatch");
      }
      const tarCmd = process.platform === "win32"
        ? (fs.existsSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"))
            ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
            : "tar.exe")
        : "/usr/bin/tar";
      await new Promise((resolve, reject) => {
        const p = spawn(tarCmd, ["-xzf", tmpTar, "-C", targetDir, spec.binName], {
          windowsHide: true,
          stdio: "ignore",
        });
        p.on("error", reject);
        p.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`tar exit ${c}`))));
      });
      if (!fs.existsSync(targetExe)) throw new Error(`${spec.binName} missing after extract`);
      if (process.platform !== "win32") {
        try { fs.chmodSync(targetExe, 0o755); } catch {}
      }
      if (spec.binSha256) {
        const exeSha = crypto.createHash("sha256").update(fs.readFileSync(targetExe)).digest("hex").toLowerCase();
        if (exeSha !== spec.binSha256) {
          try { fs.unlinkSync(targetExe); } catch {}
          throw new Error("wireproxy SHA-256 mismatch");
        }
      }
      this.wireproxyExe = targetExe;
      return targetExe;
    } catch {
      return "";
    } finally {
      try { fs.unlinkSync(tmpTar); } catch {}
    }
  }

  getEpoch() {
    return this.epoch;
  }

  getActiveProxyUrl() {
    if (!this.child || !this.proxyPort) return null;
    if (Date.now() - this.activatedAt > WARP_STICKY_TTL_MS) {
      // Sticky window expired -> gracefully return to clean Direct residential IP
      this.stopTunnel({ bumpEpoch: true });
      return null;
    }
    this.lastUsedAt = Date.now();
    this.armIdleShutdown();
    return `http://127.0.0.1:${this.proxyPort}`;
  }

  getStatus() {
    const proxyUrl = this.getActiveProxyUrl();
    return {
      available: Boolean(this.wireproxyExe),
      mode: proxyUrl ? "warp" : "direct",
      proxyUrl,
      exitIp: proxyUrl ? this.exitIp : "",
      endpoint: proxyUrl ? this.activeEndpoint : "",
      epoch: this.epoch,
      burnedCount: this.burnedIps.size,
      blockedUntil: Math.max(this.warpBlockedUntil, this.regBlockedUntil),
    };
  }

  rememberBurnedIp(ip) {
    if (!ip) return;
    if (this.burnedIps.size >= MAX_BURNED_IPS) {
      const oldest = this.burnedIps.values().next().value;
      if (oldest) this.burnedIps.delete(oldest);
    }
    this.burnedIps.add(ip);
  }

  markCurrentBurned() {
    if (this.exitIp) {
      this.rememberBurnedIp(this.exitIp);
    }
  }

  invalidateCurrent() {
    this.stopTunnel({ bumpEpoch: true });
  }

  armIdleShutdown() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.child && Date.now() - this.lastUsedAt >= WARP_STICKY_TTL_MS) {
        this.stopTunnel({ bumpEpoch: true });
      }
    }, WARP_STICKY_TTL_MS + 1000);
    if (typeof this.idleTimer.unref === "function") {
      this.idleTimer.unref();
    }
  }

  sweepTempConfigs() {
    try {
      if (!fs.existsSync(this.workDir)) return;
      for (const name of fs.readdirSync(this.workDir)) {
        if (name.endsWith(".conf")) {
          try { fs.unlinkSync(path.join(this.workDir, name)); } catch {}
        }
      }
    } catch {}
  }

  orderedEndpoints() {
    const out = [];
    if (this.preferredEndpoint) out.push(this.preferredEndpoint);
    for (const ep of WARP_ENDPOINTS) {
      if (!out.includes(ep)) out.push(ep);
    }
    return out;
  }

  async rotateExitIp(reason = "quota_limit") {
    if (this.rotatingPromise) return this.rotatingPromise;
    this.rotatingPromise = this._rotateInternal(reason).finally(() => {
      this.rotatingPromise = null;
    });
    return this.rotatingPromise;
  }

  async _rotateInternal(_reason) {
    if (!this.isAvailable()) {
      return { ok: false, reason: "warp_unavailable" };
    }
    const bin = await this.ensureBinary();
    if (!bin) {
      this.warpBlockedUntil = Date.now() + WARP_BLOCKED_COOLDOWN_MS;
      return { ok: false, reason: "wireproxy_missing" };
    }

    // Record old WARP IP as burned before tearing down
    if (this.exitIp) {
      this.rememberBurnedIp(this.exitIp);
    }
    this.stopTunnel({ bumpEpoch: false });

    fs.mkdirSync(this.workDir, { recursive: true });

    // Try up to 2 fresh identity registrations in case Cloudflare hands back a burned IP
    for (let regAttempt = 0; regAttempt < 2; regAttempt++) {
      let reg;
      let keys;
      try {
        keys = generateWireGuardKeypair();
        reg = await registerWarpIdentity(keys.publicKey);
      } catch (err) {
        if (err && err.rateLimited) {
          this.regBlockedUntil = Date.now() + REG_BLOCKED_COOLDOWN_MS;
          return { ok: false, reason: "warp_reg_429" };
        }
        // Network blocked api.cloudflareclient.com -> trip short circuit-breaker
        this.warpBlockedUntil = Date.now() + WARP_BLOCKED_COOLDOWN_MS;
        return { ok: false, reason: "warp_reg_unreachable" };
      }

      const endpoints = this.orderedEndpoints();
      // Try up to 2 parallel pairs (4 endpoints max -> <= 7.5s worst case on 100% UDP-blocked network, ~2.2s normal)
      const batches = [endpoints.slice(0, 2), endpoints.slice(2, 4)].filter((b) => b.length > 0);

      for (const batch of batches) {
        const winner = await this._raceEndpointBatch({
          batch,
          keys,
          reg,
        });
        if (winner) {
          if (this.burnedIps.has(winner.exitIp) && regAttempt === 0) {
            // Got same burned IP -> kill and mint one more fresh identity
            try { winner.child.kill(); } catch {}
            continue;
          }
          this._adoptWinner(winner);
          return {
            ok: true,
            proxyUrl: `http://127.0.0.1:${this.proxyPort}`,
            exitIp: this.exitIp,
            endpoint: this.activeEndpoint,
            epoch: this.epoch,
          };
        }
      }
    }

    // All tested UDP endpoints failed handshake -> school network likely blocks outbound UDP
    this.warpBlockedUntil = Date.now() + WARP_BLOCKED_COOLDOWN_MS;
    return { ok: false, reason: "warp_udp_blocked" };
  }

  async _raceEndpointBatch({ batch, keys, reg }) {
    const candidates = [];
    let resolvedWinner = null;

    try {
      for (const endpoint of batch) {
        const port = await getFreeLocalPort();
        const confPath = path.join(this.workDir, `wp_${port}_${Date.now()}.conf`);
        const confText = buildWireproxyConfig({
          v4: reg.v4,
          v6: reg.v6,
          privateKey: keys.privateKey,
          peerPublicKey: reg.peerPublicKey,
          endpoint,
          port,
        });
        fs.writeFileSync(confPath, confText, "utf8");
        const child = spawn(this.wireproxyExe, ["-s", "-c", confPath], {
          windowsHide: true,
          stdio: "ignore",
        });
        // Delete private-key config from disk once wireproxy has loaded it
        setTimeout(() => {
          try { fs.unlinkSync(confPath); } catch {}
        }, 1400).unref?.();
        candidates.push({ endpoint, port, confPath, child, alive: true });
        child.on("exit", () => {
          const item = candidates.find((c) => c.child === child);
          if (item) item.alive = false;
        });
        child.on("error", () => {
          const item = candidates.find((c) => c.child === child);
          if (item) item.alive = false;
        });
      }

      const deadline = Date.now() + HANDSHAKE_BUDGET_MS;
      while (Date.now() < deadline && !resolvedWinner) {
        await new Promise((r) => setTimeout(r, 240));
        const checks = candidates
          .filter((c) => c.alive)
          .map(async (c) => {
            const trace = await probeWarpTrace(c.port, 1900);
            return { ...c, exitIp: trace.exitIp };
          });
        if (!checks.length) break;
        try {
          resolvedWinner = await Promise.any(checks);
        } catch {
          // None ready on this tick; retry until deadline
        }
      }
    } finally {
      for (const c of candidates) {
        if (!resolvedWinner || c.child !== resolvedWinner.child) {
          try { c.child.kill(); } catch {}
          try { fs.unlinkSync(c.confPath); } catch {}
        }
      }
    }

    return resolvedWinner;
  }

  _adoptWinner(winner) {
    this.child = winner.child;
    this.proxyPort = winner.port;
    this.exitIp = winner.exitIp;
    this.activeEndpoint = winner.endpoint;
    this.preferredEndpoint = winner.endpoint;
    this.activatedAt = Date.now();
    this.lastUsedAt = Date.now();
    this.epoch += 1;

    const trackedChild = winner.child;
    trackedChild.on("exit", () => {
      if (this.child === trackedChild) {
        this.child = null;
        this.proxyPort = 0;
        this.exitIp = "";
        this.activeEndpoint = "";
        this.epoch += 1;
      }
    });

    this.armIdleShutdown();
  }

  stopTunnel({ bumpEpoch = false } = {}) {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const prev = this.child;
    const hadActive = Boolean(prev || this.proxyPort);
    this.child = null;
    this.proxyPort = 0;
    this.exitIp = "";
    this.activeEndpoint = "";
    this.activatedAt = 0;
    if (prev) {
      try { prev.kill(); } catch {}
    }
    if (bumpEpoch && hadActive) {
      this.epoch += 1;
    }
    this.sweepTempConfigs();
  }

  stop() {
    this.stopTunnel({ bumpEpoch: false });
  }
}

module.exports = {
  EgressRotator,
  WARP_ENDPOINTS,
  resolveWireproxyPaths,
};
