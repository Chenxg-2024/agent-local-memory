// 1.5.3 安全批：模型切换导致的冷读不计入异常，但单独计数。
import { classify } from "../engine/coldread.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const rows = [
  { s: "a", t: 1000, model: "m1", prompt: 10000, cacheRead: 9500 },
  { s: "a", t: 2000, model: "m2", prompt: 10000, cacheRead: 100 },
  { s: "a", t: 3000, model: "m2", prompt: 10000, cacheRead: 9500 },
  { s: "a", t: 4000, model: "m2", prompt: 10000, cacheRead: 100 },
];
const r = classify(rows);
check("模型切换冷读单独计数", r.totals.modelSwitchCold === 1, JSON.stringify(r.totals));
check("模型切换不计异常", r.totals.abnormal === 1, JSON.stringify({ abnormal: r.totals.abnormal }));
check("同模型冷读仍计异常", r.totals.hotToCold === 1, JSON.stringify({ hotToCold: r.totals.hotToCold }));
check("冷读总量保留", r.totals.cold === 2, JSON.stringify({ cold: r.totals.cold }));
check("缓存命中率公式不变", r.totals.hitPct === Number(((9500 + 100 + 9500 + 100) / 40000 * 100).toFixed(2)), String(r.totals.hitPct));

console.log(fail ? `COLDREAD SWITCH FAIL ${fail}` : "COLDREAD SWITCH OK");
process.exit(fail ? 1 : 0);
