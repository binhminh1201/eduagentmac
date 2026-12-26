# EduAgent — AI Desktop & Classroom Assistant

Adaptive Floating Pet + Multi-Overlay desktop assistant cho giáo viên tiểu học, chạy trên Electron kết hợp **OpenCode Infinite** (model orchestration + tool execution) và **sherpa-onnx Zipformer-30M-VN** (offline Vietnamese STT ~80ms trên CPU).

## Cấu trúc thư mục

```text
D:\teacher-pet\
├── package.json
├── src/
│   ├── main.js              # Electron main process (3 overlay: petWin, popupWin, onscreenWin + Tray + hotkeys)
│   ├── preload.js           # Context-isolated IPC bridge
│   ├── bridge.js            # OpenCode Infinite CLI + SSE bridge + multi-model failover ladder
│   ├── voice-bridge.js      # Node <-> Python persistent voice worker IPC
│   ├── voice_worker.py      # Offline Vietnamese STT (sherpa-onnx Zipformer-30M int8, fallback faster-whisper)
│   └── renderer/            # Giao diện pet, popup, onscreen card, formatter, voice recorder
├── workspace/               # Thư mục làm việc của agent (giáo án, phiếu bài tập)
│   ├── AGENTS.md            # System protocol & nghiệp vụ GDPT 2018 (TT27, CV2345)
│   └── .assistant/
│       ├── user_state.yaml  # Hồ sơ giáo viên, lớp chủ nhiệm, quy tắc rút kinh nghiệm
│       ├── ui_config.json   # Cấu hình ngoại hình Pet (hot-reload)
│       ├── sky_actions.json # Preset hành động kéo-thả file (hot-reload)
│       └── lib/
│           └── primary_office_kit.py  # SDK xuất .docx/.xlsx chuẩn tiểu học
└── .models/
    └── sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/
```

## 3 chế độ hiển thị

1. **Chế độ 1 — On-Screen Card (`Alt + S`):** chụp màn hình hiện tại, gửi Vision model, hiện thẻ trả lời nổi ngay cạnh Pet (`focusable: false`, không cướp focus app nền).
2. **Chế độ 2 — Summary Popup (`Alt + Space` hoặc click Pet):** tóm tắt ngắn gọn kết quả + thanh mở/kéo file thành phẩm + kéo-thả file vào Pet để chạy preset.
3. **Chế độ 3 — OpenCode Infinite (`↗`):** nhảy thẳng sang ứng dụng OpenCode Infinite để xem chi tiết sâu.

## Phím tắt

- `Alt + Space`: mở / đóng Popup
- `Alt + S`: hỏi nhanh nội dung đang mở trên màn hình
- `Alt + V` (hoặc giữ chuột phải vào Pet): ra lệnh bằng giọng nói tiếng Việt offline

## Chạy project

```powershell
cd D:\teacher-pet
npm start
```

Yêu cầu môi trường:
- Node.js + `npm install` (đã cài sẵn `electron`)
- Python 3.11 + `sherpa-onnx`, `numpy`, `python-docx`, `openpyxl`
- OpenCode Infinite đang cài trên máy (`%LOCALAPPDATA%\Programs\OpenCode Infinite Rune\`)
