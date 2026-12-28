// 1.5.6 A3：临时文件清理引擎（两阶段：扫描候选 -> 批量安全阀 -> 执行）。
// 安全边界：只删白名单根内的普通目录/文件；不跟随链接；realpath 必须仍在根内。
import {
  existsSync,
  mkdirSync,
  readdirSync,
  lstatSync,
  statSync,
  rmSync,
  readFileSync,
  writeFileSync,
  renameSync,
  appendFileSync,
  realpathSync,
  openSync,
  closeSync,
  readSync,
} from "node:fs";
import { join, basename, dirname, relative } from "node:path";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { resolveDataDir } from "./paths.mjs";
import {
  SWEEP_DEFAULTS,
  CONFIG_KEYS,
  normalizeConfig,
  hasValidOwner,
  ownerExpired,
  isOrphanTempDir,
  latestMtimeMs,
  shouldBulkDryRun,
  isLegacyWhitelist,
  isAuditLog,
  planLogCleanup,
  rotateLogName,
} from "./sweep-policy.mjs";

export function sweepPaths(dataDir) {
  const dd = resolveDataDir(dataDir);
  return {
    dataDir: dd,
    tmp: join(dd, "tmp"),
    lock: join(dd, "tmp", "cleanup", ".lock"),
    state: join(dd, "tmp", "cleanup", "state.json"),
    config: join(dd, "cleanup.json"),
    logs: join(dd, "logs"),
    audit: join(dd, "logs", "cleanup.jsonl"),
    hooks: join(dd, "hooks"),
    trash: join(dd, "trash"),
  };
}

function writeAtomic(file, text) {
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function readSweepConfig(dataDir) {
  const p = sweepPaths(dataDir);
  const raw = readJson(p.config, {});
  const input = {};
  if (raw && typeof raw === "object") {
    for (const key of CONFIG_KEYS) {
      if (key in raw) input[key] = raw[key];
    }
  }
  const r = normalizeConfig(input);
  return r.ok ? { config: r.config, errors: [] } : { config: { ...SWEEP_DEFAULTS }, errors: r.errors };
}

export function setSweepConfig(dataDir, patch) {
  const p = sweepPaths(dataDir);
  const current = readSweepConfig(dataDir).config;
  const base = {};
  for (const key of CONFIG_KEYS) base[key] = current[key];
  const r = normalizeConfig({ ...base, ...(patch || {}) });
  if (!r.ok) return r;
  const stored = {};
  for (const key of CONFIG_KEYS) stored[key] = r.config[key];
  mkdirSync(dirname(p.config), { recursive: true });
  writeAtomic(p.config, JSON.stringify(stored, null, 2) + "\n");
  return r;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

function acquireLock(dataDir, now) {
  const p = sweepPaths(dataDir);
  mkdirSync(dirname(p.lock), { recursive: true });
  const payload = JSON.stringify({
    pid: process.pid,
    ts: now,
    procStartedAt: new Date(now - process.uptime() * 1000).toISOString(),
  });
  const tryCreate = () => {
    try {
      const fd = openSync(p.lock, "wx");
      writeFileSync(fd, payload, "utf8");
      closeSync(fd);
      return true;
    } catch (err) {
      if (err && err.code === "EEXIST") return false;
      throw err;
    }
  };
  if (!tryCreate()) {
    let first = null;
    try {
      first = JSON.parse(readFileSync(p.lock, "utf8"));
    } catch {}
    const stale = !(first && Number(first.ts) && now - Number(first.ts) < 10 * 60000 && isPidAlive(Number(first.pid)));
    if (!stale) return { ok: false };
    // 删除过期锁前重读比对，避免删掉其他进程刚创建的新锁。
    let again = null;
    try {
      again = JSON.parse(readFileSync(p.lock, "utf8"));
    } catch {}
    if (!again || !first || again.pid !== first.pid || again.ts !== first.ts) return { ok: false };
    try {
      rmSync(p.lock, { force: true });
    } catch {}
    if (!tryCreate()) return { ok: false };
  }
  return {
    ok: true,
    release() {
      try {
        const cur = JSON.parse(readFileSync(p.lock, "utf8"));
        if (cur && cur.pid === process.pid && cur.ts === now) rmSync(p.lock, { force: true });
      } catch {}
    },
  };
}

function realNorm(p) {
  try {
    return realpathSync(p).replace(/\\/g, "/").toLowerCase();
  } catch {
    return "";
  }
}

function insideRoot(target, root) {
  const t = realNorm(target);
  const r = realNorm(root);
  return !!t && !!r && (t === r || t.startsWith(r + "/"));
}

function entries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function treeSize(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const e of entries(d)) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          bytes += statSync(p).size;
          files++;
        } catch {}
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

/** 删除前安全校验：非链接、realpath 在根内。 */
function deleteSafe(target, root) {
  let st;
  try {
    st = lstatSync(target);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return false;
  if (!insideRoot(target, root)) return false;
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function rotateIfNeeded(file, maxBytes) {
  let st;
  try {
    st = statSync(file);
  } catch {
    return false;
  }
  if (st.size <= maxBytes) return false;
  try {
    for (let i = 3; i >= 1; i--) {
      const old = rotateLogName(file, i);
      if (i === 3) {
        try {
          rmSync(old, { force: true });
        } catch {}
      } else {
        try {
          renameSync(old, rotateLogName(file, i + 1));
        } catch {}
      }
    }
    renameSync(file, rotateLogName(file, 1));
    return true;
  } catch {
    return false;
  }
}

function collectLogFiles(logsDir) {
  const out = [];
  const walk = (d) => {
    for (const e of entries(d)) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile()) {
        try {
          const st = statSync(p);
          out.push({
            path: p,
            name: relative(logsDir, p).replace(/\\/g, "/"),
            base: basename(p),
            size: st.size,
            mtimeMs: st.mtimeMs,
            audit: isAuditLog(basename(p)),
          });
        } catch {}
      }
    }
  };
  walk(logsDir);
  return out;
}

function writeAudit(path, row) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(row) + "\n", "utf8");
  } catch {}
}

export function runSweep({ dataDir, mode = "deep", dryRun = false, now = Date.now(), trigger = "manual", projects = [], osTmp = tmpdir() } = {}) {
  const p = sweepPaths(dataDir);
  const cfg = readSweepConfig(p.dataDir).config;
  const lock = acquireLock(p.dataDir, now);
  const started = Date.now();
  if (!lock.ok) {
    return {
      ok: true,
      locked: true,
      mode,
      trigger,
      dryRun,
      scanned: 0,
      deleted: 0,
      bytes: 0,
      skipped: 0,
      errors: 0,
      durationMs: 0,
      pending: false,
      roots: [],
    };
  }

  const stats = {
    ok: true,
    mode,
    trigger,
    dryRun: dryRun === true,
    scanned: 0,
    deleted: 0,
    bytes: 0,
    planned: 0,
    plannedBytes: 0,
    rotated: 0,
    rotateFail: 0,
    skipped: 0,
    errors: 0,
    durationMs: 0,
    pending: false,
    roots: [],
  };
  const candidates = [];
  const add = (kind, target, root, size, files = 1, meta = null) =>
    candidates.push({
      kind,
      target,
      root,
      size: Math.max(0, Number(size) || 0),
      files: Math.max(1, Number(files) || 1),
      meta,
    });

  try {
    // 1) 统一临时根：有主过期 + 孤儿。
    if (existsSync(p.tmp)) {
      stats.roots.push("tmp");
      for (const host of entries(p.tmp)) {
        if (!host.isDirectory() || host.name === "cleanup") continue;
        const hostDir = join(p.tmp, host.name);
        let hostStat;
        try {
          hostStat = lstatSync(hostDir);
        } catch {
          continue;
        }
        if (hostStat.isSymbolicLink()) {
          stats.skipped++;
          continue;
        }
        for (const e of entries(hostDir)) {
          if (!e.isDirectory()) continue;
          const dir = join(hostDir, e.name);
          if (hasValidOwner(dir)) {
            const owner = readJson(join(dir, ".alm-owner.json"), null);
            const alive = owner ? isPidAlive(owner.pid) : false;
            if (!ownerExpired(owner, { now, pidAlive: alive })) continue;
            const sz = treeSize(dir);
            add("tmp-owner", dir, p.tmp, sz.bytes, sz.files);
          } else if (isOrphanTempDir(dir, p.tmp)) {
            const mtime = latestMtimeMs(dir, { maxFiles: 2000 });
            if (mtime.errors > 0 || mtime.truncated) {
              stats.skipped++;
              continue;
            }
            const last = mtime.maxMtimeMs === null ? 0 : mtime.maxMtimeMs;
            if (last === 0 || now - last < cfg.tmpTtlHours * 3600000) continue;
            const sz = treeSize(dir);
            add("tmp-orphan", dir, p.tmp, sz.bytes, sz.files);
          } else {
            stats.skipped++;
          }
        }
      }
    }

    // 2) 日志：先定总量删除计划，再收集轮转目标（两者互斥），轮转在执行阶段受安全阀控制。
    const rotateTargets = [];
    if (existsSync(p.logs)) {
      stats.roots.push("logs");
      const rotateBytes = cfg.logRotateMB * 1024 * 1024;
      const files = collectLogFiles(p.logs);
      const plan = planLogCleanup(files, { maxMB: cfg.logMaxMB });
      const planDelete = new Set();
      for (const name of plan.delete) {
        const hit = files.find((f) => f.name === name);
        if (!hit || hit.audit) continue;
        planDelete.add(hit.path);
        add("log", hit.path, p.logs, hit.size);
      }
      for (const f of files) {
        if (!f.audit && f.size > rotateBytes && !planDelete.has(f.path) && !f.name.startsWith("engine/")) rotateTargets.push(f.path);
      }
      if (plan.warn) stats.skipped++;
    }

    // 3) 门控状态（深扫）。
    if (mode === "deep" && existsSync(p.hooks)) {
      stats.roots.push("hooks");
      const cutoff = now - cfg.gateDays * 86400000;
      for (const e of entries(p.hooks)) {
        if (!e.isFile() || !/^gate-.*\.json$/i.test(e.name)) continue;
        const file = join(p.hooks, e.name);
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (st.mtimeMs > cutoff) continue;
        add("gate", file, p.hooks, st.size);
      }
    }

    // 4) 插件级 trash（深扫）：以入站时间台账为准，绝不按文件 mtime。
    if (mode === "deep" && existsSync(p.trash)) {
      stats.roots.push("trash");
      const indexPath = join(p.trash, "index.json");
      const index = readJson(indexPath, {});
      let dirty = false;
      for (const e of entries(p.trash)) {
        if (e.name === "index.json" || e.name.startsWith("index.json.tmp-")) continue;
        const target = join(p.trash, e.name);
        let st;
        try {
          st = lstatSync(target);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          stats.skipped++;
          continue;
        }
        const changed = Number(st.ctimeMs) || 0;
        let at = Date.parse(index[e.name] && index[e.name].at);
        // rename/move 会更新 ctime；索引时间早于条目 ctime -> 视为重新移入，重置为 now。
        if (!Number.isFinite(at) || (changed > 0 && at < changed - 10000)) {
          index[e.name] = { at: new Date(now).toISOString() };
          dirty = true;
          continue;
        }
        if (now - at <= cfg.trashDays * 86400000) continue;
        const size = e.isDirectory() ? treeSize(target) : { bytes: st.size, files: 1 };
        add("trash", target, p.trash, size.bytes, size.files);
      }
      for (const name of Object.keys(index)) {
        if (!existsSync(join(p.trash, name))) {
          delete index[name];
          dirty = true;
        }
      }
      if (dirty && !stats.dryRun) writeAtomic(indexPath, JSON.stringify(index, null, 2) + "\n");
    }

    // 4.5) 项目 trash（深扫）：按入站时间 3 天自动删；keep 标记跳过；链接跳过。
    if (mode === "deep" && Array.isArray(projects) && projects.length) {
      stats.roots.push("project-trash");
      for (const item of projects) {
        const projectPath = typeof item === "string" ? item : item && item.path;
        if (!projectPath) continue;
        const trashDir = join(projectPath, "trash");
        if (!existsSync(trashDir)) continue;
        let tst;
        try {
          tst = lstatSync(trashDir);
        } catch {
          continue;
        }
        if (!tst.isDirectory() || tst.isSymbolicLink()) {
          stats.skipped++;
          continue;
        }
        if (!insideRoot(trashDir, projectPath)) {
          stats.skipped++;
          continue;
        }
        const indexPath = join(trashDir, "index.json");
        const index = readJson(indexPath, {});
        let dirty = false;
        for (const e of entries(trashDir)) {
          if (e.name === "index.json" || e.name.startsWith("index.json.tmp-") || e.name === "purge.jsonl") continue;
          const target = join(trashDir, e.name);
          let est;
          try {
            est = lstatSync(target);
          } catch {
            continue;
          }
          if (est.isSymbolicLink()) {
            stats.skipped++;
            continue;
          }
          if (index[e.name] && index[e.name].keep === true) continue;
          const changed = Number(est.ctimeMs) || 0;
          let at = Date.parse(index[e.name] && index[e.name].at);
          if (!Number.isFinite(at) || (changed > 0 && at < changed - 10000)) {
            index[e.name] = { at: new Date(now).toISOString() };
            dirty = true;
            continue;
          }
          if (now - at <= cfg.trashDays * 86400000) continue;
          const size = e.isDirectory() ? treeSize(target) : { bytes: est.size, files: 1 };
          add("project-trash", target, trashDir, size.bytes, size.files, {
            projectPath,
            trashDir,
            name: e.name,
            at: index[e.name].at,
          });
        }
        for (const name of Object.keys(index)) {
          if (!existsSync(join(trashDir, name))) {
            delete index[name];
            dirty = true;
          }
        }
        if (dirty && !stats.dryRun) writeAtomic(indexPath, JSON.stringify(index, null, 2) + "\n");
      }
    }

    // 4.7) MCP 受管归档/备份/孤儿暂存（v0.4）：永不删 entry.rollback 引用配对、当前 target/runtimePaths；
    //      清理超 24h 的 _staging 孤儿、过期 _archive 与配对的过期 backup（仅插件 id 命名）。
    if (mode === "deep") {
      const dataRoot = dirname(p.logs);
      const pluginsRootDir = join(dataRoot, "mcp-plugins");
      const archiveDir = join(pluginsRootDir, "_archive");
      const stagingDir = join(pluginsRootDir, "_staging");
      const backupRoot = join(dataRoot, "backup");
      const protectedNames = new Set();
      const pluginIds = new Set();
      try {
        const reg = readJson(join(dataRoot, "mcp-plugins.json"), {}) || {};
        for (const [pid, e] of Object.entries(reg.plugins || {})) {
          if (!e || typeof e !== "object") continue;
          pluginIds.add(String(e.id || pid));
          const rb = e.rollback && typeof e.rollback === "object" ? e.rollback : null;
          for (const v of [rb && rb.archiveDir, rb && rb.sourceArchive, rb && rb.backupDir, e.sourceArchive]) {
            if (v) protectedNames.add(basename(String(v)));
          }
        }
      } catch {}
      const ageCutoff = now - Math.max(1, Number(cfg.mcpArchiveDays) || 30) * 86400000;
      if (existsSync(stagingDir)) {
        stats.roots.push("mcp-staging");
        const stagingCutoff = now - 24 * 3600000;
        for (const e of entries(stagingDir)) {
          const target = join(stagingDir, e.name);
          let ast;
          try { ast = lstatSync(target); } catch { continue; }
          if (ast.isSymbolicLink()) { stats.skipped++; continue; }
          if (Number(ast.mtimeMs) > stagingCutoff) continue;
          const size = e.isDirectory() ? treeSize(target) : { bytes: ast.size, files: 1 };
          add("mcp-staging", target, stagingDir, size.bytes, size.files);
        }
      }
      if (existsSync(archiveDir)) {
        stats.roots.push("mcp-archive");
        for (const e of entries(archiveDir)) {
          if (protectedNames.has(e.name)) continue;
          const target = join(archiveDir, e.name);
          let ast;
          try { ast = lstatSync(target); } catch { continue; }
          if (ast.isSymbolicLink()) { stats.skipped++; continue; }
          if (Number(ast.mtimeMs) > ageCutoff) continue;
          const size = e.isDirectory() ? treeSize(target) : { bytes: ast.size, files: 1 };
          add("mcp-archive", target, archiveDir, size.bytes, size.files);
        }
      }
      if (existsSync(backupRoot) && pluginIds.size) {
        let anyBackup = false;
        for (const e of entries(backupRoot)) {
          if (!Array.from(pluginIds).some((id) => e.name.startsWith(id + "-"))) continue;
          if (protectedNames.has(e.name)) continue;
          const target = join(backupRoot, e.name);
          let ast;
          try { ast = lstatSync(target); } catch { continue; }
          if (ast.isSymbolicLink()) { stats.skipped++; continue; }
          if (Number(ast.mtimeMs) > ageCutoff) continue;
          if (!anyBackup) { stats.roots.push("mcp-backup"); anyBackup = true; }
          const size = e.isDirectory() ? treeSize(target) : { bytes: ast.size, files: 1 };
          add("mcp-backup", target, backupRoot, size.bytes, size.files);
        }
      }
    }

    // 5) 历史无主白名单（深扫，系统 temp 顶层，超 3 天；osTmp=false 可隔离测试）。
    // 1.6.0 修复轮 F9（P2-3）：目录先用 latestMtimeMs 快速判定（受 maxDeepFiles 限制）；截断/读取错误/未超期直接跳过，
    // 不再对超大目录做全量 treeSize（曾因系统 temp 遗留大目录使 deep 清理持锁 >30s，测试轮询超时）。
    if (mode === "deep" && osTmp) {
      stats.roots.push("os-tmp");
      const cutoff = now - 3 * 86400000;
      for (const e of entries(osTmp)) {
        if (!isLegacyWhitelist(e.name)) continue;
        const target = join(osTmp, e.name);
        let st;
        try {
          st = lstatSync(target);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          stats.skipped++;
          continue;
        }
        let last;
        let truncated = false;
        let mErr = 0;
        if (e.isDirectory()) {
          const m = latestMtimeMs(target, { maxFiles: cfg.maxDeepFiles });
          last = m.maxMtimeMs;
          truncated = m.truncated;
          mErr = m.errors;
        } else {
          last = st.mtimeMs;
        }
        if (truncated || mErr > 0) {
          stats.skipped++;
          continue;
        }
        if (last === null || last === 0 || last > cutoff) continue;
        const size = e.isDirectory() ? treeSize(target) : { bytes: st.size, files: 1 };
        add("legacy", target, osTmp, size.bytes, size.files);
      }
    }

    const totalBytes = candidates.reduce((s, c) => s + c.size, 0);
    const totalFiles = candidates.reduce((s, c) => s + c.files, 0) + rotateTargets.length;
    const effectiveDryRun = stats.dryRun || shouldBulkDryRun({ files: totalFiles, bytes: totalBytes });
    if (effectiveDryRun && !stats.dryRun) stats.pending = true;
    stats.dryRun = effectiveDryRun;

    if (candidates.length || rotateTargets.length) {
      writeAudit(p.audit, {
        type: "plan",
        ts: new Date(now).toISOString(),
        mode,
        trigger,
        dryRun: effectiveDryRun,
        candidates: candidates.length,
        bytes: totalBytes,
        rotate: rotateTargets.length,
        sample: candidates.slice(0, 50).map((c) => ({ kind: c.kind, path: relative(p.dataDir, c.target).replace(/\\/g, "/"), size: c.size })),
        truncated: candidates.length > 50,
        configErrors: readSweepConfig(p.dataDir).errors,
      });
    }

    if (!effectiveDryRun) {
      const rotateBytes = cfg.logRotateMB * 1024 * 1024;
      for (const target of rotateTargets) {
        if (rotateIfNeeded(target, rotateBytes)) stats.rotated++;
        else stats.rotateFail++;
      }
    }

    for (const c of candidates) {
      stats.scanned++;
      if (effectiveDryRun) {
        stats.planned++;
        stats.plannedBytes += c.size;
        continue;
      }
      if (deleteSafe(c.target, c.root)) {
        stats.deleted++;
        stats.bytes += c.size;
        if (c.kind === "project-trash" && c.meta) {
          try {
            appendFileSync(
              join(c.meta.trashDir, "purge.jsonl"),
              JSON.stringify({ ts: new Date(now).toISOString(), name: c.meta.name, at: c.meta.at, size: c.size }) + "\n",
              "utf8",
            );
          } catch {}
        }
      } else {
        stats.skipped++;
      }
    }
  } catch (err) {
    stats.ok = false;
    stats.errors++;
    stats.errorMessage = String((err && err.message) || err).slice(0, 300);
  } finally {
    lock.release();
  }

  stats.durationMs = Date.now() - started;
  const state = readJson(p.state, {});
  state.lastRun = new Date(now).toISOString();
  state.lastTrigger = trigger;
  state.lastMode = mode;
  state.lastResult = {
    scanned: stats.scanned,
    deleted: stats.deleted,
    bytes: stats.bytes,
    skipped: stats.skipped,
    errors: stats.errors,
    pending: stats.pending,
    dryRun: stats.dryRun,
    configErrors: readSweepConfig(p.dataDir).errors,
  };
  if (mode === "deep") state.lastDeepAt = state.lastRun;
  else state.lastFastAt = state.lastRun;
  state.lastProjects = Array.isArray(projects) ? projects.slice(0, 20) : [];
  try {
    mkdirSync(dirname(p.state), { recursive: true });
    writeAtomic(p.state, JSON.stringify(state, null, 2) + "\n");
  } catch {}
  writeAudit(p.audit, {
    type: "result",
    ts: new Date(now).toISOString(),
    trigger,
    mode,
    dryRun: stats.dryRun,
    scanned: stats.scanned,
    deleted: stats.deleted,
    bytes: stats.bytes,
    planned: stats.planned,
    plannedBytes: stats.plannedBytes,
    rotated: stats.rotated,
    rotateFail: stats.rotateFail,
    skipped: stats.skipped,
    errors: stats.errors,
    errorMessage: stats.errorMessage || "",
    durationMs: stats.durationMs,
    roots: stats.roots,
  });

  invalidateSweepSizesCache(p.dataDir);
  return stats;
}

export function sweepStatus(dataDir) {
  const p = sweepPaths(dataDir);
  const state = readJson(p.state, {});
  const sizes = {};
  for (const [key, dir] of Object.entries({ tmp: p.tmp, trash: p.trash, logs: p.logs, hooks: p.hooks })) {
    sizes[key] = treeSize(dir);
  }
  return {
    ok: true,
    dataDir: p.dataDir,
    state,
    sizes,
    config: readSweepConfig(p.dataDir).config,
    auditTail: readAuditTail(p.audit, 20),
    sizesComputedAt: new Date().toISOString(),
    sizesApprox: false,
    refreshing: false,
  };
}

// ---------- 1.6.0 F7：快速状态（同步近似 + worker 后台精确统计 + 60s 缓存） ----------
export const SWEEP_SIZES_TTL_MS = 60 * 1000;
export const SWEEP_SIZES_FALLBACK_TTL_MS = 5 * 1000;
export const SWEEP_SIZES_APPROX_MAX_ENTRIES = 2000;
const sizesCache = new Map();
const sizesFlight = new Map();

function sweepSizeDirs(p) {
  return { tmp: p.tmp, trash: p.trash, logs: p.logs, hooks: p.hooks };
}

/** 快速近似：depth 1 + 最多 maxEntries 条目（只统计根与一级子目录内的普通文件；超限标记 truncated）。 */
export function approxTreeSize(dir, { maxEntries = SWEEP_SIZES_APPROX_MAX_ENTRIES } = {}) {
  let bytes = 0;
  let files = 0;
  let count = 0;
  let truncated = false;
  const stack = [{ d: dir, depth: 0 }];
  while (stack.length && !truncated) {
    const { d, depth } = stack.pop();
    let list = [];
    try {
      list = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of list) {
      if (count >= maxEntries) {
        truncated = true;
        break;
      }
      count++;
      const p = join(d, e.name);
      try {
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          if (depth < 1) stack.push({ d: p, depth: depth + 1 });
        } else if (e.isFile()) {
          bytes += statSync(p).size;
          files++;
        }
      } catch {}
    }
  }
  return { bytes, files, approx: true, ...(truncated ? { truncated: true } : {}) };
}

function approxSizes(dirs, opts = {}) {
  const sizes = {};
  for (const [key, dir] of Object.entries(dirs || {})) {
    const r = approxTreeSize(dir, opts);
    sizes[key] = { bytes: r.bytes, files: r.files, approx: true, ...(r.truncated ? { truncated: true } : {}) };
  }
  return sizes;
}

export function invalidateSweepSizesCache(dataDir) {
  if (dataDir) sizesCache.delete(sweepPaths(dataDir).dataDir);
  else sizesCache.clear();
}

export function isSweepSizesRefreshing(dataDir) {
  return sizesFlight.has(sweepPaths(dataDir).dataDir);
}

/** 后台精确统计（worker_threads）：成功写缓存（60s TTL）；失败/超时写近似结果（fallback:true）不抛错。 */
export function refreshSweepSizes(dataDir, options = {}) {
  const p = sweepPaths(dataDir);
  const key = p.dataDir;
  if (sizesFlight.has(key)) return sizesFlight.get(key);
  const dirs = sweepSizeDirs(p);
  const workerUrl = options.workerUrl || new URL("./sweep-size-worker.mjs", import.meta.url);
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 30000);
  const fallback = (error) => ({
    sizes: approxSizes(dirs, { maxEntries: Number(options.approxMaxEntries) || SWEEP_SIZES_APPROX_MAX_ENTRIES }),
    at: Date.now(),
    computedAt: new Date().toISOString(),
    approx: true,
    fallback: true,
    error: String(error || "worker failed"),
  });
  let resolveJob;
  const job = new Promise((res) => {
    resolveJob = res;
  });
  // 先占位 flight 再启动 worker：若 new Worker 同步抛错/同步 finish，finish 可正确清理占位（避免 flight 残留导致 refreshing 永远 true）。
  sizesFlight.set(key, job);
  let done = false;
  let worker = null;
  let timer = null;
  const finish = (entry) => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    try {
      if (worker) worker.terminate().catch(() => {});
    } catch {}
    sizesCache.set(key, entry);
    if (sizesFlight.get(key) === job) sizesFlight.delete(key);
    resolveJob(entry);
  };
  timer = setTimeout(() => finish(fallback("timeout")), timeoutMs);
  try {
    worker = new Worker(workerUrl, { workerData: { dirs } });
    worker.once("message", (m) => {
      if (m && m.ok && m.sizes) {
        finish({ sizes: m.sizes, at: Date.now(), computedAt: new Date().toISOString(), approx: false, fallback: false });
      } else {
        finish(fallback((m && m.error) || "worker error"));
      }
    });
    worker.once("error", (e) => finish(fallback((e && e.message) || e)));
    worker.once("exit", (code) => {
      if (!done && code !== 0) finish(fallback("worker exit " + code));
    });
  } catch (e) {
    finish(fallback((e && e.message) || e));
  }
  return job;
}

/**
 * 快速状态（无阻塞）：缓存 60s 命中直接返回；否则立即返回近似（sizesApprox:true, refreshing:true）并后台启动 worker 刷新。
 * options: { refresh:true 跳过缓存, ttlMs, workerUrl, timeoutMs, approxMaxEntries }。
 */
export function sweepStatusFast(dataDir, options = {}) {
  const p = sweepPaths(dataDir);
  const key = p.dataDir;
  const dirs = sweepSizeDirs(p);
  const state = readJson(p.state, {});
  const config = readSweepConfig(p.dataDir).config;
  const auditTail = readAuditTail(p.audit, 20);
  const now = Date.now();
  const ttl = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : SWEEP_SIZES_TTL_MS;
  const refresh = options.refresh === true;
  const cached = sizesCache.get(key);
  // P2-1：worker 失败回退的近似缓存只用短 TTL（默认 5s），到期后自动重试；精确缓存沿用 60s。
  const fallbackTtl = Number.isFinite(Number(options.fallbackTtlMs)) ? Number(options.fallbackTtlMs) : SWEEP_SIZES_FALLBACK_TTL_MS;
  const effTtl = cached && cached.fallback === true ? Math.min(ttl, fallbackTtl) : ttl;
  let sizes;
  let sizesComputedAt;
  let sizesApprox;
  let sizesFallback = false;
  let sizesError = "";
  let refreshing;
  if (cached && !refresh && now - cached.at < effTtl) {
    sizes = cached.sizes;
    sizesComputedAt = cached.computedAt;
    sizesApprox = cached.approx === true;
    sizesFallback = cached.fallback === true;
    sizesError = cached.error || "";
    refreshing = sizesFlight.has(key);
  } else {
    sizes = approxSizes(dirs, { maxEntries: Number(options.approxMaxEntries) || SWEEP_SIZES_APPROX_MAX_ENTRIES });
    sizesComputedAt = new Date(now).toISOString();
    sizesApprox = true;
    if (!sizesFlight.has(key)) refreshSweepSizes(p.dataDir, options).catch(() => {});
    refreshing = true;
  }
  return {
    ok: true,
    dataDir: p.dataDir,
    state,
    sizes,
    config,
    auditTail,
    sizesComputedAt,
    sizesApprox,
    refreshing,
    ...(sizesFallback ? { sizesFallback: true, sizesError } : {}),
  };
}

function readAuditTail(file, limit) {
  try {
    // F7：大审计文件只读末尾 256KB（避免每次 status 全量读入拖慢 warm 响应）。
    const st = statSync(file);
    const maxBytes = 256 * 1024;
    let text = "";
    if (st.size > maxBytes) {
      const fd = openSync(file, "r");
      try {
        const buf = new Uint8Array(maxBytes);
        const n = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        text = new TextDecoder("utf-8").decode(buf.subarray(0, n));
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      } finally {
        closeSync(fd);
      }
    } else {
      text = readFileSync(file, "utf8");
    }
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
