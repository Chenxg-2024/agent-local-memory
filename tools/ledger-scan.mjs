// 1.5.2：台账差异扫描（不自动写账）。输出 missing/ghost；--apply 只打印待登记清单。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { auditCoverage, readGovernanceConfig } from "../engine/governance.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const args = process.argv.slice(2);
const flag = (n) => args.includes("--" + n);
const val = (n, d) => {
  const i = args.indexOf("--" + n);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const project = val("project", process.cwd());
const r = auditCoverage({ project });
const cfg = readGovernanceConfig(project);
const out = {
  project,
  config: cfg,
  files: r.files,
  missing: r.missing,
  ghosts: r.ghosts,
  moved: [],
  duplicate: [],
};
if (flag("json")) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log("项目: " + project);
  console.log("文件: " + r.files + " 已登记: " + r.registered + " bundle: " + r.bundles);
  console.log("漏登: " + r.missing.length);
  for (const m of r.missing) console.log("  MISS " + m);
  console.log("幽灵: " + r.ghosts.length);
  for (const g of r.ghosts) console.log("  GHOST " + g);
  if (flag("apply")) {
    console.log("待登记清单（不自动写账）:");
    for (const m of r.missing) console.log("  " + m);
  }
}
process.exit(r.ok ? 0 : 1);
