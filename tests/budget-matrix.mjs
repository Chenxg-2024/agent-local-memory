// 三矩阵数据生成：预算矩阵（P×模型×agent×模式）、准确率矩阵、cache 矩阵。
import { dynamicBudget, DELTA_BUDGETS, bucketOf } from "../engine/length-standard.mjs";

const rows = [
  ["32k", 32000],
  ["96k", 96000],
  ["160k", 160000],
  ["220k", 220000],
  ["330k", 330000],
  ["800k", 800000],
];
const models = [
  ["deepseek", "deepseek-v4.1-flash"],
  ["qwen", "qwen3.8-flash-next-iq3_s"],
];
const agents = ["opencode", "codex", "workbuddy", "pi", "loomy"];

console.log("## 预算矩阵（token，recall / directive）\n");
const head = ["P", "模型", ...agents.map((a) => a + " R/D")];
console.log("| " + head.join(" | ") + " |");
console.log("|" + head.map(() => "---").join("|") + "|");
for (const [label, p] of rows) {
  for (const [mLabel, m] of models) {
    const cells = agents.map((a) => {
      const r = dynamicBudget(p, { model: m, agent: a, mode: "recall" }).tokens;
      const d = dynamicBudget(p, { model: m, agent: a, mode: "directive" }).tokens;
      return r + "/" + d;
    });
    console.log("| " + [label + " (" + bucketOf(p) / 1000 + "k档)", mLabel, ...cells].join(" | ") + " |");
  }
}

console.log("\n## 条数/单条上限（按预算与「每条至少 400 字符」）\n");
console.log("| 档位 | deepseek opencode 预算 | 条数 | 单条上限 | qwen opencode 预算 | 条数 | 单条上限 |");
console.log("|---|---|---|---|---|---|---|");
for (const [label, p] of rows) {
  const ds = dynamicBudget(p, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" }).chars;
  const qw = dynamicBudget(p, { model: "qwen3.8-flash-next-iq3_s", agent: "opencode", mode: "recall" }).chars;
  const calc = (chars) => {
    const n = Math.max(1, Math.min(5, Math.floor(chars / 400)));
    const per = Math.max(200, Math.min(800, Math.floor(chars / n) - 40));
    return [n, per];
  };
  const [dn, dp] = calc(ds);
  const [qn, qp] = calc(qw);
  console.log("| " + label + " | " + ds + " | " + dn + " | " + dp + " | " + qw + " | " + qn + " | " + qp + " |");
}

console.log("| 档位 | Δ 预算 | deepseek opencode | qwen opencode | pi deepseek |");
console.log("|---|---|---|---|---|");
for (const b of [64000, 128000, 192000, 262000, 400000, 1000000]) {
  const ds = dynamicBudget(b, { model: "deepseek-v4.1-flash", agent: "opencode", mode: "recall" }).tokens;
  const qw = dynamicBudget(b, { model: "qwen3.8-flash-next-iq3_s", agent: "opencode", mode: "recall" }).tokens;
  const pi = dynamicBudget(b, { model: "deepseek-v4.1-flash", agent: "pi", mode: "recall" }).tokens;
  console.log("| " + (b / 1000) + "k | " + DELTA_BUDGETS[b] + " | " + ds + " | " + qw + " | " + pi + " |");
}
