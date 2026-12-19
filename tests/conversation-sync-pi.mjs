// 1.5.13 Pi 扩展集成测试：首轮 --force 同步、无新增 --if-stale 快速跳过、5000ms 超时参数、结论不进入普通召回。
// 运行：node tests/conversation-sync-pi.mjs
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cliPath = join(root, "engine", "cli.mjs");
const testRoot = mkdtempSync(join(tmpdir(), "alm-conv-pi-"));
const DAY = 86400000;

const { openMemory } = await import(pathToFileURL(join(root, "engine", "memory-engine.mjs")).href);
const { readConversationSyncFailures } = await import(pathToFileURL(join(root, "engine", "conversation-sync.mjs")).href);
const piDefault = (await import(pathToFileURL(join(root, "adapters", "pi", "agent-memory.ts")).href)).default;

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
  const file = join(dir, "rollout-" + sessionId + ".jsonl");
  writeFileSync(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  return file;
}

const CONCL =
  "云朔缓存结论：离线缓存目录改为按日期分桶，清理策略保留最近七天数据，并压缩旧条目，同时把索引文件与校验记录一并归档，确保重建时顺序一致。";

const P = mkProject("pi");
const D = mkData("pi");
const codexRoot = mkDir(join(testRoot, "fx-codex"));
writeCodexSession(codexRoot, { sessionId: "pi-codex-s1", cwd: P, baseTs: Date.now() - 60000, assistantText: CONCL });
const mem = openMemory({ projectDir: P, dataDir: D });
await mem.config({
  apply: {
    autoConclusion: "on",
    autoCapture: "prompt",
    autoCaptureTtlDays: 30,
    autoCaptureDailyMax: 30,
    conversationRoots: { codex: codexRoot },
    conversationSyncBudgetMs: 3000,
  },
});
mem.flush();

const hooks = {};
const ctl = { dataDir: D, calls: [] };
const api = {
  registerCommand() {},
  on(name, fn) {
    hooks[name] = fn;
  },
};
api["exec"] = (cmd, args, opts) => {
  ctl.calls.push({ args: args.slice(), timeout: opts && opts.timeout });
  const real = [cliPath, ...args.slice(1), "--data-dir", ctl.dataDir];
  const r = spawnSync(process.execPath, real, {
    encoding: "utf8",
    timeout: (opts && opts.timeout) || 8000,
    windowsHide: true,
  });
  return { code: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
};
piDefault(api);
check("Pi 扩展注册 context/before_agent_start 钩子", typeof hooks.context === "function" && typeof hooks.before_agent_start === "function");

const oldCwd = process.cwd();
try {
  process.chdir(P);
  const ev1 = { messages: [{ role: "user", content: [{ type: "text", text: "请检查离线缓存目录的清理策略与归档顺序" }] }] };
  const t1 = Date.now();
  await hooks.context(ev1, { signal: null });
  const ms1 = Date.now() - t1;
  const sync1 = ctl.calls.find((c) => c.args.some((a) => String(a).includes("conversations")));
  check(
    "Pi context 前调用 conversations sync：--if-stale + 首轮 --force、超时 5000ms",
    !!sync1 && sync1.args.includes("--if-stale") && sync1.args.includes("--force") && sync1.timeout === 5000,
    JSON.stringify(sync1 && { args: sync1.args.slice(-4), timeout: sync1.timeout }),
  );
  const rec = (await mem.dumpAll()).find((r) => r && Array.isArray(r.tags) && r.tags.includes("auto-conclusion"));
  check(
    "Pi 首轮同步写入 Codex 会话结论（origin/captureKind/TTL 正确）",
    !!rec && rec.origin && rec.origin.host === "codex" && rec.captureKind === "auto-conclusion" && rec.scope === "project" && rec.ephemeral === true && Math.abs(Number(rec.expiresAt) - Number(rec.origin.capturedAt) - 30 * DAY) <= 5000 && ms1 < 5000,
    "dur=" + ms1 + "ms",
  );
  const ev1Out = await hooks.context(
    { messages: [{ role: "user", content: [{ type: "text", text: "请检查离线缓存目录的清理策略与归档顺序" }] }] },
    { signal: null },
  );
  check("Pi 普通注入不包含 auto-conclusion 结论正文（普通召回隔离）", !JSON.stringify(ev1Out || {}).includes("云朔缓存结论"));

  ctl.calls.length = 0;
  const ev2 = { messages: [{ role: "user", content: [{ type: "text", text: "继续检查离线缓存目录的清理策略与归档顺序" }] }] };
  const t2 = Date.now();
  await hooks.context(ev2, { signal: null });
  const ms2 = Date.now() - t2;
  const sync2 = ctl.calls.find((c) => c.args.some((a) => String(a).includes("conversations")));
  check(
    "Pi 无新增：第二轮不带 --force，--if-stale 快速跳过（耗时 <1500ms）",
    !!sync2 && sync2.args.includes("--if-stale") && !sync2.args.includes("--force") && ms2 < 1500,
    "dur2=" + ms2 + "ms calls=" + JSON.stringify(sync2 && sync2.args.slice(-4)),
  );
  const f = readConversationSyncFailures(D);
  check("Pi 成功同步后无失败计数", f.count === 0 && f.consecutive === 0, JSON.stringify(f));
} finally {
  process.chdir(oldCwd);
}

console.log(`\nCONVERSATION SYNC PI ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
