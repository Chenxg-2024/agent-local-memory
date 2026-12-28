// v7 B5 patrol / periodic self-correction: scan missed-hit, false-hit, conflict, expired, wrong-project.
// Every auto-fix writes a revocable diff (before snapshot); conflicts/wrong-project go to queue (no silent fix).
function clone(v) { return JSON.parse(JSON.stringify(v)); }
const hitText = (item, text) => {
  const s = String(text || "").toLowerCase();
  const kw = (item.triggers && item.triggers.keywords) || [];
  const intents = (item.triggers && item.triggers.intents) || [];
  return kw.some((w) => s.includes(String(w).toLowerCase())) || intents.some((w) => s.includes(String(w).toLowerCase()));
};
const negOf = (t) => /不要|不得|禁止|不能|不许|严禁/.test(String(t || ""));
const normRule = (t) => String(t || "").replace(/[，。；、\s]/g, "").replace(/不要|不得|禁止|不能|不许|严禁|必须|应当|应该|务必|需要|要|请/g, "");

export function patrol(state, opts = {}) {
  const now = opts.now || Date.now();
  const validProjects = new Set(opts.validProjectIds || []);
  const maxDiffs = Number(opts.maxDiffs) > 0 ? Number(opts.maxDiffs) : 500;
  const defaultKeywords = Array.isArray(opts.defaultTriggerKeywords) ? opts.defaultTriggerKeywords.filter(Boolean) : [];
  const diffs = []; const queues = [];
  state.patrolSeq = Number(state.patrolSeq) || 0;
  const canDiff = () => ((state.patrolDiffs || []).length + diffs.length) < maxDiffs;
  const pushDiff = (bucket, itemId, action, before, after) => { if (!canDiff()) { queues.push({ type: "diff-limit", bucket, id: itemId, action }); return null; } state.patrolSeq += 1; const d = { id: "diff_" + state.patrolSeq, bucket, itemId, action, before: clone(before), after, at: now }; diffs.push(d); return d; };
  const tryReserve = (bucket, itemId, action) => { if (canDiff()) return true; queues.push({ type: "diff-limit", bucket, id: itemId, action }); return false; };
  for (const p of state.profiles || []) {
    if (p.status !== "active") continue;
    if (p.provenance === "manual" || p.provenance === "user_explicit") { queues.push({ type: "manual-protected", bucket: "profiles", id: p.id }); continue; }
    const sc = Number(p.selectionCount);
    if (Number.isFinite(sc) && sc < 10) {
      if (tryReserve("profiles", p.id, "demote-bad-profile")) {
        const before = clone(p);
        p.status = "candidate"; p.badReasons = [...(p.badReasons || []), "selection-below-10"];
        pushDiff("profiles", p.id, "demote-bad-profile", before, { status: "candidate" });
      }
      continue;
    }
    if (!Number.isFinite(sc)) queues.push({ type: "profile-selection-unknown", bucket: "profiles", id: p.id });
    if (!p.triggers) p.triggers = { intents: [], keywords: [], negative: [] };
    const negativesList = Array.isArray(p.triggers.negative) ? p.triggers.negative : [];
    if ((!Array.isArray(p.triggers.keywords) || !p.triggers.keywords.length) && defaultKeywords.length && !negativesList.length) {
      if (tryReserve("profiles", p.id, "fix-empty-triggers")) {
        const before = clone(p);
        p.triggers.keywords = defaultKeywords.slice();
        pushDiff("profiles", p.id, "fix-empty-triggers", before, { keywords: p.triggers.keywords });
      }
    } else if (!Array.isArray(p.triggers.keywords) || !p.triggers.keywords.length) {
      queues.push({ type: "empty-triggers-needs-config", bucket: "profiles", id: p.id });
    }
    for (const scn of opts.scenarios || []) {
      if (scn.expectId !== p.id) continue;
      if (!hitText(p, scn.text)) {
        const word = String(scn.addKeyword || String(scn.text).slice(0, 4)).trim();
        if (!word || word.length < 2 || word.length > 12) { queues.push({ type: "invalid-add-keyword", bucket: "profiles", id: p.id, word }); continue; }
        if (negativesList.includes(word)) { queues.push({ type: "trigger-blocked-by-negative", bucket: "profiles", id: p.id, word }); continue; }
        if (tryReserve("profiles", p.id, "add-missing-trigger")) {
          const before = clone(p);
          p.triggers.keywords = [...new Set([...(p.triggers.keywords || []), word])];
          pushDiff("profiles", p.id, "add-missing-trigger", before, { added: word });
        }
      }
    }
    for (const neg of opts.negatives || []) {
      if (neg.itemId !== p.id) continue;
      const bad = (p.triggers.keywords || []).filter((w) => String(neg.text).toLowerCase().includes(String(w).toLowerCase()));
      if (bad.length) {
        if (tryReserve("profiles", p.id, "remove-false-trigger")) {
          const before = clone(p);
          p.triggers.keywords = p.triggers.keywords.filter((w) => !bad.includes(w));
          p.triggers.negative = [...new Set([...(p.triggers.negative || []), ...bad])];
          pushDiff("profiles", p.id, "remove-false-trigger", before, { removed: bad });
        }
      }
    }
  }
  const activeRules = (state.rules || []).filter((r) => r.status === "active");
  for (let i = 0; i < activeRules.length; i++) for (let j = i + 1; j < activeRules.length; j++) {
    const a = activeRules[i], b = activeRules[j];
    if (a.projectId !== b.projectId) continue;
    if (negOf(a.text) !== negOf(b.text) && normRule(a.text) && normRule(a.text) === normRule(b.text)) {
      queues.push({ type: "conflict", ids: [a.id, b.id], projectId: a.projectId, normalized: normRule(a.text) });
    }
  }
  for (const bucket of ["memories", "rules", "profiles"]) for (const item of state[bucket] || []) {
    if (item.status !== "active") continue;
    if (item.expiresAt && Number(item.expiresAt) < now) {
      if (item.provenance === "manual" || item.provenance === "user_explicit") { queues.push({ type: "manual-protected", bucket, id: item.id }); continue; }
      if (tryReserve(bucket, item.id, "expire-item")) {
        const before = clone(item);
        item.status = "expired";
        pushDiff(bucket, item.id, "expire-item", before, { status: "expired" });
      }
    }
    if (item.projectId && validProjects.size && !validProjects.has(item.projectId)) queues.push({ type: "wrong-project", bucket, id: item.id, projectId: item.projectId });
  }
  state.patrolDiffs = [...(state.patrolDiffs || []), ...diffs];
  return { ok: true, diffs, queues, summary: { diffs: diffs.length, queues: queues.length, conflicts: queues.filter((q) => q.type === "conflict").length, wrongProject: queues.filter((q) => q.type === "wrong-project").length } };
}
export function undoDiff(state, diffId) {
  const list = state.patrolDiffs || [];
  const last = list[list.length - 1];
  if (!last || last.id !== diffId) return { ok: false, error: "only-latest-diff-undo" };
  const bucket = state[last.bucket] || [];
  const j = bucket.findIndex((x) => x.id === last.itemId);
  if (j < 0) return { ok: false, error: "item-not-found" };
  bucket[j] = last.before;
  list.pop();
  return { ok: true, undone: last };
}
