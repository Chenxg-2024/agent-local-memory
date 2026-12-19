// 把旧宿主项目键（11244…）整体改写到目录哈希键（4a25…），并改写记录归属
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

const OLD = "11244dadf15c1f7b7d2c14c344ed3604e3f85527";
const NEW = "4a257924d5691850";
const base = join(homedir(), ".agent-memory", "memory");
const store = new JournalStore(base);

const oldRecent = (await store.get(`meta:recent:p:${OLD}`)) || [];
const oldFacts = (await store.get(`meta:facts:p:${OLD}`)) || [];
const oldCount = (await store.get(`meta:count:p:${OLD}`)) || 0;
console.log("old:", { recent: oldRecent.length, facts: oldFacts.length, count: oldCount });

const merged = await store.transaction(async (tx) => {
  const newRecent = (tx.get(`meta:recent:p:${NEW}`) || []).slice();
  const newFacts = (tx.get(`meta:facts:p:${NEW}`) || []).slice();
  const seen = new Set(newRecent.concat(newFacts));
  let moved = 0;
  for (const id of oldRecent.concat(oldFacts)) {
    if (!seen.has(id)) {
      seen.add(id);
      (oldFacts.indexOf(id) >= 0 ? newFacts : newRecent).push(id);
    }
    const rec = tx.get(id);
    if (rec && rec.scope !== "global" && rec.projectID !== NEW) {
      tx.set(id, Object.assign({}, rec, { projectID: NEW }));
      moved++;
    }
  }
  tx.set(`meta:recent:p:${NEW}`, newRecent);
  tx.set(`meta:facts:p:${NEW}`, newFacts);
  tx.set(`meta:count:p:${NEW}`, Math.max(newRecent.length + newFacts.length, oldCount));
  tx.remove(`meta:recent:p:${OLD}`);
  tx.remove(`meta:facts:p:${OLD}`);
  tx.remove(`meta:count:p:${OLD}`);
  return { recent: newRecent.length, facts: newFacts.length, moved };
});
console.log("merged:", merged);
store.flush();