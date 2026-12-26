const fs = require("fs");
const os = require("os");
const path = require("path");
const { app, shell } = require("electron");

const TEACHING_EXTS = new Set([".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".pdf"]);

const CATEGORY_RULES = [
  { folder: "Giao_An", rx: /giao.?an|ke.?hoach.?bai.?day|khbd|2345|tiet.?\d+/i },
  { folder: "Phieu_De_Thi", rx: /phieu|de.?thi|kiem.?tra|on.?tap|bai.?tap|trac.?nghiem|cuoi.?tuan|giua.?ki|cuoi.?ki/i },
  { folder: "So_Diem_Nhan_Xet", rx: /diem|vnedu|smas|nhan.?xet|tt27|thong.?tu.?27|danh.?sach.?lop|hoc.?ba/i },
  { folder: "Bai_Giang_Slide", rx: /slide|bai.?giang|powerpoint|trinh.?chieu/i },
];

const GENERAL_SCHOOL_RX = /toan|tieng.?viet|dao.?duc|tnxh|khoa.?hoc|lich.?su|dia.?li|tieng.?anh|lop.?\d|tuan.?\d|kntt|canh.?dieu|ctst|tieu.?hoc|hoc.?sinh|phu.?huynh|chu.?nhiem/i;

function removeDiacritics(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

function sanitizeFileName(name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  const clean = base
    .replace(/[<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  return (clean || "Tai_lieu") + ext.toLowerCase();
}

function classifyTeachingFile(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (!TEACHING_EXTS.has(ext)) return null;
  const ascii = removeDiacritics(fileName).toLowerCase();

  for (const rule of CATEGORY_RULES) {
    if (rule.rx.test(ascii)) return rule.folder;
  }
  if (ext === ".pptx" || ext === ".ppt") return "Bai_Giang_Slide";
  if (GENERAL_SCHOOL_RX.test(ascii)) return "Tai_Lieu_Hoc_Tap";
  return null;
}

class DataSteward {
  constructor(workspaceDir) {
    this.workspaceDir = workspaceDir;
    this.originalsDir = path.join(workspaceDir, "01_Tai_Lieu_Goc");
    this.deliverablesDir = path.join(workspaceDir, "02_Thanh_Pham");
    this.assistantDir = path.join(workspaceDir, ".assistant");
    this.tmpDir = path.join(this.assistantDir, "tmp");
    this.backupsDir = path.join(this.assistantDir, "backups");
    this.desktopShortcutPath = path.join(app.getPath("desktop"), "Tủ Tài Liệu - EduAgent.lnk");
  }

  ensureDrawers() {
    for (const d of [this.originalsDir, this.deliverablesDir, this.tmpDir, this.backupsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    this.pruneOldFiles();
  }

  ensureDesktopShortcut() {
    if (process.platform !== "win32") return false;
    try {
      this.ensureDrawers();
      return shell.writeShortcutLink(this.desktopShortcutPath, "replace", {
        target: this.workspaceDir,
        description: "Tủ Tài Liệu 3 Ngăn của EduAgent",
      });
    } catch {
      return false;
    }
  }

  getDrawerSummary() {
    this.ensureDrawers();
    const countFiles = (dir) => {
      let n = 0;
      const walk = (d, depth = 0) => {
        if (depth > 3 || !fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.name.startsWith("~$")) continue;
          if (e.isDirectory()) walk(path.join(d, e.name), depth + 1);
          else n++;
        }
      };
      walk(dir);
      return n;
    };

    return {
      workspaceDir: this.workspaceDir,
      originalsDir: this.originalsDir,
      deliverablesDir: this.deliverablesDir,
      backupsDir: this.backupsDir,
      desktopShortcutExists: fs.existsSync(this.desktopShortcutPath),
      counts: {
        originals: countFiles(this.originalsDir),
        deliverables: countFiles(this.deliverablesDir),
        backups: countFiles(this.backupsDir),
      },
    };
  }

  // Copy-on-Write: stage external user file inside 01_Tai_Lieu_Goc so the agent NEVER edits user's original
  stageReadOnlyCopy(srcPath) {
    if (!srcPath || !fs.existsSync(srcPath)) return null;
    this.ensureDrawers();
    const resolvedSrc = path.resolve(srcPath);
    const resolvedWs = path.resolve(this.workspaceDir);

    // If file is already inside workspace/tmp (e.g. screenshot), use directly
    if (resolvedSrc.toLowerCase().startsWith(path.resolve(this.tmpDir).toLowerCase())) {
      return { stagedPath: resolvedSrc, originalName: path.basename(resolvedSrc), copied: false };
    }
    // If file is already inside workspace, take a recovery backup before handing to agent
    if (resolvedSrc.toLowerCase().startsWith(resolvedWs.toLowerCase())) {
      this.backupFile(resolvedSrc);
      return { stagedPath: resolvedSrc, originalName: path.basename(resolvedSrc), copied: false };
    }

    const baseName = sanitizeFileName(path.basename(resolvedSrc));
    const ext = path.extname(baseName);
    const stem = path.basename(baseName, ext);
    let dst = path.join(this.originalsDir, baseName);
    if (fs.existsSync(dst)) {
      const stSrc = fs.statSync(resolvedSrc);
      const stDst = fs.statSync(dst);
      if (stSrc.size !== stDst.size || Math.abs(stSrc.mtimeMs - stDst.mtimeMs) > 2000) {
        dst = path.join(this.originalsDir, `${stem}_${Date.now().toString().slice(-4)}${ext}`);
      }
    }
    try {
      fs.copyFileSync(resolvedSrc, dst);
      return { stagedPath: dst, originalName: path.basename(resolvedSrc), copied: true };
    } catch {
      return { stagedPath: resolvedSrc, originalName: path.basename(resolvedSrc), copied: false };
    }
  }

  backupFile(filePath) {
    try {
      if (!filePath || !fs.existsSync(filePath)) return null;
      this.ensureDrawers();
      const base = path.basename(filePath);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const dst = path.join(this.backupsDir, `${stamp}__${base}`);
      fs.copyFileSync(filePath, dst);
      return dst;
    } catch {
      return null;
    }
  }

  pruneOldFiles() {
    const now = Date.now();
    const pruneDir = (dir, maxAgeMs) => {
      try {
        if (!fs.existsSync(dir)) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!e.isFile()) continue;
          const p = path.join(dir, e.name);
          const st = fs.statSync(p);
          if (now - st.mtimeMs > maxAgeMs) {
            try { fs.unlinkSync(p); } catch {}
          }
        }
      } catch {}
    };
    pruneDir(this.tmpDir, 24 * 60 * 60 * 1000);          // 24h for scratch
    pruneDir(this.backupsDir, 7 * 24 * 60 * 60 * 1000);  // 7 days for recovery backups
  }

  // Zero-token local scanner: finds messy teaching files on Desktop / Downloads / (optional) Zalo
  scanMessyDesk({ includeZalo = false } = {}) {
    const roots = [
      { label: "Màn hình chính", dir: app.getPath("desktop") },
      { label: "Tải xuống", dir: app.getPath("downloads") },
    ];
    if (includeZalo) {
      const zaloDir = path.join(app.getPath("documents"), "Zalo Received Files");
      if (fs.existsSync(zaloDir)) roots.push({ label: "Zalo", dir: zaloDir });
    }

    const found = [];
    for (const r of roots) {
      if (!r.dir || !fs.existsSync(r.dir)) continue;
      let entries = [];
      try { entries = fs.readdirSync(r.dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isFile() || e.name.startsWith("~$") || e.name.startsWith(".")) continue;
        const folder = classifyTeachingFile(e.name);
        if (!folder) continue;
        const fullPath = path.join(r.dir, e.name);
        try {
          const st = fs.statSync(fullPath);
          if (st.size === 0 || st.size > 50 * 1024 * 1024) continue;
          found.push({
            srcPath: fullPath,
            name: e.name,
            sourceLabel: r.label,
            category: folder,
            suggestedName: sanitizeFileName(e.name),
            mtimeMs: st.mtimeMs,
          });
        } catch {}
      }
    }

    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found.slice(0, 25);
  }

  // Safe copy-only organizer: copies chosen files into 02_Thanh_Pham/<category>/, NEVER deletes originals
  organizeFiles(items = []) {
    this.ensureDrawers();
    const organized = [];
    for (const item of items) {
      if (!item || !item.srcPath || !fs.existsSync(item.srcPath)) continue;
      const catDir = path.join(this.deliverablesDir, item.category || "Tai_Lieu_Hoc_Tap");
      fs.mkdirSync(catDir, { recursive: true });
      const cleanName = sanitizeFileName(item.suggestedName || path.basename(item.srcPath));
      const ext = path.extname(cleanName);
      const stem = path.basename(cleanName, ext);
      let dst = path.join(catDir, cleanName);
      if (fs.existsSync(dst)) {
        dst = path.join(catDir, `${stem}_${Date.now().toString().slice(-4)}${ext}`);
      }
      try {
        fs.copyFileSync(item.srcPath, dst);
        organized.push({ name: path.basename(dst), category: item.category, path: dst });
      } catch {}
    }
    return { ok: true, count: organized.length, items: organized, deliverablesDir: this.deliverablesDir };
  }
}

module.exports = { DataSteward, classifyTeachingFile, sanitizeFileName };
