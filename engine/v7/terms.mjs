// Author: Ansel · Chen
// v7 统一记忆分层术语与查询条件（CLI / GUI / memory-engine / query 函数唯一口径）。
// 官方分类：R0 全局铁律、R1 项目铁律、M 项目记忆、T 场景策略、H 用户画像、G 治理与蒸馏、A 原始归档。
// 旧 P0–P6 只作为兼容别名解析，不再作为官方展示与查询分类。
export const LAYER_ORDER = ["R0", "R1", "M", "T", "H", "G", "A"];
export const LAYERS = {
  R0: { id: "R0", name: "全局铁律", label: "R0 全局铁律", desc: "全局无条件注入的最高铁律；预装/人工/治理候选人工验收" },
  R1: { id: "R1", name: "项目铁律", label: "R1 项目铁律", desc: "项目铁律（旧 P1 已确认项目铁律归此层；分类口径，不改变注入行为；不得越过 R0）" },
  M: { id: "M", name: "项目记忆", label: "M 项目记忆", desc: "项目约定/事实/决策/口径；默认加载、长期保留（无 30 天 TTL）" },
  T: { id: "T", name: "场景策略", label: "T 场景策略", desc: "绑定项目或环境条件的场景触发策略（发布前检查/项目口径等）" },
  H: { id: "H", name: "用户画像", label: "H 用户画像", desc: "跨项目用户偏好与习惯；命中场景时调用对应 Skill" },
  G: { id: "G", name: "治理与蒸馏", label: "G 治理与蒸馏", desc: "蒸馏产物、候选队列、巡检纠错、冲突裁决与审计" },
  A: { id: "A", name: "原始归档", label: "A 原始归档", desc: "原始事件归档、摘要证据与索引（原始归档按 30 天整天清理，不影响 M）" },
};
export const LAYER_ALIASES = {
  R0: ["r0", "r0 全局铁律", "全局铁律", "全局铁律r0", "全局p0"],
  R1: ["r1", "r1 项目铁律", "项目铁律", "项目p0"],
  M: ["m", "m 项目记忆", "项目记忆", "项目记忆m", "p4", "p4明细", "明细", "明细p4"],
  T: ["t", "t 场景策略", "场景策略", "场景策略t", "策略"],
  H: ["h", "h 用户画像", "用户画像", "用户画像h", "画像", "偏好", "习惯"],
  G: ["g", "g 治理与蒸馏", "治理与蒸馏", "治理", "蒸馏", "p1", "p2", "p3", "p1–p3", "p1-p3", "蒸馏层"],
  A: ["a", "a 原始归档", "原始归档", "归档", "摘要", "索引", "p5", "p6", "p5摘要", "p6归档", "索引归档"],
};
// 旧 P0–P6 兼容映射（查询/迁移用）；P0 依 scope 映射 R0/R1。
export const LEGACY_PRIORITY_TO_LAYERS = { 0: ["R0", "R1"], 1: ["R1", "G"], 2: ["G"], 3: ["G"], 4: ["M"], 5: ["A"], 6: ["A"] };
const TOKEN_TO_LAYERS = (() => {
  const map = new Map();
  const put = (k, arr) => { if (!map.has(k)) map.set(k, arr); };
  for (const id of LAYER_ORDER) {
    put(id.toLowerCase(), [id]);
    for (const a of LAYER_ALIASES[id] || []) put(String(a).toLowerCase(), [id]);
  }
  put("p0", ["R0", "R1"]);
  put("p0铁律", ["R0", "R1"]);
  put("铁律p0", ["R0", "R1"]);
  put("铁律", ["R0", "R1"]);
  // 旧 P1 兼容：已确认项目铁律 → R1；未确认候选 → G（查询别名同时覆盖两层）
  map.set("p1", ["R1", "G"]);
  map.set("p1规律", ["R1", "G"]);
  return map;
})();

export function isLayerId(v) { return typeof v === "string" && Object.prototype.hasOwnProperty.call(LAYERS, v.toUpperCase()); }
export function layerMeta(v) { const id = String(v || "").trim().toUpperCase(); return LAYERS[id] || null; }
export function layerLabel(v) { const m = layerMeta(v); return m ? m.label : String(v || ""); }
export function layerName(v) { const m = layerMeta(v); return m ? m.name : String(v || ""); }
export function scopeOfRecord(r) {
  const s = r && r.scope;
  if (s === "global" || s === "project" || s === "session") return s;
  return r && r.projectID && r.projectID !== "unknown" ? "project" : "global";
}
export function layerOfRecord(rec) {
  if (!rec || typeof rec !== "object") return "M";
  const explicit = String(rec.layer || "").trim().toUpperCase();
  if (isLayerId(explicit)) return explicit;
  const rawP = rec.priority;
  const p = rawP === undefined || rawP === null || !Number.isFinite(Number(rawP)) ? 4 : Number(rawP);
  if (p <= 0) return scopeOfRecord(rec) === "global" ? "R0" : "R1";
  if (p === 1) {
    const st = String(rec.status || "").toLowerCase();
    const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
    if (rec.candidate === true || st === "candidate" || st === "pending" || tags.includes("candidate") || tags.includes("pending")) return "G";
    // 1.6.0（GLM 增量复核 P2）：R0 只给真正每轮注入的铁律（priority 0）；全局域 priority 1 不注入，归 G；仅项目域已确认 P1 归 R1。
    return scopeOfRecord(rec) === "project" ? "R1" : "G";
  }
  if (p <= 3) return "G";
  if (p === 4) return "M";
  return "A";
}
export function layerOfRecordLabel(rec) { return layerLabel(layerOfRecord(rec)); }
export function tokenToLayers(token) {
  const t = String(token == null ? "" : token).trim().toLowerCase();
  if (!t) return null;
  return TOKEN_TO_LAYERS.get(t) || null;
}
export function parseLayerFilter(input) {
  if (input === undefined || input === null || String(input).trim() === "") return { ok: true, layers: null, normalized: "" };
  const tokens = Array.isArray(input) ? input.map(String) : String(input).split(/[,，|/+\s]+/).map((s) => s.trim()).filter(Boolean);
  const out = new Set();
  for (const tk of tokens) {
    if (/^all$/i.test(tk) || tk === "全部") continue;
    const ls = tokenToLayers(tk);
    if (!ls) return { ok: false, error: "invalid-layer", invalid: String(tk), layers: [] };
    for (const l of ls) out.add(l);
  }
  const layers = out.size ? LAYER_ORDER.filter((l) => out.has(l)) : null;
  return { ok: true, layers, normalized: layers ? layers.join(",") : "" };
}
export function expandLayerFilter(input) { const r = parseLayerFilter(input); return r.ok ? r.layers : null; }
export function matchesLayer(rec, layerInput) { const r = parseLayerFilter(layerInput); if (!r.ok) return false; if (!r.layers) return true; return r.layers.includes(layerOfRecord(rec)); }
export const CONDITION_KEYS = ["layer", "layers", "scope", "condScope", "kind", "tag", "tags", "status", "title", "disabled"];
const ALLOWED_COND_KEYS = new Set(CONDITION_KEYS);
const ALLOWED_SCOPES = new Set(["all", "global", "project", "session"]);
const ALLOWED_STATUS = new Set(["active", "disabled", "all"]);
function splitList(v) { if (v === undefined || v === null || v === "") return null; const arr = Array.isArray(v) ? v : String(v).split(/[+|]/); const out = arr.map((x) => String(x).trim()).filter(Boolean); return out.length ? out : null; }
export function parseConditionStringChecked(s) {
  const cond = {};
  if (!s) return { ok: true, cond };
  for (const rawPart of String(s).split(/[,，;；]/)) {
    const part = rawPart.trim();
    if (!part) continue;
    const i = part.indexOf("=");
    if (i <= 0) return { ok: false, error: "invalid-condition-syntax", invalid: part };
    const k = part.slice(0, i).trim().toLowerCase();
    const v = part.slice(i + 1).trim();
    if (!k || !v) return { ok: false, error: "invalid-condition-syntax", invalid: part };
    if (!ALLOWED_COND_KEYS.has(k)) return { ok: false, error: "invalid-condition-key", invalid: k };
    if (cond[k] !== undefined) return { ok: false, error: "duplicate-condition-key", invalid: k };
    cond[k] = v;
  }
  return { ok: true, cond };
}
export function parseConditionString(s) { const r = parseConditionStringChecked(s); return r.ok ? r.cond : {}; }
export function composeRecordFilter(cond = {}) {
  if (!cond || typeof cond !== "object" || Array.isArray(cond)) return { ok: false, error: "invalid-condition" };
  for (const k of Object.keys(cond)) {
    if (!ALLOWED_COND_KEYS.has(k)) return { ok: false, error: "invalid-condition-key", invalid: k };
  }
  const layerFilter = parseLayerFilter(cond.layer !== undefined ? cond.layer : cond.layers);
  if (!layerFilter.ok) return { ok: false, error: "invalid-layer", invalid: layerFilter.invalid };
  const rawScope = cond.condScope !== undefined ? cond.condScope : cond.scope;
  const scopeStr = rawScope === undefined || rawScope === null ? "" : String(rawScope).toLowerCase();
  if (scopeStr && !ALLOWED_SCOPES.has(scopeStr)) return { ok: false, error: "invalid-condition-value", invalid: "scope=" + rawScope };
  const scope = scopeStr && scopeStr !== "all" ? scopeStr : null;
  const rawStatus = cond.status !== undefined ? String(cond.status).toLowerCase() : cond.disabled === true ? "disabled" : cond.disabled === false ? "active" : "";
  if (rawStatus && !ALLOWED_STATUS.has(rawStatus)) return { ok: false, error: "invalid-condition-value", invalid: "status=" + cond.status };
  if (cond.disabled !== undefined && cond.disabled !== true && cond.disabled !== false) return { ok: false, error: "invalid-condition-value", invalid: "disabled=" + cond.disabled };
  const status = rawStatus && rawStatus !== "all" ? rawStatus : null;
  const kinds = splitList(cond.kind);
  const tags = splitList(cond.tag !== undefined ? cond.tag : cond.tags);
  const titleQ = cond.title ? String(cond.title).toLowerCase() : "";
  return {
    ok: true,
    layers: layerFilter.layers,
    match(rec) {
      if (!rec || typeof rec !== "object") return false;
      if (layerFilter.layers && !layerFilter.layers.includes(layerOfRecord(rec))) return false;
      if (kinds && !kinds.includes(String(rec.kind || "note"))) return false;
      if (tags && !tags.every((t) => Array.isArray(rec.tags) && rec.tags.includes(t))) return false;
      if (scope && scopeOfRecord(rec) !== scope) return false;
      if (status === "disabled" && rec.disabled !== true) return false;
      if (status === "active" && rec.disabled === true) return false;
      if (titleQ && !String(rec.title || "").toLowerCase().includes(titleQ)) return false;
      return true;
    },
  };
}
export function layerCounts(records = []) {
  const counts = Object.fromEntries(LAYER_ORDER.map((l) => [l, 0]));
  for (const r of records || []) { const l = layerOfRecord(r); counts[l] = (counts[l] || 0) + 1; }
  return counts;
}
export function layerLegend() { return LAYER_ORDER.map((id) => LAYERS[id].label).join(" / "); }
