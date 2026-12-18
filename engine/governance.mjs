// 1.5.2 项目治理：三件套生成、校验、六目录归位、变更同步。
// 纯文件操作，不依赖记忆存储；CLI 只做参数包装。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, extname, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { PROGRESS_HEADER } from "./progress-format.mjs";
import { injectProjectHeader, projectIdentity, verifyProjectRoot } from "./project-root.mjs";
import {
  ASSET_COLUMNS,
  CHANGE_COLUMNS,
  VALIDITY,
  renderLedgerTemplate,
  parseLedger,
  validateLedger,
} from "./asset-ledger.mjs";

// 版本单一事实：默认版本从 project-meta.json 读，避免升级后仍用旧硬编码校验 progress 标题。
function readDefaultVersion() {
  try {
    const p = join(dirname(dirname(fileURLToPath(import.meta.url))), "project-meta.json");
    return String(JSON.parse(readFileSync(p, "utf8")).version || "1.5.2");
  } catch {
    return "1.5.2";
  }
}

export const DEFAULT_VERSION = readDefaultVersion();
export const SIX_DIRS = Object.freeze(["docs", "history", "trash", "scripts", "output", "programfiles"]);
export const ROOT_FILES = Object.freeze(["AGENTS.md", "progress.md"]);
export const INFRA_ENTRIES = Object.freeze([".git", ".gitignore", "governance.json"]);

const P0_TEXTS = [
  "决策：严禁越权替用户做决定。涉及到打印更改用户名、密码、邮箱、账号注册、系统初始化、删除文件、访问系统文件、切换模型、一切身份类决策、访问及打印密钥密码、访问及打印系统变量、一切危及系统及账号安全等操作必须由用户本人做出决策；用户出示凭据≠授权你去使用，你要使用必须获得授权；任何登录/注册/设置类操作执行前必须先获用户当轮明确同意。",
  "任务完整性：每次任务必须一次做完，不能留尾巴：代码、安装、宿主配置、真实数据验证、文档等相关文件必须全部完成并验证后才可汇报完成；未完成不得说“已完成”，也不得把收尾留给用户。",
  "项目治理：根只允许 AGENTS.md、progress.md 与 docs、history、trash、scripts、output、programfiles 六目录；AGENTS.md 唯一入口，progress.md 唯一进度，docs/资产台账.md 唯一资产登记。任何新建、导入、迁移、整顿、删除文件或目录，必须同一轮按序完成：① 先冻结变更前后的文件清单，以文件系统为准，不靠记忆；② 按六目录归位；③ 逐文件登记台账，第三方/生成物/归档可按 bundle，但 bundle 必须写明覆盖范围；④ 运行 governance check 的覆盖率校验，missing=0、ghost=0；⑤ 更新 progress.md。覆盖率未通过，不得写 pass、不得称完成、不得交付；未登记的文件视为不存在，不得引用、打包或部署。同功能只保留当前版本，旧版本必须归档到 history；未归档视为未完成。",
  "记忆边界与写入三问：禁止把任务进度、待拍板事项、完成度、单个资产路径/脚本位置、临时状态、文件内容、日志、日期、agent 名或可变配置写入记忆。任何持久记忆写入前，必须逐条回答并记录三问：Q1 下次新开对话没有它，AI 会做错吗？Q2 这件事从现有文件、文档或系统里完全一点都查不到吗？Q3 三十天后，这个信息还成立吗？三问全为“是”才允许写入；任一为“否”必须拒绝并说明原因。唯一例外：每个项目可存一条治理指针（AGENTS.md、progress.md、docs/资产台账.md 的位置），不得存具体资产路径。",
];

export function renderAgents(version = DEFAULT_VERSION) {
  return [
    "# AGENTS.md（项目治理入口）",
    "",
    `> ${version} 治理入口。根目录只允许本文件与 \`progress.md\`；其余资产按六目录归档。`,
    "",
    "## 必读顺序",
    "",
    "1. 本文件。",
    "2. 根 `progress.md`（唯一任务进度事实源）。",
    "3. `docs/资产台账.md`（全部资产登记与变更记录）。",
    "4. `docs/` 下与本任务相关的约束/设计文档。",
    "",
    "## 四条 P0",
    "",
    ...P0_TEXTS.map((text) => "- " + text),
    "",
    "## 项目边界",
    "",
    "- 本文件只治理本项目根内资产；不读取、不修改父项目或其他项目的治理文件与台账。",
    "- 父项目只登记本项目的“子项目指针”，不登记本项目内部文件。",
    "- 跨项目操作先停下问用户，不擅自合并、移动、覆盖。",
    "",
    "## 目录",
    "",
    "- `history/`：历史版本、旧文档、旧包。",
    "- `trash/`：无用/待删/已否决资产。",
    "- `scripts/`：安装、构建、检查、迁移、工具脚本。",
    "- `docs/`：约束、设计、资产台账、progress-detail、评审、说明。",
    "- `output/`：构建产物、导出、报告、最终 zip。",
    "- `programfiles/`：项目基础/原始文件、插件源码包、第三方运行时 bundle。",
    "",
    "## 禁止",
    "",
    "- 不新建重复或功能相同的脚本、文档、进度；创建前先查 `docs/资产台账.md`。",
    "- 不把进度、待拍板、资产路径、临时状态写入记忆。",
    "- 不把根目录当工作区堆放文件。",
    "- 不跳过检查、不伪造证据、不把预筛结果当最终结论。",
    "",
  ].join("\n");
}

export function renderProgress(project, version = DEFAULT_VERSION, baseline = {}) {
  const name = String(project || "").trim();
  const basis = String(baseline.file || "docs/PLAN.md").trim();
  const hash = String(baseline.hash || "").trim();
  return [
    `# ${name || "项目"} ${version} 任务分解总表（V7 · 分类管理 + 子主题合并 + 15 列）`,
    "",
    "> 规则：每个任务独立验收；五维列（计划/测试/自检/验收/复核）完成打 ✔，严禁 x。",
    "> 未通过→返工→重测，直到通过；证据写入最后一列（截图/日志/变量值）。",
    "> 任务总数见文末统计。",
    "> 唯一进度事实源。每完成一步立即勾销并补记证据。",
    "",
    "<!-- PROGRESS-GUIDE:BEGIN -->",
    '<a id="guide"></a>',
    "## 导读与铁律（progress 自带，防走偏）",
    "",
    "**铁律（只允许两种内容）**",
    "1. 任务行表格：表头固定 `" +
      PROGRESS_HEADER +
      "`；五维（计划/测试/自检/验收/复核）全 ✔ 且过关标准满足才可标「初盘通过标识」= pass，**严禁 x**；未过 → 返工 → 重测。「全过」= 初盘通过标识 pass 或 复盘通过标识 pass。",
    "2. **开工前检测闸门**：开始一条任务前必须先确认检测链齐全，缺什么先补什么，禁止未检测就开始干活。",
    "<!-- PROGRESS-GUIDE:END -->",
    "",
    "## 基线与范围",
    `- 项目：${name}`,
    `- 版本：${version}`,
    `- 手册：${basis}`,
    "- 既有体检：",
    "- 环境事实：",
    `- 基线依据：${basis}`,
    `- 基线哈希：${hash}`,
    "",
    "## A 基线与环境闸门",
    "",
    PROGRESS_HEADER,
    `|${Array.from({ length: 15 }, () => "---").join("|")}|`,
    "",
    "## 统计",
    "- 任务总数：0",
    "- 当前 pass：0",
    "- 返工中：0",
    "- 阻塞：0",
    "",
  ].join("\n");
}

export function classifyPath(input, rootFiles = ROOT_FILES) {
  const raw = String(input == null ? "" : input).trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!raw) return { target: null, reason: "空路径", candidates: [] };
  const base = raw.split("/").pop();
  if (!raw.includes("/") && rootFiles.includes(base)) {
    return { target: ".", reason: "根治理文件", candidates: [] };
  }
  const rules = [
    [/^docs(\/|$)/, "docs", "文档/约束/台账"],
    [/^history(\/|$)/, "history", "历史版本/归档"],
    [/^trash(\/|$)/, "trash", "已否决/待删"],
    [/^scripts(\/|$)/, "scripts", "脚本/工具"],
    [/^output(\/|$)/, "output", "构建产物/报告/zip"],
    [/^programfiles(\/|$)/, "programfiles", "源码包/第三方运行时"],
  ];
  for (const [re, target, reason] of rules) {
    if (re.test(raw)) return { target, reason, candidates: [] };
  }
  const ext = extname(base).toLowerCase();
  const candidates = [];
  if ([".ps1", ".psm1", ".sh", ".bash", ".bat", ".cmd", ".py", ".mjs", ".cjs", ".js", ".ts"].includes(ext)) {
    candidates.push("scripts", "programfiles");
  }
  if ([".zip", ".log", ".html", ".pdf", ".csv", ".xlsx"].includes(ext)) candidates.push("output");
  if ([".md", ".json", ".yml", ".yaml", ".toml"].includes(ext)) candidates.push("docs");
  if (candidates.length === 1) return { target: candidates[0], reason: "按扩展名归类", candidates };
  return {
    target: null,
    reason: candidates.length ? "多个候选目录，需人工决定" : "无法判定目录",
    candidates,
  };
}

function ensureDirs(project) {
  const actions = [];
  for (const dir of SIX_DIRS) {
    const full = join(project, dir);
    if (!existsSync(full)) {
      mkdirSync(full, { recursive: true });
      actions.push("mkdir:" + dir);
    }
  }
  return actions;
}

function readIfExists(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function countRows(markdown) {
  return String(markdown || "")
    .split(/\r?\n/)
    .filter((line) => /^\|\s*T\d+\s*\|/.test(line.trim())).length;
}

function guessAssetType(rel) {
  const ext = extname(rel).toLowerCase();
  if ([".mjs", ".js", ".cjs", ".ts", ".tsx", ".ps1", ".py", ".sh", ".cmd", ".bat"].includes(ext)) return "脚本";
  if ([".json", ".toml", ".yaml", ".yml", ".ini", ".conf"].includes(ext)) return "配置";
  if ([".md", ".txt", ".html", ".pdf"].includes(ext)) return "文档";
  return "数据";
}

export function initProject({ project, name, version = DEFAULT_VERSION, baseline = {}, adopt = false, rootFiles = [] } = {}) {
  const root = String(project || "").trim();
  if (!root) return { ok: false, errors: ["缺少 project"], warnings: [], actions: [], evidence: {} };
  const errors = [];
  const targets = {
    "AGENTS.md": renderAgents(version),
    "progress.md": renderProgress(name || basename(root), version, baseline),
    "docs/资产台账.md": injectProjectHeader(renderLedgerTemplate(), projectIdentity(root)),
  };
  for (const rel of Object.keys(targets)) {
    if (existsSync(join(root, rel))) errors.push("exists:" + rel);
  }
  if (errors.length) return { ok: false, errors, warnings: [], actions: [], evidence: {} };

  // 存量盘点：初始化前先按配置扫描现有文件，输出待登记清单；adopt=true 时自动登记。
  const baseCfg = readGovernanceConfig(root);
  const rf = sanitizeRootFiles(
    [...baseCfg.rootFiles, ...(Array.isArray(rootFiles) ? rootFiles : [])],
    DEFAULT_GOVERNANCE_CONFIG.rootFiles,
  );
  const cfg = { ...baseCfg, rootFiles: rf.rootFiles };
  const preFiles = [];
  for (const d of cfg.roots) walkCoverageFiles(join(root, d), root, preFiles, new Set(cfg.skip));
  for (const f of cfg.rootFiles) if (existsSync(join(root, f))) preFiles.push(f);
  const reserved = new Set(Object.keys(targets));
  const pending = preFiles.filter((f) => !reserved.has(f));

  const actions = ensureDirs(root);
  for (const [rel, content] of Object.entries(targets)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
    actions.push("write:" + rel);
  }
  const configPath = join(root, "governance.json");
  if (!existsSync(configPath)) {
    const config = { ...DEFAULT_GOVERNANCE_CONFIG, rootFiles: cfg.rootFiles };
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf8");
    actions.push("write:governance.json");
  }

  let adopted = 0;
  if (adopt && pending.length) {
    const rows = pending.map((rel, i) => ({
      seq: "A-" + String(4 + i).padStart(4, "0"),
      name: basename(rel),
      type: guessAssetType(rel),
      path: rel,
      version: "v1.0.0",
    }));
    const synced = syncProject({ project: root, change: { add: rows }, version });
    if (!synced.ok) return { ok: false, errors: synced.errors, warnings: [], actions, evidence: { pending } };
    adopted = rows.length;
    actions.push("adopt:" + rows.length);
  }
  return {
    ok: true,
    errors: [],
    warnings: rf.warnings,
    actions,
    evidence: { files: Object.keys(targets), version, pending, adopted, config: cfg },
  };
}

function checkRootLayout(root, cfg, errors) {
  const allowed = new Set([...cfg.rootFiles, ...SIX_DIRS, ...INFRA_ENTRIES]);
  for (const entry of readdirSync(root)) {
    if (!allowed.has(entry)) errors.push("根目录出现未归位项：" + entry);
  }
  for (const dir of SIX_DIRS) {
    if (!existsSync(join(root, dir)) || !statSync(join(root, dir)).isDirectory()) {
      errors.push("缺少六目录：" + dir);
    }
  }
}

function checkAgents(root, errors) {
  const text = readIfExists(join(root, "AGENTS.md"));
  if (text == null) {
    errors.push("缺少 AGENTS.md");
    return;
  }
  for (const key of ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："]) {
    if (!text.includes(key)) errors.push("AGENTS.md 缺少 P0 条款：" + key);
  }
  for (const dir of SIX_DIRS) {
    if (!text.includes("`" + dir + "/`")) errors.push("AGENTS.md 缺少目录说明：" + dir);
  }
}

function checkProgress(root, version, errors) {
  const text = readIfExists(join(root, "progress.md"));
  if (text == null) {
    errors.push("缺少 progress.md");
    return;
  }
  if (version) {
    if (!new RegExp("^# .+ " + version + " 任务分解总表", "m").test(text)) {
      errors.push("progress.md 标题缺少版本号 " + version);
    }
  } else if (!/^# .+ \d+\.\d+\.\d+ 任务分解总表/m.test(text)) {
    errors.push("progress.md 标题缺少版本号");
  }
  if (!text.includes(PROGRESS_HEADER)) errors.push("progress.md 缺少 15 列表头");
  for (const key of ["- 项目：", "- 版本：", "- 手册：", "- 既有体检：", "- 环境事实：", "- 基线依据：", "- 基线哈希："]) {
    if (!text.includes(key)) errors.push("progress.md 缺少基线字段：" + key);
  }
  if (/\|\s*x\s*\|/i.test(text)) errors.push("progress.md 出现禁止的 x");
  const planHash = readIfExists(join(root, "docs", "PLAN.md"));
  if (planHash && /sha256:([0-9a-f]{12,64})/i.test(text)) {
    // 哈希存在即可；与 PLAN 的实际哈希比对由 check-doc-numbers 做。
  }
}

function checkLedger(root, errors) {
  const text = readIfExists(join(root, "docs", "资产台账.md"));
  if (text == null) {
    errors.push("缺少 docs/资产台账.md");
    return;
  }
  const identity = verifyProjectRoot(root, text);
  if (!identity.ok) errors.push(identity.error);
  const result = validateLedger(text);
  if (!result.ok) errors.push(...result.errors);
}

// 覆盖率：文件系统 vs 台账“位置”列。P0 治理条款的完成定义。
// 默认扫描 docs/scripts/programfiles；governance.json 可覆盖 roots/skip/bundles，
// 让不同目录结构的项目复用同一套校验，而不是改源码。
export const DEFAULT_GOVERNANCE_CONFIG = Object.freeze({
  roots: ["docs", "scripts", "programfiles"],
  rootFiles: ["AGENTS.md", "progress.md"],
  skip: ["node_modules", "models", "runtime", ".git", ".test-sandbox", "logs", "archive", "资产台账.json"],
  bundles: ["history", "output", "trash"],
});

const ROOT_FILE_MAX = 20;

function sanitizeRootFiles(list, base) {
  const warnings = [];
  const out = [...base];
  if (!Array.isArray(list)) return { rootFiles: out, warnings };
  for (const item of list.map(String)) {
    const name = item.trim();
    if (!name || out.includes(name)) continue;
    if (/[\\/*?\[\]]/.test(name) || name === "." || name === ".." || name.includes("..")) {
      warnings.push("rootFiles 非法项（只允许纯文件名）：" + name);
      continue;
    }
    if (SIX_DIRS.includes(name) || INFRA_ENTRIES.includes(name)) {
      warnings.push("rootFiles 与目录/基础设施重名：" + name);
      continue;
    }
    if (out.length >= ROOT_FILE_MAX) {
      warnings.push("rootFiles 超过上限 " + ROOT_FILE_MAX + "，已忽略：" + name);
      continue;
    }
    out.push(name);
  }
  return { rootFiles: out, warnings };
}

export function readGovernanceConfig(root) {
  const def = {
    roots: [...DEFAULT_GOVERNANCE_CONFIG.roots],
    rootFiles: [...DEFAULT_GOVERNANCE_CONFIG.rootFiles],
    skip: [...DEFAULT_GOVERNANCE_CONFIG.skip],
    bundles: [...DEFAULT_GOVERNANCE_CONFIG.bundles],
  };
  try {
    const raw = JSON.parse(readIfExists(join(root, "governance.json")) || "{}");
    const rf = sanitizeRootFiles(raw.rootFiles, def.rootFiles);
    return {
      roots: Array.isArray(raw.roots) && raw.roots.length ? raw.roots.map(String) : def.roots,
      rootFiles: rf.rootFiles,
      skip: Array.isArray(raw.skip) ? [...new Set([...def.skip, ...raw.skip.map(String)])] : def.skip,
      bundles: Array.isArray(raw.bundles) ? [...new Set([...def.bundles, ...raw.bundles.map(String)])] : def.bundles,
      warnings: rf.warnings,
    };
  } catch {
    return { ...def, warnings: [] };
  }
}

/** 子项目独立根：三件套齐全。父根扫描遇到时整目录跳过，不登记内部文件。 */
function isIndependentRoot(dir) {
  return (
    existsSync(join(dir, "AGENTS.md")) &&
    existsSync(join(dir, "progress.md")) &&
    existsSync(join(dir, "docs", "资产台账.md"))
  );
}

function walkCoverageFiles(dir, root, acc = [], skip = new Set()) {
  // 1.5.4：子项目三件套齐全时视为独立根，父根不扫描其内部文件。
  if (dir !== root && isIndependentRoot(dir)) return acc;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (skip.has(e.name)) continue;
    if (e.isDirectory()) {
      walkCoverageFiles(p, root, acc, skip);
    } else {
      acc.push(relative(root, p).replace(/\\/g, "/"));
    }
  }
  return acc;
}

function ledgerCoverageRows(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^\|\s*A-\d+\s*\|/.test(line)) continue;
    const cells = line.split("|").map((s) => s.trim());
    rows.push({
      name: cells[2] || "",
      type: cells[3] || "",
      validity: cells[7] || "",
      location: (cells[11] || "").replace(/\\/g, "/"),
    });
  }
  return rows;
}

export function auditCoverage({ project } = {}) {
  const root = String(project || "").trim();
  const text = readIfExists(join(root, "docs", "资产台账.md"));
  if (text == null) return { ok: false, missing: [], ghosts: [], files: 0, error: "缺少 docs/资产台账.md" };
  const cfg = readGovernanceConfig(root);
  const rows = ledgerCoverageRows(text);
  const registered = new Set(rows.map((r) => r.location).filter(Boolean));
  const bundles = [
    ...cfg.bundles,
    ...rows
      .filter((r) => /资产包|bundle/i.test(r.type) || /^bundle\s/i.test(r.name) || r.location.endsWith("/"))
      .map((r) => r.location.replace(/\/$/, "")),
  ].filter(Boolean);
  const covered = (f) => registered.has(f) || bundles.some((b) => f === b || f.startsWith(b + "/"));
  const skip = new Set(cfg.skip);
  const files = [];
  for (const d of cfg.roots) walkCoverageFiles(join(root, d), root, files, skip);
  for (const f of cfg.rootFiles) if (existsSync(join(root, f))) files.push(f);
  const missing = files.filter((f) => !covered(f));
  // 已删除/已归档的资产不要求文件仍存在；只对“生效/待核/临时”查幽灵。
  const ghosts = [...new Set(
    rows
      .filter((r) => r.location && !r.location.includes("<") && !r.location.includes("{"))
      .filter((r) => !/已否决待处置|历史归档/.test(r.validity))
      .map((r) => r.location)
      .filter((p) => !existsSync(join(root, p)) && !bundles.some((b) => p === b || p.startsWith(b + "/"))),
  )];
  return {
    ok: missing.length === 0 && ghosts.length === 0,
    missing,
    ghosts,
    files: files.length,
    fileList: files,
    registered: registered.size,
    bundles: bundles.length,
    config: cfg,
  };
}

function checkCoverage(root, errors) {
  const r = auditCoverage({ project: root });
  if (r.error) {
    errors.push(r.error);
    return;
  }
  if (r.missing.length) {
    errors.push("台账漏登 " + r.missing.length + " 个文件：" + r.missing.slice(0, 12).join(",") + (r.missing.length > 12 ? ",…" : ""));
  }
  if (r.ghosts.length) {
    errors.push("台账幽灵 " + r.ghosts.length + " 项：" + r.ghosts.slice(0, 12).join(","));
  }
}

export function checkProject({ project, version = "", coverage = true } = {}) {
  const root = String(project || "").trim();
  if (!root) return { ok: false, errors: ["缺少 project"], warnings: [], actions: [], evidence: {} };
  const errors = [];
  if (!existsSync(root)) return { ok: false, errors: ["项目目录不存在"], warnings: [], actions: [], evidence: {} };
  const cfg = readGovernanceConfig(root);
  const warnings = [...(cfg.warnings || [])];
  checkRootLayout(root, cfg, errors);
  checkAgents(root, errors);
  checkProgress(root, version, errors);
  checkLedger(root, errors);
  if (coverage) checkCoverage(root, errors);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    actions: [],
    evidence: { project: root, version, coverage, rootEntries: readdirSync(root).sort(), rootFiles: cfg.rootFiles },
  };
}

function splitCells(line) {
  const s = String(line).trim().replace(/^\|/, "").replace(/\|$/, "");
  return s.split("|").map((cell) => cell.trim());
}

function joinCells(cells) {
  return "| " + cells.join(" | ") + " |";
}

function findAssetLineIndex(lines, predicate) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^\|\s*A-\d{4}\s*\|/.test(line)) continue;
    const cells = splitCells(line);
    if (predicate(cells)) return i;
  }
  return -1;
}

function appendChange(lines, change) {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s*变更记录/.test(lines[i].trim())) {
      start = i;
      break;
    }
  }
  if (start < 0) return false;
  let last = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\|/.test(lines[i].trim())) last = i;
    else if (last >= 0 && !/^\|/.test(lines[i].trim()) && lines[i].trim() !== "") break;
  }
  const row = "| " + CHANGE_COLUMNS.map((col) => String(change[col] == null ? "" : change[col])).join(" | ") + " |";
  if (last < 0) lines.splice(start + 2, 0, row);
  else lines.splice(last + 1, 0, row);
  return true;
}

export function syncProject({ project, change, version = DEFAULT_VERSION } = {}) {
  const root = String(project || "").trim();
  const payload = change && typeof change === "object" ? change : {};
  if (!root) return { ok: false, errors: ["缺少 project"], warnings: [], actions: [], evidence: {} };
  const ledgerPath = join(root, "docs", "资产台账.md");
  if (!existsSync(ledgerPath)) return { ok: false, errors: ["缺少 docs/资产台账.md"], warnings: [], actions: [], evidence: {} };
  const actions = [];
  const errors = [];

  if (Array.isArray(payload.spec) && payload.spec.length) {
    const agentsPath = join(root, "AGENTS.md");
    const agents = readIfExists(agentsPath);
    if (agents != null) {
      writeFileSync(agentsPath, agents.replace(/>\s*\d+\.\d+\.\d+\s*治理入口/, "> " + version + " 治理入口"), "utf8");
      actions.push("spec:AGENTS.md");
    }
  }

  const lines = injectProjectHeader(readFileSync(ledgerPath, "utf8"), projectIdentity(root)).split(/\r?\n/);
  const iso = new Date().toISOString();
  const cfg = readGovernanceConfig(root);
  for (const item of Array.isArray(payload.add) ? payload.add : []) {
    const itemPath = String(item.path || item.location || "").replace(/\\/g, "/").trim();
    const cls = classifyPath(itemPath, cfg.rootFiles);
    if (!cls.target || (cls.target === "." && !cfg.rootFiles.includes(itemPath))) {
      errors.push("新增资产无法归位：" + (item.name || item.path || ""));
      continue;
    }
    const nameIdx = ASSET_COLUMNS.indexOf("资产名称");
    const posIdx = ASSET_COLUMNS.indexOf("位置");
    const dup = findAssetLineIndex(lines, (cells) =>
      cells[nameIdx] === String(item.name || "").trim() || cells[posIdx] === String(item.path || "").trim(),
    );
    if (dup >= 0) {
      errors.push("重复资产：" + (item.name || item.path || ""));
      continue;
    }
    const seq = "A-" + String(Date.now()).slice(-4);
    const row = {
      "序号": item.seq || seq,
      "资产名称": item.name || basename(item.path || ""),
      "资产类型": item.type || "文档",
      "时间（定稿或创建）": item.time || iso,
      "更新时间": iso,
      "版本": item.version || version,
      "有效性": item.validity || "生效",
      "内容说明": item.desc || "",
      "功能作用": item.role || "",
      "关键词命中": item.keywords || "",
      "位置": item.path,
      "备注": item.note || "",
    };
    let last = -1;
    for (let i = 0; i < lines.length; i++) if (/^\|\s*A-\d{4}\s*\|/.test(lines[i].trim())) last = i;
    if (last < 0) {
      errors.push("台账缺少资产表数据行");
      break;
    }
    lines.splice(last + 1, 0, joinCells(ASSET_COLUMNS.map((col) => row[col] == null ? "" : row[col])));
    appendChange(lines, {
      "时间": iso,
      "序号": row["序号"],
      "变更类型": "新增",
      "旧版本": "-",
      "新版本": row["版本"],
      "原因": "governance sync",
      "操作者/会话": "cli",
    });
    actions.push("add:" + row["位置"]);
  }

  for (const item of Array.isArray(payload.move) ? payload.move : []) {
    const from = String(item.from || "").trim();
    const to = String(item.to || "").trim();
    const idx = findAssetLineIndex(lines, (cells) => cells.includes(from));
    if (idx < 0) errors.push("移动失败，台账找不到原位置：" + from);
    else {
      const cells = splitCells(lines[idx]);
      const pos = ASSET_COLUMNS.indexOf("位置");
      cells[pos] = to;
      lines[idx] = joinCells(cells);
      actions.push("move:" + from + "->" + to);
    }
  }

  for (const item of Array.isArray(payload.delete) ? payload.delete : []) {
    const name = String(item.name || item.path || "").trim();
    const idx = findAssetLineIndex(lines, (cells) => cells.includes(name));
    if (idx < 0) errors.push("删除失败，台账找不到资产：" + name);
    else {
      const cells = splitCells(lines[idx]);
      const pos = ASSET_COLUMNS.indexOf("有效性");
      cells[pos] = "已否决待处置";
      lines[idx] = joinCells(cells);
      appendChange(lines, {
        "时间": iso,
        "序号": cells[0],
        "变更类型": "删除",
        "旧版本": cells[ASSET_COLUMNS.indexOf("版本")],
        "新版本": "-",
        "原因": item.reason || "governance sync",
        "操作者/会话": "cli",
      });
      actions.push("delete:" + name);
    }
  }

  if (errors.length) return { ok: false, errors, warnings: [], actions, evidence: {} };
  writeFileSync(ledgerPath, lines.join("\n"), "utf8");
  return { ok: true, errors: [], warnings: [], actions, evidence: { ledger: "docs/资产台账.md" } };
}

export const GOVERNANCE_P0 = Object.freeze(P0_TEXTS.slice());

/** 1.5.6 预制基线 v1（5 条，安装即生效；用户修改优先）。 */
export const BASELINE_P0 = Object.freeze([
  "决策：用户名、密码、邮箱、账号注册、系统初始化、删除文件、访问系统文件、切换模型、身份类操作、密钥/系统变量、登录/注册/设置，必须用户本人决定并当轮明确同意；出示凭据不等于授权使用。",
  "任务与方案：改动代码、文件、配置、安装或删除前，先拟定方案落盘，经用户许可再实施；有 plugin-glm 时必须交其裁决，全绿（P2 及以上=0）后报告，不全绿修订重裁，调用失败视同不可用；无插件用 grill-me + 七要素咨询；已锁定的自动行为（清理、trash、P0 写入等）视为事先许可，不再逐次索要许可；任务一次做完，不留尾巴。",
  "项目治理与文件：项目根只放 AGENTS.md、progress.md 与六目录（源码必需文件除外）；资产按六目录归位并登记 docs/资产台账.md，旧版本进 history；临时文件、一次性脚本、临时日志必须 tmp- 前缀并放统一临时根 ~/.agent-memory/tmp/<agent>/，长期脚本放 scripts/、长期日志放 logs/；项目与插件 trash/ 默认 3 天、最长 7 天自动清理，自动执行并审计；禁止在项目根、源码目录或系统临时目录散落。",
  "记忆边界：禁止把任务进度、待拍板、完成度、资产路径、临时状态、文件内容、日志、日期、agent 名或可变配置写入记忆；写入前逐条回答三问（没有它会做错？文件/系统查不到？30 天后仍成立？），全是为才写；每项目只存一条治理指针。",
  "Skill 使用：只展示插件自有 skill；全局级跨项目、项目级仅所属项目；P1 skill 在作用域匹配时加载；P0 索引中列出的 skill 在任务匹配时先加载正文；P2 候选未经确认不得作为正式流程；skill 与记忆冲突以用户最新确认为准。",
]);

/** 7 天归档：复制 active 台账到 history/ledger，返回哈希；不自动裁剪。 */
export function archiveLedger({ project, now = new Date() } = {}) {
  const root = String(project || "").trim();
  if (!root) return { ok: false, error: "缺少 project" };
  const src = join(root, "docs", "资产台账.md");
  if (!existsSync(src)) return { ok: false, error: "缺少 docs/资产台账.md" };
  const pad = (n) => String(n).padStart(2, "0");
  const ts =
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    "-" +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds());
  const dir = join(root, "history", "ledger");
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, "台账-" + ts + ".md");
  const text = readFileSync(src, "utf8");
  writeFileSync(dest, text, "utf8");
  const hash = createHash("sha256").update(text).digest("hex");
  return { ok: true, archive: dest, hash, bytes: Buffer.byteLength(text, "utf8") };
}

/** 裁剪 active 台账：只保留 keepSeqs（含台账自身）与变更记录；不传 keepSeqs 不裁剪。 */
export function pruneLedger({ project, keepSeqs = [] } = {}) {
  const root = String(project || "").trim();
  const keep = new Set((Array.isArray(keepSeqs) ? keepSeqs : []).map((x) => String(x).trim()).filter(Boolean));
  if (!root || !keep.size) return { ok: false, error: "需要 project 与 keepSeqs" };
  const src = join(root, "docs", "资产台账.md");
  if (!existsSync(src)) return { ok: false, error: "缺少 docs/资产台账.md" };
  keep.add("A-0001");
  const lines = readFileSync(src, "utf8").split(/\r?\n/);
  const out = [];
  let dropped = 0;
  for (const line of lines) {
    const m = line.match(/^\|\s*(A-\d{4})\s*\|/);
    if (m && !keep.has(m[1])) {
      dropped++;
      continue;
    }
    out.push(line);
  }
  writeFileSync(src, out.join("\n"), "utf8");
  return { ok: true, dropped, kept: keep.size };
}
