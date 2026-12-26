// Clean human-friendly HTML formatter for Popup, Workspace, Tutor & On-Screen modes
// Supports live progressive streaming ({ streaming: true }) with zero raw markdown flicker and inline ink caret.
window.formatCleanHtml = function formatCleanHtml(rawText = "", opts = {}) {
  const isStreaming = Boolean(opts && opts.streaming);
  const CARET_HTML = '<span class="edu-stream-caret" aria-hidden="true"></span>';

  let text = String(rawText || "");
  text = isStreaming ? text.replace(/^\s+/, "") : text.trim();
  if (!text) {
    return isStreaming ? `<p class="fmt-p">${CARET_HTML}</p>` : '<p class="fmt-p">Đã hoàn tất.</p>';
  }

  // Strip complete or in-progress eduagent-clarify interactive questionnaire blocks while streaming
  text = text.replace(
    /```eduagent-clarify[\s\S]*?(?:```|$)/gi,
    "\n• Đang chuẩn bị bảng chốt nhanh thông tin...\n"
  );

  // Replace complete or in-progress fenced code blocks so raw Python/JSON never flashes mid-stream
  text = text.replace(
    /```[\s\S]*?(?:```|$)/g,
    isStreaming ? "\n• Đang xử lý cấu trúc dữ liệu ở nền...\n" : "\n• Đã xử lý cấu trúc dữ liệu ở nền.\n"
  );

  if (isStreaming) {
    // Hide trailing half-typed backticks, asterisks, or heading hashes at the tip of the stream
    text = text
      .replace(/`{1,2}$/, "")
      .replace(/(^|\s)#{1,4}$/, "$1")
      .replace(/\[\[(?:FILE:[^\]]*)?$/, "");
  }

  // Collapse raw Windows/Unix absolute paths into clean filenames
  text = text.replace(/`?([A-Za-z]:\\[^\s`"'<>|]+\\([^\\\s`"'<>|]+))`?/g, (_, _full, fname) => `[[FILE:${fname}]]`);

  // Strip stray backticks so users never see raw markdown ticks
  text = text.replace(/`([^`]*)`?/g, "$1");

  const esc = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const inlineFmt = (s, isLastLine = false) => {
    let working = s;
    if (isStreaming && isLastLine) {
      // Strip a lone trailing '*' that is the first half of '**'
      const starCount = (working.match(/\*/g) || []).length;
      if (working.endsWith("*") && !working.endsWith("**") && starCount % 2 === 1) {
        working = working.slice(0, -1);
      }
    }
    let out = esc(working);
    out = out.replace(/\[\[FILE:([^\]]+)\]\]/g, '<span class="file-chip">$1</span>');
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    if (isStreaming && isLastLine) {
      // Render unclosed trailing **bold immediately so bold words never flash raw asterisks
      out = out.replace(/\*\*([^*]+)$/g, "<strong>$1</strong>");
      out = out.replace(/\*\*$/g, "");
    }
    out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    return out;
  };

  const rawLines = text.split(/\r?\n/);
  // Find index of last non-empty line so inlineFmt knows where the live cursor tip sits
  let lastNonEmptyIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (rawLines[i].trim()) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  const blocks = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      blocks.push("</ul>");
      inList = false;
    }
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx].trim();
    const isTip = idx === lastNonEmptyIdx;
    if (!line) {
      closeList();
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      closeList();
      blocks.push(`<div class="fmt-h">${inlineFmt(line.replace(/^#{1,4}\s+/, ""), isTip)}</div>`);
    } else if (/^[-•*]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      if (!inList) {
        blocks.push('<ul class="fmt-list">');
        inList = true;
      }
      const item = line.replace(/^([-•*]|\d+\.)\s+/, "");
      blocks.push(`<li>${inlineFmt(item, isTip)}</li>`);
    } else {
      closeList();
      blocks.push(`<p class="fmt-p">${inlineFmt(line, isTip)}</p>`);
    }
  }
  closeList();

  if (!blocks.length) {
    return isStreaming ? `<p class="fmt-p">${CARET_HTML}</p>` : '<p class="fmt-p">Đã hoàn tất.</p>';
  }

  if (isStreaming) {
    // Inject the warm ink caret INSIDE the last block element so it never drops onto a new line
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (blocks[i] === "</ul>") continue;
      blocks[i] = blocks[i].replace(/<\/(p|li|div)>$/, `${CARET_HTML}</$1>`);
      break;
    }
  }

  return blocks.join("");
};

// Shared lively orbital working loader (Popup, On-Screen, Workspace, Tutor)
window.EduLoader = (function createEduLoader() {
  const ORBIT_SVG = `
    <svg class="edu-orbit-svg" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <g class="edu-orbit-track-spin">
        <circle cx="32" cy="32" r="27" stroke="#f3c6b2" stroke-width="2.2" stroke-dasharray="5 5" stroke-linecap="round" />
        <circle cx="32" cy="5" r="3.2" fill="#d64631" />
      </g>
      <g class="edu-orbit-main-spin">
        <circle class="edu-orbit-arc" cx="32" cy="32" r="21" stroke="#d64631" stroke-width="4.2" stroke-linecap="round" stroke-dasharray="52 86" />
      </g>
      <g class="edu-orbit-inner-spin">
        <circle cx="32" cy="32" r="13.5" stroke="#972414" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="26 60" />
        <circle cx="32" cy="18.5" r="2.3" fill="#ffb47b" />
      </g>
      <circle class="edu-orbit-core" cx="32" cy="32" r="4.6" fill="#d64631" />
    </svg>`;

  const IDLE_HINTS = [
    "Đang phân tích yêu cầu",
    "Đang sắp xếp ý chính",
    "Đang hoàn thiện nội dung",
  ];

  function html({ label = "Đang suy nghĩ", sub = "Chờ em chút xíu nhé", vertical = false } = {}) {
    return `
      <div class="edu-loader${vertical ? " vertical" : ""}" role="status" aria-live="polite">
        <div class="edu-orbit-wrap">${ORBIT_SVG}</div>
        <div class="edu-loader-copy">
          <div class="edu-loader-line">
            <span class="edu-loader-label">${label}</span>
            <span class="edu-loader-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          </div>
          <div class="edu-loader-meta">
            <span class="edu-loader-sub">${sub}</span>
            <span class="edu-loader-timer">0s</span>
          </div>
          <div class="edu-loader-bar" aria-hidden="true"><span></span></div>
        </div>
      </div>`;
  }

  function mount(container, opts = {}) {
    if (!container) return { setStep() {}, stop() {} };
    const startedAt = Date.now();
    let customStep = false;
    let hintIdx = 0;

    container.innerHTML = html(opts);

    const getLabelEl = () => container.querySelector(".edu-loader-label");
    const getSubEl = () => container.querySelector(".edu-loader-sub");
    const getTimerEl = () => container.querySelector(".edu-loader-timer");

    const tick = setInterval(() => {
      if (!container.isConnected || !container.querySelector(".edu-loader")) {
        clearInterval(tick);
        return;
      }
      const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const tEl = getTimerEl();
      if (tEl) tEl.textContent = `${sec}s`;

      if (!customStep && sec > 0 && sec % 5 === 0) {
        hintIdx = (hintIdx + 1) % IDLE_HINTS.length;
        const lEl = getLabelEl();
        if (lEl) lEl.textContent = IDLE_HINTS[hintIdx];
      }
    }, 1000);

    return {
      setStep(label, sub) {
        if (!label) return;
        customStep = true;
        const lEl = getLabelEl();
        const sEl = getSubEl();
        if (lEl && lEl.textContent !== label) {
          lEl.textContent = label;
          lEl.classList.remove("step-pop");
          void lEl.offsetWidth;
          lEl.classList.add("step-pop");
        }
        if (sub && sEl) sEl.textContent = sub;
      },
      stop() {
        clearInterval(tick);
      },
    };
  }

  return { html, mount };
})();

// Adaptive 60fps fluid text pacer + mid-stream live tool activity pill
window.EduStream = (function createEduStream() {
  function isNearBottom(scroller, thresholdPx = 82) {
    if (!scroller) return true;
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= thresholdPx;
  }

  function advanceBoundary(text, fromIdx, rawAdvance) {
    const len = text.length;
    let next = Math.min(len, fromIdx + Math.max(1, rawAdvance));
    if (next >= len) return len;

    // Never split a UTF-16 surrogate pair (emoji / rare symbols)
    const code = text.charCodeAt(next - 1);
    if (code >= 0xd800 && code <= 0xdbff && next < len) {
      next += 1;
    }

    // When moving fast (>= 4 chars/frame), snap gently up to 4 chars to complete the current Vietnamese word
    if (rawAdvance >= 4 && next < len) {
      for (let look = 0; look < 4 && next + look < len; look++) {
        const ch = text[next + look];
        if (ch === " " || ch === "\n" || ch === "," || ch === "." || ch === ":" || ch === ";") {
          next = next + look + 1;
          break;
        }
      }
    }
    return Math.min(len, next);
  }

  function create({
    container,
    scrollContainer = null,
    loaderOpts = null,
    startWithLoader = true,
    onRender = null,
  } = {}) {
    let targetText = "";
    let shownLen = 0;
    let carryChars = 0;
    let rafId = null;
    let lastFrameTs = 0;
    let finishing = false;
    let destroyed = false;
    let finishResolvers = [];
    let pendingFooterHtml = "";
    let loaderCtrl = null;
    let contentEl = null;
    let stepPillEl = null;
    let blockCount = 0;

    if (container && startWithLoader && window.EduLoader) {
      loaderCtrl = window.EduLoader.mount(
        container,
        loaderOpts || { label: "Đang suy nghĩ", sub: "Đang kết nối trợ lý" }
      );
    }

    function ensureStreamSlots() {
      if (!container || contentEl) return;
      if (loaderCtrl) {
        loaderCtrl.stop();
        loaderCtrl = null;
      }
      container.classList.remove("is-loading");
      container.classList.add("is-streaming");
      container.removeAttribute("title");
      container.innerHTML = "";

      contentEl = document.createElement("div");
      contentEl.className = "edu-stream-content";

      stepPillEl = document.createElement("div");
      stepPillEl.className = "edu-inline-step hidden";
      stepPillEl.setAttribute("role", "status");
      stepPillEl.innerHTML = `<span class="edu-inline-step-dot" aria-hidden="true"></span><span class="edu-inline-step-text"></span>`;

      container.appendChild(contentEl);
      container.appendChild(stepPillEl);
    }

    function hideStepPill() {
      if (stepPillEl) stepPillEl.classList.add("hidden");
    }

    function showStepPill(label, sub) {
      if (!stepPillEl) return;
      const txtEl = stepPillEl.querySelector(".edu-inline-step-text");
      if (txtEl) {
        txtEl.textContent = sub ? `${label} · ${sub}` : label;
      }
      stepPillEl.classList.remove("hidden");
      if (scrollContainer && isNearBottom(scrollContainer)) {
        scrollContainer.scrollTop = scrollContainer.scrollHeight;
      }
    }

    function renderSlice(stillStreaming) {
      if (!container || destroyed) return;
      ensureStreamSlots();
      const shouldStick = isNearBottom(scrollContainer);
      const slice = targetText.slice(0, shownLen);
      contentEl.innerHTML = window.formatCleanHtml(slice, { streaming: stillStreaming });

      // Soft entrance on newly added paragraph / list-item blocks
      const children = contentEl.querySelectorAll(".fmt-p, .fmt-h, .fmt-list > li");
      if (children.length > blockCount) {
        for (let i = Math.max(0, blockCount); i < children.length; i++) {
          children[i].classList.add("edu-block-enter");
        }
      }
      blockCount = children.length;

      if (shouldStick && scrollContainer) {
        scrollContainer.scrollTop = scrollContainer.scrollHeight;
      }
      if (typeof onRender === "function") onRender(slice, !stillStreaming);
    }

    function completeFinishNow() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (loaderCtrl) {
        loaderCtrl.stop();
        loaderCtrl = null;
      }
      hideStepPill();
      if (container && !destroyed) {
        container.classList.remove("is-loading", "is-streaming");
        const shouldStick = isNearBottom(scrollContainer);
        const cleanHtml = window.formatCleanHtml(targetText, { streaming: false });
        container.innerHTML = pendingFooterHtml ? `${cleanHtml}${pendingFooterHtml}` : cleanHtml;
        contentEl = null;
        stepPillEl = null;
        if (shouldStick && scrollContainer) {
          scrollContainer.scrollTop = scrollContainer.scrollHeight;
        }
        if (typeof onRender === "function") onRender(targetText, true);
      }
      const resolvers = finishResolvers.splice(0, finishResolvers.length);
      for (const r of resolvers) r();
    }

    function stepFrame(now) {
      rafId = null;
      if (destroyed || !container) return;

      if (document.hidden) {
        shownLen = targetText.length;
        if (finishing) {
          completeFinishNow();
        } else if (shownLen > 0) {
          renderSlice(true);
        }
        return;
      }

      const dtSec = lastFrameTs ? Math.min(0.12, Math.max(0.006, (now - lastFrameTs) / 1000)) : 0.016;
      lastFrameTs = now;

      const backlog = targetText.length - shownLen;
      if (backlog <= 0) {
        if (finishing) {
          completeFinishNow();
        }
        return;
      }

      // Smooth adaptive velocity curve:
      // - Gentle syllable cadence (~145 chars/s) on live token stream
      // - Elastic acceleration on larger bursts so long answers cascade smoothly in ~0.3-0.55s without stalling
      let charsPerSec;
      if (backlog <= 26) {
        charsPerSec = 148;
      } else if (backlog <= 120) {
        charsPerSec = 148 + (backlog - 26) * 3.5;
      } else {
        charsPerSec = Math.max(490, backlog * 4.8);
      }
      if (finishing) {
        charsPerSec = Math.max(charsPerSec, backlog * 7.8, 260);
      }

      carryChars += charsPerSec * dtSec;
      const whole = Math.floor(carryChars);
      if (whole >= 1) {
        carryChars -= whole;
        shownLen = advanceBoundary(targetText, shownLen, whole);
        renderSlice(true);
      }

      if (shownLen < targetText.length) {
        rafId = requestAnimationFrame(stepFrame);
      } else if (finishing) {
        completeFinishNow();
      }
    }

    function ensureLoop() {
      if (destroyed) return;
      if (document.hidden) {
        stepFrame(performance.now());
        return;
      }
      if (!rafId) {
        lastFrameTs = 0;
        rafId = requestAnimationFrame(stepFrame);
      }
    }

    return {
      pushDelta(deltaText) {
        if (destroyed || !deltaText) return;
        targetText += String(deltaText);
        hideStepPill();
        ensureLoop();
      },

      setTarget(nextFullText) {
        if (destroyed) return;
        const next = String(nextFullText || "");
        if (!next) return;
        if (shownLen > next.length || (shownLen > 0 && next.slice(0, Math.min(24, shownLen)) !== targetText.slice(0, Math.min(24, shownLen)))) {
          // Prefix changed (e.g. leading tag stripped) -> keep pace smoothly
          shownLen = Math.min(shownLen, next.length);
        }
        targetText = next;
        hideStepPill();
        ensureLoop();
      },

      setStep(label, sub = "") {
        if (destroyed || !label) return;
        if (targetText.length === 0 && loaderCtrl) {
          loaderCtrl.setStep(label, sub);
        } else if (targetText.length > 0) {
          ensureStreamSlots();
          showStepPill(label, sub);
        }
      },

      getRawText() {
        return targetText;
      },

      reset(nextLoaderOpts = null) {
        if (destroyed) return;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        targetText = "";
        shownLen = 0;
        carryChars = 0;
        finishing = false;
        contentEl = null;
        stepPillEl = null;
        blockCount = 0;
        if (loaderCtrl) {
          loaderCtrl.stop();
          loaderCtrl = null;
        }
        if (container && window.EduLoader) {
          container.classList.add("is-loading");
          container.classList.remove("is-streaming");
          loaderCtrl = window.EduLoader.mount(
            container,
            nextLoaderOpts || loaderOpts || { label: "Đang chuyển kênh AI", sub: "Tự động đổi nguồn dự phòng" }
          );
        }
      },

      finish(finalText, { footerHtml = "" } = {}) {
        if (destroyed) return Promise.resolve();
        pendingFooterHtml = footerHtml || "";
        if (typeof finalText === "string") {
          const trimmedFinal = finalText.trim();
          const trimmedCur = targetText.trim();
          if (!trimmedFinal) {
            targetText = "";
            shownLen = 0;
          } else if (!trimmedCur) {
            targetText = finalText;
          } else if (trimmedFinal !== trimmedCur) {
            // Authoritative final text (e.g. trailing clarify block stripped by main.js)
            if (finalText.length < shownLen || !finalText.startsWith(targetText.slice(0, Math.min(32, shownLen)))) {
              shownLen = Math.min(shownLen, finalText.length);
            }
            targetText = finalText;
          }
        }
        finishing = true;
        hideStepPill();
        if (shownLen >= targetText.length || document.hidden) {
          completeFinishNow();
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          finishResolvers.push(resolve);
          ensureLoop();
        });
      },

      destroy() {
        destroyed = true;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (loaderCtrl) {
          loaderCtrl.stop();
          loaderCtrl = null;
        }
        const resolvers = finishResolvers.splice(0, finishResolvers.length);
        for (const r of resolvers) r();
      },
    };
  }

  return { create };
})();
