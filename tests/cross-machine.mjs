// 1.5.3：跨机/旧数据迁移（S8）与安装器覆盖。
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { migrateOldPriorities } from "../engine/migrate.mjs";
import { repoRootOf, scriptsDirOf } from "../engine/project-paths.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const repo = repoRootOf(root);
const scripts = scriptsDirOf(root);
const installPs = join(scripts, "install.ps1");
if (!existsSync(installPs)) {
  console.log("SKIP 安装器不存在（包内布局）");
  process.exit(77);
}
const dir = mkdtempSync(join(tmpdir(), "am-cross-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), deterministic: false, detectRoot: false });
  // 1.5.12 B 方案：add 已限制 0–6；旧 P7–P9 存量只能在 store 层模拟。
  await mem.store.transaction((tx) => {
    tx.set("mem:legacy_p8_cross", {
      id: "mem:legacy_p8_cross",
      title: "旧机器 P8 条目",
      text: "旧机器 P8 条目",
      kind: "note",
      scope: "project",
      projectID: "test",
      ts: Date.now(),
      priority: 8,
      tags: [],
    });
  });
  mem.store.refresh(true);
  const r = { id: "mem:legacy_p8_cross" };
  const m = await migrateOldPriorities(mem, { apply: true });
  check("跨机迁移 P8→P6", m.migrated === 1 && Number(mem.store.map.get(r.id).priority) === 6, JSON.stringify({ migrated: m.migrated }));
  check("迁移标记 archived", (mem.store.map.get(r.id).tags || []).includes("archived"), JSON.stringify(mem.store.map.get(r.id).tags));
  const ps = readFileSync(installPs, "utf8");
  check("安装器调用迁移", ps.includes("migrate-1.5.3"), "");
  check("迁移脚本存在", existsSync(join(here, "..", "tools", "migrate-1.5.3.mjs")), "");
  mem.flush();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `CROSS MACHINE FAIL ${fail}` : "CROSS MACHINE OK");
process.exit(fail ? 1 : 0);
