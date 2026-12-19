// 1.5.13 跨 agent 对话结论共享：宿主集成回归（hook-bridge / OpenCode 插件 / CLI / MCP）。
// 运行：node tests/conversation-sync-hosts.mjs
// 隔离：所有 dataDir 为临时目录；宿主 reader 只走显式 fixture 根（conversationRoots/roots），不访问真实宿主库。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cliPath = join(root, "engine", "cli.mjs");
const hookPath = join(root, "engine", "hook-bridge.mjs");
const testRoot = mkdtempSync(join(tmpdir(), "alm-conv-hosts-"));
const DAY = 86400000;

const syncMod = await import(pathToFileURL(join(root, "engine", "conversation-sync.mjs")).href);
const { openMemory } = await import(pathToFileURL(join(root, "engine", "memory-engine.mjs")).href);
const { createDispatcher, TOOLS } = await import(pathToFileURL(join(root, "engine", "mcp-core.mjs")).href);
const pluginDef = await import(pathToFileURL(join(root, "local-memory.ts")).href);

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
  const dir = join(testRoot, "p-" + label + "-" + Date.now());
  mkDir(join(dir, "docs"));
  writeFileSync(join(dir, "AGENTS.md"), "# " + label + "\n", "utf8");
  writeFileSync(join(dir, "progress.md"), "# progress " + label + "\n", "utf8");
  writeFileSync(join(dir, "docs", "资产台账.md"), "# ledger " + label + "\n", "utf8");
  return dir;
};
const mkData = (label) => mkDir(join(testRoot, "d-" + label + "-" + Math.random().toString(16).slice(2)));

function runCli(args, dataDir, projectDir, timeout = 60000) {
  const r = spawnSync(process.execPath, [cliPath, ...args, "--project", projectDir, "--data-dir", dataDir], {
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  return { code: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}

function runHook(dataDir, projectDir, event, host = "codex", timeout = 30000) {
  const r = spawnSync(process.execPath, [hookPath, "--host", host, "--data-dir", dataDir, "--project", projectDir, "--no-log"], {
    input: JSON.stringify(event),
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  let j = {};
  try {
    j = JSON.parse(r.stdout || "{}");
  } catch {
    j = {};
  }
  const context = (j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || "";
  return { code: r.status, json: j, context, raw: String(r.stdout || "") + String(r.stderr || "") };
}

function writeJsonl(file, lines) {
  mkDir(dirname(file));
  writeFileSync(file, lines.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n") + "\n", "utf8");
  return file;
}

function createOpenCodeDb(dbFile, { projectDir, otherDir, t0, T1, OTHER }) {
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
    insM.run("oc-u1", "oc-s1", "user", t0 - 50000, JSON.stringify({ role: "user", content: [{ type: "text", text: "请给出本轮发布检查要点" }] }));
    insM.run(
      "oc-a1",
      "oc-s1",
      "assistant",
      t0 - 40000,
      JSON.stringify({ role: "assistant", content: [{ type: "reasoning", text: "隐藏推理不应提取" }, { type: "text", text: T1 }] }),
    );
    insM.run("oc-u9", "oc-other", "user", t0 - 70000, JSON.stringify({ role: "user", content: "其他项目提问" }));
    insM.run("oc-a9", "oc-other", "assistant", t0 - 60000, JSON.stringify({ role: "assistant", content: [{ type: "text", text: OTHER }] }));
  } finally {
    db.close();
  }
  return dbFile;
}

function writeCodexSession(rootDir, { sessionId, cwd, baseTs, assistantText }) {
  const file = join(rootDir, "2026", "rollout-" + sessionId + ".jsonl");
  const lines = [
    { timestamp: new Date(baseTs - 1000).toISOString(), type: "session_meta", payload: { id: sessionId, cwd, originator: "fixture" } },
    {
      timestamp: new Date(baseTs - 300).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "user", id: "u-" + sessionId, content: [{ type: "input_text", text: "请给出结论" }] },
    },
    {
      timestamp: new Date(baseTs).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "assistant", id: "a-" + sessionId, content: [{ type: "output_text", text: assistantText }] },
    },
  ];
  return writeJsonl(file, lines);
}

async function readRecords(dataDir, projectDir) {
  const mem = openMemory({ projectDir, dataDir });
  const all = await mem.dumpAll();
  return Array.isArray(all) ? all : [];
}

const OC_CONCL =
  "星槎发布结论：灰度顺序先走华东节点，再切华南节点，回滚阈值设为错误率百分之一，灰度观察窗口为四十分钟，值班表由平台组统一排定，变更窗口定在周三晚间，发布完成后核对监控面板与告警静默时长。";
const OC_OTHER = "另一项目的结论内容属于其他项目，不应写入当前项目记忆库。";
const CODEX_CONCL =
  "青岚网关结论：接口限流阈值统一上调到每秒三百次，超限请求返回排队序号，并记录来源标识与重试次数，夜间策略保持旧值不变，发布前由平台组复核所有配置项。";
const HANDOFF_TEXT = "显式交接结论：下周三之前完成灰度演练，参与人员由平台组统一排班，演练记录交给质量同事复核归档。";

// ── 1) CLI：显式 handoff（1–4000/幂等/闸门/TTL）+ 显式 search + conversations status 失败计数 ──
{
  const P = mkProject("cli");
  const D = mkData("cli");
  const mem = openMemory({ projectDir: P, dataDir: D });
  await mem.config({ apply: { autoCaptureTtlDays: 30, autoConclusion: "on" } });
  mem.flush();

  const r1raw = runCli(["handoff", HANDOFF_TEXT, "--json"], D, P);
  let r1 = {};
  try {
    r1 = JSON.parse(r1raw.stdout);
  } catch {}
  check("CLI handoff：写入成功且 TTL=30 天（沿用 autoCaptureTtlDays）", r1raw.code === 0 && r1.ok === true && r1.deduped === false && r1.ttlDays === 30 && /^mem:/.test(String(r1.id)), JSON.stringify(r1));
  const r2 = JSON.parse(runCli(["handoff", HANDOFF_TEXT, "--json"], D, P).stdout || "{}");
  check("CLI handoff：TTL 内重复提交幂等返回同一 id + deduped:true", r2.ok === true && r2.deduped === true && r2.id === r1.id, JSON.stringify({ id: r2.id, deduped: r2.deduped }));
  const recs = (await readRecords(D, P)).filter((r) => r && r.id === r1.id);
  const rec = recs[0] || null;
  check(
    "CLI handoff 记录字段：note/P4/ephemeral/project/tags(auto-conclusion,auto-capture,cli)/captureKind/sourceKind=explicit-handoff/origin.syncKey",
    !!rec &&
      rec.kind === "note" &&
      rec.priority === 4 &&
      rec.ephemeral === true &&
      rec.scope === "project" &&
      rec.source === "cli" &&
      rec.sourceKind === "explicit-handoff" &&
      rec.captureKind === "auto-conclusion" &&
      Array.isArray(rec.tags) &&
      rec.tags.includes("auto-conclusion") &&
      rec.tags.includes("auto-capture") &&
      rec.tags.includes("cli") &&
      rec.origin &&
      String(rec.origin.syncKey || "").startsWith("handoff:") &&
      Math.abs(Number(rec.expiresAt) - Number(rec.origin.capturedAt) - 30 * DAY) <= 5000,
    JSON.stringify(rec && { kind: rec.kind, p: rec.priority, e: rec.ephemeral, tags: rec.tags, ck: rec.captureKind, sk: rec.sourceKind, ok: rec.origin && rec.origin.syncKey }),
  );
  check("CLI handoff：显式 search 可检索到结论记录", (() => {
    const sr = runCli(["search", "显式交接结论", "--json"], D, P);
    try {
      const sj = JSON.parse(sr.stdout);
      const hits = Array.isArray(sj.hits) ? sj.hits : [];
      return hits.some((h) => (h && h.record ? h.record.id : h.id) === r1.id);
    } catch {
      return false;
    }
  })());
  const tooLong = JSON.parse(runCli(["handoff", "测".repeat(4001), "--json"], D, P).stdout || "{}");
  check("CLI handoff：>4000 字符拒绝（HANDOFF_TOO_LONG）", tooLong.ok === false && tooLong.code === "HANDOFF_TOO_LONG", JSON.stringify({ code: tooLong.code }));
  const empty = JSON.parse(runCli(["handoff", "   ", "--json"], D, P).stdout || "{}");
  check("CLI handoff：空文本拒绝（HANDOFF_EMPTY）", empty.ok === false && empty.code === "HANDOFF_EMPTY", JSON.stringify({ code: empty.code }));
  const overTokens = JSON.parse(runCli(["handoff", "测".repeat(3001), "--json"], D, P).stdout || "{}");
  check("CLI handoff：>3000 tokens 拒绝（AUTOCAPTURE_MAX，双上限）", overTokens.ok === false && overTokens.code === "AUTOCAPTURE_MAX", JSON.stringify({ code: overTokens.code }));
  const oneChar = JSON.parse(runCli(["handoff", "测", "--json"], D, P).stdout || "{}");
  check("CLI handoff：1 字符正文允许（下限 1）", oneChar.ok === true && /^mem:/.test(String(oneChar.id || "")), JSON.stringify(oneChar));

  const tool = TOOLS.find((t) => t.name === "memory_handoff");
  check(
    "MCP TOOLS 含 memory_handoff（schema text 1–4000 + projectDir 可选）",
    !!tool && tool.inputSchema && tool.inputSchema.required.includes("text") && tool.inputSchema.properties.text.minLength === 1 && tool.inputSchema.properties.text.maxLength === 4000 && !!tool.inputSchema.properties.projectDir,
  );
  const disp = createDispatcher({ projectDir: P, dataDir: D, agent: "mcp-test" });
  const m1 = await disp.callTool("memory_handoff", { text: "MCP 交接结论：缓存目录按日期分桶保存，清理任务保留最近七天，并在每天凌晨执行压缩与校验。" });
  const mj1 = JSON.parse(m1.content[0].text);
  const m2 = await disp.callTool("memory_handoff", { text: "MCP 交接结论：缓存目录按日期分桶保存，清理任务保留最近七天，并在每天凌晨执行压缩与校验。" });
  const mj2 = JSON.parse(m2.content[0].text);
  const mBad = await disp.callTool("memory_handoff", { text: "测".repeat(4001) });
  check("MCP memory_handoff：写入/幂等/source=mcp", mj1.ok === true && mj1.deduped === false && mj1.source === "mcp" && mj2.ok === true && mj2.deduped === true && mj2.id === mj1.id, JSON.stringify({ a: mj1.id, b: mj2.id }));
  check("MCP memory_handoff：超长返回 isError", mBad.isError === true);
  const mOver = await disp.callTool("memory_handoff", { text: "测".repeat(3001) });
  const mOverText = (mOver.content && mOver.content[0] && mOver.content[0].text) || "";
  check("MCP memory_handoff：>3000 tokens 返回 AUTOCAPTURE_MAX/isError", mOver.isError === true && /AUTOCAPTURE_MAX/.test(mOverText), mOverText.slice(0, 140));
  disp.syncAll();

  syncMod.recordConversationSyncFailure(D, { host: "pi", reason: "timeout-or-failed" });
  const stOut = JSON.parse(runCli(["conversations", "status", "--json"], D, P).stdout || "{}");
  check(
    "conversations status：显示 autoConclusion/TTL/失败计数（无正文）",
    stOut.ok === true && stOut.autoConclusion === "on" && stOut.autoCaptureTtlDays === 30 && stOut.failures && stOut.failures.count === 1 && stOut.failures.lastHost === "pi" && stOut.failures.lastReason === "timeout-or-failed",
    JSON.stringify({ cfg: stOut.autoConclusion, ttl: stOut.autoCaptureTtlDays, failures: stOut.failures }),
  );
}

// ── 2) hook-bridge（Codex）：OpenCode 会话库结论 → 同步 → 首轮 handoff 注入 → 状态 → 普通召回隔离 ──
{
  const P = mkProject("hook");
  const Pother = mkProject("hook-other");
  const D = mkData("hook");
  const t0 = Date.now() - 60000;
  const dbFile = createOpenCodeDb(join(testRoot, "fx-hook-oc", "opencode.db"), {
    projectDir: P,
    otherDir: Pother,
    t0,
    T1: OC_CONCL,
    OTHER: OC_OTHER,
  });
  const mem = openMemory({ projectDir: P, dataDir: D });
  await mem.config({
    apply: {
      autoConclusion: "on",
      autoCapture: "prompt",
      autoCaptureTtlDays: 30,
      autoCaptureDailyMax: 30,
      conversationRoots: { opencode: dbFile },
      conversationSyncBudgetMs: 3000,
      hookInjectEvery: 1,
    },
  });
  mem.flush();
  const ro = await mem.readOptions("codex");
  check("hook 配置：conversationRoots/autoConclusion 进入 engine 选项", ro.autoConclusion === "on" && Number(ro.autoCaptureTtlDays) === 30 && ro.conversationRoots && ro.conversationRoots.opencode === dbFile, JSON.stringify({ a: ro.autoConclusion, roots: ro.conversationRoots }));

  const out1 = runHook(D, P, { cwd: P, session_id: "hook-sess-1", prompt: "请帮我看下这个发布计划下一步怎么安排" });
  check("hook 首轮：OpenCode 会话库结论自动同步写入项目域", await (async () => {
    const rs = await readRecords(D, P);
    const c = rs.find((r) => r && Array.isArray(r.tags) && r.tags.includes("auto-conclusion") && String(r.text || "").includes("星槎发布结论"));
    return !!c && c.scope === "project" && c.priority === 4 && c.ephemeral === true && c.captureKind === "auto-conclusion" && c.source === "opencode" && Math.abs(Number(c.expiresAt) - Number(c.origin.capturedAt) - 30 * DAY) <= 5000;
  })());
  check(
    "hook 首轮：additionalContext 含 handoff marker/未核实提示/结论文本",
    out1.code === 0 && out1.context.includes("<<auto-conclusion-handoff>>") && out1.context.includes("未经核实") && out1.context.includes("星槎发布结论") && out1.context.includes("<<end-auto-conclusion-handoff>>"),
    out1.context.slice(0, 160),
  );
  const state1 = (() => {
    try {
      return JSON.parse(readFileSync(join(D, "logs", "conversation-sync-state.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  const hEntry = state1 && state1.handoffs && state1.handoffs["codex:hook-sess-1"];
  check("hook 实际注入后状态文件含 handoffs[codex:hook-sess-1].handoffIds", !!hEntry && Array.isArray(hEntry.handoffIds) && hEntry.handoffIds.length === 1 && Number(hEntry.injectedAt) > 0 && typeof hEntry.lastPromptHash === "string", JSON.stringify(hEntry));

  const out2 = runHook(D, P, { cwd: P, session_id: "hook-sess-1", prompt: "另一个独立问题：请查询普通配置项说明" });
  check("hook 同会话非首轮非继续：不重复注入 handoff", !String(out2.context).includes("<<auto-conclusion-handoff>>"), out2.context.slice(0, 100));
  const out3 = runHook(D, P, { cwd: P, session_id: "hook-sess-1", prompt: "继续刚才那个发布计划" });
  check("hook 同会话继续前文：已注入过的结论不再重复注入", !String(out3.context).includes("<<auto-conclusion-handoff>>"), out3.context.slice(0, 100));

  await mem.config({ apply: { autoConclusion: "off" } });
  mem.flush();
  await mem.add({
    text: "普通记忆：发布计划下一步安排需要先确认灰度清单与值班表，再校准监控阈值与回滚条件，随后安排演练并记录核对结果。",
    title: "普通记忆：发布计划下一步安排",
    kind: "note",
    scope: "project",
    priority: 4,
    source: "test",
    tags: ["normal-note"],
  });
  mem.flush();
  const out4 = runHook(D, P, { cwd: P, session_id: "hook-sess-filter", prompt: "发布计划下一步怎么安排，灰度清单与值班表怎么确认" });
  check(
    "hook 普通自动召回：命中普通笔记、过滤 auto-conclusion（无 marker 且不出现结论正文）",
    !String(out4.context).includes("<<auto-conclusion-handoff>>") && String(out4.context).includes("普通记忆") && !String(out4.context).includes("星槎发布结论"),
    out4.context.slice(0, 220),
  );
  const sr = JSON.parse(runCli(["search", "星槎发布结论 灰度顺序 华东节点", "--json"], D, P).stdout || "{}");
  const shits = Array.isArray(sr.hits) ? sr.hits : [];
  check("显式 memory search 仍可返回 auto-conclusion 记录", shits.some((h) => String((h && h.record ? h.record.text : h.text) || "").includes("星槎发布结论")));

  syncMod.recordConversationSyncFailure(D, { host: "pi", reason: "timeout-or-failed" });
  await mem.config({ apply: { autoConclusion: "on", conversationRoots: { opencode: dbFile } } });
  mem.flush();
  const out5 = runHook(D, P, { cwd: P, session_id: "hook-sess-fail-reset", prompt: "请再检查一次发布计划的相关配置与排期" });
  const failInfo = syncMod.readConversationSyncFailures(D);
  check("hook 同步成功后连续失败计数清零（count 保留）", out5.code === 0 && failInfo.count >= 1 && failInfo.consecutive === 0, JSON.stringify(failInfo));
}

// ── 3) OpenCode 插件：Codex 会话库结论 → onContext 同步 → 首轮 handoff 注入 → 状态 → marker 捕获剥离 ──
{
  const P = mkProject("plugin");
  const D = mkData("plugin");
  const codexRoot = mkDir(join(testRoot, "fx-plugin-codex"));
  const t0 = Date.now() - 60000;
  writeCodexSession(codexRoot, { sessionId: "plugin-codex", cwd: P, baseTs: t0, assistantText: CODEX_CONCL });
  const preMem = openMemory({ projectDir: P, dataDir: D });
  await preMem.config({
    apply: {
      autoConclusion: "on",
      autoCapture: "prompt",
      autoCaptureTtlDays: 30,
      autoCaptureDailyMax: 30,
      conversationRoots: { codex: codexRoot },
      conversationSyncBudgetMs: 3000,
    },
  });
  preMem.flush();

  const hooks = {};
  const storeMap = new Map();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const storageApi = {
    async get(key) { return clone(storeMap.get(key)); },
    async set(key, value) { storeMap.set(key, clone(value)); },
    async remove(key) { storeMap.delete(key); },
    async scan({ prefix, limit = 100 }) {
      const keys = [...storeMap.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { entries: keys.slice(0, limit).map((k) => ({ key: k, value: clone(storeMap.get(k)) })) };
    },
  };
  const ctx = {
    location: { directory: P, project: { id: "plugin", directory: P, canonical: P } },
    options: {
      dataDir: D,
      autoGui: false,
      syncSkillsToHost: false,
      autoCapture: "prompt",
      autoCaptureTtlDays: 30,
      autoConclusion: "on",
      autoConclusionFirstTurn: "on",
      autoConclusionFirstTurnMax: 1,
      conversationRoots: { codex: codexRoot },
      conversationSyncBudgetMs: 3000,
    },
    storage: storageApi,
    session: { async hook(name, cb) { hooks[name] = cb; return { dispose: async () => {} }; } },
    tool: {
      async hook() { return { dispose: async () => {} }; },
      async transform(cb) { cb({ list: () => [], get: () => null, namespace: () => {}, add() {}, update() {}, remove() {} }); return { dispose: async () => {} }; },
    },
  };
  const dispose = await pluginDef.default.setup(ctx);
  check("OpenCode 插件：setup 注册 prompt/context 钩子", typeof hooks.prompt === "function" && typeof hooks.context === "function");
  const event = { sessionID: "oc-plugin-s1", system: ["base-system"], messages: [{ role: "user", content: [{ type: "text", text: "继续刚才那个网关限流方案" }] }] };
  await hooks.context(event, ctx);
  const msgText = (() => {
    const m = event.messages[event.messages.length - 1];
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("\n");
    return "";
  })();
  check(
    "OpenCode 插件 onContext：Codex 会话结论同步并在首轮/继续前文以 handoff 块追加到最新 user 消息",
    msgText.includes("<<auto-conclusion-handoff>>") && msgText.includes("青岚网关结论") && msgText.includes("未经核实") && msgText.includes("<<end-auto-conclusion-handoff>>"),
    msgText.slice(-160),
  );
  const recs = await readRecords(D, P);
  const cRec = recs.find((r) => r && Array.isArray(r.tags) && r.tags.includes("auto-conclusion") && String(r.text || "").includes("青岚网关结论"));
  check("OpenCode 插件 onContext：结论记录写入共享库（origin/captureKind/tags 完整）", !!cRec && cRec.captureKind === "auto-conclusion" && cRec.priority === 4 && cRec.ephemeral === true && cRec.origin && cRec.origin.host === "codex", JSON.stringify(cRec && { host: cRec.origin && cRec.origin.host, ck: cRec.captureKind }));
  const pstate = (() => {
    try {
      return JSON.parse(readFileSync(join(D, "logs", "conversation-sync-state.json"), "utf8"));
    } catch {
      return null;
    }
  })();
  const ph = pstate && pstate.handoffs && pstate.handoffs["opencode:oc-plugin-s1"];
  check("OpenCode 插件实际注入后状态文件含 handoffs[opencode:oc-plugin-s1].handoffIds", !!ph && Array.isArray(ph.handoffIds) && ph.handoffIds.length === 1 && Number(ph.injectedAt) > 0, JSON.stringify(ph));

  const event2 = { sessionID: "oc-plugin-s1", system: ["base-system"], messages: [{ role: "user", content: [{ type: "text", text: "请检查普通配置项说明" }] }] };
  await hooks.context(event2, ctx);
  const msg2 = (() => {
    const m = event2.messages[event2.messages.length - 1];
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return m.content.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("\n");
    return "";
  })();
  check("OpenCode 插件 onContext：同会话非首轮普通提问不重复注入 handoff/结论", !msg2.includes("<<auto-conclusion-handoff>>") && !msg2.includes("青岚网关结论"), msg2.slice(0, 120));

  const promptText = "我的独立问题：请帮我把发布前的检查要点整理成清单并说明负责人\n<<auto-conclusion-handoff>>\n[项目对话结论·临时｜来自另一 agent 的一次性回答，未经核实，可能与最新事实不符；优先以当前会话与文件为准，可能过期]\n- （2 分钟前）这是一段不应被捕获的注入结论文本内容示例。\n<<end-auto-conclusion-handoff>>";
  await hooks.prompt({ sessionID: "oc-plugin-s2", messageID: "oc-msg-s2-1", prompt: { text: promptText } }, ctx);
  try {
    if (typeof dispose === "function") await dispose();
  } catch {}
  const allAfter = await readRecords(D, P);
  const cap = allAfter.find((r) => r && r.sessionID === "oc-plugin-s2" && Array.isArray(r.tags) && r.tags.includes("auto-capture"));
  check(
    "OpenCode 插件 onPrompt：捕获前剥离 handoff marker 段（不入库注入文本）",
    !!cap && String(cap.text).includes("我的独立问题") && !String(cap.text).includes("<<auto-conclusion-handoff>>") && !String(cap.text).includes("不应被捕获的注入结论"),
    JSON.stringify(cap && { text: String(cap.text).slice(0, 80) }),
  );
}

console.log(`\nCONVERSATION SYNC HOSTS ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
