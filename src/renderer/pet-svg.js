// Expressive Modular SVG Pet Engine + Wardrobe Catalog (Browser & Node compatible)
(function initPetSvgModule(root) {
  const PET_CATALOG = {
    skins: [
      { id: "owl", label: "Cú Bác Học", short: "Cú" },
      { id: "cat", label: "Mèo Mướp", short: "Mèo" },
      { id: "shiba", label: "Cún Shiba", short: "Shiba" },
      { id: "bunny", label: "Thỏ Bông", short: "Thỏ" },
      { id: "sprout", label: "Mầm Xanh", short: "Mầm" },
    ],
    colors: [
      { id: "#d64631", label: "Đỏ Gạch" },
      { id: "#f59e0b", label: "Mật Ong" },
      { id: "#ec4899", label: "Hồng Đào" },
      { id: "#8b5cf6", label: "Tím Mơ" },
      { id: "#0ea5e9", label: "Xanh Mây" },
      { id: "#10b981", label: "Ngọc Bích" },
      { id: "#f97316", label: "Cam Quýt" },
      { id: "#475569", label: "Xám Khói" },
    ],
    headwear: [
      { id: "none", label: "Không đội", icon: "none" },
      { id: "grad", label: "Cử nhân", icon: "grad" },
      { id: "crown", label: "Vương miện", icon: "crown" },
      { id: "beret", label: "Mũ họa sĩ", icon: "beret" },
      { id: "bow", label: "Nơ xinh", icon: "bow" },
      { id: "halo", label: "Vòng sao", icon: "halo" },
    ],
    eyewear: [
      { id: "round", label: "Kính tròn", icon: "round" },
      { id: "star", label: "Kính râm", icon: "star" },
      { id: "blush", label: "Má hồng", icon: "blush" },
      { id: "none", label: "Tự nhiên", icon: "none" },
    ],
    neckwear: [
      { id: "none", label: "Không đeo", icon: "none" },
      { id: "scarf", label: "Khăn ấm", icon: "scarf" },
      { id: "bowtie", label: "Nơ cổ", icon: "bowtie" },
      { id: "medal", label: "Sao vàng", icon: "medal" },
    ],
    presets: [
      {
        id: "scholar",
        label: "Cô Giáo",
        desc: "Cú bác học chuẩn mực",
        patch: { skin: "owl", color: "#d64631", headwear: "grad", eyewear: "round", neckwear: "none" },
      },
      {
        id: "sakura",
        label: "Mèo Đào",
        desc: "Dịu dàng & đáng yêu",
        patch: { skin: "cat", color: "#ec4899", headwear: "bow", eyewear: "blush", neckwear: "none" },
      },
      {
        id: "sunny",
        label: "Shiba Ấm",
        desc: "Năng động & thân thiện",
        patch: { skin: "shiba", color: "#f59e0b", headwear: "beret", eyewear: "none", neckwear: "scarf" },
      },
      {
        id: "royal",
        label: "Thỏ VIP",
        desc: "Lung linh hoàng gia",
        patch: { skin: "bunny", color: "#8b5cf6", headwear: "crown", eyewear: "blush", neckwear: "bowtie" },
      },
      {
        id: "cool",
        label: "Cực Ngầu",
        desc: "Cá tính & tự tin",
        patch: { skin: "cat", color: "#475569", headwear: "none", eyewear: "star", neckwear: "medal" },
      },
      {
        id: "zen",
        label: "Mầm Yên",
        desc: "Mát mắt & thư thái",
        patch: { skin: "sprout", color: "#10b981", headwear: "halo", eyewear: "round", neckwear: "none" },
      },
    ],
  };

  const VALID_SKINS = new Set(PET_CATALOG.skins.map((s) => s.id));
  const VALID_HEAD = new Set(PET_CATALOG.headwear.map((h) => h.id));
  const VALID_EYE = new Set(PET_CATALOG.eyewear.map((e) => e.id));
  const VALID_NECK = new Set(PET_CATALOG.neckwear.map((n) => n.id));

  function sanitizeHexColor(c) {
    const s = String(c || "").trim();
    return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : "#d64631";
  }

  function normalizePetConfig(cfg = {}) {
    const skin = VALID_SKINS.has(cfg.skin) ? cfg.skin : "owl";
    const color = sanitizeHexColor(cfg.color || "#d64631");

    let headwear = cfg.headwear;
    if (!VALID_HEAD.has(headwear)) {
      headwear = cfg.hat ? "grad" : "none";
    }

    let eyewear = cfg.eyewear;
    if (!VALID_EYE.has(eyewear)) {
      eyewear = cfg.glasses === false ? "none" : "round";
    }

    const neckwear = VALID_NECK.has(cfg.neckwear) ? cfg.neckwear : "none";

    return {
      skin,
      color,
      headwear,
      eyewear,
      neckwear,
      // Keep legacy booleans synced for full backward compatibility
      hat: headwear !== "none",
      glasses: eyewear === "round" || eyewear === "star",
    };
  }

  function renderWardrobeIconSvg(kind) {
    switch (kind) {
      case "grad":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><polygon points="12,4 2,9 12,14 22,9" fill="#1e293b" stroke="#f59e0b" stroke-width="1.4"/><path d="M6 11.5v4.5c0 1.8 2.7 3 6 3s6-1.2 6-3v-4.5" stroke="#334155" stroke-width="1.5"/><line x1="20" y1="10" x2="20" y2="17" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round"/></svg>`;
      case "crown":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M3 18h18l-2-11-4.5 4L12 5 9.5 11 5 7 3 18Z" fill="#fbbf24" stroke="#b45309" stroke-width="1.4" stroke-linejoin="round"/><circle cx="12" cy="14" r="1.4" fill="#e11d48"/></svg>`;
      case "beret":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M4 15c0-4.5 4-7.5 9.5-7.5 4.2 0 6.5 2 6.5 4.5 0 2-1.8 3-4 3H4Z" fill="#be123c" stroke="#881337" stroke-width="1.4"/><path d="M12.5 7.5c0-1.2.8-2 1.8-2" stroke="#881337" stroke-width="1.6" stroke-linecap="round"/></svg>`;
      case "bow":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M12 12 5 7v10l7-5Zm0 0 7-5v10l-7-5Z" fill="#fb7185" stroke="#be123c" stroke-width="1.4" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.3" fill="#ffe4e6" stroke="#be123c" stroke-width="1.3"/></svg>`;
      case "halo":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><ellipse cx="12" cy="13" rx="8.5" ry="3.6" stroke="#f59e0b" stroke-width="2.2"/><path d="M18 4.5 18.8 6.2 20.5 7l-1.7.8L18 9.5l-.8-1.7L15.5 7l1.7-.8L18 4.5Z" fill="#fbbf24"/></svg>`;
      case "round":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><circle cx="7" cy="12" r="4.3" fill="rgba(254,243,199,0.45)" stroke="#92400e" stroke-width="1.7"/><circle cx="17" cy="12" r="4.3" fill="rgba(254,243,199,0.45)" stroke="#92400e" stroke-width="1.7"/><line x1="11.3" y1="12" x2="12.7" y2="12" stroke="#92400e" stroke-width="1.7"/></svg>`;
      case "star":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><rect x="2.5" y="8.5" width="8" height="6.5" rx="2" fill="#1e293b" stroke="#0f172a" stroke-width="1.4"/><rect x="13.5" y="8.5" width="8" height="6.5" rx="2" fill="#1e293b" stroke="#0f172a" stroke-width="1.4"/><line x1="10.5" y1="11" x2="13.5" y2="11" stroke="#0f172a" stroke-width="1.6"/><line x1="4.5" y1="13" x2="7.5" y2="10" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/></svg>`;
      case "blush":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><ellipse cx="6.5" cy="13" rx="3.8" ry="2.4" fill="#fda4af"/><ellipse cx="17.5" cy="13" rx="3.8" ry="2.4" fill="#fda4af"/><path d="M9.5 10.5Q12 13 14.5 10.5" stroke="#9f1239" stroke-width="1.5" stroke-linecap="round"/></svg>`;
      case "scarf":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><rect x="4" y="8" width="16" height="5" rx="2.5" fill="#ef4444" stroke="#991b1b" stroke-width="1.3"/><path d="M13.5 12.5h4v7l-2-1.3-2 1.3v-7Z" fill="#fca5a5" stroke="#991b1b" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
      case "bowtie":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M12 12 4.5 7.5v9L12 12Zm0 0 7.5-4.5v9L12 12Z" fill="#e11d48" stroke="#881337" stroke-width="1.4" stroke-linejoin="round"/><rect x="10.3" y="9.8" width="3.4" height="4.4" rx="1.2" fill="#fbbf24" stroke="#881337" stroke-width="1.2"/></svg>`;
      case "medal":
        return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none"><path d="M8 4h3l1 5h-2L8 4Zm8 0h-3l-1 5h2l2-5Z" fill="#38bdf8"/><circle cx="12" cy="14.5" r="5" fill="#fbbf24" stroke="#b45309" stroke-width="1.4"/><circle cx="12" cy="14.5" r="2" fill="#fef08a"/></svg>`;
      default:
        return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"><circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.6" stroke-dasharray="3 2.5" opacity="0.65"/></svg>`;
    }
  }

  function renderPetSvg(rawCfg = {}, state = "idle", opts = {}) {
    const cfg = normalizePetConfig(rawCfg);
    const { skin, color, headwear, eyewear, neckwear } = cfg;
    const size = Number(opts.size) || 56;
    const staticPose = Boolean(opts.static);

    const animClass = staticPose ? "" : state === "running" ? "svg-busy" : "svg-bob";
    const eyeY = state === "running" ? 31 : 29.5;
    const pupilShiftX = state === "running" ? 1.1 : 0.4;

    // Mascot-aware mouth expression
    let mouth = "";
    if (state === "ready") {
      mouth = `<path d="M27.2 36.8 Q32 41.8 36.8 36.8" stroke="#fbbf24" stroke-width="2.4" fill="none" stroke-linecap="round"/>`;
    } else if (state === "blocked") {
      mouth = `<path d="M27.5 39.8 Q32 36.2 36.5 39.8" stroke="#f87171" stroke-width="2.2" fill="none" stroke-linecap="round"/>`;
    } else if (skin === "owl") {
      mouth = `<polygon points="29.3,35.2 34.7,35.2 32,39.4" fill="#f59e0b" stroke="#b45309" stroke-width="0.9" stroke-linejoin="round"/>`;
    } else if (skin === "cat" || skin === "bunny") {
      mouth = `
        <ellipse cx="32" cy="34.8" rx="1.8" ry="1.3" fill="#fb7185"/>
        <path d="M28.6 36.8 Q30.3 38.8 32 36.6 Q33.7 38.8 35.4 36.8" stroke="#4c2024" stroke-width="1.7" fill="none" stroke-linecap="round"/>
      `;
    } else if (skin === "shiba") {
      mouth = `
        <ellipse cx="32" cy="34.6" rx="2.1" ry="1.5" fill="#1e293b"/>
        <path d="M28.8 37 Q32 40 35.2 37" stroke="#4c2024" stroke-width="1.8" fill="none" stroke-linecap="round"/>
      `;
    } else {
      mouth = `<path d="M29 36.6 Q32 39.6 35 36.6" stroke="#4c2024" stroke-width="1.9" fill="none" stroke-linecap="round"/>`;
    }

    // Mascot Bodies
    let backSvg = "";
    let bodySvg = "";
    let frontFaceDetails = "";

    if (skin === "cat") {
      backSvg = `<path d="M47 45 Q57 42 55 32 Q54 28 51 31 Q52 38 46 41" fill="none" stroke="${color}" stroke-width="4.2" stroke-linecap="round"/>`;
      bodySvg = `
        <polygon points="14,25 17,9 28,19" fill="${color}"/>
        <polygon points="17.2,22.5 19,12.8 25.5,19" fill="#fda4af"/>
        <polygon points="50,25 47,9 36,19" fill="${color}"/>
        <polygon points="46.8,22.5 45,12.8 38.5,19" fill="#fda4af"/>
        <ellipse cx="32" cy="35" rx="19.2" ry="17.8" fill="${color}"/>
        <ellipse cx="32" cy="40.5" rx="12.5" ry="10" fill="rgba(255,255,255,0.34)"/>
        <path d="M29 19.5v3.2M32 18.8v4M35 19.5v3.2" stroke="rgba(0,0,0,0.22)" stroke-width="1.6" stroke-linecap="round"/>
      `;
      frontFaceDetails = `
        <path d="M11.5 33.5h5.5M12 36.5h5M47 33.5h5.5M47 36.5h5" stroke="rgba(76,32,36,0.45)" stroke-width="1.25" stroke-linecap="round"/>
      `;
    } else if (skin === "shiba") {
      backSvg = `<path d="M47 43 Q56 39 53 31 Q50 28 48 33" fill="none" stroke="${color}" stroke-width="4.8" stroke-linecap="round"/>`;
      bodySvg = `
        <polygon points="14,24 16,8.5 27.5,18.5" fill="${color}"/>
        <polygon points="17,22 18.2,12.5 25,18.8" fill="#fef3c7"/>
        <polygon points="50,24 48,8.5 36.5,18.5" fill="${color}"/>
        <polygon points="47,22 45.8,12.5 39,18.8" fill="#fef3c7"/>
        <ellipse cx="32" cy="35" rx="19.5" ry="18" fill="${color}"/>
        <path d="M14.5 36 Q18 29 25 34 Q32 30 39 34 Q46 29 49.5 36 Q48 51 32 52.5 Q16 51 14.5 36 Z" fill="#fffbeb" opacity="0.92"/>
        <ellipse cx="25.2" cy="23.2" rx="2.3" ry="1.5" fill="#fffbeb"/>
        <ellipse cx="38.8" cy="23.2" rx="2.3" ry="1.5" fill="#fffbeb"/>
      `;
    } else if (skin === "bunny") {
      bodySvg = `
        <ellipse cx="23.5" cy="13.5" rx="4.6" ry="10.5" transform="rotate(-8 23.5 13.5)" fill="${color}"/>
        <ellipse cx="23.5" cy="14" rx="2.4" ry="7.2" transform="rotate(-8 23.5 14)" fill="#fbcfe8"/>
        <ellipse cx="40.8" cy="13.8" rx="4.6" ry="10.2" transform="rotate(11 40.8 13.8)" fill="${color}"/>
        <ellipse cx="40.8" cy="14.2" rx="2.4" ry="7" transform="rotate(11 40.8 14.2)" fill="#fbcfe8"/>
        <ellipse cx="32" cy="36" rx="18.8" ry="17.2" fill="${color}"/>
        <ellipse cx="32" cy="41.5" rx="11.8" ry="9.5" fill="rgba(255,255,255,0.4)"/>
      `;
    } else if (skin === "sprout") {
      bodySvg = `
        <path d="M32 18.5 V12" stroke="#15803d" stroke-width="2.4" stroke-linecap="round"/>
        <path d="M32 14 Q21 4.5 15 12.5 Q21.5 19.5 32 14 Z" fill="#4ade80" stroke="#16a34a" stroke-width="0.9"/>
        <path d="M32 14 Q43 4.5 49 12.5 Q42.5 19.5 32 14 Z" fill="#22c55e" stroke="#15803d" stroke-width="0.9"/>
        <circle cx="32" cy="35.5" r="18.2" fill="${color}"/>
        <ellipse cx="32" cy="40.5" rx="12" ry="9.8" fill="rgba(255,255,255,0.34)"/>
      `;
    } else {
      // owl default (upgraded wings + feathered tufts + warm belly)
      bodySvg = `
        <path d="M15.5 19 L20.5 10 L26.5 18.5 Z" fill="${color}"/>
        <path d="M48.5 19 L43.5 10 L37.5 18.5 Z" fill="${color}"/>
        <ellipse cx="32" cy="35" rx="19.2" ry="18.8" fill="${color}"/>
        <path d="M13 33 Q10.5 41 15.5 46.5 Q17.5 39 16.5 32 Z" fill="rgba(0,0,0,0.14)"/>
        <path d="M51 33 Q53.5 41 48.5 46.5 Q46.5 39 47.5 32 Z" fill="rgba(0,0,0,0.14)"/>
        <ellipse cx="32" cy="41" rx="12.4" ry="10.8" fill="rgba(255,255,255,0.34)"/>
        <circle cx="24" cy="${eyeY}" r="6.8" fill="rgba(255,255,255,0.22)"/>
        <circle cx="40" cy="${eyeY}" r="6.8" fill="rgba(255,255,255,0.22)"/>
      `;
    }

    // Expressive Eyes with catchlight sparkles
    const eyesSvg = `
      <circle cx="24" cy="${eyeY}" r="4.6" fill="#ffffff"/>
      <circle cx="40" cy="${eyeY}" r="4.6" fill="#ffffff"/>
      <circle cx="${24 + pupilShiftX}" cy="${eyeY}" r="2.5" fill="#1e1b4b"/>
      <circle cx="${40 + pupilShiftX}" cy="${eyeY}" r="2.5" fill="#1e1b4b"/>
      <circle cx="${23.1 + pupilShiftX}" cy="${eyeY - 1}" r="1.05" fill="#ffffff"/>
      <circle cx="${39.1 + pupilShiftX}" cy="${eyeY - 1}" r="1.05" fill="#ffffff"/>
    `;

    // Soft default blush (amplified if eyewear === "blush")
    const blushSvg =
      eyewear === "blush"
        ? `<ellipse cx="17.8" cy="${eyeY + 5.2}" rx="3.8" ry="2.2" fill="#fb7185" opacity="0.72"/>
           <ellipse cx="46.2" cy="${eyeY + 5.2}" rx="3.8" ry="2.2" fill="#fb7185" opacity="0.72"/>`
        : `<ellipse cx="18.2" cy="${eyeY + 5.2}" rx="2.7" ry="1.5" fill="#fda4af" opacity="0.38"/>
           <ellipse cx="45.8" cy="${eyeY + 5.2}" rx="2.7" ry="1.5" fill="#fda4af" opacity="0.38"/>`;

    // Eyewear
    let eyewearSvg = "";
    if (eyewear === "round") {
      eyewearSvg = `
        <g stroke="#fef3c7" stroke-width="2" fill="rgba(255,255,255,0.14)">
          <circle cx="24" cy="${eyeY}" r="6.3"/>
          <circle cx="40" cy="${eyeY}" r="6.3"/>
          <line x1="30.3" y1="${eyeY}" x2="33.7" y2="${eyeY}"/>
        </g>`;
    } else if (eyewear === "star") {
      eyewearSvg = `
        <g>
          <rect x="16.8" y="${eyeY - 4.4}" width="13.8" height="8.6" rx="2.8" fill="#0f172a" stroke="#f8fafc" stroke-width="1.2"/>
          <rect x="33.4" y="${eyeY - 4.4}" width="13.8" height="8.6" rx="2.8" fill="#0f172a" stroke="#f8fafc" stroke-width="1.2"/>
          <line x1="30.6" y1="${eyeY - 1}" x2="33.4" y2="${eyeY - 1}" stroke="#f8fafc" stroke-width="1.6"/>
          <line x1="19.5" y1="${eyeY + 2}" x2="23.5" y2="${eyeY - 2.2}" stroke="rgba(255,255,255,0.65)" stroke-width="1.4" stroke-linecap="round"/>
          <line x1="36.1" y1="${eyeY + 2}" x2="40.1" y2="${eyeY - 2.2}" stroke="rgba(255,255,255,0.65)" stroke-width="1.4" stroke-linecap="round"/>
        </g>`;
    }

    // Headwear
    let headwearSvg = "";
    if (headwear === "grad") {
      headwearSvg = `
        <g>
          <path d="M22 14.5v3.8c0 1.8 4.5 3.2 10 3.2s10-1.4 10-3.2v-3.8" fill="#1e293b"/>
          <polygon points="32,4.2 13.5,12.5 32,19.5 50.5,12.5" fill="#1e293b" stroke="#fbbf24" stroke-width="1.3"/>
          <line x1="48" y1="13.5" x2="48" y2="22.8" stroke="#fbbf24" stroke-width="1.9" stroke-linecap="round"/>
          <circle cx="48" cy="23.2" r="1.6" fill="#f59e0b"/>
        </g>`;
    } else if (headwear === "crown") {
      headwearSvg = `
        <g>
          <path d="M21 17.8h22l-1.8-10.5-5.2 4.4L32 5.2l-4 6.5-5.2-4.4L21 17.8Z" fill="#fbbf24" stroke="#b45309" stroke-width="1.3" stroke-linejoin="round"/>
          <circle cx="32" cy="14.2" r="1.6" fill="#e11d48"/>
          <circle cx="26" cy="14.8" r="1.1" fill="#38bdf8"/>
          <circle cx="38" cy="14.8" r="1.1" fill="#38bdf8"/>
        </g>`;
    } else if (headwear === "beret") {
      headwearSvg = `
        <g transform="rotate(-7 32 14)">
          <path d="M17 17.5c0-5.8 6.8-9.2 16.2-9.2 6.8 0 11 2.5 11 5.6 0 2.5-2.6 3.6-6.2 3.6H17Z" fill="#be123c" stroke="#881337" stroke-width="1.2"/>
          <path d="M31.5 8.2c0-1.6 1-2.5 2.4-2.5" stroke="#881337" stroke-width="1.8" stroke-linecap="round"/>
        </g>`;
    } else if (headwear === "bow") {
      headwearSvg = `
        <g transform="translate(41, 16) rotate(14)">
          <path d="M0 0 -7 -5v10L0 0Zm0 0 7 -5v10L0 0Z" fill="#fb7185" stroke="#be123c" stroke-width="1.2" stroke-linejoin="round"/>
          <circle cx="0" cy="0" r="2.2" fill="#ffe4e6" stroke="#be123c" stroke-width="1.1"/>
        </g>`;
    } else if (headwear === "halo") {
      headwearSvg = `
        <g>
          <ellipse cx="32" cy="8.5" rx="12.5" ry="3.4" fill="none" stroke="#fbbf24" stroke-width="2.4"/>
          <path d="M47.5 4.5 48.4 6.4 50.3 7.3 48.4 8.2 47.5 10.1 46.6 8.2 44.7 7.3 46.6 6.4Z" fill="#fde047"/>
        </g>`;
    }

    // Neckwear
    let neckwearSvg = "";
    if (neckwear === "scarf") {
      neckwearSvg = `
        <g>
          <path d="M17.5 47.5 Q32 52.5 46.5 47.5 Q45.5 52.5 32 54.5 Q18.5 52.5 17.5 47.5 Z" fill="#ef4444" stroke="#991b1b" stroke-width="1.1"/>
          <path d="M36 50.5 h5.5 v8.5 l-2.7 -1.8 -2.8 1.8 Z" fill="#f87171" stroke="#991b1b" stroke-width="1.1" stroke-linejoin="round"/>
        </g>`;
    } else if (neckwear === "bowtie") {
      neckwearSvg = `
        <g transform="translate(32, 50)">
          <path d="M0 0 -6.8 -4v8L0 0Zm0 0 6.8 -4v8L0 0Z" fill="#e11d48" stroke="#881337" stroke-width="1.1" stroke-linejoin="round"/>
          <rect x="-1.8" y="-2.2" width="3.6" height="4.4" rx="1.1" fill="#fbbf24" stroke="#881337" stroke-width="1"/>
        </g>`;
    } else if (neckwear === "medal") {
      neckwearSvg = `
        <g>
          <path d="M23 48.5 L29.5 53.5 L32 51.5 L26 47.2 Z" fill="#0ea5e9"/>
          <path d="M41 48.5 L34.5 53.5 L32 51.5 L38 47.2 Z" fill="#0284c7"/>
          <circle cx="32" cy="54.8" r="4.4" fill="#fbbf24" stroke="#b45309" stroke-width="1.1"/>
          <circle cx="32" cy="54.8" r="1.8" fill="#fef08a"/>
        </g>`;
    }

    const statePropSvg =
      state === "running"
        ? `<rect x="40" y="42" width="14" height="10" rx="2" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.2"/>
           <line x1="43" y1="45" x2="51" y2="45" stroke="#38bdf8" stroke-width="1.5"/>
           <line x1="43" y1="48.5" x2="49" y2="48.5" stroke="#38bdf8" stroke-width="1.5"/>`
        : state === "needs_input"
        ? `<circle cx="52" cy="14" r="8" fill="#a855f7"/>
           <text x="52" y="18" text-anchor="middle" fill="#fff" font-size="11" font-weight="bold">?</text>`
        : state === "ready"
        ? `<circle cx="52" cy="14" r="8" fill="#22c55e"/>
           <path d="M48.5 14 L51 16.8 L56 11.5" stroke="#052e16" stroke-width="2.2" fill="none" stroke-linecap="round"/>`
        : "";

    return `
      <svg viewBox="0 0 64 64" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">
        <g class="${animClass}">
          ${backSvg}
          ${bodySvg}
          ${blushSvg}
          ${eyesSvg}
          ${mouth}
          ${frontFaceDetails}
          ${neckwearSvg}
          ${eyewearSvg}
          ${headwearSvg}
        </g>
        ${statePropSvg}
      </svg>
    `;
  }

  root.PET_CATALOG = PET_CATALOG;
  root.normalizePetConfig = normalizePetConfig;
  root.renderWardrobeIconSvg = renderWardrobeIconSvg;
  root.renderPetSvg = renderPetSvg;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      PET_CATALOG,
      normalizePetConfig,
      renderWardrobeIconSvg,
      renderPetSvg,
    };
  }
})(typeof window !== "undefined" ? window : globalThis);
