// 1.5.13 R2：ALM 自身任务队列挂起/持久化/恢复/补发事件 + 自家端点 paused-by-user 定向测试。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as q from "../engine/alm-task-queue.mjs";
import * as mcp from "../engine/mcp-plugins.mjs";
import * as conf from "../engine/mcp-conformance.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpGetJson(port, path, method = "GET", body = "") { return new Promise((resolve) => { const data = body ? Buffer.from(body, "utf8") : null; const req = http.request({ host: "127.0.0.1", port, path, method, headers: Object.assign({ host: "127.0.0.1:" + port }, data ? { "content-type": "application/json", "content-length": data.length } : {}), timeout: 2500 }, (res) => { let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, text: t, json: j }); }); }); req.on("error", () => resolve({ status: 0, text: "", json: null })); req.on("timeout", () => { try { req.destroy(); } catch {} resolve({ status: 0, text: "", json: null }); }); if (data) req.write(data); req.end(); }); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function stdioRpc(dataDir, projectDir, stages) {
  const server = fileURLToPath(new URL("../engine/mcp-server.mjs", import.meta.url));
  return new Promise((resolveP) => {
    const c = spawn(process.execPath, [server, "--data-dir", dataDir, "--project", projectDir], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let out = "", done = false, stage = 0, waiting = [], collected = [];
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); try { c.kill(); } catch {} resolveP(v); };
    const timer = setTimeout(() => finish(collected.flat()), 9000);
    const waitIds = (msgs) => new Set(msgs.map((m) => m.id));
    const sendStage = () => {
      waiting = waitIds(stages[stage]);
      for (const m of stages[stage]) { try { c.stdin.write(JSON.stringify(m) + "\n"); } catch {} }
    };
    c.stdout.on("data", (d) => {
      out += String(d);
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      out = "";
      for (const l of lines) {
        let j = null; try { j = JSON.parse(l); } catch {}
        if (!j) continue;
        if (waiting.has(j.id)) { collected.push(j); waiting.delete(j.id); }
        if (waiting.size === 0) {
          stage++;
          if (stage >= stages.length) finish(collected);
          else sendStage();
        }
      }
    });
    c.on("error", () => finish(collected));
    c.on("exit", () => { if (!done) finish(collected); });
    sendStage();
  });
}

function makeNativeFixture(base, id, port) {
  const src = join(base, "src-" + id);
  write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }), "utf8");
  write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); let port=${port}; try{port=Number(JSON.parse((await import("node:fs")).readFileSync(ROOT+"/config.json","utf8")).mcpPort)}catch{} const ID=${JSON.stringify(id)}; let paused=false; const srv=http.createServer((req,res)=>{ const json=(code,obj)=>{res.writeHead(code,{"content-type":"application/json"});res.end(JSON.stringify(obj));}; if(req.method==="GET"&&req.url==="/health"){json(200,{ok:true,plugin:ID,version:"1.0.0",pid:process.pid,port,root:ROOT,ready:true,scheduler:{running:true,heartbeatAt:Date.now()},state:paused?"paused":"running",paused});return;} if(req.method==="GET"&&req.url==="/__pause"){paused=true;json(200,{ok:true,state:"paused"});return;} if(req.method==="GET"&&req.url==="/__resume"){paused=false;json(200,{ok:true,state:"running"});return;} json(404,{ok:false}); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid))}catch{}\n`);
  const ctl = (path) => `import http from "node:http"; import { readFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); let port=0; try{port=Number(JSON.parse(readFileSync(ROOT+"/config.json","utf8")).mcpPort)}catch{} const r=http.get({host:"127.0.0.1",port,path:"${path}",timeout:2500},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy()}catch{} process.exit(1)});\n`;
  write(join(src, "scripts", "pause.mjs"), ctl("/__pause"));
  write(join(src, "scripts", "resume.mjs"), ctl("/__resume"));
  write(join(src, "scripts", "stop.mjs"), `import { readFileSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); let pid=0; try{pid=Number(readFileSync(ROOT+"/server.pid","utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(ROOT+"/server.pid"))unlinkSync(ROOT+"/server.pid")}catch{} process.exit(0);\n`);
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
    pauseMode: "native", pauseLevel: "B", identity: { mode: "nonce" },
    timeouts: { startMs: 6000, healthMs: 3000, toolTimeoutMs: 4000, stopGraceMs: 2000 },
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output", "server.pid"],
  }, null, 2));
  return src;
}

const base = mkdtempSync(join(tmpdir(), "am-alm-tq-"));
const dd = join(base, "data");
const home = join(base, "home");
const cleanups = [];
let guiChild = null;
try {
  // ================= A. 队列模块单元 =================
  const p0 = q.readAlmPause(dd);
  check("初始 ALM 未冻结（pause 文件不存在）", p0.ok === true && p0.paused === false && q.isAlmPaused(dd) === false, JSON.stringify(p0));
  const t1 = q.enqueueAlmTask(dd, { id: "atk-1", kind: "handoff", payload: { n: 1, text: "保留 payload" } });
  const t2 = q.enqueueAlmTask(dd, { kind: "memory_write", payload: { items: ["a", "b"] } });
  const dup = q.enqueueAlmTask(dd, { id: "atk-1", kind: "handoff", payload: { n: 999 } });
  const qFile = q.queuePaths(dd).queue;
  const disk0 = JSON.parse(readFileSync(qFile, "utf8"));
  check("入队持久化 alm-task-queue.json（version 1/tasks 2/payload 保留）且重复 id 幂等", t1.ok === true && t2.ok === true && dup.duplicate === true && dup.task.payload.n === 1 && disk0.version === 1 && disk0.tasks.length === 2 && disk0.tasks[0].state === "queued" && disk0.tasks[0].payload.text === "保留 payload", JSON.stringify({ v: disk0.version, n: disk0.tasks.length, s: disk0.tasks[0].state }));

  // ================= B. 挂起 + 快照 =================
  const h1 = q.holdAlmQueue(dd, { pluginId: "plugin-p1", reason: "plugin-paused" });
  const diskH = JSON.parse(readFileSync(qFile, "utf8"));
  const pauseH = JSON.parse(readFileSync(q.queuePaths(dd).pause, "utf8"));
  check("挂起：写 pause 状态 + 现有任务快照置 held 并原子落盘 + 返回 held 确认", h1.ok === true && h1.paused === true && h1.snapshotOk === true && h1.held.length === 2 && diskH.tasks.every((t) => t.state === "held") && pauseH.paused === true && pauseH.reasons.some((r) => r.pluginId === "plugin-p1") && q.isAlmPaused(dd) === true, JSON.stringify({ held: h1.held, states: diskH.tasks.map((t) => t.state), reasons: pauseH.reasons.map((r) => r.pluginId) }));
  const t3 = q.enqueueAlmTask(dd, { id: "atk-3", kind: "handoff", payload: { held: true } });
  check("暂停期间新入队任务持久化为 held（不派发）", t3.ok === true && t3.paused === true && t3.task.state === "held");
  const callsWhileHeld = [];
  const drainHeld = await q.drainAlmQueue(dd, async (t) => { callsWhileHeld.push(t.id); });
  const diskH2 = JSON.parse(readFileSync(qFile, "utf8"));
  check("暂停期间 drain 返回 paused-by-user 且不执行 handler、任务保留", drainHeld.ok === false && drainHeld.code === "paused-by-user" && drainHeld.processed === 0 && callsWhileHeld.length === 0 && diskH2.tasks.length === 3 && diskH2.tasks.every((t) => t.state === "held"), JSON.stringify({ d: drainHeld, calls: callsWhileHeld.length, n: diskH2.tasks.length }));
  // 模拟重启：重新读盘（模块无内存状态）
  const reread = q.listAlmTasks(dd);
  check("模拟崩溃重启：从磁盘读回 3 条快照（payload 完整、paused 持久化）", reread.ok === true && reread.paused === true && reread.total === 3 && reread.tasks[0].payload.text === "保留 payload" && reread.tasks[2].payload.held === true, JSON.stringify({ total: reread.total, paused: reread.paused }));

  // ================= C. 恢复释放 + 读回继续 + 补发事件 =================
  const rel1 = q.releaseAlmQueue(dd, { pluginId: "plugin-p1" });
  const seen = [];
  const drained = await q.drainAlmQueue(dd, async (t) => { seen.push(t.id); });
  const diskD = JSON.parse(readFileSync(qFile, "utf8"));
  const events = q.readAlmTaskEvents(dd, 200);
  check("释放后 drain 读回快照继续处理全部 3 条并清空队列", rel1.ok === true && rel1.paused === false && drained.ok === true && drained.processed === 3 && drained.remaining === 0 && seen.length === 3 && seen[0] === "atk-1" && seen.includes("atk-3") && diskD.tasks.length === 0, JSON.stringify({ rel: rel1.paused, d: { ok: drained.ok, processed: drained.processed, remaining: drained.remaining }, seen, disk: diskD.tasks.length }));
  check("补发暂停期间事件：3 条 replayed（held→replayed）写入 alm-task-events.jsonl", drained.replayedCount === 3 && drained.replayedEvents.length === 3 && drained.replayedEvents.every((e) => e.event === "replayed") && events.filter((e) => e.event === "replayed").length === 3 && events.some((e) => e.event === "held") && events.some((e) => e.event === "queue-held"), JSON.stringify({ replay: drained.replayedCount, eventKinds: [...new Set(events.map((e) => e.event))] }));
  const drained2 = await q.drainAlmQueue(dd, async () => { throw new Error("不应被调用"); });
  check("队列清空后 drain 幂等（processed 0/remaining 0）", drained2.ok === true && drained2.processed === 0 && drained2.remaining === 0);

  // ================= D. 多插件 reasons / 幂等释放 =================
  q.holdAlmQueue(dd, { pluginId: "p1" });
  q.holdAlmQueue(dd, { pluginId: "p2" });
  const ra = q.releaseAlmQueue(dd, { pluginId: "p1" });
  const rb = q.releaseAlmQueue(dd, { pluginId: "p2" });
  const rc = q.releaseAlmQueue(dd, { pluginId: "p2" });
  check("多插件冻结：逐个释放，全部清空才 paused=false，重复释放幂等", ra.ok === true && ra.paused === true && ra.reasons.length === 1 && ra.reasons[0].pluginId === "p2" && rb.ok === true && rb.paused === false && rb.reasons.length === 0 && rc.ok === true && rc.paused === false && q.isAlmPaused(dd) === false, JSON.stringify({ ra: ra.paused, rb: rb.paused, rc: rc.paused }));

  // ================= E. handler 失败保留 + 重试 =================
  q.enqueueAlmTask(dd, { id: "atk-fail", kind: "handoff", payload: { k: "v" } });
  const df = await q.drainAlmQueue(dd, async () => { throw new Error("模拟下游失败 secret-token-abc"); });
  const afterFail = q.listAlmTasks(dd);
  check("handler 失败：任务保留（attempts=1、lastError 截断），不丢任务", df.ok === true && df.processed === 0 && df.failed.length === 1 && df.remaining === 1 && afterFail.total === 1 && afterFail.tasks[0].attempts === 1 && afterFail.tasks[0].lastError.includes("模拟下游失败") && !afterFail.tasks[0].lastError.includes("secret-token-abc"), JSON.stringify({ failed: df.failed, rem: df.remaining, attempts: afterFail.tasks[0].attempts }));
  const okRetry = await q.drainAlmQueue(dd, async (t) => { if (t.id !== "atk-fail") throw new Error("unexpected"); });
  check("失败任务重试成功并清空", okRetry.ok === true && okRetry.processed === 1 && okRetry.remaining === 0 && q.listAlmTasks(dd).total === 0);

  // ================= F. 损坏队列备份不丢数据 =================
  writeFileSync(qFile, "{ bad json", "utf8");
  const corrupt = q.listAlmTasks(dd);
  const backups = readdirSync(dd).filter((n) => n.startsWith("alm-task-queue.json.corrupt-"));
  const rebuilt = q.enqueueAlmTask(dd, { id: "atk-after-corrupt", kind: "handoff", payload: { ok: 1 } });
  check("队列文件损坏：报 queue-corrupt 并备份原文件，不静默丢数据；可重建入队", corrupt.ok === false && corrupt.code === "queue-corrupt" && backups.length >= 1 && rebuilt.ok === true && q.listAlmTasks(dd).total === 1, JSON.stringify({ code: corrupt.code, backups: backups.length, rebuilt: rebuilt.ok }));
  await q.drainAlmQueue(dd, async () => {});

  // ================= G. 集成：pausePlugin/resumePlugin + 测试通道 + ALM 端点 =================
  const id = "alm-tq-demo";
  const port = await freePort();
  const src = makeNativeFixture(base, id, port);
  const ins = await mcp.installPlugin(dd, src, { home, agents: [], confirmed: true, runInstaller: false, autostart: false });
  check("集成 fixture 安装成功", ins.ok === true, String(ins.error || ""));
  if (ins.ok) {
    await mcp.setAutostart(dd, id, true);
    const st = await mcp.startPlugin(dd, id, { home });
    const pid = Number(st.pid || 0);
    cleanups.push(pid);
    check("集成 fixture 启动成功", st.ok === true && pid > 0 && pidAlive(pid), String(st.error || ""));
    const e1 = q.enqueueAlmTask(dd, { id: "it-1", kind: "handoff", payload: { v: 1 } });
    const e2 = q.enqueueAlmTask(dd, { id: "it-2", kind: "memory_write", payload: { v: 2 } });
    const p = await mcp.pausePlugin(dd, id, { home });
    const pausedState = q.readAlmPause(dd);
    const pausedTasks = q.listAlmTasks(dd);
    check("pausePlugin 成功联动 ALM 冻结：pause 文件含插件 reason + 队列任务快照 held", p.ok === true && pausedState.paused === true && pausedState.reasons.some((r) => r.pluginId === id) && pausedTasks.paused === true && pausedTasks.total === 2 && pausedTasks.tasks.every((t) => t.state === "held"), JSON.stringify({ p: p.ok, reasons: pausedState.reasons.map((r) => r.pluginId), tasks: pausedTasks.tasks.map((t) => t.state) }));
    const e3 = q.enqueueAlmTask(dd, { id: "it-3", kind: "handoff", payload: { v: 3, whilePaused: true } });
    const dHeld = await q.drainAlmQueue(dd, async () => { throw new Error("不应在暂停期间执行"); });
    check("暂停期间入队持久化为 held，drain 被 paused-by-user 拒绝", e3.task.state === "held" && dHeld.ok === false && dHeld.code === "paused-by-user" && q.listAlmTasks(dd).total === 3);

    // 测试通道 paused-by-user（票据不消费）
    const entry = mcp.readRegistry(dd).plugins[id];
    const tok = conf.issueTestToken(dd, { path: entry.sourceDir });
    const subPaused = await conf.submitMcpTestWithToken({ dataDir: dd, token: tok.testToken, local: true, body: { path: entry.sourceDir, suites: ["manifest"], confirm: true, dryRun: true } });
    const repPaused = conf.readTestReportWithToken({ dataDir: dd, token: tok.testToken, testId: "test-00000000deadbeef" });
    const tokUnused = conf.verifyTestToken(dd, tok.testToken);
    check("暂停期间测试通道 submit/read 返回 409 paused-by-user 且票据未消费", subPaused.status === 409 && subPaused.body && subPaused.body.code === "paused-by-user" && repPaused.status === 409 && repPaused.body && repPaused.body.code === "paused-by-user" && tokUnused.ok === true, JSON.stringify({ s: subPaused.status, c: subPaused.body && subPaused.body.code, r: repPaused.status, tok: tokUnused.ok }));

    // ALM 自家 stdio MCP 端点 paused-by-user（tools/call 被拒，tools/list 不受影响）
    const stdPaused = await stdioRpc(dd, join(base, "proj"), [
      [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "tq-test", version: "1.5.13" } } }],
      [
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory", arguments: {} } },
      ],
    ]);
    const stdList = Array.isArray(stdPaused) ? stdPaused.find((m) => m && m.id === 2) : null;
    const stdCall = Array.isArray(stdPaused) ? stdPaused.find((m) => m && m.id === 3) : null;
    check("ALM stdio MCP 端点暂停期间 tools/call 返回 paused-by-user，tools/list 正常", Array.isArray(stdPaused) && stdPaused.length === 3 && stdList && stdList.result && Array.isArray(stdList.result.tools) && stdCall && stdCall.error && stdCall.error.message === "paused-by-user", JSON.stringify({ count: Array.isArray(stdPaused) ? stdPaused.length : -1, ids: Array.isArray(stdPaused) ? stdPaused.map((m) => m && m.id) : [], list: !!(stdList && stdList.result && Array.isArray(stdList.result.tools)), call: (stdCall && stdCall.error) || null }));

    // ALM GUI HTTP /mcp 端点 paused-by-user
    const gport = await freePort();
    const gui = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
    guiChild = spawn(process.execPath, [gui, "--port", String(gport), "--data-dir", dd, "--project", join(base, "proj"), "--no-auth"], { stdio: "ignore", windowsHide: true });
    let gReady = false;
    for (let i = 0; i < 30; i++) { const h = await httpGetJson(gport, "/health"); if (h.status === 200) { gReady = true; break; } await sleep(150); }
    const mcpPaused = await httpGetJson(gport, "/mcp", "POST", JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory", arguments: {} } }));
    check("ALM GUI /mcp 暂停期间 tools/call 返回 paused-by-user", gReady === true && mcpPaused.status === 200 && mcpPaused.json && mcpPaused.json.error && mcpPaused.json.error.message === "paused-by-user", JSON.stringify({ ready: gReady, status: mcpPaused.status, err: mcpPaused.json && mcpPaused.json.error }));
    try { guiChild.kill(); } catch {} guiChild = null;

    // 恢复：release + 读回快照继续 + 补发事件 + 端点恢复 + 测试通道恢复
    const beforeResume = q.readAlmTaskEvents(dd, 200);
    const r = await mcp.resumePlugin(dd, id, { home });
    const after = q.listAlmTasks(dd);
    const afterPause = q.readAlmPause(dd);
    const newEvents = q.readAlmTaskEvents(dd, 200).slice(beforeResume.length);
    const replayed = newEvents.filter((e) => e.event === "replayed").length;
    check("resumePlugin 成功联动：ALM 解冻 + 队列 3 条读回处理完成 + 补发 3 条 replayed", r.ok === true && r.resumed === true && r.queueDrained && r.queueDrained.ok === true && r.queueDrained.processed === 3 && afterPause.paused === false && after.paused === false && after.total === 0 && replayed === 3, JSON.stringify({ r: r.ok, qd: r.queueDrained && { p: r.queueDrained.processed, replay: r.queueDrained.replayedCount }, paused: afterPause.paused, total: after.total, replayed }));
    const subPaused2 = await conf.submitMcpTestWithToken({ dataDir: dd, token: tok.testToken, local: true, body: { path: entry.sourceDir, suites: ["manifest"], confirm: true, dryRun: true } });
    check("恢复后测试通道解除 paused-by-user（原未消费票据可提交成功）", subPaused2.status === 200 && subPaused2.body && subPaused2.body.ok === true, JSON.stringify({ s: subPaused2.status, c: subPaused2.body && subPaused2.body.code }));
    const stdAfter = await stdioRpc(dd, join(base, "proj"), [
      [{ jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "tq-test", version: "1.5.13" } } }],
      [{ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory", arguments: {} } }],
    ]);
    const stdAfterCall = Array.isArray(stdAfter) ? stdAfter.find((m) => m && m.id === 5) : null;
    check("恢复后 ALM stdio 端点不再返回 paused-by-user", Array.isArray(stdAfter) && stdAfter.length === 2 && stdAfterCall && !(stdAfterCall.error && stdAfterCall.error.message === "paused-by-user"), JSON.stringify(stdAfterCall || stdAfter));
    await mcp.pausePlugin(dd, id, { home });
    try { q.releaseAlmQueue(dd, { all: true }); } catch {}
  }
} catch (e) {
  console.log("FAIL  异常 :: " + String((e && e.stack) || e).slice(0, 500));
  fail++;
} finally {
  if (guiChild) { try { guiChild.kill(); } catch {} }
  try { q.releaseAlmQueue(dd, { all: true }); } catch {}
  for (const p of cleanups) { try { if (p > 0) process.kill(p); } catch {} }
  try { const reg = mcp.readRegistry(dd); for (const p of Object.values(reg.plugins || {})) { if (p.sourceDir) { try { const f = join(p.sourceDir, "server.pid"); if (existsSync(f)) { const pid = Number(readFileSync(f, "utf8")); if (pid > 0) process.kill(pid); } } catch {} } } } catch {}
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? ("ALM TASK QUEUE FAIL " + fail) : "ALM TASK QUEUE OK");
process.exit(fail ? 1 : 0);
