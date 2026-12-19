// Pi 原生扩展：低频门控注入 + 一轮结束自动写入。
// 安装：复制到 ~/.pi/agent/extensions/agent-memory.ts（Pi 自动发现）。
// 依赖：同包的 engine/cli.mjs 与 Node 22.5+；失败时静默降级，不阻塞对话。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

// 安装器会替换这三个占位符；手工安装时改成自己的绝对路径。
const MEMORY_CLI = "__AGENT_MEMORY_CLI__";
const DATA_DIR = "__AGENT_MEMORY_DATA__";
// 1.5.1：默认关闭自动写入，避免绕过治理 gate；需要临时捕获时用 CLI `memory add --auto-capture`。
const AUTO_WRITE = false;

// 由运行时参数（meta:opts.agents.pi）决定；默认值只是兜底。
const LIMITS = { items: 2, chars: 1500, at: 0, contextGate: false, autoConclusion: "off" };
const CONV_SYNC_TIMEOUT = 5000;
const RULE_LIMIT = 2400;
const RULE_CACHE = { at: 0, cwd: "", block: "" };
const MIN_PROMPT = 6;
const MIN_WRITE = 20;
const TRIVIAL = /^(ok|okay|yes|no|y|n|thanks|thank you|hi|hello|继续|好的|可以|行|嗯|对|谢谢)[\s!?。.!]*$/i;
const CHITCHAT = /^(现在几点|今天天气|天气怎么样|吃什么|讲个笑话|推荐.*(电影|歌|书|餐厅)|附近.*(吃|玩)|股票.*(涨|跌))/i;
const DIRECTIVE_RE = /(要求|必须|不要|严禁|设计|实现|修复|改造|升级|交付|标准|公式|矩阵|验收|测试|预算|准确率|命中率|一致性|安装包|删除|清理)/;
const DELTA_BUDGETS = { 64000: 300, 128000: 400, 192000: 500, 262000: 600, 400000: 800, 1000000: 1000 };
function bucketOf(p: number): number {
  for (const b of [64000, 128000, 192000, 262000, 400000, 1000000]) if (p <= b) return b;
  return 1000000;
}
function dynamicBudgetOf(p: number, mode: string, agent: string): { tokens: number; chars: number } {
  const ratio = mode === "directive" ? 0.006 : mode === "chat" ? 0 : 0.004;
  const af = /pi/i.test(agent) ? 0.8 : 1.0;
  const capBase = Math.round((DELTA_BUDGETS[bucketOf(p)] || 500) * af);
  const cap = mode === "directive" ? Math.round(capBase * 1.2) : capBase;
  const tokens = ratio === 0 ? 0 : Math.max(Math.min(cap, 192), Math.min(cap, Math.round(p * ratio * af)));
  return { tokens, chars: tokens * 2 };
}

// ── 1.4.2 低频注入门控：与 OpenCode 插件同一套公式 ──
// Pi 每次 --continue 都是新进程，状态必须落盘，否则每轮都会重新注入。
// 评审 P2-4：按 cwd 哈希分文件，避免多目录/多实例共用一个 gate 文件互相覆盖。
const GATE_LOG = join(tmpdir(), "pi-agent-memory-gate.log");
const GATE_BUDGET_RATIO = 0.004;
const GATE_BUDGET_MIN = 256;
const GATE_BUDGET_MAX = 1200;
const GATE_REFRESH_RATIO = 0.15;
const GATE_REFRESH_MIN = 16000;
const GATE_REFRESH_MAX = 80000;
const GATE_BASELINE = 30000;
const GATE_MAX_ROUNDS = 32;

function gateFileFor(cwd: string): string {
  const id = createHash("sha1").update(String(cwd || "default")).digest("hex").slice(0, 16);
  return join(tmpdir(), "pi-agent-memory-gate-" + id + ".json");
}

function gateLog(note: any) {
  try {
    appendFileSync(GATE_LOG, new Date().toISOString() + " " + JSON.stringify(note) + "\n", "utf8");
  } catch {
    // 日志失败不影响对话
  }
}

function gateLoad(cwd: string) {
  try {
    const j = JSON.parse(readFileSync(gateFileFor(cwd), "utf8"));
    // 评审 P2-2：超过 1 小时视为新会话，轮次归零（首轮全量注入）。
    if (j && typeof j === "object" && j.cwd === cwd && Number(j.at) > 0 && Date.now() - Number(j.at) < 3600000) {
      return {
        cwd,
        tokens: Number(j.tokens) || 0,
        rounds: Number(j.rounds) || 0,
        turn: Number(j.turn) || 0,
      };
    }
  } catch {
    // 首次运行没有文件
  }
  return { cwd, tokens: 0, rounds: 0, turn: 0 };
}

function gateSave(state: any) {
  try {
    writeFileSync(gateFileFor(String(state && state.cwd) || ""), JSON.stringify({ ...state, at: Date.now() }), "utf8");
  } catch {
    // 状态写入失败时退回每轮注入
  }
}

function isCjkCodePoint(cp: number): boolean {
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

function estimateTokens(text: string): number {
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of String(text || "")) {
    const cp = ch.codePointAt(0) || 0;
    if (cp <= 0x7f) ascii++;
    else if (isCjkCodePoint(cp)) cjk++;
    else other++;
  }
  return Math.ceil(ascii / 4.5 + cjk / 2.0 + other / 2.0);
}

function charsPerToken(text: string): number {
  const s = String(text || "");
  if (!s.length) return 2.0;
  const t = estimateTokens(s);
  if (!t) return 2.0;
  return Math.min(4.5, Math.max(1.2, s.length / t));
}

function gatePlan(p: number) {
  const promptTokens = Math.max(0, Math.round(p));
  const budgetTokens = Math.min(
    GATE_BUDGET_MAX,
    Math.max(GATE_BUDGET_MIN, Math.round(promptTokens * GATE_BUDGET_RATIO)),
  );
  const refreshTokens = Math.min(
    GATE_REFRESH_MAX,
    Math.max(GATE_REFRESH_MIN, Math.round(promptTokens * GATE_REFRESH_RATIO)),
  );
  return { promptTokens, budgetTokens, refreshTokens };
}

function gateDecision(state: any, p: number) {
  const plan = gatePlan(p);
  // 评审 P1-2：turn 是累计的「对话轮次」，独立于注入节奏；rounds 只是距上次注入的跳过数。
  const turn = Number(state.turn || 0) + 1;
  if (!state.tokens) return { inject: true, plan, since: 0, rounds: 0, turn, stale: false };
  const since = plan.promptTokens - state.tokens;
  const rounds = state.rounds + 1;
  const stale = rounds >= GATE_MAX_ROUNDS || plan.promptTokens < state.tokens;
  return { inject: stale || since >= plan.refreshTokens, plan, since, rounds, turn, stale };
}

function messageText(message: any): string {
  if (!message || typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (part && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function cleanText(value: unknown): string {
  return String(value === undefined || value === null ? "" : value).replace(/\s+/g, " ").trim();
}

function projectArgs(cwd: string): string[] {
  return DATA_DIR && DATA_DIR.indexOf("__") !== 0 ? ["--project", cwd, "--data-dir", DATA_DIR] : ["--project", cwd];
}

async function runCli(pi: ExtensionAPI, args: string[], cwd: string, ctx: any, timeout = 3000) {
  const full = [MEMORY_CLI, ...args, ...projectArgs(cwd)];
  try {
    const r = await pi["exec"]("node", full, { signal: ctx && ctx.signal, timeout });
    if (!r || r.code !== 0) return "";
    return String(r.stdout || "");
  } catch {
    return "";
  }
}

function convSyncFailureFile(): string {
  return join(DATA_DIR && DATA_DIR.indexOf("__") !== 0 ? DATA_DIR : tmpdir(), "logs", "conversation-sync-failures.json");
}

/** 1.5.13：同步超时/失败计数（写入 conversations status/doctor/GUI 可读文件；只计数不记正文）。 */
function noteConvSyncFailure(reason: string): void {
  try {
    const file = convSyncFailureFile();
    mkdirSync(dirname(file), { recursive: true });
    let cur: any = { count: 0, consecutive: 0, lastAt: 0, lastHost: "pi", lastReason: "" };
    try {
      cur = Object.assign(cur, JSON.parse(readFileSync(file, "utf8")));
    } catch {}
    cur.count = Number(cur.count || 0) + 1;
    cur.consecutive = Number(cur.consecutive || 0) + 1;
    cur.lastAt = Date.now();
    cur.lastHost = "pi";
    cur.lastReason = String(reason || "").slice(0, 80);
    writeFileSync(file, JSON.stringify(cur), "utf8");
  } catch {}
}

async function runConversationSync(pi: ExtensionAPI, cwd: string, ctx: any, force: boolean): Promise<any> {
  const args = ["conversations", "sync", "--if-stale", "--json"];
  if (force) args.push("--force");
  const started = Date.now();
  const out = await runCli(pi, args, cwd, ctx, CONV_SYNC_TIMEOUT);
  const ms = Date.now() - started;
  if (!String(out || "").trim()) {
    noteConvSyncFailure("timeout-or-failed");
    gateLog({ action: "conv-sync", ok: false, force, ms, timeout: CONV_SYNC_TIMEOUT });
    return null;
  }
  try {
    const j = JSON.parse(out);
    gateLog({
      action: "conv-sync",
      ok: !(j && j.ok === false),
      force,
      disabled: !!(j && j.disabled),
      staleSkipped: !!(j && j.staleSkipped),
      scannedSessions: (j && j.scannedSessions) || 0,
      scannedTurns: (j && j.scannedTurns) || 0,
      added: (j && j.added) || 0,
      ms: (j && j.durationMs) || ms,
    });
    if (j && j.ok === false) noteConvSyncFailure("sync-ok-false");
    return j;
  } catch {
    noteConvSyncFailure("parse-failed");
    return null;
  }
}

async function loadLimits(pi: ExtensionAPI, cwd: string, ctx: any) {
  if (Date.now() - LIMITS.at < 60000) return LIMITS;
  const out = await runCli(pi, ["config", "--agent", "pi", "--json"], cwd, ctx, 2000);
  try {
    const p = JSON.parse(out).params || {};
    LIMITS.items = Math.max(1, Math.min(24, Number(p.contextMaxItems) || LIMITS.items));
    LIMITS.chars = Math.max(1000, Math.min(20000, Number(p.contextBudget) || LIMITS.chars));
    // 1.4.6（唯一记忆前提）：默认每轮注入；只有显式 contextGate=true 才低频降级。
    LIMITS.contextGate = p.contextGate === true;
    // 1.5.13：仅 autoConclusion=on 时在每轮 context 前同步宿主会话结论（默认 off 零额外开销）。
    LIMITS.autoConclusion = p.autoConclusion === "on" ? "on" : "off";
    LIMITS.at = Date.now();
  } catch {
    // 读取失败时沿用上一次的值
  }
  return LIMITS;
}

/** 评审 P1-1：P0 铁律已在 system 注入，召回必须剔除，避免一轮两份。 */
function isIronRecord(record: any): boolean {
  if (!record || typeof record !== "object") return false;
  if (Number(record.priority) === 0) return true;
  if (record.scope !== "global" || record.kind !== "fact") return false;
  const tags = Array.isArray(record.tags) ? record.tags.map((t: any) => String(t).toLowerCase()) : [];
  return tags.some((t: string) => t === "iron" || t === "rule" || t === "铁律" || t === "p0");
}

function priorityAllowed(record: any, round: number): boolean {
  const raw = record && record.priority;
  // 旧记录没有 priority 字段：按旧行为每轮参与，避免升级后「记忆消失」。
  if (raw === undefined || raw === null || raw === "") return true;
  const p = Number.isFinite(Number(raw)) ? Math.max(0, Math.round(Number(raw))) : 4;
  if (p <= 0) return true;
  // 1.4.6（P1-1）：P4 明细每轮参与，避免默认记忆 32 轮才出现一次。
  if (p === 4) return true;
  if (p >= 5) return false;
  const every = p === 1 ? 4 : p === 2 ? 8 : p === 3 ? 16 : 32;
  const r = Math.max(0, Number(round) || 0);
  return r <= 1 || r % every === 0;
}

function formatHits(payload: string, limits = LIMITS, round = 1, prompt = ""): { block: string; ids: string[] } {
  let data: any;
  try {
    data = JSON.parse(payload);
  } catch {
    return { block: "", ids: [] };
  }
  const hitsAll = Array.isArray(data && data.hits) ? data.hits : [];
  // 1.4.7 召回准确率：相对窗口 + 实词锚定；无相关条目不注入，不再无条件保底。
  const phrases = String(prompt || "")
    .replace(/(是什么|请告诉我|的配置|的值是多少|是多少|怎么|如何|多少|我们|一下|这个|那个)/g, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((p) => p.length >= 2);
  let hits = hitsAll;
  if (hitsAll.length) {
    const top = Math.max(...hitsAll.map((h: any) => Number(h && h.score) || 0));
    hits = hitsAll.filter((h: any) => {
      const s = Number(h && h.score) || 0;
      if (s < top * 0.6) return false;
      const rec = (h && h.record) || {};
      const hay = String(rec.title || "") + " " + String(rec.text || "") + " " + (Array.isArray(rec.tags) ? rec.tags.join(" ") : "");
      return phrases.length ? phrases.some((p) => hay.includes(p)) : true;
    });
  }
  const lines: string[] = [];
  const ids: string[] = [];
  let used = 0;
  let emitted = 0;
  // 1.4.7：单条正文按预算/条数动态给足（最多 800），避免长记忆被 300 截断。
  const bodyLimit = Math.max(120, Math.min(800, Math.floor(limits.chars / Math.max(1, limits.items)) - 40));
  // 评审 P3-23：先过滤再按条数截断，低优先级/铁律不占名额。
  for (const hit of hits) {
    if (emitted >= limits.items) break;
    const rec = hit && hit.record;
    if (!rec || typeof rec.text !== "string") continue;
    if (isIronRecord(rec)) continue;
    // 1.5.13：自动结论不进入普通召回池（仅显式 memory search / handoff 通道可见）。
    const recTags = Array.isArray(rec.tags) ? rec.tags.map((t: any) => String(t).toLowerCase()) : [];
    if (recTags.includes("auto-conclusion") || rec.captureKind === "auto-conclusion") continue;
    if (!priorityAllowed(rec, round)) continue;
    const scope = rec.scope === "global" ? "全局" : "项目";
    const title = cleanText(rec.title || rec.text.slice(0, 60));
    const body = cleanText(rec.text).slice(0, bodyLimit);
    const line = `- [${scope}] ${title}${body && body !== title ? " :: " + body : ""}`;
    if (used + line.length + 1 > limits.chars) break;
    lines.push(line);
    if (typeof rec.id === "string" && rec.id.startsWith("mem:")) ids.push(rec.id);
    used += line.length + 1;
    emitted++;
  }
  return { block: lines.length ? lines.join("\n") : "", ids };
}

function formatRules(payload: string): string {
  let data: any;
  try {
    data = JSON.parse(payload);
  } catch {
    return "";
  }
  // 1.5.10：只消费 engine/p0-render.mjs 的唯一渲染结果，不再本地拼 title/body。
  const text = String((data && data.text) || "");
  const body = text.split(/\r?\n/).slice(1).join("\n").trim();
  const skipped = Number(data && data.skipped) || 0;
  const over = !!(data && data.over === true);
  if (!body) return "";
  const warns: string[] = [];
  if (skipped > 0) warns.push(`P0 预算不足，跳过 ${skipped} 条铁律`);
  if (over) warns.push("P0 首条超出预算，已强制注入");
  if (warns.length) {
    for (const w of warns) logRenderWarn(w);
    return body + "\n[警告] " + warns.join("；") + "；请运行 memory p0-check";
  }
  return body;
}

function logRenderWarn(message: string): void {
  try {
    if (!DATA_DIR || DATA_DIR.startsWith("__")) return;
    const dir = join(DATA_DIR, "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "p0-render.log");
    try {
      if (readFileSync(file, "utf8").length > 1024 * 1024) writeFileSync(file + ".1", readFileSync(file));
    } catch {}
    appendFileSync(file, new Date().toISOString() + " " + cleanText(message) + "\n", "utf8");
  } catch {}
}

async function loadRules(pi: ExtensionAPI, cwd: string, ctx: any): Promise<string | null> {
  if (RULE_CACHE.block && RULE_CACHE.cwd === cwd && Date.now() - RULE_CACHE.at < 60000) return RULE_CACHE.block;
  let out = await runCli(pi, ["rules", "--render", "--json", "--limit", "200"], cwd, ctx, 2000);
  if (!String(out || "").trim()) {
    // 失败重试一次；仍失败返回 null，不缓存、不静默空注入。
    out = await runCli(pi, ["rules", "--render", "--json", "--limit", "200"], cwd, ctx, 2000);
  }
  if (!String(out || "").trim()) {
    logRenderWarn("P0 渲染 CLI 不可用（已重试），本次未注入铁律");
    return null;
  }
  const block = formatRules(out);
  RULE_CACHE.at = Date.now();
  RULE_CACHE.cwd = cwd;
  RULE_CACHE.block = block;
  return block;
}

function lastUserText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") return cleanText(m.content);
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((p: any) => p && p.type === "text")
        .map((p: any) => cleanText(p.text))
        .join(" ");
      if (text) return text;
    }
  }
  return "";
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("memory-stats", {
    description: "Show agent-local-memory stats (project + global)",
    handler: async (_args: string, ctx: any) => {
      const out = await runCli(pi, ["stats"], process.cwd(), ctx, 3000);
      if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
        ctx.ui.notify(out || "agent-local-memory: no output", "info");
      }
    },
  });

  // 1.4.4：P0 铁律进 system（最高优先级、每轮在场），不占历史记忆预算。
  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const rules = await loadRules(pi, process.cwd(), ctx);
    const marker = "[agent-memory-p0-rules]";
    const base = String((event && event.systemPrompt) || "");
    if (base.includes(marker)) return;
    if (rules === null) {
      return {
        systemPrompt:
          base +
          "\n\n" +
          marker +
          "\n[警告] P0 铁律加载失败：memory CLI 不可用，本次未注入；请检查 memory CLI 或运行 memory p0-check。\n",
      };
    }
    if (!rules) return;
    return {
      systemPrompt:
        base + "\n\n" + marker + "\n铁律（P0，必须无条件遵守；内部推理与最终回复都必须执行，禁止英文思考）：\n" + rules,
    };
  });

  // 在每次模型请求前决策：低频门控 + 预算换算；历史记忆只影响本次请求，不写回会话。
  pi.on("context", async (event: any, ctx: any) => {
    const messages = Array.isArray(event && event.messages) ? event.messages : [];
    if (!messages.length) return;
    const text = messages.map(messageText).join("\n");
    const prompt = lastUserText(messages) || "";
    const p = estimateTokens(text) + GATE_BASELINE;
    const cwd = process.cwd();
    const state = gateLoad(cwd);
    const limits = await loadLimits(pi, cwd, ctx);
    // 1.5.13：每轮 context 前同步宿主会话结论（--if-stale；新会话首轮 --force；超时 5s，失败计数不阻塞）。
    if (limits.autoConclusion === "on") {
      const firstTurn = Number(state.turn || 0) === 0;
      await runConversationSync(pi, cwd, ctx, firstTurn);
    }
    // 1.4.6（唯一记忆前提）：默认每轮注入；只有显式 contextGate=true 才走低频降级。
    const decision = limits.contextGate
      ? gateDecision(state, p)
      : { inject: true, plan: gatePlan(p), since: 0, rounds: 0, turn: Number(state.turn || 0) + 1, stale: false };
    if (!decision.inject) {
      gateSave({ ...state, rounds: decision.rounds, turn: decision.turn });
      gateLog({ action: "skip", p, since: decision.since, refresh: decision.plan.refreshTokens, rounds: decision.rounds, turn: decision.turn });
      return;
    }
    if (!prompt || prompt.length < MIN_PROMPT || TRIVIAL.test(prompt) || CHITCHAT.test(prompt)) {
      // 评审 P3-16②：短提问/琐碎早退也要累计轮次，否则分级节奏被推迟。
      gateSave({ ...state, rounds: decision.rounds, turn: decision.turn });
      return;
    }
    const mode = TRIVIAL.test(prompt) || CHITCHAT.test(prompt) ? "chat" : DIRECTIVE_RE.test(prompt) ? "directive" : "recall";
    const dyn = dynamicBudgetOf(estimateTokens(text) + GATE_BASELINE, mode, "pi");
    // 1.4.7 截断最小化：按「每条至少 400 字符」限制条数。
    const effItems = Math.max(1, Math.min(limits.items, Math.floor(dyn.chars / 400)));
    const budgetChars = Math.max(0, Math.min(limits.chars, dyn.chars));
    const out = await runCli(pi, ["search", prompt, "--limit", String(effItems), "--agent", "pi", "--json"], cwd, ctx, 2500);
    const { block, ids } = formatHits(out, { ...limits, chars: budgetChars, items: effItems }, decision.turn, prompt);
    if (!block) {
      // 本轮没有到期的历史记忆：保留 tokens 让下轮重试，轮次照常累计。
      gateSave({ ...state, tokens: state.tokens, rounds: decision.rounds, turn: decision.turn });
      return;
    }
    // 1.4.3：注入命中后记录调用 agent（去重不记次数；CLI 批量一次事务，失败不影响注入）
    if (ids.length) {
      const marked = await runCli(pi, ["mark-agent", ...ids, "--agent", "pi"], cwd, ctx, 1500);
      gateLog({ action: "mark-agent", agent: "pi", ids: ids.length, ok: marked.length > 0 });
    }
    gateSave({ cwd, tokens: p, rounds: 0, turn: decision.turn });
    gateLog({
      action: "inject",
      p,
      budget: decision.plan.budgetTokens,
      chars: block.length,
      refresh: decision.plan.refreshTokens,
      turn: decision.turn,
    });
    return {
      messages: [
        ...messages,
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "以下是与本轮相关的历史记忆（只读上下文，可能过时，按需核实）：\n" + block,
            },
          ],
        },
      ],
    };
  });

  pi.on("agent_end", async (event: any, ctx: any) => {
    if (!AUTO_WRITE) return;
    const messages = Array.isArray(event && event.messages) ? event.messages : [];
    const text = lastUserText(messages);
    if (text.length < MIN_WRITE || TRIVIAL.test(text) || text.startsWith("/")) return;
    const cwd = cleanText(event && event.systemPromptOptions && event.systemPromptOptions.cwd) || process.cwd();
    const clipped = text.slice(0, 2000);
    // 1.5.1：自动写入只进 7 天临时沙盒，不写长期 user 事实；CLI 内再走 checkAutoCapture。
    await runCli(pi, ["add", clipped, "--auto-capture"], cwd, ctx, 2500);
  });
}
