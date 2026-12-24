#!/usr/bin/env bash
set -e
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

if [ -n "$1" ]; then
  export FARM_CODE="$1"
fi

if [ -z "$FARM_CODE" ]; then
  echo "❌ 缺少 FARM_CODE，请先填入 .env 或执行: ./scripts/start.sh <你的code>"
  exit 1
fi

if [ -f .bot.pid ] && kill -0 "$(cat .bot.pid)" 2>/dev/null; then
  echo "⚠️ 服务已在运行中 (PID: $(cat .bot.pid))"
  exit 0
fi

mkdir -p logs
export PATH="${N_PREFIX:-$HOME/n}/n/versions/node/22.21.1/bin:$PATH"
nohup node index.js >> logs/bot.log 2>&1 &
echo $! > .bot.pid
echo "✅ 已后台启动 (PID: $(cat .bot.pid))，日志: $PROJECT_DIR/logs/bot.log"
