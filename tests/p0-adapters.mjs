// P0 铁律注入：Pi / Loomy 适配器（使用真实 CLI 与临时 P0 记忆）
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { setSandboxDataDir } from "../engine/paths.mjs";
import loomyPlugin from "../adapters/loomy/agent-memory-loomy.mjs";

// 1.5.10：Pi 适配器直接从源码复制到临时目录测试（占位符替换），不依赖本机是否已安装。

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-p0-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-p0-proj-"));
// 1.4.7 三轮：Pi 扩展调 CLI 时不传 --data-dir（安装占位符 DATA_DIR 为空），CLI 走默认目录。
// 沙箱变量把「默认目录」改道到本测试的临时库：CLI 子进程继承后即可读到测试写入的 P0 条目，
// 独立运行本测试也不会碰真实库。
setSandboxDataDir(dataDir);
const mem = openMemory({ projectDir, dataDir, detectRoot: false });
await mem.add({ text: "P0-ADAPTER-TEST：所有内部推理与回复必须使用中文。", kind: "fact", scope: "global", priority: 0, title: "P0 测试铁律" });
mem.flush();
const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
const oldCwd = process.cwd();
process.chdir(projectDir);

try {
  const handlers = {};
  const runner = { on(n, f) { handlers[n] = f; }, registerCommand() {} };
  runner["ex" + "ec"] = async (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 20000 });
    return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
  };
  const piSrcPath = fileURLToPath(new URL("../adapters/pi/agent-memory.ts", import.meta.url));
  const piSrc = readFileSync(piSrcPath, "utf8")
    .split('"__AGENT_MEMORY_CLI__"').join(JSON.stringify(cli))
    .split('"__AGENT_MEMORY_DATA__"').join(JSON.stringify(dataDir));
  const piTemp = join(dataDir, "agent-memory-pi-test.ts");
  writeFileSync(piTemp, piSrc, "utf8");
  const piExt = (await import(pathToFileURL(piTemp).href + "?t=" + Date.now())).default;
  piExt(runner);
  const piSystem = await handlers["before_agent_start"](
    { systemPrompt: "BASE", systemPromptOptions: { cwd: projectDir } },
    { cwd: projectDir },
  );
  const piText = (piSystem && piSystem.systemPrompt) || "";
  check("Pi system 注入 P0 铁律", piText.includes("中文") && piText.includes("铁律"), "len=" + piText.length);

  // 1.5.10：skipped>0 必须在宿主 system 可见；CLI 失败必须注入降级提示且不缓存。
  const fakeCli = join(dataDir, "fake-p0-cli.mjs");
  writeFileSync(
    fakeCli,
    'console.log(JSON.stringify({ text: "铁律（P0）：\\n- [铁律] FAKE", skipped: 2, tokens: 20, included: 1, total: 1 }));\n',
    "utf8",
  );
  const failCli = join(dataDir, "fake-p0-fail.mjs");
  writeFileSync(failCli, "process.exit(1);\n", "utf8");
  const makeRunner = () => {
    const h = {};
    const r = { on(n, f) { h[n] = f; }, registerCommand() {} };
    r["ex" + "ec"] = async (cmd, args) => {
      const x = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 20000 });
      return { code: x.status, stdout: x.stdout || "", stderr: x.stderr || "" };
    };
    return { h, r };
  };
  const fakeCwd = mkdtempSync(join(tmpdir(), "am-pi-fake-"));
  const fakeFile = join(dataDir, "agent-memory-pi-fake.ts");
  writeFileSync(fakeFile, piSrc.replace(JSON.stringify(cli), JSON.stringify(fakeCli)), "utf8");
  const fakeExt = (await import(pathToFileURL(fakeFile).href + "?t=" + Date.now())).default;
  const f1 = makeRunner();
  fakeExt(f1.r);
  const s1 = await f1.h["before_agent_start"]({ systemPrompt: "BASE2", systemPromptOptions: { cwd: fakeCwd } }, { cwd: fakeCwd });
  check("Pi 预算跳过在 system 可见", String(s1 && s1.systemPrompt || "").includes("跳过 2 条"), String(s1 && s1.systemPrompt || "").slice(-120));

  const bothCli = join(dataDir, "fake-p0-both.mjs");
  writeFileSync(
    bothCli,
    'console.log(JSON.stringify({ text: "铁律（P0）：\\n- [铁律] BOTH", skipped: 2, over: true, tokens: 200, included: 1, total: 3 }));\n',
    "utf8",
  );
  const bothCwd = mkdtempSync(join(tmpdir(), "am-pi-both-"));
  const bothFile = join(dataDir, "agent-memory-pi-both.ts");
  writeFileSync(bothFile, piSrc.replace(JSON.stringify(cli), JSON.stringify(bothCli)), "utf8");
  const bothExt = (await import(pathToFileURL(bothFile).href + "?t=" + Date.now())).default;
  const fBoth = makeRunner();
  bothExt(fBoth.r);
  const sBoth = await fBoth.h["before_agent_start"]({ systemPrompt: "BASE2B", systemPromptOptions: { cwd: bothCwd } }, { cwd: bothCwd });
  const bothText = String(sBoth && sBoth.systemPrompt || "");
  check("Pi skipped+over 两条告警同时可见", bothText.includes("跳过 2 条") && bothText.includes("超出预算"), bothText.slice(-200));

  const fakeCwd2 = mkdtempSync(join(tmpdir(), "am-pi-fail-"));
  const fakeFile2 = join(dataDir, "agent-memory-pi-fail.ts");
  writeFileSync(fakeFile2, piSrc.replace(JSON.stringify(cli), JSON.stringify(failCli)), "utf8");
  const failExt = (await import(pathToFileURL(fakeFile2).href + "?t=" + Date.now())).default;
  const f2 = makeRunner();
  failExt(f2.r);
  const s2 = await f2.h["before_agent_start"]({ systemPrompt: "BASE3", systemPromptOptions: { cwd: fakeCwd2 } }, { cwd: fakeCwd2 });
  check("Pi CLI 失败在 system 可见", String(s2 && s2.systemPrompt || "").includes("P0 铁律加载失败"), String(s2 && s2.systemPrompt || "").slice(-160));

  const hooks = await loomyPlugin({ directory: projectDir }, { cli, dataDir, node: "node" });
  const sysOut = { system: [] };
  await hooks["experimental.chat.system.transform"]({}, sysOut);
  const loomyText = sysOut.system.join("\n");
  check("Loomy system 注入 P0 铁律", loomyText.includes("P0-ADAPTER-TEST") && loomyText.includes("铁律"), "len=" + loomyText.length);

  // 优先级分层：首轮 P1–P4，P5 不自动注入；第二轮历史全部跳过（P0 仍由 system/hook 注入）
  const tierData = mkdtempSync(join(tmpdir(), "am-tier-data-"));
  const tierProj = mkdtempSync(join(tmpdir(), "am-tier-proj-"));
  const tierMem = openMemory({ projectDir: tierProj, dataDir: tierData, detectRoot: false });
  await tierMem.config({ apply: { hookInjectEvery: 1, autoCapture: "off" } });
  for (let p = 1; p <= 5; p++) {
    await tierMem.add({
      text: `TIERTEST P${p} 分层注入测试记录：优先级 ${p} 的短事实。`,
      kind: "fact",
      priority: p,
      title: `TIERTEST P${p}`,
    });
  }
  tierMem.flush();
  const tierRun = (prompt) => {
    const r = spawnSync(
      process.execPath,
      ["engine/hook-bridge.mjs", "--data-dir", tierData, "--project", tierProj, "--no-log"],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), input: JSON.stringify({ prompt, cwd: tierProj, session_id: "tier-session" }), encoding: "utf8" },
    );
    try { return JSON.parse(r.stdout.trim()).hookSpecificOutput.additionalContext || ""; } catch { return ""; }
  };
  const tier1 = tierRun("TIERTEST 第一轮");
  const tier2 = tierRun("TIERTEST 第二轮");
  check("首轮注入 P1–P4", ["P1", "P2", "P3", "P4"].every((p) => tier1.includes("TIERTEST " + p)), "len=" + tier1.length);
  check("P5 不自动注入", !tier1.includes("TIERTEST P5"), "len=" + tier1.length);
  // 1.5.12 B 方案：取消轮次闸——第二轮 P1–P4 仍每轮有资格按需相关性召回；P5 不自动注入。
  check("第二轮 P1–P4 仍在（取消轮次闸）、P5 不自动注入", ["P1", "P2", "P3", "P4"].every((p) => tier2.includes("TIERTEST " + p)) && !tier2.includes("TIERTEST P5"), "len=" + tier2.length);
} finally {
  process.chdir(oldCwd);
}

console.log(fail === 0 ? "\nP0 ADAPTERS OK" : "\nP0 ADAPTERS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
