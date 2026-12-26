const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const { app } = require("electron");

const CHECK_INITIAL_DELAY_MS = 8 * 1000;
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

function parseSemver(v) {
  const clean = String(v || "0.0.0").trim().replace(/^v/i, "").split("-")[0];
  const parts = clean.split(".").map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function httpGetJson(urlStr, timeoutMs = 10000) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === "https:" ? https : http;
      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method: "GET",
          headers: {
            Accept: "application/json",
            "ngrok-skip-browser-warning": "1",
          },
          timeout: timeoutMs,
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return resolve({ ok: false, status: res.statusCode, data: null });
            }
            try {
              resolve({ ok: true, status: res.statusCode, data: JSON.parse(raw) });
            } catch {
              resolve({ ok: false, status: res.statusCode, data: null });
            }
          });
        }
      );
      req.on("error", () => resolve({ ok: false, status: 0, data: null }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, status: 0, data: null });
      });
      req.end();
    } catch {
      resolve({ ok: false, status: 0, data: null });
    }
  });
}

function downloadFileWithSha256(urlStr, destPath, timeoutMs = 35000, redirectsLeft = 3) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === "https:" ? https : http;
      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method: "GET",
          headers: {
            "ngrok-skip-browser-warning": "1",
          },
          timeout: timeoutMs,
        },
        (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            const nextUrl = new URL(res.headers.location, urlStr).toString();
            return resolve(downloadFileWithSha256(nextUrl, destPath, timeoutMs, redirectsLeft - 1));
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            return resolve({ ok: false, error: `HTTP ${res.statusCode}` });
          }

          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const tmpPath = `${destPath}.part`;
          const out = fs.createWriteStream(tmpPath);
          const hash = crypto.createHash("sha256");
          let bytes = 0;

          res.on("data", (chunk) => {
            hash.update(chunk);
            bytes += chunk.length;
          });
          res.pipe(out);

          out.on("finish", () => {
            out.close(() => {
              try {
                fs.renameSync(tmpPath, destPath);
                resolve({ ok: true, sha256: hash.digest("hex"), bytes });
              } catch (err) {
                resolve({ ok: false, error: err.message });
              }
            });
          });
          out.on("error", (err) => {
            try { fs.unlinkSync(tmpPath); } catch {}
            resolve({ ok: false, error: err.message });
          });
        }
      );
      req.on("error", (err) => resolve({ ok: false, error: err.message }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, error: "Download timeout" });
      });
      req.end();
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

function expandZipArchive(zipPath, destDir) {
  return new Promise((resolve) => {
    try {
      if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
      fs.mkdirSync(destDir, { recursive: true });
    } catch (err) {
      return resolve({ ok: false, error: err.message });
    }
    let child;
    if (process.platform === "darwin") {
      child = spawn("/usr/bin/ditto", ["-xk", zipPath, destDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else if (process.platform === "win32") {
      const esc = (p) => String(p).replace(/'/g, "''");
      const cmd = `Expand-Archive -LiteralPath '${esc(zipPath)}' -DestinationPath '${esc(destDir)}' -Force`;
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", cmd],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );
    } else {
      child = spawn("unzip", ["-oq", zipPath, "-d", destDir], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: stderr.trim() || `Archive extract exit ${code}` });
    });
  });
}

class UpdateManager extends EventEmitter {
  constructor({ serverUrl = "", workspaceDir = "" } = {}) {
    super();
    this.serverUrl = String(process.env.TEACHER_PET_SERVER_URL || serverUrl || "").trim().replace(/\/+$/, "");
    this.workspaceDir = workspaceDir;
    this.currentVersion = app.getVersion ? app.getVersion() : "0.0.0";
    this.updatesRoot = path.join(app.getPath("userData"), "updates");
    this.initialTimer = null;
    this.pollTimer = null;
    this.checking = false;

    this.state = {
      status: "idle", // idle | checking | downloading | ready | full_required | applying | error
      currentVersion: this.currentVersion,
      availableVersion: "",
      notes: "",
      minFullVersion: "",
      stagedDir: "",
      error: "",
      checkedAt: 0,
    };
  }

  setServerUrl(url) {
    const clean = String(url || "").trim().replace(/\/+$/, "");
    if (clean && clean !== this.serverUrl) {
      this.serverUrl = clean;
    }
  }

  getState() {
    return {
      status: this.state.status,
      currentVersion: this.state.currentVersion,
      availableVersion: this.state.availableVersion,
      notes: this.state.notes,
      minFullVersion: this.state.minFullVersion,
      error: this.state.error,
      checkedAt: this.state.checkedAt,
      canApply: this.state.status === "ready" && Boolean(this.state.stagedDir),
    };
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    this.emit("update-state", this.getState());
  }

  start() {
    if (!this.serverUrl) return;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);

    this.initialTimer = setTimeout(() => {
      void this.checkNow({ silent: true });
    }, CHECK_INITIAL_DELAY_MS);
    this.pollTimer = setInterval(() => {
      void this.checkNow({ silent: true });
    }, CHECK_INTERVAL_MS);
  }

  stop() {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.initialTimer = null;
    this.pollTimer = null;
  }

  async checkNow({ silent = false } = {}) {
    if (this.checking) return this.getState();
    if (!this.serverUrl) return this.getState();
    if (!app.isPackaged && process.env.TEACHER_PET_FORCE_OTA !== "1") {
      this.setState({ checkedAt: Date.now() });
      return this.getState();
    }

    this.checking = true;
    if (!silent && this.state.status !== "ready") {
      this.setState({ status: "checking", error: "" });
    }

    try {
      const res = await httpGetJson(`${this.serverUrl}/v1/updates/latest`, 10000);
      if (!res.ok || !res.data || !res.data.available) {
        if (this.state.status !== "ready") {
          this.setState({ status: "idle", error: "", checkedAt: Date.now() });
        }
        return this.getState();
      }

      const m = res.data;
      const latestVer = String(m.version || "").trim();
      if (!latestVer || compareSemver(latestVer, this.currentVersion) <= 0) {
        this.setState({
          status: "idle",
          availableVersion: "",
          notes: "",
          stagedDir: "",
          error: "",
          checkedAt: Date.now(),
        });
        return this.getState();
      }

      // Already downloaded and staged this exact version
      const stagedDir = path.join(this.updatesRoot, "staged", latestVer);
      if (
        this.state.status === "ready" &&
        this.state.availableVersion === latestVer &&
        fs.existsSync(path.join(stagedDir, "app.asar"))
      ) {
        this.setState({ checkedAt: Date.now() });
        return this.getState();
      }

      // Check if base installer core is too old for lightweight OTA
      const minFull = String(m.min_full_version || "").trim();
      if (minFull && compareSemver(this.currentVersion, minFull) < 0) {
        this.setState({
          status: "full_required",
          availableVersion: latestVer,
          notes: String(m.notes || ""),
          minFullVersion: minFull,
          stagedDir: "",
          error: "",
          checkedAt: Date.now(),
        });
        return this.getState();
      }

      // Download lightweight OTA patch silently in background
      this.setState({
        status: "downloading",
        availableVersion: latestVer,
        notes: String(m.notes || ""),
        minFullVersion: minFull,
        error: "",
        checkedAt: Date.now(),
      });

      const dlPath = String(m.download_path || "");
      const dlUrl = dlPath.startsWith("http") ? dlPath : `${this.serverUrl}${dlPath}`;
      const zipPath = path.join(this.updatesRoot, String(m.filename || `teacher-pet-patch-${latestVer}.zip`));
      const dl = await downloadFileWithSha256(dlUrl, zipPath);
      if (!dl.ok) {
        this.setState({
          status: silent ? "idle" : "error",
          error: silent ? "" : `Không tải được bản cập nhật (${dl.error})`,
        });
        return this.getState();
      }

      const expectedHash = String(m.sha256 || "").trim().toLowerCase();
      if (expectedHash && dl.sha256.toLowerCase() !== expectedHash) {
        try { fs.unlinkSync(zipPath); } catch {}
        this.setState({
          status: silent ? "idle" : "error",
          error: silent ? "" : "Gói cập nhật không khớp chữ ký SHA-256",
        });
        return this.getState();
      }

      const ex = await expandZipArchive(zipPath, stagedDir);
      const stagedAsar = path.join(stagedDir, "app.asar");
      if (!ex.ok || !fs.existsSync(stagedAsar) || fs.statSync(stagedAsar).size < 10240) {
        try { fs.rmSync(stagedDir, { recursive: true, force: true }); } catch {}
        this.setState({
          status: silent ? "idle" : "error",
          error: silent ? "" : `Giải nén bản cập nhật thất bại (${ex.error || "thiếu app.asar"})`,
        });
        return this.getState();
      }

      // Clean up downloaded zip once verified & staged
      try { fs.unlinkSync(zipPath); } catch {}

      this.setState({
        status: "ready",
        availableVersion: latestVer,
        notes: String(m.notes || ""),
        minFullVersion: minFull,
        stagedDir,
        error: "",
        checkedAt: Date.now(),
      });
      return this.getState();
    } finally {
      this.checking = false;
    }
  }

  applyAndRestart() {
    if (this.state.status !== "ready" || !this.state.stagedDir) {
      return { ok: false, error: "Chưa có bản cập nhật sẵn sàng." };
    }
    if (!app.isPackaged) {
      return { ok: false, error: "Chỉ áp dụng OTA trên bản đã đóng gói." };
    }
    const stagedAsar = path.join(this.state.stagedDir, "app.asar");
    if (!fs.existsSync(stagedAsar)) {
      this.setState({ status: "idle", stagedDir: "" });
      return { ok: false, error: "Không tìm thấy gói cập nhật đã tải." };
    }

    this.setState({ status: "applying" });

    const resourcesDir = process.resourcesPath;
    const exePath = process.execPath;
    const parentPid = process.pid;
    const stagedDir = this.state.stagedDir;
    const workspaceDir = this.workspaceDir;

    if (process.platform === "darwin") {
      const shEsc = (s) => `'${String(s || "").replace(/'/g, "'\\''")}'`;
      const appBundle = path.resolve(resourcesDir, "..", "..");
      const scriptPath = path.join(os.tmpdir(), `teacher-pet-ota-apply-${Date.now()}.sh`);
      const scriptContent = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `PARENT_PID=${parentPid}`,
        `STAGED_DIR=${shEsc(stagedDir)}`,
        `RESOURCES_DIR=${shEsc(resourcesDir)}`,
        `WORKSPACE_DIR=${shEsc(workspaceDir)}`,
        `APP_BUNDLE=${shEsc(appBundle)}`,
        `for _ in $(seq 1 60); do`,
        `  kill -0 "$PARENT_PID" 2>/dev/null || break`,
        `  sleep 0.25`,
        `done`,
        `sleep 0.35`,
        `TARGET_ASAR="$RESOURCES_DIR/app.asar"`,
        `BACKUP_ASAR="$RESOURCES_DIR/app.asar.bak"`,
        `NEW_ASAR="$STAGED_DIR/app.asar"`,
        `if [ -f "$TARGET_ASAR" ]; then cp -f "$TARGET_ASAR" "$BACKUP_ASAR"; fi`,
        `if cp -f "$NEW_ASAR" "$TARGET_ASAR"; then`,
        `  if [ -f "$STAGED_DIR/voice_worker.py" ]; then mkdir -p "$RESOURCES_DIR/voice" && cp -f "$STAGED_DIR/voice_worker.py" "$RESOURCES_DIR/voice/voice_worker.py"; fi`,
        `  if [ -f "$STAGED_DIR/screen_worker.py" ]; then mkdir -p "$RESOURCES_DIR/screen" && cp -f "$STAGED_DIR/screen_worker.py" "$RESOURCES_DIR/screen/screen_worker.py"; fi`,
        `  if [ -d "$STAGED_DIR/workspace-seed" ]; then`,
        `    for rel in "AGENTS.md" ".assistant/sky_actions.json" ".assistant/lib/primary_office_kit.py" ".assistant/lib/pii_guard.py"; do`,
        `      if [ -f "$STAGED_DIR/workspace-seed/$rel" ]; then`,
        `        for root in "$RESOURCES_DIR/workspace-seed" "$WORKSPACE_DIR"; do`,
        `          if [ -n "$root" ]; then mkdir -p "$(dirname "$root/$rel")" && cp -f "$STAGED_DIR/workspace-seed/$rel" "$root/$rel"; fi`,
        `        done`,
        `      fi`,
        `    done`,
        `  fi`,
        `  rm -f "$BACKUP_ASAR"`,
        `  rm -rf "$STAGED_DIR"`,
        `else`,
        `  if [ -f "$BACKUP_ASAR" ]; then mv -f "$BACKUP_ASAR" "$TARGET_ASAR"; fi`,
        `fi`,
        `if [ -d "$APP_BUNDLE" ]; then`,
        `  xattr -cr "$APP_BUNDLE" 2>/dev/null || true`,
        `  codesign --force --sign - "$APP_BUNDLE" 2>/dev/null || true`,
        `  open -n "$APP_BUNDLE"`,
        `fi`,
        `rm -f "$0"`,
        "",
      ].join("\n");

      fs.writeFileSync(scriptPath, scriptContent, { encoding: "utf8", mode: 0o755 });
      const child = spawn("/bin/bash", [scriptPath], { detached: true, stdio: "ignore" });
      child.unref();
      setTimeout(() => app.quit(), 150);
      return { ok: true };
    }

    const psEsc = (s) => String(s || "").replace(/'/g, "''");
    const scriptPath = path.join(os.tmpdir(), `teacher-pet-ota-apply-${Date.now()}.ps1`);
    const scriptContent = [
      `$ParentPid = ${parentPid}`,
      `$StagedDir = '${psEsc(stagedDir)}'`,
      `$ResourcesDir = '${psEsc(resourcesDir)}'`,
      `$WorkspaceDir = '${psEsc(workspaceDir)}'`,
      `$ExePath = '${psEsc(exePath)}'`,
      `$ErrorActionPreference = 'Stop'`,
      ``,
      `# 1. Wait for Electron main process to exit so resources\\app.asar is unlocked`,
      `for ($i = 0; $i -lt 60; $i++) {`,
      `  if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }`,
      `  Start-Sleep -Milliseconds 250`,
      `}`,
      `Start-Sleep -Milliseconds 350`,
      ``,
      `$TargetAsar = Join-Path $ResourcesDir 'app.asar'`,
      `$BackupAsar = Join-Path $ResourcesDir 'app.asar.bak'`,
      `$NewAsar = Join-Path $StagedDir 'app.asar'`,
      ``,
      `# 2. Atomic swap with automatic rollback if anything fails`,
      `$swapped = $false`,
      `try {`,
      `  if (Test-Path $TargetAsar) { Copy-Item -LiteralPath $TargetAsar -Destination $BackupAsar -Force }`,
      `  for ($try = 0; $try -lt 8; $try++) {`,
      `    try {`,
      `      Copy-Item -LiteralPath $NewAsar -Destination $TargetAsar -Force`,
      `      $swapped = $true`,
      `      break`,
      `    } catch {`,
      `      Start-Sleep -Milliseconds 300`,
      `    }`,
      `  }`,
      `  if (-not $swapped) { throw 'Could not replace app.asar' }`,
      ``,
      `  # 3. Optional voice_worker.py & screen_worker.py update`,
      `  $NewVoice = Join-Path $StagedDir 'voice_worker.py'`,
      `  if (Test-Path $NewVoice) {`,
      `    $VoiceDir = Join-Path $ResourcesDir 'voice'`,
      `    New-Item -ItemType Directory -Path $VoiceDir -Force | Out-Null`,
      `    Copy-Item -LiteralPath $NewVoice -Destination (Join-Path $VoiceDir 'voice_worker.py') -Force`,
      `  }`,
      `  $NewScreen = Join-Path $StagedDir 'screen_worker.py'`,
      `  if (Test-Path $NewScreen) {`,
      `    $ScreenDir = Join-Path $ResourcesDir 'screen'`,
      `    New-Item -ItemType Directory -Path $ScreenDir -Force | Out-Null`,
      `    Copy-Item -LiteralPath $NewScreen -Destination (Join-Path $ScreenDir 'screen_worker.py') -Force`,
      `  }`,
      ``,
      `  # 4. Optional system workspace files (NEVER touch user_state.yaml, ui_config.json, auth.dat, or teacher docs)`,
      `  $SystemRelPaths = @(`,
      `    'AGENTS.md',`,
      `    '.assistant\\sky_actions.json',`,
      `    '.assistant\\lib\\primary_office_kit.py',`,
      `    '.assistant\\lib\\pii_guard.py'`,
      `  )`,
      `  $SeedSrcRoot = Join-Path $StagedDir 'workspace-seed'`,
      `  $SeedDstRoot = Join-Path $ResourcesDir 'workspace-seed'`,
      `  if (Test-Path $SeedSrcRoot) {`,
      `    foreach ($rel in $SystemRelPaths) {`,
      `      $src = Join-Path $SeedSrcRoot $rel`,
      `      if (Test-Path $src) {`,
      `        foreach ($root in @($SeedDstRoot, $WorkspaceDir)) {`,
      `          if ($root) {`,
      `            $dst = Join-Path $root $rel`,
      `            $dstDir = Split-Path -Parent $dst`,
      `            New-Item -ItemType Directory -Path $dstDir -Force | Out-Null`,
      `            Copy-Item -LiteralPath $src -Destination $dst -Force`,
      `          }`,
      `        }`,
      `      }`,
      `    }`,
      `  }`,
      ``,
      `  if (Test-Path $BackupAsar) { Remove-Item -LiteralPath $BackupAsar -Force -ErrorAction SilentlyContinue }`,
      `  Remove-Item -LiteralPath $StagedDir -Recurse -Force -ErrorAction SilentlyContinue`,
      `} catch {`,
      `  if (Test-Path $BackupAsar) {`,
      `    Copy-Item -LiteralPath $BackupAsar -Destination $TargetAsar -Force -ErrorAction SilentlyContinue`,
      `    Remove-Item -LiteralPath $BackupAsar -Force -ErrorAction SilentlyContinue`,
      `  }`,
      `}`,
      ``,
      `# 5. Relaunch updated Teacher Pet`,
      `Start-Process -FilePath $ExePath`,
      `Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue`,
      ``,
    ].join("\r\n");

    // UTF-8 with BOM ensures Windows PowerShell 5.1 parses Vietnamese paths cleanly
    fs.writeFileSync(scriptPath, "\uFEFF" + scriptContent, "utf8");

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { detached: true, windowsHide: true, stdio: "ignore" }
    );
    child.unref();

    setTimeout(() => app.quit(), 150);
    return { ok: true };
  }
}

module.exports = { UpdateManager, compareSemver };
