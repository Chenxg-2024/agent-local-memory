// 合并 P0 渲染：语言铁律必须在最前，且不能被 300 字截断丢掉。
import plugin, { __olmTestHooks } from "../local-memory.ts";
import { renderP0Lines } from "../engine/p0-render.mjs";

const { renderRules } = __olmTestHooks || {};
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

check("renderRules 可调用", typeof renderRules === "function");
const text = [
  "全局铁律：",
  "1.未经允许不得切换模型。",
  "2.P0 注入 system + 缓存达标。",
  "3.每次任务必须一次做完，不能留尾巴。",
  "4.语言铁律：所有内部推理与最终回复必须使用中文，禁止英文成段思考。",
  "5.严禁越权替用户做决定。",
].join("\n");
const out = renderRules([{ title: "合并 P0", text }], { rulesBudget: 600 });
check("输出包含语言铁律", out.includes("语言铁律"), out.slice(0, 120));
check("语言铁律排第一", out.indexOf("语言铁律") < out.indexOf("未经允许"), out.slice(0, 120));
check("其他约束未丢", out.includes("不得切换模型") || out.includes("未经允许"), out.slice(0, 200));
check("输出受预算约束", out.length <= 650, String(out.length));

// 1.5.10：长标题 + 正文以标题开头时，只输出完整正文，不得 clamp/重复。
const longTitle = "项目治理：" + "长".repeat(200);
const longText = longTitle + "；补充正文不得丢失。";
const out2 = renderRules([{ title: longTitle, text: longText }], { p0BudgetTokens: 600 });
check("长标题不出现截断标记", !out2.includes("[已截断]"), out2.slice(0, 80));
check("长标题只出现一次", out2.split(longTitle).length - 1 === 1, String(out2.split(longTitle).length - 1));
check("长标题正文完整", out2.includes("补充正文不得丢失"), out2.slice(-80));
// 标题不以正文开头时保留完整标题 + 正文，信息不丢。
const title167 = "记忆边界：" + "界".repeat(160);
const text92 = "这是另一段不与标题同前缀的正文，必须保留。";
const out3 = renderRules([{ title: title167, text: text92 }], { p0BudgetTokens: 600 });
check("非前缀长标题保留完整标题", out3.includes(title167), out3.slice(0, 80));
check("非前缀长标题保留正文", out3.includes(text92), out3.slice(-80));

// 1.5.10 复核：预算跳过必须等于真实未注入规则数，超预算必须有可见 warning。
const many = Array.from({ length: 8 }, (_, i) => ({ title: "R" + i, text: "规则" + i + " " + "x".repeat(240) }));
const rMany = renderP0Lines(many, { p0BudgetTokens: 300 });
check("多规则预算跳过计数准确", rMany.skipped === many.length - rMany.included, `skipped=${rMany.skipped} included=${rMany.included}`);
check("多规则预算有可见 warning", /跳过 \d+ 条/.test(rMany.warning), rMany.warning);
const rOver = renderP0Lines(
  [{ title: "H", text: "y".repeat(900) }, { title: "S1", text: "短1" }, { title: "S2", text: "短2" }, { title: "S3", text: "短3" }],
  { p0BudgetTokens: 120 },
);
check("首条超预算标记 over", rOver.over === true, String(rOver.tokens));
check("首条超预算跳过计数准确", rOver.skipped === 3, `skipped=${rOver.skipped} included=${rOver.included}`);
check("首条超预算有可见 warning", /超出预算|跳过/.test(rOver.warning), rOver.warning);

// 1.5.11 P3#12：多条款单规则按未注入条款计数，skippedRules 含规则名且 total 完整。
const multiClause = [{ title: "多条款铁律", text: ["1. 条款甲 " + "甲".repeat(200), "2. 条款乙 " + "乙".repeat(200), "3. 条款丙 " + "丙".repeat(200), "4. 条款丁 " + "丁".repeat(200)].join("\n") }];
const rMulti = renderP0Lines(multiClause, { p0BudgetTokens: 80 });
check("多条款按未注入条款计数", rMulti.skipped >= 3 && rMulti.included === 1, `skipped=${rMulti.skipped} included=${rMulti.included}`);
check("skippedRules 含被跳过规则名", rMulti.skippedRules.includes("多条款铁律") && rMulti.skippedRulesTotal === 1, JSON.stringify({ rules: rMulti.skippedRules, total: rMulti.skippedRulesTotal }));

console.log(fail ? `P0 MERGED RENDER FAIL ${fail}` : "P0 MERGED RENDER OK");
process.exit(fail ? 1 : 0);
