const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const { EgressRotator } = require("./egress-rotator");
const {
  getOpencodeCliCandidates,
  getOpencodeServiceJsonPath,
  resolveBundledPython,
} = require("./platform-paths");

const DEFAULT_CLI_PATHS = getOpencodeCliCandidates(path.join(__dirname, ".."));

function buildChildEnv({ proxyUrl = null } = {}) {
  const env = { ...process.env, PYTHONIOENCODING: "utf-8" };
  const py = resolveBundledPython(path.join(__dirname, ".."));
  if (py.binDir) {
    env.PATH = `${py.binDir}${path.delimiter}${env.PATH || ""}`;
    env.TEACHER_PET_PYTHON = py.exe;
  }

  // Isolate HTTP_PROXY/HTTPS_PROXY strictly:
  // - Never set HTTP_PROXY so opencode-cli --standalone internal loopback http://127.0.0.1 server is never proxied.
  // - Only set HTTPS_PROXY when routing opencode/* free models over local WARP tunnel; clear for Direct & tpgateway/*.
  delete env.HTTP_PROXY;
  delete env.http_proxy;
  delete env.ALL_PROXY;
  delete env.all_proxy;
  if (proxyUrl) {
    env.HTTPS_PROXY = proxyUrl;
    env.https_proxy = proxyUrl;
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  } else {
    delete env.HTTPS_PROXY;
    delete env.https_proxy;
  }
  return env;
}

const SERVICE_JSON_PATH = getOpencodeServiceJsonPath();

// Tier-1 Direct Free Pool ladders (runs directly from teacher's residential IP -> 0 server cost)
// Tier-2 Gateway fallback (tpgateway/tp-text or tpgateway/tp-vision) is appended dynamically when Control Plane is active.
const MODEL_LADDERS = {
  orchestrator: [
    "opencode/muse-ember-1.1-free#medium",
    "opencode/hy4-flash-free#high",
    "opencode/deepseek-v4.1-flash-free#high",
    "opencode/flint-v1.1-free",
  ],
  worker: [
    "opencode/deepseek-v4.1-flash-free#high",
    "opencode/flint-v1.1-free",
    "opencode/iceman-free",
    "opencode/big-pickle",
  ],
  vision: [
    "opencode/nemotron-3.5-super-vl-free#medium",
    "opencode/muse-ember-1.1-free#medium",
    "opencode/deepseek-v4.1-flash-free#high",
  ],
  audio: [
    "opencode/mimo-v2.6-flash-free",
    "opencode/muse-ember-1.1-free#low",
  ],
};

const LIMIT_REGEX = /usage limit|out of usage|rate[_ ]limit|too many requests|\b429\b|\b529\b|overloaded|generation slots are busy|free usage limit|FreeUsageLimitError|provider\.free-limit|quota exceeded|endpoint is unavailable/i;
const IP_QUOTA_REGEX = /free usage limit|FreeUsageLimitError|provider\.free-limit|usage limit|out of usage|quota exceeded|insufficient.*(?:quota|credit)/i;
const PROXY_DEAD_REGEX = /proxyconnect|ECONNREFUSED 127\.0\.0\.1|tunneling socket could not be established/i;
const OFFLINE_REGEX = /getaddrinfo ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED|dial tcp: lookup .* no such host/i;
const MAX_WARP_ROTATIONS_PER_TURN = 2;

// Cooldown & Context Compaction thresholds
const MODEL_COOLDOWN_MS = 6 * 60 * 1000;          // Skip 429'd local free model for 6 minutes
const GATEWAY_COOLDOWN_MS = 90 * 1000;            // Shorter cooldown for multi-key gateway
const CLI_IDLE_STALL_MS = 95 * 1000;              // Kill & hot-swap if CLI produces 0 output for 95s
const CLI_HARD_TIMEOUT_MS = 360 * 1000;           // Absolute safety cap per single model attempt
const IDLE_DISTILL_MS = 12 * 60 * 1000;           // Distill traits after 12 min idle (if >= 2 turns)
const MAX_TURNS_BEFORE_COMPACT = 14;              // Auto-distill & rotate session after 14 turns (~35k tokens)
const MAX_USER_STATE_LINES = 62;                  // Hard cap on user_state.yaml (~750 tokens max)

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatLocalHm(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatLocalDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatTzOffset(offsetMin) {
  if (offsetMin === 0) return "UTC";
  const sign = offsetMin > 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${pad2(m)}`;
}

// Local PII scrubber so student phone numbers / CCCD / emails never enter distillation or user_state.yaml
function scrubPiiText(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/\b(?:\+?84|0)[35789]\d{8}\b/g, "[SDT_AN]")
    .replace(/\b\d{12}\b/g, "[CCCD_AN]")
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[EMAIL_AN]");
}

function sanitizeDistilledYaml(rawText, maxLines = MAX_USER_STATE_LINES) {
  if (!rawText) return null;
  let cleaned = String(rawText).trim();

  // Extract inside ```yaml ... ``` if model wrapped output in code fences
  const fenceMatch = cleaned.match(/```(?:ya?ml)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  // Strip any leading conversational preamble before the first top-level YAML key
  const firstKeyIdx = cleaned.search(/^(?:teacher_profile|active_workbench|style_preferences|feedback_rules):/m);
  if (firstKeyIdx > 0) {
    cleaned = cleaned.slice(firstKeyIdx).trim();
  }

  if (
    !cleaned.includes("teacher_profile:") ||
    !cleaned.includes("active_workbench:") ||
    !cleaned.includes("feedback_rules:")
  ) {
    return null;
  }

  cleaned = scrubPiiText(cleaned);
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l, idx, arr) => !(l === "" && arr[idx - 1] === ""));

  const capped = lines.slice(0, maxLines);
  return capped.join("\n") + "\n";
}

// Strict real-time window bucketing aligned to local UTC offset (e.g. UTC+7 in Vietnam)
function computeUtcBucket(windowMinutes, nowMs = Date.now()) {
  const tzOffsetMin = -new Date(nowMs).getTimezoneOffset();
  const tzOffsetMs = tzOffsetMin * 60 * 1000;
  const tzLabel = formatTzOffset(tzOffsetMin);

  const mins = Number(windowMinutes);
  if (!Number.isFinite(mins) || mins <= 0) {
    return {
      windowMinutes: 0,
      tzLabel,
      key: `per-call-${nowMs}`,
      label: "Tách mới",
      startUtc: new Date(nowMs).toISOString(),
      endUtc: new Date(nowMs).toISOString(),
      remainingMinutes: 0,
    };
  }

  const clampedMins = Math.max(1, Math.min(43200, Math.round(mins)));
  const windowMs = clampedMins * 60 * 1000;
  const bucketIndex = Math.floor((nowMs + tzOffsetMs) / windowMs);
  const startMs = bucketIndex * windowMs - tzOffsetMs;
  const endMs = startMs + windowMs;
  const remainingMinutes = Math.max(1, Math.ceil((endMs - nowMs) / 60000));

  let label;
  if (clampedMins === 1440) {
    label = `${formatLocalDate(startMs)} ${tzLabel}`;
  } else if (clampedMins > 1440) {
    label = `${formatLocalDate(startMs)} (${Math.round(clampedMins / 1440)}d)`;
  } else {
    label = `${formatLocalHm(startMs)}–${formatLocalHm(endMs)} ${tzLabel}`;
  }

  return {
    windowMinutes: clampedMins,
    tzLabel,
    key: `tz${tzOffsetMin}-${clampedMins}m-${bucketIndex}`,
    label,
    startUtc: new Date(startMs).toISOString(),
    endUtc: new Date(endMs).toISOString(),
    remainingMinutes,
  };
}

const INTERNAL_PROMPT_PATTERNS = [
  /^\s*BẠN LÀ (?:BÉ CÚ|EDUAGENT)\s*[—–-]\s*TRỢ LÝ LỚP (?:DẠY THÊM|HỌC)/i,
  /CHỈ TRẢ VỀ ĐÚNG 1 OBJECT JSON THUẦN/i,
  /^\s*NHIỆM VỤ:\s*SOẠN PHIẾU BÀI TẬP CHO HỌC SINH/i,
  /^\s*NHIỆM VỤ CHƯNG CẤT TRÍ NHỚ NGƯỜI DÙNG/i,
  /^\s*Chép chính xác nguyên văn tiếng Việt trong file ghi âm/i,
  /^\s*Nhìn ảnh màn hình đang mở,\s*tóm tắt/i,
  /^\s*You are a subagent spawned by another session/i,
  /^\s*Bạn là trợ lý chấm bài.*TRẢ VỀ ĐÚNG 1 JSON/i,
  /NHIỆM VỤ CHẤM BÀI HỌC SINH/i,
];

function isInternalPromptText(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return INTERNAL_PROMPT_PATTERNS.some((re) => re.test(s));
}

function cleanUserPromptPreview(text, maxLen = 74) {
  let s = String(text || "")
    .replace(/\[(?:File đính kèm|Đính kèm)[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen - 1).trimEnd() + "…";
  return s;
}

class OpenCodeBridge extends EventEmitter {
  constructor(workspaceDir, initialWindowMinutes = 60) {
    super();
    this.workspaceDir = workspaceDir;
    this.assistantDir = path.join(workspaceDir, ".assistant");
    this.sessionStatePath = path.join(this.assistantDir, "session_state.json");
    this.hiddenSessionsPath = path.join(this.assistantDir, "hidden_sessions.json");
    this.userStatePath = path.join(this.assistantDir, "user_state.yaml");
    this.workspaceOpencodeCfgPath = path.join(workspaceDir, "opencode.json");
    this.cliPath = this.resolveCliPath();
    this.sessionWindowMinutes = Number.isFinite(Number(initialWindowMinutes)) ? Number(initialWindowMinutes) : 60;
    this.sessionId = null;
    this.sessionBucketKey = null;
    this.sessionTurnCount = 0;
    this.pendingTranscript = [];
    this.hiddenSessionIds = new Set();
    this.sessionMetaCache = new Map();
    this.sseReq = null;
    this.sseConnected = false;
    this.activeProc = null;
    this.runningPrompt = false;
    this.distilling = false;
    this.idleDistillTimer = null;
    this.serviceInfo = null;
    this.gatewayResolver = null;
    this.lastSyncedGatewaySig = "";
    this.modelCooldowns = new Map();
    this.egressRotator = new EgressRotator();
    this.sessionEgressEpoch = 0;
    this.activeStreamTrack = null;
    this._onProcessExit = () => {
      try { this.egressRotator.stop(); } catch {}
    };
    process.on("exit", this._onProcessExit);
    this.loadHiddenSessions();
    this.loadSessionState();
  }

  loadHiddenSessions() {
    try {
      if (!fs.existsSync(this.hiddenSessionsPath)) return;
      const arr = JSON.parse(fs.readFileSync(this.hiddenSessionsPath, "utf-8"));
      if (Array.isArray(arr)) {
        for (const id of arr) {
          if (id) this.hiddenSessionIds.add(String(id));
        }
      }
    } catch {}
  }

  saveHiddenSessions() {
    try {
      fs.mkdirSync(path.dirname(this.hiddenSessionsPath), { recursive: true });
      const list = Array.from(this.hiddenSessionIds).slice(-500);
      fs.writeFileSync(this.hiddenSessionsPath, JSON.stringify(list, null, 2), "utf-8");
    } catch {}
  }

  cleanupEphemeralSession(sessionId) {
    if (!sessionId) return;
    this.hiddenSessionIds.add(sessionId);
    this.sessionMetaCache.delete(sessionId);
    this.saveHiddenSessions();
    void this.apiRequest(`/api/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  setGatewayResolver(fn) {
    this.gatewayResolver = typeof fn === "function" ? fn : null;
  }

  isBusy() {
    return Boolean(this.runningPrompt || this.activeProc);
  }

  isModelCoolingDown(model) {
    const exp = this.modelCooldowns.get(model);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this.modelCooldowns.delete(model);
      return false;
    }
    return true;
  }

  markModelCooldown(model) {
    const dur = String(model).startsWith("tpgateway/") ? GATEWAY_COOLDOWN_MS : MODEL_COOLDOWN_MS;
    this.modelCooldowns.set(model, Date.now() + dur);
  }

  clearModelCooldown(model) {
    this.modelCooldowns.delete(model);
  }

  clearLocalModelCooldowns() {
    for (const key of Array.from(this.modelCooldowns.keys())) {
      if (!String(key).startsWith("tpgateway/")) {
        this.modelCooldowns.delete(key);
      }
    }
  }

  getEgressStatus() {
    return this.egressRotator ? this.egressRotator.getStatus() : { available: false, mode: "direct" };
  }

  buildCarryoverPrompt(rawPrompt) {
    if (!rawPrompt || isInternalPromptText(rawPrompt) || this.pendingTranscript.length === 0) {
      return rawPrompt;
    }
    const recent = this.pendingTranscript.slice(-4);
    const lines = recent.map((t) => {
      const f = t.files && t.files.length ? ` (File đã tạo: ${t.files.join(", ")})` : "";
      return `- Giáo viên: ${t.user}\n  Trợ lý: ${t.assistant}${f}`;
    });
    return [
      "[Ngữ cảnh hội thoại vừa trao đổi ngay trước đó trong phiên hiện tại — tiếp nối tự nhiên, không nhắc lại khối ngữ cảnh này:]",
      ...lines,
      "[Yêu cầu tiếp theo của giáo viên:]",
      rawPrompt,
    ].join("\n");
  }

  loadSessionState() {
    try {
      if (!fs.existsSync(this.sessionStatePath)) return;
      const saved = JSON.parse(fs.readFileSync(this.sessionStatePath, "utf-8"));
      if (Array.isArray(saved?.pendingTranscript)) {
        this.pendingTranscript = saved.pendingTranscript.slice(-16);
      }
      const curBucket = computeUtcBucket(this.sessionWindowMinutes);
      if (
        this.sessionWindowMinutes > 0 &&
        saved &&
        saved.sessionId &&
        saved.bucketKey === curBucket.key
      ) {
        this.sessionId = saved.sessionId;
        this.sessionBucketKey = saved.bucketKey;
        this.sessionTurnCount = Number(saved.sessionTurnCount) || 0;
      }
    } catch {}
  }

  saveSessionState(bucket) {
    try {
      fs.mkdirSync(path.dirname(this.sessionStatePath), { recursive: true });
      fs.writeFileSync(
        this.sessionStatePath,
        JSON.stringify(
          {
            sessionId: this.sessionId,
            bucketKey: this.sessionBucketKey,
            sessionTurnCount: this.sessionTurnCount,
            pendingTranscript: this.pendingTranscript.slice(-16),
            windowMinutes: this.sessionWindowMinutes,
            windowLabel: bucket ? bucket.label : "",
            startUtc: bucket ? bucket.startUtc : null,
            endUtc: bucket ? bucket.endUtc : null,
            updatedAtUtc: new Date().toISOString(),
          },
          null,
          2
        ),
        "utf-8"
      );
    } catch {}
  }

  setSessionWindowMinutes(minutes) {
    const num = Number(minutes);
    const next = Number.isFinite(num) && num >= 0 ? Math.round(num) : 60;
    if (next !== this.sessionWindowMinutes) {
      if (this.pendingTranscript.length >= 1) {
        void this.distillSessionMemory({ reason: "window-change", rotateSession: false });
      }
      this.sessionWindowMinutes = next;
      const bucket = computeUtcBucket(this.sessionWindowMinutes);
      if (this.sessionWindowMinutes <= 0 || this.sessionBucketKey !== bucket.key) {
        this.sessionId = null;
        this.sessionBucketKey = null;
        this.sessionTurnCount = 0;
        this.loadSessionState();
      }
      this.saveSessionState(bucket);
      this.emit("session-info", this.getSessionInfo());
    }
    return this.getSessionInfo();
  }

  getSessionInfo() {
    const bucket = computeUtcBucket(this.sessionWindowMinutes);
    const activeInBucket =
      this.sessionWindowMinutes > 0 &&
      Boolean(this.sessionId) &&
      this.sessionBucketKey === bucket.key;
    return {
      windowMinutes: this.sessionWindowMinutes,
      bucketKey: bucket.key,
      label: bucket.label,
      startUtc: bucket.startUtc,
      endUtc: bucket.endUtc,
      remainingMinutes: bucket.remainingMinutes,
      sessionId: activeInBucket ? this.sessionId : null,
      turnCount: activeInBucket ? this.sessionTurnCount : 0,
      reusing: activeInBucket,
    };
  }

  resolveCliPath() {
    for (const p of DEFAULT_CLI_PATHS) {
      if (p && fs.existsSync(p)) return p;
    }
    return "opencode";
  }

  async syncGatewayProvider() {
    if (!this.gatewayResolver) return false;
    try {
      const creds = await this.gatewayResolver();
      const serverUrl = String(creds?.serverUrl || "").trim().replace(/\/+$/, "");
      const accessToken = String(creds?.accessToken || "").trim();
      if (!serverUrl || !accessToken) {
        if (this.lastSyncedGatewaySig && fs.existsSync(this.workspaceOpencodeCfgPath)) {
          try { fs.unlinkSync(this.workspaceOpencodeCfgPath); } catch {}
          this.lastSyncedGatewaySig = "";
        }
        return false;
      }

      const sig = `${serverUrl}|${accessToken}`;
      if (sig === this.lastSyncedGatewaySig && fs.existsSync(this.workspaceOpencodeCfgPath)) {
        return true;
      }

      const cfg = {
        providers: {
          tpgateway: {
            name: "EduAgent Fallback Gateway",
            package: "@opencode/ai/providers/openai-compatible",
            settings: {
              baseURL: `${serverUrl}/v1`,
              apiKey: accessToken,
            },
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "X-TP-Preauthorized": "1",
              "ngrok-skip-browser-warning": "1",
            },
            models: {
              "tp-text": {
                name: "EduAgent Gateway Text",
                limit: { context: 128000, output: 16384 },
                capabilities: {
                  tools: true,
                  input: ["text"],
                  output: ["text"],
                },
              },
              "tp-vision": {
                name: "EduAgent Gateway Vision",
                limit: { context: 128000, output: 16384 },
                capabilities: {
                  tools: true,
                  input: ["text", "image"],
                  output: ["text"],
                },
              },
            },
          },
        },
      };

      fs.mkdirSync(this.workspaceDir, { recursive: true });
      fs.writeFileSync(this.workspaceOpencodeCfgPath, JSON.stringify(cfg, null, 2), "utf-8");
      this.lastSyncedGatewaySig = sig;
      return true;
    } catch {
      return false;
    }
  }

  seedOpenCodeAgents() {
    try {
      const cfgRoot = path.join(process.env.USERPROFILE || "", ".config", "opencode");
      const agentsDir = path.join(cfgRoot, "agents");
      const skillDir = path.join(cfgRoot, "skills", "teacher-pet");
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.mkdirSync(skillDir, { recursive: true });

      const libDir = path.join(this.workspaceDir, ".assistant", "lib");
      const uiCfg = path.join(this.workspaceDir, ".assistant", "ui_config.json");
      const skyCfg = path.join(this.workspaceDir, ".assistant", "sky_actions.json");

      const docsmithPath = path.join(agentsDir, "docsmith.md");
      if (!fs.existsSync(docsmithPath)) {
        fs.writeFileSync(
          docsmithPath,
          `---\ndescription: Chuyên gia xuất file Word/Excel chuẩn Tiểu học (CV 2345, phiếu có dòng kẻ viết tay, Excel vnEdu TT27).\nmode: subagent\nmodel: opencode/deepseek-v4.1-flash-free\n---\nBạn là @docsmith — chuyên gia đóng gói học liệu Office cho giáo viên tiểu học.\n1. Luôn import thư viện dựng sẵn: sys.path.insert(0, r"${libDir}"); import primary_office_kit as kit\n2. Giữ nguyên cấu trúc file mẫu gốc, lưu bản sao mới.\n3. Báo cáo ngắn gọn tên file đã tạo trong tối đa 5 dòng.\n`,
          "utf-8"
        );
      }

      const scoutPath = path.join(agentsDir, "scout.md");
      if (!fs.existsSync(scoutPath)) {
        fs.writeFileSync(
          scoutPath,
          `---\ndescription: Chuyên đọc ảnh chụp đề, PDF, tài liệu web và trả bản tóm tắt sạch.\nmode: subagent\nmodel: opencode/nemotron-3.5-super-vl-free\n---\nBạn là @scout — chỉ trích xuất thông tin cốt lõi, ngắn gọn, chính xác từ ảnh/PDF/web và trả tóm tắt sạch.\n`,
          "utf-8"
        );
      }

      const skillPath = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillPath)) {
        fs.writeFileSync(
          skillPath,
          `---\nname: teacher-pet\ndescription: Tùy biến ngoại hình con Pet nổi và dùng primary_office_kit.py xuất Word/Excel tiểu học.\n---\n- Cấu hình ngoại hình Pet (hot-reload): \`${uiCfg}\`\n- Nút bấm nhanh: \`${skyCfg}\`\n- Thư viện Word/Excel: \`sys.path.insert(0, r"${libDir}"); import primary_office_kit as kit\`\n`,
          "utf-8"
        );
      }

      const stewardDir = path.join(cfgRoot, "skills", "data-steward");
      fs.mkdirSync(stewardDir, { recursive: true });
      const stewardSkillPath = path.join(stewardDir, "SKILL.md");
      if (!fs.existsSync(stewardSkillPath)) {
        fs.writeFileSync(
          stewardSkillPath,
          `---\nname: data-steward\ndescription: Quản lý 3 ngăn (01_Tai_Lieu_Goc chỉ đọc -> 02_Thanh_Pham) và ẩn danh SĐT/CCCD học sinh tại máy bằng pii_guard.py.\n---\n- Luôn xuất thành phẩm vào \`02_Thanh_Pham/\`, không sửa file trong \`01_Tai_Lieu_Goc/\`.\n- Dùng \`sys.path.insert(0, r"${libDir}"); import pii_guard as pg\` để che thông tin học sinh tại máy.\n`,
          "utf-8"
        );
      }
    } catch {}
  }

  readServiceInfo() {
    try {
      if (!fs.existsSync(SERVICE_JSON_PATH)) return null;
      const raw = fs.readFileSync(SERVICE_JSON_PATH, "utf-8").trim();
      if (!raw) return null;
      const info = JSON.parse(raw);
      this.serviceInfo = info;
      return info;
    } catch {
      return null;
    }
  }

  async ensureService() {
    this.seedOpenCodeAgents();
    const info = this.readServiceInfo();
    if (info && info.url) {
      const ok = await this.pingService(info);
      if (ok) return info;
    }
    if (fs.existsSync(this.cliPath)) {
      const child = spawn(this.cliPath, ["service", "start"], {
        cwd: path.dirname(this.cliPath),
        windowsHide: true,
        detached: true,
        stdio: "ignore",
        env: buildChildEnv(),
      });
      child.unref();
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const fresh = this.readServiceInfo();
        if (fresh && (await this.pingService(fresh))) return fresh;
      }
    }
    return this.readServiceInfo();
  }

  pingService(info) {
    return new Promise((resolve) => {
      try {
        const u = new URL("/api/config", info.url);
        const auth = Buffer.from(`opencode:${info.password || ""}`).toString("base64");
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: "GET",
            headers: { Authorization: `Basic ${auth}` },
            timeout: 2000,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode >= 200 && res.statusCode < 500);
          }
        );
        req.on("error", () => resolve(false));
        req.on("timeout", () => {
          req.destroy();
          resolve(false);
        });
        req.end();
      } catch {
        resolve(false);
      }
    });
  }

  async connectSSE() {
    let info = this.readServiceInfo();
    if (!info || !info.url || !(await this.pingService(info))) {
      this.emit("service-status", { connected: false, detail: "Đang khởi động OpenCode Infinite..." });
      info = await this.ensureService();
    }
    if (!info || !info.url) {
      this.emit("service-status", { connected: false, detail: "Đang chờ OpenCode Infinite..." });
      setTimeout(() => this.connectSSE(), 5000);
      return;
    }
    if (this.sseReq) {
      try { this.sseReq.destroy(); } catch {}
    }

    const u = new URL("/api/event", info.url);
    const auth = Buffer.from(`opencode:${info.password || ""}`).toString("base64");
    let buffer = "";

    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: "GET",
        headers: {
          Authorization: `Basic ${auth}`,
          Accept: "text/event-stream",
        },
      },
      (res) => {
        this.sseConnected = res.statusCode === 200;
        this.emit("service-status", {
          connected: this.sseConnected,
          url: info.url,
          version: info.version,
        });
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) {
            const dataLine = frame
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim())
              .join("\n");
            if (!dataLine) continue;
            try {
              const evt = JSON.parse(dataLine);
              this.handleSseEvent(evt);
            } catch {}
          }
        });
        res.on("end", () => {
          this.emit("service-status", { connected: false, detail: "SSE disconnected" });
          setTimeout(() => this.connectSSE(), 4000);
        });
      }
    );

    req.on("error", () => {
      this.emit("service-status", { connected: false, detail: "Đang chờ OpenCode Infinite..." });
      setTimeout(() => this.connectSSE(), 5000);
    });
    req.end();
    this.sseReq = req;
  }

  handleSseEvent(evt) {
    const type = evt.type || evt?.payload?.type || "";
    const data = evt.data || evt.properties || evt?.payload?.data || evt?.payload?.properties || {};
    const props = evt.properties || evt?.payload?.properties || data || evt;

    // Real-time token delta & step streaming for the active foreground chat session
    const track = this.activeStreamTrack;
    if (track) {
      const evtSid = data.sessionID || data?.session?.id || "";
      if (!track.locked && evtSid) {
        const evtDir = evt.location?.directory || data?.location?.directory || "";
        if (!evtDir || path.resolve(evtDir).toLowerCase() === track.workspaceNorm) {
          track.targetSid = evtSid;
          track.locked = true;
        }
      }

      if (track.targetSid && evtSid === track.targetSid) {
        if (type === "session.step.first-token" || type === "session.reasoning.started") {
          track.onActivity();
          if (!track.hasEmittedAnyText) {
            this.emit("stream-chunk", { kind: "thinking", text: "Đang suy luận & sắp xếp ý" });
          }
        } else if (type === "session.text.delta") {
          const delta = typeof data.delta === "string" ? data.delta : "";
          if (delta) {
            track.onActivity();
            const partKey = `${data.assistantMessageID || "msg"}:${data.ordinal ?? 0}`;
            let outDelta = delta;
            if (track.activePartKey && track.activePartKey !== partKey && track.hasEmittedAnyText) {
              outDelta = `\n\n${delta}`;
            }
            track.activePartKey = partKey;
            track.sawSseDelta = true;
            track.hasEmittedAnyText = true;
            this.emit("stream-chunk", { kind: "text", text: outDelta, delta: true });
          }
        } else if (type.includes("tool") && (data.tool || data.name)) {
          const toolName = String(data.tool || data.name);
          const callId = String(data.callID || data.id || toolName);
          if (!track.seenToolCalls.has(callId)) {
            track.seenToolCalls.add(callId);
            track.onActivity();
            this.emit("stream-chunk", { kind: "tool", text: `> ${toolName}` });
          }
        }
      }
    }

    if (type.includes("question") || type.includes("permission")) {
      this.emit("pet-state", { state: "needs_input", label: "Em có câu hỏi cần cô chốt ạ" });
    } else if (type.includes("busy") || type.includes("running")) {
      this.emit("pet-state", { state: "running", label: "Đang xử lý..." });
    } else if (type.includes("idle")) {
      this.emit("pet-state", { state: "ready", label: "Xong rồi cô ơi!" });
    } else if (type.includes("error")) {
      this.emit("pet-state", { state: "blocked", label: "Gặp trục trặc nhỏ" });
    }
    this.emit("sse-raw", { type, props });
  }

  isVisionRequest(role, files = []) {
    return (
      role === "vision" ||
      files.some((f) => /\.(png|jpe?g|webp|bmp|pdf)$/i.test(f))
    );
  }

  pickLadder(role, files = []) {
    if (this.isVisionRequest(role, files)) {
      return MODEL_LADDERS.vision;
    }
    if (files.some((f) => /\.(wav|mp3|m4a|ogg|webm)$/i.test(f))) {
      return MODEL_LADDERS.audio;
    }
    return MODEL_LADDERS[role] || MODEL_LADDERS.orchestrator;
  }

  buildEffectiveLadder({ role, files = [], modelOverride = null, gatewayReady = false }) {
    const base = this.pickLadder(role, files);
    const raw = modelOverride ? [modelOverride, ...base] : [...base];
    const seen = new Set();
    const healthy = [];
    const cooled = [];

    for (const m of raw) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      if (this.isModelCoolingDown(m)) {
        cooled.push({ model: m, exp: this.modelCooldowns.get(m) || 0 });
      } else {
        healthy.push(m);
      }
    }

    // Append Gateway rescue rung after healthy local free models (handles shared school Wi-Fi NAT 429s)
    if (gatewayReady) {
      const gwModel = this.isVisionRequest(role, files) ? "tpgateway/tp-vision" : "tpgateway/tp-text";
      if (!seen.has(gwModel)) {
        seen.add(gwModel);
        if (!this.isModelCoolingDown(gwModel)) {
          healthy.push(gwModel);
        } else {
          cooled.push({ model: gwModel, exp: this.modelCooldowns.get(gwModel) || 0 });
        }
      }
    }

    // Last resort: if every model is cooling down, try the soonest-to-expire one rather than failing immediately
    cooled.sort((a, b) => a.exp - b.exp);
    if (healthy.length === 0 && cooled.length > 0) {
      return [cooled[0].model];
    }
    if (cooled.length > 0 && !gatewayReady) {
      healthy.push(cooled[0].model);
    }
    return healthy;
  }

  scheduleIdleDistill() {
    if (this.idleDistillTimer) {
      clearTimeout(this.idleDistillTimer);
      this.idleDistillTimer = null;
    }
    if (this.pendingTranscript.length < 2) return;
    this.idleDistillTimer = setTimeout(() => {
      this.idleDistillTimer = null;
      if (!this.isBusy() && this.pendingTranscript.length >= 2) {
        void this.distillSessionMemory({ reason: "idle", rotateSession: false });
      }
    }, IDLE_DISTILL_MS);
  }

  recordTurnForDistillation({ prompt, reply, artifacts = [] }) {
    const cleanUser = scrubPiiText(prompt).replace(/\s+/g, " ").trim().slice(0, 360);
    const cleanReply = scrubPiiText(reply).replace(/\s+/g, " ").trim().slice(0, 460);
    if (!cleanUser) return;
    this.pendingTranscript.push({
      at: formatLocalHm(Date.now()),
      user: cleanUser,
      assistant: cleanReply,
      files: (artifacts || []).map((a) => a.name).filter(Boolean),
    });
    if (this.pendingTranscript.length > 16) {
      this.pendingTranscript = this.pendingTranscript.slice(-16);
    }
  }

  pickDistillerCandidates(gatewayReady) {
    const candidates = [
      "opencode/deepseek-v4.1-flash-free#low",
      "opencode/hy4-flash-free#low",
      "opencode/muse-ember-1.1-free#low",
    ].filter((m) => !this.isModelCoolingDown(m));
    if (gatewayReady && !this.isModelCoolingDown("tpgateway/tp-text")) {
      candidates.push("tpgateway/tp-text");
    }
    return candidates.length > 0 ? candidates : ["opencode/deepseek-v4.1-flash-free#low"];
  }

  async distillSessionMemory({ reason = "rollover", rotateSession = false } = {}) {
    if (this.distilling || this.pendingTranscript.length === 0) return false;
    if (this.isBusy() && reason === "idle") {
      this.scheduleIdleDistill();
      return false;
    }

    this.distilling = true;
    const snapshot = [...this.pendingTranscript];
    this.pendingTranscript = [];
    this.saveSessionState(computeUtcBucket(this.sessionWindowMinutes));

    try {
      let currentYaml = "";
      if (fs.existsSync(this.userStatePath)) {
        currentYaml = fs.readFileSync(this.userStatePath, "utf-8");
      }

      // Step 1: Local JS pre-filter (85% token reduction, zero tool logs, PII already scrubbed)
      const compactDialogue = snapshot
        .map((t, idx) => {
          const filesNote = t.files && t.files.length ? ` [File xuất: ${t.files.join(", ")}]` : "";
          return `[#${idx + 1} ${t.at}]\n- Giáo viên: ${t.user}\n- Trợ lý: ${t.assistant}${filesNote}`;
        })
        .join("\n");

      const distillPrompt = [
        "NHIỆM VỤ CHƯNG CẤT TRÍ NHỚ NGƯỜI DÙNG (KHÔNG DÙNG TOOL, CHỈ IN RA NỘI DUNG YAML THUẦN):",
        "Dựa trên HỒ SƠ HIỆN TẠI và TÓM LƯỢC PHIÊN VỪA QUA, hãy xuất lại bản cập nhật cho `user_state.yaml` theo đúng cấu trúc 5 khối:",
        "1. `teacher_profile`: thông tin trường/cấp, bộ sách, lớp chủ nhiệm, sĩ số, môn dạy, `class_notes` (đặc điểm nhận thức chung của lớp; TUYỆT ĐỐI KHÔNG lưu tên thật, SĐT hay CCCD học sinh).",
        "2. `active_workbench`: ghi đè tiến độ mới nhất (`current_week`, `current_math_topic`, `current_vietnamese_topic`, `exam_stage`, `last_deliverable`).",
        "3. `style_preferences`: danh sách tối đa 6 dòng gu định dạng/văn phong ngầm rút từ cách cô hỏi & sửa bài (số câu quen dùng, tỷ lệ trắc nghiệm/tự luận, cách xưng hô, độ dài lời phê TT27).",
        "4. `feedback_rules`: danh sách tối đa 12 quy tắc rút kinh nghiệm cứng quan trọng nhất (gộp các ý trùng nhau, giữ nguyên các luật cũ còn giá trị).",
        "5. `last_session_handoff`: tối đa 3 gạch đầu dòng cực gọn ghi phiên vừa đóng đã làm xong gì và việc gì đang dang dở/hẹn làm tiếp.",
        "",
        "QUY TẮC NÉN CỨNG: Toàn bộ YAML xuất ra PHẢI <= 58 dòng, ghi đè thông tin cũ thay vì nối đuôi, không bọc giải thích thừa.",
        "",
        "--- HỒ SƠ HIỆN TẠI ---",
        currentYaml || "(chưa có)",
        "",
        "--- TÓM LƯỢC PHIÊN VỪA QUA ---",
        compactDialogue,
      ].join("\n");

      const gatewayReady = await this.syncGatewayProvider();
      const candidates = this.pickDistillerCandidates(gatewayReady);
      let updatedYaml = null;

      for (const model of candidates) {
        const out = await this.execDistillOnce({ prompt: distillPrompt, model });
        if (out.hitLimit) {
          this.markModelCooldown(model);
          continue;
        }
        if (out.ok && out.text) {
          updatedYaml = sanitizeDistilledYaml(out.text);
          if (updatedYaml) break;
        }
      }

      if (!updatedYaml) {
        // Restore transcript snapshot if distillation couldn't complete so nothing is lost
        this.pendingTranscript = [...snapshot, ...this.pendingTranscript].slice(-16);
        this.saveSessionState(computeUtcBucket(this.sessionWindowMinutes));
        return false;
      }

      // Backup previous user_state.yaml before atomic write
      const backupDir = path.join(this.assistantDir, "backups");
      fs.mkdirSync(backupDir, { recursive: true });
      if (currentYaml) {
        fs.writeFileSync(path.join(backupDir, "user_state.prev.yaml"), currentYaml, "utf-8");
      }
      const tmpOut = `${this.userStatePath}.tmp`;
      fs.writeFileSync(tmpOut, updatedYaml, "utf-8");
      fs.renameSync(tmpOut, this.userStatePath);

      if (rotateSession && !this.isBusy()) {
        this.sessionId = null;
        this.sessionTurnCount = 0;
        this.saveSessionState(computeUtcBucket(this.sessionWindowMinutes));
        this.emit("session-info", this.getSessionInfo());
      }
      return true;
    } catch {
      this.pendingTranscript = [...snapshot, ...this.pendingTranscript].slice(-16);
      return false;
    } finally {
      this.distilling = false;
    }
  }

  execDistillOnce({ prompt, model }) {
    return new Promise((resolve) => {
      const isGateway = String(model).startsWith("tpgateway/");
      const proxyUrl = isGateway ? null : this.egressRotator.getActiveProxyUrl();
      // Run standalone from workspaceDir so tpgateway config & per-request WARP proxy are isolated, with a strict 45s timeout
      const args = ["--standalone", "run", "--model", model, "--format", "json", "--auto", prompt];
      const proc = spawn(this.cliPath, args, {
        cwd: this.workspaceDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildChildEnv({ proxyUrl }),
      });

      let textChunks = [];
      let lineBuf = "";
      let hitLimit = false;
      let ephemeralSid = null;
      const killTimer = setTimeout(() => {
        try { proc.kill(); } catch {}
      }, 45000);

      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (LIMIT_REGEX.test(trimmed)) hitLimit = true;
        try {
          const obj = JSON.parse(trimmed);
          const sid = obj.sessionID || obj.sessionId || obj?.part?.sessionID;
          if (sid) ephemeralSid = sid;
          const ptype = obj.type || obj?.part?.type || "";
          if (ptype === "text" || obj?.part?.type === "text") {
            const t = obj.text || obj?.part?.text || "";
            if (t) textChunks.push(t);
          } else if (ptype === "error" || obj.error) {
            const emsg = JSON.stringify(obj.error || obj);
            if (LIMIT_REGEX.test(emsg)) hitLimit = true;
          }
        } catch {
          if (!trimmed.startsWith("timestamp=")) textChunks.push(trimmed);
        }
      };

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || "";
        for (const l of lines) parseLine(l);
      });
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        if (LIMIT_REGEX.test(chunk)) hitLimit = true;
      });
      proc.on("close", (code) => {
        clearTimeout(killTimer);
        if (lineBuf.trim()) parseLine(lineBuf);
        if (ephemeralSid) this.cleanupEphemeralSession(ephemeralSid);
        resolve({ ok: code === 0 && !hitLimit, hitLimit, text: textChunks.join("\n").trim() });
      });
      proc.on("error", () => {
        clearTimeout(killTimer);
        resolve({ ok: false, hitLimit: false, text: "" });
      });
    });
  }

  async runPrompt({ prompt, files = [], role = "orchestrator", modelOverride = null, newSession = false }) {
    if (this.isBusy()) {
      return {
        ok: false,
        busyRejected: true,
        text: "Em đang xử lý yêu cầu trước đó, thầy/cô chờ em vài giây nhé!",
        artifacts: [],
      };
    }

    this.runningPrompt = true;
    if (this.idleDistillTimer) {
      clearTimeout(this.idleDistillTimer);
      this.idleDistillTimer = null;
    }

    try {
      await this.ensureService();
      const gatewayReady = await this.syncGatewayProvider();

      // Evaluate UTC time-window bucket before invoking CLI
      const bucket = computeUtcBucket(this.sessionWindowMinutes);
      let forceNew = Boolean(newSession) || this.sessionWindowMinutes <= 0;
      if (!forceNew && this.sessionBucketKey !== bucket.key) {
        // UTC window rolled over -> distill previous session traits in background and open clean window session
        if (this.pendingTranscript.length >= 1) {
          void this.distillSessionMemory({ reason: "bucket-rollover", rotateSession: false });
        }
        this.sessionId = null;
        this.sessionBucketKey = bucket.key;
        this.sessionTurnCount = 0;
        forceNew = true;
      }

      const ladder = this.buildEffectiveLadder({
        role,
        files,
        modelOverride,
        gatewayReady,
      });
      const localModels = ladder.filter((m) => !String(m).startsWith("tpgateway/"));
      const gatewayModels = ladder.filter((m) => String(m).startsWith("tpgateway/"));

      // If egress IP epoch changed since last turn (e.g. sticky WARP expired back to Direct),
      // mint a fresh session ID with seamless context carryover so OpenCode Zen never correlates across IPs.
      const currentEpoch = this.egressRotator.getEpoch();
      let needCarryover = false;
      if (!forceNew && this.sessionId && currentEpoch !== this.sessionEgressEpoch) {
        forceNew = true;
        needCarryover = true;
      }

      const finalizeSuccess = (res, model) => {
        this.clearModelCooldown(model);
        this.sessionEgressEpoch = this.egressRotator.getEpoch();

        if (this.sessionWindowMinutes > 0 && this.sessionId) {
          this.sessionBucketKey = bucket.key;
          if (res.ok) this.sessionTurnCount += 1;
          this.saveSessionState(bucket);
        } else if (this.sessionWindowMinutes <= 0) {
          this.sessionId = null;
          this.sessionBucketKey = null;
          this.sessionTurnCount = 0;
        }
        this.emit("session-info", this.getSessionInfo());

        if (res.ok) {
          const artifacts = this.detectRecentArtifacts(res.startedAt);
          // Record the teacher's clean original prompt (never the carryover wrapper)
          this.recordTurnForDistillation({ prompt, reply: res.text, artifacts });
          this.saveSessionState(bucket);

          if (this.sessionWindowMinutes > 0 && this.sessionTurnCount >= MAX_TURNS_BEFORE_COMPACT) {
            setTimeout(() => {
              void this.distillSessionMemory({ reason: "turn-compaction", rotateSession: true });
            }, 300);
          } else {
            this.scheduleIdleDistill();
          }

          this.emit("pet-state", {
            state: res.needsInput ? "needs_input" : "ready",
            label: res.needsInput ? "Cần cô chốt thêm 1 ý" : "Xong rồi cô ơi!",
          });
          return { ...res, model, artifacts, sessionInfo: this.getSessionInfo() };
        }

        this.emit("pet-state", { state: "blocked", label: "Có lỗi khi chạy tác vụ" });
        return { ...res, model, artifacts: [], sessionInfo: this.getSessionInfo() };
      };

      // ===== TIER 1: Current Egress (Direct residential IP, or warm Sticky WARP if already active) =====
      let consecutiveLimits = 0;
      let shouldRotateIp = false;

      for (const model of localModels) {
        const activeProxy = this.egressRotator.getActiveProxyUrl();
        const displayModel = model.split("/")[1] || model;
        this.emit("pet-state", {
          state: "running",
          label: `Đang làm việc (${displayModel})...`,
        });

        const promptToSend = needCarryover ? this.buildCarryoverPrompt(prompt) : prompt;
        const res = await this.execCliOnce({
          prompt: promptToSend,
          rawPrompt: prompt,
          files,
          model,
          newSession: forceNew,
          bucket,
          proxyUrl: activeProxy,
        });

        if (res.networkOffline && !activeProxy) {
          this.emit("pet-state", { state: "blocked", label: "Mất kết nối mạng" });
          return {
            ok: false,
            networkOffline: true,
            text: "Máy đang mất kết nối Wi-Fi / Internet. Lượt dùng hôm nay của thầy/cô không bị trừ.",
            artifacts: [],
          };
        }

        if (res.proxyDead && activeProxy) {
          // Warm wireproxy died after laptop sleep/Wi-Fi switch -> drop dead tunnel and rotate cleanly
          this.egressRotator.invalidateCurrent();
          shouldRotateIp = true;
          break;
        }

        if (!res.hitLimit) {
          return finalizeSuccess(res, model);
        }

        this.markModelCooldown(model);
        consecutiveLimits += 1;

        // Fast-path: if entire IP free allowance is burned (FreeUsageLimitError) or 2 models 429'd in a row,
        // stop wasting time on the remaining local models on the same burned IP -> rotate Exit IP immediately!
        if (res.hitIpQuota || consecutiveLimits >= 2) {
          shouldRotateIp = true;
          break;
        }

        this.emit("stream-chunk", {
          kind: "system",
          text: `[Hot-Swap] ${displayModel} đang bận -> chuyển sang nguồn tiếp theo...`,
        });
      }

      // ===== TIER 2: On-Demand Cloudflare WARP Fresh-IP Rotation (solves 30+ teachers on 1 school NAT IP) =====
      if ((shouldRotateIp || consecutiveLimits > 0) && this.egressRotator.isAvailable() && localModels.length > 0) {
        for (let rotIdx = 0; rotIdx < MAX_WARP_ROTATIONS_PER_TURN; rotIdx++) {
          if (!this.egressRotator.isAvailable()) break;
          this.emit("pet-state", {
            state: "running",
            label: "Đang chuyển sang đường truyền ưu tiên...",
          });

          const rot = await this.egressRotator.rotateExitIp("ip_quota_limit");
          if (!rot.ok || !rot.proxyUrl) {
            break; // School firewall blocked UDP or /reg unreachable -> fall straight to Tier 3 Gateway
          }

          // Fresh Exit IP -> reset per-model 429 cooldowns and mint a fresh un-correlated session with context carryover
          this.clearLocalModelCooldowns();
          const freshModels = (modelOverride ? [modelOverride, ...this.pickLadder(role, files)] : this.pickLadder(role, files))
            .filter((m, idx, arr) => m && !String(m).startsWith("tpgateway/") && arr.indexOf(m) === idx)
            .slice(0, 2);

          let burnedAgain = false;
          for (const model of freshModels) {
            const displayModel = model.split("/")[1] || model;
            this.emit("pet-state", {
              state: "running",
              label: `Đang làm việc (${displayModel})...`,
            });

            const res = await this.execCliOnce({
              prompt: this.buildCarryoverPrompt(prompt),
              rawPrompt: prompt,
              files,
              model,
              newSession: true, // CRITICAL: fresh session ID on new Exit IP prevents session-correlation 429
              bucket,
              proxyUrl: rot.proxyUrl,
            });

            if (res.proxyDead) {
              this.egressRotator.invalidateCurrent();
              burnedAgain = true;
              break;
            }

            if (!res.hitLimit) {
              return finalizeSuccess(res, model);
            }

            this.markModelCooldown(model);
            if (res.hitIpQuota) {
              this.egressRotator.markCurrentBurned();
              burnedAgain = true;
              break;
            }
          }

          if (!burnedAgain) break;
        }
      }

      // ===== TIER 3: Control Plane Multi-Key AI Gateway (Direct TCP HTTPS 443, bypasses school UDP blocks) =====
      for (const gwModel of gatewayModels) {
        this.emit("pet-state", {
          state: "running",
          label: "Đang làm việc (kênh dự phòng ổn định)...",
        });

        const res = await this.execCliOnce({
          prompt: this.sessionId && !forceNew ? prompt : this.buildCarryoverPrompt(prompt),
          rawPrompt: prompt,
          files,
          model: gwModel,
          newSession: forceNew,
          bucket,
          proxyUrl: null, // Always direct to Control Plane (never route through WARP)
        });

        if (!res.hitLimit) {
          return finalizeSuccess(res, gwModel);
        }
        this.markModelCooldown(gwModel);
      }

      // ===== TIER 4: Graceful Zero-Loss Quota Refund =====
      this.emit("pet-state", { state: "blocked", label: "Các nguồn AI tạm chạm trần" });
      return {
        ok: false,
        hitLimit: true,
        exhaustedAll: true,
        text: "Tất cả nguồn AI (bao gồm dự phòng) đều tạm chạm giới hạn. Lượt dùng hôm nay của thầy/cô không bị trừ.",
        artifacts: [],
      };
    } finally {
      this.runningPrompt = false;
    }
  }

  async runTaskIsolated({ prompt, files = [], role = "vision", modelOverride = null, timeoutMs = 120000 }) {
    if (this.isBusy()) {
      return {
        ok: false,
        busyRejected: true,
        text: "Trợ lý đang bận xử lý tác vụ khác, vui lòng thử lại sau vài giây.",
      };
    }

    this.runningPrompt = true;
    try {
      await this.ensureService();
      const gatewayReady = await this.syncGatewayProvider();
      const ladder = this.buildEffectiveLadder({
        role,
        files,
        modelOverride,
        gatewayReady,
      });
      const localModels = ladder.filter((m) => !String(m).startsWith("tpgateway/"));
      const gatewayModels = ladder.filter((m) => String(m).startsWith("tpgateway/"));

      // Tier 1: Current Egress (Direct or warm Sticky WARP)
      let consecutiveLimits = 0;
      let shouldRotateIp = false;
      for (const model of localModels) {
        const activeProxy = this.egressRotator.getActiveProxyUrl();
        const out = await this.execStandaloneOnce({ prompt, files, model, timeoutMs, proxyUrl: activeProxy });
        if (out.networkOffline && !activeProxy) {
          return {
            ok: false,
            networkOffline: true,
            text: "Máy đang mất kết nối Wi-Fi / Internet. Lượt dùng hôm nay của thầy/cô không bị trừ.",
          };
        }
        if (out.proxyDead && activeProxy) {
          this.egressRotator.invalidateCurrent();
          shouldRotateIp = true;
          break;
        }
        if (!out.hitLimit) {
          this.clearModelCooldown(model);
          return { ...out, model };
        }
        this.markModelCooldown(model);
        consecutiveLimits += 1;
        if (out.hitIpQuota || consecutiveLimits >= 2) {
          shouldRotateIp = true;
          break;
        }
      }

      // Tier 2: On-Demand WARP Fresh-IP Rotation
      if ((shouldRotateIp || consecutiveLimits > 0) && this.egressRotator.isAvailable() && localModels.length > 0) {
        for (let rotIdx = 0; rotIdx < MAX_WARP_ROTATIONS_PER_TURN; rotIdx++) {
          if (!this.egressRotator.isAvailable()) break;
          const rot = await this.egressRotator.rotateExitIp("isolated_quota_limit");
          if (!rot.ok || !rot.proxyUrl) break;

          this.clearLocalModelCooldowns();
          const freshModels = (modelOverride ? [modelOverride, ...this.pickLadder(role, files)] : this.pickLadder(role, files))
            .filter((m, idx, arr) => m && !String(m).startsWith("tpgateway/") && arr.indexOf(m) === idx)
            .slice(0, 2);

          let burnedAgain = false;
          for (const model of freshModels) {
            const out = await this.execStandaloneOnce({ prompt, files, model, timeoutMs, proxyUrl: rot.proxyUrl });
            if (out.proxyDead) {
              this.egressRotator.invalidateCurrent();
              burnedAgain = true;
              break;
            }
            if (!out.hitLimit) {
              this.clearModelCooldown(model);
              return { ...out, model };
            }
            this.markModelCooldown(model);
            if (out.hitIpQuota) {
              this.egressRotator.markCurrentBurned();
              burnedAgain = true;
              break;
            }
          }
          if (!burnedAgain) break;
        }
      }

      // Tier 3: Control Plane Multi-Key AI Gateway (Direct TCP 443)
      for (const gwModel of gatewayModels) {
        const out = await this.execStandaloneOnce({ prompt, files, model: gwModel, timeoutMs, proxyUrl: null });
        if (!out.hitLimit) {
          this.clearModelCooldown(gwModel);
          return { ...out, model: gwModel };
        }
        this.markModelCooldown(gwModel);
      }

      return {
        ok: false,
        hitLimit: true,
        text: "Tất cả nguồn AI đều tạm chạm giới hạn. Lượt dùng hôm nay của thầy/cô không bị trừ.",
      };
    } finally {
      this.runningPrompt = false;
    }
  }

  execStandaloneOnce({ prompt, files = [], model, timeoutMs = 120000, proxyUrl = null }) {
    return new Promise((resolve) => {
      const args = ["--standalone", "run", "--model", model, "--format", "json", "--auto"];
      for (const f of files) {
        if (f && fs.existsSync(f)) {
          args.push("--file", f);
        }
      }
      args.push(prompt);

      const proc = spawn(this.cliPath, args, {
        cwd: this.workspaceDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildChildEnv({ proxyUrl }),
      });
      this.activeProc = proc;

      let textChunks = [];
      let stderrBuf = "";
      let lineBuf = "";
      let hitLimit = false;
      let hitIpQuota = false;
      let proxyDead = false;
      let networkOffline = false;
      let timedOut = false;
      let ephemeralSid = null;

      const classifyText = (s) => {
        if (!s) return;
        if (LIMIT_REGEX.test(s)) hitLimit = true;
        if (IP_QUOTA_REGEX.test(s)) { hitLimit = true; hitIpQuota = true; }
        if (PROXY_DEAD_REGEX.test(s)) proxyDead = true;
        if (OFFLINE_REGEX.test(s)) networkOffline = true;
      };

      const killTimer = setTimeout(() => {
        timedOut = true;
        try { proc.kill(); } catch {}
      }, timeoutMs);

      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        classifyText(trimmed);
        try {
          const obj = JSON.parse(trimmed);
          const sid = obj.sessionID || obj.sessionId || obj?.part?.sessionID;
          if (sid) ephemeralSid = sid;
          const ptype = obj.type || obj?.part?.type || "";
          if (ptype === "text" || obj?.part?.type === "text") {
            const t = obj.text || obj?.part?.text || "";
            if (t) textChunks.push(t);
          } else if (ptype === "error" || obj.error) {
            const emsg = JSON.stringify(obj.error || obj);
            classifyText(emsg);
            stderrBuf += emsg + "\n";
          }
        } catch {
          if (!trimmed.startsWith("timestamp=")) textChunks.push(trimmed);
        }
      };

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || "";
        for (const l of lines) parseLine(l);
      });
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        stderrBuf += chunk;
        classifyText(chunk);
      });
      proc.on("close", (code) => {
        clearTimeout(killTimer);
        if (lineBuf.trim()) parseLine(lineBuf);
        this.activeProc = null;
        if (ephemeralSid) this.cleanupEphemeralSession(ephemeralSid);
        const finalText = textChunks.join("\n").trim();
        resolve({
          ok: !timedOut && code === 0 && !hitLimit && !proxyDead && !networkOffline,
          code: timedOut ? -2 : code,
          hitLimit,
          hitIpQuota,
          proxyDead,
          networkOffline,
          text: timedOut
            ? "Quá thời gian chờ AI phản hồi."
            : (finalText || stderrBuf.trim() || ""),
        });
      });
      proc.on("error", (err) => {
        clearTimeout(killTimer);
        this.activeProc = null;
        resolve({
          ok: false,
          code: -1,
          hitLimit: false,
          hitIpQuota: false,
          proxyDead: false,
          networkOffline: false,
          text: `Không chạy được opencode-cli.exe: ${err.message}`,
        });
      });
    });
  }

  execCliOnce({ prompt, rawPrompt = null, files, model, newSession, bucket, proxyUrl = null }) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const promptForInternalCheck = rawPrompt !== null ? rawPrompt : prompt;
      const isInternal = isInternalPromptText(promptForInternalCheck);
      const args = ["run", "--model", model, "--format", "json", "--auto"];
      // IMPORTANT: When proxyUrl is active, we MUST run --standalone so HTTPS_PROXY applies directly
      // to this execution instead of delegating to the unproxied background daemon!
      const useStandalone = !this.sseConnected || Boolean(proxyUrl) || String(model).startsWith("tpgateway/");
      if (useStandalone) {
        args.unshift("--standalone");
      }
      if (this.sessionId && !newSession) {
        args.push("--session", this.sessionId);
      }
      for (const f of files) {
        if (f && fs.existsSync(f)) {
          args.push("--file", f);
        }
      }
      args.push(prompt);

      const proc = spawn(this.cliPath, args, {
        cwd: this.workspaceDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildChildEnv({ proxyUrl }),
      });
      this.activeProc = proc;

      let textChunks = [];
      let stderrBuf = "";
      let lineBuf = "";
      let hitLimit = false;
      let hitIpQuota = false;
      let proxyDead = false;
      let networkOffline = false;
      let needsInput = false;
      let stalled = false;
      let idleTimer = null;
      let emittedToUi = false;
      const prevSessionId = newSession ? null : this.sessionId;
      let observedSid = null;

      const classifyText = (s) => {
        if (!s) return;
        if (LIMIT_REGEX.test(s)) hitLimit = true;
        if (IP_QUOTA_REGEX.test(s)) { hitLimit = true; hitIpQuota = true; }
        if (PROXY_DEAD_REGEX.test(s)) proxyDead = true;
        if (OFFLINE_REGEX.test(s)) networkOffline = true;
      };

      const triggerStall = (reason) => {
        if (stalled) return;
        stalled = true;
        hitLimit = true; // trigger cooldown + automatic hot-swap to next model / gateway
        stderrBuf += `\n[${reason}]`;
        try { proc.kill(); } catch {}
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => triggerStall("Model phản hồi quá lâu (95s không có dữ liệu)"), CLI_IDLE_STALL_MS);
      };
      resetIdleTimer();

      let streamTrack = null;
      if (!useStandalone && !isInternal) {
        const initialSid = !newSession && this.sessionId ? this.sessionId : null;
        streamTrack = {
          targetSid: initialSid,
          locked: Boolean(initialSid),
          workspaceNorm: path.resolve(this.workspaceDir).toLowerCase(),
          activePartKey: null,
          sawSseDelta: false,
          hasEmittedAnyText: false,
          seenToolCalls: new Set(),
          onActivity: () => {
            emittedToUi = true;
            resetIdleTimer();
          },
        };
        this.activeStreamTrack = streamTrack;
      }

      const hardTimer = setTimeout(() => triggerStall("Quá thời gian tối đa (6 phút)"), CLI_HARD_TIMEOUT_MS);

      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        classifyText(trimmed);
        try {
          const obj = JSON.parse(trimmed);
          const sid = obj.sessionID || obj.sessionId || obj?.part?.sessionID;
          if (sid) {
            observedSid = sid;
            if (streamTrack) {
              streamTrack.targetSid = sid;
              streamTrack.locked = true;
            }
            if (this.sessionWindowMinutes > 0) {
              this.sessionId = sid;
              if (bucket) this.sessionBucketKey = bucket.key;
            }
          }

          const ptype = obj.type || obj?.part?.type || "";
          if (ptype === "text" || obj?.part?.type || "") {
            if (ptype === "text" || obj?.part?.type === "text") {
              const t = obj.text || obj?.part?.text || "";
              if (t) {
                textChunks.push(t);
                if (streamTrack && streamTrack.sawSseDelta) {
                  // Already streamed token-by-token over SSE; reset flag for any next step after tool use
                  streamTrack.sawSseDelta = false;
                } else if (!isInternal) {
                  const prefix = textChunks.length > 1 || (streamTrack && streamTrack.hasEmittedAnyText) ? "\n\n" : "";
                  if (streamTrack) streamTrack.hasEmittedAnyText = true;
                  emittedToUi = true;
                  this.emit("stream-chunk", { kind: "text", text: prefix + t, delta: false });
                }
              }
            } else if (ptype === "tool_use" || ptype === "tool" || obj?.part?.type === "tool") {
              const toolName = obj.tool || obj?.part?.tool || "tool";
              const callId = String(obj.callID || obj?.part?.callID || obj?.part?.id || toolName);
              if (toolName === "question") needsInput = true;
              this.emit("pet-state", { state: needsInput ? "needs_input" : "running", label: `Đang chạy: ${toolName}` });
              if (!streamTrack || !streamTrack.seenToolCalls.has(callId)) {
                if (streamTrack) streamTrack.seenToolCalls.add(callId);
                this.emit("stream-chunk", { kind: "tool", text: `> ${toolName}` });
              }
            } else if (ptype === "error" || obj.error) {
              const emsg = JSON.stringify(obj.error || obj);
              classifyText(emsg);
              stderrBuf += emsg + "\n";
            }
          } else if (obj.error) {
            const emsg = JSON.stringify(obj.error);
            classifyText(emsg);
            stderrBuf += emsg + "\n";
          }
        } catch {
          if (!trimmed.startsWith("timestamp=")) {
            textChunks.push(trimmed);
            if (!isInternal) {
              emittedToUi = true;
              this.emit("stream-chunk", { kind: "text", text: trimmed, delta: false });
            }
          }
        }
      };

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk) => {
        resetIdleTimer();
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || "";
        for (const l of lines) parseLine(l);
      });

      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        resetIdleTimer();
        stderrBuf += chunk;
        classifyText(chunk);
      });

      proc.on("close", (code) => {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        if (this.activeStreamTrack === streamTrack) this.activeStreamTrack = null;
        if (lineBuf.trim()) parseLine(lineBuf);
        this.activeProc = null;
        const finalText = textChunks.join("\n").trim();
        const failed = stalled || hitLimit || proxyDead || networkOffline || code !== 0;
        if (failed && (emittedToUi || (streamTrack && streamTrack.hasEmittedAnyText))) {
          // Clear any partial text in the UI bubble if this attempt failed and is about to hot-swap
          this.emit("stream-chunk", { kind: "reset", text: "" });
        }
        if (failed && observedSid && observedSid !== prevSessionId) {
          this.sessionId = prevSessionId;
          this.cleanupEphemeralSession(observedSid);
        } else if (observedSid && isInternal) {
          this.sessionId = prevSessionId;
          this.cleanupEphemeralSession(observedSid);
        }
        resolve({
          ok: !stalled && code === 0 && !hitLimit && !proxyDead && !networkOffline,
          code,
          hitLimit,
          hitIpQuota,
          proxyDead,
          networkOffline,
          needsInput,
          startedAt,
          text: finalText || stderrBuf.trim() || "(Không có phản hồi văn bản)",
        });
      });

      proc.on("error", (err) => {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        if (this.activeStreamTrack === streamTrack) this.activeStreamTrack = null;
        this.activeProc = null;
        resolve({
          ok: false,
          code: -1,
          hitLimit: false,
          hitIpQuota: false,
          proxyDead: false,
          networkOffline: false,
          needsInput: false,
          startedAt,
          text: `Không chạy được opencode-cli.exe: ${err.message}`,
        });
      });
    });
  }

  detectRecentArtifacts(sinceMs) {
    const found = [];
    const scanDir = (dir, depth = 0) => {
      if (depth > 2 || !fs.existsSync(dir)) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (e.name !== "01_Tai_Lieu_Goc") scanDir(full, depth + 1);
            continue;
          }
          if (!/\.(docx|xlsx|pptx|pdf|html|md|wav)$/i.test(e.name)) continue;
          if (e.name.toLowerCase() === "agents.md") continue;
          const st = fs.statSync(full);
          if (st.mtimeMs >= sinceMs - 1500) {
            found.push({ name: e.name, path: full, size: st.size });
          }
        }
      } catch {}
    };
    scanDir(this.workspaceDir, 0);
    return found;
  }

  abortActive() {
    if (this.activeProc) {
      try { this.activeProc.kill(); } catch {}
      this.activeProc = null;
      this.emit("pet-state", { state: "idle", label: "Đã dừng tác vụ" });
    }
  }

  shutdown() {
    if (this.idleDistillTimer) {
      clearTimeout(this.idleDistillTimer);
      this.idleDistillTimer = null;
    }
    if (this.sseReq) {
      try { this.sseReq.destroy(); } catch {}
      this.sseReq = null;
    }
    this.abortActive();
    if (this.egressRotator) {
      this.egressRotator.stop();
    }
    if (this._onProcessExit) {
      process.removeListener("exit", this._onProcessExit);
      this._onProcessExit = null;
    }
  }

  resetSession() {
    if (this.pendingTranscript.length >= 1) {
      void this.distillSessionMemory({ reason: "manual-reset", rotateSession: false });
    }
    this.sessionId = null;
    this.sessionBucketKey = null;
    this.sessionTurnCount = 0;
    this.saveSessionState(computeUtcBucket(this.sessionWindowMinutes));
    this.emit("session-info", this.getSessionInfo());
  }

  selectSession(sessionId) {
    this.sessionId = sessionId || null;
    const bucket = computeUtcBucket(this.sessionWindowMinutes);
    this.sessionBucketKey = sessionId ? bucket.key : null;
    this.sessionTurnCount = 0;
    this.saveSessionState(bucket);
    this.emit("session-info", this.getSessionInfo());
    return this.getSessionInfo();
  }

  async apiRequest(endpoint, { method = "GET" } = {}) {
    const info = this.readServiceInfo() || (await this.ensureService());
    if (!info || !info.url) return null;
    return new Promise((resolve) => {
      try {
        const u = new URL(endpoint, info.url);
        const auth = Buffer.from(`opencode:${info.password || ""}`).toString("base64");
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method,
            headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
            timeout: 5000,
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (c) => (body += c));
            res.on("end", () => {
              if (res.statusCode >= 200 && res.statusCode < 300) {
                if (!body.trim()) return resolve({ ok: true });
                try { resolve(JSON.parse(body)); } catch { resolve({ ok: true }); }
              } else {
                resolve(null);
              }
            });
          }
        );
        req.on("error", () => resolve(null));
        req.on("timeout", () => { req.destroy(); resolve(null); });
        req.end();
      } catch {
        resolve(null);
      }
    });
  }

  async fetchRawSessionMessages(sessionId, maxPages = 6) {
    if (!sessionId) return [];
    const seen = new Set();
    const collected = [];
    let cursor = null;

    for (let page = 0; page < maxPages; page++) {
      const qs = cursor
        ? `?limit=100&cursor=${encodeURIComponent(cursor)}`
        : "?limit=100";
      const raw = await this.apiRequest(`/api/session/${encodeURIComponent(sessionId)}/message${qs}`);
      const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : []);
      if (!items.length) break;
      let added = 0;
      for (const m of items) {
        if (!m) continue;
        const key = m.id || `${m.type}:${m.time?.created || collected.length}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push(m);
        added++;
      }
      const nextCursor = raw && raw.cursor && raw.cursor.next ? String(raw.cursor.next) : null;
      if (!nextCursor || added === 0) break;
      cursor = nextCursor;
    }

    collected.sort((a, b) => (a?.time?.created || 0) - (b?.time?.created || 0));
    return collected;
  }

  async inspectSessionMeta(sessionId, updatedAt) {
    const cached = this.sessionMetaCache.get(sessionId);
    if (cached && cached.updatedAt === updatedAt) return cached;

    const rawMsgs = await this.fetchRawSessionMessages(sessionId, 4);
    const userMsgs = rawMsgs.filter((m) => m && m.type === "user");
    const firstUser = userMsgs[0];
    const lastUser = userMsgs[userMsgs.length - 1];
    const firstText = String(firstUser?.text || "").trim();
    const lastText = String(lastUser?.text || "").trim();

    const hasVisibleReply = rawMsgs.some(
      (m) =>
        m &&
        m.type === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((p) => p && p.type === "text" && String(p.text || "").trim())
    );

    const isInternal =
      userMsgs.length === 0 ||
      isInternalPromptText(firstText) ||
      (!hasVisibleReply && userMsgs.length === 1 && rawMsgs.length <= 2);

    const meta = {
      updatedAt,
      isInternal,
      turnCount: userMsgs.length,
      preview: cleanUserPromptPreview(lastText || firstText || ""),
      firstPreview: cleanUserPromptPreview(firstText || "", 56),
    };
    this.sessionMetaCache.set(sessionId, meta);
    return meta;
  }

  async deleteSession(sessionId) {
    if (!sessionId) return { ok: false };
    this.hiddenSessionIds.add(sessionId);
    this.sessionMetaCache.delete(sessionId);
    this.saveHiddenSessions();
    await this.apiRequest(`/api/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" });

    let clearedActive = false;
    if (this.sessionId === sessionId) {
      this.sessionId = null;
      this.sessionBucketKey = null;
      this.sessionTurnCount = 0;
      this.saveSessionState(computeUtcBucket(this.sessionWindowMinutes));
      this.emit("session-info", this.getSessionInfo());
      clearedActive = true;
    }
    return { ok: true, clearedActive };
  }

  async listSessions({ limit = 30 } = {}) {
    const raw = await this.apiRequest("/api/session");
    const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.data) ? raw.data : []);
    const wsNorm = path.resolve(this.workspaceDir).toLowerCase();

    const candidates = items
      .filter((s) => {
        if (!s || !s.id) return false;
        if (s.parentID || s.parentId || s.parent) return false; // hide subagent child sessions
        if (this.hiddenSessionIds.has(s.id)) return false;
        return true;
      })
      .map((s) => ({
        id: s.id,
        title: String(s.title || "").trim(),
        directory: s.location?.directory || "",
        model: s.model?.id || "",
        outcome: s.outcome || "",
        createdAt: s.time?.created || 0,
        updatedAt: s.time?.updated || s.time?.created || 0,
      }));

    const wsOnly = candidates.filter((s) => {
      if (!s.directory) return false;
      try {
        return path.resolve(s.directory).toLowerCase() === wsNorm;
      } catch {
        return false;
      }
    });
    wsOnly.sort((a, b) => b.updatedAt - a.updatedAt);

    // Inspect in small parallel batches to strip internal JSON/tutor/homework/STT sessions and attach real previews
    const pool = wsOnly.slice(0, Math.max(limit * 3, 60));
    const verified = [];
    const BATCH = 6;
    for (let i = 0; i < pool.length && verified.length < limit; i += BATCH) {
      const slice = pool.slice(i, i + BATCH);
      const metas = await Promise.all(slice.map((s) => this.inspectSessionMeta(s.id, s.updatedAt)));
      for (let j = 0; j < slice.length; j++) {
        const s = slice[j];
        const m = metas[j];
        if (!m || m.isInternal) continue;
        const rawTitle = s.title;
        const isGenericTitle = !rawTitle || /^(phiên chưa đặt tên|new session|untitled)$/i.test(rawTitle);
        verified.push({
          ...s,
          title: isGenericTitle ? (m.firstPreview || "Hội thoại") : rawTitle,
          preview: m.preview,
          turnCount: m.turnCount,
        });
        if (verified.length >= limit) break;
      }
    }
    return verified;
  }

  async getSessionMessages(sessionId) {
    if (!sessionId) return [];
    const ordered = await this.fetchRawSessionMessages(sessionId, 6);

    const out = [];
    for (const m of ordered) {
      if (!m || m.type === "idle" || m.type === "system" || m.type === "synthetic") continue;
      if (m.type === "user") {
        const text = String(m.text || "").trim();
        const files = Array.isArray(m.files) ? m.files.map((f) => (typeof f === "string" ? f : f?.path || f?.name || "")).filter(Boolean) : [];
        if (text || files.length) {
          out.push({ id: m.id, role: "user", text, files, tools: [], createdAt: m.time?.created || 0 });
        }
      } else if (m.type === "assistant") {
        const parts = Array.isArray(m.content) ? m.content : [];
        const texts = [];
        const tools = [];
        for (const p of parts) {
          if (!p) continue;
          if (p.type === "text" && p.text) texts.push(String(p.text).trim());
          else if (p.type === "tool" && p.name) tools.push(p.name);
        }
        const combined = texts.filter(Boolean).join("\n\n").trim();
        if (!combined && !tools.length) continue;
        const prev = out[out.length - 1];
        if (prev && prev.role === "assistant") {
          if (combined) prev.text = prev.text ? `${prev.text}\n\n${combined}` : combined;
          if (tools.length) prev.tools = [...new Set([...prev.tools, ...tools])];
        } else {
          out.push({
            id: m.id,
            role: "assistant",
            text: combined,
            files: [],
            tools: [...new Set(tools)],
            model: m.model?.id || "",
            createdAt: m.time?.created || 0,
          });
        }
      }
    }
    return out;
  }

  listDeliverables(limit = 50) {
    const dir = path.join(this.workspaceDir, "02_Thanh_Pham");
    if (!fs.existsSync(dir)) return [];
    const found = [];
    const walk = (cur, category, depth) => {
      if (depth > 2) return;
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;
        const full = path.join(cur, e.name);
        if (e.isDirectory()) {
          walk(full, category || e.name, depth + 1);
        } else if (e.isFile()) {
          try {
            const st = fs.statSync(full);
            found.push({
              name: e.name,
              path: full,
              category: category || "Chung",
              size: st.size,
              mtimeMs: st.mtimeMs,
            });
          } catch {}
        }
      }
    };
    walk(dir, "", 0);
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found.slice(0, limit);
  }
}

module.exports = {
  OpenCodeBridge,
  MODEL_LADDERS,
  computeUtcBucket,
  scrubPiiText,
  sanitizeDistilledYaml,
};
