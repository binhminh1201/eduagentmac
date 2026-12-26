# -*- coding: utf-8 -*-
"""
EduAgent Control Plane + AI Gateway + Admin Dashboard
Stack: Starlette + Uvicorn + SQLite (WAL) + PyJWT + HTTPX (100% Pure Python — zero Rust/C build)
"""
import collections
from contextlib import asynccontextmanager
import hashlib
import hmac
import json
import re
import time
import uuid
from datetime import timedelta
from pathlib import Path
from typing import Any, Deque, Dict, List, Optional, Tuple

import httpx
import jwt
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from starlette.routing import Route

import config
import db
import tutor

STATIC_DIR = Path(__file__).resolve().parent / "static"
REPO_ROOT = Path(__file__).resolve().parent.parent
UPDATES_DIR = config.DATA_DIR / "updates"
UPDATES_DIR.mkdir(parents=True, exist_ok=True)
MAC_DIST_DIR = config.DATA_DIR / "mac"
MAC_DIST_DIR.mkdir(parents=True, exist_ok=True)
_SAFE_UPDATE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.zip$")
_SAFE_MAC_FILENAME_RE = re.compile(r"^EduAgent-mac-(?:arm64|x64)\.zip$")
_SAFE_VERSION_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9.-]+)?$")
_MAX_UPDATE_BYTES = 25 * 1024 * 1024  # 25 MB cap for OTA patch zips

# Sliding-window in-memory RPM tracker: account_id -> deque[timestamp]
_rpm_buckets: Dict[str, Deque[float]] = collections.defaultdict(collections.deque)
# Sub-step RPM tracker for preauthorized multi-tool agent loops
_gateway_step_rpm_buckets: Dict[str, Deque[float]] = collections.defaultdict(collections.deque)
# Failed auth / admin brute-force trackers: ip_hash -> deque[timestamp]
_admin_fail_buckets: Dict[str, Deque[float]] = collections.defaultdict(collections.deque)
_auth_fail_buckets: Dict[str, Deque[float]] = collections.defaultdict(collections.deque)


def _prune_ip_bucket(bucket: Dict[str, Deque[float]], ip_key: str, window_sec: float) -> Deque[float]:
    now = time.monotonic()
    q = bucket[ip_key]
    while q and (now - q[0]) > window_sec:
        q.popleft()
    return q


def _is_ip_blocked(bucket: Dict[str, Deque[float]], ip_key: str, max_fails: int, window_sec: float = 300.0) -> bool:
    return len(_prune_ip_bucket(bucket, ip_key, window_sec)) >= max_fails


def _record_ip_fail(bucket: Dict[str, Deque[float]], ip_key: str, window_sec: float = 300.0) -> None:
    q = _prune_ip_bucket(bucket, ip_key, window_sec)
    q.append(time.monotonic())

# Shared HTTPX client + Multi-key upstream rotation & cooldown state
_http_client: Optional[httpx.AsyncClient] = None
_upstream_cooldowns: Dict[str, float] = {}
_upstream_last_errors: Dict[str, str] = {}
_rr_counters: Dict[str, int] = collections.defaultdict(int)


def _get_http_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(
            timeout=httpx.Timeout(120.0, connect=12.0),
            limits=httpx.Limits(max_connections=40, max_keepalive_connections=20),
            follow_redirects=True,
        )
    return _http_client


async def _read_json(req: Request) -> Dict[str, Any]:
    try:
        data = await req.json()
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _req_str(d: Dict[str, Any], key: str, min_len: int = 0, max_len: int = 1024, default: Optional[str] = None) -> str:
    val = d.get(key, default)
    if val is None:
        if default is not None:
            return default
        raise HTTPException(status_code=422, detail=f"Thiếu trường '{key}'")
    s = str(val)
    if len(s) < min_len or len(s) > max_len:
        raise HTTPException(status_code=422, detail=f"Trường '{key}' không hợp lệ (độ dài {min_len}..{max_len})")
    return s


def _opt_str(d: Dict[str, Any], key: str) -> Optional[str]:
    v = d.get(key)
    return None if v is None else str(v)


def _opt_int(d: Dict[str, Any], key: str, ge: Optional[int] = None, le: Optional[int] = None, default: Optional[int] = None) -> Optional[int]:
    v = d.get(key, default)
    if v is None or v == "":
        return default
    try:
        n = int(v)
    except Exception:
        raise HTTPException(status_code=422, detail=f"Trường '{key}' phải là số nguyên")
    if ge is not None and n < ge:
        raise HTTPException(status_code=422, detail=f"Trường '{key}' phải >= {ge}")
    if le is not None and n > le:
        raise HTTPException(status_code=422, detail=f"Trường '{key}' phải <= {le}")
    return n


def issue_tokens(account_id: str, hwid_hash: str, tier: str) -> Dict[str, Any]:
    now = int(time.time())
    access_payload = {
        "sub": account_id,
        "hwid": hwid_hash,
        "tier": tier,
        "typ": "access",
        "iat": now,
        "exp": now + config.ACCESS_TOKEN_TTL_SEC,
    }
    refresh_payload = {
        "sub": account_id,
        "hwid": hwid_hash,
        "typ": "refresh",
        "iat": now,
        "exp": now + config.REFRESH_TOKEN_TTL_SEC,
    }
    return {
        "access_token": jwt.encode(access_payload, config.JWT_SECRET, algorithm="HS256"),
        "refresh_token": jwt.encode(refresh_payload, config.JWT_SECRET, algorithm="HS256"),
        "expires_in": config.ACCESS_TOKEN_TTL_SEC,
    }


def decode_token(token: str, expected_type: str) -> Dict[str, Any]:
    try:
        payload = jwt.decode(token, config.JWT_SECRET, algorithms=["HS256"])
        if payload.get("typ") != expected_type:
            raise HTTPException(status_code=401, detail="Loại token không hợp lệ")
        return payload
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Phiên đăng nhập hết hạn, đang tự làm mới")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Token không hợp lệ")


def require_admin(req: Request) -> bool:
    ip_key = _client_ip_hash(req)
    if _is_ip_blocked(_admin_fail_buckets, ip_key, max_fails=10, window_sec=300.0):
        raise HTTPException(status_code=429, detail="Thử sai X-Admin-Key quá nhiều lần. Vui lòng chờ 5 phút.")
    x_admin_key = req.headers.get("x-admin-key")
    if not x_admin_key or not hmac.compare_digest(x_admin_key.strip(), config.ADMIN_KEY):
        _record_ip_fail(_admin_fail_buckets, ip_key, window_sec=300.0)
        raise HTTPException(status_code=401, detail="Sai X-Admin-Key")
    return True


def require_bearer(req: Request) -> Dict[str, Any]:
    authorization = req.headers.get("authorization")
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Thiếu Authorization Bearer token")
    return decode_token(authorization.split(" ", 1)[1].strip(), "access")


def check_rpm(account_id: str, rpm_limit: int, buckets: Optional[Dict[str, Deque[float]]] = None) -> bool:
    now = time.time()
    store = buckets if buckets is not None else _rpm_buckets
    q = store[account_id]
    while q and now - q[0] > 60.0:
        q.popleft()
    if len(q) >= rpm_limit:
        return False
    q.append(now)
    return True


def refund_rpm_slot(account_id: str) -> None:
    q = _rpm_buckets.get(account_id)
    if q:
        q.pop()


def build_entitlements(conn, acc, policy: Dict[str, Any]) -> Dict[str, Any]:
    usage = db.get_today_usage(conn, acc["id"])
    remaining = max(0, policy["daily_req_limit"] - usage["req_count"])
    return {
        "account_id": acc["id"],
        "login_id": acc["login_id"],
        "display_name": acc["display_name"] or acc["login_id"],
        "tier": acc["tier"],
        "status": acc["status"],
        "expires_at": acc["expires_at"],
        "max_devices": policy["max_devices"],
        "quota_used": usage["req_count"],
        "quota_limit": policy["daily_req_limit"],
        "quota_remaining": remaining,
        "rpm_limit": policy["rpm_limit"],
        "allowed_models": policy["allowed_models"],
        "features": policy["features"],
        "min_app_version": config.MIN_APP_VERSION,
        "notice": config.GLOBAL_NOTICE,
    }


def _client_ip_hash(req: Request) -> str:
    ip = req.client.host if req.client else ""
    return db.sha256_hex(ip)[:16] if ip else ""


# ===================== Public Health & Admin Page =====================

async def health(_req: Request):
    return JSONResponse({"ok": True, "service": "eduagent-control-plane", "date_vn": db.vn_today_str()})


async def admin_ui(_req: Request):
    return FileResponse(str(STATIC_DIR / "admin.html"))


# ===================== Client Auth & Control Endpoints =====================

async def activate(req: Request):
    ip_key = _client_ip_hash(req)
    if _is_ip_blocked(_auth_fail_buckets, ip_key, max_fails=12, window_sec=300.0):
        raise HTTPException(status_code=429, detail="Thử đăng nhập/kích hoạt sai quá nhiều lần. Vui lòng chờ 5 phút.")
    body = await _read_json(req)
    license_key = _opt_str(body, "license_key")
    login_id_in = _opt_str(body, "login_id")
    password_in = _opt_str(body, "password")
    hwid_hash = _req_str(body, "hwid_hash", min_len=8, max_len=128)
    device_name = _req_str(body, "device_name", default="")
    app_version = _req_str(body, "app_version", default="")

    with db.get_conn() as conn:
        acc = None

        if license_key:
            raw_key = license_key.strip().upper()
            kh = db.sha256_hex(raw_key)
            krow = conn.execute("SELECT * FROM license_keys WHERE key_hash = ?", (kh,)).fetchone()
            if not krow or krow["disabled"]:
                _record_ip_fail(_auth_fail_buckets, ip_key, window_sec=300.0)
                raise HTTPException(status_code=403, detail="Mã kích hoạt không hợp lệ hoặc đã bị khóa")
            if krow["expires_at"]:
                exp_dt = db.datetime.fromisoformat(krow["expires_at"].replace("Z", "+00:00"))
                if db.utc_now() > exp_dt:
                    raise HTTPException(status_code=403, detail="Mã kích hoạt đã hết hạn phát hành")

            auto_login = f"key:{krow['key_prefix']}:{kh[:8]}"
            existing_acc = conn.execute("SELECT * FROM accounts WHERE login_id = ?", (auto_login,)).fetchone()

            if existing_acc:
                acc = existing_acc
            else:
                if krow["used_count"] >= krow["max_uses"]:
                    raise HTTPException(status_code=403, detail="Mã kích hoạt đã hết lượt sử dụng")
                acc_id = str(uuid.uuid4())
                exp_iso = (
                    (db.utc_now() + timedelta(days=krow["duration_days"])).isoformat().replace("+00:00", "Z")
                    if krow["duration_days"] > 0
                    else None
                )
                login_id = (login_id_in or auto_login).strip()
                conn.execute(
                    """
                    INSERT INTO accounts (id, login_id, display_name, password_hash, tier, status, expires_at, note, created_at)
                    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
                    """,
                    (
                        acc_id,
                        login_id,
                        device_name or krow["key_prefix"],
                        db.hash_password(raw_key),
                        krow["tier"],
                        exp_iso,
                        f"key:{krow['key_prefix']} batch:{krow['batch_tag']}",
                        db.utc_now_iso(),
                    ),
                )
                conn.execute(
                    "UPDATE license_keys SET used_count = used_count + 1 WHERE key_hash = ?",
                    (kh,),
                )
                db.log_audit(conn, acc_id, "key_activated", f"prefix={krow['key_prefix']} tier={krow['tier']}")
                acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (acc_id,)).fetchone()

        elif login_id_in and password_in:
            acc = conn.execute("SELECT * FROM accounts WHERE login_id = ?", (login_id_in.strip(),)).fetchone()
            if not acc or not db.verify_password(password_in, acc["password_hash"]):
                _record_ip_fail(_auth_fail_buckets, ip_key, window_sec=300.0)
                raise HTTPException(status_code=401, detail="Sai tài khoản hoặc mật khẩu")
        else:
            raise HTTPException(status_code=400, detail="Nhập mã kích hoạt hoặc tài khoản + mật khẩu")

        ok, msg = db.check_account_active(conn, acc)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)

        policy = db.effective_policy(conn, acc)
        dev_ok, dev_msg = db.bind_or_verify_device(
            conn, acc["id"], hwid_hash, policy["max_devices"], device_name, app_version
        )
        if not dev_ok:
            db.log_audit(conn, acc["id"], "device_blocked", f"{dev_msg} ip={_client_ip_hash(req)}")
            raise HTTPException(status_code=403, detail=dev_msg)

        tokens = issue_tokens(acc["id"], hwid_hash, acc["tier"])
        ent = build_entitlements(conn, acc, policy)
        return JSONResponse({"ok": True, **tokens, "entitlements": ent})


async def refresh(req: Request):
    body = await _read_json(req)
    refresh_token = _req_str(body, "refresh_token", min_len=8, max_len=2048)
    hwid_hash = _req_str(body, "hwid_hash", min_len=8, max_len=128)
    device_name = _req_str(body, "device_name", default="")
    app_version = _req_str(body, "app_version", default="")

    payload = decode_token(refresh_token, "refresh")
    if payload.get("hwid") != hwid_hash:
        raise HTTPException(status_code=403, detail="Token không khớp thiết bị (HWID mismatch)")

    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (payload["sub"],)).fetchone()
        if not acc:
            raise HTTPException(status_code=403, detail="Tài khoản không còn tồn tại")
        ok, msg = db.check_account_active(conn, acc)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)

        policy = db.effective_policy(conn, acc)
        dev_ok, dev_msg = db.bind_or_verify_device(
            conn, acc["id"], hwid_hash, policy["max_devices"], device_name, app_version
        )
        if not dev_ok:
            raise HTTPException(status_code=403, detail=dev_msg)

        tokens = issue_tokens(acc["id"], hwid_hash, acc["tier"])
        ent = build_entitlements(conn, acc, policy)
        return JSONResponse({"ok": True, **tokens, "entitlements": ent})


async def heartbeat(req: Request):
    token = require_bearer(req)
    body = await _read_json(req)
    device_name = _req_str(body, "device_name", default="")
    app_version = _req_str(body, "app_version", default="")
    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (token["sub"],)).fetchone()
        if not acc:
            raise HTTPException(status_code=403, detail="Tài khoản đã bị xóa")
        ok, msg = db.check_account_active(conn, acc)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)

        policy = db.effective_policy(conn, acc)
        dev_ok, dev_msg = db.bind_or_verify_device(
            conn, acc["id"], token["hwid"], policy["max_devices"], device_name, app_version
        )
        if not dev_ok:
            raise HTTPException(status_code=403, detail=dev_msg)

        return JSONResponse({"ok": True, "entitlements": build_entitlements(conn, acc, policy)})


async def check_run(req: Request):
    token = require_bearer(req)
    body = await _read_json(req)
    feature = _req_str(body, "feature", default="chat")
    model = _opt_str(body, "model")

    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (token["sub"],)).fetchone()
        if not acc:
            raise HTTPException(status_code=403, detail="Tài khoản không tồn tại")
        ok, msg = db.check_account_active(conn, acc)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)

        policy = db.effective_policy(conn, acc)
        dev_ok, dev_msg = db.bind_or_verify_device(conn, acc["id"], token["hwid"], policy["max_devices"])
        if not dev_ok:
            raise HTTPException(status_code=403, detail=dev_msg)

        if feature and policy["features"].get(feature) is False:
            raise HTTPException(
                status_code=403,
                detail=f"Gói {acc['tier'].upper()} chưa mở tính năng '{feature}'",
            )

        if model and "*" not in policy["allowed_models"] and model not in policy["allowed_models"]:
            raise HTTPException(
                status_code=403,
                detail=f"Gói {acc['tier'].upper()} không hỗ trợ model {model}",
            )

        if not check_rpm(acc["id"], policy["rpm_limit"]):
            raise HTTPException(status_code=429, detail="Thao tác quá nhanh, chờ vài giây nhé")

        usage = db.get_today_usage(conn, acc["id"])
        if usage["req_count"] >= policy["daily_req_limit"]:
            raise HTTPException(
                status_code=429,
                detail=f"Đã dùng hết hạn mức {policy['daily_req_limit']} lượt hôm nay (reset 00:00 UTC+7)",
            )

        db.record_usage(conn, acc["id"], req_delta=1, ip_hash=_client_ip_hash(req))
        return JSONResponse({"ok": True, "allowed": True, "entitlements": build_entitlements(conn, acc, policy)})


async def refund_run(req: Request):
    """Refund 1 daily request slot when local/upstream AI fails due to 429 or transient outage."""
    token = require_bearer(req)
    body = await _read_json(req)
    reason = _req_str(body, "reason", default="upstream_429")[:120]

    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (token["sub"],)).fetchone()
        if not acc:
            raise HTTPException(status_code=403, detail="Tài khoản không tồn tại")
        policy = db.effective_policy(conn, acc)
        usage = db.get_today_usage(conn, acc["id"])
        if usage["req_count"] > 0:
            db.record_usage(conn, acc["id"], req_delta=-1, ip_hash=_client_ip_hash(req))
            refund_rpm_slot(acc["id"])
            db.log_audit(conn, acc["id"], "quota_refunded", reason)
        return JSONResponse({"ok": True, "refunded": usage["req_count"] > 0, "entitlements": build_entitlements(conn, acc, policy)})


# ===================== OpenAI-Compatible Multi-Key AI Gateway =====================

VIRTUAL_MODEL_NAMES = {"", "tp-text", "tp-vision", "tpgateway/tp-text", "tpgateway/tp-vision", "auto"}


def _prepare_upstream_payload(payload: Dict[str, Any], base_url: str, target_model: str, requested_model: str, force_model: bool) -> Dict[str, Any]:
    up_payload = dict(payload)
    if (requested_model in VIRTUAL_MODEL_NAMES or force_model) and target_model:
        up_payload["model"] = target_model

    if "fpt.ai" in base_url:
        up_payload.setdefault("enable_thinking", False)
        up_payload.setdefault("chat_template_kwargs", {"enable_thinking": False})
    elif "generativelanguage.googleapis.com" in base_url:
        up_payload.pop("enable_thinking", None)
        up_payload.pop("chat_template_kwargs", None)

    # Gemini 3+ OpenAI-compatible endpoint requires extra_content.google.thought_signature on historical tool_calls
    if "generativelanguage.googleapis.com" in base_url and isinstance(up_payload.get("messages"), list):
        patched_msgs = []
        for msg in up_payload["messages"]:
            if isinstance(msg, dict) and msg.get("role") == "assistant" and isinstance(msg.get("tool_calls"), list):
                m_copy = dict(msg)
                tcs = []
                for tc in msg["tool_calls"]:
                    if isinstance(tc, dict) and "extra_content" not in tc:
                        tc_copy = dict(tc)
                        tc_copy["extra_content"] = {
                            "google": {"thought_signature": "skip_thought_signature_validator"}
                        }
                        tcs.append(tc_copy)
                    else:
                        tcs.append(tc)
                m_copy["tool_calls"] = tcs
                patched_msgs.append(m_copy)
            else:
                patched_msgs.append(msg)
        up_payload["messages"] = patched_msgs
    return up_payload


def _payload_needs_vision(payload: Dict[str, Any], requested_model: str) -> bool:
    if "vision" in (requested_model or "").lower():
        return True
    messages = payload.get("messages")
    if not isinstance(messages, list):
        return False
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        content = msg.get("content")
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") in ("image_url", "input_image", "image"):
                    return True
    return False


def _select_upstream_candidates(needs_vision: bool) -> List[Dict[str, Any]]:
    pool = config.load_upstream_pool()
    if needs_vision:
        pool = [p for p in pool if p.get("supports_vision", True)]
    if not pool:
        return []

    # Group consecutive or identical tier_groups and rotate round-robin inside each group
    groups_order: List[str] = []
    grouped: Dict[str, List[Dict[str, Any]]] = collections.defaultdict(list)
    for item in pool:
        g = item.get("tier_group") or "default"
        if g not in grouped:
            groups_order.append(g)
        grouped[g].append(item)

    now = time.time()
    healthy: List[Dict[str, Any]] = []
    cooled: List[Tuple[float, Dict[str, Any]]] = []

    for g in groups_order:
        items = grouped[g]
        if len(items) > 1:
            idx = _rr_counters[g] % len(items)
            _rr_counters[g] = idx + 1
            items = items[idx:] + items[:idx]
        for entry in items:
            until = _upstream_cooldowns.get(entry["slot_id"], 0.0)
            if until <= now:
                healthy.append(entry)
            else:
                cooled.append((until, entry))

    # Try all healthy slots first; if all slots are in cooldown, try the soonest-to-recover slot as last resort
    cooled.sort(key=lambda x: x[0])
    return healthy + [entry for _, entry in cooled[:1]]


def _mark_upstream_cooldown(slot_id: str, status_code: int, retry_after_hdr: Optional[str], detail: str = "") -> None:
    wait_sec = 75.0
    if status_code in (401, 402, 403, 404):
        wait_sec = 600.0
    elif status_code >= 500 or status_code == 0:
        wait_sec = 90.0
    elif retry_after_hdr:
        try:
            wait_sec = max(15.0, min(600.0, float(retry_after_hdr.strip())))
        except Exception:
            wait_sec = 75.0
    _upstream_cooldowns[slot_id] = time.time() + wait_sec
    _upstream_last_errors[slot_id] = f"HTTP {status_code}: {detail[:140]}" if status_code else f"ERR: {detail[:140]}"


def _upstream_pool_summary() -> Dict[str, Any]:
    pool = config.load_upstream_pool()
    now = time.time()
    slots = []
    healthy_count = 0
    for item in pool:
        sid = item["slot_id"]
        rem = max(0, int(_upstream_cooldowns.get(sid, 0.0) - now))
        if rem == 0:
            healthy_count += 1
        slots.append(
            {
                "slot_id": sid,
                "tier_group": item["tier_group"],
                "base_url": item["base_url"],
                "model": item["model"],
                "supports_vision": item["supports_vision"],
                "healthy": rem == 0,
                "cooldown_remaining_sec": rem,
                "last_error": _upstream_last_errors.get(sid, ""),
            }
        )
    return {"total_slots": len(pool), "healthy_slots": healthy_count, "slots": slots}


async def list_gateway_models(_req: Request):
    return JSONResponse(
        {
            "object": "list",
            "data": [
                {"id": "tp-text", "object": "model", "owned_by": "teacher-pet-gateway"},
                {"id": "tp-vision", "object": "model", "owned_by": "teacher-pet-gateway"},
            ],
        }
    )


async def proxy_chat_completions(req: Request):
    token = require_bearer(req)
    payload = await _read_json(req)
    requested_model = str(payload.get("model") or "").strip()
    needs_vision = _payload_needs_vision(payload, requested_model)
    preauthorized = req.headers.get("x-tp-preauthorized", "").strip() == "1"

    candidates = _select_upstream_candidates(needs_vision=needs_vision)
    if not candidates:
        detail = (
            "Gateway chưa có nguồn Vision (cấu hình TP_GEMINI_KEYS hoặc TP_UPSTREAM_POOL)"
            if needs_vision
            else "Chưa cấu hình nguồn AI dự phòng trên Gateway (TP_GEMINI_KEYS / TP_DEEPSEEK_API_KEY / TP_UPSTREAM_BASE_URL)"
        )
        raise HTTPException(status_code=503, detail=detail)

    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (token["sub"],)).fetchone()
        if not acc:
            raise HTTPException(status_code=403, detail="Tài khoản không tồn tại")
        ok, msg = db.check_account_active(conn, acc)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)
        policy = db.effective_policy(conn, acc)
        dev_ok, dev_msg = db.bind_or_verify_device(conn, acc["id"], token["hwid"], policy["max_devices"])
        if not dev_ok:
            raise HTTPException(status_code=403, detail=dev_msg)

        if (
            requested_model
            and requested_model not in VIRTUAL_MODEL_NAMES
            and "*" not in policy["allowed_models"]
            and requested_model not in policy["allowed_models"]
        ):
            raise HTTPException(status_code=403, detail=f"Model {requested_model} không thuộc gói {acc['tier']}")

        usage = db.get_today_usage(conn, acc["id"])
        if (usage["tokens_in"] + usage["tokens_out"]) >= policy["daily_token_limit"]:
            raise HTTPException(status_code=429, detail="Hết hạn mức token trong ngày")

        if preauthorized:
            # Multi-step agent loop inside an already check-run authorized user prompt
            step_rpm_cap = max(45, policy["rpm_limit"] * 8)
            if not check_rpm(acc["id"], step_rpm_cap, buckets=_gateway_step_rpm_buckets):
                raise HTTPException(status_code=429, detail="Tốc độ bước gọi công cụ vượt ngưỡng an toàn")
        else:
            if not check_rpm(acc["id"], policy["rpm_limit"]):
                raise HTTPException(status_code=429, detail="Vượt giới hạn tốc độ RPM")
            if usage["req_count"] >= policy["daily_req_limit"]:
                raise HTTPException(status_code=429, detail="Hết lượt sử dụng trong ngày")
            db.record_usage(conn, acc["id"], req_delta=1, ip_hash=_client_ip_hash(req))

    client = _get_http_client()
    is_stream = bool(payload.get("stream"))
    account_id = token["sub"]
    last_err_status = 503
    last_err_detail = "Tất cả nguồn AI dự phòng trên Gateway tạm bận"

    for candidate in candidates:
        slot_id = candidate["slot_id"]
        target_model = (
            candidate["vision_model"] if needs_vision else candidate["model"]
        ) or requested_model
        up_payload = _prepare_upstream_payload(
            payload,
            candidate["base_url"],
            target_model,
            requested_model,
            bool(candidate["model"]),
        )

        headers = {"Content-Type": "application/json"}
        if candidate.get("api_key"):
            headers["Authorization"] = f"Bearer {candidate['api_key']}"

        upstream_url = f"{candidate['base_url']}/chat/completions"

        try:
            if is_stream:
                up_req = client.build_request("POST", upstream_url, json=up_payload, headers=headers)
                resp = await client.send(up_req, stream=True)
                if resp.status_code in (429, 401, 402, 403, 404, 500, 502, 503, 504):
                    err_bytes = await resp.aread()
                    await resp.aclose()
                    err_txt = err_bytes.decode("utf-8", errors="ignore")
                    _mark_upstream_cooldown(
                        slot_id,
                        resp.status_code,
                        resp.headers.get("retry-after"),
                        err_txt,
                    )
                    last_err_status = resp.status_code
                    last_err_detail = f"[{slot_id}] HTTP {resp.status_code}"
                    continue

                _upstream_cooldowns.pop(slot_id, None)

                async def _stream_iter(active_resp: httpx.Response):
                    tail_buf = ""
                    tokens_in = 0
                    tokens_out = 0
                    try:
                        async for chunk in active_resp.aiter_bytes():
                            yield chunk
                            try:
                                tail_buf = (tail_buf + chunk.decode("utf-8", errors="ignore"))[-4096:]
                            except Exception:
                                pass
                    finally:
                        await active_resp.aclose()
                        if '"usage"' in tail_buf:
                            for line in reversed(tail_buf.splitlines()):
                                s = line.strip()
                                if s.startswith("data:") and '"usage"' in s:
                                    raw_j = s[5:].strip()
                                    if raw_j and raw_j != "[DONE]":
                                        try:
                                            obj = json.loads(raw_j)
                                            u = obj.get("usage") or {}
                                            tokens_in = int(u.get("prompt_tokens") or 0)
                                            tokens_out = int(u.get("completion_tokens") or 0)
                                            break
                                        except Exception:
                                            pass
                        if tokens_in or tokens_out:
                            with db.get_conn() as c2:
                                db.record_usage(c2, account_id, req_delta=0, tokens_in=tokens_in, tokens_out=tokens_out)

                return StreamingResponse(
                    _stream_iter(resp),
                    status_code=resp.status_code,
                    media_type="text/event-stream",
                    headers={"X-TP-Upstream-Slot": slot_id},
                )

            resp = await client.post(upstream_url, json=up_payload, headers=headers)
            if resp.status_code in (429, 401, 402, 403, 404, 500, 502, 503, 504):
                _mark_upstream_cooldown(
                    slot_id,
                    resp.status_code,
                    resp.headers.get("retry-after"),
                    resp.text,
                )
                last_err_status = resp.status_code
                last_err_detail = f"[{slot_id}] HTTP {resp.status_code}"
                continue

            _upstream_cooldowns.pop(slot_id, None)
            try:
                data = resp.json()
            except Exception:
                data = {"detail": resp.text}
            u = (data.get("usage") if isinstance(data, dict) else None) or {}
            if u:
                with db.get_conn() as c2:
                    db.record_usage(
                        c2,
                        account_id,
                        req_delta=0,
                        tokens_in=int(u.get("prompt_tokens", 0)),
                        tokens_out=int(u.get("completion_tokens", 0)),
                    )
            return JSONResponse(
                content=data,
                status_code=resp.status_code,
                headers={"X-TP-Upstream-Slot": slot_id},
            )
        except httpx.HTTPError as exc:
            _mark_upstream_cooldown(slot_id, 0, None, str(exc))
            last_err_status = 502
            last_err_detail = f"[{slot_id}] {exc}"
            continue

    raise HTTPException(status_code=last_err_status, detail=last_err_detail)


# ===================== Admin Management API =====================

async def admin_overview(req: Request):
    require_admin(req)
    with db.get_conn() as conn:
        today = db.vn_today_str()
        total_acc = conn.execute("SELECT COUNT(*) FROM accounts").fetchone()[0]
        active_acc = conn.execute("SELECT COUNT(*) FROM accounts WHERE status = 'active'").fetchone()[0]
        active_dev = conn.execute("SELECT COUNT(*) FROM devices WHERE revoked_at IS NULL").fetchone()[0]
        active_keys = conn.execute("SELECT COUNT(*) FROM license_keys WHERE disabled = 0 AND used_count < max_uses").fetchone()[0]
        reqs_today = conn.execute("SELECT COALESCE(SUM(req_count), 0) FROM usage_daily WHERE date_vn = ?", (today,)).fetchone()[0]
        by_tier = [dict(r) for r in conn.execute("SELECT tier, COUNT(*) AS cnt FROM accounts GROUP BY tier").fetchall()]
        return JSONResponse({
            "date_vn": today,
            "total_accounts": total_acc,
            "active_accounts": active_acc,
            "active_devices": active_dev,
            "available_keys": active_keys,
            "requests_today": reqs_today,
            "by_tier": by_tier,
            "upstream_pool": _upstream_pool_summary(),
        })


async def admin_upstreams(req: Request):
    require_admin(req)
    return JSONResponse(_upstream_pool_summary())


async def admin_list_tiers(req: Request):
    require_admin(req)
    with db.get_conn() as conn:
        rows = conn.execute("SELECT * FROM tier_policies ORDER BY daily_req_limit ASC").fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["allowed_models"] = json.loads(d["allowed_models"])
            d["features"] = json.loads(d["features"])
            out.append(d)
        return JSONResponse(out)


async def admin_update_tier(req: Request):
    require_admin(req)
    tier = req.path_params["tier"]
    body = await _read_json(req)
    max_devices = _opt_int(body, "max_devices", ge=1, le=100)
    daily_req_limit = _opt_int(body, "daily_req_limit", ge=1, le=1000000)
    daily_token_limit = _opt_int(body, "daily_token_limit", ge=1000)
    rpm_limit = _opt_int(body, "rpm_limit", ge=1, le=600)
    allowed_models = body.get("allowed_models")
    features = body.get("features")

    with db.get_conn() as conn:
        row = conn.execute("SELECT * FROM tier_policies WHERE tier = ?", (tier,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Không tìm thấy gói")
        conn.execute(
            """
            UPDATE tier_policies SET
                max_devices = COALESCE(?, max_devices),
                daily_req_limit = COALESCE(?, daily_req_limit),
                daily_token_limit = COALESCE(?, daily_token_limit),
                rpm_limit = COALESCE(?, rpm_limit),
                allowed_models = COALESCE(?, allowed_models),
                features = COALESCE(?, features)
            WHERE tier = ?
            """,
            (
                max_devices,
                daily_req_limit,
                daily_token_limit,
                rpm_limit,
                json.dumps(allowed_models, ensure_ascii=False) if allowed_models is not None else None,
                json.dumps(features, ensure_ascii=False) if features is not None else None,
                tier,
            ),
        )
        db.log_audit(conn, None, "tier_updated", f"tier={tier}")
        return JSONResponse({"ok": True})


async def admin_list_accounts(req: Request):
    require_admin(req)
    q = req.query_params.get("q", "")
    tier = req.query_params.get("tier", "")
    status = req.query_params.get("status", "")
    with db.get_conn() as conn:
        today = db.vn_today_str()
        sql = """
            SELECT a.*,
                   (SELECT COUNT(*) FROM devices d WHERE d.account_id = a.id AND d.revoked_at IS NULL) AS device_count,
                   (SELECT d.app_version FROM devices d WHERE d.account_id = a.id AND d.revoked_at IS NULL ORDER BY d.last_seen_at DESC LIMIT 1) AS latest_app_version,
                   (SELECT d.device_name FROM devices d WHERE d.account_id = a.id AND d.revoked_at IS NULL ORDER BY d.last_seen_at DESC LIMIT 1) AS latest_device_name,
                   COALESCE((SELECT u.req_count FROM usage_daily u WHERE u.account_id = a.id AND u.date_vn = ?), 0) AS reqs_today
            FROM accounts a
            WHERE 1=1
        """
        params: List[Any] = [today]
        if q:
            sql += " AND (a.login_id LIKE ? OR a.display_name LIKE ? OR a.note LIKE ?)"
            like = f"%{q}%"
            params.extend([like, like, like])
        if tier:
            sql += " AND a.tier = ?"
            params.append(tier)
        if status:
            sql += " AND a.status = ?"
            params.append(status)
        sql += " ORDER BY a.created_at DESC LIMIT 200"
        rows = conn.execute(sql, params).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d.pop("password_hash", None)
            out.append(d)
        return JSONResponse(out)


async def admin_create_account(req: Request):
    require_admin(req)
    body = await _read_json(req)
    login_id = _req_str(body, "login_id", min_len=3, max_len=120)
    display_name = _req_str(body, "display_name", default="")
    password = _req_str(body, "password", min_len=8, max_len=128)
    tier = _req_str(body, "tier", default="pro")
    duration_days = _opt_int(body, "duration_days", ge=0, le=3650, default=30)
    org_id = _opt_str(body, "org_id")
    note = _req_str(body, "note", default="")

    with db.get_conn() as conn:
        acc_id = str(uuid.uuid4())
        exp_iso = (
            (db.utc_now() + timedelta(days=duration_days)).isoformat().replace("+00:00", "Z")
            if duration_days and duration_days > 0
            else None
        )
        try:
            conn.execute(
                """
                INSERT INTO accounts (id, login_id, display_name, password_hash, tier, status, org_id, expires_at, note, created_at)
                VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
                """,
                (
                    acc_id,
                    login_id.strip(),
                    display_name.strip() or login_id.strip(),
                    db.hash_password(password),
                    tier,
                    org_id,
                    exp_iso,
                    note,
                    db.utc_now_iso(),
                ),
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Không tạo được tài khoản: {exc}")
        db.log_audit(conn, acc_id, "account_created", f"login={login_id} tier={tier}")
        return JSONResponse({"ok": True, "id": acc_id, "expires_at": exp_iso})


async def admin_patch_account(req: Request):
    require_admin(req)
    account_id = req.path_params["account_id"]
    body = await _read_json(req)
    tier = _opt_str(body, "tier")
    status = _opt_str(body, "status")
    extend_days = _opt_int(body, "extend_days", ge=1, le=3650)
    expires_at = _opt_str(body, "expires_at")
    note = _opt_str(body, "note")
    override_json = body.get("override_json")

    with db.get_conn() as conn:
        acc = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if not acc:
            raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản")

        next_exp = expires_at
        if extend_days:
            base = db.utc_now()
            if acc["expires_at"]:
                try:
                    cur = db.datetime.fromisoformat(acc["expires_at"].replace("Z", "+00:00"))
                    if cur > base:
                        base = cur
                except Exception:
                    pass
            next_exp = (base + timedelta(days=extend_days)).isoformat().replace("+00:00", "Z")

        next_status = status
        if extend_days and acc["status"] == "expired" and not next_status:
            next_status = "active"

        conn.execute(
            """
            UPDATE accounts SET
                tier = COALESCE(?, tier),
                status = COALESCE(?, status),
                expires_at = COALESCE(?, expires_at),
                note = COALESCE(?, note),
                override_json = COALESCE(?, override_json)
            WHERE id = ?
            """,
            (
                tier,
                next_status,
                next_exp,
                note,
                json.dumps(override_json, ensure_ascii=False) if override_json is not None else None,
                account_id,
            ),
        )
        db.log_audit(conn, account_id, "account_updated", f"tier={tier} status={next_status} extend={extend_days}")
        return JSONResponse({"ok": True, "expires_at": next_exp or acc["expires_at"]})


async def admin_list_devices(req: Request):
    require_admin(req)
    account_id = req.path_params["account_id"]
    with db.get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM devices WHERE account_id = ? ORDER BY last_seen_at DESC",
            (account_id,),
        ).fetchall()
        return JSONResponse([dict(r) for r in rows])


async def admin_revoke_device(req: Request):
    require_admin(req)
    device_id = req.path_params["device_id"]
    with db.get_conn() as conn:
        row = conn.execute("SELECT account_id FROM devices WHERE id = ?", (device_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
        conn.execute("UPDATE devices SET revoked_at = ? WHERE id = ?", (db.utc_now_iso(), device_id))
        db.log_audit(conn, row["account_id"], "device_revoked", f"device_id={device_id}")
        return JSONResponse({"ok": True})


async def admin_list_keys(req: Request):
    require_admin(req)
    with db.get_conn() as conn:
        rows = conn.execute("SELECT * FROM license_keys ORDER BY created_at DESC LIMIT 200").fetchall()
        return JSONResponse([dict(r) for r in rows])


async def admin_generate_keys(req: Request):
    require_admin(req)
    body = await _read_json(req)
    tier = _req_str(body, "tier", default="trial")
    duration_days = _opt_int(body, "duration_days", ge=0, le=3650, default=7)
    count = _opt_int(body, "count", ge=1, le=200, default=5)
    max_uses = _opt_int(body, "max_uses", ge=1, le=500, default=1)
    batch_tag = _req_str(body, "batch_tag", default="public")

    created: List[str] = []
    now = db.utc_now_iso()
    with db.get_conn() as conn:
        tp = conn.execute("SELECT tier FROM tier_policies WHERE tier = ?", (tier,)).fetchone()
        if not tp:
            raise HTTPException(status_code=400, detail="Gói không hợp lệ")
        for _ in range(count):
            raw = db.generate_license_key(tier)
            conn.execute(
                """
                INSERT INTO license_keys (key_hash, key_prefix, tier, duration_days, max_uses, batch_tag, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (db.sha256_hex(raw), raw[:12], tier, duration_days, max_uses, batch_tag, now),
            )
            created.append(raw)
        db.log_audit(conn, None, "keys_batch_created", f"count={count} tier={tier} batch={batch_tag}")
    return JSONResponse({"ok": True, "tier": tier, "duration_days": duration_days, "batch_tag": batch_tag, "keys": created})


async def admin_disable_key(req: Request):
    require_admin(req)
    key_hash = req.path_params["key_hash"]
    with db.get_conn() as conn:
        conn.execute("UPDATE license_keys SET disabled = 1 WHERE key_hash = ?", (key_hash,))
        db.log_audit(conn, None, "key_disabled", f"key_hash={key_hash[:12]}")
        return JSONResponse({"ok": True})


async def get_latest_update(_req: Request):
    manifest_path = UPDATES_DIR / "latest.json"
    if not manifest_path.exists():
        return JSONResponse({"available": False})
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        filename = str(data.get("filename") or "")
        if not filename or not _SAFE_UPDATE_FILENAME_RE.match(filename) or not (UPDATES_DIR / filename).exists():
            return JSONResponse({"available": False})
        return JSONResponse({"available": True, **data})
    except Exception:
        return JSONResponse({"available": False})


async def download_update_file(req: Request):
    filename = req.path_params.get("filename", "")
    if not _SAFE_UPDATE_FILENAME_RE.match(filename):
        raise HTTPException(status_code=400, detail="Tên file cập nhật không hợp lệ")
    target = (UPDATES_DIR / filename).resolve()
    if target.parent != UPDATES_DIR.resolve() or not target.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy gói cập nhật")
    return FileResponse(str(target), media_type="application/zip", filename=filename)


async def admin_publish_update(req: Request):
    require_admin(req)
    version = str(req.query_params.get("version") or req.headers.get("x-update-version") or "").strip()
    if not _SAFE_VERSION_RE.match(version):
        raise HTTPException(status_code=422, detail="Thiếu hoặc sai định dạng version (vd: 0.2.4)")
    min_full_version = str(req.query_params.get("min_full_version") or "0.2.3").strip()
    notes = str(req.query_params.get("notes") or "").strip()[:500]

    body = await req.body()
    if not body or len(body) < 128:
        raise HTTPException(status_code=400, detail="File patch rỗng hoặc quá nhỏ")
    if len(body) > _MAX_UPDATE_BYTES:
        raise HTTPException(status_code=413, detail="File patch vượt quá giới hạn 25MB")
    if body[:2] != b"PK":
        raise HTTPException(status_code=400, detail="File patch phải là định dạng .zip hợp lệ")

    filename = f"teacher-pet-patch-{version}.zip"
    target = UPDATES_DIR / filename
    tmp_target = UPDATES_DIR / f".{filename}.tmp"
    tmp_target.write_bytes(body)
    tmp_target.replace(target)

    sha256 = hashlib.sha256(body).hexdigest()
    manifest = {
        "version": version,
        "filename": filename,
        "download_path": f"/v1/updates/download/{filename}",
        "sha256": sha256,
        "size": len(body),
        "min_full_version": min_full_version,
        "notes": notes,
        "published_at": db.utc_now_iso(),
    }
    tmp_manifest = UPDATES_DIR / ".latest.json.tmp"
    tmp_manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_manifest.replace(UPDATES_DIR / "latest.json")

    # Prune older patch zips, keep newest 3
    zips = sorted(UPDATES_DIR.glob("teacher-pet-patch-*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old_zip in zips[3:]:
        try:
            old_zip.unlink()
        except Exception:
            pass

    with db.get_conn() as conn:
        db.log_audit(conn, None, "ota_published", f"v={version} size={len(body)} sha256={sha256[:12]}")

    return JSONResponse({"ok": True, **manifest})


async def serve_mac_install_script(req: Request):
    script_path = REPO_ROOT / "scripts" / "install-mac.sh"
    if not script_path.exists():
        raise HTTPException(status_code=404, detail="install-mac.sh not found")
    proto = req.headers.get("x-forwarded-proto") or req.url.scheme or "https"
    host = req.headers.get("x-forwarded-host") or req.headers.get("host") or req.url.netloc
    base_url = f"{proto}://{host}/v1/mac/download"
    content = script_path.read_text(encoding="utf-8")
    content = re.sub(
        r'RELEASE_BASE="\$\{EDUAGENT_RELEASE_BASE:-[^}]+\}"',
        f'RELEASE_BASE="${{EDUAGENT_RELEASE_BASE:-{base_url}}}"',
        content,
        count=1,
    )
    return PlainTextResponse(content, media_type="text/x-shellscript; charset=utf-8")


async def download_mac_archive(req: Request):
    filename = req.path_params.get("filename", "")
    if not _SAFE_MAC_FILENAME_RE.match(filename):
        raise HTTPException(status_code=400, detail="Tên gói macOS không hợp lệ")
    target = (MAC_DIST_DIR / filename).resolve()
    if target.parent != MAC_DIST_DIR.resolve() or not target.exists():
        raise HTTPException(status_code=404, detail=f"Chưa có gói {filename} trên máy chủ")
    return FileResponse(str(target), media_type="application/zip", filename=filename)


async def admin_publish_mac_archive(req: Request):
    require_admin(req)
    arch = str(req.query_params.get("arch") or "").strip().lower()
    if arch not in ("arm64", "x64"):
        raise HTTPException(status_code=422, detail="Thiếu hoặc sai tham số arch (arm64 hoặc x64)")
    filename = f"EduAgent-mac-{arch}.zip"
    target = MAC_DIST_DIR / filename
    tmp_target = MAC_DIST_DIR / f".{filename}.tmp"
    hasher = hashlib.sha256()
    total = 0
    first_two = b""
    try:
        with tmp_target.open("wb") as f:
            async for chunk in req.stream():
                if not chunk:
                    continue
                if len(first_two) < 2:
                    first_two += chunk[: 2 - len(first_two)]
                f.write(chunk)
                hasher.update(chunk)
                total += len(chunk)
        if total < 1024 or first_two != b"PK":
            tmp_target.unlink(missing_ok=True)
            raise HTTPException(status_code=400, detail="File upload phải là gói .zip hợp lệ")
        tmp_target.replace(target)
    except HTTPException:
        raise
    except Exception as exc:
        tmp_target.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"Lưu gói macOS thất bại: {exc}")

    sha256 = hasher.hexdigest()
    with db.get_conn() as conn:
        db.log_audit(conn, None, "mac_bundle_published", f"arch={arch} size={total} sha256={sha256[:12]}")
    return JSONResponse({
        "ok": True,
        "arch": arch,
        "filename": filename,
        "download_path": f"/v1/mac/download/{filename}",
        "install_script": "/install-mac.sh",
        "size": total,
        "sha256": sha256,
    })


async def admin_audit(req: Request):
    require_admin(req)
    with db.get_conn() as conn:
        rows = conn.execute("SELECT * FROM audit_events ORDER BY id DESC LIMIT 120").fetchall()
        return JSONResponse([dict(r) for r in rows])


async def _http_exception_handler(_req: Request, exc: HTTPException):
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)


@asynccontextmanager
async def lifespan(_app: Starlette):
    global _http_client
    db.init_db()
    _get_http_client()
    try:
        yield
    finally:
        if _http_client is not None and not _http_client.is_closed:
            await _http_client.aclose()
            _http_client = None


routes = [
    Route("/health", health, methods=["GET"]),
    Route("/", admin_ui, methods=["GET"]),
    Route("/admin", admin_ui, methods=["GET"]),
    Route("/v1/auth/activate", activate, methods=["POST"]),
    Route("/v1/auth/refresh", refresh, methods=["POST"]),
    Route("/v1/auth/heartbeat", heartbeat, methods=["POST"]),
    Route("/v1/auth/check-run", check_run, methods=["POST"]),
    Route("/v1/auth/refund-run", refund_run, methods=["POST"]),
    Route("/v1/models", list_gateway_models, methods=["GET"]),
    Route("/v1/chat/completions", proxy_chat_completions, methods=["POST"]),
    Route("/install-mac.sh", serve_mac_install_script, methods=["GET"]),
    Route("/v1/mac/download/{filename}", download_mac_archive, methods=["GET"]),
    Route("/admin/api/mac/publish", admin_publish_mac_archive, methods=["POST"]),
    Route("/v1/updates/latest", get_latest_update, methods=["GET"]),
    Route("/v1/updates/download/{filename}", download_update_file, methods=["GET"]),
    Route("/admin/api/updates/publish", admin_publish_update, methods=["POST"]),
    Route("/admin/api/overview", admin_overview, methods=["GET"]),
    Route("/admin/api/upstreams", admin_upstreams, methods=["GET"]),
    Route("/admin/api/tiers", admin_list_tiers, methods=["GET"]),
    Route("/admin/api/tiers/{tier}", admin_update_tier, methods=["PUT"]),
    Route("/admin/api/accounts", admin_list_accounts, methods=["GET"]),
    Route("/admin/api/accounts", admin_create_account, methods=["POST"]),
    Route("/admin/api/accounts/{account_id}", admin_patch_account, methods=["PATCH"]),
    Route("/admin/api/accounts/{account_id}/devices", admin_list_devices, methods=["GET"]),
    Route("/admin/api/devices/{device_id}/revoke", admin_revoke_device, methods=["POST"]),
    Route("/admin/api/keys", admin_list_keys, methods=["GET"]),
    Route("/admin/api/keys/batch", admin_generate_keys, methods=["POST"]),
    Route("/admin/api/keys/{key_hash}/disable", admin_disable_key, methods=["POST"]),
    Route("/admin/api/audit", admin_audit, methods=["GET"]),
    *tutor.build_tutor_routes(require_bearer),
]

app = Starlette(
    routes=routes,
    lifespan=lifespan,
    middleware=[
        Middleware(
            CORSMiddleware,
            allow_origins=["*"],
            allow_credentials=False,
            allow_methods=["*"],
            allow_headers=["*"],
        )
    ],
    exception_handlers={HTTPException: _http_exception_handler},
)


if __name__ == "__main__":
    import uvicorn
    db.init_db()
    print(f"[EduAgent Control Plane] Listening on http://{config.HOST}:{config.PORT}/admin")
    print(f"[EduAgent Control Plane] Admin Key: {config.ADMIN_KEY}")
    uvicorn.run(app, host=config.HOST, port=config.PORT)
