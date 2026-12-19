// 1.5.1：记忆写入闸门。纯函数，不依赖存储、CLI 或运行时。
// 口径：三问全绿；单条 ≤3000 token（CJK 1 token/字，其他 4 字符/token）；
// autoCapture 只允许 7 天临时沙盒，硬拒绝 fact/P0/P1/global/长 TTL。
// 只允许治理指针引用 AGENTS.md / progress.md / docs/资产台账.md。
import { estimateTokens } from "./p0-budget.mjs";
import {
  AUTO_CAPTURE_DEFAULT_TTL_DAYS,
  AUTO_CAPTURE_MAX_TTL_DAYS,
  autoCaptureTtlDays,
} from "./auto-capture-policy.mjs";

export const MEMORY_MAX_CHARS = 3000;

export const AUTO_CAPTURE_MAX_AGE_MS = AUTO_CAPTURE_MAX_TTL_DAYS * 86400000;
export const AUTO_CAPTURE_TAG = "auto-capture";

export const MEMORY_POINTER_FILES = Object.freeze([
  "AGENTS.md",
  "progress.md",
  "docs/资产台账.md",
]);

const ASSET_EXTENSIONS = [
  "md", "mjs", "cjs", "js", "jsx", "ts", "tsx", "json", "jsonc",
  "ps1", "psm1", "sh", "bash", "bat", "cmd", "py", "rb", "go", "rs", "java",
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "csv", "tsv", "log", "txt", "yml", "yaml", "toml", "ini", "cfg", "conf",
  "html", "htm", "css", "scss", "less",
  "exe", "dll", "so", "dylib", "node", "wasm", "sqlite", "db", "sql", "lock", "map",
].join("|");

const FILE_TOKEN_RE = new RegExp("[A-Za-z0-9._一-鿿-]+\\.(?:" + ASSET_EXTENSIONS + ")\\b", "gi");

const LABEL_RULES = [
  { re: /用户铁律/, label: "用户铁律" },
  { re: /修订/, label: "修订" },
  { re: /补丁/, label: "补丁" },
  { re: /备注/, label: "备注" },
  { re: /\[\s*铁律\s*\]/, label: "[铁律]" },
  { re: /\[\s*20[0-9xX]{2}\s*[-/年]/, label: "[20xx-" },
];

const STATE_RULES = [
  { re: /进度/, label: "进度" },
  { re: /完成度|完成率|完成百分比/, label: "完成度" },
  { re: /待办|待办事项|待办清单/, label: "待办" },
  { re: /待拍板|待批复|待审批|待确认|待定/, label: "待拍板" },
  { re: /下一步|接下来|后续安排|后续计划/, label: "下一步" },
  { re: /阻塞|卡点/, label: "阻塞" },
  { re: /返工|重做/, label: "返工" },
  { re: /进行中|已完成|未完成|尚未完成/, label: "任务状态" },
  { re: /剩余(?:工作|任务|项|时间|额度|预算)/, label: "剩余" },
  { re: /当前状态|任务状态|里程碑|排期|工期|截止日期|deadline/i, label: "任务状态" },
  { re: /临时状态|临时方案|临时文件|临时记录|临时|暂定|占位符|占位|草稿/, label: "临时状态" },
  { re: /当前版本|版本号/, label: "可变配置" },
  { re: /\bTODO\b|\bFIXME\b|\bWIP\b/i, label: "TODO" },
];

// 完整日期或年月标签：2026-12-07、2026/12、2026年12月7日。
const DATE_RE = /(?:^|[^\d])(?:19|20)\d{2}\s*[-/.年]\s*(?:0?[1-9]|1[0-2])(?:\s*[-/.月]\s*(?:0?[1-9]|[12]\d|3[01])\s*日?)?/;

const LOCATION_VERB_RE = /(?:脚本|文档|资产|文件|目录|文件夹|路径|位置)[^。；;\n]{0,8}(?:位于|放在|存放于|保存在|指向|路径(?:是|为))\s*[A-Za-z0-9._/\\一-鿿-]{1,80}/;
const LOCATION_DIR_RE = /(?:脚本|文档|资产|文件|目录|文件夹)[^。；;\n]{0,6}在\s*(?:docs|tools|engine|tests|scripts|runtime|archive|logs|gui|adapters|skills|models|src|dist)(?:[\\/]|\b)/i;
const LOCATION_LABEL_RE = /(?:路径|位置)\s*(?:是|为|：|:)\s*(?:docs|tools|engine|tests|scripts|runtime|archive|logs|gui|adapters|skills|models|src|dist)(?:[\\/]|\b)/i;

function deny(code, reason) {
  return { ok: false, code, reason };
}

function isPointerName(token) {
  const base = String(token).toLowerCase();
  return base === "agents.md" || base === "progress.md" || base === "资产台账.md";
}

/** 文本是否只由治理文件路径与少量说明连接词组成。 */
function isGovernancePointer(text, tokens) {
  if (!tokens.length) return false;
  if (!tokens.every(isPointerName)) return false;

  let rest = text;
  for (const token of [...new Set(tokens)].sort((a, b) => b.length - a.length)) {
    rest = rest.split(token).join(" ");
  }
  rest = rest.replace(/项目|治理|规范|指针|入口|文件|路径|位置|根目录|根|清单|列表|三份?|三个|三项|查看|阅读|详见|参考|见|位于|存放于|以及|和|与|及|等|请|的|是|为|docs/gi, "");
  rest = rest.replace(/[\s`"'“”‘’《》<>,，、;；:：/\\|·+&()[\]（）【】{}—\-_.!！?？]/g, "");
  return rest === "";
}

function findLabel(text) {
  const hit = LABEL_RULES.find((rule) => rule.re.test(text));
  return hit ? hit.label : "";
}

function findState(text, opts = {}) {
  const rules = opts.skipTemporary ? STATE_RULES.filter((rule) => rule.label !== "临时状态") : STATE_RULES;
  const hit = rules.find((rule) => rule.re.test(text));
  if (hit) return hit.label;
  return "";
}

function checkContent(text, opts = {}) {
  const label = findLabel(text);
  if (label) {
    return deny("MEMORY_LABEL", "包含禁止的文字标签：" + label + "；请删除标签，只保留稳定事实。");
  }

  if (opts.allowRuleText) {
    return { ok: true, code: "MEMORY_RULE_OK", reason: "P0 规则原文允许写入。" };
  }

  const state = opts.allowRuleText ? "" : findState(text, opts);
  if (state) {
    return deny("MEMORY_STATE", "包含可变状态/日期内容：" + state + "；进度、待办与临时状态应写入 progress.md。");
  }

  const tokens = text.match(FILE_TOKEN_RE) || [];

  if (isGovernancePointer(text, tokens)) {
    return { ok: true, code: "MEMORY_POINTER_OK", reason: "仅包含项目治理文件指针，允许写入。" };
  }

  if (tokens.length) {
    const offender = tokens.find((token) => !isPointerName(token)) || tokens[0];
    return deny(
      "MEMORY_ASSET",
      "包含具体资产路径：" + offender + "；记忆只允许治理指针，不记录单个脚本、文档或资产位置。",
    );
  }

  if (LOCATION_VERB_RE.test(text) || LOCATION_DIR_RE.test(text) || LOCATION_LABEL_RE.test(text)) {
    return deny("MEMORY_LOCATION", "包含脚本/文档/资产位置描述；请改为 AGENTS.md、progress.md、docs/资产台账.md 治理指针。");
  }

  return { ok: true, code: "MEMORY_OK", reason: "通过记忆写入闸门。" };
}

export function checkMemoryWrite(input) {
  const data = input && typeof input === "object" ? input : {};
  const text = String(data.text == null ? "" : data.text).trim();
  // 1.5.6：三问只约束 P0–P4（priority 0–4）；P5–P6 为摘要/归档，免三问。
  const priority = Number.isFinite(Number(data.priority)) ? Number(data.priority) : 4;
  const needQuestions = priority <= 4;

  if (!text) {
    return deny("MEMORY_EMPTY", "记忆正文为空，拒绝写入。");
  }

  if (needQuestions && (data.q1 !== true || data.q2 !== true || data.q3 !== true)) {
    return deny("MEMORY_GATE_Q", "P0–P4 三问未全绿：Q1/Q2/Q3 必须全部为 true 才允许写入；P5–P6 免三问。");
  }

  if (estimateTokens(text) > MEMORY_MAX_CHARS) {
    return deny(
      "MEMORY_MAX",
      "单条记忆超过 " + MEMORY_MAX_CHARS + " token（汉字按 1、英文按 4 字符/token 估算）；请拆成原子记忆或改为治理指针。",
    );
  }

  return checkContent(text, { allowRuleText: data.allowRuleText === true });
}

/**
 * autoCapture 临时沙盒：只允许 note + priority 5 或 4（默认捕获 P4，P5 兼容）+ ephemeral + 7 天 TTL + auto-capture 标签。
 * 不要求三问，但硬拒绝 fact/P0–P3/global/长 TTL/治理指针。
 */
export function checkAutoCapture(input) {
  const data = input && typeof input === "object" ? input : {};
  const text = String(data.text == null ? "" : data.text).trim();

  if (!text) {
    return deny("AUTOCAPTURE_EMPTY", "自动捕获正文为空，拒绝写入。");
  }
  if (String(data.kind || "") !== "note") {
    return deny("AUTOCAPTURE_KIND", "自动捕获只允许 kind=note；fact/user/tool 一律拒绝。");
  }
  if (Number(data.priority) !== 5 && Number(data.priority) !== 4) {
    return deny("AUTOCAPTURE_PRIORITY", "自动捕获只允许 priority=4（默认）或 5（兼容）；P0–P3/6+ 一律拒绝。");
  }
  if (data.ephemeral !== true) {
    return deny("AUTOCAPTURE_EPHEMERAL", "自动捕获必须 ephemeral=true；长期记录一律拒绝。");
  }
  if (String(data.scope || "project") === "global") {
    return deny("AUTOCAPTURE_SCOPE", "自动捕获只允许项目域；global 一律拒绝。");
  }
  const tags = Array.isArray(data.tags) ? data.tags.map((t) => String(t).toLowerCase()) : [];
  if (!tags.includes(AUTO_CAPTURE_TAG)) {
    return deny("AUTOCAPTURE_TAG", "自动捕获必须带 auto-capture 标签。");
  }
  const rawMaxTtlDays = data.maxTtlDays !== undefined ? data.maxTtlDays : data.ttlDays;
  const maxTtlDays = autoCaptureTtlDays({
    autoCaptureTtlDays: rawMaxTtlDays === undefined ? AUTO_CAPTURE_DEFAULT_TTL_DAYS : rawMaxTtlDays,
  });
  const expiresAt = Number(data.expiresAt || 0);
  const now = Date.now();
  if (!expiresAt || expiresAt <= now || expiresAt > now + maxTtlDays * 86400000 + 60000) {
    return deny(
      "AUTOCAPTURE_TTL",
      "自动捕获 TTL 必须在 " + maxTtlDays + " 天内（autoCaptureTtlDays 默认 " + AUTO_CAPTURE_DEFAULT_TTL_DAYS + "，可配 1–30）；缺失、过期或超期一律拒绝。",
    );
  }
  if (estimateTokens(text) > MEMORY_MAX_CHARS) {
    return deny("AUTOCAPTURE_MAX", "自动捕获单条超过 " + MEMORY_MAX_CHARS + " token。");
  }

  const content = checkContent(text, { skipTemporary: true });
  if (!content.ok) return content;
  if (content.code === "MEMORY_POINTER_OK") {
    return deny("AUTOCAPTURE_POINTER", "自动捕获不得写治理指针；治理指针只能由显式三问写入。");
  }
  return {
    ok: true,
    code: "AUTOCAPTURE_OK",
    reason: "临时捕获允许写入；7 天内按相关性召回，过期由带 auto-capture 标签清理规则回收。",
  };
}
