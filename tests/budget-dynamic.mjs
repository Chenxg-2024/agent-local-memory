// 1.4.7 动态预算公式测试：P 档 × 模型 × agent × 模式，且与插件内联公式一致。
import { dynamicBudget, DELTA_BUDGETS } from "../engine/length-standard.mjs";
import { __olmTestHooks as h } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass++;
    console.log("PASS  " + name);
  } else {
    fail++;
    console.log("FAIL  " + name + (detail ? "  :: " + detail : ""));
  }
};

// A. 公式基本行为
const a1 = dynamicBudget(192000, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" });
check("A1 192k deepseek opencode recall = 500", a1.tokens === 500, JSON.stringify(a1));
const a2 = dynamicBudget(192000, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "directive" });
check("A2 directive 提高到 600", a2.tokens === 600, JSON.stringify(a2));
const a3 = dynamicBudget(192000, { model: "qwen3.8-flash-next-iq3_s", agent: "opencode", mode: "recall" });
check("A3 qwen 系数 0.7 → 350", a3.tokens === 350, JSON.stringify(a3));
const a4 = dynamicBudget(192000, { model: "qwen3.8-flash-next-iq3_s", agent: "opencode", mode: "directive" });
check("A4 qwen directive → 420", a4.tokens === 420, JSON.stringify(a4));
const a5 = dynamicBudget(192000, { model: "deepseek-v4.1-flash", agent: "pi", mode: "recall" });
check("A5 pi 系数 0.8 → 400", a5.tokens === 400, JSON.stringify(a5));
const a6 = dynamicBudget(192000, { model: "deepseek-v4.1-flash", agent: "codex", mode: "recall" });
check("A6 codex 系数 0.9 → 450", a6.tokens === 450, JSON.stringify(a6));
const a7 = dynamicBudget(32000, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" });
check("A7 小上下文走 floor 256", a7.tokens === 256, JSON.stringify(a7));
const a8 = dynamicBudget(192000, { mode: "chat" });
check("A8 chat 模式预算 0", a8.tokens === 0, JSON.stringify(a8));

// B. 档位随 P 变化（同一模型同一 agent）
const small = dynamicBudget(64000, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" });
const mid = dynamicBudget(262144, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" });
const big = dynamicBudget(1048576, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" });
check("B1 预算随 P 单调不减", small.tokens <= mid.tokens && mid.tokens <= big.tokens, JSON.stringify([small.tokens, mid.tokens, big.tokens]));
check("B2 大档位到 1000", big.tokens === 1000, String(big.tokens));

// C. 插件内联公式与 engine 公式一致
const cases = [
  [64000, "deepseek-v4.1-flash", "opencode", "recall"],
  [192000, "qwen3.8-flash-next-iq3_s", "opencode", "directive"],
  [262144, "deepseek-v4.1-flash", "pi", "recall"],
  [1048576, "deepseek-v4.1-flash", "codex", "directive"],
];
for (const [p, model, agent, mode] of cases) {
  const engine = dynamicBudget(p, { model, agent, mode }).tokens;
  const plugin = h.contextPlan(p, model, agent, mode).budgetTokens;
  check(
    "C " + p + " " + model.slice(0, 6) + " " + agent + " " + mode,
    engine === plugin,
    "engine=" + engine + " plugin=" + plugin,
  );
}

// D. 档位常量完整性
check(
  "D1 六档 Δ 预算齐全",
  [64000, 128000, 192000, 262000, 400000, 1000000].every((b) => DELTA_BUDGETS[b] > 0),
  JSON.stringify(DELTA_BUDGETS),
);

console.log("\n结果：" + pass + "/" + (pass + fail) + " 通过，失败 " + fail);
if (fail) process.exit(1);
