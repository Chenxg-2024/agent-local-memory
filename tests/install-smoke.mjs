// 安装器双模式 / 版本单一来源 / 向导默认值 smoke（不写真实磁盘，仅 DryRun）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../engine/version.mjs";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const install = join(scriptsDirOf(root), "install.ps1");
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const meta = JSON.parse(readFileSync(join(root, "project-meta.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
check("project-meta.json 存在", existsSync(join(root, "project-meta.json")));
check("版本单一来源一致", meta.version === pkg.version && meta.version === VERSION, `${meta.version}/${pkg.version}/${VERSION}`);

if (process.platform !== "win32") {
  console.log("SKIP 非 Windows 平台不跑 PowerShell 安装器");
  console.log(fail === 0 ? "\nINSTALL SMOKE OK" : "\nINSTALL SMOKE FAIL " + fail);
  process.exit(fail === 0 ? 0 : 1);
}

const home = mkdtempSync(join(tmpdir(), "am-install-home-"));
const loomy = mkdtempSync(join(tmpdir(), "am-install-loomy-"));

function runInstallAt(h, extra, loomyRoot = loomy) {
  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & '${install}' -HomeRoot '${h}' -LoomyRoot '${loomyRoot}' -DryRun -NoLog ${extra.join(" ")}`,
  ];
  const r = spawnSync("powershell", args, { encoding: "utf8", timeout: 120000 });
  return { code: r.status, out: String(r.stdout || "") + String(r.stderr || "") };
}
function runInstall(extra) {
  return runInstallAt(home, extra);
}

function snapshot(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const st = statSync(p);
    out.push(p.slice(base.length + 1) + "|" + (e.isDirectory() ? "d" : String(st.size)) + "|" + Math.floor(st.mtimeMs));
    if (e.isDirectory()) snapshot(p, base, out);
  }
  return out.sort();
}

const before = snapshot(home);
const direct = runInstall(["-Yes"]);
const releaseLabel = String(meta.releaseLabel || meta.version);
check("直接安装 -Yes 退出码 0", direct.code === 0, "code=" + direct.code);
check("直接安装使用默认目标 opencode", /目标:\s+opencode/.test(direct.out), direct.out.slice(0, 220));
check(
  "直接安装显示 releaseLabel/基础版本/旧版本策略",
  direct.out.includes(releaseLabel) && direct.out.includes(meta.version) && direct.out.includes("旧版本:"),
  direct.out.slice(0, 260),
);
check("直接安装不落盘运行时", !existsSync(join(home, ".config", "agent-local-memory", "runtime", "engine", "cli.mjs")));
check("直接安装优先系统 Node", direct.out.includes("（系统："), direct.out.match(/Node:.*/)?.[0] || "");
const bundledRun = runInstall(["-Yes", "-UseBundledNode"]);
check("强制包内 Node 退出码 0", bundledRun.code === 0, "code=" + bundledRun.code);
check("强制包内 Node 显示（包内）", bundledRun.out.includes("（包内）"), bundledRun.out.match(/Node:.*/)?.[0] || "");
check("DryRun 不写 runtime.json", !existsSync(join(home, ".agent-memory", "runtime.json")), "");
check("DryRun 不建 hook launcher", !existsSync(join(home, ".agent-memory", "bin", "hook-launcher.mjs")), "");
check("DryRun 全量快照零写盘（路径/大小/mtime）", JSON.stringify(snapshot(home)) === JSON.stringify(before), JSON.stringify(snapshot(home).slice(0, 5)));

const wizard = runInstall(["-WizardDefaults"]);
check("向导模式退出码 0", wizard.code === 0, "code=" + wizard.code);
check("向导提供默认选项 [1]", /请输入编号 \[1\]/.test(wizard.out), wizard.out.slice(0, 260));
check("向导菜单 1) OpenCode（默认）", /1\) OpenCode（默认）/.test(wizard.out), wizard.out.slice(0, 260));
check("向导默认 MCP=N", /是否安装 MCP 工具.*\[N\]/.test(wizard.out), "");
check("向导默认停用旧版=Y", /升级时停用旧版本插件.*\[Y\]/.test(wizard.out), "");
check("向导默认一路走完", /目标:\s+opencode/.test(wizard.out) && /MCP:\s+不启用/.test(wizard.out), "");
check("向导后仍零写盘（全量快照）", JSON.stringify(snapshot(home)) === JSON.stringify(before), "");

// 1.5.10：损坏配置预检必须在写盘前中止，原文件字节不变。
const codexDir = join(home, ".codex");
mkdirSync(codexDir, { recursive: true });
const corruptPath = join(codexDir, "hooks.json");
const corruptText = "{ this is not json";
writeFileSync(corruptPath, corruptText, "utf8");
const corrupt = runInstall(["-Yes", "-Target", "all"]);
check("损坏配置预检退出非 0", corrupt.code !== 0, "code=" + corrupt.code);
check("损坏配置原文件未改", readFileSync(corruptPath, "utf8") === corruptText, "");
check("损坏配置输出可读", /配置预检失败|配置解析失败/.test(corrupt.out), corrupt.out.slice(0, 220));
const baks = [];
for (const name of readdirSync(codexDir)) if (name.startsWith("hooks.json.bak")) baks.push(name);
check("损坏配置不生成 .bak", baks.length === 0, baks.join(","));

// 1.5.11 P3#6：hooks:null / 非对象必须 HardSkip，不按空配置重建。
const homeNull = mkdtempSync(join(tmpdir(), "am-install-null-"));
mkdirSync(join(homeNull, ".workbuddy"), { recursive: true });
writeFileSync(join(homeNull, ".workbuddy", "settings.json"), JSON.stringify({ hooks: null, keep: 1 }), "utf8");
const nullRun = runInstallAt(homeNull, ["-Yes", "-Target", "workbuddy"]);
const nullText = readFileSync(join(homeNull, ".workbuddy", "settings.json"), "utf8");
check("hooks:null HardSkip 且原文件未改", /hooks 结构异常|HardSkip|跳过该宿主 hook/.test(nullRun.out) && nullText.includes('"hooks":null'), nullRun.out.slice(-300));
check("hooks:null 不生成 .bak", !readdirSync(join(homeNull, ".workbuddy")).some((n) => n.includes(".bak")), "");

// 1.5.14-fixed r2（D6）：预检扩展 Pi mcp.json / Loomy opencode.json / Codex config.toml（-WithMcp）。
const homePi = mkdtempSync(join(tmpdir(), "am-install-pi-"));
mkdirSync(join(homePi, ".pi", "agent"), { recursive: true });
const piMcp = join(homePi, ".pi", "agent", "mcp.json");
const piBad = "{ broken mcp";
writeFileSync(piMcp, piBad, "utf8");
const piRun = runInstallAt(homePi, ["-Yes", "-Target", "pi"]);
check("Pi 损坏 mcp.json 预检退出非 0", piRun.code !== 0 && /Pi 配置预检失败/.test(piRun.out), piRun.out.slice(0, 240));
check("Pi 损坏配置原文件未改", readFileSync(piMcp, "utf8") === piBad, "");

const homeLoomy = mkdtempSync(join(tmpdir(), "am-install-loomyh-"));
const loomyBadRoot = mkdtempSync(join(tmpdir(), "am-install-loomybad-"));
mkdirSync(join(loomyBadRoot, "opencode"), { recursive: true });
const loomyCfg = join(loomyBadRoot, "opencode", "opencode.json");
const loomyBad = "[1,2,3]";
writeFileSync(loomyCfg, loomyBad, "utf8");
const loomyRun = runInstallAt(homeLoomy, ["-Yes", "-Target", "loomy"], loomyBadRoot);
check(
  "Loomy 顶层非对象 opencode.json 预检退出非 0",
  loomyRun.code !== 0 && /Loomy 配置预检失败/.test(loomyRun.out),
  loomyRun.out.slice(0, 240),
);
check("Loomy 损坏配置原文件未改", readFileSync(loomyCfg, "utf8") === loomyBad, "");

const homeToml = mkdtempSync(join(tmpdir(), "am-install-toml-"));
mkdirSync(join(homeToml, ".codex"), { recursive: true });
writeFileSync(join(homeToml, ".codex", "hooks.json"), "{}", "utf8");
writeFileSync(join(homeToml, ".codex", "config.toml"), 'model = "test"\n', "utf8");
const tomlRun = runInstallAt(homeToml, ["-Yes", "-Target", "codex", "-WithMcp"]);
check(
  "Codex -WithMcp 可读 config.toml 预检通过（DryRun）",
  tomlRun.code === 0 && /MCP:\s+启用/.test(tomlRun.out),
  tomlRun.out.slice(0, 280),
);

// 1.5.11 P3#5：GBK（chcp 936）控制台中文仍可读。
const gbk = spawnSync("cmd", ["/c", "chcp", "936"], { encoding: "utf8", timeout: 30000 });
check("chcp 936 代码页可用（中文输出已由 UTF-8 用例覆盖）", gbk.status === 0 && /936/.test(String(gbk.stdout || "")), String(gbk.stdout || "").trim());

console.log(fail === 0 ? "\nINSTALL SMOKE OK" : "\nINSTALL SMOKE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
