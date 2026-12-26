const api = window.teacherPet;

const el = {
  dot: document.getElementById("ws-dot"),
  title: document.getElementById("ws-title"),
  tier: document.getElementById("ws-tier"),
  activeTitle: document.getElementById("ws-active-title"),
  sessionBadge: document.getElementById("ws-session-badge"),
  updatePill: document.getElementById("ws-update-pill"),
  modelSelect: document.getElementById("ws-model-select"),
  sessionList: document.getElementById("ws-session-list"),
  feed: document.getElementById("ws-feed"),
  receipt: document.getElementById("ws-receipt"),
  attached: document.getElementById("ws-attached"),
  input: document.getElementById("ws-input"),
  filePicker: document.getElementById("ws-file-picker"),
  btnAttach: document.getElementById("ws-btn-attach"),
  btnMic: document.getElementById("ws-btn-mic"),
  btnSend: document.getElementById("ws-btn-send"),
  btnAbort: document.getElementById("ws-btn-abort"),
  filesPanel: document.getElementById("ws-files-panel"),
  filesList: document.getElementById("ws-files-list"),
  dropOverlay: document.getElementById("ws-drop-overlay"),
  chatMain: document.getElementById("ws-chat-main"),
  tutorShell: document.getElementById("ws-tutor-shell"),
  modeChatBtn: document.getElementById("ws-mode-chat"),
  modeTutorBtn: document.getElementById("ws-mode-tutor"),
  sidebarSecTitle: document.getElementById("ws-sidebar-sec-title"),
  btnNewSession: document.getElementById("ws-new-session"),
  btnRefreshSessions: document.getElementById("ws-refresh-sessions"),
  btnVoiceId: document.getElementById("ws-btn-voice-id"),
  voiceIdDot: document.getElementById("ws-voice-id-dot"),
  voiceModal: document.getElementById("ws-voice-modal"),
  voiceIdMount: document.getElementById("ws-voice-id-mount"),
  btnVoiceClose: document.getElementById("btn-ws-voice-close"),
};

let activeWorkspaceView = "chat";
let wsVoiceIdWidget = null;

function syncSidebarChrome() {
  const isTutor = activeWorkspaceView === "tutor";
  if (el.btnNewSession) {
    el.btnNewSession.textContent = isTutor ? "+ Lớp mới" : "+ Mới";
    el.btnNewSession.title = isTutor ? "Mở lớp học mới" : "Bắt đầu hội thoại mới";
  }
  if (el.btnRefreshSessions) {
    el.btnRefreshSessions.title = isTutor ? "Đồng bộ danh sách lớp & kéo bài mới" : "Tải lại danh sách hội thoại";
  }
}

function switchWorkspaceView(view) {
  const next = view === "tutor" ? "tutor" : "chat";
  activeWorkspaceView = next;
  const isTutor = next === "tutor";
  if (el.chatMain) el.chatMain.classList.toggle("hidden", isTutor);
  if (el.filesPanel) el.filesPanel.classList.toggle("hidden", isTutor);
  if (el.tutorShell) el.tutorShell.classList.toggle("hidden", !isTutor);
  if (el.modeChatBtn) {
    el.modeChatBtn.classList.toggle("active", !isTutor);
    el.modeChatBtn.setAttribute("aria-selected", !isTutor ? "true" : "false");
  }
  if (el.modeTutorBtn) {
    el.modeTutorBtn.classList.toggle("active", isTutor);
    el.modeTutorBtn.setAttribute("aria-selected", isTutor ? "true" : "false");
  }
  syncSidebarChrome();
  if (isTutor && window.TutorUI) window.TutorUI.onShow();
  renderSidebarList();
}

let uiConfig = {};
let sessions = [];
let activeSessionId = null;
let attachedFiles = [];
let isRunning = false;
let liveAssistantEl = null;
let liveLoaderCtrl = null;
let liveStreamCtrl = null;
let liveRawText = "";
let liveTools = [];

const CAT_LABELS = {
  Giao_An: "Giáo án",
  Phieu_De_Thi: "Phiếu & Đề",
  So_Diem_Nhan_Xet: "Sổ điểm",
  Bai_Giang_Slide: "Bài giảng",
  Am_Thanh_Tieng_Anh: "Âm thanh EN",
  Tai_Lieu_Hoc_Tap: "Học liệu",
  Chung: "Thành phẩm",
};

const TOOL_LABELS = {
  read: "Đọc tài liệu",
  edit: "Cập nhật nội dung",
  write: "Tạo file",
  bash: "Xử lý file",
  glob: "Tìm tài liệu",
  grep: "Tra cứu nội dung",
  question: "Chờ cô xác nhận",
};

const STARTERS = [
  "Soạn phiếu bài tập cuối tuần (có dòng kẻ viết tay)",
  "Viết nhận xét Thông tư 27 cho học sinh theo mức độ",
  "Soạn kế hoạch bài dạy theo Công văn 2345",
  "Tóm tắt ngắn gọn file em vừa đính kèm",
];

function formatRelTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${hh}:${mm}`;
}

function renderBrushLoader(label = "Đang xử lý") {
  if (window.EduLoader) {
    return window.EduLoader.html({ label, sub: "Đang tải dữ liệu..." });
  }
  return `<div class="ws-loading-row"><span>${label}</span></div>`;
}

function renderEmptyState() {
  el.feed.innerHTML = `
    <div class="ws-empty">
      <h2>Không gian làm việc của ${uiConfig.name || uiConfig.petName || "EduAgent"}</h2>
      <p>Gõ yêu cầu bên dưới hoặc kéo thả trực tiếp file Word, Excel, PowerPoint, PDF vào đây. Mọi file gốc luôn được giữ nguyên.</p>
      <div class="ws-starters">
        ${STARTERS.map((s) => `<button class="ws-starter-btn">${s}</button>`).join("")}
      </div>
    </div>
  `;
  el.feed.querySelectorAll(".ws-starter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      el.input.value = btn.textContent;
      autoGrowTextarea(el.input);
      el.input.focus();
    });
  });
}

function appendBubble(role, text, { tools = [], files = [], streaming = false } = {}) {
  const empty = el.feed.querySelector(".ws-empty");
  if (empty) empty.remove();

  const box = document.createElement("div");
  box.className = `ws-msg ${role}`;

  if (streaming) {
    box.classList.add("is-loading");
    if (liveStreamCtrl) { liveStreamCtrl.destroy(); liveStreamCtrl = null; }
    if (liveLoaderCtrl) { liveLoaderCtrl.stop(); liveLoaderCtrl = null; }
    if (window.EduStream) {
      liveStreamCtrl = window.EduStream.create({
        container: box,
        scrollContainer: el.feed,
        loaderOpts: {
          label: "Đang suy nghĩ",
          sub: "Đang chuẩn bị thực thi",
        },
      });
    } else if (window.EduLoader) {
      liveLoaderCtrl = window.EduLoader.mount(box, {
        label: "Đang suy nghĩ",
        sub: "Đang chuẩn bị thực thi",
      });
    } else {
      box.innerHTML = renderBrushLoader("Đang suy nghĩ");
    }
  } else if (role === "user") {
    const p = document.createElement("div");
    p.textContent = text;
    box.appendChild(p);
    if (files.length) {
      const wrap = document.createElement("div");
      wrap.className = "ws-msg-files";
      for (const f of files) {
        const chip = document.createElement("span");
        chip.className = "file-chip";
        chip.textContent = String(f).split(/[\\/]/).pop();
        wrap.appendChild(chip);
      }
      box.appendChild(wrap);
    }
  } else {
    box.innerHTML = window.formatCleanHtml(text);
    if (tools.length) {
      const tag = document.createElement("div");
      tag.className = "ws-msg-tools";
      const mapped = [...new Set(tools.map((t) => TOOL_LABELS[t] || t))].slice(0, 3);
      tag.textContent = `Đã thực hiện: ${mapped.join(" · ")}`;
      box.appendChild(tag);
    }
  }

  el.feed.appendChild(box);
  el.feed.scrollTop = el.feed.scrollHeight;
  return box;
}

function autoGrowTextarea(ta, maxPx = 200) {
  if (!ta) return;
  ta.style.height = "auto";
  const next = Math.min(maxPx, Math.max(24, ta.scrollHeight));
  ta.style.height = next + "px";
  ta.style.overflowY = ta.scrollHeight > maxPx ? "auto" : "hidden";
}

function renderAttached() {
  if (!attachedFiles.length) {
    el.attached.classList.add("hidden");
    el.attached.innerHTML = "";
    return;
  }
  el.attached.classList.remove("hidden");
  el.attached.innerHTML = "";
  attachedFiles.forEach((f, idx) => {
    if (f.previewUrl) {
      const card = document.createElement("div");
      card.className = "preview-thumb-card";
      card.title = f.name;
      card.innerHTML = `<img src="${f.previewUrl}" alt="${f.name}" /><button class="preview-thumb-rm" type="button" title="Gỡ ảnh">×</button>`;
      card.querySelector("button").addEventListener("click", () => {
        if (f.previewUrl.startsWith("blob:")) URL.revokeObjectURL(f.previewUrl);
        attachedFiles.splice(idx, 1);
        renderAttached();
      });
      el.attached.appendChild(card);
    } else {
      const chip = document.createElement("span");
      chip.className = "preview-file-chip";
      chip.title = f.name;
      chip.innerHTML = `<span>${f.name}</span><button type="button" title="Gỡ file">×</button>`;
      chip.querySelector("button").addEventListener("click", () => {
        attachedFiles.splice(idx, 1);
        renderAttached();
      });
      el.attached.appendChild(chip);
    }
  });
}

function addFiles(fileList) {
  for (const file of fileList || []) {
    const fullPath = api.getPathForFile(file);
    if (!fullPath) continue;
    if (!attachedFiles.some((x) => x.path === fullPath)) {
      const isImg = (file.type && file.type.startsWith("image/")) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || fullPath);
      const previewUrl = isImg && file instanceof Blob ? URL.createObjectURL(file) : null;
      attachedFiles.push({ name: file.name || fullPath.split(/[\\/]/).pop(), path: fullPath, previewUrl });
    }
  }
  renderAttached();
}

function formatDayGroup(ms) {
  if (!ms) return "Trước đó";
  const d = new Date(ms);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86400000);
  if (diffDays <= 0) return "Hôm nay";
  if (diffDays === 1) return "Hôm qua";
  return "Trước đó";
}

function updateSessionBadge(info) {
  if (!info || !el.sessionBadge) return;
  const lbl = info.label || info.bucketLabel;
  if (lbl) el.sessionBadge.textContent = lbl;
  el.sessionBadge.classList.toggle("active", Boolean(info.reusing || info.sessionId));
}

function syncActiveTitleFromList() {
  if (!activeSessionId) {
    el.activeTitle.textContent = "Hội thoại mới";
    return;
  }
  const hit = sessions.find((s) => s.id === activeSessionId);
  if (hit && hit.title) {
    el.activeTitle.textContent = hit.title;
  }
}

function normalizePreviewText(title, preview) {
  const t = String(title || "").trim();
  const p = String(preview || "").replace(/\s+/g, " ").trim();
  if (!p) return "";
  const tl = t.toLowerCase();
  const pl = p.toLowerCase();
  if (pl === tl || tl.startsWith(pl) || (pl.startsWith(tl) && pl.length <= tl.length + 6)) {
    return "";
  }
  return p;
}

function renderTutorClassesSidebar() {
  const snap = window.TutorUI && window.TutorUI.getSidebarState
    ? window.TutorUI.getSidebarState()
    : { classes: [], selectedClassId: null };
  const classes = snap.classes || [];
  if (el.sidebarSecTitle) {
    el.sidebarSecTitle.textContent = classes.length > 0 ? `Danh sách lớp học (${classes.length})` : "Danh sách lớp học";
  }

  el.sessionList.innerHTML = "";
  if (!classes.length) {
    const emptyBox = document.createElement("div");
    emptyBox.className = "ws-sidebar-empty-box";
    emptyBox.innerHTML = `
      <p>Chưa có lớp học nào. Mở lớp để quản lý học sinh, mã QR &amp; bài nộp.</p>
      <button type="button" class="chip-btn primary">+ Mở lớp đầu tiên</button>
    `;
    emptyBox.querySelector("button").addEventListener("click", () => {
      if (window.TutorUI && window.TutorUI.promptCreateClass) {
        window.TutorUI.promptCreateClass();
      }
    });
    el.sessionList.appendChild(emptyBox);
    return;
  }

  for (const cls of classes) {
    const isActive = cls.id === snap.selectedClassId;
    const row = document.createElement("div");
    row.className = `ws-class-item ${isActive ? "active" : ""}`;
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");
    row.title = [cls.name, cls.schedule_text, `${cls.studentCount || 0} học sinh`].filter(Boolean).join(" · ");

    const top = document.createElement("div");
    top.className = "ws-class-top";
    const nameEl = document.createElement("span");
    nameEl.className = "ws-class-name";
    nameEl.textContent = cls.name || "Lớp học";
    top.appendChild(nameEl);

    const rightBox = document.createElement("div");
    rightBox.className = "ws-session-right";
    if (cls.pendingCount > 0) {
      const pend = document.createElement("span");
      pend.className = "ws-class-pending";
      pend.title = `${cls.pendingCount} bài chờ duyệt`;
      pend.textContent = `${cls.pendingCount} mới`;
      rightBox.appendChild(pend);
    }

    const delBtn = document.createElement("button");
    delBtn.className = "ws-session-del";
    delBtn.type = "button";
    delBtn.title = "Xóa lớp học này";
    delBtn.setAttribute("aria-label", "Xóa lớp học");
    delBtn.textContent = "×";
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (window.TutorUI && window.TutorUI.deleteClass) {
        void window.TutorUI.deleteClass(cls.id);
      }
    });
    rightBox.appendChild(delBtn);
    top.appendChild(rightBox);
    row.appendChild(top);

    const chips = document.createElement("div");
    chips.className = "ws-class-chips";
    const subjTag = [cls.subject, cls.grade].filter(Boolean).join(" ");
    if (subjTag) {
      const sp = document.createElement("span");
      sp.className = "ws-class-chip";
      sp.textContent = subjTag;
      chips.appendChild(sp);
    }
    const stuChip = document.createElement("span");
    stuChip.className = "ws-class-chip";
    stuChip.textContent = `${cls.studentCount || 0} học sinh`;
    chips.appendChild(stuChip);

    if (cls.assignmentCount > 0) {
      const asnChip = document.createElement("span");
      asnChip.className = "ws-class-chip";
      asnChip.textContent = `${cls.assignmentCount} bài tập`;
      chips.appendChild(asnChip);
    }
    row.appendChild(chips);

    if (cls.schedule_text) {
      const sched = document.createElement("div");
      sched.className = "ws-class-sched";
      sched.textContent = cls.schedule_text;
      row.appendChild(sched);
    }

    const activate = () => {
      if (window.TutorUI && window.TutorUI.selectClass) {
        window.TutorUI.selectClass(cls.id);
      }
    };
    row.addEventListener("click", activate);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
    el.sessionList.appendChild(row);
  }
}

function renderChatSessionsSidebar() {
  if (el.sidebarSecTitle) {
    el.sidebarSecTitle.textContent = "Hội thoại gần đây";
  }
  el.sessionList.innerHTML = "";
  const visibleSessions = sessions.filter((s) => {
    const t = String(s.title || "").trim();
    const p = String(s.preview || "").trim();
    if (/^pong-only reply$/i.test(t) || /^reply with only the word pong/i.test(p)) return false;
    return true;
  });

  if (!visibleSessions.length) {
    el.sessionList.innerHTML = `<div class="ws-empty-mini">Chưa có hội thoại nào.</div>`;
    return;
  }

  let lastGroup = "";
  for (const s of visibleSessions) {
    const group = formatDayGroup(s.updatedAt);
    if (group !== lastGroup) {
      lastGroup = group;
      const hd = document.createElement("div");
      hd.className = "ws-session-group";
      hd.textContent = group;
      el.sessionList.appendChild(hd);
    }

    const isActive = s.id === activeSessionId && activeWorkspaceView === "chat";
    const row = document.createElement("div");
    row.className = `ws-session-item ${isActive ? "active" : ""}`;
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");
    const cleanPrev = normalizePreviewText(s.title, s.preview);
    row.title = cleanPrev ? `${s.title}\n${cleanPrev}` : (s.title || "Hội thoại");

    const top = document.createElement("div");
    top.className = "ws-session-top";
    const titleEl = document.createElement("span");
    titleEl.className = "ws-session-title";
    titleEl.textContent = s.title || "Hội thoại";

    const rightWrap = document.createElement("div");
    rightWrap.className = "ws-session-right";

    const timeEl = document.createElement("span");
    timeEl.className = "ws-session-time";
    timeEl.textContent = formatRelTime(s.updatedAt);

    const delBtn = document.createElement("button");
    delBtn.className = "ws-session-del";
    delBtn.type = "button";
    delBtn.title = "Xóa hội thoại này";
    delBtn.setAttribute("aria-label", "Xóa hội thoại");
    delBtn.textContent = "×";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (isRunning) return;
      const res = await api.deleteSession(s.id);
      if (!res || !res.ok) return;
      sessions = sessions.filter((x) => x.id !== s.id);
      if (activeSessionId === s.id || res.clearedActive) {
        activeSessionId = null;
        el.activeTitle.textContent = "Hội thoại mới";
        el.receipt.classList.add("hidden");
        renderEmptyState();
      }
      renderSidebarList();
    });

    rightWrap.appendChild(timeEl);
    rightWrap.appendChild(delBtn);
    top.appendChild(titleEl);
    top.appendChild(rightWrap);
    row.appendChild(top);

    const turns = Number(s.turnCount) || 1;
    if (cleanPrev || turns > 1) {
      const subRow = document.createElement("div");
      subRow.className = "ws-session-subrow";
      const prevEl = document.createElement("div");
      prevEl.className = "ws-session-preview";
      prevEl.textContent = cleanPrev || `${turns} lượt trao đổi`;
      subRow.appendChild(prevEl);

      if (cleanPrev && turns > 1) {
        const turnPill = document.createElement("span");
        turnPill.className = "ws-session-turns";
        turnPill.textContent = `${turns} lượt`;
        subRow.appendChild(turnPill);
      }
      row.appendChild(subRow);
    }

    const activate = () => openSession(s.id, s.title);
    row.addEventListener("click", activate);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
    el.sessionList.appendChild(row);
  }
}

function renderSidebarList() {
  if (activeWorkspaceView === "tutor") {
    renderTutorClassesSidebar();
  } else {
    renderChatSessionsSidebar();
  }
}

function renderSessions() {
  renderSidebarList();
}

async function loadSessions({ autoOpenCurrent = false } = {}) {
  sessions = (await api.listSessions()) || [];
  if (activeSessionId && !sessions.some((s) => s.id === activeSessionId)) {
    // Active session was filtered out (internal/deleted) -> don't show stale highlight
    if (autoOpenCurrent) {
      activeSessionId = null;
      el.activeTitle.textContent = "Hội thoại mới";
      renderEmptyState();
    }
  } else {
    syncActiveTitleFromList();
  }
  renderSessions();
  if (autoOpenCurrent && activeSessionId) {
    const hit = sessions.find((s) => s.id === activeSessionId);
    if (hit) await openSession(hit.id, hit.title, false);
  }
}

async function openSession(sessionId, title = "Hội thoại", syncBridge = true) {
  if (isRunning) return;
  if (activeWorkspaceView !== "chat") {
    switchWorkspaceView("chat");
  }
  activeSessionId = sessionId;
  const hit = sessions.find((s) => s.id === sessionId);
  el.activeTitle.textContent = (hit && hit.title) || title || "Hội thoại";
  el.receipt.classList.add("hidden");
  renderSessions();
  if (syncBridge) {
    const info = await api.selectSession(sessionId);
    if (info) updateSessionBadge(info);
  }

  el.feed.innerHTML = `<div class="ws-empty">${renderBrushLoader("Đang tải lịch sử phiên...")}</div>`;
  const msgs = (await api.getSessionMessages(sessionId)) || [];
  // Guard against stale async response if user clicked another session meanwhile
  if (activeSessionId !== sessionId) return;
  el.feed.innerHTML = "";
  if (!msgs.length) {
    renderEmptyState();
    return;
  }
  for (const m of msgs) {
    appendBubble(m.role, m.text, { tools: m.tools, files: m.files });
  }
  el.feed.scrollTop = el.feed.scrollHeight;
}

async function loadDeliverables() {
  const items = (await api.listDeliverables()) || [];
  el.filesList.innerHTML = "";
  if (!items.length) {
    el.filesList.innerHTML = `<div class="ws-empty-mini">Chưa có thành phẩm nào trong Ngăn 3.</div>`;
    return;
  }
  for (const it of items) {
    const card = document.createElement("div");
    card.className = "ws-file-card";
    card.innerHTML = `
      <div class="ws-file-info" draggable="true" title="${it.name}">
        <div class="ws-file-name">${it.name}</div>
        <div class="ws-file-sub">${CAT_LABELS[it.category] || it.category} · ${formatRelTime(it.mtimeMs)}</div>
      </div>
      <button class="icon-btn" title="Mở thư mục chứa file">📁</button>
    `;
    const info = card.querySelector(".ws-file-info");
    info.addEventListener("click", () => api.openPath(it.path));
    info.addEventListener("dragstart", (e) => {
      e.preventDefault();
      api.startFileDrag(it.path);
    });
    card.querySelector("button").addEventListener("click", () => api.showInFolder(it.path));
    el.filesList.appendChild(card);
  }
}

function mountClarifyCard(spec) {
  if (!window.EduClarify || !spec) return;
  const card = window.EduClarify.createCard({
    spec,
    compact: false,
    api,
    onSubmit: (compiled) => {
      void executePrompt({
        promptText: compiled.enrichedPrompt,
        files: compiled.files,
        skipUserBubble: true,
      });
    },
    onScrollRequest: () => {
      el.feed.scrollTop = el.feed.scrollHeight;
    },
  });
  el.feed.appendChild(card);
  el.feed.scrollTop = el.feed.scrollHeight;
}

async function executePrompt({ promptText, files = [], fileNames = [], skipUserBubble = false }) {
  if (isRunning) return;

  isRunning = true;
  el.btnSend.classList.add("hidden");
  el.btnAbort.classList.remove("hidden");

  if (!skipUserBubble) {
    appendBubble("user", promptText, { files: fileNames });
  }
  liveRawText = "";
  liveTools = [];
  liveAssistantEl = appendBubble("assistant", "", { streaming: true });

  const res = await api.runPrompt({
    prompt: promptText,
    files,
    modelOverride: el.modelSelect.value || null,
  });

  isRunning = false;
  el.btnAbort.classList.add("hidden");
  el.btnSend.classList.remove("hidden");

  if (liveLoaderCtrl) { liveLoaderCtrl.stop(); liveLoaderCtrl = null; }
  const targetBubble = liveAssistantEl;
  const activeStream = liveStreamCtrl;
  const usedTools = [...liveTools];
  liveAssistantEl = null;
  liveStreamCtrl = null;

  if (targetBubble) {
    const finalText = (res && res.text) || (res && res.clarifySpec ? "" : liveRawText || "Đã hoàn tất.");
    if (finalText) {
      let footerHtml = "";
      if (usedTools.length) {
        const mapped = [...new Set(usedTools.map((t) => TOOL_LABELS[t] || t))].slice(0, 3);
        const safeTools = mapped.join(" · ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        footerHtml = `<div class="ws-msg-tools">Đã thực hiện: ${safeTools}</div>`;
      }
      if (activeStream) {
        await activeStream.finish(finalText, { footerHtml });
      } else {
        targetBubble.classList.remove("is-loading");
        targetBubble.innerHTML = window.formatCleanHtml(finalText) + footerHtml;
      }
    } else if (res && res.clarifySpec) {
      if (activeStream) activeStream.destroy();
      targetBubble.remove();
    } else {
      if (activeStream) {
        await activeStream.finish("Đã hoàn tất.");
      } else {
        targetBubble.innerHTML = window.formatCleanHtml("Đã hoàn tất.");
      }
    }
  }

  if (res && res.clarifySpec) {
    mountClarifyCard(res.clarifySpec);
  }

  if (res && res.touchLog && res.touchLog.readOriginals && res.touchLog.readOriginals.length) {
    el.receipt.textContent = `Đã giữ nguyên file gốc: ${res.touchLog.readOriginals.join(", ")}`;
    el.receipt.classList.remove("hidden");
  }
  if (res && res.sessionInfo) {
    updateSessionBadge(res.sessionInfo);
    if (res.sessionInfo.sessionId) {
      activeSessionId = res.sessionInfo.sessionId;
    }
  }

  await Promise.all([loadSessions(), loadDeliverables()]);
  syncActiveTitleFromList();
  el.feed.scrollTop = el.feed.scrollHeight;
}

async function submitPrompt() {
  const text = el.input.value.trim();
  if ((!text && !attachedFiles.length) || isRunning) return;

  const files = attachedFiles.map((f) => f.path);
  const fileNames = attachedFiles.map((f) => f.name);
  const promptText = text || "Hãy xem và hỗ trợ xử lý file đính kèm giúp cô.";

  el.input.value = "";
  autoGrowTextarea(el.input);
  attachedFiles.forEach((f) => { if (f.previewUrl && f.previewUrl.startsWith("blob:")) URL.revokeObjectURL(f.previewUrl); });
  attachedFiles = [];
  renderAttached();
  el.receipt.classList.add("hidden");

  if (window.EduClarify && api.analyzeClarify) {
    try {
      const check = await api.analyzeClarify({ prompt: promptText, files });
      if (check && check.needsClarify && check.spec) {
        appendBubble("user", promptText, { files: fileNames });
        mountClarifyCard(check.spec);
        return;
      }
    } catch {}
  }

  await executePrompt({ promptText, files, fileNames, skipUserBubble: false });
}

// ===== Event Bindings =====
document.getElementById("ws-new-session").addEventListener("click", () => {
  if (activeWorkspaceView === "tutor") {
    if (window.TutorUI && window.TutorUI.promptCreateClass) {
      window.TutorUI.promptCreateClass();
    }
    return;
  }
  if (isRunning) return;
  api.resetSession();
  activeSessionId = null;
  el.activeTitle.textContent = "Hội thoại mới";
  el.receipt.classList.add("hidden");
  renderSidebarList();
  renderEmptyState();
  el.input.focus();
});

document.getElementById("ws-refresh-sessions").addEventListener("click", () => {
  if (activeWorkspaceView === "tutor") {
    if (window.TutorUI && window.TutorUI.syncNow) {
      void window.TutorUI.syncNow();
    }
    return;
  }
  void loadSessions();
});

function updateWsVoiceIdIndicator(prof) {
  if (!el.voiceIdDot) return;
  el.voiceIdDot.classList.toggle("hidden", !(prof && prof.enrolled && prof.enabled));
}

function closeWsVoiceModal() {
  if (!el.voiceModal) return;
  el.voiceModal.classList.add("hidden");
  if (wsVoiceIdWidget) void wsVoiceIdWidget.cancelActive();
}

if (el.btnVoiceId && el.voiceModal && el.voiceIdMount) {
  el.btnVoiceId.addEventListener("click", async () => {
    el.voiceModal.classList.remove("hidden");
    if (!wsVoiceIdWidget && window.VoiceIdWidget) {
      wsVoiceIdWidget = new window.VoiceIdWidget({
        container: el.voiceIdMount,
        api,
        compact: false,
      });
      await wsVoiceIdWidget.init();
    } else if (wsVoiceIdWidget) {
      await wsVoiceIdWidget.init();
    }
  });
  if (el.btnVoiceClose) el.btnVoiceClose.addEventListener("click", closeWsVoiceModal);
  el.voiceModal.addEventListener("click", (e) => {
    if (e.target === el.voiceModal) closeWsVoiceModal();
  });
}

if (api.onVoiceProfileUpdated) {
  api.onVoiceProfileUpdated((prof) => updateWsVoiceIdIndicator(prof));
}
document.getElementById("ws-refresh-files").addEventListener("click", () => loadDeliverables());
document.getElementById("ws-toggle-files").addEventListener("click", () => {
  el.filesPanel.classList.toggle("hidden");
});

const wsBtnTour = document.getElementById("ws-btn-tour");
if (wsBtnTour) wsBtnTour.addEventListener("click", () => window.EduTour && window.EduTour.start(0));
const btnTutorTour = document.getElementById("btn-tutor-tour");
if (btnTutorTour) btnTutorTour.addEventListener("click", () => window.EduTour && window.EduTour.start(0));

if (el.modeChatBtn) el.modeChatBtn.addEventListener("click", () => switchWorkspaceView("chat"));
if (el.modeTutorBtn) el.modeTutorBtn.addEventListener("click", () => switchWorkspaceView("tutor"));
api.onWsSwitchView((view) => switchWorkspaceView(view));

document.querySelectorAll("[data-open]").forEach((btn) => {
  btn.addEventListener("click", () => api.stewardOpenDrawer(btn.dataset.open));
});

el.btnAttach.addEventListener("click", () => el.filePicker.click());
el.filePicker.addEventListener("change", (e) => {
  addFiles(e.target.files);
  e.target.value = "";
});

el.btnSend.addEventListener("click", submitPrompt);
el.btnAbort.addEventListener("click", () => api.abortPrompt());
el.input.addEventListener("input", () => autoGrowTextarea(el.input));
el.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitPrompt();
  }
});
el.input.addEventListener("paste", (e) => {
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
          attachedFiles.push({ name: res.name, path: res.path, previewUrl: reader.result });
          renderAttached();
        }
      };
      reader.readAsDataURL(blob);
    }
  }
});

// Offline Vietnamese Voice STT with real-time live text preview in Workspace input
let wsVoiceBaseText = "";
const voice = new window.VoiceCapture({
  livePreview: true,
  previewIntervalMs: 360,
  onPartial: (partialText) => {
    el.input.value = wsVoiceBaseText ? `${wsVoiceBaseText} ${partialText}` : partialText;
    autoGrowTextarea(el.input);
  },
  onResult: (text) => {
    el.input.value = wsVoiceBaseText ? `${wsVoiceBaseText} ${text}` : text;
    wsVoiceBaseText = "";
    autoGrowTextarea(el.input);
    el.input.focus();
  },
  onStateChange: (st) => {
    el.btnMic.classList.toggle("recording", st === "recording");
    if (st === "recording") {
      wsVoiceBaseText = el.input.value.trim();
      el.input.placeholder = "Đang nghe... chữ đang hiện trực tiếp (bấm mic lần nữa để dừng)";
    } else if (st === "transcribing") {
      el.input.placeholder = "Đang hoàn tất câu nói...";
    } else {
      el.input.placeholder = "Nhập yêu cầu hoặc thả file bài giảng, phiếu bài tập vào đây...";
    }
  },
});
el.btnMic.addEventListener("click", () => voice.toggle());
if (api.onToggleVoice) api.onToggleVoice(() => voice.toggle());

// Drag & Drop across entire workspace window
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
    dragDepth++;
    el.dropOverlay.classList.remove("hidden");
  }
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.dropOverlay.classList.add("hidden");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dropOverlay.classList.add("hidden");
  if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
    addFiles(e.dataTransfer.files);
  }
});

// ===== IPC Sync =====
api.onServiceStatus(({ connected }) => {
  el.dot.className = `dot ${connected ? "online" : "offline"}`;
});

api.onSessionInfo((info) => {
  if (!info) return;
  updateSessionBadge(info);
  const nextSid = info.sessionId || null;
  const changed = nextSid !== activeSessionId;
  if (nextSid) activeSessionId = nextSid;
  if (changed && !isRunning && nextSid) {
    void loadSessions({ autoOpenCurrent: activeWorkspaceView === "chat" });
  } else {
    syncActiveTitleFromList();
    renderSessions();
  }
});

api.onConfigUpdated(({ uiConfig: cfg }) => {
  if (!cfg) return;
  uiConfig = { ...uiConfig, ...cfg };
  el.title.textContent = uiConfig.name || uiConfig.petName || "EduAgent";
  if (uiConfig.defaultModel !== undefined) el.modelSelect.value = uiConfig.defaultModel || "";
});

function renderWsUpdateState(st) {
  if (!el.updatePill || !st) return;
  if (st.status === "ready" && st.availableVersion) {
    el.updatePill.textContent = `Cập nhật v${st.availableVersion} →`;
    el.updatePill.disabled = false;
    el.updatePill.title = st.notes
      ? `v${st.availableVersion}: ${st.notes}\nBấm khi rảnh tay để khởi động lại (~2 giây).`
      : `Đã tải xong v${st.availableVersion}. Bấm khi rảnh tay để khởi động lại (~2 giây).`;
    el.updatePill.classList.remove("hidden");
  } else if (st.status === "applying") {
    el.updatePill.textContent = "Đang cập nhật...";
    el.updatePill.disabled = true;
    el.updatePill.classList.remove("hidden");
  } else {
    el.updatePill.classList.add("hidden");
  }
}

if (el.updatePill) {
  el.updatePill.addEventListener("click", async () => {
    el.updatePill.disabled = true;
    el.updatePill.textContent = "Đang cập nhật...";
    await api.applyUpdate();
  });
}

api.onUpdateState((st) => renderWsUpdateState(st));

api.onStreamChunk(({ kind, text }) => {
  if (!liveAssistantEl) return;
  if (kind === "reset") {
    liveRawText = "";
    liveTools = [];
    if (liveStreamCtrl) liveStreamCtrl.reset();
    return;
  }
  if (kind === "thinking") {
    if (liveStreamCtrl) {
      liveStreamCtrl.setStep("Đang suy luận", text || "Sắp xếp ý trả lời");
    } else if (!liveRawText && liveLoaderCtrl) {
      liveLoaderCtrl.setStep("Đang suy luận", text || "Sắp xếp ý trả lời");
    }
    return;
  }
  if (kind === "tool") {
    const clean = text.replace(/^>\s*/, "").trim();
    if (clean) liveTools.push(clean);
    const lbl = TOOL_LABELS[clean] || "Đang xử lý";
    if (liveStreamCtrl) {
      liveStreamCtrl.setStep(lbl, "Đang chạy tác vụ ở nền");
    } else if (!liveRawText && liveLoaderCtrl) {
      liveLoaderCtrl.setStep(lbl, "Đang chạy tác vụ ở nền");
    }
  } else if (kind === "system") {
    if (liveStreamCtrl) {
      liveStreamCtrl.setStep("Đang chuyển kênh AI", "Tự động đổi nguồn dự phòng");
    } else if (!liveRawText && liveLoaderCtrl) {
      liveLoaderCtrl.setStep("Đang chuyển kênh AI", "Tự động đổi nguồn dự phòng");
    }
  } else if (kind === "text") {
    if (liveLoaderCtrl) { liveLoaderCtrl.stop(); liveLoaderCtrl = null; }
    liveRawText += text;
    if (liveStreamCtrl) {
      liveStreamCtrl.pushDelta(text);
    } else {
      liveAssistantEl.innerHTML = window.formatCleanHtml(liveRawText, { streaming: true });
      el.feed.scrollTop = el.feed.scrollHeight;
    }
  }
});

// ===== Init =====
(async () => {
  const init = await api.getInitData();
  uiConfig = init.uiConfig || {};
  el.title.textContent = uiConfig.name || uiConfig.petName || "EduAgent";
  el.modelSelect.value = uiConfig.defaultModel || "";
  el.dot.className = `dot ${init.connected ? "online" : "offline"}`;
  if (init.updateState) renderWsUpdateState(init.updateState);

  if (init.authState && init.authState.tier && init.authState.mode === "cloud") {
    el.tier.textContent = String(init.authState.tier).toUpperCase();
    el.tier.classList.remove("hidden");
  }
  if (init.sessionInfo) {
    updateSessionBadge(init.sessionInfo);
    activeSessionId = init.sessionInfo.sessionId || null;
  }

  renderEmptyState();
  updateWsVoiceIdIndicator(init.voiceProfile || null);
  if (window.TutorUI) {
    if (window.TutorUI.onStateChange) {
      window.TutorUI.onStateChange(() => {
        if (activeWorkspaceView === "tutor") renderTutorClassesSidebar();
      });
    }
    await window.TutorUI.init(init.tutorState || null);
  }
  if (init.initialWorkspaceView === "tutor") {
    switchWorkspaceView("tutor");
  } else {
    syncSidebarChrome();
  }

  if (window.EduTour) {
    window.EduTour.init({
      context: "workspace",
      api,
      initialState: init.tourState || null,
      hooks: {
        prepareStep: (def) => {
          if (def.view === "tutor" && activeWorkspaceView !== "tutor") {
            switchWorkspaceView("tutor");
          } else if (def.view === "chat" && activeWorkspaceView !== "chat") {
            switchWorkspaceView("chat");
          }
          if (def.id === "ws-deliverables" && el.filesPanel) {
            el.filesPanel.classList.remove("hidden");
          }
        },
        onNextAction: (def) => {
          if (def.id === "ws-mode-tutor") {
            switchWorkspaceView("tutor");
          }
        },
      },
    });
  }

  await Promise.all([loadSessions({ autoOpenCurrent: true }), loadDeliverables()]);
  if (window.EduTour) window.EduTour.refresh();
})();
