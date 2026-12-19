// 1.5.12 B 方案：P0–P6 层级与按需相关性召回纯函数（唯一层级口径见 docs/PLAN.md §0A.14）。
// 分级：P0 铁律/常识红线（system 每轮）；P1 规律 / P2 专题 / P3 要点 / P4 明细（每轮有资格按需相关性召回）；
//       P5 摘要+证据 / P6 索引归档（不自动注入）。旧 P7–P9 迁 P6 + legacy-low（engine/migrate.mjs）。
export const PRIORITY_MIN = 0;
export const PRIORITY_MAX = 6;
export const GLOBAL_PRIORITY_MAX_DEFAULT = 0; // 全局只共享 P0：跨项目动态召回默认不注入非 P0 全局记录

/** 0–6 范围校验；非法返回 null。 */
export function validPriorityLevel(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < PRIORITY_MIN || r > PRIORITY_MAX) return null;
  return r;
}

/** 归一化到 0–6；非法值回落 fallback（默认 4=明细）。 */
export function clampPriorityLevel(value, fallback = 4) {
  const v = validPriorityLevel(value);
  return v === null ? fallback : v;
}

/**
 * 取消轮次闸：P1–P4 每轮都有资格参与按需相关性召回（再由相关度/预算/条数截断决定是否出现）。
 * P0 走 system（不参与历史动态召回）；P5/P6 不自动注入；无 priority 字段的旧记录按旧行为参与。
 */
export function priorityAutoEligible(priority) {
  if (priority === undefined || priority === null || priority === "") return true;
  const n = Number(priority);
  if (!Number.isFinite(n)) return true;
  const p = Math.max(PRIORITY_MIN, Math.round(n));
  return p >= 1 && p <= 4;
}

/** 兼容旧调用名：priorityAllowed(record|priority, round) —— round 参数已废弃，不参与判定。 */
export function priorityAllowed(value, _round) {
  const p = value && typeof value === "object" ? value.priority : value;
  return priorityAutoEligible(p);
}

/** 优先级排序系数（只做排序加权，不改变候选资格）：P1 1.25 / P2 1.15 / P3 1.08 / 其余 1.0。 */
export function priorityScoreFactor(priority) {
  const n = Number(priority);
  if (!Number.isFinite(n)) return 1;
  const p = Math.round(n);
  if (p === 1) return 1.25;
  if (p === 2) return 1.15;
  if (p === 3) return 1.08;
  return 1;
}

/** 全局只留 P0：scope=global 且 priority≠0 即属“全局非 P0”（默认拒绝新写入/改级，除非显式确认）。 */
export function isGlobalNonP0(scope, priority) {
  if (scope !== "global") return false;
  const p = clampPriorityLevel(priority, 4);
  return p !== 0;
}

export const GLOBAL_NON_P0_ERROR =
  "全局只留 P0：非 P0 全局记忆默认拒绝写入/改级；请写项目域或显式确认（--allow-global-non-p0 / allowGlobalNonP0=true）";
