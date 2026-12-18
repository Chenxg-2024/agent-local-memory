#!/bin/sh
# agent-memory: Hermes copy-in installer (no SSH required).
# Run this on the machine (or inside the container) where Hermes lives.
#
#   sh adapters/hermes/install.sh [--hermes-home DIR] [--target DIR] [--data-dir DIR]
#                                 [--category NAME] [--no-skill] [--dry-run]
#
# Defaults:
#   hermes home : /opt/data when it contains skills/, else $HOME/.hermes
#   target      : {hermes-home}/agent-memory
#   data        : {target}/data
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
HERMES_HOME_ARG=""
TARGET_ARG=""
DATA_ARG=""
CATEGORY="productivity"
DO_SKILL=1
DRY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --hermes-home) HERMES_HOME_ARG="$2"; shift 2 ;;
    --target) TARGET_ARG="$2"; shift 2 ;;
    --data-dir) DATA_ARG="$2"; shift 2 ;;
    --category) CATEGORY="$2"; shift 2 ;;
    --no-skill) DO_SKILL=0; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -n "$HERMES_HOME_ARG" ]; then
  HERMES_HOME="$HERMES_HOME_ARG"
elif [ -d /opt/data/skills ]; then
  HERMES_HOME="/opt/data"
elif [ -d "$HOME/.hermes" ]; then
  HERMES_HOME="$HOME/.hermes"
else
  echo "cannot locate Hermes home; pass --hermes-home {dir}" >&2
  exit 1
fi

TARGET="${TARGET_ARG:-$HERMES_HOME/agent-memory}"
DATA="${DATA_ARG:-$TARGET/data}"

echo "package : $ROOT"
echo "hermes  : $HERMES_HOME"
echo "target  : $TARGET"
echo "data    : $DATA"

if [ "$DRY" = "1" ]; then
  echo "[dry-run] would copy engine/, package.json, models/ and write the memory wrapper + skill"
  exit 0
fi

mkdir -p "$TARGET"
cp -R "$ROOT/engine" "$TARGET/"
cp "$ROOT/package.json" "$TARGET/"
if [ -d "$ROOT/models" ]; then
  cp -R "$ROOT/models" "$TARGET/"
fi

cat > "$TARGET/memory" <<EOF
#!/bin/sh
exec node "$TARGET/engine/cli.mjs" "\$@" --project "\${AGENT_MEMORY_PROJECT:-\$PWD}" --data-dir "$DATA"
EOF
chmod +x "$TARGET/memory"

if [ "$DO_SKILL" = "1" ]; then
  SKILL_DIR="$HERMES_HOME/skills/$CATEGORY/agent-local-memory-journal"
  mkdir -p "$SKILL_DIR"
  sed "s|{MEMORY_BIN}|$TARGET/memory|g" "$ROOT/adapters/hermes/SKILL.md" > "$SKILL_DIR/SKILL.md"
  echo "skill   : $SKILL_DIR/SKILL.md"
fi

echo ""
echo "installed. next steps:"
echo "  1) verify      : $TARGET/memory stats"
echo "  2) list banks  : $TARGET/memory import --source hindsight --list-banks"
echo "  3) confirm bank: $TARGET/memory import --source hindsight --bank {id} --dry-run"
echo "  4) import      : $TARGET/memory import --source hindsight --bank {id}"
echo ""
echo "optional MCP registration:"
echo "  hermes mcp add agent-local-memory --command node --args $TARGET/engine/mcp-server.mjs --project \$PWD --data-dir $DATA"