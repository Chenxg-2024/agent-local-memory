// 1.5.3：安装/文件一致性。清单 dirs/files 覆盖新文件；源码路径存在。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const manifest = JSON.parse(readFileSync(join(root, "tools", "install-manifest.json"), "utf8"));
const dirs = new Set(manifest.dirs || []);
const files = new Set(manifest.files || []);
const required = [
  "engine/capture.mjs",
  "engine/autodistill.mjs",
  "engine/decision-grill.mjs",
  "engine/remember.mjs",
  "engine/p1-candidates.mjs",
  "engine/habit-skill.mjs",
  "engine/migrate.mjs",
  "tools/migrate-1.5.3.mjs",
  "tools/check-command-matrix.mjs",
  "tools/check-install-matrix.mjs",
  "tests/mcp-gate.mjs",
  "tests/import-gate.mjs",
  "tests/coldread-model-switch.mjs",
];
let fail = 0;
for (const rel of required) {
  const exists = existsSync(join(root, rel));
  const top = rel.split("/")[0];
  const covered = dirs.has(top) || files.has(rel);
  const ok = exists && covered;
  if (!ok) fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + rel + (ok ? "" : "  :: exists=" + exists + " covered=" + covered));
}
console.log(fail ? "INSTALL MATRIX FAIL(" + fail + ")" : "INSTALL MATRIX OK");
process.exit(fail ? 1 : 0);
