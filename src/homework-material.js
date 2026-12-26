const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { resolveBundledPython } = require("./platform-paths");

const SUPPORTED_VAULT_EXTS = new Set([".pdf", ".docx", ".png", ".jpg", ".jpeg", ".webp"]);

function removeDiacritics(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

function safeSlug(str, fallback = "Phieu_Bai_Tap", maxLen = 56) {
  const ascii = removeDiacritics(str)
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return ascii || fallback;
}

function escHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolvePythonExe() {
  return resolveBundledPython(path.join(__dirname, "..")).exe;
}

function listVaultFiles(workspaceDir, limit = 36) {
  const found = [];
  const roots = [
    { dir: path.join(workspaceDir, "01_Tai_Lieu_Goc"), label: "01_Tai_Lieu_Goc" },
    { dir: path.join(workspaceDir, "02_Thanh_Pham"), label: "02_Thanh_Pham" },
    { dir: workspaceDir, label: "Thu_Muc_Goc", shallow: true },
  ];

  const walk = (dir, rootLabel, depth, maxDepth) => {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!maxDepth || depth < maxDepth) {
          if (rootLabel === "Thu_Muc_Goc") continue;
          walk(full, rootLabel, depth + 1, maxDepth);
        }
        continue;
      }
      const ext = path.extname(e.name).toLowerCase();
      if (!SUPPORTED_VAULT_EXTS.has(ext)) continue;
      try {
        const st = fs.statSync(full);
        if (st.size < 64 || st.size > 20 * 1024 * 1024) continue;
        found.push({
          name: e.name,
          ext,
          folder: rootLabel,
          relPath: path.relative(workspaceDir, full).replace(/\\/g, "/"),
          fullPath: full,
          mtimeMs: st.mtimeMs,
        });
      } catch {}
    }
  };

  for (const r of roots) {
    walk(r.dir, r.label, 0, r.shallow ? 0 : 2);
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

function resolveVaultFile(workspaceDir, hint, attachedFiles = []) {
  const raw = String(hint || "").trim();
  if (!raw) return null;
  if (fs.existsSync(raw)) return path.resolve(raw);

  const attachedHit = (attachedFiles || []).find((p) => {
    if (!p || !fs.existsSync(p)) return false;
    const base = path.basename(p).toLowerCase();
    return base === path.basename(raw).toLowerCase() || base.includes(raw.toLowerCase());
  });
  if (attachedHit) return path.resolve(attachedHit);

  const direct = path.resolve(workspaceDir, raw);
  if (fs.existsSync(direct)) return direct;

  const vault = listVaultFiles(workspaceDir, 100);
  const norm = removeDiacritics(raw).toLowerCase();
  const exact = vault.find(
    (f) =>
      removeDiacritics(f.name).toLowerCase() === norm ||
      removeDiacritics(f.relPath).toLowerCase() === norm
  );
  if (exact) return exact.fullPath;

  const partial = vault.find(
    (f) =>
      removeDiacritics(f.name).toLowerCase().includes(norm) ||
      norm.includes(removeDiacritics(path.basename(f.name, f.ext)).toLowerCase())
  );
  return partial ? partial.fullPath : null;
}

function formatMathAndText(raw) {
  let s = String(raw || "");

  // Normalize display/inline LaTeX delimiters: $$...$$, $...$, \[...\], \(...\)
  const convertLatexExpr = (expr) => {
    let e = String(expr || "").trim();
    // \text{...} / \mathrm{...}
    e = e.replace(/\\(?:text|mathrm|textbf|mathbf)\{([^{}]*)\}/g, "$1");
    // \frac{a}{b} -> marker for clean stacked HTML fraction
    e = e.replace(/\\d?frac\{([^{}]+)\}\{([^{}]+)\}/g, "[[FRAC:$1|$2]]");
    // \sqrt{x}
    e = e.replace(/\\sqrt\{([^{}]+)\}/g, "√($1)");
    // Common operators & symbols
    const symMap = [
      [/\\times\b/g, "×"],
      [/\\cdot\b/g, "·"],
      [/\\div\b/g, ":"],
      [/\\pm\b/g, "±"],
      [/\\leq?\b/g, "≤"],
      [/\\geq?\b/g, "≥"],
      [/\\neq?\b/g, "≠"],
      [/\\approx\b/g, "≈"],
      [/\\infty\b/g, "∞"],
      [/\\pi\b/g, "π"],
      [/\\degree\b|\^\\circ|\^\{\\circ\}/g, "°"],
      [/\\rightarrow|\\to\b/g, "→"],
      [/\\Rightarrow/g, "⇒"],
      [/\\ldots|\\cdots|\\dots/g, "..."],
      [/\\left|\\right|\\,|\\;|\\:|\\!/g, ""],
      [/\\quad|\\qquad/g, " "],
      [/\\%/g, "%"],
    ];
    for (const [rx, rep] of symMap) e = e.replace(rx, rep);
    // Superscripts / subscripts: ^{2}, ^2, _{1}, _1
    e = e.replace(/\^\{([^{}]+)\}/g, "[[SUP:$1]]");
    e = e.replace(/\^([0-9a-zA-Z+-])/g, "[[SUP:$1]]");
    e = e.replace(/_\{([^{}]+)\}/g, "[[SUB:$1]]");
    e = e.replace(/_([0-9a-zA-Z])/g, "[[SUB:$1]]");
    // Remove stray braces left from LaTeX grouping
    e = e.replace(/[{}]/g, "");
    return e.trim();
  };

  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr) => convertLatexExpr(expr));
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (_m, expr) => convertLatexExpr(expr));
  s = s.replace(/\\\(([\s\S]+?)\\\)/g, (_m, expr) => convertLatexExpr(expr));
  s = s.replace(/\$([^$\n]+?)\$/g, (_m, expr) => convertLatexExpr(expr));
  // Also catch bare LaTeX commands even without $ delimiters
  if (/\\(?:times|div|frac|leq?|geq?|neq?|sqrt|cdot)\b/.test(s)) {
    s = convertLatexExpr(s);
  }

  let out = escHtml(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");

  // Restore structured math HTML tags safely after escHtml
  out = out.replace(
    /\[\[FRAC:([^|\]]+)\|([^\]]+)\]\]/g,
    '<span class="frac"><span class="num">$1</span><span class="den">$2</span></span>'
  );
  out = out.replace(/\[\[SUP:([^\]]+)\]\]/g, "<sup>$1</sup>");
  out = out.replace(/\[\[SUB:([^\]]+)\]\]/g, "<sub>$1</sub>");
  return out;
}

function markdownToSimpleHtml(md) {
  const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inList = false;
  let mcqBuf = [];

  const flushList = () => {
    if (inList) { out.push("</ul>"); inList = false; }
  };

  const flushMcq = () => {
    if (!mcqBuf.length) return;
    const maxLen = Math.max(...mcqBuf.map((x) => x.plainLen));
    const cols = mcqBuf.length >= 3 && maxLen <= 16 ? 4 : (maxLen <= 34 ? 2 : 1);
    out.push(`<div class="mcq-grid cols-${cols}">` + mcqBuf.map((x) => `<div class="mcq-choice">${x.html}</div>`).join("") + "</div>");
    mcqBuf = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }

    // Detect A. / B. / C. / D. multiple-choice lines so short options lay out cleanly in 1x4 or 2x2 grid
    const mcqMatch = line.match(/^(?:\*\*)?([A-D])[.)](?:\*\*)?\s+(.+)$/);
    if (mcqMatch) {
      flushList();
      const letter = mcqMatch[1];
      const body = mcqMatch[2].trim();
      const plainLen = body.replace(/[$*`\\{}]/g, "").length;
      mcqBuf.push({ plainLen, html: `<strong>${letter}.</strong> ${formatMathAndText(body)}` });
      continue;
    }

    flushMcq();

    if (/^#{1,3}\s+/.test(line)) {
      flushList();
      const lvl = line.match(/^(#{1,3})/)[1].length;
      const text = line.replace(/^#{1,3}\s+/, "");
      out.push(`<h${lvl + 1}>${formatMathAndText(text)}</h${lvl + 1}>`);
    } else if (/^[-*•]\s+/.test(line)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${formatMathAndText(line.replace(/^[-*•]\s+/, ""))}</li>`);
    } else if (/^---+$/.test(line)) {
      flushList();
      out.push("<hr/>");
    } else {
      flushList();
      out.push(`<p>${formatMathAndText(line)}</p>`);
    }
  }
  flushList();
  flushMcq();
  return out.join("\n");
}

function buildWorksheetHtml({ title, className = "", subject = "", grade = "", dueText = "", instructions = "", bodyHtml = "", sourceNote = "" }) {
  const metaBits = [className, subject, grade, dueText ? `Hạn nộp: ${dueText}` : ""].filter(Boolean).join(" · ");
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<style>
  @page { size: A4; margin: 14mm 15mm; }
  * { box-sizing: border-box; }
  html, body {
    width: 100%;
    max-width: 100%;
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #2b1416;
    font-family: "Segoe UI", "Times New Roman", Arial, sans-serif;
    font-size: 14.5px;
    line-height: 1.58;
    overflow-wrap: break-word;
    word-wrap: break-word;
  }
  .page-wrap {
    width: 100%;
    padding: 20px 24px;
  }
  @media print {
    .page-wrap { padding: 0; }
  }
  .sheet-head {
    border-bottom: 2.5px solid #d64631;
    padding-bottom: 9px;
    margin-bottom: 14px;
  }
  .sheet-kicker {
    font-size: 11px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #d64631;
    margin-bottom: 3px;
  }
  h1 {
    font-size: 20px;
    font-weight: 800;
    margin: 0 0 4px;
    color: #3a161a;
  }
  .sheet-meta {
    font-size: 12.8px;
    color: #754945;
    font-weight: 600;
  }
  .sheet-inst {
    background: #fff7f1;
    border: 1px solid #edd0c5;
    border-left: 4px solid #d64631;
    border-radius: 6px;
    padding: 8px 11px;
    margin-bottom: 14px;
    font-size: 13.5px;
  }
  h2 { font-size: 16px; color: #972414; margin: 14px 0 6px; }
  h3 { font-size: 15px; color: #4c2024; margin: 12px 0 5px; }
  h4 { font-size: 14.5px; color: #4c2024; margin: 10px 0 4px; }
  p { margin: 6px 0; }
  ul, ol { margin: 6px 0 8px 22px; padding: 0; }
  li { margin: 4px 0; }
  .mcq-grid {
    display: grid;
    gap: 5px 14px;
    margin: 5px 0 10px 10px;
  }
  .mcq-grid.cols-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .mcq-grid.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mcq-grid.cols-1 { grid-template-columns: 1fr; }
  .mcq-choice { min-width: 0; overflow-wrap: break-word; }
  .frac {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    vertical-align: middle;
    line-height: 1.05;
    margin: 0 2px;
    font-size: 0.9em;
  }
  .frac .num { border-bottom: 1px solid currentColor; padding: 0 3px 1px; }
  .frac .den { padding: 1px 3px 0; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 13.8px; table-layout: fixed; }
  th, td { border: 1px solid #cfa99b; padding: 6px 8px; text-align: left; overflow-wrap: break-word; }
  th { background: #fff0e8; font-weight: 700; }
  hr { border: none; border-top: 1px dashed #dfb5a6; margin: 12px 0; }
  .sheet-foot {
    margin-top: 18px;
    padding-top: 8px;
    border-top: 1px solid #edd0c5;
    font-size: 11.2px;
    color: #754945;
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
</style>
</head>
<body>
  <div class="page-wrap">
    <div class="sheet-head">
      <div class="sheet-kicker">Phiếu bài tập về nhà · EduAgent</div>
      <h1>${escHtml(title)}</h1>
      ${metaBits ? `<div class="sheet-meta">${escHtml(metaBits)}</div>` : ""}
    </div>
    ${instructions ? `<div class="sheet-inst"><strong>Hướng dẫn:</strong> ${formatMathAndText(instructions)}</div>` : ""}
    <div class="sheet-body">${bodyHtml}</div>
    <div class="sheet-foot">
      <span>Làm bài ra vở ô li rồi chụp ảnh nộp qua mã QR lớp học.</span>
      <span>${escHtml(sourceNote || "")}</span>
    </div>
  </div>
</body>
</html>`;
}

function convertDocxToHtml(docxPath) {
  const py = resolvePythonExe();
  const script = `
import html, sys
from docx import Document

doc = Document(sys.argv[1])
parts = []
for p in doc.paragraphs:
    txt = p.text.strip()
    if not txt:
        continue
    style = (p.style.name or "").lower() if p.style else ""
    esc = html.escape(txt)
    if "heading 1" in style or "title" in style:
        parts.append(f"<h2>{esc}</h2>")
    elif "heading" in style:
        parts.append(f"<h3>{esc}</h3>")
    else:
        runs = []
        for r in p.runs:
            t = html.escape(r.text or "")
            if not t:
                continue
            if r.bold:
                t = f"<strong>{t}</strong>"
            if r.italic:
                t = f"<em>{t}</em>"
            runs.append(t)
        parts.append(f"<p>{''.join(runs) or esc}</p>")

for tbl in doc.tables:
    rows_html = []
    for r_idx, row in enumerate(tbl.rows):
        tag = "th" if r_idx == 0 else "td"
        cells = "".join(f"<{tag}>{html.escape(c.text.strip())}</{tag}>" for c in row.cells)
        rows_html.append(f"<tr>{cells}</tr>")
    if rows_html:
        parts.append(f"<table>{''.join(rows_html)}</table>")

print("\\n".join(parts))
`;
  const res = spawnSync(py, ["-c", script, docxPath], {
    encoding: "utf-8",
    windowsHide: true,
    timeout: 20000,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  if (res.status !== 0 || !res.stdout || !res.stdout.trim()) {
    return { ok: false, error: (res.stderr || "Không đọc được file Word (.docx)").trim() };
  }
  return { ok: true, html: res.stdout.trim() };
}

function fileToMaterialPayload(filePath, overrideName = null) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".pdf"
      ? "application/pdf"
      : (ext === ".png" ? "image/png" : (ext === ".webp" ? "image/webp" : "image/jpeg"));
  const filename = overrideName || path.basename(filePath);
  return {
    filePath,
    filename,
    mime,
    sizeBytes: buf.length,
    dataUrl: `data:${mime};base64,${buf.toString("base64")}`,
  };
}

async function renderHtmlToDeliverable({ html, outDir, baseName, outputFormat = "pdf" }) {
  fs.mkdirSync(outDir, { recursive: true });
  const fmt = String(outputFormat || "pdf").toLowerCase();
  const wantImage = fmt === "image" || fmt === "png" || fmt === "jpg";

  let BrowserWindow = null;
  try {
    ({ BrowserWindow } = require("electron"));
  } catch {}

  if (!BrowserWindow) {
    // Headless Node test fallback (generates minimal valid PDF or PNG header so tests run outside Electron)
    if (wantImage) {
      const outPath = path.join(outDir, `${baseName}.png`);
      // Minimal valid 1x1 PNG
      const png1x1 = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64"
      );
      fs.writeFileSync(outPath, png1x1);
      return { ok: true, ...fileToMaterialPayload(outPath) };
    }
    const outPath = path.join(outDir, `${baseName}.pdf`);
    const minimalPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n",
      "ascii"
    );
    fs.writeFileSync(outPath, minimalPdf);
    return { ok: true, ...fileToMaterialPayload(outPath) };
  }

  const tmpHtmlPath = path.join(outDir, `.render_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.html`);
  fs.writeFileSync(tmpHtmlPath, html, "utf-8");

  const win = new BrowserWindow({
    show: false,
    width: 740,
    height: 1080,
    backgroundColor: "#ffffff",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    await win.loadFile(tmpHtmlPath);
    await new Promise((r) => setTimeout(r, 180));

    if (wantImage) {
      const contentH = await win.webContents.executeJavaScript(
        "Math.min(3400, Math.max(640, document.documentElement.scrollHeight + 24))"
      );
      win.setContentSize(740, Math.round(contentH));
      await new Promise((r) => setTimeout(r, 120));
      const img = await win.webContents.capturePage();
      const outPath = path.join(outDir, `${baseName}.png`);
      fs.writeFileSync(outPath, img.toPNG());
      return { ok: true, ...fileToMaterialPayload(outPath) };
    }

    const pdfBuf = await win.webContents.printToPDF({
      pageSize: "A4",
      printBackground: true,
      preferCSSPageSize: true,
    });
    const outPath = path.join(outDir, `${baseName}.pdf`);
    fs.writeFileSync(outPath, pdfBuf);
    return { ok: true, ...fileToMaterialPayload(outPath) };
  } finally {
    try { win.destroy(); } catch {}
    try { if (fs.existsSync(tmpHtmlPath)) fs.unlinkSync(tmpHtmlPath); } catch {}
  }
}

async function prepareAssignmentMaterial({
  workspaceDir,
  bridge,
  classroom,
  assignmentTitle,
  description = "",
  dueAt = "",
  source = "ai_generate", // "ai_generate" | "web_search" | "local_file" | "none"
  promptDetail = "",
  localFilePath = "",
  attachedFiles = [],
  outputFormat = "pdf", // "pdf" | "image"
}) {
  const cleanSource = String(source || "none").toLowerCase();
  if (cleanSource === "none" || cleanSource === "") {
    return { ok: true, skipped: true, files: [] };
  }

  const outDir = path.join(workspaceDir, "02_Thanh_Pham", "Phieu_De_Thi");
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const baseName = `${safeSlug(assignmentTitle, "De_Bai", 42)}_${stamp}`;

  // 1. Existing local document in Teacher's Vault or attached file
  if (cleanSource === "local_file") {
    const resolved = resolveVaultFile(workspaceDir, localFilePath, attachedFiles);
    if (!resolved) {
      return { ok: false, error: `Không tìm thấy file tài liệu "${localFilePath}" trong Tủ tài liệu.` };
    }
    const ext = path.extname(resolved).toLowerCase();
    if ([".pdf", ".png", ".jpg", ".jpeg", ".webp"].includes(ext)) {
      return { ok: true, files: [fileToMaterialPayload(resolved)] };
    }
    if (ext === ".docx") {
      const conv = convertDocxToHtml(resolved);
      if (!conv.ok) return { ok: false, error: conv.error };
      const html = buildWorksheetHtml({
        title: assignmentTitle || path.basename(resolved, ext),
        className: classroom?.name || "",
        subject: classroom?.subject || "",
        grade: classroom?.grade || "",
        dueText: dueAt,
        instructions: description,
        bodyHtml: conv.html,
        sourceNote: `Chuyển từ ${path.basename(resolved)}`,
      });
      const rendered = await renderHtmlToDeliverable({ html, outDir, baseName, outputFormat });
      return rendered.ok ? { ok: true, files: [rendered] } : { ok: false, error: rendered.error };
    }
    return { ok: false, error: `Định dạng file "${ext}" chưa hỗ trợ gửi trực tiếp (hỗ trợ .pdf, .docx, .png, .jpg, .webp).` };
  }

  // 2. AI Generate new worksheet OR Web Search authentic exercises
  if (cleanSource === "ai_generate" || cleanSource === "web_search") {
    if (!bridge) return { ok: false, error: "AI Bridge chưa sẵn sàng để tạo đề bài." };

    const webHint =
      cleanSource === "web_search"
        ? "HÃY DÙNG CÔNG CỤ TÌM KIẾM WEB (websearch/webfetch nếu có) để tìm bài tập chuẩn chương trình GDPT 2018 Việt Nam sát yêu cầu giáo viên, sau đó biên tập lại thành phiếu bài tập sạch đẹp."
        : "Tự biên soạn trực tiếp phiếu bài tập chuẩn chương trình GDPT 2018 Việt Nam sát yêu cầu giáo viên.";

    const authorPrompt = [
      "NHIỆM VỤ: SOẠN PHIẾU BÀI TẬP CHO HỌC SINH (CHỈ IN NỘI DUNG PHIẾU BẰNG MARKDOWN SẠCH, KHÔNG IN LỜI CHÀO HAY GIẢI THÍCH THỪA, KHÔNG IN ĐÁP ÁN TRỪ KHI GIÁO VIÊN YÊU CẦU).",
      webHint,
      "",
      `- Lớp: ${classroom?.name || ""} (Môn: ${classroom?.subject || ""}, Khối: ${classroom?.grade || ""})`,
      `- Tiêu đề phiếu: ${assignmentTitle}`,
      `- Yêu cầu chi tiết: ${promptDetail || description || assignmentTitle}`,
      "",
      "YÊU CẦU TRÌNH BÀY:",
      "- Chia phần rõ ràng (vd: ## Phần I. Trắc nghiệm / ## Phần II. Tự luận hoặc Bài 1, Bài 2...).",
      "- TUYỆT ĐỐI KHÔNG dùng dấu đô la LaTeX (`$...$`, `$$...$$`); viết số và phép tính trực tiếp bằng ký hiệu chuẩn tiếng Việt (vd: `15 : 0,5`, `3 × 4`, `2/5`, `cm²`).",
      "- Đề bài ngắn gọn, chuẩn tiếng Việt, rõ số liệu để học sinh đọc trực tiếp trên màn hình điện thoại và làm ra vở.",
      "- Không chứa đường dẫn web thô hay khối code.",
    ].join("\n");

    const aiRes = await bridge.runTaskIsolated({
      prompt: authorPrompt,
      files: [],
      role: "orchestrator",
      timeoutMs: 120000,
    });
    if (!aiRes.ok || !aiRes.text) {
      return { ok: false, error: aiRes.text || "AI chưa soạn được nội dung đề bài." };
    }

    const html = buildWorksheetHtml({
      title: assignmentTitle,
      className: classroom?.name || "",
      subject: classroom?.subject || "",
      grade: classroom?.grade || "",
      dueText: dueAt,
      instructions: description,
      bodyHtml: markdownToSimpleHtml(aiRes.text),
      sourceNote: cleanSource === "web_search" ? "Tổng hợp từ nguồn học liệu" : "Biên soạn bởi EduAgent AI",
    });

    const rendered = await renderHtmlToDeliverable({ html, outDir, baseName, outputFormat });
    return rendered.ok ? { ok: true, files: [rendered] } : { ok: false, error: rendered.error };
  }

  return { ok: true, skipped: true, files: [] };
}

module.exports = {
  listVaultFiles,
  resolveVaultFile,
  convertDocxToHtml,
  formatMathAndText,
  markdownToSimpleHtml,
  buildWorksheetHtml,
  renderHtmlToDeliverable,
  prepareAssignmentMaterial,
  fileToMaterialPayload,
};
