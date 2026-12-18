// 清理测试蒸馏残留：标题以 P3 · 开头的项目笔记
import { JournalStore } from "../engine/shard.mjs";
import { homedir } from "node:os";
import { join } from "node:path";

// 默认当前用户数据目录，可用参数覆盖；不写死作者机器。
const store = new JournalStore(process.argv[2] || join(homedir(), ".agent-memory", "memory"));
await store.ensureLoaded();
const remove = [];
for (const [k, v] of store.map) {
  if (!k.startsWith("mem:")) continue;
  if (v && typeof v === "object" && /^P3 · /.test(String(v.title || ""))) remove.push(k);
}
if (remove.length) {
  await store.transaction((tx) => {
    for (const k of remove) {
      tx.remove(k);
      tx.remove("vec:" + k);
    }
  });
}
store.flush();
console.log(JSON.stringify({ removed: remove.length, ids: remove.slice(0, 10) }));
