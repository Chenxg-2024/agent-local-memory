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
store.refresh(true);
const all = await store.scan({ limit: 100000 });
const keys = all.entries.map((e) => e["key"]);
const count = (p) => keys.filter((k) => k.startsWith(p)).length;
console.log("total keys:", keys.length);
console.log("mem:", count("mem:"));
console.log("vec:", count("vec:"));
console.log(
  "meta counters:",
  keys.filter((k) => k.startsWith("meta:count") || k.startsWith("meta:recent") || k.startsWith("meta:facts") || k.startsWith("meta:file-store") || k.startsWith("meta:scope")).join("\n  "),
);
const marker = await store.get("meta:file-store:v1");
console.log("marker:", marker);
store.flush();