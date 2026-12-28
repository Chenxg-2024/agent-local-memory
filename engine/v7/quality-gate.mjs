// v7 quality gate: deterministic hard rules + explainable confidence + dedupe.
// Spec: docs/1.6.0-记忆引擎重设计-最终方案-通俗版.md section 四/五/八; supplement D1-D12.
// 默认阈值/黑名单为可配参数（观测/设计参数，不是用户硬指标）。

export const DEFAULT_GATE_OPTIONS = {
  minTextLength: 10,
  blacklist: [
    /随机数据/, /只回复\s*OK/i, /big64/i, /ZEBRA/i, /PITEST/i, /Artificial\s+intelligence/i,
    /lorem\s+ipsum/i, /\bTODO\b/i, /\bTBD\b/i, /占位符/, /待补充/, /测试数据/,
  ],
  secretPatterns: [
    /Bearer\s+[A-Za-z0-9._\-]{8,}/g,
    /sk-[A-Za-z0-9]{10,}/g,
    /(?:api[_-]?key|password|secret|token)\s*[:=]\s*[^\s,;]{4,}/gi,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  ],
  nearDupJaccard: 0.9,
  minScore: 0.4,
  clusterScore: 0.8,
  autoMinScore: 0.8,
};

export function normText(s) {
  return String(s == null ? "" : s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}
export function contentHash(s) {
  // deterministic small hash (FNV-1a 64 hex-ish) for local dedupe keys
  const t = normText(s);
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return "h" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}
export function shingles(s, n = 5) {
  const t = normText(s);
  const set = new Set();
  if (t.length < n) { if (t) set.add(t); return set; }
  for (let i = 0; i <= t.length - n; i++) set.add(t.slice(i, i + n));
  return set;
}
export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
export function simhash(s) {
  const set = shingles(s, 5);
  const bits = new Array(32).fill(0);
  for (const sh of set) {
    let h = 0x811c9dc5;
    for (let i = 0; i < sh.length; i++) h = Math.imul(h ^ sh.charCodeAt(i), 0x01000193) >>> 0;
    for (let b = 0; b < 32; b++) bits[b] += (h >>> b) & 1 ? 1 : -1;
  }
  let out = 0;
  for (let b = 0; b < 32; b++) if (bits[b] > 0) out |= (1 << b) >>> 0;
  return out >>> 0;
}
export function hamming(a, b) {
  let x = (a ^ b) >>> 0, n = 0;
  while (x) { n += x & 1; x >>>= 1; }
  return n;
}
export function redactSecrets(text, patterns = DEFAULT_GATE_OPTIONS.secretPatterns) {
  let out = String(text == null ? "" : text);
  let redacted = false;
  const existing = [];
  out = out.replace(/(?:«REDACTED[^»]*»|\[REDACTED:[^\]]*\])/g, (m) => { existing.push(m); return "\u0002E" + (existing.length - 1) + "\u0002"; });
  const fresh = [];
  for (const re of patterns) {
    out = out.replace(re, (m) => { redacted = true; fresh.push(m); return "\u0002S" + (fresh.length - 1) + "\u0002"; });
  }
  out = out.replace(/\u0002S(\d+)\u0002/g, (m, i) => "«REDACTED:secret:" + contentHash(fresh[Number(i)]).slice(1, 9) + "»");
  out = out.replace(/\u0002E(\d+)\u0002/g, (m, i) => existing[Number(i)]);
  return { text: out, redacted };
}

export function isTooShort(text, minLen = DEFAULT_GATE_OPTIONS.minTextLength) {
  const t = normText(text);
  const alnumCjk = (t.match(/[\p{L}\p{N}]/gu) || []).length;
  if (!alnumCjk) return true;
  if (alnumCjk < minLen) return true;
  // repeated single char / pure punctuation
  if (new Set(t).size <= 2 && t.length >= 4) return true;
  return false;
}
function isLowInfo(text) {
  const t = String(text || "").trim();
  const hasActionOrValue = /[\d]|必须|禁止|不要|先|再|按|格式|署名|跑|测试|检查|备份|口径|规则|报告|HTML|html|发布|需要|回复/i.test(t);
  if (hasActionOrValue) return false;
  if (/还可以|更好|优化|加强|完善|注意|提升|改进|感觉|整体/.test(t)) return true;
  return t.length < 12;
}
function validTs(ts, now) {
  const v = typeof ts === "number" ? ts : Date.parse(String(ts || ""));
  if (!Number.isFinite(v) || v <= 0) return false;
  if (v > now + 5 * 60 * 1000) return false;
  return true;
}

/** Hard gate D1-D12. Returns decision/reasons/redactedText. first hard rule wins for REJECT/ISOLATE/FLAG/MERGE. */
export function hardGate(record, opts = {}) {
  const o = { ...DEFAULT_GATE_OPTIONS, ...opts };
  const now = o.now || Date.now();
  const r = record || {};
  const reasons = [];
  const text = String(r.text == null ? "" : r.text);
  // D6 redact first (write-time), re-evaluate redacted content
  const rd = redactSecrets(text, o.secretPatterns);
  if (rd.redacted) reasons.push("D6:redacted");
  const clean = rd.text;

  // D1 source isolation
  if (r.source !== "prod") return { decision: "REJECT", rule: "D1", reasons: ["D1:source-not-prod:" + String(r.source || "missing")], redactedText: clean };
  // D2 metadata
  if (!r.agent || !r.session && !r.sessionId || r.turn === undefined || r.turn === null || !r.ts && !r.eventTs) {
    if (!(r.syntheticKey === true && r.agent && r.project && (r.ts || r.eventTs))) {
      return { decision: "ISOLATE", rule: "D2", reasons: ["D2:missing-metadata"], redactedText: clean };
    }
  }
  const isManual = r.provenance === "user_explicit" || r.provenance === "manual";
  // D12 rejected fingerprint
  if (o.rejectedHashes && o.rejectedHashes.has(contentHash(clean))) return { decision: "REJECT", rule: "D12", reasons: ["D12:rejected-fingerprint"], redactedText: clean };
  // D5 system/tool noise (before D3/D4 so recoverable ISOLATE is not downgraded to REJECT)
  if (/^<(conversation-checkpoint|available_skills|system-reminder|environment_context)/i.test(clean.trim())) return { decision: "ISOLATE", rule: "D5", reasons: ["D5:system-noise"], redactedText: clean };
  if (r.role === "system") return { decision: "ISOLATE", rule: "D5", reasons: ["D5:system-role"], redactedText: clean };
  // D11 time/project (before D3/D4/D10)
  const tsVal = r.eventTs !== undefined ? r.eventTs : r.ts;
  if (!validTs(tsVal, now)) return { decision: "ISOLATE", rule: "D11", reasons: ["D11:bad-timestamp"], redactedText: clean };
  if (o.requireProject && !r.project && !r.projectID && !r.projectChain) return { decision: "ISOLATE", rule: "D11", reasons: ["D11:missing-project"], redactedText: clean };
  // D3 known test/placeholder blacklist (manual/user_explicit exempt -> carry flag)
  if (o.blacklist.some((re) => re.test(clean))) {
    if (isManual) reasons.push("D3:manual-exempt");
    else return { decision: "REJECT", rule: "D3", reasons: ["D3:test-or-placeholder"], redactedText: clean };
  }
  // D4 short fragments; evidence-backed or manual short rules are exempt
  if (isTooShort(clean, o.minTextLength)) {
    const evidenceBacked = Array.isArray(r.evidenceRefs) && r.evidenceRefs.length > 0;
    if (evidenceBacked) reasons.push("D4:exempt-evidence-backed-short");
    else if (isManual) reasons.push("D4:manual-exempt");
    else return { decision: "REJECT", rule: "D4", reasons: ["D4:too-short"], redactedText: clean };
  }
  // D9 conflict with R0/R1 must run before dedupe so near-duplicate reverse rules FLAG, not MERGE
  if (Array.isArray(o.conflicts) && o.conflicts.length > 0) return { decision: "FLAG", rule: "D9", reasons: o.conflicts.map((c) => "D9:conflict:" + String(c)), redactedText: clean };
  // D7 exact duplicate
  const ch = contentHash(clean);
  if (o.existingHashes && o.existingHashes.has(ch)) return { decision: "MERGE", rule: "D7", reasons: ["D7:exact-duplicate"], hash: ch, redactedText: clean };
  // D8 near duplicate
  if (Array.isArray(o.existingTexts) && o.existingTexts.length) {
    const sh = shingles(clean, 5); const sim = simhash(clean);
    for (const ex of o.existingTexts) {
      const exText = typeof ex === "string" ? ex : ex.text;
      if (!exText) continue;
      const j = jaccard(sh, shingles(exText, 5));
      const hd = hamming(sim, simhash(exText));
      if (j >= o.nearDupJaccard || hd <= 3) {
        return { decision: "MERGE", rule: "D8", reasons: ["D8:near-duplicate:j=" + j.toFixed(2) + ",hd=" + hd], hash: ch, redactedText: clean };
      }
    }
  }
  // D10 low information (manual short rule exempt)
  if (isLowInfo(clean)) {
    if (isManual) reasons.push("D10:manual-exempt");
    else return { decision: "ISOLATE", rule: "D10", reasons: ["D10:low-info"], redactedText: clean };
  }
  // D6 redacted secret-containing records: never accept silently; force FLAG for review
  if (rd.redacted) return { decision: "FLAG", rule: "D6", reasons: reasons.concat(["D6:redacted-needs-review"]), redactedText: clean };

  return { decision: "ACCEPT", rule: "", reasons, hash: ch, redactedText: clean };
}

const SOURCE_SCORE = { user_explicit: 1.0, user_confirmed: 0.9, user_quote: 0.8, system: 0.5, model: 0.2 };
export function sourceScore(rec) {
  const s = rec && rec.provenance;
  if (s === "user_explicit" || s === "manual") return 1.0;
  if (s === "user_confirmed" || s === "confirmed") return 0.9;
  if (s === "user_quote" || s === "user") return 0.8;
  if (s === "system") return 0.5;
  return 0.2;
}
export function freqScore(n) { n = Number(n) || 0; if (n >= 10) return 1.0; if (n >= 7) return 0.8; if (n >= 4) return 0.6; if (n >= 2) return 0.4; if (n >= 1) return 0.2; return 0; }
export function evidenceScore(rec) {
  const refs = Array.isArray(rec && rec.evidenceRefs) ? rec.evidenceRefs : [];
  if (!refs.length) return 0.1;
  const hasSnapshot = refs.some((r) => r && (r.snapshot || r.quote || r.excerpt));
  if (hasSnapshot) return 1.0;
  const resolvable = refs.some((r) => r && (r.messageId || r.ref || r.path));
  return resolvable ? 0.7 : 0.5;
}
export function consistScore(rec) {
  const c = rec && rec.consistency;
  if (c === "consistent" || c === "cross-session") return 1.0;
  if (c === "single") return 0.6;
  if (c === "conflict") return 0.2;
  return c === undefined ? 0.6 : 0.4;
}
export function specificScore(rec) {
  const t = String((rec && rec.text) || "");
  if (/[\d]|必须|禁止|不要|先|再|署名|格式|步骤/.test(t) && t.length >= 12) return 1.0;
  if (/^(git|npm|node|pnpm|python|yarn)\b|command:|命令[:：]/i.test(t)) return 0.6;
  if (t.length >= 12) return 0.8;
  if (t.length >= 8) return 0.4;
  return 0.1;
}
export function uniqueScore(rec) {
  const u = rec && rec.uniqueness;
  if (u === "unique" || u === undefined) return 1.0;
  if (u === "mergeable") return 0.6;
  if (u === "duplicate") return 0.2;
  return 0.6;
}
export function penaltyOf(rec) {
  let p = 0;
  const flags = Array.isArray(rec && rec.flags) ? rec.flags : [];
  if (flags.includes("conflict-unresolved")) p += 0.3;
  if (flags.includes("test-suspect")) p += 0.3;
  if (flags.includes("vague")) p += 0.2;
  if (flags.includes("near-dup-unmerged")) p += 0.1;
  return Math.min(0.5, p);
}
export function confidence(rec) {
  const parts = {
    source: 0.25 * sourceScore(rec),
    freq: 0.20 * freqScore(rec.frequency),
    evidence: 0.20 * evidenceScore(rec),
    consistency: 0.15 * consistScore(rec),
    specific: 0.10 * specificScore(rec),
    unique: 0.10 * uniqueScore(rec),
    penalty: -penaltyOf(rec),
  };
  const score = Object.values(parts).reduce((a, b) => a + b, 0);
  return { score: Number(Math.max(0, Math.min(1, score)).toFixed(3)), parts };
}

/** Full gate: hard rules -> score -> routing. */
export function evaluate(record, opts = {}) {
  const o = { ...DEFAULT_GATE_OPTIONS, ...opts };
  const hard = hardGate(record, o);
  if (hard.decision !== "ACCEPT") return { ...hard, score: null, route: hard.decision === "MERGE" ? "merge" : hard.decision === "FLAG" ? "conflict-queue" : hard.decision === "REJECT" ? "reject" : "isolate" };
  const conf = confidence({ ...record, text: hard.redactedText });
  if (conf.score < o.minScore) {
    return { decision: "REJECT", rule: "S1:low-score", reasons: (hard.reasons || []).concat(["S1:low-score"]), hash: hard.hash, redactedText: hard.redactedText, score: conf.score, parts: conf.parts, route: "reject" };
  }
  let route = conf.score >= o.autoMinScore ? "auto-active" : "candidate";
  if (route === "auto-active" && record && record.requiresSelection10 === true && (Number(record.selectionCount) || 0) < 10) route = "candidate";
  return { decision: "ACCEPT", rule: "", reasons: hard.reasons, hash: hard.hash, redactedText: hard.redactedText, score: conf.score, parts: conf.parts, route };
}

export const AUTHORITY_RANK = { user_explicit: 3, manual: 3, user_confirmed: 2, confirmed: 2, user_quote: 1.5, auto: 1, model: 0.5, system: 0.5 };
export function pickAuthority(items) {
  return (items || []).slice().sort((a, b) => {
    const pa = AUTHORITY_RANK[a.provenance] || 0, pb = AUTHORITY_RANK[b.provenance] || 0;
    if (pa !== pb) return pb - pa;
    const sa = (a.scope === "project" ? 2 : 1), sb = (b.scope === "project" ? 2 : 1);
    if (sa !== sb) return sb - sa;
    return (Number(b.updatedAt || b.ts) || 0) - (Number(a.updatedAt || a.ts) || 0);
  })[0] || null;
}
