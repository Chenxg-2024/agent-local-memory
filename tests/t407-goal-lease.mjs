// Author: Ansel · Chen
// T407：分支 worker 租约（holder 合法）、心跳 5s/超时 30s、接管/重派、无租约泄漏；层 A 账本围栏 ≤10s 确定性；层 B 安全点停手+上报 canceled（长调用 >10s 披露 mayExceed10s/中断/副作用/观测值）；取消后仍经 join。
import { readFileSync } from "node:fs";
import {
  createParallelLedger, forkLedger, assignWorker, submitBranchEvent, appendLedgerEvent, evaluateJoin, fenceLedgerForCancel, saveLedger, loadLedger,
  LEASE_HEARTBEAT_MS, LEASE_TIMEOUT_MS,
} from "../engine/goal-ledger.mjs";
import {
  CANCEL_FENCE_MAX_MS, inspectLease, acquireLease, leaseHeartbeat, branchSafePoint, expireLeases, takeoverLease, reassignBranch, releaseLease,
  reportCanceledAtSafePoint, cancelFence, leaseAudit, LEASE_HEARTBEAT_MS as HB2, LEASE_TIMEOUT_MS as TO2,
} from "../engine/goal-lease.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 420) : "")); if (!ok) fail++; };
const NEW = (extra = {}) => { const r = createParallelLedger({ goalId: "goal-t407", now: 1000, ...extra }); if (!r.ok) throw new Error("create failed: " + r.code); return r.state; };
const FORKED = (extra = {}) => { const f = forkLedger(NEW(extra), { actor: "master", now: 1001 }); if (!f.ok) throw new Error("fork failed: " + f.code); return f.state; };
const RES = (s, branchId, actor, result, ikey, at = 2000) => submitBranchEvent(s, { branchId, type: "branch.result", actor, payload: { result }, idempotencyKey: ikey, at });

try {
  // 1) 常量与流程一致
  const flow = JSON.parse(readFileSync(new URL("../../../docs/spec-kit/specs/008-1.6.0-fixed-r2/flows/parallel-goal/flow.json", import.meta.url), "utf8"));
  const leaseW = flow.nodes.find((n) => n.id === "W1-ANALYZE").lease;
  check("常量与流程一致：LEASE_HEARTBEAT_MS=5000、LEASE_TIMEOUT_MS=30000、CANCEL_FENCE_MAX_MS=10000（goal-lease 与 goal-ledger 导出一致）；flow.json W1/W2/W3 lease heartbeatMs=5000/timeoutMs=30000",
    LEASE_HEARTBEAT_MS === 5000 && LEASE_TIMEOUT_MS === 30000 && CANCEL_FENCE_MAX_MS === 10000 && HB2 === 5000 && TO2 === 30000 && leaseW.heartbeatMs === 5000 && leaseW.timeoutMs === 30000 && ["W1-ANALYZE", "W2-IMPLEMENT", "W3-VERIFY"].every((id) => { const l = flow.nodes.find((n) => n.id === id).lease; return l && l.heartbeatMs === 5000 && l.timeoutMs === 30000; }),
    JSON.stringify({ hb: LEASE_HEARTBEAT_MS, to: LEASE_TIMEOUT_MS, max: CANCEL_FENCE_MAX_MS, flow: leaseW }));

  // 2) acquireLease 正常
  const s2 = assignWorker(FORKED(), { branchId: "b1", worker: "worker:w1", now: 1100 }).state;
  const acq = acquireLease(s2, { branchId: "b1", holder: "worker:w1", now: 1200 });
  const L2 = acq.state.branches.b1.lease;
  check("acquireLease：b1 指派 worker:w1 后 acquire(holder=worker:w1, now=1200) → ok/applied、lease={holder:worker:w1, acquiredAt:1200, expiresAt:31200(+30000), heartbeatMs:5000, timeoutMs:30000, heartbeatCount:0, releasedAt:null, expiredAt:null}、事件 branch.lease.acquired、revision+1；b1 仍 running",
    acq.ok === true && acq.applied === true && L2 && L2.holder === "worker:w1" && L2.acquiredAt === 1200 && L2.expiresAt === 31200 && L2.heartbeatMs === 5000 && L2.timeoutMs === 30000 && L2.heartbeatCount === 0 && L2.releasedAt === null && L2.expiredAt === null && acq.event.type === "branch.lease.acquired" && acq.state.branches.b1.status === "running" && acq.revision === s2.revision + 1,
    JSON.stringify({ lease: L2, rev: acq.revision }));

  // 3) holder 合法校验
  const f3 = FORKED();
  const acqBadHolder = acquireLease(f3, { branchId: "b1", holder: "analyst", now: 1200 });
  const acqMismatch = acquireLease(f3, { branchId: "b1", holder: "worker:w9", now: 1201 });
  const acqBadBranch = acquireLease(f3, { branchId: "b9", holder: "worker:b1", now: 1202 });
  check("holder 合法校验：非法 worker id（analyst）→ INVALID_WORKER；holder≠分支当前 worker（worker:w9 vs worker:b1）→ LEASE_HOLDER_MISMATCH；不存在分支 → INVALID_BRANCH；均不改 state",
    acqBadHolder.ok === false && acqBadHolder.code === "INVALID_WORKER" && acqMismatch.ok === false && acqMismatch.code === "LEASE_HOLDER_MISMATCH" && acqMismatch.expectedWorker === "worker:b1" && acqBadBranch.ok === false && acqBadBranch.code === "INVALID_BRANCH" && f3.revision === 1,
    JSON.stringify({ bad: acqBadHolder.code, mismatch: acqMismatch.code, branch: acqBadBranch.code }));

  // 4) 重复 acquire 活跃租约
  const acq4 = acquireLease(acq.state, { branchId: "b1", holder: "worker:w1", now: 1300 });
  const acq4b = acquireLease(acq.state, { branchId: "b1", holder: "worker:b1", now: 1301 });
  check("重复 acquire：活跃租约存在时同 holder 再 acquire → LEASE_HELD（holder=worker:w1、expiresAt=31200、revision 不变、不双写）；不同 holder → LEASE_HOLDER_MISMATCH（先于 LEASE_HELD）",
    acq4.ok === false && acq4.code === "LEASE_HELD" && acq4.holder === "worker:w1" && acq4.expiresAt === 31200 && acq4.revision === acq.state.revision && acq4b.ok === false && acq4b.code === "LEASE_HOLDER_MISMATCH",
    JSON.stringify({ held: acq4.code, holder: acq4.holder, other: acq4b.code }));

  // 5) 心跳 5s 续租
  const hb1 = leaseHeartbeat(acq.state, { branchId: "b1", holder: "worker:w1", now: 6200 });
  const hb2 = leaseHeartbeat(hb1.state, { branchId: "b1", holder: "worker:w1", now: 11200 });
  check("心跳 5s 续租：now=6200 → ok/continue/fenced=false/allowNewToolCalls=true/heartbeatCount=1/lastHeartbeatAt=6200/expiresAt=36200/heartbeatGapMs=5000/heartbeatLost=false/事件 branch.lease.renewed；now=11200 → heartbeatCount=2/expiresAt=41200",
    hb1.ok === true && hb1.fenced === false && hb1.shouldStop === false && hb1.action === "continue" && hb1.allowNewToolCalls === true && hb1.allowLaterWrites === true && hb1.lease.heartbeatCount === 1 && hb1.lease.lastHeartbeatAt === 6200 && hb1.lease.expiresAt === 36200 && hb1.heartbeat.heartbeatGapMs === 5000 && hb1.heartbeat.heartbeatLost === false && hb1.event.type === "branch.lease.renewed" &&
    hb2.ok === true && hb2.lease.heartbeatCount === 2 && hb2.lease.expiresAt === 41200 && hb2.lease.lastHeartbeatAt === 11200 && hb2.heartbeat.heartbeatLost === false,
    JSON.stringify({ hb1: hb1.lease && { n: hb1.lease.heartbeatCount, exp: hb1.lease.expiresAt, gap: hb1.heartbeat && hb1.heartbeat.heartbeatGapMs }, hb2: hb2.lease && { n: hb2.lease.heartbeatCount, exp: hb2.lease.expiresAt } }));

  // 6) 心跳丢失判定（5s）
  const insGap1 = inspectLease(hb2.state, { branchId: "b1", now: 16200 });
  const insGap2 = inspectLease(hb2.state, { branchId: "b1", now: 16201 });
  const insGap3 = inspectLease(hb2.state, { branchId: "b1", now: 12200 });
  check("心跳丢失判定（5s）：gap=5000 → heartbeatLost=false；gap=5001 → heartbeatLost=true（active=true、expired=false、remainingMs=24999、heartbeatGapMs=5001）；gap=1000 → false",
    insGap1.heartbeatLost === false && insGap2.heartbeatLost === true && insGap2.active === true && insGap2.expired === false && insGap2.remainingMs === 24999 && insGap2.heartbeatGapMs === 5001 && insGap2.holderMatchesWorker === true && insGap3.heartbeatLost === false,
    JSON.stringify({ g1: insGap1.heartbeatLost, g2: { lost: insGap2.heartbeatLost, rem: insGap2.remainingMs }, g3: insGap3.heartbeatLost }));

  // 7) 心跳晚到（>5s 未到 30s）仍可续租
  const hbLate = leaseHeartbeat(hb2.state, { branchId: "b1", holder: "worker:w1", now: 19200 });
  check("心跳晚到（gap 8000ms > 5s 但未到 30s 超时）→ 仍可续租：heartbeatLost=true 披露、ok、expiresAt=49200、heartbeatCount=3", hbLate.ok === true && hbLate.heartbeat.heartbeatLost === true && hbLate.lease.expiresAt === 49200 && hbLate.lease.heartbeatCount === 3, JSON.stringify({ ok: hbLate.ok, exp: hbLate.lease && hbLate.lease.expiresAt, lost: hbLate.heartbeat && hbLate.heartbeat.heartbeatLost }));

  // 8) 心跳 holder 非法
  const hbWrong = leaseHeartbeat(hb2.state, { branchId: "b1", holder: "worker:w2", now: 12000 });
  const hbWrong2 = leaseHeartbeat(hb2.state, { branchId: "b1", holder: "worker:b1", now: 12001 });
  check("心跳 holder 非法：worker:w2（非 b1 worker）→ UNAUTHORIZED_WORKER；worker:b1（旧默认名，已改派 w1）→ UNAUTHORIZED_WORKER；均不改 state", hbWrong.ok === false && hbWrong.code === "UNAUTHORIZED_WORKER" && hbWrong2.ok === false && hbWrong2.code === "UNAUTHORIZED_WORKER" && hbWrong.state === undefined, JSON.stringify({ a: hbWrong.code, b: hbWrong2.code }));

  // 9) 超时 30s
  const insExp = inspectLease(hb2.state, { branchId: "b1", now: 41200 });
  const hbExp = leaseHeartbeat(hb2.state, { branchId: "b1", holder: "worker:w1", now: 41201 });
  check("超时 30s：inspectLease(now=41200=expiresAt) → active=false/expired=true/remainingMs=0；leaseHeartbeat(now=41201) → LEASE_EXPIRED（不续租、不改 state、expiresAt=41200）", insExp.active === false && insExp.expired === true && insExp.remainingMs === 0 && hbExp.ok === false && hbExp.code === "LEASE_EXPIRED" && hbExp.expiresAt === 41200, JSON.stringify({ exp: insExp.expired, hb: hbExp.code }));

  // 10) expireLeases（仅 master；幂等）
  const expNoAuth = expireLeases(hb2.state, { now: 41200, actor: "worker:w1" });
  const expEarly = expireLeases(hb2.state, { now: 40000, actor: "master" });
  const expOk = expireLeases(hb2.state, { now: 41200, actor: "master" });
  const expAgain = expireLeases(expOk.state, { now: 41300, actor: "master" });
  check("expireLeases：非授权（worker:w1）→ UNAUTHORIZED_MASTER_ACTION；未到期（40000）→ expired=[]、不写事件、revision 不变；到期（41200）→ expired=[b1{holder:worker:w1,expiresAt:41200,expiredAt:41200}]、事件 branch.lease.expired、lease.expiredAt=41200；再调用 → expired=[]（幂等）",
    expNoAuth.ok === false && expNoAuth.code === "UNAUTHORIZED_MASTER_ACTION" && expEarly.ok === true && expEarly.expiredCount === 0 && expEarly.state.revision === hb2.state.revision && expOk.ok === true && expOk.expiredCount === 1 && expOk.expired[0].branchId === "b1" && expOk.expired[0].holder === "worker:w1" && expOk.expired[0].expiresAt === 41200 && expOk.expired[0].expiredAt === 41200 && expOk.state.branches.b1.lease.expiredAt === 41200 && expAgain.ok === true && expAgain.expiredCount === 0,
    JSON.stringify({ noAuth: expNoAuth.code, early: expEarly.expiredCount, ok: expOk.expired, again: expAgain.expiredCount }));

  // 11) 接管（过期后）
  const tk = takeoverLease(hb2.state, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 41200, reason: "lease expired" });
  const tkL = tk.state.branches.b1.lease;
  const hbOld = leaseHeartbeat(tk.state, { branchId: "b1", holder: "worker:w1", now: 41300 });
  const hbNew = leaseHeartbeat(tk.state, { branchId: "b1", holder: "worker:w1b", now: 41300 });
  check("接管 takeover（过期后，now=41200）：ok/applied、b1.worker=worker:w1b、lease.holder=worker:w1b、expiresAt=71200、takeoverCount=1、takeoverFrom=worker:w1、previousLease（holder worker:w1/expiresAt 41200）、事件 branch.takeover payload（fromHolder/toHolder/previousLease/reason）；旧 holder worker:w1 心跳 → UNAUTHORIZED_WORKER；新 holder 心跳 → ok/continue（heartbeatCount=1、expiresAt=71300）",
    tk.ok === true && tk.applied === true && tk.state.branches.b1.worker === "worker:w1b" && tkL.holder === "worker:w1b" && tkL.expiresAt === 71200 && tk.state.branches.b1.takeoverCount === 1 && tkL.takeoverFrom === "worker:w1" && tkL.previousLease && tkL.previousLease.holder === "worker:w1" && tkL.previousLease.expiresAt === 41200 && tk.event.type === "branch.takeover" && tk.event.payload.fromHolder === "worker:w1" && tk.event.payload.toHolder === "worker:w1b" && tk.event.payload.reason === "lease expired" && tk.event.payload.previousLease.holder === "worker:w1" &&
    hbOld.ok === false && hbOld.code === "UNAUTHORIZED_WORKER" && hbNew.ok === true && hbNew.action === "continue" && hbNew.lease.heartbeatCount === 1 && hbNew.lease.expiresAt === 71300,
    JSON.stringify({ tk: { ok: tk.ok, worker: tk.state && tk.state.branches.b1.worker, holder: tkL && tkL.holder, exp: tkL && tkL.expiresAt, from: tkL && tkL.takeoverFrom }, old: hbOld.code, neu: hbNew.ok && hbNew.lease && hbNew.lease.expiresAt }));

  // 12) 接管校验（未过期/force/非授权/非法 holder）
  const tkTooEarly = takeoverLease(acq.state, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 1300 });
  const tkForce = takeoverLease(acq.state, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 1300, force: true, reason: "hung worker" });
  const tkNoAuth = takeoverLease(acq.state, { branchId: "b1", toHolder: "worker:w1b", actor: "worker:w1", now: 32000 });
  const tkBadTo = takeoverLease(acq.state, { branchId: "b1", toHolder: "hacker", actor: "master", now: 32000 });
  const tkForceNoReason = takeoverLease(acq.state, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 1300, force: true, reason: "" });
  check("接管校验：未过期+非 force → LEASE_NOT_EXPIRED（holder=worker:w1、expiresAt=31200、不改 state）；force:true+reason → 允许（lease.force=true、takeoverCount=1、previousLease 保留、expiresAt=31300）；force:true+空 reason → FORCE_REASON_REQUIRED；非授权（worker:w1）→ UNAUTHORIZED_MASTER_ACTION；非法 toHolder（hacker）→ INVALID_WORKER",
    tkTooEarly.ok === false && tkTooEarly.code === "LEASE_NOT_EXPIRED" && tkTooEarly.holder === "worker:w1" && tkTooEarly.expiresAt === 31200 && tkTooEarly.state === undefined &&
    tkForce.ok === true && tkForce.applied === true && tkForce.lease.force === true && tkForce.lease.holder === "worker:w1b" && tkForce.lease.expiresAt === 31300 && tkForce.state.branches.b1.takeoverCount === 1 && tkForce.previousLease && tkForce.previousLease.holder === "worker:w1" &&
    tkForceNoReason.ok === false && tkForceNoReason.code === "FORCE_REASON_REQUIRED" && tkNoAuth.ok === false && tkNoAuth.code === "UNAUTHORIZED_MASTER_ACTION" && tkBadTo.ok === false && tkBadTo.code === "INVALID_WORKER",
    JSON.stringify({ early: tkTooEarly.code, force: { ok: tkForce.ok, exp: tkForce.lease && tkForce.lease.expiresAt }, forceNoReason: tkForceNoReason.code, noAuth: tkNoAuth.code, bad: tkBadTo.code }));

  // 13) 接管不丢结果 + 终态拒绝
  let s13 = assignWorker(FORKED(), { branchId: "b1", worker: "worker:w1", now: 1100 }).state;
  s13 = submitBranchEvent(s13, { branchId: "b1", type: "branch.progress", actor: "worker:w1", payload: { n: 1 }, idempotencyKey: "p13-1", at: 1200 }).state;
  s13 = submitBranchEvent(s13, { branchId: "b1", type: "branch.progress", actor: "worker:w1", payload: { n: 2 }, idempotencyKey: "p13-2", at: 1201 }).state;
  const acq13 = acquireLease(s13, { branchId: "b1", holder: "worker:w1", now: 1202 }).state;
  const tk13 = takeoverLease(acq13, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 32000, reason: "expired" });
  const progNew = submitBranchEvent(tk13.state, { branchId: "b1", type: "branch.progress", actor: "worker:w1b", payload: { n: 3 }, idempotencyKey: "p13-3", at: 32100 });
  const resNew = submitBranchEvent(progNew.state, { branchId: "b1", type: "branch.result", actor: "worker:w1b", payload: { result: "done-after-takeover" }, idempotencyKey: "r13", at: 32200 });
  const tkDone = takeoverLease(resNew.state, { branchId: "b1", toHolder: "worker:w1c", actor: "master", now: 33000, force: true, reason: "after final" });
  check("接管不丢结果/终态拒绝：接管前 progressCount=2 → 接管后新 holder progress → 3（累计不丢）、result by 新 holder → done（result=done-after-takeover、lease.releasedAt=32200/closedBy=branch-final）；已 done 分支 takeover（force）→ BRANCH_ALREADY_FINAL（结果保留、worker 仍 worker:w1b、takeoverCount 仍 1）",
    tk13.ok === true && tk13.state.branches.b1.progressCount === 2 && progNew.ok === true && progNew.state.branches.b1.progressCount === 3 && resNew.ok === true && resNew.state.branches.b1.status === "done" && resNew.state.branches.b1.result === "done-after-takeover" && resNew.state.branches.b1.lease.releasedAt === 32200 && resNew.state.branches.b1.lease.closedBy === "branch-final" && tkDone.ok === false && tkDone.code === "BRANCH_ALREADY_FINAL" && tkDone.state.branches.b1.status === "done" && tkDone.state.branches.b1.result === "done-after-takeover" && tkDone.state.branches.b1.worker === "worker:w1b" && tkDone.state.branches.b1.takeoverCount === 1,
    JSON.stringify({ tk: tk13.ok, prog: [tk13.state && 2, progNew.state && progNew.state.branches.b1.progressCount], res: resNew.state && resNew.state.branches.b1.result, done: tkDone.code }));

  // 14) 接管幂等（同一接管事件幂等键重放不双写）
  const tk13dup = appendLedgerEvent(tk13.state, { type: "branch.takeover", branchId: "b1", actor: "master", at: 32001, idempotencyKey: tk13.event.idempotencyKey, payload: { toHolder: "worker:w1b" } });
  check("接管幂等（不双写）：以同一接管事件幂等键（tk13.event.idempotencyKey）对 tk13.state 重放 branch.takeover → duplicate/applied=false、revision 不变（仍为 tk13.revision）、事件数不增、takeoverCount 不变", tk13dup.ok === true && tk13dup.duplicate === true && tk13dup.applied === false && tk13dup.revision === tk13.revision && tk13dup.state.revision === tk13.revision && tk13dup.state.events.length === tk13.state.events.length && tk13.state.branches.b1.takeoverCount === 1, JSON.stringify({ dup: tk13dup.duplicate, rev: tk13dup.revision, key: tk13.event.idempotencyKey }));

  // 15) 重派 reassignBranch
  const s15 = assignWorker(FORKED(), { branchId: "b2", worker: "worker:w2a", now: 1500 }).state;
  const acq15 = acquireLease(s15, { branchId: "b2", holder: "worker:w2a", now: 1501 });
  const pre15 = submitBranchEvent(acq15.state, { branchId: "b2", type: "branch.progress", actor: "worker:w2a", payload: { n: 1 }, idempotencyKey: "p15-1", at: 1502 }).state;
  const re15 = reassignBranch(pre15, { branchId: "b2", toHolder: "worker:w2b", actor: "master", now: 1600, reason: "heartbeat lost" });
  const re15old = leaseHeartbeat(re15.state, { branchId: "b2", holder: "worker:w2a", now: 1700 });
  const re15new = leaseHeartbeat(re15.state, { branchId: "b2", holder: "worker:w2b", now: 1700 });
  const re15NoAuth = reassignBranch(pre15, { branchId: "b2", toHolder: "worker:w2b", actor: "worker:w2a", now: 1601 });
  const re15Bad = reassignBranch(pre15, { branchId: "b2", toHolder: "hacker", actor: "master", now: 1602 });
  const re15same = reassignBranch(pre15, { branchId: "b2", toHolder: "worker:w2a", actor: "master", now: 1603 });
  check("重派 reassignBranch（仅 master）：b2（worker:w2a、活跃租约、progressCount=1）重派给 worker:w2b → ok、b2.worker=worker:w2b、lease.holder=worker:w2b/expiresAt=31600、reassignCount=1、reassignedFrom=worker:w2a、previousLease 保留、事件 branch.reassigned、progressCount 仍 1（不丢）；旧 holder 心跳 → UNAUTHORIZED_WORKER；新 holder 心跳 → ok；非授权 → UNAUTHORIZED_MASTER_ACTION；非法 toHolder → INVALID_WORKER；同 holder 活跃重派 → LEASE_HELD",
    re15.ok === true && re15.applied === true && re15.state.branches.b2.worker === "worker:w2b" && re15.lease.holder === "worker:w2b" && re15.lease.expiresAt === 31600 && re15.state.branches.b2.reassignCount === 1 && re15.lease.reassignedFrom === "worker:w2a" && re15.lease.previousLease && re15.lease.previousLease.holder === "worker:w2a" && re15.event.type === "branch.reassigned" && re15.state.branches.b2.progressCount === 1 &&
    re15old.ok === false && re15old.code === "UNAUTHORIZED_WORKER" && re15new.ok === true && re15new.lease.heartbeatCount === 1 && re15new.lease.expiresAt === 31700 &&
    re15NoAuth.ok === false && re15NoAuth.code === "UNAUTHORIZED_MASTER_ACTION" && re15Bad.ok === false && re15Bad.code === "INVALID_WORKER" && re15same.ok === false && re15same.code === "LEASE_HELD",
    JSON.stringify({ re: { ok: re15.ok, w: re15.worker, exp: re15.lease && re15.lease.expiresAt, cnt: re15.state && re15.state.branches.b2.reassignCount, prog: re15.state && re15.state.branches.b2.progressCount }, old: re15old.code, neu: re15new.ok, no: re15NoAuth.code, bad: re15Bad.code, same: re15same.code }));

  // 16) 释放 releaseLease
  const rel15 = releaseLease(re15.state, { branchId: "b2", holder: "worker:w2b", now: 1800 });
  const hbAfterRel = leaseHeartbeat(rel15.state, { branchId: "b2", holder: "worker:w2b", now: 1900 });
  const relDup = releaseLease(rel15.state, { branchId: "b2", holder: "worker:w2b", now: 1801 });
  const relWrong = releaseLease(re15.state, { branchId: "b2", holder: "worker:w2a", now: 1802 });
  const relMaster = releaseLease(re15new.state, { branchId: "b2", actor: "master", holder: "", now: 1803 });
  check("释放租约 releaseLease：holder worker:w2b 释放 → lease.releasedAt=1800/releasedBy=worker:w2b；之后心跳 → NO_ACTIVE_LEASE；重复释放 → duplicate 不双写；非 holder 且非授权（worker:w2a）→ UNAUTHORIZED_WORKER；master 强制释放 → ok（releasedBy=master）",
    rel15.ok === true && rel15.applied === true && rel15.lease.releasedAt === 1800 && rel15.lease.releasedBy === "worker:w2b" && hbAfterRel.ok === false && hbAfterRel.code === "NO_ACTIVE_LEASE" && relDup.ok === true && relDup.duplicate === true && relDup.applied === false && relWrong.ok === false && relWrong.code === "UNAUTHORIZED_WORKER" && relMaster.ok === true && relMaster.applied === true && relMaster.lease.releasedBy === "master" && relMaster.lease.releasedAt === 1803,
    JSON.stringify({ rel: { ok: rel15.ok, at: rel15.lease && rel15.lease.releasedAt, by: rel15.lease && rel15.lease.releasedBy }, hb: hbAfterRel.code, dup: relDup.duplicate, wrong: relWrong.code, master: relMaster.ok && relMaster.lease && relMaster.lease.releasedBy }));

  // 17) 终态自动释放/无泄漏 + 泄漏检测
  const s17 = assignWorker(FORKED(), { branchId: "b3", worker: "worker:w3", now: 1700 }).state;
  const acq17 = acquireLease(s17, { branchId: "b3", holder: "worker:w3", now: 1701 });
  const done17 = submitBranchEvent(acq17.state, { branchId: "b3", type: "branch.result", actor: "worker:w3", payload: { result: "ok" }, idempotencyKey: "r17", at: 1800 });
  const audit17 = leaseAudit(done17.state, { now: 1900 });
  const leaky = JSON.parse(JSON.stringify(done17.state));
  leaky.branches.b3.lease.releasedAt = null; leaky.branches.b3.lease.expiredAt = null;
  const auditLeak = leaseAudit(leaky, { now: 1900 });
  const leaky2 = JSON.parse(JSON.stringify(done17.state));
  leaky2.branches.b3.status = "running"; leaky2.branches.b3.lease.releasedAt = null; leaky2.branches.b3.lease.holder = "worker:other"; leaky2.branches.b3.lease.expiresAt = 50000;
  const auditLeak2 = leaseAudit(leaky2, { now: 1900 });
  check("终态自动释放/无泄漏：b3 租约 → branch.result done(at 1800) → lease.releasedAt=1800/closedBy=branch-final；leaseAudit(now=1900)：active=[]、released=[b3]、leaked=[]、leakCount=0；手工构造终态分支带 active 租约 → leaked 含 active-lease-on-terminal-branch/leakCount=1；holder≠worker 的 active 租约 → reason holder-worker-mismatch",
    done17.ok === true && done17.state.branches.b3.lease.releasedAt === 1800 && done17.state.branches.b3.lease.closedBy === "branch-final" && audit17.leakCount === 0 && audit17.active.length === 0 && JSON.stringify(audit17.released) === JSON.stringify(["b3"]) && audit17.leaked.length === 0 &&
    auditLeak.leakCount === 1 && auditLeak.leaked[0].branchId === "b3" && auditLeak.leaked[0].reason === "active-lease-on-terminal-branch" && auditLeak2.leakCount >= 1 && auditLeak2.leaked.some((x) => x.branchId === "b3" && x.reason === "holder-worker-mismatch"),
    JSON.stringify({ a17: { leak: audit17.leakCount, rel: audit17.released, act: audit17.active }, leak: auditLeak.leaked, leak2: auditLeak2.leaked }));

  // 18) 层 A 账本围栏 ≤10s 确定性
  let s18 = assignWorker(FORKED(), { branchId: "b1", worker: "worker:w1", now: 5000 }).state;
  s18 = submitBranchEvent(s18, { branchId: "b1", type: "branch.progress", actor: "worker:w1", idempotencyKey: "p18-1", at: 5000, payload: {} }).state;
  const fz18 = cancelFence(s18, { requestedAt: 50000, actor: "master", now: 50000 });
  const fzL = fz18.state.fence;
  const afterProg = submitBranchEvent(fz18.state, { branchId: "b1", type: "branch.progress", actor: "worker:w1", idempotencyKey: "p18-2", at: 50001, payload: {} });
  const afterAcq = acquireLease(fz18.state, { branchId: "b1", holder: "worker:w1", now: 50001 });
  const afterHb = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 50001 });
  const afterTk = takeoverLease(fz18.state, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 50002, force: true });
  const afterRe = reassignBranch(fz18.state, { branchId: "b1", toHolder: "worker:w1b", actor: "master", now: 50003 });
  const atDeadline = submitBranchEvent(fz18.state, { branchId: "b1", type: "branch.progress", actor: "worker:w1", idempotencyKey: "p18-3", at: 60000, payload: {} });
  check("层 A 账本围栏 ≤10s 确定性：cancelFence(requestedAt=50000, now=50000) → fence cancel_requested/requestedAt=50000/deadlineAt=60000(+10000)、layerA.fenceEffectiveMs=0、observedFenceEffectiveMs=0、maxMs=10000、guaranteedWithinMax=true；之后（50001 起及 deadline 60000）branch.progress/acquireLease/takeover/reassign → 全部 GOAL_FENCED（revision 不变、state.audit 记 ledger.event.rejected_fenced）；leaseHeartbeat 返回安全点（fenced=true/shouldStop=true、不写事件）；仅 branch.canceled（安全点终态事件）允许",
    fz18.ok === true && fzL && fzL.status === "cancel_requested" && fzL.requestedAt === 50000 && fz18.layerA.deadlineAt === 60000 && fz18.layerA.fenceEffectiveMs === 0 && fz18.layerA.observedFenceEffectiveMs === 0 && fz18.layerA.maxMs === 10000 && fz18.layerA.guaranteedWithinMax === true && fz18.layerA.source === "master-observed" &&
    afterProg.ok === false && afterProg.code === "GOAL_FENCED" && afterProg.revision === fz18.revision && afterProg.state.audit.some((a) => a.event === "ledger.event.rejected_fenced") &&
    afterAcq.ok === false && afterAcq.code === "GOAL_FENCED" && afterTk.ok === false && afterTk.code === "GOAL_FENCED" && afterRe.ok === false && afterRe.code === "GOAL_FENCED" && atDeadline.ok === false && atDeadline.code === "GOAL_FENCED" &&
    afterHb.ok === true && afterHb.fenced === true && afterHb.shouldStop === true && afterHb.state === undefined,
    JSON.stringify({ fz: { ok: fz18.ok, fence: fzL, layerA: fz18.layerA && { deadline: fz18.layerA.deadlineAt, fee: fz18.layerA.fenceEffectiveMs, max: fz18.layerA.maxMs } }, rej: [afterProg.code, afterAcq.code, afterTk.code, afterRe.code, atDeadline.code], hb: afterHb.shouldStop }));

  // 19) 层 B 安全点短任务
  const hb19 = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 51000, activeWork: "short-task" });
  const hb19b = branchSafePoint(fz18.state, { branchId: "b1", holder: "worker:w1", now: 52000, activeWork: "short-task" });
  check("层 B 安全点（短任务）：fence 后 leaseHeartbeat(now=+1000, short-task) → ok/fenced=true/shouldStop=true/action=stop-at-safe-point/allowNewToolCalls=false/allowLaterWrites=false/stopDeferred=false/mayExceed10s=false/observedStopDelayMs=1000/guaranteedWithin10s=true/heartbeatMs=5000/report.kind=branch.canceled/report.safePoint=true/report.deferred=false/layerA.fenceEffectiveMs=0；branchSafePoint 别名（+2000）一致；不写事件（state===undefined）",
    hb19.ok === true && hb19.fenced === true && hb19.shouldStop === true && hb19.action === "stop-at-safe-point" && hb19.allowNewToolCalls === false && hb19.allowLaterWrites === false && hb19.stopDeferred === false && hb19.mayExceed10s === false && hb19.observedStopDelayMs === 1000 && hb19.guaranteedWithin10s === true && hb19.heartbeatMs === 5000 && hb19.report.kind === "branch.canceled" && hb19.report.safePoint === true && hb19.report.deferred === false && hb19.layerA.fenceEffectiveMs === 0 && hb19.latencyObservation.guaranteedWithin10s === true && hb19.state === undefined && hb19b.observedStopDelayMs === 2000 && hb19b.shouldStop === true && hb19b.fenced === true,
    JSON.stringify({ hb19: { stop: hb19.shouldStop, obs: hb19.observedStopDelayMs, may: hb19.mayExceed10s, g: hb19.guaranteedWithin10s }, hb19b: hb19b.observedStopDelayMs }));

  // 20) 层 B 长调用 >10s 披露
  const hb20a = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 62000, activeWork: "long-tool-call", interruptible: true, sideEffects: true });
  const hb20b = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 65000, activeWork: "long-generation", interruptible: false, sideEffects: true });
  const hb20c = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 62000, activeWork: "long-tool-call", interruptible: false, sideEffects: false });
  check("层 B 长调用 >10s 披露：long-tool-call+interruptible+sideEffects（+12000）→ shouldStop=true、stopDeferred=true、mayExceed10s=true、interruptAttempted=true、sideEffects={detected:true,rollback:'attempted'}、observedStopDelayMs=12000、guaranteedWithin10s=false、report.deferred=true、report.mayExceed10s=true、latencyObservation.guaranteedWithin10s=false；long-generation 不可中断+sideEffects（+15000）→ mayExceed10s=true、interruptAttempted=false、rollback='pending'；long-tool-call 无副作用非中断 → mayExceed10s=true、interruptAttempted=false、rollback='none'（不宣称自动 10s 内停手）",
    hb20a.ok === true && hb20a.shouldStop === true && hb20a.stopDeferred === true && hb20a.mayExceed10s === true && hb20a.interruptAttempted === true && hb20a.sideEffects.detected === true && hb20a.sideEffects.rollback === "attempted" && hb20a.observedStopDelayMs === 12000 && hb20a.guaranteedWithin10s === false && hb20a.report.deferred === true && hb20a.report.mayExceed10s === true && hb20a.latencyObservation.guaranteedWithin10s === false &&
    hb20b.mayExceed10s === true && hb20b.interruptAttempted === false && hb20b.sideEffects.detected === true && hb20b.sideEffects.rollback === "pending" && hb20b.observedStopDelayMs === 15000 && hb20c.mayExceed10s === true && hb20c.interruptAttempted === false && hb20c.sideEffects.detected === false && hb20c.sideEffects.rollback === "none",
    JSON.stringify({ a: { obs: hb20a.observedStopDelayMs, may: hb20a.mayExceed10s, int: hb20a.interruptAttempted, eff: hb20a.sideEffects, g: hb20a.guaranteedWithin10s }, b: { obs: hb20b.observedStopDelayMs, roll: hb20b.sideEffects.rollback }, c: { roll: hb20c.sideEffects.rollback } }));

  // 21) 安全点上报 canceled（租约自动释放）+ 取消后仍经 join（all/any）
  const s21c = assignWorker(FORKED(), { branchId: "b1", worker: "worker:w1", now: 60000 }).state;
  const acq21 = acquireLease(s21c, { branchId: "b1", holder: "worker:w1", now: 60010 });
  const fz21 = cancelFence(acq21.state, { requestedAt: 70000, actor: "master", now: 70000 });
  const rep21 = reportCanceledAtSafePoint(fz21.state, { branchId: "b1", holder: "worker:w1", now: 71500, observedStopDelayMs: 1500, activeWork: "short-task" });
  const rep21dup = reportCanceledAtSafePoint(rep21.state, { branchId: "b1", holder: "worker:w1", now: 71600, observedStopDelayMs: 1600, activeWork: "short-task" });
  const repBadHolder = reportCanceledAtSafePoint(fz21.state, { branchId: "b1", holder: "worker:w2", now: 71500 });
  const repNoFence = reportCanceledAtSafePoint(s18, { branchId: "b1", holder: "worker:w1", now: 71500 });
  const j21a = evaluateJoin(rep21.state, { now: 72000 });
  const repB2 = reportCanceledAtSafePoint(rep21.state, { branchId: "b2", holder: "worker:b2", now: 72000, observedStopDelayMs: 2000, activeWork: "short-task" });
  const j21b = evaluateJoin(repB2.state, { now: 72100 });
  const repB3 = reportCanceledAtSafePoint(repB2.state, { branchId: "b3", holder: "worker:b3", now: 73000, observedStopDelayMs: 3000, activeWork: "short-task" });
  const j21c = evaluateJoin(repB3.state, { now: 73100 });
  let s21any = assignWorker(FORKED({ policy: "any" }), { branchId: "b1", worker: "worker:w1", now: 60000 }).state;
  s21any = RES(s21any, "b2", "worker:b2", "r2", "any21-b2").state;
  const fzAny = cancelFence(s21any, { requestedAt: 70000, actor: "master", now: 70000 });
  const repAny = reportCanceledAtSafePoint(fzAny.state, { branchId: "b1", holder: "worker:w1", now: 70500, observedStopDelayMs: 500, activeWork: "short-task" });
  const j21any = evaluateJoin(repAny.state, { now: 70600 });
  check("安全点上报 canceled + 取消后仍经 join：reportCanceledAtSafePoint(b1, +1500ms) → ok、b1 canceled、observedStopDelayMs=1500、lease.releasedAt=71500/closedBy=branch-canceled、payload.safePoint/deferred=false；重复上报 → duplicate 不双写；非法 holder → UNAUTHORIZED_WORKER；无取消 → NO_CANCEL_REQUESTED；join：all 策略 b1 canceled+b2/b3 running → pending(open [b2,b3])；b2 安全点上报 canceled → pending(open [b3])；b3 上报 canceled → unsatisfied（done 0/3，exit 未达，不伪造成功；fenced 后 branch.result 被拒故取消分支只能安全点上报 canceled）；any 策略 b1 canceled+b2 done(取消前)→ joined（winners [b2]）；leaseAudit(rep21.state).leakCount=0",
    rep21.ok === true && rep21.canceled === true && rep21.branchStatus === "canceled" && rep21.observedStopDelayMs === 1500 && rep21.state.branches.b1.lease.releasedAt === 71500 && rep21.state.branches.b1.lease.closedBy === "branch-canceled" && rep21.state.branches.b1.observedStopDelayMs === 1500 && rep21.event.payload.safePoint === true && rep21.event.payload.deferred === false && rep21.event.payload.source === "worker-declared" && rep21.observationSource === "worker-declared" &&
    rep21dup.ok === true && rep21dup.duplicate === true && rep21dup.applied === false && repBadHolder.ok === false && repBadHolder.code === "UNAUTHORIZED_WORKER" && repNoFence.ok === false && repNoFence.code === "NO_CANCEL_REQUESTED" &&
    j21a.ok === true && j21a.status === "pending" && j21a.satisfied === false && JSON.stringify(j21a.open) === JSON.stringify(["b2", "b3"]) && repB2.ok === true && j21b.ok === true && j21b.status === "pending" && JSON.stringify(j21b.open) === JSON.stringify(["b3"]) && repB3.ok === true && j21c.ok === true && j21c.status === "unsatisfied" && j21c.satisfied === false && j21c.doneCount === 0 && JSON.stringify(j21c.canceled) === JSON.stringify(["b1", "b2", "b3"]) && j21c.state.exit.reached === false &&
    j21any.ok === true && j21any.status === "joined" && j21any.satisfied === true && JSON.stringify(j21any.winners) === JSON.stringify(["b2"]) && j21any.state.exit.reached === true && leaseAudit(rep21.state, { now: 72000 }).leakCount === 0,
    JSON.stringify({ rep: { ok: rep21.ok, st: rep21.branchStatus, obs: rep21.observedStopDelayMs, rel: rep21.state && rep21.state.branches.b1.lease && rep21.state.branches.b1.lease.releasedAt }, dup: rep21dup.duplicate, bad: repBadHolder.code, nof: repNoFence.code, all: [j21a.status, j21b.status, j21c.status], any: j21any.status }));

  // 22) 持久化/审计
  const mem22 = { m: new Map(), getMeta: async (k) => mem22.m.get(k), setMeta: async (k, v) => { mem22.m.set(k, v); return true; }, flush: () => {} };
  const sv22 = await saveLedger(mem22, tk.state);
  const ld22 = await loadLedger(mem22, "goal-t407");
  const insp22 = inspectLease(ld22, { branchId: "b1", now: 41300 });
  const hb22 = leaseHeartbeat(ld22, { branchId: "b1", holder: "worker:w1b", now: 42000 });
  const aud22 = leaseAudit(hb22.state, { now: 42000 });
  check("持久化/审计：saveLedger(tk.state)→loadLedger 读回一致（b1.lease holder worker:w1b/takeoverFrom worker:w1/takeoverCount=1）；重启后新 holder 心跳续租 ok（heartbeatCount=1、expiresAt=72000）；leaseAudit：active=[b1]、leaked=[]、leakCount=0；事件含 branch.lease.acquired 与 branch.takeover",
    sv22.ok === true && JSON.stringify(ld22) === JSON.stringify(tk.state) && insp22.ok === true && insp22.active === true && insp22.holderMatchesWorker === true && hb22.ok === true && hb22.lease.heartbeatCount === 1 && hb22.lease.expiresAt === 72000 && aud22.leakCount === 0 && JSON.stringify(aud22.active) === JSON.stringify(["b1"]) && tk.state.events.some((e) => e.type === "branch.lease.acquired") && tk.state.events.some((e) => e.type === "branch.takeover"),
    JSON.stringify({ same: JSON.stringify(ld22) === JSON.stringify(tk.state), hb: hb22.ok && hb22.lease && { n: hb22.lease.heartbeatCount, exp: hb22.lease.expiresAt }, audit: { active: aud22.active, leak: aud22.leakCount } }));

  // 23) 分层取消观测汇总（层 A 确定性 vs 层 B 观测值）
  check("分层取消观测：层 A 确定性（fenceEffectiveMs=0、deadline=requestedAt+10000、≤10s 拒收事件）；层 B 观测值分离（短任务 1500ms→guaranteedWithin10s=true；长调用 12000ms→mayExceed10s=true/guaranteedWithin10s=false/interruptAttempted/sideEffects）；reportCanceledAtSafePoint 返回 observedStopDelayMs=1500 与 latencyObservation；不宣称自动 10s 内停手",
    fz21.layerA.fenceEffectiveMs === 0 && fz21.layerA.deadlineAt === 80000 && fz21.layerA.maxMs === 10000 && fz21.layerA.guaranteedWithinMax === true && rep21.latencyObservation.observedStopDelayMs === 1500 && rep21.latencyObservation.guaranteedWithin10s === true && rep21.latencyObservation.mayExceed10s === false && hb20a.latencyObservation.mayExceed10s === true && hb20a.latencyObservation.guaranteedWithin10s === false && hb20a.interruptAttempted === true,
    JSON.stringify({ layerA: fz21.layerA && { fee: fz21.layerA.fenceEffectiveMs, deadline: fz21.layerA.deadlineAt, max: fz21.layerA.maxMs }, layerBshort: rep21.latencyObservation, layerBlong: hb20a.latencyObservation }));

  // 24) r2 P2-1：短任务晚到（观测时延 12000ms）→ mayExceed10s=true、guaranteedWithin10s=false；短任务 10000ms 边界 → mayExceed10s=false、guaranteedWithin10s=true
  const hb24late = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 62000, activeWork: "short-task" });
  const hb24edge = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 60000, activeWork: "short-task" });
  check("r2 P2-1 短任务晚到/边界：leaseHeartbeat(now=+12000, short-task) → observedStopDelayMs=12000、mayExceed10s=true、guaranteedWithin10s=false、report.mayExceed10s=true、latencyObservation.guaranteedWithin10s=false、observationSource=worker-declared；now=+10000（边界）→ mayExceed10s=false、guaranteedWithin10s=true",
    hb24late.ok === true && hb24late.observedStopDelayMs === 12000 && hb24late.mayExceed10s === true && hb24late.guaranteedWithin10s === false && hb24late.report.mayExceed10s === true && hb24late.latencyObservation.guaranteedWithin10s === false && hb24late.observationSource === "worker-declared" && hb24edge.ok === true && hb24edge.observedStopDelayMs === 10000 && hb24edge.mayExceed10s === false && hb24edge.guaranteedWithin10s === true,
    JSON.stringify({ late: { obs: hb24late.observedStopDelayMs, may: hb24late.mayExceed10s, g: hb24late.guaranteedWithin10s }, edge: { obs: hb24edge.observedStopDelayMs, may: hb24edge.mayExceed10s, g: hb24edge.guaranteedWithin10s } }));

  // 25) r2 P2-1：长任务早到（3s）仍不保证 10s 且未超 10s；reportCanceledAtSafePoint 同样按 obs 判定（长 3000→may=false/guaranteed=false；短 12000→may=true/guaranteed=false）且 payload.source=worker-declared
  const hb25early = leaseHeartbeat(fz18.state, { branchId: "b1", holder: "worker:w1", now: 53000, activeWork: "long-tool-call", interruptible: false, sideEffects: false });
  let s25 = assignWorker(FORKED(), { branchId: "b1", worker: "worker:w1", now: 60000 }).state;
  s25 = acquireLease(s25, { branchId: "b1", holder: "worker:w1", now: 60010 }).state;
  const fz25 = cancelFence(s25, { requestedAt: 70000, actor: "master", now: 70000 });
  const rep25long = reportCanceledAtSafePoint(fz25.state, { branchId: "b1", holder: "worker:w1", now: 73000, observedStopDelayMs: 3000, activeWork: "long-tool-call" });
  let s25b = assignWorker(FORKED(), { branchId: "b2", worker: "worker:b2", now: 60000 }).state;
  s25b = acquireLease(s25b, { branchId: "b2", holder: "worker:b2", now: 60010 }).state;
  const fz25b = cancelFence(s25b, { requestedAt: 70000, actor: "master", now: 70000 });
  const rep25short = reportCanceledAtSafePoint(fz25b.state, { branchId: "b2", holder: "worker:b2", now: 82000, observedStopDelayMs: 12000, activeWork: "short-task" });
  check("r2 P2-1 长任务早到/report 观测判定：leaseHeartbeat(now=+3000, long-tool-call) → stopDeferred=true、mayExceed10s=false、guaranteedWithin10s=false、observedStopDelayMs=3000；reportCanceledAtSafePoint 长任务 obs=3000 → mayExceed10s=false、guaranteedWithin10s=false、payload.source=worker-declared、observationSource=worker-declared；短任务 obs=12000 → mayExceed10s=true、guaranteedWithin10s=false",
    hb25early.ok === true && hb25early.stopDeferred === true && hb25early.mayExceed10s === false && hb25early.guaranteedWithin10s === false && hb25early.observedStopDelayMs === 3000 && hb25early.report.deferred === true &&
    rep25long.ok === true && rep25long.mayExceed10s === false && rep25long.guaranteedWithin10s === false && rep25long.observedStopDelayMs === 3000 && rep25long.event.payload.source === "worker-declared" && rep25long.observationSource === "worker-declared" && rep25long.latencyObservation.guaranteedWithin10s === false &&
    rep25short.ok === true && rep25short.mayExceed10s === true && rep25short.guaranteedWithin10s === false && rep25short.observedStopDelayMs === 12000 && rep25short.event.payload.source === "worker-declared",
    JSON.stringify({ hb: { may: hb25early.mayExceed10s, g: hb25early.guaranteedWithin10s, obs: hb25early.observedStopDelayMs }, long: { may: rep25long.mayExceed10s, g: rep25long.guaranteedWithin10s }, short: { may: rep25short.mayExceed10s, g: rep25short.guaranteedWithin10s, obs: rep25short.observedStopDelayMs } }));

  // 26) r2 P3-2：expireLeases 在围栏（cancel_requested）后跳过围栏分支并列入 fenced，不中断批量、不写事件
  const exp26 = expireLeases(fz21.state, { now: 91000, actor: "master" });
  check("r2 P3-2 expireLeases 围栏跳过：fz21.state（b1 lease expiresAt=90010、fence cancel_requested@70000）→ expireLeases(now=91000, master) → ok=true、expired=[]、expiredCount=0、fenced=[\"b1\"]、state.revision 不变、无 branch.lease.expired 事件（不硬失败）",
    exp26.ok === true && exp26.expiredCount === 0 && JSON.stringify(exp26.fenced) === JSON.stringify(["b1"]) && exp26.state.revision === fz21.state.revision && !exp26.state.events.some((e) => e.type === "branch.lease.expired") && exp26.state.branches.b1.lease.expiredAt === null,
    JSON.stringify({ ok: exp26.ok, expired: exp26.expired, fenced: exp26.fenced, rev: exp26.revision }));

  // 27) r2 P3-1（T407 r2 登记）：reportCanceledAtSafePoint payload 同时写 master 可算 elapsedMs；worker 自报 obs 与 elapsed 不一致 → observationMismatch=true
  let s27 = assignWorker(FORKED(), { branchId: "b1", worker: "worker:w1", now: 60000 }).state;
  s27 = acquireLease(s27, { branchId: "b1", holder: "worker:w1", now: 60010 }).state;
  const fz27 = cancelFence(s27, { requestedAt: 70000, actor: "master", now: 70000 });
  const rep27 = reportCanceledAtSafePoint(fz27.state, { branchId: "b1", holder: "worker:w1", now: 82000, observedStopDelayMs: 1000, activeWork: "short-task" });
  check("r2 P3（T407 r2 登记）：reportCanceledAtSafePoint(now=82000, obs 自报 1000) → elapsedMs=12000（master 可算 at-requestedAt）、observedStopDelayMs=1000、observationMismatch=true、payload.elapsedMs=12000、payload.observationMismatch=true、payload.elapsedSource=master-computed、返回 observationMismatch=true；obs 与 elapsed 一致时（第 21 项 1500=1500）mismatch=false",
    rep27.ok === true && rep27.observedStopDelayMs === 1000 && rep27.elapsedMs === 12000 && rep27.observationMismatch === true && rep27.elapsedSource === "master-computed" && rep27.event.payload.elapsedMs === 12000 && rep27.event.payload.observationMismatch === true && rep27.event.payload.elapsedSource === "master-computed" && rep27.event.payload.observedStopDelayMs === 1000 && rep21.event.payload.observationMismatch === false && rep21.event.payload.elapsedMs === 1500,
    JSON.stringify({ obs: rep27.observedStopDelayMs, elapsed: rep27.elapsedMs, mismatch: rep27.observationMismatch, payload: { elapsedMs: rep27.event.payload.elapsedMs, mismatch: rep27.event.payload.observationMismatch }, ok21: rep21.event.payload.observationMismatch === false }));
} finally {
}
console.log(fail === 0 ? "\nT407 GOAL LEASE OK" : "\nT407 GOAL LEASE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
