// 快写路径：不装载快照、u 操作幂等、多进程零丢更新、混合旧格式、半行自愈
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";

const SELF = fileURLToPath(import.meta.url);
const mode = process.argv[2] || "parent";

if (mode === "worker") {
  const dataDir = process.argv[3];
  const projectDir = process.argv[4];
  const tag = process.argv[5];
  const n = Number(process.argv[6]);
  const mem = openMemory({ projectDir, dataDir });
  for (let i = 0; i < n; i++) {
    await mem.addFast({ text: `并发快写 ${tag} 条目 ${i}`, kind: "note" });
  }
  process.exit(0);
}

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-fastw-"));
const projectDir = join(dataDir, "proj");
mkdirSync(projectDir, { recursive: true });
writeFileSync(join(projectDir, "AGENTS.md"), "# fast write\n");
// 预先放好 opts 缓存，验证 addFast 不读快照
writeFileSync(join(dataDir, "opts.json"), "{}");

const mem = openMemory({ projectDir, dataDir });
check("addFast 前未加载快照", mem.store.loaded === false);
await mem.addFast({ text: "快速写入 Alpha 100", kind: "note" });
check("addFast 不写旧全量快照", !existsSync(join(dataDir, "memory.snapshot.json")), "snapshot=" + existsSync(join(dataDir, "memory.snapshot.json")));
await mem.addFast({ text: "快速写入 Alpha 100", kind: "note" });

const fresh = openMemory({ projectDir, dataDir });
const stats = await fresh.stats();
check("重复快写幂等（计数 1）", stats.projectCount === 1, "projectCount=" + stats.projectCount);
const found = await fresh.search("Alpha", { limit: 5 });
check("读进程能看到快写记录", found.hits.length === 1 && /Alpha/.test(found.hits[0].record.text), "hits=" + found.hits.length);

// 混合旧格式（完整事务）与快写
await fresh.store.transaction((tx) => {
  const rec = { v: 2, id: "mem:legacy_1", ts: Date.now(), scope: "project", projectID: fresh.pid, kind: "fact", title: "旧格式", text: "旧格式 legacy 记录", tags: [], source: "test" };
  tx.set("mem:legacy_1", rec);
  tx.set("meta:facts:p:" + fresh.pid, ["mem:legacy_1"]);
  tx.set("meta:count:p:" + fresh.pid, 2);
});
const mixed = await openMemory({ projectDir, dataDir }).search("legacy", { limit: 5 });
check("旧格式 + 快写可共存", mixed.hits.length === 1 && /legacy/.test(mixed.hits[0].record.text), "hits=" + mixed.hits.length);

// 崩溃残留半行：下一次快写不受影响
appendFileSync(dataDir + "/memory.journal", '{"o":"u","k":"mem:bad",', "utf8");
await mem.addFast({ text: "半行之后的快写 777", kind: "note" });
const afterCrash = await openMemory({ projectDir, dataDir }).search("777", { limit: 5 });
check("半行残留后快写仍可读", afterCrash.hits.length === 1 && /777/.test(afterCrash.hits[0].record.text), "hits=" + afterCrash.hits.length);

// 8 进程 × 20 条并发快写
const procs = 8;
const per = 20;
const started = Date.now();
await Promise.all(
  Array.from({ length: procs }, (_, p) => {
    return new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [SELF, "worker", dataDir, projectDir, "w" + p, String(per)], { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (code) => (code === 0 ? resolve() : reject(new Error("worker " + p + " exit " + code + " " + err.slice(0, 400)))));
    });
  }),
);
const wall = Date.now() - started;
const after = openMemory({ projectDir, dataDir });
const st2 = await after.stats();
check(
  "8 进程并发快写零丢更新",
  st2.projectCount === procs * per + 3,
  "projectCount=" + st2.projectCount + " expected=" + (procs * per + 3) + " 用时=" + wall + "ms",
);
const listed = await after.list({ limit: 100 });
check("并发快写全部可见", listed.scanned >= procs * per, "scanned=" + listed.scanned);

console.log(fail === 0 ? "\nFAST WRITE OK" : "\nFAST WRITE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
