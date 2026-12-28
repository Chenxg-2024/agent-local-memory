// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T408：master 仲裁（all/any/quorum 汇合、部分失败重试/保留证据不伪造成功、无法收敛升级用户七要素或 GLM 复核）；
// 取消入口（任一授权会话/CLI/MCP 合法取消→校验归属/goalId→立即写 cancel_requested + 层 A 账本围栏 ≤10s；MCP 非用户通道须用户通道令牌校验）；
// 取消兄弟 cancelSiblings 按配置（master 发起取消→兄弟分支心跳/安全点停手并上报 canceled）；汇总后 P2-CANCEL-CHECK 仅终态路由 canceled（不归档 accepted）；结果可解释（explain/evidence）。
import {
  appendLedgerEvent, evaluateJoin, isLedgerAuthorizedActor, WORKER_ID_RE, LEASE_TIMEOUT_MS, LEASE_HEARTBEAT_MS,
} from "./goal-ledger.mjs";
import { cancelFence, CANCEL_FENCE_MAX_MS } from "./goal-lease.mjs";
import { longTermTextSha256 } from "./longterm-memory.mjs";

export const ARBITER_SCHEMA = "goal-arbiter/1";
export const PARTIAL_FAILURE_POLICIES = Object.freeze(["retry", "fail"]);
export const ESCALATE_TARGETS = Object.freeze(["user", "glm"]);
export const CANCEL_CHECKPOINT = "P2-CANCEL-CHECK";

function isLedger(state) {
  return !!(state && typeof state === "object" && state.schema === "goal-ledger/1" && Array.isArray(state.events) && state.branches && typeof state.branches === "object");
}
function clone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return { ...v }; }
}
function atOf(now) {
  return Number.isFinite(Number(now)) ? Number(now) : Date.now();
}
function hash(parts) {
  return longTermTextSha256(parts.join("|")).slice(0, 12);
}
/** 稳定状态签名（不含 revision/events）：用于升级 briefId 与升级事件幂等键，保证同状态重复仲裁不双写、briefId 一致。 */
function stateSignature(state) {
  const parts = Object.keys(state.branches).sort().map((id) => {
    const b = state.branches[id];
    return [id, b.status, b.worker || "", b.failure ? b.failure.error : "", String(Number(b.attempts) || 0), String(Array.isArray(b.failures) ? b.failures.length : 0)].join(":");
  });
  return [state.goalId, "p=" + state.parallel.policy, "q=" + (state.parallel.quorum == null ? "" : state.parallel.quorum), state.fence ? "f=" + state.fence.status : "f=", parts.join(",")].join("|");
}
/** 分支摘要（用于 explain / branchesSummary / 升级证据）。 */
export function summarizeBranches(branches) {
  const out = {};
  for (const id of Object.keys(branches || {})) {
    const b = branches[id];
    out[id] = {
      status: b.status, worker: b.worker, progressCount: Number(b.progressCount) || 0,
      result: b.result === undefined ? null : clone(b.result),
      failure: b.failure ? clone(b.failure) : null,
      failures: Array.isArray(b.failures) ? clone(b.failures) : [],
      attempts: Number(b.attempts) || 0, retryCount: Number(b.retryCount) || 0,
      observedStopDelayMs: b.observedStopDelayMs == null ? null : Number(b.observedStopDelayMs),
      cancelSource: b.cancelSource || null,
      leaseHolder: b.lease ? b.lease.holder : null, leaseReleasedAt: b.lease ? b.lease.releasedAt : null,
    };
  }
  return out;
}

/** 纯计算：当前账本是否已满足 join 策略（不写事件；用于 any/quorum 在仍有运行中分支时提前汇合，避免 wait 误判）。 */
function joinSatisfied(state) {
  const ids = Object.keys(state.branches);
  const done = ids.filter((id) => state.branches[id].status === "done").length;
  const total = ids.length;
  const pol = state.parallel.policy;
  if (pol === "all") return done === total;
  if (pol === "any") return done >= 1;
  if (pol === "quorum") return done >= Number(state.parallel.quorum || total + 1);
  return false;
}

/** 取消发起者元数据（最后一条 cancel.requested.meta；无 meta 时缺省 state.master / via master-fallback；T409 前置修 T408 r2 P3-1）。 */
function cancelRequester(state) {
  const metaEv = (state.events || []).filter((e) => e.type === "master.note" && e.payload && e.payload.kind === "cancel.requested.meta").slice(-1)[0] || null;
  const by = metaEv && metaEv.payload.requestedBy ? metaEv.payload.requestedBy : state.master;
  const decl = metaEv && metaEv.payload.actorDeclaredBy ? metaEv.payload.actorDeclaredBy : by;
  const via = metaEv && metaEv.payload.via ? metaEv.payload.via : "master-fallback";
  return { requestedBy: by, actorDeclaredBy: decl, via };
}

/** 取消入口（账本层）：校验 goalId 归属与 actor 授权（授权会话/CLI/master 或 MCP 持用户通道令牌校验通过）→ 立即写 cancel_requested + 层 A 围栏（fenceEffectiveMs=0，≤10s 拒收后续事件）；未授权拒绝并审计（不改 events/revision）。 */
export function requestCancelAtLedger(state, { goalId, actor, declaredActor = "", userConfirmToken = "", tokenVerifier = null, reason = "", declaredBranches = null, now = Date.now() } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const at = atOf(now);
  const gid = String(goalId == null ? "" : goalId).trim();
  if (!gid || gid !== state.goalId) return { ok: false, code: "GOAL_MISMATCH", applied: false, goalId: gid, activeGoalId: state.goalId };
  const act = String(actor == null ? "" : actor).trim();
  const decl = String(declaredActor == null ? "" : declaredActor).trim();
  const authRole = isLedgerAuthorizedActor(act, state.master);
  let via = "";
  if (authRole) via = "authorized-actor";
  else {
    const tok = String(userConfirmToken == null ? "" : userConfirmToken).trim();
    const tokOk = !!(tok && typeof tokenVerifier === "function" && tokenVerifier({ token: tok, goalId: state.goalId, action: "cancel" }) === true);
    if (tokOk) via = "user-confirm-token";
  }
  if (!via) {
    const ns = clone(state);
    const audit = { event: "goal.cancel.denied", goalId: state.goalId, actor: act, actorDeclaredBy: decl || act, reason: String(reason || "unauthorized").slice(0, 160), code: "UNAUTHORIZED_CANCEL", at };
    ns.audit = [...(ns.audit || []), audit].slice(-200);
    return { ok: false, code: "UNAUTHORIZED_CANCEL", applied: false, audit, state: ns, revision: state.revision };
  }
  const existing = state.fence && ["cancel_requested", "canceled"].includes(String(state.fence.status || "")) ? state.fence : null;
  if (existing) {
    const reqAt = Number(existing.requestedAt) || at;
    return {
      ok: true, alreadyRequested: true, status: existing.status, fence: clone(existing),
      layerA: { mode: "ledger-fence", requestedAt: reqAt, deadlineAt: reqAt + CANCEL_FENCE_MAX_MS, maxMs: CANCEL_FENCE_MAX_MS, fenceEffectiveMs: 0, source: "master-observed" },
      requestedBy: act, actorDeclaredBy: decl || act, via, state, revision: state.revision,
    };
  }
  // 账本事件 actor：授权角色直接记录真实 actor；非授权（MCP+令牌）由 master 代写并在 master.note 记录 requestedBy/actorDeclaredBy/via。
  const eventActor = authRole ? act : state.master;
  const cf = cancelFence(state, { requestedAt: at, actor: eventActor, now: at });
  if (!cf.ok) return cf;
  const declared = Array.isArray(declaredBranches) && declaredBranches.length
    ? declaredBranches.map(String).filter((b) => Object.prototype.hasOwnProperty.call(cf.state.branches, b))
    : Object.keys(cf.state.branches);
  const meta = { kind: "cancel.requested.meta", requestedBy: act, actorDeclaredBy: decl || act, via, requestedAt: at, declaredBranches: declared, reason: String(reason || "").slice(0, 160), source: "master-observed" };
  const metaRes = appendLedgerEvent(cf.state, { type: "master.note", actor: eventActor, at, idempotencyKey: "cancel-meta:" + cf.state.goalId + ":" + at, payload: meta }, { now: at });
  const cur = metaRes.ok ? metaRes.state : cf.state;
  return {
    ok: true, alreadyRequested: false, status: "cancel_requested", fence: clone(cur.fence), layerA: cf.layerA,
    event: cf.event, metaEvent: metaRes.ok ? metaRes.event || null : null,
    requestedBy: act, actorDeclaredBy: decl || act, via, declaredBranches: declared,
    notifyBranches: declared, state: cur, revision: cur.revision,
    latencyObservation: { source: "master-observed", note: "层A账本围栏写入即生效（fenceEffectiveMs=0，≤10s 拒收该目标后续非终态事件）；层B由分支心跳5s/安全点停手并上报 canceled（长调用可 >10s，不宣称自动 10s 内停手）" },
  };
}

/** T408：重试失败分支（仅 master；仅 failed；保留失败历史 b.failures 与 branch.failed 事件证据，不伪造成功；新 worker/新租约/attempts+1）。 */
export function retryFailedBranch(state, { branchId, toHolder = "", actor = "master", now = Date.now(), reason = "" } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const b = state.branches[branchId];
  if (!b) return { ok: false, code: "INVALID_BRANCH", branchId };
  const at = atOf(now);
  const a = String(actor == null ? "" : actor).trim();
  if (!isLedgerAuthorizedActor(a, state.master)) return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, actor: a };
  if (b.status !== "failed") return { ok: false, code: "BRANCH_NOT_FAILED", applied: false, branchId, status: b.status };
  const attempt = (Number(b.attempts) || 0) + 1;
  const to = String(toHolder || ("worker:" + branchId + "-r" + attempt)).trim();
  if (!WORKER_ID_RE.test(to)) return { ok: false, code: "INVALID_WORKER", applied: false, worker: to };
  const r = appendLedgerEvent(state, { type: "branch.retried", branchId, actor: a, at, idempotencyKey: "retry:" + branchId + ":" + attempt + ":" + state.revision, payload: { toHolder: to, fromWorker: b.worker, attempt, previousFailure: b.failure ? clone(b.failure) : null, reason: String(reason || "").slice(0, 160), timeoutMs: LEASE_TIMEOUT_MS } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || state;
  return { ...r, branchId, toHolder: to, attempt, failures: clone(ns.branches[branchId].failures || []), lease: ns.branches[branchId].lease || null };
}

/** P2-CANCEL-CHECK 终态路由（仅取消终态）：fence 存在且无 running/pending 分支 → finalize cancelled（不归档 accepted）；未 fork（无运行分支）直接 finalize；仍有无未决分支 → BRANCHES_PENDING（不 finalize）；无 fence → NOT_CANCELED。
 *  r2 P2-1：force=true 时 master 可对“租约已过期 或 deadline（cancel_requested+10000）已过”的 running/pending 分支强制收口写 branch.canceled（source=master-forced、forced=true、basis=lease-expired|deadline-elapsed、lease 信息、elapsedMs，带审计），使 worker 失联场景仍可收口到 canceled。 */
export function routeCancelCheckpoint(state, { actor = "master", now = Date.now(), force = false, reason = "" } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const at = atOf(now);
  const a = String(actor == null ? "" : actor).trim();
  if (!isLedgerAuthorizedActor(a, state.master)) return { ok: false, code: "UNAUTHORIZED_MASTER_ACTION", applied: false, actor: a };
  const fence = state.fence && ["cancel_requested", "canceled"].includes(String(state.fence.status || "")) ? state.fence : null;
  if (!fence) return { ok: false, code: "NOT_CANCELED", checkpoint: CANCEL_CHECKPOINT, applied: false };
  const ids = Object.keys(state.branches);
  if (fence.status === "canceled") {
    const req0 = cancelRequester(state);
    return { ok: true, alreadyFinalized: true, route: "canceled", checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, fence: clone(fence), state, revision: state.revision, branchesSummary: summarizeBranches(state.branches), pendingBranches: [], forced: [], notForked: !(state.fork && state.fork.done), requestedBy: req0.requestedBy, actorDeclaredBy: req0.actorDeclaredBy, via: req0.via };
  }
  const requestedAt = Number(fence.requestedAt) || at;
  const deadlineAt = requestedAt + CANCEL_FENCE_MAX_MS;
  const notForked = !(state.fork && state.fork.done);
  let cur = state;
  const forced = [];
  if (!notForked && force === true) {
    for (const id of ids) {
      const b = cur.branches[id];
      if (!["pending", "running"].includes(b.status)) continue;
      const lease = b.lease || null;
      const leaseExpired = !!(lease && lease.releasedAt == null && (lease.expiredAt != null || at >= Number(lease.expiresAt)));
      const deadlineElapsed = at >= deadlineAt;
      if (!leaseExpired && !deadlineElapsed) continue;
      const basis = leaseExpired ? "lease-expired" : "deadline-elapsed";
      const elapsed = Math.max(0, at - requestedAt);
      const r = appendLedgerEvent(cur, { type: "branch.canceled", branchId: id, actor: state.master, at, idempotencyKey: "force-cancel:" + id + ":" + String(requestedAt), payload: { observedStopDelayMs: elapsed, elapsedMs: elapsed, observationMismatch: false, source: "master-forced", elapsedSource: "master-computed", forced: true, safePoint: false, deferred: true, activeWork: "unknown", mayExceed10s: elapsed > CANCEL_FENCE_MAX_MS, basis, lease: lease ? { leaseId: lease.leaseId, holder: lease.holder, expiresAt: lease.expiresAt, expiredAt: lease.expiredAt == null ? null : lease.expiredAt } : null, reason: String(reason || "master force-cancel stale branch").slice(0, 160), requestedAt, deadlineAt, checkpoint: CANCEL_CHECKPOINT } }, { now: at });
      if (!r.ok) return { ok: false, code: r.code, applied: false, state: r.state || cur, revision: r.revision == null ? cur.revision : r.revision, forced };
      if (r.applied) { cur = r.state; forced.push({ branchId: id, basis, elapsedMs: elapsed, holder: lease ? lease.holder : null, leaseExpired, deadlineElapsed, source: "master-forced" }); }
    }
  }
  const pending = notForked ? [] : ids.filter((id) => ["pending", "running"].includes(cur.branches[id].status));
  if (pending.length) {
    return { ok: false, code: "BRANCHES_PENDING", applied: false, route: "await-cancel", checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, pendingBranches: pending, branchesSummary: summarizeBranches(cur.branches), forced, notForked, state: cur, revision: cur.revision, deadlineAt };
  }
  // T409 前置（T408 r2 P3-1）：无 cancel.requested.meta 时缺省 master / master-fallback（不再 null）。
  const req = cancelRequester(cur);
  const requestedBy = req.requestedBy;
  const actorDeclaredBy = req.actorDeclaredBy;
  const via = req.via;
  const summary = summarizeBranches(cur.branches);
  const r = appendLedgerEvent(cur, { type: "goal.cancel.finalized", actor: state.master, at, idempotencyKey: "cancel-final:" + cur.goalId, payload: { checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, requestedAt, canceledAt: at, requestedBy, actorDeclaredBy, via, forced: forced.map((x) => ({ branchId: x.branchId, basis: x.basis, source: x.source, elapsedMs: x.elapsedMs })), notForked, branchesSummary: summary } }, { now: at });
  if (!r.ok) return r;
  const ns = r.state || cur;
  const dup = r.duplicate === true;
  return { ok: true, alreadyFinalized: dup, route: "canceled", checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, fence: clone(ns.fence), state: ns, revision: ns.revision, branchesSummary: summary, pendingBranches: [], forced, notForked, requestedBy, actorDeclaredBy, via, deadlineAt, event: r.event || null, duplicate: dup };
}

/** 升级七要素决策简报（用户拍板或 GLM 复核）：A–E 五档 + 明确推荐 + 不决定影响 + 证据事件。 */
export function buildEscalationBrief(state, { reason = "", escalateTo = "user", failedBranches = [], policy = "all" } = {}) {
  const target = ESCALATE_TARGETS.includes(escalateTo) ? escalateTo : "user";
  const failed = (Array.isArray(failedBranches) ? failedBranches : []).map((b) => ({ branchId: b.branchId, worker: b.worker, error: b.failure ? b.failure.error : "", attempts: Number(b.attempts) || 0, failures: Array.isArray(b.failures) ? b.failures.length : 0 }));
  const evidenceEventIds = state.events.filter((e) => ["branch.failed", "branch.retried", "master.note", "goal.cancel.requested", "goal.cancel.finalized"].includes(e.type)).map((e) => e.eventId).slice(-24);
  const briefId = "esc-" + hash([stateSignature(state), target, String(reason || "")]);
  const reasonText = String(reason || "").slice(0, 200);
  return {
    briefId, escalateTo: target, goalId: state.goalId, revision: state.revision, policy, failedBranches: failed,
    title: "并行分支部分失败/无法收敛：需要" + (target === "glm" ? "GLM 复核" : "用户拍板"),
    problem: failed.length ? ("分支失败：" + failed.map((f) => f.branchId + "(" + (f.error || "unknown") + ")").join("、") + "；join 策略 " + policy + " 未满足且无法自动收敛") : ("账本状态无法自动收敛（" + reasonText + "）"),
    whyNow: "分支已终态且无未决运行分支，继续等待不会改变结果；不处理将阻塞目标推进",
    severity: "P1", priority: "P1",
    options: [
      { key: "A", label: "重试失败分支", detail: "重派 worker 重跑失败分支（保留失败历史证据 branch.failed/b.failures）" },
      { key: "B", label: "接管/强制接管重跑", detail: "master 接管租约或强制接管后重跑失败分支" },
      { key: "C", label: "降级保留部分结果", detail: "保留已完成分支结果与失败证据，不归档 accepted，记录部分成功" },
      { key: "D", label: "自定义", detail: "用户给出自定义处理方式（范围/约束/验收三元组）" },
      { key: "E", label: "取消目标", detail: "写入 cancel_requested → 层 A 围栏 → 分支安全点 canceled → 终态 canceled（不归档 accepted）" },
    ],
    recommendation: "A（重试失败分支；重试次数已用尽时选 E 取消或 C 降级）",
    impactIfUndecided: "目标停留在未汇合状态；分支结果与失败证据保留，但无法进入验收/归档",
    undecided: ["失败分支处理方式（A–E）", "是否继续重试/接管或取消目标"],
    reason: reasonText, evidenceEventIds, sevenElements: { problem: true, whyNow: true, severity: true, options: 5, recommendation: true, impactIfUndecided: true, undecided: true },
    schema: ARBITER_SCHEMA,
  };
}

function doEscalate(state, { failed, pol, escalateTo, reason, at, baseExplain }) {
  const target = ESCALATE_TARGETS.includes(escalateTo) ? escalateTo : "user";
  const failedDetails = failed.map((id) => ({ branchId: id, worker: state.branches[id].worker, failure: state.branches[id].failure, attempts: Number(state.branches[id].attempts) || 0, failures: Array.isArray(state.branches[id].failures) ? state.branches[id].failures : [] }));
  const brief = buildEscalationBrief(state, { reason, escalateTo: target, failedBranches: failedDetails, policy: state.parallel.policy });
  const ev = appendLedgerEvent(state, { type: "master.note", actor: state.master, at, idempotencyKey: "escalate:" + hash([stateSignature(state), target, String(reason || "")]), payload: { kind: "arbitration.escalated", escalateTo: target, briefId: brief.briefId, reason: brief.reason, failedBranches: failed, policy: pol, joinPolicy: state.parallel.policy, checkpoint: "escalation" } }, { now: at });
  if (!ev.ok) return { ok: false, code: ev.code, applied: false, state: ev.state || state };
  const ns = ev.state || state;
  const duplicate = ev.duplicate === true;
  return {
    ok: true, action: "escalate", escalateTo: target, brief, policy: pol, failed, duplicate, state: ns, revision: ns.revision, event: ev.event || null,
    explain: { ...baseExplain(ns), action: "escalate", why: "部分失败/无法收敛（" + (failed.join(",") || "join 未满足") + "）：join 策略 " + state.parallel.policy + " 未满足且无法自动收敛 → 升级 " + (target === "glm" ? "GLM 复核" : "用户拍板（七要素）") + "；失败证据与事件保留", escalateTo: target, briefId: brief.briefId, evidenceEventIds: brief.evidenceEventIds, escalation: true },
  };
}

/** master 仲裁入口（可解释）：取消路径优先（P2-CANCEL-CHECK 仅终态路由 canceled）；部分失败按策略（cancelSiblings→retry→wait→join→escalate）；正常全完成→join/wait。 */
export function arbitrate(state, { actor = "master", now = Date.now(), partialFailurePolicy = "retry", maxRetries = 1, cancelSiblings = false, escalateTo = "user", reason = "", forceCancel = false } = {}) {
  if (!isLedger(state)) return { ok: false, code: "INVALID_LEDGER" };
  const at = atOf(now);
  const a = String(actor == null ? "" : actor).trim();
  if (!isLedgerAuthorizedActor(a, state.master)) return { ok: false, code: "UNAUTHORIZED_ARBITRATION", applied: false, actor: a };
  const pol = PARTIAL_FAILURE_POLICIES.includes(partialFailurePolicy) ? partialFailurePolicy : "retry";
  const baseExplain = (cur) => ({ goalId: cur.goalId, revision: cur.revision, policy: cur.parallel.policy, quorum: cur.parallel.quorum, branches: summarizeBranches(cur.branches), join: clone(cur.join), fence: cur.fence ? clone(cur.fence) : null });
  // 1) 取消路径：fence 存在 → P2-CANCEL-CHECK 仅终态路由 canceled（不进入 accepted）
  const fence = state.fence && ["cancel_requested", "canceled"].includes(String(state.fence.status || "")) ? state.fence : null;
  if (fence) {
    const rc = routeCancelCheckpoint(state, { actor: a, now: at, force: forceCancel === true, reason });
    if (rc.ok) {
      return {
        ok: true, action: "canceled", route: "canceled", checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, alreadyFinalized: rc.alreadyFinalized === true,
        fence: rc.fence, branchesSummary: rc.branchesSummary, pendingBranches: [], forced: rc.forced || [], notForked: rc.notForked === true, requestedBy: rc.requestedBy || null, actorDeclaredBy: rc.actorDeclaredBy || null, via: rc.via || null,
        state: rc.state, revision: rc.revision, event: rc.event || null,
        explain: { ...baseExplain(rc.state), action: "canceled", why: rc.notForked ? "cancel_requested 存在且尚未 fork（无运行分支）：P2-CANCEL-CHECK 直接终态路由 canceled（accepted=false/archived=false）" : "cancel_requested 存在且无 running/pending 分支" + ((rc.forced && rc.forced.length) ? "（含 master 强制收口 " + rc.forced.map((x) => x.branchId + ":" + x.basis).join(",") + "）" : "") + "：P2-CANCEL-CHECK 仅终态路由 canceled（accepted=false/archived=false；已完成分支结果保留但不归档 accepted）", checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, branchesSummary: rc.branchesSummary, forced: rc.forced || [], notForked: rc.notForked === true, requestedBy: rc.requestedBy || null },
      };
    }
    const rcState = rc.state || state;
    return {
      ok: false, code: rc.code, action: "await-cancel", checkpoint: CANCEL_CHECKPOINT, accepted: false, archived: false, pendingBranches: rc.pendingBranches || [], forced: rc.forced || [], deadlineAt: rc.deadlineAt, state: rcState, revision: rc.revision == null ? state.revision : rc.revision,
      explain: { ...baseExplain(rcState), action: "await-cancel", why: "cancel_requested 存在但仍有未上报 canceled 的运行中分支：" + (rc.pendingBranches || []).join(",") + "（等待分支心跳 5s/安全点停手并上报 canceled；不 finalize、不 accepted；租约过期或 deadline=" + (rc.deadlineAt || 0) + " 已过后 master 可用 forceCancel=true 强制收口，source=master-forced 带审计）", checkpoint: CANCEL_CHECKPOINT, pendingBranches: rc.pendingBranches || [], forced: rc.forced || [], deadlineAt: rc.deadlineAt, accepted: false },
    };
  }
  const ids = Object.keys(state.branches);
  const open = ids.filter((id) => ["pending", "running"].includes(state.branches[id].status));
  const failed = ids.filter((id) => state.branches[id].status === "failed");
  // 2) 失败分支
  if (failed.length) {
    // 2a) cancelSiblings=true：master 立即发起取消（cancel_requested + 层 A 围栏 → 兄弟分支心跳/安全点停手并上报 canceled）
    if (cancelSiblings === true) {
      // r2 P3-2：只声明仍需取消的 running/pending 兄弟分支（已失败分支保留证据、不列为要取消）；notifyBranches 返回分支 id 列表。
      const cancelTargets = ids.filter((id) => ["pending", "running"].includes(state.branches[id].status));
      const cr = requestCancelAtLedger(state, { goalId: state.goalId, actor: state.master, declaredActor: state.master, reason: "cancelSiblings: 分支失败 " + failed.join(",") + (reason ? "；" + reason : ""), declaredBranches: cancelTargets, now: at });
      if (!cr.ok) return { ok: false, code: cr.code, applied: false, state: cr.state || state };
      return {
        ok: true, action: "cancel-requested", cancelSiblings: true, fence: cr.fence, layerA: cr.layerA, state: cr.state, revision: cr.revision, event: cr.event || null, metaEvent: cr.metaEvent || null, notifyBranches: cr.notifyBranches, declaredBranches: cr.declaredBranches,
        explain: { ...baseExplain(cr.state), action: "cancel-requested", why: "分支失败 " + failed.join(",") + " 且 cancelSiblings=true：master 发起取消（cancel_requested + 层 A 围栏 ≤10s）；兄弟分支（" + (cancelTargets.join(",") || "无") + "）在心跳 5s/安全点停手并上报 canceled；汇总后 P2-CANCEL-CHECK 仅终态路由 canceled", cancelSiblings: true, failed, cancelTargets, layerA: cr.layerA, notifyBranches: cr.notifyBranches },
      };
    }
    // 2b) retry 策略：对 attempts < maxRetries 的失败分支重试（保留失败历史；一次仲裁返回 retry，后续再仲裁）
    if (pol === "retry") {
      const retryable = failed.filter((id) => (Number(state.branches[id].attempts) || 0) < maxRetries);
      if (retryable.length) {
        let cur = state;
        const retried = [];
        for (const id of retryable) {
          const rr = retryFailedBranch(cur, { branchId: id, actor: state.master, now: at, reason: reason || "master arbitration retry" });
          if (!rr.ok) return { ok: false, code: rr.code, applied: false, branchId: id, state: cur, revision: cur.revision };
          if (rr.applied) { cur = rr.state; retried.push({ branchId: id, toHolder: rr.toHolder, attempt: rr.attempt, eventId: rr.event ? rr.event.eventId : "", failures: rr.failures }); }
        }
        if (retried.length) {
          return {
            ok: true, action: "retry", policy: pol, retried, state: cur, revision: cur.revision,
            explain: { ...baseExplain(cur), action: "retry", why: "部分失败（" + failed.join(",") + "）且 attempts<maxRetries=" + maxRetries + "：master 按 retry 策略重派失败分支（保留失败历史与 branch.failed 证据；新 worker/新租约/attempts+1）", retried: retried.map((x) => x.branchId + "->" + x.toHolder), maxRetries },
          };
        }
      }
    }
    // 2c) any/quorum 已满足（如 any 有 done）：即使仍有运行中分支也可汇合（不伪造成功，失败证据保留）
    if (joinSatisfied(state)) {
      const je = evaluateJoin(state, { now: at });
      if (!je.ok) return { ok: false, code: je.code, applied: false, state: je.state || state };
      return {
        ok: true, action: "join", joined: true, policy: pol, winners: je.winners, failed: je.failed, canceled: je.canceled, exitReached: je.exitReached, state: je.state, revision: je.revision, event: je.event || null,
        explain: { ...baseExplain(je.state), action: "join", why: "部分失败（" + failed.join(",") + "）但 join 策略 " + state.parallel.policy + " 已满足（winners=" + je.winners.join(",") + "）：按策略汇合；失败分支事件与证据保留（不伪造成功）", winners: je.winners, failed: je.failed, exitReached: je.exitReached },
      };
    }
    // 2d) 仍有运行中分支：等待（不提前结论、不写仲裁结论事件）
    if (open.length) {
      return {
        ok: true, action: "wait", policy: pol, open, failed, state, revision: state.revision,
        explain: { ...baseExplain(state), action: "wait", why: "存在失败分支（" + failed.join(",") + "）但仍有运行中分支（" + open.join(",") + "）：继续等待（retry 已用尽或策略=" + pol + "）", open, failed },
      };
    }
    // 2e) 无运行中分支且未满足：评估 join（终态 unsatisfied）→ 升级（用户七要素 / GLM 复核）
    const je = evaluateJoin(state, { now: at });
    if (!je.ok) return { ok: false, code: je.code, applied: false, state: je.state || state };
    if (je.satisfied) {
      return {
        ok: true, action: "join", joined: true, policy: pol, winners: je.winners, failed: je.failed, canceled: je.canceled, exitReached: je.exitReached, state: je.state, revision: je.revision, event: je.event || null,
        explain: { ...baseExplain(je.state), action: "join", why: "部分失败（" + failed.join(",") + "）但 join 策略 " + state.parallel.policy + " 已满足（winners=" + je.winners.join(",") + "）：按策略汇合；失败分支事件与证据保留（不伪造成功）", winners: je.winners, failed: je.failed, exitReached: je.exitReached },
      };
    }
    return doEscalate(je.state || state, { failed, pol, escalateTo, reason: reason || ("join 策略 " + state.parallel.policy + " 未满足；失败分支 " + failed.join(",") + " 重试已用尽或策略=" + pol), at, baseExplain });
  }
  // 3) 无失败分支
  if (joinSatisfied(state)) {
    const je = evaluateJoin(state, { now: at });
    if (!je.ok) return { ok: false, code: je.code, applied: false, state: je.state || state };
    return {
      ok: true, action: "join", joined: true, policy: pol, winners: je.winners, failed: je.failed, canceled: je.canceled, exitReached: je.exitReached, state: je.state, revision: je.revision, event: je.event || null,
      explain: { ...baseExplain(je.state), action: "join", why: "全部分支终态且 join 策略 " + state.parallel.policy + " 满足（winners=" + je.winners.join(",") + "）：汇合", winners: je.winners, failed: je.failed, exitReached: je.exitReached },
    };
  }
  if (open.length) {
    return {
      ok: true, action: "wait", policy: pol, open, state, revision: state.revision,
      explain: { ...baseExplain(state), action: "wait", why: "分支运行中（" + open.join(",") + "）：等待完成", open },
    };
  }
  const je = evaluateJoin(state, { now: at });
  if (!je.ok) return { ok: false, code: je.code, applied: false, state: je.state || state };
  if (je.satisfied) {
    return {
      ok: true, action: "join", joined: true, policy: pol, winners: je.winners, failed: je.failed, canceled: je.canceled, exitReached: je.exitReached, state: je.state, revision: je.revision, event: je.event || null,
      explain: { ...baseExplain(je.state), action: "join", why: "全部分支终态且 join 策略 " + state.parallel.policy + " 满足（winners=" + je.winners.join(",") + "）：汇合", winners: je.winners, failed: je.failed, exitReached: je.exitReached },
    };
  }
  // 无失败但 join 未满足（例如存在非取消路径的 canceled 分支）→ 升级
  return doEscalate(je.state || state, { failed: [], pol, escalateTo, reason: reason || ("join 策略 " + state.parallel.policy + " 未满足且无失败分支（可能含 canceled 分支）"), at, baseExplain });
}

export { appendLedgerEvent, evaluateJoin };
