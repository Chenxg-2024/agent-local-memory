// v7 project identity: stable ID + path aliases + fingerprint + rebind/orphan rules.
// Atomic tasks A1/A5 (identity/migration). Pure functions + serializable registry.

import { createHash } from "node:crypto";
import { basename } from "node:path";

export function normPath(p) {
  let s = String(p == null ? "" : p).trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const winStyle = /^[A-Za-z]:/.test(s);
  if (winStyle || process.platform === "win32" || process.platform === "darwin") s = s.toLowerCase();
  return s;
}
export function projectIdFor(path) {
  return "pj_" + createHash("sha256").update("alm-v7:" + normPath(path)).digest("hex").slice(0, 16);
}
export function contentFingerprint(input = {}) {
  const parts = [];
  if (input.gitRemote) parts.push("git:" + String(input.gitRemote).toLowerCase());
  if (input.packageName) parts.push("pkg:" + input.packageName + "@" + (input.packageVersion || ""));
  if (input.lockHash) parts.push("lock:" + input.lockHash);
  if (Array.isArray(input.rootFiles) && input.rootFiles.length) parts.push("files:" + [...input.rootFiles].sort().join(","));
  if (!parts.length) return "";
  return "fp_" + createHash("sha256").update("alm-v7-cfp:" + parts.join("|")).digest("hex").slice(0, 24);
}
export function fingerprintOf(path, extra = "") {
  return createHash("sha256").update("fp:" + normPath(path) + "|" + String(extra || "")).digest("hex").slice(0, 24);
}

/** Create registry from [{id?, name, path, aliases?, fingerprint?, rootFiles?: string[]}] */
export function createRegistry(projects = []) {
  const byId = new Map();
  for (const p of projects) {
    const rawPath = String(p.path || "").trim();
    const path = normPath(rawPath);
    const id = p.id || projectIdFor(path);
    const aliases = new Set([path, ...(p.aliases || []).map(normPath)].filter(Boolean));
    const cfp = contentFingerprint(p);
    byId.set(id, {
      id, name: p.name || basename(path) || id, path, displayPath: rawPath, aliases: [...aliases],
      fingerprint: p.fingerprint || cfp || fingerprintOf(path, (p.rootFiles || []).join(",")),
      createdAt: p.createdAt || "2026-12-26T00:00:00Z", status: "active",
    });
  }
  return { version: 1, projects: Object.fromEntries(byId), orphanQueue: [], history: [] };
}

function clone(reg) { return JSON.parse(JSON.stringify(reg)); }

/** Resolve a cwd/path: exact path, alias, or subdirectory of a project root. */
export function resolveProject(path, registry) {
  const target = normPath(path);
  if (!target) return { ok: false, reason: "empty-path", project: null };
  const list = Object.values((registry && registry.projects) || {});
  for (const p of list) {
    if (p.status !== "active") continue;
    if (p.aliases.some((a) => a === target)) return { ok: true, method: "exact-or-alias", project: p };
  }
  // subdir -> project root (prefer longest path)
  let best = null;
  for (const p of list) {
    if (p.status !== "active") continue;
    for (const a of p.aliases) {
      if (target === a || target.startsWith(a + "/")) {
        if (!best || a.length > best.matchLen) best = { project: p, matchLen: a.length, alias: a };
      }
    }
  }
  if (best) return { ok: true, method: "subdir", project: best.project, matchedRoot: best.alias };
  return { ok: false, reason: "not-registered", project: null };
}

/** Merge pathB (or project B) into pathA project: union aliases, keep A as canonical. */
export function mergeProjects(registry, pathA, pathB) {
  const reg = clone(registry);
  const a = resolveProject(pathA, reg).project;
  const b = resolveProject(pathB, reg).project;
  if (!a || !b) return { ok: false, error: "project-not-found" };
  const before = { a: { ...a }, b: { ...b } };
  if (a.id === b.id) return { ok: true, unchanged: true, registry: reg, project: a };
  a.aliases = [...new Set([...a.aliases, ...b.aliases, b.path].map(normPath))];
  b.status = "merged";
  b.mergedInto = a.id;
  reg.history.push({ action: "merge", at: new Date().toISOString(), from: b.id, into: a.id, before });
  return { ok: true, unchanged: false, registry: reg, project: a, merged: b.id };
}

/**
 * Rename/move project: only auto-rebind when fingerprint hits exactly one active project
 * AND path similarity passes (same basename OR same gitRemote). Multiple hits => orphan queue.
 */
export function rebindProject(registry, oldPath, newPath, { fingerprint, gitRemote, basenameSame, allowAuto = true } = {}) {
  const reg = clone(registry);
  const nOld = normPath(oldPath), nNew = normPath(newPath);
  const current = resolveProject(nOld, reg).project;
  const fp = fingerprint || (current && current.fingerprint) || "";
  if (!current) {
    reg.orphanQueue.push({ reason: "old-project-not-found", oldPath: nOld, newPath: nNew, at: new Date().toISOString() });
    return { ok: false, status: "orphan", reason: "old-project-not-found", registry: reg };
  }
  if (!fp) {
    reg.orphanQueue.push({ reason: "missing-fingerprint", oldPath: nOld, newPath: nNew, at: new Date().toISOString() });
    return { ok: false, status: "orphan", reason: "missing-fingerprint", registry: reg };
  }
  // Fingerprint uniqueness check includes the current project: if >=2 active projects
  // share the same fingerprint (e.g. cloned repos), never auto-bind.
  const sameFp = Object.values(reg.projects).filter((p) => p.status === "active" && p.fingerprint === fp);
  const hits = sameFp.filter((p) => p.id !== current.id);
  if (sameFp.length >= 2) {
    reg.orphanQueue.push({ reason: "fingerprint-multiple", oldPath: nOld, newPath: nNew, fingerprint: fp, candidates: hits.map((p) => p.id), at: new Date().toISOString() });
    return { ok: false, status: "orphan", reason: "fingerprint-multiple", candidates: hits.map((p) => p.id), registry: reg };
  }
  if (hits.length === 1) {
    // fingerprint belongs to another project and not current: need similarity + user choice
    const hit = hits[0];
    const sim = basenameSame === true || (basename(nOld) === basename(nNew)) || (gitRemote && hit.gitRemote && hit.gitRemote === gitRemote);
    if (!sim || !allowAuto) {
      reg.orphanQueue.push({ reason: "fingerprint-unique-but-path-unsimilar", oldPath: nOld, newPath: nNew, candidate: hit.id, at: new Date().toISOString() });
      return { ok: false, status: "orphan", reason: "path-unsimilar", candidate: hit.id, registry: reg };
    }
    reg.orphanQueue.push({ reason: "fingerprint-collision-needs-user", oldPath: nOld, newPath: nNew, candidate: hit.id, at: new Date().toISOString() });
    return { ok: false, status: "orphan", reason: "needs-user-choice", candidate: hit.id, registry: reg };
  }
  // no other candidate: same project renamed/moved
  const before = { id: current.id, path: current.path, aliases: [...current.aliases] };
  current.aliases = [...new Set([...current.aliases, nOld, nNew].map(normPath))];
  current.path = nNew;
  if (fingerprint && fingerprint !== current.fingerprint) current.fingerprint = fingerprint;
  reg.history.push({ action: "rebind", at: new Date().toISOString(), id: current.id, before, after: { path: nNew, aliases: current.aliases } });
  return { ok: true, status: "rebound", project: current, registry: reg };
}

/** Return orphan queue (snapshot) and optionally resolve manually (user picks existing project or new). */
export function listOrphans(registry) { return (registry.orphanQueue || []).slice(); }
export function resolveOrphan(registry, index, action, targetProjectId = "") {
  const reg = clone(registry);
  const item = (reg.orphanQueue || [])[index];
  if (!item) return { ok: false, error: "orphan-not-found" };
  if (action === "dismiss") { reg.orphanQueue.splice(index, 1); return { ok: true, registry: reg }; }
  if (action === "bind" && targetProjectId && reg.projects[targetProjectId]) {
    const p = reg.projects[targetProjectId];
    p.aliases = [...new Set([...p.aliases, normPath(item.oldPath), normPath(item.newPath)].map(normPath))];
    reg.history.push({ action: "orphan-bind", at: new Date().toISOString(), orphan: item, into: targetProjectId });
    reg.orphanQueue.splice(index, 1);
    return { ok: true, registry: reg };
  }
  if (action === "new") {
    const id = projectIdFor(item.newPath);
    if (reg.projects[id]) return { ok: false, error: "project-id-exists", id };
    const p = { id, name: basename(normPath(item.newPath)) || id, path: normPath(item.newPath), aliases: [normPath(item.newPath), normPath(item.oldPath)].filter(Boolean), fingerprint: item.fingerprint || fingerprintOf(item.newPath), createdAt: new Date().toISOString(), status: "active" };
    reg.projects[id] = p;
    reg.history.push({ action: "orphan-new", at: new Date().toISOString(), orphan: item, id });
    reg.orphanQueue.splice(index, 1);
    return { ok: true, registry: reg, project: p };
  }
  return { ok: false, error: "bad-action" };
}

/** Snapshot/restore for rollback drills. */
export function snapshotRegistry(registry) { return JSON.stringify(registry); }
export function restoreRegistry(snapshot) { return JSON.parse(snapshot); }

/** Legacy-record mapping: old records with old project path/name -> stable id; conflicts go to queue. */
export function mapLegacyRecords(records, registry) {
  const out = []; const conflicts = [];
  for (const r of records || []) {
    if (r.projectID && registry.projects && registry.projects[r.projectID]) { out.push({ ...r, projectID: r.projectID, mappedBy: "id" }); continue; }
    const key = r.projectPath || r.projectName || r.project || r.projectID || "";
    const hit = resolveProject(key, registry);
    if (hit.ok && hit.project) out.push({ ...r, projectID: hit.project.id, mappedBy: hit.method });
    else {
      // try name match (merged projects redirect to their canonical project)
      const matches = Object.values(registry.projects).filter((p) => p.name === key);
      const activeMatches = matches.filter((p) => p.status === "active");
      const chosen = activeMatches.length === 1 ? activeMatches[0] : (matches.length === 1 ? matches[0] : null);
      if (chosen) {
        const targetId = chosen.status === "merged" && chosen.mergedInto ? chosen.mergedInto : chosen.id;
        out.push({ ...r, projectID: targetId, mappedBy: "name" });
      } else {
        conflicts.push({ recordId: r.id || "", key, reason: (activeMatches.length > 1 || matches.length > 1) ? "ambiguous-name" : "unmapped" });
      }
    }
  }
  return { out, conflicts };
}
