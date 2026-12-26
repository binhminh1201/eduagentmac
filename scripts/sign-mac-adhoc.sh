#!/usr/bin/env bash
# Inside-out ad-hoc codesign for macOS .app bundle (prevents Apple Silicon SIGKILL on nested Mach-O binaries)
set -euo pipefail

APP_PATH="${1:-}"
if [ -z "${APP_PATH}" ] || [ ! -d "${APP_PATH}" ]; then
  echo "Usage: $0 /path/to/EduAgent.app" >&2
  exit 1
fi

xattr -cr "${APP_PATH}" 2>/dev/null || true

# 1. Sign all nested Mach-O binaries / dylibs / Python .so inside Resources
if [ -d "${APP_PATH}/Contents/Resources" ]; then
  find "${APP_PATH}/Contents/Resources" -type f \( -name "*.dylib" -o -name "*.so" -o -perm -111 \) | while IFS= read -r bin; do
    if file -b "${bin}" | grep -q "Mach-O"; then
      codesign --force --sign - "${bin}" >/dev/null 2>&1 || true
    fi
  done
fi

# 2. Sign Frameworks & Helper apps
if [ -d "${APP_PATH}/Contents/Frameworks" ]; then
  find "${APP_PATH}/Contents/Frameworks" -maxdepth 2 \( -name "*.framework" -o -name "*.app" -o -name "*.dylib" \) | while IFS= read -r item; do
    codesign --force --deep --sign - "${item}" >/dev/null 2>&1 || true
  done
fi

# 3. Sign main .app bundle last
codesign --force --sign - "${APP_PATH}"
codesign --verify --deep --strict "${APP_PATH}"
echo "[sign-mac-adhoc] Verified ad-hoc signature: ${APP_PATH}"
