// 韧性测试：快照损坏自愈、坏日志行跳过、计数漂移修复、过期锁、孤儿向量、备份恢复
import { mkdtempSync, writeFileSync, readFileSync, utimesSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { createBackup } from "../engine/backup.mjs";
import { doctor, recoverLatest } from "../engine/health.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-res-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-res-proj-"));
const shardDir = join(dataDir, "memory.shard");
const metaPath = join(shardDir, "meta.json");
const lock = join(shardDir, "locks", "writer.lock");

// 1) 分片 meta 损坏 + 扫描分片自愈
const mem = openMemory({ projectDir, dataDir });
await mem.add({ text: "自愈测试条目一", kind: "note" });
await mem.add({ text: "自愈测试条目二", kind: "note" });
mem.store.compact();
await mem.add({ text: "快照之后写入的条目（只在分片里）", kind: "note" });
writeFileSync(metaPath, "{ 这不是合法 JSON ", "utf8");

const mem2 = openMemory({ projectDir, dataDir });
await mem2.store.ensureLoaded();
const healed = await mem2.store.repair();
check("分片 meta 损坏后 repair 不抛错", !!healed && typeof healed.records === "number", JSON.stringify(healed));
check("分片 meta 损坏后记录仍可读", healed.records >= 1, "records=" + healed.records);
const afterHeal = await mem2.stats();
check("分片中的条目被恢复（≥1）", afterHeal.projectCount >= 1, "projectCount=" + afterHeal.projectCount);

// 2) 坏分片行被跳过
await mem2.add({ text: "坏行前后的正常条目", kind: "note" });
const shardRel = (JSON.parse(readFileSync(metaPath, "utf8")).shards || []).find((x) => x.startsWith("records/"));
const shardFile = join(shardDir, shardRel);
writeFileSync(shardFile, readFileSync(shardFile, "utf8") + "{坏行没有换行", "utf8");
const mem3 = openMemory({ projectDir, dataDir });
await mem3.add({ text: "坏行之后的新条目", kind: "note" });
const s3 = await mem3.stats();
check("坏分片行不影响后续写入", s3.projectCount >= 2, "projectCount=" + s3.projectCount);

// 3) 计数漂移被 doctor 发现并修复
await mem3.store.set("meta:count:p:" + mem3.pid, 999);
const before = await doctor(mem3, mem3.store, { dataDir });
const hasMismatch = before.problems.some((p) => p.id === "count-mismatch");
check("doctor 发现计数漂移", hasMismatch, JSON.stringify(before.problems.map((p) => p.id)));
await doctor(mem3, mem3.store, { dataDir, fix: true });
const countNow = Number(await mem3.getMeta("meta:count:p:" + mem3.pid));
const realCount = (await mem3.list({ limit: 100 })).scanned;
check("doctor --fix 重算计数", Math.abs(countNow - realCount) <= 1, `count=${countNow} 实际=${realCount}`);

// 4) 过期锁被识别
mkdirSync(join(shardDir, "locks"), { recursive: true });
writeFileSync(lock, '{"pid":999999,"at":0}', "utf8");
const old = Date.now() / 1000 - 120;
utimesSync(lock, old, old);
const withLock = await doctor(mem3, mem3.store, { dataDir });
check("doctor 发现过期锁", withLock.problems.some((p) => p.id === "stale-lock"), JSON.stringify(withLock.problems.map((p) => p.id)));
await doctor(mem3, mem3.store, { dataDir, fix: true });
check("修复后锁文件被清理", !existsSync(lock), existsSync(lock) ? "仍存在" : "已清理");

// 5) 孤儿向量被 repair 清理
await mem3.store.set("vec:mem:nonexistent-orphan", { v: 1, dim: 2, q: "AA==", ts: Date.now() });
await mem3.store.repair();
check("孤儿向量被清理", !(await mem3.store.get("vec:mem:nonexistent-orphan")), await mem3.store.get("vec:mem:nonexistent-orphan"));

// 6) 备份恢复
const beforeCount = (await mem3.stats()).projectCount;
const bk = await createBackup(mem3, { kind: "daily", dataDir });
for (let i = 0; i < 5; i++) await mem3.add({ text: "恢复测试新增条目 " + i, kind: "note" });
const grown = (await mem3.stats()).projectCount;
const rec = await recoverLatest(mem3, { dataDir, yes: true });
const afterRec = (await mem3.stats()).projectCount;
check("新增后条目变多", grown === beforeCount + 5, `before=${beforeCount} grown=${grown}`);
check("从备份恢复回滚成功", rec.restored > 0 && afterRec === rec.restored, `restored=${rec.restored} after=${afterRec} before=${beforeCount}`);

mem.flush();
mem2.flush();
mem3.flush();
console.log(fail === 0 ? "\nRESILIENCE OK" : "\nRESILIENCE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);