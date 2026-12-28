// Author: Ansel Chen
// 1.6.0 修复轮 F2/T203：清理真实库中误捕获的宿主注入 / goal 续跑提示（口径唯一：engine/auto-capture-policy.mjs isHostInjectedText）。
// 用法：node tools/cleanup-injected-captures.mjs [--data-dir <dir>] [--repo-root <dir>] [--apply]
// 默认 dry-run；--apply 先备份当前分片到 <repo-root>/history/archive/pre-1.6.0-ux-fix-migration/memory.shard（已存在则复用不覆盖），
// 再事务删除命中记录（tx.remove + vec），repair/flush/compact，写回执 output/cleanup-injected-20261226.json，并复核残留 0。
import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { JournalStore } from "../engine/shard.mjs";
import { isHostInjectedText, hostInjectedReason } from "../engine/auto-capture-policy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = resolve(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const argVal = (name, def = "") => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : def; };
const DATA_DIR = resolve(argVal("--data-dir", join(homedir(), ".agent-memory")));
const REPO_ROOT = resolve(argVal("--repo-root", DEFAULT_REPO));
const APPLY = args.includes("--apply");
const SHARD_DIR = join(DATA_DIR, "memory.shard");
const OUT_DIR = join(REPO_ROOT, "output");
const BACKUP_DIR = join(REPO_ROOT, "history", "archive", "pre-1.6.0-ux-fix-migration");
const RECEIPT_FILE = join(OUT_DIR, "cleanup-injected-20261226.json");

if (!existsSync(SHARD_DIR)) { console.error("分片不存在：" + SHARD_DIR); process.exit(2); }
const store = new JournalStore(join(DATA_DIR, "memory"));
await store.ensureLoaded();

// F2 P2-3：回执只存脱敏预览 + 原文长度与 sha256，不存原文。
const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");
const tally = (vals) => {
  const o = {};
  for (const v of vals) {
    const k = String(v === undefined || v === null || v === "" ? "(none)" : v);
    o[k] = (o[k] || 0) + 1;
  }
  return o;
};
const HIDDEN = "[已脱敏]";
// 脱敏策略：只保留中文/全角字符/空白，其余拉丁字母、数字、符号(命令/路径/主机/账号/IP)一律折叠为 *。
const redactPreview = (text, max = 160) => {
  const raw = String(text || "");
  let out = "";
  for (const ch of raw) {
    const c = ch.charCodeAt(0);
    if (c >= 19968 && c <= 40959) out += ch;
    else if (c >= 12288 && c <= 12351) out += ch;
    else if (c >= 65280 && c <= 65519) out += ch;
    else if (ch === " " || ch === "\n" || ch === "\t") out += " ";
    else out += "*";
  }
  out = out.replace(/\*+/g, "*").replace(/\s+/g, " ").trim();
  if (out.length > max) out = out.slice(0, max) + "…";
  return out;
};

const recs = [];
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  recs.push([k, v]);
}
const targets = [];
const byKind = {}, byReason = {};
const userPreviews = [];
const distSource = [], distPinned = [], distConfirmed = [], distScope = [];
for (const [k, v] of recs) {
  const reason = hostInjectedReason(v.text || "");
  if (!reason) continue;
  const kind = v.kind || "note";
  const safeTitle = redactPreview(v.title || "", 80);
  targets.push({
    id: k, kind, priority: v.priority === undefined ? 4 : Number(v.priority), scope: v.scope || "",
    tags: Array.isArray(v.tags) ? v.tags.slice(0, 6) : [], title: safeTitle, reason,
    source: v.source === undefined || v.source === "" ? "(none)" : String(v.source),
    pinned: v.pinned === true,
    confirmedBy: v.confirmedBy === undefined || v.confirmedBy === "" ? "(none)" : String(v.confirmedBy),
  });
  byKind[kind] = (byKind[kind] || 0) + 1;
  byReason[reason] = (byReason[reason] || 0) + 1;
  distSource.push(v.source === undefined || v.source === "" ? "(none)" : v.source);
  distPinned.push(v.pinned === true ? "pinned:true" : "pinned:false");
  distConfirmed.push(v.confirmedBy === undefined || v.confirmedBy === "" ? "(none)" : v.confirmedBy);
  distScope.push(v.scope || "(none)");
  if (kind === "user" && userPreviews.length < 50) {
    const raw = String(v.text || "");
    userPreviews.push({ id: k, title: safeTitle, preview: redactPreview(raw, 160), rawLength: raw.length, rawSha256: sha256(raw), reason });
  }
}
const distribution = { source: tally(distSource), pinned: tally(distPinned), confirmedBy: tally(distConfirmed), scope: tally(distScope), kind: byKind, reason: byReason };
const previewRedaction = "仅保留中文/全角/空白，其余字符折叠为 *；userPreviews 仅存 preview+rawLength+rawSha256，不存原文";

const summary = {
  at: new Date().toISOString(), mode: APPLY ? "apply" : "dry-run", dataDir: DATA_DIR, shardDir: SHARD_DIR,
  beforeTotal: recs.length, matched: targets.length, byKind, byReason, distribution, previewRedaction, userPreviews,
  matchedIds: targets.map((x) => x.id),
};
if (!APPLY) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "cleanup-injected-dryrun.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify({ mode: "dry-run", beforeTotal: recs.length, matched: targets.length, byKind, byReason, userPreviewCount: userPreviews.length, dryrunFile: join(OUT_DIR, "cleanup-injected-dryrun.json") }));
  process.exit(0);
}

// 1) 备份当前分片（仅当前有效库；非 backups 目录；已存在则复用不覆盖，保证最早安全副本）
let backup = { dir: join(BACKUP_DIR, "memory.shard"), created: false, bytes: 0 };
if (!existsSync(backup.dir)) {
  mkdirSync(BACKUP_DIR, { recursive: true });
  cpSync(SHARD_DIR, backup.dir, { recursive: true });
  backup.created = true;
}
try {
  const files = ["meta.json", "state.json", "tombstones.jsonl"];
  for (const f of files) { const p = join(backup.dir, f); if (existsSync(p)) backup.bytes += statSync(p).size; }
} catch {}

// 2) 事务删除 + 向量
await store.transaction((tx) => {
  for (const t of targets) {
    tx.remove(t.id);
    if (store.map.has("vec:" + t.id)) tx.remove("vec:" + t.id);
  }
});
// 3) repair + flush + compact
let repairInfo = {};
try { const r = await store.repair(); repairInfo = { orphans: (r && (r.orphanVectorsRemoved || r.orphans)) || 0, records: r && r.records, domains: r && r.domains }; } catch (e) { repairInfo = { error: String((e && e.message) || e) }; }
store.flush();
store.compact();
await store.ensureLoaded();

// 4) 复检
let left = 0;
let afterTotal = 0;
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  afterTotal++;
  if (isHostInjectedText(v.text || "")) left++;
}
const receipt = {
  ...summary, removed: targets.length, afterTotal, remaining: left,
  backup: { dir: BACKUP_DIR.replace(/\\/g, "/"), shard: backup.dir.replace(/\\/g, "/"), created: backup.created, bytes: backup.bytes },
  repair: repairInfo,
  tombstones: store.deletedSet ? store.deletedSet.size : -1,
  matchedDetails: targets,
};
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(RECEIPT_FILE, JSON.stringify(receipt, null, 2), "utf8");
console.log(JSON.stringify({ mode: "apply", beforeTotal: recs.length, removed: targets.length, afterTotal, remaining: left, backupCreated: backup.created, receipt: RECEIPT_FILE }));
process.exit(left === 0 ? 0 : 1);
