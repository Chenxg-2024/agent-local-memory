// 1.5.0：P0 铁律 token 预算。纯函数，不依赖 tokenizer。
// 口径：CJK 1 token/字；非 CJK 4 字符/token；每条规则另加 8 token 结构开销。
export const P0_BUDGET_TOKENS = 2400;
export const P0_BUDGET_MIN = 200;
export const P0_BUDGET_MAX = 20000;

const CJK_RANGES = [
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0x3040, 0x30ff],
  [0xac00, 0xd7af],
];

function isCjk(code) {
  return CJK_RANGES.some(([a, b]) => code >= a && code <= b);
}

/** 估算文本 token 数（插件侧确定性口径，不追求与宿主 tokenizer 完全一致）。 */
export function estimateTokens(text) {
  const s = String(text == null ? "" : text);
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (isCjk(code)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

/** 单条规则行（含标题/正文）的 token + 结构开销。 */
export function lineTokens(line) {
  return estimateTokens(line) + 8;
}

/**
 * 计算一组已渲染 P0 行的预算报告。
 * @param {string[]} lines 已渲染的 `- [铁律] ...` 行
 * @param {number} budget
 * @returns {{tokens:number,total:number,included:number,over:boolean,budget:number}}
 */
export function p0BudgetReport(lines, budget = P0_BUDGET_TOKENS) {
  const list = Array.isArray(lines) ? lines : [];
  const cap = Number.isFinite(Number(budget)) && Number(budget) > 0 ? Number(budget) : P0_BUDGET_TOKENS;
  let tokens = 0;
  let included = 0;
  for (const line of list) {
    const t = lineTokens(line);
    if (included > 0 && tokens + t > cap) break;
    tokens += t;
    included++;
  }
  return { tokens, total: list.length, included, over: tokens > cap, budget: cap };
}
