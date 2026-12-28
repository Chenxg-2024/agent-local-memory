// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T407：分支 worker 租约（holder 合法）、心跳 5s/超时 30s、接管/重派、无租约泄漏检查；
// 层 A 账本围栏 ≤10s（确定性：cancel_requested 写入即生效，拒收该目标分支后续非终态事件并审计）+ 层 B 分支心跳/安全点停手并上报 canceled（长调用可 >10s，披露不保证 10s、能中断则尝试、副作用标记/回滚、真实时延观测）；
// 取消后仍经 join 汇合；接管/重派追加事件/审计（幂等键不双写），保留已完成结果/失败证据（不丢结果）。
import {
  appendLedgerEvent, fenceLedgerForCancel, evaluateJoin, LEASE_HEARTBEAT_MS, LEASE_TIMEOUT_MS, WORKER_ID_RE, isLedgerAuthorizedActor,
} from "./goal-ledger.mjs";

export { LEASE_HEARTBEAT_MS, LEASE_TIMEOUT_MS };
export const CANCEL_FENCE_MAX_MS = 10000;
export const ACTIVE_WORK_KINDS = Object.freeze(["short-task", "long-tool-call", "long-generation"]);

function isLedger(state) {
  return !!(state && typeof state === "object" && state.schema === "goal-ledger/1" && Array.isArray(state.events) && state.branches && typeof state.branches === "object");
}
function clone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return { ...v }; }
}
function atOf(now) {
  return Number.isFinite(Number(now)) ? Number(now) : Date.now();
}

/** 读取/判定分支租约状态（纯计算，不改 state）：active/expired/heartbeatLost/remainingMs/holderMatchesWorker。 */
export function inspectLease(state, { branchId, now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const lease = b.lease || null;
  const at = atOf(now);
  const heartbeatMs = lease && Number(lease.heartbeatMs) ? Number(lease.heartbeatMs) : LEASE_HEARTBEAT_MS;
  const timeoutMs = lease && Number(lease.timeoutMs) ? Number(lease.timeoutMs) : LEASE_TIMEOUT_MS;
  const released = !!(lease && lease.releasedAt != null);
  const markedExpired = !!(lease && lease.expiredAt != null);
  const active = !!(lease && !released && !markedExpired && Number(lease.expiresAt) > at);
  const expired = !!(lease && !released && (markedExpired || at >= Number(lease.expiresAt)));
  const last = lease ? Number(lease.lastHeartbeatAt == null ? lease.acquiredAt : lease.lastHeartbeatAt) : null;
  const gap = last == null ? null : Math.max(0, at - last);
  const heartbeatLost = !!(active && gap != null && gap > heartbeatMs);
  const remainingMs = lease ? Math.max(0, Number(lease.expiresAt) - at) : null;
  return { ok: true, branchId, worker: b.worker, branchStatus: b.status, lease, active, expired, markedExpired, released, heartbeatLost, heartbeatMs, timeoutMs, heartbeatGapMs: gap, remainingMs, holderMatchesWorker: !!(lease && lease.holder === b.worker) };
}

/** 获取分支租约：holder 须为合法 worker:<id> 且等于该分支当前 worker；已有活跃租约 → LEASE_HELD（无重复/泄漏租约）。 */
export function acquireLease(state, { branchId, holder, now = Date.now(), heartbeatMs = LEASE_HEARTBEAT_MS, timeoutMs = LEASE_TIMEOUT_MS, actor = null } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = atOf(now);
  const h = String(holder == null ? "" : holder).trim();
  if (!h || !WORKER_ID_RE.test(h)) return { ok: false, code: "INVALID_WORKER", applied: false, holder: h, message: "holder 须为 worker:<id>（字母数字 _ . -）" };
  if (h !== b.worker) return { ok: false, code: "LEASE_HOLDER_MISMATCH", applied: false, holder: h, expectedWorker: b.worker, message: "holder 必须等于分支当前 worker（改派/接管后再获取）" };
  const a = String(actor == null ? h : actor).trim();
  const hb = Number.isFinite(Number(heartbeatMs)) && Number(heartbeatMs) > 0 ? Number(heartbeatMs) : LEASE_HEARTBEAT_MS;
  const to = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : LEASE_TIMEOUT_MS;
  const r = appendLedgerEvent(state, { type: "branch.lease.acquired", branchId, actor: a, at, idempotencyKey: "lease-acq:" + branchId + ":" + h + ":" + state.revision, payload: { holder: h, heartbeatMs: hb, timeoutMs: to, expiresAt: at + to } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || state;
  return { ...r, lease: ns.branches[branchId].lease || null };
}

/** 分支心跳（5s）/安全点：未取消 → 续租（30s 超时）；cancel_requested → 停手（不续租不写心跳），披露真实时延观测值与长调用 mayExceed10s/interruptAttempted/sideEffects。 */
export function leaseHeartbeat(state, { branchId, holder, now = Date.now(), activeWork = "short-task", interruptible = false, sideEffects = false } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = atOf(now);
  const h = String(holder == null ? "" : holder).trim();
  const fence = state.fence && ["cancel_requested", "canceled"].includes(String(state.fence.status || "")) ? state.fence : null;
  if (fence) {
    const requestedAt = Number(fence.requestedAt) || at;
    const elapsed = Math.max(0, at - requestedAt);
    const longWork = activeWork === "long-tool-call" || activeWork === "long-generation";
    // r2 P2-1：mayExceed10s 按观测时延判定（elapsed > 10000 即已超 10s；长调用可能超过）；guaranteedWithin10s 仅在短任务且观测时延 ≤10000ms 时成立（长调用一律不保证）。
    const mayExceed10s = elapsed > CANCEL_FENCE_MAX_MS;
    const guaranteedWithin10s = !longWork && elapsed <= CANCEL_FENCE_MAX_MS;
    const interruptAttempted = longWork && interruptible === true;
    const effects = { detected: sideEffects === true, rollback: sideEffects === true ? (interruptible ? "attempted" : "pending") : "none" };
    return {
      ok: true, fenced: true, shouldStop: true, action: "stop-at-safe-point", heartbeatMs: LEASE_HEARTBEAT_MS, timeoutMs: LEASE_TIMEOUT_MS,
      allowNewToolCalls: false, allowLaterWrites: false, stopDeferred: longWork, mayExceed10s, interruptAttempted, sideEffects: effects,
      observedStopDelayMs: elapsed, requestedAt, deadlineAt: requestedAt + CANCEL_FENCE_MAX_MS, guaranteedWithin10s, observationSource: "worker-declared",
      layerA: { mode: "ledger-fence", fenceEffectiveMs: 0, maxMs: CANCEL_FENCE_MAX_MS, deadlineAt: requestedAt + CANCEL_FENCE_MAX_MS, guaranteedWithinMs: CANCEL_FENCE_MAX_MS, source: "master-observed" },
      report: { kind: "branch.canceled", branchId, at, safePoint: true, deferred: longWork, activeWork, observedStopDelayMs: elapsed, mayExceed10s, interruptAttempted, sideEffects: effects, source: "worker-declared" },
      latencyObservation: { observedStopDelayMs: elapsed, guaranteedWithin10s, mayExceed10s, source: "worker-declared", note: "层A账本围栏≤10s确定性（写入即生效，master-observed）；层B在心跳/安全点停手，长工具/长生成实际停手可能 >10s，不作自动保证（真实时延观测值 worker-declared，不宣称自动 10s 内停手）" },
    };
  }
  // 未取消：心跳续租。holder 合法性、租约存在/未过期、holder 一致由 appendLedgerEvent 集中校验（UNAUTHORIZED_WORKER / NO_ACTIVE_LEASE / LEASE_NOT_HOLDER / LEASE_EXPIRED）。
  const r = appendLedgerEvent(state, { type: "branch.lease.renewed", branchId, actor: h || "", at, idempotencyKey: "renew:" + branchId + ":" + String(b.lease ? b.lease.leaseId : "none") + ":" + state.revision, payload: { holder: h } }, { now: at });
  if (!r.ok) return { ok: false, code: r.code, fenced: false, applied: false, branchId, holder: h, at, ...(r.code === "UNAUTHORIZED_WORKER" || r.code === "LEASE_NOT_HOLDER" ? { expectedHolder: b.lease ? b.lease.holder : b.worker } : {}), ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}) };
  const lease = r.state.branches[branchId].lease;
  const prevLast = Number(b.lease && b.lease.lastHeartbeatAt != null ? b.lease.lastHeartbeatAt : at);
  const gap = Math.max(0, at - prevLast);
  return {
    ok: true, fenced: false, shouldStop: false, action: "continue", heartbeatMs: lease.heartbeatMs, timeoutMs: lease.timeoutMs,
    allowNewToolCalls: true, allowLaterWrites: true, lease,
    heartbeat: { heartbeatMs: lease.heartbeatMs, timeoutMs: lease.timeoutMs, lastHeartbeatAt: lease.lastHeartbeatAt, expiresAt: lease.expiresAt, heartbeatCount: lease.heartbeatCount, heartbeatGapMs: gap, heartbeatLost: gap > lease.heartbeatMs },
    state: r.state, revision: r.revision, event: r.event,
  };
}
/** 别名：心跳即分支安全点检查（层 B）。 */
export const branchSafePoint = leaseHeartbeat;

/** 批量检测并标记过期租约（仅 master/授权通道）：now >= expiresAt 的活跃租约 → branch.lease.expired 事件（幂等，不重复写）。 */
export function expireLeases(state, { now = Date.now(), actor = "master" } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const at = atOf(now);
  const a = String(actor == null ? "" : actor).trim();
  if (!isLedgerAuthorizedActor(a, state.master)) return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, actor: a };
  let cur = state;
  const expired = [];
  const pending = [];
  const fencedBranches = [];
  // r2 P3-2：围栏（cancel_requested/canceled）后 branch.lease.expired 不在允许集合（fence 拒），批量过期跳过围栏分支并列入 fenced，不中断其它分支。
  const fencedBatch = !!(cur.fence && ["cancel_requested", "canceled"].includes(String(cur.fence.status || "")));
  for (const id of Object.keys(state.branches)) {
    const lease = cur.branches[id].lease;
    if (!lease || lease.releasedAt != null || lease.expiredAt != null) continue;
    if (at < Number(lease.expiresAt)) { pending.push(id); continue; }
    if (fencedBatch) { fencedBranches.push(id); continue; }
    const r = appendLedgerEvent(cur, { type: "branch.lease.expired", branchId: id, actor: a, at, idempotencyKey: "lease-exp:" + id + ":" + String(lease.leaseId || "") + ":" + state.revision, payload: { leaseId: lease.leaseId, holder: lease.holder, expiresAt: lease.expiresAt, expiredAt: at } }, { now: at });
    if (!r.ok) return { ok: false, code: r.code, applied: false, actor: a, branchId: id, ...(r.state ? { state: r.state } : {}) };
    if (r.applied) { cur = r.state; expired.push({ branchId: id, holder: lease.holder, leaseId: lease.leaseId, expiresAt: lease.expiresAt, expiredAt: at }); }
  }
  return { ok: true, expired, expiredCount: expired.length, pending, fenced: fencedBranches, state: cur, revision: cur.revision };
}

/** 接管租约（仅 master/授权通道）：要求租约已过期/已释放/未获取（或 force:true + reason 强制并审计）；追加 branch.takeover 事件（记录 previousLease），改派 worker，保留 result/failure（不丢结果）。 */
export function takeoverLease(state, { branchId, toHolder, actor = "master", now = Date.now(), force = false, reason = "" } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = atOf(now);
  const a = String(actor == null ? "" : actor).trim();
  if (!isLedgerAuthorizedActor(a, state.master)) return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, actor: a };
  const to = String(toHolder == null ? "" : toHolder).trim();
  if (!to || !WORKER_ID_RE.test(to)) return { ok: false, code: "INVALID_WORKER", applied: false, worker: to };
  const lease = b.lease;
  const expired = !lease || lease.releasedAt != null || lease.expiredAt != null || at >= Number(lease.expiresAt);
  if (!expired && force !== true) return { ok: false, code: "LEASE_NOT_EXPIRED", applied: false, branchId, holder: lease ? lease.holder : null, expiresAt: lease ? lease.expiresAt : null, hint: "租约未过期不允许接管（须等待超时/心跳丢失，或 force:true + reason 强制并审计）" };
  const r = appendLedgerEvent(state, { type: "branch.takeover", branchId, actor: a, at, idempotencyKey: "takeover:" + branchId + ":" + String(lease ? lease.leaseId : "none") + ":" + to + ":" + (force === true ? "force" : "expired"), payload: { fromHolder: lease ? lease.holder : b.worker, toHolder: to, previousLease: lease ? clone(lease) : null, force: force === true, reason: String(reason || "").slice(0, 160), timeoutMs: LEASE_TIMEOUT_MS } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || state;
  return { ...r, previousLease: lease ? clone(lease) : null, lease: ns.branches[branchId].lease || null, worker: ns.branches[branchId].worker };
}

/** 重派分支（仅 master/授权通道）：改派 worker 并给新 holder 新租约（branch.reassigned 事件，记录 previousLease），保留已完成结果/失败证据（不丢结果）。 */
export function reassignBranch(state, { branchId, toHolder, actor = "master", now = Date.now(), reason = "" } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = atOf(now);
  const a = String(actor == null ? "" : actor).trim();
  if (!isLedgerAuthorizedActor(a, state.master)) return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, actor: a };
  const to = String(toHolder == null ? "" : toHolder).trim();
  if (!to || !WORKER_ID_RE.test(to)) return { ok: false, code: "INVALID_WORKER", applied: false, worker: to };
  const r = appendLedgerEvent(state, { type: "branch.reassigned", branchId, actor: a, at, idempotencyKey: "reassign:" + branchId + ":" + String(b.worker || "") + ":" + to + ":" + state.revision, payload: { fromHolder: b.worker, toHolder: to, reason: String(reason || "").slice(0, 160), timeoutMs: LEASE_TIMEOUT_MS } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || state;
  return { ...r, lease: ns.branches[branchId].lease || null, worker: ns.branches[branchId].worker };
}

/** 释放租约：holder 本人或授权通道（master 可强制释放任意租约，审计 releasedBy）。 */
export function releaseLease(state, { branchId, holder = "", actor = null, now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = atOf(now);
  const a = String(actor == null ? (holder || "") : actor).trim();
  const r = appendLedgerEvent(state, { type: "branch.lease.released", branchId, actor: a, at, idempotencyKey: "release:" + branchId + ":" + String(b.lease ? b.lease.leaseId : "none") + ":" + state.revision, payload: { holder: String(holder || "").trim() } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || state;
  return { ...r, lease: ns.branches[branchId].lease || null };
}

/** 层 B 安全点上报 canceled（fenced 后允许写入的终态事件）：记录 observedStopDelayMs/deferred/mayExceed10s/sideEffects；自动释放租约；仍经 join 汇合。 */
export function reportCanceledAtSafePoint(state, { branchId, holder, now = Date.now(), activeWork = "short-task", interruptible = false, sideEffects = false, observedStopDelayMs = null } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId, branches: Object.keys(state.branches) };
  const at = atOf(now);
  const h = String(holder == null ? "" : holder).trim();
  const fence = state.fence && ["cancel_requested", "canceled"].includes(String(state.fence.status || "")) ? state.fence : null;
  if (!fence) return { ok: false, code: "NO_CANCEL_REQUESTED", applied: false, branchId };
  const requestedAt = Number(fence.requestedAt) || at;
  const elapsed = Math.max(0, at - requestedAt);
  const obs = Number.isFinite(Number(observedStopDelayMs)) ? Math.max(0, Number(observedStopDelayMs)) : elapsed;
  const longWork = activeWork === "long-tool-call" || activeWork === "long-generation";
  // r2 P2-1：mayExceed10s 按观测时延判定（obs > 10000）；guaranteedWithin10s 仅在短任务且 obs ≤10000ms 时成立。
  const mayExceed10s = obs > CANCEL_FENCE_MAX_MS;
  const guaranteedWithin10s = !longWork && obs <= CANCEL_FENCE_MAX_MS;
  // r3 P3-1（T407 r2 登记）：payload 同时写 master 可算 elapsedMs（at - requestedAt）；worker 自报 obs 与 elapsed 不一致 → observationMismatch=true（审计可区分 worker-declared 与 master-computed）。
  const observationMismatch = obs !== elapsed;
  const interruptAttempted = longWork && interruptible === true;
  const effects = { detected: sideEffects === true, rollback: sideEffects === true ? (interruptible ? "attempted" : "pending") : "none" };
  const r = appendLedgerEvent(state, { type: "branch.canceled", branchId, actor: h || "", at, idempotencyKey: "cancel-safe:" + branchId + ":" + String(requestedAt), payload: { observedStopDelayMs: obs, elapsedMs: elapsed, observationMismatch, elapsedSource: "master-computed", deferred: longWork, activeWork, mayExceed10s, interruptAttempted, sideEffects: effects, safePoint: true, holder: h, requestedAt, source: "worker-declared" } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || state;
  return {
    ...r, canceled: true, branchId, observedStopDelayMs: obs, elapsedMs: elapsed, observationMismatch, elapsedSource: "master-computed", deferred: longWork, mayExceed10s, guaranteedWithin10s, interruptAttempted, sideEffects: effects, observationSource: "worker-declared",
    lease: ns.branches[branchId].lease || null, branchStatus: ns.branches[branchId].status,
    latencyObservation: { observedStopDelayMs: obs, elapsedMs: elapsed, observationMismatch, guaranteedWithin10s, mayExceed10s, source: "worker-declared", elapsedSource: "master-computed", note: "层A账本围栏≤10s确定性（master-observed）；层B安全点停手，长调用实际停手可能 >10s（观测值 worker-declared 披露，不宣称自动 10s 内停手）；elapsedMs 为 master 可算（at-requestedAt），与自报不一致时 observationMismatch=true" },
  };
}

/** 层 A 账本围栏（≤10s 确定性）：写入 cancel_requested 即刻生效，返回 deadlineAt 与 fenceEffectiveMs=0 观测。 */
export function cancelFence(state, { requestedAt = Date.now(), actor = "master", now = requestedAt } = {}) {
  const r = fenceLedgerForCancel(state, { requestedAt, actor, now });
  if (!r.ok) return r;
  const fence = r.state.fence || null;
  const reqAt = fence ? Number(fence.requestedAt) || requestedAt : requestedAt;
  const fee = Math.max(0, atOf(now) - atOf(requestedAt));
  return {
    ...r,
    layerA: {
      mode: "ledger-fence", requestedAt: reqAt, deadlineAt: reqAt + CANCEL_FENCE_MAX_MS, fenceEffectiveMs: 0, observedFenceEffectiveMs: fee, maxMs: CANCEL_FENCE_MAX_MS, guaranteedWithinMax: true, source: "master-observed",
      note: "cancel_requested 写入即生效：≤10000ms 内该目标分支后续非终态事件被拒（GOAL_FENCED）+ 审计；层 A 确定性保证",
    },
  };
}

/** 无租约泄漏审计：活跃租约须属于非终态分支且 holder===worker；过期未标记 → pendingExpiry；leaked 列表须为空（leakCount=0）。 */
export function leaseAudit(state, { now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const at = atOf(now);
  const active = [];
  const released = [];
  const expired = [];
  const pendingExpiry = [];
  const leaked = [];
  const branches = {};
  for (const id of Object.keys(state.branches)) {
    const b = state.branches[id];
    const info = inspectLease(state, { branchId: id, now: at });
    branches[id] = { worker: b.worker, status: b.status, lease: b.lease ? clone(b.lease) : null, active: info.active, expired: info.expired, markedExpired: info.markedExpired, released: info.released, heartbeatLost: info.heartbeatLost, remainingMs: info.remainingMs, holderMatchesWorker: info.holderMatchesWorker, takeoverCount: Number(b.takeoverCount) || 0, reassignCount: Number(b.reassignCount) || 0 };
    if (info.active) active.push(id);
    else if (info.released) released.push(id);
    else if (info.expired) { expired.push(id); if (!info.markedExpired) pendingExpiry.push(id); }
    if (info.active && ["done", "failed", "canceled"].includes(b.status)) leaked.push({ branchId: id, reason: "active-lease-on-terminal-branch", status: b.status });
    if (info.active && !info.holderMatchesWorker) leaked.push({ branchId: id, reason: "holder-worker-mismatch", holder: info.lease ? info.lease.holder : "", worker: b.worker });
    if (b.lease && b.lease.holder && b.lease.releasedAt == null && b.lease.expiredAt == null && info.lease && Number(b.lease.expiresAt) <= at && b.lease.holder !== b.worker) leaked.push({ branchId: id, reason: "expired-lease-holder-mismatch", holder: b.lease.holder, worker: b.worker });
  }
  return { ok: true, now: at, heartbeatMs: LEASE_HEARTBEAT_MS, timeoutMs: LEASE_TIMEOUT_MS, active, released, expired, pendingExpiry, leaked, leakCount: leaked.length, branches };
}

export { appendLedgerEvent, fenceLedgerForCancel, evaluateJoin };
