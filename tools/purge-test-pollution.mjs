// 清理测试污染：把测试进程写进真实记忆库的语料条目（假项目域）删除。
//
// 背景（1.4.7 三轮整改实测）：旧测试直写真实库，留下两个假项目域——
//   4fd89e3cd04010b4：purge/容量测试语料（「批量填充条目 N」「记忆库的容量上限是 2000 条」）
//                     与写路径探针（ses_test0001 的 tool 捕获），共 1.8 万条；
//   proj_F：旧版 CLI 测试语料 fact（「部署口径：生产环境只允许走 CI」）。
// 处理：备份 → JournalStore 事务删除（写墓碑，防 WAL/旧副本复活）→ 删向量 → repair 重建窗口 → compact（顺带 prune 过期 WAL）。
// 默认 dry-run；--apply 才真删。用法：
//   node tools/purge-test-pollution.mjs [--apply] [--data-dir <dir>] [--yes]
import { JournalStore } from "../engine/shard.mjs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cpSync, mkdirSync, existsSync, statSync } from "node:fs";

const argv = process.argv.slice(2);
const has = (f) => argv.includes("--" + f);
const opt = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const dataDir = opt("data-dir", join(homedir(), ".agent-memory"));
const storeBase = join(dataDir, "memory");
const shardDir = storeBase + ".shard";

// 测试假项目 pid：projectID 命中即删（内容全是测试语料，不是真实记忆）
const TEST_PIDS = new Set(["4fd89e3cd04010b4", "proj_F", "bb02ebccaaa78135", "cd9f2ec65f5cfb90", "c31fd70053aa0f18"]);
// 测试条目 id 形态（t_ 前缀探针），兜底
const TEST_ID_RE = /^mem:t_ses_test\d+_/;

const apply = has("apply");
if (apply && !has("yes")) {
  console.error("真删需要同时给 --apply 与 --yes（防误触）。");
  process.exit(2);
}

const store = new JournalStore(storeBase);
await store.ensureLoaded();

const targets = [];
const byPid = {};
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:")) continue;
  if (!v || typeof v !== "object") continue;
  const pid = String(v.projectID || "");
  if (!TEST_PIDS.has(pid) && !TEST_ID_RE.test(k)) continue;
  targets.push(k);
  byPid[pid] = (byPid[pid] || 0) + 1;
}

console.log(`库：${shardDir}`);
console.log(`命中测试污染条目：${targets.length} 条 ${JSON.stringify(byPid)}`);
for (const id of targets.slice(0, 5)) console.log("  样例:", id, "::", String((store.map.get(id) || {}).text || "").slice(0, 70));

if (!apply) {
  console.log("dry-run：未做任何改动。加 --apply --yes 才真删。");
  process.exit(0);
}

// 1) 备份（只备份会被触碰的层：records/facts/index/meta/state/tombstones；vectors 无污染、wal 是审计日志，不复制）
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const backupDir = join(dataDir, "backups", "pre-cleanup-" + stamp);
mkdirSync(backupDir, { recursive: true });
let backupBytes = 0;
for (const name of ["records", "facts", "index", "meta.json", "state.json", "tombstones.jsonl"]) {
  const src = join(shardDir, name);
  if (!existsSync(src)) continue;
  cpSync(src, join(backupDir, name), { recursive: true });
  const st = statSync(join(backupDir, name));
  backupBytes += st.isDirectory() ? 0 : st.size;
}
console.log(`备份完成：${backupDir}`);

// 2) 事务删除：条目 + 向量（JournalStore.remove 自动写墓碑 {op:"r"}）
await store.transaction((tx) => {
  for (const k of targets) {
    tx.remove(k);
    tx.remove("vec:" + k);
  }
});

// 3) repair：重建 meta:recent/facts/count 窗口，回收孤儿向量
const r = await store.repair();
// 4) compact：重写分片（空域文件删除）+ prune 过期 WAL + 更新 meta 计数
store.flush();
store.compact();

console.log(
  JSON.stringify({
    removed: targets.length,
    byPid,
    repair: { orphans: r.orphanVectorsRemoved || r.orphans || 0, records: r.records, domains: r.domains },
    compact: "ok",
    tombstones: store.deletedSet ? store.deletedSet.size : -1,
  })
);

// 5) 验证：库里不应再有测试 pid 条目
await store.ensureLoaded();
let left = 0;
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
  if (TEST_PIDS.has(String(v.projectID || "")) || TEST_ID_RE.test(k)) left++;
}
console.log(left === 0 ? "验证 OK：测试污染条目已全部消失" : `验证失败：仍有 ${left} 条残留`);
process.exit(left === 0 ? 0 : 1);
