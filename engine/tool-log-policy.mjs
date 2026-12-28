// Author: Ansel Chen
// 1.6.0 修复轮 F1：工具流水策略（预算 / A 层 / TTL / 每日配额 / 识别唯一口径）。
// 根因：onToolAfter 对 SUMMARY_ONLY_TOOLS 只用 200 字摘要且成功不写结果，全部 priority=4 无 layer/无 TTL，长期占 M 层且清理后再涨。
export const TOOL_LOG_TAG = "tool-log";
export const TOOL_LAYER = "A";
export const TOOL_INPUT_MAX = 2000;
export const TOOL_RESULT_MAX = 1500;
export const TOOL_RESULT_ERROR_MAX = 800;
export const TOOL_TOTAL_MAX = 4000;
export const TOOL_LOG_DEFAULT_TTL_DAYS = 30;
export const TOOL_LOG_MAX_TTL_DAYS = 90;
export const TOOL_LOG_DEFAULT_DAILY_MAX = 100;
export const TOOL_LOG_MAX_DAILY_MAX = 500;
export const VALID_RECORD_LAYERS = ["A", "R0", "R1", "M", "T", "H", "G"];

export function normalizeRecordLayer(v) {
  const s = String(v == null ? "" : v).trim().toUpperCase();
  return VALID_RECORD_LAYERS.includes(s) ? s : "";
}

function omittedSuffix(n) {
  return `…（超出预算省略 ${n} 字）`;
}

export function clampToolPart(text, max) {
  const s = String(text == null ? "" : text);
  const m = Number(max) > 0 ? Number(max) : 0;
  if (!m || s.length <= m) return s;
  return s.slice(0, m) + omittedSuffix(s.length - m);
}

export function formatToolLogText({ input, result, status = "completed" } = {}) {
  const rawInput = typeof input === "string" ? input : JSON.stringify(input === undefined ? "" : input);
  const inputPart = clampToolPart(rawInput, TOOL_INPUT_MAX);
  const resultPart = clampToolPart(String(result == null ? "" : result), status === "error" ? TOOL_RESULT_ERROR_MAX : TOOL_RESULT_MAX);
  let text = `调用: ${inputPart}\n结果: ${resultPart}`;
  if (text.length > TOOL_TOTAL_MAX) text = clampToolPart(text, TOOL_TOTAL_MAX);
  return text;
}

/** T304：旧版自动工具摘要（无 layer/tool-log 标签，但文本为旧式“调用: …\n结果: …”）：按 tool-log 隔离并按 TTL 过期。 */
export function isLegacyToolSummary(rec) {
  if (!rec || typeof rec !== "object" || rec.kind !== "tool") return false;
  if (rec.plainTool === true) return false; // T304 P1-1：显式普通工具记录落盘标记，永不算旧自动摘要
  if (normalizeRecordLayer(rec.layer)) return false; // T304 P1-1：任一显式层（如 M）都不按旧自动摘要处理
  const tags = Array.isArray(rec.tags) ? rec.tags : [];
  if (tags.some((t) => String(t).toLowerCase() === TOOL_LOG_TAG)) return false;
  const text = String(rec.text || "");
  return /^调用:[\s\S]*\n结果:/.test(text);
}

export function isToolLogRecord(rec) {
  if (!rec || typeof rec !== "object" || rec.kind !== "tool") return false;
  if (normalizeRecordLayer(rec.layer) === TOOL_LAYER) return true;
  const tags = Array.isArray(rec.tags) ? rec.tags : [];
  if (tags.some((t) => String(t).toLowerCase() === TOOL_LOG_TAG)) return true;
  return isLegacyToolSummary(rec);
}

/** T304：审计 TTL 到期时间（显式 expiresAt 优先；旧自动摘要缺 expiresAt 时按 ts + toolLogTtlDays）。 */
export function toolLogExpiresAt(rec, opts) {
  if (!rec || typeof rec !== "object") return 0;
  const e = Number(rec.expiresAt) || 0;
  if (e > 0) return e;
  const ts = Number(rec.ts) || 0;
  return ts > 0 ? ts + toolLogTtlDays(opts) * 86400000 : 0;
}

export function toolLogExpired(rec, opts, now = Date.now()) {
  if (!isToolLogRecord(rec)) return false;
  const exp = toolLogExpiresAt(rec, opts);
  return exp > 0 && exp <= Number(now);
}

/**
 * T304：工具流水新写入默认隔离/标签/TTL。
 * - kind=tool 且未显式声明为旧式普通记录（layer 非 A 或 toolLog:false）→ 归 A 层、补 tool-log 标签、ephemeral=true、expiresAt=ts+TTL；
 * - toolLogEnabled=false（关闭审计）→ blocked=true（不写入新审计记录）；
 * - 其他 kind 原样返回（不改既有语义）。
 */
export function applyToolLogDefaults({ kind, input = {}, tags = [], ts = Date.now(), opts = {} } = {}) {
  const out = {
    layer: normalizeRecordLayer(input.layer),
    tags: Array.isArray(tags) ? tags.slice() : [],
    ephemeral: input.ephemeral === true,
    expiresAt: typeof input.expiresAt === "number" ? input.expiresAt : 0,
    blocked: false,
    code: "",
    plainTool: false,
  };
  if (kind !== "tool") return out;
  const explicitLayer = out.layer;
  const plainLegacy = input.toolLog === false || (explicitLayer && explicitLayer !== TOOL_LAYER && input.toolLog !== true);
  if (plainLegacy) { out.plainTool = true; return out; } // T304 P1-1：显式普通工具记录落盘 plainTool 标记
  if (!toolLogEnabled(opts)) { out.blocked = true; out.code = "tool-log-disabled"; return out; }
  out.layer = TOOL_LAYER;
  if (!out.tags.some((t) => String(t).toLowerCase() === TOOL_LOG_TAG)) out.tags.push(TOOL_LOG_TAG);
  if (out.tags.length > 12) out.tags = out.tags.slice(0, 12);
  out.ephemeral = true; // 审计流水一律 ephemeral（显式 ephemeral:false 不改变工具流水语义；普通工具请用 layer 非 A 或 toolLog:false）
  if (!(out.expiresAt > 0)) out.expiresAt = (Number(ts) || Date.now()) + toolLogTtlDays(opts) * 86400000;
  return out;
}

export function toolLogEnabled(opts) {
  const v = opts && opts.toolLogEnabled;
  if (v === false) return false;
  const s = String(v == null ? "" : v).toLowerCase();
  return !(s === "off" || s === "false" || s === "0");
}

export function toolLogTtlDays(opts) {
  const n = Number(opts && opts.toolLogTtlDays);
  if (!Number.isFinite(n)) return TOOL_LOG_DEFAULT_TTL_DAYS;
  return Math.max(1, Math.min(TOOL_LOG_MAX_TTL_DAYS, Math.round(n)));
}

export function toolLogDailyLimit(opts) {
  const n = Number(opts && opts.toolLogDailyMax);
  if (!Number.isFinite(n) || n <= 0) return TOOL_LOG_DEFAULT_DAILY_MAX;
  return Math.max(1, Math.min(TOOL_LOG_MAX_DAILY_MAX, Math.round(n)));
}

export function toolLogDayStart(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 统计某项目当天已写入的 tool-log 条数（每日配额）。 */
export function countToolLogToday(records, { pid, now = Date.now() } = {}) {
  const since = toolLogDayStart(now);
  let n = 0;
  const list = records && typeof records[Symbol.iterator] === "function" ? records : [];
  for (const rec of list) {
    if (!isToolLogRecord(rec)) continue;
    if (rec.scope !== "project" || String(rec.projectID || "") !== String(pid || "")) continue;
    if (Number(rec.ts) < since) continue;
    n++;
  }
  return n;
}
