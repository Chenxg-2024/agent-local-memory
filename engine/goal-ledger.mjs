// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T405：并行任务账本（master/worker、fork/join）；事件追加含幂等键（重复事件不双写）与 revision 单调（可选 expectedRevision 乐观并发）；
// join 策略 all/any/quorum（默认 all；策略仅在 parallel[].policy/quorum 字段，拓扑不变）；事件可审计；fence（cancel_requested）后拒绝非终态事件。
// r2（GLM P2-1/P3）：授权校验集中在 appendLedgerEvent（master 专属类型 + 非 master 只能写自己分支 + 授权入口可代写；worker id 格式强制 worker:<id>）；
// 幂等去重仅认显式 idempotencyKey/eventId（生产方必给 key；自动键仅作审计记录，不参与去重）；fence canceled 为终态（不可回退、canceled 前须 requested）；fork 前禁止评估 join。
// r3（GLM P2-1/P3-1）：授权校验先于幂等查找；幂等命中须 type+branchId 一致，否则 IDEMPOTENCY_KEY_CONFLICT + 审计（防跨类型/跨分支抢占 fork/fence/join 键）；assignWorker 幂等键含 revision（同 worker 重派不撞键）。
// T407 前置（GLM T405 r3 P3 / T406 r2 P3）：actor 必传（去 append/submit 默认 actor）；保留键前缀非授权 actor 用即拒（RESERVED_IDEMPOTENCY_KEY）+ clearIdempotencyKey 授权清除审计；
// eventId 命中比对 type/branchId、自动 eventId 哈希含 type/branchId；T407 租约事件（branch.lease.acquired/renewed/expired/released、branch.takeover、branch.reassigned）与终态自动释放租约。
// 可信入参说明：actor 由调用方传入、账本层只做角色/归属校验；T407/T408 接入传输层时必须由入口推导 actor（不得直接信任外部自报）。
import { longTermTextSha256 } from "./longterm-memory.mjs";

export const LEDGER_SCHEMA = "goal-ledger/1";
export const JOIN_POLICIES = Object.freeze(["all", "any", "quorum"]);
export const DEFAULT_BRANCHES = Object.freeze(["b1", "b2", "b3"]);
export const LEDGER_META_PREFIX = "meta:goal:ledger:";
export const EVENT_TYPES = Object.freeze([
  "ledger.fork", "ledger.policy.updated", "branch.assigned", "branch.started", "branch.progress", "branch.result", "branch.failed", "branch.canceled",
  "master.note", "join.evaluated", "join.joined", "join.unsatisfied", "goal.cancel.requested", "goal.cancel.finalized", "goal.canceled",
  "branch.lease.acquired", "branch.lease.renewed", "branch.lease.expired", "branch.lease.released", "branch.takeover", "branch.reassigned", "branch.retried", "ledger.idempotency.cleared",
]);
export const LEDGER_FENCED_ALLOWED = Object.freeze(["branch.canceled", "goal.cancel.requested", "goal.cancel.finalized", "goal.canceled", "join.evaluated", "join.joined", "join.unsatisfied", "master.note"]);
// master 专属事件类型（仅 master 或用户授权通道可写；直接 appendLedgerEvent 也受同样约束）。
export const MASTER_ONLY_EVENTS = Object.freeze(["ledger.fork", "ledger.policy.updated", "goal.cancel.requested", "goal.cancel.finalized", "goal.canceled", "ledger.idempotency.cleared", "branch.lease.expired", "branch.takeover", "branch.reassigned", "branch.retried"]);
export const LEASE_HEARTBEAT_MS = 5000;
export const LEASE_TIMEOUT_MS = 30000;
// 保留键前缀（仅授权通道：fork/fence/join/assign/policy/clear/master 租约接管与过期；实际清单见 RESERVED_IDEMPOTENCY_PREFIXES = fork:/ledger-cancel:/join:/assign:/policy:/clear:/lease-exp:/takeover:/reassign:）；worker 自身租约事件键（lease-acq:/renew:/release:）不在保留集，受分支归属与租约状态校验约束。
export const RESERVED_IDEMPOTENCY_PREFIXES = Object.freeze(["fork:", "ledger-cancel:", "join:", "assign:", "policy:", "clear:", "lease-exp:", "takeover:", "reassign:", "cancel-final:", "cancel-meta:", "escalate:", "retry:", "force-cancel:"]);
export const WORKER_ID_RE = /^worker:[a-z0-9_.-]+$/i;
export const LEDGER_AUTH_ACTOR_RE = /^(master|owner|cli:user|gui:user|user:[a-z0-9_.-]+)$/i;
export function isLedgerAuthorizedActor(actor, master = "master") {
  const a = String(actor == null ? "" : actor).trim();
  if (!a) return false;
  if (a === String(master || "master")) return true;
  return LEDGER_AUTH_ACTOR_RE.test(a);
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function clone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return { ...v }; }
}
function isLedger(state) {
  return !!(state && typeof state === "object" && state.schema === LEDGER_SCHEMA && typeof state.goalId === "string" && state.goalId && Array.isArray(state.events) && state.branches && typeof state.branches === "object" && state.parallel && typeof state.parallel === "object");
}
function hashHex(parts, len = 16) {
  return longTermTextSha256(parts.join("|")).slice(0, len);
}
function validQuorum(policy, quorum, branchCount) {
  if (policy !== "quorum") return { ok: true, quorum: null };
  const q = Number(quorum);
  if (!Number.isInteger(q) || q < 1 || q > branchCount) return { ok: false, code: "INVALID_QUORUM", message: "quorum 策略需要 1..分支数 的整数 quorum" };
  return { ok: true, quorum: q };
}

/** 创建并行任务账本（master/worker、fork→branches→join→exit 拓扑固定三分支）；初始 revision=0。 */
export function createParallelLedger({ goalId, branches = DEFAULT_BRANCHES, policy = "all", quorum = null, master = "master", now = Date.now() } = {}) {
  const gid = String(goalId == null ? "" : goalId).trim();
  if (!gid) return { ok: false, code: "INVALID_GOAL_ID" };
  const list = (Array.isArray(branches) ? branches : []).map((b) => String(b || "").trim()).filter(Boolean);
  if (!list.length || list.length > 8) return { ok: false, code: "INVALID_BRANCHES", message: "branches 须为 1..8 个非空分支 id" };
  if (new Set(list).size !== list.length) return { ok: false, code: "DUPLICATE_BRANCH", message: "branches 不可重复" };
  const pol = String(policy || "all").toLowerCase();
  if (!JOIN_POLICIES.includes(pol)) return { ok: false, code: "INVALID_POLICY", allowed: [...JOIN_POLICIES] };
  const q = validQuorum(pol, quorum, list.length);
  if (!q.ok) return q;
  const branchMap = {};
  for (const b of list) {
    branchMap[b] = { id: b, status: "pending", worker: "worker:" + b, assignedAt: null, startedAt: null, finishedAt: null, result: null, failure: null, progressCount: 0, lease: null, takeoverCount: 0, reassignCount: 0 };
  }
  const topology = { entry: "master", forkOut: [...list], branches: [...list], join: "join", joinIn: [...list], exit: "exit", shape: "fork->branches->join->exit" };
  const state = {
    schema: LEDGER_SCHEMA,
    goalId: gid,
    master: String(master || "master"),
    revision: 0,
    topology,
    parallel: { policy: pol, quorum: q.quorum },
    branches: branchMap,
    events: [],
    idempotency: {},
    fork: { done: false, at: null, actor: "" },
    join: { status: "pending", policy: pol, quorum: q.quorum, satisfied: false, at: null, winners: [], evaluatedSig: "" },
    exit: { reached: false, at: null },
    fence: null,
    audit: [],
    createdAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
  };
  return { ok: true, state, topology, branches: list, policy: pol, quorum: q.quorum };
}

/** 事件追加（纯函数）：幂等键去重不双写；revision 单调（每次+1）；可选 expectedRevision 乐观并发；fence 后拒绝非终态事件并审计。 */
export function appendLedgerEvent(state, event = {}, { now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const ev = event && typeof event === "object" ? event : {};
  const type = String(ev.type || "").trim();
  if (!EVENT_TYPES.includes(type)) return { ok: false, code: "INVALID_EVENT_TYPE", type, allowed: [...EVENT_TYPES] };
  const branchId = String(ev.branchId || "").trim();
  if (branchId && !has(state.branches, branchId)) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = Number.isFinite(Number(ev.at)) ? Number(ev.at) : (Number.isFinite(Number(now)) ? Number(now) : Date.now());
  const payload = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
  // T407 前置：actor 必传（不再默认 master / worker:<branchId>；缺省 → ACTOR_REQUIRED）。
  const actor = String(ev.actor == null ? "" : ev.actor).trim();
  if (!actor) return { ok: false, code: "ACTOR_REQUIRED", applied: false, state, revision: state.revision, type, branchId };
  // r3 P2-1：授权校验先于幂等查找（未授权调用方不能借 duplicate 读到已有事件，也不能抢占幂等键）；master 专属类型要求 master/用户授权通道；分支事件非授权 actor 必须等于分支 worker；branch.assigned 仅授权通道；无分支事件仅授权通道或内部 join 角色。
  const authRole = isLedgerAuthorizedActor(actor, state.master);
  if (MASTER_ONLY_EVENTS.includes(type) && !authRole) {
    return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, state, revision: state.revision, actor, type };
  }
  const internalJoin = !branchId && type.startsWith("join.") && actor === "join";
  if (!branchId) {
    if (!authRole && !internalJoin) return { ok: false, code: "UNAUTHORIZED_LEDGER_ACTOR", applied: false, state, revision: state.revision, actor, type };
  } else {
    if (!authRole && actor !== state.branches[branchId].worker) {
      return { ok: false, code: "UNAUTHORIZED_WORKER", applied: false, state, revision: state.revision, actor, branchId, expectedWorker: state.branches[branchId].worker };
    }
    if (type === "branch.assigned" && !authRole) {
      return { ok: false, code: "UNAUTHORIZED_ASSIGN", applied: false, state, revision: state.revision, actor, branchId };
    }
  }
  // r2 P3-1/r3 P2-1：仅显式 idempotencyKey/eventId 参与去重并登记幂等表（生产方必给 key）；自动键只作审计记录，不参与去重；命中幂等表须 type+branchId 一致，否则 IDEMPOTENCY_KEY_CONFLICT + 审计（防跨类型/跨分支抢占 fork/fence/join 键）。
  const idemRaw = String(ev.idempotencyKey || ev.eventId || "").trim();
  // T407 前置（GLM T405 r3 P3-1）：保留键前缀（RESERVED_IDEMPOTENCY_PREFIXES = fork:/ledger-cancel:/join:/assign:/policy:/clear:/lease-exp:/takeover:/reassign:；worker 自身租约键 lease-acq:/renew:/release: 不在保留集）仅授权通道或内部 join 角色可用；非授权 actor 使用保留键即拒（不登记、不占键）。
  if (idemRaw && !authRole && !internalJoin) {
    const reserved = RESERVED_IDEMPOTENCY_PREFIXES.find((p) => idemRaw.startsWith(p));
    if (reserved) {
      return { ok: false, code: "RESERVED_IDEMPOTENCY_KEY", applied: false, state, revision: state.revision, actor, type, branchId, idempotencyKey: idemRaw, reservedPrefix: reserved };
    }
  }
  const autoKey = "auto:" + hashHex([state.goalId, type, branchId, JSON.stringify(payload || {}), String(at), String(ev.seq == null ? "" : ev.seq)], 20);
  const idem = idemRaw || autoKey;
  if (idemRaw && has(state.idempotency, idem)) {
    const existing = state.idempotency[idem] || {};
    const sameType = existing.type === type;
    const sameBranch = String(existing.branchId || "") === branchId;
    if (!sameType || !sameBranch) {
      const ns = clone(state);
      const audit = { event: "ledger.event.idempotency_conflict", goalId: state.goalId, type, branchId, idempotencyKey: idem, existingType: existing.type || "", existingBranchId: existing.branchId || "", at, actor, reason: "idempotency-key-owned-by-other-type-or-branch" };
      ns.audit = [...(ns.audit || []), audit].slice(-200);
      return { ok: false, code: "IDEMPOTENCY_KEY_CONFLICT", applied: false, state: ns, revision: state.revision, idempotencyKey: idem, existing: { eventId: existing.eventId, type: existing.type || "", branchId: existing.branchId || "", seq: existing.seq, revision: existing.revision }, attempted: { type, branchId }, audit };
    }
    return { ok: true, duplicate: true, applied: false, state, revision: state.revision, existing, idempotencyKey: idem, message: "重复事件（幂等键命中）不双写，revision 不递增" };
  }
  const fenceActive = !!(state.fence && ["cancel_requested", "canceled"].includes(String(state.fence.status || "")));
  if (fenceActive && !LEDGER_FENCED_ALLOWED.includes(type)) {
    const ns = clone(state);
    const audit = { event: "ledger.event.rejected_fenced", goalId: state.goalId, type, idempotencyKey: idem, branchId, at, reason: "goal-fenced-cancel-requested", requestedAt: state.fence.requestedAt || 0 };
    ns.audit = [...(ns.audit || []), audit].slice(-200);
    return { ok: false, code: "GOAL_FENCED", applied: false, state: ns, revision: state.revision, audit, idempotencyKey: idem };
  }
  if (ev.expectedRevision != null) {
    const expected = Number(ev.expectedRevision);
    if (!Number.isFinite(expected) || expected !== state.revision) {
      return { ok: false, code: "REVISION_CONFLICT", applied: false, state, expectedRevision: ev.expectedRevision, currentRevision: state.revision, idempotencyKey: idem };
    }
  }
  const ns = clone(state);
  const seq = ns.events.length + 1;
  const revision = ns.revision + 1;
  const eventId = String(ev.eventId || ("evt-" + hashHex([state.goalId, String(seq), idem, String(revision), type, branchId], 16)));
  const sameIdEvent = ns.events.find((e) => e.eventId === eventId);
  if (sameIdEvent) {
    // T407 前置（GLM T405 r3 P3-2）：eventId 命中须 type+branchId 一致；不一致 → IDEMPOTENCY_KEY_CONFLICT + 审计（不再 ok:true duplicate）。
    if (sameIdEvent.type !== type || String(sameIdEvent.branchId || "") !== branchId) {
      const nsA = clone(state);
      const audit = { event: "ledger.event.idempotency_conflict", goalId: state.goalId, type, branchId, idempotencyKey: idem, existingType: sameIdEvent.type || "", existingBranchId: sameIdEvent.branchId || "", at, actor, reason: "event-id-owned-by-other-type-or-branch" };
      nsA.audit = [...(nsA.audit || []), audit].slice(-200);
      return { ok: false, code: "IDEMPOTENCY_KEY_CONFLICT", applied: false, state: nsA, revision: state.revision, idempotencyKey: idem, existing: { eventId, type: sameIdEvent.type || "", branchId: sameIdEvent.branchId || "", seq: sameIdEvent.seq, revision: sameIdEvent.revision }, attempted: { type, branchId }, audit };
    }
    return { ok: true, duplicate: true, applied: false, state, revision: state.revision, existing: { eventId, seq: sameIdEvent.seq, revision: sameIdEvent.revision, type }, idempotencyKey: idem, message: "重复 eventId 不双写" };
  }
  const isFinal = (st) => ["done", "failed", "canceled"].includes(st);
  // 状态转换
  if (type === "ledger.fork") {
    if (ns.fork.done) return { ok: false, code: "ALREADY_FORKED", applied: false, state, revision: state.revision };
    ns.fork = { done: true, at, actor };
    for (const id of Object.keys(ns.branches)) {
      if (ns.branches[id].status === "pending") ns.branches[id].status = "running";
    }
  } else if (type === "branch.assigned") {
    const w = String(payload.worker || "").trim();
    if (!w || !WORKER_ID_RE.test(w)) return { ok: false, code: "INVALID_WORKER", applied: false, state, worker: w, message: "worker id 须为 worker:<id>（字母数字 _ . -）" };
    if (isFinal(ns.branches[branchId].status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: ns.branches[branchId].status };
    ns.branches[branchId].worker = w;
    ns.branches[branchId].assignedAt = at;
  } else if (type === "branch.started") {
    const b = ns.branches[branchId];
    if (isFinal(b.status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    if (b.status === "pending") b.status = "running";
    if (b.startedAt == null) b.startedAt = at;
    if (!String(ev.actor || "").trim() && payload.worker) b.worker = String(payload.worker);
  } else if (type === "branch.progress") {
    if (isFinal(ns.branches[branchId].status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: ns.branches[branchId].status };
    ns.branches[branchId].progressCount = (ns.branches[branchId].progressCount || 0) + 1;
  } else if (type === "branch.result" || type === "branch.failed") {
    const b = ns.branches[branchId];
    if (["done", "failed", "canceled"].includes(b.status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    if (type === "branch.result") {
      b.status = "done";
      b.finishedAt = at;
      b.result = payload.result === undefined ? null : payload.result;
      b.resultRevision = ns.revision + 1;
    } else {
      b.status = "failed";
      b.finishedAt = at;
      b.failure = { error: String(payload.error || "unknown").slice(0, 300), at };
    }
    // T407：分支终态自动释放租约（无租约泄漏）。
    if (b.lease && b.lease.releasedAt == null) b.lease = { ...b.lease, releasedAt: at, closedBy: "branch-final" };
  } else if (type === "branch.canceled") {
    const b = ns.branches[branchId];
    if (b.status === "done" || b.status === "failed") return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    if (b.status === "canceled") return { ok: true, duplicate: true, applied: false, state, revision: state.revision, branchStatus: "canceled", idempotencyKey: idem };
    b.status = "canceled";
    if (b.finishedAt == null) b.finishedAt = at;
    b.canceledAt = at;
    b.observedStopDelayMs = Number.isFinite(Number(payload.observedStopDelayMs)) ? Number(payload.observedStopDelayMs) : null;
    // T408/T409：记录取消来源（worker-declared / master-forced）供摘要区分。
    b.cancelSource = String(payload.source || "worker-declared");
    b.forcedCancel = payload.forced === true;
    // T407：取消终态自动释放租约（无租约泄漏）。
    if (b.lease && b.lease.releasedAt == null) b.lease = { ...b.lease, releasedAt: at, closedBy: "branch-canceled" };
  } else if (type === "ledger.policy.updated") {
    const to = payload.to && typeof payload.to === "object" ? payload.to : {};
    const v = validQuorum(to.policy, to.quorum, Object.keys(ns.branches).length);
    if (!v.ok || !JOIN_POLICIES.includes(String(to.policy || ""))) return { ok: false, code: v.code || "INVALID_POLICY", applied: false, state };
    ns.parallel = { policy: String(to.policy), quorum: v.quorum };
  } else if (type === "goal.cancel.requested") {
    // r2 P3-2：canceled 为终态，禁止回退为 cancel_requested。
    if (state.fence && state.fence.status === "canceled") return { ok: false, code: "GOAL_ALREADY_CANCELED", applied: false, state, revision: state.revision, idempotencyKey: idem };
    const req = Number.isFinite(Number(payload.requestedAt)) ? Number(payload.requestedAt) : at;
    const prev = state.fence && state.fence.requestedAt ? Number(state.fence.requestedAt) : 0;
    ns.fence = { status: "cancel_requested", requestedAt: prev && prev <= req ? prev : req };
  } else if (type === "goal.cancel.finalized" || type === "goal.canceled") {
    // r2 P3-2：canceled 前必须已有 cancel_requested；已 canceled 再报幂等不双写。
    if (!state.fence || !state.fence.status) return { ok: false, code: "CANCEL_NOT_REQUESTED", applied: false, state, revision: state.revision, idempotencyKey: idem };
    if (state.fence.status === "canceled") return { ok: true, duplicate: true, applied: false, state, revision: state.revision, idempotencyKey: idem };
    ns.fence = { ...(ns.fence || {}), status: "canceled", canceledAt: at };
  } else if (type === "branch.lease.acquired") {
    const b = ns.branches[branchId];
    if (isFinal(b.status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    if (b.lease && b.lease.releasedAt == null && b.lease.expiredAt == null && Number(b.lease.expiresAt) > at) return { ok: false, code: "LEASE_HELD", applied: false, state, holder: b.lease.holder, expiresAt: b.lease.expiresAt, revision: state.revision };
    const holder = String(payload.holder || actor).trim();
    if (!WORKER_ID_RE.test(holder)) return { ok: false, code: "INVALID_WORKER", applied: false, state, worker: holder };
    const hbMs = Number.isFinite(Number(payload.heartbeatMs)) && Number(payload.heartbeatMs) > 0 ? Number(payload.heartbeatMs) : LEASE_HEARTBEAT_MS;
    const toMs = Number.isFinite(Number(payload.timeoutMs)) && Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : LEASE_TIMEOUT_MS;
    b.lease = { leaseId: String(payload.leaseId || ("lease-" + hashHex([state.goalId, branchId, holder, String(at)], 12))), holder, acquiredAt: at, expiresAt: Number.isFinite(Number(payload.expiresAt)) ? Number(payload.expiresAt) : at + toMs, heartbeatMs: hbMs, timeoutMs: toMs, lastHeartbeatAt: at, heartbeatCount: 0, releasedAt: null, expiredAt: null };
  } else if (type === "branch.lease.renewed") {
    const b = ns.branches[branchId];
    if (isFinal(b.status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    const lease = b.lease;
    if (!lease || lease.releasedAt != null) return { ok: false, code: "NO_ACTIVE_LEASE", applied: false, state, revision: state.revision };
    if (lease.expiredAt != null || at >= Number(lease.expiresAt)) return { ok: false, code: "LEASE_EXPIRED", applied: false, state, revision: state.revision, expiresAt: lease.expiresAt, holder: lease.holder };
    const holder = String(payload.holder || actor).trim();
    if (holder !== lease.holder) return { ok: false, code: "LEASE_NOT_HOLDER", applied: false, state, revision: state.revision, holder, expectedHolder: lease.holder };
    b.lease = { ...lease, lastHeartbeatAt: at, expiresAt: at + (Number(lease.timeoutMs) || LEASE_TIMEOUT_MS), heartbeatCount: (Number(lease.heartbeatCount) || 0) + 1 };
  } else if (type === "branch.lease.expired") {
    const b = ns.branches[branchId];
    const lease = b.lease;
    if (!lease || lease.releasedAt != null) return { ok: false, code: "NO_ACTIVE_LEASE", applied: false, state, revision: state.revision };
    if (lease.expiredAt != null) return { ok: true, duplicate: true, applied: false, state, revision: state.revision, lease };
    if (at < Number(lease.expiresAt)) return { ok: false, code: "LEASE_NOT_EXPIRED", applied: false, state, revision: state.revision, expiresAt: lease.expiresAt, remainingMs: Number(lease.expiresAt) - at };
    b.lease = { ...lease, expiredAt: at };
  } else if (type === "branch.lease.released") {
    const b = ns.branches[branchId];
    const lease = b.lease;
    if (!lease) return { ok: false, code: "NO_ACTIVE_LEASE", applied: false, state, revision: state.revision };
    if (lease.releasedAt != null) return { ok: true, duplicate: true, applied: false, state, revision: state.revision, lease };
    const holder = String(payload.holder || "").trim();
    if (holder && holder !== lease.holder && String(actor) !== lease.holder && !isLedgerAuthorizedActor(actor, state.master)) return { ok: false, code: "LEASE_NOT_HOLDER", applied: false, state, revision: state.revision, holder, expectedHolder: lease.holder };
    b.lease = { ...lease, releasedAt: at, releasedBy: actor };
  } else if (type === "branch.takeover") {
    const b = ns.branches[branchId];
    if (isFinal(b.status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    const lease = b.lease;
    const toHolder = String(payload.toHolder || payload.newHolder || "").trim();
    if (!toHolder || !WORKER_ID_RE.test(toHolder)) return { ok: false, code: "INVALID_WORKER", applied: false, state, worker: toHolder };
    const expired = !lease || lease.releasedAt != null || lease.expiredAt != null || at >= Number(lease.expiresAt);
    if (!expired && payload.force !== true) return { ok: false, code: "LEASE_NOT_EXPIRED", applied: false, state, revision: state.revision, expiresAt: lease ? lease.expiresAt : null, holder: lease ? lease.holder : null };
    // r2 P3-1：force 接管必须提供 reason（force + reason 审计；空 reason → FORCE_REASON_REQUIRED）。
    if (payload.force === true && !String(payload.reason || "").trim()) return { ok: false, code: "FORCE_REASON_REQUIRED", applied: false, state, revision: state.revision };
    const prevHolder = lease ? lease.holder : b.worker;
    b.worker = toHolder;
    b.takeoverCount = (Number(b.takeoverCount) || 0) + 1;
    const toMsT = Number.isFinite(Number(payload.timeoutMs)) && Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : LEASE_TIMEOUT_MS;
    b.lease = { leaseId: String(payload.leaseId || ("lease-" + hashHex([state.goalId, branchId, toHolder, "takeover", String(at)], 12))), holder: toHolder, acquiredAt: at, expiresAt: at + toMsT, heartbeatMs: LEASE_HEARTBEAT_MS, timeoutMs: toMsT, lastHeartbeatAt: at, heartbeatCount: 0, releasedAt: null, expiredAt: null, takeoverFrom: prevHolder, previousLease: lease ? clone(lease) : null, force: payload.force === true, reason: String(payload.reason || "").slice(0, 160) };
  } else if (type === "branch.reassigned") {
    const b = ns.branches[branchId];
    if (isFinal(b.status)) return { ok: false, code: "BRANCH_ALREADY_FINAL", applied: false, state, status: b.status };
    const toHolder = String(payload.toHolder || payload.newHolder || "").trim();
    if (!toHolder || !WORKER_ID_RE.test(toHolder)) return { ok: false, code: "INVALID_WORKER", applied: false, state, worker: toHolder };
    const prevHolder = b.worker;
    if (b.lease && b.lease.releasedAt == null && b.lease.expiredAt == null && Number(b.lease.expiresAt) > at && b.lease.holder === toHolder) return { ok: false, code: "LEASE_HELD", applied: false, state, holder: b.lease.holder, expiresAt: b.lease.expiresAt };
    b.worker = toHolder;
    b.reassignCount = (Number(b.reassignCount) || 0) + 1;
    const toMsR = Number.isFinite(Number(payload.timeoutMs)) && Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : LEASE_TIMEOUT_MS;
    b.lease = { leaseId: String(payload.leaseId || ("lease-" + hashHex([state.goalId, branchId, toHolder, "reassign", String(at)], 12))), holder: toHolder, acquiredAt: at, expiresAt: at + toMsR, heartbeatMs: LEASE_HEARTBEAT_MS, timeoutMs: toMsR, lastHeartbeatAt: at, heartbeatCount: 0, releasedAt: null, expiredAt: null, reassignedFrom: prevHolder, previousLease: b.lease ? clone(b.lease) : null, reason: String(payload.reason || "").slice(0, 160) };
  } else if (type === "branch.retried") {
    // T408：master 仲裁重试失败分支（仅 failed；保留失败历史 b.failures + branch.failed 事件证据，不伪造成功；新 worker/新租约/attempts+1）。
    const b = ns.branches[branchId];
    if (b.status !== "failed") return { ok: false, code: "BRANCH_NOT_FAILED", applied: false, state, status: b.status };
    const to = String(payload.toHolder || payload.newHolder || "").trim();
    if (!to || !WORKER_ID_RE.test(to)) return { ok: false, code: "INVALID_WORKER", applied: false, state, worker: to };
    const prevWorker = b.worker;
    const prevFailure = b.failure ? clone(b.failure) : null;
    b.failures = [...(Array.isArray(b.failures) ? b.failures : []), prevFailure].filter(Boolean);
    b.failure = null;
    b.finishedAt = null;
    b.status = "running";
    b.attempts = (Number(b.attempts) || 0) + 1;
    b.retryCount = (Number(b.retryCount) || 0) + 1;
    b.worker = to;
    const toMsT2 = Number.isFinite(Number(payload.timeoutMs)) && Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : LEASE_TIMEOUT_MS;
    b.lease = { leaseId: String(payload.leaseId || ("lease-" + hashHex([state.goalId, branchId, to, "retry", String(at)], 12))), holder: to, acquiredAt: at, expiresAt: at + toMsT2, heartbeatMs: LEASE_HEARTBEAT_MS, timeoutMs: toMsT2, lastHeartbeatAt: at, heartbeatCount: 0, releasedAt: null, expiredAt: null, retriedFrom: prevWorker };
  } else if (type === "ledger.idempotency.cleared") {
    const target = String(payload.clearedKey || "").trim();
    if (!target) return { ok: false, code: "INVALID_EVENT", applied: false, state };
    delete ns.idempotency[target];
  }
  const record = { seq, revision, eventId, idempotencyKey: idem, type, goalId: ns.goalId, branchId, actor, at, payload: clone(payload) };
  if (ev.expectedRevision != null) record.expectedRevision = Number(ev.expectedRevision);
  ns.events = [...ns.events, record];
  if (idemRaw) ns.idempotency = { ...ns.idempotency, [idem]: { eventId, seq, revision, type, branchId, at } };
  ns.revision = revision;
  return { ok: true, duplicate: false, applied: true, state: ns, revision, event: record, idempotencyKey: idem };
}

/** master fork：仅 master 可发起；重复 fork 幂等（不双写）；fork 后 branches 进入 running。 */
export function forkLedger(state, { actor = "master", now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  if (state.fork && state.fork.done) return { ok: true, alreadyForked: true, duplicate: true, applied: false, state, revision: state.revision, fork: state.fork };
  if (String(actor || "") !== state.master) return { ok: false, code: "UNAUTHORIZED_FORK", applied: false, message: "仅 master 可 fork", actor: String(actor || "") };
  return appendLedgerEvent(state, { type: "ledger.fork", actor: state.master, idempotencyKey: "fork:" + state.goalId, at: now, payload: { master: state.master, branches: state.topology.branches, topology: state.topology } }, { now });
}

export function assignWorker(state, { branchId, worker, actor = null, now = Date.now() } = {}) {
  const a = actor || (isLedger(state) ? state.master : "master");
  const rev = isLedger(state) ? state.revision : 0;
  // r3 P3-1：幂等键含当前 revision，同 worker 再次指派/接管（新 revision）不会误判 duplicate；同 state 重放仍命中幂等。
  return appendLedgerEvent(state, { type: "branch.assigned", branchId, actor: a, at: now, idempotencyKey: "assign:" + branchId + ":" + String(worker || "") + ":" + rev, payload: { worker: String(worker || "") } }, { now });
}

export function submitBranchEvent(state, { branchId, type = "branch.progress", payload = {}, idempotencyKey = "", expectedRevision = undefined, actor = "", at = Date.now() } = {}) {
  // T407 前置：actor 必传（不再默认分支 worker；缺省 → appendLedgerEvent 返回 ACTOR_REQUIRED）。
  const ev = { type, branchId, actor: String(actor == null ? "" : actor).trim(), at, payload, idempotencyKey };
  if (expectedRevision !== undefined) ev.expectedRevision = expectedRevision;
  return appendLedgerEvent(state, ev, { now: at });
}

/** T407 前置（GLM T405 r3 P3-1）：授权 actor 显式清除冲突幂等键（写 ledger.idempotency.cleared 事件 + payload.previous 审计，可追溯；非授权 → UNAUTHORIZED_MASTER_ACTION）。 */
export function clearIdempotencyKey(state, { idempotencyKey, actor = "master", reason = "", now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const target = String(idempotencyKey == null ? "" : idempotencyKey).trim();
  if (!target) return { ok: false, code: "INVALID_IDEMPOTENCY_KEY" };
  if (!isLedgerAuthorizedActor(actor, state.master)) return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, actor: String(actor || "") };
  if (!has(state.idempotency, target)) return { ok: false, code: "IDEMPOTENCY_KEY_NOT_FOUND", applied: false, idempotencyKey: target };
  const prev = clone(state.idempotency[target]);
  return appendLedgerEvent(state, { type: "ledger.idempotency.cleared", actor: String(actor), at: now, idempotencyKey: "clear:" + target + ":" + state.revision, payload: { clearedKey: target, previous: prev, reason: String(reason || "").slice(0, 160) } }, { now });
}

/** 并发/批量提交（沙盘）：逐条 append；统计 accepted/duplicates/conflicts/rejected；revision 仅 accepted 递增。 */
export function concurrentSubmit(state, events = [], { now = Date.now() } = {}) {
  let cur = state;
  const accepted = [];
  const duplicates = [];
  const conflicts = [];
  const rejected = [];
  for (const ev of Array.isArray(events) ? events : []) {
    const r = appendLedgerEvent(cur, ev, { now });
    if (r.ok && r.duplicate) duplicates.push({ idempotencyKey: r.idempotencyKey, eventId: r.existing && r.existing.eventId, revision: cur.revision });
    else if (r.ok && r.applied) { accepted.push({ eventId: r.event.eventId, revision: r.revision, type: r.event.type, branchId: r.event.branchId, idempotencyKey: r.idempotencyKey }); cur = r.state; }
    else if (r.code === "REVISION_CONFLICT") conflicts.push({ idempotencyKey: r.idempotencyKey, expectedRevision: r.expectedRevision, currentRevision: r.currentRevision });
    else rejected.push({ code: r.code, type: ev && ev.type, idempotencyKey: r.idempotencyKey || "" });
    if (r.state && (r.duplicate || r.code)) cur = r.state;
  }
  return { ok: true, state: cur, accepted, duplicates, conflicts, rejected, acceptedCount: accepted.length, duplicateCount: duplicates.length, conflictCount: conflicts.length, rejectedCount: rejected.length, revision: cur.revision };
}

/** join 评估（按 parallel.policy：all/any/quorum；策略只读 parallel，拓扑不变）；满足→join.joined+exit.reached；终态未满足→join.unsatisfied；同状态重复评估不双写。 */
export function evaluateJoin(state, { now = Date.now(), actor = "join" } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  // r2 P3-4：fork 前禁止评估 join（不写噪声事件）。
  if (!state.fork || !state.fork.done) return { ok: false, code: "NOT_FORKED", applied: false, state, revision: state.revision };
  const ids = Object.keys(state.branches);
  const st = (id) => state.branches[id].status;
  const winners = ids.filter((id) => st(id) === "done");
  const failed = ids.filter((id) => st(id) === "failed");
  const canceled = ids.filter((id) => st(id) === "canceled");
  const open = ids.filter((id) => ["pending", "running"].includes(st(id)));
  const doneCount = winners.length;
  const total = ids.length;
  const policy = state.parallel.policy;
  const quorum = state.parallel.quorum;
  let satisfied = false;
  if (policy === "all") satisfied = doneCount === total;
  else if (policy === "any") satisfied = doneCount >= 1;
  else if (policy === "quorum") satisfied = doneCount >= Number(quorum || total + 1);
  const joinStatus = satisfied ? "joined" : (open.length === 0 ? "unsatisfied" : "pending");
  const sig = "join|policy=" + policy + "|quorum=" + (quorum == null ? "" : quorum) + "|" + ids.map((id) => id + ":" + st(id) + ":" + (state.branches[id].finishedAt == null ? "" : state.branches[id].finishedAt)).join(",");
  const base = { ok: true, policy, quorum: quorum == null ? null : Number(quorum), satisfied, status: joinStatus, doneCount, total, winners: [...winners], failed: [...failed], canceled: [...canceled], open: [...open], topology: state.topology };
  // 已 joined 终态：不重复评估/不重复写 join 事件（exit 保留首次汇合时间），后续分支状态变化不改写汇合结论。
  if (state.join && state.join.satisfied === true) {
    return { ...base, satisfied: true, status: "joined", duplicate: true, applied: false, alreadyJoined: true, state, revision: state.revision, exitReached: true, exitAt: state.exit ? state.exit.at : null };
  }
  if (state.join && state.join.evaluatedSig === sig && state.join.status === joinStatus && state.join.satisfied === satisfied) {
    return { ...base, duplicate: true, applied: false, state, revision: state.revision, exitReached: state.exit.reached, exitAt: state.exit.at };
  }
  const type = satisfied ? "join.joined" : (open.length === 0 ? "join.unsatisfied" : "join.evaluated");
  const payload = { policy, quorum: quorum == null ? null : Number(quorum), satisfied, status: joinStatus, doneCount, total, winners: [...winners], failed: [...failed], canceled: [...canceled], open: [...open], signature: sig };
  const r = appendLedgerEvent(state, { type, actor, at: now, idempotencyKey: "join:" + sig, payload }, { now });
  if (!r.ok) return { ...base, ok: false, code: r.code, state: r.state || state, revision: r.revision, audit: r.audit };
  // 旧快照重复评估（同 sig 已入账）：幂等 duplicate 不写事件；用已入账事件 payload 回填该快照的 join/exit（保持 state 与事件一致，不改传入 state）。
  if (r.duplicate) {
    const dupState = r.state || state;
    const produced = (dupState.events || []).find((e) => e && e.type && e.type.startsWith("join.") && e.idempotencyKey === "join:" + sig) || null;
    if (!produced) return { ...base, duplicate: true, applied: false, state: dupState, revision: dupState.revision, exitReached: dupState.exit.reached, exitAt: dupState.exit.at };
    const pl = produced.payload || {};
    const filled = clone(dupState);
    const fStatus = produced.type === "join.joined" ? "joined" : produced.type === "join.unsatisfied" ? "unsatisfied" : "pending";
    filled.join = { status: fStatus, policy: pl.policy || policy, quorum: pl.quorum == null ? null : Number(pl.quorum), satisfied: !!pl.satisfied, at: produced.at, winners: Array.isArray(pl.winners) ? pl.winners : [], doneCount: Number(pl.doneCount) || 0, total: Number(pl.total) || total, failed: Array.isArray(pl.failed) ? pl.failed : [], canceled: Array.isArray(pl.canceled) ? pl.canceled : [], open: Array.isArray(pl.open) ? pl.open : [], evaluatedSig: pl.signature || sig };
    if (pl.satisfied) filled.exit = { reached: true, at: filled.exit && filled.exit.reached && filled.exit.at ? filled.exit.at : produced.at };
    return { ...base, status: fStatus, satisfied: !!pl.satisfied, duplicate: true, applied: false, state: filled, revision: filled.revision, exitReached: filled.exit.reached, exitAt: filled.exit.at };
  }
  const ns = r.state;
  ns.join = { status: joinStatus, policy, quorum: quorum == null ? null : Number(quorum), satisfied, at: now, winners: [...winners], doneCount, total, failed: [...failed], open: [...open], evaluatedSig: sig };
  if (satisfied) ns.exit = { reached: true, at: state.exit.reached && state.exit.at ? state.exit.at : now };
  return { ...base, duplicate: false, applied: true, event: r.event, state: ns, revision: ns.revision, exitReached: ns.exit.reached, exitAt: ns.exit.at };
}

/** 变更 join 策略（仅 parallel[].policy/quorum；拓扑 branches/join/exit 不变）。 */
export function setParallelPolicy(state, { policy, quorum = null, actor = "master", reason = "", now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const pol = String(policy || "").toLowerCase();
  if (!JOIN_POLICIES.includes(pol)) return { ok: false, code: "INVALID_POLICY", allowed: [...JOIN_POLICIES] };
  const v = validQuorum(pol, quorum, Object.keys(state.branches).length);
  if (!v.ok) return v;
  // r2 P3-4：先做 master 授权校验，再判断同策略 unchanged（非 master 同策略也拒绝）。
  if (String(actor || "") !== state.master) return { ok: false, code: "UNAUTHORIZED_POLICY", message: "仅 master 可变更 parallel 策略" };
  const cur = state.parallel || { policy: "all", quorum: null };
  if (cur.policy === pol && (cur.quorum == null ? null : Number(cur.quorum)) === v.quorum) {
    return { ok: true, unchanged: true, applied: false, policy: pol, quorum: v.quorum, topologyUnchanged: true, state, revision: state.revision };
  }
  const beforeTopology = clone(state.topology);
  const r = appendLedgerEvent(state, { type: "ledger.policy.updated", actor: state.master, at: now, idempotencyKey: "policy:" + state.revision + ":" + pol + ":" + (v.quorum == null ? "0" : v.quorum), payload: { from: { policy: cur.policy, quorum: cur.quorum == null ? null : Number(cur.quorum) }, to: { policy: pol, quorum: v.quorum }, reason: String(reason || "").slice(0, 160), topologyUnchanged: true } }, { now });
  if (!r.ok) return { ...r, ok: false };
  const ns = r.state;
  const afterTopology = ns.topology;
  const topologyUnchanged = JSON.stringify(beforeTopology) === JSON.stringify(afterTopology);
  return { ok: true, changed: true, applied: true, policy: pol, quorum: v.quorum, from: cur, topologyUnchanged, topologyBefore: beforeTopology, topologyAfter: afterTopology, revision: ns.revision, event: r.event, state: ns };
}

/** 联动取消围栏（T404 cancel → 账本 fence）：追加 goal.cancel.requested（终态允许事件）并置 fence；之后非终态事件被拒。 */
export function fenceLedgerForCancel(state, { requestedAt = Date.now(), actor = "master", now = requestedAt } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const r = appendLedgerEvent(state, { type: "goal.cancel.requested", actor, at: now, idempotencyKey: "ledger-cancel:" + state.goalId + ":" + Number(requestedAt), payload: { requestedAt: Number(requestedAt) || now } }, { now });
  if (!r.ok) return r;
  // 重复围栏（幂等键命中）：不修改传入状态（纯函数），直接返回已有 fence。
  if (r.duplicate) return { ...r, fence: r.state && r.state.fence ? clone(r.state.fence) : null };
  const ns = r.state;
  // append 的 goal.cancel.requested 分支已按最早请求时间设置 fence（保留首个 requestedAt，不然后续请求改晚）。
  ns.fence = { status: "cancel_requested", requestedAt: ns.fence && ns.fence.requestedAt ? Number(ns.fence.requestedAt) : (Number(requestedAt) || now) };
  return { ...r, state: ns, fence: ns.fence };
}

export function ledgerSummary(state) {
  if (!isLedger(state)) return null;
  const branches = {};
  for (const id of Object.keys(state.branches)) {
    const b = state.branches[id];
    branches[id] = { status: b.status, worker: b.worker, finishedAt: b.finishedAt, progressCount: b.progressCount || 0, result: b.result === undefined ? null : clone(b.result), failure: b.failure ? clone(b.failure) : null, failures: Array.isArray(b.failures) ? clone(b.failures) : [], attempts: Number(b.attempts) || 0, retryCount: Number(b.retryCount) || 0, lease: b.lease ? clone(b.lease) : null, takeoverCount: Number(b.takeoverCount) || 0, reassignCount: Number(b.reassignCount) || 0 };
  }
  const types = {};
  for (const e of state.events) types[e.type] = (types[e.type] || 0) + 1;
  return {
    schema: state.schema, goalId: state.goalId, master: state.master, revision: state.revision,
    policy: state.parallel.policy, quorum: state.parallel.quorum, topology: clone(state.topology),
    fork: { done: !!(state.fork && state.fork.done), at: state.fork ? state.fork.at : null },
    branches, join: clone(state.join), exit: clone(state.exit), fence: state.fence ? clone(state.fence) : null,
    eventCount: state.events.length, idempotencyCount: Object.keys(state.idempotency || {}).length, types,
  };
}

/** 审计轨迹（每条含 seq/revision 单调/eventId/idempotencyKey/type/branchId/actor/at/payload）。 */
export function auditTrail(state) {
  if (!isLedger(state)) return [];
  return state.events.map((e) => ({ seq: e.seq, revision: e.revision, eventId: e.eventId, idempotencyKey: e.idempotencyKey, type: e.type, goalId: e.goalId, branchId: e.branchId || "", actor: e.actor, at: e.at, payload: clone(e.payload || {}) }));
}

export async function saveLedger(mem, state) {
  if (!mem || typeof mem.getMeta !== "function" || typeof mem.setMeta !== "function") return { ok: false, code: "MEM_MISSING" };
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  await mem.setMeta(LEDGER_META_PREFIX + state.goalId, { schema: LEDGER_SCHEMA, state: clone(state) });
  try { if (typeof mem.flush === "function") mem.flush(); } catch {}
  return { ok: true, key: LEDGER_META_PREFIX + state.goalId, revision: state.revision, events: state.events.length };
}
export async function loadLedger(mem, goalId) {
  if (!mem || typeof mem.getMeta !== "function") return null;
  const rec = await mem.getMeta(LEDGER_META_PREFIX + String(goalId || ""));
  if (!rec || typeof rec !== "object" || rec.schema !== LEDGER_SCHEMA || !isLedger(rec.state)) return null;
  return rec.state;
}
