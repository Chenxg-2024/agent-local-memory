// 1.5.13 R2：Rust 生命周期执行器（命名 Job 持久/进程树终止/审计/互斥/超时）+ Core 接线定向测试。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as mcp from "../engine/mcp-plugins.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const EXE = fileURLToPath(new URL("../tools/alm-gateway/alm-lifecycle.exe", import.meta.url));
const hasExe = existsSync(EXE);
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpHealth(port) { return new Promise((resolve) => { const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 800 }, (r) => { let t = ""; r.on("data", (c) => t += c); r.on("end", () => resolve({ status: r.statusCode, body: t })); }); req.on("error", () => resolve({ status: 0, body: "" })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "" }); }); }); }

const base = mkdtempSync(join(tmpdir(), "am-life-exe-"));
const dd = join(base, "data");
const tmpReqDir = join(dd, "tmp");
mkdirSync(tmpReqDir, { recursive: true });
let reqSeq = 0;
function callHelper(mode, fields, waitMs = 9000) {
  const req = join(tmpReqDir, "h-" + (++reqSeq) + ".req");
  writeFileSync(req, Buffer.from([mode, ...fields].join("\0"), "utf8"));
  try {
    const r = spawnSync(EXE, ["exec", req], { windowsHide: true, encoding: "utf8", timeout: waitMs });
    return { code: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
  } finally { try { rmSync(req, { force: true }); } catch {} }
}
function callHelperAsync(mode, fields, waitMs = 9000) {
  return new Promise((resolve) => {
    const req = join(tmpReqDir, "ha-" + (++reqSeq) + ".req");
    writeFileSync(req, Buffer.from([mode, ...fields].join("\0"), "utf8"));
    const t0 = Date.now();
    const c = spawn(EXE, ["exec", req], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += String(d); });
    c.stderr.on("data", (d) => { err += String(d); });
    const timer = setTimeout(() => { try { c.kill(); } catch {} }, waitMs);
    c.on("exit", (code) => { clearTimeout(timer); try { rmSync(req, { force: true }); } catch {} resolve({ code, stdout: out, stderr: err, ms: Date.now() - t0 }); });
  });
}
function callHelperSpawn(fields, waitMs = 9000) {
  return new Promise((resolve) => {
    const req = join(tmpReqDir, "sp-" + (++reqSeq) + ".req");
    writeFileSync(req, Buffer.from(["spawn", ...fields].join("\0"), "utf8"));
    const c = spawn(EXE, ["exec", req], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", done = false;
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); try { rmSync(req, { force: true }); } catch {} resolve({ code, stdout: out, stderr: err }); };
    c.stdout.on("data", (d) => {
      out += String(d);
      const pid = Number(String(out).trim().split(/\s+/)[0]) || 0;
      if (pid > 0) { try { c.unref(); c.stdout.destroy(); c.stderr.destroy(); } catch {} finish(0); }
    });
    c.stderr.on("data", (d) => { err += String(d); });
    c.on("exit", (code) => finish(code === null ? -1 : code));
    const timer = setTimeout(() => { try { c.kill(); } catch {} finish(-1); }, waitMs);
  });
}
const auditFile = join(dd, "lifecycle-audit.jsonl");
const readAudit = () => existsSync(auditFile) ? readFileSync(auditFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
let external = null;
let cleanupPids = [];
try {
  check("alm-lifecycle.exe 存在", hasExe, EXE);
  if (hasExe) {
    // ---------- A. helper 协议：spawn 树 → tree → terminate → 外部进程不受影响 ----------
    const scripts = join(base, "scripts");
    write(join(scripts, "leaf.mjs"), `setInterval(() => {}, 1000);\n`);
    write(join(scripts, "tree.mjs"), `import { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nconst [leaf, pidFile] = process.argv.slice(2);\nconst c = spawn(process.execPath, [leaf], { stdio: "ignore", windowsHide: true });\nsetTimeout(() => { try { writeFileSync(pidFile, JSON.stringify({ parent: process.pid, child: c.pid })); } catch {} }, 200);\nsetInterval(() => {}, 1000);\n`);
    const pidFile = join(base, "tree-pids.json");
    const lock = "tree-" + Date.now().toString(36);
    const sp = await callHelperSpawn([lock, scripts, "9000", process.execPath, join(scripts, "tree.mjs"), join(scripts, "leaf.mjs"), pidFile]);
    const parentPid = Number(String(sp.stdout || "").trim().split(/\s+/)[0]) || 0;
    // 1.6.0 修复轮 F9：pidFile 由子进程 writeFileSync 写入，existsSync 可能先于内容落盘可见（Windows 偶发读到空文件 → JSON.parse 异常）；
    // 改为轮询直到可解析（最多 3s），避免并发/IO 负载下偶发 Unexpected end of JSON input。
    let tpid = { parent: 0, child: 0 };
    for (let i = 0; i < 30; i++) {
      if (existsSync(pidFile)) {
        try {
          tpid = JSON.parse(readFileSync(pidFile, "utf8"));
          break;
        } catch {}
      }
      await sleep(100);
    }
    cleanupPids.push(parentPid, tpid.parent, tpid.child);
    check("spawn 返回 pid 且进程树存活", sp.code === 0 && parentPid > 0 && pidAlive(parentPid), JSON.stringify({ code: sp.code, parentPid, stderr: sp.stderr.slice(0, 80) }));
    check("spawn 后再派生后裔进程", tpid.parent === parentPid && tpid.child > 0 && pidAlive(tpid.child), JSON.stringify(tpid));
    external = spawn(process.execPath, [join(scripts, "leaf.mjs")], { stdio: "ignore", windowsHide: true });
    await sleep(150);
    const tr = callHelper("tree", [lock]);
    let tree = { pids: [] };
    try { tree = JSON.parse(String(tr.stdout || "").trim()); } catch {}
    check("命名 Job 跨 helper 调用可枚举进程树含父子", tr.code === 0 && tree.pids.includes(parentPid) && tree.pids.includes(tpid.child), JSON.stringify({ code: tr.code, pids: tree.pids, want: tpid, stderr: tr.stderr.slice(0, 80) }));
    const tm = callHelper("terminate", [lock]);
    let term = { pids: [] };
    try { term = JSON.parse(String(tm.stdout || "").trim()); } catch {}
    await sleep(350);
    check("terminate 终止 Job 进程树（父+子+派生的孙? 至少父子）", tm.code === 0 && term.pids.includes(parentPid) && term.pids.includes(tpid.child) && !pidAlive(parentPid) && !pidAlive(tpid.child), JSON.stringify({ code: tm.code, pids: term.pids, parentAlive: pidAlive(parentPid), childAlive: pidAlive(tpid.child) }));
    check("Job 外外部进程不受影响", external && external.pid && pidAlive(external.pid), String(external && external.pid));
    const tr2 = callHelper("tree", [lock]);
    let tree2 = { pids: [] };
    try { tree2 = JSON.parse(String(tr2.stdout || "").trim()); } catch {}
    check("terminate 后 Job 已无存活进程", tr2.code === 0 && tree2.pids.length === 0, JSON.stringify(tree2));
    try { external.kill(); } catch {}
    external = null;

    // ---------- B. 互斥：同一 lock 并发 run 串行 ----------
    const mlock = "mutex-" + Date.now().toString(36);
    const a = callHelperAsync("run", [mlock, scripts, "4000", process.execPath, "-e", "setTimeout(() => {}, 700)"]);
    await sleep(120);
    const b = callHelperAsync("run", [mlock, scripts, "4000", process.execPath, "-e", "setTimeout(() => {}, 150)"]);
    const [ra, rb] = await Promise.all([a, b]);
    check("OS 命名互斥量串行化同插件生命周期", ra.code === 0 && rb.code === 0 && rb.ms >= 450, JSON.stringify({ a: { code: ra.code, ms: ra.ms }, b: { code: rb.code, ms: rb.ms } }));

    // ---------- C. run 超时：TerminateJobObject + exit 124 + 审计 timeout ----------
    const tlock = "timeout-" + Date.now().toString(36);
    const to = callHelper("run", [tlock, scripts, "650", process.execPath, "-e", "setTimeout(() => {}, 6000)"], 9000);
    check("run 超时返回 124 且报 timeout", to.code === 124 && /timeout/.test(to.stderr), JSON.stringify({ code: to.code, stderr: to.stderr.slice(0, 80) }));
    const audits = readAudit();
    check("生命周期审计含 spawn/tree/terminate/timeout 与后裔 pid", audits.some((x) => x.op === "spawn" && x.pid === parentPid) && audits.some((x) => x.op === "tree") && audits.some((x) => x.op === "terminate" && Array.isArray(x.pids) && x.pids.includes(tpid.child)) && audits.some((x) => x.op === "run" && x.exit === 124 && x.note === "timeout"), JSON.stringify({ n: audits.length, ops: [...new Set(audits.map((x) => x.op))] }));

    // ---------- D. Core 接线：startPlugin→Rust spawn→命名 Job；pause 终止残留自身后裔，外部进程存活 ----------
    const home = join(base, "home");
    const src = join(base, "src");
    const port = await freePort();
    const id = "mcp-job-demo";
    write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
    write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }), "utf8");
    write(join(src, "scripts", "child.mjs"), `setInterval(() => {}, 1000);\n`);
    write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const port=${port}; const c=spawn(process.execPath,[ROOT+"/scripts/child.mjs"],{stdio:"ignore",windowsHide:true,detached:true}); c.unref(); try{writeFileSync(ROOT+"/child.pid",String(c.pid));}catch{} const srv=http.createServer((req,res)=>{ if(req.method==="GET"&&req.url==="/health"){ res.writeHead(200,{"content-type":"application/json"}); res.end(JSON.stringify({ok:true,plugin:${JSON.stringify(id)},version:"1.0.0",pid:process.pid,port,root:ROOT,ready:true,scheduler:{running:true,heartbeatAt:Date.now()}})); return;} res.writeHead(404); res.end("no"); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid));}catch{}\n`);
    write(join(src, "scripts", "stop.mjs"), `import { readFileSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const f=ROOT + "/server.pid"; let pid=0; try{pid=Number(readFileSync(f,"utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(f))unlinkSync(f)}catch{} process.exit(0);\n`);
    write(join(src, "mcp-plugin.json"), JSON.stringify({
      schema: 1, id, name: id, version: "1.0.0", transport: "remote",
      url: `http://127.0.0.1:${port}/mcp`,
      health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: id } },
      lifecycle: { start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 7000 }, stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 5000 } },
      agents: [], autostartDefault: false, runtimePaths: ["config.json", "output"],
    }, null, 2));
    const ins = await mcp.installPlugin(dd, src, { profile: "local", home, agents: [], confirmed: true, runInstaller: false, autostart: false });
    check("Core fixture 安装成功", ins.ok === true, String(ins.error || ""));
    if (ins.ok) {
      await mcp.setAutostart(dd, id, true);
      const st = await mcp.startPlugin(dd, id, { home });
      const entry = mcp.readRegistry(dd).plugins[id];
      const childPid = existsSync(join(entry.sourceDir, "child.pid")) ? Number(readFileSync(join(entry.sourceDir, "child.pid"), "utf8")) : 0;
      cleanupPids.push(Number(st.pid || 0), childPid);
      check("Core start 走 Rust spawn 且插件父子进程存活", st.ok === true && st.running === true && pidAlive(Number(st.pid || 0)) && childPid > 0 && pidAlive(childPid), JSON.stringify({ ok: st.ok, pid: st.pid, childPid, err: st.error || "" }));
      const ct = await mcp.rustLifecycleTree(entry, dd);
      let pidNames = [];
      try {
        const tl = spawnSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 5000 }).stdout || "";
        const want = new Set([...(ct.pids || []), Number(st.pid), childPid]);
        for (const line of tl.split(/\r?\n/)) { const cols = line.split('","').map((s) => s.replace(/^"|"$/g, "")); const p = Number(cols[1]); if (want.has(p)) pidNames.push({ pid: p, name: cols[0] }); }
      } catch {}
      check("Core rustLifecycleTree 枚举 Job 内父子进程", ct.ok === true && ct.pids.includes(Number(st.pid)) && ct.pids.includes(childPid), JSON.stringify({ ...ct, testPid: process.pid, childPid, stPid: st.pid, pidNames }));
      const ext2 = spawn(process.execPath, [join(scripts, "leaf.mjs")], { stdio: "ignore", windowsHide: true });
      external = ext2;
      await sleep(150);
      const pp = await mcp.pausePlugin(dd, id, { home });
      await sleep(450);
      const h = await httpHealth(port);
      check("Core pause 终止父+残留后裔且 health 关闭", pp.ok === true && pp.paused === true && h.status === 0 && !pidAlive(Number(st.pid || 0)) && !pidAlive(childPid), JSON.stringify({ ok: pp.ok, paused: pp.paused, terminatedByJob: pp.terminatedByJob, terminatedPids: pp.terminatedPids, status: h.status, parentAlive: pidAlive(Number(st.pid || 0)), childAlive: pidAlive(childPid) }));
      check("Core pause 清理残留后裔并记录 terminatedByJob", Array.isArray(pp.terminatedPids) && pp.terminatedPids.includes(childPid), JSON.stringify({ pp, auditsTail: readAudit().slice(-6) }));
      check("Core pause 不触碰 Job 外外部进程", ext2.pid && pidAlive(ext2.pid), String(ext2.pid));
      try { ext2.kill(); } catch {}
      external = null;
      const ct2 = await mcp.rustLifecycleTree(entry, dd);
      check("Core pause 后命名 Job 无存活进程", ct2.ok === true && ct2.pids.length === 0, JSON.stringify(ct2));
      const audits2 = readAudit();
      check("Core 生命周期审计含新 spawn 与 terminate", audits2.some((x) => x.op === "spawn" && x.pid === Number(st.pid)) && audits2.some((x) => x.op === "terminate" && Array.isArray(x.pids) && x.pids.includes(childPid)), JSON.stringify({ n: audits2.length }));
    }
  }
} catch (e) {
  console.log("FAIL  异常 :: " + String((e && e.stack) || e).slice(0, 400));
  fail++;
} finally {
  try { if (external) external.kill(); } catch {}
  for (const p of cleanupPids) { try { if (p > 0) process.kill(p); } catch {} }
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? ("MCP LIFECYCLE EXECUTOR FAIL " + fail) : "MCP LIFECYCLE EXECUTOR OK");
process.exit(fail ? 1 : 0);
