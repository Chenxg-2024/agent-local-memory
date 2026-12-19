#!/bin/sh
# 包内 CLI 入口：优先使用同目录 runtime/<platform>-<arch>/node
HERE=$(cd "$(dirname "$0")" && pwd)
if [ "$(basename "$HERE")" = "scripts" ] && [ -f "$HERE/../programfiles/agent-memory-cross/package.json" ]; then
  HERE="$(cd "$HERE/../programfiles/agent-memory-cross" && pwd)"
fi
OS=$(uname -s | tr '[:upper:]' '[:lower:]')
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
esac
if command -v node >/dev/null 2>&1; then
  NODE=node
elif [ -x "$HERE/runtime/$OS-$ARCH/node" ]; then
  NODE="$HERE/runtime/$OS-$ARCH/node"
else
  echo "[agent-memory] Node.js 22.5+ not found and bundled runtime is missing." >&2
  exit 1
fi
exec "$NODE" "$HERE/engine/cli.mjs" "$@"
