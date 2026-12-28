// Author: Ansel · Chen
// 1.6.0-fixed-r2 M3 T305：偏好/禁忌/习惯/踩坑/项目规律 → 现有 H/M 层长期信息；
// 合并字段 occurrences / userQuotes / superseded（纯函数，无 IO；脱敏由引擎调用方完成）。
import { createHash } from "node:crypto";
import { contentSignature, normalizeText } from "./text-dedupe.mjs";

// T306：新增 correction（用户纠正）类别，与 taboo/preference 同为防复犯 H 层来源。
export const LONGTERM_CATEGORIES = ["preference", "taboo", "habit", "pitfall", "projectRule", "correction"];
export const LONGTERM_CATEGORY_LABELS = {
  preference: "偏好",
  taboo: "禁忌",
  habit: "习惯",
  pitfall: "踩坑",
  projectRule: "项目规律",
  correction: "纠正",
};
// 偏好/禁忌/习惯/踩坑/纠正 → H 用户画像；项目规律 → M 项目记忆。
export const LONGTERM_LAYER = { preference: "H", taboo: "H", habit: "H", pitfall: "H", projectRule: "M", correction: "H" };
// H 层为长期画像要点（priority 3），M 层为项目记忆（priority 4）；不写 P0/R0/R1。
export const LONGTERM_PRIORITY = { preference: 3, taboo: 3, habit: 3, pitfall: 3, projectRule: 4, correction: 3 };
export const LONGTERM_TAG = "longterm";
export const LONGTERM_MAX_OCCURRENCES = 9999;
export const LONGTERM_MAX_QUOTES = 20;
export const LONGTERM_MAX_QUOTE_CHARS = 500;
export const LONGTERM_MAX_SUPERSEDED = 20;

const DETECT_RULES = [
  // T307：纠正优先于 taboo（如“不对，不要这样做”“你错了，不要…”归 correction，自动归类顺序变化见 T305/T307 报告）；
  // 否定保护：“不准(?!确)”“不得(?!不|而知)”避免命中“不准确/不得不/不得而知”；补充明确纠正/不满与“严禁/千万别”禁忌措辞。
  ["correction", /你错了|搞错了|不对|不是这样|纠正|应该是|其实不是|说的是.*不是|谁让你|谁允许|我不是让你|不是让你|没让你|老子没让你|你干啥呢|你他妈|他妈的(?!妈)|听不懂人话|不合格|验收不合格|还是不够|(?:设计|方案|这样|这套).{0,6}就不行|根本没有达成|没有达成|并没有做到|没有做到(?:要求|啊|[，,。；;！!]|$)|我问你的是|我问的是|不满意|错误[，,：:]/i],
  ["taboo", /不要|禁止|不能|不许|严禁|不准(?!确)|不得(?!不|而知)|忌|讨厌|禁用|别用|别在|千万别|never|do not|don't/i],
  ["pitfall", /踩坑|踩过坑|坑点|坑了我|教训|根因|避免再|避免踩|吃亏|曾经.*导致|曾经.*问题/i],
  ["preference", /喜欢|偏好|倾向|更愿意|爱吃|习惯用|prefer|以后先|以后都|优先(用|选)|尽量(用|先)/i],
  ["habit", /每次|总是|通常|习惯|固定先|每天都|一律先/i],
  ["projectRule", /本项目|项目规范|项目约定|口径|规律|约定|规范|必须统一|项目规则/i],
];

export function isLongTermCategory(v) {
  return LONGTERM_CATEGORIES.includes(String(v == null ? "" : v).trim());
}

export function detectLongTermCategory(text = "") {
  const s = String(text == null ? "" : text);
  for (const [cat, re] of DETECT_RULES) if (re.test(s)) return cat;
  return "";
}

/** 五类长期信息分类：显式 category 优先；否则关键词启发式；无法识别返回 ok=false（不猜）。 */
export function classifyLongTerm({ category, text = "", title = "" } = {}) {
  const explicit = String(category == null ? "" : category).trim();
  const cat = isLongTermCategory(explicit) ? explicit : detectLongTermCategory(String(text || "") + "\n" + String(title || ""));
  if (!cat) return { ok: false, category: "", layer: "", priority: 0, tags: [], error: "longterm-category-unknown" };
  const layer = LONGTERM_LAYER[cat];
  return { ok: true, category: cat, layer, priority: LONGTERM_PRIORITY[cat], tags: [LONGTERM_TAG, cat, layer === "H" ? "h-profile" : "m-project"] };
}

/** 同类别同内容签名（保序 contentSignature：仅标点/停用词差异合并；否定词/数字差异不合并）。 */
export function longTermSignature(category, text = "") {
  return String(category || "") + "|" + contentSignature(text);
}

export function longTermTextSha256(text = "") {
  return createHash("sha256").update(String(text == null ? "" : text), "utf8").digest("hex");
}

/** 归一化 occurrences / userQuotes / superseded / supersedes（容错、去重、上限；quotes 文本需调用方先脱敏）。 */
export function normalizeLongTermFields(input = {}) {
  const out = {};
  if (input.occurrences !== undefined && input.occurrences !== null && input.occurrences !== "") {
    const n = Math.round(Number(input.occurrences));
    if (Number.isFinite(n)) out.occurrences = Math.max(1, Math.min(LONGTERM_MAX_OCCURRENCES, n));
  }
  const rawQuotes = (Array.isArray(input.userQuotes) ? input.userQuotes : []).concat(input.userQuote ? [input.userQuote] : []);
  if (rawQuotes.length) {
    const seen = new Set();
    const quotes = [];
    for (const q of rawQuotes) {
      const obj = typeof q === "string" ? { text: q } : q && typeof q === "object" ? q : null;
      if (!obj) continue;
      const text = String(obj.text == null ? "" : obj.text).trim().slice(0, LONGTERM_MAX_QUOTE_CHARS);
      if (!text) continue;
      const key = normalizeText(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const ts = Number(obj.ts);
      const item = { text, ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now() };
      if (typeof obj.source === "string" && obj.source.trim()) item.source = obj.source.trim().slice(0, 32);
      quotes.push(item);
    }
    if (quotes.length) out.userQuotes = quotes.slice(-LONGTERM_MAX_QUOTES);
  }
  const rawSup = Array.isArray(input.superseded) ? input.superseded : [];
  if (rawSup.length) {
    const seen = new Set();
    const list = [];
    for (const s of rawSup) {
      const obj = typeof s === "string" ? { id: s } : s && typeof s === "object" ? s : null;
      if (!obj) continue;
      const id = String(obj.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const item = { id };
      if (typeof obj.textSha256 === "string" && /^[0-9a-f]{64}$/.test(obj.textSha256)) item.textSha256 = obj.textSha256;
      if (typeof obj.title === "string" && obj.title.trim()) item.title = obj.title.trim().slice(0, 120);
      const ts = Number(obj.ts);
      if (Number.isFinite(ts) && ts > 0) item.ts = ts;
      const ra = Number(obj.replacedAt);
      if (Number.isFinite(ra) && ra > 0) item.replacedAt = ra;
      list.push(item);
    }
    if (list.length) out.superseded = list.slice(-LONGTERM_MAX_SUPERSEDED);
  }
  const rawSupersedes = Array.isArray(input.supersedes) ? input.supersedes : input.supersedes ? [input.supersedes] : [];
  const supIds = [...new Set(rawSupersedes.map((x) => String(x || "").trim()).filter((x) => x.startsWith("mem:")))].slice(-LONGTERM_MAX_SUPERSEDED);
  if (supIds.length) out.supersedes = supIds;
  return out;
}

/**
 * 合并多个长期字段来源 + 可选新入参（用于合并到既有记录 / mergeRecords）。
 * occurrences 累加（每条记录至少 1；incoming 仅在明确带 occurrences/userQuotes/userQuote/superseded/supersedes 时计入）；userQuotes/superseded 去重上限。
 */
export function mergeLongTermFields(records = [], incoming = {}) {
  let occurrences = 0;
  const quotes = [];
  const superseded = [];
  const supersedes = [];
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== "object") continue;
    occurrences += Math.max(1, Math.min(LONGTERM_MAX_OCCURRENCES, Math.round(Number(r.occurrences) || 1)));
    if (Array.isArray(r.userQuotes)) quotes.push(...r.userQuotes);
    if (Array.isArray(r.superseded)) superseded.push(...r.superseded);
    if (Array.isArray(r.supersedes)) supersedes.push(...r.supersedes);
  }
  const incIn = incoming && typeof incoming === "object" ? incoming : {};
  const hasIncoming = incIn.occurrences !== undefined || incIn.userQuotes !== undefined || incIn.userQuote !== undefined || incIn.superseded !== undefined || incIn.supersedes !== undefined;
  if (hasIncoming) {
    occurrences += Math.max(1, Math.min(LONGTERM_MAX_OCCURRENCES, Math.round(Number(incIn.occurrences) || 1)));
    const inc = normalizeLongTermFields(incIn);
    if (inc.userQuotes) quotes.push(...inc.userQuotes);
    if (inc.superseded) superseded.push(...inc.superseded);
    if (inc.supersedes) supersedes.push(...inc.supersedes);
  }
  return normalizeLongTermFields({ occurrences: Math.max(1, Math.min(LONGTERM_MAX_OCCURRENCES, occurrences || 1)), userQuotes: quotes, superseded, supersedes });
}

/** 被替代/合并来源摘要（写入 superseded，不存全文快照）。 */
export function longTermSummaryOf(rec, now = Date.now()) {
  if (!rec || typeof rec !== "object") return null;
  const text = String(rec.text || "");
  return { id: String(rec.id || ""), textSha256: longTermTextSha256(text), title: String(rec.title || "").slice(0, 120), ts: Number(rec.ts) || 0, replacedAt: Number(now) || Date.now() };
}
