// 1.5.9：JSONC 文本 patch。只改自己的 key/对象，不整文件重序列化，保留注释/键序。
import { readFileSync } from "node:fs";

export function stripComments(text) {
  const s = String(text == null ? "" : text);
  let out = "";
  let i = 0;
  let inStr = false;
  let quote = "";
  while (i < s.length) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (ch === "\\") {
        out += s[i + 1] || "";
        i += 2;
        continue;
      }
      if (ch === quote) inStr = false;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function parseJsonc(text) {
  return JSON.parse(stripComments(text));
}

function skipString(s, i) {
  const q = s[i];
  i++;
  while (i < s.length) {
    if (s[i] === "\\") {
      i += 2;
      continue;
    }
    if (s[i] === q) return i + 1;
    i++;
  }
  return i;
}

function skipWsComments(s, i) {
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (s[i] === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    return i;
  }
}

function findMatching(s, open) {
  const start = open;
  const openCh = s[open];
  const closeCh = openCh === "{" ? "}" : "]";
  let depth = 0;
  let i = open;
  while (i < s.length) {
    i = skipWsComments(s, i);
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      i = skipString(s, i);
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** 在 root 的顶层对象里找 key 的值区间（不递归）。 */
function findTopKey(s, objectStart, objectEnd, key) {
  let i = objectStart + 1;
  let depth = 0;
  while (i < objectEnd) {
    i = skipWsComments(s, i);
    if (i >= objectEnd) break;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const end = skipString(s, i);
      const raw = s.slice(i, end);
      const name = raw.slice(1, -1);
      const after = skipWsComments(s, end);
      if (s[after] === ":") {
        const vstart = skipWsComments(s, after + 1);
        let vend = vstart;
        if (s[vstart] === "{" || s[vstart] === "[") vend = findMatching(s, vstart) + 1;
        else if (s[vstart] === '"' || s[vstart] === "'") vend = skipString(s, vstart);
        else {
          while (vend < objectEnd && !/[,}\]]/.test(s[vend])) vend++;
        }
        if (name === key) return { start: i, end, vstart, vend, value: s.slice(vstart, vend) };
        i = vend;
        continue;
      }
      i = end;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth--;
      i++;
      continue;
    }
    i++;
  }
  return null;
}

export function getJsonProperty(text, objectKey, propKey) {
  const s = String(text == null ? "" : text);
  const rootStart = skipWsComments(s, 0);
  if (s[rootStart] !== "{") return null;
  const rootEnd = findMatching(s, rootStart);
  if (rootEnd < 0) return null;
  const obj = findTopKey(s, rootStart, rootEnd, objectKey);
  if (!obj || s[obj.vstart] !== "{") return null;
  const objEnd = findMatching(s, obj.vstart);
  if (objEnd < 0) return null;
  const prop = findTopKey(s, obj.vstart, objEnd, propKey);
  if (!prop) return null;
  try {
    return JSON.parse(stripComments(prop.value));
  } catch {
    return null;
  }
}

function indentBlock(value, spaces) {
  return JSON.stringify(value, null, 2).replace(/\n/g, "\n" + " ".repeat(spaces));
}

/**
 * 在 objectKey 对象内 upsert propKey。
 * 返回新文本；objectKey 不存在时在根对象末尾创建。
 */
export function upsertJsonProperty(text, objectKey, propKey, value) {
  const s = String(text == null ? "" : text);
  const rootStart = skipWsComments(s, 0);
  if (rootStart >= s.length) {
    return JSON.stringify({ [objectKey]: { [propKey]: value } }, null, 2) + "\n";
  }
  if (s[rootStart] !== "{") throw new Error("JSONC 根不是对象");
  const rootEnd = findMatching(s, rootStart);
  if (rootEnd < 0) throw new Error("JSONC 根对象未闭合");
  let obj = findTopKey(s, rootStart, rootEnd, objectKey);
  if (!obj || s[obj.vstart] !== "{") {
    const body = "{" + JSON.stringify(propKey) + ": " + indentBlock(value, 6) + "}";
    const insertion = "  " + JSON.stringify(objectKey) + ": " + body;
    const inner = s.slice(rootStart + 1, rootEnd);
    const sep = inner.trim() ? ",\n" : "\n";
    return s.slice(0, rootEnd) + sep + insertion + "\n" + s.slice(rootEnd);
  }
  const objEnd = findMatching(s, obj.vstart);
  if (objEnd < 0) throw new Error("JSONC " + objectKey + " 对象未闭合");
  const prop = findTopKey(s, obj.vstart, objEnd, propKey);
  if (prop) {
    const valueText = indentBlock(value, 4);
    return s.slice(0, prop.vstart) + valueText + s.slice(prop.vend);
  }
  const inner = s.slice(obj.vstart + 1, objEnd);
  const sep = inner.trim() ? ",\n" : "\n";
  const insertion = sep + "    " + JSON.stringify(propKey) + ": " + indentBlock(value, 4) + "\n  ";
  return s.slice(0, objEnd) + insertion + s.slice(objEnd);
}

/** 从 objectKey 对象里删除 propKey；保留其余内容/注释。 */
export function removeJsonProperty(text, objectKey, propKey) {
  const s = String(text == null ? "" : text);
  const rootStart = skipWsComments(s, 0);
  if (s[rootStart] !== "{") return s;
  const rootEnd = findMatching(s, rootStart);
  if (rootEnd < 0) return s;
  const obj = findTopKey(s, rootStart, rootEnd, objectKey);
  if (!obj || s[obj.vstart] !== "{") return s;
  const objEnd = findMatching(s, obj.vstart);
  if (objEnd < 0) return s;
  const prop = findTopKey(s, obj.vstart, objEnd, propKey);
  if (!prop) return s;
  // 删除属性及其后逗号；若是最后一个属性，删除前面的逗号。
  let start = prop.start;
  let end = prop.vend;
  let j = end;
  while (j < objEnd && /\s/.test(s[j])) j++;
  if (s[j] === ",") {
    end = j + 1;
    while (end < objEnd && /\s/.test(s[end])) end++;
  } else {
    let k = start - 1;
    while (k > obj.vstart && /\s/.test(s[k])) k--;
    if (s[k] === ",") start = k;
  }
  return s.slice(0, start) + s.slice(end);
}

export function readJsoncFile(file) {
  return readFileSync(file, "utf8");
}
