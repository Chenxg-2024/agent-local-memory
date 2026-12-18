#!/bin/sh
# agent-local-memory: Pi 安装器（Linux / macOS）
# 用法：sh install.sh [--data-dir DIR] [--no-mcp] [--no-extension] [--dry-run]
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
PKG=$(cd "$HERE/../.." && pwd)
DATA=""
DO_MCP=1
DO_EXT=1
DRY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir) DATA="$2"; shift 2 ;;
    --no-mcp) DO_MCP=0; shift ;;
    --no-extension) DO_EXT=0; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

PI_HOME="$HOME/.pi/agent"
RUNTIME=""
PTR="$HOME/.config/agent-local-memory/runtime.json"
if [ -f "$PTR" ]; then
  P=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PTR" | head -1)
  if [ -n "$P" ] && [ -f "$P/engine/cli.mjs" ]; then RUNTIME="$P"; fi
fi
if [ -z "$RUNTIME" ]; then
  if [ -d "$HOME/.config/opencode" ]; then
    RUNTIME="$HOME/.config/opencode/plugins/agent-local-memory"
  else
    RUNTIME="$HOME/.config/agent-local-memory/runtime"
  fi
fi
SKILL_DIR="$PI_HOME/skills/agent-local-memory-journal"
EXT_DIR="$PI_HOME/extensions"
EXT_FILE="$EXT_DIR/agent-memory.ts"
CLI="$RUNTIME/engine/cli.mjs"
MCP="$RUNTIME/engine/mcp-server.mjs"

echo "package : $PKG"
echo "pi home : $PI_HOME"
echo "runtime : $RUNTIME"
echo "cli     : $CLI"

if [ "$DRY" = "1" ]; then
  echo "[dry] copy engine/models/node_modules -> $RUNTIME"
  echo "[dry] copy skill -> $SKILL_DIR"
  [ "$DO_EXT" = "1" ] && echo "[dry] write extension -> $EXT_FILE"
  [ "$DO_MCP" = "1" ] && echo "[dry] register MCP -> $MCP"
  exit 0
fi

mkdir -p "$RUNTIME/engine" "$RUNTIME/models" "$RUNTIME/node_modules"
cp -R "$PKG/engine/." "$RUNTIME/engine/"
if [ -d "$PKG/gui" ]; then mkdir -p "$RUNTIME/gui"; cp -R "$PKG/gui/." "$RUNTIME/gui/"; fi
if [ -d "$PKG/models" ]; then cp -R "$PKG/models/." "$RUNTIME/models/"; fi
if [ -d "$PKG/node_modules" ]; then cp -R "$PKG/node_modules/." "$RUNTIME/node_modules/"; fi
cp "$PKG/package.json" "$RUNTIME/package.json"
LEGACY="$PI_HOME/agent-memory"
if [ -d "$LEGACY" ] && [ "$LEGACY" != "$RUNTIME" ]; then
  mv "$LEGACY" "$LEGACY.bak-$(date +%Y%m%d%H%M%S)"
fi
echo "[ ok ] runtime -> $RUNTIME"

mkdir -p "$SKILL_DIR"
NODE_EXE="node"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) NODE_EXE="$RUNTIME/runtime/linux-x64/node" ;;
  Linux-aarch64|Linux-arm64) NODE_EXE="$RUNTIME/runtime/linux-arm64/node" ;;
esac
GOV_ENTRY="$HOME/.agent-memory/bin/governance"
sed -e "s|{包目录}|$RUNTIME|g" -e "s|{RUNTIME}|$RUNTIME|g" -e "s|{NODE}|$NODE_EXE|g" -e "s|{GOVERNANCE}|$GOV_ENTRY|g" "$PKG/skills/agent-local-memory-journal/SKILL.md" > "$SKILL_DIR/SKILL.md"
echo "[ ok ] skill -> $SKILL_DIR"

# 便携入口：skill 只引用 ~/.agent-memory/bin，不写死运行时路径
BIN="$HOME/.agent-memory/bin"
mkdir -p "$BIN"
cat > "$BIN/memory" <<EOF
#!/bin/sh
exec node "$RUNTIME/engine/cli.mjs" "\$@"
EOF
cat > "$BIN/mcp-server" <<EOF
#!/bin/sh
exec node "$RUNTIME/engine/mcp-server.mjs" "\$@"
EOF
cat > "$BIN/mcp-http" <<EOF
#!/bin/sh
exec node "$RUNTIME/engine/mcp-http.mjs" "\$@"
EOF
chmod +x "$BIN/memory" "$BIN/mcp-server" "$BIN/mcp-http"
echo "[ ok ] bin -> $BIN"

if [ "$DO_EXT" = "1" ]; then
  mkdir -p "$EXT_DIR"
  if [ -f "$EXT_FILE" ]; then
    cp "$EXT_FILE" "$EXT_FILE.bak"
    echo "[ ok ] old extension backed up -> $EXT_FILE.bak"
  fi
  sed -e "s|__AGENT_MEMORY_CLI__|$CLI|g" -e "s|__AGENT_MEMORY_DATA__|$DATA|g" \
    "$PKG/adapters/pi/agent-memory.ts" > "$EXT_FILE"
  echo "[ ok ] extension -> $EXT_FILE"
fi

if [ "$DO_MCP" = "1" ]; then
  MCP_DATA="${DATA:-$HOME/.agent-memory}"
  if command -v pi >/dev/null 2>&1; then
    pi mcp remove agent-local-memory >/dev/null 2>&1 || true
    pi mcp add agent-local-memory -- node "$MCP" --agent pi --data-dir "$MCP_DATA"
    echo "[ ok ] MCP -> agent-local-memory ($MCP)"
  else
    echo "[warn] pi not found; later run: pi mcp add agent-local-memory -- node $MCP --agent pi --data-dir $MCP_DATA"
  fi
fi

echo ""
echo "verify: pi mcp list ; pi --mode rpc --no-session -> get_commands"
echo "remove: pi mcp remove agent-local-memory ; delete $SKILL_DIR and $EXT_FILE"