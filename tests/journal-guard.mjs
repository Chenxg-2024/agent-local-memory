// 1.4.0 存储整改回归：compact 竞态不再重复计数、锁参数可配置、压缩失败可见
import { mkdtempSync, mkdirSync, writeFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalStore } from "../engine/journal-store.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-jguard-"));
mkdirSync(dataDir, { recursive: true });
const base = join(dataDir, "memory");

// 1) 先落一条计数并压缩成快照
const a = new JournalStore(base);
await a.transaction((tx) => {
  tx.set("meta:count:p:x", 1);
  tx.set("mem:1", { v: 2, id: "mem:1", scope: "project", projectID: "x", kind: "note", text: "a", ts: 1 });
});
a.compact();

// 2) 模拟 compact 竞态：日志仍是压缩前的旧内容（mtime 早于快照）
writeFileSync(base + ".journal", JSON.stringify({ o: "n", k: "meta:count:p:x", v: 5 }) + "\n", "utf8");
const snap = statSync(base + ".snapshot.json");
const old = new Date(snap.mtimeMs - 5000);
utimesSync(base + ".journal", old, old);

const b = new JournalStore(base);
b.refresh(true);
check(
  "快照比日志新时整体跳过旧日志（计数不重复）",
  Number(b.map.get("meta:count:p:x")) === 1 && b.staleReplaySkips === 1,
  "count=" + b.map.get("meta:count:p:x") + " skips=" + b.staleReplaySkips,
);

// 3) lock.json 可配置过期阈值
writeFileSync(join(dataDir, "lock.json"), JSON.stringify({ staleMs: 111, timeoutMs: 222 }), "utf8");
const c = new JournalStore(base);
check(
  "lock.json 生效（stale/timeout）",
  c.lockStaleMs === 111 && c.lockTimeoutMs >= 222,
  "stale=" + c.lockStaleMs + " timeout=" + c.lockTimeoutMs,
);

// 4) 压缩失败不再静默
const dataDir2 = mkdtempSync(join(tmpdir(), "am-jguard2-"));
const d = new JournalStore(join(dataDir2, "memory"), { maxJournalBytes: 1 });
d.compact = () => {
  throw new Error("boom");
};
await d.transaction((tx) => tx.set("k", "v"));
const status = d.compactStatus();
check(
  "压缩失败计数与最近错误可见",
  status.compactFailures === 1 && /boom/.test(status.lastCompactError),
  "failures=" + status.compactFailures + " err=" + status.lastCompactError,
);
check("compactStatus 暴露日志大小与锁参数", status.journalBytes > 0 && status.lockStaleMs > 0, JSON.stringify(status));

console.log(fail === 0 ? "\nJOURNAL GUARD OK" : "\nJOURNAL GUARD FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
