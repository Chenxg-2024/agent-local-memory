// 通用 UserPromptSubmit hook 桥：Codex / WorkBuddy 共用。
// 输入：宿主 JSON（stdin，含 prompt/cwd）。
// 输出：{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}
// 失败时只输出 {"continue":true}，绝不阻塞对话。
import { openMemory } from "./memory-engine.mjs";
import { priorityAllowed as priorityPolicyAllowed } from "./priority-policy.mjs";
import { ordinaryRecallEligible } from "./memory-consumption-policy.mjs";
import { checkAutoCapture } from "./memory-gate.mjs";
import {
  autoCaptureDailyLimit,
  autoCaptureTtlDays,
  countAutoCaptureTodayInStore,
  isAutoConclusionRecord,
} from "./auto-capture-policy.mjs";
import {
  syncConversationConclusions,
  pickRecentHandoffs,
  recordHandoffInjection,
  stripHandoffMarkers,
  recordConversationSyncFailure,
  HANDOFF_MARKER_START,
  HANDOFF_MARKER_END,
} from "./conversation-sync.mjs";
import { maybeAutoDistill } from "./autodistill-trigger.mjs";
import { dynamicBudget } from "./length-standard.mjs";
import { log as fileLog, newRunId } from "./log.mjs";
import { spawn } from "node:child_process";
import { statSync, writeFileSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { resolveDataDir, migrateLegacyPluginFiles } from "./paths.mjs";
import { maybeSweep } from "./sweep-schedule.mjs";
import { skillIndexSnapshot, recallWithGate, renderSkillCard, auditSkillEvent } from "./skill-recall.mjs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

let MAX_ITEMS = 5;
let MAX_CHARS = 1500;
let RULES_BUDGET = 600;
let INJECT_EVERY = 1;
let AUTO_CAPTURE = "prompt";
let AUTO_CAPTURE_DAILY_MAX = 30;
let AUTO_CAPTURE_TTL_DAYS = 7;
const MIN_WRITE = 20;
const TRIVIAL = /^(ok|okay|yes|no|y|n|thanks|thank you|hi|hello|继续|好的|可以|行|嗯|对|谢谢)[\s!?。.!]*$/i;
// 1.5.13：首轮/继续前文 handoff 注入（≤1 条/≤400 字符，固定 marker，不挤占普通召回基线）。
const HANDOFF_MAX_CHARS = 400;
const CONTINUE_RE = /(刚才|刚刚|前面|之前|上次|上一个|继续|接着|另一个\s*agent|另一个会话|刚才你|刚才说)/i;
const HANDOFF_WARN_LINE =
  "[项目对话结论·临时｜来自另一 agent 的一次性回答，未经核实，可能与最新事实不符；优先以当前会话与文件为准，可能过期]";
const MAX_STDIN = 2 * 1024 * 1024;
const ARGV = process.argv;
const DATA_ARG = ARGV.indexOf("--data-dir") >= 0 ? ARGV[ARGV.indexOf("--data-dir") + 1] : "";
const HOST_ARG = ARGV.indexOf("--host") >= 0 ? ARGV[ARGV.indexOf("--host") + 1] : "";
const PROJECT_ARG = ARGV.indexOf("--project") >= 0 ? ARGV[ARGV.indexOf("--project") + 1] || "" : "";
const LOG_OFF = ARGV.includes("--no-log");
const AUTO_EMBED = ARGV.includes("--auto-embed");
const CLI_PATH = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const RUN_ID = newRunId("hook");
const STARTED = Date.now();

function joinBlocks(...parts) {
  return parts.filter((x) => typeof x === "string" && x.trim()).join("\n");
}

function hlog(level, action, detail, extra) {
  if (LOG_OFF) return;
  try {
    fileLog({
      category: "hook",
      run: RUN_ID,
      host: HOST_ARG || "hook",
      level,
      action,
      detail,
      extra: "ms=" + (Date.now() - STARTED) + (extra ? " " + extra : ""),
    });
  } catch {
    // 日志失败不影响 hook
  }
}

function clean(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
}

function formatHits(hits, maxChars = MAX_CHARS, maxItems = MAX_ITEMS) {
  const lines = [];
  let used = 0;
  const list = (Array.isArray(hits) ? hits : []).slice(0, maxItems);
  // 1.4.4 评审修复（N2）：条数增加但总字符不变。每条正文上限按预算/条数动态收缩，
  // 5 条短摘要 ≈ 原来 1–2 条长正文的 token 量，缓存前缀不变。
  const bodyCap = Math.max(120, Math.min(800, Math.floor(maxChars / Math.max(1, list.length)) - 40));
  for (const hit of list) {
    const rec = hit && hit.record;
    if (!rec || typeof rec.text !== "string") continue;
    const scope = rec.scope === "global" ? "全局" : "项目";
    const title = clean(rec.title || rec.text.slice(0, 60));
    let body = clean(rec.text);
    if (body.length > bodyCap) {
      // 1.4.7 句级截断：优先在句末标点处收，宁可短一点也不留半句。
      const cut = body.slice(0, bodyCap);
      const at = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("；"), cut.lastIndexOf("！"), cut.lastIndexOf("？"));
      body = at >= Math.floor(bodyCap * 0.5) ? cut.slice(0, at + 1) : cut + "…";
    }
    const line = `- [${scope}] ${title}${body && body !== title ? " :: " + body : ""}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

function formatHandoffAgo(ts, now = Date.now()) {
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

/** 渲染 handoff 块：按候选条数（默认 1，受配置约束）整块 ≤maxTotal 字符；预算不足保留标题/截断。 */
function buildHandoffBlock(items, now = Date.now(), maxTotal = HANDOFF_MAX_CHARS) {
  const list = (Array.isArray(items) ? items : []).slice(0, 3).filter((x) => x && (x.text || x.title));
  if (!list.length) return "";
  const head = HANDOFF_MARKER_START + "\n" + HANDOFF_WARN_LINE;
  const tail = "\n" + HANDOFF_MARKER_END;
  const fixed = head.length + tail.length + 1;
  const room = maxTotal - fixed;
  if (room < 24) return "";
  const lines = [];
  let used = 0;
  for (const it of list) {
    const prefix = "- （" + formatHandoffAgo(it.ts, now) + "）";
    const body = clean(it.text || it.title || "");
    if (!body) continue;
    const left = room - used - 1; // 换行
    if (left < prefix.length + 8) break;
    let text = body;
    const bodyRoom = left - prefix.length;
    if (text.length > bodyRoom) {
      const title = clean(it.title || "");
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

function readHandoffState(dataDir, host, sessionKey) {
  try {
    const dir = resolve(resolveDataDir(dataDir));
    const raw = readFileSync(join(dir, "logs", "conversation-sync-state.json"), "utf8");
    const st = JSON.parse(raw);
    const entry = st && st.handoffs && st.handoffs[String(host) + ":" + String(sessionKey)];
    return entry && typeof entry === "object" ? entry : null;
  } catch {
    return null;
  }
}

function promptHash16(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

/**
 * 快写只落关键词，向量稍后补。这里按数据目录做 60s 限流，起一个 detached 子进程补向量，
 * 不阻塞本轮 prompt；需要立即语义召回仍用 `memory add --sync/--embed`。
 */
function maybeAutoEmbed(dataDir, projectDir) {
  if (!AUTO_EMBED) return;
  try {
    const dir = resolve(resolveDataDir(dataDir));
    const stamp = join(dir, "vec-backfill.stamp");
    try {
      if (Date.now() - statSync(stamp).mtimeMs < 60000) return;
    } catch {
      // 首次没有 stamp
    }
    writeFileSync(stamp, String(Date.now()), "utf8");
    const child = spawn(
      process.execPath,
      [CLI_PATH, "vec", "--backfill", "--limit", "20", "--data-dir", dir, "--project", projectDir],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on("error", () => {});
    child.unref();
    hlog("DEBUG", "embed.spawn", "backfill 20", "dir=" + dir);
  } catch {
    // 补向量失败不影响 hook
  }
}

/**
 * 1.4.4 评审修复：hook 记忆注入门控。
 * 同一会话首轮注入，之后每 N 轮注入一次；规则（铁律）仍每轮注入。
 * 计数落 <dataDir>/hooks/gate-<hash>.json，跨 hook 进程保持。
 */
/** 1.5.12 B 方案：取消轮次闸——P1–P4 每轮有资格按需相关性召回；P5/P6 不自动注入。
 *  旧轮次取模实现已删除；保留 seq/injectEvery 形参仅兼容既有调用点，不参与判定。 */
function priorityAllowed(record, _seq, _injectEvery = 1) {
  return priorityPolicyAllowed(record);
}

/** 铁律判定（与 local-memory.ts 同口径）：P0 记录已在 rules 块里，召回时必须剔除，
 *  否则同一铁律一轮注入两份（评审 P1-1，三宿主漏修）。 */
function isIronRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (Number(record.priority) === 0) return true;
  if (record.scope !== "global" || record.kind !== "fact") return false;
  const tags = Array.isArray(record.tags) ? record.tags.map((t) => String(t).toLowerCase()) : [];
  return tags.some((t) => t === "iron" || t === "rule" || t === "铁律" || t === "p0");
}

/** 过期 ephemeral 不再参与召回（评审 P2-6：7 天 TTL 不能只靠手动 gc）。 */
function isExpired(record, now = Date.now()) {
  return !!(
    record &&
    record.ephemeral === true &&
    Number(record.expiresAt) > 0 &&
    Number(record.expiresAt) <= now
  );
}

/** 按行截断，避免腰斩最后一行/UTF-16 代理对（评审 P3-17）。 */
function clipByLine(text, cap) {
  if (typeof text !== "string" || text.length <= cap) return text;
  const lines = text.split("\n");
  let out = "";
  for (const line of lines) {
    if (out.length + line.length + 1 > cap) break;
    out += (out ? "\n" : "") + line;
  }
  return out;
}

function injectionGate(dataDir, key, every) {
  // 1.4.6（P3-1）：缺会话标识时不能退化成 cwd——那会把新会话当成老会话中段，
  // 连续多轮注入 0 条记忆。无标识一律视为新会话：不落盘、每轮全量注入。
  if (!key) return { inject: true, round: 1, seq: 1 };
  try {
    const dir = join(resolve(resolveDataDir(dataDir)), "hooks");
    mkdirSync(dir, { recursive: true });
    const id = createHash("sha1").update(String(key || "default")).digest("hex").slice(0, 16);
    const file = join(dir, "gate-" + id + ".json");
    let st = { round: 0, seq: 0, at: 0 };
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") st = raw;
    } catch {
      // 首次没有状态，或并发读到半截 JSON：按新会话处理
    }
    const now = Date.now();
    const round = Number(st.round);
    const seq = Number(st.seq);
    st.round = (Number.isFinite(round) ? Math.max(0, round) : 0) + 1;
    st.seq = Number.isFinite(seq) ? Math.max(0, seq) : 0;
    // 评审 P2-2：超过 1 小时视为新会话，轮次与注入序号归零（首轮全量注入）。
    if (!(Number(st.at) > 0) || now - Number(st.at) > 3600000) {
      st.round = 1;
      st.seq = 0;
    }
    st.at = now;
    const inject = !(every > 1) || st.round === 1 || st.round % every === 0;
    if (inject) st.seq += 1;
    // 评审 P2-1：原子写（tmp + rename），并发读不会拿到半截 JSON。
    try {
      const tmp = file + "." + process.pid + "." + Math.random().toString(16).slice(2) + ".tmp";
      writeFileSync(tmp, JSON.stringify(st), "utf8");
      renameSync(tmp, file);
    } catch {
      try {
        writeFileSync(file, JSON.stringify(st), "utf8");
      } catch {
        // 计数失败时宁可多注入，不影响功能
      }
    }
    return { inject, round: st.round, seq: st.seq };
  } catch {
    return { inject: true, round: 1, seq: 1 };
  }
}

async function main() {
  let raw = "";
  let stdinBytes = 0;
  const dec = new TextDecoder("utf-8");
  for await (const part of process.stdin) {
    if (typeof part === "string") {
      raw += part;
      stdinBytes += part.length;
    } else {
      raw += dec.decode(part, { stream: true });
      stdinBytes += part.byteLength;
    }
    if (stdinBytes > MAX_STDIN) break;
  }
  raw += dec.decode();
  if (raw.length > MAX_STDIN) raw = raw.slice(0, MAX_STDIN);
  let event = {};
  try {
    event = JSON.parse(raw || "{}");
  } catch {
    event = {};
  }
  const prompt = clean(event.prompt);
  if (!prompt || prompt.startsWith("/")) {
    hlog("DEBUG", "prompt.skip", "reason=" + (!prompt ? "empty" : "slash"), "");
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
    return;
  }
  // 1.5.12 P0：事件目录必须存在；不再退回 process.cwd()（那会落到宿主安装目录造成错桶）。
  const validDir = (p) => {
    if (!p) return false;
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const cwd = [clean(event.cwd), clean(PROJECT_ARG)].find(validDir) || "";
  if (!cwd) {
    hlog("WARN", "hook.cwd-missing", "event.cwd 与 --project 均缺失或不是已存在目录；跳过项目域读取与写入", "host=" + (HOST_ARG || "hook"));
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
    return;
  }
  const mem = openMemory({ projectDir: cwd, dataDir: DATA_ARG || undefined });
  try {
    const o = await mem.readOptions((HOST_ARG || "codex").toLowerCase());
    MAX_ITEMS = Math.max(1, Math.min(24, Number(o.contextMaxItems) || MAX_ITEMS));
    MAX_CHARS = Math.max(1000, Math.min(20000, Number(o.contextBudget) || MAX_CHARS));
    RULES_BUDGET = Math.max(200, Math.min(4000, Number(o.rulesBudget) || RULES_BUDGET));
    INJECT_EVERY = Math.max(1, Math.min(30, Number(o.hookInjectEvery) || INJECT_EVERY));
    AUTO_CAPTURE = ["off", "prompt", "all"].includes(String(o.autoCapture)) ? String(o.autoCapture) : "prompt";
    AUTO_CAPTURE_DAILY_MAX = autoCaptureDailyLimit(o);
    AUTO_CAPTURE_TTL_DAYS = autoCaptureTtlDays(o);
  } catch {
    // 读参数失败时沿用默认
  }
  let block = "";
  let ruleCount = 0;
  let hitCount = 0;
  let hitIds = [];
  let writeStatus = "ok";
  let wroteFast = false;
  let ruleBlock = "";
  const HOST_ID = (HOST_ARG || "codex").toLowerCase();
  // 1.5.13：每轮入口在召回前同步本机各宿主会话结论（autoConclusion=off 时内部直接返回 disabled；异常不影响 prompt）。
  let convSync = null;
  try {
    convSync = await syncConversationConclusions({
      project: cwd,
      dataDir: DATA_ARG || undefined,
      host: HOST_ID,
      trigger: "hook",
    });
  } catch {
    convSync = null;
    try {
      recordConversationSyncFailure(DATA_ARG || undefined, { host: HOST_ID, reason: "sync-threw" });
    } catch {}
    hlog("WARN", "conv-sync.fail", "sync threw", "host=" + HOST_ID);
  }
  if (convSync && convSync.disabled !== true) {
    if (convSync.ok) {
      hlog(
        "INFO",
        "conv-sync",
        "scannedSessions=" + (convSync.scannedSessions || 0) + " scannedTurns=" + (convSync.scannedTurns || 0) +
          " added=" + (convSync.added || 0) + " warnings=" + ((convSync.warnings || []).length) + " ms=" + (convSync.durationMs || 0),
        "host=" + HOST_ID,
      );
    } else {
      try {
        recordConversationSyncFailure(DATA_ARG || undefined, { host: HOST_ID, reason: "sync-failed" });
      } catch {}
      hlog("WARN", "conv-sync.fail", "ok=false warnings=" + ((convSync.warnings || []).length), "host=" + HOST_ID);
    }
  }
  // 1.4.6（P3-1）：只接受真正的会话标识；没有就留空，让门控按「每轮新会话」处理，
  // 绝不退化成 cwd（同一目录的后续会话会被当成同一会话的中段）。
  const gateKey = String(event.session_id || event.sessionId || event.transcript_path || "");
  const injectGate = injectionGate(resolveDataDir(DATA_ARG), gateKey, INJECT_EVERY);
  try {
    const rules = await mem.rules({ limit: 20 });
    ruleCount = rules.length;
    const ruleLines = rules.map((r) => {
      const title = clean(r.title || r.text.slice(0, 80));
      const body = clean(r.text).slice(0, 300);
      return `- [铁律] ${title}${body && body !== title ? " :: " + body : ""}`;
    });
    // 1.4.4 评审修复（P1-3）：铁律最多占注入预算的 40%，历史召回保底 60%。
    // 总注入量仍受 MAX_CHARS 硬上限约束 —— 缓存输入量零增长。
    if (ruleLines.length) {
      const ruleCap = Math.max(200, Math.min(RULES_BUDGET, Math.floor(MAX_CHARS * 0.4)));
      ruleBlock = clipByLine(ruleLines.join("\n"), ruleCap);
    }
  } catch {
    ruleBlock = "";
  }
  // 1.4.7：与 OpenCode 插件统一的意图过滤与实词锚定，避免 hook 走旧标准。
  const SMALL_TALK = /^((你好|您好|谢谢|多谢|感谢|在吗|在不在|早上好|晚上好|晚安|再见)|(ok|好的|收到|嗯|是的|对|可以|没问题)$)/i;
  const CHITCHAT = /^(现在几点|今天天气|天气怎么样|吃什么|讲个笑话|推荐.*(电影|歌|书|餐厅)|附近.*(吃|玩)|股票.*(涨|跌))/i;
  const isSmallTalk = !prompt || prompt.trim().length < 2 || SMALL_TALK.test(prompt.trim()) || CHITCHAT.test(prompt.trim());
  // 1.5.6 C3：P0 skill 索引常驻；非闲聊按需召回摘要卡（独立会话 gate，最多 3 次）。
  let skillIndex = "";
  let skillCards = "";
  try {
    const sdd = resolveDataDir(DATA_ARG);
    skillIndex = skillIndexSnapshot(sdd);
    if (!isSmallTalk) {
      const skillHits = recallWithGate(sdd, prompt, { sessionID: gateKey, projectId: mem.pid, limit: 2 });
      if (skillHits.length) {
        skillCards = skillHits.map(renderSkillCard).join("\n");
        auditSkillEvent(sdd, {
          event: "recall",
          host: HOST_ARG || "codex",
          project: mem.pid,
          session: String(gateKey || ""),
          skills: skillHits.map((h) => h.skill.id),
        });
      }
    }
  } catch {
    skillIndex = "";
    skillCards = "";
  }
  // 1.5.6 C3：skill 注入份额 ≤30%，记忆召回保底 ≥30%（铁律按 1.4.4 已 ≤40%）。
  const memoryFloor = Math.floor(MAX_CHARS * 0.3);
  const skillCap = Math.max(120, Math.min(Math.floor(MAX_CHARS * 0.3), MAX_CHARS - ruleBlock.length - memoryFloor));
  const skillIndexText = clipByLine(skillIndex, skillCap);
  const skillTextAll = clipByLine(joinBlocks(skillIndex, skillCards), skillCap);
  // 1.4.7 动态预算：按上下文长度 + 模型 + agent + 模式（用户要求/历史召回）计算。
  const DIRECTIVE_RE = /(要求|必须|不要|严禁|设计|实现|修复|改造|升级|交付|标准|公式|矩阵|验收|测试|预算|准确率|命中率|一致性|安装包|删除|清理)/;
  const intentMode = isSmallTalk ? "chat" : DIRECTIVE_RE.test(prompt) ? "directive" : "recall";
  const promptTokens = Math.round(String(prompt).length / 2) + 30000;
  const dyn = dynamicBudget(promptTokens, { agent: HOST_ARG || "codex", mode: intentMode });
  // 1.4.7 三轮：条数不再按预算硬砍（那会把多条短事实压成一条，砸召回准确率）；
  // 条数由 contextMaxItems 决定，超预算的行由 formatHits 整条丢弃（宁少一条，不把多条各砍半句）。
  const effItems = MAX_ITEMS;
  const phrasesOf = (q) =>
    String(q || "")
      .replace(/(是什么|请告诉我|的配置|的值是多少|是多少|怎么|如何|多少|我们|一下|这个|那个)/g, " ")
      .split(/[^\p{L}\p{N}]+/u)
      .filter((p) => p.length >= 2);
  try {
    if (isSmallTalk) {
      // 寒暄/闲聊不注入历史与 skill 摘要；P0 铁律与 P0 skill 索引仍常驻。
      block = joinBlocks(ruleBlock, skillIndexText);
      writeStatus = "skip-intent";
    } else if (!injectGate.inject) {
      // 低频门控：本轮不召回历史；skill 摘要走自己的会话 gate，仍可注入。
      block = joinBlocks(ruleBlock, skillTextAll);
      writeStatus = "skip-gate";
    } else {
    const r = await mem.search(prompt, { limit: effItems });
    const rawAll = r && r.rawHits ? r.rawHits : r && r.hits ? r.hits : [];
    // 评审 P1-1：铁律已在 rules 块注入，召回必须剔除；P2-6：过期 ephemeral 不再注入。
    let raw = (Array.isArray(rawAll) ? rawAll : []).filter((h) => {
      const rec = h && h.record;
      if (!rec) return false;
      // 1.5.13 第一组确定性修复 W1：两路径共用统一消费策略（tool/user/auto-conclusion/过期/未确认候选/superseded/P5P6 一致排除）。
      return ordinaryRecallEligible(rec, { now: Date.now() });
    });
    // 1.4.7 召回准确率：相对窗口 + 实词锚定；没有相关条目就不注入，不再无条件保底。
    const phrases = phrasesOf(prompt);
    const withCos = raw.filter((h) => typeof (h && h.cos) === "number");
    if (withCos.length) {
      const top = Math.max(...withCos.map((h) => h.cos));
      raw = withCos.filter((h) => {
        if (h.cos < Math.max(0.45, top - 0.03)) return false;
        const rec = h.record || {};
        const hay =
          String(rec.title || "") +
          " " +
          String(rec.text || "") +
          " " +
          (Array.isArray(rec.tags) ? rec.tags.join(" ") : "");
        return phrases.length ? phrases.some((p) => hay.includes(p)) : true;
      });
    } else if (raw.length) {
      // hook 进程通常不加载向量（性能），用混合分做相对窗口 + 实词锚定。
      const top = Math.max(...raw.map((h) => Number(h.score) || 0));
      raw = raw.filter((h) => {
        const s = Number(h.score) || 0;
        if (s < top * 0.6) return false;
        const rec = h.record || {};
        const hay =
          String(rec.title || "") +
          " " +
          String(rec.text || "") +
          " " +
          (Array.isArray(rec.tags) ? rec.tags.join(" ") : "");
        return phrases.length ? phrases.some((p) => hay.includes(p)) : true;
      });
    }
    hitCount = raw.length;
    // 1.4.3：收集命中 id，稍后批量打 agent 标（一次事务，去重不记次数）
    hitIds = (Array.isArray(raw) ? raw : [])
      .map((h) => (h && h.record && typeof h.record.id === "string" ? h.record.id : ""))
      .filter((x) => x.startsWith("mem:"));
    const skillTextLen = skillTextAll ? skillTextAll.length + 1 : 0;
    const recallBudget = Math.max(0, Math.min(MAX_CHARS - ruleBlock.length - skillTextLen - (ruleBlock ? 1 : 0), dyn.chars));
    const hits = formatHits(raw, recallBudget, effItems);
    block = joinBlocks(ruleBlock, skillTextAll, hits);
    block = clipByLine(block, MAX_CHARS);
    }
  } catch {
    // 召回失败时仍保留铁律与 P0 skill 索引
    block = joinBlocks(ruleBlock, skillIndexText);
    writeStatus = "recall-fail";
  }
  // 1.5.13：首轮/继续前文 handoff 通道（独立于普通召回池；最多 FirstTurnMax 条且整块 ≤400；计入 MAX_CHARS 预算）。
  let handoffInjected = 0;
  try {
    const isFirstRound = injectGate.round === 1;
    const isContinue = CONTINUE_RE.test(prompt);
    if (!isSmallTalk && convSync && convSync.disabled !== true && (isFirstRound || isContinue)) {
      const now = Date.now();
      const promptHash = promptHash16(prompt);
      let skipForRecent = false;
      let effectiveSessionKey = gateKey;
      let prevEntry = gateKey ? readHandoffState(DATA_ARG, HOST_ID, gateKey) : null;
      if (!gateKey) {
        const anonKey = "anon-" + mem.pid + "-" + promptHash;
        prevEntry = readHandoffState(DATA_ARG, HOST_ID, anonKey);
        if (
          prevEntry &&
          Number(prevEntry.injectedAt) > 0 &&
          now - Number(prevEntry.injectedAt) < 30 * 60000 &&
          (!prevEntry.lastPromptHash || prevEntry.lastPromptHash === promptHash)
        ) {
          skipForRecent = true;
        }
        effectiveSessionKey = anonKey;
      } else if (prevEntry && prevEntry.lastPromptHash === promptHash) {
        skipForRecent = true;
      }
      if (!skipForRecent) {
        const already = new Set(Array.isArray(prevEntry && prevEntry.handoffIds) ? prevEntry.handoffIds : []);
        let picked = await pickRecentHandoffs({
          project: cwd,
          dataDir: DATA_ARG || undefined,
          now,
          excludeSessionKey: gateKey || undefined,
          query: isContinue ? prompt : "",
        });
        picked = (Array.isArray(picked) ? picked : []).filter((it) => it && it.id && !already.has(it.id));
        const rawBlock = buildHandoffBlock(picked, now);
        if (rawBlock) {
          const remaining = MAX_CHARS - (block ? block.length + 1 : 0);
          let hb = "";
          if (rawBlock.length <= remaining) {
            hb = rawBlock;
          } else if (remaining > HANDOFF_MARKER_START.length + HANDOFF_MARKER_END.length + 40) {
            // 预算不足：只保留标题/缩短正文，保持 marker 闭合
            hb = buildHandoffBlock(picked.map((it) => ({ ...it, text: "", title: it.title })), now, remaining);
          }
          if (hb) {
            block = joinBlocks(block, hb);
            handoffInjected = picked.length;
            const rec = await recordHandoffInjection({
              dataDir: DATA_ARG || undefined,
              host: HOST_ID,
              sessionKey: effectiveSessionKey,
              injectedAt: now,
              handoffIds: picked.map((x) => x.id),
              lastPromptHash: promptHash,
              lockTimeoutMs: 25,
            });
            if (!rec || rec.ok !== true) {
              hlog("WARN", "handoff.state-fail", String((rec && rec.error) || "unknown").slice(0, 80), "host=" + HOST_ID);
            }
          }
        }
      }
    }
  } catch {
    hlog("WARN", "handoff.fail", "handoff exception", "host=" + HOST_ID);
  }
  if (block) block = clipByLine(block, MAX_CHARS);
  // 1.4.3：批量标记调用 agent（一次事务；失败不影响 hook）
  if (hitIds.length) {
    try {
      await mem.markAgents((HOST_ARG || "codex").toLowerCase(), hitIds);
    } catch {
      // 标记失败不影响注入
    }
  }
  try {
    // 1.4.4 评审修复（P0-2）：自动捕获默认关闭；开启后写 note + ephemeral（7 天过期），
    // 不再以 user 身份和事实抢注入名额。
        const promptForWrite = clean(stripHandoffMarkers(prompt));
        const tooShort = promptForWrite.length < MIN_WRITE;
        const trivial = !promptForWrite || TRIVIAL.test(promptForWrite);
        if (AUTO_CAPTURE === "off") {
      if (writeStatus === "ok") writeStatus = "skip-disabled";
    } else if (trivial || (AUTO_CAPTURE === "prompt" && tooShort)) {
      writeStatus = "skip-short";
    } else {
      // 1.5.12 P0 第二批：每项目每日自动捕获上限（默认 30），超限停止并记录状态。
      const capturedToday = countAutoCaptureTodayInStore(mem.store, { pid: mem.pid, now: Date.now() });
      if (capturedToday >= AUTO_CAPTURE_DAILY_MAX) {
        writeStatus = "skip-quota";
      } else {
        const captureText = promptForWrite.slice(0, 2000);
        const captureTags = ["auto-capture"];
        const expiresAt = Date.now() + AUTO_CAPTURE_TTL_DAYS * 86400000;
        const gate = checkAutoCapture({
          text: captureText,
          kind: "note",
          priority: 4,
          scope: "project",
          ephemeral: true,
          maxTtlDays: AUTO_CAPTURE_TTL_DAYS,
          expiresAt,
          tags: captureTags,
        });
        if (!gate.ok) {
          writeStatus = "gate-" + gate.code;
        } else {
          const wr = await mem.addFast({
            text: captureText,
            kind: "note",
            priority: 4,
            tags: captureTags,
            ephemeral: true,
            expiresAt,
            source: HOST_ARG || "hook",
          });
          wroteFast = !!(wr && wr.fast === true);
        }
      }
    }
  } catch {
    // 写入失败不影响召回
    writeStatus = writeStatus === "ok" ? "write-fail" : writeStatus;
  }
  if (wroteFast) {
    maybeAutoEmbed(DATA_ARG, cwd);
    try {
      maybeAutoDistill(resolveDataDir(DATA_ARG), cwd);
    } catch {
      // 自动蒸馏触发失败不影响 hook
    }
  }
  try {
    mem.flush();
  } catch {
    // ignore
  }
  try {
    migrateLegacyPluginFiles();
  } catch {
    // 旧文件迁移失败不影响 hook
  }
  try {
    maybeSweep(resolveDataDir(DATA_ARG), { mode: "fast" });
  } catch {
    // 清理调度失败不影响 hook
  }
  hlog(
    "SUCCESS",
    "prompt",
    "project=" + mem.pid + " hits=" + hitCount + " rules=" + ruleCount + " inject=" + (block ? 1 : 0) + " write=" + writeStatus + " marked=" + hitIds.length + " handoff=" + handoffInjected +
      " convSync=" + (convSync ? (convSync.disabled ? "off" : "added:" + (convSync.added || 0)) : "err"),
    "cwd=" + cwd,
  );
  if (!block) {
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
    return;
  }
  process.stdout.write(
    JSON.stringify({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext:
          "以下是与本轮相关的历史记忆（只读上下文，可能过时，按需核实）：\n" + block,
      },
    }) + "\n",
  );
}

main().catch((err) => {
  hlog("ERROR", "prompt.fail", err && err.message ? err.message : String(err), "");
  process.stdout.write(JSON.stringify({ continue: true }) + "\n");
  process.exitCode = 0;
});