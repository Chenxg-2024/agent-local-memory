// v7 B3 distillation governance: raw archive events -> M memories / R1 rules / H profiles / R0 candidates.
// R0 candidates never auto-activate (manual approval only); auto items are revocable with history.
import { evaluate, confidence } from "./quality-gate.mjs";

export const LLM_DEGRADATION = {
  available: "rules + profiles may auto-promote when confidence >= 0.8 and selectionCount >= 10",
  unavailable: "rule-based M/R1 still active; semantic H profiles downgraded to candidate; R0 stays candidate",
  timeout: "same as unavailable; LLM result lost, no promotion",
  error: "same as unavailable; candidates queued for retry",
};

let seq = 0;
function nextId(prefix) { seq += 1; return prefix + "_" + Date.now().toString(36) + "_" + seq; }
function evRef(e) { return { messageId: e.id || (String(e.session || "") + ":" + String(e.turn)), session: e.session, agent: e.agent, ts: e.eventTs || e.ts, quote: String(e.text || "").slice(0, 500) }; }

const PROFILE_RULES = [
  { id: "report-html-signature", re: /署名/, rule: "数据分析结果输出 HTML 时署名 Ansel Chen，先结论后依据", keywords: ["数据分析", "HTML", "署名"] },
  { id: "code-test-first", re: /跑测试/, rule: "代码修改完成后先跑测试再报告，不要只说通过", keywords: ["代码", "测试"] },
  { id: "report-conclusion-first", re: /结论先行|先结论|不要废话/, rule: "报告用中文、先结论后依据、不要废话段", keywords: ["报告", "中文", "结论先行"] },
  { id: "evidence-first-review", re: /原话为依据|不要全盘接受|反驳.{0,12}证据|反驳.{0,12}理由/, rule: "被挑战/评审时不要全盘接受，要以用户原话与证据、理由为依据", keywords: ["原话", "证据", "理由", "反驳"] },
  { id: "metric-user-quote-only", re: /不是我的原话|硬指标.{0,12}原话|原话.{0,12}硬指标/, rule: "硬指标只取用户原话，自创数值只能观测/报告，不得作为硬指标", keywords: ["原话", "硬指标", "签收"] },
  { id: "gui-superpower", re: /GUI.{0,12}超级权限|超级权限.{0,10}一切规则/i, rule: "用户 GUI 手动操作是超级权限，在一切规则之上（冲突/低价值/超预算只提示不阻断）", keywords: ["超级权限", "GUI", "手动"] },
  { id: "design-review-quality", re: /优质设计|AI\+人阅读|简单、易懂|全盘考虑的评审官/, rule: "设计图/流程图要求：简单、易懂、齐全、无漏、AI+人阅读顺畅（优质设计图，不为任务而任务）", keywords: ["设计图", "流程图", "评审官"] },
  { id: "project-memory-retention", re: /项目必须要记忆|30天后.{0,20}保留|M.{0,4}长期保留|不受\s*30\s*天\s*TTL/, rule: "项目记忆必须长期保留：项目存在就应有记忆，不设 30 天 TTL；A 归档过期不等于删项目记忆", keywords: ["项目记忆", "长期保留", "30天"] },
  { id: "review-before-work", re: /双签.{0,40}(证据|签收|动手)|全绿通过后/, rule: "先双签/全绿通过并留证据后再动手，评审前不实施", keywords: ["双签", "证据", "通过后"] },
];

const isNoise = (e) => e.role === "tool" || e.role === "system" || /^command:/i.test(String(e.text || "")) || /^已记录/.test(String(e.text || ""));
const isR0Text = (t) => /全局|所有项目/.test(t) && /规则|必须|一律/.test(t);
const isRule = (e, t) => e.kind === "rule" || (/规则/.test(t) && /发布|必须|只能|只能走|不.*走|清理/.test(t));
const isMemory = (e, t) => (e.kind === "conclusion" || /口径|边界|模板|约定|不要写|备份|记住/.test(t)) && !/^已记录/.test(t);
const DURABLE_PATTERNS = [
  /项目必须要记忆[^。\n？?]*/g,
  /30\s*天后[^。\n？?]*保留[^。\n？?]*/g,
  /M\s*长期保留[^。\n？?]*TTL[^。\n？?]*/g,
  /双签[^。\n？?]{0,80}(?:证据|留证)[^。\n？?]*/g,
  /默认[^。\n？?]{0,20}本地引擎[^。\n？?]*/gi,
  /质量门[^。\n？?]{0,60}细则[^。\n？?]*/g,
  /用户\s*gui[^。\n？?]{0,30}超级权限[^。\n？?]*/gi,
  /抽\s*100\s*条历史会话[^。\n？?]*/g,
  /不是我的原话[^。\n？?]{0,60}硬指标[^。\n？?]*/g,
];
const QUESTION_RE = /怎么|为啥|为什么|能不能|是不是|(?<!无论|不管|不论)(?:如何|是否)/;
const ONE_OFF_RE = /这轮|这次|本轮|初稿|解释清楚|重新设计|先解释|先送审|我同意后|你动工/;
function extractRuleItems(e, t) {
  if (!isRule(e, t)) return [];
  const raw = String(t || "");
  const direct = raw.trim().replace(/^项目规则[：:]\s*/, "");
  const explicitPrefix = /^项目规则[：:]\s*/.test(raw.trim());
  const durable = explicitPrefix || /必须|不得|禁止|不能|不要|一律|只能|先.{0,8}再|以后|所有|默认|口径|边界|模板|约定|备份|记住|证据|签收|原话|超级权限|长期保留|30\s*天|双签|硬指标|规则/.test(direct);
  if (direct.length >= 8 && direct.length <= 120 && !/[？?]/.test(direct) && !QUESTION_RE.test(direct) && !ONE_OFF_RE.test(direct) && durable && !raw.includes("【") && !/[\n\r]/.test(raw)) return [{ text: direct.slice(0, 120), status: "active", provenance: "auto", derivedFrom: "direct-rule", evidenceSpan: { start: 0, end: direct.length } }];
  const noQuote = raw.replace(/【[\s\S]*?】/g, " ");
  const parts = noQuote.split(/[\n\r]+|(?=\d+\s*[、.．)）])|(?<=[。；;])/).map((s) => s.replace(/^\s*\d+\s*[、.．)）]\s*/, "").replace(/^[，,；;、\s]+/, "").replace(/[，,；;。\s]+$/g, "").trim()).filter((s) => s.length >= 10 && s.length <= 120 && !/[？?]/.test(s) && !QUESTION_RE.test(s) && !ONE_OFF_RE.test(s) && !/^(是否|能不能|为什么|怎么|如何|你让|你给|请|初稿|继续设计|影响的不用管)/.test(s) && !/^(没商量|必须如此)/.test(s) && !/[，,；;、]\s*[，,；;、]/.test(s) && !/[：:]$/.test(s) && !/^(这|那|还|也|才|就|此|它|其|而且|并且|但是|所以|因为)/.test(s));
  const out = [];
  for (const c of parts) {
    if (!/必须|不得|禁止|不能|不要|一律|只能|先.{0,8}再|证据|签收|原话|超级权限|长期保留|30\s*天|双签|硬指标|规则/.test(c)) continue;
    const pos = raw.indexOf(c.slice(0, 12));
    out.push({ text: c.slice(0, 120), status: "candidate", provenance: "auto", derivedFrom: "rule-clause-candidate", evidenceSpan: pos >= 0 ? { start: pos, end: Math.min(raw.length, pos + c.length) } : null });
    if (out.length >= 4) break;
  }
  return out;
}
const cleanClauseText = (s) => String(s || "").replace(/^[，,；;、\s]+/, "").replace(/[，,；;。]+$/g, "").trim();
function isLogOrPaste(t) {
  const s = String(t || "");
  const lines = s.split(/\n/);
  if (s.length > 300) {
    const hits = lines.filter((l) => /^\s*(PS [A-Za-z]:|>>|> |PASS |FAIL |git status|npm |node |Error:|Traceback|\$ |On branch |Untracked files|modified:)/.test(l)).length;
    if (hits >= 2 && hits >= lines.length * 0.15) return true;
  }
  if (s.length > 800 && ((s.match(/已移出受控树|保留备份|已归档|已迁移|已移动/g) || []).length >= 2)) return true;
  if (s.length > 800 && lines.length >= 10 && /(^|\n)\s*(PS [A-Za-z]:|PASS |FAIL |Error:|Traceback|\$ )/.test(s)) return true;
  const quoted = (s.match(/【[\s\S]*?】/g) || []).join("").length;
  if (quoted > s.length * 0.5) return true;
  return false;
}
function extractMemoryItems(t) {
  const raw = String(t || "");
  if (isLogOrPaste(raw)) return [];
  const direct = cleanClauseText(raw);
  const durable = /口径|边界|模板|约定|不要写|备份|记住|必须|不得|禁止|不能|不要|一律|先.{0,8}再|原话|证据|签收|超级权限|长期保留|30\s*天|双签|硬指标/.test(direct);
  const cleanDirect = direct.length >= 6 && direct.length <= 200 && durable && !/[？?]/.test(direct) && !QUESTION_RE.test(direct) && !ONE_OFF_RE.test(direct) && !raw.includes("【") && !/[\n\r]/.test(raw) && !/^已记录/.test(direct);
  if (cleanDirect) return [{ text: direct.slice(0, 200), status: "active", derivedFrom: "direct-memory" }];
  const noQuote = raw.replace(/【[\s\S]*?】/g, " ");
  const parts = noQuote.split(/[\n\r]+|(?=\d+\s*[、.．)）])|(?<=[。；;])/).map((s) => s.replace(/^\s*\d+\s*[、.．)）]\s*/, "")).map(cleanClauseText).filter((s) => s.length >= 10 && s.length <= 120 && !/[？?]/.test(s) && !QUESTION_RE.test(s) && !ONE_OFF_RE.test(s) && !/^(是否|能不能|为什么|怎么|如何|你让|你给|请|初稿|继续设计)/.test(s) && !/^(没商量|必须如此)/.test(s) && !/[，,；;、]\s*[，,；;、]/.test(s) && !/[：:]$/.test(s) && !/^(这|那|还|也|才|就|此|它|其|而且|并且|但是|所以|因为)/.test(s));
  const out = [];
  for (const c of parts) {
    if (!/口径|边界|模板|约定|不要写|备份|记住|必须|不得|禁止|不能|一律|原话|证据|签收|超级权限|长期保留|30\s*天|双签|硬指标/.test(c)) continue;
    out.push({ text: c.slice(0, 120), status: "candidate", derivedFrom: "memory-clause-candidate" });
    if (out.length >= 3) break;
  }
  return out;
}
function extractR0Clause(t) {
  const raw = String(t || "").replace(/【[\s\S]*?】/g, " ");
  if (isLogOrPaste(t)) return "";
  const m = raw.match(/[^。\n？?]{0,60}(?:全局|所有项目)[^。\n？?]{0,80}(?:必须|一律|规则)[^。\n？?]{0,60}/);
  if (!m) return "";
  const c = cleanClauseText(m[0]);
  if (c.length < 12 || c.length > 120 || /[？?]/.test(c) || QUESTION_RE.test(c) || ONE_OFF_RE.test(c) || /^[，,；;、]/.test(c) || /[，,；;、]\s*[，,；;、]/.test(c) || /\s[，,；;、]/.test(c)) return "";
  return c;
}

/** Distill one project's raw events. llmMode: available|unavailable|timeout|error. */
export function distill(events, opts = {}) {
  const projectId = opts.projectId || null;
  const now = opts.now || Date.now();
  const llmMode = LLM_DEGRADATION[opts.llmMode] ? opts.llmMode : "error";
  const rulesCfg = Array.isArray(opts.profileRules) && opts.profileRules.length ? opts.profileRules : PROFILE_RULES;
  const rejected = []; const noise = []; const accepted = [];
  for (const e of events || []) {
    const t = String(e.text || "").trim();
    if (isNoise(e)) { noise.push({ session: e.session, turn: e.turn, reason: "tool-or-echo" }); continue; }
    const ev = evaluate({ ...e, project: projectId || e.project || "unknown", provenance: "user_quote", ts: e.eventTs || e.ts || now }, { now });
    if (ev.decision !== "ACCEPT") { rejected.push({ session: e.session, turn: e.turn, decision: ev.decision, rule: ev.rule, reasons: ev.reasons, text: t.slice(0, 80) }); continue; }
    accepted.push({ e, t, hash: ev.hash });
  }
  const memories = []; const rules = []; const r0Candidates = []; const profileGroups = new Map(); const usedIdx = new Set();
  for (let ai = 0; ai < accepted.length; ai++) {
    const { e, t } = accepted[ai];
    if (isR0Text(t)) {
      const txtR = extractR0Clause(t);
      if (txtR) { r0Candidates.push({ id: nextId("r0c"), scope: "global", layer: "R0", status: "candidate", requiresApproval: true, provenance: "governance_candidate", text: txtR, evidenceRefs: [evRef(e)], projectId, createdAt: now }); usedIdx.add(ai); continue; }
    }
    const pr = rulesCfg.find((rule) => String(t).search(rule.re) >= 0);
    if (pr) {
      const g = profileGroups.get(pr.id) || { rule: pr, events: [] };
      g.events.push(e); profileGroups.set(pr.id, g); usedIdx.add(ai);
    }
    let memAdded = false;
    const pushClause = String(t).match(/(不要自动\s*push[^，。；]*)/i);
    if (pushClause) {
      const pc = cleanClauseText(pushClause[1]);
      if (pc.length >= 6 && pc.length <= 200 && !/[？?]/.test(pc)) { memories.push({ id: nextId("m"), scope: "project", layer: "M", projectId, status: "active", provenance: "auto", text: pc, frequency: 1, evidenceRefs: [evRef(e)], derivedFrom: "push-guard-clause", updatedAt: now }); usedIdx.add(ai); memAdded = true; }
    }
    if (!memAdded && /华润江中|报告模板|这是项目约定/.test(t) && !isLogOrPaste(t)) {
      for (const mc of extractMemoryItems(t)) { memories.push({ id: nextId("m"), scope: "project", layer: "M", projectId, status: mc.status, provenance: "auto", text: mc.text, frequency: 1, evidenceRefs: [evRef(e)], derivedFrom: mc.derivedFrom, updatedAt: now }); usedIdx.add(ai); memAdded = true; }
    }
    const rcList = extractRuleItems(e, t);
    if (rcList.length) {
      for (const rc of rcList) rules.push({ id: nextId("r1"), scope: "project", layer: "R1", projectId, status: rc.status, provenance: rc.provenance, text: rc.text, frequency: 1, evidenceRefs: [evRef(e)], evidenceSpan: rc.evidenceSpan, derivedFrom: rc.derivedFrom, updatedAt: now });
      usedIdx.add(ai);
    } else if (!memAdded && isMemory(e, t)) {
      for (const mc of extractMemoryItems(t)) { memories.push({ id: nextId("m"), scope: "project", layer: "M", projectId, status: mc.status, provenance: "auto", text: mc.text, frequency: 1, evidenceRefs: [evRef(e)], derivedFrom: mc.derivedFrom, updatedAt: now }); usedIdx.add(ai); }
    }
    if (!usedIdx.has(ai) && !isLogOrPaste(t)) {
      for (const re of DURABLE_PATTERNS) {
        const m = String(t).match(re);
        if (!m) continue;
        for (const raw of m.slice(0, 2)) {
          const clause = String(raw).replace(/[，,；;。？?]+$/, "").trim();
          if (clause.length < 10 || clause.length > 120 || QUESTION_RE.test(clause) || ONE_OFF_RE.test(clause)) continue;
          memories.push({ id: nextId("m"), scope: "project", layer: "M", projectId, status: "candidate", provenance: "auto", text: clause.slice(0, 120), frequency: 1, evidenceRefs: [evRef(e)], derivedFrom: "durable-clause-candidate", updatedAt: now });
          usedIdx.add(ai);
        }
      }
    }
  }
  const profiles = []; const llmErrors = [];
  for (const [groupKey, g] of profileGroups) {
    const sessions = [...new Set(g.events.map((e) => e.session))];
    const agents = [...new Set(g.events.map((e) => e.agent))];
    const refs = g.events.slice(0, 3).map(evRef);
    let ruleText = g.rule.rule; let keywords = g.rule.keywords.slice(); let llmStatus = "rule-fallback"; let llmError = "";
    if (llmMode === "available" && typeof opts.llm === "function") {
      try {
        const out = opts.llm({ groupKey, events: g.events, baseRule: ruleText, keywords });
        if (out && typeof out.then === "function") throw new Error("async-llm-requires-async-pipeline");
        if (out && out.rule) { ruleText = String(out.rule); llmStatus = "ok"; }
        if (out && Array.isArray(out.keywords) && out.keywords.length) {
          const validKw = out.keywords.filter((k) => typeof k === "string" && k.trim().length >= 2 && k.trim().length <= 12).map((k) => k.trim());
          keywords = [...new Set([...keywords, ...validKw])];
        }
      } catch (err) { llmStatus = "error"; llmError = String((err && err.message) || err); llmErrors.push({ groupKey, error: llmError }); }
    } else if (llmMode !== "available") { llmStatus = llmMode; }
    const degraded = llmStatus === "error" || llmMode !== "available";
    const conf = confidence({ provenance: g.events.every((e) => e.role === "user") ? "user_explicit" : "user_quote", frequency: g.events.length, evidenceRefs: refs, consistency: sessions.length >= 2 ? "cross-session" : "single", text: ruleText, uniqueness: "unique" });
    const canAuto = !degraded && sessions.length >= 10 && conf.score >= 0.8;
    const profileId = nextId("h");
    profiles.push({ id: profileId, scope: "user", layer: "H", groupKey, status: canAuto ? "active" : "candidate", provenance: "auto", selectionCount: sessions.length, agentsCount: agents.length, frequency: g.events.length, triggers: { intents: [groupKey], keywords, fileExts: [], tools: [], negative: [] }, rule: ruleText, text: ruleText, score: conf.score, llmStatus, llmError, evidenceRefs: refs, updatedAt: now });
    memories.push({ id: nextId("m"), scope: "project", layer: "M", projectId, status: canAuto ? "active" : "candidate", provenance: "auto", text: canAuto ? ruleText : g.rule.rule, frequency: g.events.length, evidenceRefs: refs, derivedFrom: "profile:" + groupKey, supersedes: profileId, updatedAt: now });
  }
  const uniqMem = []; const seenMem = new Set();
  for (const m of memories) { const k = String(m.text).replace(/\s+/g, ""); if (!seenMem.has(k)) { seenMem.add(k); uniqMem.push(m); } }
  const skipped = [];
  for (let ai = 0; ai < accepted.length; ai++) if (!usedIdx.has(ai)) skipped.push({ session: accepted[ai].e.session, turn: accepted[ai].e.turn, reason: "accepted-but-no-artifact", text: accepted[ai].t.slice(0, 80) });
  return { llmMode, degradation: LLM_DEGRADATION[llmMode], projectId, memories: uniqMem, rules, profiles, r0Candidates, r0Active: [], rejected, noise, skipped, llmErrors, stats: { raw: (events || []).length, accepted: accepted.length, rejected: rejected.length, noise: noise.length, memories: uniqMem.length, rules: rules.length, profiles: profiles.length, r0Candidates: r0Candidates.length, acceptedButNoArtifact: skipped.length } };
}

export function makeState(d = {}) { return { memories: [], rules: [], profiles: [], r0Candidates: [], r0Active: [], history: [], patrolDiffs: [], ...d }; }
export function revokeItem(state, id, opts = {}) {
  const by = opts.by || "auto"; const reason = opts.reason || "";
  for (const bucket of ["memories", "rules", "profiles"]) {
    const i = (state[bucket] || []).findIndex((x) => x.id === id);
    if (i < 0) continue;
    const item = state[bucket][i];
    if ((item.provenance === "manual" || item.provenance === "user_explicit") && by !== "user") return { ok: false, error: "manual-protected" };
    const before = JSON.parse(JSON.stringify(item));
    item.status = "revoked"; item.revokedBy = by; item.revokedAt = Date.now(); item.revokeReason = reason;
    state.history = state.history || [];
    state.history.push({ id: "d_" + state.history.length, action: "revoke", bucket, itemId: id, before });
    return { ok: true, id, bucket, status: "revoked" };
  }
  return { ok: false, error: "not-found" };
}
export function undoLast(state) {
  const hist = state.history || [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const d = hist[i];
    if (d.action !== "revoke") continue;
    hist.splice(i, 1);
    const bucket = state[d.bucket] || [];
    const j = bucket.findIndex((x) => x.id === d.itemId);
    if (j >= 0) bucket[j] = d.before;
    return { ok: true, undone: d };
  }
  return { ok: false, error: "no-history" };
}
/** @deprecated F3 must wire memory-layers approveR0Candidate (single R0 state); this legacy helper is kept only for group-2 tests and shares the full-quote guard. */
export function approveR0(state, candidateId, opts = {}) {
  const by = opts.by || ""; const approve = opts.approve === true;
  const idx = (state.r0Candidates || []).findIndex((x) => x.id === candidateId);
  if (idx < 0) return { ok: false, error: "candidate-not-found" };
  if (by !== "user") return { ok: false, error: "manual-approval-required" };
  const c = state.r0Candidates[idx];
  const fullQuote = (c.evidenceRefs || []).map((r) => String(r.quote || "")).join(" | ");
  if (approve && fullQuote.length > 120 && opts.ackFullQuote !== true) return { ok: false, error: "full-quote-review-required", quoteLength: fullQuote.length };
  if (!approve) return { ok: true, approved: false, status: c.status };
  c.status = "approved"; c.approvedBy = by; c.approvedAt = Date.now();
  state.r0Active = state.r0Active || [];
  const item = { id: "r0_" + c.id, scope: "global", layer: "R0", status: "active", provenance: "manual", text: c.text, evidenceRefs: c.evidenceRefs, updatedAt: Date.now() };
  state.r0Active.push(item);
  return { ok: true, approved: true, id: item.id, item };
}
export function propagateRule(state, ruleId, targetProjectIds = [], opts = {}) {
  const by = opts.by || "auto";
  const rule = (state.rules || []).find((x) => x.id === ruleId);
  if (!rule) return { ok: false, error: "rule-not-found" };
  if (rule.status !== "active") return { ok: false, error: "rule-not-active" };
  if ((rule.provenance === "manual" || rule.provenance === "user_explicit") && by !== "user") return { ok: false, error: "manual-protected" };
  const copies = [];
  for (const pid of targetProjectIds) {
    const dup = (state.rules || []).some((r) => r.projectId === pid && r.text === rule.text && r.status === "active");
    if (dup) continue;
    const copy = { ...JSON.parse(JSON.stringify(rule)), id: nextId("r1"), projectId: pid, propagatedFrom: rule.id };
    state.rules.push(copy); copies.push(copy.id);
    state.history = state.history || [];
    state.history.push({ id: "d_" + state.history.length, action: "propagate", bucket: "rules", itemId: copy.id, before: null });
  }
  rule.propagatedTo = [...new Set([...(rule.propagatedTo || []), ...targetProjectIds])];
  return { ok: true, propagated: copies };
}
