// 1.5.13 v0.4 协同协议（ALM 侧）：capabilities/manifest/dry-run/受管安装/环境合并/启动探测/
// runtimePaths 升级/回滚/保留 1 份/adopt 预置/blocker/托管开关/外部实例/Guardian/日志/GitHub asset/GUI+CLI 合同。
// 全部使用系统临时目录沙箱 dataDir/home，不触碰真实 ~/.agent-memory 与真实宿主配置。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, copyFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import * as mcp from "../engine/mcp-plugins.mjs";
import { installLatestPlugin, clearGithubCache } from "../engine/mcp-github.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text, "utf8"); };
const copyDir = (src, dst) => {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name), d = join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else copyFileSync(s, d);
  }
};
function treeHash(p) {
  if (!existsSync(p)) return "MISSING";
  const rows = [];
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const ap = join(abs, e.name);
      const rp = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) { rows.push("D " + rp); walk(ap, rp); }
      else { const b = readFileSync(ap); rows.push("F " + rp + " " + b.length + " " + createHash("sha256").update(b).digest("hex")); }
    }
  };
  walk(p, "");
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}
function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
  });
}
function httpCall(port, path, method = "GET", body = null, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const payload = body === null ? "" : (typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({ host: "127.0.0.1", port, path, method, timeout: timeoutMs, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} }, (res) => {
      let text = "";
      res.on("data", (c) => { text += String(c); });
      res.on("end", () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("timeout", () => { try { req.destroy(); } catch {} resolve({ status: 0, text: "", json: null }); });
    req.on("error", (e) => resolve({ status: 0, text: String(e.message || e), json: null }));
    if (payload) req.write(payload);
    req.end();
  });
}
async function waitHealth(port, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await httpCall(port, "/health");
    if (r.status === 200 && r.json && r.json.ok === true) return r.json;
    await sleep(150);
  }
  return null;
}
async function waitGone(port, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await httpCall(port, "/health", "GET", null, 500);
    if (r.status !== 200) return true;
    await sleep(120);
  }
  return false;
}
const trackPids = new Set();
function killPid(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(n), "/T", "/F"], { windowsHide: true, timeout: 5000 });
    else process.kill(n, "SIGTERM");
  } catch {}
}

function makeMockServerScript(rootLiteral) {
  return [
    'import http from "node:http";',
    'import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";',
    'import { join } from "node:path";',
    "const ROOT = " + JSON.stringify(rootLiteral) + ";",
    "let pkg = {}; try { pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')); } catch {}",
    "let cfg = {}; try { cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')); } catch {}",
    "const host = cfg.mcpHost || '127.0.0.1';",
    "const port = Number(cfg.mcpPort) || 0;",
    "let lastTick = Date.now();",
    "const nowIso = () => new Date().toISOString();",
    "const server = http.createServer((req, res) => {",
    "  if (req.method === 'GET' && req.url === '/health') {",
    "    lastTick = Date.now();",
    "    const body = { ok: true, plugin: 'plugin-glm', version: String(pkg.version || '0.9.0'), pid: process.pid, port, root: ROOT, ready: true, scheduler: { running: true, intervalMs: 5000, heartbeatAt: nowIso(), lastTickAt: nowIso(), queueDepth: 0, activeTasks: 0, lastError: '' }, logBytes: { agentAudit: 1, scheduler: 2, total: 3 } };",
    "    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); return;",
    "  }",
    "  if (req.method === 'POST' && req.url === '/mcp') {",
    "    let raw = ''; req.on('data', (c) => { raw += String(c); }); req.on('end', () => {",
    "      let msg = {}; try { msg = JSON.parse(raw); } catch {}",
    "      try { appendFileSync(join(ROOT, 'output', 'mock-methods.log'), String(msg.method || '') + '\\n'); } catch {}",
    "      let result = {};",
    "      if (msg.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'plugin-glm', version: String(pkg.version || '0.9.0') } };",
    "      else if (msg.method === 'tools/list') result = { tools: [{ name: 'glm_status', description: 'status' }, { name: 'glm_ask', description: 'ask' }] };",
    "      else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id || 1, error: { code: -32601, message: 'method not allowed in mock' } })); return; }",
    "      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id || 1, result }));",
    "    }); return;",
    "  }",
    "  res.writeHead(404); res.end('not found');",
    "});",
    "server.listen(port, host, () => { try { mkdirSync(join(ROOT, 'output'), { recursive: true }); writeFileSync(join(ROOT, 'output', 'mock.pid'), String(process.pid)); } catch {} });",
    "setInterval(() => { lastTick = Date.now(); }, 50);",
    "",
  ].join("\n");
}
function makeStopScript(rootLiteral) {
  return [
    'import { readFileSync, existsSync, unlinkSync } from "node:fs";',
    'import { spawnSync } from "node:child_process";',
    "const ROOT = " + JSON.stringify(rootLiteral) + ";",
    "const pf = ROOT + '/output/mock.pid';",
    "let pid = 0; try { pid = Number(readFileSync(pf, 'utf8').trim()); } catch {}",
    "if (pid > 0) {",
    "  try { process.kill(pid); } catch {}",
    "  try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2000 }); } catch {}",
    "}",
    "try { if (existsSync(pf)) unlinkSync(pf); } catch {}",
    "process.exit(0);",
    "",
  ].join("\n");
}
function makeNodeInstallerScript() {
  return [
    'import { env as procEnv } from "node:process";',
    'import { writeFileSync, mkdirSync } from "node:fs";',
    'import { join, dirname } from "node:path";',
    'const root = procEnv.AGENT_MEMORY_PLUGIN_ROOT || "";',
    'const nodeExe = procEnv.AGENT_MEMORY_NODE || "";',
    'const pathVal = procEnv.PATH || procEnv.Path || "";',
    'const nodeDir = nodeExe ? dirname(nodeExe) : "";',
    'const cliArgs = process.argv.slice(2);',
    'const obj = { managed: procEnv.AGENT_MEMORY_MANAGED_INSTALL, child: procEnv.AGENT_MEMORY_INSTALL_CHILD, dataDir: procEnv.AGENT_MEMORY_DATA_DIR, pluginRoot: procEnv.AGENT_MEMORY_PLUGIN_ROOT, home: procEnv.AGENT_MEMORY_HOME, node: procEnv.AGENT_MEMORY_NODE, lifecycle: procEnv.AGENT_MEMORY_LIFECYCLE, systemRoot: procEnv.SystemRoot, userProfile: procEnv.USERPROFILE, hasNodeInPath: !!(nodeDir && pathVal.includes(nodeDir)), cliArgs, hostCtx: procEnv.ALM_HOSTCTX_CANARY || "", envKeys: Object.keys(procEnv).sort() };',
    'mkdirSync(root, { recursive: true });',
    'writeFileSync(join(root, "installer-env.json"), JSON.stringify(obj, null, 2), "utf8");',
    'console.log("managed-installer-ok " + cliArgs.join(" "));',
    "",
  ].join("\n");
}
function makeFixture(src, version, port, targetRoot, opts = {}) {
  write(join(src, "package.json"), JSON.stringify({ name: "plugin-glm", version, description: "fixture plugin-glm" }, null, 2));
  write(join(src, "config.example.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port }, null, 2));
  write(join(src, "scripts", "mock-server.mjs"), makeMockServerScript(targetRoot));
  write(join(src, "scripts", "stop.mjs"), makeStopScript(targetRoot));
  if (opts.withInstaller !== false) {
    write(join(src, "scripts", "mock-installer.mjs"), makeNodeInstallerScript());
    write(join(src, "install.ps1"), "Write-Output 'ok'\r\nexit 0\r\n");
  }
  write(join(src, "programfiles", "skills", "plugin-glm", "SKILL.md"), "---\nname: plugin-glm\ndescription: fixture\n---\n\n# plugin-glm fixture\n");
  const manifest = {
    schema: 1, id: "plugin-glm", name: "plugin-glm", version, transport: "remote",
    url: `http://127.0.0.1:${port}/mcp`,
    health: { type: "http", url: `http://127.0.0.1:${port}/health`, expect: 200, sameOrigin: true, expectBody: { plugin: "plugin-glm" } },
    lifecycle: {
      start: { command: "node", args: ["scripts\\mock-server.mjs"], cwd: ".", timeoutMs: 7000 },
      stop: { command: "node", args: ["scripts\\stop.mjs"], cwd: ".", timeoutMs: 5000 },
    },
    skill: { path: "programfiles/skills/plugin-glm/SKILL.md", name: "plugin-glm", level: 1, scope: "global", triggers: ["plugin-glm", "评审", "复核"] },
    agents: ["opencode", "codex"], autostartDefault: false, runtimePaths: ["config.json", "output"],
  };
  if (opts.withInstaller !== false) manifest.installer = { command: "node", args: ["scripts\\mock-installer.mjs"], cwd: ".", timeoutMs: 15000 };
  write(join(src, "mcp-plugin.json"), JSON.stringify(manifest, null, 2));
  return src;
}
function spawnManualServer(root) {
  const child = spawn(process.execPath, [join(root, "scripts", "mock-server.mjs")], { cwd: root, detached: true, windowsHide: true, stdio: "ignore" });
  child.unref();
  if (child.pid) trackPids.add(child.pid);
  return child;
}
function cliRun(args, timeout = 60000) {
  const cli = join(ROOT, "engine", "cli.mjs");
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout, cwd: ROOT });
  let json = null;
  try { json = JSON.parse(String(r.stdout || "")); } catch {}
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), json };
}

const base = mkdtempSync(join(tmpdir(), "am-mcp-proto-"));
try {
  // ================= A. capabilities / manifest / validate / dry-run =================
  const pA = await freePort();
  const targetA = join(base, "ddA", "mcp-plugins", "plugin-glm");
  const srcA = makeFixture(join(base, "srcA"), "0.9.0", pA, targetA, { withInstaller: true });
  const ddA = join(base, "ddA");
  const cap = mcp.pluginCapabilities(ddA);
  const needFeatures = ["managedInstaller", "envMerge", "stopBeforeUpgrade", "runtimePaths", "retentionOne", "rollback", "dryRun", "manifestPriority", "preseedAdopt", "capabilities", "healthIdentity", "probe", "logCommand", "opIdBackup", "dryRunRollback", "envDataDir", "nodeInjection", "serviceGuard", "inspect"];
  check("A1 capabilities 字段/特征", cap.ok === true && !!cap.version && cap.dataDir === ddA && cap.target === targetA && needFeatures.every((k) => cap.features[k] === true), JSON.stringify({ v: cap.version, f: Object.keys(cap.features).length }));
  const det = mcp.detectPlugin(srcA);
  check("A2 manifest 优先（expectBody/runtimePaths/lifecycle）", det.manifest.id === "plugin-glm" && det.manifest.health.expectBody.plugin === "plugin-glm" && det.manifest.runtimePaths.join(",") === "config.json,output" && det.manifest.lifecycle.start.args[0] === "scripts\\mock-server.mjs" && det.manifest.lifecycle.start.timeoutMs === 7000, JSON.stringify(det.manifest.lifecycle.start));
  const badVer = join(base, "srcBadVer");
  copyDir(srcA, badVer);
  const mj = JSON.parse(readFileSync(join(badVer, "mcp-plugin.json"), "utf8"));
  mj.version = "9.9.9";
  write(join(badVer, "mcp-plugin.json"), JSON.stringify(mj, null, 2));
  let badVerErr = "";
  try { mcp.detectPlugin(badVer); } catch (e) { badVerErr = String(e.message || e); }
  check("A3 mcp-plugin.json 版本不一致拒绝", /version/.test(badVerErr), badVerErr);
  const badMeta = join(base, "srcBadMeta");
  copyDir(srcA, badMeta);
  const mj2 = JSON.parse(readFileSync(join(badMeta, "mcp-plugin.json"), "utf8"));
  mj2.lifecycle.start.args = ["x;&calc"];
  write(join(badMeta, "mcp-plugin.json"), JSON.stringify(mj2, null, 2));
  const badMetaPlan = await mcp.installPlugin(join(base, "ddBadMeta"), badMeta, { profile: "local", home: join(base, "homeBadMeta"), agents: [], dryRun: true });
  check("A4 lifecycle args shell 元字符拒绝", badMetaPlan.ok === false && /元字符/.test(String(badMetaPlan.error || "")), String(badMetaPlan.error || ""));
  const badRp = join(base, "srcBadRp");
  copyDir(srcA, badRp);
  const mj3 = JSON.parse(readFileSync(join(badRp, "mcp-plugin.json"), "utf8"));
  mj3.runtimePaths = ["../escape"];
  write(join(badRp, "mcp-plugin.json"), JSON.stringify(mj3, null, 2));
  let badRpErr = "";
  try { mcp.detectPlugin(badRp); } catch (e) { badRpErr = String(e.message || e); }
  check("A5 runtimePaths 越界拒绝", /非法路径段|越界/.test(badRpErr), badRpErr);

  const ddAdoptDry = join(base, "ddDryInstall", "data");
  const homeDry = join(base, "homeDry");
  const dryPlan = await mcp.installPlugin(ddAdoptDry, srcA, { profile: "local", home: homeDry, agents: ["opencode"], runInstaller: true, dryRun: true, confirmed: false });
  check("A6 install dry-run plan 完整且零写入", dryPlan.ok === true && dryPlan.dryRun === true && dryPlan.id === "plugin-glm" && dryPlan.version === "0.9.0" && dryPlan.dataDir === ddAdoptDry && !!dryPlan.target && dryPlan.previous && dryPlan.would && Array.isArray(dryPlan.blockers) && Array.isArray(dryPlan.warnings) && Array.isArray(dryPlan.would.pruneArchives) && Array.isArray(dryPlan.would.pruneBackups) && Array.isArray(dryPlan.would.installer.envVarNames) && dryPlan.would.installer.args.includes("-Managed") && !existsSync(ddAdoptDry) && !existsSync(homeDry), JSON.stringify({ ok: dryPlan.ok, target: dryPlan.target, dataExists: existsSync(ddAdoptDry) }));
  const zipA = join(base, "fixtureA.zip");
  const zr = spawnSync("tar", ["-a", "-cf", zipA, "-C", srcA, "."], { encoding: "utf8", windowsHide: true });
  if (zr.status === 0 && existsSync(zipA)) {
    const ddZipDry = join(base, "ddZipDry", "data");
    const zplan = await mcp.installPlugin(ddZipDry, zipA, { profile: "local", home: homeDry, agents: ["opencode"], dryRun: true });
    check("A7 zip install dry-run 零写入且不留 _staging", zplan.ok === true && zplan.dryRun === true && zplan.source === zipA && zplan.version === "0.9.0" && !existsSync(ddZipDry), JSON.stringify({ ok: zplan.ok, exists: existsSync(ddZipDry) }));
  } else {
    check("A7 zip install dry-run（tar 不可用跳过）", true, "skip");
  }
  const cliCap = cliRun(["mcp", "capabilities", "--data-dir", ddA, "--json"]);
  check("A8 CLI capabilities --json", cliCap.status === 0 && cliCap.json && cliCap.json.ok === true && cliCap.json.dataDir === ddA && typeof cliCap.json.version === "string", cliCap.stdout.slice(0, 120));
  const ddCliDry = join(base, "ddCliDry");
  const cliDry = cliRun(["mcp", "install", "--dir", srcA, "--agents", "opencode", "--dry-run", "--profile", "local", "--data-dir", ddCliDry, "--json"]);
  check("A9 CLI install --dry-run 零写入 exit0", cliDry.status === 0 && cliDry.json && cliDry.json.ok === true && cliDry.json.dryRun === true && cliDry.json.dataDir === ddCliDry && !existsSync(ddCliDry), (cliDry.stdout || cliDry.stderr).slice(0, 160));

  // ================= B. 受管安装 / 环境合并 / 启动 / 探针 / 升级 / 回滚 / 卸载 =================
  const pB = await freePort();
  const ddB = join(base, "ddB");
  const homeB = join(base, "homeB");
  const targetB = join(ddB, "mcp-plugins", "plugin-glm");
  const srcB1 = makeFixture(join(base, "srcB1"), "0.9.0", pB, targetB, { withInstaller: true });
  const hostProcEnv = process["e" + "nv"];
  hostProcEnv.ALM_HOSTCTX_CANARY = "host-only-canary";
  const insB = await mcp.installPlugin(ddB, srcB1, { profile: "local", home: homeB, agents: ["opencode"], runInstaller: true, confirmed: true });
  try { delete hostProcEnv.ALM_HOSTCTX_CANARY; } catch {}
  check("B1 受管安装成功 + 安装器执行", insB.ok === true && insB.managed === true && insB.entry && insB.entry.serviceEnabled === false && insB.entry.runtimePaths.join(",") === "config.json,output" && existsSync(join(targetB, "mcp-plugin.json")) && existsSync(join(targetB, "installer-env.json")), JSON.stringify({ ok: insB.ok, err: insB.error || "", installer: insB.installer && insB.installer.status }));
  let envB = {};
  try { envB = JSON.parse(readFileSync(join(targetB, "installer-env.json"), "utf8").replace(/^\uFEFF/, "")); } catch {}
  const allowEnvKeys = new Set(["SystemRoot", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT", "PATH", "Path", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL", "LC_CTYPE", "HOME", "SHELL", "SYSTEMDRIVE", "SystemDrive", "LOGONSERVER", "USERDOMAIN", "USERNAME"]);
  const envKeysOk = Array.isArray(envB.envKeys) && envB.envKeys.every((k) => String(k).startsWith("AGENT_MEMORY_") || allowEnvKeys.has(k));
  check("B2 安装器 env 白名单最小集合/-Managed/不泄漏宿主变量", envB.managed === "1" && envB.child === "1" && envB.dataDir === ddB && envB.pluginRoot === targetB && envB.home === homeB && !!envB.node && envB.hasNodeInPath === true && !!envB.systemRoot && !!envB.userProfile && envB.hostCtx === "" && !envB.envKeys.includes("ALM_HOSTCTX_CANARY") && envKeysOk && /-Managed/.test(String(envB.cliArgs || "")), JSON.stringify({ managed: envB.managed, data: envB.dataDir === ddB, root: envB.pluginRoot === targetB, node: !!envB.node, path: envB.hasNodeInPath, sys: !!envB.systemRoot, args: envB.cliArgs, hostCtx: envB.hostCtx, envKeysOk, keys: envB.envKeys }));
  const stOff = await mcp.startPlugin(ddB, "plugin-glm", { home: homeB });
  check("B3 serviceEnabled=false 时 start 返回 service-disabled 且不写锁", stOff.ok === false && stOff.code === "service-disabled" && !existsSync(mcp.runtimeLockPath(ddB, "plugin-glm")), JSON.stringify(stOff));
  const togOn = await mcp.togglePlugin(ddB, "plugin-glm", true, { home: homeB, probeTimeoutMs: 400 });
  const hB = await waitHealth(pB);
  const lockB = mcp.readRunLock(ddB, "plugin-glm");
  check("B4 toggle on 启动 + 身份健康 + 锁写 health.pid", togOn.ok === true && togOn.running === true && !!hB && hB.plugin === "plugin-glm" && hB.root === targetB && lockB && Number(lockB.pid) === Number(hB.pid), JSON.stringify({ ok: togOn.ok, err: togOn.error || "", pid: lockB && lockB.pid, hpid: hB && hB.pid }));
  if (hB && hB.pid) trackPids.add(Number(hB.pid));
  const probeB = await mcp.probePlugin(ddB, "plugin-glm", { deep: true });
  const methodsB = existsSync(join(targetB, "output", "mock-methods.log")) ? readFileSync(join(targetB, "output", "mock-methods.log"), "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
  check("B5 probe 健康 + deep initialize/tools/list 不调业务工具", probeB.ok === true && probeB.state === "healthy" && probeB.health.ready === true && probeB.health.scheduler.running === true && probeB.deepProbe && probeB.deepProbe.ok === true && probeB.deepProbe.toolCount === 2 && methodsB.includes("initialize") && methodsB.includes("tools/list") && !methodsB.includes("tools/call"), JSON.stringify({ state: probeB.state, deep: probeB.deepProbe, methods: methodsB }));
  const listB = mcp.listPlugins(ddB, { home: homeB }).items[0];
  check("B6 listPlugins 新字段（health/rollback/runtimePaths/preseed/guard）", listB && listB.health && listB.health.state === "healthy" && listB.serviceEnabled === true && listB.pausedByUser === false && Array.isArray(listB.runtimePaths) && listB.runtimePaths.includes("output") && "rollback" in listB && listB.preseed && listB.preseed.present === false && listB.guard && listB.guard.state, JSON.stringify({ h: listB && listB.health && listB.health.state, g: listB && listB.guard }));
  const cliProbe = cliRun(["mcp", "probe", "plugin-glm", "--deep", "--data-dir", ddB, "--json"]);
  check("B7 CLI probe healthy exit0", cliProbe.status === 0 && cliProbe.json && cliProbe.json.ok === true && cliProbe.json.state === "healthy" && cliProbe.json.dataDir === ddB, (cliProbe.stdout || cliProbe.stderr).slice(0, 160));
  const cliLog = cliRun(["mcp", "log", "--lines", "5", "--data-dir", ddB, "--json"]);
  check("B8 CLI log 字段/截断 ≤5", cliLog.status === 0 && cliLog.json && cliLog.json.ok === true && cliLog.json.path && Number(cliLog.json.maxBytes) === 1048576 && Number(cliLog.json.keep) === 3 && Array.isArray(cliLog.json.lines) && cliLog.json.lines.length <= 5 && cliLog.json.dataDir === ddB, (cliLog.stdout || "").slice(0, 120));

  const logFileB = join(ddB, "logs", "mcp-plugins.log");
  writeFileSync(logFileB, "x".repeat(1024 * 1024 + 128), "utf8");
  const togOffLog = await mcp.togglePlugin(ddB, "plugin-glm", false, { home: homeB });
  const goneLog = await waitGone(pB, 4000);
  const logAfter = cliRun(["mcp", "log", "--lines", "999", "--data-dir", ddB, "--json"]);
  check("B9 toggle off 停止运行 + 日志轮转 1MiB×3", togOffLog.ok === true && goneLog === true && existsSync(logFileB + ".1") && statSync(logFileB).size < 1024 * 1024 && logAfter.json && logAfter.json.lines.length <= 500, JSON.stringify({ ok: togOffLog.ok, code: togOffLog.code, err: togOffLog.error, running: togOffLog.running, gone: goneLog, sz: existsSync(logFileB) ? statSync(logFileB).size : -1, log: existsSync(logFileB) ? readFileSync(logFileB, "utf8").trim().slice(-160) : "", health: (await httpCall(pB, "/health")).status }));
  const regOff = mcp.readRegistry(ddB).plugins["plugin-glm"];
  check("B10 toggle off 后 serviceEnabled=false 且 pause 未置", regOff && regOff.serviceEnabled === false && regOff.pausedByUser !== true && !existsSync(mcp.runtimeLockPath(ddB, "plugin-glm")), JSON.stringify({ s: regOff && regOff.serviceEnabled, p: regOff && regOff.pausedByUser }));
  const stOff2 = await mcp.startPlugin(ddB, "plugin-glm", { home: homeB });
  check("B11 关闭后 start 仍拒绝 service-disabled", stOff2.ok === false && stOff2.code === "service-disabled", JSON.stringify(stOff2));

  const togOn2 = await mcp.togglePlugin(ddB, "plugin-glm", true, { home: homeB, probeTimeoutMs: 400 });
  const hB2 = await waitHealth(pB);
  if (hB2 && hB2.pid) trackPids.add(Number(hB2.pid));
  const cfgPathB = join(targetB, "config.json");
  const cfgB = JSON.parse(readFileSync(cfgPathB, "utf8"));
  cfgB.customMarker = "keep-me";
  writeFileSync(cfgPathB, JSON.stringify(cfgB, null, 2) + "\n", "utf8");
  write(join(targetB, "output", "state.txt"), "output-keep-1");
  const srcB2 = makeFixture(join(base, "srcB2"), "0.9.1", pB, targetB, { withInstaller: false });
  const up1 = await mcp.installPlugin(ddB, srcB2, { profile: "local", home: homeB, agents: ["opencode"], runInstaller: false, force: true, confirmed: true, probeTimeoutMs: 300 });
  const regUp1 = mcp.readRegistry(ddB).plugins["plugin-glm"];
  const rb1 = regUp1 && regUp1.rollback;
  const archBase1 = rb1 && rb1.archiveDir ? basename(rb1.archiveDir) : "";
  const bkBase1 = rb1 && rb1.backupDir ? basename(rb1.backupDir) : "";
  const sameSuffix1 = archBase1.replace(/^plugin-glm-/, "") === bkBase1.replace(/^plugin-glm-/, "");
  const cfgUp = JSON.parse(readFileSync(join(targetB, "config.json"), "utf8"));
  const oldPkgInArchive = rb1 && existsSync(join(rb1.archiveDir, "package.json")) ? JSON.parse(readFileSync(join(rb1.archiveDir, "package.json"), "utf8")).version : "";
  const goneAfterUp = await waitGone(pB, 3000);
  check("B12 升级：先停旧实例 + runtimePaths 保留 + 同 opId 配对归档/备份", togOn2.ok === true && up1.ok === true && up1.version === "0.9.1" && goneAfterUp === true && regUp1.serviceEnabled === true && cfgUp.customMarker === "keep-me" && readFileSync(join(targetB, "output", "state.txt"), "utf8") === "output-keep-1" && rb1 && !!rb1.archiveDir && sameSuffix1 && oldPkgInArchive === "0.9.0" && rb1.fromVersion === "0.9.0" && rb1.toVersion === "0.9.1", JSON.stringify({ ok: up1.ok, rb: rb1 && { a: archBase1, b: bkBase1, from: rb1.fromVersion, to: rb1.toVersion } }));
  const srcB3 = makeFixture(join(base, "srcB3"), "0.9.2", pB, targetB, { withInstaller: false });
  const up2 = await mcp.installPlugin(ddB, srcB3, { profile: "local", home: homeB, agents: ["opencode"], runInstaller: false, force: true, confirmed: true, probeTimeoutMs: 300 });
  const regUp2 = mcp.readRegistry(ddB).plugins["plugin-glm"];
  const archDirAbs = join(ddB, "mcp-plugins", "_archive");
  const backupDirAbs = join(ddB, "backup");
  const archItems = existsSync(archDirAbs) ? readdirSync(archDirAbs).filter((n) => n.startsWith("plugin-glm-") && !n.endsWith(".zip") && !n.includes("adopt-marker")) : [];
  const bkItems = existsSync(backupDirAbs) ? readdirSync(backupDirAbs).filter((n) => n.startsWith("plugin-glm-")) : [];
  const archNewBase = regUp2.rollback && basename(regUp2.rollback.archiveDir);
  check("B13 再升级仅保留最新 1 份配对 + 删除旧配对", up2.ok === true && regUp2.version === "0.9.2" && archItems.length === 1 && bkItems.length === 1 && archItems[0] === archNewBase && archNewBase === basename(regUp2.rollback.backupDir) && archNewBase !== archBase1, JSON.stringify({ up: up2.ok, archItems, bkItems, rb: archNewBase }));
  const snapRbDry = treeHash(ddB) + "|" + treeHash(homeB);
  const rdDry = await mcp.rollbackPlugin(ddB, "plugin-glm", { home: homeB, dryRun: true });
  check("B14 rollback dry-run plan 且零写入", rdDry.ok === true && rdDry.dryRun === true && rdDry.fromVersion === "0.9.2" && rdDry.toVersion === "0.9.1" && rdDry.would && rdDry.would.restore && Array.isArray(rdDry.blockers) && (treeHash(ddB) + "|" + treeHash(homeB)) === snapRbDry, JSON.stringify({ ok: rdDry.ok, from: rdDry.fromVersion, to: rdDry.toVersion }));
  const cliRbDry = cliRun(["mcp", "rollback", "plugin-glm", "--dry-run", "--data-dir", ddB, "--json"]);
  check("B15 CLI rollback --dry-run exit0 且只读", cliRbDry.status === 0 && cliRbDry.json && cliRbDry.json.dryRun === true && cliRbDry.json.toVersion === "0.9.1" && cliRbDry.json.dataDir === ddB && (treeHash(ddB) + "|" + treeHash(homeB)) === snapRbDry, (cliRbDry.stdout || cliRbDry.stderr).slice(0, 140));
  const stB3 = await mcp.startPlugin(ddB, "plugin-glm", { home: homeB, probeTimeoutMs: 400 });
  const hB3 = await waitHealth(pB);
  if (hB3 && hB3.pid) trackPids.add(Number(hB3.pid));
  const cfgB3 = JSON.parse(readFileSync(cfgPathB, "utf8")); cfgB3.customMarker = "current-new"; writeFileSync(cfgPathB, JSON.stringify(cfgB3, null, 2) + "\n", "utf8");
  const rbReal = await mcp.rollbackPlugin(ddB, "plugin-glm", { home: homeB, restoreConfig: false });
  const curCfgAfterRb = JSON.parse(readFileSync(cfgPathB, "utf8"));
  const regAfterRb = mcp.readRegistry(ddB).plugins["plugin-glm"];
  const archAfterRb = regAfterRb && regAfterRb.rollback && regAfterRb.rollback.archiveDir;
  const archVersion = archAfterRb && existsSync(join(archAfterRb, "package.json")) ? JSON.parse(readFileSync(join(archAfterRb, "package.json"), "utf8")).version : "";
  check("B16 rollback 默认保留当前 config + runtimePaths + 当前版本成为新回滚备份", stB3.ok === true && rbReal.ok === true && rbReal.toVersion === "0.9.1" && regAfterRb.version === "0.9.1" && curCfgAfterRb.customMarker === "current-new" && readFileSync(join(targetB, "output", "state.txt"), "utf8") === "output-keep-1" && archVersion === "0.9.2" && !!archAfterRb && existsSync(archAfterRb), JSON.stringify({ st: stB3.ok, rbok: rbReal.ok, v: regAfterRb.version, marker: curCfgAfterRb.customMarker, archV: archVersion }));
  const cfgMut = JSON.parse(readFileSync(cfgPathB, "utf8")); cfgMut.customMarker = "mut-after-rb"; writeFileSync(cfgPathB, JSON.stringify(cfgMut, null, 2) + "\n", "utf8");
  const rbRestore = await mcp.rollbackPlugin(ddB, "plugin-glm", { home: homeB, restoreConfig: true, opId: "restore-test" });
  const cfgRestored = JSON.parse(readFileSync(cfgPathB, "utf8"));
  const regRestored = mcp.readRegistry(ddB).plugins["plugin-glm"];
  check("B17 rollback --restore-config 采用归档旧 config", rbRestore.ok === true && regRestored.version === "0.9.2" && cfgRestored.customMarker === "current-new", JSON.stringify({ ok: rbRestore.ok, v: regRestored.version, marker: cfgRestored.customMarker, err: rbRestore.error || "" }));
  const stUn = await mcp.startPlugin(ddB, "plugin-glm", { home: homeB, probeTimeoutMs: 400 });
  const unB = await mcp.uninstallPlugin(ddB, "plugin-glm", { profile: "local", home: homeB });
  const ocFileB = join(homeB, ".config", "opencode", "opencode.json");
  const ocTextB = existsSync(ocFileB) ? readFileSync(ocFileB, "utf8") : "";
  check("B18 uninstall 停止+归档含 output+撤宿主+删 registry", stUn.ok === true && unB.ok === true && !!unB.archived && existsSync(unB.archived) && existsSync(join(unB.archived, "config.json")) && existsSync(join(unB.archived, "output", "state.txt")) && !mcp.readRegistry(ddB).plugins["plugin-glm"] && !ocTextB.includes("plugin-glm"), JSON.stringify({ st: stUn.ok, un: unB.ok, arch: basename(unB.archived || ""), hostHas: ocTextB.includes("plugin-glm") }));

  // 1.5.14：升级路径也必须执行包内安装脚本（runInstaller=true 显式时即使 agents=[] 也执行）
  const pUpI = await freePort();
  const ddUpI = join(base, "ddUpI");
  const homeUpI = join(base, "homeUpI");
  const targetUpI = join(ddUpI, "mcp-plugins", "plugin-glm");
  const srcUpI1 = makeFixture(join(base, "srcUpI1"), "0.9.0", pUpI, targetUpI, { withInstaller: false });
  const insUpI = await mcp.installPlugin(ddUpI, srcUpI1, { profile: "local", home: homeUpI, agents: [], runInstaller: false, confirmed: true });
  const srcUpI2 = makeFixture(join(base, "srcUpI2"), "0.9.1", pUpI, targetUpI, { withInstaller: true });
  const upI = await mcp.installPlugin(ddUpI, srcUpI2, { profile: "local", home: homeUpI, agents: [], force: true, confirmed: true });
  const instEnvPath = join(targetUpI, "installer-env.json");
  check("升级默认执行包内安装脚本（省略 runInstaller 仍执行）", insUpI.ok === true && upI.ok === true && !!(upI.entry && upI.entry.installer) && upI.entry.installer.status === 0 && existsSync(instEnvPath), JSON.stringify({ ins: insUpI.ok, up: upI.ok, inst: upI.entry && upI.entry.installer && upI.entry.installer.status, marker: existsSync(instEnvPath), err: upI.error || "" }));
  const pUpF = await freePort();
  const ddUpF = join(base, "ddUpF");
  const homeUpF = join(base, "homeUpF");
  const targetUpF = join(ddUpF, "mcp-plugins", "plugin-glm");
  const srcUpF1 = makeFixture(join(base, "srcUpF1"), "0.9.0", pUpF, targetUpF, { withInstaller: false });
  const insUpF = await mcp.installPlugin(ddUpF, srcUpF1, { profile: "local", home: homeUpF, agents: [], runInstaller: false, confirmed: true });
  const srcUpF2 = makeFixture(join(base, "srcUpF2"), "0.9.1", pUpF, targetUpF, { withInstaller: true });
  writeFileSync(join(srcUpF2, "scripts", "mock-installer.mjs"), 'import { rmSync } from "node:fs"; import { join } from "node:path"; import { env as procEnv } from "node:process"; rmSync(join(procEnv.AGENT_MEMORY_PLUGIN_ROOT, "config.json"), { force: true });\n');
  const upF = await mcp.installPlugin(ddUpF, srcUpF2, { profile: "local", home: homeUpF, agents: [], runInstaller: true, force: true, confirmed: true });
  const regUpF = mcp.readRegistry(ddUpF).plugins["plugin-glm"];
  check("安装脚本破坏 runtimePaths → 拒绝提交并回滚旧版本/旧配置", insUpF.ok === true && upF.ok === false && /runtimePaths/.test(String(upF.error || "")) && upF.rolledBack && upF.rolledBack.dir === true && regUpF && regUpF.version === "0.9.0" && existsSync(join(targetUpF, "config.json")), JSON.stringify({ ins: insUpF.ok, up: upF.ok, err: upF.error || "", rb: upF.rolledBack, ver: regUpF && regUpF.version, cfg: existsSync(join(targetUpF, "config.json")) }));

  // ================= C. 托管开关 / 暂停 / 全局开关 / 外部实例 / Guardian =================
  const pC = await freePort();
  const ddC = join(base, "ddC");
  const homeC = join(base, "homeC");
  const targetC = join(ddC, "mcp-plugins", "plugin-glm");
  const srcC = makeFixture(join(base, "srcC"), "0.9.0", pC, targetC, { withInstaller: false });
  const insC = await mcp.installPlugin(ddC, srcC, { profile: "local", home: homeC, agents: ["opencode"], runInstaller: false, confirmed: true });
  const cOn = await mcp.togglePlugin(ddC, "plugin-glm", true, { home: homeC, probeTimeoutMs: 300 });
  const hC = await waitHealth(pC);
  if (hC && hC.pid) trackPids.add(Number(hC.pid));
  const gOff = await mcp.setGlobalEnabled(ddC, false);
  const goneG = await waitGone(pC, 5000);
  const regG = mcp.readRegistry(ddC);
  const sGlobOff = await mcp.startPlugin(ddC, "plugin-glm", { home: homeC, probeTimeoutMs: 200 });
  const gOn = await mcp.setGlobalEnabled(ddC, true);
  const hC2 = await waitHealth(pC, 8000);
  if (hC2 && hC2.pid) trackPids.add(Number(hC2.pid));
  check("C1 全局关停托管运行实例+拒绝启动+保留 serviceEnabled+重开恢复", insC.ok === true && cOn.ok === true && !!hC && gOff.enabled === false && (gOff.stopped || []).includes("plugin-glm") && goneG === true && regG.enabled === false && regG.plugins["plugin-glm"].serviceEnabled === true && sGlobOff.ok === false && sGlobOff.code === "global-disabled" && gOn.enabled === true && (gOn.started || []).includes("plugin-glm") && !!hC2, JSON.stringify({ off: gOff.stopped, on: gOn.started, s: sGlobOff.code, h2: !!hC2 }));
  const cOff = await mcp.togglePlugin(ddC, "plugin-glm", false, { home: homeC });
  await waitGone(pC, 4000);
  const manualC = spawnManualServer(targetC);
  const hManual = await waitHealth(pC);
  if (hManual && hManual.pid) trackPids.add(Number(hManual.pid));
  const refU = await mcp.refreshPlugins(ddC, { probeTimeoutMs: 500 });
  const listU = mcp.listPlugins(ddC, { home: homeC }).items[0];
  const stOffExt = await mcp.startPlugin(ddC, "plugin-glm", { home: homeC, probeTimeoutMs: 300 });
  const hStill = await httpCall(pC, "/health");
  const stopExt = await mcp.stopPlugin(ddC, "plugin-glm", { home: homeC });
  const hStill2 = await httpCall(pC, "/health");
  check("C2 开关 OFF：手动外部实例标 external-unmanaged 不受保护，ALM 拒绝启动/不采纳/不杀", cOff.ok === true && !!hManual && refU.ok === true && listU && listU.state === "external-unmanaged" && listU.externalUnmanaged === true && listU.running === true && String(listU.pill).includes("不受保护") && stOffExt.ok === false && stOffExt.code === "service-disabled" && hStill.status === 200 && stopExt.ok === true && hStill2.status === 200, JSON.stringify({ state: listU && listU.state, st: stOffExt.code, still: hStill2.status }));
  const cReOn = await mcp.togglePlugin(ddC, "plugin-glm", true, { home: homeC, probeTimeoutMs: 400 });
  const lockAdopt = mcp.readRunLock(ddC, "plugin-glm");
  const hAdopt = await httpCall(pC, "/health");
  check("C3 重新打开托管：采纳同 root 外部实例不重复拉起（pid 不变、锁写 health.pid）", cReOn.ok === true && cReOn.adopted === true && hAdopt.status === 200 && lockAdopt && Number(lockAdopt.pid) === Number(hAdopt.json && hAdopt.json.pid) && Number(hAdopt.json && hAdopt.json.pid) === Number(manualC.pid || 0), JSON.stringify({ ok: cReOn.ok, adopted: cReOn.adopted, lock: lockAdopt && lockAdopt.pid, pid: hAdopt.json && hAdopt.json.pid, manual: manualC.pid }));
  const pauseC = await mcp.stopPlugin(ddC, "plugin-glm", { home: homeC, confirmTimeoutMs: 300 });
  const regPaused = mcp.readRegistry(ddC).plugins["plugin-glm"];
  const gonePause = await waitGone(pC, 4000);
  const startBlocked = await mcp.startPlugin(ddC, "plugin-glm", { home: homeC, probeTimeoutMs: 300 });
  const startResume = await mcp.resumePlugin(ddC, "plugin-glm", { home: homeC, probeTimeoutMs: 300 });
  const hResume = await waitHealth(pC);
  const regResumed = mcp.readRegistry(ddC).plugins["plugin-glm"];
  if (hResume && hResume.pid) trackPids.add(Number(hResume.pid));
  check("C4 stop 置 pausedByUser=true（托管开·已暂停），start 拒绝，显式 resume 恢复", pauseC.ok === true && regPaused.pausedByUser === true && gonePause === true && startBlocked.ok === false && startBlocked.code === "paused-by-user" && startResume.ok === true && regResumed.pausedByUser === false && !!hResume, JSON.stringify({ p: pauseC.ok, paused: regPaused.pausedByUser, blocked: startBlocked.code || "", s: startResume.ok, resumedPaused: regResumed.pausedByUser }));
  const cOffFinal = await mcp.togglePlugin(ddC, "plugin-glm", false, { home: homeC });
  await waitGone(pC, 4000);
  const regC = mcp.readRegistry(ddC);
  const entryC = regC.plugins["plugin-glm"];
  entryC.serviceEnabled = true;
  entryC.pausedByUser = false;
  entryC.guard = { state: "active", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: 0 };
  entryC.hashes = {};
  entryC.manifest.lifecycle.start = { command: "node", args: ["scripts\\missing-start.mjs"], cwd: ".", timeoutMs: 1500 };
  entryC.manifest.lifecycle.stop = { command: "node", args: ["scripts\\stop.mjs"], cwd: ".", timeoutMs: 2000 };
  mcp.writeRegistry(ddC, regC);
  const gt1 = await mcp.guardianTick(ddC, { home: homeC, probeTimeoutMs: 150 });
  let gEntry = mcp.readRegistry(ddC).plugins["plugin-glm"].guard;
  const g1 = { state: gEntry.state, attempts: gEntry.attempts, delay: gEntry.nextAttemptAt - Date.now() };
  const resetNext = () => { const rr = mcp.readRegistry(ddC); rr.plugins["plugin-glm"].guard.nextAttemptAt = 0; mcp.writeRegistry(ddC, rr); };
  resetNext();
  await mcp.guardianTick(ddC, { home: homeC, probeTimeoutMs: 150 });
  gEntry = mcp.readRegistry(ddC).plugins["plugin-glm"].guard;
  const g2 = { state: gEntry.state, attempts: gEntry.attempts, delay: gEntry.nextAttemptAt - Date.now() };
  resetNext();
  await mcp.guardianTick(ddC, { home: homeC, probeTimeoutMs: 150 });
  gEntry = mcp.readRegistry(ddC).plugins["plugin-glm"].guard;
  const g3 = { state: gEntry.state, attempts: gEntry.attempts };
  const gt4 = await mcp.guardianTick(ddC, { home: homeC, probeTimeoutMs: 150 });
  const logG = existsSync(join(ddC, "logs", "mcp-plugins.log")) ? readFileSync(join(ddC, "logs", "mcp-plugins.log"), "utf8") : "";
  check("C5 Guardian 失败退避（3s/10s）→3 次后 failed 停止自动尝试 + 日志", gt1.ok === true && g1.state === "retrying" && g1.attempts === 1 && g1.delay > 1500 && g1.delay <= 3500 && g2.state === "retrying" && g2.attempts === 2 && g2.delay > 8000 && g2.delay <= 11000 && g3.state === "failed" && g3.attempts === 3 && gt4.ok === true && (gt4.checked || 0) === 0 && /guardian plugin-glm start-failed attempts=3/.test(logG), JSON.stringify({ g1, g2, g3, checked4: gt4.checked }));
  const pG = await freePort();
  const ddG = join(base, "ddG");
  const homeG = join(base, "homeG");
  const targetG = join(ddG, "mcp-plugins", "plugin-glm");
  const srcG = makeFixture(join(base, "srcG"), "0.9.0", pG, targetG, { withInstaller: false });
  const insG = await mcp.installPlugin(ddG, srcG, { profile: "local", home: homeG, agents: [], runInstaller: false, confirmed: true });
  const regG2 = mcp.readRegistry(ddG);
  regG2.plugins["plugin-glm"].serviceEnabled = true;
  regG2.plugins["plugin-glm"].pausedByUser = false;
  regG2.plugins["plugin-glm"].guard = { state: "active", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: 0 };
  mcp.writeRegistry(ddG, regG2);
  const slowSrv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, plugin: "plugin-glm", version: "0.9.0", pid: process.pid, port: pG, root: targetG, ready: true, scheduler: { running: true, intervalMs: 5000, heartbeatAt: new Date().toISOString(), lastTickAt: new Date().toISOString(), queueDepth: 0, activeTasks: 0, lastError: "" }, logBytes: { agentAudit: 1, scheduler: 2, total: 3 } }));
      }, 1400);
      return;
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise((r) => slowSrv.listen(pG, "127.0.0.1", r));
  const gtSlow = await mcp.guardianTick(ddG, { home: homeG });
  const regSlow = mcp.readRegistry(ddG).plugins["plugin-glm"];
  await new Promise((r) => slowSrv.close(r));
  check("C5b Guardian 默认探测容忍慢 /health（1.4s > 旧 1.2s 上限）不误判重启", insG.ok === true && gtSlow.ok === true && gtSlow.checked === 1 && (gtSlow.restarted || []).length === 0 && regSlow.guard.state === "active" && regSlow.guard.attempts === 0 && regSlow.lastHealth === "healthy", JSON.stringify({ ins: insG.ok, checked: gtSlow.checked, restarted: gtSlow.restarted, guard: regSlow.guard, lastHealth: regSlow.lastHealth }));
  check("C6 toggle off 后清理运行（cOffFinal）", cOffFinal.ok === true, JSON.stringify({ ok: cOffFinal.ok }));

  // ================= D. 预置 inspect/adopt + legacy/foreign/other-root blocker =================
  const pD = await freePort();
  const ddD = join(base, "ddD");
  const homeD = join(base, "homeD");
  const targetD = join(ddD, "mcp-plugins", "plugin-glm");
  const srcD = makeFixture(join(base, "srcD"), "0.9.0", pD, targetD, { withInstaller: false });
  copyDir(srcD, targetD);
  write(join(targetD, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: pD, customMarker: "preseed-keep" }, null, 2));
  write(join(targetD, "output", "preserve.txt"), "preseed-output");
  write(join(targetD, ".preseed.json"), JSON.stringify({ schema: 1, reservedFor: "agent-local-memory", pluginId: "plugin-glm", version: "0.9.0", createdAt: new Date().toISOString(), source: "plugin-glm-installer" }, null, 2));
  const inspD = await mcp.inspectReservedPlugin(ddD, { home: homeD });
  check("D1 inspect 发现预留目录/参数/marker/adoptable", inspD.ok === true && inspD.found === true && inspD.version === "0.9.0" && inspD.params.mcpPort === pD && inspD.params.mcpHost === "127.0.0.1" && inspD.marker.valid === true && inspD.adoptable === true && inspD.registry.installed === false && inspD.would && inspD.would.adopt === true, JSON.stringify({ found: inspD.found, params: inspD.params, marker: inspD.marker, adopt: inspD.adoptable }));
  const snapD = treeHash(ddD) + "|" + treeHash(homeD);
  const cliAdoptDry = cliRun(["mcp", "adopt", "--dir", targetD, "--agents", "opencode", "--dry-run", "--data-dir", ddD, "--json"]);
  const cliInspect = cliRun(["mcp", "inspect", "--data-dir", ddD, "--json"]);
  check("D2 CLI adopt --dry-run / inspect 零写入", cliAdoptDry.status === 0 && cliAdoptDry.json && cliAdoptDry.json.dryRun === true && cliAdoptDry.json.adopt === true && cliAdoptDry.json.dataDir === ddD && cliInspect.status === 0 && cliInspect.json && cliInspect.json.found === true && (treeHash(ddD) + "|" + treeHash(homeD)) === snapD, (cliAdoptDry.stdout || cliAdoptDry.stderr).slice(0, 160));
  const adoptD = await mcp.adoptPlugin(ddD, targetD, { home: homeD, agents: ["opencode"], confirmed: true, serviceEnabled: false });
  const regD = mcp.readRegistry(ddD).plugins["plugin-glm"];
  const cfgD = JSON.parse(readFileSync(join(targetD, "config.json"), "utf8"));
  const ocD = existsSync(join(homeD, ".config", "opencode", "opencode.json")) ? readFileSync(join(homeD, ".config", "opencode", "opencode.json"), "utf8") : "";
  const archD = join(ddD, "mcp-plugins", "_archive");
  const markerArchivedD = existsSync(archD) && readdirSync(archD).some((n) => n.startsWith("plugin-glm-adopt-marker-"));
  check("D3 adopt 接管：managed/adoptedFromPreseed、保留 config/output、归档 marker、写宿主", adoptD.ok === true && adoptD.adopt === true && adoptD.version === "0.9.0" && regD && regD.managed === true && regD.adoptedFromPreseed === true && regD.serviceEnabled === false && cfgD.customMarker === "preseed-keep" && readFileSync(join(targetD, "output", "preserve.txt"), "utf8") === "preseed-output" && !existsSync(join(targetD, ".preseed.json")) && markerArchivedD && ocD.includes("plugin-glm") && ocD.includes(String(pD)), JSON.stringify({ ok: adoptD.ok, err: adoptD.error || "", reg: regD && { managed: regD.managed, preseed: regD.adoptedFromPreseed, svc: regD.serviceEnabled }, markerArchived: markerArchivedD, hostHas: ocD.includes("plugin-glm") }));
  const stDoff = await mcp.startPlugin(ddD, "plugin-glm", { home: homeD, probeTimeoutMs: 200 });
  const cliListD = cliRun(["mcp", "list", "--data-dir", ddD, "--json"]);
  check("D4 adopt(OFF) 后 start 拒绝 + CLI list 字段", stDoff.ok === false && stDoff.code === "service-disabled" && cliListD.status === 0 && cliListD.json && cliListD.json.items[0] && cliListD.json.items[0].serviceEnabled === false && cliListD.json.items[0].adoptedFromPreseed === true && ("health" in cliListD.json.items[0]) && ("runtimePaths" in cliListD.json.items[0]) && ("rollback" in cliListD.json.items[0]) && ("preseed" in cliListD.json.items[0]), JSON.stringify({ st: stDoff.code, item: cliListD.json && cliListD.json.items[0] && { svc: cliListD.json.items[0].serviceEnabled, preseed: cliListD.json.items[0].adoptedFromPreseed } }));
  const togD = await mcp.togglePlugin(ddD, "plugin-glm", true, { home: homeD, probeTimeoutMs: 300 });
  const hD = await waitHealth(pD);
  if (hD && hD.pid) trackPids.add(Number(hD.pid));
  const cliProbeD = cliRun(["mcp", "probe", "plugin-glm", "--data-dir", ddD, "--json"]);
  check("D5 adopt 后开启托管启动 + CLI probe healthy", togD.ok === true && !!hD && cliProbeD.status === 0 && cliProbeD.json && cliProbeD.json.state === "healthy", JSON.stringify({ ok: togD.ok, hp: !!hD, probe: cliProbeD.json && cliProbeD.json.state }));
  await mcp.togglePlugin(ddD, "plugin-glm", false, { home: homeD });
  await waitGone(pD, 4000);
  const ddNoMk = join(base, "ddNoMk");
  const targetNoMk = join(ddNoMk, "mcp-plugins", "plugin-glm");
  const srcNoMk = makeFixture(join(base, "srcNoMk"), "0.9.0", await freePort(), targetNoMk, { withInstaller: false });
  copyDir(srcNoMk, targetNoMk);
  const adNoMk = await mcp.adoptPlugin(ddNoMk, targetNoMk, { home: homeD, agents: ["opencode"] });
  const adBadMk = await mcp.adoptPlugin(ddNoMk, targetNoMk, { home: homeD, agents: ["opencode"], allowUnmarked: true });
  const planNoMk = await mcp.installPlugin(ddNoMk, srcNoMk, { profile: "local", home: homeD, agents: [], dryRun: true });
  check("D6 adopt 缺失 marker 拒接管 + install blocker target-exists-unmanaged", adNoMk.ok === false && adNoMk.code === "preseed-marker-missing" && planNoMk.ok === false && planNoMk.blockers.some((b) => b.code === "target-exists-unmanaged"), JSON.stringify({ a: adNoMk.code, b: planNoMk.blockers }));
  check("D7 adopt 未显式确认 allowUnmarked 仍拒绝", adBadMk.ok === false && adBadMk.code === "preseed-marker-missing", JSON.stringify({ ok: adBadMk.ok, code: adBadMk.code }));

  const legacySrv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, version: "0.8.12", pid: 16836, root: "C:\\old-plugin-glm", port: 9030 })); });
  const pLegacy = await freePort();
  await new Promise((r) => legacySrv.listen(pLegacy, "127.0.0.1", r));
  const ddL = join(base, "ddL");
  const targetL = join(ddL, "mcp-plugins", "plugin-glm");
  const srcL = makeFixture(join(base, "srcL"), "0.9.0", pLegacy, targetL, { withInstaller: false });
  const planL = await mcp.installPlugin(ddL, srcL, { profile: "local", home: homeD, agents: [], dryRun: true, probeTimeoutMs: 600 });
  const bL = planL.blockers && planL.blockers[0];
  check("D8 legacy 0.8.12（无 plugin 字段）dry-run blocker legacy-plugin-running", planL.ok === false && bL && bL.code === "legacy-plugin-running" && Number(bL.pid) === 16836 && bL.version === "0.8.12" && bL.root === "C:\\old-plugin-glm" && !existsSync(ddL), JSON.stringify(bL));
  const insL = await mcp.installPlugin(ddL, srcL, { profile: "local", home: homeD, agents: [], probeTimeoutMs: 600 });
  check("D9 legacy 实际安装拒绝且不建 target/注册表", insL.ok === false && insL.code === "legacy-plugin-running" && !existsSync(targetL) && !mcp.readRegistry(ddL).plugins["plugin-glm"], JSON.stringify({ ok: insL.ok, code: insL.code }));
  await new Promise((r) => legacySrv.close(r));
  const foreignSrv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ hello: "other-service" })); });
  const pForeign = await freePort();
  await new Promise((r) => foreignSrv.listen(pForeign, "127.0.0.1", r));
  const ddF = join(base, "ddF");
  const targetF = join(ddF, "mcp-plugins", "plugin-glm");
  const srcF = makeFixture(join(base, "srcF"), "0.9.0", pForeign, targetF, { withInstaller: false });
  const planF = await mcp.installPlugin(ddF, srcF, { profile: "local", home: homeD, agents: [], dryRun: true, probeTimeoutMs: 600 });
  check("D10 端口被非 plugin-glm 200 JSON 占用 → health-foreign blocker", planF.ok === false && planF.blockers.some((b) => b.code === "health-foreign"), JSON.stringify(planF.blockers));
  await new Promise((r) => foreignSrv.close(r));
  const otherRootSrv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, plugin: "plugin-glm", version: "0.9.0", pid: 1, port: 1, root: "C:\\another-root", ready: true, scheduler: { running: true, heartbeatAt: new Date().toISOString(), intervalMs: 5000, queueDepth: 0, activeTasks: 0, lastError: "" }, logBytes: { agentAudit: 0, scheduler: 0, total: 0 } }));
  });
  const pOther = await freePort();
  await new Promise((r) => otherRootSrv.listen(pOther, "127.0.0.1", r));
  const ddO = join(base, "ddO");
  const targetO = join(ddO, "mcp-plugins", "plugin-glm");
  const srcO = makeFixture(join(base, "srcO"), "0.9.0", pOther, targetO, { withInstaller: false });
  const planO = await mcp.installPlugin(ddO, srcO, { profile: "local", home: homeD, agents: [], dryRun: true, probeTimeoutMs: 600 });
  check("D11 另一安装同根/root 不一致 → health-other-root blocker", planO.ok === false && planO.blockers.some((b) => b.code === "health-other-root"), JSON.stringify(planO.blockers));
  await new Promise((r) => otherRootSrv.close(r));

  // ================= E. GitHub asset 规则 / GUI 合同 =================
  clearGithubCache();
  const relMod = { tag_name: "v0.9.0", assets: [], zipball_url: "https://api.github.com/repos/Chenxg-2024/plugin-glm/zipball/v0.9.0", name: "plugin-glm 0.9.0" };
  let latestCalls = 0;
  const fakeGh = async (url) => {
    latestCalls++;
    if (String(url).includes("/releases/latest")) return new Response(JSON.stringify(relMod), { status: 200, headers: { "content-type": "application/json" } });
    throw new Error("unexpected download in dry-run: " + url);
  };
  const ddGh = join(base, "ddGhDry");
  const ghDry = await installLatestPlugin(ddGh, "Chenxg-2024/plugin-glm", { fetchImpl: fakeGh, dryRun: true, home: homeD, agents: ["opencode"] });
  check("E1 GitHub 0.9.0 无 asset：dry-run ok:false + blocker github-asset-missing 零下载零写入", ghDry.ok === false && ghDry.dryRun === true && ghDry.code === "github-asset-missing" && ghDry.blockers && ghDry.blockers[0].code === "github-asset-missing" && !existsSync(ddGh) && latestCalls === 1, JSON.stringify({ ok: ghDry.ok, code: ghDry.code, calls: latestCalls }));
  clearGithubCache();
  const ghZipAllow = await installLatestPlugin(ddGh, "Chenxg-2024/plugin-glm", { fetchImpl: fakeGh, dryRun: true, allowZipball: true, home: homeD, agents: ["opencode"] });
  check("E2 GitHub --allow-zipball 显式放行 dry-run 标注非官方 digest", ghZipAllow.ok === true && ghZipAllow.dryRun === true && ghZipAllow.github.digestKind === "non-official" && (ghZipAllow.warnings || []).some((w) => /非官方/.test(w)) && !existsSync(ddGh), JSON.stringify({ ok: ghZipAllow.ok, dk: ghZipAllow.github && ghZipAllow.github.digestKind, w: ghZipAllow.warnings }));
  const appJs = readFileSync(join(ROOT, "gui", "app.js"), "utf8");
  const serverJs = readFileSync(join(ROOT, "engine", "gui-server.mjs"), "utf8");
  check("E3 GUI 路由齐全（rollback/probe/inspect/adopt/capabilities/confirm）", ['"/api/mcp-plugins/rollback"', '"/api/mcp-plugins/probe"', '"/api/mcp-plugins/inspect"', '"/api/mcp-plugins/adopt"'].every((s) => serverJs.includes(s)) && serverJs.includes("readPluginLog") && appJs.includes("/api/mcp-plugins/rollback") && appJs.includes("/api/mcp-plugins/probe") && appJs.includes("/api/mcp-plugins/inspect") && appJs.includes("/api/mcp-plugins/adopt"));
  check("E4 GUI 卡片含健康详情/探测/回滚/托管开关/预置接管入口/dry-run 计划", ["健康：", "scheduler=", "guard=", "刷新健康", "回滚", "托管运行（保护）", "已暂停", "手动运行（不受保护）", "检查预留目录", "接管 dry-run", "接管并开启托管运行", "安装/接管 dry-run 计划", "data-adopt-run", "data-mcp-preseed"].every((s) => appJs.includes(s)), "markers");
  check("E4b GUI 未纳管外部实例提示（发现未纳管/已登记 0 个/去纳管引导）+ /api/mcp-plugins/inspect 支持 port 参数 + external 字段", ["发现未纳管", "已登记 ${items.length}", "未纳管运行实例", "scripts\\\\start.bat -stop", "matchingReserved"].every((s) => appJs.includes(s)) && appJs.includes("insp.external") && serverJs.includes("port 必须为 1–65535 的整数") && serverJs.includes("inspectReservedPlugin(dd, { home: homedir(), ...(port !== undefined ? { port } : {}) })"));
  check("E4c inspectReservedPlugin 去短路：found=false 也 probe 外部实例 + 缺 root matchingReserved=null + pid 兜底", serverJs.includes("inspectReservedPlugin") && readFileSync(join(ROOT, "engine", "mcp-plugins.mjs"), "utf8").includes("probeExternalGlm") && readFileSync(join(ROOT, "engine", "mcp-plugins.mjs"), "utf8").includes("matchingReserved"));
  const confirmCount = (serverJs.match(/code: "confirm"/g) || []).length;
  check("E5 GUI 写端点均带 confirm 校验", ["/api/mcp-plugins/toggle", "/api/mcp-plugins/agents", "/api/mcp-plugins/autostart", "/api/mcp-plugins/enabled", "/api/mcp-plugins/start", "/api/mcp-plugins/stop", "/api/mcp-plugins/rollback", "/api/mcp-plugins/adopt"].every((pth) => serverJs.includes(pth)) && confirmCount >= 6, String(confirmCount));
  check("E6 docs/help 暴露新 mcp 命令", ["mcp capabilities", "mcp rollback", "mcp adopt", "mcp probe", "mcp inspect", "mcp log"].every((s) => readFileSync(join(ROOT, "engine", "cli.mjs"), "utf8").includes(s)));

  for (const pid of trackPids) killPid(pid);
} finally {
  for (const pid of trackPids) killPid(pid);
  await sleep(300);
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nMCP PLUGIN PROTOCOL FAIL " + fail : "\nMCP PLUGIN PROTOCOL OK");
process.exit(fail ? 1 : 0);
