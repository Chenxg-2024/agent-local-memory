// legacy-merge：旧库（snapshot+journal）必须永久补缺合并——评审 P0-1 复现与防回归。
// 旧行为：分片非空就不再读旧库 → 升级后任意一次写入让历史记忆永久不可见。
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-lg-data-"));
const proj = mkdtempSync(join(tmpdir(), "am-lg-p-"));
const mem = openMemory({ projectDir: proj, dataDir });
const base = join(dataDir, "memory");
const now = Date.now();
const rec = (id, title) => ({ id, title, text: title + " 正文", kind: "fact", scope: "global", projectID: "*", tags: ["iron"], ts: now });

const clashId = "mem:u_legacyClash00000001";
const newId = "mem:u_legacyNew000000002";
const deadId = "mem:u_legacyDead00000003";
const journalId = "mem:u_legacyJournal0004";

// 分片里先有 clash 的新版本（标题=分片版）
await mem.store.transaction((tx) => tx.set(clashId, rec(clashId, "分片版（新）")));

// 旧库：snapshot 三条 + journal 一条新增、一条删除
const snapshot = {
  [clashId]: rec(clashId, "旧库版（旧，不应覆盖）"),
  [newId]: rec(newId, "旧库新增可见"),
  [deadId]: rec(deadId, "旧库已删（墓碑）"),
};
writeFileSync(base + ".snapshot.json", JSON.stringify(snapshot), "utf8");
writeFileSync(
  base + ".journal",
  [
    JSON.stringify({ k: journalId, o: "s", v: rec(journalId, "旧日志新增可见") }),
    JSON.stringify({ k: newId, o: "r" }),
  ].join("\n") + "\n",
  "utf8",
);
writeFileSync(join(dataDir, "memory.shard", "tombstones.jsonl"), JSON.stringify({ id: deadId }) + "\n", "utf8");

mem.store.refresh(true);
const titles = (id) => {
  const r = mem.store.map.get(id);
  return r && r.title;
};

check("分片非空时旧库仍补缺（新 id 可见）", !!mem.store.map.get(journalId), titles(journalId));
check("旧库死条目被墓碑挡住，不复活", !mem.store.map.get(deadId), titles(deadId));
check("旧库删除行生效（journal 里 r 的条目不可见）", !mem.store.map.get(newId), titles(newId));
check("分片新版本不被旧库覆盖", titles(clashId) === "分片版（新）", titles(clashId));

console.log(fail ? "LEGACY MERGE FAIL(" + fail + ")" : "LEGACY MERGE OK");
process.exit(fail ? 1 : 0);
