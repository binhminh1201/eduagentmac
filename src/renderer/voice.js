// Modern AudioWorklet 16kHz Mono PCM16 WAV recorder (zero deprecated ScriptProcessorNode warnings)
const WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length) {
      this.port.postMessage(input[0].slice(0));
    }
    return true;
  }
}
registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
`;

window.VoiceRecorder = class VoiceRecorder {
  constructor(onLevel) {
    this.onLevel = onLevel || (() => {});
    this.stream = null;
    this.audioCtx = null;
    this.workletNode = null;
    this.analyser = null;
    this.chunks = [];
    this.sampleRate = 48000;
    this.recording = false;
    this.rafId = null;
  }

  async start() {
    if (this.recording) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });

    this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.audioCtx.state === "suspended") {
      try { await this.audioCtx.resume(); } catch {}
    }
    this.sampleRate = this.audioCtx.sampleRate;
    const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
    await this.audioCtx.audioWorklet.addModule(blobUrl);
    URL.revokeObjectURL(blobUrl);

    const source = this.audioCtx.createMediaStreamSource(this.stream);
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 256;
    source.connect(this.analyser);

    this.chunks = [];
    this.workletNode = new AudioWorkletNode(this.audioCtx, "pcm-capture-processor");
    this.workletNode.port.onmessage = (ev) => {
      if (this.recording && ev.data) this.chunks.push(ev.data);
    };

    // Route through zero-gain node so audio graph stays active without speaker feedback
    const muteGain = this.audioCtx.createGain();
    muteGain.gain.value = 0;
    source.connect(this.workletNode);
    this.workletNode.connect(muteGain);
    muteGain.connect(this.audioCtx.destination);

    this.recording = true;
    this._pumpLevel();
  }

  _pumpLevel() {
    if (!this.recording || !this.analyser) return;
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    this.onLevel(Math.min(1, Math.sqrt(sum / data.length) * 3.5));
    this.rafId = requestAnimationFrame(() => this._pumpLevel());
  }

  async stop() {
    if (!this.recording) return null;
    this.recording = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.onLevel(0);

    try {
      if (this.workletNode) this.workletNode.disconnect();
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.audioCtx) await this.audioCtx.close();
    } catch {}

    const totalLen = this.chunks.reduce((acc, c) => acc + c.length, 0);
    if (totalLen < this.sampleRate * 0.18) return null;

    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of this.chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    const downsampled = this._downsample(merged, this.sampleRate, 16000);
    return this._encodeWav(downsampled, 16000);
  }

  getWavSnapshot() {
    if (!this.recording || !this.chunks.length) return null;
    const totalLen = this.chunks.reduce((acc, c) => acc + c.length, 0);
    if (totalLen < this.sampleRate * 0.25) return null;
    // Cap live preview window to last 18 seconds so CPU decode stays <90ms even on long dictation
    const maxSamples = Math.round(this.sampleRate * 18);
    const merged = new Float32Array(Math.min(totalLen, maxSamples));
    let skip = Math.max(0, totalLen - maxSamples);
    let offset = 0;
    for (const c of this.chunks) {
      if (skip >= c.length) {
        skip -= c.length;
        continue;
      }
      const slice = skip > 0 ? c.subarray(skip) : c;
      skip = 0;
      const take = Math.min(slice.length, merged.length - offset);
      merged.set(slice.subarray(0, take), offset);
      offset += take;
      if (offset >= merged.length) break;
    }
    const downsampled = this._downsample(merged, this.sampleRate, 16000);
    return this._encodeWav(downsampled, 16000);
  }

  _downsample(buffer, fromRate, toRate) {
    if (toRate >= fromRate) return buffer;
    const ratio = fromRate / toRate;
    const newLen = Math.round(buffer.length / ratio);
    const result = new Float32Array(newLen);
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < result.length) {
      const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
      let accum = 0;
      let count = 0;
      for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
        accum += buffer[i];
        count++;
      }
      result[offsetResult] = count ? accum / count : 0;
      offsetResult++;
      offsetBuffer = nextOffsetBuffer;
    }
    return result;
  }

  _encodeWav(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, samples.length * 2, true);

    let offset = 44;
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
    return new Uint8Array(buffer);
  }
};

// High-level toggle helper for Popup & Workspace Chat Mic buttons (supports live streaming preview)
window.VoiceCapture = class VoiceCapture {
  constructor({ onResult, onPartial, onStateChange, onError, livePreview = false, previewIntervalMs = 550 } = {}) {
    this.onResult = onResult || (() => {});
    this.onPartial = onPartial || null;
    this.onStateChange = onStateChange || (() => {});
    this.onError = onError || (() => {});
    this.livePreview = Boolean(livePreview && onPartial);
    this.previewIntervalMs = Math.max(280, Number(previewIntervalMs) || 380);
    this.recorder = null;
    this.recording = false;
    this._previewTimer = null;
    this._previewBusy = false;
    this._lastChunkCount = 0;
    this._lastPartialText = "";
    this._sessionToken = 0;
  }

  _stopPreviewLoop() {
    if (this._previewTimer) {
      clearInterval(this._previewTimer);
      this._previewTimer = null;
    }
    this._previewBusy = false;
  }

  _startPreviewLoop(token) {
    this._stopPreviewLoop();
    if (!this.livePreview) return;
    this._lastChunkCount = 0;
    this._lastPartialText = "";
    this._previewTimer = setInterval(async () => {
      if (!this.recording || !this.recorder || this._previewBusy || token !== this._sessionToken) return;
      const curCount = this.recorder.chunks.length;
      if (curCount === this._lastChunkCount) return;
      const wav = this.recorder.getWavSnapshot();
      if (!wav || !window.teacherPet || !window.teacherPet.transcribeVoice) return;
      this._previewBusy = true;
      this._lastChunkCount = curCount;
      try {
        const res = await window.teacherPet.transcribeVoice(wav);
        if (!this.recording || token !== this._sessionToken) return;
        const text = String((res && (res.text || res.transcript)) || "").trim();
        if (text && text !== this._lastPartialText) {
          this._lastPartialText = text;
          this.onPartial(text);
        }
      } catch {
      } finally {
        this._previewBusy = false;
      }
    }, this.previewIntervalMs);
  }

  async toggle() {
    if (this.recording) {
      const token = ++this._sessionToken;
      this.recording = false;
      this._stopPreviewLoop();
      this.onStateChange("transcribing");
      try {
        const wavBytes = this.recorder ? await this.recorder.stop() : null;
        this.recorder = null;
        if (window.teacherPet && window.teacherPet.setVoiceBusy) window.teacherPet.setVoiceBusy(false);
        if (wavBytes && window.teacherPet && window.teacherPet.transcribeVoice) {
          const res = await window.teacherPet.transcribeVoice(wavBytes);
          const text = String((res && (res.text || res.transcript)) || "").trim() || this._lastPartialText;
          if (text) this.onResult(text);
        } else if (this._lastPartialText) {
          this.onResult(this._lastPartialText);
        }
      } catch (err) {
        this.onError(err);
      } finally {
        if (token === this._sessionToken) {
          this._lastPartialText = "";
          this.onStateChange("idle");
        }
      }
      return;
    }

    try {
      const token = ++this._sessionToken;
      if (window.teacherPet && window.teacherPet.setVoiceBusy) window.teacherPet.setVoiceBusy(true);
      this.recorder = new window.VoiceRecorder();
      await this.recorder.start();
      this.recording = true;
      this.onStateChange("recording");
      this._startPreviewLoop(token);
    } catch (err) {
      this.recording = false;
      this.recorder = null;
      this._stopPreviewLoop();
      if (window.teacherPet && window.teacherPet.setVoiceBusy) window.teacherPet.setVoiceBusy(false);
      this.onStateChange("idle");
      this.onError(err);
    }
  }

  async cancel() {
    if (!this.recording && !this.recorder) return;
    this._sessionToken++;
    this.recording = false;
    this._stopPreviewLoop();
    const rec = this.recorder;
    this.recorder = null;
    try { if (rec) await rec.stop(); } catch {}
    if (window.teacherPet && window.teacherPet.setVoiceBusy) window.teacherPet.setVoiceBusy(false);
    this._lastPartialText = "";
    this.onStateChange("idle");
  }
};

// ===== Friendly Wake-Word Parser & Hands-Free Offline Listener ("Cú ơi...", "Em ơi...") =====
function stripViTones(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

// Wrong-tone homophones of "cú" in Vietnamese STT output ("cứ", "cũ", "cụ", "cư", "cự", "củ", "cừ", "cử", "cữ")
const WRONG_CU_TONE_RE = /(^|[\s,.;:!?'"()\-])(?:cứ|cũ|cụ|cư|cự|củ|cừ|cử|cữ)(?=$|[\s,.;:!?'"()\-])/gi;

function sanitizeWrongCuHomophones(rawLower) {
  // Replace non-"cú" tonal homophones with a safe token so they never match wake-word "cú" after stripping diacritics
  return String(rawLower || "").replace(WRONG_CU_TONE_RE, "$1cxword");
}

window.playWakeChime = function playWakeChime(kind = "wake") {
  try {
    window._eduEchoGuardUntil = Math.max(window._eduEchoGuardUntil || 0, Date.now() + 780);
    if (window.teacherPet && window.teacherPet.notifyEchoGuard) {
      window.teacherPet.notifyEchoGuard(780);
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const notes = kind === "dismiss" ? [660, 494] : [587.33, 880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.085);
      gain.gain.setValueAtTime(0.0001, now + i * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.075, now + i * 0.085 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.085 + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.085);
      osc.stop(now + i * 0.085 + 0.16);
    });
    setTimeout(() => { try { ctx.close(); } catch {} }, 420);
  } catch {}
};

window.parseNaturalCall = function parseNaturalCall(rawText, petName = "", opts = {}) {
  const original = String(rawText || "").trim();
  if (!original) return { matched: false, wakeOnly: false, command: "", dismiss: false, greet: false, farewell: false };

  const inConversation = Boolean(opts && opts.inConversation);
  const safeOriginalLower = sanitizeWrongCuHomophones(original.toLowerCase());
  const norm = stripViTones(safeOriginalLower).replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const fullNorm = stripViTones(original).replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const customNorm = stripViTones(petName).replace(/[^\w\s]/g, " ").trim();

  // Explicit assistant identity (excludes generic "em ơi" / "bạn ơi" in standby to block YouTube/video false triggers)
  const strictPetRef = customNorm && customNorm.length >= 2 && customNorm !== "eduagent"
    ? `(?:be\\s+)?(?:cu|cu\\s+meo|tro\\s+ly|edu\\s*agent|${customNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`
    : "(?:be\\s+)?(?:cu|cu\\s+meo|tro\\s+ly|edu\\s*agent)";

  // 1. Farewell / bye-bye:
  // - Explicit with assistant name ("Bye Cú", "Tạm biệt Cú", "Cú ơi nghỉ đi") -> works anytime
  // - Bare farewell ("Tạm biệt", "Bye bye", "Đóng popup") -> only when already in direct conversation / typed
  const explicitFarewellRe = new RegExp(
    `^(?:(?:oi|e|thoi|ok|vay)\\s+)?(?:bye(?:\\s+bye)?|bai(?:\\s+bai)?|goodbye|tam\\s+biet|chao\\s+tam\\s+biet|ngu\\s+di|nghi\\s+di|dong\\s+popup|tat\\s+popup)\\s+${strictPetRef}(?:\\s+(?:oi|a|nhe|nha|di))?$`,
    "i"
  );
  const petThenFarewellRe = new RegExp(
    `^(?:(?:hey|alo|nay|e)\\s+)?${strictPetRef}(?:\\s+oi|\\s+a)?\\s+(?:bye(?:\\s+bye)?|bai(?:\\s+bai)?|tam\\s+biet|ngu\\s+di|nghi\\s+di|dong\\s+popup|tat\\s+popup|dong\\s+lai|tat\\s+di)(?:\\s+(?:nhe|nha|di))?$`,
    "i"
  );
  const bareFarewellRe = /^(?:(?:thoi|ok|vay)\s+)?(?:bye(?:\s+bye)?|bai(?:\s+bai)?|goodbye|tam\s+biet|chao\s+tam\s+biet|ngu\s+di|nghi\s+thoi|dong\s+popup|tat\s+popup)(?:\s+(?:nhe|nha|di))?$/i;

  if (explicitFarewellRe.test(norm) || petThenFarewellRe.test(norm) || (inConversation && bareFarewellRe.test(fullNorm))) {
    return { matched: true, wakeOnly: false, command: "", dismiss: true, greet: false, farewell: true };
  }

  // 2. Natural dismissal phrases while screen card is open
  if (/^(?:thoi(?:\s+nhe|\s+nha|\s+di)?|xong roi|ok xong|(?:thoi\s+)?cam on(?:\s+em|\s+cu)?(?:\s+nhe|\s+nha)?|(?:thoi\s+)?(?:dong|tat)(?:\s+lai|\s+di|\s+khung)?)$/.test(fullNorm)) {
    return { matched: false, wakeOnly: false, command: "", dismiss: true, greet: false, farewell: false };
  }

  // 3. Friendly greeting ("Chào Cú", "Xin chào Cú", "Hello Cú", "Chào buổi sáng Cú"...)
  const greetWithPetRe = new RegExp(
    `^(?:xin\\s+chao|chao|hello|helo|hi|alo)(?:\\s+buoi\\s+(?:sang|trua|chieu|toi))?\\s+${strictPetRef}(?:\\s+oi|\\s+a|\\s+nhe|\\s+nha)?$`,
    "i"
  );
  const petThenGreetRe = new RegExp(
    `^(?:(?:hey|alo|nay|e)\\s+)?${strictPetRef}(?:\\s+oi|\\s+a)?\\s+(?:xin\\s+chao|chao|hello|helo|hi)(?:\\s+(?:buoi\\s+(?:sang|trua|chieu|toi)|nhe|nha))?$`,
    "i"
  );
  const pureGreetRe = /^(?:xin\s+chao|chao\s+em|chao\s+ban|chao\s+buoi\s+(?:sang|trua|chieu|toi)|hello|hi)(?:\s+(?:nhe|nha|a))?$/i;
  if (greetWithPetRe.test(norm) || petThenGreetRe.test(norm)) {
    return { matched: true, wakeOnly: true, command: "", dismiss: false, greet: true, farewell: false };
  }
  if (pureGreetRe.test(fullNorm)) {
    return { matched: false, wakeOnly: false, command: original, dismiss: false, greet: true, farewell: false };
  }

  // 4. Strict Wake-Word Call anchored at utterance start ("Cú ơi...", "Bé Cú ơi...", "Trợ lý ơi...")
  // Reject overly long background monologues (> 22 words) when in passive standby
  const totalWords = fullNorm ? fullNorm.split(/\s+/).length : 0;
  if (!inConversation && totalWords > 22) {
    return { matched: false, wakeOnly: false, command: original, dismiss: false, greet: false, farewell: false };
  }

  const wakePatterns = [
    "(?:hey\\s+|alo\\s+|nay\\s+|e\\s+|oi\\s+|da\\s+)?(?:be\\s+)?(?:cu|cu\\s+meo|tro\\s+ly|edu\\s*agent)\\s+oi",
    "(?:hey|alo|nay|e)\\s+(?:be\\s+)?(?:cu|cu\\s+meo|tro\\s+ly|edu\\s*agent)",
    "(?:be\\s+cu|cu\\s+meo)(?:\\s+a|\\s+nha)?",
  ];
  if (customNorm && customNorm.length >= 2 && customNorm !== "eduagent") {
    const esc = customNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    wakePatterns.unshift(`(?:hey\\s+|alo\\s+|nay\\s+|e\\s+)?${esc}\\s+oi`);
    wakePatterns.push(`(?:hey|alo|nay|e)\\s+${esc}`);
  }

  const re = new RegExp(`^(?:(?:oi|e|nay|alo|hey|da)\\s+)?(?:${wakePatterns.join("|")})(?:\\s+oi|\\s+a|\\s+nhe)?(?:\\s+(.*))?$`, "i");
  const m = norm.match(re);
  if (!m) {
    return { matched: false, wakeOnly: false, command: original, dismiss: false, greet: false, farewell: false };
  }

  const normRemainder = (m[1] || "").trim();
  if (!normRemainder || normRemainder.length < 2) {
    return { matched: true, wakeOnly: true, command: "", dismiss: false, greet: true, farewell: false };
  }

  // Extract matching tail from original Vietnamese text (preserving diacritics)
  const origWords = original.split(/\s+/);
  const remWordCount = normRemainder.split(/\s+/).length;
  const command = origWords.slice(Math.max(0, origWords.length - remWordCount)).join(" ").replace(/^[,.\-!?\s]+/, "").trim();
  const quickAction = window.parseQuickAction ? window.parseQuickAction(command) : null;
  return {
    matched: true,
    wakeOnly: !command,
    command: command || original,
    dismiss: false,
    greet: false,
    farewell: false,
    action: quickAction,
  };
};

// ===== Local Zero-Latency Quick Action Parser (Windows, Classroom, Screen, TTS, Presentation) =====
const VI_WORD_NUMS = {
  mot: 1, hai: 2, ba: 3, bon: 4, tu: 4, nam: 5, sau: 6, bay: 7, tam: 8, chin: 9,
  muoi: 10, "muoi lam": 15, "hai muoi": 20, "ba muoi": 30, "bon muoi": 40, "nam muoi": 50,
};

function parseViNumber(token) {
  if (!token) return null;
  const t = String(token).trim().toLowerCase();
  if (/^\d+$/.test(t)) return Number(t);
  return VI_WORD_NUMS[t] || null;
}

window.parseQuickAction = function parseQuickAction(rawCommand) {
  const original = String(rawCommand || "").trim();
  if (!original) return null;
  const norm = stripViTones(original).replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!norm) return null;

  // 1. Window & App controls
  if (/^(?:mo|hien)(?:\s+lai)?\s+(?:popup|pop up|bang chat|khung chat|tro ly)(?:\s+(?:di|len|nhe|nha|giup))?$/.test(norm)) {
    return { type: "open_popup" };
  }
  if (/^(?:mo|vao)\s+(?:khong gian lam viec|workspace|cua so lon|ban day du)(?:\s+(?:di|nhe|nha|giup))?$/.test(norm)) {
    return { type: "open_workspace" };
  }
  if (/^(?:mo|vao)\s+(?:lop hoc|lop day them|quan ly lop|quan ly lop hoc|danh sach lop|bang lop|cham bai|lop hoc them)(?:\s+(?:di|nhe|nha|giup))?$/.test(norm)) {
    return { type: "open_tutor" };
  }
  if (/^(?:mo|xem)\s+(?:thu muc tai lieu|thu muc|folder|kho tai lieu)(?:\s+(?:di|nhe|nha|giup))?$/.test(norm)) {
    return { type: "open_folder" };
  }
  if (/^(?:an\s+(?:cu|pet|em)|thu\s+gon\s+(?:cu|pet)|tron\s+di(?:\s+cu)?|an\s+di(?:\s+cu)?)(?:\s+(?:di|nhe|nha))?$/.test(norm)) {
    return { type: "hide_pet" };
  }

  // 2. Classroom tools: Timer, Random Student Picker, Classroom Mode
  if (/^(?:dung|tat|ngung|huy)\s+(?:dong ho|bam gio|dem nguoc|hen gio)(?:\s+(?:di|nhe|nha))?$/.test(norm)) {
    return { type: "timer_stop" };
  }
  const timerM = norm.match(/^(?:bam gio|dem nguoc|hen gio|dat gio|chay dong ho)(?:\s+(?:cho\s+lop\s+)?(\d+|muoi lam|hai muoi|ba muoi|bon muoi|nam muoi|mot|hai|ba|bon|nam|sau|bay|tam|chin|muoi)\s*(phut|giay)?)?(?:\s+(?:di|nhe|nha|giup))?$/);
  if (timerM) {
    const val = parseViNumber(timerM[1]);
    const unit = timerM[2] || "phut";
    const seconds = val ? (unit === "giay" ? val : val * 60) : 180;
    return { type: "timer_start", seconds: Math.max(5, Math.min(3600, seconds)) };
  }
  const pickM = norm.match(/^(?:quay so|boc tham|chon ngau nhien|goi ngau nhien|quay ngau nhien)(?:\s+(?:ngau nhien|hoc sinh|so|ban))*(?:.*?(?:den|toi|trong|max)\s+(\d+))?(?:\s+(?:di|nhe|nha|giup))?$/);
  if (pickM) {
    const maxNum = pickM[1] ? Math.max(2, Math.min(200, Number(pickM[1]))) : null;
    return { type: "pick_student", max: maxNum };
  }
  if (/^(?:bat|mo)\s+che do\s+(?:lop hoc|dung lop|giang bai)(?:\s+(?:di|nhe|nha))?$/.test(norm)) {
    return { type: "classroom_mode", enabled: true };
  }
  if (/^(?:tat|thoat|dung)\s+che do\s+(?:lop hoc|dung lop|giang bai)(?:\s+(?:di|nhe|nha))?$/.test(norm)) {
    return { type: "classroom_mode", enabled: false };
  }

  // 3. Screen Reader & Clipboard controls
  if (/^(?:xoa|tat|bo|an)\s+(?:khung|khung do|vien do|chu thich)(?:\s+(?:di|nhe|nha))?$/.test(norm)) {
    return { type: "clear_hud" };
  }
  if (/^(?:copy|sao chep)(?:\s+(?:cau tra loi|ket qua|doan nay|noi dung))?(?:\s+(?:di|nhe|nha|giup))?$/.test(norm)) {
    return { type: "copy_answer" };
  }
  if (/^(?:quet lai|nhin lai|xem lai|doc lai|xem|nhin)\s+man hinh(?:\s+(?:di|nhe|nha|giup|giup em|giup toi))?$/.test(norm)) {
    return { type: "rescan_screen" };
  }
  if (/^(?:chuyen|dua|mo)\s+(?:cai nay\s+|man hinh nay\s+)?sang\s+opencode(?:\s+lam\s+file)?(?:\s+(?:di|nhe|nha))?$|^lam\s+file\s+tu\s+man\s+hinh(?:\s+nay)?$/.test(norm)) {
    return { type: "handoff_opencode" };
  }

  // 4. Offline English TTS ("đọc tiếng anh ...", "phát âm tiếng anh ...")
  const ttsM = original.match(/^(?:đọc|doc|phát âm|phat am)\s+(?:câu\s+|từ\s+|đoạn\s+)?(?:tiếng anh|tieng anh)(?:\s+câu|\s+từ)?\s*[:,-]?\s*(.+)$/i);
  if (ttsM && ttsM[1] && ttsM[1].trim().length >= 2) {
    return { type: "speak_en", text: ttsM[1].trim() };
  }

  // 5. Presentation & Basic OS Controls (Slides, Zoom, Save Screenshot)
  if (/^(?:chuyen\s+|sang\s+|qua\s+)?(?:slide|trang)\s+(?:tiep|tiep theo|sau|ke tiep)(?:\s+(?:di|nhe|nha))?$|^tiep\s+slide$/.test(norm)) {
    return { type: "slide_next" };
  }
  if (/^(?:quay lai\s+|lui\s+|ve\s+)?(?:slide|trang)\s+(?:truoc|cu)(?:\s+(?:di|nhe|nha))?$|^lui\s+slide$/.test(norm)) {
    return { type: "slide_prev" };
  }
  if (/^(?:phong to|zoom to|zoom in)(?:\s+(?:len|ra|man hinh|di|nhe|nha))?$/.test(norm)) {
    return { type: "zoom_in" };
  }
  if (/^(?:thu nho|zoom nho|zoom out)(?:\s+(?:lai|xuong|man hinh|di|nhe|nha))?$/.test(norm)) {
    return { type: "zoom_out" };
  }
  if (/^(?:chup\s+(?:luu\s+anh|luu|anh)\s+man hinh|luu\s+anh\s+man hinh|chup\s+man hinh\s+luu(?:\s+lai)?)(?:\s+(?:di|nhe|nha|giup))?$/.test(norm)) {
    return { type: "save_screenshot" };
  }

  return null;
};

window.WakeWordListener = class WakeWordListener {
  constructor({ onTranscript, onLevel, onError, sensitivity = "balanced" } = {}) {
    this.onTranscript = onTranscript || (() => {});
    this.onLevel = onLevel || (() => {});
    this.onError = onError || (() => {});

    this.running = false;
    this.paused = false;
    this.busyStt = false;
    this.stream = null;
    this.audioCtx = null;
    this.workletNode = null;
    this.sampleRate = 48000;
    this.sensitivity = ["relaxed", "balanced", "strict"].includes(sensitivity) ? sensitivity : "balanced";
    this.echoGuardUntil = 0;

    // Adaptive speech-band VAD state
    this.noiseFloor = 0.008;
    this.inSpeech = false;
    this.speechFrames = 0;
    this.voicedFrames = 0;
    this.totalFrames = 0;
    this.silenceMs = 0;
    this.speechMs = 0;
    this.mediaCooldownUntil = 0;
    this.preRoll = [];
    this.preRollSamples = 0;
    this.speechChunks = [];
  }

  setSensitivity(mode) {
    if (["relaxed", "balanced", "strict"].includes(mode)) {
      this.sensitivity = mode;
    }
  }

  armEchoGuard(durationMs = 950) {
    this.echoGuardUntil = Math.max(this.echoGuardUntil, Date.now() + Math.max(300, Number(durationMs) || 950));
    this._resetVad();
    this.onLevel(0);
  }

  async start() {
    if (this.running) return true;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false, // Disable browser AGC pumping so distant laptop speaker bleed isn't boosted!
          channelCount: 1,
        },
      });
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      this.sampleRate = this.audioCtx.sampleRate;
      const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
      await this.audioCtx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const source = this.audioCtx.createMediaStreamSource(this.stream);
      this.workletNode = new AudioWorkletNode(this.audioCtx, "pcm-capture-processor");
      this.workletNode.port.onmessage = (ev) => {
        if (!this.running || this.paused || !ev.data) return;
        this._handleAudioFrame(ev.data);
      };

      const muteGain = this.audioCtx.createGain();
      muteGain.gain.value = 0;
      source.connect(this.workletNode);
      this.workletNode.connect(muteGain);
      muteGain.connect(this.audioCtx.destination);

      this.running = true;
      this.paused = false;
      this._resetVad();
      return true;
    } catch (err) {
      this.onError(err);
      return false;
    }
  }

  pause() {
    this.paused = true;
    this._resetVad();
    this.onLevel(0);
  }

  resume() {
    if (!this.running) return;
    this.paused = false;
    this._resetVad();
  }

  async stop() {
    this.running = false;
    this.paused = false;
    this._resetVad();
    try {
      if (this.workletNode) this.workletNode.disconnect();
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.audioCtx) await this.audioCtx.close();
    } catch {}
    this.workletNode = null;
    this.stream = null;
    this.audioCtx = null;
  }

  _resetVad() {
    this.inSpeech = false;
    this.speechFrames = 0;
    this.voicedFrames = 0;
    this.totalFrames = 0;
    this.silenceMs = 0;
    this.speechMs = 0;
    this.preRoll = [];
    this.preRollSamples = 0;
    this.speechChunks = [];
  }

  _getGateProfile() {
    if (this.sensitivity === "strict") {
      return { minRms: 0.021, snrMult: 3.5, keepMult: 2.2, onsetFrames: 5 };
    }
    if (this.sensitivity === "relaxed") {
      return { minRms: 0.012, snrMult: 2.5, keepMult: 1.75, onsetFrames: 3 };
    }
    return { minRms: 0.016, snrMult: 3.0, keepMult: 1.95, onsetFrames: 4 };
  }

  _analyzeFrameFeatures(samples) {
    const n = samples.length;
    if (!n) return { rms: 0, isSpeechLike: false };
    let sumSq = 0;
    let diffSq = 0;
    let peak = 0;
    let zc = 0;
    let prev = samples[0];
    for (let i = 0; i < n; i++) {
      const x = samples[i];
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;
      sumSq += x * x;
      if (i > 0) {
        const d = x - 0.95 * prev;
        diffSq += d * d;
        if ((x >= 0 && prev < 0) || (x < 0 && prev >= 0)) zc++;
      }
      prev = x;
    }
    const rms = Math.sqrt(sumSq / n);
    const hfRms = Math.sqrt(diffSq / Math.max(1, n - 1));
    const zcr = zc / Math.max(1, n - 1);
    const crest = peak / (rms + 1e-6);
    // Human vocal tract speech at 48kHz has moderate ZCR (~0.01–0.22), balanced pre-emphasis ratio, and non-impulsive crest
    const zcrMax = this.sampleRate > 24000 ? 0.24 : 0.36;
    const hfRatio = hfRms / (rms + 1e-6);
    const isSpeechLike = zcr >= 0.008 && zcr <= zcrMax && hfRatio >= 0.14 && hfRatio <= 1.55 && crest <= 9.5;
    return { rms, isSpeechLike };
  }

  _handleAudioFrame(samples) {
    const now = Date.now();
    if (now < this.echoGuardUntil || now < (window._eduEchoGuardUntil || 0)) {
      if (this.inSpeech || this.preRoll.length) this._resetVad();
      return;
    }

    const { rms, isSpeechLike } = this._analyzeFrameFeatures(samples);
    const frameMs = (samples.length / this.sampleRate) * 1000;
    const gate = this._getGateProfile();

    // Cooldown after continuous background media/video monologue detection
    if (now < this.mediaCooldownUntil) {
      if (rms < gate.minRms * 0.85) {
        this.mediaCooldownUntil = 0;
      }
      return;
    }

    if (!this.inSpeech) {
      // Maintain ~340ms rolling pre-roll so first syllable ("Cú...") is never clipped
      this.preRoll.push(samples);
      this.preRollSamples += samples.length;
      const maxPre = Math.round(this.sampleRate * 0.34);
      while (this.preRollSamples > maxPre && this.preRoll.length > 1) {
        const dropped = this.preRoll.shift();
        this.preRollSamples -= dropped.length;
      }

      // Slowly adapt background noise floor (tracks steady fan/music hum)
      if (rms < this.noiseFloor * 1.75) {
        this.noiseFloor = this.noiseFloor * 0.96 + rms * 0.04;
      } else if (!isSpeechLike) {
        this.noiseFloor = this.noiseFloor * 0.985 + rms * 0.015;
      } else {
        this.noiseFloor = this.noiseFloor * 0.996 + rms * 0.004;
      }
      this.noiseFloor = Math.max(0.003, Math.min(0.042, this.noiseFloor));

      const threshold = Math.max(gate.minRms, this.noiseFloor * gate.snrMult);
      if (rms >= threshold && isSpeechLike) {
        this.speechFrames += 1;
        if (this.speechFrames >= gate.onsetFrames) {
          this.inSpeech = true;
          this.voicedFrames = this.speechFrames;
          this.totalFrames = this.speechFrames;
          this.silenceMs = 0;
          this.speechMs = frameMs * this.speechFrames;
          this.speechChunks = [...this.preRoll];
          this.preRoll = [];
          this.preRollSamples = 0;
        }
      } else {
        this.speechFrames = Math.max(0, this.speechFrames - 1);
      }
      return;
    }

    // Active speech segment
    this.speechChunks.push(samples);
    this.speechMs += frameMs;
    this.totalFrames += 1;
    if (isSpeechLike) this.voicedFrames += 1;
    this.onLevel(Math.min(1, rms * 10));

    const keepThreshold = Math.max(gate.minRms * 0.68, this.noiseFloor * gate.keepMult);
    if (rms < keepThreshold) {
      this.silenceMs += frameMs;
    } else {
      this.silenceMs = 0;
    }

    // Continuous non-stop sound > 6.2s without pause = laptop media/YouTube/lecture playback -> drop & cooldown!
    if (this.speechMs >= 6200 && this.silenceMs < 240) {
      this._resetVad();
      this.onLevel(0);
      this.mediaCooldownUntil = Date.now() + 1800;
      return;
    }

    if (this.silenceMs >= 680 || this.speechMs >= 5800) {
      const chunks = this.speechChunks;
      const durMs = this.speechMs - this.silenceMs;
      const voicedRatio = this.voicedFrames / Math.max(1, this.totalFrames);
      this._resetVad();
      this.onLevel(0);
      if (durMs >= 300 && voicedRatio >= 0.34) {
        void this._dispatchUtterance(chunks);
      }
    }
  }

  async _dispatchUtterance(chunks) {
    if (this.busyStt || !window.teacherPet || !window.teacherPet.transcribeVoice) return;
    this.busyStt = true;
    try {
      const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
      if (totalLen < this.sampleRate * 0.30) return;
      const merged = new Float32Array(totalLen);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      const helper = new window.VoiceRecorder();
      const down = helper._downsample(merged, this.sampleRate, 16000);
      const wav = helper._encodeWav(down, 16000);
      const res = await window.teacherPet.transcribeVoice(wav, { wakeMode: true });
      if (res && res.ok && res.text) {
        this.onTranscript(res.text, res);
      }
    } catch {
      // Silent ignore for transient ambient noise
    } finally {
      this.busyStt = false;
    }
  }
};

// ===== Siri / Bixby Style 3-Step Biometric Voiceprint Enrollment Widget =====
const VOICE_ID_PHRASES = [
  "Cú ơi, mở bảng trợ lý",
  "Cú ơi, nhìn màn hình giúp cô",
  "Chào Cú, hôm nay có bài mới không?",
];

window.VoiceIdWidget = class VoiceIdWidget {
  constructor({ container, api, compact = false } = {}) {
    this.container = container;
    this.api = api || window.teacherPet;
    this.compact = Boolean(compact);
    this.profile = {
      enabled: false,
      enrolled: false,
      sampleCount: 0,
      sensitivity: "balanced",
      engine: "campplus-192d",
      samples: [],
    };
    this.mode = "idle"; // "idle" | "enrolling" | "processing" | "testing"
    this.currentStep = 1;
    this.level = 0;
    this.statusMsg = "";
    this.statusTone = "neutral"; // "neutral" | "ok" | "warn" | "err"
    this._recorder = null;
    this._autoStopTimer = null;
    this._spokeFrames = 0;
    this._silentAfterSpoke = 0;
    this._lastTick = 0;

    if (this.api && this.api.onVoiceProfileUpdated) {
      this.api.onVoiceProfileUpdated((p) => {
        if (p) {
          this.profile = { ...this.profile, ...p };
          if (this.mode === "idle") this.render();
        }
      });
    }
  }

  async init(initialProfile = null) {
    if (initialProfile) {
      this.profile = { ...this.profile, ...initialProfile };
    } else if (this.api && this.api.voiceProfileGet) {
      const p = await this.api.voiceProfileGet();
      if (p) this.profile = { ...this.profile, ...p };
    }
    this.render();
  }

  async cancelActive() {
    if (this._autoStopTimer) {
      clearTimeout(this._autoStopTimer);
      this._autoStopTimer = null;
    }
    const rec = this._recorder;
    this._recorder = null;
    this.mode = "idle";
    this.level = 0;
    if (rec) {
      try { await rec.stop(); } catch {}
    }
    if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(false);
    this.render();
  }

  async _captureUtterance(maxMs = 4200) {
    if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(true);
    this._spokeFrames = 0;
    this._silentAfterSpoke = 0;
    this._lastTick = performance.now();

    return new Promise(async (resolve) => {
      let finished = false;
      const done = async () => {
        if (finished) return;
        finished = true;
        if (this._autoStopTimer) {
          clearTimeout(this._autoStopTimer);
          this._autoStopTimer = null;
        }
        const rec = this._recorder;
        this._recorder = null;
        this.level = 0;
        let wav = null;
        try {
          if (rec) wav = await rec.stop();
        } catch {}
        resolve(wav);
      };

      this._finishCurrentCapture = done;

      try {
        const rec = new window.VoiceRecorder((lvl) => {
          this.level = lvl;
          const bar = this.container && this.container.querySelector(".vid-meter-fill");
          if (bar) bar.style.width = `${Math.min(100, Math.round(lvl * 100))}%`;

          const now = performance.now();
          const dt = Math.min(100, Math.max(8, now - this._lastTick));
          this._lastTick = now;

          if (lvl >= 0.16) {
            this._spokeFrames += dt;
            this._silentAfterSpoke = 0;
          } else if (this._spokeFrames >= 420) {
            this._silentAfterSpoke += dt;
            if (this._silentAfterSpoke >= 640) {
              void done();
            }
          }
        });
        this._recorder = rec;
        await rec.start();
        this._autoStopTimer = setTimeout(() => void done(), maxMs);
      } catch {
        await done();
      }
    });
  }

  async startEnrollmentFlow(startAtStep = 1) {
    if (this.mode !== "idle") return;
    const resetFirst = startAtStep === 1;
    for (let step = startAtStep; step <= VOICE_ID_PHRASES.length; step++) {
      this.mode = "enrolling";
      this.currentStep = step;
      this.statusTone = "neutral";
      this.statusMsg = `Đọc tự nhiên câu mẫu ${step}/3 (tự chốt khi dứt câu)...`;
      this.render();

      const phrase = VOICE_ID_PHRASES[step - 1];
      const wav = await this._captureUtterance(4600);
      if (this.mode !== "enrolling") {
        if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(false);
        return;
      }

      this.mode = "processing";
      this.statusMsg = `Đang trích xuất đặc trưng giọng mẫu ${step}/3...`;
      this.render();

      if (!wav) {
        this.mode = "idle";
        this.statusTone = "err";
        this.statusMsg = `Chưa thu được âm thanh ở mẫu ${step}/3. Bấm để thu tiếp.`;
        if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(false);
        this.render();
        return;
      }

      const res = await this.api.voiceProfileEnroll({
        wavBytes: wav,
        stepIndex: step,
        phrase,
        resetFirst: resetFirst && step === 1,
      });

      if (!res || !res.ok) {
        this.mode = "idle";
        this.statusTone = "warn";
        this.statusMsg = (res && res.error) || `Mẫu ${step}/3 chưa rõ, hãy thử lại.`;
        if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(false);
        this.render();
        return;
      }

      if (res.profile) this.profile = { ...this.profile, ...res.profile };
    }

    if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(false);
    this.mode = "idle";
    this.statusTone = "ok";
    this.statusMsg = "Đã lưu giọng mẫu! Từ giờ Cú sẽ ưu tiên nhận đúng giọng của bạn và bỏ qua âm thanh từ loa laptop.";
    this.render();
  }

  async runLiveVerifyTest() {
    if (this.mode !== "idle" || !this.profile.enrolled) return;
    this.mode = "testing";
    this.statusTone = "neutral";
    this.statusMsg = "Hãy nói thử: \"Cú ơi...\" để kiểm tra độ khớp giọng...";
    this.render();

    const wav = await this._captureUtterance(3800);
    if (this.api && this.api.setVoiceBusy) this.api.setVoiceBusy(false);
    if (this.mode !== "testing") return;

    this.mode = "processing";
    this.statusMsg = "Đang đối chiếu giọng mẫu...";
    this.render();

    if (!wav) {
      this.mode = "idle";
      this.statusTone = "warn";
      this.statusMsg = "Chưa nghe thấy tiếng nói khi thử.";
      this.render();
      return;
    }

    const res = await this.api.voiceProfileVerifyTest(wav);
    this.mode = "idle";
    if (!res || !res.speaker) {
      this.statusTone = "warn";
      this.statusMsg = (res && res.error) || "Chưa nghe rõ câu thử, hãy nói gần micro hơn.";
      this.render();
      return;
    }

    const spk = res.speaker;
    const pct = Math.max(0, Math.min(99, Math.round((Number(spk.score) || 0) * 100)));
    if (spk.verified) {
      this.statusTone = "ok";
      this.statusMsg = `✓ Khớp giọng mẫu (${pct}% · ngưỡng ${Math.round((spk.threshold || 0.45) * 100)}%) — "${res.text}"`;
    } else {
      this.statusTone = "err";
      this.statusMsg = `✕ Đã chặn giọng lạ / loa ngoài (${pct}% < ${Math.round((spk.threshold || 0.45) * 100)}%)`;
    }
    this.render();
  }

  render() {
    if (!this.container) return;
    const p = this.profile;
    const doneIds = new Set((p.samples || []).map((s) => Number(s.id)));
    const nextMissingStep = [1, 2, 3].find((idx) => !doneIds.has(idx)) || 1;
    const busy = this.mode !== "idle";

    const badgeText = p.enrolled
      ? (p.enabled ? `Đã bật Voice ID (${p.sampleCount}/3 mẫu)` : `Tạm tắt (${p.sampleCount}/3 mẫu)`)
      : "Chưa lấy giọng mẫu";
    const badgeCls = p.enrolled && p.enabled ? "ok" : "neutral";

    const stepsHtml = VOICE_ID_PHRASES.map((phr, i) => {
      const idx = i + 1;
      const isDone = doneIds.has(idx);
      const isCurrent = this.mode === "enrolling" && this.currentStep === idx;
      return `
        <div class="vid-step ${isDone ? "done" : ""} ${isCurrent ? "recording" : ""}">
          <span class="vid-step-badge">${isDone ? "✓" : idx}</span>
          <span class="vid-step-phrase">“${phr}”</span>
        </div>
      `;
    }).join("");

    this.container.innerHTML = `
      <div class="vid-card ${this.compact ? "compact" : ""}">
        <div class="vid-head">
          <div>
            <div class="vid-title">Giọng mẫu "Cú ơi" (Voice ID)</div>
            <div class="vid-sub">Lọc âm phát ra từ loa laptop, video &amp; chỉ phản hồi đúng giọng của bạn.</div>
          </div>
          <span class="vid-pill ${badgeCls}">${badgeText}</span>
        </div>

        <div class="vid-controls-row">
          <label class="vid-field">
            <span>Chống gọi nhầm</span>
            <select class="vid-sens-select" ${busy ? "disabled" : ""}>
              <option value="balanced" ${p.sensitivity === "balanced" ? "selected" : ""}>Chuẩn (Khuyên dùng)</option>
              <option value="strict" ${p.sensitivity === "strict" ? "selected" : ""}>Khắt khe (Loa ngoài / Ồn)</option>
              <option value="relaxed" ${p.sensitivity === "relaxed" ? "selected" : ""}>Thoải mái (Phòng yên tĩnh)</option>
            </select>
          </label>
          ${p.enrolled ? `
            <label class="vid-toggle-lbl">
              <input type="checkbox" class="vid-enable-chk" ${p.enabled ? "checked" : ""} ${busy ? "disabled" : ""} />
              <span>Đối chiếu giọng</span>
            </label>
          ` : ""}
        </div>

        <div class="vid-steps">${stepsHtml}</div>

        ${(this.mode === "enrolling" || this.mode === "testing") ? `
          <div class="vid-meter-wrap">
            <div class="vid-meter"><div class="vid-meter-fill" style="width:${Math.round(this.level * 100)}%"></div></div>
            <button type="button" class="chip-btn primary vid-btn-stop-now">Chốt câu</button>
            <button type="button" class="chip-btn vid-btn-cancel">Hủy</button>
          </div>
        ` : ""}

        ${this.statusMsg ? `<div class="vid-status ${this.statusTone}">${this.statusMsg}</div>` : ""}

        <div class="vid-actions">
          ${!busy ? `
            <button type="button" class="chip-btn primary vid-btn-enroll">
              ${p.sampleCount >= 3 ? "Thu lại 3 mẫu giọng" : (p.sampleCount > 0 ? `Thu tiếp mẫu ${nextMissingStep}/3` : "Lấy giọng mẫu (3 câu)")}
            </button>
            ${p.enrolled ? `<button type="button" class="chip-btn vid-btn-test">Thử gọi</button>` : ""}
            ${p.enrolled ? `<button type="button" class="chip-btn danger vid-btn-clear">Xóa mẫu</button>` : ""}
          ` : ""}
        </div>
      </div>
    `;

    const sensSel = this.container.querySelector(".vid-sens-select");
    if (sensSel) {
      sensSel.addEventListener("change", async () => {
        const updated = await this.api.voiceProfileUpdate({ sensitivity: sensSel.value });
        if (updated) this.profile = { ...this.profile, ...updated };
        this.render();
      });
    }

    const chk = this.container.querySelector(".vid-enable-chk");
    if (chk) {
      chk.addEventListener("change", async () => {
        const updated = await this.api.voiceProfileUpdate({ enabled: chk.checked });
        if (updated) this.profile = { ...this.profile, ...updated };
        this.render();
      });
    }

    const btnEnroll = this.container.querySelector(".vid-btn-enroll");
    if (btnEnroll) {
      btnEnroll.addEventListener("click", () => {
        const startStep = p.sampleCount >= 3 || p.sampleCount === 0 ? 1 : nextMissingStep;
        void this.startEnrollmentFlow(startStep);
      });
    }

    const btnTest = this.container.querySelector(".vid-btn-test");
    if (btnTest) {
      btnTest.addEventListener("click", () => void this.runLiveVerifyTest());
    }

    const btnClear = this.container.querySelector(".vid-btn-clear");
    if (btnClear) {
      btnClear.addEventListener("click", async () => {
        const updated = await this.api.voiceProfileClear();
        if (updated) this.profile = { ...this.profile, ...updated };
        this.statusTone = "neutral";
        this.statusMsg = "Đã xóa mẫu giọng.";
        this.render();
      });
    }

    const btnStopNow = this.container.querySelector(".vid-btn-stop-now");
    if (btnStopNow) {
      btnStopNow.addEventListener("click", () => {
        if (this._finishCurrentCapture) void this._finishCurrentCapture();
      });
    }

    const btnCancel = this.container.querySelector(".vid-btn-cancel");
    if (btnCancel) {
      btnCancel.addEventListener("click", () => void this.cancelActive());
    }
  }
};
