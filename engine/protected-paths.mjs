// 1.5.11：统一受保护资产清单（sweep / log-governance / post-pack-clean / wal-governance 共用）。
const RULES = [
  { id: "audit", re: /(^|\/)audit\.log(\.\d+)?$/i },
  { id: "cleanup", re: /(^|\/)cleanup\.(jsonl|log)(\.\d+)?$/i },
  { id: "wal-before", re: /(^|\/)wal-before[-_.]/i },
  { id: "wal-archive", re: /(^|\/)wal-archive[-_.]/i },
  { id: "output", re: /(^|\/)output(\/|$)/i },
  { id: "history", re: /(^|\/)history(\/|$)/i },
  { id: "docs", re: /(^|\/)docs(\/|$)/i },
  { id: "evidence", re: /(^|\/)(FINAL-VERIFY|REVIEW-\d|DELIVERY|evidence)([-_.]|$)/i },
];

export const PROTECTED_PATTERNS = RULES.map((r) => ({ id: r.id, source: String(r.re) }));

function normalize(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

/** path 可以是绝对路径或相对 root 的路径；root 用于剥离项目前缀。 */
export function isProtected(path, root = "") {
  let rel = normalize(path);
  const r = normalize(root).replace(/\/$/, "");
  if (r && rel.toLowerCase().startsWith(r.toLowerCase() + "/")) rel = rel.slice(r.length + 1);
  return RULES.some((rule) => rule.re.test(rel));
}

export function protectedRule(path, root = "") {
  let rel = normalize(path);
  const r = normalize(root).replace(/\/$/, "");
  if (r && rel.toLowerCase().startsWith(r.toLowerCase() + "/")) rel = rel.slice(r.length + 1);
  const hit = RULES.find((rule) => rule.re.test(rel));
  return hit ? hit.id : "";
}
