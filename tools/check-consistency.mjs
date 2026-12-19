// 1.4.7 一致性核对：包根 / 包内嵌套插件 / 已安装运行时 / 版本 / 关键脚本。
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../engine/version.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const installed = join(homedir(), ".config", "opencode", "plugins", "agent-local-memory");
const nested = join(pkg, "plugins", "agent-local-memory", "local-memory.ts");

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const has = (p) => existsSync(p);

const files = [
  "local-memory.ts",
  "engine/cli.mjs",
  "engine/gui-server.mjs",
  "engine/memory-engine.mjs",
  "engine/audit.mjs",
  "engine/health.mjs",
  "engine/shard.mjs",
  "gui/app.js",
  "engine/hook-launcher.mjs",
  "engine/hook-bridge.mjs",
  "install.ps1",
  "install.sh",
  "memory.cmd",
  "memory.sh",
  "start-gui.cmd",
  "start-gui.sh",
  "README.md",
  "PLAN.md",
  "CHANGELOG.md",
  "1.4.8-ACCEPTANCE.md",
  "skills/agent-local-memory-journal/SKILL.md",
  "tests/p0-dedupe.mjs",
  "tests/recall-lengths.mjs",
  "tests/plugin-source-p0.mjs",
  "tests/audit-log.mjs",
  "tools/add-prompt-hook.mjs",
];

for (const rel of files) {
  const a = join(pkg, rel);
  const b = join(installed, rel);
  if (!has(a)) { check("包内存在 " + rel, false); continue; }
  if (!has(b)) { check("已安装存在 " + rel, false); continue; }
  check("包=安装 " + rel, sha(a) === sha(b), sha(a).slice(0, 10));
}

if (has(nested)) {
  check("嵌套插件=包根 local-memory.ts", sha(nested) === sha(join(pkg, "local-memory.ts")), sha(nested).slice(0, 10));
} else {
  console.log("SKIP 包内无 plugins 嵌套副本（已清理重复入口）");
}
check("安装插件=包根 local-memory.ts", has(join(installed, "local-memory.ts")) && sha(join(installed, "local-memory.ts")) === sha(join(pkg, "local-memory.ts")), has(join(installed, "local-memory.ts")) ? sha(join(installed, "local-memory.ts")).slice(0, 10) : "missing");

const meta = JSON.parse(readFileSync(join(pkg, "project-meta.json"), "utf8"));
const pj = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
check("版本 project-meta/package/engine 一致", meta.version === pj.version && pj.version === VERSION, `${meta.version}/${pj.version}/${VERSION}`);

const pluginText = readFileSync(join(pkg, "local-memory.ts"), "utf8");
// 1.4.7 三轮：注入只走 system 通道（applySystemBlock 追加），不再 unshift/prepend。
check(
  "插件含 P0 system 注入",
  pluginText.includes("[agent-memory-p0-rules]") &&
    pluginText.includes("applySystemBlock(event.system, marker, ruleText)"),
);
check("插件含 P0 预算扣除", pluginText.includes("historyBudget"));
check("插件含历史去重/噪声过滤", pluginText.includes("seenThemes") && pluginText.includes("local-memory\\s+v?1"));

const installer = readFileSync(join(pkg, "install.ps1"), "utf8");
check("安装器优先根插件", installer.includes("if ($pluginSrc -eq $Pkg)"));
check("安装器硬校验 P0 代码", installer.includes("OpenCode P0 注入代码已安装"));

console.log(fail ? `CONSISTENCY FAIL ${fail}` : "CONSISTENCY OK");
process.exit(fail ? 1 : 0);
