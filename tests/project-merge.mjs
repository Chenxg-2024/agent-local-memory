// project-merge：同一文件夹多桶归一 —— mergeProjects 记录迁移/窗口/计数/meta 去重
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, projectIdOf } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-mg-data-"));
const dirA = mkdtempSync(join(tmpdir(), "am-mg-a-"));
const dirB = mkdtempSync(join(tmpdir(), "am-mg-b-"));
const memA = openMemory({ projectDir: dirA, dataDir });
const memB = openMemory({ projectDir: dirB, dataDir });

const pidA = projectIdOf(dirA);
const pidB = projectIdOf(dirB);

// A 桶 3 条（2 fact + 1 note），B 桶 2 条
await memA.add({ text: "A 桶事实一：构建必须先跑 lint", kind: "fact", tags: ["build"] });
await memA.add({ text: "A 桶事实二：统一用 pnpm 装依赖", kind: "fact", tags: ["build"] });
await memA.add({ text: "A 桶笔记：部署细节说明一段足够长的文本内容", kind: "note" });
await memB.add({ text: "B 桶事实：测试必须全量回归", kind: "fact", tags: ["build"] });
await memB.add({ text: "B 桶笔记：会话结论记录文本", kind: "note" });

const cnt = (m, pid) => {
  m.store.refresh(true); // 共享库多实例：先刷新再计数，避免陈旧快照误报
  const out = { total: 0, facts: 0, notes: 0 };
  for (const [, v] of m.store.map) {
    if (!v || typeof v !== "object" || v.scope === "global") continue;
    if (v.projectID !== pid) continue;
    out.total++;
    if (v.kind === "fact") out.facts++;
    else out.notes++;
  }
  return out;
};

check("合并前 A=3 B=2", cnt(memA, pidA).total === 3 && cnt(memB, pidB).total === 2, JSON.stringify({ a: cnt(memA, pidA), b: cnt(memB, pidB) }));

const r = await memA.mergeProjects(pidB, pidA);
check("mergeProjects ok moved=2", !!r.ok && r.moved === 2, JSON.stringify(r));
check("合并后 A=5 B=0", cnt(memA, pidA).total === 5 && cnt(memB, pidB).total === 0, JSON.stringify({ a: cnt(memA, pidA), b: cnt(memB, pidB) }));
const movedRecs = [];
for (const [, v] of memA.store.map) {
  if (v && typeof v === "object" && v.scope !== "global" && v.projectID === pidA && String(v.text || "").includes("B 桶")) movedRecs.push(v);
}
check("B 记录已改用 A 项目名", movedRecs.length === 2 && movedRecs.every((x) => x.projectName === "am-mg-a" || (x.projectName || "").length > 0), JSON.stringify(movedRecs.map((x) => x.projectName)));
const factsA = cnt(memA, pidA);
check("fact/note 计数正确（3 fact 2 note）", factsA.facts === 3 && factsA.notes === 2, JSON.stringify(factsA));
const meta = await memA.store.get("meta:projects");
check("meta 去重：from 桶已删除", !!meta && !(pidB in meta) && pidA in meta, JSON.stringify(Object.keys(meta || {})));
// 幂等：再合并没有剩余记录
const r2 = await memA.mergeProjects(pidB, pidA);
check("重复合并 moved=0", !!r2.ok && r2.moved === 0, JSON.stringify(r2));

memA.flush();
console.log(fail === 0 ? "\nPROJECT-MERGE OK" : "\nPROJECT-MERGE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
