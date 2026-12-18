// purge / gc：默认 dry-run、按域清理、孤儿向量回收
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-pg-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-pg-proj-"));
const mem = openMemory({ projectDir, dataDir });

await mem.add({ text: "项目条目一", kind: "note" });
await mem.add({ text: "项目条目二", kind: "fact" });
await mem.add({ text: "全局条目一", kind: "note", scope: "global" });
await mem.add({ text: "全局事实一", kind: "fact", scope: "global" });

const before = await mem.stats();
check("初始 2 项目 + 2 全局", before.projectCount === 2 && before.globalCount === 2, JSON.stringify({ p: before.projectCount, g: before.globalCount }));

const dry = await mem.purge({ scope: "project" });
const afterDry = await mem.stats();
check("项目 purge 默认 dry-run", dry.dryRun === true && dry.removed === 2 && afterDry.projectCount === 2, JSON.stringify(dry));

const p = await mem.purge({ scope: "project", dryRun: false });
const afterP = await mem.stats();
check("项目 purge 真删", p.dryRun === false && p.removed === 2 && afterP.projectCount === 0 && afterP.globalCount === 2, JSON.stringify({ r: p, p: afterP.projectCount, g: afterP.globalCount }));

const g = await mem.purge({ scope: "global", dryRun: false });
const afterG = await mem.stats();
check("全局 purge 真删", g.removed === 2 && afterG.globalCount === 0, JSON.stringify({ r: g, g: afterG.globalCount }));

await mem.store.set("vec:mem:orphan-1", { v: 1, dim: 2, q: "AA==" });
await mem.store.set("vec:mem:orphan-2", { v: 1, dim: 2, q: "AA==" });
const gc = await mem.gc();
check("gc 清理孤儿向量", gc.removedVectors >= 2, JSON.stringify(gc));
check("gc 后孤儿向量不存在", !(await mem.store.get("vec:mem:orphan-1")), "");

mem.flush();
console.log(fail === 0 ? "\nPURGE OK" : "\nPURGE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);