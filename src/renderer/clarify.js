// Shared IDE-style Interactive Clarification Questionnaire Card (Workspace + Popup)
(function initEduClarify() {
  function escHtml(s = "") {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function buildInitialState(spec) {
    const answers = {};
    const touched = new Set();
    for (const q of spec.questions || []) {
      const defaults = (q.options || [])
        .filter((o) => o.recommended)
        .map((o) => o.value);
      const initialSelected = q.multi
        ? defaults
        : defaults.length
        ? [defaults[0]]
        : q.options && q.options[0]
        ? [q.options[0].value]
        : [];
      answers[q.id] = {
        selected: initialSelected,
        customActive: false,
        customText: "",
        files: [],
      };
    }
    return {
      activeIdx: 0,
      showAll: false,
      submitted: false,
      answers,
      touched,
    };
  }

  function hasQuestionValue(q, ans) {
    if (!ans) return false;
    return (
      (ans.selected && ans.selected.length > 0) ||
      Boolean(ans.customText && ans.customText.trim()) ||
      (ans.files && ans.files.length > 0)
    );
  }

  function renderReceipt(container, spec, summaryItems, attachedFiles = []) {
    container.className = `clarify-card clarify-receipt${container.dataset.compact === "1" ? " compact" : ""}`;
    const itemsHtml = (summaryItems || [])
      .map(
        (it) => `
        <div class="clarify-receipt-row">
          <span class="clarify-receipt-badge">${escHtml(it.badge)}</span>
          <span class="clarify-receipt-val">${escHtml(it.answer)}</span>
        </div>`
      )
      .join("");
    const filesHtml =
      attachedFiles && attachedFiles.length
        ? `<div class="clarify-receipt-files">${attachedFiles
            .map((f) => {
              const name = String(f).split(/[\\/]/).pop();
              return `<span class="file-chip">${escHtml(name)}</span>`;
            })
            .join("")}</div>`
        : "";
    container.innerHTML = `
      <div class="clarify-receipt-head">
        <span class="clarify-check-icon" aria-hidden="true">✓</span>
        <strong>Đã chốt yêu cầu · ${escHtml(spec.taskLabel || "Thực thi")}</strong>
      </div>
      <div class="clarify-receipt-body">${itemsHtml}</div>
      ${filesHtml}
    `;
  }

  function createCard({
    spec,
    compact = false,
    api = window.teacherPet,
    onSubmit,
    onCancel,
    onScrollRequest,
  }) {
    const state = buildInitialState(spec);
    const questions = Array.isArray(spec.questions) ? spec.questions : [];

    const root = document.createElement("div");
    root.className = `clarify-card${compact ? " compact" : ""}`;
    root.dataset.compact = compact ? "1" : "0";

    const collectPayload = (useRecommendedOnly = false) => {
      const outAnswers = {};
      const extraFiles = [];
      for (const q of questions) {
        if (useRecommendedOnly) {
          const recs = (q.options || []).filter((o) => o.recommended).map((o) => o.value);
          outAnswers[q.id] = {
            selected: recs.length ? (q.multi ? recs : [recs[0]]) : q.options?.[0] ? [q.options[0].value] : [],
            customText: "",
            files: [],
          };
        } else {
          const a = state.answers[q.id] || { selected: [], customText: "", files: [] };
          outAnswers[q.id] = {
            selected: [...(a.selected || [])],
            customText: String(a.customText || "").trim(),
            files: [...(a.files || [])],
          };
          for (const pf of a.files || []) extraFiles.push(pf);
        }
      }
      return { answers: outAnswers, extraFiles };
    };

    const triggerSubmit = async (useRecommendedOnly = false) => {
      if (state.submitted) return;
      state.submitted = true;
      const { answers, extraFiles } = collectPayload(useRecommendedOnly);

      root.querySelectorAll("button, input").forEach((el) => {
        el.disabled = true;
      });

      try {
        const compiled = await api.compileClarify({ spec, answers, extraFiles });
        renderReceipt(root, spec, compiled.summaryItems, compiled.files);
        if (typeof onSubmit === "function") {
          onSubmit(compiled);
        }
      } catch (err) {
        state.submitted = false;
        render();
        console.error("[Clarify] compile error:", err);
      }
    };

    const renderQuestionBlock = (q, qIdx) => {
      const ans = state.answers[q.id];
      const block = document.createElement("div");
      block.className = "clarify-q-block";

      const head = document.createElement("div");
      head.className = "clarify-q-head";
      head.innerHTML = `
        <div class="clarify-q-title-row">
          <span class="clarify-q-num">${qIdx + 1}/${questions.length}</span>
          <span class="clarify-q-badge">${escHtml(q.badge)}</span>
          ${q.multi ? '<span class="clarify-q-mode">Chọn nhiều</span>' : '<span class="clarify-q-mode">Chọn 1</span>'}
        </div>
        <div class="clarify-q-text">${escHtml(q.question)}</div>
        ${q.why ? `<div class="clarify-q-why"><span>Vì sao cần:</span> ${escHtml(q.why)}</div>` : ""}
      `;
      block.appendChild(head);

      const optsWrap = document.createElement("div");
      optsWrap.className = "clarify-opts";

      for (const opt of q.options || []) {
        const isSelected = (ans.selected || []).includes(opt.value);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `clarify-opt${isSelected ? " selected" : ""}${opt.isFile ? " is-file" : ""}`;
        const indicator = q.multi
          ? `<span class="clarify-ind box">${isSelected ? "✓" : ""}</span>`
          : `<span class="clarify-ind radio">${isSelected ? "●" : ""}</span>`;
        const recTag = opt.recommended ? '<span class="clarify-rec">Gợi ý</span>' : "";
        const fileTag = opt.isFile ? '<span class="clarify-file-tag">File</span>' : "";
        btn.innerHTML = `
          ${indicator}
          <span class="clarify-opt-body">
            <span class="clarify-opt-line">
              <span class="clarify-opt-label">${escHtml(opt.label)}</span>
              ${fileTag}${recTag}
            </span>
            ${opt.desc ? `<span class="clarify-opt-desc">${escHtml(opt.desc)}</span>` : ""}
          </span>
        `;
        btn.addEventListener("click", () => {
          state.touched.add(q.id);
          if (q.multi) {
            const exists = ans.selected.includes(opt.value);
            ans.selected = exists
              ? ans.selected.filter((v) => v !== opt.value)
              : [...ans.selected, opt.value];
          } else {
            ans.selected = [opt.value];
            ans.customActive = false;
          }
          render();
        });
        optsWrap.appendChild(btn);
      }

      // Dedicated Custom Input Row ("Khác / Tự nhập...")
      if (q.allowCustom !== false) {
        const customRow = document.createElement("div");
        const isCustomOn = ans.customActive || Boolean(ans.customText && ans.customText.trim());
        customRow.className = `clarify-custom-row${isCustomOn ? " active" : ""}`;
        const indHtml = q.multi
          ? `<span class="clarify-ind box">${isCustomOn ? "✓" : ""}</span>`
          : `<span class="clarify-ind radio">${isCustomOn && ans.selected.length === 0 ? "●" : ""}</span>`;
        customRow.innerHTML = `
          ${indHtml}
          <div class="clarify-custom-wrap">
            <span class="clarify-custom-lbl">Khác (tự điền yêu cầu riêng)</span>
            <input type="text" class="clarify-custom-input" placeholder="${escHtml(q.customPlaceholder || "Gõ thêm ý riêng của cô...")}" value="${escHtml(ans.customText || "")}" />
          </div>
        `;
        const inp = customRow.querySelector("input");
        customRow.addEventListener("click", (e) => {
          if (e.target !== inp) inp.focus();
        });
        inp.addEventListener("focus", () => {
          if (!q.multi && ans.customText.trim()) {
            ans.selected = [];
            ans.customActive = true;
            customRow.classList.add("active");
          }
        });
        inp.addEventListener("input", () => {
          state.touched.add(q.id);
          ans.customText = inp.value;
          const hasText = Boolean(inp.value.trim());
          ans.customActive = hasText;
          if (!q.multi && hasText) {
            ans.selected = [];
            optsWrap.querySelectorAll(".clarify-opt.selected").forEach((el) => {
              el.classList.remove("selected");
              const ind = el.querySelector(".clarify-ind");
              if (ind) ind.textContent = "";
            });
          }
          customRow.classList.toggle("active", hasText);
          const ind = customRow.querySelector(".clarify-ind");
          if (ind) ind.textContent = hasText ? (q.multi ? "✓" : "●") : "";
        });
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (!state.showAll && state.activeIdx < questions.length - 1) {
              state.activeIdx += 1;
              render();
            } else {
              triggerSubmit(false);
            }
          }
        });
        optsWrap.appendChild(customRow);
      }

      block.appendChild(optsWrap);

      // Optional native file picker for source / reference files
      if (q.allowFilePick) {
        const fileRow = document.createElement("div");
        fileRow.className = "clarify-file-row";

        const pickBtn = document.createElement("button");
        pickBtn.type = "button";
        pickBtn.className = "chip-btn clarify-pick-btn";
        pickBtn.textContent = q.filePickLabel || "+ Chọn file từ máy";
        pickBtn.addEventListener("click", async () => {
          if (!api || !api.pickReferenceFiles) return;
          const picked = await api.pickReferenceFiles({
            title: q.badge || "Chọn tài liệu tham khảo",
          });
          if (Array.isArray(picked) && picked.length) {
            state.touched.add(q.id);
            for (const pf of picked) {
              if (!ans.files.some((x) => x.path === pf.path)) {
                ans.files.push(pf);
              }
            }
            render();
          }
        });
        fileRow.appendChild(pickBtn);

        if (ans.files && ans.files.length) {
          const pills = document.createElement("div");
          pills.className = "clarify-picked-list";
          ans.files.forEach((pf, fIdx) => {
            const chip = document.createElement("span");
            chip.className = "attached-pill";
            chip.innerHTML = `<span>${escHtml(pf.name)}</span><button type="button" title="Gỡ file">×</button>`;
            chip.querySelector("button").addEventListener("click", () => {
              ans.files.splice(fIdx, 1);
              render();
            });
            pills.appendChild(chip);
          });
          fileRow.appendChild(pills);
        }

        block.appendChild(fileRow);
      }

      return block;
    };

    const render = () => {
      if (state.submitted) return;
      root.innerHTML = "";

      // Header: Visual explanation of what's detected + what's needed
      const top = document.createElement("div");
      top.className = "clarify-head";
      top.innerHTML = `
        <div class="clarify-head-row">
          <span class="clarify-task-pill">${escHtml(spec.taskLabel || "Chốt yêu cầu")}</span>
          <div class="clarify-head-actions">
            ${
              !compact && questions.length > 1
                ? `<button type="button" class="clarify-link-btn btn-toggle-all">${state.showAll ? "Xem từng bước" : "Xem tất cả"}</button>`
                : ""
            }
            <button type="button" class="clarify-close-btn" title="Hủy yêu cầu">×</button>
          </div>
        </div>
        <div class="clarify-headline">${escHtml(spec.headline || "Chốt nhanh vài thông tin trước khi làm:")}</div>
        ${spec.overviewHint ? `<div class="clarify-subhint">${escHtml(spec.overviewHint)}</div>` : ""}
      `;

      const toggleAllBtn = top.querySelector(".btn-toggle-all");
      if (toggleAllBtn) {
        toggleAllBtn.addEventListener("click", () => {
          state.showAll = !state.showAll;
          render();
        });
      }
      top.querySelector(".clarify-close-btn").addEventListener("click", () => {
        root.remove();
        if (typeof onCancel === "function") onCancel();
      });
      root.appendChild(top);

      // Known info chips (visual summary of what AI already inferred)
      if (Array.isArray(spec.knownChips) && spec.knownChips.length) {
        const knownWrap = document.createElement("div");
        knownWrap.className = "clarify-known-bar";
        knownWrap.innerHTML = `<span class="clarify-known-lbl">Đã nhận diện:</span>` +
          spec.knownChips
            .map(
              (c) =>
                `<span class="clarify-known-chip"><b>${escHtml(c.label)}:</b> ${escHtml(c.value)}</span>`
            )
            .join("");
        root.appendChild(knownWrap);
      }

      // Visual Blueprint Step Tabs (lets teacher immediately see every piece of info needed)
      if (questions.length > 1 && !state.showAll) {
        const stepsBar = document.createElement("div");
        stepsBar.className = "clarify-steps";
        questions.forEach((q, idx) => {
          const ans = state.answers[q.id];
          const isCur = idx === state.activeIdx;
          const isTouched = state.touched.has(q.id);
          const isReady = hasQuestionValue(q, ans);
          const tab = document.createElement("button");
          tab.type = "button";
          tab.className = `clarify-step-tab${isCur ? " active" : ""}${isTouched ? " touched" : isReady ? " defaulted" : ""}`;
          tab.innerHTML = `<span class="clarify-step-idx">${isTouched ? "✓" : idx + 1}</span><span>${escHtml(q.badge)}</span>`;
          tab.addEventListener("click", () => {
            state.activeIdx = idx;
            render();
          });
          stepsBar.appendChild(tab);
        });
        root.appendChild(stepsBar);
      }

      // Body: either single active step or all questions stacked
      const body = document.createElement("div");
      body.className = "clarify-body";
      if (state.showAll) {
        questions.forEach((q, idx) => {
          body.appendChild(renderQuestionBlock(q, idx));
        });
      } else if (questions[state.activeIdx]) {
        body.appendChild(renderQuestionBlock(questions[state.activeIdx], state.activeIdx));
      }
      root.appendChild(body);

      // Footer Navigation & Submit CTA
      const foot = document.createElement("div");
      foot.className = "clarify-footer";

      const leftBtns = document.createElement("div");
      leftBtns.className = "clarify-foot-group";
      if (!state.showAll && questions.length > 1) {
        const prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "chip-btn";
        prevBtn.textContent = "← Trước";
        prevBtn.disabled = state.activeIdx === 0;
        prevBtn.addEventListener("click", () => {
          state.activeIdx = Math.max(0, state.activeIdx - 1);
          render();
        });
        leftBtns.appendChild(prevBtn);

        if (state.activeIdx < questions.length - 1) {
          const nextBtn = document.createElement("button");
          nextBtn.type = "button";
          nextBtn.className = "chip-btn";
          nextBtn.textContent = "Tiếp →";
          nextBtn.addEventListener("click", () => {
            state.activeIdx = Math.min(questions.length - 1, state.activeIdx + 1);
            render();
          });
          leftBtns.appendChild(nextBtn);
        }
      }
      foot.appendChild(leftBtns);

      const rightBtns = document.createElement("div");
      rightBtns.className = "clarify-foot-group";

      const quickBtn = document.createElement("button");
      quickBtn.type = "button";
      quickBtn.className = "chip-btn";
      quickBtn.textContent = compact ? "Theo gợi ý" : "Làm ngay theo gợi ý";
      quickBtn.title = "Bỏ qua chọn chi tiết, thực hiện ngay bằng các phương án gợi ý sẵn";
      quickBtn.addEventListener("click", () => triggerSubmit(true));
      rightBtns.appendChild(quickBtn);

      const submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "chip-btn primary clarify-submit-btn";
      submitBtn.textContent = compact ? "Thực hiện →" : "Xác nhận & Thực hiện →";
      submitBtn.addEventListener("click", () => triggerSubmit(false));
      rightBtns.appendChild(submitBtn);

      foot.appendChild(rightBtns);
      root.appendChild(foot);

      if (typeof onScrollRequest === "function") {
        requestAnimationFrame(() => onScrollRequest());
      }
    };

    render();
    return root;
  }

  window.EduClarify = {
    createCard,
    renderReceipt,
  };
})();
