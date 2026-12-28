// agent-memory 核心引擎（宿主无关）：分域记忆 + 关键词/向量混合召回 + 摘要生成
// 数据目录：~/.agent-memory/{global.json, projects/<hash>.json, opts.json}
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { homedir, totalmem } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { JournalStore } from "./shard.mjs";
import { isIronRule, IRON_RULE_TAGS, ruleNorm, ruleSimilarity, rulePolarity } from "./iron-rule.mjs";
import { P0_BUDGET_TOKENS, P0_BUDGET_MIN, P0_BUDGET_MAX, estimateTokens } from "./p0-budget.mjs";
import { resolveDataDir } from "./paths.mjs";
import { redactText, normalizeRedactMode } from "./redact.mjs";
import { dedupeTextLinesDetailed } from "./text-dedupe.mjs";
import { sanitizeVerificationMeta } from "./memory-consumption-policy.mjs";
import { p0LowValueReason, lowValueOf, isGlobalNonP0, GLOBAL_NON_P0_ERROR } from "./priority-policy.mjs";
import { hasCompleteSemantics, pollutionReason } from "./habits.mjs";
import { VERSION } from "./version.mjs";
import { composeRecordFilter, layerOfRecord, layerCounts, parseLayerFilter } from "./v7/terms.mjs";
import { isToolLogRecord, normalizeRecordLayer, toolLogEnabled, toolLogTtlDays, toolLogDailyLimit, TOOL_LOG_TAG, TOOL_LAYER, applyToolLogDefaults, toolLogExpired } from "./tool-log-policy.mjs";
import { evaluateBaselineGuard } from "./p0-baseline.mjs";
import { classifyLongTerm, longTermSignature, normalizeLongTermFields, mergeLongTermFields, longTermSummaryOf, LONGTERM_TAG, LONGTERM_CATEGORIES } from "./longterm-memory.mjs";
import { goalBudgetTokens, normalizeGoalBudgetTokens, renderRecurrenceBlock, allocateGoalBudget, isRecurrenceRecord, RECURRENCE_BLOCK_MAX_TOKENS } from "./goal-budget.mjs";

// ── 常量（与 OpenCode 插件 1.1.0 语义对齐） ──
const ENTRY_PREFIX = "mem:";
const RECENT_KEY = "meta:recent";
const FACTS_KEY = "meta:facts";
const COUNT_KEY = "meta:count";
const VEC_PREFIX = "vec:";
const VEC_META = "vec:meta";
// 1.5.13 检索热路径优化：返回边界深拷贝，与 shard.mjs 的 clone 同语义（undefined 原样）。
const cloneJson = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const FACT_KIND = "fact";
const SCOPE_PROJECT = "project";
const SCOPE_GLOBAL = "global";
// 1.4.7 二维模型：scope=session 是作用域，不是优先级；P2/P3 只是它的注入级别。
const SCOPE_SESSION = "session";
const GLOBAL_OWNER = "*";
const RULE_TAG = "iron";

const MAX_TEXT = 4000;
const MAX_TITLE = 200;

// 1.6.0（GLM 1.6.0 初检 P2-2）：查询/列表条件选项白名单，未知键必须拒绝而不是静默忽略。
const SEARCH_OPTION_KEYS = new Set(["scope", "limit", "excludeRules", "includeToolLog", "layer", "layers", "kind", "tag", "tags", "status", "disabled", "title", "condScope"]);
const LIST_OPTION_KEYS = new Set(["scope", "limit", "includeDisabled", "includeToolLog", "layer", "layers", "kind", "tag", "tags", "status", "disabled", "title", "condScope"]);
function firstUnknownOptionKey(options, allowed) {
  for (const k of Object.keys(options || {})) {
    if (!allowed.has(k)) return k;
  }
  return "";
}

// 1.5.13：自动结论可选来源字段（origin/captureKind）透传；只保留契约字段，不存绝对路径。
function sanitizeCaptureKind(value) {
  if (typeof value !== "string") return "";
  const s = value.trim();
  return s ? s.slice(0, 40) : "";
}
function sanitizeOptionalOrigin(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const s = (v, n) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : "");
  const origin = {
    host: s(value.host, 32),
    sessionKey: s(value.sessionKey, 64),
    turnKey: s(value.turnKey, 64),
    viaHandoff: value.viaHandoff === true,
    syncKey: s(value.syncKey, 128),
  };
  if (Number.isFinite(Number(value.capturedAt)) && Number(value.capturedAt) > 0) origin.capturedAt = Number(value.capturedAt);
  if (Number.isFinite(Number(value.turnTs)) && Number(value.turnTs) > 0) origin.turnTs = Number(value.turnTs);
  if (Array.isArray(value.influencedBy)) {
    const ids = [...new Set(value.influencedBy.filter((x) => typeof x === "string" && x).map((x) => x.slice(0, 128)))].slice(0, 3);
    if (ids.length) origin.influencedBy = ids;
  }
  return origin.host || origin.sessionKey || origin.syncKey || origin.turnKey ? origin : null;
}
const MAX_TOKENS = 48;
const MAX_CJK_TOKENS = 36;
const MIN_TOKEN_LEN = 2;
const CONTEXT_HEADROOM = 400;
const VEC_COS_BASELINE = 0.35;
const VEC_COS_GAIN = 12;
const VEC_RETRY_MS = 60000;

export const DEFAULTS = {
  isolate: true,
  hotWindow: 5000,
  factMax: 2000,
  globalMax: 4,
  // 1.4.7 整改（评审升级报告）：全局域跨项目注入的优先级门槛（P0–P6）。
  // 1.5.12 B 方案：默认 0 = 全局只共享 P0 铁律；设 4 可恢复旧行为（允许 P1–P4 全局参与动态召回）。
  globalPriorityMax: 0,
  globalWeight: 0.85,
  halfLifeDays: 14,
  contextBudget: 1500,
  contextMaxItems: 5,
  // 1.4.4：铁律独立预算，不占历史召回额度（评审 P1-3）。
  rulesBudget: 600,
  // P0 预算（tokens，可编辑；CLI/GUI 同一参数 key，默认 2700）。
  p0BudgetTokens: P0_BUDGET_TOKENS,
  // 1.4.6（唯一记忆前提）：默认每轮注入；N>1 才是低频降级模式。
  // 记忆是模型唯一的历史上下文来源，不能 8 轮里只看 1 轮。
  hookInjectEvery: 1,
  cacheTtlMs: 45000,
  trimBatch: 32,
  redact: "balanced",
  suggestRepeats: true,
  habitMin: 3,
  autoGui: true,
  // 1.4.4：自动捕获用户提问的开关（评审 P0-2）。off=不写；prompt=长提问写 note；all=连短提问也写。
  // 1.5.12 P0 第二批（用户批准）：默认 prompt，捕获项目域 P4 ephemeral≤7 天（带 auto-capture 标签）；可关。
  autoCapture: "prompt",
  // 每个项目每天自动捕获上限（默认 30；超限停止捕获）。
  autoCaptureDailyMax: 30,
  // 自动捕获临时笔记有效期（天）：默认 7，可配 1–30（opt-in，越长本地库/每日备份留存越久）。
  autoCaptureTtlDays: AUTO_CAPTURE_DEFAULT_TTL_DAYS,
  // 1.6.0 修复轮 F1：工具调用流水（A 层原始归档，不进 M 计数/自动注入/搜索默认；默认 30 天 TTL，每项目每日 100 条上限）。
  toolLogEnabled: true,
  toolLogTtlDays: 30,
  toolLogDailyMax: 100,
  // 1.6.0-fixed-r2 M3 T306：/goal 与防复犯块的独立预算槽（默认 512，可配 200–2000，修改需用户授权；不占 p0BudgetTokens）。
  goalBudgetTokens: 512,
  // 1.5.13 跨 agent 对话结论共享（P4 临时，不写 fact/global/P0；代码/安装包默认 off，本机由用户批准显式 on）
  autoConclusion: "off",
  autoConclusionDailyMax: 20,
  autoConclusionMaxChars: 1200,
  autoConclusionFirstTurn: "on",
  autoConclusionFirstTurnMax: 1,
  conversationSyncStaleSec: 30,
  conversationSyncBudgetMs: 800,
  conversationRoots: {},
  // 1.4.2 低频注入门控（与插件/Pi hook 同一套公式）
  // 1.4.6（唯一记忆前提）：默认关闭，每轮注入；显式开 true 才走低频降级。
  contextGate: false,
  contextBudgetRatio: 0.004,
  contextRefreshRatio: 0.15,
  contextPromptBaseline: 30000,
  // 1.4.3 日志 / 备份 / 端口
  logMaxBytes: 5 * 1024 * 1024,
  logKeep: 3,
  backupPartialDays: 30,
  backupGlobalDays: 30,
  guiPort: 8784,
  // 1.5.13 R2 Node 根因治理：后端内存预算（MB）、GUI openMemory 缓存上限与重启模式（默认 warn-only，仅告警不自动重启）。
  // 1.5.14 追加校准：默认软线 1024MB / 硬线 2048MB（匹配真实稳态 RSS 观察到 600–800MB 以上与硬触发 1025–1062MB）。
  nodeMemorySoftMB: 1024,
  nodeMemoryHardMB: 2048,
  nodeMemCacheMax: 4,
  nodeMemoryRestartMode: "warn-only",
};

export const OPTION_KEYS = [
  "isolate",
  "hotWindow",
  "factMax",
  "globalMax",
  "globalPriorityMax",
  "globalWeight",
  "halfLifeDays",
  "contextBudget",
  "contextMaxItems",
  "rulesBudget",
  "p0BudgetTokens",
  "hookInjectEvery",
  "cacheTtlMs",
  "trimBatch",
  "redact",
  "suggestRepeats",
  "autoCaptureDailyMax",
  "autoCaptureTtlDays",
  "toolLogEnabled",
  "toolLogTtlDays",
  "toolLogDailyMax",
  "goalBudgetTokens",
  "autoCapture",
  "autoConclusion",
  "autoConclusionDailyMax",
  "autoConclusionMaxChars",
  "autoConclusionFirstTurn",
  "autoConclusionFirstTurnMax",
  "conversationSyncStaleSec",
  "conversationSyncBudgetMs",
  "conversationRoots",
  "habitMin",
  "autoGui",
  "contextGate",
  "contextBudgetRatio",
  "contextRefreshRatio",
  "contextPromptBaseline",
  "logMaxBytes",
  "logKeep",
  "backupPartialDays",
  "backupGlobalDays",
  "guiPort",
  "nodeMemorySoftMB",
  "nodeMemoryHardMB",
  "nodeMemCacheMax",
  "nodeMemoryRestartMode",
];

// 1.5.14 P2-1（003 FR-001/T201）：restart 准入契约。
// “启动 RSS”取本模块加载时的进程 RSS（不随运行时间漂移）；物理内存取 os.totalmem()。
// 判据：显式 soft/hard + 128≤soft<hard≤8192 + hard≤物理内存75% + soft≥启动RSS×1.25。
export const RESTART_ADMISSION_POLICY = Object.freeze({
  minSoftMB: 128,
  maxHardMB: 8192,
  hardPhysicalMemRatio: 0.75,
  softStartupRssRatio: 1.25,
});
export const PROCESS_STARTUP_RSS_MB = Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
export const PHYSICAL_MEMORY_TOTAL_MB = Math.round((totalmem() / 1048576) * 10) / 10;

/** 纯函数：评估 restart 准入；不读不写 opts/文件，供配置加载、启动、运行时应用与 autoGate 共用。 */
export function evaluateRestartAdmission(input = {}) {
  const requested = input && input.requestedMode === "restart" ? "restart" : "warn-only";
  const softMB = Number(input && input.softMB);
  const hardMB = Number(input && input.hardMB);
  const totalMemMB = Number(input && input.totalMemMB);
  const startupRssMB = Number(input && input.startupRssMB);
  const out = {
    applicable: requested === "restart",
    requestedMode: requested,
    effectiveMode: "warn-only",
    admitted: false,
    degraded: false,
    reasons: [],
    explicitSoft: !!(input && input.explicitSoft === true),
    explicitHard: !!(input && input.explicitHard === true),
    softMB: Number.isFinite(softMB) ? softMB : null,
    hardMB: Number.isFinite(hardMB) ? hardMB : null,
    totalMemMB: Number.isFinite(totalMemMB) && totalMemMB > 0 ? Math.round(totalMemMB * 10) / 10 : null,
    startupRssMB: Number.isFinite(startupRssMB) && startupRssMB > 0 ? Math.round(startupRssMB * 10) / 10 : null,
    hardPhysicalLimitMB: null,
    softMinForStartupRssMB: null,
  };
  if (requested !== "restart") return out;
  if (!out.explicitSoft || !out.explicitHard) out.reasons.push("missing-explicit-threshold");
  if (
    !Number.isInteger(softMB) || !Number.isInteger(hardMB) ||
    softMB < RESTART_ADMISSION_POLICY.minSoftMB || softMB > RESTART_ADMISSION_POLICY.maxHardMB ||
    hardMB < RESTART_ADMISSION_POLICY.minSoftMB || hardMB > RESTART_ADMISSION_POLICY.maxHardMB ||
    !(hardMB > softMB)
  ) out.reasons.push("range-or-order");
  if (out.totalMemMB !== null) {
    out.hardPhysicalLimitMB = Math.floor(out.totalMemMB * RESTART_ADMISSION_POLICY.hardPhysicalMemRatio * 10) / 10;
    if (Number.isFinite(hardMB) && hardMB > out.totalMemMB * RESTART_ADMISSION_POLICY.hardPhysicalMemRatio) out.reasons.push("hard-over-physical-75pct");
  } else {
    out.reasons.push("physical-memory-unknown");
  }
  if (out.startupRssMB !== null) {
    out.softMinForStartupRssMB = Math.ceil(out.startupRssMB * RESTART_ADMISSION_POLICY.softStartupRssRatio * 10) / 10;
    if (Number.isFinite(softMB) && softMB < out.startupRssMB * RESTART_ADMISSION_POLICY.softStartupRssRatio) out.reasons.push("soft-below-startup-rss-1.25x");
  } else {
    out.reasons.push("startup-rss-unknown");
  }
  out.admitted = out.reasons.length === 0;
  out.degraded = !out.admitted;
  out.effectiveMode = out.admitted ? "restart" : "warn-only";
  return out;
}

/** 合并默认值 + 全局覆盖 + agent 覆盖（读快照与读快写 opts 缓存共用）；ctx 可传启动 RSS/物理内存/actor。 */
function normalizeOptions(raw, agent, ctx) {
  const overrides =
    raw && typeof raw === "object" && raw.set && typeof raw.set === "object" ? raw.set : {};
  const agentKey = typeof agent === "string" ? agent.trim().toLowerCase() : "";
  const agentOverrides =
    agentKey && raw && typeof raw === "object" && raw.agents && raw.agents[agentKey] &&
    raw.agents[agentKey].set && typeof raw.agents[agentKey].set === "object"
      ? raw.agents[agentKey].set
      : {};
  const merged = Object.assign({}, DEFAULTS, overrides, agentOverrides);
  const num = (value, def, min, max) => {
    const n = typeof value === "number" && Number.isFinite(value) ? value : Number(value);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const w =
    typeof merged.globalWeight === "number" ? merged.globalWeight : DEFAULTS.globalWeight;
  const nSoft = num(merged.nodeMemorySoftMB, DEFAULTS.nodeMemorySoftMB, 128, 8192);
  let nHard = num(merged.nodeMemoryHardMB, DEFAULTS.nodeMemoryHardMB, 128, 8192);
  if (nHard <= nSoft) nHard = Math.min(8192, nSoft + 1);
  if (nHard <= nSoft) { nSoft = 8191; nHard = 8192; }
  // P2-1：restart 请求必须过准入；不通过只让“本次运行的有效模式”=warn-only（诊断随 params 返回，不改写 opts）。
  const admissionCtx = ctx && typeof ctx === "object" ? ctx : {};
  const requestedRestartMode = merged.nodeMemoryRestartMode === "restart" ? "restart" : "warn-only";
  const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const explicitSoft = hasOwn(overrides, "nodeMemorySoftMB") || hasOwn(agentOverrides, "nodeMemorySoftMB");
  const explicitHard = hasOwn(overrides, "nodeMemoryHardMB") || hasOwn(agentOverrides, "nodeMemoryHardMB");
  const restartAdmission = evaluateRestartAdmission({
    requestedMode: requestedRestartMode,
    softMB: nSoft,
    hardMB: nHard,
    explicitSoft,
    explicitHard,
    totalMemMB: Number(admissionCtx.totalMemMB) > 0 ? Number(admissionCtx.totalMemMB) : PHYSICAL_MEMORY_TOTAL_MB,
    startupRssMB: Number(admissionCtx.startupRssMB) > 0 ? Number(admissionCtx.startupRssMB) : PROCESS_STARTUP_RSS_MB,
  });
  return {
    isolate: merged.isolate !== false,
    hotWindow: num(merged.hotWindow, DEFAULTS.hotWindow, 500, 10000),
    factMax: num(merged.factMax, DEFAULTS.factMax, 100, 10000),
    globalMax: num(merged.globalMax, DEFAULTS.globalMax, 0, 12),
    globalPriorityMax: num(merged.globalPriorityMax, DEFAULTS.globalPriorityMax, 0, 6),
    globalWeight: Math.min(1, Math.max(0.1, w)),
    halfLifeDays: num(merged.halfLifeDays, DEFAULTS.halfLifeDays, 1, 365),
    contextBudget: num(merged.contextBudget, DEFAULTS.contextBudget, 1000, 20000),
    contextMaxItems: num(merged.contextMaxItems, DEFAULTS.contextMaxItems, 1, 24),
    rulesBudget: num(merged.rulesBudget, DEFAULTS.rulesBudget, 200, 4000),
    p0BudgetTokens: num(merged.p0BudgetTokens, DEFAULTS.p0BudgetTokens, P0_BUDGET_MIN, P0_BUDGET_MAX),
    hookInjectEvery: num(merged.hookInjectEvery, DEFAULTS.hookInjectEvery, 1, 30),
    cacheTtlMs: num(merged.cacheTtlMs, DEFAULTS.cacheTtlMs, 5000, 300000),
    trimBatch: num(merged.trimBatch, DEFAULTS.trimBatch, 1, 128),
    redact: normalizeRedactMode(merged.redact),
    suggestRepeats: merged.suggestRepeats !== false,
    habitMin: num(merged.habitMin, DEFAULTS.habitMin, 2, 10),
    autoGui: merged.autoGui !== false,
    autoCapture: ["off", "prompt", "all"].includes(String(merged.autoCapture))
      ? String(merged.autoCapture)
      : DEFAULTS.autoCapture,
    autoCaptureDailyMax: num(merged.autoCaptureDailyMax, DEFAULTS.autoCaptureDailyMax, 1, 500),
    autoCaptureTtlDays: num(merged.autoCaptureTtlDays, DEFAULTS.autoCaptureTtlDays, 1, AUTO_CAPTURE_MAX_TTL_DAYS),
    toolLogEnabled: !(merged.toolLogEnabled === false || ["off", "false", "0"].includes(String(merged.toolLogEnabled).toLowerCase())),
    toolLogTtlDays: num(merged.toolLogTtlDays, DEFAULTS.toolLogTtlDays, 1, 90),
    toolLogDailyMax: num(merged.toolLogDailyMax, DEFAULTS.toolLogDailyMax, 1, 500),
    goalBudgetTokens: num(merged.goalBudgetTokens, DEFAULTS.goalBudgetTokens, 200, 2000),
    autoConclusion: merged.autoConclusion === "on" ? "on" : "off",
    autoConclusionDailyMax: num(merged.autoConclusionDailyMax, DEFAULTS.autoConclusionDailyMax, 1, 500),
    autoConclusionMaxChars: num(merged.autoConclusionMaxChars, DEFAULTS.autoConclusionMaxChars, 200, 4000),
    autoConclusionFirstTurn: merged.autoConclusionFirstTurn === "off" ? "off" : "on",
    autoConclusionFirstTurnMax: num(merged.autoConclusionFirstTurnMax, DEFAULTS.autoConclusionFirstTurnMax, 0, 3),
    conversationSyncStaleSec: num(merged.conversationSyncStaleSec, DEFAULTS.conversationSyncStaleSec, 5, 300),
    conversationSyncBudgetMs: num(merged.conversationSyncBudgetMs, DEFAULTS.conversationSyncBudgetMs, 200, 3000),
    conversationRoots: merged.conversationRoots === "none" ? "none" : (merged.conversationRoots && typeof merged.conversationRoots === "object" && !Array.isArray(merged.conversationRoots) ? merged.conversationRoots : {}),
    contextGate: merged.contextGate !== false,
    contextBudgetRatio: Math.min(0.02, Math.max(0.001, Number(merged.contextBudgetRatio) || DEFAULTS.contextBudgetRatio)),
    contextRefreshRatio: Math.min(0.5, Math.max(0.05, Number(merged.contextRefreshRatio) || DEFAULTS.contextRefreshRatio)),
    contextPromptBaseline: num(merged.contextPromptBaseline, DEFAULTS.contextPromptBaseline, 0, 200000),
    logMaxBytes: num(merged.logMaxBytes, DEFAULTS.logMaxBytes, 1024 * 1024, 100 * 1024 * 1024),
    logKeep: num(merged.logKeep, DEFAULTS.logKeep, 1, 20),
    backupPartialDays: num(merged.backupPartialDays, DEFAULTS.backupPartialDays, 1, 365),
    backupGlobalDays: num(merged.backupGlobalDays, DEFAULTS.backupGlobalDays, 1, 365),
    guiPort: num(merged.guiPort, DEFAULTS.guiPort, 1024, 65535),
    nodeMemorySoftMB: nSoft,
    nodeMemoryHardMB: nHard,
    nodeMemCacheMax: num(merged.nodeMemCacheMax, DEFAULTS.nodeMemCacheMax, 1, 8),
    nodeMemoryRestartMode: restartAdmission.effectiveMode,
    nodeMemoryRestartRequested: requestedRestartMode,
    nodeMemoryRestartEffective: restartAdmission.effectiveMode,
    nodeMemoryRestartAdmission: restartAdmission,
  };
}

// 数据目录单一入口（1.4.7）：沙箱变量 AGENT_MEMORY_DIR 存在时整体改道，宿主不设则仍是 ~/.agent-memory
const DATA_DIR = resolveDataDir();
const PROJECTS_DIR = join(DATA_DIR, "projects");
const GLOBAL_FILE = join(DATA_DIR, "global.json");
const OPTS_FILE = join(DATA_DIR, "opts.json");

// ── 小工具 ──
function clamp(text, limit) {
  const s = String(text === undefined || text === null ? "" : text);
  return s.length > limit ? s.slice(0, limit) + "…[已截断]" : s;
}

function firstLine(text, limit = MAX_TITLE) {
  const line = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return clamp(line || "(无标题)", limit);
}

function compactLength(text) {
  return String(text || "").replace(/\s+/g, "").length;
}

function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && typeof value.n === "number") return value.n;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function safeJson(value, limit = 600) {
  try {
    const s = JSON.stringify(value);
    if (typeof s !== "string") return String(value);
    return s.length > limit ? s.slice(0, limit) + "…" : s;
  } catch {
    return "[unserializable]";
  }
}

let seq = 0;
function makeKey() {
  seq = (seq + 1) % 1000;
  const ts = String(Date.now()).padStart(16, "0");
  const rand = Math.random().toString(36).slice(2, 8);
  return `${ENTRY_PREFIX}${ts}-${String(seq).padStart(3, "0")}-${rand}`;
}

function sanitizeKey(input) {
  const s = String(input || "").replace(/[^A-Za-z0-9._-]+/g, "_");
  return s.length > 96 ? s.slice(0, 96) : s;
}

function shortHash(input) {
  let h = 5381;
  const s = String(input || "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.codePointAt(i)) | 0;
  return (h >>> 0).toString(16);
}

// ── 分词 / 打分（移植自 1.1.0） ──
const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "you", "are", "was", "not", "but",
  "can", "all", "get", "has", "had", "how", "its", "our", "out", "use", "who",
  "why", "let", "put", "try", "one", "two", "new", "old", "see", "say", "way",
  "may", "any", "now", "yes", "into", "from", "about", "would", "could",
  "should", "there", "their", "them", "then", "than", "when", "what", "which",
  "你的", "我们", "这个", "那个", "什么", "怎么", "可以", "一下", "就是", "不是",
  "还有", "然后", "如果", "因为", "所以", "但是", "以及", "需要", "一个", "已经",
]);

function isWordChar(code) {
  if (code >= 48 && code <= 57) return true;
  if (code >= 65 && code <= 90) return true;
  if (code >= 97 && code <= 122) return true;
  if (code === 95 || code === 45) return true;
  if (code >= 0x4e00 && code <= 0x9fff) return true;
  if (code >= 0x3040 && code <= 0x30ff) return true;
  if (code >= 0xac00 && code <= 0xd7af) return true;
  return false;
}

function isCJK(code) {
  return code >= 0x4e00 && code <= 0x9fff;
}

function tokenize(text) {
  const runs = [];
  let run = "";
  for (const ch of String(text || "")) {
    const code = ch.codePointAt(0);
    if (isWordChar(code)) run += ch;
    else if (run) {
      runs.push(run);
      run = "";
    }
  }
  if (run) runs.push(run);

  const seen = new Set();
  const out = [];
  const push = (t, minLen = MIN_TOKEN_LEN) => {
    if (!t || t.length < minLen) return;
    if (STOPWORDS.has(t)) return;
    if (seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  // 1.4.4 评审修复（P1-4）：英文/数字词优先入列（技术词信号最强且数量少），
  // 中文二字组不再截断在前 13 个字；长段落按比例均匀取样，整句主题都能命中。
  for (const r of runs) {
    if (!isCJK(r.codePointAt(0))) push(r.toLowerCase());
  }
  const cjkRuns = runs.filter((r) => isCJK(r.codePointAt(0)));
  const bigramTotal = cjkRuns.reduce((n, r) => n + Math.max(0, r.length - 1), 0);
  for (const r of cjkRuns) {
    if (r.length === 1) {
      push(r, 1);
      continue;
    }
    const keys = r.length - 1;
    const slots = bigramTotal <= MAX_CJK_TOKENS
      ? keys
      : Math.max(1, Math.floor((keys * MAX_CJK_TOKENS) / bigramTotal));
    const step = keys / slots;
    for (let j = 0; j < slots; j++) {
      const i = Math.min(keys - 1, Math.floor(j * step));
      push(r.slice(i, i + 2), 1);
    }
  }
  return out.slice(0, MAX_TOKENS);
}

function scoreEntry(record, tokens, now, opts, scopeOf) {
  if (!record || typeof record !== "object") return 0;
  const tags = (Array.isArray(record.tags) ? record.tags.join(" ") : "").toLowerCase();
  const title = String(record.title || "").toLowerCase();
  const body = String(record.text || "").toLowerCase();
  let tagHits = 0;
  let titleHits = 0;
  let bodyHits = 0;
  for (const token of tokens) {
    if (tags && tags.indexOf(token) >= 0) tagHits++;
    if (title && title.indexOf(token) >= 0) titleHits++;
    if (body && body.indexOf(token) >= 0) bodyHits++;
  }
  if (tagHits + titleHits + bodyHits <= 0) return 0;
  // 1.4.4 评审修复（P1-5）：正文命中按长度归一。2400 字的整块日志不再靠体量
  // 天然霸榜，20 字的精准事实在同等命中下能排到前面。
  const bodyWeight = 1 / Math.sqrt(1 + body.length / 800);
  let score = tagHits * 4 + titleHits * 3 + bodyHits * bodyWeight;
  if (record.kind === "user") score += 3;
  else if (record.kind === "note") score += 2;
  else if (record.kind === FACT_KIND) score += 3;
  // 评审 P1-7：工具调用记录含完整命令文本（常含查询词），不降权会回声霸榜。
  else if (record.kind === "tool") score *= 0.5;
  // 自动捕获的流水（ephemeral）与 P5–P6 低优先条目降权，避免挤掉真事实。
  if (record.ephemeral === true) score *= 0.6;
  const prio = record.priority === undefined ? 4 : Number(record.priority);
  if (Number.isFinite(prio) && prio >= 5) score *= Math.pow(0.75, Math.min(4, prio - 4));
  if (scopeOf(record) === SCOPE_GLOBAL) score *= opts.globalWeight;
  const ts = typeof record.ts === "number" ? record.ts : now;
  const ageDays = Math.max(0, (now - ts) / 86400000);
  if (record.kind === FACT_KIND) return score;
  return score / (1 + ageDays / Math.max(1, opts.halfLifeDays));
}

// ── 结构化事实（1.3.0）：版本过滤 / 一跳实体扩展 / 时间解析 ──
const VERSIONABLE_ATTRS = new Set([
  "常驻城市", "常用饮品", "构建工具", "宠物", "岗位", "负责人", "技术栈",
  "工位号", "常用端口", "值班时段", "文档模板", "发布窗口",
]);
const OWNER_ATTRS = new Set(["常驻城市", "常用饮品", "构建工具", "宠物", "岗位"]);

function factNorm(text) {
  return String(text || "").toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]+/g, "");
}
function factClean(text) {
  return String(text || "").replace(/[「」"“”'‘’]/g, "").replace(/[。.!！?？]+$/g, "").replace(/\s+/g, " ").trim();
}
function factEntity(text) {
  return factClean(text).replace(/\s+/g, "").replace(/项目$/, "");
}
function factDateTs(text) {
  const m = String(text || "").match(/(\d{4})[-/年](\d{1,2})(?:[-/月](\d{1,2})日?)?/);
  if (!m) return 0;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3] || 1);
  if (!y || !mo || mo > 12 || d > 31) return 0;
  return Date.UTC(y, mo - 1, d);
}
function factAttr(text) {
  const a = factClean(text);
  if (/常驻|城市|住在/.test(a)) return "常驻城市";
  if (/喝|饮品|饮料/.test(a)) return "常用饮品";
  if (/构建|工具/.test(a)) return "构建工具";
  if (/宠物|养/.test(a)) return "宠物";
  if (/岗位|职位|角色/.test(a)) return "岗位";
  if (/负责人|负责/.test(a)) return "负责人";
  if (/技术栈|框架/.test(a)) return "技术栈";
  if (/工位/.test(a)) return "工位号";
  if (/端口/.test(a)) return "常用端口";
  if (/值班/.test(a)) return "值班时段";
  if (/模板/.test(a)) return "文档模板";
  if (/发布窗口/.test(a)) return "发布窗口";
  if (/启动/.test(a)) return "启动日";
  if (/事件|哪一天|什么时候/.test(a)) return "事件";
  return a;
}
function factMake(record, subject, attribute, value, validFrom) {
  const s = factEntity(subject), a = factAttr(attribute), v = factClean(value);
  if (!s || !a || !v) return null;
  return { subject: s, attribute: a, value: v, validFrom: validFrom || 0, record };
}
function factParse(record) {
  if (!record || (record.kind !== FACT_KIND && record.kind !== "note")) return null;
  const raw = String(record.text || "").replace(/\s+/g, " ").trim();
  if (!raw || raw.length > 800) return null;
  const ts = typeof record.ts === "number" ? record.ts : 0;
  let m = null;
  m = raw.match(/^(.+?)的(.+?)在(\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?)时(?:是|为)(.+)$/);
  if (m) { const d = factDateTs(m[3]); if (d) return factMake(record, m[1], m[2], m[4], d); }
  m = raw.match(/^(.+?)的(.+?)(?:自|从)?(\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?)(?:起|开始)?(?:改为|更新为|变为|调整为)(.+)$/);
  if (m) { const d = factDateTs(m[3]); if (d) return factMake(record, m[1], m[2], m[4], d); }
  m = raw.match(/^(.+?)项目的负责人(?:是|为)(.+)$/);
  if (m) return factMake(record, m[1], "负责人", m[2], ts);
  m = raw.match(/^(.+?)负责(.+?)项目$/);
  if (m) return factMake(record, m[2], "负责人", m[1], ts);
  m = raw.match(/^(.+?)常驻(.+)$/);
  if (m) return factMake(record, m[1], "常驻城市", m[2], ts);
  m = raw.match(/^(.+?)最常喝(.+)$/);
  if (m) return factMake(record, m[1], "常用饮品", m[2], ts);
  m = raw.match(/^(.+?)的主力构建工具是(.+)$/);
  if (m) return factMake(record, m[1], "构建工具", m[2], ts);
  m = raw.match(/^(.+?)养了一只(.+)$/);
  if (m) return factMake(record, m[1], "宠物", m[2], ts);
  m = raw.match(/^(.+?)的岗位是(.+)$/);
  if (m) return factMake(record, m[1], "岗位", m[2], ts);
  m = raw.match(/^(.+?)项目的技术栈是(.+)$/);
  if (m) return factMake(record, m[1], "技术栈", m[2], ts);
  m = raw.match(/^(.+?)项目启动于(.+)$/);
  if (m) return factMake(record, m[1], "启动日", m[2], ts);
  m = raw.match(/^(.+?)项目在(.+?)(完成|通过|迁移|上线|修复|开源|切换|发布)(.+)$/);
  if (m) return factMake(record, m[1], "事件", m[3] + m[4], factDateTs(m[2]) || ts);
  m = raw.match(/^(.+?)的(.+?)(?:是|为)(.+)$/);
  if (m) return factMake(record, m[1], m[2], m[3], ts);
  return null;
}
const factParsedCache = new WeakMap();
function factOf(record) {
  if (!record || typeof record !== "object") return null;
  if (factParsedCache.has(record)) return factParsedCache.get(record);
  const f = factParse(record);
  factParsedCache.set(record, f);
  return f;
}
function factIndexFor(records) {
  const byKey = new Map(), bySubject = new Map(), subjects = new Set();
  for (const record of records || []) {
    const f = factOf(record);
    if (!f) continue;
    const key = f.subject + "|" + f.attribute;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(f);
    if (!bySubject.has(f.subject)) bySubject.set(f.subject, []);
    bySubject.get(f.subject).push(f);
    subjects.add(f.subject);
  }
  return { byKey, bySubject, subjects };
}
function factQueryAttr(query) {
  const q = String(query || "");
  if (/工位/.test(q)) return "工位号";
  if (/端口/.test(q)) return "常用端口";
  if (/值班/.test(q)) return "值班时段";
  if (/模板/.test(q)) return "文档模板";
  if (/发布窗口/.test(q)) return "发布窗口";
  if (/宠物|养了|猫|狗|鹦鹉|兔|仓鼠|雪貂|龙猫/.test(q)) return "宠物";
  if (/城市|常驻|住在|哪里人/.test(q)) return "常驻城市";
  if (/喝|饮品|饮料/.test(q)) return "常用饮品";
  if (/工具|构建/.test(q)) return "构建工具";
  if (/技术栈|框架/.test(q)) return "技术栈";
  if (/启动/.test(q)) return "启动日";
  if (/岗位|职位|角色/.test(q)) return "岗位";
  if (/负责人|谁负责/.test(q)) return "负责人";
  if (/哪一天|什么时候|何时|日期/.test(q)) return "事件";
  return "";
}
function factIntent(query, index) {
  const q = String(query || ""), qn = factNorm(q);
  const dateTs = factDateTs(q);
  const historical = !!dateTs && /时|时候|当时|截至|之前|以前|那时|在\s*\d{4}/.test(q) && !/现在|当前|目前|最新|如今/.test(q);
  const subjects = [];
  for (const subject of index.subjects) {
    if (subject.length >= 2 && qn.includes(factNorm(subject))) subjects.push(subject);
  }
  subjects.sort((a, b) => b.length - a.length);
  let project = "";
  for (const subject of subjects) {
    const list = index.bySubject.get(subject) || [];
    if (list.some((f) => f.attribute === "负责人")) { project = subject; break; }
  }
  return {
    query: q, qn, dateTs, mode: historical ? "historical" : "current",
    attribute: factQueryAttr(q), subjects, project,
    asksOwner: /负责人|谁负责|负责.*的人|谁在负责/.test(q),
  };
}
function factBest(list, attribute, intent) {
  if (!list || !list.length) return null;
  const filtered = attribute ? list.filter((f) => f.attribute === attribute) : list.slice();
  if (!filtered.length) return null;
  filtered.sort((a, b) => (a.validFrom || 0) - (b.validFrom || 0));
  if (intent && intent.mode === "historical" && intent.dateTs) {
    const before = filtered.filter((f) => (f.validFrom || 0) <= intent.dateTs);
    if (before.length) return before[before.length - 1];
    return filtered[0];
  }
  return filtered[filtered.length - 1];
}
function factExpand(index, intent) {
  const out = [], seen = new Set();
  const add = (f, boost) => {
    if (!f || !f.record || seen.has(f.record.id)) return;
    seen.add(f.record.id);
    out.push({ record: f.record, boost });
  };
  if (intent.project) {
    const owner = factBest(index.bySubject.get(intent.project), "负责人", intent);
    const attr = intent.attribute;
    if (owner && (OWNER_ATTRS.has(attr) || intent.asksOwner)) {
      add(owner, 24);
      if (attr && attr !== "负责人") add(factBest(index.bySubject.get(owner.value), attr, intent), 30);
      else if (intent.asksOwner) add(factBest(index.bySubject.get(owner.value), "常驻城市", intent), 20);
    }
  }
  for (const subject of intent.subjects) {
    if (subject === intent.project) continue;
    if (intent.attribute && intent.attribute !== "事件") add(factBest(index.bySubject.get(subject), intent.attribute, intent), 26);
  }
  return out.slice(0, 4);
}
function factRerank(scored, index, intent) {
  const byId = new Map();
  for (const item of scored) byId.set(item.record.id, item);
  for (const item of scored) {
    const f = factOf(item.record);
    if (!f) continue;
    if (intent.subjects.indexOf(f.subject) >= 0) item.score += 8;
    if (intent.attribute && f.attribute === intent.attribute) item.score += 4;
    if (intent.dateTs && f.validFrom && Math.abs(f.validFrom - intent.dateTs) <= 2 * 86400000) item.score += 3;
  }
  for (const ex of factExpand(index, intent)) {
    const hit = byId.get(ex.record.id);
    if (hit) hit.score += ex.boost;
    else { const item = { record: ex.record, score: ex.boost }; scored.push(item); byId.set(ex.record.id, item); }
  }
  return scored;
}
function factVersionFilter(scored, intent) {
  const groups = new Map();
  for (const item of scored) {
    const f = factOf(item.record);
    if (!f || !VERSIONABLE_ATTRS.has(f.attribute)) continue;
    const key = f.subject + "|" + f.attribute;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ item, fact: f });
  }
  const drop = new Set();
  for (const arr of groups.values()) {
    const values = new Set(arr.map((x) => factNorm(x.fact.value)));
    if (values.size < 2) continue;
    const chosen = factBest(arr.map((x) => x.fact), "", intent);
    if (!chosen) continue;
    for (const x of arr) if (x.fact !== chosen) drop.add(x.item.record.id);
  }
  return drop.size ? scored.filter((x) => !drop.has(x.record.id)) : scored;
}

// ── 向量：运行时懒加载（三层兜底，与插件一致） ──
let vecState = { status: "idle", at: 0, error: "" };
let vocabBox = null;
const VEC_RT_KEY = "__agent_memory_ort";

function modelDir() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return join(here, "..", "models", "bge-small-zh-v1.5");
  } catch {
    return "";
  }
}

/**
 * 校验模型三件套的 sha256。manifest.sha256 格式：`<hex>  <相对路径>`。
 * 没有 manifest 时返回 skipped（向后兼容）；校验失败由调用方决定是否禁用向量。
 */
export function verifyModelIntegrity(dir = modelDir()) {
  if (!dir) return { ok: false, skipped: true, reason: "模型目录不可解析" };
  const manifest = join(dir, "manifest.sha256");
  if (!existsSync(manifest)) return { ok: true, skipped: true, reason: "没有 manifest.sha256" };
  const expected = new Map();
  try {
    for (const line of readFileSync(manifest, "utf8").split(/\r?\n/)) {
      const m = line.trim().match(/^([a-f0-9]{64})\s+(.+)$/i);
      if (m) expected.set(m[2].replace(/\\/g, "/"), m[1].toLowerCase());
    }
  } catch {
    return { ok: false, skipped: false, reason: "manifest.sha256 无法读取" };
  }
  if (!expected.size) return { ok: false, skipped: false, reason: "manifest.sha256 为空" };
  for (const [rel, want] of expected) {
    const file = join(dir, rel);
    if (!existsSync(file)) return { ok: false, skipped: false, reason: "缺少文件 " + rel };
    try {
      const got = createHash("sha256").update(readFileSync(file)).digest("hex");
      if (got !== want) return { ok: false, skipped: false, reason: "校验失败 " + rel };
    } catch {
      return { ok: false, skipped: false, reason: "无法读取 " + rel };
    }
  }
  return { ok: true, skipped: false, reason: "ok" };
}

function vecReady() {
  const holder = globalThis[VEC_RT_KEY];
  return !!(holder && holder.session);
}

function vecStatusLine() {
  if (vecReady()) return "向量 = ready（dim=512）";
  return "向量 = " + vecState.status + (vecState.error ? "（" + vecState.error + "）" : "");
}

async function importOrtModule() {
  try {
    return await import("onnxruntime-node");
  } catch (esmErr) {
    try {
      const mod = await import("node:module");
      const req = mod.createRequire(import.meta.url);
      return req("onnxruntime-node");
    } catch {
      try {
        const dir = modelDir();
        const pkgDir = join(dir, "..", "..", "runtime", "node_modules", "onnxruntime-node");
        const mod = await import("node:module");
        const req = mod.createRequire(import.meta.url);
        return req(join(pkgDir, "dist", "index.js"));
      } catch {
        throw esmErr;
      }
    }
  }
}

async function loadVecRuntime() {
  const holder = globalThis[VEC_RT_KEY];
  if (holder && holder.session) return holder.session;
  if (holder && holder.promise) return holder.promise;
  if (vecState.status === "failed" && Date.now() - vecState.at < VEC_RETRY_MS) return null;
  const dir = modelDir();
  const modelPath = dir ? join(dir, "onnx", "model_quantized.onnx") : "";
  const wordpiecePath = dir ? join(dir, "wordpiece.json") : "";
  if (!modelPath || !existsSync(modelPath) || !existsSync(wordpiecePath)) {
    vecState = { status: "failed", at: Date.now(), error: "模型文件缺失" };
    return null;
  }
  const integrity = verifyModelIntegrity(dir);
  if (!integrity.ok) {
    vecState = { status: "failed", at: Date.now(), error: "模型校验失败（" + integrity.reason + "）" };
    return null;
  }
  vecState = { status: "loading", at: Date.now(), error: "" };
  const fresh = {
    promise: (async () => {
      const ortModule = await importOrtModule();
      const session = await ortModule.InferenceSession.create(modelPath, {
        graphOptimizationLevel: "all",
      });
      return { session, ort: ortModule };
    })()
      .then((loaded) => {
        const h = globalThis[VEC_RT_KEY];
        if (h) {
          h.session = loaded.session;
          h.ort = loaded.ort;
        }
        vecState = { status: "ready", at: Date.now(), error: "" };
        return loaded.session;
      })
      .catch((err) => {
        vecState = { status: "failed", at: Date.now(), error: String(err).slice(0, 120) };
        if (globalThis[VEC_RT_KEY] === fresh) globalThis[VEC_RT_KEY] = null;
        return null;
      }),
    session: null,
    ort: null,
  };
  globalThis[VEC_RT_KEY] = fresh;
  return fresh.promise;
}

function loadVocabBox() {
  if (vocabBox) return vocabBox;
  const dir = modelDir();
  const parsed = JSON.parse(readFileSync(join(dir, "wordpiece.json"), "utf8"));
  const vocab = new Map(Object.entries((parsed.model && parsed.model.vocab) || {}));
  vocabBox = {
    vocab,
    specials: {
      cls: vocab.get("[CLS]") === undefined ? 101 : vocab.get("[CLS]"),
      sep: vocab.get("[SEP]") === undefined ? 102 : vocab.get("[SEP]"),
      unk: vocab.get("[UNK]") === undefined ? 100 : vocab.get("[UNK]"),
    },
    maxCharsPerWord:
      parsed.model && typeof parsed.model.max_input_chars_per_word === "number"
        ? parsed.model.max_input_chars_per_word
        : 100,
    maxLen: 512,
  };
  return vocabBox;
}

function basicTokenize(text) {
  const out = [];
  let word = "";
  const flush = () => {
    if (word) {
      out.push(word);
      word = "";
    }
  };
  for (const ch of String(text || "")) {
    const code = ch.codePointAt(0);
    if (code === 0 || (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") || code === 0x7f) {
      flush();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || code === 0xa0) {
      flush();
      continue;
    }
    const isCjkChar =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff);
    if (isCjkChar) {
      flush();
      out.push(ch);
      continue;
    }
    const isPunct =
      (code >= 0x21 && code <= 0x2f) ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7e) ||
      (code >= 0x2000 && code <= 0x206f) ||
      code === 0x3001 || code === 0x3002 || code === 0xff01 || code === 0xff0c ||
      code === 0xff1a || code === 0xff1b || code === 0xff1f || code === 0xff08 ||
      code === 0xff09 || code === 0x201c || code === 0x201d || code === 0x2014 ||
      code === 0x2026;
    if (isPunct) {
      flush();
      out.push(ch);
      continue;
    }
    word += ch;
  }
  flush();
  return out;
}

function wordpieceTokenize(word, vocab, maxCharsPerWord, unkToken) {
  if (vocab.has(word)) return [word];
  if (word.length > maxCharsPerWord) return [unkToken];
  const pieces = [];
  let start = 0;
  while (start < word.length) {
    let end = word.length;
    let cur = null;
    while (start < end) {
      const candidate = (start === 0 ? "" : "##") + word.slice(start, end);
      if (vocab.has(candidate)) {
        cur = candidate;
        break;
      }
      end--;
    }
    if (cur === null) return [unkToken];
    pieces.push(cur);
    start = end;
  }
  return pieces;
}

function textToPieces(text, box) {
  const pieces = [];
  for (const word of basicTokenize(text)) {
    for (const p of wordpieceTokenize(word, box.vocab, box.maxCharsPerWord, "[UNK]")) {
      pieces.push(p);
    }
  }
  return pieces;
}

async function embedText(text) {
  try {
    const session = await loadVecRuntime();
    if (!session) return null;
    const box = loadVocabBox();
    const pieces = textToPieces(text, box);
    const body = pieces.slice(0, Math.max(1, box.maxLen - 2));
    const ids = [box.specials.cls];
    for (const piece of body) {
      const id = box.vocab.get(piece);
      ids.push(id === undefined ? box.specials.unk : id);
    }
    ids.push(box.specials.sep);
    const holder = globalThis[VEC_RT_KEY];
    if (!holder || !holder.session || !holder.ort) return null;
    const ort = holder.ort;
    const toI64 = (arr) => BigInt64Array.from(arr.map((n) => BigInt(n)));
    const shape = [1, ids.length];
    const feeds = {
      input_ids: new ort.Tensor("int64", toI64(ids), shape),
      attention_mask: new ort.Tensor("int64", toI64(ids.map(() => 1)), shape),
      token_type_ids: new ort.Tensor("int64", toI64(ids.map(() => 0)), shape),
    };
    const out = await session.run(feeds);
    const hidden = out["last_hidden_state"] || out[Object.keys(out)[0]];
    if (!hidden || !hidden.dims || hidden.dims.length !== 3) return null;
    const dim = hidden.dims[2];
    const vec = new Float32Array(dim);
    for (let i = 0; i < dim; i++) vec[i] = hidden.data[i];
    let norm = 0;
    for (const v of vec) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < dim; i++) vec[i] /= norm;
    return vec;
  } catch {
    return null;
  }
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function b64FromVec(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64");
}

function vecFromB64(text, dim) {
  try {
    const buf = Buffer.from(String(text || ""), "base64");
    const n = Math.min(dim || Math.floor(buf.length / 4), Math.floor(buf.length / 4));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = buf.readFloatLE(i * 4);
    return out;
  } catch {
    return null;
  }
}

import { isAncestorOrSelf, isBroadDirectory, pidOfDirRaw, resolveProjectIdentity } from "./project-identity.mjs";
import { AUTO_CAPTURE_DEFAULT_TTL_DAYS, AUTO_CAPTURE_MAX_TTL_DAYS, autoCaptureTtlDays } from "./auto-capture-policy.mjs";
import { checkAutoCapture } from "./memory-gate.mjs";
export { ROOT_MARKERS, detectProjectRoot } from "./project-identity.mjs";

// ── 引擎实例 ──
/** 按路径直接计算项目 id（旧调用入口；根探测由 project-identity 负责）。 */
export function projectIdOf(projectDir) {
  return pidOfDirRaw(projectDir);
}

// T305：长期字段透传前的脱敏/归一化（仅当调用方提供 occurrences/userQuotes/superseded/supersedes 时进入记录）。
function sanitizeLongTermInput(input, opts) {
  if (!input || typeof input !== "object") return {};
  const hasAny = input.occurrences !== undefined || input.userQuote !== undefined || Array.isArray(input.userQuotes) || Array.isArray(input.superseded) || input.supersedes !== undefined;
  if (!hasAny) return {};
  const rawQuotes = Array.isArray(input.userQuotes) ? input.userQuotes : [];
  const quotes = rawQuotes.map((q) => {
    if (typeof q === "string") return { text: redactText(q, opts.redact).text };
    if (q && typeof q === "object") return { ...q, text: redactText(String(q.text == null ? "" : q.text), opts.redact).text };
    return null;
  }).filter(Boolean);
  let userQuote;
  if (input.userQuote !== undefined && input.userQuote !== null) {
    const src = typeof input.userQuote === "string" ? { text: input.userQuote } : input.userQuote;
    userQuote = { ...src, text: redactText(String(src.text == null ? "" : src.text), opts.redact).text };
  }
  // T305 P3-2：superseded[].title 同样脱敏（防止调用方传入未脱敏标题）。
  const superseded = (Array.isArray(input.superseded) ? input.superseded : []).map((s) => (s && typeof s === "object" && typeof s.title === "string" ? { ...s, title: redactText(s.title, opts.redact).text } : s));
  return normalizeLongTermFields({ occurrences: input.occurrences, userQuotes: quotes, userQuote, superseded, supersedes: input.supersedes });
}

// T306：防复犯专用索引（meta:restraint:p:<pid> / meta:restraint:g / meta:restraint:s:<session>），写入时维护、插件每轮全量读取（不受 recent 窗口裁剪影响）。
const RESTRAINT_INDEX_PREFIX = "meta:restraint:";
function restraintIndexKey(scope, pidOrSession) {
  if (scope === "global") return RESTRAINT_INDEX_PREFIX + "g";
  if (scope === "session") return RESTRAINT_INDEX_PREFIX + "s:" + sanitizeKey(pidOrSession || "none");
  return RESTRAINT_INDEX_PREFIX + "p:" + sanitizeKey(pidOrSession || "unknown");
}

export function openMemory(options = {}) {
  const given = resolve(options.projectDir || ".");
  const dataDir = resolve(resolveDataDir(options.dataDir));
  const identity =
    options.detectRoot === false
      ? { pid: options.pid ? String(options.pid) : pidOfDirRaw(given), root: given, source: options.pid ? "explicit" : "raw" }
      : resolveProjectIdentity(given, { dataDir, pid: options.pid });
  const projectDir = identity.root;
  const pid = identity.pid;
  const identitySource = identity.source;
  const sessionID = options.sessionID ? String(options.sessionID) : "";
  // 快写 opts 缓存：让 addFast 不必装载 13MB 快照就能拿到 redact / 参数。
  const optsCachePath = join(dataDir, "opts.json");
  function readOptsCache() {
    try {
      const raw = JSON.parse(readFileSync(optsCachePath, "utf8"));
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return null;
    }
  }
  function writeOptsCache(raw, force = false) {
    try {
      if (!force && existsSync(optsCachePath)) return;
      mkdirSync(dataDir, { recursive: true });
      const tmp = optsCachePath + ".tmp-" + process.pid;
      writeFileSync(tmp, JSON.stringify(raw || {}), "utf8");
      try {
        renameSync(tmp, optsCachePath);
      } catch {
        writeFileSync(optsCachePath, JSON.stringify(raw || {}), "utf8");
      }
    } catch {
      // 缓存写失败时退回读快照
    }
  }
  function readOptionsFast(agent) {
    const raw = readOptsCache();
    if (raw === null) return null;
    return normalizeOptions(raw, agent);
  }
  // 单一共享库：与 OpenCode 插件 1.2.0 使用同一文件、同一键布局
  const store = new JournalStore(join(dataDir, "memory"));

  const recentKeyOf = (scope) =>
    scope === SCOPE_GLOBAL
      ? "meta:recent:g"
      : scope === SCOPE_SESSION
        ? "meta:recent:s:" + sanitizeKey(sessionID || "none")
        : "meta:recent:p:" + pid;
  const factsKeyOf = (scope) =>
    scope === SCOPE_GLOBAL
      ? "meta:facts:g"
      : scope === SCOPE_SESSION
        ? "meta:facts:s:" + sanitizeKey(sessionID || "none")
        : "meta:facts:p:" + pid;
  const countKeyOf = (scope) =>
    scope === SCOPE_GLOBAL
      ? "meta:count:g"
      : scope === SCOPE_SESSION
        ? "meta:count:s:" + sanitizeKey(sessionID || "none")
        : "meta:count:p:" + pid;
  // 1.6.0 修复轮 F1：tool-log 专用可见窗口（不进普通 recent/count；仅 includeToolLog 时参与 list/search）。
  const toolLogWindowKeyOf = (scope) =>
    scope === SCOPE_GLOBAL
      ? "meta:tool-log:g"
      : scope === SCOPE_SESSION
        ? "meta:tool-log:s:" + sanitizeKey(sessionID || "none")
        : "meta:tool-log:p:" + pid;

  const embedQueue = [];
  let pumpPromise = null;

  function scopeOf(record) {
    if (record && record.scope === SCOPE_GLOBAL) return SCOPE_GLOBAL;
    if (record && record.scope === SCOPE_SESSION) return SCOPE_SESSION;
    return SCOPE_PROJECT;
  }

  function isRule(record) {
    // 1.4.7 四轮（评审 P1-5）：单一真源在 iron-rule.mjs，与 shard.rebuildRules 同口径，
    // 防两套判定长期漂移导致「可见但 rules 为空」。
    return isIronRule(record);
  }

  /** 记忆分级：0=铁律 1–3=蒸馏层 4=明细 5=摘要 6=索引/归档；非法值回落默认 d。 */
  function clampPriority(v, d) {
    if (v === undefined || v === null || v === "") return d;
    const n = Math.round(Number(v));
    return n >= 0 && n <= 6 ? n : d;
  }

  async function readOptions(agent, ctx) {
    const raw = await store.get("meta:opts");
    writeOptsCache(raw || {});
    return normalizeOptions(raw, agent, ctx);
  }

  async function readWindow(store, windowKey, cap) {
    const raw = store.getSync(windowKey);
    const keys = Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
    return keys.slice(Math.max(0, keys.length - cap));
  }

  /** 窗口更新（必须在事务内调用：tx 是锁内最新快照）。 */
  function applyWindow(tx, id, isFact, scope, opts, record = null) {
    // 1.6.0 修复轮 F1：tool-log 走专用窗口，不进普通 recent/facts 窗口、不计入 meta:count（避免占 M 层/挤出正常记忆）。
    const recForKind = record || tx.get(id);
    if (isToolLogRecord(recForKind)) {
      const tw = toolLogWindowKeyOf(scope);
      const rawT = tx.get(tw);
      let tkeys = Array.isArray(rawT) ? rawT.filter((x) => typeof x === "string" && x !== id) : [];
      tkeys.push(id);
      const capT = Math.max(200, Number(opts && opts.hotWindow) || 300);
      if (tkeys.length > capT) tkeys = tkeys.slice(tkeys.length - capT);
      tx.set(tw, tkeys);
      return;
    }
    const windowKey = isFact ? factsKeyOf(scope) : recentKeyOf(scope);
    const cap = isFact ? opts.factMax : opts.hotWindow;
    const raw = tx.get(windowKey);
    let keys = Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
    keys = keys.filter((k) => k !== id);
    keys.push(id);
    const overflow = keys.length - cap;
    const countKey = countKeyOf(scope);
    let count = asNumber(tx.get(countKey)) + 1;
    if (overflow > 0) {
      const batch = isFact ? overflow : Math.max(overflow, opts.trimBatch);
      const oldest = keys.slice(0, Math.max(0, Math.min(batch, keys.length - 1)));
      for (const old of oldest) {
        tx.remove(old);
        tx.remove(VEC_PREFIX + old);
        count -= 1;
      }
      keys.splice(0, oldest.length);
    }
    tx.set(windowKey, keys);
    tx.set(countKey, Math.max(0, count));
  }

  async function saveVec(id, vec) {
    await store.transaction((tx) => {
      const existing = tx.get(VEC_PREFIX + id);
      tx.set(VEC_PREFIX + id, {
        v: 1,
        dim: vec.length,
        q: b64FromVec(vec),
        ts: Date.now(),
      });
      if (!existing) {
        const meta = tx.get(VEC_META) || { v: 1, count: 0 };
        meta.count = asNumber(meta.count) + 1;
        meta.ts = Date.now();
        tx.set(VEC_META, meta);
      }
    });
  }

  function enqueueEmbed(id, text) {
    embedQueue.push({ id, text: String(text || "").slice(0, 4000) });
    if (embedQueue.length > 300) embedQueue.splice(0, embedQueue.length - 300);
    if (!pumpPromise) {
      pumpPromise = (async () => {
        try {
          while (embedQueue.length) {
            const job = embedQueue.shift();
            const vec = await embedText(job.text);
            if (vec) await saveVec(job.id, vec);
          }
        } finally {
          pumpPromise = null;
        }
      })();
    }
    return pumpPromise;
  }

  // P1（autoCaptureTtlDays）：任何带 auto-capture 标签的新写入（非已过期清理样本）
  // 都必须过自动捕获闸门，防止绕过 --auto-capture/捕获入口手工贴标签写入超上限 TTL。
  function enforceAutoCaptureTag(record, rawTags, rawText, opts, scope) {
    const tagList = (Array.isArray(rawTags) ? rawTags : record.tags || []).map((t) => String(t));
    if (!tagList.some((t) => t.toLowerCase() === "auto-capture")) return;
    // 已过期样本只用于清理/历史测试，不再参与召回；新写入/未来过期必须过闸门。
    if (record.ephemeral === true && Number(record.expiresAt) > 0 && Number(record.expiresAt) <= Date.now()) return;
    const gate = checkAutoCapture({
      text: String(rawText || ""),
      kind: record.kind,
      priority: record.priority,
      scope,
      ephemeral: record.ephemeral === true,
      expiresAt: Number(record.expiresAt) || 0,
      tags: tagList,
      maxTtlDays: autoCaptureTtlDays(opts),
    });
    if (!gate.ok) throw new Error("add 拒绝：" + gate.code + " " + gate.reason);
  }

  async function add(input = {}) {
    const opts = await readOptions();
    const scope =
      input.scope === SCOPE_GLOBAL
        ? SCOPE_GLOBAL
        : input.scope === SCOPE_SESSION
          ? SCOPE_SESSION
          : SCOPE_PROJECT;
    if (scope === SCOPE_SESSION && !sessionID) throw new Error("add 失败：scope=session 需要 sessionID");
    if (scope !== SCOPE_GLOBAL && !input.projectName) {
      const projects = await store.get("meta:projects");
      const item = projects && projects[pid] ? projects[pid] : {};
      const derived = item.projectName || (item.path ? basename(String(item.path)) : "");
      if (derived) input = { ...input, projectName: derived };
    }
    const rawText = String(input.text || "");
    const red = redactText(rawText, opts.redact);
    const text = red.text;
    if (!compactLength(text)) throw new Error("add 失败：text 为空");
    // 1.5.13（联合终稿 v3）：单一引擎 P0 闸门——新增即 P0 的垃圾内容拒绝写入（夹具/内部可显式 allowLowValue）。
    if (clampPriority(input.priority, 4) === 0 && input.allowLowValue !== true) {
      const lowReason = p0LowValueReason(text, input.title || firstLine(text));
      if (lowReason) return { ok: false, error: "low-value", detail: lowReason };
    }
    const dedupe = input.dedupeKey || "u:" + pid + ":" + shortHash(text);
    const reuse = typeof input.reuseId === "string" && input.reuseId.startsWith(ENTRY_PREFIX)
      ? input.reuseId
      : "";
    const id = reuse || ENTRY_PREFIX + sanitizeKey(dedupe);
    const kind =
      input.kind === "user" || input.kind === "tool" || input.kind === FACT_KIND
        ? input.kind
        : "note";
    const titleRed = redactText(input.title || firstLine(text), opts.redact);
    const rawTags = Array.isArray(input.tags)
      ? input.tags.filter((t) => typeof t === "string").slice(0, 12)
      : [];
    const tags = rawTags.map((t) => redactText(t, opts.redact).text);
    // T304：新工具流水默认隔离（A 层 + tool-log 标签 + 最小审计 TTL）；关闭审计停写。
    const recTs = typeof input.ts === "number" ? input.ts : Date.now();
    const toolDefaults = applyToolLogDefaults({ kind, input, tags, ts: recTs, opts });
    if (toolDefaults.blocked) return { ok: false, code: toolDefaults.code, error: "工具流水审计已关闭（toolLogEnabled=false），不写入新审计记录" };
    const ltFields = sanitizeLongTermInput(input, opts);
    const record = {
      v: 2,
      id,
      ts: recTs,
      scope,
      projectID: scope === SCOPE_GLOBAL ? GLOBAL_OWNER : pid,
      sessionID: scope === SCOPE_SESSION ? sessionID : "",
      kind,
      priority: clampPriority(input.priority, 4),
      ephemeral: toolDefaults.ephemeral,
      expiresAt: toolDefaults.expiresAt,
      title: clamp(titleRed.text, MAX_TITLE),
      text: clamp(text, MAX_TEXT),
      tags: toolDefaults.tags,
      source: typeof input.source === "string" ? input.source.slice(0, 32) : "",
      ...(typeof input.baselineId === "string" && input.baselineId ? { baselineId: input.baselineId.slice(0, 64) } : {}),
      ...(typeof input.baselineVersion === "string" && input.baselineVersion ? { baselineVersion: input.baselineVersion.slice(0, 32) } : {}),
      ...(typeof input.originBaselineId === "string" && input.originBaselineId ? { originBaselineId: input.originBaselineId.slice(0, 64) } : {}),
      projectName: typeof input.projectName === "string" ? input.projectName.slice(0, 80) : "",
      runtime:
        input.runtime && typeof input.runtime === "object"
          ? { host: String(input.runtime.host || "").slice(0, 32), version: String(input.runtime.version || "").slice(0, 32) }
          : { host: String(input.source || "cli").slice(0, 32), version: VERSION },
      agents: Array.isArray(input.agents)
        ? [...new Set(input.agents.filter((a) => typeof a === "string"))].slice(0, 20)
        : [],
      refs: Array.isArray(input.refs) ? input.refs.filter((x) => typeof x === "string").slice(0, 20) : [],
      ...(toolDefaults.layer ? { layer: toolDefaults.layer } : {}),
      ...(toolDefaults.plainTool ? { plainTool: true } : {}),
      ...(typeof input.category === "string" && LONGTERM_CATEGORIES.includes(input.category) ? { category: input.category } : {}),
      ...(ltFields.occurrences !== undefined ? { occurrences: ltFields.occurrences } : {}),
      ...(ltFields.userQuotes ? { userQuotes: ltFields.userQuotes } : {}),
      ...(ltFields.superseded ? { superseded: ltFields.superseded } : {}),
      ...(ltFields.supersedes ? { supersedes: ltFields.supersedes } : {}),
      ...(sanitizeOptionalOrigin(input.origin) ? { origin: sanitizeOptionalOrigin(input.origin) } : {}),
      ...(sanitizeCaptureKind(input.captureKind) ? { captureKind: sanitizeCaptureKind(input.captureKind) } : {}),
      ...sanitizeVerificationMeta(input),
      ...(scope === SCOPE_GLOBAL ? { originPath: projectDir } : {}),
    };
    const hits = red.hits.concat(titleRed.hits);
    enforceAutoCaptureTag(record, rawTags, rawText, opts, scope);
    // 1.4.7 整改（评审升级报告 2026-12-03）：写入即登记项目目录，避免「有记录、无文件夹」。
    const ensureProjectMetaTx = (tx) => {
      const rawMeta = tx.get("meta:projects");
      const meta = rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) ? { ...rawMeta } : {};
      const prev = meta[pid];
      const nowIso = new Date().toISOString();
      if (!prev || typeof prev !== "object") {
        meta[pid] = { path: projectDir, projectName: basename(projectDir), createdAt: nowIso, updatedAt: nowIso };
        tx.set("meta:projects", meta);
        return meta[pid];
      }
      if (!prev.path) {
        meta[pid] = { ...prev, path: projectDir, projectName: prev.projectName || basename(projectDir), updatedAt: nowIso };
        tx.set("meta:projects", meta);
        return meta[pid];
      }
      return prev;
    };
    // 锁内事务：查重 + 写条目 + 更新窗口/计数 一次提交（多进程安全）
    // 1.4.4 评审修复：dedupe 哈希碰撞（32 位 djb2）时不再静默当作重复丢数据 ——
    // 同 id 但内容不同 → 换用 makeKey 唯一 id 落库，原记录原样保留。
    const outcome = await store.transaction((tx) => {
      let key = id;
      let rec = record;
      if (scope === SCOPE_PROJECT) {
        const info = ensureProjectMetaTx(tx);
        if (info && info.projectName && !rec.projectName) rec = { ...rec, projectName: info.projectName };
      }
      const existing = tx.get(key);
      if (existing && typeof existing.text === "string" && existing.text !== rec.text) {
        key = ENTRY_PREFIX + sanitizeKey(makeKey());
        rec = { ...rec, id: key };
      } else if (existing) {
        return { skipped: true, record: existing };
      }
      // 1.4.7（用户裁定：蒸馏合并处理）：P0 同类判定后——
      // 同极性同类只并 refs/tags；极性冲突不丢新条、不只告警，
      // 而是「新条为准、旧条降 P3 留痕」（去掉铁律标签防重回 P0），并在冲突日志记 resolved。
      let superseded = [];
      let protectedConflicts = [];
      let conflictSim = 0;
      if (isRule(rec) && input.skipRuleScan !== true) {
        const prevRules = Array.isArray(tx.get("meta:rules")) ? tx.get("meta:rules") : [];
        for (const rid of prevRules) {
          if (rid === key) continue;
          const old = tx.get(rid);
          if (!old || !isRule(old) || old.disabled === true) continue;
          const sim = ruleSimilarity(old.text, rec.text);
          if (sim < 0.85) continue;
          if (rulePolarity(old.text) === rulePolarity(rec.text)) {
            const refs = [...new Set([...(Array.isArray(old.refs) ? old.refs : []), ...(Array.isArray(rec.refs) ? rec.refs : []), rec.id])].slice(0, 20);
            const tags = [...new Set([...(Array.isArray(old.tags) ? old.tags : []), ...(Array.isArray(rec.tags) ? rec.tags : [])])].slice(0, 12);
            const merged = { ...old, refs, tags, updatedAt: Date.now() };
            tx.set(rid, merged);
            return { skipped: true, merged: true, similarTo: rid, similarity: Number(sim.toFixed(3)), record: merged };
          }
          // 极性冲突：L0/L1 受保护，不被自动条目覆盖；保护条保留，新条降候选。
          const protectedOld = old.pinned === true || old.source === "user-original" ||
            (Array.isArray(old.tags) && old.tags.some((t) => String(t).toLowerCase() === "pinned"));
          if (protectedOld) {
            const nowProtected = Date.now();
            rec = { ...rec, priority: 3, tags: [...new Set([...(Array.isArray(rec.tags) ? rec.tags : []), "p0-conflict-candidate"])].slice(0, 12), conflictWith: rid, updatedAt: nowProtected };
            conflictSim = Math.max(conflictSim, sim);
            protectedConflicts.push(rid);
            continue;
          }
          // 非保护：新条为准、旧条降 P3 留痕（不再丢新条、不只告警）。
          const now = Date.now();
          const oldTags = (Array.isArray(old.tags) ? old.tags : []).filter((t) => IRON_RULE_TAGS.indexOf(String(t).toLowerCase()) < 0);
          const oldRefs = [...new Set([...(Array.isArray(old.refs) ? old.refs : []), key])].slice(0, 20);
          tx.set(rid, {
            ...old,
            priority: 3,
            tags: [...new Set([...oldTags, "p0-superseded"])].slice(0, 12),
            refs: oldRefs,
            supersededBy: key,
            updatedAt: now,
          });
          superseded.push(rid);
          conflictSim = Math.max(conflictSim, sim);
          if (superseded.length >= 8) break;
        }
        if (superseded.length || protectedConflicts.length) {
          const prevConf = Array.isArray(tx.get("meta:rule:conflicts")) ? tx.get("meta:rule:conflicts") : [];
          const row = {
            ts: Date.now(),
            resolved: true,
            winner: protectedConflicts.length ? protectedConflicts[0] : key,
            incoming: key,
            demoted: superseded.slice(),
            protected: protectedConflicts.slice(),
            similarity: Number(conflictSim.toFixed(3)),
            incomingText: String(rec.text || "").slice(0, 300),
          };
          tx.set("meta:rule:conflicts", [...prevConf, row].slice(-50));
          if (superseded.length) {
            rec = { ...rec, tags: [...new Set([...(Array.isArray(rec.tags) ? rec.tags : []), "p0-merged"])].slice(0, 12) };
          }
        }
      }
      tx.set(key, rec);
      applyWindow(tx, key, kind === FACT_KIND, scope, opts, rec);
      // T306：防复犯索引维护（add 写入）
      if (isRecurrenceRecord(rec)) {
        const ik = restraintIndexKey(scope, scope === SCOPE_SESSION ? sessionID : scope === SCOPE_PROJECT ? pid : "");
        const rawIdx = tx.get(ik);
        const arrIdx = Array.isArray(rawIdx) ? rawIdx.filter((x) => typeof x === "string" && x !== key) : [];
        arrIdx.push(key);
        tx.set(ik, arrIdx.slice(-5000));
      }
      if (isRule(rec)) {
        const prev = tx.get("meta:rules");
        const list = Array.isArray(prev) ? prev.filter((x) => typeof x === "string" && x !== key && superseded.indexOf(x) < 0) : [];
        tx.set("meta:rules", [key, ...list].slice(0, 200));
      }
      if (hits.length) {
        const prev = tx.get("meta:redact:recent");
        const log = Array.isArray(prev) ? prev.slice(-19) : [];
        log.push({ ts: rec.ts, id: key, rules: [...new Set(hits)].slice(0, 8) });
        tx.set("meta:redact:recent", log);
      }
      return { skipped: false, id: key, record: rec, superseded: superseded.slice(), conflict: superseded.length > 0, similarity: Number(conflictSim.toFixed(3)) };
    });
    if (outcome.skipped) {
      return {
        id,
        skipped: true,
        merged: outcome.merged === true,
        conflict: outcome.conflict === true,
        similarTo: outcome.similarTo || "",
        similarity: outcome.similarity || 0,
        record: outcome.record,
        redacted: hits.length > 0,
      };
    }
    const finalId = typeof outcome.id === "string" ? outcome.id : id;
    const finalRec = outcome.record || record;
    if (input.deferEmbed !== true) await enqueueEmbed(finalId, finalRec.title + "\n" + finalRec.text);
    return {
      id: finalId,
      skipped: false,
      record: finalRec,
      redacted: hits.length > 0,
      rules: [...new Set(hits)],
      superseded: Array.isArray(outcome.superseded) ? outcome.superseded : [],
      conflict: outcome.conflict === true,
      similarity: outcome.similarity || 0,
    };
  }

  /**
   * 快写：不装载快照、不等待向量，只追加一条 u 操作。
   * 读进程重放时按 id 幂等去重，并同步窗口/计数。
   */
  async function addFast(input = {}) {
    const opts = readOptionsFast(input.agent) || (await readOptions(input.agent));
    const scope =
      input.scope === SCOPE_GLOBAL
        ? SCOPE_GLOBAL
        : input.scope === SCOPE_SESSION
          ? SCOPE_SESSION
          : SCOPE_PROJECT;
    if (scope === SCOPE_SESSION && !sessionID) throw new Error("add 失败：scope=session 需要 sessionID");
    let derivedProjectName = typeof input.projectName === "string" ? input.projectName : "";
    // 1.4.7 整改（评审升级报告）：项目首次写入补登记目录（轻量事务，不触发向量嵌入，保持快写语义）。
    if (scope === SCOPE_PROJECT) {
      const metaRaw = await store.get("meta:projects");
      const info = metaRaw && typeof metaRaw === "object" ? metaRaw[pid] : null;
      if (!info || !info.path) {
        await store.transaction((tx) => {
          const raw = tx.get("meta:projects");
          const meta = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
          if (!meta[pid] || !meta[pid].path) {
            const prev = meta[pid] && typeof meta[pid] === "object" ? meta[pid] : {};
            const nowIso = new Date().toISOString();
            meta[pid] = {
              ...prev,
              path: projectDir,
              projectName: prev.projectName || basename(projectDir),
              createdAt: prev.createdAt || nowIso,
              updatedAt: nowIso,
            };
            tx.set("meta:projects", meta);
          }
        });
      }
      // RECHECK4 新 P2：addFast 与 add 同口径推导 projectName（此前 auto-capture 走 addFast 写入空 projectName）。
      if (!derivedProjectName) {
        const metaAfter = await store.get("meta:projects");
        const infoAfter = metaAfter && typeof metaAfter === "object" ? metaAfter[pid] : null;
        derivedProjectName = (infoAfter && (infoAfter.projectName || (infoAfter.path ? basename(infoAfter.path) : ""))) || basename(projectDir);
      }
    }
    const rawText = String(input.text || "");
    const red = redactText(rawText, opts.redact);
    const text = red.text;
    if (!compactLength(text)) throw new Error("add 失败：text 为空");
    const dedupe = input.dedupeKey || "u:" + pid + ":" + shortHash(text);
    const id = ENTRY_PREFIX + sanitizeKey(dedupe);
    const kind =
      input.kind === "user" || input.kind === "tool" || input.kind === FACT_KIND
        ? input.kind
        : "note";
    const titleRed = redactText(input.title || firstLine(text), opts.redact);
    const rawTags = Array.isArray(input.tags)
      ? input.tags.filter((t) => typeof t === "string").slice(0, 12)
      : [];
    const tags = rawTags.map((t) => redactText(t, opts.redact).text);
    // T304：快写路径同样默认隔离工具流水（tool-log 会转完整事务写专用窗口）。
    const recTs = typeof input.ts === "number" ? input.ts : Date.now();
    const toolDefaults = applyToolLogDefaults({ kind, input, tags, ts: recTs, opts });
    if (toolDefaults.blocked) return { ok: false, code: toolDefaults.code, error: "工具流水审计已关闭（toolLogEnabled=false），不写入新审计记录" };
    const ltFields = sanitizeLongTermInput(input, opts);
    const record = {
      v: 2,
      id,
      ts: recTs,
      scope,
      projectID: scope === SCOPE_GLOBAL ? GLOBAL_OWNER : pid,
      sessionID: scope === SCOPE_SESSION ? sessionID : "",
      kind,
      priority: clampPriority(input.priority, 4),
      ephemeral: toolDefaults.ephemeral,
      expiresAt: toolDefaults.expiresAt,
      title: clamp(titleRed.text, MAX_TITLE),
      text: clamp(text, MAX_TEXT),
      tags: toolDefaults.tags,
      source: typeof input.source === "string" ? input.source.slice(0, 32) : "",
      ...(typeof input.baselineId === "string" && input.baselineId ? { baselineId: input.baselineId.slice(0, 64) } : {}),
      ...(typeof input.baselineVersion === "string" && input.baselineVersion ? { baselineVersion: input.baselineVersion.slice(0, 32) } : {}),
      ...(typeof input.originBaselineId === "string" && input.originBaselineId ? { originBaselineId: input.originBaselineId.slice(0, 64) } : {}),
      projectName: String(derivedProjectName || "").slice(0, 80),
      runtime:
        input.runtime && typeof input.runtime === "object"
          ? { host: String(input.runtime.host || "").slice(0, 32), version: String(input.runtime.version || "").slice(0, 32) }
          : { host: String(input.source || "cli").slice(0, 32), version: VERSION },
      agents: Array.isArray(input.agents)
        ? [...new Set(input.agents.filter((a) => typeof a === "string"))].slice(0, 20)
        : [],
      ...(sanitizeOptionalOrigin(input.origin) ? { origin: sanitizeOptionalOrigin(input.origin) } : {}),
      ...(sanitizeCaptureKind(input.captureKind) ? { captureKind: sanitizeCaptureKind(input.captureKind) } : {}),
      ...sanitizeVerificationMeta(input),
      ...(toolDefaults.layer ? { layer: toolDefaults.layer } : {}),
      ...(toolDefaults.plainTool ? { plainTool: true } : {}),
      ...(typeof input.category === "string" && LONGTERM_CATEGORIES.includes(input.category) ? { category: input.category } : {}),
      ...(ltFields.occurrences !== undefined ? { occurrences: ltFields.occurrences } : {}),
      ...(ltFields.userQuotes ? { userQuotes: ltFields.userQuotes } : {}),
      ...(ltFields.superseded ? { superseded: ltFields.superseded } : {}),
      ...(ltFields.supersedes ? { supersedes: ltFields.supersedes } : {}),
      ...(scope === SCOPE_GLOBAL ? { originPath: projectDir } : {}),
    };
    const hits = red.hits.concat(titleRed.hits);
    enforceAutoCaptureTag(record, rawTags, rawText, opts, scope);
    // T306：防复犯记录走完整事务（写防复犯索引 meta:restraint:* 并进窗口）。
    if (isRecurrenceRecord(record)) {
      return { ...(await add(input)), fast: false };
    }
    // 1.6.0 修复轮 F1：tool-log 走完整事务/专用窗口（不进 fastAppend 的普通 winKey/countKey）。
    if (isToolLogRecord(record)) {
      return { ...(await add(input)), fast: false };
    }
    // 铁律 / 脱敏日志很少见，走完整事务，保持 meta:rules 与日志顺序语义不变。
    if (isRule(record) || hits.length) {
      return { ...(await add(input)), fast: false };
    }
    const isFact = kind === FACT_KIND;
    const dom =
      scope === SCOPE_GLOBAL
        ? "g"
        : scope === SCOPE_SESSION
          ? "s:" + sanitizeKey(sessionID)
          : "p:" + pid;
    const winKey = (isFact ? "meta:facts:" : "meta:recent:") + dom;
    const countKey = "meta:count:" + dom;
    const res = await store.fastAppend([{ o: "u", k: id, v: record, w: winKey, n: countKey }]);
    if (input.embed === true) {
      await enqueueEmbed(id, record.title + "\n" + record.text);
    }
    return {
      id,
      skipped: false,
      record,
      redacted: false,
      rules: [],
      fast: true,
      needsCompact: res.needsCompact === true,
    };
  }

  async function visibleRecords(opts, includeDisabled = false, includeToolLog = false) {
    const projKeys = (await readWindow(store, recentKeyOf(SCOPE_PROJECT), opts.hotWindow)).concat(
      await readWindow(store, factsKeyOf(SCOPE_PROJECT), opts.factMax),
    );
    const sessKeys = sessionID
      ? (await readWindow(store, recentKeyOf(SCOPE_SESSION), opts.hotWindow)).concat(
          await readWindow(store, factsKeyOf(SCOPE_SESSION), opts.factMax),
        )
      : [];
    const globKeys = (await readWindow(store, recentKeyOf(SCOPE_GLOBAL), opts.hotWindow)).concat(
      await readWindow(store, factsKeyOf(SCOPE_GLOBAL), opts.factMax),
    );
    // 1.6.0 修复轮 F1：tool-log 专用窗口仅在显式 includeToolLog（或 kind=tool）时并入可见集合。
    const toolKeys = includeToolLog
      ? (await readWindow(store, toolLogWindowKeyOf(SCOPE_PROJECT), 2000))
          .concat(sessionID ? await readWindow(store, toolLogWindowKeyOf(SCOPE_SESSION), 2000) : [])
          .concat(await readWindow(store, toolLogWindowKeyOf(SCOPE_GLOBAL), 2000))
      : [];
    // T304：审计可检索——显式 includeToolLog 时除专用窗口外，对未进窗口的 tool-log（旧自动摘要/旧库窗口缺失）按 map 兜底补键。
    // P2-2：兜底严格按当前实例域过滤（项目=当前 pid；会话=当前 sessionID；全局可见），不混入跨项目 tool-log；按 ts 取最新上限 5000。
    const allKeys = projKeys.concat(sessKeys, globKeys, toolKeys);
    if (includeToolLog) {
      const inWin = new Set(allKeys);
      const extra = [];
      for (const [k, rec] of store.map) {
        if (!String(k).startsWith("mem:") || inWin.has(k) || !rec || typeof rec !== "object") continue;
        if (!isToolLogRecord(rec)) continue;
        const rscope = rec.scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : rec.scope === SCOPE_SESSION ? SCOPE_SESSION : SCOPE_PROJECT;
        if (rscope === SCOPE_PROJECT && String(rec.projectID || "") !== String(pid)) continue;
        if (rscope === SCOPE_SESSION && (!sessionID || String(rec.sessionID || "") !== String(sessionID))) continue;
        extra.push({ k, ts: Number(rec.ts) || 0 });
      }
      extra.sort((a, b) => b.ts - a.ts);
      for (const e of extra.slice(0, 5000)) allKeys.push(e.k);
    }
    const out = [];
    const seen = new Set();
    const now = Date.now();
    for (const k of allKeys) {
      if (seen.has(k)) continue;
      seen.add(k);
      const rec = store.getSync(k);
      if (!rec || typeof rec.id !== "string") continue;
      // 1.6.0 F1 防御：旧窗口/旧进程可能把 tool-log 混入普通 recent/facts；默认路径一律排除，
      // 只有显式 includeToolLog（或 kind=tool）才读专用窗口与 tool-log 记录。
      if (!includeToolLog && isToolLogRecord(rec)) continue;
      if (rec.disabled === true && !includeDisabled) continue;
      // 评审 P2-6：过期 ephemeral 在检索/列表阶段就过滤，不能只靠手动 gc。
      if (rec.ephemeral === true && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= now) continue;
      // T304：旧自动摘要/缺 expiresAt 的 tool-log 按 ts + toolLogTtlDays 过期（覆盖“旧自动摘要不自动过期”）。
      if (toolLogExpired(rec, opts, now)) continue;
      out.push(rec);
    }
    out.sort((a, b) => asNumber(b.ts) - asNumber(a.ts));
    return out;
  }

  async function search(query, queryOptions = {}) {
    const scope = queryOptions.scope || "all";
    const limit = Math.max(1, Math.min(100, queryOptions.limit || 20));
    const unknownSearchKey = firstUnknownOptionKey(queryOptions, SEARCH_OPTION_KEYS);
    if (unknownSearchKey) return { hits: [], scanned: 0, error: "invalid-condition-key", invalid: unknownSearchKey };
    const condRes = composeRecordFilter({ layer: queryOptions.layer !== undefined ? queryOptions.layer : queryOptions.layers, kind: queryOptions.kind, tag: queryOptions.tag, tags: queryOptions.tags, scope: queryOptions.condScope, status: queryOptions.status, disabled: queryOptions.disabled, title: queryOptions.title });
    if (!condRes.ok) return { hits: [], scanned: 0, error: condRes.error || "invalid-condition", invalid: condRes.invalid || "" };
    await store.ensureLoaded();
    store.refresh(false);
    const opts = await readOptions();
    const tokens = tokenize(query);
    if (!tokens.length) return { hits: [], scanned: 0, note: "query 里没有可用的关键词" };
    const records = await visibleRecords(opts, false, queryOptions.includeToolLog === true || queryOptions.kind === "tool");
    const filtered = records.filter((r) => {
      if (queryOptions.excludeRules === true && isRule(r)) return false;
      if (scope === SCOPE_GLOBAL && scopeOf(r) !== SCOPE_GLOBAL) return false;
      if (scope === SCOPE_PROJECT && scopeOf(r) !== SCOPE_PROJECT) return false;
      if (scope === SCOPE_SESSION && !(scopeOf(r) === SCOPE_SESSION && r.sessionID === sessionID)) return false;
      return condRes.match(r);
    });
    const now = Date.now();
    const base = filtered.map((r) => scoreEntry(r, tokens, now, opts, scopeOf));
    let scored = base
      .map((score, i) => ({ record: filtered[i], score }))
      .filter((x) => x.score > 0);
    if (vecReady()) {
      const qvec = await embedText(String(query || "").slice(0, 1000));
      if (qvec) {
        const hybrid = [];
        for (let i = 0; i < filtered.length; i++) {
          let cos = 0;
          const vrec = store.getSync(VEC_PREFIX + filtered[i].id);
          if (vrec && typeof vrec.q === "string") {
            const v = vecFromB64(vrec.q, vrec.dim);
            if (v) cos = cosine(qvec, v);
          }
          if (!Number.isFinite(cos)) cos = 0;
          hybrid.push({
            record: filtered[i],
            score: base[i] + VEC_COS_GAIN * Math.max(0, cos - VEC_COS_BASELINE),
            cos,
          });
        }
        scored = hybrid.filter((x) => x.score > 0.3);
      }
    }
    const factIndex = factIndexFor(filtered);
    const intent = factIntent(query, factIndex);
    scored = factRerank(scored, factIndex, intent);
    scored = factVersionFilter(scored, intent);
    scored.sort((a, b) => b.score - a.score);
    return { hits: scored.slice(0, limit).map(cloneJson), scanned: filtered.length };
  }

  async function list(listOptions = {}) {
    const scope = listOptions.scope || "all";
    const limit = Math.max(1, Math.min(100, listOptions.limit || 20));
    const unknownListKey = firstUnknownOptionKey(listOptions, LIST_OPTION_KEYS);
    if (unknownListKey) return { items: [], total: 0, scanned: 0, error: "invalid-condition-key", invalid: unknownListKey, layers: null, layerFilter: null };
    const condRes = composeRecordFilter({ layer: listOptions.layer !== undefined ? listOptions.layer : listOptions.layers, kind: listOptions.kind, tag: listOptions.tag, tags: listOptions.tags, scope: listOptions.condScope, status: listOptions.status, disabled: listOptions.disabled, title: listOptions.title });
    if (!condRes.ok) return { items: [], total: 0, scanned: 0, error: condRes.error || "invalid-condition", invalid: condRes.invalid || "" };
    await store.ensureLoaded();
    store.refresh(false);
    const opts = await readOptions();
    const records = await visibleRecords(opts, listOptions.includeDisabled === true, listOptions.includeToolLog === true || listOptions.kind === "tool");
    const baseFiltered = records.filter((r) => {
      if (scope === SCOPE_GLOBAL) return scopeOf(r) === SCOPE_GLOBAL;
      if (scope === SCOPE_PROJECT) return scopeOf(r) === SCOPE_PROJECT;
      if (scope === SCOPE_SESSION) return scopeOf(r) === SCOPE_SESSION && r.sessionID === sessionID;
      return true;
    });
    const filtered = baseFiltered.filter((r) => condRes.match(r));
    const projCount = asNumber(store.getSync(countKeyOf(SCOPE_PROJECT)));
    const globCount = asNumber(store.getSync(countKeyOf(SCOPE_GLOBAL)));
    const hasCond = !!(listOptions.includeToolLog === true || listOptions.kind === "tool" || condRes.layers || listOptions.layer !== undefined || listOptions.layers !== undefined || listOptions.kind || listOptions.tag || listOptions.tags || listOptions.status || listOptions.disabled !== undefined || listOptions.title || listOptions.condScope);
    const total = hasCond
      ? filtered.length
      : scope === SCOPE_GLOBAL ? globCount : scope === SCOPE_PROJECT ? projCount : projCount + globCount;
    return { items: filtered.slice(0, limit).map(cloneJson), total, scanned: filtered.length, layers: layerCounts(filtered), layerFilter: condRes.layers || null };
  }

  async function moveProject(fromPid, toPid) {
    const from = String(fromPid || "");
    const to = String(toPid || "");
    if (!from || !to || from === to) return { ok: false, error: "源项目和目标项目不能相同" };
    store.refresh(true);
    const keys = [...store.map.keys()].filter((k) => k.startsWith(ENTRY_PREFIX));
    const opts = await readOptions();
    const outcome = await store.transaction((tx) => {
      const readArr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
      const oldRecentKey = "meta:recent:p:" + from;
      const oldFactsKey = "meta:facts:p:" + from;
      const newRecentKey = "meta:recent:p:" + to;
      const newFactsKey = "meta:facts:p:" + to;
      const oldRecent = new Set(readArr(tx.get(oldRecentKey)));
      const oldFacts = new Set(readArr(tx.get(oldFactsKey)));
      const movedNotes = [];
      const movedFacts = [];
      let moved = 0;
      for (const key of keys) {
        const rec = tx.get(key);
        if (!rec || rec.scope === SCOPE_GLOBAL || rec.projectID !== from) continue;
        tx.set(key, Object.assign({}, rec, { projectID: to, scope: SCOPE_PROJECT }));
        oldRecent.delete(key);
        oldFacts.delete(key);
        if (rec.kind === FACT_KIND) movedFacts.push(key);
        else movedNotes.push(key);
        moved++;
      }
      if (!moved) return { moved: 0 };
      tx.set(oldRecentKey, [...oldRecent]);
      tx.set(oldFactsKey, [...oldFacts]);
      tx.set(newRecentKey, [...new Set([...readArr(tx.get(newRecentKey)), ...movedNotes])].slice(-opts.hotWindow));
      tx.set(newFactsKey, [...new Set([...readArr(tx.get(newFactsKey)), ...movedFacts])].slice(-opts.factMax));
      tx.set("meta:count:p:" + from, Math.max(0, asNumber(tx.get("meta:count:p:" + from)) - moved));
      tx.set("meta:count:p:" + to, asNumber(tx.get("meta:count:p:" + to)) + moved);
      return { moved };
    });
    return { ok: true, from, to, moved: outcome.moved };
  }

  async function moveRecord(id, toPid) {
    const key = String(id || "");
    const to = String(toPid || "");
    if (!key.startsWith(ENTRY_PREFIX) || !to) return { ok: false, error: "参数不完整" };
    store.refresh(true);
    const seed = store.map.get(key);
    if (!seed || seed.scope === SCOPE_GLOBAL) return { ok: false, error: "只能移动项目域记忆" };
    const from = seed.projectID;
    if (!from || from === to) return { ok: false, error: "源项目和目标项目相同" };
    // 1.4.4 评审修复：属主守卫与 forget/setDisabled 一致
    if (from !== pid) return { ok: false, error: "只能移动本项目的记忆", foreign: true, owner: from };
    const opts = await readOptions();
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(key);
      if (!rec || rec.scope === SCOPE_GLOBAL) return null;
      const readArr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
      const oldRecentKey = "meta:recent:p:" + from;
      const oldFactsKey = "meta:facts:p:" + from;
      const newRecentKey = "meta:recent:p:" + to;
      const newFactsKey = "meta:facts:p:" + to;
      const isFact = rec.kind === FACT_KIND;
      tx.set(key, Object.assign({}, rec, { projectID: to, scope: SCOPE_PROJECT }));
      tx.set(oldRecentKey, readArr(tx.get(oldRecentKey)).filter((x) => x !== key));
      tx.set(oldFactsKey, readArr(tx.get(oldFactsKey)).filter((x) => x !== key));
      const targetKey = isFact ? newFactsKey : newRecentKey;
      const cap = isFact ? opts.factMax : opts.hotWindow;
      tx.set(targetKey, [...new Set([...readArr(tx.get(targetKey)), key])].slice(-cap));
      tx.set("meta:count:p:" + from, Math.max(0, asNumber(tx.get("meta:count:p:" + from)) - 1));
      tx.set("meta:count:p:" + to, asNumber(tx.get("meta:count:p:" + to)) + 1);
      return { from, to };
    });
    return outcome ? { ok: true, id: key, from, to } : { ok: false, error: "找不到条目" };
  }

  async function setDisabled(id, disabled) {
    const key = String(id || "");
    if (!key.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(key);
      if (!rec) return null;
      if (scopeOf(rec) === SCOPE_PROJECT && rec.projectID !== pid) {
        return { foreign: true, owner: rec.projectID };
      }
      tx.set(key, Object.assign({}, rec, { disabled: disabled === true }));
      return { scope: scopeOf(rec) };
    });
    if (!outcome) return { ok: false, error: "找不到条目 " + key };
    if (outcome.foreign) return { ok: false, error: "条目属于其他项目（" + outcome.owner + "）" };
    return { ok: true, id: key, disabled: disabled === true, scope: outcome.scope };
  }

  async function forget(id) {
    const key = String(id || "");
    if (!key.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(key);
      if (!rec) return null;
      const recScope = scopeOf(rec);
      if (recScope === SCOPE_PROJECT && rec.projectID !== pid) {
        return { foreign: true, owner: rec.projectID };
      }
      tx.remove(key);
      tx.remove(VEC_PREFIX + key);
      const prevRules = tx.get("meta:rules");
      if (Array.isArray(prevRules)) tx.set("meta:rules", prevRules.filter((x) => x !== key));
      for (const wk of [recentKeyOf(recScope), factsKeyOf(recScope)]) {
        const raw = tx.get(wk);
        const keys = Array.isArray(raw) ? raw : [];
        const next = keys.filter((k) => k !== key);
        if (next.length !== keys.length) tx.set(wk, next);
      }
      const countKey = countKeyOf(recScope);
      const count = Math.max(0, asNumber(tx.get(countKey)) - 1);
      tx.set(countKey, count);
      return { scope: recScope };
    });
    if (!outcome) return { ok: false, error: "找不到条目 " + key };
    if (outcome.foreign) {
      return { ok: false, error: "条目属于其他项目（" + outcome.owner + "），跨项目删除已拒绝" };
    }
    return { ok: true, id: key, scope: outcome.scope };
  }

  /** 铁律：全局 fact + iron/rule/铁律 标签；独立列表，不受普通检索窗口挤占。 */
  async function setAgents(id, agents) {
    const idKey = String(id || "");
    if (!idKey.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const list = [...new Set((Array.isArray(agents) ? agents : []).filter((a) => typeof a === "string"))].slice(0, 20);
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(idKey);
      if (!rec) return null;
      const prev = Array.isArray(rec.agents) ? rec.agents : [];
      const next = { ...rec, agents: list, updatedAt: Date.now() };
      tx.set(idKey, next);
      const raw = tx.get("meta:agent-index");
      const index = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
      for (const agent of new Set([...prev, ...list])) {
        const arr = Array.isArray(index[agent]) ? index[agent].filter((x) => x !== idKey) : [];
        if (list.includes(agent)) arr.push(idKey);
        if (arr.length) index[agent] = [...new Set(arr)].slice(-5000);
        else delete index[agent];
      }
      tx.set("meta:agent-index", index);
      return { record: next };
    });
    return outcome ? { ok: true, id: idKey, record: outcome.record } : { ok: false, error: "找不到条目" };
  }

  /** 1.4.4 记忆分级：改级一次事务，自动维护 meta:rules 成员关系。1.5.13：可携带用户确认元数据。 */
  async function setPriority(id, level, options = {}) {
    const idKey = String(id || "");
    if (!idKey.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const n = Math.round(Number(level));
    if (!(n >= 0 && n <= 6)) return { ok: false, error: "priority 必须在 0–6" };
    if (n === 0) {
      store.refresh(true);
      const cur = store.map.get(idKey);
      // 联合终稿 v3：已是 P0 时无状态变化即 no-op 成功（不触发闸门、不写审计、不自动降级）。
      if (cur && Number(cur.priority) === 0) return { ok: true, id: idKey, record: cur, unchanged: true };
      if (cur && Number(cur.priority) !== 0) {
        const low = lowValueOf(cur);
        if (low.lowValue && options.allowLowValue !== true) return { ok: false, error: "low-value", detail: low.lowValueReason };
      }
    }
    const confirmMeta = sanitizeVerificationMeta({
      confirmedBy: options && options.confirmedBy,
      confirmedAt: options && options.confirmedAt,
    });
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(idKey);
      if (!rec) return null;
      const next = { ...rec, priority: n, ...confirmMeta, updatedAt: Date.now() };
      tx.set(idKey, next);
      const prevRules = Array.isArray(tx.get("meta:rules")) ? tx.get("meta:rules") : [];
      const shouldRule = isRule(next);
      const hasRule = prevRules.includes(idKey);
      if (shouldRule && !hasRule) tx.set("meta:rules", [idKey, ...prevRules].slice(0, 200));
      else if (!shouldRule && hasRule) tx.set("meta:rules", prevRules.filter((x) => x !== idKey));
      return { record: next };
    });
    return outcome ? { ok: true, id: idKey, record: outcome.record } : { ok: false, error: "找不到条目" };
  }

  /** 1.5.5：P0 降级单一入口——改级 + 剥铁律标签 + 维护 meta:rules。 */
  async function demoteRule(id, options = {}) {
    const idKey = String(id || "");
    if (!idKey.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const level = Math.max(3, Math.min(4, Math.round(Number(options.level) || 3)));
    const reason = String(options.reason || "").slice(0, 40);
    const by = String(options.by || "").slice(0, 80);
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(idKey);
      if (!rec) return null;
      const tags = (Array.isArray(rec.tags) ? rec.tags : []).filter((t) => IRON_RULE_TAGS.indexOf(String(t).toLowerCase()) < 0);
      const next = {
        ...rec,
        priority: level,
        tags: [...new Set([...tags, "p0-superseded"])].slice(0, 12),
        updatedAt: Date.now(),
      };
      if (reason) next.supersededReason = reason;
      if (by) next.supersededBy = by;
      tx.set(idKey, next);
      const prevRules = Array.isArray(tx.get("meta:rules")) ? tx.get("meta:rules") : [];
      tx.set("meta:rules", prevRules.filter((x) => x !== idKey));
      return { record: next };
    });
    return outcome ? { ok: true, id: idKey, record: outcome.record } : { ok: false, error: "找不到条目" };
  }

  /** 1.5.5：P0 提升单一入口——P0 + 补 iron 标签 + 维护 meta:rules。 */
  async function promoteRule(id, options = {}) {
    const idKey = String(id || "");
    if (!idKey.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    // 联合终稿 v3：内部 P0 提升单一入口同样过闸。
    store.refresh(true);
    const cur = store.map.get(idKey);
    if (cur && Number(cur.priority) !== 0 && options.allowLowValue !== true) {
      const low = lowValueOf(cur);
      if (low.lowValue) return { ok: false, error: "low-value", detail: low.lowValueReason };
    }
    const extra = (Array.isArray(options.tags) ? options.tags : []).filter((t) => typeof t === "string");
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(idKey);
      if (!rec) return null;
      const base = (Array.isArray(rec.tags) ? rec.tags : []).filter((t) => IRON_RULE_TAGS.indexOf(String(t).toLowerCase()) < 0);
      const next = {
        ...rec,
        priority: 0,
        tags: [...new Set([...base, ...extra, "iron"])].slice(0, 12),
        updatedAt: Date.now(),
      };
      tx.set(idKey, next);
      const prevRules = Array.isArray(tx.get("meta:rules")) ? tx.get("meta:rules") : [];
      tx.set("meta:rules", [idKey, ...prevRules.filter((x) => x !== idKey)].slice(0, 200));
      return { record: next };
    });
    return outcome ? { ok: true, id: idKey, record: outcome.record } : { ok: false, error: "找不到条目" };
  }

  async function markAgent(id, agent) {
    const idKey = String(id || "");
    const name = String(agent || "").trim().slice(0, 32);
    if (!idKey.startsWith(ENTRY_PREFIX) || !name) return { ok: false };
    store.refresh(true);
    const rec = store.map.get(idKey);
    if (!rec) return { ok: false };
    const prev = Array.isArray(rec.agents) ? rec.agents : [];
    if (prev.includes(name)) return { ok: true, skipped: true };
    return setAgents(idKey, [...prev, name]);
  }

  /**
   * 1.4.3 批量打 agent 标：一次事务合并多个 id（并发写入时不放大锁竞争）。
   * 已带该标的 id 跳过；返回 { ok, marked: number, missing: number }。
   */
  async function markAgents(agent, ids) {
    const name = String(agent || "").trim().slice(0, 32);
    const list = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string" && x.startsWith(ENTRY_PREFIX)))];
    if (!name || !list.length) return { ok: false, error: "agent 或 ids 为空", marked: 0, missing: 0 };
    store.refresh(true);
    let missing = 0;
    await store.transaction((tx) => {
      const indexRaw = tx.get("meta:agent-index");
      const index = indexRaw && typeof indexRaw === "object" && !Array.isArray(indexRaw) ? { ...indexRaw } : {};
      const own = Array.isArray(index[name]) ? [...index[name]] : [];
      for (const idKey of list) {
        const rec = tx.get(idKey);
        if (!rec || typeof rec !== "object") {
          missing++;
          continue;
        }
        const prev = Array.isArray(rec.agents) ? rec.agents : [];
        if (!prev.includes(name)) tx.set(idKey, { ...rec, agents: [...prev, name], updatedAt: Date.now() });
        if (!own.includes(idKey)) own.push(idKey);
      }
      if (own.length) index[name] = [...new Set(own)].slice(-5000);
      else delete index[name];
      tx.set("meta:agent-index", index);
      return { marked: list.length - missing };
    });
    return { ok: true, agent: name, marked: list.length - missing, missing };
  }

  /**
   * 1.4.3 批量删除（本项目域内）：一次事务清理条目/向量/铁律/窗口/计数，
   * 供 GUI 批量删除与 restore 前清理使用；外部 id（其他项目）拒绝。
   */
  /** 1.4.7：相似记忆合并蒸馏。原子写入新记录并删除所选旧记录。 */
  // T305：长期信息（偏好/禁忌/习惯/踩坑/项目规律）融入 H/M 层，并合并 occurrences/userQuotes/superseded。
  // 规则：显式 category 优先或关键词识别；H=偏好/禁忌/习惯/踩坑(priority3)，M=项目规律(priority4)；不写 P0/R0/R1；
  // 同类别同内容签名合并（occurrences 累加、userQuotes 去重、不新增重复记录）；显式 supersedeId 覆盖（旧记录 supersededBy，退出召回）；
  // 显式 mergeIntoId 合并到目标记录（可 replaceText 覆盖并记 superseded）。全程单事务原子提交。
  async function upsertLongTerm(input = {}) {
    const opts = await readOptions(input.agent);
    const rawText = String(input.text == null ? "" : input.text).trim();
    if (!rawText) return { ok: false, code: "LONGTERM_EMPTY", error: "长期信息正文为空" };
    const cls = classifyLongTerm({ category: input.category, text: rawText, title: input.title || "" });
    if (!cls.ok) return { ok: false, code: "LONGTERM_CATEGORY_REQUIRED", error: "无法识别长期信息类别；请显式指定 category=preference|taboo|habit|pitfall|projectRule" };
    const scope = input.scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : input.scope === SCOPE_SESSION ? SCOPE_SESSION : SCOPE_PROJECT;
    if (scope === SCOPE_SESSION && !sessionID) return { ok: false, code: "LONGTERM_NO_SESSION", error: "scope=session 需要 sessionID" };
    if (scope === SCOPE_PROJECT && (!pid || pid === "unknown")) return { ok: false, code: "LONGTERM_NO_PROJECT", error: "无项目 id，不能写项目域长期信息" };
    if (isGlobalNonP0(scope, cls.priority) && input.allowGlobalNonP0 !== true) return { ok: false, code: "GLOBAL_NON_P0", error: GLOBAL_NON_P0_ERROR };
    const red = redactText(rawText, opts.redact);
    const text = clamp(red.text, MAX_TEXT);
    if (!compactLength(text)) return { ok: false, code: "LONGTERM_EMPTY", error: "长期信息正文为空" };
    const title = clamp(redactText(input.title || firstLine(text), opts.redact).text, MAX_TITLE);
    const sig = longTermSignature(cls.category, text);
    const tags = [...new Set(cls.tags.concat(Array.isArray(input.tags) ? input.tags.filter((t) => typeof t === "string") : []))].slice(0, 12);
    const now = Date.now();
    const incInput = {};
    incInput.occurrences = input.occurrenceIncrement !== undefined ? input.occurrenceIncrement : 1;
    if (input.userQuote !== undefined) incInput.userQuote = input.userQuote;
    if (Array.isArray(input.userQuotes)) incInput.userQuotes = input.userQuotes;
    if (incInput.userQuote === undefined && !incInput.userQuotes) incInput.userQuote = { text: rawText, ts: now, source: typeof input.source === "string" ? input.source.slice(0, 32) : "longterm" };
    const inc = sanitizeLongTermInput(incInput, opts);
    const sameScope = (r) => scopeOf(r) === scope && (scope !== SCOPE_PROJECT || String(r.projectID || "") === String(pid)) && (scope !== SCOPE_SESSION || String(r.sessionID || "") === String(sessionID));
    const mkRecord = (id, merged) => ({
      v: 2,
      id,
      ts: now,
      scope,
      projectID: scope === SCOPE_GLOBAL ? GLOBAL_OWNER : pid,
      sessionID: scope === SCOPE_SESSION ? sessionID : "",
      kind: "note",
      priority: cls.priority,
      ephemeral: false,
      expiresAt: 0,
      title,
      text,
      tags,
      source: typeof input.source === "string" && input.source.trim() ? input.source.slice(0, 32) : "longterm",
      projectName: scope === SCOPE_PROJECT && typeof input.projectName === "string" ? input.projectName.slice(0, 80) : "",
      runtime: { host: String(input.source || "longterm").slice(0, 32), version: VERSION },
      agents: Array.isArray(input.agents) ? [...new Set(input.agents.filter((a) => typeof a === "string"))].slice(0, 20) : [],
      layer: cls.layer,
      category: cls.category,
      ...(scope === SCOPE_GLOBAL && input.allowGlobalNonP0 === true ? { globalNonP0Allowed: true } : {}),
      // P3-3：confirmedBy/confirmedAt 仅 correction/taboo/preference（applyCorrection 路径）落盘，其他类别不透传确认元数据。
      ...((cls.category === "correction" || cls.category === "taboo" || cls.category === "preference") ? sanitizeVerificationMeta(input) : {}),
      occurrences: merged.occurrences !== undefined ? merged.occurrences : 1,
      ...(merged.userQuotes ? { userQuotes: merged.userQuotes } : {}),
      ...(merged.superseded ? { superseded: merged.superseded } : {}),
      ...(merged.supersedes ? { supersedes: merged.supersedes } : {}),
      updatedAt: now,
      lastSeenAt: now,
    });
    const applyLongTermUpdate = (tx, target, now2) => {
      const stamp = { updatedAt: now2, lastSeenAt: now2 };
      const mt = mergeLongTermFields([target], inc);
      // T306 r4 P2-1：同签名合并/mergeIntoId 也须落盘确认元数据——入参带合法 confirmedBy 且目标/类别为三类时，
      // 写入 confirmedBy 并由引擎生成 confirmedAt（忽略调用方传入），否则保留目标原有元数据（不洗白）。
      const updCat = String(target.category || cls.category || "");
      const updBy = input.confirmedBy === "user:cli" || input.confirmedBy === "user:gui" ? input.confirmedBy : "";
      const updConfirm = updBy && ["correction", "taboo", "preference"].includes(updCat) ? { confirmedBy: updBy, confirmedAt: new Date(now2).toISOString() } : {};
      let next = {
        ...target,
        occurrences: mt.occurrences !== undefined ? mt.occurrences : 1,
        ...(mt.userQuotes ? { userQuotes: mt.userQuotes } : {}),
        ...(mt.superseded ? { superseded: mt.superseded } : {}),
        ...(mt.supersedes ? { supersedes: mt.supersedes } : {}),
        ...updConfirm,
        ...stamp,
      };
      if (input.replaceText === true) {
        const sup = normalizeLongTermFields({ superseded: [...(Array.isArray(next.superseded) ? next.superseded : []), longTermSummaryOf(target, now2)] }).superseded || [];
        next = { ...next, text, title, superseded: sup };
      }
      tx.set(target.id, next);
      return next;
    };
    store.refresh(true);
    const outcome = await store.transaction(async (tx) => {
      const now2 = Date.now();
      // P1-1：supersedeId/mergeIntoId 的目标必须是可操作长期信息（带 category 或 longterm 标签、非 P0/R1 铁律、非 ephemeral、未禁用/未替代）。
      const isLongTermTarget = (r) => {
        if (!r || typeof r !== "object") return false;
        if (r.ephemeral === true) return false;
        if (Number(r.priority) === 0 || Number(r.priority) === 1) return false;
        const lo = layerOfRecord(r);
        if (lo === "R0" || lo === "R1" || isRule(r)) return false;
        const tagOk = Array.isArray(r.tags) && r.tags.some((t) => String(t).toLowerCase() === LONGTERM_TAG);
        const catOk = typeof r.category === "string" && LONGTERM_CATEGORIES.includes(r.category);
        return tagOk || catOk;
      };
      const sameSig = [];
      let targetMergeRaw = null, targetSupRaw = null;
      for (const [k, r] of store.map) {
        if (!k.startsWith(ENTRY_PREFIX) || !r || typeof r !== "object") continue;
        if (!sameScope(r)) continue;
        if (input.supersedeId && k === String(input.supersedeId)) targetSupRaw = r;
        if (input.mergeIntoId && k === String(input.mergeIntoId)) targetMergeRaw = r;
        if (r.disabled === true || r.supersededBy) continue;
        if (!isLongTermTarget(r)) continue;
        if (typeof r.category === "string" && r.category === cls.category && longTermSignature(cls.category, r.text) === sig) sameSig.push(r);
      }
      const checkTarget = (r) => {
        if (!r) return { ok: false, code: "LONGTERM_TARGET_NOT_FOUND", error: "目标不存在或不在当前域" };
        if (r.disabled === true) return { ok: false, code: "LONGTERM_TARGET_INVALID", error: "目标已禁用，不能合并/替代" };
        if (r.supersededBy) return { ok: false, code: "LONGTERM_TARGET_INVALID", error: "目标已被替代，不能再次合并/替代" };
        if (!isLongTermTarget(r)) return { ok: false, code: "LONGTERM_TARGET_INVALID", error: "目标不是可操作长期信息（须带 category/longterm 标签、非 P0/R0/R1 铁律、非 ephemeral）" };
        return { ok: true, target: r };
      };
      const writeNew = (id, rec) => { tx.set(id, rec); applyWindow(tx, id, false, scope, opts, rec); return rec; };
      const addRestraintIndex = (rec) => {
        if (!isRecurrenceRecord(rec)) return;
        const ik = restraintIndexKey(scope, scope === SCOPE_SESSION ? sessionID : scope === SCOPE_PROJECT ? pid : "");
        const raw = tx.get(ik);
        const arr = Array.isArray(raw) ? raw.filter((x) => typeof x === "string" && x !== rec.id) : [];
        arr.push(rec.id);
        tx.set(ik, arr.slice(-5000));
      };
      const uniqueId = (base) => {
        if (!store.map.has(base)) return base;
        const stem = base.startsWith(ENTRY_PREFIX) ? base.slice(ENTRY_PREFIX.length) : base;
        let id = ENTRY_PREFIX + sanitizeKey(stem + ":" + shortHash(String(now2) + ":" + Math.random()));
        if (store.map.has(id)) id = ENTRY_PREFIX + sanitizeKey(stem + ":r:" + shortHash(String(Math.random()) + ":" + now2));
        return id;
      };
      if (input.supersedeId) {
        const chk = checkTarget(targetSupRaw);
        if (!chk.ok) return chk;
        const targetSup = chk.target;
        const newId = uniqueId(ENTRY_PREFIX + sanitizeKey("lt-upd:" + cls.category + ":" + shortHash(sig) + ":" + shortHash(String(now2) + ":" + targetSup.id)));
        const merged = normalizeLongTermFields({ occurrences: inc.occurrences || 1, userQuotes: inc.userQuotes, superseded: [longTermSummaryOf(targetSup, now2)].concat(inc.superseded || []), supersedes: [targetSup.id].concat(inc.supersedes || []) });
        const rec = mkRecord(newId, merged);
        writeNew(newId, rec);
        addRestraintIndex(rec);
        const oldTags = ["superseded", ...new Set(Array.isArray(targetSup.tags) ? targetSup.tags : [])].filter((t, i, a) => a.indexOf(t) === i).slice(0, 12);
        tx.set(targetSup.id, { ...targetSup, supersededBy: newId, tags: oldTags, updatedAt: now2 });
        return { ok: true, action: "superseded", id: newId, record: rec, supersededId: targetSup.id, category: cls.category, layer: cls.layer };
      }
      if (input.mergeIntoId) {
        const chk = checkTarget(targetMergeRaw);
        if (!chk.ok) return chk;
        const targetMerge = chk.target;
        const next = applyLongTermUpdate(tx, targetMerge, now2);
        addRestraintIndex(next);
        return { ok: true, action: "merged", id: targetMerge.id, record: next, category: String(targetMerge.category || cls.category), layer: String(targetMerge.layer || cls.layer) };
      }
      if (sameSig.length) {
        const target = sameSig.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))[0];
        const next = applyLongTermUpdate(tx, target, now2);
        addRestraintIndex(next);
        return { ok: true, action: "merged", id: target.id, record: next, category: String(target.category || cls.category), layer: String(target.layer || cls.layer) };
      }
      // P2-1：确定性 ID 冲突（已替代/已禁用/历史记录占用同一 ID）时改用带时间/随机后缀的新 ID，绝不覆盖已有记录（保留审计链）。
      const newId = uniqueId(ENTRY_PREFIX + sanitizeKey("lt:" + cls.category + ":" + shortHash(sig) + ":" + scope + ":" + (scope === SCOPE_PROJECT ? pid : scope === SCOPE_SESSION ? sessionID : "g")));
      const merged = normalizeLongTermFields({ occurrences: inc.occurrences || 1, userQuotes: inc.userQuotes, superseded: inc.superseded, supersedes: inc.supersedes });
      const rec = mkRecord(newId, merged);
      writeNew(newId, rec);
      addRestraintIndex(rec);
      return { ok: true, action: "created", id: newId, record: rec, category: cls.category, layer: cls.layer };
    });
    if (outcome && outcome.ok) { try { flush(); } catch {} }
    return outcome;
  }

  // T306：用户纠正/骂人协议写入门禁——只认可信通道显式 confirmedBy（user:cli/user:gui）；confirm:true 不再代为确认；
  // confirmedAt 由引擎生成；仅写 correction/taboo/preference（H 层，防复犯来源）。
  async function applyCorrection(input = {}) {
    const by = String(input.confirmedBy || "").trim();
    if (!by) return { ok: false, code: "CORRECTION_CHANNEL_REQUIRED", error: "纠正写入必须由可信通道显式提供 confirmedBy=user:cli|user:gui（confirm:true 不再代为确认）；未确认不写入" };
    if (by !== "user:cli" && by !== "user:gui") return { ok: false, code: "CORRECTION_CONFIRM_INVALID", error: "confirmedBy 非法（仅允许 user:cli / user:gui）；未确认不写入" };
    const cat = String(input.category || "correction").trim();
    if (!["correction", "taboo", "preference"].includes(cat)) return { ok: false, code: "CORRECTION_CATEGORY_INVALID", error: "纠正协议只写 correction/taboo/preference 三类（H 层）" };
    const r = await upsertLongTerm({ ...input, category: cat, confirmedBy: by, confirmedAt: new Date().toISOString() });
    if (!r || !r.ok) return r;
    return { ...r, protocol: "correction", confirmed: true, confirmedBy: by };
  }

  // T306：每轮防复犯块（独立 goalBudgetTokens 槽，≤200 tokens；只读幂等；仅当前实例域：项目=当前 pid / 会话=当前 sessionID / 全局）。
  async function recurrenceBlock(input = {}) {
    const opts = await readOptions(input.agent);
    const gb = input.goalBudgetTokens !== undefined ? normalizeGoalBudgetTokens(input.goalBudgetTokens) : goalBudgetTokens(opts);
    store.refresh(false);
    const sameScope = (r) => {
      const sc = r.scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : r.scope === SCOPE_SESSION ? SCOPE_SESSION : SCOPE_PROJECT;
      if (sc === SCOPE_GLOBAL) return true;
      if (sc === SCOPE_SESSION) return !!sessionID && String(r.sessionID || "") === String(sessionID);
      return String(r.projectID || "") === String(pid);
    };
    const seen = new Set();
    const recs = [];
    // 优先读专用防复犯索引（meta:restraint:*）；兼容未入索引的域内活跃防复犯记录（遍历 map 仅取本域）。
    const idxKeys = [restraintIndexKey(SCOPE_PROJECT, pid), "meta:restraint:g"];
    if (sessionID) idxKeys.push(restraintIndexKey(SCOPE_SESSION, sessionID));
    for (const ik of idxKeys) {
      const raw = store.map.get(ik);
      if (!Array.isArray(raw)) continue;
      for (const id of raw) {
        if (typeof id !== "string" || seen.has(id)) continue;
        seen.add(id);
        const r = store.map.get(id);
        if (r && typeof r === "object" && sameScope(r) && isRecurrenceRecord(r)) recs.push(r);
      }
    }
    for (const [k, r] of store.map) {
      if (!String(k).startsWith(ENTRY_PREFIX) || seen.has(k) || !r || typeof r !== "object") continue;
      if (!sameScope(r) || !isRecurrenceRecord(r)) continue;
      recs.push(r);
    }
    const block = renderRecurrenceBlock(recs, { budgetTokens: gb, maxTokens: RECURRENCE_BLOCK_MAX_TOKENS });
    const allocation = allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: block.tokens, hasActiveGoal: false, goalBudgetTokens: gb });
    const pc = await p0Check();
    return { ok: true, scope: "goal-independent", scopeFilter: { projectID: pid, sessionID: sessionID || "" }, goalBudgetTokens: gb, p0Budget: pc.p0Budget, p0Tokens: pc.p0Tokens, allocation, ...block };
  }

  async function mergeRecords(ids, options = {}) {
    const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string" && x.startsWith(ENTRY_PREFIX)))];
    if (wanted.length < 2) return { ok: false, error: "至少选择 2 条记忆" };
    const opts = await readOptions();
    store.refresh(true);
    const records = wanted.map((id) => store.map.get(id)).filter((r) => r && typeof r === "object");
    if (records.length < 2) return { ok: false, error: "有效记录不足 2 条" };
    const foreign = records.filter((r) => scopeOf(r) === SCOPE_PROJECT && r.projectID !== pid);
    if (foreign.length) return { ok: false, error: "包含其他项目的记忆，已拒绝合并", foreign: foreign.map((r) => r.id) };

    const globalAll = records.every((r) => scopeOf(r) === SCOPE_GLOBAL);
    const sessionAll = records.every((r) => scopeOf(r) === SCOPE_SESSION);
    const scopeSet = new Set(records.map((r) => scopeOf(r)));
    if (scopeSet.size > 1 && !options.scope) {
      return { ok: false, error: "所选记忆跨作用域，请显式指定 scope（global/project/session）" };
    }
    const scope =
      options.scope === SCOPE_GLOBAL || options.scope === SCOPE_PROJECT || options.scope === SCOPE_SESSION
        ? options.scope
        : globalAll
          ? SCOPE_GLOBAL
          : sessionAll
            ? SCOPE_SESSION
            : SCOPE_PROJECT;
    if (scope === SCOPE_SESSION && (!sessionID || records.some((r) => r.sessionID !== sessionID))) {
      return { ok: false, error: "会话记忆只能合并当前会话" };
    }
    if (scope === SCOPE_PROJECT && records.some((r) => scopeOf(r) === SCOPE_PROJECT && r.projectID !== pid)) {
      return { ok: false, error: "项目记忆只能合并当前项目" };
    }

    // 1.5.9：单轮整体去重；按内容时间降序（新值优先），导入时间降权。
    // 同 ts：正文长度降序 → id 升序，保证确定性。
    const mergeRank = (r) => ({
      imported: r && r.tsSource === "import" ? 1 : 0,
      ts: Number(r && r.ts) || 0,
      len: String((r && (r.text || r.title)) || "").length,
      id: String((r && r.id) || ""),
    });
    const mergeTexts = (list) => {
      const sorted = list.slice().sort((a, b) => {
        const A = mergeRank(a);
        const B = mergeRank(b);
        if (A.imported !== B.imported) return A.imported - B.imported;
        if (A.ts !== B.ts) return B.ts - A.ts;
        if (A.len !== B.len) return B.len - A.len;
        return A.id.localeCompare(B.id);
      });
      const blocks = [];
      for (const r of sorted) {
        const raw = String(r.text || r.title || "").trim();
        if (raw) blocks.push(raw);
      }
      return dedupeTextLinesDetailed(blocks.join("\n"));
    };
    const autoMerge = mergeTexts(records);
    const useCustomText = options.text !== undefined && Boolean(String(options.text).trim());
    const rawText = useCustomText ? String(options.text) : autoMerge.text;
    if (!compactLength(rawText)) return { ok: false, error: "合并后正文为空" };
    const red = redactText(rawText, opts.redact);
    const text = clamp(red.text, MAX_TEXT);
    const titleSource =
      options.title !== undefined && String(options.title).trim()
        ? String(options.title)
        : records.map((r) => String(r.title || firstLine(r.text || ""))).sort((a, b) => b.length - a.length)[0] || firstLine(text);
    const title = clamp(redactText(titleSource, opts.redact).text, MAX_TITLE);
    const tags = [...new Set(
      records.flatMap((r) => (Array.isArray(r.tags) ? r.tags : []))
        .concat(Array.isArray(options.tags) ? options.tags : [])
        .filter((t) => typeof t === "string"),
    )].slice(0, 12);
    const ltRecords = records.some((r) => r && (typeof r.category === "string" || (Array.isArray(r.tags) && r.tags.some((t) => String(t).toLowerCase() === LONGTERM_TAG)) || r.occurrences !== undefined || r.userQuotes !== undefined || r.superseded !== undefined));
    // 复审 r2 P2-1：priority 始终取来源最小值——来源含 P0/P1 时保持铁律优先级（不因混入长期记录被降级丢铁律）；纯长期来源 3/4 自然保持 3/4。
    const priority =
      options.priority !== undefined && options.priority !== null
        ? clampPriority(options.priority, 4)
        : Math.min(...records.map((r) => clampPriority(r.priority, 4)));
    const kind =
      options.kind === "fact" || options.kind === "note" || options.kind === "user" || options.kind === "tool"
        ? options.kind
        : records.some((r) => r.kind === FACT_KIND)
          ? FACT_KIND
          : "note";
    const projectID = scope === SCOPE_GLOBAL ? GLOBAL_OWNER : records.find((r) => r.projectID)?.projectID || pid;
    // T305：长期信息合并 occurrences/userQuotes/superseded（仅当来源含长期类别/标签/字段时附加；普通合并字段不变）。
    const ltMerge = ltRecords ? mergeLongTermFields(records, {}) : null;
    const ltSuperseded = ltRecords
      ? (normalizeLongTermFields({ superseded: [...(ltMerge.superseded || []), ...records.map((r) => longTermSummaryOf(r, Date.now())).filter(Boolean)] }).superseded || [])
      : null;
    const ltSameCat = ltRecords && records.length > 0 && records.every((r) => r && String(r.category || "") === String(records[0].category || "") && records[0].category);
    const ltSameLayer = ltRecords && records.length > 0 && records.every((r) => r && String(r.layer || "").toUpperCase() === String(records[0].layer || "").toUpperCase() && records[0].layer);
    // T306 r3 P2-1：合并防复犯记录时，仅当全部来源带同一合法 confirmedBy 才保留确认元数据（含较新 confirmedAt），否则不带（不把未确认内容洗成已确认）。
    const ltCategory = ltSameCat ? String(records[0].category || "") : "";
    const confirmBys = records.map((r) => (r && (r.confirmedBy === "user:cli" || r.confirmedBy === "user:gui") ? r.confirmedBy : ""));
    const ltConfirmedBy = ["correction", "taboo", "preference"].includes(ltCategory) && confirmBys.length && confirmBys.every((x) => x && x === confirmBys[0]) ? confirmBys[0] : "";
    const confirmAts = records.map((r) => (r && typeof r.confirmedAt === "string" && !Number.isNaN(Date.parse(r.confirmedAt)) ? r.confirmedAt : "")).filter(Boolean).sort();
    const ltConfirmedAt = ltConfirmedBy && confirmAts.length ? confirmAts[confirmAts.length - 1] : "";
    const mergedId = ENTRY_PREFIX + sanitizeKey("merge:" + shortHash(wanted.slice().sort().join("|") + ":" + text));
    const merged = {
      v: 2,
      id: mergedId,
      ts: Date.now(),
      scope,
      projectID,
      sessionID: scope === SCOPE_SESSION ? sessionID : "",
      kind,
      priority,
      ephemeral: false,
      expiresAt: 0,
      title,
      text,
      tags,
      source: "merge",
      projectName: records.find((r) => r.projectName)?.projectName || "",
      runtime: { host: "merge", version: VERSION },
      agents: [...new Set(records.flatMap((r) => (Array.isArray(r.agents) ? r.agents : [])))].slice(0, 20),
      refs: wanted.slice(0, 20),
      ...(ltMerge ? {
        ...(ltMerge.occurrences !== undefined ? { occurrences: ltMerge.occurrences } : {}),
        ...(ltMerge.userQuotes ? { userQuotes: ltMerge.userQuotes } : {}),
        ...(ltSuperseded ? { superseded: ltSuperseded } : {}),
        ...(ltMerge.supersedes ? { supersedes: ltMerge.supersedes } : {}),
        ...(ltSameCat ? { category: records[0].category } : {}),
        ...(ltSameCat && ltSameLayer ? { layer: String(records[0].layer).toUpperCase() } : {}),
        ...(ltConfirmedBy ? { confirmedBy: ltConfirmedBy, confirmedAt: ltConfirmedAt || new Date().toISOString() } : {}),
      } : {}),
      updatedAt: Date.now(),
    };
    // 联合终稿 v3：合并结果为 P0 时合并正文过闸（任一来源人工标记也拦截），在事务前拒绝，避免部分改写。
    if (priority === 0 && options.allowLowValue !== true) {
      const low = lowValueOf({ text, title, lowValueManual: records.some((r) => r.lowValueManual === true) });
      if (low.lowValue) return { ok: false, error: "low-value", detail: low.lowValueReason };
    }
    // 评审 P0-1：被语义去重折叠的原始行留痕，可人工恢复；不进入注入正文。
    if (!useCustomText && autoMerge.dropped.length) {
      merged.mergeDropped = autoMerge.dropped.slice(0, 20).map((line) => line.slice(0, 500));
    }

    const sources = records.map((r) => ({ id: r.id, title: clamp(String(r.title || firstLine(r.text || "")), 160), scope: scopeOf(r), priority: clampPriority(r.priority, 4), kind: r.kind === FACT_KIND ? FACT_KIND : "note", tags: Array.isArray(r.tags) ? r.tags.slice(0, 12) : [] }));
    if (options.dryRun === true) {
      return { ok: true, dry: true, id: mergedId, record: merged, remove: wanted.slice(), removed: 0, sources };
    }

    const outcome = await store.transaction((tx) => {
      const existing = tx.get(mergedId);
      if (!existing) {
        tx.set(mergedId, merged);
        applyWindow(tx, mergedId, kind === FACT_KIND, scope, opts, merged);
      }
      const removed = [];
      for (const id of wanted) {
        const rec = tx.get(id);
        if (!rec) continue;
        const recScope = scopeOf(rec);
        tx.remove(id);
        tx.remove(VEC_PREFIX + id);
        for (const wk of [recentKeyOf(recScope), factsKeyOf(recScope)]) {
          const raw = tx.get(wk);
          const keys = Array.isArray(raw) ? raw : [];
          const next = keys.filter((x) => x !== id);
          if (next.length !== keys.length) tx.set(wk, next);
        }
        tx.set(countKeyOf(recScope), Math.max(0, asNumber(tx.get(countKeyOf(recScope))) - 1));
        removed.push(id);
      }
      // T306：防复犯索引维护（merge 合并后：新 id 入索引，被删来源 id 移出索引）。
      if (isRecurrenceRecord(merged)) {
        const ik = restraintIndexKey(scope, scope === SCOPE_SESSION ? sessionID : scope === SCOPE_PROJECT ? projectID : "");
        const rawIdx = tx.get(ik);
        const arrIdx = (Array.isArray(rawIdx) ? rawIdx : []).filter((x) => typeof x === "string" && !removed.includes(x) && x !== mergedId);
        arrIdx.push(mergedId);
        tx.set(ik, arrIdx.slice(-5000));
      }
      const prevRules = Array.isArray(tx.get("meta:rules")) ? tx.get("meta:rules") : [];
      let rules = prevRules.filter((x) => !removed.includes(x));
      if (!existing && isRule(merged)) rules = [mergedId, ...rules];
      tx.set("meta:rules", [...new Set(rules)].slice(0, 200));
      return { existing: !!existing, removed };
    });

    return {
      ok: true,
      id: mergedId,
      existing: outcome.existing,
      removed: outcome.removed.length,
      ids: outcome.removed,
      record: merged,
    };
  }

  /** 自动清理可跨项目删除的垃圾判定（与 habits.purgeLowValueGarbage 同口径；有效他项目记忆永不跨域删除）。 */
  function isAutoPurgeGarbageRecord(rec) {
    if (!rec || typeof rec !== "object" || typeof rec.text !== "string") return false;
    if (p0LowValueReason(rec.text, rec.title)) return true;
    const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
    return tags.includes("distilled") && !pollutionReason(rec.text) && !hasCompleteSemantics(rec.text, rec.title);
  }

  async function forgetMany(ids, options = {}) {
    const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string" && x.startsWith(ENTRY_PREFIX)))];
    if (!wanted.length) return { ok: false, error: "ids 为空", removed: 0, foreign: [] };
    const allowForeignGarbage = !!(options && options.allowForeignGarbage === true);
    store.refresh(true);
    const removed = [];
    const foreign = [];
    await store.transaction((tx) => {
      const prevRulesRaw = tx.get("meta:rules");
      let rules = Array.isArray(prevRulesRaw) ? [...prevRulesRaw] : null;
      for (const key of wanted) {
        const rec = tx.get(key);
        if (!rec) continue;
        const recScope = scopeOf(rec);
        const foreignRec = recScope === SCOPE_PROJECT && rec.projectID !== pid;
        if (foreignRec) {
          // 用户 2026-12-20 追加：无完整语义/低价值蒸馏残留自动删除，不因属于其他项目分片而残留；有效他项目记忆仍拒绝。
          if (!allowForeignGarbage || !isAutoPurgeGarbageRecord(rec)) {
            foreign.push(key);
            continue;
          }
        }
        tx.remove(key);
        tx.remove(VEC_PREFIX + key);
        if (rules) rules = rules.filter((x) => x !== key);
        const domPid = foreignRec ? sanitizeKey(rec.projectID || "") : pid;
        const recRecentKey = recScope === SCOPE_GLOBAL ? "meta:recent:g" : recScope === SCOPE_SESSION ? "meta:recent:s:" + sanitizeKey(sessionID || "none") : "meta:recent:p:" + domPid;
        const recFactsKey = recScope === SCOPE_GLOBAL ? "meta:facts:g" : recScope === SCOPE_SESSION ? "meta:facts:s:" + sanitizeKey(sessionID || "none") : "meta:facts:p:" + domPid;
        for (const wk of [recRecentKey, recFactsKey]) {
          const raw = tx.get(wk);
          const keys = Array.isArray(raw) ? raw : [];
          const next = keys.filter((k) => k !== key);
          if (next.length !== keys.length) tx.set(wk, next);
        }
        const recCountKey = recScope === SCOPE_GLOBAL ? "meta:count:g" : recScope === SCOPE_SESSION ? "meta:count:s:" + sanitizeKey(sessionID || "none") : "meta:count:p:" + domPid;
        tx.set(recCountKey, Math.max(0, asNumber(tx.get(recCountKey)) - 1));
        removed.push(key);
      }
      if (rules) tx.set("meta:rules", rules);
      return { removed: removed.length };
    });
    return { ok: removed.length > 0, removed: removed.length, ids: removed, foreign };
  }

  async function deleteProject(targetPid) {
    const target = String(targetPid || "");
    if (!target || target === GLOBAL_OWNER) return { ok: false, error: "项目 id 非法" };
    store.refresh(true);
    const ids = [];
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      if (v.scope === SCOPE_GLOBAL) continue;
      if (String(v.projectID || "") !== target) continue;
      ids.push(k);
    }
    const removed = [];
    await store.transaction((tx) => {
      for (const idKey of ids) {
        const rec = tx.get(idKey);
        if (rec) removed.push(rec);
        tx.remove(idKey);
        tx.remove(VEC_PREFIX + idKey);
        const prevRules = tx.get("meta:rules");
        if (Array.isArray(prevRules)) tx.set("meta:rules", prevRules.filter((x) => x !== idKey));
      }
      tx.set("meta:recent:p:" + target, []);
      tx.set("meta:facts:p:" + target, []);
      tx.set("meta:count:p:" + target, 0);
      const raw = tx.get("meta:agent-index");
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const next = {};
        for (const [agent, list] of Object.entries(raw)) {
          const kept = Array.isArray(list) ? list.filter((x) => !ids.includes(x)) : [];
          if (kept.length) next[agent] = kept;
        }
        tx.set("meta:agent-index", next);
      }
      return { count: ids.length };
    });
    return { ok: true, projectID: target, removed: removed.length, records: removed };
  }

  async function organizeProjects() {
    const raw = await store.get("meta:projects");
    const meta = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
    const base = new Map();
    for (const item of Object.values(meta)) {
      if (!item || typeof item !== "object" || !item.path) continue;
      const name = basename(String(item.path));
      base.set(name, (base.get(name) || 0) + 1);
    }
    const preview = [];
    for (const [id, item] of Object.entries(meta)) {
      if (!item || typeof item !== "object") continue;
      const path = String(item.path || "");
      const alias = String(item.alias || "").trim();
      if (!path) {
        // 没有路径但用户手动改过别名：保留别名，仍标记孤儿（只代表缺目录，不代表没名字）。
        const name = alias || String(item.projectName || "").trim();
        meta[id] = { ...item, projectName: name, orphan: true };
        preview.push({ id, projectName: name, orphan: true });
        continue;
      }
      const name = basename(path);
      const projectName = alias || ((base.get(name) || 0) > 1 ? name + " (" + id.slice(0, 6) + ")" : name);
      meta[id] = { ...item, projectName, orphan: false };
      preview.push({ id, projectName, orphan: false });
    }
    const names = {};
    for (const x of preview) if (x.projectName !== "") names[x.id] = x.projectName;
    return {
      meta,
      preview,
      names,
      named: preview.filter((x) => x.projectName !== "").length,
      orphan: preview.filter((x) => x.orphan).length,
    };
  }

  /** 把项目名同步写进该项目下所有记录（alias / 路径 / 一键整理共用）。 */
  async function applyProjectNames(names) {
    if (!names || typeof names !== "object") return { ok: true, renamed: 0 };
    store.refresh(true);
    const pidSet = new Set(Object.keys(names));
    // 1.4.4 评审修复：锁外只收集 key（不缓存旧对象），事务内 tx.get 重读，
    // 只 patch projectName 字段 —— 避免把并发期间的 updateRecord/setDisabled 改动整体回滚。
    const keys = [...store.map.keys()].filter((k) => k.startsWith(ENTRY_PREFIX));
    const outcome = await store.transaction((tx) => {
      let renamed = 0;
      for (const key of keys) {
        const rec = tx.get(key);
        if (!rec || typeof rec !== "object" || rec.scope === SCOPE_GLOBAL) continue;
        const recPid = String(rec.projectID || "");
        if (!pidSet.has(recPid)) continue;
        const next = String(names[recPid] || "").slice(0, 80);
        if (String(rec.projectName || "") === next) continue;
        tx.set(key, { ...rec, projectName: next, updatedAt: Date.now() });
        renamed++;
      }
      return { renamed };
    });
    return { ok: true, renamed: outcome.renamed };
  }

  /**
   * 1.4.4 项目合并：把 fromId 的全部项目域记录并入 toId（记录改名、窗口迁移、
   * 计数归并、meta 去重一次事务完成）。用于「同一文件夹在不同宿主/会话生成了
   * 多个桶」的归一，以及用户在 GUI 里手动合并项目。
   */
  async function mergeProjects(fromId, toId) {
    const from = String(fromId || "");
    const to = String(toId || "");
    if (!from || !to || from === to) return { ok: false, error: "参数不完整或相同" };
    if (from === GLOBAL_OWNER || to === GLOBAL_OWNER) return { ok: false, error: "全局域不参与项目合并" };
    store.refresh(true);
    const opts = await readOptions();
    const rawMeta = await store.get("meta:projects");
    const meta = rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) ? { ...rawMeta } : {};
    const targetName =
      String((meta[to] && (meta[to].projectName || meta[to].alias)) || "").trim() ||
      String((meta[from] && (meta[from].projectName || meta[from].alias)) || "").trim() ||
      to.slice(0, 6);
    const keys = [...store.map.keys()].filter((k) => k.startsWith(ENTRY_PREFIX));
    const outcome = await store.transaction((tx) => {
      let moved = 0;
      for (const key of keys) {
        const rec = tx.get(key);
        if (!rec || typeof rec !== "object" || rec.scope === SCOPE_GLOBAL) continue;
        if (String(rec.projectID || "") !== from) continue;
        const isFact = rec.kind === FACT_KIND;
        const oldRecent = "meta:recent:p:" + from;
        const oldFacts = "meta:facts:p:" + from;
        const newRecent = "meta:recent:p:" + to;
        const newFacts = "meta:facts:p:" + to;
        tx.set(key, { ...rec, projectID: to, projectName: targetName, updatedAt: Date.now() });
        tx.set(oldRecent, (Array.isArray(tx.get(oldRecent)) ? tx.get(oldRecent) : []).filter((x) => x !== key));
        tx.set(oldFacts, (Array.isArray(tx.get(oldFacts)) ? tx.get(oldFacts) : []).filter((x) => x !== key));
        const targetKey = isFact ? newFacts : newRecent;
        const cap = isFact ? opts.factMax : opts.hotWindow;
        const arr = Array.isArray(tx.get(targetKey)) ? tx.get(targetKey) : [];
        tx.set(targetKey, [...new Set([...arr, key])].slice(-cap));
        moved++;
      }
      const cf = "meta:count:p:" + from;
      const ct = "meta:count:p:" + to;
      tx.set(ct, asNumber(tx.get(ct)) + moved);
      tx.set(cf, 0);
      // meta 合并：保留 to；from 的别名/路径在 to 缺失时继承（不覆盖用户命名）
      const mf = meta[from] || {};
      const mt = meta[to] || {};
      const nextTo = { ...mt };
      if (!nextTo.alias && mf.alias) nextTo.alias = mf.alias;
      if (!nextTo.path && mf.path) nextTo.path = mf.path;
      nextTo.updatedAt = new Date().toISOString();
      const nextMeta = { ...meta };
      nextMeta[to] = nextTo;
      delete nextMeta[from];
      tx.set("meta:projects", nextMeta);
      // 删除墓碑：防止旧快照/旧进程把已合并的桶重新补回（loadLegacySnapshot/writeState 都尊重它）。
      const prevRemoved = Array.isArray(tx.get("meta:projects:removed"))
        ? tx.get("meta:projects:removed").filter((x) => typeof x === "string")
        : [];
      tx.set("meta:projects:removed", [...new Set([...prevRemoved, from])].slice(-200));
      return { moved };
    });
    return { ok: true, from, to, moved: outcome.moved, projectName: targetName };
  }

  /**
   * 1.4.3 旧记录自动迁移（幂等，可重复执行）：
   * - 项目域记忆补 projectName（来自 meta:projects，重名与 organizeProjects 同规则加 hash 前缀）；
   * - 补 runtime = { host: source，version: 当前插件版本 }；
   * - 1.4.4：补 priority/ephemeral/expiresAt 默认值。
   * 标记键按版本号存（meta:migrate:version），不再硬编码 143 —— 未来版本加字段不会被静默跳过。
   */
  // 1.6.0-fixed-r2 T805 收口：已迁移 1.6.0 库的专用窗口残留（tool-log 窗口指向已删/不存在记录、缺活跃 tool-log id）与计数/普通窗口漂移，按活跃记录幂等重建对齐；独立 hygiene 标记只做一次，之后零写。
  const MIGRATE_HYGIENE_VERSION = "1.6.0-r2-window-count-v1";
  const shardSafeId = (v) => String(v || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96) || "unknown";

  async function migrate() {
    const done = await store.get("meta:migrate:version");
    const doneVersion =
      done && typeof done === "object" ? String(done.version || "") : typeof done === "string" ? done : "";
    const hygieneDone = await store.get("meta:migrate:hygiene");
    const hygieneVersion =
      hygieneDone && typeof hygieneDone === "object" ? String(hygieneDone.version || "") : "";
    if (doneVersion === VERSION && hygieneVersion === MIGRATE_HYGIENE_VERSION) {
      return { ok: true, skipped: true, renamed: 0, versioned: 0, normalized: 0 };
    }
    let renamed = 0;
    let versioned = 0;
    let normalized = 0;
    if (doneVersion !== VERSION) {
      const raw = await store.get("meta:projects");
      const meta = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      // 与 organizeProjects 同规则推导项目名：basename；重名加 (id 前 6 位)
      const base = new Map();
      for (const item of Object.values(meta)) {
        if (!item || typeof item !== "object" || !item.path) continue;
        const name = basename(String(item.path));
        base.set(name, (base.get(name) || 0) + 1);
      }
      const nameOf = (pid) => {
        const item = meta[pid];
        if (item && typeof item === "object") {
          if (item.projectName) return String(item.projectName);
          if (item.path) {
            const name = basename(String(item.path));
            return (base.get(name) || 0) > 1 ? name + " (" + pid.slice(0, 6) + ")" : name;
          }
        }
        return "";
      };
      store.refresh(true);
      const ids = [...store.map.keys()].filter((k) => k.startsWith(ENTRY_PREFIX));
      await store.transaction((tx) => {
        for (const idKey of ids) {
          const rec = tx.get(idKey);
          if (!rec || typeof rec !== "object") continue;
          const patch = {};
          if (rec.scope !== SCOPE_GLOBAL && !rec.projectName) {
            const name = nameOf(String(rec.projectID || ""));
            if (name) {
              patch.projectName = String(name).slice(0, 80);
              renamed++;
            }
          }
          if (!rec.runtime || !rec.runtime.version) {
            patch.runtime = {
              host: String((rec.runtime && rec.runtime.host) || rec.source || "cli").slice(0, 32),
              version: VERSION,
            };
            versioned++;
          }
          if (!Number.isFinite(Number(rec.priority)) || rec.ephemeral === undefined || rec.expiresAt === undefined) {
            patch.priority = Number.isFinite(Number(rec.priority)) ? Number(rec.priority) : 4;
            patch.ephemeral = rec.ephemeral === true;
            patch.expiresAt = typeof rec.expiresAt === "number" ? rec.expiresAt : 0;
            normalized++;
          }
          if (Object.keys(patch).length) {
            tx.set(idKey, { ...rec, ...patch, updatedAt: Date.now() });
          }
        }
        tx.set("meta:migrate:version", { version: VERSION, at: Date.now() });
        tx.set("meta:migrate:143", true); // 兼容旧版本读取
        return { renamed, versioned, normalized };
      });
    }
    // 窗口/计数收口：普通 recent/facts/count 与 tool-log 专用窗口按活跃记录对齐（仅写差异；事务内基于持锁最新快照计算）。
    const opts = await readOptions();
    const toolWindowCap = Math.max(200, Number(opts && opts.hotWindow) || 300);
    let hygiene = { version: MIGRATE_HYGIENE_VERSION, at: 0, changed: 0, normalWindows: 0, toolWindows: 0, counts: 0 };
    await store.transaction((tx) => {
      const normal = new Map();
      const tool = new Map();
      const counts = new Map();
      const existing = new Set();
      for (const k of [...store.map.keys()]) {
        if (/^meta:(recent|facts|count|tool-log):/.test(k) || k === "meta:recent" || k === "meta:facts" || k === "meta:count" || k === "meta:tool-log") existing.add(k);
      }
      for (const [k, r] of store.map) {
        if (!k.startsWith(ENTRY_PREFIX) || !r || typeof r !== "object" || r.disabled === true) continue;
        const dom = r.scope === SCOPE_GLOBAL ? "g" : r.scope === SCOPE_SESSION ? "s:" + sanitizeKey(r.sessionID || "none") : "p:" + shardSafeId(r.projectID);
        const item = { k, ts: Number(r.ts) || 0 };
        if (isToolLogRecord(r)) {
          const wk = "meta:tool-log:" + dom;
          if (!tool.has(wk)) tool.set(wk, []);
          tool.get(wk).push(item);
          continue;
        }
        counts.set("meta:count:" + dom, (counts.get("meta:count:" + dom) || 0) + 1);
        const wk = (r.kind === "fact" ? "meta:facts:" : "meta:recent:") + dom;
        if (!normal.has(wk)) normal.set(wk, []);
        normal.get(wk).push(item);
      }
      const expected = new Map();
      for (const [wk, list] of normal) {
        list.sort((a, b) => a.ts - b.ts);
        expected.set(wk, list.slice(-(wk.startsWith("meta:facts:") ? 2000 : 5000)).map((x) => x.k));
      }
      for (const [wk, list] of tool) {
        list.sort((a, b) => a.ts - b.ts);
        expected.set(wk, list.slice(-toolWindowCap).map((x) => x.k));
      }
      for (const [ck, n] of counts) expected.set(ck, n);
      let changed = 0;
      for (const k of existing) {
        if (!expected.has(k)) {
          tx.remove(k);
          changed++;
        }
      }
      for (const [k, v] of expected) {
        if (JSON.stringify(tx.get(k)) !== JSON.stringify(v)) {
          tx.set(k, v);
          changed++;
        }
      }
      hygiene = { version: MIGRATE_HYGIENE_VERSION, at: Date.now(), changed, normalWindows: normal.size, toolWindows: tool.size, counts: counts.size };
      tx.set("meta:migrate:hygiene", hygiene);
      return null;
    });
    return { ok: true, skipped: false, renamed, versioned, normalized, hygiene };
  }

  async function changeScope(id, toScope, toPid) {
    const idKey = String(id || "");
    if (!idKey.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const scope = toScope === SCOPE_GLOBAL ? SCOPE_GLOBAL : SCOPE_PROJECT;
    const targetPid = scope === SCOPE_GLOBAL ? GLOBAL_OWNER : String(toPid || "");
    if (scope === SCOPE_PROJECT && !targetPid) return { ok: false, error: "项目不能为空" };
    const opts = await readOptions();
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(idKey);
      if (!rec) return null;
      // 1.4.4 评审修复：与 forget/setDisabled 一致的属主守卫 —— 防止跨项目实例改动他人项目记录
      const fromScope0 = scopeOf(rec);
      if (fromScope0 === SCOPE_PROJECT && rec.projectID !== pid) {
        return { foreign: true, owner: rec.projectID };
      }
      const fromScope = fromScope0;
      const fromPid = rec.projectID || GLOBAL_OWNER;
      if (fromScope === scope && fromPid === targetPid) return { record: rec, unchanged: true };
      const oldRecent = fromScope === SCOPE_GLOBAL ? "meta:recent:g" : "meta:recent:p:" + fromPid;
      const oldFacts = fromScope === SCOPE_GLOBAL ? "meta:facts:g" : "meta:facts:p:" + fromPid;
      for (const wk of [oldRecent, oldFacts]) {
        const raw = tx.get(wk);
        const arr = Array.isArray(raw) ? raw : [];
        tx.set(wk, arr.filter((x) => x !== idKey));
      }
      const oldCount = "meta:count:" + (fromScope === SCOPE_GLOBAL ? "g" : "p:" + fromPid);
      tx.set(oldCount, Math.max(0, asNumber(tx.get(oldCount)) - 1));
      const next = { ...rec, scope, projectID: targetPid, updatedAt: Date.now() };
      tx.set(idKey, next);
      const isFact = next.kind === FACT_KIND;
      const newKey = isFact
        ? scope === SCOPE_GLOBAL ? "meta:facts:g" : "meta:facts:p:" + targetPid
        : scope === SCOPE_GLOBAL ? "meta:recent:g" : "meta:recent:p:" + targetPid;
      const cap = isFact ? opts.factMax : opts.hotWindow;
      const arr = Array.isArray(tx.get(newKey)) ? tx.get(newKey) : [];
      tx.set(newKey, [...new Set([...arr, idKey])].slice(-cap));
      const newCount = "meta:count:" + (scope === SCOPE_GLOBAL ? "g" : "p:" + targetPid);
      tx.set(newCount, asNumber(tx.get(newCount)) + 1);
      return { record: next };
    });
    if (!outcome) return { ok: false, error: "找不到条目" };
    if (outcome.foreign) return { ok: false, error: "记录属于其他项目（" + outcome.owner + "）" };
    if (outcome.unchanged) return { ok: true, id: idKey, record: outcome.record, unchanged: true };
    return { ok: true, id: idKey, record: outcome.record };
  }

  /**
   * 1.4.7：P0 注入前检查。返回是否存在 P0、索引是否完整、是否有同类冲突。
   * 安装器用它做启动自检，失败即提示而不是静默无铁律。
   */
  async function p0Check() {
    const all = await dumpAll();
    const rulesAll = all.filter((r) => isRule(r) && r.disabled !== true);
    const scoped = rulesAll.filter((r) => {
      const s = scopeOf(r);
      if (s === SCOPE_SESSION) return false;
      return s === SCOPE_GLOBAL || r.projectID === pid;
    });
    const indexed = await store.get("meta:rules");
    const index = Array.isArray(indexed) ? indexed.filter((x) => typeof x === "string") : [];
    const ids = scoped.map((r) => r.id);
    const missing = ids.filter((id) => !index.includes(id));
    const stale = index.filter((id) => {
      const rec = all.find((r) => r.id === id);
      return !rec || !isRule(rec) || rec.disabled === true;
    });
    const conflicts = await store.get("meta:rule:conflicts");
    const allConf = Array.isArray(conflicts) ? conflicts : [];
    // 1.4.7（用户裁定）：resolved 行是「已整流」记录，不再算冲突；旧格式行（无 resolved）仍算未决。
    const conflictList = allConf.filter((r) => r && r.resolved !== true).slice(-10);
    const resolvedList = allConf.filter((r) => r && r.resolved === true).slice(-10);
    // P0 预算（tokens，可编辑；CLI/GUI 共用 p0BudgetTokens）。这里按当前配置预算估算（标题+正文整行），
    // 超限即失败，不在渲染阶段静默截断。
    const opts = await readOptions();
    const p0Budget = Number.isFinite(Number(opts.p0BudgetTokens)) && Number(opts.p0BudgetTokens) > 0 ? Number(opts.p0BudgetTokens) : P0_BUDGET_TOKENS;
    let p0Tokens = 0;
    for (const r of scoped) {
      const line = `- [铁律] ${String(r.title || "")}${r.text ? " :: " + String(r.text) : ""}`;
      p0Tokens += estimateTokens(line) + 8;
    }
    const p0Over = p0Tokens > p0Budget;
    const taskRule = scoped.find((r) => String(r.text || "").startsWith("任务与方案："));
    const warnings = [];
    if (taskRule && !String(taskRule.text || "").includes("开工许可闸门")) {
      warnings.push("P0 任务与方案 为用户自定义且不含“开工许可闸门”，未自动覆盖；请按 Skill 锁定清单人工合并（不阻断 p0-check）");
    }
    // 1.6.0-fixed-r2 T103：基线归属/快照/回退守卫（uninitialized 不误报；marked 新基线严格；legacy 旧守卫严格 + baselineDiff warning 不改注入）。
    const baselineGuard = evaluateBaselineGuard({ allRules: all, index, dataDir });
    if (baselineGuard.baselineDiff && (baselineGuard.baselineDiff.counts.missing || baselineGuard.baselineDiff.counts.changed)) {
      warnings.push("baselineDiff: 新基线 8 条与既有库差异（missing=" + baselineGuard.baselineDiff.counts.missing + " changed=" + baselineGuard.baselineDiff.counts.changed + "），未确认前不改注入");
    }
    const baselineOk = baselineGuard.strictActive === false ? true : baselineGuard.ok !== false;
    return {
      ok: ids.length > 0 && missing.length === 0 && !p0Over && baselineOk,
      count: ids.length,
      globalCount: scoped.filter((r) => scopeOf(r) === SCOPE_GLOBAL).length,
      projectCount: scoped.filter((r) => scopeOf(r) === SCOPE_PROJECT).length,
      indexed: index.length,
      missing,
      stale,
      conflicts: conflictList,
      resolvedConflicts: resolvedList,
      p0Tokens,
      p0Budget,
      p0Over,
      warnings,
      ids,
      baselineGuard,
    };
  }

  /**
   * 1.4.7（用户裁定：蒸馏合并处理）：P0 冲突整流。
   * 同域内按「归一化标题相同」或「文本编辑距离 ≥0.85」分组；组内保留最新一条为 P0，
   * 其余降 P3 留痕（去铁律标签、supersededBy 指向赢家），冲突日志记 resolved。
   * 只处理铁律、不跨域（全局/各项目分开）；dryRun 只出计划不动数据。
   */
  async function reconcileRules(options = {}) {
    const dryRun = options.dryRun === true;
    store.refresh(true);
    const all = [];
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      if (!isIronRule(v) || v.disabled === true) continue;
      const s = scopeOf(v);
      if (s === SCOPE_SESSION) continue;
      all.push(v);
    }
    const byDomain = new Map();
    for (const r of all) {
      const d = scopeOf(r) === SCOPE_GLOBAL ? "g" : "p:" + String(r.projectID || "");
      if (!byDomain.has(d)) byDomain.set(d, []);
      byDomain.get(d).push(r);
    }
    const plans = [];
    for (const list of byDomain.values()) {
      const groups = [];
      for (const rec of list) {
        let hit = null;
        for (const g of groups) {
          const head = g[0];
          const tk = ruleNorm(String(rec.title || ""));
          const hk = ruleNorm(String(head.title || ""));
          const sameTitle = tk.length >= 2 && hk.length >= 2 && tk === hk;
          const sim = ruleSimilarity(head.text, rec.text);
          if (sameTitle || sim >= 0.85) {
            hit = g;
            hit.push(rec);
            break;
          }
        }
        if (!hit) groups.push([rec]);
      }
      for (const g of groups) {
        if (g.length < 2) continue;
        const sorted = g.slice().sort((a, b) => {
          const ta = Number(a.updatedAt) || Number(a.ts) || 0;
          const tb = Number(b.updatedAt) || Number(b.ts) || 0;
          return tb - ta || String(b.id).localeCompare(String(a.id));
        });
        const winner = sorted[0];
        const losers = sorted.slice(1);
        const simMax = Math.max(...losers.map((l) => ruleSimilarity(winner.text, l.text)));
        plans.push({
          winner: winner.id,
          demoted: losers.map((l) => l.id),
          similarity: Number((simMax || 0).toFixed(3)),
          domain: scopeOf(winner) === SCOPE_GLOBAL ? "global" : String(winner.projectID || ""),
        });
      }
    }
    if (dryRun || !plans.length) {
      return { ok: true, dryRun, groups: plans.length, demoted: plans.reduce((n, p) => n + p.demoted.length, 0), plans };
    }
    const now = Date.now();
    const demotedAll = [];
    await store.transaction((tx) => {
      const prevConf = Array.isArray(tx.get("meta:rule:conflicts")) ? tx.get("meta:rule:conflicts") : [];
      const rows = [];
      for (const p of plans) {
        const winner = tx.get(p.winner);
        if (!winner) continue;
        const refs = [...new Set([...(Array.isArray(winner.refs) ? winner.refs : []), ...p.demoted])].slice(0, 20);
        const tags = [...new Set([...(Array.isArray(winner.tags) ? winner.tags : []), "p0-merged"])].slice(0, 12);
        tx.set(p.winner, { ...winner, refs, tags, updatedAt: Number(winner.updatedAt) || Number(winner.ts) || now });
        for (const id of p.demoted) {
          const loser = tx.get(id);
          if (!loser) continue;
          const oldTags = (Array.isArray(loser.tags) ? loser.tags : []).filter((t) => IRON_RULE_TAGS.indexOf(String(t).toLowerCase()) < 0);
          const oldRefs = [...new Set([...(Array.isArray(loser.refs) ? loser.refs : []), p.winner])].slice(0, 20);
          tx.set(id, { ...loser, priority: 3, tags: [...new Set([...oldTags, "p0-superseded"])].slice(0, 12), refs: oldRefs, supersededBy: p.winner, updatedAt: now });
          demotedAll.push(id);
        }
        rows.push({ ts: now, resolved: true, winner: p.winner, demoted: p.demoted.slice(), similarity: p.similarity, reason: "reconcile" });
      }
      tx.set("meta:rule:conflicts", [...prevConf, ...rows].slice(-50));
    });
    const post = await dumpAll();
    const ids = post
      .filter((r) => isRule(r) && r.disabled !== true)
      .sort((a, b) => {
        const pa = clampPriority(a.priority, 4);
        const pb = clampPriority(b.priority, 4);
        if (pa !== pb) return pa - pb;
        return (Number(b.ts) || 0) - (Number(a.ts) || 0);
      })
      .map((r) => r.id)
      .slice(0, 200);
    await store.transaction((tx) => tx.set("meta:rules", ids));
    return { ok: true, dryRun: false, groups: plans.length, demoted: demotedAll.length, plans };
  }

  /** 1.4.7：按真实记录重建 meta:rules，修复索引丢失/悬空；重建前先做 P0 冲突蒸馏合并。 */
  async function repairRules(options = {}) {
    const rec = await reconcileRules(options);
    const all = await dumpAll();
    const rules = all
      .filter((r) => isRule(r) && r.disabled !== true)
      .sort((a, b) => {
        const pa = clampPriority(a.priority, 4);
        const pb = clampPriority(b.priority, 4);
        if (pa !== pb) return pa - pb;
        return (Number(b.ts) || 0) - (Number(a.ts) || 0);
      });
    const ids = [...new Set(rules.map((r) => r.id))].slice(0, 200);
    await store.transaction((tx) => {
      tx.set("meta:rules", ids);
    });
    return { ok: true, count: ids.length, ids, reconciled: rec };
  }

  /**
   * 1.4.7：孤儿记忆梳理。项目域记录缺少有效 projectID 或项目元数据时列为孤儿；
   * apply=true 时归入 P5（低于明细），可恢复，不删除。
   */
  async function findOrphans(options = {}) {
    const apply = options.apply === true;
    const metaRaw = await store.get("meta:projects");
    const meta = metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw) ? { ...metaRaw } : {};
    const all = await dumpAll();
    const trueOrphans = [];
    const pathless = new Map();
    const stalePath = new Map();
    const globalMissingOrigin = [];
    const pathRx = /(?:[A-Za-z]:\\|\/)[^\s"'`，。；;、)）\]]{2,}/;
    for (const r of all) {
      if (r.disabled === true) continue;
      if (scopeOf(r) === SCOPE_GLOBAL) {
        if (!r.originPath) globalMissingOrigin.push(r);
        continue;
      }
      if (scopeOf(r) !== SCOPE_PROJECT) continue;
      const owner = String(r.projectID || "");
      if (!/^[0-9a-f]{8,64}$/i.test(owner)) {
        trueOrphans.push({
          id: r.id,
          title: String(r.title || r.text || "").slice(0, 80),
          projectID: owner,
          priority: clampPriority(r.priority, 4),
          reason: owner ? "projectID 非法" : "projectID 为空",
        });
        continue;
      }
      const info = meta[owner];
      if (!info || typeof info !== "object" || !info.path) {
        if (!pathless.has(owner)) {
          pathless.set(owner, { pid: owner, records: 0, projectName: String((info && info.projectName) || r.projectName || "") });
        }
        pathless.get(owner).records++;
        continue;
      }
      if (!existsSync(String(info.path))) {
        if (!stalePath.has(owner)) stalePath.set(owner, { pid: owner, path: String(info.path), records: 0 });
        stalePath.get(owner).records++;
      }
    }
    // 全局记录按内容证据补来源（仅 apply 写入；dry-run 只报告数量）
    const fillable = globalMissingOrigin
      .map((r) => {
        const m = String(r.text || r.title || "").match(pathRx);
        return m ? { id: r.id, originPath: m[0].replace(/[\\/]+$/, "") } : null;
      })
      .filter(Boolean);
    const result = {
      ok: true,
      applied: apply,
      total: trueOrphans.length,
      trueOrphans: trueOrphans.length,
      pathless: pathless.size,
      stalePath: stalePath.size,
      repairedProjects: 0,
      originFilled: 0,
      pathlessItems: [...pathless.values()].slice(0, 50),
      staleItems: [...stalePath.values()].slice(0, 50),
      globalMissingOrigin: globalMissingOrigin.length,
      originCandidates: fillable.length,
      items: trueOrphans.slice(0, 200),
    };
    if (!apply) return result; // dry-run 必须完全只读（评审升级报告）
    await store.transaction((tx) => {
      const rawMeta = tx.get("meta:projects");
      const nextMeta = rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) ? { ...rawMeta } : {};
      let repaired = 0;
      const nowIso = new Date().toISOString();
      // 唯一能自动确定的补登记：当前项目（其目录就是 projectDir）
      if (pathless.has(pid) && projectDir) {
        const prev = nextMeta[pid] && typeof nextMeta[pid] === "object" ? nextMeta[pid] : {};
        nextMeta[pid] = {
          ...prev,
          path: projectDir,
          projectName: prev.projectName || basename(projectDir),
          createdAt: prev.createdAt || nowIso,
          updatedAt: nowIso,
        };
        repaired++;
        result.pathless = Math.max(0, result.pathless - 1);
      }
      if (repaired) tx.set("meta:projects", nextMeta);
      for (const item of trueOrphans) {
        const rec = tx.get(item.id);
        if (!rec || scopeOf(rec) !== SCOPE_PROJECT) continue;
        const tags = [...new Set([...(Array.isArray(rec.tags) ? rec.tags : []), "orphan"])].slice(0, 12);
        tx.set(item.id, {
          ...rec,
          priority: Math.max(5, clampPriority(rec.priority, 4)),
          tags,
          orphanAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      let filled = 0;
      for (const f of fillable) {
        const rec = tx.get(f.id);
        if (!rec || rec.originPath) continue;
        tx.set(f.id, { ...rec, originPath: f.originPath, updatedAt: Date.now() });
        filled++;
      }
      result.originFilled = filled;
    });
    result.repairedProjects = result.pathless !== pathless.size ? 1 : 0;
    return result;
  }

  /**
   * 1.4.7：非旧版升级时的迁移状态。检测其他项目桶与外部记忆源（Hindsight），
   * 只提示不自动搬运；用户确认后由 memory import + ladder --apply 处理。
   */
  async function migrationStatus(options = {}) {
    const metaRaw = await store.get("meta:projects");
    const meta = metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw) ? metaRaw : {};
    const all = await dumpAll();
    const otherProjects = Object.keys(meta).filter((k) => k !== pid);
    const foreign = all.filter((r) => scopeOf(r) === SCOPE_PROJECT && r.projectID && r.projectID !== pid);
    const external = [];
    for (const p of [
      join(homedir(), ".hindsight"),
      join(homedir(), ".config", "hindsight"),
      join(dataDir, "hindsight"),
      join(homedir(), ".agent-memory-hindsight"),
    ]) {
      try {
        if (existsSync(p)) external.push(p);
      } catch {}
    }
    const pending = await store.get("meta:migration:pending");
    const newInstall = options.newInstall === true;
    return {
      ok: true,
      currentProject: pid,
      newInstall,
      otherProjects,
      otherProjectCount: otherProjects.length,
      foreignRecords: foreign.length,
      externalSources: external,
      pending: pending || null,
      needsPrompt: external.length > 0 || (newInstall && (otherProjects.length > 0 || foreign.length > 0)),
      hint:
        "检测到其他项目的记忆或外部记忆源。新装/非旧版升级请先导出旧记忆，再运行 memory import，并执行 memory ladder --apply 按 P4→P3→P2→P1→P0 蒸馏；低价值条目归 P5。",
    };
  }

  async function rules(options = {}) {
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    const ids = await store.get("meta:rules");
    const list = Array.isArray(ids) ? ids : [];
    const out = [];
    for (const id of list) {
      if (out.length >= limit) break;
      const rec = await store.get(id);
      if (!rec || rec.disabled === true) continue;
      if (!isRule(rec)) continue;
      // 只注入全局铁律 + 本项目铁律；会话 P2/P3 与别的项目铁律都不进 system。
      if (scopeOf(rec) === SCOPE_SESSION) continue;
      if (scopeOf(rec) !== SCOPE_GLOBAL && rec.projectID !== pid) continue;
      out.push(rec);
    }
    return out;
  }

  async function stats() {
    await store.ensureLoaded();
    store.refresh(false);
    const opts = await readOptions();
    const rawOpts = (await store.get("meta:opts")) || {};
    const overrides = rawOpts && typeof rawOpts === "object" && rawOpts.set && typeof rawOpts.set === "object" ? rawOpts.set : {};
    const records = await visibleRecords(opts);
    const kinds = {};
    for (const r of records) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    const vecScan = await store.scan({ prefix: VEC_PREFIX, limit: 20000 });
    const vecIndexed = vecScan.entries.filter(
      (en) => en["key"] !== VEC_META && typeof en["key"] === "string",
    ).length;
    const projectCount = asNumber(await store.get(countKeyOf(SCOPE_PROJECT)));
    const metaProjectsRaw = await store.get("meta:projects");
    const metaProjects = metaProjectsRaw && typeof metaProjectsRaw === "object" && !Array.isArray(metaProjectsRaw) ? metaProjectsRaw : {};
    const projectRegistered = !!(metaProjects[pid] && typeof metaProjects[pid] === "object" && metaProjects[pid].path);
    // 未绑定/无根标记且 projectCount=0 时，提示最近的已登记上级项目（不继承、不注入，仅提示）。
    let ancestorProject = null;
    if (projectCount === 0 && identitySource === "cwd") {
      let best = null;
      for (const [aPid, item] of Object.entries(metaProjects)) {
        if (!item || typeof item !== "object") continue;
        const p = String(item.path || "");
        if (!p || isBroadDirectory(p)) continue;
        if (!isAncestorOrSelf(p, given)) continue;
        if (p.replace(/\\/g, "/").toLowerCase() === given.replace(/\\/g, "/").toLowerCase()) continue;
        if (!best || p.length > String(best.path || "").length) best = { pid: aPid, path: p, projectName: String(item.projectName || "") };
      }
      if (best) {
        const n = asNumber(await store.get("meta:count:p:" + best.pid));
        if (n > 0) ancestorProject = { ...best, count: n };
      }
    }
    return {
      projectId: pid,
      projectDir,
      projectCount,
      globalCount: asNumber(await store.get(countKeyOf(SCOPE_GLOBAL))),
      visible: records.length,
      kinds,
      layers: layerCounts(records),
      vecIndexed,
      vecReady: vecReady(),
      vecStatus: vecState.status,
      vecError: vecState.error,
      overrides,
      params: opts,
      projectSource: identitySource,
      projectRegistered,
      projectBound: identitySource === "bound",
      autoCapture: opts.autoCapture,
      ancestorProject,
      files: store.metaPath
        ? { shard: store.dir, meta: store.metaPath, state: store.statePath, wal: store.walDir }
        : { journal: store.base + ".journal", snapshot: store.base + ".snapshot.json" },
      journal: store.compactStatus(),
    };
  }

  async function config(input = {}) {
    const agent = typeof input.agent === "string" ? input.agent.trim().toLowerCase() : "";
    const admissionContext =
      input && typeof input.admissionContext === "object" && input.admissionContext ? input.admissionContext : undefined;
    if (input.clear === true) {
      await store.transaction((tx) => {
        if (!agent) {
          // 1.4.7 整改（评审升级报告）：clear 写「空覆盖」而不是 remove —— 旧库/旧快照补回
          // 时不会让已清除的参数复活；readOptions 把空 set 等价于默认值。
          tx.set("meta:opts", { v: 1, set: {}, ts: Date.now() });
          return;
        }
        const cur = tx.get("meta:opts");
        if (!cur || typeof cur !== "object" || !cur.agents || !cur.agents[agent]) return;
        const next = Object.assign({}, cur);
        next.agents = Object.assign({}, cur.agents);
        delete next.agents[agent];
        tx.set("meta:opts", next);
      });
      writeOptsCache((await store.get("meta:opts")) || {}, true);
      return { cleared: true, agent: agent || null, params: await readOptions(agent, admissionContext) };
    }
    const apply = input.apply && typeof input.apply === "object" ? input.apply : null;
    if (!apply) {
      const raw = (await store.get("meta:opts")) || {};
      const stored = raw && typeof raw === "object" && raw.set ? raw.set : {};
      const agents = raw && typeof raw === "object" && raw.agents && typeof raw.agents === "object" ? raw.agents : {};
      const globalTs = raw && typeof raw === "object" && Number(raw.ts) ? Number(raw.ts) : 0;
      const agentTs =
        agent && agents[agent] && Number(agents[agent].ts) ? Number(agents[agent].ts) : 0;
      const updatedAt = Math.max(globalTs, agentTs);
      const globalCacheTs =
        raw && typeof raw === "object" && Number(raw.cacheTs) ? Number(raw.cacheTs) : 0;
      const agentCacheTs =
        agent && agents[agent] && Number(agents[agent].cacheTs) ? Number(agents[agent].cacheTs) : 0;
      const cacheUpdatedAt = Math.max(globalCacheTs, agentCacheTs);
      return {
        stored,
        agents,
        agent: agent || null,
        updatedAt,
        cacheUpdatedAt,
        params: await readOptions(agent, admissionContext),
        keys: OPTION_KEYS,
      };
    }
    // 锁内事务：读旧覆盖 → 合并 → 一次提交（多进程安全）
    const outcome = await store.transaction((tx) => {
      const cur = tx.get("meta:opts");
      const base = cur && typeof cur === "object" ? Object.assign({}, cur) : { v: 1 };
      let target = base;
      if (agent) {
        base.agents = Object.assign({}, base.agents && typeof base.agents === "object" ? base.agents : {});
        base.agents[agent] = Object.assign(
          {},
          base.agents[agent] && typeof base.agents[agent] === "object" ? base.agents[agent] : {},
        );
        target = base.agents[agent];
      }
      const curSet = target.set && typeof target.set === "object" ? target.set : {};
      const next = Object.assign({}, curSet);
      const applied = [];
      const ignored = [];
      for (const k of Object.keys(apply)) {
        if (OPTION_KEYS.indexOf(k) < 0) {
          ignored.push(k);
          continue;
        }
        next[k] = apply[k];
        applied.push(k);
      }
      if (applied.length) {
        const now = Date.now();
        target.set = next;
        target.ts = now;
        if (applied.some((k) => k === "contextBudget" || k === "contextMaxItems" || k === "suggestRepeats")) {
          target.cacheTs = now;
        }
        tx.set("meta:opts", base);
      }
      return { applied, ignored };
    });
    writeOptsCache((await store.get("meta:opts")) || {}, true);
    return {
      applied: outcome.applied,
      ignored: outcome.ignored,
      agent: agent || null,
      params: await readOptions(agent, admissionContext),
    };
  }

  /** 是否存在某条记忆（导入去重用）。 */
  async function hasId(id) {
    if (typeof id !== "string" || !id) return false;
    return (await store.get(id)) !== undefined;
  }

  /** 读写单条元数据（备份标记等）。 */
  async function getMeta(key) {
    return await store.get(key);
  }

  async function setMeta(key, value) {
    await store.set(key, value);
    return true;
  }

  /** 按域清空项目/全局记忆（默认 dry-run）。 */
  async function purge(options = {}) {
    store.refresh(true);
    const scope = options.scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : SCOPE_PROJECT;
    const dryRun = options.dryRun !== false;
    const opts = await readOptions();
    const targets = [];
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      const isGlobal = v.scope === SCOPE_GLOBAL;
      if (scope === SCOPE_GLOBAL ? isGlobal : !isGlobal && (v.projectID || "") === pid) targets.push(k);
    }
    if (dryRun) return { dryRun: true, scope, removed: targets.length };
    const targetSet = new Set(targets);
    const left = [];
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object" || targetSet.has(k)) continue;
      const isGlobal = v.scope === SCOPE_GLOBAL;
      if (scope === SCOPE_GLOBAL ? isGlobal : !isGlobal && (v.projectID || "") === pid) left.push(v);
    }
    return store.transaction((tx) => {
      for (const id of targets) {
        tx.remove(id);
        tx.remove(VEC_PREFIX + id);
      }
      left.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      const frag = left.filter((r) => r.kind !== FACT_KIND).map((r) => r.id);
      const fact = left.filter((r) => r.kind === FACT_KIND).map((r) => r.id);
      const fragKept = frag.slice(Math.max(0, frag.length - opts.hotWindow));
      const factKept = fact.slice(Math.max(0, fact.length - opts.factMax));
      tx.set(recentKeyOf(scope), fragKept);
      tx.set(factsKeyOf(scope), factKept);
      tx.set(countKeyOf(scope), fragKept.length + factKept.length);
      if (scope === SCOPE_GLOBAL) {
        tx.set("meta:rules", left.filter((r) => isRule(r)).map((r) => r.id).slice(0, 200));
      }
      return { dryRun: false, scope, removed: targets.length, left: left.length };
    });
  }

  /** 清理孤儿向量并重建窗口/计数；可选 WAL 归档/清理。 */
  async function gc({ wal = false, clean = false, dryRun = false } = {}) {
    if (dryRun) {
      const cs = typeof store.compactStatus === "function" ? store.compactStatus() : {};
      return {
        dryRun: true,
        walBytes: cs.journalBytes || 0,
        oldBytes: cs.oldBytes || 0,
        todayBytes: cs.todayBytes || 0,
        files: cs.walDays || 0,
      };
    }
    const opts = await readOptions();
    // 1.5.11 P3#14：WAL 归档前做数据预检；state 读失败/篡改/P0 铁律缺失为 hard fail。
    if (wal) {
      try {
        store.refresh(true);
        store.verifyState();
      } catch (err) {
        throw new Error("gc --wal 预检失败（state 校验/读取）：" + String((err && err.message) || err));
      }
      try {
        const p0 = await p0Check();
        if (p0 && p0.ok === false) throw new Error("P0 铁律缺失/索引异常");
      } catch (err) {
        throw new Error("gc --wal 预检失败（P0）：" + String((err && err.message) || err));
      }
    }
    // 1.4.4 评审修复（P0-2）：自动捕获的 ephemeral 条目到期即清，默认 7 天。
    const now = Date.now();
    store.refresh(true);
    const expired = [];
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      if (v.ephemeral === true && Number(v.expiresAt) > 0 && Number(v.expiresAt) <= now) { expired.push(k); continue; }
      // T304：旧自动摘要/缺 expiresAt 的 tool-log 按 ts + toolLogTtlDays 到期清理（最小审计 TTL 生效）。
      if (toolLogExpired(v, opts, now)) expired.push(k);
    }
    if (expired.length) {
      await store.transaction((tx) => {
        for (const k of expired) {
          tx.remove(k);
          tx.remove(VEC_PREFIX + k);
        }
      });
    }
    const r = await store.repair(opts);
    // 1.4.7（评审 P3-4）：统计真实域数（全局/各项目/会话），替代此前恒为 0 的 r.domains，
    // 让「memory gc」输出的「域 N」可解释、可用于核对是否有异常项目域。
    const doms = new Set();
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      if (v.scope === SCOPE_GLOBAL) doms.add("g");
      else if (v.scope === SCOPE_SESSION) doms.add("s:" + String(v.sessionID || "?"));
      else doms.add("p:" + String(v.projectID || "unknown"));
    }
    const walResult = wal && typeof store.archiveWal === "function" ? await store.archiveWal({ auto: false }) : null;
    const cleanResult = clean && typeof store.cleanRetainedArchives === "function" ? store.cleanRetainedArchives() : null;
    return {
      removedVectors: r.orphanVectorsRemoved || r.orphans || 0,
      records: r.records || 0,
      domains: doms.size,
      expired: expired.length,
      wal: walResult,
      clean: cleanResult,
    };
  }

  /** 补齐缺失向量（快写默认不建向量；由插件后台或本命令补）。 */
  async function backfillVectors(options = {}) {
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 20));
    store.refresh(true);
    const missing = [];
    let total = 0;
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      // 向量键存在性必须走 hasSync：vec 键独立存放在 store.vec（JournalStore 分离存储），
      // store.map.has 永远 false → 全部记录被当成缺向量、每轮全量重嵌、remaining 永不归零
      // （实测 backfill 跑满 3000s 不收敛即此缺陷；stats 读 vec 是正确的，所以看不见）。
      if (store.hasSync(VEC_PREFIX + k)) continue;
      total++;
      if (missing.length < limit) missing.push(k);
    }
    for (const id of missing) {
      const rec = store.map.get(id);
      await enqueueEmbed(id, String(rec.title || "") + "\n" + String(rec.text || ""));
    }
    return { embedded: missing.length, remaining: Math.max(0, total - missing.length), total };
  }

  /** 扫描/清理历史条目中的秘密（默认 dry-run）。 */
  async function redactAll(options = {}) {
    store.refresh(true);
    const opts = await readOptions();
    const dryRun = options.dryRun !== false;
    const ids = [];
    let scanned = 0;
    let changed = 0;
    for (const [k, v] of store.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object" || typeof v.text !== "string") continue;
      scanned++;
      const t = redactText(v.text, opts.redact);
      const ti = redactText(v.title || "", opts.redact);
      if (t.hits.length || ti.hits.length) {
        changed++;
        if (ids.length < 50) ids.push({ id: k, rules: [...new Set(t.hits.concat(ti.hits))].slice(0, 6) });
      }
    }
    if (dryRun || changed === 0) return { dryRun, scanned, changed, ids };
    const updated = [];
    await store.transaction((tx) => {
      for (const [k, v] of store.map) {
        if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object" || typeof v.text !== "string") continue;
        const t = redactText(v.text, opts.redact);
        const ti = redactText(v.title || "", opts.redact);
        if (!t.hits.length && !ti.hits.length) continue;
        tx.set(k, {
          ...v,
          text: clamp(t.text, MAX_TEXT),
          title: clamp(ti.text, MAX_TITLE),
          tags: Array.isArray(v.tags)
            ? v.tags.map((x) => redactText(String(x), opts.redact).text).slice(0, 12)
            : [],
        });
        tx.remove(VEC_PREFIX + k);
        updated.push(k);
      }
    });
    for (const id of updated) {
      const rec = await store.get(id);
      if (rec) await enqueueEmbed(id, rec.title + "\n" + rec.text);
    }
    return { dryRun: false, scanned, changed: updated.length, ids };
  }

  /** 整体替换全部记忆（恢复备份用）：清空条目/向量/窗口/计数后按记录重建。 */
  async function replaceAll(records) {
    const opts = await readOptions();
    return store.transaction((tx) => {
      for (const k of [...store.map.keys()]) {
        if (
          k.startsWith(ENTRY_PREFIX) ||
          k.startsWith(VEC_PREFIX) ||
          k.startsWith("meta:recent") ||
          k.startsWith("meta:facts") ||
          k.startsWith("meta:count") ||
          k === "meta:rules"
        ) {
          tx.remove(k);
        }
      }
      let written = 0;
      let skipped = 0;
      const ruleIds = [];
      for (const rec of records) {
        if (!rec || typeof rec.text !== "string" || !rec.text.trim()) {
          skipped++;
          continue;
        }
        const textRed = redactText(rec.text, opts.redact);
        const safeText = textRed.text;
        if (!safeText.trim()) {
          skipped++;
          continue;
        }
        const scope = rec.scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : SCOPE_PROJECT;
        const id =
          typeof rec.id === "string" && rec.id.startsWith(ENTRY_PREFIX)
            ? rec.id
            : ENTRY_PREFIX + sanitizeKey("restore:" + shortHash(safeText));
        const kind =
          rec.kind === "user" || rec.kind === "tool" || rec.kind === FACT_KIND ? rec.kind : "note";
        const titleRed = redactText(rec.title || firstLine(safeText), opts.redact);
        // 评审 P1-3：恢复必须透传分级字段，否则 P0 铁律恢复后静默降级/消失。
        const record = {
          v: 2,
          id,
          ts: typeof rec.ts === "number" ? rec.ts : Date.now(),
          scope,
          projectID: scope === SCOPE_GLOBAL ? GLOBAL_OWNER : pid,
          kind,
          priority: clampPriority(rec.priority, 4),
          ephemeral: rec.ephemeral === true,
          expiresAt: typeof rec.expiresAt === "number" ? rec.expiresAt : 0,
          title: clamp(titleRed.text, MAX_TITLE),
          text: clamp(safeText, MAX_TEXT),
          tags: Array.isArray(rec.tags)
            ? rec.tags
                .filter((t) => typeof t === "string")
                .slice(0, 12)
                .map((t) => redactText(t, opts.redact).text)
            : [],
          source: typeof rec.source === "string" ? rec.source.slice(0, 32) : "restore",
          projectName: typeof rec.projectName === "string" ? rec.projectName.slice(0, 80) : "",
          runtime:
            rec.runtime && typeof rec.runtime === "object"
              ? { host: String(rec.runtime.host || "restore").slice(0, 32), version: String(rec.runtime.version || VERSION).slice(0, 32) }
              : { host: "restore", version: VERSION },
          agents: Array.isArray(rec.agents)
            ? rec.agents.filter((a) => typeof a === "string").slice(0, 20)
            : [],
          refs: Array.isArray(rec.refs)
            ? rec.refs.filter((x) => typeof x === "string").slice(0, 20)
            : [],
          disabled: rec.disabled === true ? true : undefined,
        };
        tx.set(id, record);
        applyWindow(tx, id, kind === FACT_KIND, scope, opts, record);
        if (isRule(record)) ruleIds.push(id);
        written++;
      }
      if (ruleIds.length) tx.set("meta:rules", ruleIds.slice(0, 200));
      return { written, skipped };
    });
  }

  /** 导出用：取出全部记忆条目（不含窗口/计数/向量键）。 */
  async function dumpAll() {
    store.refresh(true);
    const out = [];
    for (const [k, v] of store.map) {
      if (k.startsWith(ENTRY_PREFIX) && v && typeof v === "object" && typeof v.id === "string") {
        out.push(v);
      }
    }
    return out;
  }

  async function digest(digestOptions = {}) {
    const maxItems = Math.max(1, Math.min(100, digestOptions.maxItems || 20));
    const opts = await readOptions();
    const records = await visibleRecords(opts);
    const now = Date.now();
    const picked = [];
    const facts = records.filter((r) => r.kind === FACT_KIND);
    for (const r of facts.slice(0, Math.ceil(maxItems / 2))) picked.push(r);
    const rest = records
      .filter((r) => r.kind !== FACT_KIND)
      .sort((a, b) => {
        const bonus = (r) => (r.kind === "user" ? 5 : r.kind === "note" ? 3 : 1);
        const ageA = (now - asNumber(a.ts)) / 86400000;
        const ageB = (now - asNumber(b.ts)) / 86400000;
        const sa = bonus(a) / (1 + ageA / Math.max(1, opts.halfLifeDays));
        const sb = bonus(b) / (1 + ageB / Math.max(1, opts.halfLifeDays));
        return sb - sa;
      });
    for (const r of rest) {
      if (picked.length >= maxItems) break;
      picked.push(r);
    }
    const lines = picked.map((r) => {
      const day = new Date(r.ts || now).toISOString().slice(0, 10);
      const tag = r.scope === SCOPE_GLOBAL ? "[全局]" : "[项目]";
      const body = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 160);
      return "- [" + day + "] (" + r.kind + ") " + tag + " " + r.title + "\n  " + body;
    });
    const begin = "<!-- agent-memory-digest:begin -->";
    const end = "<!-- agent-memory-digest:end -->";
    const block = [
      begin,
      "## 本机持久记忆摘要（agent-memory，共 " + records.length + " 条，显示 " + picked.length + " 条）",
      "> 精确检索：terminal 运行 `memory search \"关键词\"`；写入长期事实：`memory add --kind fact --scope global \"内容\"`。",
      "",
      ...(lines.length ? lines : ["（暂无记忆）"]),
      end,
    ].join("\n");
    const target = digestOptions.filePath || join(projectDir, "MEMORY.md");
    let prev = "";
    try {
      if (existsSync(target)) prev = readFileSync(target, "utf8");
    } catch {
      prev = "";
    }
    let next;
    const b = prev.indexOf(begin);
    const e = prev.indexOf(end);
    if (b >= 0 && e > b) {
      next = prev.slice(0, b) + block + prev.slice(e + end.length);
    } else {
      next = (prev ? prev.replace(/\s+$/, "") + "\n\n" : "") + block + "\n";
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, next, "utf8");
    return { path: target, items: picked.length, total: records.length };
  }

  /** 原地更新文本/标题/类型/标签；不改 id、scope、projectID，失败时原记录保留。 */
  async function updateRecord(id, patch = {}) {
    const key = String(id || "");
    if (!key.startsWith(ENTRY_PREFIX)) return { ok: false, error: "id 必须以 mem: 开头" };
    const opts = await readOptions();
    const outcome = await store.transaction((tx) => {
      const rec = tx.get(key);
      if (!rec) return { error: "找不到条目 " + key };
      const recScope = scopeOf(rec);
      if (recScope === SCOPE_PROJECT && rec.projectID !== pid) {
        return { error: "条目属于其他项目（" + rec.projectID + "）", foreign: true };
      }
      const next = Object.assign({}, rec);
      if (patch.text !== undefined) {
        const text = redactText(String(patch.text || ""), opts.redact).text;
        if (!compactLength(text)) return { error: "正文不能为空" };
        next.text = clamp(text, MAX_TEXT);
        if (patch.title === undefined && !next.title) next.title = clamp(firstLine(next.text), MAX_TITLE);
      }
      if (patch.title !== undefined) {
        const title = redactText(String(patch.title || ""), opts.redact).text;
        next.title = clamp(title || firstLine(next.text || ""), MAX_TITLE);
      }
      if (patch.kind !== undefined) {
        next.kind =
          patch.kind === "user" || patch.kind === "tool" || patch.kind === FACT_KIND ? patch.kind : "note";
      }
      if (Array.isArray(patch.tags)) {
        next.tags = patch.tags
          .filter((t) => typeof t === "string")
          .slice(0, 12)
          .map((t) => redactText(t, opts.redact).text);
      }
      if (patch.projectName !== undefined) {
        next.projectName = String(patch.projectName || "").slice(0, 80);
      }
      if (patch.source !== undefined) next.source = String(patch.source || "").slice(0, 32);
      if (patch.baselineId !== undefined) next.baselineId = String(patch.baselineId || "").slice(0, 64);
      if (patch.baselineVersion !== undefined) next.baselineVersion = String(patch.baselineVersion || "").slice(0, 32);
      if (patch.originBaselineId !== undefined) next.originBaselineId = String(patch.originBaselineId || "").slice(0, 64);
      if (patch.runtime !== undefined) {
        next.runtime =
          patch.runtime && typeof patch.runtime === "object"
            ? { host: String(patch.runtime.host || "").slice(0, 32), version: String(patch.runtime.version || "").slice(0, 32) }
            : null;
      }
      if (Array.isArray(patch.agents)) {
        next.agents = [...new Set(patch.agents.filter((a) => typeof a === "string"))].slice(0, 20);
      }
      if (patch.priority !== undefined) {
        next.priority = clampPriority(patch.priority, rec.priority === undefined ? 4 : rec.priority);
      }
      // 联合终稿 v3：人工低价值标记（只加严）——服务端持久化字段，true/false 增删；undefined/其他值不改。
      if (patch.lowValueManual !== undefined) {
        if (patch.lowValueManual === true) next.lowValueManual = true;
        else if (patch.lowValueManual === false) delete next.lowValueManual;
      }
      // 联合终稿 v3：已有 P0 文本/标题编辑或写入 P0 → 新内容过闸（人工标记 ∪ 规则）；手动标记本身不拦。
      if ((patch.text !== undefined || patch.title !== undefined || patch.priority !== undefined) && patch.allowLowValue !== true) {
        const nextPrio = clampPriority(next.priority, rec.priority === undefined ? 4 : rec.priority);
        const curPrio = clampPriority(rec.priority, 4);
        if (nextPrio === 0 || curPrio === 0) {
          const low = lowValueOf(next);
          if (low.lowValue) return { error: "low-value", detail: low.lowValueReason };
        }
      }
      if (patch.ephemeral !== undefined) next.ephemeral = patch.ephemeral === true;
      if (patch.expiresAt !== undefined) {
        const n = Number(patch.expiresAt);
        next.expiresAt = Number.isFinite(n) && n > 0 ? n : 0;
      }
      if (Array.isArray(patch.refs)) {
        next.refs = patch.refs.filter((x) => typeof x === "string").slice(0, 20);
      }
      // 1.5.13：用户显式确认/改级到 P0/P1 时由 GUI 路由写入确认元数据（白名单校验，非法值不落库）。
      const confirmMeta = sanitizeVerificationMeta({
        confirmedBy: patch.confirmedBy,
        confirmedAt: patch.confirmedAt,
      });
      if (confirmMeta.confirmedBy !== undefined) next.confirmedBy = confirmMeta.confirmedBy;
      if (confirmMeta.confirmedAt !== undefined) next.confirmedAt = confirmMeta.confirmedAt;
      next.updatedAt = Date.now();

      const wasFact = rec.kind === FACT_KIND;
      const isFact = next.kind === FACT_KIND;
      if (wasFact !== isFact) {
        const removeKey = wasFact ? factsKeyOf(recScope) : recentKeyOf(recScope);
        const addKey = isFact ? factsKeyOf(recScope) : recentKeyOf(recScope);
        const rm = Array.isArray(tx.get(removeKey)) ? tx.get(removeKey) : [];
        tx.set(removeKey, rm.filter((x) => x !== key));
        const add = Array.isArray(tx.get(addKey)) ? tx.get(addKey) : [];
        const cap = isFact ? opts.factMax : opts.hotWindow;
        tx.set(addKey, [...new Set([...add, key])].slice(-cap));
      }

      const prevRules = Array.isArray(tx.get("meta:rules")) ? tx.get("meta:rules") : [];
      const shouldRule = isRule(next);
      const hasRule = prevRules.includes(key);
      if (shouldRule && !hasRule) tx.set("meta:rules", [key, ...prevRules].slice(0, 200));
      else if (!shouldRule && hasRule) tx.set("meta:rules", prevRules.filter((x) => x !== key));

      tx.set(key, next);
      return { record: next, embedChanged: patch.text !== undefined || patch.title !== undefined };
    });
    if (outcome.error) return { ok: false, ...outcome };
    if (outcome.embedChanged) await enqueueEmbed(key, outcome.record.title + "\n" + outcome.record.text);
    return { ok: true, id: key, record: outcome.record };
  }

  function flush() {
    store.flush();
  }

  return {
    pid,
    projectDir,
    dataDir,
    identitySource,
    add,
    addFast,
    backfillVectors,
    search,
    list,
    forget,
    setDisabled,
    updateRecord,
    setPriority,
    demoteRule,
    promoteRule,
    setAgents,
    markAgent,
    markAgents,
    forgetMany,
    mergeRecords,
    upsertLongTerm,
    applyCorrection,
    recurrenceBlock,
    deleteProject,
    organizeProjects,
    applyProjectNames,
    mergeProjects,
    migrate,
    changeScope,
    moveProject,
    moveRecord,
    stats,
    config,
    digest,
    dumpAll,
    hasId,
    getMeta,
    setMeta,
    replaceAll,
    purge,
    gc,
    redactAll,
    rules,
    p0Check,
    repairRules,
    reconcileRules,
    findOrphans,
    migrationStatus,
    store,
    flush,
    readOptions,
  };
}