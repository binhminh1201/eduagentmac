#!/usr/bin/env bash
# EduAgent macOS 1-liner installer (free, ad-hoc signed, Gatekeeper-clean via curl + ditto)
# Usage:
#   curl -fsSL https://<YOUR_DOMAIN>/install-mac.sh | bash
# Optional overrides:
#   EDUAGENT_RELEASE_BASE="https://github.com/<owner>/<repo>/releases/latest/download" \
#     curl -fsSL ... | bash

set -euo pipefail

APP_NAME="EduAgent"
APP_BUNDLE="${APP_NAME}.app"
RELEASE_BASE="${EDUAGENT_RELEASE_BASE:-https://github.com/binhminh1201/eduagentmac/releases/download/mac-latest}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[EduAgent] Script này chỉ dành cho macOS." >&2
  exit 1
fi

# Detect real Apple Silicon even if Terminal is running under Rosetta 2
ARCH="x64"
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ] || [ "$(uname -m)" = "arm64" ]; then
  ARCH="arm64"
fi

ARCHIVE_NAME="EduAgent-mac-${ARCH}.zip"
DOWNLOAD_URL="${RELEASE_BASE%/}/${ARCHIVE_NAME}"

# Choose install directory without requiring sudo for Standard macOS accounts
if [ -w "/Applications" ]; then
  INSTALL_DIR="/Applications"
else
  INSTALL_DIR="${HOME}/Applications"
  mkdir -p "${INSTALL_DIR}"
fi
TARGET_APP="${INSTALL_DIR}/${APP_BUNDLE}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/eduagent-install.XXXXXX")"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT

echo "[EduAgent] Chip: macOS ${ARCH} | Thư mục cài: ${INSTALL_DIR}"
echo "[EduAgent] Đang tải ${ARCHIVE_NAME}..."
curl -fSL --retry 3 --retry-delay 2 --connect-timeout 15 --progress-bar \
  -H "ngrok-skip-browser-warning: 1" \
  "${DOWNLOAD_URL}" -o "${TMP_DIR}/${ARCHIVE_NAME}"

echo "[EduAgent] Đang giải nén (ditto - giữ nguyên symlink Electron)..."
mkdir -p "${TMP_DIR}/unpack"
/usr/bin/ditto -xk "${TMP_DIR}/${ARCHIVE_NAME}" "${TMP_DIR}/unpack"

FOUND_APP="$(find "${TMP_DIR}/unpack" -maxdepth 3 -type d -name "${APP_BUNDLE}" | head -n 1)"
if [ -z "${FOUND_APP}" ] || [ ! -d "${FOUND_APP}" ]; then
  echo "[EduAgent] Không tìm thấy ${APP_BUNDLE} trong gói tải về." >&2
  exit 1
fi

# Close running instance cleanly before swap
osascript -e "tell application \"${APP_NAME}\" to quit" >/dev/null 2>&1 || true
sleep 0.6

echo "[EduAgent] Đang cài vào ${TARGET_APP}..."
rm -rf "${TARGET_APP}"
/usr/bin/ditto "${FOUND_APP}" "${TARGET_APP}"

# Ensure bundled CLI binaries have +x
for bin in \
  "${TARGET_APP}/Contents/Resources/opencode/opencode-cli" \
  "${TARGET_APP}/Contents/Resources/opencode/wireproxy" \
  "${TARGET_APP}/Contents/Resources/python/bin/python3" \
  "${TARGET_APP}/Contents/Resources/python/bin/python"; do
  [ -f "${bin}" ] && chmod 755 "${bin}" || true
done

# Strip any extended attributes & verify/repair ad-hoc signature (required on Apple Silicon)
xattr -cr "${TARGET_APP}" 2>/dev/null || true
if ! codesign --verify --deep --strict "${TARGET_APP}" >/dev/null 2>&1; then
  echo "[EduAgent] Đang ký ad-hoc nội bộ cho Apple Silicon..."
  find "${TARGET_APP}/Contents/Resources" -type f \( -name "*.dylib" -o -name "*.so" -o -perm -111 \) 2>/dev/null | while IFS= read -r f; do
    if file -b "${f}" | grep -q "Mach-O"; then
      codesign --force --sign - "${f}" >/dev/null 2>&1 || true
    fi
  done
  codesign --force --deep --sign - "${TARGET_APP}" >/dev/null 2>&1 || true
fi

# Clear any stale ad-hoc ScreenCapture/Keychain entry from older versions before launch
tccutil reset ScreenCapture vn.eduagent.desktop >/dev/null 2>&1 || true
security delete-generic-password -s "EduAgent Safe Storage" >/dev/null 2>&1 || true

echo "[EduAgent] Cài xong. Đang mở ${APP_NAME}..."
open "${TARGET_APP}"
