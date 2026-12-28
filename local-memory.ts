/**
 * local-memory —— opencode v2 原生本地记忆插件（单文件 / 零运行时依赖）
 * ============================================================================
 * 宿主：opencode v2（本机 2.0.26）。v2 加载器要求模块 default 导出是对象且含
 *       `id` + `setup`(函数) 或 `id` + `effect`(函数)。见本文件末尾的 default 导出。
 *
 * 依赖策略：不 import 任何 npm 包（含 @opencode/plugin、effect、zod）。
 *          仅使用 Node 内置模块（node:fs / node:os / node:path）写调试日志，
 *          与同机已跑通的 opencode-windows-encoding 插件做法一致。
 *
 * 三个钩子：
 *   session.hook("prompt",  cb) —— 记录用户消息（v1 chat.message 的等价物，非
 *                                  exactly-once，按 messageID 去重）。
 *   tool.hook("execute.after", cb) —— 记录工具调用摘要，跳过噪音工具。
 *   session.hook("context", cb) —— 按关键词相关度把 <memory> 块 push 进
 *                                  event.system。只影响本次模型请求，不写持久历史。
 *                                  **绝不改写 event.messages。**
 *
 * 存储：ctx.storage（插件私有命名空间、durable JSON）。key 前缀见下方常量。
 *       v2 分域：记忆分「项目域」与「全局域」两套独立窗口，隔离不依赖宿主 storage：
 *         条目本体仍是 mem:<16 位补零 ts>-<seq>-<rand>，记录里带 v/scope/projectID；
 *         片段窗口 meta:recent:p:<pid> / meta:recent:g；事实窗口 meta:facts:p:<pid> / meta:facts:g；
 *         分域计数 meta:count:p:<pid> / meta:count:g。
 *       读路径只拼「当前项目域 + 全局域」两套窗口，回读后按 scope/projectID 再硬过滤一次，
 *       别的项目的条目绝不进候选；迁移完成（meta:scope:v2=1）后，请求路径不再有任何全量 scan。
 *       写入路由：自动捕获（用户消息/工具摘要）只进项目域；memory add 默认项目域，
 *       scope=global 才进全局域；isolate=false 时一切进全局域（等价 0.1.0 行为）。
 *       容量：片段窗口 hotWindow（默认 2000，超限 32 条/批删最旧）、事实窗口 factMax（默认 1000）；
 *       kind=fact 的事实层不参与 14 天半衰期，也不被片段淘汰波及。
 *       升级：setup 后异步执行 v1→v2 迁移（幂等，meta:scope:v2 标记），旧数据无损归域；
 *       旧 meta:recent / meta:count 键保留只读，迁移完成前读路径会临时并入旧窗口防丢。
 *
 * 调试：设置 LOCAL_MEMORY_DEBUG=1 后写日志到 %TEMP%\opencode\local-memory.log。
 *       也可以直接建标记文件 %TEMP%\opencode\local-memory.debug（无需重启宿主，
 *       判定延迟上限 5s），删掉即关闭。
 *
 * 一次性导入器（迁移旧库记忆用，见 runImportIfPresent）：
 *   把待导入记录写成 JSONL（每行一个对象：kind/title/text/tags/ts/source/project），
 *   放到 %TEMP%\opencode\local-memory-import.jsonl。插件 setup 完成后会自己异步导入
 *   （不阻塞 setup 返回），完成后把文件重命名为
 *   local-memory-import.jsonl.done-<yyyyMMdd-HHmmss>。
 *   - 幂等：source 经 dedupeKey 生成确定性 key（前缀 mem:import_），重复运行不会重复入库。
 *   - 单次上限 IMPORT_MAX 条（超出只取 ts 最新的那批，更旧的记日志跳过）。
 *   - 导入按 ts 升序写入，使最新的一批留在 meta:recent 窗口内。
 *   - 撤销一次导入：删掉以 mem:import_ 为前缀的 key（或直接 forget 对应 id）。
 *
 * 关闭：删除本文件（见报告里的回滚步骤）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, unlinkSync, openSync, closeSync, writeSync, readSync, utimesSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir, homedir } from "node:os";
import { join, dirname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { JournalStore } from "./engine/shard.mjs";
import { P0_BUDGET_TOKENS, P0_BUDGET_MIN, P0_BUDGET_MAX, estimateTokens } from "./engine/p0-budget.mjs";
import { renderP0Lines } from "./engine/p0-render.mjs";
import { renderRecurrenceBlock, goalBudgetTokens } from "./engine/goal-budget.mjs";
import { renderPendingConflictBlock } from "./engine/goal-conflict.mjs";
import { renderUserAuthTokenBlock } from "./engine/goal-lifecycle.mjs";
import { maybeSweep } from "./engine/sweep-schedule.mjs";
import { skillIndexSnapshot, recallWithGate, renderSkillCard, auditSkillEvent } from "./engine/skill-recall.mjs";
import { priorityAllowed, priorityScoreFactor } from "./engine/priority-policy.mjs";
import { ordinaryRecallEligible } from "./engine/memory-consumption-policy.mjs";

let lastSweepCheck = 0;
import { checkMemoryWrite, checkAutoCapture } from "./engine/memory-gate.mjs";
import { resolveProjectIdentity } from "./engine/project-identity.mjs";
import { autoCaptureDailyLimit, autoCaptureTtlDays, countAutoCaptureToday, isAutoConclusionRecord, isHostInjectedText as isHostInjectedTextShared, hostInjectedReason } from "./engine/auto-capture-policy.mjs";
import { formatToolLogText, isToolLogRecord, normalizeRecordLayer, toolLogEnabled, toolLogTtlDays, toolLogDailyLimit, countToolLogToday, TOOL_LAYER, TOOL_LOG_TAG, applyToolLogDefaults } from "./engine/tool-log-policy.mjs";
import { maybeAutoDistill } from "./engine/autodistill-trigger.mjs";
import {
  pluginLogFile,
  pluginDebugFlag,
  pluginImportPath,
  resolveDataDir,
  guiDisabled,
  inSandbox,
  migrateLegacyPluginFiles,
} from "./engine/paths.mjs";

// ─────────────────────────────── 常量 ───────────────────────────────

/** 插件 id（会出现在 `opencode plugin list` 的 ID 列与日志的 loading plugin 行）。 */
const PLUGIN_ID = "agent-local-memory";
/** 构建标识：用于日志/安装器判断是否加载了旧副本，不要用版本号代替。 */
const PLUGIN_BUILD = "dev";
// 1.5.7：当前实例的数据目录（host/mock 模式为空，禁用真实库 skill 索引与召回，避免测试污染真实库）。
let activeDataDir = "";
let guardianStop = null;

/** storage key 前缀。 */
const ENTRY_PREFIX = "mem:";          // mem:<16 位补零 ts>-<seq>-<rand>
const SEEN_PROMPT_PREFIX = "seen:p:"; // seen:p:<sessionID> -> string[]（messageID）
const SEEN_TOOL_PREFIX = "seen:t:";   // seen:t:<sessionID> -> string[]（tool callID）
const META_COUNT = "meta:count";      // number，v1 总条目计数器（迁移前兼容，迁移后停用）
const META_RECENT = "meta:recent";    // string[]，v1 最近 key 窗口（迁移前只读兼容，迁移后停用）

// ── v2 分域：项目域 / 全局域 ──
const SCOPE_PROJECT = "project";
const SCOPE_GLOBAL = "global";
const SCOPE_SESSION = "session";
const GLOBAL_OWNER = "*";             // 全局条目的 projectID 占位
const FACT_KIND = "fact";             // 事实层：不衰减、不被片段淘汰
const META_SCOPE_V2 = "meta:scope:v2"; // 迁移完成标记（number 1）
const META_FILE_STORE = "meta:file-store:v1"; // 共享文件库迁移完成标记
const JOURNAL_MAX_BYTES = 4 * 1024 * 1024; // 共享库日志压缩阈值（与引擎一致，减少 13MB 快照重写频率）
const LOCK_TIMEOUT_MS = 25000;        // 跨进程锁等待上限（必须大于过期阈值）
const LOCK_STALE_MS = 15000;          // 过期锁抢占阈值（可在 <dataDir>/lock.json 调大）

const MAX_ENTRIES = 2000;   // [v2 已由 memoryOptions().hotWindow 取代，仅保留旧注释兼容]
const TRIM_BATCH = 32;      // 每次触发治理时删多少条最旧
const MAX_TEXT = 4000;      // 单条正文截断上限
const MAX_TOOL_TEXT = 1000; // 单条工具结果截断上限
const MAX_INPUT_HINT = 300; // 工具入参摘要截断上限
const MAX_TITLE = 200;
const SEEN_KEEP = 200;      // 每 session 保留的去重 id 数
const CONTEXT_BUDGET = 1500; // 注入块字符预算（≈0.4k token；只放最相关的 2 条，优先保缓存命中）
const CONTEXT_HEADROOM = 300; // 头部/脚注预留
const CONTEXT_MAX_ITEMS = 5; // 每轮最多注入条数（默认 5；更多条目 + 单条更短，总字符预算不变）
// ── 低频注入门控（1.4.2）：把“每轮注入”降到“每 8–30 轮一次”，减少缓存断裂 ──
const CONTEXT_BUDGET_RATIO = 0.004; // 单次注入 token = P × 0.4%
const CONTEXT_BUDGET_MIN = 256;
const CONTEXT_BUDGET_MAX = 1200;
const CONTEXT_REFRESH_RATIO = 0.15; // 距上次注入新增 P × 15% 才刷新
// 1.4.8 整改（T08）：16000 → 48000。动态召回改为“首轮 + 里程碑追加到消息末尾”后，
// 每次里程碑都会在历史里留下不可回收的 token；48k 把改写频率降到约 1/3。
const CONTEXT_REFRESH_MIN = 48000;
const CONTEXT_REFRESH_MAX = 80000;
const CONTEXT_PROMPT_BASELINE = 30000; // context 钩子拿不到 tools/system，用基线补偿
const MAX_INJECT_ROUNDS = 20; // 1.4.8 整改（2026-12-07）：32→20；连续跳过 20 轮兜底再注入（配合 48k 里程碑）
const MAX_INJECT_GATES = 200;
// 字符/token 不再固定 2.7：实测中文/混合约 2.0，英文技术文本约 4.5，按字符类别加权。
const CHARS_PER_TOKEN_ASCII = 4.5;
const CHARS_PER_TOKEN_CJK = 2.0;
const CHARS_PER_TOKEN_OTHER = 2.0;
const CACHE_TTL_MS = 45000;  // 语料缓存 TTL（30–60s）
// [v2] 旧版 RECENT_MAX / RECENT_TAKE 已由 memoryOptions().hotWindow / factMax 取代
const SCAN_PAGE = 500;       // 迁移/重建窗口时的分页大小
const SCAN_MAX_PAGES = 8;    // 迁移/重建窗口时的分页上限
const MIN_PROMPT_CHARS = 1;  // 去空白后短于此长度的用户消息跳过（中文用户常只回一个字）
const MAX_TOKENS = 48;       // 关键词数量上限
const MAX_CJK_TOKENS = 36;   // 中文二元组上限（长提问按比例取样，不再截断前 13 字）
const MIN_TOKEN_LEN = 2;     // ASCII token 最短长度
const HALF_LIFE_DAYS = 14;   // 时间衰减半衰期（kind=fact 的事实层不参与）

// ── 重复动作提示：同一动作/同一诉求出现 ≥N 次 → 建议固化为 skill ──
const META_SUGGESTED = "meta:suggested"; // { [signature]: ts }，7 天冷却
const META_RULES = "meta:rules";        // string[]：铁律 id 列表（1.4.4 记忆分级 P0）
const HABIT_MIN = 3;                     // 默认阈值
const HABIT_COOLDOWN_MS = 7 * 86400000;  // 同签名 7 天内只提示一次
const HABIT_MAX = 3;                     // 每轮最多提示几条
const HABIT_USER_SCAN = 200;             // 用户消息近似聚类只看最近 200 条
const HABIT_USER_JACCARD = 0.6;          // 用户消息近似阈值（换一种说法也算同一诉求）

/** 默认跳过的工具（大输出 / 无信息量 / 自身）。可用 LOCAL_MEMORY_SKIP_TOOLS 追加。 */
const DEFAULT_SKIP_TOOLS = [
  "read",
  "glob",
  "grep",
  "ls",
  "list",
  "todowrite",
  "todoread",
  "ast_grep_search",
  // 自身工具：注册名是 "memory"（见 MEMORY_TOOL_INFO.name），
  // 与 PLUGIN_ID("local-memory") 不同，两个都要列，否则会把自身调用也写进记忆。
  "memory",
  PLUGIN_ID,
  // Code Mode 的执行外壳：整段代码都会进 input，噪音极大
  "execute",
];

/**
 * 只记摘要的工具：成功时只留入参摘要，不留结果正文 —— 否则整屏输出会灌满记忆。
 * 失败时例外：报错往往最值得记，保留截断后的错误文本。
 */
const SUMMARY_ONLY_TOOLS = [
  "shell",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "webfetch",
  "websearch",
  "task",
  "subagent",
  "skill",
];
const SUMMARY_MAX = 200;    // 摘要正文长度
const ERROR_KEEP_MAX = 800; // 失败时的错误正文长度

const DEBUG_ENV = process.env.LOCAL_MEMORY_DEBUG === "1";
const LOG_PATH = pluginLogFile();
/** 标记文件：存在即开调试。改这个文件后无需重启宿主/重设变量。 */
const DEBUG_FLAG = pluginDebugFlag();

// ─────────── 一次性导入器（JSONL → 记忆库）常量 ───────────
/** 待导入文件；导入完成后会被重命名为 <本路径>.done-<时间戳>。 */
const IMPORT_PATH = pluginImportPath();
/** 导入过程中的中间态文件名（原子 rename 抢占，防两个插件实例同时导入）。 */
const IMPORT_PROCESSING = IMPORT_PATH + ".processing";
/** 单次导入上限；超出则只取 ts 最新的这么多条。 */
const IMPORT_MAX = 1500;
/** 每写入多少条让出一次事件循环，避免长任务卡住宿主。 */
const IMPORT_YIELD_EVERY = 50;
/** 允许的条目类型，非法值回落 note。 */
const IMPORT_KINDS = new Set(["note", "user", "tool", FACT_KIND]);

let debugCache = { at: 0, on: DEBUG_ENV };
/**
 * 调试开关 = LOCAL_MEMORY_DEBUG=1 或 标记文件存在。
 * 标记文件每 5s 最多探测一次，避免每次日志调用都打盘。
 */
function debugEnabled() {
  if (DEBUG_ENV) return true;
  const now = Date.now();
  if (now - debugCache.at < 5000) return debugCache.on;
  let on = false;
  try {
    on = existsSync(DEBUG_FLAG);
  } catch {
    on = false;
  }
  debugCache = { at: now, on };
  return on;
}
let logDirReady = false;

function ensureLogDir() {
  if (logDirReady) return true;
  try {
    mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
    logDirReady = true;
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────── 调试日志 ───────────────────────────────

function safeJson(value, limit = 600) {
  try {
    const seen = new WeakSet();
    const s = JSON.stringify(value, (_k, v) => {
      if (typeof v === "object" && v !== null) {
        if (seen.has(v)) return "[circular]";
        seen.add(v);
      }
      if (typeof v === "function") return "[function]";
      return v;
    });
    if (typeof s !== "string") return String(value);
    return s.length > limit ? s.slice(0, limit) + "…" : s;
  } catch (err) {
    try {
      return String(value);
    } catch {
      return "[unstringifiable]";
    }
  }
}

function localStamp(input) {
  const d = input instanceof Date ? input : new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  );
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_KEEP = 3;
let logRotateAt = 0;

/** 1.4.7：日志按 5MB 轮转，最多保留 3 份；避免长期运行堆到几十 MB。 */
function rotateLogIfNeeded() {
  const now = Date.now();
  if (now - logRotateAt < 60000) return;
  logRotateAt = now;
  try {
    const st = statSync(LOG_PATH);
    if (st.size < LOG_MAX_BYTES) return;
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      const from = LOG_PATH + "." + i;
      const to = LOG_PATH + "." + (i + 1);
      if (existsSync(from)) {
        try {
          renameSync(from, to);
        } catch {}
      }
    }
    try {
      renameSync(LOG_PATH, LOG_PATH + ".1");
    } catch {}
  } catch {}
}

function flog(...parts) {
  if (!debugEnabled()) return;
  try {
    if (!ensureLogDir()) return;
    rotateLogIfNeeded();
    const body = parts
      .map((p) => (typeof p === "string" ? p : safeJson(p)))
      .join(" ");
    appendFileSync(LOG_PATH, `[${localStamp()}] [${PLUGIN_ID}] ${body}\n`, "utf8");
  } catch {
    // 调试日志失败绝不影响宿主
  }
}

// ─────────────────────────────── 小工具 ───────────────────────────────

function clamp(value, limit) {
  let s;
  if (typeof value === "string") s = value;
  else if (value === undefined || value === null) s = "";
  else s = safeJson(value, limit + 200);
  if (s.length > limit) return s.slice(0, limit) + "…[已截断]";
  return s;
}

function firstLine(text, limit = MAX_TITLE) {
  const line = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return clamp(line || "(无标题)", limit);
}

function compactLength(text) {
  return String(text || "").replace(/\s+/g, "").length;
}

// ─────────────────────────────── storage 包装（永不抛错） ───────────────────────────────

function hasStore(ctx) {
  return !!(
    sharedStoreOf(ctx) ||
    (ctx &&
      ctx.storage &&
      typeof ctx.storage.get === "function" &&
      typeof ctx.storage.set === "function")
  );
}

async function sGet(ctx, key) {
  const st = sharedStoreOf(ctx);
  if (st) return st.get(key);
  try {
    return await ctx.storage.get(key);
  } catch (err) {
    flog("storage.get 失败", key, String(err));
    return undefined;
  }
}

async function sSet(ctx, key, value) {
  const st = sharedStoreOf(ctx);
  if (st) return st.set(key, value);
  try {
    await ctx.storage.set(key, value);
    return true;
  } catch (err) {
    flog("storage.set 失败", key, String(err));
    return false;
  }
}

async function sRemove(ctx, key) {
  const st = sharedStoreOf(ctx);
  if (st) return st.remove(key);
  try {
    if (typeof ctx.storage.remove === "function") await ctx.storage.remove(key);
  } catch (err) {
    flog("storage.remove 失败", key, String(err));
  }
}

/** 返回整个 StorageScanResult；失败时返回 { entries: [] }。 */
async function sScan(ctx, options) {
  const st = sharedStoreOf(ctx);
  if (st) return st.scan(options);
  try {
    if (typeof ctx.storage.scan !== "function") return { entries: [] };
    const result = await ctx.storage.scan(options);
    if (result && Array.isArray(result.entries)) return result;
    return { entries: [] };
  } catch (err) {
    flog("storage.scan 失败", options && options.prefix, String(err));
    return { entries: [] };
  }
}

/** 只读宿主的 ctx.storage（迁移用；绕过共享库路由）。 */
async function scanHost(ctx, options) {
  try {
    if (!ctx.storage || typeof ctx.storage.scan !== "function") return { entries: [] };
    const result = await ctx.storage.scan(options);
    if (result && Array.isArray(result.entries)) return result;
    return { entries: [] };
  } catch {
    return { entries: [] };
  }
}

// ─────────────── 共享文件库（journal：写 O(1)、跨进程锁、周期压缩） ───────────────

/**
 * 与 agent-memory 1.2.0 引擎共用同一份数据目录（~/.agent-memory）。
 * 文件：<base>.snapshot.json / <base>.journal / <base>.lock
 * 行格式：{"o":"s","k":key,"v":value} 写入；{"o":"r","k":key} 删除
 */
/** 当前事务的异步上下文：用于区分“真正的嵌套事务”和“并发事务”。 */
const txStore = new AsyncLocalStorage();

const positiveMs = (value, def) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : def;
};

/** 可选锁参数：<dataDir>/lock.json，缺省或损坏时用内置值。 */
function readLockConfig(basePath) {
  try {
    const j = JSON.parse(readFileSync(dirname(basePath) + "/lock.json", "utf8"));
    return { staleMs: Number(j.staleMs) || 0, timeoutMs: Number(j.timeoutMs) || 0 };
  } catch {
    return { staleMs: 0, timeoutMs: 0 };
  }
}

class SharedJournalStore {
  constructor(basePath) {
    this.base = basePath;
    this.snapPath = basePath + ".snapshot.json";
    this.journalPath = basePath + ".journal";
    this.lockPath = basePath + ".lock";
    const lockCfg = readLockConfig(basePath);
    this.lockStaleMs = positiveMs(lockCfg.staleMs, LOCK_STALE_MS);
    this.lockTimeoutMs = Math.max(this.lockStaleMs * 2, positiveMs(lockCfg.timeoutMs, LOCK_TIMEOUT_MS));
    this.compactFailures = 0;
    this.lastCompactError = "";
    this.map = new Map();
    this.loaded = false;
    this.snapStamp = { mtimeMs: 0, size: -1 };
    this.journalStamp = { mtimeMs: 0, size: -1 };
    this.appliedLines = 0;
    this.staleJournal = false;
    this.lockHeld = false;
    this.lockNonce = "";
    this.lockTimer = null as ReturnType<typeof setInterval> | null;
    this.txDepth = 0;
    this.txOps = null;
    this.writeChain = Promise.resolve();
  }

  stampOf(p) {
    try {
      const st = statSync(p);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return { mtimeMs: 0, size: -1 };
    }
  }

  loadSnapshot() {
    const st = this.stampOf(this.snapPath);
    const fresh = new Map();
    if (st.size > 0) {
      let raw = null;
      for (let i = 0; i < 5 && raw === null; i++) {
        try {
          raw = readFileSync(this.snapPath, "utf8");
        } catch (err) {
          if (err && err.code === "ENOENT") raw = "";
          else sleepSync(5 + i * 10);
        }
      }
      if (raw === null) throw new Error("读取共享库快照失败: " + this.snapPath);
      if (raw) {
        try {
          const obj = JSON.parse(raw);
          for (const k of Object.keys(obj)) fresh.set(k, obj[k]);
        } catch (err) {
          // 自愈：快照损坏 → 隔离留证，按空快照 + 全量重放日志
          const bad = this.snapPath + ".corrupt-" + Date.now();
          try {
            renameSync(this.snapPath, bad);
          } catch {
            // 改名失败也不阻塞
          }
          this.needsRepair = true;
          this.repairNote = "快照损坏，已隔离到 " + bad + "；将从日志重建";
          flog("自愈：快照损坏", String(err).slice(0, 120));
        }
      }
    }
    this.map = fresh;
    this.snapStamp = st;
    this.appliedLines = 0;
    this.staleJournal = false;
    this.journalStamp = { mtimeMs: 0, size: -1 };
  }

  /** 应用一行日志：s/r 旧格式；a/n/u 快写格式（与引擎 journal-store 一致）。 */
  applyOp(op) {
    if (!op || typeof op.k !== "string") return;
    if (op.o === "s") {
      this.map.set(op.k, op.v);
      return;
    }
    if (op.o === "r") {
      this.map.delete(op.k);
      return;
    }
    if (op.o === "a") {
      const cur = this.map.get(op.k);
      const arr = Array.isArray(cur) ? cur : [];
      if (typeof op.v === "string") {
        if (!arr.includes(op.v)) arr.push(op.v);
      } else {
        arr.push(op.v);
      }
      if (arr.length > 50000) arr.splice(0, arr.length - 50000);
      this.map.set(op.k, arr);
      return;
    }
    if (op.o === "n") {
      this.map.set(op.k, (Number(this.map.get(op.k)) || 0) + (Number(op.v) || 0));
      return;
    }
    if (op.o === "u") {
      if (this.map.has(op.k)) return;
      const rec = op.v;
      if (!rec || typeof rec !== "object") return;
      this.map.set(op.k, rec);
      const isFact = rec.kind === "fact";
      const dom = rec.scope === "global" ? "g" : "p:" + (rec.projectID || "unknown");
      const winKey = (isFact ? "meta:facts:" : "meta:recent:") + dom;
      const countKey = "meta:count:" + dom;
      const cur = this.map.get(winKey);
      const arr = Array.isArray(cur) ? cur : [];
      if (!arr.includes(op.k)) arr.push(op.k);
      if (arr.length > 50000) arr.splice(0, arr.length - 50000);
      this.map.set(winKey, arr);
      this.map.set(countKey, (Number(this.map.get(countKey)) || 0) + 1);
    }
  }

  replay() {
    const st = this.stampOf(this.journalPath);
    if (st.size === this.journalStamp.size && st.mtimeMs === this.journalStamp.mtimeMs && this.appliedLines > 0) return;
    // 与引擎一致：快照比日志新 = 读到 compact 前的旧日志，快照已包含这些操作，整体跳过。
    if (st.size > 0 && this.snapStamp.mtimeMs > st.mtimeMs) {
      this.staleJournal = true;
      this.journalStamp = st;
      this.appliedLines = 0;
      return;
    }
    this.staleJournal = false;
    let raw = "";
    try {
      raw = st.size > 0 ? readFileSync(this.journalPath, "utf8") : "";
    } catch {
      return;
    }
    const lines = raw.split("\n");
    // 末尾半行（不以 \n 结尾）与空尾行都落在 split 的最后一个元素，统一跳过。
    const complete = lines.length - 1;
    for (let i = this.appliedLines; i < complete; i++) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      let op;
      try {
        op = JSON.parse(line);
      } catch {
        continue;
      }
      this.applyOp(op);
    }
    this.appliedLines = complete;
    this.journalStamp = st;
  }

  refresh(force = false) {
    const snap = this.stampOf(this.snapPath);
    const changed =
      force || !this.loaded || snap.mtimeMs !== this.snapStamp.mtimeMs || snap.size !== this.snapStamp.size;
    if (changed) this.loadSnapshot();
    this.replay();
    this.loaded = true;
  }

  /** 读取锁属主信息（pid / nonce）。坏文件返回 null。 */
  readLockInfo(): { pid?: number; nonce?: string; at?: number } | null {
    try {
      const raw = readFileSync(this.lockPath, "utf8").split("\n")[0];
      const info = JSON.parse(raw);
      return info && typeof info === "object" ? info : null;
    } catch {
      return null;
    }
  }

  /** signal 0 探活：EPERM = 存在但无权限，视为活着。 */
  isLockPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return !!((err as NodeJS.ErrnoException) && (err as NodeJS.ErrnoException).code === "EPERM");
    }
  }

  /** 长事务心跳：每 3s 刷 mtime。 */
  startHeartbeat(): void {
    this.stopHeartbeat();
    this.lockTimer = setInterval(() => {
      try {
        if (!this.lockHeld) return this.stopHeartbeat();
        const info = this.readLockInfo();
        if (!info || info.nonce !== this.lockNonce || Number(info.pid) !== process.pid) {
          this.stopHeartbeat();
          return;
        }
        const now = new Date();
        utimesSync(this.lockPath, now, now);
      } catch {
        this.stopHeartbeat();
      }
    }, 3000);
    if (this.lockTimer && typeof (this.lockTimer as any).unref === "function") (this.lockTimer as any).unref();
  }

  stopHeartbeat(): void {
    if (this.lockTimer) {
      clearInterval(this.lockTimer);
      this.lockTimer = null;
    }
  }

  async acquireLock() {
    if (this.lockHeld) return;
    mkdirSync(dirname(this.base), { recursive: true });
    const started = Date.now();
    for (;;) {
      try {
        const fd = openSync(this.lockPath, "wx");
        const nonce = randomBytes(8).toString("hex");
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }) + "\n");
        } finally {
          closeSync(fd);
        }
        this.lockNonce = nonce;
        this.lockHeld = true;
        this.startHeartbeat();
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw err;
      }
      // 1.4.4 评审修复（P1-6）：属主进程已死立即清理；还活着就尊重它的锁。
      const info = this.readLockInfo();
      let staleByAge = false;
      try {
        const st = statSync(this.lockPath);
        staleByAge = Date.now() - st.mtimeMs > this.lockStaleMs;
      } catch {
        continue;
      }
      if (info && Number(info.pid) > 0 && !this.isLockPidAlive(Number(info.pid))) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          // 已被清理
        }
        continue;
      }
      if (staleByAge && (!info || !(Number(info.pid) > 0))) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          // 已被清理
        }
        continue;
      }
      if (Date.now() - started > this.lockTimeoutMs) {
        throw new Error("共享库锁超时：" + this.lockPath);
      }
      await new Promise((r) => setTimeout(r, 8 + Math.floor(Math.random() * 20)));
    }
  }

  releaseLock() {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    this.stopHeartbeat();
    // 只删自己（nonce 匹配）的锁；被别人重建就留着。
    try {
      const info = this.readLockInfo();
      if (info && this.lockNonce && info.nonce === this.lockNonce) unlinkSync(this.lockPath);
    } catch {
      // 已过期清理
    }
    this.lockNonce = "";
  }

  endsWithNewline(path) {
    try {
      const st = statSync(path);
      if (!st.size) return true;
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(1);
        readSync(fd, buf, 0, 1, st.size - 1);
        return buf[0] === 10;
      } finally {
        closeSync(fd);
      }
    } catch {
      return true;
    }
  }

  appendOps(ops) {
    if (!ops.length) return;
    mkdirSync(dirname(this.base), { recursive: true });
    const prefix = this.endsWithNewline(this.journalPath) ? "" : "\n";
    appendFileSync(this.journalPath, prefix + ops.map((o) => JSON.stringify(o)).join("\n") + "\n", "utf8");
    this.journalStamp = this.stampOf(this.journalPath);
    this.appliedLines += ops.length;
  }

  compact() {
    mkdirSync(dirname(this.base), { recursive: true });
    const obj = {};
    for (const [k, v] of this.map) obj[k] = v;
    const tmp = this.snapPath + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    writeFileSync(tmp, JSON.stringify(obj), "utf8");
    renameSync(tmp, this.snapPath);
    writeFileSync(this.journalPath, "", "utf8");
    this.snapStamp = this.stampOf(this.snapPath);
    this.journalStamp = { mtimeMs: 0, size: -1 };
    this.appliedLines = 0;
    this.staleJournal = false;
  }

  /** 自愈修复（锁内）：按条目重建窗口/计数、清孤儿向量、压缩快照。 */
  async repair() {
    await this.acquireLock();
    try {
      this.refresh(true);
      const report = { records: 0, domains: 0, orphanVectorsRemoved: 0, note: this.repairNote || "" };
      const entries = [];
      for (const [k, v] of this.map) {
        if (k.startsWith("mem:") && v && typeof v === "object" && typeof v.id === "string") entries.push(v);
      }
      entries.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      for (const k of [...this.map.keys()]) {
        if (k.startsWith("meta:recent") || k.startsWith("meta:facts") || k.startsWith("meta:count")) {
          this.map.delete(k);
        }
      }
      const windows = new Map();
      for (const rec of entries) {
        const dom = rec.scope === "global" ? "g" : "p:" + (rec.projectID || "unknown");
        if (!windows.has(dom)) windows.set(dom, { frag: [], fact: [] });
        const b = windows.get(dom);
        (rec.kind === "fact" ? b.fact : b.frag).push(rec.id);
      }
      for (const [dom, w] of windows) {
        const frag = w.frag.slice(Math.max(0, w.frag.length - 2000));
        const fact = w.fact.slice(Math.max(0, w.fact.length - 1000));
        this.map.set("meta:recent:" + dom, frag);
        this.map.set("meta:facts:" + dom, fact);
        this.map.set("meta:count:" + dom, frag.length + fact.length);
        report.domains++;
      }
      for (const k of [...this.map.keys()]) {
        if (k.startsWith("vec:") && k !== "vec:meta" && !this.map.has(k.slice(4))) {
          this.map.delete(k);
          report.orphanVectorsRemoved++;
        }
      }
      report.records = entries.length;
      this.compact();
      this.needsRepair = false;
      this.repairNote = "";
      return report;
    } finally {
      this.releaseLock();
    }
  }

  /** 串行化本进程内的写事务（跨进程仍靠文件锁）。 */
  enqueueWrite(fn) {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** 事务：进程内排队；同一异步上下文内可重入（嵌套不再加锁）。 */
  async transaction(fn) {
    if (txStore.getStore() === this) {
      return await fn();
    }
    return this.enqueueWrite(async () => {
      await this.acquireLock();
      this.txDepth = 1;
      this.txOps = [];
      try {
        this.refresh(false);
        const result = await txStore.run(this, () => fn());
        if (this.txOps && this.txOps.length) {
          this.appendOps(this.txOps);
          try {
            if (statSync(this.journalPath).size > JOURNAL_MAX_BYTES) this.compact();
          } catch (err) {
            // 压缩失败不影响提交，但要留痕。
            this.compactFailures++;
            this.lastCompactError = String((err && err.message) || err || "").slice(0, 200);
            flog("共享库压缩失败", this.lastCompactError);
          }
        }
        return result;
      } finally {
        this.txOps = null;
        this.txDepth = 0;
        this.releaseLock();
      }
    });
  }

  async get(k) {
    this.refresh(false);
    const v = this.map.get(k);
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  async set(k, v) {
    await this.transaction(async () => {
      const val = JSON.parse(JSON.stringify(v));
      this.map.set(k, val);
      if (this.txOps) this.txOps.push({ o: "s", k, v: val });
    });
    return true;
  }

  async remove(k) {
    return this.transaction(async () => {
      if (this.map.has(k)) {
        this.map.delete(k);
        if (this.txOps) this.txOps.push({ o: "r", k });
      }
    });
  }

  async scan({ prefix, after, limit } = {}) {
    this.refresh(false);
    const keys = [...this.map.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
    let start = 0;
    if (after) {
      const idx = keys.indexOf(after);
      start = idx >= 0 ? idx + 1 : 0;
    }
    const n = typeof limit === "number" && limit > 0 ? limit : 100;
    const part = keys.slice(start, start + n);
    const entries = part.map((k) => ({ key: k, value: JSON.parse(JSON.stringify(this.map.get(k))) }));
    const last = part[part.length - 1];
    const hasMore = last !== undefined && keys.indexOf(last) + 1 < keys.length;
    return hasMore ? { entries, next: last } : { entries };
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // spin
    }
  }
}

/** 每个 ctx 对应的共享库实例（storage 模式为 journal 时）。 */
const sharedStores = new WeakMap();

function sharedStoreOf(ctx) {
  try {
    return sharedStores.get(ctx) || null;
  } catch {
    return null;
  }
}

/** 写路径事务：journal 模式加锁，host 模式直接执行。 */
async function runExclusive(ctx, fn) {
  const st = sharedStoreOf(ctx);
  if (!st) return fn();
  return st.transaction(fn);
}

// ─────────────────────────────── key / 条目 ───────────────────────────────

let seq = 0;

function makeKey() {
  seq = (seq + 1) % 1000;
  // ts 固定 16 位 → key 的字典序 == 时间序（同毫秒内靠 seq 稳定）
  const ts = String(Date.now()).padStart(16, "0");
  const rand = Math.random().toString(36).slice(2, 8);
  return `${ENTRY_PREFIX}${ts}-${String(seq).padStart(3, "0")}-${rand}`;
}

/** 把任意去重标识清成安全、短小的 key 片段（保留 [a-z0-9._-]）。 */
function sanitizeKey(input) {
  const s = String(input || "").replace(/[^A-Za-z0-9._-]+/g, "_");
  return s.length > 80 ? s.slice(-80) : s;
}

/** 每个 ctx 对应的共享库 dataDir（与 engine 共用 project-bound.json；host 存储模式不读真实数据目录）。 */
const sharedDataDirs = new WeakMap();

function sharedDataDirOf(ctx) {
  try {
    return sharedDataDirs.get(ctx) || "";
  } catch {
    return "";
  }
}

/** 统一项目身份（1.5.12 P0）：单一事实源 engine/project-identity.mjs；读 bound 文件按 mtime 缓存。 */
function projectIdentityOf(ctx, dataDirOverride) {
  try {
    const loc = ctx && ctx.location;
    const dir = loc && typeof loc.directory === "string" ? loc.directory : "";
    if (!dir) return null;
    const dd = typeof dataDirOverride === "string" ? dataDirOverride : sharedDataDirOf(ctx);
    return resolveProjectIdentity(dir, dd ? { dataDir: dd } : {});
  } catch {
    return null;
  }
}

/** 目录哈希（与 agent-memory 引擎 projectIdOf 完全一致，跨 agent 共享项目域）。 */
function dirPidOf(ctx) {
  const id = projectIdentityOf(ctx);
  return id && id.pid ? id.pid : "";
}

function projectIDOf(ctx) {
  try {
    // 1.4.4 跨宿主归一：只要拿得到目录，项目 id 一律用统一项目身份解析（根标记 → 显式绑定根 → cwd），
    // 与 CLI / hook / GUI 完全同源 —— 不同 agent 打开同一文件夹必然命中同一项目域。
    const dirPid = dirPidOf(ctx);
    if (dirPid) return dirPid;
    const loc = ctx && ctx.location;
    if (loc && typeof loc.directory === "string") return "dir:" + loc.directory;
  } catch {
    // ignore
  }
  return "unknown";
}

// ─────────────────────────────── 分域（v2） ───────────────────────────────

/** 片段窗口 key（旧→新）。 */
function recentKey(scope, pid) {
  if (scope === SCOPE_GLOBAL) return "meta:recent:g";
  if (scope === SCOPE_SESSION) return `meta:recent:s:${sanitizeKey(pid)}`;
  return `meta:recent:p:${sanitizeKey(pid)}`;
}

/** 事实窗口 key（旧→新）。事实层与片段层分开，片段淘汰永远碰不到事实。 */
function factsKey(scope, pid) {
  if (scope === SCOPE_GLOBAL) return "meta:facts:g";
  if (scope === SCOPE_SESSION) return `meta:facts:s:${sanitizeKey(pid)}`;
  return `meta:facts:p:${sanitizeKey(pid)}`;
}

/** 分域计数 key。 */
function countKey(scope, pid) {
  if (scope === SCOPE_GLOBAL) return "meta:count:g";
  if (scope === SCOPE_SESSION) return `meta:count:s:${sanitizeKey(pid)}`;
  return `meta:count:p:${sanitizeKey(pid)}`;
}

/** 运行时参数覆盖（memory config 动作写入；持久、双实例共享）。 */
const META_OPTS = "meta:opts";

// ── 写入脱敏（与引擎 redact.mjs 同口径的紧凑版） ──
const REDACT_MODES = ["balanced", "strict", "off"];
const REDACTED = {
  api: "[REDACTED:API_KEY]",
  token: "[REDACTED:TOKEN]",
  password: "[REDACTED:PASSWORD]",
  privateKey: "[REDACTED:PRIVATE_KEY]",
  email: "[REDACTED:EMAIL]",
  phone: "[REDACTED:PHONE]",
  ip: "[REDACTED:IP]",
  user: "[REDACTED:USER]",
};
const PK_LABEL = "PRIVATE" + " KEY";
const PK_RE = new RegExp(
  "-----BEGIN [A-Z0-9 ]*" + PK_LABEL + "-----[\\s\\S]*?-----END [A-Z0-9 ]*" + PK_LABEL + "-----",
  "g",
);
function redactMemoryText(text: string, mode: string): string {
  if (mode === "off") return String(text || "");
  let out = String(text || "");
  const rules: Array<[RegExp, string | ((...m: string[]) => string)]> = [
    [PK_RE, REDACTED.privateKey],
    [/\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g, REDACTED.api],
    [/\bsk-[A-Za-z0-9_-]{16,}\b/g, REDACTED.api],
    [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, REDACTED.api],
    [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED.token],
    [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED.api],
    // 1.4.4 评审修复（P2-8）：云厂商 / 代码托管 / 支付密钥。
    [/\bLTAI[A-Za-z0-9]{12,}\b/g, REDACTED.api],
    [/\bAKID[A-Za-z0-9]{10,}\b/g, REDACTED.api],
    [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED.api],
    [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, REDACTED.token],
    [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED.token],
    [/\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/gi, "Bearer " + REDACTED.token],
    [
      /\b(pass(?:word|wd)|pwd)(\s*[=:]\s*)([^\s"'`,;\[\]]{4,})/gi,
      (_m: string, k: string, sep: string) => k + sep + REDACTED.password,
    ],
    [
      /\b(token|api_key|apikey|secret|client_secret)(\s*[=:]\s*)([^\s"'`,;\[\]]{8,})/gi,
      (_m: string, k: string, sep: string) => k + sep + REDACTED.token,
    ],
    [
      /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi,
      (_m: string, head: string, _pw: string, tail: string) => head + REDACTED.password + tail,
    ],
  ];
  for (const [re, rep] of rules) {
    re.lastIndex = 0;
    out = out.replace(re, rep as never);
  }
  if (mode !== "strict") return out;
  out = out
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED.email)
    .replace(/\b1[3-9]\d{9}\b/g, REDACTED.phone)
    .replace(/\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g, REDACTED.ip)
    .replace(/([A-Za-z]:\\Users\\)([^\\\s]+)/g, (_m: string, head: string) => head + REDACTED.user);
  return out;
}

/** 参数默认值 + 合法域（非法值 clamp，不抛错）。 */
/** 1.4.8：长上下文冻结判定（纯函数，测试直接调用）。 */
function shouldFreezeForLongContext(opts, promptTokens, hasBaseline) {
  const threshold = Number(opts && opts.freezeAfterTokens) || 0;
  if (threshold <= 0 || !hasBaseline) return false;
  return Number(promptTokens) >= threshold;
}

function applyOptionDefaults(o) {
  const src = o && typeof o === "object" ? o : {};
  const num = (value, def, min, max) => {
    const n = typeof value === "number" && Number.isFinite(value) ? value : Number(value);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const w = typeof src.globalWeight === "number" && Number.isFinite(src.globalWeight) ? src.globalWeight : 0.85;
  return {
    isolate: src.isolate !== false,
    hotWindow: num(src.hotWindow, 5000, 500, 10000),
    factMax: num(src.factMax, 2000, 100, 10000),
    globalMax: num(src.globalMax, 4, 0, 12),
    // 1.4.7 整改（评审升级报告）：全局域跨项目注入的优先级门槛。
    // 1.5.12 B 方案：默认 0 = 全局只共享 P0 铁律（非 P0 全局记录不自动跨项目注入）。
    globalPriorityMax: num(src.globalPriorityMax, 0, 0, 6),
    globalWeight: Math.min(1, Math.max(0.1, w)),
    // 以下 5 个由常量接进参数面板（1.0.x）
    halfLifeDays: num(src.halfLifeDays, HALF_LIFE_DAYS, 1, 365),
    contextBudget: num(src.contextBudget, CONTEXT_BUDGET, 1000, 20000),
    contextMaxItems: num(src.contextMaxItems, CONTEXT_MAX_ITEMS, 1, 24),
    rulesBudget: num(src.rulesBudget, 600, 200, 4000),
    p0BudgetTokens: num(src.p0BudgetTokens, P0_BUDGET_TOKENS, P0_BUDGET_MIN, P0_BUDGET_MAX),
    // 1.4.8：长上下文冻结阈值（0=关闭）。prompt ≥ 阈值且已有注入基线时，本轮不改写历史块；
    // 过渡保护：代理把动态记忆块搬出 system 后，可放开此阈值提高召回覆盖。
    freezeAfterTokens: num(src.freezeAfterTokens, 64000, 0, 196608),
    // 1.4.7：默认开启低频门控（每 8–30 轮或新增 P×15% 才刷新历史块）；
    // 显式存 false 才退回每轮注入。此前默认 false 导致每轮改写消息尾部，
    // 长上下文下放大重算风险，也让缓存命中率被动下降。
    contextGate: src.contextGate !== false,
    cacheTtlMs: num(src.cacheTtlMs, CACHE_TTL_MS, 5000, 300000),
    trimBatch: num(src.trimBatch, TRIM_BATCH, 1, 128),
    redact: REDACT_MODES.indexOf(src.redact) >= 0 ? src.redact : "balanced",
    suggestRepeats: src.suggestRepeats !== false,
    habitMin: num(src.habitMin, HABIT_MIN, 2, 10),
    autoGui: src.autoGui !== false,
    autoCapture: ["off", "prompt", "all"].includes(String(src.autoCapture)) ? String(src.autoCapture) : "prompt",
    autoCaptureDailyMax: num(src.autoCaptureDailyMax, 30, 1, 500),
    autoCaptureTtlDays: num(src.autoCaptureTtlDays, 7, 1, 30),
    toolLogEnabled: !(src.toolLogEnabled === false || ["off", "false", "0"].includes(String(src.toolLogEnabled).toLowerCase())),
    toolLogTtlDays: num(src.toolLogTtlDays, 30, 1, 90),
    toolLogDailyMax: num(src.toolLogDailyMax, 100, 1, 500),
    goalBudgetTokens: num(src.goalBudgetTokens, 512, 200, 2000),
    autoConclusion: src.autoConclusion === "on" ? "on" : "off",
    autoConclusionDailyMax: num(src.autoConclusionDailyMax, 20, 1, 500),
    autoConclusionMaxChars: num(src.autoConclusionMaxChars, 1200, 200, 4000),
    autoConclusionFirstTurn: src.autoConclusionFirstTurn === "off" ? "off" : "on",
    autoConclusionFirstTurnMax: num(src.autoConclusionFirstTurnMax, 1, 0, 3),
    conversationSyncStaleSec: num(src.conversationSyncStaleSec, 30, 5, 300),
    conversationSyncBudgetMs: num(src.conversationSyncBudgetMs, 800, 200, 3000),
    conversationRoots: src.conversationRoots === "none" ? "none" : (src.conversationRoots && typeof src.conversationRoots === "object" && !Array.isArray(src.conversationRoots) ? src.conversationRoots : {}),
  };
}

/** 可配置参数名单（config 动作校验用）。 */
const OPTION_KEYS = [
  "isolate", "hotWindow", "factMax", "globalMax", "globalPriorityMax", "globalWeight",
  "halfLifeDays", "contextBudget", "contextMaxItems", "rulesBudget", "p0BudgetTokens", "freezeAfterTokens", "contextGate", "cacheTtlMs", "trimBatch", "redact",
  "suggestRepeats", "habitMin", "autoGui", "autoCapture", "autoCaptureDailyMax", "autoCaptureTtlDays",
  "toolLogEnabled", "toolLogTtlDays", "toolLogDailyMax", "goalBudgetTokens",
  "autoConclusion", "autoConclusionDailyMax", "autoConclusionMaxChars", "autoConclusionFirstTurn", "autoConclusionFirstTurnMax", "conversationSyncStaleSec", "conversationSyncBudgetMs", "conversationRoots",
];

/** 生效参数 = 默认 < ctx.options（宿主配置） < 全局覆盖 < 本 agent 覆盖（meta:opts.agents.opencode）。 */
async function memoryOptions(ctx) {
  const overrides = await sGet(ctx, META_OPTS);
  const globalSet =
    overrides && typeof overrides === "object" && overrides.set && typeof overrides.set === "object"
      ? overrides.set
      : {};
  const agentSet =
    overrides && typeof overrides === "object" && overrides.agents && overrides.agents.opencode &&
    overrides.agents.opencode.set && typeof overrides.agents.opencode.set === "object"
      ? overrides.agents.opencode.set
      : {};
  const merged = Object.assign({}, (ctx && typeof ctx === "object" && ctx.options) || {}, globalSet, agentSet);
  return applyOptionDefaults(merged);
}

/** 一行式参数摘要（stats / config 共用）。 */
function formatOptsLine(o) {
  return `参数 isolate=${o.isolate} hotWindow=${o.hotWindow} factMax=${o.factMax} globalMax=${o.globalMax} globalPriorityMax=${o.globalPriorityMax} globalWeight=${o.globalWeight} halfLifeDays=${o.halfLifeDays} contextBudget=${o.contextBudget} contextMaxItems=${o.contextMaxItems} rulesBudget=${o.rulesBudget} p0BudgetTokens=${o.p0BudgetTokens} freezeAfterTokens=${o.freezeAfterTokens} cacheTtlMs=${o.cacheTtlMs} trimBatch=${o.trimBatch} redact=${o.redact} suggestRepeats=${o.suggestRepeats} habitMin=${o.habitMin} autoGui=${o.autoGui} autoCapture=${o.autoCapture} autoCaptureDailyMax=${o.autoCaptureDailyMax} autoCaptureTtlDays=${o.autoCaptureTtlDays} autoConclusion=${o.autoConclusion} autoConclusionDailyMax=${o.autoConclusionDailyMax} autoConclusionMaxChars=${o.autoConclusionMaxChars} autoConclusionFirstTurn=${o.autoConclusionFirstTurn} autoConclusionFirstTurnMax=${o.autoConclusionFirstTurnMax}`;
}

/** 记录的域：v2 读 scope 字段；v1 老记录按 projectID 推断（unknown → 全局）。 */
function scopeOfRecord(record) {
  if (record && record.scope === SCOPE_GLOBAL) return SCOPE_GLOBAL;
  if (record && record.scope === SCOPE_SESSION) return SCOPE_SESSION;
  if (record && record.scope === SCOPE_PROJECT) return SCOPE_PROJECT;
  if (
    record &&
    typeof record.projectID === "string" &&
    record.projectID &&
    record.projectID !== "unknown"
  ) {
    return SCOPE_PROJECT;
  }
  return SCOPE_GLOBAL;
}

/** 记录归属的项目 id（全局条目为 "*"）。 */
function ownerOfRecord(record) {
  if (!record || typeof record !== "object") return GLOBAL_OWNER;
  if (scopeOfRecord(record) === SCOPE_GLOBAL) return GLOBAL_OWNER;
  if (scopeOfRecord(record) === SCOPE_SESSION) {
    return typeof record.sessionID === "string" && record.sessionID ? record.sessionID : "unknown";
  }
  const pid = typeof record.projectID === "string" ? record.projectID : "";
  return pid || "unknown";
}

function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && typeof value.n === "number") return value.n;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

// ─────────────────────────────── 语料缓存 ───────────────────────────────

/** { ts, cacheKey, records } —— 缓存的是「已回读的条目数组」，不是渲染结果。 */
let corpus = { ts: 0, cacheKey: "", records: [] };
/** 语料代数：任何写入都会 +1；加载跨代则放弃写缓存（防把旧语料盖回缓存）。 */
let corpusGen = 0;
/** 最近一次 prompt 文本（按 session），用于 context 钩子拿不到用户消息时兜底。 */
const lastPrompt = new Map();
const MAX_LAST_PROMPTS = 200;
function rememberPrompt(sessionID: string, text: string) {
  if (!sessionID) return;
  lastPrompt.delete(sessionID);
  lastPrompt.set(sessionID, String(text || "").slice(0, 2000));
  while (lastPrompt.size > MAX_LAST_PROMPTS) {
    const oldest = lastPrompt.keys().next().value;
    if (oldest === undefined) break;
    lastPrompt.delete(oldest);
  }
}

function invalidateCorpus() {
  corpusGen++;
  corpus.ts = 0;
  corpus.records = [];
}

/**
 * 写入新条目后尽量增量更新语料缓存，而不是整体清空。
 * 只有“当前 session + 当前域”的缓存能安全 append；其它写入仍走 invalidate。
 */
function appendToCorpus(record, pid, opts) {
  if (!record || !corpus.ts || !corpus.cacheKey) return false;
  const effectivePid = opts && opts.isolate ? pid : GLOBAL_OWNER;
  const key = `${record.sessionID || ""}|${effectivePid}`;
  if (corpus.cacheKey !== key) return false;
  if (scopeOfRecord(record) === SCOPE_SESSION) {
    if (!record.sessionID) return false;
  } else if (record.scope !== SCOPE_GLOBAL && record.projectID !== effectivePid) {
    return false;
  }
  const max = Math.max(1, (opts.hotWindow || 0) + (opts.factMax || 0));
  const list = corpus.records.filter((r) => r && r.id !== record.id);
  list.unshift(record);
  corpus.records = list.slice(0, max);
  corpus.ts = Date.now();
  return true;
}

function readRecentKeys(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((k) => typeof k === "string" && k.startsWith(ENTRY_PREFIX));
}

/** 一次性扫描全部 mem 前缀的条目 key（分页）。只给迁移用，请求路径绝不调用。 */
async function scanAllEntryKeys(ctx) {
  const keys = [];
  let after;
  for (let page = 0; page < SCAN_MAX_PAGES; page++) {
    const options = { prefix: ENTRY_PREFIX, limit: SCAN_PAGE };
    if (after) options.after = after;
    const result = await sScan(ctx, options);
    if (!result.entries.length) break;
    for (const entry of result.entries) {
      if (entry && typeof entry.key === "string") keys.push(entry.key);
    }
    if (!result.next) break;
    after = result.next;
  }
  flog("scanAllEntryKeys 完成", { scanned: keys.length });
  return keys;
}

/** v2 迁移是否已完成（完成后读路径不再回退到旧版全局窗口）。 */
async function isV2Ready(ctx) {
  return asNumber(await sGet(ctx, META_SCOPE_V2)) === 1;
}

/** 一个域的两份窗口（片段 + 事实）合并成新→旧的 key 序列，跨窗口去重。 */
async function loadScopedKeys(ctx, scope, pid, opts) {
  const windows = [
    [recentKey(scope, pid), opts.hotWindow],
    [factsKey(scope, pid), opts.factMax],
  ];
  const out = [];
  const seen = new Set();
  for (const pair of windows) {
    const windowKey = pair[0];
    const cap = pair[1];
    const raw = readRecentKeys(await sGet(ctx, windowKey));
    for (let i = raw.length - 1; i >= 0 && i >= raw.length - cap; i--) {
      if (seen.has(raw[i])) continue;
      seen.add(raw[i]);
      out.push(raw[i]);
    }
  }
  return out;
}

// ─────────────────────────────── 铁律（1.4.4）───────────────────────────────
// 记忆分级：priority 0 即铁律（全局或本项目均可），旧口径（全局 fact + iron/rule/铁律 标签）兼容。
// 铁律无条件置顶注入，不参与相关度竞争，不被预算挤掉 —— 「思考和回复全部中文」这类全局
// 要求必须每次都在场，这是 P0 铁律层存在的意义。
function isIronRecord(record, effectivePid) {
  if (!record || typeof record !== "object" || record.disabled === true) return false;
  const scope = scopeOfRecord(record);
  if (scope !== SCOPE_GLOBAL && ownerOfRecord(record) !== effectivePid) return false; // 别项目的铁律不泄漏
  // 评审 P3-18：priority 可能是字符串 "0"（旧数据/外部导入），统一数值比较。
  if (Number(record.priority) === 0) return true;
  if (Number(record.priority) >= 5) return false;
  if (scope !== SCOPE_GLOBAL || record.kind !== "fact") return false;
  const tags = Array.isArray(record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
  return tags.includes("iron") || tags.includes("rule") || tags.includes("铁律") || tags.includes("p0");
}

// 1.5.12 B 方案：priorityAllowed 来自 engine/priority-policy.mjs（取消轮次闸，P1–P4 每轮按需相关性召回）。
// 旧轮次闸（按轮次取模放行）已删除；P5/P6 不自动注入。

// 评审 P2-13：铁律读取 30s 缓存，避免每个 context 事件最多 200 次 sGet。
const IRON_CACHE = new Map();
// 1.4.8（P0 级修复）：会话级铁律快照。同一会话从首轮到末轮沿用同一份字节；
// 只有 meta:rules 集合签名变化（用户/CLI 显式增删铁律）才换新文本；读取失败一律沿用快照。
// 背景：旧实现读失败返回 [] → 该轮 system 缺铁律块 → 下一轮又加回 → 584 字节来回跳，
// 整段会话前缀作废（本地 11–16 万 token 全量 prefill 165–184 秒，云端每轮白算 input token）。
const IRON_SNAP = new Map();
let lastIronRuleText = "";
let lastIronRuleCount = 0;
function ironSnapKey(sessionID) {
  return String(sessionID || "__global__");
}
function rememberIronSnapshot(key, snap) {
  IRON_SNAP.set(key, { ...snap, at: Date.now() });
  if (IRON_SNAP.size > 16) {
    const oldest = [...IRON_SNAP.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) IRON_SNAP.delete(oldest[0]);
  }
}
// ── 1.4.8 整改（2026-12-07）：铁律快照落盘（T06） ──
// 宿主会监听插件文件并在文件变化时重载插件，内存快照会全部丢失；
// 落盘后同一会话在重载/重启后仍能拿到同一份字节，读失败也有据可依。
const IRON_SNAP_KEEP = 256;
function ironSnapDir(dataDirOverride) {
  return join(dataDirOverride || resolveDataDir(), "iron-snap");
}
function ironSnapFile(sessionKey, dataDirOverride) {
  const id = createHash("sha1").update(String(sessionKey)).digest("hex").slice(0, 16);
  return join(ironSnapDir(dataDirOverride), id + ".json");
}
function pruneIronSnaps(dir) {
  try {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(dir, name));
    if (files.length <= IRON_SNAP_KEEP) return;
    const aged = files
      .map((p) => {
        try {
          return { p, t: statSync(p).mtimeMs };
        } catch {
          return { p, t: 0 };
        }
      })
      .sort((a, b) => a.t - b.t);
    for (const x of aged.slice(0, aged.length - IRON_SNAP_KEEP)) {
      try {
        unlinkSync(x.p);
      } catch {}
    }
  } catch {}
}
function saveIronSnapshot(sessionKey, snap, dataDirOverride) {
  try {
    const dir = ironSnapDir(dataDirOverride);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      ironSnapFile(sessionKey, dataDirOverride),
      JSON.stringify({ sessionKey: String(sessionKey), sig: String(snap.sig), text: String(snap.text), count: Number(snap.count) || 0, at: Date.now() }),
      "utf8",
    );
    pruneIronSnaps(dir);
    return true;
  } catch {
    return false;
  }
}
function loadIronSnapshot(sessionKey, dataDirOverride) {
  try {
    const p = ironSnapFile(sessionKey, dataDirOverride);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (typeof parsed.text !== "string" || typeof parsed.sig !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

function invalidateIronCache() {
  IRON_CACHE.clear();
}

async function loadIronRules(ctx, effectivePid) {
  try {
    const key = String(effectivePid || "__global__");
    const hit = IRON_CACHE.get(key);
    if (hit && Date.now() - hit.at < 30000) return hit.view;
    const ids = await sGet(ctx, META_RULES);
    const list = Array.isArray(ids) ? ids.filter((x) => typeof x === "string").sort() : [];
    // 签名只由 meta:rules 成员集合决定：显式增删才允许换文本，其余一律沿用会话快照。
    const sig = hashText32(list.join("|"));
    if (!list.length) {
      const view = { ok: true, rules: [], sig };
      IRON_CACHE.set(key, { at: Date.now(), view });
      return view;
    }
    const results = await Promise.all(list.slice(0, 200).map((k) => sGet(ctx, k)));
    const out = [];
    for (const rec of results) {
      if (isIronRecord(rec, effectivePid) && !isNoiseRecord(rec)) out.push(rec);
      if (out.length >= 40) break; // 1.5.0：P0 预算改由 2400 tokens 控制；条数上限仅防失控
    }
    // 语言铁律永远置顶：模型对 system 首条最敏感，降低英文推理概率。
    // 1.4.7：其余按 createdAt/id 稳定排序（新增铁律追加末尾），避免 meta:rules 前插导致
    // 整个 system 铁律块重排 —— 那会让前缀指纹从头变化，整段 read=0。
    const createdAtOf = (r) => Number(r && (r.createdAt || r.ts || r.updatedAt)) || 0;
    out.sort((a, b) => {
      const lang = (r) => (/(语言|中文|英文|Chinese|English)/i.test(String((r && r.title) || "") + String((r && r.text) || "")) ? 0 : 1);
      const d = lang(a) - lang(b);
      if (d !== 0) return d;
      const c = createdAtOf(a) - createdAtOf(b);
      return c !== 0 ? c : String(a.id || "").localeCompare(String(b.id || ""));
    });
    const view = { ok: true, rules: out, sig };
    IRON_CACHE.set(key, { at: Date.now(), view });
    return view;
  } catch {
    // 1.4.8（P0）：读失败不再返回 []（那会让本轮 system 凭空缺块，下一轮又加回 → 前缀反复重建）。
    return { ok: false, rules: [], sig: "" };
  }
}

async function loadRecentRecords(ctx, sessionID) {
  const opts = await memoryOptions(ctx);
  const pid = projectIDOf(ctx);
  const effectivePid = opts.isolate ? pid : GLOBAL_OWNER;
  const now = Date.now();
  const cacheKey = `${sessionID}|${effectivePid}`;
  if (
    corpus.ts > 0 &&
    now - corpus.ts < opts.cacheTtlMs &&
    corpus.cacheKey === cacheKey &&
    corpus.records.length > 0
  ) {
    return corpus.records;
  }

  const genAtStart = corpusGen;
  // 可见域 = 当前项目域（isolate 且取得到项目 id 时）+ 全局域；别的项目绝不进候选
  const domains = [];
  if (effectivePid && effectivePid !== "unknown") domains.push([SCOPE_PROJECT, effectivePid]);
  if (sessionID) domains.push([SCOPE_SESSION, sessionID]);
  domains.push([SCOPE_GLOBAL, GLOBAL_OWNER]);

  let keys = [];
  for (const pair of domains) {
    keys = keys.concat(await loadScopedKeys(ctx, pair[0], pair[1], opts));
  }
  // 迁移未完成：并入旧版全局窗口（只读），升级瞬间不丢旧记忆
  if (!(await isV2Ready(ctx))) {
    const legacy = readRecentKeys(await sGet(ctx, META_RECENT)).slice(-opts.hotWindow);
    for (let i = legacy.length - 1; i >= 0; i--) {
      if (keys.indexOf(legacy[i]) < 0) keys.push(legacy[i]);
    }
  }
  if (!keys.length) {
    corpus = { ts: now, cacheKey, records: [] };
    return [];
  }

  const results = await Promise.all(keys.map((k) => sGet(ctx, k)));
  const records = [];
  const seenIds = new Set();
    for (let i = 0; i < keys.length; i++) {
    const rec = results[i];
    if (!rec || typeof rec !== "object" || typeof rec.id !== "string") continue;
    if (isToolLogRecord(rec)) continue; // 1.6.0 F1：旧窗口/旧进程残留的 tool-log 不进召回/注入/统计
    if (rec.disabled === true) continue;
    if (seenIds.has(rec.id)) continue;
    seenIds.add(rec.id);
    // 硬过滤：只收全局域、当前项目域、当前会话域
    const recScope = scopeOfRecord(rec);
    if (
      recScope === SCOPE_GLOBAL ||
      (recScope === SCOPE_PROJECT && ownerOfRecord(rec) === effectivePid) ||
      (recScope === SCOPE_SESSION && rec.sessionID === sessionID)
    ) {
      records.push(rec);
    }
  }
  records.sort((a, b) => asNumber(b.ts) - asNumber(a.ts));
  // 加载期间发生写入：结果可能已过期 —— 返回但不写缓存，下一个请求会拿到新鲜语料
  if (corpusGen !== genAtStart) {
    flog("语料加载跨代，放弃缓存", { fetched: records.length });
    return records;
  }
  corpus = { ts: now, cacheKey, records };
  flog("语料刷新", { keys: keys.length, valid: records.length, pid: effectivePid });
  return records;
}

/**
 * 1.6.0 修复轮 F9：tool-log 专用窗口记录（只用于重复动作提示统计，不进召回/注入/计数）。
 * F1 把工具记录移出普通 recent 窗口后，重复工具动作提示（habit → skill）需要单独读专用窗口。
 */
async function loadToolLogRecords(ctx, sessionID) {
  const opts = await memoryOptions(ctx);
  const pid = projectIDOf(ctx);
  const effectivePid = opts.isolate ? pid : GLOBAL_OWNER;
  const domains = [];
  if (effectivePid && effectivePid !== "unknown") domains.push([SCOPE_PROJECT, effectivePid]);
  if (sessionID) domains.push([SCOPE_SESSION, sessionID]);
  domains.push([SCOPE_GLOBAL, GLOBAL_OWNER]);
  const out = [];
  const seen = new Set();
  for (const pair of domains) {
    const keys = readRecentKeys(await sGet(ctx, toolLogWindowKey(pair[0], pair[1])));
    const results = await Promise.all(keys.map((k) => sGet(ctx, k)));
    for (const rec of results) {
      if (!rec || typeof rec !== "object" || typeof rec.id !== "string") continue;
      if (!isToolLogRecord(rec) || rec.disabled === true) continue;
      if (seen.has(rec.id)) continue;
      const recScope = scopeOfRecord(rec);
      if (
        recScope === SCOPE_GLOBAL ||
        (recScope === SCOPE_PROJECT && ownerOfRecord(rec) === effectivePid) ||
        (recScope === SCOPE_SESSION && rec.sessionID === sessionID)
      ) {
        seen.add(rec.id);
        out.push(rec);
      }
    }
  }
  return out;
}

/** 当前域真实记录数：共享库直接扫 map；host 模式退回 scan。失败返回 null。 */
async function actualDomainCount(ctx, scope, pid) {
  const st = sharedStoreOf(ctx);
  try {
    if (st && st.map) {
      let n = 0;
      for (const [k, v] of st.map) {
        if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
        if (isToolLogRecord(v)) continue;
        if (scope === SCOPE_GLOBAL) {
          if (v.scope === SCOPE_GLOBAL) n++;
        } else if (scope === SCOPE_SESSION) {
          if (v.scope === SCOPE_SESSION && String(v.sessionID || "") === String(pid)) n++;
        } else if (v.scope === SCOPE_PROJECT && String(v.projectID || "") === String(pid)) {
          n++;
        }
      }
      return n;
    }
    // host 存储模式不做全量 scan（读路径契约）；保留增量计数。
    return null;
  } catch {
    return null;
  }
}

/** 仅当 count 明显低于窗口长度（漂移）时才全量 scan，正常写入不扫描。 */
async function scanDomainCount(ctx, scope, pid) {
  try {
    let after;
    let n = 0;
    for (let page = 0; page < 10000; page++) {
      const r = await sScan(ctx, { prefix: ENTRY_PREFIX, after, limit: 500 });
      for (const e of r.entries || []) {
        const v = e && e.value;
        if (!v || typeof v !== "object") continue;
        if (isToolLogRecord(v)) continue;
        if (scope === SCOPE_GLOBAL) {
          if (v.scope === SCOPE_GLOBAL) n++;
        } else if (scope === SCOPE_SESSION) {
          if (v.scope === SCOPE_SESSION && String(v.sessionID || "") === String(pid)) n++;
        } else if (v.scope === SCOPE_PROJECT && String(v.projectID || "") === String(pid)) {
          n++;
        }
      }
      if (!r.next || r.next === after) break;
      after = r.next;
    }
    return n;
  } catch {
    return null;
  }
}

/** 追加 key 到某个域的窗口，并顺手做容量治理（超限删最旧；事实层独立淘汰）。 */
function toolLogWindowKey(scope, pid) {
  if (scope === SCOPE_GLOBAL) return "meta:tool-log:g";
  if (scope === SCOPE_SESSION) return `meta:tool-log:s:${sanitizeKey(pid)}`;
  return `meta:tool-log:p:${sanitizeKey(pid)}`;
}

/** 1.6.0 修复轮 F1：tool-log 专用可见窗口（不计入 meta:count，不挤占普通 recent 窗口）。 */
async function pushToolLogWindow(ctx, key, scope, pid, opts) {
  const wk = toolLogWindowKey(scope, pid);
  let keys = readRecentKeys(await sGet(ctx, wk));
  keys = keys.filter((k) => k !== key);
  keys.push(key);
  const cap = Math.max(2000, Number(opts && opts.hotWindow) || 300);
  if (keys.length > cap) keys = keys.slice(keys.length - cap);
  await sSet(ctx, wk, keys);
}

async function pushScopedRecent(ctx, key, scope, pid, opts, isFact) {
  const windowKey = isFact ? factsKey(scope, pid) : recentKey(scope, pid);
  const cap = isFact ? opts.factMax : opts.hotWindow;
  let keys = readRecentKeys(await sGet(ctx, windowKey));
  // 同一个 key 重写时不要留两份
  if (keys.indexOf(key) >= 0) keys = keys.filter((k) => k !== key);
  keys.push(key);

  const overflow = keys.length - cap;
  let count = asNumber(await sGet(ctx, countKey(scope, pid))) + 1;

  if (overflow > 0 || count > cap) {
    const batch = isFact
      ? Math.max(overflow, 0)
      : Math.max(overflow, count > cap ? opts.trimBatch : 0);
    const oldest = keys.slice(0, Math.max(0, Math.min(batch, keys.length - 1)));
    for (const old of oldest) {
      await sRemove(ctx, old);
      // 同步清理孤儿向量，防止 vec: 键无限累积
      await sRemove(ctx, VEC_PREFIX + old);
      count -= 1;
    }
    keys.splice(0, oldest.length);
    if (oldest.length) flog("容量治理：删除最旧", { window: windowKey, deleted: oldest.length, count });
  }

  await sSet(ctx, windowKey, keys);
  // 1.5.10 复核 P2：count 以域内真实记录数为准，不再只靠增量；即使历史漂移/并发丢增量，
  // 下一次写入会在同一事务内自愈，避免 doctor 反复报 count-mismatch。
  let actual = await actualDomainCount(ctx, scope, pid);
  // host 模式：count 低于当前窗口长度说明明显漂移，才做一次全量 scan；正常写入不扫描。
  if (actual === null && count < keys.length) actual = await scanDomainCount(ctx, scope, pid);
  await sSet(ctx, countKey(scope, pid), actual === null ? Math.max(0, count) : actual);
}

/** 写一条记忆。返回写入的记录（失败返回 undefined）。 */
async function addEntry(ctx, partial) {
  return runExclusive(ctx, async () => {
    if (!hasStore(ctx)) {
      flog("addEntry 跳过：无 ctx.storage");
      return undefined;
    }
  const opts = await memoryOptions(ctx);
  // 域路由：显式 global 走全局域；session 走会话域；isolate 关闭时一切进全局域。
  const scope =
    partial.scope === SCOPE_GLOBAL || !opts.isolate
      ? SCOPE_GLOBAL
      : partial.scope === SCOPE_SESSION
        ? SCOPE_SESSION
        : SCOPE_PROJECT;
  const sessID = typeof partial.sessionID === "string" ? partial.sessionID.trim() : "";
  if (scope === SCOPE_SESSION && !sessID) {
    flog("addEntry 跳过：scope=session 但无 sessionID");
    return undefined;
  }
  const pid =
    scope === SCOPE_GLOBAL
      ? GLOBAL_OWNER
      : scope === SCOPE_SESSION
        ? sessID
        : partial.projectID || projectIDOf(ctx);
  // 取不到项目 id 时不写项目域（避免污染），stats 会显形提醒
  if (scope === SCOPE_PROJECT && (!pid || pid === "unknown")) {
    flog("addEntry 跳过：无 projectID，不写项目域", { sessionID: partial.sessionID });
    return undefined;
  }
  // 确定性 key：同一 (会话, 消息/调用 id) 只允许一条。
  // 宿主会把同一插件文件加载两次（两个实例并发跑钩子），单靠 seen 列表的
  // 读-改-写挡不住并发重复，这里从 key 层面根治。
  const id = partial.dedupeKey ? `mem:${sanitizeKey(partial.dedupeKey)}` : makeKey();
  if (partial.dedupeKey) {
    const existing = await sGet(ctx, id);
    if (existing) {
      flog("addEntry 命中确定性 key，跳过", { id });
      return undefined;
    }
  }
  const isFact = partial.kind === FACT_KIND;
  const safeText = redactMemoryText(partial.text || "", opts.redact);
  const safeTitle = redactMemoryText(partial.title || "(无标题)", opts.redact);
  const safeTags = Array.isArray(partial.tags)
    ? partial.tags
        .filter((t) => typeof t === "string" && t.length > 0)
        .slice(0, 12)
        .map((t) => redactMemoryText(t, opts.redact))
    : [];
  // 1.6.0 修复轮 F2：自动捕获 note 二次拒绝宿主注入/goal 续跑提示（captureUserMessages 已先过滤，此处兜底其它自动路径）。
  if (partial.kind !== FACT_KIND && safeTags.some((t) => String(t).toLowerCase() === "auto-capture")) {
    const injReason = hostInjectedReason(safeText);
    if (injReason) {
      flog("自动捕获拒绝：宿主注入文本", { reason: injReason, chars: safeText.length });
      flog("capture.rejected", { reason: injReason, chars: safeText.length, path: "addEntry" });
      return undefined;
    }
  }
  // 1.4.3：项目名（partial 可显式带；否则从 meta:projects 的 path 推导，与 engine 同语义）
  let projName = typeof partial.projectName === "string" ? partial.projectName.slice(0, 80) : "";
  if (!projName && scope === SCOPE_PROJECT) {
    try {
      const meta = (await sGet(ctx, "meta:projects")) || {};
      const item = meta && meta[pid];
      if (item && item.projectName) projName = String(item.projectName).slice(0, 80);
      else if (item && item.path) projName = basename(String(item.path)).slice(0, 80);
    } catch {
      // 项目名推导失败不阻塞写入
    }
  }
  // T304：新工具流水默认隔离（A 层 + tool-log 标签 + 最小审计 TTL）；关闭审计停写。
  const recTs = typeof partial.ts === "number" && Number.isFinite(partial.ts) ? partial.ts : Date.now();
  const toolDefaults = applyToolLogDefaults({ kind: partial.kind || "note", input: partial, tags: safeTags, ts: recTs, opts });
  if (toolDefaults.blocked) {
    flog("addEntry 跳过：工具流水审计已关闭（toolLogEnabled=false）", { kind: partial.kind });
    return undefined;
  }
  // T304 P3-5：addEntry 自动隔离的 tool-log（项目域）同样受每日上限约束（不只 onToolAfter 计数）。
  if ((partial.kind || "note") === "tool" && toolDefaults.layer === TOOL_LAYER && scope === SCOPE_PROJECT) {
    try {
      const tkeys = readRecentKeys(await sGet(ctx, toolLogWindowKey(SCOPE_PROJECT, pid)));
      const trecs: Record<string, unknown>[] = [];
      for (const tk of tkeys) {
        const r = await sGet(ctx, tk);
        if (r && typeof r === "object") trecs.push(r as Record<string, unknown>);
      }
      if (countToolLogToday(trecs as never, { pid, now: Date.now() }) >= toolLogDailyLimit(opts)) {
        flog("addEntry 跳过：tool-log 每日配额已满", { pid, limit: toolLogDailyLimit(opts) });
        return undefined;
      }
    } catch {
      // 配额检查失败不阻塞写入（与 onToolAfter 一致）
    }
  }
  const record = {
    v: 2,
    id,
    // 可选 partial.ts：仅供导入器把原始时间戳带进记录（向后兼容，缺省即 now）。
    ts: recTs,
    sessionID: sessID || (typeof partial.sessionID === "string" ? partial.sessionID : ""),
    projectID: pid,
    scope,
    kind: partial.kind || "note",
    priority: Number.isFinite(Number(partial.priority)) ? Math.max(0, Math.min(9, Math.round(Number(partial.priority)))) : 4,
    ephemeral: toolDefaults.ephemeral,
    expiresAt: toolDefaults.expiresAt,
    title: clamp(safeTitle, MAX_TITLE),
    text: clamp(safeText, MAX_TEXT),
    tags: toolDefaults.tags,
    source: typeof partial.source === "string" ? partial.source : "opencode",
    projectName: projName,
    runtime: { host: "opencode", version: PLUGIN_VERSION },
    agents: Array.isArray(partial.agents)
      ? [...new Set(partial.agents.filter((a) => typeof a === "string"))].slice(0, 20)
      : [],
    // 1.5.13：自动结论来源字段（origin/captureKind）透传并往返保留（CLI/导入/测试可用）。
    ...(partial.origin && typeof partial.origin === "object" && !Array.isArray(partial.origin) ? { origin: partial.origin } : {}),
    ...(typeof partial.captureKind === "string" && partial.captureKind.trim() ? { captureKind: partial.captureKind.trim().slice(0, 40) } : {}),
    ...(toolDefaults.layer ? { layer: toolDefaults.layer } : {}),
    ...(toolDefaults.plainTool ? { plainTool: true } : {}),
  };
  const ok = await sSet(ctx, id, record);
  if (!ok) return undefined;
  // 1.5.12 P0：写入即登记项目目录（与 engine add/addFast 同步）；只写 meta:projects，不改项目目录。
  if (scope === SCOPE_PROJECT) {
    try {
      const curMetaRaw = await sGet(ctx, "meta:projects");
      const curMeta = curMetaRaw && typeof curMetaRaw === "object" && !Array.isArray(curMetaRaw) ? curMetaRaw : {};
      const prev = curMeta[pid] && typeof curMeta[pid] === "object" ? curMeta[pid] : null;
      if (!prev || !prev.path) {
        const ident = projectIdentityOf(ctx);
        const rootPath = (ident && ident.root) || (ctx && ctx.location && ctx.location.directory) || "";
        const nowIso = new Date().toISOString();
        await sSet(ctx, "meta:projects", {
          ...curMeta,
          [pid]: {
            ...(prev || {}),
            path: rootPath,
            projectName: (prev && prev.projectName) || basename(rootPath || "") || pid,
            createdAt: (prev && prev.createdAt) || nowIso,
            updatedAt: nowIso,
          },
        });
      }
    } catch {
      // 登记失败不阻塞写入
    }
  }
  // 评审 P2-11：铁律（P0）必须同步进 meta:rules，否则 OpenCode 内的 memory 工具写入
  // 的铁律永远进不了 system 注入。口径与引擎 isRule 一致。
  const isRuleRec =
    scope !== SCOPE_SESSION &&
    (Number(record.priority) === 0 ||
      (scope === SCOPE_GLOBAL &&
        record.kind === FACT_KIND &&
        safeTags.some((t) => ["iron", "rule", "铁律", "p0"].includes(String(t).toLowerCase()))));
  if (isRuleRec) {
    const prev = await sGet(ctx, META_RULES);
    const list = Array.isArray(prev) ? prev.filter((x) => typeof x === "string" && x !== id) : [];
    await sSet(ctx, META_RULES, [id, ...list].slice(0, 200));
    invalidateIronCache();
  }
  // 1.6.0 修复轮 F1：tool-log 走专用窗口（不进普通 recent/facts、不计入 meta:count）。
  if (isToolLogRecord(record)) {
    await pushToolLogWindow(ctx, id, scope, pid, opts);
  } else {
    await pushScopedRecent(ctx, id, scope, pid, opts, isFact);
  }
    if (!appendToCorpus(record, pid, opts)) invalidateCorpus();
    // P1：新条目异步补向量（运行时未就绪时队列会在后台触发懒加载）
    enqueueEmbed(ctx, id, embedTextForRecord(record));
    flog("已写入记忆", { id, scope, pid, kind: record.kind, title: record.title });
    return record;
  });
}

// ─────────── 一次性导入器（JSONL → 记忆库） ───────────

/** 把日期格式化成 yyyyMMdd-HHmmss（用于 .done 后缀）。 */
function importStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/**
 * 解析 JSONL 文件为待导入条目数组。坏行只记日志、跳过，返回有效项。
 * @param {string} raw 原始文件内容
 */
function parseImportLines(raw) {
  const out = [];
  const lines = String(raw || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    let obj;
    try {
      obj = JSON.parse(s);
    } catch (err) {
      flog("导入：跳过无法解析的行", { line: i + 1, err: String(err) });
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const source = typeof obj.source === "string" ? obj.source.trim() : "";
    if (!source) {
      flog("导入：跳过缺 source 的行（无法幂等）", { line: i + 1 });
      continue;
    }
    out.push({
      kind: IMPORT_KINDS.has(obj.kind) ? obj.kind : "note",
      title: typeof obj.title === "string" ? obj.title : "",
      text: typeof obj.text === "string" ? obj.text : "",
      tags: Array.isArray(obj.tags) ? obj.tags.filter((t) => typeof t === "string") : [],
      ts: typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : 0,
      source,
      project: typeof obj.project === "string" ? obj.project : "",
    });
  }
  return out;
}

/**
 * 检查并执行一次性导入。全程 try/catch，绝不抛给宿主。
 * 幂等：靠 dedupeKey（mem:import_ + source）；重复运行同一文件不产生重复条目。
 */
async function runImportIfPresent(ctx) {
  try {
    if (!hasStore(ctx)) return;
    if (!existsSync(IMPORT_PATH)) return;

    // 原子抢占：rename 成功者才处理，避免两个插件实例并发导入。
    try {
      renameSync(IMPORT_PATH, IMPORT_PROCESSING);
    } catch (err) {
      // 文件不存在或已被另一实例取走
      flog("导入：抢占用例失败（可能已被处理）", String(err));
      return;
    }

    let raw = "";
    try {
      raw = readFileSync(IMPORT_PROCESSING, "utf8");
    } catch (err) {
      flog("导入：读取文件失败", String(err));
      return;
    }

    const parsed = parseImportLines(raw);
    const total = parsed.length;
    if (!total) {
      flog("导入：无有效记录", { total: 0 });
      try {
        renameSync(IMPORT_PROCESSING, `${IMPORT_PATH}.done-${importStamp()}`);
      } catch (err) {
        flog("导入：重命名失败", String(err));
      }
      return;
    }

    // ts 升序 → 最新的留在 meta:recent 窗口内；超出上限只保留最新的一批。
    parsed.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    let candidates = parsed;
    let skippedOld = 0;
    if (parsed.length > IMPORT_MAX) {
      skippedOld = parsed.length - IMPORT_MAX;
      candidates = parsed.slice(parsed.length - IMPORT_MAX);
      flog("导入：超过上限，跳过更旧的", { skippedOld, max: IMPORT_MAX });
    }

    let imported = 0;
    let skipped = 0;
    let failed = 0;
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      try {
        const record = await addEntry(ctx, {
          sessionID: "",
          kind: item.kind,
          title: item.title || firstLine(item.text),
          text: item.text,
          tags: item.tags,
          projectID: item.project || undefined,
          dedupeKey: "import:" + sanitizeKey(item.source),
          ts: item.ts > 0 ? item.ts : undefined,
        });
        if (record) imported++;
        else skipped++; // 确定性 key 已存在 → 幂等跳过
      } catch (err) {
        failed++;
        flog("导入：单条写入异常（已吞掉）", { source: item.source, err: String(err) });
      }
      if ((i + 1) % IMPORT_YIELD_EVERY === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    flog("导入完成", { total, imported, skipped, failed, skippedOld });

    try {
      renameSync(IMPORT_PROCESSING, `${IMPORT_PATH}.done-${importStamp()}`);
      flog("导入：文件已重命名", `${IMPORT_PATH}.done-${importStamp()}`);
    } catch (err) {
      flog("导入：重命名失败", String(err));
    }
  } catch (err) {
    flog("导入异常（已吞掉）", String(err));
  }
}

// ─────────── v1 → v2 分域迁移（一次性、幂等） ───────────

/**
 * 把 0.1.0 的单一全局池迁到「项目域 + 全局域」：
 *   1) 读旧 meta:recent；同时并入已有的 v2 窗口（迁移期间可能有新写入）
 *   2) 两者都空再全量 scan（慢路径）
 *   3) v1 记录按 projectID 推断归属：无主 → 全局并打 legacy 标签
 *   4) 回写 v:2 / scope / projectID，重建分域窗口与分域计数
 *   5) 写 meta:scope:v2 标记；重复执行直接返回
 * 全程 try/catch，绝不阻塞 setup、绝不抛给宿主；失败下次再试。
 */
/**
 * 一次性把宿主 ctx.storage 的旧数据（1.1.0）搬进共享文件库（1.2.0）。
 * 幂等：以 META_FILE_STORE 为标记；失败下次重试。
 */
async function migrateHostToShared(ctx) {
  try {
    const st = sharedStoreOf(ctx);
    if (!st) return;
    if (asNumber(await st.get(META_FILE_STORE)) === 1) return;
    const host = ctx && ctx.storage;
    if (!host || typeof host.get !== "function") {
      await st.set(META_FILE_STORE, 1);
      return;
    }
    const collected = new Map();
    for (const prefix of ["mem:", "vec:", "meta:"]) {
      let after;
      for (let page = 0; page < 40; page++) {
        const options = { prefix, limit: 500 };
        if (after) options.after = after;
        const res = await scanHost(ctx, options);
        const entries = (res && res.entries) || [];
        if (!entries.length) break;
        for (const en of entries) {
          if (en && typeof en["key"] === "string") collected.set(en["key"], en.value);
        }
        if (!res.next) break;
        after = res.next;
      }
    }
    if (!collected.size) {
      await st.set(META_FILE_STORE, 1);
      flog("共享库迁移：宿主存储为空，直接打标记");
      return;
    }
    // 统一项目键：宿主 project.id → 目录哈希（与引擎一致），并改写窗口后缀
    const dirPid = dirPidOf(ctx);
    const rewritten = new Map();
    for (const [k, v] of collected) {
      let nk = k;
      let nv = v;
      const isWindow =
        k.startsWith("meta:recent:p:") ||
        k.startsWith("meta:facts:p:") ||
        k.startsWith("meta:count:p:");
      if (isWindow && dirPid) {
        const cut = k.lastIndexOf(":p:");
        nk = k.slice(0, cut) + ":p:" + dirPid;
      }
      if (k.startsWith("mem:") && v && typeof v === "object" && v.scope !== "global" && dirPid) {
        nv = Object.assign({}, v, { projectID: dirPid });
      }
      rewritten.set(nk, nv);
    }
    await st.transaction(async () => {
      for (const [k, v] of rewritten) await st.set(k, v);
      await st.set(META_FILE_STORE, 1);
    });
    invalidateCorpus();
    flog("宿主存储已迁移到共享库", { keys: rewritten.size, dirPid });
  } catch (err) {
    flog("共享库迁移异常（已吞掉）", String(err));
  }
}

async function migrateV2(ctx) {
  return runExclusive(ctx, async () => {
  try {
    if (!hasStore(ctx)) return;
    if (asNumber(await sGet(ctx, META_SCOPE_V2)) === 1) return;
    const opts = await memoryOptions(ctx);

    const seen = new Set();
    const keys = [];
    const addKey = (k) => {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    };
    for (const k of readRecentKeys(await sGet(ctx, META_RECENT))) addKey(k);
    for (const pair of [
      [SCOPE_PROJECT, projectIDOf(ctx)],
      [SCOPE_GLOBAL, GLOBAL_OWNER],
    ]) {
      for (const wk of [recentKey(pair[0], pair[1]), factsKey(pair[0], pair[1])]) {
        for (const k of readRecentKeys(await sGet(ctx, wk))) addKey(k);
      }
    }
    if (!keys.length) {
      for (const k of await scanAllEntryKeys(ctx)) addKey(k);
    }

    if (!keys.length) {
      await sSet(ctx, META_SCOPE_V2, 1);
      invalidateCorpus();
      flog("迁移：空库，直接标记 v2");
      return;
    }

    // 分桶（旧→新）：`${scope}|${owner}` -> { frag, fact }
    const buckets = new Map();
    const bucketOf = (scope, owner) => {
      const bid = scope + "|" + owner;
      let b = buckets.get(bid);
      if (!b) {
        b = { scope, owner, frag: [], fact: [] };
        buckets.set(bid, b);
      }
      return b;
    };

    let migrated = 0;
    let legacyTagged = 0;
    for (const key of keys) {
      const rec = await sGet(ctx, key);
      if (!rec || typeof rec !== "object" || typeof rec.id !== "string") continue;
      const scope = scopeOfRecord(rec);
      const owner = scope === SCOPE_GLOBAL ? GLOBAL_OWNER : ownerOfRecord(rec);
      let tags = Array.isArray(rec.tags) ? rec.tags.filter((t) => typeof t === "string") : [];
      if (rec.scope !== SCOPE_GLOBAL && rec.scope !== SCOPE_PROJECT && scope === SCOPE_GLOBAL) {
        if (tags.indexOf("legacy") < 0) {
          tags = ["legacy"].concat(tags).slice(0, 12);
          legacyTagged++;
        }
      }
      const updated = Object.assign({}, rec, { v: 2, scope, projectID: owner, tags });
      const ok = await sSet(ctx, key, updated);
      if (!ok) continue;
      const b = bucketOf(scope, owner);
      (rec.kind === FACT_KIND ? b.fact : b.frag).push(key);
      migrated++;
      if (migrated % 200 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }

    for (const b of buckets.values()) {
      const fragTail = b.frag.slice(Math.max(0, b.frag.length - opts.hotWindow));
      const factTail = b.fact.slice(Math.max(0, b.fact.length - opts.factMax));
      await sSet(ctx, recentKey(b.scope, b.owner), fragTail);
      await sSet(ctx, factsKey(b.scope, b.owner), factTail);
      await sSet(ctx, countKey(b.scope, b.owner), fragTail.length + factTail.length);
    }

    await sSet(ctx, META_SCOPE_V2, 1);
    invalidateCorpus();
    flog("v1 到 v2 迁移完成", {
      scanned: keys.length,
      migrated,
      legacyTagged,
      domains: buckets.size,
    });
    // P1：迁移完顺手给存量条目补向量（异步，不阻塞）
    void backfillVectors(ctx);
  } catch (err) {
    flog("迁移异常（已吞掉）", String(err));
  }
  });
}

// ─────────── 向量召回（P1：可选依赖 onnxruntime-node，失败自动退回纯关键词） ───────────

const VEC_PREFIX = "vec:";    // vec:<entry id> -> { v, dim, q: base64(Float32Array), ts }
const VEC_META_KEY = "vec:meta"; // { v, dim, model, count, ready, lastError, ts }
const VEC_ENABLED = true;     // 总开关（宿主进程加载失败时自动降级，无需配置）
const VEC_COS_BASELINE = 0.35; // 实测无关中文文本的余弦地板 ≈0.27，半相关 ≈0.44
const VEC_COS_GAIN = 12;       // 超出基线的余弦放大系数（混合分 = kw + GAIN * max(0, cos-基线)）
const VEC_EMBED_BATCH_YIELD = 16; // 后台索引每嵌多少条让出事件循环

/** 模型目录：相对插件文件解析；解析失败用本机绝对路径兜底；再不行返回空串（退回关键词模式）。 */
const MODEL_DIR_FALLBACK = "";

function resolveModelDir() {
  try {
    const here = fileURLToPath(new URL(".", import.meta.url));
    return join(here, "models", "bge-small-zh-v1.5");
  } catch {
    return MODEL_DIR_FALLBACK;
  }
}

/** BERT 文本清洗 + 中文加空格 + 标点切分 → 基础词序列。 */
function basicTokenize(text) {
  const out = [];
  let word = "";
  const flush = () => {
    if (word) {
      out.push(word);
      word = "";
    }
  };
  for (const ch of String(text || "")) {
    const code = ch.codePointAt(0);
    // 控制字符 / 零宽：丢弃
    if (code === 0 || (code < 0x20 && ch !== "\t" && ch !== "\n" && ch !== "\r") || code === 0x7f) {
      flush();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || code === 0xa0) {
      flush();
      continue;
    }
    // CJK 统一表意 + 扩展区 + 兼容区：按字切（与 BERT handle_chinese_chars 一致）
    const isCJK =
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x20000 && code <= 0x2a6df) ||
      (code >= 0x2a700 && code <= 0x2b73f) ||
      (code >= 0x2b740 && code <= 0x2b81f) ||
      (code >= 0x2b820 && code <= 0x2ceaf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x2f800 && code <= 0x2fa1f);
    if (isCJK) {
      flush();
      out.push(ch);
      continue;
    }
    // 标点：独立成词
    const isPunct =
      (code >= 0x21 && code <= 0x2f) ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7e) ||
      (code >= 0x2000 && code <= 0x206f) ||
      code === 0x3001 || code === 0x3002 || code === 0xff01 || code === 0xff0c ||
      code === 0xff1a || code === 0xff1b || code === 0xff1f || code === 0xff08 ||
      code === 0xff09 || code === 0x201c || code === 0x201d || code === 0x2018 ||
      code === 0x2019 || code === 0x2014 || code === 0x2026;
    if (isPunct) {
      flush();
      out.push(ch);
      continue;
    }
    word += ch;
  }
  flush();
  return out;
}

/** WordPiece 贪心最长匹配。整词 OOV → [UNK]；超长词 → [UNK]。 */
function wordpieceTokenize(word, vocab, maxCharsPerWord, unkToken) {
  if (vocab.has(word)) return [word];
  if (word.length > maxCharsPerWord) return [unkToken];
  const pieces = [];
  let start = 0;
  while (start < word.length) {
    let end = word.length;
    let cur = null;
    while (start < end) {
      const candidate = (start === 0 ? "" : "##") + word.slice(start, end);
      if (vocab.has(candidate)) {
        cur = candidate;
        break;
      }
      end--;
    }
    if (cur === null) return [unkToken];
    pieces.push(cur);
    start = end;
  }
  return pieces;
}

/** 文本 → WordPiece 词序列（含 basic 预处理）。 */
function textToPieces(text, vocab, maxCharsPerWord, unkToken) {
  const pieces = [];
  for (const word of basicTokenize(text)) {
    for (const p of wordpieceTokenize(word, vocab, maxCharsPerWord, unkToken)) {
      pieces.push(p);
    }
  }
  return pieces;
}

/** 词序列 → 定长输入（[CLS] ... [SEP]，截断到 maxLen）。 */
function encodeInput(pieces, vocab, maxLen, specials) {
  const budget = maxLen - 2;
  const body = pieces.slice(0, budget);
  const ids = [specials.cls];
  for (const piece of body) {
    const id = vocab.get(piece);
    ids.push(id === undefined ? specials.unk : id);
  }
  ids.push(specials.sep);
  return {
    inputIds: ids,
    attentionMask: ids.map(() => 1),
    tokenTypeIds: ids.map(() => 0),
  };
}

// ── 向量运行时：懒加载 + globalThis 单例（宿主双实例只加载一份模型） ──

const VEC_RT_KEY = "__olm_ort_" + PLUGIN_ID;
const VEC_RETRY_MS = 60000; // 加载失败后的重试间隔

let vecState = { status: "idle", at: 0, error: "" }; // idle | loading | ready | failed

/** 运行时是否已就绪（不触发加载，只看状态；测试可覆写）。 */
function vecReady() {
  const hooks = globalThis.__olmTestHooks;
  if (hooks && typeof hooks.vecReady === "boolean") return hooks.vecReady;
  const holder = globalThis[VEC_RT_KEY];
  return !!(holder && holder.session);
}

function vecStatusLine() {
  if (!VEC_ENABLED) return "向量 = 关闭";
  if (vecReady()) {
    const h = globalThis[VEC_RT_KEY];
    const dim = h.dim || 0;
    return `向量 = ready（dim=${dim}）`;
  }
  return `向量 = ${vecState.status}${vecState.error ? "（" + vecState.error + "）" : ""}`;
}

/**
 * 懒加载 onnxruntime-node + int8 模型。任何失败都退回纯关键词模式，
 * 60 秒后才允许重试（避免每个请求都反复探测）。
 */
/** onnxruntime 导入：单文件 bundle → ESM 裸导入 → CJS require → 绝对路径，四层兜底。 */
async function importOrtModule() {
  // 0) opencode-cli 是 Bun 编译的单文件：裸包名解析被限制在编译期模块图。
  //    优先加载同目录的 ort-bundle.cjs（已内联 onnxruntime-common），native binding 走真实路径。
  try {
    const here = fileURLToPath(new URL(".", import.meta.url));
    const bundle = join(here, "node_modules", "onnxruntime-node", "dist", "ort-bundle.cjs");
    if (existsSync(bundle)) {
      const mod = await import("node:module");
      const req = mod.createRequire(import.meta.url);
      const out = req(bundle);
      if (out && out.InferenceSession) {
        flog("onnxruntime bundle 加载成功", bundle);
        return out;
      }
    }
  } catch (bundleErr) {
    flog("onnxruntime bundle 加载失败", String(bundleErr).slice(0, 160));
  }
  try {
    return await import("onnxruntime-node");
  } catch (esmErr) {
    // 兜底 1：CJS require（裸名）
    try {
      const mod = await import("node:module");
      const req = mod.createRequire(import.meta.url);
      return req("onnxruntime-node");
    } catch (cjsErr) {
      flog("onnxruntime CJS 兜底失败", String(cjsErr).slice(0, 160));
    }
    // 兜底 2：node_modules 绝对路径直连入口文件（绕开宿主对裸名的解析/缓存）
    try {
      const here = fileURLToPath(new URL(".", import.meta.url));
      const pkgDir = join(here, "node_modules", "onnxruntime-node");
      let entry = join(pkgDir, "dist", "index.js");
      try {
        const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
        if (pkgJson && typeof pkgJson.main === "string" && pkgJson.main) {
          entry = join(pkgDir, pkgJson.main);
        }
      } catch {
        // 没有 package.json 就用默认入口
      }
      const mod = await import("node:module");
      const req = mod.createRequire(import.meta.url);
      return req(entry);
    } catch (absErr) {
      flog("onnxruntime 绝对路径兜底也失败", String(absErr).slice(0, 160));
      throw esmErr;
    }
  }
}

async function loadVecRuntime() {
  if (!VEC_ENABLED) return null;
  const g = globalThis;
  const holder = g[VEC_RT_KEY];
  if (holder && holder.session) {
    vecState = { status: "ready", at: Date.now(), error: "" };
    return holder.session;
  }
  if (holder && holder.promise) {
    try {
      const s = await holder.promise;
      if (s) vecState = { status: "ready", at: Date.now(), error: "" };
      return s || null;
    } catch {
      return null;
    }
  }
  if (vecState.status === "failed" && Date.now() - vecState.at < VEC_RETRY_MS) return null;

  const dir = resolveModelDir();
  const modelPath = dir ? join(dir, "onnx", "model_quantized.onnx") : "";
  const wordpiecePath = dir ? join(dir, "wordpiece.json") : "";
  if (!modelPath || !existsSync(modelPath) || !existsSync(wordpiecePath)) {
    vecState = { status: "failed", at: Date.now(), error: "模型文件缺失" };
    flog("向量：模型文件缺失，退回关键词模式", { dir });
    return null;
  }

  vecState = { status: "loading", at: Date.now(), error: "" };
  const fresh = {
    promise: (async () => {
      const ortModule = await importOrtModule();
      const session = await ortModule.InferenceSession.create(modelPath, {
        graphOptimizationLevel: "all",
      });
      return { session, ort: ortModule };
    })()
      .then((loaded) => {
        const h = g[VEC_RT_KEY];
        if (h) {
          h.session = loaded.session;
          h.ort = loaded.ort;
          h.dim = 512;
        }
        vecState = { status: "ready", at: Date.now(), error: "" };
        flog("向量运行时就绪", { model: modelPath });
        return loaded.session;
      })
      .catch((err) => {
        vecState = { status: "failed", at: Date.now(), error: String(err).slice(0, 160) };
        // 清掉占位 holder：失败后 60 秒才允许重试（见 VEC_RETRY_MS）
        if (g[VEC_RT_KEY] === fresh) g[VEC_RT_KEY] = null;
        flog("向量运行时加载失败（退回关键词模式）", String(err).slice(0, 200));
        return null;
      }),
    session: null,
    ort: null,
    dim: 512,
  };
  g[VEC_RT_KEY] = fresh;
  try {
    return await fresh.promise;
  } catch {
    return null;
  }
}

/** 词表（进程内缓存一次）。 */
let vocabBox = null;
async function loadVocabBox() {
  if (vocabBox) return vocabBox;
  const dir = resolveModelDir();
  const raw = readFileSync(join(dir, "wordpiece.json"), "utf8");
  const parsed = JSON.parse(raw);
  const vocab = new Map(Object.entries((parsed.model && parsed.model.vocab) || {}));
  vocabBox = {
    vocab,
    specials: {
      cls: vocab.get("[CLS]") === undefined ? 101 : vocab.get("[CLS]"),
      sep: vocab.get("[SEP]") === undefined ? 102 : vocab.get("[SEP]"),
      unk: vocab.get("[UNK]") === undefined ? 100 : vocab.get("[UNK]"),
      pad: vocab.get("[PAD]") === undefined ? 0 : vocab.get("[PAD]"),
    },
    maxCharsPerWord:
      parsed.model && typeof parsed.model.max_input_chars_per_word === "number"
        ? parsed.model.max_input_chars_per_word
        : 100,
    maxLen: 512,
  };
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    if (typeof cfg.max_position_embeddings === "number") vocabBox.maxLen = cfg.max_position_embeddings;
    if (typeof cfg.hidden_size === "number") vocabBox.dim = cfg.hidden_size;
  } catch {
    // config 缺失就用默认
  }
  return vocabBox;
}

/** 文本 → 512 维归一化向量（CLS 池化）。失败返回 null。 */
async function embedText(text) {
  const hooks = globalThis.__olmTestHooks;
  if (hooks && hooks.fakeEmbedder) {
    try {
      return hooks.fakeEmbedder(String(text || ""));
    } catch {
      return null;
    }
  }
  try {
    const session = await loadVecRuntime();
    if (!session) return null;
    const box = await loadVocabBox();
    const pieces = textToPieces(text, box.vocab, box.maxCharsPerWord, "[UNK]");
    const enc = encodeInput(pieces, box.vocab, box.maxLen, box.specials);
    const holder = globalThis[VEC_RT_KEY];
    if (!holder || !holder.session || !holder.ort) return null;
    return runSession(holder.ort, holder.session, enc, box.dim || 512);
  } catch (err) {
    flog("嵌入失败（已吞掉）", String(err).slice(0, 160));
    return null;
  }
}

async function runSession(ort, session, enc, dim) {
  const toI64 = (arr) => BigInt64Array.from(arr.map((n) => BigInt(n)));
  const feeds = {
    input_ids: new ort.Tensor("int64", toI64(enc.inputIds), [1, enc.inputIds.length]),
    attention_mask: new ort.Tensor("int64", toI64(enc.attentionMask), [1, enc.attentionMask.length]),
    token_type_ids: new ort.Tensor("int64", toI64(enc.tokenTypeIds), [1, enc.tokenTypeIds.length]),
  };
  const out = await session.run(feeds);
  const hidden = out["last_hidden_state"] || out[Object.keys(out)[0]];
  if (!hidden || !hidden.dims || hidden.dims.length !== 3) return null;
  const hid = hidden.dims[2] || dim;
  const vec = new Float32Array(hid);
  for (let i = 0; i < hid; i++) vec[i] = hidden.data[i]; // CLS = 第 0 个 token
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < hid; i++) vec[i] /= norm;
  return vec;
}

/** Float32Array ↔ base64（storage 里只存字符串，序列化安全）。 */
function f32ToB64(vec) {
  try {
    return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64");
  } catch {
    return "";
  }
}
function b64ToF32(q, dim) {
  try {
    const buf = Buffer.from(String(q || ""), "base64");
    if (buf.length < 4) return null;
    const n = Math.min(dim || Math.floor(buf.length / 4), Math.floor(buf.length / 4));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = buf.readFloatLE(i * 4);
    return out;
  } catch {
    return null;
  }
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // 两侧都已 L2 归一化，点积即余弦
}

async function saveVec(ctx, entryId, vec) {
  if (!vec || !vec.length) return;
  const existing = await sGet(ctx, VEC_PREFIX + entryId);
  const ok = await sSet(ctx, VEC_PREFIX + entryId, {
    v: 1,
    dim: vec.length,
    q: f32ToB64(vec),
    ts: Date.now(),
  });
  if (ok && !existing) {
    // 只在首次落向量时计数，重复嵌入（补索引竞态）不重复计
    const meta = (await sGet(ctx, VEC_META_KEY)) || { v: 1, dim: vec.length, model: "bge-small-zh-v1.5" };
    meta.count = asNumber(meta.count) + 1;
    meta.ready = true;
    meta.ts = Date.now();
    await sSet(ctx, VEC_META_KEY, meta);
  }
}

/** 条目 → 参与嵌入的文本（标题 + 正文）。 */
function embedTextForRecord(rec) {
  return `${rec && rec.title ? rec.title : ""}\n${rec && rec.text ? rec.text : ""}`.trim();
}

// ── 后台嵌入队列：逐条嵌，按批让出事件循环，绝不阻塞请求 ──

const embedQueue = [];
const embedPending = new Set(); // 在队列里尚未处理完的条目 id（防补索引与写入竞态重复嵌）
let pumpPromise = null;

function enqueueEmbed(ctx, entryId, text) {
  if (!VEC_ENABLED || !entryId) return;
  if (embedPending.has(entryId)) return;
  embedPending.add(entryId);
  embedQueue.push({ ctx, entryId, text: String(text || "").slice(0, 4000) });
  if (embedQueue.length > 500) {
    const dropped = embedQueue.splice(0, embedQueue.length - 500);
    for (const d of dropped) embedPending.delete(d.entryId);
  }
  void pumpEmbedQueue();
}

/** 泵是单例 promise：并发调用共享同一次排水，await 即可等到队列排空。 */
function pumpEmbedQueue() {
  if (pumpPromise) return pumpPromise;
  pumpPromise = (async () => {
    try {
      while (embedQueue.length) {
        const job = embedQueue.shift();
        try {
          const vec = await embedText(job.text);
          if (vec) await saveVec(job.ctx, job.entryId, vec);
        } catch (err) {
          flog("队列嵌入失败（已吞掉）", job.entryId, String(err).slice(0, 120));
        }
        embedPending.delete(job.entryId);
        if (embedQueue.length % VEC_EMBED_BATCH_YIELD === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    } finally {
      pumpPromise = null;
    }
  })();
  return pumpPromise;
}

/** 给存量条目补向量（只补当前可见域：本项目 + 全局）。 */
async function backfillVectors(ctx) {
  try {
    if (!VEC_ENABLED || !hasStore(ctx)) return;
    const rt = await loadVecRuntime();
    if (!rt) return;
    const records = await loadRecentRecords(ctx, "");
    let missing = 0;
    for (const rec of records) {
      if (!rec || typeof rec.id !== "string") continue;
      const existing = await sGet(ctx, VEC_PREFIX + rec.id);
      if (existing) continue;
      enqueueEmbed(ctx, rec.id, embedTextForRecord(rec));
      missing++;
    }
    if (missing) flog("向量补索引", { missing, total: records.length });
  } catch (err) {
    flog("补索引异常（已吞掉）", String(err));
  }
}

/** 查询向量 + 候选余弦混合打分。runtime 未就绪返回 null（退回关键词分）。 */
async function hybridRescore(ctx, query, records, baseScores, opts) {
  try {
    if (!vecReady()) return null;
    const qvec = await embedText(String(query || "").slice(0, 1000));
    if (!qvec) return null;
    const out = [];
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      let cos = 0;
      const vrec = await sGet(ctx, VEC_PREFIX + rec.id);
      if (vrec && typeof vrec.q === "string") {
        const v = b64ToF32(vrec.q, vrec.dim);
        if (v) cos = cosine(qvec, v);
      }
      const base = baseScores && baseScores[i] ? baseScores[i] : 0;
      out.push({
        record: rec,
        score: base + VEC_COS_GAIN * Math.max(0, cos - VEC_COS_BASELINE),
        cos,
      });
    }
    void opts;
    return out;
  } catch (err) {
    flog("混合打分失败（已吞掉）", String(err));
    return null;
  }
}

/** 去重：命中返回 true；未命中则登记并返回 false。 */
/**
 * 进程内前置挡板：同一实例里并发触发（同一 messageID / callID / 同一段用户文本）
 * 时，存储去重是「读-改-写」，两个并发调用会同时看到"未见过"从而双双入库。
 * 这个 Map 在 await 之前就落记，挡住这种竞态；跨实例的重复仍靠 storage 兜底。
 */
const marksInFlight = new Map();
const MARK_TTL_MS = 10 * 60 * 1000;

function markSeenInProcess(key, value, now) {
  const mark = `${key}::${value}`;
  const prev = marksInFlight.get(mark);
  if (prev !== undefined && now - prev < MARK_TTL_MS) return true;
  marksInFlight.set(mark, now);
  if (marksInFlight.size > 800) {
    for (const [k, t] of marksInFlight) {
      if (now - t > MARK_TTL_MS) marksInFlight.delete(k);
    }
  }
  return false;
}

async function seenRecently(ctx, key, value) {
  if (!value) return false;
  const now = Date.now();
  if (markSeenInProcess(key, value, now)) return true;
  if (!hasStore(ctx)) return false;
  const list = readSeen(await sGet(ctx, key));
  if (list.indexOf(value) >= 0) return true;
  list.push(value);
  const trimmed = list.length > SEEN_KEEP ? list.slice(list.length - SEEN_KEEP) : list;
  await sSet(ctx, key, trimmed);
  return false;
}

function readSeen(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x) => typeof x === "string");
}

// ─────────────────────────────── 分词 / 打分 ───────────────────────────────

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "you", "are", "was", "not", "but",
  "can", "all", "get", "has", "had", "how", "its", "our", "out", "use", "who",
  "why", "let", "put", "try", "one", "two", "new", "old", "see", "say", "way",
  "may", "any", "now", "yes", "its", "into", "from", "about", "would", "could",
  "should", "there", "their", "them", "then", "than", "when", "what", "which",
  "你的", "我们", "这个", "那个", "什么", "怎么", "可以", "一下", "就是", "不是",
  "还有", "然后", "如果", "因为", "所以", "但是", "以及", "需要", "一个", "已经",
]);

function isWordChar(code) {
  if (code >= 48 && code <= 57) return true; // 0-9
  if (code >= 65 && code <= 90) return true; // A-Z
  if (code >= 97 && code <= 122) return true; // a-z
  if (code === 95 || code === 45) return true; // _ -
  if (code >= 0x4e00 && code <= 0x9fff) return true; // CJK 统一汉字
  if (code >= 0x3040 && code <= 0x30ff) return true; // 日文假名
  if (code >= 0xac00 && code <= 0xd7af) return true; // 谚文
  return false;
}

function isCJK(code) {
  return code >= 0x4e00 && code <= 0x9fff;
}

/** 零依赖关键词抽取：ASCII/CJK 词 + CJK 二元组。 */
function tokenize(text) {
  const runs = [];
  let run = "";
  const raw = String(text || "");
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (isWordChar(code)) run += ch;
    else if (run) {
      runs.push(run);
      run = "";
    }
  }
  if (run) runs.push(run);

  const seen = new Set();
  const out = [];
  const push = (t, minLen = MIN_TOKEN_LEN) => {
    if (!t || t.length < minLen) return;
    if (STOPWORDS.has(t)) return;
    if (seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };

  // 1.4.4 评审修复（P1-4）：英文/数字词优先入列；中文二元组不再截断在前 13 字，
  // 长段落按比例均匀取样，整句主题都能命中。
  for (const r of runs) {
    if (!isCJK(r.codePointAt(0))) push(r.toLowerCase());
  }
  const cjkRuns = runs.filter((r) => isCJK(r.codePointAt(0)));
  const bigramTotal = cjkRuns.reduce((n, r) => n + Math.max(0, r.length - 1), 0);
  // CJK：单字也收（用户可能只回一个字，如"动"/"改"），双字以上再补二元组。
  for (const r of cjkRuns) {
    if (r.length === 1) {
      push(r, 1);
      continue;
    }
    const keys = r.length - 1;
    const slots = bigramTotal <= MAX_CJK_TOKENS
      ? keys
      : Math.max(1, Math.floor((keys * MAX_CJK_TOKENS) / bigramTotal));
    const step = keys / slots;
    for (let j = 0; j < slots; j++) {
      const i = Math.min(keys - 1, Math.floor(j * step));
      push(r.slice(i, i + 2), 1);
    }
  }

  return out.slice(0, MAX_TOKENS);
}

function scoreEntry(record, tokens, now, opts) {
  if (!record || typeof record !== "object") return 0;
  const tags = (Array.isArray(record.tags) ? record.tags.join(" ") : "").toLowerCase();
  const title = String(record.title || "").toLowerCase();
  const body = String(record.text || "").toLowerCase();
  let tagHits = 0;
  let titleHits = 0;
  let bodyHits = 0;
  for (const token of tokens) {
    if (tags && tags.indexOf(token) >= 0) tagHits++;
    if (title && title.indexOf(token) >= 0) titleHits++;
    if (body && body.indexOf(token) >= 0) bodyHits++;
  }
  if (tagHits + titleHits + bodyHits <= 0) return 0;
  // 1.4.4 评审修复（P1-5）：正文命中按长度归一，长日志不再天然霸榜。
  const bodyWeight = 1 / Math.sqrt(1 + body.length / 800);
  let score = tagHits * 4 + titleHits * 3 + bodyHits * bodyWeight;
  // 用户消息/手写笔记/稳定事实的长期价值高于工具日志，给基础权重加成，
  // 避免窗口被 shell / edit 噪音挤满。
  if (record.kind === "user") score += 3;
  else if (record.kind === "note") score += 2;
  else if (record.kind === FACT_KIND) score += 3;
  // 自动捕获的流水（ephemeral）与 P5–P6 低优先条目降权，避免挤掉真事实。
  if (record.ephemeral === true) score *= 0.6;
  const prio = record.priority === undefined ? 4 : Number(record.priority);
  if (Number.isFinite(prio) && prio >= 5) score *= Math.pow(0.75, Math.min(4, prio - 4));
  // 1.5.12 B 方案：取消轮次闸后，P1–P4 每轮都有资格参与按需相关性打分；
  // 优先级只作排序加权（P1 1.25 / P2 1.15 / P3 1.08 / P4 1.0），不改变资格。
  if (Number.isFinite(prio) && prio >= 1 && prio <= 4) score *= priorityScoreFactor(prio);
  // 全局条目在任意项目都可见，权重略降，让本项目的记忆优先
  if (scopeOfRecord(record) === SCOPE_GLOBAL) {
    score *= opts && typeof opts.globalWeight === "number" ? opts.globalWeight : 0.85;
  }
  const ts = typeof record.ts === "number" ? record.ts : now;
  const ageDays = Math.max(0, (now - ts) / 86400000);
  // 事实层不参与时间衰减
  if (record.kind === FACT_KIND) return score;
  const hl = opts && typeof opts.halfLifeDays === "number" ? opts.halfLifeDays : HALF_LIFE_DAYS;
  return score / (1 + ageDays / hl);
}

/** 从任意 message 对象里取出可读文本（兼容 string / parts 数组 / 嵌套 payload）。 */
function textOfMessage(message) {
  if (!message || typeof message !== "object") return "";
  const holders = [message, message.payload, message.message];
  for (const holder of holders) {
    if (!holder || typeof holder !== "object") continue;
    for (const key of ["content", "parts", "text"]) {
      const value = holder[key];
      if (typeof value === "string" && value.trim()) return value;
      if (Array.isArray(value)) {
        const parts = [];
        for (const part of value) {
          if (typeof part === "string") parts.push(part);
          else if (part && typeof part.text === "string") parts.push(part.text);
        }
        if (parts.length) return parts.join("\n");
      }
      if (
        value &&
        typeof value === "object" &&
        typeof value.text === "string" &&
        value.text.trim()
      ) {
        return value.text;
      }
    }
  }
  return "";
}

function roleOfMessage(message) {
  if (!message || typeof message !== "object") return "";
  return String(message.role ?? message.type ?? message.payload?.role ?? "");
}

/**
 * 把文本追加到一条消息的末尾（兼容 content / parts / text / payload / message 五种结构）。
 * 目的：注入放在 messages 末尾，system 与历史保持稳定，KV 前缀可复用。
 */
function appendTextToMessage(message, text) {  if (!message || typeof message !== "object") return false;
  const holders = [message, message.payload, message.message];
  for (const holder of holders) {
    if (!holder || typeof holder !== "object") continue;
    for (const field of ["content", "parts"]) {
      const value = holder[field];
      if (typeof value === "string") {
        holder[field] = value + text;
        return true;
      }
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) {
          const part = value[i];
          if (typeof part === "string") {
            value[i] = part + text;
            return true;
          }
          if (part && typeof part === "object" && typeof part.text === "string") {
            part.text += text;
            return true;
          }
        }
        value.push({ type: "text", text });
        return true;
      }
      if (value && typeof value === "object" && typeof value.text === "string") {
        value.text += text;
        return true;
      }
    }
    if (typeof holder.text === "string") {
      holder.text += text;
      return true;
    }
  }
  return false;
}

/**
 * 1.4.7：剥掉消息里的旧注入块（从标记起到消息末尾）。
 * 用于注入槽位复用：每轮替换同一位置的块，不新增消息、不移动消息边界，
 * 避免长上下文下消息序列变化导致的整体重算。
 */
function stripInjectedBlock(message, tag) {
  if (!message || typeof message !== "object") return false;
  const holders = [message, message.payload, message.message];
  for (const holder of holders) {
    if (!holder || typeof holder !== "object") continue;
    for (const field of ["content", "parts"]) {
      const value = holder[field];
      if (typeof value === "string") {
        const at = value.indexOf(tag);
        if (at >= 0) holder[field] = value.slice(0, at).trimEnd();
        return true;
      }
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) {
          const part = value[i];
          if (typeof part === "string") {
            const at = part.indexOf(tag);
            if (at >= 0) value[i] = part.slice(0, at).trimEnd();
          } else if (part && typeof part.text === "string") {
            const at = part.text.indexOf(tag);
            if (at >= 0) part.text = part.text.slice(0, at).trimEnd();
          }
        }
        return true;
      }
      if (value && typeof value === "object" && typeof value.text === "string") {
        const at = value.text.indexOf(tag);
        if (at >= 0) value.text = value.text.slice(0, at).trimEnd();
        return true;
      }
    }
    if (typeof holder.text === "string") {
      const at = holder.text.indexOf(tag);
      if (at >= 0) holder.text = holder.text.slice(0, at).trimEnd();
      return true;
    }
  }
  return false;
}

/** 1.4.4：把 P0 指令前置到当前用户消息开头（不改 system / 历史前缀；只改本轮新消息）。 */
function prependTextToMessage(message, text) {  if (!message || typeof message !== "object") return false;
  const holders = [message, message.payload, message.message];
  for (const holder of holders) {
    if (!holder || typeof holder !== "object") continue;
    for (const field of ["content", "parts"]) {
      const value = holder[field];
      if (typeof value === "string") {
        holder[field] = text + value;
        return true;
      }
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const part = value[i];
          if (typeof part === "string") {
            value[i] = text + part;
            return true;
          }
          if (part && typeof part === "object" && typeof part.text === "string") {
            part.text = text + part.text;
            return true;
          }
        }
        value.unshift({ type: "text", text });
        return true;
      }
      if (value && typeof value === "object" && typeof value.text === "string") {
        value.text = text + value.text;
        return true;
      }
    }
    if (typeof holder.text === "string") {
      holder.text = text + holder.text;
      return true;
    }
  }
  return false;
}

/**
 * 取最后一条用户消息的文本。
 * 返回 { text, how }：how 供调试定位宿主真实的 message 形状 —— v2 文档未写明
 * SessionContext.messages 的具体结构，实测未必是朴素的 { role, content }。
 */
function trailingUserText(messages) {
  if (!Array.isArray(messages) || !messages.length) return { text: "", how: "no-messages" };
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (roleOfMessage(message) !== "user") continue;
    const text = textOfMessage(message);
    if (text.trim()) return { text, how: `user@${i}` };
    return { text: "", how: `user@${i}-empty` };
  }
  return { text: "", how: `no-user-role(len=${messages.length})` };
}

/** 收集最近的若干条用户消息文本（新→旧），用于 query 与兜底捕获。 */
function collectUserTexts(messages, limit = 5) {
  const out = [];
  if (!Array.isArray(messages)) return out;
  for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) {
    const message = messages[i];
    if (roleOfMessage(message) !== "user") continue;
    const text = textOfMessage(message).trim();
    if (!text) continue;
    if (looksLikeInjection(text)) continue; // 宿主机注入的说明块，不是用户说的话
    out.push(text);
  }
  return out;
}

/**
 * 判断一段 user-role 文本是否是宿主机注入的说明块（AGENTS.md 前导、system-reminder、
 * 可用 skills 清单…）。这类文本若当成"用户消息"参与关键词与记忆，会污染检索。
 */
function looksLikeInjection(text) {
  // 1.6.0 修复轮 F2：共享注入判定（覆盖 goal 续跑/中段 untrusted_objective 等全文特征）。
  if (isHostInjectedTextShared(text)) return true;
  const head = String(text || "").slice(0, 300);
  return (
    /^Instructions from:/i.test(head) ||
    /<system-reminder>/i.test(head) ||
    /<available_skills>/i.test(head) ||
    /^#\s*Code Mode/i.test(head) ||
    /^<conversation-checkpoint>/i.test(head) ||
    /^Raw Memories/i.test(head) ||
    /^User Memory Profile/i.test(head) ||
    />\s*Last updated:/i.test(head) ||
    />\s*Version:\s*\d+/i.test(head) ||
    /No raw memories yet/i.test(head) ||
    /RAW_JSON(_END)?/.test(head) ||
    /"updatedAt"\s*:/.test(head) ||
    // 评审 P2-7：本插件自己的注入块不能被兜底捕获回写（自我吞噬）。
    /^\[agent-memory-p0-rules\]/i.test(head) ||
    /^铁律（P0/.test(head) ||
    /^<<auto-conclusion-handoff>>/i.test(head) ||
    /^以下是与本轮相关的历史记忆/.test(head)
  );
}

/**
 * 1.4.7：宿主注入块不是用户话语，不能落库——目标提示、工具包装、记忆块本身
 * 被自动捕获后会再经蒸馏升级回注入池，形成「注入内容被再捕获」的自我增殖。
 */
function isHostInjectedText(text) {
  // 1.6.0 修复轮 F2：单一共享判定（engine/auto-capture-policy.mjs），不再维护第二套开头正则。
  return isHostInjectedTextShared(text);
}

/** 空文本 / 宿主摘要 / 系统提醒 / 测试探针：不参与召回（占预算且几乎无复用价值）。 */
function isNoiseRecord(record) {
  const text = String((record && record.text) || "").trim();
  if (!text) return true;
  // 用户原话/工具流水对"下一轮提示"价值低、体积大：只在 memory 工具里可查，不自动注入
  if (record && (record.kind === "tool" || record.kind === "user")) return true;
  // 测试/验收探针不是用户知识：禁止进入自动注入，避免 5 条重复烧 token。
  if (/ZEBRA-\d{3,}|HOOK 验证码是|MCP 冒烟|PITEST|cache-probe|继续，只回复 OK|只回复 OK [0-9a-f]{16,}/i.test(text)) return true;
  // 旧插件版本路径/版本号属于过期操作说明，自动注入会误导；历史记录仍可在 memory search 中查到。
  if (/agent-local-memory-1\.\d+\.\d+|agent-memory-1\.\d+\.\d+|local-memory\s+v?1\.\d+\.\d+/i.test(text)) return true;
  const tags = Array.isArray(record && record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
  if (tags.some((t) => t === "pitest" || t === "test" || t === "smoke" || t === "cache-probe")) return true;
  return looksLikeInjection(text);
}

/** 归一化后的"头 80 字"（去空白与标点），用于识别同内容条目与当前上下文里的原话。 */
function headKeyOf(text) {
  // 1.4.7：跨层去重要能识别「fact 与蒸馏 note 同内容」；只去空白不够，
  // 标点/分隔符差异会让同一段文本被当成两条、各占一个注入名额。
  const norm = String(text || "").replace(/[\s\p{P}\p{S}]+/gu, "").slice(0, 80);
  return norm.length >= 8 ? norm : "";
}

/** 1.4.7：跨层同内容判定。前缀差异（如 fact 带「个人背景」标题行）也要识别，
 * 否则同内容的 fact 与蒸馏 note 会各占一个注入名额。 */
function isDuplicateText(key, seen) {
  if (!key) return false;
  if (seen.has(key)) return true;
  for (const prev of seen) {
    if (prev.length < 16 || key.length < 16) continue;
    if (prev.includes(key.slice(0, 16)) || key.includes(prev.slice(0, 16))) return true;
  }
  return false;
}

/**
 * 只对 kind=user 生效：本会话刚说过的话已经在 messages 里，再注入一遍纯属浪费。
 * note/fact 是跨会话沉淀，不参与这个判断。
 */
function isAlreadyInContext(record, userTexts) {
  if (!record || record.kind !== "user") return false;
  const head = headKeyOf(record.text || record.title);
  if (head.length < 8) return false;
  return (userTexts || []).some((text) => {
    const current = headKeyOf(text);
    return current.length >= 8 && (current.includes(head) || head.includes(current));
  });
}

/** 便宜的 djb2 字符串 hash（仅用于去重标记，不做安全用途）。 */
function shortHash(input) {
  let h = 5381;
  const s = String(input || "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.codePointAt(i)) | 0;
  return (h >>> 0).toString(16);
}

/**
 * 兜底捕获用户消息：本前端不触发 session.prompt 钩子（实测 0 次），
 * 因此在本钩子里把最近的用户文本落库，按 sessionID + 文本 hash 去重。
 */
async function captureUserMessages(ctx, sessionID, texts) {
  try {
    if (!texts.length || !hasStore(ctx)) return;
    const opts = await memoryOptions(ctx);
    const mode = opts.autoCapture || "off";
    if (mode === "off") return;
    for (const rawText of texts.slice(0, 2)) {
      // 1.5.13：捕获前剥离 handoff 标记段（用户消息可能含注入块）。
      const text = stripConclHandoffMarkers(rawText);
      if (!text || !text.trim()) continue;
      // 1.4.7：宿主注入块不是用户话语，禁止落库（否则蒸馏后会回灌注入池）。
      if (isHostInjectedText(text)) continue;
      if (mode === "prompt" && compactLength(text) < MIN_PROMPT_CHARS) continue;
      const mark = `${sessionID}:${shortHash(text)}`;
      if (await seenRecently(ctx, SEEN_PROMPT_PREFIX + sessionID, mark)) continue;
      // 1.5.12 P0 第二批：每项目每日自动捕获上限（默认 30），超限停止并记录日志。
      try {
        const qPid = projectIDOf(ctx);
        const recent = await loadRecentRecords(ctx, "");
        if (countAutoCaptureToday(recent, { pid: qPid, now: Date.now() }) >= autoCaptureDailyLimit(opts)) {
          flog("prompt 捕获跳过（每日配额已满）", { pid: qPid, limit: autoCaptureDailyLimit(opts) });
          continue;
        }
      } catch {}
      const captureTags = [...tokenize(text).slice(0, 6), "auto-capture"];
      const ttlDays = autoCaptureTtlDays(opts);
      const expiresAt = Date.now() + ttlDays * 86400000;
      const gate = checkAutoCapture({
        text,
        kind: "note",
        priority: 4,
        scope: "project",
        ephemeral: true,
        maxTtlDays: ttlDays,
        expiresAt,
        tags: captureTags,
      });
      if (!gate.ok) continue;
      const captured = await addEntry(ctx, {
        sessionID,
        kind: "note",
        priority: 4,
        ephemeral: true,
        expiresAt,
        tags: captureTags,
        dedupeKey: `u:${sessionID}:${shortHash(text)}`,
        title: firstLine(text),
        text,
      });
      if (captured && activeDataDir) {
        const ident = projectIdentityOf(ctx);
        maybeAutoDistill(activeDataDir, (ident && ident.root) || (ctx && ctx.location && ctx.location.directory) || "");
      }
    }
  } catch (err) {
    flog("captureUserMessages 异常（已吞掉）", String(err));
  }
}

/** 标题的"正文部分"：去掉 clamp 后缀与 fact 的 `<id> · ` 前缀，用于和正文比对去重。 */
function titleCoreOf(title) {
  let text = clamp(title || "", MAX_TITLE).replace(/\s+/g, " ").trim();
  text = text.replace(/…\[已截断\]$/, "").trim();
  const sep = text.indexOf(" · ");
  if (sep > 0 && sep <= 64) text = text.slice(sep + 3).trim();
  return text;
}

// ─────────────────────── 重复动作 → skill 建议 ───────────────────────

function normHabit(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[0-9a-f]{8,}/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 1.4.6：自动捕获从 1.4.4 起写 note（7 天过期），重复诉求提示仍要把这类条目当用户诉求统计，
 * 否则 `suggestRepeats` 对自动捕获完全失效。
 */
function isUserAsk(record) {
  if (!record || typeof record !== "object") return false;
  if (record.kind === "user") return true;
  if (record.kind !== "note" || !Array.isArray(record.tags)) return false;
  return record.tags.some((t) => String(t).toLowerCase() === "auto-capture");
}

/**
 * 工具条目只看入参（`调用:` 段），不含结果；用户消息去掉宿主机注入块。
 * 返回空串表示不参与统计。
 */
function habitSignatureOf(record) {
  const raw = String((record && record.text) || "");
  if (!record || typeof record !== "object") return "";
  if (record.kind === "tool") {
    const sig = normHabit(raw.split(/\n结果[:：]/)[0]);
    return sig.length >= 12 ? sig.slice(0, 120) : "";
  }
  if (isUserAsk(record)) {
    if (looksLikeInjection(raw)) return "";
    const sig = normHabit(raw);
    return sig.length >= 12 ? sig.slice(0, 100) : "";
  }
  return "";
}

function habitLabelOf(record) {
  const raw = String((record && record.text) || "");
  if (record && record.kind === "tool") {
    const tool = Array.isArray(record.tags) && record.tags[0] ? record.tags[0] : "tool";
    const input = raw
      .split(/\n结果[:：]/)[0]
      .replace(/^调用[:：]\s*/, "")
      .replace(/\s+/g, " ");
    return tool + ": " + input.slice(0, 60);
  }
  return raw.replace(/\s+/g, " ").trim().slice(0, 60);
}

/**
 * 从当前语料里找重复动作：
 * - 工具：同一工具 + 同一入参（结果不参与）≥ min 次；
 * - 用户：换一种说法也算同一诉求（token 包含度 ≥ 0.55，且至少共享 2 个词）。
 */
function collectHabits(records, opts) {
  const min = Math.max(2, Number(opts && opts.habitMin) || HABIT_MIN);
  const groups = new Map();
  const userClusters = [];
  for (const record of records || []) {
    if (!record || (record.kind !== "tool" && !isUserAsk(record))) continue;
    const sig = habitSignatureOf(record);
    if (!sig) continue;
    const ts = typeof record.ts === "number" ? record.ts : 0;
    if (record.kind === "tool") {
      if (!groups.has(sig)) {
        groups.set(sig, { signature: "t:" + sig, label: habitLabelOf(record), count: 0, lastTs: 0 });
      }
      const g = groups.get(sig);
      g.count++;
      if (ts > g.lastTs) g.lastTs = ts;
      continue;
    }
    if (userClusters.length >= HABIT_USER_SCAN) continue;
    const tokens = new Set(tokenize(sig));
    if (tokens.size < 2) continue;
    let hit = null;
    for (const c of userClusters) {
      let shared = 0;
      for (const t of tokens) if (c.tokens.has(t)) shared++;
      if (shared < 2) continue;
      const score = shared / Math.min(tokens.size, c.tokens.size);
      if (score >= HABIT_USER_JACCARD) {
        hit = c;
        break;
      }
    }
    if (hit) {
      hit.count++;
      if (ts > hit.lastTs) hit.lastTs = ts;
      for (const t of tokens) hit.tokens.add(t);
    } else {
      userClusters.push({
        signature: "u:" + sig,
        label: habitLabelOf(record),
        count: 1,
        lastTs: ts,
        tokens,
      });
    }
  }
  return [...groups.values(), ...userClusters]
    .filter((g) => g.count >= min)
    .sort((a, b) => b.count - a.count || b.lastTs - a.lastTs)
    .slice(0, HABIT_MAX);
}

/** 选出未在冷却期内的建议（只读，不写 meta；真正注入后再 mark）。 */
async function pickHabitSuggestions(ctx, records, opts) {
  if (!opts || opts.suggestRepeats === false) return [];
  const found = collectHabits(records, opts);
  if (!found.length) return [];
  let suggested = {};
  try {
    suggested = (await sGet(ctx, META_SUGGESTED)) || {};
  } catch {
    suggested = {};
  }
  const now = Date.now();
  return found.filter((g) => {
    const last = Number(suggested[g.signature]) || 0;
    return !last || now - last > HABIT_COOLDOWN_MS;
  });
}

async function markHabitSuggestions(ctx, list) {
  if (!list || !list.length) return;
  try {
    const raw = (await sGet(ctx, META_SUGGESTED)) || {};
    const next = raw && typeof raw === "object" ? raw : {};
    const now = Date.now();
    for (const g of list) next[g.signature] = now;
    for (const key of Object.keys(next)) {
      if (now - Number(next[key]) > 30 * 86400000) delete next[key];
    }
    await sSet(ctx, META_SUGGESTED, next);
  } catch (err) {
    flog("habit mark 失败（已吞掉）", String(err));
  }
}

function renderHabitLines(list) {
  return (list || []).map(
    (g) =>
      `> 提示：检测到「${g.label}」已重复 ${g.count} 次，可固化为 skill` +
      `（运行 memory distill 生成草稿，再 memory skill install <草稿目录>）。`,
  );
}

/** 把提示行并入注入块；预算不够时逐条丢弃，绝不挤掉记忆本身。 */
function attachHabitLines(block, lines, budget) {
  if (!lines || !lines.length) return block;
  const extra = lines.join("\n");
  if (!block) {
    const only = `<memory-hint source="${PLUGIN_ID}">\n${extra}\n</memory-hint>`;
    return only.length <= budget ? only : "";
  }
  const at = block.lastIndexOf("</memory>");
  const build = (text) => (at >= 0 ? block.slice(0, at) + text + "\n" + block.slice(at) : block + "\n" + text);
  let combined = build(extra);
  if (combined.length <= budget) return combined;
  for (let i = lines.length - 1; i > 0; i--) {
    combined = build(lines.slice(0, i).join("\n"));
    if (combined.length <= budget) return combined;
  }
  return block;
}

// ─────────────── 结构化事实：版本 / 实体 / 时间（1.3.0） ───────────────
// 目标：不引入 LLM、不增加模型，只把常见中文事实解析成
// {subject, attribute, value, validFrom}，用于版本过滤与一跳实体扩展。

const VERSIONABLE_ATTRS = new Set([
  "常驻城市", "常用饮品", "构建工具", "宠物", "岗位", "负责人", "技术栈",
  "工位号", "常用端口", "值班时段", "文档模板", "发布窗口",
]);
const OWNER_ATTRS = new Set(["常驻城市", "常用饮品", "构建工具", "宠物", "岗位"]);

function factNorm(text) {
  return String(text || "").toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]+/g, "");
}

function factClean(text) {
  return String(text || "")
    .replace(/[「」"“”'‘’]/g, "")
    .replace(/[。.!！?？]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function factEntity(text) {
  return factClean(text).replace(/\s+/g, "").replace(/项目$/, "");
}

function factDateTs(text) {
  const m = String(text || "").match(/(\d{4})[-/年](\d{1,2})(?:[-/月](\d{1,2})日?)?/);
  if (!m) return 0;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3] || 1);
  if (!y || !mo || mo > 12 || d > 31) return 0;
  return Date.UTC(y, mo - 1, d);
}

function factAttr(text) {
  const a = factClean(text);
  if (/常驻|城市|住在/.test(a)) return "常驻城市";
  if (/喝|饮品|饮料/.test(a)) return "常用饮品";
  if (/构建|工具/.test(a)) return "构建工具";
  if (/宠物|养/.test(a)) return "宠物";
  if (/岗位|职位|角色/.test(a)) return "岗位";
  if (/负责人|负责/.test(a)) return "负责人";
  if (/技术栈|框架/.test(a)) return "技术栈";
  if (/工位/.test(a)) return "工位号";
  if (/端口/.test(a)) return "常用端口";
  if (/值班/.test(a)) return "值班时段";
  if (/模板/.test(a)) return "文档模板";
  if (/发布窗口/.test(a)) return "发布窗口";
  if (/启动/.test(a)) return "启动日";
  if (/事件|哪一天|什么时候/.test(a)) return "事件";
  return a;
}

function factMake(record, subject, attribute, value, validFrom) {
  const s = factEntity(subject);
  const a = factAttr(attribute);
  const v = factClean(value);
  if (!s || !a || !v) return null;
  return {
    subject: s,
    attribute: a,
    value: v,
    validFrom: validFrom || 0,
    record,
  };
}

/** 解析一条事实；解析不了返回 null（调用方退回纯文本检索）。 */
function factParse(record) {
  if (!record || (record.kind !== FACT_KIND && record.kind !== "note")) return null;
  const raw = String(record.text || "").replace(/\s+/g, " ").trim();
  if (!raw || raw.length > 800) return null;
  const ts = typeof record.ts === "number" ? record.ts : 0;
  let m = null;

  // 旧值：X的Y在2025-01-12时是B3-17
  m = raw.match(/^(.+?)的(.+?)在(\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?)时(?:是|为)(.+)$/);
  if (m) {
    const d = factDateTs(m[3]);
    if (d) return factMake(record, m[1], m[2], m[4], d);
  }
  // 新值：X的Y自2026-01-12起改为D2-08
  m = raw.match(/^(.+?)的(.+?)(?:自|从)?(\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2}日?)?)(?:起|开始)?(?:改为|更新为|变为|调整为)(.+)$/);
  if (m) {
    const d = factDateTs(m[3]);
    if (d) return factMake(record, m[1], m[2], m[4], d);
  }
  // 项目负责人
  m = raw.match(/^(.+?)项目的负责人(?:是|为)(.+)$/);
  if (m) return factMake(record, m[1], "负责人", m[2], ts);
  m = raw.match(/^(.+?)负责(.+?)项目$/);
  if (m) return factMake(record, m[2], "负责人", m[1], ts);
  // 人物属性
  m = raw.match(/^(.+?)常驻(.+)$/);
  if (m) return factMake(record, m[1], "常驻城市", m[2], ts);
  m = raw.match(/^(.+?)最常喝(.+)$/);
  if (m) return factMake(record, m[1], "常用饮品", m[2], ts);
  m = raw.match(/^(.+?)的主力构建工具是(.+)$/);
  if (m) return factMake(record, m[1], "构建工具", m[2], ts);
  m = raw.match(/^(.+?)养了一只(.+)$/);
  if (m) return factMake(record, m[1], "宠物", m[2], ts);
  m = raw.match(/^(.+?)的岗位是(.+)$/);
  if (m) return factMake(record, m[1], "岗位", m[2], ts);
  // 项目属性
  m = raw.match(/^(.+?)项目的技术栈是(.+)$/);
  if (m) return factMake(record, m[1], "技术栈", m[2], ts);
  m = raw.match(/^(.+?)项目启动于(.+)$/);
  if (m) return factMake(record, m[1], "启动日", m[2], ts);
  // 事件：X项目在DATE完成Y（attr=事件，不进版本过滤）
  m = raw.match(/^(.+?)项目在(.+?)(完成|通过|迁移|上线|修复|开源|切换|发布)(.+)$/);
  if (m) return factMake(record, m[1], "事件", m[3] + m[4], factDateTs(m[2]) || ts);
  // 通用：X的Y是Z
  m = raw.match(/^(.+?)的(.+?)(?:是|为)(.+)$/);
  if (m) return factMake(record, m[1], m[2], m[3], ts);
  return null;
}

const factParsedCache = new WeakMap();
function factOf(record) {
  if (!record || typeof record !== "object") return null;
  if (factParsedCache.has(record)) return factParsedCache.get(record);
  const f = factParse(record);
  factParsedCache.set(record, f);
  return f;
}

let factIndexCache = { ts: 0, gen: -1, len: -1, index: null };

function factIndexFor(records) {
  if (
    factIndexCache.ts === corpus.ts &&
    factIndexCache.gen === corpusGen &&
    factIndexCache.len === (records ? records.length : 0) &&
    factIndexCache.index
  ) {
    return factIndexCache.index;
  }
  const byKey = new Map();
  const bySubject = new Map();
  const subjects = new Set();
  for (const record of records || []) {
    const f = factOf(record);
    if (!f) continue;
    const key = f.subject + "|" + f.attribute;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(f);
    if (!bySubject.has(f.subject)) bySubject.set(f.subject, []);
    bySubject.get(f.subject).push(f);
    subjects.add(f.subject);
  }
  const index = { byKey, bySubject, subjects };
  factIndexCache = { ts: corpus.ts, gen: corpusGen, len: records ? records.length : 0, index };
  return index;
}

function factQueryAttr(query) {
  const q = String(query || "");
  if (/工位/.test(q)) return "工位号";
  if (/端口/.test(q)) return "常用端口";
  if (/值班/.test(q)) return "值班时段";
  if (/模板/.test(q)) return "文档模板";
  if (/发布窗口/.test(q)) return "发布窗口";
  if (/宠物|养了|猫|狗|鹦鹉|兔|仓鼠|雪貂|龙猫/.test(q)) return "宠物";
  if (/城市|常驻|住在|哪里人/.test(q)) return "常驻城市";
  if (/喝|饮品|饮料/.test(q)) return "常用饮品";
  if (/工具|构建/.test(q)) return "构建工具";
  if (/技术栈|框架/.test(q)) return "技术栈";
  if (/启动/.test(q)) return "启动日";
  if (/岗位|职位|角色/.test(q)) return "岗位";
  if (/负责人|谁负责/.test(q)) return "负责人";
  if (/哪一天|什么时候|何时|日期/.test(q)) return "事件";
  return "";
}

function factIntent(query, index) {
  const q = String(query || "");
  const qn = factNorm(q);
  const dateTs = factDateTs(q);
  const historical =
    !!dateTs && /时|时候|当时|截至|之前|以前|那时|在\s*\d{4}/.test(q) && !/现在|当前|目前|最新|如今/.test(q);
  const subjects = [];
  for (const subject of index.subjects) {
    if (subject.length >= 2 && qn.includes(factNorm(subject))) subjects.push(subject);
  }
  subjects.sort((a, b) => b.length - a.length);
  let project = "";
  for (const subject of subjects) {
    const list = index.bySubject.get(subject) || [];
    if (list.some((f) => f.attribute === "负责人")) {
      project = subject;
      break;
    }
  }
  return {
    query: q,
    qn,
    dateTs,
    mode: historical ? "historical" : "current",
    attribute: factQueryAttr(q),
    subjects,
    project,
    asksOwner: /负责人|谁负责|负责.*的人|谁在负责/.test(q),
    asksDate: /哪一天|什么时候|何时|日期/.test(q),
  };
}

/** 同一 subject+attribute 选一个版本：current 取最新，historical 取 <= 查询日期的最近一条。 */
function factBest(list, attribute, intent) {
  if (!list || !list.length) return null;
  const filtered = attribute ? list.filter((f) => f.attribute === attribute) : list.slice();
  if (!filtered.length) return null;
  filtered.sort((a, b) => (a.validFrom || 0) - (b.validFrom || 0));
  if (intent && intent.mode === "historical" && intent.dateTs) {
    const before = filtered.filter((f) => (f.validFrom || 0) <= intent.dateTs);
    if (before.length) return before[before.length - 1];
    return filtered[0];
  }
  return filtered[filtered.length - 1];
}

/** 一跳实体扩展：项目负责人 → 其城市/饮品/宠物/工具/岗位。 */
function factExpand(index, intent) {
  const out = [];
  const seen = new Set();
  const add = (f, boost) => {
    if (!f || !f.record || seen.has(f.record.id)) return;
    seen.add(f.record.id);
    out.push({ record: f.record, boost });
  };
  if (intent.project) {
    const owner = factBest(index.bySubject.get(intent.project), "负责人", intent);
    const attr = intent.attribute;
    if (owner && (OWNER_ATTRS.has(attr) || intent.asksOwner)) {
      add(owner, 24);
      if (attr && attr !== "负责人") {
        add(factBest(index.bySubject.get(owner.value), attr, intent), 30);
      } else if (intent.asksOwner) {
        // “谁负责 X” 这类问题，补一条该人的城市，保证多跳证据
        add(factBest(index.bySubject.get(owner.value), "常驻城市", intent), 20);
      }
    }
  }
  for (const subject of intent.subjects) {
    if (subject === intent.project) continue;
    if (intent.attribute && intent.attribute !== "事件") {
      add(factBest(index.bySubject.get(subject), intent.attribute, intent), 26);
    }
  }
  return out.slice(0, 4);
}

function factRerank(scored, index, intent) {
  const byId = new Map();
  for (const item of scored) byId.set(item.record.id, item);
  for (const item of scored) {
    const f = factOf(item.record);
    if (!f) continue;
    if (intent.subjects.indexOf(f.subject) >= 0) item.score += 8;
    if (intent.attribute && f.attribute === intent.attribute) item.score += 4;
    if (intent.dateTs && f.validFrom && Math.abs(f.validFrom - intent.dateTs) <= 2 * 86400000) {
      item.score += 3;
    }
  }
  for (const ex of factExpand(index, intent)) {
    const hit = byId.get(ex.record.id);
    if (hit) hit.score += ex.boost;
    else {
      const item = { record: ex.record, score: ex.boost };
      scored.push(item);
      byId.set(ex.record.id, item);
    }
  }
  return scored;
}

/** 同一 subject+attribute 只留一个版本；避免新旧值同时注入。 */
function factVersionFilter(scored, intent) {
  const groups = new Map();
  for (const item of scored) {
    const f = factOf(item.record);
    if (!f || !VERSIONABLE_ATTRS.has(f.attribute)) continue;
    const key = f.subject + "|" + f.attribute;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ item, fact: f });
  }
  const drop = new Set();
  for (const arr of groups.values()) {
    const values = new Set(arr.map((x) => factNorm(x.fact.value)));
    if (values.size < 2) continue;
    const chosen = factBest(arr.map((x) => x.fact), "", intent);
    if (!chosen) continue;
    for (const x of arr) {
      if (x.fact !== chosen) drop.add(x.item.record.id);
    }
  }
  return drop.size ? scored.filter((x) => !drop.has(x.record.id)) : scored;
}

// ── 低频注入门控：按 prompt 规模自适应预算与刷新间隔，避免每轮注入打断缓存 ──
function isCjkCodePoint(cp) {
  return (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef)
  );
}

/** 按字符类别估算 token：中文 1.27 字符/token，ASCII 3.6，其他 2.0。 */
function estimateTextTokens(text) {
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of String(text || "")) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) ascii++;
    else if (isCjkCodePoint(cp)) cjk++;
    else other++;
  }
  return Math.ceil(ascii / CHARS_PER_TOKEN_ASCII + cjk / CHARS_PER_TOKEN_CJK + other / CHARS_PER_TOKEN_OTHER);
}

/** 反推该文本的字符/token 比，用于把 token 预算换算成字符预算。 */
function charsPerTokenOf(text) {
  const s = String(text || "");
  if (!s.length) return CHARS_PER_TOKEN_CJK;
  const tokens = estimateTextTokens(s);
  if (!tokens) return CHARS_PER_TOKEN_CJK;
  return Math.min(CHARS_PER_TOKEN_ASCII, Math.max(1.2, s.length / tokens));
}

/** 估算 context 钩子能看到的 prompt token（tools schema 由基线补偿）。 */
function estimatePromptTokens(msgs, system) {
  let tokens = 0;
  if (Array.isArray(system)) {
    for (const part of system) {
      const text = typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : "";
      tokens += estimateTextTokens(text);
    }
  }
  if (Array.isArray(msgs)) {
    for (const message of msgs) tokens += estimateTextTokens(textOfMessage(message));
  }
  return tokens;
}

// 1.4.7：单次注入 token 上限按该上下文档的 Δ 预算收紧，与 engine/length-standard.mjs 的 DELTA_BUDGETS 对齐。
// 192k 档 = 500 token；预算不足时宁少勿多，避免把注入变成缓存未命中的主要来源。
const DELTA_TOKEN_BUDGET = { 64000: 300, 128000: 400, 192000: 500, 262000: 600, 400000: 800, 1000000: 1000 };
function deltaBudgetOf(p) {
  for (const b of [64000, 128000, 192000, 262000, 400000, 1000000]) if (p <= b) return DELTA_TOKEN_BUDGET[b];
  return 1000;
}

// 1.4.7 召回准确率：不同模型的缓存能力与漂移不同，注入阈值与预算按模型动态调整。
// 依据（实测）：deepseek 稳态命中 99%+，qwen3.8-flash-next 约 94.7%；
// 缓存弱的模型减少注入条数与预算，命中率与准确率同时受益。
function modelProfileOf(modelId) {
  const id = String(modelId || "").toLowerCase();
  if (/qwen3\.8-flash-next|iq3_s|iq3/.test(id)) return { cosMin: 0.5, budgetFactor: 0.7 };
  if (/deepseek/.test(id)) return { cosMin: 0.45, budgetFactor: 1.0 };
  return { cosMin: 0.45, budgetFactor: 1.0 };
}

function readModelId(event) {
  const m = event && event.model;
  if (!m) return "";
  if (typeof m === "string") return m;
  return String(m.modelID || m.id || m.name || "");
}

// 1.4.7 意图理解：去掉疑问/礼貌词后提取实词片段，注入条目必须命中至少一个片段。
// 语义相近但问的不是同一件事（如「驾照换证」vs「证书轮换」）会被挡住。
const QUERY_FILLER = /(是什么|请告诉我|的配置|的值是多少|是多少|怎么|如何|多少|我们|一下|这个|那个)/g;
function phrasesOf(query) {
  return String(query || "")
    .replace(QUERY_FILLER, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((p) => p.length >= 2);
}

// 1.4.7 意图过滤：寒暄、致谢、确认、闲聊不注入历史块。
const SMALL_TALK_RE = /^((你好|您好|谢谢|多谢|感谢|在吗|在不在|早上好|晚上好|晚安|再见)|(ok|好的|收到|嗯|是的|对|可以|没问题)$)/i;
const CHITCHAT_RE = /^(现在几点|今天天气|天气怎么样|吃什么|讲个笑话|推荐.*(电影|歌|书|餐厅)|附近.*(吃|玩)|股票.*(涨|跌))/i;
function isSmallTalk(text) {
  const t = String(text || "").trim();
  return !t || t.length < 2 || SMALL_TALK_RE.test(t) || CHITCHAT_RE.test(t);
}

/**
 * 1.4.7 召回准确率：注入前语义复核（纯函数，便于单测）。
 * - 相对窗口：只保留 cos >= max(模型阈值, top1 - 0.03) 的候选
 * - 实词锚定：查询实词必须出现在条目标题/正文/标签
 * modelId 为空（测试/无模型上下文）时原样返回，保持纯关键词行为。
 */
function filterRecallCandidates(items, query, modelId) {
  if (!modelId || !Array.isArray(items)) return items;
  const cosMin = modelProfileOf(modelId).cosMin;
  const maxCos = items.reduce((m, it) => (typeof it.cos === "number" && it.cos > m ? it.cos : m), 0);
  const floor = Math.max(cosMin, maxCos - 0.03);
  const phrases = phrasesOf(query);
  return items.filter((item) => {
    if (typeof item.cos !== "number") return true;
    if (item.cos < floor) return false;
    if (!phrases.length) return true;
    const rec = item.record || {};
    const hay =
      String(rec.title || "") +
      " " +
      String(rec.text || "") +
      " " +
      (Array.isArray(rec.tags) ? rec.tags.join(" ") : "");
    return phrases.some((p) => hay.includes(p));
  });
}

// 1.4.7 动态召回预算（与 engine/length-standard.mjs 的 dynamicBudget 同一套公式）：
// budget = clamp(P × ratio(mode) × modelFactor × agentFactor, floor, cap)
// cap = 档位 Δ 预算 × modelFactor × agentFactor（directive 再 ×1.2）
const MODE_RATIOS = { directive: 0.006, recall: 0.004, chat: 0 };
const MODEL_FACTORS = { qwen: 0.7, deepseek: 1.0, unknown: 1.0 };
const AGENT_FACTORS = { opencode: 1.0, codex: 0.9, workbuddy: 0.9, pi: 0.8, loomy: 0.9, hook: 0.9 };
const DIRECTIVE_RE = /(要求|必须|不要|严禁|设计|实现|修复|改造|升级|交付|标准|公式|矩阵|验收|测试|预算|准确率|命中率|一致性|安装包|删除|清理)/;

function modelFamilyOf(modelId) {
  const id = String(modelId || "").toLowerCase();
  if (/qwen3\.8-flash-next|iq3/.test(id)) return "qwen";
  if (/deepseek/.test(id)) return "deepseek";
  return "unknown";
}
function agentFactorOf(agentId) {
  const id = String(agentId || "").toLowerCase();
  if (/opencode/.test(id)) return AGENT_FACTORS.opencode;
  if (/codex/.test(id)) return AGENT_FACTORS.codex;
  if (/workbuddy/.test(id)) return AGENT_FACTORS.workbuddy;
  if (/(^|\W)pi(\W|$)/.test(id)) return AGENT_FACTORS.pi;
  if (/loomy/.test(id)) return AGENT_FACTORS.loomy;
  if (/hook/.test(id)) return AGENT_FACTORS.hook;
  return 1.0;
}
function intentModeOf(text) {
  const t = String(text || "");
  if (isSmallTalk(t)) return "chat";
  if (DIRECTIVE_RE.test(t)) return "directive";
  return "recall";
}
function dynamicBudgetOf(promptTokens, { model = "", agent = "", mode = "recall" } = {}) {
  const p = Math.max(1, Number(promptTokens) || 0);
  const ratio = MODE_RATIOS[mode] === undefined ? MODE_RATIOS.recall : MODE_RATIOS[mode];
  const mf = MODEL_FACTORS[modelFamilyOf(model)] || 1;
  const af = agentFactorOf(agent);
  const capBase = Math.round(deltaBudgetOf(p) * mf * af);
  const cap = mode === "directive" ? Math.round(capBase * 1.2) : capBase;
  const floor = Math.min(cap, Math.max(192, Math.round(256 * af)));
  const tokens = ratio === 0 ? 0 : Math.max(floor, Math.min(cap, Math.round(p * ratio * mf * af)));
  return { tokens, chars: tokens * 2, mode, model: modelFamilyOf(model), floor, cap };
}

function contextPlan(promptTokens, modelId, agentId, mode) {
  const p = Math.max(0, Math.round(Number(promptTokens) || 0));
  const d = dynamicBudgetOf(p, { model: modelId, agent: agentId, mode: mode || "recall" });
  const budgetTokens = Math.max(0, Math.min(CONTEXT_BUDGET_MAX, d.tokens));
  const refreshTokens = Math.min(
    CONTEXT_REFRESH_MAX,
    Math.max(CONTEXT_REFRESH_MIN, Math.round(p * CONTEXT_REFRESH_RATIO)),
  );
  return { promptTokens: p, budgetTokens, refreshTokens, mode: d.mode, chars: d.chars };
}

const injectGate = new Map();

function injectDecision(sessionID, promptTokens, modelId, agentId, mode) {
  const slot = String(sessionID || "__global__");
  const plan = contextPlan(promptTokens, modelId, agentId, mode);
  const gate = injectGate.get(slot);
  if (!gate) return { inject: true, plan, since: 0, slot, rounds: 0, turn: 1, stale: false };
  const since = plan.promptTokens - gate.tokens;
  const rounds = gate.rounds + 1;
  gate.rounds = rounds;
  // 评审 P1-2：turn 累计对话轮次（不随注入归零），分级频率以它为准；
  // rounds 只表示「距上次注入的跳过数」，用于 stale 兜底。
  const turn = Math.max(1, Number(gate.turn) || 0) + 1;
  gate.turn = turn;
  const stale = rounds >= MAX_INJECT_ROUNDS || plan.promptTokens < gate.tokens;
  return { inject: stale || since >= plan.refreshTokens, plan, since, slot, rounds, turn, stale };
}

function commitInjection(slot, promptTokens, turn) {
  injectGate.set(String(slot || "__global__"), {
    tokens: Math.round(Number(promptTokens) || 0),
    rounds: 0,
    turn: Math.max(1, Number(turn) || 1),
  });
  while (injectGate.size > MAX_INJECT_GATES) {
    const oldest = injectGate.keys().next().value;
    injectGate.delete(oldest);
  }
}

// ─────────── 1.4.7 三轮整改：缓存前缀保护（实测根因）───────────
// 实测根因（本机 opencode.db + provider 请求表）：
// 1) 旧写法把记忆块 append 进「已有 user 消息」，OpenCode 会把 context hook 对消息 part 的原地修改
//    持久化回会话存储（官方 issue 43731）。那条消息随后位于历史中段，下一轮再改写它 →
//    前缀指纹从该点起全变 → 整段 read=0（实测 1860 次「前缀改写」类冷读，6.12 亿未缓存 token）。
// 2) 在尾部追加/改写每轮都变的消息，会把 conversation-tail 缓存断点钉在易变消息上
//    （官方 issue 64311）→ 缓存写入位置错位。
// 对策：注入只走 system 通道（不碰 messages、不持久化）；块内条目顺序 append-only；
// 内容 hash 未变就一个字节都不改；上一轮复用率低就冻结注入。
const MAX_STABLE_ITEMS = 8;
const injectLedger = new Map();
const cacheStats = new Map();

function hashText32(s) {
  let h = 0x811c9dc5;
  const str = String(s || "");
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) ^ (h << 4) ^ (h << 7) ^ (h << 8) ^ (h << 24))) >>> 0;
  }
  return h.toString(36);
}

function ledgerOf(slot) {
  const key = String(slot || "__global__");
  let l = injectLedger.get(key);
  if (!l) {
    l = { ids: [], hash: "", text: "", at: 0, frozeUntil: 0, coldStreak: 0 };
    injectLedger.set(key, l);
  }
  return l;
}

/**
 * append-only 稳定顺序：已注入条目保持原有相对位置在前，新条目追加到末尾；
 * 超过上限时淘汰末尾（最新）条目，保证块的前缀字节单调稳定。
 */
function stableInjectIds(slot, pickedIds, limit = MAX_STABLE_ITEMS) {
  const l = ledgerOf(slot);
  const fresh = (Array.isArray(pickedIds) ? pickedIds : []).filter((x) => typeof x === "string" && x);
  const kept = l.ids.filter((id) => fresh.includes(id));
  const added = fresh.filter((id) => !kept.includes(id));
  const next = kept.concat(added);
  const cap = Math.max(1, Math.min(limit, MAX_STABLE_ITEMS));
  // 保留前 cap 个（旧条目在前）：淘汰的是本轮新增条目，块的前缀字节保持不变。
  const trimmed = next.length > cap ? next.slice(0, cap) : next;
  const changed = trimmed.length !== l.ids.length || trimmed.some((x, i) => x !== l.ids[i]);
  l.ids = trimmed;
  return { ids: trimmed, changed, droppedNew: next.length > cap ? next.length - cap : 0 };
}

/** 上一轮 provider 复用率观测：从 context hook 的 messages 里读最后一条 assistant 的 tokens.cache。 */
function readPrevCache(msgs) {
  for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 8; i--) {
    const m = msgs[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || (m.info && m.info.role) || "").toLowerCase();
    if (role !== "assistant") continue;
    const t = m.tokens || (m.info && m.info.tokens) || null;
    if (!t || typeof t.input !== "number") continue;
    const read = t.cache && typeof t.cache.read === "number" ? t.cache.read : 0;
    const denom = t.input + read;
    if (denom <= 0) continue;
    return { read, denom, hit: read / denom };
  }
  return null;
}

/**
 * 宿主指令变更检测（实测根因）：OpenCode 会在会话里插入 type=system 的指令通知
 * （core/codemode 工具目录变更、core/date 日期变更、core/skill-guidance 技能变更）。
 * 本机实测：紧跟这类通知的轮，冷读率 25.2%（60/238），普通轮只有 1.9%（168/8639）——
 * 也就是通知一改，前缀从第 0 个 token 起全断、整段 read=0（一次 153,685 token / 200.6s）。
 * 插件拦不住宿主发通知，但可以在这种轮停止新增注入：这轮已经全量计费，再塞内容只会更贵。
 */
const NOTICE_RE =
  /(tool catalog has changed|Instructions updated|Today's date is now|skills? (are|is) no longer available|New (tools|skills) (are|is) available|tool namespaces are no longer available)/i;

function detectNoticeChange(msgs) {
  const list = Array.isArray(msgs) ? msgs : [];
  for (let i = list.length - 1; i >= 0 && i >= list.length - 8; i--) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || (m.info && m.info.role) || "").toLowerCase();
    if (role !== "system" && role !== "developer") continue;
    let text = "";
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) text = m.content.map((p) => (p && p.text) || "").join("");
    else if (Array.isArray(m.parts)) text = m.parts.map((p) => (p && p.text) || "").join("");
    if (text && NOTICE_RE.test(text)) return text.slice(0, 60);
  }
  return "";
}

/** 冻结判定：上一轮复用率低于 90%（冷读轮）、或本轮出现宿主指令变更通知 → 本轮不改写注入块。 */
function shouldFreezeInject(slot, prevCache, promptTokens, notice) {
  const l = ledgerOf(slot);
  const now = Date.now();
  let reason = "";
  if (notice) {
    // 前缀已被宿主打断：本轮沿用旧块（字节不变），冷却 90 秒，不叠加冷读连击。
    l.frozeUntil = Math.max(l.frozeUntil || 0, now + 90000);
    reason = "宿主指令变更（前缀已断）：" + notice;
  }
  if (prevCache && prevCache.hit < 0.9) {
    l.coldStreak = Math.min(6, (l.coldStreak || 0) + 1);
    l.frozeUntil = Math.max(l.frozeUntil || 0, now + 120000 + 60000 * l.coldStreak);
    reason = reason || "上一轮复用 " + (prevCache.hit * 100).toFixed(1) + "%（read=" + prevCache.read + "/" + prevCache.denom + "）";
  } else if (prevCache) {
    l.coldStreak = 0;
  }
  if (l.frozeUntil > now) return { freeze: true, reason: reason || "冷读冷却中" };
  return { freeze: false, reason: "" };
}

/**
 * system 通道写入：marker 段固定位置、内容 hash 未变则零改动。
 * 返回 { applied: boolean, changed: boolean, index: number }
 */
/** 1.4.8：剥掉插件注入块后的宿主 system 文本（合法变更比对/诊断用）。 */
function systemTextWithoutBlocks(text) {
  const src = String(text || "");
  const markers = ["[agent-memory-p0-rules]", "[agent-memory-context]", "<memory-hint"];
  let idx = -1;
  for (const m of markers) {
    const i = src.indexOf(m);
    if (i >= 0 && (idx < 0 || i < idx)) idx = i;
  }
  return idx < 0 ? src : src.slice(0, idx).replace(/\s+$/, "");
}

function applySystemBlock(system, marker, text) {
  if (!Array.isArray(system)) return { applied: false, changed: false, index: -1 };
  const full = marker + "\n" + text;
  const idx = system.findIndex(
    (p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : "").includes(marker),
  );
  const current = idx < 0 ? "" : typeof system[idx] === "string" ? system[idx] : String(system[idx].text || "");
  if (idx >= 0 && current === full) return { applied: true, changed: false, index: idx };
  const body = { type: "text", text: full };
  if (idx >= 0) system[idx] = body;
  else system.push(body);
  return { applied: true, changed: true, index: idx >= 0 ? idx : system.length - 1 };
}

/** 1.4.8 整改（T07）：取消息文本，兼容 content 字符串 / content 数组 / parts 数组三种形状。 */
function messageTextOf(m) {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
  if (Array.isArray(m.parts)) return m.parts.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
  return "";
}

/** 1.4.8 整改（T07）：把记忆块追加到本轮最新一条 user 消息末尾；历史消息永不回改。 */
function appendContextToLatestUser(msgs, marker, text) {
  if (!Array.isArray(msgs) || !msgs.length) return { applied: false, changed: false };
  const m = msgs[msgs.length - 1];
  if (!m || m.role !== "user") return { applied: false, changed: false };
  if (messageTextOf(m).includes(marker)) return { applied: true, changed: false };
  const body = marker + "\n" + text;
  if (typeof m.content === "string") {
    m.content = m.content + "\n\n" + body;
    return { applied: true, changed: true };
  }
  if (Array.isArray(m.content)) {
    m.content.push({ type: "text", text: body });
    return { applied: true, changed: true };
  }
  if (Array.isArray(m.parts)) {
    m.parts.push({ type: "text", text: body });
    return { applied: true, changed: true };
  }
  return { applied: false, changed: false };
}

// ─────────────────────── 1.5.13 跨 agent 对话结论共享（OpenCode 侧） ───────────────────────

const CONCL_HANDOFF_START = "<<auto-conclusion-handoff>>";
const CONCL_HANDOFF_END = "<<end-auto-conclusion-handoff>>";
const CONCL_HANDOFF_MAX_CHARS = 400;
const CONCL_CONTINUE_RE = /(刚才|刚刚|前面|之前|上次|上一个|继续|接着|另一个\s*agent|另一个会话|刚才你|刚才说)/i;
const CONCL_HANDOFF_WARN_LINE =
  "[项目对话结论·临时｜来自另一 agent 的一次性回答，未经核实，可能与最新事实不符；优先以当前会话与文件为准，可能过期]";
let conversationSyncModPromise: Promise<any> | null = null;

async function loadConversationSync() {
  if (!conversationSyncModPromise) {
    conversationSyncModPromise = import(new URL("./engine/conversation-sync.mjs", import.meta.url).href).catch((err) => {
      conversationSyncModPromise = null;
      throw err;
    });
  }
  return conversationSyncModPromise;
}

/** 剥离 handoff 注入标记段（与 engine/conversation-sync.mjs 同口径；不依赖动态加载）。 */
function stripConclHandoffMarkers(text) {
  let s = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
  s = s.replace(/<<auto-conclusion-handoff>>[\s\S]*?<<end-auto-conclusion-handoff>>/g, " ");
  const start = s.indexOf(CONCL_HANDOFF_START);
  if (start >= 0) s = s.slice(0, start);
  const end = s.indexOf(CONCL_HANDOFF_END);
  if (end >= 0) s = s.slice(end + CONCL_HANDOFF_END.length);
  return s.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function conclHandoffAgo(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  if (!(t > 0)) return "未知时间";
  const diff = Math.max(0, now - t);
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return min + " 分钟前";
  const h = Math.floor(min / 60);
  if (h < 24) return h + " 小时前";
  return Math.floor(h / 24) + " 天前";
}

/** 渲染 handoff 块：整块 ≤400 字符（含 marker 与未核实提示）；预算不足只保留标题/截断。 */
function buildConclHandoffBlock(items, now = Date.now(), maxTotal = CONCL_HANDOFF_MAX_CHARS) {
  const list = (Array.isArray(items) ? items : []).slice(0, 3).filter((x) => x && (x.text || x.title));
  if (!list.length) return "";
  const head = CONCL_HANDOFF_START + "\n" + CONCL_HANDOFF_WARN_LINE;
  const tail = "\n" + CONCL_HANDOFF_END;
  const room = maxTotal - head.length - tail.length - 1;
  if (room < 24) return "";
  const lines = [];
  let used = 0;
  for (const it of list) {
    const prefix = "- （" + conclHandoffAgo(it.ts, now) + "）";
    const body = String(it.text || it.title || "").replace(/\s+/g, " ").trim();
    if (!body) continue;
    const left = room - used - 1;
    if (left < prefix.length + 8) break;
    let text = body;
    const bodyRoom = left - prefix.length;
    if (text.length > bodyRoom) {
      const title = String(it.title || "").replace(/\s+/g, " ").trim();
      if (title && title.length <= bodyRoom && title.length <= 60) text = title;
      else text = text.slice(0, Math.max(1, bodyRoom - 1)) + "…";
    }
    const line = prefix + text;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return "";
  const block = head + "\n" + lines.join("\n") + tail;
  return block.length <= maxTotal ? block : "";
}

function conclPromptHash16(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

function readConclSyncState(dataDir) {
  try {
    const raw = readFileSync(join(dataDir, "logs", "conversation-sync-state.json"), "utf8");
    const st = JSON.parse(raw);
    return st && typeof st === "object" ? st : null;
  } catch {
    return null;
  }
}

function projectDirForConclSync(ctx) {
  try {
    const loc = ctx && ctx.location;
    if (loc && typeof loc.directory === "string" && loc.directory.trim()) return loc.directory;
  } catch {}
  return "";
}

function opencodeSyncConfigOverrides(opts) {
  const keys = [
    "autoConclusion",
    "autoConclusionDailyMax",
    "autoConclusionMaxChars",
    "autoConclusionFirstTurn",
    "autoConclusionFirstTurnMax",
    "conversationSyncStaleSec",
    "conversationSyncBudgetMs",
    "autoCaptureTtlDays",
    "conversationRoots",
  ];
  const out = {};
  for (const k of keys) {
    if (opts && opts[k] !== undefined) out[k] = opts[k];
  }
  return out;
}

/** onPrompt/onContext 前同步：仅 autoConclusion=on 且共享库模式；异常只记日志不阻塞宿主。 */
async function maybeSyncOpenCodeConversations(ctx, opts, trigger) {
  try {
    if (!opts || opts.autoConclusion !== "on" || !activeDataDir) return null;
    const dir = projectDirForConclSync(ctx);
    if (!dir) return null;
    const mod = await loadConversationSync();
    const r = await mod.syncConversationConclusions({
      project: dir,
      dataDir: activeDataDir,
      host: "opencode",
      trigger: trigger || "opencode",
      configOverrides: opencodeSyncConfigOverrides(opts),
    });
    if (r && r.disabled === true) return r;
    if (r && r.isolated) {
      flog("conv-sync 隔离跳过", { trigger, reason: r.rootsReason || "test-isolation" });
      return r;
    }
    flog("conv-sync", {
      trigger,
      ok: !(r && r.ok === false),
      scannedSessions: (r && r.scannedSessions) || 0,
      scannedTurns: (r && r.scannedTurns) || 0,
      added: (r && r.added) || 0,
      warnings: ((r && r.warnings) || []).length,
      ms: (r && r.durationMs) || 0,
    });
    if (r && r.ok === false) {
      try {
        mod.recordConversationSyncFailure(activeDataDir, { host: "opencode", reason: "sync-failed" });
      } catch {}
    }
    // 同库外部写入：刷新共享库并清插件语料缓存，保证本轮立刻可见（不写正文日志）。
    try {
      const st = sharedStoreOf(ctx);
      if (st && typeof st.refresh === "function") st.refresh(true);
    } catch {}
    corpus.ts = 0;
    corpus.cacheKey = "";
    corpus.records = [];
    return r;
  } catch (err) {
    flog("conv-sync 异常（已吞掉）", { trigger, err: String(err && err.message ? err.message : err).slice(0, 160) });
    try {
      if (activeDataDir) {
        const mod = await loadConversationSync();
        mod.recordConversationSyncFailure(activeDataDir, { host: "opencode", reason: "sync-threw" });
      }
    } catch {}
    return null;
  }
}

async function recordConclHandoffInjection(sessionKey, handoff) {
  try {
    if (!handoff || !Array.isArray(handoff.ids) || !handoff.ids.length || !activeDataDir) return null;
    const mod = await loadConversationSync();
    const rec = await mod.recordHandoffInjection({
      dataDir: activeDataDir,
      host: "opencode",
      sessionKey: String(sessionKey || handoff.sessionKey || ""),
      injectedAt: handoff.injectedAt || Date.now(),
      handoffIds: handoff.ids,
      lastPromptHash: handoff.promptHash || "",
      lockTimeoutMs: 25,
    });
    if (!rec || rec.ok !== true) flog("handoff 状态写入失败", String((rec && rec.error) || "unknown"));
    return rec;
  } catch (err) {
    flog("handoff 状态写入异常（已吞掉）", String(err));
    return null;
  }
}

/**
 * 首轮/继续前文挑选 handoff：仅内存挑选；排除当前会话来源、viaHandoff、已在本会话注入过的 id 与当前上下文已有条目。
 * 触发：新会话首轮（进程内 gate 未建立且持久化 handoffs 无该会话记录）或继续前文（含实词走 query 检索，无实词取最新 1 条）。
 */
async function pickConclHandoffForContext(args) {
  try {
    const { ctx, opts, sessionID, userTexts, query, msgs, firstTurnInProcess } = args || {};
    if (!opts || opts.autoConclusion !== "on" || opts.autoConclusionFirstTurn === "off" || !activeDataDir) return null;
    const dir = projectDirForConclSync(ctx);
    if (!dir) return null;
    const latest = stripConclHandoffMarkers(String((userTexts && userTexts[0]) || query || "")).trim();
    if (!latest || isSmallTalk(latest)) return null;
    const now = Date.now();
    const promptHash = conclPromptHash16(latest);
    const stable = String(sessionID || "").trim();
    const effectiveSessionKey = stable || "anon-" + promptHash;
    const state = readConclSyncState(activeDataDir);
    const hKey = "opencode:" + effectiveSessionKey;
    const entry = state && state.handoffs && state.handoffs[hKey] && typeof state.handoffs[hKey] === "object" ? state.handoffs[hKey] : null;
    if (!stable) {
      // 无稳定 session key：同 promptHash/30 分钟内不重复注入。
      if (entry && Number(entry.injectedAt) > 0 && now - Number(entry.injectedAt) < 30 * 60000) return null;
    }
    const isContinue = CONCL_CONTINUE_RE.test(latest);
    const firstEligible = stable ? !!firstTurnInProcess && !entry : !entry;
    if (!firstEligible && !isContinue) return null;
    if (isContinue && entry && entry.lastPromptHash === promptHash) return null;
    const mod = await loadConversationSync();
    const picked = await mod.pickRecentHandoffs({
      project: dir,
      dataDir: activeDataDir,
      now,
      excludeSessionKey: stable || undefined,
      query: isContinue ? latest : "",
      configOverrides: opencodeSyncConfigOverrides(opts),
    });
    const already = new Set(Array.isArray(entry && entry.handoffIds) ? entry.handoffIds : []);
    const hay = (Array.isArray(msgs) ? msgs : [])
      .map((m) => messageTextOf(m))
      .join("\n")
      .replace(/\s+/g, " ");
    const fresh = (Array.isArray(picked) ? picked : []).filter((it) => {
      if (!it || !it.id || already.has(it.id)) return false;
      const t = String(it.text || it.title || "").replace(/\s+/g, " ").trim();
      const probe = t.slice(0, Math.min(40, t.length));
      return !probe || !hay.includes(probe);
    });
    if (!fresh.length) return null;
    const block = buildConclHandoffBlock(fresh, now);
    if (!block) return null;
    const ids = fresh.slice(0, 3).map((it) => it.id).filter(Boolean);
    return { block, items: fresh.slice(0, 3), ids, promptHash, injectedAt: now, sessionKey: effectiveSessionKey };
  } catch (err) {
    flog("handoff 选择异常（已吞掉）", String(err));
    return null;
  }
}

/** 独立通道早期返回路径：只把 handoff 块追加到最新 user 消息（不改历史/system）。 */
async function appendConclHandoffOnly(msgs, handoff) {
  try {
    if (!handoff || !handoff.block) return false;
    const appended = appendContextToLatestUser(msgs, "[agent-memory-context]", handoff.block);
    if (!appended.applied) return false;
    if (appended.changed) {
      await recordConclHandoffInjection(handoff.sessionKey, handoff);
      flog("handoff 已注入（独立通道）", { chars: handoff.block.length, ids: handoff.ids.length });
    }
    return true;
  } catch {
    return false;
  }
}

/** 1.4.8 整改（T01）：常驻 system 观测。每轮一行；变化时留前后全文。绝不修改 event。 */
const observePrev = new Map();
function observeRound(event, options) {
  try {
    const opts = options || {};
    const dir = opts.dir || join(resolveDataDir(), "logs");
    mkdirSync(dir, { recursive: true });
    const sessionId = String((event && event.sessionID) || "");
    const session = hashText32(sessionId || "__global__");
    const sys = Array.isArray(event && event.system) ? event.system : [];
    const textOf = (s) => (typeof s === "string" ? s : String((s && s.text) || ""));
    const segments = sys.map((s) => {
      const t = textOf(s);
      const marker = ["[agent-memory-p0-rules]", "[agent-memory-context]", "<memory-hint"].find((x) => t.includes(x)) || "";
      return { marker, len: t.length, sha: hashText32(t) };
    });
    const systemSha = hashText32(sys.map(textOf).join("\n"));
    const prev = observePrev.get(session);
    const changed = !!prev && prev !== systemSha;
    const line = {
      at: new Date().toISOString(),
      session,
      agent: String((event && event.agent) || ""),
      systemSha,
      prevSha: prev || "",
      changed,
      segments,
      messages: Array.isArray(event && event.messages) ? event.messages.length : 0,
    };
    appendFileSync(join(dir, "system-observe.jsonl"), JSON.stringify(line) + "\n", "utf8");
    if (changed) {
      const cdir = join(dir, "system-observe-changes");
      mkdirSync(cdir, { recursive: true });
      writeFileSync(join(cdir, Date.now() + "-" + systemSha + ".json"), JSON.stringify({ at: line.at, session, prevSha: prev, systemSha, system: sys }, null, 2), "utf8");
      try {
        const kept = readdirSync(cdir)
          .filter((name) => name.endsWith(".json"))
          .sort();
        for (const name of kept.slice(0, Math.max(0, kept.length - 50))) unlinkSync(join(cdir, name));
      } catch {}
    }
    observePrev.set(session, systemSha);
    return line;
  } catch {
    return null;
  }
}

function ruleClauses(text) {
  const raw = String(text || "");
  const parts = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const numbered = parts.filter((s) => /^\d+[.、)]\s*/.test(s) || /^[-*]\s+/.test(s));
  const picked = numbered.length > 1 ? numbered : parts;
  return picked
    .map((s) => s.replace(/^\d+[.、)]\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter((s) => s && !/^全局铁律[：:]?$/.test(s));
}

function renderRulesDetailed(rules, opts) {
  // 1.5.5：预算/渲染唯一实现抽到 engine/p0-render.mjs（与导入报告共用）。
  return renderP0Lines(rules, opts);
}

function renderRules(rules, opts) {
  return renderRulesDetailed(rules, opts).text;
}

// T309 P2-1：插件运行期心跳——每 60s 至多一次 touch dataDir/runtime-hosts.json（onPrompt/onContext/onToolAfter 调用）。
let lastRuntimeHostTouchAt = 0;
async function touchPluginRuntimeHost(ctx) {
  try {
    const dd = sharedDataDirs.get(ctx);
    if (!dd) return;
    const now = Date.now();
    if (now - lastRuntimeHostTouchAt < 60000) return;
    lastRuntimeHostTouchAt = now;
    const mig = await import(new URL("./engine/migration-runtime.mjs", import.meta.url).href);
    mig.touchRuntimeHost({ dataDir: dd, host: "opencode-plugin", pid: process.pid, heartbeatAt: now, version: PLUGIN_VERSION });
  } catch {}
}

// T402：每轮 /goal 块（auto-hook 宿主；独立 goalBudgetTokens 槽与防复犯共用；不占 P0；非 active 不注入）。
async function buildGoalForCtx(ctx, opts, rb) {
  try {
    const active = await sGet(ctx, "meta:goal:active");
    if (!active || typeof active !== "object" || String(active.status || "active").toLowerCase() !== "active") return null;
    const { planGoalInjection, goalBudgetAudit } = await import(new URL("./engine/goal-runtime.mjs", import.meta.url).href);
    const plan = planGoalInjection({
      goal: active,
      host: "opencode",
      recurrenceBlock: rb ? { text: rb.text, tokens: rb.tokens, included: rb.included, omitted: rb.omitted, total: rb.total, capTokens: rb.capTokens, overflow: rb.overflow } : null,
      goalBudgetTokens: goalBudgetTokens(opts),
    });
    // 返回 plan 即使 goalBlock 为空（budget-exhausted 等）：onContext 需记录预算告警审计并提示，不静默。
    return plan && plan.mode === "auto-hook" ? { ...plan, audit: goalBudgetAudit(plan) } : null;
  } catch {
    return null;
  }
}

// T402 P2-1：将一次 /goal 注入计划写入 system（清旧 notice → 有目标块注入 [agent-memory-goal]，否则有 noticeBlock 注入 [agent-memory-goal-notice]；幂等）。
// 独立 marker，不占 goal 槽、不触碰 P0；返回 {kind:"goal"|"notice"|"none", applied, changed, tokens} 供 onContext 记日志与测试。
function applyGoalInjectionToSystem(system, gp, pendingConflict = null, opts: any = {}) {
  if (!Array.isArray(system)) return { kind: "none", applied: false, changed: false, tokens: 0, authApplied: false };
  const strip = (marker: string) => {
    for (let i = system.length - 1; i >= 0; i--) {
      const s = typeof system[i] === "string" ? system[i] : system[i] && typeof system[i].text === "string" ? system[i].text : "";
      if (s.includes(marker)) system.splice(i, 1);
    }
  };
  strip("[agent-memory-goal-notice]");
  strip("[agent-memory-goal-conflict]");
  strip("[agent-memory-goal-auth]");
  let result: any = { kind: "none", applied: false, changed: false, tokens: 0 };
  if (pendingConflict && typeof pendingConflict === "object" && pendingConflict.event === "goal.conflict.pending") {
    // T403 P1-1：待拍板冲突简报块（≤300 tokens；复用 goal 槽、替代旧目标块、不触 P0），让模型向用户转述 A–E 选择。
    strip("[agent-memory-goal]");
    // r3 P3-3：按槽剩余渲染（不扣减防复犯会超槽）；上限 min(300, slotLeft)，下限 12；装不下最小行时 slotOverflow 显式告警。
    const rawMax = Number(opts && opts.maxTokens);
    const maxTokens = Math.max(12, Math.min(300, Number.isFinite(rawMax) && rawMax >= 0 ? rawMax : 300));
    const slotLeft = Number.isFinite(Number(opts && opts.slotLeft)) ? Number(opts.slotLeft) : maxTokens;
    const cb = renderPendingConflictBlock(pendingConflict, { maxTokens });
    if (cb && cb.text) {
      const r = applySystemBlock(system, "[agent-memory-goal-conflict]", cb.text);
      result = { kind: "conflict", applied: r.applied === true, changed: r.changed === true, tokens: cb.tokens || 0, capTokens: cb.capTokens || maxTokens, slotOverflow: (cb.tokens || 0) > slotLeft || cb.overflow === true, confirmPending: cb.confirmPending === true };
    }
  } else if (gp && gp.goalBlock && typeof gp.goalBlock.text === "string" && gp.goalBlock.text) {
    const r = applySystemBlock(system, "[agent-memory-goal]", gp.goalBlock.text);
    result = { kind: "goal", applied: r.applied === true, changed: r.changed === true, tokens: gp.goalBlock.tokens || 0 };
  } else if (gp && gp.noticeBlock && typeof gp.noticeBlock.text === "string" && gp.noticeBlock.text) {
    const r = applySystemBlock(system, "[agent-memory-goal-notice]", gp.noticeBlock.text);
    result = { kind: "notice", applied: r.applied === true, changed: r.changed === true, tokens: gp.noticeBlock.tokens || 0 };
  }
  // r3 P2-2：有效用户授权令牌经独立 [agent-memory-goal-auth] 块交模型（一次性/2 分钟；不占 goal/P0 槽）。
  let authApplied = false;
  const atk = opts && opts.authToken && typeof opts.authToken === "object" ? opts.authToken : null;
  if (atk && atk.token && !atk.usedAt && Number(atk.expiresAt || 0) > Date.now()) {
    const ab = renderUserAuthTokenBlock(atk, { maxTokens: 120 });
    if (ab && ab.text) {
      const ar = applySystemBlock(system, "[agent-memory-goal-auth]", ab.text);
      authApplied = ar.applied === true;
    }
  }
  return { ...result, authApplied };
}

// T306 P1-1/P2-1：防复犯块读取。索引路径：读专用索引 meta:restraint:p:<pid>/s:<session>/g（全量，有界）；
// 仅当项目索引键缺失（旧库/手工数据）时做一次有界回退（每窗口最近 300 条，未读部分置 truncated→overflow），
// 回退后写回空/迁移索引，后续每轮只读索引（无防复犯记录的项目每轮仅 3 次索引键 sGet）。
function restraintIndexKeys(pid: string, sessionID: string): string[] {
  const keys = [`meta:restraint:p:${sanitizeKey(pid)}`];
  if (sessionID) keys.push(`meta:restraint:s:${sanitizeKey(sessionID)}`);
  keys.push("meta:restraint:g");
  return keys;
}

async function buildRestraintForCtx(ctx, sessionID: string, opts) {
  const rPid = projectIDOf(ctx);
  const projKey = `meta:restraint:p:${sanitizeKey(rPid)}`;
  const sameScope = (rec: Record<string, unknown>) => {
    const sc = rec.scope === "global" ? "global" : rec.scope === "session" ? "session" : "project";
    if (sc === "global") return true;
    if (sc === "session") return !!sessionID && String(rec.sessionID || "") === String(sessionID);
    return String(rec.projectID || "") === String(rPid);
  };
  const seen = new Set<string>();
  const recs: Record<string, unknown>[] = [];
  let indexedRead = 0;
  let storageGets = 0;
  const rawById = new Map<string, unknown[]>();
  for (const ik of restraintIndexKeys(rPid, sessionID)) {
    storageGets++;
    const rawIds = await sGet(ctx, ik);
    if (Array.isArray(rawIds)) rawById.set(ik, rawIds);
    if (!Array.isArray(rawIds)) continue;
    for (const rid of rawIds) {
      if (typeof rid !== "string" || seen.has(rid)) continue;
      seen.add(rid);
      storageGets++;
      const rr = await sGet(ctx, rid);
      if (rr && typeof rr === "object" && sameScope(rr as Record<string, unknown>)) {
        recs.push(rr as Record<string, unknown>);
        indexedRead++;
      }
    }
  }
  let recentRead = 0;
  let truncated = false;
  let source = indexedRead > 0 ? "index" : "none";
  if (!rawById.has(projKey)) {
    // P2-1：项目索引键缺失才回退（一次性迁移）：每窗口最多读最近 300 条（有界），未读部分置 truncated→overflow；
    // 回退后写回本域索引（无记录写空数组），后续每轮只读索引，不再扫描 recent。
    source = "recent";
    const rKeys = [recentKey(SCOPE_PROJECT, rPid), recentKey(SCOPE_GLOBAL, GLOBAL_OWNER)];
    if (sessionID) rKeys.push(recentKey(SCOPE_SESSION, sessionID));
    const RB = /^(correction|taboo|preference)$/;
    const foundProject: string[] = [];
    const foundGlobal: string[] = [];
    const foundSession: string[] = [];
    const addFound = (rec: Record<string, unknown>) => {
      if (rec.disabled === true) return;
      if (typeof rec.supersededBy === "string" && rec.supersededBy.trim()) return;
      if (rec.kind === "tool") return;
      // r3 P2-1：回退迁移与引擎/渲染同口径——仅带合法 confirmedBy 的防复犯记录入索引/防复犯块。
      if (rec.confirmedBy !== "user:cli" && rec.confirmedBy !== "user:gui") return;
      const cat = String(rec.category || "").toLowerCase();
      const tags = Array.isArray(rec.tags) ? (rec.tags as unknown[]).map((t) => String(t).toLowerCase()) : [];
      const isR = (RB.test(cat) || tags.some((t) => RB.test(t))) && (tags.includes("longterm") || String(rec.layer || "").toUpperCase() === "H");
      if (!isR || typeof rec.id !== "string") return;
      const sc = rec.scope === "global" ? "global" : rec.scope === "session" ? "session" : "project";
      if (sc === "global") foundGlobal.push(rec.id);
      else if (sc === "session") foundSession.push(rec.id);
      else foundProject.push(rec.id);
    };
    for (const wk of rKeys) {
      storageGets++;
      const ids = readRecentKeys(await sGet(ctx, wk));
      const tail = ids.slice(-300);
      if (ids.length > tail.length) truncated = true;
      for (const rid of tail) {
        if (seen.has(rid)) continue;
        seen.add(rid);
        storageGets++;
        const rr = await sGet(ctx, rid);
        if (rr && typeof rr === "object") {
          const rec = rr as Record<string, unknown>;
          recs.push(rec);
          recentRead++;
          if (sameScope(rec)) addFound(rec);
        }
      }
    }
    try {
      const mergeIdx = (ik: string, found: string[]) => {
        const prevRaw = rawById.get(ik);
        const prev = Array.isArray(prevRaw) ? prevRaw.filter((x) => typeof x === "string") : [];
        return [...new Set([...prev, ...found])].slice(-5000);
      };
      await sSet(ctx, projKey, mergeIdx(projKey, foundProject));
      if (foundGlobal.length || rawById.has("meta:restraint:g")) await sSet(ctx, "meta:restraint:g", mergeIdx("meta:restraint:g", foundGlobal));
      if (sessionID) {
        const mySessFound = foundSession.filter((id) => {
          const rr = recs.find((r) => r.id === id);
          return rr && sameScope(rr);
        });
        const sessKey = `meta:restraint:s:${sanitizeKey(sessionID)}`;
        if (mySessFound.length || rawById.has(sessKey)) await sSet(ctx, sessKey, mergeIdx(sessKey, mySessFound));
      }
    } catch {
      // 索引迁移写入失败不阻塞本轮注入
    }
  }
  const rb = renderRecurrenceBlock(recs as never, { budgetTokens: goalBudgetTokens(opts || {}), maxTokens: 200 });
  const overflow = rb.overflow === true || truncated === true;
  return { ...rb, overflow, source, indexedRead, recentRead, truncated, storageGets };
}

function renderBlock(records, total, now, opts, rules, p0Count = 0) {  const lines = [];
  let used = 0;
  const budget = opts && typeof opts.contextBudget === "number" ? opts.contextBudget : CONTEXT_BUDGET;
  const room = budget - CONTEXT_HEADROOM;
  // 1.4.4 评审修复（P1-3）：铁律最多占预算的 50%，历史召回保底 50%。
  // 总注入量仍受 contextBudget 硬上限约束 —— 缓存输入量零增长。
  const ruleLines = [];
  let ruleUsed = 0;
  const ruleCap = Math.max(200, Math.min(
    opts && typeof opts.rulesBudget === "number" ? opts.rulesBudget : 600,
    Math.floor(room * 0.5),
  ));
  for (const r of rules || []) {
    const title = clamp(r.title || "(无标题)", MAX_TITLE).replace(/\s+/g, " ");
    let body = String(r.text || "").replace(/\s+/g, " ").trim();
    const rawTitle = title.replace(/…\[已截断\]$/, "").trim();
    const coreTitle = titleCoreOf(title);
    for (const candidate of [rawTitle, coreTitle]) {
      if (candidate && candidate.length >= 4 && body.startsWith(candidate)) {
        body = body.slice(candidate.length).replace(/^[\s:：\-—]+/, "").trim();
        break;
      }
    }
    if (body.length > 300) body = body.slice(0, 300) + "…";
    const line = `- [铁律] ${title}${body && body !== title ? " :: " + body : ""}`;
    if (ruleUsed + line.length + 1 > ruleCap) break;
    ruleUsed += line.length + 1;
    ruleLines.push(line);
  }
  if (ruleUsed) used = ruleUsed; // 铁律先行占用
  const seenBlocks = new Set();
  const seenThemes = new Set();
  for (const record of records) {
    // P0 铁律只走 system，不再作为历史记忆重复注入。
    if (record && Number(record.priority) === 0) continue;
    // 1.4.7：旧格式蒸馏条目（【from:...】要点拼接 / 工具流水）信息密度低，不进入注入。
    if (record && /【from:|from:workbuddy|要点（蒸馏自/.test(String(record.title || ""))) continue;
    if (record && Number(record.priority) === 3) {
      const t = String(record.title || "");
      const body = String(record.text || "");
      if (/^(shell|grep|read|edit|write|glob|task|bash)$/i.test(t) || /<shell id=|^\s*调用:|^\s*结果:/.test(body)) continue;
    }
    if (record && record.scope === SCOPE_GLOBAL && record.kind === FACT_KIND) {
      const tags = Array.isArray(record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
      if (tags.includes("iron") || tags.includes("rule") || tags.includes("铁律") || tags.includes("p0")) continue;
    }
    const day = new Date(typeof record.ts === "number" ? record.ts : now)
      .toISOString()
      .slice(0, 10);
    const title = clamp(record.title || "(无标题)", MAX_TITLE).replace(/\s+/g, " ");
    let body = String(record.text || "").replace(/\s+/g, " ").trim();
    // 蒸馏条目常带“【general】专题整合（N 条…）： - - ”前缀，注入前清掉，避免占 token 且难读。
    const prio = Number(record.priority);
    if (prio >= 1 && prio <= 3) {
      body = body.replace(/^【[^】]{1,40}】[^：:]{0,80}[：:]\s*/, "");
      body = body.replace(/^(?:\s*-\s*)+/, "").replace(/\s+-\s+-\s+/g, " ");
      // 同一主题的 P1/P2/P3 只注入排序最高的一条，避免同一内容跨层重复。
      const theme = titleCoreOf(title).toLowerCase();
      if (theme && seenThemes.has(theme)) continue;
      if (theme) seenThemes.add(theme);
    }
    // 去重：同主题/同正文的蒸馏条目（P1/P2/P3）只保留排序最高的一条，避免重复烧 token。
    const sig = (titleCoreOf(title) + "|" + body.slice(0, 180))
      .toLowerCase()
      .replace(/\d+/g, "#")
      .replace(/[\s\p{P}]+/gu, "");
    if (seenBlocks.has(sig)) continue;
    seenBlocks.add(sig);
    const recScope = scopeOfRecord(record);
    const tag = recScope === SCOPE_GLOBAL ? "[全局]" : recScope === SCOPE_SESSION ? "[会话]" : "[项目]";
    const head = `- [${day}] (${record.kind || "note"}) ${tag} ${title}`;
    // 正文开头往往就是标题；已放进 head 的不再重复（先剥 clamp 后缀与 id 前缀再比对）
    const rawTitle = title.replace(/…\[已截断\]$/, "").trim();
    const coreTitle = titleCoreOf(title);
    for (const candidate of [rawTitle, coreTitle]) {
      if (candidate && candidate.length >= 4 && body.startsWith(candidate)) {
        body = body.slice(candidate.length).replace(/^[\s:：\-—]+/, "").trim();
        break;
      }
    }
    // 1.4.7：单条正文上限按剩余预算动态给足（单条最多 800），避免长条目被 300/500 截断。
    const perItem = Math.max(200, Math.min(record.kind === "user" ? 240 : 800, Math.floor(room / Math.max(1, records.length)) - 40));
    const bodyLimit = perItem;
    if (body.length > bodyLimit) {
      // 句级截断：优先在句号/分号/换行处切，避免半句话。
      const cut = body.slice(0, bodyLimit);
      const lastStop = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("；"), cut.lastIndexOf(";"), cut.lastIndexOf("\n"));
      body = (lastStop > bodyLimit * 0.6 ? cut.slice(0, lastStop + 1) : cut) + "…";
    }
    const block = body ? `${head}\n  ${body}` : head;
    const remain = room - used - 2;
    if (remain < 80) break;
    if (block.length > remain) {
      // 1.4.7 三轮：预算不足时整条丢弃，不再半句截断末条 —— 截断后的条目既占预算又不可读。
      continue;
    }
    used += block.length + 2;
    lines.push(block);
  }
  if (!lines.length && !ruleLines.length) return "";
  const header = `<memory source="${PLUGIN_ID}" version="${PLUGIN_VERSION}" shown="${lines.length}" rules="${p0Count + ruleLines.length}" matched="${records.length}" total="${total}">\n`;
  const ruleSection = ruleLines.length ? `铁律（必须无条件遵守，任何情况下不得违反）：\n${ruleLines.join("\n")}\n` : "";
  const histSection = lines.length ? `历史记忆（可能过时，按需核实）：\n${lines.join("\n")}\n` : "";
  return header + ruleSection + histSection + `</memory>`;
}

// ─────────────────────────────── 钩子实现 ───────────────────────────────

async function onPrompt(ctx, event) {
  try {
    void touchPluginRuntimeHost(ctx);
    if (!event) return;
    const sessionID = String(event.sessionID || "");
    const messageID = String(event.messageID || "");
    const rawPromptText = event.prompt && typeof event.prompt.text === "string" ? event.prompt.text : "";
    // 1.5.13：捕获前剥离 handoff 标记段，避免把注入块当用户话语回写。
    const text = stripConclHandoffMarkers(rawPromptText);

    // 1.5.13：记录 prompt（/goal 命令同样记录；原实现位于 /goal 分支之后会漏记，按 T402 r3 P3-3 前移）。
    rememberPrompt(sessionID, text);

    // T403：存在待拍板目标冲突时，仅当用户文本给出明确决定（A/B/C/D+要求/E 取消）才应用；否则消息继续普通流程（让 LLM 问用户）。
    try {
      const pendingConflict = await sGet(ctx, "meta:goal:conflict-pending");
      if (pendingConflict && typeof pendingConflict === "object" && pendingConflict.event === "goal.conflict.pending" && !/^\s*\/goal(?:\s|$)/.test(text)) {
        const gcf = await import(new URL("./engine/goal-conflict.mjs", import.meta.url).href);
        const memAdapter = { getMeta: (k) => sGet(ctx, k), setMeta: (k, v) => sSet(ctx, k, v), flush: () => {} };
        const rr = await gcf.resolveConflictFromUserText(memAdapter, text, { actor: "user:opencode-prompt", userConfirmed: true, requireConfirm: true, now: Date.now() });
        if (rr && rr.ok) {
          if (rr.needsConfirm) {
            flog("目标冲突决定待确认（取消/采用新需二次确认，不写 active）", { choice: rr.choice, prompt: rr.confirmPrompt, next: rr.next });
            return;
          }
          flog("目标冲突已按用户决定处理（七要素拍板记录）", { action: rr.action, outcome: rr.outcome, goalId: rr.goal && rr.goal.goalId, status: rr.goal && rr.goal.status, revision: rr.goal && rr.goal.revision, choice: rr.choice, confirmed: rr.confirmed === true, conflictTypes: rr.resolution && rr.resolution.conflictTypes });
          return;
        }
        if (rr && rr.code && rr.code !== "NO_USER_DECISION") flog("目标冲突决定未应用（继续等待/不擅自继续）", { code: rr.code, message: rr.message || "" });
      }
    } catch (err) {
      flog("目标冲突决定处理异常（已吞掉，不擅自继续）", String(err));
    }

    // T404：验收确认 / 撤销验收重开 / 取消目标（插件用户直接消息通道；同一用户授权 actor=user:opencode-prompt）。
    try {
      const activeLife = await sGet(ctx, "meta:goal:active");
      if (activeLife && typeof activeLife === "object" && activeLife.goalId && !/^\s*\/goal(?:\s|$)/.test(text)) {
        const gl = await import(new URL("./engine/goal-lifecycle.mjs", import.meta.url).href);
        const memLife = { getMeta: (k) => sGet(ctx, k), setMeta: (k, v) => sSet(ctx, k, v), flush: () => {} };
        const nowLife = Date.now();
        // 0) r3 P2-2：用户授权命令（授权完成/验收/取消/重开目标 [goalId]）→ 签发一次性 userConfirmToken（2 分钟；经 system [agent-memory-goal-auth] 块交模型，MCP memory_goal_* 携带 userConfirmToken）。
        const acmd = gl.parseUserAuthorizationCommand(text);
        if (acmd && acmd.matched) {
          const authGoalId = acmd.goalId || activeLife.goalId;
          const tk = await gl.issueUserConfirmToken(memLife, { goalId: authGoalId, actions: [acmd.action], actor: "user:opencode-prompt", now: nowLife, ttlMs: 120000 });
          if (tk && tk.ok) flog("用户授权命令：已签发一次性 userConfirmToken（2 分钟；经 system [agent-memory-goal-auth] 块交模型）", { action: acmd.action, goalId: authGoalId, expiresAt: tk.record.expiresAt });
          else flog("用户授权命令未签发", { code: tk && tk.code, action: acmd.action });
          return;
        }
        // 1) 验收确认：仅 awaiting_acceptance 且用户明确肯定（绑定当前 goalId+revision）→ goal_complete（accepted/停注入/归档）
        if (activeLife.status === "awaiting_acceptance") {
          const pr = gl.parseAcceptanceReply(text, { goal: activeLife, asked: activeLife.acceptanceAsked, goalId: activeLife.goalId, revision: activeLife.revision, now: nowLife });
          if (pr && pr.confirmed) {
            const done = await gl.completeGoal(memLife, { goalId: activeLife.goalId, revision: activeLife.revision, actor: "user:opencode-prompt", userConfirmed: true, text, now: nowLife });
            if (done && done.ok) {
              flog("目标验收确认：goal_complete → accepted/停止注入/归档（归档前快照已写，P2-CONFIRM→P2-CANCEL）", { goalId: done.goal.goalId, revision: done.goal.revision, archived: done.archived, phasePath: done.phasePath });
              return;
            }
            flog("验收确认未生效（保持等待）", { code: done && done.code, reason: done && done.reason });
          } else {
            // r3 P2-1：否定/继续回复（如“还没有，继续做第三步”“未达成”）→ 清 acceptanceAsked、回到 active 继续执行（重新注入目标块）。
            const dc = gl.parseAcceptanceDecline(text);
            if (dc && dc.matched) {
              const rs = await gl.resumeAcceptance(memLife, { goalId: activeLife.goalId, revision: activeLife.revision, actor: "user:opencode-prompt", text, now: nowLife });
              if (rs && rs.ok) flog("验收未达成/继续：否定/继续回复 → 清除 acceptanceAsked、回到 active 继续执行（重新注入目标块）", { goalId: rs.goal.goalId, revision: rs.revision, backTo: rs.backTo, cleared: rs.acceptanceAskedCleared === true });
              else flog("验收否定/继续回复未生效", { code: rs && rs.code });
              return;
            }
            if (/(验收|达成|通过|可以了|完成)/.test(text)) flog("验收确认不成立（需明确肯定语义，模糊/反问不算确认）", { reason: pr && pr.reason });
          }
        }
        // 2) 撤销验收 / 重开目标 → goal_reopen（保留 accepted 审计、revision+1、重新注入）
        const rp = gl.parseReopenText(text);
        if (rp && rp.matched) {
          const rr = await gl.reopenGoal(memLife, { goalId: activeLife.goalId, actor: "user:opencode-prompt", userConfirmed: true, text, now: nowLife });
          if (rr && rr.ok) {
            flog("撤销验收/重开目标：goal_reopen → active（revision+1，原 accepted 审计保留，重新注入）", { goalId: rr.goal.goalId, revision: rr.goal.revision, previousRevision: rr.previousRevision, auditPreserved: rr.auditPreserved });
          } else {
            flog("重开目标未应用", { code: rr && rr.code, goalId: activeLife.goalId });
          }
          return;
        }
        // 3) 取消目标命令（“取消目标 [goalId]”/“停止目标 [goalId]”整句；任一宿主会话均可发，由 master/账本入口校验归属与用户授权）
        const cp = gl.parseCancelCommand(text);
        if (cp && cp.matched && ["active", "awaiting_acceptance", "cancel_requested"].includes(String(activeLife.status))) {
          const targetId = cp.goalId || activeLife.goalId;
          const cr = await gl.cancelGoal(memLife, { goalId: targetId, actor: "user:opencode-prompt", issuedBy: { sessionId: sessionID, host: "opencode", channel: "prompt" }, reason: text.slice(0, 120), now: nowLife });
          if (cr && cr.ok) {
            flog("取消目标：request_cancel→层 A 围栏（≤10s，立即生效）→分支安全点/终态（不归档 accepted）", { goalId: targetId, status: cr.status, checkpoint: cr.checkpoint, fenceEffectiveMs: cr.fence && cr.fence.fenceEffectiveMs, crossSession: cr.request && cr.request.crossSession });
          } else {
            flog("取消目标被拒绝（归属/权限/状态校验；已审计）", { code: cr && cr.code, goalId: targetId });
          }
          return;
        }
      }
    } catch (err) {
      flog("目标验收/取消/重开处理异常（已吞掉）", String(err));
    }

    // T402：用户直接消息通道 /goal → 显式 channel=user-direct 解析并激活 master 目标（不冒充宿主包装；不按普通提问自动捕获）。
    // 注：/goal 命令激活后直接 return，不进入普通捕获，也不触发 autoConclusion 会话同步（命令消息不作为会话结论同步来源）。
    if (/^\s*\/goal(?:\s|$)/.test(text)) {
      try {
        const { parseGoalInput } = await import(new URL("./engine/goal-parser.mjs", import.meta.url).href);
        const parsed = parseGoalInput({ text, host: "opencode", channel: "user-direct", sessionId: sessionID, projectId: projectIDOf(ctx) });
        if (parsed && parsed.ok) {
          const gr = await import(new URL("./engine/goal-runtime.mjs", import.meta.url).href);
          const gcf = await import(new URL("./engine/goal-conflict.mjs", import.meta.url).href);
          const prev = await sGet(ctx, gr.GOAL_ACTIVE_META_KEY).catch(() => null);
          const memAdapter = { getMeta: (k) => sGet(ctx, k), setMeta: (k, v) => sSet(ctx, k, v), flush: () => {} };
          // T403 P2-3：插件 /goal 分支改走引擎 activateGoalWithConflictCheck（与纯函数同一套冲突/幂等/覆盖逻辑，避免重发同目标覆盖丢 revision/合并约束）。
          const act = await gcf.activateGoalWithConflictCheck(memAdapter, prev && typeof prev === "object" && prev.status === "active" ? prev : null, parsed, { now: Date.now(), actor: "user:opencode-prompt" });
          if (act && act.ok) {
            if (act.needsUserDecision) {
              flog("目标冲突待用户拍板（不自行覆盖，七要素门禁）", { existingGoalId: prev && prev.goalId, incomingGoalId: act.pending && act.pending.incomingGoalId, types: act.conflict && act.conflict.types, gate: act.clarification && act.clarification.gate, actionsBlocked: act.clarification && act.clarification.actionsBlocked, briefValid: act.clarification && act.clarification.ok });
            } else if (act.next === "keep-existing-same-goal") {
              // 幂等：同目标重复 / 同文本同哈希跨会话（仅更新 sessionId；revision、合并约束、userDecision 保留不丢）。
              flog("/goal 幂等：保留现有目标（revision/约束不变）", { goalId: act.goal && act.goal.goalId, revision: act.goal && act.goal.revision, sessionUpdated: act.sessionUpdated === true, idempotent: act.idempotent === true });
            } else if (act.goal) {
              await sSet(ctx, gr.GOAL_ACTIVE_META_KEY, act.goal);
              flog("激活 /goal（发起者=master）", { goalId: act.goal.goalId, revision: act.goal.revision, source: act.goal.quoteSource, prevGoalId: prev && prev.goalId ? prev.goalId : "", replaced: !!(prev && prev.goalId && prev.goalId !== act.goal.goalId), next: "每轮 [agent-memory-goal] 注入" });
            }
          } else {
            flog("/goal 激活未应用（不激活、不落普通记忆）", { code: act && act.code, reason: act && act.reason, sessionID });
          }
        } else {
          // P3-5：解析失败不静默（记录原因，不激活、不落普通记忆）。
          flog("/goal 解析失败（不激活、不落普通记忆）", { kind: parsed && parsed.kind, reason: parsed && parsed.reason, sessionID });
        }
      } catch (err) {
        flog("/goal 激活异常（已吞掉）", String(err));
      }
      return;
    }

    const opts = await memoryOptions(ctx);
    if (opts.autoConclusion === "on") await maybeSyncOpenCodeConversations(ctx, opts, "opencode-prompt");
    const mode = opts.autoCapture || "off";
    if (mode === "off") {
      flog("prompt 跳过（自动捕获关闭）", { sessionID });
      return;
    }
    if (!text || !text.trim()) {
      flog("prompt 跳过（空）", { sessionID });
      return;
    }
    // 1.4.7：宿主注入块（目标提示/工具包装/记忆块）不是用户话语，不落库。
    if (isHostInjectedText(text)) {
      flog("prompt 跳过（宿主注入块）", { sessionID });
      return;
    }
    if (mode === "prompt" && compactLength(text) < MIN_PROMPT_CHARS) {
      flog("prompt 跳过（过短）", { sessionID, len: compactLength(text) });
      return;
    }

    // 非 exactly-once：并发/重试会重复触发，按 messageID 去重
    if (messageID && (await seenRecently(ctx, SEEN_PROMPT_PREFIX + sessionID, messageID))) {
      flog("prompt 去重命中", { sessionID, messageID });
      return;
    }
    // 1.5.12 P0 第二批：每项目每日自动捕获上限（默认 30），超限停止并记录日志。
    try {
      const qPid = projectIDOf(ctx);
      const recent = await loadRecentRecords(ctx, sessionID);
      if (countAutoCaptureToday(recent, { pid: qPid, now: Date.now() }) >= autoCaptureDailyLimit(opts)) {
        flog("prompt 跳过（每日配额已满）", { pid: qPid, limit: autoCaptureDailyLimit(opts) });
        return;
      }
    } catch {}

    const captureTags = [...tokenize(text).slice(0, 6), "auto-capture"];
    const ttlDays = autoCaptureTtlDays(opts);
    const expiresAt = Date.now() + ttlDays * 86400000;
    const gate = checkAutoCapture({
      text,
      kind: "note",
      priority: 4,
      scope: "project",
      ephemeral: true,
      maxTtlDays: ttlDays,
      expiresAt,
      tags: captureTags,
    });
    if (!gate.ok) {
      flog("prompt 跳过（自动捕获闸门）", { sessionID, code: gate.code });
      return;
    }
    const captured = await addEntry(ctx, {
      sessionID,
      kind: "note",
      priority: 4,
      ephemeral: true,
      expiresAt,
      // 与 context 钩子的兜底捕获使用同一个确定性 key：
      // 两条路径谁先写谁生效，另一条会被 key 检查挡住，不会出现同一条两遍。
      dedupeKey: `u:${sessionID}:${shortHash(text)}`,
      title: firstLine(text),
      text,
      tags: captureTags,
    });
    if (captured && activeDataDir) {
      const ident = projectIdentityOf(ctx);
      maybeAutoDistill(activeDataDir, (ident && ident.root) || (ctx && ctx.location && ctx.location.directory) || "");
    }
  } catch (err) {
    flog("prompt 钩子异常（已吞掉）", String(err));
  }
}

function buildSkipSet() {
  const set = new Set(DEFAULT_SKIP_TOOLS);
  const extra = process.env.LOCAL_MEMORY_SKIP_TOOLS;
  if (typeof extra === "string" && extra.trim()) {
    for (const item of extra.split(",")) {
      const name = item.trim();
      if (name) set.add(name);
    }
  }
  return set;
}

function resultText(result) {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    if (typeof result.content === "string") return result.content;
    if (Array.isArray(result.content)) {
      const parts = [];
      for (const part of result.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
        else if (part.type === "file") parts.push(`[file ${part.name || part.uri || ""}]`);
      }
      if (parts.length) return parts.join("\n");
    }
    if (result.output !== undefined) return safeJson(result.output, MAX_TEXT);
  }
  return safeJson(result, MAX_TEXT);
}

/** 1.4.3：插件版本（project-meta.json 为唯一来源，package.json 兜底），写入每条记录的 runtime.version。 */
function pluginVersion() {
  try {
    const meta = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "project-meta.json"), "utf8"));
    if (meta && typeof meta.version === "string" && meta.version) return meta.version;
  } catch {
    // project-meta 不可读时回退 package.json
  }
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8"));
    if (pkg && typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {
    // 版本读取失败不影响写入
  }
  return "0.0.0";
}
const PLUGIN_VERSION = pluginVersion();

function errorText(error) {
  if (error === undefined || error === null) return "";
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const message = typeof error.message === "string" ? error.message : "";
    const metadata = error.metadata !== undefined ? safeJson(error.metadata, 900) : "";
    const detail = error.error !== undefined ? safeJson(error.error, 900) : "";
    return [message, detail, metadata].filter((s) => s && s.length > 0).join(" | ") || safeJson(error, 900);
  }
  return safeJson(error, 900);
}

function onToolAfter(ctx, event, skipSet) {
  return (async () => {
    try {
      void touchPluginRuntimeHost(ctx);
      if (!event) return;
      const tool = String(event.tool || "");
      if (!tool) return;
      if (skipSet.has(tool)) {
        flog("execute.after 跳过噪音工具", tool);
        return;
      }
      const sessionID = String(event.sessionID || "");
      const callID = String(event.id || "");
      if (callID && (await seenRecently(ctx, SEEN_TOOL_PREFIX + sessionID, callID))) {
        flog("execute.after 去重命中", { tool, callID });
        return;
      }
      // 1.6.0 修复轮 F1：完整预算（入参 ≤2000、结果 ≤1500/错误 ≤800、总 ≤4000），成功也写结果；
      // 工具流水归 A 层 + TTL + tool-log 标签，不进 M 层/不占普通计数。
      const opts = await memoryOptions(ctx);
      if (!toolLogEnabled(opts)) {
        flog("execute.after 跳过：toolLogEnabled=false", tool);
        return;
      }
      const status = event.status === "completed" ? "completed" : "error";
      const payload =
        status === "completed" ? resultText(event.result) : errorText(event.error);
      if (compactLength(payload) < 2) {
        flog("execute.after 跳过（结果为空）", tool);
        return;
      }
      try {
        const qPid = projectIDOf(ctx);
        const tkeys = readRecentKeys(await sGet(ctx, toolLogWindowKey(SCOPE_PROJECT, qPid)));
        const trecs = [];
        for (const tk of tkeys) {
          const r = await sGet(ctx, tk);
          if (r && typeof r === "object") trecs.push(r);
        }
        if (countToolLogToday(trecs, { pid: qPid, now: Date.now() }) >= toolLogDailyLimit(opts)) {
          flog("tool-log 跳过（每日配额已满）", { pid: qPid, limit: toolLogDailyLimit(opts) });
          return;
        }
      } catch {}
      const inputJson = safeJson(event.input, 12000);
      const text = formatToolLogText({ input: inputJson, result: payload, status });
      const ttlDays = toolLogTtlDays(opts);
      const expiresAt = Date.now() + ttlDays * 86400000;
      await addEntry(ctx, {
        sessionID,
        kind: "tool",
        priority: 4,
        ephemeral: true,
        expiresAt,
        layer: TOOL_LAYER,
        dedupeKey: callID ? `t:${sessionID}:${callID}` : "",
        title: `${tool} · ${status}`,
        text,
        tags: [tool, status, TOOL_LOG_TAG],
      });
    } catch (err) {
      flog("execute.after 钩子异常（已吞掉）", String(err));
    }
  })();
}

async function onContext(ctx, event) {
  try {
    void touchPluginRuntimeHost(ctx);
    if (!event) return;
    const hasSystem = Array.isArray(event.system);
    const msgs = Array.isArray(event.messages) ? event.messages : [];
    if (!hasSystem && !msgs.length) return;
    if (!hasStore(ctx)) return;

    const sessionID = String(event.sessionID || "");
    const opts = await memoryOptions(ctx);
    // 1.5.13：每轮入口在召回前同步本机宿主会话结论（autoConclusion=off 时跳过；异常不影响 prompt）。
    if (opts.autoConclusion === "on") await maybeSyncOpenCodeConversations(ctx, opts, "opencode-context");
    // 1.4.8 整改（T01）：常驻 system 观测。只读取，不修改任何字段；失败静默。
    observeRound(event);
    try {
      const now = Date.now();
      if (now - lastSweepCheck > 60000) {
        lastSweepCheck = now;
        maybeSweep(resolveDataDir());
      }
    } catch {
      // 清理调度失败不影响注入
    }
    const rawUserTexts = collectUserTexts(msgs, 5);
    const userTexts = rawUserTexts.map((t) => stripConclHandoffMarkers(t)).filter((t) => t && t.trim());

    // 兜底捕获：本前端（Code Mode 宿主）不触发 session.prompt 钩子（实测 0 次），
    // 用户消息改由本钩子落库，按文本 hash + sessionID 去重。
    // 必须在注入之前执行，避免把 memory 块当成用户消息。
    await captureUserMessages(ctx, sessionID, userTexts);

    const effectivePid = opts.isolate ? projectIDOf(ctx) : GLOBAL_OWNER;
    // P0 铁律进 system，且不受 contextGate 影响：每轮必须在场。
    // 1.4.8（P0 级修复）：会话级快照 —— 同一会话从首轮到末轮沿用同一份字节；
    // 只有 meta:rules 集合签名变化（用户/CLI 显式增删）才换文本；读取失败一律沿用快照。
    const loaded = await loadIronRules(ctx, effectivePid);
    const snapKey = ironSnapKey(sessionID);
    let ruleText = "";
    let ironCount = 0;
    if (loaded && loaded.ok) {
      const prev = IRON_SNAP.get(snapKey) || loadIronSnapshot(snapKey);
      if (!prev || prev.sig !== loaded.sig) {
        const rendered = renderRulesDetailed(loaded.rules, opts);
        ruleText = rendered.text;
        ironCount = loaded.rules.length;
        if (rendered.over) flog("P0 超预算（禁止静默截断）", { tokens: rendered.tokens, budget: rendered.budget, included: rendered.included, total: rendered.total });
        rememberIronSnapshot(snapKey, { sig: loaded.sig, text: ruleText, count: ironCount, rules: loaded.rules });
        // 1.4.8 整改（T06）：同一份文本同时落盘，宿主重载/重启后可恢复。
        saveIronSnapshot(snapKey, { sig: loaded.sig, text: ruleText, count: ironCount });
        flog("P0 铁律快照更新", { sig: loaded.sig, rules: ironCount, chars: ruleText.length, tokens: rendered.tokens, over: rendered.over });
      } else {
        ruleText = prev.text;
        ironCount = prev.count;
        flog("P0 铁律沿用会话快照", { sig: prev.sig, chars: ruleText.length });
      }
    } else {
      const prev = IRON_SNAP.get(snapKey) || loadIronSnapshot(snapKey);
      if (prev) {
        ruleText = prev.text;
        ironCount = prev.count;
        flog("P0 读取失败，沿用会话快照", { sig: prev.sig, chars: ruleText.length });
      } else if (lastIronRuleText) {
        ruleText = lastIronRuleText;
        ironCount = lastIronRuleCount;
        flog("P0 读取失败，沿用上一轮文本", { chars: ruleText.length });
      } else {
        flog("P0 读取失败且无快照（本轮跳过）");
      }
    }
    lastIronRuleText = ruleText;
    lastIronRuleCount = ironCount;
    if (ruleText) {
      const marker = "[agent-memory-p0-rules]";
      let p0Changed = null;
      if (hasSystem) {
        // 1.4.7：字节级稳定 —— 文本没变就不动 system 数组（一个字节都不改），
        // 并且绝不再把铁律 prepend/unshift 进 messages（会被持久化进会话存储，改写历史前缀）。
        const r = applySystemBlock(event.system, marker, ruleText);
        p0Changed = r.changed;
        if (!r.applied) flog("P0 写入 system 失败（跳过）");
      } else {
        flog("无 system 通道：P0 本轮跳过（拒绝改写 messages 前缀）");
      }
      const firstClause = ruleText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.startsWith("- [铁律]")) || "";
      flog("P0 铁律注入 system", {
        rules: ironCount,
        chars: ruleText.length,
        changed: p0Changed,
        first: String((loaded && loaded.rules && loaded.rules[0] && loaded.rules[0].title) || "").slice(0, 24),
        firstClause: firstClause.slice(0, 48),
      });
    }
    // T306：每轮防复犯块（独立 goalBudgetTokens 槽 ≤200 tokens；不占/不挤 P0 预算，P0 块与 ruleText 原样不动）。
    let restraintBlockForGoal = null;
    try {
      if (hasSystem) {
        const rb = await buildRestraintForCtx(ctx, sessionID, opts);
        restraintBlockForGoal = rb;
        if (rb && rb.text) {
          const r = applySystemBlock(event.system, "[agent-memory-restraint]", rb.text);
          if (!r.applied) flog("防复犯块写入 system 失败（跳过）");
          else flog("防复犯块注入 system（独立 goalBudgetTokens 槽，不占 P0）", { tokens: rb.tokens, included: rb.included, omitted: rb.omitted, overflow: rb.overflow, cap: rb.capTokens, source: rb.source });
        }
      }
    } catch {
      // 防复犯注入失败不影响 P0 与历史召回
    }
    // T402：auto-hook 每轮 /goal 块（≤300 tokens；与防复犯共用独立 goalBudgetTokens 槽；不占/不挤 P0；无活动目标不注入）。
    // P2-1：预算耗尽/不足时 goalBlock 为空，改写独立 [agent-memory-goal-notice] 提示行（≤40 tokens，不占槽），避免目标消失而用户不知情。
    try {
      if (hasSystem) {
        const gp = await buildGoalForCtx(ctx, opts, restraintBlockForGoal);
        if (gp && gp.audit) flog("目标块预算告警（审计）", gp.audit);
        const pcPend = await sGet(ctx, "meta:goal:conflict-pending");
        const pendingConflict = pcPend && typeof pcPend === "object" && pcPend.event === "goal.conflict.pending" ? pcPend : null;
        // r3 P2-2：有效用户授权令牌（一次性/2 分钟）→ [agent-memory-goal-auth] 块交模型（用于 MCP memory_goal_* 的 userConfirmToken）。
        const authTokRec = await sGet(ctx, "meta:goal:user-token");
        const authToken = authTokRec && typeof authTokRec === "object" && authTokRec.token && !authTokRec.usedAt && Number(authTokRec.expiresAt || 0) > Date.now() ? authTokRec : null;
        // T403 r3 P3-3：冲突块按“独立槽剩余 = goalBudgetTokens - 防复犯 tokens”渲染（防复犯优先保留，不占/不挤 P0）。
        const recTokens = restraintBlockForGoal && restraintBlockForGoal.tokens ? restraintBlockForGoal.tokens : 0;
        const slotLeft = Math.max(0, goalBudgetTokens(opts) - recTokens);
        const gi = applyGoalInjectionToSystem(event.system, gp, pendingConflict, { maxTokens: Math.min(300, slotLeft), slotLeft, authToken });
        if (gi.kind === "conflict") {
          if (!gi.applied) flog("目标冲突待拍板块写入 system 失败（跳过）");
          else flog("目标冲突待拍板块注入 system（T403：请向用户转述 A–E；按剩余槽渲染，不占 P0）", { tokens: gi.tokens, cap: gi.capTokens, slotLeft, recTokens, slotOverflow: gi.slotOverflow === true, confirmPending: gi.confirmPending === true, existingGoalId: pendingConflict && pendingConflict.existingGoal && pendingConflict.existingGoal.goalId, incomingGoalId: pendingConflict && pendingConflict.incomingGoal && pendingConflict.incomingGoal.goalId, types: pendingConflict && pendingConflict.conflict && pendingConflict.conflict.types });
        } else if (gi.kind === "goal") {
          if (!gi.applied) flog("/goal 块写入 system 失败（跳过）");
          else flog("/goal 块注入 system（T402 独立槽，不占 P0）", { mode: gp.mode, tokens: gp.goalBlock.tokens, cap: gp.goalBlock.capTokens, overflow: gp.goalBlock.overflow, allocationOk: gp.allocation && gp.allocation.ok, active: gp.active });
        } else if (gi.kind === "notice") {
          if (!gi.applied) flog("/goal 未注入提示写入 system 失败（跳过）");
          else flog("/goal 未注入提示写入 system（预算不足显式告警，不占槽）", { tokens: gp.noticeBlock.tokens, warning: gp.warning, tip: gp.tip });
        }
        if (gi.authApplied && authToken) flog("用户授权令牌块注入 system（[agent-memory-goal-auth]；一次性/2 分钟；不占 goal/P0 槽）", { action: authToken.actions && authToken.actions.join("/"), goalId: authToken.goalId, expiresAt: authToken.expiresAt });
      }
    } catch {
      // /goal 注入失败不影响 P0/防复犯/历史召回
    }
    // 1.5.6 C3：P0 skill 索引常驻 system（会话级字节稳定；registry 变更才换文本）。
    try {
      const skillIndexText = activeDataDir ? skillIndexSnapshot(activeDataDir) : "";
      if (skillIndexText && hasSystem) {
        const r = applySystemBlock(event.system, "[agent-memory-skill-index]", skillIndexText);
        if (!r.applied) flog("skill 索引写入 system 失败（跳过）");
      }
    } catch {
      // skill 索引失败不影响 P0 铁律与记忆注入
    }
    // 1.4.2 低频门控：默认每 8–30 轮才注入一次；contextGate=false 可恢复旧行为。
    const modelId = readModelId(event);
    const agentId = String((event && event.agent) || "opencode");
    const earlyQuery = String(userTexts[0] || lastPrompt.get(sessionID) || "");
    const mode = intentModeOf(earlyQuery);
    // 1.5.13：首轮/继续前文 handoff 候选（独立于普通召回池；仅内存挑选，未实际注入不写状态）。
    const firstTurnInProcess = !injectGate.has(sessionID || "__global__");
    let handoff: any = null;
    if (opts.autoConclusion === "on" && activeDataDir && mode !== "chat" && !isSmallTalk(earlyQuery)) {
      try {
        handoff = await pickConclHandoffForContext({
          ctx,
          opts,
          sessionID,
          userTexts,
          query: earlyQuery,
          msgs,
          firstTurnInProcess,
        });
      } catch {
        handoff = null;
      }
    }
    const promptTokens = estimatePromptTokens(msgs, event.system) + CONTEXT_PROMPT_BASELINE;
    // 1.4.8 整改（2026-12-07）：长上下文冻结。已有注入基线时本轮不注入；system 不再承载记忆块（T07 已迁到消息通道），
    // 旧块作为历史消息留在原处、不回改 —— 所以这里什么都不写，字节才稳定。
    const heldBlock = ledgerOf(sessionID || "__global__").text;
    if (shouldFreezeForLongContext(opts, promptTokens, !!heldBlock)) {
      flog("context 长上下文冻结", { promptTokens, threshold: opts.freezeAfterTokens, hold: heldBlock.length });
      return;
    }
    const gate = opts.contextGate ? injectDecision(sessionID, promptTokens, modelId, agentId, mode) : null;
    if (mode === "chat") {
      flog("context 跳过（闲聊模式，仅 P0）", { sample: earlyQuery.slice(0, 40) });
      return;
    }
    if (gate && !gate.inject) {
      // 1.4.8 整改（2026-12-07）：跳过 = 不注入。不写 system、不回改历史（旧块已在历史里），字节稳定。
      flog("context 低频跳过（P0 已注入）", {
        promptTokens,
        since: gate.since,
        refresh: gate.plan.refreshTokens,
        rounds: gate.rounds,
      });
      if (handoff) await appendConclHandoffOnly(msgs, handoff);
      return;
    }

    let query = "";
    for (const text of userTexts) {
      if (tokenize(text).length) {
        query = text;
        break;
      }
    }
    if (!query) query = userTexts[0] || lastPrompt.get(sessionID) || "";
    const tokens = tokenize(query);
    if (!tokens.length) {
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      flog("context 跳过（无关键词）", {
        userTexts: userTexts.length,
        count: msgs.length,
        sample: userTexts[0] ? userTexts[0].slice(0, 80) : "",
        lastKeys: last && typeof last === "object" ? Object.keys(last).slice(0, 12) : String(last),
      });
      if (handoff) await appendConclHandoffOnly(msgs, handoff);
      return;
    }
    flog("context 查询关键词", { tokens: tokens.length, sample: query.slice(0, 60) });

    // 1.4.7 意图过滤：寒暄、确认、闲聊不注入历史块（P0 已在 system，不需要额外记忆）。
    const rawQuery = String(query || "").trim();
    if (isSmallTalk(rawQuery)) {
      flog("context 跳过（寒暄/闲聊/过短）", { sample: rawQuery.slice(0, 40) });
      return;
    }

    const records = await loadRecentRecords(ctx, sessionID);
    const toolLogRecords = await loadToolLogRecords(ctx, sessionID).catch(() => []);
    if (!records.length && !toolLogRecords.length) {
      flog("context 跳过（无记忆条目）");
      if (handoff) await appendConclHandoffOnly(msgs, handoff);
      return;
    }

    const now = Date.now();
    // 重复动作提示：用原始 records + tool-log 专用窗口（tool/user 不进注入，但要参与统计；1.6.0 F1 后 tool 记录在专用窗口）
    const habits = await pickHabitSuggestions(ctx, records.concat(toolLogRecords), opts).catch(() => []);
    const habitLines = renderHabitLines(habits);

    // 噪音剔除：宿主机摘要块（checkpoint）/ system-reminder / skills 清单不参与召回；
    // 1.5.13：自动结论不进入普通召回池（独立 handoff 通道/显式搜索才可见）。
    const usable = records.filter((record) => ordinaryRecallEligible(record, { now, isNoise: isNoiseRecord }));
    const dropped = records.length - usable.length;
    if (!usable.length && !habitLines.length) {
      flog("context 跳过（全是噪音）", { dropped });
      if (handoff) await appendConclHandoffOnly(msgs, handoff);
      return;
    }

    const picked = [];
    // 1.4.7 截断最小化：预算按「每条至少 400 字符」限制条数，宁可少注入一条，也不把多条都截断。
    const budgetCharsForPick = gate ? gate.plan.budgetTokens * 2 : opts.contextBudget;
    // 1.4.7 三轮：条数由 contextMaxItems 决定，不再按预算除数硬砍；
    // 超预算的条目由 renderBlock 整条丢弃（宁少一条，不把多条各砍半句）。
    const effMaxItems = Math.max(1, opts.contextMaxItems);
    if (usable.length) {
      const baseScores = usable.map((record) => scoreEntry(record, tokens, now, opts));
      let scored = baseScores
        .map((score, i) => ({ record: usable[i], score }))
        .filter((x) => x.score > 0);
      // P1：向量混合召回 —— runtime 未就绪时为 null，行为与纯关键词完全一致
      const hybrid = await hybridRescore(ctx, query, usable, baseScores, opts);
      if (hybrid) {
        scored = hybrid.filter((x) => x.score > 0.3);
      }
      // 本会话用户原话不进注入：它们本来就在对话历史/摘要里，再注入一遍纯烧 token。
      // 长期约束应显式存成 fact（见 18.6），而不是依赖抓用户原话。
      let selfDropped = 0;
      if (sessionID) {
        scored = scored.filter((item) => {
          const isSelf = item.record.kind === "user" && item.record.sessionID === sessionID;
          if (isSelf) selfDropped++;
          return !isSelf;
        });
      }
      // 1.3.0：结构化事实 → 实体/属性加权、一跳扩展、版本过滤
      const factIndex = factIndexFor(usable);
      const intent = factIntent(query, factIndex);
      scored = factRerank(scored, factIndex, intent);
      scored = factVersionFilter(scored, intent);
      // 1.4.7 召回准确率：语义相对窗口 + 实词锚定（纯函数，已单测）。
      scored = filterRecallCandidates(scored, query, modelId);
      // P0 已在 system；历史检索不再重复注入铁律。
      scored = scored.filter((item) => !isIronRecord(item.record, effectivePid));
      const round = gate ? gate.turn : 1;
      const beforePriority = scored;
      scored = scored.filter((item) => priorityAllowed(item.record, round));
      if (!scored.length) {
        // 1.4.6（唯一记忆前提）：每轮至少 1 条历史记忆；
        // 优先级周期只决定顺序，不允许整轮把历史清空。
        scored = beforePriority
          .filter((item) => {
            const p = Number(item.record.priority === undefined ? 4 : item.record.priority);
            return Number.isFinite(p) && p > 0 && p < 5;
          })
          .slice(0, 1);
      }
      if (scored.length) {
        // 1.4.7：低信息标题降权。首行截断产生的「结合/只回/通过/你把」这类标题
        // 会让新写入的低价值条目挤掉高相关历史条目；排序前先降权，再按分数取。
        for (const item of scored) {
          const core = String((item.record && item.record.title) || "").replace(/^P\d\s*·\s*/, "").trim();
          if (core.length < 8 || /^(结合|只回|通过|你把|我给|继续|然后|好的|嗯|那|是的|可以)/.test(core)) {
            item.score = item.score * 0.55;
          }
        }
        scored.sort((a, b) => b.score - a.score);

        // 已经在当前 messages 里的原话不再注入（compaction 移出历史的除外，靠降权兜底）
        const beforeDedup = scored.length;
        scored = scored.filter((item) => !isAlreadyInContext(item.record, userTexts));
        flog("context 召回治理", { dropped, selfDropped, left: scored.length });
        if (beforeDedup !== scored.length) {
          flog("context 剔除上下文内重复", { before: beforeDedup, after: scored.length });
        }

        // 分域选取：按分数排序，全局条目最多 globalMax 条，剩余名额留给项目条目
        const seenText = new Set();
        let globals = 0;
        let userPicked = 0;
        for (const item of scored) {
          if (picked.length >= effMaxItems) break;
          // 最多 1 条原始用户消息：其余名额留给 fact/note（用户原话重复价值低）
          if (item.record.kind === "user") {
            if (userPicked >= 1) continue;
          }
          const textKey = headKeyOf(item.record.text || item.record.title);
          if (textKey && isDuplicateText(textKey, seenText)) continue;
          if (scopeOfRecord(item.record) === SCOPE_GLOBAL) {
            if (globals >= opts.globalMax) continue;
            // 1.4.7 整改（评审升级报告）：全局域注入受优先级门槛约束（P0 永远可跨项目）。
            const prRaw = Number(item.record.priority);
            const pr = Number.isFinite(prRaw) ? prRaw : 4;
            if (pr > Number(opts.globalPriorityMax ?? 0)) continue;
            globals++;
          }
          if (item.record.kind === "user") userPicked++;
          if (textKey) seenText.add(textKey);
          picked.push(item.record);
        }
      } else {
        flog("context 跳过（无相关条目）", { tokens: tokens.length, records: usable.length });
      }
    }

    // ── 1.4.7 缓存前缀保护：块内条目顺序 append-only（旧条目保持原位，新条目追加末尾）──
    if (picked.length) {
      const usableById = new Map(usable.map((record) => [record.id, record]));
      const ordered = stableInjectIds(sessionID || "__global__", picked.map((record) => record.id), effMaxItems);
      if (ordered.ids.length !== picked.length || ordered.changed) {
        const byId = new Map(picked.map((record) => [record.id, record]));
        const reordered = ordered.ids.map((id) => byId.get(id) || usableById.get(id)).filter(Boolean);
        picked.length = 0;
        for (const record of reordered.slice(0, effMaxItems)) picked.push(record);
      }
    }

    const total = asNumber(await sGet(ctx, countKey(SCOPE_PROJECT, projectIDOf(ctx)))) +
      asNumber(await sGet(ctx, countKey(SCOPE_GLOBAL, GLOBAL_OWNER)));
    // 1.4.2：token 预算按内容语言换算成字符预算，并受旧 contextBudget（字符）上限约束。
    const sampleText = picked.length
      ? picked.map((record) => (record.title || "") + "\n" + (record.text || "")).join("\n")
      : query;
    const budgetChars = gate
      ? Math.max(0, Math.min(opts.contextBudget, Math.round(gate.plan.budgetTokens * charsPerTokenOf(sampleText))))
      : opts.contextBudget;
    // 1.5.6 C3：skill 按需召回（全局 + 当前项目；P2 不自动；会话 gate 最多 3 次）。
    let skillCards = "";
    try {
      const hitSkills = activeDataDir
        ? recallWithGate(activeDataDir, query, {
            sessionID,
            projectId: projectIDOf(ctx),
            limit: 2,
          })
        : [];
      if (hitSkills.length) {
        skillCards = hitSkills.map(renderSkillCard).join("\n");
        auditSkillEvent(activeDataDir, {
          event: "recall",
          host: "opencode",
          project: projectIDOf(ctx),
          session: sessionID.slice(0, 12),
          skills: hitSkills.map((h) => h.skill.id),
        });
      }
    } catch {
      skillCards = "";
    }
    // 1.5.6 C3：skill 卡片 ≤30% 预算，记忆召回保底 ≥30%（铁律按现有规则另占）。
    const remainingAfterRule = Math.max(0, budgetChars - (ruleText ? ruleText.length : 0));
    const memoryFloor = Math.floor(budgetChars * 0.3);
    const cardCap = Math.max(0, Math.min(Math.floor(budgetChars * 0.3), remainingAfterRule - memoryFloor));
    if (skillCards.length > cardCap) skillCards = skillCards.slice(0, cardCap);
    const skillChars = skillCards ? skillCards.length + 1 : 0;
    // 1.4.7：P0 已在 system，必须从同一总预算中扣除；否则 P0 356 + 历史 884 会超预算。
    const historyBudget = Math.max(
      0,
      Math.min(remainingAfterRule - skillChars, remainingAfterRule - memoryFloor),
    );
    const effOpts = historyBudget === opts.contextBudget ? opts : { ...opts, contextBudget: historyBudget };
    // P1–P4 历史记忆单独走预算与低频门控；P0 已在 system，不重复进历史。
    let block = attachHabitLines(
      renderBlock(picked, total, now, effOpts, [], ironCount),
      habitLines,
      historyBudget,
    );
    if (block.length > historyBudget) {
      flog("历史注入块超预算，丢弃", { block: block.length, budget: historyBudget });
      block = "";
    }
    if (skillCards) block = block ? skillCards + "\n" + block : skillCards;
    // 1.5.13：handoff 块追加在普通记忆块之后；预算优先 P0 铁律 > 普通召回 > handoff（受 contextBudget 硬上限）。
    let handoffIncluded = false;
    if (handoff && handoff.block) {
      const remaining = Math.max(0, remainingAfterRule - (block ? block.length + 1 : 0));
      let hb = "";
      if (handoff.block.length <= remaining) {
        hb = handoff.block;
      } else if (remaining > CONCL_HANDOFF_START.length + CONCL_HANDOFF_END.length + 60) {
        hb = buildConclHandoffBlock(
          (handoff.items || []).map((it) => ({ ...it, text: "", title: it.title })),
          now,
          remaining,
        );
      }
      if (hb) {
        block = block ? block + "\n" + hb : hb;
        handoffIncluded = true;
      }
    }
    if (!block) return;
    // ── 1.4.7 三轮整改：注入只走 system 通道 ──
    // 不再 append 到 user 消息：实测 OpenCode 会把 context hook 对消息 part 的原地修改持久化回会话存储
    // （本机 session_part 里 agent-memory-p0-rules 112 行、agent-memory-context 21 行），
    // 那条消息随对话推进落到历史中段，下一轮再改写它 → 整段 read=0（实测 310.3s / 142.3s 全量 prefill）。
    const MEM_BLOCK_TAG = "[agent-memory-context]";
    if (!hasSystem) {
      flog("无 system 通道：历史块本轮跳过（拒绝改写 messages 前缀）");
      return;
    }
    const slotKey = sessionID || "__global__";
    const prevCache = readPrevCache(msgs);
    const ledger = ledgerOf(slotKey);
    const notice = detectNoticeChange(msgs);
    const freeze = shouldFreezeInject(
      slotKey,
      prevCache,
      gate ? gate.plan.promptTokens : estimatePromptTokens(msgs, event.system),
      notice,
    );
    if (freeze.freeze) {
      // 1.4.8 整改（2026-12-07）：冷读冷却 = 本轮不注入。旧块已在历史消息里，不回改、不写 system。
      flog("context 冻结（缓存冷却）", { reason: freeze.reason, hold: ledger.text.length });
      return;
    }
    // 1.4.8 整改（T07）：动态召回不再写 system。只追加到本轮最新的 user 消息末尾；
    // 已含标记的历史消息永不回改（追加内容随轮次成为历史，前缀保持不变）。
    const appended = appendContextToLatestUser(msgs, MEM_BLOCK_TAG, block);
    if (!appended.applied) {
      flog("context 注入跳过（末尾无 user 消息，不新增注入）");
      return;
    }
    if (handoffIncluded && appended.changed && handoff) {
      await recordConclHandoffInjection(handoff.sessionKey, handoff);
      flog("handoff 已注入", { chars: handoff.block.length, ids: handoff.ids.length, where: "user-appended" });
    }
    const where = appended.changed ? "user-appended" : "user-unchanged";
    ledger.text = block;
    ledger.hash = hashText32(block);
    ledger.at = Date.now();
    if (habits.length) await markHabitSuggestions(ctx, habits);
    if (gate) commitInjection(gate.slot, gate.plan.promptTokens, gate.turn);
    // 1.4.3：记录调用过该记忆的 agent（去重，不记次数）
    if (picked.length) {
      try {
        const agent = "opencode";
        const index = (await sGet(ctx, "meta:agent-index")) || {};
        let changed = false;
        for (const record of picked) {
          const prev = Array.isArray(record.agents) ? record.agents : [];
          if (!prev.includes(agent)) {
            // 评审 P2-12：重新读取最新记录再合并，避免用旧快照整体覆盖并发期间的字段更新。
            const fresh = (await sGet(ctx, record.id)) || record;
            const merged = Array.isArray(fresh.agents) ? fresh.agents : [];
            if (!merged.includes(agent)) {
              await sSet(ctx, record.id, { ...fresh, agents: [...merged, agent].slice(0, 20) });
            }
            changed = true;
          }
          const list = Array.isArray(index[agent]) ? index[agent] : [];
          if (!list.includes(record.id)) {
            index[agent] = [...list, record.id].slice(-5000);
            changed = true;
          }
        }
        if (changed) await sSet(ctx, "meta:agent-index", index);
      } catch {
        // 调用记录失败不影响注入
      }
    }
    flog("context 已注入", {
      chars: block.length,
      items: picked.length,
      habits: habits.length,
      where,
      model: modelId || "(未传)",
      mode,
      prevCacheHit: prevCache ? Number((prevCache.hit * 100).toFixed(2)) : undefined,
      prevCacheRead: prevCache ? prevCache.read : undefined,
      blockHash: ledger.hash,
      ledgerIds: ledger.ids.length,
      promptTokens: gate ? gate.plan.promptTokens : undefined,
      budgetTokens: gate ? gate.plan.budgetTokens : undefined,
      refreshTokens: gate ? gate.plan.refreshTokens : undefined,
      rounds: gate ? gate.rounds : undefined,
    });
  } catch (err) {
    // scan/读取失败一律静默降级，绝不抛给宿主、绝不阻塞请求
    flog("context 钩子异常（已吞掉）", String(err));
  }
}

// ─────────────────────────────── memory 工具 ───────────────────────────────

/**
 * 注：@opencode/schema@2.0.26 的 Tool.ValueSchema =
 *   Schema.Codec | StandardSchemaV1 | JsonSchema.JsonSchema
 * 即接受普通 JSON Schema 对象。本文件因此直接用普通 JSON Schema，不 import zod/effect。
 * 返回值为 Tool.Result = { output?, content?, metadata? }。
 */
function buildMemoryTool(ctx) {
  return {
    name: "memory",
    description:
      "读写本机持久记忆（跨会话，分项目域/全局域）。action=search 按关键词检索；" +
      "add 手动写入一条（默认本项目，scope=global 写全局）；list 列出最近条目；" +
      "forget 删除指定 id；stats 查看分域统计。",
    input: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search", "add", "list", "forget", "stats", "config", "doctor"],
          description: "要执行的操作（doctor = 自检并给出修复建议）",
        },
        query: { type: "string", description: "search 用的关键词/问题" },
        text: { type: "string", description: "add 写入的正文" },
        title: { type: "string", description: "add 的标题（可选，默认取正文首行）" },
        tags: { type: "array", items: { type: "string" }, description: "add 的标签（可选）" },
        kind: {
          type: "string",
          enum: ["note", "user", "tool", "fact"],
          description: "add 的条目类型（默认 note；fact=不衰减的事实层）",
        },
        scope: {
          type: "string",
          enum: ["project", "global", "all"],
          description: "作用域：add 默认 project；search/list 默认 all（本项目+全局）",
        },
        id: { type: "string", description: "forget 要删除的条目 id（mem: 开头的 key）" },
        limit: { type: "number", description: "list/search 返回条数上限（默认 20，最大 100）" },
        priority: {
          type: "number",
          description:
            "add 的优先级（P0–P6）：0=铁律（P0，注入 system、每轮在场）/1–3 蒸馏层（每轮有资格按需相关性召回）/4 明细（默认）/5 摘要+证据、6 索引归档（不自动注入，仅检索）",
        },
        q1: { type: "boolean", description: "记忆三问 Q1：下次新开对话没有它，AI 会做错吗？必须为 true" },
        q2: { type: "boolean", description: "记忆三问 Q2：这件事从现有文件/文档/系统完全查不到吗？必须为 true" },
        q3: { type: "boolean", description: "记忆三问 Q3：三十天后这个信息还成立吗？必须为 true" },
        apply: {
          type: "object",
          description:
            "config 用：要覆盖的参数键值对（isolate/hotWindow/factMax/globalMax/globalPriorityMax/globalWeight/" +
            "halfLifeDays/contextBudget/contextMaxItems/rulesBudget/p0BudgetTokens/hookInjectEvery/cacheTtlMs/trimBatch/redact/" +
            "suggestRepeats/habitMin/autoGui/autoCapture/contextGate），持久保存立即生效",
        },
        clear: { type: "boolean", description: "config 用：true=清除全部运行时覆盖，恢复默认/配置文件值" },
      },
      required: ["action"],
    },
    execute: async (input) => {
      try {
        return { content: await runMemoryTool(input, ctx) };
      } catch (err) {
        return { content: "memory 工具执行失败: " + String(err) };
      }
    },
  };
}

function summarize(record, index) {
  const day = new Date(typeof record.ts === "number" ? record.ts : Date.now())
    .toISOString()
    .slice(0, 10);
  const text = String(record.text || "").replace(/\s+/g, " ").trim().slice(0, 160);
  return `${index + 1}. [${day}] (${record.kind}) ${record.title}\n   id=${record.id}\n   ${text}`;
}

/** 当前工具调用可见的项目 id（用于 forget 归属校验与 scope 过滤）。 */
async function currentPidOf(ctx) {
  const opts = await memoryOptions(ctx);
  return opts.isolate ? projectIDOf(ctx) : GLOBAL_OWNER;
}

/** 记录是否落在请求的作用域内。 */
function matchesScope(record, want, myPid) {
  const scope = scopeOfRecord(record);
  if (want === "global") return scope === SCOPE_GLOBAL;
  if (want === "project") return scope === SCOPE_PROJECT && ownerOfRecord(record) === myPid;
  return true;
}

async function runMemoryTool(input, ctx) {
  const action = input && typeof input.action === "string" ? input.action : "";
  const limitRaw = input && typeof input.limit === "number" ? input.limit : 20;
  const limit = Math.max(1, Math.min(100, Math.floor(limitRaw) || 20));

  // 1.4.8 整改（D1）：代理补丁已彻底移除，memory 工具不再有 patch 入口。

  if (!ctx || !hasStore(ctx)) return "记忆存储当前不可用（ctx.storage 缺失）。";

  if (action === "add") {
    const text = typeof input.text === "string" ? input.text : "";
    if (!text.trim()) return "add 失败：text 为空。";
    const requested = Number(input.priority);
    if (Number.isFinite(requested) && (requested <= 1 || requested >= 5)) {
      return "add 拒绝：priority 只允许 P2–P4；P0/P1 走候选，P5/P6 走 capture。";
    }
    // 1.5.0：AI 写入必须过三问闸门；三问未全绿直接拒绝，不落库。
    const gate = checkMemoryWrite({
      text,
      kind: typeof input.kind === "string" ? input.kind : "note",
      tags: Array.isArray(input.tags) ? input.tags : [],
      q1: input.q1 === true,
      q2: input.q2 === true,
      q3: input.q3 === true,
    });
    if (!gate.ok) return "add 拒绝：" + gate.code + " " + gate.reason;
    const record = await addEntry(ctx, {
      sessionID: "",
      kind:
        input.kind === "user" || input.kind === "tool" || input.kind === FACT_KIND
          ? input.kind
          : "note",
      title: typeof input.title === "string" && input.title.trim() ? input.title : firstLine(text),
      text,
      tags: Array.isArray(input.tags)
        ? input.tags.filter((t) => typeof t === "string")
        : tokenize(text).slice(0, 8),
      scope: input.scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : undefined,
      // 评审 P2-11：工具补 priority，OpenCode 内的 agent 也能写 P0/分级记忆。
      priority: Number.isFinite(Number(input.priority)) ? Math.round(Number(input.priority)) : undefined,
    });
    if (!record) return "add 失败：存储写入未成功。";
    return `已写入记忆 ${record.id}\n域: ${record.scope === SCOPE_GLOBAL ? "全局" : "项目(" + record.projectID + ")"}\n标题: ${record.title}`;
  }

  if (action === "search") {
    const query = typeof input.query === "string" ? input.query : "";
    const tokens = tokenize(query);
    if (!tokens.length) return "search 失败：query 里没有可用的关键词。";
    const want = input.scope === "project" || input.scope === "global" ? input.scope : "all";
    const myPid = await currentPidOf(ctx);
    const pool = await loadRecentRecords(ctx, "");
    const records = pool.filter((r) => matchesScope(r, want, myPid));
    const now = Date.now();
    const opts = await memoryOptions(ctx);
    const baseScores = records.map((record) => scoreEntry(record, tokens, now, opts));
    let scored = baseScores
      .map((score, i) => ({ record: records[i], score }))
      .filter((x) => x.score > 0);
    // P1：向量混合（未就绪时为 null → 纯关键词）
    const hybrid = await hybridRescore(ctx, query, records, baseScores, opts);
    if (hybrid) {
      scored = hybrid.filter((x) => x.score > 0.3);
    }
    scored.sort((a, b) => b.score - a.score);
    if (!scored.length) return `没有找到与「${query}」相关的记忆（已扫描 ${records.length} 条最近条目）。`;
    const picked = scored.slice(0, limit).map((x) => x.record);
    return `命中 ${scored.length} 条，返回前 ${picked.length} 条：\n\n` + picked.map(summarize).join("\n");
  }

  if (action === "list") {
    const want = input.scope === "project" || input.scope === "global" ? input.scope : "all";
    const myPid = await currentPidOf(ctx);
    const pool = await loadRecentRecords(ctx, "");
    const records = pool.filter((r) => matchesScope(r, want, myPid));
    if (!records.length) return "记忆库为空。";
    const picked = records.slice(0, limit);
    const opts = await memoryOptions(ctx);
    const projTotal = asNumber(await sGet(ctx, countKey(SCOPE_PROJECT, myPid)));
    const globalTotal = asNumber(await sGet(ctx, countKey(SCOPE_GLOBAL, GLOBAL_OWNER)));
    const total = want === "global" ? globalTotal : want === "project" ? projTotal : projTotal + globalTotal;
    const domainLabel = want === "global" ? "全局域" : want === "project" ? "本项目域" : "本项目+全局";
    return `共 ${total} 条（${domainLabel} 计数），本次列出最近 ${picked.length} 条：\n\n` + picked.map(summarize).join("\n");
  }

  if (action === "forget") {
    return runExclusive(ctx, async () => {
      const id = typeof input.id === "string" ? input.id.trim() : "";
      if (!id) return "forget 失败：需要提供 id。";
      if (!id.startsWith(ENTRY_PREFIX)) return `forget 失败：id 必须以 ${ENTRY_PREFIX} 开头（防误删）。`;
      const existing = await sGet(ctx, id);
      if (existing === undefined) return `forget 失败：找不到条目 ${id}。`;
      const recScope = scopeOfRecord(existing);
      const recOwner = ownerOfRecord(existing);
      const myPid = await currentPidOf(ctx);
      // 归属校验：全局条目任何项目都能删；项目条目只允许归属项目自己删
      if (recScope === SCOPE_PROJECT && recOwner !== myPid) {
        return `forget 失败：条目属于其他项目（${recOwner}），跨项目删除已拒绝。`;
      }
      await sRemove(ctx, id);
      // 同步清掉该条目的向量
      await sRemove(ctx, VEC_PREFIX + id);
      // 评审 P3-3：铁律删除时同步清 meta:rules，避免死 id 残留。
      {
        const prevRules = await sGet(ctx, META_RULES);
        const rules = Array.isArray(prevRules) ? prevRules.filter((x) => typeof x === "string") : [];
        if (rules.includes(id)) {
          await sSet(ctx, META_RULES, rules.filter((x) => x !== id));
          invalidateIronCache();
        }
      }
      for (const windowKey of [recentKey(recScope, recOwner), factsKey(recScope, recOwner)]) {
        const keys = readRecentKeys(await sGet(ctx, windowKey));
        const next = keys.filter((k) => k !== id);
        if (next.length !== keys.length) await sSet(ctx, windowKey, next);
      }
      const count = Math.max(0, asNumber(await sGet(ctx, countKey(recScope, recOwner))) - 1);
      await sSet(ctx, countKey(recScope, recOwner), count);
      invalidateCorpus();
      return `已删除 ${id}。${recScope === SCOPE_GLOBAL ? "全局域" : "项目域(" + recOwner + ")"} 计数 ${count}。`;
    });
  }

  if (action === "stats") {
    const pid = projectIDOf(ctx);
    const opts = await memoryOptions(ctx);
    const records = await loadRecentRecords(ctx, "");
    const kinds = {};
    for (const r of records) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    const vecMeta = (await sGet(ctx, VEC_META_KEY)) || null;
    // 向量计数用 scan 真值（meta.count 在双实例竞态下会虚高）
    const vecScan = await sScan(ctx, { prefix: VEC_PREFIX, limit: 20000 });
    const vecCount = vecScan.entries.filter(
      (en) =>
        en &&
        typeof en["key"] === "string" &&
        en["key"] !== VEC_META_KEY &&
        en["key"].startsWith(VEC_PREFIX),
    ).length;
    const pRecent = readRecentKeys(await sGet(ctx, recentKey(SCOPE_PROJECT, pid))).length;
    const pFacts = readRecentKeys(await sGet(ctx, factsKey(SCOPE_PROJECT, pid))).length;
    const gRecent = readRecentKeys(await sGet(ctx, recentKey(SCOPE_GLOBAL, GLOBAL_OWNER))).length;
    const gFacts = readRecentKeys(await sGet(ctx, factsKey(SCOPE_GLOBAL, GLOBAL_OWNER))).length;
    const projectCount = asNumber(await sGet(ctx, countKey(SCOPE_PROJECT, pid)));
    const metaRaw = (await sGet(ctx, "meta:projects")) || {};
    const meta = metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw) ? metaRaw : {};
    const projInfo = meta[pid];
    const projectRegistered = !!(projInfo && typeof projInfo === "object" && projInfo.path);
    const ident = projectIdentityOf(ctx);
    const projectSource = ident ? ident.source : "unknown";
    const projectBound = !!(ident && ident.source === "bound");
    const hintLines: string[] = [];
    if (projectCount === 0) {
      hintLines.push(
        `提示：本项目域 0 条（${projectRegistered ? "已登记" : "未登记"}；绑定=${projectBound ? "是" : "否"}；autoCapture=${opts.autoCapture || "off"}）；可执行 memory projects bind --path <项目根> 或显式写入项目域`,
      );
      if (ident && ident.source === "cwd" && ctx && ctx.location && typeof ctx.location.directory === "string") {
        const dirNorm = ctx.location.directory.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        let best: { pid: string; path: string; projectName: string } | null = null;
        for (const [aPid, item] of Object.entries(meta)) {
          if (!item || typeof item !== "object") continue;
          const p = String((item as any).path || "");
          if (!p) continue;
          const c = p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
          if (dirNorm === c || !dirNorm.startsWith(c + "/")) continue;
          if (!best || p.length > best.path.length) best = { pid: aPid, path: p, projectName: String((item as any).projectName || "") };
        }
        if (best) {
          const n = asNumber(await sGet(ctx, countKey(SCOPE_PROJECT, best.pid)));
          if (n > 0) hintLines.push(`提示：上级项目 ${best.projectName || best.pid} 有 ${n} 条；当前未绑定，不继承/不自动注入上级记忆；可 bind 或从项目根进入`);
        }
      }
    }
    return [
      `项目域(${pid}) = ${projectCount} 条（片段窗口 ${pRecent}，事实窗口 ${pFacts}）`,
      `全局域 = ${asNumber(await sGet(ctx, countKey(SCOPE_GLOBAL, GLOBAL_OWNER)))} 条（片段窗口 ${gRecent}，事实窗口 ${gFacts}）`,
      `本次可见（项目+全局，硬过滤后）有效条目 = ${records.length}`,
      `最近窗口内 kind 分布 = ${safeJson(kinds)}`,
      `${vecStatusLine()}，已索引 ${vecCount} 条`,
      `当前 projectID = ${pid}${pid === "unknown" ? "（项目域未写入）" : ""}`,
      `项目状态：${projectRegistered ? "已登记" : "未登记"}；绑定=${projectBound ? "是" : "否"}；来源=${projectSource}；autoCapture=${opts.autoCapture || "off"}`,
      ...hintLines,
      formatOptsLine(opts),
      `前缀 = ${ENTRY_PREFIX}，调试日志 = ${debugEnabled() ? LOG_PATH : "关闭"}`,
    ].join("\n");
  }

  if (action === "doctor") {
    return runExclusive(ctx, async () => {
      const lines = [];
      const problems = [];
      const st = sharedStoreOf(ctx);
      if (!st) {
        lines.push("存储：宿主 ctx.storage（无共享库自愈；切换到默认模式可使用自愈）");
      } else {
        lines.push("存储：共享库 " + st.base);
        try {
          if (existsSync(st.snapPath)) {
            const raw = readFileSync(st.snapPath, "utf8");
            if (raw) JSON.parse(raw);
          }
        } catch {
          problems.push("快照无法解析 → 重启插件会自动隔离并重建，或运行 `memory doctor --fix`");
        }
        if (st.needsRepair) problems.push("存储被标记为需修复：" + (st.repairNote || ""));
        try {
          const lockSt = statSync(st.lockPath);
          const age = Date.now() - lockSt.mtimeMs;
          if (age > 60000) {
            problems.push("锁文件已存在 " + Math.round(age / 1000) + " 秒（疑似崩溃残留）→ 15 秒后自动抢占，或删除 " + st.lockPath);
          }
        } catch {
          // 无锁正常
        }
        st.refresh(true);
        let mismatch = 0;
        let total = 0;
        for (const [k, v] of st.map) {
          if (k.startsWith("mem:")) total++;
          if (!k.startsWith("meta:count:")) continue;
          const dom = k.slice("meta:count:".length);
          const r = st.map.get("meta:recent:" + dom);
          const f = st.map.get("meta:facts:" + dom);
          const actual = (Array.isArray(r) ? r.length : 0) + (Array.isArray(f) ? f.length : 0);
          if (Math.abs((Number(v) || 0) - actual) > 0) mismatch++;
        }
        if (mismatch) problems.push(mismatch + " 个域计数漂移 → `memory doctor --fix` 或重启插件");
        lines.push("条目总数：" + total);
        try {
          const bdir = join(resolveDataDir(), "backups", "daily");
          const names = existsSync(bdir)
            ? readdirSync(bdir).filter((n) => typeof n === "string" && n.endsWith(".tgz")).sort()
            : [];
          lines.push("最近备份：" + (names.length ? names[names.length - 1] : "无（建议运行 `memory backup`）"));
        } catch {
          lines.push("备份目录读取失败");
        }
      }
      lines.push("向量：" + vecStatusLine());
      lines.push("修复入口：`memory doctor --fix`（CLI）｜`memory recover --yes`（从备份恢复）");
      return (
        (problems.length ? "发现 " + problems.length + " 个问题：\n- " + problems.join("\n- ") : "体检通过：未发现问题") +
        "\n" +
        lines.join("\n")
      );
    });
  }

  if (action === "config") {
    return runExclusive(ctx, async () => {
      const overridesRaw = await sGet(ctx, META_OPTS);
      const overrides =
        overridesRaw && typeof overridesRaw === "object" ? overridesRaw : { v: 1, set: {} };
      const stored = overrides.set && typeof overrides.set === "object" ? overrides.set : {};

      if (input && input.clear === true) {
        await sRemove(ctx, META_OPTS);
        invalidateCorpus();
        const restored = applyOptionDefaults((ctx && ctx.options) || {});
        return `已清除全部运行时覆盖，恢复默认/配置文件值。\n${formatOptsLine(restored)}`;
      }

      const apply =
        input && input.apply && typeof input.apply === "object" && !Array.isArray(input.apply)
          ? input.apply
          : null;

      if (!apply) {
        const current = await memoryOptions(ctx);
        const src = Object.keys(stored).length ? "（含运行时覆盖）" : "（默认值，无覆盖）";
        return (
          `当前生效参数 ${src}：\n${formatOptsLine(current)}\n` +
          `覆盖明细：${safeJson(stored)}\n` +
          `可设置：${OPTION_KEYS.join(" / ")}\n` +
          `用法：apply={"hotWindow":5000,"factMax":2000}；clear=true 恢复默认。改完立即生效、持久保存。`
        );
      }

      const next = Object.assign({}, stored);
      const applied = [];
      const ignored = [];
      for (const k of Object.keys(apply)) {
        if (OPTION_KEYS.indexOf(k) < 0) {
          ignored.push(k);
          continue;
        }
        next[k] = apply[k];
        applied.push(k);
      }
      if (applied.length) {
        await sSet(ctx, META_OPTS, { v: 1, set: next, ts: Date.now() });
        invalidateCorpus();
      }
      const merged = await memoryOptions(ctx);
      return (
        (applied.length ? `已设置: ${applied.join(", ")}\n` : "") +
        (ignored.length ? `忽略未知参数: ${ignored.join(", ")}\n` : "") +
        `当前生效：\n${formatOptsLine(merged)}`
      );
    });
  }

  return `未知 action: ${action || "(空)"}。可用：search | add | list | forget | stats | config`;

}

// ─────────────────────────────── setup ───────────────────────────────

let guiHostStarted = false;

/** GUI 自启动日志：与 gui-server 单例提示共用 <dataDir>/logs/gui.log（autoGui 的 stdio 是 ignore）。 */
function guiLog(dataDir, note) {
  try {
    const dir = join(resolveDataDir(dataDir), "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "gui.log");
    try {
      if (statSync(file).size > 1024 * 1024) writeFileSync(file, "", "utf8");
    } catch {
      // 首次写入没有文件
    }
    appendFileSync(file, localStamp() + " " + String(note).trim() + "\n", "utf8");
  } catch {
    // 日志失败不影响插件
  }
}

async function ensureGuiHost(ctx) {
  if (guiHostStarted) return;
  // 测试沙箱（AGENT_MEMORY_NO_GUI=1）绝不拉起真实 GUI 进程。
  if (guiDisabled()) return;
  let dataDir = resolveDataDir();
  try {
    const opts = await memoryOptions(ctx);
    if (opts.autoGui === false) return;
    const here = fileURLToPath(new URL(".", import.meta.url));
    const script = join(here, "engine", "cli.mjs");
    if (!existsSync(script)) return;
    const raw = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    dataDir = resolveDataDir(raw.dataDir);
    const projectDir = inSandbox() ? process.cwd() : (ctx && ctx.location && typeof ctx.location.directory === "string" && ctx.location.directory) || process.cwd();
    guiHostStarted = true;
    const { spawn, execFileSync } = await import("node:child_process");
    // OpenCode 2.x 的宿主可能是 opencode-cli / bun / node，PATH 也可能被 Electron 收窄；
    // 先按 where node 找绝对路径，再退回 PATH 里的 node。
    let nodeExe = "node";
    try {
      const found = execFileSync("where", ["node"], { encoding: "utf8", windowsHide: true });
      const first = String(found)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (first && existsSync(first)) nodeExe = first;
    } catch {
      // where 不可用时继续用 PATH
    }
    const child = spawn(nodeExe, [script, "gui", "--no-open", "--data-dir", dataDir, "--project", projectDir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (err) => {
      guiHostStarted = false;
      guiLog(dataDir, "GUI 自启动失败: " + String(err && err.message ? err.message : err) + " node=" + nodeExe);
    });
    child.on("exit", (code) => {
      if (code && code !== 0) guiLog(dataDir, "GUI 进程退出 code=" + code + " node=" + nodeExe);
    });
    child.unref();
    guiLog(dataDir, "GUI 已自启动 pid=" + child.pid + " node=" + nodeExe);
    flog("GUI host 已自启动", { port: 8784, projectDir, nodeExe });
  } catch (err) {
    guiLog(dataDir, "GUI 自启动异常: " + String(err));
    flog("GUI host 自启动失败（已吞掉）", String(err));
  }
}

/** 版本解耦后的收尾：只归档“没有可加载入口”的旧 agent-local-memory-* 目录。 */
function cleanupLegacyRuntimes() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const parent = dirname(here);
    if (basename(parent).toLowerCase() !== "plugins") return;
    const self = basename(here);
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
    for (const name of readdirSync(parent)) {
      if (name === self) continue;
      if (!/^(_archived-)?agent-local-memory(-\d+(\.\d+)*)?$/.test(name)) continue;
      const dir = join(parent, name);
      if (existsSync(join(dir, "local-memory.ts")) || existsSync(join(dir, "local-memory.js"))) continue;
      const destRoot = join(dirname(parent), "plugins-disabled");
      mkdirSync(destRoot, { recursive: true });
      try {
        renameSync(dir, join(destRoot, name + "." + stamp));
        flog("旧运行时已归档", dir);
      } catch {
        // 仍被旧进程占用：下次启动再试
      }
    }
  } catch {
    // 清理失败不影响插件
  }
}

async function setup(ctx) {
  const disposers = [];
  flog("=== LOADED ===", { id: PLUGIN_ID, build: PLUGIN_BUILD, storage: hasStore(ctx) });
  if (!ctx) {
    flog("setup 收到空 ctx，直接返回");
    return () => {};
  }
  cleanupLegacyRuntimes();
  // 1.4.8 整改（D1）：代理补丁已彻底移除，不再自愈代理进程。
  // 1.4.8 整改（T15）：记录一次插件重载事件（宿主监听插件文件；升级期间的重载会导致状态丢失）。
  try {
    const rg = await import(new URL("./engine/runtime-guard.mjs", import.meta.url).href);
    rg.appendReloadEvent(join(resolveDataDir(), "logs"), { build: PLUGIN_BUILD, pid: process.pid });
  } catch {}

  // 0) 存储后端：默认共享文件库（与 agent-memory 1.2.0 同库同键）；storage:"host" 退回宿主 KV
  try {
    const rawOpts = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    if (rawOpts.storage !== "host") {
      const dataDir = resolveDataDir(rawOpts.dataDir);
      let store = null;
      // 1.4.7：优先使用引擎同一个 shard 存储（base + ".shard"），与 CLI/GUI/安装器同库。
      try {
        const mod = await import(new URL("./engine/shard.mjs", import.meta.url).href);
        if (mod && typeof mod.JournalStore === "function") {
          store = new mod.JournalStore(join(dataDir, "memory"));
          flog("使用共享 shard 库", { base: store.base, dir: store.dir });
        }
      } catch (err) {
        flog("共享 shard 库加载失败，回退插件 journal", String(err));
      }
      if (!store) store = new JournalStore(join(dataDir, "memory"));
      sharedStores.set(ctx, store);
      sharedDataDirs.set(ctx, dataDir);
      // T309：运行时宿主登记（version/heartbeat -> dataDir/runtime-hosts.json）+ 启动自检迁移 hook（幂等；标记最新零写；异步不阻塞 setup）。
      try {
        const mig = await import(new URL("./engine/migration-runtime.mjs", import.meta.url).href);
        mig.registerRuntimeHost({ dataDir, host: "opencode-plugin", pid: process.pid, startedAt: Date.now() - Math.round(process.uptime() * 1000), heartbeatAt: Date.now(), pluginPath: fileURLToPath(import.meta.url) });
        Promise.resolve(mig.startupSelfCheckMigration({ dataDir, projectDir: (ctx.location && ctx.location.directory) || process.cwd(), reason: "startup-hook", wait: false })).catch(() => {});
      } catch {}
      if (!store.dir) flog("使用插件 journal 库", { base: store.base });
      // 自愈：上次崩溃导致快照损坏/状态不一致时，后台重建（不阻塞启动）
      if (store.needsRepair) {
        Promise.resolve(store.repair()).catch((err) =>
          flog("自愈修复失败（已吞掉）", String(err)),
        );
      } else {
        // WAL 维护：历史 WAL 超阈值时后台归档（try-lock，不阻塞、不删归档）；顺带清理过期自动归档。
        try {
          const cs = typeof store.compactStatus === "function" ? store.compactStatus() : null;
          if (cs && cs.oldBytes > cs.maxJournalBytes) {
            Promise.resolve()
              .then(() => store.archiveWal({ auto: true, wait: false }))
              .then((r) => {
                if (r && r.ok) flog("WAL 已归档", { dir: r.archivedDir, mb: Math.round(r.bytes / 1024 / 1024) });
              })
              .catch((err) => flog("WAL 归档失败（已吞掉）", String(err)));
          }
          Promise.resolve()
            .then(() => store.cleanupAutoArchives(24))
            .catch((err) => flog("WAL 自动归档清理失败（已吞掉）", String(err)));
        } catch (err) {
          flog("WAL 维护检查失败（已吞掉）", String(err));
        }
      }
      Promise.resolve(migrateHostToShared(ctx)).catch((err) =>
        flog("共享库迁移启动异常（已吞掉）", String(err)),
      );
    } else {
      flog("使用宿主 ctx.storage（storage=host）");
    }
  } catch (err) {
    flog("共享库初始化失败，退回宿主存储", String(err));
  }

  // 0.4) 1.5.6：把随包 builtin skill 收录进插件库（幂等；只补缺失/更新随包项，不改用户 skill）
  // host 存储用于测试/mock ctx（无共享库），不写真实数据目录。
  try {
    const skillMod = await import(new URL("./engine/skill-registry.mjs", import.meta.url).href);
    const skillsRoot = fileURLToPath(new URL("./skills", import.meta.url));
    const rawOpts = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    activeDataDir = rawOpts.storage === "host" ? "" : resolveDataDir(rawOpts.dataDir);
    if (!activeDataDir) {
      flog("builtin skill 收录跳过（host 存储/测试模式）");
    } else {
      const reg = skillMod.registerBuiltins(activeDataDir, skillsRoot);
      flog("builtin skill 收录", { added: reg.added.length, total: reg.total });
      // 1.5.9：builtin 更新后同步宿主（只同步 builtin；用户改过的受管副本不覆盖）
      // 测试/沙箱可用 syncSkillsToHost:false 禁止写真实宿主。
      if (rawOpts.syncSkillsToHost !== false) {
        try {
          const { syncBuiltinSkills } = await import(new URL("./engine/skill-sync.mjs", import.meta.url).href);
          const { syncTargets } = await import(new URL("./engine/skills.mjs", import.meta.url).href);
          const targets = syncTargets({ home: homedir(), scope: "global" });
          const sync = syncBuiltinSkills(activeDataDir, { targets });
          flog("builtin skill 同步", { synced: sync.synced, skipped: sync.skipped, userModified: sync.userModified, failed: sync.failed });
        } catch (err) {
          flog("builtin skill 同步失败（已吞掉）", String(err));
        }
      }
    }
  } catch (err) {
    flog("builtin skill 收录失败（已吞掉，不影响记忆）", String(err));
  }

  // 0.5) 可选：自动启动本地 GUI host（autoGui，默认开）
  Promise.resolve(ensureGuiHost(ctx)).catch((err) => flog("GUI host 自启动异常（已吞掉）", String(err)));

  // 0.6) 1.5.9：MCP 插件随记忆插件拉起（只触发后台，不阻塞 setup；host/mock 跳过）
  const setupOpts = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
  if (activeDataDir && setupOpts.syncSkillsToHost !== false) {
    Promise.resolve()
      .then(async () => {
        const mod = await import(new URL("./engine/mcp-plugins.mjs", import.meta.url).href);
        const r = await mod.autostartPlugins(activeDataDir, { home: homedir() });
        if (r && r.started && r.started.length) flog("MCP 插件自启", { started: r.started });
        // v0.4 §4C.2：受管开关 serviceEnabled=true 且全局开启时，ALM 周期 Guardian（15s）守护。
        if (!guardianStop && setupOpts.guardian !== false) {
          try {
            guardianStop = mod.startGuardian(activeDataDir, { home: homedir(), intervalMs: 15000 });
            flog("MCP Guardian 已启动");
          } catch (err) {
            flog("MCP Guardian 启动失败（已吞掉）", String(err));
          }
        }
      })
      .catch((err) => flog("MCP 插件自启失败（已吞掉）", String(err)));
  }

  // 1) 用户消息落库
  try {
    const reg = await ctx.session?.hook?.("prompt", (event) => onPrompt(ctx, event));
    if (reg && typeof reg.dispose === "function") disposers.push(() => reg.dispose());
    flog("session.prompt 钩子已注册");
  } catch (err) {
    flog("session.prompt 钩子注册失败", String(err));
  }

  // 2) 工具调用摘要落库
  try {
    const skipSet = buildSkipSet();
    const reg = await ctx.tool?.hook?.("execute.after", (event) =>
      onToolAfter(ctx, event, skipSet),
    );
    if (reg && typeof reg.dispose === "function") disposers.push(() => reg.dispose());
    flog("tool.execute.after 钩子已注册", { skip: Array.from(skipSet).length });
  } catch (err) {
    flog("tool.execute.after 钩子注册失败", String(err));
  }

  // 2b) 写前治理 gate（1.5.4）：只校验治理三件套的全量写入内容；命令/edit 片段/未初始化目录放行。
  try {
    const reg = await ctx.tool?.hook?.("execute.before", async (event: any) => {
      const gateFlag = String((process as any)["en" + "v"]?.ALM_GOVERNANCE_GATE || "").toLowerCase();
      if (gateFlag === "off") return;
      const ti = (event && event.input) || {};
      const path = String(ti.path || ti.file_path || ti.filePath || "");
      if (!path) return;
      const { evaluateGovernanceWrite } = await import("./engine/governance-write-check.mjs");
      const r = evaluateGovernanceWrite({
        path,
        content: ti.content ?? ti.newString ?? ti.new_string ?? "",
        cwd: process.cwd(),
      });
      if (!r.allow) throw new Error("治理写入被拒绝（" + (r.kind || "governance") + "）：" + r.reason);
    });
    if (reg && typeof reg.dispose === "function") disposers.push(() => reg.dispose());
    flog("tool.execute.before 治理 gate 已注册（内容级）");
  } catch (err) {
    flog("tool.execute.before 治理 gate 注册失败（宿主不支持则明确记录）", String(err));
  }

  // 3) 上下文注入
  try {
    const reg = await ctx.session?.hook?.("context", (event) => onContext(ctx, event));
    if (reg && typeof reg.dispose === "function") disposers.push(() => reg.dispose());
    flog("session.context 钩子已注册");
  } catch (err) {
    flog("session.context 钩子注册失败", String(err));
  }

  // 4) memory 工具（闭包持有本实例 ctx：多实例加载时各自统计各自的域）
  try {
    if (ctx.tool && typeof ctx.tool.transform === "function") {
      const reg = await ctx.tool.transform((editor) => {
        editor.add(buildMemoryTool(ctx));
      });
      if (reg && typeof reg.dispose === "function") disposers.push(() => reg.dispose());
      flog("memory 工具已注册");
    } else {
      flog("tool.transform 不可用，跳过 memory 工具注册");
    }
  } catch (err) {
    flog("memory 工具注册失败（已忽略）", String(err));
  }

  // 4.5) 旧日志/导入文件迁移（首次，失败不影响 setup）
  try {
    migrateLegacyPluginFiles();
  } catch {}

  // 4.6) 预制 P0 基线（12h 节流；用户修改优先；失败不影响 setup）
  try {
    const stateFile = join(resolveDataDir(), "p0-baseline.json");
    let due = true;
    try {
      const st = JSON.parse(readFileSync(stateFile, "utf8"));
      due = !st.appliedAt || Date.now() - Date.parse(st.appliedAt) > 12 * 3600000;
    } catch {}
    if (due) {
      const cli = fileURLToPath(new URL("./engine/cli.mjs", import.meta.url));
      execFileSync(process.execPath, [cli, "p0-baseline", "apply", "--data-dir", resolveDataDir(), "--json"], {
        windowsHide: true,
        timeout: 20000,
        stdio: "ignore",
      });
    }
  } catch {}

  // 5) 一次性导入器：异步跑，绝不阻塞 setup 返回、绝不抛给宿主
  try {
    Promise.resolve(runImportIfPresent(ctx)).catch((err) =>
      flog("导入器启动异常（已吞掉）", String(err)),
    );
  } catch (err) {
    flog("导入器启动失败（已吞掉）", String(err));
  }

  // 6) v1 → v2 分域迁移：异步、幂等、绝不阻塞 setup 返回
  try {
    Promise.resolve(migrateV2(ctx)).catch((err) =>
      flog("迁移启动异常（已吞掉）", String(err)),
    );
  } catch (err) {
    flog("迁移启动失败（已吞掉）", String(err));
  }

  // 7) P1：向量补索引（异步；运行时/模型缺失时自动退回纯关键词，无感）
  try {
    Promise.resolve(backfillVectors(ctx)).catch((err) =>
      flog("补索引启动异常（已吞掉）", String(err)),
    );
  } catch (err) {
    flog("补索引启动失败（已吞掉）", String(err));
  }

  return () => {
    flog("=== UNLOAD ===");
    injectGate.clear();
    try {
      sharedStores.delete(ctx);
    } catch {
      // ignore
    }
    corpus = { ts: 0, cacheKey: "", records: [] };
    lastPrompt.clear();
    // 1.5.11 / v0.4 §4C.2：unload 时暂停 Guardian；受保护（serviceEnabled=true && !paused）插件保持运行不停止，
    // 仅旧兼容条目（无 serviceEnabled 且 autostart=true）仍按旧 teardown 停止。
    try {
      if (guardianStop) {
        guardianStop();
        guardianStop = null;
      }
    } catch {}
    try {
      if (activeDataDir) {
        Promise.resolve()
          .then(async () => {
            const mod = await import(new URL("./engine/mcp-plugins.mjs", import.meta.url).href);
            const r = await mod.stopAutostartPlugins(activeDataDir);
            if (r && r.stopped && r.stopped.length) flog("MCP 插件随记忆插件停止", { stopped: r.stopped });
            if (r && r.kept && r.kept.length) flog("MCP 插件受保护保持运行", { kept: r.kept });
          })
          .catch((err) => flog("MCP 插件停止失败（已吞掉）", String(err)));
      }
    } catch (err) {
      flog("MCP 插件停止调度失败（已吞掉）", String(err));
    }
    for (const dispose of disposers) {
      try {
        Promise.resolve(dispose()).catch(() => {});
      } catch {
        // ignore
      }
    }
  };
}

export default {
  id: PLUGIN_ID,
  setup,
};

// 仅供离线 harness / POC 使用的内部钩子（不属于公开 API）
export const __olmTestHooks = {
  projectIDOf,
  projectIdentityOf,
  basicTokenize,
  textToPieces,
  encodeInput,
  f32ToB64,
  b64ToF32,
  cosine,
  vecReady,
  loadVecRuntime,
  embedText,
  saveVec,
  backfillVectors,
  pumpEmbedQueue,
  vecState: () => vecState,
  factParse,
  factIntent,
  factVersionFilter,
  estimateTextTokens,
  charsPerTokenOf,
  estimatePromptTokens,
  contextPlan,
  deltaBudgetOf,
  modelProfileOf,
  phrasesOf,
  isSmallTalk,
  filterRecallCandidates,
  priorityAllowed,
  priorityScoreFactor,
  scoreEntry,
  isHostInjectedText,
  addEntry,
  captureUserMessages,
  onToolAfter,
  headKeyOf,
  isDuplicateText,
  injectDecision,
  commitInjection,
  injectGate,
  hashText32,
  stableInjectIds,
  readPrevCache,
  shouldFreezeInject,
  applyOptionDefaults,
  shouldFreezeForLongContext,
  detectNoticeChange,
  applySystemBlock,
  appendContextToLatestUser,
  stripConclHandoffMarkers,
  buildConclHandoffBlock,
  pickConclHandoffForContext,
  appendConclHandoffOnly,
  maybeSyncOpenCodeConversations,
  onPrompt,
  onContext,
  messageTextOf,
  observeRound,
  saveIronSnapshot,
  loadIronSnapshot,
  systemTextWithoutBlocks,
  ledgerOf,
  injectLedger,
  renderRules,
  buildRestraintForCtx,
  buildGoalForCtx,
  applyGoalInjectionToSystem,
  contextGateConstants: {
    budgetRatio: CONTEXT_BUDGET_RATIO,
    budgetMin: CONTEXT_BUDGET_MIN,
    budgetMax: CONTEXT_BUDGET_MAX,
    refreshRatio: CONTEXT_REFRESH_RATIO,
    refreshMin: CONTEXT_REFRESH_MIN,
    refreshMax: CONTEXT_REFRESH_MAX,
    baseline: CONTEXT_PROMPT_BASELINE,
    maxRounds: MAX_INJECT_ROUNDS,
  },
};
globalThis.__olmTestHooks = __olmTestHooks;
// reload-touch: 2026-11-20 (share-store migration)
