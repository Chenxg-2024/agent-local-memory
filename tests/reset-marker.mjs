// 清除共享库的迁移标记，让插件下次 setup 重跑迁移
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

// 就近解析 engine/journal-store.mjs：运行时（tests/../engine）与包目录（包根/engine）都可用，不引用安装包绝对路径
let here = dirname(fileURLToPath(import.meta.url));
let storeFile;
for (let i = 0; i < 6 && !storeFile; i++, here = dirname(here)) {
  const cand = join(here, "engine", "journal-store.mjs");
  if (existsSync(cand)) storeFile = cand;
}
if (!storeFile) throw new Error("engine/journal-store.mjs not found");
const { JournalStore } = await import("file:///" + storeFile.replace(/\\/g, "/"));

const base = join(homedir(), ".agent-memory", "memory");
const store = new JournalStore(base);
const marker = await store.get("meta:file-store:v1");
console.log("marker before:", marker);
await store.transaction((tx) => tx.remove("meta:file-store:v1"));
console.log("marker after:", await store.get("meta:file-store:v1"));
const m = await store.get("meta:count:p:11244dadf15c1f7b7d2c14c344ed3604e3f85527");
console.log("legacy count snapshot (if any window copied):", m === undefined ? "(none)" : m);
store.flush();