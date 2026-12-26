const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  screen,
  shell,
  dialog,
  globalShortcut,
  nativeImage,
  session,
  Tray,
  Menu,
  desktopCapturer,
} = require("electron");
const { OpenCodeBridge } = require("./bridge");
const { VoiceBridge } = require("./voice-bridge");
const { ScreenReaderEngine } = require("./screen-reader");
const { AuthManager, DEFAULT_SERVER_URL } = require("./auth");
const { DataSteward } = require("./data-steward");
const { analyzePetStylePrompt } = require("./pet-styler");
const { UpdateManager } = require("./updater");
const { TutorManager } = require("./tutor-manager");
const {
  analyzeForClarification,
  compileClarifiedPrompt,
  extractAiClarifySpec,
} = require("./clarify-engine");

const WORKSPACE_DIR = app.isPackaged
  ? (fs.existsSync(path.join(app.getPath("documents"), "TeacherPet"))
      ? path.join(app.getPath("documents"), "TeacherPet")
      : path.join(app.getPath("documents"), "EduAgent"))
  : path.join(__dirname, "..", "workspace");
const SEED_WORKSPACE_DIR = app.isPackaged
  ? path.join(process.resourcesPath, "workspace-seed")
  : null;
const ASSISTANT_DIR = path.join(WORKSPACE_DIR, ".assistant");
const TMP_DIR = path.join(ASSISTANT_DIR, "tmp");
const UI_CONFIG_PATH = path.join(ASSISTANT_DIR, "ui_config.json");
const VOICE_PROFILE_PATH = path.join(ASSISTANT_DIR, "voice_profile.json");
const SKY_ACTIONS_PATH = path.join(ASSISTANT_DIR, "sky_actions.json");
const USER_STATE_PATH = path.join(ASSISTANT_DIR, "user_state.yaml");

function yamlStr(v) {
  return JSON.stringify(String(v || "").trim());
}

function writeInitialTeacherProfile(profile = {}) {
  const teacherName = String(profile.teacherName || "").trim();
  const homeroomClass = String(profile.homeroomClass || "").trim();
  const curriculum = String(profile.curriculum || "").trim();
  const countNum = Number(profile.studentCount);
  const studentCount = Number.isFinite(countNum) && countNum > 0 ? Math.round(countNum) : null;
  const subjects = String(profile.subjects || "")
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);

  if (!teacherName && !homeroomClass && !curriculum && !studentCount && !subjects.length) {
    return;
  }

  const subjectsBlock = subjects.length
    ? subjects.map((s) => `    - ${yamlStr(s)}`).join("\n")
    : "  subjects: []";
  const yaml = [
    "teacher_profile:",
    `  teacher_name: ${yamlStr(teacherName)}`,
    '  school_level: "Tiểu học"',
    `  curriculum: ${yamlStr(curriculum)}`,
    `  homeroom_class: ${yamlStr(homeroomClass)}`,
    `  student_count: ${studentCount === null ? "null" : studentCount}`,
    subjects.length ? `  subjects:\n${subjectsBlock}` : subjectsBlock,
    '  class_notes: ""',
    "active_workbench:",
    "  current_week: null",
    '  current_math_topic: ""',
    '  current_vietnamese_topic: ""',
    '  exam_stage: ""',
    '  last_deliverable: ""',
    "style_preferences:",
    '  - "Trình bày gọn gàng, thân thiện, cỡ chữ tối thiểu 13.5pt Times New Roman khi xuất phiếu/giáo án."',
    "feedback_rules:",
    '  - "Nhận xét Thông tư 27 gắn kỹ năng cụ thể, tránh câu chung chung."',
    '  - "Khi thầy cô nói \'giới thiệu về mình/bản thân\', hiểu là trợ lý tự giới thiệu về chính mình, không phải giới thiệu hồ sơ giáo viên."',
    "last_session_handoff: []",
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(USER_STATE_PATH), { recursive: true });
  fs.writeFileSync(USER_STATE_PATH, yaml, "utf-8");
}

function copyMissingRecursive(srcDir, dstDir) {
  if (!srcDir || !fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name === "tmp" || entry.name === "session_state.json") continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyMissingRecursive(srcPath, dstPath);
    } else if (!fs.existsSync(dstPath)) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function ensureWorkspaceReady() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  if (app.isPackaged && SEED_WORKSPACE_DIR) {
    copyMissingRecursive(SEED_WORKSPACE_DIR, WORKSPACE_DIR);
  }
  if (!dataSteward) dataSteward = new DataSteward(WORKSPACE_DIR);
  dataSteward.ensureDrawers();
}

const { getOpencodeDesktopPath } = require("./platform-paths");
const OPENCODE_DESKTOP_EXE = getOpencodeDesktopPath();

const PET_SIZE = 84;
const POPUP_SIZE = { w: 356, h: 432 };
const DROP_SIZE = { w: 300, h: 210 };
const ONSCREEN_SIZE = { w: 368, h: 240 };
const BUBBLE_SIZE = { w: 238, h: 78 };
const GAP = 12;
const MARGIN = 8;

let petWin = null;
let popupWin = null;
let onscreenWin = null;
let hudWin = null;
let workspaceWin = null;
let tray = null;
let bridge = null;
let voiceBridge = null;
let screenReader = null;
let authManager = null;
let dataSteward = null;
let updateManager = null;
let tutorManager = null;
let pendingWorkspaceView = "chat";
let tourState = { active: false, step: 0, total: 10 };
const TOUR_TOTAL_STEPS = 10;
const TOUR_WORKSPACE_START_STEP = 6;
let watchers = [];
let popupKind = "none"; // "none" | "drawer" | "drop"
let petPos = { x: 0, y: 0 };
let dragOffset = null;
let onscreenWidth = ONSCREEN_SIZE.w;
let onscreenHeight = ONSCREEN_SIZE.h;
let onscreenCompact = false;
let onscreenAutoHideTimer = null;
let hudAutoClearTimer = null;
let quickTimerInterval = null;
let quickTimerRemaining = 0;

function readJsonSafe(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf-8")); } catch { return fallback; }
}

function writeJsonSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

function readVoiceProfile() {
  const raw = readJsonSafe(VOICE_PROFILE_PATH, {});
  const samples = Array.isArray(raw.samples)
    ? raw.samples.filter((s) => s && Array.isArray(s.embedding) && s.embedding.length >= 32)
    : [];
  const sens = ["relaxed", "balanced", "strict"].includes(raw.sensitivity) ? raw.sensitivity : "balanced";
  return {
    enabled: Boolean(raw.enabled && samples.length > 0),
    sensitivity: sens,
    engine: raw.engine || (voiceBridge && voiceBridge.speakerEngine) || "campplus-192d",
    samples,
    updatedAt: raw.updatedAt || null,
  };
}

function summarizeVoiceProfile(prof = null) {
  const p = prof || readVoiceProfile();
  const samples = Array.isArray(p.samples) ? p.samples : [];
  return {
    enabled: Boolean(p.enabled && samples.length > 0),
    enrolled: samples.length > 0,
    sampleCount: samples.length,
    sensitivity: p.sensitivity || "balanced",
    engine: p.engine || (voiceBridge && voiceBridge.speakerEngine) || "campplus-192d",
    updatedAt: p.updatedAt || null,
    samples: samples.map((s, i) => ({
      id: Number(s.id) || i + 1,
      phrase: s.phrase || "",
      text: s.text || "",
      createdAt: s.createdAt || "",
    })),
  };
}

function armPetEchoGuard(durationMs = 1100) {
  if (petWin && !petWin.isDestroyed()) {
    petWin.webContents.send("voice-echo-guard", {
      durationMs: Math.max(450, Math.min(25000, Math.round(Number(durationMs) || 1100))),
    });
  }
}

function broadcast(channel, payload) {
  for (const w of [petWin, popupWin, onscreenWin, workspaceWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function overlapArea(a, b) {
  const ox = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const oy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ox * oy;
}

// ===== Zero-Overlap Smart Auto-Docking around petWin (avoids Pet, Popup & Workspace) =====
// Uses exact petPos + PET_SIZE constants (never drifts at 125%+ Windows DPI)
function computeDockedBounds(childW, childH, { avoidWindows = [] } = {}) {
  if (!petWin || petWin.isDestroyed()) return { x: 100, y: 100, width: childW, height: childH };
  const pb = { x: petPos.x, y: petPos.y, width: PET_SIZE, height: PET_SIZE };
  const wa = screen.getDisplayMatching(pb).workArea;
  const w = Math.min(childW, wa.width - MARGIN * 2);
  const h = Math.min(childH, wa.height - MARGIN * 2);

  const clampX = (x) => Math.max(wa.x + MARGIN, Math.min(x, wa.x + wa.width - w - MARGIN));
  const clampY = (y) => Math.max(wa.y + MARGIN, Math.min(y, wa.y + wa.height - h - MARGIN));

  const petCenterX = pb.x + pb.width / 2;
  const petCenterY = pb.y + pb.height / 2;
  const horizAlignX = clampX(petCenterX >= wa.x + wa.width / 2 ? pb.x + pb.width - w : pb.x);
  const vertAlignY = clampY(petCenterY - h / 2);

  const spaceRight = wa.x + wa.width - MARGIN - (pb.x + pb.width + GAP);
  const spaceLeft = pb.x - GAP - (wa.x + MARGIN);

  const sideCandidates =
    spaceRight >= spaceLeft
      ? [
          { name: "right", x: pb.x + pb.width + GAP, y: vertAlignY, width: w, height: h },
          { name: "left", x: pb.x - GAP - w, y: vertAlignY, width: w, height: h },
        ]
      : [
          { name: "left", x: pb.x - GAP - w, y: vertAlignY, width: w, height: h },
          { name: "right", x: pb.x + pb.width + GAP, y: vertAlignY, width: w, height: h },
        ];

  const candidates = [
    { name: "above", x: horizAlignX, y: pb.y - GAP - h, width: w, height: h },
    { name: "below", x: horizAlignX, y: pb.y + pb.height + GAP, width: w, height: h },
    ...sideCandidates,
    { name: "left-top", x: pb.x - GAP - w, y: pb.y - h + PET_SIZE, width: w, height: h },
    { name: "right-top", x: pb.x + pb.width + GAP, y: pb.y - h + PET_SIZE, width: w, height: h },
  ];

  // Weighted obstacles: never touch Pet (weight 10), avoid Popup (weight 6), avoid Workspace (weight 2)
  const obstacles = [
    {
      rect: { x: pb.x - 4, y: pb.y - 4, width: pb.width + 8, height: pb.height + 8 },
      weight: 10,
    },
  ];
  for (const item of avoidWindows) {
    const win = item && item.win ? item.win : item;
    const weight = item && item.weight ? item.weight : 4;
    if (!win || win.isDestroyed() || !win.isVisible()) continue;
    try {
      const b = win.getBounds();
      if (b && b.width > 0 && b.height > 0) {
        obstacles.push({
          rect: { x: b.x - 6, y: b.y - 6, width: b.width + 12, height: b.height + 12 },
          weight,
        });
      }
    } catch {}
  }

  const scoreRect = (r) => {
    let total = 0;
    for (const ob of obstacles) {
      total += overlapArea(r, ob.rect) * ob.weight;
    }
    return total;
  };

  // Pass 1: pick first candidate 100% inside workArea with ZERO overlap against all obstacles
  for (const c of candidates) {
    const insideX = c.x >= wa.x + MARGIN && c.x + c.width <= wa.x + wa.width - MARGIN;
    const insideY = c.y >= wa.y + MARGIN && c.y + c.height <= wa.y + wa.height - MARGIN;
    if (insideX && insideY && scoreRect(c) === 0) {
      return { x: Math.round(c.x), y: Math.round(c.y), width: Math.round(c.width), height: Math.round(c.height) };
    }
  }

  // Pass 2: pick clamped candidate with minimum weighted overlap (always keeps clear of Pet & Popup first)
  let best = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const clamped = {
      x: Math.round(clampX(c.x)),
      y: Math.round(clampY(c.y)),
      width: Math.round(w),
      height: Math.round(h),
    };
    const sc = scoreRect(clamped);
    if (sc < bestScore) {
      bestScore = sc;
      best = clamped;
    }
  }
  return best || { x: Math.round(horizAlignX), y: Math.round(vertAlignY), width: Math.round(w), height: Math.round(h) };
}

function getOnScreenAvoidList() {
  const list = [];
  if (popupWin && !popupWin.isDestroyed() && popupWin.isVisible()) {
    list.push({ win: popupWin, weight: 6 });
  }
  if (workspaceWin && !workspaceWin.isDestroyed() && workspaceWin.isVisible()) {
    list.push({ win: workspaceWin, weight: 2 });
  }
  return list;
}

// CRITICAL Windows 125%+ DPI fix:
// NEVER call win.setPosition() on frameless transparent windows — Electron 35 inflates
// width/height by +1px per call until the invisible window balloons across the entire desktop.
// Always call win.setBounds() with explicit fixed integer width & height.
function applyWindowBounds(win, bounds) {
  if (!win || win.isDestroyed()) return;
  win.setBounds(
    {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    },
    false
  );
}

function repositionDockedWindows() {
  if (popupWin && !popupWin.isDestroyed() && popupWin.isVisible()) {
    const sz = popupKind === "drop" ? DROP_SIZE : POPUP_SIZE;
    applyWindowBounds(popupWin, computeDockedBounds(sz.w, sz.h));
  }
  if (onscreenWin && !onscreenWin.isDestroyed() && onscreenWin.isVisible()) {
    applyWindowBounds(
      onscreenWin,
      computeDockedBounds(onscreenWidth, onscreenHeight, { avoidWindows: getOnScreenAvoidList() })
    );
  }
}

function hardenWindowNavigation(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (ev, url) => {
    if (!String(url || "").startsWith("file://")) {
      ev.preventDefault();
    }
  });
}

const BLOCKED_OPEN_EXTS = new Set([
  ".exe", ".bat", ".cmd", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
  ".scr", ".msi", ".msp", ".com", ".hta", ".cpl", ".reg", ".jar", ".app", ".command", ".sh",
]);

function isSafeUserOpenPath(targetPath, { allowDirectory = true, checkBlockedExt = true } = {}) {
  if (!targetPath || typeof targetPath !== "string") return false;
  let resolved;
  try {
    resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) return false;
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      if (!allowDirectory) return false;
    } else if (checkBlockedExt) {
      const ext = path.extname(resolved).toLowerCase();
      if (BLOCKED_OPEN_EXTS.has(ext)) return false;
    }
  } catch {
    return false;
  }

  const allowedRoots = [WORKSPACE_DIR, TMP_DIR];
  for (const key of ["userData", "desktop", "downloads", "documents"]) {
    try {
      const p = app.getPath(key);
      if (p) allowedRoots.push(p);
    } catch {}
  }

  const normTarget = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return allowedRoots.filter(Boolean).some((root) => {
    const r = path.resolve(root);
    const normRoot = process.platform === "win32" ? r.toLowerCase() : r;
    return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
  });
}

function createFramelessOverlay(opts) {
  const win = new BrowserWindow({
    title: "",
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    hasShadow: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    ...opts,
  });
  win.setMenu(null);
  win.setAlwaysOnTop(true, "pop-up-menu");
  hardenWindowNavigation(win);
  return win;
}

function applyPureOverlayWin32(windows) {
  if (process.platform === "darwin") {
    for (const w of windows) {
      if (w && !w.isDestroyed()) {
        try { w.setContentProtection(true); } catch {}
        try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
      }
    }
    return;
  }
  if (process.platform !== "win32") return;
  const hwnds = windows
    .filter((w) => w && !w.isDestroyed())
    .map((w) => {
      const buf = w.getNativeWindowHandle();
      return (buf.length >= 8 ? buf.readBigInt64LE(0) : BigInt(buf.readInt32LE(0))).toString();
    });
  if (!hwnds.length) return;

  // Strip Win32 non-client caption rendering + WDA_EXCLUDEFROMCAPTURE so overlays never appear in screenshots
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PureOverlay {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int idx, int val);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint dwAffinity);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int val, int sz);
  public static void Fix(long raw) {
    IntPtr h = new IntPtr(raw);
    int policy = 1; // DWMNCRP_DISABLED
    DwmSetWindowAttribute(h, 2, ref policy, 4);
    int st = GetWindowLong(h, -16);
    st = (st & ~0x00CF0000) | unchecked((int)0x80000000); // clear WS_CAPTION|WS_THICKFRAME|WS_SYSMENU|WS_MINIMIZEBOX|WS_MAXIMIZEBOX, set WS_POPUP
    SetWindowLong(h, -16, st);
    int ex = GetWindowLong(h, -20);
    ex |= 0x00000080; // WS_EX_TOOLWINDOW
    SetWindowLong(h, -20, ex);
    SetWindowDisplayAffinity(h, 0x00000011); // WDA_EXCLUDEFROMCAPTURE (Win10 2004+ / Win11)
    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);
  }
}
"@
foreach ($id in @(${hwnds.join(",")})) { [PureOverlay]::Fix([long]$id) }
`;
  const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", script], {
    windowsHide: true,
    stdio: "ignore",
  });
  child.on("error", () => {});
}

function createOverlayWindows() {
  const { workArea } = screen.getPrimaryDisplay();
  petPos = {
    x: workArea.x + workArea.width - PET_SIZE - 18,
    y: workArea.y + workArea.height - PET_SIZE - 18,
  };

  // 1. Floating Pet Orb ONLY (84x84 exact, skipTaskbar, non-focusable)
  petWin = createFramelessOverlay({
    width: PET_SIZE,
    height: PET_SIZE,
    x: petPos.x,
    y: petPos.y,
    focusable: false,
  });
  petWin.loadFile(path.join(__dirname, "renderer", "pet.html"));

  // 2. Mode 2 Basic Summary Popup (tight-fit card ONLY, skipTaskbar)
  popupWin = createFramelessOverlay({
    width: POPUP_SIZE.w,
    height: POPUP_SIZE.h,
    show: false,
  });
  popupWin.loadFile(path.join(__dirname, "renderer", "popup.html"));

  // 3. Mode 1 Direct On-Screen Floating Card (focusable when clicked for follow-up, showInactive on pop)
  onscreenWin = createFramelessOverlay({
    width: ONSCREEN_SIZE.w,
    height: ONSCREEN_SIZE.h,
    show: false,
    focusable: true,
  });
  onscreenWin.loadFile(path.join(__dirname, "renderer", "onscreen.html"));

  // 4. Fullscreen Click-Through Skydive Annotation HUD
  const primaryBounds = screen.getPrimaryDisplay().bounds;
  hudWin = createFramelessOverlay({
    x: primaryBounds.x,
    y: primaryBounds.y,
    width: primaryBounds.width,
    height: primaryBounds.height,
    show: false,
    focusable: false,
    enableLargerThanScreen: true,
  });
  hudWin.setAlwaysOnTop(true, "screen-saver");
  hudWin.setIgnoreMouseEvents(true, { forward: true });
  hudWin.loadFile(path.join(__dirname, "renderer", "hud.html"));

  for (const w of [petWin, popupWin, onscreenWin, hudWin]) {
    w.webContents.on("console-message", (ev) => {
      if (ev.level >= 2 && !String(ev.message || "").includes("Security Warning")) {
        console.error("[Renderer]", ev.message);
      }
    });
  }

  applyPureOverlayWin32([petWin, popupWin, onscreenWin, hudWin]);
}

function buildTrayMenu() {
  const upd = updateManager ? updateManager.getState() : null;
  const items = [];
  if (upd && upd.status === "ready" && upd.availableVersion) {
    items.push(
      { label: `Cập nhật v${upd.availableVersion} (Khởi động lại) →`, click: () => updateManager.applyAndRestart() },
      { type: "separator" }
    );
  }
  const uiCfg = readJsonSafe(UI_CONFIG_PATH, {});
  const wakeOn = uiCfg.wakeWordEnabled !== false;
  items.push(
    { label: "Mở / Đóng bảng trợ lý", click: () => togglePopup("drawer") },
    { label: "Nhìn màn hình giúp em", click: () => triggerScreenQuickQA() },
    {
      label: wakeOn ? "✓ Đang lắng nghe gọi 'Cú ơi...' (Tắt)" : "Bật lắng nghe gọi 'Cú ơi...'",
      click: () => {
        const next = { ...readJsonSafe(UI_CONFIG_PATH, {}), wakeWordEnabled: !wakeOn };
        writeJsonSafe(UI_CONFIG_PATH, next);
        broadcast("config-updated", { uiConfig: next });
        refreshTrayMenu();
      },
    },
    { label: "Quản lý lớp học", click: () => openWorkspaceWindow("tutor") },
    { label: "Hướng dẫn nhanh (10 bước)", click: () => startTour(0) },
    { label: "Mở thư mục tài liệu", click: () => shell.openPath(WORKSPACE_DIR) },
    { label: "Mở OpenCode Infinite", click: () => openInOpenCode() },
    { type: "separator" },
    { label: `Kiểm tra cập nhật (v${app.getVersion()})`, click: () => updateManager && updateManager.checkNow({ silent: false }) },
    { label: "Hiện / Ẩn Pet", click: () => (petWin.isVisible() ? hideAll() : petWin.showInactive()) },
    { label: "Thoát", click: () => app.quit() }
  );
  return Menu.buildFromTemplate(items);
}

function refreshTrayMenu() {
  if (tray && !tray.isDestroyed()) {
    tray.setContextMenu(buildTrayMenu());
  }
}

function createTray() {
  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#fff7f1" stroke="#d64631" stroke-width="3.2"/><circle cx="12" cy="15" r="2.8" fill="#4c2024"/><circle cx="20" cy="15" r="2.8" fill="#4c2024"/></svg>`;
  const img = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svgIcon).toString("base64")}`);
  tray = new Tray(img.resize({ width: 16, height: 16 }));
  tray.setToolTip("EduAgent — Nói 'Cú ơi...' để hỏi · Bấm đúp Pet để nhìn màn hình");
  tray.setContextMenu(buildTrayMenu());
  tray.on("click", () => {
    if (!petWin.isVisible()) petWin.showInactive();
    togglePopup("drawer");
  });
}

function hideAll() {
  if (popupWin) popupWin.hide();
  if (onscreenWin) {
    onscreenWin.hide();
    broadcast("onscreen-visibility", { visible: false });
  }
  if (hudWin && !hudWin.isDestroyed()) {
    hudWin.webContents.send("hud-update", { clear: true });
    hudWin.hide();
  }
  if (petWin) petWin.hide();
  popupKind = "none";
}

function togglePopup(kind = "drawer", forceOpen = null) {
  if (!popupWin || popupWin.isDestroyed()) return;
  const shouldOpen = forceOpen !== null ? forceOpen : !(popupWin.isVisible() && popupKind === kind);
  if (!shouldOpen) {
    popupWin.hide();
    popupKind = "none";
    return;
  }
  if (onscreenWin && onscreenWin.isVisible()) {
    onscreenWin.hide();
    broadcast("onscreen-visibility", { visible: false });
  }
  clearHudAnnotations();
  popupKind = kind;
  const sz = kind === "drop" ? DROP_SIZE : POPUP_SIZE;
  applyWindowBounds(popupWin, computeDockedBounds(sz.w, sz.h));
  popupWin.webContents.send("popup-mode", kind);
  if (bridge) popupWin.webContents.send("session-info", bridge.getSessionInfo());
  popupWin.show();
  popupWin.focus();
  if (petWin && !petWin.isDestroyed() && petWin.isVisible()) petWin.moveTop();
}

function hideOnScreenCard() {
  if (onscreenAutoHideTimer) {
    clearTimeout(onscreenAutoHideTimer);
    onscreenAutoHideTimer = null;
  }
  if (onscreenWin && !onscreenWin.isDestroyed() && onscreenWin.isVisible()) {
    onscreenWin.hide();
    broadcast("onscreen-visibility", { visible: false });
  }
}

function showOnScreenCard(payload) {
  if (!onscreenWin || onscreenWin.isDestroyed()) return;
  if (onscreenAutoHideTimer) {
    clearTimeout(onscreenAutoHideTimer);
    onscreenAutoHideTimer = null;
  }
  onscreenCompact = Boolean(payload && payload.compact);
  onscreenWidth = onscreenCompact ? BUBBLE_SIZE.w : ONSCREEN_SIZE.w;
  const minH = onscreenCompact ? 56 : 156;
  const maxH = onscreenCompact ? 132 : 390;
  const defH = onscreenCompact ? BUBBLE_SIZE.h : ONSCREEN_SIZE.h;
  onscreenHeight = Math.min(maxH, Math.max(minH, Math.round(payload.height || defH)));
  applyWindowBounds(
    onscreenWin,
    computeDockedBounds(onscreenWidth, onscreenHeight, { avoidWindows: getOnScreenAvoidList() })
  );
  onscreenWin.webContents.send("onscreen-data", payload);
  if (!onscreenWin.isVisible()) {
    onscreenWin.showInactive();
    broadcast("onscreen-visibility", { visible: true });
  }
  if (petWin && !petWin.isDestroyed() && petWin.isVisible()) petWin.moveTop();
  if (payload && Number(payload.autoHideMs) > 0) {
    onscreenAutoHideTimer = setTimeout(() => {
      onscreenAutoHideTimer = null;
      hideOnScreenCard();
    }, Number(payload.autoHideMs));
  }
}

function getFriendlyGreetingText() {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) return "Chào buổi sáng! Cần Cú xem màn hình hay giúp gì cứ nói nhé.";
  if (h >= 11 && h < 14) return "Chào buổi trưa! Cú nghe đây, cần gì cứ gọi nhé.";
  if (h >= 14 && h < 18) return "Chào buổi chiều! Cần Cú hỗ trợ gì cứ nói thẳng nhé.";
  return "Chào buổi tối! Cú sẵn sàng nghe đây ạ.";
}

function formatTimerMmSs(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function stopQuickTimer() {
  if (quickTimerInterval) {
    clearInterval(quickTimerInterval);
    quickTimerInterval = null;
  }
  quickTimerRemaining = 0;
  if (popupWin && !popupWin.isDestroyed()) {
    popupWin.webContents.send("popup-quick-cmd", { type: "timer_sync", running: false, seconds: 0 });
  }
}

async function runScreenHandoffToOpenCode(extraPrompt = "") {
  clearHudAnnotations();
  hideOnScreenCard();
  togglePopup("drawer", true);
  if (!screenReader) {
    openInOpenCode();
    return;
  }
  const handoff = await screenReader.getHandoffPayload(extraPrompt);
  if (popupWin && !popupWin.isDestroyed()) {
    if (handoff.shotPath) {
      popupWin.webContents.send("dropped-file", {
        path: handoff.shotPath,
        name: path.basename(handoff.shotPath),
      });
    }
    popupWin.webContents.send("submit-external-prompt", handoff.prompt);
  }
}

async function handleInstantQuickAction(payload = {}) {
  const type = String(payload.type || "");
  if (!type) return;

  if (type === "greet") {
    showOnScreenCard({
      compact: true,
      title: "Dạ, Cú nghe đây!",
      body: getFriendlyGreetingText(),
      height: 82,
      autoHideMs: 6500,
    });
    return;
  }

  if (type === "bye") {
    if (screenReader) screenReader.abort();
    clearHudAnnotations();
    if (popupWin && !popupWin.isDestroyed() && popupWin.isVisible()) {
      popupWin.hide();
      popupKind = "none";
    }
    broadcast("pet-state", { state: "idle", label: "" });
    showOnScreenCard({
      compact: true,
      title: "Tạm biệt nhé!",
      body: "Cần gì cứ gọi 'Cú ơi' nha.",
      height: 68,
      autoHideMs: 1500,
    });
    return;
  }

  // 1. Window & App controls
  if (type === "open_popup") {
    togglePopup("drawer", true);
    return;
  }
  if (type === "open_workspace") {
    openWorkspaceWindow("chat");
    showOnScreenCard({ compact: true, title: "Đã mở", body: "Đang mở Không gian làm việc đầy đủ.", height: 68, autoHideMs: 1800 });
    return;
  }
  if (type === "open_tutor") {
    openWorkspaceWindow("tutor");
    showOnScreenCard({ compact: true, title: "Đã mở", body: "Đang mở Quản lý lớp học.", height: 68, autoHideMs: 1800 });
    return;
  }
  if (type === "open_folder") {
    shell.openPath(WORKSPACE_DIR);
    showOnScreenCard({ compact: true, title: "Thư mục tài liệu", body: "Đã mở thư mục lưu bài trên máy.", height: 68, autoHideMs: 2000 });
    return;
  }
  if (type === "hide_pet") {
    hideAll();
    return;
  }

  // 2. Classroom tools
  if (type === "timer_start") {
    stopQuickTimer();
    const totalSec = Math.max(5, Math.min(3600, Number(payload.seconds) || 180));
    quickTimerRemaining = totalSec;
    const syncPopup = (running) => {
      if (popupWin && !popupWin.isDestroyed()) {
        popupWin.webContents.send("popup-quick-cmd", {
          type: "timer_sync",
          running,
          seconds: quickTimerRemaining,
        });
      }
    };
    syncPopup(true);
    showOnScreenCard({
      compact: true,
      title: "Đang bấm giờ",
      body: `Còn ${formatTimerMmSs(quickTimerRemaining)} — nói 'dừng đồng hồ' khi cần.`,
      height: 76,
    });
    quickTimerInterval = setInterval(() => {
      quickTimerRemaining = Math.max(0, quickTimerRemaining - 1);
      syncPopup(quickTimerRemaining > 0);
      if (quickTimerRemaining <= 0) {
        stopQuickTimer();
        if (petWin && !petWin.isDestroyed()) {
          petWin.webContents.send("play-audio", { chime: "wake" });
        }
        showOnScreenCard({
          compact: true,
          title: "Hết giờ rồi!",
          body: `Đã xong ${formatTimerMmSs(totalSec)}.`,
          height: 72,
          autoHideMs: 4500,
        });
      } else if (onscreenWin && !onscreenWin.isDestroyed() && onscreenWin.isVisible() && onscreenCompact) {
        onscreenWin.webContents.send("onscreen-data", {
          compact: true,
          title: "Đang bấm giờ",
          body: `Còn ${formatTimerMmSs(quickTimerRemaining)}`,
          height: 70,
        });
      }
    }, 1000);
    return;
  }

  if (type === "timer_stop") {
    stopQuickTimer();
    showOnScreenCard({ compact: true, title: "Đã dừng đồng hồ", body: "Bộ đếm ngược đã tắt.", height: 68, autoHideMs: 1800 });
    return;
  }

  if (type === "pick_student") {
    const max = Math.max(2, Math.min(200, Number(payload.max) || 38));
    const picked = Math.floor(Math.random() * max) + 1;
    if (popupWin && !popupWin.isDestroyed()) {
      popupWin.webContents.send("popup-quick-cmd", { type: "pick_result", picked, max });
    }
    showOnScreenCard({
      compact: true,
      title: "Quay số ngẫu nhiên",
      body: `Số **${picked}** (trong ${max} học sinh)`,
      height: 74,
      autoHideMs: 5500,
    });
    return;
  }

  if (type === "classroom_mode") {
    const enabled = Boolean(payload.enabled);
    const next = { ...readJsonSafe(UI_CONFIG_PATH, {}), classroomMode: enabled };
    writeJsonSafe(UI_CONFIG_PATH, next);
    broadcast("config-updated", { uiConfig: next });
    showOnScreenCard({
      compact: true,
      title: enabled ? "Bật chế độ lớp học" : "Tắt chế độ lớp học",
      body: enabled ? "Cú đã thu nhỏ độ sáng để đỡ vướng bảng." : "Đã quay lại chế độ bình thường.",
      height: 76,
      autoHideMs: 2600,
    });
    return;
  }

  // 3. Screen Reader & Clipboard
  if (type === "clear_hud") {
    clearHudAnnotations();
    showOnScreenCard({ compact: true, title: "Đã xóa khung", body: "Màn hình đã sạch gọn.", height: 66, autoHideMs: 1400 });
    return;
  }

  if (type === "copy_answer") {
    const text = (screenReader && screenReader.getLastAnswerText()) || "";
    if (text) {
      clipboard.writeText(text);
      showOnScreenCard({ compact: true, title: "Đã sao chép!", body: "Đã copy câu trả lời vào clipboard.", height: 70, autoHideMs: 1800 });
    } else {
      showOnScreenCard({ compact: true, title: "Chưa có nội dung", body: "Chưa có câu trả lời gần nhất để copy.", height: 70, autoHideMs: 2000 });
    }
    return;
  }

  if (type === "rescan_screen") {
    void triggerScreenQuickQA(null, { freshCapture: true });
    return;
  }

  if (type === "handoff_opencode") {
    void runScreenHandoffToOpenCode("");
    return;
  }

  // 4. Instant Offline English TTS (Chotu-TTS)
  if (type === "speak_en") {
    const phrase = String(payload.text || "").trim();
    if (!phrase || !voiceBridge) return;
    showOnScreenCard({
      compact: true,
      title: "Đang phát âm tiếng Anh",
      body: `"${phrase}"`,
      height: 76,
      autoHideMs: 4500,
    });
    const res = await voiceBridge.synthesizeEnglishTts({ text: phrase, voice: "af_heart" });
    if (res && res.ok && res.audioBase64 && petWin && !petWin.isDestroyed()) {
      armPetEchoGuard((Number(res.duration) || 2.2) * 1000 + 900);
      petWin.webContents.send("play-audio", { base64: res.audioBase64 });
    } else {
      showOnScreenCard({
        compact: true,
        title: "Chưa đọc được",
        body: (res && res.error) || "Chotu-TTS chưa sẵn sàng.",
        height: 72,
        autoHideMs: 2500,
      });
    }
    return;
  }

  // 5. Presentation & Basic OS Controls
  if (type === "slide_next" || type === "slide_prev" || type === "zoom_in" || type === "zoom_out") {
    if (screenReader) {
      await screenReader.sendKeyAction(type);
    }
    const labels = {
      slide_next: "Đã chuyển slide tiếp →",
      slide_prev: "← Đã lùi slide trước",
      zoom_in: "Đã phóng to (+)",
      zoom_out: "Đã thu nhỏ (−)",
    };
    showOnScreenCard({
      compact: true,
      title: "Điều khiển nhanh",
      body: labels[type],
      height: 66,
      autoHideMs: 1300,
    });
    return;
  }

  if (type === "save_screenshot") {
    const dir = dataSteward ? path.join(dataSteward.deliverablesDir, "Anh_Man_Hinh") : path.join(WORKSPACE_DIR, "02_Thanh_Pham", "Anh_Man_Hinh");
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
    const outPath = path.join(dir, `ManHinh_${stamp}.png`);
    const saved = screenReader ? await screenReader.saveFreshScreenshot(outPath) : null;
    if (saved) {
      showOnScreenCard({
        compact: true,
        title: "Đã lưu ảnh màn hình!",
        body: `Lưu vào 02_Thanh_Pham/Anh_Man_Hinh/${path.basename(saved)}`,
        height: 80,
        autoHideMs: 3200,
      });
    } else {
      showOnScreenCard({
        compact: true,
        title: "Chưa lưu được ảnh",
        body: "Thử lại giúp Cú nhé.",
        height: 68,
        autoHideMs: 2000,
      });
    }
  }
}

function showHudAnnotations({ boxes = [], cursorNorm = null, ttlMs = 8500 } = {}) {
  if (!hudWin || hudWin.isDestroyed()) return;
  if (hudAutoClearTimer) {
    clearTimeout(hudAutoClearTimer);
    hudAutoClearTimer = null;
  }
  const b = screen.getPrimaryDisplay().bounds;
  hudWin.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, false);
  hudWin.webContents.send("hud-update", { boxes, cursorNorm, ttlMs });
  if (!hudWin.isVisible()) hudWin.showInactive();
  if (ttlMs > 0) {
    hudAutoClearTimer = setTimeout(() => {
      hudAutoClearTimer = null;
      clearHudAnnotations();
    }, ttlMs);
  }
}

function clearHudAnnotations() {
  if (hudAutoClearTimer) {
    clearTimeout(hudAutoClearTimer);
    hudAutoClearTimer = null;
  }
  if (!hudWin || hudWin.isDestroyed()) return;
  hudWin.webContents.send("hud-update", { clear: true });
  if (hudWin.isVisible()) hudWin.hide();
}

function openWorkspaceWindow(initialView = "chat") {
  pendingWorkspaceView = initialView || "chat";
  if (workspaceWin && !workspaceWin.isDestroyed()) {
    if (workspaceWin.isMinimized()) workspaceWin.restore();
    workspaceWin.show();
    workspaceWin.focus();
    if (initialView) workspaceWin.webContents.send("ws-switch-view", initialView);
    return;
  }
  const iconPath = path.join(__dirname, "..", "assets", "icon.ico");
  workspaceWin = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 820,
    minHeight: 540,
    title: "EduAgent — Không gian làm việc & Lớp học",
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    backgroundColor: "#fff7f1",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  workspaceWin.loadFile(path.join(__dirname, "renderer", "workspace.html"));
  hardenWindowNavigation(workspaceWin);
  workspaceWin.webContents.once("did-finish-load", () => {
    if (pendingWorkspaceView && workspaceWin && !workspaceWin.isDestroyed()) {
      workspaceWin.webContents.send("ws-switch-view", pendingWorkspaceView);
    }
    if (tourState.active && workspaceWin && !workspaceWin.isDestroyed()) {
      workspaceWin.webContents.send("tour-state", tourState);
    }
  });
  workspaceWin.webContents.on("console-message", (ev) => {
    if (ev.level >= 2 && !String(ev.message || "").includes("Security Warning")) {
      console.error("[Workspace]", ev.message);
    }
  });
  workspaceWin.on("closed", () => {
    workspaceWin = null;
  });
}

async function openInOpenCode() {
  openWorkspaceWindow();
}

function startTour(startStep = 0) {
  const authSt = authManager ? authManager.getState() : null;
  if (authSt && authSt.enforced && !authSt.activated) {
    togglePopup("drawer", true);
    return tourState;
  }
  const clamped = Math.max(0, Math.min(TOUR_TOTAL_STEPS - 1, Number(startStep) || 0));
  return setTourStep(clamped, true);
}

function setTourStep(stepIndex, forceActive = false) {
  if (!forceActive && !tourState.active) return tourState;
  const clamped = Math.max(0, Math.min(TOUR_TOTAL_STEPS - 1, Number(stepIndex) || 0));
  tourState = { active: true, step: clamped, total: TOUR_TOTAL_STEPS };

  if (clamped < TOUR_WORKSPACE_START_STEP) {
    if (petWin && !petWin.isDestroyed() && !petWin.isVisible()) petWin.showInactive();
    if (!popupWin || popupWin.isDestroyed() || !popupWin.isVisible() || popupKind !== "drawer") {
      togglePopup("drawer", true);
    } else {
      popupWin.focus();
      if (petWin && !petWin.isDestroyed() && petWin.isVisible()) petWin.moveTop();
    }
  } else {
    if (popupWin && !popupWin.isDestroyed() && popupWin.isVisible()) {
      popupWin.hide();
      popupKind = "none";
    }
    const targetView = clamped >= 9 ? "tutor" : "chat";
    openWorkspaceWindow(targetView);
  }

  broadcast("tour-state", tourState);
  return tourState;
}

function finishTour() {
  tourState = { active: false, step: 0, total: TOUR_TOTAL_STEPS };
  const next = { ...readJsonSafe(UI_CONFIG_PATH, {}), tourDone: true };
  writeJsonSafe(UI_CONFIG_PATH, next);
  broadcast("config-updated", { uiConfig: next });
  broadcast("tour-state", tourState);
  return tourState;
}

async function captureScreenPng() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const wasPopup = popupWin && popupWin.isVisible();
  const wasOnscreen = onscreenWin && onscreenWin.isVisible();
  if (wasPopup) popupWin.hide();
  if (wasOnscreen) onscreenWin.hide();
  await new Promise((r) => setTimeout(r, 60));

  try {
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 1280, height: 720 },
    });
    const src = sources[0];
    if (!src) return null;
    const outPath = path.join(TMP_DIR, `screen_${Date.now()}.png`);
    fs.writeFileSync(outPath, src.thumbnail.toPNG());
    return outPath;
  } finally {
    if (wasPopup && popupWin) popupWin.showInactive();
  }
}

async function triggerScreenQuickQA(customQuestion = null, opts = {}) {
  let quotaCharged = false;
  if (authManager && authManager.isEnforced()) {
    const gate = await authManager.authorizeRun("screen_qa");
    if (!gate.allowed) {
      showOnScreenCard({ title: "Yêu cầu kích hoạt", body: gate.reason, height: 165 });
      return;
    }
    quotaCharged = !gate.offlineGrace;
  }

  const isFollowUp = Boolean(customQuestion && String(customQuestion).trim());
  const cardTitle = isFollowUp ? "Trả lời trực tiếp" : "Đọc nhanh màn hình";
  // Always clear previous turn's red HUD box immediately so old highlights never stay stuck
  clearHudAnnotations();
  broadcast("pet-state", { state: "running", label: "Đang đọc màn hình..." });
  showOnScreenCard({
    title: cardTitle,
    body: "Đang phân tích khung hình + con trỏ...",
    loading: true,
    meta: "Qwen4-VL",
    hasBoxes: false,
    height: 175,
  });

  // Primary Lane 1: Direct Skydive-Lite FPT Qwen4-35B-A3B SSE streaming + HUD grounding
  if (screenReader) {
    let lastMeta = "Qwen4-VL";
    let shownBoxesSig = "";
    const fastRes = await screenReader.askScreen({
      question: customQuestion || "",
      freshCapture: opts.freshCapture !== false,
      includeCrop: opts.includeCrop !== false,
      resetHistory: Boolean(opts.resetHistory),
      onAnnotations: (boxes, snap) => {
        if (boxes && boxes.length) {
          shownBoxesSig = JSON.stringify(boxes);
          showHudAnnotations({ boxes, cursorNorm: snap?.cursor?.norm || null, ttlMs: 9000 });
        }
      },
      onChunk: ({ text, ttftMs, annotations, snap }) => {
        const appTag = snap?.office?.app || (snap?.window?.process || "").replace(/\.exe$/i, "");
        const msTag = ttftMs ? `${ttftMs}ms` : "";
        lastMeta = [appTag, msTag].filter(Boolean).join(" · ") || "Qwen4-VL";
        if (onscreenWin && !onscreenWin.isDestroyed()) {
          onscreenWin.webContents.send("screen-stream", {
            title: cardTitle,
            text,
            done: false,
            meta: lastMeta,
            boxCount: annotations ? annotations.length : 0,
          });
        }
      },
    });

    if (fastRes.aborted) {
      clearHudAnnotations();
      broadcast("pet-state", { state: "idle", label: "" });
      return;
    }

    if (fastRes.ok && fastRes.text) {
      const appTag = fastRes.officeApp || (fastRes.windowProcess || "").replace(/\.exe$/i, "");
      const speedTag = fastRes.ttftMs ? `${fastRes.ttftMs}ms` : `${fastRes.totalMs}ms`;
      const finalMeta = [appTag, speedTag].filter(Boolean).join(" · ");
      if (fastRes.annotations && fastRes.annotations.length) {
        const nextSig = JSON.stringify(fastRes.annotations);
        if (nextSig !== shownBoxesSig) {
          showHudAnnotations({
            boxes: fastRes.annotations,
            cursorNorm: fastRes.cursor?.norm || null,
            ttlMs: 8500,
          });
        }
      } else {
        clearHudAnnotations();
      }
      if (onscreenWin && !onscreenWin.isDestroyed()) {
        onscreenWin.webContents.send("screen-stream", {
          title: cardTitle,
          text: fastRes.text,
          done: true,
          meta: finalMeta,
          boxCount: fastRes.annotations ? fastRes.annotations.length : 0,
        });
      }
      broadcast("pet-state", { state: "ready", label: "Đọc xong rồi!" });
      return;
    }
  }

  // Fallback Lane 2: OpenCode Vision Bridge if FPT fast lane unavailable
  if (bridge && bridge.isBusy()) {
    showOnScreenCard({
      title: "Đang xử lý...",
      body: "Em đang làm dở yêu cầu trước đó, thầy/cô chờ vài giây nhé!",
      height: 165,
    });
    return;
  }

  const shotPath = await captureScreenPng();
  if (!shotPath) {
    if (quotaCharged && authManager) await authManager.refundRun("screen_capture_failed");
    showOnScreenCard({ title: "Không chụp được màn hình", body: "Thử lại giúp em nhé.", height: 165 });
    return;
  }

  const question =
    customQuestion ||
    "Nhìn ảnh màn hình đang mở, tóm tắt cực ngắn gọn (tối đa 4 gạch đầu dòng dễ đọc, không dùng ký tự code hay đường dẫn raw) nội dung chính đang hiển thị và gợi ý 1 việc em có thể hỗ trợ ngay.";

  const res = await bridge.runPrompt({
    prompt: question,
    files: [shotPath],
    role: "vision",
  });
  try { fs.unlinkSync(shotPath); } catch {}

  if (quotaCharged && authManager && (res.hitLimit || res.networkOffline || res.code === -1)) {
    await authManager.refundRun(res.networkOffline ? "network_offline" : (res.hitLimit ? "upstream_429" : "cli_spawn_error"));
  }

  showOnScreenCard({
    title: isFollowUp ? "Trả lời nhanh" : "Nội dung trên màn hình",
    body: res.text || "Đã xem xong.",
    meta: "OpenCode",
    artifacts: res.artifacts || [],
    height: 240,
  });
}

function setupWatchers() {
  for (const w of watchers) { try { w.close(); } catch {} }
  watchers = [];
  if (!fs.existsSync(ASSISTANT_DIR)) return;
  try {
    const w = fs.watch(ASSISTANT_DIR, { persistent: false }, (_evt, filename) => {
      if (!filename) return;
      if (filename === "ui_config.json" || filename === "sky_actions.json") {
        setTimeout(() => {
          const uiCfg = readJsonSafe(UI_CONFIG_PATH, {});
          if (bridge && uiCfg.sessionWindowMinutes !== undefined) {
            bridge.setSessionWindowMinutes(uiCfg.sessionWindowMinutes);
          }
          broadcast("config-updated", {
            uiConfig: uiCfg,
            skyActions: readJsonSafe(SKY_ACTIONS_PATH, { pinned: [], dropPresets: {} }),
          });
        }, 120);
      }
    });
    watchers.push(w);
  } catch {}
}

function setupBridge() {
  const uiCfg = readJsonSafe(UI_CONFIG_PATH, {});
  const initialWindow = uiCfg.sessionWindowMinutes !== undefined ? uiCfg.sessionWindowMinutes : 60;
  const resolvedServerUrl = (process.env.TEACHER_PET_SERVER_URL || uiCfg.controlPlaneUrl || DEFAULT_SERVER_URL).trim();
  authManager = new AuthManager(ASSISTANT_DIR, resolvedServerUrl);
  authManager.on("auth-updated", (state) => {
    broadcast("auth-updated", state);
    if (tutorManager && state && state.activated && authManager.isEnforced()) {
      void tutorManager.syncNow({ silent: true });
    }
  });
  authManager.startHeartbeat();

  bridge = new OpenCodeBridge(WORKSPACE_DIR, initialWindow);
  bridge.setGatewayResolver(() => (authManager ? authManager.getGatewayCredentials() : null));
  bridge.on("pet-state", (payload) => broadcast("pet-state", payload));
  bridge.on("stream-chunk", (payload) => broadcast("stream-chunk", payload));
  bridge.on("service-status", (payload) => broadcast("service-status", payload));
  bridge.on("session-info", (payload) => broadcast("session-info", payload));
  bridge.connectSSE();

  tutorManager = new TutorManager({ workspaceDir: WORKSPACE_DIR, authManager, bridge });
  tutorManager.on("tutor-updated", (state) => broadcast("tutor-updated", state));
  tutorManager.on("tutor-ai-progress", (prog) => broadcast("tutor-ai-progress", prog));
  tutorManager.on("tutor-new-submissions", (evt) => {
    broadcast("tutor-new-submissions", evt);
    if (evt && evt.count > 0) {
      broadcast("pet-state", { state: "ready", label: `Có ${evt.count} bài nộp mới về máy!` });
    }
  });
  tutorManager.startAutoSync();

  voiceBridge = new VoiceBridge();
  voiceBridge.start();

  screenReader = new ScreenReaderEngine(ASSISTANT_DIR, TMP_DIR, authManager);
  screenReader.on("hud-clear", () => clearHudAnnotations());
  screenReader.start();

  updateManager = new UpdateManager({
    serverUrl: resolvedServerUrl,
    workspaceDir: WORKSPACE_DIR,
  });
  updateManager.on("update-state", (st) => {
    broadcast("update-state", st);
    refreshTrayMenu();
  });
  updateManager.start();
}

function setupIpc() {
  // Cursor-anchored drag in main process (zero DPI delta drift, zero window inflation)
  ipcMain.on("start-pet-drag", () => {
    if (!petWin || petWin.isDestroyed()) return;
    const cur = screen.getCursorScreenPoint();
    dragOffset = { x: cur.x - petPos.x, y: cur.y - petPos.y };
  });

  ipcMain.on("drag-pet-move", () => {
    if (!petWin || petWin.isDestroyed() || !dragOffset) return;
    const cur = screen.getCursorScreenPoint();
    const wa = screen.getDisplayNearestPoint(cur).workArea;
    const nx = Math.max(wa.x, Math.min(Math.round(cur.x - dragOffset.x), wa.x + wa.width - PET_SIZE));
    const ny = Math.max(wa.y, Math.min(Math.round(cur.y - dragOffset.y), wa.y + wa.height - PET_SIZE));
    if (nx === petPos.x && ny === petPos.y) return;
    petPos = { x: nx, y: ny };
    applyWindowBounds(petWin, { x: nx, y: ny, width: PET_SIZE, height: PET_SIZE });
    repositionDockedWindows();
  });

  ipcMain.on("end-pet-drag", () => {
    dragOffset = null;
  });

  ipcMain.on("toggle-popup", (_e, kind) => togglePopup(kind || "drawer"));
  ipcMain.on("close-popup", () => {
    if (popupWin) popupWin.hide();
    popupKind = "none";
  });
  ipcMain.on("close-onscreen", () => {
    clearHudAnnotations();
    hideOnScreenCard();
  });
  ipcMain.on("resize-onscreen", (_e, h) => {
    if (onscreenWin && !onscreenWin.isDestroyed() && onscreenWin.isVisible()) {
      const minH = onscreenCompact ? 54 : 156;
      const maxH = onscreenCompact ? 132 : 390;
      onscreenHeight = Math.min(maxH, Math.max(minH, Math.round(h)));
      applyWindowBounds(
        onscreenWin,
        computeDockedBounds(onscreenWidth, onscreenHeight, { avoidWindows: getOnScreenAvoidList() })
      );
    }
  });

  ipcMain.on("pet-dropped-file", (_e, fileInfo) => {
    togglePopup("drop", true);
    if (popupWin) popupWin.webContents.send("dropped-file", fileInfo);
  });

  ipcMain.on("pet-voice-text", (_e, { text, isScreenQuestion }) => {
    const curCfg = readJsonSafe(UI_CONFIG_PATH, {});
    const styleHit = analyzePetStylePrompt(text, curCfg);
    if (styleHit.matched && styleHit.isPurePetRequest) {
      const next = { ...curCfg, ...styleHit.patch };
      writeJsonSafe(UI_CONFIG_PATH, next);
      broadcast("config-updated", { uiConfig: next });
      broadcast("pet-state", { state: "ready", label: "Em đã thay diện mạo mới!" });
      if (petWin && !petWin.isDestroyed()) {
        petWin.webContents.send("play-audio", { chime: "wake" });
      }
      showOnScreenCard({
        compact: true,
        title: "Diện mạo mới!",
        body: styleHit.autoTag ? `Đã đổi sang phong cách **${styleHit.autoTag}**.` : "Đã cập nhật ngoại hình theo ý thầy/cô.",
        height: 76,
        autoHideMs: 3600,
      });
      return;
    }

    const onscreenActive = Boolean(onscreenWin && !onscreenWin.isDestroyed() && onscreenWin.isVisible());
    if (isScreenQuestion || onscreenActive) {
      triggerScreenQuickQA(text);
    } else {
      togglePopup("drawer", true);
      if (popupWin) popupWin.webContents.send("submit-external-prompt", text);
    }
  });

  ipcMain.on("trigger-screen-qa", (_e, customQ) => {
    triggerScreenQuickQA(customQ || null);
  });

  ipcMain.on("screen-ask", (_e, opts = {}) => {
    triggerScreenQuickQA(opts.question || null, opts);
  });

  ipcMain.on("screen-abort", () => {
    if (screenReader) screenReader.abort();
    broadcast("pet-state", { state: "idle", label: "" });
  });

  ipcMain.on("screen-clear-hud", () => {
    clearHudAnnotations();
  });

  ipcMain.on("screen-reset-session", () => {
    if (screenReader) screenReader.resetSession();
    clearHudAnnotations();
  });

  ipcMain.on("wake-ack", () => {
    handleInstantQuickAction({ type: "greet" });
  });

  ipcMain.on("pet-quick-action", (_e, payload) => {
    handleInstantQuickAction(payload || {});
  });

  ipcMain.on("voice-busy", (_e, busy) => {
    if (petWin && !petWin.isDestroyed()) {
      petWin.webContents.send("voice-pause", { paused: Boolean(busy) });
    }
  });

  ipcMain.on("voice-echo-guard", (_e, durationMs) => {
    armPetEchoGuard(durationMs);
  });

  ipcMain.on("screen-handoff-opencode", async (_e, extraPrompt = "") => {
    await runScreenHandoffToOpenCode(extraPrompt);
  });

  ipcMain.on("open-in-opencode", () => openInOpenCode());
  ipcMain.on("open-tutor-workspace", () => openWorkspaceWindow("tutor"));

  ipcMain.handle("tour-start", (_e, opts = {}) => startTour(opts && opts.step));
  ipcMain.handle("tour-set-step", (_e, stepIndex) => setTourStep(stepIndex));
  ipcMain.handle("tour-finish", () => finishTour());
  ipcMain.handle("tour-get-state", () => tourState);

  ipcMain.handle("get-init-data", () => ({
    workspaceDir: WORKSPACE_DIR,
    connected: Boolean(bridge && bridge.sseConnected),
    uiConfig: readJsonSafe(UI_CONFIG_PATH, {}),
    skyActions: readJsonSafe(SKY_ACTIONS_PATH, { pinned: [], dropPresets: {} }),
    sessionInfo: bridge ? bridge.getSessionInfo() : null,
    authState: authManager ? authManager.getState() : null,
    drawerSummary: dataSteward ? dataSteward.getDrawerSummary() : null,
    updateState: updateManager ? updateManager.getState() : null,
    tutorState: tutorManager ? tutorManager.getState() : null,
    voiceProfile: summarizeVoiceProfile(),
    tourState,
    initialWorkspaceView: pendingWorkspaceView,
  }));

  // ===== Small-Class Tutoring IPC =====
  ipcMain.handle("tutor-get-state", () => (tutorManager ? tutorManager.getState() : null));
  ipcMain.handle("tutor-sync-now", () => (tutorManager ? tutorManager.syncNow({ silent: false }) : { ok: false }));
  ipcMain.handle("tutor-set-auto-sync", (_e, enabled) => (tutorManager ? tutorManager.setAutoSync(enabled) : null));
  ipcMain.handle("tutor-create-class", (_e, payload) => (tutorManager ? tutorManager.createClass(payload) : { ok: false }));
  ipcMain.handle("tutor-update-class", (_e, { classId, payload }) => (tutorManager ? tutorManager.updateClass(classId, payload) : { ok: false }));
  ipcMain.handle("tutor-delete-class", (_e, classId) => (tutorManager ? tutorManager.deleteClass(classId) : { ok: false }));
  ipcMain.handle("tutor-add-students", (_e, { classId, students }) => (tutorManager ? tutorManager.addStudents(classId, students) : { ok: false }));
  ipcMain.handle("tutor-update-student", (_e, { studentId, payload }) => (tutorManager ? tutorManager.updateStudent(studentId, payload) : { ok: false }));
  ipcMain.handle("tutor-rotate-student-token", (_e, studentId) => (tutorManager ? tutorManager.rotateStudentToken(studentId) : { ok: false }));
  ipcMain.handle("tutor-delete-student", (_e, studentId) => (tutorManager ? tutorManager.deleteStudent(studentId) : { ok: false }));
  ipcMain.handle("tutor-create-assignment", (_e, { classId, payload }) => (tutorManager ? tutorManager.createAssignment(classId, payload) : { ok: false }));
  ipcMain.handle("tutor-update-assignment", (_e, { assignmentId, payload }) => (tutorManager ? tutorManager.updateAssignment(assignmentId, payload) : { ok: false }));
  ipcMain.handle("tutor-delete-assignment", (_e, assignmentId) => (tutorManager ? tutorManager.deleteAssignment(assignmentId) : { ok: false }));
  ipcMain.handle("tutor-export-qr-sheet", (_e, payload) => (tutorManager ? tutorManager.exportClassQrSheet(payload) : { ok: false }));
  ipcMain.handle("tutor-read-image", (_e, localPath) => (tutorManager ? tutorManager.readLocalImageDataUrl(localPath) : { ok: false }));
  ipcMain.handle("tutor-get-student-history", (_e, { studentId, excludeSubmissionId }) =>
    tutorManager ? tutorManager.getStudentHistory(studentId, excludeSubmissionId) : []
  );
  ipcMain.handle("tutor-analyze-submission", (_e, { submissionId, modelOverride }) =>
    tutorManager ? tutorManager.analyzeSubmissionWithAI(submissionId, { modelOverride }) : { ok: false }
  );
  ipcMain.handle("tutor-analyze-assignment", (_e, { assignmentId, onlyUndrafted, modelOverride }) =>
    tutorManager ? tutorManager.analyzeAssignmentBatchWithAI(assignmentId, { onlyUndrafted, modelOverride }) : { ok: false }
  );
  ipcMain.handle("tutor-save-draft", (_e, { submissionId, feedbackText, feedbackLevel }) =>
    tutorManager ? tutorManager.saveLocalDraft(submissionId, { feedbackText, feedbackLevel }) : { ok: false }
  );
  ipcMain.handle("tutor-approve-feedback", (_e, { submissionId, feedbackText, feedbackLevel }) =>
    tutorManager ? tutorManager.approveFeedback(submissionId, { feedbackText, feedbackLevel }) : { ok: false }
  );
  ipcMain.handle("tutor-retract-feedback", (_e, submissionId) =>
    tutorManager ? tutorManager.retractFeedback(submissionId) : { ok: false }
  );
  ipcMain.handle("tutor-setup-chat", (_e, payload) =>
    tutorManager ? tutorManager.chatSetupAssistant(payload || {}) : { ok: false, error: "TutorManager chưa sẵn sàng" }
  );
  ipcMain.handle("tutor-setup-execute", (_e, actions) =>
    tutorManager ? tutorManager.executeSetupActions(actions || []) : { ok: false, error: "TutorManager chưa sẵn sàng" }
  );
  ipcMain.handle("tutor-open-folder", (_e, targetPath) => {
    if (!tutorManager) return;
    tutorManager.ensureDirs();
    const dst = targetPath && isSafeUserOpenPath(targetPath) ? targetPath : tutorManager.studentsDir;
    shell.openPath(dst);
  });

  ipcMain.handle("save-clipboard-image", (_e, { dataUrl, name }) => {
    try {
      const m = String(dataUrl || "").match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
      if (!m) return { ok: false, error: "Ảnh dán không hợp lệ" };
      const ext = m[1].toLowerCase() === "jpeg" ? "jpg" : m[1].toLowerCase();
      fs.mkdirSync(TMP_DIR, { recursive: true });
      const filename = name || `anh_dan_${Date.now().toString().slice(-6)}.${ext}`;
      const outPath = path.join(TMP_DIR, filename);
      fs.writeFileSync(outPath, Buffer.from(m[2], "base64"));
      return { ok: true, name: filename, path: outPath };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("update-check", () => (updateManager ? updateManager.checkNow({ silent: false }) : null));
  ipcMain.handle("update-apply", () => (updateManager ? updateManager.applyAndRestart() : { ok: false }));

  ipcMain.handle("steward-get-summary", () => (dataSteward ? dataSteward.getDrawerSummary() : null));
  ipcMain.handle("steward-setup-complete", (_e, prefs = {}) => {
    if (dataSteward) dataSteward.ensureDesktopShortcut();
    if (prefs && prefs.profile) {
      writeInitialTeacherProfile(prefs.profile);
    }
    const prev = readJsonSafe(UI_CONFIG_PATH, {});
    const next = {
      ...prev,
      onboardingDone: true,
      jailToWorkspace: true,
      piiMaskingEnabled: true,
      scanZaloEnabled: Boolean(prefs.scanZaloEnabled ?? prev.scanZaloEnabled),
    };
    writeJsonSafe(UI_CONFIG_PATH, next);
    broadcast("config-updated", { uiConfig: next });
    return { ok: true, uiConfig: next, drawerSummary: dataSteward ? dataSteward.getDrawerSummary() : null };
  });
  ipcMain.handle("steward-open-drawer", (_e, which) => {
    if (!dataSteward) return;
    dataSteward.ensureDrawers();
    const map = {
      root: dataSteward.workspaceDir,
      originals: dataSteward.originalsDir,
      deliverables: dataSteward.deliverablesDir,
      backups: dataSteward.backupsDir,
    };
    const target = map[which] || dataSteward.workspaceDir;
    shell.openPath(target);
  });
  ipcMain.handle("steward-scan-desk", () => {
    if (!dataSteward) return [];
    const cfg = readJsonSafe(UI_CONFIG_PATH, {});
    return dataSteward.scanMessyDesk({ includeZalo: Boolean(cfg.scanZaloEnabled) });
  });
  ipcMain.handle("steward-organize-desk", (_e, items) => {
    if (!dataSteward) return { ok: false, count: 0, items: [] };
    return dataSteward.organizeFiles(items || []);
  });

  ipcMain.handle("ws-list-sessions", async () => {
    if (!bridge) return [];
    return bridge.listSessions();
  });
  ipcMain.handle("ws-get-messages", async (_e, sessionId) => {
    if (!bridge) return [];
    return bridge.getSessionMessages(sessionId);
  });
  ipcMain.handle("ws-select-session", (_e, sessionId) => {
    if (!bridge) return null;
    return bridge.selectSession(sessionId);
  });
  ipcMain.handle("ws-delete-session", async (_e, sessionId) => {
    if (!bridge) return { ok: false };
    return bridge.deleteSession(sessionId);
  });
  ipcMain.handle("ws-list-deliverables", () => {
    if (!bridge) return [];
    return bridge.listDeliverables();
  });

  ipcMain.handle("save-ui-config", (_e, patch) => {
    const safePatch = { ...(patch || {}) };
    delete safePatch.controlPlaneUrl;
    const next = { ...readJsonSafe(UI_CONFIG_PATH, {}), ...safePatch };
    writeJsonSafe(UI_CONFIG_PATH, next);
    if (bridge && safePatch.sessionWindowMinutes !== undefined) {
      bridge.setSessionWindowMinutes(safePatch.sessionWindowMinutes);
    }
    if (safePatch.wakeWordEnabled !== undefined) {
      refreshTrayMenu();
    }
    broadcast("config-updated", { uiConfig: next });
    return next;
  });

  ipcMain.handle("auth-activate", async (_e, payload) => {
    if (!authManager) return { ok: false, error: "Auth chưa khởi tạo" };
    const safePayload = { ...(payload || {}) };
    delete safePayload.serverUrl;
    return authManager.activate(safePayload);
  });

  ipcMain.handle("auth-logout", () => {
    return authManager ? authManager.logout() : null;
  });

  ipcMain.handle("auth-heartbeat", () => {
    return authManager ? authManager.heartbeat() : null;
  });

  ipcMain.handle("set-session-window", (_e, minutes) => {
    const num = Number(minutes);
    const valid = Number.isFinite(num) && num >= 0 ? Math.round(num) : 60;
    const next = { ...readJsonSafe(UI_CONFIG_PATH, {}), sessionWindowMinutes: valid };
    writeJsonSafe(UI_CONFIG_PATH, next);
    const info = bridge ? bridge.setSessionWindowMinutes(valid) : null;
    broadcast("config-updated", { uiConfig: next });
    return info;
  });

  ipcMain.handle("get-session-info", () => (bridge ? bridge.getSessionInfo() : null));

  ipcMain.handle("clarify-analyze", (_e, payload = {}) => {
    try {
      return analyzeForClarification({
        prompt: payload.prompt || "",
        files: Array.isArray(payload.files) ? payload.files : [],
        workspaceDir: WORKSPACE_DIR,
      });
    } catch {
      return { needsClarify: false };
    }
  });

  ipcMain.handle("clarify-compile", (_e, payload = {}) => {
    return compileClarifiedPrompt(payload.spec, payload.answers, payload.extraFiles);
  });

  ipcMain.handle("clarify-pick-files", async (event, opts = {}) => {
    const win = BrowserWindow.fromWebContents(event.sender) || workspaceWin || popupWin;
    const dialogOpts = {
      title: opts.title || "Chọn tài liệu nguồn hoặc file mẫu",
      properties: ["openFile", "multiSelections"],
      filters: [
        {
          name: "Tài liệu học tập & mẫu",
          extensions: ["pptx", "ppt", "docx", "doc", "pdf", "xlsx", "xls", "html", "png", "jpg", "jpeg", "webp", "txt"],
        },
        { name: "Tất cả file", extensions: ["*"] },
      ],
    };
    const res = win && !win.isDestroyed()
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (res.canceled || !Array.isArray(res.filePaths)) return [];
    return res.filePaths.map((fp) => ({
      name: path.basename(fp),
      path: fp,
    }));
  });

  ipcMain.handle("run-prompt", async (_e, payload) => {
    // Instant zero-latency, zero-quota natural-language Pet self-styling ("m tự chỉnh cho t...", "đổi sang mèo hồng đội vương miện...")
    if (!payload.files?.length && payload.prompt) {
      const curCfg = readJsonSafe(UI_CONFIG_PATH, {});
      const styleHit = analyzePetStylePrompt(payload.prompt, curCfg);
      if (styleHit.matched) {
        const next = { ...curCfg, ...styleHit.patch };
        writeJsonSafe(UI_CONFIG_PATH, next);
        broadcast("config-updated", { uiConfig: next });
        broadcast("pet-state", { state: "ready", label: "Em đã thay diện mạo mới!" });
        if (petWin && !petWin.isDestroyed()) {
          petWin.webContents.send("play-audio", { chime: "wake" });
        }
        if (styleHit.isPurePetRequest) {
          return {
            ok: true,
            text: styleHit.replyText,
            artifacts: [],
            sessionInfo: bridge ? bridge.getSessionInfo() : null,
            touchLog: { readOriginals: [], createdFiles: [] },
          };
        }
      }
    }

    if (bridge && bridge.isBusy()) {
      return {
        ok: false,
        busyRejected: true,
        text: "Em đang xử lý yêu cầu trước đó, thầy/cô chờ em vài giây nhé!",
        artifacts: [],
      };
    }

    const q = (payload.prompt || "").toLowerCase();
    const asksScreen =
      payload.captureScreen ||
      (!payload.files?.length &&
        /(màn hình|đoạn này|trang này|câu này trên|xem màn hình|đang mở)/.test(q));

    let quotaCharged = false;
    if (authManager && authManager.isEnforced()) {
      const feature = asksScreen ? "screen_qa" : "chat";
      const gate = await authManager.authorizeRun(feature, payload.modelOverride || null);
      if (!gate.allowed) {
        return { ok: false, text: gate.reason, artifacts: [], authBlocked: true };
      }
      quotaCharged = !gate.offlineGrace;
    }

    // Copy-on-Write protection: stage attached user files into 01_Tai_Lieu_Goc so originals are NEVER modified
    const readOriginals = [];
    let files = [];
    for (const f of payload.files || []) {
      if (dataSteward && f && fs.existsSync(f)) {
        const staged = dataSteward.stageReadOnlyCopy(f);
        if (staged) {
          files.push(staged.stagedPath);
          readOriginals.push(staged.originalName);
        }
      } else if (f) {
        files.push(f);
      }
    }

    let role = payload.role || "orchestrator";
    let tempShot = null;

    if (asksScreen) {
      tempShot = await captureScreenPng();
      if (tempShot) {
        files.push(tempShot);
        role = "vision";
      }
    }

    const res = await bridge.runPrompt({
      ...payload,
      files,
      role,
    });

    if (tempShot) { try { fs.unlinkSync(tempShot); } catch {} }

    // Refund daily request quota if upstream AI hit 429 limit, network offline, or CLI failed to spawn
    if (quotaCharged && authManager && (res.hitLimit || res.networkOffline || res.code === -1)) {
      await authManager.refundRun(res.networkOffline ? "network_offline" : (res.hitLimit ? "upstream_429" : "cli_spawn_error"));
    }

    if (asksScreen && (!popupWin || !popupWin.isVisible())) {
      showOnScreenCard({
        title: "Trả lời nhanh",
        body: res.text || "Xong.",
        artifacts: res.artifacts || [],
      });
    }

    const aiClarify = extractAiClarifySpec(res.text || "", payload.prompt || "", files);
    const cleanText = aiClarify.clarifySpec ? aiClarify.displayText : res.text;

    return {
      ...res,
      text: cleanText,
      clarifySpec: aiClarify.clarifySpec || null,
      touchLog: {
        readOriginals,
        createdFiles: (res.artifacts || []).map((a) => a.name),
      },
    };
  });

  ipcMain.on("abort-prompt", () => { if (bridge) bridge.abortActive(); });
  ipcMain.on("reset-session", () => { if (bridge) bridge.resetSession(); });
  ipcMain.on("open-path", (_e, p) => {
    if (isSafeUserOpenPath(p, { allowDirectory: true, checkBlockedExt: true })) {
      shell.openPath(p);
    }
  });
  ipcMain.on("show-in-folder", (_e, p) => {
    if (isSafeUserOpenPath(p, { allowDirectory: true, checkBlockedExt: false })) {
      shell.showItemInFolder(p);
    }
  });
  ipcMain.on("start-file-drag", (ev, p) => {
    if (isSafeUserOpenPath(p, { allowDirectory: false, checkBlockedExt: true })) {
      ev.sender.startDrag({ file: p, icon: nativeImage.createEmpty() });
    }
  });

  ipcMain.handle("transcribe-voice", async (_e, wavBytes, opts = {}) => {
    if (!voiceBridge) return { ok: false, error: "Voice chưa sẵn sàng" };
    const wakeMode = Boolean(opts && opts.wakeMode);
    let voiceProfile = null;
    if (wakeMode) {
      const prof = readVoiceProfile();
      if (prof.enabled && prof.samples.length > 0) {
        voiceProfile = prof;
      }
    }
    return voiceBridge.transcribeWavBytes(wavBytes, { wakeMode, voiceProfile });
  });

  ipcMain.handle("voice-profile-get", () => summarizeVoiceProfile());

  ipcMain.handle("voice-profile-enroll", async (_e, payload = {}) => {
    if (!voiceBridge) return { ok: false, error: "Voice chưa sẵn sàng" };
    const { wavBytes, stepIndex = 1, phrase = "", resetFirst = false } = payload;
    if (!wavBytes) return { ok: false, error: "Thiếu dữ liệu ghi âm" };
    const res = await voiceBridge.enrollVoiceSample(wavBytes);
    if (!res || !res.ok) return res || { ok: false, error: "Không trích xuất được mẫu giọng" };

    const cur = readVoiceProfile();
    const engineChanged = Boolean(cur.engine && res.speakerEngine && cur.engine !== res.speakerEngine);
    let samples = resetFirst || engineChanged ? [] : [...cur.samples];
    const slotId = Math.max(1, Math.min(5, Number(stepIndex) || samples.length + 1));
    const entry = {
      id: slotId,
      phrase: String(phrase || "").slice(0, 140),
      text: String(res.text || "").slice(0, 140),
      embedding: res.embedding,
      createdAt: new Date().toISOString(),
    };
    samples = samples.filter((s) => Number(s.id) !== slotId);
    samples.push(entry);
    samples.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));

    const next = {
      enabled: true,
      sensitivity: cur.sensitivity || "balanced",
      engine: res.speakerEngine || cur.engine || "campplus-192d",
      samples,
      updatedAt: new Date().toISOString(),
    };
    writeJsonSafe(VOICE_PROFILE_PATH, next);
    const summary = summarizeVoiceProfile(next);
    broadcast("voice-profile-updated", summary);
    return {
      ok: true,
      sample: {
        id: slotId,
        text: res.text,
        voicedSec: res.voicedSec,
        speakerEngine: res.speakerEngine,
      },
      profile: summary,
    };
  });

  ipcMain.handle("voice-profile-verify-test", async (_e, wavBytes) => {
    if (!voiceBridge) return { ok: false, error: "Voice chưa sẵn sàng" };
    const cur = readVoiceProfile();
    if (!cur.samples.length) {
      return { ok: false, error: "Chưa có giọng mẫu. Hãy thu 3 câu mẫu trước." };
    }
    const res = await voiceBridge.transcribeWavBytes(wavBytes, {
      wakeMode: false,
      voiceProfile: { ...cur, enabled: true },
    });
    return {
      ok: Boolean(res && res.ok),
      text: (res && res.text) || "",
      speaker: (res && res.speaker) || null,
      error: (res && res.error) || "",
    };
  });

  ipcMain.handle("voice-profile-update", (_e, patch = {}) => {
    const cur = readVoiceProfile();
    const sens = ["relaxed", "balanced", "strict"].includes(patch.sensitivity)
      ? patch.sensitivity
      : cur.sensitivity;
    const nextEnabled =
      patch.enabled !== undefined
        ? Boolean(patch.enabled && cur.samples.length > 0)
        : cur.enabled;
    const next = {
      ...cur,
      enabled: nextEnabled,
      sensitivity: sens,
      updatedAt: new Date().toISOString(),
    };
    writeJsonSafe(VOICE_PROFILE_PATH, next);
    const summary = summarizeVoiceProfile(next);
    broadcast("voice-profile-updated", summary);
    return summary;
  });

  ipcMain.handle("voice-profile-clear", () => {
    const cur = readVoiceProfile();
    const next = {
      enabled: false,
      sensitivity: cur.sensitivity || "balanced",
      engine: cur.engine || "campplus-192d",
      samples: [],
      updatedAt: null,
    };
    writeJsonSafe(VOICE_PROFILE_PATH, next);
    const summary = summarizeVoiceProfile(next);
    broadcast("voice-profile-updated", summary);
    return summary;
  });

  ipcMain.handle("synthesize-en-tts", async (_e, { text, voice, saveToWorkspace }) => {
    if (!voiceBridge) return { ok: false, error: "Chotu-TTS chưa sẵn sàng" };
    let savePath = null;
    if (saveToWorkspace) {
      const slug = String(text || "audio")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 28) || "english";
      const outDir = dataSteward ? path.join(dataSteward.deliverablesDir, "Am_Thanh_Tieng_Anh") : WORKSPACE_DIR;
      fs.mkdirSync(outDir, { recursive: true });
      savePath = path.join(outDir, `EN_${slug}_${Date.now().toString().slice(-4)}.wav`);
    }
    const res = await voiceBridge.synthesizeEnglishTts({ text, voice, savePath });
    if (res && res.ok) {
      armPetEchoGuard((Number(res.duration) || 2.2) * 1000 + 900);
    }
    return res;
  });

  ipcMain.on("quit-app", () => app.quit());
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

app.on("second-instance", () => {
  if (petWin && !petWin.isDestroyed()) {
    if (!petWin.isVisible()) petWin.showInactive();
    petWin.moveTop();
  }
  togglePopup("drawer", true);
});

app.whenReady().then(() => {
  if (!gotLock) return;
  ensureWorkspaceReady();

  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === "media" || permission === "audioCapture");
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return permission === "media" || permission === "audioCapture";
  });

  createOverlayWindows();
  createTray();
  setupIpc();
  setupBridge();
  setupWatchers();

  // Auto-open popup on first launch so a new installation immediately greets, asks for license key, and runs onboarding
  if (popupWin && !popupWin.isDestroyed()) {
    popupWin.webContents.once("did-finish-load", () => {
      const uiCfg = readJsonSafe(UI_CONFIG_PATH, {});
      const authSt = authManager ? authManager.getState() : null;
      const needsAuth = Boolean(authSt && authSt.enforced && !authSt.activated);
      const needsOnboarding = !uiCfg.onboardingDone;
      if (needsAuth || needsOnboarding) {
        setTimeout(() => togglePopup("drawer", true), 350);
      }
    });
  }

  globalShortcut.register("Alt+Space", () => togglePopup("drawer"));
  globalShortcut.register("Alt+S", () => triggerScreenQuickQA());
  globalShortcut.register("Alt+V", () => {
    if (workspaceWin && !workspaceWin.isDestroyed() && workspaceWin.isVisible() && workspaceWin.isFocused()) {
      workspaceWin.webContents.send("toggle-voice");
    } else if (popupWin && !popupWin.isDestroyed() && popupWin.isVisible()) {
      popupWin.webContents.send("toggle-voice");
    } else if (petWin && !petWin.isDestroyed()) {
      petWin.webContents.send("toggle-voice");
    }
  });
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  stopQuickTimer();
  if (bridge) bridge.shutdown();
  if (voiceBridge) voiceBridge.stop();
  if (screenReader) screenReader.stop();
  if (authManager) authManager.stopHeartbeat();
  if (updateManager) updateManager.stop();
  if (tutorManager) tutorManager.stopAutoSync();
});
