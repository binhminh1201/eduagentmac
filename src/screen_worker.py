# -*- coding: utf-8 -*-
"""
Warm Screen Context Daemon for EduAgent (Skydive-Lite Layer 1).
Runs persistently over NDJSON stdin/stdout using bundled .python-embed:
  - Per-Monitor V2 DPI aware so physical screen pixels == cursor == window rect
  - Lightweight background pixel-diff monitor (0 tokens, <20ms check)
  - Instant Dual-Crop capture:
      1) Full screen JPEG (max 1280px wide) with subtle cursor reticle
      2) 1:1 native-resolution crop around cursor for pinpoint reading
  - Fast Win32 + Office COM structured context (Word / Excel / PowerPoint)
"""
import base64
import ctypes
import io
import json
import os
import subprocess
import sys
import threading
import time

IS_WIN = sys.platform == "win32"
IS_MAC = sys.platform == "darwin"

if IS_WIN:
    import ctypes.wintypes

import numpy as np
from PIL import Image, ImageDraw, ImageGrab

sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)


def _enable_dpi_awareness():
    if not IS_WIN:
        return
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


_enable_dpi_awareness()

_CG = None
_CF = None
if IS_MAC:
    try:
        class _CGPoint(ctypes.Structure):
            _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]

        class _CGSize(ctypes.Structure):
            _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]

        class _CGRect(ctypes.Structure):
            _fields_ = [("origin", _CGPoint), ("size", _CGSize)]

        _CG = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        _CF = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        _CG.CGEventCreate.argtypes = [ctypes.c_void_p]
        _CG.CGEventCreate.restype = ctypes.c_void_p
        _CG.CGEventGetLocation.argtypes = [ctypes.c_void_p]
        _CG.CGEventGetLocation.restype = _CGPoint
        _CG.CGMainDisplayID.argtypes = []
        _CG.CGMainDisplayID.restype = ctypes.c_uint32
        _CG.CGDisplayBounds.argtypes = [ctypes.c_uint32]
        _CG.CGDisplayBounds.restype = _CGRect
        _CF.CFRelease.argtypes = [ctypes.c_void_p]
        _CF.CFRelease.restype = None
    except Exception:
        _CG = None
        _CF = None

_write_lock = threading.Lock()


def emit(obj):
    line = json.dumps(obj, ensure_ascii=False) + "\n"
    with _write_lock:
        sys.stdout.write(line)
        sys.stdout.flush()


def _get_cursor_pos(screen_w: int = 0, screen_h: int = 0):
    if IS_WIN:
        pt = ctypes.wintypes.POINT()
        try:
            ctypes.windll.user32.GetCursorPos(ctypes.byref(pt))
            return int(pt.x), int(pt.y)
        except Exception:
            return 0, 0
    if IS_MAC and _CG is not None:
        ev = None
        try:
            ev = _CG.CGEventCreate(None)
            if not ev:
                return 0, 0
            pt = _CG.CGEventGetLocation(ev)
            x, y = float(pt.x), float(pt.y)
            if screen_w > 0 and screen_h > 0:
                bounds = _CG.CGDisplayBounds(_CG.CGMainDisplayID())
                if bounds.size.width > 0 and bounds.size.height > 0:
                    x *= screen_w / bounds.size.width
                    y *= screen_h / bounds.size.height
            return int(round(x)), int(round(y))
        except Exception:
            return 0, 0
        finally:
            if ev and _CF is not None:
                try:
                    _CF.CFRelease(ev)
                except Exception:
                    pass
    return 0, 0


def _send_win32_key_action(action: str) -> bool:
    """Send lightweight keystrokes to the active foreground window (Win32 / macOS)."""
    if IS_MAC:
        script_map = {
            "slide_next": 'tell application "System Events" to key code 124',
            "slide_prev": 'tell application "System Events" to key code 123',
            "zoom_in": 'tell application "System Events" to keystroke "=" using {command down}',
            "zoom_out": 'tell application "System Events" to keystroke "-" using {command down}',
        }
        cmd = script_map.get(action)
        if not cmd:
            return False
        try:
            res = subprocess.run(["osascript", "-e", cmd], capture_output=True, timeout=0.8)
            return res.returncode == 0
        except Exception:
            return False
    if not IS_WIN:
        return False

    KEYEVENTF_KEYUP = 0x0002
    VK_CONTROL = 0x11
    VK_LEFT = 0x25
    VK_RIGHT = 0x27
    VK_OEM_PLUS = 0xBB
    VK_OEM_MINUS = 0xBD
    u32 = ctypes.windll.user32

    def tap(vk):
        u32.keybd_event(vk, 0, 0, 0)
        time.sleep(0.012)
        u32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)

    def combo(mod, vk):
        u32.keybd_event(mod, 0, 0, 0)
        time.sleep(0.01)
        u32.keybd_event(vk, 0, 0, 0)
        time.sleep(0.012)
        u32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)
        time.sleep(0.01)
        u32.keybd_event(mod, 0, KEYEVENTF_KEYUP, 0)

    try:
        if action == "slide_next":
            tap(VK_RIGHT)
            return True
        if action == "slide_prev":
            tap(VK_LEFT)
            return True
        if action == "zoom_in":
            combo(VK_CONTROL, VK_OEM_PLUS)
            return True
        if action == "zoom_out":
            combo(VK_CONTROL, VK_OEM_MINUS)
            return True
    except Exception:
        return False
    return False


def _get_process_name(pid: int) -> str:
    if not IS_WIN or not pid:
        return ""
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    h = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(512)
        size = ctypes.wintypes.DWORD(512)
        if ctypes.windll.kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value)
    except Exception:
        pass
    finally:
        ctypes.windll.kernel32.CloseHandle(h)
    return ""


def _get_foreground_meta():
    meta = {
        "hwnd": 0,
        "title": "",
        "process": "",
        "rect": [0, 0, 0, 0],
    }
    if IS_MAC:
        try:
            script = (
                'tell application "System Events"\n'
                '  set p to first application process whose frontmost is true\n'
                '  set pname to name of p\n'
                '  set wtitle to ""\n'
                '  try\n'
                '    set wtitle to name of front window of p\n'
                '  end try\n'
                '  return pname & "\n" & wtitle\n'
                'end tell'
            )
            res = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=0.45)
            if res.returncode == 0 and res.stdout:
                lines = res.stdout.splitlines()
                if lines:
                    meta["process"] = lines[0].strip()
                if len(lines) > 1:
                    meta["title"] = lines[1].strip()
        except Exception:
            pass
        return meta
    if not IS_WIN:
        return meta
    try:
        import win32gui
        import win32process

        hwnd = win32gui.GetForegroundWindow()
        if hwnd:
            meta["hwnd"] = int(hwnd)
            meta["title"] = (win32gui.GetWindowText(hwnd) or "").strip()
            try:
                l, t, r, b = win32gui.GetWindowRect(hwnd)
                meta["rect"] = [int(l), int(t), int(r), int(b)]
            except Exception:
                pass
            try:
                _, pid = win32process.GetWindowThreadProcessId(hwnd)
                meta["process"] = _get_process_name(pid)
            except Exception:
                pass
    except Exception:
        pass
    return meta


def _extract_office_com(process_name: str):
    """Best-effort <20ms structured context from active Word / Excel / PowerPoint."""
    if not IS_WIN:
        return None
    proc = (process_name or "").lower()
    if proc not in ("winword.exe", "excel.exe", "powerpnt.exe"):
        return None
    try:
        import pythoncom
        import win32com.client

        pythoncom.CoInitialize()
        try:
            if proc == "winword.exe":
                app = win32com.client.GetActiveObject("Word.Application")
                doc = app.ActiveDocument
                sel = app.Selection
                sel_text = (sel.Text or "").replace("\r", "\n").strip()[:1200]
                para_text = ""
                try:
                    para_text = (sel.Paragraphs(1).Range.Text or "").replace("\r", "\n").strip()[:1200]
                except Exception:
                    pass
                return {
                    "app": "Word",
                    "document": str(doc.Name),
                    "selection": sel_text,
                    "current_paragraph": para_text if para_text != sel_text else "",
                }

            if proc == "excel.exe":
                app = win32com.client.GetActiveObject("Excel.Application")
                wb = app.ActiveWorkbook
                ws = app.ActiveSheet
                cell = app.ActiveCell
                sel = app.Selection
                sel_addr = str(sel.Address) if sel else ""
                preview_rows = []
                try:
                    # Read compact neighborhood around ActiveCell (max 6 rows x 6 cols)
                    r0 = max(1, int(cell.Row) - 2)
                    c0 = max(1, int(cell.Column) - 2)
                    r1 = r0 + 5
                    c1 = c0 + 5
                    vals = ws.Range(ws.Cells(r0, c0), ws.Cells(r1, c1)).Value
                    if isinstance(vals, tuple):
                        for row in vals:
                            if isinstance(row, tuple):
                                line = [("" if v is None else str(v)[:40]) for v in row]
                                if any(line):
                                    preview_rows.append(" | ".join(line))
                except Exception:
                    pass
                return {
                    "app": "Excel",
                    "workbook": str(wb.Name) if wb else "",
                    "sheet": str(ws.Name) if ws else "",
                    "active_cell": str(cell.Address) if cell else "",
                    "cell_value": "" if cell.Value is None else str(cell.Value)[:300],
                    "cell_formula": str(cell.Formula)[:300] if getattr(cell, "Formula", None) else "",
                    "selection": sel_addr,
                    "nearby_grid": "\n".join(preview_rows)[:1200],
                }

            if proc == "powerpnt.exe":
                app = win32com.client.GetActiveObject("PowerPoint.Application")
                pres = app.ActivePresentation
                win = app.ActiveWindow
                slide = win.View.Slide
                texts = []
                for shp in slide.Shapes:
                    try:
                        if shp.HasTextFrame and shp.TextFrame.HasText:
                            t = (shp.TextFrame.TextRange.Text or "").replace("\r", "\n").strip()
                            if t:
                                texts.append(t[:400])
                    except Exception:
                        pass
                return {
                    "app": "PowerPoint",
                    "presentation": str(pres.Name) if pres else "",
                    "slide_index": int(slide.SlideIndex),
                    "slide_text": "\n---\n".join(texts)[:1500],
                }
        finally:
            pythoncom.CoUninitialize()
    except Exception:
        return None
    return None


def _draw_cursor_reticle(img: Image.Image, x: int, y: int, radius: int = 12):
    """Draw a high-contrast non-occluding cursor ring so VLM pinpoints exact cursor target."""
    w, h = img.size
    if x < 0 or y < 0 or x >= w or y >= h:
        return
    draw = ImageDraw.Draw(img)
    r = radius
    # White outer ring + red inner ring + small center dot
    draw.ellipse([x - r - 2, y - r - 2, x + r + 2, y + r + 2], outline=(255, 255, 255), width=2)
    draw.ellipse([x - r, y - r, x + r, y + r], outline=(230, 42, 32), width=2)
    draw.ellipse([x - 2, y - 2, x + 2, y + 2], fill=(230, 42, 32))


def _encode_jpeg_b64(img: Image.Image, quality: int = 78) -> str:
    buf = io.BytesIO()
    if img.mode != "RGB":
        img = img.convert("RGB")
    img.save(buf, format="JPEG", quality=quality, optimize=True)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _compute_thumb_arr(img: Image.Image) -> np.ndarray:
    small = img.resize((160, 90), Image.Resampling.BILINEAR).convert("L")
    return np.asarray(small, dtype=np.int16)


class WarmScreenCache:
    def __init__(self):
        self.lock = threading.Lock()
        self.last_img = None
        self.last_thumb = None
        self.last_ts = 0.0
        self.last_meta = {}
        self.change_count = 0
        self.running = True
        # Disable background polling on macOS to avoid spawning screencapture / TCC prompts every 0.85s
        self.watch_enabled = not IS_MAC

    def start_watcher(self):
        t = threading.Thread(target=self._watch_loop, daemon=True)
        t.start()

    def _watch_loop(self):
        while self.running:
            time.sleep(0.85)
            if not self.watch_enabled:
                continue
            try:
                img = ImageGrab.grab()
                thumb = _compute_thumb_arr(img)
                meta = _get_foreground_meta()
                with self.lock:
                    changed = False
                    if self.last_thumb is None or self.last_thumb.shape != thumb.shape:
                        changed = True
                    else:
                        diff = float(np.mean(np.abs(thumb - self.last_thumb)))
                        if diff > 1.8 or meta.get("hwnd") != self.last_meta.get("hwnd"):
                            changed = True
                    if changed:
                        self.last_img = img
                        self.last_thumb = thumb
                        self.last_meta = meta
                        self.last_ts = time.time()
                        self.change_count += 1
            except Exception:
                pass

    def capture_snapshot(self, fresh: bool = True, include_crop: bool = True, save_path: str = "", max_width: int = 1280, quality: int = 78):
        t0 = time.perf_counter()

        img = None
        meta = None
        from_cache = False

        if not fresh:
            with self.lock:
                if self.last_img is not None and (time.time() - self.last_ts) < 1.5:
                    img = self.last_img.copy()
                    meta = dict(self.last_meta)
                    from_cache = True

        if img is None:
            img = ImageGrab.grab()
            meta = _get_foreground_meta()
            thumb = _compute_thumb_arr(img)
            with self.lock:
                self.last_img = img
                self.last_thumb = thumb
                self.last_meta = meta
                self.last_ts = time.time()

        sw, sh = img.size
        cx, cy = _get_cursor_pos(sw, sh)
        # Optional save clean raw PNG/JPG for OpenCode handoff
        saved_file = ""
        if save_path:
            try:
                os.makedirs(os.path.dirname(save_path), exist_ok=True)
                img.save(save_path)
                saved_file = save_path
            except Exception:
                saved_file = ""

        # Normalized cursor (0..1000) matching Qwen4 native grounding space
        cx_norm = int(round(max(0, min(sw, cx)) * 1000 / max(1, sw)))
        cy_norm = int(round(max(0, min(sh, cy)) * 1000 / max(1, sh)))

        # 1) Full-screen resized JPEG with subtle cursor reticle
        if sw > max_width:
            scale = max_width / float(sw)
            fw = max_width
            fh = max(1, int(round(sh * scale)))
            full_img = img.resize((fw, fh), Image.Resampling.BILINEAR)
        else:
            scale = 1.0
            fw, fh = sw, sh
            full_img = img.copy()

        _draw_cursor_reticle(full_img, int(round(cx * scale)), int(round(cy * scale)), radius=11)
        full_b64 = _encode_jpeg_b64(full_img, quality=quality)

        # 2) 1:1 native-resolution crop around cursor (480x300) for crystal-clear reading
        crop_b64 = ""
        crop_box_norm = None
        if include_crop and sw >= 640 and sh >= 400 and 0 <= cx < sw and 0 <= cy < sh:
            cw, ch = 480, 300
            x1 = max(0, min(sw - cw, cx - cw // 2))
            y1 = max(0, min(sh - ch, cy - ch // 2))
            x2 = min(sw, x1 + cw)
            y2 = min(sh, y1 + ch)
            crop_img = img.crop((x1, y1, x2, y2))
            _draw_cursor_reticle(crop_img, cx - x1, cy - y1, radius=10)
            crop_b64 = _encode_jpeg_b64(crop_img, quality=76)
            crop_box_norm = [
                int(round(x1 * 1000 / sw)),
                int(round(y1 * 1000 / sh)),
                int(round(x2 * 1000 / sw)),
                int(round(y2 * 1000 / sh)),
            ]

        # 3) Fast Office COM structured context (if Word/Excel/PowerPoint active)
        office = _extract_office_com(meta.get("process", ""))

        # Active window rect normalized 0..1000
        wr = meta.get("rect") or [0, 0, sw, sh]
        win_norm = [
            int(round(max(0, min(sw, wr[0])) * 1000 / max(1, sw))),
            int(round(max(0, min(sh, wr[1])) * 1000 / max(1, sh))),
            int(round(max(0, min(sw, wr[2])) * 1000 / max(1, sw))),
            int(round(max(0, min(sh, wr[3])) * 1000 / max(1, sh))),
        ]

        return {
            "ok": True,
            "from_cache": from_cache,
            "capture_ms": int((time.perf_counter() - t0) * 1000),
            "screen": {"w": sw, "h": sh},
            "cursor": {"x": cx, "y": cy, "norm": [cx_norm, cy_norm]},
            "window": {
                "title": meta.get("title", ""),
                "process": meta.get("process", ""),
                "rect_px": wr,
                "rect_norm": win_norm,
            },
            "office": office,
            "full_b64": full_b64,
            "crop_b64": crop_b64,
            "crop_box_norm": crop_box_norm,
            "saved_path": saved_file,
        }


def main():
    cache = WarmScreenCache()
    cache.start_watcher()
    emit({"event": "ready", "engine": "warm-screen-daemon", "dpi_aware": True})

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue

        req_id = req.get("id")
        cmd = req.get("cmd")

        try:
            if cmd == "capture":
                res = cache.capture_snapshot(
                    fresh=bool(req.get("fresh", True)),
                    include_crop=bool(req.get("include_crop", True)),
                    save_path=str(req.get("save_path") or ""),
                    max_width=int(req.get("max_width") or 1280),
                    quality=int(req.get("quality") or 78),
                )
            elif cmd == "save_last":
                save_path = str(req.get("save_path") or "")
                saved = ""
                with cache.lock:
                    img = cache.last_img.copy() if cache.last_img is not None else None
                if img is None:
                    img = ImageGrab.grab()
                if save_path:
                    os.makedirs(os.path.dirname(save_path), exist_ok=True)
                    img.save(save_path)
                    saved = save_path
                res = {"ok": bool(saved), "saved_path": saved}
            elif cmd == "set_watch":
                cache.watch_enabled = bool(req.get("enabled", True))
                res = {"ok": True, "watch_enabled": cache.watch_enabled}
            elif cmd == "send_key":
                ok = _send_win32_key_action(str(req.get("action") or ""))
                res = {"ok": ok}
            elif cmd == "ping":
                res = {"ok": True, "changes": cache.change_count}
            elif cmd == "quit":
                cache.running = False
                emit({"id": req_id, "ok": True})
                break
            else:
                res = {"ok": False, "error": f"Unknown cmd: {cmd}"}
        except Exception as exc:
            res = {"ok": False, "error": str(exc)}

        res["id"] = req_id
        emit(res)


if __name__ == "__main__":
    main()
