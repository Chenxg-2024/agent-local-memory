// 1.5.1 progress 生成器：标题带版本号、基线 7 字段、15 列表头、不代填 pass。
// 运行：node tests/progress-generator.mjs
import { renderProgressTemplate, PROGRESS_HEADER } from "../engine/progress-format.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const md = renderProgressTemplate("demo", {
  version: "1.5.1",
  baselineFile: "docs/BLUEPRINT.md",
  baselineHash: "sha256:" + "a".repeat(64),
});
check("标题带项目与版本", md.includes("# demo 1.5.1 任务分解总表（V7 · 分类管理 + 子主题合并 + 15 列）"));
check("基线含版本字段", md.includes("- 版本：1.5.1"));
check("基线含依据文件名", md.includes("- 基线依据：docs/BLUEPRINT.md"));
check("基线含哈希", /- 基线哈希：sha256:[0-9a-f]{64}/.test(md));
check("含 15 列表头", md.includes(PROGRESS_HEADER));
check("空模板不代填 pass", !/\|\s*pass\s*\|/.test(md));
check("空模板无 x", !/\|\s*x\s*\|/i.test(md));

const legacy = renderProgressTemplate("demo");
check("默认旧模板仍兼容", legacy.includes("# 任务分解总表（V7 · 分类管理 + 子主题合并 + 15 列）"));

console.log(fail ? "PROGRESS GENERATOR FAIL(" + fail + ")" : "PROGRESS GENERATOR OK");
process.exit(fail ? 1 : 0);
