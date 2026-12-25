#!/usr/bin/env bash
# agent-memory Linux/macOS 安装器（版本从 project-meta.json 读取）
# 用法: sh install.sh [--target all|opencode|codex|workbuddy|pi|loomy|hermes]
#                     [--yes|--wizard-defaults] [--upgrade-only] [--with-mcp]
#                     [--loomy-root dir]
#                     [--allow-running-host] [--no-gui-restart] [--dry-run]
set -euo pipefail

PKG="$(cd "$(dirname "$0")" && pwd)"
# 1.5.0：安装脚本在仓库 scripts/，包根在 programfiles/agent-memory-cross；复制进包内则用自身。
if [ "$(basename "$PKG")" = "scripts" ] && [ -f "$PKG/../programfiles/agent-memory-cross/package.json" ]; then
  PKG="$(cd "$PKG/../programfiles/agent-memory-cross" && pwd)"
fi
HOME_DIR="${HOME}"
DATA_DIR="${AGENT_MEMORY_DATA:-$HOME_DIR/.agent-memory}"
RUNTIME="${AGENT_MEMORY_RUNTIME:-$HOME_DIR/.config/agent-local-memory/runtime}"
TARGET=""
LOOMY_ROOT="${LOOMY_ROOT:-}"
ASSUME_YES=0
UPGRADE_ONLY=0
WITH_MCP=0
USE_BUNDLED_NODE=0
# 1.4.8 整改（D1）：代理补丁相关变量与开关已移除。
NO_GUI_RESTART=0
DRY_RUN=0
OK=0
WARN=0
RUNTIME_EXISTED=0
RUNTIME_TOUCHED=0
RUNTIME_COMMITTED=0
ROLLBACK_DONE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --target=*) TARGET="${1#*=}"; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --wizard-defaults) ASSUME_YES=1; shift ;;
    --upgrade-only) UPGRADE_ONLY=1; shift ;;
    --with-mcp) WITH_MCP=1; shift ;;
    --loomy-root) LOOMY_ROOT="${2:-}"; shift 2 ;;
    --loomy-root=*) LOOMY_ROOT="${1#*=}"; shift ;;
    # 1.4.8 整改（D1）：--with-opencode-patch / --with-mcp-fix 已移除
    --allow-running-host) shift ;; # Unix 无文件锁问题，保留参数兼容 Windows
    --no-gui-restart) NO_GUI_RESTART=1; shift ;;
    --bundled-node) USE_BUNDLED_NODE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

ok() { OK=$((OK + 1)); echo "[ ok ] $*"; }
warn() { WARN=$((WARN + 1)); echo "[warn] $*"; }
step() { echo; echo "[step] $*"; }
dry() { echo "[dry ] $*"; }

# 1.5.14-fixed r2（D1/D2）：失败回滚——复制/校验阶段失败时还原升级前运行时备份
# （首次安装则清理半成品运行时）；WAL 失败保留新包（已到提交点语义）。
rollback_runtime() {
  [ "$ROLLBACK_DONE" = "1" ] && return 0
  ROLLBACK_DONE=1
  if [ -n "${BAK:-}" ] && [ -d "$BAK" ] && [ -n "${NODE:-}" ]; then
    if "$NODE" -e 'const fs=require("fs");const [rt,bak]=process.argv.slice(1);fs.rmSync(rt,{recursive:true,force:true});fs.cpSync(bak,rt,{recursive:true});' "$RUNTIME" "$BAK" 2>/dev/null; then
      echo "[warn] 已回滚运行时备份 -> $RUNTIME" >&2
    else
      echo "[warn] 运行时回滚失败，备份保留在 $BAK" >&2
    fi
  elif [ "$RUNTIME_EXISTED" = "0" ] && [ -d "$RUNTIME" ] && [ -n "${NODE:-}" ]; then
    if "$NODE" -e 'const fs=require("fs");fs.rmSync(process.argv[1],{recursive:true,force:true});' "$RUNTIME" 2>/dev/null; then
      echo "[warn] 已回滚（清理首次安装的运行时目录）-> $RUNTIME" >&2
    fi
  fi
}
on_exit() {
  rc=$?
  if [ "$rc" -ne 0 ] && [ "$RUNTIME_TOUCHED" = "1" ] && [ "$RUNTIME_COMMITTED" != "1" ]; then
    rollback_runtime
  fi
}
trap on_exit EXIT

OS_RAW="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$OS_RAW" in
  darwin) PLATFORM="darwin" ;;
  linux) PLATFORM="linux" ;;
  *) echo "不支持的平台: $OS_RAW" >&2; exit 1 ;;
esac
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "不支持的架构: $ARCH_RAW" >&2; exit 1 ;;
esac
PLAT_DIR="$PLATFORM-$ARCH"

# ── Node 选择：1.5.11-fixed 系统 Node ≥22.5 优先，包内 node 兜底 ──
node_supported() {
  "$1" -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=5)?0:1)' >/dev/null 2>&1
}
SYSTEM_NODE="$(command -v node || true)"
USING_SYSTEM_NODE=0
if [ "$USE_BUNDLED_NODE" != "1" ] && [ -n "$SYSTEM_NODE" ] && [ -x "$SYSTEM_NODE" ] && node_supported "$SYSTEM_NODE"; then
  NODE="$SYSTEM_NODE"
  USING_SYSTEM_NODE=1
else
  NODE="$PKG/runtime/$PLAT_DIR/node"
  [ -x "$NODE" ] || { echo "缺少 Node：包内 runtime/$PLAT_DIR/node 不存在，系统也无 Node.js 22.5+" >&2; exit 1; }
fi
NODE_VERSION="$("$NODE" -p 'process.versions.node')"
node_supported "$NODE" || { echo "Node 版本不满足: $NODE_VERSION，需要 22.5.0+" >&2; exit 1; }
if [ "$USING_SYSTEM_NODE" = "1" ]; then echo "[info] 使用系统 Node: $NODE (v$NODE_VERSION)"; else echo "[info] 使用包内 Node: $NODE (v$NODE_VERSION)"; fi

# ── 变更门禁（U-32，强制）：安装前包内自检，失败立即中止 ──
if [ "$DRY_RUN" != "1" ]; then
  echo "[rule] 任何更改/升级/修订/删除：改动前必须跑 tools/change-gate.mjs --quick，完成后必须跑 --full。"
  if ! "$NODE" "$PKG/tools/change-gate.mjs" --package; then
    echo "[fail] 变更门禁未通过，安装中止（U-32）" >&2
    exit 1
  fi
  ok "变更门禁（安装前）通过"
fi
PKG_VERSION=""
RELEASE_LABEL=""
if [ -f "$PKG/project-meta.json" ]; then
  PKG_VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PKG/project-meta.json" | head -n1)
  RELEASE_LABEL=$(sed -n 's/.*"releaseLabel"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PKG/project-meta.json" | head -n1)
fi
[ -n "$PKG_VERSION" ] || { echo "[fail] 无法从 project-meta.json 读取版本，安装中止" >&2; exit 1; }
# 1.5.14-fixed r2（D8）：releaseLabel 用于横幅/版本显示/标记；三段版本比对与 GUI health 仍用 version。
[ -n "$RELEASE_LABEL" ] || RELEASE_LABEL="$PKG_VERSION"
BANNER_VERSION="$RELEASE_LABEL"
[ "$RELEASE_LABEL" = "$PKG_VERSION" ] || BANNER_VERSION="$RELEASE_LABEL（基础 $PKG_VERSION）"
echo "=== agent-memory $BANNER_VERSION 安装器 ==="
echo "平台: $PLAT_DIR"
echo "Node: $("$NODE" -v) ($NODE)"

# 1.5.11：复制前交付预检（installer 模式容忍上次 data-repair-needed）
if [ -f "$PKG/tools/delivery-governance-check.mjs" ]; then
  if ! "$NODE" "$PKG/tools/delivery-governance-check.mjs" --installer --precopy --home "$HOME_DIR"; then
    echo "[fail] 交付预检失败，安装中止（零写盘）" >&2
    exit 1
  fi
  ok "交付预检（复制前）通过"
fi

# ── 目标宿主：--yes/非交互默认 opencode；否则交互选择（回车默认 1=OpenCode 主 agent） ──
if [ -z "$TARGET" ]; then
  if [ "$ASSUME_YES" = "1" ] || [ ! -t 0 ]; then
    TARGET="opencode"
  else
    echo ""
    echo "选择宿主："
    echo "  1) OpenCode（默认）"
    echo "  2) Codex  3) WorkBuddy  4) Pi  5) Loomy  6) Hermes  7) 全部检测到的宿主"
    printf "输入编号 [1]: "
    read -r choice || choice="1"
    case "${choice:-1}" in
      1|"") TARGET="opencode" ;;
      2) TARGET="codex" ;;
      3) TARGET="workbuddy" ;;
      4) TARGET="pi" ;;
      5) TARGET="loomy" ;;
      6) TARGET="hermes" ;;
      7) TARGET="all" ;;
      *) echo "无效编号: $choice" >&2; exit 2 ;;
    esac
  fi
fi
echo "目标: $TARGET"

want() { [ "$TARGET" = "all" ] || [ "$TARGET" = "$1" ]; }

# 1.5.14-fixed r2（D6）：安装前配置预检（只读，DryRun 同样执行）。
# JSON 配置必须可解析且顶层为对象；损坏即 exit 1 且未写盘（hooks:null 等交由安装阶段 HardSkip）。
preflight_json() {
  local label="$1" path="$2"
  [ -f "$path" ] || return 0
  if ! "$NODE" -e 'const fs=require("fs");const p=process.argv[1];try{const j=JSON.parse(fs.readFileSync(p,"utf8"));if(j===null||typeof j!=="object"||Array.isArray(j))throw new Error("顶层不是对象");}catch(e){console.error("[fail] "+process.argv[2]+" 配置预检失败，安装中止（未写盘）："+p+" :: "+e.message);process.exit(1);}' "$path" "$label"; then
    exit 1
  fi
}
if want codex; then preflight_json "Codex" "$HOME_DIR/.codex/hooks.json"; fi
if want workbuddy; then preflight_json "WorkBuddy" "$HOME_DIR/.workbuddy/settings.json"; fi
if want pi; then preflight_json "Pi" "$HOME_DIR/.pi/agent/mcp.json"; fi
if want loomy; then
  # 与 install.ps1 对齐：--loomy-root 指定时只查该根；否则查候选目录的真实配置。
  # 1.5.14-fixed r2（GLM r2 复核 P2-2）：opencode/opencode.json 与根布局 opencode.json 都预检。
  if [ -n "$LOOMY_ROOT" ]; then
    for loomy_rel in "opencode/opencode.json" "opencode.json"; do
      if [ -f "$LOOMY_ROOT/$loomy_rel" ]; then preflight_json "Loomy" "$LOOMY_ROOT/$loomy_rel"; fi
    done
  else
    for loomy_cand in "$HOME_DIR/.local/share/loomy" "$HOME_DIR/.config/loomy-opencode" "$HOME_DIR/.config/loomy"; do
      for loomy_rel in "opencode/opencode.json" "opencode.json"; do
        if [ -f "$loomy_cand/$loomy_rel" ]; then preflight_json "Loomy" "$loomy_cand/$loomy_rel"; fi
      done
    done
  fi
fi
# 1.5.14-fixed r2（D6）：Codex config.toml 仅在 --with-mcp 且目标含 Codex 时查可读（不做严格 TOML 解析）。
if [ "$WITH_MCP" = "1" ] && want codex; then
  CODEX_TOML="$HOME_DIR/.codex/config.toml"
  if [ -f "$CODEX_TOML" ]; then
    if ! "$NODE" -e 'try{require("fs").readFileSync(process.argv[1]);}catch(e){console.error("[fail] Codex 配置预检失败（config.toml 不可读），安装中止（未写盘）："+process.argv[1]+" :: "+e.message);process.exit(1);}' "$CODEX_TOML"; then
      exit 1
    fi
  fi
fi

if [ "$DRY_RUN" = "1" ]; then
  dry "复制 engine/gui/models/node_modules/runtime/tools -> $RUNTIME"
  dry "写入口 memory.sh / start-gui.sh（优先包内 Node）"
  dry "注册宿主: $TARGET"
  dry "P0 检查、孤儿梳理、迁移提示、doctor"
  exit 0
fi

# ── 安装前扫描旧插件；非旧版升级时提示迁移，不自动搬记忆（只读；重复入口清理后移到运行时提交点之后） ──
HAD_RUNTIME=0
[ -f "$RUNTIME/engine/cli.mjs" ] && HAD_RUNTIME=1
[ -d "$RUNTIME" ] && RUNTIME_EXISTED=1
LEGACY_DIRS=""
for d in "$HOME_DIR/.pi/agent/agent-memory" "$HOME_DIR/.config/opencode/plugins/agent-memory" "$HOME_DIR/.workbuddy/agent-memory"; do
  [ -d "$d" ] && LEGACY_DIRS="$LEGACY_DIRS $d"
done
if [ -n "$LEGACY_DIRS" ] && [ "$UPGRADE_ONLY" = "0" ]; then
  warn "检测到旧插件目录:$LEGACY_DIRS"
  warn "这不是旧版本原地升级。旧记忆不会被自动搬运：请先导出，再 memory import。"
fi

# ── 备份现有运行时 ──
# 1.5.14-fixed r2（GLM r2 复核 P2-3）：--upgrade-only 同样先备份（与 Windows 一致），复制/校验失败可回滚。
if [ -d "$RUNTIME" ]; then
  BAK="$RUNTIME.bak-$(date +%Y%m%d%H%M%S)"
  cp -R "$RUNTIME" "$BAK"
  ok "运行时已备份 -> $BAK"
fi
RUNTIME_TOUCHED=1

step "复制运行时"
mkdir -p "$RUNTIME" "$DATA_DIR/bin" "$HOME_DIR/.config/opencode/plugins" "$RUNTIME/runtime"
if [ "$USING_SYSTEM_NODE" = "1" ]; then
  "$NODE" -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({mode:"system",path:process.argv[2],version:process.argv[3],minVersion:"22.5.0",recordedAt:new Date().toISOString()},null,2)+"\n");' "$RUNTIME/runtime/system-node.json" "$NODE" "$NODE_VERSION"
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$NODE" > "$RUNTIME/runtime/node-run.sh"
  chmod +x "$RUNTIME/runtime/node-run.sh"
else
  [ -f "$RUNTIME/runtime/system-node.json" ] && "$NODE" -e 'const fs=require("fs");try{fs.unlinkSync(process.argv[1])}catch{}' "$RUNTIME/runtime/system-node.json"
  printf '#!/bin/sh\nexec "%s/runtime/%s/node" "$@"\n' "$RUNTIME" "$PLAT_DIR" > "$RUNTIME/runtime/node-run.sh"
  chmod +x "$RUNTIME/runtime/node-run.sh"
fi
for item in engine gui models skills adapters tools tests runtime node_modules; do
  [ -d "$PKG/$item" ] || continue
  if [ "$item" = "runtime" ] && [ "$USING_SYSTEM_NODE" = "1" ]; then
    ok "系统 Node 模式：跳过复制包内 runtime"
    continue
  fi
  mkdir -p "$RUNTIME/$item"
  cp -R "$PKG/$item/." "$RUNTIME/$item/"
done
# 1.5.14-fixed r2：源码仓布局的文档在 docs/ 且 README 为版本化终稿，与 ZIP 包根命名不一致；逐项解析来源。
for file in local-memory.ts package.json project-meta.json package-lock.json README.md README.en.md BLUEPRINT.md CHANGELOG.md VERSIONING.md LICENSE memory.cmd memory.sh start-gui.cmd start-gui.sh install.ps1 install.sh install.cmd uninstall.ps1 1.4.8-ACCEPTANCE.md "REVIEW-$PKG_VERSION.md" consistency.json THIRD-PARTY-NOTICES.md SBOM.json; do
  src=""
  if [ -f "$PKG/$file" ]; then
    src="$PKG/$file"
  elif [ -f "$PKG/docs/$file" ]; then
    src="$PKG/docs/$file"
  elif [ "$file" = "README.md" ] && [ -f "$PKG/docs/$PKG_VERSION-README-中文.md" ]; then
    src="$PKG/docs/$PKG_VERSION-README-中文.md"
  elif [ "$file" = "README.en.md" ] && [ -f "$PKG/docs/$PKG_VERSION-README.en.md" ]; then
    src="$PKG/docs/$PKG_VERSION-README.en.md"
  fi
  if [ -n "$src" ]; then cp "$src" "$RUNTIME/$file"; fi
done
# 1.5.14-fixed r2：源码仓 local-memory.ts 只写 dev；运行时根入口兜底注入构建串（包内 repack 已注入则保持不变）。
if [ -f "$RUNTIME/local-memory.ts" ] && grep -q 'PLUGIN_BUILD = "dev"' "$RUNTIME/local-memory.ts"; then
  BUILD_STR="$PKG_VERSION-shard-$(date +%Y%m%d)"
  sed 's/PLUGIN_BUILD = "dev"/PLUGIN_BUILD = "'"$BUILD_STR"'"/' "$RUNTIME/local-memory.ts" > "$RUNTIME/local-memory.ts.tmp" && mv "$RUNTIME/local-memory.ts.tmp" "$RUNTIME/local-memory.ts"
fi
# 1.5.14：docs/PLAN.md 已统一改名为 BLUEPRINT.md；新文档就位时清理运行时旧副本。
if [ -f "$RUNTIME/BLUEPRINT.md" ] && [ -f "$RUNTIME/PLAN.md" ]; then
  rm -f "$RUNTIME/PLAN.md" && ok "已清理旧版运行时 PLAN.md（由 BLUEPRINT.md 取代）"
fi
ok "共享运行时 -> $RUNTIME"

# 1.5.11：包完整性/交付后置校验 -> WAL 数据校验 -> 清 install-state；通过后才写宿主配置
# 1.5.14-fixed r2：复制/校验阶段失败由 EXIT trap 自动回滚备份；WAL 失败保留新包（提交点语义）。
INSTALL_STATE="$DATA_DIR/install-state.json"
if [ -f "$RUNTIME/tools/delivery-governance-check.mjs" ]; then
  if ! "$NODE" "$RUNTIME/tools/delivery-governance-check.mjs" --package "$RUNTIME" --installer; then
    echo "[fail] 交付/包完整性后置校验失败，未写宿主配置" >&2
    exit 1
  fi
  ok "交付校验（复制后）通过"
fi
if [ -f "$RUNTIME/tools/wal-governance-check.mjs" ]; then
  if ! "$NODE" "$RUNTIME/tools/wal-governance-check.mjs" --home "$HOME_DIR" --json > "$DATA_DIR/.wal-check.json" 2>&1; then
    "$NODE" -e '
      const fs=require("fs");
      const p=process.argv[1];
      let reason="wal-governance-check failed";
      try{ reason=fs.readFileSync(process.argv[2],"utf8").slice(0,1200); }catch{}
      fs.writeFileSync(p, JSON.stringify({version:process.argv[3],releaseLabel:process.argv[5],status:"data-repair-needed",reason,at:new Date().toISOString(),runtime:process.argv[4]},null,2));
    ' "$INSTALL_STATE" "$DATA_DIR/.wal-check.json" "$PKG_VERSION" "$RUNTIME" "$RELEASE_LABEL"
    RUNTIME_COMMITTED=1
    echo "[fail] WAL 数据校验失败：新包已保留，未写宿主配置；修复后重跑安装器" >&2
    exit 1
  fi
  if [ -f "$INSTALL_STATE" ]; then
    "$NODE" -e 'const fs=require("fs");try{fs.unlinkSync(process.argv[1])}catch{}' "$INSTALL_STATE"
  fi
  ok "WAL 数据校验通过（install-state 已清理）"
fi
# ── 运行时提交点（GLM r2 复核 P2-4）：WAL 通过即提交，与 Windows InRuntimeInstall=$false 对齐；
# 最终交付校验失败保留新运行时供排查（不回滚），由 change-gate --post-install 兜底 ──
RUNTIME_COMMITTED=1
ok "共享运行时已提交 -> $RUNTIME"
if [ -f "$RUNTIME/tools/delivery-governance-check.mjs" ]; then
  "$NODE" "$RUNTIME/tools/delivery-governance-check.mjs" --installer --home "$HOME_DIR" || { echo "[fail] 最终交付校验失败（新运行时保留、未回滚；请运行 change-gate 排查）" >&2; exit 1; }
fi

# 1.5.14-fixed r2（D2）：重复插件入口清理移到运行时提交点之后（失败时宿主未被改动）。
if [ -d "$HOME_DIR/.config/opencode/plugins" ]; then
  DUPLICATES=$(find "$HOME_DIR/.config/opencode/plugins" -mindepth 2 -maxdepth 2 -name local-memory.ts -type f 2>/dev/null | while read -r f; do
    d=$(dirname "$f")
    [ "$d" = "$RUNTIME" ] && continue
    echo "$d"
  done)
  if [ -n "$DUPLICATES" ]; then
    warn "发现重复插件入口："
    echo "$DUPLICATES" | while read -r d; do echo "       $d"; done
    mkdir -p "$HOME_DIR/.config/opencode/plugins-disabled"
    echo "$DUPLICATES" | while read -r d; do
      dest="$HOME_DIR/.config/opencode/plugins-disabled/$(basename "$d")-$(date +%Y%m%d%H%M%S)"
      if [ "$DRY_RUN" = "1" ]; then dry "停用重复插件 $d -> $dest"
      elif mv "$d" "$dest" 2>/dev/null; then ok "已停用重复插件 -> $dest"
      else warn "重复插件停用失败（可能被占用）: $d"; fi
    done
  fi
fi

step "写入入口（系统 Node 优先 / 包内兜底）"
if [ "$USING_SYSTEM_NODE" = "1" ]; then LAUNCH_NODE="$NODE"; else LAUNCH_NODE="$RUNTIME/runtime/$PLAT_DIR/node"; fi
cat > "$RUNTIME/memory.sh" <<EOF
#!/bin/sh
NODE="$LAUNCH_NODE"
exec "\$NODE" "$RUNTIME/engine/cli.mjs" "\$@"
EOF
cat > "$RUNTIME/start-gui.sh" <<EOF
#!/bin/sh
NODE="$LAUNCH_NODE"
exec "\$NODE" "$RUNTIME/engine/cli.mjs" gui "\$@"
EOF
chmod +x "$RUNTIME/memory.sh" "$RUNTIME/start-gui.sh"
for name in memory mcp-server mcp-http; do
  case "$name" in
    memory) script="engine/cli.mjs" ;;
    mcp-server) script="engine/mcp-server.mjs" ;;
    mcp-http) script="engine/mcp-http.mjs" ;;
  esac
  cat > "$DATA_DIR/bin/$name" <<EOF
#!/bin/sh
NODE="$LAUNCH_NODE"
exec "\$NODE" "$RUNTIME/$script" "\$@"
EOF
done
# 1.5.2：稳定治理入口（薄启动器解析 runtime.json，不依赖 PATH）
cat > "$DATA_DIR/bin/governance" <<EOF
#!/bin/sh
NODE="$LAUNCH_NODE"
exec "\$NODE" "$RUNTIME/skills/project-governance/bin/governance.mjs" "\$@"
EOF
chmod +x "$DATA_DIR/bin/memory" "$DATA_DIR/bin/mcp-server" "$DATA_DIR/bin/mcp-http" "$DATA_DIR/bin/governance"
ok "入口 -> $DATA_DIR/bin（含 governance）"

"$NODE" -e '
const fs=require("fs");
const meta=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const releaseLabel=meta.releaseLabel||meta.version;
fs.writeFileSync(process.argv[2], JSON.stringify({version:meta.version,releaseLabel,path:process.argv[3],platform:process.argv[4],updatedAt:new Date().toISOString()},null,2));
' "$PKG/project-meta.json" "$DATA_DIR/runtime.json" "$RUNTIME" "$PLAT_DIR"
# 1.5.14-fixed r2（D8）：与 Windows 安装器一致，同时刷新 ~/.config/agent-local-memory/runtime.json 指针。
mkdir -p "$HOME_DIR/.config/agent-local-memory"
cp "$DATA_DIR/runtime.json" "$HOME_DIR/.config/agent-local-memory/runtime.json" 2>/dev/null || true
ok "runtime.json -> $DATA_DIR/runtime.json（并同步 ~/.config/agent-local-memory/runtime.json）"

# ── 宿主注册（GLM r2 复核第二轮 P2：--upgrade-only 与 Windows -UpgradeOnly / 菜单“跳过宿主注册”一致，
# 只刷新运行时/入口/指针，不改 OpenCode 软链、Codex/WorkBuddy hook、Pi/Loomy/Hermes 适配器配置） ──
LAUNCHER="$RUNTIME/engine/hook-launcher.mjs"
if [ "$UPGRADE_ONLY" != "0" ]; then
  ok "增量升级（--upgrade-only）：跳过宿主注册（OpenCode 软链 / Codex、WorkBuddy hook / Pi、Loomy、Hermes 适配器）"
else
if want opencode; then
  ln -sfn "$RUNTIME" "$HOME_DIR/.config/opencode/plugins/agent-local-memory" 2>/dev/null || warn "OpenCode 插件软链失败"
  ok "OpenCode 插件 -> $HOME_DIR/.config/opencode/plugins/agent-local-memory"
fi
if want codex; then
  mkdir -p "$HOME_DIR/.codex"
  if "$NODE" "$RUNTIME/tools/add-prompt-hook.mjs" "$HOME_DIR/.codex/hooks.json" codex "$LAUNCHER" "$NODE" >/dev/null 2>&1; then
    ok "Codex hook -> $HOME_DIR/.codex/hooks.json"
  else
    warn "Codex hook 写入失败"
  fi
fi
if want workbuddy; then
  mkdir -p "$HOME_DIR/.workbuddy"
  if "$NODE" "$RUNTIME/tools/add-prompt-hook.mjs" "$HOME_DIR/.workbuddy/settings.json" workbuddy "$LAUNCHER" "$NODE" >/dev/null 2>&1; then
    ok "WorkBuddy hook -> $HOME_DIR/.workbuddy/settings.json"
  else
    warn "WorkBuddy hook 写入失败"
  fi
fi
if want pi; then
  if PATH="$(dirname "$NODE"):$PATH" sh "$RUNTIME/adapters/pi/install.sh" --data-dir "$DATA_DIR" --no-mcp >/dev/null 2>&1; then
    ok "Pi extension -> $HOME_DIR/.pi/agent/extensions/agent-memory.ts"
  else
    warn "Pi 安装失败（可稍后运行 adapters/pi/install.sh）"
  fi
fi
if want loomy; then
  if [ -d "$HOME_DIR/.loomy" ]; then
    warn "Loomy 在 Linux/macOS 未见官方配置路径；跳过"
  else
    echo "[skip] 未检测到 Loomy"
  fi
fi
if want hermes; then
  if [ -d "$HOME_DIR/.hermes" ]; then
    if PATH="$(dirname "$NODE"):$PATH" sh "$RUNTIME/adapters/hermes/install.sh" --hermes-home "$HOME_DIR/.hermes" >/dev/null 2>&1; then
      ok "Hermes -> $HOME_DIR/.hermes"
    else
      warn "Hermes 安装失败"
    fi
  else
    echo "[skip] 未检测到 Hermes"
  fi
fi
fi

# 1.5.11-fixed：系统模式移除旧 runtime node；先扫描已知宿主配置引用。
if [ "$USING_SYSTEM_NODE" = "1" ] && [ -f "$RUNTIME/runtime/$PLAT_DIR/node" ]; then
  REFS=""
  for cf in "$HOME_DIR/.codex/config.toml" "$HOME_DIR/.codex/hooks.json" "$HOME_DIR/.workbuddy/settings.json" "$HOME_DIR/.config/opencode/opencode.json" "$HOME_DIR/.pi/agent/mcp.json"; do
    [ -f "$cf" ] || continue
    if grep -q 'runtime/win32-x64/node.exe\|runtime\\win32-x64\\node.exe' "$cf" 2>/dev/null; then REFS="$REFS $cf"; fi
  done
  if [ -n "$REFS" ]; then
    warn "旧 runtime node 仍被外部配置引用，保留不删:$REFS"
  else
    rm -f "$RUNTIME/runtime/$PLAT_DIR/node"
    ok "已移除重复的 runtime/$PLAT_DIR/node（系统 Node 优先）"
  fi
fi

# ── GUI：打开即用（--no-auth，仅回环；1.5.14-fixed r2：OpenCode 为默认目标，同样启动 GUI） ──
if [ "$NO_GUI_RESTART" = "0" ] && { [ "$TARGET" = "all" ] || [ "$TARGET" = "opencode" ]; }; then
  "$NODE" "$RUNTIME/engine/cli.mjs" gui --no-open --no-auth >/dev/null 2>&1 &
  ok "GUI 已启动（http://127.0.0.1:8784，免凭据，仅回环）"
fi

# ── 验收：P0 / 孤儿 / 迁移 / doctor ──
step "安装验收"
P0_JSON="$("$NODE" "$RUNTIME/engine/cli.mjs" p0-check --json --project "$HOME_DIR" 2>/dev/null || true)"
case "$P0_JSON" in
  *'"ok": true'*|*'"ok":true'*) ok "P0 注入检查通过" ;;
  *) warn "P0 注入检查未通过；尝试 repair-rules"; "$NODE" "$RUNTIME/engine/cli.mjs" repair-rules --project "$HOME_DIR" >/dev/null 2>&1 || true ;;
esac
ORPHAN_JSON="$("$NODE" "$RUNTIME/engine/cli.mjs" orphans --apply --json --project "$HOME_DIR" 2>/dev/null || true)"
case "$ORPHAN_JSON" in
  *'"total": 0'*|*'"total":0'*) ok "孤儿记忆检查通过（0 条）" ;;
  *) warn "孤儿记忆已归入 P5（memory orphans --json 查看）" ;;
esac
MIG_ARGS="--json --project $HOME_DIR"
[ "$HAD_RUNTIME" = "1" ] || MIG_ARGS="$MIG_ARGS --new-install"
MIG_JSON="$("$NODE" "$RUNTIME/engine/cli.mjs" migration-status $MIG_ARGS 2>/dev/null || true)"
case "$MIG_JSON" in
  *'"needsPrompt": true'*|*'"needsPrompt":true'*)
    warn "检测到其他项目/外部记忆源。请先导出旧记忆，再运行："
    echo "       $DATA_DIR/bin/memory import --source all --yes"
    echo "       $DATA_DIR/bin/memory ladder --apply"
    echo "       P4 明细 → P3 要点 → P2 专题 → P1 规律 → P0 铁律；其余归 P5。"
    ;;
  *) ok "迁移检查通过（没有其他项目/外部记忆源）" ;;
esac
if "$NODE" "$RUNTIME/engine/cli.mjs" doctor --project "$HOME_DIR" >/dev/null 2>&1; then
  ok "doctor 体检通过"
else
  warn "doctor 体检未通过（运行 memory doctor 查看）"
fi
# 1.4.8 整改（D1）：代理补丁已移除，安装不再扫描/应用补丁，也不再锁 MCP。

# ── 变更门禁（U-32，强制）：安装后校验版本/构建/技能，失败即中止 ──
if [ "$DRY_RUN" != "1" ]; then
  if "$NODE" "$PKG/tools/change-gate.mjs" --post-install --home "$HOME_DIR" --runtime "$RUNTIME"; then
    ok "变更门禁（安装后）通过"
  else
    echo "[fail] 安装后自检未通过，安装失败（U-32）" >&2
    exit 1
  fi
fi

step "完成"
echo "运行时: $RUNTIME"
echo "指针:   $DATA_DIR/runtime.json"
echo "GUI:    打开后即用；命令行: $RUNTIME/memory.sh gui"
echo "验收:   ok=$OK warn=$WARN"
echo "自检:   $RUNTIME/memory.sh doctor && $RUNTIME/memory.sh p0-check && $RUNTIME/memory.sh cache-standard --agent all"
[ "$WARN" -eq 0 ] || exit 0
