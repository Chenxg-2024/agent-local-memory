// 1.5.14-fixed r2：安装器真实回归（非 DryRun，临时 HomeRoot/LoomyRoot，不触碰真实用户目录）。
// 覆盖：WorkBuddy -WithMcp 插件清单/技能、Loomy 真实配置写入、预检负例（Pi/Loomy/Codex config.toml）、
// DisableOld=false 保留旧入口、DisableOld=true 清理旧入口、GUI PID 身份守卫、失败回滚、WAL 提交点语义、install.cmd 菜单。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const installDir = scriptsDirOf(root);
const installPs1 = join(installDir, "install.ps1");
const installCmd = join(installDir, "install.cmd");
const meta = JSON.parse(readFileSync(join(root, "project-meta.json"), "utf8"));
const VERSION = String(meta.version);
const LABEL = String(meta.releaseLabel || meta.version);

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 300) : ""));
  if (!ok) fail++;
};
const readJson = (p) => {
  try { return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
};
const norm = (p) => String(p || "").replace(/\\/g, "/");
const tmp = (tag) => mkdtempSync(join(tmpdir(), "am-r2-" + tag + "-"));

// T601：各场景相互独立（独立 HomeRoot/LoomyRoot 临时目录），改为异步 spawn 并受限并发执行，缩短安装回归总耗时（check 数量/断言不变）。
function installArgs(home, loomy, extra) {
  return [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installPs1,
    "-HomeRoot", home, "-LoomyRoot", loomy,
    "-NoElevate", "-NoGuiRestart", "-NoLog", "-AllowRunningHost",
    ...extra,
  ];
}
function runInstallAsync(home, loomy, extra, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn("powershell", installArgs(home, loomy, extra), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let done = false;
    let timer = null;
    const finish = (code, extraTail = "") => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ code, out: out + extraTail }); };
    // T601 P3-3 处置：超时按进程树终止（taskkill /T），避免 PowerShell 拉起的安装器孙进程泄漏；终止失败再补 kill 子进程
    timer = setTimeout(() => { try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10000 }); } catch {} try { child.kill("SIGKILL"); } catch {} finish(-1, "\n[TIMEOUT]"); }, opts.timeout || 420000);
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { out += String(d); });
    child.on("error", (e) => finish(-1, "\n[SPAWN-ERROR] " + String((e && e.message) || e)));
    child.on("close", (code) => finish(code == null ? -1 : code));
    try { if (opts.input != null) child.stdin.write(String(opts.input)); child.stdin.end(); } catch {}
  });
}
// 受限并发执行场景（默认 4：PowerShell 安装启停/IO 密集，4 路并发在 12 核机上稳定且各场景目录互不干扰）
async function runPool(tasks, limit) {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, async () => {
    for (;;) { const i = cursor++; if (i >= tasks.length) return; await tasks[i](); }
  });
  await Promise.all(workers);
}

const dirs = [];
const track = (d) => { dirs.push(d); return d; };

try {
  // ── 0. 静态：PowerShell 变量/语法门禁 + install.cmd 结构 ──
  const psv = spawnSync(process.execPath, [join(root, "tools", "check-ps-vars.mjs")], { encoding: "utf8", timeout: 180000 });
  check("check-ps-vars 全仓通过", psv.status === 0 && /PS-VARS OK\(\d+\)/.test(String(psv.stdout || "")), String(psv.stdout || "").trim().slice(-160));

  const cmdRaw = readFileSync(installCmd);
  const cmdText = new TextDecoder("gbk").decode(cmdRaw);
  check(
    "install.cmd 菜单结构（choice 1-5 / 安装 / 修复 / 状态 / 卸载）",
    cmdText.includes("choice /c 12345") &&
      cmdText.includes('"%~dp0install.ps1"') &&
      cmdText.includes("-UpgradeOnly") &&
      cmdText.includes('"%~dp0uninstall.ps1" -Only all') &&
      cmdText.includes("change-gate.mjs") &&
      cmdText.includes(":help"),
    "gbk chars=" + cmdText.length,
  );
  check("install.cmd 无 chcp 65001 且为 CRLF（避免 cmd 多字节解析错位）", !cmdText.includes("chcp 65001") && (cmdText.match(/\r\n/g) || []).length > 50 && !/(?<!\r)\n/.test(cmdText), "");
  const helpRun = spawnSync("cmd.exe", ["/d", "/c", `chcp 936>nul & "${installCmd}" /help`], {
    encoding: "buffer",
    timeout: 60000,
    windowsVerbatimArguments: true,
  });
  const helpText = new TextDecoder("gbk").decode(helpRun.stdout || Buffer.alloc(0));
  check("install.cmd /help 实际可运行", helpRun.status === 0 && helpText.includes("安装器主菜单") && helpText.includes("/status"), "exit=" + helpRun.status);
  // GLM r2 复核 P2-5：/status 不依赖 PATH 中的 node（优先 <runtime>\runtime\win32-x64\node.exe；PowerShell 用系统绝对路径）。
  check("install.cmd /status 用系统 PowerShell 绝对路径 + 运行时 node", cmdText.includes("System32\\WindowsPowerShell\\v1.0\\powershell.exe") && cmdText.includes("win32-x64\\node.exe"), "");
  const statusRun = spawnSync(
    "cmd.exe",
    ["/d", "/c", `path C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0 & call "${installCmd}" /status`],
    { encoding: "buffer", timeout: 120000, windowsVerbatimArguments: true },
  );
  const statusText = new TextDecoder("gbk").decode(statusRun.stdout || Buffer.alloc(0)) + new TextDecoder("gbk").decode(statusRun.stderr || Buffer.alloc(0));
  const statusOk = (statusRun.status === 0 && /CHANGE GATE OK/.test(statusText)) || (statusRun.status === 2 && statusText.includes("未找到运行时指针"));
  check("PATH 无 node 时 install.cmd /status 仍可用（不报不是内部或外部命令）", statusOk && !/不是内部或外部命令/.test(statusText), "exit=" + statusRun.status + " tail=" + statusText.trim().slice(-160));
  // U-36：菜单输入 5 退出自动化（验证 choice 分支与退出码）。
  const menuExit = spawnSync("cmd.exe", ["/d", "/c", `"${installCmd}"`], {
    encoding: "buffer",
    timeout: 60000,
    windowsVerbatimArguments: true,
    input: Buffer.from("5\r\n", "utf8"),
  });
  const menuText = new TextDecoder("gbk").decode(menuExit.stdout || Buffer.alloc(0));
  check("install.cmd 菜单输入 5 退出（exit 0、显示主菜单）", menuExit.status === 0 && menuText.includes("主菜单") && menuText.includes("5. 退出"), "exit=" + menuExit.status + " tail=" + menuText.trim().slice(-120));

  // ── 1. WorkBuddy -Target workbuddy -Yes -WithMcp ──
  const sWb = async () => {
    const home = track(tmp("wb-home"));
    const loomy = track(tmp("wb-loomy"));
    mkdirSync(join(home, ".workbuddy"), { recursive: true });
    writeFileSync(join(home, ".workbuddy", "settings.json"), "{}", "utf8");
    const r = await runInstallAsync(home, loomy, ["-Target", "workbuddy", "-Yes", "-WithMcp"]);
    check("WorkBuddy -WithMcp 退出码 0", r.code === 0, "code=" + r.code + " tail=" + r.out.slice(-400));
    check("WorkBuddy 输出含 releaseLabel", r.out.includes(LABEL), r.out.slice(0, 160));
    const settings = readJson(join(home, ".workbuddy", "settings.json"));
    const hookText = existsSync(join(home, ".workbuddy", "settings.json")) ? readFileSync(join(home, ".workbuddy", "settings.json"), "utf8") : "";
    check("WorkBuddy settings.json 写入 hook-launcher", !!settings && hookText.includes("hook-launcher.mjs") && hookText.includes("UserPromptSubmit"), hookText.slice(0, 160));
    const pluginDir = join(home, ".workbuddy", "plugins", "agent-local-memory");
    const manifest = readJson(join(pluginDir, ".codebuddy-plugin", "plugin.json"));
    const mcpArg = manifest && manifest.mcpServers && manifest.mcpServers["agent-local-memory"] && manifest.mcpServers["agent-local-memory"].args && manifest.mcpServers["agent-local-memory"].args[0];
    check("WorkBuddy 插件清单 plugin.json 正确", !!manifest && manifest.name === "agent-local-memory" && manifest.version === VERSION && norm(mcpArg).endsWith(".workbuddy/agent-local-memory/engine/mcp-server.mjs"), JSON.stringify(manifest && manifest.mcpServers || null));
    check("WorkBuddy 插件 skill 写入", existsSync(join(pluginDir, "skills", "agent-local-memory-journal", "SKILL.md")), "");
    const ptr = readJson(join(home, ".agent-memory", "runtime.json"));
    check("WorkBuddy 指针 ~/.agent-memory/runtime.json 含 version+releaseLabel", !!ptr && ptr.version === VERSION && ptr.releaseLabel === LABEL && norm(ptr.path).endsWith(".workbuddy/agent-local-memory"), JSON.stringify(ptr));
    const rtMarker = readJson(join(home, ".workbuddy", "agent-local-memory", "runtime.json"));
    check("运行时 runtime.json 含 version+releaseLabel", !!rtMarker && rtMarker.version === VERSION && rtMarker.releaseLabel === LABEL, JSON.stringify(rtMarker));
  };

  // ── 2. Loomy 真实配置写入 ──
  const sLoomy = async () => {
    const home = track(tmp("loomy-home"));
    const loomy = track(tmp("loomy-root"));
    mkdirSync(join(loomy, "opencode"), { recursive: true });
    const cfgPath = join(loomy, "opencode", "opencode.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ theme: "dark", plugin: ["agent-memory-old", "keep-me"], mcp: { other: { type: "local", command: ["x"] } } }, null, 2),
      "utf8",
    );
    const r = await runInstallAsync(home, loomy, ["-Target", "loomy", "-Yes"]);
    check("Loomy 安装退出码 0", r.code === 0, "code=" + r.code + " tail=" + r.out.slice(-400));
    const cfg = readJson(cfgPath);
    const mcp = cfg && cfg.mcp && cfg.mcp["agent-memory"];
    const cmdArr = (mcp && mcp.command) || [];
    const dataDir = join(home, ".agent-memory");
    check("Loomy opencode.json 保留其他键", !!cfg && cfg.theme === "dark" && !!cfg.mcp && !!cfg.mcp.other, JSON.stringify(cfg && Object.keys(cfg)));
    check("Loomy plugin 数组过滤 agent-memory 且保留其他项", !!cfg && Array.isArray(cfg.plugin) && cfg.plugin.length === 1 && cfg.plugin[0] === "keep-me", JSON.stringify(cfg && cfg.plugin));
    check(
      "Loomy mcp.agent-memory 为 local + mcp-server + --agent loomy + --data-dir",
      !!mcp && mcp.type === "local" && mcp.enabled === true && Array.isArray(cmdArr) && norm(cmdArr[1]).endsWith("/engine/mcp-server.mjs") && cmdArr.includes("--agent") && cmdArr.includes("loomy") && cmdArr.includes("--data-dir") && norm(cmdArr[cmdArr.length - 1]) === norm(dataDir),
      JSON.stringify(cmdArr),
    );
    check("Loomy 配置备份 opencode.json.agent-memory.bak 存在", existsSync(cfgPath + ".agent-memory.bak"), "");
    check("Loomy loader 写入 plugins/agent-memory-loomy.js", existsSync(join(loomy, "opencode", "opencode", "plugins", "agent-memory-loomy.js")), "");
    check("Loomy skill 写入 opencode/skills/agent-local-memory-journal", existsSync(join(loomy, "opencode", "skills", "agent-local-memory-journal", "SKILL.md")), "");
    const rtRoot = join(home, ".config", "agent-local-memory", "runtime");
    check("Loomy 运行时适配器文件存在", existsSync(join(rtRoot, "adapters", "loomy", "plugin", "agent-memory-loomy.mjs")) && existsSync(join(rtRoot, "adapters", "loomy", "agent-memory-loomy.mjs")), "");
    const hookPtr = readJson(join(home, ".agent-memory", "runtime.json"));
    check("Loomy（无 hook 宿主）亦刷新 ~/.agent-memory/runtime.json 含 version+releaseLabel", !!hookPtr && hookPtr.version === VERSION && hookPtr.releaseLabel === LABEL && norm(hookPtr.path).endsWith(".config/agent-local-memory/runtime"), JSON.stringify(hookPtr));
  };

  // ── 3. 预检负例（损坏配置必须 exit 1 且零写盘） ──
  const sPre = async () => {
  {
    const home = track(tmp("pre-pi-home"));
    const loomy = track(tmp("pre-pi-loomy"));
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const piCfg = join(home, ".pi", "agent", "mcp.json");
    writeFileSync(piCfg, "[1,2,3]", "utf8");
    const r = await runInstallAsync(home, loomy, ["-Target", "pi", "-Yes"]);
    check("Pi 顶层非对象 mcp.json 预检 exit!=0", r.code !== 0 && r.out.includes("Pi 配置预检失败"), "code=" + r.code);
    check("Pi 损坏配置零写盘（原文件不变/未建运行时/未写指针）", readFileSync(piCfg, "utf8") === "[1,2,3]" && !existsSync(join(home, ".pi", "agent", "agent-local-memory")) && !existsSync(join(home, ".agent-memory", "runtime.json")), "");
  }
  {
    const home = track(tmp("pre-loomy-home"));
    const loomy = track(tmp("pre-loomy-root"));
    mkdirSync(join(loomy, "opencode"), { recursive: true });
    const cfgPath = join(loomy, "opencode", "opencode.json");
    writeFileSync(cfgPath, "{ broken loomy", "utf8");
    const r = await runInstallAsync(home, loomy, ["-Target", "loomy", "-Yes"]);
    check("Loomy 损坏 opencode.json 预检 exit!=0", r.code !== 0 && r.out.includes("Loomy 配置预检失败"), "code=" + r.code);
    check("Loomy 损坏配置零写盘（原文件不变/无备份/未建运行时）", readFileSync(cfgPath, "utf8") === "{ broken loomy" && !existsSync(cfgPath + ".agent-memory.bak") && !existsSync(join(home, ".config", "agent-local-memory", "runtime")), "");
  }
  {
    // GLM r2 复核 P2-2：Loomy 根布局（<root>\opencode.json，无 opencode 子目录）也要预检。
    const home = track(tmp("pre-loomyroot-home"));
    const loomy = track(tmp("pre-loomyroot-root"));
    const cfgPath = join(loomy, "opencode.json");
    writeFileSync(cfgPath, "{ broken root layout", "utf8");
    const r = await runInstallAsync(home, loomy, ["-Target", "loomy", "-Yes"]);
    check("Loomy 根布局 opencode.json 损坏预检 exit!=0", r.code !== 0 && r.out.includes("Loomy 配置预检失败"), "code=" + r.code);
    check("Loomy 根布局损坏零写盘", readFileSync(cfgPath, "utf8") === "{ broken root layout" && !existsSync(join(home, ".config", "agent-local-memory", "runtime")), "");
  }
  {
    const home = track(tmp("pre-toml-home"));
    const loomy = track(tmp("pre-toml-loomy"));
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "hooks.json"), "{}", "utf8");
    mkdirSync(join(home, ".codex", "config.toml"), { recursive: true }); // 目录占位 -> ReadAllText 失败
    const r = await runInstallAsync(home, loomy, ["-Target", "codex", "-Yes", "-WithMcp"]);
    check("Codex -WithMcp config.toml 不可读预检 exit!=0", r.code !== 0 && r.out.includes("Codex 配置预检失败（config.toml 不可读）"), "code=" + r.code);
    check("Codex 预检失败零写盘", !existsSync(join(home, ".codex", "agent-local-memory")) && !existsSync(join(home, ".agent-memory", "runtime.json")), "");
  }
  };

  // ── 4. DisableOld=false：保留旧插件/旧 skill/Codex 旧 MCP ──
  const seedLegacy = (home) => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'model = "x"\n\n# ── agent-local-memory（安装器写入，可整段删除）──\n[mcp_servers.agent_memory]\ncommand = "node"\n',
      "utf8",
    );
    mkdirSync(join(home, ".codex", "skills", "agent-memory"), { recursive: true });
    writeFileSync(join(home, ".codex", "skills", "agent-memory", "SKILL.md"), "old skill\n", "utf8");
    mkdirSync(join(home, ".config", "opencode", "plugins", "agent-memory-old"), { recursive: true });
    writeFileSync(join(home, ".config", "opencode", "plugins", "agent-memory-old", "local-memory.ts"), "// old plugin\n", "utf8");
  };
  const sOldKeep = async () => {
    const home = track(tmp("keep-home"));
    const loomy = track(tmp("keep-loomy"));
    seedLegacy(home);
    // 交互问答：-Target codex 已给；stdin 两行 = MCP(N)、停用旧版(n)
    const r = await runInstallAsync(home, loomy, ["-Target", "codex"], { input: "n\r\nn\r\n" });
    check("DisableOld=false 安装退出码 0", r.code === 0, "code=" + r.code + " tail=" + r.out.slice(-500));
    check("DisableOld=false 输出标明保留旧版", r.out.includes("旧版本: 保留") && r.out.includes("按选择保留旧插件 / 旧 skill / Codex 旧 MCP"), "");
    check("DisableOld=false Codex 旧 MCP 段保留", readFileSync(join(home, ".codex", "config.toml"), "utf8").includes("[mcp_servers.agent_memory]"), "");
    check("DisableOld=false Codex 旧 MCP 注释保留", readFileSync(join(home, ".codex", "config.toml"), "utf8").includes("安装器写入，可整段删除"), "");
    check("DisableOld=false 旧 skill 保留", existsSync(join(home, ".codex", "skills", "agent-memory", "SKILL.md")), "");
    check("DisableOld=false 旧插件入口保留", existsSync(join(home, ".config", "opencode", "plugins", "agent-memory-old", "local-memory.ts")), "");
    check("DisableOld=false 运行时仍已安装", existsSync(join(home, ".codex", "agent-local-memory", "engine", "cli.mjs")), "");
  };
  const sOldClean = async () => {
    const home = track(tmp("clean-home"));
    const loomy = track(tmp("clean-loomy"));
    seedLegacy(home);
    const r = await runInstallAsync(home, loomy, ["-Target", "codex", "-Yes"]);
    check("DisableOld=true 安装退出码 0", r.code === 0, "code=" + r.code + " tail=" + r.out.slice(-500));
    check("DisableOld=true Codex 旧 MCP 段已移除且留备份", !readFileSync(join(home, ".codex", "config.toml"), "utf8").includes("[mcp_servers.agent_memory]") && existsSync(join(home, ".codex", "config.toml.bak-agent-local-memory")), "");
    check("DisableOld=true Codex 安装器注释一并移除", !readFileSync(join(home, ".codex", "config.toml"), "utf8").includes("安装器写入，可整段删除"), "");
    check("DisableOld=true 旧 skill 已移入 _disabled", !existsSync(join(home, ".codex", "skills", "agent-memory")) && existsSync(join(home, ".codex", "skills", "_disabled")), "");
    check("DisableOld=true 旧插件已移入 plugins-disabled", !existsSync(join(home, ".config", "opencode", "plugins", "agent-memory-old")) && existsSync(join(home, ".config", "opencode", "plugins-disabled")), "");
  };

  // ── 5. GUI PID 身份守卫：gui.pid 指向无关进程时不杀 ──
  const sPid = async () => {
    const home = track(tmp("pid-home"));
    const loomy = track(tmp("pid-loomy"));
    // GLM r2 复核 P2-1：命令行同时含 agent-memory 与 gui 的无关进程（不是 GUI 入口）也不能被误杀。
    const dummy = spawn(process.execPath, ["-e", "setTimeout(()=>{},180000)", "agent-memory", "gui-notes.txt"], { stdio: "ignore", windowsHide: true });
    try {
      mkdirSync(join(home, ".agent-memory"), { recursive: true });
      writeFileSync(join(home, ".agent-memory", "gui.pid"), JSON.stringify({ pid: dummy.pid }), "utf8");
      const r = await runInstallAsync(home, loomy, ["-Target", "opencode", "-Yes"]);
      let alive = false;
      try { process.kill(dummy.pid, 0); alive = true; } catch {}
      check("PID 守卫安装退出码 0", r.code === 0, "code=" + r.code + " tail=" + r.out.slice(-400));
      check("gui.pid 指向无关进程时输出不终止提示", r.out.includes("已不是 agent-memory GUI") && r.out.includes("不终止该进程"), "");
      check("无关进程未被误杀（仍存活）", alive, "pid=" + dummy.pid);
    } finally {
      try { dummy.kill(); } catch {}
    }
  };

  // ── 6. 复制/校验阶段失败 -> 运行时完整回滚（不写宿主） ──
  const sRb = async () => {
    const home = track(tmp("rb-home"));
    const loomy = track(tmp("rb-loomy"));
    const rt = join(home, ".config", "opencode", "plugins", "agent-local-memory");
    mkdirSync(join(rt, "engine"), { recursive: true });
    mkdirSync(join(rt, "runtime"), { recursive: true });
    // tools/selfcheck-package.mjs 用目录占位：复制后交付校验必然失败（isFile=false）
    mkdirSync(join(rt, "tools", "selfcheck-package.mjs"), { recursive: true });
    writeFileSync(join(rt, "runtime.json"), JSON.stringify({ version: VERSION, releaseLabel: "1.5.14-fixed-r1" }), "utf8");
    // U-36：旧运行时夹具做成可启动的 mock（/health 返回旧版 1.5.13-old），用于验证“回滚后旧运行时仍可启动”。
    const oldCli =
      '// old cli OLD-RUNTIME-MARKER\n' +
      'import http from "node:http";const a=process.argv;const pi=a.indexOf("--port");const port=Number(pi>=0?a[pi+1]:0)||0;\n' +
      'const s=http.createServer((q,r)=>{r.setHeader("content-type","application/json");r.end(JSON.stringify({ok:true,name:"agent-memory",version:"1.5.13-old"}))});s.listen(port,"127.0.0.1");\n';
    writeFileSync(join(rt, "engine", "cli.mjs"), oldCli, "utf8");
    writeFileSync(join(rt, "engine", "hook-bridge.mjs"), "// old bridge\n", "utf8");
    writeFileSync(join(rt, "engine", "old-sentinel.txt"), "SENTINEL-OLD\n", "utf8");
    writeFileSync(join(rt, "engine", ".old-hidden.txt"), "HIDDEN-OLD\n", "utf8");
    writeFileSync(join(rt, "runtime", "node-run.cmd"), "@echo old-node-run\r\n", "utf8");
    writeFileSync(join(rt, "runtime", "system-node.json"), JSON.stringify({ mode: "system", path: "C:\\fake\\node.exe" }), "utf8");
    const r = await runInstallAsync(home, loomy, ["-Target", "opencode", "-Yes"]);
    check("后置校验失败 exit!=0", r.code !== 0 && r.out.includes("交付/包完整性后置校验失败"), "code=" + r.code + " tail=" + r.out.slice(-400));
    check("输出标明已回滚运行时备份", r.out.includes("已回滚运行时"), "");
    check("回滚恢复旧 engine 文件", existsSync(join(rt, "engine", "old-sentinel.txt")) && readFileSync(join(rt, "engine", "cli.mjs"), "utf8") === oldCli, "");
    check("回滚清除本次新增 engine 文件", !existsSync(join(rt, "engine", "project-paths.mjs")), "");
    check("回滚还原隐藏文件（.old-hidden.txt）", existsSync(join(rt, "engine", ".old-hidden.txt")) && readFileSync(join(rt, "engine", ".old-hidden.txt"), "utf8") === "HIDDEN-OLD\n", "");
    check("回滚清除本次新增 install.cmd（源码仓布局）", !existsSync(join(rt, "install.cmd")), "");
    check("回滚清除本次新增 tools 文件", !existsSync(join(rt, "tools", "change-gate.mjs")) && !existsSync(join(rt, "tools", "check-ps-vars.mjs")), "");
    check("回滚恢复 runtime/node-run.cmd 旧内容", readFileSync(join(rt, "runtime", "node-run.cmd"), "utf8").includes("old-node-run"), "");
    check("回滚恢复 runtime/system-node.json 旧内容", readFileSync(join(rt, "runtime", "system-node.json"), "utf8").includes("C:\\\\fake\\\\node.exe"), "");
    check("回滚后未写宿主（无 skill / 无指针）", !existsSync(join(home, ".config", "opencode", "skills", "local-memory")) && !existsSync(join(home, ".agent-memory", "runtime.json")), "");
    const bakRoot = join(home, ".config", "agent-local-memory", "backups");
    const bakDirs = existsSync(bakRoot) ? readdirSync(bakRoot).filter((n) => n.startsWith("runtime-")) : [];
    const bakMeta = bakDirs.length ? readJson(join(bakRoot, bakDirs[0], "_meta.json")) : null;
    check(
      "回滚清单 _meta.json 记录目录/根文件/运行时标记",
      !!bakMeta && bakMeta.freshInstall === false && Array.isArray(bakMeta.dirs) && bakMeta.dirs.includes("engine") && bakMeta.dirs.includes("tools") && bakMeta.runtimeFiles.includes("node-run.cmd") && bakMeta.runtimeFiles.includes("system-node.json"),
      JSON.stringify(bakMeta && { dirs: bakMeta.dirs, rf: bakMeta.runtimeFiles }),
    );
    // U-36（GLM r2 P2）：回滚后旧运行时仍可启动（独立夹具：mock /health 返回旧版）。
    const oldPort = await new Promise((res, rej) => {
      const s = createServer();
      s.on("error", rej);
      s.listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close(() => res(p));
      });
    });
    const oldChild = spawn(process.execPath, [join(rt, "engine", "cli.mjs"), "--port", String(oldPort)], { stdio: "ignore", windowsHide: true });
    try {
      let oldHealth = null;
      // T601：高并发负载下子进程启动可能变慢，轮询上限放宽到 8s（80×100ms），避免并发时假失败
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          oldHealth = await (await fetch("http://127.0.0.1:" + oldPort + "/health", { signal: AbortSignal.timeout(800) })).json();
          break;
        } catch {}
      }
      check("回滚后旧运行时仍可启动（mock /health 200 旧版 1.5.13-old）", !!oldHealth && oldHealth.name === "agent-memory" && oldHealth.version === "1.5.13-old", JSON.stringify(oldHealth));
    } finally {
      try { oldChild.kill(); } catch {}
    }
  };

  // ── 6.5 默认路径 smoke（U-36）：-WizardDefaults（非 -Yes）走默认 opencode + MCP=N + 停用旧版=Y 的真实安装 ──
  const sWiz = async () => {
    const home = track(tmp("wiz-home"));
    const loomy = track(tmp("wiz-loomy"));
    const r = await runInstallAsync(home, loomy, ["-WizardDefaults"]);
    check("默认路径 WizardDefaults 真实安装 exit 0", r.code === 0, "code=" + r.code + " tail=" + r.out.slice(-300));
    const rt = join(home, ".config", "opencode", "plugins", "agent-local-memory");
    const ptr = readJson(join(home, ".config", "agent-local-memory", "runtime.json"));
    check("默认路径安装 opencode 运行时并写 releaseLabel 指针", existsSync(join(rt, "engine", "cli.mjs")) && !!ptr && ptr.version === VERSION && ptr.releaseLabel === LABEL, JSON.stringify(ptr));
  };

  // ── 7. WAL 数据校验失败 = 提交点语义：保留新包 + install-state，不回滚、不写宿主 ──
  const sWal = async () => {
    const home = track(tmp("wal-home"));
    const loomy = track(tmp("wal-loomy"));
    mkdirSync(join(home, ".agent-memory", "memory.shard"), { recursive: true });
    writeFileSync(join(home, ".agent-memory", "memory.shard", "state.json"), "{ broken state", "utf8");
    const r = await runInstallAsync(home, loomy, ["-Target", "codex", "-Yes"]);
    check("WAL 失败 exit!=0 且输出保留新包提示", r.code !== 0 && r.out.includes("WAL 数据校验失败") && r.out.includes("新包文件已保留"), "code=" + r.code + " tail=" + r.out.slice(-400));
    const state = readJson(join(home, ".agent-memory", "install-state.json"));
    check(
      "WAL 失败写 install-state（status/version/releaseLabel/runtime）",
      !!state && state.status === "data-repair-needed" && state.version === VERSION && state.releaseLabel === LABEL && norm(state.runtime).endsWith(".codex/agent-local-memory"),
      JSON.stringify(state && { status: state.status, version: state.version, releaseLabel: state.releaseLabel, runtime: state.runtime }),
    );
    check("WAL 失败保留新运行时（未回滚）", existsSync(join(home, ".codex", "agent-local-memory", "engine", "cli.mjs")) && existsSync(join(home, ".codex", "agent-local-memory", "tools", "change-gate.mjs")), "");
    check("WAL 失败未写宿主配置", !existsSync(join(home, ".codex", "hooks.json")) && !existsSync(join(home, ".codex", "skills")) && !existsSync(join(home, ".agent-memory", "runtime.json")), "");
  };
  // T601：9 个独立场景（10 次真实安装）受限并发 4 执行；全部 check/断言与原顺序一致
  await runPool([sWb, sLoomy, sPre, sOldKeep, sOldClean, sPid, sRb, sWiz, sWal], 4);
} finally {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

console.log(fail ? `\nINSTALL R2 FAIL ${fail}` : "\nINSTALL R2 OK");
process.exit(fail ? 1 : 0);
