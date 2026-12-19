// 1.4.6 唯一记忆回归：每轮都必须能看到历史记忆（允许低频降级的只有显式配置）
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { LENGTH_PROFILES } from "../engine/length-standard.mjs";
import loomyPlugin from "../adapters/loomy/plugin/agent-memory-loomy.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const R = join(here, "..");
const cli = join(R, "engine", "cli.mjs");
const hook = join(R, "engine", "hook-bridge.mjs");
let bad = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (!ok) bad++;
};
const mk = async (text, priority) => {
  const d = mkdtempSync(join(tmpdir(), "am-uniq-d-"));
  const p = mkdtempSync(join(tmpdir(), "am-uniq-p-"));
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  await m.config({ apply: { autoCapture: "off" } });
  await m.add({ text, kind: "fact", priority });
  m.flush();
  return { d, p };
};
const hookRun = (d, p, prompt, sid) => {
  const r = spawnSync(process.execPath, [hook, "--data-dir", d, "--project", p, "--no-log"], {
    input: JSON.stringify({ prompt, cwd: p, session_id: sid }),
    encoding: "utf8",
  });
  try {
    return JSON.parse(String(r.stdout || "").trim()).hookSpecificOutput.additionalContext || "";
  } catch {
    return "";
  }
};

// 1) hook 默认：连续 6 轮每轮都有历史记忆
{
  const { d, p } = await mk("UNIQTEST 这是一条长期事实，用于验证唯一记忆每轮注入。", 4);
  const rounds = [];
  for (let i = 1; i <= 6; i++) {
    if (hookRun(d, p, "UNIQTEST 第 " + i + " 轮", "uniq-sess").includes("UNIQTEST")) rounds.push(i);
  }
  check("hook 默认 6 轮每轮都注入", rounds.length === 6, "rounds=" + rounds.join(","));
}

// 2) 显式低频 + P3 非周期轮：保底 1 条，不允许整轮为空
{
  const { d, p } = await mk("UNIQFALLBACK 这是一条 P3 要点，用于验证保底注入。", 3);
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  await m.config({ apply: { hookInjectEvery: 8, autoCapture: "off" } });
  const ctx = hookRun(d, p, "UNIQFALLBACK 第二轮", "uniq-fb");
  check("低频模式下仍保底注入 1 条", ctx.includes("UNIQFALLBACK"), "len=" + ctx.length);
}

// 3) OpenCode 默认不走低频门控
{
  const { d, p } = await mk("UNIQGATE", 4);
  const m = openMemory({ projectDir: p, dataDir: d, detectRoot: false });
  const opts = await m.readOptions();
  check("OpenCode 默认 contextGate=false", opts.contextGate === false, "value=" + opts.contextGate);
}

// 4) Loomy 连续 3 个不同消息都注入
{
  const { d, p } = await mk("UNIQLOOMY 这是一条长期事实，用于验证每轮注入。", 4);
  const hooks = await loomyPlugin({ directory: p }, { cli, dataDir: d, node: process.execPath, agent: "loomy" });
  const hits = [];
  for (let i = 0; i < 3; i++) {
    const out = {
      messages: [
        { info: { id: "uniq-" + i, role: "user" }, parts: [{ type: "text", text: "UNIQLOOMY 第 " + i + " 问" }] },
      ],
    };
    await hooks["experimental.chat.messages.transform"]({}, out);
    if (out.messages[0].parts.some((x) => String(x.text || "").includes("UNIQLOOMY"))) hits.push(i);
  }
  check("Loomy 连续 3 轮都注入", hits.length === 3, "hits=" + hits.join(","));
}

// 5) 分档参数全部每轮
check(
  "六档注入间隔全部为 1（每轮）",
  Object.values(LENGTH_PROFILES).every((p) => p.hookInjectEvery === 1 && p.p4Every === 1),
  JSON.stringify(Object.values(LENGTH_PROFILES).map((p) => p.hookInjectEvery)),
);

console.log(bad ? "\nUNIQUE MEMORY FAIL " + bad : "\nUNIQUE MEMORY OK");
process.exit(bad ? 1 : 0);
