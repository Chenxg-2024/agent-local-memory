// 1.5.3：用户说“记住”时先问全局/项目，再建候选；确认后才写 P0/P1。
import { createHash } from "node:crypto";

const KEY = "meta:remember:candidates";
const MAX = 100;

function idOf(text, scope, now) {
  return "rc-" + createHash("sha256").update(scope + "|" + text + "|" + now).digest("hex").slice(0, 12);
}

export function suggestScope(text) {
  const t = String(text || "");
  const globalRe = /(所有项目|跨项目|全局|任何项目|一律|统一|语言|安全|决策|任务完整性|输出格式)/;
  const projectRe = /(本项目|这个项目|仓库|目录|端口|命令|流程|技术栈|部署|测试|脚本)/;
  if (globalRe.test(t) && !projectRe.test(t)) return { scope: "global", priority: 0, reason: "跨项目通用规则，建议全局 P0" };
  if (projectRe.test(t)) return { scope: "project", priority: 1, reason: "项目约定，建议项目 P1" };
  return { scope: "project", priority: 1, reason: "未识别跨项目特征，默认建议项目 P1" };
}

export async function listRememberCandidates(mem) {
  const rows = (await mem.store.get(KEY)) || [];
  return { ok: true, count: Array.isArray(rows) ? rows.length : 0, candidates: Array.isArray(rows) ? rows : [] };
}

export async function createRememberCandidate(mem, { text, scope, reason } = {}) {
  const body = String(text || "").trim();
  if (!body) return { ok: false, error: "缺少记忆正文" };
  const sug = suggestScope(body);
  const chosen = scope === "global" || scope === "project" ? scope : sug.scope;
  const priority = chosen === "global" ? 0 : 1;
  const now = Date.now();
  const row = {
    id: idOf(body, chosen, now),
    text: body,
    scope: chosen,
    priority,
    suggestion: sug,
    reason: String(reason || ""),
    status: "pending",
    createdAt: now,
  };
  const prev = (await mem.store.get(KEY)) || [];
  const list = Array.isArray(prev) ? prev.filter((x) => x && x.id !== row.id) : [];
  list.push(row);
  await mem.store.transaction((tx) => tx.set(KEY, list.slice(-MAX)));
  return { ok: true, candidate: row };
}

export async function confirmRememberCandidate(mem, id) {
  const key = String(id || "").trim();
  const prev = (await mem.store.get(KEY)) || [];
  const row = (Array.isArray(prev) ? prev : []).find((x) => x && x.id === key);
  if (!row) return { ok: false, error: "找不到候选：" + key };
  const r = await mem.add({
    text: row.text,
    kind: "fact",
    scope: row.scope === "global" ? "global" : "project",
    priority: row.scope === "global" ? 0 : 1,
    tags: ["user-confirmed", row.scope === "global" ? "p0" : "p1"],
    source: "user-confirmed",
  });
  if (!r || r.skipped) return { ok: false, error: "写入失败或重复" };
  const next = (Array.isArray(prev) ? prev : []).map((x) => (x.id === key ? { ...x, status: "confirmed", confirmedAt: Date.now(), recordId: r.id } : x));
  await mem.store.transaction((tx) => tx.set(KEY, next));
  return { ok: true, id: r.id, scope: row.scope, priority: row.priority };
}

export async function rejectRememberCandidate(mem, id) {
  const key = String(id || "").trim();
  const prev = (await mem.store.get(KEY)) || [];
  const next = (Array.isArray(prev) ? prev : []).map((x) => (x.id === key ? { ...x, status: "rejected", rejectedAt: Date.now() } : x));
  await mem.store.transaction((tx) => tx.set(KEY, next));
  return { ok: true, rejected: key };
}
