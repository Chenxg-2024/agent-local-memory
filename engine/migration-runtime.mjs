// Author: Ansel · Chen
// 1.6.0-fixed-r2 M3 T309：迁移运行时机制（版本标记/只读状态/加锁幂等迁移/receipt/后台 worker/启动自检/运行时宿主登记/待重启宿主检测）。
import { readFileSync, writeFileSync, existsSync, mkdirSync, openSync, closeSync, unlinkSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.mjs";
import { longTermTextSha256 } from "./longterm-memory.mjs";
import { resolveDataDir } from "./paths.mjs";

export const MIGRATION_TARGET_VERSION = VERSION;
export const MIGRATION_MARKER_FILE = "migration-target.json";
export const MIGRATION_RECEIPT_FILE = "migration-receipt.json";
export const MIGRATION_LOCK_FILE = "migration.lock";
export const RUNTIME_HOSTS_FILE = "runtime-hosts.json";
export const DEFAULT_LOCK_STALE_MS = 60000;
export const DEFAULT_HEARTBEAT_STALE_MS = 5 * 60 * 1000;

const IN_PROCESS_LOCKS = new Map();

function ddOf(dataDir) {
  return resolveDataDir(dataDir || "");
}
function iso(t) {
  const n = typeof t === "number" ? t : Date.parse(String(t || ""));
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : "";
}
function toMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v > 0 ? v : 0;
  const s = String(v == null ? "" : v).trim();
  if (!s) return 0;
  // Windows PowerShell 5.1 ConvertTo-Json：/Date(1798351481535)/（可能带时区后缀）
  const dm = s.match(/\/Date\((-?\d+)(?:[+-]\d+)?\)\//);
  if (dm) {
    const n = Number(dm[1]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const n = Number(s);
  if (Number.isFinite(n) && n > 0 && !/^\d{4}-/.test(s)) return n;
  const d = Date.parse(s);
  return Number.isFinite(d) ? d : 0;
}
export function parseTimeMs(v) { return toMs(v); }
function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, "utf8");
    const j = JSON.parse(raw);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}
function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
  writeFileSync(tmp, text, "utf8");
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(file); } catch {}
    renameSync(tmp, file);
  }
}
function writeJsonAtomic(file, obj) {
  atomicWrite(file, JSON.stringify(obj, null, 2) + "\n");
}

/** 版本标记：dataDir/migration-target.json 的 migrationTargetVersion 字段（廉价读取，不打开/扫描记忆库）。 */
export function readMigrationMarker(dataDir) {
  const dd = ddOf(dataDir);
  const j = readJsonSafe(join(dd, MIGRATION_MARKER_FILE));
  if (!j) return null;
  const v = String(j.migrationTargetVersion || j.targetVersion || "").trim();
  if (!v) return null;
  return { migrationTargetVersion: v, updatedAt: String(j.updatedAt || ""), receipt: String(j.receipt || ""), raw: j };
}
export function readMigrationTargetVersion(dataDir) {
  const m = readMigrationMarker(dataDir);
  return m ? m.migrationTargetVersion : "";
}
export function readMigrationReceipt(dataDir) {
  return readJsonSafe(join(ddOf(dataDir), MIGRATION_RECEIPT_FILE));
}

/** 读查询接口（只读旧态并提示 pending；不打开 store、不写库、不建任何文件）。 */
export function readMigrationStatus({ dataDir, now = Date.now() } = {}) {
  const dd = ddOf(dataDir);
  const marker = readMigrationMarker(dd);
  const mv = marker ? marker.migrationTargetVersion : "";
  const latest = mv === VERSION;
  return {
    ok: true,
    readOnly: true,
    migrationTargetVersion: mv,
    markerVersion: mv,
    targetVersion: VERSION,
    latest,
    pending: !latest,
    oldState: !latest,
    hint: latest ? "" : "迁移待执行：当前为只读旧态（pending）；请由启动自检/后台迁移 worker/显式 `memory migrate` 加锁幂等补跑，读查询不写库",
    receiptAt: marker && marker.updatedAt ? marker.updatedAt : "",
    checkedAt: iso(now),
  };
}

export function writeMigrationMarker(dataDir, { version = MIGRATION_TARGET_VERSION, at = Date.now(), receipt = "" } = {}) {
  const dd = ddOf(dataDir);
  const marker = { migrationTargetVersion: String(version || MIGRATION_TARGET_VERSION), targetVersion: String(version || MIGRATION_TARGET_VERSION), updatedAt: iso(at), receipt: String(receipt || "") };
  writeJsonAtomic(join(dd, MIGRATION_MARKER_FILE), marker);
  return marker;
}

export function writeMigrationReceipt(dataDir, receipt = {}) {
  const dd = ddOf(dataDir);
  const payload = {
    ok: receipt.ok !== false,
    action: "migrate",
    migrationTargetVersion: String(receipt.migrationTargetVersion || MIGRATION_TARGET_VERSION),
    reason: String(receipt.reason || ""),
    pid: Number(receipt.pid) || process.pid,
    at: iso(receipt.at || Date.now()),
    result: receipt.result && typeof receipt.result === "object" ? receipt.result : {},
    ...(receipt.error ? { error: String(receipt.error).slice(0, 500) } : {}),
  };
  const sha = longTermTextSha256(JSON.stringify(payload));
  const full = { ...payload, receiptSha256: sha };
  writeJsonAtomic(join(dd, MIGRATION_RECEIPT_FILE), full);
  return { path: join(dd, MIGRATION_RECEIPT_FILE), receipt: full, receiptSha256: sha };
}

/** 跨进程文件锁 + 进程内互斥：同一 dataDir 同时只允许一个迁移执行者；陈旧锁可接管。 */
export function acquireMigrationLock(dataDir, { now = Date.now(), pid = process.pid, staleMs = DEFAULT_LOCK_STALE_MS } = {}) {
  const dd = ddOf(dataDir);
  if (IN_PROCESS_LOCKS.has(dd)) return { acquired: false, holder: { inProcess: true, pid: IN_PROCESS_LOCKS.get(dd) || pid, at: now }, reason: "in-process-lock" };
  mkdirSync(dd, { recursive: true });
  const lockPath = join(dd, MIGRATION_LOCK_FILE);
  const token = "ml-" + pid + "-" + now + "-" + Math.floor(Math.random() * 1e6);
  const tryCreate = () => {
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, JSON.stringify({ pid, token, at: now, atIso: iso(now) }) + "\n", "utf8");
    } finally {
      closeSync(fd);
    }
  };
  try {
    tryCreate();
  } catch (e) {
    if (!e || e.code !== "EEXIST") return { acquired: false, holder: { error: String(e && e.message || e) }, reason: "lock-error" };
    const holder = readJsonSafe(lockPath);
    const at = holder && Number(holder.at) ? Number(holder.at) : 0;
    const stale = !holder || !at || now - at > staleMs;
    if (!stale) return { acquired: false, holder: holder || { at: 0 }, reason: "lock-held" };
    // P2-2：接管前把陈旧锁原子 rename 到唯一临时名并核对 token，避免误删别人刚拿到的新鲜锁。
    const stalePath = lockPath + ".stale-" + pid + "-" + Math.floor(Math.random() * 1e6);
    try { renameSync(lockPath, stalePath); } catch { /* 可能已被其他进程带走；直接尝试重建 */ }
    let moved = null;
    try { moved = readJsonSafe(stalePath); } catch {}
    if (holder && moved && String(moved.token || "") !== String(holder.token || "")) {
      try { if (!existsSync(lockPath)) renameSync(stalePath, lockPath); } catch {}
      return { acquired: false, holder: moved, reason: "lock-race" };
    }
    try { unlinkSync(stalePath); } catch {}
    try {
      tryCreate();
    } catch (e2) {
      return { acquired: false, holder: readJsonSafe(lockPath) || { error: String(e2 && e2.message || e2) }, reason: "lock-race" };
    }
  }
  IN_PROCESS_LOCKS.set(dd, pid);
  const release = () => {
    try {
      const cur = readJsonSafe(lockPath);
      if (cur && cur.token === token) {
        try { unlinkSync(lockPath); } catch {}
      }
    } catch {}
    if (IN_PROCESS_LOCKS.get(dd) === pid) IN_PROCESS_LOCKS.delete(dd);
    return true;
  };
  const renew = (at = Date.now()) => {
    try {
      const cur = readJsonSafe(lockPath);
      if (!cur || cur.token !== token) return false;
      atomicWrite(lockPath, JSON.stringify({ pid, token, at, atIso: iso(at) }) + "\n");
      return true;
    } catch { return false; }
  };
  return { acquired: true, path: lockPath, token, release, renew };
}

/** 显式/加锁幂等迁移：标记最新时零写直接跳过；仅 apply 才加锁执行 mem.migrate 并写 receipt + 版本标记。 */
export async function runMigrationRuntime({ dataDir, projectDir, apply = true, force = false, reason = "explicit", now = Date.now(), lockStaleMs = DEFAULT_LOCK_STALE_MS, migrateImpl } = {}) {
  const dd = ddOf(dataDir);
  const startedAt = Date.now();
  const marker0 = readMigrationMarker(dd);
  if (!force && marker0 && marker0.migrationTargetVersion === VERSION) {
    return { ok: true, skipped: true, reason: "up-to-date", wrote: false, pending: false, latest: true, migrationTargetVersion: VERSION, dataDir: dd, elapsedMs: Date.now() - startedAt };
  }
  if (!apply) {
    const st = readMigrationStatus({ dataDir: dd, now });
    return { ok: true, skipped: true, dryRun: true, wrote: false, reason: "dry-run", ...st, dataDir: dd, elapsedMs: Date.now() - startedAt };
  }
  let lock;
  try {
    lock = acquireMigrationLock(dd, { now: Date.now(), staleMs: lockStaleMs });
  } catch (e) {
    return { ok: false, ran: false, wrote: false, error: String((e && e.message) || e), reason, migrationTargetVersion: readMigrationTargetVersion(dd), dataDir: dd, elapsedMs: Date.now() - startedAt };
  }
  if (!lock.acquired) {
    const marker1 = readMigrationMarker(dd);
    return { ok: true, skipped: true, reason: lock.reason || "lock-held", wrote: false, holder: lock.holder || null, pending: !(marker1 && marker1.migrationTargetVersion === VERSION), latest: !!(marker1 && marker1.migrationTargetVersion === VERSION), migrationTargetVersion: marker1 ? marker1.migrationTargetVersion : "", dataDir: dd, elapsedMs: Date.now() - startedAt };
  }
  // P2-2：迁移执行期间定期续期锁（阈值 1/3，至少 200ms、至多 20s），大库长迁移不被误判陈旧接管。
  const renewEvery = Math.max(200, Math.min(20000, Math.floor(lockStaleMs / 3)));
  const renewTimer = setInterval(() => { try { lock.renew(Date.now()); } catch {} }, renewEvery);
  if (renewTimer && typeof renewTimer.unref === "function") renewTimer.unref();
  try {
    const marker1 = readMigrationMarker(dd);
    if (!force && marker1 && marker1.migrationTargetVersion === VERSION) {
      return { ok: true, skipped: true, reason: "up-to-date", wrote: false, pending: false, latest: true, migrationTargetVersion: VERSION, dataDir: dd, elapsedMs: Date.now() - startedAt };
    }
    let result;
    if (typeof migrateImpl === "function") {
      result = await migrateImpl({ dataDir: dd, projectDir: projectDir || dd, reason, lock });
    } else {
      const { openMemory } = await import("./memory-engine.mjs");
      const mem = openMemory({ projectDir: projectDir || dd, dataDir: dd });
      result = await mem.migrate();
      try { if (typeof mem.flush === "function") mem.flush(); } catch {}
    }
    const at = Date.now();
    const counts = { skipped: result && result.skipped === true, renamed: Number(result && result.renamed) || 0, versioned: Number(result && result.versioned) || 0, normalized: Number(result && result.normalized) || 0 };
    const written = writeMigrationReceipt(dd, { ok: true, reason, pid: process.pid, at, migrationTargetVersion: VERSION, result: counts });
    writeMigrationMarker(dd, { version: VERSION, at, receipt: written.receiptSha256 });
    return { ok: true, ran: true, wrote: true, skipped: false, latest: true, pending: false, migrationTargetVersion: VERSION, reason, result: counts, receipt: written.receiptSha256, receiptPath: written.path, dataDir: dd, elapsedMs: Date.now() - startedAt };
  } catch (e) {
    try { writeMigrationReceipt(dd, { ok: false, reason, pid: process.pid, at: Date.now(), migrationTargetVersion: VERSION, result: {}, error: String((e && e.message) || e) }); } catch {}
    return { ok: false, ran: false, wrote: false, error: String((e && e.message) || e), reason, migrationTargetVersion: readMigrationTargetVersion(dd), dataDir: dd, elapsedMs: Date.now() - startedAt };
  } finally {
    clearInterval(renewTimer);
    lock.release();
  }
}

/** 后台迁移 worker（子进程异步加锁执行，不阻塞调用线程）；标记最新时零写不派生。 */
export function startBackgroundMigration({ dataDir, projectDir, reason = "startup-hook", force = false, wait = true, agent = "" } = {}) {
  const dd = ddOf(dataDir);
  const st = readMigrationStatus({ dataDir: dd });
  if (!force && st.latest) return { ok: true, skipped: true, started: false, reason: "up-to-date", wrote: false, latest: true, migrationTargetVersion: VERSION };
  const workerFile = fileURLToPath(new URL("./migrate-worker.mjs", import.meta.url));
  const inferredAgent = agent || (/opencode|startup-hook|plugin/i.test(String(reason)) ? "opencode" : /cli/i.test(String(reason)) ? "cli" : "gui");
  const args = [workerFile, "--migration-runtime", "--data-dir", dd, "--project", projectDir || dd, "--reason", String(reason || "startup-hook"), "--agent", inferredAgent, ...(force ? ["--force"] : [])];
  let child;
  try {
    child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (e) {
    try { writeMigrationReceipt(dd, { ok: false, reason, pid: process.pid, at: Date.now(), migrationTargetVersion: VERSION, result: {}, error: String((e && e.message) || e) }); } catch {}
    return { ok: false, started: false, error: String((e && e.message) || e), reason, wrote: false };
  }
  let out = "";
  let err = "";
  try { if (child.stdout) child.stdout.on("data", (d) => { if (out.length < 16384) out += String(d); }); } catch {}
  try { if (child.stderr) child.stderr.on("data", (d) => { if (err.length < 4096) err += String(d); }); } catch {}
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || "null"); } catch {}
      resolve(parsed && typeof parsed === "object" ? { ...parsed, exitCode: code === null ? -1 : Number(code), signal: signal || null, stderr: err.slice(0, 500) } : { ok: code === 0, exitCode: code === null ? -1 : Number(code), signal: signal || null, raw: out.trim().slice(0, 500), stderr: err.slice(0, 500) });
    };
    child.on("close", finish);
    child.on("error", (e) => {
      err = String((e && e.message) || e);
      // P3-4：wait:false 时无人等待 done，spawn 错误也写失败 receipt，避免静默丢失。
      try { writeMigrationReceipt(dd, { ok: false, reason, pid: process.pid, at: Date.now(), migrationTargetVersion: VERSION, result: {}, error: "spawn-error: " + err.slice(0, 300) }); } catch {}
      finish(-1, null);
    });
  });
  if (wait === false && typeof child.unref === "function") {
    try { child.unref(); } catch {}
  }
  return { ok: true, started: true, pid: Number(child.pid) || 0, reason, force, done, wait };
}
export function startupSelfCheckMigration(opts = {}) {
  return startBackgroundMigration({ ...opts, reason: opts.reason || "startup-hook" });
}

/** 运行时宿主登记 dataDir/runtime-hosts.json + heartbeat（新版本启动时调用）。 */
export function listRuntimeHosts(dataDir) {
  const j = readJsonSafe(join(ddOf(dataDir), RUNTIME_HOSTS_FILE));
  if (!j) return [];
  const arr = Array.isArray(j) ? j : Array.isArray(j.hosts) ? j.hosts : [];
  return arr.filter((x) => x && typeof x === "object" && Number(x.pid) > 0);
}
// P3-2：runtime-hosts.json 读改写加轻量文件锁（.runtime-hosts.lock，2s 陈旧可接管），降低并发登记/touch 丢条目概率。
function updateRuntimeHostsFile(dataDir, mutate) {
  const dd = ddOf(dataDir);
  const lockPath = join(dd, ".runtime-hosts.lock");
  mkdirSync(dd, { recursive: true });
  let fd = null;
  const deadline = Date.now() + 1500;
  while (fd === null) {
    try { fd = openSync(lockPath, "wx"); }
    catch (e) {
      if (!e || e.code !== "EEXIST") break;
      let holder = null;
      try { holder = JSON.parse(readFileSync(lockPath, "utf8")); } catch {}
      const at = holder && Number(holder.at) ? Number(holder.at) : 0;
      if (!at || Date.now() - at > 2000) { try { unlinkSync(lockPath); } catch {} continue; }
      if (Date.now() > deadline) break;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch {}
    }
  }
  try {
    const hosts = listRuntimeHosts(dd);
    const out = mutate(hosts);
    const next = Array.isArray(out) ? out : hosts;
    atomicWrite(join(dd, RUNTIME_HOSTS_FILE), JSON.stringify({ version: 1, updatedAt: iso(Date.now()), hosts: next.slice(-100) }, null, 2) + "\n");
    return next.slice(-100);
  } finally {
    try { if (fd !== null) closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}
export function registerRuntimeHost({ dataDir, host = "unknown", version = VERSION, pid = process.pid, startedAt = Date.now(), heartbeatAt = Date.now(), commandLine = "", pluginPath = "" } = {}) {
  const dd = ddOf(dataDir);
  const now = Date.now();
  const entry = { host: String(host || "unknown").slice(0, 64), pid: Number(pid) || process.pid, version: String(version || VERSION).slice(0, 64), startedAt: iso(startedAt), heartbeatAt: iso(heartbeatAt), updatedAt: iso(now), commandLine: String(commandLine || "").slice(0, 300), pluginPath: String(pluginPath || "").slice(0, 300) };
  const next = updateRuntimeHostsFile(dd, (hosts) => {
    const filtered = hosts.filter((h) => !(Number(h.pid) === entry.pid && String(h.host || "") === entry.host));
    filtered.push(entry);
    return filtered;
  });
  return { ok: true, entry, path: join(dd, RUNTIME_HOSTS_FILE), count: next.length };
}
export function touchRuntimeHost({ dataDir, host = "", pid = process.pid, heartbeatAt = Date.now(), version = "" } = {}) {
  const dd = ddOf(dataDir);
  const entryRef = { value: null, created: false };
  updateRuntimeHostsFile(dd, (hosts) => {
    const idx = hosts.findIndex((h) => Number(h.pid) === Number(pid) && (!host || String(h.host || "") === String(host)));
    if (idx < 0) {
      entryRef.value = { host: String(host || "unknown").slice(0, 64), pid: Number(pid) || process.pid, version: String(version || VERSION).slice(0, 64), startedAt: iso(heartbeatAt), heartbeatAt: iso(heartbeatAt), updatedAt: iso(Date.now()), commandLine: "", pluginPath: "" };
      entryRef.created = true;
      return [...hosts, entryRef.value];
    }
    const prev = hosts[idx];
    const next = { ...prev, heartbeatAt: iso(heartbeatAt), updatedAt: iso(Date.now()), ...(version ? { version: String(version) } : {}) };
    entryRef.value = next;
    hosts[idx] = next;
    return hosts;
  });
  return { ok: true, created: entryRef.created, entry: entryRef.value };
}

export function readInstallTime(dataDir) {
  const dd = ddOf(dataDir);
  const j = readJsonSafe(join(dd, "install-time.json"));
  if (!j) return 0;
  return toMs(j.installedAt || j.at || j.time || 0);
}

/** OS 进程表（最佳努力；失败返回 ok:false 空列表，不抛）。 */
export function listOsProcesses({ timeoutMs = 4000 } = {}) {
  try {
    if (process.platform === "win32") {
      const psCmd = "Get-CimInstance Win32_Process | Select-Object ProcessId,@{n='StartedAt';e={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}}},CommandLine | ConvertTo-Json -Compress";
      const ps = spawnSync("powershell.exe", ["-NoProfile", "-Command", psCmd], { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      if (ps.status !== 0) return { ok: false, source: "powershell", processes: [], error: String(ps.stderr || "exit " + ps.status).slice(0, 200) };
      let arr = [];
      try { const j = JSON.parse(String(ps.stdout || "[]").trim() || "[]"); arr = (Array.isArray(j) ? j : [j]).filter(Boolean); } catch { return { ok: false, source: "powershell", processes: [], error: "parse-failed" }; }
      const processes = arr.map((r) => ({ pid: Number(r.ProcessId) || 0, startedAt: toMs(r.StartedAt || r.CreationDate) || 0, commandLine: String(r.CommandLine || "") })).filter((p) => p.pid > 0);
      return { ok: true, source: "powershell", processes };
    }
    // 非 Windows：LC_ALL=C 固定英文月份，避免本地化 lstart 导致 Date.parse 失败。
    const ps = spawnSync("/bin/sh", ["-c", "LC_ALL=C ps -eo pid=,lstart=,args="], { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (ps.status !== 0) return { ok: false, source: "ps", processes: [], error: String(ps.stderr || "exit " + ps.status).slice(0, 200) };
    const lines = String(ps.stdout || "").split(/\r?\n/).filter((l) => l.trim());
    const processes = [];
    for (const line of lines) {
      const m = line.trim().match(/^(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const startedAt = Date.parse(m[2]) || 0;
      if (pid > 0) processes.push({ pid, startedAt, commandLine: String(m[3] || "") });
    }
    return { ok: true, source: "ps", processes };
  } catch (e) {
    return { ok: false, source: "error", processes: [], error: String((e && e.message) || e).slice(0, 200) };
  }
}

// P3-1：受管宿主命令匹配收窄——只认真实宿主可执行名，或 node/bun/electron 入口指向 ALM 引擎/mcp-server/gui-server/插件路径。
// 1.6.0-fixed-r2 P2-A：mcp-server/mcp-http/gui-server.mjs 按 basename 路径边界精确匹配（不误判其它产品含同名子串的脚本，如 plugin-glm 的 glm-mcp-server.mjs）；
// 路径线索不再宽泛匹配整个 .agent-memory/ 目录（避免误伤 .agent-memory/mcp-plugins 下其它 MCP 插件）。
export function isManagedHostCommand(cmd) {
  const s = String(cmd || "").trim();
  if (!s) return false;
  const first = s.split(/\s+/)[0] || "";
  const base = first.split(/[\\/]/).pop().toLowerCase();
  if (/^(opencode|codex|workbuddy|loomy|hermes|pi)(\.exe)?$/.test(base)) return true;
  // 包装器（如 cmd /c opencode ...）：宿主名作为独立参数出现（避免命中编辑器打开的资料路径）。
  if (/(?:^|\s)(opencode|codex|workbuddy|loomy|hermes)(?:\.exe)?(?:\s|$)/i.test(s)) return true;
  if (!/\b(node|bun|electron)(\.exe)?\b/i.test(s)) return false;
  // P3（复审新）：通用 basename 需与 ALM 路径线索同时成立，避免别家项目同名 mcp-server.mjs 被误判为 ALM 宿主。
  const almEntry = /(?:^|[\s"'\\/])(?:mcp-server|mcp-http|gui-server)\.mjs(?=$|[\s"'])/i.test(s);
  const almPath = /agent-local-memory[\\/]/i.test(s) || /(?:^|[\s"'\\/])local-memory[\\/]/i.test(s) || /(?:^|[\s"'\\/])local-memory\.(?:ts|mjs|js)(?=$|[\s"'])/i.test(s) || /(?:^|[\s"'\\/])engine[\\/](?:mcp-server|mcp-http|gui-server)\.mjs(?=$|[\s"'])/i.test(s);
  if (almEntry && almPath) return true;
  if (almPath) return true;
  return false;
}
function inferHostOf(cmd) {
  const s = String(cmd || "").toLowerCase();
  for (const h of ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"]) if (new RegExp("\\b" + h + "(\\.exe)?\\b", "i").test(s)) return h;
  if (s.includes("gui-server")) return "gui";
  if (s.includes("mcp-server") || s.includes("mcp-http")) return "mcp";
  return "";
}
// P3-6：同 PID 复用时比对启动时间（差 >5s 视为不同进程实例，不继承注册表旧版本/心跳）。
function sameHostInstance(h, p) {
  if (!h || !p) return true;
  const hs = toMs(h.startedAt), ps = toMs(p.startedAt);
  if (hs > 0 && ps > 0 && Math.abs(hs - ps) > 5000) return false;
  return true;
}

/**
 * 待重启宿主检测（不依赖用户报备）：受管宿主进程清单（启动时间早于安装 + 命令行/插件路径匹配）与运行时版本/heartbeat 登记结合。
 * pendingHosts=[] 即复检通过（进入 M9 前 M8/T805 要求）；版本正确但心跳过期的宿主单列 staleHosts，不计 pendingHosts（P2-1）。
 */
export function detectPendingHosts({ dataDir, installedAt, now = Date.now(), processes, runtimeHosts, heartbeatStaleMs = DEFAULT_HEARTBEAT_STALE_MS, currentPid = process.pid, listProcesses } = {}) {
  const dd = ddOf(dataDir);
  let procInfo;
  if (Array.isArray(processes)) procInfo = { ok: true, source: "injected", processes };
  else if (processes && typeof processes === "object" && Array.isArray(processes.processes)) procInfo = processes;
  else if (typeof listProcesses === "function") procInfo = listProcesses({ timeoutMs: 4000 });
  else procInfo = listOsProcesses();
  const procs = (procInfo && Array.isArray(procInfo.processes) ? procInfo.processes : []).map((p) => ({ pid: Number(p.pid) || 0, startedAt: toMs(p.startedAt), commandLine: String(p.commandLine || ""), host: String(p.host || "") })).filter((p) => p.pid > 0);
  const hosts = Array.isArray(runtimeHosts) ? runtimeHosts : listRuntimeHosts(dd);
  const installMs = installedAt !== undefined && installedAt !== null && installedAt !== "" ? toMs(installedAt) : readInstallTime(dd);
  const people = new Map(procs.map((p) => [p.pid, p]));
  const hostByPid = new Map(hosts.map((h) => [Number(h.pid) || 0, h]));
  const pending = [];
  const stale = [];
  const evalEntry = (pid, p, h) => {
    const pendingReasons = [];
    if (pid === Number(currentPid)) return { pendingReasons, staleReasons: [], managed: false };
    const managed = (p && isManagedHostCommand(p.commandLine || "")) || !!h;
    if (!managed) return { pendingReasons, staleReasons: [], managed: false };
    if (installMs > 0 && p && p.startedAt > 0 && p.startedAt < installMs) pendingReasons.push("started-before-install");
    if (h) {
      const hv = String(h.version || "");
      if (hv && hv !== VERSION) pendingReasons.push("runtime-version-old");
      const hb = toMs(h.heartbeatAt || h.updatedAt || h.startedAt);
      const hbStale = hb > 0 && now - hb > heartbeatStaleMs;
      // 版本正确的宿主心跳过期只记 staleHosts（不算待重启）；版本缺失/未知且心跳过期才作为 pending 的弱证据。
      if (hbStale && !hv) pendingReasons.push("heartbeat-stale");
      const staleReasons = hbStale ? ["heartbeat-stale"] : [];
      return { pendingReasons, staleReasons, managed: true, hbStale };
    }
    return { pendingReasons, staleReasons: [], managed: true, hbStale: false };
  };
  for (const p of procs) {
    if (p.pid === Number(currentPid)) continue;
    const hRaw = hostByPid.get(p.pid) || null;
    const h = hRaw && sameHostInstance(hRaw, p) ? hRaw : null;
    const ev = evalEntry(p.pid, p, h);
    if (!ev.managed) continue;
    if (ev.pendingReasons.length) pending.push({ pid: p.pid, host: (h && h.host) || p.host || inferHostOf(p.commandLine) || "unknown", startedAt: p.startedAt ? iso(p.startedAt) : (h && h.startedAt) || "", version: (h && h.version) || "", reasons: ev.pendingReasons, reason: ev.pendingReasons[0] });
    if (ev.hbStale && h) stale.push({ pid: p.pid, host: h.host || "unknown", startedAt: iso(p.startedAt) || String(h.startedAt || ""), version: String(h.version || ""), heartbeatAt: String(h.heartbeatAt || ""), reasons: ev.staleReasons });
  }
  for (const h of hosts) {
    const pid = Number(h.pid) || 0;
    if (!pid || pid === Number(currentPid)) continue;
    if (pending.some((x) => x.pid === pid) || stale.some((x) => x.pid === pid)) continue;
    const p = people.get(pid) || null;
    if (p) {
      // PID 被其它（非受管或启动时间不一致）进程复用时，不继承旧注册表信息。
      if (!sameHostInstance(h, p)) continue;
      continue; // 已在 procs 循环中处理
    }
    // 进程探针成功（显式清单或 OS 进程表）时，注册表里不在存活进程清单的 PID 视为已退出，不计 pending/stale；仅探针失败时保守保留。
    if (procInfo && procInfo.ok === true && Array.isArray(procInfo.processes)) continue;
    const ev = evalEntry(pid, null, h);
    if (ev.pendingReasons.length) pending.push({ pid, host: h.host || "unknown", startedAt: iso(toMs(h.startedAt)) || String(h.startedAt || ""), version: String(h.version || ""), reasons: ev.pendingReasons, reason: ev.pendingReasons[0] });
    if (ev.hbStale) stale.push({ pid, host: h.host || "unknown", startedAt: iso(toMs(h.startedAt)) || String(h.startedAt || ""), version: String(h.version || ""), heartbeatAt: String(h.heartbeatAt || ""), reasons: ev.staleReasons });
  }
  pending.sort((a, b) => a.pid - b.pid);
  stale.sort((a, b) => a.pid - b.pid);
  return {
    ok: true,
    pendingHosts: pending,
    pendingCount: pending.length,
    staleHosts: stale,
    staleCount: stale.length,
    cleared: pending.length === 0,
    latestVersion: VERSION,
    installTime: installMs ? iso(installMs) : "",
    checkedAt: iso(now),
    registryCount: hosts.length,
    processesSource: procInfo ? procInfo.source : "none",
    processesOk: !!(procInfo && procInfo.ok === true),
    processesCount: procs.length,
  };
}
export function recheckPendingHosts(opts = {}) {
  return detectPendingHosts(opts);
}
