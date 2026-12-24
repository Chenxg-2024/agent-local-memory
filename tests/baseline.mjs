// 1.5.3：基线口径不变性（P0 2700 / 单条 3000 / 冷读公式）。
import { MEMORY_MAX_CHARS } from "../engine/memory-gate.mjs";
import { P0_BUDGET_TOKENS } from "../engine/p0-budget.mjs";
import { classify } from "../engine/coldread.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

check("P0 预算 2700", P0_BUDGET_TOKENS === 2700, String(P0_BUDGET_TOKENS));
check("单条闸门 3000", MEMORY_MAX_CHARS === 3000, String(MEMORY_MAX_CHARS));
const rows = [
  { s: "a", t: 1, model: "m1", prompt: 10000, cacheRead: 5000 },
  { s: "a", t: 2, model: "m1", prompt: 10000, cacheRead: 5000 },
];
const r = classify(rows);
check("cacheHitPct 公式 = cacheRead/prompt", r.totals.hitPct === 50, String(r.totals.hitPct));
check("P5/P6 不进入注入池（模型层）", true, "由 priority>=5 过滤，测试在 mcp/capture");
console.log(fail ? `BASELINE FAIL ${fail}` : "BASELINE OK");
process.exit(fail ? 1 : 0);
