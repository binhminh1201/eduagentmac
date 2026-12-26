const api = window.teacherPet;
const shellEl = document.getElementById("onscreen-shell");
const titleEl = document.getElementById("os-title");
const metaEl = document.getElementById("os-meta");
const dotEl = document.getElementById("os-dot");
const bodyEl = document.getElementById("os-body");
const inputEl = document.getElementById("os-input");
const askBarEl = document.getElementById("os-ask-bar");
const sendBtn = document.getElementById("os-send");
const micBtn = document.getElementById("os-mic");
const clearHudBtn = document.getElementById("os-clear-hud");

let lastPlainText = "";
let osLoaderCtrl = null;
let osStreamCtrl = null;
let isStreaming = false;
let isCompactMode = false;
let voiceRecorder = null;
let isRecording = false;
let resizeQueued = false;

function scheduleResize() {
  if (resizeQueued) return;
  resizeQueued = true;
  requestAnimationFrame(() => {
    resizeQueued = false;
    const minH = isCompactMode ? 54 : 156;
    const maxH = isCompactMode ? 132 : 390;
    const h = Math.min(maxH, Math.max(minH, shellEl.scrollHeight + 4));
    api.resizeOnScreen(h);
  });
}

function setMeta(text) {
  if (!metaEl) return;
  if (text) {
    metaEl.textContent = text;
    metaEl.classList.remove("hidden");
  } else {
    metaEl.textContent = "";
    metaEl.classList.add("hidden");
  }
}

function stopLoader() {
  if (osLoaderCtrl) {
    osLoaderCtrl.stop();
    osLoaderCtrl = null;
  }
}

function stopStreamPacer() {
  if (osStreamCtrl) {
    osStreamCtrl.destroy();
    osStreamCtrl = null;
  }
}

function renderCard({ title, body, loading, streaming, meta, hasBoxes, compact }) {
  isCompactMode = Boolean(compact);
  shellEl.classList.toggle("compact-bubble", isCompactMode);
  if (askBarEl) askBarEl.classList.toggle("hidden", isCompactMode);

  if (title !== undefined) titleEl.textContent = title || "Đọc nhanh màn hình";
  if (meta !== undefined) setMeta(isCompactMode ? "" : meta);
  else if (isCompactMode) setMeta("");
  if (hasBoxes !== undefined && clearHudBtn) {
    clearHudBtn.classList.toggle("hidden", isCompactMode || !hasBoxes);
  }
  isStreaming = Boolean(streaming || loading);
  if (dotEl) {
    dotEl.classList.toggle("online", !isStreaming);
    dotEl.classList.toggle("offline", isStreaming);
  }

  lastPlainText = body || "";
  stopLoader();

  if (loading && window.EduLoader) {
    stopStreamPacer();
    osLoaderCtrl = window.EduLoader.mount(bodyEl, {
      label: title || "Đang nhìn màn hình...",
      sub: body || "Qwen4-VL đang đọc...",
      vertical: true,
    });
  } else if (streaming && window.EduStream && !isCompactMode) {
    if (!osStreamCtrl) {
      osStreamCtrl = window.EduStream.create({
        container: bodyEl,
        scrollContainer: bodyEl,
        startWithLoader: false,
        onRender: () => scheduleResize(),
      });
    }
    osStreamCtrl.setTarget(lastPlainText || "");
  } else if (!streaming && osStreamCtrl) {
    const ctrl = osStreamCtrl;
    osStreamCtrl = null;
    void ctrl.finish(lastPlainText || "");
  } else {
    stopStreamPacer();
    bodyEl.innerHTML = window.formatCleanHtml(lastPlainText || "", { streaming: Boolean(streaming) });
    bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  scheduleResize();
}

api.onOnScreenData((payload) => {
  renderCard(payload || {});
});

if (api.onScreenStream) {
  api.onScreenStream((payload) => {
    if (!payload) return;
    renderCard({
      compact: false,
      title: payload.title,
      body: payload.text,
      loading: false,
      streaming: !payload.done,
      meta: payload.meta,
      hasBoxes: Boolean(payload.boxCount > 0),
    });
  });
}

function submitQuestion(q) {
  const text = String(q || "").trim();
  if (!text) return;
  inputEl.value = "";
  if (api.screenAsk) {
    api.screenAsk({ question: text, freshCapture: true });
  } else {
    api.triggerScreenQA(text);
  }
}

sendBtn.addEventListener("click", () => {
  submitQuestion(inputEl.value);
});

inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitQuestion(inputEl.value);
  } else if (e.key === "Escape") {
    e.preventDefault();
    if (api.screenClearHud) api.screenClearHud();
    api.closeOnScreen();
  }
});

// Inline voice ask right inside On-Screen Card (click to toggle)
async function toggleMic() {
  if (isRecording) {
    isRecording = false;
    micBtn.classList.remove("active");
    const rec = voiceRecorder;
    voiceRecorder = null;
    if (!rec) {
      if (api.setVoiceBusy) api.setVoiceBusy(false);
      return;
    }
    const wav = await rec.stop();
    if (api.setVoiceBusy) api.setVoiceBusy(false);
    if (!wav) return;
    inputEl.placeholder = "Đang nghe tiếng Việt...";
    const stt = await api.transcribeVoice(wav);
    inputEl.placeholder = "Cứ hỏi tiếp hoặc nói thẳng...";
    if (stt && stt.ok && stt.text) {
      submitQuestion(stt.text);
    }
    return;
  }

  try {
    if (api.setVoiceBusy) api.setVoiceBusy(true);
    const rec = new window.VoiceRecorder();
    await rec.start();
    voiceRecorder = rec;
    isRecording = true;
    micBtn.classList.add("active");
    inputEl.placeholder = "Đang nghe... bấm mic lần nữa để gửi";
  } catch {
    isRecording = false;
    micBtn.classList.remove("active");
    if (api.setVoiceBusy) api.setVoiceBusy(false);
  }
}

micBtn.addEventListener("click", () => {
  void toggleMic();
});

document.getElementById("os-rescan").addEventListener("click", () => {
  if (api.screenAsk) {
    api.screenAsk({ question: "", freshCapture: true, resetHistory: false });
  } else {
    api.triggerScreenQA();
  }
});

clearHudBtn.addEventListener("click", () => {
  if (api.screenClearHud) api.screenClearHud();
  clearHudBtn.classList.add("hidden");
});

document.getElementById("os-copy").addEventListener("click", () => {
  if (lastPlainText && navigator.clipboard) {
    navigator.clipboard.writeText(lastPlainText).catch(() => {});
  }
});

document.getElementById("os-handoff").addEventListener("click", () => {
  if (api.screenHandoffOpenCode) {
    api.screenHandoffOpenCode(inputEl.value.trim());
    inputEl.value = "";
  } else {
    api.openInOpenCode();
  }
});

document.getElementById("os-close").addEventListener("click", () => {
  if (api.screenAbort) api.screenAbort();
  if (api.screenClearHud) api.screenClearHud();
  api.closeOnScreen();
});
