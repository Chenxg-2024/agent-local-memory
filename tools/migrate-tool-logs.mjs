// Author: Ansel Chen
// 1.6.0 修复轮 F1/T103：迁移既有 kind=tool 记录到 A 层工具流水（layer=A、ephemeral、expiresAt=now+toolLogTtlDays、tags 含 tool-log），
// 并从普通 recent/facts 窗口移除、建 meta:tool-log:<dom> 专用窗口、重算 meta:count:<dom>（排除 tool-log）。
// 选取条件：kind==="tool" && 未带 tool-log 标记（不写死条数；回执写实际条数）。不删除内容、不补已截断内容。
// 幂等：可重复执行——本次只迁移未带标记的 kind=tool；窗口/计数按"全部 tool-log（已迁移+本次）"重建，修复旧进程写回的窗口残留。
// 用法：node tools/migrate-tool-logs.mjs [--data-dir <dir>] [--repo-root <dir>] [--apply] [--ttl-days 30] [--receipt <file>] [--dryrun-receipt <file>]
import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { JournalStore } from "../engine/shard.mjs";
import { isToolLogRecord, normalizeRecordLayer, TOOL_LOG_TAG, TOOL_LAYER, toolLogTtlDays } from "../engine/tool-log-policy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = resolve(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const argVal = (name, def = "") => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : def; };
const DATA_DIR = resolve(argVal("--data-dir", join(homedir(), ".agent-memory")));
const REPO_ROOT = resolve(argVal("--repo-root", DEFAULT_REPO));
const APPLY = args.includes("--apply");
const TTL_DAYS = toolLogTtlDays({ toolLogTtlDays: argVal("--ttl-days", "30") });
const SHARD_DIR = join(DATA_DIR, "memory.shard");
const OUT_DIR = join(REPO_ROOT, "output");
const BACKUP_DIR = join(REPO_ROOT, "history", "archive", "pre-1.6.0-ux-fix-migration", "f1-before");
const RECEIPT_FILE = join(OUT_DIR, argVal("--receipt", "migrate-tool-logs-20261226.json"));
const DRYRUN_FILE = join(OUT_DIR, argVal("--dryrun-receipt", "migrate-tool-logs-dryrun.json"));

if (!existsSync(SHARD_DIR)) { console.error("分片不存在：" + SHARD_DIR); process.exit(2); }
const store = new JournalStore(join(DATA_DIR, "memory"));
await store.ensureLoaded();

const domOf = (rec) => rec.scope === "global" ? "g" : rec.scope === "session" ? "s:" + (rec.sessionID || "") : "p:" + (rec.projectID || "");
// 已迁移标记仅认 layer=A 或 tool-log 标签（不认 isToolLogRecord 的“旧式自动摘要”文本判定：
// T304 后 isLegacyToolSummary 亦为 true，沿用会把待迁移的旧 kind=tool 摘要误判为已迁移而漏迁）
const hasToolLogMarker = (v) => normalizeRecordLayer(v.layer) === TOOL_LAYER || (Array.isArray(v.tags) && v.tags.some((t) => String(t).toLowerCase() === TOOL_LOG_TAG));
const targets = [];
const byDom = {}, byKind = {};
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  if (v.kind !== "tool" || hasToolLogMarker(v)) continue;
  targets.push([k, v]);
  const d = domOf(v);
  byDom[d] = (byDom[d] || 0) + 1;
  byKind[v.kind] = (byKind[v.kind] || 0) + 1;
}
const beforeTotal = [...store.map.keys()].filter((k) => k.startsWith("mem:")).length;
const summary = {
  at: new Date().toISOString(), mode: APPLY ? "apply" : "dry-run", dataDir: DATA_DIR, ttlDays: TTL_DAYS,
  beforeTotal, matched: targets.length, byDom, byKind,
  sample: targets.slice(0, 5).map(([k, v]) => ({ id: k, ts: v.ts, hasTruncated: String(v.text || "").includes("[已截断]"), chars: String(v.text || "").length })),
  matchedIds: targets.map(([k]) => k),
};
if (!APPLY) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(DRYRUN_FILE, JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify({ mode: "dry-run", beforeTotal, matched: targets.length, byDom, dryrunFile: DRYRUN_FILE }));
  process.exit(0);
}

// 1) 备份当前分片（仅当前有效库；白名单目录 pre-1.6.0-ux-fix-migration/f1-before；已存在则复用不覆盖）
const backupDir = join(BACKUP_DIR, "memory.shard");
let backupCreated = false;
if (!existsSync(backupDir)) { mkdirSync(BACKUP_DIR, { recursive: true }); cpSync(SHARD_DIR, backupDir, { recursive: true }); backupCreated = true; }

const now = Date.now();
const expiresAt = now + TTL_DAYS * 86400000;
const windowKeysToClean = new Set();
for (const k of store.map.keys()) {
  if (k.startsWith("meta:recent") || k.startsWith("meta:facts")) windowKeysToClean.add(k);
}
const countsBefore = {};
for (const k of store.map.keys()) if (k.startsWith("meta:count:")) countsBefore[k.slice("meta:count:".length)] = Number(store.map.get(k)) || 0;

// 幂等修复：工具窗口与普通窗口清理都基于"全部 tool-log（已迁移 + 本次待迁移）"，避免旧进程写回的窗口残留。
const toolLogIds = new Set(targets.map(([k]) => k));
const toolByDom = new Map();
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  if (!hasToolLogMarker(v) && !toolLogIds.has(k)) continue;
  const d = domOf(v);
  toolLogIds.add(k);
  if (!toolByDom.has(d)) toolByDom.set(d, []);
  toolByDom.get(d).push({ k, ts: Number(v.ts) || 0 });
}
const cleanedWindows = {};
await store.transaction((tx) => {
  for (const [k, rec] of targets) {
    const rawTags = Array.isArray(rec.tags) ? rec.tags.filter((t) => typeof t === "string") : [];
    const tags = [TOOL_LOG_TAG, ...rawTags.filter((t) => String(t).toLowerCase() !== TOOL_LOG_TAG)];
    const prevExp = Number(rec.expiresAt) || 0;
    const next = {
      ...rec,
      layer: TOOL_LAYER,
      ephemeral: true,
      // 只给未设 TTL（0/缺省）的记录补 now+ttl；已有 expiresAt（含已过期）保持原值，不续期。
      expiresAt: prevExp > 0 ? prevExp : expiresAt,
      tags,
    };
    tx.set(k, next);
  }
  for (const wk of windowKeysToClean) {
    const arr = tx.get(wk);
    if (!Array.isArray(arr)) continue;
    const kept = arr.filter((x) => !toolLogIds.has(x));
    if (kept.length !== arr.length) { tx.set(wk, kept); cleanedWindows[wk] = arr.length - kept.length; }
  }
  for (const [d, list] of toolByDom) {
    const tw = "meta:tool-log:" + d;
    list.sort((a, b) => a.ts - b.ts);
    tx.set(tw, [...new Set(list.map((x) => x.k))].slice(-2000));
  }
});
await store.repair();
store.flush();
store.compact();
await store.ensureLoaded();

// 2) 重算 meta:count:<dom>（非 tool-log 记录数；与 shard.recordCountsByDomain 同口径）
const countsAfter = {};
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  if (isToolLogRecord(v)) continue;
  const d = domOf(v);
  countsAfter[d] = (countsAfter[d] || 0) + 1;
}
{
  const txs = [];
  for (const d of new Set([...Object.keys(countsBefore), ...Object.keys(countsAfter)])) {
    const key = "meta:count:" + d;
    const val = countsAfter[d] || 0;
    if ((Number(store.map.get(key)) || 0) !== val) txs.push([key, val]);
  }
  if (txs.length) {
    await store.transaction((tx) => { for (const [key, val] of txs) tx.set(key, val); });
    store.flush();
    store.compact();
    await store.ensureLoaded();
  }
}

// 3) 复检
let leftUnmigrated = 0, toolLogs = 0, afterTotal = 0;
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  afterTotal++;
  if (v.kind === "tool" && !hasToolLogMarker(v)) leftUnmigrated++;
  if (hasToolLogMarker(v)) toolLogs++;
}
const toolWindows = {};
for (const d of Object.keys(byDom)) toolWindows[d] = Array.isArray(store.map.get("meta:tool-log:" + d)) ? store.map.get("meta:tool-log:" + d).length : 0;
const receipt = {
  ...summary, migrated: targets.length, afterTotal, toolLogs, leftUnmigrated,
  expiresAt, backup: { dir: BACKUP_DIR.replace(/\\/g, "/"), created: backupCreated }, cleanedWindows, toolWindows,
  countsBefore, countsAfter, repair: "ok",
};
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(RECEIPT_FILE, JSON.stringify(receipt, null, 2), "utf8");
console.log(JSON.stringify({ mode: "apply", beforeTotal, migrated: targets.length, afterTotal, toolLogs, leftUnmigrated, backupCreated, countsBefore, countsAfter, toolWindows, receipt: RECEIPT_FILE }));
process.exit(leftUnmigrated === 0 ? 0 : 1);
