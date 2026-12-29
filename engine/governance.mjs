// 1.5.2 项目治理：三件套生成、校验、六目录归位、变更同步。
// 纯文件操作，不依赖记忆存储；CLI 只做参数包装。
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, lstatSync } from "node:fs";
import { join, dirname, extname, basename, relative, resolve, isAbsolute } from "node:path";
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

export const PERMISSION_GATE_SECTION = Object.freeze([
  "## 开工许可闸门（先理解与方案 → 提疑问 → 再问是否动手）",
  "",
  "- 任何新建/修改/删除文件或代码、改配置、安装/卸载、打包等有副作用操作前，必须按序完成：",
  "  1. 先复述理解并给出方案/选项（此阶段只讨论；把方案/评审/进度记录写入本项目 docs/、progress.md 不算动手，其余文件改动一律算）；",
  "  2. 提出项目疑点：P0 阻塞问题、A 类（关键决策/范围类）问题；",
  "  3. 无疑问后，明确问用户“是否开始动手”，收到明确许可后才执行。",
  "- 许可判定：① 许可只针对“是否开始动手”这一问的回答，或用户主动说出的明确开工指令；对需求本身的描述（即使为祈使句，如“把 X 改成 Y 并打包”）只算需求，不算许可；② 否定/条件/转述指向“动手”这件事本身或外部能力/外部事件（不/先别/暂不、如果外部条件…就…、领导批准了/等批准/批准了再说）的句子一律不算许可；但否定/条件指向“不要再问/跳过讨论”，或条件对象是“AI 自身是否还有疑问/没有问题”（如“不用再问，开始吧”“如果你没有问题就直接开始”）的仍算许可；只有用户本人是许可主体，转述他人/外部审批不算；③ 正面词只是示例，判定看语气、对象与说话人，不看是否出现某个词。用户对“是否开始动手”的肯定回答（好/可以/行/OK/开始）算许可，同一词出现在其他语境不算。用户主动开工指令若指向已呈现/已落盘的方案，视为步骤 3 已完成；否则仍须先复述理解与方案，步骤 3 可简化一次确认。",
  "- 以下不算许可：带“你明白我的意思了吗 / 你是否能够更改和理解 / 你看看这个源码 / 能否修改”等探讨或确认语气的问句；只陈述要求但没有明确开工指令的话。遇到这类输入只做理解、方案与提问，不得改文件、打包、安装或执行有副作用操作。",
  "- 副作用操作包括：新建/修改/删除文件或代码、改配置、安装/卸载、打包、运行测试/构建/格式化/安装依赖、远端推送/发版/外部 API/发送消息或邮件等可能写入文件或影响外部的命令；纯只读命令（查看、搜索、状态/差异查询、--dry-run）除外。只读查看/分析源码、回答问题不属于“动手”，但不得顺带修改任何文件或执行有副作用操作。",
  "- 许可绑定于刚复述的方案范围；方案发生实质变化（新增安装/打包/删除、影响其他项目、远端操作）须重新询问。任务一次做完仅指在已许可范围内完成。",
  "- **提请拍板前置**：向用户提请选择、批准、定范围或接受风险前，必须先加载 decision-briefing-seven-elements 并输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁止只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再变成拍板阻塞。",
  "- 已锁定的自动行为（清理、trash、P0 写入［须先走写入三问］、对话结论自动捕获、progress/台账登记；见 Skill 的锁定清单，清单外不得引用/扩大解释）视为已通过本闸门，不再就“是否动手”逐次询问；P0/持久记忆写入仍须按“记忆边界·写入三问”逐条回答三问后执行，不因本闸门豁免。",
  "",
]);

export const NEW_DIRECTORY_BULLETS = Object.freeze([
  "- `docs/`：治理与评审留痕：本文件、progress.md、资产台账、约束/规范/模板、评审与验收记录（docs/reviews）、治理过程日志（初始化/会话日志）、治理机制设计文档。",
  "- `output/`：我方工作成果与交付件：方案、实施规格书、报告/底稿、技术文件、定稿响应文件、述标 PPT/讲稿、技术问答、URS 对照、demo 原型/压缩包、经验总结、交付包随包说明。output 不等于可公开；内部敏感成果标「内部/禁外发」。",
  "- `programfiles/`：甲方/外部原始输入与基础材料：采购文件、URS、标前澄清、参考资料/竞对/公司介绍、原始数据、历史案例及扫描件、原始截图/素材、第三方源码包/运行时；独立子项目默认挂载在 programfiles/<子项目>/。",
  "- `scripts/`：生成/处理/检查工具脚本；`history/`：旧版本归档；`trash/`：待删/已否决（3/7 天自动清理）。",
  "- 判定顺序：治理/评审留痕→docs；甲方/外部原始输入→programfiles；我方成果/交付件→output；工具→scripts；旧版/废弃→history/trash；判不了停下问人。禁止按扩展名猜（.md 不必然是 docs，.pptx/.docx 不必然是 output）。",
]);

export const OLD_DIRECTORY_BULLETS = Object.freeze([
  "- `history/`：历史版本、旧文档、旧包。",
  "- `trash/`：无用/待删/已否决资产。",
  "- `scripts/`：安装、构建、检查、迁移、工具脚本。",
  "- `docs/`：约束、设计、资产台账、progress-detail、评审、说明。",
  "- `output/`：构建产物、导出、报告、最终 zip。",
  "- `programfiles/`：项目基础/原始文件、插件源码包、第三方运行时 bundle。",
]);

export const SUBPROJECT_SECTION = Object.freeze([
  "## 子项目（各管各）",
  "",
  "- 子项目 = 父项目内拥有完整三件套（AGENTS.md、progress.md、docs/资产台账.md）与六目录的独立项目根；默认位置 `programfiles/<子项目>/`，不得在父根新增目录/根文件。",
  "- 父项目：只用一行「子项目指针」登记台账（资产类型=子项目指针；位置=`programfiles/<子项目>/AGENTS.md`；备注=子项目名/版本/三件套齐全）；不登记、不扫描、不检查子项目内部文件；只识别直属子项目；可在此列出子项目指针清单。",
  "- 子项目：只治理自己根内资产；不读取、不修改父项目或其他项目的治理文件与台账；跨项目操作先问用户。",
  "- 嵌套：子项目内可再有子项目，由该子项目按同样规则登记指针与治理；父项目不越级登记/扫描孙项目。",
  "- 子项目诊断：有 AGENTS.md 且另有 progress.md 或 docs/资产台账.md 之一但不齐 → 父根 check 报错并列出缺项；仅有 AGENTS.md → 警告；先问用户补全三件套或移除 AGENTS.md，禁止自动覆盖或当普通目录吞并。",
  "",
]);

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
    ...PERMISSION_GATE_SECTION,
    "## 项目边界",
    "",
    "- 本文件只治理本项目根内资产；不读取、不修改父项目或其他项目的治理文件与台账。",
    "- 父项目只登记本项目的“子项目指针”，不登记本项目内部文件。",
    "- 跨项目操作先停下问用户，不擅自合并、移动、覆盖。",
    "",
    "## 目录",
    "",
    ...NEW_DIRECTORY_BULLETS,
    "",
    ...SUBPROJECT_SECTION,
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
  const basis = String(baseline.file || "docs/BLUEPRINT.md").trim();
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

const ROLE_ORDER = Object.freeze(["governance", "input", "deliverable", "tool"]);
const ROLE_TARGET = Object.freeze({ governance: "docs", input: "programfiles", deliverable: "output", tool: "scripts" });
const PATH_SIGNAL = Object.freeze({
  governance: /reviews|评审|验收|模板|规范|约束/i,
  input: /甲方采购文件|参考资料|历史案例|案例-|screens|scan\d+|原始|素材|vendor|node_modules|第三方|runtime|bundle|libs/i,
  deliverable: /投标文件|资格经验|demo原型|方案|规格书|报告|说明/i,
  tool: /scripts/i,
});
const FILE_SIGNAL = Object.freeze({
  governance: /资产台账|progress|AGENTS|会话日志|初始化日志|治理方案|改动方案|治理规范|治理设计/i,
  input: /采购文件|招标文件|标前澄清|参考资料|竞对|竞品|公司介绍|培训介绍|合作介绍|运营介绍|介绍（运营）|回传数据|中标案例|扫描件|扫描图|vendor|node_modules|runtime|bundle/i,
  deliverable: /定稿|现稿|响应文件|方案|规格书|技术文件|报告|技术问答|对照索引|对照清单|补齐方案|述标|演示|讲稿|demo|原型|投标|报价|经验总结|交付|最终/i,
});
const SCRIPT_EXTS = Object.freeze([".py", ".mjs", ".js", ".cjs", ".ps1", ".sh", ".cmd", ".bat", ".ts"]);

function normalizeInputPath(raw) {
  let s = String(raw == null ? "" : raw).trim().replace(/\\/g, "/");
  s = s.replace(/^(\.\/)+/, "");
  s = s.replace(/\/+/g, "/").replace(/\/+$/, "");
  return s;
}

function hasTriple(dir) {
  return (
    existsSync(join(dir, "AGENTS.md")) &&
    existsSync(join(dir, "progress.md")) &&
    existsSync(join(dir, "docs", "资产台账.md"))
  );
}

function nearestTripleRootForPath(absPath) {
  let cur = "";
  try {
    cur = existsSync(absPath) && statSync(absPath).isDirectory() ? absPath : dirname(absPath);
  } catch {
    cur = dirname(absPath);
  }
  for (let i = 0; i < 64; i++) {
    if (existsSync(cur) && statSync(cur).isDirectory() && hasTriple(cur)) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function roleSignals(rel, top) {
  const segs = rel.split("/").filter(Boolean);
  const base = segs.length ? segs[segs.length - 1] : "";
  const dirParts = segs.slice(0, -1);
  const dirSegs = top ? dirParts.slice(1) : dirParts;
  const dirText = dirSegs.join("/");
  const pathHit = {};
  const fileHit = {};
  for (const role of ROLE_ORDER) {
    pathHit[role] = PATH_SIGNAL[role] ? PATH_SIGNAL[role].test(dirText) : false;
    fileHit[role] = FILE_SIGNAL[role] ? FILE_SIGNAL[role].test(base) : false;
  }
  const roles = ROLE_ORDER.filter((r) => pathHit[r] || fileHit[r]);
  const role = roles.length ? ROLE_ORDER.find((r) => roles.includes(r)) : "unknown";
  const signalLevel = role === "unknown" ? "none" : pathHit[role] ? "path" : "filename";
  return { role, signalLevel, pathHit, fileHit, base };
}

export function classifyPath(input, rootFiles = ROOT_FILES, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const rawNorm = normalizeInputPath(input);
  if (!rawNorm) {
    return { target: null, reason: "空路径", candidates: [], role: "unknown", recommendedTarget: null, currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: true, signalLevel: "none", warnings: [] };
  }
  let project = opts.project ? resolve(String(opts.project)) : "";
  let rel = rawNorm;
  if (project) {
    const abs = isAbsolute(String(input).replace(/\\/g, "/")) ? resolve(String(input).replace(/\\/g, "/")) : resolve(project, rawNorm);
    const relOs = relative(project, abs);
    if (relOs.startsWith("..") || isAbsolute(relOs)) {
      return { target: null, reason: "路径不在项目根内", candidates: [], role: "unknown", recommendedTarget: null, currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: true, signalLevel: "none", warnings: ["路径不在项目根内"] };
    }
    rel = normalizeInputPath(relOs);
  } else if (isAbsolute(String(input).replace(/\\/g, "/"))) {
    const abs = resolve(String(input).replace(/\\/g, "/"));
    const found = nearestTripleRootForPath(abs);
    if (found) {
      project = found;
      rel = normalizeInputPath(relative(found, abs));
    } else {
      rel = rawNorm;
    }
  }
  const segs = rel.split("/").filter(Boolean);
  const base = segs.length ? segs[segs.length - 1] : "";
  const top = segs.length && SIX_DIRS.includes(segs[0]) ? segs[0] : null;
  const rf = Array.isArray(rootFiles) && rootFiles.length ? rootFiles : ROOT_FILES;
  const warnings = [];

  // 0) 根文件白名单优先
  if (!rel.includes("/") && rf.includes(base)) {
    return { target: ".", reason: "根治理文件", candidates: [], role: "governance", recommendedTarget: null, currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: false, signalLevel: "none", warnings: [] };
  }

  // 1) 子项目归属（仅显式 project 时）
  if (project && opts.project) {
    const dirParts = segs.slice(0, -1);
    for (let n = dirParts.length; n >= 1; n--) {
      const cand = dirParts.slice(0, n).join("/");
      const abs = join(project, cand);
      if (existsSync(abs) && statSync(abs).isDirectory() && hasTriple(abs)) {
        return {
          target: "subproject",
          reason: "属于独立子项目根：子项目内部文件由子项目管理，父根不登记/不扫描",
          candidates: [],
          role: "subproject",
          recommendedTarget: null,
          currentTarget: null,
          mismatch: false,
          ownerRoot: cand,
          subproject: { root: cand },
          needsHuman: false,
          signalLevel: "none",
          warnings: [],
        };
      }
    }
  }

  // 2) 顶层 history/trash 归档，不做角色/冲突判定
  if (top === "history" || top === "trash") {
    return { target: top, reason: "归档/待删目录（不判错放）", candidates: [], role: "archive", recommendedTarget: null, currentTarget: top, mismatch: false, ownerRoot: null, subproject: null, needsHuman: false, signalLevel: "none", warnings: [] };
  }

  const sig = roleSignals(rel, top);
  const hasGovOrInput = sig.pathHit.governance || sig.pathHit.input || sig.fileHit.governance || sig.fileHit.input;

  // 2b) 采购项目歧义规则
  if (base.includes("采购项目") && !hasGovOrInput) {
    const cur = top || null;
    return { target: cur, reason: "歧义：采购项目命名可能是外部采购文件或我方响应文件，需人工判断", candidates: ["programfiles", "output"], role: "unknown", recommendedTarget: null, currentTarget: cur, mismatch: false, ownerRoot: null, subproject: null, needsHuman: true, signalLevel: "none", warnings: ["歧义：请按台账/说明人工确认"] };
  }

  let role = sig.role;
  let recommendedTarget = role !== "unknown" ? ROLE_TARGET[role] : null;
  let signalLevel = sig.signalLevel;

  if (top) {
    let mismatch = false;
    if (role !== "unknown" && recommendedTarget && recommendedTarget !== top) {
      mismatch = true;
      warnings.push("分类冲突：当前位置 " + top + "，按角色建议 " + recommendedTarget);
    }
    return {
      target: top,
      reason: mismatch ? "角色建议：" + recommendedTarget : role === "unknown" ? "已在六目录内" : "已在六目录内（角色：" + role + "）",
      candidates: [],
      role,
      recommendedTarget,
      currentTarget: top,
      mismatch,
      ownerRoot: null,
      subproject: null,
      needsHuman: false,
      signalLevel,
      warnings,
    };
  }

  // 4) 不在顶层六目录内
  if (role !== "unknown" && recommendedTarget) {
    return { target: recommendedTarget, reason: "按角色信号：" + role, candidates: [], role, recommendedTarget, currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: false, signalLevel, warnings: [] };
  }
  const ext = extname(base).toLowerCase();
  if ([".md", ".json", ".yml", ".yaml", ".toml"].includes(ext)) {
    return { target: "docs", reason: "按扩展名归类", candidates: ["docs"], role: "unknown", recommendedTarget: "docs", currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: false, signalLevel: "extension", warnings: [] };
  }
  if ([".zip", ".log", ".html", ".pdf", ".csv", ".xlsx", ".docx", ".pptx"].includes(ext)) {
    return { target: "output", reason: "按扩展名归类", candidates: ["output"], role: "unknown", recommendedTarget: "output", currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: false, signalLevel: "extension", warnings: [] };
  }
  if (SCRIPT_EXTS.includes(ext)) {
    return { target: null, reason: "多个候选目录，需人工决定", candidates: ["scripts", "programfiles"], role: "unknown", recommendedTarget: null, currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: true, signalLevel: "extension", warnings: ["脚本扩展存在多个候选目录"] };
  }
  return { target: null, reason: "无法判定目录", candidates: [], role: "unknown", recommendedTarget: null, currentTarget: null, mismatch: false, ownerRoot: null, subproject: null, needsHuman: true, signalLevel: "none", warnings: [] };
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
  const baseCfg = existsSync(join(root, "governance.json"))
    ? readGovernanceConfig(root)
    : { ...DEFAULT_GOVERNANCE_CONFIG, roots: [...DEFAULT_GOVERNANCE_CONFIG.roots], rootFiles: [...DEFAULT_GOVERNANCE_CONFIG.rootFiles], skip: [...DEFAULT_GOVERNANCE_CONFIG.skip], bundles: [...DEFAULT_GOVERNANCE_CONFIG.bundles], warnings: [] };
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

export function initSubproject({ parent, slug, name, version = DEFAULT_VERSION, baseline = {}, rootFiles = [] } = {}) {
  const p = String(parent || "").trim();
  const sl = String(slug || "").trim();
  const fail = (errors) => ({ ok: false, errors, warnings: [], actions: [], evidence: {} });
  if (!p || !existsSync(p) || !hasTriple(p)) return fail(["父根不存在或三件套不齐全：" + p]);
  if (!sl || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sl) || sl.includes("..") || /[ .]$/.test(sl) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(sl)) {
    return fail(["slug 非法：" + sl + "（仅允许字母数字开头、字母数字._-、≤64、非 Windows 保留名/尾点空格）"]);
  }
  const prog = join(p, "programfiles");
  try {
    if (existsSync(prog) && lstatSync(prog).isSymbolicLink()) return fail(["父根 programfiles 为符号链接/junction，拒绝写入"]);
  } catch {}
  const child = join(prog, sl);
  if (existsSync(child)) return fail(["exists:programfiles/" + sl + "（目标已存在：独立根/普通目录/空目录一律拒绝，不覆盖、不写文件）"]);
  const init = initProject({ project: child, name: name || sl, version, baseline, rootFiles });
  if (!init.ok) return { ok: false, errors: init.errors, warnings: init.warnings || [], actions: init.actions || [], evidence: { childRoot: child, partial: init.actions || [] } };
  const displayName = name || sl;
  const pointer = {
    name: displayName + " 子项目指针",
    type: "子项目指针",
    path: "programfiles/" + sl + "/AGENTS.md",
    version,
    desc: "独立子项目（三件套齐全）",
    role: "父项目只登记指针，不扫描子项目内部文件",
    keywords: "子项目;指针;独立根",
    note: "子项目：" + displayName + "；版本 " + version + "；三件套：AGENTS.md/progress.md/docs/资产台账.md；父根不登记内部文件",
  };
  const synced = syncProject({ project: p, change: { add: [pointer] }, version });
  if (!synced.ok) {
    return { ok: false, errors: synced.errors, warnings: init.warnings || [], actions: init.actions || [], evidence: { childRoot: child, pointerPath: pointer.path, partial: init.actions || [], parentPointer: null } };
  }
  const rows = ledgerCoverageRows(readIfExists(join(p, "docs", "资产台账.md")) || "");
  const prow = rows.find((r) => r.location === pointer.path);
  return {
    ok: true,
    errors: [],
    warnings: init.warnings || [],
    actions: [...(init.actions || []), ...(synced.actions || [])],
    evidence: { parent: p, childRoot: child, slug: sl, pointerSeq: prow ? prow.seq : "", pointerPath: pointer.path, pointer, files: (init.evidence && init.evidence.files) || [], version },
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

function checkAgents(root, errors, warnings) {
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
  if (!text.includes("## 开工许可闸门")) {
    if (Array.isArray(warnings)) warnings.push("AGENTS.md 缺少开工许可闸门章节（可运行 governance upgrade --apply 同步；不阻断）");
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
  const planHash = readIfExists(join(root, "docs", "BLUEPRINT.md"));
  if (planHash && /sha256:([0-9a-f]{12,64})/i.test(text)) {
    // 哈希存在即可；与 BLUEPRINT 的实际哈希比对由 check-doc-numbers 做。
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
  configVersion: 2,
  roots: ["docs", "scripts", "programfiles", "output"],
  rootFiles: ["AGENTS.md", "progress.md"],
  skip: ["node_modules", "models", "runtime", ".git", ".test-sandbox", "logs", "archive", "资产台账.json"],
  bundles: ["history", "trash"],
});

export const LEGACY_GOVERNANCE_CONFIG = Object.freeze({
  configVersion: 1,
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
  const legacy = {
    roots: [...LEGACY_GOVERNANCE_CONFIG.roots],
    rootFiles: [...LEGACY_GOVERNANCE_CONFIG.rootFiles],
    skip: [...LEGACY_GOVERNANCE_CONFIG.skip],
    bundles: [...LEGACY_GOVERNANCE_CONFIG.bundles],
  };
  try {
    const rawText = readIfExists(join(root, "governance.json"));
    const raw = JSON.parse(rawText || "{}");
    const version = Number(raw.configVersion) >= 2 ? 2 : 1;
    const base = version >= 2 ? DEFAULT_GOVERNANCE_CONFIG : LEGACY_GOVERNANCE_CONFIG;
    const warnings = [];
    if (version >= 2 && (!Array.isArray(raw.roots) || !Array.isArray(raw.bundles))) {
      warnings.push("configVersion:2 缺字段，已按新默认补全（建议 upgrade --apply 写全）");
    }
    const rf = sanitizeRootFiles(raw.rootFiles, [...base.rootFiles]);
    const roots = Array.isArray(raw.roots) && raw.roots.length ? raw.roots.map(String) : [...base.roots];
    const bundles = Array.isArray(raw.bundles)
      ? [...new Set([...base.bundles, ...raw.bundles.map(String)])]
      : [...base.bundles];
    return {
      configVersion: version,
      roots,
      rootFiles: rf.rootFiles,
      skip: Array.isArray(raw.skip) ? [...new Set([...base.skip, ...raw.skip.map(String)])] : [...base.skip],
      bundles,
      warnings: [...warnings, ...rf.warnings],
    };
  } catch {
    return { configVersion: 1, ...legacy, warnings: [] };
  }
}

/** 子项目独立根：三件套齐全。父根扫描遇到时整目录跳过，不登记内部文件。 */
function isIndependentRoot(dir) {
  return hasTriple(dir);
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
      seq: cells[1] || "",
      name: cells[2] || "",
      type: cells[3] || "",
      validity: cells[7] || "",
      location: (cells[11] || "").replace(/\\/g, "/"),
    });
  }
  return rows;
}

function explicitBundleDirs(rows) {
  const out = [];
  for (const r of rows) {
    if (r.validity !== "生效" || !r.location) continue;
    if (r.location.endsWith("/") || /资产包|bundle/i.test(r.type) || /^bundle\s/i.test(r.name)) {
      const dir = r.location.replace(/\/$/, "");
      if (dir && !out.includes(dir)) out.push(dir);
    }
  }
  return out;
}

function pointerRows(rows) {
  return rows.filter((r) => r.validity === "生效" && /子项目指针/.test(r.type + " " + r.name) && r.location.endsWith("/AGENTS.md"));
}

export function findSubprojectRoot(root, relPath) {
  const rootAbs = resolve(String(root || ""));
  let rel = normalizeInputPath(relPath);
  if (isAbsolute(rel)) rel = normalizeInputPath(relative(rootAbs, resolve(rel)));
  const parts = rel.split("/").filter(Boolean);
  for (let n = parts.length - 1; n >= 1; n--) {
    const cand = parts.slice(0, n).join("/");
    if (hasTriple(join(rootAbs, cand))) return cand;
  }
  return null;
}

export function listSubprojects(root, options = {}) {
  const rootAbs = resolve(String(root || ""));
  const cfg = readGovernanceConfig(rootAbs);
  const rows = ledgerCoverageRows(readIfExists(join(rootAbs, "docs", "资产台账.md")) || "");
  const bundleDirs = explicitBundleDirs(rows);
  const pointers = pointerRows(rows);
  const out = [];
  const queue = [];
  for (const d of cfg.roots) {
    const abs = join(rootAbs, d);
    if (!existsSync(abs)) continue;
    let es = [];
    try { es = readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of es) if (e.isDirectory() && !cfg.skip.includes(e.name)) queue.push([join(abs, e.name), d + "/" + e.name]);
  }
  while (queue.length) {
    const [abs, rel] = queue.shift();
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    if (bundleDirs.some((b) => b === rel || rel.startsWith(b + "/"))) continue;
    if (isIndependentRoot(abs)) {
      const p = pointers.find((r) => r.location === rel + "/AGENTS.md");
      out.push({ root: abs, rel, name: basename(abs), version: "", complete: true, partial: false, onlyAgents: false, missing: [], pointerRegistered: !!p, pointerSeq: p ? p.seq : "" });
      continue;
    }
    if (existsSync(join(abs, "AGENTS.md"))) {
      const hp = existsSync(join(abs, "progress.md"));
      const hl = existsSync(join(abs, "docs", "资产台账.md"));
      out.push({ root: abs, rel, name: basename(abs), version: "", complete: false, partial: hp || hl, onlyAgents: !(hp || hl), missing: [!hp ? "progress.md" : "", !hl ? "docs/资产台账.md" : ""].filter(Boolean), pointerRegistered: false, pointerSeq: "" });
      continue;
    }
    let es = [];
    try { es = readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const e of es) if (e.isDirectory() && !cfg.skip.includes(e.name)) queue.push([join(abs, e.name), rel + "/" + e.name]);
  }
  return options.verbose === true ? out : out.map((s) => ({ rel: s.rel, complete: s.complete, partial: s.partial, pointerRegistered: s.pointerRegistered }));
}

export function auditCoverage({ project } = {}) {
  const root = String(project || "").trim();
  const text = readIfExists(join(root, "docs", "资产台账.md"));
  if (text == null) return { ok: false, missing: [], ghosts: [], files: 0, error: "缺少 docs/资产台账.md" };
  const cfg = readGovernanceConfig(root);
  const rows = ledgerCoverageRows(text);
  const registered = new Set(rows.map((r) => r.location).filter(Boolean));
  const bundles = [...new Set([...cfg.bundles, ...explicitBundleDirs(rows)])].filter(Boolean);
  const covered = (f) => registered.has(f) || bundles.some((b) => f === b || f.startsWith(b + "/"));
  const skip = new Set(cfg.skip);
  const files = [];
  for (const d of cfg.roots) walkCoverageFiles(join(root, d), root, files, skip);
  for (const f of cfg.rootFiles) if (existsSync(join(root, f))) files.push(f);
  const missing = files.filter((f) => !covered(f));
  const v2 = Number(cfg.configVersion) >= 2;
  const baseRows = rows.filter((r) => r.location && !r.location.includes("<") && !r.location.includes("{"));
  const ghostRows = v2 ? baseRows.filter((r) => r.validity === "生效") : baseRows.filter((r) => !/已否决待处置|历史归档/.test(r.validity));
  const ghosts = [...new Set(
    ghostRows
      .map((r) => r.location)
      .filter((p) => !existsSync(join(root, p)) && (v2 || !bundles.some((b) => p === b || p.startsWith(b + "/")))),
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
    configVersion: cfg.configVersion,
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

export function checkProject({ project, version = "", coverage = true, verbose = false } = {}) {
  const root = String(project || "").trim();
  if (!root) return { ok: false, errors: ["缺少 project"], warnings: [], actions: [], evidence: {} };
  const errors = [];
  if (!existsSync(root)) return { ok: false, errors: ["项目目录不存在"], warnings: [], actions: [], evidence: {} };
  const cfg = readGovernanceConfig(root);
  const warnings = [...(cfg.warnings || [])];
  checkRootLayout(root, cfg, errors);
  checkAgents(root, errors, warnings);
  checkProgress(root, version, errors);
  checkLedger(root, errors);
  const subs = listSubprojects(root, { verbose: true });
  for (const s of subs) {
    if (s.complete) {
      if (!s.pointerRegistered) warnings.push("子项目未登记指针：" + s.rel + "/AGENTS.md（父台账只登记一行子项目指针）");
    } else if (s.partial) {
      errors.push("疑似子项目三件套不全：" + s.rel + "（缺 " + s.missing.join("、") + "）；先问用户补全三件套或移除 AGENTS.md，不得当普通目录吞并");
    } else if (s.onlyAgents) {
      warnings.push("含 AGENTS.md 但无子项目三件套：" + s.rel + "（如宣称是子项目请补全三件套或移除 AGENTS.md）");
    }
  }
  if (coverage) checkCoverage(root, errors);
  const evidenceSub = verbose ? subs : subs.map((s) => ({ rel: s.rel, complete: s.complete, partial: s.partial, pointerRegistered: s.pointerRegistered }));
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    actions: [],
    evidence: { project: root, version, coverage, rootEntries: readdirSync(root).sort(), rootFiles: cfg.rootFiles, subprojects: evidenceSub },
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

/** 1.5.6 预制基线旧组（7 条，保留只读供归属/回滚/审计）。 */
export const BASELINE_P0_LEGACY = Object.freeze([
  "决策：用户名、密码、邮箱、账号注册、系统初始化、删除文件、访问系统文件、切换模型、身份类操作、密钥/系统变量、登录/注册/设置，必须用户本人决定并当轮明确同意；出示凭据不等于授权使用。",
  "任务与方案：改动代码、文件、配置、安装、打包或删除前，按开工许可闸门：①先复述理解并给出方案/选项（把方案/评审/进度写入本项目 docs/、progress.md 不算动手）；②提出 P0 阻塞与 A 类（关键决策/范围类）疑问；③问题解决后明确问“是否开始动手”，收到明确许可才实施；指向已呈现/已落盘方案的主动开工指令视为步骤3完成，否则仍须先复述方案并一次确认。许可判定：许可只针对该问的回答或用户本人明确开工指令；需求描述（含祈使句“把X改成Y并打包”）只算需求；否定/条件/转述指向动手本身或外部能力/外部事件（不/先别/如果外部条件…/他人批准）不算许可，指向“不要再问/跳过讨论/如果你自己没疑问就直接开始”的仍算许可；示例词不作关键词匹配；对“是否开始动手”的肯定回答（好/可以/行/OK/开始）算许可，同一词在其他语境不算。带“你明白我的意思了吗/你是否能够更改和理解/你看看这个源码/能否修改”等探讨或确认问句不算许可；只读分析不算动手但不得顺带修改。副作用操作含改文件/配置、安装、打包、运行测试/构建/格式化/装依赖、远端推送/发版/外部API/发消息或邮件；纯只读命令除外。许可绑定刚复述的方案范围，实质变化须重新询问；在已许可范围内任务一次做完，不留尾巴。有 plugin-glm 时必须交其裁决，全绿（P2 及以上=0）后报告，不全绿修订重裁，调用失败视同不可用；无插件用 grill-me + 七要素咨询；已锁定的自动行为（清理、trash、P0 写入［须先走写入三问］、对话结论自动捕获、progress/台账登记；见 Skill 的锁定清单，清单外不得引用/扩大解释）视为已通过本闸门，不再就“是否动手”逐次询问；P0/持久记忆写入仍须按“记忆边界·写入三问”逐条回答三问后执行，不因本闸门豁免。",
  "项目治理与文件：项目根只放 AGENTS.md、progress.md 与六目录（源码必需文件除外）；资产按六目录归位并登记 docs/资产台账.md，旧版本进 history；临时文件、一次性脚本、临时日志必须 tmp- 前缀并放统一临时根 ~/.agent-memory/tmp/<agent>/，长期脚本放 scripts/、长期日志放 logs/；项目与插件 trash/ 默认 3 天、最长 7 天自动清理，自动执行并审计；禁止在项目根、源码目录或系统临时目录散落。",
  "记忆边界：禁止把任务进度、待拍板、完成度、资产路径、临时状态、文件内容、日志、日期、agent 名或可变配置写入记忆；写入前逐条回答三问（没有它会做错？文件/系统查不到？30 天后仍成立？），全是为才写；每项目只存一条治理指针。",
  "Skill 使用：只展示插件自有 skill；全局级跨项目、项目级仅所属项目；P1 skill 在作用域匹配时加载；P0 索引中列出的 skill 在任务匹配时先加载正文；P2 候选未经确认不得作为正式流程；skill 与记忆冲突以用户最新确认为准。",
  "提请拍板：选择、批准、定范围或接受风险前，须加载 decision-briefing-seven-elements 输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再阻塞拍板。",
  "GLM 五问三查：方案/决策送 GLM 评审前，先用 Spec Kit 写 spec/plan/tasks 并加载 glm-five-whys-three-checks；每个决策/方案连续 5 个 Why 追到根因，逐项答“还能优化吗/其他更好方法吗/会造成冲突吗”；评审通过前不实施，不通过修改后再送；漏项不算通过。",
]);

/** 1.6.0-fixed-r2 预制基线 v2（8 条：新增任务完整性新文案；GLM 五问三查去 Spec Kit 硬依赖/只提问不自答/Why 到根因即止）。保留只读，供 v3 继承与旧库归属/回退/审计。 */
export const BASELINE_P0_V2 = Object.freeze([
  "决策：用户名、密码、邮箱、账号注册、系统初始化、删除文件、访问系统文件、切换模型、身份类操作、密钥/系统变量、登录/注册/设置，必须用户本人决定并当轮明确同意；出示凭据不等于授权使用。",
  "任务与方案：改动代码、文件、配置、安装、打包或删除前，按开工许可闸门：①先复述理解并给出方案/选项（把方案/评审/进度写入本项目 docs/、progress.md 不算动手）；②提出 P0 阻塞与 A 类（关键决策/范围类）疑问；③问题解决后明确问“是否开始动手”，收到明确许可才实施；指向已呈现/已落盘方案的主动开工指令视为步骤3完成，否则仍须先复述方案并一次确认。许可判定：许可只针对该问的回答或用户本人明确开工指令；需求描述（含祈使句“把X改成Y并打包”）只算需求；否定/条件/转述指向动手本身或外部能力/外部事件（不/先别/如果外部条件…/他人批准）不算许可，指向“不要再问/跳过讨论/如果你自己没疑问就直接开始”的仍算许可；示例词不作关键词匹配；对“是否开始动手”的肯定回答（好/可以/行/OK/开始）算许可，同一词在其他语境不算。带“你明白我的意思了吗/你是否能够更改和理解/你看看这个源码/能否修改”等探讨或确认问句不算许可；只读分析不算动手但不得顺带修改。副作用操作含改文件/配置、安装、打包、运行测试/构建/格式化/装依赖、远端推送/发版/外部API/发消息或邮件；纯只读命令除外。许可绑定刚复述的方案范围，实质变化须重新询问；在已许可范围内任务一次做完，不留尾巴。有 plugin-glm 时必须交其裁决，全绿（P2 及以上=0）后报告，不全绿修订重裁，调用失败视同不可用；无插件用 grill-me + 七要素咨询；已锁定的自动行为（清理、trash、P0 写入［须先走写入三问］、对话结论自动捕获、progress/台账登记；见 Skill 的锁定清单，清单外不得引用/扩大解释）视为已通过本闸门，不再就“是否动手”逐次询问；P0/持久记忆写入仍须按“记忆边界·写入三问”逐条回答三问后执行，不因本闸门豁免。",
  "任务完整性：一次做完任务，代码/安装/宿主配置/真实数据验证/文档/打包全做完才可交付；未完成不得说“已完成”，也不得把收尾留给用户。每做完一个功能即时汇报。",
  "项目治理与文件：项目根只放 AGENTS.md、progress.md 与六目录（源码必需文件除外）；资产按六目录归位并登记 docs/资产台账.md，旧版本进 history；临时文件、一次性脚本、临时日志必须 tmp- 前缀并放统一临时根 ~/.agent-memory/tmp/<agent>/，长期脚本放 scripts/、长期日志放 logs/；项目与插件 trash/ 默认 3 天、最长 7 天自动清理，自动执行并审计；禁止在项目根、源码目录或系统临时目录散落。",
  "记忆边界：禁止把任务进度、待拍板、完成度、资产路径、临时状态、文件内容、日志、日期、agent 名或可变配置写入记忆；写入前逐条回答三问（没有它会做错？文件/系统查不到？30 天后仍成立？），全是为才写；每项目只存一条治理指针。",
  "Skill 使用：只展示插件自有 skill；全局级跨项目、项目级仅所属项目；P1 skill 在作用域匹配时加载；P0 索引中列出的 skill 在任务匹配时先加载正文；P2 候选未经确认不得作为正式流程；skill 与记忆冲突以用户最新确认为准。",
  "提请拍板：选择、批准、定范围或接受风险前，须加载 decision-briefing-seven-elements 输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再阻塞拍板。",
  "GLM 五问三查：方案/决策送 GLM 评审前，先写成可审阅的 spec/plan/tasks 文档（Spec Kit 可选）；GLM 作为反方提问者只提问不自答；对每个关键决策/方案逐层追问 Why 到根因即止（不必凑满 5 层），并逐项问“还能优化吗/有其他更好的方法吗/会造成冲突吗”；作者逐项回答举证并修订后再送；通过前不实施，不通过修改后再送，漏项不算通过。",
]);

/** 1.6.0-fixed-r5 预制基线 v3（6 条）：继承 v2 的 决策/任务完整性/记忆边界/Skill 使用/提请拍板；任务与方案换精简版（通用开工闸门核心）；
 *  移除“项目治理与文件”（改由治理项目域项目铁律 + project-governance/project-file-governance 技能承担）与“GLM 五问三查”（由 builtin P0 技能 glm-five-whys-three-checks 承担）。 */
export const BASELINE_P0 = Object.freeze([
  BASELINE_P0_V2[0],
  "任务与方案：改动代码、文件、配置、安装、打包或删除前，按开工许可闸门：①先复述理解并给出方案/选项（把方案/评审/进度写入本项目 docs/ 或 progress.md 不算动手）；②提出 P0 阻塞与 A 类（关键决策/范围类）疑问；③无疑问后明确问用户“是否开始动手”，收到明确许可才实施。许可只针对“是否开始动手”的回答或用户本人明确开工指令；需求描述、探讨/确认问句、否定/条件或转述外部审批不算许可；许可绑定刚复述的方案范围。用户说“不要再问/如果你没有问题就直接开始”视为许可；已锁定的自动行为（清理、trash、P0 写入、对话结论自动捕获、progress/台账登记）视为已通过；P0/记忆写入仍走写入三问，不豁免。",
  BASELINE_P0_V2[2],
  BASELINE_P0_V2[4],
  BASELINE_P0_V2[5],
  BASELINE_P0_V2[6],
]);

/** 多版本只读基线组（legacy=旧 7 条；v2=1.6.0-fixed-r2 8 条；v3=1.6.0-fixed-r5 6 条）；归属/回退/审计用。 */
export const BASELINE_P0_VERSIONS = Object.freeze({ legacy: BASELINE_P0_LEGACY, v2: BASELINE_P0_V2, v3: BASELINE_P0 });
export const P0_BASELINE_VERSION = "v3";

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
