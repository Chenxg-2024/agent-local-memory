// 1.5.3 安全批：P0/P1 不能经 add 直写；三问缺一拒绝。
// 1.5.13：P0/P1 确认/改级参数、退出码、冲突拦截与审计字段。
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDispatcher } from "../engine/mcp-core.mjs";
import { checkMemoryWrite } from "../engine/memory-gate.mjs";
import { openMemory } from "../engine/memory-engine.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const dir = mkdtempSync(join(tmpdir(), "am-p0-guard-"));
let guiChild = null;
try {
  const gate = checkMemoryWrite({ text: "稳定事实", q1: true, q2: false, q3: true });
  check("三问缺 Q2 拒绝", gate.ok === false && gate.code === "MEMORY_GATE_Q", gate.code);
  const gateOk = checkMemoryWrite({ text: "本机默认端口是 8784", q1: true, q2: true, q3: true });
  check("三问全绿通过", gateOk.ok === true, gateOk.code);

  const d = createDispatcher({ projectDir: join(dir, "proj"), dataDir: join(dir, "data") });
  const r1 = await d.callTool("memory_add", { text: "稳定事实", q1: true, q2: true, q3: true, priority: 1 });
  check("MCP priority 1 拒绝", r1.isError === true && JSON.parse(r1.content[0].text).code === "MCP_PRIORITY", r1.content[0].text);
  d.syncAll();

  const cli = join(pkg, "engine", "cli.mjs");
  const runCli = (args, dataDir, projectDir) =>
    spawnSync(process.execPath, [cli, ...args, "--data-dir", dataDir, "--project", projectDir], { encoding: "utf8" });
  const cliAdd0 = runCli(["add", "--text", "稳定事实", "--priority", "0"], join(dir, "cli-data"), join(dir, "cli-proj"));
  check("CLI priority 0 拒绝", cliAdd0.status === 1 && /只允许 P2–P4/.test(cliAdd0.stdout + cliAdd0.stderr), (cliAdd0.stdout + cliAdd0.stderr).trim().slice(0, 120));

  // ── 1) CLI priority：改级 0/1 确认参数、退出码、审计字段 ──
  const pDir = join(dir, "prio-data");
  const pProj = join(dir, "prio-proj");
  mkdirSync(pProj, { recursive: true });
  const pMem = openMemory({ projectDir: pProj, dataDir: pDir, detectRoot: false });
  const p1 = await pMem.add({ text: "审批流程规范：发布前必须双人复核并记录签名。", kind: "fact", priority: 1, scope: "project", deferEmbed: true });
  const p1Other = await pMem.add({ text: "候选确认参数校验：发布前需核对值班清单与回滚阈值。", kind: "fact", priority: 1, scope: "project", deferEmbed: true });
  pMem.flush();
  const noConfirm = runCli(["priority", p1.id, "0"], pDir, pProj);
  check("CLI priority 改级到 0 缺 --confirm：退出码 2 不写库", noConfirm.status === 2 && /--confirm/.test(String(noConfirm.stdout + noConfirm.stderr)), `status=${noConfirm.status} out=${String(noConfirm.stdout + noConfirm.stderr).trim().slice(0, 140)}`);
  const pMemCheck1 = openMemory({ projectDir: pProj, dataDir: pDir, detectRoot: false });
  pMemCheck1.store.refresh(true);
  check("缺 --confirm 时目标仍为 P1", Number(pMemCheck1.store.map.get(p1.id)?.priority) === 1, String(pMemCheck1.store.map.get(p1.id)?.priority));
  const okPriority = runCli(["priority", p1.id, "0", "--confirm"], pDir, pProj);
  check("CLI priority 改级到 0 带 --confirm 成功（退出码 0）", okPriority.status === 0 && /已设为 P0/.test(String(okPriority.stdout)), `status=${okPriority.status} out=${String(okPriority.stdout).trim().slice(0, 140)}`);
  const pMemCheck2 = openMemory({ projectDir: pProj, dataDir: pDir, detectRoot: false });
  pMemCheck2.store.refresh(true);
  const p1After = pMemCheck2.store.map.get(p1.id);
  check(
    "改级成功写入 confirmedBy=user:cli / confirmedAt（ISO）",
    Number(p1After?.priority) === 0 && p1After?.confirmedBy === "user:cli" && typeof p1After?.confirmedAt === "string" && !Number.isNaN(Date.parse(p1After.confirmedAt)),
    JSON.stringify({ p: p1After?.priority, by: p1After?.confirmedBy, at: p1After?.confirmedAt }),
  );
  const auditP = readFileSync(join(pDir, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check("CLI 改级成功写审计含 confirmedBy=user:cli", auditP.some((x) => x.type === "memory.priority" && x.agent === "cli" && String(x.detail || "").includes("confirmedBy=user:cli") && x.ok === true), JSON.stringify(auditP.filter((x) => x.type === "memory.priority").slice(-2)));

  // ── 2) CLI p0-candidates --confirm 必填值、成功写 confirmedBy / 审计 ──
  const bareConfirm = runCli(["p0-candidates", "--confirm", "--json"], pDir, pProj);
  check("CLI p0-candidates 裸 --confirm（缺 <id|all>）：退出码 2", bareConfirm.status === 2 && /<id\|all>/.test(String(bareConfirm.stdout + bareConfirm.stderr)), `status=${bareConfirm.status} out=${String(bareConfirm.stdout + bareConfirm.stderr).trim().slice(0, 160)}`);
  const pMemCheck3 = openMemory({ projectDir: pProj, dataDir: pDir, detectRoot: false });
  pMemCheck3.store.refresh(true);
  check("裸 --confirm 不写库：候选仍为 P1", Number(pMemCheck3.store.map.get(p1Other.id)?.priority) === 1, String(pMemCheck3.store.map.get(p1Other.id)?.priority));
  const okConfirm = runCli(["p0-candidates", "--confirm", p1Other.id, "--json"], pDir, pProj);
  let okConfirmJson = {};
  try { okConfirmJson = JSON.parse(okConfirm.stdout); } catch {}
  const pMemCheck4 = openMemory({ projectDir: pProj, dataDir: pDir, detectRoot: false });
  pMemCheck4.store.refresh(true);
  const promotedCli = Array.from(pMemCheck4.store.map.values()).find((r) => r && r.priority === 0 && String(r.text || "").includes("候选确认参数校验"));
  check("CLI p0-candidates --confirm <id> 成功晋升 P0", okConfirm.status === 0 && okConfirmJson.ok === true && !!promotedCli, JSON.stringify(okConfirmJson).slice(0, 140));
  check("CLI 候选确认写入 confirmedBy=user:cli / confirmedAt 与审计 p0.confirm", promotedCli?.confirmedBy === "user:cli" && typeof promotedCli?.confirmedAt === "string" && !Number.isNaN(Date.parse(promotedCli.confirmedAt)) && readFileSync(join(pDir, "logs", "audit.log"), "utf8").includes('"type":"p0.confirm"'), JSON.stringify({ by: promotedCli?.confirmedBy, at: promotedCli?.confirmedAt }));
  check("CLI 候选确认后原 P1 降 P3", Number(pMemCheck4.store.map.get(p1Other.id)?.priority) === 3, String(pMemCheck4.store.map.get(p1Other.id)?.priority));

  // ── 3) CLI priority 改级 0/1 遇到未裁决 L0/L1 冲突：退出码 3、不写库、入待裁决队列 ──
  const cDir = join(dir, "conflict-data");
  const cProj = join(dir, "conflict-proj");
  mkdirSync(cProj, { recursive: true });
  const cMem = openMemory({ projectDir: cProj, dataDir: cDir, detectRoot: false });
  const l0 = await cMem.add({ text: "决策：必须使用中文回复。", kind: "fact", priority: 0, scope: "global", source: "user-original", tags: ["iron", "p0", "pinned"], deferEmbed: true });
  const p1Conflict = await cMem.add({ text: "决策：禁止使用中文回复。", kind: "fact", priority: 1, scope: "project", deferEmbed: true });
  cMem.flush();
  const blocked = runCli(["priority", p1Conflict.id, "0", "--confirm"], cDir, cProj);
  check("CLI priority 未裁决 L0/L1 冲突：退出码 3 + P0_CONFLICT_PENDING", blocked.status === 3 && /P0_CONFLICT_PENDING/.test(String(blocked.stdout + blocked.stderr)), `status=${blocked.status} out=${String(blocked.stdout).trim().slice(0, 180)}`);
  const cMemCheck = openMemory({ projectDir: cProj, dataDir: cDir, detectRoot: false });
  cMemCheck.store.refresh(true);
  const l0After = cMemCheck.store.map.get(l0.id);
  const p1ConflictAfter = cMemCheck.store.map.get(p1Conflict.id);
  const confRows = (await cMemCheck.store.get("meta:rule:conflicts")) || [];
  const pendingRow = confRows.find((r) => r && r.resolved !== true && [r.a, r.b, r.winner, r.incoming].concat(Array.isArray(r.protected) ? r.protected : []).map(String).includes(p1Conflict.id) && [r.a, r.b, r.winner, r.incoming].concat(Array.isArray(r.protected) ? r.protected : []).map(String).includes(l0.id));
  check("CLI 冲突拦截不写目标/不降级 L0 且入待裁决队列", Number(p1ConflictAfter?.priority) === 1 && Number(l0After?.priority) === 0 && !!pendingRow, JSON.stringify({ p1: p1ConflictAfter?.priority, l0: l0After?.priority, row: pendingRow }));

  // 冲突裁决后：原 pending 行标记 resolved:true，并保留人工裁决记录（keep-a：B 降 P3，A 保持 P0）
  const resolvedCli = runCli(["p0-candidates", "--resolve", l0.id + "," + p1Conflict.id, "--keep", "keep-a"], cDir, cProj);
  const cMemCheck2 = openMemory({ projectDir: cProj, dataDir: cDir, detectRoot: false });
  cMemCheck2.store.refresh(true);
  const confAfterResolve = (await cMemCheck2.store.get("meta:rule:conflicts")) || [];
  const pendingRowAfter = confAfterResolve.find((r) => r && [r.a, r.b, r.winner, r.incoming].concat(Array.isArray(r.protected) ? r.protected : []).map(String).includes(p1Conflict.id) && [r.a, r.b, r.winner, r.incoming].concat(Array.isArray(r.protected) ? r.protected : []).map(String).includes(l0.id));
  check(
    "冲突裁决清理 pending：原待裁决行 resolved:true 且保留裁决结果（keep-a）",
    resolvedCli.status === 0 && !!pendingRowAfter && pendingRowAfter.resolved === true && Number(cMemCheck2.store.map.get(p1Conflict.id)?.priority) === 3 && Number(cMemCheck2.store.map.get(l0.id)?.priority) === 0,
    JSON.stringify({ status: resolvedCli.status, row: pendingRowAfter && { resolved: pendingRowAfter.resolved, mode: pendingRowAfter.resolveMode }, p: cMemCheck2.store.map.get(p1Conflict.id)?.priority }),
  );

  // ── 4) GUI：candidate confirm + priority 改级的 confirm:true / 冲突拦截 / 审计 ──
  const gDir = join(dir, "gui-data");
  const gProj = join(dir, "gui-proj");
  mkdirSync(gProj, { recursive: true });
  const gSeed = openMemory({ projectDir: gProj, dataDir: gDir, detectRoot: false });
  const gL0 = await gSeed.add({ text: "决策：必须使用中文回复。", kind: "fact", priority: 0, scope: "global", source: "user-original", tags: ["iron", "p0", "pinned"], deferEmbed: true });
  const gP1 = await gSeed.add({ text: "项目发布检查：上线前必须完成灰度验证并记录结果。", kind: "fact", priority: 1, scope: "project", deferEmbed: true });
  const gP1Conflict = await gSeed.add({ text: "决策：禁止使用中文回复。", kind: "fact", priority: 1, scope: "project", deferEmbed: true });
  const gCand = await gSeed.add({ text: "候选确认 GUI 参数用例：上线前需核对回滚阈值。", kind: "fact", priority: 1, scope: "project", deferEmbed: true });
  gSeed.flush();
  const port = 20200 + Math.floor(Math.random() * 400);
  const server = join(pkg, "engine", "gui-server.mjs");
  guiChild = spawn(process.execPath, [server, "--port", String(port), "--data-dir", gDir, "--project", gProj, "--no-auth"], { stdio: "ignore" });
  const base = "http://127.0.0.1:" + port;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + "/api/health"); if (r.ok) { ready = true; break; } } catch {}
    await wait(100);
  }
  check("GUI 服务启动（确认/冲突用例）", ready, base);
  const gCall = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json };
  };
  if (ready) {
    const guiCandNoConfirm = await gCall("POST", "/api/p0/candidates/confirm", { ids: [gCand.id] });
    check("GUI 候选确认缺 confirm:true 返回 400 code=confirm", guiCandNoConfirm.status === 400 && guiCandNoConfirm.body?.code === "confirm", JSON.stringify(guiCandNoConfirm.body).slice(0, 140));
    const guiCandOk = await gCall("POST", "/api/p0/candidates/confirm", { ids: [gCand.id], confirm: true });
    const gAfterCand = openMemory({ projectDir: gProj, dataDir: gDir, detectRoot: false });
    gAfterCand.store.refresh(true);
    const guiPromoted = Array.from(gAfterCand.store.map.values()).find((r) => r && r.priority === 0 && String(r.text || "").includes("候选确认 GUI 参数用例"));
    check("GUI 候选确认 confirm:true 成功且写 confirmedBy=user:gui / confirmedAt", guiCandOk.status === 200 && guiCandOk.body?.ok === true && !!guiPromoted && guiPromoted.confirmedBy === "user:gui" && typeof guiPromoted.confirmedAt === "string" && !Number.isNaN(Date.parse(guiPromoted.confirmedAt)), JSON.stringify({ st: guiCandOk.status, by: guiPromoted?.confirmedBy }));
    const auditG = readFileSync(join(gDir, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    check("GUI 候选确认写审计 p0.confirm 含 confirmedBy=user:gui", auditG.some((x) => x.type === "p0.confirm" && x.agent === "gui" && x.ok === true && String(x.detail || "").includes("confirmedBy=user:gui")), JSON.stringify(auditG.filter((x) => x.type === "p0.confirm").slice(-2)));

    const guiPrioNoConfirm = await gCall("POST", "/api/memory/priority", { id: gP1.id, level: 0 });
    check("GUI 改级到 P0 缺 confirm:true 返回 400 不写库", guiPrioNoConfirm.status === 400 && guiPrioNoConfirm.body?.code === "confirm", JSON.stringify(guiPrioNoConfirm.body).slice(0, 140));
    const guiPrioOk = await gCall("POST", "/api/memory/priority", { id: gP1.id, level: 0, confirm: true });
    const gAfterPrio = openMemory({ projectDir: gProj, dataDir: gDir, detectRoot: false });
    gAfterPrio.store.refresh(true);
    const guiP1After = gAfterPrio.store.map.get(gP1.id);
    check("GUI 改级到 P0 confirm:true 成功且写 confirmedBy=user:gui / confirmedAt", guiPrioOk.status === 200 && guiPrioOk.body?.ok === true && Number(guiP1After?.priority) === 0 && guiP1After?.confirmedBy === "user:gui" && typeof guiP1After?.confirmedAt === "string" && !Number.isNaN(Date.parse(guiP1After.confirmedAt)), JSON.stringify({ st: guiPrioOk.status, p: guiP1After?.priority, by: guiP1After?.confirmedBy }));
    const auditG2 = readFileSync(join(gDir, "logs", "audit.log"), "utf8");
    check("GUI 改级成功写审计 memory.priority 含 confirmedBy=user:gui", auditG2.includes('"type":"memory.priority"') && auditG2.includes("confirmedBy=user:gui"));

    const guiPrioConflict = await gCall("POST", "/api/memory/priority", { id: gP1Conflict.id, level: 0, confirm: true });
    const gAfterBlock = openMemory({ projectDir: gProj, dataDir: gDir, detectRoot: false });
    gAfterBlock.store.refresh(true);
    const gP1ConflictAfter = gAfterBlock.store.map.get(gP1Conflict.id);
    const gL0After = gAfterBlock.store.map.get(gL0.id);
    check("GUI 改级到 P0 遇未裁决 L0/L1 冲突返回 409 P0_CONFLICT_PENDING 且不写库", guiPrioConflict.status === 409 && guiPrioConflict.body?.code === "P0_CONFLICT_PENDING" && Number(gP1ConflictAfter?.priority) === 1 && Number(gL0After?.priority) === 0, JSON.stringify({ st: guiPrioConflict.status, code: guiPrioConflict.body?.code, p: gP1ConflictAfter?.priority, l0: gL0After?.priority }));
  }
} finally {
  try { if (guiChild) guiChild.kill(); } catch {}
  await wait(200);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
console.log(fail ? `P0 GUARD FAIL ${fail}` : "P0 GUARD OK");
process.exit(fail ? 1 : 0);
