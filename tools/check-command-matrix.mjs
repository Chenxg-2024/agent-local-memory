// 1.5.3：命令/参数/文档一致性。检查 CLI 命令存在 + README 有用法。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findDoc } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = readFileSync(join(root, "engine", "cli.mjs"), "utf8");
const readmePath = findDoc(root, "README.md");
const docsReadmePath = readmePath;
const readme = [readmePath, docsReadmePath].filter((p) => existsSync(p)).map((p) => readFileSync(p, "utf8")).join("\n");
const commands = ["add", "remember", "p1-candidates", "capture", "verify", "cleanup", "grill", "distill", "ledger", "governance", "p0-bootstrap", "rollback"];
let fail = 0;
for (const c of commands) {
  const inCli = new RegExp('cmd === "' + c + '"').test(cli);
  const inReadme = new RegExp("memory\\s+" + c + "\\b").test(readme);
  const ok = inCli && inReadme;
  if (!ok) fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + c + (ok ? "" : "  :: cli=" + inCli + " readme=" + inReadme));
}
console.log(fail ? "COMMAND MATRIX FAIL(" + fail + ")" : "COMMAND MATRIX OK");
process.exit(fail ? 1 : 0);
