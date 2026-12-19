// 1.4.6 分档标准回归：分桶边界 / 统计 / 判定 / 注入档位 / 层级设计
import {
  BUCKETS,
  bucketOf,
  summarizeByLength,
  judgeBuckets,
  profileFor,
  LENGTH_STANDARD,
  LENGTH_PROFILES,
  INJECT_TIERS,
  expectedHit,
  dynamicTarget,
  judgeDynamic,
  DELTA_BUDGETS,
} from "../engine/length-standard.mjs";

let bad = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (!ok) bad++;
}

// 1) 分桶边界
check("64k 边界", bucketOf(64000) === 64000 && bucketOf(64001) === 128000);
check("128k 边界", bucketOf(128000) === 128000 && bucketOf(128001) === 192000);
check("262k 边界", bucketOf(262000) === 262000 && bucketOf(262001) === 400000);
check("超 1M 归最大档", bucketOf(1000001) === 1000000 && bucketOf(999999) === 1000000);

// 2) 标准随上下文单调递增，且小档更宽松
const standards = BUCKETS.map((b) => LENGTH_STANDARD[b]);
check("分档标准单调递增", standards.every((v, i) => i === 0 || v > standards[i - 1]), standards.join(" → "));
check("64k 标准低于 1M 标准至少 3pp", standards[0] + 3 <= standards[standards.length - 1], standards[0] + " vs " + standards[standards.length - 1]);

// 3) 注入档位：小上下文更少更慢，大上下文每轮
const small = profileFor(64000);
const large = profileFor(1000000);
check("64k 档注入更保守（1 条/300 字，仍每轮）", small.contextMaxItems === 1 && small.contextBudget === 300 && small.hookInjectEvery === 1, JSON.stringify(small));
check("1M 档允许每轮注入", large.contextMaxItems === 5 && large.hookInjectEvery === 1, JSON.stringify(large));
check("六档参数齐全", BUCKETS.every((b) => LENGTH_PROFILES[b] && LENGTH_PROFILES[b].hookInjectEvery >= 1));

// 4) 注入层级：只有 P0 进 system；P1–P4 每轮有资格按需相关性召回；P5/P6 不注入
check("P0 走 system", INJECT_TIERS[0].channel === "system" && INJECT_TIERS[0].every === 1);
check("P1-P4 走 messages 且每轮有资格（无轮次闸）", [1, 2, 3, 4].every((p) => INJECT_TIERS[p].channel === "messages" && INJECT_TIERS[p].every === 1));
check("P5 不自动注入", INJECT_TIERS[5].channel === "none");
check("P6 不自动注入", INJECT_TIERS[6] && INJECT_TIERS[6].channel === "none");

// 5) 合成样本：统计与判定
function synth(denom, rate, n = 30, session = "s") {
  const out = [];
  let ts = Date.now();
  for (let i = 0; i < n; i++) {
    ts += 1000;
    out.push({ session, ts, denom, hit: Math.round(denom * rate), model: "m" });
  }
  return out;
}
const recs = [];
for (const b of BUCKETS) recs.push(...synth(b === 64000 ? 50000 : b, 0.995, 30, "s" + b));
const buckets = summarizeByLength(recs);
check("六档都有统计", buckets.filter((b) => b.n > 0).length === BUCKETS.length, buckets.map((b) => b.n).join(","));
check("P50 接近合成值", buckets.every((b) => b.p50 >= 99 && b.p50 <= 100), buckets.map((b) => b.p50).join(","));
const verdict = judgeBuckets(buckets);
check("高命中样本全部 pass", verdict.pass && verdict.fails.length === 0, JSON.stringify(verdict.fails));

// 6) 低命中必须 fail，样本不足必须 insufficient
const low = summarizeByLength(synth(64000, 0.90, 120, "low"));
const lowVerdict = judgeBuckets(low);
check("64k 命中 90%（样本 120≥100）判 fail", lowVerdict.pass === false && lowVerdict.fails[0] && lowVerdict.fails[0].bucket === 64000, JSON.stringify(lowVerdict.fails[0] || {}));
const few = summarizeByLength(synth(64000, 0.99, 5, "few"));
const fewVerdict = judgeBuckets(few);
check("样本 <100 判 insufficient", fewVerdict.pass === true && fewVerdict.insufficient.includes(64000), fewVerdict.insufficient.join(","));

// 6b) n ≥ 门槛但稳态样本为 0（整档都是间隔 >60s 的冷轮 → P50=null）：判 insufficient，不得判 fail
const coldOnly = Array.from({ length: 12 }, (_, i) => ({ session: "cold", ts: 1000 + i * 100000, denom: 300000, hit: 297000, model: "m" }));
const coldVerdict = judgeBuckets(summarizeByLength(coldOnly));
check(
  "稳态样本 0 判 insufficient 不判 fail（1.4.7 四轮口径统一）",
  coldVerdict.pass === true && coldVerdict.fails.length === 0 && coldVerdict.insufficient.includes(400000),
  JSON.stringify({ pass: coldVerdict.pass, fails: coldVerdict.fails.length, insufficient: coldVerdict.insufficient }),
);

// 7) 理论下界：固定未命中在 64k 中占比更高
const miss = 1000;
check("同 1000 未命中：64k 命中低于 1M", expectedHit(64000, miss) < expectedHit(1000000, miss), expectedHit(64000, miss) + " < " + expectedHit(1000000, miss));

// 8) 1.4.7 动态公式：target = 1 − (Δ_user + Δ_plugin)/P − slack
const t1 = dynamicTarget(64000, 200, 500);
check("动态 target 64k/Δ700 = 98.41", t1 === 98.41, String(t1));
const d1 = judgeDynamic({ promptTokens: 64000, deltaUser: 200, deltaPlugin: 300, hitPct: 98.91 });
check("动态判定: 98.91 ≥ 98.72 pass", d1.pass === true && d1.target === 98.72, JSON.stringify(d1));
const d2 = judgeDynamic({ promptTokens: 64000, deltaUser: 200, deltaPlugin: 300, hitPct: 98.0 });
check("动态判定: 98.0 < 98.72 fail", d2.pass === false && d2.deficit > 0, JSON.stringify(d2));
const t2 = dynamicTarget(1000000, 200, 500);
check("动态 target 1M/Δ700 高于 64k", t2 > t1, t1 + " < " + t2);
check(
  "Δ_plugin 预算 300/400/500/600/800/1000",
  BUCKETS.every((b, i) => DELTA_BUDGETS[b] === [300, 400, 500, 600, 800, 1000][i]),
  BUCKETS.map((b) => DELTA_BUDGETS[b]).join(","),
);
const d3 = judgeDynamic({ promptTokens: 64000, deltaUser: 0, deltaPlugin: 1200, hitPct: 99 });
check("超 Δ_plugin 预算直接 fail", d3.pass === false && d3.overBudget === true, JSON.stringify(d3));

console.log(bad ? "\nCACHE LENGTH FAIL " + bad : "\nCACHE LENGTH OK");
process.exit(bad ? 1 : 0);
