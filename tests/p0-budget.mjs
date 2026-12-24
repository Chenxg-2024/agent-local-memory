// 1.5.0 Task 1：P0 token 预算纯函数测试（默认 2700；纯函数显式传参用例保留）。
import { P0_BUDGET_TOKENS, estimateTokens, lineTokens, p0BudgetReport } from "../engine/p0-budget.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

check("预算常量 = 2700", P0_BUDGET_TOKENS === 2700, String(P0_BUDGET_TOKENS));
check("中文 1 token/字", estimateTokens("语言铁律") === 4, String(estimateTokens("语言铁律")));
check("英文 4 字符/token", estimateTokens("abcd") === 1, String(estimateTokens("abcd")));
check("中英混合", estimateTokens("中文ab") === 3, String(estimateTokens("中文ab")));
check("单行含 8 结构开销", lineTokens("- [铁律] 中文") === estimateTokens("- [铁律] 中文") + 8);
check("空文本安全", estimateTokens("") === 0 && estimateTokens(null) === 0);

const one = p0BudgetReport(["- [铁律] 语言铁律"]);
check("单条未超", one.over === false && one.included === 1, JSON.stringify(one));

const over = p0BudgetReport(["- [铁律] " + "中".repeat(3000)], 2400);
check("超预算检测", over.over === true && over.tokens > 2400, JSON.stringify(over));

const exact = p0BudgetReport(["- [铁律] " + "中".repeat(2400 - 8 - estimateTokens("- [铁律] "))], 2400);
check("边界不误判", exact.over === false && exact.tokens <= 2400, JSON.stringify(exact));

const trunc = p0BudgetReport(["- [铁律] " + "中".repeat(1200), "- [铁律] " + "中".repeat(1200)], 2400);
check("放不下时停止后续规则", trunc.over === false && trunc.included === 1, JSON.stringify(trunc));

const firstHuge = p0BudgetReport(["- [铁律] " + "中".repeat(3000), "- [铁律] 第二条"], 2400);
check("第一条自身超限时保留并标 over", firstHuge.over === true && firstHuge.included === 1, JSON.stringify(firstHuge));

console.log(fail ? "P0 BUDGET FAIL(" + fail + ")" : "P0 BUDGET OK");
process.exit(fail ? 1 : 0);
