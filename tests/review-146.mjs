// 1.4.6 回归：GUI 凭据入口 / 注入间隔默认 2 / 无会话标识门控 / Loomy 适配器对齐 / 测试可移植
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const R = join(here, "..");
const cli = join(R, "engine", "cli.mjs");
const hook = join(R, "engine", "hook-bridge.mjs");
const gui = join(R, "engine", "gui-server.mjs");
let bad = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (!ok) bad++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) 默认注入间隔 = 2（1.4.5 的 8 会让 87.5% 轮次看不到记忆）
{
  const d = mkdtempSync(join(tmpdir(), "am146-def-"));
  const p = mkdtempSync(join(tmpdir(), "am146-defp-"));
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  const opts = await m.readOptions();
  check("默认 hookInjectEvery=1（每轮）", Number(opts.hookInjectEvery) === 1, "value=" + opts.hookInjectEvery);
  check("默认 contextGate=false（每轮注入）", opts.contextGate === false, "value=" + opts.contextGate);
}

// 2) 缺会话标识时不退化成 cwd：连续 3 轮都应注入（视为新会话）
{
  const d = mkdtempSync(join(tmpdir(), "am146-nosid-"));
  const p = mkdtempSync(join(tmpdir(), "am146-nosidp-"));
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  await m.config({ apply: { autoCapture: "off" } });
  await m.add({ text: "NOSIDTEST 这是一条长期事实，用于验证无会话标识时每轮都注入。", kind: "fact", priority: 1 });
  m.flush();
  const rounds = [];
  for (let i = 1; i <= 3; i++) {
    const r = spawnSync(process.execPath, [hook, "--data-dir", d, "--project", p, "--no-log"], {
      input: JSON.stringify({ prompt: "NOSIDTEST 第 " + i + " 轮", cwd: p }),
      encoding: "utf8",
    });
    let ctx = "";
    try { ctx = JSON.parse(String(r.stdout || "").trim()).hookSpecificOutput.additionalContext || ""; } catch {}
    if (ctx.includes("NOSIDTEST")) rounds.push(i);
  }
  check("无会话标识时 3 轮都注入", rounds.length === 3, "rounds=" + rounds.join(","));
}

// 3) 首页不再下发任何可用凭据；CSP 不再放行内联脚本；凭据文件换会话可用
{
  const d = mkdtempSync(join(tmpdir(), "am146-gui-"));
  const p = mkdtempSync(join(tmpdir(), "am146-guip-"));
  const child = spawn(process.execPath, [gui, "--port", "0", "--data-dir", d, "--project", p], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  let port = 0;
  for (let i = 0; i < 60; i++) {
    const mm = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
    if (mm) { port = Number(mm[1]); break; }
    await sleep(100);
  }
  try {
    check("GUI 测试实例启动", port > 0, "port=" + port);
    const base = "http://127.0.0.1:" + port;
    const pageRes = await fetch(base + "/");
    const page = await pageRes.text();
    const authPath = join(d, "browser-auth.dat");
    let proof = "";
    try { proof = readFileSync(authPath, "utf8").trim(); } catch {}
    check(
      "首页无 ticket / 无凭据 / 声明需要鉴权",
      pageRes.status === 200 &&
        !page.includes('name="alm-ticket"') &&
        !page.includes('name="alm-token"') &&
        (!proof || !page.includes(proof)) &&
        page.includes('name="alm-auth" content="required"'),
      "proofLen=" + proof.length,
    );
    const csp = String(pageRes.headers.get("content-security-policy") || "");
    check("CSP 不再放行内联脚本", csp.includes("script-src 'self'") && !/script-src[^;]*unsafe-inline/.test(csp), csp.slice(0, 90));
    const empty = await fetch(base + "/api/session", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: "{}",
    });
    check("无凭据换会话 401", empty.status === 401, String(empty.status));
    const ok = await fetch(base + "/api/session", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ browser: proof }),
    });
    const okJson = await ok.json().catch(() => ({}));
    check("本机凭据换会话 200", ok.status === 200 && String(okJson.token || "").length >= 32, "status=" + ok.status);
  } finally {
    child.kill();
  }
}

// 4) Loomy 实际加载的适配器包含三特性（防止根目录与 plugin 目录再次漂移）
{
  const pluginFile = join(R, "adapters", "loomy", "plugin", "agent-memory-loomy.mjs");
  const text = existsSync(pluginFile) ? readFileSync(pluginFile, "utf8") : "";
  check(
    "Loomy 适配器含铁律过滤/规则缓存/轮次落盘/系统注入",
    ["isIronRecord", "rulesBlock", "roundFile", "experimental.chat.system.transform"].every((s) => text.includes(s)),
    "len=" + text.length,
  );
  const rootFile = join(R, "adapters", "loomy", "agent-memory-loomy.mjs");
  const rootText = existsSync(rootFile) ? readFileSync(rootFile, "utf8") : "";
  check("Loomy 根入口不再保留第二份实现", rootText.includes("./plugin/agent-memory-loomy.mjs"), "len=" + rootText.length);
}

// 5) 测试套件不再硬编码作者机器路径
{
  for (const name of ["p0-adapters.mjs", "review-144b.mjs"]) {
    const f = join(R, "tests", name);
    const text = existsSync(f) ? readFileSync(f, "utf8") : "";
    check(name + " 无作者路径", text.length > 0 && !/C:[/\\]Users[/\\]alice/.test(text));
  }
}

// 6) 安装器内置 GUI 替换与旧覆盖修正
{
  const text = readFileSync(join(scriptsDirOf(R), "install.ps1"), "utf8");
  check("install.ps1 含 GUI 自动替换", text.includes("Stop-OldGui") && text.includes("Start-NewGui"));
  check("install.ps1 含旧 per-agent 覆盖修正", text.includes("Repair-StaleAgentParams"));
  check("install.ps1 的 start-gui 走带凭据入口", text.includes("engine\\cli.mjs`\" gui"));
}

console.log(bad ? "\nREVIEW 1.4.6 FAIL " + bad : "\nREVIEW 1.4.6 OK");
process.exit(bad ? 1 : 0);
