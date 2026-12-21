#!/usr/bin/env bash
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_DIR"

if [ -f .bot.pid ]; then
  PID=$(cat .bot.pid)
  if kill -0 "$PID" 2>/dev/null; then
    kill -INT "$PID"
    echo "✅ 已发送停止信号 (PID: $PID)"
  else
    echo "ℹ️ 进程已不存在"
  fi
  rm -f .bot.pid
else
  echo "ℹ️ 未找到 .bot.pid，服务未运行"
fi
