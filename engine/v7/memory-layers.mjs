// v7 C1-C4 memory layers: project memory M, user profiles H, project strategies T, R0/R1 rules.
// Manual/user_explicit content is protected from auto mutation; tombstones prevent resurrection.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const R0_BUILTIN = [
  { id: "r0_builtin_decision", layer: "R0", scope: "global", status: "active", provenance: "builtin", text: "决策：用户名、密码、邮箱、账号注册、系统初始化等身份类决策必须用户本人决定并当轮明确同意。" },
  { id: "r0_builtin_integrity", layer: "R0", scope: "global", status: "active", provenance: "builtin", text: "任务完整性：每次任务必须一次做完，不留尾巴，未完成不得汇报完成。" },
  { id: "r0_builtin_governance", layer: "R0", scope: "global", status: "active", provenance: "builtin", text: "项目治理：根目录只放 AGENTS.md、progress.md 与六目录，资产归位登记台账。" },
  { id: "r0_builtin_memory", layer: "R0", scope: "global", status: "active", provenance: "builtin", text: "记忆边界与写入三问：三问全为是才允许写入持久记忆，禁止写入任务进度/路径/日志。" },
  { id: "r0_builtin_language", layer: "R0", scope: "global", status: "active", provenance: "builtin", text: "语言：内部推理与最终回复必须使用中文（代码、路径、命令、技术专有名词可保留原文）。" },
];

export const PROFILE_SKILLS = {
  "report-html-signature": "watermark-author",
  "report-conclusion-first": "report",
  "code-test-first": "test-driven-development",
};

let seq = 0;
function nextId(prefix) { seq += 1; return prefix + "_" + Date.now().toString(36) + "_" + seq; }
const clone = (v) => JSON.parse(JSON.stringify(v));
const normKey = (s) => String(s == null ? "" : s).replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
const negOf = (t) => /不要|不得|禁止|不能|不许|严禁/.test(String(t || ""));
const normRule = (t) => String(t || "").replace(/[，。；、\s]/g, "").replace(/不要|不得|禁止|不能|不许|严禁|必须|应当|应该|务必|需要|要|请|先|再|也|都/g, "");
export function rulesConflict(a, b) { return negOf(a) !== negOf(b) && !!normRule(a) && normRule(a) === normRule(b); }

export function createMemoryState(opts = {}) {
  return {
    version: 1,
    opts: { memoryHotQuota: Number(opts.memoryHotQuota) > 0 ? Number(opts.memoryHotQuota) : 30, candidateCap: Number(opts.candidateCap) > 0 ? Number(opts.candidateCap) : 200 },
    projects: {},
    profiles: [],
    r0: { builtin: clone(R0_BUILTIN), active: [], candidates: [] },
    candidates: { M: [], R1: [], H: [] },
    conflictQueue: [],
    tombstoneProjects: [],
    history: [],
  };
}

export function addProject(state, p = {}) {
  if (!p.id) return { ok: false, error: "project-id-required" };
  if (state.projects[p.id] && state.projects[p.id].deleted) return { ok: false, error: "project-deleted" };
  if (!state.projects[p.id]) {
    state.projects[p.id] = { id: p.id, name: p.name || p.id, path: p.path || "", aliases: p.aliases || [], inheritFrom: p.inheritFrom || null, optOutRuleIds: [], memories: [], cold: [], rules: [], strategies: [], tombstones: [], deleted: false, createdAt: p.now || Date.now() };
  } else if (p.inheritFrom !== undefined) {
    state.projects[p.id].inheritFrom = p.inheritFrom;
  }
  return { ok: true, project: state.projects[p.id] };
}

export function addRule(state, projectId, rule = {}) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const text = String(rule.text || "").trim();
  if (!text) return { ok: false, error: "empty-rule" };
  const manual = rule.provenance === "manual" || rule.provenance === "user_explicit";
  const active = proj.rules.filter((r) => r.status === "active");
  const dup = active.find((r) => r.text === text);
  if (dup) return { ok: true, duplicate: true, id: dup.id, item: dup };
  if (!manual) {
    const conflict = active.find((r) => rulesConflict(r.text, text));
    if (conflict) {
      const nk = normRule(text);
      const dupQ = state.conflictQueue.find((q) => q.projectId === projectId && normRule(q.candidate.text) === nk);
      if (dupQ) return { ok: false, conflict: true, duplicate: true, queueId: dupQ.id };
      const q = { id: nextId("cq"), type: "r1-conflict", projectId, existingId: conflict.id, candidate: { text, provenance: rule.provenance || "auto", evidenceRefs: rule.evidenceRefs || [] }, at: rule.now || Date.now() };
      state.conflictQueue.push(q);
      return { ok: false, conflict: true, queueId: q.id };
    }
  }
  const item = { id: rule.id || nextId("r1"), scope: "project", layer: "R1", projectId, status: rule.status === "candidate" ? "candidate" : "active", provenance: rule.provenance || "auto", text, evidenceRefs: (rule.evidenceRefs || []).map((e) => ({ ...e, quote: String(e.quote || "").slice(0, 500) })), frequency: rule.frequency || 1, sourceRef: rule.sourceRef || "", updatedAt: rule.now || Date.now() };
  proj.rules.push(item);
  state.history.push({ id: "h_" + (state.history.length + 1), action: "add-rule", projectId, itemId: item.id, at: item.updatedAt });
  if (manual && active.some((r) => rulesConflict(r.text, text))) {
    return { ok: true, item, warning: "manual-conflict-notice", conflictIds: active.filter((r) => rulesConflict(r.text, text)).map((r) => r.id) };
  }
  return { ok: true, item };
}
export function resolveConflict(state, queueId, action, opts = {}) {
  const idx = (state.conflictQueue || []).findIndex((q) => q.id === queueId);
  if (idx < 0) return { ok: false, error: "queue-not-found" };
  if (opts.by !== "user") return { ok: false, error: "manual-approval-required" };
  const q = state.conflictQueue[idx];
  if (action === "approve") {
    const proj = state.projects[q.projectId];
    const item = { id: nextId("r1"), scope: "project", layer: "R1", projectId: q.projectId, status: "active", provenance: "manual", text: q.candidate.text, evidenceRefs: q.candidate.evidenceRefs || [], frequency: 1, approvedFromConflict: queueId, updatedAt: Date.now() };
    proj.rules.push(item);
    state.conflictQueue.splice(idx, 1);
    state.history.push({ id: "h_" + (state.history.length + 1), action: "resolve-conflict-approve", projectId: q.projectId, itemId: item.id, at: Date.now() });
    return { ok: true, resolved: "approved", item };
  }
  if (action === "reject") {
    state.conflictQueue.splice(idx, 1);
    state.history.push({ id: "h_" + (state.history.length + 1), action: "resolve-conflict-reject", projectId: q.projectId, at: Date.now() });
    return { ok: true, resolved: "rejected" };
  }
  return { ok: false, error: "bad-action" };
}

export function addMemory(state, projectId, mem = {}, opts = {}) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const text = String(mem.text || "").trim();
  if (!text) return { ok: false, error: "empty-memory" };
  const k = normKey(text);
  if (proj.tombstones.some((t) => t.norm === k)) return { ok: false, blocked: true, error: "tombstone-blocks-resurrection" };
  if (proj.cold.some((x) => normKey(x.text) === k)) return { ok: false, blocked: true, error: "exists-in-cold" };
  const dup = proj.memories.find((x) => normKey(x.text) === k && x.status !== "deleted");
  if (dup) return { ok: true, duplicate: true, id: dup.id, item: dup };
  const manual = mem.provenance === "manual" || mem.provenance === "user_explicit";
  const status = manual || mem.status !== "candidate" ? "active" : "candidate";
  const item = { id: mem.id || nextId("m"), scope: "project", layer: "M", projectId, status, provenance: mem.provenance || "auto", text, frequency: mem.frequency || 1, evidenceRefs: (mem.evidenceRefs || []).map((e) => ({ ...e, quote: String(e.quote || "").slice(0, 500) })), derivedFrom: mem.derivedFrom || "", supersedes: mem.supersedes || null, acceptedBy: manual ? "manual" : "implicit", updatedAt: mem.updatedAt || opts.now || Date.now() };
  proj.memories.push(item);
  state.history.push({ id: "h_" + (state.history.length + 1), action: "add-memory", projectId, itemId: item.id, at: item.updatedAt });
  if (opts.warnOnlyBudget) {
    const hot = proj.memories.filter((x) => x.status === "active" && !x.cold).length;
    if (hot > state.opts.memoryHotQuota) return { ok: true, item, saved: true, warnings: ["over-quota-notice"] };
  }
  return { ok: true, item, saved: true };
}

export function enforceQuota(state, projectId) {
  const proj = state.projects[projectId];
  if (!proj) return { ok: false, error: "project-not-found" };
  const quota = state.opts.memoryHotQuota;
  const hot = proj.memories.filter((m) => m.status === "active" && !m.cold);
  const moved = [];
  if (hot.length > quota) {
    const candidates = hot.filter((m) => m.provenance !== "manual" && m.provenance !== "user_explicit").sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    for (const m of candidates) {
      if (hot.length - moved.length <= quota) break;
      m.cold = true; m.coldAt = Date.now();
      proj.cold.push(m); moved.push(m.id);
    }
  }
  proj.memories = proj.memories.filter((m) => m.status !== "cold" && !m.cold);
  return { ok: true, moved, hot: proj.memories.filter((m) => m.status === "active").length, cold: proj.cold.length };
}

export function searchMemory(state, projectId, query) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found", hits: [] };
  const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const match = (m) => m.status === "active" && (terms.length === 0 || terms.some((t) => String(m.text).toLowerCase().includes(t)));
  const hot = proj.memories.filter(match).map((m) => ({ ...m, cold: false }));
  const cold = proj.cold.filter(match).map((m) => ({ ...m, cold: true }));
  return { ok: true, hits: [...hot, ...cold], hot: hot.length, cold: cold.length };
}
export function restoreCold(state, projectId, id) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const i = proj.cold.findIndex((m) => m.id === id);
  if (i < 0) return { ok: false, error: "cold-not-found" };
  const m = proj.cold[i];
  proj.cold.splice(i, 1);
  const maxTs = Math.max(Date.now(), ...proj.memories.map((x) => Number(x.updatedAt) || 0), ...proj.cold.map((x) => Number(x.updatedAt) || 0));
  m.cold = false; m.status = "active"; m.restoredAt = Date.now(); m.updatedAt = maxTs + 1;
  proj.memories.push(m);
  enforceQuota(state, projectId);
  return { ok: true, item: m };
}
export function correctMemory(state, projectId, id, correction = {}) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const by = correction.by || "auto";
  const all = [...proj.memories, ...proj.cold];
  const old = all.find((m) => m.id === id);
  if (!old) return { ok: false, error: "memory-not-found" };
  if ((old.provenance === "manual" || old.provenance === "user_explicit") && by !== "user") return { ok: false, error: "manual-protected" };
  const newText = String(correction.text || "").trim();
  if (!newText) return { ok: false, error: "empty-correction" };
  const k = normKey(newText);
  const oldNorm = normKey(old.text);
  if (k === oldNorm) return { ok: true, noop: true, unchanged: true, id, old: { id, status: old.status }, new: old };
  if (proj.tombstones.some((t) => t.norm === k)) return { ok: false, error: "tombstone-blocks-resurrection" };
  if (proj.cold.some((x) => normKey(x.text) === k)) return { ok: false, error: "exists-in-cold" };
  if (proj.memories.some((x) => x.id !== id && normKey(x.text) === k)) return { ok: false, error: "duplicate-memory" };
  old.status = "superseded"; old.updatedAt = Date.now();
  proj.memories = proj.memories.filter((m) => m.id !== id);
  proj.cold = proj.cold.filter((m) => m.id !== id);
  if (!proj.tombstones.some((t) => t.norm === oldNorm)) proj.tombstones.push({ norm: oldNorm, text: old.text, deletedAt: Date.now(), by, reason: "superseded-by-correction" });
  const added = addMemory(state, projectId, { text: newText, provenance: by === "user" ? "user_explicit" : "auto", evidenceRefs: [{ messageId: correction.messageId || "user-correction", session: correction.session || "user-correction", ts: correction.at || Date.now(), quote: newText.slice(0, 500) }], now: Date.now() });
  proj.strategies = (proj.strategies || []).filter((s) => normKey(s.text) !== oldNorm);
  if (added.ok && added.item) {
    added.item.supersedes = id; old.supersededBy = added.item.id;
    const kws = strategyKeywords(added.item.text);
    const nn = normKey(added.item.text);
    if (kws.length && !proj.tombstones.some((t) => t.norm === nn) && !proj.strategies.some((s) => normKey(s.text) === nn)) {
      proj.strategies.push({ id: "t_" + added.item.id, layer: "T", scope: "project", projectId, status: "active", condition: { intents: [], keywords: kws, fileExts: [], tools: [] }, text: added.item.text, sourceRef: added.item.id, sourceLayer: "M", updatedAt: Date.now() });
    }
  }
  enforceQuota(state, projectId);
  state.history.push({ id: "h_" + (state.history.length + 1), action: "correct-memory", projectId, itemId: id, newId: added.item && added.item.id, at: Date.now() });
  return { ok: added.ok, old: { id, status: old.status }, new: added.item || null };
}
export function deleteMemory(state, projectId, id, opts = {}) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const pool = [...proj.memories, ...proj.cold];
  const item = pool.find((m) => m.id === id);
  if (!item) return { ok: false, error: "memory-not-found" };
  if ((item.provenance === "manual" || item.provenance === "user_explicit") && (opts.by || "auto") !== "user") return { ok: false, error: "manual-protected" };
  proj.memories = proj.memories.filter((m) => m.id !== id);
  proj.cold = proj.cold.filter((m) => m.id !== id);
  const k = normKey(item.text);
  if (!proj.tombstones.some((t) => t.norm === k)) proj.tombstones.push({ norm: k, text: item.text, deletedAt: Date.now(), by: opts.by || "user" });
  proj.strategies = (proj.strategies || []).filter((s) => normKey(s.text) !== k);
  state.history.push({ id: "h_" + (state.history.length + 1), action: "delete-memory-tombstone", projectId, itemId: id, at: Date.now() });
  return { ok: true, tombstone: true, norm: k };
}
export function deleteProject(state, projectId, opts = {}) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const backupDir = opts.backupDir || opts.dataDir || ".";
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date(opts.now || Date.now()).toISOString().replace(/[:.]/g, "-");
  const backupPath = join(backupDir, "project-" + projectId + "-" + stamp + ".json");
  const snapshot = { schema: "alm.v7.project-backup/1", projectId, deletedAt: new Date(opts.now || Date.now()).toISOString(), project: clone(proj) };
  const body = JSON.stringify(snapshot, null, 2);
  const tmpBackup = backupPath + ".tmp";
  writeFileSync(tmpBackup, body, "utf8");
  renameSync(tmpBackup, backupPath);
  proj.deleted = true; proj.deletedAt = Date.now();
  proj.memories = []; proj.cold = []; proj.rules = []; proj.strategies = [];
  state.tombstoneProjects.push({ projectId, at: Date.now(), backupPath });
  state.history.push({ id: "h_" + (state.history.length + 1), action: "delete-project-backup", projectId, backupPath, at: Date.now() });
  return { ok: true, backupPath, backupBytes: Buffer.byteLength(body, "utf8") };
}
export function effectiveRules(state, projectId) {
  const chain = []; let cur = state.projects[projectId]; let guard = 0;
  while (cur && guard++ < 20) { chain.push(cur.id); cur = cur.inheritFrom ? state.projects[cur.inheritFrom] : null; }
  const optOut = new Set((state.projects[projectId] && state.projects[projectId].optOutRuleIds) || []);
  const rules = [];
  for (const pid of chain) for (const r of (state.projects[pid] && state.projects[pid].rules) || []) if (r.status === "active" && !optOut.has(r.id)) rules.push(r);
  return { chain, rules };
}
export function optOutRule(state, projectId, ruleId) {
  const proj = state.projects[projectId];
  if (!proj) return { ok: false, error: "project-not-found" };
  proj.optOutRuleIds = [...new Set([...(proj.optOutRuleIds || []), ruleId])];
  return { ok: true, optOutRuleIds: proj.optOutRuleIds };
}
export function loadProject(state, projectId) {
  const proj = state.projects[projectId];
  if (!proj) return { ok: false, error: "project-not-found" };
  if (proj.deleted) return { ok: false, error: "project-deleted" };
  const eff = effectiveRules(state, projectId);
  return { ok: true, projectId, memories: proj.memories.filter((m) => m.status === "active"), coldCount: proj.cold.length, rules: eff.rules, strategies: (proj.strategies || []).filter((s) => s.status === "active"), chain: eff.chain };
}
export function importDistill(state, projectId, distilled, opts = {}) {
  const proj = state.projects[projectId];
  if (!proj || proj.deleted) return { ok: false, error: "project-not-found" };
  const now = opts.now || Date.now();
  const res = { memories: 0, memorySkipped: 0, rules: 0, rulesConflict: 0, strategies: 0, r0Candidates: 0, candidatesM: 0, candidatesR1: 0, candidatesTrimmed: 0 };
  state.candidates = state.candidates || { M: [], R1: [], H: [] };
  const accepted = [];
  for (const m of distilled.memories || []) {
    if (m.status !== "active") {
      const nk = normKey(m.text);
      if (nk && !proj.tombstones.some((t) => t.norm === nk) && !state.candidates.M.some((c) => c.projectId === projectId && normKey(c.text) === nk)) { state.candidates.M.push({ id: m.id, projectId, layer: "M", status: "candidate", text: String(m.text).slice(0, 200), evidenceRefs: m.evidenceRefs || [], derivedFrom: m.derivedFrom || "", updatedAt: now }); res.candidatesM++; }
      continue;
    }
    const w = addMemory(state, projectId, { ...m, updatedAt: now }, { now });
    if (w.ok && !w.duplicate) { res.memories++; accepted.push({ layer: "M", item: w.item }); } else res.memorySkipped++;
  }
  for (const r of distilled.rules || []) {
    if (r.status !== "active") {
      const nk = normKey(r.text);
      if (nk && !state.candidates.R1.some((c) => c.projectId === projectId && normKey(c.text) === nk)) { state.candidates.R1.push({ id: r.id, projectId, layer: "R1", status: "candidate", text: String(r.text).slice(0, 120), evidenceRefs: r.evidenceRefs || [], derivedFrom: r.derivedFrom || "", updatedAt: now }); res.candidatesR1++; }
      continue;
    }
    const w = addRule(state, projectId, { ...r, now });
    if (w.ok && !w.duplicate) { res.rules++; accepted.push({ layer: "R1", item: w.item }); } else if (w.conflict) res.rulesConflict++;
  }
  for (const { layer, item } of accepted) {
    const keywords = strategyKeywords(item.text);
    if (!keywords.length) continue;
    const nk = normKey(item.text);
    if (proj.tombstones.some((t) => t.norm === nk)) continue;
    if (proj.strategies.some((x) => normKey(x.text) === nk && x.sourceLayer === layer)) continue;
    proj.strategies.push({ id: "t_" + item.id, layer: "T", scope: "project", projectId, status: "active", condition: { intents: [], keywords, fileExts: [], tools: [] }, text: item.text, sourceRef: item.id, sourceLayer: layer, updatedAt: now });
    res.strategies++;
  }
  for (const c of distilled.r0Candidates || []) {
    const r = submitR0Candidate(state, c.text, c.evidenceRefs || []);
    if (r.ok && !r.duplicate) res.r0Candidates++;
  }
  enforceQuota(state, projectId);
  const cap = Number(state.opts && state.opts.candidateCap) > 0 ? Number(state.opts.candidateCap) : 200;
  for (const layer of ["M", "R1"]) {
    const list = state.candidates[layer];
    const idxs = [];
    for (let i = 0; i < list.length; i++) if (list[i].projectId === projectId) idxs.push(i);
    if (idxs.length > cap) {
      const remove = idxs.slice(0, idxs.length - cap);
      for (const i of remove.reverse()) list.splice(i, 1);
      res.candidatesTrimmed += remove.length;
    }
  }
  return { ok: true, ...res };
}

const STRATEGY_MAP = [
  [/发布|上线|change-gate/i, ["发布", "上线", "change-gate"]],
  [/线下|销售/, ["线下", "销售", "报表"]],
  [/口径|GMV/i, ["口径", "GMV", "销售分析"]],
  [/备份|清理/, ["备份", "清理"]],
  [/ALM|插件|plugin/i, ["ALM", "插件", "plugin"]],
];
export function strategyKeywords(text) {
  const out = [];
  for (const [re, kws] of STRATEGY_MAP) if (re.test(String(text || ""))) out.push(...kws);
  return [...new Set(out)];
}
// T strategies are created only inside importDistill from accepted (stored, non-duplicate, non-tombstoned) items.

export function registerProfiles(state, profiles, opts = {}) {
  const added = [];
  state.candidates = state.candidates || { M: [], R1: [], H: [] };
  for (const p of profiles || []) {
    if (p.status !== "active") {
      if (!state.candidates.H.some((c) => (c.groupKey && c.groupKey === p.groupKey) || c.id === p.id)) {
        state.candidates.H.push({ id: p.id, groupKey: p.groupKey, layer: "H", scope: "user", status: "candidate", rule: p.rule, text: p.rule, triggers: p.triggers || {}, selectionCount: p.selectionCount || 0, frequency: p.frequency || 0, provenance: p.provenance || "auto", skill: PROFILE_SKILLS[p.groupKey] || "", evidenceRefs: p.evidenceRefs || [], score: p.score, llmStatus: p.llmStatus || "", updatedAt: opts.now || Date.now() });
        const capH = Number(state.opts && state.opts.candidateCap) > 0 ? Number(state.opts.candidateCap) : 200;
        if (state.candidates.H.length > capH) state.candidates.H.splice(0, state.candidates.H.length - capH);
      }
      continue;
    }
    const exists = state.profiles.find((x) => x.id === p.id || (x.groupKey && x.groupKey === p.groupKey && x.status === "active"));
    if (exists) continue;
    const item = { ...clone(p), scope: "user", layer: "H", skill: PROFILE_SKILLS[p.groupKey] || "", hits: 0, ignores: 0, mergedFrom: [], registeredAt: opts.now || Date.now() };
    state.profiles.push(item); added.push(item.id);
  }
  return { ok: true, added };
}
export function matchProfiles(state, query = {}) {
  const text = String(query.text || "").toLowerCase();
  const fileExt = String(query.fileExt || "").toLowerCase();
  const tool = String(query.tool || "").toLowerCase();
  return (state.profiles || []).filter((p) => p.status === "active").filter((p) => {
    const tr = p.triggers || {};
    if ((tr.negative || []).some((w) => w && text.includes(String(w).toLowerCase()))) return false;
    if (fileExt && (tr.fileExts || []).some((x) => String(x).toLowerCase() === fileExt)) return true;
    if (tool && (tr.tools || []).some((x) => String(x).toLowerCase() === tool)) return true;
    if (query.intent && (tr.intents || []).includes(query.intent)) return true;
    return (tr.keywords || []).some((w) => w && text.includes(String(w).toLowerCase()));
  }).map((p) => ({ profileId: p.id, layer: "H", rule: p.rule, text: p.rule, skill: p.skill || null, callSkill: p.skill || null, groupKey: p.groupKey }));
}
export function feedbackProfile(state, id, action, opts = {}) {
  const p = (state.profiles || []).find((x) => x.id === id);
  if (!p) return { ok: false, error: "profile-not-found" };
  if (action === "hit") { p.hits = (p.hits || 0) + 1; return { ok: true, id, hits: p.hits, ignores: p.ignores || 0 }; }
  if (action === "ignore") { p.ignores = (p.ignores || 0) + 1; return { ok: true, id, hits: p.hits || 0, ignores: p.ignores }; }
  if (action === "revoke") {
    if ((p.provenance === "manual" || p.provenance === "user_explicit") && (opts.by || "auto") !== "user") return { ok: false, error: "manual-protected" };
    p.status = "revoked"; p.revokedBy = opts.by || "auto"; return { ok: true, id, status: "revoked" };
  }
  return { ok: false, error: "bad-action" };
}
export function mergeProfiles(state, idA, idB, opts = {}) {
  const a = (state.profiles || []).find((x) => x.id === idA);
  const b = (state.profiles || []).find((x) => x.id === idB);
  if (!a || !b || a === b) return { ok: false, error: "profile-not-found" };
  if ((a.provenance === "manual" || a.provenance === "user_explicit" || b.provenance === "manual" || b.provenance === "user_explicit") && (opts.by || "auto") !== "user") return { ok: false, error: "manual-protected" };
  if (String(a.rule) !== String(b.rule)) return { ok: false, error: "profile-rule-conflict" };
  a.frequency = (Number(a.frequency) || 0) + (Number(b.frequency) || 0);
  a.selectionCount = Math.max(Number(a.selectionCount) || 0, Number(b.selectionCount) || 0);
  const kw = [...new Set([...((a.triggers && a.triggers.keywords) || []), ...((b.triggers && b.triggers.keywords) || [])])];
  a.triggers = { ...(a.triggers || {}), keywords: kw };
  a.mergedFrom = [...new Set([...(a.mergedFrom || []), b.id, ...(b.mergedFrom || [])])];
  b.status = "merged"; b.mergedInto = a.id;
  state.history.push({ id: "h_" + (state.history.length + 1), action: "merge-profiles", itemId: a.id, mergedId: b.id, at: Date.now() });
  return { ok: true, id: a.id, merged: b.id, frequency: a.frequency, keywords: a.triggers.keywords };
}
export function submitR0Candidate(state, text, evidenceRefs = []) {
  const clean = String(text || "").trim();
  if (!clean) return { ok: false, error: "empty-candidate" };
  const k = normKey(clean);
  const dup = (state.r0.candidates || []).find((x) => normKey(x.text) === k);
  if (dup) return { ok: true, duplicate: true, id: dup.id, candidate: dup };
  const c = { id: nextId("r0c"), layer: "R0", scope: "global", status: "candidate", requiresApproval: true, provenance: "governance_candidate", text: clean, evidenceRefs: clone(evidenceRefs), createdAt: Date.now() };
  state.r0.candidates.push(c);
  return { ok: true, id: c.id, candidate: c };
}
export function approveR0Candidate(state, candidateId, opts = {}) {
  const c = (state.r0.candidates || []).find((x) => x.id === candidateId);
  if (!c) return { ok: false, error: "candidate-not-found" };
  if (opts.by !== "user") return { ok: false, error: "manual-approval-required" };
  const fullQuote = (c.evidenceRefs || []).map((r) => String(r.quote || "")).join(" | ");
  if (opts.approve === true && fullQuote.length > 120 && opts.ackFullQuote !== true) return { ok: false, error: "full-quote-review-required", quoteLength: fullQuote.length };
  if (c.status === "approved") {
    if (opts.approve === false) return { ok: false, error: "already-approved" };
    return { ok: true, approved: true, duplicate: true, id: c.approvedId };
  }
  if (c.status === "rejected") return { ok: false, error: "candidate-rejected" };
  if (opts.approve !== true) { c.status = "rejected"; return { ok: true, approved: false, status: "rejected" }; }
  const item = { id: nextId("r0"), layer: "R0", scope: "global", status: "active", provenance: "manual", text: c.text, evidenceRefs: c.evidenceRefs, approvedBy: "user", approvedAt: Date.now() };
  c.status = "approved"; c.approvedId = item.id;
  state.r0.active.push(item);
  return { ok: true, approved: true, id: item.id, item };
}
export function revokeR0(state, id, opts = {}) {
  if ((opts.by || "auto") !== "user") return { ok: false, error: "manual-protected" };
  const i = (state.r0.active || []).findIndex((x) => x.id === id);
  if (i < 0) return { ok: false, error: "r0-active-not-found" };
  state.r0.active[i].status = "revoked";
  return { ok: true, id, status: "revoked" };
}
export function renderAllRules(state, projectId) {
  const eff = effectiveRules(state, projectId);
  const activeR0 = (state.r0.active || []).filter((r) => r.status === "active");
  const builtin = (state.r0.builtin || []).filter((r) => r.status === "active");
  return { builtin, activeR0, rules: eff.rules, truncated: false, counts: { builtin: builtin.length, activeR0: activeR0.length, projectRules: eff.rules.length } };
}
export function saveMemoryState(file, state) { const body = JSON.stringify(state, null, 2); const tmp = file + ".tmp"; writeFileSync(tmp, body, "utf8"); renameSync(tmp, file); return { ok: true, file, bytes: Buffer.byteLength(body, "utf8") }; }
export function loadMemoryState(file) { if (!existsSync(file)) return null; return JSON.parse(readFileSync(file, "utf8")); }
export function approveCandidate(state, layer, candidateId, opts = {}) {
  if (opts.by !== "user") return { ok: false, error: "manual-approval-required" };
  const bucket = state.candidates && state.candidates[layer];
  if (!bucket) return { ok: false, error: "bad-layer" };
  const idx = bucket.findIndex((c) => c.id === candidateId);
  if (idx < 0) return { ok: false, error: "candidate-not-found" };
  const c = bucket[idx];
  state.history = state.history || [];
  const evSummary = { evidenceCount: (c.evidenceRefs || []).length, text: String(c.text || c.rule || "").slice(0, 120) };
  if (opts.approve !== true) {
    bucket.splice(idx, 1);
    state.history.push({ id: "h_" + (state.history.length + 1), action: "reject-candidate", layer, itemId: candidateId, by: opts.by, at: Date.now(), ...evSummary });
    return { ok: true, approved: false, status: "rejected" };
  }
  let result;
  if (layer === "M") {
    const w = addMemory(state, c.projectId, { text: c.text, provenance: "manual", status: "active", evidenceRefs: c.evidenceRefs, updatedAt: Date.now() });
    if (!w.ok) return { ok: false, error: w.error, candidateKept: true };
    enforceQuota(state, c.projectId);
    result = { ok: true, approved: true, layer, item: w.item || null };
  } else if (layer === "R1") {
    const w = addRule(state, c.projectId, { text: c.text, provenance: "manual", evidenceRefs: c.evidenceRefs || [], now: Date.now() });
    if (!w.ok) return { ok: false, error: w.error, conflict: !!w.conflict, queueId: w.queueId || "", candidateKept: true };
    result = { ok: true, approved: true, layer, item: w.item || null, warning: w.warning };
  } else if (layer === "H") {
    if ((state.profiles || []).some((p) => p.status === "active" && p.groupKey && p.groupKey === c.groupKey)) return { ok: false, error: "profile-group-exists", candidateKept: true };
    const p = { ...clone(c), scope: "user", layer: "H", status: "active", provenance: "manual", skill: PROFILE_SKILLS[c.groupKey] || c.skill || "", hits: 0, ignores: 0, mergedFrom: [], evidenceRefs: c.evidenceRefs || [] };
    state.profiles.push(p);
    result = { ok: true, approved: true, layer, item: p };
  } else return { ok: false, error: "bad-layer" };
  bucket.splice(idx, 1);
  state.history.push({ id: "h_" + (state.history.length + 1), action: "approve-candidate", layer, itemId: candidateId, by: opts.by, at: Date.now(), ...evSummary });
  return result;
}
export function buildContextHits(state, projectId, query = {}) {
  const loaded = loadProject(state, projectId);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const q = String(query.text || "").toLowerCase();
  const matchesText = (t) => {
    const kws = strategyKeywords(t);
    if (kws.some((w) => q.includes(String(w).toLowerCase()))) return true;
    const segs = String(t).toLowerCase().split(/[，。；、\s:：]+/).filter((s) => s.length >= 3);
    return segs.some((s) => q.includes(s));
  };
  const profiles = matchProfiles(state, query);
  const strategies = loaded.strategies.filter((s) => matchesText(s.text));
  const rules = loaded.rules.filter((r) => matchesText(r.text));
  const memories = loaded.memories.filter((m) => matchesText(m.text));
  const out = { profiles, strategies, rules, memories };
  const ids = Object.fromEntries(Object.entries(out).map(([k, arr]) => [k, arr.map((x) => x.profileId || x.id)]));
  return { ok: true, projectId, hits: out, ids, counts: Object.fromEntries(Object.entries(out).map(([k, arr]) => [k, arr.length])), layersSeparate: true };
}
