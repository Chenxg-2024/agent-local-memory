// 1.5.13 R2：GUI 暂停/恢复与无黑框状态机定向测试（临时沙箱，不触碰真实数据）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import net from "node:net";
import http from "node:http";
import { spawnSync } from "node:child_process";
import * as mcp from "../engine/mcp-plugins.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function httpHealth(port) { return new Promise((resolve) => { const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 800 }, (r) => { let t = ""; r.on("data", (c) => t += c); r.on("end", () => resolve({ status: r.statusCode, body: t })); }); req.on("error", () => resolve({ status: 0, body: "" })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "" }); }); }); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

const base = mkdtempSync(join(tmpdir(), "am-mcp-pause-"));
const dd = join(base, "data");
const home = join(base, "home");
const src = join(base, "src");
const port = await freePort();
const id = "mcp-pause-demo";
try {
  write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }), "utf8");
  write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const port=${port}; let tick=Date.now(); setInterval(()=>{tick=Date.now()},50); const srv=http.createServer((req,res)=>{ if(req.method==="GET"&&req.url==="/health"){ res.writeHead(200,{"content-type":"application/json"}); res.end(JSON.stringify({ok:true,plugin:${JSON.stringify(id)},version:"1.0.0",pid:process.pid,port,root:ROOT,ready:true,scheduler:{running:true,heartbeatAt:Date.now()}})); return;} res.writeHead(404); res.end("no"); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid));}catch{}\n`);
  write(join(src, "scripts", "stop.mjs"), `import { readFileSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const f=ROOT + "/server.pid"; let pid=0; try{pid=Number(readFileSync(f,"utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(f))unlinkSync(f)}catch{} process.exit(0);\n`);
  const manifest = {
    schema: 1, id, name: id, version: "1.0.0", transport: "remote",
    url: `http://127.0.0.1:${port}/mcp`,
    health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: id } },
    lifecycle: { start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 7000 }, stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 5000 } },
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output"],
  };
  write(join(src, "mcp-plugin.json"), JSON.stringify(manifest, null, 2));
  check("Core 导出 pausePlugin/resumePlugin", typeof mcp.pausePlugin === "function" && typeof mcp.resumePlugin === "function");
  const ins = await mcp.installPlugin(dd, src, { profile: "local", home, agents: [], confirmed: true, runInstaller: false, autostart: false });
  check("fixture 安装成功", ins.ok === true, String(ins.error || ""));
  if (ins.ok) {
    await mcp.setAutostart(dd, id, true);
    const st = await mcp.startPlugin(dd, id, { home });
    check("启动成功", st.ok === true && st.running === true, String(st.error || ""));
    const p = await mcp.pausePlugin(dd, id, { home });
    await sleep(400);
    const reg1 = mcp.readRegistry(dd).plugins[id];
    const h1 = await httpHealth(port);
    check("暂停成功写入 paused 意图并停止本方进程", p.ok === true && reg1.pausedByUser === true && h1.status === 0 && !pidAlive(Number(st.pid || 0)), JSON.stringify({ p, paused: reg1.pausedByUser, status: h1.status }));
    const blocked = await mcp.startPlugin(dd, id, { home });
    check("暂停态普通 start 被拒绝且不拉起", blocked.ok === false && blocked.code === "paused-by-user", JSON.stringify(blocked).slice(0, 180));
    const g = await mcp.guardianTick(dd, { home, probeTimeoutMs: 500 });
    check("暂停态 Guardian 不拉起", Array.isArray(g.restarted) && g.restarted.length === 0, JSON.stringify(g).slice(0, 180));
    const r = await mcp.resumePlugin(dd, id, { home });
    await sleep(300);
    const reg2 = mcp.readRegistry(dd).plugins[id];
    const h2 = await httpHealth(port);
    check("恢复成功清除暂停并恢复健康", r.ok === true && reg2.pausedByUser === false && h2.status === 200, JSON.stringify({ r: r.ok, paused: reg2.pausedByUser, status: h2.status, err: r.error || "" }));
    const p2 = await mcp.pausePlugin(dd, id, { home });
    await sleep(300);
    chk: {
      const h3 = await httpHealth(port);
      check("再次暂停可停止", p2.ok === true && h3.status === 0, JSON.stringify({ p2: p2.ok, status: h3.status }));
    }
  }
} finally {
  try { await mcp.pausePlugin(dd, id, { home }); } catch {}
  try { spawnSync(process.execPath, [join(src, "scripts", "stop.mjs")], { timeout: 3000, windowsHide: true }); } catch {}
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? ("MCP PAUSE RESUME FAIL " + fail) : "MCP PAUSE RESUME OK");
process.exit(fail ? 1 : 0);
