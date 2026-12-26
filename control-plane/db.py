# -*- coding: utf-8 -*-
import hashlib
import hmac
import json
import secrets
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from config import DB_PATH

VN_TZ = timezone(timedelta(hours=7))

DEFAULT_TIERS: List[Dict[str, Any]] = [
    {
        "tier": "trial",
        "max_devices": 1,
        "daily_req_limit": 25,
        "daily_token_limit": 200000,
        "rpm_limit": 6,
        "allowed_models": [
            "opencode/muse-ember-1.1-free#medium",
            "opencode/hy4-flash-free#high",
            "opencode/deepseek-v4.1-flash-free#high",
        ],
        "features": {"chat": True, "voice": True, "screen_qa": False, "docsmith": True},
    },
    {
        "tier": "free",
        "max_devices": 1,
        "daily_req_limit": 15,
        "daily_token_limit": 120000,
        "rpm_limit": 4,
        "allowed_models": [
            "opencode/muse-ember-1.1-free#medium",
            "opencode/hy4-flash-free#high",
        ],
        "features": {"chat": True, "voice": True, "screen_qa": False, "docsmith": False},
    },
    {
        "tier": "pro",
        "max_devices": 2,
        "daily_req_limit": 200,
        "daily_token_limit": 2000000,
        "rpm_limit": 20,
        "allowed_models": ["*"],
        "features": {"chat": True, "voice": True, "screen_qa": True, "docsmith": True},
    },
    {
        "tier": "school",
        "max_devices": 1,
        "daily_req_limit": 300,
        "daily_token_limit": 3000000,
        "rpm_limit": 25,
        "allowed_models": ["*"],
        "features": {"chat": True, "voice": True, "screen_qa": True, "docsmith": True, "school_templates": True},
    },
    {
        "tier": "internal",
        "max_devices": 20,
        "daily_req_limit": 999999,
        "daily_token_limit": 999999999,
        "rpm_limit": 120,
        "allowed_models": ["*"],
        "features": {"chat": True, "voice": True, "screen_qa": True, "docsmith": True, "debug": True},
    },
]


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def utc_now_iso() -> str:
    return utc_now().isoformat().replace("+00:00", "Z")


def vn_today_str() -> str:
    return datetime.now(VN_TZ).strftime("%Y-%m-%d")


def sha256_hex(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, salt_hex, dk_hex = stored.split("$", 2)
        if scheme != "scrypt":
            return False
        dk = hashlib.scrypt(
            password.encode("utf-8"),
            salt=bytes.fromhex(salt_hex),
            n=16384,
            r=8,
            p=1,
            dklen=32,
        )
        return hmac.compare_digest(dk.hex(), dk_hex)
    except Exception:
        return False


def generate_license_key(tier: str) -> str:
    tag = tier.upper()[:4]
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    parts = ["".join(secrets.choice(alphabet) for _ in range(4)) for _ in range(3)]
    return f"TP-{tag}-{'-'.join(parts)}"


@contextmanager
def get_conn():
    conn = sqlite3.connect(str(DB_PATH), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA busy_timeout=5000;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db():
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS tier_policies (
                tier              TEXT PRIMARY KEY,
                max_devices       INTEGER NOT NULL DEFAULT 1,
                daily_req_limit   INTEGER NOT NULL DEFAULT 15,
                daily_token_limit INTEGER NOT NULL DEFAULT 150000,
                rpm_limit         INTEGER NOT NULL DEFAULT 6,
                allowed_models    TEXT NOT NULL,
                features          TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS accounts (
                id            TEXT PRIMARY KEY,
                login_id      TEXT UNIQUE NOT NULL,
                display_name  TEXT DEFAULT '',
                password_hash TEXT NOT NULL,
                tier          TEXT NOT NULL REFERENCES tier_policies(tier),
                status        TEXT NOT NULL DEFAULT 'active',
                org_id        TEXT,
                expires_at    TEXT,
                override_json TEXT,
                note          TEXT DEFAULT '',
                created_at    TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS devices (
                id           TEXT PRIMARY KEY,
                account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                hwid_hash    TEXT NOT NULL,
                device_name  TEXT DEFAULT '',
                app_version  TEXT DEFAULT '',
                last_seen_at TEXT NOT NULL,
                revoked_at   TEXT,
                UNIQUE(account_id, hwid_hash)
            );

            CREATE TABLE IF NOT EXISTS license_keys (
                key_hash      TEXT PRIMARY KEY,
                key_prefix    TEXT NOT NULL,
                tier          TEXT NOT NULL REFERENCES tier_policies(tier),
                duration_days INTEGER NOT NULL,
                max_uses      INTEGER NOT NULL DEFAULT 1,
                used_count    INTEGER NOT NULL DEFAULT 0,
                batch_tag     TEXT DEFAULT '',
                expires_at    TEXT,
                disabled      INTEGER NOT NULL DEFAULT 0,
                created_at    TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS usage_daily (
                account_id   TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                date_vn      TEXT NOT NULL,
                req_count    INTEGER NOT NULL DEFAULT 0,
                tokens_in    INTEGER NOT NULL DEFAULT 0,
                tokens_out   INTEGER NOT NULL DEFAULT 0,
                last_ip_hash TEXT DEFAULT '',
                updated_at   TEXT NOT NULL,
                PRIMARY KEY (account_id, date_vn)
            );

            CREATE TABLE IF NOT EXISTS audit_events (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT,
                event_type TEXT NOT NULL,
                detail     TEXT DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tutor_classes (
                id                 TEXT PRIMARY KEY,
                teacher_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                name               TEXT NOT NULL,
                subject            TEXT DEFAULT '',
                grade              TEXT DEFAULT '',
                schedule_text      TEXT DEFAULT '',
                note               TEXT DEFAULT '',
                archived           INTEGER NOT NULL DEFAULT 0,
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tutor_students (
                id                 TEXT PRIMARY KEY,
                class_id           TEXT NOT NULL REFERENCES tutor_classes(id) ON DELETE CASCADE,
                teacher_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                display_name       TEXT NOT NULL,
                parent_label       TEXT DEFAULT '',
                access_token       TEXT UNIQUE NOT NULL,
                token_rotated_at   TEXT NOT NULL,
                active             INTEGER NOT NULL DEFAULT 1,
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tutor_assignments (
                id                 TEXT PRIMARY KEY,
                class_id           TEXT NOT NULL REFERENCES tutor_classes(id) ON DELETE CASCADE,
                teacher_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                title              TEXT NOT NULL,
                description        TEXT DEFAULT '',
                due_at             TEXT DEFAULT '',
                session_date       TEXT DEFAULT '',
                materials_json     TEXT NOT NULL DEFAULT '[]',
                status             TEXT NOT NULL DEFAULT 'open',
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tutor_submissions (
                id                    TEXT PRIMARY KEY,
                assignment_id         TEXT NOT NULL REFERENCES tutor_assignments(id) ON DELETE CASCADE,
                class_id              TEXT NOT NULL REFERENCES tutor_classes(id) ON DELETE CASCADE,
                student_id            TEXT NOT NULL REFERENCES tutor_students(id) ON DELETE CASCADE,
                teacher_account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                student_note          TEXT DEFAULT '',
                files_json            TEXT NOT NULL DEFAULT '[]',
                queue_status          TEXT NOT NULL DEFAULT 'pending_pull',
                submitted_at          TEXT NOT NULL,
                pulled_at             TEXT,
                feedback_status       TEXT NOT NULL DEFAULT 'none',
                feedback_text         TEXT DEFAULT '',
                feedback_level        TEXT DEFAULT '',
                feedback_published_at TEXT,
                feedback_seen_at      TEXT
            );

            CREATE TABLE IF NOT EXISTS tutor_student_notes (
                id                 TEXT PRIMARY KEY,
                class_id           TEXT NOT NULL REFERENCES tutor_classes(id) ON DELETE CASCADE,
                student_id         TEXT NOT NULL REFERENCES tutor_students(id) ON DELETE CASCADE,
                teacher_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                content            TEXT NOT NULL,
                created_at         TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_tutor_classes_teacher ON tutor_classes(teacher_account_id);
            CREATE INDEX IF NOT EXISTS idx_tutor_students_class ON tutor_students(class_id);
            CREATE INDEX IF NOT EXISTS idx_tutor_students_token ON tutor_students(access_token);
            CREATE INDEX IF NOT EXISTS idx_tutor_assignments_class ON tutor_assignments(class_id);
            CREATE INDEX IF NOT EXISTS idx_tutor_submissions_queue ON tutor_submissions(teacher_account_id, queue_status);
            CREATE INDEX IF NOT EXISTS idx_tutor_submissions_student ON tutor_submissions(student_id, submitted_at);
            CREATE INDEX IF NOT EXISTS idx_tutor_submissions_assignment ON tutor_submissions(assignment_id);
            CREATE INDEX IF NOT EXISTS idx_tutor_student_notes_teacher ON tutor_student_notes(teacher_account_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_tutor_student_notes_student ON tutor_student_notes(student_id, created_at);
            """
        )

        # Safe schema migration for existing DBs
        asn_cols = {r[1] for r in conn.execute("PRAGMA table_info(tutor_assignments)").fetchall()}
        if "materials_json" not in asn_cols:
            conn.execute("ALTER TABLE tutor_assignments ADD COLUMN materials_json TEXT NOT NULL DEFAULT '[]'")

        for t in DEFAULT_TIERS:
            conn.execute(
                """
                INSERT OR IGNORE INTO tier_policies
                    (tier, max_devices, daily_req_limit, daily_token_limit, rpm_limit, allowed_models, features)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    t["tier"],
                    t["max_devices"],
                    t["daily_req_limit"],
                    t["daily_token_limit"],
                    t["rpm_limit"],
                    json.dumps(t["allowed_models"], ensure_ascii=False),
                    json.dumps(t["features"], ensure_ascii=False),
                ),
            )


def log_audit(conn: sqlite3.Connection, account_id: Optional[str], event_type: str, detail: str = ""):
    conn.execute(
        "INSERT INTO audit_events (account_id, event_type, detail, created_at) VALUES (?, ?, ?, ?)",
        (account_id, event_type, detail[:500], utc_now_iso()),
    )


def effective_policy(conn: sqlite3.Connection, account_row: sqlite3.Row) -> Dict[str, Any]:
    tp = conn.execute("SELECT * FROM tier_policies WHERE tier = ?", (account_row["tier"],)).fetchone()
    policy = {
        "tier": account_row["tier"],
        "max_devices": tp["max_devices"] if tp else 1,
        "daily_req_limit": tp["daily_req_limit"] if tp else 15,
        "daily_token_limit": tp["daily_token_limit"] if tp else 150000,
        "rpm_limit": tp["rpm_limit"] if tp else 6,
        "allowed_models": json.loads(tp["allowed_models"]) if tp else [],
        "features": json.loads(tp["features"]) if tp else {},
    }
    if account_row["override_json"]:
        try:
            ov = json.loads(account_row["override_json"])
            if isinstance(ov, dict):
                policy.update(ov)
        except Exception:
            pass
    return policy


def check_account_active(conn: sqlite3.Connection, account_row: sqlite3.Row) -> Tuple[bool, str]:
    status = account_row["status"]
    if status != "active":
        return False, f"Tài khoản đang ở trạng thái: {status}"
    exp = account_row["expires_at"]
    if exp:
        try:
            exp_dt = datetime.fromisoformat(exp.replace("Z", "+00:00"))
            if utc_now() > exp_dt:
                conn.execute("UPDATE accounts SET status = 'expired' WHERE id = ?", (account_row["id"],))
                log_audit(conn, account_row["id"], "account_expired", f"Expired at {exp}")
                return False, "Tài khoản đã hết hạn sử dụng"
        except Exception:
            pass
    return True, "ok"


def bind_or_verify_device(
    conn: sqlite3.Connection,
    account_id: str,
    hwid_hash: str,
    max_devices: int,
    device_name: str = "",
    app_version: str = "",
) -> Tuple[bool, str]:
    now = utc_now_iso()
    existing = conn.execute(
        "SELECT * FROM devices WHERE account_id = ? AND hwid_hash = ?",
        (account_id, hwid_hash),
    ).fetchone()

    if existing:
        if existing["revoked_at"]:
            return False, "Thiết bị này đã bị quản trị viên thu hồi quyền truy cập"
        conn.execute(
            "UPDATE devices SET last_seen_at = ?, device_name = COALESCE(NULLIF(?, ''), device_name), app_version = COALESCE(NULLIF(?, ''), app_version) WHERE id = ?",
            (now, device_name, app_version, existing["id"]),
        )
        return True, "ok"

    active_count = conn.execute(
        "SELECT COUNT(*) FROM devices WHERE account_id = ? AND revoked_at IS NULL",
        (account_id,),
    ).fetchone()[0]

    if active_count >= max_devices:
        return False, f"Đã đạt giới hạn tối đa {max_devices} thiết bị cho gói này"

    conn.execute(
        """
        INSERT INTO devices (id, account_id, hwid_hash, device_name, app_version, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (str(uuid.uuid4()), account_id, hwid_hash, device_name[:80], app_version[:32], now),
    )
    log_audit(conn, account_id, "device_bound", f"device={device_name[:40]} hwid={hwid_hash[:12]}")
    return True, "ok"


def get_today_usage(conn: sqlite3.Connection, account_id: str) -> Dict[str, int]:
    row = conn.execute(
        "SELECT req_count, tokens_in, tokens_out FROM usage_daily WHERE account_id = ? AND date_vn = ?",
        (account_id, vn_today_str()),
    ).fetchone()
    if not row:
        return {"req_count": 0, "tokens_in": 0, "tokens_out": 0}
    return {"req_count": row["req_count"], "tokens_in": row["tokens_in"], "tokens_out": row["tokens_out"]}


def record_usage(
    conn: sqlite3.Connection,
    account_id: str,
    req_delta: int = 1,
    tokens_in: int = 0,
    tokens_out: int = 0,
    ip_hash: str = "",
):
    today = vn_today_str()
    now = utc_now_iso()
    initial_req = max(0, int(req_delta))
    conn.execute(
        """
        INSERT INTO usage_daily (account_id, date_vn, req_count, tokens_in, tokens_out, last_ip_hash, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, date_vn) DO UPDATE SET
            req_count = MAX(0, req_count + ?),
            tokens_in = MAX(0, tokens_in + excluded.tokens_in),
            tokens_out = MAX(0, tokens_out + excluded.tokens_out),
            last_ip_hash = COALESCE(NULLIF(excluded.last_ip_hash, ''), last_ip_hash),
            updated_at = excluded.updated_at
        """,
        (account_id, today, initial_req, tokens_in, tokens_out, ip_hash, now, int(req_delta)),
    )
