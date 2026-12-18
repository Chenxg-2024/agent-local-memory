// 1.5.0 progress 校验入口：15 列、五维、复核、统计、detail 汇总。
// 用法：node tools/check-progress-1.5.mjs [progress.md] [--json] [--template]
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { renderProgressTemplate, validateProgress, rollupDetail } from "../engine/progress-format.mjs";
import { progressPathOf, docsDirOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--")) || progressPathOf(W);
if (args.includes("--template")) {
  process.stdout.write(renderProgressTemplate(""));
  process.exit(0);
}
if (!existsSync(file)) {
  console.error("progress 文件不存在: " + file);
  process.exit(2);
}
const markdown = readFileSync(file, "utf8");
const r = validateProgress(markdown);
const docs = docsDirOf(W);
const details = [];
if (existsSync(docs)) {
  for (const name of readdirSync(docs)) {
    if (!/^progress-detail-.+\.md$/.test(name)) continue;
    details.push({ file: "docs/" + name, markdown: readFileSync(join(docs, name), "utf8") });
  }
}
const roll = details.length ? rollupDetail(markdown, details) : { ok: true, errors: [] };
const errors = [...r.errors, ...roll.errors];
if (args.includes("--json")) {
  console.log(JSON.stringify({ file: basename(file), ok: errors.length === 0, stats: r.stats, errors }, null, 2));
} else {
  for (const e of errors) console.log("FAIL  " + e);
  console.log(errors.length ? "PROGRESS 1.5 FAIL(" + errors.length + ")" : "PROGRESS 1.5 OK");
}
process.exit(errors.length ? 1 : 0);
