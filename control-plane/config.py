# -*- coding: utf-8 -*-
import json
import os
import re
import secrets
from pathlib import Path
from typing import Any, Dict, List

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("TP_DATA_DIR", str(BASE_DIR / "data")))
DATA_DIR.mkdir(parents=True, exist_ok=True)

DB_PATH = Path(os.environ.get("TP_DB_PATH", str(DATA_DIR / "control_plane.db")))


def _load_or_create_secret(filename: str, env_var: str, nbytes: int = 32) -> str:
    val = os.environ.get(env_var, "").strip()
    if val:
        return val
    p = DATA_DIR / filename
    if p.exists():
        saved = p.read_text(encoding="utf-8").strip()
        if saved:
            return saved
    token = secrets.token_urlsafe(nbytes)
    p.write_text(token, encoding="utf-8")
    return token


def _split_keys(raw: str) -> List[str]:
    if not raw:
        return []
    return [k.strip() for k in re.split(r"[,;\r\n]+", raw) if k and k.strip()]


JWT_SECRET = _load_or_create_secret(".jwt_secret", "TP_JWT_SECRET", 40)
ADMIN_KEY = _load_or_create_secret(".admin_key", "TP_ADMIN_KEY", 24)

ACCESS_TOKEN_TTL_SEC = int(os.environ.get("TP_ACCESS_TTL_SEC", "900"))       # 15 minutes
REFRESH_TOKEN_TTL_SEC = int(os.environ.get("TP_REFRESH_TTL_SEC", "2592000")) # 30 days

# Legacy single-upstream env vars (still supported)
UPSTREAM_BASE_URL = os.environ.get("TP_UPSTREAM_BASE_URL", "").rstrip("/")
UPSTREAM_API_KEY = os.environ.get("TP_UPSTREAM_API_KEY", "").strip()
UPSTREAM_MODEL = os.environ.get("TP_UPSTREAM_MODEL", "").strip()

# Multi-key rotation env vars tuned for <= 15 users (30 devices):
# 1) TP_GEMINI_KEYS="key1,key2,key3" -> Google AI Studio OpenAI-compatible endpoint (text + vision)
# 2) TP_DEEPSEEK_KEYS or TP_DEEPSEEK_API_KEY="sk-..." -> DeepSeek paid bottom anchor (text + tools, prompt caching)
# 3) TP_UPSTREAM_POOL='[{"name":"...","base_url":"...","api_key":"...","model":"...","supports_vision":true}]'
GEMINI_BASE_URL = os.environ.get(
    "TP_GEMINI_BASE_URL",
    "https://generativelanguage.googleapis.com/v1beta/openai",
).rstrip("/")
GEMINI_MODEL = os.environ.get("TP_GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
GEMINI_VISION_MODEL = os.environ.get("TP_GEMINI_VISION_MODEL", GEMINI_MODEL).strip()

DEEPSEEK_BASE_URL = os.environ.get("TP_DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1").rstrip("/")
DEEPSEEK_MODEL = os.environ.get("TP_DEEPSEEK_MODEL", "deepseek-chat").strip()


def load_upstream_pool() -> List[Dict[str, Any]]:
    """
    Build ordered upstream pool:
      Tier 1: Explicit TP_UPSTREAM_POOL JSON entries (if provided)
      Tier 2: TP_GEMINI_KEYS rotation group (handles both text/tools & vision)
      Tier 3: Legacy TP_UPSTREAM_BASE_URL + TP_UPSTREAM_API_KEY (if provided)
      Tier 4: TP_DEEPSEEK_KEYS / TP_DEEPSEEK_API_KEY paid bottom anchor (text/tools)
    """
    pool: List[Dict[str, Any]] = []

    raw_json = os.environ.get("TP_UPSTREAM_POOL", "").strip()
    if raw_json:
        try:
            parsed = json.loads(raw_json)
            if isinstance(parsed, list):
                for idx, item in enumerate(parsed, start=1):
                    if not isinstance(item, dict) or not item.get("base_url"):
                        continue
                    name = str(item.get("name") or "custom").strip()
                    model = str(item.get("model") or "").strip()
                    pool.append(
                        {
                            "slot_id": f"{name}#{idx}",
                            "tier_group": str(item.get("tier_group") or name),
                            "base_url": str(item["base_url"]).rstrip("/"),
                            "api_key": str(item.get("api_key") or "").strip(),
                            "model": model,
                            "vision_model": str(item.get("vision_model") or model).strip(),
                            "supports_vision": bool(item.get("supports_vision", True)),
                        }
                    )
        except Exception:
            pass

    gemini_keys = _split_keys(os.environ.get("TP_GEMINI_KEYS", ""))
    for idx, key in enumerate(gemini_keys, start=1):
        pool.append(
            {
                "slot_id": f"gemini#{idx}",
                "tier_group": "gemini",
                "base_url": GEMINI_BASE_URL,
                "api_key": key,
                "model": GEMINI_MODEL,
                "vision_model": GEMINI_VISION_MODEL,
                "supports_vision": True,
            }
        )

    fpt_base = os.environ.get("TP_FPT_BASE_URL", "https://token-api.fpt.ai/v1").rstrip("/")
    fpt_vision_keys = _split_keys(os.environ.get("TP_FPT_VISION_KEYS", "") or os.environ.get("TP_FPT_VISION_KEY", ""))
    fpt_vision_model = os.environ.get("TP_FPT_VISION_MODEL", "Qwen4-35B-A3B").strip()
    for idx, key in enumerate(fpt_vision_keys, start=1):
        pool.append(
            {
                "slot_id": f"fpt-vision#{idx}",
                "tier_group": "fpt-vision",
                "base_url": fpt_base,
                "api_key": key,
                "model": fpt_vision_model,
                "vision_model": fpt_vision_model,
                "supports_vision": True,
            }
        )

    fpt_text_keys = _split_keys(os.environ.get("TP_FPT_TEXT_KEYS", "") or os.environ.get("TP_FPT_TEXT_KEY", ""))
    fpt_text_model = os.environ.get("TP_FPT_TEXT_MODEL", "GLM-5.4").strip()
    for idx, key in enumerate(fpt_text_keys, start=1):
        pool.append(
            {
                "slot_id": f"fpt-text#{idx}",
                "tier_group": "fpt-text",
                "base_url": fpt_base,
                "api_key": key,
                "model": fpt_text_model,
                "vision_model": "",
                "supports_vision": False,
            }
        )

    if UPSTREAM_BASE_URL:
        pool.append(
            {
                "slot_id": "legacy#1",
                "tier_group": "legacy",
                "base_url": UPSTREAM_BASE_URL,
                "api_key": UPSTREAM_API_KEY,
                "model": UPSTREAM_MODEL,
                "vision_model": UPSTREAM_MODEL,
                "supports_vision": True,
            }
        )

    deepseek_raw = os.environ.get("TP_DEEPSEEK_KEYS", "") or os.environ.get("TP_DEEPSEEK_API_KEY", "")
    for idx, key in enumerate(_split_keys(deepseek_raw), start=1):
        pool.append(
            {
                "slot_id": f"deepseek#{idx}",
                "tier_group": "deepseek_anchor",
                "base_url": DEEPSEEK_BASE_URL,
                "api_key": key,
                "model": DEEPSEEK_MODEL,
                "vision_model": "",
                "supports_vision": False,
            }
        )

    return pool


MIN_APP_VERSION = os.environ.get("TP_MIN_APP_VERSION", "0.2.0")
GLOBAL_NOTICE = os.environ.get("TP_GLOBAL_NOTICE", "")
HOST = os.environ.get("TP_HOST", "0.0.0.0")
PORT = int(os.environ.get("TP_PORT", "8787"))
