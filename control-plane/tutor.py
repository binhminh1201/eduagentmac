# -*- coding: utf-8 -*-
"""
Teacher Pet Small-Class Tutoring Relay Module (24/7 Control Plane)
Zero extra dependencies: pure Python + Starlette + SQLite WAL.
"""
import base64
import json
import re
import secrets
import shutil
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route

import config
import db

STATIC_DIR = Path(__file__).resolve().parent / "static"
TUTOR_UPLOADS_DIR = config.DATA_DIR / "tutor_uploads"
TUTOR_UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
TUTOR_MATERIALS_DIR = config.DATA_DIR / "tutor_materials"
TUTOR_MATERIALS_DIR.mkdir(parents=True, exist_ok=True)

MAX_IMAGES_PER_SUBMISSION = 6
MAX_IMAGE_BYTES = int(2.5 * 1024 * 1024)       # 2.5 MB per compressed photo
MAX_TOTAL_SUBMISSION_BYTES = 10 * 1024 * 1024  # 10 MB total per submission

MAX_MATERIALS_PER_ASSIGNMENT = 8
MAX_MATERIAL_BYTES = 15 * 1024 * 1024          # 15 MB per PDF/image worksheet

_DATA_URL_RE = re.compile(r"^data:(image/(?:jpeg|jpg|png|webp));base64,(.+)$", re.IGNORECASE | re.DOTALL)
_MATERIAL_DATA_URL_RE = re.compile(r"^data:(application/pdf|image/(?:jpeg|jpg|png|webp));base64,(.+)$", re.IGNORECASE | re.DOTALL)
_SAFE_FILE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")
_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,80}$")

_VALID_LEVELS = {"", "Tốt", "Đạt", "Cần cố gắng"}


def _generate_student_token() -> str:
    return secrets.token_urlsafe(24)


async def _read_json(req: Request) -> Dict[str, Any]:
    try:
        data = await req.json()
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _clean_str(val: Any, max_len: int = 500) -> str:
    if val is None:
        return ""
    return str(val).strip()[:max_len]


def _detect_image_format(raw: bytes) -> Optional[Tuple[str, str]]:
    if len(raw) < 12:
        return None
    if raw[:3] == b"\xff\xd8\xff":
        return ("image/jpeg", ".jpg")
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return ("image/png", ".png")
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return ("image/webp", ".webp")
    return None


def _detect_material_format(raw: bytes) -> Optional[Tuple[str, str, str]]:
    if len(raw) < 12:
        return None
    if raw[:5] == b"%PDF-":
        return ("application/pdf", ".pdf", "pdf")
    img = _detect_image_format(raw)
    if img:
        return (img[0], img[1], "image")
    return None


def _decode_uploaded_material(item: Any, idx: int) -> Tuple[bytes, str, str, str, str]:
    if not isinstance(item, dict):
        raise HTTPException(status_code=422, detail=f"Tài liệu #{idx + 1} không đúng định dạng")
    data_url = str(item.get("data_url") or "").strip()
    m = _MATERIAL_DATA_URL_RE.match(data_url)
    if not m:
        raise HTTPException(status_code=422, detail=f"Tài liệu #{idx + 1} phải là PDF hoặc ảnh (PNG/JPEG/WebP)")
    b64_part = m.group(2).strip()
    if len(b64_part) > int(MAX_MATERIAL_BYTES * 1.45):
        raise HTTPException(status_code=413, detail=f"Tài liệu #{idx + 1} vượt quá 15MB")
    try:
        raw = base64.b64decode(b64_part, validate=True)
    except Exception:
        raise HTTPException(status_code=422, detail=f"Dữ liệu base64 tài liệu #{idx + 1} không hợp lệ")
    if len(raw) < 64:
        raise HTTPException(status_code=422, detail=f"Tài liệu #{idx + 1} rỗng hoặc quá nhỏ")
    if len(raw) > MAX_MATERIAL_BYTES:
        raise HTTPException(status_code=413, detail=f"Tài liệu #{idx + 1} vượt quá 15MB")
    detected = _detect_material_format(raw)
    if not detected:
        raise HTTPException(status_code=422, detail=f"Nội dung tài liệu #{idx + 1} không phải PDF/ảnh hợp lệ")
    mime, ext, kind = detected
    orig_name = _clean_str(item.get("name") or f"de_bai_{idx + 1}{ext}", 96)
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(orig_name).stem).strip("._") or f"de_bai_{idx + 1}"
    filename = f"{safe_stem[:60]}{ext}"
    return raw, mime, ext, kind, filename


def _parse_materials(raw_json: Optional[str]) -> List[Dict[str, Any]]:
    try:
        data = json.loads(raw_json or "[]")
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _purge_assignment_materials(teacher_id: str, assignment_id: str) -> None:
    folder = (TUTOR_MATERIALS_DIR / teacher_id / assignment_id).resolve()
    root = TUTOR_MATERIALS_DIR.resolve()
    if root in folder.parents and folder.exists():
        shutil.rmtree(folder, ignore_errors=True)


def _decode_uploaded_image(item: Any, idx: int) -> Tuple[bytes, str, str, str]:
    if not isinstance(item, dict):
        raise HTTPException(status_code=422, detail=f"Ảnh #{idx + 1} không đúng định dạng")
    data_url = str(item.get("data_url") or "").strip()
    if not data_url:
        raise HTTPException(status_code=422, detail=f"Ảnh #{idx + 1} rỗng")

    m = _DATA_URL_RE.match(data_url)
    if not m:
        raise HTTPException(status_code=422, detail=f"Ảnh #{idx + 1} phải là JPEG, PNG hoặc WebP")

    b64_part = m.group(2).strip()
    # Quick pre-check before allocating decoded bytes
    if len(b64_part) > int(MAX_IMAGE_BYTES * 1.45):
        raise HTTPException(status_code=413, detail=f"Ảnh #{idx + 1} vượt quá giới hạn 2.5MB sau nén")

    try:
        raw = base64.b64decode(b64_part, validate=True)
    except Exception:
        raise HTTPException(status_code=422, detail=f"Dữ liệu base64 ảnh #{idx + 1} không hợp lệ")

    if len(raw) < 128:
        raise HTTPException(status_code=422, detail=f"Ảnh #{idx + 1} quá nhỏ hoặc bị lỗi")
    if len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail=f"Ảnh #{idx + 1} vượt quá 2.5MB")

    detected = _detect_image_format(raw)
    if not detected:
        raise HTTPException(status_code=422, detail=f"Nội dung ảnh #{idx + 1} không phải file ảnh hợp lệ")

    mime, ext = detected
    orig_name = _clean_str(item.get("name") or f"trang_{idx + 1}{ext}", 80)
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(orig_name).stem).strip("._") or f"trang_{idx + 1}"
    filename = f"{safe_stem[:48]}{ext}"
    return raw, mime, ext, filename


def _serialize_submission_for_teacher(row) -> Dict[str, Any]:
    try:
        files = json.loads(row["files_json"] or "[]")
    except Exception:
        files = []
    return {
        "id": row["id"],
        "assignment_id": row["assignment_id"],
        "class_id": row["class_id"],
        "student_id": row["student_id"],
        "student_name": row["student_name"] if "student_name" in row.keys() else "",
        "assignment_title": row["assignment_title"] if "assignment_title" in row.keys() else "",
        "class_name": row["class_name"] if "class_name" in row.keys() else "",
        "student_note": row["student_note"] or "",
        "files": files,
        "queue_status": row["queue_status"],
        "submitted_at": row["submitted_at"],
        "pulled_at": row["pulled_at"],
        "feedback_status": row["feedback_status"],
        "feedback_text": row["feedback_text"] or "",
        "feedback_level": row["feedback_level"] or "",
        "feedback_published_at": row["feedback_published_at"],
        "feedback_seen_at": row["feedback_seen_at"],
    }


def _require_teacher(req: Request, require_bearer: Callable[[Request], Dict[str, Any]]) -> str:
    token = require_bearer(req)
    account_id = token["sub"]
    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if not acc:
            raise HTTPException(status_code=403, detail="Tài khoản không tồn tại")
        ok, msg = db.check_account_active(conn, acc)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)
        policy = db.effective_policy(conn, acc)
        dev_ok, dev_msg = db.bind_or_verify_device(conn, acc["id"], token["hwid"], policy["max_devices"])
        if not dev_ok:
            raise HTTPException(status_code=403, detail=dev_msg)
    return account_id


def _lookup_student_by_token(conn, raw_token: str):
    tok = (raw_token or "").strip()
    if not _SAFE_TOKEN_RE.match(tok):
        raise HTTPException(status_code=404, detail="Liên kết học sinh không hợp lệ")
    row = conn.execute(
        """
        SELECT s.*, c.name AS class_name, c.subject AS class_subject, c.grade AS class_grade,
               c.schedule_text AS class_schedule, c.note AS class_note, c.archived AS class_archived,
               a.display_name AS teacher_name
        FROM tutor_students s
        JOIN tutor_classes c ON c.id = s.class_id
        JOIN accounts a ON a.id = s.teacher_account_id
        WHERE s.access_token = ?
        """,
        (tok,),
    ).fetchone()
    if not row or not row["active"] or row["class_archived"]:
        raise HTTPException(status_code=404, detail="Liên kết này không còn hiệu lực. Hãy nhắn thầy/cô cấp lại mã QR mới.")
    return row


def _purge_submission_blobs(teacher_id: str, submission_id: str) -> None:
    folder = (TUTOR_UPLOADS_DIR / teacher_id / submission_id).resolve()
    root = TUTOR_UPLOADS_DIR.resolve()
    if root in folder.parents and folder.exists():
        shutil.rmtree(folder, ignore_errors=True)


def build_tutor_routes(require_bearer: Callable[[Request], Dict[str, Any]]) -> List[Route]:
    # ===================== Mobile Web Student Portal =====================

    async def student_portal_page(req: Request):
        token = (req.path_params.get("token") or "").strip()
        if not _SAFE_TOKEN_RE.match(token):
            raise HTTPException(status_code=404, detail="Liên kết không hợp lệ")
        html_path = STATIC_DIR / "student.html"
        if not html_path.exists():
            raise HTTPException(status_code=500, detail="Chưa có giao diện học sinh")
        return FileResponse(str(html_path), media_type="text/html; charset=utf-8")

    async def student_portal_data(req: Request):
        token = req.path_params.get("token", "")
        with db.get_conn() as conn:
            stu = _lookup_student_by_token(conn, token)
            assignments_rows = conn.execute(
                """
                SELECT * FROM tutor_assignments
                WHERE class_id = ?
                ORDER BY
                    CASE WHEN status = 'open' THEN 0 ELSE 1 END,
                    CASE WHEN due_at = '' THEN 1 ELSE 0 END,
                    due_at ASC,
                    created_at DESC
                LIMIT 60
                """,
                (stu["class_id"],),
            ).fetchall()

            subs_rows = conn.execute(
                """
                SELECT sub.*, asn.title AS assignment_title, asn.due_at AS assignment_due_at
                FROM tutor_submissions sub
                JOIN tutor_assignments asn ON asn.id = sub.assignment_id
                WHERE sub.student_id = ?
                ORDER BY sub.submitted_at DESC
                LIMIT 100
                """,
                (stu["id"],),
            ).fetchall()

            latest_sub_by_assignment: Dict[str, Dict[str, Any]] = {}
            approved_feedbacks: List[Dict[str, Any]] = []
            unseen_feedback_ids: List[str] = []

            for r in subs_rows:
                try:
                    files = json.loads(r["files_json"] or "[]")
                except Exception:
                    files = []
                aid = r["assignment_id"]
                if aid not in latest_sub_by_assignment:
                    latest_sub_by_assignment[aid] = {
                        "id": r["id"],
                        "submitted_at": r["submitted_at"],
                        "photo_count": len(files),
                        "student_note": r["student_note"] or "",
                        "queue_status": r["queue_status"],
                        "feedback_status": r["feedback_status"],
                    }
                # STRICT INVARIANT: ONLY ever expose feedback explicitly approved by teacher
                if r["feedback_status"] == "approved" and (r["feedback_text"] or "").strip():
                    approved_feedbacks.append(
                        {
                            "submission_id": r["id"],
                            "assignment_id": aid,
                            "assignment_title": r["assignment_title"],
                            "submitted_at": r["submitted_at"],
                            "feedback_level": r["feedback_level"] or "",
                            "feedback_text": r["feedback_text"],
                            "feedback_published_at": r["feedback_published_at"],
                            "is_new": not bool(r["feedback_seen_at"]),
                        }
                    )
                    if not r["feedback_seen_at"]:
                        unseen_feedback_ids.append(r["id"])

            if unseen_feedback_ids:
                now = db.utc_now_iso()
                conn.executemany(
                    "UPDATE tutor_submissions SET feedback_seen_at = ? WHERE id = ? AND feedback_seen_at IS NULL",
                    [(now, sid) for sid in unseen_feedback_ids],
                )

            assignments = []
            for a in assignments_rows:
                sub = latest_sub_by_assignment.get(a["id"])
                mats = _parse_materials(a["materials_json"] if "materials_json" in a.keys() else "[]")
                public_mats = [
                    {
                        "file_id": m.get("file_id"),
                        "filename": m.get("filename"),
                        "mime": m.get("mime"),
                        "kind": m.get("kind") or ("pdf" if m.get("mime") == "application/pdf" else "image"),
                        "size_bytes": m.get("size_bytes", 0),
                        "url": f"/v1/s/{token}/assignments/{a['id']}/materials/{m.get('file_id')}",
                    }
                    for m in mats
                    if m.get("file_id")
                ]
                assignments.append(
                    {
                        "id": a["id"],
                        "title": a["title"],
                        "description": a["description"] or "",
                        "due_at": a["due_at"] or "",
                        "session_date": a["session_date"] or "",
                        "status": a["status"],
                        "created_at": a["created_at"],
                        "materials": public_mats,
                        "latest_submission": sub,
                    }
                )

            notes_rows = conn.execute(
                """
                SELECT id, content, created_at
                FROM tutor_student_notes
                WHERE student_id = ?
                ORDER BY created_at DESC
                LIMIT 30
                """,
                (stu["id"],),
            ).fetchall()
            student_notes = [dict(r) for r in notes_rows]

            return JSONResponse(
                {
                    "ok": True,
                    "server_time_utc": db.utc_now_iso(),
                    "student": {
                        "id": stu["id"],
                        "display_name": stu["display_name"],
                        "parent_label": stu["parent_label"] or "",
                    },
                    "classroom": {
                        "id": stu["class_id"],
                        "name": stu["class_name"],
                        "subject": stu["class_subject"] or "",
                        "grade": stu["class_grade"] or "",
                        "schedule_text": stu["class_schedule"] or "",
                        "note": stu["class_note"] or "",
                        "teacher_name": stu["teacher_name"] or "Giáo viên",
                    },
                    "assignments": assignments,
                    "feedbacks": approved_feedbacks,
                    "student_notes": student_notes,
                }
            )

    async def student_create_note(req: Request):
        token = req.path_params.get("token", "")
        body = await _read_json(req)
        content = _clean_str(body.get("content"), 800)
        if not content:
            raise HTTPException(status_code=422, detail="Nhập nội dung góp ý trước khi gửi")

        with db.get_conn() as conn:
            stu = _lookup_student_by_token(conn, token)
            nid = str(uuid.uuid4())
            now = db.utc_now_iso()
            conn.execute(
                """
                INSERT INTO tutor_student_notes (id, class_id, student_id, teacher_account_id, content, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (nid, stu["class_id"], stu["id"], stu["teacher_account_id"], content, now),
            )
            return JSONResponse({"ok": True, "note": {"id": nid, "content": content, "created_at": now}})

    async def student_submit_homework(req: Request):
        token = req.path_params.get("token", "")
        body = await _read_json(req)
        assignment_id = _clean_str(body.get("assignment_id"), 80)
        student_note = _clean_str(body.get("note"), 500)
        images = body.get("images")

        if not assignment_id:
            raise HTTPException(status_code=422, detail="Vui lòng chọn bài cần nộp")
        if not isinstance(images, list) or len(images) == 0:
            raise HTTPException(status_code=422, detail="Vui lòng chụp hoặc chọn ít nhất 1 ảnh bài làm")
        if len(images) > MAX_IMAGES_PER_SUBMISSION:
            raise HTTPException(status_code=422, detail=f"Tối đa {MAX_IMAGES_PER_SUBMISSION} ảnh mỗi lần nộp")

        decoded_files: List[Tuple[bytes, str, str, str]] = []
        total_bytes = 0
        for idx, item in enumerate(images):
            raw, mime, ext, filename = _decode_uploaded_image(item, idx)
            total_bytes += len(raw)
            if total_bytes > MAX_TOTAL_SUBMISSION_BYTES:
                raise HTTPException(status_code=413, detail="Tổng dung lượng ảnh vượt quá 10MB")
            decoded_files.append((raw, mime, ext, filename))

        with db.get_conn() as conn:
            stu = _lookup_student_by_token(conn, token)
            asn = conn.execute(
                "SELECT * FROM tutor_assignments WHERE id = ? AND class_id = ?",
                (assignment_id, stu["class_id"]),
            ).fetchone()
            if not asn:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài tập thuộc lớp của em")

            sub_id = str(uuid.uuid4())
            teacher_id = stu["teacher_account_id"]
            sub_dir = TUTOR_UPLOADS_DIR / teacher_id / sub_id
            sub_dir.mkdir(parents=True, exist_ok=True)

            files_meta: List[Dict[str, Any]] = []
            try:
                for idx, (raw, mime, ext, filename) in enumerate(decoded_files):
                    file_id = f"p{idx + 1}_{secrets.token_hex(6)}"
                    stored_name = f"{file_id}{ext}"
                    (sub_dir / stored_name).write_bytes(raw)
                    files_meta.append(
                        {
                            "file_id": file_id,
                            "filename": filename,
                            "stored_name": stored_name,
                            "mime": mime,
                            "size_bytes": len(raw),
                        }
                    )
            except Exception as exc:
                _purge_submission_blobs(teacher_id, sub_id)
                raise HTTPException(status_code=500, detail=f"Không lưu được ảnh bài nộp: {exc}")

            now = db.utc_now_iso()
            conn.execute(
                """
                INSERT INTO tutor_submissions
                    (id, assignment_id, class_id, student_id, teacher_account_id,
                     student_note, files_json, queue_status, submitted_at, feedback_status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_pull', ?, 'none')
                """,
                (
                    sub_id,
                    asn["id"],
                    stu["class_id"],
                    stu["id"],
                    teacher_id,
                    student_note,
                    json.dumps(files_meta, ensure_ascii=False),
                    now,
                ),
            )
            db.log_audit(conn, teacher_id, "tutor_submission_received", f"student={stu['display_name'][:32]} files={len(files_meta)}")

            return JSONResponse(
                {
                    "ok": True,
                    "submission_id": sub_id,
                    "submitted_at": now,
                    "photo_count": len(files_meta),
                    "total_bytes": total_bytes,
                }
            )

    async def student_download_material(req: Request):
        token = req.path_params.get("token", "")
        assignment_id = req.path_params["assignment_id"]
        file_id = req.path_params["file_id"]
        if not _SAFE_FILE_ID_RE.match(file_id):
            raise HTTPException(status_code=400, detail="Mã tài liệu không hợp lệ")

        with db.get_conn() as conn:
            stu = _lookup_student_by_token(conn, token)
            asn = conn.execute(
                "SELECT * FROM tutor_assignments WHERE id = ? AND class_id = ?",
                (assignment_id, stu["class_id"]),
            ).fetchone()
            if not asn:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài giao")
            mats = _parse_materials(asn["materials_json"] if "materials_json" in asn.keys() else "[]")
            match = next((m for m in mats if m.get("file_id") == file_id), None)
            if not match:
                raise HTTPException(status_code=404, detail="Không tìm thấy tài liệu đính kèm")
            teacher_id = stu["teacher_account_id"]

        stored_name = Path(str(match.get("stored_name") or "")).name
        target = (TUTOR_MATERIALS_DIR / teacher_id / assignment_id / stored_name).resolve()
        expected_dir = (TUTOR_MATERIALS_DIR / teacher_id / assignment_id).resolve()
        if target.parent != expected_dir or not target.exists():
            raise HTTPException(status_code=404, detail="File tài liệu không tồn tại trên máy chủ")

        disp = "inline" if req.query_params.get("dl") != "1" else "attachment"
        fname = match.get("filename") or stored_name
        return FileResponse(
            str(target),
            media_type=match.get("mime") or "application/octet-stream",
            headers={"Content-Disposition": f'{disp}; filename="{fname}"'},
        )

    # ===================== Teacher PC Management & Relay Queue API =====================

    async def teacher_bootstrap(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        with db.get_conn() as conn:
            classes = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM tutor_classes WHERE teacher_account_id = ? AND archived = 0 ORDER BY created_at DESC",
                    (teacher_id,),
                ).fetchall()
            ]
            students = []
            for r in conn.execute(
                "SELECT * FROM tutor_students WHERE teacher_account_id = ? ORDER BY active DESC, created_at ASC",
                (teacher_id,),
            ).fetchall():
                d = dict(r)
                d["portal_path"] = f"/s/{d['access_token']}"
                students.append(d)

            assignments = []
            for r in conn.execute(
                "SELECT * FROM tutor_assignments WHERE teacher_account_id = ? ORDER BY created_at DESC LIMIT 200",
                (teacher_id,),
            ).fetchall():
                d = dict(r)
                d["materials"] = _parse_materials(d.get("materials_json"))
                assignments.append(d)

            sub_rows = conn.execute(
                """
                SELECT sub.*, s.display_name AS student_name,
                       a.title AS assignment_title, c.name AS class_name
                FROM tutor_submissions sub
                JOIN tutor_students s ON s.id = sub.student_id
                JOIN tutor_assignments a ON a.id = sub.assignment_id
                JOIN tutor_classes c ON c.id = sub.class_id
                WHERE sub.teacher_account_id = ?
                ORDER BY sub.submitted_at DESC
                LIMIT 300
                """,
                (teacher_id,),
            ).fetchall()

            submissions = [_serialize_submission_for_teacher(r) for r in sub_rows]
            pending_count = sum(1 for s in submissions if s["queue_status"] == "pending_pull")

            note_rows = conn.execute(
                """
                SELECT n.*, s.display_name AS student_name, c.name AS class_name
                FROM tutor_student_notes n
                JOIN tutor_students s ON s.id = n.student_id
                JOIN tutor_classes c ON c.id = n.class_id
                WHERE n.teacher_account_id = ?
                ORDER BY n.created_at DESC
                LIMIT 100
                """,
                (teacher_id,),
            ).fetchall()
            student_notes = [dict(r) for r in note_rows]

            return JSONResponse(
                {
                    "ok": True,
                    "server_time_utc": db.utc_now_iso(),
                    "classes": classes,
                    "students": students,
                    "assignments": assignments,
                    "submissions": submissions,
                    "student_notes": student_notes,
                    "pending_pull_count": pending_count,
                }
            )

    async def teacher_create_class(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        body = await _read_json(req)
        name = _clean_str(body.get("name"), 120)
        if len(name) < 1:
            raise HTTPException(status_code=422, detail="Vui lòng nhập tên lớp học")
        subject = _clean_str(body.get("subject"), 80)
        grade = _clean_str(body.get("grade"), 40)
        schedule_text = _clean_str(body.get("schedule_text"), 240)
        note = _clean_str(body.get("note"), 400)

        cid = str(uuid.uuid4())
        now = db.utc_now_iso()
        with db.get_conn() as conn:
            conn.execute(
                """
                INSERT INTO tutor_classes
                    (id, teacher_account_id, name, subject, grade, schedule_text, note, archived, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                """,
                (cid, teacher_id, name, subject, grade, schedule_text, note, now, now),
            )
            row = conn.execute("SELECT * FROM tutor_classes WHERE id = ?", (cid,)).fetchone()
            return JSONResponse({"ok": True, "classroom": dict(row)})

    async def teacher_patch_class(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        class_id = req.path_params["class_id"]
        body = await _read_json(req)
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_classes WHERE id = ? AND teacher_account_id = ?",
                (class_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy lớp học")
            name = _clean_str(body.get("name"), 120) if "name" in body else row["name"]
            if not name:
                raise HTTPException(status_code=422, detail="Tên lớp không được để trống")
            subject = _clean_str(body.get("subject"), 80) if "subject" in body else row["subject"]
            grade = _clean_str(body.get("grade"), 40) if "grade" in body else row["grade"]
            schedule_text = _clean_str(body.get("schedule_text"), 240) if "schedule_text" in body else row["schedule_text"]
            note = _clean_str(body.get("note"), 400) if "note" in body else row["note"]
            archived = int(bool(body["archived"])) if "archived" in body else row["archived"]
            now = db.utc_now_iso()
            conn.execute(
                """
                UPDATE tutor_classes
                SET name = ?, subject = ?, grade = ?, schedule_text = ?, note = ?, archived = ?, updated_at = ?
                WHERE id = ?
                """,
                (name, subject, grade, schedule_text, note, archived, now, class_id),
            )
            updated = conn.execute("SELECT * FROM tutor_classes WHERE id = ?", (class_id,)).fetchone()
            return JSONResponse({"ok": True, "classroom": dict(updated)})

    async def teacher_delete_class(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        class_id = req.path_params["class_id"]
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT id FROM tutor_classes WHERE id = ? AND teacher_account_id = ?",
                (class_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy lớp học")
            sub_ids = [
                r["id"]
                for r in conn.execute("SELECT id FROM tutor_submissions WHERE class_id = ?", (class_id,)).fetchall()
            ]
            conn.execute("DELETE FROM tutor_classes WHERE id = ?", (class_id,))
        for sid in sub_ids:
            _purge_submission_blobs(teacher_id, sid)
        return JSONResponse({"ok": True})

    async def teacher_add_students(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        class_id = req.path_params["class_id"]
        body = await _read_json(req)

        raw_list = body.get("students")
        if isinstance(raw_list, list):
            items = raw_list
        else:
            items = [{"display_name": body.get("display_name"), "parent_label": body.get("parent_label", "")}]

        if not items or len(items) > 100:
            raise HTTPException(status_code=422, detail="Danh sách học sinh không hợp lệ (1..100)")

        created: List[Dict[str, Any]] = []
        now = db.utc_now_iso()
        with db.get_conn() as conn:
            cls = conn.execute(
                "SELECT id FROM tutor_classes WHERE id = ? AND teacher_account_id = ?",
                (class_id, teacher_id),
            ).fetchone()
            if not cls:
                raise HTTPException(status_code=404, detail="Không tìm thấy lớp học")

            for entry in items:
                if isinstance(entry, str):
                    display_name = _clean_str(entry, 100)
                    parent_label = ""
                elif isinstance(entry, dict):
                    display_name = _clean_str(entry.get("display_name"), 100)
                    parent_label = _clean_str(entry.get("parent_label"), 100)
                else:
                    continue
                if not display_name:
                    continue
                sid = str(uuid.uuid4())
                tok = _generate_student_token()
                conn.execute(
                    """
                    INSERT INTO tutor_students
                        (id, class_id, teacher_account_id, display_name, parent_label,
                         access_token, token_rotated_at, active, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                    """,
                    (sid, class_id, teacher_id, display_name, parent_label, tok, now, now, now),
                )
                row = dict(conn.execute("SELECT * FROM tutor_students WHERE id = ?", (sid,)).fetchone())
                row["portal_path"] = f"/s/{row['access_token']}"
                created.append(row)

        if not created:
            raise HTTPException(status_code=422, detail="Vui lòng nhập ít nhất 1 tên học sinh")
        return JSONResponse({"ok": True, "students": created, "student": created[0]})

    async def teacher_patch_student(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        student_id = req.path_params["student_id"]
        body = await _read_json(req)
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_students WHERE id = ? AND teacher_account_id = ?",
                (student_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy học sinh")
            display_name = _clean_str(body.get("display_name"), 100) if "display_name" in body else row["display_name"]
            if not display_name:
                raise HTTPException(status_code=422, detail="Tên học sinh không được trống")
            parent_label = _clean_str(body.get("parent_label"), 100) if "parent_label" in body else row["parent_label"]
            active = int(bool(body["active"])) if "active" in body else row["active"]
            now = db.utc_now_iso()
            conn.execute(
                "UPDATE tutor_students SET display_name = ?, parent_label = ?, active = ?, updated_at = ? WHERE id = ?",
                (display_name, parent_label, active, now, student_id),
            )
            updated = dict(conn.execute("SELECT * FROM tutor_students WHERE id = ?", (student_id,)).fetchone())
            updated["portal_path"] = f"/s/{updated['access_token']}"
            return JSONResponse({"ok": True, "student": updated})

    async def teacher_rotate_student_token(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        student_id = req.path_params["student_id"]
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_students WHERE id = ? AND teacher_account_id = ?",
                (student_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy học sinh")
            new_tok = _generate_student_token()
            now = db.utc_now_iso()
            conn.execute(
                "UPDATE tutor_students SET access_token = ?, token_rotated_at = ?, updated_at = ? WHERE id = ?",
                (new_tok, now, now, student_id),
            )
            updated = dict(conn.execute("SELECT * FROM tutor_students WHERE id = ?", (student_id,)).fetchone())
            updated["portal_path"] = f"/s/{updated['access_token']}"
            return JSONResponse({"ok": True, "student": updated})

    async def teacher_delete_student(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        student_id = req.path_params["student_id"]
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT id FROM tutor_students WHERE id = ? AND teacher_account_id = ?",
                (student_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy học sinh")
            sub_ids = [
                r["id"]
                for r in conn.execute("SELECT id FROM tutor_submissions WHERE student_id = ?", (student_id,)).fetchall()
            ]
            conn.execute("DELETE FROM tutor_students WHERE id = ?", (student_id,))
        for sid in sub_ids:
            _purge_submission_blobs(teacher_id, sid)
        return JSONResponse({"ok": True})

    async def teacher_create_assignment(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        class_id = req.path_params["class_id"]
        body = await _read_json(req)
        title = _clean_str(body.get("title"), 180)
        if not title:
            raise HTTPException(status_code=422, detail="Vui lòng nhập tiêu đề bài giao")
        description = _clean_str(body.get("description"), 1200)
        due_at = _clean_str(body.get("due_at"), 64)
        session_date = _clean_str(body.get("session_date"), 64)

        aid = str(uuid.uuid4())
        now = db.utc_now_iso()
        with db.get_conn() as conn:
            cls = conn.execute(
                "SELECT id FROM tutor_classes WHERE id = ? AND teacher_account_id = ?",
                (class_id, teacher_id),
            ).fetchone()
            if not cls:
                raise HTTPException(status_code=404, detail="Không tìm thấy lớp học")
            conn.execute(
                """
                INSERT INTO tutor_assignments
                    (id, class_id, teacher_account_id, title, description, due_at, session_date, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
                """,
                (aid, class_id, teacher_id, title, description, due_at, session_date, now, now),
            )
            row = dict(conn.execute("SELECT * FROM tutor_assignments WHERE id = ?", (aid,)).fetchone())
            row["materials"] = _parse_materials(row.get("materials_json"))
            return JSONResponse({"ok": True, "assignment": row})

    async def teacher_upload_assignment_materials(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        assignment_id = req.path_params["assignment_id"]
        body = await _read_json(req)
        raw_files = body.get("files")
        if not isinstance(raw_files, list) or not raw_files:
            raise HTTPException(status_code=422, detail="Thiếu danh sách file tài liệu (PDF hoặc ảnh)")

        with db.get_conn() as conn:
            asn = conn.execute(
                "SELECT * FROM tutor_assignments WHERE id = ? AND teacher_account_id = ?",
                (assignment_id, teacher_id),
            ).fetchone()
            if not asn:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài giao")
            existing = _parse_materials(asn["materials_json"] if "materials_json" in asn.keys() else "[]")
            if len(existing) + len(raw_files) > MAX_MATERIALS_PER_ASSIGNMENT:
                raise HTTPException(status_code=422, detail=f"Tối đa {MAX_MATERIALS_PER_ASSIGNMENT} tài liệu cho mỗi bài giao")

            decoded = [_decode_uploaded_material(item, idx) for idx, item in enumerate(raw_files)]
            mat_dir = TUTOR_MATERIALS_DIR / teacher_id / assignment_id
            mat_dir.mkdir(parents=True, exist_ok=True)

            added: List[Dict[str, Any]] = []
            for idx, (raw, mime, ext, kind, filename) in enumerate(decoded):
                file_id = f"m{idx + 1}_{secrets.token_hex(6)}"
                stored_name = f"{file_id}{ext}"
                (mat_dir / stored_name).write_bytes(raw)
                added.append(
                    {
                        "file_id": file_id,
                        "filename": filename,
                        "stored_name": stored_name,
                        "mime": mime,
                        "kind": kind,
                        "size_bytes": len(raw),
                    }
                )

            merged = existing + added
            now = db.utc_now_iso()
            conn.execute(
                "UPDATE tutor_assignments SET materials_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(merged, ensure_ascii=False), now, assignment_id),
            )
            updated = dict(conn.execute("SELECT * FROM tutor_assignments WHERE id = ?", (assignment_id,)).fetchone())
            updated["materials"] = merged
            return JSONResponse({"ok": True, "added": added, "assignment": updated})

    async def teacher_delete_assignment_material(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        assignment_id = req.path_params["assignment_id"]
        file_id = req.path_params["file_id"]
        with db.get_conn() as conn:
            asn = conn.execute(
                "SELECT * FROM tutor_assignments WHERE id = ? AND teacher_account_id = ?",
                (assignment_id, teacher_id),
            ).fetchone()
            if not asn:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài giao")
            existing = _parse_materials(asn["materials_json"] if "materials_json" in asn.keys() else "[]")
            match = next((m for m in existing if m.get("file_id") == file_id), None)
            remaining = [m for m in existing if m.get("file_id") != file_id]
            conn.execute(
                "UPDATE tutor_assignments SET materials_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(remaining, ensure_ascii=False), db.utc_now_iso(), assignment_id),
            )
        if match:
            stored_name = Path(str(match.get("stored_name") or "")).name
            target = (TUTOR_MATERIALS_DIR / teacher_id / assignment_id / stored_name).resolve()
            if target.exists():
                try:
                    target.unlink()
                except Exception:
                    pass
        return JSONResponse({"ok": True, "materials": remaining})

    async def teacher_patch_assignment(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        assignment_id = req.path_params["assignment_id"]
        body = await _read_json(req)
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_assignments WHERE id = ? AND teacher_account_id = ?",
                (assignment_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài giao")
            title = _clean_str(body.get("title"), 180) if "title" in body else row["title"]
            if not title:
                raise HTTPException(status_code=422, detail="Tiêu đề bài giao không được trống")
            description = _clean_str(body.get("description"), 1200) if "description" in body else row["description"]
            due_at = _clean_str(body.get("due_at"), 64) if "due_at" in body else row["due_at"]
            session_date = _clean_str(body.get("session_date"), 64) if "session_date" in body else row["session_date"]
            status = _clean_str(body.get("status"), 20) if "status" in body else row["status"]
            if status not in ("open", "closed"):
                raise HTTPException(status_code=422, detail="Trạng thái bài giao phải là 'open' hoặc 'closed'")
            now = db.utc_now_iso()
            conn.execute(
                """
                UPDATE tutor_assignments
                SET title = ?, description = ?, due_at = ?, session_date = ?, status = ?, updated_at = ?
                WHERE id = ?
                """,
                (title, description, due_at, session_date, status, now, assignment_id),
            )
            updated = dict(conn.execute("SELECT * FROM tutor_assignments WHERE id = ?", (assignment_id,)).fetchone())
            return JSONResponse({"ok": True, "assignment": updated})

    async def teacher_delete_assignment(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        assignment_id = req.path_params["assignment_id"]
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT id FROM tutor_assignments WHERE id = ? AND teacher_account_id = ?",
                (assignment_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài giao")
            sub_ids = [
                r["id"]
                for r in conn.execute("SELECT id FROM tutor_submissions WHERE assignment_id = ?", (assignment_id,)).fetchall()
            ]
            conn.execute("DELETE FROM tutor_assignments WHERE id = ?", (assignment_id,))
        for sid in sub_ids:
            _purge_submission_blobs(teacher_id, sid)
        _purge_assignment_materials(teacher_id, assignment_id)
        return JSONResponse({"ok": True})

    async def teacher_list_queue(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        include_pulled = req.query_params.get("all", "0") == "1"
        with db.get_conn() as conn:
            sql = """
                SELECT sub.*, s.display_name AS student_name,
                       a.title AS assignment_title, c.name AS class_name
                FROM tutor_submissions sub
                JOIN tutor_students s ON s.id = sub.student_id
                JOIN tutor_assignments a ON a.id = sub.assignment_id
                JOIN tutor_classes c ON c.id = sub.class_id
                WHERE sub.teacher_account_id = ?
            """
            params: List[Any] = [teacher_id]
            if not include_pulled:
                sql += " AND sub.queue_status = 'pending_pull'"
            sql += " ORDER BY sub.submitted_at ASC LIMIT 100"
            rows = conn.execute(sql, params).fetchall()
            items = [_serialize_submission_for_teacher(r) for r in rows]
            return JSONResponse({"ok": True, "items": items, "count": len(items)})

    async def teacher_download_submission_file(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        submission_id = req.path_params["submission_id"]
        file_id = req.path_params["file_id"]
        if not _SAFE_FILE_ID_RE.match(file_id):
            raise HTTPException(status_code=400, detail="Mã file không hợp lệ")

        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_submissions WHERE id = ? AND teacher_account_id = ?",
                (submission_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài nộp")
            try:
                files = json.loads(row["files_json"] or "[]")
            except Exception:
                files = []
            match = next((f for f in files if f.get("file_id") == file_id), None)
            if not match:
                raise HTTPException(status_code=404, detail="Không tìm thấy ảnh trong bài nộp")

        stored_name = Path(str(match.get("stored_name") or "")).name
        target = (TUTOR_UPLOADS_DIR / teacher_id / submission_id / stored_name).resolve()
        expected_dir = (TUTOR_UPLOADS_DIR / teacher_id / submission_id).resolve()
        if target.parent != expected_dir or not target.exists():
            raise HTTPException(status_code=404, detail="Ảnh đã được dọn khỏi hàng đợi sau khi kéo về máy PC")
        return FileResponse(
            str(target),
            media_type=match.get("mime") or "image/jpeg",
            filename=match.get("filename") or stored_name,
        )

    async def teacher_ack_pull(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        submission_id = req.path_params["submission_id"]
        body = await _read_json(req)
        purge_blob = bool(body.get("purge_blob", True))

        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_submissions WHERE id = ? AND teacher_account_id = ?",
                (submission_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài nộp")
            now = db.utc_now_iso()
            next_status = "pulled"
            conn.execute(
                "UPDATE tutor_submissions SET queue_status = ?, pulled_at = COALESCE(pulled_at, ?) WHERE id = ?",
                (next_status, now, submission_id),
            )
        if purge_blob:
            _purge_submission_blobs(teacher_id, submission_id)
        return JSONResponse({"ok": True, "submission_id": submission_id, "queue_status": next_status, "purged": purge_blob})

    async def teacher_publish_feedback(req: Request):
        """
        STRICT APPROVAL GATE:
        Only teacher-approved feedback (explicit approved=True) is accepted and made visible on student portal.
        """
        teacher_id = _require_teacher(req, require_bearer)
        submission_id = req.path_params["submission_id"]
        body = await _read_json(req)

        if body.get("approved") is not True:
            raise HTTPException(
                status_code=400,
                detail="Chỉ được gửi nhận xét về điện thoại học sinh khi giáo viên đã xác nhận duyệt (approved=true)",
            )

        feedback_text = _clean_str(body.get("feedback_text"), 3000)
        if not feedback_text:
            raise HTTPException(status_code=422, detail="Vui lòng nhập nội dung lời phê trước khi duyệt gửi")

        feedback_level = _clean_str(body.get("feedback_level"), 40)
        if feedback_level not in _VALID_LEVELS:
            feedback_level = ""

        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT * FROM tutor_submissions WHERE id = ? AND teacher_account_id = ?",
                (submission_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài nộp")

            now = db.utc_now_iso()
            conn.execute(
                """
                UPDATE tutor_submissions
                SET feedback_status = 'approved',
                    feedback_text = ?,
                    feedback_level = ?,
                    feedback_published_at = ?,
                    feedback_seen_at = NULL
                WHERE id = ?
                """,
                (feedback_text, feedback_level, now, submission_id),
            )
            db.log_audit(conn, teacher_id, "tutor_feedback_approved", f"submission={submission_id[:8]} level={feedback_level}")
            return JSONResponse(
                {
                    "ok": True,
                    "submission_id": submission_id,
                    "feedback_status": "approved",
                    "feedback_published_at": now,
                }
            )

    async def teacher_retract_feedback(req: Request):
        teacher_id = _require_teacher(req, require_bearer)
        submission_id = req.path_params["submission_id"]
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT id FROM tutor_submissions WHERE id = ? AND teacher_account_id = ?",
                (submission_id, teacher_id),
            ).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="Không tìm thấy bài nộp")
            conn.execute(
                """
                UPDATE tutor_submissions
                SET feedback_status = 'none',
                    feedback_text = '',
                    feedback_level = '',
                    feedback_published_at = NULL,
                    feedback_seen_at = NULL
                WHERE id = ?
                """,
                (submission_id,),
            )
            return JSONResponse({"ok": True, "submission_id": submission_id, "feedback_status": "none"})

    return [
        # Student Mobile Web (no password, unique token)
        Route("/s/{token}", student_portal_page, methods=["GET"]),
        Route("/v1/s/{token}/portal", student_portal_data, methods=["GET"]),
        Route("/v1/s/{token}/submissions", student_submit_homework, methods=["POST"]),
        Route("/v1/s/{token}/notes", student_create_note, methods=["POST"]),
        Route("/v1/s/{token}/assignments/{assignment_id}/materials/{file_id}", student_download_material, methods=["GET"]),
        # Teacher PC Relay & Management API
        Route("/v1/tutor/bootstrap", teacher_bootstrap, methods=["GET"]),
        Route("/v1/tutor/classes", teacher_create_class, methods=["POST"]),
        Route("/v1/tutor/classes/{class_id}", teacher_patch_class, methods=["PATCH"]),
        Route("/v1/tutor/classes/{class_id}", teacher_delete_class, methods=["DELETE"]),
        Route("/v1/tutor/classes/{class_id}/students", teacher_add_students, methods=["POST"]),
        Route("/v1/tutor/students/{student_id}", teacher_patch_student, methods=["PATCH"]),
        Route("/v1/tutor/students/{student_id}/rotate-token", teacher_rotate_student_token, methods=["POST"]),
        Route("/v1/tutor/students/{student_id}", teacher_delete_student, methods=["DELETE"]),
        Route("/v1/tutor/classes/{class_id}/assignments", teacher_create_assignment, methods=["POST"]),
        Route("/v1/tutor/assignments/{assignment_id}/materials", teacher_upload_assignment_materials, methods=["POST"]),
        Route("/v1/tutor/assignments/{assignment_id}/materials/{file_id}", teacher_delete_assignment_material, methods=["DELETE"]),
        Route("/v1/tutor/assignments/{assignment_id}", teacher_patch_assignment, methods=["PATCH"]),
        Route("/v1/tutor/assignments/{assignment_id}", teacher_delete_assignment, methods=["DELETE"]),
        Route("/v1/tutor/queue", teacher_list_queue, methods=["GET"]),
        Route("/v1/tutor/submissions/{submission_id}/files/{file_id}", teacher_download_submission_file, methods=["GET"]),
        Route("/v1/tutor/submissions/{submission_id}/ack-pull", teacher_ack_pull, methods=["POST"]),
        Route("/v1/tutor/submissions/{submission_id}/feedback", teacher_publish_feedback, methods=["POST"]),
        Route("/v1/tutor/submissions/{submission_id}/feedback", teacher_retract_feedback, methods=["DELETE"]),
    ]
