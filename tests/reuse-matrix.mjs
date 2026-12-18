// 1.5.3：跨项目复用/触发矩阵。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shouldTrigger } from "../engine/decision-grill.mjs";
import { resolveLedgerProject } from "../engine/ledger.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-reuse-"));
try {
  check("显式 grill 全局可用", shouldTrigger("请 grill 这个方案").trigger === true, "");
  check("纯执行不触发", shouldTrigger("把文件复制到 docs").trigger === false, "");
  const noRoot = resolveLedgerProject(join(dir, "empty"));
  check("无项目根拒绝 ledger", noRoot.ok === false, noRoot.error);
  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "AGENTS.md"), "# AGENTS\n", "utf8");
  writeFileSync(join(proj, "progress.md"), "# progress\n", "utf8");
  const root = resolveLedgerProject(proj);
  check("有项目根可复用", root.ok === true && root.root.toLowerCase() === proj.toLowerCase(), JSON.stringify(root));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `REUSE MATRIX FAIL ${fail}` : "REUSE MATRIX OK");
process.exit(fail ? 1 : 0);
