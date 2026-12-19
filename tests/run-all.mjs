// 本地回归跑批：逐项超时、逐项输出，Hindsight（云服务）默认跳过
// 用法：node tests/run-all.mjs [--hindsight] [--embed] [--only name1,name2] [--timeout 180] [--log-dir D] [--no-log] [--live] [--delivery] [--zip <交付包路径>]
// 默认跑在沙箱里（AGENT_MEMORY_DIR/AGENT_MEMORY_LOG_DIR 改道、禁 GUI）；--live 才会读写真实数据目录。
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { log as fileLog, newRunId } from "../engine/log.mjs";
import { openSandbox } from "../engine/paths.mjs";
import { setSandboxDataDir } from "../engine/paths.mjs";
import { markSandboxRoot, writeRunState, pruneSandboxes } from "../engine/sandbox-prune.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name) => argv.includes("--" + name);
const opt = (name, def) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

// 本地、无外部依赖的测试；顺序按依赖从轻到重
const LOCAL = [
  "smoke",
  "journal",
  "shard",
  "merge",
  "merge-ui",
  "session-scope",
  "gui-resize",
  "journal-guard",
  "fast-write",
  "import",
  "backup",
  "resilience",
  "mcp-smoke",
  "http-body",
  "http-smoke",
  "redact",
  "purge",
  "skills",
  "habits",
  "ladder",
  "project-merge",
  "associate",
  "jobs",
  "bundle-limits",
  "transfer",
  "gui-transfer",
  "sweep",
  "sweep-schedule",
  "log-paths",
  "sandbox-prune",
  "p0-baseline",
  "skill-registry",
  "skill-sync",
  "skill-cli",
  "skill-recall",
  "skill-mcp",
  "skill-wiring",
  "sweep-gui",
  "skill-gui",
  "model-integrity",
  "agent-config",
  "hook",
  "rules",
  "p0-dedupe",
  "plugin-source-p0",
  "p0-merged-render",
  "p0-budget",
  "memory-gate",
  "progress-format",
  "asset-ledger",
  "project-layout",
  "patrol",
  "patrol-api",
  "audit-log",
  "install-duplicate",
  "project-root",
  "distill-cross",
  "schema",
  "cache-length",
  "unique-memory",
  "version-sync",
  "paths-consistency",
  "review-regressions",
  "review-144",
  "review-144b",
  "review-146",
  "p0-adapters",
  "gui-smoke",
  "gui-singleton",
  "install-smoke",
  "inject-gate",
  "v143",
  "v143b",
  "harness",
  "concurrency",
  "cache-guard",
  "purge-pollution",
  "tx-reentrancy",
  "backfill-converge",
  "rules-index",
  "legacy-merge",
  "gc-domains",
  "p0-reconcile",
  "gui-selfcheck",
  "project-attribution",
  "opencode-freeze",
  "system-observe",
  "system-stability",
  "iron-snapshot",
  "coldread-audit",
  "runtime-guard",
  "golden",
  "recall-accuracy-synth",
  "recall-budget",
  "recall-cache",
  "budget-matrix",
  "budget-dynamic",
  "fix-1.4.8",
  "agent-truncation-matrix",
  "observe-coverage",
  "change-gate",
  "plan-selfcheck",
  "progress-generator",
  "governance",
  "p0-conflict",
  "p0-candidates",
  "p0-quarantine",
  "priority-recall",
  "global-triage",
  "channel-matrix",
  "auto-capture-sandbox",
  "auto-capture-p4",
  "auto-capture-ttl",
  "governance-sandbox",
  "rollback",
  "contract-consistency",
  "governance-bootstrap",
  "ledger",
  "mcp-gate",
  "p0-guard",
  "import-gate",
  "coldread-model-switch",
  "coldread-compact",
  "coldread-split",
  "host-model",
  "patrol-agent",
  "patrol-gui",
  "capture",
  "autodistill",
  "remember",
  "decision-grill",
  "habit-skill",
  "migrate-1.5.3",
  "command-matrix",
  "install-matrix",
  "baseline",
  "reuse-matrix",
  "old-files",
  "project-repair",
  "project-autobind",
  "mcp-plugins",
  "mcp-home",
  "mcp-install",
  "mcp-github",
  "mcp-plugin-protocol",
  "node-policy",
  "log-governance",
  "post-pack-clean",
  "governance-1511",
  "gui-menu",
  "cli-1511",
  "consistency",
  "cross-machine",
  "sandbox-s8",
  "sandbox-s9",
  "governance-rootfiles",
  "governance-isolation",
  "governance-gate",
  "permission-gate",
  "governance-1513",
  "conversation-sync",
  "conversation-sync-hosts",
  "conversation-sync-pi",
  "conversation-sync-loomy",
];

const extra = [];
if (flag("hindsight")) extra.push("hindsight"); // 云服务，默认不跑
if (flag("delivery")) extra.push("delivery-sandbox"); // 交付沙盘：需要 output 下已有 zip，默认不跑
if (flag("embed")) extra.push("embed-smoke"); // 需要本地模型
if (flag("retrieval")) extra.push("retrieval-1000"); // 1000 题召回验收（约 3 分钟）
if (flag("recall")) extra.push("recall-lengths"); // 4k–128k 分档召回验收
const only = opt("only", "");
const list = only
  ? only.split(",").map((s) => s.trim()).filter(Boolean)
  : [...LOCAL, ...extra];
const timeoutMs = Math.max(10000, Number(opt("timeout", flag("retrieval") ? "600" : "180")) * 1000);
// 1.4.8 整改：少数测试在沙箱下会因向量运行时初始化变慢，单独给更长预算。
const SLOW_TESTS = { "recall-accuracy-synth": 600000 };
// 偶发向量运行时卡死：先给短预算，超时后换新进程重试一次，并在输出/日志标明 retry（不伪装成一次通过）。
const RETRY_TESTS = new Set(["recall-accuracy-synth"]);
const RETRY_FIRST_MS = 120000;

const noLog = flag("no-log");
const logDir = opt("log-dir", "");
const runId = newRunId("test");
const hostName = hostname() || "local";
// 1.4.7 测试隔离（实测根因：测试曾直接写真实库、灌真实注入日志、还拉起 GUI）：
// 默认把库/日志/GUI 改道沙箱 .test-sandbox\<run>；只有显式 --live 才允许碰真实数据目录。
const sandboxBase = join(here, "..", ".test-sandbox");
const sandboxRoot = join(sandboxBase, runId);
if (!flag("live")) {
  markSandboxRoot(sandboxBase);
  writeRunState(sandboxRoot, {
    runId,
    startedAt: new Date().toISOString(),
    status: "running",
    pid: process.pid,
    procStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  });
}
const sandbox = flag("live") ? null : openSandbox(sandboxRoot);
const finalizeRun = (code) => {
  if (!sandbox) return;
  writeRunState(sandbox.root, {
    finishedAt: new Date().toISOString(),
    exitCode: code,
    status: code ? "fail" : "ok",
  });
  try {
    pruneSandboxes(sandboxBase);
  } catch {}
};
process.on("SIGINT", () => {
  finalizeRun(130);
  process.exit(130);
});

function writeLog(entry) {
  if (noLog) return null;
  return fileLog({
    logDir: logDir || undefined,
    category: "test",
    run: runId,
    host: hostName,
    ...entry,
  });
}

const zipArg = opt("zip", "");
function runOne(name, overrideMs) {
  return new Promise((resolve) => {
    const file = join(here, name + ".mjs");
    const started = Date.now();
    const childArgs = [file];
    if (name === "delivery-sandbox" && zipArg) childArgs.push("--zip", zipArg);
    const child = spawn(process.execPath, childArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const perTestMs = overrideMs || SLOW_TESTS[name] || timeoutMs;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve({ name, ok: false, ms: Date.now() - started, detail: "TIMEOUT " + perTestMs / 1000 + "s", out });
    }, perTestMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ name, ok: false, ms: Date.now() - started, detail: err.message, out });
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const lines = out.trim().split(/\r?\n/).filter(Boolean);
      const last = lines.length ? lines[lines.length - 1].trim() : "(no output)";
      const skip = code === 77;
      resolve({ name, ok: code === 0, skip, ms: Date.now() - started, detail: last, out });
    });
  });
}

writeLog({
  level: "INFO",
  action: "run.start",
  detail: "tests=" + list.length + " timeout=" + timeoutMs / 1000 + "s" + (sandbox ? " sandbox=" + sandbox.data : " LIVE(真实库)"),
  extra: list.join(","),
});

let bad = 0;
let skipped = 0;
const results = [];
for (const name of list) {
  // 每个测试自己的沙箱子目录：测试之间互不污染，也绝不落到真实数据目录。
  if (sandbox) setSandboxDataDir(join(sandbox.root, name, "data"));
  process.stdout.write(("[" + name + "] ").padEnd(22, " "));
  let r = await runOne(name, RETRY_TESTS.has(name) ? RETRY_FIRST_MS : undefined);
  if (!r.ok && RETRY_TESTS.has(name) && String(r.detail).startsWith("TIMEOUT")) {
    const firstDetail = r.detail;
    r = await runOne(name, SLOW_TESTS[name] || timeoutMs);
    r.retried = true;
    r.detail = (r.ok ? "PASS" : "FAIL") + "（首次 " + firstDetail + "，重试" + (r.ok ? "通过" : "仍失败") + "）" + (r.ok ? "  " + r.detail : "");
  }
  results.push(r);
  const secs = (r.ms / 1000).toFixed(1) + "s";
  if (r.skip) {
    skipped++;
    console.log("SKIP  " + secs + "  " + r.detail);
    writeLog({ level: "DEBUG", action: "test." + name, detail: "SKIP " + r.detail, extra: "ms=" + r.ms + " skip=1" });
  } else if (r.ok) {
    console.log("PASS  " + secs + "  " + r.detail);
    writeLog({ level: "SUCCESS", action: "test." + name, detail: r.detail, extra: "ms=" + r.ms + (r.retried ? " retried=1" : "") });
  } else {
    bad++;
    console.log("FAIL  " + secs + "  " + r.detail);
    const tail = r.out.trim().split(/\r?\n/).slice(-25).join(" / ");
    writeLog({ level: "ERROR", action: "test." + name, detail: r.detail, extra: "ms=" + r.ms + (r.retried ? " retried=1" : "") + " tail=" + tail });
    if (tail) console.log("    " + r.out.trim().split(/\r?\n/).slice(-25).join("\n    "));
  }
}

const ran = results.length - skipped;
const summary = "通过 " + (ran - bad) + "/" + ran + (skipped ? "，跳过 " + skipped : "") + (bad ? "，失败 " + bad : "，全部通过");
console.log("\n" + summary);
if (!flag("hindsight")) console.log("（Hindsight 为云服务，已跳过；需要时加 --hindsight）");
if (sandbox) console.log("沙箱（测试专用，不碰真实库）: " + sandbox.data);
else console.log("注意：本次 --live，测试直接操作真实数据目录。");
if (sandbox) {
  finalizeRun(bad ? 1 : 0);
}
writeLog({
  level: bad ? "ERROR" : "SUCCESS",
  action: "run.summary",
  detail: summary,
  extra: "skippedHindsight=" + !flag("hindsight") + " skipped=" + skipped,
});
if (!noLog) {
  const dir = logDir || join(here, "..", "logs");
  console.log("日志: " + join(dir, "agent-memory.log") + "  （本次 run=" + runId + "）");
}
process.exit(bad === 0 ? 0 : 1);