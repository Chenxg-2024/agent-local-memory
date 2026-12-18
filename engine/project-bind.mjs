// 1.5.12 P0：项目显式绑定 / 解绑 / 快照导出导入 / 旧桶 lookup（第一批）。
// 所有写操作走共享库事务并写 project-bound.json；读取只读、不登记。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  isAncestorOrSelf,
  isBroadDirectory,
  pidOfDirRaw,
  readBoundRoots,
  removeBoundRoot,
  resolveProjectIdentity,
  upsertBoundRoot,
} from "./project-identity.mjs";

const isDir = (p) => {
  try {
    return statSync(resolve(String(p || ""))).isDirectory();
  } catch {
    return false;
  }
};

async function readMeta(mem) {
  const raw = await mem.store.get("meta:projects");
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

function countByPid(records) {
  const counts = new Map();
  for (const r of records) {
    if (!r || r.scope !== "project") continue;
    const pid = String(r.projectID || "");
    counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  return counts;
}

function updateRemovedTombstones(tx, nextMeta, removedNow = []) {
  const prevRaw = tx.get("meta:projects:removed");
  const prev = Array.isArray(prevRaw) ? prevRaw.filter((x) => typeof x === "string") : [];
  const keep = prev.filter((pid) => !(pid in nextMeta));
  const removed = [...new Set([...keep, ...removedNow.filter((pid) => !(pid in nextMeta))])].slice(-200);
  tx.set("meta:projects:removed", removed);
}

export async function bindProject(mem, opts = {}) {
  const dataDir = resolve(opts.dataDir || mem.dataDir || "");
  const rawPath = String(opts.path || "").trim();
  if (!rawPath) return { ok: false, code: "BIND_PATH_REQUIRED", error: "需要 --path <目录>" };
  const targetPath = resolve(rawPath);
  const pidGiven = typeof opts.pid === "string" && opts.pid.trim() ? opts.pid.trim() : "";
  const pathExists = existsSync(targetPath);
  const missingLegacyAllowed = opts.allowMissing === true && !pathExists && !!pidGiven;
  if (!missingLegacyAllowed && (!pathExists || !isDir(targetPath))) {
    return { ok: false, code: "BIND_PATH_INVALID", error: "目录不存在或不是目录：" + targetPath + "（旧异常桶路径已不存在时需 --pid + --allow-missing）" };
  }
  if (isBroadDirectory(targetPath)) {
    return { ok: false, code: "BIND_BROAD", error: "宽泛目录不可绑定（盘符根 / home / Temp / Desktop / Documents / Downloads）：" + targetPath };
  }
  if (pidGiven && !/^[A-Za-z0-9_-]{4,64}$/.test(pidGiven)) {
    return { ok: false, code: "BIND_PID_INVALID", error: "pid 非法（4–64 位字母数字/下划线/短横）：" + pidGiven };
  }
  const pid = pidGiven || pidOfDirRaw(targetPath);
  const meta = await readMeta(mem);
  const prevBound = readBoundRoots(dataDir, { force: true });
  const warnings = [];
  if (missingLegacyAllowed) {
    warnings.push({ code: "BIND_PATH_MISSING", path: targetPath, detail: "旧异常桶登记路径不存在；仅按 --path 指定查看旧桶记录，不用于 cwd 自动识别" });
  }
  for (const [otherPid, item] of Object.entries(meta)) {
    if (!item || typeof item !== "object" || !item.path) continue;
    const otherPath = String(item.path);
    if (otherPid !== pid && isAncestorOrSelf(targetPath, otherPath) && resolve(otherPath).toLowerCase() !== targetPath.toLowerCase()) {
      warnings.push({
        code: "BIND_ANCESTOR_OF_REGISTERED",
        pid: otherPid,
        path: otherPath,
        detail: "待绑定路径是已登记项目的上级；绑定后这些子项目路径会优先落入本绑定根，需要确认",
      });
    }
  }
  for (const b of prevBound) {
    if (resolve(b.path).toLowerCase() === targetPath.toLowerCase() && b.pid !== pid) {
      warnings.push({ code: "BIND_REPLACES_EXISTING", pid: b.pid, path: b.path, detail: "该路径已绑定到另一个 pid，将改为 " + pid });
    }
  }
  if (warnings.length && opts.force !== true) {
    return { ok: false, code: "BIND_NEEDS_FORCE", error: "存在绑定冲突/上级覆盖风险；确认请加 --force（或 --yes）", pid, path: targetPath, warnings };
  }
  const nowIso = new Date().toISOString();
  const prev = meta[pid] && typeof meta[pid] === "object" ? meta[pid] : {};
  const name = typeof opts.name === "string" && opts.name.trim() ? opts.name.trim().slice(0, 80) : prev.projectName || basename(targetPath);
  await mem.store.transaction((tx) => {
    const cur = tx.get("meta:projects");
    const m = cur && typeof cur === "object" && !Array.isArray(cur) ? { ...cur } : {};
    const p = m[pid] && typeof m[pid] === "object" ? m[pid] : {};
    m[pid] = { ...p, path: targetPath, projectName: name, createdAt: p.createdAt || nowIso, updatedAt: nowIso };
    tx.set("meta:projects", m);
    updateRemovedTombstones(tx, m);
  });
  const roots = upsertBoundRoot(dataDir, { path: targetPath, pid, name, boundAt: nowIso });
  return {
    ok: true,
    action: "bind",
    pid,
    path: targetPath,
    projectName: name,
    source: "bound",
    boundFile: resolve(dataDir, "project-bound.json"),
    boundRoots: roots.length,
    warnings,
  };
}

export async function unbindProject(mem, opts = {}) {
  const dataDir = resolve(opts.dataDir || mem.dataDir || "");
  const rawPath = String(opts.path || "").trim();
  if (!rawPath) return { ok: false, code: "UNBIND_PATH_REQUIRED", error: "需要 --path <目录>" };
  const targetPath = resolve(rawPath);
  const cur = readBoundRoots(dataDir, { force: true });
  const found = cur.find((b) => resolve(b.path).toLowerCase() === targetPath.toLowerCase());
  if (!found) return { ok: false, code: "UNBIND_NOT_BOUND", error: "该路径没有显式绑定：" + targetPath };
  let registryRemoved = false;
  if (opts.removeRegistry === true) {
    const counts = countByPid(await mem.dumpAll());
    const n = counts.get(found.pid) || 0;
    if (n > 0) {
      return { ok: false, code: "UNBIND_PROJECT_NOT_EMPTY", error: "项目桶仍有 " + n + " 条记录，未移除登记（先清空或不要 --remove-registry）", pid: found.pid, count: n };
    }
    await mem.store.transaction((tx) => {
      const raw = tx.get("meta:projects");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const m = { ...raw };
      if (m[found.pid]) {
        delete m[found.pid];
        tx.set("meta:projects", m);
        updateRemovedTombstones(tx, m, [found.pid]);
      }
    });
    registryRemoved = true;
  }
  removeBoundRoot(dataDir, targetPath);
  return { ok: true, action: "unbind", pid: found.pid, path: targetPath, registryRemoved };
}

export async function exportProjects(mem, opts = {}) {
  const dataDir = resolve(opts.dataDir || mem.dataDir || "");
  const meta = await mem.store.get("meta:projects");
  const snapshot = {
    v: 1,
    kind: "agent-memory-project-registry",
    exportedAt: new Date().toISOString(),
    metaProjects: meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {},
    boundRoots: readBoundRoots(dataDir, { force: true }),
  };
  const outPath = typeof opts.out === "string" && opts.out.trim() ? resolve(opts.out.trim()) : "";
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  }
  return {
    ok: true,
    action: "export",
    out: outPath,
    metaProjects: Object.keys(snapshot.metaProjects).length,
    boundRoots: snapshot.boundRoots.length,
    snapshot: outPath ? undefined : snapshot,
  };
}

export async function importProjects(mem, opts = {}) {
  const dataDir = resolve(opts.dataDir || mem.dataDir || "");
  const file = String(opts.file || "").trim();
  if (!file) return { ok: false, code: "IMPORT_FILE_REQUIRED", error: "需要 --file <快照 JSON>" };
  if (!existsSync(file)) return { ok: false, code: "IMPORT_FILE_MISSING", error: "快照文件不存在：" + resolve(file) };
  let snap;
  try {
    snap = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { ok: false, code: "IMPORT_FILE_INVALID", error: "快照不是合法 JSON：" + String(err && err.message ? err.message : err) };
  }
  if (!snap || typeof snap !== "object" || !snap.metaProjects || typeof snap.metaProjects !== "object" || Array.isArray(snap.metaProjects)) {
    return { ok: false, code: "IMPORT_SHAPE_INVALID", error: "快照缺少 metaProjects 对象（需要 projects export 生成的格式）" };
  }
  const snapMeta = snap.metaProjects;
  const snapRoots = Array.isArray(snap.boundRoots) ? snap.boundRoots : [];
  const replace = opts.replace === true;
  const curMeta = await readMeta(mem);
  const curRoots = readBoundRoots(dataDir, { force: true });
  const nextMeta = replace ? { ...snapMeta } : { ...curMeta, ...snapMeta };
  const keptCurrent = replace ? 0 : Object.keys(curMeta).filter((k) => !(k in snapMeta)).length;
  let rootMap = new Map();
  if (!replace) for (const r of curRoots) rootMap.set(resolve(r.path).toLowerCase(), r);
  for (const r of snapRoots) {
    if (!r || typeof r !== "object" || !r.path || !r.pid) continue;
    rootMap.set(resolve(String(r.path)).toLowerCase(), r);
  }
  const nextRoots = replace ? snapRoots : [...rootMap.values()];
  await mem.store.transaction((tx) => {
    const curInTx = tx.get("meta:projects");
    const removedNow = replace && curInTx && typeof curInTx === "object" && !Array.isArray(curInTx)
      ? Object.keys(curInTx).filter((k) => !(k in nextMeta))
      : [];
    tx.set("meta:projects", nextMeta);
    updateRemovedTombstones(tx, nextMeta, removedNow);
  });
  const writtenRoots = (await import("./project-identity.mjs")).writeBoundRoots(dataDir, nextRoots);
  return {
    ok: true,
    action: "import",
    mode: replace ? "replace" : "merge",
    metaProjects: Object.keys(nextMeta).length,
    boundRoots: writtenRoots.length,
    keptCurrent,
  };
}

export async function lookupProject(mem, opts = {}) {
  const dataDir = resolve(opts.dataDir || mem.dataDir || "");
  const rawPath = String(opts.path || "").trim();
  if (!rawPath) return { ok: false, code: "LOOKUP_PATH_REQUIRED", error: "需要 --path <目录>" };
  const targetPath = resolve(rawPath);
  const rawPid = pidOfDirRaw(targetPath);
  const identity = resolveProjectIdentity(targetPath, { dataDir });
  const counts = countByPid(await mem.dumpAll());
  const meta = await readMeta(mem);
  const info = meta[identity.pid] && typeof meta[identity.pid] === "object" ? meta[identity.pid] : null;
  return {
    ok: true,
    action: "lookup",
    path: targetPath,
    rawPid,
    rawCount: counts.get(rawPid) || 0,
    resolvedPid: identity.pid,
    resolvedRoot: identity.root,
    source: identity.source,
    resolvedCount: counts.get(identity.pid) || 0,
    registered: !!(info && info.path),
    registeredPath: info && info.path ? info.path : "",
  };
}
