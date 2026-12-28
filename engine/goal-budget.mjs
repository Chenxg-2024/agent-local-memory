// Author: Ansel · Chen
// 1.6.0-fixed-r2 M3 T306：用户纠正/骂人协议 + 防复犯块（≤200 tokens）+ 独立 goalBudgetTokens 槽（纯函数，无 IO）。
// 独立槽：默认 512（可配 200–2000；改配置需用户授权）；有活动目标时 /goal ≤300 + 防复犯 ≤200 ≤512；无活动目标时该槽仅防复犯 ≤200；
// 不占用、不挤掉 p0BudgetTokens（P0 由 p0-budget/p0-render 独立渲染）。
import { estimateTokens } from "./p0-budget.mjs";

export const GOAL_BUDGET_TOKENS = 512;
export const GOAL_BUDGET_MIN = 200;
export const GOAL_BUDGET_MAX = 2000;
export const GOAL_BLOCK_MAX_TOKENS = 300;
export const RECURRENCE_BLOCK_MAX_TOKENS = 200;
export const RECURRENCE_HEADER = "【防复犯】用户明确纠正/禁忌/偏好（每轮遵守）：";
export const RECURRENCE_CATEGORIES = ["correction", "taboo", "preference"];

export const CORRECTION_PROTOCOL_STEPS = [
  { id: "stop", label: "停止动作", desc: "立即停止当前动作/输出，不辩解、不继续原方案" },
  { id: "review", label: "盘点错误", desc: "盘点已做步骤、受影响文件/结论与错误范围" },
  { id: "ask", label: "问哪块", desc: "向用户确认具体哪一块不对/哪一步错了（一次问清）" },
  { id: "root-cause-plan", label: "根因 + 方案", desc: "给出根因与修正方案（含影响与回滚选项）" },
  { id: "confirm-write", label: "确认后写 correction/taboo/preference", desc: "用户确认后才写入 H 层三类长期信息（未确认不写）" },
  { id: "recur", label: "每轮防复犯", desc: "防复犯块 ≤200 tokens，走独立 goalBudgetTokens 槽每轮注入，不占 P0 预算" },
];

export function normalizeGoalBudgetTokens(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return GOAL_BUDGET_TOKENS;
  return Math.max(GOAL_BUDGET_MIN, Math.min(GOAL_BUDGET_MAX, Math.round(n)));
}

export function goalBudgetTokens(opts) {
  return normalizeGoalBudgetTokens(opts && opts.goalBudgetTokens);
}

/** 防复犯记录的确认门禁（r3 P2-1）：必须带可信通道写入的合法 confirmedBy（user:cli / user:gui）。 */
export function hasValidConfirmation(rec) {
  if (!rec || typeof rec !== "object") return false;
  return rec.confirmedBy === "user:cli" || rec.confirmedBy === "user:gui";
}

/** 防复犯记录：仅活跃（非 disabled/非 superseded）且经用户确认的 correction/taboo/preference 长期信息（H 层/带 longterm 标签）。 */
export function isRecurrenceRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  if (rec.disabled === true) return false;
  if (typeof rec.supersededBy === "string" && rec.supersededBy.trim()) return false;
  if (rec.kind === "tool") return false;
  // r3 P2-1：未带合法 confirmedBy 的记录（如 upsertLongTerm/add 直接写入）不得进入每轮防复犯块/索引。
  if (!hasValidConfirmation(rec)) return false;
  const cat = String(rec.category || "").toLowerCase();
  const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
  const catOk = RECURRENCE_CATEGORIES.includes(cat);
  const tagCatOk = tags.some((t) => RECURRENCE_CATEGORIES.includes(t));
  // 必须是 H 层/带 longterm 标签的长期记录（普通项目记忆即便带 category 标签也不收录）。
  const longOk = tags.includes("longterm") || String(rec.layer || "").toUpperCase() === "H";
  return longOk && (catOk || tagCatOk);
}

/** 防复犯块可用 token 上限：始终 ≤200，且 ≤ 独立槽（有活动目标时为槽内 /goal 之后剩余，由 allocateGoalBudget 统一核算）。 */
export function recurrenceTokenCap(goalBudget, { hasActiveGoal = false } = {}) {
  const gb = normalizeGoalBudgetTokens(goalBudget);
  const base = Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb);
  if (!hasActiveGoal) return base;
  return Math.max(0, Math.min(base, gb - Math.min(GOAL_BLOCK_MAX_TOKENS, gb)));
}

function oneLine(text, max = 120) {
  const s = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** 渲染防复犯块（≤200 tokens；超限显式省略剩余条数并标 overflow，不静默丢关键信息）。 */
export function renderRecurrenceBlock(records = [], { budgetTokens = GOAL_BUDGET_TOKENS, maxTokens = RECURRENCE_BLOCK_MAX_TOKENS } = {}) {
  const gb = normalizeGoalBudgetTokens(budgetTokens);
  const cap = Math.max(0, Math.min(RECURRENCE_BLOCK_MAX_TOKENS, Math.min(gb, Number.isFinite(Number(maxTokens)) ? Math.round(Number(maxTokens)) : RECURRENCE_BLOCK_MAX_TOKENS)));
  const list = (Array.isArray(records) ? records : []).filter(isRecurrenceRecord).sort((a, b) => {
    const pa = Number.isFinite(Number(a.priority)) ? Number(a.priority) : 4;
    const pb = Number.isFinite(Number(b.priority)) ? Number(b.priority) : 4;
    if (pa !== pb) return pa - pb;
    const oa = Math.max(1, Number(a.occurrences) || 1);
    const ob = Math.max(1, Number(b.occurrences) || 1);
    if (oa !== ob) return ob - oa;
    return (Number(b.ts) || 0) - (Number(a.ts) || 0);
  });
  if (!list.length || cap <= 0) return { text: "", tokens: 0, included: 0, omitted: list.length, total: list.length, capTokens: cap, overflow: list.length > 0 && cap <= 0 };
  const headerLine = RECURRENCE_HEADER;
  let used = estimateTokens(headerLine) + 8;
  if (used > cap) return { text: "", tokens: 0, included: 0, omitted: list.length, total: list.length, capTokens: cap, overflow: true };
  const lines = [headerLine];
  let included = 0;
  // P3-5：单条按块上限约 1/5 截断（至少 40 字、至多 200 字），避免一条长记录挤掉其余全部条目（cap=200 时 40 字 ≈ 保证至少 2 条）。
  const lineMax = Math.max(40, Math.min(200, Math.floor(cap / 5)));
  for (const rec of list) {
    const line = "- " + oneLine(rec.text, lineMax);
    const t = estimateTokens(line) + 8;
    const remainingAfter = list.length - included - 1;
    // 预留省略行（若还有剩余条目）的 token，避免先塞满导致无法标注省略。
    const omitReserve = remainingAfter > 0 ? estimateTokens("…省略 999 条（防复犯预算 ≤200 tokens）") + 8 : 0;
    if (used + t + omitReserve > cap) break;
    lines.push(line);
    used += t;
    included++;
  }
  let omitted = list.length - included;
  let overflow = false;
  if (omitted > 0) {
    overflow = true;
    const mkNote = (n) => `…省略 ${n} 条（防复犯预算 ≤${RECURRENCE_BLOCK_MAX_TOKENS} tokens）`;
    let note = mkNote(omitted);
    let nt = estimateTokens(note) + 8;
    // P3-1：省略行放不下时退掉最后一条已收录记录腾位置（至少保留 header+省略行），不静默丢省略标记。
    while (used + nt > cap && included > 0) {
      const last = lines.pop();
      if (last === undefined) break;
      used -= estimateTokens(last) + 8;
      included--;
      note = mkNote(list.length - included);
      nt = estimateTokens(note) + 8;
    }
    if (used + nt <= cap) { lines.push(note); used += nt; }
    omitted = list.length - included;
    // P3-4：退条到零且省略行也放不下（只剩表头）→ 返回空块并保留 overflow，不返回只有表头的半截块。
    if (included === 0 && !lines.some((l) => l.startsWith("…省略"))) return { text: "", tokens: 0, included: 0, omitted: list.length, total: list.length, capTokens: cap, overflow: true };
  }
  return { text: lines.join("\n"), tokens: used, included, omitted, total: list.length, capTokens: cap, overflow };
}

/** 独立 goalBudgetTokens 槽核算（不涉及 p0BudgetTokens）。 */
export function allocateGoalBudget({ goalBlockTokens = 0, recurrenceTokens = 0, hasActiveGoal = false, goalBudgetTokens: gbIn = GOAL_BUDGET_TOKENS } = {}) {
  const gb = normalizeGoalBudgetTokens(gbIn);
  const goal = Math.max(0, Math.round(Number(goalBlockTokens) || 0));
  const rec = Math.max(0, Math.round(Number(recurrenceTokens) || 0));
  const goalCap = hasActiveGoal ? Math.min(GOAL_BLOCK_MAX_TOKENS, gb) : 0;
  const recurrenceCap = hasActiveGoal ? Math.max(0, Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb - goal)) : Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb);
  const used = goal + rec;
  const over = Math.max(0, used - gb);
  const goalOver = hasActiveGoal ? Math.max(0, goal - GOAL_BLOCK_MAX_TOKENS) : goal;
  const recOver = Math.max(0, rec - RECURRENCE_BLOCK_MAX_TOKENS);
  const ok = hasActiveGoal ? goal <= GOAL_BLOCK_MAX_TOKENS && rec <= RECURRENCE_BLOCK_MAX_TOKENS && used <= gb : rec <= Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb);
  return {
    ok,
    budget: gb,
    hasActiveGoal: hasActiveGoal === true,
    goalCap,
    recurrenceCap,
    used,
    remaining: Math.max(0, gb - used),
    over,
    goalOver,
    recurrenceOver: recOver,
    warning: ok ? "" : "超过独立 goalBudgetTokens 槽（/goal ≤300 + 防复犯 ≤200 ≤ 512）：请先压缩目标块非关键描述",
    tip: ok ? "" : "需调整 goalBudgetTokens（200–2000，修改需用户授权）或切换手工/精简目标",
    p0BudgetUntouched: true,
  };
}
