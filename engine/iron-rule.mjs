// 铁律判定单一真源（1.4.7 四轮·同批，评审 P1-5）：
// 引擎注入层（memory-engine.isRule）、分片索引重建（shard.rebuildRules）、插件侧（isIronRecord）
// 必须同一口径。历史事故：分片层只认 priority===0，把「仅带 iron 标签、没有 priority 字段」的
// 旧铁律从 meta:rules 索引里静默丢弃 → 可见条目正常但 rules 为空 → P0（含语言铁律）永不注入。
export const IRON_RULE_TAGS = ["iron", "rule", "铁律", "p0"];

/** 是否铁律：P0 无条件；P5+ 明确不是；无 priority 或 P1–P4 的全局 fact 按旧标签兼容。 */
export function isIronRule(record) {
  if (!record || typeof record !== "object") return false;
  if (record.disabled === true) return false;
  if (Number(record.priority) === 0) return true;
  if (Number(record.priority) >= 5) return false;
  if (record.scope !== "global" || record.kind !== "fact") return false;
  const tags = Array.isArray(record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
  return tags.some((t) => IRON_RULE_TAGS.indexOf(t) >= 0);
}

// ── P0 同类去重（1.4.7）：归一化 + 编辑距离相似度；≥0.85 视为同类。 ──
export function ruleNorm(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}
// 归一化同义限定词后再比较，避免“必须/一律/所有”“禁止/不得”造成同义铁律被当成两条。
export function ruleCore(text) {
  return ruleNorm(text)
    .replace(/语言铁律/g, "铁律")
    .replace(/不允许|禁止|严禁|不得|不要|切勿|不可|禁用/g, "禁")
    .replace(/必须|一律|所有|均|都|应当|应该/g, "")
    .replace(/[与和及并]/g, "");
}
export function ruleDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
export function ruleSimilarity(a, b) {
  const x = ruleCore(a);
  const y = ruleCore(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const max = Math.max(x.length, y.length);
  return max ? 1 - ruleDistance(x, y) / max : 0;
}
export function rulePolarity(text) {
  return /禁止|不得|不要|严禁|不允许|切勿|不可/.test(String(text || "")) ? -1 : 1;
}
/** 统一比较入口：相似度 + 双方极性 + 同/反关系。 */
export function compareIronRules(aText, bText) {
  const similarity = ruleSimilarity(aText, bText);
  const polarityA = rulePolarity(aText);
  const polarityB = rulePolarity(bText);
  return { similarity, polarityA, polarityB, relation: polarityA === polarityB ? "same" : "opposite" };
}
