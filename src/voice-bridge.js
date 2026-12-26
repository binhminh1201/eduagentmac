const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { resolveBundledPython } = require("./platform-paths");

function resolveVoicePaths() {
  // Packaged builds store voice_worker.py and .models outside app.asar in process.resourcesPath
  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "voice", "voice_worker.py")
    : "";
  const packagedModel = process.resourcesPath
    ? path.join(process.resourcesPath, "models", "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09")
    : "";
  const packagedChotu = process.resourcesPath
    ? path.join(process.resourcesPath, "models", "chotu-tts-v0.3")
    : "";
  const packagedSpeaker = process.resourcesPath
    ? path.join(process.resourcesPath, "models", "speaker-id")
    : "";

  const workerScript = packagedWorker && fs.existsSync(packagedWorker)
    ? packagedWorker
    : path.join(__dirname, "voice_worker.py");

  const modelDir = packagedModel && fs.existsSync(packagedModel)
    ? packagedModel
    : path.join(__dirname, "..", ".models", "sherpa-onnx-zipformer-vi-30M-int8-2026-02-09");

  const chotuDir = packagedChotu && fs.existsSync(packagedChotu)
    ? packagedChotu
    : path.join(__dirname, "..", ".models", "chotu-tts-v0.3");

  const speakerDir = packagedSpeaker && fs.existsSync(packagedSpeaker)
    ? packagedSpeaker
    : path.join(__dirname, "..", ".models", "speaker-id");

  const { exe: pythonExe } = resolveBundledPython(path.join(__dirname, ".."));

  return { workerScript, modelDir, chotuDir, speakerDir, pythonExe };
}

class VoiceBridge {
  constructor() {
    const resolved = resolveVoicePaths();
    this.workerScript = resolved.workerScript;
    this.modelDir = resolved.modelDir;
    this.chotuDir = resolved.chotuDir;
    this.speakerDir = resolved.speakerDir;
    this.pythonExe = resolved.pythonExe;
    this.tmpDir = path.join(os.tmpdir(), "teacher-pet-voice");
    fs.mkdirSync(this.tmpDir, { recursive: true });

    this.proc = null;
    this.nextId = 1;
    this.fileSeq = 0;
    this.pending = new Map();
    this.lineBuf = "";
    this.engineName = "initializing";
    this.speakerEngine = "initializing";
    this.unavailableReason = null;
  }

  start(pythonCmd = null) {
    if (this.proc) return;
    this.unavailableReason = null;
    const cmd = pythonCmd || this.pythonExe || "python";

    const proc = spawn(cmd, ["-u", this.workerScript], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        TEACHER_PET_MODEL_DIR: this.modelDir,
        TEACHER_PET_CHOTU_DIR: this.chotuDir,
        TEACHER_PET_SPEAKER_DIR: this.speakerDir,
      },
    });
    this.proc = proc;

    proc.on("error", (err) => {
      if (this.proc === proc) this.proc = null;
      if (cmd !== "python" && cmd !== "py") {
        this.start("python");
        return;
      }
      if (cmd === "python" && err.code === "ENOENT") {
        // Fallback to Windows Python Launcher (`py`)
        this.start("py");
        return;
      }
      this.unavailableReason = "Không khởi chạy được Python 3 (cần cho giọng nói offline)";
      for (const [, { resolve }] of this.pending) {
        resolve({ ok: false, error: this.unavailableReason });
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
          if (msg.event === "ready") this.engineName = msg.engine || "ready";
          if (msg.speakerEngine) this.speakerEngine = msg.speakerEngine;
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
      if (d.trim()) console.error("[VoiceWorker]", d.trim().slice(0, 200));
    });

    proc.on("close", () => {
      if (this.proc === proc) this.proc = null;
      for (const [, { resolve }] of this.pending) {
        resolve({ ok: false, error: this.unavailableReason || "Voice worker đã dừng (kiểm tra pip install sherpa-onnx numpy)" });
      }
      this.pending.clear();
    });

    this.send({ cmd: "warmup" }, 30000)
      .then((res) => {
        if (res && res.speakerEngine) this.speakerEngine = res.speakerEngine;
      })
      .catch(() => {});
  }

  send(payload, timeoutMs = 20000) {
    if (!this.proc) this.start();
    if (!this.proc || !this.proc.stdin) {
      return Promise.resolve({ ok: false, error: this.unavailableReason || "Voice worker chưa khởi động được" });
    }
    return new Promise((resolve) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolve({ ok: false, error: "Voice xử lý quá lâu" });
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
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

  async transcribeWavBytes(uint8Array, { wakeMode = false, voiceProfile = null } = {}) {
    const wavPath = path.join(this.tmpDir, `cmd_${Date.now()}_${++this.fileSeq}.wav`);
    fs.writeFileSync(wavPath, Buffer.from(uint8Array));
    const res = await this.send(
      {
        cmd: "stt",
        path: wavPath,
        wake_mode: Boolean(wakeMode),
        voice_profile: voiceProfile || null,
      },
      20000
    );
    try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch {}
    if (res && res.ok && res.text) {
      return {
        ok: true,
        text: res.text,
        engine: res.engine || this.engineName,
        speaker: res.speaker || null,
        rms: res.rms || 0,
        ms: res.ms || 0,
      };
    }
    return {
      ok: false,
      filtered: Boolean(res && res.filtered),
      error: (res && res.error) || "Không nghe rõ giọng nói",
    };
  }

  async enrollVoiceSample(uint8Array) {
    const wavPath = path.join(this.tmpDir, `enroll_${Date.now()}_${++this.fileSeq}.wav`);
    fs.writeFileSync(wavPath, Buffer.from(uint8Array));
    const res = await this.send({ cmd: "enroll_sample", path: wavPath }, 20000);
    try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch {}
    if (res && res.ok && Array.isArray(res.embedding)) {
      return {
        ok: true,
        embedding: res.embedding,
        speakerEngine: res.speakerEngine || this.speakerEngine,
        text: res.text || "",
        voicedSec: res.voicedSec || 0,
        speechRatio: res.speechRatio || 0,
        rms: res.rms || 0,
        ms: res.ms || 0,
      };
    }
    return {
      ok: false,
      error: (res && res.error) || "Chưa thu được mẫu giọng rõ ràng",
    };
  }

  async synthesizeEnglishTts({ text, voice = "af_heart", savePath = null }) {
    const outPath = savePath || path.join(this.tmpDir, `en_${Date.now()}.wav`);
    const res = await this.send({ cmd: "tts_en", text, voice, out: outPath }, 15000);
    if (!res || !res.ok || !fs.existsSync(outPath)) {
      return { ok: false, error: (res && res.error) || "Không tạo được âm thanh tiếng Anh" };
    }
    const audioBase64 = fs.readFileSync(outPath).toString("base64");
    if (!savePath) {
      try { fs.unlinkSync(outPath); } catch {}
    }
    return {
      ok: true,
      audioBase64,
      path: savePath || null,
      name: savePath ? path.basename(savePath) : null,
      voice: res.voice || voice,
      duration: res.duration || 0,
      ms: res.ms || 0,
    };
  }

  stop() {
    if (this.proc) {
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
  }
}

module.exports = { VoiceBridge };
