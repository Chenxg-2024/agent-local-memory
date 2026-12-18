// Loomy 适配测试：V1 插件注入/去重/失败降级 + 新版 message 数据结构解析。
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import plugin from "../adapters/loomy/plugin/agent-memory-loomy.mjs";
import { __test } from "../engine/cache-audit.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "engine", "cli.mjs");
const dataDir = mkdtempSync(join(tmpdir(), "am-loomy-d-"));
const project = mkdtempSync(join(tmpdir(), "am-loomy-p-"));

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

function run(args) {
  return spawnSync(process.execPath, [cli, ...args, "--project", project, "--data-dir", dataDir], {
    encoding: "utf8",
    timeout: 30000,
  });
}

const added = run(["add", "星槎项目的发布代号是 ZEBRA-8848", "--q1", "--q2", "--q3", "--kind", "fact", "--scope", "global"]);
check("预置事实写入", added.status === 0 && added.stdout.includes("mem:"), (added.stdout || added.stderr || "").slice(0, 80));

const hooks = await plugin({ directory: project }, { cli, dataDir, node: process.execPath, agent: "loomy" });
check(
  "插件返回 V1 钩子",
  !!hooks && typeof hooks["experimental.chat.messages.transform"] === "function" && typeof hooks["chat.message"] === "function",
);

const output = {
  messages: [
    { info: { id: "m1", role: "user", sessionID: "s1" }, parts: [{ type: "text", text: "你好" }] },
    { info: { id: "m2", role: "assistant", sessionID: "s1" }, parts: [{ type: "text", text: "在" }] },
    { info: { id: "m3", role: "user", sessionID: "s1" }, parts: [{ type: "text", text: "星槎项目的发布代号是什么？" }] },
  ],
};
await hooks["experimental.chat.messages.transform"]({}, output);
const last = output.messages[2];
const injected = last.parts.map((p) => p.text || "").join("\n");
check("注入到最后一个 user 消息", last.parts.length === 2 && injected.includes("ZEBRA-8848"), "parts=" + last.parts.length);

const before = last.parts.length;
await hooks["experimental.chat.messages.transform"]({}, output);
check("同一消息不重复注入", last.parts.length === before, "parts=" + last.parts.length);
check("注入受预算限制", injected.length <= 2600, "len=" + injected.length);

// 1.4.6（复评 P1-2）：锁定 Loomy 三个新特性，防止适配器回退到旧版。
const p0Add = run(["add", "P0-LOOMY-TEST：所有内部推理与回复必须使用中文。", "--q1", "--q2", "--q3", "--kind", "fact", "--scope", "global", "--priority", "0"]);
check("Loomy P0 铁律写入", p0Add.status === 0, (p0Add.stdout || p0Add.stderr || "").slice(0, 80));
const sysOut = { system: [] };
await hooks["experimental.chat.system.transform"]({}, sysOut);
const sysText = sysOut.system.join("\n");
check("Loomy system 注入 P0 铁律", sysText.includes("P0-LOOMY-TEST") && sysText.includes("铁律"), "len=" + sysText.length);
await hooks["experimental.chat.system.transform"]({}, sysOut);
const p0SystemHits = sysOut.system.filter((s) => String(s).includes("P0-LOOMY-TEST")).length;
check("Loomy 铁律不重复注入", p0SystemHits === 1, "count=" + p0SystemHits);

const p0Output = { messages: [{ info: { id: "p0msg", role: "user" }, parts: [{ type: "text", text: "P0-LOOMY-TEST 这条规则是什么？" }] }] };
await hooks["experimental.chat.messages.transform"]({}, p0Output);
// 只检查追加的注入段（用户消息本身含 P0 字样，不能拿整条 join 判断）。
const p0Injected = p0Output.messages[0].parts.length > 1 ? p0Output.messages[0].parts[1].text || "" : "";
check("Loomy 召回剔除 P0（不重复）", !p0Injected.includes("P0-LOOMY-TEST"), "len=" + p0Injected.length);

// round 落盘：新建适配器实例应延续轮次，而不是从 0 重来。
const roundFile = join(dataDir, "hooks", "loomy-round-" + createHash("sha1").update(String(project)).digest("hex").slice(0, 16) + ".json");
let savedRound = 0;
try { savedRound = Number(JSON.parse(readFileSync(roundFile, "utf8")).round) || 0; } catch {}
const hooks2 = await plugin({ directory: project }, { cli, dataDir, node: process.execPath, agent: "loomy" });
const out4 = { messages: [{ info: { id: "m-round2", role: "user" }, parts: [{ type: "text", text: "星槎项目的发布代号是什么？" }] }] };
await hooks2["experimental.chat.messages.transform"]({}, out4);
let resumedRound = 0;
try { resumedRound = Number(JSON.parse(readFileSync(roundFile, "utf8")).round) || 0; } catch {}
check("Loomy 轮次落盘并延续", savedRound >= 1 && resumedRound > savedRound, "saved=" + savedRound + " resumed=" + resumedRound);

const broken = await plugin(
  { directory: project },
  { cli: join(project, "no-such-cli.mjs"), dataDir, node: process.execPath, agent: "loomy" },
);
const output2 = {
  messages: [{ info: { id: "m9", role: "user" }, parts: [{ type: "text", text: "星槎项目的发布代号是什么？" }] }],
};
let threw = false;
try {
  await broken["experimental.chat.messages.transform"]({}, output2);
} catch {
  threw = true;
}
check("CLI 不可用时不抛错、不注入", !threw && output2.messages[0].parts.length === 1, "parts=" + output2.messages[0].parts.length);

// sidecar 防护：即使路径存在，只要不是真实的 engine/cli.mjs 也不执行
const evilDir = mkdtempSync(join(tmpdir(), "am-loomy-evil-"));
const evilCli = join(evilDir, "evil.mjs");
const marker = join(evilDir, "executed.txt");
writeFileSync(evilCli, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\n`, "utf8");
const evil = await plugin({ directory: project }, { cli: evilCli, dataDir, node: process.execPath, agent: "loomy" });
const output3 = { messages: [{ info: { id: "m10", role: "user" }, parts: [{ type: "text", text: "ZEBRA-8848" }] }] };
await evil["experimental.chat.messages.transform"]({}, output3);
check(
  "非 engine/cli.mjs 的 cli 被拒绝执行",
  !existsSync(marker) && output3.messages[0].parts.length === 1,
  "marker=" + existsSync(marker) + " parts=" + output3.messages[0].parts.length,
);

const captureText = "记住：项目代号是 ZEBRA-9901，发布前必须跑测试";
await hooks["chat.message"]({ sessionID: "s1", messageID: "u1" }, { message: {}, parts: [{ type: "text", text: captureText }] });
let captured = false;
for (let i = 0; i < 8 && !captured; i++) {
  await new Promise((r) => setTimeout(r, 300));
  const s = run(["search", "ZEBRA-9901", "--json", "--scope", "all", "--limit", "5"]);
  try {
    const j = JSON.parse(s.stdout || "{}");
    captured = (j.hits || []).some((h) => JSON.stringify(h).includes("ZEBRA-9901"));
  } catch {}
}
check("用户消息异步写入共享库", captured);

const now = Date.now();
const rows = [0, 1, 2].map((i) => ({
  session_id: "s1",
  time_created: now - (3 - i) * 1000,
  data: JSON.stringify({
    role: "assistant",
    modelID: "spark-x2.6",
    tokens: { input: 100, output: 50, cache: { read: 9900, write: 0 } },
  }),
}));
const recs = __test.rowsToRecs(rows);
check("新版 message 数据解析", recs.length === 3 && recs[0].hit === 9900 && recs[0].denom === 10000, JSON.stringify(recs[0]));
const summary = __test.summarize("loomy", recs, 50);
check("稳态命中率计算", summary.judged >= 98 && summary.pass === true, "judged=" + summary.judged);
check("Loomy 审计识别主模型", summary.mainModel === "spark-x2.6", String(summary.mainModel));

console.log(fail === 0 ? "\nLOOMY OK" : "\nLOOMY FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
