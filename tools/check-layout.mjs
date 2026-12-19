// 1.5.0：项目根目录检查工具。默认检查当前仓库；迁移完成前会失败（预期）。
// 交付包/运行时没有源码仓三件套，自动输出 REPO-ONLY 并放行；显式传项目目录时严格检查。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateLayout } from "../engine/project-layout.mjs";
import { repoRootOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const explicit = args.find((a) => !a.startsWith("--"));
const root = explicit || repoRootOf(W);
const isRepo = existsSync(join(root, "scripts", "install.ps1")) || existsSync(join(root, "AGENTS.md"));
if (!explicit && !isRepo) {
  console.log("REPO-ONLY  当前目录是交付包/运行时，不是源码仓；请运行 node tools/selfcheck-package.mjs");
  process.exit(0);
}
const r = validateLayout(root);
for (const e of r.errors) console.log("FAIL  " + e);
if (r.ok) console.log("PROJECT LAYOUT OK");
else console.log("PROJECT LAYOUT FAIL(" + r.errors.length + ")");
process.exit(r.ok ? 0 : 1);
