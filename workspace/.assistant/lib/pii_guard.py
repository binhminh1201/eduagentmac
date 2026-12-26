# -*- coding: utf-8 -*-
"""
pii_guard.py — Local PII masking & unmasking for Vietnamese school spreadsheets and text.
Keeps student phone numbers, citizen IDs (CCCD/CMND), birthdates, parent names, and addresses
strictly on the local machine before sending grade/skill tables to an LLM.
"""
import json
import os
import re
import unicodedata
from datetime import datetime
from typing import Dict, List, Optional, Tuple

PHONE_RX = re.compile(r"(?<!\d)(?:\+?84|0)(?:3|5|7|8|9)\d{8}(?!\d)")
CCCD_RX = re.compile(r"(?<!\d)\d{12}(?!\d)")
EMAIL_RX = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")

NAME_COL_KEYWORDS = ("ho va ten", "ho ten", "ten hoc sinh", "hoc sinh", "full name")
SENSITIVE_COL_KEYWORDS = (
    "sdt", "dien thoai", "so dien thoai", "phone", "zalo",
    "cccd", "cmnd", "dinh danh", "ma hoc sinh", "ma hs",
    "ngay sinh", "dia chi", "cho o", "phu huynh", "ho ten cha", "ho ten me", "email",
)


def _norm(text: str) -> str:
    s = unicodedata.normalize("NFD", str(text or ""))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return s.replace("đ", "d").replace("Đ", "D").lower().strip()


def mask_text_pii(text: str) -> str:
    """Scrub Vietnamese phone numbers, 12-digit CCCD, and emails from raw text."""
    out = PHONE_RX.sub("[DA_CHE_SDT]", str(text or ""))
    out = CCCD_RX.sub("[DA_CHE_CCCD]", out)
    out = EMAIL_RX.sub("[DA_CHE_EMAIL]", out)
    return out


def deliverable_path(workspace_dir: str, title: str, ext: str = ".docx", sub_folder: str = "") -> str:
    """Build a clean, non-overwriting deliverable path inside 02_Thanh_Pham/."""
    out_dir = os.path.join(workspace_dir, "02_Thanh_Pham", sub_folder) if sub_folder else os.path.join(workspace_dir, "02_Thanh_Pham")
    os.makedirs(out_dir, exist_ok=True)
    safe = re.sub(r'[<>:"/\\|?*]+', " ", title).strip()
    safe = re.sub(r"\s+", "_", safe)[:64] or "Thanh_pham"
    if not ext.startswith("."):
        ext = "." + ext
    date_tag = datetime.now().strftime("%d-%m")
    candidate = os.path.join(out_dir, f"{safe}_{date_tag}{ext}")
    if os.path.exists(candidate):
        stamp = datetime.now().strftime("%H%M%S")
        candidate = os.path.join(out_dir, f"{safe}_{date_tag}_{stamp}{ext}")
    return candidate


def mask_excel_pii(input_xlsx: str, map_out_json: str, sheet_name: Optional[str] = None) -> Dict:
    """
    Read an Excel roster/gradebook locally, mask student names -> HS_01, HS_02... and hide
    phone/CCCD/address/parent columns. Returns safe rows ready for LLM remarks generation.
    """
    import openpyxl

    wb = openpyxl.load_workbook(input_xlsx, data_only=True)
    ws = wb[sheet_name] if (sheet_name and sheet_name in wb.sheetnames) else wb.active

    # Locate header row (first row with >= 2 non-empty cells containing a name or score keyword)
    header_row_idx = 1
    headers: List[str] = []
    for r_idx in range(1, min(15, ws.max_row + 1)):
        vals = [str(ws.cell(r_idx, c).value or "").strip() for c in range(1, ws.max_column + 1)]
        joined = " ".join(_norm(v) for v in vals if v)
        if sum(1 for v in vals if v) >= 2 and any(k in joined for k in ("ho va ten", "ho ten", "diem", "nhan xet", "stt")):
            header_row_idx = r_idx
            headers = vals
            break
    if not headers:
        headers = [str(ws.cell(1, c).value or f"Col{c}").strip() for c in range(1, ws.max_column + 1)]

    name_col: Optional[int] = None
    hidden_cols = set()
    for idx, h in enumerate(headers):
        nh = _norm(h)
        if name_col is None and any(k in nh for k in NAME_COL_KEYWORDS):
            name_col = idx
        elif any(k in nh for k in SENSITIVE_COL_KEYWORDS):
            hidden_cols.add(idx)

    mapping: Dict[str, Dict] = {}
    safe_rows: List[Dict] = []
    seq = 0

    for r_idx in range(header_row_idx + 1, ws.max_row + 1):
        row_vals = [ws.cell(r_idx, c).value for c in range(1, len(headers) + 1)]
        if not any(v is not None and str(v).strip() != "" for v in row_vals):
            continue
        seq += 1
        token = f"HS_{seq:02d}"
        orig_name = str(row_vals[name_col]).strip() if (name_col is not None and row_vals[name_col] is not None) else ""
        mapping[token] = {"row": r_idx, "name": orig_name}

        safe_item = {"id": token}
        for c_idx, val in enumerate(row_vals):
            if c_idx == name_col or c_idx in hidden_cols:
                continue
            col_label = headers[c_idx] or f"Col{c_idx + 1}"
            if val is not None and str(val).strip() != "":
                safe_item[col_label] = mask_text_pii(str(val).strip()) if isinstance(val, str) else val
        safe_rows.append(safe_item)

    os.makedirs(os.path.dirname(os.path.abspath(map_out_json)), exist_ok=True)
    with open(map_out_json, "w", encoding="utf-8") as f:
        json.dump(
            {
                "source": os.path.abspath(input_xlsx),
                "sheet": ws.title,
                "header_row": header_row_idx,
                "hidden_columns": [headers[i] for i in sorted(hidden_cols)],
                "students": mapping,
            },
            f,
            ensure_ascii=False,
            indent=2,
        )

    return {
        "ok": True,
        "sheet": ws.title,
        "student_count": len(safe_rows),
        "hidden_columns": [headers[i] for i in sorted(hidden_cols)],
        "rows": safe_rows,
    }


def unmask_excel_remarks(
    input_xlsx: str,
    map_json: str,
    remarks_by_id: Dict[str, str],
    output_xlsx: str,
    target_col_header: str = "Nhận xét",
) -> str:
    """
    Write LLM-generated remarks (keyed by HS_01, HS_02...) back into a fresh copy of input_xlsx,
    preserving 100% of original formatting, formulas, and private columns without touching the source.
    """
    import openpyxl

    with open(map_json, "r", encoding="utf-8") as f:
        meta = json.load(f)

    wb = openpyxl.load_workbook(input_xlsx)
    ws = wb[meta["sheet"]] if meta.get("sheet") in wb.sheetnames else wb.active
    header_row = int(meta.get("header_row", 1))

    target_col = None
    norm_target = _norm(target_col_header)
    for c in range(1, ws.max_column + 1):
        val = _norm(ws.cell(header_row, c).value or "")
        if norm_target in val or "nhan xet" in val:
            target_col = c
            break
    if target_col is None:
        target_col = ws.max_column + 1
        ws.cell(header_row, target_col, target_col_header)

    for token, info in (meta.get("students") or {}).items():
        if token in remarks_by_id:
            ws.cell(int(info["row"]), target_col, str(remarks_by_id[token]))

    os.makedirs(os.path.dirname(os.path.abspath(output_xlsx)), exist_ok=True)
    wb.save(output_xlsx)
    return output_xlsx
