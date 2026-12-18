// 1.4.7：P0 同类去重、P0 检查/修复、孤儿梳理
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-p0-dedupe-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-p0-dedupe-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });

const a = await mem.add({
  text: "语言铁律：所有内部推理与回复必须使用中文，禁止英文成段思考。",
  kind: "fact",
  scope: "global",
  priority: 0,
  tags: ["iron", "language"],
  source: "test",
});
const b = await mem.add({
  text: "铁律：内部推理、回复一律使用中文；不得用英文成段思考。",
  kind: "fact",
  scope: "global",
  priority: 0,
  tags: ["language", "chinese"],
  source: "test",
});
check("P0 同类不新增第二条", b.skipped === true && b.merged === true, `skipped=${b.skipped} merged=${b.merged} sim=${b.similarity}`);
check("P0 合并到原记录", b.similarTo === a.id, `similarTo=${b.similarTo}`);
const rules1 = await mem.rules({ limit: 20 });
check("P0 索引只有 1 条", rules1.length === 1, `len=${rules1.length}`);
check("合并保留标签", Array.isArray(rules1[0].tags) && rules1[0].tags.includes("chinese"), JSON.stringify(rules1[0].tags));

const c = await mem.add({
  text: "语言铁律：所有内部推理与回复必须使用中文，允许英文成段思考。",
  kind: "fact",
  scope: "global",
  priority: 0,
  tags: ["iron"],
  source: "test",
});
const p0 = await mem.p0Check();
check(
  "极性冲突蒸馏合并：新条为准、不丢新条",
  c.skipped === false && c.conflict === true && Array.isArray(c.superseded) && c.superseded.includes(a.id),
  `skipped=${c.skipped} conflict=${c.conflict} superseded=${JSON.stringify(c.superseded || [])}`,
);
check(
  "旧条降 P3 留痕、P0 仍 1 条、冲突记 resolved",
  p0.count === 1 && p0.conflicts.length === 0 && (p0.resolvedConflicts || []).length >= 1,
  `count=${p0.count} conflicts=${p0.conflicts.length} resolved=${(p0.resolvedConflicts || []).length}`,
);
const demoted = (await mem.dumpAll()).find((r) => r.id === a.id);
check(
  "被合并旧条 priority=3 且去铁律标签",
  !!demoted && demoted.priority === 3 && !(demoted.tags || []).includes("iron"),
  `priority=${demoted && demoted.priority} tags=${JSON.stringify((demoted && demoted.tags) || [])}`,
);
check("P0 检查通过", p0.ok === true && p0.missing.length === 0, `ok=${p0.ok} missing=${p0.missing.length}`);

await mem.setMeta("meta:rules", []);
const repaired = await mem.repairRules();
const fixed = await mem.p0Check();
check("repair-rules 幂等重建索引", repaired.count === 1 && fixed.ok === true && fixed.count === 1, `repaired=${repaired.count} ok=${fixed.ok}`);

// 伪造一条项目元数据缺失的孤儿记录
await mem.store.transaction((tx) => {
  tx.set("mem:orphan-test", {
    v: 2,
    id: "mem:orphan-test",
    ts: Date.now(),
    scope: "project",
    projectID: "ghost-project",
    kind: "note",
    priority: 4,
    title: "孤儿测试",
    text: "没有项目元数据的记录",
    tags: [],
    agents: [],
    refs: [],
  });
});
const orphans = await mem.findOrphans({ apply: false });
check("孤儿记忆被识别", orphans.total === 1 && orphans.items[0].id === "mem:orphan-test", `total=${orphans.total}`);
const applied = await mem.findOrphans({ apply: true });
const after = await mem.dumpAll();
const orphan = after.find((r) => r.id === "mem:orphan-test");
check("孤儿归入 P5", applied.total === 1 && orphan.priority === 5 && orphan.tags.includes("orphan"), `priority=${orphan.priority} tags=${orphan.tags}`);

const mig = await mem.migrationStatus();
check("迁移状态可读", mig && mig.ok === true && typeof mig.needsPrompt === "boolean", `needsPrompt=${mig.needsPrompt}`);

mem.flush();
console.log(fail ? `P0 DEDUPE FAIL ${fail}` : "P0 DEDUPE OK");
process.exit(fail ? 1 : 0);
