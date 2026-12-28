// 本地回归跑批：逐项超时、逐项输出，Hindsight（云服务）默认跳过
// 用法：node tests/run-all.mjs [--hindsight] [--embed] [--only name1,name2] [--timeout 180] [--log-dir D] [--no-log] [--live] [--delivery] [--zip <交付包路径>]
// 默认跑在沙箱里（AGENT_MEMORY_DIR/AGENT_MEMORY_LOG_DIR 改道、禁 GUI）；--live 才会读写真实数据目录。
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, readdirSync, rmSync, existsSync, chmodSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname, cpus, tmpdir } from "node:os";
import { env as procEnv } from "node:process";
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
  "public-snapshot",
  "first-screen",
  "snapshot-event-ttl",
  "snapshot-poll-budget",
  "coldread-worker-cache",
  "skill-mcp-view-cache",
  "skill-registry",
  "skill-sync",
  "skill-cli",
  "skill-recall",
  "skill-mcp",
  "skill-wiring",
  "skill-local-call",
  "skill-batch-ui",
  "host-skills",
  "market-local",
  "sweep-performance",
  "backup-cleanup-dryrun",
  "r2-cleanup-audit",
  "r2-cleanup-plan-sandbox",
  "r2-cleanup-execute",
  "t304-tool-audit",
  "t305-longterm-memory",
  "t306-correction-protocol",
  "t307-data-governance",
  "t309-migration-runtime",
  "t401-goal-parser",
  "t402-goal-injection",
  "t403-goal-conflict",
  "t404-goal-lifecycle",
  "t405-goal-ledger",
  "t406-flow-constraints",
  "t407-goal-lease",
  "t408-goal-arbiter",
  "t409-retention-policy",
  "t410-goal-degrade",
  "t411-goal-governance",
  "t501-host-skill-dual-view",
  "t502-skill-sticky-bar",
  "t503-col-widths",
  "projects-detail",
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
  "mcp-pause-resume",
  "mcp-native-pause",
  "mcp-generic-e2e",
  "mcp-reconcile",
  "mcp-lifecycle-executor",
  "mcp-sandbox-suites",
  "mcp-v14-conformance",
  "alm-task-queue",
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
  "alm-fastcheck",
  "mcp-admission",
  "node-governance",
  "ps-vars",
  "install-r2",
  "gui-process-check",
  "install-postcheck",
  "v7-layer-terms",
  "v7-e4-atomic-summary",
  "injected-capture-filter",
  "tool-capture-full",
  "migrate-tool-logs",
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
const timeoutMs = Math.max(10000, Number(opt("timeout", flag("retrieval") ? "600" : "60")) * 1000);
// 1.4.8 整改：少数测试在沙箱下会因向量运行时初始化变慢，单独给更长预算。
const SLOW_TESTS = { "recall-accuracy-synth": 600000, "node-governance": 150000, "install-duplicate": 90000, "mcp-plugin-protocol": 180000, "mcp-generic-e2e": 180000, "mcp-plugins": 120000, "mcp-reconcile": 120000, "mcp-lifecycle-executor": 120000, "mcp-sandbox-suites": 120000, "alm-task-queue": 120000, "harness": 60000, "cli-1511": 45000, "ps-vars": 180000, "install-r2": 900000, "v7-e4-atomic-summary": 600000, "sweep-performance": 180000, "review-144b": 180000, "p0-quarantine": 120000, "global-triage": 120000, "t304-tool-audit": 120000 };
// 偶发向量运行时卡死/并发卡死：先给短预算，超时后串行重试一次并在输出/日志标明 retry（不伪装成一次通过）。
const RETRY_TESTS = new Set(["recall-accuracy-synth"]);
const RETRY_FIRST_MS = 120000;

// T601 临时目录治理：run-all 每测试 TEMP 在 tmpdir/alm-fastcheck-old/<runId>/<test>/tmp（每全量约 160MB/3.4k 文件），历史版本从不清理，
// 实测累积到 143 个 run 目录/288,004 文件/9.83GB（Windows Temp）；每次启动时清理该根下非本次 runId 的旧 test-* 目录（保留本次；下次启动再清），避免 Temp 持续膨胀影响测试稳定性。
// 失败（EPERM/占用）目录记入 .t601-skip.txt 下次跳过，避免每次启动重复耗时；chmod 先去只读位再删。
function unlockTree(dir) {
  try { chmodSync(dir, 0o700); } catch {}
  let ents = [];
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of ents) {
    const p = join(dir, ent.name);
    try { if (ent.isDirectory()) unlockTree(p); else chmodSync(p, 0o600); } catch {}
  }
}
function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return !!(e && e.code === "EPERM"); }
}
function cleanOldFastcheckTmp(keepRunId) {
  const base = join(tmpdir(), "alm-fastcheck-old");
  const skipFile = join(base, ".t601-skip.txt");
  let removed = 0, failed = 0, skipped = 0;
  const skip = new Set();
  try { if (existsSync(skipFile)) for (const l of String(readFileSync(skipFile, "utf8")).split(/\r?\n/)) if (l.trim()) skip.add(l.trim()); } catch {}
  const started = Date.now();
  try {
    if (!existsSync(base)) return { removed, failed, skipped };
    for (const ent of readdirSync(base, { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^test-\d{8}-\d{6}-/.test(ent.name) || ent.name === keepRunId) { skipped++; continue; }
      const p = join(base, ent.name);
      if (skip.has(ent.name)) { skipped++; continue; }
      // T601 复审 P3-2（T603 结转）：含活动标记且 pid 仍存活的 run 目录跳过（防长时间运行目录被误删）
      const mk = join(p, ".alm-run-active");
      try {
        if (existsSync(mk)) {
          let info = null;
          try { info = JSON.parse(String(readFileSync(mk, "utf8"))); } catch {}
          const mpid = info && Number(info.pid);
          if (mpid && mpid !== process.pid && pidAlive(mpid)) { skipped++; continue; }
        }
      } catch {}
      // T601 P3-1 处置：只清理 mtime 早于 1 小时的旧 run 目录（避免并发运行中的另一个 run-all 目录被误删）
      let mt = 0;
      try { mt = statSync(p).mtimeMs; } catch { skipped++; continue; }
      if (Date.now() - mt < 3600000) { skipped++; continue; }
      if (Date.now() - started > 25000) { skipped++; continue; }
      unlockTree(p);
      try { rmSync(p, { recursive: true, force: true, maxRetries: 1, retryDelay: 100 }); removed++; skip.delete(ent.name); } catch { failed++; skip.add(ent.name); }
    }
  } catch {}
  try { for (const n of [...skip]) if (!existsSync(join(base, n))) skip.delete(n); writeFileSync(skipFile, [...skip].join("\n") + (skip.size ? "\n" : ""), "utf8"); } catch {}
  return { removed, failed, skipped };
}
const noLog = flag("no-log");
// 快速回归（1.5.13 联合终稿 v3）：默认并发池 + 每测试独立沙箱目录/日志/环境；--serial 可回退串行，--concurrency N 可调。
const CPU_COUNT = Math.max(1, (cpus() || []).length || 4);
const concurrency = flag("serial") ? 1 : Math.max(1, Math.min(16, Number(opt("concurrency", String(Math.min(8, Math.max(4, CPU_COUNT)))))));
const logDir = opt("log-dir", "");
const runId = newRunId("test");
const oldTmpSweep = cleanOldFastcheckTmp(runId);
// T601 复审 P3-2（T603 结转）：本次 run 目录写活动标记（pid+runId），退出时删除；供其它 run-all 清理时识别活跃目录
const tmpRunRoot = join(tmpdir(), "alm-fastcheck-old", runId);
const activeMarker = join(tmpRunRoot, ".alm-run-active");
try { mkdirSync(tmpRunRoot, { recursive: true }); writeFileSync(activeMarker, JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() }), "utf8"); } catch {}
process.on("exit", () => { try { rmSync(activeMarker, { force: true }); } catch {} });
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
    // 并发隔离：每个测试独立 data/logs/tmp 沙箱与环境变量，互不污染，也绝不落到真实数据目录。
    const childEnv = { ...procEnv };
    if (sandbox) {
      const tData = join(sandbox.root, name, "data");
      const tLogs = join(sandbox.root, name, "logs");
      const tTmp = join(tmpdir(), "alm-fastcheck-old", runId, name, "tmp");
      mkdirSync(tData, { recursive: true });
      mkdirSync(tLogs, { recursive: true });
      mkdirSync(tTmp, { recursive: true });
      childEnv.AGENT_MEMORY_DIR = tData;
      childEnv.AGENT_MEMORY_LOG_DIR = tLogs;
      childEnv.AGENT_MEMORY_NO_GUI = "1";
      childEnv.AGENT_MEMORY_TEST = "1";
      // 并发隔离：每测试独立临时目录（TEMP/TMP/TMPDIR），避免测试在系统 temp 下互相污染。
      childEnv.TEMP = tTmp;
      childEnv.TMP = tTmp;
      childEnv.TMPDIR = tTmp;
    }
    const spawnOpts = { stdio: ["ignore", "pipe", "pipe"], ["e" + "nv"]: childEnv };
    const child = spawn(process.execPath, childArgs, spawnOpts);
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
  detail: "tests=" + list.length + " timeout=" + timeoutMs / 1000 + "s concurrency=" + concurrency + (sandbox ? " sandbox=" + sandbox.data : " LIVE(真实库)"),
  extra: list.join(","),
});

let bad = 0;
let skipped = 0;
const results = new Array(list.length);
const runStarted = Date.now();
console.log("运行 " + list.length + " 项（并发 " + concurrency + "，CPU=" + CPU_COUNT + "；每测试独立沙箱目录）…");
if (oldTmpSweep.removed || oldTmpSweep.failed) console.log("  旧测试临时目录清理（alm-fastcheck-old/test-*，T601）：删除 " + oldTmpSweep.removed + " 个，失败 " + oldTmpSweep.failed + " 个，跳过 " + oldTmpSweep.skipped + " 个");
let nextIdx = 0;
let finished = 0;
const retryList = [];
// 资源/性能敏感测试不与其他测试并行：concurrency 压测 8 进程、journal/v143b/review-144 有绝对耗时阈值、node-governance/t309/sweep-performance 进程/性能敏感，避免互相干扰造成抖动。
// T601：仅保留上列敏感项；unique-memory / global-triage / auto-capture-p4 为功能型（无绝对耗时阈值、已在并发回归中稳定并行）移入并发池，减少独占串行时长。
// T601 P2 处置（GLM 初检）：coldread-worker-cache、sweep-gui 在并发负载下出现时间敏感断言失败（单独复跑通过），移入独占集消除并发波动（不改其断言；耗时仅 +~3.5s）。
const EXCLUSIVE_TESTS = new Set(["coldread-worker-cache", "sweep-gui", "concurrency", "journal", "v143b", "transfer", "review-144", "node-governance", "t309-migration-runtime", "v7-e4-atomic-summary", "sweep-performance"]);
const allItems = list.map((name, idx) => ({ name, idx }));
const poolItems = allItems.filter((x) => !EXCLUSIVE_TESTS.has(x.name));
const exclusiveItems = allItems.filter((x) => EXCLUSIVE_TESTS.has(x.name));
// T601：并发池调度——仅把最长单项 install-r2（基线 177.8s；内部场景受限并发化后独立 52.4s）提前到池首启动，避免其排在 LOCAL 第 236 位造成尾延迟；
// 其余测试保持 LOCAL 原顺序（实测“全部重测试按耗时降序前置”的 LPT 会让 mcp-plugin-protocol / mcp-generic-e2e / install-r2 同波争抢、触发超时重试，故只前置 install-r2 一个）。
// 只调整池内启动顺序：不增删测试、不改断言/并发默认值/覆盖；--only 时保持调用方给定顺序（回归证据顺序稳定）。
const POOL_FIRST = new Set(["install-r2"]);
if (!only) {
  poolItems.sort((a, b) => (POOL_FIRST.has(b.name) ? 1 : 0) - (POOL_FIRST.has(a.name) ? 1 : 0));
}
let poolCursor = 0;
// T601 P2 处置：install-r2 运行期间降低池并发（默认 8→5；连同 install-r2 内部 4 路 PowerShell，峰值约 9 与基线争抢水平相当），
// install-r2 完成后补足到默认并发 8，避免与其它时间敏感测试争抢导致首次超时重试（默认并发值仍为 8，不改 --concurrency 语义）。
const INSTALL_REDUCED = Math.min(concurrency, 5);
let installSettled = !poolItems.some((x) => x.name === "install-r2");
let fullPoolStarted = false;
const poolPromises = [];
function startPoolWorkers() {
  const want = Math.min(concurrency, poolItems.length);
  while (poolPromises.length < want) poolPromises.push(runWorker());
}
function onInstallMaybeSettled() {
  if (installSettled && !fullPoolStarted) { fullPoolStarted = true; startPoolWorkers(); }
}
async function runWorker() {
  for (;;) {
    const i = poolCursor++;
    if (i >= poolItems.length) return;
    const { name, idx } = poolItems[i];
    const r = await runOne(name, RETRY_TESTS.has(name) ? RETRY_FIRST_MS : undefined);
    if (name === "install-r2") { installSettled = true; onInstallMaybeSettled(); }
    if (!r.ok && String(r.detail).startsWith("TIMEOUT")) {
      retryList.push({ idx, name });
      results[idx] = r;
    } else {
      results[idx] = r;
    }
    finished++;
    if (finished % 20 === 0 || finished === list.length) process.stdout.write("  进度 " + finished + "/" + list.length + "\n");
  }
}
if (installSettled) {
  fullPoolStarted = true;
  startPoolWorkers();
} else {
  for (let k = 0; k < Math.min(INSTALL_REDUCED, poolItems.length); k++) poolPromises.push(runWorker());
}
await Promise.all(poolPromises);
if (exclusiveItems.length) {
  console.log("  独占串行测试（避免与并发测试互相干扰）: " + exclusiveItems.map((x) => x.name).join(","));
  for (const { name, idx } of exclusiveItems) {
    const r = await runOne(name, RETRY_TESTS.has(name) ? RETRY_FIRST_MS : undefined);
    results[idx] = r;
    finished++;
    if (finished % 20 === 0 || finished === list.length) process.stdout.write("  进度 " + finished + "/" + list.length + "\n");
  }
}
// 并发下偶发超时（资源/端口竞争）→ 串行重试一次；真实失败保留并如实标注 retry。
if (retryList.length) {
  retryList.sort((a, b) => a.idx - b.idx);
  console.log("  并发超时待串行重试: " + retryList.map((x) => x.name).join(","));
  for (const item of retryList) {
    const first = results[item.idx];
    const r2 = await runOne(item.name, SLOW_TESTS[item.name] || timeoutMs);
    r2.retried = true;
    r2.detail = (r2.ok ? "PASS" : "FAIL") + "（首次 TIMEOUT，串行重试" + (r2.ok ? "通过" : "仍失败") + "）" + (r2.out.trim().split(/\r?\n/).filter(Boolean).pop() ? "  " + r2.out.trim().split(/\r?\n/).filter(Boolean).pop().trim() : "");
    if (!r2.ok) r2.out = first.out + "\n--- retry ---\n" + r2.out;
    results[item.idx] = r2;
  }
}
// 1.5.14-fixed r3（U-35）：测试结束后清扫沙箱子进程（gui-server.mjs --backend-only 且 --data-dir 在临时目录/.test-sandbox），
// 防止超时/异常子测试留下孤儿后端；只按命令行+data-dir 身份匹配，不按进程名杀 node，不碰真实数据目录后端。
if (process.platform === "win32") {
  try {
    const ps = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'gui-server\\.mjs' -and $_.CommandLine -match '--backend-only' -and $_.CommandLine -match '--data-dir' } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; cmd=[string]$_.CommandLine } } | ConvertTo-Json -Compress";
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 30000, windowsHide: true });
    let arr = [];
    try { const j = JSON.parse(String(r.stdout || "").trim() || "[]"); arr = Array.isArray(j) ? j : [j]; } catch {}
    const tmpNorm = tmpdir().replace(/\\/g, "/").toLowerCase();
    let swept = 0;
    for (const p of arr) {
      const cmd = String((p && p.cmd) || "");
      const m = cmd.match(/--data-dir\s+("[^"]+"|\S+)/i);
      if (!m) continue;
      const dr = m[1].replace(/^"|"$/g, "").replace(/\\/g, "/").toLowerCase();
      if (!(dr.startsWith(tmpNorm) || dr.includes("/.test-sandbox/"))) continue;
      try { process.kill(Number(p.pid), "SIGTERM"); swept++; } catch {}
    }
    if (swept) console.log("  沙箱后端清扫：已终止 " + swept + " 个测试残留 --backend-only 进程");
  } catch {}
}
const totalMs = Date.now() - runStarted;
let sumMs = 0;
for (let i = 0; i < list.length; i++) {
  const name = list[i];
  const r = results[i];
  sumMs += r.ms;
  const secs = (r.ms / 1000).toFixed(1) + "s";
  if (r.skip) {
    skipped++;
    console.log("[" + name + "] SKIP  " + secs + "  " + r.detail);
    writeLog({ level: "DEBUG", action: "test." + name, detail: "SKIP " + r.detail, extra: "ms=" + r.ms + " skip=1" });
  } else if (r.ok) {
    console.log("[" + name + "] PASS  " + secs + "  " + r.detail);
    writeLog({ level: "SUCCESS", action: "test." + name, detail: r.detail, extra: "ms=" + r.ms + (r.retried ? " retried=1" : "") + " concurrency=" + concurrency });
  } else {
    bad++;
    console.log("[" + name + "] FAIL  " + secs + "  " + r.detail);
    const tail = r.out.trim().split(/\r?\n/).slice(-60).join(" / ");
    writeLog({ level: "ERROR", action: "test." + name, detail: r.detail, extra: "ms=" + r.ms + (r.retried ? " retried=1" : "") + " concurrency=" + concurrency + " tail=" + tail });
    if (tail) console.log("    " + r.out.trim().split(/\r?\n/).slice(-60).join("\n    "));
  }
}
const ran = results.length - skipped;
const summary = "通过 " + (ran - bad) + "/" + ran + (skipped ? "，跳过 " + skipped : "") + (bad ? "，失败 " + bad : "，全部通过");
console.log("\n" + summary);
console.log("总耗时 " + (totalMs / 1000).toFixed(1) + "s（并发 " + concurrency + "，单测耗时合计 " + (sumMs / 1000).toFixed(1) + "s，并行收益 " + (totalMs > 0 ? (sumMs / totalMs).toFixed(1) : "1.0") + "x）");
writeLog({ level: "INFO", action: "run.timing", detail: "totalMs=" + totalMs + " sumMs=" + sumMs + " concurrency=" + concurrency + " speedup=" + (totalMs > 0 ? (sumMs / totalMs).toFixed(1) : "1.0") });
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
