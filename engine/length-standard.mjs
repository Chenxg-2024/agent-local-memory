// 上下文长度分档标准：命中率不能用一个固定值，因为固定未命中（用户输入/工具结果/系统变化）
// 占比 = U0 / P。同样 1000 token 的未命中，在 64k 上下文里占 1.6%，在 1M 里只占 0.1%。
//
// 判定口径：每档取「单请求命中率 P50 + 稳态聚合」；样本 n<20 标 insufficient（不判失败）。
// 标准是下限，不是目标值；实测高于标准属于正常余量。
export const BUCKETS = [64000, 128000, 192000, 262000, 400000, 1000000];
export const BUCKET_LABEL = {
  64000: "≤64k",
  128000: "64–128k",
  192000: "128–192k",
  262000: "192–262k",
  400000: "262–400k",
  1000000: "≥400k",
};

// 1.4.7 标准分层（用户 2026-12-02 重定义）：
// - KPI：召回准确率 ≥ 99.5%（注入精度为主，语义相对窗口 + 实词锚定 + 意图过滤）
// - 观测：cache 命中率是准确注入后的结果，不是考核项；下表仅作告警线。
export const RECALL_ACCURACY_TARGET = 0.995;

export const CACHE_HIT_BASELINE = {
  64000: 95.0,
  128000: 98.0,
  192000: 98.5,
  262000: 98.8,
  400000: 99.0,
  1000000: 99.2,
};

// 兼容旧引用：LENGTH_STANDARD 现在表示 cache 命中率告警线（非 KPI）。
export const LENGTH_STANDARD = CACHE_HIT_BASELINE;

// 每档的注入参数：唯一记忆前提是「每轮都注入」，所以间隔固定 1；
// 小上下文用更少的条数与预算控制 token 增量，而不是跳轮（跳轮会让模型某几轮完全失忆）。
export const LENGTH_PROFILES = {
  64000: { contextMaxItems: 1, contextBudget: 300, hookInjectEvery: 1, p4Every: 1 },
  128000: { contextMaxItems: 3, contextBudget: 900, hookInjectEvery: 1, p4Every: 1 },
  192000: { contextMaxItems: 4, contextBudget: 1200, hookInjectEvery: 1, p4Every: 1 },
  262000: { contextMaxItems: 5, contextBudget: 1500, hookInjectEvery: 1, p4Every: 1 },
  400000: { contextMaxItems: 5, contextBudget: 1500, hookInjectEvery: 1, p4Every: 1 },
  1000000: { contextMaxItems: 5, contextBudget: 1500, hookInjectEvery: 1, p4Every: 1 },
};

// 注入层级：只有 P0 进 system（固定文本，缓存前缀友好）；P1–P4 每轮有资格按需相关性召回（分别挂 messages，预算截断）；
// P5/P6 不自动注入，只可手动检索。（1.5.12 B 方案：取消按轮次跳过的轮次闸，见 engine/priority-policy.mjs）
export const INJECT_TIERS = {
  0: { channel: "system", every: 1, fixed: true, note: "铁律：固定文本，每轮 system；内容不变才不破坏前缀" },
  1: { channel: "messages", every: 1, note: "规律：有资格每轮按需相关性召回，挂 messages（受条数/预算截断）" },
  2: { channel: "messages", every: 1, note: "专题：有资格每轮按需相关性召回，挂 messages（受条数/预算截断）" },
  3: { channel: "messages", every: 1, note: "要点：有资格每轮按需相关性召回，挂 messages（受条数/预算截断）" },
  4: { channel: "messages", every: 1, note: "明细：有资格每轮按需相关性召回，挂 messages（受条数/预算截断）" },
  5: { channel: "none", every: 0, note: "P5 摘要+证据：不自动注入，只可手动检索" },
  6: { channel: "none", every: 0, note: "P6 索引/归档：不自动注入，只可手动检索" },
};

// 1.4.8 整改（T20）：最小样本 10 → 100。样本不足一律判“未验证”，不再默认记 PASS；
// 低流量档位需要通过受控复现补样本，而不是降低门槛。
export const MIN_SAMPLES = 100;

export function bucketOf(denom) {
  const d = Math.max(0, Number(denom) || 0);
  for (const b of BUCKETS) if (d <= b) return b;
  return 1000000;
}

export function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return Number((sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)).toFixed(2));
}

function pct(hit, denom) {
  return denom > 0 ? Number(((hit / denom) * 100).toFixed(2)) : null;
}

/** 同一会话内：排除首轮、>60s 间隔、上下文跳变 >2000。返回稳态请求集合。 */
export function markSteady(recs) {
  const bySession = new Map();
  for (const r of recs) {
    if (!bySession.has(r.session)) bySession.set(r.session, []);
    bySession.get(r.session).push(r);
  }
  const steady = new Set();
  for (const list of bySession.values()) {
    list.sort((a, b) => a.ts - b.ts);
    let prev = null;
    for (const r of list) {
      const cold = !prev;
      const gap = prev ? (r.ts - prev.ts) / 1000 : 0;
      const jump = !cold && r.denom - prev.denom > 2000;
      if (!cold && gap <= 60 && !jump) steady.add(r);
      prev = r;
    }
  }
  return steady;
}

export function summarizeByLength(recs) {
  const steady = markSteady(recs);
  const out = [];
  for (const b of BUCKETS) {
    const all = recs.filter((r) => bucketOf(r.denom) === b);
    const st = all.filter((r) => steady.has(r));
    const hit = all.reduce((a, r) => a + r.hit, 0);
    const denom = all.reduce((a, r) => a + r.denom, 0);
    const sHit = st.reduce((a, r) => a + r.hit, 0);
    const sDenom = st.reduce((a, r) => a + r.denom, 0);
    const rates = st.map((r) => pct(r.hit, r.denom));
    const byModel = new Map();
    for (const r of st) {
      const m = r.model || "(unknown)";
      if (!byModel.has(m)) byModel.set(m, []);
      byModel.get(m).push(pct(r.hit, r.denom));
    }
    const models = [...byModel.entries()]
      .filter(([, v]) => v.length >= 5)
      .map(([m, v]) => ({ model: m, n: v.length, p50: quantile(v, 0.5) }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 4);
    // 判定用「样本 ≥20 的模型中 P50 最高者」：样本最多不代表健康（弱模型可能样本更多）。
    // 弱模型仍列在 models 里单列，它属于模型选择问题，不能通过调参修复。
    const allModels = [...byModel.entries()]
      .map(([m, v]) => ({ model: m, n: v.length, p50: quantile(v, 0.5) }))
      .sort((a, b) => b.n - a.n);
    const eligible = allModels.filter((m) => m.n >= MIN_SAMPLES);
    const main = (eligible.length ? [...eligible].sort((a, b) => b.p50 - a.p50) : allModels)[0] || null;
    const mainP50 = main && main.n >= 5 ? main.p50 : quantile(rates, 0.5);
    out.push({
      bucket: b,
      label: BUCKET_LABEL[b],
      standard: LENGTH_STANDARD[b],
      n: all.length,
      steadyN: st.length,
      overall: pct(hit, denom),
      steady: pct(sHit, sDenom),
      p50: quantile(rates, 0.5),
      mainModel: main ? main.model : "",
      mainP50,
      p95: quantile(rates, 0.95),
      medianMissTokens: quantile(all.map((r) => Math.max(0, r.denom - r.hit)), 0.5),
      medianPrompt: quantile(all.map((r) => r.denom), 0.5),
      models,
      verdict: judgeBucket({ n: all.length, p50: mainP50 }, LENGTH_STANDARD[b]),
    });
  }
  return out;
}

export function judgeBucket({ n, p50 }, standard) {
  if (!n || n < MIN_SAMPLES || p50 === null || p50 === undefined) return "insufficient";
  const std = Number(standard);
  if (!Number.isFinite(std)) return "insufficient";
  return p50 >= std ? "pass" : "fail";
}

/** 用实测数据判定整张分档表；返回失败档位。 */
export function judgeBuckets(buckets) {
  const fails = [];
  const insufficient = [];
  for (const b of buckets || []) {
    const std = LENGTH_STANDARD[b.bucket];
    const rate = b.mainP50 === undefined || b.mainP50 === null ? b.p50 : b.mainP50;
    // 与 judgeBucket 同口径：稳态样本为 0（rate=null，如整档都是冷轮/间隔轮）判 insufficient，
    // 不判 fail——「样本不足不判失败」（文件头口径）。旧写法把 null >= std 当成 fail，
    // workbuddy 262–400k（n=12、稳态 0）被误判 FAIL。
    const verdict =
      b.n < MIN_SAMPLES || rate === null || rate === undefined
        ? "insufficient"
        : rate >= std
          ? "pass"
          : "fail";
    if (verdict === "fail") fails.push({ ...b, standard: std, deficit: Number((std - rate).toFixed(2)) });
    if (verdict === "insufficient") insufficient.push(b.bucket);
  }
  return { pass: fails.length === 0, fails, insufficient, standard: LENGTH_STANDARD };
}

/** 按上下文 token 数选注入档位（P4 频率与条数/预算）。 */
export function profileFor(contextTokens) {
  const b = bucketOf(contextTokens);
  return { bucket: b, label: BUCKET_LABEL[b], ...LENGTH_PROFILES[b] };
}

/** 理论命中率下界：hit = 1 - (U0 + I) / P。用于解释标准为什么随 P 变化。 */
export function expectedHit(denom, missTokens) {
  const p = Math.max(1, Number(denom) || 0);
  const u = Math.max(0, Number(missTokens) || 0);
  return Number(((1 - u / p) * 100).toFixed(2));
}

// ── 1.4.7 动态标准：标准不是固定 98.5%，而是 P × Δ_plugin × agent 的函数 ──
// 每档 Δ_plugin 预算；超预算先降条数/正文，不砍 P0。
export const DELTA_BUDGETS = {
  64000: 300,
  128000: 400,
  192000: 500,
  262000: 600,
  400000: 800,
  1000000: 1000,
};

/**
 * target = 1 − (Δ_user + Δ_plugin) / P − slackPp/100
 * 返回百分数（如 98.41）。slack 给 agent/provider 波动留 0.5pp。
 */
export function dynamicTarget(promptTokens, deltaUser, deltaPlugin, slackPp = 0.5) {
  const p = Math.max(1, Number(promptTokens) || 0);
  const du = Math.max(0, Number(deltaUser) || 0);
  const dp = Math.max(0, Number(deltaPlugin) || 0);
  const slack = Math.max(0, Number(slackPp) || 0);
  return Number(((1 - (du + dp) / p) * 100 - slack).toFixed(2));
}

// ── 1.4.7 动态召回预算（三矩阵之一）──
// budget = clamp(P × ratio(mode) × modelFactor × agentFactor, floor, cap)
// cap = 档位 Δ 预算 × modelFactor × agentFactor（directive 模式再 ×1.2）
export const MODE_RATIOS = { directive: 0.006, recall: 0.004, chat: 0 };
export const MODEL_FACTORS = { qwen: 0.7, deepseek: 1.0, unknown: 1.0 };
export const AGENT_FACTORS = { opencode: 1.0, codex: 0.9, workbuddy: 0.9, pi: 0.8, loomy: 0.9, hook: 0.9 };

export function modelFamilyOf(modelId) {
  const id = String(modelId || "").toLowerCase();
  if (/qwen3\.8-flash-next|iq3/.test(id)) return "qwen";
  if (/deepseek/.test(id)) return "deepseek";
  return "unknown";
}

export function agentFactorOf(agentId) {
  const id = String(agentId || "").toLowerCase();
  if (/opencode/.test(id)) return AGENT_FACTORS.opencode;
  if (/codex/.test(id)) return AGENT_FACTORS.codex;
  if (/workbuddy/.test(id)) return AGENT_FACTORS.workbuddy;
  if (/(^|\W)pi(\W|$)/.test(id)) return AGENT_FACTORS.pi;
  if (/loomy/.test(id)) return AGENT_FACTORS.loomy;
  if (/hook/.test(id)) return AGENT_FACTORS.hook;
  return 1.0;
}

export function dynamicBudget(promptTokens, { model = "", agent = "", mode = "recall" } = {}) {
  const p = Math.max(1, Number(promptTokens) || 0);
  const ratio = MODE_RATIOS[mode] === undefined ? MODE_RATIOS.recall : MODE_RATIOS[mode];
  const mf = MODEL_FACTORS[modelFamilyOf(model)] || 1;
  const af = agentFactorOf(agent);
  const capBase = Math.round(DELTA_BUDGETS[bucketOf(p)] * mf * af);
  const cap = mode === "directive" ? Math.round(capBase * 1.2) : capBase;
  const floor = Math.min(cap, Math.max(192, Math.round(256 * af)));
  const tokens = ratio === 0 ? 0 : Math.max(floor, Math.min(cap, Math.round(p * ratio * mf * af)));
  return { tokens, chars: tokens * 2, model: modelFamilyOf(model), agent: String(agent || ""), mode, floor, cap };
}

// ── 按模型的 cache 观测基线（告警线，不是 KPI）──
// 依据：deepseek 系实测 98.9–99.6%（缓存友好）；qwen3.8-flash-next 在 opencode 94.74%，
// 但注入量只占 P 的约 0.2%，即使把注入降到 0 理论值仍是 99.8% —— 差距来自 provider/模型
// 侧的缓存能力，不是注入预算能修复的。因此按模型分列基线，避免把模型限制误判为插件问题。
export const MODEL_CACHE_BASELINES = {
  deepseek: 98.5,
  qwen: 94.0,
  unknown: 98.5,
};

export function cacheBaselineFor(modelId) {
  const id = String(modelId || "").toLowerCase();
  if (/qwen3\.8-flash-next|iq3/.test(id)) return MODEL_CACHE_BASELINES.qwen;
  if (/deepseek/.test(id)) return MODEL_CACHE_BASELINES.deepseek;
  return MODEL_CACHE_BASELINES.unknown;
}

/** 动态判定：超 Δ_plugin 预算直接 fail；否则 hit ≥ target 才 pass。 */
export function judgeDynamic({ promptTokens, deltaUser = 0, deltaPlugin = 0, hitPct, slackPp = 0.5 } = {}) {
  const p = Math.max(1, Number(promptTokens) || 0);
  const du = Math.max(0, Number(deltaUser) || 0);
  const dp = Math.max(0, Number(deltaPlugin) || 0);
  const budget = DELTA_BUDGETS[bucketOf(p)];
  const overBudget = dp > budget;
  const hit = Number.isFinite(Number(hitPct)) ? Number(hitPct) : expectedHit(p, du + dp);
  const target = dynamicTarget(p, du, dp, slackPp);
  const pass = !overBudget && hit >= target;
  return {
    pass,
    hit: Number(hit.toFixed(2)),
    target,
    deltaTotal: du + dp,
    deltaPlugin: dp,
    budget,
    overBudget,
    deficit: pass ? 0 : Number((target - hit).toFixed(2)),
  };
}
