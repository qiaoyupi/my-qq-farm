#!/usr/bin/env bash
set -e
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REF_DIR="$PROJECT_DIR/qq-farm-bot-li"
REPO_URL="${1:-https://github.com/muyuewang/qq-farm-bot-li.git}"

if [ -d "$REF_DIR/.git" ]; then
  BRANCH="$(git -C "$REF_DIR" symbolic-ref --short HEAD 2>/dev/null || echo main)"
  git -C "$REF_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$REF_DIR" reset --hard "origin/$BRANCH"
else
  rm -rf "$REF_DIR"
  git clone --depth 1 "$REPO_URL" "$REF_DIR"
fi

PROTO_SRC="$REF_DIR/core/src/proto"
if [ ! -d "$PROTO_SRC" ]; then
  echo "❌ 未找到参考项目 proto 目录: $PROTO_SRC"
  exit 1
fi

mkdir -p "$PROJECT_DIR/proto"
for f in "$PROJECT_DIR/proto"/*.proto; do
  base="$(basename "$f")"
  if [ "$base" = "activity_travel.proto" ]; then
    continue
  fi
  if [ -f "$PROTO_SRC/$base" ]; then
    cp "$PROTO_SRC/$base" "$f"
  fi
done

echo "✅ 已从 qq-farm-bot-li 同步当前使用的 .proto 文件（保留精简版 activity_travel.proto）"
ls -la "$PROJECT_DIR/proto"
