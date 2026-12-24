// 1.5.13 R2：测试通道沙箱套件执行器定向测试（health/identity/protocol/pause-resume；临时沙箱，不触碰真实数据）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import * as conf from "../engine/mcp-conformance.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpHealth(port) { return new Promise((resolve) => { const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 700 }, (r) => { let t = ""; r.on("data", (c) => t += c); r.on("end", () => resolve({ status: r.statusCode, text: t })); }); req.on("error", () => resolve({ status: 0, text: "" })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, text: "" }); }); }); }
const countSandboxDirs = () => { try { return readdirSync(tmpdir()).filter((n) => n.startsWith("alm-mcp-sandbox-")).length; } catch { return 0; } };

function makeFixture(base, id, port, opts = {}) {
  const mode = opts.mode || "native";
  const src = join(base, "src-" + id);
  const queue = mode === "stopOnly";
  const badNonce = opts.badNonce === true;
  const readyFalse = opts.readyFalse === true;
  const failStart = opts.failStart === true;
  const nonceExpr = badNonce ? '"0".repeat(64)' : `createHash("sha256").update(nonce + ":" + ID + ":" + VERSION + ":" + process.pid + ":" + port).digest("hex")`;
  write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port, note: "fixture" }), "utf8");
  write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { readFileSync, writeFileSync } from "node:fs"; import { createHash } from "node:crypto"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; import { env as processEnv } from "node:process"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); let port=0; try{port=Number(JSON.parse(readFileSync(ROOT+"/config.json","utf8")).mcpPort)}catch{} const ID=${JSON.stringify(id)}; const VERSION="1.0.0"; const nonce=String(processEnv.ALM_MCP_NONCE||""); const nonceHash=()=>${nonceExpr}; let paused=false; const srv=http.createServer((req,res)=>{ const send=(code,obj)=>{ res.writeHead(code,{"content-type":"application/json"}); res.end(JSON.stringify(obj)); }; let u; try{u=new URL(req.url,"http://127.0.0.1")}catch{u={pathname:"/"}}; if(req.method==="GET"&&u.pathname==="/health"){ send(200,{ok:true,plugin:ID,version:VERSION,pid:process.pid,port,root:ROOT,ready:${readyFalse ? "false" : "true"},scheduler:{running:true,heartbeatAt:Date.now()},state:${readyFalse ? '"running"' : 'paused?"paused":"running"'},paused,nonceHash:nonceHash()}); return; } if(req.method==="GET"&&u.pathname==="/__pause"){ paused=true; send(200,{ok:true,state:"paused"}); return; } if(req.method==="GET"&&u.pathname==="/__resume"){ paused=false; send(200,{ok:true,state:"running"}); return; } if(req.method==="POST"&&u.pathname==="/mcp"){ let raw=""; req.on("data",(c)=>{ if(raw.length<65536) raw+=String(c); }); req.on("end",()=>{ let msg={}; try{msg=JSON.parse(raw)}catch{}; if(paused){ send(200,{jsonrpc:"2.0",id:msg.id===undefined?null:msg.id,error:{code:-32000,message:"paused-by-user"}}); return; } if(msg.method==="initialize"){ send(200,{jsonrpc:"2.0",id:msg.id,result:{protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:ID,version:VERSION}}}); return; } if(msg.method==="tools/list"){ send(200,{jsonrpc:"2.0",id:msg.id,result:{tools:[{name:"echo",description:"echo",inputSchema:{type:"object",properties:{text:{type:"string"}}}}]}}); return; } send(200,{jsonrpc:"2.0",id:msg.id===undefined?null:msg.id,error:{code:-32601,message:"method not found"}}); }); return; } send(404,{ok:false}); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid))}catch{}\n`);
  const httpScript = (path) => `import http from "node:http"; import { readFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); let port=0; try{port=Number(JSON.parse(readFileSync(ROOT+"/config.json","utf8")).mcpPort)}catch{} const r=http.get({host:"127.0.0.1",port,path:"${path}",timeout:2500},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy()}catch{} process.exit(1)});\n`;
  write(join(src, "scripts", "pause.mjs"), httpScript("/__pause"));
  write(join(src, "scripts", "resume.mjs"), httpScript("/__resume"));
  write(join(src, "scripts", "stop.mjs"), `import { readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); ${queue ? 'try{mkdirSync(ROOT+"/output",{recursive:true}); writeFileSync(ROOT+"/output/queue.json", JSON.stringify({version:1,tasks:[]}), "utf8");}catch{}' : ""} let pid=0; try{pid=Number(readFileSync(ROOT+"/server.pid","utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(ROOT+"/server.pid")) unlinkSync(ROOT+"/server.pid")}catch{} process.exit(0);\n`);
  const startRel = failStart ? "scripts/missing-start.mjs" : "scripts/server.mjs";
  if (failStart) write(join(src, startRel), "process.exit(1);\n");
  const lc = {
    start: { command: process.execPath, args: [startRel], cwd: ".", timeoutMs: 5000, sha256: sha256File(join(src, startRel)) },
    stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 4000, sha256: sha256File(join(src, "scripts", "stop.mjs")) },
  };
  const manifest = {
    schema: 1, id, name: id, version: "1.0.0", transport: "remote",
    url: `http://127.0.0.1:${port}/mcp`,
    health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: id } },
    lifecycle: lc,
    timeouts: { startMs: 5000, healthMs: 3000, toolTimeoutMs: 3000, stopGraceMs: 2000 },
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output"],
  };
  if (mode === "native") {
    lc.pause = { command: process.execPath, args: ["scripts/pause.mjs"], cwd: ".", timeoutMs: 3500, sha256: sha256File(join(src, "scripts", "pause.mjs")) };
    lc.resume = { command: process.execPath, args: ["scripts/resume.mjs"], cwd: ".", timeoutMs: 3500, sha256: sha256File(join(src, "scripts", "resume.mjs")) };
    manifest.pauseMode = "native";
    manifest.pauseLevel = "B";
    manifest.identity = { mode: "nonce" };
    manifest.capabilities = { protocolVersions: ["2024-11-05"], tools: ["echo"] };
  } else if (mode === "stopOnly") {
    manifest.pauseMode = "stop-only";
    manifest.pauseLevel = "A";
    manifest.identity = { mode: "nonce" };
    manifest.queue = { persistence: { path: "output/queue.json", format: "json" } };
    manifest.capabilities = { protocolVersions: ["2024-11-05"], tools: ["echo"] };
  }
  write(join(src, "mcp-plugin.json"), JSON.stringify(manifest, null, 2));
  return { src, port };
}

const base = mkdtempSync(join(tmpdir(), "am-sbx-suite-"));
try {
  const dirsBefore = countSandboxDirs();
  // ---------- 1. native v1.4：六套件全部真实沙箱通过 ----------
  const pN = await freePort();
  const nat = makeFixture(base, "mcp-sbx-native", pN, { mode: "native" });
  const r = await conf.runMcpTest({ dataDir: join(base, "data"), path: nat.src, suites: ["manifest", "error-envelope", "health", "identity", "protocol", "pause-resume"], confirm: true, dryRun: true });
  const suite = (res, n) => res.suites.find((s) => s.name === n);
  const checkOf = (s, n) => (s && Array.isArray(s.checks) ? s.checks.find((c) => c.name === n) : null);
  check("native 运行态四套件真实沙箱全过（manifest/error-envelope 静态通过）", r.ok === true && r.blockers.length === 0 && r.suites.length === 6 && r.suites.every((s) => s.ok === true && s.status === "passed"), JSON.stringify({ ok: r.ok, suites: r.suites.map((s) => s.name + ":" + s.status + (s.blockers && s.blockers.length ? ":" + s.blockers[0].code : "")), blockers: r.blockers.slice(0, 3) }));
  const idS = suite(r, "identity");
  const hS = suite(r, "health");
  const pS = suite(r, "protocol");
  const prS = suite(r, "pause-resume");
  check("identity 套件：nonceHash 挑战匹配（响应值不落报告）", checkOf(idS, "nonceHash") && checkOf(idS, "nonceHash").ok === true && checkOf(idS, "nonceHash").detail === "match" && checkOf(idS, "pid-owned") && checkOf(idS, "pid-owned").ok === true && checkOf(idS, "root").ok === true && checkOf(idS, "plugin").ok === true, JSON.stringify(idS && idS.checks));
  check("health 套件：必需字段/ready/expectBody 深比较通过", checkOf(hS, "sandbox-started") && checkOf(hS, "required-fields").ok === true && checkOf(hS, "ready").ok === true && checkOf(hS, "expectBody").ok === true && hS.blockers.length === 0, JSON.stringify(hS && hS.checks.map((c) => c.name + ":" + c.ok)));
  check("protocol 套件：initialize 协商 2024-11-05 + tools/list schema 合法（不调用 tools/call）", pS && pS.ok === true && checkOf(pS, "protocol-version").ok === true && checkOf(pS, "protocol-version").detail === "2024-11-05" && checkOf(pS, "tools-list").ok === true && checkOf(pS, "tools-schema").ok === true && checkOf(pS, "tools-nonempty").detail === "count=1", JSON.stringify(pS && pS.checks));
  const prNames = ["pause-script-exit", "paused-health", "paused-pid-kept", "paused-nonce", "resume-script-exit", "resumed-health", "resumed-pid-kept", "resumed-nonce"];
  check("pause-resume 套件：native pause 保持进程/端口并进 state=paused，resume 回 running 且 pid 不变", prS && prS.ok === true && prS.blockers.length === 0 && prNames.every((n) => checkOf(prS, n) && checkOf(prS, n).ok === true) && checkOf(prS, "paused-pid-kept").detail === "same-pid" && checkOf(prS, "resumed-pid-kept").detail === "same-pid", JSON.stringify(prS && { ok: prS.ok, checks: prS.checks, blockers: prS.blockers }));
  check("沙箱证据：临时目录/随机端口/临时 dataDir/nonce 注入/公式预算/已清理", r.sandbox && r.sandbox.ephemeral === true && r.sandbox.randomPort === true && r.sandbox.isolatedDataDir === true && r.sandbox.nonceInjected === true && r.sandbox.cleaned === true && r.sandbox.budgetMs === 60000 && r.sandbox.elapsedMs > 0, JSON.stringify(r.sandbox));
  const repText = JSON.stringify(r);
  check("报告脱敏：不含 64 位 hex nonce/nonceHash、不含沙箱临时路径与 ALM_MCP_NONCE 原文", !/[a-f0-9]{64}/.test(repText) && !repText.includes("alm-mcp-sandbox-") && !repText.includes("ALM_MCP_NONCE") && !repText.includes(nat.src) && repText.includes("nonceHash"), JSON.stringify({ has64hex: /[a-f0-9]{64}/.test(repText), hasTmp: repText.includes("alm-mcp-sandbox-") }));
  check("沙箱结束不残留临时目录、原插件端口未被占用（随机端口隔离）", countSandboxDirs() === dirsBefore && (await httpHealth(pN)).status === 0, JSON.stringify({ before: dirsBefore, after: countSandboxDirs(), origHealth: (await httpHealth(pN)).status }));

  // ---------- 2. stop-only v1.4：队列持久化 + 停止/重新启动 ----------
  const pS2 = await freePort();
  const so = makeFixture(base, "mcp-sbx-stopo", pS2, { mode: "stopOnly" });
  const r2 = await conf.runMcpTest({ dataDir: join(base, "data"), path: so.src, profile: "local", suites: ["manifest", "health", "identity", "protocol", "pause-resume"], confirm: true, dryRun: true });
  const pr2 = r2.suites.find((s) => s.name === "pause-resume");
  check("stop-only 五套件沙箱全过（含队列持久化与重新启动身份校验）", r2.ok === true && r2.blockers.length === 0 && r2.suites.every((s) => s.ok === true) && pr2 && pr2.ok === true && ["pause-stop-exit", "pause-health-gone", "queue-persisted", "resume-started", "resumed-plugin", "resumed-root", "resumed-pid-owned", "resumed-nonceHash"].every((n) => { const c = pr2.checks.find((x) => x.name === n); return c && c.ok === true; }), JSON.stringify({ ok: r2.ok, blockers: r2.blockers.slice(0, 3), checks: pr2 && pr2.checks, pblockers: pr2 && pr2.blockers }));
  check("stop-only 报告脱敏且沙箱清理", !/[a-f0-9]{64}/.test(JSON.stringify(r2)) && r2.sandbox && r2.sandbox.cleaned === true && countSandboxDirs() === dirsBefore);

  // ---------- 3. legacy 0.10.x：豁免队列只 warning，停止/启动由沙箱执行 ----------
  const pL = await freePort();
  const leg = makeFixture(base, "mcp-sbx-legacy", pL, { mode: "legacy" });
  const r3 = await conf.runMcpTest({ dataDir: join(base, "data"), path: leg.src, legacy: true, suites: ["manifest", "health", "pause-resume"], confirm: true, dryRun: true });
  const pr3 = r3.suites.find((s) => s.name === "pause-resume");
  const h3 = r3.suites.find((s) => s.name === "health");
  check("legacy 沙箱：manifest 豁免 warning + 队列豁免 warning + 停止/恢复通过", r3.ok === true && r3.warnings.some((w) => w.code === "legacy-v14-exempt") && r3.warnings.some((w) => w.code === "legacy-queue-exempt") && h3 && h3.ok === true && h3.checks.some((c) => c.name === "legacy-soft" && c.ok) && pr3 && pr3.ok === true && ["pause-stop-exit", "pause-health-gone", "resume-started"].every((n) => { const c = pr3.checks.find((x) => x.name === n); return c && c.ok; }) && r3.sandbox.cleaned === true, JSON.stringify({ ok: r3.ok, warnings: r3.warnings.map((w) => w.code), blockers: r3.blockers.slice(0, 2), pr: pr3 && pr3.checks.map((c) => c.name + ":" + c.ok) }));

  // ---------- 4. 负例：nonce 错配 / ready=false / 启动失败 ----------
  const pB = await freePort();
  const bad = makeFixture(base, "mcp-sbx-badnonce", pB, { mode: "native", badNonce: true });
  const r4 = await conf.runMcpTest({ dataDir: join(base, "data"), path: bad.src, suites: ["health", "identity"], confirm: true, dryRun: true });
  const id4 = r4.suites.find((s) => s.name === "identity");
  check("沙箱负例：nonceHash 错配 → identity failed blocker nonce-mismatch 且不伪造通过", r4.ok === false && r4.blockers.some((b) => b.code === "nonce-mismatch") && id4 && id4.ok === false && id4.status === "failed" && r4.suites.find((s) => s.name === "health").ok === true, JSON.stringify({ ok: r4.ok, blockers: r4.blockers.map((b) => b.code) }));

  const pR = await freePort();
  const rf = makeFixture(base, "mcp-sbx-readyfalse", pR, { mode: "native", readyFalse: true });
  const r5 = await conf.runMcpTest({ dataDir: join(base, "data"), path: rf.src, suites: ["health"], confirm: true, dryRun: true });
  const h5 = r5.suites.find((s) => s.name === "health");
  check("沙箱负例：ready=false → health failed blocker ready-false", r5.ok === false && r5.blockers.some((b) => b.code === "ready-false") && h5 && h5.ok === false && h5.checks.some((c) => c.name === "ready" && c.ok === false), JSON.stringify({ ok: r5.ok, blockers: r5.blockers.map((b) => b.code) }));

  const pF = await freePort();
  const fsx = makeFixture(base, "mcp-sbx-failstart", pF, { mode: "native", failStart: true });
  const t0 = Date.now();
  const r6 = await conf.runMcpTest({ dataDir: join(base, "data"), path: fsx.src, suites: ["health", "protocol"], confirm: true, dryRun: true });
  const ms6 = Date.now() - t0;
  check("沙箱负例：start 失败快速返回 sandbox-start-failed（不残留、不伪造通过）", r6.ok === false && r6.blockers.length >= 1 && r6.blockers.every((b) => b.code === "sandbox-start-failed") && r6.suites.every((s) => s.ok === false && s.blockers.some((b) => b.code === "sandbox-start-failed")) && r6.sandbox && r6.sandbox.cleaned === true && ms6 < 4500 && countSandboxDirs() === dirsBefore, JSON.stringify({ ok: r6.ok, blockers: r6.blockers.map((b) => b.code), ms: ms6, cleaned: r6.sandbox && r6.sandbox.cleaned }));
} catch (e) {
  console.log("FAIL  异常 :: " + String((e && e.stack) || e).slice(0, 500));
  fail++;
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? ("MCP SANDBOX SUITES FAIL " + fail) : "MCP SANDBOX SUITES OK");
process.exit(fail ? 1 : 0);
