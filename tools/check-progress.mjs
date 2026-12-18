// U-29 / 1.5.0：progress 结构校验（委托 engine/progress-format.mjs）。
// 15 列、五维、pass 条件、独立复核、统计、detail 汇总。
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateProgress, rollupDetail } from "../engine/progress-format.mjs";
import { progressPathOf, docsDirOf, repoRootOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = repoRootOf(W);
const isRepo = existsSync(join(ROOT, "scripts", "install.ps1")) || existsSync(join(ROOT, "AGENTS.md"));
if (!isRepo) {
  console.log("REPO-ONLY  当前目录是交付包/运行时，不是源码仓；请运行 node tools/selfcheck-package.mjs");
  process.exit(0);
}
const text = readFileSync(progressPathOf(W), "utf8");
const r = validateProgress(text);
const errors = [...r.errors];

const docs = docsDirOf(W);
if (existsSync(docs)) {
  const details = [];
  for (const name of readdirSync(docs)) {
    if (!/^progress-detail-.+\.md$/.test(name)) continue;
    details.push({ file: "docs/" + name, markdown: readFileSync(join(docs, name), "utf8") });
  }
  if (details.length) errors.push(...rollupDetail(text, details).errors);
}

// 1.5.9：pass/统计前强制文档/运行时一致性（清单存在时）
try {
  const { runConsistency } = await import("../engine/consistency.mjs");
  const c = runConsistency(W, {});
  if (!c.ok) {
    for (const x of c.failed || []) errors.push("一致性 " + x.name + "：期望 " + x.expected + "，实际 " + x.actual);
  }
} catch (err) {
  errors.push("一致性检查异常：" + String((err && err.message) || err));
}

if (errors.length) {
  for (const e of errors) console.log("FAIL  " + e);
  console.log("PROGRESS CHECK FAIL(" + errors.length + ")");
  process.exit(1);
}
console.log("PASS  15 列表头/列数/五维/pass/复核/统计  :: rows=" + r.stats.total + " pass=" + r.stats.pass);
console.log("PASS  detail 汇总  :: " + (existsSync(docs) ? "已检查" : "无 docs"));
console.log("PROGRESS CHECK OK");
process.exit(0);
