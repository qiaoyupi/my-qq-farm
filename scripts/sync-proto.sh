#!/usr/bin/env bash
set -e
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$PROJECT_DIR/.ref-tmp"
REPO_URL="${1:-https://github.com/linguo2625469/qq-farm-bot.git}"

rm -rf "$TMP_DIR"
git clone --depth 1 "$REPO_URL" "$TMP_DIR"

mkdir -p "$PROJECT_DIR/proto" "$PROJECT_DIR/wasm"
find "$TMP_DIR" -name "*.proto" -exec cp {} "$PROJECT_DIR/proto/" \;
find "$TMP_DIR" -name "*.wasm" -exec cp {} "$PROJECT_DIR/wasm/" \;

rm -rf "$TMP_DIR"
echo "✅ 协议文件已同步至 $PROJECT_DIR/proto"
ls -la "$PROJECT_DIR/proto"
ls -la "$PROJECT_DIR/wasm"
