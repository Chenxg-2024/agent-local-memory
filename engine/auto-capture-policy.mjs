// 1.5.12 P0 第二批：自动捕获配额与“今日已捕获”统计（纯函数 + store 遍历）。
import { isExplicitHandoffRecord } from "./memory-consumption-policy.mjs";

export const AUTO_CAPTURE_DEFAULT_DAILY_MAX = 30;
export const AUTO_CAPTURE_DAY_MS = 86400000;
export const AUTO_CAPTURE_DEFAULT_TTL_DAYS = 7;
export const AUTO_CAPTURE_MAX_TTL_DAYS = 30;

// 1.5.13 跨 agent 对话结论（与提问自动捕获分账；独立每日配额/裁剪）。
export const AUTO_CONCLUSION_TAG = "auto-conclusion";
export const AUTO_CONCLUSION_DEFAULT_DAILY_MAX = 20;
export const AUTO_CONCLUSION_DEFAULT_MAX_CHARS = 1200;
export const AUTO_CONCLUSION_MIN_MAX_CHARS = 200;
export const AUTO_CONCLUSION_MAX_MAX_CHARS = 4000;

/** 自动捕获临时笔记有效期（天）：默认 7，合法范围 1–30；非法值回默认，越界夹到 1/30。 */
export function autoCaptureTtlDays(opts) {
  const n = Number(opts && opts.autoCaptureTtlDays);
  if (!Number.isFinite(n)) return AUTO_CAPTURE_DEFAULT_TTL_DAYS;
  return Math.max(1, Math.min(AUTO_CAPTURE_MAX_TTL_DAYS, Math.round(n)));
}

export function autoCaptureExpiryAt(opts, now = Date.now()) {
  return now + autoCaptureTtlDays(opts) * AUTO_CAPTURE_DAY_MS;
}

export function autoCaptureDayStart(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function autoCaptureDailyLimit(opts) {
  const n = Number(opts && opts.autoCaptureDailyMax);
  if (!Number.isFinite(n) || n <= 0) return AUTO_CAPTURE_DEFAULT_DAILY_MAX;
  return Math.max(1, Math.min(500, Math.round(n)));
}

export function isAutoCaptureRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  const tags = Array.isArray(rec.tags) ? rec.tags : [];
  return tags.some((t) => String(t).toLowerCase() === "auto-capture");
}

/** 1.5.13：自动结论识别（tags 含 auto-conclusion；captureKind 兼容旧记录；显式交接优先排除）。 */
export function isAutoConclusionRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (isExplicitHandoffRecord(rec)) return false;
  const tags = Array.isArray(rec.tags) ? rec.tags : [];
  if (tags.some((t) => String(t).toLowerCase() === AUTO_CONCLUSION_TAG)) return true;
  return String(rec.captureKind || "").toLowerCase() === AUTO_CONCLUSION_TAG;
}

/** 1.5.13：提问自动捕获识别（tags 含 auto-capture 且不含 auto-conclusion，与结论/显式交接分账）。 */
export function isAutoCapturePromptRecord(rec) {
  return isAutoCaptureRecord(rec) && !isAutoConclusionRecord(rec) && !isExplicitHandoffRecord(rec);
}

/** 1.5.13：跨 agent 对话结论总开关（默认 off；仅显式 "on" 开启）。 */
export function autoConclusionEnabled(opts) {
  return String(opts && opts.autoConclusion) === "on";
}

/** 1.5.13：结论每日配额（默认 20，范围 1–500）。 */
export function autoConclusionDailyLimit(opts) {
  const n = Number(opts && opts.autoConclusionDailyMax);
  if (!Number.isFinite(n) || n <= 0) return AUTO_CONCLUSION_DEFAULT_DAILY_MAX;
  return Math.max(1, Math.min(500, Math.round(n)));
}

/** 1.5.13：结论裁剪字符上限（默认 1200，范围 200–4000）。 */
export function autoConclusionMaxChars(opts) {
  const n = Number(opts && opts.autoConclusionMaxChars);
  if (!Number.isFinite(n) || n <= 0) return AUTO_CONCLUSION_DEFAULT_MAX_CHARS;
  return Math.max(AUTO_CONCLUSION_MIN_MAX_CHARS, Math.min(AUTO_CONCLUSION_MAX_MAX_CHARS, Math.round(n)));
}

/** 统计某项目当天已写入的自动捕获条数（提问口径；排除 auto-conclusion 结论）。 */
export function countAutoCaptureToday(records, { pid, now = Date.now() } = {}) {
  const since = autoCaptureDayStart(now);
  let n = 0;
  const list = records && typeof records[Symbol.iterator] === "function" ? records : [];
  for (const rec of list) {
    if (!isAutoCapturePromptRecord(rec)) continue;
    if (rec.scope !== "project" || String(rec.projectID || "") !== String(pid || "")) continue;
    if (Number(rec.ts) < since) continue;
    n++;
  }
  return n;
}

/** 统计某项目当天已写入的自动结论条数（auto-conclusion 口径；与提问配额分账）。 */
export function countAutoConclusionToday(records, { pid, now = Date.now() } = {}) {
  const since = autoCaptureDayStart(now);
  let n = 0;
  const list = records && typeof records[Symbol.iterator] === "function" ? records : [];
  for (const rec of list) {
    if (!isAutoConclusionRecord(rec)) continue;
    if (rec.scope !== "project" || String(rec.projectID || "") !== String(pid || "")) continue;
    if (rec.disabled === true) continue;
    const writtenAt = Number(rec.origin && rec.origin.capturedAt) || Number(rec.updatedAt) || Number(rec.ts) || 0;
    if (writtenAt < since) continue;
    n++;
  }
  return n;
}

/** 从 JournalStore 的 map 统计当天自动捕获条数（不刷新、不写入）。 */
export function countAutoCaptureTodayInStore(store, { pid, now = Date.now() } = {}) {
  if (!store || !store.map || typeof store.map.values !== "function") return 0;
  return countAutoCaptureToday(store.map.values(), { pid, now });
}

/** 从 JournalStore 的 map 统计当天自动结论条数（不刷新、不写入）。 */
export function countAutoConclusionTodayInStore(store, { pid, now = Date.now() } = {}) {
  if (!store || !store.map || typeof store.map.values !== "function") return 0;
  return countAutoConclusionToday(store.map.values(), { pid, now });
}

// 1.6.0 修复轮 F2：宿主注入/goal 续跑提示判定（共享唯一口径；插件 local-memory.ts、清理脚本与测试共用）。
// 根因：原实现只在 local-memory.ts 用固定开头正则，漏掉 "Continue working toward the active goal." 与中段 <untrusted_objective>。
const HOST_INJECTED_PATTERNS = [
  /^Continue working toward the active goal/i,
  /<untrusted_objective>/i,
  /^A goal is now active/i,
  /^<system-update>/i,
  /^<skill_content\b/i,
  /^<conversation-checkpoint>/i,
  /^<background-result/i,
  /^The objective below is/i,
  /^Take the next concrete step/i,
  /^If you are blocked and need something only the user can provide/i,
  /The user resumed the goal/i,
  /^\[Synthetic context\]/i,
  /^<memory source=/i,
  /^\[agent-memory-context\]/i,
  /shell id="sh_/i,
  /state="completed" command=/i,
];

// T401：goal-host 共享识别特征（与 goal-parser 共用；宿主包装的 /goal 块可解析但不得自动捕获入普通记忆；用户直接 /goal 不在此列）。
export const GOAL_HOST_WRAPPER_TAGS = Object.freeze({
  opencode: "opencode_goal",
  codex: "codex_goal",
  workbuddy: "workbuddy_goal",
  pi: "pi_goal",
  loomy: "loomy_goal",
  hermes: "hermes_goal",
});
// 不锚定：宿主包装块位于正文中段（前有引导语）也必须被自动捕获过滤；用户直接 /goal 不在匹配内。
export const GOAL_HOST_BLOCK_RE = /\[goal-host\b|\[\/goal-host\]|<\s*\/?\s*(?:active_goal|opencode_goal|codex_goal|workbuddy_goal|pi_goal|loomy_goal|hermes_goal)\b/i;
export function isGoalCommandText(text) {
  return /^\s*\/goal(?:\s|$)/.test(String(text == null ? "" : text));
}
export function isGoalHostBlockText(text) {
  const t = String(text == null ? "" : text).trim();
  return !!t && GOAL_HOST_BLOCK_RE.test(t);
}

export function hostInjectedReason(text) {
  const t = String(text || "").trim();
  if (!t) return "";
  for (const re of HOST_INJECTED_PATTERNS) if (re.test(t)) return String(re);
  if (isGoalHostBlockText(t)) return "goal-host-wrapper";
  return "";
}

export function isHostInjectedText(text) {
  return hostInjectedReason(text) !== "";
}
