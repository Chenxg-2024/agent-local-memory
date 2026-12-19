// JournalStore 专项测试：压缩、崩溃残留、跨进程可见性、写读延迟
import { mkdtempSync, readFileSync, appendFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalStore, journalPaths } from "../engine/journal-store.mjs";

const dir = mkdtempSync(join(tmpdir(), "am-jr-"));
const base = join(dir, "proj");
const store = new JournalStore(base, { maxJournalBytes: 64 * 1024 });

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

// 1) 写 1200 条（超过 128KB 阈值，至少触发一次压缩）
const N = 1200;
const t0 = Date.now();
for (let i = 0; i < N; i++) {
  await store.transaction((tx) => {
    tx.set("k" + String(i).padStart(5, "0"), { n: i, text: "填充内容 " + i + " " + "x".repeat(60) });
  });
}
const fillMs = Date.now() - t0;
check("写入 " + N + " 条", store.count() === N, "count=" + store.count() + " 用时=" + fillMs + "ms");

const paths = journalPaths(base);
const journalSize = statSync(paths.journal).size;
check("日志被压缩（< 64KB）", journalSize < 64 * 1024, "journal=" + journalSize + "B");
check("快照已生成", statSync(paths.snapshot).size > 0, "snapshot=" + statSync(paths.snapshot).size + "B");

// 2) 新实例从磁盘恢复（快照 + 日志重放）
const fresh = new JournalStore(base);
const v0 = await fresh.get("k00000");
const vLast = await fresh.get("k" + String(N - 1).padStart(5, "0"));
check("新实例重放正确（首尾）", v0 && v0.n === 0 && vLast && vLast.n === N - 1, JSON.stringify({ v0: v0 && v0.n, vLast: vLast && vLast.n }));
check("新实例计数一致", fresh.count() === N, "count=" + fresh.count());

// 3) 崩溃残留：手工追加半行，下一次写入不得破坏数据
appendFileSync(paths.journal, '{"o":"s","k":"corrupt","v":{', "utf8");
const afterCrash = new JournalStore(base);
await afterCrash.transaction((tx) => tx.set("after-crash", { ok: true }));
const checkNew = await new JournalStore(base).get("after-crash");
const checkOld = await new JournalStore(base).get("k00007");
check("半行残留后仍可写入", checkNew && checkNew.ok === true, JSON.stringify(checkNew));
check("半行残留不损坏旧数据", checkOld && checkOld.n === 7, JSON.stringify(checkOld));

// 4) 延迟基准（2000 条量级）
const t1 = Date.now();
const W = 100;
for (let i = 0; i < W; i++) {
  await store.transaction((tx) => tx.set("bench" + i, { i, text: "基准 " + i + " " + "y".repeat(120) }));
}
const writeMs = (Date.now() - t1) / W;
const t2 = Date.now();
const R = 200;
for (let i = 0; i < R; i++) await store.get("k" + String(i * 5).padStart(5, "0"));
const readMs = (Date.now() - t2) / R;
// 评审 P2-4：20ms 在机械盘/杀毒实时扫描下会误报；放宽到 30ms 并注明可降级。
check("单次写入 < 30ms（慢盘/杀毒扫描允许降级）", writeMs < 30, writeMs.toFixed(2) + " ms/条");
check("单次读取 < 5ms", readMs < 5, readMs.toFixed(2) + " ms/次");
console.log("基准: 写入 " + writeMs.toFixed(2) + " ms/条, 读取 " + readMs.toFixed(2) + " ms/次, 日志 " + statSync(paths.journal).size + "B");

console.log(fail === 0 ? "\nJOURNAL OK" : "\nJOURNAL FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);