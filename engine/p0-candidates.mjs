// 1.5.1 P0 候选提示：只读候选、7 天去重、否决后不再提示；不自动晋升。
import { distillLadder, pollutionReason } from "./habits.mjs";
import { compareIronRules } from "./iron-rule.mjs";

export const P0_NUDGE_COOLDOWN_MS = 7 * 86400000;
export const P0_PENDING_MAX = 200;
export const P0_PENDING_EXCERPT = 300;

async function pendingList(mem) {
  const raw = await mem.store.get("meta:p0:pending");
  return Array.isArray(raw) ? raw : [];
}
async function setPendingList(mem, list) {
  await mem.store.transaction((tx) => tx.set("meta:p0:pending", (Array.isArray(list) ? list : []).slice(-P0_PENDING_MAX)));
}
function pendingId(text) {
  let h = 0;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return "pending:" + Math.abs(h).toString(36) + "-" + Date.now().toString(36);
}
/** 导入候选独立暂存：不建 P1 记录，不进注入/检索/backfill/gc。 */
export async function addPendingCandidate(mem, item = {}) {
  const list = await pendingList(mem);
  const text = String(item.text || "").slice(0, 4000);
  if (!text.trim()) return { ok: false, error: "候选正文为空" };
  const same = list.find((x) => x && x.matchId === item.matchId && x.text === text);
  if (same) return { ok: true, skipped: true, id: same.id };
  const row = {
    id: pendingId(text),
    source: "import",
    relation: item.relation === "conflict" ? "conflict" : "duplicate",
    matchId: String(item.matchId || ""),
    matchText: String(item.matchText || "").slice(0, P0_PENDING_EXCERPT),
    similarity: Number(item.similarity) || 0,
    protected: item.protected === true,
    excerpt: text.slice(0, P0_PENDING_EXCERPT),
    text,
    title: String(item.title || text).slice(0, 200),
    tags: (Array.isArray(item.tags) ? item.tags : []).filter((t) => typeof t === "string").slice(0, 12),
    scope: item.scope === "global" ? "global" : "project",
    projectID: String(item.projectID || ""),
    projectName: String(item.projectName || ""),
    createdAt: Date.now(),
  };
  const next = [...list, row].slice(-P0_PENDING_MAX);
  await setPendingList(mem, next);
  return { ok: true, id: row.id, row, poolFull: list.length >= P0_PENDING_MAX };
}
export async function removePendingCandidate(mem, id) {
  const list = await pendingList(mem);
  const next = list.filter((x) => x && String(x.id) !== String(id));
  await setPendingList(mem, next);
  return { ok: true, removed: list.length - next.length };
}
export async function getPendingCandidate(mem, id) {
  const list = await pendingList(mem);
  return list.find((x) => x && String(x.id) === String(id)) || null;
}
export async function countPending(mem) {
  return (await pendingList(mem)).length;
}

async function rejectedIds(mem) {
  const list = await mem.store.get("meta:p0:rejected");
  return Array.isArray(list) ? list.map(String) : [];
}

async function deferredMap(mem) {
  const map = await mem.store.get("meta:p0:deferred");
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export async function listP0Candidates(mem, opts = {}) {
  let list = Array.isArray(opts.candidates) ? opts.candidates : null;
  let quarantinedCandidates = [];
  if (!list) {
    const r = await distillLadder(mem, { apply: false, autoP0: false });
    list = (r.candidatesP0 || []).map((c) => ({ id: c.id, theme: c.theme, score: c.score, text: c.text, title: c.title, tags: c.tags, scope: c.scope, refs: c.refs }));
    quarantinedCandidates = Array.isArray(r.quarantinedP0Candidates) ? r.quarantinedP0Candidates : [];
  }
  const pending = await pendingList(mem);
  for (const p of pending) {
    if (!p || !p.id) continue;
    list.push({
      id: String(p.id),
      theme: String(p.excerpt || p.text || "").slice(0, 80),
      score: Number(p.similarity) || 0,
      source: "import",
      relation: p.relation || "duplicate",
      matchId: String(p.matchId || ""),
      matchText: String(p.matchText || ""),
      protected: p.protected === true,
      excerpt: String(p.excerpt || ""),
      text: String(p.text || ""),
    });
  }
  // 按 id 去重，导入来源优先
  const byId = new Map();
  for (const c of list) {
    if (!c || !c.id) continue;
    const id = String(c.id);
    if (!byId.has(id) || c.source === "import") byId.set(id, c);
  }
  list = [...byId.values()];
  const rejected = await rejectedIds(mem);
  const deferred = await deferredMap(mem);
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const candidates = list.filter((c) => {
    if (!c || !c.id) return false;
    if (rejected.includes(String(c.id))) return false;
    if (Number(deferred[c.id]) > now) return false;
    return true;
  });
  return { ok: true, count: candidates.length, pending: pending.length, candidates, quarantined: quarantinedCandidates.length, quarantinedCandidates };
}

/** P0 冲突对：优先取显式 a/b；自动冲突用 winner/demoted 映射，附正文摘要供 GUI 并排显示。 */
export async function listP0Conflicts(mem, opts = {}) {
  const rows = (await mem.store.get("meta:rule:conflicts")) || [];
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20));
  const conflicts = [];
  for (const row of (Array.isArray(rows) ? rows : []).slice(-limit).reverse()) {
    const a = String(row.a || row.winner || "");
    const b = String(row.b || row.incoming || (Array.isArray(row.demoted) ? row.demoted[0] : "") || "");
    if (!a || !b || a === b) continue;
    const recA = mem.store.map.get(a);
    const recB = mem.store.map.get(b);
    conflicts.push({
      ts: row.ts || 0,
      a,
      b,
      aText: recA ? String(recA.title || recA.text || "").slice(0, 300) : "",
      bText: recB ? String(recB.title || recB.text || "").slice(0, 300) : "",
      aPriority: recA ? Number(recA.priority) : null,
      bPriority: recB ? Number(recB.priority) : null,
      reason: row.reason || (row.resolved ? "resolved" : "pending"),
      resolved: row.resolved !== false,
    });
  }
  return { ok: true, count: conflicts.length, conflicts };
}

export async function nudgeP0Candidates(mem, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const cooldownMs = Number.isFinite(Number(opts.cooldownMs)) ? Number(opts.cooldownMs) : P0_NUDGE_COOLDOWN_MS;
  const listed = await listP0Candidates(mem, opts);
  const ids = listed.candidates.map((c) => String(c.id)).sort();
  if (!ids.length) return { ok: true, nudge: false, reason: "no-candidates", count: 0, ids: [] };

  const state = (await mem.store.get("meta:p0:nudge")) || {};
  const same = JSON.stringify(ids) === JSON.stringify(Array.isArray(state.ids) ? state.ids.map(String) : []);
  if (same && now - Number(state.ts || 0) < cooldownMs) {
    return { ok: true, nudge: false, reason: "cooldown", count: ids.length, ids };
  }
  await mem.store.transaction((tx) => tx.set("meta:p0:nudge", { ts: now, ids }));
  return { ok: true, nudge: true, count: ids.length, ids };
}

export async function rejectP0Candidate(mem, id) {
  const key = String(id || "").trim();
  if (!key) return { ok: false, error: "缺少候选 id" };
  const prev = await rejectedIds(mem);
  const next = [...new Set([...prev, key])].slice(-200);
  if (key.startsWith("pending:")) {
    const removed = await removePendingCandidate(mem, key);
    await mem.store.transaction((tx) => tx.set("meta:p0:rejected", next));
    return { ok: true, rejected: key, count: next.length, pending: true, removed: removed.removed };
  }
  await mem.store.transaction((tx) => tx.set("meta:p0:rejected", next));
  return { ok: true, rejected: key, count: next.length };
}

export async function undoRejectP0Candidate(mem, id) {
  const key = String(id || "").trim();
  if (!key) return { ok: false, error: "缺少候选 id" };
  const prev = await rejectedIds(mem);
  const next = prev.filter((x) => x !== key);
  await mem.store.transaction((tx) => tx.set("meta:p0:rejected", next));
  return { ok: true, restored: key, count: next.length };
}

export async function deferP0Candidate(mem, id, days = 7) {
  const key = String(id || "").trim();
  if (!key) return { ok: false, error: "缺少候选 id" };
  const waitDays = Math.max(1, Math.min(30, Number(days) || 7));
  const until = Date.now() + waitDays * 86400000;
  const prev = await deferredMap(mem);
  await mem.store.transaction((tx) => tx.set("meta:p0:deferred", { ...prev, [key]: until }));
  return { ok: true, deferred: key, until, days: waitDays };
}

async function confirmPendingCandidate(mem, id, opts = {}) {
  const direct = String(id || "");
  const item = await getPendingCandidate(mem, direct);
  if (!item) return { ok: false, error: "pending-not-found" };
  if (item.relation === "duplicate" && item.matchId) return mergeImportedCandidate(mem, direct, item.matchId);
  if (item.relation === "conflict" && item.matchId) {
    if (item.protected && opts.replace !== true) return { ok: false, error: "protected-needs-replace", protected: true };
    await mem.demoteRule(item.matchId, { level: 3, reason: "import-replaced" });
  }
  const added = await mem.add({
    text: String(item.text || ""),
    title: String(item.title || item.text || "").slice(0, 200),
    kind: "fact",
    scope: item.scope === "global" ? "global" : "project",
    projectID: item.projectID || undefined,
    projectName: item.projectName || undefined,
    priority: 0,
    tags: ["iron"],
    skipRuleScan: true,
    deferEmbed: true,
  });
  await removePendingCandidate(mem, direct);
  return { ok: true, promoted: added.id, pending: true, conflict: item.relation === "conflict", skipped: added.skipped === true };
}

export async function confirmP0Candidate(mem, id, opts = {}) {
  const direct = String(id || "");
  if (direct.startsWith("pending:")) return confirmPendingCandidate(mem, direct, opts);
  const ids =
    String(id) === "all"
      ? (await listP0Candidates(mem)).candidates.filter((c) => c.source !== "import" || c.relation !== "conflict").map((c) => String(c.id))
      : [String(id || "").trim()].filter(Boolean);
  if (!ids.length) return { ok: false, error: "没有可确认的候选" };
  const results = [];
  for (const key of ids) {
    if (String(key).startsWith("pending:")) {
      const r = await confirmPendingCandidate(mem, key, opts);
      results.push({ id: key, ...r });
      continue;
    }
    const rec = mem.store.map.get(key);
    if (!rec) {
      results.push({ id: key, ok: false, error: "not-found" });
      continue;
    }
    const polluted = pollutionReason(rec.text);
    if (polluted) {
      results.push({ id: key, ok: false, error: "quarantined", reason: polluted });
      continue;
    }
    if (Number(rec.priority) === 0) {
      results.push({ id: key, ok: true, already: true });
      continue;
    }
    if (Number(rec.priority) !== 1) {
      results.push({ id: key, ok: false, error: "not-p1" });
      continue;
    }
    const tags = Array.isArray(rec.tags) ? rec.tags.map(String) : [];
    const theme = tags.find((t) => !["distilled", "p1", "p2", "p3", "common", "general"].includes(t.toLowerCase())) || "general";
    const added = await mem.add({
      text: String(rec.text || ""),
      kind: "fact",
      scope: "global",
      priority: 0,
      tags: ["iron", "distilled", theme],
      dedupeKey: "dist:p0:" + key,
      title: rec.title || "铁律 · " + theme,
      refs: [key],
    });
    if (!added.skipped) await mem.setPriority(key, 3);
    results.push({ id: key, ok: true, promoted: added.id, skipped: added.skipped === true });
  }
  return { ok: results.every((r) => r.ok), results };
}

/** 重复确认：把导入候选的 tags/refs 合并进现有 P0，候选移出暂存。 */
export async function mergeImportedCandidate(mem, candidateId, matchId) {
  const item = await getPendingCandidate(mem, candidateId);
  if (!item) return { ok: false, error: "pending-not-found" };
  const target = await mem.store.get(matchId);
  if (!target) return { ok: false, error: "match-not-found" };
  const tags = [...new Set([...(Array.isArray(target.tags) ? target.tags : []), ...(item.tags || [])])].slice(0, 12);
  const refs = [...new Set([...(Array.isArray(target.refs) ? target.refs : []), String(candidateId)])].slice(0, 20);
  await mem.store.transaction((tx) => tx.set(matchId, { ...target, tags, refs, updatedAt: Date.now() }));
  await removePendingCandidate(mem, candidateId);
  return { ok: true, merged: candidateId, into: matchId, tags };
}

/** 冲突并存：候选新建 P0，现有 P0 不动。 */
export async function coexistP0Candidate(mem, id) {
  const item = await getPendingCandidate(mem, id);
  if (!item) return { ok: false, error: "pending-not-found" };
  if (item.relation !== "conflict") return { ok: false, error: "only-conflict" };
  const added = await mem.add({
    text: String(item.text || ""),
    title: String(item.title || item.text || "").slice(0, 200),
    kind: "fact",
    scope: item.scope === "global" ? "global" : "project",
    priority: 0,
    tags: ["iron"],
    skipRuleScan: true,
    deferEmbed: true,
  });
  await removePendingCandidate(mem, id);
  return { ok: true, coexist: true, promoted: added.id, against: item.matchId };
}

export async function mergeP0Candidates(mem, ids, text) {
  const list = (Array.isArray(ids) ? ids : []).map(String).filter((x) => x.startsWith("mem:"));
  if (list.length < 2) return { ok: false, error: "至少需要 2 条候选" };
  const r = await mem.mergeRecords(list, { text: typeof text === "string" ? text : undefined, priority: 0 });
  return { ok: !!r.ok, ...r };
}

export async function resolveP0Conflict(mem, a, b, mode, text) {
  const ida = String(a || "").trim();
  const idb = String(b || "").trim();
  if (!ida || !idb) return { ok: false, error: "需要 a/b 两个 id" };
  const winner = String(mode || "").toLowerCase();
  if (winner === "keep-a") {
    await mem.setPriority(idb, 3);
    await mem.setPriority(ida, 0);
  } else if (winner === "keep-b") {
    await mem.setPriority(ida, 3);
    await mem.setPriority(idb, 0);
  } else if (winner === "merge") {
    const merged = await mergeP0Candidates(mem, [ida, idb], text);
    if (!merged.ok) return merged;
    await mem.setPriority(merged.id, 0);
  } else if (winner === "defer") {
    await deferP0Candidate(mem, ida, 7);
    await deferP0Candidate(mem, idb, 7);
  } else if (winner === "reject") {
    await rejectP0Candidate(mem, idb);
  } else {
    return { ok: false, error: "mode 只允许 keep-a/keep-b/merge/defer/reject" };
  }
  const prev = (await mem.store.get("meta:rule:conflicts")) || [];
  const row = { ts: Date.now(), resolved: true, reason: "manual-" + winner, a: ida, b: idb, winnerId: winner === "keep-b" ? idb : ida };
  await mem.store.transaction((tx) => tx.set("meta:rule:conflicts", [...(Array.isArray(prev) ? prev : []), row].slice(-50)));
  return { ok: true, mode: winner, a: ida, b: idb };
}
