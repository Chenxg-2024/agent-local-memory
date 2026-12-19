// 1.5.13 Loomy（OpenCode V1）插件集成测试：messages.transform 前触发同步、普通召回过滤 auto-conclusion、失败可见不阻塞。
// 运行：node tests/conversation-sync-loomy.mjs
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cliPath = join(root, "engine", "cli.mjs");
const pluginSrc = join(root, "adapters", "loomy", "plugin", "agent-memory-loomy.mjs");
const testRoot = mkdtempSync(join(tmpdir(), "alm-conv-loomy-"));

const { openMemory } = await import(pathToFileURL(join(root, "engine", "memory-engine.mjs")).href);
const { readConversationSyncFailures } = await import(pathToFileURL(join(root, "engine", "conversation-sync.mjs")).href);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const mkDir = (p) => {
  mkdirSync(p, { recursive: true });
  return p;
};
const mkProject = (label) => {
  const dir = join(testRoot, "p-" + label);
  mkDir(join(dir, "docs"));
  writeFileSync(join(dir, "AGENTS.md"), "# " + label + "\n", "utf8");
  writeFileSync(join(dir, "progress.md"), "# progress " + label + "\n", "utf8");
  writeFileSync(join(dir, "docs", "资产台账.md"), "# ledger " + label + "\n", "utf8");
  return dir;
};
const mkData = (label) => mkDir(join(testRoot, "d-" + label));

function writeCodexSession(rootDir, { sessionId, cwd, baseTs, assistantText }) {
  const dir = mkDir(join(rootDir, "2026"));
  const lines = [
    { timestamp: new Date(baseTs - 1000).toISOString(), type: "session_meta", payload: { id: sessionId, cwd, originator: "fixture" } },
    { timestamp: new Date(baseTs - 300).toISOString(), type: "response_item", payload: { type: "message", role: "user", id: "u1", content: [{ type: "input_text", text: "请给出结论" }] } },
    { timestamp: new Date(baseTs).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", id: "a1", content: [{ type: "output_text", text: assistantText }] } },
  ];
  writeFileSync(join(dir, "rollout-" + sessionId + ".jsonl"), lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
}

const CONCL =
  "霁月发布结论：灰度批次改为三批执行，首批仅覆盖内测用户，观察两天后再扩大到公开范围，并在每批结束后复核监控与告警记录。";

const P = mkProject("loomy");
const D = mkData("loomy");
const codexRoot = mkDir(join(testRoot, "fx-codex"));
writeCodexSession(codexRoot, { sessionId: "loomy-codex-s1", cwd: P, baseTs: Date.now() - 60000, assistantText: CONCL });
const mem = openMemory({ projectDir: P, dataDir: D });
await mem.config({
  apply: {
    autoConclusion: "on",
    autoCapture: "prompt",
    autoCaptureTtlDays: 30,
    conversationRoots: { codex: codexRoot },
    conversationSyncBudgetMs: 3000,
  },
});
mem.flush();
await mem.add({
  text: "普通记忆：发布批次安排需要先确认内测用户名单与灰度批次时间表，再核对监控与告警记录。",
  title: "普通记忆：发布批次安排",
  kind: "note",
  scope: "project",
  priority: 4,
  source: "test",
  tags: ["normal-note"],
});
mem.flush();

// 复制真实插件 + sidecar（测试专用目录，不改源码）；sidecar 指定真实 engine/cli.mjs 与临时数据目录。
const runDir = mkDir(join(testRoot, "loomy-run"));
const pluginCopy = join(runDir, "agent-memory-loomy.mjs");
copyFileSync(pluginSrc, pluginCopy);
writeFileSync(
  join(runDir, "agent-memory-loomy.json"),
  JSON.stringify({ cli: cliPath, dataDir: D, node: process.execPath, agent: "loomy" }),
  "utf8",
);
const mod = await import(pathToFileURL(pluginCopy).href);
const plugin = await mod.default({ directory: P }, {});
check("Loomy 插件返回 V1 钩子（含 messages.transform/chat.message）", typeof plugin["experimental.chat.messages.transform"] === "function" && typeof plugin["chat.message"] === "function");

const out = {
  messages: [
    {
      info: { role: "user", id: "loomy-m1" },
      parts: [{ type: "text", text: "请检查发布批次的灰度安排与监控复核记录" }],
    },
  ],
};
const tStart = Date.now();
await plugin["experimental.chat.messages.transform"]({}, out);
const dur = Date.now() - tStart;
const text = (out.messages[0].parts || []).map((p) => (p && p.type === "text" ? p.text : "")).join("\n");
const rec = (await mem.dumpAll()).find((r) => r && Array.isArray(r.tags) && r.tags.includes("auto-conclusion") && String(r.text || "").includes("霁月发布结论"));
check(
  "Loomy messages.transform：autoConclusion=on 时同步 Codex 会话结论并写入当前项目域",
  !!rec && rec.origin && rec.origin.host === "codex" && rec.captureKind === "auto-conclusion" && rec.scope === "project" && dur < 8000,
  "dur=" + dur + "ms",
);
check(
  "Loomy 普通召回：注入普通笔记但不包含 auto-conclusion 结论正文（隔离生效）",
  text.includes("普通记忆") && text.includes("发布批次安排") && !text.includes("霁月发布结论") && !text.includes("<<auto-conclusion-handoff>>"),
  text.slice(0, 180),
);
const f = readConversationSyncFailures(D);
check("Loomy 成功同步后无失败计数", f.count === 0 && f.consecutive === 0, JSON.stringify(f));
try {
  await plugin.dispose();
} catch {}

console.log(`\nCONVERSATION SYNC LOOMY ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
