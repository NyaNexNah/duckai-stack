#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

if [ ! -d node_modules ] || [ ! -d node_modules/express ]; then
  echo "[start] installing node dependencies..."
  npm install
fi

if command -v python3 >/dev/null 2>&1; then
  if ! python3 -c "import onnxruntime, PIL, numpy" >/dev/null 2>&1; then
    echo "[start] installing python dependencies for captcha solver..."
    python3 -m pip install -r captcha/requirements.txt
  fi
else
  echo "[start] WARNING: python3 not found; captcha solver will not work" >&2
fi

mkdir -p logs

CAPTCHA_HOST="${CAPTCHA_HOST:-127.0.0.1}"
CAPTCHA_PORT="${CAPTCHA_PORT:-9977}"

echo "[start] captcha solver -> http://${CAPTCHA_HOST}:${CAPTCHA_PORT}"
HOST="$CAPTCHA_HOST" PORT="$CAPTCHA_PORT" node captcha/server.js &
CAP_PID=$!

echo "[start] duck-main -> http://${HOST:-127.0.0.1}:${PORT:-8899}"
node duck-main/server.js &
MAIN_PID=$!

cleanup() {
  echo "[start] shutting down..."
  kill "$CAP_PID" "$MAIN_PID" 2>/dev/null || true
  wait "$CAP_PID" "$MAIN_PID" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

if wait -n "$CAP_PID" "$MAIN_PID"; then
  :
else
  echo "[start] a service exited unexpectedly" >&2
fi
