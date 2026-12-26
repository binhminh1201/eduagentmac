const { PET_CATALOG, normalizePetConfig } = require("./renderer/pet-svg");

const SKIN_LABELS = Object.fromEntries(PET_CATALOG.skins.map((s) => [s.id, s.label]));
const COLOR_LABELS = Object.fromEntries(PET_CATALOG.colors.map((c) => [c.id, c.label]));
const HEAD_LABELS = Object.fromEntries(PET_CATALOG.headwear.map((h) => [h.id, h.label]));
const EYE_LABELS = Object.fromEntries(PET_CATALOG.eyewear.map((e) => [e.id, e.label]));
const NECK_LABELS = Object.fromEntries(PET_CATALOG.neckwear.map((n) => [n.id, n.label]));

const CURATED_LOOKS = [
  { mood: "scholar", skin: "owl", color: "#d64631", headwear: "grad", eyewear: "round", neckwear: "none", tag: "Bác học ấm áp" },
  { mood: "cute", skin: "cat", color: "#ec4899", headwear: "bow", eyewear: "blush", neckwear: "none", tag: "Mèo đào ngọt ngào" },
  { mood: "sunny", skin: "shiba", color: "#f59e0b", headwear: "beret", eyewear: "none", neckwear: "scarf", tag: "Shiba năng động" },
  { mood: "royal", skin: "bunny", color: "#8b5cf6", headwear: "crown", eyewear: "blush", neckwear: "bowtie", tag: "Thỏ hoàng gia" },
  { mood: "cool", skin: "cat", color: "#475569", headwear: "none", eyewear: "star", neckwear: "medal", tag: "Cố vấn cực ngầu" },
  { mood: "zen", skin: "sprout", color: "#10b981", headwear: "halo", eyewear: "round", neckwear: "none", tag: "Mầm xanh bình yên" },
  { mood: "sky", skin: "owl", color: "#0ea5e9", headwear: "crown", eyewear: "round", neckwear: "bowtie", tag: "Cú mây thanh lịch" },
  { mood: "sunny", skin: "bunny", color: "#f97316", headwear: "bow", eyewear: "blush", neckwear: "scarf", tag: "Thỏ cam rạng rỡ" },
  { mood: "cool", skin: "shiba", color: "#0ea5e9", headwear: "grad", eyewear: "star", neckwear: "medal", tag: "Shiba thủ khoa" },
];

// Unicode-safe word boundary helper (JS \b breaks on Vietnamese diacritics like đ, ỏ, ệ, ơ)
function wb(pattern) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`, "iu");
}

// Teaching / office work keywords — if present alongside pet keywords, treat as a MIXED request
// (apply the pet look immediately, then still run the AI teaching task!).
const TEACHING_TASK_RX = wb(
  "soạn|giáo\\s*án|khbd|2345|phiếu\\s*bài\\s*tập|đề\\s*thi|đề\\s*kiểm\\s*tra|bài\\s*kiểm\\s*tra|nhận\\s*xét|thông\\s*tư\\s*27|tt27|bảng\\s*điểm|vnedu|smas|chấm\\s*bài|mở\\s*lớp|tạo\\s*lớp|giao\\s*bài|học\\s*sinh|phụ\\s*huynh|tóm\\s*tắt\\s*file|dịch\\s*đoạn|giải\\s*bài|powerpoint|slide|excel|word|docx|xlsx|pdf"
);

// Subject gate: confirms user is talking about styling the Pet / assistant avatar
const PET_SUBJECT_RX = wb(
  "con\\s*pet|bé\\s*pet|pet|linh\\s*vật|avatar|ngoại\\s*hình|skin|trang\\s*phục|phụ\\s*kiện|bé\\s*cú|trợ\\s*lý|giao\\s*diện\\s*(?:pet|con\\s*pet|bé\\s*cú|trợ\\s*lý|của\\s*(?:m|em|bạn))|tự\\s*(?:chỉnh|phối|thay\\s*đồ|làm\\s*đẹp|đổi\\s*giao\\s*diện|đổi\\s*style|trang\\s*trí)(?:\\s*(?:cho\\s*(?:t|tôi|tao|mình|cô|thầy|anh|chị)|đi|nhé|xem|lại))?"
);

// Action gate: confirms user wants an appearance change
const STYLE_ACTION_RX = wb(
  "chỉnh|đổi|thay|phối|mặc|đội|đeo|cài|quàng|tháo|bỏ|cởi|tô|nhuộm|chọn|random|ngẫu\\s*nhiên|tân\\s*trang|biến\\s*hình|trang\\s*trí|làm\\s*mới|thiết\\s*kế|đặt\\s*tên|gọi\\s*là"
);

const AUTO_SURPRISE_RX = wb(
  "tự\\s*(?:chỉnh|phối|chọn|đổi|thiết\\s*kế|làm\\s*đẹp|trang\\s*trí|quyết)|tùy\\s*(?:m|ý|em|bạn)|sao\\s*cho\\s*(?:đẹp|xinh|ngầu|hợp|bắt\\s*mắt)|random|ngẫu\\s*nhiên|đổi\\s*gió|bất\\s*ngờ|kiểu\\s*khác|bộ\\s*khác|style\\s*khác"
);

function pickFreshCuratedLook(cur, preferredMood = "") {
  let pool = CURATED_LOOKS.filter((x) => !(x.skin === cur.skin && x.color === cur.color));
  if (!pool.length) pool = [...CURATED_LOOKS];
  if (preferredMood) {
    const moodHits = pool.filter((x) => x.mood === preferredMood);
    if (moodHits.length) pool = moodHits;
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

const MOOD_RULES = [
  ["cool", wb("ngầu|chất|cá\\s*tính|tổng\\s*tài|lạnh\\s*lùng|đen|kính\\s*râm")],
  ["cute", wb("dễ\\s*thương|cute|đáng\\s*yêu|xinh|ngọt|bánh\\s*bèo|nữ\\s*tính")],
  ["royal", wb("sang|hoàng\\s*gia|quý\\s*tộc|vip|vương\\s*miện|nữ\\s*hoàng|vua")],
  ["zen", wb("dịu|bình\\s*yên|nhẹ\\s*nhàng|thư\\s*giãn|chữa\\s*lành|mát\\s*mắt|mệnh\\s*mộc")],
  ["sky", wb("mệnh\\s*thủy|thanh\\s*lịch|trời|biển")],
  ["sunny", wb("năng\\s*động|tươi|rực\\s*rỡ|vui|ấm|mệnh\\s*kim|mệnh\\s*thổ")],
  ["scholar", wb("bác\\s*học|giáo\\s*viên|học\\s*thuật|trí\\s*thức|nghiêm\\s*túc|chuẩn\\s*mực|mệnh\\s*hỏa")],
];

function detectMoodHint(low) {
  for (const [mood, rx] of MOOD_RULES) {
    if (rx.test(low)) return mood;
  }
  return "";
}

const RX_SKIN_SHIBA = wb("shiba|cún|chó|gâu");
const RX_SKIN_BUNNY = wb("thỏ|bunny");
const RX_SKIN_CAT = wb("mèo|miu|hoàng\\s*thượng|cat");
const RX_SKIN_SPROUT = wb("mầm|cây|lá|sprout");
const RX_SKIN_OWL = wb("(?:sang|thành|hình|con|kiểu)\\s+(?:chim\\s*)?cú|cú\\s*(?:mèo|bác\\s*học)");

const RX_COLOR_PINK = wb("hồng|sakura|đào|phấn");
const RX_COLOR_PURPLE = wb("tím|khoai\\s*môn|lavender");
const RX_COLOR_SKY = wb("xanh\\s*dương|xanh\\s*biển|xanh\\s*da\\s*trời|xanh\\s*mây|lam|mệnh\\s*thủy");
const RX_COLOR_GREEN = wb("xanh\\s*lá|xanh\\s*ngọc|xanh\\s*lục|lục|ngọc\\s*bích|mệnh\\s*mộc");
const RX_COLOR_AMBER = wb("vàng|mật\\s*ong|hoàng\\s*kim|nắng|mệnh\\s*kim|mệnh\\s*thổ");
const RX_COLOR_ORANGE = wb("cam\\s*quýt|màu\\s*cam|cam\\s*tươi");
const RX_COLOR_SLATE = wb("xám|đen|khói|than|bạc|tối");
const RX_COLOR_RED = wb("đỏ|gạch|mệnh\\s*hỏa");
const RX_COLOR_BLUE_GENERIC = wb("xanh");

const RX_HEAD_NONE = wb("(?:bỏ|tháo|cởi|không\\s*đội)\\s*(?:mũ|nón|vương\\s*miện|nơ\\s*đầu|vòng\\s*sao)");
const RX_HEAD_CROWN = wb("vương\\s*miện|hoàng\\s*gia|vua|nữ\\s*hoàng");
const RX_HEAD_BERET = wb("mũ\\s*họa\\s*sĩ|mũ\\s*nồi|beret");
const RX_HEAD_HALO = wb("vòng\\s*sao|hào\\s*quang|thiên\\s*thần|lấp\\s*lánh");
const RX_HEAD_BOW_EXPLICIT = wb("cài\\s*nơ|nơ\\s*đầu|nơ\\s*xinh|đeo\\s*nơ\\s*hồng|nơ\\s*tai");
const RX_HEAD_BOW_WORD = wb("nơ");
const RX_HEAD_GRAD = wb("mũ\\s*tốt\\s*nghiệp|mũ\\s*cử\\s*nhân|cử\\s*nhân|tốt\\s*nghiệp|đội\\s*mũ|thêm\\s*mũ");

const RX_EYE_NONE = wb("(?:bỏ|tháo|cởi|không\\s*đeo)\\s*kính");
const RX_EYE_STAR = wb("kính\\s*râm|kính\\s*đen|kính\\s*mát|kính\\s*ngầu");
const RX_EYE_BLUSH = wb("má\\s*hồng|ửng\\s*hồng");
const RX_EYE_ROUND = wb("đeo\\s*kính|kính\\s*tròn|thêm\\s*kính|mắt\\s*kính|kính\\s*cận");

const RX_NECK_NONE = wb("(?:bỏ|tháo|cởi|không\\s*đeo)\\s*(?:khăn|nơ\\s*cổ|huy\\s*hiệu|huy\\s*chương|phụ\\s*kiện\\s*cổ)");
const RX_NECK_SCARF = wb("khăn\\s*quàng|khăn\\s*ấm|quàng\\s*khăn|khăn\\s*len");
const RX_NECK_BOWTIE = wb("nơ\\s*cổ|thắt\\s*nơ");
const RX_NECK_MEDAL = wb("huy\\s*hiệu|huy\\s*chương|sao\\s*vàng");

function extractExplicitTraits(rawText, low) {
  const traits = {};

  // 1. Name extraction ("đổi tên pet thành Mochi", "đặt tên là Bé Na")
  const nameMatch = rawText.match(
    /(?:đổi\s*tên|đặt\s*tên)(?:\s+(?:con\s*pet|pet|trợ\s*lý|bé\s*cú|em))?\s+(?:thành|là|sang)\s+["'“”]?([^"'“”,.;!\n]{2,22})["'“”]?/i
  );
  if (nameMatch && nameMatch[1]) {
    const candidate = nameMatch[1].replace(/\s+(?:và|rồi|đi|nhé|nha|giúp).*$/i, "").trim();
    if (candidate) traits.name = candidate;
  }

  // 2. Mascot / Skin
  if (RX_SKIN_SHIBA.test(low)) traits.skin = "shiba";
  else if (RX_SKIN_BUNNY.test(low)) traits.skin = "bunny";
  else if (RX_SKIN_CAT.test(low)) traits.skin = "cat";
  else if (RX_SKIN_SPROUT.test(low)) traits.skin = "sprout";
  else if (RX_SKIN_OWL.test(low)) traits.skin = "owl";

  // 3. Color (explicit #hex or Vietnamese color/element names)
  const hexMatch = low.match(/#[0-9a-f]{6}(?![0-9a-f])/i);
  if (hexMatch) {
    traits.color = hexMatch[0].toLowerCase();
  } else if (RX_COLOR_PINK.test(low)) {
    traits.color = "#ec4899";
  } else if (RX_COLOR_PURPLE.test(low)) {
    traits.color = "#8b5cf6";
  } else if (RX_COLOR_SKY.test(low)) {
    traits.color = "#0ea5e9";
  } else if (RX_COLOR_GREEN.test(low)) {
    traits.color = "#10b981";
  } else if (RX_COLOR_AMBER.test(low)) {
    traits.color = "#f59e0b";
  } else if (RX_COLOR_ORANGE.test(low)) {
    traits.color = "#f97316";
  } else if (RX_COLOR_SLATE.test(low)) {
    traits.color = "#475569";
  } else if (RX_COLOR_RED.test(low)) {
    traits.color = "#d64631";
  } else if (RX_COLOR_BLUE_GENERIC.test(low)) {
    traits.color = traits.skin === "sprout" ? "#10b981" : "#0ea5e9";
  }

  // 4. Headwear
  if (RX_HEAD_NONE.test(low)) {
    traits.headwear = "none";
  } else if (RX_HEAD_CROWN.test(low)) {
    traits.headwear = "crown";
  } else if (RX_HEAD_BERET.test(low)) {
    traits.headwear = "beret";
  } else if (RX_HEAD_HALO.test(low)) {
    traits.headwear = "halo";
  } else if (RX_HEAD_BOW_EXPLICIT.test(low) || (RX_HEAD_BOW_WORD.test(low) && !RX_NECK_BOWTIE.test(low))) {
    traits.headwear = "bow";
  } else if (RX_HEAD_GRAD.test(low)) {
    traits.headwear = "grad";
  }

  // 5. Eyewear / Face
  if (RX_EYE_NONE.test(low)) {
    traits.eyewear = "none";
  } else if (RX_EYE_STAR.test(low)) {
    traits.eyewear = "star";
  } else if (RX_EYE_BLUSH.test(low)) {
    traits.eyewear = "blush";
  } else if (RX_EYE_ROUND.test(low)) {
    traits.eyewear = "round";
  }

  // 6. Neckwear
  if (RX_NECK_NONE.test(low)) {
    traits.neckwear = "none";
  } else if (RX_NECK_SCARF.test(low)) {
    traits.neckwear = "scarf";
  } else if (RX_NECK_BOWTIE.test(low)) {
    traits.neckwear = "bowtie";
  } else if (RX_NECK_MEDAL.test(low)) {
    traits.neckwear = "medal";
  }

  return traits;
}

function buildAppearanceSummary(nextCfg, { autoTag = "", prevName = "" } = {}) {
  const norm = normalizePetConfig(nextCfg);
  const skinLbl = SKIN_LABELS[norm.skin] || "Cú Bác Học";
  const colorLbl = COLOR_LABELS[norm.color] || norm.color;

  const extras = [];
  if (norm.headwear !== "none") extras.push(HEAD_LABELS[norm.headwear] || norm.headwear);
  if (norm.eyewear !== "none") extras.push(EYE_LABELS[norm.eyewear] || norm.eyewear);
  if (norm.neckwear !== "none") extras.push(NECK_LABELS[norm.neckwear] || norm.neckwear);

  const outfitStr = extras.length ? extras.join(" · ") : "Phong cách tối giản tự nhiên";
  const nameChanged = nextCfg.name && nextCfg.name !== prevName;

  const lines = [];
  if (autoTag) {
    lines.push(`Em vừa tự phối diện mạo mới theo phong cách **${autoTag}** rồi đây ạ:`);
  } else {
    lines.push("Em đã thay diện mạo mới ngay trên màn hình rồi ạ:");
  }
  if (nameChanged) {
    lines.push(`- Tên mới: **${nextCfg.name}**`);
  }
  lines.push(`- Linh vật: **${skinLbl}** · Tông màu **${colorLbl}**`);
  lines.push(`- Phụ kiện: **${outfitStr}**`);
  lines.push("Thầy/cô muốn đổi kiểu khác cứ bảo *“tự phối bộ khác”* hoặc bấm biểu tượng **⚙ Tùy chỉnh** để thử trực tiếp trên sân khấu nhé!");
  return lines.join("\n");
}

function analyzePetStylePrompt(rawPrompt, currentUiConfig = {}) {
  const text = String(rawPrompt || "").trim();
  if (!text || text.length > 360) return { matched: false };
  const low = text.toLowerCase();

  const hasSubject = PET_SUBJECT_RX.test(low);
  const hasAction = STYLE_ACTION_RX.test(low);
  const isAutoSurprise = AUTO_SURPRISE_RX.test(low);

  // Must pass subject + action gates (or explicit "m tự chỉnh cho t" with pet/style context)
  const shorthandSelfStyle =
    /^\s*(?:m|em|bạn|cú(?:\s*ơi)?)\s+tự\s+(?:chỉnh|phối|đổi|chọn|làm\s*đẹp|thiết\s*kế)\s+(?:cho\s+(?:t|tôi|tao|mình|cô|thầy)|lại|đi|nhé|xem)/i.test(text) &&
    !TEACHING_TASK_RX.test(low);

  if (!((hasSubject && (hasAction || isAutoSurprise)) || shorthandSelfStyle)) {
    return { matched: false };
  }

  const curNorm = normalizePetConfig(currentUiConfig);
  const explicit = extractExplicitTraits(text, low);
  const mood = detectMoodHint(low);
  const hasExplicitVisual = Boolean(
    explicit.skin || explicit.color || explicit.headwear || explicit.eyewear || explicit.neckwear || explicit.name
  );

  let autoTag = "";
  let basePatch = {};

  if (isAutoSurprise || shorthandSelfStyle || (!hasExplicitVisual && mood)) {
    const picked = pickFreshCuratedLook(curNorm, mood);
    autoTag = picked.tag;
    basePatch = {
      skin: picked.skin,
      color: picked.color,
      headwear: picked.headwear,
      eyewear: picked.eyewear,
      neckwear: picked.neckwear,
    };
  } else if (!hasExplicitVisual) {
    // Mentioned pet + change verb without specifics (e.g. "đổi giao diện pet đi") -> roll fresh curated look!
    const picked = pickFreshCuratedLook(curNorm, "");
    autoTag = picked.tag;
    basePatch = {
      skin: picked.skin,
      color: picked.color,
      headwear: picked.headwear,
      eyewear: picked.eyewear,
      neckwear: picked.neckwear,
    };
  }

  const mergedVisual = normalizePetConfig({
    ...curNorm,
    ...basePatch,
    ...explicit,
  });

  const patch = {
    ...mergedVisual,
  };
  if (explicit.name) {
    patch.name = explicit.name;
  }

  const hasTeachingWork = TEACHING_TASK_RX.test(low);
  const nextFull = { ...currentUiConfig, ...patch };
  const replyText = buildAppearanceSummary(nextFull, {
    autoTag,
    prevName: currentUiConfig.name || "",
  });

  return {
    matched: true,
    isPurePetRequest: !hasTeachingWork,
    patch,
    autoTag,
    replyText,
  };
}

function rollRandomLook(currentUiConfig = {}) {
  const curNorm = normalizePetConfig(currentUiConfig);
  const picked = pickFreshCuratedLook(curNorm, "");
  return {
    tag: picked.tag,
    patch: normalizePetConfig({
      ...curNorm,
      skin: picked.skin,
      color: picked.color,
      headwear: picked.headwear,
      eyewear: picked.eyewear,
      neckwear: picked.neckwear,
    }),
  };
}

module.exports = {
  analyzePetStylePrompt,
  rollRandomLook,
  CURATED_LOOKS,
};
