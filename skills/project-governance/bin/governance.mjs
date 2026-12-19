// 1.5.2：skill 薄启动器。解析 runtime.json，spawn engine/cli.mjs governance。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";

const home = homedir();
const pointers = [
  join(home, ".config", "agent-local-memory", "runtime.json"),
  join(home, ".agent-memory", "runtime.json"),
];
let runtime = "";
for (const p of pointers) {
  try {
    const j = JSON.parse(readFileSync(p, "utf8"));
    if (j && j.path) {
      runtime = String(j.path);
      break;
    }
  } catch {}
}
if (!runtime || !existsSync(join(runtime, "engine", "cli.mjs"))) {
  console.error("未找到 agent-memory 运行时；请先安装插件（install.ps1）。");
  process.exit(2);
}
const r = spawnSync(process.execPath, [join(runtime, "engine", "cli.mjs"), "governance", ...process.argv.slice(2)], {
  stdio: "inherit",
});
process.exit(typeof r.status === "number" ? r.status : 1);
