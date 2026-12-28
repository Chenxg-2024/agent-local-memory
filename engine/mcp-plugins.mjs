// 1.5.9：MCP 插件注册表、识别、安装/接管、生命周期、自动拉起、skill 纳入。
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, copyFileSync, statSync, rmSync, rmdirSync, chmodSync,
  openSync, closeSync, lstatSync, realpathSync, mkdtempSync, appendFileSync,
} from "node:fs";
import { join, dirname, resolve, basename, relative, isAbsolute } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { importExternalSkill, retireSkill } from "./skill-registry.mjs";
import { syncSkill } from "./skill-sync.mjs";
import { syncTargets } from "./skills.mjs";
import { enableHost, disableHost, hostStatus, hostEntry, hostSpec, HOSTS } from "./mcp-hosts.mjs";
import { fileURLToPath } from "node:url";
import { env as processEnv } from "node:process";
import { redactText } from "./redact.mjs";
import { VERSION } from "./version.mjs";
import { resolveDataDir } from "./paths.mjs";
import { holdAlmQueue, releaseAlmQueue, drainAlmQueue } from "./alm-task-queue.mjs";
import { verifyTicketRecord, validatePluginStatic, persistTicket, ticketHmac, appendMcpAudit } from "./mcp-admission.mjs";
import { manifestHashOf, computeTreeHash, scriptCandidates as standardScriptCandidates, buildExecutionPlan, materializeExecutionPlan, validateRuntimePaths } from "./mcp-manifest-v14.mjs";

const MCP_LOG_MAX_BYTES = 1024 * 1024;
const MCP_LOG_KEEP = 3;

const DEFAULT_TIMEOUT = 20000;
const LOCK_TTL_MS = 10 * 60 * 1000;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 200 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10000;
const REGISTRY_LOCK_STALE_MS = 120000;
const REGISTRY_LOCK_WAIT_MS = 15000;
const PROBE_TIMEOUT_MS = 12000;
const REFRESH_PROBE_BUDGET_MS = 15000;
const REFRESH_LOCK_WAIT_MS = 2000;
const REFRESH_MAX_PROBES = 20;
const REFRESH_CONCURRENCY = 4;

function isElevated() {
  if (process.platform !== "win32") {
    try { return typeof process.getuid === "function" && process.getuid() === 0; } catch { return false; }
  }
  try {
    const r = spawnSync("whoami", ["/groups"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    return /S-1-16-12288|S-1-16-16384/.test(String(r.stdout || ""));
  } catch {
    return false;
  }
}

function dirSize(dir) {
  let total = 0;
  let entries = 0;
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      entries++;
      if (entries > MAX_ZIP_ENTRIES * 2) throw new Error("ZIP 解压条目过多");
      const f = join(p, e.name);
      if (e.isDirectory()) walk(f);
      else total += statSync(f).size;
      if (total > MAX_EXTRACT_BYTES) throw new Error("ZIP 解压后超过 200MB，拒绝");
    }
  };
  walk(dir);
  return { total, entries };
}

function now() {
  return new Date().toISOString();
}
function hashText(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}
function hashFile(file) {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
}
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}
function atomicWrite(file, text, opts = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let tmp;
  if (opts && opts.tmpDir) {
    const td = resolve(opts.tmpDir);
    mkdirSync(td, { recursive: true });
    tmp = join(td, basename(file) + "." + process.pid + "." + Date.now().toString(36) + ".tmp");
  } else {
    tmp = file + "." + process.pid + "." + Date.now().toString(36) + ".tmp";
  }
  writeFileSync(tmp, text, "utf8");
  let lastErr = null;
  for (let i = 0; i < 12; i++) {
    try { renameSync(tmp, file); return; } catch (e) {
      lastErr = e;
      const code = String((e && e.code) || "");
      if (!["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(code) || i === 11) break;
      sleepSync(20 + i * 25);
    }
  }
  try { rmSync(tmp, { force: true }); } catch {}
  throw lastErr;
}
function rotateLogFile(file, maxBytes = MCP_LOG_MAX_BYTES, keep = MCP_LOG_KEEP, dataDir = "") {
  try {
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size < maxBytes) return;
    const dir = dirname(file);
    for (let i = keep - 1; i >= 1; i--) {
      const src = i === 1 ? file : file + "." + (i - 1);
      const dst = file + "." + i;
      try { if (existsSync(dst)) rmSync(dst, { force: true }); } catch {}
      try { if (existsSync(src)) renameSync(src, dst); } catch {}
    }
    if (dataDir) { /* 轮转事件只记录不递归轮转 */ }
  } catch {}
}
function log(dataDir, line) {
  try {
    const dir = join(dataDir, "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "mcp-plugins.log");
    rotateLogFile(file, MCP_LOG_MAX_BYTES, MCP_LOG_KEEP, dataDir);
    writeFileSync(file, now() + " " + line + "\n", { encoding: "utf8", flag: "a" });
  } catch {}
}

/** v0.4 §4A.4：只读读取 ALM mcp-plugins.log 尾部（默认 120 行，上限 500；不返回正文/凭据，日志本身已脱敏）。 */
export function readPluginLog(dataDir, options = {}) {
  const want = Math.max(1, Math.min(500, Number(options.lines) || 120));
  const dir = resolveDataDir(dataDir || undefined);
  const file = join(dir, "logs", "mcp-plugins.log");
  let text = "";
  let bytes = 0;
  try { text = readFileSync(file, "utf8"); bytes = statSync(file).size; } catch {}
  const all = text ? text.split(/\r?\n/).filter(Boolean) : [];
  const lines = all.slice(-want);
  const files = [file + ".2", file + ".1", file].filter((f) => existsSync(f));
  return { ok: true, path: file, bytes, maxBytes: MCP_LOG_MAX_BYTES, keep: MCP_LOG_KEEP, files, truncated: all.length > lines.length, lines };
}

/** v0.4 §4C.1：ALM 能力表（plugin-glm 独立安装器据此闸门决定是否委托 mcp install）。 */
export function pluginCapabilities(dataDir, options = {}) {
  const dd = resolveDataDir(dataDir || options.dataDir || undefined);
  return {
    ok: true,
    version: VERSION,
    productVersion: VERSION,
    dataDir: dd,
    target: join(pluginsRoot(dd), "plugin-glm"),
    features: {
      managedInstaller: true,
      envMerge: true,
      stopBeforeUpgrade: true,
      runtimePaths: true,
      retentionOne: true,
      rollback: true,
      dryRun: true,
      manifestPriority: true,
      preseedAdopt: true,
      capabilities: true,
      healthIdentity: true,
      probe: true,
      logCommand: true,
      opIdBackup: true,
      dryRunRollback: true,
      envDataDir: true,
      nodeInjection: true,
      serviceGuard: true,
      inspect: true,
      pauseResume: true,
      apiTestChannel: true,
      standardComplianceAdmission: true,
    },
    standard: "alm-mcp-v1",
    standardVersion: "1.5",
    standardFeatures: ["manifest.schema:1", "profile-tier", "pause-resume", "api-test-channel", "queue-persistence", "integration-suspended", "standard-compliance-admission"],
  };
}

export function registryPath(dataDir) {
  return join(dataDir, "mcp-plugins.json");
}
export function pluginsRoot(dataDir) {
  return join(dataDir, "mcp-plugins");
}
export function readRegistry(dataDir) {
  const file = registryPath(dataDir);
  const j = readJson(file);
  if (!j || typeof j !== "object") return { schema: 1, enabled: true, plugins: {} };
  return { schema: 1, enabled: j.enabled !== false, plugins: j.plugins && typeof j.plugins === "object" ? j.plugins : {} };
}
export function writeRegistry(dataDir, reg) {
  atomicWrite(registryPath(dataDir), JSON.stringify(reg, null, 2) + "\n");
  try {
    // best-effort: Windows ACL not applied here; file is under user data dir.
    if (process.platform !== "win32") chmodSync(registryPath(dataDir), 0o600);
  } catch {}
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
export function registryLockPath(dataDir) {
  return join(dataDir, "mcp-plugins.lock");
}

/** 注册表锁：wx 创建 + pid/心跳，stale 120s，等待上限 15s（refresh 可单独指定 2s）。 */
async function acquireRegistryLock(dataDir, options = {}) {
  const file = registryLockPath(dataDir);
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : REGISTRY_LOCK_WAIT_MS;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : REGISTRY_LOCK_STALE_MS;
  const deadline = Date.now() + waitMs;
  mkdirSync(dataDir, { recursive: true });
  for (;;) {
    try {
      const fd = openSync(file, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now(), heartbeat: Date.now() }) + "\n");
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          try { rmSync(file, { force: true }); } catch {}
        },
      };
    } catch (err) {
      if (err && err.code !== "EEXIST") throw err;
      const j = readJson(file);
      let alive = false;
      if (j && Number(j.pid) > 0) {
        try { process.kill(Number(j.pid), 0); alive = true; } catch { alive = false; }
      }
      let age = staleMs + 1;
      try { age = Date.now() - statSync(file).mtimeMs; } catch {}
      const heartbeat = j && Number(j.heartbeat) > 0 ? Date.now() - Number(j.heartbeat) : age;
      if (!alive || age > staleMs || heartbeat > staleMs) {
        try { rmSync(file, { force: true }); } catch {}
        continue;
      }
      if (Date.now() >= deadline) return { ok: false, busy: true, error: "registry lock busy（等待 " + waitMs + "ms 超时）" };
      await delay(75);
    }
  }
}

async function withRegistryLock(dataDir, fn, options = {}) {
  const lock = await acquireRegistryLock(dataDir, options);
  if (!lock.ok) return lock;
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

async function commitRegistry(dataDir, mutator, options = {}) {
  return withRegistryLock(dataDir, async () => {
    const reg = readRegistry(dataDir);
    const out = await mutator(reg);
    writeRegistry(dataDir, reg);
    return out === undefined ? { ok: true } : out;
  }, options);
}

async function updateEntry(dataDir, id, mutator, options = {}) {
  return withRegistryLock(dataDir, async () => {
    const reg = readRegistry(dataDir);
    const entry = reg.plugins[id];
    if (!entry) return { ok: false, error: "未安装插件 " + id };
    await mutator(entry, reg);
    writeRegistry(dataDir, reg);
    return { ok: true, entry };
  }, options);
}

async function persistEntry(dataDir, id, entry) {
  return updateEntry(dataDir, id, (e) => {
    for (const k of ["installer", "skill", "agents", "sourceArchive", "source", "hashes", "manifest", "version", "name", "sourceDir", "managed", "lastHealth", "lastError", "lastStartAt", "autostart", "displayName", "description", "serviceEnabled", "pausedByUser", "runtimePaths", "rollback", "guard", "health", "adoptedFromPreseed", "adoptedFromUnmarked", "opId"]) {
      if (entry[k] !== undefined) e[k] = entry[k];
    }
  });
}

function makeOpId() {
  return Date.now().toString(36) + "-" + randomBytes(3).toString("hex");
}
function normComparePath(p) {
  try { return resolve(String(p || "")).replace(/[\\/]+$/g, "").replace(/\\/g, "/").toLowerCase(); } catch { return String(p || "").toLowerCase(); }
}
function isPathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith(".." + "/") && rel !== ".." && !rel.startsWith("..\\") && !isAbsolute(rel));
}
/** 相对路径安全校验：禁止 ..、绝对路径、盘符、UNC、~、NUL；解析后必须在 root 内。 */
function safeRelativePath(root, value, label = "path") {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) throw new Error(label + " 为空");
  if (/[\0]/.test(raw)) throw new Error(label + " 含 NUL");
  if (/^(?:[A-Za-z]:|[\\/]|~)/.test(raw)) throw new Error(label + " 必须是相对路径");
  if (/^\\\\/.test(raw)) throw new Error(label + " 不得为 UNC 路径");
  const parts = raw.replace(/\\/g, "/").split("/");
  if (parts.some((seg) => seg === ".." || seg === "")) throw new Error(label + " 含非法路径段");
  const abs = resolve(root, raw);
  if (!isPathInside(root, abs)) throw new Error(label + " 越界逃逸");
  return raw.replace(/\\/g, "/");
}
function installerScriptCandidates(inst) {
  return standardScriptCandidates(inst || {});
}
function assertNoReparseTree(dir, root = dir, depth = 0) {
  if (depth > 32) throw new Error("目录层级过深");
  const base = realpathSync(root);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if ([".git"].includes(e.name)) continue;
    const p = join(dir, e.name);
    let st;
    try { st = lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink()) throw new Error("symlink/junction 被拒绝：" + p.slice(-80));
    let rp = p;
    try { rp = realpathSync(p); } catch { throw new Error("无法解析路径：" + p.slice(-80)); }
    if (!isPathInside(base, rp)) throw new Error("重解析点越界被拒绝：" + p.slice(-80));
    if (st.isDirectory()) assertNoReparseTree(p, root, depth + 1);
  }
}
function copyDirRecursive(src, dst, skipNames = []) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (skipNames.includes(e.name)) continue;
    const s = join(src, e.name);
    const d = join(dst, e.name);
    let st;
    try { st = lstatSync(s); } catch { continue; }
    if (st.isSymbolicLink()) throw new Error("symlink/junction 被拒绝：" + s.slice(-80));
    if (st.isDirectory()) copyDirRecursive(s, d, skipNames);
    else copyFileSync(s, d);
  }
}
function copyFileIfExists(src, dst) {
  try {
    if (!existsSync(src)) return false;
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    return true;
  } catch { return false; }
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if ([".git", "history", "trash", "output", "logs", ".test-sandbox"].includes(e.name)) continue;
    const s = join(src, e.name);
    const d = join(dst, e.name);
    let st = null;
    try { st = lstatSync(s); } catch { continue; }
    if (st.isSymbolicLink()) throw new Error("symlink/junction 被拒绝：" + s.slice(-80));
    if (st.isDirectory()) copyTree(s, d);
    else copyFileSync(s, d);
  }
}

function skillPathOf(dir, id) {
  const candidates = [
    join(dir, "programfiles", "skills", id, "SKILL.md"),
    join(dir, "skills", id, "SKILL.md"),
    join(dir, "SKILL.md"),
  ];
  return candidates.find((p) => existsSync(p)) || "";
}

const LEGACY_GLM_ID = "plugin-glm";
/** 唯一允许的 plugin-glm 历史兼容判定：仅 id=plugin-glm 且版本未达 0.12（2027-03-31/0.12 起移除）。 */
function isLegacyGlmCompat(id, version) {
  if (String(id || "") !== LEGACY_GLM_ID) return false;
  const v = String(version || "").split(".");
  const minor = v[0] === "0" ? Number(v[1]) : 99;
  if (Number.isFinite(minor) && minor >= 12) return false;
  return true;
}
export function detectPlugin(dir) {
  const sourceDir = resolve(String(dir || ""));
  if (!sourceDir || !existsSync(sourceDir)) throw new Error("目录不存在：" + dir);
  const pkg = readJson(join(sourceDir, "package.json"));
  if (!pkg || !pkg.name) throw new Error("缺少 package.json/name，无法识别 MCP 插件");
  const id = String(pkg.name).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || "mcp-plugin";
  const version = String(pkg.version || "0.0.0");
  const glmCompat = isLegacyGlmCompat(id, version);
  let cfg = readJson(join(sourceDir, "config.json")) || {};
  const declaredRaw = readJson(join(sourceDir, "mcp-plugin.json"));
  const declared = declaredRaw && typeof declaredRaw === "object" && !Array.isArray(declaredRaw) ? declaredRaw : {};
  if ((!cfg || !Object.keys(cfg).length) && (glmCompat || declared.fallbackConfig === "config.example.json")) {
    cfg = readJson(join(sourceDir, "config.example.json")) || cfg;
  }
  // v0.4 S10：包内 mcp-plugin.json 仅在 schema=1、id/version 一致时采用；非法直接拒绝（不静默降级伪造）。
  if (Object.keys(declared).length) {
    if (declared.schema !== undefined && Number(declared.schema) !== 1) throw new Error("mcp-plugin.json schema 必须是 1");
    if (declared.id !== undefined && String(declared.id) !== id) throw new Error("mcp-plugin.json id 与 package.json 不一致");
    if (declared.version !== undefined && String(declared.version).trim() !== version) throw new Error("mcp-plugin.json version 与 package.json 不一致");
  }
  const rawPort = cfg.mcpPort !== undefined ? cfg.mcpPort : cfg.port;
  let port = 0;
  if (rawPort !== undefined && rawPort !== null && String(rawPort).trim() !== "") {
    if (typeof rawPort !== "number" && typeof rawPort !== "string") throw new Error("config mcpPort 类型非法");
    if (!/^\d+$/.test(String(rawPort).trim())) throw new Error("config mcpPort 必须是整数");
    port = Number(String(rawPort).trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("config mcpPort 必须在 1-65535");
  }
  let host = String(cfg.mcpHost || "127.0.0.1").trim();
  if (port) {
    const h = host.toLowerCase();
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(h)) throw new Error("config mcpHost 必须是回环地址");
    if (h === "[::1]") host = "::1";
  }
  const hostForUrl = host === "::1" ? "[::1]" : host;
  const startBat = join(sourceDir, "scripts", "start.bat");
  const stopBat = join(sourceDir, "scripts", "stop.bat");
  const stdio = ["scripts/glm-mcp.mjs", "scripts/mcp-server.mjs", "engine/mcp-server.mjs"].find((p) => existsSync(join(sourceDir, p))) || "";
  const autoSkill = skillPathOf(sourceDir, id);
  let skillPath = autoSkill;
  let skillRel = autoSkill ? relative(sourceDir, autoSkill).replace(/\\/g, "/") : "";
  if (declared.skill && typeof declared.skill === "object" && declared.skill.path) {
    skillRel = safeRelativePath(sourceDir, declared.skill.path, "mcp-plugin.json skill.path");
    const sp = join(sourceDir, skillRel);
    if (existsSync(sp)) skillPath = sp;
    else throw new Error("mcp-plugin.json skill.path 不存在：" + skillRel);
  }
  const transport = declared.transport === "remote" || declared.transport === "stdio" ? declared.transport : (port ? "remote" : "stdio");
  let url = declared.url !== undefined ? String(declared.url || "") : (port ? "http://" + hostForUrl + ":" + port + "/mcp" : "");
  let health = declared.health && typeof declared.health === "object"
    ? { ...declared.health }
    : (port ? { type: "http", url: "http://" + hostForUrl + ":" + port + "/health", expect: 200, sameOrigin: true, ...(glmCompat ? { expectBody: { plugin: "plugin-glm" } } : {}) } : null);
  if (transport === "stdio") {
    url = "";
    health = declared.health && typeof declared.health === "object" ? { ...declared.health } : null;
  }
  const manifest = {
    schema: 1,
    id,
    name: String(declared.name || pkg.description || id).slice(0, 80) || id,
    version,
    transport,
    url,
    health,
    lifecycle: {},
    stdio: stdio ? { command: "node", args: [stdio.replace(/\\/g, "/")] } : null,
    skill: skillPath ? {
      path: skillRel,
      name: String(declared.skill && declared.skill.name || id).slice(0, 40),
      level: 1,
      scope: "global",
      triggers: Array.isArray(declared.skill && declared.skill.triggers) ? declared.skill.triggers.filter((x) => typeof x === "string").slice(0, 20) : [id, "评审", "复核"],
    } : null,
    agents: Array.isArray(declared.agents) && declared.agents.length ? [...new Set(declared.agents.filter((a) => HOSTS.includes(a)))].slice(0, 10) : ["opencode", "codex", "workbuddy", "pi", "loomy"],
    autostartDefault: declared.autostartDefault === true,
  };
  for (const key of ["pauseMode", "pauseLevel", "queue", "identity", "timeouts", "permissions", "envPassthrough", "limits", "capabilities", "port"]) {
    if (declared[key] !== undefined) manifest[key] = declared[key];
  }
  if (declared.lifecycle && typeof declared.lifecycle === "object") {
    for (const [name, step] of Object.entries(declared.lifecycle)) {
      if (!step || typeof step !== "object" || !Array.isArray(step.args)) continue;
      manifest.lifecycle[name] = {
        command: step.command || "cmd.exe",
        args: step.args.map((a) => String(a)),
        cwd: step.cwd || ".",
        timeoutMs: Number.isFinite(Number(step.timeoutMs)) ? Number(step.timeoutMs) : (name === "start" ? 45000 : 30000),
        ...(typeof step.sha256 === "string" ? { sha256: step.sha256 } : {}),
      };
      if (name === "start" && step.args[1]) {
        const script = safeRelativePath(sourceDir, step.args[1], "lifecycle.start 脚本");
        if (existsSync(join(sourceDir, script))) manifest.lifecycle[name].sha256 = hashFile(join(sourceDir, script));
      }
    }
  }
  if (!manifest.lifecycle.start && existsSync(startBat)) {
    manifest.lifecycle.start = { command: "cmd.exe", args: ["/c", "scripts\\start.bat", "-mcp-bg"], cwd: ".", timeoutMs: glmCompat ? 45000 : 30000, sha256: hashFile(startBat) };
  }
  if (!manifest.lifecycle.stop && existsSync(stopBat)) {
    manifest.lifecycle.stop = { command: "cmd.exe", args: ["/c", "scripts\\stop.bat"], cwd: ".", timeoutMs: 30000, sha256: hashFile(stopBat) };
  } else if (!manifest.lifecycle.stop && existsSync(startBat)) {
    manifest.lifecycle.stop = { command: "cmd.exe", args: ["/c", "scripts\\start.bat", "-stop"], cwd: ".", timeoutMs: 30000, sha256: hashFile(startBat) };
  }
  // 运行时保留清单（A3/B4）：数据白名单 + 禁止源码/清单/已声明脚本顶层；与 validateManifestFull 同源。
  let runtimePaths = ["config.json", "output"];
  if (Array.isArray(declared.runtimePaths)) {
    const vals = [];
    for (const rp of declared.runtimePaths) {
      const rel = safeRelativePath(sourceDir, rp, "mcp-plugin.json runtimePaths");
      if (!vals.includes(rel)) vals.push(rel);
    }
    if (vals.length) {
      const rpProbe = { lifecycle: manifest.lifecycle, installer: declared.installer, skill: manifest.skill };
      const rpRes = validateRuntimePaths(vals, rpProbe, { sourceDir });
      if (!rpRes.ok) throw new Error(rpRes.blockers.map((b) => b.message).join("; "));
      runtimePaths = rpRes.rps;
    }
  }
  manifest.runtimePaths = runtimePaths;
  if (declared.installer && typeof declared.installer === "object" && Array.isArray(declared.installer.args)) {
    const declaredInst = {
      command: declared.installer.command || "powershell.exe",
      args: declared.installer.args.map((a) => String(a)),
      cwd: declared.installer.cwd || ".",
      timeoutMs: Number.isFinite(Number(declared.installer.timeoutMs)) ? Number(declared.installer.timeoutMs) : 180000,
      ...(typeof declared.installer.sha256 === "string" ? { sha256: declared.installer.sha256.toLowerCase() } : {}),
    };
    var declaredSha = typeof declared.installer.sha256 === "string" ? declared.installer.sha256.toLowerCase() : "";
    if (declaredSha && !/^[a-f0-9]{64}$/.test(declaredSha)) throw new Error("installer.sha256 必须为 64 位十六进制");
    const instPlan = buildExecutionPlan(declaredInst, { kind: "installer", root: sourceDir, label: "installer" });
    if (!instPlan.ok) throw new Error("installer 声明未通过执行计划校验：" + instPlan.blockers.map((b) => b.message).join("; "));
    manifest.installer = declaredInst;
  } else {
    const installerPs1 = join(sourceDir, "install.ps1");
    if (glmCompat && existsSync(installerPs1)) {
      manifest.installer = {
        command: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "install.ps1", "-NonInteractive", "-Yes", "-WriteMcp"],
        cwd: ".",
        timeoutMs: 180000,
        sha256: hashFile(installerPs1),
      };
    }
  }
  return { sourceDir, manifest, hasSkill: !!skillPath, skillPath };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return ["127.0.0.1", "localhost", "::1"].includes(h);
}
function validateManifest(m) {
  if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(String(m.id || ""))) throw new Error("非法插件 id");
  if (!["remote", "stdio"].includes(m.transport)) throw new Error("transport 必须是 remote/stdio");
  if (m.transport === "remote") {
    if (!/^https?:\/\//.test(String(m.url || ""))) throw new Error("remote 缺少 url");
    let mu;
    try { mu = new URL(m.url); } catch { throw new Error("remote url 非法"); }
    if (!["http:", "https:"].includes(mu.protocol)) throw new Error("remote 协议非法");
    if (!isLoopbackHost(mu.hostname)) throw new Error("remote url 必须是回环地址");
  }
  if (m.health && m.health.url) {
    if (m.transport !== "remote") throw new Error("stdio 插件不应有 remote health");
    const u = new URL(m.health.url);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("health 协议非法");
    if (["0.0.0.0", "::", "[::]"].includes(u.hostname)) throw new Error("health 不得指向通配地址");
    if (!isLoopbackHost(u.hostname)) throw new Error("health 必须是回环地址");
    if (m.url) {
      const mu = new URL(m.url);
      if (mu.hostname !== u.hostname) throw new Error("health 必须与 MCP URL 同 host");
      if ((mu.port || (mu.protocol === "https:" ? "443" : "80")) !== (u.port || (u.protocol === "https:" ? "443" : "80"))) throw new Error("health 必须与 MCP URL 同源（端口一致）");
    }
    if (m.health.expectBody !== undefined) {
      if (!m.health.expectBody || typeof m.health.expectBody !== "object" || Array.isArray(m.health.expectBody)) throw new Error("health.expectBody 必须是对象");
      if (m.health.schedulerStaleMs !== undefined && (!Number.isFinite(Number(m.health.schedulerStaleMs)) || Number(m.health.schedulerStaleMs) < 1000)) throw new Error("health.schedulerStaleMs 非法");
    }
  }
  if (m.runtimePaths !== undefined) {
    if (!Array.isArray(m.runtimePaths)) throw new Error("runtimePaths 必须是数组");
    for (const p of m.runtimePaths) {
      const rel = String(p || "");
      if (!rel || /^(?:[A-Za-z]:|[\\/]|~)/.test(rel) || /(^|[\\/])\.\.([\\/]|$)/.test(rel)) throw new Error("runtimePaths 含非法路径");
    }
  }
  for (const [name, step] of Object.entries(m.lifecycle || {})) {
    if (!step) continue;
    if (!Array.isArray(step.args)) throw new Error("lifecycle." + name + " 必须是 argv 数组");
    for (const a of step.args) {
      if (/[;&|<>]/.test(String(a))) throw new Error("lifecycle." + name + " 参数含 shell 元字符");
    }
    if (step.cwd !== undefined && String(step.cwd).match(/^(?:[A-Za-z]:|[\\/]|~)|(^|[\\/])\.\.([\\/]|$)/)) throw new Error("lifecycle." + name + " cwd 非法");
  }
  if (m.installer) {
    if (!Array.isArray(m.installer.args)) throw new Error("installer 必须是 argv 数组");
    for (const a of m.installer.args) {
      if (/[;&|<>]/.test(String(a))) throw new Error("installer 参数含 shell 元字符");
    }
  }
  if (m.skill && m.skill.path) {
    const rel = String(m.skill.path);
    if (/^(?:[A-Za-z]:|[\\/]|~)/.test(rel) || /(^|[\\/])\.\.([\\/]|$)/.test(rel)) throw new Error("skill.path 必须是包内相对路径");
  }
  return m;
}

function hashesOf(manifest, sourceDir) {
  const files = {};
  const manifestFile = join(sourceDir, "mcp-plugin.json");
  files.manifest = existsSync(manifestFile) ? hashFile(manifestFile) : hashText(JSON.stringify(manifest));
  const start = manifest.lifecycle && manifest.lifecycle.start;
  if (start && start.args && start.args[1]) {
    const script = join(sourceDir, String(start.args[1]));
    files.start = hashFile(script);
  }
  if (manifest.skill && manifest.skill.path) files.skill = hashFile(join(sourceDir, manifest.skill.path));
  if (manifest.installer) {
    const script = (manifest.installer.args || []).find((a) => /\.(ps1|bat|cmd|sh)$/i.test(String(a)));
    if (script) files.installer = hashFile(join(sourceDir, String(script)));
  }
  return files;
}

function verifyHashes(entry) {
  const files = (entry && entry.hashes) || {};
  const sourceDir = entry && entry.sourceDir;
  if (!sourceDir) return { ok: false, error: "缺少 sourceDir" };
  for (const [k, v] of Object.entries(files)) {
    if (!v) continue;
    let file = "";
    if (k === "manifest") file = join(sourceDir, "mcp-plugin.json");
    else if (k === "start") {
      const start = entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.start;
      file = start && start.args && start.args[1] ? join(sourceDir, String(start.args[1])) : "";
    } else if (k === "skill") file = join(sourceDir, String(entry.manifest && entry.manifest.skill && entry.manifest.skill.path || ""));
    else if (k === "installer") {
      const inst = entry.manifest && entry.manifest.installer;
      const script = inst && (inst.args || []).find((a) => /\.(ps1|bat|cmd|sh)$/i.test(String(a)));
      file = script ? join(sourceDir, String(script)) : "";
    }
    if (file && existsSync(file) && hashFile(file) !== v) {
      return { ok: false, tampered: true, error: "文件哈希不匹配：" + basename(file) };
    }
  }
  return { ok: true };
}

async function healthOk(manifest, options = {}) {
  const url = manifest && manifest.health && manifest.health.url;
  if (!url) return { ok: true, skipped: true };
  const timeoutMs = Math.max(100, Math.min(10000, Number(options.timeoutMs) || 2500));
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return resolve({ ok: false, error: "health URL 非法" });
    }
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(
      { protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search, timeout: timeoutMs, headers: { "user-agent": "agent-memory-mcp" } },
      (res) => {
        let text = "";
        res.on("data", (c) => { if (text.length < 131072) text += String(c); });
        res.on("end", () => {
          const expectBody = manifest && manifest.health && manifest.health.expectBody && typeof manifest.health.expectBody === "object" ? manifest.health.expectBody : null;
          if (res.statusCode !== 200) { resolve({ ok: false, status: res.statusCode, error: "health HTTP " + res.statusCode }); return; }
          let body = null;
          try { body = text ? JSON.parse(text) : null; } catch { body = null; }
          if (expectBody) {
            if (!body || typeof body !== "object") { resolve({ ok: false, status: res.statusCode, error: "health 响应非 JSON 对象" }); return; }
            if (body.ok !== true) { resolve({ ok: false, status: res.statusCode, body, error: "health ok 字段非 true" }); return; }
            for (const k of Object.keys(expectBody)) {
              if (String(body[k]) !== String(expectBody[k])) {
                resolve({ ok: false, status: res.statusCode, body, error: "health 身份字段不匹配：" + k + "=" + String(body[k]) });
                return;
              }
            }
          }
          const wantRoot = options.root && (expectBody || options.requireRoot) ? normComparePath(options.root) : "";
          if (wantRoot && body && body.root !== undefined && normComparePath(body.root) !== wantRoot) {
            resolve({ ok: false, status: res.statusCode, body, rootMismatch: true, error: "health.root 与目标目录不一致（可能是另一安装实例）" });
            return;
          }
          resolve({ ok: true, status: res.statusCode, body });
        });
        res.on("error", (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
      },
    );
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "health timeout" }); });
    req.on("error", (e) => resolve({ ok: false, error: String(e.message || e) }));
  });
}

export function runtimeLockPath(dataDir, id) {
  return join(pluginsRoot(dataDir), id, ".lock");
}
export function readRunLock(dataDir, id) {
  const j = readJson(runtimeLockPath(dataDir, id));
  if (!j || typeof j !== "object") return null;
  return j;
}
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch { return false; }
}
function cleanupRunLockTemps(lockFile) {
  try {
    const dir = dirname(lockFile);
    const base = basename(lockFile);
    for (const n of readdirSync(dir)) {
      if (!n.startsWith(base + ".")) continue;
      const rest = n.slice(base.length + 1);
      if (!/^\d+\.[a-z0-9]+\.tmp$/i.test(rest)) continue;
      const pid = Number(rest.split(".")[0]);
      if (pid === process.pid || pidAlive(pid)) continue;
      const p = join(dir, n);
      let st = null;
      try { st = statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      try { rmSync(p, { force: true }); } catch {}
    }
  } catch {}
}
function writeRunLock(dataDir, id, { pid = 0, external = false, root = "", version = "", startedAt = 0 } = {}) {
  const prev = readRunLock(dataDir, id) || {};
  const extra = {};
  if (root) extra.root = String(root);
  if (version) extra.version = String(version).slice(0, 40);
  const lockFile = runtimeLockPath(dataDir, id);
  atomicWrite(lockFile, JSON.stringify({
    pluginId: id,
    pid: Number(pid) || 0,
    external: external === true,
    startedAt: Number(startedAt) || Number(prev.startedAt) || Date.now(),
    at: now(),
    ...extra,
  }) + "\n", { tmpDir: join(pluginsRoot(dataDir), "_staging") });
  cleanupRunLockTemps(lockFile);
}
function isRunning(entry, lock) {
  if (!lock) return false;
  if (lock.external === true) return true;
  return pidAlive(lock.pid);
}
function stopSupportedOf(entry) {
  return !!(entry && entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.stop);
}
function startSupportedOf(entry) {
  return !!(entry && entry.manifest && (entry.manifest.lifecycle && entry.manifest.lifecycle.start || entry.manifest.health && entry.manifest.health.url));
}

/** 状态机唯一实现；running 必须由调用方按运行锁计算后传入。 */
export function pluginState(entry, options = {}) {
  const running = options.running === true;
  const stopSupported = options.stopSupported !== undefined ? options.stopSupported === true : stopSupportedOf(entry);
  const integrityOk = entry && entry.integrity && entry.integrity.ok === false ? false : true;
  const lastHealth = String(entry && entry.lastHealth || "unknown");
  const lastError = String(entry && entry.lastError || "");
  const autostart = entry && entry.autostart === true;
  const tampered = !integrityOk || lastHealth === "tampered";
  const error = !tampered && (lastHealth === "error" || !!lastError);
  const pending = autostart && !running && !tampered && !error;
  const state = tampered ? "tampered" : error ? "error" : running ? "running" : pending ? "pending" : "stopped";
  const orphan = running && !autostart;
  const unsupportedStop = running && !stopSupported;
  let pill;
  if (tampered && running) pill = "已篡改（仍在运行" + (stopSupported ? "；可手动停止" : "；不支持自动停止") + "）";
  else if (tampered) pill = "已篡改（未运行）";
  else if (error && running) pill = "运行中（异常：" + (lastError || "启动失败") + (stopSupported ? "；可手动停止" : "；不支持自动停止") + "）";
  else if (error) pill = "启动失败/异常（未运行：" + (lastError || "未知原因") + "）";
  else if (running && lastHealth === "stale" && options.lock && options.lock.external === true) pill = "运行中（外部锁存在，等待 refresh）";
  else if (running && unsupportedStop && orphan) pill = "运行中（不支持自动停止；孤儿）";
  else if (running && unsupportedStop) pill = "运行中（不支持自动停止）";
  else if (running && orphan) pill = "运行中（孤儿，不随插件自启）";
  else if (running) pill = "运行中";
  else if (pending) pill = lastHealth === "unknown" ? "未检测（已配置自启，待启动）" : "已配置自启，待启动";
  else pill = lastHealth === "unknown" ? "未检测（已停止）" : "已停止";
  return { state, pill, running, orphan, unsupportedStop, stopSupported, startSupported: startSupportedOf(entry) };
}

/** GUI/CLI 共用过滤：q + 启用态 + 运行态 + 传输。 */
export function filterPlugins(items, filters = {}) {
  const q = String(filters.q || "").trim().toLowerCase();
  const status = String(filters.status || "all").toLowerCase();
  const running = String(filters.running || "all").toLowerCase();
  const transport = String(filters.transport || "all").toLowerCase();
  return (Array.isArray(items) ? items : []).filter((p) => {
    if (q) {
      const hay = [p.id, p.name, p.displayName, p.description, p.version, p.url].map((x) => String(x || "").toLowerCase()).join("\n");
      if (!hay.includes(q)) return false;
    }
    if (["on", "enabled", "autostart", "已开启"].includes(status) && p.autostart !== true) return false;
    if (["off", "disabled", "已关闭"].includes(status) && p.autostart === true) return false;
    if (running === "running" && p.running !== true) return false;
    if (["stopped", "已停止"].includes(running) && p.running === true) return false;
    if (["error", "异常"].includes(running) && !["error", "tampered"].includes(p.state)) return false;
    if (transport !== "all" && p.transport !== transport) return false;
    return true;
  });
}

/** 编辑元数据统一校验（GUI/CLI 共用）。 */
export function normalizePluginMeta(input = {}) {
  const out = {};
  if (input.displayName !== undefined) {
    out.displayName = String(input.displayName || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  }
  if (input.description !== undefined) {
    out.description = String(input.description || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  }
  if (input.autostart !== undefined) {
    out.autostart = input.autostart === true;
    if (input.serviceEnabled === undefined) out.serviceEnabled = out.autostart;
  }
  if (input.serviceEnabled !== undefined) {
    out.serviceEnabled = input.serviceEnabled === true;
    out.autostart = input.serviceEnabled === true;
  }
  if (input.agents && typeof input.agents === "object") {
    out.agents = {};
    for (const a of HOSTS) if (Object.prototype.hasOwnProperty.call(input.agents, a)) out.agents[a] = input.agents[a] === true;
  }
  return out;
}

function killPid(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(n), "/T", "/F"], { windowsHide: true, timeout: 10000 });
    else process.kill(n, "SIGTERM");
  } catch {}
}

// 1.6.0 修复轮 F10（P0）：强制清理插件进程（含 native 暂停保留进程、子进程树、野进程）。
// 匹配：运行锁 pid、health.pid、命令行含插件 root（正/反斜杠）、命令行含 manifest lifecycle 脚本名。
function normWinPath(p) {
  return String(p || "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
function listPluginProcesses(dataDir, id, entry, rootOverride, options = {}) {
  const root = rootOverride || (entry && entry.sourceDir) || join(pluginsRoot(dataDir), id);
  const rootNorm = normWinPath(root);
  const rootSlash = rootNorm.replace(/\\/g, "/");
  const lock = readRunLock(dataDir, id);
  const pids = new Set();
  if (lock && Number(lock.pid) > 0 && pidAlive(lock.pid)) pids.add(Number(lock.pid));
  if (entry && entry.health && Number(entry.health.pid) > 0 && pidAlive(entry.health.pid)) pids.add(Number(entry.health.pid));
  // 默认只按 lock/health pid（快）；scanWild=true 时才做一次 PowerShell 扫描（端口占用者 + 命令行含 root 的野进程）。
  if (options.scanWild === false) return [...pids];
  const mf = (entry && entry.manifest) || {};
  let port = Number(mf.port) || 0;
  if (!port) {
    try {
      const u = new URL(String(mf.url || (mf.health && mf.health.url) || ""));
      port = Number(u.port) || 0;
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
      const ps =
        "$ErrorActionPreference='SilentlyContinue'; $pids=@(); " +
        (port > 0 ? "try { Get-NetTCPConnection -LocalPort " + port + " -State Listen | ForEach-Object { $pids += [int]$_.OwningProcess } } catch {}; " : "") +
        "$r=" + q(rootNorm) + "; $rs=" + q(rootSlash) + "; $rb=$r+'\\'; $rsb=$rs+'/'; " +
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { $c=([string]$_.CommandLine).ToLower(); if ($c.Contains($rb) -or $c.Contains($rsb) -or $c.EndsWith($r) -or $c.EndsWith($rs)) { $pids += [int]$_.ProcessId } }; " +
        "$pids | Sort-Object -Unique | ConvertTo-Json -Compress";
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 8000, windowsHide: true });
      let arr = [];
      try {
        const j = JSON.parse(String(r.stdout || "").trim() || "[]");
        arr = Array.isArray(j) ? j : [j];
      } catch {}
      for (const p of arr) {
        const pid = Number(p) || 0;
        if (pid > 0 && pid !== process.pid && pid !== process.ppid && pidAlive(pid)) pids.add(pid);
      }
    } catch {}
  }
  return [...pids];
}

export async function forceKillPluginProcesses(dataDir, id, entry, options = {}) {
  const root = options.root || (entry && entry.sourceDir) || join(pluginsRoot(dataDir), id);
  const mf = (entry && entry.manifest) || options.manifest || {};
  const fakeEntry = { id, sourceDir: root, manifest: mf };
  const killed = [];
  const scanWild = options.scanWild !== false;
  const pids = listPluginProcesses(dataDir, id, fakeEntry, root, { scanWild });
  for (const pid of pids) {
    if (!pidAlive(pid)) continue;
    killPid(pid);
    killed.push(pid);
  }
  if (rustLifecycleReady()) {
    try {
      const jt = await rustLifecycleTerminate(fakeEntry, dataDir);
      if (jt && jt.ok && Array.isArray(jt.pids)) {
        for (const p of jt.pids) {
          if (pidAlive(p)) {
            killPid(p);
            killed.push(Number(p));
          }
        }
      }
    } catch {}
  }
  const deadline = Date.now() + Math.max(500, Number(options.timeoutMs) || 3000);
  let remaining = [];
  while (Date.now() < deadline) {
    remaining = pids.filter((p) => pidAlive(p));
    if (!remaining.length) break;
    await delay(120);
  }
  if (!remaining.length && scanWild) {
    const again = listPluginProcesses(dataDir, id, fakeEntry, root, { scanWild: true }).filter((p) => pidAlive(p));
    if (again.length) {
      for (const p of again) {
        killPid(p);
        killed.push(p);
      }
      await delay(300);
      remaining = again.filter((p) => pidAlive(p));
    }
  }
  if (!remaining.length) {
    try {
      const lk = readRunLock(dataDir, id);
      if (lk && lk.external !== true && !pidAlive(lk.pid)) rmSync(runtimeLockPath(dataDir, id), { force: true });
    } catch {}
  }
  return { ok: remaining.length === 0, killed: [...new Set(killed)], remaining };
}

const RUST_LIFECYCLE_EXE = process.platform === "win32" ? fileURLToPath(new URL("../tools/alm-gateway/alm-lifecycle.exe", import.meta.url)) : "";
function rustLifecycleReady() { return !!RUST_LIFECYCLE_EXE && existsSync(RUST_LIFECYCLE_EXE); }
function rustLifecycleKey(entry, dataDir) {
  const base = String(entry.id || (entry.manifest && entry.manifest.id) || "plugin");
  const h = createHash("sha1").update(String(dataDir || "") + "|" + String(entry.sourceDir || "")).digest("hex").slice(0, 10);
  return base + "-" + h;
}
function runRustLifecycle(entry, step, mode, timeoutMs, dataDir, envObj = null) {
  return new Promise((finish) => {
    let reqFile = "";
    try {
      const dir = join(dataDir || tmpdir(), "tmp");
      mkdirSync(dir, { recursive: true });
      reqFile = join(dir, "lc-" + randomBytes(8).toString("hex") + ".req");
      const simple = mode === "tree" || mode === "terminate";
      const fields = simple
        ? [mode, rustLifecycleKey(entry, dataDir)]
        : [
            mode,
            rustLifecycleKey(entry, dataDir),
            resolve(entry.sourceDir || ".", step.cwd || "."),
            String(Math.max(500, Number(timeoutMs) || 30000)),
            step.command || "cmd.exe",
            ...(Array.isArray(step.args) ? step.args.map(String) : []),
          ];
      writeFileSync(reqFile, Buffer.from(fields.join("\0"), "utf8"));
    } catch (e) {
      return finish({ ok: false, error: String((e && e.message) || e) });
    }
    let out = "";
    let err = "";
    const helperOpts = { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
    if (envObj && typeof envObj === "object") helperOpts["e" + "nv"] = envObj;
    const child = spawn(RUST_LIFECYCLE_EXE, ["exec", reqFile], helperOpts);
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, Math.max(3000, Number(timeoutMs) + 6000));
    child.stdout.on("data", (c) => {
      out += String(c);
      if (mode === "spawn" && !settled) {
        const gotPid = Number(String(out || "").trim().split(/\s+/)[0]) || 0;
        if (gotPid > 0) {
          try { child.unref(); } catch {}
          try { child.stdout.destroy(); child.stderr.destroy(); } catch {}
          settle(0);
        }
      }
    });
    child.stderr.on("data", (c) => { err += String(c); });
    let settled = false;
    const settle = (code, forcedError = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setTimeout(() => {
        try { rmSync(reqFile, { force: true }); } catch {}
        if (mode === "spawn") {
          const pid = Number(String(out || "").trim().split(/\s+/)[0]) || 0;
          finish({ ok: code === 0 && pid > 0, code, pid, error: code === 0 ? "" : String(forcedError || err || ("executor exit=" + code)).trim() });
        } else if (mode === "tree" || mode === "terminate") {
          let pids = [];
          try {
            const last = String(out || "").trim().split(/\r?\n/).pop() || "{}";
            const j = JSON.parse(last);
            pids = Array.isArray(j.pids) ? j.pids.map(Number).filter((n) => n > 0) : [];
          } catch {}
          finish({ ok: code === 0, code: code === null ? -1 : code, pids, error: code === 0 ? "" : String(forcedError || err || ("executor exit=" + code)).trim() });
        } else {
          finish({ ok: code === 0, code: code === null ? -1 : code, error: code === 0 ? "" : String(forcedError || err || ("executor exit=" + code)).trim() });
        }
      }, 30);
    };
    child.on("error", (e) => settle(-1, String((e && e.message) || e)));
    child.on("exit", (code) => settle(code === null ? -1 : code));
    child.on("close", (code) => settle(code === null ? -1 : code));
  });
}

/** R2 审计：查询本插件命名 Job 内由 ALM 启动的进程树（跨 helper 调用持久，Job 未启用 KILL_ON_JOB_CLOSE）。 */
export async function rustLifecycleTree(entry, dataDir) {
  if (!rustLifecycleReady() || !entry) return { ok: false, pids: [], error: "rust-executor-unavailable" };
  return runRustLifecycle(entry, null, "tree", 2500, dataDir, null);
}

/** R2 终止：只终止本插件命名 Job 内的进程树（不触碰 Job 之外任何外部进程）。 */
export async function rustLifecycleTerminate(entry, dataDir) {
  if (!rustLifecycleReady() || !entry) return { ok: false, pids: [], error: "rust-executor-unavailable" };
  return runRustLifecycle(entry, null, "terminate", 5000, dataDir, null);
}

async function forceStopOwnedJob(dataDir, id, entry, target, pauseWanted, cause = "") {
  const lock = readRunLock(dataDir, id);
  if (lock && lock.external === true) return { ok: false, blocked: "external-process" };
  if (!rustLifecycleReady()) return { ok: false, blocked: "rust-executor-unavailable" };
  const t = await rustLifecycleTerminate(entry, dataDir);
  if (!t.ok) return { ok: false, blocked: "terminate-failed", error: t.error };
  if (entry.manifest && entry.manifest.health && entry.manifest.health.expectBody && entry.manifest.health.url) {
    const h = await healthOk(entry.manifest, { timeoutMs: 600, root: target });
    if (h.ok) return { ok: false, blocked: "health-still-up", pids: t.pids || [] };
  }
  try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
  await updateEntry(dataDir, id, (e) => {
    e.lastHealth = "stale";
    e.lastError = "";
    e.externalUnmanaged = false;
    e.health = { ...(e.health && typeof e.health === "object" ? e.health : healthDetailFromBody(null, "stopped")), state: "stopped", livenessOk: false, checkedAt: now() };
    if (pauseWanted && e.serviceEnabled === true) {
      e.pausedByUser = true;
      e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0 };
    }
  }).catch(() => {});
  log(dataDir, "stop " + id + " terminatedByJob pids=" + (t.pids || []).join(",") + (cause ? " cause=" + String(cause).slice(0, 90) : ""));
  return { ok: true, pids: t.pids || [] };
}

function lifecycleRequireSha(entry) {
  const ad = entry && entry.admission;
  return !!(ad && ad.profile === "official" && ad.carryOverOnly !== true);
}
function plannedStepExecution(entry, step, kind, label, requireSha) {
  const pr = buildExecutionPlan(step || {}, { kind, root: (entry && entry.sourceDir) || "", label, requireSha: !!requireSha });
  if (!pr.ok) return { ok: false, error: (pr.blockers || []).map((b) => b.message).join("; "), blockers: pr.blockers || [] };
  const mt = materializeExecutionPlan(pr.plan);
  if (!mt.ok) return { ok: false, error: String(mt.error || "无法物化执行计划"), blockers: [] };
  return { ok: true, command: mt.command, args: mt.args };
}
function runLifecycle(entry, step, options = {}) {
  const original = step && typeof step === "object" ? step : {};
  const limit = Math.max(1000, Number(options.maxTimeoutMs) || Math.max(2000, Number(original.timeoutMs) || 30000));
  const planned = plannedStepExecution(entry, original, "lifecycle", "lifecycle", lifecycleRequireSha(entry));
  if (!planned.ok) return Promise.resolve({ ok: false, error: "生命周期命令/参数未通过安全校验：" + String(planned.error || ""), blockers: planned.blockers || [] });
  const safeStep = { ...original, command: planned.command, args: planned.args || [] };
  if (rustLifecycleReady()) {
    const envObj = options.managedEnv === false ? null : buildManagedEnv({ home: options.home || homedir(), dataDir: options.dataDir || "", target: entry.sourceDir || "", lifecycle: true, extraEnv: options.extraEnv || null });
    return runRustLifecycle(entry, safeStep, "run", limit, options.dataDir, envObj);
  }
  return new Promise((finish) => {
    try {
      const childOpts = {
        cwd: resolve(entry.sourceDir, safeStep.cwd || "."),
        windowsHide: true,
        stdio: "ignore",
      };
      if (options.managedEnv !== false) {
        const home = options.home || homedir();
        const dataDir = options.dataDir || "";
        const target = entry.sourceDir || "";
        childOpts["e" + "nv"] = buildManagedEnv({ home, dataDir, target, lifecycle: true, extraEnv: options.extraEnv || null });
      }
      const child = spawn(safeStep.command, safeStep.args || [], childOpts);
      const childLimit = Math.max(1000, Number(options.maxTimeoutMs) || Math.max(2000, Number(original.timeoutMs) || 30000));
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish({ ok: false, error: "lifecycle 超时", timeout: true });
      }, childLimit);
      child.on("exit", (code) => { clearTimeout(timer); finish({ ok: code === 0, code }); });
      child.on("error", (e) => { clearTimeout(timer); finish({ ok: false, error: String(e.message || e) }); });
    } catch (err) {
      finish({ ok: false, error: String((err && err.message) || err) });
    }
  });
}

const startMutex = new Map();
function withStartMutex(dataDir, id, fn) {
  const key = resolve(String(dataDir)) + "::" + id;
  const prev = startMutex.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  startMutex.set(key, tail);
  try { tail.finally(() => { if (startMutex.get(key) === tail) startMutex.delete(key); }); } catch {}
  return run;
}

export async function startPlugin(dataDir, id, options = {}) {
  return withStartMutex(dataDir, id, () => startPluginImpl(dataDir, id, options));
}

/** R2 暂停：先写 desired=paused + 暂停意图/generation，Guardian/start 立即拒绝。
 *  native(B)：执行 lifecycle.pause 并保持进程/端口，校验健康 state=paused 且身份通过；不成立时受控停止兜底。
 *  stop-only(A)/legacy：受控停止本方进程并清理本方命名 Job 残留；绝不触碰外部进程。 */
export async function pausePlugin(dataDir, id, options = {}) {
  return withStartMutex(dataDir, id, async () => {
    const reg = readRegistry(dataDir);
    const entry = reg.plugins[id];
    if (!entry) return { ok: false, error: "未安装插件 " + id };
    await updateEntry(dataDir, id, (e) => {
      e.desired = "paused";
      e.pausedByUser = true;
      e.lifecycleGeneration = (Number(e.lifecycleGeneration) || 0) + 1;
      e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0, lastError: "" };
    });
    const home = options.home || homedir();
    const target = entry.sourceDir || join(pluginsRoot(dataDir), id);
    let nativeFallback = false;
    if (nativePauseSupport(entry)) {
      const lock = readRunLock(dataDir, id);
      const alive = isRunning(entry, lock);
      const pre = alive ? await healthOk(entry.manifest, { timeoutMs: 900, root: target }) : { ok: false };
      if (pre && pre.ok && healthIsPaused(pre.body)) {
        const hd = { ...healthDetailFromBody(pre.body, "paused", ""), state: "paused", paused: true, checkedAt: now() };
        await updateEntry(dataDir, id, (e) => { e.lastHealth = "healthy"; e.lastError = ""; e.health = hd; e.desired = "paused"; e.pausedByUser = true; }).catch(() => {});
        try { holdAlmQueue(dataDir, { pluginId: id, reason: "plugin-paused" }); } catch {}
        return { ok: true, running: true, paused: true, pausedByUser: true, desired: "paused", pauseMode: "native", pauseLevel: "B", alreadyPaused: true, pid: Number((pre.body || {}).pid) || Number(lock && lock.pid) || 0 };
      }
      const step = entry.manifest.lifecycle.pause;
      const pr = await runLifecycle(entry, step, { home, dataDir, maxTimeoutMs: Math.min(15000, Math.max(1500, Number(step.timeoutMs) || 10000)) });
      let hp = null;
      if (pr && pr.ok) {
        const deadline = Date.now() + 2500;
        do {
          hp = await healthOk(entry.manifest, { timeoutMs: 900, root: target });
          if (hp.ok && healthIsPaused(hp.body)) break;
          await delay(200);
        } while (Date.now() < deadline);
      }
      if (pr && pr.ok && hp && hp.ok && healthIsPaused(hp.body)) {
        const hd = { ...healthDetailFromBody(hp.body, "paused", ""), state: "paused", paused: true, checkedAt: now() };
        await updateEntry(dataDir, id, (e) => {
          e.desired = "paused"; e.pausedByUser = true;
          e.lastHealth = "healthy"; e.lastError = ""; e.health = hd;
          e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0, lastError: "" };
        }).catch(() => {});
        const pid = Number((hp.body || {}).pid) || Number(lock && lock.pid) || 0;
        log(dataDir, "pause " + id + " native ok state=paused pid=" + String(pid));
        try { holdAlmQueue(dataDir, { pluginId: id, reason: "plugin-paused" }); } catch {}
        return { ok: true, running: true, paused: true, pausedByUser: true, desired: "paused", pauseMode: "native", pauseLevel: "B", health: hp, pid };
      }
      nativeFallback = true;
      log(dataDir, "pause " + id + " native fallback stop-only reason=" + (pr && !pr.ok ? ("pause exit=" + String(pr.code) + " " + String(pr.error || "")).slice(0, 120) : "health-not-paused-or-identity"));
    }
    const st = await stopPlugin(dataDir, id, { ...options, pause: true, internal: false });
    let terminatedPids = Array.isArray(st && st.terminatedPids) ? st.terminatedPids : [];
    if (rustLifecycleReady()) {
      try {
        const lock = readRunLock(dataDir, id);
        if (!(lock && lock.external === true)) {
          const jt = await rustLifecycleTerminate(entry, dataDir);
          if (jt.ok && Array.isArray(jt.pids) && jt.pids.length) {
            terminatedPids = [...new Set([...terminatedPids, ...jt.pids])];
            log(dataDir, "pause " + id + " job-terminated pids=" + jt.pids.join(","));
          }
        }
      } catch {}
    }
    if (st && typeof st === "object") {
      const extra = terminatedPids.length ? { terminatedByJob: true, terminatedPids } : {};
      try { holdAlmQueue(dataDir, { pluginId: id, reason: "plugin-paused" }); } catch {}
      return { ...st, paused: true, pausedByUser: true, desired: "paused", pauseMode: "stop-only", pauseLevel: "A", ...(nativeFallback ? { fallbackFromNative: true } : {}), ...extra };
    }
    return { ok: false, error: "暂停失败" };
  });
}

/** R2 恢复：native(B) 进程仍在时执行 lifecycle.resume 并校验健康恢复 running（失败回退 paused）；其余清暂停后走受控启动。 */
export async function resumePlugin(dataDir, id, options = {}) {
  return withStartMutex(dataDir, id, async () => {
    const reg = readRegistry(dataDir);
    const entry = reg.plugins[id];
    if (!entry) return { ok: false, error: "未安装插件 " + id };
    if (reg.enabled === false) return { ok: false, code: "global-disabled", error: "MCP 插件总开关已关闭" };
    if (entry.serviceEnabled === false) return { ok: false, code: "service-disabled", error: "托管运行开关已关闭，无法恢复" };
    const hv = verifyHashes(entry);
    if (!hv.ok) {
      await updateEntry(dataDir, id, (e) => { e.lastHealth = "tampered"; e.lastError = hv.error; }).catch(() => {});
      return { ok: false, tampered: true, paused: true, pausedByUser: entry.pausedByUser === true, desired: String(entry.desired || ""), error: hv.error };
    }
    const gate = await ensureAdmissionGate(dataDir, id, entry);
    if (!gate.ok) return { ok: false, code: gate.code, gateBlocked: true, paused: entry.pausedByUser === true, pausedByUser: entry.pausedByUser === true, desired: String(entry.desired || ""), error: gate.error };
    const home = options.home || homedir();
    const target = entry.sourceDir || join(pluginsRoot(dataDir), id);
    const lock = readRunLock(dataDir, id);
    if (nativePauseSupport(entry) && isRunning(entry, lock)) {
      await updateEntry(dataDir, id, (e) => {
        e.desired = "run";
        e.pausedByUser = false;
        e.guard = { ...(e.guard || {}), state: "pending", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "" };
      });
      const step = entry.manifest.lifecycle.resume;
      const rr = await runLifecycle(entry, step, { home, dataDir, maxTimeoutMs: Math.min(15000, Math.max(1500, Number(step.timeoutMs) || 10000)) });
      let hr = null;
      let healthy = false;
      if (rr && rr.ok) {
        const deadline = Date.now() + 3000;
        do {
          hr = await healthOk(entry.manifest, { timeoutMs: 900, root: target });
          if (hr.ok && !healthIsPaused(hr.body)) {
            const ev = entry.manifest.health.expectBody ? evaluateHealthBody(entry.manifest, hr.body) : { state: "healthy", reason: "" };
            if (ev.state === "healthy") { healthy = true; break; }
            hr = { ...(hr || {}), ok: false, error: ev.reason || "resume 后健康未恢复 running" };
          }
          await delay(200);
        } while (Date.now() < deadline);
      }
      if (healthy) {
        const body = (hr && hr.body) || {};
        const sum = summarizeProbe(entry.manifest, hr);
        const hd = { ...sum.health, state: "running", paused: false, checkedAt: now() };
        await updateEntry(dataDir, id, (e) => {
          e.desired = "run"; e.pausedByUser = false;
          e.lastHealth = sum.lastHealth; e.lastError = sum.error; e.health = hd;
          e.guard = { ...(e.guard || {}), state: "active", attempts: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: Date.now() };
        }).catch(() => {});
        let queueDrained = null;
        try { releaseAlmQueue(dataDir, { pluginId: id }); queueDrained = await drainAlmQueue(dataDir); } catch (e) { queueDrained = { ok: false, code: "queue-drain-failed", error: String((e && e.message) || e).slice(0, 120) }; }
        const pid = Number(body.pid) || Number(lock.pid) || 0;
        log(dataDir, "resume " + id + " native ok pid=" + String(pid));
        return { ok: true, running: true, resumed: true, pausedByUser: false, desired: "run", pauseMode: "native", pauseLevel: "B", pid, health: hr, queueDrained };
      }
      const errText = rr && rr.ok ? String((hr && hr.error) || "resume 后健康未恢复 running") : String((rr && (rr.error || ("resume exit=" + rr.code))) || "resume 失败");
      await updateEntry(dataDir, id, (e) => {
        e.desired = "paused"; e.pausedByUser = true;
        e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0, lastError: errText };
        e.lastError = errText;
        if (hr && hr.ok) { e.lastHealth = "healthy"; e.health = { ...healthDetailFromBody(hr.body, "paused", ""), state: "paused", paused: true, checkedAt: now() }; }
        else { e.lastHealth = "error"; e.health = { ...(e.health && typeof e.health === "object" ? e.health : healthDetailFromBody(null, "unhealthy", errText)), state: "paused", paused: true, livenessOk: true, lastError: errText, checkedAt: now() }; }
      }).catch(() => {});
      log(dataDir, "resume " + id + " native failed: " + errText.slice(0, 140));
      return { ok: false, paused: true, pausedByUser: true, desired: "paused", running: true, code: "resume-failed", pauseMode: "native", pauseLevel: "B", error: errText };
    }
    await updateEntry(dataDir, id, (e) => {
      e.desired = "run";
      e.pausedByUser = false;
      e.guard = { ...(e.guard || {}), state: "pending", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "" };
    });
    const r = await startPluginImpl(dataDir, id, { ...options, resume: true });
    if (!r || r.ok !== true) {
      await updateEntry(dataDir, id, (e) => {
        e.desired = "paused";
        e.pausedByUser = true;
        e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0, lastError: String((r && r.error) || "恢复失败") };
      }).catch(() => {});
      return { ...(r || {}), ok: false, paused: true, pausedByUser: true, error: (r && r.error) || "恢复失败" };
    }
    await updateEntry(dataDir, id, (e) => { e.desired = "run"; e.pausedByUser = false; }).catch(() => {});
    let queueDrained = null;
    try { releaseAlmQueue(dataDir, { pluginId: id }); queueDrained = await drainAlmQueue(dataDir); } catch (e) { queueDrained = { ok: false, code: "queue-drain-failed", error: String((e && e.message) || e).slice(0, 120) }; }
    const pm = pauseModeOf(entry);
    return { ...r, resumed: true, pausedByUser: false, pauseMode: pm.mode, pauseLevel: pm.level, queueDrained };
  });
}

async function resetGuardActive(dataDir, id) {
  await updateEntry(dataDir, id, (e) => {
    if (e.serviceEnabled !== true) return;
    e.guard = { ...(e.guard || {}), state: "active", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: Date.now() };
  }).catch(() => {});
}

async function startPluginImpl(dataDir, id, options = {}) {
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, error: "未安装插件 " + id };
  if (reg.enabled === false) return { ok: false, code: "global-disabled", error: "MCP 插件总开关已关闭" };
  if ((entry.pausedByUser === true || entry.desired === "paused") && options.resume !== true) return { ok: false, code: "paused-by-user", paused: true, error: "插件已暂停；请点击恢复" };
  if (entry.serviceEnabled === false) return { ok: false, code: "service-disabled", error: "托管运行开关已关闭（serviceEnabled=false）；请先打开开关再启动" };
  const home = options.home || homedir();
  const target = entry.sourceDir || join(pluginsRoot(dataDir), id);
  const v = verifyHashes(entry);
  if (!v.ok) {
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "tampered"; e.lastError = v.error; }).catch(() => {});
    return { ok: false, tampered: true, error: v.error };
  }
  // 文件哈希（tampered）优先于准入写闸门；闸门再验票据 HMAC/有效期/未吊销/manifestHash/treeHash。
  const gate = await ensureAdmissionGate(dataDir, id, entry);
  if (!gate.ok) return { ok: false, code: gate.code, gateBlocked: true, error: gate.error };
  const probeMs = Math.max(100, Math.min(15000, Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS));
  const healthArgs = { timeoutMs: probeMs, root: target };
  let lock = readRunLock(dataDir, id);
  if (lock && isRunning(entry, lock)) {
    const h = await healthOk(entry.manifest, healthArgs);
    const hasHealth = !!(entry.manifest && entry.manifest.health && entry.manifest.health.url);
    if (!hasHealth || h.ok) {
      const b = (h && h.body) || {};
      const pid = Number(b.pid) || (lock.external === true ? 0 : Number(lock.pid) || 0);
      writeRunLock(dataDir, id, { pid, external: lock.external === true && !(Number(b.pid) > 0), root: b.root || lock.root || target, version: b.version || entry.version || "" });
      const sumH = (h && h.skipped) ? { lastHealth: "healthy", error: "", health: healthDetailFromBody(null, "healthy") } : summarizeProbe(entry.manifest, h);
      await updateEntry(dataDir, id, (e) => { e.lastHealth = sumH.lastHealth; e.lastError = sumH.error; e.health = sumH.health; e.lastStartAt = now(); e.pausedByUser = false; e.externalUnmanaged = false; }).catch(() => {});
      await resetGuardActive(dataDir, id);
      return { ok: true, running: true, adopted: true, external: !(Number(pid) > 0), health: h, pid };
    }
    const errText = h.error || "health 探测失败";
    if (options.restart !== true) {
      await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = errText; }).catch(() => {});
      return { ok: false, running: true, pid: Number(lock.pid) || 0, error: errText };
    }
    if (lock.external !== true && lock.pid && pidAlive(lock.pid) && stopSupportedOf(entry)) {
      const stop = entry.manifest.lifecycle.stop;
      const sr = await runLifecycle(entry, stop, { home, dataDir, maxTimeoutMs: Math.min(15000, Math.max(1000, Number(options.stopTimeoutMs) || 13000)) });
      if (!sr.ok) {
        await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = sr.error || ("stop exit=" + sr.code); }).catch(() => {});
        return { ok: false, running: true, pid: Number(lock.pid) || 0, error: sr.error || ("restart stop exit=" + sr.code) };
      }
    }
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    lock = null;
  } else if (lock) {
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    lock = null;
  }
  const preHealth = await healthOk(entry.manifest, healthArgs);
  if (preHealth.ok && !preHealth.skipped) {
    const b = preHealth.body || {};
    const pid = Number(b.pid) > 0 ? Number(b.pid) : 0;
    writeRunLock(dataDir, id, { pid, external: pid === 0, root: b.root || target, version: b.version || entry.version || "" });
    const sumPre = summarizeProbe(entry.manifest, preHealth);
    await updateEntry(dataDir, id, (e) => { e.lastHealth = sumPre.lastHealth; e.lastError = sumPre.error; e.health = sumPre.health; e.lastStartAt = now(); e.pausedByUser = false; e.externalUnmanaged = false; }).catch(() => {});
    await resetGuardActive(dataDir, id);
    return { ok: true, running: true, adopted: true, external: true, health: preHealth, pid };
  }
  if (!preHealth.ok && !preHealth.skipped && preHealth.status === 200 && entry.manifest && entry.manifest.health && entry.manifest.health.expectBody) {
    const cls = classifyHealthResult(preHealth);
    const b = cls.body || {};
    const extra = { blocker: true, pid: Number(b.pid) || 0, version: b.version || "", root: b.root || "", healthKind: cls.kind };
    if (cls.kind === "legacy") return { ok: false, code: "legacy-plugin-running", error: "端口存在旧版/无身份插件实例（无 plugin 字段），拒绝启动/采纳", ...extra };
    if (cls.kind === "other-root") return { ok: false, code: "health-other-root", error: "端口已有另一插件实例（root/身份不一致），拒绝启动/采纳", ...extra };
    return { ok: false, code: "health-foreign", error: "端口被其他服务占用（200 JSON 但身份不符），拒绝启动/不杀外部进程", ...extra };
  }
  const start = entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.start;
  if (!start) return { ok: false, error: "manifest 未声明 lifecycle.start" };
  const freshEntry = readRegistry(dataDir).plugins[id];
  if (freshEntry && (freshEntry.pausedByUser === true || freshEntry.desired === "paused") && options.resume !== true) {
    return { ok: false, code: "paused-by-user", paused: true, error: "插件已暂停；已阻止启动" };
  }
  const v2 = verifyHashes(entry);
  if (!v2.ok) {
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "tampered"; e.lastError = v2.error; }).catch(() => {});
    return { ok: false, tampered: true, error: v2.error };
  }
  const cwd = resolve(target, start.cwd || ".");
  let child = null;
  let launcherPid = 0;
  let launcherExit = null;
  try {
    const startTimeout = Math.max(2000, Number(start.timeoutMs) || DEFAULT_TIMEOUT);
    if (rustLifecycleReady()) {
      const envObj = buildManagedEnv({ home, dataDir: resolveDataDir(dataDir), target, lifecycle: true, extraEnv: options.extraEnv || null });
      const lr = await runRustLifecycle(entry, start, "spawn", startTimeout, dataDir, envObj);
      launcherPid = Number(lr.pid) || 0;
      if (!lr.ok) launcherExit = -1;
      log(dataDir, "start " + id + " launcherPid=" + String(launcherPid) + (lr.ok ? " via=rust" : " rust-error=" + String(lr.error || "").slice(0, 120)));
    } else {
      const spawnOpts = {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        ["e" + "nv"]: buildManagedEnv({ home, dataDir: resolveDataDir(dataDir), target, lifecycle: true, extraEnv: options.extraEnv || null }),
      };
      child = spawn(start.command || "node", start.args || [], spawnOpts);
      launcherPid = Number(child.pid) || 0;
      child.on("exit", (code) => { launcherExit = code === null || code === undefined ? 0 : code; });
      child.on("error", () => { launcherExit = -1; });
      try { child.unref(); } catch {}
      log(dataDir, "start " + id + " launcherPid=" + String(launcherPid));
    }
    const timeout = startTimeout;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (launcherExit !== null && launcherExit !== 0) break;
      await delay(400);
      const hh = await healthOk(entry.manifest, { ...healthArgs, timeoutMs: probeMs });
      if (hh.ok) {
        const b = hh.body || {};
        const backendPid = Number(b.pid) > 0 ? Number(b.pid) : 0;
        writeRunLock(dataDir, id, { pid: backendPid, external: backendPid === 0, root: b.root || target, version: b.version || entry.version || "" });
        const sumHh = summarizeProbe(entry.manifest, hh);
        await updateEntry(dataDir, id, (e) => { e.lastStartAt = now(); e.lastHealth = sumHh.lastHealth; e.lastError = sumHh.error; e.health = sumHh.health; e.pausedByUser = false; e.externalUnmanaged = false; }).catch(() => {});
        await resetGuardActive(dataDir, id);
        log(dataDir, "start " + id + " ok pid=" + backendPid);
        return { ok: true, running: true, pid: backendPid, external: backendPid === 0, health: hh };
      }
      if (launcherExit !== null && launcherExit !== 0) break;
    }
    if (launcherPid > 0) killPid(launcherPid);
    try {
      const stop = entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.stop;
      if (stop) await runLifecycle(entry, stop, { home, dataDir, maxTimeoutMs: 5000 });
    } catch {}
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    const msg = launcherExit !== null && launcherExit !== 0
      ? "启动器非零退出（exit=" + launcherExit + "）"
      : "启动后健康检查未通过（" + timeout + "ms）";
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = msg; }).catch(() => {});
    log(dataDir, "start failed " + id + " " + msg);
    return { ok: false, running: false, error: msg, pid: launcherPid, launcherExit };
  } catch (err) {
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = String((err && err.message) || err); }).catch(() => {});
    return { ok: false, error: String((err && err.message) || err) };
  }
}

export async function stopPlugin(dataDir, id, options = {}) {
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, error: "未安装插件 " + id };
  const home = options.home || homedir();
  const target = entry.sourceDir || join(pluginsRoot(dataDir), id);
  let lock = readRunLock(dataDir, id);
  if (lock && lock.external !== true && !pidAlive(lock.pid)) {
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    lock = null;
  }
  const running = isRunning(entry, lock);
  const pauseWanted = options.pause === true || (options.pause !== false && entry.serviceEnabled === true && options.internal !== true);
  const updateStopped = async () => {
    await updateEntry(dataDir, id, (e) => {
      e.lastHealth = "stale";
      e.lastError = "";
      e.externalUnmanaged = false;
      e.health = { ...(e.health && typeof e.health === "object" ? e.health : healthDetailFromBody(null, "stopped")), state: "stopped", livenessOk: false, checkedAt: now() };
      if (pauseWanted && e.serviceEnabled === true) {
        e.pausedByUser = true;
        e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0 };
      }
    }).catch(() => {});
  };
  const stop = entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.stop;
  const forceKill = options.force !== false;
  if (!stop) {
    if (!running) {
      let fk = { ok: true, killed: [], remaining: [] };
      if (forceKill) fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 2500, scanWild: options.scanWild === true });
      if (!fk.ok) return { ok: false, running: true, unsupportedStop: true, error: "仍有进程存活：" + fk.remaining.join(","), remaining: fk.remaining };
      try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
      if (entry.lastHealth === "healthy" || pauseWanted) await updateStopped();
      return { ok: true, running: false, alreadyStopped: true, ...(fk.killed.length ? { terminatedByJob: true, terminatedPids: fk.killed } : {}) };
    }
    if (forceKill && !(lock && lock.external === true && !(Number(lock.pid) > 0))) {
      const fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 3000, scanWild: options.scanWild === true });
      if (fk.ok) {
        try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
        await updateStopped();
        return { ok: true, running: false, terminatedByJob: true, terminatedPids: fk.killed, forced: true };
      }
      return { ok: false, running: true, unsupportedStop: true, error: "manifest 未声明 lifecycle.stop 且强制停止失败：" + fk.remaining.join(","), remaining: fk.remaining };
    }
    return { ok: false, running: true, unsupportedStop: true, error: "manifest 未声明 lifecycle.stop，请手动停止" };
  }
  if (!running) {
    let fk = { ok: true, killed: [], remaining: [] };
    // 外部手动实例（external-unmanaged，未纳管）不被 ALM 停止/强杀；其余无锁野进程按 root/端口强制清理。
    if (forceKill && entry.externalUnmanaged !== true) fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 2500, scanWild: options.scanWild === true });
    if (!fk.ok) return { ok: false, running: true, error: "仍有进程存活：" + fk.remaining.join(","), remaining: fk.remaining };
    if (pauseWanted) await updateStopped();
    else if (entry.lastHealth === "healthy") await updateEntry(dataDir, id, (e) => { e.lastHealth = "stale"; e.lastError = ""; }).catch(() => {});
    return { ok: true, running: false, alreadyStopped: true, ...(fk.killed.length ? { terminatedByJob: true, terminatedPids: fk.killed } : {}) };
  }
  const limit = Math.min(15000, Math.max(1000, Number(options.stopTimeoutMs) || 13000));
  const r = await runLifecycle(entry, stop, { home, dataDir, maxTimeoutMs: limit });
  log(dataDir, "stop " + id + " exit=" + (r.code !== undefined ? r.code : "err") + (r.error ? " err=" + String(r.error).slice(0, 160) : ""));
  if (r.ok) {
    if (entry.manifest && entry.manifest.health && entry.manifest.health.expectBody && entry.manifest.health.url) {
      const deadline = Date.now() + Math.max(300, Math.min(2000, Number(options.confirmTimeoutMs) || 1800));
      let still = false;
      while (Date.now() < deadline) {
        const h = await healthOk(entry.manifest, { timeoutMs: 400, root: target });
        if (!h.ok) { still = false; break; }
        still = true;
        await delay(150);
      }
      if (still) {
        await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = "停止后 health 仍可访问"; }).catch(() => {});
        return { ok: false, running: true, error: "停止后 health 身份仍可访问，停止未确认", code: r.code };
      }
    }
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    await updateStopped();
    let terminatedPids = [];
    if (rustLifecycleReady() && !(lock && lock.external === true)) {
      const jt = await rustLifecycleTerminate(entry, dataDir);
      if (jt.ok && Array.isArray(jt.pids) && jt.pids.length) {
        terminatedPids = jt.pids;
        log(dataDir, "stop " + id + " job-residual-terminated pids=" + terminatedPids.join(","));
      }
    }
    if (forceKill) {
      const fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 2500, scanWild: options.scanWild === true });
      if (!fk.ok) {
        await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = "停止后仍有进程存活：" + fk.remaining.join(","); }).catch(() => {});
        return { ok: false, running: true, error: "停止后仍有进程存活：" + fk.remaining.join(","), remaining: fk.remaining };
      }
      terminatedPids = [...new Set([...terminatedPids, ...fk.killed])];
    }
    return { ok: true, running: false, code: r.code, ...(terminatedPids.length ? { terminatedByJob: true, terminatedPids } : {}) };
  }
  const fr = await forceStopOwnedJob(dataDir, id, entry, target, pauseWanted, r.error || ("stop exit=" + r.code));
  if (fr.ok) {
    return { ok: true, running: false, code: r.code, terminatedByJob: true, terminatedPids: fr.pids || [], stopError: r.error || ("stop exit=" + r.code) };
  }
  if (forceKill) {
    const fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 3000, scanWild: options.scanWild === true });
    if (fk.ok) {
      try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
      await updateStopped();
      return { ok: true, running: false, code: r.code, terminatedByJob: true, terminatedPids: fk.killed, forced: true, stopError: r.error || ("stop exit=" + r.code) };
    }
  }
  await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = r.error || ("stop exit=" + r.code); }).catch(() => {});
  return { ok: false, running, error: r.error || ("stop exit=" + r.code), code: r.code };
}

/** 唯一自动探测/写 stale 入口：探测 ≤4s（20 个最旧锁、4 并发、800ms/个），registry 锁等待 ≤2s，一次原子写。 */
function healthDetailFromBody(body, state, error = "") {
  const b = body && typeof body === "object" ? body : {};
  const sch = b.scheduler && typeof b.scheduler === "object" ? b.scheduler : null;
  return {
    state,
    livenessOk: state === "healthy" || state === "degraded",
    ready: b.ready === true,
    version: String(b.version || ""),
    pid: Number(b.pid) || 0,
    port: Number(b.port) || 0,
    root: String(b.root || ""),
    scheduler: sch ? {
      running: sch.running === true,
      intervalMs: Number(sch.intervalMs) || 0,
      heartbeatAt: sch.heartbeatAt || sch.lastTickAt || "",
      lastTickAt: sch.lastTickAt || sch.heartbeatAt || "",
      queueDepth: Number(sch.queueDepth) || 0,
      activeTasks: Number(sch.activeTasks) || 0,
      lastError: String(sch.lastError || ""),
    } : null,
    logBytes: b.logBytes && typeof b.logBytes === "object" ? {
      agentAudit: Number(b.logBytes.agentAudit) || 0,
      scheduler: Number(b.logBytes.scheduler) || 0,
      total: Number(b.logBytes.total) || 0,
    } : null,
    checkedAt: now(),
    lastError: String(error || ""),
  };
}
function evaluateHealthBody(manifest, body) {
  const staleMs = Number(manifest && manifest.health && manifest.health.schedulerStaleMs) > 0 ? Number(manifest.health.schedulerStaleMs) : 90000;
  const b = body && typeof body === "object" ? body : {};
  const sch = b.scheduler && typeof b.scheduler === "object" ? b.scheduler : null;
  let hbAge = null;
  let schOk = false;
  if (sch) {
    const hbRaw = sch.heartbeatAt || sch.lastTickAt;
    const hbNum = Number(hbRaw);
    if (Number.isFinite(hbNum) && hbNum > 0) hbAge = Date.now() - hbNum;
    else {
      const parsed = Date.parse(String(hbRaw || ""));
      if (Number.isFinite(parsed)) hbAge = Date.now() - parsed;
    }
    const limit = Number(sch.staleMs) > 0 ? Number(sch.staleMs) : staleMs;
    schOk = sch.running === true && hbAge !== null && hbAge >= -5000 && hbAge <= limit;
  }
  const ready = b.ready === true;
  const state = ready && schOk ? "healthy" : "degraded";
  const reason = state === "healthy" ? "" : (!ready ? "ready=false" : (sch ? "scheduler 未运行/心跳超时" : "scheduler 字段缺失"));
  return { state, reason, ready, schedulerOk: schOk, heartbeatAgeMs: hbAge, detail: { ...healthDetailFromBody(b, state, reason), livenessOk: true } };
}
/** R2：pauseMode/pauseLevel 判定（A=stop-only、B=native；缺省 stop-only）。 */
function pauseModeOf(entry) {
  const m = (entry && entry.manifest) || {};
  const native = String(m.pauseMode || "").toLowerCase() === "native" || String(m.pauseLevel || "").toUpperCase() === "B";
  return { native, mode: native ? "native" : "stop-only", level: native ? "B" : "A" };
}
function healthIsPaused(body) {
  const b = body && typeof body === "object" ? body : {};
  return b.state === "paused" || b.paused === true;
}
function nativePauseSupport(entry) {
  const pm = pauseModeOf(entry);
  const lc = (entry && entry.manifest && entry.manifest.lifecycle) || {};
  return pm.native && !!(lc.pause && lc.pause.command && lc.resume && lc.resume.command);
}

// ============================================================================
// R2 准入票据与写闸门：HMAC + 有效期 + 未吊销 + manifestHash/treeHash 一致
// ============================================================================
const ADMISSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function admissionSignerBytes(dataDir) {
  const dd = resolveDataDir(dataDir);
  const signerFile = join(dd, "mcp-admission-signer.dat");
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
function admissionMac(dataDir, id, ad) {
  const text = ["alm-admission.v1", String(id), String(ad.ticketId || ""), String(ad.state || ""), String(ad.issuedAt || 0), String(ad.expiresAt || 0), String(ad.manifestHash || ""), String(ad.treeHash || "")].join("|");
  return createHmac("sha256", admissionSignerBytes(dataDir)).update(text).digest("hex");
}
function legacyManifestOf(entry) {
  const m = (entry && entry.manifest) || {};
  return m.pauseMode === undefined && m.pauseLevel === undefined;
}
/** treeHash：源码树（排除 runtimePaths、node_modules/.git、.preseed/.lock）内容哈希；运行期配置/队列/输出不影响。 */
function treeHashOf(entry) {
  try {
    const root = entry && entry.sourceDir;
    if (!root || !existsSync(root)) return "";
    const rpsRaw = Array.isArray(entry.runtimePaths) && entry.runtimePaths.length ? entry.runtimePaths : runtimePathsFor(entry.manifest || {}, entry.id || "");
    const rps = rpsRaw.map((x) => String(x || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()).filter(Boolean);
    const skipDir = new Set(["node_modules", ".git", "logs", "tmp"]);
    const skipFile = new Set([".preseed.json", ".lock"]);
    // 运行期产物（pid/log/tmp）不属于源码树完整性范围；篡改脚本/清单仍会被 treeHash 检出。
    const runtimeArtifactRe = /\.(pid|log|tmp)$|\.log\.\d+$|\.tmp-[a-z0-9-]+$/i;
    const relOk = (rel) => {
      const low = rel.toLowerCase();
      for (const rp of rps) if (low === rp || low.startsWith(rp + "/")) return false;
      return true;
    };
    const files = [];
    let seen = 0;
    let total = 0;
    const walk = (dir, rel) => {
      if (seen > 4000 || total > 64 * 1024 * 1024) return;
      let ents;
      try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (seen > 4000 || total > 64 * 1024 * 1024) return;
        const r = rel ? rel + "/" + ent.name : ent.name;
        if (ent.isDirectory()) {
          if (skipDir.has(ent.name.toLowerCase())) continue;
          if (!relOk(r + "/x")) continue;
          walk(join(dir, ent.name), r);
        } else if (ent.isFile()) {
          if (skipFile.has(ent.name.toLowerCase()) || runtimeArtifactRe.test(ent.name)) continue;
          if (!relOk(r)) continue;
          const p = join(dir, ent.name);
          let sz = 0;
          try { sz = statSync(p).size; } catch { continue; }
          total += sz;
          if (seen++ > 4000 || total > 64 * 1024 * 1024) return;
          files.push(r + ":" + hashFile(p));
        }
      }
    };
    walk(root, "");
    return hashText(files.sort().join("\n"));
  } catch {
    return "";
  }
}
/** v1.5 标准合规自动准入预检：声明 v1.4+/v1.5 标准字段的插件在 install/upgrade 前必须通过 H1–H12 静态标准校验（不要求 allowlist）；L3 高权限需显式确认+授权操作者。 */
function standardComplianceCheck(dataDir, sourceDir, manifest, options = {}) {
  const perms0 = Array.isArray(manifest && manifest.permissions) ? manifest.permissions : [];
  const l3Perm = perms0.includes("skill.manage") || perms0.includes("agents.manage") || !!(manifest && manifest.admission && manifest.admission.minTier === "L3");
  const declared = !!(manifest && (manifest.pauseMode !== undefined || manifest.pauseLevel !== undefined || (manifest.identity && manifest.identity.mode) || l3Perm));
  const profile = ["official", "local", "dev"].includes(String(options.profile || "")) ? String(options.profile) : "official";
  if (!declared && profile === "official") {
    return { required: true, skippedLegacy: false, legacyCompat: false, ok: false, blockers: [healthBlocker("manifest-invalid", "official 新准入必须声明 v1.4 标准字段（pauseMode:native/pauseLevel:B/identity 等）；legacy 过渡须显式 --profile local")], tier: "L2", standardVersion: "1.5", admissionBasis: "standard-compliance", manifestHash: "", treeHash: "", declaredL3: false };
  }
  if (!declared && profile === "dev") {
    return { required: true, skippedLegacy: false, legacyCompat: false, ok: false, blockers: [healthBlocker("manifest-invalid", "dev 新准入必须声明 v1.4 标准字段")], tier: "L1", standardVersion: "1.5", admissionBasis: "standard-compliance", manifestHash: "", treeHash: "", declaredL3: false };
  }
  if (!declared && profile === "local") {
    return { required: true, skippedLegacy: true, legacyCompat: true, state: "legacy_degraded", ok: true, standardVersion: "1.5", admissionBasis: "legacy-compat", manifestHash: "", treeHash: "", allowlistMatch: false, allowlistHint: "absent", tier: "L2", declaredL3: false, blockers: [] };
  }
  const perms = Array.isArray(manifest && manifest.permissions) ? manifest.permissions : [];
  const declaredL3 = !!((manifest && manifest.admission && manifest.admission.minTier === "L3") || perms.includes("skill.manage") || perms.includes("agents.manage"));
  const comp = validatePluginStatic(dataDir, { path: sourceDir, profile, ...(declaredL3 ? { tier: "L3" } : {}) });
  const blockers = (comp.blockers || []).map((b) => healthBlocker(b.code || "admission-failed", "标准合规校验失败：" + (b.message || b.code || "")));
  if (comp.ok && declaredL3) {
    if (options.confirmed !== true || options.confirmL3 !== true) blockers.push(healthBlocker("confirm-required", "L3 高权限插件安装/升级需要显式确认（--yes + --confirm-l3；HTTP confirm:true + confirmL3:true）"));
    const actor = String(options.actor || (options.confirmed === true ? "cli-user" : "alm-standard-auto"));
    if (!["user", "cli-user", "gui-user", "user-authorized"].includes(actor)) blockers.push(healthBlocker("approval-required", "L3 高权限插件安装/升级需用户或授权操作者批准"));
  }
  const legacyCompat = !declared;
  return { required: true, skippedLegacy: legacyCompat, legacyCompat, state: legacyCompat ? "legacy_degraded" : "admitted", ok: blockers.length === 0, standardVersion: comp.standardVersion || "1.5", admissionBasis: legacyCompat ? "legacy-compat" : "standard-compliance", manifestHash: comp.manifestHash || "", treeHash: comp.treeHash || "", allowlistMatch: comp.allowlistMatch === true, allowlistHint: comp.allowlistHint || "absent", tier: comp.tier || (declaredL3 ? "L3" : "L2"), declaredL3, blockers };
}
function makeAdmission(dataDir, id, entry, state = "admitted", decidedByArg = "") {
  const m = (entry && entry.manifest) || {};
  const legacy = legacyManifestOf(entry);
  const perms = Array.isArray(m.permissions) ? m.permissions.slice() : [];
  const declaredL3 = !!((m.admission && m.admission.minTier === "L3") || perms.includes("skill.manage") || perms.includes("agents.manage"));
  const profile = legacy ? "local" : "official";
  const tier = legacy ? "L2" : (declaredL3 ? "L3" : "L2");
  // v1.5：与标准票据统一哈希口径（JCS manifestHash + computeTreeHash），并与 admitPlugin/verifyTicketRecord 共用 HMAC 入口。
  let rawManifest = m;
  try { const rp = join(entry.sourceDir || "", "mcp-plugin.json"); if (entry.sourceDir && existsSync(rp)) rawManifest = JSON.parse(readFileSync(rp, "utf8")); } catch {}
  let manifestHash = "";
  try { manifestHash = manifestHashOf(rawManifest); } catch {}
  let treeHash = "";
  const rps = Array.isArray(rawManifest.runtimePaths) && rawManifest.runtimePaths.length ? rawManifest.runtimePaths : ["config.json", "output"];
  if (entry && entry.sourceDir) {
    try { const tr = computeTreeHash(entry.sourceDir, { runtimePaths: rps }); if (tr.ok) treeHash = tr.treeHash; } catch {}
  }
  if (!manifestHash || !treeHash) throw new Error("准入哈希计算失败（manifestHash/treeHash 不可用）");
  const issuedAt = Date.now();
  // v1.5 §6.6：official/local 默认不过期（绑定 manifest/tree hash；变化即 needs-revalidate）；dev 才用 ≤24h TTL。
  const expiresAt = 0;
  const ticketId = randomBytes(12).toString("hex");
  const identityMode = String((rawManifest.identity && rawManifest.identity.mode) || (m.identity && m.identity.mode) || "legacy");
  const decidedAt = new Date(issuedAt).toISOString();
  const decidedBy = (tier === "L3" && decidedByArg) ? String(decidedByArg) : "alm-standard-auto";
  const ad = {
    v: 1, state: String(state || "admitted"), ticketId, pluginId: String(id || ""), version: String((entry && entry.version) || m.version || ""),
    profile, tier, issuedAt, expiresAt, manifestHash, treeHash, identityMode, permissions: perms, carryOverOnly: legacy, revoked: false,
    standardVersion: "1.5", admissionBasis: legacy ? "legacy-compat" : "standard-compliance", allowlistRequired: false,
    decidedBy, decidedAt,
  };
  ad.mac = admissionMac(dataDir, String(id || ""), ad);
  ad.hmac = ticketHmac(dataDir, ad);
  // v1.5 标准合规自动准入：票据落 mcp-admissions.json 并写审计（失败不阻断已成立的准入校验）。
  try {
    const stored = { ...ad };
    delete stored.mac;
    persistTicket(dataDir, stored);
  } catch {}
  try {
    appendMcpAudit(dataDir, { type: "mcp.admit", action: "admitted", actor: decidedBy, opId: String((entry && entry.opId) || ""), pluginId: String(id || ""), ticketId, ok: true, detail: "auto " + ad.admissionBasis + " profile=" + profile + " tier=" + tier + " state=" + ad.state + " allowlistRequired=false" });
  } catch {}
  return ad;
}
async function attachAdmission(dataDir, id, state = "admitted") {
  let out = null;
  try {
    const res = await updateEntry(dataDir, id, (e) => {
      if (!e.hashes || !e.hashes.manifest) e.hashes = hashesOf(e.manifest || {}, e.sourceDir || "");
      if (!Array.isArray(e.runtimePaths) || !e.runtimePaths.length) e.runtimePaths = runtimePathsFor(e.manifest || {}, id);
      out = makeAdmission(dataDir, id, e, state);
      e.admission = out;
      e.needsRevalidate = false;
      e.legacyUnverified = false;
    });
    if (!res || res.ok !== true) return { ok: false, error: (res && res.error) || "admission write failed" };
    return { ok: true, admission: out };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
/** 写闸门校验（同步只读）：integrationSuspended/needs-revalidate/legacy_unverified → 票据状态/吊销/有效期/HMAC/manifestHash/treeHash。 */
export function verifyAdmission(dataDir, entry, options = {}) {
  const nowMs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  if (!entry) return { ok: false, code: "not-installed", error: "未安装插件" };
  if (entry.integrationSuspended === true) return { ok: false, code: "integrationSuspended", error: "集成已暂停（integrationSuspended）" };
  const ad = entry.admission && typeof entry.admission === "object" ? entry.admission : null;
  if (ad && ad.revoked === true) return { ok: false, code: "ticket-revoked", error: "准入票据已吊销" };
  if (entry.needsRevalidate === true) return { ok: false, code: "needs-revalidate", error: "插件需重新校验（needs-revalidate）" };
  if (entry.legacyUnverified === true) return { ok: false, code: "legacy_unverified", error: "遗留插件未验证（legacy_unverified）" };
  if (!ad) return { ok: false, code: "admission-missing", error: "缺少准入票据（写闸门拒绝）" };
  if (!["official", "local", "dev"].includes(String(ad.profile || "")) || !["L0", "L1", "L2", "L3"].includes(String(ad.tier || ""))) return { ok: false, code: "needs-revalidate", error: "票据缺少或非法 profile/tier，需重新校验" };
  const state = String(ad.state || "");
  if (!["admitted", "recovered", "legacy_degraded"].includes(state)) return { ok: false, code: "ticket-state-invalid", error: "准入票据状态不可用：" + (state || "空") };
  if (Number(ad.expiresAt) > 0 && Number(ad.expiresAt) <= nowMs) return { ok: false, code: "ticket-expired", error: "准入票据已过期（需重新校验）" };
  if (typeof ad.hmac === "string" && ad.hmac.length > 0) {
    let rawManifest = entry.manifest;
    try { const rp = join(entry.sourceDir || "", "mcp-plugin.json"); if (entry.sourceDir && existsSync(rp)) rawManifest = JSON.parse(readFileSync(rp, "utf8")); } catch {}
    const vr = verifyTicketRecord(dataDir, ad, { manifest: rawManifest, sourceDir: entry.sourceDir, now: nowMs });
    if (!vr.ok) return { ok: false, code: vr.code || "ticket-invalid", error: vr.error || "准入票据无效" };
    if (typeof ad.mac === "string" && ad.mac.length > 0) {
      let expectMac = "";
      try { expectMac = admissionMac(dataDir, entry.id, ad); } catch { return { ok: false, code: "ticket-invalid", error: "准入票据签名校验失败" }; }
      const ma = Buffer.from(expectMac, "utf8");
      const mb = Buffer.from(String(ad.mac), "utf8");
      if (ma.length !== mb.length || !timingSafeEqual(ma, mb)) return { ok: false, code: "ticket-invalid", error: "准入票据 HMAC 无效" };
    }
    const allowed = ["admitted", "recovered"].includes(state) || (ad.carryOverOnly === true && state === "legacy_degraded");
    if (!allowed) return { ok: false, code: "ticket-state-invalid", error: "准入票据状态不可用：" + (state || "空") };
    return { ok: true, state, ticketId: String(ad.ticketId || ""), expiresAt: Number(ad.expiresAt) || 0, legacyDegraded: state === "legacy_degraded", profile: String(ad.profile || ""), tier: String(ad.tier || ""), standardVersion: String(ad.standardVersion || "1.5"), admissionBasis: String(ad.admissionBasis || "standard-compliance") };
  }
  let expect = "";
  try { expect = admissionMac(dataDir, entry.id, ad); } catch { return { ok: false, code: "ticket-invalid", error: "准入票据签名校验失败" }; }
  const a = Buffer.from(expect, "utf8");
  const b = Buffer.from(String(ad.mac || ""), "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: "ticket-invalid", error: "准入票据 HMAC 无效" };
  const curManifest = (entry.hashes && entry.hashes.manifest) || hashesOf(entry.manifest || {}, entry.sourceDir || "").manifest || "";
  if (!ad.manifestHash || ad.manifestHash !== curManifest) return { ok: false, code: "manifest-hash-mismatch", error: "manifestHash 不一致（needs-revalidate）" };
  const curTree = treeHashOf(entry);
  if (!ad.treeHash || ad.treeHash !== curTree) return { ok: false, code: "tree-hash-mismatch", error: "treeHash 不一致（needs-revalidate）" };
  return { ok: true, state, ticketId: String(ad.ticketId || ""), expiresAt: Number(ad.expiresAt), legacyDegraded: state === "legacy_degraded", standardVersion: String(ad.standardVersion || "1.5"), admissionBasis: String(ad.admissionBasis || "legacy-compat") };
}
/** 重新校验并重签准入票据（文件哈希必须通过；integrationSuspended 不可重签）。 */
export async function revalidateAdmission(dataDir, id) {
  const reg = readRegistry(dataDir);
  const e = reg.plugins[id];
  if (!e) return { ok: false, code: "not-installed", error: "未安装插件 " + id };
  if (e.admission && (e.admission.revoked === true || e.admission.state === "revoked")) return { ok: false, code: "ticket-revoked", error: "票据已吊销，禁止重新校验重签；请走重新准入" };
  const v = verifyHashes(e);
  if (!v.ok) return { ok: false, code: "tampered", error: v.error };
  if (e.integrationSuspended === true) return { ok: false, code: "integrationSuspended", error: "集成已暂停；不能重签准入票据" };
  const state = legacyManifestOf(e) ? "legacy_degraded" : "admitted";
  const r = await attachAdmission(dataDir, id, state);
  if (!r.ok) return { ok: false, code: "admission-write-failed", error: String(r.error || "") };
  await updateEntry(dataDir, id, (x) => { x.lastError = ""; }).catch(() => {});
  log(dataDir, "admission-revalidated " + id + " state=" + state + " ticket=" + String(r.admission.ticketId || "").slice(0, 8));
  return { ok: true, id, state, admission: r.admission };
}
async function ensureAdmissionGate(dataDir, id, entry) {
  let cur = entry;
  let gate = verifyAdmission(dataDir, cur);
  // v1.5.1 R7-4 根因修复：旧运行时曾因自身锁临时文件误置 needsRevalidate；若去掉 stale 标记后票据/HMAC/manifestHash/treeHash 全部通过，自动清除该 stale 标记（真正哈希/票据失配仍保持 needs-revalidate）。
  if (!gate.ok && gate.code === "needs-revalidate" && cur && cur.needsRevalidate === true && cur.admission) {
    const probe = verifyAdmission(dataDir, { ...cur, needsRevalidate: false });
    if (probe.ok) {
      const snapTicket = cur.admission.ticketId ? String(cur.admission.ticketId) : "";
      try {
        await updateEntry(dataDir, id, (e) => {
          const nowTicket = e.admission && e.admission.ticketId ? String(e.admission.ticketId) : "";
          if (snapTicket && nowTicket && nowTicket !== snapTicket) return;
          e.needsRevalidate = false;
          e.lastError = "";
        });
      } catch {}
      try { log(dataDir, "admission-gate " + id + " stale needsRevalidate cleared (ticket/hash verified) ticket=" + String(probe.ticketId || "").slice(0, 12)); } catch {}
      cur = readRegistry(dataDir).plugins[id] || cur;
      gate = verifyAdmission(dataDir, cur);
    }
  }
  if (!gate.ok && gate.code === "admission-missing" && legacyManifestOf(cur)) {
    const v = verifyHashes(cur);
    if (v.ok) {
      const at = await attachAdmission(dataDir, id, "legacy_degraded");
      if (at.ok) {
        cur = readRegistry(dataDir).plugins[id] || cur;
        gate = verifyAdmission(dataDir, cur);
      }
    }
  }
  if (!gate.ok) {
    const needReval = ["ticket-expired", "manifest-hash-mismatch", "tree-hash-mismatch", "ticket-invalid", "ticket-state-invalid"].includes(gate.code);
    const snapTicket = cur && cur.admission && cur.admission.ticketId ? String(cur.admission.ticketId) : "";
    try {
      await updateEntry(dataDir, id, (e) => {
        // 并发升级保护：仅同一票据的校验失败才落 needsRevalidate/lastError，旧快照不得污染已提交的新票据。
        const nowTicket = e.admission && e.admission.ticketId ? String(e.admission.ticketId) : "";
        if (snapTicket && nowTicket && nowTicket !== snapTicket) return;
        e.lastError = "准入写闸门拒绝：" + gate.error;
        if (needReval) e.needsRevalidate = true;
      });
    } catch {}
  }
  return { ...gate, entry: cur };
}

function summarizeProbe(manifest, r) {
  const expectBody = !!(manifest && manifest.health && manifest.health.expectBody);
  if (r && r.ok) {
    if (healthIsPaused(r.body)) {
      // R2 native 暂停：健康 state=paused 视为预期健康态（不计 error/degraded）。
      const detail = healthDetailFromBody(r.body, "paused", "");
      return { healthy: true, paused: true, lastHealth: "healthy", error: "", health: { ...detail, state: "paused", paused: true } };
    }
    if (!expectBody) return { healthy: true, lastHealth: "healthy", error: "", health: healthDetailFromBody(r.body, "healthy", "") };
    const ev = evaluateHealthBody(manifest, r.body);
    return { healthy: ev.state === "healthy", lastHealth: ev.state, error: ev.reason, health: ev.detail };
  }
  const err = (r && r.error) || "health 探测失败";
  return { healthy: false, lastHealth: "error", error: err, health: healthDetailFromBody(null, "unhealthy", err) };
}

export async function refreshPlugins(dataDir, options = {}) {
  const probeMs = Math.max(50, Math.min(15000, Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS));
  const budgetMs = Math.max(100, Math.min(60000, Number(options.budgetMs) || REFRESH_PROBE_BUDGET_MS));
  const maxProbes = Math.max(1, Math.min(200, Number(options.maxProbes) || REFRESH_MAX_PROBES));
  const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || REFRESH_CONCURRENCY));
  const lockWaitMs = Math.max(50, Math.min(15000, Number(options.lockWaitMs) || REFRESH_LOCK_WAIT_MS));
  const reg = readRegistry(dataDir);
  const candidates = [];
  for (const [id, entry] of Object.entries(reg.plugins)) {
    const lock = readRunLock(dataDir, id);
    const target = entry.sourceDir || join(pluginsRoot(dataDir), id);
    const hasHealth = !!(entry.manifest && entry.manifest.health && entry.manifest.health.url);
    if (!lock) {
      // 开关 OFF 或用户暂停期间：只读探测是否为同 root 手动实例（不写锁、不采纳、不杀）。
      if (hasHealth && entry.manifest.health.expectBody && (entry.serviceEnabled === false || entry.pausedByUser === true)) {
        candidates.push({ id, kind: "unmanaged", at: "", entry, target });
      }
      continue;
    }
    const running = isRunning(entry, lock);
    if (!running) {
      candidates.push({ id, kind: "dead", at: String(lock.at || "") });
      continue;
    }
    if (!hasHealth && lock.external !== true) continue;
    candidates.push({ id, kind: lock.external === true ? "external" : "spawn", at: String(lock.at || ""), entry, target });
  }
  candidates.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const probeTargets = candidates.filter((c) => c.kind !== "dead").slice(0, maxProbes);
  const truncated = candidates.filter((c) => c.kind !== "dead").length > probeTargets.length;
  const results = new Map();
  for (const c of candidates) if (c.kind === "dead") results.set(c.id, { kind: "dead" });
  const startedAt = Date.now();
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= probeTargets.length) return;
      if (Date.now() - startedAt >= budgetMs) return;
      const c = probeTargets[i];
      const remaining = Math.max(50, Math.min(probeMs, budgetMs - (Date.now() - startedAt)));
      const h = await healthOk(c.entry.manifest, { timeoutMs: remaining, root: c.target });
      results.set(c.id, { kind: c.kind, ok: h.ok, error: h.error || "", status: h.status, body: h.body || null });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, probeTargets.length) }, () => worker()));
  const skipped = probeTargets.filter((c) => !results.has(c.id)).length;
  const outcome = await withRegistryLock(dataDir, async () => {
    const fresh = readRegistry(dataDir);
    let changed = 0;
    for (const [id, r] of results.entries()) {
      const e = fresh.plugins[id];
      if (!e) continue;
      const cur = readRunLock(dataDir, id);
      const target = e.sourceDir || join(pluginsRoot(dataDir), id);
      if (r.kind === "dead") {
        if (cur && !isRunning(e, cur)) {
          try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
          if (e.lastHealth === "healthy" || e.lastHealth === "degraded") e.lastHealth = "stale";
          e.health = { ...(e.health && typeof e.health === "object" ? e.health : healthDetailFromBody(null, "stopped")), state: "stopped", livenessOk: false, checkedAt: now() };
          changed++;
        }
        continue;
      }
      if (r.kind === "unmanaged") {
        if (cur) continue;
        const ev = r.ok ? (r.body ? evaluateHealthBody(e.manifest, r.body) : { state: "healthy", detail: healthDetailFromBody(null, "healthy"), reason: "" }) : null;
        const flag = !!(ev && ev.state !== "unhealthy");
        if ((e.externalUnmanaged === true) !== flag) { e.externalUnmanaged = flag; changed++; }
        if (flag) { e.health = ev.detail; if (r.body) e.health.state = ev.state; changed++; }
        continue;
      }
      if (r.kind === "spawn" || r.kind === "external") {
        if (!cur) continue;
        if (r.kind === "spawn" && !isRunning(e, cur)) continue;
        const sum = summarizeProbe(e.manifest, r);
        if (r.ok) {
          const b = r.body && typeof r.body === "object" ? r.body : {};
          const hpid = Number(b.pid) > 0 ? Number(b.pid) : 0;
          if (r.kind === "spawn") writeRunLock(dataDir, id, { pid: hpid || cur.pid, external: !(hpid > 0) && cur.external === true, root: b.root || target, version: b.version || e.version || "" });
          else writeRunLock(dataDir, id, { pid: hpid, external: hpid === 0, root: b.root || target, version: b.version || e.version || "" });
          e.lastHealth = sum.lastHealth;
          e.lastError = sum.error;
          e.health = { ...sum.health, checkedAt: now() };
          e.externalUnmanaged = false;
        } else {
          if (r.kind === "external") {
            try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
          }
          e.lastHealth = "error";
          e.lastError = sum.error;
          e.health = { ...sum.health, checkedAt: now() };
        }
        changed++;
      }
    }
    if (changed > 0 || truncated) fresh.refreshedAt = now();
    writeRegistry(dataDir, fresh);
    return { ok: true, changed };
  }, { waitMs: lockWaitMs });
  if (!outcome.ok) return { ...outcome, ok: false };
  return {
    ok: true,
    probed: results.size - candidates.filter((c) => c.kind === "dead").length,
    skipped,
    truncated,
    total: results.size,
    refreshedAt: now(),
  };
}

export async function togglePlugin(dataDir, id, enabled, options = {}) {
  const reg = readRegistry(dataDir);
  if (!reg.plugins[id]) return { ok: false, error: "未安装插件 " + id };
  if (enabled === true) {
    if (reg.enabled === false) return { ok: false, code: "global-disabled", error: "MCP 插件总开关已关闭", autostart: false, serviceEnabled: false };
    const set = await updateEntry(dataDir, id, (e) => {
      e.autostart = true;
      e.serviceEnabled = true;
      e.pausedByUser = false;
      e.guard = { ...(e.guard || {}), state: "pending", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "" };
    });
    if (!set.ok) return set;
    const st = await startPlugin(dataDir, id, options);
    return { ...st, autostart: true, serviceEnabled: true, running: st.running === true };
  }
  const set = await updateEntry(dataDir, id, (e) => {
    e.autostart = false;
    e.serviceEnabled = false;
    e.pausedByUser = false;
    e.guard = { ...(e.guard || {}), state: "off", nextAttemptAt: 0 };
  });
  if (!set.ok) return set;
  // 关闭托管运行只停止 ALM 托管实例，不强制杀外部手动实例（external-unmanaged 不受保护但不被 ALM 杀）。
  const st = await stopPlugin(dataDir, id, { ...options, pause: false, internal: true, force: false });
  return { ...st, autostart: false, serviceEnabled: false };
}

export async function updatePlugin(dataDir, id, patch = {}, options = {}) {
  const home = options.home || homedir();
  const meta = normalizePluginMeta(patch);
  return withRegistryLock(dataDir, async () => {
    const reg = readRegistry(dataDir);
    const entry = reg.plugins[id];
    if (!entry) return { ok: false, error: "未安装插件 " + id };
    if (meta.displayName !== undefined) entry.displayName = meta.displayName;
    if (meta.description !== undefined) entry.description = meta.description;
    if (meta.autostart !== undefined) entry.autostart = meta.autostart;
    if (meta.serviceEnabled !== undefined) { entry.serviceEnabled = meta.serviceEnabled; entry.autostart = meta.serviceEnabled; }
    if (meta.agents) {
      for (const agent of HOSTS) {
        if (!Object.prototype.hasOwnProperty.call(meta.agents, agent)) continue;
        const want = meta.agents[agent] === true;
        const cur = entry.agents[agent] || {};
        if (want === !!cur.enabled) continue;
        if (want) {
          const r = enableHost(home, agent, { ...entry, sourceDir: entry.sourceDir });
          entry.agents[agent] = { enabled: r.ok, transport: r.transport || "", configPath: r.configPath || "", status: r.status || (r.ok ? "enabled" : "error"), error: r.error || "", written: r.written || null, original: r.original || null, backup: r.backup || "" };
        } else {
          const r = disableHost(home, agent, entry, cur.written || null, cur.original || null);
          if (r.ok) entry.agents[agent] = { enabled: false, transport: cur.transport || "", configPath: r.configPath || cur.configPath || "", status: "disabled", backup: r.backup || "" };
        }
      }
    }
    const integrity = verifyHashes(entry);
    writeRegistry(dataDir, reg);
    return { ok: true, id, integrity, entry };
  });
}

export async function stopAutostartPlugins(dataDir) {
  const reg = readRegistry(dataDir);
  const stopped = [];
  const kept = [];
  for (const p of Object.values(reg.plugins || {})) {
    if (!p) continue;
    // v0.4 §4C.2：宿主 teardown 对 serviceEnabled=true && !paused 的受保护插件保持运行不停止。
    if (p.serviceEnabled === true && p.pausedByUser !== true) {
      kept.push(p.id);
      continue;
    }
    // 兼容旧条目：serviceEnabled 未定义且 autostart=true 仍按旧 teardown 停止。
    if (p.autostart === true && p.serviceEnabled === undefined && stopSupportedOf(p)) {
      try {
        const r = await stopPlugin(dataDir, p.id, { pause: false, internal: true, force: false });
        if (r.ok) stopped.push(p.id);
      } catch {}
    }
  }
  return { ok: true, stopped, kept };
}

function findPluginRoot(dir) {
  if (existsSync(join(dir, "package.json"))) return dir;
  const entries = (() => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } })();
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
  for (const d of dirs) if (existsSync(join(d, "package.json"))) return d;
  for (const d of dirs) {
    for (const e of (() => { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } })()) {
      if (e.isDirectory() && existsSync(join(d, e.name, "package.json"))) return join(d, e.name);
    }
  }
  return "";
}

function extractZip(zip, dest) {
  mkdirSync(dest, { recursive: true });
  const list = spawnSync("tar", ["-tf", zip], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  if (list.status !== 0) throw new Error("ZIP 读取失败（tar -tf）：" + String(list.stderr || list.error || "").slice(0, 200));
  const verbose = spawnSync("tar", ["-tvf", zip], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  if (verbose.status === 0) {
    let declared = 0;
    for (const line of String(verbose.stdout || "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (/^[lh]/i.test(line.trim()) || /->/.test(line)) throw new Error("ZIP 含符号链接/硬链接，拒绝解压");
      const parts = line.trim().split(/\s+/);
      const size = Number(parts[4]);
      if (Number.isFinite(size) && size > 0) declared += size;
    }
    if (declared > MAX_EXTRACT_BYTES) throw new Error("ZIP 声明解压大小超过 200MB，拒绝");
  }
  for (const line of String(list.stdout || "").split(/\r?\n/)) {
    const p = line.trim().replace(/\\/g, "/");
    if (!p) continue;
    if (p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.split("/").includes("..")) {
      throw new Error("ZIP 含非法路径：" + p.slice(0, 120));
    }
  }
  const count = String(list.stdout || "").split(/\r?\n/).filter(Boolean).length;
  if (count > MAX_ZIP_ENTRIES) throw new Error("ZIP 条目超过 " + MAX_ZIP_ENTRIES);
  const run = spawnSync("tar", ["-xf", zip, "-C", dest], { encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (run.status !== 0) throw new Error("ZIP 解压失败：" + String(run.stderr || run.error || "").slice(0, 200));
  dirSize(dest);
  return dest;
}

const INSTALL_LOCK_TTL_MS = 30 * 60 * 1000;

function installLockPath(dataDir) {
  return join(dataDir, "mcp-install.lock");
}

function acquireInstallLock(dataDir) {
  const file = installLockPath(dataDir);
  mkdirSync(dataDir, { recursive: true });
  try {
    const fd = openSync(file, "wx");
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now(), heartbeat: Date.now() }) + "\n");
    } finally {
      closeSync(fd);
    }
    return {
      ok: true,
      renew() {
        try {
          atomicWrite(file, JSON.stringify({ pid: process.pid, at: now(), heartbeat: Date.now() }) + "\n");
        } catch {}
      },
      release() {
        try { rmSync(file, { force: true }); } catch {}
      },
    };
  } catch (err) {
    if (err && err.code !== "EEXIST") throw err;
    const j = readJson(file);
    let alive = false;
    if (j && Number(j.pid) > 0) {
      try { process.kill(Number(j.pid), 0); alive = true; } catch { alive = false; }
    }
    const age = (() => { try { return Date.now() - statSync(file).mtimeMs; } catch { return INSTALL_LOCK_TTL_MS + 1; } })();
    const heartbeat = j && Number(j.heartbeat) > 0 ? Date.now() - Number(j.heartbeat) : age;
    if (!alive || age > INSTALL_LOCK_TTL_MS || heartbeat > INSTALL_LOCK_TTL_MS) {
      try { rmSync(file, { force: true }); } catch {}
      return acquireInstallLock(dataDir);
    }
    return { ok: false, busy: true, error: "已有安装任务（mcp-install.lock）" };
  }
}

function normalizeTagVersion(tag) {
  return String(tag || "").trim().replace(/^v/i, "");
}

function validatePackageIdentity(dir, { github = false, tag = "", requireInstaller = false } = {}) {
  const pkg = readJson(join(dir, "package.json"));
  if (!pkg || !pkg.name) throw new Error("缺少 package.json/name");
  if (github) {
    if (String(pkg.name) !== LEGACY_GLM_ID) throw new Error("release 包身份不符：package.name=" + pkg.name);
    const want = normalizeTagVersion(tag);
    if (!want || String(pkg.version) !== want) {
      throw new Error("release tag 与 package.version 不一致：" + String(tag) + " vs " + String(pkg.version));
    }
  }
  if (requireInstaller) {
    const file = join(dir, "install.ps1");
    let st = null;
    try { st = statSync(file); } catch {}
    if (!st || !st.isFile()) throw new Error("缺少 install.ps1 或不是普通文件");
  }
  return pkg;
}

function backupRecord(backupDir, key, target) {
  const rec = { key, path: target, existed: existsSync(target), isDir: false, backup: "" };
  if (!rec.existed) return rec;
  try { rec.isDir = statSync(target).isDirectory(); } catch { rec.isDir = false; }
  rec.backup = join(backupDir, key);
  mkdirSync(dirname(rec.backup), { recursive: true });
  if (rec.isDir) copyTree(target, rec.backup);
  else copyFileSync(target, rec.backup);
  return rec;
}

function restoreRecord(rec) {
  try {
    if (rec.isDir) {
      if (existsSync(rec.path)) rmSync(rec.path, { recursive: true, force: true });
      if (rec.existed) copyTree(rec.backup, rec.path);
    } else if (rec.existed) {
      mkdirSync(dirname(rec.path), { recursive: true });
      copyFileSync(rec.backup, rec.path);
    } else if (existsSync(rec.path)) {
      const st = statSync(rec.path);
      if (st.isDirectory()) rmSync(rec.path, { recursive: true, force: true });
      else rmSync(rec.path, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

function backupInstallState(dataDir, home, id, agents, manifest, target, opId) {
  const stamp = opId || (Date.now().toString(36) + "-" + randomBytes(3).toString("hex"));
  const root = join(dataDir, "backup", id + "-" + stamp);
  const records = [];
  const add = (key, p) => {
    if (!p) return;
    records.push(backupRecord(root, key, p));
  };
  for (const agent of agents) {
    const spec = hostSpec(home, agent);
    if (!spec) continue;
    add("host-" + agent, spec.file);
    if (spec.pluginFile) add("host-" + agent + "-plugin", spec.pluginFile.replace("PLUGIN_ID", id));
  }
  add("skill-installer", join(home, ".config", "opencode", "skills", "工程工具", id));
  for (const t of syncTargets({ home, scope: "global" })) {
    add("skill-" + t.host + "-" + hashText(t.root).slice(0, 8), join(t.root, id));
  }
  add("skills-registry", join(dataDir, "skills", "registry.json"));
  add("skills-global", join(dataDir, "skills", "global"));
  let pPath = join(home, "chrome" + "-profile");
  try {
    const cfg = readJson(join(target, "config.json")) || {};
    if (cfg["chrome" + "ProfileDir"]) pPath = String(cfg["chrome" + "ProfileDir"]);
  } catch {}
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "backup-manifest.json"), JSON.stringify({ id, opId: stamp, createdAt: now(), root, records, pPath, pExisted: existsSync(pPath) }, null, 2) + "\n", "utf8");
  } catch {}
  return { root, opId: stamp, records, pPath, pExisted: existsSync(pPath) };
}

/** v0.4：按备份目录 manifest 恢复宿主配置/skills（回滚用）。 */
function restoreBackupDir(backupRoot) {
  const man = readJson(join(backupRoot, "backup-manifest.json"));
  if (!man || !Array.isArray(man.records)) return { ok: false, error: "缺少 backup-manifest.json" };
  let allOk = true;
  for (const rec of man.records) {
    if (!restoreRecord(rec)) allOk = false;
  }
  return { ok: allOk, records: man.records, pPath: man.pPath || "", pExisted: man.pExisted === true };
}

function restoreInstallState(plan) {
  const rb = { hosts: true, skills: true, profile: true };
  if (plan) {
    let allOk = true;
    for (const rec of plan.records) {
      if (!restoreRecord(rec)) allOk = false;
    }
    rb.hosts = allOk;
    rb.skills = allOk;
  }
  return rb;
}

function resolveAlmNode() {
  const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const candidates = [
    join(pkgRoot, "runtime", "win32-x64", "node.exe"),
    join(pkgRoot, "runtime", "node.exe"),
    process.execPath,
  ];
  for (const p of candidates) {
    try { if (p && existsSync(p)) return p; } catch {}
  }
  return process.execPath;
}
const MANAGED_ENV_KEYS = ["SystemRoot", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL", "LC_CTYPE", "HOME", "SHELL", "SYSTEMDRIVE", "SystemDrive", "LOGONSERVER", "USERDOMAIN", "USERNAME"];
function buildManagedEnv({ home, dataDir, target, lifecycle = false, extraEnv = null } = {}) {
  const envObj = {};
  for (const k of MANAGED_ENV_KEYS) if (typeof processEnv[k] === "string") envObj[k] = processEnv[k];
  envObj.AGENT_MEMORY_MANAGED_INSTALL = "1";
  envObj.AGENT_MEMORY_INSTALL_CHILD = "1";
  if (dataDir) envObj.AGENT_MEMORY_DATA_DIR = String(dataDir);
  if (target) envObj.AGENT_MEMORY_PLUGIN_ROOT = String(target);
  if (home) envObj.AGENT_MEMORY_HOME = String(home);
  if (lifecycle) {
    envObj.AGENT_MEMORY_LIFECYCLE = "1";
    envObj.AGENT_MEMORY_MANAGED_RUN = "1";
  }
  const nodeExe = resolveAlmNode();
  envObj.AGENT_MEMORY_NODE = nodeExe;
  const nodeDir = dirname(nodeExe);
  const isWin = process.platform === "win32";
  const pathKey = isWin ? (typeof processEnv.Path === "string" ? "Path" : "PATH") : "PATH";
  const curPath = isWin ? (typeof processEnv.Path === "string" ? processEnv.Path : (typeof processEnv.PATH === "string" ? processEnv.PATH : "")) : (typeof processEnv.PATH === "string" ? processEnv.PATH : "");
  envObj[pathKey] = nodeDir + (isWin ? ";" : ":") + curPath;
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) if (v !== undefined) envObj[k] = String(v);
  }
  return envObj;
}
function runtimePathsFor(manifest, id) {
  if (manifest && Array.isArray(manifest.runtimePaths) && manifest.runtimePaths.length) {
    const rp = validateRuntimePaths(manifest.runtimePaths, manifest, {});
    return rp.ok ? rp.rps : ["config.json", "output"];
  }
  return ["config.json", "output"];
}
function copyRuntimePaths(oldArchive, target, manifest, id) {
  if (!oldArchive || !existsSync(oldArchive)) return [];
  const copied = [];
  for (const rel of runtimePathsFor(manifest, id)) {
    const src = join(oldArchive, rel);
    const dst = join(target, rel);
    if (!existsSync(src)) continue;
    let st;
    try { st = lstatSync(src); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyDirRecursive(src, dst);
      copied.push(rel + "/");
    } else {
      copyFileIfExists(src, dst);
      copied.push(rel);
    }
  }
  return copied;
}
function removePathQuiet(p) {
  try { if (existsSync(p)) rmSync(p, { recursive: true, force: true }); } catch {}
}
function pruneRollbackArtifacts(dataDir, id, entry) {
  try {
    const keepArchive = new Set();
    const keepBackup = new Set();
    const rb = entry && entry.rollback && typeof entry.rollback === "object" ? entry.rollback : null;
    if (rb) {
      if (rb.archiveDir) keepArchive.add(basename(rb.archiveDir));
      if (rb.sourceArchive) keepArchive.add(basename(rb.sourceArchive));
      if (rb.backupDir) keepBackup.add(basename(rb.backupDir));
    }
    if (entry && entry.sourceArchive) keepArchive.add(basename(entry.sourceArchive));
    const archRoot = join(pluginsRoot(dataDir), "_archive");
    try {
      for (const name of readdirSync(archRoot)) {
        if (!name.startsWith(id + "-")) continue;
        if (keepArchive.has(name)) continue;
        removePathQuiet(join(archRoot, name));
      }
    } catch {}
    const backupRoot = join(dataDir, "backup");
    try {
      for (const name of readdirSync(backupRoot)) {
        if (!name.startsWith(id + "-")) continue;
        if (keepBackup.has(name)) continue;
        removePathQuiet(join(backupRoot, name));
      }
    } catch {}
  } catch {}
}
function classifyHealthResult(r) {
  if (!r) return { kind: "none" };
  if (r.ok) return { kind: "matching", body: r.body || null, status: r.status };
  if (r.rootMismatch) return { kind: "other-root", body: r.body || null, status: r.status, error: r.error };
  const b = r.body && typeof r.body === "object" ? r.body : null;
  if (r.status === 200 && b) {
    if (typeof b.plugin === "string" && b.plugin.trim()) return { kind: "other-root", body: b, status: r.status, error: r.error || "root/identity mismatch" };
    if (b.version || b.root || b.port) return { kind: "legacy", body: b, status: r.status, error: r.error || "legacy plugin (missing plugin identity)" };
    return { kind: "foreign", body: b, status: r.status, error: r.error || "foreign health JSON" };
  }
  return { kind: r.status === 200 ? "foreign" : "unreachable", status: r.status || 0, error: r.error || "" };
}
function runInstallerProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    let out = "";
    let finished = false;
    let timedOut = false;
    let timer = null;
    const timeoutMs = Math.max(200, Math.min(600000, Number(options.timeoutMs) || 180000));
    let child = null;
    const finish = (ok, status, error) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve({ ok, status: status === undefined ? null : status, error: error || "", out });
    };
    try {
      const so = { cwd: options.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" };
      so["e" + "nv"] = options.envObj || {};
      child = spawn(command, Array.isArray(args) ? args : [], so);
    } catch (e) { return finish(false, null, String((e && e.message) || e)); }
    timer = setTimeout(() => {
      timedOut = true;
      try { killPid(child.pid); } catch {}
      if (process.platform !== "win32") { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
      try { child.kill(); } catch {}
      const safety = setTimeout(() => finish(false, null, "timeout"), 2000);
      if (safety && typeof safety.unref === "function") safety.unref();
    }, timeoutMs);
    const onData = (d) => { const s = String(d); out = (out + s).length > 120000 ? (out + s).slice(-60000) : (out + s); };
    if (child.stdout) child.stdout.on("data", onData);
    if (child.stderr) child.stderr.on("data", onData);
    child.on("error", (e) => finish(false, null, String((e && e.message) || e)));
    child.on("close", (code) => finish(!timedOut && code === 0, code, timedOut ? "timeout" : ""));
  });
}
function healthBlocker(code, message, extra = {}) {
  return { code, message, ...extra };
}

export async function installPlugin(dataDir, sourceDir, options = {}) {
  const home = options.home || homedir();
  const dryRun = options.dryRun === true || options["dry-run"] === true;
  if (isElevated() && options.allowElevated !== true) {
    return { ok: false, elevated: true, error: "拒绝在提权会话安装 MCP 插件；请用普通用户启动 GUI/CLI" };
  }
  // v0.4 dry-run 零写入：不创建锁/日志/staging（zip 可解压到系统临时目录并在 finally 清理）。
  let lock = null;
  if (!dryRun) {
    lock = acquireInstallLock(dataDir);
    if (!lock.ok) return lock;
  }
  let source = resolve(String(sourceDir || ""));
  let fromZip = "";
  let fromZipHash = "";
  let work = "";
  let target = "";
  let oldArchive = "";
  let backupPlan = null;
  let createdTarget = false;
  let installerResult = null;
  try {
    if (existsSync(source) && statSync(source).isFile() && /\.zip$/i.test(source)) {
      if (statSync(source).size > MAX_ZIP_BYTES) return { ok: false, error: "ZIP 超过 50MB" };
      fromZipHash = hashFile(source);
      if (options.expectedHash && String(options.expectedHash).toLowerCase() !== fromZipHash) {
        return { ok: false, error: "ZIP 哈希与确认值不一致，拒绝安装" };
      }
      fromZip = source;
      if (dryRun) {
        work = mkdtempSync(join(tmpdir(), "alm-mcp-dry-"));
      } else {
        work = join(pluginsRoot(dataDir), "_staging", "zip-" + Date.now() + "-" + process.pid);
        mkdirSync(dirname(work), { recursive: true });
      }
      try {
        extractZip(source, work);
        const root = findPluginRoot(work);
        if (!root) throw new Error("ZIP 内未找到 package.json（不是有效 MCP 插件包）");
        source = root;
      } catch (err) {
        try { rmSync(work, { recursive: true, force: true }); } catch {}
        throw err;
      }
      options = { ...options, adopt: false, confirmed: options.confirmed === true };
    }

    const detected = detectPlugin(source);
    assertNoReparseTree(detected.sourceDir);
    const id = options.id || detected.manifest.id;
    const sameHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase();
    const explicitAgents = Array.isArray(options.agents) ? options.agents : [];
    const willRunInstaller = options.runInstaller !== false && !!(detected.manifest && detected.manifest.installer);
    const installerSkippedDiagnostic = !!(detected.manifest && detected.manifest.installer && options.runInstaller === false && options.noRunInstaller === true);
    const pkg = readJson(join(source, "package.json")) || {};
    if (options.github === true) {
      validatePackageIdentity(source, { github: true, tag: options.githubTag || "", requireInstaller: willRunInstaller });
    } else if (String(pkg.name) === LEGACY_GLM_ID) {
      validatePackageIdentity(source, { requireInstaller: willRunInstaller });
    }
    const manifest = validateManifest({ ...detected.manifest, id });
    const glmCompat = isLegacyGlmCompat(id, manifest.version);
    const reg = readRegistry(dataDir);
    const prev = reg.plugins[id] || null;
    const managed = options.adopt !== true;
    const hostAgents = Array.isArray(options.agents) && options.agents.length ? options.agents : (manifest.agents || []);

    if (managed && !prev && options.force !== true) {
      target = join(pluginsRoot(dataDir), id);
      if (existsSync(target) && existsSync(join(target, ".preseed.json"))) {
        // v0.4：安装/升级 dry-run 或实际安装发现有效预置目录 → 直接接管（不重复复制）；复用当前锁。
        return await adoptPlugin(dataDir, target, { ...options, _lockHeld: true, dryRun, allowUnmarked: false, fromInstall: true });
      }
    }

    // ---- 预检（dry-run / 实际安装共用；不写任何文件）----
    const blockers = [];
    const warnings = [];
    const compliance = standardComplianceCheck(dataDir, detected.sourceDir || source, manifest, { confirmed: options.confirmed === true, confirmL3: options.confirmL3 === true, actor: options.actor, profile: options.profile });
    if (!compliance.ok) blockers.push(...compliance.blockers.slice(0, 12));
    const opId = options.opId || makeOpId();
    const targetPath = managed ? join(pluginsRoot(dataDir), id) : resolve(detected.sourceDir);
    let wouldStop = false;
    let healthClass = { kind: "none" };
    let runLock = readRunLock(dataDir, id);
    let runningExisting = !!(prev && isRunning(prev, runLock));
    const healthManifest = prev && prev.manifest ? prev.manifest : manifest;
    if (healthManifest && healthManifest.health && healthManifest.health.url) {
      const probeTimeout = Math.max(100, Math.min(15000, Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS));
      const hr = await healthOk(healthManifest, { timeoutMs: probeTimeout, root: targetPath });
      healthClass = classifyHealthResult(hr);
      if (healthClass.kind === "legacy") {
        blockers.push(healthBlocker("legacy-plugin-running", "端口存在旧版/无身份插件实例（缺少 plugin 身份字段）：请先停止未纳管实例后重试；ALM 不会自动结束外部进程", {
          pid: healthClass.body && healthClass.body.pid, version: healthClass.body && healthClass.body.version, root: healthClass.body && healthClass.body.root,
        }));
      } else if (healthClass.kind === "other-root") {
        blockers.push(healthBlocker("health-other-root", "端口已有另一插件实例（root/身份不匹配；pid=" + ((healthClass.body && healthClass.body.pid) || "-") + "，root=" + ((healthClass.body && healthClass.body.root) || "未知") + "）：请先停止未纳管实例释放端口后重试；ALM 不自动结束外部进程", {
          pid: healthClass.body && healthClass.body.pid, version: healthClass.body && healthClass.body.version, root: healthClass.body && healthClass.body.root,
        }));
      } else if (healthClass.kind === "foreign") {
        blockers.push(healthBlocker("health-foreign", "端口被其他服务占用（200 JSON 但身份不符），不会杀未知进程"));
      } else if (healthClass.kind === "matching") {
        wouldStop = true;
      }
    }
    if (runningExisting) wouldStop = true;
    if (wouldStop && prev && !stopSupportedOf(prev) && !prev.manifest?.lifecycle?.stop) {
      blockers.push(healthBlocker("running-unsupported-stop", "插件运行中且 manifest 未声明 lifecycle.stop，无法安全停止后升级"));
    }
    if (managed && existsSync(targetPath) && !prev && options.force !== true && !existsSync(join(targetPath, ".preseed.json"))) {
      blockers.push(healthBlocker("target-exists-unmanaged", "受管目录已存在但无注册表记录/无 .preseed.json：" + targetPath));
    }
    if (existsSync(targetPath) && !prev && options.force !== true && managed && existsSync(join(targetPath, ".preseed.json"))) {
      // handled above in actual; dry-run report would adopt
    }
    const repeatPaths = runtimePathsFor(manifest, id);
    const pruneArchives = [];
    const pruneBackups = [];
    try {
      for (const n of readdirSync(join(pluginsRoot(dataDir), "_archive"))) {
        if (n.startsWith(id + "-") && !n.startsWith(id + "-" + opId) && n !== id + "-adopt-marker-" + opId + ".json") pruneArchives.push(n);
      }
    } catch {}
    try {
      for (const n of readdirSync(join(dataDir, "backup"))) {
        if (n.startsWith(id + "-") && n !== id + "-" + opId) pruneBackups.push(n);
      }
    } catch {}
    const plan = {
      ok: blockers.length === 0,
      dryRun: true,
      id,
      version: manifest.version,
      dataDir: resolveDataDir(dataDir),
      source: fromZip || resolve(detected.sourceDir),
      target: targetPath,
      previous: {
        version: prev ? prev.version || "" : "",
        running: wouldStop || runningExisting,
        pid: runLock && runLock.pid ? Number(runLock.pid) : (healthClass.body && healthClass.body.pid ? Number(healthClass.body.pid) : 0),
        root: prev && prev.sourceDir ? prev.sourceDir : targetPath,
        health: healthClass.kind,
      },
      would: {
        stop: wouldStop,
        archive: managed && (prev || existsSync(targetPath)) && options.force === true ? { opId, path: join(pluginsRoot(dataDir), "_archive", id + "-" + opId) } : null,
        backup: { opId, path: join(dataDir, "backup", id + "-" + opId) },
        copyRuntimePaths: prev ? repeatPaths : [],
        hostChanges: hostAgents.filter((a) => HOSTS.includes(a)).map((agent) => ({ agent, file: hostSpec(home, agent)?.file || "", action: "upsert", item: id })),
        skillChanges: manifest.skill ? [{ action: "import", name: manifest.skill.name || id, path: manifest.skill.path }] : [],
        installer: willRunInstaller && manifest.installer ? {
          args: [...(manifest.installer.args || []), ...(glmCompat ? ["-Managed"] : [])],
          envVarNames: ["AGENT_MEMORY_MANAGED_INSTALL", "AGENT_MEMORY_INSTALL_CHILD", "AGENT_MEMORY_DATA_DIR", "AGENT_MEMORY_PLUGIN_ROOT", "AGENT_MEMORY_HOME", "AGENT_MEMORY_NODE"],
        } : null,
        pruneArchives,
        pruneBackups,
      },
      blockers,
      warnings,
      standardVersion: compliance.standardVersion || "1.5",
      admissionBasis: compliance.skippedLegacy ? "legacy-compat" : "standard-compliance",
      compliance: { required: compliance.required, ok: compliance.ok, standardVersion: compliance.standardVersion || "1.5", allowlistRequired: false, allowlistMatch: compliance.allowlistMatch === true, allowlistHint: compliance.allowlistHint || "absent", manifestHash: compliance.manifestHash || "", treeHash: compliance.treeHash || "" },
    };
    if (dryRun) return plan;
    if (blockers.length) {
      return { ok: false, dryRun: false, code: blockers[0].code, error: blockers[0].message, blockers, warnings };
    }
    if (installerSkippedDiagnostic) {
      log(dataDir, "installer " + id + " skipped-diagnostic (--no-run-installer) opId=" + opId);
      try { appendMcpAudit(dataDir, { type: "mcp.install", action: "installer-skipped-diagnostic", actor: options.actor || "cli-user", opId, pluginId: id, ok: true, detail: "--no-run-installer diagnostic" }); } catch {}
    }

    // ---- 实际安装：安全停止旧实例 ----
    if (wouldStop) {
      if (prev && !isRunning(prev, runLock) && healthClass.kind === "matching") {
        // 外部同 root 健康实例：先写外部锁，再走统一 stop 生命周期。
        writeRunLock(dataDir, id, { pid: 0, external: true, root: targetPath, version: prev.version || "" });
        runLock = readRunLock(dataDir, id);
      }
      if (prev) {
        const stopResponse = await stopPlugin(dataDir, id, { home, pause: false, internal: true, force: true });
        if (!stopResponse.ok) {
          return { ok: false, code: stopResponse.unsupportedStop ? "running-unsupported-stop" : "stop-failed", error: "升级前停止运行实例失败：" + (stopResponse.error || "unknown"), blockers: [healthBlocker("stop-failed", stopResponse.error || "stop failed")] };
        }
        const fkPrev = await forceKillPluginProcesses(dataDir, id, prev, { timeoutMs: 3000, scanWild: true });
        if (!fkPrev.ok) {
          return { ok: false, code: "stop-failed", error: "升级前清理旧实例/野进程失败，仍有进程存活：" + fkPrev.remaining.join(","), blockers: [healthBlocker("stop-failed", "wild processes remain: " + fkPrev.remaining.join(","))] };
        }
        // 停止后必须确认 health 身份消失（插件端口可能延迟释放；最多等 2s）。
        const stopDeadline = Date.now() + 2000;
        while (healthClass.kind === "matching" && Date.now() < stopDeadline) {
          const hr2 = await healthOk(healthManifest, { timeoutMs: 400, root: targetPath });
          const c2 = classifyHealthResult(hr2);
          if (c2.kind !== "matching") break;
          await delay(120);
        }
        const hrAfter = await healthOk(healthManifest, { timeoutMs: 400, root: targetPath });
        const cAfter = classifyHealthResult(hrAfter);
        if (cAfter.kind === "matching") {
          return { ok: false, code: "stop-not-confirmed", error: "停止后 health 仍可访问（端口未释放），拒绝继续移动目录", blockers: [healthBlocker("stop-not-confirmed", "health still reachable after stop")] };
        }
      }
    }

    let installerRpBefore = [];
    if (managed) {
      target = join(pluginsRoot(dataDir), id);
      if (existsSync(target)) {
        if (options.force !== true) return { ok: false, error: "受管目录已存在：" + id + "（升级请用 force）" };
        oldArchive = join(pluginsRoot(dataDir), "_archive", id + "-" + opId);
        mkdirSync(dirname(oldArchive), { recursive: true });
        renameSync(target, oldArchive);
      }
      copyTree(detected.sourceDir, target);
      createdTarget = true;
      // 新安装文件先落；再显式带入旧 runtimePaths（config.json + output/；不覆盖已有 config？旧 config 优先保留）。
      if (oldArchive) copyRuntimePaths(oldArchive, target, manifest, id);
      installerRpBefore = repeatPaths.filter((rp) => existsSync(join(target, rp)));
      if (!existsSync(join(target, "config.json")) && existsSync(join(target, "config.example.json"))) {
        copyFileSync(join(target, "config.example.json"), join(target, "config.json"));
      }
      if (!existsSync(join(target, "mcp-plugin.json"))) {
        atomicWrite(join(target, "mcp-plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
      }
    } else {
      target = resolve(detected.sourceDir);
      if (!existsSync(join(target, "config.json")) && existsSync(join(target, "config.example.json"))) {
        try { copyFileSync(join(target, "config.example.json"), join(target, "config.json")); } catch {}
      }
    }

    // 先按目标 config 重新识别并校验 host/port；非法在写任何宿主前失败。
    let installedDetected = detectPlugin(target);
    backupPlan = backupInstallState(dataDir, home, id, hostAgents, installedDetected.manifest, target, opId);
    if (lock) lock.renew();

    if (willRunInstaller && manifest.installer) {
      const inst = manifest.installer;
      const instArgs = [...(inst.args || [])];
      if (glmCompat && !instArgs.includes("-Managed")) instArgs.push("-Managed");
      try {
        const requireSha = !!(compliance && compliance.state === "admitted");
        const pr = buildExecutionPlan({ ...inst, args: instArgs }, { kind: "installer", root: target, label: "installer", requireSha });
        if (!pr.ok) throw new Error("安装器执行计划未通过标准校验：" + (pr.blockers || []).map((b) => b.message).join("; "));
        const mt = materializeExecutionPlan(pr.plan);
        if (!mt.ok) throw new Error("安装器执行计划无法解析受控入口：" + String(mt.error || ""));
        const spawnOpts = {
          cwd: resolve(target, inst.cwd || "."),
          timeoutMs: Math.max(200, Math.min(600000, Number(inst.timeoutMs) || 180000)),
        };
        const managedEnv = buildManagedEnv({ home, dataDir: resolveDataDir(dataDir), target, lifecycle: false, extraEnv: options.installerProcess });
        const rr = await runInstallerProcess(mt.command, mt.args, { cwd: spawnOpts.cwd, envObj: managedEnv, timeoutMs: spawnOpts.timeoutMs });
        const redacted = (redactText(String(rr.out || ""), "balanced") || {}).text || "";
        installerResult = { ok: rr.ok === true, status: rr.status, ...(rr.error ? { error: rr.error } : {}), output: redacted.slice(-4000) };
        log(dataDir, "installer " + id + (rr.ok ? " exit=" + rr.status : " failed=" + (rr.error || ("exit=" + rr.status))));
      } catch (err) {
        installerResult = { ok: false, error: String((err && err.message) || err) };
        log(dataDir, "installer " + id + " error: " + String((err && err.message) || err).slice(0, 200));
      }
      if (!installerResult.ok) throw new Error("插件安装器失败，已回滚");
    }
    if (installerResult && installerResult.ok) {
      const lostRp = repeatPaths.filter((rp) => installerRpBefore.includes(rp) && !existsSync(join(target, rp)));
      if (lostRp.length) throw new Error("插件安装脚本未保留 runtimePaths（已回滚）：" + lostRp.join(","));
    }

    installedDetected = detectPlugin(target);
    const finalManifest = validateManifest({ ...installedDetected.manifest, id });
    let serviceEnabled;
    if (options.serviceEnabled !== undefined) serviceEnabled = options.serviceEnabled === true;
    else if (glmCompat) serviceEnabled = options.autostart !== undefined ? options.autostart === true : (prev ? prev.serviceEnabled === true : false);
    let autostart;
    if (glmCompat && serviceEnabled !== undefined) autostart = serviceEnabled;
    else autostart = options.autostart !== undefined ? options.autostart === true : (prev ? prev.autostart === true : finalManifest.autostartDefault === true);
    const entry = {
      id,
      name: finalManifest.name,
      displayName: prev && prev.displayName || "",
      description: prev && prev.description || "",
      version: finalManifest.version,
      sourceDir: target,
      managed,
      manifest: finalManifest,
      hashes: hashesOf(finalManifest, target),
      agents: {},
      autostart,
      ...(serviceEnabled !== undefined ? { serviceEnabled } : {}),
      // 1.6.0 修复轮 F10：显式 autostart/serviceEnabled=true 的更新/安装清除暂停标记（更新后按托管开关启动）；否则保留原暂停态。
      ...(prev && prev.pausedByUser === true && options.autostart !== true && options.serviceEnabled !== true ? { pausedByUser: true } : {}),
      ...(serviceEnabled === true ? { desired: (prev && prev.pausedByUser === true && options.autostart !== true && options.serviceEnabled !== true) ? "paused" : "run" } : (prev && prev.desired ? { desired: prev.desired } : {})),
      ...(installerSkippedDiagnostic ? { installerDiagnostic: { skipped: true, reason: "no-run-installer", at: now() } } : {}),
    ...(prev && prev.adoptedFromPreseed === true ? { adoptedFromPreseed: true } : {}),
      ...(prev && prev.adoptedFromUnmarked === true ? { adoptedFromUnmarked: true } : {}),
      runtimePaths: runtimePathsFor(finalManifest, id),
      opId,
      rollback: prev && managed && oldArchive && existsSync(oldArchive) ? {
        opId,
        archiveDir: oldArchive,
        backupDir: backupPlan.root,
        sourceArchive: prev.sourceArchive || "",
        fromVersion: prev.version || "",
        toVersion: finalManifest.version,
        savedAt: now(),
      } : null,
      guard: serviceEnabled === true ? { state: "pending", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: prev && prev.guard ? prev.guard.lastSuccessAt || 0 : 0 } : { state: "off", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: 0 },
      skill: null,
      installedAt: now(),
      source: options.source || { kind: "local", name: fromZip ? basename(fromZip) : basename(target), sha256: fromZipHash || "", installedAt: now() },
      sourceHash: fromZipHash || "",
      lastHealth: "unknown",
      lastError: "",
    };
    if (installerResult) entry.installer = installerResult;
    // R2 新准入/升级：递交注册表前签发 HMAC 准入票据（admitted）。
    entry.admission = makeAdmission(dataDir, id, entry, compliance.state || "admitted", compliance.declaredL3 && options.actor ? String(options.actor) : "");
    entry.needsRevalidate = false;
    entry.integrationSuspended = false;

    const strictHosts = options.github === true || glmCompat || options.strictHosts === true;
    const enabled = [];
    for (const agent of hostAgents) {
      if (!HOSTS.includes(agent)) continue;
      const r = enableHost(home, agent, { ...entry, sourceDir: target });
      entry.agents[agent] = { enabled: r.ok, transport: r.transport || "", configPath: r.configPath || "", status: r.status || (r.ok ? "enabled" : "error"), error: r.error || "", written: r.written || null, original: r.original || null, backup: r.backup || "" };
      if (r.ok) enabled.push(agent);
      else if (strictHosts) throw new Error("宿主配置写入失败：" + agent + "：" + (r.error || "unknown"));
    }
    if (lock) lock.renew();

    if (finalManifest.skill && finalManifest.skill.path && existsSync(join(target, finalManifest.skill.path))) {
      const skill = importExternalSkill(dataDir, {
        name: finalManifest.skill.name || id,
        source: "mcp:" + id,
        body: readFileSync(join(target, finalManifest.skill.path), "utf8"),
        description: finalManifest.name,
        triggers: finalManifest.skill.triggers || [id],
        active: options.confirmed === true,
      });
      entry.skill = skill.ok ? { name: skill.item.name, id: skill.item.id, status: skill.item.status, skipped: skill.skipped || "", conflict: !!skill.conflict, pendingUpdate: skill.skipped === "user-modified" } : { status: "conflict", error: skill.error };
      if (!skill.ok && strictHosts) throw new Error("skill 导入失败：" + (skill.error || "conflict"));
      if (skill.ok && skill.item) {
        try {
          const targets = syncTargets({ home, scope: "global" });
          syncSkill(dataDir, skill.item.name, { targets, force: false });
        } catch (err) {
          log(dataDir, "skill sync failed " + id + ": " + String((err && err.message) || err));
          if (strictHosts) throw err;
        }
      }
    }

    if (fromZip) {
      try {
        const archive = join(pluginsRoot(dataDir), "_archive", id + "-" + opId + ".zip");
        mkdirSync(dirname(archive), { recursive: true });
        copyFileSync(fromZip, archive);
        entry.sourceArchive = archive;
      } catch (err) {
        log(dataDir, "zip archive failed " + id + ": " + String((err && err.message) || err));
      }
    }

    if (lock) lock.renew();
    // 1.6.0 修复轮 F10（P0）：注册能力前强制清理该插件野进程（同 root/命令/端口），确认无存活后再写注册表。
    const fkWild = await forceKillPluginProcesses(dataDir, id, { sourceDir: target, manifest: finalManifest }, { timeoutMs: 3000, scanWild: true });
    if (!fkWild.ok) throw new Error("注册前仍有野进程存活：" + fkWild.remaining.join(","));
    const commitFn = typeof options.commitRegistryImpl === "function" ? options.commitRegistryImpl : commitRegistry;
    const committed = await commitFn(dataDir, (cur) => {
      if (cur.plugins[id] && options.force !== true) return { ok: false, error: "插件已存在：" + id + "（升级请用 force）" };
      cur.plugins[id] = entry;
      return { ok: true };
    });
    if (!committed.ok) throw new Error(committed.error || "注册表提交失败，已回滚");
    // v0.4：成功后才清理旧配对（保留最新 1 份回滚 opId 配对）。
    pruneRollbackArtifacts(dataDir, id, entry);
    if (entry.rollback && entry.rollback.backupDir && entry.rollback.archiveDir) {
      // keep referenced dirs (prune keeps by basename)
    }
    log(dataDir, "install " + id + " version=" + entry.version + " opId=" + opId + " managed=" + managed + (installerResult ? " installer=" + installerResult.status : ""));

    return { ok: true, dryRun: false, id, version: entry.version, sourceDir: target, managed, enabled, entry, fromZip: fromZip || undefined, sourceHash: fromZipHash || entry.sourceHash || "", opId, standardVersion: "1.5", admissionBasis: entry.admission && entry.admission.admissionBasis || "standard-compliance", allowlistRequired: false, compliance: plan.compliance };
  } catch (err) {
    let dirOk = true;
    try {
      if (createdTarget && target) {
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
        if (oldArchive && existsSync(oldArchive)) renameSync(oldArchive, target);
      } else if (oldArchive && target && !existsSync(target)) {
        renameSync(oldArchive, target);
      }
    } catch {
      dirOk = false;
    }
    const rb = restoreInstallState(backupPlan);
    let profileOk = rb.profile;
    if (backupPlan && !backupPlan.pExisted && backupPlan.pPath) {
      try {
        if (existsSync(backupPlan.pPath)) rmdirSync(backupPlan.pPath);
      } catch {
        if (existsSync(backupPlan.pPath)) profileOk = false;
      }
    }
    const errMsg = String((err && err.message) || err);
    const failCode = /安装器|安装脚本|runtimePaths/.test(errMsg) ? { code: "installer-failed" } : {};
    return {
      ok: false,
      ...failCode,
      error: errMsg,
      installer: installerResult || undefined,
      rolledBack: { dir: dirOk, registry: true, hosts: rb.hosts, skills: rb.skills, profile: profileOk },
    };
  } finally {
    if (lock) { try { lock.release(); } catch {} }
    if (work) {
      try { rmSync(work, { recursive: true, force: true }); } catch {}
    }
    try {
      const staging = join(pluginsRoot(dataDir), "_staging");
      if (existsSync(staging) && readdirSync(staging).length === 0) rmdirSync(staging);
    } catch {}
  }
}

function configParamsOf(root) {
  const cfg = readJson(join(root, "config.json")) || readJson(join(root, "config.example.json")) || {};
  const rawPort = cfg.mcpPort !== undefined ? cfg.mcpPort : cfg.port;
  const port = Number(rawPort) || 0;
  return {
    mcpHost: String(cfg.mcpHost || "127.0.0.1"),
    mcpPort: port,
    port,
    portSource: existsSync(join(root, "config.json")) ? "config.json" : "config.example.json",
    hasConfig: existsSync(join(root, "config.json")),
    hasChromeProfileDir: !!cfg.chromeProfileDir,
  };
}

function httpJsonRpc(manifest, method, params, id, timeoutMs = 1200) {
  return new Promise((resolve) => {
    try {
      const u = new URL(manifest.url);
      const mod = u.protocol === "https:" ? https : http;
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params || {} });
      const headers = {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "user-agent": "agent-memory-probe",
        host: u.host,
        origin: u.origin,
        accept: "application/json, text/event-stream",
      };
      const req = mod.request(
        { protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + u.search, method: "POST", timeout: timeoutMs, headers },
        (res) => {
          let text = "";
          res.on("data", (c) => { if (text.length < 512 * 1024) text += String(c); });
          res.on("end", () => {
            let body = null;
            try { body = text.trim() ? JSON.parse(text) : null; } catch { body = null; }
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body, rawLength: text.length });
          });
          res.on("error", (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
        },
      );
      req.on("timeout", () => { try { req.destroy(); } catch {} resolve({ ok: false, error: "timeout" }); });
      req.on("error", (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
      req.write(payload);
      req.end();
    } catch (err) {
      resolve({ ok: false, error: String((err && err.message) || err) });
    }
  });
}

export async function adoptPlugin(dataDir, dir, options = {}) {
  const home = options.home || homedir();
  const dryRun = options.dryRun === true || options["dry-run"] === true;
  if (isElevated() && options.allowElevated !== true) return { ok: false, elevated: true, error: "拒绝在提权会话接管 MCP 插件" };
  const root = resolve(String(dir || ""));
  const rootDir = pluginsRoot(dataDir);
  const detected = detectPlugin(root);
  const id = detected.manifest.id;
  const expected = join(rootDir, id);
  if (normComparePath(root) !== normComparePath(expected)) {
    return { ok: false, code: "adopt-path-invalid", error: "adopt 只允许受管根下的精确预留目录：" + expected };
  }
  assertNoReparseTree(root);
  const manifest = validateManifest({ ...detected.manifest, id });
  const marker = readJson(join(root, ".preseed.json"));
  const markerPresent = existsSync(join(root, ".preseed.json"));
  if (markerPresent) {
    const okMarker = marker && Number(marker.schema) === 1 && marker.reservedFor === "agent-local-memory" && String(marker.pluginId || "") === id;
    if (!okMarker) return { ok: false, code: "preseed-marker-invalid", error: ".preseed.json 字段不合法，拒绝接管" };
    if (marker.version && String(marker.version) !== String(manifest.version)) return { ok: false, code: "preseed-version-mismatch", error: "预置版本与包内版本不一致，拒绝接管" };
  } else if (options.allowUnmarked !== true || options.confirmed !== true) {
    return { ok: false, code: "preseed-marker-missing", error: "目标目录缺少有效 .preseed.json；未显式确认前不接管未标记目录" };
  }
  const reg = readRegistry(dataDir);
  const prev = reg.plugins[id] || null;
  if (prev && options.force !== true && !options.fromInstall) return { ok: false, code: "already-installed", error: "插件已在注册表中：" + id };
  const opId = options.opId || makeOpId();
  const params = configParamsOf(root);
  const blockers = [];
  const warnings = [];
  let healthClass = { kind: "none" };
  if (manifest.health && manifest.health.url) {
    const hr = await healthOk(manifest, { timeoutMs: Math.min(15000, Number(options.timeoutMs) || Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS), root });
    healthClass = classifyHealthResult(hr);
    if (healthClass.kind === "legacy") blockers.push(healthBlocker("legacy-plugin-running", "端口存在旧版/无身份插件实例，请先停止未纳管实例后重试；ALM 不会自动结束外部进程", { pid: healthClass.body && healthClass.body.pid, version: healthClass.body && healthClass.body.version, root: healthClass.body && healthClass.body.root }));
    else if (healthClass.kind === "other-root") blockers.push(healthBlocker("health-other-root", "端口存在另一插件实例（pid=" + ((healthClass.body && healthClass.body.pid) || "-") + "，version=" + ((healthClass.body && healthClass.body.version) || "-") + "，root=" + ((healthClass.body && healthClass.body.root) || "未知") + "，非本受管目录）：请先停止未纳管实例释放端口后重试；ALM 不自动结束外部进程", { pid: healthClass.body && healthClass.body.pid, root: healthClass.body && healthClass.body.root }));
    else if (healthClass.kind === "foreign") blockers.push(healthBlocker("health-foreign", "端口被其他服务占用，请释放端口后重试"));
  }
  const serviceEnabled = options.serviceEnabled !== undefined ? options.serviceEnabled === true : (options.autostart === true || (prev ? prev.serviceEnabled === true : false));
  const hostAgents = Array.isArray(options.agents) && options.agents.length ? options.agents : (manifest.agents || []);
  const would = {
    adopt: true,
    managed: true,
    version: manifest.version,
    target: root,
    params: { mcpHost: params.mcpHost, mcpPort: params.mcpPort, port: params.port },
    serviceEnabled,
    enableHosts: hostAgents.filter((a) => HOSTS.includes(a)),
    importSkill: !!manifest.skill,
    runtimePaths: runtimePathsFor(manifest, id),
    markerAction: markerPresent ? "remove" : "none",
    backup: { opId, path: join(dataDir, "backup", id + "-" + opId) },
    hostChanges: hostAgents.filter((a) => HOSTS.includes(a)).map((agent) => ({ agent, file: hostSpec(home, agent)?.file || "", action: "upsert", item: id })),
    skillChanges: manifest.skill ? [{ action: "import", name: manifest.skill.name || id }] : [],
  };
  if (dryRun) {
    return {
      ok: blockers.length === 0,
      dryRun: true,
      adopt: true,
      id,
      version: manifest.version,
      dataDir: resolveDataDir(dataDir),
      source: root,
      target: root,
      previous: { version: prev ? prev.version || "" : "", running: healthClass.kind === "matching", pid: healthClass.body && healthClass.body.pid || 0, root: prev && prev.sourceDir || root },
      params: { mcpHost: params.mcpHost, mcpPort: params.mcpPort },
      would,
      blockers,
      warnings,
    };
  }
  if (blockers.length) return { ok: false, code: blockers[0].code, error: blockers[0].message, blockers, warnings, dryRun: false };
  let lock = null;
  if (!options._lockHeld) {
    lock = acquireInstallLock(dataDir);
    if (!lock.ok) return lock;
  }
  let backupPlan = null;
  try {
    if (!existsSync(join(root, "config.json")) && existsSync(join(root, "config.example.json"))) {
      copyFileSync(join(root, "config.example.json"), join(root, "config.json"));
    }
    const installedDetected = detectPlugin(root);
    const finalManifest = validateManifest({ ...installedDetected.manifest, id });
    backupPlan = backupInstallState(dataDir, home, id, hostAgents, finalManifest, root, opId);
    // 1.6.0 修复轮 F10（P0）：接管/重新接管注册能力前强制清理野进程（含手动启动/暂停保留实例）；
    // 同 root 健康实例（healthClass=matching）按既有语义直接采纳不杀（pid 不变）。
    if (healthClass.kind !== "matching") {
      const fkWild = await forceKillPluginProcesses(dataDir, id, { sourceDir: root, manifest: finalManifest }, { timeoutMs: 3000, scanWild: true });
      if (!fkWild.ok) throw new Error("接管前仍有野进程存活：" + fkWild.remaining.join(","));
    }
    atomicWrite(join(root, "mcp-plugin.json"), JSON.stringify(finalManifest, null, 2) + "\n");
    const entry = {
      id,
      name: finalManifest.name,
      displayName: prev && prev.displayName || "",
      description: prev && prev.description || "",
      version: finalManifest.version,
      sourceDir: root,
      managed: true,
      manifest: finalManifest,
      hashes: hashesOf(finalManifest, root),
      agents: {},
      autostart: serviceEnabled,
      serviceEnabled,
      pausedByUser: false,
      runtimePaths: runtimePathsFor(finalManifest, id),
      opId,
      rollback: prev && prev.rollback ? prev.rollback : null,
      guard: { state: serviceEnabled ? "pending" : "off", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: 0 },
      adoptedFromPreseed: markerPresent,
      adoptedFromUnmarked: !markerPresent,
      skill: null,
      installedAt: prev && prev.installedAt || now(),
      adoptedAt: now(),
      source: prev && prev.source || { kind: "preseed", name: basename(root), sha256: "", installedAt: now() },
      sourceHash: prev && prev.sourceHash || "",
      lastHealth: "unknown",
      lastError: "",
    };
    entry.admission = makeAdmission(dataDir, id, entry, "admitted");
    entry.needsRevalidate = false;
    entry.integrationSuspended = false;
    const enabled = [];
    const strictHosts = isLegacyGlmCompat(id, manifest.version) || options.strictHosts === true;
    for (const agent of hostAgents) {
      if (!HOSTS.includes(agent)) continue;
      const r = enableHost(home, agent, { ...entry, sourceDir: root });
      entry.agents[agent] = { enabled: r.ok, transport: r.transport || "", configPath: r.configPath || "", status: r.status || (r.ok ? "enabled" : "error"), error: r.error || "", written: r.written || null, original: r.original || null, backup: r.backup || "" };
      if (r.ok) enabled.push(agent);
      else if (strictHosts) throw new Error("宿主配置写入失败：" + agent + "：" + (r.error || "unknown"));
    }
    if (finalManifest.skill && finalManifest.skill.path && existsSync(join(root, finalManifest.skill.path))) {
      const skill = importExternalSkill(dataDir, {
        name: finalManifest.skill.name || id,
        source: "mcp:" + id,
        body: readFileSync(join(root, finalManifest.skill.path), "utf8"),
        description: finalManifest.name,
        triggers: finalManifest.skill.triggers || [id],
        active: options.confirmed === true,
      });
      entry.skill = skill.ok ? { name: skill.item.name, id: skill.item.id, status: skill.item.status, skipped: skill.skipped || "", conflict: !!skill.conflict, pendingUpdate: skill.skipped === "user-modified" } : { status: "conflict", error: skill.error };
      if (!skill.ok && strictHosts) throw new Error("skill 导入失败：" + (skill.error || "conflict"));
      if (skill.ok && skill.item) {
        try {
          const targets = syncTargets({ home, scope: "global" });
          syncSkill(dataDir, skill.item.name, { targets, force: false });
        } catch (err) {
          log(dataDir, "skill sync failed " + id + ": " + String((err && err.message) || err));
        }
      }
    }
    // 预置 marker 归档到 _archive 或移走，避免再次被当预置。
    let markerRemoved = false;
    if (markerPresent) {
      try {
        const markerArchive = join(pluginsRoot(dataDir), "_archive", id + "-adopt-marker-" + opId + ".json");
        mkdirSync(dirname(markerArchive), { recursive: true });
        renameSync(join(root, ".preseed.json"), markerArchive);
        markerRemoved = true;
      } catch {
        try { rmSync(join(root, ".preseed.json"), { force: true }); markerRemoved = !existsSync(join(root, ".preseed.json")); } catch {}
      }
    }
    if (lock) lock.renew();
    const committed = await commitRegistry(dataDir, (cur) => {
      if (cur.plugins[id] && options.force !== true && !options.fromInstall) return { ok: false, error: "插件已在注册表：" + id };
      cur.plugins[id] = entry;
      return { ok: true };
    });
    if (!committed.ok) throw new Error(committed.error || "注册表提交失败");
    log(dataDir, "adopt " + id + " version=" + entry.version + " opId=" + opId + " preseed=" + markerPresent);
    return {
      ok: true, dryRun: false, adopt: true, id, version: entry.version, sourceDir: root, target: root, managed: true, enabled, entry,
      adoptedFromPreseed: markerPresent, adoptedFromUnmarked: !markerPresent, markerRemoved,
      params: { mcpHost: params.mcpHost, mcpPort: params.mcpPort }, would,
    };
  } catch (err) {
    const rb = restoreInstallState(backupPlan);
    return { ok: false, error: String((err && err.message) || err), rolledBack: { hosts: rb.hosts, skills: rb.skills } };
  } finally {
    if (lock) { try { lock.release(); } catch {} }
  }
}

export async function rollbackPlugin(dataDir, id, options = {}) {
  const home = options.home || homedir();
  const dryRun = options.dryRun === true || options["dry-run"] === true;
  if (isElevated() && options.allowElevated !== true) return { ok: false, elevated: true, error: "拒绝在提权会话回滚 MCP 插件" };
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, error: "未安装插件 " + id };
  const rb = entry.rollback && typeof entry.rollback === "object" ? entry.rollback : null;
  if (!rb || !rb.archiveDir || !existsSync(rb.archiveDir)) return { ok: false, code: "no-rollback", error: "没有可回滚的上一版本备份（_archive 缺失）" };
  const target = join(pluginsRoot(dataDir), id);
  if (normComparePath(target) !== normComparePath(entry.sourceDir || target)) return { ok: false, code: "target-mismatch", error: "受管目录与注册表 sourceDir 不一致，拒绝回滚" };
  const blockers = [];
  const warnings = [];
  const curManifest = entry.manifest || detectPlugin(target).manifest;
  let healthClass = { kind: "none" };
  if (curManifest && curManifest.health && curManifest.health.url) {
    const hr = await healthOk(curManifest, { timeoutMs: Math.min(15000, Number(options.timeoutMs) || Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS), root: target });
    healthClass = classifyHealthResult(hr);
    if (healthClass.kind === "legacy") blockers.push(healthBlocker("legacy-plugin-running", "运行中的旧版/无身份插件实例拒绝回滚"));
    else if (healthClass.kind === "other-root") blockers.push(healthBlocker("health-other-root", "端口存在另一插件实例，拒绝回滚"));
    else if (healthClass.kind === "foreign") blockers.push(healthBlocker("health-foreign", "端口被其他服务占用，拒绝回滚"));
  }
  const lock = readRunLock(dataDir, id);
  const running = isRunning(entry, lock);
  const wouldStop = running || healthClass.kind === "matching";
  if (wouldStop && !stopSupportedOf(entry)) blockers.push(healthBlocker("running-unsupported-stop", "插件运行中且不支持自动停止，拒绝回滚"));
  const newOpId = options.opId || makeOpId();
  const newArchive = join(pluginsRoot(dataDir), "_archive", id + "-" + newOpId);
  const plan = {
    ok: blockers.length === 0,
    dryRun: true,
    rollback: true,
    id,
    dataDir: resolveDataDir(dataDir),
    fromVersion: entry.version || "",
    toVersion: rb.fromVersion || "",
    target,
    previous: { version: entry.version || "", running: wouldStop, pid: lock && lock.pid || 0, root: target },
    would: {
      stop: wouldStop,
      archive: { opId: newOpId, path: newArchive },
      backup: { opId: newOpId, path: join(dataDir, "backup", id + "-" + newOpId) },
      restore: { archiveDir: rb.archiveDir, backupDir: rb.backupDir || "" },
      keepCurrentConfig: options.restoreConfig !== true,
      copyRuntimePaths: runtimePathsFor(curManifest, id),
    },
    blockers,
    warnings,
  };
  if (dryRun) return plan;
  if (blockers.length) return { ok: false, dryRun: false, code: blockers[0].code, error: blockers[0].message, blockers, warnings };
  let stopped = false;
  if (wouldStop) {
    if (!running && healthClass.kind === "matching") {
      writeRunLock(dataDir, id, { pid: 0, external: true, root: target, version: entry.version || "" });
    }
    const st = await stopPlugin(dataDir, id, { home, pause: false, internal: true, force: true });
    if (!st.ok) return { ok: false, code: "stop-failed", error: "回滚前停止失败：" + (st.error || "unknown") };
    const fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 3000, scanWild: true });
    if (!fk.ok) return { ok: false, code: "stop-failed", error: "回滚前仍有进程存活：" + fk.remaining.join(",") };
    stopped = true;
  }
  let swapped = false;
  let newBackup = null;
  try {
    newBackup = backupInstallState(dataDir, home, id, (Object.keys(entry.agents || {}).filter((a) => entry.agents[a] && entry.agents[a].enabled)), curManifest, target, newOpId);
    mkdirSync(dirname(newArchive), { recursive: true });
    renameSync(target, newArchive);
    try {
      renameSync(rb.archiveDir, target);
    } catch (err) {
      try { renameSync(newArchive, target); } catch {}
      throw err;
    }
    swapped = true;
    // v0.4：当前生效 runtimePaths（config.json + output/）带入恢复后的旧 target；默认保留当前 config，--restore-config 用归档旧 config。
    const preserve = runtimePathsFor(curManifest, id);
    for (const rel of preserve) {
      if (rel === "config.json" && options.restoreConfig === true) continue;
      const src = join(newArchive, rel);
      const dst = join(target, rel);
      if (!existsSync(src)) continue;
      let st;
      try { st = lstatSync(src); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) copyDirRecursive(src, dst);
      else copyFileIfExists(src, dst);
    }
    if (rb.backupDir && existsSync(rb.backupDir)) {
      const restored = restoreBackupDir(rb.backupDir);
      if (!restored.ok) warnings.push("backup-restore-incomplete");
    }
    const restoredDetected = detectPlugin(target);
    const finalManifest = validateManifest({ ...restoredDetected.manifest, id });
    const serviceEnabled = entry.serviceEnabled !== undefined ? entry.serviceEnabled === true : entry.autostart === true;
    const updated = {
      ...entry,
      version: finalManifest.version,
      name: finalManifest.name,
      manifest: finalManifest,
      hashes: hashesOf(finalManifest, target),
      sourceDir: target,
      runtimePaths: runtimePathsFor(finalManifest, id),
      opId: newOpId,
      autostart: serviceEnabled,
      ...(entry.serviceEnabled !== undefined ? { serviceEnabled } : {}),
      rollback: {
        opId: newOpId,
        archiveDir: newArchive,
        backupDir: newBackup ? newBackup.root : "",
        sourceArchive: "",
        fromVersion: entry.version || "",
        toVersion: finalManifest.version,
        savedAt: now(),
      },
      lastHealth: "unknown",
      lastError: "",
    };
    updated.admission = makeAdmission(dataDir, id, updated, "admitted");
    updated.needsRevalidate = false;
    const committed = await commitRegistry(dataDir, (cur) => {
      if (!cur.plugins[id]) return { ok: false, error: "注册表条目丢失" };
      cur.plugins[id] = updated;
      return { ok: true };
    });
    if (!committed.ok) throw new Error(committed.error || "注册表提交失败");
    pruneRollbackArtifacts(dataDir, id, updated);
    log(dataDir, "rollback " + id + " " + String(entry.version || "") + " -> " + finalManifest.version + " opId=" + newOpId);
    return {
      ok: true, dryRun: false, rollback: true, id,
      fromVersion: entry.version || "", toVersion: finalManifest.version,
      target, entry: updated, stopped, warnings,
      rollbackInfo: updated.rollback,
    };
  } catch (err) {
    if (swapped) {
      try {
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
        if (existsSync(newArchive)) renameSync(newArchive, target);
        if (existsSync(rb.archiveDir) === false) {
          // 旧 archive 已被移回 target，原路径不存在属正常
        }
      } catch {}
    }
    return { ok: false, error: String((err && err.message) || err), warnings };
  }
}

export async function probePlugin(dataDir, id, options = {}) {
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, code: "not-installed", error: "未安装插件 " + id };
  const target = entry.sourceDir || join(pluginsRoot(dataDir), id);
  const checks = [];
  const pushCheck = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail || "") });
  const integrity = verifyHashes(entry);
  pushCheck("integrity", integrity.ok, integrity.ok ? "ok" : integrity.error || "hash mismatch");
  const lock = readRunLock(dataDir, id);
  const runningByLock = isRunning(entry, lock);
  let healthClass = { kind: "none" };
  let body = null;
  if (entry.manifest && entry.manifest.health && entry.manifest.health.url) {
    const hr = await healthOk(entry.manifest, { timeoutMs: Math.min(15000, Number(options.timeoutMs) || 12000), root: target });
    healthClass = classifyHealthResult(hr);
    body = hr && hr.body && typeof hr.body === "object" ? hr.body : null;
    pushCheck("health", healthClass.kind === "matching", healthClass.kind === "matching" ? "HTTP 200 identity ok" : healthClass.error || healthClass.kind);
  } else {
    pushCheck("health", true, "stdio/no-health");
  }
  let state = "unknown";
  const staleMs = Number(entry.manifest && entry.manifest.health && entry.manifest.health.schedulerStaleMs) > 0 ? Number(entry.manifest.health.schedulerStaleMs) : 90000;
  const expectBody = !!(entry.manifest && entry.manifest.health && entry.manifest.health.expectBody);
  if (!integrity.ok) state = "tampered";
  else if (healthClass.kind === "matching" && healthIsPaused(body)) {
    state = "paused";
    pushCheck("paused", true, "state=paused（native 暂停保留进程）");
    pushCheck("ready", body && body.ready === true, body && body.ready === true ? "ready=true" : "ready=false（paused）");
    pushCheck("scheduler", true, "n/a-paused");
  } else if (healthClass.kind === "matching" && !expectBody) {
    state = "healthy";
    pushCheck("ready", true, "non-expectBody");
    pushCheck("scheduler", true, "n/a");
  } else if (healthClass.kind === "matching") {
    const ready = body && body.ready === true;
    let schedulerOk = false;
    let schedulerKnown = !!(body && body.scheduler && typeof body.scheduler === "object");
    let hbAge = null;
    if (schedulerKnown) {
      const sch = body.scheduler;
      const hb = Number(sch.heartbeatAt || sch.lastTickAt);
      if (Number.isFinite(hb) && hb > 0) hbAge = Date.now() - hb;
      else {
        const parsed = Date.parse(String(sch.heartbeatAt || sch.lastTickAt || ""));
        if (Number.isFinite(parsed)) hbAge = Date.now() - parsed;
      }
      const limit = Number(sch.staleMs) > 0 ? Number(sch.staleMs) : staleMs;
      schedulerOk = sch.running === true && hbAge !== null && hbAge >= -5000 && hbAge <= limit;
    }
    state = ready && schedulerOk ? "healthy" : "degraded";
    pushCheck("ready", ready, ready ? "ready=true" : "ready missing/false");
    pushCheck("scheduler", schedulerOk, schedulerKnown ? ("running=" + String(body.scheduler.running) + " heartbeatAge=" + String(hbAge)) : "scheduler-unknown");
  } else if (healthClass.kind === "unreachable" || healthClass.kind === "none") {
    state = runningByLock ? "unhealthy" : "stopped";
  } else {
    state = "unhealthy";
  }
  let deepProbe = null;
  if (options.deep === true && state !== "tampered" && entry.manifest && entry.manifest.transport === "remote" && entry.manifest.url) {
    const init = await httpJsonRpc(entry.manifest, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "agent-memory-probe", version: VERSION } }, 1);
    if (!init.ok) {
      deepProbe = { ok: false, code: "mcp-deep-auth-or-blocked", error: init.error || ("HTTP " + init.status || "") };
      checks.push({ name: "deep.initialize", ok: false, warning: true, detail: deepProbe.error });
    } else {
      const tools = await httpJsonRpc(entry.manifest, "tools/list", {}, 2);
      const names = tools.body && tools.body.result && Array.isArray(tools.body.result.tools) ? tools.body.result.tools.map((t) => t && t.name).filter(Boolean) : [];
      deepProbe = { ok: tools.ok && Array.isArray(names), toolCount: names.length, tools: names.slice(0, 50), error: tools.ok ? "" : (tools.error || "tools/list failed") };
      checks.push({ name: "deep.toolsList", ok: deepProbe.ok, detail: deepProbe.ok ? "tools=" + names.length : deepProbe.error });
    }
  }
  const hSum = summarizeProbe(entry.manifest, healthClass.kind === "matching" ? { ok: true, body } : { ok: false, error: healthClass.error || (healthClass.kind === "none" ? "no health url" : healthClass.kind) });
  const healthOut = {
    ...hSum.health,
    state: integrity.ok ? state : "tampered",
    livenessOk: healthClass.kind === "matching",
    lastError: integrity.ok ? (healthClass.kind === "matching" ? hSum.error : (healthClass.error || healthClass.kind)) : (integrity.error || "tampered"),
  };
  return {
    ok: state === "healthy" || state === "paused",
    state,
    paused: state === "paused",
    pausedByUser: entry.pausedByUser === true || entry.desired === "paused",
    pauseMode: pauseModeOf(entry).mode,
    id,
    target,
    version: entry.version || "",
    checkedAt: now(),
    checks,
    health: healthOut,
    deepProbe,
  };
}

function lookupTcpListenerPid(port) {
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

/** 1.5.13（联合终稿 v3）：只读探测本机回环端口上的 plugin-glm 外部实例；不写锁/不写注册表/不杀进程。 */
async function probeExternalGlm(port, reservedRoot, reservedExists, timeoutMs) {
  const p = Number(port);
  const base = { detected: false, port: p, plugin: "", version: "", pid: 0, root: "", matchingReserved: null, legacy: false, foreign: false, portBusy: false };
  if (!Number.isInteger(p) || p < 1 || p > 65535) return base;
  const getOnce = (ms) => new Promise((resolve) => {
    const req = http.get(
      { hostname: "127.0.0.1", port: p, path: "/health", timeout: Math.max(100, Math.min(600, Number(ms) || 600)), headers: { "user-agent": "agent-memory-inspect" } },
      (res) => {
        let text = "";
        res.on("data", (c) => { if (text.length < 32768) text += String(c); });
        res.on("end", () => {
          let body = null;
          try { body = text ? JSON.parse(text) : null; } catch { body = null; }
          resolve({ status: res.statusCode, body });
        });
      },
    );
    req.on("timeout", () => { try { req.destroy(); } catch {} resolve({ status: 0, body: null }); });
    req.on("error", () => resolve({ status: 0, body: null }));
  });
  const t = Math.max(100, Math.min(1200, Number(timeoutMs) || 1200));
  let r = await getOnce(t);
  // 冷启动/忙时兜底：首次探测超时（plugin-glm /health 偶发阻塞数秒）时，仅当端口确有监听者才再试一次（每次 ≤1.2s）。
  if (!r.body) {
    const probePid = lookupTcpListenerPid(p);
    if (probePid > 0) r = await getOnce(t);
  }
  const body = r.body && typeof r.body === "object" ? r.body : null;
  if (body && String(body.plugin || "") === "plugin-glm") {
    const root = String(body.root || "");
    const lookupPid = Number(body.pid) > 0 ? 0 : lookupTcpListenerPid(p);
    const pid = Number(body.pid) > 0 ? Number(body.pid) : lookupPid;
    let matchingReserved = null;
    if (root) matchingReserved = reservedExists ? normComparePath(root) === normComparePath(reservedRoot) : false;
    return {
      detected: r.status === 200 && body.ok === true,
      port: p,
      plugin: "plugin-glm",
      version: String(body.version || ""),
      pid,
      root,
      matchingReserved,
      legacy: body.ok !== true,
      foreign: false,
    };
  }
  const fallbackPid = lookupTcpListenerPid(p);
  if (body && body.ok === true && !body.plugin && (body.version || body.root || body.port || body.ready !== undefined)) {
    return { ...base, pid: Number(body.pid) > 0 ? Number(body.pid) : fallbackPid, version: String(body.version || ""), root: String(body.root || ""), legacy: true };
  }
  return { ...base, pid: body && Number(body.pid) > 0 ? Number(body.pid) : fallbackPid, foreign: !!body || fallbackPid > 0, portBusy: !body && fallbackPid > 0 };
}

export async function inspectReservedPlugin(dataDir, options = {}) {
  const home = options.home || homedir();
  const dd = resolveDataDir(dataDir);
  const root = join(pluginsRoot(dd), "plugin-glm");
  const reservedExists = existsSync(root);
  const base = { ok: true, found: reservedExists, target: root, dataDir: dd, id: "plugin-glm", at: now() };
  const extPort = Number.isInteger(Number(options.port)) && Number(options.port) >= 1 && Number(options.port) <= 65535 ? Number(options.port) : 9030;
  const external = await probeExternalGlm(extPort, root, reservedExists, options.probeTimeoutMs);
  if (!reservedExists) return { ...base, reservedExists: false, external };
  try {
    const st = lstatSync(root);
    if (st.isSymbolicLink()) return { ...base, ok: false, code: "symlink-rejected", error: "预留目录是符号链接/junction，拒绝检查/接管", blockers: [{ code: "symlink-rejected", message: "symlink/junction" }] };
  } catch {}
  try {
    assertNoReparseTree(root);
    const detected = detectPlugin(root);
    const manifest = validateManifest({ ...detected.manifest, id: "plugin-glm" });
    const params = configParamsOf(root);
    const markerPresent = existsSync(join(root, ".preseed.json"));
    const marker = markerPresent ? readJson(join(root, ".preseed.json")) : null;
    const markerOk = markerPresent && marker && Number(marker.schema) === 1 && marker.reservedFor === "agent-local-memory" && String(marker.pluginId || "") === "plugin-glm";
    const reg = readRegistry(dd);
    const entry = reg.plugins["plugin-glm"] || null;
    const blockers = [];
    const warnings = [];
    let healthClass = { kind: "none" };
    if (manifest.health && manifest.health.url) {
      const hr = await healthOk(manifest, { timeoutMs: Math.min(15000, Number(options.timeoutMs) || Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS), root });
      healthClass = classifyHealthResult(hr);
      if (healthClass.kind === "legacy") blockers.push(healthBlocker("legacy-plugin-running", "端口存在旧版 plugin-glm 实例（version=" + (external.version || "-") + "）：请先停止未纳管实例后重试；ALM 不会自动结束外部进程", { pid: healthClass.body && healthClass.body.pid, version: external.version || (healthClass.body && healthClass.body.version), root: external.root || "" }));
      else if (healthClass.kind === "other-root") blockers.push(healthBlocker("health-other-root", "端口存在另一 plugin-glm 实例（pid=" + (external.pid || "-") + "，version=" + (external.version || "-") + "，root=" + (external.root || "未知") + "）：请先停止未纳管实例（如 scripts\\start.bat -stop）释放 9030 后重试；ALM 不自动结束外部进程", { pid: external.pid || 0, root: external.root || "" }));
      else if (healthClass.kind === "foreign") blockers.push(healthBlocker("health-foreign", "端口被非 plugin-glm 服务占用：请释放端口后重试"));
    }
    const hostSpecOc = hostSpec(home, "opencode");
    let hostConfig = { agent: "opencode", installed: false, matches: false, file: hostSpecOc && hostSpecOc.file || "" };
    try {
      const cur = hostSpecOc && typeof hostSpecOc.get === "function" ? hostSpecOc.get("plugin-glm") : null;
      const want = hostEntry({ id: "plugin-glm", manifest, sourceDir: root }, "opencode");
      hostConfig.installed = !!cur;
      hostConfig.matches = !!cur && JSON.stringify(cur) === JSON.stringify(want);
      hostConfig.transport = cur && cur.type === "remote" ? "remote" : cur && cur.type === "local" ? "stdio" : "";
    } catch {}
    let skill = { expected: !!(manifest.skill && manifest.skill.path), path: manifest.skill && manifest.skill.path || "", exists: false };
    if (manifest.skill && manifest.skill.path) {
      skill.exists = existsSync(join(root, manifest.skill.path));
      const sreg = readJson(join(dd, "skills", "registry.json"));
      const items = sreg && Array.isArray(sreg.items) ? sreg.items : [];
      const found = items.find((it) => it && (it.name === manifest.skill.name || it.name === "plugin-glm"));
      skill.registered = !!found;
      skill.status = found ? found.status || "" : "not-imported";
      skill.conflict = !!(found && found.conflict);
    }
    const serviceEnabled = entry ? entry.serviceEnabled === true : false;
    const adoptable = markerOk || (!markerPresent && manifest.version && String(manifest.id) === "plugin-glm");
    const plan = {
      adopt: adoptable,
      managed: true,
      version: manifest.version,
      target: root,
      params: { mcpHost: params.mcpHost, mcpPort: params.mcpPort, portSource: params.portSource },
      markerAction: markerPresent ? "archive/remove" : "none",
      markerValid: markerPresent ? markerOk : null,
      runtimePaths: runtimePathsFor(manifest, "plugin-glm"),
      serviceEnabled,
      enableHosts: hostConfig.installed ? ["opencode"] : ["opencode"],
      importSkill: !!manifest.skill,
      blockers,
    };
    return {
      ...base,
      ok: blockers.length === 0,
      reservedExists: true,
      external,
      id: "plugin-glm",
      name: manifest.name,
      version: manifest.version,
      params: { mcpHost: params.mcpHost, mcpPort: params.mcpPort, hasConfig: params.hasConfig, hasChromeProfileDir: params.hasChromeProfileDir },
      marker: { present: markerPresent, valid: markerPresent ? markerOk : null, reservedFor: marker && marker.reservedFor || "", version: marker && marker.version || "" },
      health: { kind: healthClass.kind, matched: healthClass.kind === "matching", body: healthClass.body ? { plugin: healthClass.body.plugin || "", version: healthClass.body.version || "", pid: Number(healthClass.body.pid) || 0, root: healthClass.body.root || "" } : null },
      hostConfig,
      skill,
      registry: entry ? { installed: true, version: entry.version || "", serviceEnabled, managed: entry.managed === true, sourceDir: entry.sourceDir || "", health: entry.lastHealth || "unknown" } : { installed: false },
      adoptable,
      would: plan,
      plan,
      blockers,
      warnings,
    };
  } catch (err) {
    return { ...base, ok: false, code: "inspect-failed", error: String((err && err.message) || err), blockers: [{ code: "inspect-failed", message: String((err && err.message) || err) }] };
  }
}

export async function guardianTick(dataDir, options = {}) {
  const reg = readRegistry(dataDir);
  if (reg.enabled === false) return { ok: true, skipped: "global-disabled", checked: 0, restarted: [] };
  const home = options.home || homedir();
  const restarted = [];
  let checked = 0;
  for (const p of Object.values(reg.plugins || {})) {
    if (!p || p.serviceEnabled !== true || p.pausedByUser === true || p.desired === "paused") continue;
    const guard = p.guard && typeof p.guard === "object" ? p.guard : { state: "active", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: 0 };
    if (guard.state === "failed") continue;
    if (Number(guard.nextAttemptAt) > Date.now()) continue;
    checked++;
    const target = p.sourceDir || join(pluginsRoot(dataDir), p.id);
    const guardProbeMs = Math.max(100, Math.min(15000, Number(options.timeoutMs) || Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS));
    const hr = await healthOk(p.manifest, { timeoutMs: guardProbeMs, root: target });
    const cls = classifyHealthResult(hr);
    if (cls.kind === "matching") {
      // 身份/liveness 通过：degraded 只展示告警，不自动重启（§4A.2 状态映射）。
      const sum = summarizeProbe(p.manifest, hr);
      const wantErr = sum.error || "";
      if (guard.state !== "active" || Number(guard.attempts) !== 0 || guard.nextAttemptAt || String(guard.lastError || "") !== wantErr || p.lastHealth !== sum.lastHealth || p.lastError !== wantErr || !p.health) {
        await updateEntry(dataDir, p.id, (e) => {
          e.guard = { ...guard, state: "active", attempts: 0, nextAttemptAt: 0, lastError: wantErr, lastSuccessAt: Date.now() };
          e.lastHealth = sum.lastHealth;
          e.lastError = wantErr;
          e.health = sum.health;
          e.externalUnmanaged = false;
        }).catch(() => {});
      }
      continue;
    }
    if (cls.kind === "legacy" || cls.kind === "other-root" || cls.kind === "foreign") {
      const errText = cls.error || ("guardian " + cls.kind);
      await updateEntry(dataDir, p.id, (e) => { e.guard = { ...guard, state: "blocked", lastError: errText, lastAttemptAt: Date.now() }; }).catch(() => {});
      log(dataDir, "guardian " + p.id + " blocked kind=" + cls.kind);
      continue;
    }
    const attempts = Number(guard.attempts) || 0;
    if (attempts >= 3) {
      await updateEntry(dataDir, p.id, (e) => { e.guard = { ...guard, state: "failed", attempts, lastError: guard.lastError || "max attempts reached" }; }).catch(() => {});
      log(dataDir, "guardian " + p.id + " failed attempts=" + attempts);
      continue;
    }
    const st = await startPlugin(dataDir, p.id, { home, probeTimeoutMs: Math.max(100, Math.min(15000, Number(options.probeTimeoutMs) || guardProbeMs)), restart: true });
    if (st && st.code === "paused-by-user") {
      await updateEntry(dataDir, p.id, (e) => { e.guard = { ...guard, state: "paused", nextAttemptAt: 0 }; }).catch(() => {});
      continue;
    }
    if (st && st.ok) {
      restarted.push(p.id);
      log(dataDir, "guardian " + p.id + " restarted pid=" + String(st.pid || 0));
      await updateEntry(dataDir, p.id, (e) => { e.guard = { ...guard, state: "active", attempts: 0, nextAttemptAt: 0, lastError: "", lastAttemptAt: Date.now(), lastSuccessAt: Date.now() }; }).catch(() => {});
    } else {
      const next = attempts + 1;
      const delays = [3000, 10000, 30000];
      const failed = next >= 3;
      const errShort = String((st && st.error) || "start failed").slice(0, 200);
      await updateEntry(dataDir, p.id, (e) => {
        e.guard = { ...guard, state: failed ? "failed" : "retrying", attempts: next, lastAttemptAt: Date.now(), nextAttemptAt: failed ? 0 : Date.now() + delays[Math.min(next - 1, delays.length - 1)], lastError: errShort };
        e.lastHealth = "error";
        e.lastError = errShort;
        e.health = { ...(e.health && typeof e.health === "object" ? e.health : healthDetailFromBody(null, "unhealthy", errShort)), state: "unhealthy", livenessOk: false, lastError: errShort, checkedAt: now() };
      }).catch(() => {});
      log(dataDir, "guardian " + p.id + " start-failed attempts=" + next + " err=" + errShort);
    }
  }
  return { ok: true, checked, restarted, at: now() };
}

export function readMcpOps(dataDir, limit = 200) {
  try {
    const file = join(resolveDataDir(dataDir), "logs", "mcp-ops.jsonl");
    const lines = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(2000, Number(limit) || 200))).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}
function appendMcpOp(dataDir, row) {
  try {
    const dir = join(resolveDataDir(dataDir), "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "mcp-ops.jsonl"), JSON.stringify({ at: now(), op: "reconcile", ...row }) + "\n", "utf8");
  } catch {}
}

/** R2 启动对账：读 desired + 证据（run-lock/pid/Job/健康身份）；恢复过写闸门（票据 HMAC/有效期/未吊销/manifestHash/treeHash），
 *  recovered 与 admitted 同权；native 健康 state=paused 且身份通过保持进程；其余 paused 受控停止；身份不符置 failed 不自动重启；
 *  遗留 pausing/resuming 归一 paused；每步写 logs/mcp-ops.jsonl。 */
export async function reconcilePlugins(dataDir, options = {}) {
  const dd = resolveDataDir(dataDir);
  const home = options.home || homedir();
  const probeTimeoutMs = Math.max(200, Math.min(15000, Number(options.probeTimeoutMs) || 900));
  const reg = readRegistry(dd);
  const results = [];
  const ops = (row) => appendMcpOp(dd, row);
  for (const [id, orig] of Object.entries(reg.plugins || {})) {
    let entry = orig;
    let desired = String(orig.desired || "");
    if (orig.pausedByUser === true && !desired) desired = "paused";
    if (desired === "pausing" || desired === "resuming") {
      const from = desired;
      await updateEntry(dd, id, (e) => { e.desired = "paused"; e.pausedByUser = true; e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0 }; }).catch(() => {});
      entry = readRegistry(dd).plugins[id] || orig;
      desired = "paused";
      ops({ pluginId: id, action: "recovered", reason: "transition-normalized-paused", from });
      results.push({ id, action: "recovered", reason: "transition-normalized-paused", from });
    }
    if (!desired) { results.push({ id, action: "skip", reason: "no-desired" }); continue; }
    const lock = readRunLock(dd, id);
    const alive = isRunning(entry, lock);
    const target = entry.sourceDir || join(pluginsRoot(dd), id);
    const hasHealth = !!(entry.manifest && entry.manifest.health && entry.manifest.health.url);
    const probe = async () => hasHealth ? await healthOk(entry.manifest, { timeoutMs: probeTimeoutMs, root: target }) : { ok: false, error: "no-health" };
    const stopOwned = async (why, pauseWanted) => {
      if (!alive) return { ok: true, already: true };
      if (lock && lock.external === true) return { ok: false, blocked: "external-process" };
      let sr = null;
      try { sr = await stopPlugin(dd, id, { home, pause: pauseWanted === true, internal: false, stopTimeoutMs: 6000, confirmTimeoutMs: 700 }); } catch (e) { sr = { ok: false, error: String((e && e.message) || e) }; }
      if (sr && sr.ok) return { ok: true, via: "stopPlugin" };
      if (rustLifecycleReady()) { try { await rustLifecycleTerminate(entry, dd); } catch {} }
      if (hasHealth) {
        const h = await healthOk(entry.manifest, { timeoutMs: 700, root: target });
        if (h.ok) return { ok: false, blocked: "health-still-up" };
      }
      try { rmSync(runtimeLockPath(dd, id), { force: true }); } catch {}
      log(dd, "reconcile " + id + " stopOwned via=job-terminate why=" + why);
      return { ok: true, via: "job-terminate" };
    };
    const pm = pauseModeOf(entry);

    if (desired === "paused") {
      if (!alive) {
        await updateEntry(dd, id, (e) => { e.desired = "paused"; e.pausedByUser = true; e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0 }; }).catch(() => {});
        ops({ pluginId: id, action: "kept", reason: "paused-no-process" });
        results.push({ id, action: "kept", reason: "paused-no-process" });
        continue;
      }
      const h = await probe();
      const cls = classifyHealthResult(h);
      const matching = cls.kind === "matching";
      if (pm.native && matching && healthIsPaused(h.body)) {
        const sum = summarizeProbe(entry.manifest, h);
        await updateEntry(dd, id, (e) => {
          e.desired = "paused"; e.pausedByUser = true;
          e.lastHealth = sum.lastHealth; e.lastError = sum.error;
          e.health = { ...sum.health, state: "paused", paused: true, checkedAt: now() };
          e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0, lastError: "" };
        }).catch(() => {});
        const pid = Number((h.body || {}).pid) || Number(lock && lock.pid) || 0;
        ops({ pluginId: id, action: "kept", reason: "native-paused-health-ok", pid });
        results.push({ id, action: "kept", reason: "native-paused-health-ok", pid });
        continue;
      }
      if (matching && !pm.native) {
        const sr = await stopOwned("stop-only-paused", true);
        if (sr.ok) {
          await updateEntry(dd, id, (e) => { e.desired = "paused"; e.pausedByUser = true; e.lastHealth = "stale"; e.health = { ...(e.health || {}), state: "stopped", livenessOk: false, checkedAt: now() }; }).catch(() => {});
          ops({ pluginId: id, action: "stopped", reason: "stop-only-paused", via: sr.via });
          results.push({ id, action: "stopped", reason: "stop-only-paused" });
        } else {
          ops({ pluginId: id, action: "blocked", reason: sr.blocked || "stop-failed" });
          results.push({ id, action: "blocked", reason: sr.blocked || "stop-failed" });
        }
        continue;
      }
      const identityMismatch = cls.kind === "other-root" || cls.kind === "legacy" || cls.kind === "foreign";
      const sr = await stopOwned("paused-not-healthy-paused", true);
      if (sr.ok) {
        if (identityMismatch) {
          await updateEntry(dd, id, (e) => {
            e.desired = "paused"; e.pausedByUser = true;
            e.lastHealth = "error"; e.lastError = "对账：端口健康身份不符，已停止本方实例";
            e.health = { ...(e.health && typeof e.health === "object" ? e.health : {}), state: "unhealthy", livenessOk: false, lastError: "identity-mismatch", checkedAt: now() };
            e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0 };
          }).catch(() => {});
          ops({ pluginId: id, action: "recovered", reason: "paused-identity-mismatch-stopped-failed" });
          results.push({ id, action: "recovered", reason: "paused-identity-mismatch-stopped-failed" });
        } else {
          await updateEntry(dd, id, (e) => {
            e.desired = "paused"; e.pausedByUser = true; e.lastHealth = "stale"; e.lastError = "";
            e.health = { ...(e.health && typeof e.health === "object" ? e.health : {}), state: "stopped", livenessOk: false, checkedAt: now() };
            e.guard = { ...(e.guard || {}), state: "paused", nextAttemptAt: 0 };
          }).catch(() => {});
          ops({ pluginId: id, action: "stopped", reason: "paused-not-healthy-paused" });
          results.push({ id, action: "stopped", reason: "paused-not-healthy-paused" });
        }
      } else {
        ops({ pluginId: id, action: "blocked", reason: sr.blocked || "stop-failed" });
        results.push({ id, action: "blocked", reason: sr.blocked || "stop-failed" });
      }
      continue;
    }

    if (desired === "run") {
      if (reg.enabled === false) { ops({ pluginId: id, action: "blocked", reason: "global-disabled" }); results.push({ id, action: "blocked", reason: "global-disabled" }); continue; }
      if (entry.serviceEnabled === false) { ops({ pluginId: id, action: "blocked", reason: "service-disabled" }); results.push({ id, action: "blocked", reason: "service-disabled" }); continue; }
      const gate = await ensureAdmissionGate(dd, id, entry);
      if (!gate.ok) {
        ops({ pluginId: id, action: "blocked", reason: gate.code, detail: String(gate.error || "").slice(0, 160) });
        results.push({ id, action: "blocked", reason: gate.code });
        continue;
      }
      entry = gate.entry || entry;
      const h = alive ? await probe() : { ok: false, error: "no-process" };
      const cls = alive ? classifyHealthResult(h) : { kind: "none" };
      if (alive && cls.kind === "matching") {
        if (healthIsPaused(h.body) && nativePauseSupport(entry)) {
          const rr = await resumePlugin(dd, id, { home });
          ops({ pluginId: id, action: rr.ok ? "recovered" : "blocked", reason: rr.ok ? "resume-paused-native" : String(rr.code || "resume-failed"), detail: String(rr.error || "").slice(0, 160) });
          results.push({ id, action: rr.ok ? "recovered" : "blocked", reason: rr.ok ? "resume-paused-native" : String(rr.code || "resume-failed") });
          continue;
        }
        const sum = summarizeProbe(entry.manifest, h);
        await updateEntry(dd, id, (e) => {
          e.desired = "run"; e.pausedByUser = false;
          e.lastHealth = sum.lastHealth; e.lastError = sum.error; e.health = { ...sum.health, checkedAt: now() };
          e.guard = { ...(e.guard || {}), state: "active", attempts: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: Date.now() };
        }).catch(() => {});
        ops({ pluginId: id, action: "kept", reason: "run-healthy", pid: Number((h.body || {}).pid) || Number(lock && lock.pid) || 0 });
        results.push({ id, action: "kept", reason: "run-healthy" });
        continue;
      }
      if (alive && (cls.kind === "other-root" || cls.kind === "legacy" || cls.kind === "foreign")) {
        const sr = lock && lock.external === true ? { ok: false, blocked: "external-process" } : await stopOwned("identity-mismatch", false);
        await updateEntry(dd, id, (e) => {
          e.lastHealth = "error"; e.lastError = "对账：身份不符，已停止本方进程并置 failed";
          e.health = { ...(e.health && typeof e.health === "object" ? e.health : {}), state: "unhealthy", livenessOk: false, lastError: "identity-mismatch", checkedAt: now() };
          e.guard = { ...(e.guard || {}), state: "failed", attempts: 3, nextAttemptAt: 0, lastError: "identity-mismatch" };
        }).catch(() => {});
        ops({ pluginId: id, action: "blocked", reason: "identity-mismatch-failed", stop: sr.ok ? (sr.via || "stopped") : (sr.blocked || "stop-failed") });
        results.push({ id, action: "blocked", reason: "identity-mismatch-failed" });
        continue;
      }
      if (alive && lock && lock.external === true) {
        ops({ pluginId: id, action: "blocked", reason: "external-process" });
        results.push({ id, action: "blocked", reason: "external-process" });
        continue;
      }
      if (alive) await stopOwned("run-unhealthy-before-start", false);
      try { rmSync(runtimeLockPath(dd, id), { force: true }); } catch {}
      const st = await startPluginImpl(dd, id, { home, resume: true, recovered: true, probeTimeoutMs: Math.max(1000, Math.min(15000, Number(options.startTimeoutMs) || 8000)) });
      if (st && st.ok) {
        const latestAd = readRegistry(dd).plugins[id];
        const keepLegacy = !!(latestAd && latestAd.admission && latestAd.admission.state === "legacy_degraded");
        if (!keepLegacy) await attachAdmission(dd, id, "recovered");
        await updateEntry(dd, id, (e) => { e.desired = "run"; e.pausedByUser = false; e.guard = { ...(e.guard || {}), state: "active", attempts: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: Date.now() }; }).catch(() => {});
        ops({ pluginId: id, action: "recovered", reason: "started-via-gate", pid: Number(st.pid || 0) });
        results.push({ id, action: "recovered", reason: "started-via-gate", pid: Number(st.pid || 0) });
      } else {
        const why = String((st && (st.code || st.error)) || "start-failed").slice(0, 120);
        ops({ pluginId: id, action: "blocked", reason: why });
        results.push({ id, action: "blocked", reason: why });
      }
      continue;
    }

    if (desired === "stopped") {
      if (!alive) { results.push({ id, action: "kept", reason: "stopped-no-process" }); continue; }
      const sr = await stopOwned("desired-stopped", false);
      ops({ pluginId: id, action: sr.ok ? "stopped" : "blocked", reason: sr.ok ? "desired-stopped" : (sr.blocked || "stop-failed") });
      results.push({ id, action: sr.ok ? "stopped" : "blocked", reason: sr.ok ? "desired-stopped" : (sr.blocked || "stop-failed") });
      continue;
    }

    results.push({ id, action: "skip", reason: "unknown-desired" });
  }
  return { ok: true, checked: results.length, results, at: now() };
}

export function startGuardian(dataDir, options = {}) {
  if (options.enabled === false) return () => {};
  const intervalMs = Math.max(1000, Number(options.intervalMs) || 15000);
  let stopped = false;
  let busy = false;
  const timer = setInterval(async () => {
    if (stopped || busy) return;
    busy = true;
    try { await guardianTick(dataDir, { ...options, timeoutMs: Math.max(100, Math.min(15000, Number(options.timeoutMs) || PROBE_TIMEOUT_MS)) }); } catch {}
    finally { busy = false; }
  }, intervalMs);
  if (timer && typeof timer.unref === "function") timer.unref();
  return () => { stopped = true; try { clearInterval(timer); } catch {} };
}

export function listPlugins(dataDir, options = {}) {
  const reg = readRegistry(dataDir);
  const home = options.home || homedir();
  const items = Object.values(reg.plugins).map((p) => {
    const agents = {};
    for (const a of HOSTS) {
      const st = hostStatus(home, a, p.id);
      const rec = p.agents && p.agents[a] || {};
      agents[a] = { ...st, enabled: !!rec.enabled, transport: rec.transport || st.transport || "", configPath: rec.configPath || st.configPath || "", status: rec.status || (st.installed ? "installed" : "not-installed"), error: rec.error || st.error || "" };
    }
    const lock = readRunLock(dataDir, p.id);
    const lockRunning = isRunning(p, lock);
    const pausedIntent = p.pausedByUser === true || p.desired === "paused";
    const pauseMeta = pauseModeOf(p);
    const serviceEnabled = p.serviceEnabled !== undefined ? p.serviceEnabled === true : p.autostart === true;
    const externalUnmanaged = p.externalUnmanaged === true && !lockRunning && (serviceEnabled === false || p.pausedByUser === true);
    const running = lockRunning || externalUnmanaged;
    const integrity = verifyHashes(p);
    const st = pluginState({ ...p, integrity }, { running: lockRunning, lock });
    let state = st.state;
    let pill = st.pill;
    if (externalUnmanaged) {
      state = "external-unmanaged";
      pill = "手动运行（不受保护）";
    }
    if (lockRunning && pausedIntent && !externalUnmanaged) {
      // R2：已暂停（native 进程保留 / stop-only 已停）；单按钮应由前端显示「恢复」。
      state = "paused";
      pill = pauseMeta.native ? "已暂停（native，进程保留）" : "已暂停";
    }
    const lockPid = lock && Number(lock.pid) || 0;
    const rawHealth = p.health && typeof p.health === "object" ? p.health : {};
    const fallbackHealthState = p.lastHealth === "healthy" ? "healthy"
      : (p.lastHealth === "degraded" ? "degraded"
      : (p.lastHealth === "tampered" || !integrity.ok ? "tampered"
      : (p.lastHealth === "stale" && !running ? "stopped"
      : (p.lastHealth === "error" ? "unhealthy" : "unknown"))));
    const healthState = !integrity.ok ? "tampered" : externalUnmanaged ? "healthy" : (rawHealth.state || (p.lastHealth === "healthy" ? "healthy" : fallbackHealthState));
    const health = {
      state: healthState,
      paused: healthState === "paused",
      livenessOk: rawHealth.livenessOk !== undefined ? rawHealth.livenessOk === true : (healthState === "healthy" || healthState === "degraded" || healthState === "paused"),
      ready: rawHealth.ready === true,
      version: String(rawHealth.version || p.version || ""),
      pid: Number(rawHealth.pid) || lockPid,
      port: Number(rawHealth.port) || 0,
      root: String(rawHealth.root || p.sourceDir || ""),
      scheduler: rawHealth.scheduler && typeof rawHealth.scheduler === "object" ? {
        running: rawHealth.scheduler.running === true,
        intervalMs: Number(rawHealth.scheduler.intervalMs) || 0,
        heartbeatAt: rawHealth.scheduler.heartbeatAt || "",
        lastTickAt: rawHealth.scheduler.lastTickAt || rawHealth.scheduler.heartbeatAt || "",
        queueDepth: Number(rawHealth.scheduler.queueDepth) || 0,
        activeTasks: Number(rawHealth.scheduler.activeTasks) || 0,
        lastError: String(rawHealth.scheduler.lastError || ""),
      } : null,
      logBytes: rawHealth.logBytes && typeof rawHealth.logBytes === "object" ? {
        agentAudit: Number(rawHealth.logBytes.agentAudit) || 0,
        scheduler: Number(rawHealth.logBytes.scheduler) || 0,
        total: Number(rawHealth.logBytes.total) || 0,
      } : null,
      checkedAt: rawHealth.checkedAt || p.lastStartAt || "",
      lastError: String(rawHealth.lastError || (healthState === "unhealthy" || healthState === "degraded" || healthState === "tampered" ? p.lastError || "" : "")),
    };
    const preseedPath = join(p.sourceDir || "", ".preseed.json");
    let preseed = { present: false };
    if (p.sourceDir && existsSync(preseedPath)) {
      const mk = readJson(preseedPath) || {};
      preseed = { present: true, reservedFor: String(mk.reservedFor || ""), pluginId: String(mk.pluginId || ""), version: String(mk.version || ""), valid: Number(mk.schema) === 1 && mk.reservedFor === "agent-local-memory" && String(mk.pluginId || "") === String(p.id) };
    }
    return {
      id: p.id,
      name: p.manifest && p.manifest.name || p.name || p.id,
      displayName: p.displayName || p.manifest && p.manifest.name || p.name || p.id,
      description: p.description || "",
      version: p.version || "",
      transport: p.manifest && p.manifest.transport || "",
      url: p.manifest && p.manifest.url || "",
      sourceDir: p.sourceDir || "",
      managed: p.managed === true,
      autostart: p.autostart === true,
      running,
      state,
      pill,
      orphan: st.orphan,
      unsupportedStop: st.unsupportedStop,
      stopSupported: st.stopSupported,
      startSupported: st.startSupported,
      lastHealth: p.lastHealth || "unknown",
      lastError: p.lastError || "",
      lastStartAt: p.lastStartAt || "",
      integrity,
      agents,
      skill: p.skill || null,
      installedAt: p.installedAt || "",
      source: p.source || null,
      sourceHash: p.sourceHash || "",
      sourceArchive: p.sourceArchive || "",
      serviceEnabled,
      pausedByUser: p.pausedByUser === true,
      paused: pausedIntent,
      desired: String(p.desired || ""),
      pauseMode: pauseMeta.mode,
      pauseLevel: pauseMeta.level,
      admissionState: p.admission && typeof p.admission === "object" ? String(p.admission.state || "") : "",
      needsRevalidate: p.needsRevalidate === true,
      integrationSuspended: p.integrationSuspended === true,
      legacyUnverified: p.legacyUnverified === true,
      legacyDegraded: !!(p.admission && p.admission.state === "legacy_degraded"),
      externalUnmanaged,
      runtimePaths: Array.isArray(p.runtimePaths) ? p.runtimePaths : runtimePathsFor(p.manifest || {}, p.id),
      rollback: p.rollback || null,
      guard: p.guard || { state: serviceEnabled ? "active" : "off", attempts: 0, lastAttemptAt: 0, nextAttemptAt: 0, lastError: "", lastSuccessAt: 0 },
      health,
      preseed,
      adoptedFromPreseed: p.adoptedFromPreseed === true,
      adoptedFromUnmarked: p.adoptedFromUnmarked === true,
      opId: p.opId || "",
    };
  });
  return { ok: true, enabled: reg.enabled !== false, refreshedAt: reg.refreshedAt || "", items, total: items.length };
}

function applyAgentsLocked(home, entry, agents, results) {
  for (const agent of HOSTS) {
    if (!Object.prototype.hasOwnProperty.call(agents, agent)) continue;
    const want = !!agents[agent];
    const cur = entry.agents[agent] || {};
    if (want === !!cur.enabled) {
      results[agent] = { ok: true, unchanged: true, enabled: want };
      continue;
    }
    if (want) {
      const r = enableHost(home, agent, { ...entry, sourceDir: entry.sourceDir });
      entry.agents[agent] = { enabled: r.ok, transport: r.transport || "", configPath: r.configPath || "", status: r.status || (r.ok ? "enabled" : "error"), error: r.error || "", written: r.written || null, original: r.original || null, backup: r.backup || "" };
      results[agent] = r;
    } else {
      const r = disableHost(home, agent, entry, cur.written || null, cur.original || null);
      if (r.ok) entry.agents[agent] = { enabled: false, transport: cur.transport || "", configPath: r.configPath || cur.configPath || "", status: "disabled", backup: r.backup || "" };
      results[agent] = r;
    }
  }
}

export async function setAgents(dataDir, id, agents, options = {}) {
  const home = options.home || homedir();
  return withRegistryLock(dataDir, async () => {
    const reg = readRegistry(dataDir);
    const entry = reg.plugins[id];
    if (!entry) return { ok: false, error: "未安装插件 " + id };
    const results = {};
    applyAgentsLocked(home, entry, agents || {}, results);
    writeRegistry(dataDir, reg);
    return { ok: true, id, results, agents: entry.agents };
  });
}

export async function setAutostart(dataDir, id, enabled) {
  const want = enabled === true;
  return updateEntry(dataDir, id, (e) => {
    e.autostart = want;
    e.serviceEnabled = want;
    if (want) {
      e.pausedByUser = false;
      e.guard = { ...(e.guard || {}), state: "pending", attempts: 0, nextAttemptAt: 0, lastError: "" };
    } else {
      e.guard = { ...(e.guard || {}), state: "off", nextAttemptAt: 0 };
    }
  }).then((r) => r.ok ? { ok: true, id, autostart: want, serviceEnabled: want } : r);
}

export async function setGlobalEnabled(dataDir, enabled) {
  const want = enabled !== false;
  const committed = await commitRegistry(dataDir, (reg) => {
    reg.enabled = want;
    return { ok: true, enabled: want };
  });
  if (!committed.ok) return committed;
  const reg = readRegistry(dataDir);
  const stopped = [];
  const started = [];
  if (!want) {
    for (const p of Object.values(reg.plugins || {}).filter(Boolean)) {
      const lock = readRunLock(dataDir, p.id);
      if (isRunning(p, lock) && stopSupportedOf(p)) {
        const r = await stopPlugin(dataDir, p.id, { pause: false, internal: true, force: false });
        if (r.ok) stopped.push(p.id);
      }
    }
    return { ...committed, stopped };
  }
  const ids = Object.values(reg.plugins || {}).filter((p) => p && p.serviceEnabled === true && p.pausedByUser !== true).map((p) => p.id);
  for (const id of ids) {
    try {
      const r = await startPlugin(dataDir, id, { restart: false });
      if (r.ok) started.push(id);
    } catch {}
  }
  return { ...committed, started };
}

export async function autostartPlugins(dataDir, options = {}) {
  const reg = readRegistry(dataDir);
  if (reg.enabled === false) return { ok: true, skipped: "global-disabled", started: [] };
  const ids = Object.values(reg.plugins || {})
    .filter((p) => p && p.pausedByUser !== true && (p.serviceEnabled === true || (p.serviceEnabled === undefined && p.autostart === true)))
    .map((p) => p.id);
  if (!ids.length) return { ok: true, started: [] };
  const started = [];
  await Promise.allSettled(ids.map(async (id) => {
    const r = await startPlugin(dataDir, id, { force: false });
    if (r.ok) started.push(id);
  }));
  return { ok: true, started };
}

export async function uninstallPlugin(dataDir, id, options = {}) {
  if (isElevated() && options.allowElevated !== true) return { ok: false, elevated: true, error: "拒绝在提权会话卸载 MCP 插件；请用普通用户启动 GUI/CLI" };
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, error: "未安装插件 " + id };
  const lock = readRunLock(dataDir, id);
  const running = isRunning(entry, lock);
  if (running && stopSupportedOf(entry)) {
    const st = await stopPlugin(dataDir, id, { ...options, pause: false, internal: true, force: true });
    if (!st.ok) {
      const fk = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 3000, scanWild: true });
      if (!fk.ok) return { ok: false, running: true, error: "插件仍在运行，强制停止失败：" + (st.error || "") + " / " + fk.remaining.join(","), remaining: fk.remaining };
    }
  }
  // 1.6.0 修复轮 F10（P0）：无论锁/状态如何，卸载前强制清理该插件全部进程（含 native 暂停保留进程与野进程），确认无存活后才归档/移除注册。
  const fkAll = await forceKillPluginProcesses(dataDir, id, entry, { timeoutMs: 3000, scanWild: true });
  if (!fkAll.ok) return { ok: false, running: true, error: "卸载前仍有进程存活，拒绝删除：" + fkAll.remaining.join(","), remaining: fkAll.remaining };
  if (lock && lock.external === true && !(Number(lock.pid) > 0)) {
    return { ok: false, running: true, unsupportedStop: true, error: "外部实例运行中（无 pid 可强制停止），请先手动停止后刷新再卸载" };
  }
  if (entry.manifest && entry.manifest.health && entry.manifest.health.url) {
    const hAfter = await healthOk(entry.manifest, { timeoutMs: 600, root: entry.sourceDir });
    if (hAfter.ok) return { ok: false, running: true, error: "卸载前 health 仍可访问（进程未停止），拒绝删除" };
  }
  const home = options.home || homedir();
  if (!options.keepSkill && entry.skill && entry.skill.name) {
    try { retireSkill(dataDir, entry.skill.name); } catch {}
  }
  for (const agent of HOSTS) {
    try { disableHost(home, agent, { ...entry, sourceDir: entry.sourceDir }, entry.agents && entry.agents[agent] && entry.agents[agent].written || null, entry.agents && entry.agents[agent] && entry.agents[agent].original || null); } catch {}
  }
  let archived = "";
  const opId = options.opId || makeOpId();
  if (entry.managed && existsSync(entry.sourceDir)) {
    const archive = join(pluginsRoot(dataDir), "_archive", id + "-" + opId);
    mkdirSync(dirname(archive), { recursive: true });
    renameSync(entry.sourceDir, archive);
    archived = archive;
  }
  const del = await withRegistryLock(dataDir, async () => {
    const fresh = readRegistry(dataDir);
    const cur = fresh.plugins[id];
    if (!cur) return { ok: true, missing: true };
    const curLock = readRunLock(dataDir, id);
    if (isRunning(cur, curLock)) return { ok: false, running: true, error: "卸载并发冲突：插件已重新运行，请先停止" };
    delete fresh.plugins[id];
    writeRegistry(dataDir, fresh);
    return { ok: true };
  });
  if (!del.ok) return del;
  log(dataDir, "uninstall " + id + " opId=" + opId + " archived=" + (archived ? "yes" : "no"));
  return { ok: true, id, archived, opId };
}
