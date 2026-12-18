// 1.4.7 分片存储回归
import { mkdtempSync, existsSync, mkdirSync, writeFileSync, readFileSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalStore, journalPaths } from "../engine/shard.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dir = mkdtempSync(join(tmpdir(), "am-shard-"));
const base = join(dir, "memory");
const store = new JournalStore(base);
const now = Date.now();
const month = new Date(now).toISOString().slice(0, 7);

await store.transaction((tx) => {
  tx.set("meta:count:g", 1);
  tx.set("mem:g1", { v: 2, id: "mem:g1", ts: now, scope: "global", projectID: "*", kind: "fact", priority: 0, title: "G", text: "全局铁律" });
  tx.set("mem:p1", { v: 2, id: "mem:p1", ts: now, scope: "project", projectID: "pid1", kind: "note", priority: 4, title: "P", text: "项目记忆" });
  tx.set("mem:s1", { v: 2, id: "mem:s1", ts: now, scope: "session", sessionID: "s1", projectID: "pid1", kind: "note", priority: 2, title: "S", text: "会话记忆" });
});

const paths = journalPaths(base);
check("分片目录存在", existsSync(paths.dir), paths.dir);
check("全局事实分片存在", existsSync(join(paths.dir, "facts", "g.jsonl")), "");
check("项目分片存在", existsSync(join(paths.dir, "records", "p_pid1", month + ".jsonl")), "");
check("会话分片存在", existsSync(join(paths.dir, "records", "s_s1", month + ".jsonl")), "");

const fresh = new JournalStore(base);
const g = await fresh.get("mem:g1");
const p = await fresh.get("mem:p1");
const s = await fresh.get("mem:s1");
check("新实例读回全局", g && g.text === "全局铁律", JSON.stringify(g));
check("新实例读回项目", p && p.projectID === "pid1", JSON.stringify(p));
check("新实例读回会话", s && s.sessionID === "s1", JSON.stringify(s));
check("计数含 3 条记录 + meta", fresh.count() >= 4, "count=" + fresh.count());

await fresh.remove("mem:p1");
const fresh2 = new JournalStore(base);
check("删除后新实例读不到", (await fresh2.get("mem:p1")) === undefined, "");

const started = Date.now();
const reload = new JournalStore(base);
await reload.get("mem:g1");
check("冷加载 ≤300ms", Date.now() - started < 300, Date.now() - started + "ms");

// 1.5.10：WAL 只是审计，不参与载入；生产代码不得调用 pruneWal。
const walDir = join(paths.dir, "wal");
mkdirSync(walDir, { recursive: true });
writeFileSync(join(walDir, "2020-01-01.jsonl"), JSON.stringify({ o: "s", k: "mem:walonly", v: { id: "mem:walonly", title: "WAL", text: "WAL only" } }) + "\n", "utf8");
const walOnly = new JournalStore(base);
check("WAL 不参与载入", (await walOnly.get("mem:walonly")) === undefined, "");
const shardSrc = readFileSync(new URL("../engine/shard.mjs", import.meta.url), "utf8");
check("生产代码无 pruneWal 调用", !/\.pruneWal\(/.test(shardSrc), "");

// 1.5.10：archiveWal 持锁归档、保留 retain、新实例可读、状态校验。
const base2 = join(dir, "memory2");
const st2 = new JournalStore(base2);
await st2.transaction((tx) => {
  for (let i = 0; i < 5; i++) tx.set("mem:a" + i, { v: 2, id: "mem:a" + i, ts: now, scope: "global", projectID: "*", kind: "fact", priority: 0, title: "A" + i, text: "A" + i });
  tx.set("meta:count:g", 5);
});
const archived = await st2.archiveWal({ auto: false });
check("archiveWal 成功", archived.ok === true && existsSync(archived.archivedDir), JSON.stringify(archived));
check("手动归档带 retain", existsSync(join(archived.archivedDir, "retain")), "");
const st2b = new JournalStore(base2);
check("归档后新实例可读", (await st2b.get("mem:a4")) !== undefined, "");
check("compactStatus 含 maxJournalBytes", Number(st2b.compactStatus().maxJournalBytes) > 0, JSON.stringify(st2b.compactStatus()));

// 1.5.11 P3#2/#4：并发事务不丢写；walDays=真实天数+walFiles；retain 启动清理不删。
const base4 = join(dir, "memory4");
const st4 = new JournalStore(base4);
await Promise.all(Array.from({ length: 20 }, (_, i) => st4.transaction((tx) => tx.set("mem:c" + i, { v: 2, id: "mem:c" + i, ts: now, scope: "global", projectID: "*", kind: "fact", priority: 0, title: "C" + i, text: "C" + i }))));
const st4b = new JournalStore(base4);
let found = 0;
for (let i = 0; i < 20; i++) if ((await st4b.get("mem:c" + i)) !== undefined) found++;
check("并发事务 20 条不丢写", found === 20, String(found));
const longSid = "ses." + "x".repeat(140);
await st4b.transaction((tx) => tx.set("mem:sess." + "x".repeat(140), { v: 2, id: "mem:sess." + "x".repeat(140), ts: now, scope: "session", sessionID: longSid, projectID: "*", kind: "note", priority: 4, title: "S", text: "S" }));
const st4c = new JournalStore(base4);
const sessRec = await st4c.get("mem:sess." + "x".repeat(140));
check("超长含点 sessionID 可写入/读取", !!sessRec && sessRec.sessionID === longSid, String(sessRec && sessRec.sessionID || "").slice(0, 40));
writeFileSync(join(st4b.walDir, "2026-12-14.jsonl"), JSON.stringify({ o: "s", k: "mem:x", v: { id: "mem:x" } }) + "\n", "utf8");
writeFileSync(join(st4b.walDir, "2026-12-15.jsonl"), JSON.stringify({ o: "s", k: "mem:y", v: { id: "mem:y" } }) + "\n", "utf8");
const cp = st4b.compactStatus();
check("walDays 为真实天数且含 walFiles", cp.walDays >= 2 && cp.walFiles >= 2, JSON.stringify({ walDays: cp.walDays, walFiles: cp.walFiles }));

const retainDir = join(st4b.dir, "wal-archive-20200101-000000-deadbeef");
mkdirSync(retainDir, { recursive: true });
writeFileSync(join(retainDir, "retain"), "{}", "utf8");
const old = Date.now() / 1000 - 10 * 86400;
utimesSync(retainDir, old, old);
const cleanup = st4b.cleanupAutoArchives(0);
check("retain 归档不被自动清理", existsSync(retainDir), JSON.stringify(cleanup));
const beforeCleanup = st4b.cleanupBeforeDirs(7);
check("cleanupBeforeDirs 可调用且返回计数", typeof beforeCleanup.removed === "number", JSON.stringify(beforeCleanup));

const engineFiles = readdirSync(new URL("../engine", import.meta.url)).filter((f) => f.endsWith(".mjs"));
const prodSources = engineFiles.map((f) => readFileSync(new URL("../engine/" + f, import.meta.url), "utf8")).join("\n") + readFileSync(new URL("../local-memory.ts", import.meta.url), "utf8");
check("pruneWal 无生产调用（engine/*.mjs + local-memory.ts）", !/\.pruneWal\(/.test(prodSources), "");

// 1.5.10：repair 用真实记录数，不把封顶域改成窗口长度。
const base3 = join(dir, "memory3");
const st3 = new JournalStore(base3);
await st3.transaction((tx) => {
  const recent = [];
  for (let i = 0; i < 60; i++) {
    const id = "mem:r" + i;
    tx.set(id, { v: 2, id, ts: now, scope: "project", projectID: "pidX", kind: i < 50 ? "note" : "fact", priority: 4, title: "R" + i, text: "R" + i });
    if (i < 50) recent.push(id);
  }
  tx.set("meta:recent:p:pidX", recent);
  tx.set("meta:facts:p:pidX", ["mem:r50", "mem:r51", "mem:r52", "mem:r53", "mem:r54", "mem:r55", "mem:r56", "mem:r57", "mem:r58", "mem:r59"]);
  tx.set("meta:count:p:pidX", 60);
  tx.set("meta:opts", { set: { hotWindow: 50, factMax: 10 } });
});
await st3.repair();
check("封顶域计数保持真实总数", Number(st3.map.get("meta:count:p:pidX")) === 60, String(st3.map.get("meta:count:p:pidX")));

console.log(fail === 0 ? "\nSHARD STORE OK" : "\nSHARD STORE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
