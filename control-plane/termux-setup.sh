#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

APP_DIR="$HOME/teacher-pet-cp"
echo "[1/4] Updating Termux packages (python, cloudflared, proot, sqlite)..."
yes "" | pkg update -y || true
pkg install -y -o Dpkg::Options::="--force-confold" python python-pip sqlite cloudflared proot || true

echo "[2/4] Installing pure-Python dependencies (zero Rust/C compile)..."
pip install --no-cache-dir "starlette>=0.38.0" "uvicorn>=0.30.0" "httpx>=0.27.0" "PyJWT>=2.9.0"

echo "[3/4] Creating runner scripts in $APP_DIR ..."
mkdir -p "$APP_DIR/data"

cat > "$APP_DIR/start.sh" << 'EOF'
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
APP_DIR="$HOME/teacher-pet-cp"
cd "$APP_DIR"

command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

if [ -f "$APP_DIR/.env" ]; then
  set -a
  source "$APP_DIR/.env"
  set +a
fi

if [ -n "${CF_TUNNEL_TOKEN:-}" ]; then
  pkill -f "cloudflared tunnel" 2>/dev/null || true
  (
    while true; do
      cloudflared tunnel --no-autoupdate run --token "$CF_TUNNEL_TOKEN" >> "$APP_DIR/data/tunnel.log" 2>&1 || true
      sleep 5
    done
  ) &
  echo "[Tunnel] Started cloudflared Named Tunnel watchdog"
elif [ -n "${NGROK_AUTHTOKEN:-}" ] && [ -n "${NGROK_DOMAIN:-}" ]; then
  pkill -f "ngrok http" 2>/dev/null || true
  mkdir -p "$HOME/.config/ngrok"
  cat > "$HOME/.config/ngrok/ngrok.yml" << NGROK_EOF
version: "3"
agent:
  authtoken: $NGROK_AUTHTOKEN
  crl_noverify: true
  dns_resolver_ips:
    - 1.1.1.1
    - 8.8.8.8
NGROK_EOF
  (
    while true; do
      env SSL_CERT_FILE="$PREFIX/etc/tls/cert.pem" \
        "$APP_DIR/bin/ngrok" http --config "$HOME/.config/ngrok/ngrok.yml" --url="$NGROK_DOMAIN" "${TP_PORT:-8787}" --log=stdout >> "$APP_DIR/data/tunnel.log" 2>&1 || true
      sleep 5
    done
  ) &
  echo "[Tunnel] Started ngrok static domain watchdog: https://$NGROK_DOMAIN"
fi

echo "[Control Plane] Starting on port ${TP_PORT:-8787}..."
while true; do
  python "$APP_DIR/app.py" >> "$APP_DIR/data/server.log" 2>&1 || true
  echo "[Control Plane] Exited at $(date), restarting in 3s..." >> "$APP_DIR/data/server.log"
  sleep 3
done
EOF
chmod +x "$APP_DIR/start.sh"

mkdir -p "$HOME/.termux/boot"
cat > "$HOME/.termux/boot/start-teacher-pet.sh" << 'EOF'
#!/data/data/com.termux/files/usr/bin/bash
nohup "$HOME/teacher-pet-cp/start.sh" >/dev/null 2>&1 &
EOF
chmod +x "$HOME/.termux/boot/start-teacher-pet.sh"

echo "[4/4] SETUP_COMPLETE_OK"
pkill -f "teacher-pet-cp/app.py" 2>/dev/null || true
nohup "$APP_DIR/start.sh" >/dev/null 2>&1 &
sleep 3
curl -sS -o /dev/null -w "LOCAL_8787_HTTP:%{http_code}\n" http://127.0.0.1:8787/health || true
curl -sS -o /dev/null -w "LOCAL_ADMIN_HTTP:%{http_code}\n" http://127.0.0.1:8787/admin || true
if [ -f "$APP_DIR/data/.admin_key" ]; then
  echo "ADMIN_KEY:$(cat "$APP_DIR/data/.admin_key")"
fi
