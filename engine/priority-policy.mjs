// 1.5.12 B 方案：P0–P6 层级与按需相关性召回纯函数（唯一层级口径见 docs/BLUEPRINT.md §0A.14）。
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

/**
 * 1.5.13（联合终稿 v3）：P0 内容质量闸门。明显不是可执行规则的垃圾文本（空内容/原始会话 JSON 残片/
 * 测试残留词/整条纯大写代号/重复字符占位/极短纯 ASCII 占位词）不得晋升为 P0；返回原因字符串，空串=通过。
 * 人工 lowValueManual 标记由调用层（memory-engine/p0-candidates/gui-server）合并，本函数只做纯文本规则判定。
 */
export function p0LowValueReason(text, title = "") {
  const raw = String(text == null ? "" : text).trim();
  const ttl = String(title == null ? "" : title).trim();
  const both = (ttl + "\n" + raw).trim();
  if (!raw && !ttl) return "内容为空，无可执行规则";
  if (/RAW_JSON_START|RAW_JSON_END|"memoryBlock"\s*:|"uid"\s*:\s*"[0-9a-f]{8}-|<\/?conversation-checkpoint>|<system-reminder>|<available_skills>|<!--\s*RAW_JSON/i.test(both)) {
    return "含原始会话/JSON 残留（非可执行规则）";
  }
  // 测试残留/占位词：无语气词豁免；"写入后即删除" 收紧为 此条/该条/本条…写入后即删除，避免误伤「临时文件写入后即删除」类真实规则。
  if (/计数自愈|(?:此条|该条|本条)[^。\n]{0,8}写入后即删除|测试残留文本|仅用于测试|for testing only|test fixture|placeholder text/i.test(both)) {
    return "疑似测试残留/占位文本";
  }
  const directive = /(必须|禁止|不得|不要|总是|统一|默认|严禁|允许|确保|应当|需要|要求)/.test(both) ||
    /\b(?:must|should|never|always|required|shall|forbid|prohibit)\b/i.test(both);
  const compact = raw.replace(/\s+/g, "");
  if (!directive && /^[A-Z][A-Z0-9_]*(\d|_)[A-Z0-9_]*$/.test(compact)) {
    return "疑似测试代号/无规则语义";
  }
  if (/^(.)\1{5,}$/.test(compact)) return "重复字符占位，无实际语义";
  if (!directive && /^[\x20-\x7E]+$/.test(compact) && (compact.length < 4 || /^(?:test|tests|ok|okay|todo|tbd|foo|bar|baz|hello|hi|sample|example|placeholder|dummy|none|null)$/i.test(compact))) {
    return "内容过短/占位词，缺少可执行规则语义";
  }
  return "";
}

/** 1.5.13：人工标记与规则合并后的有效低价值判定（manual=true 优先，其次规则）。 */
export function lowValueOf(rec) {
  if (!rec || typeof rec !== "object") return { lowValue: false, lowValueReason: "" };
  if (rec.lowValueManual === true) return { lowValue: true, lowValueReason: "人工标记为低价值内容" };
  const reason = p0LowValueReason(rec.text, rec.title);
  return { lowValue: !!reason, lowValueReason: reason };
}
