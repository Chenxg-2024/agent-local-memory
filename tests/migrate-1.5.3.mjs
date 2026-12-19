// 1.5.12：旧 P7–P9 → P6（legacy-low/archived），合法 P6 不迁；dry-run/apply。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { migrateOldPriorities } from "../engine/migrate.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-migrate-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  // 1.5.12 B 方案：add 已限制 0–6；旧 P7–P9 存量只能在 store 层模拟（模拟旧库已有高优先级记录）。
  await mem.store.transaction((tx) => {
    tx.set("mem:legal_p6_0001", {
      id: "mem:legal_p6_0001",
      title: "legal p6",
      text: "合法 P6 层级记录（不是旧 P7–P9，不应被迁移标记）",
      kind: "note",
      scope: "project",
      projectID: "test",
      ts: Date.now(),
      priority: 6,
      tags: ["p6"],
    });
    tx.set("mem:legacy_p8_0001", {
      id: "mem:legacy_p8_0001",
      title: "legacy",
      text: "旧低优先条目",
      kind: "note",
      scope: "project",
      projectID: "test",
      ts: Date.now(),
      priority: 8,
      tags: [],
    });
  });
  mem.store.refresh(true);
  const r = { id: "mem:legacy_p8_0001" };
  const dry = await migrateOldPriorities(mem, { apply: false });
  check("dry-run 列出 1 条", dry.dryRun === true && dry.total >= 1, JSON.stringify({ total: dry.total }));
  const apply = await migrateOldPriorities(mem, { apply: true });
  check("apply 迁移 1 条", apply.migrated >= 1, JSON.stringify({ migrated: apply.migrated }));
  const rec = mem.store.map.get(r.id);
  check("迁移后 priority=6", Number(rec && rec.priority) === 6, String(rec && rec.priority));
  check("迁移后标 legacy-low", rec && (rec.tags || []).includes("legacy-low"), JSON.stringify(rec && rec.tags));
  const legal = mem.store.map.get("mem:legal_p6_0001");
  check("合法 P6 不被迁移误标 legacy-low（只迁旧 P7–P9）", !!legal && Number(legal.priority) === 6 && !(legal.tags || []).includes("legacy-low") && !(legal.tags || []).includes("archived"), JSON.stringify({ total: dry.total, legal: legal || "missing", keys: [...mem.store.map.keys()].filter((k) => k.startsWith("mem:")).slice(0, 6) }));
  mem.flush();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `MIGRATE 1.5.3 FAIL ${fail}` : "MIGRATE 1.5.3 OK");
process.exit(fail ? 1 : 0);
