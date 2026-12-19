// p0-reconcile：同题 P0 冲突（写入期相似度不够、未被拦截）也必须由 repairRules 蒸馏合并。
// 用户裁定方向：同域保留最新一条为 P0，其余降 P3 留痕、去铁律标签，冲突记 resolved。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-p0r-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-p0r-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });
const now = Date.now();
const oldId = "mem:u_p0reconileold0001";
const newId = "mem:u_p0reconilenew0002";

async function seed() {
  await mem.store.transaction((tx) => {
    tx.set(oldId, { id: oldId, title: "语言铁律", text: "所有回复必须使用中文。", kind: "fact", scope: "global", projectID: "*", priority: 0, tags: ["iron"], ts: now - 1000 });
    tx.set(newId, { id: newId, title: "语言铁律", text: "所有回复必须使用英文。", kind: "fact", scope: "global", projectID: "*", priority: 0, tags: ["iron"], ts: now });
  });
  mem.store.refresh(true);
}

await seed();
const before = await mem.p0Check();
check("整流前同题两条 P0 并存（旧机制检测不到）", before.count === 2, `count=${before.count} ids=${JSON.stringify(before.ids)}`);

const dry = await mem.reconcileRules({ dryRun: true });
const afterDry = await mem.p0Check();
check("dry-run 给出合并计划且不改数据", dry.groups === 1 && afterDry.count === 2, `groups=${dry.groups} count=${afterDry.count}`);

const fixed = await mem.repairRules();
const after = await mem.p0Check();
check("整流后只保留最新一条 P0", after.count === 1 && after.ids.includes(newId) && !after.ids.includes(oldId), `ids=${JSON.stringify(after.ids)}`);
const demoted = (await mem.dumpAll()).find((r) => r.id === oldId);
check(
  "旧条降 P3、去铁律标签、留痕指向赢家",
  !!demoted && demoted.priority === 3 && (demoted.tags || []).includes("p0-superseded") && !(demoted.tags || []).includes("iron") && demoted.supersededBy === newId,
  `priority=${demoted && demoted.priority} tags=${JSON.stringify((demoted && demoted.tags) || [])} by=${demoted && demoted.supersededBy}`,
);
check("冲突日志记 resolved、未决为空", after.conflicts.length === 0 && (after.resolvedConflicts || []).length >= 1, `conflicts=${after.conflicts.length} resolved=${(after.resolvedConflicts || []).length}`);
check("repairRules 返回整流统计", fixed.reconciled && fixed.reconciled.groups === 1 && fixed.reconciled.demoted === 1, JSON.stringify(fixed.reconciled));

console.log(fail ? "P0 RECONCILE FAIL(" + fail + ")" : "P0 RECONCILE OK");
process.exit(fail ? 1 : 0);
