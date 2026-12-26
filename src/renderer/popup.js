const api = window.teacherPet;

let uiConfig = { name: "EduAgent", skin: "owl", color: "#d64631", glasses: true, hat: false, classroomMode: false, sessionWindowMinutes: 60 };
let skyActions = { pinned: [], dropPresets: {} };
let sessionInfo = null;
let authState = null;
const PRESET_WINDOWS = new Set([0, 15, 30, 60, 180, 360, 720, 1440]);
let attachedFiles = [];
let liveAssistantEl = null;
let liveLoaderCtrl = null;
let liveStreamCtrl = null;
let liveRawBuffer = "";
let isSubmitting = false;

let isRecording = false;
let voiceRecorder = null;

let timerSec = 180;
let timerInterval = null;

const el = {
  statusDot: document.getElementById("status-dot"),
  petTitle: document.getElementById("pet-title"),
  dropBody: document.getElementById("drop-body"),
  classroomPanel: document.getElementById("classroom-panel"),
  customizePanel: document.getElementById("customize-panel"),
  assistantBody: document.getElementById("assistant-body"),
  pinnedActions: document.getElementById("pinned-actions"),
  chatFeed: document.getElementById("chat-feed"),
  artifactsBar: document.getElementById("artifacts-bar"),
  attachedBar: document.getElementById("attached-bar"),
  popupComposer: document.getElementById("popup-composer"),
  popupFilePicker: document.getElementById("popup-file-picker"),
  btnAttach: document.getElementById("btn-attach"),
  promptInput: document.getElementById("prompt-input"),
  modelSelect: document.getElementById("model-select"),
  btnMic: document.getElementById("btn-mic"),
  btnSend: document.getElementById("btn-send"),
  btnAbort: document.getElementById("btn-abort"),
  btnClassroom: document.getElementById("btn-classroom"),
  btnWakeToggle: document.getElementById("btn-wake-toggle"),
  sessionSelect: document.getElementById("session-window-select"),
  sessionCustomWrap: document.getElementById("session-custom-wrap"),
  sessionCustomVal: document.getElementById("session-custom-val"),
  sessionUtcBadge: document.getElementById("session-utc-badge"),
  tierPill: document.getElementById("tier-pill"),
  authGate: document.getElementById("auth-gate"),
  authGateMsg: document.getElementById("auth-gate-msg"),
  authKeyFields: document.getElementById("auth-key-fields"),
  authAccFields: document.getElementById("auth-acc-fields"),
  authKeyInput: document.getElementById("auth-key-input"),
  authLoginInput: document.getElementById("auth-login-input"),
  authPassInput: document.getElementById("auth-pass-input"),
  btnModeKey: document.getElementById("btn-mode-key"),
  btnModeAcc: document.getElementById("btn-mode-acc"),
  authStatusLine: document.getElementById("auth-status-line"),
  updateStatusLine: document.getElementById("update-status-line"),
  popupUpdateBar: document.getElementById("popup-update-bar"),
  popupUpdateText: document.getElementById("popup-update-text"),
  btnPopupUpdate: document.getElementById("btn-popup-update"),
  btnCheckUpdate: document.getElementById("btn-check-update"),
  btnAuthLogout: document.getElementById("btn-auth-logout"),
  onboardingPanel: document.getElementById("onboarding-panel"),
  obStep1: document.getElementById("ob-step-1"),
  obStep2: document.getElementById("ob-step-2"),
  obName: document.getElementById("ob-name"),
  obClass: document.getElementById("ob-class"),
  obCount: document.getElementById("ob-count"),
  obCurriculum: document.getElementById("ob-curriculum"),
  obSubjects: document.getElementById("ob-subjects"),
  tidyPanel: document.getElementById("tidy-panel"),
  tidyStatus: document.getElementById("tidy-status"),
  tidyList: document.getElementById("tidy-list"),
  btnTidyApply: document.getElementById("btn-tidy-apply"),
  touchReceipt: document.getElementById("touch-receipt"),
};
let authInputMode = "key";
let scannedDeskItems = [];
let updateState = null;
let popupVoiceProfile = { enabled: false, enrolled: false, sampleCount: 0, sensitivity: "balanced" };
let popupVoiceIdWidget = null;

function renderUpdateState(st) {
  if (st) updateState = st;
  if (!updateState) return;

  if (el.updateStatusLine) {
    const cur = updateState.currentVersion || "";
    if (updateState.status === "ready") {
      el.updateStatusLine.textContent = `v${cur} · Đã tải xong v${updateState.availableVersion} (sẵn sàng cập nhật)`;
    } else if (updateState.status === "downloading") {
      el.updateStatusLine.textContent = `v${cur} · Đang tải ngầm bản v${updateState.availableVersion}...`;
    } else if (updateState.status === "checking") {
      el.updateStatusLine.textContent = `v${cur} · Đang kiểm tra cập nhật...`;
    } else if (updateState.status === "full_required") {
      el.updateStatusLine.textContent = `v${cur} · Có bản lớn v${updateState.availableVersion} (cần tải bộ cài mới)`;
    } else if (updateState.status === "error" && updateState.error) {
      el.updateStatusLine.textContent = `v${cur} · ${updateState.error}`;
    } else {
      el.updateStatusLine.textContent = `Phiên bản hiện tại: v${cur} (mới nhất)`;
    }
  }

  if (!el.popupUpdateBar || !el.btnPopupUpdate) return;
  if (updateState.status === "ready" && updateState.availableVersion) {
    el.popupUpdateBar.classList.remove("hidden");
    el.popupUpdateText.textContent = `Bản mới v${updateState.availableVersion}`;
    el.btnPopupUpdate.textContent = "Cập nhật ngay →";
    el.btnPopupUpdate.disabled = false;
    el.btnPopupUpdate.title = updateState.notes
      ? `v${updateState.availableVersion}: ${updateState.notes}\nBấm khi rảnh tay để khởi động lại (~2 giây).`
      : `Bấm khi rảnh tay để khởi động lại và cập nhật lên v${updateState.availableVersion} (~2 giây).`;
  } else if (updateState.status === "applying") {
    el.popupUpdateBar.classList.remove("hidden");
    el.popupUpdateText.textContent = `Đang lên v${updateState.availableVersion}...`;
    el.btnPopupUpdate.textContent = "Đang khởi động lại...";
    el.btnPopupUpdate.disabled = true;
  } else {
    el.popupUpdateBar.classList.add("hidden");
  }
}

function renderAuthState(state) {
  if (state) authState = state;
  if (!authState || !authState.enforced) {
    el.tierPill.classList.add("hidden");
    el.authGate.classList.add("hidden");
    el.authStatusLine.classList.add("hidden");
    el.btnAuthLogout.classList.add("hidden");
    maybeShowOnboardingOrChat();
    return;
  }

  if (authState.activated && authState.entitlements) {
    const ent = authState.entitlements;
    el.tierPill.textContent = `${String(ent.tier || "").toUpperCase()} · ${ent.quota_remaining}`;
    el.tierPill.title = `Gói ${ent.tier} · còn ${ent.quota_remaining}/${ent.quota_limit} lượt hôm nay`;
    el.tierPill.classList.remove("hidden");
    el.authGate.classList.add("hidden");
    el.btnAuthLogout.classList.remove("hidden");
    el.authStatusLine.textContent = `Gói ${ent.tier.toUpperCase()} · ${ent.quota_used}/${ent.quota_limit} lượt hôm nay · HWID ${authState.hwidShort}`;
    el.authStatusLine.classList.remove("hidden");
    maybeShowOnboardingOrChat();
  } else {
    el.tierPill.classList.add("hidden");
    el.btnAuthLogout.classList.add("hidden");
    el.authStatusLine.classList.add("hidden");
    el.onboardingPanel.classList.add("hidden");
    el.tidyPanel.classList.add("hidden");
    el.classroomPanel.classList.add("hidden");
    el.customizePanel.classList.add("hidden");
    el.assistantBody.classList.add("hidden");
    el.authGate.classList.remove("hidden");
    el.authGateMsg.textContent = authState.lastError || "Nhập mã kích hoạt được cấp để bắt đầu sử dụng.";
  }
}

function showOnboardingStep(step) {
  if (!el.obStep1 || !el.obStep2) return;
  el.obStep1.classList.toggle("hidden", step !== 1);
  el.obStep2.classList.toggle("hidden", step !== 2);
}

function maybeShowOnboardingOrChat() {
  if (!uiConfig.onboardingDone) {
    el.assistantBody.classList.add("hidden");
    el.classroomPanel.classList.add("hidden");
    el.tidyPanel.classList.add("hidden");
    showOnboardingStep(1);
    el.onboardingPanel.classList.remove("hidden");
    return;
  }
  el.onboardingPanel.classList.add("hidden");
  const overlayOpen =
    !el.dropBody.classList.contains("hidden") ||
    !el.tidyPanel.classList.contains("hidden") ||
    !el.customizePanel.classList.contains("hidden");
  if (!overlayOpen) {
    if (uiConfig.classroomMode) {
      el.assistantBody.classList.add("hidden");
      el.classroomPanel.classList.remove("hidden");
    } else {
      el.classroomPanel.classList.add("hidden");
      el.assistantBody.classList.remove("hidden");
    }
  }
}

function renderSessionBar(info) {
  if (info) sessionInfo = info;
  const mins = sessionInfo ? sessionInfo.windowMinutes : (uiConfig.sessionWindowMinutes ?? 60);
  if (PRESET_WINDOWS.has(mins)) {
    el.sessionSelect.value = String(mins);
    el.sessionCustomWrap.classList.add("hidden");
  } else {
    el.sessionSelect.value = "custom";
    el.sessionCustomVal.value = String(mins);
    el.sessionCustomWrap.classList.remove("hidden");
  }
  if (sessionInfo) {
    el.sessionUtcBadge.textContent = sessionInfo.label || "--:-- UTC";
    el.sessionUtcBadge.classList.toggle("active", Boolean(sessionInfo.reusing));
    el.sessionUtcBadge.title = sessionInfo.windowMinutes > 0
      ? `Khung giờ thực UTC: ${sessionInfo.label} (còn ~${sessionInfo.remainingMinutes}p)${sessionInfo.reusing ? " · đang giữ chung 1 phiên" : " · sẵn sàng tạo phiên mới"}`
      : "Mỗi câu hỏi tự tạo 1 phiên mới độc lập";
  }
}

function renderHeader() {
  el.petTitle.textContent = uiConfig.name || "EduAgent";
  if (el.btnWakeToggle) {
    const on = uiConfig.wakeWordEnabled !== false && !uiConfig.classroomMode;
    const vidActive = Boolean(popupVoiceProfile && popupVoiceProfile.enrolled && popupVoiceProfile.enabled);
    el.btnWakeToggle.classList.toggle("active", on);
    el.btnWakeToggle.classList.toggle("vid-locked", on && vidActive);
    const lbl = document.getElementById("wake-pill-label");
    if (lbl) lbl.textContent = vidActive ? "Cú ơi · ID" : "Cú ơi";
    el.btnWakeToggle.title = on
      ? (vidActive
          ? "Đang nghe 'Cú ơi' (Đã khóa đúng giọng chủ nhân · Bấm để tắt · Chuột phải để chỉnh giọng mẫu)"
          : "Đang lắng nghe gọi 'Cú ơi...' (Bấm để tắt · Chuột phải để lấy giọng mẫu chống gọi nhầm)")
      : "Bật gọi bằng lời: nói 'Cú ơi...' để hỏi ngay (Chuột phải để cài giọng mẫu)";
  }
}

function renderPinned() {
  el.pinnedActions.innerHTML = "";
  const list = skyActions.pinned || [];
  el.pinnedActions.classList.toggle("hidden", list.length === 0);
  for (const act of list) {
    const b = document.createElement("button");
    b.className = "chip-btn";
    b.textContent = act.label;
    b.addEventListener("click", () => submitTask(act.prompt, act.role || "orchestrator"));
    el.pinnedActions.appendChild(b);
  }
}

const DEFAULT_PLACEHOLDER = "Nhắn EduAgent, dán ảnh (Ctrl+V) hoặc kéo thả file...";
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

function autoGrowPopupInput(maxPx = 132) {
  const ta = el.promptInput;
  if (!ta) return;
  ta.style.height = "auto";
  const next = Math.min(maxPx, Math.max(22, ta.scrollHeight));
  ta.style.height = next + "px";
  ta.style.overflowY = ta.scrollHeight > maxPx ? "auto" : "hidden";
  updateSendButtonState();
}

function updateSendButtonState() {
  if (!el.btnSend || !el.promptInput) return;
  const hasContent = Boolean(el.promptInput.value.trim()) || attachedFiles.length > 0;
  el.btnSend.disabled = !hasContent && !isSubmitting;
}

function toFileUrl(fullPath) {
  if (!fullPath) return null;
  const norm = String(fullPath).replace(/\\/g, "/");
  return encodeURI(norm.startsWith("/") ? `file://${norm}` : `file:///${norm}`);
}

function pushAttachedEntry(entry) {
  const item = typeof entry === "string"
    ? {
        name: entry.split(/[\\/]/).pop(),
        path: entry,
        previewUrl: IMAGE_EXT_RE.test(entry) ? toFileUrl(entry) : null,
      }
    : entry;
  if (!item || !item.path) return;
  if (!attachedFiles.some((x) => x.path === item.path)) {
    attachedFiles.push(item);
  }
}

function addPopupFiles(fileList) {
  for (const file of fileList || []) {
    const fullPath = api.getPathForFile ? api.getPathForFile(file) : file.path || "";
    if (!fullPath) continue;
    if (!attachedFiles.some((x) => x.path === fullPath)) {
      const isImg = (file.type && file.type.startsWith("image/")) || IMAGE_EXT_RE.test(file.name || fullPath);
      const previewUrl = isImg && file instanceof Blob ? URL.createObjectURL(file) : (isImg ? toFileUrl(fullPath) : null);
      attachedFiles.push({
        name: file.name || fullPath.split(/[\\/]/).pop(),
        path: fullPath,
        previewUrl,
      });
    }
  }
  renderAttached();
}

function renderAttached() {
  el.attachedBar.innerHTML = "";
  el.attachedBar.classList.toggle("hidden", attachedFiles.length === 0);
  attachedFiles.forEach((f, idx) => {
    const item = typeof f === "string"
      ? { name: f.split(/[\\/]/).pop(), path: f, previewUrl: IMAGE_EXT_RE.test(f) ? toFileUrl(f) : null }
      : f;
    if (item.previewUrl) {
      const card = document.createElement("div");
      card.className = "popup-thumb-card";
      card.title = item.name;
      const img = document.createElement("img");
      img.src = item.previewUrl;
      img.alt = item.name;
      const rm = document.createElement("button");
      rm.className = "popup-thumb-rm";
      rm.type = "button";
      rm.title = "Gỡ ảnh";
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        if (item.previewUrl && item.previewUrl.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
        attachedFiles.splice(idx, 1);
        renderAttached();
      });
      card.appendChild(img);
      card.appendChild(rm);
      el.attachedBar.appendChild(card);
    } else {
      const chip = document.createElement("span");
      chip.className = "popup-file-chip";
      chip.title = item.name;
      const lbl = document.createElement("span");
      lbl.textContent = item.name;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.title = "Gỡ file";
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        attachedFiles.splice(idx, 1);
        renderAttached();
      });
      chip.appendChild(lbl);
      chip.appendChild(rm);
      el.attachedBar.appendChild(chip);
    }
  });
  updateSendButtonState();
}

function renderArtifacts(list) {
  el.artifactsBar.innerHTML = "";
  el.artifactsBar.classList.toggle("hidden", !list || list.length === 0);
  for (const a of list || []) {
    const row = document.createElement("div");
    row.className = "artifact-item";
    row.innerHTML = `
      <span class="artifact-name" draggable="true" title="Kéo thả sang Zalo">${a.name}</span>
      <button class="chip-btn primary btn-open">Mở</button>
      <button class="chip-btn btn-dir">Thư mục</button>
    `;
    row.querySelector(".artifact-name").addEventListener("dragstart", (e) => {
      e.preventDefault();
      api.startFileDrag(a.path);
    });
    row.querySelector(".btn-open").addEventListener("click", () => api.openPath(a.path));
    row.querySelector(".btn-dir").addEventListener("click", () => api.showInFolder(a.path));
    el.artifactsBar.appendChild(row);
  }
}

function appendUserMsg(text, fileNames = []) {
  const div = document.createElement("div");
  div.className = "msg user";
  const body = document.createElement("div");
  body.textContent = text;
  div.appendChild(body);
  if (fileNames && fileNames.length) {
    const wrap = document.createElement("div");
    wrap.className = "msg-user-files";
    for (const name of fileNames) {
      const chip = document.createElement("span");
      chip.className = "file-chip";
      chip.textContent = String(name).split(/[\\/]/).pop();
      wrap.appendChild(chip);
    }
    div.appendChild(wrap);
  }
  el.chatFeed.appendChild(div);
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
}

function appendAssistantMsg(text) {
  const div = document.createElement("div");
  div.className = "msg assistant";
  div.innerHTML = window.formatCleanHtml ? window.formatCleanHtml(text) : text;
  el.chatFeed.appendChild(div);
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
  return div;
}

function appendAssistantPlaceholder() {
  const div = document.createElement("div");
  div.className = "msg assistant is-loading";
  if (liveStreamCtrl) { liveStreamCtrl.destroy(); liveStreamCtrl = null; }
  if (liveLoaderCtrl) { liveLoaderCtrl.stop(); liveLoaderCtrl = null; }
  if (window.EduStream) {
    liveStreamCtrl = window.EduStream.create({
      container: div,
      scrollContainer: el.chatFeed,
      loaderOpts: {
        label: "Đang suy nghĩ",
        sub: "Đang kết nối trợ lý",
      },
    });
  } else if (window.EduLoader) {
    liveLoaderCtrl = window.EduLoader.mount(div, {
      label: "Đang suy nghĩ",
      sub: "Đang kết nối trợ lý",
    });
  } else {
    div.textContent = "Đang suy nghĩ...";
  }
  el.chatFeed.appendChild(div);
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
  return div;
}

function mountPopupClarifyCard(spec, role = "orchestrator") {
  if (!window.EduClarify || !spec) return;
  const card = window.EduClarify.createCard({
    spec,
    compact: true,
    api,
    onSubmit: (compiled) => {
      void executeTask({
        prompt: compiled.enrichedPrompt,
        files: compiled.files,
        role,
        skipUserBubble: true,
      });
    },
    onScrollRequest: () => {
      el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
    },
  });
  el.chatFeed.appendChild(card);
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
}

async function executeTask({ prompt, files = [], fileNames = [], role = "orchestrator", skipUserBubble = false }) {
  if (isSubmitting) return;
  isSubmitting = true;
  el.dropBody.classList.add("hidden");
  el.assistantBody.classList.remove("hidden");
  if (!skipUserBubble) {
    appendUserMsg(prompt, fileNames.length ? fileNames : files);
  }

  liveRawBuffer = "";
  liveAssistantEl = appendAssistantPlaceholder();
  el.btnSend.classList.add("hidden");
  el.btnAbort.classList.remove("hidden");
  el.artifactsBar.classList.add("hidden");
  el.touchReceipt.classList.add("hidden");

  let res;
  try {
    res = await api.runPrompt({
      prompt,
      files,
      role,
      modelOverride: el.modelSelect.value || null,
    });
  } finally {
    isSubmitting = false;
    el.btnAbort.classList.add("hidden");
    el.btnSend.classList.remove("hidden");
    updateSendButtonState();
  }

  if (liveLoaderCtrl) { liveLoaderCtrl.stop(); liveLoaderCtrl = null; }
  const targetBubble = liveAssistantEl;
  const activeStream = liveStreamCtrl;
  liveAssistantEl = null;
  liveStreamCtrl = null;

  if (targetBubble) {
    if (res && res.clarifySpec && !res.text) {
      if (activeStream) activeStream.destroy();
      targetBubble.remove();
    } else {
      const finalText = (res && res.text) || liveRawBuffer || "Đã hoàn tất.";
      if (activeStream) {
        await activeStream.finish(finalText);
      } else {
        targetBubble.classList.remove("is-loading");
        targetBubble.removeAttribute("title");
        targetBubble.innerHTML = window.formatCleanHtml(finalText);
      }
    }
  }
  if (res && res.clarifySpec) {
    mountPopupClarifyCard(res.clarifySpec, role);
  }
  if (res && res.artifacts && res.artifacts.length > 0) {
    renderArtifacts(res.artifacts);
  }
  if (res && res.touchLog && (res.touchLog.readOriginals?.length || res.touchLog.createdFiles?.length)) {
    const parts = [];
    if (res.touchLog.readOriginals?.length) {
      parts.push(`Đã xem (giữ nguyên gốc): ${res.touchLog.readOriginals.join(", ")}`);
    }
    if (res.touchLog.createdFiles?.length) {
      parts.push(`Tạo mới tại Tủ Thành Phẩm: ${res.touchLog.createdFiles.length} file`);
    }
    el.touchReceipt.textContent = parts.join(" · ");
    el.touchReceipt.classList.remove("hidden");
  }
  el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
}

async function submitTask(text, role = "orchestrator", opts = {}) {
  if (isSubmitting) return;
  if (popupVoice && popupVoice.recording) {
    await popupVoice.cancel();
  }
  const raw = (text !== undefined ? String(text) : el.promptInput.value).trim();
  if (!raw && attachedFiles.length === 0) return;

  // Instant local fast-path for Bye-Bye, Greeting & Quick Local Actions in Popup (zero LLM latency!)
  if (attachedFiles.length === 0 && window.parseNaturalCall) {
    const parsed = window.parseNaturalCall(raw, uiConfig.name || "");
    if (parsed.farewell) {
      el.promptInput.value = "";
      autoGrowPopupInput();
      if (window.playWakeChime) window.playWakeChime("dismiss");
      if (api.quickAction) api.quickAction({ type: "bye" });
      else api.closePopup();
      return;
    }
    const localAct = parsed.action || (window.parseQuickAction ? window.parseQuickAction(raw) : null);
    if (localAct && api.quickAction) {
      el.promptInput.value = "";
      autoGrowPopupInput();
      api.quickAction(localAct);
      return;
    }
    if (parsed.greet) {
      el.promptInput.value = "";
      autoGrowPopupInput();
      el.dropBody.classList.add("hidden");
      el.assistantBody.classList.remove("hidden");
      appendUserMsg(raw, []);
      const h = new Date().getHours();
      const greetReply = h < 11
        ? "Chào buổi sáng! Cần Cú soạn bài, xem màn hình hay làm gì cứ nhắn hoặc nói nhé."
        : h < 14
        ? "Chào buổi trưa! Cú nghe đây, cần hỗ trợ gì cứ nhắn nhé."
        : h < 18
        ? "Chào buổi chiều! Cần Cú giúp gì cứ nhắn hoặc gọi 'Cú ơi' nhé."
        : "Chào buổi tối! Cú sẵn sàng rồi, cần gì cứ nhắn nhé.";
      appendAssistantMsg(greetReply);
      return;
    }
  }

  const prompt = raw || "Hãy xem và hỗ trợ xử lý file đính kèm giúp cô.";

  el.dropBody.classList.add("hidden");
  el.assistantBody.classList.remove("hidden");
  el.promptInput.value = "";
  autoGrowPopupInput();

  const filesToSend = attachedFiles.map((f) => (typeof f === "string" ? f : f.path));
  const fileNames = attachedFiles.map((f) => (typeof f === "string" ? f.split(/[\\/]/).pop() : f.name));
  attachedFiles.forEach((f) => {
    if (f && f.previewUrl && f.previewUrl.startsWith("blob:")) URL.revokeObjectURL(f.previewUrl);
  });
  attachedFiles = [];
  renderAttached();

  if (!opts.skipClarify && window.EduClarify && api.analyzeClarify) {
    try {
      const check = await api.analyzeClarify({ prompt, files: filesToSend });
      if (check && check.needsClarify && check.spec) {
        appendUserMsg(prompt, fileNames);
        mountPopupClarifyCard(check.spec, role);
        return;
      }
    } catch {}
  }

  await executeTask({ prompt, files: filesToSend, fileNames, role, skipUserBubble: false });
}

// ===== Drop Preset Menu inside Popup =====
function showDropPresets({ path: fullPath, name: fileName }) {
  el.petTitle.textContent = fileName;
  el.assistantBody.classList.add("hidden");
  el.classroomPanel.classList.add("hidden");
  el.customizePanel.classList.add("hidden");
  el.dropBody.classList.remove("hidden");
  el.dropBody.innerHTML = "";

  const ext = (fileName.split(".").pop() || "").toLowerCase();
  const presets = skyActions.dropPresets || {};
  let group = presets.default || [];
  if (["jpg", "jpeg", "png", "webp", "pdf"].includes(ext)) group = presets.image_pdf || group;
  else if (["xlsx", "xls", "csv"].includes(ext)) group = presets.excel || group;
  else if (["docx", "doc"].includes(ext)) group = presets.word || group;

  for (const item of group) {
    const b = document.createElement("button");
    b.className = "drop-action-btn";
    b.textContent = item.label;
    b.addEventListener("click", () => {
      renderHeader();
      attachedFiles = [];
      pushAttachedEntry(fullPath);
      renderAttached();
      api.togglePopup("drawer");
      submitTask(item.prompt, item.role || "orchestrator", { skipClarify: true });
    });
    el.dropBody.appendChild(b);
  }

  const attachBtn = document.createElement("button");
  attachBtn.className = "drop-action-btn";
  attachBtn.textContent = "Đính kèm vào khung chat";
  attachBtn.addEventListener("click", () => {
    renderHeader();
    pushAttachedEntry(fullPath);
    renderAttached();
    el.dropBody.classList.add("hidden");
    el.assistantBody.classList.remove("hidden");
    api.togglePopup("drawer");
    setTimeout(() => el.promptInput.focus(), 40);
  });
  el.dropBody.appendChild(attachBtn);
}

// ===== Voice inside Popup Mic Button =====
let popupVoiceBaseText = "";
const popupVoice = new window.VoiceCapture({
  livePreview: true,
  previewIntervalMs: 360,
  onPartial: (partialText) => {
    const combined = popupVoiceBaseText ? `${popupVoiceBaseText} ${partialText}` : partialText;
    el.promptInput.value = combined;
    autoGrowPopupInput();
  },
  onResult: async (finalText) => {
    const combined = popupVoiceBaseText ? `${popupVoiceBaseText} ${finalText}` : finalText;
    popupVoiceBaseText = "";
    el.promptInput.value = combined;
    autoGrowPopupInput();
    if (combined.trim()) {
      await submitTask(combined.trim());
    }
  },
  onStateChange: (st) => {
    isRecording = st === "recording";
    el.btnMic.classList.toggle("recording", st === "recording");
    if (st === "recording") {
      popupVoiceBaseText = el.promptInput.value.trim();
      el.promptInput.placeholder = "Đang nghe... chữ sẽ hiện trực tiếp ở đây (bấm lại để gửi)";
    } else if (st === "transcribing") {
      el.promptInput.placeholder = "Đang hoàn tất câu nói...";
    } else {
      el.promptInput.placeholder = DEFAULT_PLACEHOLDER;
    }
  },
  onError: () => {
    popupVoiceBaseText = "";
    el.promptInput.placeholder = "Không mở được micro";
  },
});

async function togglePopupMic() {
  await popupVoice.toggle();
}

// ===== Event Bindings =====
el.btnSend.addEventListener("click", () => submitTask());
el.btnAbort.addEventListener("click", () => api.abortPrompt());
el.btnMic.addEventListener("click", () => togglePopupMic());
if (api.onToggleVoice) api.onToggleVoice(() => togglePopupMic());

if (el.btnAttach && el.popupFilePicker) {
  el.btnAttach.addEventListener("click", () => el.popupFilePicker.click());
  el.popupFilePicker.addEventListener("change", (e) => {
    addPopupFiles(e.target.files);
    e.target.value = "";
    el.promptInput.focus();
  });
}

el.promptInput.addEventListener("input", () => autoGrowPopupInput());
el.promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitTask();
  }
});
el.promptInput.addEventListener("paste", (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const item of items) {
    if (item.type && item.type.startsWith("image/")) {
      const blob = item.getAsFile();
      if (!blob) continue;
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = async () => {
        const res = await api.saveClipboardImage({ dataUrl: reader.result });
        if (res && res.ok) {
          pushAttachedEntry({ name: res.name, path: res.path, previewUrl: reader.result });
          renderAttached();
        }
      };
      reader.readAsDataURL(blob);
    }
  }
});

// Direct drag & drop files onto popup chat body
if (el.assistantBody && el.popupComposer) {
  let popupDragDepth = 0;
  el.assistantBody.addEventListener("dragenter", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      popupDragDepth++;
      el.popupComposer.classList.add("drag-over");
    }
  });
  el.assistantBody.addEventListener("dragleave", () => {
    popupDragDepth = Math.max(0, popupDragDepth - 1);
    if (popupDragDepth === 0) el.popupComposer.classList.remove("drag-over");
  });
  el.assistantBody.addEventListener("dragover", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
    }
  });
  el.assistantBody.addEventListener("drop", (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      e.preventDefault();
      popupDragDepth = 0;
      el.popupComposer.classList.remove("drag-over");
      addPopupFiles(e.dataTransfer.files);
      el.promptInput.focus();
    }
  });
}

autoGrowPopupInput();

if (el.btnWakeToggle) {
  el.btnWakeToggle.addEventListener("click", async () => {
    const nextEnabled = uiConfig.wakeWordEnabled === false;
    uiConfig = await api.saveUiConfig({ wakeWordEnabled: nextEnabled });
    renderHeader();
  });
  el.btnWakeToggle.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (el.customizePanel.classList.contains("hidden")) {
      btnCustomize.click();
    }
    const mount = document.getElementById("popup-voice-id-mount");
    if (mount) {
      setTimeout(() => mount.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
    }
  });
}

document.getElementById("btn-screen-qa").addEventListener("click", () => {
  api.closePopup();
  api.triggerScreenQA();
});
document.getElementById("btn-open-opencode").addEventListener("click", () => api.openInOpenCode());
const btnOpenTutor = document.getElementById("btn-open-tutor");
if (btnOpenTutor) btnOpenTutor.addEventListener("click", () => api.openTutorWorkspace());
document.getElementById("btn-close").addEventListener("click", () => api.closePopup());
document.getElementById("btn-new-session").addEventListener("click", () => {
  if (liveStreamCtrl) { liveStreamCtrl.destroy(); liveStreamCtrl = null; }
  api.resetSession();
  el.chatFeed.innerHTML = "";
  el.artifactsBar.classList.add("hidden");
});

el.btnClassroom.addEventListener("click", async () => {
  const next = !uiConfig.classroomMode;
  uiConfig = await api.saveUiConfig({ classroomMode: next });
  el.btnClassroom.classList.toggle("active", next);
  const btnCust = document.getElementById("btn-customize");
  if (btnCust) btnCust.classList.remove("active");
  el.customizePanel.classList.add("hidden");
  el.tidyPanel.classList.add("hidden");
  el.classroomPanel.classList.toggle("hidden", !next);
  el.assistantBody.classList.toggle("hidden", next);
});

// ===== Interactive Pet Studio Controller =====
const btnCustomize = document.getElementById("btn-customize");
const studioEls = {
  preview: document.getElementById("studio-pet-preview"),
  caption: document.getElementById("studio-look-caption"),
  colorLabel: document.getElementById("studio-color-label"),
  presets: document.getElementById("studio-presets"),
  skins: document.getElementById("studio-skins"),
  swatches: document.getElementById("studio-swatches"),
  customColorWrap: document.querySelector(".swatch-custom"),
  colorInput: document.getElementById("cfg-color"),
  nameInput: document.getElementById("cfg-name"),
  btnRandom: document.getElementById("btn-pet-random"),
  wardrobeGrid: document.getElementById("studio-wardrobe-grid"),
  wtabBtns: Array.from(document.querySelectorAll(".wtab-btn[data-wtab]")),
};

let studioDraft = window.normalizePetConfig ? window.normalizePetConfig(uiConfig) : { ...uiConfig };
let activeWardrobeTab = "headwear";
let studioEmoteState = "idle";
let studioEmoteTimer = null;
let colorSaveTimer = null;
const EMOTE_CYCLE = ["ready", "listening", "thinking", "idle"];
let emoteCycleIdx = 0;

function closePetStudio() {
  if (popupVoiceIdWidget) void popupVoiceIdWidget.cancelActive();
  el.customizePanel.classList.add("hidden");
  if (btnCustomize) btnCustomize.classList.remove("active");
  if (el.authGate.classList.contains("hidden") && el.onboardingPanel.classList.contains("hidden") && el.tidyPanel.classList.contains("hidden")) {
    const inClass = Boolean(uiConfig.classroomMode);
    el.classroomPanel.classList.toggle("hidden", !inClass);
    el.assistantBody.classList.toggle("hidden", inClass);
  }
}

function pulseStudioPedestal(tempState = "ready", holdMs = 850) {
  if (!studioEls.preview) return;
  studioEls.preview.classList.remove("pop-bounce");
  void studioEls.preview.offsetWidth;
  studioEls.preview.classList.add("pop-bounce");
  if (tempState) {
    studioEmoteState = tempState;
    renderStudioHeroOnly();
    if (studioEmoteTimer) clearTimeout(studioEmoteTimer);
    studioEmoteTimer = setTimeout(() => {
      studioEmoteState = "idle";
      if (!el.customizePanel.classList.contains("hidden")) renderStudioHeroOnly();
    }, holdMs);
  }
}

function describeCurrentLook(norm) {
  const cat = window.PET_CATALOG;
  if (!cat) return norm.skin || "Cú Mèo";
  const skinObj = cat.skins.find((s) => s.id === norm.skin) || cat.skins[0];
  const bits = [skinObj ? skinObj.label : "Cú Mèo"];
  const hw = cat.headwear.find((x) => x.id === norm.headwear);
  const ew = cat.eyewear.find((x) => x.id === norm.eyewear);
  const nw = cat.neckwear.find((x) => x.id === norm.neckwear);
  if (hw && hw.id !== "none") bits.push(hw.label);
  if (ew && ew.id !== "none") bits.push(ew.label);
  if (nw && nw.id !== "none") bits.push(nw.label);
  return bits.join(" · ");
}

function renderStudioHeroOnly() {
  if (!studioEls.preview || !window.renderPetSvg) return;
  const norm = window.normalizePetConfig ? window.normalizePetConfig(studioDraft) : studioDraft;
  studioEls.preview.innerHTML = window.renderPetSvg(norm, studioEmoteState, { size: 58, static: false });
  if (studioEls.caption) studioEls.caption.textContent = describeCurrentLook(norm);
}

function renderPetStudio() {
  const cat = window.PET_CATALOG;
  if (!cat || !window.normalizePetConfig) return;
  studioDraft = window.normalizePetConfig({ ...uiConfig, ...studioDraft });

  renderStudioHeroOnly();

  // Color label + custom picker
  const matchedSwatch = cat.colors.find((c) => c.id.toLowerCase() === String(studioDraft.color || "").toLowerCase());
  if (studioEls.colorLabel) {
    studioEls.colorLabel.textContent = matchedSwatch ? matchedSwatch.label : String(studioDraft.color || "").toUpperCase();
  }
  if (studioEls.colorInput) studioEls.colorInput.value = studioDraft.color || "#d64631";
  if (studioEls.customColorWrap) studioEls.customColorWrap.classList.toggle("active", !matchedSwatch);

  // 1. Designer Presets Strip
  if (studioEls.presets) {
    studioEls.presets.innerHTML = "";
    cat.presets.forEach((p) => {
      const cfg = p.patch;
      const isMatch =
        studioDraft.skin === cfg.skin &&
        String(studioDraft.color).toLowerCase() === String(cfg.color).toLowerCase() &&
        studioDraft.headwear === cfg.headwear &&
        studioDraft.eyewear === cfg.eyewear &&
        studioDraft.neckwear === cfg.neckwear;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `preset-pill${isMatch ? " active" : ""}`;
      btn.title = p.desc || p.label;
      btn.innerHTML = `<span class="preset-dot" style="background:${cfg.color}"></span><span>${p.label}</span>`;
      btn.addEventListener("click", () => applyStudioPatch({ ...cfg }, true));
      studioEls.presets.appendChild(btn);
    });
  }

  // 2. Character Mascot Cards (5 skins)
  if (studioEls.skins) {
    studioEls.skins.innerHTML = "";
    cat.skins.forEach((sk) => {
      const active = studioDraft.skin === sk.id;
      const card = document.createElement("button");
      card.type = "button";
      card.className = `skin-card${active ? " active" : ""}`;
      const miniCfg = {
        skin: sk.id,
        color: active ? studioDraft.color : (cat.colors[0]?.id || "#d64631"),
        headwear: active ? studioDraft.headwear : "none",
        eyewear: active ? studioDraft.eyewear : "none",
        neckwear: active ? studioDraft.neckwear : "none",
      };
      // Give non-active mascot cards their signature accent tint so the shelf looks alive & colorful
      const signatureColors = { owl: "#d64631", cat: "#ec4899", shiba: "#ea580c", bunny: "#8b5cf6", sprout: "#16a34a" };
      if (!active && signatureColors[sk.id]) miniCfg.color = signatureColors[sk.id];
      card.innerHTML = `
        <span class="skin-card-art">${window.renderPetSvg(miniCfg, "idle", { size: 32, static: true })}</span>
        <span class="skin-card-name">${sk.short || sk.label}</span>
      `;
      card.title = sk.label;
      card.addEventListener("click", () => applyStudioPatch({ skin: sk.id }, true));
      studioEls.skins.appendChild(card);
    });
  }

  // 3. Curated Color Swatches
  if (studioEls.swatches) {
    studioEls.swatches.innerHTML = "";
    cat.colors.forEach((sw) => {
      const active = String(studioDraft.color).toLowerCase() === sw.id.toLowerCase();
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = `swatch-dot${active ? " active" : ""}`;
      dot.style.backgroundColor = sw.id;
      dot.title = sw.label;
      dot.setAttribute("aria-label", sw.label);
      dot.addEventListener("click", () => applyStudioPatch({ color: sw.id }, true));
      studioEls.swatches.appendChild(dot);
    });
  }

  // 4. Wardrobe Tabs & Item Cards
  studioEls.wtabBtns.forEach((tb) => {
    const slot = tb.dataset.wtab;
    tb.classList.toggle("active", slot === activeWardrobeTab);
    const dot = tb.querySelector(".wtab-dot");
    if (dot) dot.classList.toggle("hidden", !studioDraft[slot] || studioDraft[slot] === "none");
  });

  if (studioEls.wardrobeGrid) {
    studioEls.wardrobeGrid.innerHTML = "";
    const items = cat[activeWardrobeTab] || [];
    items.forEach((it) => {
      const active = studioDraft[activeWardrobeTab] === it.id;
      const card = document.createElement("button");
      card.type = "button";
      card.className = `wardrobe-card${active ? " active" : ""}`;
      const ico = window.renderWardrobeIconSvg ? window.renderWardrobeIconSvg(it.id) : "";
      card.innerHTML = `<span class="wardrobe-card-ico">${ico}</span><span class="wardrobe-card-lbl">${it.label}</span>`;
      card.title = it.label;
      card.addEventListener("click", () => {
        // Clicking an already-equipped accessory (other than 'none') toggles it off for effortless UX
        const nextVal = active && it.id !== "none" ? "none" : it.id;
        applyStudioPatch({ [activeWardrobeTab]: nextVal }, true);
      });
      studioEls.wardrobeGrid.appendChild(card);
    });
  }
}

async function applyStudioPatch(partial, animate = true) {
  const nextNorm = window.normalizePetConfig
    ? window.normalizePetConfig({ ...uiConfig, ...studioDraft, ...partial })
    : { ...studioDraft, ...partial };
  studioDraft = nextNorm;
  renderPetStudio();
  if (animate) pulseStudioPedestal("ready", 800);
  const patchToSave = {
    skin: nextNorm.skin,
    color: nextNorm.color,
    headwear: nextNorm.headwear,
    eyewear: nextNorm.eyewear,
    neckwear: nextNorm.neckwear,
    hat: nextNorm.hat,
    glasses: nextNorm.glasses,
  };
  if (studioEls.nameInput && studioEls.nameInput.value.trim()) {
    patchToSave.name = studioEls.nameInput.value.trim();
  }
  uiConfig = await api.saveUiConfig(patchToSave);
  renderHeader();
}

function rollStudioRandomLook() {
  const cat = window.PET_CATALOG;
  if (!cat) return;
  const sigOf = (c) => `${c.skin}|${String(c.color).toLowerCase()}|${c.headwear}|${c.eyewear}|${c.neckwear}`;
  const curSig = sigOf(studioDraft);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  let candidate = null;
  for (let i = 0; i < 12; i++) {
    if (Math.random() < 0.45 && cat.presets.length) {
      candidate = { ...pick(cat.presets).patch };
    } else {
      const hwPool = cat.headwear.filter((x) => x.id !== "none");
      const nwPool = cat.neckwear.filter((x) => x.id !== "none");
      candidate = {
        skin: pick(cat.skins).id,
        color: pick(cat.colors).id,
        headwear: Math.random() < 0.8 ? pick(hwPool).id : "none",
        eyewear: pick(cat.eyewear).id,
        neckwear: Math.random() < 0.65 ? pick(nwPool).id : "none",
      };
    }
    if (sigOf(candidate) !== curSig) break;
  }
  if (studioEls.btnRandom) {
    studioEls.btnRandom.classList.remove("spin");
    void studioEls.btnRandom.offsetWidth;
    studioEls.btnRandom.classList.add("spin");
  }
  void applyStudioPatch(candidate, true);
}

if (studioEls.wtabBtns.length) {
  studioEls.wtabBtns.forEach((tb) => {
    tb.addEventListener("click", () => {
      activeWardrobeTab = tb.dataset.wtab || "headwear";
      renderPetStudio();
    });
  });
}

if (studioEls.preview) {
  studioEls.preview.addEventListener("click", () => {
    emoteCycleIdx = (emoteCycleIdx + 1) % EMOTE_CYCLE.length;
    pulseStudioPedestal(EMOTE_CYCLE[emoteCycleIdx], 1200);
  });
}

if (studioEls.btnRandom) {
  studioEls.btnRandom.addEventListener("click", rollStudioRandomLook);
}

if (studioEls.colorInput) {
  studioEls.colorInput.addEventListener("input", () => {
    const hex = studioEls.colorInput.value;
    studioDraft = window.normalizePetConfig
      ? window.normalizePetConfig({ ...uiConfig, ...studioDraft, color: hex })
      : { ...studioDraft, color: hex };
    renderPetStudio();
    if (colorSaveTimer) clearTimeout(colorSaveTimer);
    colorSaveTimer = setTimeout(() => {
      void applyStudioPatch({ color: hex }, false);
    }, 90);
  });
}

if (studioEls.nameInput) {
  studioEls.nameInput.addEventListener("change", async () => {
    const cleanName = studioEls.nameInput.value.trim() || "EduAgent";
    uiConfig = await api.saveUiConfig({ name: cleanName });
    renderHeader();
  });
  studioEls.nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      studioEls.nameInput.blur();
    }
  });
}

if (el.modelSelect) {
  el.modelSelect.addEventListener("change", async () => {
    uiConfig = await api.saveUiConfig({ defaultModel: el.modelSelect.value || "" });
  });
}

btnCustomize.addEventListener("click", () => {
  const willOpen = el.customizePanel.classList.contains("hidden");
  if (!willOpen) {
    closePetStudio();
    return;
  }
  el.dropBody.classList.add("hidden");
  el.tidyPanel.classList.add("hidden");
  el.classroomPanel.classList.add("hidden");
  el.assistantBody.classList.add("hidden");
  el.customizePanel.classList.remove("hidden");
  btnCustomize.classList.add("active");

  studioDraft = window.normalizePetConfig ? window.normalizePetConfig(uiConfig) : { ...uiConfig };
  if (studioEls.nameInput) studioEls.nameInput.value = uiConfig.name || "EduAgent";
  if (el.modelSelect) el.modelSelect.value = uiConfig.defaultModel || "";
  renderPetStudio();
  const vidMount = document.getElementById("popup-voice-id-mount");
  if (vidMount && window.VoiceIdWidget) {
    if (!popupVoiceIdWidget) {
      popupVoiceIdWidget = new window.VoiceIdWidget({ container: vidMount, api, compact: true });
    }
    void popupVoiceIdWidget.init(popupVoiceProfile);
  }
  pulseStudioPedestal("ready", 700);
});

document.getElementById("btn-save-custom").addEventListener("click", async () => {
  const norm = window.normalizePetConfig ? window.normalizePetConfig(studioDraft) : studioDraft;
  uiConfig = await api.saveUiConfig({
    name: (studioEls.nameInput && studioEls.nameInput.value.trim()) || "EduAgent",
    defaultModel: el.modelSelect ? (el.modelSelect.value || "") : "",
    skin: norm.skin,
    color: norm.color,
    headwear: norm.headwear,
    eyewear: norm.eyewear,
    neckwear: norm.neckwear,
    hat: norm.hat,
    glasses: norm.glasses,
  });
  renderHeader();
  closePetStudio();
});

function setAuthMode(mode) {
  authInputMode = mode;
  el.btnModeKey.classList.toggle("primary", mode === "key");
  el.btnModeAcc.classList.toggle("primary", mode === "acc");
  el.authKeyFields.classList.toggle("hidden", mode !== "key");
  el.authAccFields.classList.toggle("hidden", mode !== "acc");
}
el.btnModeKey.addEventListener("click", () => setAuthMode("key"));
el.btnModeAcc.addEventListener("click", () => setAuthMode("acc"));

document.getElementById("btn-auth-submit").addEventListener("click", async () => {
  let payload;
  if (authInputMode === "key") {
    const key = el.authKeyInput.value.trim();
    if (!key) return;
    payload = { licenseKey: key };
  } else {
    const loginId = el.authLoginInput.value.trim();
    const password = el.authPassInput.value;
    if (!loginId || !password) return;
    payload = { loginId, password };
  }
  el.authGateMsg.textContent = "Đang xác thực...";
  const res = await api.authActivate(payload);
  if (res && res.ok) {
    el.authKeyInput.value = "";
    el.authPassInput.value = "";
    renderAuthState(res.state);
  } else {
    el.authGateMsg.textContent = (res && res.error) || "Xác thực thất bại";
  }
});

[el.authKeyInput, el.authLoginInput, el.authPassInput].forEach((inp) => {
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.getElementById("btn-auth-submit").click();
  });
});

el.btnAuthLogout.addEventListener("click", async () => {
  const st = await api.authLogout();
  el.customizePanel.classList.add("hidden");
  renderAuthState(st);
});

// ===== 3-Drawer Onboarding & 1-Click Safe Desk Organizer =====
document.querySelectorAll("[data-open]").forEach((btn) => {
  btn.addEventListener("click", () => api.stewardOpenDrawer(btn.dataset.open));
});

document.getElementById("btn-open-guide").addEventListener("click", () => {
  el.customizePanel.classList.add("hidden");
  if (btnCustomize) btnCustomize.classList.remove("active");
  el.tidyPanel.classList.add("hidden");
  el.classroomPanel.classList.add("hidden");
  el.assistantBody.classList.add("hidden");
  showOnboardingStep(2);
  el.onboardingPanel.classList.remove("hidden");
});

const btnStartTour = document.getElementById("btn-start-tour");
if (btnStartTour) {
  btnStartTour.addEventListener("click", () => {
    el.customizePanel.classList.add("hidden");
    if (btnCustomize) btnCustomize.classList.remove("active");
    if (window.EduTour) window.EduTour.start(0);
  });
}

document.getElementById("btn-ob-next").addEventListener("click", () => showOnboardingStep(2));
document.getElementById("btn-ob-skip").addEventListener("click", () => showOnboardingStep(2));
document.getElementById("btn-ob-back").addEventListener("click", () => showOnboardingStep(1));

document.getElementById("btn-ob-done").addEventListener("click", async () => {
  const profile = {
    teacherName: el.obName ? el.obName.value.trim() : "",
    homeroomClass: el.obClass ? el.obClass.value.trim() : "",
    studentCount: el.obCount ? el.obCount.value.trim() : "",
    curriculum: el.obCurriculum ? el.obCurriculum.value : "",
    subjects: el.obSubjects ? el.obSubjects.value.trim() : "",
  };
  const res = await api.stewardSetupComplete({ profile });
  if (res && res.uiConfig) uiConfig = { ...uiConfig, ...res.uiConfig };
  el.onboardingPanel.classList.add("hidden");
  el.assistantBody.classList.remove("hidden");

  if (el.chatFeed && el.chatFeed.children.length === 0) {
    const greetingName = profile.teacherName || "thầy/cô";
    const infoBits = [
      profile.homeroomClass ? `lớp **${profile.homeroomClass}**` : "",
      profile.curriculum ? `bộ sách **${profile.curriculum}**` : "",
    ].filter(Boolean);
    const introMsg = infoBits.length
      ? `Chào ${greetingName}! Em là **${uiConfig.name || "EduAgent"}**. Em đã lưu hồ sơ ${infoBits.join(" · ")}. Hôm nay ${greetingName} muốn em soạn giáo án, phiếu bài tập hay nhận xét Thông tư 27 trước ạ?`
      : `Chào ${greetingName}! Em là **${uiConfig.name || "EduAgent"}** — trợ lý AI dành cho giáo viên.\n\n- Soạn giáo án chuẩn CV 2345 & phiếu bài tập có dòng kẻ\n- Viết nhận xét Thông tư 27, quản lý lớp học & đọc ảnh đề/PDF\n\n${greetingName} cứ nhắn lớp đang dạy hoặc yêu cầu đầu tiên bên dưới nhé!`;
    appendAssistantMsg(introMsg);
  }
  setTimeout(() => {
    if (!uiConfig.tourDone && window.EduTour) {
      window.EduTour.start(0);
    } else {
      el.promptInput.focus();
    }
  }, 220);
});

async function openDeskTidy() {
  const willOpen = el.tidyPanel.classList.contains("hidden");
  if (!willOpen) {
    el.tidyPanel.classList.add("hidden");
    if (!uiConfig.classroomMode && el.onboardingPanel.classList.contains("hidden")) {
      el.assistantBody.classList.remove("hidden");
    }
    return;
  }
  el.customizePanel.classList.add("hidden");
  if (btnCustomize) btnCustomize.classList.remove("active");
  el.classroomPanel.classList.add("hidden");
  el.onboardingPanel.classList.add("hidden");
  el.assistantBody.classList.add("hidden");
  el.tidyPanel.classList.remove("hidden");
  await scanDeskNow();
}

async function scanDeskNow() {
  el.tidyStatus.textContent = "Đang quét nhanh file học liệu ngoài Desktop & Tải xuống...";
  el.tidyList.innerHTML = "";
  el.btnTidyApply.classList.add("hidden");
  scannedDeskItems = await api.stewardScanDesk();
  if (!scannedDeskItems || scannedDeskItems.length === 0) {
    el.tidyStatus.textContent = "Màn hình chính & Tải xuống đã gọn gàng, không có file học liệu nằm lẻ.";
    return;
  }
  el.tidyStatus.textContent = `Tìm thấy ${scannedDeskItems.length} file học liệu (chỉ tạo bản sao vào Tủ, giữ nguyên file gốc):`;
  const catNames = {
    Giao_An: "Giáo án",
    Phieu_De_Thi: "Phiếu & Đề",
    So_Diem_Nhan_Xet: "Sổ điểm",
    Bai_Giang_Slide: "Bài giảng",
    Tai_Lieu_Hoc_Tap: "Học liệu",
  };
  scannedDeskItems.forEach((it, idx) => {
    const row = document.createElement("label");
    row.className = "tidy-item";
    row.innerHTML = `
      <input type="checkbox" data-idx="${idx}" checked />
      <span class="tidy-name" title="${it.name}">${it.name}</span>
      <span class="tidy-tag">${catNames[it.category] || "Học liệu"}</span>
    `;
    el.tidyList.appendChild(row);
  });
  el.btnTidyApply.classList.remove("hidden");
}

document.getElementById("btn-desk-tidy").addEventListener("click", openDeskTidy);
document.getElementById("btn-tidy-scan").addEventListener("click", scanDeskNow);
document.getElementById("btn-tidy-close").addEventListener("click", () => {
  el.tidyPanel.classList.add("hidden");
  if (!uiConfig.classroomMode && el.onboardingPanel.classList.contains("hidden")) {
    el.assistantBody.classList.remove("hidden");
  }
});
el.btnTidyApply.addEventListener("click", async () => {
  const chosen = [];
  el.tidyList.querySelectorAll("input[type=checkbox]:checked").forEach((cb) => {
    const item = scannedDeskItems[Number(cb.dataset.idx)];
    if (item) chosen.push(item);
  });
  if (!chosen.length) return;
  const res = await api.stewardOrganizeDesk(chosen);
  if (res && res.ok) {
    el.tidyStatus.textContent = `Đã gom gọn ${res.count} file vào Ngăn 3 (Thành phẩm). File gốc vẫn được giữ nguyên.`;
    el.btnTidyApply.classList.add("hidden");
    api.stewardOpenDrawer("deliverables");
  }
});

document.getElementById("btn-quit-app").addEventListener("click", () => api.quitApp());

if (el.btnPopupUpdate) {
  el.btnPopupUpdate.addEventListener("click", async () => {
    el.btnPopupUpdate.disabled = true;
    el.btnPopupUpdate.textContent = "Đang cập nhật...";
    await api.applyUpdate();
  });
}

if (el.btnCheckUpdate) {
  el.btnCheckUpdate.addEventListener("click", async () => {
    el.btnCheckUpdate.disabled = true;
    if (el.updateStatusLine) el.updateStatusLine.textContent = "Đang kiểm tra cập nhật...";
    try {
      const st = await api.checkForUpdates();
      if (st) renderUpdateState(st);
    } finally {
      el.btnCheckUpdate.disabled = false;
    }
  });
}

// UTC Session Window selector
el.sessionSelect.addEventListener("change", async () => {
  const val = el.sessionSelect.value;
  if (val === "custom") {
    el.sessionCustomWrap.classList.remove("hidden");
    el.sessionCustomVal.focus();
    const mins = Math.max(5, Number(el.sessionCustomVal.value) || 90);
    const info = await api.setSessionWindow(mins);
    renderSessionBar(info);
  } else {
    el.sessionCustomWrap.classList.add("hidden");
    const info = await api.setSessionWindow(Number(val));
    renderSessionBar(info);
  }
});

async function applyCustomSessionMinutes() {
  const mins = Math.max(5, Math.min(10080, Number(el.sessionCustomVal.value) || 90));
  el.sessionCustomVal.value = String(mins);
  const info = await api.setSessionWindow(mins);
  renderSessionBar(info);
}
el.sessionCustomVal.addEventListener("change", applyCustomSessionMinutes);
el.sessionCustomVal.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    applyCustomSessionMinutes();
  }
});

// Classroom tools
function renderTimer() {
  const m = String(Math.floor(timerSec / 60)).padStart(2, "0");
  const s = String(timerSec % 60).padStart(2, "0");
  document.getElementById("timer-display").textContent = `${m}:${s}`;
}
document.querySelectorAll(".timer-btns [data-sec]").forEach((b) => {
  b.addEventListener("click", () => {
    clearInterval(timerInterval); timerInterval = null;
    document.getElementById("btn-timer-toggle").textContent = "Chạy";
    timerSec = Number(b.dataset.sec);
    renderTimer();
  });
});
document.getElementById("btn-timer-toggle").addEventListener("click", (e) => {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; e.target.textContent = "Chạy"; return; }
  e.target.textContent = "Dừng";
  timerInterval = setInterval(() => {
    if (timerSec > 0) { timerSec--; renderTimer(); }
    else { clearInterval(timerInterval); timerInterval = null; e.target.textContent = "Chạy"; document.getElementById("timer-display").textContent = "Hết giờ"; }
  }, 1000);
});
document.getElementById("btn-pick-student").addEventListener("click", () => {
  const max = Math.max(1, Number(document.getElementById("picker-max").value) || 38);
  document.getElementById("picker-result").textContent = `Số ${Math.floor(Math.random() * max) + 1}`;
});

// Offline English TTS (Chotu-TTS v0.3)
let enAudioPlayer = null;
async function runEnTts(saveToWorkspace) {
  const inp = document.getElementById("en-tts-input");
  const voiceSel = document.getElementById("en-tts-voice");
  const meta = document.getElementById("en-tts-meta");
  const text = inp.value.trim();
  if (!text) { meta.textContent = "Nhập câu tiếng Anh trước"; return; }
  meta.textContent = "Đang tạo âm...";
  const res = await api.synthesizeEnTts({ text, voice: voiceSel.value, saveToWorkspace });
  if (!res || !res.ok) {
    meta.textContent = (res && res.error) || "Lỗi tạo âm thanh";
    return;
  }
  if (enAudioPlayer) { try { enAudioPlayer.pause(); } catch {} }
  enAudioPlayer = new Audio(`data:audio/wav;base64,${res.audioBase64}`);
  enAudioPlayer.play().catch(() => {});
  if (saveToWorkspace && res.path) {
    meta.textContent = `Đã lưu ${res.name} (${res.ms}ms)`;
    api.showInFolder(res.path);
  } else {
    meta.textContent = `${res.duration}s · ${res.ms}ms offline`;
  }
}
document.getElementById("btn-en-play").addEventListener("click", () => runEnTts(false));
document.getElementById("btn-en-save").addEventListener("click", () => runEnTts(true));
document.getElementById("en-tts-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); runEnTts(false); }
});

// ===== IPC Listeners =====
api.onPopupMode((mode) => {
  if (mode === "drawer") {
    renderHeader();
    el.dropBody.classList.add("hidden");
    const blockingPanelOpen =
      !el.authGate.classList.contains("hidden") ||
      !el.onboardingPanel.classList.contains("hidden") ||
      !el.tidyPanel.classList.contains("hidden") ||
      !el.customizePanel.classList.contains("hidden");
    if (!blockingPanelOpen) {
      if (uiConfig.classroomMode) {
        el.assistantBody.classList.add("hidden");
        el.classroomPanel.classList.remove("hidden");
      } else {
        el.classroomPanel.classList.add("hidden");
        el.assistantBody.classList.remove("hidden");
        setTimeout(() => el.promptInput.focus(), 40);
      }
    }
  }
});

api.onDroppedFile((info) => showDropPresets(info));
api.onSubmitExternalPrompt((text) => submitTask(text));

if (api.onPopupQuickCmd) {
  api.onPopupQuickCmd((cmd) => {
    if (!cmd) return;
    if (cmd.type === "timer_sync") {
      timerSec = Number(cmd.seconds) || 0;
      renderTimer();
      const btn = document.getElementById("btn-timer-toggle");
      if (btn) btn.textContent = cmd.running ? "Dừng" : "Chạy";
      if (!cmd.running && timerSec === 0) {
        const disp = document.getElementById("timer-display");
        if (disp) disp.textContent = "Hết giờ";
      }
    } else if (cmd.type === "pick_result") {
      const resEl = document.getElementById("picker-result");
      const maxEl = document.getElementById("picker-max");
      if (maxEl && cmd.max) maxEl.value = String(cmd.max);
      if (resEl) resEl.textContent = `Số ${cmd.picked}`;
    }
  });
}

api.onStreamChunk(({ kind, text }) => {
  if (!liveAssistantEl) return;
  if (kind === "reset") {
    liveRawBuffer = "";
    if (liveStreamCtrl) liveStreamCtrl.reset();
    return;
  }
  if (kind === "thinking") {
    if (liveStreamCtrl) {
      liveStreamCtrl.setStep("Đang suy luận", text || "Sắp xếp ý trả lời");
    } else if (!liveRawBuffer && liveLoaderCtrl) {
      liveLoaderCtrl.setStep("Đang suy luận", text || "Sắp xếp ý trả lời");
    }
    return;
  }
  if (kind === "tool") {
    const cleanStep = text.replace(/^>\s*/, "").trim();
    const stepMap = {
      read: ["Đang đọc tài liệu", "Xem hồ sơ & nguồn gốc"],
      edit: ["Đang cập nhật nội dung", "Chỉnh sửa chi tiết"],
      write: ["Đang soạn nội dung", "Xây dựng cấu trúc bài"],
      shell: ["Đang tạo & xuất file", "Đóng gói thành phẩm"],
      bash: ["Đang tạo & xuất file", "Đóng gói thành phẩm"],
      glob: ["Đang tìm file mẫu", "Kiểm tra trong Tủ tài liệu"],
      grep: ["Đang tra cứu nội dung", "Đối chiếu dữ liệu"],
      websearch: ["Đang tìm tài liệu", "Tra cứu kiến thức"],
      webfetch: ["Đang đọc trang web", "Trích lọc thông tin"],
    };
    const hit = stepMap[cleanStep];
    const lbl = hit ? hit[0] : "Đang thực thi";
    const sub = hit ? hit[1] : "Xử lý ở nền";
    if (liveStreamCtrl) {
      liveStreamCtrl.setStep(lbl, sub);
    } else if (!liveRawBuffer && liveLoaderCtrl) {
      liveLoaderCtrl.setStep(lbl, sub);
    }
  } else if (kind === "system") {
    if (liveStreamCtrl) {
      liveStreamCtrl.setStep("Đang chuyển kênh AI", "Tự động đổi nguồn dự phòng");
    } else if (!liveRawBuffer && liveLoaderCtrl) {
      liveLoaderCtrl.setStep("Đang chuyển kênh AI", "Tự động đổi nguồn dự phòng");
    }
  } else if (kind === "text") {
    if (liveLoaderCtrl) { liveLoaderCtrl.stop(); liveLoaderCtrl = null; }
    liveRawBuffer += text;
    if (liveStreamCtrl) {
      liveStreamCtrl.pushDelta(text);
    } else {
      liveAssistantEl.classList.remove("is-loading");
      liveAssistantEl.removeAttribute("title");
      liveAssistantEl.innerHTML = window.formatCleanHtml(liveRawBuffer, { streaming: true });
      el.chatFeed.scrollTop = el.chatFeed.scrollHeight;
    }
  }
});

api.onServiceStatus(({ connected }) => {
  el.statusDot.classList.toggle("online", Boolean(connected));
  el.statusDot.classList.toggle("offline", !connected);
});

api.onConfigUpdated(({ uiConfig: nextUi, skyActions: nextSky }) => {
  if (nextUi && Object.keys(nextUi).length) {
    uiConfig = { ...uiConfig, ...nextUi };
    renderHeader();
    if (el.modelSelect && typeof uiConfig.defaultModel === "string") {
      el.modelSelect.value = uiConfig.defaultModel;
    }
    if (!el.customizePanel.classList.contains("hidden")) {
      studioDraft = window.normalizePetConfig ? window.normalizePetConfig(uiConfig) : { ...uiConfig };
      if (studioEls.nameInput) studioEls.nameInput.value = uiConfig.name || "EduAgent";
      renderPetStudio();
      pulseStudioPedestal("ready", 750);
    }
  }
  if (nextSky && nextSky.pinned) { skyActions = nextSky; renderPinned(); }
});

api.onSessionInfo((info) => renderSessionBar(info));
api.onAuthUpdated((st) => renderAuthState(st));
api.onUpdateState((st) => renderUpdateState(st));
if (api.onVoiceProfileUpdated) {
  api.onVoiceProfileUpdated((prof) => {
    if (prof) {
      popupVoiceProfile = { ...popupVoiceProfile, ...prof };
      renderHeader();
    }
  });
}

// Keep UTC slot badge synced in real time every 30s
setInterval(async () => {
  const info = await api.getSessionInfo();
  if (info) renderSessionBar(info);
}, 30000);

(async () => {
  const data = await api.getInitData();
  if (data.uiConfig) uiConfig = { ...uiConfig, ...data.uiConfig };
  if (data.voiceProfile) popupVoiceProfile = { ...popupVoiceProfile, ...data.voiceProfile };
  if (el.modelSelect && uiConfig.defaultModel) el.modelSelect.value = uiConfig.defaultModel;
  if (data.skyActions) skyActions = data.skyActions;
  if (data.connected) {
    el.statusDot.classList.add("online");
    el.statusDot.classList.remove("offline");
  }
  renderHeader();
  renderPinned();
  renderSessionBar(data.sessionInfo);
  renderAuthState(data.authState);
  renderUpdateState(data.updateState);

  if (window.EduTour) {
    const restorePopupAfterTour = () => {
      el.tidyPanel.classList.add("hidden");
      el.customizePanel.classList.add("hidden");
      el.dropBody.classList.add("hidden");
      const inClassroom = Boolean(uiConfig.classroomMode);
      el.btnClassroom.classList.toggle("active", inClassroom);
      el.classroomPanel.classList.toggle("hidden", !inClassroom);
      el.assistantBody.classList.toggle("hidden", inClassroom);
    };

    const previewClassroomForTour = () => {
      el.customizePanel.classList.add("hidden");
      el.tidyPanel.classList.add("hidden");
      el.dropBody.classList.add("hidden");
      el.assistantBody.classList.add("hidden");
      el.classroomPanel.classList.remove("hidden");
      el.btnClassroom.classList.add("active");
    };

    window.EduTour.init({
      context: "popup",
      api,
      initialState: data.tourState || null,
      hooks: {
        canShow: () =>
          el.authGate.classList.contains("hidden") &&
          el.onboardingPanel.classList.contains("hidden"),
        prepareStep: (def) => {
          el.customizePanel.classList.add("hidden");
          el.dropBody.classList.add("hidden");
          el.onboardingPanel.classList.add("hidden");
          if (["popup-chat", "popup-mic", "popup-screen-qa", "popup-classroom"].includes(def.id)) {
            el.tidyPanel.classList.add("hidden");
            el.classroomPanel.classList.add("hidden");
            el.btnClassroom.classList.toggle("active", Boolean(uiConfig.classroomMode));
            el.assistantBody.classList.remove("hidden");
          } else if (def.id === "popup-tidy") {
            el.tidyPanel.classList.add("hidden");
          }
        },
        onTargetAction: (def) => {
          if (def.id === "popup-classroom") {
            previewClassroomForTour();
            return true;
          }
          if (def.id === "popup-expand-workspace") {
            restorePopupAfterTour();
            return true;
          }
          return false;
        },
        onNextAction: (def) => {
          if (def.id === "popup-classroom") {
            previewClassroomForTour();
          } else if (def.id === "popup-tidy") {
            if (el.tidyPanel.classList.contains("hidden")) void openDeskTidy();
          } else if (def.id === "popup-expand-workspace") {
            restorePopupAfterTour();
          }
        },
        onFinish: () => restorePopupAfterTour(),
        onDeactivate: () => restorePopupAfterTour(),
      },
    });
  }
})();
