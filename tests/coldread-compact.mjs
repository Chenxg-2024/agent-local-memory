// 1.5.5 冷读分类：compact 后冷读、长上下文、真实冷读必须分开。
import { classify } from "../engine/coldread.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const compactRows = [
  { s: "a", t: 1000, model: "m1", prompt: 10000, cacheRead: 9500 },
  { s: "a", t: 1100, type: "compaction", model: "", prompt: 0, cacheRead: 0 },
  { s: "a", t: 1200, model: "m1", prompt: 10000, cacheRead: 100 },
  { s: "a", t: 1300, model: "m1", prompt: 10000, cacheRead: 9500 },
  { s: "a", t: 1400, model: "m1", prompt: 10000, cacheRead: 100 },
];
const rc = classify(compactRows);
check("compact 后冷读单独计数", rc.totals.compactCold === 2, JSON.stringify(rc.totals));
check("compact 后不计异常", rc.totals.abnormal === 0, JSON.stringify({ abnormal: rc.totals.abnormal }));
check("compact 后不计真实冷读", rc.totals.realCold === 0, JSON.stringify({ realCold: rc.totals.realCold }));

const normalRows = [
  { s: "b", t: 2000, model: "m1", prompt: 10000, cacheRead: 9500 },
  { s: "b", t: 2200, model: "m1", prompt: 10000, cacheRead: 100 },
];
const rn = classify(normalRows);
check("无 compact 的冷读仍计真实异常", rn.totals.realCold === 1 && rn.totals.abnormal === 1, JSON.stringify(rn.totals));

const longRows = [
  { s: "c", t: 3000, model: "m1", prompt: 300000, cacheRead: 290000 },
  { s: "c", t: 3200, model: "m1", prompt: 300000, cacheRead: 100 },
];
const rl = classify(longRows);
check("长上下文冷读单独计数", rl.totals.longContext === 1 && rl.totals.realCold === 0, JSON.stringify(rl.totals));

check("模型切换仍单独计数", classify([
  { s: "d", t: 4000, model: "m1", prompt: 10000, cacheRead: 9500 },
  { s: "d", t: 4100, model: "m2", prompt: 10000, cacheRead: 100 },
]).totals.modelSwitchCold === 1);

console.log("");
if (fail) {
  console.log("COLDREAD COMPACT FAIL(" + fail + ")");
  process.exit(1);
}
console.log("COLDREAD COMPACT OK(" + pass + ")");
process.exit(0);
