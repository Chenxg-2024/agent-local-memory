// 1.5.3 安全批：P0/P1 不能经 add 直写；三问缺一拒绝。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDispatcher } from "../engine/mcp-core.mjs";
import { checkMemoryWrite } from "../engine/memory-gate.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const dir = mkdtempSync(join(tmpdir(), "am-p0-guard-"));
try {
  const gate = checkMemoryWrite({ text: "稳定事实", q1: true, q2: false, q3: true });
  check("三问缺 Q2 拒绝", gate.ok === false && gate.code === "MEMORY_GATE_Q", gate.code);
  const gateOk = checkMemoryWrite({ text: "本机默认端口是 8784", q1: true, q2: true, q3: true });
  check("三问全绿通过", gateOk.ok === true, gateOk.code);

  const d = createDispatcher({ projectDir: join(dir, "proj"), dataDir: join(dir, "data") });
  const r1 = await d.callTool("memory_add", { text: "稳定事实", q1: true, q2: true, q3: true, priority: 1 });
  check("MCP priority 1 拒绝", r1.isError === true && JSON.parse(r1.content[0].text).code === "MCP_PRIORITY", r1.content[0].text);
  d.syncAll();

  const cli = join(pkg, "engine", "cli.mjs");
  const run = spawnSync(process.execPath, [cli, "add", "--text", "稳定事实", "--priority", "0", "--data-dir", join(dir, "cli-data")], { encoding: "utf8" });
  check("CLI priority 0 拒绝", run.status === 1 && /只允许 P2–P4/.test(run.stdout + run.stderr), (run.stdout + run.stderr).trim().slice(0, 120));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `P0 GUARD FAIL ${fail}` : "P0 GUARD OK");
process.exit(fail ? 1 : 0);
