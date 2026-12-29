#!/usr/bin/env node
// agent-memory Web GUI + optional MCP HTTP endpoint, default loopback only.
// Usage: node gui-server.mjs [--port 8784] [--host 127.0.0.1] [--project DIR] [--data-dir DIR]
//        [--require-token] [--token TOKEN] [--token-file PATH]
// Endpoints: GUI static files + /api/*, POST /mcp (JSON-RPC), GET /health.
import { createServer, get as httpGet } from "node:http";
import { Worker } from "node:worker_threads";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, readdirSync, appendFileSync, statSync, unlinkSync, rmSync, renameSync } from "node:fs";
import { join, dirname, resolve, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, userInfo, tmpdir } from "node:os";
import { resolveDataDir, makeTempDir, testIsolationEnv } from "./paths.mjs";
import { layerOfRecord, layerLabel, layerLegend, layerCounts, parseConditionStringChecked, parseLayerFilter, composeRecordFilter, CONDITION_KEYS, LAYER_ORDER, LAYERS } from "./v7/terms.mjs";
import { maybeSweep, deepSweepDue, spawnSweep } from "./sweep-schedule.mjs";
import { runSweep, sweepStatus, sweepStatusFast, readSweepConfig, setSweepConfig } from "./sweep.mjs";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { createDispatcher, handleMessage } from "./mcp-core.mjs";
import { listPlugins, installPlugin, adoptPlugin, rollbackPlugin, probePlugin, inspectReservedPlugin, readPluginLog, pluginCapabilities, detectPlugin, setAgents, setAutostart, setGlobalEnabled, startPlugin, stopPlugin, pausePlugin, resumePlugin, uninstallPlugin, togglePlugin, updatePlugin, refreshPlugins, filterPlugins, readRegistry, reconcilePlugins, revalidateAdmission, readMcpOps } from "./mcp-plugins.mjs";
import { validatePluginStatic, admitPlugin, listTickets, latestTicket, revokeTicket as revokeAdmissionTicket, readMcpAudit, listToolsSummary, appendMcpAudit } from "./mcp-admission.mjs";
import { HOSTS } from "./mcp-hosts.mjs";
import { compareIronRules, isIronRule } from "./iron-rule.mjs";
import { isGlobalNonP0, GLOBAL_NON_P0_ERROR, p0LowValueReason, lowValueOf } from "./priority-policy.mjs";
import { collectBody } from "./http-body.mjs";
import { openMemory, DEFAULTS, OPTION_KEYS, evaluateRestartAdmission, PROCESS_STARTUP_RSS_MB, PHYSICAL_MEMORY_TOTAL_MB } from "./memory-engine.mjs";
import { readBoundRoots, resolveProjectIdentity } from "./project-identity.mjs";
import { estimateTokens, P0_BUDGET_TOKENS, P0_BUDGET_MIN, P0_BUDGET_MAX } from "./p0-budget.mjs";
import { doctor } from "./health.mjs";
import { createBackup, readPartialBackup, writePartialBackup } from "./backup.mjs";
import { auditLog, auditQuery, auditFacets } from "./audit.mjs";
import { basePriority, syncTargets } from "./skills.mjs";
import {
  listSkills as libListSkills,
  getSkill as libGetSkill,
  addSkill as libAddSkill,
  approveSkill as libApproveSkill,
  rejectSkill as libRejectSkill,
  updateSkill as libUpdateSkill,
  moveSkill as libMoveSkill,
  retireSkill as libRetireSkill,
  archiveSkill as libArchiveSkill,
  unarchiveSkill as libUnarchiveSkill,
  setSkillEnabled as libSetSkillEnabled,
  deleteSkill as libDeleteSkill,
  skillRegistryStats,
} from "./skill-registry.mjs";
import { syncSkill, unsyncSkill } from "./skill-sync.mjs";
import { recallSkills, renderSkillCard, writeSkillIndexFiles, skillLocalCallable, skillCallMode, skillCardSummary, skillAttachments } from "./skill-recall.mjs";
import { readPatrolConfig, savePatrolConfig, patrolConfigPath } from "./patrol-config.mjs";
import { prepareTask, listTasks, readTask, readResult, renderReport, stopTask, deleteTask } from "./patrol-agent.mjs";
import { detectHosts } from "./host-model.mjs";
import { submitMcpTestWithToken, readTestReportWithToken } from "./mcp-conformance.mjs";
import { isAlmPaused } from "./alm-task-queue.mjs";
import { skillUsageCounts } from "./skill-usage.mjs";
import { isToolLogRecord, toolLogExpired } from "./tool-log-policy.mjs";
import { scanHostSkills, runHostAction } from "./host-skills.mjs";
import { readMarketSources, writeMarketSources, DEFAULT_PLUGIN_REPOS, MARKET_TIMEOUT_MS, MAX_URL_BYTES, MAX_ZIP_BYTES, MAX_MARKET_FILES, MARKET_CACHE_TTL_MS } from "./market-sources.mjs";
import { resolveMarketSource } from "./market-source-resolver.mjs";
import { listMarketCatalog, previewMarketSkill, skillMarketInstall, skillMarketUninstall } from "./skill-market.mjs";
import { listMarketPlugins, setPluginRepos, normalizeRepoList } from "./plugin-market.mjs";
import { distillLadder, purgeLowValueGarbage } from "./habits.mjs";
import {
  listP0Candidates,
  listP0Conflicts,
  confirmP0Candidate,
  rejectP0Candidate,
  undoRejectP0Candidate,
  deferP0Candidate,
  mergeP0Candidates,
  resolveP0Conflict,
  coexistP0Candidate,
  countPending,
  restoreQuarantinedCandidates,
  reisolateQuarantinedCandidates,
  promoteQuarantinedCandidates,
  checkRuleConflictGate,
  P0_CONFLICT_PENDING,
} from "./p0-candidates.mjs";
import { associateProjects } from "./associate.mjs";
import { VERSION } from "./version.mjs";
import { readMigrationStatus, readMigrationReceipt, recheckPendingHosts, registerRuntimeHost, touchRuntimeHost } from "./migration-runtime.mjs";
import { selectExportRecords, toJson, toMarkdown, toBundleZip, parseImport, detectP0Records, sanitizeImportRecords, planP0Import, applyP0Plan, estimateP0Injection, buildImportReport } from "./transfer.mjs";
import { fetchLatestRelease, installLatestPlugin, compareVersions, normalizeTagVersion, isAllowedRepo, cleanupDownloadTemps } from "./mcp-github.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
// 1.6.0-fixed-r2 T805：/health 与 /api/runtime 暴露发布标记（releaseLabel/buildTag），供运行态核对 1.6.0-fixed-r2。
const RELEASE_META = (() => { try { return JSON.parse(readFileSync(join(ROOT, "project-meta.json"), "utf8")); } catch { return {}; } })();
const RELEASE_LABEL = String(RELEASE_META.releaseLabel || VERSION);
const BUILD_TAG = String(RELEASE_META.buildTag || "");

// 1.6.0 F5：市场条目公开字段（过滤 origin/inline content/staged 路径，避免泄露给前端）。
function marketEntryOut(e, sourceId, sourceType) {
  return {
    id: e.id,
    name: e.name,
    version: e.version || "0.0.0",
    summary: e.summary || "",
    triggers: Array.isArray(e.triggers) ? e.triggers : [],
    category: e.category || "未分类",
    files: (Array.isArray(e.files) ? e.files : []).map((f) => (typeof f === "string" ? { path: f } : { path: String(f.path || ""), ...(Number.isFinite(f.bytes) ? { bytes: f.bytes } : {}) })),
    sha256: e.sha256 || "",
    hasSha256: !!e.sha256,
    trust: e.trust || "community",
    sourceId,
    sourceType,
    installed: false,
  };
}
function marketErrorStatus(e) {
  const code = String((e && e.code) || "");
  if (["timeout", "network", "http-status", "redirect-too-many"].includes(code)) return 502;
  return 400;
}
const GUI_DIR = join(ROOT, "gui");

const githubJobs = new Map();
const githubNonces = new Map();
let githubActiveJob = "";

function githubNonceCleanup() {
  const now = Date.now();
  for (const [k, v] of githubNonces) if (!v || v.expires < now) githubNonces.delete(k);
  for (const [k, v] of githubJobs) if (v && v.finishedAt && now - Date.parse(v.finishedAt) > 15 * 60 * 1000) githubJobs.delete(k);
}
function githubAudit(dd, type, detail, ok = true) {
  try { auditLog(dd, { type, action: "gui", agent: "gui", ok, detail: String(detail || "").slice(0, 500) }); } catch {}
}
function githubErrorReply(reply, res, origin, e, fallback = 400) {
  const code = String((e && e.code) || "");
  const status = code === "rate-limit" || code === "refresh-cooldown" ? 429 : (code === "repo-not-allowed" || code === "repo-invalid" ? 400 : fallback);
  reply(res, status, { ok: false, code, error: String((e && e.message) || e), retryAfterMs: e && e.retryAfterMs ? e.retryAfterMs : undefined }, origin);
}

const argv = process.argv.slice(2);
// 1.5.13 R2 A29：只读基准沙箱模式（显式 --bench-sandbox）：跳过 reconcile/migrate/sweep、拒绝一切业务写路径（仅放行 --bench-allow-block 的 /api/__bench/block 负测控制）。
const benchSandbox = argv.includes("--bench-sandbox");
function argOf(name, def) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}

const rawPort = argOf("port", "8784");
const parsedPort = Number(rawPort);
let port = Number.isFinite(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8784;
// 1.6.0-fixed-r3：对外 Web 端口（Rust 网关 8784 等）；backend 仅监听内部端口，设置页默认显示对外端口而非 backend 端口
const rawPublicPort = argOf("public-port", "");
const parsedPublicPort = Number(rawPublicPort);
let publicPort = Number.isFinite(parsedPublicPort) && parsedPublicPort >= 1 && parsedPublicPort <= 65535 ? parsedPublicPort : port;
const host = argOf("host", "127.0.0.1");
const projectDir = argOf("project", process.cwd());
const dataDir = argOf("data-dir", undefined);
// 1.6.0 F6：宿主 Skill 根目录 home 覆盖（仅测试/多实例沙盘；生产默认 homedir）。
const skillsHome = argOf("skills-home", "");

function guiDataDir() {
  return resolveDataDir(dataDir);
}
function guiProjectIdentity(path) {
  return resolveProjectIdentity(path, { dataDir: guiDataDir() });
}

function isLoopbackName(name) {
  const n = String(name || "").toLowerCase();
  return n === "127.0.0.1" || n === "localhost" || n === "::1" || n === "[::1]";
}

// Host header must name the local machine and, when present, the exact port.
// This blocks DNS-rebinding: a page on evil.example resolving to 127.0.0.1 still sends Host: evil.example.
function hostAllowed(hostHeader) {
  const raw = String(hostHeader || "").trim();
  if (!raw) return false;
  let name = raw;
  let portPart = "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) return false;
    name = raw.slice(0, end + 1);
    portPart = raw.slice(end + 1).replace(/^:/, "");
  } else {
    const colon = raw.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(raw.slice(colon + 1))) {
      name = raw.slice(0, colon);
      portPart = raw.slice(colon + 1);
    }
  }
  if (!isLoopbackName(name)) return false;
  return !portPart || Number(portPart) === port || (pendingPort > 0 && Number(portPart) === pendingPort);
}

// A browser always sends Origin on cross-origin requests. Only loopback origins
// on the same port are accepted; anything else is rejected before any mutation.
function originAllowed(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!isLoopbackName(u.hostname)) return false;
    // 1.4.4 评审修复：不带端口的 origin 按协议默认端口（80/443）比对，
    // 否则 https://localhost 这类 origin 会绕过端口校验。
    const originPort = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return originPort === port || (pendingPort > 0 && originPort === pendingPort);
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    vary: "Origin",
  };
}

let token = typeof argOf("token", "") === "string" ? argOf("token", "") : "";
const tokenFileArg = typeof argOf("token-file", "") === "string" ? argOf("token-file", "") : "";
// 1.4.4 评审修复（P0-1/N1）：GUI 默认强制 token。autoGui 自动拉起的实例也会生成
// ~/.agent-memory/http.token（0600 + Windows icacls 限当前用户），但该 token 仅给 CLI/MCP；
// 浏览器页面不再拿到长期 token，只拿一次性 60s ticket 换 12h 会话令牌。
// 1.4.7：默认鉴权，避免 1.4.6 评审 P0-1 的“本机任意进程可写入”；
// memory gui 会自动带 fragment 打开授权链接；--no-auth 仅显式调试。
const noAuth = argv.includes("--no-auth");
const requireToken = !noAuth;
// R2：作为 Rust 网关的常驻 Node 后端运行：由网关负责单例/对外 pidfile/端口切换，后端只监听内部回环端口。
const backendOnly = argv.includes("--backend-only");
// 1.4.3 路由式端口切换：新端口先监听 → /health 通过 → 页面跳新端口 → 关旧端口（失败回滚）。
let pendingPort = 0;
let switching = false;
let tokenFile = "";
// 1.4.6（评审 P3-2）：ticket 通道已删除，只保留本机凭据 + 短期会话令牌。
const sessionTokens = new Map();
const SESSION_TTL_MS = 12 * 3600 * 1000;
function cleanupAuth() {
  const now = Date.now();
  for (const [k, v] of sessionTokens) if (!v || v.expiresAt <= now) sessionTokens.delete(k);
}
// 1.5.14：L3 操作者由 ALM 控制面通道派生，不采信请求体自报；GUI 页面会话下发 HttpOnly 会话 Cookie。
const UI_SESSION_TOKEN = randomBytes(24).toString("hex");
function hasUiSession(req) {
  const c = String((req && req.headers && req.headers.cookie) || "");
  return c.split(/;\s*/).some((x) => x === "alm_ui_session=" + UI_SESSION_TOKEN);
}
function actorFromRequest(req) {
  return hasUiSession(req) ? "gui-user" : "api";
}
if (requireToken) {
  tokenFile = tokenFileArg || join(resolveDataDir(dataDir), "http.token");
  if (!token) {
    if (existsSync(tokenFile)) {
      try {
        token = readFileSync(tokenFile, "utf8").trim();
      } catch {
        token = "";
      }
    }
    if (!token) {
      token = randomBytes(32).toString("hex");
      try {
        mkdirSync(dirname(tokenFile), { recursive: true });
        // wx：并发启动时只有一个进程能创建，另一个读回同一 token。
        writeFileSync(tokenFile, token + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        try {
          chmodSync(tokenFile, 0o600);
        } catch {
          // Windows and some mounts ignore mode
        }
      } catch {
        try {
          const existing = readFileSync(tokenFile, "utf8").trim();
          if (existing) token = existing;
        } catch {
          // 文件无法写：保留本次内存 token
        }
      }
    }
  }
}
if (noAuth) process.stderr.write("警告：GUI 以 --no-auth 启动，本机任何进程都可写入记忆。\n");

function tightenFileAcl(file) {
  if (!file) return;
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows / 特殊挂载忽略 mode
  }
  if (process.platform !== "win32") return;
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    return;
  }
  if (!user) return;
  try {
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", user + ":F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } catch (err) {
    // 评审 P2-14：权限收紧失败不能静默——token 可能暴露给同机其他用户。
    process.stderr.write("警告：http.token 权限收紧失败（" + String(err && err.message ? err.message : err) + "），同机其他用户可能可读。\n");
  }
}
if (requireToken && tokenFile) tightenFileAcl(tokenFile);

// 1.4.6（复评 P0-1）：浏览器凭据不再由未鉴权的 HTTP 响应下发。
// 启动时生成/读取 ~/.agent-memory/browser-auth.dat（0600 + icacls 限当前用户），
// 由 `memory gui` / start-gui.cmd 以 URL fragment（#k=...）打开页面；
// fragment 不会发送到服务器，首页 HTML 里不再出现任何可用凭据。
const guiAuthFile = join(resolveDataDir(dataDir), "browser-auth.dat");
let guiAuth = "";
if (requireToken) {
  try {
    guiAuth = readFileSync(guiAuthFile, "utf8").trim();
  } catch {
    guiAuth = "";
  }
  if (!guiAuth) {
    guiAuth = randomBytes(32).toString("hex");
    try {
      mkdirSync(dirname(guiAuthFile), { recursive: true });
      writeFileSync(guiAuthFile, guiAuth + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch {
      // 并发启动时另一个实例已创建：读回同一份凭据。
      try {
        const existing = readFileSync(guiAuthFile, "utf8").trim();
        if (existing) guiAuth = existing;
      } catch {
        // 无法落盘时保留本次内存凭据；memory gui 读不到文件会提示重新安装
      }
    }
  }
  if (guiAuth) tightenFileAcl(guiAuthFile);
}
function guiAuthOk(candidate) {
  if (!requireToken || !guiAuth) return false;
  const got = Buffer.from(String(candidate || ""), "utf8");
  const want = Buffer.from(guiAuth, "utf8");
  // 恒定时间比较：不因长度/前缀不同泄露凭据。
  return got.length === want.length && timingSafeEqual(got, want);
}
function issueSession() {
  cleanupAuth();
  const session = randomBytes(32).toString("hex");
  sessionTokens.set(session, { expiresAt: Date.now() + SESSION_TTL_MS });
  // 评审 P2-15：会话令牌设上限，防止反复兑换无限堆积。
  while (sessionTokens.size > 500) sessionTokens.delete(sessionTokens.keys().next().value);
  return session;
}

// 1.4.5：GUI 单例替换旧版本。旧 GUI 是 detached 进程，重启宿主不会杀掉它；
// 仅在「/health 确认是 agent-memory 且版本不一致」时按 pidfile 精确终止，避免长期跑旧版。
const guiPidFile = join(resolveDataDir(dataDir), "gui.pid");
function readGuiPid() {
  try {
    const j = JSON.parse(readFileSync(guiPidFile, "utf8"));
    const pid = Number(j && j.pid);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return pid;
      } catch {
        return 0;
      }
    }
  } catch {
    // 没有 pidfile（旧版本）或已失效
  }
  return 0;
}
function writeGuiPid() {
  try {
    mkdirSync(dirname(guiPidFile), { recursive: true });
    writeFileSync(guiPidFile, JSON.stringify({ pid: process.pid, backendPid: process.pid, version: VERSION, port, backendPort: port, at: Date.now() }), "utf8");
  } catch {
    // pidfile 写失败不影响 GUI
  }
}
function updateGuiBackendPid(newPid) {
  try {
    let cur = {};
    try { cur = JSON.parse(readFileSync(guiPidFile, "utf8")) || {}; } catch {}
    cur.backendPid = Number(newPid) || process.pid;
    cur.backendPort = port;
    if (!cur.pid) cur.pid = process.pid;
    if (!cur.version) cur.version = VERSION;
    if (!cur.port) cur.port = port;
    cur.at = Date.now();
    mkdirSync(dirname(guiPidFile), { recursive: true });
    writeFileSync(guiPidFile, JSON.stringify(cur), "utf8");
  } catch {}
}
// P1-4：换代成功后由旧进程原子更新 gui.pid（保留 pid/backendPort/port/version/server 等字段；单进程模式下 pid 为旧进程自己时同步替换）。
function updateGuiPidAfterRestart(newPid, oldPid) {
  try {
    let cur = {};
    try { cur = JSON.parse(readFileSync(guiPidFile, "utf8")) || {}; } catch {}
    if (Number(cur.pid) === Number(oldPid)) cur.pid = Number(newPid);
    cur.backendPid = Number(newPid);
    cur.backendPort = port;
    if (!cur.port) cur.port = port;
    if (!cur.version) cur.version = VERSION;
    cur.at = Date.now();
    mkdirSync(dirname(guiPidFile), { recursive: true });
    writeFileSync(guiPidFile, JSON.stringify(cur), "utf8");
  } catch {}
}
// P1-4：新后端若检测到自己正接管一个仍在运行的旧后端（gui.pid.backendPid 指向存活且非自身），不得单方面写 gui.pid，等旧进程确认后更新。
function backendTakeoverFromLiveOld() {
  try {
    const j = JSON.parse(readFileSync(guiPidFile, "utf8"));
    const old = Number(j && j.backendPid);
    if (Number.isInteger(old) && old > 0 && old !== process.pid) {
      try { process.kill(old, 0); return true; } catch { return false; }
    }
  } catch {}
  return false;
}

function tokenOk(req) {
  if (!requireToken) return true;
  try {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/export/download") {
      const row = exportTickets.get(String(u.searchParams.get("ticket") || ""));
      if (row && row.exp > Date.now()) return true;
    }
  } catch {}
  const h = String(req.headers.authorization || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const gotText = m[1].trim();
  cleanupAuth();
  if (sessionTokens.has(gotText)) return true;
  if (!token) return false;
  const got = Buffer.from(gotText);
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

// Web GUI 没有浏览器登录页，只允许回环地址；需要远程访问请用 MCP HTTP + token。
if (!isLoopbackName(host)) {
  process.stderr.write("拒绝启动 GUI：只允许回环地址（127.0.0.1 / localhost / ::1），远程请用 mcp-http.mjs\n");
  process.exit(1);
}

const dispatcher = createDispatcher({ projectDir, dataDir });
let guiMem = openMemory({ projectDir, dataDir });
const memCache = new Map();
let MAX_MEM_INSTANCES = 4;
function memFor(dir) {
  const key = String(dir || projectDir);
  if (memCache.has(key)) {
    const hit = memCache.get(key);
    memCache.delete(key);
    memCache.set(key, hit);
    return hit;
  }
  if (memCache.size >= MAX_MEM_INSTANCES) {
    const oldest = memCache.keys().next().value;
    const old = memCache.get(oldest);
    try {
      if (old && typeof old.flush === "function") old.flush();
    } catch {}
    memCache.delete(oldest);
  }
  if (key.startsWith("pid:")) {
    memCache.set(key, openMemory({ projectDir, dataDir, pid: key.slice(4) }));
  } else {
    memCache.set(key, openMemory({ projectDir: key, dataDir }));
  }
  return memCache.get(key);
}

// ── 1.5.13 R2 Node 根因治理（A23–A28b）：快照 worker / 内存看门狗 / 事件循环延迟 / 安全换代 ──
function ngArgvVal(name) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] && !String(process.argv[i + 1]).startsWith("--") ? process.argv[i + 1] : "";
}
const ngDelay = (ms) => new Promise((r) => setTimeout(r, ms));
const ngAdmissionCtx = { startupRssMB: PROCESS_STARTUP_RSS_MB, totalMemMB: PHYSICAL_MEMORY_TOTAL_MB, actor: "gui" };
const ngInitialCfg = await guiMem.config({ admissionContext: ngAdmissionCtx }).catch(() => ({ params: {} }));
const ngParams = (ngInitialCfg && ngInitialCfg.params) || {};
const ngStoredOpts = ngInitialCfg && ngInitialCfg.stored && typeof ngInitialCfg.stored === "object" ? ngInitialCfg.stored : {};
const ngNum = (v, def, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def; };
const nodeGuard = {
  startedAt: Date.now(),
  softMB: ngNum(ngArgvVal("node-soft-mb") || ngParams.nodeMemorySoftMB, 1024, 16, 8192),
  hardMB: ngNum(ngArgvVal("node-hard-mb") || ngParams.nodeMemoryHardMB, 2048, 16, 8192),
  graceMs: Math.max(0, ngArgvVal("node-memory-grace-ms") !== "" ? Number(ngArgvVal("node-memory-grace-ms")) || 0 : 30000),
  loopWindowMs: Math.max(50, Number(ngArgvVal("event-loop-window-ms")) || 5000),
  // 下面 4 项默认按 v1.4 计划（排水 10s / 等待新后端就绪 20s / 重绑 15s；settled 后仍需换代），仅测试可用参数缩短。
  drainWaitMs: Math.max(100, Number(ngArgvVal("node-drain-wait-ms")) || 10000),
  settleWaitMs: Math.max(100, Number(ngArgvVal("node-settle-wait-ms")) || 20000),
  readyWaitMs: Math.max(50, Number(ngArgvVal("node-restart-ready-ms")) || 20000),
  rebindWaitMs: Math.max(500, Number(ngArgvVal("node-rebind-wait-ms")) || 15000),
  // 整改方案 A25：首次部署默认 warn-only（仅告警不自动重启）；真实数据副本沙箱证明稳态低于硬线且沙箱硬重启用例通过后才切 restart。
  // P2-1：restartMode 不再直接采信配置，须经 ngStartupAdmission 准入（见下）。
  restartMode: "warn-only",
  restartRequestedMode: "warn-only",
  restartAdmission: null,
  // 1.5.13 新装首启自动闸门：仅全新安装（installer 写 node-auto-gate-pending.json）且未显式配置 nodeMemoryRestartMode 时，先 warn-only，稳定观察窗通过后自动写 restart；失败有限重试。
  autoGateStartMs: testIsolationEnv() && ngArgvVal("node-auto-gate-start-ms") !== "" ? Math.max(0, Number(ngArgvVal("node-auto-gate-start-ms")) || 0) : 30000,
  autoGateMs: testIsolationEnv() && ngArgvVal("node-auto-gate-ms") !== "" ? Math.max(100, Number(ngArgvVal("node-auto-gate-ms")) || 30000) : 30000,
  autoGateMaxAttempts: 3,
  autoGateFail: testIsolationEnv() && argv.includes("--node-auto-gate-fail"),
  autoGateForce: testIsolationEnv() && argv.includes("--node-auto-gate-force"),
  autoGate: { enabled: false, state: "not-needed", reason: "", startedAt: 0, deadlineAt: 0, evaluatedAt: 0, rssPeakMB: 0, rssLastMB: 0, softMB: 0, loopPeakP95Ms: 0, loopWindows: 0, samples: 0, attempts: 0, loopWindowsStart: 0, marker: "" },
  hardWarnActive: false,
  testSpawnFail: argv.includes("--node-test-spawn-fail"),
  memoryState: "normal",
  softActive: false,
  restarts: 0,
  restarting: false,
  draining: false,
  restartBlocked: false,
  recoveryPending: false,
  abort: false,
  activeWrites: 0,
  activeOps: 0,
  activeWriteRes: new Set(),
  lastCanceledAt: 0,
  lastFallbackAt: 0,
  lastWorkerRestartAt: 0,
  loopTimer: null,
  watchdogTimer: null,
  loop: monitorEventLoopDelay({ resolution: 10 }),
  loopProbe: { timer: null, lastAt: 0, maxOverdue: 0 },
  eventLoop: { windows: [], p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, peakP95Ms: 0, maxObservedMs: 0 },
};
if (nodeGuard.hardMB <= nodeGuard.softMB) nodeGuard.hardMB = Math.min(8192, nodeGuard.softMB + 1);
try {
  const mcm = Number(ngParams.nodeMemCacheMax);
  if (Number.isFinite(mcm)) MAX_MEM_INSTANCES = Math.min(8, Math.max(1, Math.round(mcm)));
} catch {}
if (benchSandbox) nodeGuard.restartMode = "warn-only";
// P2-1 restart 准入（启动）：请求模式来自 CLI --node-restart-mode 或配置；阈值显式性 = opts 显式 set 或 CLI --node-soft-mb/--node-hard-mb；
// 判据与 memory-engine.evaluateRestartAdmission 同一函数（128≤soft<hard≤8192、hard≤物理内存75%、soft≥启动RSS×1.25）。
const ngCliSoftMB = ngArgvVal("node-soft-mb");
const ngCliHardMB = ngArgvVal("node-hard-mb");
const ngStartupRequestedMode =
  (ngArgvVal("node-restart-mode") || ngParams.nodeMemoryRestartRequested || ngParams.nodeMemoryRestartMode) === "restart" ? "restart" : "warn-only";
const ngStartupAdmission = evaluateRestartAdmission({
  requestedMode: ngStartupRequestedMode,
  softMB: nodeGuard.softMB,
  hardMB: nodeGuard.hardMB,
  explicitSoft: Object.prototype.hasOwnProperty.call(ngStoredOpts, "nodeMemorySoftMB") || ngCliSoftMB !== "",
  explicitHard: Object.prototype.hasOwnProperty.call(ngStoredOpts, "nodeMemoryHardMB") || ngCliHardMB !== "",
  totalMemMB: PHYSICAL_MEMORY_TOTAL_MB,
  startupRssMB: PROCESS_STARTUP_RSS_MB,
});
// 测试隔离钩子（双重独立条件）：仅用于故意低阈值快速触发换代/风暴/在途迁移的既有测试夹具；生产环境无效。
// 条件 1：AGENT_MEMORY_TEST=1（testIsolationEnv）；条件 2：数据目录位于测试沙箱（.test-sandbox）或系统临时根；
// 条件 3：命令行显式 --node-restart-admission-fixture。真实用户 dataDir（~/.agent-memory）即使带标志且设 env 也不生效。
function ngFixtureSandboxDataDir() {
  try {
    const d = resolveDataDir(dataDir).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
    const tmp = tmpdir().replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
    return d.includes("/.test-sandbox/") || d === tmp || d.startsWith(tmp + "/");
  } catch { return false; }
}
const ngAdmissionFixtureBypass = testIsolationEnv() && argv.includes("--node-restart-admission-fixture") && ngFixtureSandboxDataDir();
if (ngAdmissionFixtureBypass && ngStartupAdmission.requestedMode === "restart") {
  ngStartupAdmission.admitted = true;
  ngStartupAdmission.degraded = false;
  ngStartupAdmission.effectiveMode = "restart";
  ngStartupAdmission.reasons = [];
  ngStartupAdmission.testFixtureBypass = true;
}
nodeGuard.restartRequestedMode = ngStartupAdmission.requestedMode;
nodeGuard.restartAdmission = ngStartupAdmission;
nodeGuard.restartMode = benchSandbox ? "warn-only" : ngStartupAdmission.effectiveMode;
const ngAdmissionDetail = (adm, actor, source) =>
  "actor=" + actor + (source ? " source=" + source : "") +
  " requestedMode=" + adm.requestedMode + " softMB=" + String(adm.softMB) + " hardMB=" + String(adm.hardMB) +
  " explicitSoft=" + adm.explicitSoft + " explicitHard=" + adm.explicitHard +
  " startupRssMB=" + String(adm.startupRssMB) + " totalMemMB=" + String(adm.totalMemMB) +
  " hardPhysicalLimitMB=" + String(adm.hardPhysicalLimitMB) + " softMinForStartupRssMB=" + String(adm.softMinForStartupRssMB) +
  " reasons=" + (adm.reasons.length ? adm.reasons.join(",") : "none") + " effectiveMode=" + adm.effectiveMode;
const ngDataDirResolved = resolveDataDir(dataDir);
const ngAutoGateMarker = join(ngDataDirResolved, "node-auto-gate.json");
const ngAutoGatePending = existsSync(join(ngDataDirResolved, "node-auto-gate-pending.json"));
let ngAutoGatePrev = null;
try { if (existsSync(ngAutoGateMarker)) ngAutoGatePrev = JSON.parse(readFileSync(ngAutoGateMarker, "utf8")); } catch {}
const ngExplicitRestartMode = Object.prototype.hasOwnProperty.call(ngStoredOpts, "nodeMemoryRestartMode");
const ngAutoGateAllowed = !benchSandbox && (!testIsolationEnv() || nodeGuard.autoGateForce);
const ngPrevAttempts = Math.max(0, Number(ngAutoGatePrev && ngAutoGatePrev.attempts) || (ngAutoGatePrev && ngAutoGatePrev.state ? 1 : 0));
nodeGuard.autoGate.marker = "node-auto-gate.json";
if (ngAutoGatePrev && ngAutoGatePrev.state === "passed" && ngExplicitRestartMode && ngStoredOpts.nodeMemoryRestartMode === "restart") {
  nodeGuard.autoGate.state = "already-passed";
  nodeGuard.autoGate.reason = String(ngAutoGatePrev.reason || "ok");
  nodeGuard.autoGate.evaluatedAt = Number(ngAutoGatePrev.evaluatedAt) || 0;
} else if (ngExplicitRestartMode) {
  nodeGuard.autoGate.state = "explicit-mode";
  nodeGuard.autoGate.reason = "nodeMemoryRestartMode 已显式配置";
} else if (!ngAutoGatePending) {
  nodeGuard.autoGate.state = "existing-install-skip";
  nodeGuard.autoGate.reason = "升级/既有安装无新装标记，不自动切换";
} else if (!ngAutoGateAllowed) {
  nodeGuard.autoGate.state = "not-needed";
  nodeGuard.autoGate.reason = "测试/只读基准环境不启用";
} else if (ngAutoGatePrev && ngAutoGatePrev.state === "passed") {
  if (ngPrevAttempts < nodeGuard.autoGateMaxAttempts) {
    nodeGuard.autoGate.enabled = true;
    nodeGuard.autoGate.state = "waiting-start";
    nodeGuard.autoGate.attempts = ngPrevAttempts;
    nodeGuard.autoGate.softMB = nodeGuard.softMB;
    nodeGuard.autoGate.reason = "marker-config-mismatch-retry";
  } else {
    nodeGuard.autoGate.state = "failed-terminal";
    nodeGuard.autoGate.attempts = ngPrevAttempts;
    nodeGuard.autoGate.reason = "marker-config-mismatch";
  }
} else if (ngAutoGatePrev && ngAutoGatePrev.state === "failed") {
  nodeGuard.autoGate.attempts = ngPrevAttempts;
  if (ngPrevAttempts < nodeGuard.autoGateMaxAttempts) {
    nodeGuard.autoGate.enabled = true;
    nodeGuard.autoGate.state = "waiting-start";
    nodeGuard.autoGate.softMB = nodeGuard.softMB;
    nodeGuard.autoGate.reason = "retry-after-failed";
  } else {
    nodeGuard.autoGate.state = "failed-terminal";
    nodeGuard.autoGate.reason = String(ngAutoGatePrev.reason || "failed");
  }
} else {
  nodeGuard.autoGate.enabled = true;
  nodeGuard.autoGate.state = "waiting-start";
  nodeGuard.autoGate.softMB = nodeGuard.softMB;
}
let snapshotWorker = null;
let snapshotCache = null;
let snapshotLastMsgAt = 0;
let snapshotWorkerStartedAt = 0;
let snapshotStopping = false;
let snapshotWaiters = [];
let snapshotPendingSince = 0;
let snapshotSeq = 0;
let snapshotPendingSeq = 0;
let snapshotComputedCount = 0;
let snapshotRefreshRequested = 0;
let snapshotLastComputedAt = 0;
let testHealthDelayUntil = 0; // 仅测试钩子（--node-test-health-delay-ms）：换代子进程监听后延迟 /health 通过，验证取消换代。
function snapshotArg(name, def) {
  const i = argv.indexOf("--" + name);
  const v = i >= 0 ? Number(argv[i + 1]) : NaN;
  return Number.isFinite(v) && v >= 0 ? v : def;
}
const SNAPSHOT_TTL_MS = snapshotArg("snapshot-ttl-ms", 5000);
const SNAPSHOT_WAIT_MS = snapshotArg("snapshot-wait-ms", 1500);
const SNAPSHOT_ROUTE_MAX_AGE_MS = snapshotArg("snapshot-route-max-age-ms", 150); // 网关轮询路由事件驱动新鲜度阈值（Rust 网关以 computedAt 计龄要求 <200ms；80ms 轮询下约每 2 次轮询触发一次 worker 计算）
const SNAPSHOT_TEST_DELAY_MS = snapshotArg("snapshot-test-delay-ms", 0);
function snapshotStringArg(name, def) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] && !String(argv[i + 1]).startsWith("--") ? String(argv[i + 1]) : def;
}
// T203：冷读 worker（按需启动）+ 60s 缓存 + 5–8s 超时（默认 8000ms）；测试可用参数缩短。
const COLDCACHE_TTL_MS = snapshotArg("coldread-cache-ttl-ms", 60000);
const COLDREAD_TIMEOUT_MS = snapshotArg("coldread-timeout-ms", 8000);
const COLDREAD_TEST_DELAY_MS = snapshotArg("coldread-test-delay-ms", 0);
const COLDREAD_DB_PATH = snapshotStringArg("coldread-db-path", "");
// P2-2：自动迁移子进程登记与观测（隐藏窗口 windowsHide:true；启动/完成/失败审计；纳入安全重启排水；/api/runtime nodeGuard.migrateWorker 暴露）。
let migrateChild = null;
let migrateState = { pid: 0, startedAt: 0, running: false, lastExitCode: null, lastError: "", lastExitAt: 0, lastSummary: null, killedByDrain: false };
function ngAudit(type, action, detail, extra = {}) {
  try { auditLog(resolveDataDir(dataDir), { type, action, agent: "gui", ok: true, detail: String(detail || "").slice(0, 500), ...(extra && typeof extra === "object" ? extra : {}) }); } catch {}
}
// P2-1：启动准入降级只写审计/告警，不改写 opts.json；warn-only 请求不触发。
if (!benchSandbox && ngStartupAdmission.applicable && ngStartupAdmission.degraded) {
  ngAudit("node.restart.degraded", "degraded", ngAdmissionDetail(ngStartupAdmission, "gui", "startup"));
}
if (ngAdmissionFixtureBypass && ngStartupAdmission.testFixtureBypass === true) {
  ngAudit("node.restart.admission-fixture", "bypass", "actor=gui source=startup reasons=test-isolation-fixture requestedMode=restart softMB=" + String(nodeGuard.softMB) + " hardMB=" + String(nodeGuard.hardMB) + " effectiveMode=" + nodeGuard.restartMode);
}
function summarizeMcpItems(items) {
  return (items || []).map((x) => ({
    id: x.id, state: x.state, pill: x.pill, running: x.running === true, paused: x.paused === true,
    pausedByUser: x.pausedByUser === true, serviceEnabled: x.serviceEnabled === true,
    lastHealth: x.lastHealth || "unknown", healthState: x.health && x.health.state ? x.health.state : "",
    guardState: x.guard && x.guard.state ? x.guard.state : "", admissionState: x.admissionState || "",
    needsRevalidate: x.needsRevalidate === true, integrationSuspended: x.integrationSuspended === true,
    legacyUnverified: x.legacyUnverified === true, version: x.version || "",
  }));
}
function settleSnapshotWaiters(value) {
  const list = snapshotWaiters;
  snapshotWaiters = [];
  for (const w of list) {
    try { clearTimeout(w.timer); } catch {}
    try { w.resolve(value); } catch {}
  }
}
function ensureSnapshotWorker() {
  if (snapshotWorker || snapshotStopping) return;
  try {
    const w = new Worker(new URL("./plugin-snapshot-worker.mjs", import.meta.url), {
      workerData: { dataDir: resolveDataDir(dataDir), home: homedir(), testDelayMs: SNAPSHOT_TEST_DELAY_MS },
    });
    snapshotWorker = w;
    snapshotLastMsgAt = 0;
    snapshotWorkerStartedAt = Date.now();
    w.on("message", (m) => {
      if (m && m.type === "snapshot") {
        if (m.seq !== undefined && Number(m.seq) !== snapshotPendingSeq) return; // T204：写后失效产生的旧在途结果丢弃
        snapshotComputedCount += 1;
        snapshotLastComputedAt = Number(m.computedAt) || Date.now();
        snapshotCache = { mcp: m.mcp, summary: m.summary, computedAt: Number(m.computedAt) || Date.now(), receivedAt: Date.now() };
        snapshotLastMsgAt = Date.now();
        snapshotPendingSince = 0;
        settleSnapshotWaiters(snapshotCache);
      } else if (m && m.type === "error") {
        if (m.seq !== undefined && Number(m.seq) !== snapshotPendingSeq) return;
        snapshotPendingSince = 0;
        ngAudit("node.snapshot.error", "error", "worker 快照失败: " + String((m && m.error) || "").slice(0, 300));
        settleSnapshotWaiters(null);
      }
    });
    w.on("error", () => {
      if (snapshotWorker === w) snapshotWorker = null;
      snapshotPendingSince = 0;
      snapshotPendingSeq = 0;
      settleSnapshotWaiters(null);
      ngAudit("node.snapshot.worker-restarted", "error", "worker error; restarting");
      setTimeout(ensureSnapshotWorker, 500).unref?.();
    });
    w.on("exit", () => {
      if (snapshotWorker === w) snapshotWorker = null;
      snapshotPendingSince = 0;
      snapshotPendingSeq = 0;
      settleSnapshotWaiters(null);
      if (!snapshotStopping) setTimeout(ensureSnapshotWorker, 500).unref?.();
    });
  } catch (e) {
    snapshotWorker = null;
  }
}
function refreshSnapshotNow(force = false) {
  ensureSnapshotWorker();
  try {
    if (!snapshotWorker) return false;
    if (snapshotPendingSince && force !== true) return true;
    snapshotSeq += 1;
    snapshotPendingSeq = snapshotSeq;
    snapshotPendingSince = Date.now();
    snapshotWorker.postMessage({ type: "refreshNow", seq: snapshotSeq });
    snapshotRefreshRequested += 1;
    return true;
  } catch {
    return false;
  }
}
function snapshotTelemetry() {
  return {
    computedCount: snapshotComputedCount,
    refreshRequested: snapshotRefreshRequested,
    pending: snapshotPendingSince > 0,
    lastComputedAt: snapshotLastComputedAt,
    routeMaxAgeMs: SNAPSHOT_ROUTE_MAX_AGE_MS,
    ttlMs: SNAPSHOT_TTL_MS,
  };
}
// T204：MCP 写操作后失效快照缓存并强制后台重算（新 seq 丢弃旧在途结果，随后 GET 等待新快照）。
function invalidateMcpViewCache() {
  snapshotCache = null;
  snapshotPendingSince = 0;
  snapshotPendingSeq = 0;
  refreshSnapshotNow(true);
}
function invalidateViewCachesForWrite(pathname) {
  if (pathname.startsWith("/api/skill-registry") || pathname.startsWith("/api/host-skills/action") || pathname.startsWith("/api/market/skills")) invalidateSkillViewCache();
  if (pathname.startsWith("/api/mcp-plugins") || pathname.startsWith("/api/mcp-admission") || pathname.startsWith("/api/market/plugins")) invalidateMcpViewCache();
}
function waitForSnapshot(ms) {
  return new Promise((resolve) => {
    const entry = { resolve, timer: null };
    entry.timer = setTimeout(() => {
      snapshotWaiters = snapshotWaiters.filter((x) => x !== entry);
      resolve(null);
    }, ms);
    if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
    snapshotWaiters.push(entry);
  });
}
async function ngSnapshot(opts = {}) {
  const now = Date.now();
  const maxAgeMs = Number.isFinite(Number(opts && opts.maxAgeMs)) ? Math.max(0, Number(opts.maxAgeMs)) : null;
  const ageOf = (s) => (s ? Math.max(0, now - Number(s.computedAt || s.receivedAt || 0)) : null);
  if (snapshotCache) {
    const receivedAgeMs = Math.max(0, now - Number(snapshotCache.receivedAt || snapshotCache.computedAt || 0));
    const computedAgeMs = Math.max(0, now - Number(snapshotCache.computedAt || snapshotCache.receivedAt || 0));
    const limit = maxAgeMs === null ? SNAPSHOT_TTL_MS : Math.min(SNAPSHOT_TTL_MS, maxAgeMs);
    const ageOk = maxAgeMs === null ? receivedAgeMs <= limit : computedAgeMs <= limit;
    if (ageOk) return { ...snapshotCache, stale: false, snapAgeMs: ageOf(snapshotCache) };
  }
  // TTL 到期（或网关轮询新鲜度超阈值）/无缓存：事件驱动请求 worker 刷新并等待 SNAPSHOT_WAIT_MS；超时返回旧快照并标 stale，不再主线程同步兜底。
  refreshSnapshotNow();
  const fresh = await waitForSnapshot(SNAPSHOT_WAIT_MS);
  if (fresh) return { ...fresh, stale: false, snapAgeMs: ageOf(fresh) };
  const old = snapshotCache;
  const snapAgeMs = ageOf(old);
  ngAudit("snapshot.stale", "stale", "快照刷新超时，返回旧快照 stale=true snapAgeMs=" + String(snapAgeMs), { snapAgeMs, stale: true });
  if (old) return { ...old, stale: true, snapAgeMs };
  return {
    mcp: { ok: true, enabled: true, refreshedAt: "", items: [], total: 0 },
    summary: { ok: true, summary: true, enabled: true, refreshedAt: "", total: 0, items: [] },
    computedAt: 0,
    receivedAt: Date.now(),
    stale: true,
    snapAgeMs: null,
  };
}
// T203 冷读 worker 管理（按需启动；缓存 TTL 60s；超时终止 worker 并返回 timeout/stale 状态）。
let coldreadWorker = null;
const coldreadCache = new Map();
const coldreadWaiters = new Map();
let coldreadSeq = 0;
function ensureColdreadWorker() {
  if (coldreadWorker) return coldreadWorker;
  try {
    const w = new Worker(new URL("./coldread-worker.mjs", import.meta.url), {
      workerData: { dbPath: COLDREAD_DB_PATH || "", testDelayMs: COLDREAD_TEST_DELAY_MS },
    });
    coldreadWorker = w;
    w.on("message", (m) => {
      if (!m || (m.type !== "result" && m.type !== "error")) return;
      const waiter = coldreadWaiters.get(m.id);
      if (!waiter) return;
      coldreadWaiters.delete(m.id);
      try { clearTimeout(waiter.timer); } catch {}
      if (m.type === "result") waiter.resolve({ ok: true, result: m.result });
      else waiter.resolve({ ok: false, error: String(m.error || "coldread worker error") });
    });
    const failAll = (err) => {
      for (const [id, waiter] of [...coldreadWaiters.entries()]) {
        coldreadWaiters.delete(id);
        try { clearTimeout(waiter.timer); } catch {}
        try { waiter.resolve({ ok: false, error: String(err || "coldread worker exited") }); } catch {}
      }
    };
    w.on("error", (e) => {
      if (coldreadWorker === w) coldreadWorker = null;
      if (coldreadWaiters.size) ngAudit("coldread.worker.error", "error", String((e && e.message) || e).slice(0, 300));
      failAll(String((e && e.message) || e));
    });
    w.on("exit", () => {
      if (coldreadWorker === w) coldreadWorker = null;
      if (coldreadWaiters.size) failAll("coldread worker exited");
    });
    return w;
  } catch (e) {
    coldreadWorker = null;
    return null;
  }
}
function requestColdreadWorker(days, timeoutMs) {
  const w = ensureColdreadWorker();
  if (!w) return Promise.resolve({ ok: false, error: "冷读 worker 不可用" });
  const id = ++coldreadSeq;
  return new Promise((resolve) => {
    const entry = { resolve, timer: null };
    entry.timer = setTimeout(() => {
      if (!coldreadWaiters.has(id)) return;
      coldreadWaiters.delete(id);
      try { w.terminate(); } catch {}
      if (coldreadWorker === w) coldreadWorker = null;
      resolve({ ok: false, timeout: true, code: "COLDREAD_TIMEOUT" });
    }, timeoutMs);
    if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
    coldreadWaiters.set(id, entry);
    try {
      w.postMessage({ type: "query", id, days });
    } catch (e) {
      coldreadWaiters.delete(id);
      try { clearTimeout(entry.timer); } catch {}
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}
function emptyColdreadResult(days) {
  return {
    pluginAlert: 0,
    split: { available: false, pluginSystemDrift: 0, hostSystemChange: 0, providerCacheMiss: 0, other: 0, events: [] },
    totals: { abnormal: 0, hotToCold: 0, modelSwitchCold: 0, compactCold: 0, longContext: 0, prefixChanged: 0, realCold: 0, hitPct: null },
    events: [],
    windowDays: days,
  };
}
function coldreadPayload(result, days, flags = {}) {
  const r = result || {};
  const split = r.split || {};
  const t = r.totals || {};
  return {
    ok: true,
    windowDays: days,
    days,
    pluginAlert: Number(r.pluginAlert) || 0,
    split: {
      available: split.available !== false,
      pluginSystemDrift: Number(split.pluginSystemDrift) || 0,
      hostSystemChange: Number(split.hostSystemChange) || 0,
      providerCacheMiss: Number(split.providerCacheMiss) || 0,
      other: Number(split.other) || 0,
    },
    abnormal: Number(t.abnormal) || 0,
    hotToCold: Number(t.hotToCold) || 0,
    modelSwitchCold: Number(t.modelSwitchCold) || 0,
    compactCold: Number(t.compactCold) || 0,
    longContext: Number(t.longContext) || 0,
    prefixChanged: Number(t.prefixChanged) || 0,
    realCold: Number(t.realCold) || 0,
    hitPct: t.hitPct === undefined ? null : t.hitPct,
    events: (Array.isArray(split.events) ? split.events : Array.isArray(r.events) ? r.events : []).slice(-10),
    cached: flags.cached === true,
    stale: flags.stale === true,
    timeout: flags.timeout === true,
    cacheAgeMs: flags.cacheAgeMs === undefined ? null : flags.cacheAgeMs,
    computedAt: flags.computedAt || null,
    cacheTtlMs: COLDCACHE_TTL_MS,
    timeoutMs: COLDREAD_TIMEOUT_MS,
    ...(flags.error ? { error: flags.error } : {}),
  };
}
// T204 Skill 视图缓存 + worker 后台刷新：默认 TTL 30s、首次等待 1500ms；过期先返回旧缓存并后台刷新；写操作失效。
const SKILL_VIEW_CACHE_TTL_MS = snapshotArg("skill-view-cache-ttl-ms", 30000);
const SKILL_VIEW_WAIT_MS = snapshotArg("skill-view-wait-ms", 1500);
const SKILL_VIEW_TEST_DELAY_MS = snapshotArg("skill-view-test-delay-ms", 0);
const skillViewCache = new Map();
const skillViewRefreshing = new Set();
const skillViewWaiters = new Map();
let skillViewWorker = null;
let skillViewSeq = 0;
let skillViewEpoch = 0;
const EMPTY_SKILL_STATS = { total: 0, byLevel: {}, byScope: {}, byStatus: {} };
function ensureSkillViewWorker() {
  if (skillViewWorker) return skillViewWorker;
  try {
    const w = new Worker(new URL("./skill-view-worker.mjs", import.meta.url), {
      workerData: { dataDir: resolveDataDir(dataDir), testDelayMs: SKILL_VIEW_TEST_DELAY_MS },
    });
    skillViewWorker = w;
    w.on("message", (m) => {
      if (!m || (m.type !== "result" && m.type !== "error")) return;
      const waiter = skillViewWaiters.get(m.id);
      if (!waiter) return;
      skillViewWaiters.delete(m.id);
      try { clearTimeout(waiter.timer); } catch {}
      if (m.type === "result") waiter.resolve({ ok: true, items: Array.isArray(m.items) ? m.items : [], stats: m.stats || EMPTY_SKILL_STATS, computedAt: Number(m.computedAt) || Date.now() });
      else waiter.resolve({ ok: false, error: String(m.error || "skill view worker error") });
    });
    const failAll = (err) => {
      for (const [id, waiter] of [...skillViewWaiters.entries()]) {
        skillViewWaiters.delete(id);
        try { clearTimeout(waiter.timer); } catch {}
        try { waiter.resolve({ ok: false, error: String(err || "skill view worker exited") }); } catch {}
      }
    };
    w.on("error", (e) => {
      if (skillViewWorker === w) skillViewWorker = null;
      if (skillViewWaiters.size) ngAudit("skill.view.worker.error", "error", String((e && e.message) || e).slice(0, 300));
      failAll(String((e && e.message) || e));
    });
    w.on("exit", () => {
      if (skillViewWorker === w) skillViewWorker = null;
      if (skillViewWaiters.size) failAll("skill view worker exited");
    });
    return w;
  } catch (e) {
    skillViewWorker = null;
    return null;
  }
}
function requestSkillViewWorker(params, timeoutMs) {
  const w = ensureSkillViewWorker();
  if (!w) return Promise.resolve({ ok: false, error: "Skill 视图 worker 不可用" });
  const id = ++skillViewSeq;
  return new Promise((resolve) => {
    const entry = { resolve, timer: null };
    entry.timer = setTimeout(() => {
      if (!skillViewWaiters.has(id)) return;
      skillViewWaiters.delete(id);
      try { w.terminate(); } catch {}
      if (skillViewWorker === w) skillViewWorker = null;
      resolve({ ok: false, timeout: true, code: "SKILL_VIEW_TIMEOUT" });
    }, timeoutMs);
    if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
    skillViewWaiters.set(id, entry);
    try {
      w.postMessage({ type: "query", id, params });
    } catch (e) {
      skillViewWaiters.delete(id);
      try { clearTimeout(entry.timer); } catch {}
      resolve({ ok: false, error: String((e && e.message) || e) });
    }
  });
}
function skillViewCacheSet(key, rec) {
  if (!skillViewCache.has(key) && skillViewCache.size >= 256) {
    const oldest = skillViewCache.keys().next().value;
    if (oldest !== undefined) skillViewCache.delete(oldest);
  }
  skillViewCache.set(key, rec);
}
function scheduleSkillViewRefresh(key, params) {
  if (skillViewRefreshing.has(key)) return;
  skillViewRefreshing.add(key);
  setImmediate(async () => {
    const epoch = skillViewEpoch;
    try {
      const r = await requestSkillViewWorker(params, Math.max(SKILL_VIEW_WAIT_MS, 5000));
      if (r.ok && epoch === skillViewEpoch) {
        skillViewCacheSet(key, { items: r.items, stats: r.stats, computedAt: r.computedAt });
      }
    } catch (e) {
      ngAudit("skill.view.refresh-error", "error", String((e && e.message) || e).slice(0, 200));
    } finally {
      skillViewRefreshing.delete(key);
    }
  });
}
async function getSkillView(key, params) {
  const now = Date.now();
  const hit = skillViewCache.get(key);
  if (hit) {
    const cacheAgeMs = Math.max(0, now - hit.computedAt);
    if (cacheAgeMs <= SKILL_VIEW_CACHE_TTL_MS) {
      return { items: hit.items, stats: hit.stats, computedAt: hit.computedAt, cached: true, stale: false, cacheAgeMs };
    }
    scheduleSkillViewRefresh(key, params);
    return { items: hit.items, stats: hit.stats, computedAt: hit.computedAt, cached: true, stale: true, cacheAgeMs };
  }
  const epoch = skillViewEpoch;
  const r = await requestSkillViewWorker(params, SKILL_VIEW_WAIT_MS);
  if (r.ok) {
    const rec = { items: r.items, stats: r.stats, computedAt: r.computedAt };
    if (epoch === skillViewEpoch) skillViewCacheSet(key, rec);
    return { ...rec, cached: false, stale: false, cacheAgeMs: 0 };
  }
  return {
    items: [],
    stats: EMPTY_SKILL_STATS,
    computedAt: null,
    cached: false,
    stale: true,
    timeout: r.timeout === true,
    error: r.timeout === true ? "Skill 视图加载超时（" + Math.round(SKILL_VIEW_WAIT_MS / 100) / 10 + "s），稍后重试" : String(r.error || "Skill 视图加载失败"),
    cacheAgeMs: null,
  };
}
function invalidateSkillViewCache() {
  skillViewEpoch += 1;
  skillViewCache.clear();
}
// 事件循环阻塞独立探针（25ms）：直接测量定时器实际回调间隔超出量。
// 根因：monitorEventLoopDelay 在阻塞结束与窗口采样同刻时样本可能尚未进入直方图就被 reset 切掉，
// 导致单次 120ms 阻塞偶发只观测到 ~20ms；探针 overdue 作为窗口 max/p95/p99 下界，避免偶发丢失。
const LOOP_PROBE_MS = 25;
function loopProbeTick() {
  try {
    const now = Date.now();
    const gap = nodeGuard.loopProbe.lastAt ? now - nodeGuard.loopProbe.lastAt : 0;
    const overdue = Math.max(0, gap - LOOP_PROBE_MS);
    if (overdue > nodeGuard.loopProbe.maxOverdue) nodeGuard.loopProbe.maxOverdue = overdue;
    nodeGuard.loopProbe.lastAt = now;
  } catch {}
}
function sampleEventLoopDelay() {
  try {
    const p = (q) => Math.round((nodeGuard.loop.percentile(q) / 1e6) * 100) / 100;
    const histMax = Math.round((nodeGuard.loop.max / 1e6) * 100) / 100;
    const probeMax = Math.round(Number(nodeGuard.loopProbe.maxOverdue) || 0);
    nodeGuard.loopProbe.maxOverdue = 0;
    const effMax = Math.max(histMax, probeMax);
    const lift = (v) => Math.max(v, Math.min(probeMax, effMax));
    const win = { at: Date.now(), p50Ms: p(50), p95Ms: lift(p(95)), p99Ms: lift(p(99)), maxMs: effMax };
    nodeGuard.loop.reset();
    const e = nodeGuard.eventLoop;
    e.windows.push(win);
    if (e.windows.length > 12) e.windows.shift();
    e.p50Ms = win.p50Ms; e.p95Ms = win.p95Ms; e.p99Ms = win.p99Ms; e.maxMs = win.maxMs;
    e.peakP95Ms = Math.max(Number(e.peakP95Ms) || 0, win.p95Ms);
    e.maxObservedMs = Math.max(Number(e.maxObservedMs) || 0, win.maxMs);
  } catch {}
}
function ngWriteAutoGateMarker(state, reason, extra = {}) {
  try {
    const g = nodeGuard.autoGate;
    mkdirSync(dirname(ngAutoGateMarker), { recursive: true });
    const body = {
      schema: 1,
      state,
      reason: String(reason || ""),
      evaluatedAt: g.evaluatedAt,
      samples: g.samples,
      rssPeakMB: g.rssPeakMB,
      rssLastMB: g.rssLastMB,
      softMB: g.softMB,
      hardMB: nodeGuard.hardMB,
      loopPeakP95Ms: g.loopPeakP95Ms,
      loopWindows: g.loopWindows,
      attempts: g.attempts,
      maxAttempts: nodeGuard.autoGateMaxAttempts,
      mode: state === "passed" ? "restart" : "warn-only",
      ...extra,
    };
    // 原子写：先写临时文件再改名，避免半截 marker 被启动对账误读。
    const text = JSON.stringify(body, null, 2) + "\n";
    const tmp = ngAutoGateMarker + ".tmp-" + process.pid;
    writeFileSync(tmp, text, "utf8");
    try { renameSync(tmp, ngAutoGateMarker); } catch { writeFileSync(ngAutoGateMarker, text, "utf8"); try { unlinkSync(tmp); } catch {} }
  } catch {}
}
function ngAutoGateTick(rssMB) {
  const g = nodeGuard.autoGate;
  if (!g.enabled || g.state !== "running") return;
  const r = Math.round(Number(rssMB || 0) * 10) / 10;
  g.samples += 1;
  g.rssPeakMB = Math.max(g.rssPeakMB, r);
  g.rssLastMB = r;
  if (Date.now() < g.deadlineAt) return;
  g.state = "evaluating";
  const allWins = Array.isArray(nodeGuard.eventLoop.windows) ? nodeGuard.eventLoop.windows : [];
  const wins = Math.max(0, allWins.length - g.loopWindowsStart);
  g.loopWindows = wins;
  g.loopPeakP95Ms = wins > 0 ? Math.max(...allWins.slice(-wins).map((w) => Number(w && w.p95Ms) || 0)) : 0;
  const reasons = [];
  if (nodeGuard.autoGateFail) reasons.push("forced-fail");
  if (g.samples < 1) reasons.push("no-samples");
  if (g.rssPeakMB >= nodeGuard.softMB) reasons.push("rss-over-soft");
  if (g.rssLastMB >= nodeGuard.softMB) reasons.push("rss-last-over-soft");
  if (wins < 1) reasons.push("no-event-loop-window");
  if (g.loopPeakP95Ms > 50) reasons.push("event-loop-p95-over-50ms");
  if (nodeGuard.hardWarnActive) reasons.push("hard-warn-triggered");
  if (!(nodeGuard.hardMB > nodeGuard.softMB)) reasons.push("invalid-budget");
  g.evaluatedAt = Date.now();
  g.reason = reasons.length ? reasons.join(",") : "ok";
  const detail = "attempt=" + g.attempts + " rssPeakMB=" + g.rssPeakMB + " softMB=" + nodeGuard.softMB + " loopPeakP95Ms=" + g.loopPeakP95Ms + " samples=" + g.samples + " windows=" + wins + " reason=" + g.reason;
  if (!reasons.length) {
    void (async () => {
      try {
        // P2-1：autoGate 切入 restart 前同受准入检查（以当前生效阈值显式持久化并校验物理内存/启动 RSS）；
        // 不通过则不写配置、不标记 passed，保持 warn-only 并审计 degraded。
        const gateAdmission = evaluateRestartAdmission({
          requestedMode: "restart",
          softMB: nodeGuard.softMB,
          hardMB: nodeGuard.hardMB,
          explicitSoft: true,
          explicitHard: true,
          totalMemMB: PHYSICAL_MEMORY_TOTAL_MB,
          startupRssMB: PROCESS_STARTUP_RSS_MB,
        });
        if (!gateAdmission.admitted) {
          nodeGuard.restartMode = "warn-only";
          nodeGuard.restartRequestedMode = "restart";
          nodeGuard.restartAdmission = gateAdmission;
          g.state = "failed";
          g.reason = "restart-admission:" + gateAdmission.reasons.join(",");
          g.evaluatedAt = Date.now();
          ngWriteAutoGateMarker("failed", g.reason);
          ngAudit("node.restart.degraded", "degraded", ngAdmissionDetail(gateAdmission, "gui", "auto-gate"));
          ngAudit("node.restart.gate-failed", "failed", detail + " reason=" + g.reason + " mode=warn-only");
          return;
        }
        // P0/GLM F8：先持久化配置（显式 mode+阈值），再写 passed 标记；若在两步之间崩溃，下次启动因无 passed 标记而重跑闸门。
        await guiMem.config({ apply: { nodeMemoryRestartMode: "restart", nodeMemorySoftMB: nodeGuard.softMB, nodeMemoryHardMB: nodeGuard.hardMB } });
        nodeGuard.restartMode = "restart";
        nodeGuard.restartRequestedMode = "restart";
        nodeGuard.restartAdmission = gateAdmission;
        g.state = "passed";
        ngWriteAutoGateMarker("passed", g.reason);
        ngAudit("node.restart.gate-passed", "passed", detail + " mode=restart softMB=" + nodeGuard.softMB + " hardMB=" + nodeGuard.hardMB);
      } catch (e) {
        g.state = "failed";
        g.reason = "persist-failed:" + String((e && e.message) || e).slice(0, 120);
        ngWriteAutoGateMarker("failed", g.reason);
        ngAudit("node.restart.gate-failed", "failed", "attempt=" + g.attempts + " rssPeakMB=" + g.rssPeakMB + " softMB=" + nodeGuard.softMB + " loopPeakP95Ms=" + g.loopPeakP95Ms + " samples=" + g.samples + " windows=" + wins + " reason=" + g.reason + " mode=warn-only");
      }
    })();
    return;
  }
  g.state = "failed";
  ngWriteAutoGateMarker("failed", g.reason);
  ngAudit("node.restart.gate-failed", "failed", detail + " mode=warn-only");
}
function nodeGuardView() {
  const m = process.memoryUsage();
  const round = (v) => Math.round((Number(v) / 1048576) * 10) / 10;
  const stateAgeMs = snapshotCache ? Math.max(0, Date.now() - Number(snapshotCache.receivedAt || snapshotCache.computedAt || 0)) : null;
  return {
    startedAt: nodeGuard.startedAt,
    graceMs: nodeGuard.graceMs,
    rssMB: round(m.rss), heapUsedMB: round(m.heapUsed), externalMB: round(m.external), arrayBuffersMB: round(m.arrayBuffers),
    softMB: nodeGuard.softMB, hardMB: nodeGuard.hardMB, memoryState: nodeGuard.memoryState, restarts: nodeGuard.restarts,
    restartBlocked: nodeGuard.restartBlocked === true, draining: nodeGuard.draining === true, restarting: nodeGuard.restarting === true, recoveryPending: nodeGuard.recoveryPending === true,
    restartMode: nodeGuard.restartMode,
    restartRequestedMode: nodeGuard.restartRequestedMode,
    restartAdmission: nodeGuard.restartAdmission,
    autoGate: { enabled: nodeGuard.autoGate.enabled, state: nodeGuard.autoGate.state, reason: nodeGuard.autoGate.reason, rssPeakMB: nodeGuard.autoGate.rssPeakMB, softMB: nodeGuard.autoGate.softMB, loopPeakP95Ms: nodeGuard.autoGate.loopPeakP95Ms, loopWindows: nodeGuard.autoGate.loopWindows, samples: nodeGuard.autoGate.samples, attempts: nodeGuard.autoGate.attempts, maxAttempts: nodeGuard.autoGateMaxAttempts, evaluatedAt: nodeGuard.autoGate.evaluatedAt, marker: nodeGuard.autoGate.marker },
    migrateWorker: { running: !!migrateState.running, pid: migrateState.pid, startedAt: migrateState.startedAt, lastExitCode: migrateState.lastExitCode, lastError: migrateState.lastError, lastExitAt: migrateState.lastExitAt, lastSummary: migrateState.lastSummary, killedByDrain: migrateState.killedByDrain === true },
    eventLoopLagMs: { p50Ms: nodeGuard.eventLoop.p50Ms, p95Ms: nodeGuard.eventLoop.p95Ms, p99Ms: nodeGuard.eventLoop.p99Ms, maxMs: nodeGuard.eventLoop.maxMs, peakP95Ms: nodeGuard.eventLoop.peakP95Ms, maxObservedMs: nodeGuard.eventLoop.maxObservedMs, windows: nodeGuard.eventLoop.windows.slice() },
    backend: { reachable: snapshotCache ? stateAgeMs !== null && stateAgeMs <= SNAPSHOT_TTL_MS : Date.now() - nodeGuard.startedAt <= 2000, stateAgeMs },
  };
}

const NG_RESTART_WINDOW_MS = 10 * 60 * 1000;
const NG_STORM_MAX = 3;
const NG_COOLDOWN_MS = 60000;
function ngRestartHistoryFile() { return join(resolveDataDir(dataDir), "logs", "node-restarts.json"); }
function ngReadRestartHistory() {
  try { const a = JSON.parse(readFileSync(ngRestartHistoryFile(), "utf8")); return Array.isArray(a) ? a.map(Number).filter(Number.isFinite) : []; } catch { return []; }
}
function ngRecordRestart(now) {
  const arr = ngReadRestartHistory().filter((t) => now - t < NG_RESTART_WINDOW_MS);
  arr.push(now);
  try { mkdirSync(dirname(ngRestartHistoryFile()), { recursive: true }); writeFileSync(ngRestartHistoryFile(), JSON.stringify(arr), "utf8"); } catch {}
  return arr.length;
}
function ngClearRestartHistory() {
  try { mkdirSync(dirname(ngRestartHistoryFile()), { recursive: true }); writeFileSync(ngRestartHistoryFile(), "[]", "utf8"); } catch {}
}
// 显式恢复时把新预算显式传给换代子进程，避免父进程启动参数中的旧 --node-soft-mb/--node-hard-mb 覆盖刚持久化的新阈值。
function ngSpawnArgsWithBudget(softMB, hardMB) {
  const args = process.argv.slice(1);
  for (const flag of ["--node-soft-mb", "--node-hard-mb"]) {
    const i = args.indexOf(flag);
    if (i >= 0) args.splice(i, 2);
  }
  return args.concat(["--node-soft-mb", String(softMB), "--node-hard-mb", String(hardMB)]);
}
function ngProbeHealthPid(targetPort, wantPid) {
  return new Promise((resolve) => {
    const req = httpGet({ host: "127.0.0.1", port: targetPort, path: "/health", timeout: 1000 }, (res) => {
      let raw = "";
      res.on("data", (c) => { if (raw.length < 4096) raw += c; });
      res.on("end", () => {
        try { const j = JSON.parse(raw); resolve(!!(j && j.name === "agent-memory" && (Number(j.pid) === Number(wantPid) || Number(j.backendPid) === Number(wantPid)))); } catch { resolve(false); }
      });
    });
    req.on("timeout", () => { try { req.destroy(); } catch {} resolve(false); });
    req.on("error", () => resolve(false));
  });
}
async function triggerSafeRestart(reason, restartOpts = {}) {
  if (benchSandbox) return;
  const force = restartOpts && restartOpts.force === true;
  const forceActor = restartOpts && restartOpts.actor ? String(restartOpts.actor) : "gui";
  if (nodeGuard.restarting) return;
  if (nodeGuard.restartBlocked && !force) return;
  const now = Date.now();
  if (!force && now - nodeGuard.lastCanceledAt < NG_COOLDOWN_MS) return;
  if (force) {
    // 显式恢复（POST /api/node-guard/recover，经认证）：保持 restartBlocked 直到新后端 /health 就绪，
    // 期间不提前清空风暴历史（只在成功后提交）；新阈值由 spawnArgs 传给换代子进程（重启后不回落到旧 CLI 参数）。
  } else {
    const count = ngRecordRestart(now);
    if (count > NG_STORM_MAX) {
      nodeGuard.restartBlocked = true;
      nodeGuard.memoryState = "restart-blocked";
      nodeGuard.draining = true;
      ngAudit("node.restart.blocked", "blocked", "10分钟内>=3次硬触发，进入只读降级；可调高 nodeMemorySoftMB/nodeMemoryHardMB 后通过 GUI“解除只读并重启”或 POST /api/node-guard/recover 恢复");
      return;
    }
  }
  nodeGuard.restarting = true;
  nodeGuard.draining = true;
  nodeGuard.abort = false;
  nodeGuard.memoryState = "draining-restart";
  const t0 = Date.now();
  const rss0 = Math.round(process.memoryUsage().rss / 1048576);
  const oldPid = process.pid;
  ngAudit("node.restart.draining", "start", "reason=" + String(reason || "hard") + " rssMB=" + rss0);
  const migratePending = () => !!(migrateState.running || migrateChild);
  // P1-3：拒绝新写已由请求入口 503 拦截；这里统计在途写 + 在途插件操作，最多等 drainWaitMs（默认 10s）。
  while ((nodeGuard.activeWrites > 0 || nodeGuard.activeOps > 0) && Date.now() - t0 < nodeGuard.drainWaitMs) await ngDelay(100);
  if (nodeGuard.activeWrites > 0 || nodeGuard.activeOps > 0) {
    nodeGuard.abort = true;
    let writeAborted = 0, writeAlreadySent = 0, opAborted = 0;
    for (const r of nodeGuard.activeWriteRes) {
      if (!r.writableEnded && !r.headersSent) {
        try { reply(r, 503, { ok: false, code: "backend-restarting", error: "Node 后端内存达到硬上限，正在安全重启", retryAfterMs: 1000 }, ""); writeAborted++; } catch {}
      } else writeAlreadySent++;
    }
    for (const op of mcpOps.values()) {
      if (op && op.status === "running") {
        op.canceled = true;
        op.cancelPendingReconcile = true;
        op.state = "aborted";
        op.error = "backend-restarting";
        op.updatedAt = Date.now();
        opAborted++;
        ngAudit("node.op.aborted", "op", "operationId=" + op.operationId + " id=" + op.id + " action=" + op.action + " actionState=" + op.state, { operationId: op.operationId, pluginId: op.id });
      }
    }
    ngAudit("node.op.aborted", "timeout", "waitMs=" + nodeGuard.drainWaitMs + " writes=" + nodeGuard.activeWrites + " ops=" + nodeGuard.activeOps + " abortedResponses=" + writeAborted + " alreadySent=" + writeAlreadySent + " abortedOps=" + opAborted);
    try { publishMcpState("aborted", { reason: "backend-restarting", ops: opAborted }); } catch {}
    // 必须等处理函数真正结束（settled）后才 flush、记审计、进入换代；若长时间不 settled，则取消本次换代恢复服务。
    const settleDeadline = Date.now() + nodeGuard.settleWaitMs;
    while ((nodeGuard.activeWrites > 0 || nodeGuard.activeOps > 0) && Date.now() < settleDeadline) await ngDelay(50);
  }
  if (nodeGuard.activeWrites > 0 || nodeGuard.activeOps > 0) {
    nodeGuard.abort = false;
    nodeGuard.restarting = false;
    nodeGuard.lastCanceledAt = Date.now();
    if (force) {
      nodeGuard.draining = true;
      nodeGuard.restartBlocked = true;
      nodeGuard.memoryState = "restart-blocked";
      nodeGuard.recoveryPending = false;
    } else {
      nodeGuard.draining = false;
      nodeGuard.memoryState = process.memoryUsage().rss / 1048576 >= nodeGuard.softMB * 0.9 ? "soft" : "normal";
    }
    updateGuiBackendPid(process.pid);
    ngAudit("node.restart.canceled", "canceled", "reason=in-flight-not-settled writes=" + nodeGuard.activeWrites + " ops=" + nodeGuard.activeOps + " oldPid=" + oldPid);
    ngAudit("node.restart.pid-restored", "canceled", "gui.pid.backendPid 恢复为旧进程 " + process.pid);
    if (force) ngAudit("node.restart.recovery-failed", "failed", "reason=in-flight-not-settled oldPid=" + oldPid + " history=kept blocked=true actor=" + forceActor);
    return;
  }
  // P2-4 方案甲：在途迁移子进程不终止、不设 10s 上限，等其自然完成后才换代（迁移无外部客户端等待；避免中断到一半的写入）。
  if (migratePending()) {
    const migrateWaitedFrom = Date.now();
    while (migratePending()) await ngDelay(100);
    ngAudit("node.restart.migrate-waited", "waited", "waitedMs=" + (Date.now() - migrateWaitedFrom) + " lastExitCode=" + String(migrateState.lastExitCode));
  }
  try { dispatcher.syncAll(); } catch {}
  // 停止接受新连接并关闭监听；保留旧进程直到新后端就绪或被取消后重绑。
  await new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    try { server.close(fin); } catch { fin(); }
    setTimeout(() => { try { if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch {} }, 100).unref?.();
    setTimeout(fin, 1500).unref?.();
  });
  let child = null;
  if (!nodeGuard.testSpawnFail) {
    try {
      child = spawn(process.execPath, (restartOpts && Array.isArray(restartOpts.spawnArgs) ? restartOpts.spawnArgs : process.argv.slice(1)), { detached: true, stdio: "ignore", windowsHide: true });
    } catch {}
  }
  let ready = false;
  const readyDeadline = Date.now() + nodeGuard.readyWaitMs;
  while (child && child.pid && Date.now() < readyDeadline) {
    if (await ngProbeHealthPid(port, child.pid)) { ready = true; break; }
    await ngDelay(150);
  }
  if (ready) {
    updateGuiPidAfterRestart(child.pid, oldPid);
    nodeGuard.restarts += 1;
    nodeGuard.restarting = false;
    nodeGuard.draining = false;
    nodeGuard.memoryState = "normal";
    if (force) {
      nodeGuard.restartBlocked = false;
      nodeGuard.recoveryPending = false;
      ngClearRestartHistory();
      ngAudit("node.restart.recovery-committed", "committed", "oldPid=" + oldPid + " newPid=" + child.pid + " softMB=" + nodeGuard.softMB + " hardMB=" + nodeGuard.hardMB + " history=cleared actor=" + forceActor);
    }
    ngAudit("node.restart.recovered", "recovered", "oldPid=" + oldPid + " newPid=" + child.pid + " rssMB=" + rss0 + " elapsedMs=" + (Date.now() - t0));
    try { child.unref(); } catch {}
    setTimeout(() => process.exit(0), 50);
    return;
  }
  // 取消前先复查一次新进程是否其实已就绪（P1-4）。
  if (child && child.pid && await ngProbeHealthPid(port, child.pid)) {
    updateGuiPidAfterRestart(child.pid, oldPid);
    nodeGuard.restarts += 1;
    nodeGuard.restarting = false;
    nodeGuard.draining = false;
    nodeGuard.memoryState = "normal";
    if (force) {
      nodeGuard.restartBlocked = false;
      nodeGuard.recoveryPending = false;
      ngClearRestartHistory();
      ngAudit("node.restart.recovery-committed", "committed", "oldPid=" + oldPid + " newPid=" + child.pid + " softMB=" + nodeGuard.softMB + " hardMB=" + nodeGuard.hardMB + " history=cleared actor=" + forceActor);
    }
    ngAudit("node.restart.recovered", "recovered", "oldPid=" + oldPid + " newPid=" + child.pid + " rssMB=" + rss0 + " elapsedMs=" + (Date.now() - t0));
    try { child.unref(); } catch {}
    setTimeout(() => process.exit(0), 50);
    return;
  }
  if (child) {
    try { child.kill(); } catch {}
    const killDeadline = Date.now() + 2000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < killDeadline) await ngDelay(50);
    if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} }
    await ngDelay(150);
  }
  let rebound = false;
  let backoff = 150;
  const rebindDeadline = Date.now() + nodeGuard.rebindWaitMs;
  while (Date.now() < rebindDeadline) {
    try { await listenOn(server, host, port); rebound = true; break; } catch { await ngDelay(backoff); backoff = Math.min(1000, backoff * 2); }
  }
  if (rebound) {
    updateGuiBackendPid(process.pid);
    nodeGuard.restarting = false;
    nodeGuard.lastCanceledAt = Date.now();
    if (force) {
      nodeGuard.draining = true;
      nodeGuard.restartBlocked = true;
      nodeGuard.memoryState = "restart-blocked";
      nodeGuard.recoveryPending = false;
    } else {
      nodeGuard.draining = false;
      nodeGuard.memoryState = process.memoryUsage().rss / 1048576 >= nodeGuard.softMB * 0.9 ? "soft" : "normal";
    }
    const cancelReason = nodeGuard.testSpawnFail ? "spawn-failed" : "new-backend-not-ready";
    ngAudit("node.restart.canceled", "canceled", "reason=" + cancelReason + " oldPid=" + oldPid + " childPid=" + (child && child.pid ? child.pid : 0) + " elapsedMs=" + (Date.now() - t0));
    ngAudit("node.restart.pid-restored", "canceled", "gui.pid.backendPid 恢复为旧进程 " + process.pid);
    if (force) ngAudit("node.restart.recovery-failed", "failed", "reason=" + cancelReason + " oldPid=" + oldPid + " history=kept blocked=true actor=" + forceActor);
  } else {
    nodeGuard.restarting = false;
    nodeGuard.draining = true;
    nodeGuard.restartBlocked = true;
    nodeGuard.memoryState = "restart-blocked";
    nodeGuard.recoveryPending = false;
    ngAudit("node.restart.rebind-failed", "failed", "原端口重绑失败，不保留双后端；oldPid=" + oldPid);
    if (force) ngAudit("node.restart.recovery-failed", "failed", "reason=rebind-failed oldPid=" + oldPid + " history=kept blocked=true actor=" + forceActor);
  }
}
function watchdogTick() {
  try {
    const rssMB = process.memoryUsage().rss / 1048576;
    if (rssMB < nodeGuard.softMB * 0.9 && nodeGuard.memoryState === "soft") nodeGuard.memoryState = "normal";
    if (rssMB < nodeGuard.softMB * 0.9) nodeGuard.softActive = false;
    if (rssMB >= nodeGuard.softMB && !nodeGuard.softActive && nodeGuard.memoryState !== "restart-blocked" && !nodeGuard.restarting) {
      nodeGuard.softActive = true;
      if (nodeGuard.memoryState === "normal") nodeGuard.memoryState = "soft";
      ngAudit("node.memory.soft", "soft", "rssMB=" + Math.round(rssMB) + " softMB=" + nodeGuard.softMB);
    }
    const hardHit = rssMB >= nodeGuard.hardMB && Date.now() - nodeGuard.startedAt >= nodeGuard.graceMs && !nodeGuard.restarting && !nodeGuard.restartBlocked;
    if (hardHit) {
      if (nodeGuard.restartMode === "restart") {
        void triggerSafeRestart("hard-limit");
      } else if (!nodeGuard.hardWarnActive) {
        nodeGuard.hardWarnActive = true;
        if (nodeGuard.memoryState === "normal" || nodeGuard.memoryState === "soft") nodeGuard.memoryState = "hard-warn";
        ngAudit("node.memory.hard", "warn-only", "rssMB=" + Math.round(rssMB) + " hardMB=" + nodeGuard.hardMB + " mode=warn-only（不自动重启；配置 nodeMemoryRestartMode=restart 才启用安全重启）");
      }
    }
    if (nodeGuard.hardWarnActive && rssMB < nodeGuard.hardMB * 0.9) {
      nodeGuard.hardWarnActive = false;
      if (nodeGuard.memoryState === "hard-warn") nodeGuard.memoryState = rssMB >= nodeGuard.softMB * 0.9 ? "soft" : "normal";
    }
    if (snapshotWorker && snapshotPendingSince && Date.now() - snapshotPendingSince > 1500 && Date.now() - nodeGuard.lastWorkerRestartAt > 1500) {
      nodeGuard.lastWorkerRestartAt = Date.now();
      const w = snapshotWorker;
      snapshotWorker = null;
      snapshotPendingSince = 0;
      snapshotPendingSeq = 0;
      settleSnapshotWaiters(null);
      try { w.terminate(); } catch {}
      ngAudit("node.snapshot.worker-restarted", "timeout", "worker refresh 请求 >1500ms 未回传，返回旧缓存/超时态并重启（事件驱动，无周期刷新）");
      setTimeout(ensureSnapshotWorker, 100).unref?.();
    }
    const m = process.memoryUsage();
    if (m.rss > 0 && !nodeGuard.lastRssAt) nodeGuard.lastRssAt = Date.now();
    ngAutoGateTick(rssMB);
  } catch {}
}
let ngAutoGateStartTimer = null;
function startNodeGovernance() {
  try { nodeGuard.loop.enable(); } catch {}
  if (!nodeGuard.loopProbe.timer) { nodeGuard.loopProbe.timer = setInterval(loopProbeTick, LOOP_PROBE_MS); if (nodeGuard.loopProbe.timer.unref) nodeGuard.loopProbe.timer.unref(); }
  if (!nodeGuard.loopTimer) { nodeGuard.loopTimer = setInterval(sampleEventLoopDelay, nodeGuard.loopWindowMs); if (nodeGuard.loopTimer.unref) nodeGuard.loopTimer.unref(); }
  if (!nodeGuard.watchdogTimer) { nodeGuard.watchdogTimer = setInterval(watchdogTick, 1000); if (nodeGuard.watchdogTimer.unref) nodeGuard.watchdogTimer.unref(); }
  if (nodeGuard.autoGate.enabled && nodeGuard.autoGate.state === "waiting-start") {
    const beginGate = () => {
      if (!nodeGuard.autoGate.enabled || nodeGuard.autoGate.state !== "settling") return;
      nodeGuard.autoGate.attempts = (Number(nodeGuard.autoGate.attempts) || 0) + 1;
      nodeGuard.autoGate.startedAt = Date.now();
      nodeGuard.autoGate.deadlineAt = nodeGuard.autoGate.startedAt + nodeGuard.autoGateMs;
      nodeGuard.autoGate.loopWindowsStart = Array.isArray(nodeGuard.eventLoop.windows) ? nodeGuard.eventLoop.windows.length : 0;
      nodeGuard.autoGate.samples = 0;
      nodeGuard.autoGate.rssPeakMB = 0;
      nodeGuard.autoGate.rssLastMB = 0;
      nodeGuard.autoGate.state = "running";
      ngAudit("node.restart.gate-start", "running", "attempt=" + nodeGuard.autoGate.attempts + " settleMs=" + nodeGuard.autoGateStartMs + " windowMs=" + nodeGuard.autoGateMs + " softMB=" + nodeGuard.softMB + " hardMB=" + nodeGuard.hardMB + " mode=warn-only");
    };
    nodeGuard.autoGate.state = "settling";
    if (nodeGuard.autoGateStartMs <= 0) beginGate();
    else { ngAutoGateStartTimer = setTimeout(beginGate, nodeGuard.autoGateStartMs); if (ngAutoGateStartTimer.unref) ngAutoGateStartTimer.unref(); }
  }
  ensureSnapshotWorker();
}
function stopNodeGovernance() {
  snapshotStopping = true;
  try { if (ngAutoGateStartTimer) clearTimeout(ngAutoGateStartTimer); } catch {}
  try { if (nodeGuard.loopTimer) clearInterval(nodeGuard.loopTimer); } catch {}
  try { if (nodeGuard.watchdogTimer) clearInterval(nodeGuard.watchdogTimer); } catch {}
  try { if (nodeGuard.loopProbe.timer) clearInterval(nodeGuard.loopProbe.timer); nodeGuard.loopProbe.timer = null; } catch {}
  try { nodeGuard.loop.disable(); } catch {}
  try { if (snapshotWorker) snapshotWorker.terminate(); } catch {}
  snapshotWorker = null;
}

try {
  const firstStats = await guiMem.stats();
  if (!firstStats.projectCount) {
    guiMem.store.refresh(true);
    let best = "";
    let max = 0;
    for (const [k, v] of guiMem.store.map) {
      if (!k.startsWith("meta:count:p:")) continue;
      const n = Number(v) || 0;
      if (n > max) {
        max = n;
        best = k.slice("meta:count:p:".length);
      }
    }
    if (best) guiMem = openMemory({ projectDir, dataDir, pid: best });
  }
} catch {}


function sendText(res, status, body, type) {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    // 评审 P2-6：禁止被任意页面 iframe 嵌套（点击劫持面），并给 XSS 加纵深。
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}

function recordSummary(r) {
  const layer = layerOfRecord(r);
  return {
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    layer,
    layerLabel: layerLabel(layer),
    priority: Number.isFinite(r.priority) ? r.priority : 4,
    refs: Array.isArray(r.refs) ? r.refs.slice(0, 20) : [],
    scope: r.scope || (r.projectID && r.projectID !== "unknown" ? "project" : "global"),
    projectID: r.projectID || "",
    title: r.title || "",
    text: String(r.text || "").slice(0, 400),
    tags: Array.isArray(r.tags) ? r.tags.slice(0, 8) : [],
    source: typeof r.source === "string" ? r.source : "",
    projectName: typeof r.projectName === "string" ? r.projectName : "",
    runtime: r.runtime && typeof r.runtime === "object" ? r.runtime : null,
    agents: Array.isArray(r.agents) ? r.agents.slice(0, 20) : [],
    disabled: r.disabled === true,
  };
}

function agentStatus() {
  const home = homedir();
  const has = (p) => existsSync(p);
  const contains = (p, needle) => {
    try {
      return has(p) && readFileSync(p, "utf8").includes(needle);
    } catch {
      return false;
    }
  };
  const ocRoot = join(home, ".config", "opencode", "plugins");
  let opencode = false;
  try {
    opencode = readdirSync(ocRoot).some(
      (n) => n.startsWith("agent-local-memory") && has(join(ocRoot, n, "local-memory.ts")),
    );
  } catch {}
  let loomy = false;
  // 1.4.6：不再硬编码单一安装路径；按常见位置逐个探测（跨用户安装、用户级安装都覆盖）。
  const loomyRoots = [
    join("C:\\Users\\Public\\Loomy"),
    join(home, "AppData", "Local", "Programs", "Loomy"),
    join(home, "AppData", "Roaming", "Loomy"),
    join(home, "Loomy"),
  ];
  const loomyExists = loomyRoots.some((p) => has(p));
  for (const root of loomyRoots) {
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const dir = join(root, e.name, "opencode", "opencode", "plugins");
        try {
          if (readdirSync(dir).some((n) => n.startsWith("agent-memory"))) {
            loomy = true;
            break;
          }
        } catch {}
      }
    } catch {}
    if (loomy) break;
  }
  // 红绿灰三态：on=本插件已挂载，error=宿主存在但未挂载/读取失败，off=宿主未安装。
  const tri = (loaded, hostExists) => (loaded ? "on" : hostExists ? "error" : "off");
  const codexText = (() => {
    try { return readFileSync(join(home, ".codex", "hooks.json"), "utf8"); } catch { return ""; }
  })();
  const wbText = (() => {
    try { return readFileSync(join(home, ".workbuddy", "settings.json"), "utf8"); } catch { return ""; }
  })();
  const hasAgentHook = (text) => text.includes("hook-launcher.mjs") || text.includes("hook-bridge.mjs");
  const codexLoaded = hasAgentHook(codexText);
  const wbLoaded = hasAgentHook(wbText);
  const piLoaded = has(join(home, ".pi", "agent", "extensions", "agent-memory.ts"));
  return [
    {
      name: "opencode",
      label: "opencode",
      kind: "plugin",
      ok: opencode,
      state: tri(opencode, has(join(home, ".config", "opencode"))),
      detail: opencode ? "插件已加载" : "未检测到本地记忆插件",
    },
    {
      name: "Codex",
      label: "Codex",
      kind: "hook",
      ok: codexLoaded,
      state: tri(codexLoaded, has(join(home, ".codex"))),
      detail: codexLoaded ? "UserPromptSubmit hook 已加载" : "hooks.json 未挂载 hook-bridge",
    },
    {
      name: "WorkBuddy",
      label: "WorkBuddy",
      kind: "hook",
      ok: wbLoaded,
      state: tri(wbLoaded, has(join(home, ".workbuddy"))),
      detail: wbLoaded ? "UserPromptSubmit hook 已加载" : "settings.json 未挂载 hook-bridge",
    },
    {
      name: "Pi",
      label: "Pi",
      kind: "extension",
      ok: piLoaded,
      state: tri(piLoaded, has(join(home, ".pi"))),
      detail: piLoaded ? "原生 extension 已加载" : "未检测到 agent-memory.ts",
    },
    {
      name: "Loomy",
      label: "Loomy",
      kind: "loader",
      ok: loomy,
      state: tri(loomy, loomyExists),
      detail: loomy ? "插件加载器已加载" : "未检测到 agent-memory 加载器",
    },
  ];
}

const MAX_BODY = 2 * 1024 * 1024;
const exportTickets = new Map();

function isLocalPatrolHost(req) {
  const h = String(req.headers.host || "").toLowerCase();
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h);
}
function isSamePatrolOrigin(req) {
  const o = String(req.headers.origin || "");
  if (!o) return true;
  try {
    const u = new URL(o);
    const h = String(req.headers.host || "").toLowerCase();
    return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.host.toLowerCase() === h;
  } catch {
    return false;
  }
}
function isJsonPatrolRequest(req) {
  return /^application\/json\b/i.test(String(req.headers["content-type"] || ""));
}

function reply(res, status, obj, origin) {
  if (res.writableEnded || res.headersSent) return;
  const payload =
    obj && typeof obj === "object" && !Array.isArray(obj)
      ? (() => {
          // 1.5.10：digest 是响应体自校验（非签名）；sha256 保留兼容旧客户端。
          const digest = createHash("sha256").update(JSON.stringify(obj)).digest("hex");
          return { ...obj, digest, sha256: digest };
        })()
      : obj;
  const body = JSON.stringify(payload);
  res.writeHead(
    status,
    Object.assign(
      {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
      corsHeaders(origin),
    ),
  );
  res.end(body);
}

async function readBody(req) {
  return collectBody(req, MAX_BODY);
}

const MAX_IMPORT_BODY = 64 * 1024 * 1024;

/** 原始字节收集：ZIP 必须用这个，不能走 TextDecoder 的 readBody。 */
async function readRawBody(req, maxBytes = MAX_IMPORT_BODY) {
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    const u = part instanceof Uint8Array ? part : new Uint8Array(part);
    size += u.byteLength;
    if (size > maxBytes) {
      const err = new Error("body too large");
      err.code = "BODY_TOO_LARGE";
      throw err;
    }
    chunks.push(u);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const u of chunks) {
    out.set(u, off);
    off += u.byteLength;
  }
  return out;
}

function sendDownload(res, status, body, type, filename, origin) {
  const buf = body instanceof Uint8Array ? body : new Uint8Array(Buffer.from(String(body || ""), "utf8"));
  res.writeHead(
    status,
    Object.assign(
      {
        "content-type": type,
        "content-length": buf.byteLength,
        "content-disposition": 'attachment; filename="' + filename.replace(/["\r\n]/g, "_") + '"',
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
      corsHeaders(origin),
    ),
  );
  res.end(Buffer.from(buf));
}

function sendNdjson(res, origin) {
  res.writeHead(
    200,
    Object.assign(
      {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-accel-buffering": "no",
      },
      corsHeaders(origin),
    ),
  );
  return (obj) => res.write(JSON.stringify(obj) + "\n");
}

function importPlanId(bytes, mode, pool) {
  const h = createHash("sha256").update(Buffer.from(bytes)).update("|" + mode);
  if (mode === "p0") h.update("|" + (pool || []).map((x) => String(x && x.id)).sort().join(","));
  return "sha256:" + h.digest("hex");
}

/** 解析放 worker：64MB JSON/256MB ZIP 不冻结主线程。 */
function parseImportAsync(bytes, filename) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./transfer-worker.mjs", import.meta.url));
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      worker.terminate().catch(() => {});
      fn(value);
    };
    worker.on("message", (msg) => {
      if (msg && msg.ok) finish(resolve, msg.result);
      else finish(reject, new Error(String((msg && msg.error) || "parse failed")));
    });
    worker.on("error", (err) => finish(reject, err));
    worker.postMessage({ bytes, filename });
  });
}

async function getProjectMeta() {
  try {
    const raw = await guiMem.getMeta("meta:projects");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}
async function saveProjectMeta(meta) {
  await guiMem.setMeta("meta:projects", meta);
}
function projectLabel(id, meta) {
  if (meta && meta.alias) return meta.alias;
  if (meta && meta.path) {
    const day = String(meta.createdAt || new Date().toISOString()).slice(0, 10);
    return `${day} · ${basename(meta.path)}`;
  }
  return `未命名项目 ${String(id).slice(0, 8)}`;
}

// ── 1.6.0 F4：项目聚合（单次遍历 + 5s 缓存；写操作清缓存） ──
const projectsAggCache = new Map();
function invalidateProjectsAgg() {
  projectsAggCache.clear();
}
function projectsAggOf(dd) {
  const hit = projectsAggCache.get(dd);
  const nowMs = Date.now();
  if (hit && nowMs - hit.at < 5000) return hit.map;
  // P2-2：缓存未命中时先刷新存储快照（外部进程/CLI 写入后 5s 过期重算也能读到最新）。
  try {
    guiMem.store.refresh(true);
  } catch {}
  const map = {};
  const ensure = (pid) => {
    if (!map[pid]) map[pid] = { summary: "", agents: {}, lastAt: 0, byKind: {}, byPriority: {}, byLayer: {}, disabledCount: 0, recent: [] };
    return map[pid];
  };
  for (const [k, rec] of guiMem.store.map) {
    if (!k.startsWith("mem:") || !rec || typeof rec !== "object") continue;
    if (isToolLogRecord(rec)) continue;
    const pid = String(rec.projectID || "");
    if (!pid) continue;
    if (rec.disabled === true) {
      ensure(pid).disabledCount += 1;
      continue;
    }
    // P2-1：过期但未 gc 的临时记录与可见列表口径一致，不进入聚合。
    if (rec.ephemeral === true && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= nowMs) continue;
    const a = ensure(pid);
    const kind = String(rec.kind || "note");
    a.byKind[kind] = (a.byKind[kind] || 0) + 1;
    const lx = layerOfRecord(rec);
    a.byLayer[lx] = (a.byLayer[lx] || 0) + 1;
    const pr = String(Number.isFinite(Number(rec.priority)) ? Math.round(Number(rec.priority)) : 4);
    a.byPriority[pr] = (a.byPriority[pr] || 0) + 1;
    if (Array.isArray(rec.agents)) {
      for (const ag of rec.agents) {
        if (typeof ag === "string" && ag) a.agents[ag] = (a.agents[ag] || 0) + 1;
      }
    }
    const ts = Number(rec.ts) || 0;
    if (ts > a.lastAt) a.lastAt = ts;
    a.recent.push({
      id: String(rec.id || k),
      title: String(rec.title || ""),
      text: String(rec.text || "").slice(0, 120),
      kind,
      priority: Number(pr),
      ts,
      layer: layerOfRecord(rec),
    });
  }
  for (const pid of Object.keys(map)) {
    const a = map[pid];
    a.recent.sort((x, y) => y.ts - x.ts);
    if (a.recent.length) a.summary = a.recent[0].title || a.recent[0].text.slice(0, 80) || "";
    a.recent = a.recent.slice(0, 5);
  }
  projectsAggCache.set(dd, { at: nowMs, map });
  return map;
}

// ── 1.4.3 GUI 辅助：参数元数据 / 自检缓存 / skill 聚合 ──
const PARAM_META = {
  autoGui: { label: "自动启用 GUI（宿主启动时）", type: "bool", desc: "宿主启动时自动拉起 GUI" },
  isolate: { label: "项目隔离", type: "bool", desc: "开启后项目域互相隔离；关闭等价全区共享" },
  hotWindow: { label: "片段窗口条数", type: "number", min: 500, max: 10000, desc: "最近片段窗口保留条数" },
  factMax: { label: "事实层条数", type: "number", min: 100, max: 10000, desc: "事实层（kind=fact）独立容量" },
  globalMax: { label: "每轮全局条数", type: "number", min: 0, max: 12, desc: "每轮注入的全局域条数上限" },
  globalPriorityMax: { label: "全局共享优先级门槛（默认只共享 P0 铁律）", type: "number", min: 0, max: 6, desc: "只有 ≤ 该优先级的全局条目可跨项目动态注入；默认 0=只共享 P0 铁律（全局只留 P0）" },
  globalWeight: { label: "全局权重", type: "number", min: 0.1, max: 1, step: 0.01, desc: "全局条目在召回打分中的权重" },
  halfLifeDays: { label: "片段半衰期(天)", type: "number", min: 1, max: 365, desc: "片段窗口时间衰减半衰期" },
  contextBudget: { label: "每轮注入字符预算", type: "number", min: 1000, max: 20000, desc: "每轮注入的字符预算上限" },
  contextMaxItems: { label: "每轮注入条数", type: "number", min: 1, max: 24, desc: "每轮最多注入几条记忆" },
  rulesBudget: { label: "R0 全局铁律独立字符预算", type: "number", min: 200, max: 4000, desc: "R0 全局铁律单独使用的字符预算（与“R0 全局铁律预算 2700 tokens”是两回事），不占历史召回额度" },
  p0BudgetTokens: { label: "R0 全局铁律预算", type: "number", min: P0_BUDGET_MIN, max: P0_BUDGET_MAX, desc: "每轮注入的 R0 全局铁律/铁律条款总预算（tokens，可编辑；默认 2700，范围 200–20000）；当前用量/条数见 p0Tokens/p0Budget/p0Over，不占历史召回额度；R0 全局铁律独立字符预算另见 rulesBudget" },
  hookInjectEvery: { label: "Hook 注入间隔", type: "number", min: 1, max: 30, desc: "默认 1=每轮注入（唯一记忆前提）；>1 为低频降级模式" },
  autoCapture: { label: "自动捕获提问", type: "select", options: ["off", "prompt", "all"], desc: "off=不记录提问；prompt=记录长提问（默认；项目域 P4、有效期 autoCaptureTtlDays 默认7天/可配1–30、每日上限30）；all=短提问也记录" },
  autoCaptureDailyMax: { label: "每日自动捕获上限", type: "number", min: 1, max: 500, desc: "每个项目每天最多自动捕获条数（默认 30；超限停止捕获）" },
  autoCaptureTtlDays: { label: "自动捕获有效期(天)", type: "number", min: 1, max: 30, desc: "自动捕获临时笔记保留天数（默认 7，可配 1–30；越长本地库与每日备份留存越久，仅影响新写入）" },
  toolLogEnabled: { label: "工具调用流水捕获", type: "bool", desc: "开启后工具调用写入 A 原始归档（tool-log 标签，默认完整入参/结果，不进 M 层/自动注入/搜索默认；默认开）" },
  toolLogTtlDays: { label: "工具流水保留天数", type: "number", min: 1, max: 90, desc: "工具调用流水（A 原始归档）保留天数，默认 30，可配 1–90；到期由 gc 清理" },
  toolLogDailyMax: { label: "工具流水每日上限", type: "number", min: 1, max: 500, desc: "每个项目每天最多写入的工具流水条数，默认 100，可配 1–500；超限跳过并写审计日志" },
  goalBudgetTokens: { label: "目标/防复犯独立预算", type: "number", min: 200, max: 2000, desc: "「/goal」≤300 + 防复犯≤200 tokens 的独立预算槽（默认 512，范围 200–2000；不占 R0 铁律预算；修改需用户授权）" },
  autoConclusion: { label: "跨 agent 对话结论共享", type: "select", options: ["off", "on"], desc: "on=每轮同步前读取本项目各宿主会话库并写入 P4 临时结论（不写 fact/global/P0）；代码/安装包默认 off，本机需显式开启；off=不读/不写/不注入" },
  autoConclusionDailyMax: { label: "对话结论每日上限", type: "number", min: 1, max: 500, desc: "每项目每天自动结论条数上限（默认 20，与提问捕获配额独立）" },
  autoConclusionMaxChars: { label: "对话结论最大字符", type: "number", min: 200, max: 4000, desc: "自动结论裁剪字符上限（默认 1200）" },
  autoConclusionFirstTurn: { label: "首轮/继续前文注入结论", type: "select", options: ["on", "off"], desc: "新会话首轮或继续前文时注入近期临时结论（默认 on；普通召回池不混入结论）" },
  autoConclusionFirstTurnMax: { label: "首轮注入条数", type: "number", min: 0, max: 3, desc: "首轮/继续前文最多注入几条结论（默认 1；总预算 ≤400 字符）" },
  conversationSyncStaleSec: { label: "对话同步 stale 窗口(秒)", type: "number", min: 5, max: 300, desc: "--if-stale 窗口（默认 30 秒；阶段 A 有更新仍同步，首轮强制同步）" },
  conversationSyncBudgetMs: { label: "对话同步时间预算(ms)", type: "number", min: 200, max: 3000, desc: "单次同步时间预算（默认 800ms；超时提前返回）" },
  conversationRoots: { label: "对话同步根目录（高级）", type: "select", options: ["{}", "none"], desc: "测试/高级：覆盖 5 宿主会话根；{} = 默认各宿主路径，none = 禁用全部 reader；自定义路径用 CLI memory config --apply '{\"conversationRoots\":{...}}'（GUI 不展开对象）" },
  contextGate: { label: "低频注入门控", type: "bool", desc: "开启后按 prompt 增长量决定是否重注入" },
  contextBudgetRatio: { label: "注入预算比例", type: "number", min: 0.001, max: 0.02, step: 0.001, desc: "预算 = prompt token × 该比例" },
  contextRefreshRatio: { label: "刷新间隔比例", type: "number", min: 0.05, max: 0.5, step: 0.01, desc: "prompt 增长超过该比例才重注入" },
  contextPromptBaseline: { label: "prompt 基线", type: "number", min: 0, max: 200000, desc: "估算 prompt token 时叠加的基线" },
  cacheTtlMs: { label: "语料缓存(ms)", type: "number", min: 5000, max: 300000, desc: "检索语料内存缓存有效期" },
  trimBatch: { label: "淘汰批大小", type: "number", min: 1, max: 128, desc: "窗口超限时单批淘汰条数" },
  habitMin: { label: "重复提示阈值", type: "number", min: 2, max: 10, desc: "同一动作重复几次后提示" },
  suggestRepeats: { label: "重复动作提示", type: "bool", desc: "是否提示可沉淀为 skill 的重复动作" },
  redact: { label: "写入脱敏", type: "select", options: ["balanced", "strict", "off"], desc: "写入时脱敏强度" },
  logMaxBytes: { label: "操作日志上限(bytes)", type: "number", min: 1048576, max: 104857600, desc: "audit.log 单文件上限，超限轮转" },
  logKeep: { label: "日志保留个数", type: "number", min: 1, max: 20, desc: "audit.log 轮转保留份数" },
  backupPartialDays: { label: "部分备份保留天数", type: "number", min: 1, max: 365, desc: "删除前快照（tar.gz）保留天数" },
  backupGlobalDays: { label: "全局备份保留天数", type: "number", min: 1, max: 365, desc: "每日全局备份保留天数" },
  guiPort: { label: "GUI 端口", type: "number", min: 1024, max: 65535, desc: "Web 管理端口（配合插件管理页切换）" },
  nodeMemorySoftMB: { label: "Node 后端内存软线(MB)", type: "number", min: 128, max: 8192, desc: "Node 后端 RSS 软线（默认 1024MB）；达到软线记录告警并参与新装观察窗判定" },
  nodeMemoryHardMB: { label: "Node 后端内存硬线(MB)", type: "number", min: 128, max: 8192, desc: "Node 后端 RSS 硬线（默认 2048MB）；达到硬线按重启模式处理（restart 安全重启 / warn-only 仅告警）" },
  nodeMemCacheMax: { label: "openMemory 缓存实例上限", type: "number", min: 1, max: 16, desc: "GUI 同时缓存的项目 openMemory 实例上限（默认 4）" },
  nodeMemoryRestartMode: { label: "Node 后端内存重启模式", type: "select", options: ["warn-only", "restart"], desc: "warn-only=仅告警不自动重启（默认）；restart=达到硬线执行同端口安全重启；10 分钟内 >=3 次硬触发后进入只读降级，可用“解除只读并重启”恢复" },
};
// 参数归纳分类（用户口径：只用“P0 铁律 / P0 预算 / 蒸馏 / 自动记录 / 运行”等既有叫法，不再另造名词）
const PARAM_GROUPS = [
  { id: "rules", name: "规则与注入", desc: "R0 全局铁律、R0 全局铁律预算与每轮注入相关" },
  { id: "memory", name: "记忆整理与蒸馏", desc: "片段/事实容量、衰减、合并去重与召回权重" },
  { id: "capture", name: "自动记录与对话结论", desc: "自动捕获提问、跨 agent 对话结论共享与同步" },
  { id: "ops", name: "界面、日志、备份与运行", desc: "GUI 端口、日志轮转、备份保留、Node 后端内存治理" },
];
const PARAM_GROUP_OF = {
  globalMax: "rules", globalPriorityMax: "rules", contextBudget: "rules", contextMaxItems: "rules", rulesBudget: "rules", p0BudgetTokens: "rules", hookInjectEvery: "rules", contextGate: "rules", contextBudgetRatio: "rules", contextRefreshRatio: "rules", contextPromptBaseline: "rules",
  isolate: "memory", hotWindow: "memory", factMax: "memory", globalWeight: "memory", halfLifeDays: "memory", cacheTtlMs: "memory", trimBatch: "memory", habitMin: "memory", suggestRepeats: "memory", redact: "memory",
  autoCapture: "capture", autoCaptureDailyMax: "capture", autoCaptureTtlDays: "capture", toolLogEnabled: "capture", toolLogTtlDays: "capture", toolLogDailyMax: "capture", goalBudgetTokens: "capture", autoConclusion: "capture", autoConclusionDailyMax: "capture", autoConclusionMaxChars: "capture", autoConclusionFirstTurn: "capture", autoConclusionFirstTurnMax: "capture", conversationSyncStaleSec: "capture", conversationSyncBudgetMs: "capture", conversationRoots: "capture",
  autoGui: "ops", guiPort: "ops", logMaxBytes: "ops", logKeep: "ops", backupPartialDays: "ops", backupGlobalDays: "ops", nodeMemorySoftMB: "ops", nodeMemoryHardMB: "ops", nodeMemCacheMax: "ops", nodeMemoryRestartMode: "ops",
};
for (const k of Object.keys(PARAM_META)) PARAM_META[k].group = PARAM_GROUP_OF[k] || "ops";
// 用户口径标注：P0 预算可编辑参数（key=p0BudgetTokens；CLI/GUI 同一参数），供 GUI 明确展示与编辑；与 rulesBudget（P0 铁律独立字符预算）区分。
const P0_BUDGET_INFO = { label: "R0 全局铁律预算", key: "p0BudgetTokens", tokens: P0_BUDGET_TOKENS, editable: true, desc: "每轮注入的 R0 全局铁律/铁律条款总预算（tokens，可编辑；默认 2700，范围 200–20000）；当前用量/条数见 p0Tokens/p0Budget/p0Over，不占历史召回额度；R0 全局铁律独立字符预算另见 rulesBudget" };

function selfcheckFile() {
  return join(resolveDataDir(dataDir), "logs", "selfcheck-last.json");
}

function readJsonFile(file) {
  try {
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonFile(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

/** 1.4.7：自检面板的标准检查项（P0 索引/冲突、向量覆盖、域数）。 */
async function selfCheckExtra(mem) {
  try {
    const p0 = await mem.p0Check();
    const vecScan = await mem.store.scan({ prefix: "vec:", limit: 20000 });
    const vecIndexed = (vecScan.entries || []).filter((en) => en && en["key"] !== "vec:meta" && typeof en["key"] === "string").length;
    let entries = 0;
    const doms = new Set();
    for (const [k, v] of mem.store.map) {
      if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
      entries++;
      if (v.scope === "global") doms.add("g");
      else if (v.scope === "session") doms.add("s:" + String(v.sessionID || "?"));
      else doms.add("p:" + String(v.projectID || "unknown"));
    }
    return {
      p0: {
        ok: p0.ok,
        count: p0.count,
        indexed: p0.indexed,
        missing: p0.missing.length,
        stale: p0.stale.length,
        conflicts: p0.conflicts.length,
        resolved: (p0.resolvedConflicts || []).length,
      },
      vectors: {
        indexed: vecIndexed,
        entries,
        coverage: entries ? Number(((vecIndexed / entries) * 100).toFixed(1)) : 100,
      },
      domains: doms.size,
    };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
}

async function skillProjectList(meta) {
  const out = [{ path: projectDir, name: basename(projectDir) }];
  for (const v of Object.values(meta || {})) {
    if (!v || !v.path) continue;
    if (out.some((x) => resolve(x.path) === resolve(v.path))) continue;
    out.push({ path: v.path, name: v.alias || basename(v.path) });
  }
  return out;
}

// 1.5.6 D2：projectPath 只允许当前项目或已登记项目，防任意目录读写。
async function trustedProjectPath(raw) {
  const p = String(raw || "").trim();
  if (!p) return "";
  let target = "";
  try {
    target = resolve(p);
  } catch {
    throw new Error("projectPath 非法");
  }
  const list = await skillProjectList(await getProjectMeta());
  if (!list.some((x) => x.path && resolve(x.path) === target)) {
    throw new Error("projectPath 必须是当前或已登记项目");
  }
  if (!existsSync(target)) throw new Error("projectPath 不存在");
  return target;
}

function resolveSkillProjectId(raw, projectPathArg) {
  const pid = String(raw || "");
  if (projectPathArg) {
    const derived = guiProjectIdentity(projectPathArg).pid;
    if (pid && pid !== derived) throw new Error("projectId 与 projectPath 不一致");
    return derived;
  }
  if (pid && pid !== guiMem.pid) {
    throw new Error("projectId 只能是当前项目或由 projectPath 推导");
  }
  return pid || guiMem.pid;
}

/** 单条记录操作：按记录自己的 projectID 选实例，保证「全部项目」视图也能改/删/移动。 */
function partialBackup(records, info = {}) {
  return writePartialBackup(records, info, { dataDir: resolveDataDir(dataDir) });
}

async function memForRecord(id, fallback) {
  try {
    guiMem.store.refresh(true);
    const rec = await guiMem.store.get(String(id));
    if (rec && rec.scope !== "global" && rec.projectID) return memFor("pid:" + rec.projectID);
  } catch {}
  return fallback;
}

const mcpOps = new Map();
const mcpEventClients = new Set();
function pruneMcpOps() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of mcpOps) if (v && v.updatedAt < cutoff) mcpOps.delete(k);
}
function publishMcpState(reason, extra = {}) {
  let payload = { ok: true, reason, at: Date.now(), ...extra };
  try {
    const all = listPlugins(resolveDataDir(dataDir), { home: homedir() });
    payload = { ...payload, items: all.items || [], total: (all.items || []).length, enabled: all.enabled !== false };
  } catch {}
  const line = "event: state\ndata: " + JSON.stringify(payload) + "\n\n";
  for (const client of mcpEventClients) {
    try { client.write(line); } catch {}
  }
}
function startMcpOp(action, id, fn) {
  pruneMcpOps();
  const operationId = "op-" + randomBytes(8).toString("hex");
  const state = action === "pause" ? "pausing" : "resuming";
  const op = { operationId, id, action, state, status: "running", ok: true, result: null, error: "", at: Date.now(), updatedAt: Date.now() };
  mcpOps.set(operationId, op);
  nodeGuard.activeOps += 1;
  publishMcpState("accepted", { operationId, id, action, state });
  setImmediate(async () => {
    try {
      const r = await fn();
      op.result = r && typeof r === "object" ? r : null;
      if (op.canceled) {
        // 排水超时被标记取消的操作：不得覆盖 aborted 状态，待对账。
        op.ok = false;
        op.status = "aborted";
        op.error = op.error || "backend-restarting";
      } else {
        op.ok = !!(r && r.ok === true);
        op.status = op.ok ? "done" : "failed";
        op.state = op.ok ? (action === "pause" ? "paused" : "running") : (action === "pause" ? "failed" : "paused");
        op.error = op.ok ? "" : String((r && r.error) || "操作失败");
      }
    } catch (e) {
      op.ok = false; op.status = op.canceled ? "aborted" : "failed"; op.state = op.canceled ? "aborted" : (action === "pause" ? "failed" : "paused"); op.error = String((e && e.message) || e);
    } finally {
      nodeGuard.activeOps = Math.max(0, nodeGuard.activeOps - 1);
    }
    op.updatedAt = Date.now();
    refreshSnapshotNow();
    publishMcpState(op.status, { operationId, id, action, state: op.state, ok: op.ok });
  });
  return { ok: true, accepted: true, operationId, id, action, state, status: "running" };
}

async function guiApi(req, res, url, origin) {
  const p = url.pathname;
  const method = req.method || "GET";
  if (p === "/api/__bench/block" && method === "POST") {
    // 仅基准负测：需显式传入 --bench-allow-block 才存在（生产 CLI 不传）；同步阻塞 Node 事件循环指定毫秒。
    if (!argv.includes("--bench-allow-block")) {
      reply(res, 404, { ok: false, code: "not-found" }, origin);
      return true;
    }
    let b = {};
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch {}
    const ms = Math.max(50, Math.min(5000, Number(b.ms) || 2000));
    const end = Date.now() + ms;
    let spins = 0;
    while (Date.now() < end) { spins++; }
    reply(res, 200, { ok: true, blockedMs: ms, spins }, origin);
    return true;
  }
  if (p === "/api/__bench/slow-write" && method === "POST") {
    // 仅治理测试（需显式 --bench-allow-block）：在途写请求模拟，用于验证排水/超时 503/settled 后换代。
    if (!argv.includes("--bench-allow-block")) { reply(res, 404, { ok: false, code: "not-found" }, origin); return true; }
    let b = {};
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch {}
    const ms = Math.max(50, Math.min(30000, Number(b.ms) || 1200));
    await ngDelay(ms);
    if (!res.writableEnded && !res.headersSent) reply(res, 200, { ok: true, slowWriteMs: ms, aborted: nodeGuard.abort === true }, origin);
    return true;
  }
  if (p === "/api/__bench/slow-op" && method === "POST") {
    // 仅治理测试（需显式 --bench-allow-block）：在途插件暂停操作模拟，用于验证插件操作纳入排水与取消审计。
    if (!argv.includes("--bench-allow-block")) { reply(res, 404, { ok: false, code: "not-found" }, origin); return true; }
    let b = {};
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch {}
    const ms = Math.max(50, Math.min(30000, Number(b.ms) || 1200));
    const r = startMcpOp("pause", "bench-slow-plugin", async () => { await ngDelay(ms); return { ok: true, bench: true, aborted: nodeGuard.abort === true }; });
    reply(res, 202, r, origin);
    return true;
  }
  if (p === "/api/__bench/alloc" && method === "POST") {
    // 仅治理测试（需显式 --bench-allow-block）：真实分配 Buffer 抬高 RSS，用于在合法预算配置范围（≥128MB）内触发硬线。
    if (!argv.includes("--bench-allow-block")) { reply(res, 404, { ok: false, code: "not-found" }, origin); return true; }
    let b = {};
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch {}
    if (b.free === true) { globalThis.__benchAlloc = []; reply(res, 200, { ok: true, freed: true, rssMB: Math.round(process.memoryUsage().rss / 1048576) }, origin); return true; }
    const mb = Math.max(1, Math.min(512, Number(b.mb) || 64));
    const chunks = [];
    for (let i = 0; i < mb; i++) { const buf = Buffer.alloc(1024 * 1024, i & 0xff); chunks.push(buf); }
    globalThis.__benchAlloc = (globalThis.__benchAlloc || []).concat(chunks);
    reply(res, 200, { ok: true, allocatedMB: mb, totalMB: globalThis.__benchAlloc.length, rssMB: Math.round(process.memoryUsage().rss / 1048576) }, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/events" && method === "GET") {
    res.writeHead(200, Object.assign({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "connection": "keep-alive", "x-accel-buffering": "no" }, corsHeaders(origin)));
    try { res.write("retry: 1000\n\n"); } catch {}
    mcpEventClients.add(res);
    publishMcpState("snapshot");
    const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15000);
    if (ping && typeof ping.unref === "function") ping.unref();
    req.on("close", () => { clearInterval(ping); mcpEventClients.delete(res); });
    return true;
  }
  if (p.startsWith("/api/mcp-plugins/op/") && method === "GET") {
    const opId = decodeURIComponent(p.slice("/api/mcp-plugins/op/".length));
    const op = mcpOps.get(opId);
    if (!op) { reply(res, 404, { ok: false, code: "not-found", error: "操作不存在或已过期" }, origin); return true; }
    reply(res, 200, { ok: true, operationId: op.operationId, id: op.id, action: op.action, state: op.state, status: op.status, acceptedOk: op.ok, error: op.error, result: op.result, updatedAt: op.updatedAt }, origin);
    return true;
  }
  if (p === "/api/node-guard/recover" && method === "POST") {
    // 1.5.14：restart-blocked 只读降级的受控恢复路径（普通写仍 503）。先持久化新阈值，再强制同端口安全换代；
    // 清空风暴历史/解除 blocked 只在新后端 /health 就绪后提交；失败/取消保持 blocked 并保留历史；单飞防并发恢复。
    // 恢复请求本身仍走统一 Host/Origin/tokenOk 鉴权（handleRequest 中只对其放行 503 门禁）。
    if (benchSandbox) { reply(res, 409, { ok: false, code: "bench-sandbox-readonly", error: "基准只读模式不执行恢复重启" }, origin); return true; }
    const recoverActor = hasUiSession(req) ? "gui" : "api";
    const rawRecoverBody = await readBody(req);
    let recoverBody = null;
    try { recoverBody = JSON.parse(rawRecoverBody || "{}"); } catch { recoverBody = null; }
    const recHasKey = (k) => recoverBody && typeof recoverBody === "object" && Object.prototype.hasOwnProperty.call(recoverBody, k);
    const recMbVal = (v) => { const n = Number(v); return Number.isFinite(n) && Math.round(n) === n ? n : NaN; };
    const recPrevSoft = Number(nodeGuard.softMB);
    const recPrevHard = Number(nodeGuard.hardMB);
    const recRssNowMB = Math.round(process.memoryUsage().rss / 1048576);
    // P2-5 dry-run：只走鉴权/阈值校验/审计；不设单飞锁、不写配置、不改 nodeGuard、不清 blocked/历史、不换代。
    // 返回 200 node-guard-recover-dry-run（不占用真实路径的 202/409 语义，也不证明恢复事务）。
    if (recoverBody && recoverBody.dryRun === true) {
      const drySoft = recHasKey("nodeMemorySoftMB") ? recMbVal(recoverBody.nodeMemorySoftMB) : recPrevSoft;
      const dryHard = recHasKey("nodeMemoryHardMB") ? recMbVal(recoverBody.nodeMemoryHardMB) : recPrevHard;
      if (!Number.isFinite(drySoft) || !Number.isFinite(dryHard) || drySoft < 128 || drySoft > 8192 || dryHard < 128 || dryHard > 8192 || dryHard <= drySoft) {
        ngAudit("node.restart.recovery-rejected", "rejected", "code=invalid-budget actor=" + recoverActor + " dryRun=true reason=range-or-order softMB=" + String(recHasKey("nodeMemorySoftMB") ? recoverBody.nodeMemorySoftMB : recPrevSoft) + " hardMB=" + String(recHasKey("nodeMemoryHardMB") ? recoverBody.nodeMemoryHardMB : recPrevHard) + " rssMB=" + recRssNowMB);
        reply(res, 400, { ok: false, code: "invalid-budget", dryRun: true, error: "nodeMemorySoftMB/nodeMemoryHardMB 须为 128–8192 的整数且 hard > soft" }, origin);
        return true;
      }
      if (dryHard <= recRssNowMB) {
        ngAudit("node.restart.recovery-rejected", "rejected", "code=invalid-budget actor=" + recoverActor + " dryRun=true reason=hard-not-above-rss hardMB=" + dryHard + " rssMB=" + recRssNowMB);
        reply(res, 400, { ok: false, code: "invalid-budget", dryRun: true, error: "nodeMemoryHardMB(" + dryHard + ") 必须高于当前 RSS(" + recRssNowMB + "MB)，请提高硬线后再恢复", rssMB: recRssNowMB }, origin);
        return true;
      }
      const dryWouldRecover = (nodeGuard.restartBlocked === true || nodeGuard.memoryState === "restart-blocked") && !nodeGuard.restarting && !nodeGuard.recoveryPending;
      ngAudit("node.restart.recovery-dry-run", "dry-run", "actor=" + recoverActor + " dryRun=true softMB=" + drySoft + " hardMB=" + dryHard + " rssMB=" + recRssNowMB + " wouldRecover=" + dryWouldRecover + " blocked=" + (nodeGuard.restartBlocked === true) + " memoryState=" + nodeGuard.memoryState + " restarting=" + (nodeGuard.restarting === true) + " recoveryPending=" + (nodeGuard.recoveryPending === true) + " stateUnchanged=true");
      reply(res, 200, { ok: true, code: "node-guard-recover-dry-run", dryRun: true, wouldRecover: dryWouldRecover, blocked: nodeGuard.restartBlocked === true, memoryState: nodeGuard.memoryState, restarting: nodeGuard.restarting === true, recoveryPending: nodeGuard.recoveryPending === true, nodeMemorySoftMB: drySoft, nodeMemoryHardMB: dryHard, rssMB: recRssNowMB, note: "dry-run 仅校验鉴权/阈值/审计：不持久化配置、不解除 blocked、不清空风暴历史、不换代；不证明恢复事务" }, origin);
      return true;
    }
    if (nodeGuard.restarting || nodeGuard.recoveryPending) {
      ngAudit("node.restart.recovery-rejected", "rejected", "code=recovery-in-flight actor=" + recoverActor);
      reply(res, 409, { ok: false, code: "recovery-in-flight", error: "恢复或安全重启进行中" }, origin);
      return true;
    }
    if (!nodeGuard.restartBlocked && nodeGuard.memoryState !== "restart-blocked") {
      reply(res, 409, { ok: false, code: "not-blocked", error: "当前不在 restart-blocked 只读降级状态，无需恢复" }, origin);
      return true;
    }
    nodeGuard.recoveryPending = true; // 单飞锁：覆盖 body 解析/持久化/置换全过程，失败/拒绝路径立即释放
    let b = {};
    if (recoverBody === null) {
      nodeGuard.recoveryPending = false;
      reply(res, 400, { ok: false, code: "bad-json", error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    b = recoverBody;
    const hasKey = recHasKey;
    const mbVal = recMbVal;
    const prevSoft = recPrevSoft;
    const prevHard = recPrevHard;
    const softMB = hasKey("nodeMemorySoftMB") ? mbVal(b.nodeMemorySoftMB) : prevSoft;
    const hardMB = hasKey("nodeMemoryHardMB") ? mbVal(b.nodeMemoryHardMB) : prevHard;
    const rssNowMB = recRssNowMB;
    if (!Number.isFinite(softMB) || !Number.isFinite(hardMB) || softMB < 128 || softMB > 8192 || hardMB < 128 || hardMB > 8192 || hardMB <= softMB) {
      nodeGuard.recoveryPending = false;
      ngAudit("node.restart.recovery-rejected", "rejected", "code=invalid-budget actor=" + recoverActor + " reason=range-or-order softMB=" + String(hasKey("nodeMemorySoftMB") ? b.nodeMemorySoftMB : prevSoft) + " hardMB=" + String(hasKey("nodeMemoryHardMB") ? b.nodeMemoryHardMB : prevHard) + " rssMB=" + rssNowMB);
      reply(res, 400, { ok: false, code: "invalid-budget", error: "nodeMemorySoftMB/nodeMemoryHardMB 须为 128–8192 的整数且 hard > soft" }, origin);
      return true;
    }
    if (hardMB <= rssNowMB) {
      nodeGuard.recoveryPending = false;
      ngAudit("node.restart.recovery-rejected", "rejected", "code=invalid-budget actor=" + recoverActor + " reason=hard-not-above-rss hardMB=" + hardMB + " rssMB=" + rssNowMB);
      reply(res, 400, { ok: false, code: "invalid-budget", error: "nodeMemoryHardMB(" + hardMB + ") 必须高于当前 RSS(" + rssNowMB + "MB)，请提高硬线后再恢复", rssMB: rssNowMB }, origin);
      return true;
    }
    let saved = null;
    try {
      saved = await guiMem.config({ apply: { nodeMemorySoftMB: softMB, nodeMemoryHardMB: hardMB }, admissionContext: ngAdmissionCtx });
    } catch (err) {
      nodeGuard.recoveryPending = false;
      ngAudit("node.restart.recovery-rejected", "rejected", "code=config-persist-failed actor=" + recoverActor + " rssMB=" + rssNowMB);
      reply(res, 500, { ok: false, code: "config-persist-failed", error: "阈值持久化失败：" + String((err && err.message) || err).slice(0, 160) }, origin);
      return true;
    }
    nodeGuard.softMB = softMB;
    nodeGuard.hardMB = hardMB;
    const childArgs = ngSpawnArgsWithBudget(softMB, hardMB);
    ngAudit("node.restart.recovery-requested", "accepted", "softMB=" + softMB + " hardMB=" + hardMB + " prevSoftMB=" + prevSoft + " prevHardMB=" + prevHard + " rssMB=" + rssNowMB + " actor=" + recoverActor + " mode=force-restart");
    reply(res, 202, { ok: true, code: "node-guard-recovering", nodeMemorySoftMB: softMB, nodeMemoryHardMB: hardMB, rssMB: rssNowMB, restarting: true, retryAfterMs: 1500, applied: saved && saved.applied ? saved.applied : [] }, origin);
    setTimeout(() => {
      if (nodeGuard.restarting) {
        nodeGuard.recoveryPending = false;
        ngAudit("node.restart.recovery-failed", "failed", "reason=restart-busy oldPid=" + process.pid + " history=kept blocked=true actor=" + recoverActor);
        return;
      }
      void triggerSafeRestart("guard-recover", { force: true, spawnArgs: childArgs, actor: recoverActor });
    }, 80);
    return true;
  }
  const mem = memFor(url.searchParams.get("project") || projectDir);
  if (p === "/api/health") {
    reply(res, 200, { ok: true, version: VERSION, releaseLabel: RELEASE_LABEL, buildTag: BUILD_TAG, pid: process.pid }, origin);
    return true;
  }
  if (p === "/api/migration/status" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    reply(res, 200, { ...readMigrationStatus({ dataDir: dd }), receipt: readMigrationReceipt(dd) }, origin);
    return true;
  }
  if (p === "/api/migration/pending-hosts" && method === "GET") {
    reply(res, 200, recheckPendingHosts({ dataDir: resolveDataDir(dataDir) }), origin);
    return true;
  }
  if (p === "/api/runtime") {
    const ng = nodeGuardView();
    let savedGuiMeta = null;
    try { savedGuiMeta = await guiMem.getMeta("meta:gui"); } catch {}
    const guiPort = Number(savedGuiMeta && savedGuiMeta.port) || publicPort || port;
    reply(res, 200, {
      ok: true,
      version: VERSION,
      releaseLabel: RELEASE_LABEL,
      buildTag: BUILD_TAG,
      dataDir: resolveDataDir(dataDir),
      projectDir,
      runtime: ROOT,
      port,
      publicPort: publicPort || port,
      guiPort,
      auth: requireToken,
      agents: agentStatus(),
      nodeGuard: ng,
      nodeGuardConfig: { nodeMemorySoftMB: nodeGuard.softMB, nodeMemoryHardMB: nodeGuard.hardMB, nodeMemCacheMax: MAX_MEM_INSTANCES, nodeMemoryRestartMode: nodeGuard.restartMode, nodeMemoryRestartRequested: nodeGuard.restartRequestedMode, restartAdmission: nodeGuard.restartAdmission, graceMs: nodeGuard.graceMs, eventLoopWindowMs: nodeGuard.loopWindowMs },
      memCache: { size: memCache.size, max: MAX_MEM_INSTANCES },
      eventLoopLagMs: ng.eventLoopLagMs,
      snapshotTelemetry: snapshotTelemetry(),
      migration: readMigrationStatus({ dataDir: resolveDataDir(dataDir) }),
    }, origin);
    return true;
  }
  if (p === "/api/gateway/snapshot" && method === "GET") {
    const ra = String((req.socket && req.socket.remoteAddress) || "").toLowerCase();
    const loop = ra === "" || ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
    if (!loop) { reply(res, 403, { ok: false, code: "loopback-only", error: "仅允许本机回环直连" }, origin); return true; }
    const snap = await ngSnapshot({ maxAgeMs: SNAPSHOT_ROUTE_MAX_AGE_MS });
    const ng = nodeGuardView();
    let config = { ok: true, params: {} };
    try { config = { ok: true, ...(await mem.config({})) }; } catch (e) { config = { ok: true, params: {}, error: String((e && e.message) || e).slice(0, 80) }; }
    const runtime = { ok: true, version: VERSION, dataDir: resolveDataDir(dataDir), projectDir, runtime: ROOT, port, auth: requireToken, agents: agentStatus(), nodeGuard: ng, nodeGuardConfig: { nodeMemorySoftMB: nodeGuard.softMB, nodeMemoryHardMB: nodeGuard.hardMB, nodeMemCacheMax: MAX_MEM_INSTANCES, nodeMemoryRestartMode: nodeGuard.restartMode, nodeMemoryRestartRequested: nodeGuard.restartRequestedMode, restartAdmission: nodeGuard.restartAdmission, graceMs: nodeGuard.graceMs, eventLoopWindowMs: nodeGuard.loopWindowMs }, memCache: { size: memCache.size, max: MAX_MEM_INSTANCES }, eventLoopLagMs: ng.eventLoopLagMs };
    reply(res, 200, { ok: true, mcp: snap.mcp, runtime, config, summary: snap.summary, computedAt: snap.computedAt, stale: snap.stale === true, snapAgeMs: snap.snapAgeMs === undefined ? null : snap.snapAgeMs, nodeGuard: ng, eventLoopLagMs: ng.eventLoopLagMs }, origin);
    return true;
  }
  if (p === "/api/gui/config" && method === "GET") {
    try {
      reply(res, 200, { ok: true, ...(await mem.config({})) }, origin);
    } catch (e) {
      reply(res, 200, { ok: true, params: {}, error: String((e && e.message) || e).slice(0, 80) }, origin);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/summary" && method === "GET") {
    const snap = await ngSnapshot();
    const sum = snap.summary && typeof snap.summary === "object" ? snap.summary : { enabled: true, refreshedAt: "", total: 0, items: [] };
    const items = Array.isArray(sum.items) ? sum.items : [];
    reply(res, 200, { ok: true, summary: true, enabled: sum.enabled !== false, refreshedAt: sum.refreshedAt || "", total: Number(sum.total) || items.length, items, stale: snap.stale === true, snapAgeMs: snap.snapAgeMs === undefined ? null : snap.snapAgeMs, computedAt: snap.computedAt }, origin);
    return true;
  }
  if (p.startsWith("/api/mcp-plugins/") && p.endsWith("/state") && method === "GET") {
    let pid = "";
    try { pid = decodeURIComponent(p.slice("/api/mcp-plugins/".length, -"/state".length)); } catch { pid = ""; }
    const dd = resolveDataDir(dataDir);
    const all = listPlugins(dd, { home: homedir() });
    const item = (all.items || []).find((x) => x.id === pid) || null;
    if (!item) {
      reply(res, 404, { ok: false, code: "not-found", error: "插件不存在：" + pid }, origin);
      return true;
    }
    reply(res, 200, { ok: true, stateAgeMs: 0, item }, origin);
    return true;
  }
  if (p === "/api/projects") {
    guiMem.store.refresh(true);
    const dd = guiDataDir();
    const meta = await getProjectMeta();
    // 1.5.12 P0：读取不登记（未写入的项目不自动塞进 meta:projects）。
    const curIdentity = resolveProjectIdentity(projectDir, { dataDir: dd });
    const currentPid = curIdentity.pid;
    const roots = readBoundRoots(dd);
    const boundByPath = new Map(roots.map((r) => [String(r.path || "").replace(/\\/g, "/").toLowerCase(), r]));
    const currentInfo = meta[currentPid] && typeof meta[currentPid] === "object" ? meta[currentPid] : null;
    const currentCount = Number((await guiMem.store.get("meta:count:p:" + currentPid)) || 0);
    const aggMap = projectsAggOf(dd);
    const items = [];
    for (const [k, v] of guiMem.store.map) {
      if (!k.startsWith("meta:count:p:")) continue;
      const id = k.slice("meta:count:p:".length);
      const info = meta[id] && typeof meta[id] === "object" ? meta[id] : {};
      const hasPath = !!info.path;
      let stalePath = false;
      try {
        stalePath = hasPath && !existsSync(resolve(String(info.path)));
      } catch {}
      const b = hasPath ? boundByPath.get(String(info.path).replace(/\\/g, "/").toLowerCase()) : null;
      const agg = aggMap[id] || { summary: "", agents: {}, lastAt: 0, byKind: {}, byPriority: {}, byLayer: {}, disabledCount: 0 };
      items.push({ id, count: Number(v) || 0, ...info, label: projectLabel(id, meta[id]), hasPath, stalePath, bound: !!(b && b.pid === id), summary: agg.summary, agents: agg.agents, lastAt: agg.lastAt, byKind: agg.byKind, byPriority: agg.byPriority, byLayer: agg.byLayer || {}, disabledCount: agg.disabledCount || 0 });
    }
    items.sort((a, b) => b.count - a.count);
    const pathless = items.filter((x) => !x.hasPath).length;
    const stalePath = items.filter((x) => x.stalePath).length;
    reply(
      res,
      200,
      {
        ok: true,
        current: projectDir,
        currentRoot: curIdentity.root,
        currentPid,
        currentSource: curIdentity.source,
        currentRegistered: !!(currentInfo && currentInfo.path),
        currentBound: curIdentity.source === "bound",
        currentCount,
        pathless,
        stalePath,
        items,
      },
      origin,
    );
    return true;
  }
  // 1.6.0 F4：项目详情（只读详情卡数据：条数/摘要/路径存在/最近活跃/分层/类型/agent 统计/最近 5 条/绑定状态）。
  if (p === "/api/projects/detail" && method === "GET") {
    const dd = guiDataDir();
    const id = String(url.searchParams.get("id") || "").trim();
    if (!id) {
      reply(res, 400, { ok: false, error: "id 不能为空" }, origin);
      return true;
    }
    guiMem.store.refresh(true);
    const meta = await getProjectMeta();
    const hasCount = guiMem.store.map.has("meta:count:p:" + id);
    const info = meta[id] && typeof meta[id] === "object" ? meta[id] : null;
    if (!hasCount && !info) {
      reply(res, 404, { ok: false, error: "找不到项目: " + id }, origin);
      return true;
    }
    const agg = (projectsAggOf(dd)[id]) || { summary: "", agents: {}, lastAt: 0, byKind: {}, byPriority: {}, byLayer: {}, disabledCount: 0, recent: [] };
    const info2 = info || {};
    let pathExists = false;
    try {
      pathExists = !!info2.path && existsSync(resolve(String(info2.path)));
    } catch {}
    const roots = readBoundRoots(dd);
    const bound = roots.some((r) => r && String(r.pid || "") === id);
    const curIdentity = resolveProjectIdentity(projectDir, { dataDir: dd });
    const count = Number((await guiMem.store.get("meta:count:p:" + id)) || 0);
    reply(
      res,
      200,
      {
        ok: true,
        id,
        pid: id,
        label: projectLabel(id, meta[id]),
        projectName: info2.projectName || "",
        alias: info2.alias || "",
        path: info2.path || "",
        pathExists,
        bound,
        current: id === curIdentity.pid,
        count,
        summary: agg.summary,
        agents: agg.agents,
        lastAt: agg.lastAt,
        byKind: agg.byKind,
        byPriority: agg.byPriority,
        byLayer: agg.byLayer || {},
        disabledCount: agg.disabledCount || 0,
        recent: agg.recent,
      },
      origin,
    );
    return true;
  }
  if (p === "/api/projects/bind" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dd = guiDataDir();
    const { bindProject } = await import("./project-bind.mjs");
    const target = typeof b.path === "string" && b.path.trim() ? b.path.trim() : projectDir;
    const r = await bindProject(guiMem, {
      path: target,
      pid: typeof b.pid === "string" ? b.pid : "",
      name: typeof b.name === "string" ? b.name : "",
      force: b.force === true || b.yes === true,
      dataDir: dd,
    });
    try {
      auditLog(dd, {
        type: "project.bind",
        action: r.ok ? "bind" : "fail",
        agent: "gui",
        ok: !!r.ok,
        detail: (r.ok ? String(r.pid) + " " + String(r.path) : String(r.code || "") + " " + String(r.error || "")).slice(0, 300),
      });
    } catch {}
    reply(res, r.ok ? 200 : r.code === "BIND_NEEDS_FORCE" ? 409 : 400, r, origin);
    return true;
  }
  if (p === "/api/projects/unbind" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dd = guiDataDir();
    const { unbindProject } = await import("./project-bind.mjs");
    const target = typeof b.path === "string" && b.path.trim() ? b.path.trim() : projectDir;
    const r = await unbindProject(guiMem, { path: target, removeRegistry: b.removeRegistry === true, dataDir: dd });
    try {
      auditLog(dd, { type: "project.unbind", action: r.ok ? "unbind" : "fail", agent: "gui", ok: !!r.ok, detail: (r.ok ? String(r.pid) + " " + String(r.path) : String(r.code || "") + " " + String(r.error || "")).slice(0, 300) });
    } catch {}
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
/** 1.4.4 路径唯一性：同一路径只允许一个项目；其他占用者的记忆自动并入目标。 */
async function mergePathOwners(meta, targetId, resolvedPath) {
  const norm = (x) => resolve(String(x || "")).replace(/\\/g, "/").toLowerCase();
  const owners = Object.entries(meta).filter(
    ([id, v]) => id !== targetId && v && typeof v === "object" && v.path && norm(v.path) === norm(resolvedPath),
  );
  let merged = 0;
  for (const [id] of owners) {
    const r = await guiMem.mergeProjects(id, targetId);
    if (r.ok) merged += r.moved;
  }
  return merged;
}

  if (p === "/api/projects/update" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const meta = await getProjectMeta();
    let id = String(b.id || "");
    let path = String(b.path || "").trim();
    if (!id && path) id = guiProjectIdentity(resolve(path)).pid;
    if (!id) throw new Error("id 或 path 不能为空");
    if (id === "__proto__" || id === "constructor" || id === "prototype" || !/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
      throw new Error("项目 id 非法");
    }
    if (!Object.prototype.hasOwnProperty.call(meta, id)) meta[id] = { createdAt: new Date().toISOString() };
    // 1.4.4 同文件夹归一：路径已被其他项目占用 → 先把占用者合并进本项目
    let pathMerged = 0;
    if (path) pathMerged = await mergePathOwners(meta, id, resolve(path));
    if (path) meta[id].path = resolve(path);
    if (typeof b.alias === "string") meta[id].alias = b.alias.trim().slice(0, 80);
    meta[id].updatedAt = new Date().toISOString();
    const desired = String(meta[id].alias || (meta[id].path ? basename(meta[id].path) : meta[id].projectName || "")).trim();
    meta[id].projectName = desired;
    await saveProjectMeta(meta);
    const applied = desired ? await guiMem.applyProjectNames({ [id]: desired }) : { renamed: 0 };
    reply(res, 200, { ok: true, id, meta: meta[id], label: projectLabel(id, meta[id]), projectName: desired, renamed: applied.renamed }, origin);
    return true;
  }
  if (p === "/api/projects/move" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const r = await guiMem.moveProject(b.from, b.to);
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/projects/delete" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const id = String(b.id || "");
    if (!id) throw new Error("id 不能为空");
    const meta = await getProjectMeta();
    const item = meta[id] || {};
    const label = item.projectName || item.alias || id;
    if (String(b.confirm || "") !== label && String(b.confirm || "") !== id) {
      reply(res, 400, { ok: false, error: "确认名称不匹配，删除已取消" }, origin);
      return true;
    }
    const target = memFor("pid:" + id);
    const all = await target.dumpAll();
    const records = all.filter((r) => r.scope !== "global" && String(r.projectID || "") === id);
    const backup = partialBackup(records, { operation: "project.delete", projectID: id, projectName: label });
    if (!backup.ok) {
      reply(res, 500, { ok: false, error: "删除前备份失败，已取消删除: " + backup.error }, origin);
      return true;
    }
    const r = await target.deleteProject(id);
    auditLog(dataDir, {
      type: "project.delete",
      action: "delete",
      project: id,
      projectName: label,
      agent: "gui",
      count: r.removed || 0,
      detail: "backup=" + backup.file + " sha256=" + backup.sha256,
      ok: !!r.ok,
    });
    reply(res, r.ok ? 200 : 400, { ok: !!r.ok, ...r, backup }, origin);
    return true;
  }
  if (p === "/api/projects/associate" && method === "POST") {
    // 1.4.4 一键关联项目文件：从记录内容推断无路径桶的真实文件夹（dry/apply）。
    const b = JSON.parse((await readBody(req)) || "{}");
    const dry = b.dry !== false;
    const r = await associateProjects(guiMem, { apply: !dry });
    if (!dry) {
      auditLog(dataDir, { type: "project.associate", action: "apply", agent: "gui", count: r.assigned + r.merged, detail: `assigned=${r.assigned} merged=${r.merged} mergedRecords=${r.mergedRecords} skipped=${r.skipped}` });
    }
    reply(res, 200, { ok: true, ...r }, origin);
    return true;
  }
  if (p === "/api/projects/merge" && method === "POST") {
    // 1.4.4 项目合并：把 from 的全部项目域记忆并入 to（一次事务；from 桶删除）。
    const b = JSON.parse((await readBody(req)) || "{}");
    const from = String(b.from || "");
    const to = String(b.to || "");
    if (!from || !to || from === to) {
      reply(res, 400, { ok: false, error: "from/to 不能为空且不能相同" }, origin);
      return true;
    }
    const r = await guiMem.mergeProjects(from, to);
    if (r.ok) {
      auditLog(dataDir, { type: "project.merge", action: "merge", agent: "gui", count: r.moved, detail: from + " -> " + to });
    }
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/projects/organize" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dry = b.dry !== false;
    const r = await guiMem.organizeProjects();
    let renamed = 0;
    if (!dry) {
      await guiMem.setMeta("meta:projects", r.meta);
      const applied = await guiMem.applyProjectNames(r.names || {});
      renamed = applied.renamed;
      auditLog(dataDir, { type: "project.organize", action: "organize", agent: "gui", count: r.named, detail: "named=" + r.named + " orphan=" + r.orphan + " records=" + renamed });
    }
    reply(res, 200, { ok: true, dry, named: r.named, orphan: r.orphan, renamed, preview: r.preview.slice(0, 200) }, origin);
    return true;
  }
  if (p === "/api/projects/assign" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === "string") : [b.id].filter(Boolean);
    const path = String(b.path || "").trim();
    if (!ids.length || !path) {
      reply(res, 400, { ok: false, error: "ids/path 不能为空" }, origin);
      return true;
    }
    const meta = await getProjectMeta();
    const resolved = resolve(path);
    const name = basename(resolved);
    // 评审 P3-20：同一路径只允许一个项目——批量 ids 先全部并入第一个，再统一登记。
    let extraMoved = 0;
    for (let i = 1; i < ids.length; i++) {
      try {
        const r = await guiMem.mergeProjects(ids[i], ids[0]);
        if (r && r.ok) extraMoved += r.moved || 0;
      } catch {
        // 单个合并失败不阻断其余
      }
      delete meta[ids[i]];
    }
    // 1.4.4 同文件夹归一：路径已被其他项目占用 → 先并入第一个目标
    const pathMerged = await mergePathOwners(meta, ids[0], resolved);
    const keep = ids[0];
    meta[keep] = { ...(meta[keep] || {}), path: resolved, projectName: name, orphan: false, updatedAt: new Date().toISOString() };
    await saveProjectMeta(meta);
    const applied = await guiMem.applyProjectNames({ [keep]: name });
    auditLog(dataDir, { type: "project.assign", action: "assign", project: ids.join(","), projectName: name, agent: "gui", count: 1, detail: "records=" + applied.renamed + " mergedExtra=" + extraMoved });
    reply(res, 200, { ok: true, ids: [keep], projectName: name, path: resolved, renamed: applied.renamed, merged: pathMerged, mergedExtra: extraMoved }, origin);
    return true;
  }
  if (p === "/api/projects/repair" && method === "POST") {
    // 1.5.9：项目域修复入口（dry 默认；apply 需 confirm:true）
    const b = JSON.parse((await readBody(req)) || "{}");
    const { projectStats, planProjectRepair, applyProjectRepair } = await import("./project-repair.mjs");
    if (b.apply === true && b.confirm !== true) {
      reply(res, 400, { ok: false, error: "apply 需要 confirm:true" }, origin);
      return true;
    }
    const r = b.apply === true ? await applyProjectRepair(guiMem) : await planProjectRepair(guiMem);
    auditLog(dataDir, { type: "project.repair", action: b.apply === true ? "apply" : "dry", agent: "gui", count: r.plans ? r.plans.length : 0, ok: true });
    reply(res, 200, { ok: true, stats: b.apply === true ? r.after : r.before, ...r }, origin);
    return true;
  }
  if (p === "/api/projects/stats" && method === "GET") {
    const { projectStats } = await import("./project-repair.mjs");
    reply(res, 200, { ok: true, stats: await projectStats(guiMem) }, origin);
    return true;
  }
  if (p === "/api/mcp-plugins" && method === "GET") {
    const snap = await ngSnapshot();
    const all = snap.mcp && typeof snap.mcp === "object" ? snap.mcp : { ok: true, enabled: true, refreshedAt: "", items: [], total: 0 };
    const baseItems = Array.isArray(all.items) ? all.items : [];
    const items = filterPlugins(baseItems, {
      q: url.searchParams.get("q") || "",
      status: url.searchParams.get("status") || "all",
      running: url.searchParams.get("running") || "all",
      transport: url.searchParams.get("transport") || "all",
    });
    reply(res, 200, { ...all, items, total: baseItems.length, stale: snap.stale === true, snapAgeMs: snap.snapAgeMs === undefined ? null : snap.snapAgeMs, computedAt: snap.computedAt }, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/refresh" && method === "POST") {
    const dd = resolveDataDir(dataDir);
    const r = await refreshPlugins(dd, { home: homedir() });
    auditLog(dd, { type: "mcp.refresh", action: "gui", agent: "gui", ok: !!r.ok, detail: String(r.probed || 0) + "/" + String(r.total || 0) });
    reply(res, r.ok ? 200 : 409, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/toggle" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "切换托管运行开关需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const r = await togglePlugin(dd, String(b.id || ""), b.enabled === true, { home: homedir() });
    auditLog(dd, { type: "mcp.toggle", action: b.enabled === true ? "on" : "off", agent: "gui", ok: !!r.ok, detail: String(b.id || "") });
    reply(res, r.ok ? 200 : r.busy ? 409 : 400, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/update" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "编辑需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const r = await updatePlugin(dd, String(b.id || ""), b, { home: homedir() });
    auditLog(dd, { type: "mcp.update", action: "gui", agent: "gui", ok: !!r.ok, detail: String(b.id || "") });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/detect" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    try {
      const d = detectPlugin(String(b.dir || ""));
      reply(res, 200, { ok: true, detected: { id: d.manifest.id, version: d.manifest.version, transport: d.manifest.transport, url: d.manifest.url, skill: d.manifest.skill, lifecycle: d.manifest.lifecycle } }, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/github/latest" && method === "GET") {
    try {
      githubNonceCleanup();
      const dd = resolveDataDir(dataDir);
      cleanupDownloadTemps(dd);
      const repo = String(url.searchParams.get("repo") || "Chenxg-2024/plugin-glm");
      const allowedRepos = readMarketSources(dd).pluginRepos;
      const v = await fetchLatestRelease(repo, { refresh: url.searchParams.get("refresh") === "1", allowedRepos });
      const installed = readRegistry(dd).plugins["plugin-glm"];
      const latestV = normalizeTagVersion(v.tag);
      const cmp = installed ? compareVersions(latestV, installed.version) : 1;
      const nonce = randomBytes(16).toString("hex");
      githubNonces.set(nonce, { repo: v.repo, expires: Date.now() + 5 * 60 * 1000 });
      githubAudit(dd, "mcp.github.check", v.repo + "@" + v.tag);
      reply(res, 200, {
        ok: true,
        repo: v.repo,
        latest: {
          tag: v.tag,
          name: v.name,
          publishedAt: v.publishedAt,
          releaseUrl: v.releaseUrl,
          source: v.source,
        },
        installed: { id: "plugin-glm", version: installed ? installed.version : "" },
        updateAvailable: cmp > 0,
        downgradeBlocked: cmp < 0,
        nonce,
        refreshAfterMs: 30000,
      }, origin);
    } catch (e) {
      githubErrorReply(reply, res, origin, e, 502);
    }
    return true;
  }
  const ghJobMatch = p.match(/^\/api\/mcp-plugins\/github\/jobs\/([^/]+)$/);
  if (ghJobMatch && method === "GET") {
    const job = githubJobs.get(decodeURIComponent(ghJobMatch[1]));
    if (!job) {
      reply(res, 404, { ok: false, error: "job 不存在或已过期" }, origin);
      return true;
    }
    reply(res, 200, { ok: true, job }, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/github/install" && method === "POST") {
    try {
      const b = JSON.parse((await readBody(req)) || "{}");
      if (b.confirm !== true) {
        reply(res, 400, { ok: false, code: "confirm", error: "GitHub 安装需要 confirm:true" }, origin);
        return true;
      }
      const repo = String(b.repo || "");
      const dd0 = resolveDataDir(dataDir);
      const allowedRepos = readMarketSources(dd0).pluginRepos;
      if (!isAllowedRepo(repo, allowedRepos)) {
        reply(res, 400, { ok: false, code: "repo-not-allowed", error: "仓库不在白名单" }, origin);
        return true;
      }
      const officialRepo = DEFAULT_PLUGIN_REPOS.some((x) => x.toLowerCase() === repo.trim().toLowerCase());
      if (!officialRepo && b.trustThirdParty !== true) {
        reply(res, 400, { ok: false, code: "trust-required", error: "第三方仓库需勾选信任确认（trustThirdParty:true）" }, origin);
        return true;
      }
      const nonce = String(b.nonce || "");
      const nrec = githubNonces.get(nonce);
      githubNonces.delete(nonce);
      if (!nrec || nrec.expires < Date.now() || nrec.repo.toLowerCase() !== repo.toLowerCase()) {
        reply(res, 400, { ok: false, code: "nonce", error: "nonce 无效/过期，请重新检查最新版" }, origin);
        return true;
      }
      if (githubActiveJob) {
        reply(res, 409, { ok: false, code: "busy", error: "已有安装任务", activeJobId: githubActiveJob }, origin);
        return true;
      }
      const dd = dd0;
      const jobId = "gh-" + Date.now() + "-" + randomBytes(3).toString("hex");
      const job = {
        id: jobId, status: "queued", phase: "queued", logTail: [], result: null, error: "", rolledBack: null,
        startedAt: new Date().toISOString(), finishedAt: "",
      };
      githubJobs.set(jobId, job);
      githubActiveJob = jobId;
      const agents = Array.isArray(b.agents) ? b.agents.filter((a) => HOSTS.includes(a)) : [];
      (async () => {
        try {
          job.status = "running";
          job.phase = "downloading";
          const r = await installLatestPlugin(dd, repo, {
            home: homedir(),
            agents,
            autostart: b.autostart === true,
            force: b.force === true,
            confirmed: true,
            allowZipball: b.allowZipball === true,
            runInstaller: b.runInstaller !== false,
            expectedHash: typeof b.expectedHash === "string" ? b.expectedHash : "",
            allowedRepos,
            onPhase: (phase) => { job.phase = phase; },
          });
          job.result = r;
          job.status = r.ok ? "done" : "failed";
          job.phase = r.ok ? "done" : "failed";
          job.error = r.error || "";
          job.rolledBack = r.rolledBack || null;
          if (r.installer) job.logTail = String(r.installer.output || r.installer.error || "").split(/\r?\n/).slice(-40);
          githubAudit(dd, "mcp.github.install", repo + "@" + (r.github && r.github.tag || "") + " ok=" + !!r.ok, !!r.ok);
        } catch (e) {
          job.status = "failed";
          job.phase = "failed";
          job.error = String((e && e.message) || e);
          job.code = String((e && e.code) || "");
          githubAudit(dd, "mcp.github.install", repo + " failed: " + job.error, false);
        } finally {
          job.finishedAt = new Date().toISOString();
          if (githubActiveJob === jobId) githubActiveJob = "";
          githubNonceCleanup();
        }
      })();
      reply(res, 202, { ok: true, jobId }, origin);
    } catch (e) {
      githubErrorReply(reply, res, origin, e, 400);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/upload" && method === "POST") {
    let tmp = "";
    try {
      if (url.searchParams.get("confirm") !== "1") {
        reply(res, 400, { ok: false, code: "confirm", error: "上传安装需要 confirm=1" }, origin);
        return true;
      }
      const buf = await readRawBody(req, 50 * 1024 * 1024);
      if (!buf || buf.length < 4) {
        reply(res, 400, { ok: false, error: "空 ZIP" }, origin);
        return true;
      }
      if (!(buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x06 || buf[2] === 0x07))) {
        reply(res, 400, { ok: false, error: "不是有效 ZIP（PK 头缺失）" }, origin);
        return true;
      }
      const dd = resolveDataDir(dataDir);
      const tmpDir = join(dd, "tmp");
      mkdirSync(tmpDir, { recursive: true });
      tmp = join(tmpDir, "mcp-upload-" + Date.now() + ".zip");
      writeFileSync(tmp, buf);
      const agents = String(url.searchParams.get("agents") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const r = await installPlugin(dd, tmp, {
        home: homedir(),
        agents,
        autostart: url.searchParams.get("autostart") === "1",
        serviceEnabled: url.searchParams.get("serviceEnabled") === "1" ? true : undefined,
        force: url.searchParams.get("force") === "1",
        confirmed: true,
        expectedHash: url.searchParams.get("hash") || "",
      });
      auditLog(dd, { type: "mcp.upload", action: "gui", agent: "gui", ok: !!r.ok, detail: String(r.id || "") });
      reply(res, r.ok ? 200 : 400, r, origin);
    } catch (e) {
      const tooLarge = e && e.code === "BODY_TOO_LARGE";
      reply(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? "ZIP 超过 50MB" : String((e && e.message) || e) }, origin);
    } finally {
      if (tmp) {
        try { unlinkSync(tmp); } catch {}
      }
    }
    return true;
  }
  if (p === "/api/mcp-plugins/install" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dryRun = b.dryRun === true || b["dry-run"] === true;
    if (b.confirm !== true && !dryRun) {
      reply(res, 400, { ok: false, error: "安装需要 confirm:true（确认 lifecycle 命令）" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = await installPlugin(dd, String(b.dir || ""), {
        home: homedir(),
        id: typeof b.id === "string" ? b.id : undefined,
        agents: Array.isArray(b.agents) ? b.agents : [],
        autostart: b.autostart === true,
        serviceEnabled: b.serviceEnabled === true ? true : undefined,
        adopt: b.adopt === true,
        force: b.force === true,
        confirmed: b.confirm === true,
        dryRun,
        expectedHash: typeof b.hash === "string" ? b.hash : "",
        runInstaller: b.runInstaller !== false,
        confirmL3: b.confirmL3 === true,
        actor: actorFromRequest(req),
        profile: typeof b.profile === "string" ? b.profile : undefined,
      });
      if (!dryRun) auditLog(dd, { type: "mcp.install", action: "gui", agent: "gui", ok: !!r.ok, detail: String(r.id || b.dir || "") });
      reply(res, dryRun ? 200 : (r.ok ? 200 : 400), r, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/adopt" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dryRun = b.dryRun === true || b["dry-run"] === true;
    if (b.confirm !== true && !dryRun) {
      reply(res, 400, { ok: false, code: "confirm", error: "接管需要 confirm:true" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = await adoptPlugin(dd, String(b.dir || ""), {
        home: homedir(),
        agents: Array.isArray(b.agents) ? b.agents.filter((a) => HOSTS.includes(a)) : [],
        dryRun,
        confirmed: b.confirm === true,
        autostart: b.autostart === true,
        serviceEnabled: b.serviceEnabled === true ? true : undefined,
        force: b.force === true,
        allowUnmarked: b.allowUnmarked === true,
      });
      if (!dryRun) auditLog(dd, { type: "mcp.adopt", action: "gui", agent: "gui", ok: !!r.ok, detail: String(r.id || "") });
      reply(res, dryRun ? 200 : (r.ok ? 200 : 400), r, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/rollback" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dryRun = b.dryRun === true || b["dry-run"] === true;
    if (b.confirm !== true && !dryRun) {
      reply(res, 400, { ok: false, code: "confirm", error: "回滚需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const r = await rollbackPlugin(dd, String(b.id || ""), { home: homedir(), dryRun, restoreConfig: b.restoreConfig === true, confirmed: b.confirm === true });
    if (!dryRun) auditLog(dd, { type: "mcp.rollback", action: "gui", agent: "gui", ok: !!r.ok, detail: String(b.id || "") + " " + String(r.fromVersion || "") + "->" + String(r.toVersion || "") });
    reply(res, dryRun ? 200 : (r.ok ? 200 : 400), r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/probe" && method === "POST") {
    try {
      const b = JSON.parse((await readBody(req)) || "{}");
      const id = String(b.id || "plugin-glm");
      const r = await probePlugin(resolveDataDir(dataDir), id, { deep: b.deep === true });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/inspect" && (method === "POST" || method === "GET")) {
    try {
      const dd = resolveDataDir(dataDir);
      let port;
      if (method === "POST") {
        const b = JSON.parse((await readBody(req)) || "{}");
        if (b.port !== undefined && b.port !== null && b.port !== "") port = Number(b.port);
      } else if (url.searchParams.get("port")) {
        port = Number(url.searchParams.get("port"));
      }
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        reply(res, 400, { ok: false, code: "param", error: "port 必须为 1–65535 的整数" }, origin);
        return true;
      }
      const r = await inspectReservedPlugin(dd, { home: homedir(), ...(port !== undefined ? { port } : {}) });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/mcp-plugins/capabilities" && method === "GET") {
    reply(res, 200, pluginCapabilities(resolveDataDir(dataDir)), origin);
    return true;
  }
  if (p === "/api/mcp-plugins/validate" && method === "POST") {
    const dd = resolveDataDir(dataDir);
    let b;
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch { reply(res, 400, { ok: false, code: "bad-json", error: "请求体不是合法 JSON" }, origin); return true; }
    const r = validatePluginStatic(dd, {
      id: b.id ? String(b.id) : "", path: b.path ? String(b.path) : "",
      profile: b.profile, tier: b.tier, legacy: b.legacy === true, legacyIdentity: b.legacyIdentity === true, confirmL3: b.confirmL3 === true,
    });
    appendMcpAudit(dd, { type: "mcp.validate", action: "validate", actor: "gui", pluginId: r.pluginId, ok: !!r.ok, detail: "blockers=" + (r.blockers || []).length });
    reply(res, r.ok ? 200 : 409, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/admit" && method === "POST") {
    const dd = resolveDataDir(dataDir);
    let b;
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch { reply(res, 400, { ok: false, code: "bad-json", error: "请求体不是合法 JSON" }, origin); return true; }
    const r = await admitPlugin(dd, {
      id: b.id ? String(b.id) : "", path: b.path ? String(b.path) : "", profile: b.profile, tier: b.tier,
      confirm: b.confirm === true, confirmL3: b.confirmL3 === true, dryRun: b.dryRun === true, migrate: b.migrate === true, legacyIdentity: b.legacyIdentity === true,
      actor: actorFromRequest(req),
    });
    const status = r.ok ? 200 : r.code === "not-installed" ? 404 : r.code === "approval-required" ? 403 : r.code === "confirm-required" ? 400 : 409;
    reply(res, status, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/audit" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    const r = readMcpAudit(dd, { since: Number(url.searchParams.get("since") || 0), limit: Number(url.searchParams.get("limit") || 100) });
    reply(res, 200, r, origin);
    return true;
  }
  {
    const mt = p.match(/^\/api\/mcp-plugins\/([^/]+)\/(admission|tickets|tools)$/);
    if (mt && method === "GET") {
      const dd = resolveDataDir(dataDir);
      let id = "";
      try { id = decodeURIComponent(mt[1]); } catch { id = mt[1]; }
      if (mt[2] === "admission") {
        const entry = readRegistry(dd).plugins[id] || null;
        if (!entry) { reply(res, 404, { ok: false, code: "not-found", error: "未找到插件 " + id, detail: { blockerKind: "admission" }, warnings: [] }, origin); return true; }
        const ad = entry.admission && typeof entry.admission === "object" ? { ...entry.admission } : null;
        if (ad) delete ad.hmac;
        const lt = latestTicket(dd, id);
        reply(res, 200, { ok: true, id, admission: ad, latestTicket: lt || null, state: ad ? String(ad.state || "") : "none", profile: ad ? String(ad.profile || "") : "", tier: ad ? String(ad.tier || "") : "", legacyDegraded: !!(entry.legacyDegraded || entry.legacyUnverified), carryOverOnly: !!entry.carryOverOnly, needsRevalidate: entry.needsRevalidate === true }, origin);
        return true;
      }
      if (mt[2] === "tickets") {
        const entry = readRegistry(dd).plugins[id] || null;
        if (!entry) { reply(res, 404, { ok: false, code: "not-found", error: "未找到插件 " + id, detail: { blockerKind: "admission" }, warnings: [] }, origin); return true; }
        reply(res, 200, { ok: true, id, tickets: listTickets(dd, { id }), warnings: [] }, origin);
        return true;
      }
      const tr = await listToolsSummary(dd, id);
      reply(res, tr.ok ? 200 : 404, tr, origin);
      return true;
    }
    const mr = p.match(/^\/api\/mcp-plugins\/([^/]+)\/ticket\/revoke$/);
    if (mr && method === "POST") {
      const dd = resolveDataDir(dataDir);
      let id = "";
      try { id = decodeURIComponent(mr[1]); } catch { id = mr[1]; }
      let b;
      try { b = JSON.parse((await readBody(req)) || "{}"); } catch { reply(res, 400, { ok: false, code: "bad-json", error: "请求体不是合法 JSON" }, origin); return true; }
      if (b.confirm !== true) {
        reply(res, 400, { ok: false, code: "confirm-required", error: "吊销票据需要 confirm:true", detail: { blockerKind: "policy" }, blockers: [{ code: "confirm-required", message: "吊销票据需要 confirm:true", blockerKind: "policy" }], warnings: [] }, origin);
        return true;
      }
      const r = revokeAdmissionTicket(dd, id, { confirm: true, actor: "gui-user" });
      reply(res, r.ok ? 200 : r.code === "not-installed" ? 404 : 409, r, origin);
      return true;
    }
  }
  if (p === "/api/mcp-plugins/revalidate" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) { reply(res, 400, { ok: false, code: "confirm", error: "重新校验需 confirm:true" }, origin); return true; }
    const dd = resolveDataDir(dataDir);
    const r = await revalidateAdmission(dd, String(b.id || ""));
    try { auditLog(dd, { type: "mcp.revalidate", action: "gui", agent: "gui", ok: !!r.ok, detail: String(b.id || "") + " " + String(r.code || r.state || "") }); } catch {}
    reply(res, r.ok ? 200 : 409, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/ops" && method === "GET") {
    reply(res, 200, { ok: true, items: readMcpOps(resolveDataDir(dataDir), Number(url.searchParams.get("limit") || 100)) }, origin);
    return true;
  }
  if (p === "/api/mcp-admission/test" && method === "POST") {
    const dd = resolveDataDir(dataDir);
    const rmAddr = String((req.socket && req.socket.remoteAddress) || "").toLowerCase();
    const loop = rmAddr === "127.0.0.1" || rmAddr === "::1" || rmAddr === "::ffff:127.0.0.1";
    if (!loop) {
      reply(res, 403, { ok: false, code: "loopback-only", error: "测试通道仅允许回环地址" }, origin);
      return true;
    }
    let b;
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, code: "bad-json", error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
    const r = await submitMcpTestWithToken({ dataDir: dd, token: m ? m[1].trim() : "", body: b, origin, loopback: true, agent: "gui" });
    reply(res, r.status, r.body, origin);
    return true;
  }
  if (p.startsWith("/api/mcp-admission/test/") && method === "GET") {
    const dd = resolveDataDir(dataDir);
    const rmAddr = String((req.socket && req.socket.remoteAddress) || "").toLowerCase();
    const loop = rmAddr === "127.0.0.1" || rmAddr === "::1" || rmAddr === "::ffff:127.0.0.1";
    if (!loop) {
      reply(res, 403, { ok: false, code: "loopback-only", error: "测试通道仅允许回环地址" }, origin);
      return true;
    }
    let tid = "";
    try { tid = decodeURIComponent(p.slice("/api/mcp-admission/test/".length)); } catch { tid = ""; }
    const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
    const r = readTestReportWithToken({ dataDir: dd, token: m ? m[1].trim() : "", testId: tid });
    reply(res, r.status, r.body, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/agents" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "修改宿主挂载需要 confirm:true" }, origin);
      return true;
    }
    const r = await setAgents(resolveDataDir(dataDir), String(b.id || ""), b.agents || {}, { home: homedir() });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/autostart" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "自动启动开关需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const r = await togglePlugin(dd, String(b.id || ""), b.enabled === true, { home: homedir() });
    auditLog(dd, { type: "mcp.toggle", action: b.enabled === true ? "on" : "off", agent: "gui", ok: !!r.ok, detail: String(b.id || "") + " deprecated" });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/enabled" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "全局总开关需要 confirm:true（关闭会停止 ALM 托管运行实例）" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const r = await setGlobalEnabled(dd, b.enabled === true);
    auditLog(dd, { type: "mcp.enabled", action: b.enabled === true ? "on" : "off", agent: "gui", ok: !!r.ok, detail: "stopped=" + ((r.stopped || []).join(",") || "-") });
    reply(res, 200, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/start" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "启动需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const cur = readRegistry(dd).plugins[String(b.id || "")];
    const r = cur && (cur.pausedByUser === true || cur.desired === "paused")
      ? await resumePlugin(dd, String(b.id || ""), { home: homedir() })
      : await startPlugin(dd, String(b.id || ""), { home: homedir() });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/pause" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) { reply(res, 400, { ok: false, code: "confirm", error: "暂停需要 confirm:true" }, origin); return true; }
    const dd = resolveDataDir(dataDir);
    const id = String(b.id || "");
    const r = startMcpOp("pause", id, async () => {
      const out = await pausePlugin(dd, id, { home: homedir() });
      auditLog(dd, { type: "mcp.pause", action: "pause", agent: "gui", ok: !!out.ok, detail: id, opId: out.opId || "" });
      return out;
    });
    reply(res, 202, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/resume" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) { reply(res, 400, { ok: false, code: "confirm", error: "恢复需要 confirm:true" }, origin); return true; }
    const dd = resolveDataDir(dataDir);
    const id = String(b.id || "");
    const r = startMcpOp("resume", id, async () => {
      const out = await resumePlugin(dd, id, { home: homedir() });
      auditLog(dd, { type: "mcp.resume", action: "resume", agent: "gui", ok: !!out.ok, detail: id, opId: out.opId || "" });
      return out;
    });
    reply(res, 202, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/stop" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "停止需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const id = String(b.id || "");
    // 1.6.0 修复轮 F10（P0）：停止=真停进程（含 native 暂停保留进程/野进程），不再走 pausePlugin（native 会保留进程）。
    // 1.6.0 修复轮 F10（R3）：停止=真停进程并置 pausedByUser=true（pauseWanted 默认 true），防止 reconcile/autostart 重新拉起；恢复走 resume。
    const r = await stopPlugin(dd, id, { home: homedir(), force: true, scanWild: true });
    auditLog(dd, { type: "mcp.stop", action: "gui", agent: "gui", ok: !!r.ok, detail: id + (r.terminatedPids && r.terminatedPids.length ? " pids=" + r.terminatedPids.join(",") : "") });
    reply(res, r.ok ? 200 : 409, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/uninstall" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "卸载需要 confirm:true" }, origin);
      return true;
    }
    const r = await uninstallPlugin(resolveDataDir(dataDir), String(b.id || ""), { home: homedir(), keepSkill: b.keepSkill === true });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/mcp-plugins/log" && method === "GET") {
    const lines = Math.max(1, Math.min(500, Number(url.searchParams.get("lines") || 120)));
    const r = readPluginLog(resolveDataDir(dataDir), { lines });
    reply(res, 200, r, origin);
    return true;
  }
  if (p === "/api/agents") {
    reply(res, 200, { ok: true, items: agentStatus() }, origin);
    return true;
  }
  if (p === "/api/injections") {
    // 1.4.6 P3：最近注入面板。只读解析本机调试日志，不写记忆。
    const logPath = join(tmpdir(), "opencode", "local-memory.log");
    const items = [];
    try {
      const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.includes("context 已注入")) continue;
        const at = line.indexOf("{");
        if (at < 0) continue;
        try {
          const payload = JSON.parse(line.slice(at));
          items.push({ at: line.slice(1, line.indexOf("]")), ...payload });
        } catch {}
      }
    } catch {}
    reply(res, 200, { ok: true, items: items.slice(-50).reverse() }, origin);
    return true;
  }
  if (p === "/api/audit/facets") {
    reply(res, 200, { ok: true, ...auditFacets(resolveDataDir(dataDir)) }, origin);
    return true;
  }
  if (p === "/api/audit/anomalies") {
    const q = auditQuery(resolveDataDir(dataDir), { limit: 500 });
    const items = (q.items || []).filter((r) => {
      if (r.ok === false) return true;
      const text = (String(r.type || "") + " " + String(r.action || "") + " " + String(r.detail || "")).toLowerCase();
      return /denied|unauthorized|invalid|corrupt|error|fail|异常|失败|拒绝/.test(text);
    });
    reply(res, 200, { ok: true, total: items.length, items: items.slice(0, 100) }, origin);
    return true;
  }
  if (p === "/api/audit") {
    const r = auditQuery(dataDir, {
      type: url.searchParams.get("type") || "",
      action: url.searchParams.get("action") || "",
      project: url.searchParams.get("project") || "",
      agent: url.searchParams.get("agent") || "",
      date: url.searchParams.get("date") || "",
      from: url.searchParams.get("from") || "",
      to: url.searchParams.get("to") || "",
      limit: Number(url.searchParams.get("limit") || 200),
    });
    reply(res, 200, r, origin);
    return true;
  }
  // 1.4.3 自检：五 agent 缓存命中率对照（目标 ≥97%，实际达成），与 CLI cache-audit 同源。
  if (p === "/api/cache-audit") {
    try {
      const { auditCache } = await import("./cache-audit.mjs");
      const r = await auditCache({
        agent: "all",
        limit: Number(url.searchParams.get("limit") || 300),
        since: url.searchParams.get("since") || "",
      });
      reply(res, 200, { ok: true, ...r }, origin);
    } catch (err) {
      reply(res, 200, { ok: false, error: String(err && err.message ? err.message : err) }, origin);
    }
    return true;
  }
  if (p === "/api/backups") {
    const root = join(resolveDataDir(dataDir), "backups");
    const items = [];
    for (const kind of ["daily", "weekly", "monthly", "partial"]) {
      const dir = join(root, kind);
      try {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          let size = 0;
          try { size = statSync(full).size; } catch {}
          items.push({ kind, name, path: full, size });
        }
      } catch {}
    }
    reply(res, 200, { ok: true, root, items }, origin);
    return true;
  }
  if (p === "/api/backups/restore" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const file = String(b.file || "");
    // 1.4.4 评审修复：restore 只允许 backups/partial 目录内的文件（resolve 后前缀校验），
    // 防止把磁盘上任意 tar.gz/json 内容灌进记忆库（记忆投毒链）。
    const partialRoot = resolve(join(resolveDataDir(dataDir), "backups", "partial"));
    const resolvedFile = resolve(file);
    if (
      !file ||
      !/\.(json|tar\.gz|tgz)$/i.test(file) ||
      (resolvedFile !== partialRoot && !resolvedFile.startsWith(partialRoot + sep))
    ) {
      reply(res, 400, { ok: false, error: "只支持 backups/partial/*.tar.gz（含旧版 *.json）" }, origin);
      return true;
    }
    let records;
    try {
      records = readPartialBackup(file);
    } catch (err) {
      reply(res, 400, { ok: false, error: "备份读取失败: " + String(err && err.message ? err.message : err) }, origin);
      return true;
    }
    if (b.dryRun !== false) {
      reply(res, 200, { ok: true, dryRun: true, count: records.length, file }, origin);
      return true;
    }
    let restored = 0;
    let skipped = 0;
    for (const rec of records) {
      if (!rec || typeof rec.text !== "string") continue;
      const target = rec.scope === "global" ? mem : memFor("pid:" + rec.projectID);
      try {
        const r = await target.add({
          text: rec.text,
          title: rec.title,
          kind: rec.kind,
          scope: rec.scope,
          tags: rec.tags,
          priority: rec.priority,
          ts: typeof rec.ts === "number" ? rec.ts : undefined,
          ephemeral: rec.ephemeral === true,
          expiresAt: typeof rec.expiresAt === "number" ? rec.expiresAt : 0,
          source: rec.source || "restore",
          projectName: rec.projectName,
          agents: rec.agents,
          refs: rec.refs,
          runtime: rec.runtime,
          reuseId: rec.id,
        });
        if (r.skipped) skipped++;
        else restored++;
      } catch {
        skipped++;
      }
    }
    auditLog(dataDir, { type: "backup.restore", action: "restore", agent: "gui", count: restored, detail: file });
    reply(res, 200, { ok: true, restored, skipped, count: records.length, file }, origin);
    return true;
  }
  // 1.4.3 批量删除：先生成一份部分备份（tar.gz），再逐条删除，审计记汇总。
  if (p === "/api/memory/priority" && method === "POST") {
    // 1.5.12 B 方案：记忆分级 P0–P6：0=铁律（置顶注入）1–3=蒸馏层 4=明细 5=摘要+证据 6=索引/归档。
    // 1.5.13：改级到 0/1 必须 confirm:true + 未裁决 L0/L1 冲突检查 + confirmedBy=user:gui/confirmedAt + 审计（批量同规则）。
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === "string" && x.startsWith("mem:")) : [b.id].filter((x) => typeof x === "string" && x.startsWith("mem:"));
    const level = Math.round(Number(b.level));
    if (!ids.length || !(level >= 0 && level <= 6)) {
      reply(res, 400, { ok: false, error: "ids/level 非法（level 须 0–6）" }, origin);
      return true;
    }
    const needsConfirm = level === 0 || level === 1;
    if (needsConfirm && b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "改级到 P0/P1 需要 confirm:true（危险操作二次确认；缺值不写库）" }, origin);
      return true;
    }
    // 1.5.12 B 方案：全局只留 P0——把全局记录改为非 0 级默认拒绝（需 allowGlobalNonP0=true 显式确认）。
    if (level !== 0 && b.allowGlobalNonP0 !== true) {
      guiMem.store.refresh(true);
      let blocked = false;
      for (const id of ids) {
        const rec = await guiMem.store.get(id);
        if (rec && rec.scope === "global") {
          blocked = true;
          break;
        }
      }
      if (blocked) {
        reply(res, 400, { ok: false, error: GLOBAL_NON_P0_ERROR }, origin);
        return true;
      }
    }
    if (needsConfirm) {
      guiMem.store.refresh(true);
      const conflictsAll = [];
      const lowValueHits = [];
      for (const id of ids) {
        const rec = await guiMem.store.get(id);
        if (!rec) continue;
        if (level === 0 && Number(rec.priority) !== 0) {
          const low = lowValueOf(rec);
          if (low.lowValue) lowValueHits.push({ id, reason: low.lowValueReason });
        }
        const gate = await checkRuleConflictGate(guiMem, { id, text: String(rec.text || ""), targetPriority: level });
        if (!gate.ok) conflictsAll.push(...(gate.conflicts || []));
      }
      if (lowValueHits.length) {
        auditLog(dataDir, { type: "memory.priority", action: "P" + level, agent: "gui", count: 0, ids, ok: false, detail: "low-value；" + lowValueHits.map((x) => x.id + ":" + x.reason).join("；") });
        reply(res, 400, { ok: false, code: "low-value", error: "低价值/疑似测试残留内容不可设为 R0 全局铁律：" + lowValueHits.map((x) => x.id + "（" + x.reason + "）").join("；"), results: lowValueHits }, origin);
        return true;
      }
      if (conflictsAll.length) {
        auditLog(dataDir, { type: "memory.priority", action: "P" + level, agent: "gui", count: 0, ids, ok: false, detail: P0_CONFLICT_PENDING + "；需先在冲突裁决面板 /api/p0/conflicts/resolve 裁决" });
        reply(res, 409, { ok: false, code: P0_CONFLICT_PENDING, error: "与现有 L0/L1 存在未裁决互斥冲突，请先在冲突裁决面板 /api/p0/conflicts/resolve 裁决（不写库、不自动降级 L0/L1）", conflicts: conflictsAll }, origin);
        return true;
      }
    }
    const confirmedAt = new Date().toISOString();
    let p0Budget = null;
    if (level === 0) {
      try {
        const pc = await guiMem.p0Check();
        const before = Number(pc.p0Tokens) || 0;
        const budget = Number(pc.p0Budget) || P0_BUDGET_TOKENS;
        let running = before;
        let estimatedAdded = 0;
        let overCount = 0;
        for (const id of ids) {
          const rec = await guiMem.store.get(id);
          if (!rec || Number(rec.priority) === 0) continue;
          const planLine = "- [铁律] " + String(rec.title || "") + (String(rec.text || "") ? " :: " + String(rec.text || "") : "");
          const est = estimateTokens(planLine) + 8;
          estimatedAdded += est;
          running += est;
          if (running > budget) overCount++;
        }
        const estimatedAfter = before + estimatedAdded;
        p0Budget = { before, beforeCount: Number(pc.count) || 0, estimatedTokens: estimatedAdded, estimatedAfter, budget, over: estimatedAfter > budget, overCount };
      } catch {}
    }
    let ok = 0;
    for (const id of ids) {
      const r = await guiMem.setPriority(id, level, needsConfirm ? { confirmedBy: "user:gui", confirmedAt } : {});
      if (r.ok) ok++;
    }
    auditLog(dataDir, { type: "memory.priority", action: "P" + level, agent: "gui", count: ok, ok: true, detail: "ids=" + ids.slice(0, 5).join(",") + (ids.length > 5 ? "+" : "") + (needsConfirm ? "；confirmedBy=user:gui" : "") + (p0Budget ? "；p0Budget=" + p0Budget.estimatedAfter + "/" + p0Budget.budget + (p0Budget.over ? " over" : "") : "") });
    reply(res, 200, { ok: true, level, changed: ok, total: ids.length, ...(p0Budget ? { p0Budget } : {}) }, origin);
    return true;
  }
  if (p === "/api/export" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const format = String(b.format || "json");
    const scope = b.scope === "global" || b.scope === "all" ? b.scope : "project";
    if (!["json", "md", "zip"].includes(format)) {
      reply(res, 400, { ok: false, error: "format 只允许 json/md/zip" }, origin);
      return true;
    }
    const pm = await getProjectMeta();
    const pname = projectLabel(guiMem.pid, pm);
    const all = await guiMem.dumpAll();
    const sel = selectExportRecords(all, { scope, projectId: guiMem.pid, includePinned: b.includePinned === true });
    const meta = { scope, projectId: guiMem.pid, projectName: pname };
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    let body;
    let type;
    let ext;
    if (format === "md") {
      body = toMarkdown(sel.records, meta);
      type = "text/markdown; charset=utf-8";
      ext = "md";
    } else if (format === "zip") {
      const tmpDir = makeTempDir("plugin", "export");
      const tmp = join(tmpDir, "export.zip");
      try {
        toBundleZip(guiMem, tmp, sel.records, { source: "agent-memory-gui" });
        body = readFileSync(tmp);
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
      type = "application/zip";
      ext = "zip";
    } else {
      body = toJson(sel.records, meta);
      type = "application/json; charset=utf-8";
      ext = "json";
    }
    auditLog(dataDir, { type: "memory.export", action: format, agent: "gui", count: sel.records.length, detail: "scope=" + scope + " pinnedSkipped=" + sel.pinnedSkipped });
    const filename = "agent-memory-" + scope + "-" + stamp + "." + ext;
    if (b.asTicket === true) {
      const ticket = randomBytes(18).toString("hex");
      exportTickets.set(ticket, { body, type, filename, exp: Date.now() + 60000 });
      reply(res, 200, { ok: true, ticket, filename, type, count: sel.records.length }, origin);
      return true;
    }
    sendDownload(res, 200, body, type, filename, origin);
    return true;
  }
  if (p === "/api/export/download" && method === "GET") {
    const u = new URL(req.url, "http://127.0.0.1");
    const ticket = String(u.searchParams.get("ticket") || "");
    const row = exportTickets.get(ticket);
    if (!row || row.exp <= Date.now()) {
      reply(res, 404, { ok: false, error: "ticket 已过期" }, origin);
      return true;
    }
    exportTickets.delete(ticket);
    sendDownload(res, 200, row.body, row.type, row.filename, origin);
    return true;
  }
  if (p === "/api/import/preview" && method === "POST") {
    const u = new URL(req.url, "http://127.0.0.1");
    const name = basename(String(u.searchParams.get("name") || "upload"));
    const mode = u.searchParams.get("mode") === "p0" ? "p0" : u.searchParams.get("mode") === "standard" ? "standard" : "auto";
    let bytes;
    try {
      bytes = await readRawBody(req);
    } catch (e) {
      reply(res, 413, { ok: false, error: String(e.message || e) }, origin);
      return true;
    }
    let parsed;
    try {
      parsed = await parseImportAsync(bytes, name);
    } catch (e) {
      reply(res, 400, { ok: false, error: String(e.message || e) }, origin);
      return true;
    }
    const projects = await getProjectMeta();
    const fallback = { id: guiMem.pid, name: projectLabel(guiMem.pid, projects) };
    const split = detectP0Records(parsed.records);
    const effective = mode === "auto" ? (split.p0.length ? "p0" : "standard") : mode;
    const san = sanitizeImportRecords(effective === "p0" ? split.normal : parsed.records, { projects, fallback, mode: "standard" });
    const p0plan = effective === "p0" ? await planP0Import(guiMem, split.p0) : null;
    const poolList = await listP0Candidates(guiMem);
    const pool = Array.isArray(poolList.candidates) ? poolList.candidates : [];
    const planId = importPlanId(bytes, effective, pool);
    const byKind = {};
    const byScope = {};
    for (const r of san.records) {
      byKind[r.kind] = (byKind[r.kind] || 0) + 1;
      byScope[r.scope] = (byScope[r.scope] || 0) + 1;
    }
    reply(
      res,
      200,
      {
        ok: true,
        planId,
        format: parsed.format,
        version: parsed.version,
        bytes: bytes.byteLength,
        mode: effective,
        total: parsed.records.length,
        valid: san.stats.valid,
        invalid: san.stats.invalid,
        truncated: san.stats.truncated,
        governanceTagsStripped: san.stats.tagsStripped,
        priorityIgnored: san.stats.priorityIgnored,
        byKind,
        byScope,
        p0: p0plan
          ? {
              detected: p0plan.detected,
              direct: p0plan.direct.length,
              similar: p0plan.similar.length,
              duplicateCandidates: p0plan.duplicate.length,
              conflictCandidates: p0plan.conflict.length,
              existingP0: p0plan.existingP0,
              poolFull: p0plan.poolFull,
            }
          : null,
        warnings: [...(parsed.warnings || []), ...(san.warnings || [])],
      },
      origin,
    );
    return true;
  }
  if (p === "/api/import/apply" && method === "POST") {
    const u = new URL(req.url, "http://127.0.0.1");
    const name = basename(String(u.searchParams.get("name") || "upload"));
    const mode = u.searchParams.get("mode") === "p0" ? "p0" : "standard";
    const wantPlan = String(u.searchParams.get("planId") || "");
    let bytes;
    try {
      bytes = await readRawBody(req);
    } catch (e) {
      reply(res, 413, { ok: false, error: String(e.message || e) }, origin);
      return true;
    }
    const poolList2 = await listP0Candidates(guiMem);
    const pool2 = Array.isArray(poolList2.candidates) ? poolList2.candidates : [];
    const planId = importPlanId(bytes, mode, pool2);
    if (wantPlan && wantPlan !== planId) {
      reply(res, 409, { ok: false, error: "preview-stale", planId }, origin);
      return true;
    }
    const write = sendNdjson(res, origin);
    const started = Date.now();
    try {
      write({ type: "stage", stage: "parse", message: "worker 解析中" });
      const parsed = await parseImportAsync(bytes, name);
      const projects = await getProjectMeta();
      const fallback = { id: guiMem.pid, name: projectLabel(guiMem.pid, projects) };
      const split = detectP0Records(parsed.records);
      const san = sanitizeImportRecords(mode === "p0" ? split.normal : parsed.records, { projects, fallback, mode: "standard" });
      write({ type: "stage", stage: "snapshot", message: "正在创建导入前快照" });
      const backup = await createBackup(guiMem, { kind: "daily" });
      const total = san.records.length;
      let written = 0;
      let duplicates = 0;
      write({ type: "progress", stage: "write", done: 0, total, written: 0, duplicates: 0, elapsedMs: 0 });
      for (let i = 0; i < total; i++) {
        if (res.destroyed) throw new Error("cancelled");
        const r = san.records[i];
        const out = await guiMem.add({ text: r.text, title: r.title, kind: r.kind, scope: r.scope, tags: r.tags, ts: r.ts, priority: 4, source: "import" });
        if (out.skipped) duplicates++;
        else written++;
        if (i % 100 === 0 || i === total - 1) {
          write({ type: "progress", stage: "write", done: i + 1, total, written, duplicates, elapsedMs: Date.now() - started });
        }
      }
      let p0 = null;
      if (mode === "p0" && split.p0.length) {
        write({ type: "stage", stage: "pending", message: "写入待确认 P0 池" });
        const plan = await planP0Import(guiMem, split.p0);
        p0 = await applyP0Plan(guiMem, plan, (stage, done, all) => write({ type: "progress", stage, done, total: all, elapsedMs: Date.now() - started }));
      }
      const result = {
        ok: true,
        written,
        duplicates,
        p0,
        backup: basename(backup.path),
        vectorsPending: 0,
        durationMs: Date.now() - started,
      };
      auditLog(dataDir, { type: "memory.import", action: mode, agent: "gui", count: written, detail: "duplicates=" + duplicates + " pending=" + (p0 ? p0.pending : 0) + " backup=" + basename(backup.path), ok: true });
      write({ type: "done", result });
      res.end();
    } catch (e) {
      try {
        write({ type: "error", error: String(e.message || e), cancelled: res.destroyed });
      } catch {}
      res.end();
    }
    return true;
  }
  if (p === "/api/import/report" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const report = buildImportReport({ format: b.format || "json", mode: b.mode || "standard", stats: b.stats || {}, p0: b.p0 || null, warnings: b.warnings || [], source: "download" });
    const asMd = b.output === "md";
    const text = asMd
      ? "# 导入报告\n\n- 格式：" + report.format + "\n- 模式：" + report.mode + "\n\n```json\n" + JSON.stringify(report, null, 2) + "\n```\n"
      : JSON.stringify(report, null, 2);
    sendDownload(res, 200, text, asMd ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8", "import-report-" + Date.now() + (asMd ? ".md" : ".json"), origin);
    return true;
  }
  if (p === "/api/gc" && method === "POST") {
    const r = await guiMem.gc();
    auditLog(dataDir, { type: "memory.gc", action: "gui", agent: "gui", count: Number(r.removedVectors) || 0, detail: JSON.stringify({ expiredEphemeral: r.expiredEphemeral, repaired: r.repaired, domains: r.domains }), ok: true });
    reply(res, 200, { ok: true, ...r }, origin);
    return true;
  }
  if (p === "/api/vec/backfill" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const limit = Math.max(1, Math.min(300, Number(b.limit) || 300));
    const r = await guiMem.backfillVectors({ limit });
    auditLog(dataDir, { type: "memory.vec.backfill", action: "gui", agent: "gui", count: Number(r.embedded) || 0, detail: "remaining=" + (r.remaining || 0), ok: true });
    reply(res, 200, { ok: true, ...r }, origin);
    return true;
  }
  if (p === "/api/p0/candidates" && method === "GET") {
    const r = await listP0Candidates(guiMem);
    const p0s = [];
    if (guiMem.store && guiMem.store.map && typeof guiMem.store.map.values === "function") {
      for (const rec of guiMem.store.map.values()) {
        if (rec && Number(rec.priority) === 0 && rec.disabled !== true) p0s.push(rec);
      }
    }
    const candidates = (r.candidates || []).map((c) => {
      const isImport = c.source === "import";
      const rec = !isImport && guiMem.store.map ? guiMem.store.map.get(String(c.id)) : null;
      const text = String((rec && rec.text) || c.text || c.excerpt || "");
      const theme = String(c.theme || (rec && rec.title) || "");
      const scope = String((rec && rec.scope) || c.scope || "project");
      const sourceRefIds = (rec && Array.isArray(rec.refs) && rec.refs.length ? rec.refs : (c && Array.isArray(c.refs) ? c.refs : [])).map(String);
      let matched = null;
      let matches = [];
      if (isImport && c.matchId) {
        const target = guiMem.store.map ? guiMem.store.map.get(String(c.matchId)) : null;
        matched = {
          id: String(c.matchId),
          text: String((target && target.text) || c.matchText || "").slice(0, 500),
          similarity: Number(c.score) || 0,
          relation: c.relation === "conflict" ? "conflict" : "duplicate",
          protected: c.protected === true,
        };
        matches = [matched];
      } else {
        for (const p0 of p0s) {
          const cmp = compareIronRules(text, String(p0.text || ""));
          const p0tags = Array.isArray(p0.tags) ? p0.tags.map(String) : [];
          const sameTheme = !!theme && (p0tags.includes(theme) || String(p0.title || "").includes(theme) || String(p0.text || "").includes("【" + theme + "】"));
          const sim = Math.round(Number(cmp.similarity || 0) * 100) / 100;
          const relation = cmp.relation === "opposite" && sim >= 0.5 ? "conflict" : sim >= 0.85 ? (cmp.relation === "opposite" ? "conflict" : "duplicate") : sameTheme ? "theme-only" : "none";
          if (!sameTheme && sim < 0.85) continue;
          const row = { id: String(p0.id || ""), text: String(p0.text || p0.title || "").slice(0, 500), similarity: sim, relation: relation, sameTheme: sameTheme, protected: p0.protected === true };
          matches.push(row);
        }
        matches.sort((a, b) => (Number(b.sameTheme) - Number(a.sameTheme)) || (b.similarity - a.similarity));
        matched = matches[0] || null;
      }
      const refs = sourceRefIds.slice(0, 8).map((id) => {
        const x = guiMem.store.map.get(String(id));
        return x ? { id: String(x.id), text: String(x.text || "").slice(0, 220) } : { id: String(id), text: "" };
      });
      const threshold = 7;
      const conflictRows = matches.filter((m) => m.relation === "conflict");
      const duplicateRows = matches.filter((m) => m.relation === "duplicate");
      const themeRows = matches.filter((m) => m.relation === "theme-only");
      const hasConflict = conflictRows.length > 0;
      const conflict = {
        hasConflict,
        count: matches.length,
        conflictCount: conflictRows.length,
        duplicateCount: duplicateRows.length,
        themeOnlyCount: themeRows.length,
        matches: (hasConflict ? conflictRows : duplicateRows.length ? duplicateRows : matches).slice(0, 5),
        semantics: "冲突=极性相反且正文相似度≥0.5；重复/相似=同极性相似度≥0.85；同主题低相似仅提示不判冲突",
        summary: hasConflict ? "冲突：与现有 P0 极性相反且相似度≥0.5" : duplicateRows.length ? "未发现冲突；存在相似/重复现有 P0" : themeRows.length ? "未发现冲突；同主题现有 P0 但正文相似度低" : "未发现与现有 P0 的冲突或重复",
      };
      const why = isImport
        ? { kind: "import", relation: c.relation === "conflict" ? "conflict" : "duplicate", similarity: Number(c.score) || 0, protected: c.protected === true }
        : { kind: "value-score", score: Number(c.score) || 0, threshold: threshold, sourceCount: sourceRefIds.length, refs: refs };
      const action = isImport ? (c.relation === "conflict" ? "conflict" : "duplicate") : "promote";
      const effect = isImport
        ? (c.relation === "conflict"
          ? "确认后替换现有 P0：现有 P0 降为 P3，候选成为新 P0" + (c.protected === true ? "（保护条需再次确认）" : "") + "。"
          : "确认后合并到现有 P0：不新建 P0，标签合并并追加引用；候选移出暂存。")
        : "确认后新建全局 P0 铁律，原 P1 记录降为 P3" + (matched ? "；现有同主题/相似 P0 保留不变" : "；未匹配现有 P0，本条不是合并") + "。";
      const before = isImport
        ? "暂存候选（未生效）；替换/合并前不会改变现有 P0"
        : "当前 P1 · " + scope + "（P1 不进入每轮 system；仅动态召回）" + (sourceRefIds.length ? "；来源 " + sourceRefIds.length + " 条" : "；无引用来源");
      const candTitle = String((rec && rec.title) || c.title || "");
      const lowCand = lowValueOf({ text, title: candTitle, lowValueManual: rec && rec.lowValueManual === true });
      return Object.assign({}, c, {
        text: text.slice(0, 1600),
        title: candTitle,
        lowValue: lowCand.lowValue,
        lowValueReason: lowCand.lowValueReason,
        lowValueManual: !!(rec && rec.lowValueManual === true),
        kind: String((rec && rec.kind) || "fact"),
        ts: Number((rec && rec.ts) || 0),
        tags: Array.isArray(rec && rec.tags) ? rec.tags.slice(0, 12) : c.tags || [],
        scope: scope,
        projectName: String((rec && rec.projectName) || c.projectName || ""),
        why: why,
        matchedP0: matched,
        conflict: conflict,
        action: action,
        before: before,
        effect: effect,
      });
    });
    const quarantinedCandidates = (r.quarantinedCandidates || []).map((q) => {
      const rec = guiMem.store && guiMem.store.map ? guiMem.store.map.get(String(q.id)) : null;
      const text = String((rec && rec.text) || q.text || "");
      const refs = (Array.isArray(q.refs) ? q.refs : (rec && Array.isArray(rec.refs) ? rec.refs : [])).slice(0, 8).map((rid) => {
        const x = guiMem.store.map ? guiMem.store.map.get(String(rid)) : null;
        return x ? { id: String(x.id), text: String(x.text || "").slice(0, 220) } : { id: String(rid), text: "" };
      });
      const reason = String(q.reason || "测试/合成特征");
      const qTitle = String((rec && rec.title) || q.title || "");
      const lowQ = lowValueOf({ text, title: qTitle, lowValueManual: rec && rec.lowValueManual === true });
      return Object.assign({}, q, {
        text,
        title: qTitle,
        lowValue: lowQ.lowValue,
        lowValueReason: lowQ.lowValueReason,
        lowValueManual: !!(rec && rec.lowValueManual === true),
        kind: String((rec && rec.kind) || "fact"),
        ts: Number((rec && rec.ts) || 0),
        tags: Array.isArray(rec && rec.tags) ? rec.tags.slice(0, 12) : (Array.isArray(q.tags) ? q.tags : []),
        scope: String((rec && rec.scope) || q.scope || "project"),
        projectName: String((rec && rec.projectName) || q.projectName || ""),
        refs,
        reason,
        before: "隔离候选（未生效；测试/合成特征命中：" + reason + "）",
        effect: "恢复后进入待确认候选表（仍可确认/否决/暂缓）；直接晋升将显式确认后新建全局 P0 铁律并记审计。",
      });
    });
    reply(res, 200, Object.assign({}, r, { candidates: candidates, quarantinedCandidates }), origin);
    return true;
  }
  if (p === "/api/p0/candidates/quarantine/restore" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && x.startsWith("mem:"));
    if (!ids.length) {
      reply(res, 400, { ok: false, error: "ids 不能为空" }, origin);
      return true;
    }
    const r = await restoreQuarantinedCandidates(guiMem, ids);
    auditLog(dataDir, { type: "p0.quarantine.restore", action: "gui", agent: "gui", count: (r.results || []).filter((x) => x.ok).length, ids, ok: !!r.ok });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/p0/candidates/quarantine/reisolate" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && x.startsWith("mem:"));
    if (!ids.length) {
      reply(res, 400, { ok: false, error: "ids 不能为空" }, origin);
      return true;
    }
    const r = await reisolateQuarantinedCandidates(guiMem, ids);
    auditLog(dataDir, { type: "p0.quarantine.reisolate", action: "gui", agent: "gui", count: (r.results || []).filter((x) => x.ok).length, ids, ok: !!r.ok });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/p0/candidates/quarantine/promote" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "直接晋升隔离候选需要 confirm:true（显式确认污染项）" }, origin);
      return true;
    }
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && x.startsWith("mem:"));
    if (!ids.length) {
      reply(res, 400, { ok: false, error: "ids 不能为空" }, origin);
      return true;
    }
    const confirmedAt = new Date().toISOString();
    const r = await promoteQuarantinedCandidates(guiMem, ids, { confirmedBy: "user:gui", confirmedAt });
    const conflict = (r.results || []).some((x) => x && x.error === P0_CONFLICT_PENDING);
    auditLog(dataDir, { type: "p0.quarantine.promote", action: "gui", agent: "gui", count: (r.results || []).filter((x) => x.ok).length, ids, ok: r.ok === true && !conflict, detail: (conflict ? P0_CONFLICT_PENDING + "；" : "") + "confirmedBy=user:gui" });
    if (conflict) {
      reply(res, 409, { ok: false, code: P0_CONFLICT_PENDING, error: "与现有 L0/L1 存在未裁决互斥冲突，请先在冲突裁决面板 /api/p0/conflicts/resolve 裁决（不写库、不自动降级 L0/L1）", results: r.results }, origin);
      return true;
    }
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/p0/conflicts" && method === "GET") {
    const r = await listP0Conflicts(guiMem);
    reply(res, 200, r, origin);
    return true;
  }
  if (p === "/api/p0/candidates/confirm" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "确认 P0 候选需要 confirm:true（危险操作二次确认；缺值不写库）" }, origin);
      return true;
    }
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && (x.startsWith("mem:") || x.startsWith("pending:")));
    if (!ids.length) {
      reply(res, 400, { ok: false, error: "ids 不能为空" }, origin);
      return true;
    }
    const confirmedAt = new Date().toISOString();
    const results = [];
    for (const id of ids) results.push(await confirmP0Candidate(guiMem, id, { replace: b.replace === true, confirmedBy: "user:gui", confirmedAt }));
    const conflict = results.some((x) => x && x.error === P0_CONFLICT_PENDING);
    const ok = results.every((r) => r.ok);
    auditLog(dataDir, { type: "p0.confirm", action: "gui", agent: "gui", count: results.filter((r) => r.ok).length, ids, ok: ok && !conflict, detail: (conflict ? P0_CONFLICT_PENDING + "；" : "") + "confirmedBy=user:gui" });
    if (conflict) {
      reply(res, 409, { ok: false, code: P0_CONFLICT_PENDING, error: "与现有 L0/L1 存在未裁决互斥冲突，请先在冲突裁决面板 /api/p0/conflicts/resolve 裁决（不写库、不自动降级 L0/L1）", results }, origin);
      return true;
    }
    reply(res, ok ? 200 : 400, { ok, results }, origin);
    return true;
  }
  if (p === "/api/p0/candidates/reject" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && (x.startsWith("mem:") || x.startsWith("pending:")));
    if (!ids.length) {
      reply(res, 400, { ok: false, error: "ids 不能为空" }, origin);
      return true;
    }
    const results = [];
    for (const id of ids) results.push(await rejectP0Candidate(guiMem, id));
    auditLog(dataDir, { type: "p0.reject", action: "gui", agent: "gui", count: results.length, ids, ok: true });
    reply(res, 200, { ok: true, results }, origin);
    return true;
  }
  if (p === "/api/p0/candidates/undo-reject" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && x.startsWith("mem:"));
    const results = [];
    for (const id of ids) results.push(await undoRejectP0Candidate(guiMem, id));
    reply(res, 200, { ok: true, results }, origin);
    return true;
  }
  if (p === "/api/p0/candidates/defer" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && x.startsWith("mem:"));
    const days = Number(b.days) || 7;
    const results = [];
    for (const id of ids) results.push(await deferP0Candidate(guiMem, id, days));
    auditLog(dataDir, { type: "p0.defer", action: "gui", agent: "gui", count: results.length, ids, ok: true });
    reply(res, 200, { ok: true, results }, origin);
    return true;
  }
  if (p === "/api/p0/candidates/merge" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const r = await mergeP0Candidates(guiMem, b.ids, b.text);
    auditLog(dataDir, { type: "p0.merge", action: "gui", agent: "gui", count: Array.isArray(b.ids) ? b.ids.length : 0, ok: !!r.ok });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/p0/candidates/coexist" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const id = String(b.id || "");
    const r = await coexistP0Candidate(guiMem, id);
    auditLog(dataDir, { type: "p0.coexist", action: "gui", agent: "gui", count: 1, ids: [id], ok: !!r.ok });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/p0/conflicts/resolve" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const r = await resolveP0Conflict(guiMem, b.a, b.b, b.mode, b.text);
    auditLog(dataDir, { type: "p0.resolve", action: "gui", agent: "gui", ok: !!r.ok, detail: "mode=" + b.mode });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/ladder" && method === "POST") {
    // 1.4.4 记忆蒸馏阶梯：P4 明细 → P3 要点 → P2 专题 → P1 规律 → P0 铁律（需确认）。
    const b = JSON.parse((await readBody(req)) || "{}");
    const dry = b.dry !== false;
    const confirmP0 = b.confirmP0 === true;
    const r = await distillLadder(guiMem, { apply: !dry, confirmP0 });
    if (!dry) {
      auditLog(dataDir, { type: "memory.ladder", action: "apply", agent: "gui", count: r.total, detail: `p3=${r.p3} p2=${r.p2} p1=${r.p1} p0=${r.p0} kept=${r.keptProject} lowValue=${r.lowValue}` });
    }
    reply(res, 200, { ok: true, ...r }, origin);
    return true;
  }
  if (p === "/api/memories/merge" && method === "POST") {
    // 1.4.7：勾选合并蒸馏。新记录保留，旧记录同事务删除。
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).filter((x) => typeof x === "string" && x.startsWith("mem:")))];
    if (ids.length < 2) {
      reply(res, 400, { ok: false, error: "至少选择 2 条记忆" }, origin);
      return true;
    }
    const r = await guiMem.mergeRecords(ids, {
      dryRun: b.dryRun === true,
      text: typeof b.text === "string" ? b.text : undefined,
      title: typeof b.title === "string" ? b.title : undefined,
      scope: typeof b.scope === "string" ? b.scope : undefined,
      priority: b.priority === undefined ? undefined : Number(b.priority),
      kind: typeof b.kind === "string" ? b.kind : undefined,
      tags: Array.isArray(b.tags) ? b.tags : undefined,
    });
    auditLog(dataDir, {
      type: "memory.merge",
      action: r.dry ? "dry" : "merge",
      project: guiMem.pid,
      agent: "gui",
      count: r.removed || 0,
      ids: r.id ? [r.id] : [],
      ok: !!r.ok,
      detail: "selected=" + ids.length,
    });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/memories/delete" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : [b.id]).filter((x) => typeof x === "string" && x.startsWith("mem:")))];
    if (!ids.length) {
      reply(res, 400, { ok: false, error: "ids 不能为空" }, origin);
      return true;
    }
    // 备份：按记录自己的 projectID 跨实例收集
    guiMem.store.refresh(true);
    const records = [];
    const targets = new Map();
    for (const id of ids) {
      try {
        const rec = await guiMem.store.get(id);
        if (!rec) continue;
        records.push(rec);
        const owner = rec.scope === "global" ? "__global__" : String(rec.projectID || "");
        if (!targets.has(owner)) targets.set(owner, await memForRecord(id, mem));
      } catch {}
    }
    if (!records.length) {
      reply(res, 404, { ok: false, error: "没有可删除的条目" }, origin);
      return true;
    }
    const backup = partialBackup(records, { operation: "memory.delete", projectName: "批量删除 " + records.length + " 条" });
    if (!backup.ok) {
      reply(res, 500, { ok: false, error: "删除前备份失败，已取消删除: " + backup.error }, origin);
      return true;
    }
    let removed = 0;
    const errors = [];
    for (const [owner, target] of targets) {
      const own = records.filter((r) => (r.scope === "global" ? "__global__" : String(r.projectID || "")) === owner).map((r) => r.id);
      // 1.4.3：每个 store 一次事务批量删（多线程并发下不放大锁竞争）
      const r = await target.forgetMany(own);
      if (r.ok) removed += r.removed;
      for (const f of r.foreign || []) errors.push(f + ": 属于其他项目，已跳过");
    }
    auditLog(dataDir, {
      type: "memory.delete",
      action: "bulk",
      agent: "gui",
      projectName: records.every((r) => r.scope === "global") ? "全局记忆" : records[0].projectName || "",
      count: removed,
      ids: ids.slice(0, 200),
      detail: "backup=" + backup.file + (errors.length ? " errors=" + errors.length : ""),
      ok: removed > 0,
    });
    reply(res, 200, { ok: removed > 0, removed, requested: ids.length, backup, errors: errors.slice(0, 10) }, origin);
    return true;
  }
  // 1.4.6（评审 P3-1）：热轮换浏览器凭据；旧会话令牌立即失效，不重启进程。
  if (p === "/api/gui/rotate" && method === "POST") {
    const next = randomBytes(32).toString("hex");
    try {
      mkdirSync(dirname(guiAuthFile), { recursive: true });
      writeFileSync(guiAuthFile, next + "\n", { encoding: "utf8", mode: 0o600 });
      tightenFileAcl(guiAuthFile);
    } catch (err) {
      reply(res, 500, { ok: false, error: "凭据文件写入失败: " + String(err && err.message ? err.message : err) }, origin);
      return true;
    }
    guiAuth = next;
    sessionTokens.clear();
    auditLog(dataDir, { type: "gui.rotate", action: "rotate", agent: "gui", ok: true, detail: "old sessions revoked" });
    reply(res, 200, { ok: true, url: "http://127.0.0.1:" + port + "/#k=" + next, port }, origin);
    return true;
  }
  if (p === "/api/gui/port" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const next = Number(b.port);
    if (!Number.isFinite(next) || next < 1024 || next > 65535) {
      reply(res, 400, { ok: false, error: "端口范围 1024–65535" }, origin);
      return true;
    }
    await guiMem.setMeta("meta:gui", { port: next });
    auditLog(dataDir, { type: "gui.port", action: "save", agent: "gui", detail: "port=" + next });
    reply(res, 200, { ok: true, port: next, restartRequired: b.restart !== true }, origin);
    return true;
  }
  // 1.4.3 路由式端口切换：同进程监听新端口 → /health 通过 → 应答 → 延迟关旧端口；失败回滚。
  if (p === "/api/gui/restart" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    let target = Number(b.port);
    if (!Number.isFinite(target) || target <= 0) {
      const saved = await guiMem.getMeta("meta:gui");
      target = Number(saved && saved.port) || publicPort || port;
    }
    const r = await switchPort(target);
    auditLog(dataDir, {
      type: "gui.port",
      action: "restart",
      agent: "gui",
      detail: "target=" + target + " switched=" + !!r.switched,
      ok: !!r.ok,
    });
    reply(res, r.ok ? 200 : 500, r, origin);
    return true;
  }
  if (p === "/api/stats") {
    if (url.searchParams.get("all") === "1") {
      guiMem.store.refresh(true);
      const kinds = {};
      const layerTally = Object.fromEntries(LAYER_ORDER.map((l) => [l, 0]));
      let projectCount = 0;
      let globalCount = 0;
      let visible = 0;
      let vecIndexed = 0;
      for (const [k, v] of guiMem.store.map) {
        if (k.startsWith("vec:") && k !== "vec:meta") vecIndexed++;
        if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
        if (v.disabled === true) continue;
        visible++;
        if (v.scope === "global") globalCount++;
        else projectCount++;
        kinds[v.kind || "note"] = (kinds[v.kind || "note"] || 0) + 1;
        const lx = layerOfRecord(v);
        layerTally[lx] = (layerTally[lx] || 0) + 1;
      }
      const baseStats = await guiMem.stats();
      reply(
        res,
        200,
        {
          ok: true,
          allProjects: true,
          projectCount,
          globalCount,
          visible,
          kinds,
          layers: layerTally,
          layerLabels: Object.fromEntries(LAYER_ORDER.map((l) => [l, LAYERS[l].label])),
          vecIndexed,
          vecStatus: baseStats.vecStatus,
          vecReady: baseStats.vecReady,
          currentProjectId: baseStats.projectId,
          currentProjectDir: baseStats.projectDir,
          currentProjectCount: baseStats.projectCount,
          currentProjectSource: baseStats.projectSource,
          currentProjectRegistered: baseStats.projectRegistered,
          currentProjectBound: baseStats.projectBound,
          ancestorProject: baseStats.ancestorProject,
          autoCapture: baseStats.autoCapture,
        },
        origin,
      );
      return true;
    }
    mem.store.refresh(true);
    reply(res, 200, { ok: true, ...(await mem.stats()) }, origin);
    return true;
  }
  // 1.5.12 B 方案：全局非 P0 清单（只读；升 P0 由用户在本页逐条点击确认后走 /api/memory/priority）。
  if (p === "/api/global-triage" && method === "GET") {
    guiMem.store.refresh(true);
    // 用户 2026-12-20 追加：垃圾蒸馏/低价值残留自动删除，不进入全局清单、不占条数。
    let purgedGarbage = null;
    try {
      purgedGarbage = await purgeLowValueGarbage(guiMem);
      if (purgedGarbage && (purgedGarbage.removedCount || purgedGarbage.rejectedPending.length)) {
        auditLog(dataDir, { type: "memory.hygiene", action: "auto-purge", agent: "gui", ok: true, count: purgedGarbage.removedCount, ids: purgedGarbage.removedRecords.map((x) => x.id).slice(0, 20), detail: "removed=" + purgedGarbage.removedCount + " rejectedPending=" + purgedGarbage.rejectedPending.length + " reasons=" + purgedGarbage.removedRecords.map((x) => x.reason).slice(0, 5).join("；") });
      }
    } catch {}
    const items = [];
    for (const [k, v] of guiMem.store.map) {
      if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
      const sc = v.scope === "global" ? "global" : "project";
      if (sc !== "global") continue;
      const priority = Number.isFinite(Number(v.priority)) ? Math.round(Number(v.priority)) : 4;
      const tags = Array.isArray(v.tags) ? v.tags.map((t) => String(t)) : [];
      const legacyLow = tags.some((t) => t.toLowerCase() === "legacy-low");
      const iron = isIronRule(v);
      let status = "other";
      if (v.disabled === true) status = "disabled";
      else if (priority === 0) status = "p0";
      else if (iron && priority < 5) status = "legacyIron"; // 旧铁律（全局 fact + 铁律标签，仍每轮 system 生效）
      else if (priority === 6 || legacyLow) status = "p6";
      else if (priority >= 1 && priority <= 4) status = "triage";
      else status = "p5";
      const planLine = "- [铁律] " + String(v.title || "") + (String(v.text || "") ? " :: " + String(v.text || "") : "");
      const low = lowValueOf(v);
      items.push({
        id: String(v.id || k),
        planTokens: estimateTokens(planLine) + 8, // 与 p0-check 同口径：本条升 P0 后预计占用 tokens
        title: String(v.title || ""),
        text: String(v.text || ""),
        lowValue: low.lowValue,
        lowValueReason: low.lowValueReason,
        lowValueManual: v.lowValueManual === true,
        kind: String(v.kind || "note"),
        scope: "global",
        priority,
        tags,
        ts: Number(v.ts) || 0,
        refs: Array.isArray(v.refs) ? v.refs : [],
        disabled: v.disabled === true,
        source: typeof v.source === "string" ? v.source : "",
        runtime: v.runtime && typeof v.runtime === "object" ? v.runtime : null,
        agents: Array.isArray(v.agents) ? v.agents : [],
        iron,
        legacyLow,
        status,
      });
    }
    const order = { triage: 0, legacyIron: 1, p6: 2, p5: 3, other: 4, p0: 5, disabled: 6 };
    items.sort((a, b2) => (order[a.status] - order[b2.status]) || (a.priority - b2.priority) || (b2.ts - a.ts));
    const stats = {
      total: items.length,
      p0: items.filter((x) => x.status === "p0").length,
      legacyIron: items.filter((x) => x.status === "legacyIron").length,
      triage: items.filter((x) => x.status === "triage").length,
      p6: items.filter((x) => x.status === "p6").length,
      disabled: items.filter((x) => x.disabled === true).length,
    };
    let p0Check = null;
    try {
      const pc = await guiMem.p0Check();
      p0Check = { count: pc.count, p0Tokens: pc.p0Tokens, p0Budget: pc.p0Budget, p0Over: pc.p0Over };
    } catch {}
    reply(res, 200, { ok: true, items, stats, p0Check }, origin);
    return true;
  }
  if (p === "/api/memories" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    const projectIdQ = String(url.searchParams.get("projectId") || "").trim();
    const scope = url.searchParams.get("scope") || "all";
    const kind = url.searchParams.get("kind") || "";
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 20)));
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    const layerQ = String(url.searchParams.get("layer") || "").trim();
    const cParse = parseConditionStringChecked(url.searchParams.get("condition") || "");
    if (!cParse.ok) { reply(res, 400, { ok: false, error: "invalid-condition", code: cParse.error, invalid: cParse.invalid || "", allowedKeys: CONDITION_KEYS }, origin); return true; }
    const condQ = cParse.cond;
    const layerCheck = parseLayerFilter(layerQ || condQ.layer || "");
    if (!layerCheck.ok) { reply(res, 400, { ok: false, error: "invalid-layer", invalid: layerCheck.invalid, allowed: layerLegend() }, origin); return true; }
    const kindQ = String(kind || condQ.kind || "");
    const condRes = composeRecordFilter({ ...condQ, kind: kindQ || undefined, layer: layerQ || condQ.layer || undefined, tag: condQ.tag || undefined, tags: condQ.tags || undefined, scope: undefined, condScope: condQ.scope });
    if (!condRes.ok) { reply(res, 400, { ok: false, error: "invalid-condition", code: condRes.error, invalid: condRes.invalid || "" }, origin); return true; }
    // T304（FR-302）：列表默认含工具流水（007 管理列表完整显示）；搜索/筛选仅显式 kind=tool、layer=A、tag=tool-log 或 includeToolLog=1 时命中工具流水。
    const includeToolLogQ = ["1", "true", "yes", "on"].includes(String(url.searchParams.get("includeToolLog") || "").trim().toLowerCase());
    const toolTagCond = (Array.isArray(condQ.tags) ? condQ.tags : []).concat(condQ.tag ? [condQ.tag] : []).some((t) => String(t).toLowerCase() === "tool-log");
    const explicitTool = includeToolLogQ || kindQ === "tool" || !!(layerCheck.layers && layerCheck.layers.includes("A")) || toolTagCond;
    if (url.searchParams.get("all") === "1" || projectIdQ) {
      guiMem.store.refresh(true);
      const meta = await getProjectMeta();
      if (projectIdQ && !guiMem.store.map.has("meta:count:p:" + projectIdQ) && !(meta[projectIdQ] && typeof meta[projectIdQ] === "object")) {
        reply(res, 400, { ok: false, error: "invalid-project", invalid: projectIdQ }, origin);
        return true;
      }
      const idQ = String(url.searchParams.get("id") || "").trim().toLowerCase();
      const titleQ = String(url.searchParams.get("title") || "").trim().toLowerCase();
      const textQ = String(url.searchParams.get("text") || "").trim().toLowerCase();
      const projectQ = String(url.searchParams.get("projectName") || url.searchParams.get("project") || "").trim().toLowerCase();
      const agentsQ = String(url.searchParams.get("agents") || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const hostQ = String(url.searchParams.get("host") || "").trim().toLowerCase();
      const orphanOnly = url.searchParams.get("orphan") === "1";
      const prioQ = url.searchParams.get("priority");
      const prio = prioQ === null || prioQ === "" ? -1 : Math.round(Number(prioQ));
      const hasSearchCond = !!(q || idQ || titleQ || textQ || condQ.title);
      // T304 P3-1：管理列表同样不展示已过期记录（ephemeral 过期 / tool-log 按 expiresAt 或 ts+TTL 过期）。
      const rawOptsTtl = (await guiMem.store.get("meta:opts")) || {};
      const nowExpire = Date.now();
      const all = [];
      for (const [k, v] of guiMem.store.map) {
        if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
        if (v.ephemeral === true && Number(v.expiresAt) > 0 && Number(v.expiresAt) <= nowExpire) continue;
        if (isToolLogRecord(v) && toolLogExpired(v, rawOptsTtl, nowExpire)) continue;
        if (hasSearchCond && !explicitTool && isToolLogRecord(v)) continue;
        const sc = v.scope === "global" ? "global" : "project";
        if (projectIdQ && String(v.projectID || "") !== projectIdQ) continue;
        if (!projectIdQ && scope === "project" && sc !== "project") continue;
        if (!projectIdQ && scope === "global" && sc !== "global") continue;
        if (!condRes.match(v)) continue;
        if (idQ && !String(v.id || k).toLowerCase().includes(idQ)) continue;
        if (titleQ && !String(v.title || "").toLowerCase().includes(titleQ)) continue;
        if (textQ && !String(v.text || "").toLowerCase().includes(textQ)) continue;
        const pm = meta[v.projectID] || {};
        if (projectQ) {
          const label = String(pm.projectName || pm.alias || pm.path || "").toLowerCase();
          if (!label.includes(projectQ)) continue;
        }
        if (orphanOnly && pm.orphan !== true) continue;
        if (prio >= 0 && Number(v.priority === undefined ? 4 : v.priority) !== prio) continue;
        if (agentsQ.length) {
          const agents = (Array.isArray(v.agents) ? v.agents : []).map((a) => String(a).toLowerCase());
          if (!agentsQ.every((a) => agents.includes(a))) continue;
        }
        if (hostQ) {
          const h = String((v.runtime && v.runtime.host) || "").toLowerCase();
          if (h !== hostQ) continue;
        }
        if (q) {
          const hay = String(v.id || k) + "\n" + String(v.title || "") + "\n" + String(v.text || "");
          if (!hay.toLowerCase().includes(q.toLowerCase())) continue;
        }
        all.push(v);
      }
      all.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
      reply(res, 200, { ok: true, allProjects: true, ...(projectIdQ ? { projectId: projectIdQ } : {}), items: all.slice(offset, offset + limit).map(recordSummary), ids: all.map((x) => x.id), total: all.length }, origin);
      return true;
    }
    mem.store.refresh(true);
    if (q) {
      const r = await mem.search(q, { scope, limit: Math.min(100, offset + limit), includeToolLog: explicitTool, layer: layerQ || condQ.layer || undefined, kind: kindQ || undefined, status: condQ.status || undefined, tag: condQ.tag || undefined, tags: condQ.tags, disabled: condQ.disabled, title: condQ.title, condScope: condQ.scope });
      reply(res, 200, { ok: true, items: r.hits.slice(offset).map((h) => recordSummary(h.record)), total: r.hits.length, scanned: r.scanned, query: q, layerFilter: layerCheck.layers || null, layers: r.layers || undefined }, origin);
      return true;
    }
    const hasFilterCond = !!(condQ.title || condQ.tag || condQ.tags || condQ.status || condQ.disabled !== undefined || (condQ.scope && condQ.scope !== "all"));
    const r = await mem.list({ scope, limit: offset + limit, includeDisabled: true, includeToolLog: explicitTool || !hasFilterCond, layer: layerQ || condQ.layer || undefined, kind: kindQ || undefined, status: condQ.status || undefined, tag: condQ.tag || undefined, tags: condQ.tags, disabled: condQ.disabled, title: condQ.title, condScope: condQ.scope });
    const items = kindQ ? r.items.filter((x) => x.kind === kindQ) : r.items;
    reply(res, 200, { ok: true, items: items.slice(offset).map(recordSummary), total: r.total, scanned: r.scanned, layerFilter: layerCheck.layers || null, layers: r.layers || undefined }, origin);
    return true;
  }
  if (p === "/api/memories" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const text = String(b.text || "").trim();
    if (!text) {
      reply(res, 400, { ok: false, error: "text 不能为空" }, origin);
      return true;
    }
    // 1.5.12 B 方案：全局只留 P0——GUI 新增全局非 P0 默认拒绝（allowGlobalNonP0=true 显式确认才放行）。
    const addScope = b.scope === "global" ? "global" : "project";
    if (isGlobalNonP0(addScope, b.priority) && b.allowGlobalNonP0 !== true) {
      reply(res, 400, { ok: false, error: GLOBAL_NON_P0_ERROR }, origin);
      return true;
    }
    // 1.5.13：用户手动新增设为 P0/P1 须 confirm:true（危险操作二次确认；缺值 400 不写库）并做 L0/L1 冲突检查。
    const addPrio = b.priority === undefined || b.priority === null || b.priority === "" ? null : Math.round(Number(b.priority));
    const needsConfirm = addPrio === 0 || addPrio === 1;
    if (needsConfirm && b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm", error: "新增 P0/P1 记忆需要 confirm:true（危险操作二次确认；缺值不写库）" }, origin);
      return true;
    }
    if (needsConfirm) {
      const addTitle = typeof b.title === "string" ? b.title : "";
      const addLow = lowValueOf({ text, title: addTitle, lowValueManual: false });
      const lowReason = addPrio === 0 ? addLow.lowValueReason : "";
      if (lowReason) {
        auditLog(dataDir, { type: "memory.gate", action: "low-value", agent: "gui", ok: false, detail: "低价值/疑似测试残留内容不可设为 R0 全局铁律：" + lowReason });
        reply(res, 400, { ok: false, code: "low-value", error: "低价值/疑似测试残留内容不可设为 R0 全局铁律：" + lowReason, detail: lowReason }, origin);
        return true;
      }
      guiMem.store.refresh(true);
      const gate = await checkRuleConflictGate(guiMem, { id: "", text, targetPriority: addPrio });
      if (!gate.ok) {
        auditLog(dataDir, { type: "memory.gate", action: "conflict", agent: "gui", ok: false, detail: P0_CONFLICT_PENDING + "；用户手动新增 P0/P1 与现有 L0/L1 存在未裁决互斥冲突（不写库）" });
        reply(res, 409, { ok: false, code: P0_CONFLICT_PENDING, error: "与现有 L0/L1 存在未裁决互斥冲突，请先在冲突裁决面板 /api/p0/conflicts/resolve 裁决（不写库、不自动降级 L0/L1）", conflicts: gate.conflicts || [] }, origin);
        return true;
      }
    }
    // 1.5.8（用户裁定）：GUI 手动写入是用户直接编辑，属最高权限。
    // checkMemoryWrite 只约束 AI/CLI/MCP/导入等自动通道，不再拦截用户。
    const selfCheck = b.q1 === true && b.q2 === true && b.q3 === true ? "自检已勾选" : "自检未勾选";
    const confirmedAt = new Date().toISOString();
    auditLog(dataDir, { type: "memory.gate", action: "bypass", agent: "gui", ok: true, code: "USER_DIRECT", detail: "用户手动新增：跳过 AI 写入闸门；" + selfCheck + (needsConfirm ? "；confirmedBy=user:gui" : "") });
    // T304 P2-1：GUI 手动新增 kind=tool 默认普通记录（不静默隔离/不被 TTL 清）；显式 toolLog:true 才写入工具流水审计（A 层+TTL）。
    const addKind = ["note", "user", "tool", "fact"].includes(b.kind) ? b.kind : "note";
    const addToolLog = addKind === "tool" && b.toolLog === true;
    const r = await mem.add({
      text,
      kind: addKind,
      scope: b.scope === "global" ? "global" : "project",
      title: typeof b.title === "string" ? b.title : "",
      tags: Array.isArray(b.tags) ? b.tags : [],
      agents: Array.isArray(b.agents) ? b.agents : [],
      priority: b.priority,
      source: "gui",
      ...(addKind === "tool" ? { toolLog: addToolLog } : {}),
      ...(needsConfirm ? { confirmedBy: "user:gui", confirmedAt } : {}),
    });
    if (r && r.ok === false) {
      if (r.error === "low-value") auditLog(dataDir, { type: "memory.gate", action: "low-value", agent: "gui", ok: false, detail: "新增 P0 被引擎拒绝：" + (r.detail || "") });
      reply(res, 400, { ok: false, ...r }, origin);
      return true;
    }
    reply(res, 200, { ok: true, ...r, ...(addKind === "tool" ? { toolLogMode: addToolLog ? "audit" : "plain" } : {}) }, origin);
    return true;
  }
  const moveOne = p.match(/^\/api\/memories\/([^/]+)\/move$/);
  if (moveOne && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const id = decodeURIComponent(moveOne[1]);
    const target = await memForRecord(id, mem);
    const r = await target.moveRecord(id, b.to);
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  const one = p.match(/^\/api\/memories\/([^/]+)$/);
  if (one) {
    const id = decodeURIComponent(one[1]);
    if (method === "GET") {
      mem.store.refresh(true);
      const rec = await mem.store.get(id);
      reply(res, rec ? 200 : 404, rec ? { ok: true, record: rec } : { ok: false, error: "找不到条目" }, origin);
      return true;
    }
    if (method === "DELETE") {
      const target = await memForRecord(id, mem);
      const r = await target.forget(id);
      auditLog(dataDir, { type: "memory.delete", action: "delete", agent: "gui", count: 1, ids: [id], ok: !!r.ok });
      reply(res, r.ok ? 200 : 400, { ok: !!r.ok, ...r }, origin);
      return true;
    }
    if (method === "PATCH") {
      const b = JSON.parse((await readBody(req)) || "{}");
      const isContentEdit =
        b.text !== undefined ||
        b.title !== undefined ||
        b.kind !== undefined ||
        b.tags !== undefined ||
        b.priority !== undefined ||
        b.projectName !== undefined ||
        b.runtime !== undefined ||
        Array.isArray(b.agents) ||
        b.scope !== undefined ||
        b.projectID !== undefined ||
        b.lowValueManual !== undefined;
      if (!isContentEdit && typeof b.disabled !== "boolean") {
        reply(res, 400, { ok: false, error: "PATCH 需要 text/title/kind/tags/lowValueManual 或 disabled" }, origin);
        return true;
      }
      const target = await memForRecord(id, mem);
      let patchNeedsConfirm = false;
      const editsText =
        b.text !== undefined ||
        b.title !== undefined ||
        b.kind !== undefined ||
        b.tags !== undefined ||
        b.priority !== undefined;
      if (editsText) {
        const rec = await target.store.get(id);
        if (!rec) {
          reply(res, 404, { ok: false, error: "找不到条目" }, origin);
          return true;
        }
        // 1.5.12 B 方案：全局只留 P0——把记录改为全局非 P0（改优先级或项目→全局）默认拒绝，显式确认才放行。
        const recScope = rec.scope === "global" ? "global" : "project";
        const recPrio = rec.priority === undefined ? 4 : Math.round(Number(rec.priority));
        const nextScope = b.scope !== undefined ? (b.scope === "global" ? "global" : "project") : recScope;
        const nextPrio = b.priority !== undefined ? Math.round(Number(b.priority)) : recPrio;
        const nextText = b.text !== undefined ? String(b.text) : String(rec.text || "");
        const nextTitle = b.title !== undefined ? String(b.title) : String(rec.title || "");
        const manualNow = b.lowValueManual !== undefined ? b.lowValueManual === true : rec.lowValueManual === true;
        const touchesText = b.text !== undefined || b.title !== undefined;
        const createsGlobalNonP0 =
          nextScope === "global" &&
          Number.isFinite(nextPrio) &&
          nextPrio !== 0 &&
          (recScope !== "global" || (b.priority !== undefined && nextPrio !== recPrio));
        if (createsGlobalNonP0 && b.allowGlobalNonP0 !== true) {
          reply(res, 400, { ok: false, error: GLOBAL_NON_P0_ERROR }, origin);
          return true;
        }
        // 1.5.13：用户手动编辑并设为 P0/P1（含编辑现有 P0/P1 的文本/层级）须 confirm:true + L0/L1 冲突检查。
        const editConfirm = Number.isFinite(nextPrio) && (nextPrio === 0 || nextPrio === 1);
        if (editConfirm) {
          if (b.confirm !== true) {
            reply(res, 400, { ok: false, code: "confirm", error: "编辑并设为 P0/P1 需要 confirm:true（危险操作二次确认；缺值不写库）" }, origin);
            return true;
          }
          if (typeof target.store.refresh === "function") target.store.refresh(true);
          if ((nextPrio === 0 || recPrio === 0) && touchesText) {
            const low = lowValueOf({ text: nextText, title: nextTitle, lowValueManual: manualNow });
            if (low.lowValue) {
              auditLog(dataDir, { type: "memory.gate", action: "low-value", agent: "gui", ok: false, detail: "低价值/疑似测试残留内容不可设为 R0 全局铁律：" + low.lowValueReason });
              reply(res, 400, { ok: false, code: "low-value", error: "低价值/疑似测试残留内容不可设为 R0 全局铁律：" + low.lowValueReason, detail: low.lowValueReason }, origin);
              return true;
            }
          }
          const gate = await checkRuleConflictGate(target, { id, text: nextText, targetPriority: nextPrio });
          if (!gate.ok) {
            auditLog(dataDir, { type: "memory.gate", action: "conflict", agent: "gui", ok: false, detail: P0_CONFLICT_PENDING + "；用户手动编辑 P0/P1 与现有 L0/L1 存在未裁决互斥冲突（不写库）" });
            reply(res, 409, { ok: false, code: P0_CONFLICT_PENDING, error: "与现有 L0/L1 存在未裁决互斥冲突，请先在冲突裁决面板 /api/p0/conflicts/resolve 裁决（不写库、不自动降级 L0/L1）", conflicts: gate.conflicts || [] }, origin);
            return true;
          }
          patchNeedsConfirm = true;
        }
        if (!editConfirm && recPrio === 0 && touchesText) {
          const low = lowValueOf({ text: nextText, title: nextTitle, lowValueManual: manualNow });
          if (low.lowValue) {
            auditLog(dataDir, { type: "memory.gate", action: "low-value", agent: "gui", ok: false, detail: "已有 P0 条目编辑为低价值内容被拒绝：" + low.lowValueReason });
            reply(res, 400, { ok: false, code: "low-value", error: "已有 P0 条目编辑为低价值内容被拒绝：" + low.lowValueReason, detail: low.lowValueReason }, origin);
            return true;
          }
        }
        // 1.5.8（用户裁定）：用户手动编辑属最高权限，不套用 AI 记忆闸门
        // （资产路径、三问、状态词等只约束自动写入通道）。
        const selfCheck = b.q1 === true && b.q2 === true && b.q3 === true ? "自检已勾选" : "自检未勾选";
        auditLog(dataDir, { type: "memory.gate", action: "bypass", agent: "gui", ok: true, code: "USER_DIRECT", detail: "用户手动编辑：跳过 AI 写入闸门；" + selfCheck + (patchNeedsConfirm ? "；confirmedBy=user:gui" : "") });
      }
      if (b.scope !== undefined || b.projectID !== undefined) {
        const targetScope = b.scope === "global" ? "global" : "project";
        const targetPid = targetScope === "global" ? "" : String(b.projectID || "");
        if (targetScope === "project" && !targetPid) {
          reply(res, 400, { ok: false, error: "切到项目域必须选择项目" }, origin);
          return true;
        }
        const moved = await target.changeScope(id, targetScope, targetPid);
        if (!moved.ok) {
          reply(res, 400, moved, origin);
          return true;
        }
      }
      let r = isContentEdit
        ? await target.updateRecord(id, (() => {
            const patch = { ...b };
            delete patch.allowGlobalNonP0;
            delete patch.confirm;
            if (patchNeedsConfirm) {
              patch.confirmedBy = "user:gui";
              patch.confirmedAt = new Date().toISOString();
            }
            return patch;
          })())
        : await target.setDisabled(id, b.disabled === true);
      // 1.4.3：编辑弹窗的 agent 多选 → 批量打标（覆盖式）
      if (r.ok && Array.isArray(b.agents)) {
        const sa = await target.setAgents(id, b.agents);
        if (sa.ok) r = { ...r, record: sa.record };
      }
      if (r.ok && isContentEdit && typeof b.disabled === "boolean") {
        const d = await target.setDisabled(id, b.disabled);
        if (d.ok) r = { ...r, disabled: d.disabled };
      }
      if (r && r.ok === false && r.error === "low-value") {
        auditLog(dataDir, { type: "memory.gate", action: "low-value", agent: "gui", ok: false, ids: [id], detail: "PATCH 被引擎低价值闸门拒绝：" + (r.detail || "") });
      }
      if (r && r.ok && b.lowValueManual !== undefined) {
        auditLog(dataDir, { type: "memory.gate", action: "low-value-manual", agent: "gui", ok: true, ids: [id], detail: "lowValueManual=" + (b.lowValueManual === true) });
      }
      auditLog(dataDir, {
        type: "memory.update",
        action: "update",
        project: r.record && r.record.projectID,
        projectName: r.record && r.record.projectName,
        agent: "gui",
        count: 1,
        ids: [id],
        ok: !!r.ok,
      });
      reply(res, r.ok ? 200 : 400, { ok: !!r.ok, ...(r && r.error === "low-value" ? { code: "low-value" } : {}), ...r }, origin);
      return true;
    }
  }
  if (p === "/api/config/meta") {
    reply(res, 200, { ok: true, defaults: DEFAULTS, keys: OPTION_KEYS, meta: PARAM_META, groups: PARAM_GROUPS, p0Budget: P0_BUDGET_INFO }, origin);
    return true;
  }
  if (p === "/api/config") {
    const agent = String(url.searchParams.get("agent") || "").trim().toLowerCase();
    if (method === "GET") {
      reply(res, 200, { ok: true, ...(await mem.config({ agent })) }, origin);
      return true;
    }
    if (method === "PATCH" || method === "POST") {
      const b = JSON.parse((await readBody(req)) || "{}");
      const applyBody = b.apply || b;
      const savedCfg = await mem.config({ apply: applyBody, clear: b.clear === true, agent: b.agent || "", admissionContext: ngAdmissionCtx });
      // P2-1：运行时配置应用同受 restart 准入检查（只影响本次运行的有效模式/诊断，不改写 opts；warn-only 不变）。
      const touchedKeys = applyBody && typeof applyBody === "object" ? Object.keys(applyBody) : [];
      const touchesMode = touchedKeys.includes("nodeMemoryRestartMode");
      const touchesBudget = touchedKeys.includes("nodeMemorySoftMB") || touchedKeys.includes("nodeMemoryHardMB");
      if (b.clear === true || touchesMode || touchesBudget) {
        const cfgActor = hasUiSession(req) ? "gui" : "api";
        if (touchesMode || b.clear === true) {
          const paramsNow = savedCfg.params || {};
          const adm = paramsNow.nodeMemoryRestartAdmission || evaluateRestartAdmission({ requestedMode: "warn-only" });
          nodeGuard.restartRequestedMode = adm.requestedMode;
          nodeGuard.restartAdmission = adm;
          nodeGuard.restartMode = adm.effectiveMode;
          if (adm.applicable && adm.degraded) ngAudit("node.restart.degraded", "degraded", ngAdmissionDetail(adm, cfgActor, "runtime-config"));
          else if (adm.applicable) ngAudit("node.restart.mode-applied", "applied", ngAdmissionDetail(adm, cfgActor, "runtime-config"));
        } else if (nodeGuard.restartMode === "restart") {
          const paramsNow = savedCfg.params || {};
          const adm = evaluateRestartAdmission({
            requestedMode: "restart",
            softMB: paramsNow.nodeMemorySoftMB,
            hardMB: paramsNow.nodeMemoryHardMB,
            explicitSoft: !!(paramsNow.nodeMemoryRestartAdmission && paramsNow.nodeMemoryRestartAdmission.explicitSoft),
            explicitHard: !!(paramsNow.nodeMemoryRestartAdmission && paramsNow.nodeMemoryRestartAdmission.explicitHard),
            totalMemMB: PHYSICAL_MEMORY_TOTAL_MB,
            startupRssMB: PROCESS_STARTUP_RSS_MB,
          });
          if (!adm.admitted) {
            nodeGuard.restartMode = "warn-only";
            nodeGuard.restartRequestedMode = "restart";
            nodeGuard.restartAdmission = adm;
            ngAudit("node.restart.degraded", "degraded", ngAdmissionDetail(adm, cfgActor, "runtime-config"));
          } else {
            nodeGuard.restartAdmission = adm;
          }
        }
      }
      reply(res, 200, { ok: true, ...savedCfg, nodeGuard: nodeGuardView() }, origin);
      return true;
    }
  }
  if (p === "/api/doctor") {
    const cacheFile = join(resolveDataDir(dataDir), "logs", "doctor-last.json");
    if (method === "GET" && url.searchParams.get("cached") === "1") {
      const cached = readJsonFile(cacheFile);
      reply(res, 200, { ok: true, cached: true, ts: cached ? cached.ts : null, ...((cached && cached.result) || { problems: [], notes: [], empty: true }) }, origin);
      return true;
    }
    const result = await doctor(mem, mem.store, { dataDir: resolveDataDir(dataDir) });
    const ts = new Date().toISOString();
    writeJsonFile(cacheFile, { ts, result });
    reply(res, 200, { ok: true, cached: false, ts, ...result }, origin);
    return true;
  }
  // 1.6.0-fixed-r2 T203：冷读观测改为 worker 执行 + 60s 缓存 + 5–8s 超时（不阻塞主线程；超时返回明确 timeout/stale 状态）。
  if (p === "/api/coldread" && method === "GET") {
    if (!isLocalPatrolHost(req)) {
      reply(res, 403, { ok: false, code: "PATROL_HOST_DENIED", error: "Host 不允许" }, origin);
      return true;
    }
    const days = Number(url.searchParams.get("days")) || 1;
    const key = String(days);
    const cachedEntry = coldreadCache.get(key);
    const now = Date.now();
    const cacheAgeMs = cachedEntry ? Math.max(0, now - cachedEntry.receivedAt) : null;
    if (cachedEntry && cacheAgeMs <= COLDCACHE_TTL_MS) {
      reply(res, 200, coldreadPayload(cachedEntry.result, days, { cached: true, stale: false, timeout: false, cacheAgeMs, computedAt: cachedEntry.computedAt }), origin);
      return true;
    }
    const r = await requestColdreadWorker(days, COLDREAD_TIMEOUT_MS);
    if (r.timeout) {
      try {
        auditLog(resolveDataDir(dataDir), { type: "coldread.timeout", action: "timeout", agent: "gui", ok: true, detail: "days=" + days + " timeoutMs=" + COLDREAD_TIMEOUT_MS + " cached=" + (cachedEntry ? "true" : "false") });
      } catch {}
      const old = cachedEntry ? cachedEntry.result : emptyColdreadResult(days);
      reply(
        res,
        200,
        coldreadPayload(old, days, {
          cached: !!cachedEntry,
          stale: true,
          timeout: true,
          cacheAgeMs: cachedEntry ? Math.max(0, Date.now() - cachedEntry.receivedAt) : null,
          computedAt: cachedEntry ? cachedEntry.computedAt : null,
          error: "冷读超时（" + Math.round(COLDREAD_TIMEOUT_MS / 100) / 10 + "s）" + (cachedEntry ? "，展示旧缓存" : "，暂不可用"),
        }),
        origin,
      );
      return true;
    }
    if (!r.ok) {
      reply(res, 500, { ok: false, error: r.error || "冷读失败", days, timeout: false, cached: !!cachedEntry }, origin);
      return true;
    }
    const computedAt = Date.now();
    coldreadCache.set(key, { result: r.result, computedAt, receivedAt: computedAt });
    reply(res, 200, coldreadPayload(r.result, days, { cached: false, stale: false, timeout: false, cacheAgeMs: 0, computedAt }), origin);
    return true;
  }
  // 1.5.0：巡检配置（默认关闭、无默认模型；只保存配置，不在 GET 时调用模型）
  // 1.5.5：GET 附带最近任务；所有巡检端点只允许本机 Host。
  if (p === "/api/patrol" || p === "/api/patrol/task" || p === "/api/patrol/report" || p === "/api/patrol/stop" || p === "/api/patrol/delete") {
    if (!isLocalPatrolHost(req)) {
      reply(res, 403, { ok: false, code: "PATROL_HOST_DENIED", error: "Host 不允许" }, origin);
      return true;
    }
  }
  if (p === "/api/patrol") {
    const dir = resolveDataDir(dataDir);
    if (method === "GET") {
      const tasks = listTasks(dir).tasks.slice(0, 10);
      reply(res, 200, { ok: true, config: readPatrolConfig(dir), path: patrolConfigPath(dir), tasks, hosts: detectHosts(homedir(), projectDir) }, origin);
      return true;
    }
    if (method === "POST") {
      if (!isSamePatrolOrigin(req)) {
        reply(res, 403, { ok: false, code: "PATROL_ORIGIN_DENIED", error: "Origin 不允许" }, origin);
        return true;
      }
      if (!isJsonPatrolRequest(req)) {
        reply(res, 415, { ok: false, code: "PATROL_CONTENT_TYPE_INVALID", error: "需要 application/json" }, origin);
        return true;
      }
      try {
        const b = JSON.parse((await readBody(req)) || "{}");
        const saved = savePatrolConfig(dir, b);
        reply(res, saved.ok ? 200 : 400, { ok: saved.ok, code: saved.code, config: saved.config, path: patrolConfigPath(dir) }, origin);
      } catch (err) {
        reply(res, 400, { ok: false, error: String((err && err.message) || err) }, origin);
      }
      return true;
    }
  }
  // 1.5.5：生成 agent 巡检任务（不调用模型；提交只走 CLI）
  if (p === "/api/patrol/task" && method === "POST") {
    if (!isSamePatrolOrigin(req)) {
      reply(res, 403, { ok: false, code: "PATROL_ORIGIN_DENIED", error: "Origin 不允许" }, origin);
      return true;
    }
    if (!isJsonPatrolRequest(req)) {
      reply(res, 415, { ok: false, code: "PATROL_CONTENT_TYPE_INVALID", error: "需要 application/json" }, origin);
      return true;
    }
    let body;
    try {
      const raw = await readRawBody(req, 16 * 1024);
      body = JSON.parse(Buffer.from(raw).toString() || "{}");
    } catch (err) {
      if (err && err.code === "BODY_TOO_LARGE") {
        reply(res, 413, { ok: false, code: "PATROL_BODY_TOO_LARGE", error: "请求体超过 16KB" }, origin);
        return true;
      }
      reply(res, 400, { ok: false, code: "PATROL_BODY_INVALID", error: "JSON 解析失败" }, origin);
      return true;
    }
    const r = await prepareTask(guiMem, {
      limit: body && body.limit,
      since: body && body.since,
      kinds: body && body.kinds,
      noP0: body && body.noP0 === true,
      redact: body && body.redact === true,
      host: body && body.host,
      model: body && body.model,
      reviewerProvider: body && body.reviewerProvider,
      projectDir,
    });
    const status = r.ok ? 200 : r.code === "PATROL_TASK_QUEUE_FULL" ? 429 : r.code === "PATROL_ARG_INVALID" ? 400 : 500;
    reply(res, status, r, origin);
    return true;
  }
  // 1.5.5：停止/删除巡检任务（写端点，复用 Host/Origin/CT/body 防护）
  if ((p === "/api/patrol/stop" || p === "/api/patrol/delete") && method === "POST") {
    if (!isSamePatrolOrigin(req)) {
      reply(res, 403, { ok: false, code: "PATROL_ORIGIN_DENIED", error: "Origin 不允许" }, origin);
      return true;
    }
    if (!isJsonPatrolRequest(req)) {
      reply(res, 415, { ok: false, code: "PATROL_CONTENT_TYPE_INVALID", error: "需要 application/json" }, origin);
      return true;
    }
    let body;
    try {
      const raw = await readRawBody(req, 16 * 1024);
      body = JSON.parse(Buffer.from(raw).toString() || "{}");
    } catch (err) {
      if (err && err.code === "BODY_TOO_LARGE") {
        reply(res, 413, { ok: false, code: "PATROL_BODY_TOO_LARGE", error: "请求体超过 16KB" }, origin);
        return true;
      }
      reply(res, 400, { ok: false, code: "PATROL_BODY_INVALID", error: "JSON 解析失败" }, origin);
      return true;
    }
    const dir = resolveDataDir(dataDir);
    const id = String((body && body.id) || "");
    const r = p === "/api/patrol/stop" ? stopTask(dir, id) : deleteTask(dir, id, { yes: body && body.yes === true });
    const status = r.ok
      ? 200
      : r.code === "PATROL_TASK_ID_INVALID"
        ? 400
        : r.code === "PATROL_TASK_DONE" || r.code === "PATROL_TASK_CANCELLED" || r.code === "PATROL_DELETE_CONFIRM_REQUIRED"
          ? 409
          : 404;
    reply(res, status, r, origin);
    return true;
  }
  if (p === "/api/patrol/task" && method === "GET") {
    const dir = resolveDataDir(dataDir);
    const r = readTask(dir, url.searchParams.get("id") || "");
    if (!r.ok) {
      reply(res, r.code === "PATROL_TASK_ID_INVALID" ? 400 : 404, r, origin);
      return true;
    }
    const listed = listTasks(dir).tasks.find((x) => x.id === r.task.id);
    reply(res, 200, { ok: true, status: listed ? listed.status : "pending", task: r.task, warnings: r.task.warnings || [] }, origin);
    return true;
  }
  if (p === "/api/patrol/report" && method === "GET") {
    const dir = resolveDataDir(dataDir);
    const id = url.searchParams.get("id") || "";
    const t = readTask(dir, id);
    if (!t.ok) {
      reply(res, t.code === "PATROL_TASK_ID_INVALID" ? 400 : 404, t, origin);
      return true;
    }
    const rr = readResult(dir, id);
    if (!rr.ok) {
      reply(res, 404, { ok: false, code: "PATROL_RESULT_NOT_FOUND", error: "该任务尚未提交结果" }, origin);
      return true;
    }
    reply(res, 200, { ok: true, markdown: renderReport(t.task, rr.result) }, origin);
    return true;
  }
  // 1.4.8 整改（D1）：代理补丁已彻底移除，不再提供 /api/opencode-patch* 端点。
  if (p === "/api/selfcheck/fix" && method === "POST") {
    // 1.4.7：一键修复——doctor 修复、P0 冲突蒸馏合并、孤儿向量清理与计数重算，然后复查。
    const before = await doctor(mem, mem.store, { dataDir: resolveDataDir(dataDir) });
    let fixed = null;
    let gcInfo = null;
    let fixError = "";
    try {
      fixed = await mem.repairRules();
      gcInfo = await mem.gc();
    } catch (err) {
      fixError = String((err && err.message) || err);
    }
    const after = await doctor(mem, mem.store, { dataDir: resolveDataDir(dataDir) });
    const checks = await selfCheckExtra(mem);
    const ts = new Date().toISOString();
    auditLog(dataDir, {
      type: "gui.selfcheck",
      action: "fix",
      agent: "gui",
      count: (fixed ? fixed.reconciled?.demoted || 0 : 0) + (gcInfo ? gcInfo.removedVectors || 0 : 0),
      detail: "before=" + before.problems.length + " after=" + after.problems.length + " p0=" + (fixed ? fixed.count : "-") + " demoted=" + (fixed ? fixed.reconciled?.demoted || 0 : "-") + " vecRemoved=" + (gcInfo ? gcInfo.removedVectors || 0 : "-") + (fixError ? " error=" + fixError : ""),
      ok: !fixError,
    });
    if (!fixError) writeJsonFile(selfcheckFile(), { ts, doctor: after, cache: null, checks });
    reply(res, 200, { ok: !fixError, error: fixError, ts, before: { problems: before.problems.length }, fixed, gc: gcInfo, doctor: after, checks, cache: null }, origin);
    return true;
  }
  if (p === "/api/selfcheck") {
    const file = selfcheckFile();
    if (method === "GET") {
      const cached = readJsonFile(file);
      if (!cached) {
        reply(res, 200, { ok: true, cached: false, ts: null, doctor: null, cache: null, checks: null }, origin);
        return true;
      }
      reply(res, 200, { ok: true, cached: true, ts: cached.ts, doctor: cached.doctor, cache: cached.cache, checks: cached.checks || null }, origin);
      return true;
    }
    if (method === "POST") {
      const result = await doctor(mem, mem.store, { dataDir: resolveDataDir(dataDir) });
      let cache = null;
      try {
        const { auditCache } = await import("./cache-audit.mjs");
        cache = await auditCache({ agent: "all", limit: 300 });
      } catch (err) {
        cache = { ok: false, error: String(err && err.message ? err.message : err) };
      }
      const checks = await selfCheckExtra(mem);
      const ts = new Date().toISOString();
      writeJsonFile(file, { ts, doctor: result, cache, checks });
      reply(res, 200, { ok: true, cached: false, ts, doctor: result, cache, checks }, origin);
      return true;
    }
  }
  if (p === "/api/backup" && method === "POST") {
    reply(res, 200, { ok: true, ...(await createBackup(mem, { dataDir: resolveDataDir(dataDir) })) }, origin);
    return true;
  }
  // 1.5.6 D3：旧宿主 skill API 停用（410）；新接口 /api/skill-registry。
  if (p === "/api/skills" || p.startsWith("/api/skills/")) {
    reply(res, 410, { ok: false, error: "旧 /api/skills 已停用；请迁移到 /api/skill-registry（1.5.6）" }, origin);
    return true;
  }
  // 1.5.6 D1：存储与清理
  if (p === "/api/sweep/status" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    // 1.6.0 F7：默认快速状态（立即返回缓存/近似 + refreshing，后台 worker 精确统计）；?full=1 保留同步全量兼容；?refresh=1 强制重新统计。
    const full = url.searchParams.get("full") === "1";
    const st = full ? sweepStatus(dd) : sweepStatusFast(dd, { refresh: url.searchParams.get("refresh") === "1" });
    const cfg = readSweepConfig(dd);
    reply(res, 200, { ok: true, ...st, config: cfg.config || cfg }, origin);
    return true;
  }
  if (p === "/api/sweep/config" && method === "GET") {
    const cfg = readSweepConfig(resolveDataDir(dataDir));
    reply(res, 200, { ok: true, config: cfg.config || cfg, errors: cfg.errors || [] }, origin);
    return true;
  }
  if (p === "/api/sweep/config" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const r = setSweepConfig(dd, b.set || {});
    auditLog(dd, { type: "sweep.config", action: "gui", agent: "gui", ok: r.ok });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/sweep/run" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "需要 confirm:true" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    const mode = b.mode === "deep" ? "deep" : "fast";
    const dryRun = b.dryRun !== false;
    const requestedProjects = Array.isArray(b.projects) && b.projects.length ? b.projects : null;
    let projects = [];
    if (requestedProjects) {
      const allowed = (await skillProjectList(await getProjectMeta())).map((x) => resolve(x.path));
      projects = requestedProjects.filter((x) => typeof x === "string" && allowed.includes(resolve(x)));
      if (!projects.length) {
        reply(res, 400, { ok: false, error: "projects 全部无效或未登记；拒绝回退为全量清理" }, origin);
        return true;
      }
    }
    let r;
    if (mode === "deep" && !dryRun) {
      // 深度清理改为后台任务，避免阻塞 GUI 事件循环；状态由 /api/sweep/status 查询。
      spawnSweep(dd, { mode: "deep", projects });
      r = { ok: true, queued: true, mode: "deep", projects: projects.length };
    } else {
      try {
        r = runSweep({ dataDir: dd, mode, dryRun, projects });
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
    }
    auditLog(dd, {
      type: "sweep.run",
      action: "gui",
      agent: "gui",
      dryRun,
      queued: r.queued === true,
      deleted: r.deleted,
      bytes: r.bytes,
      ok: r.ok,
    });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  // 1.6.0 F5：Skill 市场 + MCP 插件市场 + 可配置市场源（URL 源默认关；仅显式测试/刷新才联网；仅 https/本地目录，解析后 IP 复检在 resolver）。
  if (p === "/api/market/sources" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    const cfg = readMarketSources(dd);
    reply(res, 200, {
      ok: true,
      sources: cfg.sources,
      pluginRepos: cfg.pluginRepos,
      defaults: { pluginRepos: DEFAULT_PLUGIN_REPOS, sources: [{ id: "builtin", type: "builtin", url: "", enabled: true, trust: "official" }] },
      limits: { timeoutMs: MARKET_TIMEOUT_MS, maxBytes: MAX_URL_BYTES, zipMaxBytes: MAX_ZIP_BYTES, maxFiles: MAX_MARKET_FILES, cacheTtlMs: MARKET_CACHE_TTL_MS },
    }, origin);
    return true;
  }
  if (p === "/api/market/sources/save" && method === "POST") {
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "保存市场源需要 confirm:true" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const repos = Array.isArray(b.pluginRepos) ? normalizeRepoList(b.pluginRepos) : readMarketSources(dd).pluginRepos;
      const saved = writeMarketSources(dd, { sources: Array.isArray(b.sources) ? b.sources : [], pluginRepos: repos });
      auditLog(dd, { type: "market.sources.save", action: "save", agent: "gui", ok: true, detail: "sources=" + saved.sources.length + " repos=" + saved.pluginRepos.length });
      reply(res, 200, { ok: true, ...saved }, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/market/sources/test" && method === "POST") {
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    const urlRaw = String(b.url || "").trim();
    if (!urlRaw) {
      reply(res, 400, { ok: false, error: "缺少 url" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = await resolveMarketSource(urlRaw, { refresh: true });
      const entries = (r.entries || []).map((e) => marketEntryOut(e, "url", r.sourceType));
      auditLog(dd, { type: "market.sources.test", action: "test", agent: "gui", ok: true, detail: r.detectedBy + ":" + entries.length });
      reply(res, 200, { ok: true, detectedBy: r.detectedBy, sourceType: r.sourceType, sourceUrl: r.sourceUrl || urlRaw, entries, warnings: r.warnings || [] }, origin);
    } catch (e) {
      reply(res, marketErrorStatus(e), { ok: false, code: String((e && e.code) || "market-error"), error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/market/skills" && method === "GET") {
    try {
      const dd = resolveDataDir(dataDir);
      const r = await listMarketCatalog(dd, { builtinRoot: join(ROOT, "skills"), refresh: url.searchParams.get("refresh") === "1" });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, marketErrorStatus(e), { ok: false, code: String((e && e.code) || "market-error"), error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/market/skills/preview" && method === "POST") {
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = await previewMarketSkill(dd, { sourceId: b.sourceId, url: b.url, entryId: b.entryId || b.name, category: b.category, builtinRoot: join(ROOT, "skills") });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, marketErrorStatus(e), { ok: false, code: String((e && e.code) || "market-error"), error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/market/skills/install" && method === "POST") {
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm-required", error: "安装需要 confirm:true" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = await skillMarketInstall(dd, { confirm: true, sourceId: b.sourceId, url: b.url, entryId: b.entryId || b.name, category: b.category, builtinRoot: join(ROOT, "skills") });
      auditLog(dd, { type: "market.skill.install", action: String(r.action || (r.ok ? "installed" : "blocked")), agent: "gui", ok: r.ok === true, detail: String(b.sourceId || b.url || "") + ":" + String(b.entryId || b.name || "") });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, marketErrorStatus(e), { ok: false, code: String((e && e.code) || "market-error"), error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/market/skills/uninstall" && method === "POST") {
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, code: "confirm-required", error: "卸载需要 confirm:true" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = skillMarketUninstall(dd, { confirm: true, id: b.id, name: b.name, category: b.category });
      auditLog(dd, { type: "market.skill.uninstall", action: "uninstall", agent: "gui", ok: r.ok === true, detail: String(b.name || b.id || "") });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, marketErrorStatus(e), { ok: false, code: String((e && e.code) || "market-error"), error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  if (p === "/api/market/plugins" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    reply(res, 200, listMarketPlugins(dd), origin);
    return true;
  }
  if (p === "/api/market/plugins/repos" && method === "POST") {
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "保存插件仓库需要 confirm:true" }, origin);
      return true;
    }
    if (!Array.isArray(b.pluginRepos)) {
      reply(res, 400, { ok: false, error: "pluginRepos 必须是数组" }, origin);
      return true;
    }
    try {
      const dd = resolveDataDir(dataDir);
      const r = setPluginRepos(dd, b.pluginRepos);
      auditLog(dd, { type: "market.plugins.repos", action: "save", agent: "gui", ok: true, detail: (r.pluginRepos || []).join(",") });
      reply(res, 200, r, origin);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
    }
    return true;
  }
  // 1.6.0 F6：宿主 Skill 管理（6 宿主只读扫描/缓存 + 动作：archive/delete=archive/restore/install/import/exclude/unexclude）。
  if (p === "/api/host-skills" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    const data = scanHostSkills({ home: skillsHome || undefined, dataDir: dd });
    reply(res, 200, data, origin);
    return true;
  }
  if (p === "/api/host-skills/action" && method === "POST") {
    const dd = resolveDataDir(dataDir);
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "需要 confirm:true" }, origin);
      return true;
    }
    let r;
    try {
      r = runHostAction(dd, b.action, b, { home: skillsHome || undefined, builtinRoot: join(ROOT, "skills") });
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    auditLog(dd, {
      type: "host-skill.action",
      action: String(b.action || ""),
      agent: "gui",
      detail: String(b.host || "") + ":" + String(b.name || (Array.isArray(b.names) ? b.names.join(",") : "")),
      ok: r.ok === true,
      count: r.total || 0,
    });
    reply(res, 200, r, origin);
    return true;
  }
  // 1.5.6 D2：Skill 库
  if (p === "/api/skill-registry" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    let projectPathArg = "";
    let projectId = "";
    try {
      projectPathArg = await trustedProjectPath(url.searchParams.get("projectPath"));
      projectId = resolveSkillProjectId(url.searchParams.get("projectId"), projectPathArg);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    const scope = String(url.searchParams.get("scope") || "");
    if (scope && scope !== "global" && scope !== "project") {
      reply(res, 400, { ok: false, error: "scope 只能是 global|project" }, origin);
      return true;
    }
    const lv = { p0: 0, p1: 1, p2: 2 }[String(url.searchParams.get("level") || "")];
    const candidates = url.searchParams.get("candidates") === "1";
    const retired = url.searchParams.get("retired") === "1";
    const cacheKey = [scope || "", projectId || "", lv === undefined ? "" : String(lv), candidates ? "1" : "0", retired ? "1" : "0"].join("|");
    const view = await getSkillView(cacheKey, {
      scope,
      projectId: projectId || "",
      level: lv === undefined ? null : lv,
      candidates,
      retired,
    });
    reply(res, 200, {
      ok: true,
      projectId,
      items: view.items,
      stats: view.stats,
      cached: view.cached === true,
      stale: view.stale === true,
      cacheAgeMs: view.cacheAgeMs === undefined ? null : view.cacheAgeMs,
      computedAt: view.computedAt === undefined ? null : view.computedAt,
      ...(view.timeout === true ? { timeout: true, error: view.error } : {}),
      ...(view.error && view.timeout !== true ? { error: view.error } : {}),
    }, origin);
    return true;
  }
  if (p === "/api/skill-recall" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    if (!q) {
      reply(res, 400, { ok: false, error: "q 不能为空" }, origin);
      return true;
    }
    if (q.length > 2000) {
      reply(res, 400, { ok: false, error: "q 超长（≤2000）" }, origin);
      return true;
    }
    const dd = resolveDataDir(dataDir);
    let projectPathArg = "";
    let projectId = "";
    try {
      projectPathArg = await trustedProjectPath(url.searchParams.get("projectPath"));
      projectId = resolveSkillProjectId(url.searchParams.get("projectId"), projectPathArg);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    const hits = recallSkills(dd, q, { projectId, limit: Math.max(1, Math.min(20, Number(url.searchParams.get("limit")) || 2)) });
    reply(res, 200, {
      ok: true,
      projectId,
      items: hits.map((h) => ({
        name: h.skill.name,
        level: h.skill.level,
        score: h.score,
        signals: h.signals,
        callMode: skillCallMode(h.skill),
        summary: skillCardSummary(h.skill),
        skillDir: h.skillDir || "",
        scripts: h.scripts || [],
        callHint: h.callHint || "",
        localCallable: skillLocalCallable(dd, h.skill, { projectId }),
        card: renderSkillCard(h),
      })),
    }, origin);
    return true;
  }
  // 1.6.0 F3：Skill 批量操作（只接受 registry 名称/id；confirm:true；沿用单条语义并逐条审计）。
  if (p === "/api/skill-registry/batch" && method === "POST") {
    const dd = resolveDataDir(dataDir);
    let b = {};
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
      return true;
    }
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "需要 confirm:true" }, origin);
      return true;
    }
    const actionIn = String(b.action || "").trim().toLowerCase();
    // 1.6.0-fixed-r4：disable/enable=ALM 库内开关；delete=从 ALM 库删除；archive/unarchive=压缩归档/唤出（保留原语义）。
    const action = actionIn;
    const allowed = ["approve", "reject", "archive", "unarchive", "sync", "unsync", "disable", "enable", "delete"];
    if (!allowed.includes(action)) {
      reply(res, 400, { ok: false, error: "不支持的批量操作: " + actionIn }, origin);
      return true;
    }
    const ids = Array.isArray(b.ids)
      ? [...new Set(b.ids.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()))]
      : [];
    if (!ids.length || ids.length > 100) {
      reply(res, 400, { ok: false, error: "ids 需要 1–100 个 registry 名称" }, origin);
      return true;
    }
    let projectPathArg = "";
    let projectId = "";
    try {
      projectPathArg = await trustedProjectPath(b.projectPath);
      projectId = resolveSkillProjectId(b.projectId, projectPathArg);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    const scopeFilter = b.scope === "global" || b.scope === "project" ? b.scope : "";
    const all = libListSkills(dd, { includeCandidates: true, includeRejected: true, includeRetired: true });
    const findItem = (key) => {
      if (/[\\/]/.test(key) || key.includes("..")) return { error: "非法名称（仅接受 registry 名称，不接受路径）" };
      let hits = all.filter((s) => s.id === key || s.name === key);
      if (scopeFilter === "global") hits = hits.filter((s) => s.scope === "global");
      if (scopeFilter === "project") {
        hits = hits.filter((s) => s.scope === "project" && (b.projectId === undefined || String(s.projectId || "") === String(projectId)));
      }
      if (!hits.length) return { error: "registry 中不存在" };
      if (hits.length > 1) {
        const g = hits.filter((s) => s.scope === "global");
        if (g.length === 1) return { item: g[0] };
        return { error: "同名歧义（请提供 scope/projectId 或用 id）" };
      }
      return { item: hits[0] };
    };
    const results = [];
    for (const key of ids) {
      const found = findItem(key);
      if (!found.item) {
        results.push({ id: key, name: key, ok: false, error: found.error });
        auditLog(dd, { type: "skill.batch", action: actionIn, agent: "gui", detail: key, ok: false });
        continue;
      }
      const item = found.item;
      const pidOf = item.scope === "project" ? item.projectId : undefined;
      let out = { id: item.id, name: item.name, ok: true };
      try {
        if (action === "disable" || action === "enable") {
          const r = libSetSkillEnabled(dd, item.id, action === "enable", { projectId: pidOf });
          out = { ...out, ok: true, enabled: r.enabled !== false, status: r.status };
        } else if (action === "delete") {
          const r = libDeleteSkill(dd, item.id, { projectId: pidOf });
          out = { ...out, ok: true, deleted: true, removed: r.removed || [], hostCopiesKept: true };
        } else if (action === "approve") {
          const r = libApproveSkill(dd, item.id, {
            level: b.level === "p0" ? "p0" : "p1",
            projectId: pidOf,
            evidence: Array.isArray(b.evidence) ? b.evidence : undefined,
            by: "user",
          });
          out = { ...out, ok: r.ok !== false, status: r.status, level: r.level };
        } else if (action === "reject") {
          const r = libRejectSkill(dd, item.id, { projectId: pidOf });
          out = { ...out, ok: r.ok !== false, status: r.status };
        } else if (action === "archive") {
          if (Object.keys(item.sync || {}).length) {
            let un = null;
            try {
              un = unsyncSkill(dd, item.id, { hosts: Object.keys(item.sync || {}), projectId: pidOf });
            } catch (e) {
              throw new Error("归档前取消同步失败：" + String((e && e.message) || e));
            }
            const skipped = un && Array.isArray(un.skipped) ? un.skipped : [];
            if (skipped.length) {
              throw new Error("宿主同步副本未能移除（" + skipped.length + " 处，保留原状）：" + skipped.slice(0, 3).join("，"));
            }
          }
          const r = libArchiveSkill(dd, item.id, { projectId: pidOf, category: b.category });
          out = { ...out, ok: true, status: r.item.status, archive: r.archive, sha256: r.sha256, category: r.category, bytes: r.bytes };
        } else if (action === "unarchive") {
          const r = libUnarchiveSkill(dd, item.id, { projectId: pidOf });
          out = { ...out, ok: true, status: r.item.status, level: r.item.level, restoredFrom: r.restoredFrom };
        } else if (action === "sync") {
          const sc = item.scope === "project" ? "project" : "global";
          const targets = syncTargets({ projectPath: sc === "project" ? projectPathArg || guiMem.projectDir : undefined, scope: sc, home: skillsHome || undefined });
          const r = syncSkill(dd, item.id, {
            targets,
            builtinRoot: join(ROOT, "skills"),
            projectId: pidOf,
            force: b.force === true,
          });
          out = { ...out, ok: r.ok !== false, ...r };
        } else if (action === "unsync") {
          const sc = item.scope === "project" ? "project" : "global";
          const targets = syncTargets({ projectPath: sc === "project" ? projectPathArg || guiMem.projectDir : undefined, scope: sc, home: skillsHome || undefined });
          const r = unsyncSkill(dd, item.id, { targets, hosts: Object.keys(item.sync || {}), projectId: pidOf });
          out = { ...out, ok: r.ok !== false, removed: r.removed || [], skipped: r.skipped || [] };
        }
      } catch (e) {
        out = { ...out, ok: false, error: String((e && e.message) || e) };
      }
      results.push(out);
      auditLog(dd, { type: "skill.batch", action: actionIn, agent: "gui", detail: item.name, ok: out.ok !== false });
    }
    const succeeded = results.filter((x) => x.ok).length;
    const failed = results.length - succeeded;
    auditLog(dd, {
      type: "skill.batch.summary",
      action: actionIn,
      agent: "gui",
      count: ids.length,
      ok: failed === 0,
      detail: "succeeded=" + succeeded + " failed=" + failed,
    });
    reply(res, 200, { ok: failed === 0, action: actionIn, normalizedAction: action, total: ids.length, succeeded, failed, results }, origin);
    return true;
  }
  if (p === "/api/skill-registry/get" && method === "GET") {
    const dd = resolveDataDir(dataDir);
    const name = String(url.searchParams.get("name") || "");
    if (!name) {
      reply(res, 400, { ok: false, error: "name 不能为空" }, origin);
      return true;
    }
    let projectPathArg = "";
    let projectId = "";
    try {
      projectPathArg = await trustedProjectPath(url.searchParams.get("projectPath"));
      projectId = resolveSkillProjectId(url.searchParams.get("projectId"), projectPathArg);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    const item = libGetSkill(dd, name, { includeRetired: true, projectId });
    if (!item) {
      reply(res, 404, { ok: false, error: "找不到 skill" }, origin);
      return true;
    }
    const att = skillAttachments(dd, item);
    reply(res, 200, {
      ok: true,
      item: {
        name: item.name,
        level: item.level,
        scope: item.scope,
        status: item.status,
        enabled: item.enabled !== false,
        source: item.source,
        projectId: item.projectId || "",
        description: item.description,
        whenToUse: item.whenToUse,
        triggers: item.triggers,
        text: item.text,
        bodyPath: item.bodyPath,
        sync: item.sync,
        skillDir: att.skillDir,
        files: att.files,
        scripts: att.scripts,
        callHint: att.callHint,
      },
    }, origin);
    return true;
  }
  if (p.startsWith("/api/skill-registry/") && method === "POST") {
    const dd = resolveDataDir(dataDir);
    const b = JSON.parse((await readBody(req)) || "{}");
    if (b.confirm !== true) {
      reply(res, 400, { ok: false, error: "需要 confirm:true" }, origin);
      return true;
    }
    const action = p.slice("/api/skill-registry/".length);
    if (action === "add" && b.level !== undefined && !["p1", "p2"].includes(String(b.level))) {
      reply(res, 400, { ok: false, error: "level 只能是 p1|p2；P0 走 approve" }, origin);
      return true;
    }
    if (action === "approve" && b.level !== undefined && !["p0", "p1"].includes(String(b.level))) {
      reply(res, 400, { ok: false, error: "approve level 只能是 p0|p1" }, origin);
      return true;
    }
    if (b.scope !== undefined && b.scope !== "global" && b.scope !== "project") {
      reply(res, 400, { ok: false, error: "scope 只能是 global|project" }, origin);
      return true;
    }
    let projectPathArg = "";
    let projectId = "";
    try {
      projectPathArg = await trustedProjectPath(b.projectPath);
      projectId = resolveSkillProjectId(b.projectId, projectPathArg);
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    const scope = b.scope === "project" ? "project" : "global";
    const pid = scope === "project" ? projectId : undefined;
    const targets = () =>
      syncTargets({
        projectPath: scope === "project" ? projectPathArg || guiMem.projectDir : undefined,
        scope,
        home: skillsHome || undefined,
      });
    let r;
    try {
    if (action === "add") {
      const triggers = Array.isArray(b.triggers)
        ? b.triggers
        : String(b.triggers || "")
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
      const item = libAddSkill(dd, {
        name: b.name,
        description: b.description,
        whenToUse: b.whenToUse,
        triggers,
        body: b.body,
        scope,
        projectId: pid || "",
        level: b.level === "p2" ? "p2" : "p1",
      });
      r = b.level === "p2" ? item : libApproveSkill(dd, item.id, { level: "p1", projectId: pid, by: "user" });
    } else if (action === "approve") {
      r = libApproveSkill(dd, b.id || b.name, {
        level: b.level === "p0" ? "p0" : "p1",
        projectId: pid,
        evidence: Array.isArray(b.evidence) ? b.evidence : undefined,
        by: "user",
      });
    } else if (action === "reject") {
      r = libRejectSkill(dd, b.id || b.name, { projectId: pid });
    } else if (action === "update") {
      const key = b.id || b.name;
      const fromPid = b.fromScope === "project" && b.fromProjectId ? String(b.fromProjectId) : "";
      const locatePid = b.fromScope === "project" ? fromPid : b.fromScope === "global" ? undefined : pid;
      const wantLevel = b.level === undefined ? "" : String(b.level).toLowerCase();
      if (wantLevel && !["p0", "p1", "p2"].includes(wantLevel)) throw new Error("level 只能是 p0/p1/p2");
      const wantScope = b.scope === undefined ? "" : b.scope === "project" ? "project" : b.scope === "global" ? "global" : "";
      if (b.scope !== undefined && !wantScope) throw new Error("scope 只能是 global|project");
      if (wantLevel === "p0" && wantScope === "project") throw new Error("P0 只能全局级；请先把作用域设为全局");
      if (wantLevel === "p0") {
        const ev = Array.isArray(b.evidence) ? b.evidence.map((x) => String(x).trim()).filter((x) => x.length >= 3) : [];
        if (ev.length < 3) throw new Error("P0 需要至少 3 条有效验证证据（每条 ≥3 字）");
      }
      r = libUpdateSkill(
        dd,
        key,
        { body: b.body, description: b.description, whenToUse: b.whenToUse, triggers: b.triggers },
        { projectId: locatePid },
      );
      if (wantLevel) {
        const wantLv = { p0: 0, p1: 1, p2: 2 }[wantLevel];
        if (r.level !== wantLv) {
          r = libApproveSkill(dd, r.id, {
            level: wantLevel,
            projectId: r.scope === "project" ? r.projectId : undefined,
            evidence: Array.isArray(b.evidence) ? b.evidence : undefined,
            by: "user",
          });
        }
      }
      if (wantScope) {
        const wantPid = wantScope === "project" ? pid : "";
        if (wantScope !== r.scope || (wantScope === "project" && String(r.projectId || "") !== String(wantPid || ""))) {
          // 移动前先清理旧作用域的宿主副本（只删受管且未被用户改动的文件）。
          try {
            const oldTargets =
              r.scope === "project" && projectPathArg
                ? syncTargets({ scope: "project", projectPath: projectPathArg, home: skillsHome || undefined })
                : [];
            unsyncSkill(dd, r.id, {
              targets: oldTargets,
              projectId: r.scope === "project" ? r.projectId : undefined,
            });
          } catch {}
          r = libMoveSkill(dd, r.id, {
            scope: wantScope,
            projectId: wantPid,
            fromProjectId: r.scope === "project" ? r.projectId : undefined,
          });
        }
      }
    } else if (action === "disable" || action === "enable") {
      // 1.6.0-fixed-r4：ALM 库内开关（关闭后 ALM 查询/召回/索引查不到；不删文件、不动宿主副本；可再开启）。
      r = libSetSkillEnabled(dd, b.id || b.name, action === "enable", { projectId: pid });
    } else if (action === "delete") {
      // 1.6.0-fixed-r4：删除 = 从 ALM 库目录与 registry 移除，ALM 内查不到（不动宿主副本）。
      r = libDeleteSkill(dd, b.id || b.name, { projectId: pid });
    } else if (action === "retire") {
      r = libRetireSkill(dd, b.id || b.name, { projectId: pid });
      if (r && r.ok !== false) {
        try {
          unsyncSkill(dd, b.id || b.name, { targets: targets(), projectId: pid });
        } catch {}
      }
    } else if (action === "sync") {
      const names = Array.isArray(b.names) && b.names.length ? b.names : [b.id || b.name].filter(Boolean);
      const list = names.length ? names : libListSkills(dd, { scope, projectId: pid });
      const results = [];
      for (const n of list) {
        const s = typeof n === "string" ? libGetSkill(dd, n, { projectId: pid }) : n;
        if (!s) {
          results.push({ name: typeof n === "string" ? n : n.name, ok: false, error: "不存在" });
          continue;
        }
        results.push({
          name: s.name,
          ...syncSkill(dd, s.id, {
            targets: targets(),
            builtinRoot: join(ROOT, "skills"),
            projectId: s.scope === "project" ? projectId : undefined,
            force: b.force === true,
          }),
        });
      }
      r = { ok: results.some((x) => x.ok), results };
    } else if (action === "unsync") {
      r = unsyncSkill(dd, b.id || b.name, { targets: targets(), projectId: pid });
    } else if (action === "index") {
      r = writeSkillIndexFiles(dd, { projectId });
    } else {
      reply(res, 404, { ok: false, error: "未知操作: " + action }, origin);
      return true;
    }
    } catch (e) {
      reply(res, 400, { ok: false, error: String((e && e.message) || e) }, origin);
      return true;
    }
    auditLog(dd, {
      type: "skill.update",
      action,
      agent: "gui",
      detail: String(b.id || b.name || ""),
      ok: r.ok !== false,
    });
    reply(res, r.ok === false ? 400 : 200, r, origin);
    return true;
  }
  if (p === "/api/logs") {
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 120)));
    const dd = resolveDataDir(dataDir);
    const { logStatus, tailLog } = await import("./log-governance.mjs");
    const status = logStatus(dd);
    let file = "engine/agent-memory.log";
    if (!status.files.some((f) => f.rel === file)) {
      const biggest = [...status.files].sort((a, b) => b.bytes - a.bytes)[0];
      file = biggest ? biggest.rel : "";
    }
    let text = "";
    if (file) {
      const t = tailLog(dd, file, limit);
      text = t.ok ? t.text : "";
    }
    reply(res, 200, { ok: true, file: file ? join(dd, "logs", file) : "", text }, origin);
    return true;
  }
  if (p === "/api/logs/status" && method === "GET") {
    const { logStatus } = await import("./log-governance.mjs");
    reply(res, 200, logStatus(resolveDataDir(dataDir)), origin);
    return true;
  }
  if (p === "/api/logs/config" && method === "GET") {
    const { logGovernanceConfig } = await import("./log-governance.mjs");
    reply(res, 200, logGovernanceConfig(resolveDataDir(dataDir)), origin);
    return true;
  }
  if (p === "/api/logs/tail" && method === "GET") {
    const { tailLog } = await import("./log-governance.mjs");
    const r = tailLog(resolveDataDir(dataDir), url.searchParams.get("file") || "", url.searchParams.get("lines") || 200);
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/logs/rotate" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dd = resolveDataDir(dataDir);
    const { rotateLog } = await import("./log-governance.mjs");
    const r = rotateLog(dd, String(b.file || ""));
    auditLog(dd, { type: "logs.rotate", action: "gui", agent: "gui", ok: !!r.ok, detail: String(b.file || "") });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  if (p === "/api/logs/clean" && method === "POST") {
    const b = JSON.parse((await readBody(req)) || "{}");
    const dd = resolveDataDir(dataDir);
    const { cleanLogs } = await import("./log-governance.mjs");
    const r = cleanLogs(dd, { dryRun: b.dryRun !== false, confirm: b.confirm === true });
    if (r.ok && b.dryRun === false) auditLog(dd, { type: "logs.clean", action: "gui", agent: "gui", ok: true, count: r.deleted, bytes: r.bytes });
    reply(res, r.ok ? 200 : 400, r, origin);
    return true;
  }
  return false;
}

async function handleRequest(req, res) {
  const url = String(req.url || "/");
  const origin = String(req.headers.origin || "");
  try {
    const cfg = await guiMem.config({});
    const guiAllowed = !cfg.params || cfg.params.autoGui !== false;
    if (!guiAllowed && !url.startsWith("/api/config")) {
      sendText(res, 403, "GUI 已被 autoGui=false 禁用；请用 memory config --apply '{\"autoGui\":true}' 后重启插件", "text/plain; charset=utf-8");
      return;
    }
  } catch {}

  if (!hostAllowed(req.headers.host)) {
    reply(res, 403, { error: "host not allowed" }, "");
    return;
  }
  if (!originAllowed(origin)) {
    reply(res, 403, { error: "origin not allowed" }, "");
    return;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }
  // 1.4.4 评审修复（P0-1）：写类 /api 请求必须带 Origin（浏览器自动带）。
  // 本机脚本不带 Origin 的裸 POST 在 token 之外再挡一层；--no-auth 仅调试用。
  const mutating = req.method !== "GET" && req.method !== "HEAD";
  if (mutating) invalidateProjectsAgg();
  const guardRecoveryRequest = req.method === "POST" && url.split("?")[0] === "/api/node-guard/recover";
  if (mutating && (nodeGuard.draining || nodeGuard.memoryState === "restart-blocked") && !guardRecoveryRequest) {
    reply(res, 503, { ok: false, code: "backend-restarting", error: nodeGuard.restartBlocked ? "Node 后端内存重启风暴保护（restart-blocked），当前只读降级；请调高 nodeMemorySoftMB/nodeMemoryHardMB 后通过 GUI“解除只读并重启”或 POST /api/node-guard/recover 恢复" : "Node 后端内存达到硬上限，正在安全重启", retryAfterMs: 1000 }, origin);
    return;
  }
  if (benchSandbox && mutating) {
    const rawPath = url.split("?")[0];
    const benchControl = rawPath === "/api/__bench/block" && argv.includes("--bench-allow-block");
    if (!benchControl) {
      reply(res, 403, { ok: false, code: "bench-sandbox-readonly", error: "--bench-sandbox 只读模式禁止写入" }, origin);
      return;
    }
  }
  if (!noAuth && mutating && url.startsWith("/api/") && !origin) {
    reply(res, 403, { error: "origin required for write requests" }, "");
    return;
  }
  if (req.method === "GET" && url.startsWith("/health")) {
    if (testHealthDelayUntil && Date.now() < testHealthDelayUntil) {
      reply(res, 503, { ok: false, code: "starting", error: "test-health-delay" }, origin);
      return;
    }
    // 启用 token 时不再回显本机项目路径（/health 不需要令牌）。
    const ng = nodeGuardView();
    reply(res, 200, { ok: true, name: "agent-memory", pid: process.pid, backendPid: process.pid, version: VERSION, releaseLabel: RELEASE_LABEL, buildTag: BUILD_TAG, ...(requireToken ? {} : { projectDir }), auth: requireToken, nodeGuard: ng, backend: ng.backend, eventLoopLagMs: ng.eventLoopLagMs }, origin);
    return;
  }
  const parsed = new URL(url, "http://127.0.0.1");
  if (parsed.pathname.startsWith("/api/")) {
    if (parsed.pathname === "/api/session" && req.method === "POST") {
      let b = {};
      try {
        b = JSON.parse((await readBody(req)) || "{}");
      } catch {
        reply(res, 400, { ok: false, error: "请求体不是合法 JSON" }, origin);
        return;
      }
      // 1.4.6（P0-1 / 评审 P3-2）：唯一入口是「能读 browser-auth.dat 的本机账户」。
      // ticket 通道已删除，不再保留第二条不可达的授权路径。
      const payload = b && typeof b === "object" ? b : {};
      const browserProof = typeof payload["browser"] === "string" ? payload["browser"] : "";
      if (!browserProof) {
        auditLog(dataDir, { type: "gui.session", action: "denied", agent: "gui", ok: false, detail: "browser auth missing" });
        reply(res, 401, { ok: false, error: "缺少本机凭据" }, origin);
        return;
      }
      if (!guiAuthOk(browserProof)) {
        auditLog(dataDir, { type: "gui.session", action: "denied", agent: "gui", ok: false, detail: "browser auth invalid" });
        reply(res, 401, { ok: false, error: "凭据无效" }, origin);
        return;
      }
      const session = issueSession();
      auditLog(dataDir, { type: "gui.session", action: "authorized", agent: "gui", ok: true, detail: "via=browser ttl=" + Math.round(SESSION_TTL_MS / 3600000) + "h" });
      reply(res, 200, { ok: true, token: session, expiresAt: Date.now() + SESSION_TTL_MS }, origin);
      return;
    }
    // 评审 P2-15：登出/主动吊销会话令牌。
    if (parsed.pathname === "/api/session" && req.method === "DELETE") {
      const h = String(req.headers.authorization || "");
      const m = h.match(/^Bearer\s+(.+)$/i);
      const got = m ? m[1].trim() : "";
      if (got && sessionTokens.delete(got)) {
        auditLog(dataDir, { type: "gui.session", action: "logout", agent: "gui", ok: true, detail: "" });
        reply(res, 200, { ok: true }, origin);
      } else {
        reply(res, 401, { ok: false, error: "invalid session" }, origin);
      }
      return;
    }
    // R2：测试通道两路径由一次性 HMAC 测试票据鉴权（guiApi 内验签/一次性/作用域），不适用会话令牌；其他 /api/* 仍须 tokenOk。
    const mcpTestPath = parsed.pathname === "/api/mcp-admission/test" || parsed.pathname.startsWith("/api/mcp-admission/test/");
    if (!tokenOk(req) && !mcpTestPath) {
      reply(res, 401, { error: "unauthorized" }, origin);
      return;
    }
    if (parsed.pathname.startsWith("/api/v7/")) {
      try {
        const { handleV7Api } = await import("./v7/gui-v7.mjs");
        const doneV7 = await handleV7Api(req, res, parsed, origin, { dataDir: resolveDataDir(dataDir), reply, readBody });
        if (doneV7) return;
      } catch (err) {
        reply(res, 500, { ok: false, error: String((err && err.message) || err) }, origin);
        return;
      }
    }
    try {
      const handled = await guiApi(req, res, parsed, origin);
      if (!handled) reply(res, 404, { error: "not found" }, origin);
    } catch (err) {
      // 1.4.4 评审修复：坏 JSON 统一 400，不再 500 回显解析器内部错误。
      const isJson = err instanceof SyntaxError || /JSON/i.test(String(err && err.message));
      reply(res, isJson ? 400 : 500, { ok: false, error: isJson ? "请求体不是合法 JSON" : String(err && err.message ? err.message : err) }, origin);
    } finally {
      // T204：Skill/MCP 写操作统一失效视图缓存（MCP 触发 worker 后台重算；Skill 清空缓存下次按需重算）。
      if (req.method && req.method !== "GET" && req.method !== "HEAD") {
        try { invalidateViewCachesForWrite(parsed.pathname); } catch {}
      }
    }
    return;
  }
  if (req.method === "GET" && (parsed.pathname === "/v7" || parsed.pathname === "/v7/")) {
    const { v7GuiHtml } = await import("./v7/gui-v7.mjs");
    sendText(res, 200, v7GuiHtml(), "text/html; charset=utf-8");
    return;
  }
  if (req.method === "GET" && (parsed.pathname === "/v7.js" || parsed.pathname === "/v7.css")) {
    const mod = await import("./v7/gui-v7.mjs");
    if (parsed.pathname === "/v7.js") sendText(res, 200, mod.V7_GUI_JS, "application/javascript; charset=utf-8");
    else sendText(res, 200, mod.V7_GUI_CSS, "text/css; charset=utf-8");
    return;
  }
  // P2-F：headless 加载检查 console 无错误；favicon 不存在时返回 204，避免 404 噪声
  if (req.method === "GET" && parsed.pathname === "/favicon.ico") {
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return;
  }
  const STATIC = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/index.html": ["index.html", "text/html; charset=utf-8"],
    "/style.css": ["style.css", "text/css; charset=utf-8"],
    "/app.js": ["app.js", "application/javascript; charset=utf-8"],
    // 1.6.0-fixed-r2 P1：index.html 引用的双视图/布局脚本必须由 GUI 静态路由提供（此前漏列导致 404）
    "/host-skill-view.js": ["host-skill-view.js", "application/javascript; charset=utf-8"],
    "/skill-layout.js": ["skill-layout.js", "application/javascript; charset=utf-8"],
    "/col-widths.js": ["col-widths.js", "application/javascript; charset=utf-8"],
  };
  if (req.method === "GET" && STATIC[parsed.pathname]) {
    const entry = STATIC[parsed.pathname];
    const file = join(GUI_DIR, entry[0]);
    if (!existsSync(file)) {
      sendText(res, 404, "not found", "text/plain; charset=utf-8");
      return;
    }
    // 1.4.3：界面文件禁止缓存，避免升级后浏览器仍跑旧 index.html/app.js（列错位的历史问题）
    res.setHeader("cache-control", "no-store, max-age=0");
    let body = readFileSync(file, "utf8");
    // 版本唯一来源：project-meta.json（engine/version.mjs）。页面用占位符，服务端注入。
    if (entry[0] === "index.html") {
      body = body.replace(/__ALM_VERSION__/g, VERSION);
      // 1.5.14：GUI 交互页面会话 Cookie（L3 操作者来源；裸 HTTP API 无该 Cookie → actor=api）。
      res.setHeader("set-cookie", "alm_ui_session=" + UI_SESSION_TOKEN + "; Path=/; HttpOnly; SameSite=Strict");
      // 1.4.6（P0-1）：只声明是否需要鉴权，绝不下发凭据。
      body = body.replace(
        "</head>",
        `<meta name="alm-version" content="${VERSION}">\n<meta name="alm-auth" content="${requireToken ? "required" : "off"}">\n</head>`,
      );
    }
    sendText(res, 200, body, entry[1]);
    return;
  }
  if (req.method === "GET" && url.startsWith("/mcp")) {
    reply(res, 405, { error: "use POST /mcp" }, origin);
    return;
  }
  if (req.method !== "POST" || !url.startsWith("/mcp")) {
    reply(res, 404, { error: "not found" }, origin);
    return;
  }
  if (!tokenOk(req)) {
    reply(res, 401, { error: "unauthorized" }, origin);
    return;
  }
  let raw = "";
  try {
    raw = await readBody(req);
  } catch {
    reply(res, 413, { error: "body too large" }, origin);
    return;
  }
  if (!raw.trim()) {
    reply(res, 400, { error: "empty body" }, origin);
    return;
  }
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    reply(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, origin);
    return;
  }
  try {
    const list = Array.isArray(msg) ? msg : [msg];
    if (list.length > 200) {
      reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "batch too large" } }, origin);
      return;
    }
    const responses = [];
    const almPaused = isAlmPaused(resolveDataDir(dataDir));
    for (const m of list) {
      if (almPaused && m && m.method === "tools/call") {
        responses.push({ jsonrpc: "2.0", id: m.id === undefined ? null : m.id, error: { code: -32000, message: "paused-by-user" } });
        continue;
      }
      const r = await handleMessage(m, dispatcher);
      if (r) responses.push(r);
    }
    if (!responses.length) {
      res.writeHead(202, { "content-type": "application/json" });
      res.end();
      return;
    }
    reply(res, 200, responses.length === 1 ? responses[0] : responses, origin);
  } catch (err) {
    reply(
      res,
      200,
      {
        jsonrpc: "2.0",
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32603, message: String(err && err.message ? err.message : err) },
      },
      origin,
    );
  }
}

function onRequest(req, res) {
  const mutating = req.method !== "GET" && req.method !== "HEAD";
  if (mutating) invalidateProjectsAgg();
  if (mutating) {
    nodeGuard.activeWrites += 1;
    nodeGuard.activeWriteRes.add(res);
  }
  Promise.resolve(handleRequest(req, res))
    .catch((err) => {
      try {
        reply(res, 500, { ok: false, error: String(err && err.message ? err.message : err) }, "");
      } catch {}
    })
    .finally(() => {
      if (mutating) {
        nodeGuard.activeWrites = Math.max(0, nodeGuard.activeWrites - 1);
        nodeGuard.activeWriteRes.delete(res);
        refreshSnapshotNow();
      }
    });
}

let server = createServer(onRequest);
let sweepTimer = null;
function startSweepSchedule() {
  try {
    const dd = resolveDataDir(dataDir);
    if (deepSweepDue(dd).due) spawnSweep(dd, { mode: "deep" });
    else maybeSweep(dd, { mode: "fast" });
  } catch {}
  if (!sweepTimer) {
    sweepTimer = setInterval(() => {
      try {
        const dd = resolveDataDir(dataDir);
        if (deepSweepDue(dd).due) spawnSweep(dd, { mode: "deep" });
        else maybeSweep(dd, { mode: "fast" });
      } catch {}
    }, 3600000);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  }
}
server.requestTimeout = 30000;
server.headersTimeout = 15000;

// ── 1.4.3 路由式端口切换 ──
function listenOn(srv, hostName, portNum) {
  return new Promise((resolve, reject) => {
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onListen = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      srv.removeListener("error", onErr);
      srv.removeListener("listening", onListen);
    };
    srv.once("error", onErr);
    srv.once("listening", onListen);
    srv.listen(portNum, hostName);
  });
}

function probePortHealth(target) {
  return new Promise((resolve) => {
    const req = httpGet({ host: "127.0.0.1", port: target, path: "/health", timeout: 1500 }, (res) => {
      let raw = "";
      res.on("data", (c) => {
        if (raw.length < 4096) raw += c;
      });
      res.on("end", () => {
        try {
          const j = JSON.parse(raw);
          resolve(!!(j && j.name === "agent-memory"));
        } catch {
          resolve(false);
        }
      });
      res.on("error", () => resolve(false));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}

async function switchPort(target) {
  if (!Number.isFinite(target) || target < 1024 || target > 65535) {
    return { ok: false, error: "端口范围 1024–65535" };
  }
  if (target === port) return { ok: true, port, switched: false, note: "端口未变化，无需切换" };
  if (switching) return { ok: false, error: "已有一次端口切换正在进行，请稍后再试" };
  switching = true;
  pendingPort = target;
  const next = createServer(onRequest);
  next.requestTimeout = server.requestTimeout;
  next.headersTimeout = server.headersTimeout;
  let ok = false;
  let error = "";
  try {
    await listenOn(next, host, target);
    const healthy = await probePortHealth(target);
    if (!healthy) throw new Error("新端口 /health 未通过，已回滚");
    ok = true;
  } catch (err) {
    error = String(err && err.code === "EADDRINUSE" ? "端口 " + target + " 已被其他程序占用" : err && err.message ? err.message : err);
    try {
      next.close(() => {});
      if (typeof next.closeAllConnections === "function") next.closeAllConnections();
    } catch {}
  }
  pendingPort = 0;
  switching = false;
  if (!ok) return { ok: false, port, error };
  // 切换：port 更新后 hostAllowed/originAllowed 立即只认新端口；旧监听延迟 500ms 关闭（让响应先送达）
  const old = server;
  server = next;
  port = target;
  setTimeout(() => {
    try {
      old.close(() => {});
      if (typeof old.closeAllConnections === "function") old.closeAllConnections();
    } catch {}
  }, 500);
  process.stdout.write("agent-memory MCP (HTTP) port switched to http://" + host + ":" + port + "/mcp\n");
  return { ok: true, port: target, switched: true };
}

// 单例检测（1.4.1）：启动前探测目标端口是否已有健康的 agent-memory GUI。
// autoGui 每次宿主会话都会拉起本进程；无此检测时会按端口递增堆出多个常驻实例。
// 返回 { found, version }：版本不一致时只提示、不拉起第二个，避免旧进程静默压住新版本。
function probeExistingGui() {
  if (!isLoopbackName(host)) return Promise.resolve({ found: false, version: "" });
  return new Promise((resolve) => {
    const req = httpGet({ host: "127.0.0.1", port, path: "/health", timeout: 800 }, (res) => {
      let raw = "";
      res.on("data", (c) => {
        if (raw.length < 4096) raw += c;
      });
      res.on("end", () => {
        try {
          const j = JSON.parse(raw);
          const found = !!(j && j.name === "agent-memory");
          resolve({ found, version: found ? String(j.version || "") : "" });
        } catch {
          resolve({ found: false, version: "" });
        }
      });
      res.on("error", () => resolve({ found: false, version: "" }));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ found: false, version: "" });
    });
    req.on("error", () => resolve({ found: false, version: "" }));
  });
}

// 1.4.3 旧记录自动迁移：对所有项目 store 补 projectName / runtime.version（幂等，只跑一次）。
// 设计要求"自动执行，不需要手动整理"——GUI 启动即迁移，不依赖用户点击。
// 1.5.13 R2 Node 根因治理：自动迁移移出主线程（独立子进程单实例全库迁移），主线程零阻塞、不污染 memCache。
async function migrateAllStores() {
  try {
    if (migrateChild || migrateState.running) return;
    const workerFile = fileURLToPath(new URL("./migrate-worker.mjs", import.meta.url));
    const testFail = argv.includes("--node-test-migrate-fail");
    const testHoldMs = Math.max(0, Number(ngArgvVal("node-test-migrate-hold-ms")) || 0);
    // T309：版本标记最新时零写跳过（不派生 worker、不写 marker/receipt/lock）；测试夹具仍走既有路径。
    if (!testFail && testHoldMs <= 0) {
      const st = readMigrationStatus({ dataDir: resolveDataDir(dataDir) });
      if (st.latest) {
        migrateState = { ...migrateState, pid: 0, running: false, lastExitCode: 0, lastError: "", lastExitAt: Date.now() };
        return;
      }
    }
    let args;
    if (testFail) args = ["-e", "process.stderr.write('test-migrate-fail');process.exit(3)"];
    else if (testHoldMs > 0) args = ["-e", "setTimeout(()=>{process.stdout.write(JSON.stringify({ok:true,skipped:true,testHoldMs:" + testHoldMs + "})+" + JSON.stringify("\n") + ");process.exit(0);}," + testHoldMs + ")"];
    else args = [workerFile, "--data-dir", resolveDataDir(dataDir), "--project", projectDir, "--reason", "gui-background"];
    let child;
    try {
      child = spawn(process.execPath, args, { detached: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch (err) {
      migrateState = { ...migrateState, pid: 0, startedAt: Date.now(), running: false, lastExitCode: -1, lastError: String((err && err.message) || err), lastExitAt: Date.now() };
      ngAudit("node.migrate.worker-failed", "spawn", "error=" + String((err && err.message) || err).slice(0, 200));
      logSingletonNote("自动迁移子进程失败: " + String(err && err.message ? err.message : err));
      return;
    }
    migrateChild = child;
    migrateState = { pid: Number(child.pid) || 0, startedAt: Date.now(), running: true, lastExitCode: null, lastError: "", lastExitAt: migrateState.lastExitAt || 0, lastSummary: migrateState.lastSummary || null, killedByDrain: false };
    ngAudit("node.migrate.worker-start", "start", "pid=" + migrateState.pid + " testFail=" + testFail + " testHoldMs=" + testHoldMs + " windowsHide=true");
    let out = "";
    try { if (child.stdout) child.stdout.on("data", (d) => { if (out.length < 4096) out += String(d); }); } catch {}
    child.on("error", (err) => {
      if (migrateChild === child) migrateChild = null;
      migrateState.running = false;
      migrateState.lastError = String((err && err.message) || err);
      migrateState.lastExitAt = Date.now();
      ngAudit("node.migrate.worker-failed", "error", "pid=" + (child.pid || 0) + " error=" + String((err && err.message) || err).slice(0, 200));
      logSingletonNote("自动迁移子进程失败: " + String(err && err.message ? err.message : err));
    });
    child.on("exit", (code, signal) => {
      if (migrateChild === child) migrateChild = null;
      migrateState.running = false;
      migrateState.lastExitCode = code === null ? -1 : Number(code);
      migrateState.lastExitAt = Date.now();
      let summary = null;
      try { const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || ""; if (line) summary = JSON.parse(line); } catch {}
      migrateState.lastSummary = summary;
      if (code === 0) {
        migrateState.lastError = "";
        ngAudit("node.migrate.worker-done", "done", "pid=" + (child.pid || 0) + " summary=" + JSON.stringify(summary || {}).slice(0, 300));
      } else {
        migrateState.lastError = "exit " + (code === null ? String(signal || "null") : String(code)) + (out.trim() ? " " + out.trim().slice(0, 120) : "");
        ngAudit("node.migrate.worker-failed", "exit", "pid=" + (child.pid || 0) + " code=" + (code === null ? "null" : code) + " signal=" + (signal || "") + " detail=" + out.trim().slice(0, 160));
      }
    });
  } catch (err) {
    migrateState.running = false;
    migrateState.lastError = String((err && err.message) || err);
    migrateState.lastExitAt = Date.now();
    ngAudit("node.migrate.worker-failed", "spawn", "error=" + String((err && err.message) || err).slice(0, 200));
    logSingletonNote("自动迁移失败: " + String(err && err.message ? err.message : err));
  }
}

function existingGuiNote(info) {
  if (!info.found) return "";
  if (info.version && info.version !== VERSION) {
    return (
      "GUI 单例：端口 " + port + " 已有 agent-memory GUI（" + info.version + "，当前 " + VERSION + "，版本不一致），" +
      "本次不重复拉起；请关闭旧 GUI 后重启宿主以加载新版\n"
    );
  }
  return "GUI 单例：http://127.0.0.1:" + port + " 已有健康 agent-memory GUI，本次启动退出（不重复拉起）\n";
}

// autoGui 以 stdio:ignore 拉起本进程，stdout 提示看不到；同步写一份到数据目录日志。
function logSingletonNote(note) {
  try {
    const dir = join(resolveDataDir(dataDir), "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "gui.log");
    try {
      if (statSync(file).size > 1024 * 1024) writeFileSync(file, "", "utf8");
    } catch {
      // 首次写入没有文件
    }
    appendFileSync(file, new Date().toISOString() + " " + String(note).trim() + "\n", "utf8");
  } catch {
    // 日志失败不影响退出
  }
}

function onListening() {
  const addr = server.address();
  if (addr && typeof addr === "object") port = addr.port;
  // P1-4：换代子进程若检测到旧后端仍存活（gui.pid.backendPid 为他人），不单方面写 gui.pid，等旧进程确认就绪后原子更新。
  const takeover = backendOnly && backendTakeoverFromLiveOld();
  if (!backendOnly) writeGuiPid();
  else if (!takeover) updateGuiBackendPid(process.pid);
  if (takeover) {
    const thd = Number(ngArgvVal("node-test-health-delay-ms")) || 0;
    if (thd > 0) testHealthDelayUntil = Date.now() + thd;
  }
  startNodeGovernance();
  // T309：新版本 GUI 启动登记运行时宿主 + heartbeat（治理元数据 dataDir/runtime-hosts.json）。
  try {
    registerRuntimeHost({ dataDir: resolveDataDir(dataDir), host: "gui", pid: process.pid, startedAt: Date.now() - Math.round(process.uptime() * 1000), heartbeatAt: Date.now(), commandLine: process.argv.join(" ").slice(0, 300), pluginPath: fileURLToPath(import.meta.url) });
    const hb = setInterval(() => { try { touchRuntimeHost({ dataDir: resolveDataDir(dataDir), host: "gui", pid: process.pid, heartbeatAt: Date.now() }); } catch {} }, 60000);
    if (hb && typeof hb.unref === "function") hb.unref();
  } catch {}
  process.stdout.write(
    "agent-memory MCP (HTTP) listening on http://" + host + ":" + port + "/mcp\n" +
      "health: http://" + host + ":" + port + "/health\n" +
      "project: " + projectDir + "\n" +
      "auth: " + (requireToken ? "bearer required (" + (tokenFile || "in-memory") + ")" : "off (loopback + origin checks only)") + "\n",
  );
  // R2 启动对账：desired/证据/健康身份/写闸门；每步写 logs/mcp-ops.jsonl（不阻塞监听，空数据目录无副作用）；--bench-sandbox 只读模式跳过。
  if (!benchSandbox) setTimeout(() => {
    reconcilePlugins(resolveDataDir(dataDir), { home: homedir() }).catch(() => {});
  }, 250);
  // 1.4.7：监听成功后再延迟迁移，避免大量旧项目阻塞事件循环导致 /health 超时；--bench-sandbox 只读模式跳过。
  if (!benchSandbox) setTimeout(() => {
    migrateAllStores().catch(() => {});
  }, Math.max(50, Number(ngArgvVal("node-test-migrate-delay-ms")) || 30000));
}

/** 版本不一致且能按 pidfile 确认旧进程：终止旧 GUI，返回 true。 */
async function takeoverOldGui(info) {
  if (!info || !info.found || !info.version || info.version === VERSION) return false;
  const oldPid = readGuiPid();
  if (!oldPid) return false;
  try {
    process.kill(oldPid);
  } catch {
    return false;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const again = await probeExistingGui();
    if (!again.found) {
      logSingletonNote("GUI 单例：已替换旧版 " + info.version + " -> " + VERSION + "（pid " + oldPid + "）");
      return true;
    }
  }
  return false;
}

let backendListenStart = 0;
let backendListenBackoff = 100;
let backendRetryTimer = null;
function retryBackendListen() {
  if (backendRetryTimer) return;
  if (!backendListenStart) backendListenStart = Date.now();
  if (Date.now() - backendListenStart > 15000) {
    process.stderr.write("GUI 后端启动失败：端口 " + port + " 重试 15s 仍被占用\n");
    process.exit(1);
  }
  const wait = backendListenBackoff;
  backendListenBackoff = Math.min(1000, backendListenBackoff * 2);
  backendRetryTimer = setTimeout(() => {
    backendRetryTimer = null;
    try { server.listen(port, host, onListening); } catch { retryBackendListen(); }
  }, wait);
  if (backendRetryTimer.unref) backendRetryTimer.unref();
}

async function startServer() {
  if (backendOnly) {
    backendListenStart = Date.now();
    backendListenBackoff = 100;
    server.listen(port, host, onListening);
    return;
  }
  const info = await probeExistingGui();
  if (info.found && !(await takeoverOldGui(info))) {
    const note = existingGuiNote(info);
    logSingletonNote(note);
    process.stdout.write(note);
    process.exit(0);
  }
  server.listen(port, host, onListening);
}

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    if (backendOnly) { retryBackendListen(); return; }
    probeExistingGui().then(async (info) => {
      if (info.found) {
        if (await takeoverOldGui(info)) {
          server.listen(port, host, onListening);
          return;
        }
        const note = existingGuiNote(info);
        logSingletonNote(note);
        process.stdout.write(note);
        process.exit(0);
      }
      process.stderr.write("GUI 启动失败：端口 " + port + " 已被其他程序占用（非 agent-memory GUI）\n");
      process.exit(1);
    });
    return;
  }
  process.stderr.write("GUI 启动失败: " + (err && err.message ? err.message : String(err)) + "\n");
  process.exit(1);
});

startServer();

process.on("SIGINT", () => {
  stopNodeGovernance();
  if (!benchSandbox) dispatcher.syncAll();
  server.close(() => process.exit(0));
});
process.on("SIGTERM", () => {
  stopNodeGovernance();
  if (!benchSandbox) dispatcher.syncAll();
  server.close(() => process.exit(0));
});