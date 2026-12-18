// T17/T18：金标准框架的自测（纯函数；不调模型、不读真实库）。
import { validateTasks, scoreTask, wilsonLower, verdict, GOLDEN_MIN_TASKS } from "../engine/golden.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const good = { id: "t1", prompt: "把 A 转成 B", constraints: ["c1", "c2"], mustRecall: ["m1"], mustNotRecall: ["x1"], subtasks: [{ id: "s1", requires: ["f1"] }, { id: "s2", requires: ["f2"] }] };
const v = validateTasks([good]);
check("合法任务通过校验", v.ok === true && v.count === 1);
check("50 任务门槛显式记录", GOLDEN_MIN_TASKS === 50 && v.meetsMin === false, String(v.meetsMin));
check("缺字段被拒绝", validateTasks([{ id: "bad" }]).ok === false);
check("重复 id 被拒绝", validateTasks([good, { ...good }]).ok === false);

const s = scoreTask(good, { visibleConstraintIds: ["c1"], recalledIds: ["m1", "x1"], subtaskFacts: { s1: ["f1"], s2: [] } });
check("TUC 正确", s.tuc === 0.5, String(s.tuc));
check("HA 正确", s.ha === 0.5, String(s.ha));
check("precision 正确", s.precision === 0.5, String(s.precision));
check("recall 正确", s.recall === 1);

const lower = wilsonLower(100, 100);
check("Wilson 下限（100/100）≈0.963", lower > 0.96 && lower < 0.97, lower.toFixed(4));

check("verdict：样本不足不达标", verdict(0.995, 0.995, 118, 600).ok === false);
check("verdict：600 零失败达标 99.2%", verdict(1, 0.992, 600, 300).ok === true);

console.log(fail ? "GOLDEN FAIL(" + fail + ")" : "GOLDEN OK");
process.exit(fail ? 1 : 0);
