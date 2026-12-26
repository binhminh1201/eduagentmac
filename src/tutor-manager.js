const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { EventEmitter } = require("events");
const { shell } = require("electron");
const { listVaultFiles, prepareAssignmentMaterial } = require("./homework-material");
const { analyzePetStylePrompt } = require("./pet-styler");

const DEFAULT_POLL_MS = 45 * 1000;
const VALID_LEVELS = new Set(["", "Tốt", "Đạt", "Cần cố gắng"]);

function removeDiacritics(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");
}

function safeSlug(str, fallback = "item", maxLen = 48) {
  const ascii = removeDiacritics(str)
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return ascii || fallback;
}

function httpRequestRaw(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 20000, binary = false } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const mod = u.protocol === "https:" ? https : http;
      const payload = body !== null ? JSON.stringify(body) : null;
      const reqHeaders = {
        Accept: binary ? "*/*" : "application/json",
        "ngrok-skip-browser-warning": "1",
        ...headers,
      };
      if (payload !== null) {
        reqHeaders["Content-Type"] = "application/json";
        reqHeaders["Content-Length"] = Buffer.byteLength(payload);
      }

      const req = mod.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method,
          headers: reqHeaders,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            const ok = res.statusCode >= 200 && res.statusCode < 300;
            if (binary) {
              return resolve({ ok, status: res.statusCode, buffer: buf, contentType: res.headers["content-type"] || "" });
            }
            const raw = buf.toString("utf8");
            let data = null;
            try { data = JSON.parse(raw); } catch { data = { detail: raw }; }
            resolve({ ok, status: res.statusCode, data });
          });
        }
      );

      req.on("error", (err) => {
        resolve({ ok: false, status: 0, data: { detail: `Lỗi kết nối máy chủ: ${err.message}` }, buffer: null });
      });
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, status: 0, data: { detail: "Máy chủ phản hồi quá lâu." }, buffer: null });
      });
      if (payload !== null) req.write(payload);
      req.end();
    } catch (err) {
      resolve({ ok: false, status: 0, data: { detail: err.message }, buffer: null });
    }
  });
}

function parseAiGradingJson(rawText) {
  const text = String(rawText || "").trim();
  const candidates = [];

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) candidates.push(fenceMatch[1].trim());

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(text);

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === "object") {
        const levelRaw = String(obj.level || "").trim();
        const level = VALID_LEVELS.has(levelRaw)
          ? levelRaw
          : (/tốt/i.test(levelRaw) ? "Tốt" : (/cố gắng|chưa/i.test(levelRaw) ? "Cần cố gắng" : "Đạt"));
        return {
          level,
          scoreHint: String(obj.score_hint || obj.scoreHint || "").trim().slice(0, 60),
          workSummary: String(obj.work_summary || obj.workSummary || "").trim().slice(0, 500),
          strengths: Array.isArray(obj.strengths) ? obj.strengths.map((s) => String(s).trim()).filter(Boolean).slice(0, 5) : [],
          mistakes: Array.isArray(obj.mistakes) ? obj.mistakes.map((s) => String(s).trim()).filter(Boolean).slice(0, 6) : [],
          progressNote: String(obj.progress_note || obj.progressNote || "").trim().slice(0, 350),
          draftFeedback: String(obj.draft_feedback || obj.draftFeedback || "").trim().slice(0, 2500),
        };
      }
    } catch {}
  }

  // Fallback if model returned plain prose
  return {
    level: "Đạt",
    scoreHint: "",
    workSummary: text.slice(0, 260),
    strengths: [],
    mistakes: [],
    progressNote: "",
    draftFeedback: text.slice(0, 1800) || "Con đã hoàn thành bài nộp. Thầy/cô xem lại chi tiết vở bài làm và bổ sung lời phê cụ thể nhé.",
  };
}

function parseSetupAssistantJson(rawText) {
  const text = String(rawText || "").trim();
  const candidates = [];

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) candidates.push(fenceMatch[1].trim());

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(text);

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === "object" && (typeof obj.reply === "string" || Array.isArray(obj.actions) || Array.isArray(obj.clarify_questions))) {
        const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
        const actions = rawActions
          .filter((a) => a && typeof a === "object" && typeof a.type === "string")
          .slice(0, 15);
        const rawClarify = Array.isArray(obj.clarify_questions || obj.clarifyQuestions)
          ? (obj.clarify_questions || obj.clarifyQuestions)
          : [];
        const clarifyQuestions = rawClarify
          .filter((q) => q && typeof q === "object" && q.question && Array.isArray(q.options) && q.options.length >= 2)
          .slice(0, 4)
          .map((q, idx) => ({
            id: String(q.id || `q${idx + 1}`).slice(0, 32),
            question: String(q.question).trim().slice(0, 160),
            options: q.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 5),
          }));
        return {
          reply: String(obj.reply || "").trim() || "Em đã ghi nhận yêu cầu của thầy/cô.",
          readyToExecute: Boolean(obj.ready_to_execute ?? obj.readyToExecute),
          planSummary: String(obj.plan_summary || obj.planSummary || "").trim().slice(0, 300),
          clarifyQuestions,
          actions,
        };
      }
    } catch {}
  }

  return {
    reply: text || "Em chưa nghe rõ ý thầy/cô, thầy/cô nói thêm giúp em nhé.",
    readyToExecute: false,
    planSummary: "",
    clarifyQuestions: [],
    actions: [],
  };
}

class TutorManager extends EventEmitter {
  constructor({ workspaceDir, authManager, bridge }) {
    super();
    this.workspaceDir = workspaceDir;
    this.authManager = authManager;
    this.bridge = bridge;

    this.rootDir = path.join(workspaceDir, "03_Lop_Day_Them");
    this.studentsDir = path.join(this.rootDir, "Hoc_Sinh");
    this.reportsDir = path.join(this.rootDir, "Bao_Cao");
    this.storePath = path.join(this.rootDir, "tutor_store.json");

    this.store = this.loadStore();
    this.pollTimer = null;
    this.syncing = false;
    this.aiRunning = false;
  }

  ensureDirs() {
    for (const d of [this.rootDir, this.studentsDir, this.reportsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
  }

  defaultStore() {
    return {
      version: 1,
      classes: [],
      students: [],
      assignments: [],
      submissions: {},       // keyed by submission_id
      studentNotes: [],      // student feedback/contributions from phone
      classSummaries: {},    // keyed by assignment_id
      sync: {
        lastSyncAt: null,
        lastPullAt: null,
        lastError: "",
        autoSyncEnabled: true,
        pollIntervalMs: DEFAULT_POLL_MS,
      },
    };
  }

  loadStore() {
    this.ensureDirs();
    try {
      if (!fs.existsSync(this.storePath)) return this.defaultStore();
      const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf-8"));
      return {
        ...this.defaultStore(),
        ...parsed,
        submissions: parsed.submissions && typeof parsed.submissions === "object" ? parsed.submissions : {},
        classSummaries: parsed.classSummaries && typeof parsed.classSummaries === "object" ? parsed.classSummaries : {},
        sync: { ...this.defaultStore().sync, ...(parsed.sync || {}) },
      };
    } catch {
      return this.defaultStore();
    }
  }

  saveStore() {
    this.ensureDirs();
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), "utf-8");
    fs.renameSync(tmp, this.storePath);
  }

  getServerUrl() {
    return (this.authManager && this.authManager.serverUrl ? this.authManager.serverUrl : "").trim().replace(/\/+$/, "");
  }

  buildPortalUrl(accessToken) {
    const base = this.getServerUrl();
    if (!base || !accessToken) return "";
    return `${base}/s/${accessToken}`;
  }

  getState() {
    const serverUrl = this.getServerUrl();
    const students = (this.store.students || []).map((s) => ({
      ...s,
      portal_url: this.buildPortalUrl(s.access_token),
    }));
    const submissionsList = Object.values(this.store.submissions || {}).sort((a, b) =>
      String(b.submitted_at || "").localeCompare(String(a.submitted_at || ""))
    );
    const pendingReviewCount = submissionsList.filter((s) => s.reviewState !== "approved").length;
    const pendingPullCount = submissionsList.filter((s) => s.queue_status === "pending_pull").length;

    return {
      serverUrl,
      connected: Boolean(serverUrl && this.authManager && this.authManager.accessToken),
      rootDir: this.rootDir,
      studentsDir: this.studentsDir,
      reportsDir: this.reportsDir,
      classes: this.store.classes || [],
      students,
      assignments: this.store.assignments || [],
      submissions: submissionsList,
      studentNotes: this.store.studentNotes || [],
      classSummaries: this.store.classSummaries || {},
      sync: this.store.sync,
      syncing: this.syncing,
      aiRunning: this.aiRunning,
      counts: {
        classes: (this.store.classes || []).length,
        students: students.filter((s) => s.active !== 0).length,
        pendingReview: pendingReviewCount,
        pendingPull: pendingPullCount,
      },
    };
  }

  emitState() {
    this.emit("tutor-updated", this.getState());
  }

  async apiCall(apiPath, { method = "GET", body = null, binary = false, timeoutMs = 20000 } = {}) {
    if (!this.authManager) {
      return { ok: false, status: 0, data: { detail: "Chưa khởi tạo xác thực Control Plane." } };
    }
    const creds = await this.authManager.getGatewayCredentials();
    if (!creds || !creds.serverUrl || !creds.accessToken) {
      return {
        ok: false,
        status: 401,
        data: { detail: "Cần kết nối và kích hoạt máy chủ Control Plane trước khi đồng bộ lớp học." },
      };
    }

    const url = `${creds.serverUrl}${apiPath}`;
    let res = await httpRequestRaw(url, {
      method,
      body,
      binary,
      timeoutMs,
      headers: { Authorization: `Bearer ${creds.accessToken}` },
    });

    if (res.status === 401 && this.authManager.refreshToken) {
      const refreshed = await this.authManager.refresh();
      if (refreshed && this.authManager.accessToken) {
        res = await httpRequestRaw(url, {
          method,
          body,
          binary,
          timeoutMs,
          headers: { Authorization: `Bearer ${this.authManager.accessToken}` },
        });
      }
    }
    return res;
  }

  startAutoSync() {
    this.stopAutoSync();
    const interval = Math.max(15000, Number(this.store.sync.pollIntervalMs) || DEFAULT_POLL_MS);
    setTimeout(() => {
      if (this.store.sync.autoSyncEnabled) {
        void this.syncNow({ silent: true });
      }
    }, 3500);
    this.pollTimer = setInterval(() => {
      if (this.store.sync.autoSyncEnabled) {
        void this.syncNow({ silent: true });
      }
    }, interval);
  }

  stopAutoSync() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  setAutoSync(enabled) {
    this.store.sync.autoSyncEnabled = Boolean(enabled);
    this.saveStore();
    if (this.store.sync.autoSyncEnabled) this.startAutoSync();
    else this.stopAutoSync();
    this.emitState();
    return this.getState();
  }

  // ===================== Sync & Auto-Pull Submissions =====================

  async syncNow({ silent = false } = {}) {
    if (this.syncing) return { ok: true, skipped: true, state: this.getState() };
    const creds = this.authManager ? await this.authManager.getGatewayCredentials() : null;
    if (!creds || !creds.serverUrl || !creds.accessToken) {
      if (!silent) {
        this.store.sync.lastError = "Chưa cấu hình hoặc chưa kích hoạt máy chủ Control Plane.";
        this.emitState();
      }
      return { ok: false, error: this.store.sync.lastError, state: this.getState() };
    }

    this.syncing = true;
    if (!silent) this.emitState();

    try {
      const boot = await this.apiCall("/v1/tutor/bootstrap", { method: "GET" });
      if (!boot.ok || !boot.data?.ok) {
        this.store.sync.lastError = boot.data?.detail || "Không đồng bộ được dữ liệu lớp học";
        this.saveStore();
        this.emitState();
        return { ok: false, error: this.store.sync.lastError, state: this.getState() };
      }

      this.store.classes = boot.data.classes || [];
      this.store.students = boot.data.students || [];
      this.store.assignments = boot.data.assignments || [];
      this.store.studentNotes = boot.data.student_notes || [];

      const remoteSubs = boot.data.submissions || [];
      for (const rsub of remoteSubs) {
        const prev = this.store.submissions[rsub.id] || {};
        const isRemoteApproved = rsub.feedback_status === "approved";
        const reviewState = isRemoteApproved
          ? "approved"
          : (prev.reviewState === "drafted" ? "drafted" : (prev.localFiles?.length ? "pulled" : rsub.queue_status));

        this.store.submissions[rsub.id] = {
          ...prev,
          ...rsub,
          localFiles: prev.localFiles || [],
          aiDraft: prev.aiDraft || null,
          draftFeedbackText: prev.draftFeedbackText !== undefined
            ? prev.draftFeedbackText
            : (isRemoteApproved ? rsub.feedback_text : ""),
          draftFeedbackLevel: prev.draftFeedbackLevel !== undefined
            ? prev.draftFeedbackLevel
            : (isRemoteApproved ? rsub.feedback_level : ""),
          approvedFeedbackText: isRemoteApproved ? rsub.feedback_text : (prev.approvedFeedbackText || ""),
          approvedFeedbackLevel: isRemoteApproved ? rsub.feedback_level : (prev.approvedFeedbackLevel || ""),
          reviewState,
        };
      }

      this.store.sync.lastSyncAt = new Date().toISOString();
      this.store.sync.lastError = "";
      this.saveStore();

      const pulled = await this.pullPendingQueue();
      this.rebuildAllClassSummaries();
      this.saveStore();
      this.syncing = false;
      this.emitState();
      return { ok: true, pulledCount: pulled.pulledCount, state: this.getState() };
    } finally {
      if (this.syncing) {
        this.syncing = false;
        this.emitState();
      }
    }
  }

  async pullPendingQueue() {
    const qRes = await this.apiCall("/v1/tutor/queue", { method: "GET" });
    if (!qRes.ok || !qRes.data?.ok) {
      return { ok: false, pulledCount: 0, items: [] };
    }

    const items = qRes.data.items || [];
    const pulledNow = [];

    for (const item of items) {
      const clsSlug = safeSlug(item.class_name || item.class_id, "Lop");
      const stuSlug = safeSlug(item.student_name || item.student_id, "Hoc_Sinh");
      const asnSlug = safeSlug(item.assignment_title || item.assignment_id, "Bai_Tap");
      const stamp = String(item.submitted_at || new Date().toISOString()).replace(/[:.]/g, "-").slice(0, 16);
      const targetDir = path.join(this.studentsDir, clsSlug, stuSlug, `${stamp}_${asnSlug}`);
      fs.mkdirSync(targetDir, { recursive: true });

      const localFiles = [];
      let allSaved = true;

      for (let i = 0; i < (item.files || []).length; i++) {
        const f = item.files[i];
        const dl = await this.apiCall(
          `/v1/tutor/submissions/${encodeURIComponent(item.id)}/files/${encodeURIComponent(f.file_id)}`,
          { method: "GET", binary: true, timeoutMs: 30000 }
        );
        if (!dl.ok || !dl.buffer || dl.buffer.length < 64) {
          allSaved = false;
          continue;
        }
        const ext = path.extname(f.filename || f.stored_name || ".jpg") || ".jpg";
        const outName = `trang_${i + 1}_${safeSlug(path.basename(f.filename || "bai", ext), "anh", 24)}${ext}`;
        const outPath = path.join(targetDir, outName);
        fs.writeFileSync(outPath, dl.buffer);
        if (fs.statSync(outPath).size !== dl.buffer.length) {
          allSaved = false;
          continue;
        }
        localFiles.push({
          file_id: f.file_id,
          filename: outName,
          mime: f.mime || "image/jpeg",
          size_bytes: dl.buffer.length,
          localPath: outPath,
        });
      }

      if (allSaved && localFiles.length > 0) {
        const ack = await this.apiCall(`/v1/tutor/submissions/${encodeURIComponent(item.id)}/ack-pull`, {
          method: "POST",
          body: { purge_blob: true },
        });
        const prev = this.store.submissions[item.id] || {};
        this.store.submissions[item.id] = {
          ...prev,
          ...item,
          queue_status: ack.ok ? "pulled" : item.queue_status,
          pulled_at: new Date().toISOString(),
          localDir: targetDir,
          localFiles,
          aiDraft: prev.aiDraft || null,
          draftFeedbackText: prev.draftFeedbackText || "",
          draftFeedbackLevel: prev.draftFeedbackLevel || "",
          reviewState: prev.reviewState === "approved" ? "approved" : (prev.aiDraft ? "drafted" : "pulled"),
        };
        pulledNow.push(this.store.submissions[item.id]);
      }
    }

    if (pulledNow.length > 0) {
      this.store.sync.lastPullAt = new Date().toISOString();
      this.saveStore();
      this.emit("tutor-new-submissions", {
        count: pulledNow.length,
        items: pulledNow.map((s) => ({
          id: s.id,
          student_name: s.student_name,
          assignment_title: s.assignment_title,
          photo_count: s.localFiles.length,
        })),
      });
    }

    return { ok: true, pulledCount: pulledNow.length, items: pulledNow };
  }

  // ===================== Class, Student & Assignment CRUD =====================

  async createClass(payload) {
    const res = await this.apiCall("/v1/tutor/classes", { method: "POST", body: payload });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không tạo được lớp học" };
    this.store.classes.unshift(res.data.classroom);
    this.saveStore();
    this.emitState();
    return { ok: true, classroom: res.data.classroom, state: this.getState() };
  }

  async updateClass(classId, payload) {
    const res = await this.apiCall(`/v1/tutor/classes/${encodeURIComponent(classId)}`, { method: "PATCH", body: payload });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không cập nhật được lớp" };
    const idx = this.store.classes.findIndex((c) => c.id === classId);
    if (idx >= 0) this.store.classes[idx] = res.data.classroom;
    this.saveStore();
    this.emitState();
    return { ok: true, classroom: res.data.classroom, state: this.getState() };
  }

  async deleteClass(classId) {
    const res = await this.apiCall(`/v1/tutor/classes/${encodeURIComponent(classId)}`, { method: "DELETE" });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không xóa được lớp" };
    this.store.classes = this.store.classes.filter((c) => c.id !== classId);
    this.store.students = this.store.students.filter((s) => s.class_id !== classId);
    this.store.assignments = this.store.assignments.filter((a) => a.class_id !== classId);
    for (const [sid, sub] of Object.entries(this.store.submissions)) {
      if (sub.class_id === classId) delete this.store.submissions[sid];
    }
    this.saveStore();
    this.emitState();
    return { ok: true, state: this.getState() };
  }

  async addStudents(classId, studentsInput) {
    const payload = Array.isArray(studentsInput) ? { students: studentsInput } : studentsInput;
    const res = await this.apiCall(`/v1/tutor/classes/${encodeURIComponent(classId)}/students`, {
      method: "POST",
      body: payload,
    });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không thêm được học sinh" };
    const added = res.data.students || (res.data.student ? [res.data.student] : []);
    this.store.students.push(...added);
    this.saveStore();
    this.emitState();
    return { ok: true, students: added, state: this.getState() };
  }

  async updateStudent(studentId, payload) {
    const res = await this.apiCall(`/v1/tutor/students/${encodeURIComponent(studentId)}`, { method: "PATCH", body: payload });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không sửa được học sinh" };
    const idx = this.store.students.findIndex((s) => s.id === studentId);
    if (idx >= 0) this.store.students[idx] = res.data.student;
    this.saveStore();
    this.emitState();
    return { ok: true, student: res.data.student, state: this.getState() };
  }

  async rotateStudentToken(studentId) {
    const res = await this.apiCall(`/v1/tutor/students/${encodeURIComponent(studentId)}/rotate-token`, { method: "POST", body: {} });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không đổi được mã QR" };
    const idx = this.store.students.findIndex((s) => s.id === studentId);
    if (idx >= 0) this.store.students[idx] = res.data.student;
    this.saveStore();
    this.emitState();
    return { ok: true, student: res.data.student, state: this.getState() };
  }

  async deleteStudent(studentId) {
    const res = await this.apiCall(`/v1/tutor/students/${encodeURIComponent(studentId)}`, { method: "DELETE" });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không xóa được học sinh" };
    this.store.students = this.store.students.filter((s) => s.id !== studentId);
    for (const [sid, sub] of Object.entries(this.store.submissions)) {
      if (sub.student_id === studentId) delete this.store.submissions[sid];
    }
    this.saveStore();
    this.emitState();
    return { ok: true, state: this.getState() };
  }

  async createAssignment(classId, payload) {
    const res = await this.apiCall(`/v1/tutor/classes/${encodeURIComponent(classId)}/assignments`, {
      method: "POST",
      body: payload,
    });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không giao được bài" };
    this.store.assignments.unshift(res.data.assignment);
    this.rebuildClassSummary(res.data.assignment.id);
    this.saveStore();
    this.emitState();
    return { ok: true, assignment: res.data.assignment, state: this.getState() };
  }

  async uploadAssignmentMaterials(assignmentId, files = []) {
    if (!files.length) return { ok: true, added: [] };
    const payloadFiles = files.map((f) => ({ name: f.filename || f.name, data_url: f.dataUrl || f.data_url }));
    const res = await this.apiCall(`/v1/tutor/assignments/${encodeURIComponent(assignmentId)}/materials`, {
      method: "POST",
      body: { files: payloadFiles },
      timeoutMs: 45000,
    });
    if (!res.ok || !res.data?.ok) {
      return { ok: false, error: res.data?.detail || "Không tải được file đề bài lên máy chủ" };
    }
    const idx = (this.store.assignments || []).findIndex((a) => a.id === assignmentId);
    if (idx >= 0 && res.data.assignment) {
      this.store.assignments[idx] = res.data.assignment;
    }
    this.saveStore();
    this.emitState();
    return { ok: true, added: res.data.added || [], assignment: res.data.assignment, state: this.getState() };
  }

  async updateAssignment(assignmentId, payload) {
    const res = await this.apiCall(`/v1/tutor/assignments/${encodeURIComponent(assignmentId)}`, {
      method: "PATCH",
      body: payload,
    });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không cập nhật được bài giao" };
    const idx = this.store.assignments.findIndex((a) => a.id === assignmentId);
    if (idx >= 0) this.store.assignments[idx] = res.data.assignment;
    this.saveStore();
    this.emitState();
    return { ok: true, assignment: res.data.assignment, state: this.getState() };
  }

  async deleteAssignment(assignmentId) {
    const res = await this.apiCall(`/v1/tutor/assignments/${encodeURIComponent(assignmentId)}`, { method: "DELETE" });
    if (!res.ok || !res.data?.ok) return { ok: false, error: res.data?.detail || "Không xóa được bài giao" };
    this.store.assignments = this.store.assignments.filter((a) => a.id !== assignmentId);
    for (const [sid, sub] of Object.entries(this.store.submissions)) {
      if (sub.assignment_id === assignmentId) delete this.store.submissions[sid];
    }
    delete this.store.classSummaries[assignmentId];
    this.saveStore();
    this.emitState();
    return { ok: true, state: this.getState() };
  }

  // Export printable HTML QR sheet for all active students in a class
  exportClassQrSheet({ classId, cards = [] }) {
    this.ensureDirs();
    const cls = (this.store.classes || []).find((c) => c.id === classId);
    const clsName = cls ? cls.name : "Lop_Day_Them";
    const esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<title>Phiếu mã QR nộp bài — ${esc(clsName)}</title>
<style>
  body { font-family: "Segoe UI", sans-serif; background: #fff7f1; color: #4c2024; margin: 20px; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  .sub { font-size: 13px; color: #865955; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 14px; }
  .card { background: #fff; border: 1.5px solid #dfb5a6; border-radius: 14px; padding: 14px; text-align: center; page-break-inside: avoid; }
  .name { font-size: 16px; font-weight: 800; margin-bottom: 2px; }
  .parent { font-size: 12px; color: #865955; margin-bottom: 10px; }
  .qr { display: flex; justify-content: center; margin: 6px 0 8px; }
  .qr svg { width: 170px; height: 170px; }
  .url { font-size: 10px; color: #865955; word-break: break-all; background: #fffaf6; padding: 5px; border-radius: 7px; border: 1px solid #edd0c5; }
  .hint { font-size: 11px; color: #15803d; margin-top: 7px; font-weight: 600; }
  @media print { body { background: #fff; margin: 8mm; } }
</style>
</head>
<body>
  <div style="display:flex;align-items:center;gap:12px;margin-bottom:14px;padding-bottom:12px;border-bottom:1.5px solid #edd0c5;">
    <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29" fill="#fffaf6" stroke="#d64631" stroke-width="4"/><path d="M18 22 L23 14 L28 21 Z" fill="#d64631"/><path d="M46 22 L41 14 L36 21 Z" fill="#d64631"/><ellipse cx="32" cy="36" rx="16" ry="15" fill="#d64631"/><circle cx="25" cy="33" r="4" fill="#fff"/><circle cx="39" cy="33" r="4" fill="#fff"/><circle cx="25.5" cy="33" r="2" fill="#4c2024"/><circle cx="39.5" cy="33" r="2" fill="#4c2024"/><path d="M29 39 L32 42 L35 39" stroke="#ffb47b" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>
    <div>
      <h1 style="margin:0 0 2px;">Phiếu Link &amp; Mã QR Học Sinh — ${esc(clsName)}</h1>
      <div class="sub" style="margin:0;">${esc(cls?.schedule_text || "")} · Mỗi học sinh dùng đúng mã QR riêng (không cần mật khẩu).</div>
    </div>
  </div>
  <div class="grid">
    ${cards
      .map(
        (c) => `
      <div class="card">
        <div class="name">${esc(c.displayName)}</div>
        <div class="parent">${esc(c.parentLabel || clsName)}</div>
        <div class="qr">${c.svg || ""}</div>
        <div class="url">${esc(c.portalUrl)}</div>
        <div class="hint">Quét QR bằng Zalo / Camera để xem lịch, chụp bài &amp; đọc nhận xét</div>
      </div>`
      )
      .join("")}
  </div>
</body>
</html>`;

    const filename = `Ma_QR_${safeSlug(clsName, "Lop")}.html`;
    const outPath = path.join(this.reportsDir, filename);
    fs.writeFileSync(outPath, html, "utf-8");
    shell.openPath(outPath);
    return { ok: true, path: outPath, filename };
  }

  readLocalImageDataUrl(localPath) {
    if (!localPath) return { ok: false, error: "Thiếu đường dẫn ảnh" };
    const resolved = path.resolve(localPath);
    const rootResolved = path.resolve(this.rootDir);
    if (!resolved.toLowerCase().startsWith(rootResolved.toLowerCase()) || !fs.existsSync(resolved)) {
      return { ok: false, error: "Không tìm thấy file ảnh bài nộp trên máy" };
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = ext === ".png" ? "image/png" : (ext === ".webp" ? "image/webp" : "image/jpeg");
    const buf = fs.readFileSync(resolved);
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString("base64")}`, sizeBytes: buf.length };
  }

  // ===================== Step 4: Student History, AI Draft Grading & Mandatory Approval =====================

  getStudentHistory(studentId, excludeSubmissionId = null, limit = 6) {
    const subs = Object.values(this.store.submissions || {})
      .filter((s) => s.student_id === studentId && s.id !== excludeSubmissionId)
      .filter((s) => s.reviewState === "approved" || s.aiDraft)
      .sort((a, b) => String(b.submitted_at || "").localeCompare(String(a.submitted_at || "")))
      .slice(0, limit);

    return subs.map((s) => ({
      submissionId: s.id,
      assignmentTitle: s.assignment_title || "",
      submittedAt: s.submitted_at || "",
      level: s.approvedFeedbackLevel || s.draftFeedbackLevel || s.aiDraft?.level || "",
      strengths: s.aiDraft?.strengths || [],
      mistakes: s.aiDraft?.mistakes || [],
      feedback: s.approvedFeedbackText || s.draftFeedbackText || "",
      approved: s.reviewState === "approved",
    }));
  }

  rebuildClassSummary(assignmentId) {
    const asn = (this.store.assignments || []).find((a) => a.id === assignmentId);
    if (!asn) return null;

    const classStudents = (this.store.students || []).filter((s) => s.class_id === asn.class_id && s.active !== 0);
    const asnSubs = Object.values(this.store.submissions || {})
      .filter((s) => s.assignment_id === assignmentId)
      .sort((a, b) => String(b.submitted_at || "").localeCompare(String(a.submitted_at || "")));

    const latestByStudent = new Map();
    for (const sub of asnSubs) {
      if (!latestByStudent.has(sub.student_id)) {
        latestByStudent.set(sub.student_id, sub);
      }
    }

    const levelCounts = { "Tốt": 0, "Đạt": 0, "Cần cố gắng": 0 };
    const mistakeFreq = new Map();
    const rows = [];
    let submittedCount = 0;
    let draftedCount = 0;
    let approvedCount = 0;

    for (const stu of classStudents) {
      const sub = latestByStudent.get(stu.id) || null;
      if (!sub) {
        rows.push({
          studentId: stu.id,
          studentName: stu.display_name,
          submissionId: null,
          status: "missing",
          statusLabel: "Chưa nộp",
          level: "",
          scoreHint: "",
          mistakesSummary: "",
          progressNote: "",
          submittedAt: "",
        });
        continue;
      }

      submittedCount++;
      if (sub.reviewState === "approved") approvedCount++;
      else if (sub.reviewState === "drafted" || sub.aiDraft) draftedCount++;

      const level = sub.approvedFeedbackLevel || sub.draftFeedbackLevel || sub.aiDraft?.level || "";
      if (level && Object.prototype.hasOwnProperty.call(levelCounts, level)) {
        levelCounts[level]++;
      }

      const mistakes = sub.aiDraft?.mistakes || [];
      for (const m of mistakes) {
        const key = m.trim().toLowerCase();
        if (!key) continue;
        const cur = mistakeFreq.get(key) || { text: m.trim(), count: 0 };
        cur.count += 1;
        mistakeFreq.set(key, cur);
      }

      const statusLabel =
        sub.reviewState === "approved"
          ? "Đã duyệt & gửi"
          : (sub.reviewState === "drafted" || sub.aiDraft
              ? "AI đã nháp (Chưa gửi)"
              : (sub.reviewState === "pending_pull" ? "Chờ kéo về máy" : "Đã kéo về máy"));

      rows.push({
        studentId: stu.id,
        studentName: stu.display_name,
        submissionId: sub.id,
        status: sub.reviewState || "pulled",
        statusLabel,
        level,
        scoreHint: sub.aiDraft?.scoreHint || "",
        mistakesSummary: mistakes.slice(0, 2).join("; "),
        progressNote: sub.aiDraft?.progressNote || "",
        submittedAt: sub.submitted_at || "",
      });
    }

    const commonMistakes = Array.from(mistakeFreq.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const prevSummary = this.store.classSummaries[assignmentId] || {};
    const summary = {
      assignmentId,
      classId: asn.class_id,
      assignmentTitle: asn.title,
      totalStudents: classStudents.length,
      submittedCount,
      missingCount: Math.max(0, classStudents.length - submittedCount),
      draftedCount,
      approvedCount,
      levelCounts,
      commonMistakes,
      aiClassNote: prevSummary.aiClassNote || "",
      rows,
      updatedAt: new Date().toISOString(),
    };

    this.store.classSummaries[assignmentId] = summary;
    return summary;
  }

  rebuildAllClassSummaries() {
    for (const a of this.store.assignments || []) {
      this.rebuildClassSummary(a.id);
    }
  }

  async analyzeSubmissionWithAI(submissionId, { modelOverride = null } = {}) {
    const sub = this.store.submissions[submissionId];
    if (!sub) return { ok: false, error: "Không tìm thấy bài nộp" };

    const imagePaths = (sub.localFiles || [])
      .map((f) => f.localPath)
      .filter((p) => p && fs.existsSync(p));
    if (!imagePaths.length) {
      return { ok: false, error: "Bài nộp chưa có ảnh trên máy PC. Hãy bấm Đồng bộ kéo bài trước." };
    }
    if (!this.bridge) {
      return { ok: false, error: "AI Bridge chưa sẵn sàng." };
    }

    let quotaCharged = false;
    if (this.authManager && this.authManager.isEnforced()) {
      const gate = await this.authManager.authorizeRun("chat", modelOverride || null);
      if (!gate.allowed) {
        return { ok: false, error: gate.reason };
      }
      quotaCharged = !gate.offlineGrace;
    }

    const cls = (this.store.classes || []).find((c) => c.id === sub.class_id);
    const asn = (this.store.assignments || []).find((a) => a.id === sub.assignment_id);
    const history = this.getStudentHistory(sub.student_id, submissionId, 6);

    const historyBlock = history.length
      ? history
          .map((h, i) => {
            const errs = h.mistakes.length ? ` | Lỗi cũ: ${h.mistakes.join("; ")}` : "";
            return `${i + 1}. [${h.assignmentTitle}] Mức: ${h.level || "Chưa rõ"}${errs} | Nhận xét trước: ${h.feedback.slice(0, 160)}`;
          })
          .join("\n")
      : "(Chưa có lịch sử bài trước của học sinh này)";

    const prompt = [
      "BẠN LÀ TRỢ LÝ CHẤM BÀI LỚP HỌC CHO GIÁO VIÊN (CHỈ TRẢ VỀ ĐÚNG 1 OBJECT JSON THUẦN, KHÔNG DÙNG TOOL, KHÔNG THÊM CHỮ NGOÀI JSON).",
      "Hãy đọc thật kỹ ảnh vở bài làm đính kèm của học sinh, đối chiếu yêu cầu bài giao và lịch sử học tập trước đó của chính em để viết BẢN NHÁP lời phê cho giáo viên xem và sửa trước khi duyệt.",
      "",
      `- Lớp: ${cls?.name || sub.class_name || ""} (${cls?.subject || ""} ${cls?.grade || ""})`,
      `- Bài giao: ${asn?.title || sub.assignment_title || ""}`,
      `- Yêu cầu bài giao: ${asn?.description || "(Giáo viên không ghi thêm mô tả)"}`,
      `- Học sinh: ${sub.student_name || ""}`,
      `- Ghi chú của học sinh: ${sub.student_note || "(Không có)"}`,
      "- Lịch sử bài làm gần đây của học sinh này:",
      historyBlock,
      "",
      "YÊU CẦU ĐẦU RA — TRẢ ĐÚNG JSON VỚI CÁC KHÓA SAU:",
      "{",
      '  "level": "Tốt" | "Đạt" | "Cần cố gắng",',
      '  "score_hint": "ước lượng ngắn gọn, vd: 8.5/10 hoặc Hoàn thành tốt (nếu khó định điểm ghi trống)",',
      '  "work_summary": "tóm tắt 1-2 câu trung thực những gì nhìn thấy trong ảnh vở (nếu ảnh mờ chỗ nào ghi rõ chỗ đó, tuyệt đối không bịa)",',
      '  "strengths": ["điểm làm tốt cụ thể 1", "điểm tốt 2"],',
      '  "mistakes": ["lỗi sai hoặc chỗ cần luyện thêm cụ thể 1", "lỗi 2"],',
      '  "progress_note": "so sánh ngắn với lịch sử bài trước (nếu có tiến bộ hoặc lặp lại lỗi cũ)",',
      '  "draft_feedback": "Lời phê nháp bằng tiếng Việt ấm áp, cụ thể theo kỹ năng (2-4 câu) để giáo viên xem, chỉnh nhanh rồi tự tay bấm Duyệt gửi cho học sinh/phụ huynh."',
      "}",
    ].join("\n");

    const res = await this.bridge.runTaskIsolated({
      prompt,
      files: imagePaths,
      role: "vision",
      modelOverride,
    });

    if (quotaCharged && this.authManager && (res.hitLimit || res.networkOffline || res.code === -1)) {
      await this.authManager.refundRun(res.networkOffline ? "network_offline" : (res.hitLimit ? "upstream_429" : "cli_spawn_error"));
    }

    if (!res.ok) {
      return { ok: false, error: res.text || "AI chưa phân tích được ảnh bài nộp." };
    }

    const parsed = parseAiGradingJson(res.text);

    // CRITICAL INVARIANT: AI grading ONLY writes local draft fields. NEVER pushes to Control Plane!
    sub.aiDraft = {
      ...parsed,
      model: res.model || "",
      generatedAt: new Date().toISOString(),
    };
    if (sub.reviewState !== "approved") {
      sub.draftFeedbackText = parsed.draftFeedback;
      sub.draftFeedbackLevel = parsed.level;
      sub.reviewState = "drafted";
    }

    this.rebuildClassSummary(sub.assignment_id);
    this.saveStore();
    this.emitState();
    return { ok: true, submission: sub, summary: this.store.classSummaries[sub.assignment_id], state: this.getState() };
  }

  async analyzeAssignmentBatchWithAI(assignmentId, { onlyUndrafted = true, modelOverride = null } = {}) {
    if (this.aiRunning) {
      return { ok: false, error: "Đang có tiến trình AI chấm bài đang chạy." };
    }

    const candidates = Object.values(this.store.submissions || {})
      .filter((s) => s.assignment_id === assignmentId)
      .filter((s) => (s.localFiles || []).some((f) => f.localPath && fs.existsSync(f.localPath)))
      .filter((s) => (!onlyUndrafted ? true : !s.aiDraft && s.reviewState !== "approved"))
      .sort((a, b) => String(a.student_name || "").localeCompare(String(b.student_name || "")));

    if (!candidates.length) {
      const summary = this.rebuildClassSummary(assignmentId);
      this.saveStore();
      this.emitState();
      return { ok: true, processed: 0, errors: [], summary, state: this.getState() };
    }

    this.aiRunning = true;
    this.emitState();

    const errors = [];
    let processed = 0;

    try {
      for (let i = 0; i < candidates.length; i++) {
        const sub = candidates[i];
        this.emit("tutor-ai-progress", {
          assignmentId,
          current: i + 1,
          total: candidates.length,
          studentName: sub.student_name || "",
        });
        const r = await this.analyzeSubmissionWithAI(sub.id, { modelOverride });
        if (r.ok) processed++;
        else errors.push({ submissionId: sub.id, studentName: sub.student_name, error: r.error });
      }

      const summary = this.rebuildClassSummary(assignmentId);
      if (summary && summary.submittedCount > 0) {
        const topErrs = summary.commonMistakes.map((m) => `${m.text} (${m.count} em)`).join("; ");
        summary.aiClassNote = topErrs
          ? `Đã tạo nháp ${summary.draftedCount + summary.approvedCount}/${summary.submittedCount} bài nộp. Lỗi phổ biến cần ôn đầu buổi sau: ${topErrs}.`
          : `Đã tạo nháp ${summary.draftedCount + summary.approvedCount}/${summary.submittedCount} bài nộp. Các em nắm bài khá đều, thầy/cô xem và bấm Duyệt từng em nhé.`;
      }
      this.saveStore();
      this.emitState();
      return { ok: true, processed, errors, summary, state: this.getState() };
    } finally {
      this.aiRunning = false;
      this.emit("tutor-ai-progress", { assignmentId, done: true, processed, total: candidates.length });
      this.emitState();
    }
  }

  saveLocalDraft(submissionId, { feedbackText, feedbackLevel }) {
    const sub = this.store.submissions[submissionId];
    if (!sub) return { ok: false, error: "Không tìm thấy bài nộp" };
    sub.draftFeedbackText = String(feedbackText || "").trim();
    sub.draftFeedbackLevel = VALID_LEVELS.has(String(feedbackLevel || "").trim())
      ? String(feedbackLevel || "").trim()
      : "";
    if (sub.reviewState !== "approved") {
      sub.reviewState = "drafted";
    }
    this.rebuildClassSummary(sub.assignment_id);
    this.saveStore();
    this.emitState();
    return { ok: true, submission: sub, state: this.getState() };
  }

  async approveFeedback(submissionId, { feedbackText, feedbackLevel }) {
    const sub = this.store.submissions[submissionId];
    if (!sub) return { ok: false, error: "Không tìm thấy bài nộp" };

    const cleanText = String(feedbackText || "").trim();
    if (!cleanText) {
      return { ok: false, error: "Vui lòng nhập lời phê trước khi bấm Duyệt." };
    }
    const cleanLevel = VALID_LEVELS.has(String(feedbackLevel || "").trim())
      ? String(feedbackLevel || "").trim()
      : "";

    const res = await this.apiCall(`/v1/tutor/submissions/${encodeURIComponent(submissionId)}/feedback`, {
      method: "POST",
      body: {
        approved: true,
        feedback_text: cleanText,
        feedback_level: cleanLevel,
      },
    });
    if (!res.ok || !res.data?.ok) {
      return { ok: false, error: res.data?.detail || "Không đẩy được nhận xét về điện thoại học sinh." };
    }

    sub.draftFeedbackText = cleanText;
    sub.draftFeedbackLevel = cleanLevel;
    sub.approvedFeedbackText = cleanText;
    sub.approvedFeedbackLevel = cleanLevel;
    sub.feedback_status = "approved";
    sub.feedback_text = cleanText;
    sub.feedback_level = cleanLevel;
    sub.feedback_published_at = res.data.feedback_published_at || new Date().toISOString();
    sub.reviewState = "approved";

    this.rebuildClassSummary(sub.assignment_id);
    this.saveStore();
    this.emitState();
    return { ok: true, submission: sub, state: this.getState() };
  }

  async retractFeedback(submissionId) {
    const sub = this.store.submissions[submissionId];
    if (!sub) return { ok: false, error: "Không tìm thấy bài nộp" };

    const res = await this.apiCall(`/v1/tutor/submissions/${encodeURIComponent(submissionId)}/feedback`, {
      method: "DELETE",
    });
    if (!res.ok || !res.data?.ok) {
      return { ok: false, error: res.data?.detail || "Không thu hồi được nhận xét." };
    }

    sub.feedback_status = "none";
    sub.feedback_text = "";
    sub.feedback_level = "";
    sub.feedback_published_at = null;
    sub.approvedFeedbackText = "";
    sub.approvedFeedbackLevel = "";
    sub.reviewState = sub.aiDraft || sub.draftFeedbackText ? "drafted" : "pulled";

    this.rebuildClassSummary(sub.assignment_id);
    this.saveStore();
    this.emitState();
    return { ok: true, submission: sub, state: this.getState() };
  }

  // ===================== Unified Ultra-Minimal Classroom AI Agent =====================

  _resolveClassIdByHint(classIdOrName, createdNameMap) {
    const raw = String(classIdOrName || "").trim();
    if (!raw) return null;
    const classes = this.store.classes || [];
    const byId = classes.find((c) => c.id === raw);
    if (byId) return byId.id;

    const norm = removeDiacritics(raw).toLowerCase();
    if (createdNameMap && createdNameMap.has(norm)) {
      return createdNameMap.get(norm);
    }
    const exactName = classes.find((c) => removeDiacritics(c.name).toLowerCase() === norm);
    if (exactName) return exactName.id;
    const partial = classes.find((c) => removeDiacritics(c.name).toLowerCase().includes(norm) || norm.includes(removeDiacritics(c.name).toLowerCase()));
    return partial ? partial.id : null;
  }

  _resolveStudentByHint(studentIdOrName, classId = null) {
    const raw = String(studentIdOrName || "").trim();
    if (!raw) return null;
    const pool = (this.store.students || []).filter((s) => (!classId || s.class_id === classId) && s.active !== 0);
    const byId = pool.find((s) => s.id === raw);
    if (byId) return byId;
    const norm = removeDiacritics(raw).toLowerCase();
    return (
      pool.find((s) => removeDiacritics(s.display_name).toLowerCase() === norm) ||
      pool.find((s) => removeDiacritics(s.display_name).toLowerCase().includes(norm) || norm.includes(removeDiacritics(s.display_name).toLowerCase())) ||
      null
    );
  }

  _resolveAssignmentByHint(asnIdOrTitle, classId = null) {
    const raw = String(asnIdOrTitle || "").trim();
    const pool = (this.store.assignments || []).filter((a) => !classId || a.class_id === classId);
    if (!raw) return pool[0] || null;
    const byId = pool.find((a) => a.id === raw);
    if (byId) return byId;
    const norm = removeDiacritics(raw).toLowerCase();
    return (
      pool.find((a) => removeDiacritics(a.title).toLowerCase() === norm) ||
      pool.find((a) => removeDiacritics(a.title).toLowerCase().includes(norm) || norm.includes(removeDiacritics(a.title).toLowerCase())) ||
      null
    );
  }

  async executeSetupActions(actions = [], { attachedFiles = [] } = {}) {
    if (!Array.isArray(actions) || !actions.length) {
      return { ok: false, error: "Chưa có thao tác nào để thiết lập.", results: [], lastClassId: null, uiDirective: null };
    }

    const createdNameMap = new Map();
    const results = [];
    let lastClassId = null;
    let uiDirective = null;

    for (const act of actions) {
      if (!act || typeof act !== "object") continue;
      const type = String(act.type || "").trim();

      if (type === "create_class") {
        const name = String(act.name || "").trim();
        if (!name) continue;
        const existingId = this._resolveClassIdByHint(name, createdNameMap);
        const exactExisting = existingId
          ? (this.store.classes || []).find((c) => c.id === existingId && removeDiacritics(c.name).toLowerCase() === removeDiacritics(name).toLowerCase())
          : null;
        if (exactExisting) {
          lastClassId = exactExisting.id;
          createdNameMap.set(removeDiacritics(name).toLowerCase(), exactExisting.id);
          results.push({ type, ok: true, reused: true, classId: exactExisting.id, label: `Dùng lớp sẵn có: ${exactExisting.name}` });
          continue;
        }
        const r = await this.createClass({
          name,
          subject: String(act.subject || "").trim(),
          grade: String(act.grade || "").trim(),
          schedule_text: String(act.schedule_text || act.schedule || "").trim(),
          note: String(act.note || "").trim(),
        });
        if (r.ok && r.classroom) {
          lastClassId = r.classroom.id;
          createdNameMap.set(removeDiacritics(r.classroom.name).toLowerCase(), r.classroom.id);
          results.push({
            type,
            ok: true,
            classId: r.classroom.id,
            label: `Lớp "${r.classroom.name}"${r.classroom.schedule_text ? " · " + r.classroom.schedule_text : ""}`,
          });
        } else {
          results.push({ type, ok: false, error: r.error || `Không tạo được lớp "${name}"` });
        }
      } else if (type === "update_class") {
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        if (!cid) {
          results.push({ type, ok: false, error: `Không tìm thấy lớp "${act.class_name || act.class_id || ""}"` });
          continue;
        }
        const patch = {};
        if (act.name !== undefined) patch.name = String(act.name).trim();
        if (act.subject !== undefined) patch.subject = String(act.subject).trim();
        if (act.grade !== undefined) patch.grade = String(act.grade).trim();
        if (act.schedule_text !== undefined || act.schedule !== undefined) {
          patch.schedule_text = String(act.schedule_text ?? act.schedule).trim();
        }
        if (act.note !== undefined) patch.note = String(act.note).trim();
        const r = await this.updateClass(cid, patch);
        if (r.ok && r.classroom) {
          lastClassId = r.classroom.id;
          results.push({ type, ok: true, classId: r.classroom.id, label: `Cập nhật lớp "${r.classroom.name}"` });
        } else {
          results.push({ type, ok: false, error: r.error || "Không cập nhật được lớp" });
        }
      } else if (type === "add_students") {
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        if (!cid) {
          results.push({ type, ok: false, error: `Chưa xác định được lớp để thêm học sinh` });
          continue;
        }
        const rawList = Array.isArray(act.students) ? act.students : [];
        const existingNames = new Set(
          (this.store.students || [])
            .filter((s) => s.class_id === cid)
            .map((s) => removeDiacritics(s.display_name).toLowerCase())
        );
        const toAdd = [];
        for (const entry of rawList) {
          const display_name = typeof entry === "string" ? entry.trim() : String(entry?.display_name || entry?.name || "").trim();
          const parent_label = typeof entry === "object" && entry ? String(entry.parent_label || entry.parent || "").trim() : "";
          if (!display_name) continue;
          const key = removeDiacritics(display_name).toLowerCase();
          if (existingNames.has(key)) continue;
          existingNames.add(key);
          toAdd.push({ display_name, parent_label });
        }
        if (!toAdd.length) {
          results.push({ type, ok: true, classId: cid, label: "Học sinh đã có trong lớp" });
          continue;
        }
        const r = await this.addStudents(cid, toAdd);
        if (r.ok) {
          lastClassId = cid;
          const namesPreview = (r.students || []).map((s) => s.display_name).slice(0, 4).join(", ");
          const suffix = (r.students || []).length > 4 ? ` +${r.students.length - 4}` : "";
          results.push({
            type,
            ok: true,
            classId: cid,
            count: (r.students || []).length,
            label: `+${(r.students || []).length} HS & mã QR (${namesPreview}${suffix})`,
          });
        } else {
          results.push({ type, ok: false, error: r.error || "Không thêm được học sinh" });
        }
      } else if (type === "create_assignment") {
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        if (!cid) {
          results.push({ type, ok: false, error: `Chưa rõ lớp để giao bài "${act.title || ""}"` });
          continue;
        }
        const title = String(act.title || "").trim();
        if (!title) continue;

        const cls = (this.store.classes || []).find((c) => c.id === cid) || null;
        const rawSource = String(act.material_source || act.materialSource || "").trim().toLowerCase();
        const materialSource = rawSource || (act.file_path || attachedFiles.length ? "local_file" : "none");
        const outputFormat = String(act.output_format || act.outputFormat || "pdf").trim().toLowerCase();

        // Prepare PDF/Image material first if requested (AI generate, web search, or local Vault file)
        let preparedFiles = [];
        if (materialSource !== "none") {
          const matRes = await prepareAssignmentMaterial({
            workspaceDir: this.workspaceDir,
            bridge: this.bridge,
            classroom: cls,
            assignmentTitle: title,
            description: String(act.description || "").trim(),
            dueAt: String(act.due_at || "").trim(),
            source: materialSource,
            promptDetail: String(act.prompt_detail || act.promptDetail || act.description || "").trim(),
            localFilePath: String(act.file_path || act.filePath || (attachedFiles[0] || "")).trim(),
            attachedFiles,
            outputFormat,
          });
          if (!matRes.ok) {
            results.push({ type, ok: false, error: matRes.error || `Không chuẩn bị được file đề bài "${title}"` });
            continue;
          }
          preparedFiles = matRes.files || [];
        }

        const r = await this.createAssignment(cid, {
          title,
          description: String(act.description || "").trim(),
          due_at: String(act.due_at || "").trim(),
          session_date: String(act.session_date || "").trim(),
        });
        if (r.ok && r.assignment) {
          lastClassId = cid;
          let matNote = "";
          let materialFilePath = "";
          if (preparedFiles.length) {
            const up = await this.uploadAssignmentMaterials(r.assignment.id, preparedFiles);
            if (!up.ok) {
              results.push({
                type,
                ok: false,
                error: `Đã tạo bài "${title}" nhưng gửi file đề lỗi: ${up.error}`,
              });
              continue;
            }
            const first = preparedFiles[0];
            materialFilePath = first.filePath || "";
            const fmtTag = first.mime === "application/pdf" ? "PDF" : "Ảnh";
            matNote = ` kèm ${fmtTag} (${first.filename})`;
          }
          results.push({
            type,
            ok: true,
            classId: cid,
            assignmentId: r.assignment.id,
            materialFilePath,
            label: `Giao bài "${r.assignment.title}"${matNote}`,
          });
        } else {
          results.push({ type, ok: false, error: r.error || `Không giao được bài "${title}"` });
        }
      } else if (type === "close_assignment") {
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        const asn = this._resolveAssignmentByHint(act.assignment_id || act.title, cid);
        if (!asn) {
          results.push({ type, ok: false, error: "Không tìm thấy bài giao cần đóng" });
          continue;
        }
        const status = act.reopen ? "open" : "closed";
        const r = await this.updateAssignment(asn.id, { status });
        if (r.ok) {
          results.push({ type, ok: true, classId: asn.class_id, label: `${status === "closed" ? "Đã đóng" : "Đã mở lại"} bài "${asn.title}"` });
        } else {
          results.push({ type, ok: false, error: r.error || "Không đổi được trạng thái bài" });
        }
      } else if (type === "sync_pull") {
        const r = await this.syncNow({ silent: false });
        results.push({
          type,
          ok: Boolean(r.ok),
          label: r.ok ? (r.pulledCount > 0 ? `Kéo về ${r.pulledCount} bài nộp mới` : "Đã đồng bộ, chưa có bài mới") : undefined,
          error: r.ok ? undefined : (r.error || "Không đồng bộ được"),
        });
      } else if (type === "grade_assignment") {
        // STRICT INVARIANT: AI grading creates LOCAL DRAFTS ONLY, never sends to phone!
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        const asn = this._resolveAssignmentByHint(act.assignment_id || act.title, cid);
        if (!asn) {
          results.push({ type, ok: false, error: "Chưa tìm thấy bài giao để chấm" });
          continue;
        }
        const stu = act.student_name ? this._resolveStudentByHint(act.student_name, asn.class_id) : null;
        if (stu) {
          const sub = Object.values(this.store.submissions || []).find(
            (s) => s.assignment_id === asn.id && s.student_id === stu.id
          );
          if (!sub) {
            results.push({ type, ok: false, error: `${stu.display_name} chưa có bài nộp cho "${asn.title}"` });
            continue;
          }
          const g = await this.analyzeSubmissionWithAI(sub.id);
          if (g.ok) {
            lastClassId = asn.class_id;
            uiDirective = { view: "review", classId: asn.class_id, assignmentId: asn.id, submissionId: sub.id };
            results.push({ type, ok: true, label: `Đã viết nháp lời phê cho ${stu.display_name} (chờ cô duyệt)` });
          } else {
            results.push({ type, ok: false, error: g.error || "Chưa chấm được bài" });
          }
        } else {
          const g = await this.analyzeAssignmentBatchWithAI(asn.id, { onlyUndrafted: true });
          if (g.ok) {
            lastClassId = asn.class_id;
            uiDirective = { view: "review", classId: asn.class_id, assignmentId: asn.id };
            results.push({
              type,
              ok: true,
              label: g.processed > 0
                ? `AI đã viết nháp ${g.processed} bài "${asn.title}" (chờ cô duyệt)`
                : `Các bài nộp của "${asn.title}" đều đã có nháp`,
            });
          } else {
            results.push({ type, ok: false, error: g.error || "Chưa chấm được bài" });
          }
        }
      } else if (type === "open_qr") {
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        const stu = act.student_name ? this._resolveStudentByHint(act.student_name, cid) : null;
        if (stu) {
          lastClassId = stu.class_id;
          uiDirective = { view: "roster", classId: stu.class_id, openQrStudentId: stu.id };
          results.push({ type, ok: true, label: `Mở mã QR của ${stu.display_name}` });
        } else if (cid) {
          lastClassId = cid;
          uiDirective = { view: "roster", classId: cid, exportQrClassId: cid };
          results.push({ type, ok: true, label: "Mở phiếu QR cả lớp" });
        }
      } else if (type === "open_review") {
        const cid = this._resolveClassIdByHint(act.class_id || act.class_name, createdNameMap) || lastClassId;
        const asn = this._resolveAssignmentByHint(act.assignment_id || act.title, cid);
        const stu = act.student_name ? this._resolveStudentByHint(act.student_name, asn ? asn.class_id : cid) : null;
        const sub = Object.values(this.store.submissions || []).find((s) => {
          if (asn && s.assignment_id !== asn.id) return false;
          if (stu && s.student_id !== stu.id) return false;
          return !stu && !asn ? s.reviewState !== "approved" : true;
        });
        uiDirective = {
          view: "review",
          classId: sub ? sub.class_id : (asn ? asn.class_id : cid),
          assignmentId: sub ? sub.assignment_id : (asn ? asn.id : null),
          submissionId: sub ? sub.id : null,
        };
        results.push({ type, ok: true, label: stu ? `Mở bài của ${stu.display_name} để cô duyệt` : "Mở màn hình duyệt bài" });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.filter((r) => !r.ok).length;
    return {
      ok: okCount > 0 && failCount === 0,
      partial: okCount > 0 && failCount > 0,
      okCount,
      failCount,
      lastClassId,
      uiDirective,
      results,
      state: this.getState(),
    };
  }

  async chatSetupAssistant({ message, history = [], files = [], autoExecute = true, modelOverride = null }) {
    const cleanMsg = String(message || "").trim();
    const validFiles = (Array.isArray(files) ? files : []).filter((p) => p && fs.existsSync(p));
    if (!cleanMsg && !validFiles.length) {
      return { ok: false, error: "Hãy nhập hoặc nói yêu cầu của thầy/cô." };
    }

    // Zero-quota natural-language Pet self-styling even from the Tutoring chat box
    let petStyleNote = "";
    if (cleanMsg && validFiles.length === 0) {
      try {
        const uiCfgPath = path.join(this.workspaceDir, ".assistant", "ui_config.json");
        let curCfg = {};
        if (fs.existsSync(uiCfgPath)) {
          curCfg = JSON.parse(fs.readFileSync(uiCfgPath, "utf-8")) || {};
        }
        const petIntent = analyzePetStylePrompt(cleanMsg, curCfg);
        if (petIntent.matched && petIntent.patch) {
          const merged = { ...curCfg, ...petIntent.patch };
          delete merged.controlPlaneUrl;
          fs.mkdirSync(path.dirname(uiCfgPath), { recursive: true });
          fs.writeFileSync(uiCfgPath, JSON.stringify(merged, null, 2), "utf-8");
          if (petIntent.isPurePetRequest) {
            return {
              ok: true,
              reply: petIntent.replyText,
              readyToExecute: false,
              planSummary: "",
              clarifyQuestions: [],
              actions: [],
              executed: false,
              state: this.getState(),
            };
          }
          petStyleNote = petIntent.replyText;
        }
      } catch {}
    }

    if (!this.bridge) {
      return { ok: false, error: "AI Bridge chưa sẵn sàng." };
    }

    let quotaCharged = false;
    if (this.authManager && this.authManager.isEnforced()) {
      const gate = await this.authManager.authorizeRun("chat", modelOverride || null);
      if (!gate.allowed) {
        return { ok: false, error: gate.reason };
      }
      quotaCharged = !gate.offlineGrace;
    }

    // Build compact, rich real-time classroom state snapshot so teacher can ASK anything instead of reading cluttered dashboards!
    const classLines = (this.store.classes || []).map((c) => {
      const stus = (this.store.students || []).filter((s) => s.class_id === c.id && s.active !== 0);
      const stuNames = stus.map((s) => s.display_name).join(", ");
      const asns = (this.store.assignments || []).filter((a) => a.class_id === c.id).slice(0, 4);
      const asnBits = asns.map((a) => {
        const sum = this.rebuildClassSummary(a.id);
        const missingNames = sum ? sum.rows.filter((r) => r.status === "missing").map((r) => r.studentName) : [];
        const pendingNames = sum ? sum.rows.filter((r) => r.status === "pulled" || r.status === "drafted").map((r) => r.studentName) : [];
        return `  * Bài "${a.title}" (${a.status}, hạn: ${a.due_at || "không"}) — nộp ${sum?.submittedCount || 0}/${sum?.totalStudents || 0} | chưa nộp: [${missingNames.join(", ") || "không"}] | chờ duyệt: [${pendingNames.join(", ") || "không"}]`;
      });
      return `- Lớp "${c.name}" (${c.subject || "?"} ${c.grade || ""}, lịch: ${c.schedule_text || "chưa đặt"}, ${stus.length} HS: ${stuNames || "trống"})${asnBits.length ? "\n" + asnBits.join("\n") : ""}`;
    });
    const liveStateText = classLines.length ? classLines.join("\n") : "(Chưa có lớp học nào)";

    const recentNotes = (this.store.studentNotes || []).slice(0, 12);
    const studentNotesText = recentNotes.length
      ? recentNotes.map((n) => `- [${n.class_name || ""}] ${n.student_name || "Học sinh"}: "${n.content}" (${n.created_at || ""})`).join("\n")
      : "(Chưa có góp ý mới từ học sinh)";

    const vaultFiles = listVaultFiles(this.workspaceDir, 22);
    const vaultText = vaultFiles.length
      ? vaultFiles.map((f) => `- ${f.relPath} (${f.ext})`).join("\n")
      : "(Chưa có file đề bài sẵn trong Tủ tài liệu)";

    const attachedText = validFiles.length
      ? validFiles.map((p) => `- ${path.basename(p)} (${p})`).join("\n")
      : "(Không có file đính kèm trong tin nhắn này)";

    const histText = (Array.isArray(history) ? history : [])
      .slice(-10)
      .map((h) => `${h.role === "user" ? "Giáo viên" : "EduAgent"}: ${String(h.text || "").trim()}`)
      .join("\n");

    const nowVn = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" });
    const prompt = [
      "BẠN LÀ EDUAGENT — TRỢ LÝ LỚP HỌC THỰC THỤ (CHỈ TRẢ VỀ ĐÚNG 1 OBJECT JSON THUẦN, KHÔNG DÙNG TOOL, KHÔNG CHỮ NGOÀI JSON).",
      "Triết lý: SIÊU TỐI GIẢN, TRẢ LỜI NGẮN GỌN (1–3 câu đi thẳng vào việc), LÀM ĐƯỢC VIỆC THẬT trên hệ thống.",
      "Bạn trả lời mọi câu hỏi về lớp dựa trên DỮ LIỆU THẬT, hỏi trắc nghiệm chọn nhanh khi yêu cầu giao bài còn mơ hồ, và tự thực thi `actions` (bao gồm tự soạn đề, tìm đề trên mạng, hoặc lấy file sẵn trong Tủ rồi xuất PDF/Ảnh đẩy thẳng về điện thoại học sinh).",
      "",
      `Giờ hiện tại (UTC+7): ${nowVn}`,
      "",
      "--- DỮ LIỆU LỚP HỌC THẬT HIỆN TẠI ---",
      liveStateText,
      "",
      "--- GÓP Ý / NHẮN GỬI TỪ HỌC SINH ---",
      studentNotesText,
      "",
      "--- FILE TÀI LIỆU CÓ SẴN TRONG TỦ CỦA GIÁO VIÊN ---",
      vaultText,
      "",
      "--- FILE ĐÍNH KÈM TRONG TIN NHẮN NÀY ---",
      attachedText,
      "",
      "--- HỘI THOẠI GẦN ĐÂY ---",
      histText || "(Mới bắt đầu)",
      "",
      "--- YÊU CẦU CỦA GIÁO VIÊN ---",
      cleanMsg || "(Đính kèm file/ảnh)",
      "",
      "QUY TẮC:",
      "1. Nếu giáo viên chỉ hỏi thông tin: trả lời ngắn gọn từ dữ liệu thật, `actions: []`, `clarify_questions: []`, `ready_to_execute: false`.",
      "2. KHI GIÁO VIÊN MUỐN GIAO BÀI NHƯNG YÊU CẦU CÒN MƠ HỒ (chưa rõ nguồn đề: AI tự tạo / kiếm trên mạng / lấy file trong Tủ; hoặc chưa rõ dạng bài/mức độ; hoặc chưa rõ định dạng PDF hay Ảnh): ĐẶT `ready_to_execute: false`, `actions: []`, và trả về 2–3 câu hỏi trắc nghiệm ngắn trong `clarify_questions` (mỗi câu 2–4 lựa chọn ngắn gọn; nếu có file liên quan trong Tủ thì đưa tên file thành 1 lựa chọn luôn!).",
      "3. Khi yêu cầu đã rõ ràng (hoặc giáo viên vừa chọn xong các phương án trắc nghiệm / đính kèm sẵn file đề): ĐẶT `ready_to_execute: true` kèm `create_assignment` đầy đủ:",
      '   - `material_source`: `"ai_generate"` (AI tự biên soạn đề), `"web_search"` (tìm kiếm đề trên mạng rồi biên tập sạch), `"local_file"` (lấy file có sẵn trong Tủ hoặc file vừa đính kèm; điền `file_path`), hoặc `"none"` (chỉ dặn dò chữ).',
      '   - `output_format`: `"pdf"` (mặc định chuẩn A4 dễ in/xem) hoặc `"image"` (ảnh PNG xem ngay trên điện thoại).',
      '   - `prompt_detail`: yêu cầu chi tiết dạng bài, số câu, mức độ, bộ sách để bộ máy soạn/tìm đề tạo chính xác.',
      "4. TUYỆT ĐỐI KHÔNG tự gửi nhận xét chấm bài về điện thoại học sinh; `grade_assignment` chỉ tạo nháp tại máy.",
      "5. Không bịa tên học sinh. Với `due_at`, đổi sang ISO 8601 `+07:00` (hoặc `\"\"`).",
      "",
      "JSON BẮT BUỘC:",
      "{",
      '  "reply": "1-3 câu tự nhiên, ngắn gọn",',
      '  "ready_to_execute": true | false,',
      '  "plan_summary": "tóm tắt 1 dòng (nếu có actions)",',
      '  "clarify_questions": [',
      '    {"id": "source", "question": "Nguồn đề bài?", "options": ["AI tự soạn mới", "Tìm đề trên mạng", "Dùng file trong Tủ"]},',
      '    {"id": "format", "question": "Gửi học sinh dạng nào?", "options": ["File PDF chuẩn A4", "Ảnh PNG xem ngay"]}',
      "  ],",
      '  "actions": [',
      '    {"type": "create_class", "name": "...", "subject": "...", "grade": "...", "schedule_text": "...", "note": "..."},',
      '    {"type": "update_class", "class_name": "...", "schedule_text": "...", "note": "..."},',
      '    {"type": "add_students", "class_name": "...", "students": [{"display_name": "...", "parent_label": "..."}]},',
      '    {"type": "create_assignment", "class_name": "...", "title": "...", "description": "...", "due_at": "", "session_date": "", "material_source": "ai_generate|web_search|local_file|none", "output_format": "pdf|image", "prompt_detail": "...", "file_path": ""},',
      '    {"type": "close_assignment", "class_name": "...", "title": "...", "reopen": false},',
      '    {"type": "sync_pull"},',
      '    {"type": "grade_assignment", "class_name": "...", "title": "...", "student_name": ""},',
      '    {"type": "open_qr", "class_name": "...", "student_name": ""},',
      '    {"type": "open_review", "class_name": "...", "title": "...", "student_name": ""}',
      "  ]",
      "}",
    ].join("\n");

    const role = validFiles.some((f) => /\.(png|jpe?g|webp|bmp|pdf)$/i.test(f)) ? "vision" : "orchestrator";
    const res = await this.bridge.runTaskIsolated({
      prompt,
      files: validFiles,
      role,
      modelOverride,
    });

    if (quotaCharged && this.authManager && (res.hitLimit || res.networkOffline || res.code === -1)) {
      await this.authManager.refundRun(res.networkOffline ? "network_offline" : (res.hitLimit ? "upstream_429" : "cli_spawn_error"));
    }

    if (!res.ok) {
      return { ok: false, error: res.text || "Trợ lý AI đang bận, thầy/cô thử lại sau vài giây nhé." };
    }

    const parsed = parseSetupAssistantJson(res.text);

    if (autoExecute && parsed.readyToExecute && parsed.actions.length > 0) {
      const execReport = await this.executeSetupActions(parsed.actions, { attachedFiles: validFiles });
      return {
        ok: true,
        reply: parsed.reply,
        planSummary: parsed.planSummary,
        clarifyQuestions: [],
        actions: parsed.actions,
        readyToExecute: true,
        executed: true,
        executionReport: execReport,
        model: res.model || "",
        state: execReport.state || this.getState(),
      };
    }

    return {
      ok: true,
      reply: parsed.reply,
      planSummary: parsed.planSummary,
      clarifyQuestions: parsed.clarifyQuestions || [],
      actions: parsed.actions,
      readyToExecute: parsed.readyToExecute,
      executed: false,
      executionReport: null,
      model: res.model || "",
      state: this.getState(),
    };
  }
}

module.exports = { TutorManager, parseAiGradingJson, parseSetupAssistantJson, safeSlug };
