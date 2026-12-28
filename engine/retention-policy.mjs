// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T409：保留参数（7/30/90/365/永久/关闭可调）+ hostSession 强制 never + ALM 只记录引用/摘要、任何路径不删除宿主会话。
// 保留参数仅影响 ALM 自有记录（goalSupport/taskEvent/handoff/rawSnapshot/audit/confirmedMemory），不缩短宿主自身会话；宿主会话不归 ALM 管理。
// r2 修订：
//  - P2-1 剥离改为允许名单（ALM_ALLOWED_FIELDS + 按 kind 扩展 + summary 截断 200），未列名字段（content/text/prompt/items 等）一律剥离并记入 strippedHostFields；
//  - P2-2 统一保留判定 judgeAlmRecordPurge（按当前策略，对既有记录生效）：days 用 min(有效 rec.expiresAt, storedAt + days*DAY)，forever 保护，off 清理该类记录；
//    expiresAt 非有限数视为无效按 storedAt 重算；storedAt 缺失且无有效 expiresAt 保留并审计；guardAlmPurge 与 executeAlmPurge 共用同一策略窗口（cutoffAt=now-days*DAY）；
//    recordHostSessionReference 增 kind（缺省 taskEvent）并写 kind/storedAt/expiresAt，可入 ALM store 被清理；
//  - P3-1 审计 changes 含每项前后值，hostSession 补全 never 不计入 changed；P3-3 无效/空记录 INVALID_ALM_RECORD；
//  - P3-2 宿主目标匹配按单词边界（sessionSummary 不误拒；session:abc 命中），扫描正则补 session["delete"](、deleteSession?.(、destroy/expire 等形态并按 index 去重。
import { longTermTextSha256 } from "./longterm-memory.mjs";

export const RETENTION_POLICY_SCHEMA = "retention-policy/1";
export const RETENTION_ALLOWED_DAYS = Object.freeze([7, 30, 90, 365]);
export const RETENTION_KEYS = Object.freeze(["goalSupportDays", "taskEventDays", "handoffDays", "rawSnapshotDays", "auditDays", "confirmedMemory"]);
export const RETENTION_KEY_BY_KIND = Object.freeze({ goalSupport: "goalSupportDays", taskEvent: "taskEventDays", handoff: "handoffDays", rawSnapshot: "rawSnapshotDays", audit: "auditDays", confirmedMemory: "confirmedMemory" });
export const RETENTION_KIND_BY_KEY = Object.freeze({ goalSupportDays: "goalSupport", taskEventDays: "taskEvent", handoffDays: "handoff", rawSnapshotDays: "rawSnapshot", auditDays: "audit", confirmedMemory: "confirmedMemory" });
// confirmedMemory 为长期记忆，不允许 off（只能 7/30/90/365/forever）；其余 5 项支持 off（关闭该 ALM 记录类：不再存储新记录、清理时删除既有记录）。
export const RETENTION_OFF_ALLOWED_KEYS = Object.freeze(["goalSupportDays", "taskEventDays", "handoffDays", "rawSnapshotDays", "auditDays"]);
export const HOST_SESSION_POLICY = "never";
export const HOST_SESSION_KEY = "hostSession";
export const DAY_MS = 86400000;
export const SUMMARY_MAX_CHARS = 200;
export const HOST_SESSION_DELETE_ACTIONS = Object.freeze(["delete", "remove", "purge", "clear", "truncate", "wipe", "drop", "destroy", "expire"]);
// 已知宿主正文字段清单（仅作命名参考；剥离以 ALM_ALLOWED_FIELDS 允许名单为准，不在此清单的未知字段同样被剥离）。
export const HOST_CONTENT_FIELDS = Object.freeze(["messages", "transcript", "body", "fullText", "rawSession", "sessionContent", "sessionMessages", "turns", "history"]);
// r2 P2-1 允许名单：仅引用/摘要/少量元数据可进入 ALM 记录；summary 截断 200 并带 summaryTruncated；ref 仅保留 host/sessionId。
export const ALM_ALLOWED_FIELDS = Object.freeze(["id", "taskId", "goalId", "branchId", "actor", "status", "summary", "ref", "at", "createdAt", "updatedAt", "finishedAt"]);
export const ALM_KIND_EXTRA_FIELDS = Object.freeze({
  goalSupport: Object.freeze(["stage", "title"]),
  taskEvent: Object.freeze(["eventType"]),
  handoff: Object.freeze(["fromAgent", "toAgent"]),
  rawSnapshot: Object.freeze(["snapshotId", "hash"]),
  audit: Object.freeze(["auditAction"]),
  confirmedMemory: Object.freeze(["entryId", "scope"]),
});
// 宿主会话目标匹配（单词边界）：命中 host-session / hostSession / host_session / session / sessions / session:abc / 宿主会话；不命中 sessionSummary 等 ALM 自有字段名。
export const HOST_SESSION_TARGET_RE = /(^|[^a-z0-9])(host[-_]?sessions?|sessions?)($|[^a-z0-9])|宿主会话/i;
export const HOST_SESSION_DELETE_FN_NAMES = Object.freeze([
  "deletesession", "removesession", "purgesession", "deletehostsession", "removehostsession", "purgehostsession",
  "destroysession", "destroysessions", "destroyhostsession", "removesessions", "purgesessions",
  "expiresession", "expiresessions", "expirehostsession", "clearsession", "truncatesession",
]);
export const DEFAULT_RETENTION = Object.freeze({ goalSupportDays: 30, taskEventDays: 30, handoffDays: 30, rawSnapshotDays: 7, auditDays: 30, confirmedMemory: "forever", hostSession: "never" });

function isObj(v) {
  return !!(v && typeof v === "object" && !Array.isArray(v));
}
function clone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return { ...v }; }
}
function atOf(now) {
  return Number.isFinite(Number(now)) ? Number(now) : Date.now();
}
function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}
function allowedValues(key) {
  return key === "confirmedMemory" ? [...RETENTION_ALLOWED_DAYS, "forever"] : [...RETENTION_ALLOWED_DAYS, "forever", "off"];
}

/** 校验保留参数：仅 7/30/90/365/forever/off（confirmedMemory 无 off）；hostSession 强制 never；未知键/缺键报错。 */
export function validateRetentionPolicy(retention, { requireAll = true } = {}) {
  const errors = [];
  const codes = [];
  const push = (code, msg) => { codes.push(code); errors.push(msg); };
  if (!isObj(retention)) return { ok: false, code: "INVALID_RETENTION", errors: ["retention 必须是对象"], codes: ["INVALID_RETENTION"], normalized: null };
  for (const key of Object.keys(retention)) {
    if (key === HOST_SESSION_KEY || RETENTION_KEYS.includes(key)) continue;
    push("UNKNOWN_RETENTION_KEY", `未知保留参数键: ${key}`);
  }
  for (const key of RETENTION_KEYS) {
    const allowOff = RETENTION_OFF_ALLOWED_KEYS.includes(key);
    const v = retention[key];
    if (v === undefined) { if (requireAll) push("MISSING_RETENTION_KEY", `缺少保留参数键: ${key}`); continue; }
    if (v === "forever") continue;
    if (v === "off") { if (!allowOff) push("INVALID_RETENTION_VALUE", `retention.${key} 不允许 off（confirmedMemory 只能 7/30/90/365/forever）`); continue; }
    if (typeof v === "number" && Number.isInteger(v) && RETENTION_ALLOWED_DAYS.includes(v)) continue;
    push("INVALID_RETENTION_VALUE", `retention.${key}=${JSON.stringify(v)} 非法：只允许 ${allowedValues(key).join("/")}`);
  }
  if (retention[HOST_SESSION_KEY] !== HOST_SESSION_POLICY) push("HOST_SESSION_MUST_NEVER", `retention.hostSession 必须为 never（ALM 只记录引用/摘要，不删除宿主会话）；收到 ${JSON.stringify(retention[HOST_SESSION_KEY])}`);
  const ok = errors.length === 0;
  return { ok, errors, codes, normalized: ok ? normalizeRetention(retention) : null, hostSession: HOST_SESSION_POLICY };
}

export function normalizeRetention(retention) {
  const out = {};
  for (const key of RETENTION_KEYS) out[key] = retention[key];
  out[HOST_SESSION_KEY] = HOST_SESSION_POLICY;
  return out;
}

/** 强制 hostSession=never（读取/加载 retention 时覆盖，任何来源都不允许删除宿主会话）。 */
export function forceHostSessionNever(retention) {
  const r = isObj(retention) ? { ...retention } : {};
  const forced = r[HOST_SESSION_KEY] !== HOST_SESSION_POLICY;
  r[HOST_SESSION_KEY] = HOST_SESSION_POLICY;
  return { ok: true, retention: r, forced, hostSession: HOST_SESSION_POLICY, hostSessionDeletable: false, note: "hostSession 强制 never：ALM 只记录引用/摘要，不删除宿主会话" };
}

/** 解析单个 ALM 保留项：days→expiresAt=now+days*DAY_MS/store；forever→expiresAt=null/store；off→store=false（不记录）；hostSession 不归 retention 管辖。 */
export function resolveRetention(key, value, { now = Date.now() } = {}) {
  if (key === HOST_SESSION_KEY) return { ok: false, code: "HOST_SESSION_NOT_ALM_RECORD", key, hostSession: HOST_SESSION_POLICY, message: "hostSession 由宿主管理，不参与 ALM 保留期计算/清理" };
  if (!RETENTION_KEYS.includes(key)) return { ok: false, code: "NOT_ALM_RETENTION_KEY", key };
  if (value === "forever") return { ok: true, key, value, mode: "forever", days: null, expiresAt: null, store: true, forever: true, off: false, hostSession: HOST_SESSION_POLICY };
  if (value === "off") {
    if (!RETENTION_OFF_ALLOWED_KEYS.includes(key)) return { ok: false, code: "INVALID_RETENTION_VALUE", key, value };
    return { ok: true, key, value, mode: "off", days: null, expiresAt: null, store: false, forever: false, off: true, hostSession: HOST_SESSION_POLICY };
  }
  if (typeof value === "number" && Number.isInteger(value) && RETENTION_ALLOWED_DAYS.includes(value)) return { ok: true, key, value, mode: "days", days: value, expiresAt: atOf(now) + value * DAY_MS, store: true, forever: false, off: false, hostSession: HOST_SESSION_POLICY };
  return { ok: false, code: "INVALID_RETENTION_VALUE", key, value };
}

/** 更新保留参数：仅 ALM 6 键可调（合法预设）；尝试把 hostSession 改为非 never 一律拒绝；返回变更与前后的值 + 审计（不改入参）。 */
export function updateRetentionPolicy(current, patch = {}, { actor = "user", now = Date.now() } = {}) {
  if (!isObj(current)) return { ok: false, code: "INVALID_RETENTION", applied: false, errors: ["current 必须是对象"], retention: current };
  if (!isObj(patch)) return { ok: false, code: "INVALID_PATCH", applied: false, errors: ["patch 必须是对象"], retention: current };
  if (hasOwn(patch, HOST_SESSION_KEY) && patch[HOST_SESSION_KEY] !== HOST_SESSION_POLICY) {
    return { ok: false, code: "HOST_SESSION_MUST_NEVER", applied: false, hostSession: HOST_SESSION_POLICY, message: "hostSession 强制 never：任何配置不得改为删除宿主会话", attempted: patch[HOST_SESSION_KEY], retention: current };
  }
  for (const k of Object.keys(patch)) {
    if (k === HOST_SESSION_KEY || RETENTION_KEYS.includes(k)) continue;
    return { ok: false, code: "UNKNOWN_RETENTION_KEY", applied: false, key: k, retention: current };
  }
  const next = { ...current };
  for (const k of RETENTION_KEYS) if (hasOwn(patch, k)) next[k] = patch[k];
  next[HOST_SESSION_KEY] = HOST_SESSION_POLICY;
  const v = validateRetentionPolicy(next, { requireAll: true });
  if (!v.ok) return { ok: false, code: v.codes[0] || "INVALID_RETENTION", applied: false, errors: v.errors, codes: v.codes, retention: current };
  // r2 P3-1：changed 仅列真实变化的 ALM 6 键（hostSession 补全 never 不计入变更）；audit.changes 记每项前后值。
  const changed = RETENTION_KEYS.filter((k) => current[k] !== v.normalized[k]);
  const changes = changed.map((k) => ({ key: k, from: hasOwn(current, k) ? current[k] : null, to: v.normalized[k] }));
  const hostSessionCompleted = current[HOST_SESSION_KEY] !== HOST_SESSION_POLICY;
  return {
    ok: true, applied: true, changed, changes, hostSessionCompleted, retention: clone(v.normalized), before: clone(current), after: clone(v.normalized),
    audit: { event: "retention.updated", schema: RETENTION_POLICY_SCHEMA, actor: String(actor || "user"), at: atOf(now), changed, changes, hostSessionCompleted, hostSession: HOST_SESSION_POLICY, almsOnly: true, hostSessionDeleted: false },
  };
}

/** 保留参数摘要：每项可调值与模式；hostSession=never、hostSessionDeletable=false、almOnly=true。 */
export function retentionSummary(retention) {
  const v = validateRetentionPolicy(retention, { requireAll: true });
  if (!v.ok) return { ok: false, code: v.codes[0], errors: v.errors };
  const items = RETENTION_KEYS.map((key) => {
    const value = v.normalized[key];
    const r = resolveRetention(key, value);
    return { key, kind: RETENTION_KIND_BY_KEY[key], value, mode: r.mode, days: r.days, store: r.store, forever: r.forever, off: r.off, adjustable: true, options: allowedValues(key) };
  });
  return { ok: true, schema: RETENTION_POLICY_SCHEMA, hostSession: HOST_SESSION_POLICY, hostSessionDeletable: false, almOnly: true, hostSessionNote: "hostSession=never：ALM 只记录引用/摘要，不删除宿主会话；保留参数仅影响 ALM 记录，不缩短宿主自身会话", allowedDays: [...RETENTION_ALLOWED_DAYS], items };
}

function makeAlmRecord(record, { kind, key, r, now }) {
  if (!r.store) return null;
  const rec = isObj(record) ? record : {};
  const allowed = new Set([...ALM_ALLOWED_FIELDS, ...(ALM_KIND_EXTRA_FIELDS[kind] || [])]);
  const stripped = [];
  const out = {};
  const generated = ["kind", "almOnly", "refOnly", "strippedHostFields", "retention", "summaryTruncated", "storedAt", "expiresAt"];
  for (const k of Object.keys(rec)) {
    if (generated.includes(k)) continue;
    if (k === "summary" || k === "ref") continue;
    // r2 P2-1 允许名单：不在允许名单的字段（含 content/text/prompt/items/未知字段与已知正文字段）一律剥离。
    if (!allowed.has(k)) { stripped.push(k); continue; }
    out[k] = clone(rec[k]);
  }
  out.kind = kind;
  out.almOnly = true;
  out.refOnly = true;
  out.ref = isObj(rec.ref) ? { host: String(rec.ref.host || ""), sessionId: String(rec.ref.sessionId || "") } : { host: String(rec.host || ""), sessionId: String(rec.sessionId || "") };
  const rawSummary = rec.summary == null ? "" : (typeof rec.summary === "string" ? rec.summary : String(rec.summary));
  out.summary = rawSummary.slice(0, SUMMARY_MAX_CHARS);
  out.summaryTruncated = rawSummary.length > SUMMARY_MAX_CHARS;
  out.strippedHostFields = stripped;
  const at = atOf(now);
  out.storedAt = at;
  out.expiresAt = r.expiresAt;
  out.retention = { schema: RETENTION_POLICY_SCHEMA, key, mode: r.mode, days: r.days, forever: r.forever, off: false, storedAt: at, expiresAt: r.expiresAt, hostSession: HOST_SESSION_POLICY };
  return out;
}

/** 按保留参数生成 ALM 记录（r2：允许名单只留 id/ref/summary(截 200)/时间戳/少量元数据；其它字段全部剥离；off→不存储；无效/空记录 INVALID_ALM_RECORD；不改入参、不触碰/不缩短宿主自身会话）。 */
export function applyRetentionToAlmRecord(record = {}, { kind = "taskEvent", retention, now = Date.now() } = {}) {
  const key = RETENTION_KEY_BY_KIND[kind];
  if (!key) return { ok: false, code: "UNKNOWN_ALM_RECORD_KIND", kind, store: false, record: null, hostSessionDeleted: false };
  const policy = isObj(retention) ? retention : DEFAULT_RETENTION;
  if (hasOwn(policy, HOST_SESSION_KEY) && policy[HOST_SESSION_KEY] !== HOST_SESSION_POLICY) return { ok: false, code: "HOST_SESSION_MUST_NEVER", store: false, record: null, hostSessionDeleted: false };
  if (!isObj(record)) return { ok: false, code: "INVALID_ALM_RECORD", kind, store: false, record: null, hostSessionDeleted: false, message: "ALM 记录必须是对象（拒绝 null/数组/原始值）" };
  const refSrc = isObj(record.ref) ? record.ref : record;
  const refSid = String(refSrc.sessionId == null ? "" : refSrc.sessionId);
  const refHost = String(refSrc.host == null ? "" : refSrc.host);
  const hasId = record.id != null && String(record.id).length > 0;
  if (!refSid && !refHost && !hasId) return { ok: false, code: "INVALID_ALM_RECORD", kind, store: false, record: null, hostSessionDeleted: false, message: "ALM 记录缺少引用（ref.sessionId/host）或 id" };
  const keyVal = policy[key] === undefined ? DEFAULT_RETENTION[key] : policy[key];
  const r = resolveRetention(key, keyVal, { now });
  if (!r.ok) return { ok: false, code: r.code, store: false, key, value: keyVal, record: null, hostSessionDeleted: false };
  const rec = makeAlmRecord(record, { kind, key, r, now });
  return { ok: true, store: r.store, kind, key, mode: r.mode, days: r.days, forever: r.forever, off: r.off, expiresAt: r.expiresAt, record: rec, refOnly: true, hostSessionDeleted: false, hostSession: HOST_SESSION_POLICY, strippedFields: rec ? rec.strippedHostFields : [], summaryTruncated: rec ? rec.summaryTruncated : false, note: "保留参数仅作用于 ALM 记录；宿主会话由宿主管理，不删除、不缩短" };
}

/** ALM 记录宿主会话引用+摘要（只记录引用/摘要；r2：kind 缺省 taskEvent，写 kind/storedAt/expiresAt 可入 ALM store 被清理；off→store=false 不记录；不删除宿主会话）。 */
export function recordHostSessionReference({ host = "", sessionId = "", summary = "", kind = "taskEvent" } = {}, { retention, now = Date.now() } = {}) {
  const policy = isObj(retention) ? retention : DEFAULT_RETENTION;
  if (hasOwn(policy, HOST_SESSION_KEY) && policy[HOST_SESSION_KEY] !== HOST_SESSION_POLICY) return { ok: false, code: "HOST_SESSION_MUST_NEVER", recorded: false, store: false, deleted: false, hostSessionDeleted: false };
  const id = String(sessionId || "");
  if (!id) return { ok: false, code: "INVALID_SESSION_REF", recorded: false, store: false, deleted: false, hostSessionDeleted: false };
  const at = atOf(now);
  const k = String(kind || "taskEvent");
  const key = RETENTION_KEY_BY_KIND[k];
  if (!key) return { ok: false, code: "UNKNOWN_ALM_RECORD_KIND", kind: k, recorded: false, store: false, deleted: false, hostSessionDeleted: false };
  const val = policy[key] === undefined ? DEFAULT_RETENTION[key] : policy[key];
  const r = resolveRetention(key, val, { now: at });
  if (!r.ok) return { ok: false, code: r.code, recorded: false, store: false, key, value: val, deleted: false, hostSessionDeleted: false };
  const ref = { host: String(host || ""), sessionId: id };
  const raw = String(summary == null ? "" : summary);
  const refId = "ref-" + longTermTextSha256([ref.host, ref.sessionId].join("|")).slice(0, 16);
  const base = { ref, refId, refOnly: true, summary: raw.slice(0, SUMMARY_MAX_CHARS), summaryTruncated: raw.length > SUMMARY_MAX_CHARS, recordedAt: at, deleted: false, hostSessionDeleted: false, kind: k, key, mode: r.mode, days: r.days, forever: r.forever, off: r.off, expiresAt: r.expiresAt, storedAt: at };
  if (r.off) return { ok: true, ...base, store: false, recorded: false, record: null, retention: { schema: RETENTION_POLICY_SCHEMA, key, kind: k, mode: "off", days: null, forever: false, off: true, storedAt: at, expiresAt: null, hostSession: HOST_SESSION_POLICY, note: "retention=off：不记录该类 ALM 记录；宿主会话由宿主管理，ALM 不删除" }, note: "retention=off：不入 ALM store" };
  const retentionMeta = { schema: RETENTION_POLICY_SCHEMA, key, kind: k, mode: r.mode, days: r.days, forever: r.forever, off: false, storedAt: at, expiresAt: r.expiresAt, hostSession: HOST_SESSION_POLICY, note: "ALM 仅记录引用/摘要；宿主会话由宿主管理，ALM 不删除" };
  const record = { id: refId, refId, kind: k, ref, summary: base.summary, summaryTruncated: base.summaryTruncated, almOnly: true, refOnly: true, strippedHostFields: [], storedAt: at, expiresAt: r.expiresAt, retention: retentionMeta };
  return { ok: true, ...base, store: true, recorded: true, record, retention: retentionMeta, note: "ALM 仅记录引用/摘要；宿主会话由宿主管理，ALM 不删除" };
}

function fnIsSessionDelete(fnName) {
  const f = String(fnName || "").toLowerCase().replace(/[?.()]/g, "");
  return HOST_SESSION_DELETE_FN_NAMES.includes(f);
}

/** 宿主会话删除守卫：任何针对宿主会话的删除/清除/截断请求恒拒（hostSession=never），写审计；单词边界匹配不误拒 sessionSummary。 */
export function guardHostSessionDeletion(op = {}) {
  const o = isObj(op) ? op : {};
  const action = String(o.action || o.op || o.fn || "").toLowerCase();
  const target = String(o.target || o.scope || o.resource || o.kind || o.table || o.name || "").toLowerCase();
  const fnName = String(o.fn || o.op || "");
  const resource = String(o.resource || o.kind || "").toLowerCase();
  const attemptsSession = o.hostSession === true || resource === "host-session" || resource === "hostsession" || resource === "host_session"
    || HOST_SESSION_TARGET_RE.test(target)
    || HOST_SESSION_TARGET_RE.test(action)
    || fnIsSessionDelete(fnName);
  if (attemptsSession) {
    const audit = { event: "host.session.delete.blocked", schema: RETENTION_POLICY_SCHEMA, action, target: target || "host-session", host: String(o.host || ""), sessionId: String(o.sessionId || ""), at: atOf(o.now), reason: "hostSession=never：ALM 只记录引用/摘要，任何路径不删除宿主会话", applied: false };
    return { ok: false, code: "HOST_SESSION_DELETE_FORBIDDEN", applied: false, blocked: true, hostSessionDeleted: false, audit };
  }
  return { ok: true, applied: false, blocked: false, hostSessionDeleted: false, reason: "非宿主会话目标：未执行任何宿主删除" };
}

/** 占位拒绝 API：ALM 不提供删除宿主会话能力（任何调用恒拒）。 */
export function deleteHostSession() {
  return { ok: false, code: "HOST_SESSION_DELETE_FORBIDDEN", applied: false, hostSessionDeleted: false, message: "hostSession=never：ALM 任何路径不删除宿主会话（仅可记录引用/摘要）" };
}

function hostBoundaryCheck(request = {}, { retention, now = Date.now() } = {}) {
  const policy = isObj(retention) ? retention : DEFAULT_RETENTION;
  if (hasOwn(policy, HOST_SESSION_KEY) && policy[HOST_SESSION_KEY] !== HOST_SESSION_POLICY) return { ok: false, code: "HOST_SESSION_MUST_NEVER", applied: false, hostTouched: false, hostSessionDeleted: false };
  const req = isObj(request) ? request : {};
  const targets = [];
  if (req.target != null) targets.push(String(req.target));
  if (req.table != null) targets.push(String(req.table));
  if (req.kind != null) targets.push(String(req.kind));
  if (req.scope != null) targets.push(String(req.scope));
  if (Array.isArray(req.keys)) targets.push(...req.keys.map((x) => String(x)));
  const hostHit = req.hostSession === true || targets.some((x) => HOST_SESSION_TARGET_RE.test(x));
  if (hostHit) {
    const audit = { event: "alm.purge.host_session_blocked", schema: RETENTION_POLICY_SCHEMA, request: { target: req.target == null ? "" : String(req.target), scope: req.scope == null ? "" : String(req.scope), keys: Array.isArray(req.keys) ? req.keys.map(String) : [] }, at: atOf(now), reason: "ALM 清理范围仅限 ALM 自有记录；宿主会话不归 ALM 管理、任何路径不删除" };
    return { ok: false, code: "HOST_SESSION_BOUNDARY", applied: false, hostTouched: false, hostSessionDeleted: false, audit };
  }
  return { ok: true };
}

function policyModeFor(kind, { retention, now }) {
  const key = RETENTION_KEY_BY_KIND[kind];
  if (!key) return { ok: false, code: "UNKNOWN_ALM_RECORD_KIND", kind };
  const policy = isObj(retention) ? retention : DEFAULT_RETENTION;
  if (hasOwn(policy, HOST_SESSION_KEY) && policy[HOST_SESSION_KEY] !== HOST_SESSION_POLICY) return { ok: false, code: "HOST_SESSION_MUST_NEVER", kind, key };
  const val = policy[key] === undefined ? DEFAULT_RETENTION[key] : policy[key];
  const r = resolveRetention(key, val, { now });
  if (!r.ok) return { ok: false, code: r.code, kind, key, value: val };
  return { ok: true, kind, key, value: val, mode: r.mode, days: r.days, forever: r.forever, off: r.off };
}

function storedAtOf(rec) {
  const meta = isObj(rec.retention) ? rec.retention : {};
  const cands = [meta.storedAt, rec.storedAt, rec.createdAt, rec.updatedAt, rec.recordedAt, rec.at];
  for (const c of cands) {
    if (c === undefined || c === null || c === "") continue;
    const n = Number(c);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function finiteExpiresAtOf(rec) {
  const c = rec.expiresAt;
  if (c === undefined || c === null || c === "" || typeof c === "boolean") return null;
  const n = Number(c);
  return Number.isFinite(n) ? n : null;
}

/** 统一保留判定（r2 P2-2；guardAlmPurge 与 executeAlmPurge 共用同一当前策略窗口）：
 *  - days：effectiveExpiresAt = min(有效 rec.expiresAt, storedAt + days*DAY_MS)；now >= effective → remove；storedAt 缺失但有有效 expiresAt 按其判定；均缺失 → keep(missing-storedAt)+审计；expiresAt 非有限数无效，按 storedAt 重算；
 *  - forever：keep(retention-forever) 保护；off：remove(retention-off)（关闭该类记录清既有）；未知 kind/非法策略：keep。 */
export function judgeAlmRecordPurge(rec, { retention, now = Date.now() } = {}) {
  const at = atOf(now);
  const r = isObj(rec) ? rec : null;
  const kind = r && r.kind != null ? String(r.kind) : "";
  const pm = policyModeFor(kind, { retention, now: at });
  if (!kind || !pm.ok) {
    return { action: "keep", reason: !kind ? "unknown-kind" : pm.code, kind, key: pm["key"] || null, policyMode: null, days: null, storedAt: null, expiresAtValid: false, effectiveExpiresAt: null, policyExpiresAt: null, at };
  }
  const storedAt = storedAtOf(r);
  const exNum = finiteExpiresAtOf(r);
  const expiresAtValid = exNum !== null;
  const base = { kind, key: pm["key"], policyMode: pm.mode, days: pm.days === undefined ? null : pm.days, storedAt, expiresAtValid, at };
  if (pm.forever) return { ...base, action: "keep", reason: "retention-forever", protected: true, effectiveExpiresAt: null, policyExpiresAt: null };
  if (pm.off) return { ...base, action: "remove", reason: "retention-off", effectiveExpiresAt: at, policyExpiresAt: null };
  const DAY = pm.days * DAY_MS;
  if (storedAt === null) {
    if (expiresAtValid) {
      const remove = at >= exNum;
      return { ...base, action: remove ? "remove" : "keep", reason: remove ? "expires-elapsed" : "within-retention", effectiveExpiresAt: exNum, policyExpiresAt: null, fallback: "expiresAt-without-storedAt" };
    }
    return { ...base, action: "keep", reason: "missing-storedAt", effectiveExpiresAt: null, policyExpiresAt: null, audit: true };
  }
  const policyExpiresAt = storedAt + DAY;
  const effectiveExpiresAt = expiresAtValid ? Math.min(exNum, policyExpiresAt) : policyExpiresAt;
  const remove = at >= effectiveExpiresAt;
  const byOldExpiry = expiresAtValid && exNum <= policyExpiresAt;
  return { ...base, action: remove ? "remove" : "keep", reason: remove ? (byOldExpiry ? "expires-elapsed" : "policy-window-elapsed") : "within-retention", effectiveExpiresAt, policyExpiresAt, expiresAtIgnored: !expiresAtValid && r.expiresAt !== undefined && r.expiresAt !== null };
}

/** ALM 清理守卫：拒绝任何触及宿主会话的目标（HOST_SESSION_BOUNDARY）；forever→保护；off→可清（关闭）；days→按当前策略窗口（cutoffAt=now-days*DAY，与 judgeAlmRecordPurge 同一公式 keep 窗口）。 */
export function guardAlmPurge(request = {}, { retention, now = Date.now() } = {}) {
  const hb = hostBoundaryCheck(request, { retention, now });
  if (!hb.ok) return hb;
  const policy = isObj(retention) ? retention : DEFAULT_RETENTION;
  const req = isObj(request) ? request : {};
  const kind = String(req.kind || req.recordKind || "taskEvent");
  const at = atOf(now);
  const pm = policyModeFor(kind, { retention: policy, now: at });
  if (!pm.ok) return { ok: false, code: pm.code, kind, key: pm["key"] || null, applied: false, hostTouched: false };
  if (pm.forever) return { ok: false, code: "RETENTION_FOREVER_PROTECTED", applied: false, scope: "alm-only", target: "alm-record", kind, key: pm["key"], mode: pm.mode, hostTouched: false, hostSessionDeletes: 0, judge: "judgeAlmRecordPurge" };
  if (pm.off) return { ok: true, applied: true, purge: true, reason: "retention-off", scope: "alm-only", target: "alm-record", kind, key: pm["key"], mode: pm.mode, hostTouched: false, hostSessionDeletes: 0, judge: "judgeAlmRecordPurge", note: "关闭该类 ALM 记录：新记录不再存储（apply store=false），既有记录清理时删除" };
  const windowMs = pm.days * DAY_MS;
  return { ok: true, applied: true, purge: true, reason: "retention-window", scope: "alm-only", target: "alm-record", kind, key: pm["key"], mode: pm.mode, days: pm.days, windowMs, cutoffAt: at - windowMs, hostTouched: false, hostSessionDeletes: 0, judge: "judgeAlmRecordPurge" };
}

/** 执行 ALM 清理（r2 P2-2）：仅处理 ALM 自有 store.records（结构上不接收宿主会话 store）；逐条按 judgeAlmRecordPurge 以当前策略判定（days→min(有效期, storedAt+days) 对既有记录生效；forever 保护；off 删除；audit.judgments 留审计）。 */
export function executeAlmPurge(almStore, { retention, now = Date.now(), request = {} } = {}) {
  if (!almStore || !Array.isArray(almStore.records)) return { ok: false, code: "INVALID_ALM_STORE", hostTouched: false, hostSessionDeletes: 0 };
  const hb = hostBoundaryCheck(request, { retention, now });
  if (!hb.ok) return { ...hb, removed: [], kept: [], removedCount: 0, keptCount: almStore.records.length, hostTouched: false, hostSessionDeletes: 0 };
  const at = atOf(now);
  const removed = [];
  const keep = [];
  const judgments = [];
  for (const rec of almStore.records) {
    const j = judgeAlmRecordPurge(rec, { retention, now: at });
    const rid = (rec && (rec.id || rec.refId)) || "";
    judgments.push({ id: rid, kind: j.kind || "", action: j.action, reason: j.reason, key: j["key"] || null, policyMode: j.policyMode, storedAt: j.storedAt == null ? null : j.storedAt, effectiveExpiresAt: j.effectiveExpiresAt == null ? null : j.effectiveExpiresAt, expiresAtValid: j.expiresAtValid === true });
    if (j.action === "remove") removed.push({ id: rid, kind: j.kind || "" });
    else keep.push(rec);
  }
  almStore.records = keep;
  return {
    ok: true, applied: removed.length > 0, scope: "alm-only", target: "alm-record", removed: removed.map((x) => x.id), removedCount: removed.length, kept: keep.map((r) => (r && (r.id || r.refId)) || ""), keptCount: keep.length,
    hostTouched: false, hostSessionDeletes: 0, hostSessionDeleted: false,
    audit: { event: "alm.purge.executed", schema: RETENTION_POLICY_SCHEMA, at, removed: removed.map((x) => x.id), kept: keep.map((r) => (r && (r.id || r.refId)) || ""), scope: "alm-only", target: "alm-record", policyApplied: "current", judgments, hostTouched: false, hostSessionDeleted: false },
  };
}

/** 扫描前剥离注释（等长空格替换，保留 index 与字符串字面量；避免注释里的示例字面被当成调用）。 */
function stripCommentsForScan(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  let mode = "code";
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (mode === "code") {
      if (c === "/" && d === "/") { mode = "line"; out += "  "; i += 2; continue; }
      if (c === "/" && d === "*") { mode = "block"; out += "  "; i += 2; continue; }
      if (c === "'") { mode = "sq"; out += c; i++; continue; }
      if (c === '"') { mode = "dq"; out += c; i++; continue; }
      if (c === "`") { mode = "tpl"; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (mode === "line") { if (c === "\n") { mode = "code"; out += c; } else out += " "; i++; continue; }
    if (mode === "block") { if (c === "*" && d === "/") { mode = "code"; out += "  "; i += 2; } else { out += c === "\n" ? c : " "; i++; } continue; }
    out += c;
    if (c === "\\" && i + 1 < n) { out += text[i + 1]; i += 2; continue; }
    if ((mode === "sq" && c === "'") || (mode === "dq" && c === '"') || (mode === "tpl" && c === "`")) mode = "code";
    i++;
  }
  return out;
}

/** 代码扫描：在源码文本（剥离注释后）中查找宿主会话删除调用形态（含 session["delete"](、session.delete(、deleteSession(、deleteSession?.(、destroySession(、expireSession( 等；命中按 index 去重）。 */
export function scanHostSessionDeleteCalls(sourceText, { file = "" } = {}) {
  const rawText = String(sourceText == null ? "" : sourceText);
  const text = stripCommentsForScan(rawText);
  const patterns = [
    /session\s*\.\s*delete\s*\(/gi,
    /sessions\s*\.\s*delete\s*\(/gi,
    /sessions?\s*\[\s*["']delete["']\s*\]\s*\(/gi,
    /\b(?:delete|remove|purge|destroy|expire|clear|truncate)(?:host)?sessions?\s*\??\.?\s*\(/gi,
  ];
  const hits = [];
  const seen = new Set();
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      if (seen.has(m.index)) continue;
      seen.add(m.index);
      hits.push({ index: m.index, match: m[0] });
    }
  }
  return { file, ok: hits.length === 0, hits, scannedChars: text.length };
}
