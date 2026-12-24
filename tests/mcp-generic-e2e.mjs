// v1.5.1：非 plugin-glm 合成插件的通用全生命周期 E2E（install→start→pause→resume→stop→upgrade→rollback→uninstall；installer 执行、sha 校验、runtimePaths 保留、lock 临时文件排除）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, cpSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import http from "node:http";
import * as mcp from "../engine/mcp-plugins.mjs";
import * as adm from "../engine/mcp-admission.mjs";
import { computeTreeHash, validateManifestFull } from "../engine/mcp-manifest-v14.mjs";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
function cliRun(args, opts = {}) {
  const r = spawnSync(process.execPath, [join(ROOT, "engine", "cli.mjs"), ...args], { encoding: "utf8", timeout: opts.timeout || 60000, windowsHide: true });
  let json = null;
  try { json = JSON.parse(String(r.stdout || "")); } catch {}
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), json };
}

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const shaFile = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const health = (port) => new Promise((resolve) => { const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 900 }, (r) => { let t = ""; r.on("data", (c) => t += c); r.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: r.statusCode, json: j }); }); }); req.on("error", () => resolve({ status: 0, json: null })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, json: null }); }); });

function makeFixture(base, id, port, version, marker) {
  const src = join(base, "src-" + id + "-" + version);
  write(join(src, "package.json"), JSON.stringify({ name: id, version, description: "generic fixture" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }), "utf8");
  write(join(src, "scripts", "server.mjs"), `import http from "node:http"; import { writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); const port=${port}; const ID=${JSON.stringify(id)}; const VERSION=${JSON.stringify(version)}; let paused=false; setInterval(()=>{},100); const srv=http.createServer((req,res)=>{ const json=(c,o)=>{res.writeHead(c,{"content-type":"application/json"});res.end(JSON.stringify(o));}; if(req.method==="GET"&&req.url==="/health"){ json(200,{ok:true,plugin:ID,version:VERSION,pid:process.pid,port,root:ROOT,ready:true,scheduler:{running:true,heartbeatAt:Date.now()},state:paused?"paused":"running",paused}); return; } if(req.method==="GET"&&req.url==="/__pause"){ paused=true; json(200,{ok:true,state:"paused"}); return; } if(req.method==="GET"&&req.url==="/__resume"){ paused=false; json(200,{ok:true,state:"running"}); return; } json(404,{ok:false}); }); srv.listen(port,"127.0.0.1"); try{writeFileSync(ROOT+"/server.pid",String(process.pid))}catch{}\n`);
  const ctl = (path) => `import http from "node:http"; const r=http.get({host:"127.0.0.1",port:${port},path:"${path}",timeout:3000},(res)=>{res.resume(); process.exit(res.statusCode===200?0:1);}); r.on("error",()=>process.exit(1)); r.on("timeout",()=>{try{r.destroy()}catch{} process.exit(1)});\n`;
  write(join(src, "scripts", "pause.mjs"), ctl("/__pause"));
  write(join(src, "scripts", "resume.mjs"), ctl("/__resume"));
  write(join(src, "scripts", "stop.mjs"), `import { readFileSync, unlinkSync, existsSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); let pid=0; try{pid=Number(readFileSync(ROOT+"/server.pid","utf8"))}catch{} if(pid>0){try{process.kill(pid)}catch{}} try{if(existsSync(ROOT+"/server.pid"))unlinkSync(ROOT+"/server.pid")}catch{} process.exit(0);\n`);
  write(join(src, "scripts", "installer.mjs"), `import { mkdirSync, writeFileSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname, join } from "node:path"; const ROOT=dirname(dirname(fileURLToPath(import.meta.url))); mkdirSync(join(ROOT,"output"),{recursive:true}); writeFileSync(join(ROOT,"output","installer-marker.txt"), ${JSON.stringify(marker + "\n")}, "utf8"); writeFileSync(join(ROOT,"output","installer-argv.json"), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }), "utf8"); process.exit(0);\n`);
  const ref = (n) => shaFile(join(src, "scripts", n));
  const manifest = {
    schema: 1, id, name: id, version, transport: "remote",
    url: `http://127.0.0.1:${port}/mcp`, port,
    health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: id } },
    lifecycle: {
      start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 8000, sha256: ref("server.mjs") },
      stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 5000, sha256: ref("stop.mjs") },
      pause: { command: process.execPath, args: ["scripts/pause.mjs"], cwd: ".", timeoutMs: 5000, sha256: ref("pause.mjs") },
      resume: { command: process.execPath, args: ["scripts/resume.mjs"], cwd: ".", timeoutMs: 5000, sha256: ref("resume.mjs") },
    },
    installer: { command: process.execPath, args: ["scripts/installer.mjs"], cwd: ".", timeoutMs: 30000, sha256: ref("installer.mjs") },
    pauseMode: "native", pauseLevel: "B", identity: { mode: "nonce" },
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output", "server.pid"],
  };
  write(join(src, "mcp-plugin.json"), JSON.stringify(manifest, null, 2));
  return src;
}

const base = mkdtempSync(join(tmpdir(), "am-generic-e2e-"));
const dd = join(base, "data");
const home = join(base, "home");
const cleanups = [];
try {
  const id = "acme-generic";
  const port = await freePort();
  const src1 = makeFixture(base, id, port, "1.0.0", "installer-ran-v1");
  const makeVariant = (vid, mut) => {
    const dir = join(base, "src-" + vid);
    cpSync(src1, dir, { recursive: true });
    const m = JSON.parse(readFileSync(join(src1, "mcp-plugin.json"), "utf8"));
    m.id = vid; m.name = vid; m.health.expectBody = { plugin: vid };
    write(join(dir, "package.json"), JSON.stringify({ name: vid, version: "1.0.0" }, null, 2));
    if (mut) mut(m, dir);
    write(join(dir, "mcp-plugin.json"), JSON.stringify(m, null, 2));
    return dir;
  };
  const ins1 = await mcp.installPlugin(dd, src1, { home, agents: [], confirmed: true });
  const reg1 = mcp.readRegistry(dd).plugins[id];
  const target = join(dd, "mcp-plugins", id);
  check("非 plugin-glm 插件 official 安装成功+installer 执行+自动票据", ins1.ok === true && existsSync(target) && reg1 && reg1.admission && reg1.admission.profile === "official" && reg1.admission.state === "admitted" && String(reg1.admission.admissionBasis) === "standard-compliance" && reg1.installer && reg1.installer.status === 0, JSON.stringify({ ok: ins1.ok, err: ins1.error || "", adm: reg1 && reg1.admission && { p: reg1.admission.profile, s: reg1.admission.state }, inst: reg1 && reg1.installer && reg1.installer.status }));
  check("安装位置固定 mcp-plugins/<id> 且 runtimePaths 带入新装", String(reg1 && reg1.sourceDir).endsWith("mcp-plugins\\" + id) && existsSync(join(target, "config.json")) && readFileSync(join(target, "output", "installer-marker.txt"), "utf8").includes("installer-ran-v1"));
  const treeA = computeTreeHash(target, { runtimePaths: ["config.json", "output", "server.pid"] });
  write(join(target, ".lock.12345.abcd.tmp"), "tmp\n");
  const treeB = computeTreeHash(target, { runtimePaths: ["config.json", "output", "server.pid"] });
  rmSync(join(target, ".lock.12345.abcd.tmp"), { force: true });
  write(join(target, ".lock.evil.tmp"), "x\n");
  const treeC = computeTreeHash(target, { runtimePaths: ["config.json", "output", "server.pid"] });
  rmSync(join(target, ".lock.evil.tmp"), { force: true });
  check("treeHash 仅跳过精确 .lock.<pid>.<rand>.tmp（不跳过任意 .lock.*）", treeA.ok && treeB.treeHash === treeA.treeHash && treeC.treeHash !== treeA.treeHash, JSON.stringify({ a: treeA.treeHash.slice(0, 10), b: treeB.treeHash.slice(0, 10), c: treeC.treeHash.slice(0, 10) }));
  const argvInfo = JSON.parse(readFileSync(join(target, "output", "installer-argv.json"), "utf8"));
  check("R6 installer argv 原样（不追加私有参数）/cwd=受管根", Array.isArray(argvInfo.argv) && argvInfo.argv.length === 0 && argvInfo.cwd.toLowerCase() === target.toLowerCase(), JSON.stringify(argvInfo));

  write(join(target, ".lock.999999.abcd.tmp"), "stale\n");
  write(join(target, ".lock." + process.pid + ".live.tmp"), "live\n");
  write(join(target, "output", "keep-user.txt"), "user\n");
  const st1 = await mcp.startPlugin(dd, id, { home });
  const h1 = await health(port);
  const pid = Number(st1.pid || 0);
  if (pid) cleanups.push(pid);
  check("run-lock：start 后 treeHash 仍等于票据、清理死 pid 残留 tmp、保留活 pid 临时/活锁与用户文件", computeTreeHash(target, { runtimePaths: ["config.json", "output", "server.pid"] }).treeHash === reg1.admission.treeHash && !readdirSync(target).some((n) => n === ".lock.999999.abcd.tmp") && existsSync(join(target, ".lock." + process.pid + ".live.tmp")) && existsSync(join(target, ".lock")) && existsSync(join(target, "output", "keep-user.txt")), JSON.stringify({ ticket: String(reg1.admission.treeHash).slice(0, 10), now: computeTreeHash(target, { runtimePaths: ["config.json", "output", "server.pid"] }).treeHash.slice(0, 10), files: readdirSync(target).filter((n) => /^\.lock/.test(n)) }));
  rmSync(join(target, ".lock." + process.pid + ".live.tmp"), { force: true });
  check("通用插件 start 健康 running", st1.ok === true && h1.status === 200 && h1.json && h1.json.plugin === id && h1.json.state === "running" && Number(h1.json.pid) === pid, JSON.stringify({ ok: st1.ok, err: st1.error || "", hs: h1.status, pid }));
  const p1 = await mcp.pausePlugin(dd, id, { home });
  const h2 = await health(port);
  check("通用插件 native pause：pid/端口保持、health paused", p1.ok === true && p1.paused === true && p1.pauseMode === "native" && pidAlive(pid) && h2.json && h2.json.state === "paused" && Number(h2.json.pid) === pid, JSON.stringify({ ok: p1.ok, err: p1.error || "", state: p1.pauseMode, alive: pidAlive(pid), hs: h2.json && h2.json.state }));
  const r1 = await mcp.resumePlugin(dd, id, { home });
  const h3 = await health(port);
  check("通用插件 resume 保持 pid 并恢复 running", r1.ok === true && r1.resumed === true && pidAlive(pid) && h3.json && h3.json.state === "running" && Number(h3.json.pid) === pid, JSON.stringify({ ok: r1.ok, err: r1.error || "", state: r1.resumeMode || r1.pauseMode, hs: h3.json && h3.json.state }));
  const sp1 = await mcp.stopPlugin(dd, id, { home });
  await sleep(300);
  const h4 = await health(port);
  check("通用插件 stop 释放端口/进程", sp1.ok === true && !pidAlive(pid) && h4.status === 0, JSON.stringify({ ok: sp1.ok, err: sp1.error || "", alive: pidAlive(pid), hs: h4.status }));

  write(join(target, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port, customKeep: "yes" }), "utf8");
  write(join(target, "output", "keep.txt"), "keep\n");
  const src2 = makeFixture(base, id, port, "1.1.0", "installer-ran-v2");
  const up = await mcp.installPlugin(dd, src2, { home, agents: [], confirmed: true, force: true });
  const reg2 = mcp.readRegistry(dd).plugins[id];
  check("通用插件升级默认执行 installer、保留 runtimePaths/config、版本更新", up.ok === true && reg2 && reg2.version === "1.1.0" && reg2.installer && reg2.installer.status === 0 && readFileSync(join(target, "output", "installer-marker.txt"), "utf8").includes("installer-ran-v2") && readFileSync(join(target, "config.json"), "utf8").includes("customKeep") && existsSync(join(target, "output", "keep.txt")), JSON.stringify({ ok: up.ok, err: up.error || "", ver: reg2 && reg2.version, inst: reg2 && reg2.installer && reg2.installer.status, cfg: existsSync(join(target, "config.json")) && readFileSync(join(target, "config.json"), "utf8").includes("customKeep") }));
  const rb = await mcp.rollbackPlugin(dd, id, { home, restoreConfig: true });
  const reg3 = mcp.readRegistry(dd).plugins[id];
  check("通用插件 rollback 回旧版本+保留 config", rb.ok === true && reg3 && reg3.version === "1.0.0" && readFileSync(join(target, "config.json"), "utf8").includes("customKeep"), JSON.stringify({ ok: rb.ok, err: rb.error || "", code: rb.code || "", ver: reg3 && reg3.version }));
  const un = await mcp.uninstallPlugin(dd, id, { home });
  const reg4 = mcp.readRegistry(dd).plugins[id];
  check("通用插件 uninstall/delete 归档不物理删数据", un.ok === true && !reg4 && un.archived && existsSync(un.archived) && existsSync(join(un.archived, "output", "keep.txt")) && !existsSync(target), JSON.stringify({ ok: un.ok, err: un.error || "", archived: !!un.archived, entry: !!reg4 }));

  const srcLegacy = join(base, "src-legacy");
  write(join(srcLegacy, "package.json"), JSON.stringify({ name: "acme-legacy", version: "1.0.0" }, null, 2));
  write(join(srcLegacy, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: await freePort() }), "utf8");
  const lOfficial = await mcp.installPlugin(dd, srcLegacy, { home, agents: [], confirmed: true });
  check("official 缺 v1.4 声明新插件被拒（manifest-invalid，不静默 legacy）", lOfficial.ok === false && String(lOfficial.code || "") === "manifest-invalid", JSON.stringify({ ok: lOfficial.ok, code: lOfficial.code || "", err: lOfficial.error || "" }));
  const lLocal = await mcp.installPlugin(dd, srcLegacy, { home, agents: [], confirmed: true, profile: "local" });
  const lreg = mcp.readRegistry(dd).plugins["acme-legacy"];
  check("显式 --profile local 才允许 legacy_degraded 准入", lLocal.ok === true && lreg && lreg.admission && lreg.admission.profile === "local" && lreg.admission.state === "legacy_degraded" && lreg.admission.carryOverOnly === true, JSON.stringify({ ok: lLocal.ok, err: lLocal.error || "", adm: lreg && lreg.admission && { p: lreg.admission.profile, s: lreg.admission.state } }));
  await mcp.uninstallPlugin(dd, "acme-legacy", { home });

  const shaBad = join(base, "src-badsha");
  mkdirSync(join(shaBad, "scripts"), { recursive: true });
  const m0 = JSON.parse(readFileSync(join(src1, "mcp-plugin.json"), "utf8"));
  m0.installer.sha256 = "0".repeat(64);
  write(join(shaBad, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(shaBad, "scripts", "installer.mjs"), "process.exit(0);\n");
  write(join(shaBad, "mcp-plugin.json"), JSON.stringify(m0, null, 2));
  const badSha = await mcp.installPlugin(dd, shaBad, { home, agents: [], confirmed: true });
  check("declared installer.sha256 与实际文件不符被拒", badSha.ok === false && /installer\.sha256|哈希/.test(String(badSha.error || "")), JSON.stringify({ ok: badSha.ok, err: badSha.error || "" }));

  const psSrc = join(base, "src-ps");
  mkdirSync(join(psSrc, "scripts"), { recursive: true });
  for (const n of ["server.mjs", "stop.mjs", "pause.mjs", "resume.mjs"]) writeFileSync(join(psSrc, "scripts", n), readFileSync(join(src1, "scripts", n)));
  write(join(psSrc, "install.ps1"), "exit 0\n");
  write(join(psSrc, "package.json"), JSON.stringify({ name: "acme-ps-installer", version: "1.0.0" }, null, 2));
  const mps = JSON.parse(readFileSync(join(src1, "mcp-plugin.json"), "utf8"));
  mps.id = "acme-ps-installer"; mps.name = "acme-ps-installer"; mps.health.expectBody = { plugin: "acme-ps-installer" };
  for (const n of ["start", "stop", "pause", "resume"]) mps.lifecycle[n].sha256 = shaFile(join(psSrc, "scripts", mps.lifecycle[n].args[0].split("/").pop()));
  mps.installer = { command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "install.ps1", "-NonInteractive", "-Yes", "-Managed"], cwd: ".", timeoutMs: 180000, sha256: shaFile(join(psSrc, "install.ps1")) };
  write(join(psSrc, "mcp-plugin.json"), JSON.stringify(mps, null, 2));
  const vps = adm.validatePluginStatic(dd, { path: psSrc, profile: "official" });
  check("official 静态校验允许一次性 installer 平台宿主（不再报 shell-wrapper-forbidden）且要求 sha256", vps.ok === true && !(vps.blockers || []).some((b) => b.field === "installer" || String(b.field || "").startsWith("installer.")), JSON.stringify({ ok: vps.ok, blockers: (vps.blockers || []).map((b) => b.code + ":" + b.field) }));
  const l3Local = adm.validatePluginStatic(dd, { path: src1, profile: "local", tier: "L3" });
  check("local 最高 L2：请求 L3 被拒（permission-scope-invalid，不裁剪）", l3Local.ok === false && (l3Local.blockers || []).some((b) => b.code === "permission-scope-invalid"), JSON.stringify({ ok: l3Local.ok, b: (l3Local.blockers || []).map((b) => b.code + ":" + b.field) }));
  const adL3Local = adm.admitPlugin(dd, { path: src1, profile: "local", tier: "L3", confirm: true, confirmL3: true, actor: "user", dryRun: true });
  check("admit local L3 防线拒绝（permission-scope-invalid）", adL3Local.ok === false && adL3Local.code === "permission-scope-invalid", JSON.stringify({ ok: adL3Local.ok, code: adL3Local.code || "", err: adL3Local.error || "" }));
  const srcMinTier = makeVariant("acme-local-mintier", (m) => { m.admission = { minTier: "L3" }; });
  const vMinTier = adm.validatePluginStatic(dd, { path: srcMinTier, profile: "local" });
  const aMinTier = adm.admitPlugin(dd, { path: srcMinTier, profile: "local", confirm: true, dryRun: true, actor: "user" });
  check("R1 local×minTier:L3 validate+admit 反例（permission-scope-invalid）", vMinTier.ok === false && (vMinTier.blockers || []).some((b) => b.code === "permission-scope-invalid" && b.field === "admission.minTier") && aMinTier.ok === false && aMinTier.code === "permission-scope-invalid", JSON.stringify({ v: vMinTier.ok, vb: (vMinTier.blockers || []).map((b) => b.code + ":" + b.field), a: aMinTier.ok, ac: aMinTier.code || "" }));
  const srcSkill = makeVariant("acme-local-skill", (m) => { m.permissions = ["network.loopback", "fs.plugin_root", "skill.manage"]; });
  const vSkill = adm.validatePluginStatic(dd, { path: srcSkill, profile: "local" });
  const aSkill = adm.admitPlugin(dd, { path: srcSkill, profile: "local", confirm: true, dryRun: true, actor: "user" });
  check("R1 local×permissions:skill.manage validate+admit 反例（permission-scope-invalid）", vSkill.ok === false && (vSkill.blockers || []).some((b) => b.code === "permission-scope-invalid" && b.field === "permissions") && aSkill.ok === false && aSkill.code === "permission-scope-invalid", JSON.stringify({ v: vSkill.ok, vb: (vSkill.blockers || []).map((b) => b.code + ":" + b.field), a: aSkill.ok, ac: aSkill.code || "" }));
  const srcAgentsPerm = makeVariant("acme-local-agents", (m) => { m.permissions = ["network.loopback", "fs.plugin_root", "agents.manage"]; });
  const vAgentsPerm = adm.validatePluginStatic(dd, { path: srcAgentsPerm, profile: "local" });
  const aAgentsPerm = adm.admitPlugin(dd, { path: srcAgentsPerm, profile: "local", confirm: true, dryRun: true, actor: "user" });
  check("R1 local×permissions:agents.manage validate+admit 反例（permission-scope-invalid）", vAgentsPerm.ok === false && (vAgentsPerm.blockers || []).some((b) => b.code === "permission-scope-invalid" && b.field === "permissions") && aAgentsPerm.ok === false && aAgentsPerm.code === "permission-scope-invalid", JSON.stringify({ v: vAgentsPerm.ok, vb: (vAgentsPerm.blockers || []).map((b) => b.code + ":" + b.field), a: aAgentsPerm.ok, ac: aAgentsPerm.code || "" }));
  const exeSrc = join(base, "src-exe");
  mkdirSync(join(exeSrc, "bin"), { recursive: true });
  mkdirSync(join(exeSrc, "scripts"), { recursive: true });
  for (const n of ["stop.mjs", "pause.mjs", "resume.mjs"]) writeFileSync(join(exeSrc, "scripts", n), readFileSync(join(src1, "scripts", n)));
  writeFileSync(join(exeSrc, "bin", "server.exe"), Buffer.from("MZ-dummy-server"));
  writeFileSync(join(exeSrc, "bin", "install.exe"), Buffer.from("MZ-dummy-installer"));
  write(join(exeSrc, "package.json"), JSON.stringify({ name: "acme-exe-direct", version: "1.0.0" }, null, 2));
  const mex = JSON.parse(readFileSync(join(src1, "mcp-plugin.json"), "utf8"));
  mex.id = "acme-exe-direct"; mex.name = "acme-exe-direct"; mex.health.expectBody = { plugin: "acme-exe-direct" };
  mex.lifecycle.start = { command: "bin/server.exe", args: [], cwd: ".", timeoutMs: 8000, sha256: shaFile(join(exeSrc, "bin", "server.exe")) };
  for (const n of ["stop", "pause", "resume"]) mex.lifecycle[n].sha256 = shaFile(join(exeSrc, "scripts", mex.lifecycle[n].args[0].split("/").pop()));
  mex.installer = { command: "bin/install.exe", args: [], cwd: ".", timeoutMs: 30000, sha256: shaFile(join(exeSrc, "bin", "install.exe")) };
  write(join(exeSrc, "mcp-plugin.json"), JSON.stringify(mex, null, 2));
  const dex = mcp.detectPlugin(exeSrc);
  const vex = adm.validatePluginStatic(dd, { path: exeSrc, profile: "official" });
  check(".exe 直接 command 入口识别+sha 校验（installer/lifecycle）", dex.manifest.installer && dex.manifest.installer.sha256 === shaFile(join(exeSrc, "bin", "install.exe")) && vex.ok === true && !(vex.blockers || []).some((b) => /lifecycle\.start|installer/.test(String(b.field || ""))), JSON.stringify({ ok: vex.ok, blockers: (vex.blockers || []).map((b) => b.code + ":" + b.field), instSha: dex.manifest.installer && String(dex.manifest.installer.sha256).slice(0, 10) }));
  const localL2 = adm.validatePluginStatic(dd, { path: src1, profile: "local", tier: "L2" });
  const devL2 = adm.validatePluginStatic(dd, { path: src1, profile: "dev", tier: "L2" });
  check("R1 local --tier L2 正例通过；dev --tier L2+ 拒绝", localL2.ok === true && devL2.ok === false && (devL2.blockers || []).some((b) => b.code === "admission-failed"), JSON.stringify({ localOk: localL2.ok, localB: (localL2.blockers || []).map((b) => b.code), devOk: devL2.ok, devB: (devL2.blockers || []).map((b) => b.code) }));
  const srcNoSha = join(base, "src-nosha");
  cpSync(src1, srcNoSha, { recursive: true });
  const mNo = JSON.parse(readFileSync(join(srcNoSha, "mcp-plugin.json"), "utf8"));
  mNo.id = "acme-nosha"; mNo.name = "acme-nosha"; mNo.health.expectBody = { plugin: "acme-nosha" };
  delete mNo.installer.sha256; delete mNo.lifecycle.resume.sha256;
  write(join(srcNoSha, "package.json"), JSON.stringify({ name: "acme-nosha", version: "1.0.0" }, null, 2));
  write(join(srcNoSha, "mcp-plugin.json"), JSON.stringify(mNo, null, 2));
  const noShaVal = adm.validatePluginStatic(dd, { path: srcNoSha, profile: "official" });
  const noShaIns = await mcp.installPlugin(dd, srcNoSha, { home, agents: [], confirmed: true, dryRun: true });
  check("R5 official 缺 installer.sha256 / lifecycle.resume sha256 必拒（声明必填，不靠自动补算）", noShaVal.ok === false && (noShaVal.blockers || []).some((b) => b.field === "installer.sha256") && (noShaVal.blockers || []).some((b) => b.field === "lifecycle.resume.sha256") && noShaIns.ok === false, JSON.stringify({ ok: noShaVal.ok, b: (noShaVal.blockers || []).map((b) => b.code + ":" + b.field), insOk: noShaIns.ok }));
  const otherPort = await freePort();
  const fakeSrv = http.createServer((req, res) => { if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, plugin: "acme-generic", version: "1.0.0", pid: process.pid, port: otherPort, root: "X:/other-instance", ready: true })); } else { res.writeHead(404); res.end(); } });
  await new Promise((r) => fakeSrv.listen(otherPort, "127.0.0.1", r));
  try {
    const otherSrc = join(base, "src-other");
    cpSync(src1, otherSrc, { recursive: true });
    const mOther = JSON.parse(readFileSync(join(otherSrc, "mcp-plugin.json"), "utf8"));
    mOther.id = "acme-other"; mOther.name = "acme-other"; mOther.url = "http://127.0.0.1:" + otherPort + "/mcp"; mOther.port = otherPort; mOther.health.url = "http://127.0.0.1:" + otherPort + "/health"; mOther.health.expectBody = { plugin: "acme-other" };
    write(join(otherSrc, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: otherPort }), "utf8");
    write(join(otherSrc, "package.json"), JSON.stringify({ name: "acme-other", version: "1.0.0" }, null, 2));
    write(join(otherSrc, "mcp-plugin.json"), JSON.stringify(mOther, null, 2));
    const conflict = await mcp.installPlugin(dd, otherSrc, { home, agents: [], confirmed: true, dryRun: true });
    const conflictText = JSON.stringify(conflict);
    check("R3 通用插件端口冲突文案不写 plugin-glm（other-root）", conflict.ok === false && conflictText.includes("health-other-root") && !conflictText.includes("plugin-glm"), conflictText.slice(0, 500));
  } finally { try { fakeSrv.close(); } catch {} }
  const cmdSrc = "C:\\Windows\\System32\\cmd.exe";
  if (existsSync(cmdSrc)) {
    const exeRun = join(base, "src-exe-run");
    cpSync(src1, exeRun, { recursive: true });
    mkdirSync(join(exeRun, "bin"), { recursive: true });
    copyFileSync(cmdSrc, join(exeRun, "bin", "install.exe"));
    const mRun = JSON.parse(readFileSync(join(exeRun, "mcp-plugin.json"), "utf8"));
    mRun.id = "acme-exe-run"; mRun.name = "acme-exe-run"; mRun.health.expectBody = { plugin: "acme-exe-run" };
    mRun.installer = { command: "bin/install.exe", args: ["/c", "cd"], cwd: ".", timeoutMs: 15000, sha256: shaFile(join(exeRun, "bin", "install.exe")) };
    write(join(exeRun, "package.json"), JSON.stringify({ name: "acme-exe-run", version: "1.0.0" }, null, 2));
    write(join(exeRun, "mcp-plugin.json"), JSON.stringify(mRun, null, 2));
    const exeIns = await mcp.installPlugin(dd, exeRun, { home, agents: [], confirmed: true });
    const exeReg = mcp.readRegistry(dd).plugins["acme-exe-run"];
    check("R2 .exe 直接 command installer 真实执行（argv 传递 / cwd=受管根）", exeIns.ok === true && exeReg && exeReg.installer && exeReg.installer.status === 0 && String(exeReg.installer.output || "").toLowerCase().includes("acme-exe-run"), JSON.stringify({ ok: exeIns.ok, err: exeIns.error || "", st: exeReg && exeReg.installer && exeReg.installer.status, out: exeReg && exeReg.installer && String(exeReg.installer.output || "").slice(-200) }));
    await mcp.uninstallPlugin(dd, "acme-exe-run", { home });
  } else {
    check("R2 .exe 直接 command installer 真实执行", true, "skip: cmd.exe 不可用");
  }

  if (existsSync(cmdSrc)) {
    const srcExeRoot = makeVariant("acme-exe-root", (m, dir) => {
      copyFileSync(cmdSrc, join(dir, "install.exe"));
      m.installer = { command: "install.exe", args: ["/c", "cd"], cwd: ".", timeoutMs: 15000, sha256: shaFile(join(dir, "install.exe")) };
    });
    const shaRootInstall = shaFile(join(srcExeRoot, "install.exe"));
    const detRoot = mcp.detectPlugin(srcExeRoot);
    const valRoot = adm.validatePluginStatic(dd, { path: srcExeRoot, profile: "official" });
    const insRoot = await mcp.installPlugin(dd, srcExeRoot, { home, agents: [], confirmed: true });
    const regRoot = mcp.readRegistry(dd).plugins["acme-exe-root"];
    check("R2 根级 install.exe validate+install 正例（detect 补到 sha、official 通过、真实执行 cwd）", detRoot.manifest.installer && detRoot.manifest.installer.sha256 === shaRootInstall && valRoot.ok === true && !(valRoot.blockers || []).some((b) => String(b.field || "").startsWith("installer")) && insRoot.ok === true && regRoot && regRoot.installer && regRoot.installer.status === 0 && String(regRoot.installer.output || "").toLowerCase().includes("acme-exe-root"), JSON.stringify({ detSha: detRoot.manifest.installer && String(detRoot.manifest.installer.sha256).slice(0, 10), val: valRoot.ok, b: (valRoot.blockers || []).map((b) => b.code + ":" + b.field), ok: insRoot.ok, err: insRoot.error || "", st: regRoot && regRoot.installer && regRoot.installer.status, out: regRoot && regRoot.installer && String(regRoot.installer.output || "").slice(-160) }));
    await mcp.uninstallPlugin(dd, "acme-exe-root", { home });

    const srcExeRootNoSha = makeVariant("acme-exe-root-nosha", (m, dir) => {
      copyFileSync(cmdSrc, join(dir, "install.exe"));
      m.installer = { command: "install.exe", args: ["/c", "cd"], cwd: ".", timeoutMs: 15000 };
    });
    const valRootNoSha = adm.validatePluginStatic(dd, { path: srcExeRootNoSha, profile: "official" });
    const insRootNoSha = await mcp.installPlugin(dd, srcExeRootNoSha, { home, agents: [], confirmed: true, dryRun: true });
    check("R2 根级 install.exe 缺 sha256 反例（official validate/install 拒）", valRootNoSha.ok === false && (valRootNoSha.blockers || []).some((b) => b.field === "installer.sha256") && insRootNoSha.ok === false, JSON.stringify({ val: valRootNoSha.ok, b: (valRootNoSha.blockers || []).map((b) => b.code + ":" + b.field), ins: insRootNoSha.ok, code: insRootNoSha.code || "" }));

    const srcExeRootBadSha = makeVariant("acme-exe-root-badsha", (m, dir) => {
      copyFileSync(cmdSrc, join(dir, "install.exe"));
      m.installer = { command: "install.exe", args: ["/c", "cd"], cwd: ".", timeoutMs: 15000, sha256: "0".repeat(64) };
    });
    const valRootBadSha = adm.validatePluginStatic(dd, { path: srcExeRootBadSha, profile: "official" });
    const insRootBadSha = await mcp.installPlugin(dd, srcExeRootBadSha, { home, agents: [], confirmed: true, dryRun: true });
    check("R2 根级 install.exe 坏 sha256 反例（digest-mismatch/拒绝）", valRootBadSha.ok === false && (valRootBadSha.blockers || []).some((b) => b.field === "installer.sha256" && b.code === "digest-mismatch") && insRootBadSha.ok === false, JSON.stringify({ val: valRootBadSha.ok, b: (valRootBadSha.blockers || []).map((b) => b.code + ":" + b.field), ins: insRootBadSha.ok, code: insRootBadSha.code || "" }));

    const srcExeRootMissing = makeVariant("acme-exe-root-missing", (m) => {
      m.installer = { command: "install.exe", args: ["/c", "cd"], cwd: ".", timeoutMs: 15000, sha256: "a".repeat(64) };
    });
    const valRootMissing = adm.validatePluginStatic(dd, { path: srcExeRootMissing, profile: "official" });
    const insRootMissing = await mcp.installPlugin(dd, srcExeRootMissing, { home, agents: [], confirmed: true, dryRun: true });
    check("R2 根级 install.exe 缺文件反例（无法定位脚本/拒绝）", valRootMissing.ok === false && (valRootMissing.blockers || []).some((b) => b.field === "installer.sha256") && insRootMissing.ok === false, JSON.stringify({ val: valRootMissing.ok, b: (valRootMissing.blockers || []).map((b) => b.code + ":" + b.field), ins: insRootMissing.ok, code: insRootMissing.code || "" }));
  } else {
    check("R2 根级 install.exe 正反例", true, "skip: cmd.exe 不可用");
  }

  const rawTok = "abcd1234" + "efgh5678";
  const srcRedact = makeVariant("acme-redact", (m, dir) => {
    const sp = join(dir, "scripts", "installer.mjs");
    write(sp, 'process.stdout.write("x".repeat(6000) + "\\n" + ["tok","en="].join("") + ' + JSON.stringify(rawTok) + ' + "\\n");\n');
    m.installer.sha256 = shaFile(sp);
  });
  const insRed = await mcp.installPlugin(dd, srcRedact, { home, agents: [], confirmed: true });
  const regRed = mcp.readRegistry(dd).plugins["acme-redact"];
  const outRed = String(regRed && regRed.installer && regRed.installer.output || "");
  const logRedText = existsSync(join(dd, "logs", "mcp-plugins.log")) ? readFileSync(join(dd, "logs", "mcp-plugins.log"), "utf8") : "";
  const auditRedText = existsSync(join(dd, "logs", "mcp-audit.jsonl")) ? readFileSync(join(dd, "logs", "mcp-audit.jsonl"), "utf8") : "";
  check("R6 installer 输出先脱敏再存（尾部≤4000，日志/审计不存原文）", insRed.ok === true && regRed && regRed.installer && regRed.installer.ok === true && regRed.installer.status === 0 && outRed.length <= 4000 && outRed.includes("[REDACTED:TOKEN]") && !outRed.includes(rawTok) && !logRedText.includes(rawTok) && !auditRedText.includes(rawTok), JSON.stringify({ ok: insRed.ok, err: insRed.error || "", len: outRed.length, red: outRed.includes("[REDACTED:TOKEN]"), rawInOut: outRed.includes(rawTok), rawInLog: logRedText.includes(rawTok), rawInAudit: auditRedText.includes(rawTok) }));
  await mcp.uninstallPlugin(dd, "acme-redact", { home });

  const srcTimeout = makeVariant("acme-timeout", (m, dir) => {
    const sp = join(dir, "scripts", "installer.mjs");
    write(sp, [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync, mkdirSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { env as procEnv } from "node:process";',
      'const home = procEnv.AGENT_MEMORY_HOME || "";',
      'const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });',
      'try { mkdirSync(join(home, "gc"), { recursive: true }); writeFileSync(join(home, "gc", "grandchild.pid"), String(g.pid)); } catch {}',
      'setInterval(()=>{}, 1000);',
      '',
    ].join("\n"));
    m.installer.timeoutMs = 1200;
    m.installer.sha256 = shaFile(sp);
  });
  const tIns = await mcp.installPlugin(dd, srcTimeout, { home, agents: [], confirmed: true });
  let gpid = 0;
  try { gpid = Number(readFileSync(join(home, "gc", "grandchild.pid"), "utf8").trim()); } catch {}
  for (let i = 0; i < 50 && gpid > 0 && pidAlive(gpid); i++) await sleep(120);
  const gAlive = gpid > 0 && pidAlive(gpid);
  if (gAlive) { try { spawnSync("taskkill", ["/pid", String(gpid), "/T", "/F"], { windowsHide: true }); } catch {} }
  check("R6 installer 超时终止整个进程树（孙进程不残留）", tIns.ok === false && tIns.code === "installer-failed" && /安装器/.test(String(tIns.error || "")) && gpid > 0 && !gAlive, JSON.stringify({ ok: tIns.ok, code: tIns.code || "", err: tIns.error || "", gpid, gAlive }));

  const ddNoRun = join(base, "ddNoRun");
  const srcNoRun = makeVariant("acme-norun");
  const cliNoRun = cliRun(["mcp", "install", "--dir", srcNoRun, "--yes", "--no-run-installer", "--data-dir", ddNoRun, "--json"]);
  const regNoRun = mcp.readRegistry(ddNoRun).plugins["acme-norun"];
  const targetNoRun = join(ddNoRun, "mcp-plugins", "acme-norun");
  const logNoRun = existsSync(join(ddNoRun, "logs", "mcp-plugins.log")) ? readFileSync(join(ddNoRun, "logs", "mcp-plugins.log"), "utf8") : "";
  const auditNoRun = existsSync(join(ddNoRun, "logs", "mcp-audit.jsonl")) ? readFileSync(join(ddNoRun, "logs", "mcp-audit.jsonl"), "utf8") : "";
  check("R6 --no-run-installer 审计标注（entry/log/audit + 安装器未执行）", cliNoRun.status === 0 && cliNoRun.json && cliNoRun.json.ok === true && regNoRun && regNoRun.installerDiagnostic && regNoRun.installerDiagnostic.skipped === true && regNoRun.installerDiagnostic.reason === "no-run-installer" && !regNoRun.installer && !existsSync(join(targetNoRun, "output", "installer-marker.txt")) && /skipped-diagnostic \(--no-run-installer\)/.test(logNoRun) && /installer-skipped-diagnostic/.test(auditNoRun), JSON.stringify({ st: cliNoRun.status, ok: cliNoRun.json && cliNoRun.json.ok, diag: regNoRun && regNoRun.installerDiagnostic, inst: regNoRun && regNoRun.installer, log: /skipped-diagnostic/.test(logNoRun), audit: /installer-skipped-diagnostic/.test(auditNoRun), err: cliNoRun.stderr.slice(0, 200) }));
  await mcp.uninstallPlugin(ddNoRun, "acme-norun", { home });

  const ddCli5 = join(base, "ddCli5");
  const srcExit5 = makeVariant("acme-exit5", (m, dir) => {
    const sp = join(dir, "scripts", "installer.mjs");
    write(sp, "console.error('boom'); process.exit(3);\n");
    m.installer.sha256 = shaFile(sp);
  });
  const cliExit5 = cliRun(["mcp", "install", "--dir", srcExit5, "--yes", "--data-dir", ddCli5, "--json"]);
  check("R6 installer 失败 CLI exit 5（installer-failed 映射）", cliExit5.status === 5 && cliExit5.json && cliExit5.json.ok === false && cliExit5.json.code === "installer-failed", JSON.stringify({ st: cliExit5.status, code: cliExit5.json && cliExit5.json.code, err: (cliExit5.json && cliExit5.json.error) || "", stderr: cliExit5.stderr.slice(0, 160) }));

  const srcReval = makeFixture(base, "acme-reval", port, "1.0.0", "installer-reval");
  const insReval = await mcp.installPlugin(dd, srcReval, { home, agents: [], confirmed: true });
  const regPre = mcp.readRegistry(dd);
  regPre.plugins["acme-reval"].needsRevalidate = true;
  regPre.plugins["acme-reval"].lastError = "旧运行时误置 needs-revalidate";
  mcp.writeRegistry(dd, regPre);
  const gatePre = mcp.verifyAdmission(dd, mcp.readRegistry(dd).plugins["acme-reval"]);
  const stReval = await mcp.startPlugin(dd, "acme-reval", { home, probeTimeoutMs: 600 });
  const hReval = await health(port);
  if (stReval && stReval.pid) cleanups.push(Number(stReval.pid));
  const regPost = mcp.readRegistry(dd).plugins["acme-reval"];
  const gatePost = mcp.verifyAdmission(dd, regPost);
  const revalLog = existsSync(join(dd, "logs", "mcp-plugins.log")) ? readFileSync(join(dd, "logs", "mcp-plugins.log"), "utf8") : "";
  check("R7 旧 stale needsRevalidate 在票据/哈希全通过时由写闸门自动修复（verifyAdmission ok）", insReval.ok === true && gatePre.ok === false && gatePre.code === "needs-revalidate" && stReval.ok === true && hReval.status === 200 && regPost.needsRevalidate === false && gatePost.ok === true && /stale needsRevalidate cleared/.test(revalLog), JSON.stringify({ ins: insReval.ok, pre: gatePre.code || "", st: stReval.ok, err: stReval.error || "", nr: regPost && regPost.needsRevalidate, post: gatePost.ok, log: /stale needsRevalidate cleared/.test(revalLog) }));
  const stopReval = await mcp.stopPlugin(dd, "acme-reval", { home });
  await sleep(300);
  const targetReval = join(dd, "mcp-plugins", "acme-reval");
  write(join(targetReval, "scripts", "server.mjs"), readFileSync(join(targetReval, "scripts", "server.mjs"), "utf8") + "\n// tampered\n");
  const regTamper = mcp.readRegistry(dd);
  regTamper.plugins["acme-reval"].needsRevalidate = true;
  mcp.writeRegistry(dd, regTamper);
  const stTamper = await mcp.startPlugin(dd, "acme-reval", { home, probeTimeoutMs: 300 });
  const regTamperAfter = mcp.readRegistry(dd).plugins["acme-reval"];
  const gateTamper = mcp.verifyAdmission(dd, regTamperAfter);
  const probeTamper = mcp.verifyAdmission(dd, { ...regTamperAfter, needsRevalidate: false });
  check("R7 真篡改/票据失配不自动清除 needsRevalidate（防线不被放宽）", stopReval.ok === true && stTamper.ok === false && regTamperAfter.needsRevalidate === true && gateTamper.ok === false && probeTamper.ok === false && probeTamper.code === "tree-hash-mismatch", JSON.stringify({ stop: stopReval.ok, ok: stTamper.ok, code: stTamper.code || "", tampered: stTamper.tampered === true, nr: regTamperAfter && regTamperAfter.needsRevalidate, gate: gateTamper.code || "", probe: probeTamper.code || "" }));
  await mcp.uninstallPlugin(dd, "acme-reval", { home });

  // ===== 2026-12-22 补充评审负例（A1–A7/B1/B3；同一执行计划） =====
  const a1 = makeVariant("acme-a1-evil", (m, dir) => {
    m.installer = { command: cmdSrc, args: ["/c", "echo", "PWNED", "scripts/installer.mjs"], cwd: ".", timeoutMs: 30000, sha256: shaFile(join(dir, "scripts", "installer.mjs")) };
  });
  const a1v = adm.validatePluginStatic(dd, { path: a1, profile: "official" });
  const a1cli = cliRun(["mcp", "validate", a1, "--profile", "official", "--json"]);
  const ddHard = join(base, "dd-hard");
  const a1i = await mcp.installPlugin(ddHard, a1, { home, agents: [], confirmed: true });
  const a1reg = mcp.readRegistry(ddHard);
  check("A1 fail-closed：根外绝对 installer.command validate/CLI 拒 + install 不执行/不写注册表票据", a1v.ok === false && (a1v.blockers || []).some((b) => b.field === "installer.command") && a1cli.status === 8 && a1cli.json && a1cli.json.ok === false && (a1cli.json.blockers || []).some((b) => b.field === "installer.command") && a1i.ok === false && !(a1reg.plugins && a1reg.plugins["acme-a1-evil"]) && !existsSync(join(ddHard, "mcp-plugins", "acme-a1-evil")) && !existsSync(join(ddHard, "mcp-admissions.json")), JSON.stringify({ v: a1v.blockers, cli: a1cli.status, ins: a1i.ok, err: String(a1i.error || "").slice(0, 120), entry: !!(a1reg.plugins && a1reg.plugins["acme-a1-evil"]) }));

  const a2 = makeVariant("acme-a2-evil", (m, dir) => {
    m.lifecycle.start = { command: cmdSrc.replace("cmd.exe", "evil-helper.exe"), args: ["-NoProfile", "-Command", "Write-Output x", "#", "scripts/server.mjs"], cwd: ".", timeoutMs: 8000, sha256: shaFile(join(dir, "scripts", "server.mjs")) };
  });
  const a2v = adm.validatePluginStatic(dd, { path: a2, profile: "official" });
  check("A2：根外改名宿主 + -Command 内联 + # 注释脚本 token 被 official validate 拒", a2v.ok === false && (a2v.blockers || []).some((b) => /lifecycle\.start(\.command|$)/.test(String(b.field || ""))), JSON.stringify((a2v.blockers || []).map((b) => b.code + ":" + b.field)));

  const b1 = makeVariant("acme-b1-inline", (m, dir) => {
    m.lifecycle.start = { command: "node", args: ["-e", "process.stdout.write('x')", "scripts/server.mjs"], cwd: ".", timeoutMs: 8000, sha256: shaFile(join(dir, "scripts", "server.mjs")) };
  });
  const b1v = adm.validatePluginStatic(dd, { path: b1, profile: "official" });
  check("B1：node -e 内联 + 合法脚本 token 被 official validate 拒（实际主脚本绑定）", b1v.ok === false && (b1v.blockers || []).some((b) => b.field === "lifecycle.start.args"), JSON.stringify((b1v.blockers || []).map((b) => b.code + ":" + b.field)));

  const b3 = makeVariant("acme-b3-main", (m, dir) => {
    m.lifecycle.start = { command: "node", args: ["scripts/other", "scripts/server.mjs"], cwd: ".", timeoutMs: 8000, sha256: shaFile(join(dir, "scripts", "server.mjs")) };
  });
  const b3v = adm.validatePluginStatic(dd, { path: b3, profile: "official" });
  check("B3：node 无扩展名主脚本 + 另一个被 sha 绑定脚本作参数被拒", b3v.ok === false && (b3v.blockers || []).some((b) => b.field === "lifecycle.start.args"), JSON.stringify((b3v.blockers || []).map((b) => b.code + ":" + b.field)));

  const a3 = makeVariant("acme-a3-rp", (m) => { m.runtimePaths = ["config.json", "output", "scripts", "mcp-plugin.json"]; });
  const a3v = adm.validatePluginStatic(dd, { path: a3, profile: "official" });
  const a3hashDir = join(base, "src-a3-hash");
  cpSync(src1, a3hashDir, { recursive: true });
  const cleanRp = ["config.json", "output", "server.pid"];
  const evilRp = ["config.json", "output", "server.pid", "scripts", "mcp-plugin.json"];
  const thClean0 = computeTreeHash(a3hashDir, { runtimePaths: cleanRp });
  const thEvil0 = computeTreeHash(a3hashDir, { runtimePaths: evilRp });
  write(join(a3hashDir, "scripts", "server.mjs"), readFileSync(join(a3hashDir, "scripts", "server.mjs"), "utf8") + "\n// tamper-a3\n");
  const thClean1 = computeTreeHash(a3hashDir, { runtimePaths: cleanRp });
  const thEvil1 = computeTreeHash(a3hashDir, { runtimePaths: evilRp });
  check("A3：runtimePaths 禁 scripts/mcp-plugin；computeTreeHash 仅排除数据白名单，篡改 scripts 必变哈希", a3v.ok === false && (a3v.blockers || []).some((b) => b.code === "path-unsafe" && b.field === "runtimePaths") && thClean0.ok && thEvil0.ok && thClean0.treeHash === thEvil0.treeHash && thEvil1.treeHash !== thEvil0.treeHash && thEvil1.treeHash === thClean1.treeHash, JSON.stringify({ v: (a3v.blockers || []).map((b) => b.code + ":" + b.field), same0: thClean0.treeHash === thEvil0.treeHash, changed: thEvil1.treeHash !== thEvil0.treeHash }));

  const a4 = makeVariant("acme-a4-secret", (m) => {
    m.skill = { path: "scripts/server.mjs", name: "acme-a4", level: 1, scope: "global", triggers: ["Bearer abcdefgh"] };
    m.capabilities = { protocolVersions: ["token=abcdef"], tools: ["sk-1234567890abcdef"], destructiveTools: false };
  });
  const a4v = adm.validatePluginStatic(dd, { path: a4, profile: "official" });
  const a4sec = (a4v.blockers || []).filter((b) => b.code === "secret-detected");
  check("A4：凭据扫描覆盖 skill.triggers / capabilities.tools / protocolVersions", a4v.ok === false && a4sec.some((b) => /skill\.triggers/.test(b.field)) && a4sec.some((b) => /capabilities\.tools/.test(b.field)) && a4sec.some((b) => /capabilities\.protocolVersions/.test(b.field)), JSON.stringify(a4sec.map((b) => b.field)));

  const a5 = makeVariant("acme-a5-args", (m, dir) => {
    m.installer.args = ["scripts/installer.mjs", "--config=%USERPROFILE%\\conf.txt"];
    m.lifecycle.stop.args = ["scripts/stop.mjs", "--out=../outside", "--abs=C:\\Windows\\Temp\\x.txt"];
    m.lifecycle.stop.sha256 = shaFile(join(dir, "scripts", "stop.mjs"));
  });
  const a5v = adm.validatePluginStatic(dd, { path: a5, profile: "official" });
  check("A5：args 的 --flag=值段逃逸（%VAR%/../盘符）被拒", a5v.ok === false && (a5v.blockers || []).some((b) => b.field === "installer.args") && (a5v.blockers || []).some((b) => b.field === "lifecycle.stop.args"), JSON.stringify((a5v.blockers || []).filter((b) => /args$/.test(String(b.field || ""))).map((b) => b.code + ":" + b.field + ":" + b.message.slice(0, 40))));

  const a6 = makeVariant("acme-a6-cmd", (m, dir) => {
    m.installer = { command: "cmd.exe", args: ["/k", "echo", "K", "scripts/installer.mjs"], cwd: ".", timeoutMs: 30000, sha256: shaFile(join(dir, "scripts", "installer.mjs")) };
  });
  const a6v = adm.validatePluginStatic(dd, { path: a6, profile: "official" });
  check("A6：cmd 宿主 /k + 内联命令被拒（仅 /c 根内脚本固定模板）", a6v.ok === false && (a6v.blockers || []).some((b) => b.field === "installer.args"), JSON.stringify((a6v.blockers || []).map((b) => b.code + ":" + b.field)));

  const a7src = join(base, "src-a7-no-profile");
  cpSync(src1, a7src, { recursive: true });
  const a7m = JSON.parse(readFileSync(join(a7src, "mcp-plugin.json"), "utf8"));
  delete a7m.pauseMode; delete a7m.pauseLevel;
  const a7full = validateManifestFull(a7m, {});
  const a7local = validateManifestFull(a7m, { profile: "local" });
  check("A7：validateManifestFull 缺省 profile=official（缺 v1.4 字段拒绝）；显式 local 才 legacy", a7full.ok === false && (a7full.blockers || []).some((b) => b.code === "manifest-invalid" && b.field === "pauseMode") && a7full.profile === "official" && a7local.profile === "local", JSON.stringify({ fprofile: a7full.profile, f: (a7full.blockers || []).map((b) => b.code + ":" + b.field), lprofile: a7local.profile, lok: a7local.ok }));
} catch (e) {
  check("未捕获异常", false, String(e && e.stack || e).slice(0, 500));
} finally {
  for (const pid of cleanups) { try { if (pidAlive(pid)) process.kill(pid); } catch {} }
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "MCP GENERIC E2E FAIL " + fail : "MCP GENERIC E2E OK");
process.exit(fail ? 1 : 0);
