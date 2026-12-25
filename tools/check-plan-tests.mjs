// 校验 BLUEPRINT 的 T 矩阵是否覆盖 tests/run-all.mjs 的全部本地测试。
// 1.5.0：包在 programfiles/agent-memory-cross，BLUEPRINT 在仓库 docs/。
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findDoc } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const runAll = readFileSync(join(W, "tests", "run-all.mjs"), "utf8");
const block = runAll.match(/const LOCAL = \[([\s\S]*?)\];/);
if (!block) {
  console.error("找不到 LOCAL 列表");
  process.exit(1);
}
const names = [...block[1].matchAll(/"([a-z0-9.-]+)"/g)].map((m) => m[1]);
const plan = findDoc(W, "BLUEPRINT.md");
if (!existsSync(plan)) {
  console.error("找不到 BLUEPRINT.md: " + plan);
  process.exit(1);
}
const text = readFileSync(plan, "utf8");
const missing = names.filter((n) => !text.includes("| " + n + " |"));
const rows = (text.match(/^\| T\d+ \|/gm) || []).length;
console.log(`${plan}\n  tests=${names.length} rows=${rows} missing=${missing.length ? missing.join(",") : "none"}`);
if (missing.length || rows < names.length) process.exit(1);
console.log("BLUEPRINT TEST MATRIX OK");
