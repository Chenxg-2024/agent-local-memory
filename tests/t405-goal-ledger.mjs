// Author: Ansel · Chen
// T405：并行任务账本（master/worker、fork/join）；事件追加幂等键不双写 + revision 单调（expectedRevision 乐观并发）；join 策略 all/any/quorum 仅在 parallel[].policy/quorum（拓扑不变）；事件可审计；fence 后拒绝非终态。
import {
  LEDGER_SCHEMA, JOIN_POLICIES, DEFAULT_BRANCHES, LEDGER_META_PREFIX, EVENT_TYPES, LEDGER_FENCED_ALLOWED,
  createParallelLedger, appendLedgerEvent, forkLedger, assignWorker, submitBranchEvent, concurrentSubmit, evaluateJoin,
  setParallelPolicy, fenceLedgerForCancel, ledgerSummary, auditTrail, saveLedger, loadLedger,
  MASTER_ONLY_EVENTS, isLedgerAuthorizedActor, WORKER_ID_RE, clearIdempotencyKey,
} from "../engine/goal-ledger.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const mkMem = () => { const m = new Map(); return { m, getMeta: async (k) => (m.has(k) ? m.get(k) : undefined), setMeta: async (k, v) => { m.set(k, v); return true; }, flush: () => {} }; };
const NEW = (extra = {}) => {
  const r = createParallelLedger({ goalId: "goal-t405", now: 1000, ...extra });
  if (!r.ok) throw new Error("create failed: " + r.code);
  return r.state;
};
const FORKED = (extra = {}) => {
  const s = NEW(extra);
  const f = forkLedger(s, { actor: "master", now: 1001 });
  if (!f.ok) throw new Error("fork failed: " + f.code);
  return f.state;
};
const RESULT = (s, branchId, result, ikey, expectedRevision) => submitBranchEvent(s, { branchId, type: "branch.result", actor: "worker:" + branchId, payload: { result }, idempotencyKey: ikey, expectedRevision, at: 2000 });
const FAILED = (s, branchId, error, ikey) => submitBranchEvent(s, { branchId, type: "branch.failed", actor: "worker:" + branchId, payload: { error }, idempotencyKey: ikey, at: 2001 });

try {
  // 1) createParallelLedger 默认三分支/all/revision 0/topology；非法参数
  const c0 = createParallelLedger({ goalId: "goal-t405", now: 1000 });
  const s0 = c0.state;
  const topoOk = s0.topology.entry === "master" && s0.topology.join === "join" && s0.topology.exit === "exit" && JSON.stringify(s0.topology.branches) === JSON.stringify(["b1", "b2", "b3"]) && JSON.stringify(s0.topology.forkOut) === JSON.stringify(["b1", "b2", "b3"]) && JSON.stringify(s0.topology.joinIn) === JSON.stringify(["b1", "b2", "b3"]);
  const b0 = s0.branches;
  const cQ = createParallelLedger({ goalId: "goal-q", policy: "quorum", quorum: 2, now: 1000 });
  const badG = createParallelLedger({ goalId: "" });
  const badB1 = createParallelLedger({ goalId: "g", branches: [] });
  const badB2 = createParallelLedger({ goalId: "g", branches: ["b1", "b1"] });
  const badP = createParallelLedger({ goalId: "g", policy: "majority" });
  const badQ1 = createParallelLedger({ goalId: "g", policy: "quorum", quorum: 0 });
  const badQ2 = createParallelLedger({ goalId: "g", policy: "quorum", quorum: 4 });
  const badQ3 = createParallelLedger({ goalId: "g", policy: "quorum", quorum: 1.5 });
  check("createParallelLedger：默认 3 分支 b1/b2/b3、policy=all、revision=0、master=master、topology entry=master/forkOut=branches/join=join/joinIn=branches/exit=exit；各 branch pending + 默认 worker:branch；quorum 策略 quorum=2 合法；非法参数拒绝（空 goalId→INVALID_GOAL_ID、空 branches→INVALID_BRANCHES、重复→DUPLICATE_BRANCH、policy 非法→INVALID_POLICY、quorum 0/4/1.5→INVALID_QUORUM）",
    c0.ok === true && s0.schema === LEDGER_SCHEMA && s0.revision === 0 && s0.master === "master" && s0.parallel.policy === "all" && s0.parallel.quorum === null && topoOk && DEFAULT_BRANCHES.length === 3 && Object.keys(b0).length === 3 && ["b1", "b2", "b3"].every((id) => b0[id].status === "pending" && b0[id].worker === "worker:" + id && b0[id].finishedAt === null && b0[id].result === null) && s0.fork.done === false && s0.join.status === "pending" && s0.exit.reached === false && s0.events.length === 0 && JSON.stringify(JOIN_POLICIES) === JSON.stringify(["all", "any", "quorum"]) &&
    cQ.ok === true && cQ.state.parallel.policy === "quorum" && cQ.state.parallel.quorum === 2 &&
    badG.code === "INVALID_GOAL_ID" && badB1.code === "INVALID_BRANCHES" && badB2.code === "DUPLICATE_BRANCH" && badP.code === "INVALID_POLICY" && badQ1.code === "INVALID_QUORUM" && badQ2.code === "INVALID_QUORUM" && badQ3.code === "INVALID_QUORUM",
    JSON.stringify({ rev: s0.revision, pol: s0.parallel, topo: topoOk, bad: [badG.code, badB1.code, badB2.code, badP.code, badQ1.code, badQ2.code, badQ3.code] }));

  // 2) forkLedger：仅 master；master fork → revision 1、fork.done、branches running；重复 fork 幂等
  const forkBad = forkLedger(s0, { actor: "worker:b1", now: 1001 });
  const f1 = forkLedger(s0, { actor: "master", now: 1001 });
  const sf1 = f1.state;
  const f2 = forkLedger(sf1, { actor: "master", now: 1002 });
  check("forkLedger：非 master（worker:b1）→ UNAUTHORIZED_FORK 不改状态；master fork → ok/applied、revision=1、fork.done=true、三分支 pending→running、事件 ledger.fork（seq1/rev1/actor=master/payload branches+topology）；再次 fork → alreadyForked/duplicate/applied=false、revision 仍 1、events 仍 1 条（不双写）",
    forkBad.ok === false && forkBad.code === "UNAUTHORIZED_FORK" && f1.ok === true && f1.applied === true && f1.revision === 1 && sf1.fork.done === true && sf1.fork.at === 1001 && ["b1", "b2", "b3"].every((id) => sf1.branches[id].status === "running") && sf1.events.length === 1 && sf1.events[0].type === "ledger.fork" && sf1.events[0].seq === 1 && sf1.events[0].revision === 1 && sf1.events[0].actor === "master" && JSON.stringify(sf1.events[0].payload.branches) === JSON.stringify(["b1", "b2", "b3"]) &&
    f2.ok === true && f2.alreadyForked === true && f2.duplicate === true && f2.applied === false && f2.revision === 1 && f2.state.events.length === 1,
    JSON.stringify({ bad: forkBad.code, rev: f1.revision, f2: { dup: f2.duplicate, rev: f2.revision, ev: f2.state.events.length } }));

  // 3) assignWorker + branch.started + 未知 branch 拒绝
  const as1 = assignWorker(sf1, { branchId: "b2", worker: "worker:w2", now: 1100 });
  const st1 = submitBranchEvent(as1.state, { branchId: "b2", type: "branch.started", actor: "worker:w2", payload: { worker: "worker:w2" }, idempotencyKey: "start:b2", at: 1101 });
  const badBr = submitBranchEvent(st1.state, { branchId: "b9", type: "branch.progress", idempotencyKey: "x", at: 1102 });
  check("assignWorker/branch.started：assignWorker(b2→worker:w2) → revision 2、branches.b2.worker=worker:w2；b2 branch.started → startedAt=1101、status running；未知 branch（b9）→ INVALID_BRANCH 且 revision 不变",
    as1.ok === true && as1.revision === 2 && as1.state.branches.b2.worker === "worker:w2" && as1.state.branches.b2.assignedAt === 1100 && st1.ok === true && st1.revision === 3 && st1.state.branches.b2.startedAt === 1101 && st1.state.branches.b2.status === "running" && badBr.ok === false && badBr.code === "INVALID_BRANCH" && st1.state.revision === 3,
    JSON.stringify({ w: as1.state.branches.b2.worker, st: st1.state.branches.b2.startedAt, bad: badBr.code }));

  // 4) 事件幂等键：同 key 不双写；不同 key 追加；eventId 幂等
  const p1 = submitBranchEvent(sf1, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { note: "step1" }, idempotencyKey: "b1-p1", at: 1200 });
  const p1b = submitBranchEvent(p1.state, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { note: "step1-again" }, idempotencyKey: "b1-p1", at: 1201 });
  const p2 = submitBranchEvent(p1b.state, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { note: "step2" }, idempotencyKey: "b1-p2", at: 1202 });
  const e1 = appendLedgerEvent(p2.state, { type: "master.note", actor: "master", eventId: "fixed-evt-1", at: 1203, payload: { text: "note" } });
  const e2 = appendLedgerEvent(e1.state, { type: "master.note", actor: "master", eventId: "fixed-evt-1", at: 1204, payload: { text: "note2" } });
  check("事件幂等：branch.progress key=b1-p1 首次 accepted（revision+1）；同 key 重复（不同 payload/at）→ duplicate=true/applied=false、revision 不变、events 长度不变；不同 key b1-p2 → 追加；同 eventId=fixed-evt-1 重复 → duplicate 不双写",
    p1.ok === true && p1.applied === true && p1b.ok === true && p1b.duplicate === true && p1b.applied === false && p1b.revision === p1.revision && p1b.state.events.length === p1.state.events.length && p2.ok === true && p2.applied === true && p2.revision === p1.revision + 1 && e1.ok === true && e1.applied === true && e2.ok === true && e2.duplicate === true && e2.applied === false && e2.revision === e1.revision && e2.state.events.length === e1.state.events.length,
    JSON.stringify({ p1: p1.revision, dup: p1b.duplicate, p2: p2.revision, e1: e1.revision, e2: { dup: e2.duplicate, rev: e2.revision } }));

  // 5) revision 单调 + seq 连续
  let rs = FORKED();
  const revs = [rs.revision];
  for (let i = 1; i <= 6; i++) {
    const r = submitBranchEvent(rs, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { i }, idempotencyKey: "mono-" + i, at: 1300 + i });
    if (!r.ok) break;
    rs = r.state;
    revs.push(rs.revision);
  }
  const seqs = rs.events.map((e) => e.seq);
  const evRevs = rs.events.map((e) => e.revision);
  check("revision 单调：连续 6 个事件 → revisions 严格递增 1..7（首 fork + 6）；events seq 连续 1..7；state.revision===events.length；每条 event.revision===其序号",
    revs.length === 7 && revs.every((v, i) => v === i + 1) && rs.revision === 7 && rs.events.length === 7 && seqs.every((v, i) => v === i + 1) && evRevs.every((v, i) => v === i + 1),
    JSON.stringify({ revs, seqs, evRevs: evRevs.slice(-3) }));

  // 6) expectedRevision 乐观并发
  const base6 = FORKED();
  const ok6 = submitBranchEvent(base6, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { a: 1 }, idempotencyKey: "exp-1", expectedRevision: base6.revision, at: 1400 });
  const stale6 = submitBranchEvent(ok6.state, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { a: 2 }, idempotencyKey: "exp-2", expectedRevision: base6.revision, at: 1401 });
  const batch6 = concurrentSubmit(base6, [
    { type: "branch.progress", branchId: "b1", actor: "worker:b1", idempotencyKey: "cc-1", expectedRevision: base6.revision, at: 1402, payload: { n: 1 } },
    { type: "branch.progress", branchId: "b2", actor: "worker:b2", idempotencyKey: "cc-2", expectedRevision: base6.revision, at: 1403, payload: { n: 2 } },
  ], { now: 1402 });
  check("expectedRevision 乐观并发：匹配当前 revision → 接受并 revision+1；旧 expectedRevision → REVISION_CONFLICT（applied=false，不改 state）；同一 expectedRevision 的两个不同事件并发提交 → 仅第一个 accepted（revision+1），第二个 conflicts=[REVISION_CONFLICT]（currentRevision=+1）",
    ok6.ok === true && ok6.applied === true && ok6.revision === base6.revision + 1 && stale6.ok === false && stale6.code === "REVISION_CONFLICT" && stale6.applied === false && stale6.currentRevision === base6.revision + 1 && stale6.state.revision === base6.revision + 1 && batch6.acceptedCount === 1 && batch6.conflictCount === 1 && batch6.conflicts[0].expectedRevision === base6.revision && batch6.conflicts[0].currentRevision === base6.revision + 1,
    JSON.stringify({ ok: ok6.revision, stale: stale6.code, batch: { acc: batch6.acceptedCount, conf: batch6.conflictCount, cur: batch6.conflicts[0] && batch6.conflicts[0].currentRevision } }));

  // 7) concurrentSubmit：重复/并发混合统计；revision 增量=accepted 数；无重复 key/eventId
  const base7 = FORKED();
  const batch7 = concurrentSubmit(base7, [
    { type: "branch.progress", branchId: "b1", actor: "worker:b1", idempotencyKey: "m-1", at: 1501, payload: { p: 1 } },
    { type: "branch.progress", branchId: "b1", actor: "worker:b1", idempotencyKey: "m-1", at: 1502, payload: { p: 1 } },
    { type: "branch.result", branchId: "b1", actor: "worker:b1", idempotencyKey: "m-2", at: 1503, payload: { result: "r1" } },
    { type: "branch.result", branchId: "b1", actor: "worker:b1", idempotencyKey: "m-2", at: 1504, payload: { result: "r1" } },
    { type: "branch.progress", branchId: "b2", actor: "worker:b2", idempotencyKey: "m-3", at: 1505, payload: { p: 3 } },
    { type: "branch.result", branchId: "b2", actor: "worker:b2", idempotencyKey: "m-4", at: 1506, payload: { result: "r2" } },
    { type: "branch.progress", branchId: "b3", actor: "worker:b3", idempotencyKey: "m-5", at: 1507, payload: { p: 5 } },
    { type: "branch.progress", branchId: "b9", actor: "worker:b9", idempotencyKey: "m-6", at: 1508, payload: { p: 6 } },
  ], { now: 1500 });
  const keys7 = batch7.state.events.map((e) => e.idempotencyKey);
  const ids7 = batch7.state.events.map((e) => e.eventId);
  check("concurrentSubmit 混合并发：8 条输入（含 2 对重复 key + 1 个无效分支）→ acceptedCount=5、duplicateCount=2、rejectedCount=1（INVALID_BRANCH）、conflictCount=0；revision 增量=5（base 1 → 6）；events 无重复 idempotencyKey/eventId；b1/b2 done",
    batch7.acceptedCount === 5 && batch7.duplicateCount === 2 && batch7.rejectedCount === 1 && batch7.rejected[0].code === "INVALID_BRANCH" && batch7.conflictCount === 0 && batch7.state.revision === base7.revision + 5 && batch7.state.events.length === base7.events.length + 5 && new Set(keys7).size === keys7.length && new Set(ids7).size === ids7.length && batch7.state.branches.b1.status === "done" && batch7.state.branches.b2.status === "done" && batch7.state.branches.b3.status === "running",
    JSON.stringify({ acc: batch7.acceptedCount, dup: batch7.duplicateCount, rej: batch7.rejected, conf: batch7.conflictCount, rev: batch7.state.revision }));

  // 8) branch.result/failed 终态 + 再写拒绝
  let s8 = FORKED();
  const r1 = RESULT(s8, "b1", { value: 42 }, "res-b1");
  s8 = r1.state;
  const r1again = submitBranchEvent(s8, { branchId: "b1", type: "branch.result", actor: "worker:b1", payload: { result: { value: 43 } }, idempotencyKey: "res-b1-2", at: 2100 });
  const f2b = FAILED(s8, "b2", "boom", "fail-b2");
  s8 = f2b.state;
  const f2again = RESULT(s8, "b2", "late", "res-b2-late");
  check("branch.result/failed 终态：b1 result → status done/result={value:42}/finishedAt/resultRevision；b1 再 result（不同 key）→ BRANCH_ALREADY_FINAL 拒绝；b2 failed → status failed/failure.error='boom'；b2 再 result → BRANCH_ALREADY_FINAL",
    r1.ok === true && r1.state.branches.b1.status === "done" && r1.state.branches.b1.result && r1.state.branches.b1.result.value === 42 && r1.state.branches.b1.finishedAt === 2000 && r1.state.branches.b1.resultRevision === r1.revision && r1again.ok === false && r1again.code === "BRANCH_ALREADY_FINAL" && r1again.state.revision === r1.revision && f2b.ok === true && f2b.state.branches.b2.status === "failed" && f2b.state.branches.b2.failure.error === "boom" && f2again.ok === false && f2again.code === "BRANCH_ALREADY_FINAL",
    JSON.stringify({ r1: r1.state.branches.b1, again: r1again.code, f2: f2b.state.branches.b2.failure, f2again: f2again.code }));

  // 9) join all：1/3、2/3 pending；重复 evaluate 不双写；3/3 joined + exit.reached
  let s9 = FORKED();
  let j = evaluateJoin(s9, { now: 3000 });
  s9 = j.state;
  const j0dup = evaluateJoin(s9, { now: 3001 });
  s9 = RESULT(s9, "b1", "r1", "all-b1").state;
  j = evaluateJoin(s9, { now: 3002 });
  s9 = j.state;
  const j1dup = evaluateJoin(s9, { now: 3003 });
  s9 = RESULT(s9, "b2", "r2", "all-b2").state;
  j = evaluateJoin(s9, { now: 3004 });
  s9 = j.state;
  const evCountBefore = s9.events.length;
  s9 = RESULT(s9, "b3", "r3", "all-b3").state;
  j = evaluateJoin(s9, { now: 3005 });
  s9 = j.state;
  const j3dup = evaluateJoin(s9, { now: 3006 });
  check("join all：fork 后 0 done → pending（join.evaluated），重复评估同状态 duplicate 不双写；b1 done → pending；b2 done → pending；b3 done → satisfied=true/status=joined/winners=[b1,b2,b3]/doneCount=3、join.joined 事件、exit.reached=true；再评估 duplicate 不双写（events 不增）",
    j0dup.duplicate === true && j0dup.applied === false && j0dup.satisfied === false && j0dup.status === "pending" && j1dup.duplicate === true && j1dup.applied === false && j1dup.revision === 4 && evCountBefore === s9.events.length - 2 &&
    (() => { const last = s9.events[s9.events.length - 1]; return last.type === "join.joined" && last.payload.satisfied === true && last.payload.winners.join(",") === "b1,b2,b3"; })() && j.satisfied === true && j.status === "joined" && j.doneCount === 3 && j.open.length === 0 && j.exitReached === true && s9.exit.reached === true && s9.exit.at === 3005 && s9.join.status === "joined" && j3dup.duplicate === true && j3dup.applied === false && j3dup.revision === j.revision,
    JSON.stringify({ dup0: j0dup.duplicate, j1: { st: j.status, sat: j.satisfied }, ev: s9.events.map((e) => e.type), exit: s9.exit }));

  // 10) join all 含失败： unsatisfied 不伪造成功
  let s10 = FORKED();
  s10 = RESULT(s10, "b1", "ok", "f-b1").state;
  s10 = FAILED(s10, "b2", "timeout", "f-b2").state;
  s10 = RESULT(s10, "b3", "ok", "f-b3").state;
  const j10 = evaluateJoin(s10, { now: 3100 });
  check("join all 含失败：b1 done、b2 failed、b3 done → satisfied=false、status=unsatisfied、open=[]、failed=[b2]、winners=[b1,b3]、exit.reached=false、事件 join.unsatisfied（不伪造成功）",
    j10.ok === true && j10.satisfied === false && j10.status === "unsatisfied" && j10.open.length === 0 && JSON.stringify(j10.failed) === JSON.stringify(["b2"]) && JSON.stringify(j10.winners) === JSON.stringify(["b1", "b3"]) && j10.exitReached === false && j10.state.exit.reached === false && j10.applied === true && j10.event.type === "join.unsatisfied" && j10.event.payload.satisfied === false,
    JSON.stringify({ sat: j10.satisfied, st: j10.status, failed: j10.failed, ev: j10.event && j10.event.type, exit: j10.state.exit }));

  // 11) join any
  let s11 = FORKED({ policy: "any" });
  const j11a = evaluateJoin(s11, { now: 3200 });
  s11 = j11a.state;
  s11 = RESULT(s11, "b2", "fast", "any-b2").state;
  const j11b = evaluateJoin(s11, { now: 3201 });
  check("join any：0 done → pending（satisfied=false）；b2 done（b1/b3 仍 running）→ satisfied=true/status=joined/winners=[b2]/open=[b1,b3]、exit.reached=true（any 策略任一完成即汇合）",
    j11a.satisfied === false && j11a.status === "pending" && j11b.ok === true && j11b.satisfied === true && j11b.status === "joined" && JSON.stringify(j11b.winners) === JSON.stringify(["b2"]) && JSON.stringify(j11b.open) === JSON.stringify(["b1", "b3"]) && j11b.exitReached === true && j11b.event.type === "join.joined" && j11b.event.payload.policy === "any",
    JSON.stringify({ a: j11a.status, b: { st: j11b.status, w: j11b.winners, open: j11b.open } }));

  // 12) join quorum（2/3 与 3/3）
  let s12 = FORKED({ policy: "quorum", quorum: 2 });
  s12 = RESULT(s12, "b1", "q1", "q-b1").state;
  const j12a = evaluateJoin(s12, { now: 3300 });
  s12 = j12a.state;
  s12 = RESULT(s12, "b2", "q2", "q-b2").state;
  const j12b = evaluateJoin(s12, { now: 3301 });
  let s12c = FORKED({ policy: "quorum", quorum: 3 });
  s12c = RESULT(s12c, "b1", "q1", "q3-b1").state;
  s12c = RESULT(s12c, "b2", "q2", "q3-b2").state;
  const j12c = evaluateJoin(s12c, { now: 3302 });
  s12c = j12c.state;
  s12c = RESULT(s12c, "b3", "q3", "q3-b3").state;
  const j12d = evaluateJoin(s12c, { now: 3303 });
  check("join quorum：quorum=2 时 b1 done → pending（done 1/2）；b2 done → joined（done 2/2、winners=[b1,b2]、open=[b3]、event.payload.quorum=2）；quorum=3 时 2 done → pending、3 done → joined",
    j12a.ok === true && j12a.satisfied === false && j12a.status === "pending" && j12b.satisfied === true && j12b.status === "joined" && j12b.doneCount === 2 && j12b.event.payload.quorum === 2 && JSON.stringify(j12b.winners) === JSON.stringify(["b1", "b2"]) && JSON.stringify(j12b.open) === JSON.stringify(["b3"]) &&
    j12c.satisfied === false && j12c.status === "pending" && j12c.doneCount === 2 && j12d.satisfied === true && j12d.status === "joined" && j12d.doneCount === 3 && j12d.event.payload.quorum === 3,
    JSON.stringify({ q2: [j12a.status, j12b.status], q3: [j12c.status, j12d.status] }));

  // 13) setParallelPolicy 仅改 parallel[].policy/quorum，拓扑不变
  let s13 = FORKED();
  s13 = RESULT(s13, "b1", "p1", "pol-b1").state;
  const before13 = cloneJson(s13);
  const polBad = setParallelPolicy(s13, { policy: "none", actor: "master", now: 3400 });
  const polBadQ = setParallelPolicy(s13, { policy: "quorum", quorum: 5, actor: "master", now: 3401 });
  const polUnauth = setParallelPolicy(s13, { policy: "any", actor: "worker:b1", now: 3402 });
  const pol1 = setParallelPolicy(s13, { policy: "any", actor: "master", reason: "fast join", now: 3403 });
  const pol1same = setParallelPolicy(pol1.state, { policy: "any", actor: "master", now: 3404 });
  check("setParallelPolicy：非 master → UNAUTHORIZED_POLICY；非法 policy → INVALID_POLICY；quorum 越界 → INVALID_QUORUM；master all→any → changed/ok、parallel.policy=any、拓扑 depth 相等（topologyUnchanged=true）、branches/results/events 保留、事件 ledger.policy.updated（payload from/to/reason/topologyUnchanged）；同策略重复 → unchanged 不写事件",
    polBad.ok === false && polBad.code === "INVALID_POLICY" && polBadQ.ok === false && polBadQ.code === "INVALID_QUORUM" && polUnauth.ok === false && polUnauth.code === "UNAUTHORIZED_POLICY" && pol1.ok === true && pol1.changed === true && pol1.applied === true && pol1.policy === "any" && pol1.state.parallel.policy === "any" && pol1.state.parallel.quorum === null && pol1.topologyUnchanged === true && JSON.stringify(pol1.topologyBefore) === JSON.stringify(pol1.topologyAfter) && JSON.stringify(pol1.state.topology) === JSON.stringify(before13.topology) && pol1.state.branches.b1.status === "done" && pol1.state.branches.b1.result === "p1" && pol1.state.events.length === before13.events.length + 1 && pol1.event.type === "ledger.policy.updated" && pol1.event.payload.from.policy === "all" && pol1.event.payload.to.policy === "any" && pol1.event.payload.topologyUnchanged === true && pol1.event.payload.reason === "fast join" && pol1same.ok === true && pol1same.unchanged === true && pol1same.applied === false && pol1same.state.events.length === pol1.state.events.length,
    JSON.stringify({ bad: [polBad.code, polBadQ.code, polUnauth.code], pol: { changed: pol1.changed, topo: pol1.topologyUnchanged, ev: pol1.event && pol1.event.type }, same: pol1same.unchanged }));

  // 14) 策略切换只改 parallel：从 b1 done 同一状态出发分别按 any/quorum(2)/all 评估结果不同，拓扑始终不变；s14 最终 quorum(2)+b2 done → joined
  let s14 = FORKED();
  s14 = RESULT(s14, "b1", "x", "sw-b1").state;
  const topoRef = JSON.stringify(s14.topology);
  const sw1 = setParallelPolicy(s14, { policy: "any", actor: "master", now: 3500 });
  const eAny = evaluateJoin(sw1.state, { now: 3501 });
  let sq = FORKED();
  sq = RESULT(sq, "b1", "x", "sw2-b1").state;
  const swQ = setParallelPolicy(sq, { policy: "quorum", quorum: 2, actor: "master", now: 3502 });
  const eQ2 = evaluateJoin(swQ.state, { now: 3503 });
  sq = RESULT(eQ2.state, "b2", "y", "sw2-b2").state;
  const swQ2 = setParallelPolicy(sq, { policy: "quorum", quorum: 2, actor: "master", now: 3506 });
  const eQ2b = evaluateJoin(swQ2.state, { now: 3507 });
  let sa = FORKED();
  sa = RESULT(sa, "b1", "x", "sw3-b1").state;
  const swA = setParallelPolicy(sa, { policy: "all", actor: "master", now: 3504 });
  const eAll = evaluateJoin(swA.state, { now: 3505 });
  const swF = setParallelPolicy(sw1.state, { policy: "quorum", quorum: 2, actor: "master", now: 3510 });
  s14 = RESULT(swF.state, "b2", "y", "sw-b2").state;
  const eQ2final = evaluateJoin(s14, { now: 3511 });
  s14 = eQ2final.state;
  check("策略切换仅改 parallel：从 b1 done 同一状态出发，any→评估 joined（任一）、quorum(2)→评估 pending（1/2）、all（b1 done）→评估 pending（1/3）；quorum(2)+b2 done → joined（2/2、winners=[b1,b2]）；setParallelPolicy 每次 topology 深比较=初值且 topologyUnchanged=true（同策略 unchanged 不写事件）；未汇合切换不写 join 终态；s14 最终 quorum(2)+b2 done → joined；事件/结果保留",
    JSON.stringify(sw1.state.topology) === topoRef && JSON.stringify(swQ.state.topology) === topoRef && JSON.stringify(swF.state.topology) === topoRef && JSON.stringify(s14.topology) === topoRef && sw1.topologyUnchanged && swQ.topologyUnchanged && swQ2.topologyUnchanged && swA.topologyUnchanged && swF.topologyUnchanged &&
    sw1.changed === true && sw1.applied === true && swQ.changed === true && swQ2.unchanged === true && swQ2.applied === false && swA.unchanged === true && swA.applied === false && swF.changed === true &&
    eAny.ok === true && eAny.applied === true && eAny.satisfied === true && eAny.status === "joined" && eAny.event.payload.policy === "any" && eQ2.ok === true && eQ2.applied === true && eQ2.satisfied === false && eQ2.status === "pending" && eQ2.event.payload.policy === "quorum" && eQ2.event.payload.quorum === 2 && eAll.ok === true && eAll.applied === true && eAll.satisfied === false && eAll.status === "pending" && eAll.event.payload.policy === "all" &&
    eQ2b.satisfied === true && eQ2b.status === "joined" && eQ2b.doneCount === 2 && eQ2b.winners.join(",") === "b1,b2" && eQ2final.satisfied === true && eQ2final.status === "joined" && eQ2final.winners.join(",") === "b1,b2" && s14.join.status === "joined" && s14.exit.reached === true && s14.events.some((e) => e.type === "ledger.policy.updated") && s14.branches.b1.result === "x" && s14.branches.b2.result === "y",
    JSON.stringify({ topo: JSON.stringify(s14.topology) === topoRef, eAny: eAny.status, eQ2: eQ2.status, eAll: eAll.status, eQ2b: eQ2b.status, final: eQ2final.status }));

  // 15) 审计轨迹 + summary
  const s15 = s14;
  const trail = auditTrail(s15);
  const sum = ledgerSummary(s15);
  const traOk = trail.length === s15.events.length && trail.every((e, i) => e.seq === i + 1 && e.revision === i + 1 && e.eventId && e.idempotencyKey && e.type && e.goalId === "goal-t405" && typeof e.actor === "string" && e.actor.length > 0 && typeof e.at === "number" && e.payload && typeof e.payload === "object");
  const idsOk = new Set(trail.map((e) => e.eventId)).size === trail.length;
  check("审计轨迹/摘要：auditTrail 每条含 seq 连续 1..n、revision 严格递增、eventId 唯一、idempotencyKey/type/goalId/actor/at/payload；ledgerSummary（revision/policy/quorum/topology/fork/branches/join/exit/types/eventCount/idempotencyCount）与 state 一致",
    traOk && idsOk && sum.goalId === "goal-t405" && sum.revision === s15.revision && sum.policy === s15.parallel.policy && sum.quorum === s15.parallel.quorum && sum.fork.done === true && sum.branches.b1.status === "done" && sum.branches.b2.result === "y" && sum.exit.reached === true && sum.eventCount === s15.events.length && sum.idempotencyCount === Object.keys(s15.idempotency).length && sum.types["ledger.fork"] === 1 && sum.types["ledger.policy.updated"] >= 1 && JSON.stringify(sum.topology) === JSON.stringify(s15.topology),
    JSON.stringify({ trailN: trail.length, idsOk, sum: { rev: sum.revision, typeN: Object.keys(sum.types).length, ev: sum.eventCount, idem: sum.idempotencyCount } }));

  // 16) 持久化 save/load + 重启后幂等仍生效
  const mem16 = mkMem();
  let s16 = FORKED();
  s16 = RESULT(s16, "b1", { ok: 1 }, "persist-b1").state;
  s16 = submitBranchEvent(s16, { branchId: "b2", type: "branch.progress", actor: "worker:b2", payload: { n: 1 }, idempotencyKey: "persist-p1", at: 3600 }).state;
  const sv = await saveLedger(mem16, s16);
  const ld = await loadLedger(mem16, "goal-t405");
  const dupAfter = submitBranchEvent(ld, { branchId: "b2", type: "branch.progress", actor: "worker:b2", payload: { n: 1 }, idempotencyKey: "persist-p1", at: 3601 });
  const nextAfter = submitBranchEvent(ld, { branchId: "b2", type: "branch.progress", actor: "worker:b2", payload: { n: 2 }, idempotencyKey: "persist-p2", at: 3602 });
  const ldMissing = await loadLedger(mem16, "goal-unknown");
  check("持久化 saveLedger/loadLedger：save → 返回存储键 meta:goal:ledger:goal-t405；load 读回与 state 深度一致（revision/events/idempotency/branches/parallel/join/topology）；重启后同幂等键 persist-p1 再提交 → duplicate 不双写；新 key persist-p2 → 追加 revision+1；未知 goalId → null",
    sv.ok === true && sv["key"] === LEDGER_META_PREFIX + "goal-t405" && JSON.stringify(ld) === JSON.stringify(s16) && dupAfter.ok === true && dupAfter.duplicate === true && dupAfter.applied === false && dupAfter.revision === s16.revision && nextAfter.ok === true && nextAfter.applied === true && nextAfter.revision === s16.revision + 1 && ldMissing === null,
    JSON.stringify({ saved: sv["key"], same: JSON.stringify(ld) === JSON.stringify(s16), dup: dupAfter.duplicate, next: nextAfter.revision }));

  // 17) 取消围栏联动（fence）：拒绝非终态事件 + 审计；允许 branch.canceled/join；同 key 重复不双写
  let s17 = FORKED();
  const fz = fenceLedgerForCancel(s17, { requestedAt: 4000, actor: "master", now: 4000 });
  s17 = fz.state;
  const fzDup = fenceLedgerForCancel(s17, { requestedAt: 4000, actor: "master", now: 4001 });
  const fzRej1 = submitBranchEvent(s17, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { x: 1 }, idempotencyKey: "fz-p1", at: 4002 });
  const fzRej2 = RESULT(s17, "b2", "late", "fz-res-b2");
  const fzCancel = submitBranchEvent(s17, { branchId: "b1", type: "branch.canceled", actor: "worker:b1", payload: { observedStopDelayMs: 1200 }, idempotencyKey: "fz-can-b1", at: 4003 });
  const j17 = evaluateJoin(fzCancel.state, { now: 4004 });
  check("取消围栏联动（fenceLedgerForCancel）：写 goal.cancel.requested（revision+1）+ state.fence=cancel_requested；同 requestedAt 重复 fence → duplicate 不双写；之后 branch.progress/branch.result → GOAL_FENCED（applied=false、revision 不变、audit 含 ledger.event.rejected_fenced）；branch.canceled 允许（b1 canceled、observedStopDelayMs 记录）；join 评估允许（open 剩 b2/b3 → join.evaluated）",
    fz.ok === true && fz.state.fence.status === "cancel_requested" && fz.state.fence.requestedAt === 4000 && fz.state.events.some((e) => e.type === "goal.cancel.requested") && fzDup.ok === true && fzDup.duplicate === true && fzDup.applied === false && fzRej1.ok === false && fzRej1.code === "GOAL_FENCED" && fzRej1.applied === false && fzRej1.revision === s17.revision && fzRej1.audit.event === "ledger.event.rejected_fenced" && fzRej1.audit.type === "branch.progress" && fzRej1.state.audit.some((a) => a.event === "ledger.event.rejected_fenced") && fzRej2.ok === false && fzRej2.code === "GOAL_FENCED" && fzCancel.ok === true && fzCancel.applied === true && fzCancel.state.branches.b1.status === "canceled" && fzCancel.state.branches.b1.observedStopDelayMs === 1200 && j17.ok === true && j17.satisfied === false && j17.status === "pending" && j17.open.length === 2,
    JSON.stringify({ fence: fz.state.fence, dup: fzDup.duplicate, rej: [fzRej1.code, fzRej2.code], cancelled: fzCancel.state.branches.b1.status, join: j17.status }));

  // 18) 事件类型/合法性校验 + 常量
  const badType = appendLedgerEvent(s17, { type: "branch.hack", branchId: "b1", idempotencyKey: "bad-type" });
  const badEv = appendLedgerEvent(FORKED(), { branchId: "b1" });
  const badLedger = appendLedgerEvent({}, { type: "master.note" });
  check("事件合法性：未知 type → INVALID_EVENT_TYPE；缺 type → INVALID_EVENT_TYPE；非法 ledger → INVALID_LEDGER；EVENT_TYPES 含 ledger.fork/ledger.policy.updated/branch.assigned/branch.started/branch.progress/branch.result/branch.failed/branch.canceled/master.note/join.evaluated/join.joined/join.unsatisfied；LEDGER_FENCED_ALLOWED 含 branch.canceled，不含 branch.progress/branch.result",
    badType.ok === false && badType.code === "INVALID_EVENT_TYPE" && badEv.ok === false && badEv.code === "INVALID_EVENT_TYPE" && badLedger.ok === false && badLedger.code === "INVALID_LEDGER" && ["ledger.fork", "ledger.policy.updated", "branch.assigned", "branch.started", "branch.progress", "branch.result", "branch.failed", "branch.canceled", "master.note", "join.evaluated", "join.joined", "join.unsatisfied"].every((t) => EVENT_TYPES.includes(t)) && LEDGER_FENCED_ALLOWED.includes("branch.canceled") && !LEDGER_FENCED_ALLOWED.includes("branch.progress") && !LEDGER_FENCED_ALLOWED.includes("branch.result"),
    JSON.stringify({ bad: [badType.code, badEv.code, badLedger.code], types: EVENT_TYPES.length }));

  // 19) worker 归属 / 终态保护 / joined 终态 / 重复 fence 纯函数
  let s19 = FORKED();
  const uw1 = submitBranchEvent(s19, { branchId: "b1", type: "branch.progress", actor: "worker:w2", payload: { x: 1 }, idempotencyKey: "uw-1", at: 5000 });
  const uwMaster = submitBranchEvent(s19, { branchId: "b1", type: "branch.progress", actor: "master", payload: { x: 2 }, idempotencyKey: "uw-2", at: 5001 });
  s19 = uwMaster.state;
  s19 = RESULT(s19, "b1", { ok: true }, "uw-res-b1").state;
  const progDone = submitBranchEvent(s19, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { x: 3 }, idempotencyKey: "uw-3", at: 5002 });
  const cancelDone = submitBranchEvent(s19, { branchId: "b1", type: "branch.canceled", actor: "worker:b1", payload: { observedStopDelayMs: 1 }, idempotencyKey: "uw-4", at: 5003 });
  const assignDone = assignWorker(s19, { branchId: "b1", worker: "worker:w9", now: 5004 });
  const startDone = submitBranchEvent(s19, { branchId: "b1", type: "branch.started", actor: "worker:b1", payload: {}, idempotencyKey: "uw-5", at: 5005 });
  const failed19 = FAILED(s19, "b2", "e2", "uw-fail-b2");
  const cancelFailed = submitBranchEvent(failed19.state, { branchId: "b2", type: "branch.canceled", actor: "worker:b2", idempotencyKey: "uw-6", at: 5006 });
  const joinPend = evaluateJoin(failed19.state, { now: 5007 });
  const s19p = joinPend.state;
  const cancelB3 = submitBranchEvent(s19p, { branchId: "b3", type: "branch.canceled", actor: "worker:b3", payload: { observedStopDelayMs: 900 }, idempotencyKey: "uw-can-b3", at: 5008 });
  const s19u = cancelB3.state;
  const joinUnsat = evaluateJoin(s19u, { now: 5009 });
  const s19u2 = joinUnsat.state;
  const evAfterUnsat = s19u2.events.length;
  const joinUnsatDup = evaluateJoin(s19u2, { now: 5010 });
  let s19any = FORKED({ policy: "any" });
  s19any = RESULT(s19any, "b1", "a", "uw-any-b1").state;
  const jAny = evaluateJoin(s19any, { now: 5020 });
  s19any = jAny.state;
  const jAnyDup = evaluateJoin(s19any, { now: 5021 });
  s19any = submitBranchEvent(s19any, { branchId: "b2", type: "branch.canceled", actor: "worker:b2", payload: { observedStopDelayMs: 100 }, idempotencyKey: "uw-any-can-b2", at: 5022 }).state;
  const evBeforeAny2 = s19any.events.length;
  const jAny2 = evaluateJoin(s19any, { now: 5023 });
  let s19f = FORKED();
  const fz19 = fenceLedgerForCancel(s19f, { requestedAt: 5100, actor: "master", now: 5100 });
  const s19f2 = fz19.state;
  const snap19 = cloneJson(s19f2);
  const fz19dup = fenceLedgerForCancel(s19f2, { requestedAt: 5100, actor: "master", now: 5101 });
  const fz19late = fenceLedgerForCancel(s19f2, { requestedAt: 5200, actor: "master", now: 5200 });
  check("worker 归属/终态保护/joined 终态/重复 fence 纯函数：worker:w2 写 b1 → UNAUTHORIZED_WORKER 不改状态（revision 仍 1）；master 代写 branch.progress → ok；b1 done 后 branch.progress/branch.canceled/branch.assigned/branch.started → BRANCH_ALREADY_FINAL（b1 仍 done、result 保留）；b2 failed 后 branch.canceled → BRANCH_ALREADY_FINAL（failure 保留）；b3 running canceled → ok；b1 done+b2 failed+b3 running → join pending（open=[b3]）；b3 canceled 后 → join.unsatisfied（done 1/3，exit 未达）；同状态再评估 → duplicate 不写事件；any 策略已 joined 后再评估（同态 duplicate；b2 canceled 后 sig 变）→ alreadyJoined/duplicate/applied=false、事件数不增、exitAt 保留 5020；重复 fence（requestedAt 5100）不改传入 state（深比较相等）；更晚 requestedAt（5200）的 fence 不改写原 requestedAt（仍 5100/cancel_requested）",
    uw1.ok === false && uw1.code === "UNAUTHORIZED_WORKER" && uw1.applied === false && uw1.revision === 1 && uw1.state.revision === 1 && uw1.expectedWorker === "worker:b1" && uwMaster.ok === true && uwMaster.applied === true &&
    s19.branches.b1.status === "done" && s19.branches.b1.result && s19.branches.b1.result.ok === true && s19.branches.b1.worker === "worker:b1" &&
    progDone.ok === false && progDone.code === "BRANCH_ALREADY_FINAL" && cancelDone.ok === false && cancelDone.code === "BRANCH_ALREADY_FINAL" && cancelDone.state.branches.b1.status === "done" && assignDone.ok === false && assignDone.code === "BRANCH_ALREADY_FINAL" && startDone.ok === false && startDone.code === "BRANCH_ALREADY_FINAL" &&
    failed19.ok === true && failed19.state.branches.b2.status === "failed" && cancelFailed.ok === false && cancelFailed.code === "BRANCH_ALREADY_FINAL" && cancelFailed.state.branches.b2.status === "failed" && cancelFailed.state.branches.b2.failure.error === "e2" &&
    joinPend.ok === true && joinPend.status === "pending" && joinPend.satisfied === false && JSON.stringify(joinPend.open) === JSON.stringify(["b3"]) && joinUnsat.ok === true && joinUnsat.status === "unsatisfied" && joinUnsat.satisfied === false && joinUnsat.doneCount === 1 && joinUnsat.failed.join(",") === "b2" && joinUnsat.canceled.join(",") === "b3" && joinUnsat.state.exit.reached === false && joinUnsat.event.type === "join.unsatisfied" && evAfterUnsat === joinUnsat.state.events.length && joinUnsatDup.duplicate === true && joinUnsatDup.applied === false && joinUnsatDup.state.events.length === evAfterUnsat &&
    jAny.ok === true && jAny.status === "joined" && jAny.exitAt === 5020 && jAnyDup.duplicate === true && jAnyDup.applied === false && jAny2.ok === true && jAny2.alreadyJoined === true && jAny2.duplicate === true && jAny2.applied === false && jAny2.status === "joined" && jAny2.satisfied === true && jAny2.revision === evBeforeAny2 && s19any.events.length === evBeforeAny2 && jAny2.exitAt === 5020 &&
    fz19.ok === true && fz19.state.fence.status === "cancel_requested" && fz19dup.ok === true && fz19dup.duplicate === true && fz19dup.applied === false && JSON.stringify(s19f2) === JSON.stringify(snap19) && fz19late.ok === true && fz19late.state.fence.requestedAt === 5100 && fz19late.state.fence.status === "cancel_requested",
    JSON.stringify({ uw: uw1.code, finals: [progDone.code, cancelDone.code, assignDone.code, startDone.code, cancelFailed.code], j: { pend: joinPend.status, unsat: joinUnsat.status, dup: joinUnsatDup.duplicate }, any: { st: jAny.status, a2: { already: jAny2.alreadyJoined, dup: jAny2.duplicate, exitAt: jAny2.exitAt } }, fence: { pure: JSON.stringify(s19f2) === JSON.stringify(snap19), lateReq: fz19late.state.fence.requestedAt } }));

  // 20) r2 P2-1/P3-1/P3-2/P3-3/P3-4：集中授权/绕过拒绝、仅显式键去重（同毫秒无 key 不去重）、fence 终态不可回退、NOT_FORKED、策略 unchanged 非 master 拒绝、旧快照 join 回填
  const s20raw = NEW();
  const jPre = evaluateJoin(s20raw, { now: 6000 });
  const s20 = FORKED();
  const bypassFork = appendLedgerEvent(s20, { type: "ledger.fork", actor: "worker:b1", idempotencyKey: "byp-fork", at: 6001, payload: {} });
  const bypassPol = appendLedgerEvent(s20, { type: "ledger.policy.updated", actor: "assistant", idempotencyKey: "byp-pol", at: 6002, payload: { to: { policy: "any" } } });
  const bypassCancelReq = appendLedgerEvent(s20, { type: "goal.cancel.requested", actor: "worker:b1", idempotencyKey: "byp-cr", at: 6003, payload: { requestedAt: 6003 } });
  const bypassCanceled = appendLedgerEvent(s20, { type: "goal.canceled", actor: "worker:b1", idempotencyKey: "byp-c", at: 6004, payload: {} });
  const bypassNote = appendLedgerEvent(s20, { type: "master.note", actor: "worker:b1", idempotencyKey: "byp-note", at: 6005, payload: {} });
  const bypassAgent = submitBranchEvent(s20, { branchId: "b1", type: "branch.progress", actor: "mcp:agent", idempotencyKey: "byp-agent", at: 6006, payload: {} });
  const badWorker1 = assignWorker(s20, { branchId: "b1", worker: "hacker", now: 6007 });
  const badWorker2 = assignWorker(s20, { branchId: "b1", worker: "", now: 6008 });
  const badAssign = assignWorker(s20, { branchId: "b1", worker: "worker:w5", actor: "worker:b1", now: 6009 });
  const goodAssign = assignWorker(s20, { branchId: "b1", worker: "worker:w5", now: 6010 });
  const authProxy = submitBranchEvent(goodAssign.state, { branchId: "b1", type: "branch.progress", actor: "user:cli", idempotencyKey: "auth-proxy", at: 6011, payload: { ok: 1 } });
  const s20n = FORKED();
  const idemBefore = Object.keys(s20n.idempotency).length;
  const nk1 = submitBranchEvent(s20n, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { same: true }, at: 7000 });
  const nk2 = submitBranchEvent(nk1.state, { branchId: "b1", type: "branch.progress", actor: "worker:b1", payload: { same: true }, at: 7000 });
  const s20f = FORKED();
  const fz20 = fenceLedgerForCancel(s20f, { requestedAt: 8000, actor: "master", now: 8000 });
  const fin20 = appendLedgerEvent(fz20.state, { type: "goal.canceled", actor: "master", idempotencyKey: "fin-20", at: 8001, payload: {} });
  const fz20late = fenceLedgerForCancel(fin20.state, { requestedAt: 8100, actor: "master", now: 8100 });
  const cancelReqAfter = appendLedgerEvent(fin20.state, { type: "goal.cancel.requested", actor: "master", idempotencyKey: "cr-after", at: 8101, payload: { requestedAt: 8101 } });
  const finAgain = appendLedgerEvent(fin20.state, { type: "goal.canceled", actor: "master", idempotencyKey: "fin-20b", at: 8102, payload: {} });
  const finNoReq = appendLedgerEvent(FORKED(), { type: "goal.canceled", actor: "master", idempotencyKey: "fin-noreq", at: 8103, payload: {} });
  const finNoReq2 = appendLedgerEvent(FORKED(), { type: "goal.cancel.finalized", actor: "master", idempotencyKey: "fin-noreq2", at: 8104, payload: {} });
  const polSameNoAuth = setParallelPolicy(s20, { policy: "all", actor: "worker:b1", now: 6012 });
  const legacy = cloneJson(s9);
  legacy.join = null;
  legacy.exit = { reached: false, at: null };
  const jBack = evaluateJoin(legacy, { now: 6020 });
  const legacyEvent = legacy.events.find((e) => e.type === "join.joined");
  check("r2 集中授权/自动键/fence 终态/NOT_FORKED/回填：(1) 未 fork evaluateJoin → NOT_FORKED 不写事件；(2) 直接 appendLedgerEvent：worker:b1 写 ledger.fork/ledger.policy.updated/goal.cancel.requested/goal.canceled → UNAUTHORIZED_MASTER_ACTION；master.note actor worker:b1 → UNAUTHORIZED_LEDGER_ACTOR；mcp:agent 写 b1 progress → UNAUTHORIZED_WORKER；以上不改 state（revision 仍 1）；(3) assignWorker：worker=hacker/空 → INVALID_WORKER；worker:b1 非 master 改派 → UNAUTHORIZED_ASSIGN；master 改派 worker:w5 → ok；user:cli 代写 b1 progress → ok（授权通道）；(4) 同毫秒两条无 key 相同 progress → 均 accepted（progressCount +2、eventId 不同、record.idempotencyKey 同为 auto:…、state.idempotency 不增）；(5) fence→goal.canceled(master) → fence.status=canceled；之后 fenceLedgerForCancel(新时间) → GOAL_ALREADY_CANCELED、直接 goal.cancel.requested → GOAL_ALREADY_CANCELED（不回退）、不同 key 再 goal.canceled → duplicate 不双写；无 requested 直接 goal.canceled/finalized → CANCEL_NOT_REQUESTED；(6) setParallelPolicy 同策略 actor=worker:b1 → UNAUTHORIZED_POLICY（非 unchanged）；(7) 旧快照（无 join/exit 字段）evaluateJoin → duplicate/applied=false、events 不增、revision 不变、返回 state.join.status=joined/satisfied=true/exit.reached=true/exit.at=3005（按已入账事件 payload 回填）；(8) 导出 MASTER_ONLY_EVENTS 含 5 类、isLedgerAuthorizedActor(master/owner/cli:user/gui:user/user:x)=true、worker:b1/assistant=false、WORKER_ID_RE 校验 worker:<id>",
    jPre.ok === false && jPre.code === "NOT_FORKED" && jPre.applied === false && jPre.state.events.length === 0 && jPre.revision === 0 &&
    bypassFork.ok === false && bypassFork.code === "UNAUTHORIZED_MASTER_ACTION" && bypassPol.ok === false && bypassPol.code === "UNAUTHORIZED_MASTER_ACTION" && bypassCancelReq.ok === false && bypassCancelReq.code === "UNAUTHORIZED_MASTER_ACTION" && bypassCanceled.ok === false && bypassCanceled.code === "UNAUTHORIZED_MASTER_ACTION" && bypassNote.ok === false && bypassNote.code === "UNAUTHORIZED_LEDGER_ACTOR" && bypassAgent.ok === false && bypassAgent.code === "UNAUTHORIZED_WORKER" && s20.revision === 1 && s20.events.length === 1 && s20.fence === null && s20.parallel.policy === "all" &&
    badWorker1.ok === false && badWorker1.code === "INVALID_WORKER" && badWorker2.ok === false && badWorker2.code === "INVALID_WORKER" && badAssign.ok === false && badAssign.code === "UNAUTHORIZED_ASSIGN" && goodAssign.ok === true && goodAssign.applied === true && goodAssign.state.branches.b1.worker === "worker:w5" && authProxy.ok === true && authProxy.applied === true && authProxy.state.branches.b1.progressCount === 1 &&
    idemBefore === 1 && nk1.ok === true && nk1.applied === true && nk1.duplicate === false && nk2.ok === true && nk2.applied === true && nk2.duplicate === false && nk1.state.branches.b1.progressCount === 1 && nk2.state.branches.b1.progressCount === 2 && nk1.event.eventId !== nk2.event.eventId && nk1.event.idempotencyKey === nk2.event.idempotencyKey && nk1.event.idempotencyKey.startsWith("auto:") && Object.keys(nk2.state.idempotency).length === idemBefore &&
    fz20.ok === true && fin20.ok === true && fin20.applied === true && fin20.state.fence.status === "canceled" && fin20.state.fence.canceledAt === 8001 && fin20.state.fence.requestedAt === 8000 && fz20late.ok === false && fz20late.code === "GOAL_ALREADY_CANCELED" && fz20late.state.fence.status === "canceled" && fz20late.state.fence.requestedAt === 8000 && cancelReqAfter.ok === false && cancelReqAfter.code === "GOAL_ALREADY_CANCELED" && finAgain.ok === true && finAgain.duplicate === true && finAgain.applied === false && finNoReq.ok === false && finNoReq.code === "CANCEL_NOT_REQUESTED" && finNoReq2.ok === false && finNoReq2.code === "CANCEL_NOT_REQUESTED" &&
    polSameNoAuth.ok === false && polSameNoAuth.code === "UNAUTHORIZED_POLICY" &&
    jBack.ok === true && jBack.duplicate === true && jBack.applied === false && jBack.status === "joined" && jBack.satisfied === true && jBack.revision === legacy.revision && jBack.state.events.length === legacy.events.length && jBack.state.join && jBack.state.join.status === "joined" && jBack.state.join.satisfied === true && jBack.state.exit.reached === true && jBack.state.exit.at === 3005 && jBack.exitAt === 3005 && legacy.join === null && legacy.exit.reached === false && legacyEvent && legacyEvent.payload.signature === jBack.state.join.evaluatedSig &&
    MASTER_ONLY_EVENTS.length === 10 && ["ledger.fork", "ledger.policy.updated", "goal.cancel.requested", "goal.cancel.finalized", "goal.canceled", "ledger.idempotency.cleared", "branch.lease.expired", "branch.takeover", "branch.reassigned", "branch.retried"].every((t) => MASTER_ONLY_EVENTS.includes(t)) && isLedgerAuthorizedActor("master", "master") === true && isLedgerAuthorizedActor("owner", "master") === true && isLedgerAuthorizedActor("cli:user", "master") === true && isLedgerAuthorizedActor("gui:user", "master") === true && isLedgerAuthorizedActor("user:alice", "master") === true && isLedgerAuthorizedActor("worker:b1", "master") === false && isLedgerAuthorizedActor("assistant", "master") === false && WORKER_ID_RE.test("worker:b1") === true && WORKER_ID_RE.test("hacker") === false,
    JSON.stringify({ pre: jPre.code, byp: [bypassFork.code, bypassPol.code, bypassCancelReq.code, bypassCanceled.code, bypassNote.code, bypassAgent.code], aw: [badWorker1.code, badAssign.code], proxy: authProxy.ok, nk: { p: nk2.state.branches.b1.progressCount, idem: Object.keys(nk2.state.idempotency).length, sameAuto: nk1.event.idempotencyKey === nk2.event.idempotencyKey }, fence: { fin: fin20.state.fence, late: fz20late.code, noreq: finNoReq.code }, pol: polSameNoAuth.code, back: { dup: jBack.duplicate, st: jBack.state.join.status, exit: jBack.state.exit } }));

  // 21) T407 前置（幂等键/清除/actor 必传）：保留键前缀非授权即拒（RESERVED_IDEMPOTENCY_KEY）；跨类型/跨分支冲突仍 IDEMPOTENCY_KEY_CONFLICT+审计；授权 clearIdempotencyKey 清除冲突键+审计；eventId 命中比对 type/branchId；actor 必传 ACTOR_REQUIRED
  const s21a = NEW();
  const noActor = submitBranchEvent(s21a, { branchId: "b1", type: "branch.progress", at: 9000, payload: { a: 1 } });
  const noActor2 = appendLedgerEvent(s21a, { type: "master.note", at: 9000 });
  const preFork = submitBranchEvent(s21a, { branchId: "b1", type: "branch.progress", actor: "worker:b1", idempotencyKey: "fork:" + s21a.goalId, at: 9001, payload: { pre: 1 } });
  const hijackFence = submitBranchEvent(FORKED(), { branchId: "b1", type: "branch.progress", actor: "worker:b1", idempotencyKey: "ledger-cancel:goal-t405:9100", at: 9100, payload: {} });
  const sigJoin21 = "join|policy=all|quorum=|b1:done:2000,b2:done:2000,b3:done:2000";
  const hijackJoin = submitBranchEvent(FORKED(), { branchId: "b1", type: "branch.progress", actor: "worker:b1", idempotencyKey: "join:" + sigJoin21, at: 9201, payload: {} });
  const forkOk21 = forkLedger(preFork.state, { actor: "master", now: 9002 });
  const fenceOk21 = fenceLedgerForCancel(FORKED(), { requestedAt: 9100, actor: "master", now: 9100 });
  let s21j = RESULT(FORKED(), "b1", "r1", "hij-b1").state;
  s21j = RESULT(s21j, "b2", "r2", "hij-b2").state;
  s21j = RESULT(s21j, "b3", "r3", "hij-b3").state;
  const joinOk21 = evaluateJoin(s21j, { now: 9202 });
  const b21 = FORKED();
  const masterNote21 = appendLedgerEvent(b21, { type: "master.note", actor: "master", idempotencyKey: "clash-k", at: 9300, payload: { text: "note" } });
  const clashType21 = appendLedgerEvent(masterNote21.state, { type: "branch.result", branchId: "b1", actor: "master", idempotencyKey: "clash-k", at: 9301, payload: { result: "x" } });
  const w21a = submitBranchEvent(b21, { branchId: "b1", type: "branch.progress", actor: "worker:b1", idempotencyKey: "shared-k2", at: 9302, payload: {} });
  const w21b = submitBranchEvent(w21a.state, { branchId: "b2", type: "branch.progress", actor: "worker:b2", idempotencyKey: "shared-k2", at: 9303, payload: {} });
  const clearNoAuth21 = clearIdempotencyKey(b21, { idempotencyKey: "clash-k", actor: "worker:b1", now: 9304 });
  const clearMissing21 = clearIdempotencyKey(b21, { idempotencyKey: "no-such-key", actor: "master", now: 9305 });
  const clearOk21 = clearIdempotencyKey(masterNote21.state, { idempotencyKey: "clash-k", actor: "master", reason: "clear conflict", now: 9306 });
  const afterClear21 = appendLedgerEvent(clearOk21.state, { type: "branch.result", branchId: "b1", actor: "master", idempotencyKey: "clash-k", at: 9307, payload: { result: "y" } });
  const evt1 = appendLedgerEvent(FORKED(), { type: "branch.progress", branchId: "b1", actor: "worker:b1", eventId: "evt-fixed-9", at: 9400, payload: {} });
  const evtConflict = appendLedgerEvent(evt1.state, { type: "branch.result", branchId: "b1", actor: "worker:b1", eventId: "evt-fixed-9", at: 9401, payload: { result: "z" } });
  const evtDup = appendLedgerEvent(evt1.state, { type: "branch.progress", branchId: "b1", actor: "worker:b1", eventId: "evt-fixed-9", at: 9402, payload: {} });
  check("T407 前置（幂等键/清除/actor 必传）：未传 actor → ACTOR_REQUIRED（submit/append 均拒）；非授权 worker:b1 用保留前缀 fork:/ledger-cancel:/join: → RESERVED_IDEMPOTENCY_KEY（不改 state；fork/fence/join 由 master 正常成功，不被抢占）；跨类型同 key（master.note→branch.result）→ IDEMPOTENCY_KEY_CONFLICT+审计；跨分支同 key（b1→b2）→ IDEMPOTENCY_KEY_CONFLICT；clearIdempotencyKey 非授权 → UNAUTHORIZED_MASTER_ACTION、不存在 → IDEMPOTENCY_KEY_NOT_FOUND、master 清除 → ok（ledger.idempotency.cleared 事件+payload.previous 审计）后同 key 正常 accepted；显式 eventId 跨类型 → IDEMPOTENCY_KEY_CONFLICT、同 type/branch 重放 → duplicate",
    noActor.ok === false && noActor.code === "ACTOR_REQUIRED" && noActor2.ok === false && noActor2.code === "ACTOR_REQUIRED" &&
    preFork.ok === false && preFork.code === "RESERVED_IDEMPOTENCY_KEY" && hijackFence.ok === false && hijackFence.code === "RESERVED_IDEMPOTENCY_KEY" && hijackJoin.ok === false && hijackJoin.code === "RESERVED_IDEMPOTENCY_KEY" &&
    forkOk21.ok === true && forkOk21.state.fork.done === true && fenceOk21.ok === true && fenceOk21.state.fence.status === "cancel_requested" && joinOk21.ok === true && joinOk21.status === "joined" &&
    masterNote21.ok === true && clashType21.ok === false && clashType21.code === "IDEMPOTENCY_KEY_CONFLICT" && clashType21.audit.event === "ledger.event.idempotency_conflict" && clashType21.audit.existingType === "master.note" && clashType21.audit.type === "branch.result" &&
    w21a.ok === true && w21b.ok === false && w21b.code === "IDEMPOTENCY_KEY_CONFLICT" && w21b.audit.existingBranchId === "b1" && w21b.audit.branchId === "b2" && w21b.state.branches.b2.progressCount === 0 &&
    clearNoAuth21.ok === false && clearNoAuth21.code === "UNAUTHORIZED_MASTER_ACTION" && clearMissing21.ok === false && clearMissing21.code === "IDEMPOTENCY_KEY_NOT_FOUND" && clearOk21.ok === true && clearOk21.applied === true && clearOk21.event.type === "ledger.idempotency.cleared" && clearOk21.event.payload.clearedKey === "clash-k" && clearOk21.event.payload.previous.type === "master.note" && Object.prototype.hasOwnProperty.call(clearOk21.state.idempotency, "clash-k") === false && afterClear21.ok === true && afterClear21.applied === true && afterClear21.state.branches.b1.status === "done" &&
    evt1.ok === true && evtConflict.ok === false && evtConflict.code === "IDEMPOTENCY_KEY_CONFLICT" && evtConflict.audit.existingType === "branch.progress" && evtDup.ok === true && evtDup.duplicate === true && evtDup.applied === false,
    JSON.stringify({ noActor: [noActor.code, noActor2.code], reserved: [preFork.code, hijackFence.code, hijackJoin.code], fork: forkOk21.ok, fence: fenceOk21.ok, join: joinOk21.status, clash: [clashType21.code, w21b.code], clear: [clearNoAuth21.code, clearMissing21.code, clearOk21.ok, afterClear21.ok], evt: [evtConflict.code, evtDup.duplicate] }));

} finally {
}
console.log(fail === 0 ? "\nT405 GOAL LEDGER OK" : "\nT405 GOAL LEDGER FAIL " + fail);
process.exitCode = fail ? 1 : 0;

function cloneJson(v) { return JSON.parse(JSON.stringify(v)); }
