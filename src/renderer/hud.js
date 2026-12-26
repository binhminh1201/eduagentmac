const api = window.teacherPet;
const layer = document.getElementById("hud-layer");

let autoClearTimer = null;

function clearHud() {
  if (autoClearTimer) {
    clearTimeout(autoClearTimer);
    autoClearTimer = null;
  }
  layer.innerHTML = "";
}

function renderHud({ boxes = [], cursorNorm = null, ttlMs = 14000 } = {}) {
  clearHud();
  const vw = window.innerWidth || 1920;
  const vh = window.innerHeight || 1080;

  if (Array.isArray(cursorNorm) && cursorNorm.length === 2 && !boxes.length) {
    const ping = document.createElement("div");
    ping.className = "hud-cursor-ping";
    ping.style.left = `${(cursorNorm[0] / 1000) * vw}px`;
    ping.style.top = `${(cursorNorm[1] / 1000) * vh}px`;
    layer.appendChild(ping);
  }

  boxes.forEach((item, idx) => {
    if (!item || !Array.isArray(item.box) || item.box.length !== 4) return;
    const [x1, y1, x2, y2] = item.box;
    const left = Math.round((x1 / 1000) * vw);
    const top = Math.round((y1 / 1000) * vh);
    const width = Math.max(18, Math.round(((x2 - x1) / 1000) * vw));
    const height = Math.max(18, Math.round(((y2 - y1) / 1000) * vh));

    const el = document.createElement("div");
    el.className = "hud-box";
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
    if (item.color) el.style.setProperty("--box-color", item.color);

    if (item.label || boxes.length > 1) {
      const lbl = document.createElement("div");
      lbl.className = top < 34 ? "hud-label below" : "hud-label";
      const badge = document.createElement("span");
      badge.className = "hud-idx";
      badge.textContent = String(idx + 1);
      lbl.appendChild(badge);
      if (item.label) {
        const txt = document.createElement("span");
        txt.textContent = item.label;
        lbl.appendChild(txt);
      }
      el.appendChild(lbl);
    }

    layer.appendChild(el);
  });

  if (ttlMs > 0 && (boxes.length || cursorNorm)) {
    autoClearTimer = setTimeout(clearHud, ttlMs);
  }
}

if (api && api.onHudUpdate) {
  api.onHudUpdate((payload) => {
    if (!payload || payload.clear) {
      clearHud();
      return;
    }
    renderHud(payload);
  });
}
