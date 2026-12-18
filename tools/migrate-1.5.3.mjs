// 1.5.3：旧 P6–P9 迁移到 P6（legacy-low/archived）；dry-run 默认。
import { openMemory } from "../engine/memory-engine.mjs";
import { migrateOldPriorities } from "../engine/migrate.mjs";
import { join } from "node:path";
import { homedir } from "node:os";

function arg(name, def = "") {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const dryRun = !process.argv.includes("--apply");
const dataDir = arg("data-dir", join(homedir(), ".agent-memory"));
const mem = openMemory({ projectDir: process.cwd(), dataDir, detectRoot: false });
const r = await migrateOldPriorities(mem, { apply: !dryRun });
if (!dryRun) mem.flush();
console.log(JSON.stringify({ ...r, dataDir }, null, 2));
process.exit(0);
