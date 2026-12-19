// 1.5.1 P0 候选提示：只读候选、7 天去重、否决后不再提示；不自动晋升。
import { distillLadder, pollutionReason, hasCompleteSemantics } from "./habits.mjs";
import { compareIronRules } from "./iron-rule.mjs";
import { p0LowValueReason, lowValueOf } from "./priority-policy.mjs";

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

async function quarantineRestoredMap(mem) {
  const raw = await mem.store.get("meta:p0:quarantineRestored");
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

/** 恢复隔离候选：仅允许当前 quarantinedCandidates 内的 ID；写入持久恢复名单后进入正常候选表。 */
export async function restoreQuarantinedCandidates(mem, ids = []) {
  const want = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean))];
  if (!want.length) return { ok: false, error: "缺少候选 id", results: [] };
  const listed = await listP0Candidates(mem);
  const qmap = new Map((listed.quarantinedCandidates || []).map((q) => [String(q.id), q]));
  const restored = await quarantineRestoredMap(mem);
  const results = [];
  for (const id of want) {
    const q = qmap.get(id);
    if (!q) { results.push({ id, ok: false, error: "not-quarantined" }); continue; }
    restored[id] = { restoredAt: Date.now(), by: "gui", reason: String(q.reason || "人工恢复") };
    results.push({ id, ok: true, restored: true, reason: String(q.reason || "") });
  }
  if (results.some((r) => r.ok)) {
    await mem.store.transaction((tx) => tx.set("meta:p0:quarantineRestored", restored));
  }
  return { ok: results.some((r) => r.ok), results };
}

/** 重新隔离：删除持久恢复名单覆盖项，使其回到隔离区。 */
export async function reisolateQuarantinedCandidates(mem, ids = []) {
  const want = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean))];
  if (!want.length) return { ok: false, error: "缺少候选 id", results: [] };
  const restored = await quarantineRestoredMap(mem);
  const results = [];
  let changed = false;
  for (const id of want) {
    if (Object.prototype.hasOwnProperty.call(restored, id)) {
      delete restored[id];
      changed = true;
      results.push({ id, ok: true, reisolated: true });
    } else {
      results.push({ id, ok: false, error: "not-restored" });
    }
  }
  if (changed) await mem.store.transaction((tx) => tx.set("meta:p0:quarantineRestored", restored));
  return { ok: results.some((r) => r.ok), results };
}

/** 直接晋升隔离候选为 P0：仅对隔离区/已恢复候选开放；显式允许污染项并移除恢复覆盖；同普通候选走冲突门+确认元数据。 */
export async function promoteQuarantinedCandidates(mem, ids = [], opts = {}) {
  const want = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean))];
  if (!want.length) return { ok: false, error: "缺少候选 id", results: [] };
  const listed = await listP0Candidates(mem);
  const qmap = new Map((listed.quarantinedCandidates || []).map((q) => [String(q.id), q]));
  const restored = await quarantineRestoredMap(mem);
  const results = [];
  let changed = false;
  for (const id of want) {
    if (!qmap.has(id) && !Object.prototype.hasOwnProperty.call(restored, id)) {
      results.push({ id, ok: false, error: "not-quarantined" });
      continue;
    }
    const r = await confirmP0Candidate(mem, id, {
      allowQuarantined: true,
      confirmedBy: opts.confirmedBy,
      confirmedAt: opts.confirmedAt,
    });
    if (r.ok && Object.prototype.hasOwnProperty.call(restored, id)) {
      delete restored[id];
      changed = true;
    }
    const first = Array.isArray(r.results) && r.results[0] ? r.results[0] : {};
    results.push({ id, ...first, ok: r.ok === true && first.ok !== false, ...(first.error ? { error: first.error } : {}) });
  }
  if (changed) await mem.store.transaction((tx) => tx.set("meta:p0:quarantineRestored", restored));
  return { ok: results.some((r) => r.ok), results };
}

export const P0_CONFLICT_PENDING = "P0_CONFLICT_PENDING";
const P0_CONFLICT_MIN_SIMILARITY = 0.85;

/** L0/L1（priority 0/1、未禁用）为最高层铁律/规律：冲突时只入待裁决队列，绝不自动改/降/删。 */
export function isLockedRuleRecord(rec) {
  if (!rec || typeof rec !== "object" || rec.disabled === true) return false;
  return Number(rec.priority) === 0 || Number(rec.priority) === 1;
}

function conflictRowMentionsId(row, id) {
  if (!row || !id) return false;
  const ids = [row.a, row.b, row.winner, row.incoming]
    .concat(Array.isArray(row.protected) ? row.protected : [], Array.isArray(row.demoted) ? row.demoted : [])
    .map(String);
  return ids.includes(String(id));
}

/**
 * 1.5.13 冲突门：目标写入/改级/晋升/编辑为 P0/P1 前检查与现有 L0/L1 的未裁决互斥冲突。
 * 1) 已有涉及目标真实 id 的未裁决行（resolved!==true）→ 继续拦截（不得绕过待裁决队列）。
 * 2) 与现有 L0/L1（priority 0/1、未禁用、非目标自身）compareIronRules：相似度≥0.85 且极性相反 → 冲突。
 * 冲突时只写 resolved:false 的待裁决行（a=现有 L0/L1、b=目标、winner=现有、incoming=目标、protected=[现有]），
 * 不写目标记录、不改/不降级现有 L0/L1。返回 {ok, conflicts} 或 {ok:false, code:P0_CONFLICT_PENDING, error, conflicts}。
 */
export async function checkRuleConflictGate(mem, opts = {}) {
  const targetPriority = Number(opts.targetPriority);
  if (!(targetPriority === 0 || targetPriority === 1)) return { ok: true, conflicts: [] };
  if (!mem || !mem.store) return { ok: true, conflicts: [] };
  if (typeof mem.store.refresh === "function") mem.store.refresh(true);
  const targetId = String(opts.id || "").trim();
  let targetText = String(opts.text || "");
  if (!targetText && targetId) {
    const self = mem.store.map ? mem.store.map.get(targetId) : null;
    if (self) targetText = String(self.text || "");
  }
  if (!targetText.trim()) return { ok: true, conflicts: [] };
  const rawRows = await mem.store.get("meta:rule:conflicts");
  const prev = Array.isArray(rawRows) ? rawRows : [];
  const conflicts = [];
  const newRows = [];
  const seenExisting = new Set();

  // 1) 已存在的未裁决行涉及目标真实 id → 记录为冲突（继续拦截）。
  if (targetId) {
    for (const row of prev) {
      if (!row || row.resolved === true) continue;
      if (!conflictRowMentionsId(row, targetId)) continue;
      conflicts.push({
        ts: row.ts || 0,
        a: String(row.a || row.winner || ""),
        b: String(row.b || row.incoming || ""),
        winner: String(row.winner || row.a || ""),
        incoming: String(row.incoming || row.b || ""),
        resolved: false,
        pendingRow: true,
        reason: row.reason || "pending-manual-review",
        similarity: Number(row.similarity) || 0,
      });
    }
  }

  // 2) 现有 L0/L1 记录（priority 0/1）互斥比较。
  for (const [rid, rec] of mem.store.map || []) {
    const ridKey = String(rid || "");
    if (!ridKey.startsWith("mem:") || !rec || typeof rec !== "object") continue;
    if (ridKey === targetId) continue;
    if (!isLockedRuleRecord(rec)) continue;
    const cmp = compareIronRules(String(rec.text || ""), targetText);
    if (cmp.relation !== "opposite" || Number(cmp.similarity) < P0_CONFLICT_MIN_SIMILARITY) continue;
    if (seenExisting.has(ridKey)) continue;
    seenExisting.add(ridKey);
    // 同一对（现有 L0/L1 + 目标）已有未裁决行则不重复追加待裁决行。
    const duplicatePending = prev.some((row) => {
      if (!row || row.resolved === true) return false;
      const ids = [row.a, row.b, row.winner, row.incoming]
        .concat(Array.isArray(row.protected) ? row.protected : [], Array.isArray(row.demoted) ? row.demoted : [])
        .map(String);
      if (!ids.includes(ridKey)) return false;
      return targetId ? ids.includes(targetId) : String(row.reason || "") === "pending-manual-review";
    }) || newRows.some((row) => String(row.a) === ridKey && String(row.incoming) === (targetId || "candidate:pending"));
    const incomingId = targetId || "candidate:pending";
    const pendingRow = {
      ts: Date.now(),
      resolved: false,
      reason: "pending-manual-review",
      a: ridKey,
      b: incomingId,
      winner: ridKey,
      incoming: incomingId,
      protected: [ridKey],
      similarity: Number(cmp.similarity.toFixed(3)),
      polarity: { existing: cmp.polarityA, incoming: cmp.polarityB },
      incomingText: targetText.slice(0, 300),
    };
    conflicts.push({
      ts: pendingRow.ts,
      a: ridKey,
      b: incomingId,
      winner: ridKey,
      incoming: incomingId,
      resolved: false,
      pendingRow: true,
      reason: pendingRow.reason,
      similarity: pendingRow.similarity,
    });
    if (!duplicatePending) newRows.push(pendingRow);
  }

  if (newRows.length) {
    await mem.store.transaction((tx) => {
      const cur = Array.isArray(tx.get("meta:rule:conflicts")) ? tx.get("meta:rule:conflicts") : [];
      tx.set("meta:rule:conflicts", [...cur, ...newRows].slice(-50));
    });
  }
  if (conflicts.length) {
    return {
      ok: false,
      code: P0_CONFLICT_PENDING,
      error: "P0_CONFLICT_PENDING：与现有 L0/L1 存在未裁决互斥冲突，请先运行 memory p0-candidates 或 GUI 冲突裁决面板 /api/p0/conflicts/resolve 裁决",
      conflicts,
    };
  }
  return { ok: true, conflicts: [] };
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
    list = (r.candidatesP0 || []).map((c) => ({
      id: c.id, theme: c.theme, score: c.score, text: c.text, title: c.title, tags: c.tags, scope: c.scope, refs: c.refs,
      ...(c.restoredFromQuarantine === true ? { restoredFromQuarantine: true, quarantineReason: String(c.quarantineReason || ""), restoredAt: Number(c.restoredAt) || 0 } : {}),
    }));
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
    const body = String(c.text || c.excerpt || "").trim();
    if (body && c.restoredFromQuarantine !== true && (p0LowValueReason(body, String(c.title || "")) || !hasCompleteSemantics(body, String(c.title || "")))) return false;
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
      aKind: recA ? String(recA.kind || "fact") : "",
      bKind: recB ? String(recB.kind || "fact") : "",
      aScope: recA ? String(recA.scope || "") : "",
      bScope: recB ? String(recB.scope || "") : "",
      aSource: recA ? String(recA.source || "") : "",
      bSource: recB ? String(recB.source || "") : "",
      reason: row.reason || (row.resolved ? "resolved" : "pending"),
      similarity: row.similarity == null ? null : Number(row.similarity),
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
  const pendingLow = item.lowValueManual === true ? "人工标记为低价值内容" : p0LowValueReason(item.text || "", item.title || "");
  if (pendingLow) return { ok: false, error: "low-value", detail: pendingLow };
  if (item.relation === "conflict" && item.matchId) {
    // 导入冲突候选的“替换”本身就是用户显式确认路径（保护条需 replace:true 二次确认），保留既有 transfer 行为。
    if (item.protected && opts.replace !== true) return { ok: false, error: "protected-needs-replace", protected: true };
    await mem.demoteRule(item.matchId, { level: 3, reason: "import-replaced" });
  } else {
    // 1.5.13：其它 pending 候选产物晋升 P0 前走冲突门；涉及 L0/L1 互斥冲突只入待裁决队列，不写 P0、不移除候选。
    const gate = await checkRuleConflictGate(mem, { id: "", text: String(item.text || ""), targetPriority: 0 });
    if (!gate.ok) return { ok: false, error: P0_CONFLICT_PENDING, conflicts: gate.conflicts };
  }
  const confirmMeta = opts.confirmedBy
    ? { confirmedBy: opts.confirmedBy, confirmedAt: opts.confirmedAt || new Date().toISOString() }
    : {};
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
    ...confirmMeta,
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
  const restoredQuarantine = await quarantineRestoredMap(mem);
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
    const isRestored = Object.prototype.hasOwnProperty.call(restoredQuarantine, String(key));
    if (polluted && opts.allowQuarantined !== true && !isRestored) {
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
    const low = lowValueOf(rec);
    if (low.lowValue) {
      results.push({ id: key, ok: false, error: "low-value", detail: low.lowValueReason });
      continue;
    }
    // 1.5.13：晋升 P0 前冲突门——与现有 L0/L1 未裁决互斥冲突只入待裁决队列，不写 P0、不降原 P1。
    const gate = await checkRuleConflictGate(mem, { id: key, text: String(rec.text || ""), targetPriority: 0 });
    if (!gate.ok) {
      results.push({ id: key, ok: false, error: P0_CONFLICT_PENDING, conflicts: gate.conflicts });
      continue;
    }
    const tags = Array.isArray(rec.tags) ? rec.tags.map(String) : [];
    const theme = tags.find((t) => !["distilled", "p1", "p2", "p3", "common", "general"].includes(t.toLowerCase())) || "general";
    const confirmMeta = opts.confirmedBy
      ? { confirmedBy: opts.confirmedBy, confirmedAt: opts.confirmedAt || new Date().toISOString() }
      : {};
    const added = await mem.add({
      text: String(rec.text || ""),
      kind: "fact",
      scope: "global",
      priority: 0,
      tags: polluted ? ["iron", "distilled", theme, "quarantine-restored"] : ["iron", "distilled", theme],
      dedupeKey: "dist:p0:" + key,
      title: rec.title || "铁律 · " + theme,
      refs: [key],
      ...confirmMeta,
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
  const low = lowValueOf({ text: item.text || "", title: item.title || "", lowValueManual: item.lowValueManual === true });
  if (low.lowValue) return { ok: false, error: "low-value", detail: low.lowValueReason };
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
  if (winner === "keep-a" || winner === "keep-b") {
    const winId = winner === "keep-a" ? ida : idb;
    if (mem.store && typeof mem.store.refresh === "function") mem.store.refresh(true);
    const winRec = mem.store && mem.store.map ? mem.store.map.get(winId) : null;
    if (winRec && Number(winRec.priority) !== 0) {
      const low = lowValueOf(winRec);
      if (low.lowValue) return { ok: false, error: "low-value", detail: low.lowValueReason };
    }
  }
  if (winner === "keep-a") {
    await mem.setPriority(idb, 3);
    const wr = await mem.setPriority(ida, 0);
    if (wr.ok === false) return wr;
  } else if (winner === "keep-b") {
    await mem.setPriority(ida, 3);
    const wr = await mem.setPriority(idb, 0);
    if (wr.ok === false) return wr;
  } else if (winner === "merge") {
    const merged = await mergeP0Candidates(mem, [ida, idb], text);
    if (!merged.ok) return merged;
    const wr = await mem.setPriority(merged.id, 0);
    if (wr.ok === false) return wr;
  } else if (winner === "defer") {
    await deferP0Candidate(mem, ida, 7);
    await deferP0Candidate(mem, idb, 7);
  } else if (winner === "reject") {
    await rejectP0Candidate(mem, idb);
  } else {
    return { ok: false, error: "mode 只允许 keep-a/keep-b/merge/defer/reject" };
  }
  const prevRaw = (await mem.store.get("meta:rule:conflicts")) || [];
  const prev = Array.isArray(prevRaw) ? prevRaw : [];
  const now = Date.now();
  // 1.5.13：人工裁决后，把同一对涉及的未裁决行（resolved:false）标记 resolved:true，再追加裁决记录。
  const marked = prev.map((row) => {
    if (!row || row.resolved === true) return row;
    const ids = [row.a, row.b, row.winner, row.incoming]
      .concat(Array.isArray(row.protected) ? row.protected : [], Array.isArray(row.demoted) ? row.demoted : [])
      .map(String);
    if (!(ids.includes(ida) && ids.includes(idb))) return row;
    return { ...row, resolved: true, resolvedAt: now, resolvedBy: "manual-" + winner, resolveMode: winner };
  });
  const row = { ts: now, resolved: true, reason: "manual-" + winner, a: ida, b: idb, winnerId: winner === "keep-b" ? idb : ida };
  await mem.store.transaction((tx) => tx.set("meta:rule:conflicts", [...marked, row].slice(-50)));
  return { ok: true, mode: winner, a: ida, b: idb };
}
