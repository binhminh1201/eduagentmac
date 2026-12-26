/**
 * Ultra-Minimal AI-First Classroom Controller
 * Left: Conversational Bé Cú Agent (creates/updates classes, adds students, assigns homework, answers questions, triggers AI grading).
 * Right: Visual Canvas (only what eyes MUST see: Student QR links & Photo/Draft Approval).
 */
(function () {
  "use strict";

  const api = window.teacherPet;
  const QR = window.TutorQR;

  let tutorState = null;
  let activeView = "roster"; // "roster" | "review"
  let selectedClassId = null;
  let selectedAssignmentId = null;
  let selectedSubmissionId = null;
  let selectedPhotoIndex = 0;
  let photoZoom = 1;
  let photoRotation = 0;
  let showClassSummary = false; // On-demand only!
  let aiProgressText = "";
  let photoCache = new Map();
  let toastTimer = null;

  let setupMessages = [];
  let setupAttachedFiles = [];
  let setupSending = false;
  let setupVoice = null;
  let sidebarListeners = [];

  function notifySidebarListeners() {
    const snap = getSidebarState();
    sidebarListeners.forEach((fn) => {
      try { fn(snap); } catch {}
    });
  }

  function getClassStats(classId) {
    if (!tutorState || !classId) return { studentCount: 0, assignmentCount: 0, pendingCount: 0 };
    const students = (tutorState.students || []).filter((s) => s.class_id === classId && s.active !== 0);
    const asns = (tutorState.assignments || []).filter((a) => a.class_id === classId);
    const asnIds = new Set(asns.map((a) => a.id));
    const pendingCount = (tutorState.submissions || []).filter(
      (sub) => (sub.class_id === classId || asnIds.has(sub.assignment_id)) && sub.reviewState !== "approved"
    ).length;
    return {
      studentCount: students.length,
      assignmentCount: asns.length,
      pendingCount,
    };
  }

  function getSidebarState() {
    const classes = ((tutorState && tutorState.classes) || []).map((c) => {
      const stats = getClassStats(c.id);
      return {
        ...c,
        ...stats,
      };
    });
    return {
      connected: Boolean(tutorState && tutorState.connected),
      classes,
      selectedClassId,
    };
  }

  const STARTERS = [
    "Mở lớp Toán 5 tối T3 & T5 (18h-19h30) gồm Minh An, Gia Huy, Bảo Ngọc",
    "Giao bài ôn chia số thập phân hạn tối Chủ nhật 20h",
    "Lớp mình còn em nào chưa nộp bài?",
    "Kéo bài mới và chấm nháp giúp cô",
  ];

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${dd}/${mm} ${hh}:${mi}`;
  }

  function showToast(msg) {
    const el = $("tutor-toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  function ensureSelections() {
    if (!tutorState) return;
    const classes = tutorState.classes || [];
    if (!classes.some((c) => c.id === selectedClassId)) {
      selectedClassId = classes[0] ? classes[0].id : null;
    }

    const classAsns = (tutorState.assignments || []).filter((a) => !selectedClassId || a.class_id === selectedClassId);
    if (!classAsns.some((a) => a.id === selectedAssignmentId)) {
      selectedAssignmentId = classAsns[0] ? classAsns[0].id : null;
    }

    const asnSubs = (tutorState.submissions || []).filter((s) => s.assignment_id === selectedAssignmentId);
    if (!asnSubs.some((s) => s.id === selectedSubmissionId)) {
      selectedSubmissionId = asnSubs[0] ? asnSubs[0].id : null;
      selectedPhotoIndex = 0;
      photoZoom = 1;
      photoRotation = 0;
    }
  }

  function renderHeaderState() {
    if (!tutorState) return;
    const totalPending = tutorState.counts ? tutorState.counts.pendingReview : 0;
    const cls = (tutorState.classes || []).find((c) => c.id === selectedClassId) || null;
    const clsStats = cls ? getClassStats(cls.id) : { studentCount: 0, assignmentCount: 0, pendingCount: 0 };

    const globalBadge = $("ws-tutor-badge");
    if (globalBadge) {
      globalBadge.textContent = String(totalPending);
      globalBadge.classList.toggle("hidden", totalPending <= 0);
    }
    const clsRevBadge = $("tutor-review-badge");
    if (clsRevBadge) {
      const revCount = cls ? clsStats.pendingCount : totalPending;
      clsRevBadge.textContent = String(revCount);
      clsRevBadge.classList.toggle("hidden", revCount <= 0);
    }

    const dot = $("tutor-sync-dot");
    if (dot) {
      dot.className = `dot ${tutorState.connected ? "online" : "offline"}`;
      dot.title = tutorState.connected
        ? (tutorState.sync?.lastSyncAt ? `Đã đồng bộ ${fmtDateTime(tutorState.sync.lastSyncAt)}` : "Đã kết nối Control Plane")
        : "Chưa kết nối Control Plane";
    }

    const banner = $("tutor-banner");
    if (banner) {
      if (!tutorState.connected) {
        banner.className = "tutor-banner";
        banner.textContent = "Chưa kết nối Control Plane — cấu hình Server URL trong Cài đặt Popup.";
        banner.classList.remove("hidden");
      } else if (aiProgressText) {
        banner.className = "tutor-banner ok";
        banner.textContent = aiProgressText;
        banner.classList.remove("hidden");
      } else {
        banner.classList.add("hidden");
      }
    }

    const titleEl = $("canvas-class-title");
    const subEl = $("canvas-class-sub");
    const tabsEl = $("canvas-view-tabs");
    if (titleEl) {
      titleEl.textContent = cls ? cls.name : "Thông tin lớp học";
    }
    if (subEl) {
      const metaBits = cls
        ? [
            [cls.subject, cls.grade].filter(Boolean).join(" "),
            cls.schedule_text,
          ].filter(Boolean)
        : [];
      subEl.textContent = metaBits.join(" · ");
      subEl.classList.toggle("hidden", !metaBits.length);
    }
    if (tabsEl) {
      tabsEl.classList.toggle("hidden", !cls);
    }
  }

  function switchCanvasView(view) {
    activeView = view === "review" ? "review" : "roster";
    document.querySelectorAll("#ws-tutor-shell .tutor-tab").forEach((b) => {
      const act = b.dataset.view === activeView;
      b.classList.toggle("active", act);
      b.setAttribute("aria-selected", act ? "true" : "false");
    });
    $("canvas-roster").classList.toggle("hidden", activeView !== "roster");
    $("canvas-review").classList.toggle("hidden", activeView !== "review");
    renderAll();
  }

  function renderAll() {
    ensureSelections();
    renderHeaderState();
    renderSetupChat();
    notifySidebarListeners();
    if (!tutorState) return;
    if (activeView === "roster") renderRosterView();
    else renderReviewView();
  }

  // ===================== LEFT: CONVERSATIONAL AI AGENT =====================
  function formatActionSummary(act) {
    if (!act || !act.type) return "";
    if (act.type === "create_class") return `Tạo lớp "${act.name}"${act.schedule_text ? " · " + act.schedule_text : ""}`;
    if (act.type === "update_class") return `Cập nhật lớp "${act.class_name || act.name || ""}"`;
    if (act.type === "add_students") {
      const names = (act.students || []).map((s) => (typeof s === "string" ? s : s?.display_name || s?.name || "")).filter(Boolean);
      return `+${names.length} học sinh & mã QR (${names.slice(0, 3).join(", ")}${names.length > 3 ? "..." : ""})`;
    }
    if (act.type === "create_assignment") {
      const srcMap = { ai_generate: "AI tự soạn", web_search: "Tìm trên mạng", local_file: "File trong Tủ" };
      const srcLbl = srcMap[act.material_source] ? ` · ${srcMap[act.material_source]}` : "";
      const fmtLbl = act.output_format ? ` (${String(act.output_format).toUpperCase()})` : "";
      return `Giao bài "${act.title}"${srcLbl}${fmtLbl}`;
    }
    if (act.type === "close_assignment") return `${act.reopen ? "Mở lại" : "Đóng"} bài "${act.title || ""}"`;
    if (act.type === "sync_pull") return "Kéo bài nộp mới về máy";
    if (act.type === "grade_assignment") return `AI đọc ảnh viết nháp${act.student_name ? " cho " + act.student_name : ""}`;
    if (act.type === "open_qr") return `Mở mã QR${act.student_name ? " của " + act.student_name : " cả lớp"}`;
    if (act.type === "open_review") return `Mở màn hình duyệt bài${act.student_name ? " của " + act.student_name : ""}`;
    return act.type;
  }

  function applyUiDirective(dir) {
    if (!dir) return;
    if (dir.classId) selectedClassId = dir.classId;
    if (dir.assignmentId) selectedAssignmentId = dir.assignmentId;
    if (dir.submissionId) {
      selectedSubmissionId = dir.submissionId;
      selectedPhotoIndex = 0;
    }
    if (dir.view === "review") {
      switchCanvasView("review");
    } else if (dir.view === "roster") {
      switchCanvasView("roster");
    }
    if (dir.openQrStudentId) {
      openQrModal(dir.openQrStudentId);
    } else if (dir.exportQrClassId) {
      exportSelectedClassQr();
    }
  }

  function autoGrowSetupInput() {
    const ta = $("setup-chat-input");
    if (!ta) return;
    ta.style.height = "auto";
    const next = Math.min(180, Math.max(24, ta.scrollHeight));
    ta.style.height = next + "px";
    ta.style.overflowY = ta.scrollHeight > 180 ? "auto" : "hidden";
  }

  function renderSetupAttached() {
    const bar = $("setup-chat-attached");
    if (!bar) return;
    if (!setupAttachedFiles.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    bar.classList.remove("hidden");
    bar.innerHTML = setupAttachedFiles
      .map((f, idx) =>
        f.previewUrl
          ? `<div class="preview-thumb-card" title="${esc(f.name)}"><img src="${f.previewUrl}" alt="${esc(f.name)}" /><button class="preview-thumb-rm" type="button" data-rm-file="${idx}" aria-label="Gỡ ảnh">×</button></div>`
          : `<span class="preview-file-chip" title="${esc(f.name)}"><span>${esc(f.name)}</span><button type="button" data-rm-file="${idx}" aria-label="Gỡ">×</button></span>`
      )
      .join("");
    bar.querySelectorAll("[data-rm-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.rmFile);
        const item = setupAttachedFiles[idx];
        if (item?.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
        setupAttachedFiles.splice(idx, 1);
        renderSetupAttached();
      });
    });
  }

  function renderSetupChat() {
    const feed = $("setup-chat-feed");
    if (!feed) return;

    if (!setupMessages.length) {
      feed.innerHTML = `
        <div class="setup-welcome">
          <div class="setup-welcome-title">Cần mở lớp, giao bài hay hỏi tình hình lớp — cứ nhắn EduAgent.</div>
          <div class="setup-starters">
            ${STARTERS.map((s, i) => `<button class="setup-starter-btn" type="button" data-starter="${i}">${esc(s)}</button>`).join("")}
          </div>
        </div>
      `;
      feed.querySelectorAll("[data-starter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          $("setup-chat-input").value = STARTERS[Number(btn.dataset.starter)] || "";
          autoGrowSetupInput();
          $("setup-chat-input").focus();
        });
      });
      return;
    }

    feed.innerHTML = "";
    setupMessages.forEach((m, msgIdx) => {
      const box = document.createElement("div");
      box.className = `setup-msg ${m.role}`;

      if (m.loading) {
        if (window.EduLoader) {
          box.innerHTML = window.EduLoader.html({
            label: "Đang xử lý",
            sub: "Trợ lý lớp học đang làm việc",
          });
        } else {
          box.innerHTML = `<div class="ws-loading-row"><span>Đang xử lý...</span></div>`;
        }
        feed.appendChild(box);
        return;
      }

      const p = document.createElement("div");
      if (m.role === "assistant" && window.formatCleanHtml) {
        if (m._streamOnce && window.EduStream) {
          m._streamOnce = false;
          const ctrl = window.EduStream.create({
            container: p,
            scrollContainer: feed,
            startWithLoader: false,
          });
          ctrl.setTarget(m.text || "");
          void ctrl.finish(m.text || "");
        } else {
          p.innerHTML = window.formatCleanHtml(m.text || "");
        }
      } else {
        p.style.whiteSpace = "pre-wrap";
        p.textContent = m.text;
      }
      box.appendChild(p);

      if (m.files && m.files.length) {
        const fw = document.createElement("div");
        fw.className = "ws-msg-files";
        fw.innerHTML = m.files.map((fn) => `<span class="file-chip">${esc(fn)}</span>`).join("");
        box.appendChild(fw);
      }

      if (m.role === "assistant" && m.executed && m.executionReport) {
        const rep = m.executionReport;
        const card = document.createElement("div");
        card.className = "setup-plan-card executed";
        const matButtons = (rep.results || [])
          .filter((r) => r.ok && r.materialFilePath)
          .map(
            (r) =>
              `<button class="tutor-btn subtle" type="button" data-open-mat="${esc(r.materialFilePath)}">Mở đề vừa gửi</button>`
          )
          .join("");
        card.innerHTML = `
          <div class="setup-plan-head">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
            <span>Đã thực hiện</span>
          </div>
          <ul class="setup-plan-list">
            ${(rep.results || []).map((r) => `<li>${r.ok ? esc(r.label) : `<span style="color:var(--fg-danger);">${esc(r.error)}</span>`}</li>`).join("")}
          </ul>
          ${matButtons ? `<div class="tutor-actions">${matButtons}</div>` : ""}
        `;
        card.querySelectorAll("[data-open-mat]").forEach((btn) => {
          btn.addEventListener("click", () => api.openPath(btn.dataset.openMat));
        });
        box.appendChild(card);
      } else if (m.role === "assistant" && Array.isArray(m.clarifyQuestions) && m.clarifyQuestions.length > 0) {
        if (!m.selectedAnswers) m.selectedAnswers = {};
        const card = document.createElement("div");
        card.className = "mcq-card";
        card.innerHTML = m.clarifyQuestions
          .map((q) => {
            const chosen = m.selectedAnswers[q.id] || "";
            return `
              <div class="mcq-q">
                <div class="mcq-q-title">${esc(q.question)}</div>
                <div class="mcq-opts">
                  ${q.options
                    .map(
                      (opt) =>
                        `<button class="mcq-opt ${chosen === opt ? "selected" : ""}" type="button" data-qid="${esc(q.id)}" data-opt="${esc(opt)}" ${m.answered ? "disabled" : ""}>${esc(opt)}</button>`
                    )
                    .join("")}
                </div>
              </div>
            `;
          })
          .join("") +
          (m.answered
            ? `<div style="font-size:11px;color:var(--fg-ok);font-weight:700;">Đã chọn xong</div>`
            : `<div class="tutor-actions"><button class="tutor-btn primary" type="button" data-mcq-submit="${msgIdx}">Xác nhận lựa chọn</button></div>`);

        card.querySelectorAll(".mcq-opt").forEach((btn) => {
          btn.addEventListener("click", () => {
            if (m.answered) return;
            m.selectedAnswers[btn.dataset.qid] = btn.dataset.opt;
            renderSetupChat();
          });
        });

        const submitBtn = card.querySelector("[data-mcq-submit]");
        if (submitBtn) {
          submitBtn.addEventListener("click", () => {
            const summaryParts = m.clarifyQuestions
              .map((q) => {
                const ans = m.selectedAnswers[q.id] || q.options[0];
                return `${q.question} ${ans}`;
              });
            m.answered = true;
            renderSetupChat();
            sendSetupMessage(`Cô chốt: ${summaryParts.join("; ")}. Làm và giao luôn cho cả lớp nhé.`);
          });
        }
        box.appendChild(card);
      } else if (m.role === "assistant" && Array.isArray(m.actions) && m.actions.length > 0 && !m.executed) {
        const card = document.createElement("div");
        card.className = "setup-plan-card proposal";
        card.innerHTML = `
          <div class="setup-plan-head"><span>Đề xuất (chưa chạy)</span></div>
          <ul class="setup-plan-list">${m.actions.map((a) => `<li>${esc(formatActionSummary(a))}</li>`).join("")}</ul>
          <div><button class="tutor-btn primary" type="button" data-run-plan="${msgIdx}">Chốt &amp; Làm ngay</button></div>
        `;
        card.querySelector("[data-run-plan]").addEventListener("click", (e) => runProposedPlan(msgIdx, e.target));
        box.appendChild(card);
      }

      feed.appendChild(box);
    });

    feed.scrollTop = feed.scrollHeight;
  }

  async function runProposedPlan(msgIdx, btnEl) {
    const m = setupMessages[msgIdx];
    if (!m || !m.actions || !m.actions.length || m.executed) return;
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = "Đang làm..."; }
    const rep = await api.tutorSetupExecute(m.actions);
    if (rep && rep.state) tutorState = rep.state;
    m.executed = true;
    m.executionReport = rep;
    if (rep && rep.lastClassId) selectedClassId = rep.lastClassId;
    renderAll();
    if (rep && rep.uiDirective) applyUiDirective(rep.uiDirective);
  }

  async function sendSetupMessage(overrideText = null) {
    if (setupSending) return;
    const inp = $("setup-chat-input");
    const text = overrideText !== null ? String(overrideText).trim() : (inp ? inp.value.trim() : "");
    if (!text && !setupAttachedFiles.length) return;

    const files = setupAttachedFiles.map((f) => f.path);
    const fileNames = setupAttachedFiles.map((f) => f.name);
    const historySnapshot = setupMessages.filter((m) => !m.loading).slice(-10).map((m) => ({ role: m.role, text: m.text }));

    if (overrideText === null && inp) {
      inp.value = "";
      autoGrowSetupInput();
    }
    setupAttachedFiles.forEach((f) => { if (f.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(f.previewUrl); });
    setupAttachedFiles = [];
    renderSetupAttached();

    setupMessages.push({ role: "user", text: text || "Xem file đính kèm giúp cô.", files: fileNames });
    setupMessages.push({ role: "assistant", loading: true });
    setupSending = true;
    $("btn-setup-send").disabled = true;
    renderSetupChat();

    const autoExec = Boolean($("setup-auto-exec") ? $("setup-auto-exec").checked : true);
    const res = await api.tutorSetupChat({ message: text, history: historySnapshot, files, autoExecute: autoExec });

    setupSending = false;
    $("btn-setup-send").disabled = false;
    if (setupMessages.length && setupMessages[setupMessages.length - 1].loading) setupMessages.pop();

    if (!res || !res.ok) {
      setupMessages.push({ role: "assistant", text: (res && res.error) || "Chưa kết nối được AI.", _streamOnce: true });
      renderSetupChat();
      return;
    }

    if (res.state) tutorState = res.state;
    if (res.executed && res.executionReport && res.executionReport.lastClassId) {
      selectedClassId = res.executionReport.lastClassId;
    }

    setupMessages.push({
      role: "assistant",
      text: res.reply,
      clarifyQuestions: res.clarifyQuestions || [],
      actions: res.actions || [],
      executed: Boolean(res.executed),
      executionReport: res.executionReport || null,
      _streamOnce: true,
    });

    renderAll();
    if (res.executed && res.executionReport && res.executionReport.uiDirective) {
      applyUiDirective(res.executionReport.uiDirective);
    }
  }

  // ===================== RIGHT CANVAS 1: CLEAN ROSTER & QR =====================
  function promptCreateClass() {
    const inp = $("setup-chat-input");
    if (!inp) return;
    if (!inp.value.trim()) {
      inp.value = "Mở lớp ";
      autoGrowSetupInput();
    }
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
  }

  async function deleteClassById(classId) {
    if (!classId) return false;
    const cls = ((tutorState && tutorState.classes) || []).find((c) => c.id === classId);
    if (!confirm(`Xóa lớp "${cls ? cls.name : "đang chọn"}"?`)) return false;
    const r = await api.tutorDeleteClass(classId);
    if (r?.ok) {
      tutorState = r.state;
      if (selectedClassId === classId) {
        selectedClassId = null;
        selectedAssignmentId = null;
        selectedSubmissionId = null;
      }
      renderAll();
      showToast("Đã xóa lớp học.");
      return true;
    }
    showToast((r && r.error) || "Không xóa được lớp.");
    return false;
  }

  function renderRosterView() {
    const cls = (tutorState.classes || []).find((c) => c.id === selectedClassId);
    const rosterHead = $("roster-head");
    const statsBar = $("roster-stats-bar");
    const list = $("roster-list");
    const asnStrip = $("roster-asn-strip");

    if (!cls) {
      if (rosterHead) rosterHead.classList.add("hidden");
      if (asnStrip) asnStrip.classList.add("hidden");
      list.innerHTML = `
        <div class="class-empty-card">
          <strong>Chọn hoặc tạo lớp học để xem chi tiết</strong>
          <span>Danh sách học sinh, mã QR nộp bài, bài đã giao và kết quả chấm nháp của từng lớp sẽ hiển thị tại đây.</span>
          <button id="btn-empty-create-cls" class="tutor-btn primary" type="button">+ Mở lớp học mới</button>
        </div>
      `;
      const btnCreate = $("btn-empty-create-cls");
      if (btnCreate) btnCreate.addEventListener("click", promptCreateClass);
      return;
    }

    const students = (tutorState.students || []).filter((s) => s.class_id === cls.id && s.active !== 0);
    const asns = (tutorState.assignments || []).filter((a) => a.class_id === cls.id);
    const stats = getClassStats(cls.id);

    if (rosterHead) rosterHead.classList.remove("hidden");
    if (statsBar) {
      const pills = [
        `<span class="tp-pill neutral">${students.length} học sinh</span>`,
        `<span class="tp-pill neutral">${asns.length} bài tập</span>`,
      ];
      if (stats.pendingCount > 0) {
        pills.push(`<span class="tp-pill warn">${stats.pendingCount} bài chờ duyệt</span>`);
      }
      statsBar.innerHTML = pills.join("");
    }

    if (!students.length) {
      list.innerHTML = `<div class="minimal-empty">Lớp <strong>${esc(cls.name)}</strong> chưa có học sinh. Nhắn tên các em cho Trợ lý lớp học để tạo link &amp; mã QR.</div>`;
    } else {
      list.innerHTML = students
        .map((s) => {
          const subCnt = (tutorState.submissions || []).filter((sub) => sub.student_id === s.id).length;
          return `
            <div class="roster-row">
              <div>
                <div class="roster-name">${esc(s.display_name)}</div>
                <div class="roster-sub">${esc([s.parent_label, subCnt ? `${subCnt} bài đã nộp` : "Chưa có bài nộp"].filter(Boolean).join(" · "))}</div>
              </div>
              <div class="tutor-actions">
                <button class="tutor-btn primary" type="button" data-qr-stu="${esc(s.id)}">QR</button>
                <button class="tutor-btn" type="button" data-copy-stu="${esc(s.id)}">Link</button>
                <button class="tutor-icon-btn" type="button" data-rot-stu="${esc(s.id)}" aria-label="Đổi mã QR" title="Đổi mã QR mới">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                </button>
              </div>
            </div>
          `;
        })
        .join("");

      list.querySelectorAll("[data-qr-stu]").forEach((b) => b.addEventListener("click", () => openQrModal(b.dataset.qrStu)));
      list.querySelectorAll("[data-copy-stu]").forEach((b) =>
        b.addEventListener("click", async () => {
          const stu = students.find((x) => x.id === b.dataset.copyStu);
          if (!stu?.portal_url) return showToast("Chưa có Server URL.");
          await navigator.clipboard.writeText(stu.portal_url);
          showToast(`Đã chép link của ${stu.display_name}`);
        })
      );
      list.querySelectorAll("[data-rot-stu]").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!confirm("Đổi mã QR mới (hủy link cũ)?")) return;
          const r = await api.tutorRotateStudentToken(b.dataset.rotStu);
          if (r?.ok) { tutorState = r.state; renderAll(); showToast("Đã cấp mã QR mới."); }
        })
      );
    }

    // Compact bottom strip of assignments for this class (click to jump straight to Review)
    const topAsns = asns.slice(0, 8);
    if (!topAsns.length) {
      asnStrip.classList.add("hidden");
    } else {
      asnStrip.classList.remove("hidden");
      asnStrip.innerHTML =
        `<div class="roster-asn-label">Bài đã giao của lớp (${asns.length})</div>` +
        topAsns
          .map((a) => {
            const sum = (tutorState.classSummaries || {})[a.id];
            const prog = sum ? `${sum.submittedCount}/${sum.totalStudents}` : "";
            return `<button class="asn-chip-btn" type="button" data-open-asn="${esc(a.id)}"><span>${esc(a.title)}</span>${prog ? `<span class="tp-pill neutral">${prog}</span>` : ""}</button>`;
          })
          .join("");
      asnStrip.querySelectorAll("[data-open-asn]").forEach((b) => {
        b.addEventListener("click", () => {
          selectedAssignmentId = b.dataset.openAsn;
          selectedSubmissionId = null;
          switchCanvasView("review");
        });
      });
    }
  }

  function openQrModal(studentId) {
    const stu = (tutorState.students || []).find((s) => s.id === studentId);
    if (!stu?.portal_url) return showToast("Chưa có link học sinh.");
    const cls = (tutorState.classes || []).find((c) => c.id === stu.class_id);
    $("qr-modal-name").textContent = stu.display_name;
    $("qr-modal-sub").textContent = cls ? cls.name : "";
    $("qr-modal-url").textContent = stu.portal_url;
    $("qr-modal-host").innerHTML = QR.toSvg(stu.portal_url, { size: 200, margin: 4 });
    $("tutor-qr-modal").classList.remove("hidden");
  }

  async function exportSelectedClassQr() {
    if (!selectedClassId) return showToast("Chưa chọn lớp.");
    const students = (tutorState.students || []).filter((s) => s.class_id === selectedClassId && s.active !== 0);
    if (!students.length) return showToast("Lớp chưa có học sinh.");
    const cards = students.map((s) => ({
      displayName: s.display_name,
      parentLabel: s.parent_label || "",
      portalUrl: s.portal_url,
      svg: QR.toSvg(s.portal_url, { size: 170, margin: 4 }),
    }));
    const r = await api.tutorExportQrSheet({ classId: selectedClassId, cards });
    if (r?.ok) showToast(`Đã xuất ${r.filename}`);
  }

  // ===================== RIGHT CANVAS 2: PHOTO + DRAFT APPROVAL =====================
  async function renderReviewView() {
    const classAsns = (tutorState.assignments || []).filter((a) => !selectedClassId || a.class_id === selectedClassId);
    const asnSel = $("rev-asn-select");
    asnSel.innerHTML = classAsns.length
      ? classAsns.map((a) => `<option value="${esc(a.id)}">${esc(a.title)}</option>`).join("")
      : `<option value="">Chưa có bài giao</option>`;
    if (selectedAssignmentId && classAsns.some((a) => a.id === selectedAssignmentId)) asnSel.value = selectedAssignmentId;

    const batchBtn = $("btn-ai-grade-batch");
    batchBtn.disabled = Boolean(tutorState.aiRunning || !selectedAssignmentId);
    $("btn-ai-grade-batch-lbl").textContent = tutorState.aiRunning ? "Đang chấm..." : "AI chấm";

    // On-demand Class Summary
    const sumBox = $("rev-summary-box");
    const summary = selectedAssignmentId ? (tutorState.classSummaries || {})[selectedAssignmentId] : null;
    if (!summary || !showClassSummary) {
      sumBox.classList.add("hidden");
    } else {
      sumBox.classList.remove("hidden");
      $("rev-summary-stats").innerHTML = `
        <span class="tp-pill warn">Nộp ${summary.submittedCount}/${summary.totalStudents}</span>
        <span class="tp-pill draft">Nháp ${summary.draftedCount}</span>
        <span class="tp-pill ok">Duyệt ${summary.approvedCount}</span>
      `;
      const noteEl = $("rev-summary-note");
      if (summary.aiClassNote) { noteEl.textContent = summary.aiClassNote; noteEl.classList.remove("hidden"); }
      else noteEl.classList.add("hidden");

      $("rev-summary-tbody").innerHTML = (summary.rows || [])
        .map((r) => {
          const stCls = r.status === "approved" ? "ok" : (r.status === "drafted" ? "draft" : (r.status === "missing" ? "danger" : "warn"));
          return `
            <tr data-sum-sub="${esc(r.submissionId || "")}" style="${r.submissionId ? "cursor:pointer;" : ""}">
              <td><strong>${esc(r.studentName)}</strong></td>
              <td><span class="tp-pill ${stCls}">${esc(r.statusLabel)}</span></td>
              <td>${esc(r.level || "—")}</td>
              <td>${esc(r.mistakesSummary || "—")}</td>
            </tr>
          `;
        })
        .join("");
      $("rev-summary-tbody").querySelectorAll("tr[data-sum-sub]").forEach((tr) => {
        if (!tr.dataset.sumSub) return;
        tr.addEventListener("click", () => {
          selectedSubmissionId = tr.dataset.sumSub;
          selectedPhotoIndex = 0;
          renderReviewView();
        });
      });
    }

    const subs = (tutorState.submissions || []).filter((s) => s.assignment_id === selectedAssignmentId);
    const pillsEl = $("rev-queue-pills");
    pillsEl.innerHTML = subs
      .map((s) => {
        const dotCls = s.reviewState === "approved" ? "ok" : (s.reviewState === "drafted" ? "draft" : "warn");
        return `<button class="queue-pill ${s.id === selectedSubmissionId ? "active" : ""}" type="button" data-rev-sub="${esc(s.id)}"><span class="queue-dot ${dotCls}"></span><span>${esc(s.student_name)}</span></button>`;
      })
      .join("");
    pillsEl.querySelectorAll("[data-rev-sub]").forEach((b) => {
      b.addEventListener("click", () => {
        selectedSubmissionId = b.dataset.revSub;
        selectedPhotoIndex = 0;
        photoZoom = 1;
        photoRotation = 0;
        renderReviewView();
      });
    });

    const sub = subs.find((s) => s.id === selectedSubmissionId);
    if (!sub) {
      $("rev-empty-state").classList.remove("hidden");
      $("rev-split").classList.add("hidden");
      return;
    }

    $("rev-empty-state").classList.add("hidden");
    $("rev-split").classList.remove("hidden");

    const files = sub.localFiles || [];
    if (selectedPhotoIndex >= files.length) selectedPhotoIndex = 0;
    $("rev-photo-thumbs").innerHTML = files
      .map((_, idx) => `<button class="photo-thumb-btn ${idx === selectedPhotoIndex ? "active" : ""}" type="button" data-photo-idx="${idx}">Trang ${idx + 1}</button>`)
      .join("");
    $("rev-photo-thumbs").querySelectorAll("[data-photo-idx]").forEach((b) => {
      b.addEventListener("click", () => {
        selectedPhotoIndex = Number(b.dataset.photoIdx);
        photoZoom = 1;
        photoRotation = 0;
        renderCurrentPhoto(sub);
      });
    });
    await renderCurrentPhoto(sub);

    const gate = $("rev-gate-banner");
    if (sub.reviewState === "approved") {
      gate.className = "gate-banner approved";
      gate.textContent = `Đã duyệt & gửi lúc ${fmtDateTime(sub.feedback_published_at)}`;
    } else if (sub.reviewState === "drafted") {
      gate.className = "gate-banner draft";
      gate.textContent = "Bản nháp tại máy — chưa gửi về điện thoại";
    } else {
      gate.className = "gate-banner pulled";
      gate.textContent = "Chờ chấm — bấm AI nháp hoặc gõ lời phê rồi Duyệt";
    }

    const noteBox = $("rev-student-note");
    if (sub.student_note) { noteBox.textContent = `Học sinh nhắn: "${sub.student_note}"`; noteBox.classList.remove("hidden"); }
    else noteBox.classList.add("hidden");

    const insightBox = $("rev-ai-insight");
    if (sub.aiDraft) {
      const d = sub.aiDraft;
      const bits = [];
      if (d.strengths?.length) bits.push(`<div><strong>Tốt:</strong> ${esc(d.strengths.join("; "))}</div>`);
      if (d.mistakes?.length) bits.push(`<div><strong>Sửa:</strong> ${esc(d.mistakes.join("; "))}</div>`);
      if (d.progressNote) bits.push(`<div><strong>Tiến bộ:</strong> ${esc(d.progressNote)}</div>`);
      insightBox.innerHTML = bits.join("") || esc(d.workSummary || "");
      insightBox.classList.toggle("hidden", !insightBox.innerHTML);
    } else {
      insightBox.classList.add("hidden");
    }

    const curLevel = sub.draftFeedbackLevel || sub.approvedFeedbackLevel || sub.aiDraft?.level || "";
    document.querySelectorAll(".level-chip").forEach((b) => b.classList.toggle("active", b.dataset.level === curLevel));

    const ta = $("rev-feedback-input");
    const desired = sub.draftFeedbackText || sub.approvedFeedbackText || sub.aiDraft?.draftFeedback || "";
    if (ta.dataset.boundSub !== sub.id || ta.dataset.boundGen !== String(sub.aiDraft?.generatedAt || "")) {
      ta.value = desired;
      ta.dataset.boundSub = sub.id;
      ta.dataset.boundGen = String(sub.aiDraft?.generatedAt || "");
    }

    $("btn-rev-approve-lbl").textContent = sub.reviewState === "approved" ? "Gửi lại" : "Duyệt & Gửi";
    $("btn-rev-retract").classList.toggle("hidden", sub.reviewState !== "approved");

    const hist = (await api.tutorGetStudentHistory(sub.student_id, sub.id)) || [];
    $("rev-history-count").textContent = String(hist.length);
    $("rev-history-list").innerHTML = hist.length
      ? hist.map((h) => `<div class="history-entry"><strong>${esc(h.assignmentTitle)}</strong> (${esc(h.level || "—")}): ${esc(h.feedback || "")}</div>`).join("")
      : `<div style="margin-top:4px;color:var(--fg-muted-aa);">Chưa có lịch sử trước đó.</div>`;
  }

  async function renderCurrentPhoto(sub) {
    const stage = $("rev-photo-stage");
    const cur = (sub.localFiles || [])[selectedPhotoIndex];
    if (!cur?.localPath) {
      stage.innerHTML = `<div style="color:#d6b8b0;font-size:12px;">Chưa có ảnh trên PC.</div>`;
      return;
    }
    let dataUrl = photoCache.get(cur.localPath);
    if (!dataUrl) {
      const r = await api.tutorReadImage(cur.localPath);
      if (!r?.ok) { stage.innerHTML = `<div style="color:#fca5a5;font-size:12px;">Không mở được ảnh.</div>`; return; }
      dataUrl = r.dataUrl;
      if (photoCache.size > 24) photoCache.clear();
      photoCache.set(cur.localPath, dataUrl);
    }
    stage.innerHTML = `<img id="rev-photo-img" src="${dataUrl}" alt="${esc(cur.filename)}" style="transform: scale(${photoZoom}) rotate(${photoRotation}deg);" />`;
    $("rev-photo-zoom-lbl").textContent = `${Math.round(photoZoom * 100)}%`;
    document.querySelectorAll(".photo-thumb-btn").forEach((b) => b.classList.toggle("active", Number(b.dataset.photoIdx) === selectedPhotoIndex));
  }

  function applyPhotoTransform() {
    const img = $("rev-photo-img");
    if (img) img.style.transform = `scale(${photoZoom}) rotate(${photoRotation}deg)`;
    $("rev-photo-zoom-lbl").textContent = `${Math.round(photoZoom * 100)}%`;
  }

  function getSelectedLevel() {
    const act = document.querySelector(".level-chip.active");
    return act ? act.dataset.level : "";
  }

  async function syncClassesNow() {
    const r = await api.tutorSyncNow();
    if (r?.state) tutorState = r.state;
    renderAll();
    showToast(r?.ok ? (r.pulledCount > 0 ? `Kéo về ${r.pulledCount} bài mới.` : "Đã đồng bộ danh sách lớp.") : (r?.error || "Lỗi đồng bộ."));
    return r;
  }

  // ===================== Event Bindings =====================
  function bindEvents() {
    document.querySelectorAll("#ws-tutor-shell .tutor-tab").forEach((b) => {
      b.addEventListener("click", () => switchCanvasView(b.dataset.view));
    });

    $("btn-tutor-sync").addEventListener("click", () => void syncClassesNow());

    $("btn-tutor-open-folder").addEventListener("click", () => api.tutorOpenFolder());
    $("btn-export-class-qr").addEventListener("click", exportSelectedClassQr);
    $("btn-delete-class").addEventListener("click", () => void deleteClassById(selectedClassId));

    // AI Chat Controls
    $("btn-setup-send").addEventListener("click", () => sendSetupMessage());
    $("setup-chat-input").addEventListener("input", autoGrowSetupInput);
    $("setup-chat-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendSetupMessage(); }
    });
    $("setup-chat-input").addEventListener("paste", (e) => {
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
              setupAttachedFiles.push({ name: res.name, path: res.path, previewUrl: reader.result });
              renderSetupAttached();
            }
          };
          reader.readAsDataURL(blob);
        }
      }
    });
    $("btn-setup-reset").addEventListener("click", () => {
      if (setupSending) return;
      setupMessages = [];
      setupAttachedFiles.forEach((f) => { if (f.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(f.previewUrl); });
      setupAttachedFiles = [];
      renderSetupAttached();
      renderSetupChat();
    });
    $("btn-setup-attach").addEventListener("click", () => $("setup-file-picker").click());
    $("setup-file-picker").addEventListener("change", (e) => {
      for (const f of e.target.files || []) {
        const p = api.getPathForFile(f);
        if (p && !setupAttachedFiles.some((x) => x.path === p)) {
          const isImg = (f.type && f.type.startsWith("image/")) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || p);
          const previewUrl = isImg && f instanceof Blob ? URL.createObjectURL(f) : null;
          setupAttachedFiles.push({ name: f.name, path: p, previewUrl });
        }
      }
      e.target.value = "";
      renderSetupAttached();
    });
    if (window.VoiceCapture && $("btn-setup-mic")) {
      let setupVoiceBase = "";
      setupVoice = new window.VoiceCapture({
        livePreview: true,
        previewIntervalMs: 520,
        onPartial: (t) => {
          const inp = $("setup-chat-input");
          inp.value = setupVoiceBase ? `${setupVoiceBase} ${t}` : t;
          autoGrowSetupInput();
        },
        onResult: (t) => {
          const inp = $("setup-chat-input");
          inp.value = setupVoiceBase ? `${setupVoiceBase} ${t}` : t;
          setupVoiceBase = "";
          autoGrowSetupInput();
          inp.focus();
        },
        onStateChange: (st) => {
          $("btn-setup-mic").classList.toggle("recording", st === "recording");
          if (st === "recording") setupVoiceBase = ($("setup-chat-input").value || "").trim();
        },
      });
      $("btn-setup-mic").addEventListener("click", () => setupVoice.toggle());
    }

    // QR Modal
    $("btn-qr-close").addEventListener("click", () => $("tutor-qr-modal").classList.add("hidden"));
    $("tutor-qr-modal").addEventListener("click", (e) => { if (e.target.id === "tutor-qr-modal") $("tutor-qr-modal").classList.add("hidden"); });
    $("btn-qr-copy-link").addEventListener("click", async () => {
      await navigator.clipboard.writeText($("qr-modal-url").textContent.trim());
      showToast("Đã chép link.");
    });
    $("btn-qr-download").addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = QR.toDataUrl($("qr-modal-url").textContent.trim(), { size: 360, margin: 4 });
      a.download = `QR_${($("qr-modal-name").textContent.trim() || "hs").replace(/\s+/g, "_")}.png`;
      a.click();
    });

    // Review Controls
    $("rev-asn-select").addEventListener("change", (e) => {
      selectedAssignmentId = e.target.value;
      selectedSubmissionId = null;
      renderReviewView();
    });
    $("btn-toggle-summary").addEventListener("click", () => { showClassSummary = !showClassSummary; renderReviewView(); });
    $("btn-ai-grade-batch").addEventListener("click", async () => {
      if (!selectedAssignmentId) return;
      aiProgressText = "AI đang đọc ảnh bài nộp...";
      renderHeaderState();
      const r = await api.tutorAnalyzeAssignment(selectedAssignmentId, { onlyUndrafted: true });
      aiProgressText = "";
      if (r?.state) tutorState = r.state;
      renderAll();
      showToast(r?.ok ? `Đã viết nháp ${r.processed} bài (chờ cô duyệt).` : (r?.error || "Lỗi chấm bài."));
    });

    $("btn-photo-zoom-in").addEventListener("click", () => { photoZoom = Math.min(3, +(photoZoom + 0.25).toFixed(2)); applyPhotoTransform(); });
    $("btn-photo-zoom-out").addEventListener("click", () => { photoZoom = Math.max(0.5, +(photoZoom - 0.25).toFixed(2)); applyPhotoTransform(); });
    $("btn-photo-rotate").addEventListener("click", () => { photoRotation = (photoRotation + 90) % 360; applyPhotoTransform(); });
    $("btn-photo-open").addEventListener("click", () => {
      const sub = (tutorState.submissions || []).find((s) => s.id === selectedSubmissionId);
      const f = sub?.localFiles?.[selectedPhotoIndex];
      if (f?.localPath) api.openPath(f.localPath);
    });

    document.querySelectorAll(".level-chip").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll(".level-chip").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
      });
    });

    $("btn-rev-ai-one").addEventListener("click", async () => {
      if (!selectedSubmissionId) return;
      $("btn-rev-ai-one").disabled = true;
      $("btn-rev-ai-one-lbl").textContent = "Đang đọc...";
      const r = await api.tutorAnalyzeSubmission(selectedSubmissionId);
      $("btn-rev-ai-one").disabled = false;
      $("btn-rev-ai-one-lbl").textContent = "AI nháp";
      if (r?.ok) { tutorState = r.state; $("rev-feedback-input").dataset.boundGen = ""; renderAll(); showToast("Đã tạo nháp tại máy."); }
      else showToast(r?.error || "Chưa đọc được ảnh.");
    });

    $("btn-rev-save-draft").addEventListener("click", async () => {
      if (!selectedSubmissionId) return;
      const r = await api.tutorSaveDraft(selectedSubmissionId, { feedbackText: $("rev-feedback-input").value, feedbackLevel: getSelectedLevel() });
      if (r?.ok) { tutorState = r.state; renderAll(); showToast("Đã lưu nháp."); }
    });

    $("btn-rev-approve").addEventListener("click", async () => {
      if (!selectedSubmissionId) return;
      const text = $("rev-feedback-input").value.trim();
      if (!text) return showToast("Nhập lời phê trước khi Duyệt.");
      $("btn-rev-approve").disabled = true;
      const r = await api.tutorApproveFeedback(selectedSubmissionId, { feedbackText: text, feedbackLevel: getSelectedLevel() });
      $("btn-rev-approve").disabled = false;
      if (r?.ok) { tutorState = r.state; renderAll(); showToast("Đã duyệt & gửi về điện thoại học sinh."); }
      else showToast(r?.error || "Không gửi được.");
    });

    $("btn-rev-retract").addEventListener("click", async () => {
      if (!selectedSubmissionId || !confirm("Thu hồi nhận xét khỏi điện thoại học sinh?")) return;
      const r = await api.tutorRetractFeedback(selectedSubmissionId);
      if (r?.ok) { tutorState = r.state; renderAll(); showToast("Đã thu hồi."); }
    });

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") $("tutor-qr-modal").classList.add("hidden");
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && activeView === "review" && selectedSubmissionId) {
        e.preventDefault();
        $("btn-rev-save-draft").click();
      }
    });
  }

  api.onTutorUpdated((st) => { if (st) { tutorState = st; renderAll(); } });
  api.onTutorAiProgress((p) => {
    aiProgressText = !p || p.done ? "" : `AI đang đọc (${p.current}/${p.total}): ${p.studentName}...`;
    renderHeaderState();
  });
  api.onTutorNewSubmissions((e) => { if (e?.count > 0) showToast(`Kéo về ${e.count} bài nộp mới.`); });

  let tutorInitialized = false;

  window.TutorUI = {
    async init(initialState) {
      if (!tutorInitialized) {
        tutorInitialized = true;
        bindEvents();
      }
      tutorState = initialState || (await api.tutorGetState());
      renderAll();
    },
    async onShow() {
      if (!tutorInitialized) {
        await this.init(null);
      } else {
        renderAll();
      }
      if (tutorState?.connected && !tutorState.syncing) void api.tutorSyncNow();
    },
    getSidebarState,
    onStateChange(cb) {
      if (typeof cb === "function" && !sidebarListeners.includes(cb)) {
        sidebarListeners.push(cb);
      }
    },
    selectClass(classId) {
      if (!classId || classId === selectedClassId) return;
      selectedClassId = classId;
      selectedAssignmentId = null;
      selectedSubmissionId = null;
      renderAll();
    },
    deleteClass: deleteClassById,
    promptCreateClass,
    syncNow: syncClassesNow,
  };
})();
