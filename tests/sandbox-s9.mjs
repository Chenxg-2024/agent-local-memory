// 1.5.3：S9 安装失败边界（静态 + 迁移 dry-run 不写）。
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootOf, scriptsDirOf } from "../engine/project-paths.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const repo = repoRootOf(root);
const scripts = scriptsDirOf(root);
const installPs = join(scripts, "install.ps1");
if (!existsSync(installPs)) {
  console.log("SKIP 安装器不存在（包内布局）");
  process.exit(77);
}
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const ps = readFileSync(installPs, "utf8");
check("安装器有运行时备份", /runtime\.json\.bak/.test(ps), "");
check("安装器迁移失败不阻断", /旧 P6–P9 迁移失败/.test(ps) && /Write-Warn/.test(ps), "");
check("安装器有回滚提示", /rollback|回滚/.test(ps), "");
const dry = spawnSync(process.execPath, [join(root, "tools", "migrate-1.5.3.mjs"), "--data-dir", join(root, ".test-sandbox", "s9-data")], { encoding: "utf8" });
let ok = false;
try { const j = JSON.parse(dry.stdout.slice(dry.stdout.indexOf("{"))); ok = j.dryRun === true; } catch {}
check("迁移 dry-run 不写", ok, (dry.stdout || dry.stderr).slice(0, 120));
console.log(fail ? `SANDBOX S9 FAIL ${fail}` : "SANDBOX S9 OK");
process.exit(fail ? 1 : 0);
