const fs = require("fs");
const path = require("path");

const MAX_VAULT_SCAN = 24;

function normalizeVi(str = "") {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .trim();
}

function readUserStateQuick(workspaceDir) {
  const result = {
    teacherName: "",
    schoolLevel: "Tiểu học",
    curriculum: "",
    homeroomClass: "",
    studentCount: "",
    subjects: [],
    lastDeliverable: "",
  };
  try {
    const p = path.join(workspaceDir, ".assistant", "user_state.yaml");
    if (!fs.existsSync(p)) return result;
    const raw = fs.readFileSync(p, "utf-8");
    const getScalar = (key) => {
      const m = raw.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, "m"));
      if (!m) return "";
      const v = m[1].trim().replace(/^["']|["']$/g, "");
      return v === "null" || v === "~" ? "" : v;
    };
    result.teacherName = getScalar("teacher_name");
    result.schoolLevel = getScalar("school_level") || "Tiểu học";
    result.curriculum = getScalar("curriculum");
    result.homeroomClass = getScalar("homeroom_class");
    result.studentCount = getScalar("student_count");
    result.lastDeliverable = getScalar("last_deliverable");

    const subjMatch = raw.match(/subjects:\s*\n((?:\s*-\s*.+\n?)+)/);
    if (subjMatch) {
      result.subjects = subjMatch[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
  } catch {}
  return result;
}

function scanDirFiles(rootDir, { maxDepth = 2, exts = null, limit = MAX_VAULT_SCAN } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const walk = (cur, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (exts && exts.length && !exts.includes(ext)) continue;
        try {
          const st = fs.statSync(full);
          out.push({
            name: e.name,
            path: full,
            ext,
            mtimeMs: st.mtimeMs,
          });
        } catch {}
      }
    }
  };
  walk(rootDir, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, limit);
}

function getVaultContext(workspaceDir, preferredExts = []) {
  const originalsDir = path.join(workspaceDir, "01_Tai_Lieu_Goc");
  const deliverablesDir = path.join(workspaceDir, "02_Thanh_Pham");
  const sourceFiles = scanDirFiles(originalsDir, {
    maxDepth: 2,
    exts: [".docx", ".doc", ".pdf", ".pptx", ".xlsx", ".xls", ".txt", ".md", ".png", ".jpg", ".jpeg"],
    limit: 6,
  });
  const matchingDeliverables = scanDirFiles(deliverablesDir, {
    maxDepth: 2,
    exts: preferredExts.length ? preferredExts : [".pptx", ".docx", ".xlsx", ".html", ".pdf"],
    limit: 5,
  });
  return { sourceFiles, matchingDeliverables };
}

function detectExplicitSlots(prompt = "", files = []) {
  const raw = String(prompt || "").trim();
  const norm = normalizeVi(raw);

  const gradeMatch = raw.match(/(?:lớp|khối)\s*(\d+[a-zA-Z0-9]*)/i);
  const curriculumMatch = raw.match(/(kết nối tri thức|chân trời sáng tạo|cánh diều|kntt|ctst|cd\b)/i);
  const countMatch = raw.match(/(\d+)\s*(slide|trang|câu|bài|câu hỏi|hoạt động|phút)/i);
  const styleMatch = /(phong cách|tông màu|màu sắc|tối giản|vui nhộn|trực quan|chuyên nghiệp|nghiêm túc|hiện đại|pastel|dễ thương|sinh động|đen trắng|in ấn|photo)/i.test(raw);
  const sourceMatch = /(dựa theo|dựa trên|theo file|từ file|từ sgk|sách giáo khoa|tài liệu đính kèm|ảnh này|giáo án này|đoạn văn sau|nội dung sau|theo link|http)/i.test(raw);
  const refMatch = /(giống file|như file|theo mẫu|giống mẫu|như lần trước|giống bản cũ|giống slide|cấu trúc như|form như)/i.test(raw);
  const subjectMatch = raw.match(/\b(toán|tiếng việt|khoa học|lịch sử|địa lí|địa lý|đạo đức|tiếng anh|tin học|tự nhiên và xã hội|tnxh|công nghệ|mĩ thuật|âm nhạc|hoạt động trải nghiệm|ngữ văn|vật lý|hóa học|sinh học)\b/i);

  const hasFiles = Array.isArray(files) && files.length > 0;
  let score = 0;
  if (gradeMatch) score += 1;
  if (curriculumMatch) score += 1;
  if (countMatch) score += 1;
  if (styleMatch) score += 1;
  if (sourceMatch || hasFiles) score += 1;
  if (refMatch) score += 1;

  return {
    raw,
    norm,
    grade: gradeMatch ? gradeMatch[1].toUpperCase() : "",
    curriculum: curriculumMatch ? curriculumMatch[1] : "",
    countSpec: countMatch ? `${countMatch[1]} ${countMatch[2]}` : "",
    subject: subjectMatch ? subjectMatch[1] : "",
    hasStyle: styleMatch,
    hasSource: sourceMatch || hasFiles,
    hasRef: refMatch,
    hasFiles,
    detailScore: score,
  };
}

function isSimpleOrFollowup(prompt, norm) {
  if (!prompt || prompt.length < 4) return true;
  // Already contains compiled clarification marker
  if (prompt.includes("[THÔNG TIN ĐÃ CHỐT TỪ BẢNG HỎI]")) return true;
  // Screen QA, greetings, quick edits, or simple Q&A
  if (/^(chao|xin chao|hi|hello|alo|cam on|ok|oke|duoc roi|tot lam|gioi thieu)\b/.test(norm)) {
    return true;
  }
  // Quick edits to an existing deliverable shouldn't trigger full onboarding wizard
  const isEditCmd = /^(sua|chinh|doi|them|bo|xoa|cap nhat|rut gon|lam lai|viet lai|thay|dieu chinh)\b/.test(norm);
  if (isEditCmd && prompt.length < 180) return true;
  // Quick lookup / translate / summarize / explain
  const isQuickAsk = /^(dich|tom tat|giai thich|tra cuu|tinh|kiem tra|doc|xem man hinh|cho hoi|hoi nhanh)\b/.test(norm);
  if (isQuickAsk && !/(tao slide|lam slide|xuat file|soan giao an|tao de|lam phieu)/.test(norm)) {
    return true;
  }
  return false;
}

function classifyComplexTask(norm) {
  // 1. PowerPoint / Slides
  if (/(lam|tao|soan|thiet ke|xay dung|chuan bi|viet|xuat).{0,25}(slide|powerpoint|pptx|bai giang dien tu|trinh chieu|bai trinh chieu)/.test(norm) ||
      /\b(slide|powerpoint|pptx)\b/.test(norm) && !/(sua slide|xoa slide|doi slide|chinh slide)/.test(norm)) {
    return {
      type: "slide",
      label: "Bài giảng PowerPoint (.pptx)",
      exts: [".pptx", ".pdf", ".docx"],
      refExts: [".pptx"],
    };
  }

  // 2. Lesson Plan (Giáo án / KHBD CV 2345)
  if (/(soan|lam|tao|viet|xay dung|thiet ke).{0,25}(giao an|ke hoach bai day|khbd|bai day|tiet day)/.test(norm)) {
    return {
      type: "lesson_plan",
      label: "Giáo án / KHBD (.docx)",
      exts: [".docx", ".pdf"],
      refExts: [".docx"],
    };
  }

  // 3. Worksheet / Exam / Test (Phiếu bài tập / Đề thi / Đề kiểm tra)
  if (/(soan|lam|tao|ra|thiet ke|xay dung).{0,25}(phieu bai tap|phieu hoc tap|phieu on tap|phieu cuoi tuan|de thi|de kiem tra|de on tap|bo cau hoi|bai kiem tra)/.test(norm)) {
    return {
      type: "worksheet_exam",
      label: "Phiếu bài tập / Đề kiểm tra (.docx)",
      exts: [".docx", ".pdf"],
      refExts: [".docx", ".pdf"],
    };
  }

  // 4. Interactive Game / Web Quiz (Trò chơi HTML chiếu TV)
  if (/(tao|lam|thiet ke|viet|xay dung).{0,25}(tro choi|game|quiz|ai la trieu phu|lat manh ghep|vong quay|o chu|truc quan tuong tac)/.test(norm)) {
    return {
      type: "interactive_game",
      label: "Trò chơi tương tác chiếu TV (.html)",
      exts: [".html", ".docx", ".pptx"],
      refExts: [".html"],
    };
  }

  // 5. Report / Special Topic / Plan (Chuyên đề / Báo cáo / SKKN / Họp phụ huynh)
  if (/(viet|lam|soan|tao|xay dung).{0,25}(bao cao|chuyen de|sang kien kinh nghiem|skkn|ke hoach chu nhiem|hop phu huynh|tong ket|tham luan)/.test(norm)) {
    return {
      type: "report_doc",
      label: "Báo cáo / Chuyên đề (.docx / .pptx)",
      exts: [".docx", ".pptx", ".pdf"],
      refExts: [".docx", ".pptx"],
    };
  }

  // 6. Excel / TT27 Remarks / Class Summary
  if (/(tao|lam|xuat|thiet ke|lap).{0,25}(bang diem|bang tong hop|file excel|xlsx|nhan xet thong tu 27|nhan xet tt27|so theo doi)/.test(norm)) {
    return {
      type: "excel_sheet",
      label: "Bảng tính / Nhận xét Excel (.xlsx)",
      exts: [".xlsx", ".xls", ".csv"],
      refExts: [".xlsx"],
    };
  }

  return null;
}

function buildSourceQuestion({ task, slots, profile, vault, attachedFiles }) {
  const options = [];

  if (attachedFiles.length > 0) {
    const names = attachedFiles.map((f) => path.basename(f)).slice(0, 2).join(", ");
    options.push({
      value: `Dùng trực tiếp file vừa đính kèm (${names}) làm nguồn chính`,
      label: `Dùng file vừa đính kèm (${names})`,
      desc: "Bám sát nội dung từ tài liệu cô vừa gửi lên",
      recommended: true,
    });
  }

  const currLabel = slots.curriculum || profile.curriculum || "Kết Nối Tri Thức";
  const gradeLabel = slots.grade || profile.homeroomClass || "";
  options.push({
    value: `Bám sát SGK ${currLabel}${gradeLabel ? ` (lớp ${gradeLabel})` : ""} theo chuẩn GDPT 2018`,
    label: `Bám sát SGK ${currLabel}${gradeLabel ? ` · lớp ${gradeLabel}` : ""}`,
    desc: "Tự triển khai kiến thức chuẩn chương trình phổ thông",
    recommended: attachedFiles.length === 0,
  });

  if (vault.sourceFiles.length > 0) {
    for (const sf of vault.sourceFiles.slice(0, 2)) {
      options.push({
        value: `Lấy nội dung từ tài liệu gốc: ${sf.name}`,
        label: `File gốc: ${sf.name}`,
        desc: "Có sẵn trong Ngăn 1 (01_Tai_Lieu_Goc)",
        filePath: sf.path,
        isFile: true,
      });
    }
  }

  options.push({
    value: "AI tự tổng hợp kiến thức cốt lõi + thêm ví dụ thực tế gần gũi học sinh",
    label: "Tự tổng hợp & mở rộng ví dụ sinh động",
    desc: "Không gò bó 1 trang sách, thêm tình huống thực tế dễ hiểu",
  });

  return {
    id: "source",
    badge: "Nguồn tài liệu",
    why: "Giúp em biết lấy kiến thức từ đâu để bám đúng chương trình và không bị lệch bài.",
    question: "Xây dựng nội dung dựa trên nguồn tài liệu nào?",
    multi: false,
    allowCustom: true,
    customPlaceholder: "Gõ tên bài/SGK, nội dung trọng tâm, hoặc chọn file tài liệu bên dưới...",
    allowFilePick: true,
    filePickLabel: "+ Chọn file tài liệu từ máy",
    options,
  };
}

function buildReferenceQuestion({ task, vault }) {
  const options = [];
  const hasMatch = vault.matchingDeliverables.length > 0;

  if (hasMatch) {
    const top = vault.matchingDeliverables[0];
    options.push({
      value: `Làm giống cấu trúc & phong cách của file đã có: ${top.name}`,
      label: `Giống file đã làm: ${top.name}`,
      desc: "Bắt chước bố cục, cỡ chữ và cách trình bày của bản thành phẩm này",
      filePath: top.path,
      isFile: true,
      recommended: task.type === "slide",
    });
    for (const extra of vault.matchingDeliverables.slice(1, 2)) {
      options.push({
        value: `Tham khảo bố cục từ file: ${extra.name}`,
        label: `Giống file: ${extra.name}`,
        desc: "Trong Tủ Thành phẩm (02_Thanh_Pham)",
        filePath: extra.path,
        isFile: true,
      });
    }
  }

  if (task.type === "slide") {
    options.push({
      value: "Mẫu bài giảng 4 hoạt động chuẩn tiểu học (Khởi động → Khám phá → Luyện tập → Vận dụng + đáp án cuối)",
      label: "Mẫu 4 hoạt động (CV 2345)",
      desc: "Khởi động · Khám phá · Luyện tập · Vận dụng · Đáp án chốt cuối bài",
      recommended: !hasMatch,
    });
    options.push({
      value: "Mẫu trình bày ngắn gọn kiểu thẻ trực quan (ít chữ, hình minh họa/sơ đồ lớn chiếu TV)",
      label: "Thẻ trực quan (ít chữ, hình lớn)",
      desc: "Mỗi slide 1 ý chính, cỡ chữ lớn dễ đọc từ cuối lớp",
    });
    options.push({
      value: "Mẫu báo cáo / họp chuyên môn (bảng biểu, biểu đồ, số liệu rõ ràng)",
      label: "Mẫu chuyên đề / báo cáo",
      desc: "Trang trọng, mạch lạc, có bảng tóm tắt và điểm nhấn",
    });
  } else if (task.type === "lesson_plan") {
    options.push({
      value: "Chuẩn Công văn 2345 (Yêu cầu cần đạt + Đồ dùng + 4 hoạt động bảng 2 cột + Điều chỉnh sau bài dạy)",
      label: "Chuẩn Công văn 2345 (đầy đủ)",
      desc: "Bảng 2 cột Hoạt động GV / Hoạt động HS + Điều chỉnh sau bài dạy",
      recommended: true,
    });
    options.push({
      value: "Giáo án tinh gọn dễ dạy (tập trung tiến trình, câu hỏi gợi mở và chốt kiến thức)",
      label: "Bản tinh gọn dễ theo dõi",
      desc: "Lược phần rườm rà, nổi bật câu hỏi dẫn dắt của giáo viên",
    });
  } else if (task.type === "worksheet_exam") {
    options.push({
      value: "Phiếu A4 có dòng kẻ viết tay + trắc nghiệm 1x4/2x2 + đáp án cuối trang (chuẩn tiểu học 13.5pt)",
      label: "Phiếu in A4 có dòng kẻ viết tay",
      desc: "Cỡ chữ ≥13.5pt, ô trống ☐, dòng chấm chấm để học sinh viết trực tiếp",
      recommended: true,
    });
    options.push({
      value: "Đề kiểm tra định kỳ theo Thông tư 27 (Ma trận 3 mức độ: Nhận biết / Kết nối / Vận dụng + hướng dẫn chấm)",
      label: "Đề kiểm tra TT27 (kèm ma trận & đáp án)",
      desc: "Phân rõ Mức 1 – Mức 2 – Mức 3 kèm biểu điểm chấm",
    });
  } else if (task.type === "interactive_game") {
    options.push({
      value: "Trò chơi chọn đáp án trắc nghiệm (kiểu Ai là triệu phú / Vượt chướng ngại vật, chiếu TV bấm chuột)",
      label: "Quiz trắc nghiệm chiếu TV",
      desc: "Nút bấm lớn, hiệu ứng đúng/sai vui mắt, có âm thanh/điểm số",
      recommended: true,
    });
    options.push({
      value: "Trò chơi lật mảnh ghép / ghép cặp thẻ kiến thức (cả lớp cùng chơi)",
      label: "Lật mảnh ghép / Ghép cặp",
      desc: "Phù hợp phần Khởi động hoặc Củng cố cuối tiết",
    });
  } else if (task.type === "excel_sheet") {
    options.push({
      value: "Giống mẫu bảng điểm / nhận xét vnEdu – SMAS (giữ đúng cấu trúc cột để dán thẳng)",
      label: "Form chuẩn vnEdu / SMAS",
      desc: "Sẵn cột mức độ & lời phê ngắn gọn theo Thông tư 27",
      recommended: true,
    });
    options.push({
      value: "Bảng tổng hợp theo dõi lớp riêng (có công thức thống kê tỷ lệ đạt/chưa đạt)",
      label: "Bảng theo dõi & thống kê tự động",
      desc: "Có sẵn công thức đếm và tô màu cảnh báo em cần rèn thêm",
    });
  } else {
    options.push({
      value: "Bản Word chuẩn hành chính giáo dục (Times New Roman 13.5-14pt, đánh mục rõ ràng)",
      label: "Văn bản Word chuẩn hành chính (.docx)",
      desc: "Trình bày sạch đẹp, in nộp nhà trường được ngay",
      recommended: true,
    });
    options.push({
      value: "Slide trình bày tóm tắt ý chính để báo cáo trước tổ/phụ huynh (.pptx)",
      label: "Slide báo cáo trực quan (.pptx)",
      desc: "Gọn ý, nổi bật số liệu & hình ảnh minh họa",
    });
  }

  return {
    id: "reference_file",
    badge: "Giống loại / file nào",
    why: "Giúp em bắt đúng bố cục, cấu trúc và định dạng file cô quen dùng.",
    question: "Muốn làm theo cấu trúc giống loại hoặc file mẫu nào?",
    multi: false,
    allowCustom: true,
    customPlaceholder: "Nhập mô tả cấu trúc riêng hoặc bấm nút chọn file mẫu bên dưới...",
    allowFilePick: true,
    filePickLabel: "+ Chọn file mẫu từ máy",
    options,
  };
}

function buildStyleQuestion(task) {
  if (task.type === "slide" || task.type === "interactive_game") {
    return {
      id: "style",
      badge: "Phong cách & màu sắc",
      why: "Quyết định tông màu, cỡ chữ, hình minh họa và độ thoáng mắt khi chiếu trên lớp.",
      question: "Cô muốn phong cách trình bày nghiêng về hướng nào?",
      multi: false,
      allowCustom: true,
      customPlaceholder: "Tự mô tả màu sắc/phong cách (vd: nền kem ấm, chữ to, không rối mắt)...",
      options: [
        {
          value: "Trực quan thân thiện tiểu học (màu ấm sáng, hình vẽ minh họa rõ, chữ to thoáng)",
          label: "Trực quan thân thiện (Khuyên dùng)",
          desc: "Tông màu ấm sáng, chữ to dễ nhìn từ cuối lớp, nhiều sơ đồ/hình vẽ",
          recommended: true,
        },
        {
          value: "Sinh động vui nhộn (nhiều màu tươi, nhân vật dẫn dắt, tạo hứng thú cho học sinh nhỏ)",
          label: "Sinh động · Vui nhộn",
          desc: "Phù hợp lớp 1–3 hoặc tiết thao giảng, trò chơi khởi động",
        },
        {
          value: "Tối giản hiện đại (nền sáng sạch, điểm nhấn 1–2 màu, tập trung nội dung cốt lõi)",
          label: "Tối giản · Hiện đại",
          desc: "Rất gọn gàng, phù hợp lớp lớn hoặc tiết ôn tập chuyên sâu",
        },
        {
          value: "Trang trọng chuyên môn (tông xanh navy/đỏ đô, rõ ràng để dự giờ hoặc báo cáo)",
          label: "Trang trọng · Dự giờ / Chuyên đề",
          desc: "Nghiêm túc, bố cục chuẩn mực cho hội giảng hoặc họp phụ huynh",
        },
      ],
    };
  }

  if (task.type === "worksheet_exam") {
    return {
      id: "style",
      badge: "Mức độ & trình bày",
      why: "Giúp phân bổ tỷ lệ câu hỏi phù hợp sức học của lớp và dễ in photo.",
      question: "Mức độ khó & cách trình bày phiếu/đề mong muốn?",
      multi: false,
      allowCustom: true,
      customPlaceholder: "Vd: 70% cơ bản cho HS trung bình, 1 câu nâng cao, in đen trắng rõ nét...",
      options: [
        {
          value: "Chuẩn phổ thông (40% Mức 1 Nhận biết – 40% Mức 2 Kết nối – 20% Mức 3 Vận dụng), đen trắng dễ photo",
          label: "Cân bằng 3 mức độ TT27 (dễ photo)",
          desc: "Phù hợp đa số học sinh trong lớp, nét đen trắng rõ ràng",
          recommended: true,
        },
        {
          value: "Cơ bản nhẹ nhàng (củng cố kiến thức nền, phù hợp phụ đạo / ôn tập cuối tuần)",
          label: "Cơ bản · Củng cố nền",
          desc: "Tập trung Mức 1–2, có hướng dẫn mẫu ngắn trước bài khó",
        },
        {
          value: "Phân hóa nâng cao (có thêm bài tư duy / toán đố cho học sinh khá giỏi)",
          label: "Có câu nâng cao phân hóa",
          desc: "Thêm 1–2 câu vận dụng cao cuối phiếu để thử sức HS giỏi",
        },
      ],
    };
  }

  return {
    id: "style",
    badge: "Văn phong & định dạng",
    why: "Giúp ngôn từ và bố cục khớp đúng mục đích sử dụng (dạy lớp, nộp tổ hay gửi phụ huynh).",
    question: "Văn phong và cách trình bày mong muốn?",
    multi: false,
    allowCustom: true,
    customPlaceholder: "Vd: ngắn gọn súc tích, xưng hô Cô - các con, cỡ chữ 14pt...",
    options: [
      {
        value: "Chuẩn sư phạm rõ ràng, câu từ mạch lạc, dễ đọc khi in",
        label: "Chuẩn sư phạm · Mạch lạc",
        desc: "Đúng thuật ngữ GDPT 2018, trình bày thoáng đẹp",
        recommended: true,
      },
      {
        value: "Thân thiện gần gũi ('Cô – các con'), ngôn từ nhẹ nhàng dễ hiểu",
        label: "Thân thiện · Gần gũi",
        desc: "Phù hợp tài liệu dùng trực tiếp với học sinh / phụ huynh",
      },
      {
        value: "Ngắn gọn trọng tâm, gạch đầu dòng súc tích để xem nhanh",
        label: "Tinh gọn · Trọng tâm",
        desc: "Cắt bỏ câu dài dòng, chỉ giữ ý cốt lõi",
      },
    ],
  };
}

function buildScopeQuestion(task, slots) {
  if (task.type === "slide") {
    return {
      id: "scope",
      badge: "Quy mô & yếu tố kèm",
      why: "Giúp cân đối thời lượng 1 tiết dạy và tự động thêm các phần hỗ trợ giáo viên.",
      question: slots.countSpec
        ? `Cô đã chốt ${slots.countSpec}. Muốn thêm thành phần nào đi kèm?`
        : "Số lượng slide & thành phần đi kèm mong muốn? (chọn nhiều)",
      multi: true,
      allowCustom: true,
      customPlaceholder: "Vd: 10 slide cho 1 tiết 35 phút, thêm 2 câu đố khởi động...",
      options: [
        ...(!slots.countSpec
          ? [
              {
                value: "Khoảng 10–14 slide (vừa đẹp 1 tiết học 35 phút)",
                label: "10–14 slide (vừa 1 tiết)",
                desc: "Cân đối thời gian giảng và cho học sinh tương tác",
                recommended: true,
              },
            ]
          : []),
        {
          value: "Có hình vẽ / sơ đồ minh họa trực quan tự vẽ bằng vector",
          label: "Sơ đồ / hình minh họa trực quan",
          desc: "Tránh slide toàn chữ, vẽ sẵn bảng/trục số/sơ đồ sắc nét",
          recommended: true,
        },
        {
          value: "Có ghi chú lời giảng cho giáo viên (Speaker Notes) ở từng slide",
          label: "Ghi chú lời giảng (Speaker Notes)",
          desc: "Gợi ý câu hỏi dẫn dắt và thời gian cho từng slide",
          recommended: true,
        },
        {
          value: "Có mini-game / câu hỏi trắc nghiệm củng cố + đáp án ở slide cuối",
          label: "Câu hỏi củng cố + Đáp án cuối",
          desc: "Tạo không khí lớp học sôi nổi cuối tiết",
        },
      ],
    };
  }

  if (task.type === "worksheet_exam") {
    return {
      id: "scope",
      badge: "Cấu trúc bài tập",
      why: "Giúp căn gọn đúng số trang in (1 mặt A4 hay 2 mặt) và có sẵn phần chấm bài.",
      question: "Cấu trúc & thành phần đi kèm trong phiếu/đề? (chọn nhiều)",
      multi: true,
      allowCustom: true,
      customPlaceholder: "Vd: 4 trắc nghiệm + 3 tự luận, làm trong 20 phút...",
      options: [
        {
          value: "Gọn trong 1–2 trang A4 (kết hợp trắc nghiệm + tự luận có dòng kẻ)",
          label: "Kết hợp Trắc nghiệm + Tự luận",
          desc: "Trắc nghiệm căn cột gọn + tự luận có dòng chấm viết tay",
          recommended: true,
        },
        {
          value: "Kèm trang đáp án & hướng dẫn chấm nhanh ở cuối file",
          label: "Kèm đáp án ở trang cuối",
          desc: "Tiện để giáo viên chấm nhanh hoặc chiếu sửa bài",
          recommended: true,
        },
        {
          value: "Có khung Họ tên – Lớp – Điểm – Lời nhận xét của giáo viên ở đầu phiếu",
          label: "Có khung Họ tên & Lời phê",
          desc: "Sẵn sàng in phát cho học sinh ngay",
          recommended: true,
        },
      ],
    };
  }

  return {
    id: "scope",
    badge: "Yêu cầu bổ sung",
    why: "Chốt thêm chi tiết đầu ra để em hoàn thiện đủ trong 1 lượt mà không phải sửa lại nhiều.",
    question: "Cô muốn bổ sung thêm chi tiết nào không? (chọn nhiều)",
    multi: true,
    allowCustom: true,
    customPlaceholder: "Nhập thêm yêu cầu đặc biệt của cô (thời lượng, lớp cụ thể, lưu ý riêng)...",
    options: [
      {
        value: "Xuất sẵn thành phẩm hoàn chỉnh vào Ngăn 3 (02_Thanh_Pham) để dùng ngay",
        label: "Xuất file hoàn chỉnh vào Tủ Thành phẩm",
        desc: "Đặt tên tiếng Việt rõ ràng, mở lên dùng được ngay",
        recommended: true,
      },
      {
        value: "Bám sát đặc điểm lớp trong hồ sơ cá nhân",
        label: "Cá nhân hóa theo hồ sơ lớp",
        desc: "Tự điền tên lớp, bộ sách và thói quen trình bày đã lưu",
        recommended: true,
      },
      {
        value: "Kèm bản tóm tắt gợi ý cách triển khai trên lớp (3–5 ý ngắn)",
        label: "Kèm gợi ý triển khai trên lớp",
        desc: "Tóm tắt ngắn ngay trong khung chat sau khi xuất file",
      },
    ],
  };
}

function analyzeForClarification({ prompt = "", files = [], workspaceDir = "" }) {
  const rawPrompt = String(prompt || "").trim();
  const norm = normalizeVi(rawPrompt);

  if (isSimpleOrFollowup(rawPrompt, norm)) {
    return { needsClarify: false };
  }

  const task = classifyComplexTask(norm);
  if (!task) {
    return { needsClarify: false };
  }

  const slots = detectExplicitSlots(rawPrompt, files);
  // If teacher already provided rich details (e.g. >= 3 explicit dimensions OR very detailed > 240 chars with >= 2 dimensions), skip wizard
  if (slots.detailScore >= 3 || (rawPrompt.length >= 240 && slots.detailScore >= 2)) {
    return { needsClarify: false };
  }

  const profile = readUserStateQuick(workspaceDir);
  const vault = getVaultContext(workspaceDir, task.refExts);
  const attachedFiles = (files || []).filter(Boolean);

  const knownChips = [{ label: "Sản phẩm", value: task.label }];
  if (slots.subject) knownChips.push({ label: "Môn", value: slots.subject });
  if (slots.grade || profile.homeroomClass) {
    knownChips.push({
      label: "Lớp",
      value: slots.grade ? `Lớp ${slots.grade}` : `Lớp ${profile.homeroomClass} (hồ sơ)`,
    });
  }
  if (slots.curriculum || profile.curriculum) {
    knownChips.push({
      label: "Bộ sách",
      value: slots.curriculum || `${profile.curriculum} (hồ sơ)`,
    });
  }
  if (slots.countSpec) knownChips.push({ label: "Quy mô", value: slots.countSpec });
  if (attachedFiles.length > 0) {
    knownChips.push({
      label: "Đính kèm",
      value: attachedFiles.map((f) => path.basename(f)).join(", "),
    });
  }

  const questions = [];
  if (!slots.hasSource) {
    questions.push(buildSourceQuestion({ task, slots, profile, vault, attachedFiles }));
  }
  if (!slots.hasRef) {
    questions.push(buildReferenceQuestion({ task, vault }));
  }
  if (!slots.hasStyle) {
    questions.push(buildStyleQuestion(task));
  }
  questions.push(buildScopeQuestion(task, slots));

  return {
    needsClarify: true,
    spec: {
      id: `clr_${Date.now().toString(36)}`,
      source: "preflight",
      taskType: task.type,
      taskLabel: task.label,
      originalPrompt: rawPrompt,
      originalFiles: attachedFiles,
      headline: `Để làm ${task.label} đúng ý ngay từ lần đầu, cô chốt nhanh ${questions.length} thông tin sau:`,
      overviewHint:
        "Mỗi mục đều có gợi ý sẵn + dòng Tự điền riêng. Cô chọn nhanh hoặc bấm \"Làm ngay theo gợi ý\".",
      knownChips,
      questions,
    },
  };
}

function compileClarifiedPrompt(spec, answers = {}, extraFiles = []) {
  const safeSpec = spec || {};
  const questions = Array.isArray(safeSpec.questions) ? safeSpec.questions : [];
  const mergedFiles = [];
  const seenFiles = new Set();

  const pushFile = (fp) => {
    if (!fp || typeof fp !== "string") return;
    const normP = fp.trim();
    if (!normP || seenFiles.has(normP)) return;
    seenFiles.add(normP);
    mergedFiles.push(normP);
  };

  for (const f of safeSpec.originalFiles || []) pushFile(f);
  for (const f of extraFiles || []) pushFile(typeof f === "string" ? f : f?.path);

  const summaryItems = [];
  const lines = [];

  for (const q of questions) {
    const ans = answers[q.id] || {};
    const selected = Array.isArray(ans.selected) ? ans.selected.filter(Boolean) : [];
    const customText = String(ans.customText || "").trim();
    const pickedFiles = Array.isArray(ans.files) ? ans.files : [];

    for (const pf of pickedFiles) {
      pushFile(typeof pf === "string" ? pf : pf?.path);
    }

    // Match any selected option that carries a vault filePath
    for (const opt of q.options || []) {
      if (opt.filePath && selected.includes(opt.value)) {
        pushFile(opt.filePath);
      }
    }

    let finalParts = [...selected];
    if (customText) finalParts.push(customText);
    if (pickedFiles.length > 0) {
      const fnames = pickedFiles
        .map((pf) => (typeof pf === "string" ? path.basename(pf) : pf?.name || path.basename(pf?.path || "")))
        .filter(Boolean);
      if (fnames.length) finalParts.push(`File bổ sung: ${fnames.join(", ")}`);
    }

    // Fallback to recommended option(s) if user skipped this question
    if (finalParts.length === 0) {
      const recs = (q.options || []).filter((o) => o.recommended);
      if (recs.length > 0) {
        for (const r of recs) {
          finalParts.push(r.value);
          if (r.filePath) pushFile(r.filePath);
        }
      } else if (q.options && q.options[0]) {
        finalParts.push(q.options[0].value);
      }
    }

    const answerStr = finalParts.join("; ");
    if (answerStr) {
      summaryItems.push({
        badge: q.badge || q.question,
        answer: answerStr,
      });
      lines.push(`- ${q.badge || q.question}: ${answerStr}`);
    }
  }

  const enrichedPrompt = [
    safeSpec.originalPrompt || "",
    "",
    "[THÔNG TIN ĐÃ CHỐT TỪ BẢNG HỎI]",
    ...lines,
    "",
    "Yêu cầu thực thi: Đã đủ thông tin, hãy thực hiện trực tiếp và xuất thành phẩm hoàn chỉnh vào 02_Thanh_Pham/ ngay (không hỏi lại các thông tin đã chốt ở trên).",
  ]
    .join("\n")
    .trim();

  return {
    enrichedPrompt,
    files: mergedFiles,
    summaryItems,
  };
}

// Parse dynamic AI-emitted ```eduagent-clarify { ... } ``` block for novel complex tasks
function extractAiClarifySpec(rawText = "", originalPrompt = "", originalFiles = []) {
  const text = String(rawText || "");
  const match = text.match(/```eduagent-clarify\s*([\s\S]*?)```/i);
  if (!match || !match[1]) {
    return { clarifySpec: null, displayText: text };
  }

  try {
    const parsed = JSON.parse(match[1].trim());
    if (!parsed || !Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      return { clarifySpec: null, displayText: text };
    }

    const normalizedQuestions = parsed.questions.slice(0, 6).map((q, idx) => {
      const opts = Array.isArray(q.options)
        ? q.options
            .map((o) => {
              if (typeof o === "string") {
                return { value: o, label: o, desc: "", recommended: false };
              }
              return {
                value: String(o.value || o.label || "").trim(),
                label: String(o.label || o.value || "").trim(),
                desc: String(o.desc || "").trim(),
                recommended: Boolean(o.recommended),
                filePath: o.filePath || undefined,
                isFile: Boolean(o.filePath || o.isFile),
              };
            })
            .filter((o) => o.value)
        : [];
      if (opts.length && !opts.some((o) => o.recommended)) {
        opts[0].recommended = true;
      }
      return {
        id: String(q.id || `q_${idx + 1}`),
        badge: String(q.badge || `Mục ${idx + 1}`),
        why: String(q.why || "").trim(),
        question: String(q.question || "").trim(),
        multi: Boolean(q.multi),
        allowCustom: q.allowCustom !== false,
        customPlaceholder: String(q.customPlaceholder || "Tự nhập yêu cầu riêng của cô..."),
        allowFilePick: Boolean(q.allowFilePick),
        filePickLabel: String(q.filePickLabel || "+ Chọn file từ máy"),
        options: opts,
      };
    });

    const displayText = text.replace(match[0], "").trim();
    const spec = {
      id: `clr_ai_${Date.now().toString(36)}`,
      source: "ai",
      taskType: String(parsed.taskType || "custom"),
      taskLabel: String(parsed.taskLabel || "Yêu cầu chuyên sâu"),
      originalPrompt: String(originalPrompt || "").trim(),
      originalFiles: Array.isArray(originalFiles) ? originalFiles : [],
      headline: String(
        parsed.headline || "Để thực hiện đúng nhu cầu của cô, chốt nhanh vài thông tin sau:"
      ),
      overviewHint: String(
        parsed.overviewHint ||
          "Chọn nhanh các mục bên dưới hoặc tự điền thêm ở ô Khác. Bấm \"Làm ngay theo gợi ý\" nếu đang vội."
      ),
      knownChips: Array.isArray(parsed.knownChips) ? parsed.knownChips.slice(0, 6) : [],
      questions: normalizedQuestions,
    };

    return { clarifySpec: spec, displayText };
  } catch {
    return { clarifySpec: null, displayText: text };
  }
}

module.exports = {
  analyzeForClarification,
  compileClarifiedPrompt,
  extractAiClarifySpec,
  readUserStateQuick,
  getVaultContext,
};
