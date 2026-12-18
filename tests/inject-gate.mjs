// 1.4.2 低频注入门控回归：公式、中文/英文估算、首轮/跳过/32 轮兜底/压缩后重注入
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// 源码包布局在 plugins/agent-local-memory/ 下，运行时布局在根；两种都能跑。
import { existsSync } from "node:fs";
const pluginTs = [
  join(here, "..", "local-memory.ts"),
  join(here, "..", "plugins", "agent-local-memory", "local-memory.ts"),
].find((p) => existsSync(p));
if (!pluginTs) throw new Error("找不到 local-memory.ts（源码包/运行时布局均未命中）");
const mod = await import("file:///" + pluginTs.replace(/\\/g, "/"));
const h = mod.__olmTestHooks;

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log("PASS  " + name + (detail ? "  " + detail : ""));
  } else {
    fail++;
    console.log("FAIL  " + name + (detail ? "  " + detail : ""));
  }
}

const cases = [
  // 1.4.7：单次注入预算 = min(0.4%×P, 该上下文档的 Δ 预算, 1200)
  [65536, 262, 48000],
  [131072, 500, 48000],
  [196608, 600, 48000],
  [262144, 800, 48000],
  [1048576, 1000, 80000],
];
for (const [p, b, r] of cases) {
  const plan = h.contextPlan(p);
  check("plan " + p + " budget", plan.budgetTokens === b, plan.budgetTokens + " vs " + b);
  check("plan " + p + " refresh", plan.refreshTokens === r, plan.refreshTokens + " vs " + r);
}

const zh = "你好，世界。这是一段中文记忆内容。";
const en = "hello world, this is an english memory entry.";
const zhTokens = h.estimateTextTokens(zh);
const enTokens = h.estimateTextTokens(en);
check("中文 2.0 字符/token", Math.abs(zh.length / zhTokens - 2.0) < 0.15, zh.length + "/" + zhTokens);
check("英文 4.5 字符/token", Math.abs(en.length / enTokens - 4.5) < 0.35, en.length + "/" + enTokens);
check("中文预算换算 < 2.2", h.charsPerTokenOf(zh) < 2.2, String(h.charsPerTokenOf(zh)));

const sid = "test-gate-" + Date.now();
h.injectGate.clear();
const d1 = h.injectDecision(sid, 100000);
check("首轮必注入", d1.inject === true, JSON.stringify(d1.plan));
h.commitInjection(d1.slot, d1.plan.promptTokens);
const d2 = h.injectDecision(sid, 102000);
check("+2k < refresh 跳过", d2.inject === false && d2.since === 2000, JSON.stringify({ since: d2.since, refresh: d2.plan.refreshTokens }));
let d = d2;
for (let i = 0; i < 19; i++) d = h.injectDecision(sid, 102000 + 2000 * (i + 1));
check("20 轮兜底强制注入", d.inject === true && d.stale === true && d.rounds === 20, JSON.stringify({ rounds: d.rounds, stale: d.stale }));
h.commitInjection(d.slot, d.plan.promptTokens, d.turn);
const d3 = h.injectDecision(sid, 102000 + 2000 * 20 + 500);
check("commit 后 rounds 归零", d3.rounds === 1 && d3.inject === false, JSON.stringify({ rounds: d3.rounds, since: d3.since }));
const shrink = h.injectDecision(sid, 50000);
check("压缩缩短后重注入", shrink.inject === true && shrink.stale === true, JSON.stringify({ since: shrink.since }));

check(
  "导出常量与 1.4.8 整改 方案一致",
  h.contextGateConstants.maxRounds === 20 &&
    h.contextGateConstants.refreshMin === 48000 &&
    h.contextGateConstants.refreshMax === 80000 &&
    h.contextGateConstants.baseline === 30000 &&
    h.contextGateConstants.budgetMin === 256 &&
    h.contextGateConstants.budgetMax === 1200,
  JSON.stringify(h.contextGateConstants),
);

console.log("RESULT " + pass + "/" + (pass + fail));
process.exit(fail === 0 ? 0 : 1);
