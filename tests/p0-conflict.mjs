// 1.5.1 P0 冲突治理：L0 保护、极性冲突候选、同义合并。
// 运行：node tests/p0-conflict.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-p0c-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-p0c-proj-"));
const mem = openMemory({ projectDir, dataDir });

const l0 = await mem.add({
  text: "决策：必须使用中文回复。",
  kind: "fact",
  priority: 0,
  source: "user-original",
  tags: ["iron", "p0", "pinned"],
});
check("L0 写入成功", l0.skipped === false && !!l0.id, JSON.stringify(l0));

const challenger = await mem.add({
  text: "决策：禁止使用中文回复。",
  kind: "fact",
  priority: 0,
  source: "ladder",
  tags: ["iron", "p0"],
});
check("冲突新条降为 P3 候选", Number(challenger.record && challenger.record.priority) === 3, JSON.stringify(challenger.record && challenger.record.priority));
check(
  "冲突新条带 p0-conflict-candidate",
  Array.isArray(challenger.record && challenger.record.tags) &&
    challenger.record.tags.includes("p0-conflict-candidate"),
  JSON.stringify(challenger.record && challenger.record.tags),
);

const all = await mem.dumpAll();
const old = all.find((r) => r.id === l0.id);
check("L0 优先级仍为 0", Number(old && old.priority) === 0, JSON.stringify(old && old.priority));

const conflicts = (await mem.store.get("meta:rule:conflicts")) || [];
check(
  "冲突日志记录 protected",
  conflicts.some((c) => Array.isArray(c.protected) && c.protected.includes(l0.id)),
  JSON.stringify(conflicts.slice(-2)),
);

const a = await mem.add({
  text: "规则：统一使用 pnpm 安装依赖。",
  kind: "fact",
  priority: 0,
  source: "user-original",
  tags: ["iron", "p0", "pinned"],
});
const b = await mem.add({
  text: "规则：统一使用 pnpm 安装依赖！",
  kind: "fact",
  priority: 0,
  source: "user-original",
  tags: ["iron", "p0", "pinned"],
});
check("同义 P0 合并不新增", b.skipped === true && b.merged === true, JSON.stringify(b));

console.log(fail ? "P0 CONFLICT FAIL(" + fail + ")" : "P0 CONFLICT OK");
process.exit(fail ? 1 : 0);
