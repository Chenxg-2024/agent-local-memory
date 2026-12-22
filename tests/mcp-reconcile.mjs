// 1.5.13 R2：准入写闸门（HMAC/有效期/哈希/manifestHash/treeHash）+ 启动对账（desired/证据/健康身份/mcp-ops.jsonl）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import { spawnSync } from "node:child_process";
import * as mcp from "../engine/mcp-plugins.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpHealth(port) { return new Promise((resolve) => { const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 900 }, (r) => { let t = ""; r.on("data", (c) => t += c); r.on("end", () => resolve({ status: r.statusCode, json: (() => { try { return JSON.parse(t); } catch { return null; } })(), text: t })); }); req.on("error", () => resolve({ status: 0, json: null, text: "" })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, json: null, text: "" }); }); }); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
const waitDead = async (pid, ms = 3000) => { const d = Date.now() + ms; while (Date.now() < d) { if (!pidAlive(pid)) return true; await sleep(100); } return !pidAlive(pid); };

function makeFixture(base, id, port) {
  const src = join(base, "src-" + id);
  write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }), "utf8");
  write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const port=${port}; const id=${JSON.stringify(id)}; let paused=false; let tick=Date.now(); setInterval(()=>{tick=Date.now()},50); const srv=http.createServer((req,res)=>{ const json=(code,obj)=>{ res.writeHead(code,{"content-type":"application/json"}); res.end(JSON.stringify(obj)); }; if(req.method==="GET"&&req.url==="/health"){ json(200,{ok:true,plugin:id,version:"1.0.0",pid:process.pid,port,root:ROOT,ready:true,scheduler:{running:true,heartbeatAt:Date.now()},state:paused?"paused":"running",paused}); return; } if(req.method==="GET"&&req.url==="/__pause"){ paused=true; json(200,{ok:true,state:"paused"}); return; } if(req.method==="GET"&&req.url==="/__resume"){ paused=false; json(200,{ok:true,state:"running"}); return; } json(404,{ok:false}); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid));}catch{}\n`);
  write(join(src, "scripts", "pause.mjs"), `import http from "node:http"; const r=http.get({host:"127.0.0.1",port:${port},path:"/__pause",timeout:3000},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy();}catch{} process.exit(1);});\n`);
  write(join(src, "scripts", "resume.mjs"), `import http from "node:http"; const r=http.get({host:"127.0.0.1",port:${port},path:"/__resume",timeout:3000},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy();}catch{} process.exit(1);});\n`);
  write(join(src, "scripts", "stop.mjs"), `import { readFileSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const f=ROOT + "/server.pid"; let pid=0; try{pid=Number(readFileSync(f,"utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(f))unlinkSync(f)}catch{} process.exit(0);\n`);
  write(join(src, "mcp-plugin.json"), JSON.stringify({
    schema: 1, id, name: id, version: "1.0.0", transport: "remote",
    url: `http://127.0.0.1:${port}/mcp`,
    health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: id } },
    lifecycle: {
      start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 8000, sha256: sha256File(join(src, "scripts", "server.mjs")) },
      stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha256File(join(src, "scripts", "stop.mjs")) },
      pause: { command: process.execPath, args: ["scripts/pause.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha256File(join(src, "scripts", "pause.mjs")) },
      resume: { command: process.execPath, args: ["scripts/resume.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha256File(join(src, "scripts", "resume.mjs")) },
    },
    pauseMode: "native", pauseLevel: "B",
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output", "server.pid"],
  }, null, 2));
  return src;
}

const base = mkdtempSync(join(tmpdir(), "am-mcp-recon-"));
const dd = join(base, "data");
const home = join(base, "home");
const id = "mcp-recon-demo";
const port = await freePort();
const cleanups = [];
try {
  const src = makeFixture(base, id, port);
  const ins = await mcp.installPlugin(dd, src, { home, agents: [], confirmed: true, runInstaller: false, autostart: false });
  const e0 = mcp.readRegistry(dd).plugins[id];
  check("安装自动签发准入票据 admitted", ins.ok === true && e0 && e0.admission && e0.admission.state === "admitted" && /^[a-f0-9]{64}$/.test(e0.admission.mac), JSON.stringify(e0 && e0.admission && { state: e0.admission.state, hasMac: !!e0.admission.mac, th: String(e0.admission.treeHash || "").slice(0, 8) }));
  const gate0 = mcp.verifyAdmission(dd, e0);
  check("写闸门 admitted 校验通过", gate0.ok === true && gate0.state === "admitted", JSON.stringify(gate0));

  await mcp.setAutostart(dd, id, true);
  const st0 = await mcp.startPlugin(dd, id, { home });
  const pid0 = Number(st0.pid || 0);
  cleanups.push(pid0);
  check("fixture 启动且健康 running", st0.ok === true && pid0 > 0 && pidAlive(pid0), JSON.stringify({ ok: st0.ok, pid: pid0, err: st0.error || "" }));

  // ---- 对账 1：native paused 且身份通过 → 保持进程不停止 ----
  const pp = await mcp.pausePlugin(dd, id, { home });
  const rc1 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 800 });
  const r1 = rc1.results.find((x) => x.id === id && x.reason === "native-paused-health-ok");
  const h1 = await httpHealth(port);
  check("对账：native paused 健康身份通过保持进程（kept）", pp.ok === true && r1 && r1.action === "kept" && pidAlive(pid0) && h1.status === 200 && h1.json && h1.json.state === "paused", JSON.stringify({ r: rc1.results, alive: pidAlive(pid0), hs: h1.json && h1.json.state }));

  // ---- 对账 2：desired=paused 但进程健康 running（非 paused）→ 受控停止 ----
  await mcp.resumePlugin(dd, id, { home });
  await sleep(150);
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].desired = "paused"; reg.plugins[id].pausedByUser = true;
    mcp.writeRegistry(dd, reg);
  }
  const rc2 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 800 });
  const r2 = rc2.results.find((x) => x.id === id && x.action === "stopped");
  await sleep(250);
  const h2 = await httpHealth(port);
  check("对账：desired=paused 但健康非 paused → 受控停止并保持 paused", r2 && h2.status === 0 && (await waitDead(pid0)) && mcp.readRegistry(dd).plugins[id].pausedByUser === true && mcp.readRegistry(dd).plugins[id].desired === "paused", JSON.stringify({ r: rc2.results, hs: h2.status, alive: pidAlive(pid0) }));

  // ---- 对账 3：过渡态 pausing → 归一 paused ----
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].desired = "pausing"; reg.plugins[id].pausedByUser = true;
    mcp.writeRegistry(dd, reg);
  }
  const rc3 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 800 });
  const r3 = rc3.results.find((x) => x.id === id && x.reason === "transition-normalized-paused");
  check("对账：遗留 pausing 过渡态归一为 paused", r3 && r3.action === "recovered" && mcp.readRegistry(dd).plugins[id].desired === "paused", JSON.stringify(rc3.results));

  // ---- 对账 4：desired=run 无进程 → 过写闸门启动，写 recovered（与 admitted 同权），ops 记录 ----
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].desired = "run"; reg.plugins[id].pausedByUser = false; reg.plugins[id].guard = { ...(reg.plugins[id].guard || {}), state: "active", attempts: 0, nextAttemptAt: 0 };
    mcp.writeRegistry(dd, reg);
  }
  const rc4 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 1500, startTimeoutMs: 9000 });
  const r4 = rc4.results.find((x) => x.id === id && x.action === "recovered" && x.reason === "started-via-gate");
  const e4 = mcp.readRegistry(dd).plugins[id];
  const pid4 = Number((await httpHealth(port)).json && (await httpHealth(port)).json.pid || 0);
  if (pid4 > 0) cleanups.push(pid4);
  check("对账：desired=run 无进程过写闸门启动并记 recovered", r4 && pid4 > 0 && pidAlive(pid4) && e4.admission && e4.admission.state === "recovered" && mcp.verifyAdmission(dd, e4).ok === true && e4.desired === "run", JSON.stringify({ r: r4, pid4, adm: e4.admission && e4.admission.state, gate: mcp.verifyAdmission(dd, e4).code || "ok" }));

  // ---- 写闸门：源码树改动 → treeHash 不一致 → 恢复被拒且置 needs-revalidate；重签后恢复 ----
  const pBefore = pid4;
  const pp2 = await mcp.pausePlugin(dd, id, { home });
  appendFileSync(join(e4.sourceDir, "scripts", "resume.mjs"), "\n// tree-change\n", "utf8");
  const vTree = mcp.verifyAdmission(dd, mcp.readRegistry(dd).plugins[id]);
  const rrBad = await mcp.resumePlugin(dd, id, { home });
  const eBad = mcp.readRegistry(dd).plugins[id];
  const listBad = mcp.listPlugins(dd, { home }).items.find((x) => x.id === id);
  check("写闸门：源码树变化 treeHash 不一致拒绝恢复并置 needsRevalidate", pp2.ok === true && vTree.ok === false && vTree.code === "tree-hash-mismatch" && rrBad.ok === false && rrBad.code === "tree-hash-mismatch" && eBad.needsRevalidate === true && eBad.pausedByUser === true && listBad && listBad.needsRevalidate === true && pidAlive(pBefore), JSON.stringify({ v: vTree.code, rr: rrBad.code, nr: eBad.needsRevalidate, alive: pidAlive(pBefore) }));
  const rev = await mcp.revalidateAdmission(dd, id);
  const rrOk = await mcp.resumePlugin(dd, id, { home });
  const hRes = await httpHealth(port);
  check("重新校验重签票据后恢复成功且 pid 不变", rev.ok === true && rev.state === "admitted" && rrOk.ok === true && rrOk.resumed === true && hRes.status === 200 && hRes.json && hRes.json.state === "running" && Number(hRes.json.pid) === pBefore && mcp.verifyAdmission(dd, mcp.readRegistry(dd).plugins[id]).ok === true, JSON.stringify({ rev: rev.ok, revState: rev.state, rr: rrOk.ok, err: rrOk.error || "", hs: hRes.json && hRes.json.state }));

  // ---- 写闸门只读分支：吊销/过期/集成暂停/遗留未验证/需重校验 ----
  const eNow = mcp.readRegistry(dd).plugins[id];
  const clone = (over) => ({ ...eNow, ...over, admission: over.admission !== undefined ? over.admission : { ...eNow.admission } });
  const gRev = mcp.verifyAdmission(dd, clone({ admission: { ...eNow.admission, revoked: true } }));
  const gExp = mcp.verifyAdmission(dd, clone({ admission: { ...eNow.admission, expiresAt: Date.now() - 1000 } }));
  const gSus = mcp.verifyAdmission(dd, clone({ integrationSuspended: true }));
  const gLeg = mcp.verifyAdmission(dd, clone({ legacyUnverified: true }));
  const gNr = mcp.verifyAdmission(dd, clone({ needsRevalidate: true }));
  const gMac = mcp.verifyAdmission(dd, clone({ admission: { ...eNow.admission, mac: "0".repeat(64) } }));
  check("写闸门拒绝 revoked/expired/suspended/legacyUnverified/needsRevalidate/坏HMAC", gRev.code === "ticket-revoked" && gExp.code === "ticket-expired" && gSus.code === "integrationSuspended" && gLeg.code === "legacy_unverified" && gNr.code === "needs-revalidate" && gMac.code === "ticket-invalid", JSON.stringify([gRev.code, gExp.code, gSus.code, gLeg.code, gNr.code, gMac.code]));

  // ---- 对账 5：desired=run 但健康身份不符 → 停止本方进程、置 failed、不自动重启（blocked） ----
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].manifest = JSON.parse(JSON.stringify(reg.plugins[id].manifest));
    reg.plugins[id].manifest.health.expectBody = { plugin: "other-plugin" };
    reg.plugins[id].desired = "run"; reg.plugins[id].pausedByUser = false; reg.plugins[id].needsRevalidate = false;
    mcp.writeRegistry(dd, reg);
  }
  const rc5 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 900 });
  const r5 = rc5.results.find((x) => x.id === id && x.action === "blocked" && String(x.reason).includes("identity-mismatch"));
  const e5 = mcp.readRegistry(dd).plugins[id];
  await sleep(200);
  const h5 = await httpHealth(port);
  check("对账：desired=run 健康身份不符 → 停止本方进程并置 failed，不自动重启", r5 && h5.status === 0 && (await waitDead(pBefore)) && e5.lastHealth === "error" && e5.guard && e5.guard.state === "failed", JSON.stringify({ r: rc5.results, hs: h5.status, alive: pidAlive(pBefore), guard: e5.guard && e5.guard.state }));
  // 复原 manifest 期望并清 failed 供后续场景
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].manifest.health.expectBody = { plugin: id };
    reg.plugins[id].guard = { ...(reg.plugins[id].guard || {}), state: "active", attempts: 0, nextAttemptAt: 0, lastError: "" };
    reg.plugins[id].lastHealth = "stale"; reg.plugins[id].lastError = "";
    reg.plugins[id].desired = "run"; reg.plugins[id].pausedByUser = false;
    mcp.writeRegistry(dd, reg);
  }

  // ---- 对账 6：desired=run 过闸门冷启动（身份恢复），随后 desired=stopped 且本方进程在 → 受控停止 ----
  const rc6 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 1500, startTimeoutMs: 9000 });
  const e6 = mcp.readRegistry(dd).plugins[id];
  const h6 = await httpHealth(port);
  const pid6 = Number(h6.json && h6.json.pid || 0);
  if (pid6 > 0) cleanups.push(pid6);
  check("对账：身份恢复后 desired=run 冷启动成功", rc6.results.some((x) => x.id === id && x.action === "recovered") && pid6 > 0 && pidAlive(pid6) && e6.pausedByUser === false, JSON.stringify(rc6.results));
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].desired = "stopped"; reg.plugins[id].pausedByUser = false;
    mcp.writeRegistry(dd, reg);
  }
  const rc7 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 800 });
  await sleep(250);
  check("对账：desired=stopped 但本方进程仍在 → 受控停止", rc7.results.some((x) => x.id === id && x.action === "stopped") && !pidAlive(pid6) && (await httpHealth(port)).status === 0, JSON.stringify({ r: rc7.results, alive: pidAlive(pid6) }));

  // ---- 对账 7：legacy 无票据（manifest 无 pauseMode/pauseLevel）自动迁移 legacy_degraded 票据并恢复 ----
  {
    const reg = mcp.readRegistry(dd);
    delete reg.plugins[id].admission;
    delete reg.plugins[id].manifest.pauseMode; delete reg.plugins[id].manifest.pauseLevel;
    reg.plugins[id].needsRevalidate = false; reg.plugins[id].legacyUnverified = false;
    reg.plugins[id].desired = "run"; reg.plugins[id].pausedByUser = false;
    reg.plugins[id].guard = { ...(reg.plugins[id].guard || {}), state: "active", attempts: 0, nextAttemptAt: 0 };
    mcp.writeRegistry(dd, reg);
  }
  const rc8 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 1500, startTimeoutMs: 9000 });
  const e8 = mcp.readRegistry(dd).plugins[id];
  const h8 = await httpHealth(port);
  const pid8 = Number(h8.json && h8.json.pid || 0);
  if (pid8 > 0) cleanups.push(pid8);
  check("对账：legacy 无票据自动签发 legacy_degraded 并通过写闸门恢复", rc8.results.some((x) => x.id === id && x.action === "recovered") && pid8 > 0 && pidAlive(pid8) && e8.admission && e8.admission.state === "legacy_degraded" && mcp.verifyAdmission(dd, e8).ok === true && mcp.verifyAdmission(dd, e8).legacyDegraded === true, JSON.stringify({ r: rc8.results, adm: e8.admission && e8.admission.state, gate: mcp.verifyAdmission(dd, e8).code || "ok", pid8 }));

  // ---- 对账 8：新准入无票据（manifest 有 pauseMode/pauseLevel）→ blocked admission-missing 不启动；重签后恢复 ----
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].manifest.pauseMode = "native"; reg.plugins[id].manifest.pauseLevel = "B";
    delete reg.plugins[id].admission;
    reg.plugins[id].desired = "stopped"; reg.plugins[id].pausedByUser = false;
    mcp.writeRegistry(dd, reg);
  }
  // 先停掉 legacy 进程
  await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 800 });
  await sleep(250);
  {
    const reg = mcp.readRegistry(dd);
    reg.plugins[id].desired = "run"; reg.plugins[id].pausedByUser = false; reg.plugins[id].guard = { ...(reg.plugins[id].guard || {}), state: "active", attempts: 0, nextAttemptAt: 0 };
    mcp.writeRegistry(dd, reg);
  }
  const rc9 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 1500, startTimeoutMs: 9000 });
  const r9 = rc9.results.find((x) => x.id === id && x.action === "blocked" && x.reason === "admission-missing");
  check("对账：新准入无票据 fail-closed blocked admission-missing 不启动", r9 && (await httpHealth(port)).status === 0, JSON.stringify(rc9.results));
  const rev9 = await mcp.revalidateAdmission(dd, id);
  const rc10 = await mcp.reconcilePlugins(dd, { home, probeTimeoutMs: 1500, startTimeoutMs: 9000 });
  const h10 = await httpHealth(port);
  const pid10 = Number(h10.json && h10.json.pid || 0);
  if (pid10 > 0) cleanups.push(pid10);
  check("重新校验签发 admitted 后对账恢复成功", rev9.ok === true && rev9.state === "admitted" && rc10.results.some((x) => x.id === id && x.action === "recovered") && pid10 > 0 && pidAlive(pid10), JSON.stringify({ rev: rev9.state, r: rc10.results, pid10 }));

  const ops = mcp.readMcpOps(dd, 500);
  const kinds = new Set(ops.map((x) => x.action));
  check("mcp-ops.jsonl 记录对账 recovered/blocked/kept/stopped", ops.length > 0 && ops.every((x) => x.op === "reconcile") && ["recovered", "blocked", "kept", "stopped"].every((k) => kinds.has(k)), JSON.stringify({ n: ops.length, kinds: [...kinds] }));
} catch (e) {
  console.log("FAIL  异常 :: " + String((e && e.stack) || e).slice(0, 500));
  fail++;
} finally {
  for (const p of cleanups) { try { if (p > 0) process.kill(p); } catch {} }
  try { const reg = mcp.readRegistry(dd); for (const p of Object.values(reg.plugins || {})) { if (p.sourceDir) { try { const sf = p.sourceDir + "/server.pid"; if (existsSync(sf)) { const pid = Number(readFileSync(sf, "utf8")); if (pid > 0) process.kill(pid); } } catch {} } } } catch {}
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? ("MCP RECONCILE FAIL " + fail) : "MCP RECONCILE OK");
process.exit(fail ? 1 : 0);
