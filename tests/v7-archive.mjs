import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, unlinkSync, rmdirSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { gzipSync } from "node:zlib";
import { ArchiveStore, appendWithHookTimeout, planBackupBatches, backupArchive, restoreArchiveBackup, cleanupBackups, ARCHIVE_DEFAULTS } from "../engine/v7/archive-store.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
function removeTree(p) {
  if (!existsSync(p)) return;
  if (statSync(p).isDirectory()) { for (const n of readdirSync(p)) removeTree(join(p, n)); rmdirSync(p); } else unlinkSync(p);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.parse("2026-12-26T12:00:00Z");
const tmpRoot = mkdtempSync(join(tmpdir(), "v7-archive-"));
const dataDir = join(tmpRoot, "data");
const store = new ArchiveStore(dataDir);

const base = (over = {}) => ({ project: "pj_beauty", agent: "opencode", session: "s1", turn: 1, eventTs: "2026-12-20T08:00:00Z", ingestedAt: "2026-12-20T08:00:01Z", source: "prod", text: "项目口径：销售分析按 GMV 去重，渠道按线上口径", ...over });

// A2 basic write / dedupe / dual timestamps / shard / query
const w1 = store.append(base());
check("A2 append writes event", w1.ok && !w1.duplicate && existsSync(w1.shard));
check("A2 shard path is project+day", /archive[\\/][0-9a-f]{16}[\\/]2026-12-20[\\/].+\.json\.gz$/.test(w1.shard), w1.shard);
const w1dup = store.append(base());
check("A2 duplicate contentHash returns duplicate", w1dup.ok && w1dup.duplicate === true && w1dup.id === w1.id);
check("A2 count is 1 after dedupe", store.count() === 1);
const got = store.get(w1.id);
check("A2 dual timestamps preserved and distinct", got.eventTs === "2026-12-20T08:00:00.000Z" && got.ingestedAt === "2026-12-20T08:00:01.000Z" && got.eventTs !== got.ingestedAt);
const w2 = store.append(base({ project: "pj_dev", session: "s2", eventTs: "2026-12-21T09:00:00Z", ingestedAt: "2026-12-21T09:00:01Z", text: "发布前必须跑 change-gate 全量检查" }));
const w3 = store.append(base({ project: "pj_old", session: "old1", eventTs: "2026-11-01T10:00:00Z", ingestedAt: "2026-11-01T10:00:01Z", text: "很早以前的旧事件归档用于TTL清理测试" }));
check("A2 query by project filters", store.query({ project: "pj_beauty" }).length === 1 && store.query({ project: "pj_beauty" })[0].id === w1.id);
check("A2 query by eventTs range filters", store.query({ from: "2026-12-21T00:00:00Z", to: "2026-12-22T00:00:00Z" }).map((x) => x.id).join(",") === w2.id);
check("A2 sqlite journal_mode is wal", String(store.db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase() === "wal");
const journal = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").get();
check("A2 sqlite metadata index exists", !!journal);

// A2 redaction (secret + PII + user path)
const w4 = store.append(base({ project: "pj_priv", session: "p1", eventTs: "2026-12-22T10:00:00Z", ingestedAt: "2026-12-22T10:00:01Z", text: "配置 Bearer abcdefghijklmnop 和 password=secret123 手机号 13800138000 身份证 11010519491231002X 路径 C:\\Users\\alice\\proj 邮箱 alice@example.com" }));
const g4 = store.get(w4.id);
const raw4 = JSON.stringify(g4);
check("A2 secret redacted at write time", !raw4.includes("abcdefghijklmnop") && !raw4.includes("secret123") && raw4.includes("REDACTED:secret:"), raw4.slice(0, 260));
check("A2 phone/idcard/email/userpath redacted", !raw4.includes("13800138000") && !raw4.includes("11010519491231002X") && !raw4.includes("alice@example.com") && !raw4.includes("Users\\\\alice") && !raw4.includes("Users\\alice"), raw4.slice(0, 200));
check("A2 redacted kinds recorded", (w4.redacted || []).includes("secret") && w4.redacted.includes("phone") && w4.redacted.includes("email") && w4.redacted.includes("userpath"), JSON.stringify(w4.redacted));
const w4b = store.append(base({ project: "pj_priv", session: "p2", eventTs: "2026-12-22T10:05:00Z", ingestedAt: "2026-12-22T10:05:01Z", text: "附加字段脱敏测试事件", cwd: "C:\\Users\\alice\\proj", title: "key sk-abcdefghijklmnop", meta: { note: "Bearer zyxwvutsrqponmlk" } }));
const raw4b = JSON.stringify(store.get(w4b.id));
check("P0-1 extra fields recursively redacted", !raw4b.includes("alice") && !raw4b.includes("sk-abcdefghijklmnop") && !raw4b.includes("zyxwvutsrqponmlk") && (w4b.redacted || []).includes("secret") && w4b.redacted.includes("userpath"), raw4b.slice(0, 240));

// A2 single-writer queue: concurrent appends are serialized, dedupe under concurrency
const beforeQ = store.count();
const batch = await Promise.all([
  store.appendAsync(base({ session: "q1", text: "并发写入事件一：先跑测试再报告" })),
  store.appendAsync(base({ session: "q2", text: "并发写入事件二：发布前跑全量检查" })),
  store.appendAsync(base({ session: "q3", text: "并发写入事件一：先跑测试再报告" })),
]);
await store.flush();
check("A2 appendAsync serializes and dedupes concurrently", batch.filter((x) => x.ok).length === 3 && batch.filter((x) => !x.duplicate).length === 2 && store.count() === beforeQ + 2, "count=" + store.count());

// A3 hook timeout -> drop journal -> recovery (idempotent)
const beforeFast = store.count();
const wFast = await appendWithHookTimeout(store, base({ session: "h1", text: "钩子正常完成的事件：上传归档成功" }), async (s, r) => s.append(r), { timeoutMs: 200 });
check("A3 fast hook appends normally", wFast.ok && !wFast.dropped && store.count() === beforeFast + 1);
const beforeSlow = store.count();
const slowRec = base({ project: "pj_slow", session: "h2", turn: 9, eventTs: "2026-12-23T10:00:00Z", ingestedAt: "2026-12-23T10:00:01Z", text: "钩子超时事件：稍后由同步器从 drop journal 补齐" });
const wSlow = await appendWithHookTimeout(store, slowRec, async (s, r) => { await sleep(350); return s.append(r); }, { timeoutMs: 200 });
check("A3 hook timeout 200ms writes drop journal", wSlow.ok === false && wSlow.dropped === true && wSlow.reason === "hook-timeout" && store.pendingDrops().length === 1);
check("A3 timeout did not write event yet", store.count() === beforeSlow);
const journalEntry = store.pendingDrops()[0];
check("A3 journal records agent/session/turn/ts", journalEntry.agent === "opencode" && journalEntry.session === "h2" && journalEntry.turn === 9 && !!journalEntry.ts);
const recResult = await store.resolveDrops(async (d) => ({ project: d.project, agent: d.agent, session: d.session, turn: d.turn, eventTs: d.eventTs, ingestedAt: slowRec.ingestedAt, text: slowRec.text }));
check("A3 resolveDrops recovers pending drop", recResult.ok && recResult.total === 1 && recResult.recovered === 1 && recResult.pending === 0 && store.pendingDrops().length === 0, JSON.stringify(recResult));
check("A3 recovered event now queryable", store.query({ project: "pj_slow", session: "h2" }).length === 1);
const recAgain = await store.resolveDrops(async () => ({ project: "x", agent: "opencode", session: "x", turn: 1, eventTs: "2026-12-23T00:00:00Z", text: "不应被调用的补齐记录" }));
check("A3 resolveDrops is idempotent when empty", recAgain.total === 0 && recAgain.recovered === 0);
check("A3 recovered audit file exists", readdirSync(store.dropDir).some((x) => x.startsWith("recovered-")));
await sleep(250);
check("A3 late hook completion does not duplicate", store.query({ project: "pj_slow", session: "h2" }).length === 1 && store.count() === beforeSlow + 1);
store.addDrop({ agent: "opencode", session: "h3", turn: 1, ts: "2026-12-24T10:00:00Z", eventTs: "2026-12-24T10:00:00Z", project: "pj_pending", reason: "hook-timeout" });
store.addDrop({ agent: "codex", session: "h4", turn: 2, ts: "2026-12-24T11:00:00Z", eventTs: "2026-12-24T11:00:00Z", project: "pj_pending", reason: "hook-timeout" });
const failRes = await store.resolveDrops(() => null);
check("A3 loader missing keeps drops pending", failRes.total === 2 && failRes.recovered === 0 && failRes.pending === 2 && store.pendingDrops().length === 2);
const beforeReplay = store.count();
const okRes = await store.resolveDrops(async (d) => ({ project: d.project, agent: d.agent, session: d.session, turn: d.turn, eventTs: d.eventTs, ingestedAt: "2026-12-24T12:00:00Z", text: "崩溃批次重放补齐：" + d.session + " 事件内容" }));
check("A3 batch replay recovers all pending drops", okRes.ok && okRes.recovered === 2 && okRes.pending === 0 && store.count() === beforeReplay + 2, JSON.stringify(okRes));

// P1-1 fix: query filters session/turn precisely
const qh3 = store.query({ project: "pj_pending", session: "h3" });
const qh4 = store.query({ project: "pj_pending", session: "h4" });
check("P1-1 query filters session precisely", qh3.length === 1 && qh4.length === 1 && qh3[0].session === "h3" && qh4[0].session === "h4" && qh3[0].id !== qh4[0].id);
const qt1 = store.query({ project: "pj_pending", session: "h4", turn: 2 });
check("P1-1 query filters turn", qt1.length === 1 && qt1[0].turn === 2 && store.query({ project: "pj_pending", session: "h4", turn: 1 }).length === 0);

// P1-2 fix (part): explicit id conflict rejected without destroying existing shard
const wConflict = store.append(base({ project: "pj_conflict", session: "c1", eventTs: "2026-12-23T12:00:00Z", ingestedAt: "2026-12-23T12:00:01Z", text: "显式ID冲突测试初始事件内容" }));
const conflictId = wConflict.id;
const wConflict2 = store.append({ ...base({ project: "pj_conflict", session: "c2", eventTs: "2026-12-23T12:01:00Z", ingestedAt: "2026-12-23T12:01:01Z", text: "显式ID冲突测试第二条不同内容" }), id: conflictId });
check("P1-2 explicit id conflict rejected without destroying original shard", wConflict2.ok === false && wConflict2.conflict === true && store.get(conflictId).text === "显式ID冲突测试初始事件内容");

// A4 TTL cleanup + backup quota + rollback
const memDir = join(dataDir, "memory");
mkdirSync(memDir, { recursive: true });
const memFile = join(memDir, "project-memory.json");
writeFileSync(memFile, JSON.stringify([{ id: "m1", text: "项目记忆长期保留：不随 A 归档 TTL 删除" }]), "utf8");
const GB = 1024 ** 3, MB = 1024 ** 2;
check("A4 quota defaults 2GB/500MB/90d", ARCHIVE_DEFAULTS.backupMaxTotalBytes === 2 * GB && ARCHIVE_DEFAULTS.backupMaxSingleBytes === 500 * MB && ARCHIVE_DEFAULTS.backupTtlDays === 90);
const over = planBackupBatches(2 * GB + 1);
check("A4 over 2GB total aborts batch plan", over.ok === false && over.abort === true && over.batches.length === 0);
const split = planBackupBatches(1200 * MB);
check("A4 batches split at 500MB", split.ok && split.batches.length === 3 && split.batches[0] === 500 * MB && split.batches[2] === 200 * MB && split.batches.reduce((a, b) => a + b, 0) === 1200 * MB, JSON.stringify(split.batches));
const w5 = store.append(base({ project: "pj_boundary", session: "b1", eventTs: "2026-11-26T09:00:00Z", ingestedAt: "2026-11-26T09:00:01Z", text: "边界事件：入库满30天整当天保留用于验证" }));
const backupsRoot = join(tmpRoot, "backups");
const beforeBk = store.count();
const bk = backupArchive(store, backupsRoot, { now: NOW });
check("A4 backup creates manifest and part files with all events", bk.ok && existsSync(join(bk.backupDir, "manifest.json")) && bk.files >= 1 && bk.batches.every((b) => existsSync(join(bk.backupDir, b.file))) && bk.events === beforeBk, JSON.stringify({ files: bk.files, batches: bk.batches }).slice(0, 200));
const aborted = backupArchive(store, backupsRoot, { now: NOW + 1000, maxTotalBytes: 8 });
check("A4 backup over quota aborts without deleting source", aborted.ok === false && aborted.abort === true && aborted.sourceDeleted === false && store.count() === beforeBk && existsSync(memFile));
const mp = backupArchive(store, join(tmpRoot, "backups-mp"), { now: NOW + 2000, maxSingleBytes: 700, maxTotalBytes: 1000000 });
check("P1-4 backup really splits into multiple <=700B part files", mp.ok && mp.files >= 2 && mp.batches.length === mp.files && mp.batches.every((b) => existsSync(join(mp.backupDir, b.file)) && b.rawBytes <= 700 && b.bytes > 0) && mp.batches.reduce((a, b) => a + b.events, 0) === mp.events, JSON.stringify({ files: mp.files, batches: mp.batches.map((b) => ({ file: b.file, bytes: b.bytes, raw: b.rawBytes, events: b.events })) }).slice(0, 260));
const mp2 = backupArchive(store, join(tmpRoot, "backups-miss"), { now: NOW + 3000, maxSingleBytes: 700, maxTotalBytes: 1000000 });
unlinkSync(join(mp2.backupDir, mp2.batches[0].file));
const missRes = restoreArchiveBackup(mp2.backupDir, store);
check("P1-4 restore fails explicitly on missing part", missRes.ok === false && String(missRes.error).startsWith("missing-part:"));
const beforeCleanup = store.count();
const cleaned = store.cleanupExpired(NOW);
check("A4 TTL deletes >30d expired archive", cleaned.ok && cleaned.removed === 1 && store.get(w3.id) === null && cleaned.kept === beforeCleanup - 1, JSON.stringify(cleaned));
check("A4 expired whole-day shard dir removed", !existsSync(dirname(w3.shard)), dirname(w3.shard));
check("A4 TTL keeps unexpired + boundary day (30 days whole-day)", !!store.get(w1.id) && !!store.get(w2.id) && !!store.get(w5.id));
check("A4 TTL never deletes project memory", existsSync(memFile) && JSON.parse(readFileSync(memFile, "utf8"))[0].id === "m1");
const beforeRestore = store.count();
const restored = restoreArchiveBackup(bk.backupDir, store);
check("A4 restore backup brings back expired event (rollback)", restored.ok && restored.total === bk.events && restored.restored === 1 && store.count() === beforeRestore + 1 && !!store.get(w3.id), JSON.stringify(restored));
const restoredAgain = restoreArchiveBackup(bk.backupDir, store);
check("A4 restore is idempotent", restoredAgain.restored === 0 && restoredAgain.duplicates === restoredAgain.total && store.count() === beforeRestore + 1);
const oldBk = backupArchive(store, backupsRoot, { now: NOW - 200 * 86400000 });
const newBk = backupArchive(store, backupsRoot, { now: NOW - 10 * 86400000 });
const cleanedBk = cleanupBackups(backupsRoot, NOW, { ttlDays: 90 });
check("A4 backup TTL 90d removes old keeps new", cleanedBk.ok && cleanedBk.removed === 1 && cleanedBk.kept === 2 && !existsSync(oldBk.backupDir) && existsSync(newBk.backupDir), JSON.stringify(cleanedBk));
const wCorrupt = store.append(base({ project: "pj_corrupt", session: "x1", eventTs: "2026-12-23T13:00:00Z", ingestedAt: "2026-12-23T13:00:01Z", text: "分片缺失容错测试事件内容" }));
unlinkSync(wCorrupt.shard);
const corruptRows = store.query({ project: "pj_corrupt" });
check("P1-2 missing shard returns corrupt marker instead of throwing", corruptRows.length === 1 && corruptRows[0].corrupt === true && store.get(wCorrupt.id).corrupt === true, JSON.stringify(corruptRows[0]).slice(0, 160));
const corruptBk = backupArchive(store, join(tmpRoot, "backups-corrupt"), { now: NOW + 5000 });
const corruptMf = JSON.parse(readFileSync(join(corruptBk.backupDir, "manifest.json"), "utf8"));
check("R2-P1 fix: backup reports corrupt rows as degraded and excludes them", corruptBk.ok === false && corruptBk.degraded === true && corruptBk.corrupt.length === 1 && corruptMf.corrupt.length === 1 && corruptBk.events === store.count() - 1, JSON.stringify({ ok: corruptBk.ok, degraded: corruptBk.degraded, corrupt: corruptBk.corrupt, events: corruptBk.events, count: store.count() }).slice(0, 220));
const injectDir = join(tmpRoot, "backup-inject"); mkdirSync(injectDir, { recursive: true });
const validEv = store.get(wConflict.id);
const injected = [{ ...validEv }, { id: "ev_corrupt_injected", project: "pj_corrupt", corrupt: true, error: "ENOENT injected", eventTs: "2026-12-23T13:00:00Z", ingestedAt: "2026-12-23T13:00:01Z" }];
writeFileSync(join(injectDir, "events.part01.json.gz"), gzipSync(JSON.stringify(injected)));
writeFileSync(join(injectDir, "manifest.json"), JSON.stringify({ schema: "alm.v7.archive.backup/2", createdAt: new Date(NOW).toISOString(), batches: [{ file: "events.part01.json.gz", events: 2 }] }));
const injStore = new ArchiveStore(join(tmpRoot, "data-inject"));
const injRes = restoreArchiveBackup(injectDir, injStore);
check("R2-P1 fix: restore tolerates corrupt entry, reports failed and keeps restoring", injRes.ok === false && injRes.failed === 1 && injRes.total === 2 && injRes.restored === 1 && injRes.errors.length === 1 && injStore.get(wConflict.id) !== null, JSON.stringify(injRes).slice(0, 220));
injStore.close();
const cleanedAgain = store.cleanupExpired(NOW);
const cleanedThird = store.cleanupExpired(NOW);
check("P1-2 cleanupExpired repeat run: cleans re-expired restored row then removes 0", cleanedAgain.ok && cleanedAgain.removed === 1 && cleanedThird.ok && cleanedThird.removed === 0);
const finalCount = store.count();
store.close();
const store2 = new ArchiveStore(dataDir);
check("A4 sqlite index persists across reopen", store2.count() === finalCount);
store2.close();
removeTree(tmpRoot);
console.log(fail === 0 ? "V7 ARCHIVE OK" : "V7 ARCHIVE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
