// 1.5.13 R2：native（pauseLevel B）暂停/恢复语义定向测试（临时沙箱，不触碰真实数据）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import { spawnSync } from "node:child_process";
import * as mcp from "../engine/mcp-plugins.mjs";

if (!existsSync(new URL("../tools/alm-gateway/alm-lifecycle.exe", import.meta.url))) {
  console.log("SKIP mcp-native-pause 依赖 Rust 生命周期执行器 tools/alm-gateway/alm-lifecycle.exe（公开源码仓不含二进制，需安装包或自行构建）");
  process.exit(77);
}

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpHealth(port) { return new Promise((resolve) => { const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 900 }, (r) => { let t = ""; r.on("data", (c) => t += c); r.on("end", () => resolve({ status: r.statusCode, json: (() => { try { return JSON.parse(t); } catch { return null; } })(), text: t })); }); req.on("error", () => resolve({ status: 0, json: null, text: "" })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, json: null, text: "" }); }); }); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

function makeFixture(base, id, port, opts = {}) {
  const src = join(base, "src-" + id);
  write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }), "utf8");
  write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const port=${port}; const id=${JSON.stringify(id)}; let paused=false; let tick=Date.now(); setInterval(()=>{tick=Date.now()},50); const srv=http.createServer((req,res)=>{ const json=(code,obj)=>{ res.writeHead(code,{"content-type":"application/json"}); res.end(JSON.stringify(obj)); }; if(req.method==="GET"&&req.url==="/health"){ json(200,{ok:true,plugin:id,version:"1.0.0",pid:process.pid,port,root:ROOT,ready:true,scheduler:{running:true,heartbeatAt:Date.now()},state:paused?"paused":"running",paused}); return; } if(req.method==="GET"&&req.url==="/__pause"){ paused=true; json(200,{ok:true,state:"paused"}); return; } if(req.method==="GET"&&req.url==="/__resume"){ paused=false; json(200,{ok:true,state:"running"}); return; } json(404,{ok:false}); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid));}catch{}\n`);
  write(join(src, "scripts", "pause.mjs"), opts.failPause
    ? `process.exit(1);\n`
    : `import http from "node:http"; const r=http.get({host:"127.0.0.1",port:${port},path:"/__pause",timeout:3000},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy();}catch{} process.exit(1);});\n`);
  write(join(src, "scripts", "resume.mjs"), `import http from "node:http"; const r=http.get({host:"127.0.0.1",port:${port},path:"/__resume",timeout:3000},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy();}catch{} process.exit(1);});\n`);
  write(join(src, "scripts", "stop.mjs"), `import { readFileSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const f=ROOT + "/server.pid"; let pid=0; try{pid=Number(readFileSync(f,"utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(f))unlinkSync(f)}catch{} process.exit(0);\n`);
  const hashPause = sha256File(join(src, "scripts", "pause.mjs"));
  const hashResume = sha256File(join(src, "scripts", "resume.mjs"));
  write(join(src, "mcp-plugin.json"), JSON.stringify({
    schema: 1, id, name: id, version: "1.0.0", transport: "remote",
    url: `http://127.0.0.1:${port}/mcp`,
    health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: id } },
    lifecycle: {
      start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 8000 },
      stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 5000 },
      pause: { command: process.execPath, args: ["scripts/pause.mjs"], cwd: ".", timeoutMs: 5000, sha256: hashPause },
      resume: { command: process.execPath, args: ["scripts/resume.mjs"], cwd: ".", timeoutMs: 5000, sha256: hashResume },
    },
    pauseMode: "native", pauseLevel: "B",
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output", "server.pid"],
  }, null, 2));
  return src;
}

const base = mkdtempSync(join(tmpdir(), "am-mcp-native-"));
const dd = join(base, "data");
const home = join(base, "home");
const cleanups = [];
try {
  const id = "mcp-native-demo";
  const port = await freePort();
  const src = makeFixture(base, id, port);
  const ins = await mcp.installPlugin(dd, src, { home, agents: [], confirmed: true, runInstaller: false, autostart: false });
  check("native fixture 安装成功", ins.ok === true, String(ins.error || ""));
  if (ins.ok) {
    await mcp.setAutostart(dd, id, true);
    const st = await mcp.startPlugin(dd, id, { home });
    const pid = Number(st.pid || 0);
    cleanups.push(pid);
    const h0 = await httpHealth(port);
    check("native 启动成功且健康 state=running", st.ok === true && st.running === true && pid > 0 && pidAlive(pid) && h0.status === 200 && h0.json && h0.json.state === "running" && h0.json.paused === false, JSON.stringify({ ok: st.ok, pid, hs: h0.json && h0.json.state, err: st.error || "" }));

    const p1 = await mcp.pausePlugin(dd, id, { home });
    await sleep(200);
    const reg1 = mcp.readRegistry(dd).plugins[id];
    const lock1 = mcp.readRunLock(dd, id);
    const h1 = await httpHealth(port);
    const list1 = mcp.listPlugins(dd, { home }).items.find((x) => x.id === id);
    check("native 暂停执行 lifecycle.pause 且进程/端口保持存活", p1.ok === true && p1.paused === true && p1.running === true && p1.pauseMode === "native" && p1.pauseLevel === "B" && pidAlive(pid) && h1.status === 200 && h1.json && h1.json.state === "paused" && h1.json.paused === true && Number(h1.json.pid) === pid, JSON.stringify({ p: { ok: p1.ok, mode: p1.pauseMode, running: p1.running, already: p1.alreadyPaused }, alive: pidAlive(pid), hs: h1.json && h1.json.state, err: p1.error || "" }));
    check("native 暂停写 desired=paused/pausedByUser 且保留本方 run-lock", reg1.desired === "paused" && reg1.pausedByUser === true && reg1.health && reg1.health.state === "paused" && lock1 && Number(lock1.pid) === pid, JSON.stringify({ desired: reg1.desired, pausedByUser: reg1.pausedByUser, healthState: reg1.health && reg1.health.state, lockPid: lock1 && lock1.pid }));
    check("listPlugins 展示 paused 状态与 native 标记", list1 && list1.state === "paused" && list1.paused === true && list1.pauseMode === "native" && list1.health && list1.health.state === "paused" && /已暂停/.test(String(list1.pill || "")), JSON.stringify(list1 && { state: list1.state, pill: list1.pill, hs: list1.health && list1.health.state, mode: list1.pauseMode }));
    const blocked = await mcp.startPlugin(dd, id, { home });
    check("native 暂停态普通 start 被拒（paused-by-user）", blocked.ok === false && blocked.code === "paused-by-user", JSON.stringify(blocked).slice(0, 160));
    const g = await mcp.guardianTick(dd, { home, probeTimeoutMs: 600 });
    const entry = mcp.readRegistry(dd).plugins[id];
    const tree = await mcp.rustLifecycleTree(entry, dd);
    check("native 暂停态 Guardian 不拉起且本方 Job 进程仍在", Array.isArray(g.restarted) && g.restarted.length === 0 && tree.pids.includes(pid) && pidAlive(pid), JSON.stringify({ g: g.restarted, pids: tree.pids }));
    const pr = await mcp.probePlugin(dd, id, { home, timeoutMs: 2500 });
    check("probePlugin 识别 paused 为预期健康态", pr.ok === true && pr.state === "paused" && pr.paused === true && pidAlive(pid), JSON.stringify({ ok: pr.ok, state: pr.state }));

    const p2 = await mcp.pausePlugin(dd, id, { home });
    check("native 暂停幂等（alreadPaused 且 pid 不变）", p2.ok === true && p2.alreadyPaused === true && Number(p2.pid) === pid && pidAlive(pid), JSON.stringify({ ok: p2.ok, already: p2.alreadyPaused, pid: p2.pid }));

    const r1 = await mcp.resumePlugin(dd, id, { home });
    await sleep(200);
    const reg2 = mcp.readRegistry(dd).plugins[id];
    const h2 = await httpHealth(port);
    const list2 = mcp.listPlugins(dd, { home }).items.find((x) => x.id === id);
    check("native 恢复执行 lifecycle.resume 且不重启进程", r1.ok === true && r1.resumed === true && r1.running === true && r1.pauseMode === "native" && h2.status === 200 && h2.json && h2.json.state === "running" && h2.json.paused === false && Number(h2.json.pid) === pid && pidAlive(pid), JSON.stringify({ r: { ok: r1.ok, resumed: r1.resumed, pid: r1.pid, err: r1.error || "" }, hs: h2.json && h2.json.state, alive: pidAlive(pid) }));
    check("native 恢复清除暂停意图且 list 回到运行态", reg2.desired === "run" && reg2.pausedByUser === false && reg2.lastHealth === "healthy" && reg2.health && reg2.health.state === "running" && list2 && list2.state === "running" && !/已暂停/.test(String(list2.pill || "")), JSON.stringify({ desired: reg2.desired, paused: reg2.pausedByUser, lh: reg2.lastHealth, hs: reg2.health && reg2.health.state, listState: list2 && list2.state }));
    const g2 = await mcp.guardianTick(dd, { home, probeTimeoutMs: 600 });
    check("native 恢复后 Guardian 正常检查且不重复拉起", Array.isArray(g2.restarted) && g2.restarted.length === 0, JSON.stringify(g2.restarted));
  }

  // native pause 脚本失败 → 受控停止兜底（不残留进程、保持 paused）
  const id2 = "mcp-native-fallback";
  const port2 = await freePort();
  const src2 = makeFixture(base, id2, port2, { failPause: true });
  const ins2 = await mcp.installPlugin(dd, src2, { home, agents: [], confirmed: true, runInstaller: false, autostart: false });
  check("fallback fixture 安装成功", ins2.ok === true, String(ins2.error || ""));
  if (ins2.ok) {
    await mcp.setAutostart(dd, id2, true);
    const st2 = await mcp.startPlugin(dd, id2, { home });
    const pid2 = Number(st2.pid || 0);
    cleanups.push(pid2);
    const p3 = await mcp.pausePlugin(dd, id2, { home });
    await sleep(300);
    const h3 = await httpHealth(port2);
    const reg3 = mcp.readRegistry(dd).plugins[id2];
    check("native pause 失败回退 stop-only 受控停止并保持 paused", p3.ok === true && p3.paused === true && p3.fallbackFromNative === true && p3.pauseMode === "stop-only" && h3.status === 0 && !pidAlive(pid2) && reg3.pausedByUser === true && reg3.desired === "paused", JSON.stringify({ p: { ok: p3.ok, fb: p3.fallbackFromNative, mode: p3.pauseMode, err: p3.error || "" }, hs: h3.status, alive: pidAlive(pid2), paused: reg3.pausedByUser }));
  }
} catch (e) {
  console.log("FAIL  异常 :: " + String((e && e.stack) || e).slice(0, 400));
  fail++;
} finally {
  for (const p of cleanups) { try { if (p > 0) process.kill(p); } catch {} }
  try { spawnSync(process.execPath, ["-e", "setTimeout(()=>{},100)"], { windowsHide: true, timeout: 1000 }); } catch {}
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? ("MCP NATIVE PAUSE FAIL " + fail) : "MCP NATIVE PAUSE OK");
process.exit(fail ? 1 : 0);
