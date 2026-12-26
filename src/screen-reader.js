const fs = require("fs");
const https = require("https");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const { resolveBundledPython } = require("./platform-paths");

const DEFAULT_FPT_CONFIG = {
  baseUrl: "https://token-api.fpt.ai/v1",
  visionModel: "Qwen4-35B-A3B",
  visionApiKey: "",
  textModel: "GLM-5.4",
  textApiKey: "",
  disableThinking: true,
  maxTokens: 520,
  temperature: 0.2,
};

const SYSTEM_PROMPT = `Bạn là EduAgent — trợ lý đọc màn hình trực tiếp theo thời gian thực (kiểu Skydive) dành cho giáo viên và người dùng Windows tại Việt Nam.
QUY TẮC BẮT BUỘC:
1. Trả lời tiếng Việt tự nhiên, trực diện, ngắn gọn, đi thẳng vào câu hỏi (không mở đầu rườm rà, không dùng markdown phức tạp hay đường dẫn code).
2. Quan sát thật kỹ ảnh toàn màn hình (ảnh 1) và ảnh phóng to 1:1 quanh con trỏ chuột (ảnh 2, nếu có). Vòng tròn đỏ trên ảnh chính là vị trí con trỏ chuột hiện tại. Nếu có ngữ cảnh Office (Word/Excel/PowerPoint), ưu tiên trích chính xác từng chữ/công thức từ đó.
3. NẾU câu hỏi đề cập tới một vùng/nút/câu hỏi/ô dữ liệu cụ thể trên màn hình (hoặc cần chỉ cho người dùng nhìn đúng chỗ), HÃY xuất ĐÚNG 1 DÒNG ĐẦU TIÊN theo định dạng sau (tọa độ chuẩn hóa 0..1000 theo ảnh toàn màn hình [x1,y1,x2,y2], tối đa 3 khung, bám sát phần tử):
@@BOX[{"box":[x1,y1,x2,y2],"label":"nhãn ngắn <=4 từ"}]@@
Ngay sau dòng @@BOX...@@ là câu trả lời tiếng Việt súc tích. Nếu không cần khoanh khung cụ thể, trả lời thẳng ngay từ dòng đầu tiên.
4. Miêu tả ĐÚNG cái đang hiển thị; tuyệt đối không bịa chữ không nhìn thấy rõ.`;

function resolveScreenWorkerPaths() {
  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "screen", "screen_worker.py")
    : "";
  const workerScript = packagedWorker && fs.existsSync(packagedWorker)
    ? packagedWorker
    : path.join(__dirname, "screen_worker.py");

  const { exe: pythonExe } = resolveBundledPython(path.join(__dirname, ".."));

  return { workerScript, pythonExe };
}

function clamp1000(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1000, Math.round(n)));
}

function sanitizeBoxes(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, 4)) {
    if (!item || !Array.isArray(item.box) || item.box.length !== 4) continue;
    let [x1, y1, x2, y2] = item.box.map(clamp1000);
    if (x2 < x1) [x1, x2] = [x2, x1];
    if (y2 < y1) [y1, y2] = [y2, y1];
    if (x2 - x1 < 4 || y2 - y1 < 4) continue;
    out.push({
      box: [x1, y1, x2, y2],
      label: String(item.label || "").trim().slice(0, 42),
      color: String(item.color || "#d64631"),
    });
  }
  return out;
}

class ScreenReaderEngine extends EventEmitter {
  constructor(assistantDir, tmpDir, authManager = null) {
    super();
    this.assistantDir = assistantDir;
    this.tmpDir = tmpDir;
    this.authManager = authManager;
    this.configPath = path.join(assistantDir, "fpt_screen_config.json");
    const resolved = resolveScreenWorkerPaths();
    this.workerScript = resolved.workerScript;
    this.pythonExe = resolved.pythonExe;

    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.lineBuf = "";
    this.ready = false;

    this.activeReq = null;
    this.aborted = false;
    this.busy = false;

    // Rolling multi-turn conversation memory (text-only history + latest snapshot)
    this.history = []; // [{ role: 'user'|'assistant', content: string, ts }]
    this.lastSnapshot = null;
    this.lastAnnotations = [];
    this.config = this.loadOrInitConfig();
  }

  loadOrInitConfig() {
    let saved = {};
    try {
      if (fs.existsSync(this.configPath)) {
        saved = JSON.parse(fs.readFileSync(this.configPath, "utf-8"));
      }
    } catch {}

    return {
      baseUrl: (process.env.FPT_API_BASE_URL || saved.baseUrl || DEFAULT_FPT_CONFIG.baseUrl).replace(/\/+$/, ""),
      visionModel: process.env.FPT_VISION_MODEL || saved.visionModel || DEFAULT_FPT_CONFIG.visionModel,
      visionApiKey: process.env.FPT_QWEN_KEY || saved.visionApiKey || DEFAULT_FPT_CONFIG.visionApiKey,
      textModel: process.env.FPT_TEXT_MODEL || saved.textModel || DEFAULT_FPT_CONFIG.textModel,
      textApiKey: process.env.FPT_GLM_KEY || saved.textApiKey || DEFAULT_FPT_CONFIG.textApiKey,
      disableThinking: saved.disableThinking !== false,
      maxTokens: Number(saved.maxTokens) || DEFAULT_FPT_CONFIG.maxTokens,
      temperature: Number.isFinite(Number(saved.temperature)) ? Number(saved.temperature) : DEFAULT_FPT_CONFIG.temperature,
    };
  }

  getFptConfig() {
    this.config = this.loadOrInitConfig();
    return this.config;
  }

  isBusy() {
    return this.busy;
  }

  start(pythonCmd = null) {
    if (this.proc) return;
    const cmd = pythonCmd || this.pythonExe || "python";
    const proc = spawn(cmd, ["-u", this.workerScript], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    this.proc = proc;

    proc.on("error", () => {
      if (this.proc === proc) this.proc = null;
      if (cmd !== "python") {
        this.start("python");
        return;
      }
      for (const [, { resolve }] of this.pending) {
        resolve({ ok: false, error: "Không chạy được screen_worker.py" });
      }
      this.pending.clear();
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      this.lineBuf += chunk;
      const lines = this.lineBuf.split(/\r?\n/);
      this.lineBuf = lines.pop() || "";
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const msg = JSON.parse(l);
          if (msg.event === "ready") {
            this.ready = true;
            this.emit("worker-ready", msg);
          }
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            resolve(msg);
          }
        } catch {}
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => {
      if (d.trim()) console.error("[ScreenWorker]", d.trim().slice(0, 220));
    });

    proc.on("close", () => {
      if (this.proc === proc) this.proc = null;
      this.ready = false;
      for (const [, { resolve }] of this.pending) {
        resolve({ ok: false, error: "Screen worker stopped" });
      }
      this.pending.clear();
    });
  }

  stop() {
    this.abort();
    if (!this.proc) return;
    try {
      this.proc.stdin.write(JSON.stringify({ id: 0, cmd: "quit" }) + "\n");
    } catch {}
    setTimeout(() => {
      if (this.proc) {
        try { this.proc.kill(); } catch {}
        this.proc = null;
      }
    }, 250);
  }

  callWorker(payload, timeoutMs = 8000) {
    if (!this.proc) this.start();
    return new Promise((resolve) => {
      if (!this.proc || !this.proc.stdin.writable) {
        return resolve({ ok: false, error: "Screen daemon chưa sẵn sàng" });
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolve({ ok: false, error: "Hết thời gian chụp màn hình" });
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      try {
        this.proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: err.message });
      }
    });
  }

  async captureContext({ fresh = true, includeCrop = true, savePath = "" } = {}) {
    const res = await this.callWorker({
      cmd: "capture",
      fresh,
      include_crop: includeCrop,
      save_path: savePath,
      max_width: 1024,
      quality: 74,
    });
    if (res && res.ok) {
      this.lastSnapshot = { ...res, capturedAt: Date.now() };
    }
    return res;
  }

  async saveLastSnapshotToTmp() {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    const outPath = path.join(this.tmpDir, `skydive_handoff_${Date.now()}.png`);
    const res = await this.callWorker({ cmd: "save_last", save_path: outPath });
    return res && res.ok ? res.saved_path : null;
  }

  async saveFreshScreenshot(outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const res = await this.callWorker({
      cmd: "capture",
      fresh: true,
      include_crop: false,
      save_path: outPath,
      max_width: 1024,
      quality: 74,
    });
    return res && res.ok && res.saved_path ? res.saved_path : null;
  }

  async sendKeyAction(action) {
    const res = await this.callWorker({ cmd: "send_key", action }, 3000);
    return Boolean(res && res.ok);
  }

  getLastAnswerText() {
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].role === "assistant" && this.history[i].content) {
        return this.history[i].content;
      }
    }
    return "";
  }

  resetSession() {
    this.history = [];
    this.lastAnnotations = [];
    this.emit("hud-clear");
  }

  abort() {
    this.aborted = true;
    if (this.activeReq) {
      try { this.activeReq.destroy(); } catch {}
      this.activeReq = null;
    }
    this.busy = false;
  }

  buildContextSummary(snap) {
    if (!snap) return "";
    const parts = [];
    if (snap.window) {
      parts.push(`Cửa sổ đang mở: "${snap.window.title || "Desktop"}" (${snap.window.process || "unknown"})`);
      if (snap.window.rect_norm) {
        parts.push(`Khung cửa sổ active (0..1000): [${snap.window.rect_norm.join(",")}]`);
      }
    }
    if (snap.cursor?.norm) {
      parts.push(`Vị trí con trỏ chuột hiện tại (vòng tròn đỏ trên ảnh, hệ 0..1000): (${snap.cursor.norm[0]}, ${snap.cursor.norm[1]})`);
    }
    if (snap.crop_box_norm) {
      parts.push(`Ảnh 2 là vùng phóng to 1:1 quanh chuột ứng với khung [${snap.crop_box_norm.join(",")}] trên ảnh 1.`);
    }
    if (snap.office) {
      const o = snap.office;
      if (o.app === "Word") {
        parts.push(`[Word COM] File: ${o.document}`);
        if (o.selection) parts.push(`Đoạn đang bôi đen: ${o.selection}`);
        if (o.current_paragraph) parts.push(`Đoạn văn tại con trỏ: ${o.current_paragraph}`);
      } else if (o.app === "Excel") {
        parts.push(`[Excel COM] File: ${o.workbook} | Sheet: ${o.sheet} | Ô đang chọn: ${o.active_cell}`);
        if (o.cell_value) parts.push(`Giá trị ô: ${o.cell_value}`);
        if (o.cell_formula && o.cell_formula !== o.cell_value) parts.push(`Công thức: ${o.cell_formula}`);
        if (o.nearby_grid) parts.push(`Bảng lân cận:\n${o.nearby_grid}`);
      } else if (o.app === "PowerPoint") {
        parts.push(`[PowerPoint COM] File: ${o.presentation} | Slide #${o.slide_index}`);
        if (o.slide_text) parts.push(`Nội dung slide:\n${o.slide_text}`);
      }
    }
    return parts.join("\n");
  }

  _pruneHistory() {
    const cutoff = Date.now() - 6 * 60 * 1000;
    this.history = this.history.filter((m) => m.ts >= cutoff).slice(-10);
  }

  streamChatCompletion({ baseUrl, apiKey, model, messages, maxTokens, temperature, disableThinking, onToken, onDone }) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      let ttftMs = null;
      let fullContent = "";
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        this.activeReq = null;
        if (onDone) onDone(result);
        resolve(result);
      };

      try {
        const u = new URL(`${baseUrl.replace(/\/+$/, "")}/chat/completions`);
        const mod = u.protocol === "https:" ? https : http;
        const bodyObj = {
          model,
          messages,
          max_tokens: maxTokens,
          temperature,
          stream: true,
        };
        if (disableThinking && /fpt\.ai/i.test(baseUrl)) {
          bodyObj.enable_thinking = false;
          bodyObj.chat_template_kwargs = { enable_thinking: false };
        }
        const payload = JSON.stringify(bodyObj);

        const req = mod.request(
          {
            hostname: u.hostname,
            port: u.port || (u.protocol === "https:" ? 443 : 80),
            path: u.pathname + u.search,
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
              Accept: "text/event-stream",
              "User-Agent": "EduAgent-Skydive/1.0",
              "ngrok-skip-browser-warning": "1",
              "Content-Length": Buffer.byteLength(payload),
            },
            timeout: 25000,
          },
          (res) => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              let errRaw = "";
              res.setEncoding("utf8");
              res.on("data", (c) => (errRaw += c));
              res.on("end", () => {
                finish({
                  ok: false,
                  status: res.statusCode,
                  retryable: res.statusCode === 429 || res.statusCode >= 500,
                  error: `HTTP ${res.statusCode}: ${errRaw.slice(0, 180)}`,
                  text: "",
                  ttftMs,
                  totalMs: Date.now() - t0,
                });
              });
              return;
            }

            let sseBuf = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              if (this.aborted) return;
              sseBuf += chunk;
              const lines = sseBuf.split(/\r?\n/);
              sseBuf = lines.pop() || "";

              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith("data:")) continue;
                const dataStr = line.slice(5).trim();
                if (!dataStr || dataStr === "[DONE]") continue;
                try {
                  const obj = JSON.parse(dataStr);
                  const choices = obj.choices;
                  if (!Array.isArray(choices) || !choices.length) continue;
                  const delta = choices[0].delta || {};
                  const tok = delta.content;
                  if (tok) {
                    if (ttftMs === null) ttftMs = Date.now() - t0;
                    fullContent += tok;
                    if (onToken) onToken(tok, fullContent, ttftMs);
                  }
                } catch {}
              }
            });

            res.on("end", () => {
              finish({
                ok: !this.aborted && fullContent.length > 0,
                status: res.statusCode,
                aborted: this.aborted,
                text: fullContent,
                ttftMs,
                totalMs: Date.now() - t0,
              });
            });
          }
        );

        this.activeReq = req;
        req.on("timeout", () => {
          req.destroy();
          finish({ ok: false, status: 408, retryable: true, error: "Quá thời gian phản hồi FPT API", text: fullContent, ttftMs, totalMs: Date.now() - t0 });
        });
        req.on("error", (err) => {
          finish({ ok: false, status: 0, retryable: !this.aborted, aborted: this.aborted, error: err.message, text: fullContent, ttftMs, totalMs: Date.now() - t0 });
        });

        req.write(payload);
        req.end();
      } catch (err) {
        finish({ ok: false, status: 0, retryable: false, error: err.message, text: "", ttftMs: null, totalMs: Date.now() - t0 });
      }
    });
  }

  /**
   * Direct interactive screen Q&A with live token streaming + real-time HUD box extraction.
   */
  async askScreen({
    question = "",
    freshCapture = true,
    includeCrop = true,
    resetHistory = false,
    onChunk = null,
    onAnnotations = null,
  } = {}) {
    if (this.busy) {
      this.abort();
      await new Promise((r) => setTimeout(r, 40));
    }

    this.busy = true;
    this.aborted = false;
    const cfg = this.getFptConfig();

    try {
      if (resetHistory) this.history = [];
      this._pruneHistory();

      const tStart = Date.now();
      const snap = await this.captureContext({ fresh: freshCapture, includeCrop });
      if (!snap || !snap.ok || !snap.full_b64) {
        return {
          ok: false,
          error: snap?.error || "Không chụp được màn hình",
          text: "",
          annotations: [],
        };
      }

      const userQ = (question || "").trim() ||
        "Nhìn màn hình đang mở, tóm tắt cực ngắn gọn (tối đa 4 gạch đầu dòng dễ đọc) nội dung chính đang hiển thị, chỉ rõ vị trí nổi bật nếu cần và gợi ý 1 việc em có thể hỗ trợ ngay.";

      const ctxSummary = this.buildContextSummary(snap);

      // Build messages: system + rolling text history + current multi-modal turn
      const messages = [{ role: "system", content: SYSTEM_PROMPT }];
      for (const h of this.history.slice(-8)) {
        messages.push({ role: h.role, content: h.content });
      }

      const contentParts = [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${snap.full_b64}` } },
      ];
      if (snap.crop_b64) {
        contentParts.push({
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${snap.crop_b64}` },
        });
      }
      contentParts.push({
        type: "text",
        text: `${ctxSummary}\n\nCâu hỏi của người dùng: ${userQ}`,
      });
      messages.push({ role: "user", content: contentParts });

      // Live parser that intercepts optional leading @@BOX[...]@@ directive before streaming visible text
      let headerDone = false;
      let rawAccum = "";
      let parsedBoxes = [];
      let lastEmittedText = "";

      const processStreamText = (fullRaw, ttftMs) => {
        rawAccum = fullRaw;
        if (!headerDone) {
          const trimmedStart = rawAccum.trimStart();
          if (trimmedStart.startsWith("@@BOX")) {
            const endIdx = rawAccum.indexOf("@@", rawAccum.indexOf("@@BOX") + 5);
            if (endIdx !== -1) {
              const jsonPart = rawAccum.slice(rawAccum.indexOf("@@BOX") + 5, endIdx).trim();
              try {
                parsedBoxes = sanitizeBoxes(JSON.parse(jsonPart));
                if (parsedBoxes.length) {
                  this.lastAnnotations = parsedBoxes;
                  if (onAnnotations) onAnnotations(parsedBoxes, snap);
                }
              } catch {}
              headerDone = true;
              const bodyNow = rawAccum.slice(endIdx + 2).replace(/^\s+/, "");
              if (bodyNow !== lastEmittedText) {
                lastEmittedText = bodyNow;
                if (onChunk) onChunk({ text: bodyNow, ttftMs, annotations: parsedBoxes, snap });
              }
            } else if (rawAccum.length > 420) {
              // Malformed header safeguard -> flush as plain text
              headerDone = true;
            }
            return;
          } else if (trimmedStart.length >= 5) {
            headerDone = true;
          } else {
            return;
          }
        }

        let visible = rawAccum;
        if (visible.includes("@@BOX")) {
          const s = visible.indexOf("@@BOX");
          const e = visible.indexOf("@@", s + 5);
          if (e !== -1) {
            visible = (visible.slice(0, s) + visible.slice(e + 2)).replace(/^\s+/, "");
          }
        }
        if (visible !== lastEmittedText) {
          lastEmittedText = visible;
          if (onChunk) onChunk({ text: visible, ttftMs, annotations: parsedBoxes, snap });
        }
      };

      let res = null;
      let activeModelLabel = cfg.visionModel;

      // 1) Optional local override (only if user/dev explicitly configured a custom visionApiKey)
      if (cfg.visionApiKey) {
        res = await this.streamChatCompletion({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.visionApiKey,
          model: cfg.visionModel,
          messages,
          maxTokens: cfg.maxTokens,
          temperature: cfg.temperature,
          disableThinking: cfg.disableThinking,
          onToken: (_tok, full, ttftMs) => processStreamText(full, ttftMs),
        });
      }

      // 2) Primary secure route (Control Plane AI Gateway via user's JWT, zero exposed client API keys)
      if ((!res || (!res.ok && !res.aborted)) && this.authManager && typeof this.authManager.getGatewayCredentials === "function") {
        const creds = await this.authManager.getGatewayCredentials();
        if (creds && creds.serverUrl && creds.accessToken) {
          headerDone = false;
          rawAccum = "";
          parsedBoxes = [];
          lastEmittedText = "";
          activeModelLabel = "tp-vision";
          res = await this.streamChatCompletion({
            baseUrl: `${creds.serverUrl.replace(/\/+$/, "")}/v1`,
            apiKey: creds.accessToken,
            model: "tp-vision",
            messages,
            maxTokens: cfg.maxTokens,
            temperature: cfg.temperature,
            disableThinking: false,
            onToken: (_tok, full, ttftMs) => processStreamText(full, ttftMs),
          });
        }
      }

      if (!res) {
        res = {
          ok: false,
          aborted: false,
          error: "Chưa đăng nhập Control Plane hoặc chưa cấu hình khóa đọc màn hình.",
          text: "",
          ttftMs: null,
        };
      }

      // Final flush in case response was short (<5 chars) or ended right after @@BOX
      if (res.text) {
        headerDone = true;
        processStreamText(res.text, res.ttftMs);
      }

      const finalText = (lastEmittedText || res.text || "").trim();
      if (res.ok && finalText) {
        const now = Date.now();
        this.history.push({ role: "user", content: `[Màn hình: ${snap.window?.title || "Desktop"}] ${userQ}`, ts: now });
        this.history.push({ role: "assistant", content: finalText, ts: now });
        this._pruneHistory();
      }

      return {
        ok: Boolean(res.ok && finalText),
        aborted: Boolean(res.aborted),
        error: res.error || "",
        text: finalText,
        annotations: parsedBoxes,
        model: activeModelLabel,
        captureMs: snap.capture_ms,
        ttftMs: res.ttftMs,
        totalMs: Date.now() - tStart,
        windowTitle: snap.window?.title || "",
        windowProcess: snap.window?.process || "",
        officeApp: snap.office?.app || "",
        cursor: snap.cursor,
        screen: snap.screen,
      };
    } finally {
      this.busy = false;
    }
  }

  async getHandoffPayload(extraInstruction = "") {
    const shotPath = await this.saveLastSnapshotToTmp();
    const ctx = this.buildContextSummary(this.lastSnapshot);
    const recent = this.history
      .slice(-4)
      .map((m) => `${m.role === "user" ? "Người dùng" : "Trợ lý"}: ${m.content}`)
      .join("\n");
    const prompt = [
      extraInstruction || "Dựa vào ảnh màn hình và ngữ cảnh hỏi-đáp nhanh vừa rồi, hãy tiếp tục xử lý/tạo file giúp thầy cô.",
      ctx ? `\n--- Ngữ cảnh màn hình ---\n${ctx}` : "",
      recent ? `\n--- Trao đổi nhanh gần nhất ---\n${recent}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return { shotPath, prompt };
  }
}

module.exports = { ScreenReaderEngine, DEFAULT_FPT_CONFIG };
