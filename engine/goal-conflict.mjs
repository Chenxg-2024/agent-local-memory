// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T403：目标/约束/范围/原话冲突检测 → 不自行拍板，生成澄清问题 + 七要素决策简报（复用 decision-grill）；
// 记录用户决定后收敛约束继续；用户取消目标记 canceled 不归档 accepted；未确认/模糊决定继续等待。
import { validateQuestion, validateBrief, renderBrief } from "./decision-grill.mjs";
import { parseGoalInput } from "./goal-parser.mjs";
import { buildActiveGoal } from "./goal-runtime.mjs";
import { longTermTextSha256 } from "./longterm-memory.mjs";
import { estimateTokens } from "./p0-budget.mjs";

export const CONFLICT_TYPES = Object.freeze(["objective", "constraint", "scope", "quote"]);
export const CONFLICT_META_KEY = "meta:goal:conflict-pending";
export const CONFLICT_HISTORY_META_KEY = "meta:goal:history";
export const ALLOWED_DECISIONS = Object.freeze(["keep-existing", "adopt-new", "merge", "cancel", "custom"]);
export const CONFIRM_TTL_MS = 600000;
export const DECISION_ALIASES = Object.freeze([
  { choice: "keep-existing", label: "A 保留现有目标", words: ["a", "保留现有", "保留旧目标", "保留原目标", "keep-existing", "keep existing"] },
  { choice: "adopt-new", label: "B 采用新目标", words: ["b", "采用新目标", "采用新", "替换目标", "adopt-new", "adopt new"] },
  { choice: "merge", label: "C 合并约束与验收", words: ["c", "合并约束", "合并验收", "合并", "merge"] },
  { choice: "custom", label: "D 自定义", words: ["d", "自定义", "custom"] },
  { choice: "cancel", label: "E 取消当前目标", words: ["e", "取消当前目标", "取消目标", "停止目标", "终止目标", "cancel"] },
]);

// 否定词（r2 P3-1 修复）：不含单字子串匹配（避免“特别/区别/级别”误报）；单字“勿/别”需前置边界；补 无需/不需要/不必。
const NEG_WORDS = ["不得", "禁止", "不要", "不能", "不许", "严禁", "不准", "切勿", "无需", "不需要", "不必", "不用"];
const NEG_SINGLE_RE = /(^|[，。；：、\s,;(（])[勿别]/;
const STOP_GRAMS = new Set(["目标", "约束", "验收", "必须", "需要", "保持", "不变", "可以"]);

function hasNegative(s) {
  const t = String(s || "");
  if (NEG_WORDS.some((w) => t.includes(w))) return true;
  return NEG_SINGLE_RE.test(t);
}
function coreTokens(s) {
  let t = String(s || "");
  for (const w of NEG_WORDS) t = t.split(w).join(" ");
  t = t.replace(/[，。；：、,.;:!?！？（）()【】\[\]"“”'‘’\s]+/g, " ").trim();
  return t.split(/\s+/).filter((x) => x.length >= 2);
}
function bigrams(tokens) {
  const g = new Set();
  for (const w of tokens) {
    const lo = w.toLowerCase();
    for (let i = 0; i < lo.length - 1; i++) {
      const x = lo.slice(i, i + 2);
      if (!STOP_GRAMS.has(x)) g.add(x);
    }
  }
  return g;
}
/** 两条约束是否互斥：相反极性 + 主体核心相近（子串或 2-gram Jaccard ≥0.34）。 */
export function constraintsConflict(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb) return false;
  if (hasNegative(sa) === hasNegative(sb)) return false;
  const ta = coreTokens(sa), tb = coreTokens(sb);
  if (!ta.length || !tb.length) return false;
  const ca = ta.join(""), cb = tb.join("");
  if (ca.length >= 2 && cb.length >= 2 && (ca.includes(cb) || cb.includes(ca))) return true;
  const ga = bigrams(ta), gb = bigrams(tb);
  if (!ga.size || !gb.size) return false;
  let inter = 0;
  for (const x of ga) if (gb.has(x)) inter++;
  const j = inter / (ga.size + gb.size - inter);
  return j >= 0.34;
}

function normalizeIncoming(input) {
  if (input && input.goal && typeof input.goal === "object") {
    return { goal: input.goal, quotes: Array.isArray(input.quotes) ? input.quotes : [], kind: input.kind || "", channel: input.channel || "" };
  }
  const g = input && typeof input === "object" ? input : {};
  return { goal: g, quotes: Array.isArray(g.quotes) ? g.quotes : [], kind: "", channel: g.channel || "" };
}

/** 冲突检测：目标/约束/范围/原话。不修改任何目标。 */
export function detectGoalConflict(existingGoal, incomingInput) {
  const existing = existingGoal && typeof existingGoal === "object" ? existingGoal : null;
  const inc = normalizeIncoming(incomingInput);
  const incoming = inc.goal && typeof inc.goal === "object" ? inc.goal : null;
  if (!existing || existing.status !== "active" || !incoming || !incoming.goalId) {
    return { conflict: false, conflicts: [], types: [], existing: existing ? { goalId: existing.goalId || "", summary: existing.summary || "", status: existing.status || "" } : null, incoming: incoming ? { goalId: incoming.goalId || "", summary: incoming.summary || "" } : null };
  }
  const conflicts = [];
  const sameId = existing.goalId === incoming.goalId;
  const exHash = String(existing.quoteHash || "");
  const inHash = String(incoming.quoteHash || "");
  const exText = String(existing.goalText || existing.summary || "").trim();
  const inText = String(incoming.goalText || incoming.summary || "").trim();
  const sameTextAndQuote = exHash && inHash && exHash === inHash && exText === inText;
  // 1) 目标冲突
  if (!sameId && !sameTextAndQuote) {
    conflicts.push({ type: "objective", field: "goal", existing: exText.slice(0, 120), incoming: inText.slice(0, 120), reason: "活动目标与新目标不同（goalId/摘要/原话哈希不一致），不得自动覆盖" });
  }
  // 2) 约束冲突
  const exCons = Array.isArray(existing.constraints) ? existing.constraints.filter(Boolean) : [];
  const inCons = Array.isArray(incoming.constraints) ? incoming.constraints.filter(Boolean) : [];
  for (const ca of exCons) {
    for (const cb of inCons) {
      if (constraintsConflict(ca, cb)) conflicts.push({ type: "constraint", field: "constraints", existing: ca, incoming: cb, reason: "约束极性相反且主体相近" });
    }
  }
  // 3) 范围冲突
  // r2 P3-5：同文本同哈希（同目标换会话重述）视为幂等，不因 sessionId 不同报 scope 冲突（仅更新 sessionId、不加 revision）。
  for (const f of ["projectId", "sessionId", "host"]) {
    if (f === "sessionId" && sameTextAndQuote && !sameId) continue;
    const a = String(existing[f] || "").trim();
    const b = String(incoming[f] || "").trim();
    if (a && b && a !== b) conflicts.push({ type: "scope", field: f, existing: a, incoming: b, reason: "范围字段不同（" + f + "）" });
  }
  // 4) 原话冲突
  const q = inc.quotes[0] || null;
  const qSource = String((q && q.source) || incoming.quoteSource || "");
  if (q) {
    if (q.source === "user_quote_direct" && (q.directUserChannel !== true || !q.quoteHash)) {
      conflicts.push({ type: "quote", field: "quotes", existing: exHash.slice(0, 16), incoming: String(q.quoteHash || "").slice(0, 16), reason: "声称用户原话但非直接用户通道或缺少原话哈希" });
    }
    if (q.source === "user_quote_direct" && inc.channel && inc.channel !== "user-direct") {
      conflicts.push({ type: "quote", field: "channel", existing: "user-direct", incoming: inc.channel, reason: "非用户直接通道文本不得生成 user_quote_direct 原话" });
    }
  }
  if (qSource === "user_quote_direct" && String(incoming.quoteSource || "") === "user_quote_direct" && !inHash) {
    conflicts.push({ type: "quote", field: "quoteHash", existing: exHash.slice(0, 16), incoming: "", reason: "user_quote_direct 缺少原话哈希" });
  }
  if (sameId && exHash && inHash && exHash !== inHash) {
    conflicts.push({ type: "quote", field: "quoteHash", existing: exHash.slice(0, 16), incoming: inHash.slice(0, 16), reason: "同一 goalId 的原话哈希不一致" });
  }
  const types = [...new Set(conflicts.map((c) => c.type))];
  return {
    conflict: conflicts.length > 0,
    conflicts,
    types,
    existing: { goalId: existing.goalId, summary: existing.summary || exText, status: existing.status, revision: existing.revision || 1 },
    incoming: { goalId: incoming.goalId, summary: incoming.summary || inText, quoteSource: incoming.quoteSource || "", quoteHash: inHash },
  };
}

/** 生成澄清问题与七要素决策简报（让 LLM 问用户；不自行拍板）。 */
export function buildClarification(conflict, { existingGoal = null, incomingGoal = null, now = Date.now() } = {}) {
  const c = conflict && typeof conflict === "object" ? conflict : { conflict: false, conflicts: [], types: [] };
  const ex = existingGoal || (c.existing ? { goalId: c.existing.goalId, summary: c.existing.summary } : {});
  const inc = incomingGoal || (c.incoming ? { goalId: c.incoming.goalId, summary: c.incoming.summary } : {});
  const types = Array.isArray(c.types) && c.types.length ? c.types : ["objective"];
  const details = (Array.isArray(c.conflicts) ? c.conflicts : []).slice(0, 4).map((x) => `${x.type}:${x.existing} vs ${x.incoming}（${x.reason}）`).join("；") || "目标不同";
  const question = {
    title: "目标冲突需你拍板（" + types.join("/") + "）",
    what: `现有活动目标（${ex.goalId || "?"}：${String(ex.summary || "").slice(0, 80)}）与新 /goal（${inc.goalId || "?"}：${String(inc.summary || "").slice(0, 80)}）冲突：${details}`,
    why: "目标/约束/范围/原话冲突会改变执行边界；不自行拍板，必须由你决定保留、替换、合并或取消。",
    severity: "高：涉及 " + types.join("/") + "；未拍板前不覆盖活动目标、不继续执行新目标。",
    options: [
      "A. 保留现有目标（丢弃新输入；现有目标继续生效）",
      "B. 采用新目标（旧目标标记 superseded；revision+1）",
      "C. 合并约束与验收（保留现有目标文本；冲突约束默认保留现有，可注明“约束采用新”；revision+1）",
      "D. 自定义（回复“D + 你的具体要求”）",
      "E. 取消当前目标（记 canceled，不归档 accepted）",
    ],
    tradeoff: "A 稳定但新约束不生效；B 响应新要求但旧目标/验收可能丢失；C 兼顾但需解决冲突约束；D 精确但需写清；E 立即停止但需重新发起。",
    recommend: "建议 A（保留现有目标）或 C（仅合并不冲突约束），避免冲突约束误改执行边界；如确属新阶段目标再选 B。",
    open: "尚未确定：冲突约束以哪方为准（默认保留现有）、是否保留旧目标审计记录；未明确拍板前不执行。",
  };
  const brief = {
    topic: question.title,
    questions: [question],
    decisions: ["请回复 A / B / C（可加“约束采用新”）/ D+要求 / E 取消目标；未明确选择前目标保持现状。"],
  };
  const qv = validateQuestion(question);
  const bv = validateBrief(brief);
  let briefMarkdown = "";
  try { briefMarkdown = renderBrief(brief); } catch { briefMarkdown = ""; }
  const notDecidedImpact = "不决定的影响：活动目标不变（现有目标继续生效），新 /goal 不激活、冲突约束不生效；冲突一直停在待拍板（meta:goal:conflict-pending），不会自动套用新目标或静默丢弃。";
  return {
    ok: qv.ok && bv.ok,
    needsUserDecision: true,
    actionsBlocked: true,
    gate: "seven-elements",
    gateType: "conflict",
    conflict: c,
    types,
    question,
    questionErrors: qv.errors,
    brief,
    briefErrors: bv.errors,
    briefMarkdown: briefMarkdown ? briefMarkdown + "\n\n" + notDecidedImpact : notDecidedImpact,
    notDecidedImpact,
    allowedDecisions: [...ALLOWED_DECISIONS],
    createdAt: now,
  };
}

/** 用户确认词（r3 P2-1 严格化：整条 ≤8 字且只含确认词；带其它内容如“好的，先看日志”不算）。 */
export function isConfirmText(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return false;
  if (/^(不|别|暂不|先不|不要)/.test(raw)) return false;
  if (raw.length > 12) return false;
  const t = raw.replace(/[\s，。.!！~：:]+/g, "");
  return /^(确认|确定|是|好的|同意|确认取消|确认取消目标|确认采用|确认采用新目标|yes|confirm)$/i.test(t);
}

/** 解析用户文本决定（r3 P2-2 严格化：整条匹配或完整限定形式；“合并 main 到 develop”“自定义一个 hook”“merge main into develop”等普通指令不算决定）。 */
export function parseUserDecisionText(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return { matched: false, choice: "", text: raw };
  if (/^(不|别|暂不|先不|不要)/.test(raw)) return { matched: false, choice: "", text: raw, reason: "negated-or-ambiguous" };
  const low = raw.toLowerCase();
  const constraintResolution = /约束(采用|用|以)新/.test(raw) ? "adopt-new" : (/约束(保留现有|沿用现有|以现有|保留)/.test(raw) ? "keep-existing" : "");
  // D 自定义（r4 P3-1）：D + 符号分隔（冒号/加号/逗号/分号）自由要求；或 D + 空格要求须以操作/限定词开头（防“D 盘空间不足”“D 日志里报错”）；自定义须冒号或操作词开头（防“自定义 一个 hook 来处理”）。
  const CUSTOM_OP_RE = /^(保留|采用|替换|合并|取消|停止|终止|目标|约束|验收|范围|先|把|只|仅|请|加|改|删|调|缩|增|去|可以|不|新|自定义)/;
  const dSym = raw.match(/^d[：:+，,;]\s*(.*)$/i);
  if (dSym) {
    const rest = dSym[1].trim();
    if (rest && !/[A-Za-z]{2,}/.test(rest)) return { matched: true, choice: "custom", text: rest, customText: rest, constraintResolution };
    return { matched: false, choice: "", text: raw, reason: "custom-text-not-recognized" };
  }
  const dSpace = raw.match(/^d\s+(.*)$/i);
  if (dSpace) {
    const rest = dSpace[1].trim();
    if (rest && CUSTOM_OP_RE.test(rest) && !/[A-Za-z]{2,}/.test(rest) && !/^(盘|日志|系统|目录|文件|语言)/.test(rest)) return { matched: true, choice: "custom", text: rest, customText: rest, constraintResolution };
    return { matched: false, choice: "", text: raw, reason: "custom-not-command" };
  }
  const cmColon = raw.match(/^自定义[：:]\s*(.*)$/);
  if (cmColon) {
    const rest = cmColon[1].trim();
    if (rest && !/[A-Za-z]{2,}/.test(rest)) return { matched: true, choice: "custom", text: rest, customText: rest, constraintResolution };
    return { matched: false, choice: "", text: raw, reason: "custom-text-not-recognized" };
  }
  const cmSpace = raw.match(/^自定义\s+(.*)$/);
  if (cmSpace) {
    const rest = cmSpace[1].trim();
    if (rest && CUSTOM_OP_RE.test(rest) && !/[A-Za-z]{2,}/.test(rest) && !/^一个/.test(rest)) return { matched: true, choice: "custom", text: rest, customText: rest, constraintResolution };
    return { matched: false, choice: "", text: raw, reason: "custom-not-command" };
  }
  if (/^自定义/.test(raw)) return { matched: false, choice: "", text: raw, reason: "custom-not-command" };
  // 单字母 A/B/C/E：整条 ≤40、字母后为分隔/结束；其余须以限定词开头（保留/采用/合并/取消/目标/约束/验收）或为空；不含英文单词且非 E.g. 缩写。
  const lm = raw.match(/^([a-eA-E])(?:[\s：:，,、.。\-]+(.*)|$)/);
  if (lm) {
    const letter = lm[1].toLowerCase();
    const rest = (lm[2] || "").trim();
    const restNoEnglish = !/[A-Za-z]{2,}/.test(rest) && !/^(g|\.|;|\))/i.test(rest);
    const neutralOnly = /^(目标|约束|验收)[\s。.!！~]*$/.test(rest);
    const restAllowed = rest === "" || neutralOnly || /^(保留|采用|合并|取消|停止|终止)/.test(rest);
    if (letter !== "d" && raw.length <= 40 && restAllowed && restNoEnglish) {
      const map = { a: "keep-existing", b: "adopt-new", c: "merge", e: "cancel" };
      if (rest !== "" && !neutralOnly) {
        const word = rest.startsWith("保留") ? "保留" : rest.startsWith("采用") ? "采用" : rest.startsWith("替换") ? "替换" : rest.startsWith("合并") ? "合并" : (rest.startsWith("取消") || rest.startsWith("停止") || rest.startsWith("终止")) ? "取消" : "";
        if (word) {
          const wChoice = word === "保留" ? "keep-existing" : (word === "采用" || word === "替换") ? "adopt-new" : word === "合并" ? "merge" : "cancel";
          if (wChoice !== map[letter]) return { matched: false, choice: "", text: raw, reason: "letter-limit-mismatch" };
        }
      }
      return { matched: true, choice: map[letter], text: raw, customText: "", constraintResolution };
    }
    if (letter !== "d") return { matched: false, choice: "", text: raw, reason: "letter-not-decision" };
  }
  // 英文：仅整条英文别名（可带 goal/constraint/acceptance）生效；其它英文句不算决定。
  if (/^[A-Za-z]/.test(raw)) {
    const em = low.match(/^(keep[\s-]existing|adopt[\s-]new|merge|cancel)(?:\s+(goal|constraint|acceptance))?[\s.。!！]*$/i);
    if (em) {
      const mapEn = { "keep-existing": "keep-existing", "keep existing": "keep-existing", "adopt-new": "adopt-new", "adopt new": "adopt-new", merge: "merge", cancel: "cancel" };
      const key = em[1].toLowerCase().replace(/\s+/g, " ");
      return { matched: true, choice: mapEn[key] || em[1].toLowerCase(), text: raw, customText: "", constraintResolution };
    }
    return { matched: false, choice: "", text: raw, reason: "english-sentence-not-decision" };
  }
  // 多字中文别名：整条匹配或完整限定形式（合并约束/合并约束与验收/合并验收/保留现有目标/采用新目标/取消当前目标等）。
  const norm = raw.replace(/[。.!！~\s]+$/g, "");
  const ALIAS_PATTERNS = [
    { choice: "keep-existing", re: /^(保留现有(目标)?|保留旧目标|保留原目标)$/ },
    { choice: "adopt-new", re: /^(采用新目标|采用新|替换目标)$/ },
    { choice: "merge", re: /^(合并约束(与验收)?|合并验收)$/ },
    { choice: "cancel", re: /^(取消当前目标|取消目标|停止目标|终止目标)$/ },
  ];
  for (const ap of ALIAS_PATTERNS) if (ap.re.test(norm)) return { matched: true, choice: ap.choice, text: raw, customText: "", constraintResolution };
  return { matched: false, choice: "", text: raw };
}

/** 应用用户决定（纯函数）：未确认/模糊不继续；取消记 canceled 不归档 accepted。 */
export function applyConflictDecision({ existingGoal = null, incomingGoal = null, conflict = null, decision = {}, now = Date.now() } = {}) {
  const existing = existingGoal && typeof existingGoal === "object" ? existingGoal : null;
  const incoming = incomingGoal && typeof incomingGoal === "object" ? incomingGoal : null;
  const d = decision && typeof decision === "object" ? decision : {};
  if (!existing || existing.status !== "active" || !incoming || !incoming.goalId) {
    return { ok: false, code: "INVALID_STATE", applied: false, next: "await-user", goal: existing, message: "缺少活动目标或新目标，无法应用决定" };
  }
  if (d.userConfirmed !== true) {
    return { ok: false, code: "DECISION_NOT_CONFIRMED", applied: false, next: "await-user", goal: existing, message: "用户未明确确认（userConfirmed!==true），继续等待，不擅自继续" };
  }
  const choice = String(d.choice || "").trim().toLowerCase();
  if (!ALLOWED_DECISIONS.includes(choice)) {
    return { ok: false, code: "INVALID_CHOICE", applied: false, next: "await-user", goal: existing, message: "决定不明确或非法（allowed: " + ALLOWED_DECISIONS.join("/") + "），继续等待" };
  }
  const actor = String(d.actor || "").trim();
  if (!actor) return { ok: false, code: "MISSING_ACTOR", applied: false, next: "await-user", goal: existing, message: "缺少 actor 标识（用户授权通道），拒绝应用" };
  const at = Number.isFinite(Number(d.at)) ? Number(d.at) : now;
  const types = conflict && Array.isArray(conflict.types) ? [...conflict.types] : [];
  const baseResolution = {
    event: "goal.conflict.resolved",
    at,
    actor,
    choice,
    conflictTypes: types,
    existingGoalId: existing.goalId,
    incomingGoalId: incoming.goalId,
    revision: Number(existing.revision) || 1,
    incomingRevision: Number(incoming.revision) || 1,
  };
  if (choice === "keep-existing") {
    const goal = { ...existing, conflictResolvedAt: at, updatedAt: at };
    // r2 P3-4：A/B 档搭配“约束采用新/保留现有”不静默忽略——resolution 记录 constraintResolutionIgnored 与说明（仅 C 合并档生效）。
    const ignored = d.constraintResolution ? { constraintResolutionIgnored: true, note: "“约束采用新/保留现有”仅在 C 合并档生效；A 保留现有已忽略该附注" } : {};
    return { ok: true, applied: true, action: "keep-existing", outcome: "continue-existing", goal, superseded: null, resolution: { ...baseResolution, revision: Number(goal.revision) || 1, outcome: "continue-existing", ...ignored } };
  }
  if (choice === "adopt-new") {
    const rev = (Number(existing.revision) || 1) + 1;
    const goal = { ...incoming, status: "active", master: "master", initiator: "master", revision: rev, updatedAt: at, activatedAt: at, supersedes: existing.goalId || "", conflictResolvedAt: at };
    const superseded = { goalId: existing.goalId || "", supersededBy: goal.goalId, at, actor };
    const ignored = d.constraintResolution ? { constraintResolutionIgnored: true, note: "“约束采用新/保留现有”仅在 C 合并档生效；B 采用新目标已忽略该附注" } : {};
    return { ok: true, applied: true, action: "adopt-new", outcome: "adopted-new", goal, superseded, resolution: { ...baseResolution, revision: rev, outcome: "adopted-new", supersededGoalId: existing.goalId || "", ...ignored } };
  }
  if (choice === "merge") {
    const exCons = Array.isArray(existing.constraints) ? existing.constraints.filter(Boolean) : [];
    const inCons = Array.isArray(incoming.constraints) ? incoming.constraints.filter(Boolean) : [];
    const exAcc = Array.isArray(existing.acceptance) ? existing.acceptance.filter(Boolean) : [];
    const inAcc = Array.isArray(incoming.acceptance) ? incoming.acceptance.filter(Boolean) : [];
    const cRes = d.constraintResolution === "adopt-new" ? "adopt-new" : "keep-existing";
    const mergedCons = [...exCons];
    const droppedIncoming = [];
    for (const c of inCons) {
      if (exCons.some((e) => e === c)) continue;
      if (exCons.some((e) => constraintsConflict(e, c)) && cRes !== "adopt-new") { droppedIncoming.push(c); continue; }
      if (exCons.some((e) => constraintsConflict(e, c)) && cRes === "adopt-new") {
        // r2 P3-3：循环删除所有与新约束冲突的旧约束（避免多条旧冲突约束残留一条仍矛盾）。
        for (let i = mergedCons.length - 1; i >= 0; i--) { if (constraintsConflict(mergedCons[i], c)) mergedCons.splice(i, 1); }
      }
      if (!mergedCons.includes(c)) mergedCons.push(c);
    }
    const mergedAcc = [...new Set([...exAcc, ...inAcc])];
    const rev = (Number(existing.revision) || 1) + 1;
    const goal = {
      ...existing,
      revision: rev,
      constraints: mergedCons,
      constraintsHash: mergedCons.length ? longTermTextSha256(mergedCons.join("\n")) : "",
      acceptance: mergedAcc,
      acceptanceHash: mergedAcc.length ? longTermTextSha256(mergedAcc.join("\n")) : "",
      mergedFrom: [...new Set([...(Array.isArray(existing.mergedFrom) ? existing.mergedFrom : []), incoming.goalId].filter(Boolean))],
      conflictResolvedAt: at,
      updatedAt: at,
    };
    return {
      ok: true, applied: true, action: "merge", outcome: "merged", goal, superseded: null,
      resolution: { ...baseResolution, revision: rev, outcome: "merged", constraintResolution: cRes, mergedConstraints: mergedCons.length, mergedAcceptance: mergedAcc.length, droppedConflictingIncoming: droppedIncoming, note: "冲突约束默认保留现有；decision.constraintResolution=adopt-new 时采用新约束" },
    };
  }
  if (choice === "cancel") {
    const goal = { ...existing, status: "canceled", canceledAt: at, archived: false, cancelReason: String(d.reason || "user-canceled").trim() || "user-canceled", cancelActor: actor, conflictResolvedAt: at, updatedAt: at };
    return { ok: true, applied: true, action: "cancel", outcome: "canceled", goal, superseded: null, resolution: { ...baseResolution, revision: Number(goal.revision) || 1, outcome: "canceled", action: "cancel", archived: false, accepted: false } };
  }
  // custom（r2 P2-2：不只记录——把用户自定义要求收敛为约束并 revision+1，目标块渲染“用户补充要求”可见）。
  const ct = String(d.text || "").trim();
  if (!ct) return { ok: false, code: "CUSTOM_TEXT_REQUIRED", applied: false, next: "await-user", goal: existing, message: "选择 D 自定义时必须提供具体用户要求文本" };
  const exConsC = Array.isArray(existing.constraints) ? existing.constraints.filter(Boolean) : [];
  const mergedConsC = exConsC.includes(ct) ? [...exConsC] : [...exConsC, ct];
  const revC = (Number(existing.revision) || 1) + 1;
  // r3 P3-2：追加前跑 constraintsConflict；命中记录 userDecisionConflict（目标块渲染“用户补充冲突”待确认），不静默。
  const consConflicts = exConsC.filter((e) => constraintsConflict(e, ct));
  const userDecisionConflict = consConflicts.length ? { conflicts: consConflicts, at } : null;
  const goal = { ...existing, revision: revC, constraints: mergedConsC, constraintsHash: mergedConsC.length ? longTermTextSha256(mergedConsC.join("\n")) : "", userDecision: ct, userDecisionConflict, userDecisionAppliedAt: at, conflictResolvedAt: at, updatedAt: at };
  return { ok: true, applied: true, action: "custom", outcome: "custom-applied", goal, superseded: null, resolution: { ...baseResolution, revision: revC, outcome: "custom-applied", userDecision: ct, addedConstraint: true, userDecisionConflict: consConflicts } };
}

function memOk(mem) {
  return !!(mem && typeof mem.getMeta === "function" && typeof mem.setMeta === "function");
}
function flushMem(mem) {
  try { if (mem && typeof mem.flush === "function") mem.flush(); } catch {}
}

/** 记录待拍板冲突（不覆盖活动目标）。 */
export async function recordPendingConflict(mem, pending) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  await mem.setMeta(CONFLICT_META_KEY, pending);
  flushMem(mem);
  return { ok: true, key: CONFLICT_META_KEY };
}
export async function loadPendingConflict(mem) {
  if (!memOk(mem)) return null;
  const p = await mem.getMeta(CONFLICT_META_KEY);
  return p && typeof p === "object" && p.event === "goal.conflict.pending" ? p : null;
}

/** 激活入口（带冲突门禁）：无冲突正常激活；有冲突不写 active、只记录 pending + 返回七要素澄清。 */
export async function activateGoalWithConflictCheck(mem, existingGoal, input, opts = {}) {
  const parsed = typeof input === "string" ? parseGoalInput(input) : input;
  if (!parsed || parsed.ok !== true || !parsed.goal) return { ok: false, code: "GOAL_PARSE_FAILED", applied: false, reason: (parsed && (parsed.reason || parsed.kind)) || "parse-failed" };
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const existing = existingGoal && typeof existingGoal === "object" && existingGoal.status === "active" ? existingGoal : null;
  const newGoal = buildActiveGoal(parsed, opts);
  if (!newGoal) return { ok: false, code: "GOAL_BUILD_FAILED", applied: false };
  if (!existing) {
    // r4 P3-3：活动键里是非 active 旧目标（canceled/accepted）时，覆盖前转入 history / superseded，旧记录不丢。
    let supersededPrevious = "";
    if (memOk(mem)) {
      let prevRaw = null;
      try { prevRaw = await mem.getMeta("meta:goal:active"); } catch { prevRaw = null; }
      if (prevRaw && typeof prevRaw === "object" && prevRaw.goalId && prevRaw.status && prevRaw.status !== "active") {
        const at = now;
        const prevHist = await mem.getMeta(CONFLICT_HISTORY_META_KEY);
        const hist = Array.isArray(prevHist) ? prevHist : [];
        const event = { event: "goal.superseded", reason: "new-goal-overwrote-non-active", previous: { goalId: prevRaw.goalId, status: prevRaw.status, revision: Number(prevRaw.revision) || 1 }, newGoalId: newGoal.goalId, at, actor: String(opts.actor || "") };
        await mem.setMeta(CONFLICT_HISTORY_META_KEY, [...hist, event].slice(-200));
        await mem.setMeta("meta:goal:superseded", { goalId: prevRaw.goalId, status: prevRaw.status, revision: Number(prevRaw.revision) || 1, supersededBy: newGoal.goalId, at, actor: String(opts.actor || ""), reason: "new-goal-overwrote-non-active" });
        // T404 r2 P1-1：取消记录标 superseded（同 goalId 重发同文本的新实例不再被旧 cancel 记录永久围栏）。
        const prevCancel = await mem.getMeta("meta:goal:cancel");
        if (prevCancel && typeof prevCancel === "object" && prevCancel.goalId === prevRaw.goalId && ["cancel_requested", "canceled"].includes(prevCancel.status)) {
          await mem.setMeta("meta:goal:cancel", { ...prevCancel, status: "superseded", supersededBy: newGoal.goalId, supersededAt: at });
        }
        supersededPrevious = prevRaw.goalId;
        flushMem(mem);
      }
    }
    return { ok: true, applied: false, needsUserDecision: false, conflict: false, goal: newGoal, idempotent: false, next: "activate", supersededPrevious };
  }
  const conflict = detectGoalConflict(existing, parsed);
  if (!conflict.conflict) {
    if (existing.goalId === newGoal.goalId) return { ok: true, applied: false, needsUserDecision: false, conflict: false, goal: existing, idempotent: true, next: "keep-existing-same-goal" };
    // r2 P3-5：同文本同哈希换会话重述 → 幂等，仅更新 sessionId、不加 revision。
    if (existing.quoteHash && newGoal.quoteHash && existing.quoteHash === newGoal.quoteHash && String(existing.goalText || "") === String(newGoal.goalText || "")) {
      const updated = { ...existing, sessionId: newGoal.sessionId || existing.sessionId, updatedAt: now };
      if (memOk(mem)) await mem.setMeta("meta:goal:active", updated);
      return { ok: true, applied: true, needsUserDecision: false, conflict: false, goal: updated, idempotent: true, next: "keep-existing-same-goal", sessionUpdated: true };
    }
    return { ok: true, applied: false, needsUserDecision: false, conflict: false, goal: newGoal, idempotent: false, next: "activate-replace" };
  }
  const clarification = buildClarification(conflict, { existingGoal: existing, incomingGoal: newGoal, now });
  const pending = {
    event: "goal.conflict.pending",
    createdAt: now,
    actor: String(opts.actor || ""),
    existingGoal: existing,
    incomingGoal: newGoal,
    conflict,
    clarification,
  };
  if (memOk(mem)) await mem.setMeta(CONFLICT_META_KEY, pending);
  return { ok: true, applied: false, needsUserDecision: true, actionsBlocked: true, next: "await-user", conflict, clarification, pending: { existingGoalId: existing.goalId, incomingGoalId: newGoal.goalId } };
}

/** 应用用户决定并持久化（active/history/pending）；未确认/非法不写库。 */
export async function resolveGoalConflict(mem, decision = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING", applied: false };
  const pending = await loadPendingConflict(mem);
  if (!pending) return { ok: false, code: "NO_PENDING_CONFLICT", applied: false, next: "none", message: "无待拍板冲突" };
  const active = await mem.getMeta("meta:goal:active");
  // r2 P3-2：active 已取消/已接受等非 active 状态 → 待拍板冲突作废（清 pending）并拒绝，绝不回退 pending.existingGoal 复活旧目标。
  if (active && typeof active === "object" && active.status && active.status !== "active") {
    await mem.setMeta(CONFLICT_META_KEY, null);
    flushMem(mem);
    return { ok: false, code: "NO_ACTIVE_GOAL", applied: false, next: "none", goal: active, message: "当前目标非 active（如已取消/已接受），待拍板冲突作废，不复活旧目标", pendingCleared: true };
  }
  const existingGoal = active && typeof active === "object" && active.status === "active" ? active : pending.existingGoal;
  const incomingGoal = pending.incomingGoal;
  const conflict = pending.conflict;
  const now = Number.isFinite(Number(decision.now)) ? Number(decision.now) : Date.now();
  const r = applyConflictDecision({ existingGoal, incomingGoal, conflict, decision, now });
  if (!r.ok) return r;
  await mem.setMeta("meta:goal:active", r.goal);
  const prevHist = await mem.getMeta(CONFLICT_HISTORY_META_KEY);
  const hist = Array.isArray(prevHist) ? prevHist : [];
  const nextHist = [...hist, r.resolution].slice(-200);
  await mem.setMeta(CONFLICT_HISTORY_META_KEY, nextHist);
  if (r.superseded) await mem.setMeta("meta:goal:superseded", r.superseded);
  await mem.setMeta(CONFLICT_META_KEY, null);
  flushMem(mem);
  return { ok: true, applied: true, action: r.action, outcome: r.outcome, goal: r.goal, superseded: r.superseded || null, resolution: r.resolution, historyCount: nextHist.length, pendingCleared: true };
}

/** 从用户文本决定解析并应用（onPrompt/CLI 共用）；requireConfirm=true 时取消/采用新需二次确认（先写 pending.confirm，再回“确认”生效）。 */
export async function resolveConflictFromUserText(mem, text, { actor = "", userConfirmed = true, now = Date.now(), requireConfirm = false } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING", applied: false };
  const pending = await loadPendingConflict(mem);
  if (!pending) return { ok: false, code: "NO_PENDING_CONFLICT", applied: false, next: "none", message: "无待拍板冲突" };
  // 二次确认（r3 P2-1）：确认仅对“未过期 + 整条确认词”生效；非确认消息或过期 → 清除本次待确认再按本条重新解析（避免“好的，先看日志”误触发/确认无有效期）。
  let curPending = pending;
  const hasConfirm = pending.confirm && typeof pending.confirm === "object";
  if (hasConfirm) {
    const cAt = Number(pending.confirm.at);
    const confValid = Number.isFinite(cAt) && (now - cAt) <= CONFIRM_TTL_MS;
    if (confValid && isConfirmText(text)) {
      const c = pending.confirm;
      const r = await resolveGoalConflict(mem, { choice: c.choice, actor, userConfirmed: true, text: c.text || "", reason: c.reason || "", at: now });
      return { ...r, choice: c.choice, confirmed: true, parsed: { matched: true, choice: c.choice, confirmed: true } };
    }
    const expired = !confValid;
    const { confirm: _oldConfirm, ...restPending } = pending;
    curPending = restPending;
    await mem.setMeta(CONFLICT_META_KEY, restPending);
    flushMem(mem);
    if (expired && isConfirmText(text)) return { ok: false, code: "CONFIRM_EXPIRED", applied: false, next: "await-user", expired: true, parsed: { matched: false, choice: "", reason: "confirm-expired" } };
  }
  const parsed = parseUserDecisionText(text);
  if (!parsed.matched) return { ok: false, code: "NO_USER_DECISION", applied: false, next: "await-user", parsed };
  if (requireConfirm && (parsed.choice === "adopt-new" || parsed.choice === "cancel")) {
    const confirm = {
      choice: parsed.choice, text: parsed.text, at: now,
      reason: parsed.choice === "cancel" ? parsed.text.slice(0, 120) : "",
      prompt: parsed.choice === "cancel"
        ? "确认取消当前目标？请直接回复“确认”生效；回复其他内容将取消本次确认。"
        : "确认采用新目标替换现有目标？请直接回复“确认”生效；回复其他内容将取消本次确认。",
    };
    await mem.setMeta(CONFLICT_META_KEY, { ...curPending, confirm });
    flushMem(mem);
    return { ok: true, applied: false, needsConfirm: true, next: "await-confirm", choice: parsed.choice, confirmPrompt: confirm.prompt, parsed };
  }
  const decision = { choice: parsed.choice, actor, userConfirmed, text: parsed.choice === "custom" ? parsed.customText : parsed.text, at: now };
  if (parsed.constraintResolution) decision.constraintResolution = parsed.constraintResolution;
  if (parsed.choice === "cancel") decision.reason = parsed.text.slice(0, 120);
  const r = await resolveGoalConflict(mem, decision);
  return { ...r, choice: parsed.choice, parsed };
}

/** 待拍板冲突简报块（P1-1：让模型/用户看得到冲突与 A–E 选择；≤maxTokens（默认 300），复用 goal 槽，独立 marker [agent-memory-goal-conflict]）。 */
export function renderPendingConflictBlock(pending, { maxTokens = 300 } = {}) {
  const rawCap = Number.isFinite(Number(maxTokens)) ? Math.round(Number(maxTokens)) : 300;
  // r3 P3-3：允许按槽剩余小上限（下限 12）；装不下最小行时 overflow=true 显式标记（onContext 记 slotOverflow 日志）。
  const cap = Math.max(12, Math.min(300, rawCap));
  const p = pending && typeof pending === "object" ? pending : null;
  if (!p || p.event !== "goal.conflict.pending") return { text: "", tokens: 0, capTokens: cap, marker: "[agent-memory-goal-conflict]", overflow: false, reason: "no-pending" };
  const ex = p.existingGoal && typeof p.existingGoal === "object" ? p.existingGoal : {};
  const inc = p.incomingGoal && typeof p.incomingGoal === "object" ? p.incomingGoal : {};
  const c = p.conflict && typeof p.conflict === "object" ? p.conflict : {};
  const types = Array.isArray(c.types) && c.types.length ? c.types.join("/") : "objective";
  const exSum = String(ex.summary || ex.goalText || "").replace(/\s+/g, " ").trim();
  const inSum = String(inc.summary || inc.goalText || "").replace(/\s+/g, " ").trim();
  const head = "【/goal 冲突待拍板】类型=" + types + "｜现有=" + String(ex.goalId || "") + "｜新=" + String(inc.goalId || "");
  const confirmObj = p.confirm && typeof p.confirm === "object" ? p.confirm : null;
  // r3 P2-1：存在待确认（cancel/adopt-new）时渲染“待确认”行（提示真正到达模型），不再只显示 A–E。
  const confirmLine = confirmObj
    ? "待确认：" + (confirmObj.choice === "cancel" ? "确认取消当前目标？" : "确认采用新目标？") + "请直接回复“确认”生效；回复其他内容将取消本次确认。"
    : "";
  const optionsLine = confirmLine || "请向用户转述并等待选择：A 保留现有 / B 采用新目标（需确认） / C 合并约束与验收（可注明“约束采用新”） / D+自定义要求 / E 取消目标（需确认）";
  const impactLine = confirmLine ? "不决定的影响：超时或回复其他内容则本次待确认作废，目标保持现状。" : "不决定的影响：现有目标继续生效、新目标不激活；未拍板前不自动覆盖。";
  const mk = (n) => [head, "现有目标：" + exSum.slice(0, n), "新目标：" + inSum.slice(0, Math.max(8, Math.floor(n / 2))), optionsLine, impactLine].join("\n");
  let text = mk(80);
  let tokens = estimateTokens(text);
  if (tokens > cap) {
    for (const n of [60, 40, 28, 16, 8]) {
      text = mk(n);
      tokens = estimateTokens(text);
      if (tokens <= cap) break;
    }
  }
  let truncated = false;
  if (tokens > cap) {
    truncated = true;
    text = head + "\n" + optionsLine;
    tokens = estimateTokens(text);
  }
  if (tokens > cap) {
    text = confirmLine ? "【/goal 冲突待确认】请回复“确认”生效，其他内容作废。" : "【/goal 冲突待拍板】请向用户转述：A保留/B采用新(确认)/C合并/D自定义/E取消(确认)";
    tokens = estimateTokens(text);
  }
  return { text, tokens, capTokens: cap, marker: "[agent-memory-goal-conflict]", overflow: tokens > cap, truncated, hasBrief: !!(p.clarification && p.clarification.briefMarkdown), types, confirmPending: !!confirmObj };
}
