// 1.4.8 整改（T13）：冷读审计的共享实现（CLI / GUI / tools 共用同一口径）。
// 口径：冷读 = prompt ≥ 8192 且命中率 < 10%；异常 = 非首轮且间隔 ≤ 5 分钟；上热下冷 = 上一轮命中 ≥ 90%。
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadSystemChanges, splitSummary } from "./coldread-split.mjs";

export const RULE = { COLD_P: 8192, COLD_HIT: 0.1, HOT_HIT: 0.9, TTL_MIN: 5, COMPACT_MIN: 10, LONG_P: 200000, PREFIX_DELTA: 0.1 };

/** 纯函数：对 [{t,s,model,prompt,cacheRead}] 分类。 */
export function classify(rows, rule = RULE) {
  const totals = { n: 0, prompt: 0, cacheRead: 0, cold: 0, coldPrompt: 0, abnormal: 0, abnormalPrompt: 0, hotToCold: 0, hotToColdPrompt: 0, modelSwitchCold: 0, compactCold: 0, longContext: 0, prefixChanged: 0, realCold: 0, wasted: 0 };
  const b = { first: 0, le5: 0, le60: 0, gt60: 0 };
  const coldBy = { first: 0, le5: 0, le60: 0, gt60: 0 };
  const events = [];
  const last = new Map();
  const compactAt = new Map();
  for (const r of rows) {
    if (r.type === "compaction") {
      compactAt.set(r.s, Number(r.t));
      continue;
    }
    const p = Number(r.prompt) || 0;
    const cr = Number(r.cacheRead) || 0;
    const prev = last.get(r.s) || null;
    const gap = prev ? (Number(r.t) - prev.t) / 60000 : null;
    const cold = p >= rule.COLD_P && cr / p < rule.COLD_HIT;
    // 1.5.5：模型切换后 TTL 内的缓存失效都算“模型切换导致”，
    // 不能只比相邻两条——切换后的第一条通常已预热、第二条才掉，会被漏判。
    let modelChangedAt = prev ? prev.modelChangedAt : null;
    if (prev && r.model && prev.model && r.model !== prev.model) modelChangedAt = Number(r.t);
    else if (prev && r.model === prev.model && prev.p > 0 && prev.cr / prev.p >= rule.HOT_HIT) modelChangedAt = null;
    const modelSwitch = Boolean(prev && modelChangedAt && Number(r.t) - modelChangedAt <= rule.TTL_MIN * 60000);
    // 1.5.3：模型切换导致的缓存失效不计入“异常/上热下冷”，单独计数。
    const cAt = compactAt.get(r.s) || 0;
    const compactCold = cold && !modelSwitch && cAt > 0 && Number(r.t) - cAt <= rule.COMPACT_MIN * 60000;
    const abnormal = cold && !modelSwitch && !compactCold && prev !== null && gap <= rule.TTL_MIN;
    const hotToCold = abnormal && prev.cr / prev.p >= rule.HOT_HIT;
    const deltaPct = prev ? Math.abs(p - prev.p) / Math.max(1, prev.p) : 0;
    const longContext = abnormal && p >= rule.LONG_P;
    const prefixChanged = abnormal && !longContext && deltaPct > rule.PREFIX_DELTA;
    const realCold = abnormal && !longContext && !prefixChanged;
    const bucket = prev === null ? "first" : gap <= rule.TTL_MIN ? "le5" : gap <= 60 ? "le60" : "gt60";
    totals.n++;
    totals.prompt += p;
    totals.cacheRead += cr;
    b[bucket]++;
    if (cold) {
      totals.cold++;
      totals.coldPrompt += p;
      coldBy[bucket]++;
      if (modelSwitch) totals.modelSwitchCold++;
      if (compactCold) totals.compactCold++;
    }
    if (abnormal) {
      totals.abnormal++;
      totals.abnormalPrompt += p;
      totals.wasted += Math.max(0, p - Math.max(0, p - prev.p));
      if (longContext) totals.longContext++;
      else if (prefixChanged) totals.prefixChanged++;
      else totals.realCold++;
      if (hotToCold) {
        totals.hotToCold++;
        totals.hotToColdPrompt += p;
      }
      events.push({ at: new Date(Number(r.t)).toISOString(), session: String(r.s).slice(0, 12), model: r.model, prompt: p, cacheRead: cr, gapMin: +gap.toFixed(1), prevHit: +((100 * prev.cr) / prev.p).toFixed(1), hotToCold, modelSwitch, longContext, prefixChanged, realCold, deltaPct: +(deltaPct * 100).toFixed(1) });
    }
    last.set(r.s, { t: Number(r.t), p, cr, model: r.model, modelChangedAt });
  }
  totals.hitPct = totals.prompt ? +((100 * totals.cacheRead) / totals.prompt).toFixed(2) : null;
  const pct = (a, n) => (n ? +((100 * a) / n).toFixed(2) : null);
  return { rule, totals, buckets: Object.fromEntries(Object.entries(b).map(([k, n]) => [k, { n, cold: coldBy[k], coldRatePct: pct(coldBy[k], n) }])), events };
}

export function readRows(dbPath, days) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const since = Date.now() - Math.max(1, days) * 86400 * 1000;
  return db
    .prepare(
      `select session_id s, time_created t, type,
              (json_extract(data,'$.model.providerID') || '/' || json_extract(data,'$.model.id')) model,
              (coalesce(json_extract(data,'$.tokens.input'),0) + coalesce(json_extract(data,'$.tokens.cache.read'),0) + coalesce(json_extract(data,'$.tokens.cache.write'),0)) prompt,
              coalesce(json_extract(data,'$.tokens.cache.read'),0) cacheRead
       from session_message
       where time_created >= ? and (type='compaction' or (type='assistant' and json_extract(data,'$.tokens.input') is not null))
       order by session_id, time_created`,
    )
    .all(since);
}

export function defaultDbPath() {
  return join(homedir(), ".local", "share", "opencode", "opencode.db");
}

/** 组合审计：分类 + 插件 P0 漂移归因；pluginAlert 只在 P0 段变化时 >0。 */
export function audit(dbPath, days) {
  const r = classify(readRows(dbPath, days));
  const system = loadSystemChanges();
  const split = splitSummary(r.events, system);
  return { ...r, split, pluginAlert: split.pluginSystemDrift };
}
