// Author: Ansel · Chen
// T406：分支约束与流程图一致性校验——fork 出边只到 branches、join 入边只来自 branches、分支到 exit 必经 join、分支不串联、分支不跨域共用；
// 与 flows/parallel-goal/ 一致；--strict/--verify-out 正向通过；负向样例（绕过 join、共用分支、串联分支、fork 出边越界、branches 非法）被拒绝。
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateFlow, generateArtifacts } from "../skills/mermaid-flowchart-standard/scripts/check-flowchart.mjs";
import { createParallelLedger, JOIN_POLICIES, DEFAULT_BRANCHES } from "../engine/goal-ledger.mjs";
import { repoRootOf } from "../engine/project-paths.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 240) : "")); if (!ok) fail++; };
const here = fileURLToPath(new URL(".", import.meta.url));
const flowDir = join(repoRootOf(join(here, "..")), "docs", "spec-kit", "specs", "008-1.6.0-fixed-r2", "flows", "parallel-goal");
const flowPath = join(flowDir, "flow.json");
const checker = join(here, "..", "skills", "mermaid-flowchart-standard", "scripts", "check-flowchart.mjs");
const flow = JSON.parse(readFileSync(flowPath, "utf8"));
const cloneFlow = () => JSON.parse(JSON.stringify(flow));
const cloneNodeAs = (srcId, newId) => {
  const n = JSON.parse(JSON.stringify(flow.nodes.find((x) => x.id === srcId)));
  if (n.views && typeof n.views.agent === "string") n.views.agent = n.views.agent.split("#" + srcId).join("#" + newId);
  if (n.views && typeof n.views.user === "string") n.views.user = n.views.user.split(srcId).join(newId);
  n.id = newId;
  return n;
};
const norm = (s) => { let x = String(s == null ? "" : s); if (x.charCodeAt(0) === 0xFEFF) x = x.slice(1); return x.replace(/\r\n/g, "\n"); };
const parseOut = (s) => { try { return JSON.parse(String(s || "").trim()); } catch { return null; } };
const hasErr = (v, part) => (v.errors || []).some((x) => String(x).includes(part));
const runV = (f, strict = true) => validateFlow(f, { strict });

try {
  // 1) 真实 flow.json 的 parallel/拓扑/worker/lease/policy
  const par = flow.parallel[0];
  const br = par.branches;
  const bset = new Set(br);
  const exits = new Set(flow.exits);
  const forkNode = flow.nodes.find((n) => n.id === par.forkNode);
  const joinNode = flow.nodes.find((n) => n.id === par.joinNode);
  const branchNodes = br.map((id) => flow.nodes.find((n) => n.id === id));
  const outTo = (id) => flow.edges.filter((e) => e.from === id).map((e) => e.to);
  const inFrom = (id) => flow.edges.filter((e) => e.to === id).map((e) => e.from);
  const forkOut = flow.edges.filter((e) => e.from === par.forkNode);
  const joinIn = flow.edges.filter((e) => e.to === par.joinNode);
  check("真实 flow.json：flowId=ALM-PARALLEL-GOAL、parallel[0] id=PAR-GOAL/forkNode=FORK(fork)/joinNode=JOIN(join)/branches=[W1-ANALYZE,W2-IMPLEMENT,W3-VERIFY]（均 role=worker 且带 lease）/policy=all；fork 出边 3 条全部落 branches；join 入边 3 条全部来自 branches",
    flow.flowId === "ALM-PARALLEL-GOAL" && par.id === "PAR-GOAL" && par.forkNode === "FORK" && par.joinNode === "JOIN" && forkNode && forkNode.kind === "fork" && joinNode && joinNode.kind === "join" && JSON.stringify(br) === JSON.stringify(["W1-ANALYZE", "W2-IMPLEMENT", "W3-VERIFY"]) && par.policy === "all" && branchNodes.every((n) => n && n.role === "worker" && !!n.lease) && forkOut.length === 3 && forkOut.every((e) => bset.has(e.to)) && joinIn.length === 3 && joinIn.every((e) => bset.has(e.from)),
    JSON.stringify({ par: par.id, fork: forkOut.map((e) => e.to), join: joinIn.map((e) => e.from), policy: par.policy }));

  // 2) 正向 validateFlow(strict)
  const v0 = runV(flow);
  check("正向：validateFlow(flow,{strict:true}) → ok=true、errors=[]、warnings=[]（真实流程通过全部结构/并行约束）", v0.ok === true && v0.errors.length === 0 && (v0.warnings || []).length === 0, JSON.stringify({ ok: v0.ok, err: v0.errors.slice(0, 3), warn: (v0.warnings || []).slice(0, 3) }));

  // 3) 正向约束独立计算：fork 出边/join 入边/分支避 join 到 exit/分支串联（直接+间接）/跨域共用
  const reachExitAvoiding = (start, avoid) => { const seen = new Set(); const q = [start]; while (q.length) { const cur = q.pop(); if (cur === avoid) continue; if (exits.has(cur)) return true; if (seen.has(cur)) continue; seen.add(cur); for (const nx of outTo(cur)) q.push(nx); } return false; };
  const serialDirect = br.filter((b) => outTo(b).some((t) => bset.has(t)));
  const serialIndirect = [];
  for (const b of br) {
    // T407 前置（GLM T406 r2 P3-3）：判断顺序与实现同步（先跳过起点/已访问再判分支）；仅用于无回环真实 flow 数据断言，回环/多路径由第 16–18、20–21 项覆盖（独立期望见第 18 项真值表）。
    const seen = new Set();
    const q = outTo(b).filter((t) => t !== par.joinNode && !bset.has(t));
    let hit = null;
    while (q.length) {
      const cur = q.shift();
      if (cur === par.joinNode) continue;
      if (cur === b || seen.has(cur)) continue;
      seen.add(cur);
      if (bset.has(cur)) { hit = cur; break; }
      for (const nx of outTo(cur)) if (nx !== par.joinNode) q.push(nx);
    }
    if (hit) serialIndirect.push(b + "->" + hit);
  }
  const bypassExit = br.filter((b) => reachExitAvoiding(b, par.joinNode));
  const forkBad = forkOut.filter((e) => !bset.has(e.to));
  const joinBad = joinIn.filter((e) => !bset.has(e.from));
  check("正向约束（flow 数据断言；互证以第 18 项真值表为准）：fork 出边 3 条无越界（forkBad=0）；join 入边 3 条无外来源（joinBad=0）；分支避开 join 不可达任何 exit（bypassExit=0）；分支间无直接串联边、无经其它节点（避开 join）到另一分支的串联（serialDirect=0/serialIndirect=0）；单 parallel 无跨域共用（flow.parallel.length=1）",
    forkOut.length === 3 && forkBad.length === 0 && joinIn.length === 3 && joinBad.length === 0 && bypassExit.length === 0 && serialDirect.length === 0 && serialIndirect.length === 0 && flow.parallel.length === 1 && br.length === 3,
    JSON.stringify({ forkBad: forkBad.length, joinBad: joinBad.length, bypassExit, serialDirect, serialIndirect }));

  // 4) 负向-绕过 join（分支直连 exit）
  const fBypass = cloneFlow();
  fBypass.edges.push({ id: "T-BYPASS", from: "W1-ANALYZE", to: "END-ACCEPTED", label: "绕过 join 直达 exit", type: "normal" });
  const vBypass = runV(fBypass);
  check("负向·绕过 join（分支直连 exit）：W1-ANALYZE→END-ACCEPTED → validateFlow strict ok=false 且 errors 含“分支可不经 join 到达 exit: W1-ANALYZE”", vBypass.ok === false && hasErr(vBypass, "分支可不经 join 到达 exit: W1-ANALYZE"), JSON.stringify({ ok: vBypass.ok, hit: (vBypass.errors || []).filter((x) => x.includes("exit")) }));

  // 5) 负向-绕过 join（join 入边来自非分支）
  const fJoinBad = cloneFlow();
  fJoinBad.edges.push({ id: "T-JOINBAD", from: "ARB", to: "JOIN", label: "join 非分支入边", type: "join" });
  const vJoinBad = runV(fJoinBad);
  check("负向·绕过 join（join 入边非分支）：ARB→JOIN → ok=false 且 errors 含“join 入边起点不在 branches: ARB”", vJoinBad.ok === false && hasErr(vJoinBad, "join 入边起点不在 branches: ARB"), JSON.stringify({ ok: vJoinBad.ok, hit: (vJoinBad.errors || []).filter((x) => x.includes("join 入边")) }));

  // 6) 负向-fork 出边越界（到非分支）
  const fForkBad = cloneFlow();
  fForkBad.edges.push({ id: "T-FORKBAD", from: "FORK", to: "ARB", label: "fork 非分支出边", type: "parallel" });
  const vForkBad = runV(fForkBad);
  check("负向·fork 出边越界：FORK→ARB → ok=false 且 errors 含“fork 出边终点不在 branches: ARB”", vForkBad.ok === false && hasErr(vForkBad, "fork 出边终点不在 branches: ARB"), JSON.stringify({ ok: vForkBad.ok, hit: (vForkBad.errors || []).filter((x) => x.includes("fork 出边")) }));

  // 7) 负向-分支串联（直接边）
  const fSerial = cloneFlow();
  fSerial.edges.push({ id: "T-SERIAL", from: "W1-ANALYZE", to: "W2-IMPLEMENT", label: "分支串联", type: "normal" });
  const vSerial = runV(fSerial);
  check("负向·分支串联（直接边）：W1-ANALYZE→W2-IMPLEMENT → ok=false 且 errors 含“分支不得串联（分支到分支直接边）: W1-ANALYZE -> W2-IMPLEMENT（边 T-SERIAL）”", vSerial.ok === false && hasErr(vSerial, "分支不得串联（分支到分支直接边）: W1-ANALYZE -> W2-IMPLEMENT（边 T-SERIAL）"), JSON.stringify({ ok: vSerial.ok, hit: (vSerial.errors || []).filter((x) => x.includes("串联")) }));

  // 8) 负向-分支串联（间接路径，经其它节点避开 join）
  const fSerial2 = cloneFlow();
  const mid = cloneNodeAs("P1-PARSER", "T-MID");
  fSerial2.nodes.push(mid);
  fSerial2.edges.push({ id: "T-MID-1", from: "W1-ANALYZE", to: "T-MID", label: "分支到中间节点", type: "normal" });
  fSerial2.edges.push({ id: "T-MID-2", from: "T-MID", to: "W2-IMPLEMENT", label: "中间节点到另一分支", type: "normal" });
  const vSerial2 = runV(fSerial2);
  check("负向·分支串联（间接路径）：W1-ANALYZE→T-MID→W2-IMPLEMENT → ok=false 且 errors 含“分支不得串联（分支经其它节点到达另一分支，避开 join）: W1-ANALYZE -> W2-IMPLEMENT”", vSerial2.ok === false && hasErr(vSerial2, "分支不得串联（分支经其它节点到达另一分支，避开 join）: W1-ANALYZE -> W2-IMPLEMENT"), JSON.stringify({ ok: vSerial2.ok, hit: (vSerial2.errors || []).filter((x) => x.includes("串联")) }));

  // 9) 负向-分支跨域共用（两个 parallel 共用 W1/W3）
  const fShared = cloneFlow();
  const fork2 = cloneNodeAs("FORK", "FORK2");
  delete fork2.stateRef;
  delete fork2.lease;
  const join2 = cloneNodeAs("JOIN", "JOIN2");
  delete join2.stateRef;
  delete join2.lease;
  fShared.nodes.push(fork2, join2);
  fShared.edges.push({ id: "T-SH-1", from: "FORK2", to: "W1-ANALYZE", label: "二次 fork 到共用分支 W1", type: "parallel" });
  fShared.edges.push({ id: "T-SH-2", from: "FORK2", to: "W3-VERIFY", label: "二次 fork 到共用分支 W3", type: "parallel" });
  fShared.edges.push({ id: "T-SH-3", from: "W1-ANALYZE", to: "JOIN2", label: "共用分支 W1 汇入 JOIN2", type: "join" });
  fShared.edges.push({ id: "T-SH-4", from: "W3-VERIFY", to: "JOIN2", label: "共用分支 W3 汇入 JOIN2", type: "join" });
  const par2 = JSON.parse(JSON.stringify(flow.parallel[0]));
  par2.id = "PAR-2";
  par2.forkNode = "FORK2";
  par2.joinNode = "JOIN2";
  par2.branches = ["W1-ANALYZE", "W3-VERIFY"];
  fShared.parallel.push(par2);
  const vShared = runV(fShared);
  check("负向·分支跨域共用：新增 PAR-2（FORK2/JOIN2）复用 W1-ANALYZE/W3-VERIFY → ok=false 且 errors 含“branches 分支节点被多个并行定义共用: W1-ANALYZE”与“…共用: W3-VERIFY”", vShared.ok === false && hasErr(vShared, "branches 分支节点被多个并行定义共用: W1-ANALYZE") && hasErr(vShared, "branches 分支节点被多个并行定义共用: W3-VERIFY"), JSON.stringify({ ok: vShared.ok, hit: (vShared.errors || []).filter((x) => x.includes("共用")) }));

  // 10) 负向-branches 少于 2 / 重复
  const fOne = cloneFlow();
  fOne.parallel[0].branches = ["W1-ANALYZE"];
  const vOne = runV(fOne);
  const fDup = cloneFlow();
  fDup.parallel[0].branches = ["W1-ANALYZE", "W1-ANALYZE", "W2-IMPLEMENT"];
  const vDup = runV(fDup);
  check("负向·branches 非法：仅 1 个分支 → ok=false 且含“branches 至少两个节点”；重复分支 → ok=false 且含“branches 不能重复”", vOne.ok === false && hasErr(vOne, "branches 至少两个节点") && vDup.ok === false && hasErr(vDup, "branches 不能重复"), JSON.stringify({ one: (vOne.errors || []).filter((x) => x.includes("branches")), dup: (vDup.errors || []).filter((x) => x.includes("branches")) }));

  // 11) 与 T405 账本一致
  const led = createParallelLedger({ goalId: "goal-t406", now: 1 });
  const ledBranches = led.ok ? Object.keys(led.state.branches) : [];
  check("与 T405 账本一致：flow.parallel[0]（3 分支、默认 policy=all）与 createParallelLedger 默认（3 分支、policy=all、topology.forkOut/joinIn 长度=3、JOIN_POLICIES=all/any/quorum）一致；分支数/顺序一一对应（b1/b2/b3 ↔ W1/W2/W3）",
    led.ok === true && br.length === 3 && ledBranches.length === 3 && par.policy === "all" && led.state.parallel.policy === par.policy && led.state.topology.forkOut.length === 3 && led.state.topology.joinIn.length === 3 && JSON.stringify([...JOIN_POLICIES]) === JSON.stringify(["all", "any", "quorum"]) && br.every((b, i) => led.state.topology.branches[i] === DEFAULT_BRANCHES[i] && ledBranches[i] === DEFAULT_BRANCHES[i]),
    JSON.stringify({ flowBranches: br, ledBranches, policy: par.policy, ledPolicy: led.ok ? led.state.parallel.policy : null }));

  // 12) CLI 正向 --verify-out --strict
  const rv = spawnSync(process.execPath, [checker, "--source", flowPath, "--verify-out", flowDir, "--strict"], { encoding: "utf8", timeout: 120000 });
  const jv = parseOut(rv.stdout);
  check("CLI 正向 --strict --verify-out：退出码 0；ok=true、errors=[]、warnings=[]；verifyOut.ok=true、mismatches=[]；counts nodes=23/edges=30/parallel=1/stateMachines=1；sourceSha256 与 flow.check.json 一致",
    rv.status === 0 && jv && jv.ok === true && jv.errors.length === 0 && (jv.warnings || []).length === 0 && jv.verifyOut && jv.verifyOut.ok === true && jv.verifyOut.mismatches.length === 0 && jv.counts && jv.counts.nodes === 23 && jv.counts.edges === 30 && jv.counts.parallel === 1 && jv.counts.stateMachines === 1 && jv.sourceSha256 === JSON.parse(readFileSync(join(flowDir, "flow.check.json"), "utf8")).sourceSha256,
    JSON.stringify({ exit: rv.status, ok: jv && jv.ok, verifyOut: jv && jv.verifyOut, counts: jv && jv.counts }));

  // 13) CLI 正向 --strict（无 verify-out）
  const rs = spawnSync(process.execPath, [checker, "--source", flowPath, "--strict"], { encoding: "utf8", timeout: 120000 });
  const js = parseOut(rs.stdout);
  check("CLI 正向 --strict：退出码 0；ok=true、errors=[]、warnings=[]（流程自身校验通过）", rs.status === 0 && js && js.ok === true && js.errors.length === 0 && (js.warnings || []).length === 0, JSON.stringify({ exit: rs.status, ok: js && js.ok }));

  // 14) 生成物同源一致（generateArtifacts）
  const art = generateArtifacts(flow);
  const chk = JSON.parse(readFileSync(join(flowDir, "flow.check.json"), "utf8"));
  const genOk = norm(art.mermaid) === norm(readFileSync(join(flowDir, "flow.mmd"), "utf8")) && norm(art.nodeTable) === norm(readFileSync(join(flowDir, "flow.nodes.md"), "utf8")) && norm(art.execJson) === norm(readFileSync(join(flowDir, "flow.exec.json"), "utf8")) && art.sourceSha256 === chk.sourceSha256;
  check("生成物一致：generateArtifacts(flow) 的 sourceSha256 与 flow.check.json 一致；flow.mmd/flow.nodes.md/flow.exec.json 与磁盘同源一致（未手改/未过期）", genOk === true, JSON.stringify({ sha: art.sourceSha256.slice(0, 16) + "…", same: genOk }));

  // 15) CLI 负向（串联/绕过 join 被拒绝）
  const tmp = mkdtempSync(join(tmpdir(), "t406-flow-"));
  let cliNeg = null;
  try {
    const fTmp1 = cloneFlow();
    fTmp1.edges.push({ id: "T-CLI-SERIAL", from: "W1-ANALYZE", to: "W2-IMPLEMENT", label: "CLI 负向串联", type: "normal" });
    writeFileSync(join(tmp, "t406-serial.json"), JSON.stringify(fTmp1), "utf8");
    writeFileSync(join(tmp, "t406-bypass.json"), JSON.stringify(fBypass), "utf8");
    const r1 = spawnSync(process.execPath, [checker, "--source", join(tmp, "t406-serial.json"), "--strict"], { encoding: "utf8", timeout: 120000 });
    const j1 = parseOut(r1.stdout);
    const r2 = spawnSync(process.execPath, [checker, "--source", join(tmp, "t406-bypass.json"), "--strict"], { encoding: "utf8", timeout: 120000 });
    const j2 = parseOut(r2.stdout);
    cliNeg = { e1: r1.status, ok1: j1 && j1.ok, hit1: j1 && hasErr(j1, "分支不得串联（分支到分支直接边）: W1-ANALYZE -> W2-IMPLEMENT"), e2: r2.status, ok2: j2 && j2.ok, hit2: j2 && hasErr(j2, "分支可不经 join 到达 exit: W1-ANALYZE") };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  check("CLI 负向被拒绝：串联样例（W1→W2）与绕过 join 样例（W1→END-ACCEPTED）经 --strict 退出码 1、ok=false，errors 分别含“分支不得串联（分支到分支直接边）: W1-ANALYZE -> W2-IMPLEMENT”与“分支可不经 join 到达 exit: W1-ANALYZE”", cliNeg && cliNeg.e1 === 1 && cliNeg.ok1 === false && cliNeg.hit1 === true && cliNeg.e2 === 1 && cliNeg.ok2 === false && cliNeg.hit2 === true, JSON.stringify(cliNeg));

  // 16) 负向·分支回环+串联（r2 P2-1）：W1→T-RET→W1 且 T-RET→W2 → 不得因回环回到起点漏检，报 W1 -> W2
  const fRet = cloneFlow();
  const retNode = cloneNodeAs("P1-PARSER", "T-RET");
  fRet.nodes.push(retNode);
  fRet.edges.push({ id: "T-RET-1", from: "W1-ANALYZE", to: "T-RET", label: "分支到重试节点", type: "normal" });
  fRet.edges.push({ id: "T-RET-2", from: "T-RET", to: "W1-ANALYZE", label: "重试节点回环到起点分支", type: "normal" });
  fRet.edges.push({ id: "T-RET-3", from: "T-RET", to: "W2-IMPLEMENT", label: "重试节点串联到另一分支", type: "normal" });
  const vRet = runV(fRet);
  const serialErrsRet = (vRet.errors || []).filter((x) => x.includes("分支不得串联"));
  check("负向·分支回环+串联（r2 P2-1）：W1-ANALYZE→T-RET→W1-ANALYZE（回环）且 T-RET→W2-IMPLEMENT → ok=false、串联错误恰 1 条且为间接串联“分支不得串联（分支经其它节点到达另一分支，避开 join）: W1-ANALYZE -> W2-IMPLEMENT”（不被回到起点的路径吞掉）",
    vRet.ok === false && serialErrsRet.length === 1 && hasErr(vRet, "分支不得串联（分支经其它节点到达另一分支，避开 join）: W1-ANALYZE -> W2-IMPLEMENT"),
    JSON.stringify({ ok: vRet.ok, serialErrs: serialErrsRet }));

  // 17) 正向·仅回环无出边：W1→T-LOOP→W1（无其它分支出口）不应误报串联
  const fLoop = cloneFlow();
  const loopNode = cloneNodeAs("P1-PARSER", "T-LOOP");
  fLoop.nodes.push(loopNode);
  fLoop.edges.push({ id: "T-LOOP-1", from: "W1-ANALYZE", to: "T-LOOP", label: "分支到回环节点", type: "normal" });
  fLoop.edges.push({ id: "T-LOOP-2", from: "T-LOOP", to: "W1-ANALYZE", label: "回环节点回到起点分支", type: "normal" });
  const vLoop = runV(fLoop);
  check("正向·仅回环无出边（r2 P2-1 防误报）：W1-ANALYZE→T-LOOP→W1-ANALYZE → validateFlow strict ok=true、errors=[]、warnings=[]（无串联/无绕过/可达性均通过）", vLoop.ok === true && vLoop.errors.length === 0 && (vLoop.warnings || []).length === 0, JSON.stringify({ ok: vLoop.ok, errors: vLoop.errors, warnings: vLoop.warnings }));

  // 18) 手写真值表（独立期望，不与实现同构）：6 种小型改造场景的“分支不得串联”错误条数与关键文本
  const withMidNode = (f, id) => { f.nodes.push(cloneNodeAs("P1-PARSER", id)); };
  const truthTable = [];
  {
    const f = cloneFlow(); const v = runV(f);
    truthTable.push({ name: "原始 flow 无串联", ok: v.ok === true && (v.errors || []).filter((x) => x.includes("分支不得串联")).length === 0 });
  }
  {
    const f = cloneFlow(); f.edges.push({ id: "TT-1", from: "W1-ANALYZE", to: "W2-IMPLEMENT", label: "直接串联", type: "normal" }); const v = runV(f);
    const se = (v.errors || []).filter((x) => x.includes("分支不得串联"));
    truthTable.push({ name: "直接串联 W1→W2（1 条直接边错误）", ok: se.length === 1 && se[0].includes("分支到分支直接边）: W1-ANALYZE -> W2-IMPLEMENT（边 TT-1）") });
  }
  {
    const f = cloneFlow(); withMidNode(f, "TT-MID"); f.edges.push({ id: "TT-2", from: "W1-ANALYZE", to: "TT-MID", label: "到中间节点", type: "normal" }); f.edges.push({ id: "TT-3", from: "TT-MID", to: "W2-IMPLEMENT", label: "到另一分支", type: "normal" }); const v = runV(f);
    const se = (v.errors || []).filter((x) => x.includes("分支不得串联"));
    truthTable.push({ name: "间接串联 W1→X→W2（1 条间接错误）", ok: se.length === 1 && se[0].includes("避开 join）: W1-ANALYZE -> W2-IMPLEMENT") });
  }
  {
    const f = cloneFlow(); withMidNode(f, "TT-LOOP"); f.edges.push({ id: "TT-4", from: "W1-ANALYZE", to: "TT-LOOP", label: "到回环", type: "normal" }); f.edges.push({ id: "TT-5", from: "TT-LOOP", to: "W1-ANALYZE", label: "回环回起点", type: "normal" }); const v = runV(f);
    truthTable.push({ name: "仅回环 W1→X→W1（0 条串联错误，ok=true）", ok: v.ok === true && (v.errors || []).filter((x) => x.includes("分支不得串联")).length === 0 });
  }
  {
    const f = cloneFlow(); withMidNode(f, "TT-RET"); f.edges.push({ id: "TT-6", from: "W1-ANALYZE", to: "TT-RET", label: "到重试", type: "normal" }); f.edges.push({ id: "TT-7", from: "TT-RET", to: "W1-ANALYZE", label: "回环回起点", type: "normal" }); f.edges.push({ id: "TT-8", from: "TT-RET", to: "W2-IMPLEMENT", label: "再串联到另一分支", type: "normal" }); const v = runV(f);
    const se = (v.errors || []).filter((x) => x.includes("分支不得串联"));
    truthTable.push({ name: "回环+串联 W1→X→W1 且 X→W2（1 条间接错误 W1->W2）", ok: se.length === 1 && se[0].includes("W1-ANALYZE -> W2-IMPLEMENT") });
  }
  {
    const f = cloneFlow(); withMidNode(f, "TT-BOTH"); f.edges.push({ id: "TT-9", from: "W1-ANALYZE", to: "W2-IMPLEMENT", label: "直接串联", type: "normal" }); f.edges.push({ id: "TT-10", from: "W1-ANALYZE", to: "TT-BOTH", label: "到中间节点", type: "normal" }); f.edges.push({ id: "TT-11", from: "TT-BOTH", to: "W2-IMPLEMENT", label: "到另一分支", type: "normal" }); const v = runV(f);
    const se = (v.errors || []).filter((x) => x.includes("分支不得串联"));
    truthTable.push({ name: "直接+间接同目标 W1→W2 且 W1→X→W2（去重后 1 条直接边错误）", ok: se.length === 1 && se[0].includes("分支到分支直接边）: W1-ANALYZE -> W2-IMPLEMENT（边 TT-9）") });
  }
  check("手写真值表（6 场景）：原始无串联=0 错；直接串联=1 直接错；间接串联=1 间接错；仅回环=0 错且 ok；回环+串联=1 间接错 W1->W2；直接+间接同目标去重后=1 直接错", truthTable.every((x) => x.ok === true), JSON.stringify(truthTable));

  // 19) --verify-out 只读确认：跑 CLI 前后真实 flowDir 5 个文件内容逐字不变
  const flowFiles = ["flow.json", "flow.mmd", "flow.nodes.md", "flow.exec.json", "flow.check.json"];
  const before19 = flowFiles.map((f) => readFileSync(join(flowDir, f), "utf8"));
  const r19 = spawnSync(process.execPath, [checker, "--source", flowPath, "--verify-out", flowDir, "--strict"], { encoding: "utf8", timeout: 120000 });
  const after19 = flowFiles.map((f) => readFileSync(join(flowDir, f), "utf8"));
  const same19 = before19.every((t, i) => t === after19[i]);
  const j19 = parseOut(r19.stdout);
  check("--verify-out 只读确认：对真实 flowDir 运行 check-flowchart --verify-out --strict 前后 flow.json/flow.mmd/flow.nodes.md/flow.exec.json/flow.check.json 内容逐字不变（CLI 退出 0、ok=true、verifyOut.ok=true）——测试不写真实流程目录", same19 === true && r19.status === 0 && j19 && j19.ok === true && j19.verifyOut && j19.verifyOut.ok === true, JSON.stringify({ same: same19, exit: r19.status, ok: j19 && j19.ok }));

  // 20) 负向·分支跨域间接串联（T407 前置，GLM T406 r2 P3-1）：PAR-X（FORK2/JOIN2，独立分支 W4-X）与 PAR-GOAL 并存，W1-ANALYZE→T-X→W4-X → 跨域串联被拒
  const fCross = cloneFlow();
  const w4x = cloneNodeAs("W1-ANALYZE", "W4-X");
  const forkX = cloneNodeAs("FORK", "FORK2"); delete forkX.stateRef; delete forkX.lease;
  const joinX = cloneNodeAs("JOIN", "JOIN2"); delete joinX.stateRef; delete joinX.lease;
  const midX = cloneNodeAs("P1-PARSER", "T-X");
  fCross.nodes.push(w4x, forkX, joinX, midX);
  fCross.edges.push({ id: "T-X-1", from: "FORK2", to: "W4-X", label: "PAR-X fork 到 W4", type: "parallel" });
  fCross.edges.push({ id: "T-X-2", from: "W4-X", to: "JOIN2", label: "W4 汇入 JOIN2", type: "join" });
  fCross.edges.push({ id: "T-X-3", from: "W1-ANALYZE", to: "T-X", label: "PAR-GOAL 分支到中间节点", type: "normal" });
  fCross.edges.push({ id: "T-X-4", from: "T-X", to: "W4-X", label: "跨域串联到 PAR-X 分支", type: "normal" });
  const parX = JSON.parse(JSON.stringify(flow.parallel[0]));
  parX.id = "PAR-X"; parX.forkNode = "FORK2"; parX.joinNode = "JOIN2"; parX.branches = ["W4-X"];
  fCross.parallel.push(parX);
  const vCross = runV(fCross);
  check("负向·分支跨域间接串联（T407 前置）：新增 PAR-X（FORK2/JOIN2，分支 W4-X）后 W1-ANALYZE→T-X→W4-X → ok=false 且 errors 含“parallel[0] 分支不得跨域串联（分支经其它节点到达其它 parallel 的分支，避开 join）: W1-ANALYZE -> W4-X（parallel[1]）”",
    vCross.ok === false && hasErr(vCross, "parallel[0] 分支不得跨域串联（分支经其它节点到达其它 parallel 的分支，避开 join）: W1-ANALYZE -> W4-X（parallel[1]）"),
    JSON.stringify({ ok: vCross.ok, cross: (vCross.errors || []).filter((x) => x.includes("跨域")) }));

  // 21) 多路径多分支全部上报（T407 前置，GLM T406 r2 P3-2）：W1→T-X2→W2 且 W1→T-Y2→W3 → 两条间接串联错误都报（不只第一条）
  const fMulti = cloneFlow();
  const midX2 = cloneNodeAs("P1-PARSER", "T-X2");
  const midY2 = cloneNodeAs("P1-PARSER", "T-Y2");
  fMulti.nodes.push(midX2, midY2);
  fMulti.edges.push({ id: "T-M-1", from: "W1-ANALYZE", to: "T-X2", label: "分支到路径1中间节点", type: "normal" });
  fMulti.edges.push({ id: "T-M-2", from: "T-X2", to: "W2-IMPLEMENT", label: "路径1到 W2", type: "normal" });
  fMulti.edges.push({ id: "T-M-3", from: "W1-ANALYZE", to: "T-Y2", label: "分支到路径2中间节点", type: "normal" });
  fMulti.edges.push({ id: "T-M-4", from: "T-Y2", to: "W3-VERIFY", label: "路径2到 W3", type: "normal" });
  const vMulti = runV(fMulti);
  const seMulti = (vMulti.errors || []).filter((x) => x.includes("分支不得串联"));
  check("多路径多分支全部上报（T407 前置）：W1-ANALYZE 经 T-X2→W2-IMPLEMENT 且经 T-Y2→W3-VERIFY → 串联错误恰 2 条（W1->W2 与 W1->W3 均报，不只第一条）",
    vMulti.ok === false && seMulti.length === 2 && seMulti.some((x) => x.includes(": W1-ANALYZE -> W2-IMPLEMENT")) && seMulti.some((x) => x.includes(": W1-ANALYZE -> W3-VERIFY")),
    JSON.stringify({ ok: vMulti.ok, serialErrors: seMulti }));
} finally {
}
console.log(fail === 0 ? "\nT406 FLOW CONSTRAINTS OK" : "\nT406 FLOW CONSTRAINTS FAIL " + fail);
process.exitCode = fail ? 1 : 0;
