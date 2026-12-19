// T02：冷读审计口径的纯函数测试（不读真实库、不调模型）。
import { classify, RULE } from "../tools/coldread-audit.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const T0 = Date.UTC(2026, 11, 7, 0, 0, 0);
const row = (min, prompt, cacheRead, s = "s1") => ({ t: T0 + min * 60000, s, model: "p/m", prompt, cacheRead });

// 首轮冷读：正常，不算异常
const r1 = classify([row(0, 100000, 0)]);
check("首轮冷读不算异常", r1.totals.cold === 1 && r1.totals.abnormal === 0);

// 热 → 2 分钟后冷（上热下冷）
const r2 = classify([row(0, 100000, 99000), row(2, 110000, 500)]);
check("上热下冷被识别", r2.totals.abnormal === 1 && r2.totals.hotToCold === 1 && r2.events[0].hotToCold === true);

// 间隔 10 分钟：超出 5 分钟窗口，不算异常
const r3 = classify([row(0, 100000, 99000), row(10, 110000, 500)]);
check("间隔超过 5 分钟不算异常", r3.totals.cold === 1 && r3.totals.abnormal === 0);

// prompt 小于 8192：不算冷读
const r4 = classify([row(0, 5000, 0), row(1, 6000, 0)]);
check("小上下文不计入", r4.totals.cold === 0 && r4.totals.abnormal === 0);

// 白算 token：上一轮 100k，本轮 110k 冷读 → 白算 ≈ 100k
const r5 = classify([row(0, 100000, 99000), row(1, 110000, 0)]);
check("白算 token 估算", r5.totals.wasted >= 99999 && r5.totals.wasted <= 100001, "wasted=" + r5.totals.wasted);

// 分桶
const r6 = classify([row(0, 100000, 99000), row(1, 110000, 0), row(100, 120000, 0)]);
check("分桶 first/le5/gt60", r6.buckets.first.n === 1 && r6.buckets.le5.n === 1 && r6.buckets.gt60.n === 1, JSON.stringify(r6.buckets));

// 规则常量
check("口径常量固定", RULE.COLD_P === 8192 && RULE.COLD_HIT === 0.1 && RULE.HOT_HIT === 0.9 && RULE.TTL_MIN === 5);

console.log(fail ? "COLDREAD AUDIT FAIL(" + fail + ")" : "COLDREAD AUDIT OK");
process.exit(fail ? 1 : 0);
