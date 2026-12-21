#!/usr/bin/env bash
set -e
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

NEW_CODE="$1"
if [ -z "$NEW_CODE" ]; then
  echo "用法: ./scripts/update-code.sh <新抓到的code>"
  exit 1
fi

HOST="${HOT_RELOAD_HOST:-localhost}"
PORT="${HOT_RELOAD_PORT:-18080}"
TOKEN="${HOT_RELOAD_TOKEN:-}"
curl -sS -X POST "http://${HOST}:${PORT}/update-code" \
  -H "Content-Type: application/json" \
  -H "x-token: $TOKEN" \
  -d "{\"code\":\"$NEW_CODE\"}"
echo ""
