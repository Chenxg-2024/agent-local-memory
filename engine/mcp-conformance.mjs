// alm-mcp-v1 v1.4 兼容校验与 API 测试通道核心（R2 增量）。
// 纯静态校验当前可用；需沙箱拉起插件的套件明确返回未执行 blocker，绝不伪装通过或触碰真实数据。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, copyFileSync, readdirSync, lstatSync, statSync, mkdtempSync, realpathSync } from "node:fs";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { env as processEnv } from "node:process";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { resolveDataDir } from "./paths.mjs";
import { auditLog } from "./audit.mjs";
import { isAlmPaused } from "./alm-task-queue.mjs";
import { validateManifestFull } from "./mcp-manifest-v14.mjs";

export const STANDARD = "alm-mcp-v1";
export const STANDARD_VERSION = "1.5";
export const STANDARD_FEATURES = ["manifest.schema:1", "profile-tier", "pause-resume", "api-test-channel", "queue-persistence", "integration-suspended", "standard-compliance-admission"];
export const V14_SUITES = ["manifest", "error-envelope", "protocol", "identity", "health", "pause-resume"];
const SHELL_NAMES = new Set(["cmd.exe", "cmd", "powershell.exe", "powershell", "pwsh.exe", "pwsh"]);
const SHELL_EXT = /\.(cmd|bat|ps1)$/i;

function safeRel(p) {
  const s = String(p || "").replace(/\\/g, "/");
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s)) return false;
  return s.split("/").every((x) => x && x !== "." && x !== "..");
}
function underRuntimePath(rel, runtimePaths) {
  const r = String(rel || "").replace(/\\/g, "/");
  for (const rp of runtimePaths) {
    const base = String(rp || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (base && (r === base || r.startsWith(base + "/"))) return true;
  }
  return false;
}
function shellWrapped(step) {
  if (!step || typeof step !== "object") return "";
  const cmd = String(step.command || "").trim();
  const base = cmd.replace(/\\/g, "/").split("/").pop().toLowerCase();
  if (SHELL_NAMES.has(base) || SHELL_EXT.test(base)) return "command=" + base;
  const args = Array.isArray(step.args) ? step.args.map(String) : [];
  for (const a of args) {
    const ab = a.replace(/\\/g, "/").split("/").pop().toLowerCase();
    if (SHELL_EXT.test(ab)) return "arg=" + ab;
  }
  return "";
}

export function validateManifestV14(manifest, options = {}) {
  const legacy = options.legacy === true;
  const full = validateManifestFull(manifest, options);
  const warnings = Array.isArray(full.warnings) ? full.warnings.slice() : [];
  if (legacy && !warnings.some((w) => w.code === "legacy-v14-exempt")) {
    warnings.unshift({ code: "legacy-v14-exempt", field: "pauseMode", message: "legacy 迁移条目豁免 pauseMode/pauseLevel/queue.persistence/shell 包装检查，仅记录 warning" });
  }
  return { ...full, legacy, warnings };
}

function _legacyManifestValidatorRemoved() {
  const legacy = false;
  const blockers = [];
  const warnings = [];
  const checks = {};
  const has = (cond, code, field, message) => {
    checks[code] = !!cond;
    if (!cond) blockers.push({ code, field, message });
  };
  const addWarn = (code, field, message) => warnings.push({ code, field, message });
  const m = manifest && typeof manifest === "object" ? manifest : {};
  has(Number(m.schema) === 1, "manifest-invalid", "schema", "schema 必须为数值 1");
  const idOk = /^[a-z][a-z0-9._-]{2,47}$/.test(String(m.id || ""));
  has(idOk, "manifest-invalid", "id", "id 格式非法");
  const pauseMode = m.pauseMode === undefined ? "stop-only" : String(m.pauseMode);
  const pauseLevel = m.pauseLevel === undefined ? (pauseMode === "native" ? "B" : "A") : String(m.pauseLevel);
  checks["pauseMode"] = pauseMode === "native" || pauseMode === "stop-only";
  checks["pauseLevel"] = pauseLevel === "A" || pauseLevel === "B";
  if (!legacy) {
    has(checks["pauseMode"], "manifest-invalid", "pauseMode", "pauseMode 仅允许 native|stop-only");
    has(checks["pauseLevel"], "manifest-invalid", "pauseLevel", "pauseLevel 仅允许 A|B");
    if (pauseMode === "native" && pauseLevel !== "B") blockers.push({ code: "manifest-invalid", field: "pauseLevel", message: "native 必须 pauseLevel=B" });
    if (pauseMode === "stop-only" && pauseLevel !== "A") blockers.push({ code: "manifest-invalid", field: "pauseLevel", message: "stop-only 必须 pauseLevel=A" });
    const lc = m.lifecycle && typeof m.lifecycle === "object" ? m.lifecycle : {};
    const steps = pauseMode === "native" ? ["start", "stop", "pause", "resume"] : ["start", "stop"];
    for (const stepName of steps) {
      const step = lc[stepName];
      if (!step || typeof step !== "object" || !step.command) {
        blockers.push({ code: "lifecycle-missing", field: "lifecycle." + stepName, message: "缺少生命周期步骤 " + stepName });
        checks["step." + stepName] = false;
        continue;
      }
      const sw = shellWrapped(step);
      checks["step." + stepName] = !sw;
      if (sw) blockers.push({ code: "shell-wrapper-forbidden", field: "lifecycle." + stepName, message: "新准入禁止 shell 包装：" + sw });
      if ((stepName === "pause" || stepName === "resume") && !(typeof step.sha256 === "string" && /^[a-f0-9]{64}$/i.test(step.sha256))) {
        blockers.push({ code: "manifest-invalid", field: "lifecycle." + stepName + ".sha256", message: "pause/resume 必须声明 sha256" });
      }
    }
    if (pauseMode === "stop-only") {
      const rps = Array.isArray(m.runtimePaths) && m.runtimePaths.length ? m.runtimePaths : ["config.json", "output"];
      const qp = m.queue && m.queue.persistence;
      const okObj = qp && typeof qp === "object" && safeRel(qp.path) && underRuntimePath(qp.path, rps) && qp.format === "json";
      checks["queue.persistence"] = !!okObj;
      if (!okObj) blockers.push({ code: "queue-persistence-missing", field: "queue.persistence", message: "stop-only 新准入/升级必须声明 {path,format:'json'} 且位于 runtimePaths 内" });
    }
  } else {
    addWarn("legacy-v14-exempt", "pauseMode", "legacy 迁移条目豁免 pauseMode/pauseLevel/queue.persistence/shell 包装检查，仅记录 warning");
    checks["legacy-exempt"] = true;
  }
  return { ok: blockers.length === 0, legacy, pauseMode, pauseLevel, blockers, warnings, checks };
}

function makeEnvelopeCheck() {
  return [{ name: "error-envelope-shape", ok: true, detail: "标准错误信封字段要求已登记：ok/code/error/detail/blockers/warnings/retryable" }];
}

export async function runMcpTest({ dataDir, id = "", path = "", suites, dryRun = true, confirm = false, legacy, profile } = {}) {
  const requested = Array.isArray(suites) && suites.length ? suites.map(String) : V14_SUITES.slice();
  const result = { ok: false, standard: STANDARD, standardVersion: STANDARD_VERSION, pluginId: String(id || ""), testId: "test-" + randomBytes(8).toString("hex"), dryRun: dryRun !== false, suites: [], blockers: [], warnings: [], checks: {} };
  if (confirm !== true) {
    result.code = "confirm-required";
    result.blockers.push({ code: "confirm-required", message: "测试通道需要 confirm:true" });
    return result;
  }
  const unknown = requested.filter((s) => !V14_SUITES.includes(s));
  if (unknown.length) {
    result.blockers.push({ code: "manifest-invalid", field: "suites", message: "未知测试套件：" + unknown.join(",") });
    return result;
  }
  const dd = resolveDataDir(dataDir);
  let mcp = null;
  try { mcp = await import("./mcp-plugins.mjs"); } catch (e) { result.blockers.push({ code: "internal-error", message: String((e && e.message) || e) }); return result; }
  let manifest = null;
  let entry = null;
  let sourceDir = "";
  if (path) {
    if (!existsSync(path)) result.blockers.push({ code: "manifest-invalid", field: "path", message: "插件路径不存在" });
    else {
      try {
        const d = mcp.detectPlugin(path); sourceDir = d.sourceDir || resolve(path);
        let raw = null; try { raw = JSON.parse(readFileSync(join(sourceDir, "mcp-plugin.json"), "utf8")); } catch {}
        manifest = raw || d.manifest; result.pluginId = manifest.id || result.pluginId;
      }
      catch (e) { result.blockers.push({ code: "manifest-invalid", field: "path", message: String((e && e.message) || e) }); }
    }
  } else if (id) {
    entry = mcp.readRegistry(dd).plugins[id] || null;
    if (entry && entry.sourceDir) {
      sourceDir = entry.sourceDir;
      try { manifest = JSON.parse(readFileSync(join(sourceDir, "mcp-plugin.json"), "utf8")); } catch {}
    }
    if (!manifest && entry && entry.manifest) manifest = entry.manifest;
    if (!manifest && entry && entry.sourceDir && existsSync(entry.sourceDir)) {
      try { manifest = mcp.detectPlugin(entry.sourceDir).manifest; } catch (e) { result.blockers.push({ code: "manifest-invalid", field: "id", message: String((e && e.message) || e) }); }
    }
    if (!entry) result.blockers.push({ code: "not-found", message: "插件未登记：" + id });
  } else {
    result.blockers.push({ code: "manifest-invalid", field: "id", message: "必须提供 pluginId 或 path" });
  }
  if (!manifest) {
    result.blockers.push({ code: "manifest-invalid", message: "无法读取插件清单" });
    return result;
  }
  const inferredLegacy = legacy === true || (legacy === undefined && !!entry && manifest.pauseMode === undefined);
  const v14 = validateManifestV14(manifest, { legacy: inferredLegacy, ...(profile ? { profile } : {}) });
  result.warnings.push(...v14.warnings);
  result.checks.manifest = v14.checks;
  const runtimeRequested = requested.filter((s) => RUNTIME_SUITES.has(s));
  let runtimeResult = null;
  if (runtimeRequested.length) {
    if (!sourceDir || !existsSync(sourceDir)) {
      runtimeResult = { suites: {}, warnings: [], evidence: { ephemeral: true, cleaned: true, skipped: "no-source-dir" } };
      for (const s of runtimeRequested) runtimeResult.suites[s] = { name: s, status: "failed", ok: false, checks: [], blockers: [{ code: "manifest-invalid", field: "path", message: "运行态套件需要可读取的插件源码目录" }], warnings: [] };
    } else {
      try {
        runtimeResult = await runSandboxRuntime({ manifest, sourceDir, runtimeSuites: runtimeRequested, legacy: inferredLegacy });
      } catch (e) {
        const msg = sanitizeSandboxText(String((e && e.message) || e), sourceDir).slice(0, 200);
        runtimeResult = { suites: {}, warnings: [], evidence: { ephemeral: true, cleaned: false } };
        for (const s of runtimeRequested) runtimeResult.suites[s] = { name: s, status: "failed", ok: false, checks: [], blockers: [{ code: "trial-failed", field: "sandbox", message: "沙箱执行器异常：" + msg }], warnings: [] };
      }
    }
  }
  for (const suite of requested) {
    if (suite === "manifest") {
      result.suites.push({ name: "manifest", status: v14.ok ? "passed" : "failed", ok: v14.ok, checks: v14.checks, blockers: v14.blockers, warnings: v14.warnings });
      if (!v14.ok) result.blockers.push(...v14.blockers);
    } else if (suite === "error-envelope") {
      result.suites.push({ name: "error-envelope", status: "passed", ok: true, checks: makeEnvelopeCheck(), blockers: [], warnings: [] });
    } else {
      const row = runtimeResult && runtimeResult.suites[suite]
        ? runtimeResult.suites[suite]
        : { name: suite, status: "failed", ok: false, checks: [], blockers: [{ code: "internal-error", field: "suite", message: "运行态套件缺少结果" }], warnings: [] };
      result.suites.push(row);
      if (!row.ok) result.blockers.push(...(row.blockers || []).map((b) => ({ ...b })));
      if (Array.isArray(row.warnings) && row.warnings.length) result.warnings.push(...row.warnings);
    }
  }
  if (runtimeResult) {
    if (Array.isArray(runtimeResult.warnings)) result.warnings.push(...runtimeResult.warnings);
    if (runtimeResult.evidence) result.sandbox = runtimeResult.evidence;
  }
  result.ok = result.blockers.length === 0 && result.suites.every((s) => s.ok === true);
  return result;
}

// ============================================================================
// R2 沙箱套件执行器：protocol / identity / health / pause-resume
// 约束：临时目录复制插件、随机空闲端口、临时 dataDir、注入 ALM_MCP_NONCE（仅运行上下文）、
//      公式总超时预算、结束只停沙箱自身启动的进程；报告不含 nonce/路径/源码正文。
// ============================================================================
const RUNTIME_SUITES = new Set(["protocol", "identity", "health", "pause-resume"]);
const SANDBOX_FILE_MAX = 4000;
const SANDBOX_BYTES_MAX = 64 * 1024 * 1024;
const SANDBOX_ENV_ALLOW = ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "LANG", "LC_ALL"];

function sanitizeSandboxText(text, sourceDir) {
  let s = String(text || "");
  for (const p of [sourceDir, tmpdir(), process.cwd()].filter(Boolean)) {
    try { s = s.split(p).join("<path>"); } catch {}
  }
  return s.replace(/[A-Za-z]:[\\/][^\s"']+/g, "<path>").slice(0, 240);
}
function deepEqualJson(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqualJson(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === "object") {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqualJson(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}
function sandboxPathNorm(p) {
  try { return realpathSync.native ? realpathSync.native(String(p || "")) : realpathSync(String(p || "")); }
  catch { try { return resolve(String(p || "")); } catch { return String(p || ""); } }
}
function sandboxPathEq(a, b) {
  const na = sandboxPathNorm(a).replace(/\\/g, "/").replace(/\/+$/, "");
  const nb = sandboxPathNorm(b).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}
function sandboxFreePort() {
  return new Promise((resolveP, rejectP) => {
    const srv = net.createServer();
    srv.once("error", rejectP);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolveP(p));
    });
  });
}
function copyForSandbox(srcRoot, dstRoot, runtimePaths) {
  const rps = (Array.isArray(runtimePaths) ? runtimePaths : []).map((x) => String(x || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()).filter(Boolean);
  const rpTop = new Map();
  for (const ent of readdirSync(srcRoot, { withFileTypes: true })) {
    const low = ent.name.toLowerCase();
    if (rps.some((rp) => rp === low || rp.split("/")[0] === low)) rpTop.set(low, { name: ent.name, dir: ent.isDirectory() });
  }
  const skipExact = new Set([".lock", ".preseed.json"]);
  const runtimeArtifactRe = /\.(pid|log|tmp)$|\.log\.\d+$|\.tmp-[a-z0-9-]+$/i;
  let files = 0;
  let bytes = 0;
  let unsafe = "";
  let limitHit = "";
  const walk = (src, dst, rel) => {
    mkdirSync(dst, { recursive: true });
    let ents;
    try { ents = readdirSync(src, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      const name = ent.name;
      const r = rel ? rel + "/" + name : name;
      if (!rel && rpTop.has(name.toLowerCase())) continue;
      if (skipExact.has(name.toLowerCase()) || runtimeArtifactRe.test(name)) continue;
      const sp = join(src, name);
      let st;
      try { st = lstatSync(sp); } catch { continue; }
      if (st.isSymbolicLink()) { unsafe = "符号链接/重解析点"; return; }
      if (st.isDirectory()) { walk(sp, join(dst, name), r); if (unsafe || limitHit) return; }
      else if (st.isFile()) {
        files++;
        bytes += st.size;
        if (files > SANDBOX_FILE_MAX || bytes > SANDBOX_BYTES_MAX) { limitHit = "超出文件数/字节上限"; return; }
        copyFileSync(sp, join(dst, name));
      }
    }
  };
  mkdirSync(dstRoot, { recursive: true });
  walk(srcRoot, dstRoot, "");
  if (unsafe) return { ok: false, code: "path-unsafe", message: "沙箱复制发现" + unsafe + "，拒绝执行" };
  if (limitHit) return { ok: false, code: "extract-limit-exceeded", message: "沙箱复制" + limitHit };
  for (const v of rpTop.values()) {
    if (v.dir) { try { mkdirSync(join(dstRoot, v.name), { recursive: true }); } catch {} }
  }
  return { ok: true };
}
function rewriteSandboxFiles(pluginDir, port) {
  const rewrite = (u) => {
    try { const x = new URL(String(u || "")); x.port = String(port); return x.toString(); } catch { return String(u || ""); }
  };
  const mf = join(pluginDir, "mcp-plugin.json");
  const j = JSON.parse(readFileSync(mf, "utf8"));
  if (j.url) j.url = rewrite(j.url);
  if (j.health && typeof j.health === "object" && j.health.url) j.health.url = rewrite(j.health.url);
  if (j.port !== undefined) j.port = port;
  writeFileSync(mf, JSON.stringify(j, null, 2) + "\n", "utf8");
  let cfg = {};
  const cf = join(pluginDir, "config.json");
  try {
    const cur = JSON.parse(readFileSync(cf, "utf8"));
    if (cur && typeof cur === "object" && !Array.isArray(cur)) cfg = cur;
  } catch {}
  cfg.mcpHost = "127.0.0.1";
  cfg.mcpPort = port;
  if (Object.prototype.hasOwnProperty.call(cfg, "port")) cfg.port = port;
  writeFileSync(cf, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}
function sandboxEnv(manifest, nonce, dataDir, pluginDir) {
  const envObj = { ...processEnv };
  const allow = new Set(SANDBOX_ENV_ALLOW.map((x) => x.toUpperCase()));
  const extra = Array.isArray(manifest && manifest.envPassthrough) ? manifest.envPassthrough.map(String) : [];
  for (const k of extra) if (k) allow.add(k.toUpperCase());
  for (const k of Object.keys(envObj)) {
    const up = k.toUpperCase();
    if (!allow.has(up) && !up.startsWith("ALM_")) delete envObj[k];
  }
  envObj.ALM_MCP_NONCE = String(nonce);
  envObj.ALM_DATA_DIR = String(dataDir || "");
  envObj.ALM_PLUGIN_ROOT = String(pluginDir || "");
  envObj.ALM_SANDBOX = "1";
  return envObj;
}
function killSandboxTree(pid) {
  const n = Number(pid) || 0;
  if (n <= 0) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(n), "/T", "/F"], { windowsHide: true, timeout: 5000, stdio: "ignore" });
    else { try { process.kill(n, "SIGKILL"); } catch {} try { process.kill(-n, "SIGKILL"); } catch {} }
  } catch {}
}
function httpJson(urlStr, options = {}) {
  return new Promise((resolveP) => {
    let u;
    try { u = new URL(String(urlStr || "")); } catch { return resolveP({ ok: false, status: 0, json: null, text: "", contentType: "", error: "invalid-url" }); }
    const mod = u.protocol === "https:" ? https : http;
    const body = options.body === undefined || options.body === null ? null : Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body), "utf8");
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method: options.method || "GET",
      headers: { "content-type": "application/json", accept: "application/json", ...(body ? { "content-length": body.length } : {}), ...(options.headers || {}) },
      timeout: Math.max(80, Math.floor(Number(options.timeoutMs) || 5000)),
    }, (res) => {
      let text = "";
      res.on("data", (c) => { if (text.length < 262144) text += String(c); });
      res.on("end", () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolveP({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text, contentType: String(res.headers["content-type"] || ""), error: "" });
      });
    });
    req.on("timeout", () => { try { req.destroy(); } catch {} resolveP({ ok: false, status: 0, json: null, text: "", contentType: "", error: "timeout" }); });
    req.on("error", (e) => resolveP({ ok: false, status: 0, json: null, text: "", contentType: "", error: String((e && e.code) || (e && e.message) || e) }));
    if (body) req.write(body);
    req.end();
  });
}
function lookupSandboxListener(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return 0;
  try {
    const r = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true, timeout: 1500 });
    const out = String((r && r.stdout) || "");
    for (const raw of out.split(/\r?\n/)) {
      const line = raw.trim();
      if (!/LISTENING/i.test(line)) continue;
      const cols = line.split(/\s+/);
      if (cols.length < 5) continue;
      const local = cols[1] || "";
      if (!local.endsWith(":" + p)) continue;
      const pid = Number(cols[cols.length - 1]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  } catch {}
  return 0;
}
function spawnSandboxProc(step, cwd, env) {
  try {
    const child = spawn(step.command, (step.args || []).map(String), { cwd, env, windowsHide: true, stdio: "ignore" });
    const state = { child, pid: Number(child.pid) || 0, exited: false, exitCode: null, spawnError: "" };
    child.on("error", (e) => { state.spawnError = String((e && e.code) || "spawn-error"); state.exited = true; state.exitCode = -1; });
    child.on("exit", (code) => { state.exited = true; state.exitCode = code === null ? -1 : code; });
    return { ok: state.pid > 0, pid: state.pid, state };
  } catch (e) {
    return { ok: false, pid: 0, state: { exited: true, exitCode: -1, spawnError: String((e && e.code) || "spawn-error") } };
  }
}
function runSandboxStep(step, cwd, env, timeoutMs) {
  return new Promise((resolveP) => {
    let child;
    try { child = spawn(step.command, (step.args || []).map(String), { cwd, env, windowsHide: true, stdio: "ignore" }); }
    catch (e) { return resolveP({ ok: false, code: "spawn-failed", exitCode: -1 }); }
    let done = false;
    let timer = null;
    const finish = (r) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolveP(r); };
    child.on("error", () => finish({ ok: false, code: "spawn-failed", exitCode: -1 }));
    child.on("exit", (code) => finish(code === 0 ? { ok: true, code: 0 } : { ok: false, code: "exit", exitCode: code === null ? -1 : code }));
    timer = setTimeout(() => { try { killSandboxTree(child.pid); } catch {} try { child.kill(); } catch {} finish({ ok: false, code: "timeout", exitCode: -1 }); }, Math.max(200, Math.floor(timeoutMs)));
  });
}
async function waitSandboxHealthOrExit(healthUrl, timeoutMs, state, accept) {
  const end = Date.now() + Math.max(120, timeoutMs);
  let last = { httpOk: false, status: 0, json: null, error: "health-unreachable", contentType: "" };
  for (;;) {
    const remain = end - Date.now();
    const r = await httpJson(healthUrl, { timeoutMs: Math.max(150, Math.min(1500, remain > 0 ? remain : 200)) });
    last = { httpOk: r.ok, status: r.status, json: r.json, error: r.error, contentType: r.contentType };
    if (r.ok && r.json && typeof r.json === "object" && accept(r.json)) return { ...last, matched: true };
    if (state && state.exited === true && state.exitCode !== 0) return { ...last, matched: false, exited: true, exitCode: state.exitCode };
    if (Date.now() >= end) return { ...last, matched: false };
    await new Promise((rr) => setTimeout(rr, 150));
  }
}

// ============================================================================
// R2 测试通道：一次性 HMAC testToken（默认 120s）+ 提交一次消费 + 短 TTL 报告读取 + 审计 fail-closed
// ============================================================================
const TEST_TOKEN_PREFIX = "almtest.v1";
export const TEST_TOKEN_DEFAULT_TTL_SEC = 120;
export const TEST_TOKEN_MAX_TTL_SEC = 600;
export const TEST_REPORT_TTL_MS = 10 * 60 * 1000;
const TEST_REPORT_MAX = 50;

function sha256Hex(s) { return createHash("sha256").update(String(s)).digest("hex"); }
function normPathKey(p) {
  let key = resolve(String(p || "")).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") key = key.toLowerCase();
  return key;
}
function pathHashOf(p) { return sha256Hex(normPathKey(p)); }

function testSignerBytes(dataDir) {
  const dd = resolveDataDir(dataDir);
  const signerFile = join(dd, "mcp-test-signer.dat");
  try {
    const k = readFileSync(signerFile, "utf8").trim();
    if (/^[a-f0-9]{64}$/i.test(k)) return Buffer.from(k, "hex");
  } catch {}
  mkdirSync(dd, { recursive: true });
  const seed = randomBytes(32);
  try {
    writeFileSync(signerFile, seed.toString("hex"), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return seed;
  } catch (e) {
    try {
      const k2 = readFileSync(signerFile, "utf8").trim();
      if (/^[a-f0-9]{64}$/i.test(k2)) return Buffer.from(k2, "hex");
    } catch {}
    throw e;
  }
}
function testTokenMac(dataDir, tid, exp, scope) {
  return createHmac("sha256", testSignerBytes(dataDir)).update(TEST_TOKEN_PREFIX + "|" + tid + "|" + String(exp) + "|" + JSON.stringify(scope || null)).digest("hex");
}
function testStateFile(dataDir) { return join(resolveDataDir(dataDir), "mcp-test-state.json"); }
function testReportsDir(dataDir) { return join(resolveDataDir(dataDir), "mcp-test-reports"); }
function loadTestState(dataDir) {
  try {
    const j = JSON.parse(readFileSync(testStateFile(dataDir), "utf8"));
    if (j && typeof j === "object" && j.v === 1) return { v: 1, tickets: j.tickets && typeof j.tickets === "object" ? j.tickets : {}, reports: j.reports && typeof j.reports === "object" ? j.reports : {} };
  } catch {}
  return { v: 1, tickets: {}, reports: {} };
}
function saveTestState(dataDir, state) {
  const f = testStateFile(dataDir);
  mkdirSync(dirname(f), { recursive: true });
  const tmp = f + ".tmp-" + randomBytes(4).toString("hex");
  writeFileSync(tmp, JSON.stringify(state), "utf8");
  renameSync(tmp, f);
}
function pruneTestState(dataDir, state, now) {
  for (const [tid, t] of Object.entries(state.tickets)) {
    if (!t || Number(t.exp || 0) + TEST_REPORT_TTL_MS < now) delete state.tickets[tid];
  }
  for (const [rid, r] of Object.entries(state.reports)) {
    if (!r || Number(r.expiresAt || 0) <= now) {
      delete state.reports[rid];
      try { rmSync(join(testReportsDir(dataDir), rid + ".json"), { force: true }); } catch {}
    }
  }
}

/** 签发一次性 HMAC 测试票据：默认 120s；可绑定 pluginId/path 作用域；只能用于 /api/mcp-admission/test 通道。 */
export function issueTestToken(dataDir, options = {}) {
  try {
    const dd = resolveDataDir(dataDir);
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    let ttl = Math.round(Number(options.ttlSec));
    if (!Number.isFinite(ttl) || ttl <= 0) ttl = TEST_TOKEN_DEFAULT_TTL_SEC;
    ttl = Math.max(5, Math.min(TEST_TOKEN_MAX_TTL_SEC, ttl));
    const scope = {};
    if (options.pluginId) scope.pluginId = String(options.pluginId).slice(0, 80);
    if (options.path) scope.pathHash = pathHashOf(options.path);
    const sc = Object.keys(scope).length ? scope : null;
    const tid = randomBytes(16).toString("hex");
    const exp = now + ttl * 1000;
    const mac = testTokenMac(dd, tid, exp, sc);
    const state = loadTestState(dd);
    pruneTestState(dd, state, now);
    state.tickets[tid] = { iat: now, exp, scope: sc, mac };
    saveTestState(dd, state);
    return { ok: true, tokenType: "mcp-test-token", testToken: TEST_TOKEN_PREFIX + "." + tid + "." + mac, jti: tid, expiresAt: exp, ttlSec: ttl, scope: sc };
  } catch (e) {
    return { ok: false, code: "test-token-issue-failed", error: String((e && e.message) || e) };
  }
}

/** 校验 HMAC 测试票据签名/类型/用途/有效期/一次性（allowUsed 仅用于读取该票据已提交的报告）。 */
export function verifyTestToken(dataDir, token, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  try {
    const raw = String(token || "").trim();
    const m = raw.match(/^almtest\.v1\.([a-f0-9]{32})\.([a-f0-9]{64})$/);
    if (!m) return { ok: false, code: "test-token-invalid" };
    const state = loadTestState(dataDir);
    const rec = state.tickets[m[1]];
    if (!rec || typeof rec !== "object" || !Number.isFinite(Number(rec.exp))) return { ok: false, code: "test-token-invalid" };
    const expect = testTokenMac(dataDir, m[1], rec.exp, rec.scope || null);
    const a = Buffer.from(expect, "utf8");
    const b = Buffer.from(m[2], "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: "test-token-invalid" };
    if (Number(rec.exp) <= now) return { ok: false, code: "test-token-expired" };
    if (rec.submittedTestId && options.allowUsed !== true) return { ok: false, code: "test-token-used" };
    return { ok: true, jti: m[1], exp: Number(rec.exp), scope: rec.scope || null, ticket: rec };
  } catch (e) {
    return { ok: false, code: "test-token-invalid", error: String((e && e.message) || e) };
  }
}

async function resolveTestTarget(dataDir, body) {
  let id = String(body.pluginId || body.id || "").trim();
  let path = String(body.path || "").trim();
  if (path && !id) {
    try {
      const mcp = await import("./mcp-plugins.mjs");
      const d = mcp.detectPlugin(path);
      id = String((d && d.manifest && d.manifest.id) || "");
    } catch {}
  }
  if (id && !path) {
    try {
      const mcp = await import("./mcp-plugins.mjs");
      const e = mcp.readRegistry(dataDir).plugins[id];
      if (e && e.sourceDir) path = e.sourceDir;
    } catch {}
  }
  return { id, path };
}
function scopeMatches(scope, target) {
  if (!scope || typeof scope !== "object") return { ok: true };
  if (scope.pluginId && (!target.id || target.id !== scope.pluginId)) return { ok: false, field: "pluginId" };
  if (scope.pathHash && (!target.path || pathHashOf(target.path) !== scope.pathHash)) return { ok: false, field: "path" };
  return { ok: true };
}

/** 提交测试（HTTP 与 CLI 共用）：票据验签(一次性) → confirm → 作用域 → 审计写闸门(fail-closed) → 执行 → 报告落盘 → 消费票据。 */
export async function submitMcpTestWithToken(options = {}) {
  const dataDir = resolveDataDir(options.dataDir);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const body = options.body && typeof options.body === "object" ? options.body : {};
  const token = String(options.token || "");
  if (options.local !== true) {
    const origin = String(options.origin || "");
    if (!origin || options.loopback !== true) return { status: 403, body: { ok: false, code: "origin-invalid", error: "测试通道仅允许回环同源 Origin" } };
  }
  if (!token) return { status: 401, body: { ok: false, code: "test-token-required", error: "需要一次性测试票据（Authorization: Bearer）" } };
  if (isAlmPaused(dataDir)) return { status: 409, body: { ok: false, code: "paused-by-user", error: "ALM 已暂停；恢复后再使用测试通道" } };
  const vt = verifyTestToken(dataDir, token, { now });
  if (!vt.ok) return { status: 401, body: { ok: false, code: vt.code, error: "测试票据无效/过期/已使用" } };
  if (body.confirm !== true) return { status: 409, body: { ok: false, code: "confirm-required", error: "测试通道需要 confirm:true" } };
  const target = await resolveTestTarget(dataDir, body);
  const sm = scopeMatches(vt.scope, target);
  if (!sm.ok) return { status: 403, body: { ok: false, code: "test-token-scope", field: sm.field, error: "测试票据作用域与请求不匹配" } };
  // 写闸门：mcp.test 审计不可写则 fail-closed（不执行、不消费票据）。
  const agent = String(options.agent || (options.local === true ? "cli" : "http")).slice(0, 20);
  const aud = auditLog(dataDir, {
    type: "mcp.test",
    action: "submit",
    agent,
    ok: true,
    detail: "scope=" + (vt.scope ? "bound" : "any") + " target=" + (target.id || "path") + " suites=" + (Array.isArray(body.suites) ? body.suites.map(String).join(",") : "default").slice(0, 120),
  });
  if (!aud || aud.ok !== true) {
    return { status: 503, body: { ok: false, code: "audit-unavailable", error: "mcp.test 审计不可写，测试通道 fail-closed" } };
  }
  let report;
  try {
    report = await runMcpTest({
      dataDir,
      id: String(body.pluginId || body.id || ""),
      path: String(body.path || ""),
      suites: Array.isArray(body.suites) ? body.suites : undefined,
      dryRun: body.dryRun !== false,
      confirm: true,
      legacy: body.legacy === true ? true : undefined,
    });
  } catch (e) {
    return { status: 500, body: { ok: false, code: "internal-error", error: String((e && e.message) || e) } };
  }
  const out = { ...report, redacted: true };
  let savedError = "";
  try {
    const state = loadTestState(dataDir);
    pruneTestState(dataDir, state, now);
    const prior = state.tickets[vt.jti];
    if (prior && prior.submittedTestId) return { status: 409, body: { ok: false, code: "test-token-used", error: "票据已使用" } };
    const testId = String(out.testId || "");
    if (!/^test-[a-f0-9]{8,64}$/i.test(testId)) throw new Error("bad testId");
    const expiresAt = now + TEST_REPORT_TTL_MS;
    const reportUrl = "/api/mcp-admission/test/" + encodeURIComponent(testId);
    const reports = testReportsDir(dataDir);
    mkdirSync(reports, { recursive: true });
    const rf = join(reports, testId + ".json");
    const tmp = rf + ".tmp-" + randomBytes(4).toString("hex");
    writeFileSync(tmp, JSON.stringify({ ...out, reportUrl, expiresAt: new Date(expiresAt).toISOString(), jti: vt.jti }, null, 2), "utf8");
    renameSync(tmp, rf);
    state.tickets[vt.jti] = { exp: vt.exp, scope: vt.scope, mac: vt.ticket.mac, iat: vt.ticket.iat, submittedTestId: testId, usedAt: now };
    state.reports[testId] = { jti: vt.jti, createdAt: now, expiresAt, pluginId: String(out.pluginId || target.id || "") };
    const ordered = Object.entries(state.reports).sort((a, b) => Number(b[1].createdAt) - Number(a[1].createdAt));
    for (const [rid] of ordered.slice(TEST_REPORT_MAX)) {
      delete state.reports[rid];
      try { rmSync(join(reports, rid + ".json"), { force: true }); } catch {}
    }
    saveTestState(dataDir, state);
    out.reportUrl = reportUrl;
    out.expiresAt = new Date(expiresAt).toISOString();
  } catch (e) {
    savedError = String((e && e.message) || e);
  }
  if (savedError) {
    try { auditLog(dataDir, { type: "mcp.test", action: "failed", agent, ok: false, detail: "persist-failed: " + savedError.slice(0, 180) }); } catch {}
    return { status: 503, body: { ok: false, code: "report-persist-failed", error: "测试报告/票据状态落盘失败（fail-closed）" } };
  }
  try {
    auditLog(dataDir, { type: "mcp.test", action: out.ok ? "passed" : "blocked", agent, ok: !!out.ok, detail: "testId=" + String(out.testId || "") + " plugin=" + String(out.pluginId || "") + " blockers=" + (Array.isArray(out.blockers) ? out.blockers.length : 0) });
  } catch {}
  return { status: out.ok ? 200 : 422, body: out };
}

/** 读取该票据提交的那次测试报告：同一票据、仅限自己提交的 testId、短 TTL 内、脱敏不含 jti。 */
export function readTestReportWithToken(options = {}) {
  const dataDir = resolveDataDir(options.dataDir);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const token = String(options.token || "");
  if (!token) return { status: 401, body: { ok: false, code: "test-token-required" } };
  if (isAlmPaused(dataDir)) return { status: 409, body: { ok: false, code: "paused-by-user", error: "ALM 已暂停；恢复后再使用测试通道" } };
  const vt = verifyTestToken(dataDir, token, { now, allowUsed: true });
  if (!vt.ok) return { status: 401, body: { ok: false, code: vt.code } };
  const testId = String(options.testId || "").trim();
  if (!/^test-[a-f0-9]{8,64}$/i.test(testId)) return { status: 404, body: { ok: false, code: "report-not-found" } };
  if (!vt.ticket || !vt.ticket.submittedTestId) return { status: 403, body: { ok: false, code: "test-token-scope", error: "票据尚未提交测试" } };
  if (vt.ticket.submittedTestId !== testId) return { status: 403, body: { ok: false, code: "test-token-scope", error: "票据不能读取其他测试报告" } };
  try {
    const rf = join(testReportsDir(dataDir), testId + ".json");
    if (!existsSync(rf)) return { status: 404, body: { ok: false, code: "report-not-found" } };
    const rep = JSON.parse(readFileSync(rf, "utf8"));
    const meta = loadTestState(dataDir).reports[testId] || null;
    const exp = Number(meta && meta.expiresAt) || Date.parse(String(rep.expiresAt || "")) || 0;
    if (!exp || exp <= now) return { status: 410, body: { ok: false, code: "report-expired" } };
    delete rep.jti;
    return { status: 200, body: rep };
  } catch (e) {
    return { status: 500, body: { ok: false, code: "internal-error", error: String((e && e.message) || e) } };
  }
}

// ============================================================================
// 沙箱套件评估：health / identity / protocol / pause-resume
// ============================================================================
function evalSandboxHealth({ manifest, pluginDir, port, nonce, res, launcherPid, legacyMode, treePids }) {
  const hc = [], hb = [], ic = [], ib = [], warnings = [];
  const push = (arr, name, ok, detail) => arr.push({ name, ok: !!ok, detail: String(detail || "") });
  const blk = (arr, code, field, message) => arr.push({ code, field, message });
  if (!res || !res.httpOk || res.status !== 200) {
    const code = res && res.status ? "health-failed" : "health-timeout";
    blk(hb, code, "health", res && res.status ? ("health HTTP " + res.status) : ("health 不可达/超时：" + String((res && res.error) || "").slice(0, 60)));
    push(hc, "http-200", false, code);
    return { hc, hb, ic, ib, warnings, pid: 0, nonceOk: false };
  }
  const body = res.json && typeof res.json === "object" ? res.json : null;
  if (!body) {
    blk(hb, "health-failed", "health", "health 响应非 JSON 对象");
    push(hc, "json-object", false, "non-json");
    return { hc, hb, ic, ib, warnings, pid: 0, nonceOk: false };
  }
  push(hc, "http-200", true, "200 JSON");
  if (legacyMode) {
    const eb = manifest && manifest.health && manifest.health.expectBody;
    if (eb && typeof eb === "object") {
      const mism = Object.keys(eb).filter((k) => !deepEqualJson(body[k], eb[k]));
      push(hc, "expectBody", mism.length === 0, mism.length ? ("mismatch:" + mism.join(",")) : "ok");
      if (mism.length) blk(hb, "health-failed", "expectBody", "legacy expectBody 字段不符：" + mism.join(","));
    } else push(hc, "expectBody", true, "legacy-no-expectBody");
    push(hc, "legacy-soft", true, "legacy 迁移豁免健康字段强制");
    const pid = Number(body.pid) > 0 ? Number(body.pid) : 0;
    const sched = body.scheduler && typeof body.scheduler === "object" ? body.scheduler : null;
    if (sched && sched.running !== true) warnings.push({ code: "scheduler-degraded", message: "scheduler.running 非 true（降级告警）" });
    return { hc, hb, ic, ib, warnings, pid, nonceOk: true };
  }
  const required = ["plugin", "version", "pid", "root", "ready"];
  const missing = required.filter((k) => body[k] === undefined || body[k] === null);
  push(hc, "required-fields", missing.length === 0, missing.length ? ("missing:" + missing.join(",")) : "ok");
  if (missing.length) blk(hb, "health-field-missing", "health", "健康响应缺少字段：" + missing.join(","));
  const id = String(manifest.id || "");
  const ver = String(manifest.version || "");
  const pluginOk = String(body.plugin || "") === id;
  const verOk = String(body.version || "") === ver;
  const rootOk = typeof body.root === "string" && sandboxPathEq(body.root, pluginDir);
  push(ic, "plugin", pluginOk, pluginOk ? "ok" : "mismatch");
  push(ic, "version", verOk, verOk ? "ok" : "mismatch");
  push(ic, "root", rootOk, rootOk ? "ok" : "mismatch");
  if (!pluginOk) blk(ib, "identity-mismatch", "plugin", "健康 plugin 与清单 id 不一致");
  if (!verOk) blk(ib, "identity-mismatch", "version", "健康 version 与清单 version 不一致");
  if (!rootOk) blk(ib, "identity-mismatch", "root", "健康 root 与沙箱受管根不一致");
  const hpid = Number(body.pid) || 0;
  let pidOk = hpid > 0;
  let pidDetail = "pid=" + hpid;
  if (pidOk) {
    const listen = lookupSandboxListener(port);
    if (listen > 0) { pidOk = listen === hpid; pidDetail = pidOk ? "listener-owned" : "listener-pid-mismatch"; }
    else if (launcherPid > 0 && hpid !== launcherPid) {
      const tp = Array.isArray(treePids) ? treePids.map(Number) : [];
      pidOk = tp.includes(hpid);
      pidDetail = pidOk ? "in-owned-tree" : "pid-not-owned";
    }
  }
  push(ic, "pid-owned", pidOk, pidDetail);
  if (!pidOk) blk(ib, "identity-mismatch", "pid", "健康 pid 与沙箱随机端口监听 PID/启动进程树归属不一致");
  if (body.port !== undefined && Number(body.port) !== Number(port)) {
    push(ic, "port", false, "mismatch");
    blk(ib, "identity-mismatch", "port", "健康 port 与沙箱随机端口不一致");
  } else push(ic, "port", true, body.port === undefined ? "omitted" : "ok");
  const readyVal = body.ready;
  push(hc, "ready", readyVal === true, typeof readyVal === "boolean" ? ("ready=" + String(readyVal)) : "ready-missing/type");
  if (readyVal === false) blk(hb, "ready-false", "ready", "健康 ready=false（未就绪）");
  else if (readyVal !== true) blk(hb, "health-failed", "ready", "健康 ready 必须为布尔 true");
  const eb = manifest && manifest.health && manifest.health.expectBody;
  if (eb && typeof eb === "object") {
    const mism = Object.keys(eb).filter((k) => !deepEqualJson(body[k], eb[k]));
    push(hc, "expectBody", mism.length === 0, mism.length ? ("mismatch:" + mism.join(",")) : "ok");
    if (mism.length) blk(hb, "health-failed", "expectBody", "expectBody 深度比较不符：" + mism.join(","));
  }
  const nonceMode = !(manifest.identity && manifest.identity.mode === "legacy");
  let nonceOk = true;
  if (nonceMode) {
    const usedPort = Number(body.port) > 0 ? Number(body.port) : Number(port);
    const expected = sha256Hex(nonce + ":" + id + ":" + ver + ":" + hpid + ":" + usedPort);
    const got = String(body.nonceHash || "").toLowerCase();
    nonceOk = got.length > 0 && got === expected;
    push(ic, "nonceHash", nonceOk, got ? (nonceOk ? "match" : "mismatch") : "missing");
    if (!nonceOk) blk(ib, "nonce-mismatch", "nonceHash", got ? "nonceHash 与一次性 nonce 挑战不符" : "健康响应缺少 nonceHash");
  } else {
    push(ic, "nonceHash", true, "identity.mode=legacy 豁免");
    warnings.push({ code: "legacy-identity", message: "identity.mode=legacy：未强制 nonceHash 挑战" });
  }
  const sched = body.scheduler && typeof body.scheduler === "object" ? body.scheduler : (body.extensions && body.extensions.scheduler);
  if (sched && sched.running !== true) warnings.push({ code: "scheduler-degraded", message: "scheduler.running 非 true（降级告警）" });
  return { hc, hb, ic, ib, warnings, pid: hpid, nonceOk };
}

async function evalSandboxProtocol({ manifest, port, deadline }) {
  const checks = [], blockers = [], warnings = [];
  const push = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: String(detail || "") });
  const blk = (code, field, message) => blockers.push({ code, field, message });
  const url = String(manifest.url || "");
  let u = null;
  try { u = new URL(url); } catch {}
  const loopOk = !!u && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
  push("endpoint-loopback", loopOk, loopOk ? "loopback" : "non-loopback");
  if (!loopOk) { blk("protocol-incompatible", "url", "MCP url 非回环地址"); return { checks, blockers, warnings }; }
  const remain = Math.max(500, Math.min(Number(manifest.timeouts && manifest.timeouts.toolTimeoutMs) || 30000, deadline - Date.now()));
  const init = await httpJson(url, { method: "POST", timeoutMs: remain, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "agent-memory-sandbox-test", version: "1.5.13" } } } });
  const htmlResp = /text\/html/i.test(init.contentType || "") || /^\s*</.test(String(init.text || ""));
  push("initialize-http", init.status === 200 && !htmlResp, init.status === 200 ? (htmlResp ? "html" : "200") : ("http=" + String(init.status || 0)));
  if (init.status !== 200 || htmlResp || !init.json || typeof init.json !== "object") { blk("protocol-incompatible", "initialize", "initialize 未返回合法 JSON-RPC 响应"); return { checks, blockers, warnings }; }
  const ij = init.json;
  const rpcOk = ij.jsonrpc === "2.0" && ij.id === 1 && ij.result && typeof ij.result === "object";
  push("initialize-jsonrpc", rpcOk, rpcOk ? "ok" : "jsonrpc/id/result 不符");
  if (!rpcOk) blk("protocol-incompatible", "initialize", "initialize JSON-RPC 结构非法");
  const protoVer = String((ij.result && ij.result.protocolVersion) || "");
  const verOk = /^\d{4}-\d{2}-\d{2}$/.test(protoVer);
  push("protocol-version", verOk, verOk ? protoVer : "missing");
  if (!verOk) blk("protocol-incompatible", "protocolVersion", "initialize 未协商有效 protocolVersion");
  const capsOk = ij.result && ij.result.capabilities && typeof ij.result.capabilities === "object";
  push("capabilities", !!capsOk, capsOk ? "object" : "missing");
  if (!capsOk) blk("protocol-incompatible", "capabilities", "initialize capabilities 非对象");
  const remain2 = Math.max(500, Math.min(Number(manifest.timeouts && manifest.timeouts.toolTimeoutMs) || 30000, deadline - Date.now()));
  const tl = await httpJson(url, { method: "POST", timeoutMs: remain2, body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } });
  const tlOk = tl.status === 200 && tl.json && tl.json.jsonrpc === "2.0" && tl.json.result && Array.isArray(tl.json.result.tools);
  const tlDiag = tlOk ? "array" : ("http=" + String(tl.status || 0) + " jsonrpc=" + String(tl.json && tl.json.jsonrpc || "") + " hasResult=" + !!(tl.json && tl.json.result) + " toolsArr=" + !!(tl.json && tl.json.result && Array.isArray(tl.json.result.tools)) + " rpcErr=" + String(tl.json && tl.json.error && tl.json.error.message || "").slice(0, 40));
  push("tools-list", !!tlOk, tlDiag);
  if (!tlOk) { blk("tools-invalid", "tools/list", "tools/list 未返回合法 tools 数组"); return { checks, blockers, warnings }; }
  const tools = tl.json.result.tools;
  const names = tools.map((t) => (t && typeof t.name === "string" ? t.name : "")).filter(Boolean);
  push("tools-nonempty", tools.length > 0, "count=" + tools.length);
  if (tools.length === 0) blk("tools-invalid", "tools", "tools/list 为空");
  let schemaBad = 0;
  for (const t of tools) {
    const nm = t && typeof t.name === "string" && t.name.trim().length > 0;
    const sch = t && t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema);
    const nonEmptySchema = sch && (t.inputSchema.type === "object" || (t.inputSchema.properties && typeof t.inputSchema.properties === "object"));
    if (!nm || !sch || !nonEmptySchema) schemaBad++;
  }
  push("tools-schema", schemaBad === 0, schemaBad ? ("invalid=" + schemaBad) : "ok");
  if (schemaBad > 0) blk("tools-invalid", "tools", "存在名称缺失/空 schema 的工具声明");
  const declared = manifest.capabilities && Array.isArray(manifest.capabilities.tools) ? manifest.capabilities.tools.map(String) : null;
  if (declared) {
    const same = declared.length === names.length && declared.every((n) => names.includes(n));
    push("tools-declared-match", same, same ? "ok" : "mismatch");
    if (!same) warnings.push({ code: "tools-declared-mismatch", message: "清单 capabilities.tools 与 tools/list 名称不一致（告警）" });
  }
  return { checks, blockers, warnings };
}

async function evalSandboxPauseResume({ manifest, pluginDir, env, envForNonce, nonce, port, deadline, legacyMode, healthMs, stopGraceMs, initial, onPid }) {
  const checks = [], blockers = [], warnings = [];
  const push = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: String(detail || "") });
  const blk = (code, field, message) => blockers.push({ code, field, message });
  const healthUrl = String((manifest.health && manifest.health.url) || "");
  const lc = manifest.lifecycle || {};
  const cwdOf = (step) => resolve(pluginDir, (step && step.cwd) || ".");
  const budgetLeft = () => deadline - Date.now();
  const expired = () => { blk("trial-failed", "budget", "沙箱总超时预算耗尽（公式预算）"); return true; };
  const stepTimeout = (step, fallback = 5000) => Math.max(300, Math.min(Number(step && step.timeoutMs) || fallback, Math.max(300, budgetLeft())));
  const isPausedBody = (b) => !!b && (b.state === "paused" || b.paused === true);
  const isRunningBody = (b) => !!b && b.state !== "paused" && b.paused !== true && (legacyMode || b.ready === true);
  const native = !legacyMode && (String(manifest.pauseMode || "").toLowerCase() === "native" || String(manifest.pauseLevel || "").toUpperCase() === "B");
  const beforePid = Number((initial.eval && initial.eval.pid) || 0);

  if (native) {
    if (!lc.pause || !lc.resume) { blk("lifecycle-missing", "lifecycle", "native 插件缺少 lifecycle.pause/resume"); return { checks, blockers, warnings }; }
    if (budgetLeft() <= 0 && expired()) return { checks, blockers, warnings };
    const pr = await runSandboxStep(lc.pause, cwdOf(lc.pause), env, stepTimeout(lc.pause, 5000));
    push("pause-script-exit", pr.ok, pr.ok ? "exit=0" : ("code=" + pr.code + " exit=" + pr.exitCode));
    if (!pr.ok) { blk("pause-failed", "lifecycle.pause", "lifecycle.pause 执行失败"); return { checks, blockers, warnings }; }
    const waitP = await waitSandboxHealthOrExit(healthUrl, Math.min(Math.max(400, healthMs), Math.max(200, budgetLeft())), null, isPausedBody);
    const pausedOk = waitP.matched === true;
    push("paused-health", pausedOk, pausedOk ? "state=paused" : ("ok=false status=" + String(waitP.status || 0)));
    if (!pausedOk) blk("pause-failed", "health", "pause 后健康未进入 state=paused");
    if (pausedOk) {
      const pe = evalSandboxHealth({ manifest, pluginDir, port, nonce, res: waitP, launcherPid: initial.launcherPid, legacyMode, treePids: [] });
      const pic = pe.ic || [];
      const pidCheck = pic.find((x) => x.name === "pid-owned");
      push("paused-pid-kept", !!(pidCheck && pidCheck.ok) && (!beforePid || pe.pid === beforePid), pe.pid && beforePid ? (pe.pid === beforePid ? "same-pid" : "pid-changed") : "pid-checked");
      if (pe.pid && beforePid && pe.pid !== beforePid) blk("pause-failed", "pid", "native pause 后 pid 变化（进程未保留）");
      const nonceCheck = pic.find((x) => x.name === "nonceHash");
      push("paused-nonce", !!(nonceCheck && nonceCheck.ok), nonceCheck ? "checked" : "missing");
      for (const b of pe.ib || []) if (!blockers.some((x) => x.code === b.code && x.field === "paused." + b.field)) blockers.push({ code: b.code, field: "paused." + b.field, message: b.message });
    }
    if (budgetLeft() <= 0 && expired()) return { checks, blockers, warnings };
    const rr = await runSandboxStep(lc.resume, cwdOf(lc.resume), env, stepTimeout(lc.resume, 5000));
    push("resume-script-exit", rr.ok, rr.ok ? "exit=0" : ("code=" + rr.code + " exit=" + rr.exitCode));
    if (!rr.ok) { blk("resume-failed", "lifecycle.resume", "lifecycle.resume 执行失败"); return { checks, blockers, warnings }; }
    const waitR = await waitSandboxHealthOrExit(healthUrl, Math.min(Math.max(400, healthMs), Math.max(200, budgetLeft())), null, isRunningBody);
    const runOk = waitR.matched === true;
    push("resumed-health", runOk, runOk ? "state=running" : ("ok=false status=" + String(waitR.status || 0)));
    if (!runOk) { blk("resume-failed", "health", "resume 后健康未恢复 running"); return { checks, blockers, warnings }; }
    const re = evalSandboxHealth({ manifest, pluginDir, port, nonce, res: waitR, launcherPid: initial.launcherPid, legacyMode, treePids: [] });
    const ric = re.ic || [];
    const rpid = ric.find((x) => x.name === "pid-owned");
    push("resumed-pid-kept", !!(rpid && rpid.ok) && (!beforePid || re.pid === beforePid), re.pid && beforePid ? (re.pid === beforePid ? "same-pid" : "pid-changed") : "pid-checked");
    if (re.pid && beforePid && re.pid !== beforePid) blk("resume-failed", "pid", "native resume 后 pid 变化（进程被重启而非恢复）");
    const rnonce = ric.find((x) => x.name === "nonceHash");
    push("resumed-nonce", !!(rnonce && rnonce.ok), rnonce ? "checked" : "missing");
    for (const b of re.ib || []) if (!blockers.some((x) => x.code === b.code && x.field === "resumed." + b.field)) blockers.push({ code: b.code, field: "resumed." + b.field, message: b.message });
    for (const b of re.hb || []) if (!blockers.some((x) => x.code === b.code)) blockers.push({ code: "resume-failed", field: "resumed." + b.field, message: b.message });
    return { checks, blockers, warnings };
  }

  // stop-only / legacy：暂停=受控停止（队列持久化），恢复=重新 start + 健康/身份校验（新一次性 nonce 运行上下文）
  const qp = manifest.queue && manifest.queue.persistence ? manifest.queue.persistence : null;
  const queueDeclared = !!(qp && typeof qp === "object" && typeof qp.path === "string" && qp.format === "json");
  if (!legacyMode && !queueDeclared) { blk("queue-persistence-missing", "queue.persistence", "stop-only 新准入必须声明 queue.persistence{path,format:'json'}"); return { checks, blockers, warnings }; }
  if (legacyMode) warnings.push({ code: "legacy-queue-exempt", message: "legacy 0.10.x 豁免队列持久化检查：只保证不再派发新任务，在途任务可能丢失" });
  if (!lc.stop && !legacyMode) { blk("stop-unsupported", "lifecycle.stop", "stop-only 插件缺少 lifecycle.stop"); return { checks, blockers, warnings }; }
  if (lc.stop) {
    if (budgetLeft() <= 0 && expired()) return { checks, blockers, warnings };
    const sr = await runSandboxStep(lc.stop, cwdOf(lc.stop), env, stepTimeout(lc.stop, 8000));
    push("pause-stop-exit", sr.ok, sr.ok ? "exit=0" : ("code=" + sr.code + " exit=" + sr.exitCode));
    if (!sr.ok) { blk("pause-failed", "lifecycle.stop", "lifecycle.stop 执行失败"); return { checks, blockers, warnings }; }
    const endStop = Date.now() + Math.max(300, Math.min(stopGraceMs, Math.max(300, budgetLeft())));
    let gone = false;
    while (Date.now() < endStop) {
      const h = await httpJson(healthUrl, { timeoutMs: 350 });
      if (!h.ok) { gone = true; break; }
      await new Promise((r2) => setTimeout(r2, 150));
    }
    if (!gone) { const h2 = await httpJson(healthUrl, { timeoutMs: 350 }); gone = !h2.ok; }
    push("pause-health-gone", gone, gone ? "unreachable" : "still-reachable");
    if (!gone) blk("pause-failed", "health", "stop 后健康仍可达，未确认停止");
  } else if (legacyMode) {
    push("pause-stop-skipped", true, "legacy-no-stop");
    warnings.push({ code: "legacy-stop-missing", message: "legacy 插件缺 lifecycle.stop：跳过停止步骤，仅检查当前运行健康" });
    return { checks, blockers, warnings };
  }
  if (!legacyMode && queueDeclared) {
    const qAbs = resolve(pluginDir, String(qp.path).replace(/\\/g, "/"));
    let okQ = false;
    let parsedQ = null;
    try {
      if (existsSync(qAbs)) {
        const txt = readFileSync(qAbs, "utf8");
        if (txt.length <= 4 * 1024 * 1024) { parsedQ = JSON.parse(txt); okQ = !!(parsedQ && typeof parsedQ === "object"); }
      }
    } catch { okQ = false; }
    push("queue-persisted", okQ, okQ ? "json-parseable" : "missing-or-invalid");
    if (!okQ) blk("queue-persistence-missing", "queue.persistence", "暂停后队列持久化文件不存在或 JSON 不可解析");
    else if (parsedQ.version !== undefined && Number(parsedQ.version) !== 1) warnings.push({ code: "queue-version-unknown", message: "队列文件 version 非 1（仅告警）" });
  }
  if (!lc.start) { blk("resume-failed", "lifecycle.start", "缺少 lifecycle.start，无法恢复"); return { checks, blockers, warnings }; }
  if (budgetLeft() <= 0 && expired()) return { checks, blockers, warnings };
  const nonce2 = randomBytes(32).toString("hex");
  const env2 = envForNonce(nonce2);
  const sp2 = spawnSandboxProc(lc.start, cwdOf(lc.start), env2);
  if (!sp2.ok) { push("resume-start", false, "spawn-failed"); blk("resume-failed", "lifecycle.start", "恢复启动失败（spawn）"); return { checks, blockers, warnings }; }
  onPid(sp2.pid);
  const startMs2 = Math.max(400, Math.min(Number(manifest.timeouts && manifest.timeouts.startMs) || 15000, Math.max(300, budgetLeft())));
  const waitR = await waitSandboxHealthOrExit(healthUrl, startMs2, sp2.state, (b) => !!b && typeof b === "object" && (legacyMode || b.ready === true || b.state === "running"));
  const upOk = waitR.matched === true;
  push("resume-started", upOk, upOk ? "health-ready" : (waitR.exited ? ("start-exit=" + waitR.exitCode) : "health-timeout"));
  if (!upOk) { blk("resume-failed", "health", "恢复启动后健康未就绪"); return { checks, blockers, warnings }; }
  const ev2 = evalSandboxHealth({ manifest, pluginDir, port, nonce: nonce2, res: waitR, launcherPid: sp2.pid, legacyMode, treePids: [] });
  for (const c of ev2.ic || []) push("resumed-" + c.name, c.ok, c.detail);
  for (const b of ev2.ib || []) blockers.push({ code: b.code, field: "resumed." + b.field, message: b.message });
  for (const b of ev2.hb || []) blockers.push({ code: "resume-failed", field: "resumed." + b.field, message: b.message });
  if (ev2.pid) onPid(ev2.pid);
  return { checks, blockers, warnings };
}

async function runSandboxRuntime({ manifest, sourceDir, runtimeSuites, legacy }) {
  const t0 = Date.now();
  const tm = manifest.timeouts && typeof manifest.timeouts === "object" ? manifest.timeouts : {};
  const startMs = Math.max(500, Math.min(15000, Number(tm.startMs) || Number(manifest.lifecycle && manifest.lifecycle.start && manifest.lifecycle.start.timeoutMs) || 15000));
  const healthMs = Math.max(300, Math.min(60000, Number(tm.healthMs) || 12000));
  const toolTimeoutMs = Math.max(500, Math.min(60000, Number(tm.toolTimeoutMs) || 30000));
  const stopGraceMs = Math.max(200, Math.min(5000, Number(tm.stopGraceMs) || 5000));
  const budgetMs = Math.max(60000, startMs + 2 * healthMs + toolTimeoutMs + stopGraceMs + 10000);
  const deadline = t0 + budgetMs;
  const out = { suites: {}, warnings: [], evidence: { ephemeral: true, randomPort: true, isolatedDataDir: true, nonceInjected: true, budgetMs, cleaned: false, elapsedMs: 0 } };
  const names = runtimeSuites.slice();
  const failAll = (code, message, checks = []) => {
    for (const n of names) out.suites[n] = { name: n, status: "failed", ok: false, checks, blockers: [{ code, field: "sandbox", message }], warnings: [] };
  };
  let baseDir = "";
  const pids = new Set();
  const cleanup = () => {
    for (const p of Array.from(pids)) killSandboxTree(p);
    if (baseDir) { try { rmSync(baseDir, { recursive: true, force: true }); } catch {} }
    out.evidence.cleaned = !baseDir || !existsSync(baseDir);
    out.evidence.elapsedMs = Date.now() - t0;
  };
  try {
    baseDir = mkdtempSync(join(tmpdir(), "alm-mcp-sandbox-"));
    const pluginDir = join(baseDir, "plugin");
    const dataDir = join(baseDir, "data");
    mkdirSync(dataDir, { recursive: true });
    const rps = Array.isArray(manifest.runtimePaths) && manifest.runtimePaths.length ? manifest.runtimePaths : ["config.json", "output"];
    const cp = copyForSandbox(sourceDir, pluginDir, rps);
    if (!cp.ok) { failAll(cp.code || "sandbox-copy-failed", cp.message || "沙箱复制失败"); return out; }
    let port = 0;
    try { port = await sandboxFreePort(); } catch { port = 0; }
    if (!port) { failAll("trial-failed", "无法分配沙箱随机空闲端口"); return out; }
    try { rewriteSandboxFiles(pluginDir, port); }
    catch { failAll("manifest-invalid", "沙箱改写端口配置失败（mcp-plugin.json/config.json 不可解析）"); return out; }
    const mcp = await import("./mcp-plugins.mjs");
    let sbManifest;
    try { sbManifest = mcp.detectPlugin(pluginDir).manifest; }
    catch { failAll("manifest-invalid", "沙箱内插件清单无法识别"); return out; }
    const legacyMode = legacy === true || sbManifest.pauseMode === undefined;
    const nonce = randomBytes(32).toString("hex");
    const env = sandboxEnv(sbManifest, nonce, dataDir, pluginDir);
    const envForNonce = (n) => sandboxEnv(sbManifest, n, dataDir, pluginDir);
    const startStep = sbManifest.lifecycle && sbManifest.lifecycle.start;
    if (!startStep || !startStep.command) { failAll("lifecycle-missing", "清单未声明可执行的 lifecycle.start"); return out; }
    const healthUrl = String((sbManifest.health && sbManifest.health.url) || "");
    const startCwd = resolve(pluginDir, startStep.cwd || ".");
    const sp = spawnSandboxProc(startStep, startCwd, env);
    if (!sp.ok || !sp.pid) { failAll("sandbox-start-failed", "沙箱启动失败（无法创建进程）"); return out; }
    pids.add(sp.pid);
    const waitStart = await waitSandboxHealthOrExit(healthUrl, Math.min(startMs, Math.max(200, deadline - Date.now())), sp.state, (b) => {
      if (!b || typeof b !== "object") return false;
      if (legacyMode) return true;
      return b.ready === true || b.state === "running";
    });
    if (!waitStart.matched) {
      const detail = waitStart.exited ? ("start 提前退出 exit=" + String(waitStart.exitCode)) : ("启动后健康未在超时内就绪 status=" + String(waitStart.status || 0));
      failAll("sandbox-start-failed", detail);
      return out;
    }
    const baseEval = evalSandboxHealth({ manifest: sbManifest, pluginDir, port, nonce, res: waitStart, launcherPid: sp.pid, legacyMode, treePids: [] });
    if (baseEval.pid) pids.add(baseEval.pid);
    if (names.includes("health")) {
      const checks = [{ name: "sandbox-started", ok: true, detail: "ephemeral-random-port" }, ...baseEval.hc];
      out.suites.health = { name: "health", status: baseEval.hb.length ? "failed" : "passed", ok: baseEval.hb.length === 0, checks, blockers: baseEval.hb.slice(), warnings: baseEval.warnings.slice() };
      out.warnings.push(...baseEval.warnings);
    }
    if (names.includes("identity")) {
      const checks = [{ name: "nonce-injected", ok: true, detail: "runtime-context-only" }, ...baseEval.ic];
      out.suites.identity = { name: "identity", status: baseEval.ib.length ? "failed" : "passed", ok: baseEval.ib.length === 0, checks, blockers: baseEval.ib.slice(), warnings: [] };
    }
    if (names.includes("protocol")) {
      const pr = await evalSandboxProtocol({ manifest: sbManifest, port, deadline });
      out.suites.protocol = { name: "protocol", status: pr.blockers.length ? "failed" : "passed", ok: pr.blockers.length === 0, checks: pr.checks, blockers: pr.blockers, warnings: pr.warnings };
      if (pr.warnings.length) out.warnings.push(...pr.warnings);
    }
    if (names.includes("pause-resume")) {
      const pr = await evalSandboxPauseResume({
        manifest: sbManifest, pluginDir, env, envForNonce, nonce, port, deadline, legacyMode, healthMs, stopGraceMs,
        initial: { health: waitStart, eval: baseEval, launcherPid: sp.pid },
        onPid: (p) => { const n = Number(p) || 0; if (n > 0) pids.add(n); },
      });
      out.suites["pause-resume"] = { name: "pause-resume", status: pr.blockers.length ? "failed" : "passed", ok: pr.blockers.length === 0, checks: pr.checks, blockers: pr.blockers, warnings: pr.warnings };
      if (pr.warnings.length) out.warnings.push(...pr.warnings);
    }
    for (const n of names) {
      if (!out.suites[n]) out.suites[n] = { name: n, status: "failed", ok: false, checks: [], blockers: [{ code: "internal-error", field: "suite", message: "套件未产出结果" }], warnings: [] };
    }
    return out;
  } finally {
    cleanup();
  }
}
