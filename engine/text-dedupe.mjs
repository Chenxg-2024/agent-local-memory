// 1.5.9：蒸馏/合并正文的语义去重（用户口径：同一句两遍才合并）。
// 1.5.8 评审 P1：bigram/LCS 会把“每周 vs 每月”“5 vs 8”误判重复并删掉事实；
// 1.5.9 改为保序 contentSignature：只差标点/停用词才合并，差实词/数字/日期/否定词一律保留。
// 纯函数，不依赖存储。
import { p0LowValueReason } from "./priority-policy.mjs";

/** 归一化：只保留中日韩文字、字母、数字，忽略空白/标点/大小写。 */
export function normalizeText(text) {
  let out = "";
  for (const ch of String(text == null ? "" : text)) {
    const c = ch.codePointAt(0);
    if (c >= 0x4e00 && c <= 0x9fff) out += ch;
    else if (c >= 0x3040 && c <= 0x30ff) out += ch;
    else if (c >= 0x30 && c <= 0x39) out += ch;
    else if (c >= 0x41 && c <= 0x5a) out += ch.toLowerCase();
    else if (c >= 0x61 && c <= 0x7a) out += ch;
  }
  return out;
}

// 停用词表（版本化）：只去虚词/连接词；否定词与实词保留。
export const STOPWORDS_VERSION = "zh-stop-1.5.9";
const STOPWORDS = new Set([
  "的", "了", "和", "与", "及", "或", "是", "在", "有", "为", "并", "且", "也", "都", "而",
  "之", "其", "等", "就", "把", "被", "让", "给", "对", "从", "于", "由", "以", "所", "地", "得",
]);

/**
 * 保序 contentSignature：
 * - 汉字单字、连续数字（含小数/日期段）、连续拉丁词/版本片段各成 token；
 * - 去停用词；否定词保留；
 * - 顺序不同 → 签名不同（防主宾/方向互换）。
 */
export function contentSignature(text) {
  const s = String(text == null ? "" : text).normalize("NFKC");
  const tokens = [];
  let i = 0;
  const isDigit = (c) => c >= "0" && c <= "9";
  const isLatin = (c) => /[A-Za-z]/.test(c);
  const isCjk = (c) => /[\u4e00-\u9fff\u3040-\u30ff]/.test(c);
  while (i < s.length) {
    const ch = s[i];
    const cp = s.codePointAt(i);
    if (cp >= 0x1f000 && cp <= 0x1faff) {
      tokens.push("e:" + cp.toString(16));
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
    if (cp >= 0x2600 && cp <= 0x27bf) {
      tokens.push("e:" + cp.toString(16));
      i += 1;
      continue;
    }
    if (isDigit(ch)) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j++;
      tokens.push("n:" + s.slice(i, j).replace(/\.+$/, ""));
      i = j;
      continue;
    }
    if (isLatin(ch)) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9._-]/.test(s[j])) j++;
      tokens.push("w:" + s.slice(i, j).toLowerCase().replace(/[._-]+$/, ""));
      i = j;
      continue;
    }
    if (isCjk(ch)) {
      if (!STOPWORDS.has(ch)) tokens.push("c:" + ch);
      i++;
      continue;
    }
    i++;
  }
  return tokens.join("|");
}

/** 字符集合相似度（仅审计/展示，不再用于删除决策）。 */
function charSet(text) {
  return new Set(normalizeText(text));
}

export function similarity(a, b) {
  const A = charSet(a);
  const B = charSet(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** LCS 占较短串比例（仅审计/展示）。 */
export function containmentRatio(a, b) {
  const A = normalizeText(a);
  const B = normalizeText(b);
  if (!A.length || !B.length) return 0;
  const short = A.length <= B.length ? A : B;
  const long = A.length <= B.length ? B : A;
  if (long.includes(short)) return 1;
  let prev = new Array(long.length + 1).fill(0);
  let cur = new Array(long.length + 1).fill(0);
  for (let i = 1; i <= short.length; i++) {
    for (let j = 1; j <= long.length; j++) {
      cur[j] = short[i - 1] === long[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
    cur.fill(0);
  }
  return prev[long.length] / short.length;
}

/**
 * 判重：归一化完全一致，或 contentSignature 完全一致（只差标点/停用词/空白）。
 * 其他情况一律不判重。主宾互换/语序调换/数字日期差异均保留。
 */
export function isDuplicateSentence(candidate, accepted) {
  const raw = String(candidate == null ? "" : candidate).trim();
  if (!raw) return true;
  const sig = contentSignature(raw);
  if (!sig) {
    // 纯标点/空白：只做原始精确去重，避免把 emoji/符号行误判为空
    return (accepted || []).some((p) => String(typeof p === "string" ? p : (p && (p.raw || p.text)) || "").trim() === raw);
  }
  for (const prev of accepted) {
    const praw = typeof prev === "string" ? prev.trim() : String((prev && (prev.raw || prev.text)) || "").trim();
    if (!praw) continue;
    if (praw === raw) return true;
    if (contentSignature(praw) === sig) return true;
  }
  return false;
}

/** 折叠同一行内重复分句：只折叠签名相同的分句（标点/停用词差异）。 */
export function collapseRepeatedSentences(text) {
  const s = String(text == null ? "" : text);
  if (!s) return "";
  const parts = s.split(/(?<=[。；;！!？?])/);
  const kept = [];
  const seen = [];
  for (const part of parts) {
    const t = part.trim();
    if (!t) continue;
    if (isDuplicateSentence(t, seen)) continue;
    seen.push(t);
    kept.push(part);
  }
  return kept.join("").trim();
}

/**
 * 提取去重后的要点行。
 * - 跳过下级蒸馏标题；
 * - 超限：追加“还有 N 条要点未展示”；
 * - 签名合并：追加“另有 N 条近似句已合并”；
 * - 超长截断显式标记。
 */
export function uniqueBullets(items, options = {}) {
  const limit = Math.max(1, Number(options.limit) || 5);
  const maxLen = Math.max(20, Number(options.maxLen) || 160);
  const out = [];
  const accepted = [];
  let omitted = 0;
  let merged = 0;
  const list = Array.isArray(items) ? items : [];
  for (const item of list) {
    const text = typeof item === "string" ? item : String((item && (item.text || item.title)) || "");
    let skipUntil = "";
    for (const rawLine of text.split(/\n+/)) {
      let line = rawLine.trim();
      if (!line) continue;
      // 1.5.13 质量修复（联合终稿 v3）：原始会话 JSON / 系统提示残片按块跳过（未闭合块丢弃到该条末尾）
      if (skipUntil) {
        if (line.includes(skipUntil)) skipUntil = "";
        continue;
      }
      if (/RAW_JSON_START/i.test(line) && !/RAW_JSON_END/i.test(line)) { skipUntil = "RAW_JSON_END"; continue; }
      if (/^<!--\s*RAW_JSON/i.test(line) && !/-->/.test(line)) { skipUntil = "-->"; continue; }
      const openTag = line.match(/<(conversation-checkpoint|system-reminder|available_skills)>/i);
      if (openTag && !new RegExp("</" + openTag[1] + ">", "i").test(line)) { skipUntil = "</" + openTag[1] + ">"; continue; }
      if (/RAW_JSON_START|RAW_JSON_END|"memoryBlock"\s*:|<\/?(?:conversation-checkpoint|system-reminder|available_skills)>|^<!--\s*RAW_JSON/i.test(line)) continue;
      if (p0LowValueReason(line, "")) continue;
      if (/^【[^】]*】(?:要点|专题整合|规律)/.test(line)) continue;
      line = line.replace(/^[-*•\d.、)\s]+/, "").trim();
      if (!line) continue;
      line = collapseRepeatedSentences(line);
      if (!line) continue;
      if (isDuplicateSentence(line, accepted)) {
        merged++;
        continue;
      }
      accepted.push(line);
      if (out.length >= limit) {
        omitted++;
        continue;
      }
      const clipped = line.length > maxLen ? line.slice(0, maxLen) + "…（截断）" : line;
      out.push("- " + clipped);
    }
  }
  if (omitted > 0) out.push("- （还有 " + omitted + " 条要点未展示）");
  if (merged > 0) out.push("- （另有 " + merged + " 条近似句已合并）");
  return out;
}

/** 合并正文去重（带留痕）：返回 { text, dropped }。 */
export function dedupeTextLinesDetailed(text) {
  const kept = [];
  const dropped = [];
  const accepted = [];
  for (const rawLine of String(text == null ? "" : text).split(/\n+/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = collapseRepeatedSentences(line);
    if (!line) continue;
    if (isDuplicateSentence(line, accepted)) {
      dropped.push(line);
      continue;
    }
    accepted.push(line);
    kept.push(line);
  }
  return { text: kept.join("\n"), dropped };
}

export function dedupeTextLines(text) {
  return dedupeTextLinesDetailed(text).text;
}
