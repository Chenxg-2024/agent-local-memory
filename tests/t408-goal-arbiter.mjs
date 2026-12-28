// Author: Ansel · Chen
// T408：master 仲裁（all/any/quorum 汇合、部分失败 retry/fail 保留证据不伪造成功、无法收敛升级用户七要素或 GLM 复核）、取消入口授权与层 A 围栏 ≤10s、
// 取消兄弟 cancelSiblings 按配置、层 B 安全点停手并上报 canceled、P2-CANCEL-CHECK 仅终态路由 canceled（不归档 accepted）、结果可解释。
import { readFileSync } from "node:fs";
import {
  createParallelLedger, forkLedger, assignWorker, submitBranchEvent, evaluateJoin, fenceLedgerForCancel, LEASE_HEARTBEAT_MS,
} from "../engine/goal-ledger.mjs";
import { acquireLease, leaseHeartbeat, reportCanceledAtSafePoint, cancelFence, leaseAudit } from "../engine/goal-lease.mjs";
import {
  ARBITER_SCHEMA, PARTIAL_FAILURE_POLICIES, ESCALATE_TARGETS, CANCEL_CHECKPOINT, summarizeBranches,
  requestCancelAtLedger, retryFailedBranch, routeCancelCheckpoint, buildEscalationBrief, arbitrate,
} from "../engine/goal-arbiter.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const NEW = (extra = {}) => { const r = createParallelLedger({ goalId: "goal-t408", now: 1000, ...extra }); if (!r.ok) throw new Error("create"); return r.state; };
const FORKED = (extra = {}) => { const f = forkLedger(NEW(extra), { actor: "master", now: 1001 }); if (!f.ok) throw new Error("fork"); return f.state; };
const FAILAT = (s, branchId, actor, error, ikey, at = 2000) => submitBranchEvent(s, { branchId, type: "branch.failed", actor, payload: { error }, idempotencyKey: ikey, at });
const FAILS = (s, branchId, error, ikey, at = 2000) => FAILAT(s, branchId, "worker:" + branchId, error, ikey, at);
const DONE = (s, branchId, result, ikey, at = 2000, actor = null) => submitBranchEvent(s, { branchId, type: "branch.result", actor: actor || ("worker:" + branchId), payload: { result }, idempotencyKey: ikey, at });

try {
  // 1) 常量与流程配置一致
  const flow = JSON.parse(readFileSync(new URL("../../../docs/spec-kit/specs/008-1.6.0-fixed-r2/flows/parallel-goal/flow.json", import.meta.url), "utf8"));
  const par = flow.parallel[0];
  check("常量/流程配置：ARBITER_SCHEMA=goal-arbiter/1、PARTIAL_FAILURE_POLICIES=[retry,fail]、ESCALATE_TARGETS=[user,glm]、CANCEL_CHECKPOINT=P2-CANCEL-CHECK；flow.parallel[0] cancelSiblings=false、arbitration.arbiter=master、policy=all；账本默认 all",
    ARBITER_SCHEMA === "goal-arbiter/1" && JSON.stringify([...PARTIAL_FAILURE_POLICIES]) === JSON.stringify(["retry", "fail"]) && JSON.stringify([...ESCALATE_TARGETS]) === JSON.stringify(["user", "glm"]) && CANCEL_CHECKPOINT === "P2-CANCEL-CHECK" && par.cancelSiblings === false && par.arbitration && par.arbitration.arbiter === "master" && par.policy === "all" && NEW().parallel.policy === "all",
    JSON.stringify({ pol: PARTIAL_FAILURE_POLICIES, esc: ESCALATE_TARGETS, flow: { cancelSiblings: par.cancelSiblings, arbiter: par.arbitration && par.arbitration.arbiter } }));

  // 2) 正常仲裁 join
  let s2 = FORKED();
  s2 = DONE(s2, "b1", "r1", "a2-b1").state; s2 = DONE(s2, "b2", "r2", "a2-b2").state; s2 = DONE(s2, "b3", "r3", "a2-b3").state;
  const a2 = arbitrate(s2, { now: 5000 });
  check("正常仲裁 join：三分支 done → action=join、joined=true、winners=[b1,b2,b3]、failed=[]、exitReached=true、state.exit.reached=true、事件 join.joined、revision+1；explain：action=join、policy=all、why 含 满足/winners、branches.b1.status=done、winners 一致",
    a2.ok === true && a2.action === "join" && a2.joined === true && JSON.stringify(a2.winners) === JSON.stringify(["b1", "b2", "b3"]) && Array.isArray(a2.failed) && a2.failed.length === 0 && a2.exitReached === true && a2.state.exit.reached === true && a2.event && a2.event.type === "join.joined" && a2.revision === s2.revision + 1 && a2.explain && a2.explain.action === "join" && a2.explain.policy === "all" && a2.explain.why.includes("满足") && a2.explain.branches.b1.status === "done" && JSON.stringify(a2.explain.winners) === JSON.stringify(["b1", "b2", "b3"]),
    JSON.stringify({ action: a2.action, winners: a2.winners, exit: a2.exitReached, why: a2.explain && a2.explain.why }));

  // 3) 部分失败·any 策略可汇合（不伪造成功）
  let s3 = FORKED({ policy: "any" });
  s3 = FAILS(s3, "b1", "boom-any", "a3-f1").state; s3 = DONE(s3, "b2", "ok-b2", "a3-b2").state;
  const a3 = arbitrate(s3, { partialFailurePolicy: "fail", now: 5000 });
  const failedEv3 = s3.events.find((e) => e.type === "branch.failed");
  check("部分失败·any 可汇合（不伪造成功）：b1 failed(boom-any)、b2 done(ok-b2) → action=join、joined=true、winners=[b2]、failed=[b1]、exitReached=true；b1 仍 failed/failure.error=boom-any（证据保留）；b2.result=ok-b2；events 含 branch.failed(boom-any) 与 join.joined；explain.why 含 部分失败、failed=[b1]",
    a3.ok === true && a3.action === "join" && a3.joined === true && JSON.stringify(a3.winners) === JSON.stringify(["b2"]) && JSON.stringify(a3.failed) === JSON.stringify(["b1"]) && a3.exitReached === true && a3.state.branches.b1.status === "failed" && a3.state.branches.b1.failure && a3.state.branches.b1.failure.error === "boom-any" && a3.state.branches.b1.result === null && a3.state.branches.b2.result === "ok-b2" && failedEv3 && failedEv3.payload.error === "boom-any" && a3.state.events.some((e) => e.type === "join.joined") && a3.explain.why.includes("部分失败") && JSON.stringify(a3.explain.failed) === JSON.stringify(["b1"]),
    JSON.stringify({ action: a3.action, winners: a3.winners, failed: a3.failed, b1: a3.state.branches.b1.failure }));

  // 4) 部分失败·all + fail → 升级用户七要素
  let s4 = FORKED();
  s4 = FAILS(s4, "b1", "disk-full", "a4-f1").state; s4 = DONE(s4, "b2", "r2", "a4-b2").state; s4 = DONE(s4, "b3", "r3", "a4-b3").state;
  const failedEv4 = s4.events.find((e) => e.type === "branch.failed");
  const a4 = arbitrate(s4, { partialFailurePolicy: "fail", escalateTo: "user", reason: "磁盘已满无法收敛", now: 6000 });
  const br4 = a4.brief || {};
  const escEv4 = (a4.state ? a4.state.events : []).find((e) => e.type === "master.note" && e.payload && e.payload.kind === "arbitration.escalated");
  check("部分失败·all+fail→升级用户七要素：action=escalate、escalateTo=user；brief：problem 含 disk-full、whyNow/severity=P1/priority=P1、options 5 档 A–E、recommendation 含 A、impactIfUndecided 非空、undecided 非空、evidenceEventIds 含 branch.failed 事件 id、sevenElements.options=5、title 含 用户拍板、failedBranches[0]={b1,disk-full}；state：b1 仍 failed/failure.error=disk-full、exit.reached=false、无 join.joined；事件 master.note（kind=arbitration.escalated/escalateTo=user/briefId）；explain.action=escalate/escalateTo=user/briefId 一致",
    a4.ok === true && a4.action === "escalate" && a4.escalateTo === "user" && br4.problem && br4.problem.includes("disk-full") && br4.whyNow && br4.severity === "P1" && br4.priority === "P1" && Array.isArray(br4.options) && br4.options.length === 5 && br4.options.map((o) => o["key"]).join(",") === "A,B,C,D,E" && typeof br4.recommendation === "string" && br4.recommendation.includes("A") && br4.impactIfUndecided && Array.isArray(br4.undecided) && br4.undecided.length >= 1 && Array.isArray(br4.evidenceEventIds) && failedEv4 && br4.evidenceEventIds.includes(failedEv4.eventId) && br4.sevenElements && br4.sevenElements.options === 5 && br4.title.includes("用户拍板") && br4.failedBranches[0].branchId === "b1" && br4.failedBranches[0].error === "disk-full" &&
    a4.state.branches.b1.status === "failed" && a4.state.branches.b1.failure.error === "disk-full" && a4.state.exit.reached === false && !a4.state.events.some((e) => e.type === "join.joined") && escEv4 && escEv4.payload.escalateTo === "user" && escEv4.payload.briefId === br4.briefId && a4.explain.action === "escalate" && a4.explain.escalateTo === "user" && a4.explain.briefId === br4.briefId,
    JSON.stringify({ action: a4.action, esc: a4.escalateTo, opts: br4.options && br4.options.map((o) => o["key"]), eid: br4.evidenceEventIds && br4.evidenceEventIds.length, briefId: br4.briefId }));

  // 5) 部分失败·retry（一次重试动作；保留失败历史；新 worker/新租约）
  let s5 = FORKED();
  s5 = FAILS(s5, "b1", "temp-err", "a5-f1").state; s5 = DONE(s5, "b2", "r2", "a5-b2").state; s5 = DONE(s5, "b3", "r3", "a5-b3").state;
  const a5 = arbitrate(s5, { partialFailurePolicy: "retry", maxRetries: 1, now: 7000 });
  const b1r5 = a5.state ? a5.state.branches.b1 : null;
  const rEv5 = (a5.state ? a5.state.events : []).find((e) => e.type === "branch.retried");
  check("部分失败·retry 动作：b1 failed(temp-err)+b2/b3 done → action=retry、retried=[{b1, worker:b1-r1, attempt 1, failures[0].error temp-err}]；b1：status=running、worker=worker:b1-r1、attempts=1、failure=null、failures=[temp-err]、新租约 holder=worker:b1-r1/expiresAt=37000(+30000)；事件 branch.retried（fromWorker=worker:b1、previousFailure.error=temp-err、attempt=1）；b2/b3 done 保留；explain.why 含 retry/maxRetries",
    a5.ok === true && a5.action === "retry" && a5.policy === "retry" && Array.isArray(a5.retried) && a5.retried.length === 1 && a5.retried[0].branchId === "b1" && a5.retried[0].toHolder === "worker:b1-r1" && a5.retried[0].attempt === 1 && a5.retried[0].failures && a5.retried[0].failures[0].error === "temp-err" &&
    b1r5 && b1r5.status === "running" && b1r5.worker === "worker:b1-r1" && b1r5.attempts === 1 && b1r5.failure === null && Array.isArray(b1r5.failures) && b1r5.failures[0].error === "temp-err" && b1r5.lease && b1r5.lease.holder === "worker:b1-r1" && b1r5.lease.expiresAt === 37000 && rEv5 && rEv5.payload.fromWorker === "worker:b1" && rEv5.payload.previousFailure.error === "temp-err" && rEv5.payload.attempt === 1 &&
    a5.state.branches.b2.status === "done" && a5.state.branches.b3.status === "done" && a5.explain.why.includes("retry") && a5.explain.why.includes("maxRetries=1"),
    JSON.stringify({ action: a5.action, retried: a5.retried, b1: b1r5 && { st: b1r5.status, w: b1r5.worker, att: b1r5.attempts, fails: b1r5.failures && b1r5.failures.length } }));

  // 6) retry 后重试 worker 成功 → join，且旧失败证据保留（不伪造成功）
  const hb6 = leaseHeartbeat(a5.state, { branchId: "b1", holder: "worker:b1-r1", now: 7500 });
  const d6 = DONE(hb6.state, "b1", "recovered", "r6-b1", 8000, "worker:b1-r1");
  const a6 = arbitrate(d6.state, { partialFailurePolicy: "retry", maxRetries: 1, now: 8100 });
  const failEvs6 = a6.state.events.filter((e) => e.type === "branch.failed");
  check("retry 后成功 join + 证据保留：新 worker 心跳续租 ok(heartbeatCount=1, expiresAt=37500) → result(recovered) done → arbitrate → action=join、winners=[b1,b2,b3]、exitReached=true；b1.result=recovered、failures[0].error=temp-err、attempts=1；events 仍含旧 branch.failed(temp-err) 与 branch.retried（失败历史不丢、不伪造为一次成功）；explain.branches.b1.failures 长度 1",
    hb6.ok === true && hb6.lease.heartbeatCount === 1 && hb6.lease.expiresAt === 37500 && d6.ok === true && d6.state.branches.b1.status === "done" && d6.state.branches.b1.result === "recovered" && a6.ok === true && a6.action === "join" && JSON.stringify(a6.winners) === JSON.stringify(["b1", "b2", "b3"]) && a6.exitReached === true && a6.state.branches.b1.failures[0].error === "temp-err" && a6.state.branches.b1.attempts === 1 && failEvs6.some((e) => e.payload.error === "temp-err") && a6.state.events.some((e) => e.type === "branch.retried") && a6.explain.branches.b1.failures.length === 1,
    JSON.stringify({ action: a6.action, winners: a6.winners, b1: { res: a6.state.branches.b1.result, fails: a6.state.branches.b1.failures } }));

  // 7) retry 用尽 → escalate（含失败历史证据）+ 同状态重复仲裁幂等（不双写）
  const f7 = FAILAT(a5.state, "b1", "worker:b1-r1", "second-fail", "a7-f2", 9000);
  const a7 = arbitrate(f7.state, { partialFailurePolicy: "retry", maxRetries: 1, now: 9100 });
  const esc7 = a7.state && a7.state.events.find((e) => e.type === "master.note" && e.payload && e.payload.kind === "arbitration.escalated");
  const a7dup = arbitrate(a7.state, { partialFailurePolicy: "retry", maxRetries: 1, now: 9200 });
  const retryEvId7 = (f7.state.events.find((e) => e.type === "branch.retried") || {}).eventId;
  check("retry 用尽→escalate + 幂等：b1 二次失败(second-fail, attempts=1 ≥ maxRetries=1) → action=escalate、escalateTo=user；brief.failedBranches[0]={b1,error:second-fail,attempts:1,failures:1}、evidenceEventIds 含 branch.retried 事件；b1.failures[0].error=temp-err、b1.failure.error=second-fail（两条失败证据都在）；对 a7.state 重复仲裁（幂等重放）→ duplicate=true、事件数不增、briefId 一致",
    a7.ok === true && a7.action === "escalate" && a7.escalateTo === "user" && a7.brief && a7.brief.failedBranches[0].branchId === "b1" && a7.brief.failedBranches[0].error === "second-fail" && a7.brief.failedBranches[0].attempts === 1 && a7.brief.failedBranches[0].failures === 1 && retryEvId7 && a7.brief.evidenceEventIds.includes(retryEvId7) && a7.state.branches.b1.failures[0].error === "temp-err" && a7.state.branches.b1.failure.error === "second-fail" && esc7 && a7dup.ok === true && a7dup.action === "escalate" && a7dup.duplicate === true && a7dup.state.events.length === a7.state.events.length && a7dup.brief.briefId === a7.brief.briefId,
    JSON.stringify({ action: a7.action, brief: a7.brief && { f: a7.brief.failedBranches, eid: a7.brief.evidenceEventIds.length }, dup: a7dup.duplicate, events: [a7.state.events.length, a7dup.state.events.length] }));

  // 8) retryFailedBranch 前置校验
  const s8 = FORKED();
  const r8running = retryFailedBranch(s8, { branchId: "b1", now: 3000 });
  const r8noauth = retryFailedBranch(f7.state, { branchId: "b1", actor: "worker:b1-r1", now: 3000 });
  const r8badto = retryFailedBranch(f7.state, { branchId: "b1", toHolder: "hacker", now: 3000 });
  const fz8 = cancelFence(f7.state, { requestedAt: 20000, actor: "master", now: 20000 });
  const r8fenced = retryFailedBranch(fz8.state, { branchId: "b1", now: 20001 });
  check("retryFailedBranch 校验：非 failed 分支（running）→ BRANCH_NOT_FAILED；非 master（worker:b1-r1）→ UNAUTHORIZED_MASTER_ACTION；非法 toHolder（hacker）→ INVALID_WORKER；fenced 后 → GOAL_FENCED（不写 branch.retried）",
    r8running.ok === false && r8running.code === "BRANCH_NOT_FAILED" && r8noauth.ok === false && r8noauth.code === "UNAUTHORIZED_MASTER_ACTION" && r8badto.ok === false && r8badto.code === "INVALID_WORKER" && r8fenced.ok === false && r8fenced.code === "GOAL_FENCED" && fz8.state.branches.b1.status === "failed",
    JSON.stringify({ run: r8running.code, noauth: r8noauth.code, bad: r8badto.code, fenced: r8fenced.code }));

  // 9) escalateTo=glm（GLM 复核路径）
  let s9 = FORKED();
  s9 = FAILS(s9, "b1", "g1", "a9-f1").state; s9 = DONE(s9, "b2", "r2", "a9-b2").state; s9 = DONE(s9, "b3", "r3", "a9-b3").state;
  const a9 = arbitrate(s9, { partialFailurePolicy: "fail", escalateTo: "glm", reason: "需要复核", now: 6000 });
  const esc9 = a9.state && a9.state.events.find((e) => e.type === "master.note" && e.payload && e.payload.kind === "arbitration.escalated");
  check("升级 GLM 复核路径：escalateTo=glm → action=escalate、escalateTo=glm、brief.escalateTo=glm、title 含 GLM 复核、options 5 档、事件 payload.escalateTo=glm、explain.escalateTo=glm",
    a9.ok === true && a9.action === "escalate" && a9.escalateTo === "glm" && a9.brief.escalateTo === "glm" && a9.brief.title.includes("GLM 复核") && a9.brief.options.length === 5 && esc9 && esc9.payload.escalateTo === "glm" && a9.explain.escalateTo === "glm",
    JSON.stringify({ action: a9.action, esc: a9.escalateTo, title: a9.brief && a9.brief.title }));

  // 10) 取消入口授权（合法用户通道/CLI）：校验归属 → 立即写 cancel_requested + 层 A 围栏 + meta 审计
  let s10 = FORKED();
  s10 = DONE(s10, "b1", "r1", "a10-b1").state;
  const c10 = requestCancelAtLedger(s10, { goalId: "goal-t408", actor: "user:cli", declaredActor: "user:cli", reason: "user stop", declaredBranches: ["b2", "b3"], now: 30000 });
  const metaEv10 = c10.state && c10.state.events.find((e) => e.type === "master.note" && e.payload && e.payload.kind === "cancel.requested.meta");
  const reqEv10 = c10.state && c10.state.events.find((e) => e.type === "goal.cancel.requested");
  check("取消入口（授权用户通道）：requestCancelAtLedger(user:cli) → ok、alreadyRequested=false、status=cancel_requested；fence cancel_requested/requestedAt=30000；layerA：mode=ledger-fence、deadlineAt=40000、fenceEffectiveMs=0、observedFenceEffectiveMs=0、maxMs=10000、source=master-observed；requestedBy=user:cli、via=authorized-actor、declaredBranches=[b2,b3]、notifyBranches=declaredBranches=[b2,b3]（分支 id 列表）；事件 goal.cancel.requested(actor=user:cli) + master.note（cancel.requested.meta：requestedBy=user:cli/via=authorized-actor/declaredBranches=b2,b3/source=master-observed）",
    c10.ok === true && c10.alreadyRequested === false && c10.status === "cancel_requested" && c10.fence && c10.fence.status === "cancel_requested" && c10.fence.requestedAt === 30000 && c10.layerA && c10.layerA.mode === "ledger-fence" && c10.layerA.deadlineAt === 40000 && c10.layerA.fenceEffectiveMs === 0 && c10.layerA.observedFenceEffectiveMs === 0 && c10.layerA.maxMs === 10000 && c10.layerA.source === "master-observed" && c10.requestedBy === "user:cli" && c10.via === "authorized-actor" && JSON.stringify(c10.declaredBranches) === JSON.stringify(["b2", "b3"]) && JSON.stringify(c10.notifyBranches) === JSON.stringify(["b2", "b3"]) && JSON.stringify(c10.notifyBranches) === JSON.stringify(c10.declaredBranches) &&
    metaEv10 && metaEv10.payload.requestedBy === "user:cli" && metaEv10.payload.via === "authorized-actor" && JSON.stringify(metaEv10.payload.declaredBranches) === JSON.stringify(["b2", "b3"]) && metaEv10.payload.source === "master-observed" && reqEv10 && reqEv10.payload.requestedAt === 30000 && reqEv10.actor === "user:cli",
    JSON.stringify({ ok: c10.ok, fence: c10.fence, layerA: c10.layerA && { dl: c10.layerA.deadlineAt, fee: c10.layerA.fenceEffectiveMs }, meta: metaEv10 && metaEv10.payload && { by: metaEv10.payload.requestedBy, via: metaEv10.payload.via, br: metaEv10.payload.declaredBranches } }));

  // 11) 取消入口授权（MCP 令牌/未授权/归属不匹配/幂等）
  const f11 = FORKED();
  const ver11 = ({ token, goalId, action }) => token === "tok-ok" && goalId === "goal-t408" && action === "cancel";
  const c11ok = requestCancelAtLedger(f11, { goalId: "goal-t408", actor: "mcp:agent", declaredActor: "user:mcp", userConfirmToken: "tok-ok", tokenVerifier: ver11, reason: "mcp cancel", now: 31000 });
  const c11bad1 = requestCancelAtLedger(f11, { goalId: "goal-t408", actor: "mcp:agent", declaredActor: "user:mcp", userConfirmToken: "tok-bad", tokenVerifier: ver11, now: 31001 });
  const c11bad2 = requestCancelAtLedger(f11, { goalId: "goal-t408", actor: "mcp:agent", userConfirmToken: "tok-ok", now: 31002 });
  const c11wrong = requestCancelAtLedger(f11, { goalId: "goal-other", actor: "user:cli", now: 31003 });
  const c11noauth = requestCancelAtLedger(f11, { goalId: "goal-t408", actor: "worker:b1", now: 31004 });
  const c11already = requestCancelAtLedger(c11ok.state, { goalId: "goal-t408", actor: "user:cli", now: 31005 });
  const metaEv11 = c11ok.state && c11ok.state.events.find((e) => e.type === "master.note" && e.payload && e.payload.kind === "cancel.requested.meta");
  const reqEv11 = c11ok.state && c11ok.state.events.find((e) => e.type === "goal.cancel.requested");
  check("取消入口授权（MCP 令牌/拒绝审计/归属/幂等）：MCP+有效令牌 → ok、via=user-confirm-token、requestedBy=mcp:agent、actorDeclaredBy=user:mcp、事件 goal.cancel.requested actor=master（代写）+ meta（requestedBy=mcp:agent/via=user-confirm-token/actorDeclaredBy=user:mcp）；令牌无效 → UNAUTHORIZED_CANCEL+audit goal.cancel.denied（不改 events、无 fence）；无 verifier → UNAUTHORIZED_CANCEL；goalId 不匹配 → GOAL_MISMATCH；非授权 actor（worker:b1）→ UNAUTHORIZED_CANCEL+audit；已 cancel_requested 重复取消 → alreadyRequested=true、不追加事件",
    c11ok.ok === true && c11ok.via === "user-confirm-token" && c11ok.requestedBy === "mcp:agent" && c11ok.actorDeclaredBy === "user:mcp" && reqEv11 && reqEv11.actor === "master" && metaEv11 && metaEv11.payload.requestedBy === "mcp:agent" && metaEv11.payload.via === "user-confirm-token" && metaEv11.payload.actorDeclaredBy === "user:mcp" &&
    c11bad1.ok === false && c11bad1.code === "UNAUTHORIZED_CANCEL" && c11bad1.applied === false && c11bad1.state.audit.some((x) => x.event === "goal.cancel.denied" && x.code === "UNAUTHORIZED_CANCEL" && x.actor === "mcp:agent" && x.actorDeclaredBy === "user:mcp") && c11bad1.state.fence === null && c11bad1.state.events.length === f11.events.length &&
    c11bad2.ok === false && c11bad2.code === "UNAUTHORIZED_CANCEL" && c11wrong.ok === false && c11wrong.code === "GOAL_MISMATCH" && c11noauth.ok === false && c11noauth.code === "UNAUTHORIZED_CANCEL" && c11noauth.state.audit.some((x) => x.event === "goal.cancel.denied" && x.actor === "worker:b1") &&
    c11already.ok === true && c11already.alreadyRequested === true && c11already.status === "cancel_requested" && c11already.state.events.length === c11ok.state.events.length,
    JSON.stringify({ ok: c11ok.ok, via: c11ok.via, bad1: c11bad1.code, bad2: c11bad2.code, wrong: c11wrong.code, noauth: c11noauth.code, already: c11already.alreadyRequested }));

  // 12) 层 A 围栏 ≤10s（取消后拒收；deadline 时刻仍拒）；层 B 安全点停手
  const p12 = submitBranchEvent(c10.state, { branchId: "b2", type: "branch.progress", actor: "worker:b2", idempotencyKey: "p12", at: 30001, payload: {} });
  const r12 = submitBranchEvent(c10.state, { branchId: "b2", type: "branch.result", actor: "worker:b2", idempotencyKey: "r12", at: 30002, payload: { result: "late" } });
  const p12dl = submitBranchEvent(c10.state, { branchId: "b3", type: "branch.progress", actor: "worker:b3", idempotencyKey: "p12dl", at: 40000, payload: {} });
  const hb12 = leaseHeartbeat(c10.state, { branchId: "b2", holder: "worker:b2", now: 31000 });
  const rep12 = reportCanceledAtSafePoint(c10.state, { branchId: "b2", holder: "worker:b2", now: 31500, observedStopDelayMs: 1500, activeWork: "short-task" });
  check("层 A 围栏 ≤10s + 层 B 安全点（取消后）：cancel 后 branch.progress/branch.result → GOAL_FENCED（revision 不变、audit 记 rejected_fenced）；deadline 时刻 40000（requestedAt+10000）仍 GOAL_FENCED；leaseHeartbeat(b2, now=31000) → ok/fenced/shouldStop/stop-at-safe-point/observedStopDelayMs=1000/allowNewToolCalls=false/observationSource=worker-declared；reportCanceledAtSafePoint(b2, 31500, obs 1500) → ok、b2 canceled、observedStopDelayMs=1500、elapsedMs=1500、observationMismatch=false、payload.elapsedMs=1500/elapsedSource=master-computed/source=worker-declared",
    p12.ok === false && p12.code === "GOAL_FENCED" && p12.revision === c10.revision && p12.state.audit.some((a) => a.event === "ledger.event.rejected_fenced") && r12.ok === false && r12.code === "GOAL_FENCED" && p12dl.ok === false && p12dl.code === "GOAL_FENCED" && c10.state.branches.b2.status === "running" &&
    hb12.ok === true && hb12.fenced === true && hb12.shouldStop === true && hb12.action === "stop-at-safe-point" && hb12.observedStopDelayMs === 1000 && hb12.allowNewToolCalls === false && hb12.allowLaterWrites === false && hb12.observationSource === "worker-declared" &&
    rep12.ok === true && rep12.state.branches.b2.status === "canceled" && rep12.observedStopDelayMs === 1500 && rep12.elapsedMs === 1500 && rep12.observationMismatch === false && rep12.event.payload.elapsedMs === 1500 && rep12.event.payload.elapsedSource === "master-computed" && rep12.event.payload.source === "worker-declared" && rep12.event.payload.observationMismatch === false,
    JSON.stringify({ rej: [p12.code, r12.code, p12dl.code], hb: { stop: hb12.shouldStop, obs: hb12.observedStopDelayMs }, rep: { obs: rep12.observedStopDelayMs, elapsed: rep12.elapsedMs, mismatch: rep12.observationMismatch } }));

  // 13) P2-CANCEL-CHECK 等待→终态路由 canceled（不归档 accepted）+ 幂等
  const a13a = arbitrate(c10.state, { now: 31000 });
  const a13b = arbitrate(rep12.state, { now: 32000 });
  const rep13 = reportCanceledAtSafePoint(rep12.state, { branchId: "b3", holder: "worker:b3", now: 33000, observedStopDelayMs: 3000 });
  const a13c = arbitrate(rep13.state, { now: 33100 });
  const fin13 = a13c.state && a13c.state.events.find((e) => e.type === "goal.cancel.finalized");
  const a13d = arbitrate(a13c.state, { now: 33200 });
  check("P2-CANCEL-CHECK 等待→终态路由 canceled：b2/b3 running → await-cancel（code=BRANCHES_PENDING、pending=[b2,b3]、不 finalize、accepted=false）；b2 canceled 后 → await-cancel（pending=[b3]）；b3 canceled 后 → action=canceled、route=canceled、checkpoint=P2-CANCEL-CHECK、accepted=false、archived=false、alreadyFinalized=false、fence.status=canceled、事件 goal.cancel.finalized（payload checkpoint/accepted=false/archived=false/branchesSummary）、branchesSummary：b1 done(result r1 保留)/b2 canceled(obs 1500)/b3 canceled(obs 3000)、exit.reached=false；再次仲裁 → action=canceled、alreadyFinalized=true、事件不增",
    a13a.ok === false && a13a.code === "BRANCHES_PENDING" && a13a.action === "await-cancel" && a13a.checkpoint === "P2-CANCEL-CHECK" && a13a.accepted === false && JSON.stringify(a13a.pendingBranches) === JSON.stringify(["b2", "b3"]) && !a13a.state.events.some((e) => e.type === "goal.cancel.finalized") &&
    a13b.ok === false && a13b.code === "BRANCHES_PENDING" && JSON.stringify(a13b.pendingBranches) === JSON.stringify(["b3"]) && rep13.ok === true &&
    a13c.ok === true && a13c.action === "canceled" && a13c.route === "canceled" && a13c.checkpoint === "P2-CANCEL-CHECK" && a13c.accepted === false && a13c.archived === false && a13c.alreadyFinalized === false && a13c.fence.status === "canceled" && a13c.state.fence.status === "canceled" && fin13 && fin13.payload.checkpoint === "P2-CANCEL-CHECK" && fin13.payload.accepted === false && fin13.payload.archived === false && fin13.payload.requestedBy === "user:cli" && fin13.payload.via === "authorized-actor" && a13c.requestedBy === "user:cli" && fin13.payload.branchesSummary && a13c.branchesSummary.b1.status === "done" && a13c.branchesSummary.b1.result === "r1" && a13c.branchesSummary.b2.status === "canceled" && a13c.branchesSummary.b2.observedStopDelayMs === 1500 && a13c.branchesSummary.b3.observedStopDelayMs === 3000 && a13c.state.exit.reached === false && a13c.explain && a13c.explain.checkpoint === "P2-CANCEL-CHECK" && a13c.explain.accepted === false && a13c.explain.why.includes("canceled") &&
    a13d.ok === true && a13d.action === "canceled" && a13d.alreadyFinalized === true && a13d.state.events.length === a13c.state.events.length && a13d.requestedBy === "user:cli" && a13d.via === "authorized-actor" && a13d.actorDeclaredBy === "user:cli",
    JSON.stringify({ a: [a13a.action, a13a.pendingBranches], b: [a13b.action, a13b.pendingBranches], c: { act: a13c.action, fin: !!fin13, accepted: a13c.accepted }, d: { act: a13d.action, already: a13d.alreadyFinalized } }));

  // 14) cancelSiblings=true：分支失败 → master 发起取消 → 兄弟安全点 stop + canceled → finalize canceled（不丢失败证据、无租约泄漏）
  let s14 = FORKED();
  const acq14b2 = acquireLease(s14, { branchId: "b2", holder: "worker:b2", now: 1500 });
  const acq14b3 = acquireLease(acq14b2.state, { branchId: "b3", holder: "worker:b3", now: 1500 });
  const fail14 = FAILS(acq14b3.state, "b1", "sib-fail", "a14-f1", 2000);
  const a14 = arbitrate(fail14.state, { cancelSiblings: true, partialFailurePolicy: "retry", maxRetries: 2, now: 25000 });
  const hb14b2 = leaseHeartbeat(a14.state, { branchId: "b2", holder: "worker:b2", now: 26500 });
  const hb14b3 = leaseHeartbeat(a14.state, { branchId: "b3", holder: "worker:b3", now: 27000 });
  const rep14b2 = reportCanceledAtSafePoint(a14.state, { branchId: "b2", holder: "worker:b2", now: 26500, observedStopDelayMs: 1500 });
  const rep14b3 = reportCanceledAtSafePoint(rep14b2.state, { branchId: "b3", holder: "worker:b3", now: 27000, observedStopDelayMs: 2000 });
  const a14b = arbitrate(rep14b3.state, { now: 27200 });
  const audit14 = leaseAudit(a14b.state, { now: 28000 });
  const meta14 = a14.state.events.find((e) => e.type === "master.note" && e.payload && e.payload.kind === "cancel.requested.meta");
  const fin14 = a14b.state.events.find((e) => e.type === "goal.cancel.finalized");
  check("cancelSiblings=true（配置生效）：b1 failed(sib-fail)+b2/b3 running 有租约 → arbitrate → action=cancel-requested、cancelSiblings=true、fence cancel_requested@25000、layerA deadlineAt=35000/fenceEffectiveMs=0/source=master-observed、notifyBranches=declaredBranches=[b2,b3]（只含需取消的 running 兄弟，不含已失败 b1）、meta.declaredBranches=[b2,b3]、finalize payload.requestedBy=master、b1 仍 failed/failure.error=sib-fail（失败证据保留、未被 retry）；层 B：兄弟心跳（26500/27000）→ fenced/stop-at-safe-point/observed 1500 与 2000/guaranteedWithin10s=true；兄弟安全点上报 canceled（租约自动释放 releasedAt 26500/27000、closedBy=branch-canceled）→ arbitrate → action=canceled、checkpoint=P2-CANCEL-CHECK、accepted=false/archived=false、fence canceled、goal.cancel.finalized；branchesSummary：b1 failed(sib-fail)/b2 canceled(1500)/b3 canceled(2000)；leaseAudit leakCount=0",
    a14.ok === true && a14.action === "cancel-requested" && a14.cancelSiblings === true && a14.fence && a14.fence.status === "cancel_requested" && a14.fence.requestedAt === 25000 && a14.layerA && a14.layerA.deadlineAt === 35000 && a14.layerA.fenceEffectiveMs === 0 && a14.layerA.source === "master-observed" && JSON.stringify(a14.notifyBranches) === JSON.stringify(["b2", "b3"]) && JSON.stringify(a14.declaredBranches) === JSON.stringify(["b2", "b3"]) && meta14 && JSON.stringify(meta14.payload.declaredBranches) === JSON.stringify(["b2", "b3"]) && fin14 && fin14.payload.requestedBy === "master" && a14b.requestedBy === "master" && a14.state.branches.b1.status === "failed" && a14.state.branches.b1.failure.error === "sib-fail" && a14.explain.why.includes("cancelSiblings") &&
    hb14b2.ok === true && hb14b2.fenced === true && hb14b2.shouldStop === true && hb14b2.observedStopDelayMs === 1500 && hb14b2.guaranteedWithin10s === true && hb14b2.report && hb14b2.report.source === "worker-declared" && hb14b3.ok === true && hb14b3.fenced === true && hb14b3.observedStopDelayMs === 2000 &&
    rep14b2.ok === true && rep14b2.state.branches.b2.status === "canceled" && rep14b2.state.branches.b2.lease.releasedAt === 26500 && rep14b2.state.branches.b2.lease.closedBy === "branch-canceled" && rep14b3.ok === true && rep14b3.state.branches.b3.status === "canceled" && rep14b3.state.branches.b3.lease.releasedAt === 27000 &&
    a14b.ok === true && a14b.action === "canceled" && a14b.checkpoint === "P2-CANCEL-CHECK" && a14b.accepted === false && a14b.archived === false && a14b.state.fence.status === "canceled" && a14b.state.events.some((e) => e.type === "goal.cancel.finalized") && a14b.branchesSummary.b1.status === "failed" && a14b.branchesSummary.b1.failure.error === "sib-fail" && a14b.branchesSummary.b2.status === "canceled" && a14b.branchesSummary.b2.cancelSource === "worker-declared" && a14b.branchesSummary.b3.status === "canceled" && a14b.branchesSummary.b3.cancelSource === "worker-declared" && audit14.leakCount === 0,
    JSON.stringify({ a14: { act: a14.action, fence: a14.fence && a14.fence.status, dl: a14.layerA && a14.layerA.deadlineAt }, hb: [hb14b2.observedStopDelayMs, hb14b3.observedStopDelayMs], a14b: { act: a14b.action, accepted: a14b.accepted, fin: a14b.state && a14b.state.fence.status }, leak: audit14.leakCount }));

  // 15) cancelSiblings=false（默认）：兄弟不被取消（retry 或 wait）
  const a15 = arbitrate(fail14.state, { cancelSiblings: false, partialFailurePolicy: "retry", maxRetries: 1, now: 25000 });
  const a15b = arbitrate(fail14.state, { cancelSiblings: false, partialFailurePolicy: "fail", now: 25000 });
  const pg15 = submitBranchEvent(a15b.state, { branchId: "b2", type: "branch.progress", actor: "worker:b2", idempotencyKey: "pg15", at: 26000, payload: {} });
  check("cancelSiblings=false（默认）：同场景 b1 failed+b2/b3 running → retry 策略 → action=retry（b1 重试 worker:b1-r1、无 fence、b2/b3 仍 running 有租约）；fail 策略 → action=wait（open=[b2,b3]、failed=[b1]、无 fence、不升级、不取消兄弟）；b2 仍可提交 progress（未被层 A 拒）",
    a15.ok === true && a15.action === "retry" && a15.state.fence === null && a15.state.branches.b2.status === "running" && a15.state.branches.b3.status === "running" && a15.state.branches.b2.lease && a15.state.branches.b2.lease.holder === "worker:b2" && !a15.state.events.some((e) => e.type === "goal.cancel.requested") &&
    a15b.ok === true && a15b.action === "wait" && JSON.stringify(a15b.open) === JSON.stringify(["b2", "b3"]) && JSON.stringify(a15b.failed) === JSON.stringify(["b1"]) && a15b.state.fence === null && !a15b.state.events.some((e) => e.type === "goal.cancel.requested") && a15b.explain.why.includes("等待") && pg15.ok === true && pg15.state.branches.b2.progressCount === 1,
    JSON.stringify({ a15: { act: a15.action, fence: a15.state.fence }, a15b: { act: a15b.action, open: a15b.open, failed: a15b.failed }, pg: pg15.ok }));

  // 16) 取消早期 any 策略已完成分支不转 accepted（P2-CANCEL-CHECK 仅终态路由 canceled）
  let s16 = FORKED({ policy: "any" });
  s16 = DONE(s16, "b2", "any-ok", "a16-b2").state;
  const c16 = requestCancelAtLedger(s16, { goalId: "goal-t408", actor: "user:cli", now: 50000 });
  const rep16b1 = reportCanceledAtSafePoint(c16.state, { branchId: "b1", holder: "worker:b1", now: 51000, observedStopDelayMs: 1000 });
  const rep16b3 = reportCanceledAtSafePoint(rep16b1.state, { branchId: "b3", holder: "worker:b3", now: 52000, observedStopDelayMs: 2000 });
  const a16 = arbitrate(rep16b3.state, { now: 52100 });
  check("取消早期 any 策略已完成分支不转 accepted：b2 done(any-ok) 后取消 + b1/b3 安全点 canceled → arbitrate → action=canceled、checkpoint=P2-CANCEL-CHECK、accepted=false、archived=false（即使 any 本可汇合也不进 accepted）；branchesSummary.b2.status=done/result=any-ok（结果保留）；exit.reached=false（未调用 join）",
    c16.ok === true && rep16b1.ok === true && rep16b3.ok === true && a16.ok === true && a16.action === "canceled" && a16.checkpoint === "P2-CANCEL-CHECK" && a16.accepted === false && a16.archived === false && a16.branchesSummary.b2.status === "done" && a16.branchesSummary.b2.result === "any-ok" && a16.state.branches.b2.status === "done" && a16.state.exit.reached === false && a16.explain.accepted === false,
    JSON.stringify({ act: a16.action, accepted: a16.accepted, b2: a16.branchesSummary && a16.branchesSummary.b2, exit: a16.state.exit }));

  // 17) 等待路径（无失败分支）+ 未授权/无取消校验
  const s17 = FORKED();
  const s17b = DONE(s17, "b1", "r1", "a17-b1").state;
  const a17 = arbitrate(s17b, { now: 5000 });
  const a17no = arbitrate(s17, { actor: "worker:b1", now: 5000 });
  const rc17 = routeCancelCheckpoint(s17, { actor: "master", now: 5000 });
  const rc17no = routeCancelCheckpoint(c10.state, { actor: "worker:b1", now: 5000 });
  check("等待路径与校验：b1 done 其余 running → action=wait、open=[b2,b3]、revision 不变（不写仲裁结论事件）、explain.why 含 运行中；arbitrate 非 master → UNAUTHORIZED_ARBITRATION；routeCancelCheckpoint 无 fence → NOT_CANCELED；非 master → UNAUTHORIZED_MASTER_ACTION",
    a17.ok === true && a17.action === "wait" && JSON.stringify(a17.open) === JSON.stringify(["b2", "b3"]) && a17.revision === s17b.revision && a17.state.events.length === s17b.events.length && a17.explain.why.includes("运行中") && a17no.ok === false && a17no.code === "UNAUTHORIZED_ARBITRATION" && rc17.ok === false && rc17.code === "NOT_CANCELED" && rc17no.ok === false && rc17no.code === "UNAUTHORIZED_MASTER_ACTION",
    JSON.stringify({ wait: a17.action, open: a17.open, rev: [s17b.revision, a17.revision], no: a17no.code, rc: rc17.code, rcno: rc17no.code }));

  // 18) retry + cancelSiblings=true：取消优先于 retry
  const a18 = arbitrate(fail14.state, { cancelSiblings: true, partialFailurePolicy: "retry", maxRetries: 2, now: 60000 });
  check("retry + cancelSiblings=true 优先级：同场景（b1 failed 可重试）→ action=cancel-requested（取消优先于 retry）；b1 未被重试（仍 failed、attempts=0、worker=worker:b1、无 branch.retried 事件）；fence cancel_requested@60000；explain.why 含 cancelSiblings",
    a18.ok === true && a18.action === "cancel-requested" && a18.state.branches.b1.status === "failed" && (a18.state.branches.b1.attempts || 0) === 0 && a18.state.branches.b1.worker === "worker:b1" && !a18.state.events.some((e) => e.type === "branch.retried") && a18.fence && a18.fence.status === "cancel_requested" && a18.fence.requestedAt === 60000 && a18.explain.why.includes("cancelSiblings"),
    JSON.stringify({ act: a18.action, b1: a18.state.branches.b1.status, attempts: a18.state.branches.b1.attempts, fence: a18.fence && a18.fence.requestedAt }));

  // 19) 结果可解释（explain/evidence 汇总）
  check("结果可解释：a2(join)/a4(escalate)/a13c(canceled)/a14b(canceled) 的 explain 均含 goalId/revision/policy/quorum/branches/join/fence/action/why；a4.explain.evidenceEventIds 非空且含 branch.failed 事件 id；a13c/a14b.explain 含 checkpoint=P2-CANCEL-CHECK、accepted=false、branchesSummary；summarizeBranches 输出 status/worker/result/failure/failures/attempts 统计",
    [a2, a4, a13c, a14b].every((x) => x.explain && x.explain.goalId === "goal-t408" && typeof x.explain.revision === "number" && x.explain.policy === "all" && typeof x.explain.why === "string" && x.explain.why.length > 0 && x.explain.branches && x.explain.join && x.explain.action) &&
    Array.isArray(a4.explain.evidenceEventIds) && a4.explain.evidenceEventIds.length > 0 && a4.explain.evidenceEventIds.includes(failedEv4.eventId) && a13c.explain.checkpoint === "P2-CANCEL-CHECK" && a13c.explain.accepted === false && a13c.explain.archived === false && a13c.explain.branchesSummary && a14b.explain.checkpoint === "P2-CANCEL-CHECK" && a14b.explain.accepted === false && a14b.explain.branchesSummary.b2.observedStopDelayMs === 1500 &&
    (() => { const sb = summarizeBranches(a14b.state.branches); return sb.b1.status === "failed" && sb.b1.failure.error === "sib-fail" && sb.b2.status === "canceled" && sb.b2.observedStopDelayMs === 1500 && Array.isArray(sb.b1.failures) && typeof sb.b1.attempts === "number"; })(),
    JSON.stringify({ a2: a2.explain.action, a4: { act: a4.explain.action, eid: a4.explain.evidenceEventIds && a4.explain.evidenceEventIds.length }, a13c: a13c.explain.checkpoint, a14b: a14b.explain.checkpoint }));

  // 20) r2 P2-1：未 fork 取消（分支全 pending、无运行分支）→ 路由直接 finalize canceled（不再永久 await-cancel）
  const s20 = NEW();
  const c20 = requestCancelAtLedger(s20, { goalId: "goal-t408", actor: "user:cli", now: 40000 });
  const a20 = arbitrate(c20.state, { now: 40100 });
  const fin20 = a20.state && a20.state.events.find((e) => e.type === "goal.cancel.finalized");
  const a20dup = arbitrate(a20.state, { now: 40200 });
  check("r2 P2-1 未 fork 取消直接 finalize：s20=NEW()（未 fork，b1/b2/b3 pending）→ requestCancelAtLedger(user:cli, 40000) → fence cancel_requested；arbitrate → action=canceled、route=canceled、checkpoint=P2-CANCEL-CHECK、accepted=false、archived=false、alreadyFinalized=false、notForked=true、fence.status=canceled、事件 goal.cancel.finalized（payload notForked=true、requestedBy=user:cli、via=authorized-actor、accepted=false/archived=false）；branchesSummary b1/b2/b3 均 pending（未启动）；无 branch.canceled 事件；再次仲裁 → alreadyFinalized=true 幂等",
    c20.ok === true && c20.fence.status === "cancel_requested" && a20.ok === true && a20.action === "canceled" && a20.route === "canceled" && a20.checkpoint === "P2-CANCEL-CHECK" && a20.accepted === false && a20.archived === false && a20.alreadyFinalized === false && a20.notForked === true && a20.fence.status === "canceled" && fin20 && fin20.payload.notForked === true && fin20.payload.requestedBy === "user:cli" && fin20.payload.via === "authorized-actor" && fin20.payload.accepted === false && fin20.payload.archived === false && a20.branchesSummary.b1.status === "pending" && a20.branchesSummary.b2.status === "pending" && a20.branchesSummary.b3.status === "pending" && !a20.state.events.some((e) => e.type === "branch.canceled") && a20dup.ok === true && a20dup.alreadyFinalized === true && a20dup.state.events.length === a20.state.events.length,
    JSON.stringify({ a20: { act: a20.action, notForked: a20.notForked, fin: !!fin20, req: fin20 && fin20.payload.requestedBy }, dup: a20dup.alreadyFinalized }));

  // 21) r2 P2-1：worker 失联（租约过期 running 分支）→ master 强制收口（branch.canceled source=master-forced/basis/lease/elapsedMs）→ finalize canceled
  let s21 = FORKED();
  s21 = acquireLease(s21, { branchId: "b1", holder: "worker:b1", now: 1000 }).state;
  s21 = acquireLease(s21, { branchId: "b2", holder: "worker:b2", now: 1000 }).state;
  const c21 = requestCancelAtLedger(s21, { goalId: "goal-t408", actor: "user:cli", now: 20000 });
  const a21pre = arbitrate(c21.state, { now: 25000, forceCancel: true });
  const a21 = arbitrate(c21.state, { now: 31000, forceCancel: true });
  const forcedEv21 = a21.state ? a21.state.events.filter((e) => e.type === "branch.canceled") : [];
  const fin21 = a21.state && a21.state.events.find((e) => e.type === "goal.cancel.finalized");
  const audit21 = leaseAudit(a21.state, { now: 32000 });
  const a21no = arbitrate(c21.state, { now: 31000, forceCancel: false });
  check("r2 P2-1 租约过期强制收口：b1/b2 acquire(now=1000→expiresAt=31000)、b3 无租约；取消@20000 → now=25000（forceCancel=true）→ 未到条件（lease 未过期、deadline 30000 未过）→ await-cancel、pending=[b1,b2,b3]、forced=[]；now=31000（forceCancel=true）→ 强制收口 b1/b2（basis=lease-expired）/b3（basis=deadline-elapsed）写 branch.canceled（actor=master、payload source=master-forced/forced=true/safePoint=false/basis/lease 信息/elapsedMs=11000/mayExceed10s=true）→ finalize：action=canceled、accepted=false/archived=false、forced 3 条、branchesSummary 全 canceled（b1/b2 observedStopDelayMs=11000）、goal.cancel.finalized payload.forced 3 条/requestedBy=user:cli；b1/b2 租约自动释放 closedBy=branch-canceled；leaseAudit leakCount=0；forceCancel=false 同 now=31000 → 仍 await-cancel（不强制、不 finalize）",
    c21.ok === true && a21pre.ok === false && a21pre.code === "BRANCHES_PENDING" && JSON.stringify(a21pre.pendingBranches) === JSON.stringify(["b1", "b2", "b3"]) && Array.isArray(a21pre.forced) && a21pre.forced.length === 0 &&
    a21.ok === true && a21.action === "canceled" && a21.accepted === false && a21.archived === false && Array.isArray(a21.forced) && a21.forced.length === 3 && a21.forced.find((x) => x.branchId === "b1").basis === "lease-expired" && a21.forced.find((x) => x.branchId === "b3").basis === "deadline-elapsed" && forcedEv21.length === 3 && forcedEv21.every((e) => e.actor === "master" && e.payload.source === "master-forced" && e.payload.forced === true && e.payload.safePoint === false && e.payload.elapsedMs === 11000 && e.payload.mayExceed10s === true) && forcedEv21.find((e) => e.branchId === "b1").payload.lease && forcedEv21.find((e) => e.branchId === "b1").payload.basis === "lease-expired" && forcedEv21.find((e) => e.branchId === "b3").payload.basis === "deadline-elapsed" &&
    a21.branchesSummary.b1.status === "canceled" && a21.branchesSummary.b1.observedStopDelayMs === 11000 && a21.branchesSummary.b1.cancelSource === "master-forced" && a21.branchesSummary.b2.status === "canceled" && a21.branchesSummary.b2.cancelSource === "master-forced" && a21.branchesSummary.b3.status === "canceled" && a21.branchesSummary.b3.cancelSource === "master-forced" && a21.state.branches.b1.lease.releasedAt === 31000 && a21.state.branches.b1.lease.closedBy === "branch-canceled" && a21.state.branches.b2.lease.releasedAt === 31000 && fin21 && fin21.payload.forced.length === 3 && fin21.payload.requestedBy === "user:cli" && audit21.leakCount === 0 &&
    a21no.ok === false && a21no.code === "BRANCHES_PENDING" && JSON.stringify(a21no.pendingBranches) === JSON.stringify(["b1", "b2", "b3"]) && a21no.forced.length === 0 && !a21no.state.events.some((e) => e.type === "branch.canceled"),
    JSON.stringify({ pre: [a21pre.action, a21pre.pendingBranches], forced: a21.forced, fin: !!fin21, leak: audit21.leakCount, noForce: a21no.action }));

  // 22) r2 P3-1：T408 新前缀（cancel-final:/cancel-meta:/escalate:/retry:/force-cancel:）列入保留集，非授权 worker 抢占即拒
  const f22 = FORKED();
  const pre22 = ["cancel-final:x", "cancel-meta:x", "escalate:x", "retry:x", "force-cancel:x"].map((k, i) => submitBranchEvent(f22, { branchId: "b1", type: "branch.progress", actor: "worker:b1", idempotencyKey: k, at: 80000 + i, payload: { i } }));
  check("r2 P3-1 保留前缀：非授权 worker:b1 用 cancel-final:/cancel-meta:/escalate:/retry:/force-cancel: 前缀写 branch.progress → 全部 RESERVED_IDEMPOTENCY_KEY（reservedPrefix 对应），不改 state（revision 仍 1、events 仍 1、不登记幂等键）",
    pre22.every((r) => r.ok === false && r.code === "RESERVED_IDEMPOTENCY_KEY" && r.applied === false) && pre22.map((r) => r.reservedPrefix).join(",") === "cancel-final:,cancel-meta:,escalate:,retry:,force-cancel:" && f22.revision === 1 && f22.events.length === 1 && Object.keys(f22.idempotency).length === 1,
    JSON.stringify({ codes: pre22.map((r) => r.code), pref: pre22.map((r) => r.reservedPrefix) }));

  // 23) T409 前置（T408 r2 P3-1/P3-2）：无 cancel.requested.meta 时 requestedBy 缺省 master/via=master-fallback（finalize 与已 canceled 提前返回均从 meta 缺省）；摘要 cancelSource 区分 worker-declared/master-forced（第 14/21 项）
  let s23 = FORKED();
  s23 = DONE(s23, "b1", "r1", "a23-b1").state; s23 = DONE(s23, "b2", "r2", "a23-b2").state; s23 = DONE(s23, "b3", "r3", "a23-b3").state;
  const fz23 = fenceLedgerForCancel(s23, { requestedAt: 60000, actor: "master", now: 60000 });
  const a23 = arbitrate(fz23.state, { now: 60100 });
  const fin23 = a23.state && a23.state.events.find((e) => e.type === "goal.cancel.finalized");
  const a23b = arbitrate(a23.state, { now: 60200 });
  check("T409 前置（T408 r2 P3-1/P3-2）：直接 fenceLedgerForCancel（无 cancel.requested.meta）+ 三分支 done → arbitrate → action=canceled、finalize payload.requestedBy=master/actorDeclaredBy=master/via=master-fallback（缺省非 null）；已 canceled 提前返回（a23b）→ alreadyFinalized=true、requestedBy=master、via=master-fallback；有 meta 的提前返回（a13d）→ requestedBy=user:cli/via=authorized-actor；summary cancelSource：worker-declared（第 14 项）/master-forced（第 21 项）",
    fz23.ok === true && a23.ok === true && a23.action === "canceled" && a23.requestedBy === "master" && a23.via === "master-fallback" && a23.actorDeclaredBy === "master" && fin23 && fin23.payload.requestedBy === "master" && fin23.payload.actorDeclaredBy === "master" && fin23.payload.via === "master-fallback" && a23b.ok === true && a23b.alreadyFinalized === true && a23b.requestedBy === "master" && a23b.via === "master-fallback" && a13d.requestedBy === "user:cli",
    JSON.stringify({ a23: { act: a23.action, by: a23.requestedBy, via: a23.via, fin: fin23 && fin23.payload.requestedBy }, a23b: { by: a23b.requestedBy, via: a23b.via, already: a23b.alreadyFinalized } }));
} finally {
}
console.log(fail === 0 ? "\nT408 GOAL ARBITER OK" : "\nT408 GOAL ARBITER FAIL " + fail);
process.exitCode = fail ? 1 : 0;
