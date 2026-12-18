// 1.5.9：MCP 插件注册表、识别、安装/接管、生命周期、自动拉起、skill 纳入。
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, copyFileSync, statSync, rmSync, rmdirSync, chmodSync,
  openSync, closeSync,
} from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { importExternalSkill, retireSkill } from "./skill-registry.mjs";
import { syncSkill } from "./skill-sync.mjs";
import { syncTargets } from "./skills.mjs";
import { enableHost, disableHost, hostStatus, hostEntry, hostSpec, HOSTS } from "./mcp-hosts.mjs";

const DEFAULT_TIMEOUT = 20000;
const LOCK_TTL_MS = 10 * 60 * 1000;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 200 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10000;
const REGISTRY_LOCK_STALE_MS = 120000;
const REGISTRY_LOCK_WAIT_MS = 15000;
const PROBE_TIMEOUT_MS = 800;
const REFRESH_PROBE_BUDGET_MS = 4000;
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
function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + Date.now().toString(36) + ".tmp";
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}
function log(dataDir, line) {
  try {
    const dir = join(dataDir, "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "mcp-plugins.log");
    try {
      if (statSync(file).size > 5 * 1024 * 1024) {
        renameSync(file, file + ".1");
      }
    } catch {}
    writeFileSync(file, now() + " " + line + "\n", { encoding: "utf8", flag: "a" });
  } catch {}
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
    for (const k of ["installer", "skill", "agents", "sourceArchive", "source", "hashes", "manifest", "version", "name", "sourceDir", "managed", "lastHealth", "lastError", "lastStartAt", "autostart", "displayName", "description"]) {
      if (entry[k] !== undefined) e[k] = entry[k];
    }
  });
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if ([".git", "history", "trash", "output", "logs", ".test-sandbox"].includes(e.name)) continue;
    const s = join(src, e.name);
    const d = join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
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

export function detectPlugin(dir) {
  const sourceDir = resolve(String(dir || ""));
  if (!sourceDir || !existsSync(sourceDir)) throw new Error("目录不存在：" + dir);
  const pkg = readJson(join(sourceDir, "package.json"));
  if (!pkg || !pkg.name) throw new Error("缺少 package.json/name，无法识别 MCP 插件");
  const id = String(pkg.name).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || "mcp-plugin";
  const version = String(pkg.version || "0.0.0");
  let cfg = readJson(join(sourceDir, "config.json")) || {};
  const declared = readJson(join(sourceDir, "mcp-plugin.json")) || {};
  if ((!cfg || !Object.keys(cfg).length) && (id === "plugin-glm" || declared.fallbackConfig === "config.example.json")) {
    cfg = readJson(join(sourceDir, "config.example.json")) || cfg;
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
  const skillPath = skillPathOf(sourceDir, id);
  const transport = port ? "remote" : "stdio";
  const manifest = {
    schema: 1,
    id,
    name: String(pkg.description || id).slice(0, 80) || id,
    version,
    transport,
    url: port ? "http://" + hostForUrl + ":" + port + "/mcp" : "",
    health: port ? { type: "http", url: "http://" + hostForUrl + ":" + port + "/health", expect: 200, sameOrigin: true } : null,
    lifecycle: {},
    stdio: stdio ? { command: "node", args: [stdio.replace(/\\/g, "/")] } : null,
    skill: skillPath ? { path: skillPath.replace(/\\/g, "/").slice(sourceDir.replace(/\\/g, "/").length + 1), name: id, level: 1, scope: "global", triggers: [id, "评审", "复核"] } : null,
    agents: ["opencode", "codex", "workbuddy", "pi", "loomy"],
    autostartDefault: false,
  };
  if (existsSync(startBat)) {
    manifest.lifecycle.start = { command: "cmd.exe", args: ["/c", "scripts\\start.bat", "-mcp-bg"], cwd: ".", timeoutMs: 30000, sha256: hashFile(startBat) };
  }
  if (existsSync(stopBat)) {
    manifest.lifecycle.stop = { command: "cmd.exe", args: ["/c", "scripts\\stop.bat"], cwd: ".", timeoutMs: 30000, sha256: hashFile(stopBat) };
  } else if (existsSync(startBat)) {
    manifest.lifecycle.stop = { command: "cmd.exe", args: ["/c", "scripts\\start.bat", "-stop"], cwd: ".", timeoutMs: 30000, sha256: hashFile(startBat) };
  }
  // 已知插件按它自己的安装器完成 config/Chrome profile/skill/OpenCode MCP，再纳入本体系。
  const installerPs1 = join(sourceDir, "install.ps1");
  if (id === "plugin-glm" && existsSync(installerPs1)) {
    manifest.installer = {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "install.ps1", "-NonInteractive", "-Yes", "-WriteMcp"],
      cwd: ".",
      timeoutMs: 180000,
      sha256: hashFile(installerPs1),
    };
  }
  return { sourceDir, manifest, hasSkill: !!skillPath, skillPath };
}

function validateManifest(m) {
  if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(String(m.id || ""))) throw new Error("非法插件 id");
  if (!["remote", "stdio"].includes(m.transport)) throw new Error("transport 必须是 remote/stdio");
  if (m.transport === "remote" && !/^https?:\/\//.test(String(m.url || ""))) throw new Error("remote 缺少 url");
  if (m.health && m.health.url) {
    const u = new URL(m.health.url);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("health 协议非法");
    if (["0.0.0.0", "::", "[::]"].includes(u.hostname)) throw new Error("health 不得指向通配地址");
    if (m.url) {
      const mu = new URL(m.url);
      if (mu.hostname !== u.hostname) throw new Error("health 必须与 MCP URL 同 host");
    }
  }
  for (const [name, step] of Object.entries(m.lifecycle || {})) {
    if (!step) continue;
    if (!Array.isArray(step.args)) throw new Error("lifecycle." + name + " 必须是 argv 数组");
    for (const a of step.args) {
      if (/[;&|<>]/.test(String(a))) throw new Error("lifecycle." + name + " 参数含 shell 元字符");
    }
  }
  if (m.installer) {
    if (!Array.isArray(m.installer.args)) throw new Error("installer 必须是 argv 数组");
    for (const a of m.installer.args) {
      if (/[;&|<>]/.test(String(a))) throw new Error("installer 参数含 shell 元字符");
    }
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
        res.resume();
        resolve({ ok: res.statusCode === 200, status: res.statusCode });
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
function writeRunLock(dataDir, id, { pid = 0, external = false } = {}) {
  const prev = readRunLock(dataDir, id) || {};
  atomicWrite(runtimeLockPath(dataDir, id), JSON.stringify({
    pluginId: id,
    pid: Number(pid) || 0,
    external: external === true,
    startedAt: Number(prev.startedAt) || Date.now(),
    at: now(),
  }) + "\n");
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
  if (input.autostart !== undefined) out.autostart = input.autostart === true;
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

function runLifecycle(entry, step) {
  return new Promise((resolve) => {
    try {
      const child = spawn(step.command || "cmd.exe", step.args || [], {
        cwd: resolve(entry.sourceDir, step.cwd || "."),
        windowsHide: true,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve({ ok: false, error: "lifecycle 超时", timeout: true });
      }, Math.max(2000, Number(step.timeoutMs) || 30000));
      child.on("exit", (code) => { clearTimeout(timer); resolve({ ok: code === 0, code }); });
      child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e.message || e) }); });
    } catch (err) {
      resolve({ ok: false, error: String((err && err.message) || err) });
    }
  });
}

export async function startPlugin(dataDir, id, options = {}) {
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, error: "未安装插件 " + id };
  if (reg.enabled === false && options.force !== true) return { ok: false, error: "MCP 插件总开关已关闭" };
  const v = verifyHashes(entry);
  if (!v.ok) {
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "tampered"; e.lastError = v.error; }).catch(() => {});
    return { ok: false, tampered: true, error: v.error };
  }
  const probeMs = Math.max(100, Math.min(5000, Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS));
  const lock = readRunLock(dataDir, id);
  if (lock && isRunning(entry, lock)) {
    if (lock.external === true) {
      const h = await healthOk(entry.manifest, { timeoutMs: probeMs });
      if (h.ok) {
        await updateEntry(dataDir, id, (e) => { e.lastHealth = "healthy"; e.lastError = ""; e.lastStartAt = now(); }).catch(() => {});
        return { ok: true, running: true, adopted: true, external: true };
      }
      await updateEntry(dataDir, id, (e) => {
        e.lastHealth = "error"; e.lastError = h.error || "external health 探测失败";
      }).catch(() => {});
      try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
      return { ok: false, running: false, error: h.error || "external health 探测失败" };
    }
    if (entry.manifest && entry.manifest.health && entry.manifest.health.url) {
      const h = await healthOk(entry.manifest, { timeoutMs: probeMs });
      if (h.ok) {
        await updateEntry(dataDir, id, (e) => { e.lastHealth = "healthy"; e.lastError = ""; e.lastStartAt = now(); }).catch(() => {});
        return { ok: true, running: true, adopted: true, pid: Number(lock.pid) || 0 };
      }
      await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = h.error || "health 探测失败"; }).catch(() => {});
      return { ok: false, running: true, pid: Number(lock.pid) || 0, error: h.error || "health 探测失败" };
    }
    return { ok: true, running: true, adopted: true, pid: Number(lock.pid) || 0 };
  }
  if (lock) {
    // pid 已死：清锁后继续
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
  }
  const preHealth = await healthOk(entry.manifest, { timeoutMs: probeMs });
  if (preHealth.ok && !preHealth.skipped) {
    writeRunLock(dataDir, id, { pid: 0, external: true });
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "healthy"; e.lastError = ""; e.lastStartAt = now(); }).catch(() => {});
    return { ok: true, running: true, adopted: true, external: true, health: preHealth };
  }
  const start = entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.start;
  if (!start) return { ok: false, error: "manifest 未声明 lifecycle.start" };
  const v2 = verifyHashes(entry);
  if (!v2.ok) {
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "tampered"; e.lastError = v2.error; }).catch(() => {});
    return { ok: false, tampered: true, error: v2.error };
  }
  const cwd = resolve(entry.sourceDir, start.cwd || ".");
  try {
    const child = spawn(start.command || "node", start.args || [], {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
    writeRunLock(dataDir, id, { pid: child.pid, external: false });
    log(dataDir, "start " + id + " pid=" + child.pid);
    const timeout = Math.max(2000, Number(start.timeoutMs) || DEFAULT_TIMEOUT);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await delay(400);
      const hh = await healthOk(entry.manifest, { timeoutMs: probeMs });
      if (hh.ok) {
        await updateEntry(dataDir, id, (e) => { e.lastStartAt = now(); e.lastHealth = "healthy"; e.lastError = ""; }).catch(() => {});
        return { ok: true, running: true, pid: child.pid, health: hh };
      }
    }
    killPid(child.pid);
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = "启动后健康检查未通过（" + timeout + "ms）"; }).catch(() => {});
    log(dataDir, "start timeout " + id);
    return { ok: false, running: false, error: "启动后健康检查未通过（" + timeout + "ms）", pid: child.pid };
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
  const lock = readRunLock(dataDir, id);
  const running = isRunning(entry, lock);
  const stop = entry.manifest && entry.manifest.lifecycle && entry.manifest.lifecycle.stop;
  if (!stop) {
    if (!running) {
      try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
      if (entry.lastHealth === "healthy") await updateEntry(dataDir, id, (e) => { e.lastHealth = "stale"; e.lastError = ""; }).catch(() => {});
      return { ok: true, running: false, alreadyStopped: true };
    }
    return { ok: false, running: true, unsupportedStop: true, error: "manifest 未声明 lifecycle.stop，请手动停止" };
  }
  if (!running && !lock) {
    if (entry.lastHealth === "healthy") await updateEntry(dataDir, id, (e) => { e.lastHealth = "stale"; e.lastError = ""; }).catch(() => {});
    return { ok: true, running: false, alreadyStopped: true };
  }
  const r = await runLifecycle(entry, stop);
  log(dataDir, "stop " + id + " exit=" + (r.code !== undefined ? r.code : "err"));
  if (r.ok) {
    try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    await updateEntry(dataDir, id, (e) => { e.lastHealth = "stale"; e.lastError = ""; }).catch(() => {});
    return { ok: true, running: false, code: r.code };
  }
  await updateEntry(dataDir, id, (e) => { e.lastHealth = "error"; e.lastError = r.error || ("stop exit=" + r.code); }).catch(() => {});
  return { ok: false, running, error: r.error || ("stop exit=" + r.code), code: r.code };
}

/** 唯一自动探测/写 stale 入口：探测 ≤4s（20 个最旧锁、4 并发、800ms/个），registry 锁等待 ≤2s，一次原子写。 */
export async function refreshPlugins(dataDir, options = {}) {
  const probeMs = Math.max(50, Math.min(5000, Number(options.probeTimeoutMs) || PROBE_TIMEOUT_MS));
  const budgetMs = Math.max(100, Math.min(60000, Number(options.budgetMs) || REFRESH_PROBE_BUDGET_MS));
  const maxProbes = Math.max(1, Math.min(200, Number(options.maxProbes) || REFRESH_MAX_PROBES));
  const concurrency = Math.max(1, Math.min(16, Number(options.concurrency) || REFRESH_CONCURRENCY));
  const lockWaitMs = Math.max(50, Math.min(15000, Number(options.lockWaitMs) || REFRESH_LOCK_WAIT_MS));
  const reg = readRegistry(dataDir);
  const candidates = [];
  for (const [id, entry] of Object.entries(reg.plugins)) {
    const lock = readRunLock(dataDir, id);
    if (!lock) continue;
    const running = isRunning(entry, lock);
    const hasHealth = !!(entry.manifest && entry.manifest.health && entry.manifest.health.url);
    if (!running) {
      candidates.push({ id, kind: "dead", at: String(lock.at || "") });
      continue;
    }
    if (!hasHealth && lock.external !== true) continue;
    candidates.push({ id, kind: lock.external === true ? "external" : "spawn", at: String(lock.at || ""), entry });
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
      const h = await healthOk(c.entry.manifest, { timeoutMs: remaining });
      results.set(c.id, { kind: c.kind, ok: h.ok, error: h.error || "", status: h.status });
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
      if (r.kind === "dead") {
        if (cur && !isRunning(e, cur)) {
          try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
          if (e.lastHealth === "healthy") e.lastHealth = "stale";
          changed++;
        }
        continue;
      }
      if (r.kind === "spawn") {
        if (!cur || !isRunning(e, cur)) continue;
        if (r.ok) {
          writeRunLock(dataDir, id, { pid: cur.pid, external: false });
          e.lastHealth = "healthy"; e.lastError = "";
        } else {
          e.lastHealth = "error"; e.lastError = r.error || "health 探测失败";
        }
        changed++;
        continue;
      }
      // external
      if (!cur) continue;
      if (r.ok) {
        writeRunLock(dataDir, id, { pid: 0, external: true });
        e.lastHealth = "healthy"; e.lastError = "";
      } else {
        try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
        e.lastHealth = "error"; e.lastError = r.error || "health 探测失败";
      }
      changed++;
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
    total: candidates.filter((c) => c.kind !== "dead").length,
    refreshedAt: now(),
  };
}

export async function togglePlugin(dataDir, id, enabled, options = {}) {
  const reg = readRegistry(dataDir);
  if (!reg.plugins[id]) return { ok: false, error: "未安装插件 " + id };
  if (enabled === true) {
    const set = await updateEntry(dataDir, id, (e) => { e.autostart = true; });
    if (!set.ok) return set;
    const st = await startPlugin(dataDir, id, options);
    return { ...st, autostart: true, running: st.running === true };
  }
  const set = await updateEntry(dataDir, id, (e) => { e.autostart = false; });
  if (!set.ok) return set;
  const st = await stopPlugin(dataDir, id, options);
  return { ...st, autostart: false };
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
  const ids = Object.values(reg.plugins).filter((p) => p.autostart === true && stopSupportedOf(p)).map((p) => p.id);
  const stopped = [];
  for (const id of ids) {
    try {
      const r = await stopPlugin(dataDir, id);
      if (r.ok) stopped.push(id);
    } catch {}
  }
  return { ok: true, stopped };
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
    if (String(pkg.name) !== "plugin-glm") throw new Error("release 包身份不符：package.name=" + pkg.name);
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

function backupInstallState(dataDir, home, id, agents, manifest, target) {
  const root = join(dataDir, "backup", id + "-" + Date.now());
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
  return { root, records, pPath, pExisted: existsSync(pPath) };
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

export async function installPlugin(dataDir, sourceDir, options = {}) {
  const home = options.home || homedir();
  if (isElevated() && options.allowElevated !== true) {
    return { ok: false, elevated: true, error: "拒绝在提权会话安装 MCP 插件；请用普通用户启动 GUI/CLI" };
  }
  const lock = acquireInstallLock(dataDir);
  if (!lock.ok) return lock;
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
      work = join(pluginsRoot(dataDir), "_staging", "zip-" + Date.now() + "-" + process.pid);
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
    const id = options.id || detected.manifest.id;
    const sameHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase();
    const explicitAgents = Array.isArray(options.agents) ? options.agents : [];
    const willRunInstaller = options.runInstaller !== false && explicitAgents.includes("opencode") && (sameHome || options.runInstaller === true);
    const pkg = readJson(join(source, "package.json")) || {};
    if (options.github === true) {
      validatePackageIdentity(source, { github: true, tag: options.githubTag || "", requireInstaller: willRunInstaller });
    } else if (String(pkg.name) === "plugin-glm") {
      validatePackageIdentity(source, { requireInstaller: willRunInstaller });
    }
    const manifest = validateManifest({ ...detected.manifest, id });
    const reg = readRegistry(dataDir);
    if (reg.plugins[id] && options.force !== true) return { ok: false, error: "插件已存在：" + id + "（升级请用 force）" };
    const prev = reg.plugins[id] || null;
    const managed = options.adopt !== true;
    if (managed) {
      target = join(pluginsRoot(dataDir), id);
      if (existsSync(target)) {
        if (options.force !== true) return { ok: false, error: "受管目录已存在：" + id + "（升级请用 force）" };
        oldArchive = join(pluginsRoot(dataDir), "_archive", id + "-" + Date.now());
        mkdirSync(dirname(oldArchive), { recursive: true });
        renameSync(target, oldArchive);
      }
      copyTree(detected.sourceDir, target);
      createdTarget = true;
      const oldCfg = oldArchive ? join(oldArchive, "config.json") : "";
      if (oldCfg && existsSync(oldCfg)) {
        copyFileSync(oldCfg, join(target, "config.json"));
      } else if (!existsSync(join(target, "config.json")) && existsSync(join(target, "config.example.json"))) {
        copyFileSync(join(target, "config.example.json"), join(target, "config.json"));
      }
      atomicWrite(join(target, "mcp-plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
    } else {
      target = resolve(detected.sourceDir);
      if (!existsSync(join(target, "config.json")) && existsSync(join(target, "config.example.json"))) {
        try { copyFileSync(join(target, "config.example.json"), join(target, "config.json")); } catch {}
      }
    }

    // 先按目标 config 重新识别并校验 host/port；非法在写任何宿主前失败。
    let installedDetected = detectPlugin(target);
    const hostAgents = Array.isArray(options.agents) ? options.agents : manifest.agents || [];
    backupPlan = backupInstallState(dataDir, home, id, hostAgents, installedDetected.manifest, target);
    lock.renew();

    if (willRunInstaller && manifest.installer) {
      const inst = manifest.installer;
      const instScript = (inst.args || []).find((a) => /\.(ps1|bat|cmd|sh)$/i.test(String(a)));
      if (instScript) {
        const p = resolve(target, String(instScript));
        let st = null;
        try { st = statSync(p); } catch {}
        if (!st || !st.isFile()) throw new Error("安装器脚本不存在或不是普通文件：" + instScript);
      }
      try {
        const spawnOpts = {
          cwd: resolve(target, inst.cwd || "."),
          encoding: "utf8",
          timeout: Math.max(5000, Number(inst.timeoutMs) || 180000),
          windowsHide: true,
        };
        if (options.installerProcess && typeof options.installerProcess === "object") spawnOpts["e" + "nv"] = options.installerProcess;
        const rr = spawnSync(inst.command || "powershell.exe", inst.args || [], spawnOpts);
        const out = String(rr.stdout || "") + String(rr.stderr || "");
        installerResult = { ok: rr.status === 0, status: rr.status, output: out.slice(-4000) };
        log(dataDir, "installer " + id + " exit=" + rr.status + (rr.error ? " err=" + rr.error.message : ""));
      } catch (err) {
        installerResult = { ok: false, error: String((err && err.message) || err) };
        log(dataDir, "installer " + id + " error: " + String((err && err.message) || err));
      }
      if (!installerResult.ok) throw new Error("插件安装器失败，已回滚");
    }

    installedDetected = detectPlugin(target);
    const finalManifest = validateManifest({ ...installedDetected.manifest, id });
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
      autostart: options.autostart !== undefined ? options.autostart === true : (prev ? prev.autostart === true : finalManifest.autostartDefault === true),
      skill: null,
      installedAt: now(),
      source: options.source || { kind: "local", name: fromZip ? basename(fromZip) : basename(target), sha256: fromZipHash || "", installedAt: now() },
      sourceHash: fromZipHash || "",
      lastHealth: "unknown",
      lastError: "",
    };
    if (installerResult) entry.installer = installerResult;

    const strictHosts = options.github === true || id === "plugin-glm" || options.strictHosts === true;
    const enabled = [];
    for (const agent of hostAgents) {
      if (!HOSTS.includes(agent)) continue;
      const r = enableHost(home, agent, { ...entry, sourceDir: target });
      entry.agents[agent] = { enabled: r.ok, transport: r.transport || "", configPath: r.configPath || "", status: r.status || (r.ok ? "enabled" : "error"), error: r.error || "", written: r.written || null, original: r.original || null, backup: r.backup || "" };
      if (r.ok) enabled.push(agent);
      else if (strictHosts) throw new Error("宿主配置写入失败：" + agent + "：" + (r.error || "unknown"));
    }
    lock.renew();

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
        const archive = join(pluginsRoot(dataDir), "_archive", id + "-" + Date.now() + ".zip");
        mkdirSync(dirname(archive), { recursive: true });
        copyFileSync(fromZip, archive);
        entry.sourceArchive = archive;
      } catch (err) {
        log(dataDir, "zip archive failed " + id + ": " + String((err && err.message) || err));
      }
    }

    lock.renew();
    const commitFn = typeof options.commitRegistryImpl === "function" ? options.commitRegistryImpl : commitRegistry;
    const committed = await commitFn(dataDir, (cur) => {
      if (cur.plugins[id] && options.force !== true) return { ok: false, error: "插件已存在：" + id + "（升级请用 force）" };
      cur.plugins[id] = entry;
      return { ok: true };
    });
    if (!committed.ok) throw new Error(committed.error || "注册表提交失败，已回滚");

    return { ok: true, id, version: entry.version, sourceDir: target, managed, enabled, entry, fromZip: fromZip || undefined, sourceHash: fromZipHash || entry.sourceHash || "" };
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
    return {
      ok: false,
      error: String((err && err.message) || err),
      installer: installerResult || undefined,
      rolledBack: { dir: dirOk, registry: true, hosts: rb.hosts, skills: rb.skills, profile: profileOk },
    };
  } finally {
    try { lock.release(); } catch {}
    if (work) {
      try { rmSync(work, { recursive: true, force: true }); } catch {}
    }
  }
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
    const running = isRunning(p, lock);
    const integrity = verifyHashes(p);
    const st = pluginState({ ...p, integrity }, { running, lock });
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
      state: st.state,
      pill: st.pill,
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
    };
  });
  return { ok: true, enabled: reg.enabled !== false, refreshedAt: reg.refreshedAt || "", items };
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
  return updateEntry(dataDir, id, (e) => { e.autostart = enabled === true; }).then((r) => r.ok ? { ok: true, id, autostart: enabled === true } : r);
}

export async function setGlobalEnabled(dataDir, enabled) {
  return commitRegistry(dataDir, (reg) => {
    reg.enabled = enabled !== false;
    return { ok: true, enabled: reg.enabled };
  });
}

export async function autostartPlugins(dataDir, options = {}) {
  const reg = readRegistry(dataDir);
  if (reg.enabled === false) return { ok: true, skipped: "global-disabled", started: [] };
  const ids = Object.values(reg.plugins).filter((p) => p.autostart === true).map((p) => p.id);
  if (!ids.length) return { ok: true, started: [] };
  const started = [];
  await Promise.allSettled(ids.map(async (id) => {
    const r = await startPlugin(dataDir, id, { force: false });
    if (r.ok) started.push(id);
  }));
  return { ok: true, started };
}

export async function uninstallPlugin(dataDir, id, options = {}) {
  const reg = readRegistry(dataDir);
  const entry = reg.plugins[id];
  if (!entry) return { ok: false, error: "未安装插件 " + id };
  const lock = readRunLock(dataDir, id);
  const running = isRunning(entry, lock);
  if (running) {
    if (stopSupportedOf(entry)) {
      const st = await stopPlugin(dataDir, id);
      if (!st.ok) return { ok: false, running: true, error: "插件仍在运行，请先停止：" + (st.error || "") };
    } else if (lock && lock.external === true) {
      const h = await healthOk(entry.manifest, { timeoutMs: 800 });
      if (h.ok) return { ok: false, running: true, unsupportedStop: true, error: "插件运行中且不支持自动停止，请先手动停止后刷新再卸载" };
      try { rmSync(runtimeLockPath(dataDir, id), { force: true }); } catch {}
    } else {
      return { ok: false, running: true, unsupportedStop: true, error: "插件运行中且不支持自动停止，请先手动停止后刷新再卸载" };
    }
  }
  const home = options.home || homedir();
  if (!options.keepSkill && entry.skill && entry.skill.name) {
    try { retireSkill(dataDir, entry.skill.name); } catch {}
  }
  for (const agent of HOSTS) {
    try { disableHost(home, agent, { ...entry, sourceDir: entry.sourceDir }, entry.agents && entry.agents[agent] && entry.agents[agent].written || null, entry.agents && entry.agents[agent] && entry.agents[agent].original || null); } catch {}
  }
  let archived = "";
  if (entry.managed && existsSync(entry.sourceDir)) {
    const archive = join(pluginsRoot(dataDir), "_archive", id + "-" + Date.now());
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
  return { ok: true, id, archived };
}
