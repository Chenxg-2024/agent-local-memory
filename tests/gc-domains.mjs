// gc-domains：memory gc 的「域 N」必须是真实域数（此前恒为 0，输出无意义）。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-gc-data-"));
const proj = mkdtempSync(join(tmpdir(), "am-gc-p-"));
const mem = openMemory({ projectDir: proj, dataDir });
const now = Date.now();

await mem.add({ text: "gc 域统计：全局事实", kind: "fact", scope: "global" });
await mem.add({ text: "gc 域统计：本项目明细", kind: "note" });
await mem.store.transaction((tx) =>
  tx.set("mem:u_gcotherproject0001", {
    id: "mem:u_gcotherproject0001",
    title: "另一项目域样本",
    text: "gc 域统计：另一个项目域",
    kind: "fact",
    scope: "project",
    projectID: "p_other_gc_domain",
    ts: now,
  }),
);
mem.store.refresh(true);

const r = await mem.gc();
check("gc 报告真实域数（≥3：全局+本项目+他项目）", Number(r.domains) >= 3, JSON.stringify(r));
check("gc 条目数与载入一致", Number(r.records) >= 3, JSON.stringify(r));
console.log("GC DOMAINS " + (fail ? "FAIL(" + fail + ")" : "OK"));
process.exit(fail ? 1 : 0);
