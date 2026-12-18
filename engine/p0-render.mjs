// 1.5.5 P0 预算/渲染单一实现：插件注入侧与导入报告共用。
// 从 local-memory.ts renderRulesDetailed 逐字符抽取；改这里必须同步跑 p0-merged-render 与 transfer #16。
import { estimateTokens, P0_BUDGET_TOKENS } from "./p0-budget.mjs";

const MAX_TITLE = 200;

function clamp(value, limit) {
  let s;
  if (typeof value === "string") s = value;
  else if (value === undefined || value === null) s = "";
  else s = JSON.stringify(value);
  if (s.length > limit) return s.slice(0, limit) + "…[已截断]";
  return s;
}

function titleCoreOf(title) {
  let text = clamp(title || "", MAX_TITLE).replace(/\s+/g, " ").trim();
  text = text.replace(/…\[已截断\]$/, "").trim();
  const sep = text.indexOf(" · ");
  if (sep > 0 && sep <= 64) text = text.slice(sep + 3).trim();
  return text;
}

function ruleClauses(text) {
  const raw = String(text || "");
  const parts = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const numbered = parts.filter((s) => /^\d+[.、)]\s*/.test(s) || /^[-*]\s+/.test(s));
  const picked = numbered.length > 1 ? numbered : parts;
  return picked
    .map((s) => s.replace(/^\d+[.、)]\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter((s) => s && !/^全局铁律[：:]?$/.test(s));
}

function headKeyOf(text) {
  const norm = String(text || "").replace(/[\s\p{P}\p{S}]+/gu, "").slice(0, 80);
  return norm.length >= 8 ? norm : "";
}

function isDuplicateText(key, seen) {
  if (!key) return false;
  if (seen.has(key)) return true;
  for (const prev of seen) {
    if (prev.length < 16 || key.length < 16) continue;
    if (prev.includes(key.slice(0, 16)) || key.includes(prev.slice(0, 16))) return true;
  }
  return false;
}

/** 与 local-memory.ts renderRulesDetailed 同口径。 */
export function renderP0Lines(rules, opts = {}) {
  const capTokens = Number(opts && opts.p0BudgetTokens) > 0 ? Number(opts.p0BudgetTokens) : P0_BUDGET_TOKENS;
  const header = "铁律（P0，必须无条件遵守；内部推理与最终回复都必须执行，禁止英文思考）：\n";
  const lines = [];
  let used = estimateTokens(header);
  let total = 0;
  let skipped = 0;
  const skippedRules = [];
  const skippedRuleSet = new Set();
  const markSkippedRule = (title) => {
    if (skippedRuleSet.has(title)) return;
    skippedRuleSet.add(title);
    skippedRules.push(title);
  };
  const seen = new Set();
  const isLang = (s) => /(语言|中文|英文|Chinese|English|reasoning)/i.test(s);
  const pushLine = (line) => {
    total++;
    const t = estimateTokens(line) + 8;
    if (lines.length > 0 && used + t > capTokens) {
      skipped++;
      return false;
    }
    used += t;
    lines.push(line);
    return true;
  };
  const ruleList = rules || [];
  const countUnits = (r) => {
    const c = ruleClauses(String(r && r.text || ""));
    return Math.max(1, c.length);
  };
  const markRemainingSkipped = (from) => {
    for (let k = from; k < ruleList.length; k++) {
      skipped += countUnits(ruleList[k]);
      markSkippedRule(String(ruleList[k] && ruleList[k].title || "(无标题)").replace(/…\[已截断\]$/, "").replace(/\s+/g, " ").trim() || "(无标题)");
    }
  };
  let includedRuleCount = 0;
  for (let ri = 0; ri < ruleList.length; ri++) {
    const r = ruleList[ri];
    const rawTitle = String(r.title || "").replace(/…\[已截断\]$/, "").replace(/\s+/g, " ").trim();
    const title = rawTitle || "(无标题)";
    const rawText = String(r.text || "");
    const clauses = ruleClauses(rawText);
    let ruleIncluded = false;
    if (clauses.length > 1) {
      clauses.sort((a, b) => (isLang(b) ? 1 : 0) - (isLang(a) ? 1 : 0));
      let blocked = false;
      let includedClauses = 0;
      for (let ci = 0; ci < clauses.length; ci++) {
        const clause = clauses[ci];
        const text = clause;
        const key = headKeyOf(text);
        if (key && isDuplicateText(key, seen)) continue;
        if (key) seen.add(key);
        const line = "- [铁律] " + text;
        if (!pushLine(line)) {
          // pushLine 已计 1；同一规则剩余未尝试条款也是“实际未注入”，一并计数。
          skipped += clauses.length - ci - 1;
          markSkippedRule(title);
          markRemainingSkipped(ri + 1);
          blocked = true;
          break;
        }
        includedClauses++;
      }
      if (includedClauses > 0) includedRuleCount++;
      if (blocked) break;
      continue;
    }
    const rawBody = rawText.replace(/\s+/g, " ").trim();
    let body = rawBody;
    const startsWithTitle = rawTitle.length >= 4 && rawBody.startsWith(rawTitle);
    const coreTitle = titleCoreOf(rawTitle);
    if (!startsWithTitle) {
      for (const candidate of [rawTitle, coreTitle]) {
        if (candidate && candidate.length >= 4 && body.startsWith(candidate)) {
          body = body.slice(candidate.length).replace(/^[\s:：\-—]+/, "").trim();
          break;
        }
      }
    }
    const dedupeText = rawBody || rawTitle;
    const key = headKeyOf(dedupeText);
    if (key && isDuplicateText(key, seen)) continue;
    if (key) seen.add(key);
    // 正文以标题开头：只输出完整正文，避免 clamp 后 title :: body 重复；
    // 否则保留完整标题（不截断）+ 正文，信息不丢。
    const line = startsWithTitle
      ? "- [铁律] " + rawBody
      : "- [铁律] " + title + (body && body !== title ? " :: " + body : "");
    if (!pushLine(line)) {
      markSkippedRule(title);
      markRemainingSkipped(ri + 1);
      break;
    }
    includedRuleCount++;
  }
  const skippedCount = skipped;
  const warnParts = [];
  if (skippedCount > 0) warnParts.push(`P0 预算不足，跳过 ${skippedCount} 条铁律/条款`);
  if (used > capTokens) warnParts.push("P0 首条超出预算，已强制注入");
  const warning = warnParts.length ? warnParts.join("；") + "；请运行 memory p0-check" : "";
  const skippedRulesOut = skippedRules.slice(0, 20);
  const skippedRulesTotal = skippedRules.length;
  if (!lines.length) {
    return {
      text: "",
      tokens: 0,
      over: false,
      included: 0,
      total,
      skipped: skippedCount,
      skippedRules: skippedRulesOut,
      skippedRulesTotal,
      warning,
      budget: capTokens,
      lines: [],
    };
  }
  return {
    text: header + lines.join("\n"),
    tokens: used,
    over: used > capTokens,
    included: lines.length,
    total,
    skipped: skippedCount,
    skippedRules: skippedRulesOut,
    skippedRulesTotal,
    warning,
    budget: capTokens,
    lines,
  };
}
