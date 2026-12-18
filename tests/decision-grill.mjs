// 1.5.3：决策简报七要素/拍板上限/渲染。
import { renderBrief, shouldTrigger, validateBrief } from "../engine/decision-grill.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const q = {
  title: "P5 存什么",
  what: "P5 层缺定义",
  why: "不定无法写捕获",
  severity: "优先处理",
  options: ["摘要+证据", "全文", "不记录"],
  tradeoff: "隐私/成本/可追溯",
  recommend: "摘要+证据",
  open: "证据长度待定",
};
const brief = { questions: [q], decisions: ["批准摘要+证据"] };
const v = validateBrief(brief);
check("七要素完整通过", v.ok && v.questionCount === 1 && v.decisionCount === 1, JSON.stringify(v));
const bad = validateBrief({ questions: [{ ...q, what: "" }], decisions: ["x"] });
check("缺要素拒绝", bad.ok === false && bad.errors.some((e) => e.includes("是什么")), JSON.stringify(bad));
const tooMany = validateBrief({ questions: [q], decisions: ["1", "2", "3", "4", "5", "6"] });
check("拍板超过 5 拒绝", tooMany.ok === false && tooMany.errors.some((e) => e.includes("超过 5")), JSON.stringify(tooMany));
const text = renderBrief({ topic: "P5", questions: [q], decisions: ["批准"] });
check("渲染含七要素", ["是什么", "为什么现在处理", "多严重", "方案有哪些", "利弊", "建议", "还没确定"].every((k) => text.includes(k)), text.slice(0, 80));
check("显式触发", shouldTrigger("请 grill 这个方案").trigger === true, "");
check("纯执行不触发", shouldTrigger("把文件复制到 docs").trigger === false, "");

console.log(fail ? `DECISION GRILL FAIL ${fail}` : "DECISION GRILL OK");
process.exit(fail ? 1 : 0);
