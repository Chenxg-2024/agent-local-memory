// 1.5.0：生成 docs/资产台账.md 全量基线（仓库根扫描，可重放）。
// - 根 AGENTS.md/progress.md、docs、history、scripts、output、programfiles 源码逐文件；
// - 第三方/运行时/模型/归档/临时按 bundle；
// - 台账自身 A-0001；所有条目写变更记录。
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, extname, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSET_COLUMNS, CHANGE_COLUMNS, SELF_LEDGER_NAME, SELF_LEDGER_PATH, validateLedger } from "../engine/asset-ledger.mjs";
import { repoRootOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = repoRootOf(W);
const LEDGER = join(REPO, SELF_LEDGER_PATH);
const now = new Date().toISOString();
const BUNDLE_NAMES = new Set(["node_modules", "runtime", "models", "archive", "logs", ".test-sandbox", "trash"]);
const SKIP_NAMES = new Set([".git", ".test-sandbox"]);
const NEW_ASSETS = new Set([
  "AGENTS.md", "progress.md", "docs/1.5.0-DESIGN.md",
  "docs/superpowers/plans/2026-12-07-1.5.0-governance.md",
  "docs/资产台账.md", "history/progress-1.4.8-20261207.md",
  "programfiles/agent-memory-cross/engine/p0-budget.mjs",
  "programfiles/agent-memory-cross/engine/memory-gate.mjs",
  "programfiles/agent-memory-cross/engine/progress-format.mjs",
  "programfiles/agent-memory-cross/engine/asset-ledger.mjs",
  "programfiles/agent-memory-cross/engine/project-layout.mjs",
  "programfiles/agent-memory-cross/engine/patrol.mjs",
  "programfiles/agent-memory-cross/engine/project-paths.mjs",
  "programfiles/agent-memory-cross/tests/p0-budget.mjs",
  "programfiles/agent-memory-cross/tests/memory-gate.mjs",
  "programfiles/agent-memory-cross/tests/progress-format.mjs",
  "programfiles/agent-memory-cross/tests/asset-ledger.mjs",
  "programfiles/agent-memory-cross/tests/project-layout.mjs",
  "programfiles/agent-memory-cross/tests/patrol.mjs",
  "programfiles/agent-memory-cross/tools/check-layout.mjs",
  "programfiles/agent-memory-cross/tools/check-assets.mjs",
  "programfiles/agent-memory-cross/tools/check-progress-1.5.mjs",
  "programfiles/agent-memory-cross/tools/migrate-progress-1.5.mjs",
  "programfiles/agent-memory-cross/tools/build-asset-baseline-1.5.mjs",
  "scripts/migrate-package-layout-1.5.mjs", "scripts/migrate-docs-scripts-1.5.mjs",
]);

function areaPath(path) {
  return path.replace(/^programfiles\/agent-memory-cross\//, "");
}
function typeOf(path, isDir = false) {
  if (isDir) return "资产包";
  const ext = extname(path).toLowerCase();
  if ([".mjs", ".cjs", ".js", ".ts", ".ps1", ".psm1", ".sh", ".cmd", ".bat"].includes(ext)) return "脚本";
  if ([".md", ".txt"].includes(ext)) return "文档";
  if ([".json", ".jsonc", ".yml", ".yaml", ".toml", ".ini"].includes(ext)) return "配置";
  if ([".zip", ".tgz", ".tar", ".gz", ".7z"].includes(ext)) return "资产包";
  return "数据";
}
function functionOf(path) {
  const a = areaPath(path);
  if (path === "AGENTS.md") return "项目治理入口";
  if (path === "progress.md") return "唯一任务进度事实源";
  if (a === "runtime.json") return "运行时指针（生成物）";
  if (a.startsWith("engine/")) return "引擎模块：" + a;
  if (a.startsWith("tests/")) return "回归测试：" + a;
  if (a.startsWith("tools/")) return "工具脚本：" + a;
  if (a.startsWith("docs/")) return "项目文档：" + a;
  if (a.startsWith("history/")) return "历史归档：" + a;
  if (a.startsWith("gui/")) return "GUI 资源：" + a;
  if (a.startsWith("adapters/")) return "宿主适配：" + a;
  if (a.startsWith("skills/")) return "技能资源：" + a;
  if (path.startsWith("programfiles/")) return "插件源码/程序文件：" + a;
  if (path.startsWith("scripts/")) return "安装/构建脚本：" + a;
  if (path.startsWith("output/")) return "构建产物：" + a;
  if (path === "node_modules" || path.endsWith("/node_modules")) return "第三方依赖 bundle（manifest 校验）";
  if (path === "runtime" || path.endsWith("/runtime")) return "随包运行时 bundle";
  if (path === "models" || path.endsWith("/models")) return "本地模型 bundle";
  if (path.includes("/archive") || path === "history/archive") return "历史归档 bundle";
  if (path.startsWith("trash")) return "临时/待处置 bundle";
  return "项目文件：" + path;
}
function keywordOf(path) {
  const base = basename(path).replace(/\.[^.]+$/, "");
  const parts = path.split("/").slice(0, -1);
  return [base, ...parts].filter(Boolean).slice(0, 4).join(";");
}
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_NAMES.has(name)) continue;
    const full = join(dir, name);
    const rel = relative(REPO, full).replace(/\\/g, "/");
    const st = statSync(full);
    if (st.isDirectory()) {
      if (BUNDLE_NAMES.has(name) || rel === "history/archive" || rel === "trash") {
        out.push({ path: rel, dir: true });
        continue;
      }
      walk(full, out);
    } else {
      out.push({ path: rel, dir: false });
    }
  }
  return out;
}

const scanned = [];
for (const e of readdirSync(REPO, { withFileTypes: true })) {
  if (SKIP_NAMES.has(e.name)) continue;
  const full = join(REPO, e.name);
  if (e.isDirectory()) {
    if (BUNDLE_NAMES.has(e.name) || e.name === "trash") scanned.push({ path: e.name, dir: true });
    else walk(full, scanned);
  } else {
    scanned.push({ path: e.name, dir: false });
  }
}

const files = scanned.filter((x) => x.path !== SELF_LEDGER_PATH).sort((a, b) => a.path.localeCompare(b.path, "en"));
const rows = [{
  "序号": "A-0001",
  "资产名称": SELF_LEDGER_NAME,
  "资产类型": "台账",
  "时间（定稿或创建）": now,
  "更新时间": now,
  "版本": "v1.5.0-baseline",
  "有效性": "生效",
  "内容说明": "本项目全部资产的唯一登记与变更追溯台账",
  "功能作用": "统一登记、校验、查重与删除追溯",
  "关键词命中": "资产;台账;基线;唯一性",
  "位置": SELF_LEDGER_PATH,
  "备注": "台账自身；内容哈希不写自身行，写变更记录/独立 manifest",
}];
const changes = [{
  "时间": now, "序号": "A-0001", "变更类型": "基线登记", "旧版本": "-",
  "新版本": "v1.5.0-baseline", "原因": "1.5.0 全量资产基线；台账自身登记", "操作者/会话": "基线扫描脚本",
}];

let seq = 1;
for (const item of files) {
  seq++;
  const id = "A-" + String(seq).padStart(4, "0");
  const isHistory = item.path.startsWith("history/") || item.path.includes("/archive") || item.path.startsWith("trash/");
  const isTemp = item.path.startsWith("trash") || item.path.includes(".test-sandbox") || item.path.startsWith("output/runtime.json");
  const version = NEW_ASSETS.has(item.path) ? "v1.5.0-dev" : "v1.4.8";
  const validity = isHistory ? "历史归档" : isTemp ? "临时" : "生效";
  rows.push({
    "序号": id,
    "资产名称": item.dir ? "bundle " + item.path : "文件 " + item.path,
    "资产类型": typeOf(item.path, item.dir),
    "时间（定稿或创建）": now,
    "更新时间": now,
    "版本": version,
    "有效性": validity,
    "内容说明": item.dir ? "目录资产包：" + item.path : "项目文件：" + item.path,
    "功能作用": functionOf(item.path),
    "关键词命中": keywordOf(item.path),
    "位置": item.path,
    "备注": NEW_ASSETS.has(item.path) ? "1.5.0 新增/改动" : "1.5.0 基线盘点；旧版本见 history/trash",
  });
  changes.push({
    "时间": now, "序号": id, "变更类型": isHistory ? "归档" : "基线登记", "旧版本": "-",
    "新版本": version, "原因": isHistory ? "1.5.0 基线：历史资产归档" : "1.5.0 全量资产基线",
    "操作者/会话": "基线扫描脚本",
  });
}

function esc(v) {
  return String(v == null ? "" : v).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}
function table(cols, list) {
  return [
    "| " + cols.join(" | ") + " |",
    "|" + cols.map(() => "---").join("|") + "|",
    ...list.map((r) => "| " + cols.map((c) => esc(r[c])).join(" | ") + " |"),
  ].join("\n");
}
const markdown = [
  "# 资产台账", "",
  "> 规则：12 列固定；有效性只允许 生效/待核/已否决待处置/历史归档/临时；序号 A-0001 起永不复用。",
  "> 同资产一条：移动/重命名更新原行，不新建；删除保留原行并改有效性，同时在变更记录标「删除」。",
  "> 位置使用相对项目根的 POSIX 路径；台账自身也必须登记。",
  "> 1.5.0 仓库根基线：根治理文件、docs/history/scripts/output、programfiles 包源码逐文件；第三方/运行时/模型/归档/临时按 bundle。",
  "", table(ASSET_COLUMNS, rows), "", "## 变更记录", "",
  "> 删除：原行有效性改为「已否决待处置」或「历史归档」，此处登记「删除」；原行不得从台账移除。",
  "", table(CHANGE_COLUMNS, changes), "",
].join("\n");

writeFileSync(LEDGER, markdown, "utf8");
const v = validateLedger(markdown);
console.log("ASSET_BASELINE_ROWS=" + rows.length);
console.log("ASSET_BASELINE_CHANGES=" + changes.length);
console.log(v.ok ? "ASSET BASELINE OK" : "ASSET BASELINE FAIL");
for (const e of v.errors.slice(0, 20)) console.log("FAIL  " + e);
process.exit(v.ok ? 0 : 1);
