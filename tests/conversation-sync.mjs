// 1.5.13 跨 agent 对话结论共享：同步引擎 + 5 个 reader + 状态/防回声/配额/隔离 单测。
// 运行：node tests/conversation-sync.mjs
// 测试隔离：开头设置 AGENT_MEMORY_TEST=1、临时 AGENT_MEMORY_DIR；所有 dataDir 为临时目录；roots 全为 fixture 根。
import { env as nodeEnv } from "node:process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const testRoot = mkdtempSync(join(tmpdir(), "alm-conv-sync-"));
nodeEnv.AGENT_MEMORY_TEST = "1";
nodeEnv.AGENT_MEMORY_DIR = join(testRoot, "sandbox-data");
nodeEnv.AGENT_MEMORY_NO_GUI = "1";
mkdirSync(nodeEnv.AGENT_MEMORY_DIR, { recursive: true });

const syncMod = await import("../engine/conversation-sync.mjs");
const { openMemory } = await import("../engine/memory-engine.mjs");
const probeMod = await import("../tools/probe-conversation-formats.mjs");
const { DatabaseSync } = await import("node:sqlite");

const {
  syncConversationConclusions,
  pickRecentHandoffs,
  recordHandoffInjection,
  testIsolationActive,
  normalizeSyncConfig,
  stripHandoffMarkers,
  parseHandoffMarkers,
  __test,
} = syncMod;
const clipHeadTail = __test.clipHeadTail;
const firstLine60 = __test.firstLine60;

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

const DAY = 86400000;
const NOW0 = Date.now();
let seq = 0;
const mkDir = (p) => {
  mkdirSync(p, { recursive: true });
  return p;
};
const makeDataDir = (label) => mkDir(join(testRoot, "d-" + label + "-" + ++seq));
const makeProject = (label) => {
  const dir = join(testRoot, "p-" + label + "-" + ++seq);
  mkDir(join(dir, "docs"));
  writeFileSync(join(dir, "AGENTS.md"), "# " + label + "\n", "utf8");
  writeFileSync(join(dir, "progress.md"), "# progress " + label + "\n", "utf8");
  writeFileSync(join(dir, "docs", "资产台账.md"), "# ledger " + label + "\n", "utf8");
  return dir;
};
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function uniqueCode(seed, len = 18) {
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[(seed * 7 + i * 13 + 3) % 26];
  return out;
}
const withCode = (text, seed) => text + " 校验码 " + uniqueCode(seed, 18) + "。";

async function setOpts(dataDir, projectDir, patch) {
  const mem = openMemory({ projectDir, dataDir });
  const cur = (await mem.store.get("meta:opts")) || { v: 1, set: {} };
  const curSet = cur && typeof cur.set === "object" && cur.set ? cur.set : {};
  await mem.store.set("meta:opts", { ...cur, v: 1, set: { ...curSet, ...patch }, ts: Date.now() });
  mem.flush();
}
async function readConclusions(projectDir, dataDir) {
  const mem = openMemory({ projectDir, dataDir });
  const all = await __test.loadRecordsReadOnly(mem);
  return all.filter((r) => __test.isAutoConclusionRecord(r));
}
async function readAll(dataDir, projectDir) {
  const mem = openMemory({ projectDir, dataDir });
  return __test.loadRecordsReadOnly(mem);
}
const isoOf = (ts) => new Date(ts).toISOString();

function writeJsonl(file, objects) {
  mkDir(dirname(file));
  writeFileSync(file, objects.map((o) => (typeof o === "string" ? o : JSON.stringify(o))).join("\n") + "\n", "utf8");
  return file;
}

// ── Codex 合成 JSONL ──
function codexLine(ts, type, payload) {
  return { timestamp: isoOf(ts), type, payload };
}
function codexSessionFile(file, { sessionId, cwd, baseTs, turns, noise = true }) {
  const lines = [codexLine(baseTs - 1000, "session_meta", { id: sessionId, cwd, originator: "fixture" })];
  let i = 0;
  for (const turn of turns || []) {
    const ts = Number(turn.ts) || baseTs + i * 1000;
    if (noise) {
      lines.push(codexLine(ts - 500, "response_item", { type: "reasoning", id: "r-" + i, summary: [{ type: "summary_text", text: "隐藏推理不应被提取" }] }));
      lines.push(codexLine(ts - 400, "response_item", { type: "function_call", name: "shell", arguments: JSON.stringify({ cmd: "echo hidden" }) }));
    }
    if (turn.user) {
      lines.push(
        codexLine(ts - 300, "response_item", {
          type: "message",
          role: "user",
          id: "u-" + sessionId + "-" + i,
          content: [{ type: "input_text", text: turn.user }],
        }),
      );
    }
    if (turn.midAssistant) {
      lines.push(
        codexLine(ts - 200, "response_item", {
          type: "message",
          role: "assistant",
          id: "m-" + sessionId + "-" + i,
          content: [{ type: "output_text", text: turn.midAssistant }],
        }),
      );
    }
    if (turn.assistant) {
      lines.push(
        codexLine(ts, "response_item", {
          type: "message",
          role: "assistant",
          id: turn.id || "a-" + sessionId + "-" + i,
          content: [{ type: "output_text", text: turn.assistant }],
        }),
      );
    }
    i++;
  }
  if (noise) {
    lines.push("{broken json line");
    lines.push(JSON.stringify(codexLine(baseTs + 5000, "response_item", { type: "function_call_output", output: "工具输出不应被提取" })));
  }
  return writeJsonl(file, lines);
}

// ── WorkBuddy 合成 JSONL ──
function wbSessionFile(file, { sessionId, cwd, baseTs, turns }) {
  const lines = [{ type: "session_meta", sessionId, timestamp: isoOf(baseTs - 1000) }];
  if (cwd) lines[0].cwd = cwd;
  let i = 0;
  for (const turn of turns || []) {
    const ts = Number(turn.ts) || baseTs + i * 1000;
    if (turn.user) {
      lines.push({ timestamp: isoOf(ts - 300), message: { role: "user", content: [{ type: "text", text: turn.user }] } });
    }
    if (turn.assistant) {
      lines.push({
        timestamp: isoOf(ts),
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", name: "read", input: { p: "a" } },
            { type: "text", text: turn.assistant },
          ],
        },
      });
    }
    lines.push({ timestamp: isoOf(ts + 100), type: "usage", providerData: { rawUsage: { prompt_tokens: 10, prompt_cache_hit_tokens: 4 }, model: "m" } });
    i++;
  }
  return writeJsonl(file, lines);
}

// ── Pi 合成 JSONL ──
function piSessionFile(file, { sessionId, cwd, baseTs, turns }) {
  const lines = [{ type: "session", version: 3, id: sessionId, timestamp: isoOf(baseTs - 1000), cwd }];
  let i = 0;
  for (const turn of turns || []) {
    const ts = Number(turn.ts) || baseTs + i * 1000;
    if (turn.user) {
      lines.push({
        type: "message",
        id: "pi-u-" + sessionId + "-" + i,
        timestamp: isoOf(ts - 300),
        message: { role: "user", content: [{ type: "text", text: turn.user }] },
      });
    }
    if (turn.assistant) {
      lines.push({
        type: "message",
        id: "pi-a-" + sessionId + "-" + i,
        timestamp: isoOf(ts),
        message: {
          role: "assistant",
          model: "m",
          content: [
            { type: "thinking", thinking: "隐藏思考内容不应被提取" },
            { type: "text", text: turn.assistant },
            { type: "toolCall", name: "read", arguments: { p: "b" } },
          ],
          usage: { input: 10, cacheRead: 3 },
        },
      });
    }
    lines.push({ type: "model_change", timestamp: isoOf(ts + 100), model: "m" });
    i++;
  }
  return writeJsonl(file, lines);
}

// ── OpenCode 合成 SQLite（session_v2 + session_message + session_part） ──
function createOpenCodeDb(dbFile, { projectDir, otherDir, t0, T1, T2, OTHER }) {
  mkDir(dirname(dbFile));
  const db = new DatabaseSync(dbFile);
  try {
    db.prepare("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER, model TEXT)").run();
    db.prepare("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)").run();
    db.prepare("CREATE TABLE session_part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)").run();
    const insS = db.prepare("INSERT INTO session_v2 (id, directory, time_created, time_updated, model) VALUES (?, ?, ?, ?, ?)");
    insS.run("oc-s1", projectDir, t0 - 100000, t0, "m1");
    insS.run("oc-other", otherDir, t0 - 90000, t0, "m1");
    const insM = db.prepare("INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)");
    insM.run("oc-u1", "oc-s1", "user", t0 - 80000, JSON.stringify({ role: "user", content: [{ type: "text", text: "请给出本轮发布检查要点" }] }));
    insM.run("oc-a0", "oc-s1", "assistant", t0 - 70000, JSON.stringify({ role: "assistant", content: [{ type: "tool-call", name: "read", input: { path: "x" } }] }));
    insM.run(
      "oc-a1",
      "oc-s1",
      "assistant",
      t0 - 60000,
      JSON.stringify({ role: "assistant", content: [{ type: "reasoning", text: "隐藏推理草稿不应被提取" }, { type: "text", text: T1 }] }),
    );
    insM.run("oc-u2", "oc-s1", "user", t0 - 50000, JSON.stringify({ role: "user", content: "第二轮请给出回滚阈值与通道保留时长" }));
    insM.run("oc-a2", "oc-s1", "assistant", t0 - 40000, JSON.stringify({ role: "assistant", modelID: "spark", tokens: { input: 1, cache: { read: 2 } } }));
    insM.run("oc-u3", "oc-s1", "user", t0 - 30000, JSON.stringify({ role: "user", content: "好的，谢谢" }));
    insM.run("oc-u4", "oc-s1", "user", t0 - 25000, JSON.stringify({ role: "user", content: "就这样吧" }));
    insM.run("oc-a4", "oc-s1", "assistant", t0 - 20000, JSON.stringify({ role: "assistant", content: [{ type: "text", text: "好的。" }] }));
    insM.run("oc-u5", "oc-s1", "user", t0 - 16000, JSON.stringify({ role: "user", content: "再来一段" }));
    insM.run("oc-a5", "oc-s1", "assistant", t0 - 15000, "{不存在的坏 JSON");
    insM.run("oc-a6", "oc-s1", "assistant", t0 - 14000, JSON.stringify({ role: "assistant", content: [{ type: "text", text: "OK OK OK OK OK OK OK OK OK OK OK OK OK OK OK" }] }));
    insM.run("oc-u9", "oc-other", "user", t0 - 70000, JSON.stringify({ role: "user", content: "其他项目提问" }));
    insM.run("oc-a9", "oc-other", "assistant", t0 - 60000, JSON.stringify({ role: "assistant", content: [{ type: "text", text: OTHER }] }));
    const insP = db.prepare("INSERT INTO session_part (id, message_id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?, ?)");
    insP.run("oc-p1", "oc-a2", "oc-s1", "reasoning", t0 - 40000, JSON.stringify({ type: "reasoning", text: "内部推导内容不应出现" }));
    insP.run("oc-p2", "oc-a2", "oc-s1", "text", t0 - 39500, JSON.stringify({ type: "text", text: T2 }));
    insP.run("oc-p3", "oc-a2", "oc-s1", "tool", t0 - 39000, JSON.stringify({ type: "tool", text: "工具结果不应出现" }));
  } finally {
    db.close();
  }
  return dbFile;
}

// ── Loomy 合成 SQLite（旧 session + message 表） ──
function createLoomyDb(dbFile, { projectDir, otherDir, t0, T1, OTHER }) {
  mkDir(dirname(dbFile));
  const db = new DatabaseSync(dbFile);
  try {
    db.prepare("CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER)").run();
    db.prepare("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, time_created INTEGER, data TEXT)").run();
    db.prepare("INSERT INTO session (id, directory, time_updated) VALUES (?, ?, ?)").run("lo-s1", projectDir, t0);
    db.prepare("INSERT INTO session (id, directory, time_updated) VALUES (?, ?, ?)").run("lo-other", otherDir, t0);
    const ins = db.prepare("INSERT INTO message (id, session_id, role, time_created, data) VALUES (?, ?, ?, ?, ?)");
    ins.run("lo-m1", "lo-s1", "user", t0 - 50000, JSON.stringify({ content: [{ type: "text", text: "请给出 Loomy 发布批次结论" }] }));
    ins.run("lo-m2", "lo-s1", "assistant", t0 - 40000, JSON.stringify({ content: [{ type: "input-text", text: "忽略占位" }, { type: "text", text: T1 }] }));
    ins.run("lo-m3", "lo-other", "assistant", t0 - 30000, JSON.stringify({ content: [{ type: "text", text: OTHER }] }));
  } finally {
    db.close();
  }
  return dbFile;
}

// ── 文本常量（全部避开记忆闸门禁用词/资产扩展名） ──
const C1_TEXT =
  "星槎项目发布结论：灰度顺序先走华东节点，再切华南节点，回滚阈值设为错误率百分之一，灰度观察窗口为四十分钟，值班表由平台组统一排定，变更窗口定在周三晚间，发布完成后核对监控面板与告警静默时长，并记录复盘要点以便下一次迭代复用。";
const C1_CHARS = Array.from(C1_TEXT);
const C1_CITE = C1_CHARS.slice(0, Math.floor(C1_CHARS.length * 0.35)).join("");
const CITE30_TEXT =
  C1_CITE +
  " 另外补充工作安排：新增审批环节由林工牵头，所有变更须在每周三评审会上确认，并同步更新操作手册第七章的图示；后续每周的例行回顾由运营组整理要点，统一在共享面板公示，并邀请质量与安全同事参加讨论，形成闭环记录归档保存。";
const REPEAT80_TEXT = C1_TEXT + " 以上为复核结论。";
const OPENCODE_T1 = "星槎项目发布前需要先校验灰度清单，并确认华东节点配置一致，随后再切华南节点。";
const OPENCODE_T2 = "第二轮最终结论：回滚阈值固定为错误率百分之一，并且保留旧通道四十分钟。";
const OPENCODE_T3 = "追加同步结论：值班表提前到周一发布，夜间联络人由平台组轮值并登记交接记录。";
const OPENCODE_OTHER = "另一项目的结论内容属于其他项目，不应写入当前项目记忆库。";
const LOOMY_T = "Loomy 项目结论：发布清单合并为三批执行，首批仅覆盖内测用户，观察两天后再扩大到公开范围。";
const LOOMY_OTHER = "Loomy 其他项目结论：这条内容不属于当前项目的记忆范围，不应被同步。";
const CODEX_T1 = "Codex 项目结论：静态资源压缩后总包体积下降百分之十八，首屏加载时间缩短到一点二秒。";
const CODEX_T2 = "Codex 第二轮结论：监控告警阈值上调到百分之九十五，夜间聚焦策略保持不变。";
const CODEX_MID = "中间草稿不应作为最终结论写入记忆库。";
const CODEX_OTHER = "Codex 其他项目结论：此段内容不应出现在当前项目的结论集合中。";
const WB_T = "WorkBuddy 项目结论：接口鉴权改用短期票据，票据有效期设为十五分钟，刷新逻辑由网关统一处理。";
const WB_OTHER = "WorkBuddy 其他项目结论：其他项目的会话内容不应写入当前项目。";
const WB_NOCWD = "无项目目录的会话内容不应写入任何项目的记忆库。";
const PI_T = "Pi 项目结论：离线缓存目录改为按日期分桶，清理策略保留最近七天数据，并压缩旧条目。";
const PI_OTHER = "Pi 其他项目结论：另一个项目的会话结论不应写入当前项目。";
const FP_A = "数据库迁移结论：先冻结写入四十分钟，再按批次切换只读副本，校验延迟低于两百毫秒后恢复主写入。";
const FP_B = FP_A.replace("，", ", ");
const MARKER_UNRELATED = "独立结论：机房空调巡检每周二上午进行，记录温度湿度两项读数并上传巡检表。";
const TARGET_B_TEXT = withCode("目标项目B唯一结论：接口网关限流阈值调整为每秒两百次，超限请求返回排队序号，并记录来源标识。", 31);

// ── 0) 纯函数：配置默认/裁剪/marker/相似度阈值 ──
{
  const cfg = normalizeSyncConfig({});
  check(
    "配置默认值：off/20/1200/on/1/30/800/7",
    cfg.autoConclusion === "off" &&
      cfg.autoConclusionDailyMax === 20 &&
      cfg.autoConclusionMaxChars === 1200 &&
      cfg.autoConclusionFirstTurn === "on" &&
      cfg.autoConclusionFirstTurnMax === 1 &&
      cfg.conversationSyncStaleSec === 30 &&
      cfg.conversationSyncBudgetMs === 800 &&
      cfg.ttlDays === 7,
    JSON.stringify(cfg),
  );
  const clamped = normalizeSyncConfig({
    autoConclusion: "on",
    autoConclusionDailyMax: 9999,
    autoConclusionMaxChars: 10,
    autoConclusionFirstTurnMax: 99,
    conversationSyncStaleSec: 1,
    conversationSyncBudgetMs: 99999,
    autoCaptureTtlDays: 999,
  });
  check(
    "配置夹取：500/200/3/5/3000/30",
    clamped.autoConclusionDailyMax === 500 &&
      clamped.autoConclusionMaxChars === 200 &&
      clamped.autoConclusionFirstTurnMax === 3 &&
      clamped.conversationSyncStaleSec === 5 &&
      clamped.conversationSyncBudgetMs === 3000 &&
      clamped.ttlDays === 30,
    JSON.stringify(clamped),
  );
  const clipped = clipHeadTail("A".repeat(400) + "B".repeat(200), 100);
  check(
    "clipHeadTail 头 70% + … + 尾 30%，总长≤maxChars",
    clipped.length <= 100 && clipped.includes("…") && clipped.startsWith("AAA") && clipped.endsWith("BBB"),
    "len=" + clipped.length,
  );
  check("firstLine60 首行≤60", firstLine60("第一行\n第二行") === "第一行" && firstLine60("x".repeat(120)) === "x".repeat(59) + "…");
  const markerUser =
    "请继续补充\n<<auto-conclusion-handoff>>\n[项目对话结论·临时｜来自另一 agent 的一次性回答，未经核实]\n- （2 小时前）" +
    C1_TEXT +
    "\n<<end-auto-conclusion-handoff>>\n按新要求处理";
  check("stripHandoffMarkers 剥离标记段", !stripHandoffMarkers(markerUser).includes("<<auto-conclusion-handoff>>") && stripHandoffMarkers(markerUser).includes("按新要求处理"));
  const parsedMarker = parseHandoffMarkers(markerUser);
  check("parseHandoffMarkers 提取快照且不泄题到正文", parsedMarker.hasMarker && parsedMarker.snapshots.length === 1 && parsedMarker.snapshots[0].includes("星槎项目发布结论"));
  const sim30Pure = __test.textSimilarity(C1_TEXT, CITE30_TEXT);
  const sim80Pure = __test.textSimilarity(C1_TEXT, REPEAT80_TEXT);
  check(
    "相似度阈值分层：30% 引用在部分相似区间、80% 复述达 viaHandoff 阈值",
    sim30Pure.containment >= 0.15 && sim30Pure.containment < 0.70 && sim30Pure.jaccard < 0.50 && sim80Pure.containment >= 0.70 && sim80Pure.jaccard >= 0.50,
    JSON.stringify({ s30: sim30Pure, s80: sim80Pure }),
  );
}

// ── 1) OpenCode reader：session_v2 + session_message + session_part；多项目过滤；短/噪声/坏行 ──
{
  const P1 = makeProject("opencode");
  const P1other = makeProject("opencode-other");
  const D1 = makeDataDir("opencode");
  const t0 = NOW0 - 30 * 60 * 1000;
  const ocDb = join(mkDir(join(testRoot, "fx-opencode")), "opencode.db");
  createOpenCodeDb(ocDb, { projectDir: P1, otherDir: P1other, t0, T1: OPENCODE_T1, T2: OPENCODE_T2, OTHER: OPENCODE_OTHER });
  await setOpts(D1, P1, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r1 = await syncConversationConclusions({ project: P1, dataDir: D1, roots: { opencode: ocDb }, host: "opencode", trigger: "test" });
  const recs1 = await readConclusions(P1, D1);
  const texts1 = recs1.map((r) => String(r.text || ""));
  check("OpenCode reader：提取 2 条结论（忽略工具/推理/坏行）", r1.ok && r1.scannedSessions === 1 && r1.scannedTurns === 4 && r1.added === 2 && recs1.length === 2, JSON.stringify({ s: r1.scannedSessions, t: r1.scannedTurns, added: r1.added, sk: r1.skipped }));
  check("OpenCode reader：part 表文本与 message data 文本都读到最后 assistant", texts1.some((t) => t.includes("灰度清单")) && texts1.some((t) => t.includes("旧通道四十分钟")), JSON.stringify(texts1.map((t) => t.slice(0, 14))));
  check("OpenCode reader：短/噪声计入 skipped.short", r1.skipped.short === 2, String(r1.skipped.short));
  check(
    "OpenCode reader：其他项目/推理/工具/坏行内容不写入",
    !texts1.some((t) => t.includes("另一项目的结论") || t.includes("隐藏推理") || t.includes("内部推导") || t.includes("工具结果") || t.includes("工具调用")),
  );
  const recA = recs1.find((r) => String(r.text).includes("灰度清单")) || recs1[0];
  const tg = Array.isArray(recA.tags) ? recA.tags.map((x) => String(x).toLowerCase()) : [];
  check(
    "写入口径：note/P4/ephemeral/project/tags/source/origin/captureKind/TTL",
    recA &&
      recA.kind === "note" &&
      recA.priority === 4 &&
      recA.ephemeral === true &&
      recA.scope === "project" &&
      recA.projectID &&
      tg.includes("auto-conclusion") &&
      tg.includes("auto-capture") &&
      tg.includes("opencode") &&
      recA.source === "opencode" &&
      recA.captureKind === "auto-conclusion" &&
      recA.origin &&
      recA.origin.host === "opencode" &&
      recA.origin.viaHandoff === false &&
      String(recA.origin.syncKey || "").length === 64 &&
      String(recA.origin.sessionKey || "").length === 24 &&
      !JSON.stringify(recA.origin).includes(P1) &&
      Number(recA.expiresAt) - Number(recA.origin.capturedAt) === 30 * DAY,
    JSON.stringify({ tags: recA && recA.tags, origin: recA && recA.origin && Object.keys(recA.origin) }),
  );
  check("标题首行≤60", String(recA.title || "").length > 0 && String(recA.title || "").length <= 60);
  check("state 文件已创建且为合法 JSON", existsSync(__test.stateFilePath(D1)) && !!JSON.parse(readFileSync(__test.stateFilePath(D1), "utf8")) && !existsSync(__test.lockFilePath(D1)));
  // 重复 sync（force 绕过 stale 窗口）不新增
  const r1b = await syncConversationConclusions({ project: P1, dataDir: D1, roots: { opencode: ocDb }, force: true });
  check("同会话重复 sync 不新增（seen 去重）", r1b.ok && r1b.added === 0 && r1b.skipped.seen >= 4 && (await readConclusions(P1, D1)).length === 2, JSON.stringify(r1b.skipped));
  // 追加新 assistant 行后仅新增新条
  const t3 = NOW0 - 2 * 60 * 1000;
  {
    const db = new DatabaseSync(ocDb);
    try {
      db.prepare("INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)").run("oc-u-new", "oc-s1", "user", t3 - 1000, JSON.stringify({ role: "user", content: [{ type: "text", text: "追加一轮的提问内容" }] }));
      db.prepare("INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)").run("oc-a-new", "oc-s1", "assistant", t3, JSON.stringify({ role: "assistant", content: [{ type: "text", text: OPENCODE_T3 }] }));
      db.prepare("UPDATE session_v2 SET time_updated = ? WHERE id = ?").run(t3, "oc-s1");
    } finally {
      db.close();
    }
  }
  const r1c = await syncConversationConclusions({ project: P1, dataDir: D1, roots: { opencode: ocDb } });
  const recs1c = await readConclusions(P1, D1);
  check("追加新 assistant 行：仅新增新条并重载后保留 origin", r1c.ok && r1c.added === 1 && recs1c.length === 3 && r1c.addedIds.length === 1 && recs1c.some((r) => String(r.text).includes("追加同步结论") && r.origin && r.origin.syncKey && r.captureKind === "auto-conclusion"), JSON.stringify({ added: r1c.added, total: recs1c.length }));
}

// ── 2) Loomy reader（OpenCode 1.x 旧 session/message 表 + Loomy 根路径枚举） ──
{
  const P2 = makeProject("loomy");
  const P2o = makeProject("loomy-other");
  const D2 = makeDataDir("loomy");
  const t0 = NOW0 - 25 * 60 * 1000;
  const loomyRoot = mkDir(join(testRoot, "fx-loomy"));
  const dbFile = join(loomyRoot, "hash1", "share", "opencode", "opencode.db");
  createLoomyDb(dbFile, { projectDir: P2, otherDir: P2o, t0, T1: LOOMY_T, OTHER: LOOMY_OTHER });
  await setOpts(D2, P2, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r2 = await syncConversationConclusions({ project: P2, dataDir: D2, roots: { loomy: loomyRoot }, host: "loomy" });
  const recs2 = await readConclusions(P2, D2);
  check("Loomy reader：旧表 session/message 提取 1 条并过滤其他项目", r2.ok && r2.scannedSessions === 1 && r2.added === 1 && recs2.length === 1 && String(recs2[0].text).includes("发布清单合并为三批执行") && recs2[0].source === "loomy", JSON.stringify({ scanned: r2.scannedSessions, added: r2.added, warn: r2.warnings }));
  check("Loomy origin.sessionKey 为哈希引用不存原始 id", recs2[0].origin && recs2[0].origin.sessionKey === __test.originSessionRef("loomy", "lo-s1"));
}

// ── 3) Codex reader（rollout JSONL；session_meta/meta；忽略推理与工具；每轮最后 assistant） ──
{
  const P3 = makeProject("codex");
  const P3o = makeProject("codex-other");
  const D3 = makeDataDir("codex");
  const root3 = mkDir(join(testRoot, "fx-codex"));
  const t0 = NOW0 - 20 * 60 * 1000;
  codexSessionFile(join(root3, "2026", "rollout-codex-a.jsonl"), {
    sessionId: "codex-s1",
    cwd: P3,
    baseTs: t0,
    turns: [
      { ts: t0 - 5000, user: "请给出静态资源发布结论", midAssistant: CODEX_MID, assistant: CODEX_T1, id: "cx-a1" },
      { ts: t0, user: "请给出告警阈值结论", assistant: CODEX_T2, id: "cx-a2" },
    ],
  });
  codexSessionFile(join(root3, "2026", "rollout-codex-other.jsonl"), {
    sessionId: "codex-other",
    cwd: P3o,
    baseTs: t0 - 1000,
    turns: [{ ts: t0 - 500, user: "其他项目提问", assistant: CODEX_OTHER }],
  });
  await setOpts(D3, P3, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r3 = await syncConversationConclusions({ project: P3, dataDir: D3, roots: { codex: root3 }, host: "codex" });
  const recs3 = await readConclusions(P3, D3);
  const texts3 = recs3.map((r) => String(r.text || ""));
  check("Codex reader：提取 2 条、项目匹配 1 个会话", r3.ok && r3.scannedSessions === 1 && r3.added === 2 && recs3.length === 2, JSON.stringify({ s: r3.scannedSessions, t: r3.scannedTurns, added: r3.added, sk: r3.skipped }));
  check(
    "Codex reader：每轮取最后 assistant，忽略中间草稿/推理/工具/其他项目",
    texts3.some((t) => t.includes("首屏加载时间")) && texts3.some((t) => t.includes("夜间聚焦策略")) && !texts3.some((t) => t.includes("中间草稿") || t.includes("隐藏推理") || t.includes("工具输出") || t.includes("其他项目")),
  );
  const evParsed = __test.parseJsonlLine("codex", { timestamp: isoOf(NOW0), type: "event_msg", payload: { type: "agent_message", message: "事件消息解析文本" } });
  check("Codex event_msg.agent_message 兼容解析", evParsed.role === "assistant" && evParsed.text === "事件消息解析文本" && evParsed.ts > 0);
}

// ── 4) WorkBuddy reader（JSONL；字段映射失败 warning 跳过；tool_use 忽略） ──
{
  const P4 = makeProject("workbuddy");
  const P4o = makeProject("workbuddy-other");
  const D4 = makeDataDir("workbuddy");
  const root4 = mkDir(join(testRoot, "fx-workbuddy"));
  const t0 = NOW0 - 15 * 60 * 1000;
  wbSessionFile(join(root4, "hashA", "wb-s1.jsonl"), { sessionId: "wb-s1", cwd: P4, baseTs: t0, turns: [{ ts: t0, user: "请给出鉴权票据结论", assistant: WB_T }] });
  wbSessionFile(join(root4, "hashB", "wb-other.jsonl"), { sessionId: "wb-other", cwd: P4o, baseTs: t0, turns: [{ ts: t0 - 1000, assistant: WB_OTHER }] });
  wbSessionFile(join(root4, "hashC", "wb-nocwd.jsonl"), { sessionId: "wb-nocwd", cwd: "", baseTs: t0, turns: [{ ts: t0 - 2000, assistant: WB_NOCWD }] });
  await setOpts(D4, P4, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r4 = await syncConversationConclusions({ project: P4, dataDir: D4, roots: { workbuddy: root4 }, host: "workbuddy" });
  const recs4 = await readConclusions(P4, D4);
  check("WorkBuddy reader：提取 1 条并过滤其他项目/无 cwd 文件", r4.ok && r4.scannedSessions === 1 && r4.added === 1 && recs4.length === 1 && String(recs4[0].text).includes("短期票据"), JSON.stringify({ s: r4.scannedSessions, added: r4.added, warnings: r4.warnings }));
  check("WorkBuddy：映射失败给 warning 不静默", r4.warnings.some((w) => String(w).includes("workbuddy:jsonl-unmapped:1")), JSON.stringify(r4.warnings));
}

// ── 5) Pi reader（header cwd；只取 text part；忽略 thinking/toolCall） ──
{
  const P5 = makeProject("pi");
  const P5o = makeProject("pi-other");
  const D5 = makeDataDir("pi");
  const root5 = mkDir(join(testRoot, "fx-pi"));
  const t0 = NOW0 - 12 * 60 * 1000;
  piSessionFile(join(root5, "enc", "pi-s1.jsonl"), { sessionId: "pi-s1", cwd: P5, baseTs: t0, turns: [{ ts: t0, user: "请给出离线缓存结论", assistant: PI_T }] });
  piSessionFile(join(root5, "enc", "pi-other.jsonl"), { sessionId: "pi-other", cwd: P5o, baseTs: t0, turns: [{ ts: t0 - 1000, assistant: PI_OTHER }] });
  await setOpts(D5, P5, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r5 = await syncConversationConclusions({ project: P5, dataDir: D5, roots: { pi: root5 }, host: "pi" });
  const recs5 = await readConclusions(P5, D5);
  check("Pi reader：提取 1 条且只取 assistant text part", r5.ok && r5.scannedSessions === 1 && r5.added === 1 && recs5.length === 1 && String(recs5[0].text).includes("按日期分桶") && !String(recs5[0].text).includes("隐藏思考") && !String(recs5[0].text).includes("toolCall"), JSON.stringify({ added: r5.added, sk: r5.skipped }));
}

// ── 6) 多项目干扰：其他项目 25 个更新会话不影响当前项目最新回答 ──
{
  const PA = makeProject("disturb-a");
  const PB = makeProject("disturb-b");
  const D6 = makeDataDir("disturb");
  const root6 = mkDir(join(testRoot, "fx-disturb"));
  for (let i = 0; i < 25; i++) {
    const f = join(root6, "rollout-a-" + String(i).padStart(2, "0") + ".jsonl");
    codexSessionFile(f, {
      sessionId: "disturb-a-" + i,
      cwd: PA,
      baseTs: NOW0 - (i + 1) * 1000,
      turns: [{ user: "干扰提问" + i, assistant: withCode("干扰项目会话编号" + i + "给出无关结论内容，不会进入目标项目的记忆库。", 100 + i) }],
    });
    const mt = new Date(NOW0 + i * 5000);
    utimesSync(f, mt, mt);
  }
  const bFile = join(root6, "rollout-b.jsonl");
  codexSessionFile(bFile, { sessionId: "target-b", cwd: PB, baseTs: NOW0 - 3600 * 1000, turns: [{ ts: NOW0 - 3500 * 1000, user: "目标项目提问", assistant: TARGET_B_TEXT }] });
  const oldMt = new Date(NOW0 - 3600 * 1000);
  utimesSync(bFile, oldMt, oldMt);
  await setOpts(D6, PB, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r6 = await syncConversationConclusions({ project: PB, dataDir: D6, roots: { codex: root6 } });
  const recs6 = await readConclusions(PB, D6);
  check(
    "多项目干扰：当前项目新回答仍同步（阶段 A 全量元数据筛项目）",
    r6.ok && r6.scannedSessions === 1 && r6.added === 1 && recs6.length === 1 && String(recs6[0].text).includes("目标项目B唯一结论") && !JSON.stringify(recs6).includes("干扰项目会话编号"),
    JSON.stringify({ s: r6.scannedSessions, t: r6.scannedTurns, added: r6.added, dur: r6.durationMs }),
  );
  check("多项目干扰：会话 key 落在目标会话", recs6[0] && recs6[0].origin && recs6[0].origin.sessionKey === __test.originSessionRef("codex", "target-b"));
}

// ── 7) 项目映射不符不写 ──
{
  const P7 = makeProject("mismatch");
  const PA7 = makeProject("mismatch-other");
  const D7 = makeDataDir("mismatch");
  const root7 = mkDir(join(testRoot, "fx-mismatch"));
  const noMarker = mkDir(join(testRoot, "nomarker-dir"));
  codexSessionFile(join(root7, "m1.jsonl"), { sessionId: "m-1", cwd: PA7, baseTs: NOW0 - 60000, turns: [{ user: "其他项目", assistant: withCode("属于其他项目的结论内容不应写入当前项目。", 41) }] });
  codexSessionFile(join(root7, "m2.jsonl"), { sessionId: "m-2", cwd: noMarker, baseTs: NOW0 - 50000, turns: [{ user: "无标记目录", assistant: withCode("无项目标记目录的结论内容不应写入当前项目。", 42) }] });
  await setOpts(D7, P7, { autoConclusion: "on", conversationSyncBudgetMs: 3000 });
  const r7 = await syncConversationConclusions({ project: P7, dataDir: D7, roots: { codex: root7 } });
  check("项目映射不符：不写结论（scannedSessions=0）", r7.ok && r7.scannedSessions === 0 && r7.added === 0 && (await readConclusions(P7, D7)).length === 0, JSON.stringify({ s: r7.scannedSessions, added: r7.added }));
}

// ── 8) TTL：默认 7 天 / 配置 30 天 / pick 过期排除 ──
{
  const P8a = makeProject("ttl7");
  const D8a = makeDataDir("ttl7");
  const root8a = mkDir(join(testRoot, "fx-ttl7"));
  codexSessionFile(join(root8a, "t.jsonl"), { sessionId: "ttl7-s", cwd: P8a, baseTs: NOW0 - 60000, turns: [{ ts: NOW0 - 50000, user: "ttl7", assistant: withCode("默认有效期验证结论：发布检查覆盖三类节点并核对副本一致性。", 51) }] });
  await setOpts(D8a, P8a, { autoConclusion: "on" });
  const r8a = await syncConversationConclusions({ project: P8a, dataDir: D8a, roots: { codex: root8a } });
  const rec8a = (await readConclusions(P8a, D8a))[0];
  check("TTL 默认 7 天（autoCaptureTtlDays 未配置）", r8a.added === 1 && rec8a && Number(rec8a.expiresAt) - Number(rec8a.origin.capturedAt) === 7 * DAY && Math.abs(Number(rec8a.origin.capturedAt) - Date.now()) < 60000, JSON.stringify({ d: rec8a && (rec8a.expiresAt - rec8a.origin.capturedAt) / DAY }));
  const P8b = makeProject("ttl30");
  const D8b = makeDataDir("ttl30");
  const root8b = mkDir(join(testRoot, "fx-ttl30"));
  codexSessionFile(join(root8b, "t.jsonl"), { sessionId: "ttl30-s", cwd: P8b, baseTs: NOW0 - 60000, turns: [{ ts: NOW0 - 50000, user: "ttl30", assistant: withCode("三十天有效期验证结论：发布检查覆盖三类节点并核对回滚流程。", 52) }] });
  await setOpts(D8b, P8b, { autoConclusion: "on", autoCaptureTtlDays: 30 });
  const r8b = await syncConversationConclusions({ project: P8b, dataDir: D8b, roots: { codex: root8b } });
  const rec8b = (await readConclusions(P8b, D8b))[0];
  check("TTL 配置 30 天", r8b.added === 1 && rec8b && Number(rec8b.expiresAt) - Number(rec8b.origin.capturedAt) === 30 * DAY, JSON.stringify({ d: rec8b && (rec8b.expiresAt - rec8b.origin.capturedAt) / DAY }));
  const stateBefore = readFileSync(__test.stateFilePath(D8b), "utf8");
  const p8now = await pickRecentHandoffs({ project: P8b, dataDir: D8b });
  const p8exp = await pickRecentHandoffs({ project: P8b, dataDir: D8b, now: Number(rec8b.expiresAt) + 1000 });
  check("pick 未过期可见、过期排除；只读不改状态", p8now.length === 1 && p8now[0].id === rec8b.id && p8exp.length === 0 && readFileSync(__test.stateFilePath(D8b), "utf8") === stateBefore && (await readConclusions(P8b, D8b)).length === 1);
}

// ── 9) 默认 autoConclusion=off 不读宿主/不写状态；on 切换；FirstTurn=off 不注入 ──
{
  const P9 = makeProject("off");
  const D9 = makeDataDir("off");
  const root9 = mkDir(join(testRoot, "fx-off"));
  codexSessionFile(join(root9, "off.jsonl"), { sessionId: "off-s", cwd: P9, baseTs: NOW0 - 60000, turns: [{ ts: NOW0 - 50000, user: "off", assistant: withCode("默认关闭时不应读取或写入的结论文本内容验证。", 53) }] });
  const r9off = await syncConversationConclusions({ project: P9, dataDir: D9, roots: { codex: root9 } });
  const recs9off = await readConclusions(P9, D9);
  check(
    "默认 off：直接空操作、不读宿主、不写状态/记录",
    r9off.ok === true && r9off.disabled === true && r9off.scannedSessions === 0 && r9off.added === 0 && recs9off.length === 0 && !existsSync(__test.stateFilePath(D9)) && !existsSync(__test.lockFilePath(D9)),
    JSON.stringify({ disabled: r9off.disabled, s: r9off.scannedSessions }),
  );
  const pickOff = await pickRecentHandoffs({ project: P9, dataDir: D9 });
  check("默认 off：pickRecentHandoffs 返回空", Array.isArray(pickOff) && pickOff.length === 0);
  await setOpts(D9, P9, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r9on = await syncConversationConclusions({ project: P9, dataDir: D9, roots: { codex: root9 } });
  const recs9on = await readConclusions(P9, D9);
  check("off→on 切换后可同步", r9on.ok && r9on.added === 1 && recs9on.length === 1);
  check("on：pick 可取 1 条默认首轮", (await pickRecentHandoffs({ project: P9, dataDir: D9 })).length === 1);
  await setOpts(D9, P9, { autoConclusionFirstTurn: "off" });
  check("FirstTurn=off：pick 不注入", (await pickRecentHandoffs({ project: P9, dataDir: D9 })).length === 0);
  await setOpts(D9, P9, { autoConclusionFirstTurn: "on" });
}

// ── 10) marker 剥离 / viaHandoff 内容相似（30% 非复述 vs 80% 复述；未注入不误标；marker-only 路径） ──
const D10 = makeDataDir("via");
const P10 = makeProject("via");
const codexC1Root = mkDir(join(testRoot, "fx-codex-via"));
let c1Id = "";
{
  await setOpts(D10, P10, { autoConclusion: "on", autoCaptureTtlDays: 30, autoConclusionDailyMax: 20, conversationSyncBudgetMs: 3000 });
  const c1Ts = NOW0 - 20 * 60 * 1000;
  codexSessionFile(join(codexC1Root, "c1.jsonl"), { sessionId: "c1-session", cwd: P10, baseTs: c1Ts, turns: [{ ts: c1Ts, user: "请给出星槎项目发布结论", assistant: C1_TEXT, id: "c1-msg" }] });
  const rC1 = await syncConversationConclusions({ project: P10, dataDir: D10, roots: { codex: codexC1Root }, host: "codex" });
  const recsC1 = await readConclusions(P10, D10);
  c1Id = recsC1[0] ? recsC1[0].id : "";
  check("via 基线：C1 结论写入 1 条", rC1.ok && rC1.added === 1 && recsC1.length === 1 && c1Id.startsWith("mem:"));

  // 未注入会话：回答 100% 复述 C1 → 不标 viaHandoff，走指纹去重 echoDuplicate
  codexSessionFile(join(codexC1Root, "copy-uninjected.jsonl"), {
    sessionId: "copy-uninjected",
    cwd: P10,
    baseTs: NOW0 - 4 * 60 * 1000,
    turns: [{ ts: NOW0 - 2 * 60 * 1000, user: "请复核上面的结论", assistant: C1_TEXT, id: "copy-uninjected-msg" }],
  });
  const rUn = await syncConversationConclusions({ project: P10, dataDir: D10, roots: { codex: codexC1Root } });
  check("未注入会话不误标 viaHandoff（复述走 echoDuplicate）", rUn.ok && rUn.added === 0 && rUn.skipped.viaHandoff === 0 && rUn.skipped.echoDuplicate >= 1 && (await readConclusions(P10, D10)).length === 1, JSON.stringify(rUn.skipped));

  // 80% 复述 + hook 注入路径（injectedAt 限定 assistant 时间戳 ≥ injectedAt；state.handoffs 有 handoffIds）
  const inj80 = NOW0 - 5 * 60 * 1000;
  const injRes80 = await recordHandoffInjection({ dataDir: D10, host: "codex", sessionKey: "copy-80", injectedAt: inj80, handoffIds: [c1Id], lastPromptHash: "h80" });
  codexSessionFile(join(codexC1Root, "copy-80.jsonl"), {
    sessionId: "copy-80",
    cwd: P10,
    baseTs: NOW0 - 2 * 60 * 1000,
    turns: [{ ts: NOW0 - 60 * 1000, user: "按之前结论继续处理", assistant: REPEAT80_TEXT, id: "copy-80-msg" }],
  });
  const r80 = await syncConversationConclusions({ project: P10, dataDir: D10, roots: { codex: codexC1Root } });
  check("80% 复述（injectedAt 范围 + handoffIds 内容相似）：标 viaHandoff 且不写入", injRes80.ok && r80.ok && r80.added === 0 && r80.skipped.viaHandoff === 1 && (await readConclusions(P10, D10)).length === 1, JSON.stringify(r80.skipped));

  // 30% 引用 + marker 可见 + hook 状态：非 viaHandoff，附 influencedBy，可写入
  await recordHandoffInjection({ dataDir: D10, host: "codex", sessionKey: "cite-30", injectedAt: NOW0 - 5 * 60 * 1000, handoffIds: [c1Id], lastPromptHash: "h30" });
  const markerUser = "继续这个方向\n<<auto-conclusion-handoff>>\n[项目对话结论·临时｜来自另一 agent 的一次性回答，未经核实，可能与最新事实不符]\n- （1 小时前）" + C1_TEXT + "\n<<end-auto-conclusion-handoff>>\n按新要求补充";
  codexSessionFile(join(codexC1Root, "cite-30.jsonl"), {
    sessionId: "cite-30",
    cwd: P10,
    baseTs: NOW0 - 2 * 60 * 1000,
    turns: [{ ts: NOW0 - 40 * 1000, user: markerUser, assistant: CITE30_TEXT, id: "cite-30-msg" }],
  });
  const r30 = await syncConversationConclusions({ project: P10, dataDir: D10, roots: { codex: codexC1Root } });
  const recs30 = await readConclusions(P10, D10);
  const citeRec = recs30.find((r) => String(r.text).includes("另外补充工作安排"));
  check(
    "30% 引用：非 viaHandoff、附 influencedBy 且写入（可传到下游）",
    r30.ok && r30.added === 1 && r30.skipped.viaHandoff === 0 && recs30.length === 2 && !!citeRec && citeRec.origin && citeRec.origin.viaHandoff === false && Array.isArray(citeRec.origin.influencedBy) && citeRec.origin.influencedBy.includes(c1Id),
    JSON.stringify({ sk: r30.skipped, infl: citeRec && citeRec.origin && citeRec.origin.influencedBy }),
  );
  check("marker 剥离：记录正文不含 handoff 标记", !String(citeRec && citeRec.text).includes("<<auto-conclusion-handoff>>") && !recs30.some((r) => String(r.text).includes("<<end-auto-conclusion-handoff>>")));

  // marker-only 路径（无 handoff 状态）：仍有比对快照；80% 复述按内容判 viaHandoff
  codexSessionFile(join(codexC1Root, "marker-80.jsonl"), {
    sessionId: "marker-80",
    cwd: P10,
    baseTs: NOW0 - 2 * 60 * 1000,
    turns: [{ ts: NOW0 - 30 * 1000, user: ">> 用户消息带标记\n" + markerUser, assistant: C1_TEXT, id: "marker-80-msg" }],
  });
  const rM80 = await syncConversationConclusions({ project: P10, dataDir: D10, roots: { codex: codexC1Root } });
  check("marker-only 80% 复述：按内容判 viaHandoff（不 blanket 排除）", rM80.ok && rM80.added === 0 && rM80.skipped.viaHandoff === 1 && (await readConclusions(P10, D10)).length === 2, JSON.stringify(rM80.skipped));

  // marker 出现但回答无关 → 不排除，正常写入
  codexSessionFile(join(codexC1Root, "marker-ok.jsonl"), {
    sessionId: "marker-ok",
    cwd: P10,
    baseTs: NOW0 - 2 * 60 * 1000,
    turns: [{ ts: NOW0 - 20 * 1000, user: markerUser, assistant: MARKER_UNRELATED, id: "marker-ok-msg" }],
  });
  const rMOk = await syncConversationConclusions({ project: P10, dataDir: D10, roots: { codex: codexC1Root } });
  const recsM = await readConclusions(P10, D10);
  check("marker 仅限定比对范围：无关回答仍写入", rMOk.ok && rMOk.added === 1 && rMOk.skipped.viaHandoff === 0 && recsM.length === 3 && recsM.some((r) => String(r.text).includes("机房空调巡检")));
  check("全部结论记录均带 origin/captureKind 且无 marker 残留", recsM.every((r) => r.origin && String(r.origin.syncKey || "").length === 64 && r.captureKind === "auto-conclusion" && !String(r.text).includes("<<auto-conclusion-handoff>>")));
}

// ── 11) 指纹去重：归一化后相同（标点/空白差异）第二条 skipped.echoDuplicate ──
{
  const P11 = makeProject("echo");
  const D11 = makeDataDir("echo");
  const root11 = mkDir(join(testRoot, "fx-echo"));
  codexSessionFile(join(root11, "fp-a.jsonl"), { sessionId: "fp-a", cwd: P11, baseTs: NOW0 - 5 * 60 * 1000, turns: [{ ts: NOW0 - 2 * 60 * 1000, user: "fp a", assistant: FP_A, id: "fp-a-msg" }] });
  codexSessionFile(join(root11, "fp-b.jsonl"), { sessionId: "fp-b", cwd: P11, baseTs: NOW0 - 5 * 60 * 1000, turns: [{ ts: NOW0 - 60 * 1000, user: "fp b", assistant: FP_B, id: "fp-b-msg" }] });
  await setOpts(D11, P11, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r11 = await syncConversationConclusions({ project: P11, dataDir: D11, roots: { codex: root11 } });
  const recs11 = await readConclusions(P11, D11);
  check("指纹去重：近似重复结论只写 1 条，第二条 skipped.echoDuplicate", r11.ok && r11.added === 1 && r11.skipped.echoDuplicate === 1 && recs11.length === 1, JSON.stringify(r11.skipped));
  check("指纹纯函数：归一化近似=重复、无关不重复", __test.findEchoDuplicate(FP_B, [FP_A]) === 0 && __test.findEchoDuplicate(withCode("完全无关的新结论文本，与数据库迁移内容没有重叠部分。", 77), [FP_A]) === -1);
}

// ── 12) 配额 / 24h stale / 不跨日积压 / 配额分账 ──
{
  const P12 = makeProject("quota");
  const D12 = makeDataDir("quota");
  const root12 = mkDir(join(testRoot, "fx-quota"));
  const QT = [
    withCode("配额结论一：审批流程新增双人复核环节，复核记录留存三个月，逾期未处理自动转交值班负责人。", 61),
    withCode("配额结论二：采购比价环节增加线上留痕要求，所有报价单统一编号，并按季度抽查复核记录。", 62),
    withCode("配额结论三：客户回访周期调整为每月一次，回访记录由区域主管审核，异常反馈进入专项跟进清单。", 63),
    withCode("配额结论四：培训签到改为电子登记，签到数据按周汇总，缺勤人员由部门负责人单独沟通确认。", 64),
  ];
  codexSessionFile(join(root12, "quota.jsonl"), {
    sessionId: "quota-s1",
    cwd: P12,
    baseTs: NOW0 - 5 * 3600 * 1000,
    turns: [
      { ts: NOW0 - 4 * 3600 * 1000, user: "q1", assistant: QT[0], id: "q-1" },
      { ts: NOW0 - 3 * 3600 * 1000, user: "q2", assistant: QT[1], id: "q-2" },
      { ts: NOW0 - 2 * 3600 * 1000, user: "q3", assistant: QT[2], id: "q-3" },
      { ts: NOW0 - 1 * 3600 * 1000, user: "q4", assistant: QT[3], id: "q-4" },
    ],
  });
  await setOpts(D12, P12, { autoConclusion: "on", autoConclusionDailyMax: 2, autoCaptureTtlDays: 7, conversationSyncBudgetMs: 3000 });
  const r12a = await syncConversationConclusions({ project: P12, dataDir: D12, roots: { codex: root12 } });
  const recs12a = await readConclusions(P12, D12);
  const t12a = recs12a.map((r) => String(r.text));
  check(
    "配额：最新优先写 2 条，其余 skipped.quota（保留未写）",
    r12a.ok && r12a.added === 2 && r12a.skipped.quota === 2 && recs12a.length === 2 && t12a.some((t) => t.includes("培训签到")) && t12a.some((t) => t.includes("回访周期")) && !t12a.some((t) => t.includes("审批流程") || t.includes("采购比价")),
    JSON.stringify({ added: r12a.added, sk: r12a.skipped }),
  );
  const r12b = await syncConversationConclusions({ project: P12, dataDir: D12, roots: { codex: root12 }, force: true });
  check("配额用尽：再次 sync 仍 skipped.quota 且不新增", r12b.ok && r12b.added === 0 && r12b.skipped.quota === 2 && r12b.skipped.seen >= 2 && (await readConclusions(P12, D12)).length === 2, JSON.stringify(r12b.skipped));
  // >24h 未写入丢弃 stale（优先于 quota 计数）并推进 seen
  const staleTs = NOW0 - 25 * 3600 * 1000;
  codexSessionFile(join(root12, "stale.jsonl"), {
    sessionId: "stale-s1",
    cwd: P12,
    baseTs: staleTs - 1000,
    turns: [{ ts: staleTs, user: "stale", assistant: withCode("过期会话结论：夜间批处理任务提前到凌晨两点启动，超时任务自动重试两次，失败汇总邮件次日发出。", 65), id: "stale-msg" }],
  });
  const r12c = await syncConversationConclusions({ project: P12, dataDir: D12, roots: { codex: root12 }, force: true });
  check(">24h 未写入：skipped.stale 且不写入", r12c.ok && r12c.added === 0 && r12c.skipped.stale === 1 && r12c.skipped.quota === 2 && (await readConclusions(P12, D12)).length === 2, JSON.stringify(r12c.skipped));

  // 不跨日积压：day1（26 小时前）写满 dailyMax=1；day2 今日配额重置，昨日不挤占
  const P12d = makeProject("quota-day");
  const D12d = makeDataDir("quota-day");
  const root12d = mkDir(join(testRoot, "fx-quota-day"));
  const day1 = Date.now() - 26 * 3600 * 1000;
  const DAY1_TEXT = withCode("首日同步结论：备份策略改为每日增量加每周全量，异地副本保留四周，恢复演练每季度一次。", 66);
  const DAY2_TEXT = withCode("次日同步结论：告警聚合窗口缩短到五分钟，重复通知合并为单条，值班手机仅接收严重级别。", 67);
  const OLD_TEXT = withCode("过旧会话结论：机房巡检记录改为电子表单归档保存，逾期提醒由值班平台统一发出。", 68);
  codexSessionFile(join(root12d, "day1.jsonl"), { sessionId: "day1-s", cwd: P12d, baseTs: day1 - 700 * 1000, turns: [{ ts: day1 - 600 * 1000, user: "day1", assistant: DAY1_TEXT, id: "d1-msg" }] });
  await setOpts(D12d, P12d, { autoConclusion: "on", autoConclusionDailyMax: 1, autoCaptureTtlDays: 7, conversationSyncBudgetMs: 3000 });
  const rDay1 = await syncConversationConclusions({ project: P12d, dataDir: D12d, roots: { codex: root12d }, now: day1 });
  const recsDay1 = await readConclusions(P12d, D12d);
  check("day1（昨日）写满配额 1 条且 capturedAt≈day1", rDay1.ok && rDay1.added === 1 && recsDay1.length === 1 && recsDay1[0].origin.capturedAt === day1 && Math.abs(recsDay1[0].expiresAt - (day1 + 7 * DAY)) <= 5, JSON.stringify({ added: rDay1.added, sk: rDay1.skipped }));
  codexSessionFile(join(root12d, "day2.jsonl"), { sessionId: "day2-s", cwd: P12d, baseTs: NOW0 - 400 * 1000, turns: [{ ts: NOW0 - 300 * 1000, user: "day2", assistant: DAY2_TEXT, id: "d2-msg" }] });
  codexSessionFile(join(root12d, "old.jsonl"), { sessionId: "old-s", cwd: P12d, baseTs: NOW0 - 27 * 3600 * 1000, turns: [{ ts: NOW0 - 26 * 3600 * 1000, user: "old", assistant: OLD_TEXT, id: "old-msg" }] });
  const rDay2 = await syncConversationConclusions({ project: P12d, dataDir: D12d, roots: { codex: root12d }, now: Date.now(), force: true });
  const recsDay2 = await readConclusions(P12d, D12d);
  const pid12d = openMemory({ projectDir: P12d, dataDir: D12d }).pid;
  check(
    "次日配额重置：昨日记录不占今日配额；今日最新写入；>24h 丢弃 stale",
    rDay2.ok && rDay2.added === 1 && recsDay2.length === 2 && recsDay2.some((r) => String(r.text).includes("次日同步结论")) && !recsDay2.some((r) => String(r.text).includes("过旧会话结论")) && rDay2.skipped.stale >= 1 && __test.countAutoConclusionToday(recsDay2, { pid: pid12d, now: Date.now() }) === 1,
    JSON.stringify({ added: rDay2.added, sk: rDay2.skipped, today: __test.countAutoConclusionToday(recsDay2, { pid: pid12d, now: Date.now() }) }),
  );

  // 配额分账：提问 auto-capture 记录不占结论配额、不计入结论当日数
  const P12c = makeProject("quota-split");
  const D12c = makeDataDir("quota-split");
  const root12c = mkDir(join(testRoot, "fx-quota-split"));
  await setOpts(D12c, P12c, { autoConclusion: "on", autoConclusionDailyMax: 1, autoCaptureTtlDays: 7, conversationSyncBudgetMs: 3000 });
  const mem12c = openMemory({ projectDir: P12c, dataDir: D12c });
  for (let i = 0; i < 3; i++) {
    await mem12c.add({
      text: withCode("提问捕获分账用例" + (i + 1) + "：请评估本周发布窗口的主要风险并整理检查清单。", 70 + i),
      kind: "note",
      priority: 4,
      scope: "project",
      ephemeral: true,
      expiresAt: Date.now() + 7 * DAY,
      tags: ["auto-capture", "codex"],
      source: "codex",
      deferEmbed: true,
    });
  }
  mem12c.flush();
  codexSessionFile(join(root12c, "split.jsonl"), { sessionId: "split-s", cwd: P12c, baseTs: NOW0 - 60000, turns: [{ ts: NOW0 - 50000, user: "split", assistant: withCode("分账验证结论：发布窗口前两小时冻结主干分支，紧急合并须经值班负责人审批并登记原因。", 75), id: "split-msg" }] });
  const rSplit = await syncConversationConclusions({ project: P12c, dataDir: D12c, roots: { codex: root12c } });
  const allSplit = await readAll(D12c, P12c);
  const conclSplit = allSplit.filter(__test.isAutoConclusionRecord);
  const promptSplit = allSplit.filter((r) => Array.isArray(r.tags) && r.tags.some((t) => String(t).toLowerCase() === "auto-capture") && !__test.isAutoConclusionRecord(r));
  const pid12c = openMemory({ projectDir: P12c, dataDir: D12c }).pid;
  check(
    "配额分账：3 条提问 auto-capture 后仍可写 1 条结论；结论计数只数 auto-conclusion",
    rSplit.ok && rSplit.added === 1 && conclSplit.length === 1 && promptSplit.length === 3 && __test.countAutoConclusionToday(allSplit, { pid: pid12c, now: Date.now() }) === 1,
    JSON.stringify({ added: rSplit.added, conclusions: conclSplit.length, prompts: promptSplit.length }),
  );
  // 显式 handoff 不占自动结论配额、不归 auto-conclusion；仍由 handoff 通道挑选
  const handoffRec = await mem12c.add({
    text: withCode("显式交接分账用例：发布窗口变更须提前通知值班人员并确认回滚条件。", 76),
    kind: "note",
    priority: 4,
    scope: "project",
    ephemeral: true,
    expiresAt: Date.now() + 7 * DAY,
    tags: ["auto-conclusion", "auto-capture", "codex"],
    source: "codex",
    sourceKind: "explicit-handoff",
    origin: { host: "codex", sessionKey: "", turnKey: "", viaHandoff: false, syncKey: "handoff:split-handoff", capturedAt: Date.now(), turnTs: Date.now() },
    deferEmbed: true,
  });
  mem12c.flush();
  const allWithH = await readAll(D12c, P12c);
  check(
    "显式 handoff 带 auto-conclusion 标签但不算自动结论",
    handoffRec.skipped !== true && !!handoffRec.record && __test.isAutoConclusionRecord(handoffRec.record) === false,
    JSON.stringify(handoffRec.record && { sk: handoffRec.record.sourceKind, tags: handoffRec.record.tags }),
  );
  const countH = __test.countAutoConclusionToday(allWithH, { pid: pid12c, now: Date.now() });
  check("显式 handoff 不占自动结论当日配额", countH === 1, JSON.stringify({ count: countH }));
  const pickedH = await pickRecentHandoffs({ project: P12c, dataDir: D12c, now: Date.now(), max: 5 });
  check("显式 handoff 仍被 recent handoffs 通道挑选", pickedH.some((x) => x.id === handoffRec.id), JSON.stringify(pickedH.map((x) => x.id)));
}

// ── 13) 状态损坏重扫不重复 / 锁竞争 / handoff 日志合并与剪枝 / 合并规则 ──
{
  const P13 = makeProject("state");
  const D13 = makeDataDir("state");
  const root13 = mkDir(join(testRoot, "fx-state"));
  await setOpts(D13, P13, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  codexSessionFile(join(root13, "s1.jsonl"), { sessionId: "state-s1", cwd: P13, baseTs: NOW0 - 12 * 60 * 1000, turns: [{ ts: NOW0 - 10 * 60 * 1000, user: "s1", assistant: withCode("状态用例一：批次校验记录与执行顺序已核对，结果保持完整。", 81), id: "st-1" }] });
  const r13a = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 } });
  check("状态基线：首次 sync 写 1 条", r13a.ok && r13a.added === 1 && (await readConclusions(P13, D13)).length === 1);
  codexSessionFile(join(root13, "s2.jsonl"), { sessionId: "state-s2", cwd: P13, baseTs: NOW0 - 10 * 60 * 1000, turns: [{ ts: NOW0 - 9 * 60 * 1000, user: "s2", assistant: withCode("状态用例二：巡检记录按周汇总并核对签名，异常项单独归档。", 82), id: "st-2" }] });
  const r13b = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 } });
  const recs13b = await readConclusions(P13, D13);
  check("新增会话仅新增 1 条", r13b.ok && r13b.added === 1 && recs13b.length === 2);
  // 损坏状态文件 → 备份后重置；重扫依赖 origin.syncKey 不重复
  writeFileSync(__test.stateFilePath(D13), "{not valid json", "utf8");
  const r13c = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 }, force: true });
  const backupExists = readdirSync(join(D13, "logs")).some((n) => n.startsWith("conversation-sync-state.json.corrupt-"));
  const recs13c = await readConclusions(P13, D13);
  check(
    "状态损坏：备份坏文件并重置，重扫不重复写（origin.syncKey）",
    r13c.ok && r13c.added === 0 && recs13c.length === 2 && backupExists && r13c.warnings.some((w) => String(w).includes("state-corrupt-reset")) && r13c.skipped.seen >= 2,
    JSON.stringify({ added: r13c.added, sk: r13c.skipped, backup: backupExists }),
  );
  const stateAfterCorrupt = JSON.parse(readFileSync(__test.stateFilePath(D13), "utf8"));
  check("状态原子写：重建后为合法 JSON 且无残留临时文件", stateAfterCorrupt.schema === 1 && !!stateAfterCorrupt.seen && !readdirSync(join(D13, "logs")).some((n) => n.includes(".tmp-")));

  // 锁竞争：手动持锁 → sync 安全跳过不抛、不写
  codexSessionFile(join(root13, "s3.jsonl"), { sessionId: "state-s3", cwd: P13, baseTs: NOW0 - 8 * 60 * 1000, turns: [{ ts: NOW0 - 7 * 60 * 1000, user: "s3", assistant: withCode("状态用例三：值班交接清单已确认，未决事项由平台组继续跟进。", 83), id: "st-3" }] });
  writeFileSync(__test.lockFilePath(D13), JSON.stringify({ pid: 9999, at: Date.now() }), "utf8");
  const rLock = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 }, force: true });
  check("锁竞争：安全跳过（ok=true, lockBusy=true, 不写）", rLock.ok === true && rLock.lockBusy === true && rLock.added === 0 && rLock.warnings.some((w) => String(w).includes("lock-busy")) && (await readConclusions(P13, D13)).length === 2, JSON.stringify(rLock.warnings));
  unlinkSync(__test.lockFilePath(D13));
  const rUnlock = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 }, force: true });
  check("释放锁后 sync 继续写入（s3）", rUnlock.ok && rUnlock.added === 1 && (await readConclusions(P13, D13)).length === 3);

  // handoff 注入锁冲突：追加日志（无锁） → 下次 sync 持锁合并并清空日志
  const realId = (await readConclusions(P13, D13))[0].id;
  writeFileSync(__test.lockFilePath(D13), JSON.stringify({ pid: 9998, at: Date.now() }), "utf8");
  const injDeferred = await recordHandoffInjection({ dataDir: D13, host: "codex", sessionKey: "s-journal", injectedAt: NOW0 - 5000, handoffIds: [realId], lastPromptHash: "hp-j" });
  const journalAfterLock = readFileSync(__test.journalFilePath(D13), "utf8");
  const stateDuringLock = JSON.parse(readFileSync(__test.stateFilePath(D13), "utf8"));
  check("注入锁冲突：放弃写状态、追加日志一行、不阻塞", injDeferred.ok === true && injDeferred.deferred === true && journalAfterLock.includes("s-journal") && !(stateDuringLock.handoffs && stateDuringLock.handoffs["codex:s-journal"]));
  unlinkSync(__test.lockFilePath(D13));
  const rMerge = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 }, force: true });
  const stateAfterMerge = JSON.parse(readFileSync(__test.stateFilePath(D13), "utf8"));
  const journalAfterMerge = readFileSync(__test.journalFilePath(D13), "utf8");
  const hJournal = stateAfterMerge.handoffs && stateAfterMerge.handoffs["codex:s-journal"];
  check(
    "下次 sync 持锁合并日志：handoffs 条目含 handoffIds 并清空日志",
    rMerge.ok && rMerge.warnings.some((w) => String(w).includes("handoff-journal-merged:1")) && !!hJournal && Array.isArray(hJournal.handoffIds) && hJournal.handoffIds.includes(realId) && hJournal.injectedAt === NOW0 - 5000 && journalAfterMerge.trim() === "",
    JSON.stringify({ h: hJournal, warn: rMerge.warnings }),
  );

  // handoffs 合并规则：多次注入保留最早 injectedAt、合并 handoffIds、更新 lastPromptHash
  await recordHandoffInjection({ dataDir: D13, host: "codex", sessionKey: "s-merge", injectedAt: NOW0 - 300000, handoffIds: [realId], lastPromptHash: "p1" });
  await recordHandoffInjection({ dataDir: D13, host: "codex", sessionKey: "s-merge", injectedAt: NOW0 - 100000, handoffIds: [realId], lastPromptHash: "p2" });
  const stMerge = JSON.parse(readFileSync(__test.stateFilePath(D13), "utf8"));
  const hMerge = stMerge.handoffs && stMerge.handoffs["codex:s-merge"];
  check("handoffs 合并：保留最早 injectedAt、合并 ids、更新 lastPromptHash", !!hMerge && hMerge.injectedAt === NOW0 - 300000 && Array.isArray(hMerge.handoffIds) && hMerge.handoffIds.filter((x) => x === realId).length === 1 && hMerge.lastPromptHash === "p2", JSON.stringify(hMerge));

  // handoffs 剪枝：全部 handoffIds 过期/不存在 → 下次 sync 移除条目
  await recordHandoffInjection({ dataDir: D13, host: "codex", sessionKey: "s-prune", injectedAt: NOW0 - 1000, handoffIds: ["mem:missing-handoff-id"] });
  const rPrune = await syncConversationConclusions({ project: P13, dataDir: D13, roots: { codex: root13 }, force: true });
  const stPrune = JSON.parse(readFileSync(__test.stateFilePath(D13), "utf8"));
  check("handoffs 剪枝：失效记录对应条目移除", rPrune.ok && stPrune.handoffs && !stPrune.handoffs["codex:s-prune"] && !!stPrune.handoffs["codex:s-merge"], JSON.stringify(Object.keys(stPrune.handoffs || {})));
}

// ── 14) 写入闸门 / 内容拒绝 / 长文本头尾裁剪 / 每项目 20 会话窗口 ──
{
  const P14 = makeProject("gate");
  const D14 = makeDataDir("gate");
  const root14 = mkDir(join(testRoot, "fx-gate"));
  codexSessionFile(join(root14, "gate.jsonl"), { sessionId: "gate-s", cwd: P14, baseTs: NOW0 - 60000, turns: [{ ts: NOW0 - 50000, user: "gate", assistant: "请查看 deploy-config.mjs 的改动并尽快合并到主干分支。", id: "gate-msg" }] });
  await setOpts(D14, P14, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r14 = await syncConversationConclusions({ project: P14, dataDir: D14, roots: { codex: root14 } });
  check("内容闸门拒绝（资产文件名）：skipped.gate 且不写入", r14.ok && r14.added === 0 && r14.skipped.gate === 1 && (await readConclusions(P14, D14)).length === 0, JSON.stringify(r14.skipped));
  const r14b = await syncConversationConclusions({ project: P14, dataDir: D14, roots: { codex: root14 }, force: true });
  check("闸门拒绝后标记 seen，不重复计数 gate", r14b.ok && r14b.skipped.gate === 0 && r14b.skipped.seen >= 1 && r14b.added === 0, JSON.stringify(r14b.skipped));

  // 超长裁剪：autoConclusionMaxChars=200 头 70%+尾 30%
  const P14b = makeProject("long");
  const D14b = makeDataDir("long");
  const root14b = mkDir(join(testRoot, "fx-long"));
  const LONG_TEXT = "第一段：发布检查覆盖网络、存储、计算三类节点，并按批次核对副本一致性。".repeat(6) + "末段标记：复盘时优先核对报警记录与回滚演练结果。";
  codexSessionFile(join(root14b, "long.jsonl"), { sessionId: "long-s", cwd: P14b, baseTs: NOW0 - 60000, turns: [{ ts: NOW0 - 50000, user: "long", assistant: LONG_TEXT, id: "long-msg" }] });
  await setOpts(D14b, P14b, { autoConclusion: "on", autoConclusionMaxChars: 200, autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r14long = await syncConversationConclusions({ project: P14b, dataDir: D14b, roots: { codex: root14b } });
  const recLong = (await readConclusions(P14b, D14b))[0];
  check(
    "超长裁剪：≤200 字符、头 70% 起始 + 尾 30% 结尾 + …；title≤60",
    r14long.added === 1 &&
      !!recLong &&
      String(recLong.text).length <= 200 &&
      String(recLong.text).length === 200 &&
      String(recLong.text).startsWith("第一段：") &&
      String(recLong.text).includes("…") &&
      String(recLong.text).endsWith("回滚演练结果。") &&
      String(recLong.title).length <= 60 &&
      String(recLong.title).endsWith("…"),
    JSON.stringify({ len: recLong && recLong.text.length, titleLen: recLong && recLong.title.length }),
  );

  // 每项目 ≤20 会话窗口 + 最新优先配额
  const P14c = makeProject("window");
  const D14c = makeDataDir("window");
  const root14c = mkDir(join(testRoot, "fx-window"));
  for (let i = 0; i < 25; i++) {
    const f = join(root14c, "rollout-" + String(i).padStart(2, "0") + ".jsonl");
    const txt = "窗口会话结论" + i + "：发布校验参数串 " + uniqueCode(i + 1, 30) + "，巡检记录保持完整有效。";
    codexSessionFile(f, { sessionId: "win-" + i, cwd: P14c, baseTs: NOW0 - 10 * 60 * 1000 + i * 1000, turns: [{ ts: NOW0 - 10 * 60 * 1000 + i * 1000, user: "win-" + i, assistant: txt, id: "win-msg-" + i }], noise: false });
    const mt = new Date(NOW0 + i * 5000);
    utimesSync(f, mt, mt);
  }
  await setOpts(D14c, P14c, { autoConclusion: "on", autoConclusionDailyMax: 5, autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r14c = await syncConversationConclusions({ project: P14c, dataDir: D14c, roots: { codex: root14c } });
  const recs14c = await readConclusions(P14c, D14c);
  const t14c = recs14c.map((r) => String(r.text));
  check(
    "两段式窗口：每项目只读最近 20 个会话，最新 5 条写入、其余 skipped.quota",
    r14c.ok && r14c.scannedSessions === 20 && r14c.scannedTurns === 20 && r14c.added === 5 && r14c.skipped.quota === 15 && recs14c.length === 5 && t14c.some((t) => t.includes("窗口会话结论24：")) && !recs14c.some((r) => String(r.text).includes("窗口会话结论4：") || String(r.text).includes("窗口会话结论0：")),
    JSON.stringify({ s: r14c.scannedSessions, t: r14c.scannedTurns, added: r14c.added, quota: r14c.skipped.quota, dur: r14c.durationMs }),
  );
}

// ── 15) 父子项目隔离：子项目 pid 不写父项目 ──
{
  const P15 = makeProject("parent");
  const sub15 = join(P15, "sub");
  mkDir(sub15);
  writeFileSync(join(sub15, "AGENTS.md"), "# sub project\n", "utf8");
  const D15 = makeDataDir("subpid");
  await setOpts(D15, P15, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const parentPid = openMemory({ projectDir: P15, dataDir: D15 }).pid;
  const subPid = openMemory({ projectDir: sub15, dataDir: D15 }).pid;
  const root15 = mkDir(join(testRoot, "fx-sub"));
  const SUB_TEXT = withCode("子项目结论：子项目发布检查独立执行，按自身清单核对副本一致性。", 85);
  codexSessionFile(join(root15, "sub.jsonl"), { sessionId: "sub-s", cwd: sub15, baseTs: NOW0 - 6 * 60 * 1000, turns: [{ ts: NOW0 - 5 * 60 * 1000, user: "sub", assistant: SUB_TEXT, id: "sub-msg" }] });
  const rParent = await syncConversationConclusions({ project: P15, dataDir: D15, roots: { codex: root15 } });
  check("父子隔离：子项目会话解析到子项目 pid，父项目不接收", parentPid !== subPid && rParent.ok && rParent.added === 0 && rParent.scannedSessions === 0 && (await readConclusions(P15, D15)).length === 0, JSON.stringify({ parentPid, subPid, s: rParent.scannedSessions }));
  const rSub = await syncConversationConclusions({ project: sub15, dataDir: D15, roots: { codex: root15 } });
  const recsSub = await readConclusions(sub15, D15);
  check("父子隔离：子项目自己的同步写入自身 pid", rSub.ok && rSub.added === 1 && recsSub.length === 1 && recsSub[0].projectID === subPid, JSON.stringify({ added: rSub.added, pid: recsSub[0] && recsSub[0].projectID }));
}

// ── 16) pickRecentHandoffs：只读挑选、排序（influencedBy 空在前 + 时间倒序）、排除、query 检索、预算 ──
{
  const P16 = makeProject("pick");
  const D16 = makeDataDir("pick");
  await setOpts(D16, P16, { autoConclusion: "on", autoCaptureTtlDays: 30, autoConclusionFirstTurnMax: 3, autoConclusionDailyMax: 20, conversationSyncBudgetMs: 3000 });
  const mem16 = openMemory({ projectDir: P16, dataDir: D16 });
  const cfg16 = normalizeSyncConfig({ autoConclusion: "on", autoCaptureTtlDays: 30, autoConclusionFirstTurnMax: 3 });
  const now16 = Date.now();
  const seed = async (tag, ageMs, text, extra = {}) => {
    return __test.writeAutoConclusionRecord(mem16, {
      host: extra.host || "codex",
      sessionKey: extra.sessionKey || "sess-" + tag,
      syncKey: "seed-sync-" + tag,
      turnKey: "seed-turn-" + tag,
      text,
      ts: now16 - ageMs,
      now: now16,
      cfg: cfg16,
      influencedBy: extra.influencedBy || [],
    });
  };
  const oldR = await seed("old", 4 * 3600 * 1000, withCode("旧结论记录：数据导出先校验编码格式，再按批次核对行数，异常样本单独归档处理。", 91), { sessionKey: "sess-old" });
  const queryR = await seed("query", 2 * 3600 * 1000, withCode("OCR 方案细节：扫描件先做去噪与倾斜校正，再送入识别引擎处理，输出保留原图定位框。", 92), { sessionKey: "sess-q" });
  const newR = await seed("new", 1 * 3600 * 1000, withCode("近期结论记录：周报汇总模板改为两列布局，指标口径保持一致，汇总周期为每周五。", 93), { sessionKey: "sess-new" });
  const exclR = await seed("excl", 30 * 60 * 1000, withCode("当前会话结论：接口返回结构统一改为分页信封，错误码保留原有层级，分页大小默认二十条。", 94), { sessionKey: "sess-current" });
  const inflR = await seed("infl", 10 * 60 * 1000, withCode("带影响的结论：灰度名单新增三家门店，回滚演练安排在周四下午，演练结果由质量组确认。", 95), { sessionKey: "sess-infl", influencedBy: ["mem:fake-influence"] });
  const viaR = await seed("via", 5 * 60 * 1000, withCode("复述型结论：白名单刷新间隔缩短到五分钟，超时重试改为两次，失败请求统一进入补偿队列。", 96), { sessionKey: "sess-via" });
  const expR = await seed("exp", 6 * 60 * 1000, withCode("过期结论：日志采样比例调整为十分之一，异常堆栈单独落盘保存，采样开关默认开启。", 97), { sessionKey: "sess-exp" });
  await mem16.store.transaction((tx) => {
    const rec = tx.get(viaR.id);
    tx.set(viaR.id, { ...rec, origin: { ...rec.origin, viaHandoff: true }, updatedAt: now16 + 5000 });
  });
  await mem16.store.transaction((tx) => {
    const rec = tx.get(expR.id);
    tx.set(expR.id, { ...rec, expiresAt: now16 - 1000, updatedAt: now16 + 6000 });
  });
  check("pick 预置：7 条结论记录（含 via/过期各 1）", (await readConclusions(P16, D16)).length === 7);

  const pBase = await pickRecentHandoffs({ project: P16, dataDir: D16, max: 2 });
  check("pick 排序：influencedBy 空在前 + 组内时间倒序（无排除）", pBase.length === 2 && pBase[0].id === exclR.id && pBase[1].id === newR.id, JSON.stringify(pBase.map((x) => x.id)));
  const pExcl = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", max: 2 });
  check("pick 排除 origin.sessionKey===excludeSessionKey", pExcl.length === 2 && pExcl[0].id === newR.id && pExcl[1].id === queryR.id, JSON.stringify(pExcl.map((x) => x.id)));
  const pExclRef = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: __test.originSessionRef("codex", "sess-current"), max: 1 });
  check("pick 排除支持哈希引用形式", pExclRef.length === 1 && pExclRef[0].id === newR.id);
  const pAll = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", max: 10 });
  check("pick 排除 viaHandoff 与过期；influencedBy 非空组排后", pAll.length === 4 && pAll.map((x) => x.id).join(",") === [newR.id, queryR.id, oldR.id, inflR.id].join(","), JSON.stringify(pAll.map((x) => x.id)));
  const item = pAll[0];
  check(
    "pick 输出结构：{id,title,text,ts,host,originSession}，无原始会话 id/路径",
    item && item.id === newR.id && typeof item.title === "string" && item.title.length <= 60 && typeof item.text === "string" && typeof item.ts === "number" && item.host === "codex" && String(item.originSession).length === 24 && !JSON.stringify(item).includes(P16),
    JSON.stringify(Object.keys(item || {})),
  );
  const pQueryHit = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", query: "继续上次那个 OCR 的方案" });
  check("pick query 实词检索：命中 OCR 条目优先", pQueryHit.length === 1 && pQueryHit[0].id === queryR.id, JSON.stringify(pQueryHit.map((x) => x.id)));
  const pQueryNoWord = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", query: "继续" });
  check("pick query 无实词（继续）：回退最新", pQueryNoWord.length >= 1 && pQueryNoWord[0].id === newR.id);
  const pQueryNone = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", query: "完全不存在的话题词ZZZ" });
  check("pick query 无命中：回退最新（不塞无关）", pQueryNone.length >= 1 && pQueryNone[0].id === newR.id);
  const pSmall = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", max: 1, maxChars: 20 });
  check("pick maxChars 截断（≤20）", pSmall.length === 1 && pSmall[0].text.length <= 20 && pSmall[0].text.includes("…"), JSON.stringify(pSmall.map((x) => x.text.length)));
  const pBudget = await pickRecentHandoffs({ project: P16, dataDir: D16, excludeSessionKey: "sess-current", max: 3, maxChars: 30 });
  const totalChars = pBudget.reduce((n, x) => n + x.text.length, 0);
  check("pick 总字符预算 ≤ maxChars（多选时按剩余预算截断/截止）", pBudget.length >= 1 && totalChars <= 30, JSON.stringify(pBudget.map((x) => x.text.length)));
  const pDefault = await pickRecentHandoffs({ project: P16, dataDir: D16 });
  check("pick 默认 max=autoConclusionFirstTurnMax（3）", pDefault.length === 3 && pDefault[0].id === exclR.id, String(pDefault.length));
  const pZero = await pickRecentHandoffs({ project: P16, dataDir: D16, max: 0 });
  check("pick max=0 返回空", Array.isArray(pZero) && pZero.length === 0);
  check("pick 只读：不写 state、不改记录数", !existsSync(__test.stateFilePath(D16)) && (await readConclusions(P16, D16)).length === 7);
  await setOpts(D16, P16, { autoConclusionFirstTurn: "off" });
  check("pick FirstTurn=off 返回空", (await pickRecentHandoffs({ project: P16, dataDir: D16 })).length === 0);
  await setOpts(D16, P16, { autoConclusionFirstTurn: "on", autoConclusion: "off" });
  check("pick autoConclusion=off 返回空", (await pickRecentHandoffs({ project: P16, dataDir: D16 })).length === 0);
  await setOpts(D16, P16, { autoConclusion: "on" });
}

// ── 17) 测试隔离硬条件 / roots 解析 / 绝不访问真实路径 ──
{
  check("测试隔离：AGENT_MEMORY_TEST=1 时 testIsolationActive=true", testIsolationActive() === true);
  check("测试隔离：cwd 位于 tests 目录下=true", testIsolationActive({ cwd: "C:\\work\\tests\\nested" }) === true || testIsolationActive({ cwd: "/home/x/tests/nested" }) === true);
  const prevFlag = nodeEnv.AGENT_MEMORY_TEST;
  nodeEnv.AGENT_MEMORY_TEST = "0";
  try {
    check("隔离判定：非测试 cwd 且未设测试变量=false", testIsolationActive({ cwd: "C:\\work\\src" }) === false);
  } finally {
    nodeEnv.AGENT_MEMORY_TEST = prevFlag;
  }
  const rIso2 = __test.resolveRootsForSync({ rootsParam: undefined, cfgRoots: undefined, cwd: "C:\\work\\src" });
  check("测试模式未传 roots：返回 disabled test-isolation（不触碰真实路径）", rIso2.disabled === true && rIso2.reason === "test-isolation");
  const rNone = __test.resolveRootsForSync({ rootsParam: "none", cfgRoots: undefined });
  const rEmpty = __test.resolveRootsForSync({ rootsParam: {}, cfgRoots: undefined });
  check("roots='none' 或空对象：禁用全部 reader", rNone.disabled === true && rNone.reason === "roots-none" && rEmpty.disabled === true && rEmpty.reason === "roots-none");
  const rCfg = __test.resolveRootsForSync({ rootsParam: undefined, cfgRoots: { codex: join(testRoot, "fx-off") } });
  check("配置 conversationRoots 显式覆盖在测试模式也生效", rCfg.disabled === false && Array.isArray(rCfg.hosts.codex));
  const rParamOverCfg = __test.resolveRootsForSync({ rootsParam: { pi: join(testRoot, "fx-pi") }, cfgRoots: { codex: "none" } });
  check("显式 roots 参数优先于配置 conversationRoots", rParamOverCfg.disabled === false && rParamOverCfg.hosts.pi && !rParamOverCfg.hosts.codex);

  // cwd 位于 tests 目录下（真实 process.chdir 到本测试目录）时，不传 roots 也隔离
  const here = dirname(fileURLToPath(import.meta.url));
  const oldCwd = process.cwd();
  nodeEnv.AGENT_MEMORY_TEST = "0";
  try {
    process.chdir(here);
    const rCwd = __test.resolveRootsForSync({ rootsParam: undefined, cfgRoots: undefined });
    check("cwd 位于 tests 下且未传 roots：reader 禁用（test-isolation）", testIsolationActive() === true && rCwd.disabled === true && rCwd.reason === "test-isolation");
  } finally {
    process.chdir(oldCwd);
    nodeEnv.AGENT_MEMORY_TEST = prevFlag;
  }

  // 真实 sync（未传 roots）在测试模式：空返回、不写 state/lock、不写入
  const P17 = makeProject("isolated");
  const D17 = makeDataDir("isolated");
  await setOpts(D17, P17, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const r17 = await syncConversationConclusions({ project: P17, dataDir: D17 });
  check(
    "sync 未传 roots（测试模式）：返回 isolated、scanned=0/added=0、不写状态与锁",
    r17.ok === true && r17.isolated === true && r17.disabledReaders === true && r17.rootsReason === "test-isolation" && r17.scannedSessions === 0 && r17.added === 0 && !existsSync(__test.stateFilePath(D17)) && !existsSync(__test.lockFilePath(D17)) && (await readConclusions(P17, D17)).length === 0,
    JSON.stringify({ ok: r17.ok, isolated: r17.isolated, reason: r17.rootsReason }),
  );
}

// ── 18) 失败容错：缺失根目录 / 坏 JSONL / 坏 sqlite 不抛且 warning ──
{
  const P18 = makeProject("tolerant");
  const D18 = makeDataDir("tolerant");
  await setOpts(D18, P18, { autoConclusion: "on", autoCaptureTtlDays: 30, conversationSyncBudgetMs: 3000 });
  const root18 = mkDir(join(testRoot, "fx-tolerant"));
  const badSqlDir = mkDir(join(root18, "bad-oc"));
  writeFileSync(join(badSqlDir, "opencode.db"), "this is not a sqlite database file", "utf8");
  codexSessionFile(join(root18, "garbage.jsonl"), { sessionId: "garbage-s", cwd: P18, baseTs: NOW0 - 60000, turns: [] });
  const r18 = await syncConversationConclusions({
    project: P18,
    dataDir: D18,
    roots: { opencode: badSqlDir, codex: join(root18, "garbage.jsonl"), workbuddy: join(root18, "no-such-dir"), pi: join(root18, "no-such-pi") },
  });
  check("缺失目录/坏文件：不抛异常、ok=true、added=0", r18.ok === true && r18.added === 0 && r18.scannedSessions <= 1 && Array.isArray(r18.warnings), JSON.stringify({ s: r18.scannedSessions, added: r18.added, w: r18.warnings }));
  check("坏 sqlite 给 warning 不静默假绿", r18.warnings.some((w) => String(w).startsWith("opencode:")), JSON.stringify(r18.warnings.slice(0, 4)));
}

// ── 19) 只读探针：输出字段名/条数/时延/哈希，不泄漏正文 ──
{
  const probe = await probeMod.probeConversationFormats({
    roots: { opencode: join(testRoot, "fx-opencode", "opencode.db"), loomy: join(testRoot, "fx-loomy"), codex: codexC1Root, workbuddy: join(testRoot, "fx-workbuddy"), pi: join(testRoot, "fx-pi") },
    maxSessions: 2,
  });
  const probeJson = JSON.stringify(probe);
  check("探针：5 个启用 reader 且输出 JSON 结构完整", probe.mode === "explicit-roots" && probe.enabledCount === 5 && ["opencode", "loomy", "codex", "workbuddy", "pi"].every((h) => probe.enabledReaders.includes(h)), JSON.stringify(probe.enabledReaders));
  check("探针：输出字段名/表名/条数/哈希（不打印正文）", probeJson.length > 200 && probe.hosts.codex.fieldNames.includes("timestamp") && probe.hosts.codex.nestedFieldNames.includes("payload.type") && probe.hosts.codex.latestAssistant && probe.hosts.codex.latestAssistant.sha256.length === 16 && typeof probe.hosts.codex.latestAssistant.length === "number" && Array.isArray(probe.hosts.opencode.schema) && probe.hosts.opencode.schema.some((s) => s.tables.some((t) => t.table === "session_message")));
  const leaks = [C1_TEXT.slice(0, 18), OPENCODE_T1.slice(0, 14), LOOMY_T.slice(0, 14), CODEX_T1.slice(0, 14), WB_T.slice(0, 14), PI_T.slice(0, 14), TARGET_B_TEXT.slice(0, 14), "星槎项目发布", "短期票据", "按日期分桶"];
  check("探针：绝不泄漏任何消息正文/会话标识原文", leaks.every((s) => !probeJson.includes(s)) && !probeJson.includes("<<auto-conclusion-handoff>>"), JSON.stringify(leaks.filter((s) => probeJson.includes(s))));
  check("探针：WorkBuddy 记录映射失败计数且含 marker 检测字段", probe.hosts.workbuddy.unmappedFiles >= 1 && typeof probe.hosts.codex.markerUserMessages === "number" && probe.hosts.codex.sampledSessions >= 1);
  const probeIso = await probeMod.probeConversationFormats({});
  check("探针：测试模式未传 roots 自动返回空 hosts（不触真实宿主）", probeIso.mode === "test-isolation" && probeIso.enabledCount === 0 && probeIso.warnings.includes("test-isolation-no-roots"));
}

// ── 收尾 ──
try {
  rmSync(testRoot, { recursive: true, force: true });
} catch {}
console.log(`\nCONVERSATION SYNC ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
