// U-27：观测覆盖率的纯函数测试（不读真实库）。
import { hash32, matchCoverage } from "../tools/observe-coverage.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const T = Date.UTC(2026, 11, 7, 3, 0, 0);
const S = hash32("ses_abc");
const obs = [
  { at: new Date(T).toISOString(), session: S },
  { at: new Date(T + 60000).toISOString(), session: S },
  { at: new Date(T + 600000).toISOString(), session: S },
];
const req = [
  { session: S, t: T + 1000, model: "p/m" },
  { session: S, t: T + 61000, model: "p/m" },
  { session: S, t: T + 800000, model: "p/m" },
];
const r = matchCoverage(obs, req);
check("匹配 2/3，缺记 1", r.total === 3 && r.covered === 2 && r.missing === 1, JSON.stringify({ c: r.covered, m: r.missing, rate: r.rate }));

const other = matchCoverage(obs, [{ session: hash32("ses_other"), t: T, model: "p/m" }]);
check("不同 session 不匹配", other.covered === 0 && other.missing === 1);

const empty = matchCoverage([], req);
check("无观测时 rate=0", empty.covered === 0 && empty.rate === 0);

check("session 哈希稳定", hash32("ses_abc") === hash32("ses_abc") && hash32("ses_abc") !== hash32("ses_abd"));

console.log(fail ? "OBSERVE COVERAGE FAIL(" + fail + ")" : "OBSERVE COVERAGE OK");
process.exit(fail ? 1 : 0);
