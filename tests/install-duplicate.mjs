import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../docs/PLAN.md", import.meta.url)) && !__pubExists(new URL("../PLAN.md", import.meta.url))) {
  console.log("SKIP install-duplicate 依赖内部治理文档（PLAN/REVIEW，公开源码仓未分发）");
  process.exit(77);
}
// 真实重复入口安装验收：临时 HomeRoot 放旧 agent-local-memory 入口，安装器必须移入 plugins-disabled。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const installDir = scriptsDirOf(root);
const home = mkdtempSync(join(tmpdir(), "am-dup-home-"));
const loomy = mkdtempSync(join(tmpdir(), "am-dup-loomy-"));
const plugins = join(home, ".config", "opencode", "plugins");
for (const name of ["agent-local-memory-1.2.2", "agent-memory-old"]) {
  const d = join(plugins, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "local-memory.ts"), "// old plugin without P0\n", "utf8");
}

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

const args = [
  "-NoProfile",
  "-ExecutionPolicy", "Bypass",
  "-Command",
  `& (Get-ChildItem '${installDir.replace(/'/g, "''")}' -Filter 'install*.ps1').FullName -HomeRoot '${home}' -LoomyRoot '${loomy}' -Target opencode -Yes -NoElevate -NoGuiRestart -NoLog -AllowRunningHost`,
];
const r = spawnSync("powershell", args, { encoding: "utf8", timeout: 300000 });
const out = String(r.stdout || "") + String(r.stderr || "");

check("安装器退出码 0", r.status === 0, "code=" + r.status);
if (r.status !== 0) console.log(String(out).slice(-3000));
check("重复旧入口已移走", !existsSync(join(plugins, "agent-local-memory-1.2.2")) && !existsSync(join(plugins, "agent-memory-old")));
const remaining = existsSync(plugins)
  ? readdirSync(plugins).filter((n) => existsSync(join(plugins, n, "local-memory.ts")))
  : [];
check("插件入口只剩一个", remaining.length === 1, remaining.join(","));
const installed = join(plugins, "agent-local-memory", "local-memory.ts");
check("安装入口含 P0 代码", existsSync(installed) && readFileSync(installed, "utf8").includes("P0 铁律注入 system"));
check("新装写入自动闸门 pending 标记（R1）", existsSync(join(home, ".agent-memory", "node-auto-gate-pending.json")), join(home, ".agent-memory", "node-auto-gate-pending.json"));
const disabled = join(home, ".config", "opencode", "plugins-disabled");
check("重复入口进入 plugins-disabled", existsSync(disabled) && readdirSync(disabled).length >= 2, existsSync(disabled) ? readdirSync(disabled).join(",") : "missing");

console.log(fail ? `INSTALL DUPLICATE FAIL ${fail}` : "INSTALL DUPLICATE OK");
process.exit(fail ? 1 : 0);
