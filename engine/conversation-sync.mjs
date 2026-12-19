// 1.5.13 跨 agent 对话结论共享（方案 B 全自动）：同步引擎 + 5 个只读宿主 reader。
// 口径来源：docs/1.5.13-跨agent对话结论共享方案.md v1.4 §3/§4.1/§4.2/§7.1。
//
// 约束：
// - 只读宿主会话库（node:sqlite readOnly / JSONL 头部与尾部窗口），绝不写宿主文件；只写共享库项目域 P4 临时笔记、
//   dataDir/logs/conversation-sync-state.json、dataDir/logs/conversation-sync-handoffs.jsonl 与锁文件。
// - 测试隔离硬条件：未显式传 roots（且配置 conversationRoots 为 {}）时，若进程环境变量 AGENT_MEMORY_TEST=1 或 cwd 位于 tests 目录下，
//   reader 直接返回空、绝不访问真实宿主白名单路径（见 testIsolationActive / resolveRootsForSync）。
// - 字段名以 `READER_FIELD_ASSUMPTIONS` 声明（多候选键健壮探测）；真实宿主字段仍需 tools/probe-conversation-formats.mjs
//   只读探针确认后由主代理校准 fixture。
// 注：node:sqlite 采用静态导入（Node >=22.5 为项目 engines 要求）；若未来需兼容不含 sqlite 的运行时，由主代理改回容错加载。
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { env as nodeEnv } from "node:process";
import { DatabaseSync as SqliteDatabaseSync } from "node:sqlite";
import { openMemory } from "./memory-engine.mjs";
import { checkAutoCapture } from "./memory-gate.mjs";
import {
  AUTO_CAPTURE_DAY_MS,
  autoCaptureDayStart,
  autoCaptureTtlDays,
} from "./auto-capture-policy.mjs";
import { isExplicitHandoffRecord } from "./memory-consumption-policy.mjs";
import { resolveProjectIdentity } from "./project-identity.mjs";
import { resolveDataDir } from "./paths.mjs";

export const CONVERSATION_SYNC_SCHEMA = 1;
export const HOST_IDS = Object.freeze(["opencode", "loomy", "codex", "workbuddy", "pi"]);
export const AUTO_CONCLUSION_TAG = "auto-conclusion";
export const AUTO_CAPTURE_TAG = "auto-capture";
export const HANDOFF_MARKER_START = "<<auto-conclusion-handoff>>";
export const HANDOFF_MARKER_END = "<<end-auto-conclusion-handoff>>";
export const SYNC_STATE_REL = "logs/conversation-sync-state.json";
export const SYNC_LOCK_REL = "locks/conversation-sync.lock";
export const HANDOFF_JOURNAL_REL = "logs/conversation-sync-handoffs.jsonl";

export const AUTO_CONCLUSION_DEFAULTS = Object.freeze({
  autoConclusion: "off",
  autoConclusionDailyMax: 20,
  autoConclusionMaxChars: 1200,
  autoConclusionFirstTurn: "on",
  autoConclusionFirstTurnMax: 1,
  conversationSyncStaleSec: 30,
  conversationSyncBudgetMs: 800,
  handoffMaxChars: 400,
  minWriteChars: 20,
});

/** 每会话/每项目读取窗口上限（两段式窗口，见方案 §4.1-3）。 */
export const READER_LIMITS = Object.freeze({
  maxSessionsPerProject: 20,
  maxMessageRowsPerSession: 50,
  maxTurnsPerSession: 10,
  dbRowsPerSession: 200,
  jsonlColdBytes: 2 * 1024 * 1024,
  jsonlIncrementBytes: 4 * 1024 * 1024,
  jsonlLookbackBytes: 256 * 1024,
  jsonlMetaHeadBytes: 64 * 1024,
});

// 阈值：写入指纹去重 0.80/0.90；viaHandoff 复述 0.50/0.70；部分相似 0.20/0.15（方案 §3.1/§4.1-4）。
export const SIM_THRESHOLDS = Object.freeze({
  echoJaccard: 0.8,
  echoContainment: 0.9,
  repeatJaccard: 0.5,
  repeatContainment: 0.7,
  partialJaccard: 0.2,
  partialContainment: 0.15,
});

/**
 * 字段假设（实现前未跑真实探针；按多候选键健壮解析，探针输出后由主代理校准）：
 * - OpenCode：sqlite 会话表优先 session_v2 / session（列 id、directory、time_updated|time_created）；
 *   消息表优先 session_message（type/role='assistant'，data JSON 文本键 text/content/parts），
 *   兼容旧 message 表；文本也可落在 session_part（message_id + type='text' + data JSON text）。
 * - Loomy：OpenCode 1.x 同构（另一路径白名单）；复用 OpenCode reader。
 * - Codex：~/.codex/sessions 下递归 .jsonl；session_meta.payload.cwd / payload.id；
 *   response_item.payload.{type='message', role, content[].{type:'output_text'|'input_text', text}}，
 *   event_msg.payload.{type:'agent_message', message} 视为 assistant 可见文本；忽略 reasoning/function_call。
 * - WorkBuddy：~/.workbuddy/projects 下递归 .jsonl；元数据行 cwd/sessionId（首行或每行顶层字段），
 *   消息行 role/message.role + content/text（数组时仅取 text 类 part）。
 * - Pi：~/.pi/agent/sessions 下递归 .jsonl；首行 {type:'session', id, cwd}；消息行 {type:'message', message:{role, content:[...]}}，
 *   只取 content 中 type='text' 的 part（忽略 thinking/toolCall/toolResult）。
 */
export const READER_FIELD_ASSUMPTIONS = Object.freeze({
  opencode: Object.freeze({
    kind: "sqlite-readonly",
    sessionTables: ["session_v2", "session", "sessions"],
    sessionCwd: ["directory", "cwd", "project_dir", "workdir", "project_path", "path"],
    sessionId: ["id", "session_id"],
    sessionTime: ["time_updated", "updated_at", "time_created", "created_at"],
    messageTables: ["session_message", "message", "messages"],
    messageRole: ["type", "role"],
    messageData: ["data", "content", "body", "json"],
    messageText: ["content[].text", "parts[].text", "text", "message.content", "result"],
    partTables: ["session_part", "part", "parts", "message_part"],
    partLink: ["message_id", "messageID", "messageId", "message"],
    partTextTypes: ["text", "output_text", "assistant_text", "markdown", "plain"],
  }),
  loomy: Object.freeze({
    kind: "sqlite-readonly",
    note: "复用 OpenCode reader；白名单路径 C:\\Users\\Public\\Loomy\\*\\{share,.local/share}\\opencode\\opencode.db（归属待探针确认）",
  }),
  codex: Object.freeze({
    kind: "jsonl",
    root: "~/.codex/sessions",
    metaCwd: ["payload.cwd", "cwd", "meta.cwd"],
    metaSessionId: ["payload.id", "session_id", "sessionId"],
    assistantPaths: ["response_item.payload.role=assistant content[].text", "event_msg.payload.type=agent_message message"],
    userPaths: ["response_item.payload.role=user content[].text", "event_msg.payload.type=user_message message"],
    ignore: ["reasoning", "function_call", "function_call_output", "token_usage_record", "turn_context"],
  }),
  workbuddy: Object.freeze({
    kind: "jsonl",
    root: "~/.workbuddy/projects",
    metaCwd: ["cwd", "projectPath", "projectDir", "workspace", "meta.cwd", "session.cwd", "payload.cwd"],
    metaSessionId: ["sessionId", "session_id", "sessionKey", "conversationId"],
    role: ["role", "message.role", "payload.role", "type∈{user,assistant,human,ai}"],
    text: ["message.content", "message.text", "content", "text", "parts", "payload.content", "payload.text"],
    ignore: ["providerData.rawUsage", "tool_use", "tool_result", "thinking"],
  }),
  pi: Object.freeze({
    kind: "jsonl",
    root: "~/.pi/agent/sessions",
    metaCwd: ["cwd", "payload.cwd", "header.cwd"],
    metaSessionId: ["id", "sessionId", "session_id"],
    messagePaths: ["type=message message.content[].text", "message.role∈{user,assistant}"],
    ignore: ["model_change", "thinking_level_change", "compaction", "thinking", "toolCall", "toolResult"],
  }),
});

const MAX_SEEN_ENTRIES = 4000;
const LOCK_STALE_MS = 30000;
const DAY_MS = AUTO_CAPTURE_DAY_MS;
const MIN_WRITE_CHARS = AUTO_CONCLUSION_DEFAULTS.minWriteChars;
const HANDOFF_MAX_CHARS = AUTO_CONCLUSION_DEFAULTS.handoffMaxChars;

// ───────────────────────────── 基础工具 ─────────────────────────────

function sha256Hex(input) {
  return createHash("sha256").update(String(input == null ? "" : input)).digest("hex");
}

/** origin.sessionKey：会话标识的哈希引用（不存原始会话路径/ID 原文）。 */
export function originSessionRef(host, sessionKey) {
  return sha256Hex(String(host || "").toLowerCase() + "|" + String(sessionKey || "")).slice(0, 24);
}
export const sessionKeyRef = originSessionRef;

function clampInt(value, def, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parseOnOff(value, def = "off") {
  if (value === true) return "on";
  if (value === false) return "off";
  const s = String(value == null ? "" : value).trim().toLowerCase();
  if (s === "on" || s === "true" || s === "1") return "on";
  if (s === "off" || s === "false" || s === "0") return "off";
  return def;
}

function compactLen(text) {
  return String(text == null ? "" : text).replace(/\s+/g, "").length;
}

function shortErr(err) {
  const s = String((err && err.message) || err || "error");
  return s.replace(/\s+/g, " ").slice(0, 120);
}

/** 时间戳归一到毫秒（支持 ms/s 数字与 ISO 字符串）；无效返回 0。 */
function toMs(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return 0;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) return toMs(Number(s));
    const t = Date.parse(s);
    return Number.isFinite(t) && t > 0 ? t : 0;
  }
  if (typeof value === "object") {
    const inner = value.getTime ? value.getTime() : value.ms || (value.seconds ? value.seconds * 1000 : 0);
    return toMs(inner);
  }
  return 0;
}

/** 裁剪至 maxChars：头 70% + `…` + 尾 30%（总长 ≤ maxChars）。 */
function clipHeadTail(text, maxChars) {
  const s = String(text == null ? "" : text);
  const max = Math.max(1, Math.round(Number(maxChars) || AUTO_CONCLUSION_DEFAULTS.autoConclusionMaxChars));
  if (s.length <= max) return s;
  if (max === 1) return "…";
  const head = Math.max(1, Math.floor(max * 0.7));
  const tail = Math.max(1, max - head - 1);
  const headText = s.slice(0, Math.min(head, s.length));
  const tailText = s.slice(Math.max(0, s.length - tail));
  return (headText + "…" + tailText).slice(0, max);
}

/** 结论标题：首行截断 ≤60 字符。 */
function firstLine60(text) {
  const line = String(text == null ? "" : text)
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find((l) => l.length > 0) || "(无标题)";
  if (line.length <= 60) return line;
  return line.slice(0, 59) + "…";
}

function normalizeNewlines(text) {
  return String(text == null ? "" : text).replace(/\r\n?/g, "\n");
}

// ───────────────────────────── marker 处理 ─────────────────────────────

/** 剥离 handoff 注入标记段（用户消息/结论文本写入前均调用）。 */
export function stripHandoffMarkers(text) {
  let s = normalizeNewlines(text);
  s = s.replace(/<<auto-conclusion-handoff>>[\s\S]*?<<end-auto-conclusion-handoff>>/g, " ");
  const start = s.indexOf(HANDOFF_MARKER_START);
  if (start >= 0) s = s.slice(0, start);
  const end = s.indexOf(HANDOFF_MARKER_END);
  if (end >= 0) s = s.slice(end + HANDOFF_MARKER_END.length);
  return s.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function markerInnerToSnapshot(inner) {
  const lines = normalizeNewlines(inner).split("\n").map((l) => l.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    if (line.startsWith("[项目对话结论") || line.startsWith("[项目结论")) continue;
    let l = line.replace(/^[-*•]\s*/, "");
    l = l.replace(/^（[^）]{0,40}）\s*/, "").replace(/^\([^)]{0,40}\)\s*/, "");
    if (l && !l.startsWith("<<") && !l.startsWith("[项目对话结论")) out.push(l);
  }
  return out.join("\n").trim();
}

/** 解析 user 消息中的 handoff marker：返回剥离后的正文、是否含 marker、以及注入快照文本。 */
export function parseHandoffMarkers(text) {
  const raw = normalizeNewlines(text);
  const snapshots = [];
  let hasMarker = false;
  const re = /<<auto-conclusion-handoff>>[\s\S]*?<<end-auto-conclusion-handoff>>/g;
  const blocks = raw.match(re) || [];
  for (const whole of blocks) {
    hasMarker = true;
    const inner = whole.slice(HANDOFF_MARKER_START.length, whole.length - HANDOFF_MARKER_END.length);
    const snap = markerInnerToSnapshot(inner);
    if (snap) snapshots.push(snap);
  }
  if (!hasMarker && (raw.includes(HANDOFF_MARKER_START) || raw.includes(HANDOFF_MARKER_END))) hasMarker = true;
  return { clean: stripHandoffMarkers(raw), hasMarker, snapshots };
}

// ───────────────────────────── 文本指纹/相似度 ─────────────────────────────

/** 指纹归一化：NFKC、小写、去掉空白/标点/符号。 */
export function normForFingerprint(text) {
  return String(text == null ? "" : text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function shingleSet(chars, n = 5) {
  if (!chars.length) return new Set();
  if (chars.length <= n) return new Set([chars.join("")]);
  const set = new Set();
  for (let i = 0; i + n <= chars.length; i++) set.add(chars.slice(i, i + n).join(""));
  return set;
}

function fingerprintOf(text) {
  const chars = Array.from(normForFingerprint(text));
  return { chars, set: shingleSet(chars, 5) };
}

function intersectCount(a, b) {
  if (!a.size || !b.size) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const x of small) if (big.has(x)) n++;
  return n;
}

/**
 * 文本相似度。A 为参照（已注入快照/已有结论），B 为待比较文本（回答/候选）：
 * - jaccard：5-gram Jaccard；
 * - containment：A 的 shingle 出现在 B 中的比例（快照→回答方向，方案 §4.1-4）；
 * - overlapCoeff：max(containment, containmentReverse)（对称包含度，写入指纹去重用）。
 */
export function textSimilarity(aText, bText) {
  const A = fingerprintOf(aText);
  const B = fingerprintOf(bText);
  if (!A.set.size || !B.set.size) {
    return { jaccard: 0, containment: 0, containmentReverse: 0, overlapCoeff: 0 };
  }
  const inter = intersectCount(A.set, B.set);
  const union = A.set.size + B.set.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / A.set.size;
  const containmentReverse = inter / B.set.size;
  return { jaccard, containment, containmentReverse, overlapCoeff: Math.max(containment, containmentReverse) };
}

function isEchoMatch(sim) {
  if (!sim) return false;
  if (sim.jaccard >= SIM_THRESHOLDS.echoJaccard) return true;
  return sim.overlapCoeff >= SIM_THRESHOLDS.echoContainment;
}

/** 在已有结论文本列表中查找与 candidate 指纹重复的项（最多比较 maxCompare 条）；返回下标或 -1。 */
export function findEchoDuplicate(candidateText, existingTexts, maxCompare = 50) {
  const list = Array.isArray(existingTexts) ? existingTexts.slice(0, maxCompare) : [];
  const B = fingerprintOf(candidateText);
  if (!B.set.size) return -1;
  for (let i = 0; i < list.length; i++) {
    const A = fingerprintOf(list[i]);
    if (!A.set.size) continue;
    const inter = intersectCount(A.set, B.set);
    const union = A.set.size + B.set.size - inter;
    const jaccard = union > 0 ? inter / union : 0;
    const overlap = Math.max(inter / A.set.size, inter / B.set.size);
    if (jaccard >= SIM_THRESHOLDS.echoJaccard || overlap >= SIM_THRESHOLDS.echoContainment) return i;
  }
  return -1;
}

const TRIVIAL_RE = /^(?:好的?|好滴|嗯+|哦+|收到(?:了|啦)?|明白(?:了)?|了解(?:了)?|知道(?:了)?|谢谢(?:你)?|感谢(?:你)?|辛苦(?:了)?|ok(?:ay)?|yes|no|thanks?|done|已(?:经)?(?:完成|处理|提交|修改|更新))[\s.!！。，,、~～…]*$/i;

/** 纯确认/噪声文本（TRIVIAL 类似）：整段仅由确认/致谢词或单字符重复组成。 */
function isTrivialText(text) {
  const s = String(text == null ? "" : text).trim();
  if (!s) return true;
  if (TRIVIAL_RE.test(s)) return true;
  if (/^(?:ok|好|嗯|哦|哈)+\s*$/i.test(s)) return true;
  const norm = normForFingerprint(s);
  if (norm && Array.from(new Set(Array.from(norm))).length <= 2) return true;
  return false;
}

// ───────────────────────────── 配置 ─────────────────────────────

/** 归一同步/挑选配置（纯函数；缺省回落方案 §3.2 默认值）。 */
export function normalizeSyncConfig(values = {}) {
  const v = values && typeof values === "object" ? values : {};
  return {
    autoConclusion: parseOnOff(v.autoConclusion, AUTO_CONCLUSION_DEFAULTS.autoConclusion),
    autoConclusionDailyMax: clampInt(v.autoConclusionDailyMax, AUTO_CONCLUSION_DEFAULTS.autoConclusionDailyMax, 1, 500),
    autoConclusionMaxChars: clampInt(v.autoConclusionMaxChars, AUTO_CONCLUSION_DEFAULTS.autoConclusionMaxChars, 200, 4000),
    autoConclusionFirstTurn: parseOnOff(v.autoConclusionFirstTurn, AUTO_CONCLUSION_DEFAULTS.autoConclusionFirstTurn),
    autoConclusionFirstTurnMax: clampInt(v.autoConclusionFirstTurnMax, AUTO_CONCLUSION_DEFAULTS.autoConclusionFirstTurnMax, 0, 3),
    conversationSyncStaleSec: clampInt(v.conversationSyncStaleSec, AUTO_CONCLUSION_DEFAULTS.conversationSyncStaleSec, 5, 300),
    conversationSyncBudgetMs: clampInt(v.conversationSyncBudgetMs, AUTO_CONCLUSION_DEFAULTS.conversationSyncBudgetMs, 200, 3000),
    ttlDays: autoCaptureTtlDays({ autoCaptureTtlDays: v.autoCaptureTtlDays }),
    conversationRoots: v.conversationRoots,
  };
}

function rawOptsSetFor(raw, agent) {
  const base = raw && typeof raw.set === "object" && raw.set ? raw.set : {};
  const a = raw && raw.agents && typeof raw.agents === "object" ? raw.agents : null;
  const key = String(agent || "").trim().toLowerCase();
  const ov = key && a && a[key] && typeof a[key].set === "object" && a[key].set ? a[key].set : {};
  return { ...base, ...ov };
}

/**
 * 读取同步配置：直接读 store 的 meta:opts（raw set + agent 覆盖）+ opts 缓存文件兜底；
 * 不依赖 readOptions 写缓存，engine 后续支持新键后 raw/标准化都可读。
 */
async function readSyncConfig(mem, dataDir, agent, overrides) {
  let raw = null;
  try {
    raw = await mem.store.get("meta:opts");
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object") {
    try {
      raw = JSON.parse(readFileSync(join(dataDir, "opts.json"), "utf8"));
    } catch {
      raw = null;
    }
  }
  const rawSet = rawOptsSetFor(raw, agent);
  // 宿主插件可用 ctx.options 内存覆盖（如 OpenCode 插件 options / 测试 fixture）；显式覆盖优先于 store 配置。
  const ovr = overrides && typeof overrides === "object" && !Array.isArray(overrides) ? overrides : null;
  const pick = (key) => (ovr && ovr[key] !== undefined ? ovr[key] : rawSet[key] !== undefined ? rawSet[key] : undefined);
  return normalizeSyncConfig({
    autoConclusion: pick("autoConclusion"),
    autoConclusionDailyMax: pick("autoConclusionDailyMax"),
    autoConclusionMaxChars: pick("autoConclusionMaxChars"),
    autoConclusionFirstTurn: pick("autoConclusionFirstTurn"),
    autoConclusionFirstTurnMax: pick("autoConclusionFirstTurnMax"),
    conversationSyncStaleSec: pick("conversationSyncStaleSec"),
    conversationSyncBudgetMs: pick("conversationSyncBudgetMs"),
    autoCaptureTtlDays: pick("autoCaptureTtlDays"),
    conversationRoots: pick("conversationRoots"),
  });
}

// ───────────────────────────── 状态/锁/日志 ─────────────────────────────

function stateFilePath(dataDir) {
  return join(dataDir, "logs", "conversation-sync-state.json");
}
function lockFilePath(dataDir) {
  return join(dataDir, "locks", "conversation-sync.lock");
}
function journalFilePath(dataDir) {
  return join(dataDir, "logs", "conversation-sync-handoffs.jsonl");
}

function emptyState(now = Date.now()) {
  return { schema: CONVERSATION_SYNC_SCHEMA, updatedAt: now, sessions: {}, handoffs: {}, seen: {} };
}

function sanitizeStateObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.schema !== CONVERSATION_SYNC_SCHEMA) return null;
  if (value.sessions !== undefined && (typeof value.sessions !== "object" || value.sessions === null || Array.isArray(value.sessions))) return null;
  if (value.handoffs !== undefined && (typeof value.handoffs !== "object" || value.handoffs === null || Array.isArray(value.handoffs))) return null;
  if (value.seen !== undefined && (typeof value.seen !== "object" || value.seen === null || Array.isArray(value.seen))) return null;
  return {
    schema: CONVERSATION_SYNC_SCHEMA,
    updatedAt: Number(value.updatedAt) || Date.now(),
    lastSyncAt: Number(value.lastSyncAt) || 0,
    sessions: value.sessions || {},
    handoffs: value.handoffs || {},
    seen: value.seen || {},
    lastResult: value.lastResult && typeof value.lastResult === "object" ? value.lastResult : undefined,
  };
}

export const CONV_SYNC_FAILURE_REL = "logs/conversation-sync-failures.json";

function failureFilePath(dataDir) {
  const dir = resolve(resolveDataDir(dataDir || undefined));
  return join(dir, CONV_SYNC_FAILURE_REL);
}

function emptyFailureInfo() {
  return { count: 0, consecutive: 0, lastAt: 0, lastHost: "", lastReason: "", lastSuccessAt: 0, updatedAt: 0 };
}

function parseFailureFile(file) {
  const base = emptyFailureInfo();
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (j && typeof j === "object") {
      return {
        count: Math.max(0, Number(j.count) || 0),
        consecutive: Math.max(0, Number(j.consecutive) || 0),
        lastAt: Number(j.lastAt) || 0,
        lastHost: String(j.lastHost || "").slice(0, 32),
        lastReason: String(j.lastReason || "").slice(0, 120),
        lastSuccessAt: Number(j.lastSuccessAt) || 0,
        updatedAt: Number(j.updatedAt) || 0,
      };
    }
  } catch {}
  return base;
}

/** 1.5.13：读取同步失败计数（conversations status/doctor/GUI 用；无正文）。 */
export function readConversationSyncFailures(dataDir) {
  return parseFailureFile(failureFilePath(dataDir));
}

/** 1.5.13：记录一次同步失败/超时（累计 count、连续 consecutive，供失败可见）。 */
export function recordConversationSyncFailure(dataDir, info = {}) {
  try {
    const file = failureFilePath(dataDir);
    const cur = parseFailureFile(file);
    const now = Number.isFinite(Number(info.now)) && Number(info.now) > 0 ? Number(info.now) : Date.now();
    const next = {
      ...cur,
      count: cur.count + 1,
      consecutive: cur.consecutive + 1,
      lastAt: now,
      lastHost: String(info.host || "unknown").slice(0, 32),
      lastReason: String(info.reason || "").slice(0, 120),
      updatedAt: now,
    };
    writeJsonAtomic(file, next);
    return { ok: true, ...next };
  } catch {
    return { ok: false };
  }
}

function resetConversationSyncFailureStreak(dataDir, now) {
  try {
    const file = failureFilePath(dataDir);
    if (!existsSync(file)) return;
    const cur = parseFailureFile(file);
    if (!cur.consecutive) return;
    writeJsonAtomic(file, { ...cur, consecutive: 0, lastSuccessAt: now || Date.now(), updatedAt: now || Date.now() });
  } catch {}
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Math.random().toString(16).slice(2);
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    try {
      writeFileSync(file, JSON.stringify(value), "utf8");
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }
}

/** 读取状态；损坏时备份坏文件并重置（不抛）。无正文日志。 */
function loadStateFile(dataDir, now, warnings) {
  const file = stateFilePath(dataDir);
  if (!existsSync(file)) return { state: emptyState(now), corrupted: false };
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    warnings.push("state-unreadable:" + shortErr(err));
    return { state: emptyState(now), corrupted: true };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const clean = parsed ? sanitizeStateObject(parsed) : null;
  if (!clean) {
    try {
      const backup = file + ".corrupt-" + now;
      writeFileSync(backup, raw, "utf8");
    } catch {}
    warnings.push("state-corrupt-reset");
    return { state: emptyState(now), corrupted: true };
  }
  clean.schema = CONVERSATION_SYNC_SCHEMA;
  return { state: clean, corrupted: false };
}

/** 简单 lock 文件（wx 原子创建；stale 清理一次重试）；返回 {ok, release}。 */
function acquireLock(lockPath, { timeoutMs = 0, staleMs = LOCK_STALE_MS } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const tryOnce = () => {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        closeSync(fd);
      }
      return {
        ok: true,
        release() {
          try {
            unlinkSync(lockPath);
          } catch {}
        },
      };
    } catch (err) {
      if (err && err.code === "EEXIST") return null;
      return { ok: false, error: shortErr(err) };
    }
  };
  const first = tryOnce();
  if (first && first.ok) return first;
  if (first && first.ok === false) return first;
  try {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs > staleMs) {
      try {
        unlinkSync(lockPath);
      } catch {}
      const retry = tryOnce();
      if (retry && retry.ok) return retry;
    }
  } catch {}
  return { ok: false, busy: true };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function mergeHandoffEntry(state, host, sessionKey, entry) {
  const h = String(host || "unknown").toLowerCase();
  const sk = String(sessionKey || "");
  if (!sk) return false;
  const key = h + ":" + sk;
  const cur = state.handoffs[key] && typeof state.handoffs[key] === "object" ? state.handoffs[key] : null;
  const ids = [];
  const seen = new Set();
  for (const id of [...(cur && Array.isArray(cur.handoffIds) ? cur.handoffIds : []), ...(entry && Array.isArray(entry.handoffIds) ? entry.handoffIds : [])]) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  const newInjectedAt = toMs(entry && entry.injectedAt);
  const curInjectedAt = cur && Number(cur.injectedAt) > 0 ? Number(cur.injectedAt) : 0;
  let injectedAt = 0;
  if (curInjectedAt && newInjectedAt) injectedAt = Math.min(curInjectedAt, newInjectedAt);
  else injectedAt = curInjectedAt || newInjectedAt || 0;
  const lastPromptHash = (entry && typeof entry.lastPromptHash === "string" && entry.lastPromptHash) || (cur && cur.lastPromptHash) || "";
  state.handoffs[key] = { injectedAt, handoffIds: ids.slice(0, 32), lastPromptHash };
  return true;
}

/** 合并无锁追加的 handoffs 日志（持锁时调用）并清空日志；返回合并行数。 */
function mergeHandoffJournal(state, dataDir, now) {
  const file = journalFilePath(dataDir);
  if (!existsSync(file)) return 0;
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return 0;
  }
  let merged = 0;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t);
      if (row && typeof row === "object" && row.host && row.sessionKey) {
        if (mergeHandoffEntry(state, row.host, row.sessionKey, { injectedAt: row.injectedAt, handoffIds: row.handoffIds, lastPromptHash: row.lastPromptHash })) merged++;
      }
    } catch {}
  }
  if (merged || raw.length) {
    try {
      writeFileSync(file, "", "utf8");
    } catch {}
  }
  state.updatedAt = now || state.updatedAt;
  return merged;
}

function isExpiredRecord(rec, now) {
  if (!rec) return true;
  if (rec.ephemeral === true && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= now) return true;
  return false;
}

/** 剪枝 handoffs：handoffIds 中记录已过期/不存在的移除；全部失效则移除条目。 */
function pruneHandoffs(state, recordsById, now) {
  let changed = 0;
  for (const key of Object.keys(state.handoffs || {})) {
    const entry = state.handoffs[key];
    if (!entry || typeof entry !== "object") {
      delete state.handoffs[key];
      changed++;
      continue;
    }
    const ids = Array.isArray(entry.handoffIds) ? entry.handoffIds : [];
    const alive = [];
    for (const id of ids) {
      const rec = recordsById.get(id);
      if (rec && isHandoffRecord(rec) && !isExpiredRecord(rec, now)) alive.push(id);
    }
    if (!alive.length) {
      delete state.handoffs[key];
      changed++;
    } else if (alive.length !== ids.length) {
      entry.handoffIds = alive;
      changed++;
    }
  }
  return changed;
}

function pruneState(state, now, ttlMs) {
  const seenEntries = Object.entries(state.seen || {}).filter(([, ts]) => Number.isFinite(Number(ts)) && now - Number(ts) <= ttlMs);
  if (seenEntries.length > MAX_SEEN_ENTRIES) seenEntries.sort((a, b) => Number(b[1]) - Number(a[1]));
  state.seen = Object.fromEntries(seenEntries.slice(0, MAX_SEEN_ENTRIES));
  for (const key of Object.keys(state.sessions || {})) {
    const s = state.sessions[key];
    if (!s || typeof s !== "object" || (Number(s.lastSeen) > 0 && now - Number(s.lastSeen) > ttlMs)) delete state.sessions[key];
  }
}

// ───────────────────────────── 配置/根解析/隔离 ─────────────────────────────

/**
 * 测试隔离硬条件：进程环境变量 AGENT_MEMORY_TEST === "1" 或 cwd 位于 tests 目录下。
 * 仅在调用方未显式传 roots/conversationRoots（或传空默认 {}）时由 resolveRootsForSync 使用。
 * 单测可传 probeEnv 注入模拟值（避免改动真实进程环境）。
 */
export function testIsolationActive(options = {}) {
  const cwd = options && options.cwd ? options.cwd : process.cwd();
  const probe = options && options.probeEnv ? options.probeEnv : nodeEnv;
  const flag = probe ? probe.AGENT_MEMORY_TEST : undefined;
  if (String(flag) === "1") return true;
  const segs = String(cwd || "").split(/[\\/]+/).map((s) => s.toLowerCase());
  return segs.includes("tests");
}

/** 真实宿主白名单根（只在非隔离且未显式传 roots 时由 resolveRootsForSync 调用）。 */
function defaultHostRoots() {
  const home = homedir();
  const exists = (p) => {
    try {
      return existsSync(p);
    } catch {
      return false;
    }
  };
  const oc = [];
  const addOc = (p) => {
    if (exists(p) && !oc.includes(p)) oc.push(p);
  };
  addOc(join(home, ".local", "share", "opencode", "opencode.db"));
  addOc(join(home, ".config", "opencode", "opencode.db"));
  addOc(join(home, ".opencode", "opencode.db"));
  if (process.platform === "win32") {
    addOc(join(home, "AppData", "Roaming", "opencode", "opencode.db"));
    addOc(join(home, "AppData", "Local", "opencode", "opencode.db"));
  } else {
    addOc(join(home, ".local", "share", "opencode", "db.sqlite"));
  }
  const loomy = [];
  if (process.platform === "win32") {
    const base = "C:\\Users\\Public\\Loomy";
    try {
      for (const e of readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        for (const p of [join(base, e.name, "share", "opencode", "opencode.db"), join(base, e.name, ".local", "share", "opencode", "opencode.db")]) {
          if (exists(p) && !loomy.includes(p)) loomy.push(p);
        }
      }
    } catch {}
  } else {
    for (const p of [join(home, ".local", "share", "loomy", "opencode", "opencode.db"), join(home, ".local", "share", "loomy", "opencode.db")]) {
      if (exists(p) && !loomy.includes(p)) loomy.push(p);
    }
  }
  return {
    opencode: oc,
    loomy,
    codex: [join(home, ".codex", "sessions")],
    workbuddy: [join(home, ".workbuddy", "projects")],
    pi: [join(home, ".pi", "agent", "sessions")],
  };
}

function rootsFromValue(value) {
  if (value === undefined || value === null) return { unset: true };
  if (typeof value === "string") {
    const s = value.trim();
    if (!s || s.toLowerCase() === "none") return { disabled: true, reason: "roots-none", hosts: {} };
    return { disabled: true, reason: "roots-invalid", hosts: {} };
  }
  if (typeof value !== "object" || Array.isArray(value)) return { disabled: true, reason: "roots-invalid", hosts: {} };
  const hosts = {};
  let any = false;
  for (const host of HOST_IDS) {
    if (!Object.prototype.hasOwnProperty.call(value, host) || value[host] == null) continue;
    const raw = Array.isArray(value[host]) ? value[host] : [value[host]];
    const list = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const s = item.trim();
      if (!s || s.toLowerCase() === "none") continue;
      list.push(s);
    }
    if (list.length) {
      hosts[host] = list;
      any = true;
    }
  }
  if (!any) return { disabled: true, reason: "roots-none", hosts: {} };
  return { disabled: false, explicit: true, hosts };
}

/**
 * 解析 roots：显式参数 > 配置 conversationRoots > 默认真实根（受测试隔离硬条件拦截）。
 * - "none" / 空对象 / 全空 host 列表 → 禁用全部 reader（disabled, reason roots-none）。
 * - 未显式传且配置为 {}（缺省）且测试模式 → disabled reason test-isolation（绝不访问真实路径）。
 */
function resolveRootsForSync({ rootsParam, cfgRoots, probeEnv, cwd = process.cwd() } = {}) {
  const hasParam = rootsParam !== undefined;
  if (hasParam) {
    const r = rootsFromValue(rootsParam);
    return r.unset ? { disabled: true, reason: "roots-none", hosts: {} } : r;
  }
  if (cfgRoots !== undefined && cfgRoots !== null) {
    const isPlainObj = typeof cfgRoots === "object" && !Array.isArray(cfgRoots);
    const emptyDefault = isPlainObj && HOST_IDS.every((h) => cfgRoots[h] === undefined);
    if (!emptyDefault) {
      const r = rootsFromValue(cfgRoots);
      if (!r.unset) return r;
    }
  }
  if (testIsolationActive({ cwd, probeEnv })) return { disabled: true, reason: "test-isolation", hosts: {} };
  return { disabled: false, explicit: false, hosts: defaultHostRoots() };
}

// ───────────────────────────── 通用 JSON 解析（多候选字段） ─────────────────────────────

/** 归一角色：user/assistant（human→user, ai/model/bot→assistant），其他返回空。 */
function normalizeRole(value) {
  const s = String(value == null ? "" : value).trim().toLowerCase();
  if (s === "user" || s === "human" || s === "input" || s === "prompt") return "user";
  if (s === "assistant" || s === "ai" || s === "model" || s === "bot" || s === "completion" || s === "output") return "assistant";
  return "";
}

const TEXT_PART_TYPES = new Set(["text", "output_text", "input_text", "assistant_text", "markdown", "plain", "message", "text_delta", "content"]);

/** 从 content/parts 结构提取可见文本（数组只取 text 类 part；忽略 thinking/reasoning/tool/toolCall 等）。 */
function extractTexts(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (item == null) continue;
      if (typeof item === "string") {
        if (item.trim()) out.push(item);
        continue;
      }
      if (typeof item !== "object") continue;
      const t = String(item.type || item.kind || "").trim().toLowerCase();
      if (t && !TEXT_PART_TYPES.has(t)) continue;
      if (item.thinking) continue;
      const inner = item.text !== undefined ? item.text : item.content !== undefined ? item.content : item.value !== undefined ? item.value : typeof item.message === "string" ? item.message : undefined;
      const s = extractTexts(inner);
      if (s && s.trim()) out.push(s);
    }
    return out.join("\n").trim();
  }
  if (typeof value === "object") {
    if (value.type && !TEXT_PART_TYPES.has(String(value.type).toLowerCase())) return "";
    return extractTexts(value.text !== undefined ? value.text : value.content !== undefined ? value.content : value.parts !== undefined ? value.parts : value.result !== undefined ? value.result : "");
  }
  return "";
}

function pickText(...values) {
  for (const v of values) {
    const s = extractTexts(v);
    if (s && s.trim()) return s;
  }
  return "";
}

const CWD_KEYS = ["cwd", "workingDirectory", "working_directory", "workdir", "projectPath", "project_path", "projectDir", "project_dir", "directory", "workspace", "workspaceFolder"];
const SESSION_ID_KEYS = ["sessionId", "session_id", "sessionKey", "conversationId", "conversation_id"];

function findCwdInObject(obj, allowNested) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of CWD_KEYS) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  if (allowNested) {
    for (const k of ["payload", "meta", "session", "context", "project", "message", "info", "data", "header"]) {
      const nest = obj[k];
      if (nest && typeof nest === "object") {
        const c = findCwdInObject(nest, false);
        if (c) return c;
      }
    }
  }
  return "";
}

function findSessionIdInObject(obj, allowNested) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of SESSION_ID_KEYS) {
    const v = obj[k];
    if ((typeof v === "string" || typeof v === "number") && String(v).trim()) return String(v).trim();
  }
  if (allowNested) {
    for (const k of ["payload", "meta", "session", "message", "info", "data", "header"]) {
      const nest = obj[k];
      if (nest && typeof nest === "object") {
        const s = findSessionIdInObject(nest, false);
        if (s) return s;
      }
    }
  }
  return "";
}

function jsonlMetaOf(host, obj) {
  if (!obj || typeof obj !== "object") return { cwd: "", sessionId: "" };
  const type = String(obj.type || "").toLowerCase();
  const metaType = ["session_meta", "turn_context", "session", "meta", "session_start"].includes(type) || type === "";
  const nestedAllowed = metaType || host === "workbuddy";
  let cwd = findCwdInObject(obj, false) || findCwdInObject(obj.payload, nestedAllowed) || findCwdInObject(obj.meta, false) || findCwdInObject(obj.header, false) || findCwdInObject(obj.session, false) || (host === "workbuddy" ? findCwdInObject(obj.message, false) : "");
  if (!cwd && nestedAllowed) cwd = findCwdInObject(obj, true);
  let sessionId = findSessionIdInObject(obj, false);
  if (!sessionId && nestedAllowed) sessionId = findSessionIdInObject(obj.payload, true) || findSessionIdInObject(obj.header, true) || findSessionIdInObject(obj.session, true) || findSessionIdInObject(obj.meta, true);
  if (!sessionId && host === "codex" && type === "session_meta") {
    const p = obj.payload && typeof obj.payload === "object" ? obj.payload : null;
    if (p && typeof p.id === "string") sessionId = p.id;
  }
  if (!sessionId && host === "pi" && type === "session" && typeof obj.id === "string") sessionId = obj.id;
  return { cwd, sessionId };
}

/** 解析单行 JSONL 记录（按宿主多候选字段）。返回 {role, text, ts, id, meta:{cwd,sessionId}}。 */
function parseJsonlLine(host, obj) {
  const empty = { role: "", text: "", ts: 0, id: "", meta: { cwd: "", sessionId: "" } };
  if (!obj || typeof obj !== "object") return empty;
  const meta = jsonlMetaOf(host, obj);
  const ts = toMs(obj.timestamp ?? obj.ts ?? obj.time ?? obj.createdAt ?? obj.created_at ?? (obj.message && obj.message.timestamp) ?? (obj.payload && obj.payload.timestamp) ?? 0);
  const res = { role: "", text: "", ts, id: "", meta };
  const type = String(obj.type || "").toLowerCase();

  if (host === "codex") {
    if (type === "session_meta" || type === "turn_context" || type === "compacted") return res;
    if (type === "response_item" || (obj.payload && typeof obj.payload === "object" && obj.payload.type)) {
      const p = obj.payload && typeof obj.payload === "object" ? obj.payload : obj;
      const ptype = String(p.type || "").toLowerCase();
      if (ptype === "message") {
        const role = normalizeRole(p.role || obj.role);
        res.role = role;
        res.text = pickText(p.content, p.text, p.parts);
        res.id = String(p.id || obj.id || "");
        return res;
      }
      if (type === "response_item") return res;
    }
    if (type === "event_msg") {
      const p = obj.payload && typeof obj.payload === "object" ? obj.payload : {};
      const ptype = String(p.type || "").toLowerCase();
      if (ptype === "user_message") {
        res.role = "user";
        res.text = String(p.message ?? p.text ?? "");
        return res;
      }
      if (ptype === "agent_message") {
        res.role = "assistant";
        res.text = String(p.message ?? p.text ?? "");
        return res;
      }
      return res;
    }
    const role = normalizeRole(obj.role || (obj.payload && obj.payload.role));
    if (role) {
      res.role = role;
      res.text = pickText(obj.content, obj.text, obj.payload && obj.payload.content, obj.payload && obj.payload.text);
      res.id = String(obj.id || "");
    }
    return res;
  }

  if (host === "pi") {
    if (type === "session" || type === "model_change" || type === "thinking_level_change" || type === "compaction") return res;
    if (type === "message" && obj.message && typeof obj.message === "object") {
      const m = obj.message;
      const role = normalizeRole(m.role || obj.role);
      if (!role) return res;
      res.role = role;
      res.text = pickText(m.content, m.text, obj.content, obj.text);
      res.id = String(obj.id || m.id || "");
      if (!res.ts) res.ts = toMs(m.timestamp);
      return res;
    }
    const role = normalizeRole(obj.role || (obj.message && obj.message.role));
    if (role) {
      res.role = role;
      res.text = pickText(obj.message && obj.message.content, obj.content ?? obj.text, obj.parts);
      res.id = String(obj.id || "");
    }
    return res;
  }

  // workbuddy 及通用 JSONL
  if (["session_meta", "meta", "session", "session_start"].includes(type) && !obj.role && !(obj.message && obj.message.role)) return res;
  let role = normalizeRole(obj.role) || normalizeRole(obj.message && obj.message.role) || normalizeRole(obj.payload && obj.payload.role) || normalizeRole(obj.sender);
  if (!role) role = normalizeRole(type);
  if (!role) return res;
  res.role = role;
  res.text = pickText(
    obj.message && obj.message.content,
    obj.message && obj.message.text,
    obj.content,
    obj.text,
    obj.parts,
    obj.payload && obj.payload.content,
    obj.payload && obj.payload.text,
    obj.payload && obj.payload.message,
    obj.data && obj.data.content,
    obj.data && obj.data.text,
  );
  res.id = String(obj.id || (obj.message && obj.message.id) || "");
  if (!res.ts) res.ts = toMs(obj.message && obj.message.timestamp);
  return res;
}

// ───────────────────────────── 文件枚举（安全，不跟随符号链接） ─────────────────────────────

function isSymlinkPath(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function safeWalkDir(dir, { maxDepth = 8, maxFiles = 5000, matchName = () => true } = {}) {
  const out = [];
  const stack = [{ dir, depth: 0 }];
  while (stack.length && out.length < maxFiles) {
    const cur = stack.pop();
    if (cur.depth > maxDepth) continue;
    if (cur.dir !== dir && isSymlinkPath(cur.dir)) continue;
    let entries;
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      const p = join(cur.dir, e.name);
      if (e.isSymbolicLink()) continue;
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (cur.depth < maxDepth) stack.push({ dir: p, depth: cur.depth + 1 });
      } else if (st.isFile() && matchName(e.name, p)) {
        out.push(p);
      }
    }
  }
  return out;
}

function findSqliteDbs(host, entries) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p || seen.has(p)) return;
    if (isSymlinkPath(p)) return;
    try {
      if (!statSync(p).isFile()) return;
    } catch {
      return;
    }
    seen.add(p);
    out.push(p);
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const p = entry.trim();
    if (isSymlinkPath(p)) continue;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      add(p);
      continue;
    }
    if (!st.isDirectory()) continue;
    const direct = [
      join(p, "opencode.db"),
      join(p, "db.sqlite"),
      join(p, ".local", "share", "opencode", "opencode.db"),
      join(p, "share", "opencode", "opencode.db"),
      join(p, "opencode", "opencode.db"),
    ];
    let found = false;
    for (const d of direct) {
      if (existsSync(d)) {
        add(d);
        found = true;
      }
    }
    if (!found) {
      const depth = host === "loomy" ? 6 : 4;
      const files = safeWalkDir(p, { maxDepth: depth, maxFiles: 64, matchName: (n) => n === "opencode.db" || n === "db.sqlite" });
      for (const f of files) add(f);
    }
  }
  return out;
}

function findJsonlFiles(entries) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (seen.has(p) || isSymlinkPath(p)) return;
    try {
      if (!statSync(p).isFile()) return;
    } catch {
      return;
    }
    seen.add(p);
    out.push(p);
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const p = entry.trim();
    if (isSymlinkPath(p)) continue;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      if (p.toLowerCase().endsWith(".jsonl")) add(p);
      continue;
    }
    if (!st.isDirectory()) continue;
    for (const f of safeWalkDir(p, { maxDepth: 8, maxFiles: 5000, matchName: (n) => n.toLowerCase().endsWith(".jsonl") })) add(f);
  }
  return out;
}

function readFileHeadText(file, maxBytes) {
  let fd = null;
  try {
    const st = statSync(file);
    const length = Math.min(maxBytes, st.size);
    if (length <= 0) return "";
    const buf = Buffer.alloc(length);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, length, 0);
    return buf.toString();
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function readJsonlMeta(host, file) {
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  const head = readFileHeadText(file, READER_LIMITS.jsonlMetaHeadBytes);
  const lines = head.split(/\r?\n/);
  let cwd = "";
  let sessionId = "";
  let scanned = 0;
  for (const line of lines) {
    if (scanned >= 40) break;
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    scanned++;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const meta = jsonlMetaOf(host, obj);
    if (!cwd && meta.cwd) cwd = meta.cwd;
    if (!sessionId && meta.sessionId) sessionId = meta.sessionId;
  }
  if (!sessionId) {
    const base = basename(file).replace(/\.jsonl$/i, "");
    const m = host === "codex" ? base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i) : null;
    sessionId = (m && m[1]) || base.slice(0, 120);
  }
  return {
    host,
    source: "jsonl",
    file,
    sessionKey: String(sessionId),
    projectCwd: cwd,
    time: st.mtimeMs,
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

// ───────────────────────────── SQLite reader（OpenCode / Loomy） ─────────────────────────────

function loadSqlite() {
  return Promise.resolve(SqliteDatabaseSync || null);
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function inspectSqlite(db) {
  const tables = {};
  const names = [];
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all();
    for (const row of rows) {
      const name = String(row && row.name);
      if (!name || name.startsWith("sqlite_")) continue;
      names.push(name);
      try {
        const cols = db.prepare("PRAGMA table_info(" + quoteIdent(name) + ")").all().map((c) => String(c.name));
        tables[name] = cols;
      } catch {
        tables[name] = [];
      }
    }
  } catch {}
  return { tableNames: names, tables };
}

function pickTable(schema, candidates) {
  for (const c of candidates) {
    if (schema.tables[c]) return c;
  }
  const lower = {};
  for (const n of schema.tableNames) lower[n.toLowerCase()] = n;
  for (const c of candidates) if (lower[c.toLowerCase()]) return lower[c.toLowerCase()];
  return "";
}

function pickCol(cols, candidates) {
  const list = Array.isArray(cols) ? cols : [];
  for (const c of candidates) if (list.includes(c)) return c;
  const lower = {};
  for (const n of list) lower[n.toLowerCase()] = n;
  for (const c of candidates) if (lower[c.toLowerCase()]) return lower[c.toLowerCase()];
  return "";
}

function dbSignature(dbFile) {
  let sig = "";
  for (const f of [dbFile, dbFile + "-wal", dbFile + "-shm"]) {
    try {
      const st = statSync(f);
      if (f === dbFile || st.size > 0) sig += f.slice(-4) + ":" + Math.round(st.mtimeMs) + ":" + st.size + "|";
    } catch {}
  }
  return sha256Hex(sig).slice(0, 16);
}

function enumerateSqliteMeta(host, dbFile, db, warnings) {
  const schema = inspectSqlite(db);
  const st = statSync(dbFile);
  const sig = dbSignature(dbFile);
  const sessionTable = pickTable(schema, ["session_v2", "session", "sessions"]);
  if (!sessionTable) {
    warnings.push(host + ":session-table-missing");
    return [];
  }
  const cols = schema.tables[sessionTable] || [];
  const idCol = pickCol(cols, ["id", "session_id", "sessionID"]);
  const cwdCol = pickCol(cols, ["directory", "cwd", "project_dir", "workdir", "project_path", "path"]);
  const timeCol = pickCol(cols, ["time_updated", "updated_at", "updatedAt", "time_created", "created_at", "createdAt", "time"]);
  if (!idCol || !cwdCol) {
    warnings.push(host + ":session-table-unmapped");
    return [];
  }
  let rows = [];
  try {
    const sql = "SELECT " + quoteIdent(idCol) + " AS sid, " + quoteIdent(cwdCol) + " AS cwd" + (timeCol ? ", " + quoteIdent(timeCol) + " AS t" : "") + " FROM " + quoteIdent(sessionTable);
    rows = db.prepare(sql).all();
  } catch (err) {
    warnings.push(host + ":session-query-error:" + shortErr(err));
    return [];
  }
  const out = [];
  for (const row of rows.slice(0, 20000)) {
    const cwd = typeof row.cwd === "string" ? row.cwd.trim() : "";
    const sid = row.sid == null ? "" : String(row.sid);
    if (!cwd || !sid) continue;
    out.push({
      host,
      source: "sqlite",
      dbFile,
      sessionKey: sid,
      projectCwd: cwd,
      time: toMs(row.t) || st.mtimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      dbSig: sig,
      sessionTable,
    });
  }
  return out;
}

function sqlitePartsText(db, schema, messageId) {
  if (!messageId) return "";
  const partTable = pickTable(schema, ["session_part", "part", "parts", "message_part"]);
  if (!partTable) return "";
  const cols = schema.tables[partTable] || [];
  const linkCol = pickCol(cols, ["message_id", "messageID", "messageId", "message"]);
  const dataCol = pickCol(cols, ["data", "content", "text"]);
  const typeCol = pickCol(cols, ["type", "kind"]);
  if (!linkCol || !dataCol) return "";
  let rows = [];
  try {
    rows = db.prepare("SELECT * FROM " + quoteIdent(partTable) + " WHERE " + quoteIdent(linkCol) + " = ? LIMIT 100").all(messageId);
  } catch {
    try {
      rows = db.prepare("SELECT * FROM " + quoteIdent(partTable) + " WHERE " + quoteIdent(linkCol) + " = ?").all(messageId);
    } catch {
      return "";
    }
  }
  const out = [];
  for (const row of rows) {
    const raw = row[dataCol];
    let d = null;
    if (typeof raw === "string") {
      try {
        d = JSON.parse(raw);
      } catch {
        d = null;
      }
    } else if (raw && typeof raw === "object") d = raw;
    const pType = String((typeCol && row[typeCol]) || (d && (d.type || d.kind)) || "").trim().toLowerCase();
    if (pType && !TEXT_PART_TYPES.has(pType)) continue;
    if (pType === "message") continue;
    const text = pickText(d && d.text, d && d.content, d && d.parts, d === null && typeof raw === "string" && !/^[{[]/.test(raw.trim()) ? raw : "");
    if (text && text.trim()) out.push(text);
  }
  return out.join("\n").trim();
}

/** 读取一个 SQLite 会话的最近消息并组装 turns（每会话最多 200 行查询、50 消息行、10 turns）。 */
function readSqliteSessionTurns(host, sess, prevCursor, dbCache) {
  let entry = dbCache ? dbCache.get(sess.dbFile) : null;
  if (!entry) {
    const DbCtor = dbCache && dbCache.DatabaseSync ? dbCache.DatabaseSync : null;
    if (!DbCtor) return { turns: [], cursor: null, error: "sqlite-unavailable" };
    let db;
    try {
      db = new DbCtor(sess.dbFile, { readOnly: true });
    } catch (err) {
      return { turns: [], cursor: null, error: shortErr(err) };
    }
    entry = { db, schema: inspectSqlite(db) };
    if (dbCache) dbCache.set(sess.dbFile, entry);
  }
  const { db, schema } = entry;
  const hostName = (sess.source === "sqlite" && sess.host) || host;
  const msgTable = pickTable(schema, ["session_message", "message", "messages"]);
  if (!msgTable) return { turns: [], cursor: null, missing: true };
  const cols = schema.tables[msgTable] || [];
  const sessionCol = pickCol(cols, ["session_id", "sessionID", "sessionId", "session"]);
  if (!sessionCol) return { turns: [], cursor: null, missing: true };
  const idCol = pickCol(cols, ["id", "message_id", "messageID"]);
  const typeCol = pickCol(cols, ["type", "role"]);
  const timeCol = pickCol(cols, ["time_created", "created_at", "createdAt", "time", "ts", "time_updated", "updated_at"]);
  const dataCol = pickCol(cols, ["data", "content", "body", "json"]);
  const qTable = quoteIdent(msgTable);
  const order = timeCol ? quoteIdent(timeCol) + " DESC, rowid DESC" : "rowid DESC";
  let rows = [];
  let usedRowid = true;
  try {
    rows = db.prepare("SELECT rowid AS __rid, * FROM " + qTable + " WHERE " + quoteIdent(sessionCol) + " = ? ORDER BY " + order + " LIMIT " + READER_LIMITS.dbRowsPerSession).all(sess.sessionKey);
  } catch (err) {
    usedRowid = false;
    try {
      rows = db.prepare("SELECT * FROM " + qTable + " WHERE " + quoteIdent(sessionCol) + " = ? " + (timeCol ? "ORDER BY " + quoteIdent(timeCol) + " DESC " : "") + "LIMIT " + READER_LIMITS.dbRowsPerSession).all(sess.sessionKey);
    } catch (err2) {
      return { turns: [], cursor: null, error: shortErr(err2) };
    }
  }
  rows = rows.slice().reverse();
  const messages = [];
  let maxRowid = 0;
  let maxTs = 0;
  for (const row of rows) {
    if (usedRowid) {
      const rid = Number(row.__rid) || 0;
      if (rid > maxRowid) maxRowid = rid;
    }
    const rawData = dataCol ? row[dataCol] : null;
    let d = null;
    if (typeof rawData === "string") {
      try {
        d = JSON.parse(rawData);
      } catch {
        d = null;
      }
    } else if (rawData && typeof rawData === "object") d = rawData;
    const roleRaw = typeCol ? row[typeCol] : "";
    const kind = normalizeRole(roleRaw) || normalizeRole(d && d.role) || normalizeRole(d && d.info && d.info.role) || normalizeRole(d && d.message && d.message.role);
    const ts = toMs(timeCol ? row[timeCol] : 0) || toMs(d && d.time && d.time.created) || toMs(d && d.createdAt) || 0;
    if (ts > maxTs) maxTs = ts;
    const msgId = idCol && row[idCol] != null ? String(row[idCol]) : "";
    if (kind === "user") {
      const text = pickText(d && d.text, d && d.content, d && d.parts, d && d.message && d.message.content);
      messages.push({ role: "user", text: text || "", ts, id: msgId });
    } else if (kind === "assistant") {
      let text = pickText(d && d.text, d && d.content, d && d.parts, d && d.message && d.message.content, d && d.message && d.message.parts, d && d.result);
      if (!text) text = sqlitePartsText(db, schema, msgId);
      messages.push({ role: "assistant", text: text || "", ts, id: msgId });
    }
  }
  const msgSlice = messages.length > READER_LIMITS.maxMessageRowsPerSession ? messages.slice(-READER_LIMITS.maxMessageRowsPerSession) : messages;
  const turns = assembleTurns(hostName, sess.sessionKey, msgSlice);
  const cursor = { rowid: maxRowid, maxTs, dbSig: sess.dbSig || "", time: Number(sess.time) || 0 };
  return { turns, cursor, rowCount: rows.length };
}

// ───────────────────────────── JSONL reader ─────────────────────────────

function readJsonlSessionTurns(host, meta, prevCursor, caps) {
  const limits = {
    coldBytes: (caps && caps.coldBytes) || READER_LIMITS.jsonlColdBytes,
    incBytes: (caps && caps.incBytes) || READER_LIMITS.jsonlIncrementBytes,
    lookbackBytes: (caps && caps.lookbackBytes) || READER_LIMITS.jsonlLookbackBytes,
  };
  let st;
  try {
    st = statSync(meta.file);
  } catch (err) {
    return { turns: [], cursor: null, error: shortErr(err) };
  }
  const size = st.size;
  if (size <= 0) return { turns: [], cursor: { offset: 0, size: 0, mtimeMs: st.mtimeMs }, readBytes: 0, cold: true };
  const curOff = prevCursor && Number.isFinite(Number(prevCursor.offset)) ? Number(prevCursor.offset) : -1;
  let cold = true;
  let from = Math.max(0, size - limits.coldBytes);
  let cap = limits.coldBytes;
  if (curOff >= 0 && curOff <= size) {
    cold = false;
    cap = limits.incBytes;
    const newBytes = size - curOff;
    if (newBytes > limits.incBytes) from = Math.max(0, size - limits.incBytes);
    else from = Math.max(0, curOff - limits.lookbackBytes);
    if (size - from > limits.incBytes) from = Math.max(0, size - limits.incBytes);
  }
  let length = size - from;
  if (length > cap) {
    from = size - cap;
    length = cap;
  }
  let buf;
  let fd = null;
  try {
    buf = Buffer.alloc(length);
    fd = openSync(meta.file, "r");
    readSync(fd, buf, 0, length, from);
  } catch (err) {
    return { turns: [], cursor: null, error: shortErr(err) };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  let text = buf.toString();
  if (from > 0) {
    const idx = text.indexOf("\n");
    text = idx >= 0 ? text.slice(idx + 1) : "";
  }
  const rawLines = text.split(/\r?\n/);
  const lines = rawLines.length > 600 ? rawLines.slice(-600) : rawLines;
  const messages = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const p = parseJsonlLine(host, obj);
    if (p.role !== "user" && p.role !== "assistant") continue;
    if (typeof p.text !== "string" || !p.text.trim()) continue;
    messages.push({ role: p.role, text: p.text, ts: p.ts, id: p.id });
  }
  const msgSlice = messages.length > READER_LIMITS.maxMessageRowsPerSession ? messages.slice(-READER_LIMITS.maxMessageRowsPerSession) : messages;
  const turns = assembleTurns(host, meta.sessionKey, msgSlice);
  return {
    turns,
    cursor: { offset: size, size, mtimeMs: st.mtimeMs },
    readBytes: length,
    cold,
  };
}

// ───────────────────────────── turns 组装 ─────────────────────────────

function emptyTurn() {
  return { userText: "", userTs: 0, hasMarker: false, markerSnapshots: [], assistantText: "", assistantTs: 0, assistantId: "" };
}

/**
 * 把时间正序消息组装为 turns：每轮取“用户消息之后到下一用户消息/末尾的最后一条 assistant 可见文本”；
 * 只保留最近 10 个有 assistant 文本的 turn；生成 turnKey/syncKey。
 */
function assembleTurns(host, sessionKey, messages) {
  const all = [];
  let cur = null;
  const flush = () => {
    if (cur && (cur.assistantText || cur.userText || cur.hasMarker)) {
      all.push(cur);
      cur = null;
    }
  };
  for (const m of messages) {
    if (!m || !m.role) continue;
    if (m.role === "user") {
      flush();
      const parsedMarker = parseHandoffMarkers(m.text || "");
      cur = emptyTurn();
      cur.userText = parsedMarker.clean;
      cur.userTs = Number(m.ts) || 0;
      cur.hasMarker = parsedMarker.hasMarker;
      cur.markerSnapshots = parsedMarker.snapshots;
    } else if (m.role === "assistant") {
      if (!cur) cur = emptyTurn();
      const clean = stripHandoffMarkers(m.text || "");
      if (clean) {
        cur.assistantText = clean;
        cur.assistantTs = Number(m.ts) || cur.userTs || 0;
        cur.assistantId = String(m.id || "");
      }
    }
  }
  flush();
  const withAssistant = all.filter((t) => t.assistantText && t.assistantText.trim().length > 0);
  const recent = withAssistant.slice(-READER_LIMITS.maxTurnsPerSession);
  return recent.map((t) => {
    const turnKey = t.assistantId ? String(t.assistantId) : "h:" + sha256Hex((Number(t.assistantTs) || 0) + "|" + t.assistantText).slice(0, 24);
    const syncKey = sha256Hex(host + "|" + sessionKey + "|" + turnKey);
    return {
      userText: t.userText,
      userTs: t.userTs,
      hasMarker: t.hasMarker,
      markerSnapshots: t.markerSnapshots,
      assistantText: t.assistantText,
      assistantTs: Number(t.assistantTs) || 0,
      assistantId: t.assistantId,
      turnKey,
      syncKey,
    };
  });
}

// ───────────────────────────── 阶段 A：枚举全部会话元数据 ─────────────────────────────

/**
 * 阶段 A：枚举 hostsMap（{host:[根路径]}）下全部会话元数据（不读正文，不受 20 会话上限限制）。
 * 返回 [{host, source, sessionKey, projectCwd, time, mtimeMs, size, ...}]。
 */
async function enumerateHostSessions(hostsMap, warnings = []) {
  const metas = [];
  for (const host of HOST_IDS) {
    const entries = hostsMap && Array.isArray(hostsMap[host]) ? hostsMap[host] : [];
    if (!entries.length) continue;
    try {
      if (host === "opencode" || host === "loomy") {
        const dbs = findSqliteDbs(host, entries);
        if (!dbs.length) continue;
        const DbCtor = await loadSqlite();
        if (!DbCtor) {
          warnings.push(host + ":node-sqlite-unavailable");
          continue;
        }
        for (const dbFile of dbs) {
          let db = null;
          try {
            db = new DbCtor(dbFile, { readOnly: true });
            metas.push(...enumerateSqliteMeta(host, dbFile, db, warnings));
          } catch (err) {
            warnings.push(host + ":db-error:" + shortErr(err));
          } finally {
            if (db) {
              try {
                db.close();
              } catch {}
            }
          }
        }
      } else {
        const files = findJsonlFiles(entries);
        let unmapped = 0;
        for (const file of files) {
          try {
            const meta = readJsonlMeta(host, file);
            if (meta && meta.projectCwd) metas.push(meta);
            else if (meta) unmapped++;
          } catch (err) {
            warnings.push(host + ":meta-error:" + shortErr(err));
          }
        }
        if (unmapped > 0) warnings.push(host + ":jsonl-unmapped:" + unmapped);
      }
    } catch (err) {
      warnings.push(host + ":enum-error:" + shortErr(err));
    }
  }
  return metas;
}

// ───────────────────────────── 记录读写/统计 ─────────────────────────────

async function loadRecordsReadOnly(mem) {
  await mem.store.ensureLoaded();
  try {
    await mem.store.maybeRefresh();
  } catch {}
  const out = [];
  for (const [k, v] of mem.store.map) {
    if (k.startsWith("mem:") && v && typeof v === "object" && typeof v.id === "string") out.push(v);
  }
  return out;
}

function isAutoConclusionRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (isExplicitHandoffRecord(rec)) return false;
  const tags = Array.isArray(rec.tags) ? rec.tags : [];
  return tags.some((t) => String(t).toLowerCase() === AUTO_CONCLUSION_TAG);
}

/** 首轮/继续前文 handoff 候选：自动对话结论与显式交接同类放行（显式交接不占自动结论配额/去重）。 */
function isHandoffRecord(rec) {
  return isExplicitHandoffRecord(rec) || isAutoConclusionRecord(rec);
}

/** 统计某项目当天已写入的自动结论条数（只数 auto-conclusion，与提问 auto-capture 分账；按写入时间 capturedAt/updatedAt/ts）。 */
function countAutoConclusionToday(records, { pid, now = Date.now() } = {}) {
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

/** 给结论记录补 origin / captureKind（store 事务合并字段；不依赖 memory-engine 当前 add 是否透传）。 */
async function decorateConclusionRecord(mem, id, { origin, updatedAt, now }) {
  return mem.store.transaction((tx) => {
    const rec = tx.get(id);
    if (!rec || typeof rec !== "object") return { found: false };
    const nextUpdatedAt = Math.max(Number(updatedAt) || 0, Number(rec.updatedAt) || 0, Number(now) || 0, (Number(rec.ts) || 0) + 1);
    const next = { ...rec, origin, captureKind: AUTO_CONCLUSION_TAG, updatedAt: nextUpdatedAt };
    tx.set(id, next);
    return { found: true, record: next };
  });
}

/**
 * 写入一条自动结论记录（供 sync 与单测复用）：
 * kind=note / priority=4 / ephemeral=true / project / tags [auto-conclusion, auto-capture, host] /
 * expiresAt=now+ttlDays*DAY / source=host / ts=turnTs（≤now）；写入前 checkAutoCapture；写后补 origin+captureKind。
 */
async function writeAutoConclusionRecord(mem, { host, sessionKey, syncKey, turnKey, text, ts, now, cfg, influencedBy = [] }) {
  const clean = stripHandoffMarkers(text);
  const clipped = clipHeadTail(clean, cfg.autoConclusionMaxChars);
  const expiresAt = Math.round(now + cfg.ttlDays * DAY_MS);
  const tags = [AUTO_CONCLUSION_TAG, AUTO_CAPTURE_TAG, host];
  const gate = checkAutoCapture({
    text: clipped,
    kind: "note",
    priority: 4,
    scope: "project",
    ephemeral: true,
    expiresAt,
    tags,
    maxTtlDays: cfg.ttlDays,
  });
  if (!gate.ok) return { ok: false, reason: "gate", gate: gate.code, detail: gate.reason };
  const recTs = Math.min(Number(ts) > 0 ? Number(ts) : now, now);
  const title = firstLine60(clipped);
  let added;
  try {
    added = await mem.add({
      text: clipped,
      title,
      kind: "note",
      priority: 4,
      scope: "project",
      ephemeral: true,
      expiresAt,
      tags,
      source: host,
      ts: recTs,
      dedupeKey: "conv:" + syncKey,
      deferEmbed: true,
    });
  } catch (err) {
    return { ok: false, reason: "write-error", error: shortErr(err) };
  }
  const origin = {
    host,
    sessionKey: originSessionRef(host, sessionKey),
    turnKey,
    viaHandoff: false,
    syncKey,
    capturedAt: now,
    turnTs: recTs,
  };
  if (Array.isArray(influencedBy) && influencedBy.length) origin.influencedBy = [...new Set(influencedBy)].slice(0, 3);
  const id = added && added.record && added.record.id ? added.record.id : added && added.id ? added.id : "";
  if (added && added.skipped) {
    const rec = added.record || null;
    if (rec && (!rec.origin || rec.origin.syncKey !== syncKey)) {
      try {
        await decorateConclusionRecord(mem, id, { origin, updatedAt: now, now });
      } catch {}
    }
    return { ok: true, skippedExisting: true, id };
  }
  try {
    const deco = await decorateConclusionRecord(mem, id, { origin, updatedAt: now, now });
    if (!deco || deco.found === false) return { ok: true, id, decorated: false };
  } catch (err) {
    return { ok: true, id, decorated: false, decorateError: shortErr(err) };
  }
  return { ok: true, id, decorated: true };
}

// ───────────────────────────── 同步主流程 ─────────────────────────────

function emptySkipped() {
  return { quota: 0, stale: 0, echoDuplicate: 0, gate: 0, short: 0, viaHandoff: 0, seen: 0 };
}

function hasJournalFile(dataDir) {
  try {
    return existsSync(journalFilePath(dataDir)) && statSync(journalFilePath(dataDir)).size > 0;
  } catch {
    return false;
  }
}

/**
 * 同步跨 agent 对话结论。
 * @param {{project:string, dataDir?:string, now?:number, force?:boolean, host?:string, trigger?:string, roots?:object|string}} opts
 * @returns {Promise<{ok:boolean,scannedSessions:number,scannedTurns:number,added:number,skipped:object,warnings:string[],addedIds:string[],durationMs:number}>}
 */
export async function syncConversationConclusions(opts = {}) {
  const t0 = Date.now();
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const warnings = [];
  const skipped = emptySkipped();
  const result = {
    ok: true,
    scannedSessions: 0,
    scannedTurns: 0,
    added: 0,
    skipped,
    warnings,
    addedIds: [],
    durationMs: 0,
    viaHandoff: 0,
  };
  const finish = (extra = {}) => {
    result.durationMs = Date.now() - t0;
    result.viaHandoff = skipped.viaHandoff;
    return { ...result, ...extra, warnings: [...warnings] };
  };
  if (!opts.project || typeof opts.project !== "string") {
    warnings.push("project-missing");
    return finish({ ok: false });
  }
  let mem;
  try {
    mem = openMemory({ projectDir: resolve(opts.project), dataDir: opts.dataDir });
  } catch (err) {
    warnings.push("open-memory-error:" + shortErr(err));
    return finish({ ok: false });
  }
  const dataDir = mem.dataDir;
  let cfg;
  try {
    cfg = await readSyncConfig(mem, dataDir, opts.host || "", opts.configOverrides || opts.overrides);
  } catch (err) {
    warnings.push("config-error:" + shortErr(err));
    return finish({ ok: false });
  }
  if (cfg.autoConclusion !== "on") {
    return finish({ disabled: true });
  }
  const rootsRes = resolveRootsForSync({ rootsParam: opts.roots, cfgRoots: cfg.conversationRoots });
  if (rootsRes.disabled) {
    return finish({ isolated: rootsRes.reason === "test-isolation", disabledReaders: true, rootsReason: rootsRes.reason });
  }

  const lock = acquireLock(lockFilePath(dataDir));
  if (!lock.ok) {
    warnings.push(lock.busy ? "lock-busy" : "lock-error:" + (lock.error || ""));
    return finish({ lockBusy: lock.busy === true });
  }
  const dbCache = new Map();
  try {
    const pid = mem.pid;
    const loaded = loadStateFile(dataDir, now, warnings);
    const state = loaded.state;
    const mergedJournal = mergeHandoffJournal(state, dataDir, now);
    if (mergedJournal > 0) warnings.push("handoff-journal-merged:" + mergedJournal);

    // 记忆库记录（只读加载；写入通过 mem.add）
    const recordsAll = await loadRecordsReadOnly(mem);
    const recordsById = new Map();
    for (const r of recordsAll) if (r && typeof r.id === "string") recordsById.set(r.id, r);
    const conclusionsAll = recordsAll.filter((r) => isAutoConclusionRecord(r) && r.scope === "project" && String(r.projectID || "") === String(pid));
    pruneHandoffs(state, recordsById, now);

    // 阶段 A：枚举全部会话元数据 → 仅保留解析到当前项目 pid 的会话
    const metas = await enumerateHostSessions(rootsRes.hosts, warnings);
    const matched = [];
    const identityCache = new Map();
    for (const meta of metas) {
      if (!meta || !meta.projectCwd || !meta.sessionKey) continue;
      let identity = identityCache.get(meta.projectCwd);
      if (!identity) {
        try {
          identity = resolveProjectIdentity(meta.projectCwd, { dataDir });
        } catch {
          identity = null;
        }
        identityCache.set(meta.projectCwd, identity);
      }
      if (!identity || String(identity.pid) !== String(pid)) continue;
      matched.push(meta);
    }
    matched.sort((a, b) => (Number(b.time) || Number(b.mtimeMs) || 0) - (Number(a.time) || Number(a.mtimeMs) || 0));
    const selected = matched.slice(0, READER_LIMITS.maxSessionsPerProject);

    // 无更新快速返回（stale 窗口内且阶段 A 元数据未变化）
    const sessionChanged = (meta) => {
      const sk = state.sessions[meta.host + ":" + meta.sessionKey];
      if (!sk || !sk.cursor) return true;
      if (meta.source === "jsonl") {
        return Number(sk.cursor.size) !== Number(meta.size) || Number(sk.cursor.mtimeMs) !== Number(meta.mtimeMs);
      }
      return String(sk.cursor.dbSig || "") !== String(meta.dbSig || "") || Number(sk.cursor.time || 0) < Number(meta.time || 0);
    };
    const changed = selected.some(sessionChanged);
    const lastSync = Number(state.lastSyncAt) || 0;
    if (!opts.force && !changed && !hasJournalFile(dataDir) && mergedJournal === 0 && lastSync > 0 && now - lastSync < cfg.conversationSyncStaleSec * 1000) {
      resetConversationSyncFailureStreak(dataDir, now);
      return finish({ staleSkipped: true });
    }

    // 阶段 B：仅对项目匹配会话读取最近正文（每项目≤20 会话、每会话≤50 行/10 turn）
    const deadline = t0 + cfg.conversationSyncBudgetMs;
    let budgetExceeded = false;
    const rawTurns = [];
    for (const meta of selected) {
      if (Date.now() > deadline) {
        budgetExceeded = true;
        break;
      }
      const stateKey = meta.host + ":" + meta.sessionKey;
      const prev = state.sessions[stateKey] && state.sessions[stateKey].cursor ? state.sessions[stateKey].cursor : null;
      let read;
      try {
        if (meta.source === "sqlite") {
          const DbCtor = await loadSqlite();
          if (!DbCtor) {
            warnings.push(meta.host + ":node-sqlite-unavailable");
            continue;
          }
          dbCache.DatabaseSync = DbCtor;
          read = readSqliteSessionTurns(meta.host, meta, prev, dbCache);
        } else {
          read = readJsonlSessionTurns(meta.host, meta, prev, null);
        }
      } catch (err) {
        warnings.push(meta.host + ":read-error:" + shortErr(err));
        continue;
      }
      if (read && read.error) {
        warnings.push(meta.host + ":read-error:" + read.error);
        continue;
      }
      if (read && read.missing) {
        warnings.push(meta.host + ":messages-unmapped");
        continue;
      }
      result.scannedSessions++;
      if (read && read.cursor) {
        state.sessions[stateKey] = { cursor: read.cursor, lastSeen: now, host: meta.host };
      } else if (state.sessions[stateKey]) {
        state.sessions[stateKey].lastSeen = now;
      }
      for (const turn of (read && read.turns) || []) {
        rawTurns.push({ ...turn, host: meta.host, sessionKey: meta.sessionKey, stateKey, sessionCwd: meta.projectCwd });
      }
    }
    result.scannedTurns = rawTurns.length;

    // 处理候选：最新优先；指纹去重/配额/时效/viaHandoff/闸门
    const existingForEcho = conclusionsAll
      .filter((r) => !isExpiredRecord(r, now))
      .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
      .slice(0, 50)
      .map((r) => String(r.text || ""));
    const seenKeys = new Set(Object.keys(state.seen || {}));
    for (const rec of conclusionsAll) {
      if (rec && rec.origin && typeof rec.origin.syncKey === "string" && rec.origin.syncKey) seenKeys.add(rec.origin.syncKey);
    }
    const markSeen = (syncKey) => {
      if (!syncKey) return;
      state.seen[syncKey] = now;
      seenKeys.add(syncKey);
    };
    const turnsSorted = rawTurns.slice().sort((a, b) => {
      const dt = (Number(b.assistantTs) || 0) - (Number(a.assistantTs) || 0);
      if (dt) return dt;
      return String(a.syncKey).localeCompare(String(b.syncKey));
    });
    let remaining = Math.max(0, cfg.autoConclusionDailyMax - countAutoConclusionToday(recordsAll, { pid, now }));
    const handoffs = state.handoffs || {};

    for (const turn of turnsSorted) {
      if (Date.now() > deadline) {
        budgetExceeded = true;
        break;
      }
      if (!turn || !turn.syncKey) continue;
      if (seenKeys.has(turn.syncKey)) {
        skipped.seen++;
        continue;
      }
      const rawText = stripHandoffMarkers(turn.assistantText || "");
      if (!rawText || compactLen(rawText) < MIN_WRITE_CHARS || isTrivialText(rawText)) {
        skipped.short++;
        markSeen(turn.syncKey);
        continue;
      }
      const turnTs = Number(turn.assistantTs) > 0 ? Number(turn.assistantTs) : now;
      if (now - turnTs > DAY_MS) {
        skipped.stale++;
        markSeen(turn.syncKey);
        continue;
      }

      // viaHandoff 唯一口径：state.handoffs["host:sessionKey"] 的 injectedAt 限定 assistant 时间戳范围 + handoffIds 内容相似；
      // marker 仅作比对范围补充并同样按内容相似判定（不 blanket 置位）。
      const h = handoffs[turn.stateKey] || null;
      const snapshotList = [];
      if (h && Array.isArray(h.handoffIds) && Number(turn.assistantTs || 0) >= Number(h.injectedAt || 0)) {
        for (const hid of h.handoffIds) {
          const rec = recordsById.get(hid);
          if (rec && isHandoffRecord(rec) && !isExpiredRecord(rec, now)) {
            snapshotList.push({ id: hid, text: clipHeadTail(stripHandoffMarkers(rec.text || ""), HANDOFF_MAX_CHARS) });
          }
        }
      }
      if (turn.hasMarker && Array.isArray(turn.markerSnapshots)) {
        for (const snap of turn.markerSnapshots) snapshotList.push({ id: "", text: clipHeadTail(snap, HANDOFF_MAX_CHARS) });
      }
      let viaHandoff = false;
      const influencedBy = [];
      for (const snap of snapshotList) {
        if (!snap.text) continue;
        const sim = textSimilarity(snap.text, rawText);
        if (sim.jaccard >= SIM_THRESHOLDS.repeatJaccard || sim.containment >= SIM_THRESHOLDS.repeatContainment) {
          viaHandoff = true;
          break;
        }
        if (snap.id && (sim.jaccard >= SIM_THRESHOLDS.partialJaccard || sim.containment >= SIM_THRESHOLDS.partialContainment)) {
          if (!influencedBy.includes(snap.id)) influencedBy.push(snap.id);
        }
      }
      if (viaHandoff) {
        skipped.viaHandoff++;
        markSeen(turn.syncKey);
        continue;
      }

      const clipped = clipHeadTail(rawText, cfg.autoConclusionMaxChars);
      if (findEchoDuplicate(clipped, existingForEcho, 50) >= 0) {
        skipped.echoDuplicate++;
        markSeen(turn.syncKey);
        continue;
      }
      if (remaining <= 0) {
        skipped.quota++;
        continue;
      }
      const written = await writeAutoConclusionRecord(mem, {
        host: turn.host,
        sessionKey: turn.sessionKey,
        syncKey: turn.syncKey,
        turnKey: turn.turnKey,
        text: clipped,
        ts: turnTs,
        now,
        cfg,
        influencedBy,
      });
      if (!written.ok) {
        if (written.reason === "gate") {
          skipped.gate++;
          markSeen(turn.syncKey);
        } else if (written.reason === "write-error") {
          warnings.push("write-error:" + turn.host + ":" + (written.error || ""));
        }
        continue;
      }
      markSeen(turn.syncKey);
      if (written.skippedExisting) continue;
      if (written.decorated === false) warnings.push("decorate-incomplete:" + turn.host);
      result.added++;
      result.addedIds.push(written.id);
      remaining = Math.max(0, remaining - 1);
      existingForEcho.unshift(clipped);
      if (existingForEcho.length > 50) existingForEcho.length = 50;
    }
    if (budgetExceeded) warnings.push("budget-exceeded");

    // 状态剪枝 + 原子写
    pruneState(state, now, cfg.ttlDays * DAY_MS);
    pruneHandoffs(state, recordsById, now);
    state.updatedAt = now;
    state.lastSyncAt = now;
    state.lastResult = {
      added: result.added,
      scannedSessions: result.scannedSessions,
      scannedTurns: result.scannedTurns,
      host: String(opts.host || "").slice(0, 24),
      trigger: String(opts.trigger || "").slice(0, 24),
      skipped: { quota: skipped.quota, stale: skipped.stale, echoDuplicate: skipped.echoDuplicate, gate: skipped.gate, short: skipped.short, viaHandoff: skipped.viaHandoff },
    };
    try {
      writeJsonAtomic(stateFilePath(dataDir), state);
    } catch (err) {
      warnings.push("state-write-error:" + shortErr(err));
    }
    try {
      mem.flush();
    } catch {}
    resetConversationSyncFailureStreak(dataDir, now);
    return finish({ budgetExceeded });
  } catch (err) {
    warnings.push("sync-error:" + shortErr(err));
    return finish({ ok: false });
  } finally {
    for (const entry of dbCache.values()) {
      if (entry && entry.db) {
        try {
          entry.db.close();
        } catch {}
      }
    }
    if (lock && lock.release) lock.release();
  }
}

// ───────────────────────────── handoff 注入状态写入（供集成方/单测） ─────────────────────────────

/**
 * 记录一次实际 handoff 注入：写 state.handoffs["host:sessionKey"]（合并 handoffIds、保留最早 injectedAt、更新 lastPromptHash）。
 * 锁冲突时放弃写状态，改无锁追加 logs/conversation-sync-handoffs.jsonl（下次 sync 持锁合并），不阻塞宿主。
 */
export async function recordHandoffInjection(opts = {}) {
  const host = String(opts.host || "unknown").trim().toLowerCase() || "unknown";
  const sessionKey = String(opts.sessionKey || "").trim();
  if (!sessionKey) return { ok: false, error: "sessionKey-missing" };
  const dataDir = resolve(resolveDataDir(opts.dataDir || undefined));
  const injectedAt = Number.isFinite(Number(opts.injectedAt)) && Number(opts.injectedAt) > 0 ? Number(opts.injectedAt) : Date.now();
  const handoffIds = Array.isArray(opts.handoffIds) ? [...new Set(opts.handoffIds.filter((x) => typeof x === "string" && x))] : [];
  const lastPromptHash = typeof opts.lastPromptHash === "string" ? opts.lastPromptHash : "";
  const lockPath = lockFilePath(dataDir);
  const timeout = Math.max(0, Number(opts.lockTimeoutMs) || 0);
  let lock = acquireLock(lockPath, { timeoutMs: timeout });
  const deadline = Date.now() + timeout;
  while (!lock.ok && lock.busy && Date.now() < deadline) {
    await sleep(5);
    lock = acquireLock(lockPath, { timeoutMs: 0 });
  }
  if (!lock.ok) {
    try {
      mkdirSync(dirname(journalFilePath(dataDir)), { recursive: true });
      appendFileSync(journalFilePath(dataDir), JSON.stringify({ host, sessionKey, injectedAt, handoffIds }) + "\n", "utf8");
    } catch (err) {
      return { ok: false, error: "journal-append-error:" + shortErr(err) };
    }
    return { ok: true, deferred: true, host, sessionKey, handoffIds };
  }
  try {
    const warnings = [];
    const loaded = loadStateFile(dataDir, Date.now(), warnings);
    const state = loaded.state;
    mergeHandoffEntry(state, host, sessionKey, { injectedAt, handoffIds, lastPromptHash });
    state.updatedAt = Date.now();
    writeJsonAtomic(stateFilePath(dataDir), state);
    return { ok: true, deferred: false, host, sessionKey, handoffIds };
  } catch (err) {
    return { ok: false, error: shortErr(err) };
  } finally {
    lock.release();
  }
}

// ───────────────────────────── pickRecentHandoffs（只读挑选） ─────────────────────────────

const QUERY_STOP = new Set([
  "the", "and", "for", "with", "that", "this", "you", "are", "was", "not", "but", "can", "all", "get", "has",
  "的", "了", "吗", "呢", "吧", "啊", "呀", "哦", "嗯", "和", "与", "及", "或", "在", "是", "有", "就", "都",
  "那个", "这个", "一下", "什么", "怎么", "可以", "就是", "不是", "还有", "然后", "如果", "因为", "所以",
  "但是", "以及", "需要", "一个", "已经", "我们", "你的", "刚才", "刚刚", "前面", "之前", "上次", "上一个",
  "继续", "接着", "另一个", "会话", "方案", "问题", "事情", "内容",
]);

/** 从 query 提取实词 token（去触发词/停用词/标点；汉字≥2 或英文数字 token≥1 视为含实词）。 */
function queryTokens(query) {
  const raw = String(query == null ? "" : query).normalize("NFKC").toLowerCase();
  const cleaned = raw.replace(/另一个\s*agent|另一个会话|刚才你|刚才说|刚才|刚刚|前面|之前|上次|上一个|继续|接着/g, " ");
  const pieces = cleaned.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const out = [];
  const push = (t) => {
    const s = String(t || "").trim();
    if (!s || QUERY_STOP.has(s) || out.includes(s)) return;
    out.push(s);
  };
  for (const piece of pieces) {
    const p = piece.replace(/^[的得了吗呢吧]+/, "").replace(/[的得了吗呢吧]+$/, "");
    if (!p) continue;
    if (/^[a-z0-9]+$/i.test(p)) {
      if (p.length >= 2) push(p);
      continue;
    }
    if (/\p{Script=Han}/u.test(p)) {
      if (p.length >= 2) {
        push(p);
        if (p.length > 2) {
          const chars = Array.from(p);
          for (let i = 0; i + 2 <= chars.length; i++) push(chars.slice(i, i + 2).join(""));
        }
      }
    } else if (p.length >= 2) push(p);
  }
  return out;
}

function scoreRecordForQuery(rec, tokens) {
  if (!tokens.length) return 0;
  const hay = (String(rec.title || "") + "\n" + String(rec.text || "")).normalize("NFKC").toLowerCase();
  let score = 0;
  for (const t of tokens) {
    if (!t) continue;
    const isHan = /\p{Script=Han}/u.test(t);
    const weight = isHan ? 1 + Math.min(3, Math.max(0, t.length - 2) * 0.5) : 1.5;
    if (hay.includes(t)) score += weight;
  }
  return score;
}

function refMatchesExcluded(host, originRef, exclude) {
  if (!exclude) return false;
  const ex = String(exclude).trim();
  if (!ex) return false;
  if (originRef && originRef === ex) return true;
  const h = String(host || "").toLowerCase();
  if (originRef && ex === h + ":" + originRef) return true;
  let raw = ex;
  const pref = h + ":";
  if (ex.toLowerCase().startsWith(pref)) raw = ex.slice(pref.length);
  if (originRef && originSessionRef(h, raw) === originRef) return true;
  return false;
}

/**
 * 挑选可注入的近期结论（仅内存挑选，不写任何记忆/状态）。
 * @param {{project:string, dataDir?:string, now?:number, excludeSessionKey?:string, query?:string, max?:number, maxChars?:number}} opts
 * @returns {Promise<Array<{id:string,title:string,text:string,ts:number,host:string,originSession:string}>>}
 */
export async function pickRecentHandoffs(opts = {}) {
  if (!opts.project || typeof opts.project !== "string") return [];
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  let mem;
  try {
    mem = openMemory({ projectDir: resolve(opts.project), dataDir: opts.dataDir });
  } catch {
    return [];
  }
  const dataDir = mem.dataDir;
  let cfg;
  try {
    cfg = await readSyncConfig(mem, dataDir, "", opts.configOverrides || opts.overrides);
  } catch {
    return [];
  }
  if (cfg.autoConclusion !== "on") return [];
  if (cfg.autoConclusionFirstTurn === "off") return [];
  const maxN = opts.max !== undefined ? clampInt(opts.max, cfg.autoConclusionFirstTurnMax, 0, 10) : cfg.autoConclusionFirstTurnMax;
  if (maxN <= 0) return [];
  const maxChars = opts.maxChars !== undefined ? clampInt(opts.maxChars, HANDOFF_MAX_CHARS, 1, 4000) : HANDOFF_MAX_CHARS;

  let records;
  try {
    records = await loadRecordsReadOnly(mem);
  } catch {
    return [];
  }
  const pid = mem.pid;
  const exclude = typeof opts.excludeSessionKey === "string" ? opts.excludeSessionKey.trim() : "";
  const candidates = records.filter((rec) => {
    if (!rec || !isHandoffRecord(rec)) return false;
    if (rec.scope !== "project" || String(rec.projectID || "") !== String(pid)) return false;
    if (rec.disabled === true) return false;
    if (rec.ephemeral === true && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= now) return false;
    const origin = rec.origin && typeof rec.origin === "object" ? rec.origin : {};
    if (origin.viaHandoff === true) return false;
    if (exclude && refMatchesExcluded(rec.source || "", origin.sessionKey || "", exclude)) return false;
    return true;
  });
  const tsOf = (rec) => Number(rec.ts) || Number(rec.origin && rec.origin.turnTs) || Number(rec.updatedAt) || 0;
  const hasInfl = (rec) => (rec.origin && Array.isArray(rec.origin.influencedBy) && rec.origin.influencedBy.length > 0 ? 1 : 0);
  const baseSorted = candidates.slice().sort((a, b) => {
    const ga = hasInfl(a);
    const gb = hasInfl(b);
    if (ga !== gb) return ga - gb;
    return tsOf(b) - tsOf(a);
  });
  const tokens = queryTokens(opts.query || "");
  let ordered = baseSorted;
  if (tokens.length) {
    const scored = baseSorted
      .map((rec, i) => ({ rec, score: scoreRecordForQuery(rec, tokens), i }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.i - b.i);
    if (scored.length) ordered = scored.map((x) => x.rec);
  }
  const out = [];
  let remainingChars = maxChars;
  for (const rec of ordered) {
    if (out.length >= maxN) break;
    if (remainingChars <= 1) break;
    const cleanText = stripHandoffMarkers(rec.text || "");
    const text = clipHeadTail(cleanText, remainingChars);
    if (!text) continue;
    const host = String(rec.source || "").slice(0, 32);
    out.push({
      id: rec.id,
      title: String(rec.title || firstLine60(cleanText)).slice(0, 60),
      text,
      ts: tsOf(rec),
      host,
      originSession: String((rec.origin && rec.origin.sessionKey) || ""),
    });
    remainingChars -= text.length;
  }
  return out;
}

// ───────────────────────────── 测试 helpers 导出 ─────────────────────────────

export const __test = {
  sha256Hex,
  clampInt,
  toMs,
  originSessionRef,
  clipHeadTail,
  firstLine60,
  stripHandoffMarkers,
  parseHandoffMarkers,
  normForFingerprint,
  textSimilarity,
  findEchoDuplicate,
  isEchoMatch,
  isTrivialText,
  normalizeRole,
  extractTexts,
  parseJsonlLine,
  jsonlMetaOf,
  normalizeSyncConfig,
  readSyncConfig,
  rawOptsSetFor,
  stateFilePath,
  lockFilePath,
  journalFilePath,
  emptyState,
  loadStateFile,
  writeJsonAtomic,
  acquireLock,
  mergeHandoffEntry,
  mergeHandoffJournal,
  pruneHandoffs,
  pruneState,
  isExpiredRecord,
  defaultHostRoots,
  resolveRootsForSync,
  rootsFromValue,
  findSqliteDbs,
  findJsonlFiles,
  safeWalkDir,
  inspectSqlite,
  enumerateHostSessions,
  readJsonlMeta,
  readJsonlSessionTurns,
  readSqliteSessionTurns,
  dbSignature,
  assembleTurns,
  loadSqlite,
  loadRecordsReadOnly,
  isAutoConclusionRecord,
  countAutoConclusionToday,
  decorateConclusionRecord,
  writeAutoConclusionRecord,
  queryTokens,
  scoreRecordForQuery,
  refMatchesExcluded,
};
