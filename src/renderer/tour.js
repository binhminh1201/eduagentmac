/* EduAgent 10-Step Interactive Spotlight Tour Engine
 * Shared by popup.html (Steps 1–6) and workspace.html (Steps 7–10).
 * "Nút nào sáng bấm ấy": target cutout stays live & clickable; clicking the lit button
 * performs safe UI transitions and advances cleanly without deadlock or wasted quota.
 */
(function () {
  const STEPS = [
    // ===== CHẶNG 1: POPUP GỌN (BƯỚC 1–6) =====
    {
      id: "popup-chat",
      window: "popup",
      selector: ".input-row",
      padding: 4,
      preferredPlace: "top",
      title: "Gõ yêu cầu cho trợ lý",
      body: "Nhập bất cứ việc gì — soạn giáo án CV 2345, phiếu bài tập có dòng kẻ hay nhận xét Thông tư 27 — rồi nhấn Enter.",
      hint: "Bấm vào khung sáng hoặc nhấn Tiếp →",
      allowNativeClick: false,
      nextLabel: "Tiếp →",
    },
    {
      id: "popup-mic",
      window: "popup",
      selector: "#btn-mic",
      padding: 5,
      preferredPlace: "top",
      title: "Nói tiếng Việt không cần gõ",
      body: "Bấm nút micro này (hoặc giữ chuột phải vào con Pet / bấm Alt+V) để đọc yêu cầu bằng giọng nói. Chạy hoàn toàn offline.",
      hint: "Bấm nút micro đang sáng để đi tiếp",
      allowNativeClick: false,
      nextLabel: "Tiếp →",
    },
    {
      id: "popup-screen-qa",
      window: "popup",
      selector: "#btn-screen-qa",
      padding: 5,
      preferredPlace: "bottom",
      title: "Hỏi nhanh nội dung màn hình",
      body: "Đang mở đề thi, PDF hay trang web khó hiểu? Bấm biểu tượng mắt (hoặc Alt+S), trợ lý tự xem màn hình và tóm tắt ngay.",
      hint: "Bấm nút mắt đang sáng để đi tiếp",
      allowNativeClick: false,
      nextLabel: "Tiếp →",
    },
    {
      id: "popup-classroom",
      window: "popup",
      selector: "#btn-classroom",
      padding: 5,
      preferredPlace: "bottom",
      title: "Công cụ dạy học trên lớp",
      body: "Đồng hồ đếm giờ, quay số gọi học sinh và đọc phát âm tiếng Anh offline nằm gọn trong nút này.",
      hint: "Bấm nút sáng để mở xem thử ngay!",
      allowNativeClick: true,
      nextLabel: "Xem thử →",
    },
    {
      id: "popup-tidy",
      window: "popup",
      selector: "#btn-desk-tidy",
      padding: 5,
      preferredPlace: "bottom",
      title: "Tủ 3 ngăn & Dọn gọn file",
      body: "Mở Tủ tài liệu (Gốc – Nháp – Thành phẩm) và quét gom file giáo án lẻ ngoài Desktop vào 1 chỗ mà không xóa file gốc.",
      hint: "Bấm nút thư mục đang sáng để mở Tủ!",
      allowNativeClick: true,
      nextLabel: "Mở Tủ →",
    },
    {
      id: "popup-expand-workspace",
      window: "popup",
      selector: "#btn-open-opencode",
      padding: 5,
      preferredPlace: "bottom",
      title: "Mở rộng sang Không gian làm việc",
      body: "Cần màn hình rộng để soạn giáo án dài, xem lịch sử hội thoại và quản lý Lớp học? Bấm nút này để mở cửa sổ đầy đủ!",
      hint: "Bấm nút đang sáng để mở rộng ngay!",
      allowNativeClick: true,
      nextLabel: "Mở rộng →",
    },

    // ===== CHẶNG 2: KHÔNG GIAN LÀM VIỆC & LỚP HỌC (BƯỚC 7–10) =====
    {
      id: "ws-attach",
      window: "workspace",
      view: "chat",
      selector: "#ws-btn-attach",
      padding: 6,
      preferredPlace: "top",
      title: "Đính kèm tài liệu & dán ảnh",
      body: "Bấm kẹp giấy — hoặc kéo thả Word, Excel, PDF / dán ảnh Ctrl+V trực tiếp vào khung chat. File gốc luôn được giữ nguyên.",
      hint: "Bấm nút kẹp giấy đang sáng để đi tiếp",
      allowNativeClick: false,
      nextLabel: "Tiếp →",
    },
    {
      id: "ws-deliverables",
      window: "workspace",
      view: "chat",
      selector: "#ws-files-panel",
      padding: 4,
      preferredPlace: "left",
      title: "Cột Thành phẩm & 3 ngăn",
      body: "Mọi giáo án, phiếu bài tập, slide AI làm xong đều hiện tại đây. Bấm để mở hoặc kéo thẳng file sang Zalo gửi phụ huynh.",
      hint: "Bấm vào cột sáng hoặc nhấn Tiếp →",
      allowNativeClick: false,
      nextLabel: "Tiếp →",
    },
    {
      id: "ws-mode-tutor",
      window: "workspace",
      view: "chat",
      selector: "#ws-mode-tutor",
      padding: 5,
      preferredPlace: "right",
      title: "Chuyển sang Lớp học",
      body: "Danh sách lớp hiển thị gọn ở cột trái, nội dung chi tiết từng lớp, mã QR nộp bài và chấm nháp AI nằm ở cột phải.",
      hint: "Bấm nút Lớp học đang sáng!",
      allowNativeClick: true,
      nextLabel: "Mở Lớp học →",
    },
    {
      id: "ws-tutor-chat",
      window: "workspace",
      view: "tutor",
      selector: ".setup-composer-dock",
      padding: 5,
      preferredPlace: "top",
      title: "Quản lý lớp chỉ bằng 1 câu nhắn",
      body: "Nhắn thử: \"Mở lớp Toán 5, 5 bạn...\" — AI tự lập lớp. Sau đó qua cột bên phải bấm In phiếu QR và Duyệt & Gửi nhận xét!",
      hint: "Bấm Hoàn tất để bắt đầu sử dụng!",
      allowNativeClick: false,
      nextLabel: "Hoàn tất ✓",
    },
  ];

  const state = {
    context: null, // "popup" | "workspace"
    api: null,
    hooks: {},
    tour: { active: false, step: 0, total: STEPS.length },
    mounted: false,
    root: null,
    scrims: {},
    ring: null,
    card: null,
    arrow: null,
    badge: null,
    progressBar: null,
    titleEl: null,
    bodyEl: null,
    hintEl: null,
    btnPrev: null,
    btnNext: null,
    btnSkip: null,
    activeTargetEl: null,
    repositionTimer: null,
    advancing: false,
  };

  function ensureDom() {
    if (state.mounted) return;
    const root = document.createElement("div");
    root.id = "edu-tour-root";
    root.className = "edu-tour-root hidden";
    root.innerHTML = `
      <div class="edu-tour-scrim" data-q="top"></div>
      <div class="edu-tour-scrim" data-q="bottom"></div>
      <div class="edu-tour-scrim" data-q="left"></div>
      <div class="edu-tour-scrim" data-q="right"></div>
      <div class="edu-tour-ring"></div>
      <div class="edu-tour-card ${state.context === "popup" ? "compact" : ""}" role="dialog" aria-modal="true" aria-label="Hướng dẫn nhanh">
        <div class="edu-tour-arrow"></div>
        <div class="edu-tour-head">
          <span class="edu-tour-badge"></span>
          <button type="button" class="edu-tour-skip" title="Đóng hướng dẫn (Esc)">Bỏ qua</button>
        </div>
        <div class="edu-tour-progress"><div class="edu-tour-progress-bar"></div></div>
        <div class="edu-tour-title"></div>
        <div class="edu-tour-body"></div>
        <div class="edu-tour-hint"><span class="edu-tour-hint-dot"></span><span class="edu-tour-hint-text"></span></div>
        <div class="edu-tour-footer">
          <button type="button" class="edu-tour-btn" data-act="prev">← Trước</button>
          <button type="button" class="edu-tour-btn primary" data-act="next">Tiếp →</button>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    state.root = root;
    state.scrims = {
      top: root.querySelector('[data-q="top"]'),
      bottom: root.querySelector('[data-q="bottom"]'),
      left: root.querySelector('[data-q="left"]'),
      right: root.querySelector('[data-q="right"]'),
    };
    state.ring = root.querySelector(".edu-tour-ring");
    state.card = root.querySelector(".edu-tour-card");
    state.arrow = root.querySelector(".edu-tour-arrow");
    state.badge = root.querySelector(".edu-tour-badge");
    state.progressBar = root.querySelector(".edu-tour-progress-bar");
    state.titleEl = root.querySelector(".edu-tour-title");
    state.bodyEl = root.querySelector(".edu-tour-body");
    state.hintEl = root.querySelector(".edu-tour-hint-text");
    state.btnPrev = root.querySelector('[data-act="prev"]');
    state.btnNext = root.querySelector('[data-act="next"]');
    state.btnSkip = root.querySelector(".edu-tour-skip");

    state.btnSkip.addEventListener("click", () => finish(true));
    state.btnPrev.addEventListener("click", () => goPrev());
    state.btnNext.addEventListener("click", () => goNextFromButton());

    // Clicking dimmed area subtly nudges the user toward the glowing target
    Object.values(state.scrims).forEach((scrim) => {
      scrim.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        pulseHint();
      });
    });

    window.addEventListener("resize", () => {
      if (isActiveForThisWindow()) scheduleLayout();
    });

    // Global capture-phase click interceptor when tour is active on this window
    document.addEventListener("click", onDocumentClickCapture, true);
    document.addEventListener("keydown", onKeyDown, true);

    state.mounted = true;
  }

  function pulseHint() {
    if (!state.ring) return;
    state.ring.style.transform = "scale(1.04)";
    setTimeout(() => {
      if (state.ring) state.ring.style.transform = "";
    }, 150);
  }

  function getStepDef(idx = state.tour.step) {
    return STEPS[idx] || null;
  }

  function isActiveForThisWindow() {
    if (!state.tour || !state.tour.active) return false;
    const def = getStepDef();
    if (!def || def.window !== state.context) return false;
    if (typeof state.hooks.canShow === "function" && !state.hooks.canShow()) return false;
    return true;
  }

  function onKeyDown(e) {
    if (!isActiveForThisWindow()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      goNextFromButton();
    } else if (e.key === "ArrowLeft" && state.tour.step > 0) {
      e.preventDefault();
      goPrev();
    }
  }

  function onDocumentClickCapture(e) {
    if (!isActiveForThisWindow()) return;
    if (state.card && state.card.contains(e.target)) return;

    const def = getStepDef();
    const targetEl = state.activeTargetEl;
    if (!def || !targetEl) return;

    if (targetEl === e.target || targetEl.contains(e.target)) {
      if (state.advancing) return;
      if (def.allowNativeClick) {
        // Let the real button action run, then advance step
        state.advancing = true;
        if (typeof state.hooks.onTargetAction === "function") {
          const handled = state.hooks.onTargetAction(def, e);
          if (handled === true) {
            e.preventDefault();
            e.stopImmediatePropagation();
          }
        }
        setTimeout(() => {
          state.advancing = false;
          advanceStep();
        }, def.id === "popup-expand-workspace" ? 40 : 120);
      } else {
        // Safe demo click: prevent calling mic/screenshot/file-picker/AI mid-tour, just advance!
        e.preventDefault();
        e.stopImmediatePropagation();
        advanceStep();
      }
      return;
    }

    // Any stray click outside card and target is blocked
    e.preventDefault();
    e.stopImmediatePropagation();
    pulseHint();
  }

  function goNextFromButton() {
    const def = getStepDef();
    if (!def) return;
    // If the user clicks the Next button on an action step (e.g. "Xem thử →" / "Mở Tủ →"),
    // trigger the same preview hook so they still see the panel open!
    if (def.allowNativeClick && typeof state.hooks.onNextAction === "function") {
      state.hooks.onNextAction(def);
    }
    advanceStep();
  }

  function advanceStep() {
    const nextIdx = state.tour.step + 1;
    if (nextIdx >= STEPS.length) {
      finish(false);
      return;
    }
    if (state.api && state.api.tourSetStep) {
      state.api.tourSetStep(nextIdx);
    }
  }

  function goPrev() {
    const prevIdx = Math.max(0, state.tour.step - 1);
    if (state.api && state.api.tourSetStep) {
      state.api.tourSetStep(prevIdx);
    }
  }

  function finish(skipped) {
    hideOverlay();
    if (typeof state.hooks.onFinish === "function") {
      state.hooks.onFinish({ skipped });
    }
    if (!skipped) {
      showToast("Đã xong hướng dẫn! Có thể xem lại bất cứ lúc nào trong Cài đặt.");
    }
    if (state.api && state.api.tourFinish) {
      state.api.tourFinish({ skipped });
    }
  }

  function showToast(msg) {
    const old = document.querySelector(".edu-tour-toast");
    if (old) old.remove();
    const el = document.createElement("div");
    el.className = "edu-tour-toast";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  function hideOverlay() {
    state.activeTargetEl = null;
    if (state.root) state.root.classList.add("hidden");
  }

  function applyHole(rect) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const top = Math.max(0, Math.round(rect.top));
    const left = Math.max(0, Math.round(rect.left));
    const right = Math.min(vw, Math.round(rect.right));
    const bottom = Math.min(vh, Math.round(rect.bottom));
    const holeW = Math.max(0, right - left);
    const holeH = Math.max(0, bottom - top);

    Object.assign(state.scrims.top.style, {
      top: "0px",
      left: "0px",
      width: `${vw}px`,
      height: `${top}px`,
    });
    Object.assign(state.scrims.bottom.style, {
      top: `${bottom}px`,
      left: "0px",
      width: `${vw}px`,
      height: `${Math.max(0, vh - bottom)}px`,
    });
    Object.assign(state.scrims.left.style, {
      top: `${top}px`,
      left: "0px",
      width: `${left}px`,
      height: `${holeH}px`,
    });
    Object.assign(state.scrims.right.style, {
      top: `${top}px`,
      left: `${right}px`,
      width: `${Math.max(0, vw - right)}px`,
      height: `${holeH}px`,
    });

    Object.assign(state.ring.style, {
      top: `${top}px`,
      left: `${left}px`,
      width: `${holeW}px`,
      height: `${holeH}px`,
      display: holeW > 0 && holeH > 0 ? "block" : "none",
    });
  }

  function positionCard(rect, preferredPlace) {
    const card = state.card;
    const arrow = state.arrow;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 10;
    const gap = 12;

    // Measure card with current content
    card.style.left = "-9999px";
    card.style.top = "0px";
    const cw = card.offsetWidth || 280;
    const ch = card.offsetHeight || 160;

    const spaceBottom = vh - rect.bottom - margin;
    const spaceTop = rect.top - margin;
    const spaceRight = vw - rect.right - margin;
    const spaceLeft = rect.left - margin;

    const order = [preferredPlace, "bottom", "top", "left", "right"].filter(
      (v, i, a) => v && a.indexOf(v) === i
    );

    let chosen = "center";
    for (const p of order) {
      if (p === "bottom" && spaceBottom >= ch + gap) { chosen = "bottom"; break; }
      if (p === "top" && spaceTop >= ch + gap) { chosen = "top"; break; }
      if (p === "left" && spaceLeft >= cw + gap) { chosen = "left"; break; }
      if (p === "right" && spaceRight >= cw + gap) { chosen = "right"; break; }
    }

    // Fallback: pick whichever side has most space
    if (chosen === "center") {
      const best = [
        { p: "bottom", s: spaceBottom - ch },
        { p: "top", s: spaceTop - ch },
        { p: "left", s: spaceLeft - cw },
        { p: "right", s: spaceRight - cw },
      ].sort((a, b) => b.s - a.s)[0];
      chosen = best ? best.p : "bottom";
    }

    let left = margin;
    let top = margin;
    const targetCx = rect.left + rect.width / 2;
    const targetCy = rect.top + rect.height / 2;

    if (chosen === "bottom") {
      top = Math.min(vh - ch - margin, rect.bottom + gap);
      left = Math.max(margin, Math.min(targetCx - cw / 2, vw - cw - margin));
    } else if (chosen === "top") {
      top = Math.max(margin, rect.top - ch - gap);
      left = Math.max(margin, Math.min(targetCx - cw / 2, vw - cw - margin));
    } else if (chosen === "left") {
      left = Math.max(margin, rect.left - cw - gap);
      top = Math.max(margin, Math.min(targetCy - ch / 2, vh - ch - margin));
    } else if (chosen === "right") {
      left = Math.min(vw - cw - margin, rect.right + gap);
      top = Math.max(margin, Math.min(targetCy - ch / 2, vh - ch - margin));
    } else {
      left = Math.max(margin, (vw - cw) / 2);
      top = Math.max(margin, (vh - ch) / 2);
    }

    card.dataset.place = chosen;
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;

    // Position arrow pointing at target center
    arrow.style.left = "";
    arrow.style.top = "";
    if (chosen === "bottom" || chosen === "top") {
      const ax = Math.max(16, Math.min(cw - 24, targetCx - left - 5));
      arrow.style.left = `${Math.round(ax)}px`;
    } else if (chosen === "left" || chosen === "right") {
      const ay = Math.max(16, Math.min(ch - 24, targetCy - top - 5));
      arrow.style.top = `${Math.round(ay)}px`;
    }
  }

  function layoutCurrentStep() {
    if (!isActiveForThisWindow()) {
      hideOverlay();
      return;
    }
    ensureDom();
    const def = getStepDef();
    if (!def) {
      hideOverlay();
      return;
    }

    const targetEl = document.querySelector(def.selector);
    state.activeTargetEl = targetEl;

    const stepNum = state.tour.step + 1;
    const total = STEPS.length;
    state.badge.textContent = `Hướng dẫn ${stepNum}/${total}`;
    state.progressBar.style.width = `${Math.round((stepNum / total) * 100)}%`;
    state.titleEl.textContent = def.title;
    state.bodyEl.textContent = def.body;
    state.hintEl.textContent = def.hint;
    state.btnNext.textContent = def.nextLabel || (stepNum === total ? "Hoàn tất ✓" : "Tiếp →");
    state.btnPrev.classList.toggle("hidden", state.tour.step === 0);

    state.root.classList.remove("hidden");

    let rect;
    if (targetEl && targetEl.offsetParent !== null) {
      const raw = targetEl.getBoundingClientRect();
      const pad = def.padding ?? 4;
      rect = {
        top: Math.max(2, raw.top - pad),
        left: Math.max(2, raw.left - pad),
        right: Math.min(window.innerWidth - 2, raw.right + pad),
        bottom: Math.min(window.innerHeight - 2, raw.bottom + pad),
      };
      rect.width = Math.max(0, rect.right - rect.left);
      rect.height = Math.max(0, rect.bottom - rect.top);
    } else {
      // Fallback centered card if target temporarily hidden
      rect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }

    applyHole(rect);
    positionCard(rect, rect.width > 0 ? def.preferredPlace : "center");
  }

  function scheduleLayout(delay = 35) {
    if (state.repositionTimer) clearTimeout(state.repositionTimer);
    state.repositionTimer = setTimeout(() => {
      state.repositionTimer = null;
      requestAnimationFrame(() => layoutCurrentStep());
    }, delay);
  }

  function applyTourState(nextTour) {
    const prevActive = Boolean(state.tour && state.tour.active);
    state.tour = nextTour && typeof nextTour === "object"
      ? { active: Boolean(nextTour.active), step: Number(nextTour.step) || 0, total: STEPS.length }
      : { active: false, step: 0, total: STEPS.length };

    if (!state.tour.active) {
      hideOverlay();
      if (prevActive && typeof state.hooks.onDeactivate === "function") {
        state.hooks.onDeactivate();
      }
      return;
    }

    const def = getStepDef();
    if (!def || def.window !== state.context) {
      hideOverlay();
      return;
    }

    if (typeof state.hooks.prepareStep === "function") {
      state.hooks.prepareStep(def, state.tour.step);
    }
    scheduleLayout(55);
  }

  window.EduTour = {
    STEPS,
    init({ context, api, hooks = {}, initialState = null }) {
      state.context = context;
      state.api = api;
      state.hooks = hooks;
      if (api && api.onTourState) {
        api.onTourState((st) => applyTourState(st));
      }
      if (initialState) {
        applyTourState(initialState);
      }
    },
    start(step = 0) {
      if (state.api && state.api.tourStart) {
        state.api.tourStart({ step });
      }
    },
    isActive() {
      return isActiveForThisWindow();
    },
    getCurrentStep() {
      return isActiveForThisWindow() ? getStepDef() : null;
    },
    refresh() {
      if (isActiveForThisWindow()) scheduleLayout(25);
    },
    sync(st) {
      applyTourState(st);
    },
  };
})();
