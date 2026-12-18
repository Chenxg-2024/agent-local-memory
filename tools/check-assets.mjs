// 1.5.0 资产台账校验入口。
// 用法：node tools/check-assets.mjs [docs/资产台账.md] [--json]
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { validateLedger } from "../engine/asset-ledger.mjs";
import { ledgerPathOf, repoRootOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const explicit = args.find((a) => !a.startsWith("--"));
const file = explicit || ledgerPathOf(W);
if (!existsSync(file)) {
  const root = repoRootOf(W);
  const isRepo = existsSync(join(root, "scripts", "install.ps1")) || existsSync(join(root, "AGENTS.md"));
  if (!explicit && !isRepo) {
    console.log("REPO-ONLY  当前目录是交付包/运行时，不是源码仓；请运行 node tools/selfcheck-package.mjs");
    process.exit(0);
  }
  console.error("资产台账不存在: " + file);
  process.exit(2);
}
const markdown = readFileSync(file, "utf8");
const r = validateLedger(markdown);
if (args.includes("--json")) {
  console.log(JSON.stringify({ file: basename(file), ok: r.ok, stats: r.stats, errors: r.errors }, null, 2));
} else {
  for (const e of r.errors) console.log("FAIL  " + e);
  console.log(r.ok ? "ASSETS OK" : "ASSETS FAIL(" + r.errors.length + ")");
}
process.exit(r.ok ? 0 : 1);
