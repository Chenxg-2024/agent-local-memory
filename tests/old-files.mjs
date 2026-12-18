// 1.5.3：旧文件治理（docs 无旧版本生效；history 有归档）。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootOf, isPackaged } from "../engine/project-paths.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
if (isPackaged(root)) {
  console.log("SKIP old-files 依赖源码仓 history/ 与 docs/（包内布局）");
  process.exit(77);
}
const repo = repoRootOf(root);
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const r = spawnSync(process.execPath, [join(root, "tests", "contract-consistency.mjs"), "--strict"], { encoding: "utf8", cwd: root });
check("contract --strict OK", r.status === 0 && r.stdout.includes("CONTRACT CONSISTENCY OK"), (r.stdout + r.stderr).slice(-160));
// 1.5.11：<1.5.6 原始版本/历史目录已清理，保留 >=1.5.6。
for (const rel of ["history/1.5.1", "history/1.5.0", "history/1.4.8", "history/1.5.2/20261209"]) {
  check("旧版本已清理 " + rel, !existsSync(join(repo, rel)));
}
for (const v of ["1.5.6", "1.5.7", "1.5.8", "1.5.9"]) {
  const hits = existsSync(join(repo, "history", "packages")) ? (await import("node:fs")).readdirSync(join(repo, "history", "packages")).filter((n) => n.startsWith("agent-local-memory-" + v + "-")) : [];
  check("保留 >=1.5.6 版本包 " + v, hits.length >= 1, hits.join(","));
}
check("清理清单存在", existsSync(join(repo, "docs", "1.5.11-旧版本清理清单.json")), "");
check("docs 无 1.5.1 生效交付", !existsSync(join(repo, "docs", "1.5.1-DELIVERY.md")));
console.log(fail ? `OLD FILES FAIL ${fail}` : "OLD FILES OK");
process.exit(fail ? 1 : 0);
