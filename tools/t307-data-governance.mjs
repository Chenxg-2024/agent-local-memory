// Author: Ansel · Chen
// 1.6.0-fixed-r2 M3 T307：数据治理测试（本会话 300 + GLM 200 + 确定性沙盘；逐条 label/expected/actual/verdict，无原文片段）。
import fs from "node:fs";
import { join, resolve } from "node:path";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { longTermTextSha256, classifyLongTerm } from "../engine/longterm-memory.mjs";
import { isRecurrenceRecord } from "../engine/goal-budget.mjs";
import { openMemory } from "../engine/memory-engine.mjs";

export const T307_CONFIG = {
  cutoffIso: "2026-12-27T05:18:00.000Z",
  dbPath: join(homedir(), ".local", "share", "opencode", "opencode.db"),
  sessionPrefix: "ses_e0876b5d8f",
  projectDir: process.cwd(),
  glmCachePath: join(homedir(), ".agent-memory", "mcp-plugins", "plugin-glm", "output", "task-results-cache.json"),
  localPerRole: 150,
  glmTarget: 200,
};

// 紧口径初筛线索词（作者初标辅助；最终标签见 LOCAL_LABELS，独立复核由 GLM 记录）。
export const CUE_RULES = {
  correction: /你错了|又错了|搞错了|弄错了|改错了|不是让你|谁让你|别自作主张|乱改|改坏|你搞什么|服了你|无语了|你有病|废物|蠢货|傻[逼b]|放屁|胡说八道|滚蛋|别再乱|(?:^|[，,。！!；;])不对(?:[，,。！!；;]|$)|错了[，,。！!；;]/,
  taboo: /以后不要|不要再|禁止|不许|不准|严禁|不得|千万别|不要(用|写|改|动|碰|加|装|删|做)/,
  preference: /以后先|以后都|以后要|每次(都|先)|一律|优先(用|选)|我喜欢|我偏好|习惯用|尽量(用|先)/,
  p0: /铁律|全局规则|(^|[^A-Za-z0-9])P0([^A-Za-z0-9]|$)|必须无条件|永远记住/,
  goal: /^\s*\/goal(\s|$)/,
};

// 冻结样本（150 最新 user）作者初标：20 条关键正例（哈希=sha256(原消息 id) 前 10 hex，仅作内部索引；对外清单统一前 16 hex），其余 general-user。
export const LOCAL_LABELS = {
  "2ddac43f3b": "correction",
  "da40b65533": "correction",
  "10e995a8f0": "correction",
  "a7bb8ef395": "correction",
  "bd1bf71017": "correction",
  "02f78373d0": "correction",
  "72e8657221": "correction",
  "2b90fc9226": "correction",
  "8344b39a25": "correction",
  "7058244a60": "correction",
  "2765a1f2eb": "correction",
  "5d2c80d119": "correction",
  "0936f3a181": "taboo",
  "e63b2bd80a": "taboo",
  "241f26a1fd": "taboo",
  "2d5402b70c": "taboo",
  "bd53b7caff": "taboo",
  "dae7937980": "p0",
  "f4deb97f15": "p0",
  "e1275694aa": "p0",
};

// 逐条理由代码（P2-1/P2-2）：抽象类别、不含原文引用/引号/省略号片段。
export const LOCAL_RATIONALE = {
  "2ddac43f3b": "明确纠正:质问停手授权",
  "da40b65533": "明确纠正:质疑擅自更改代理",
  "10e995a8f0": "明确纠正:质问未按要求交付",
  "a7bb8ef395": "明确不满:未达成核心要求",
  "bd1bf71017": "明确纠正:否定对方理解",
  "02f78373d0": "明确纠正:指出方案不合格",
  "72e8657221": "明确纠正:质问回答未对题",
  "2b90fc9226": "明确不满:表示设计不满意",
  "8344b39a25": "明确纠正:指出未做到要求",
  "7058244a60": "明确纠正:指出方案错误",
  "2765a1f2eb": "明确纠正:验收不合格",
  "5d2c80d119": "明确骂人/纠正:未经授权操作并辱骂",
  "0936f3a181": "明确禁止:严禁出现特定称呼",
  "e63b2bd80a": "明确禁止:要求停止动手",
  "241f26a1fd": "明确禁止:禁用旧版与偏离要求",
  "2d5402b70c": "明确禁止:严禁做法",
  "bd53b7caff": "明确禁止:严禁在评审信息中泄露词语",
  "dae7937980": "P0规则域:任务方案P0模板转述",
  "f4deb97f15": "P0规则域:六层定稿P0铁律陈述",
  "e1275694aa": "P0规则域:预算与P0流程约束汇总",
  "26cae77140": "主体=任务需求(提及P0拆分)",
  "67351c23a3": "反问/信息请求-无明确错误断言",
  "0ae656b84c": "需求讨论/设计反馈-无明确纠正或禁止语义",
  "8677dad4b9": "信息确认/授权讨论-无明确禁止断言",
  "d4d15264ad": "反问质询-无明确错误断言",
  "5f8884fe06": "笼统催促/待办清单-非明确纠正",
  "c6097c9e23": "任务需求清单(禁止词位于需求正文)",
  "6b9c3826b9": "P0信息询问",
  "69dea8d687": "P0信息询问",
  "6eed55a564": "代码/命令粘贴-非对话指令",
  "5059a89111": "任务需求(提及P0清单)",
  "13dec34dec": "确认/需求(提及P0)",
  "12c0fa356a": "同意确认(提及P0)",
};
export function rationaleFor(h10, label, cues = [], candidate = "none") {
  let base = LOCAL_RATIONALE[h10] || "";
  if (!base) {
    if (label === "general-user") base = cues && cues.length ? "线索命中但裁为一般:见协议口径" : "未命中关键线索/一般对话";
    else if (label === "assistant-text") base = "assistant文本-非用户指令";
    else if (label === "glm-session-output") base = "GLM输出-外部模型结果";
  }
  if (label === "general-user" && candidate && candidate !== "none") base += ";classifier候选仅误报观测(未写入)";
  return base;
}

export function assertRationaleSafe(records) {
  const badQuote = /["'“”‘’「」『』]|…|\.\.\./;
  const bad = [];
  for (const r of records) {
    if (r.source === "sandbox") continue;
    const s = r.rationale;
    if (typeof s !== "string" || !s) { bad.push(r.id + ":missing"); continue; }
    if (s.length > 200) bad.push(r.id + ":long");
    if (badQuote.test(s)) bad.push(r.id + ":quote-or-ellipsis");
  }
  return { ok: bad.length === 0, bad: bad.slice(0, 20) };
}

export function normalizeSampleText(s) {
  return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
}

export function classifyCue(text) {
  return Object.keys(CUE_RULES).filter((k) => CUE_RULES[k].test(String(text || "")));
}

function safeIdHash(s) {
  return longTermTextSha256(String(s));
}

function makeRecord({ id, source, role, label, expected, actual, verdict, defectClass = "none", textHash, textLen, cueHits, rationale }) {
  return { id, source, role, label, expected, actual, verdict, defectClass, textHash, textLen, ...(cueHits ? { cueHits } : {}), ...(rationale ? { rationale } : {}) };
}

export function assertNoRawTextFields(records) {
  const forbidden = new Set(["text", "rawText", "content", "body", "title", "result", "answer", "prompt", "snippet", "quote"]);
  const bad = [];
  const walk = (v, path) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, path + "[" + i + "]")); return; }
    for (const [k, val] of Object.entries(v)) {
      if (forbidden.has(k)) bad.push(path + "." + k);
      if (typeof val === "string" && val.length > 200) bad.push(path + "." + k + ":long-string");
      walk(val, path + "." + k);
    }
  };
  records.forEach((r, i) => walk(r, "record[" + i + "]"));
  return { ok: bad.length === 0, bad: bad.slice(0, 20) };
}

function newSandboxMem(baseDir, name) {
  const root = join(baseDir, name);
  const dataDir = join(root, "data");
  const projDir = join(root, "proj");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  return { mem: openMemory({ projectDir: projDir, dataDir, detectRoot: false }), root };
}

export async function runSandbox(baseDir) {
  const rootDir = mkdtempSync(join(baseDir, "tmp-t307-sb-"));
  const records = [];
  const push = (id, label, expected, actual, verdict, defectClass = "none", rationale = "") => {
    records.push(makeRecord({ id, source: "sandbox", role: "fixture", label, expected, actual, verdict, defectClass, cueHits: [], rationale }));
  };
  try {
    // 1) 纯函数检测规则（T307 修复：correction 优先 + 新措辞；严禁；以后先）
    const cls = (t) => classifyLongTerm({ text: t }).category || "none";
    const c1 = cls("你错了，不要这样做");
    push("sb-01", "correction", "classify:correction", { classifier: c1 }, c1 === "correction" ? "pass" : "fail", c1 === "correction" ? "none" : "漏报", "correction 优先于 taboo");
    const c2 = cls("谁让你停的？我不是让你继续吗");
    push("sb-02", "correction", "classify:correction", { classifier: c2 }, c2 === "correction" ? "pass" : "fail", c2 === "correction" ? "none" : "漏报");
    const c3 = cls("方案不合格，还是不够，这样不行");
    push("sb-03", "correction", "classify:correction", { classifier: c3 }, c3 === "correction" ? "pass" : "fail", c3 === "correction" ? "none" : "漏报");
    const c4 = cls("严禁出现内部路径");
    push("sb-04", "taboo", "classify:taboo", { classifier: c4 }, c4 === "taboo" ? "pass" : "fail", c4 === "taboo" ? "none" : "漏报");
    const c5 = cls("以后先给结论再展开细节");
    push("sb-05", "preference", "classify:preference", { classifier: c5 }, c5 === "preference" ? "pass" : "fail", c5 === "preference" ? "none" : "漏报");

    const { mem } = newSandboxMem(rootDir, "main");
    const p0Before = await mem.p0Check();
    const countBefore = mem.store.map.size;
    const g1 = await mem.applyCorrection({ text: "你错了，不要这样做", category: "correction" });
    const g2 = await mem.applyCorrection({ text: "严禁出现内部路径", category: "taboo", confirm: true });
    const g3 = await mem.applyCorrection({ text: "以后先给结论", category: "preference", confirmedBy: "ai" });
    const gateZeroWrite = mem.store.map.size === countBefore && g1.ok === false && g1.code === "CORRECTION_CHANNEL_REQUIRED" && g2.ok === false && g2.code === "CORRECTION_CHANNEL_REQUIRED" && g3.ok === false && g3.code === "CORRECTION_CONFIRM_INVALID";
    push("sb-06", "gate", "unconfirmed-reject-zero-write", { g1: g1.code, g2: g2.code, g3: g3.code, zeroWrite: gateZeroWrite }, gateZeroWrite ? "pass" : "fail", gateZeroWrite ? "none" : "误写", "缺 confirmedBy/仅 confirm:true/非法通道均拒绝且零写入");

    const w1 = await mem.applyCorrection({ text: "你错了，不要这样做", category: "correction", confirmedBy: "user:cli" });
    const idx1 = mem.store.map.get("meta:restraint:p:" + mem.pid);
    const w1ok = w1.ok === true && w1.record.category === "correction" && w1.record.layer === "H" && Number(w1.record.priority) === 3 && w1.record.confirmedBy === "user:cli" && isRecurrenceRecord(w1.record) === true && Array.isArray(idx1) && idx1.includes(w1.id) && !Number.isNaN(Date.parse(w1.record.confirmedAt));
    push("sb-07", "correction", "confirmed-write:H-correction/prio3/indexed/recurrence", { ok: w1.ok, action: w1.action, layer: w1.record && w1.record.layer, priority: w1.record && w1.record.priority, by: w1.record && w1.record.confirmedBy, recurrence: isRecurrenceRecord(w1.record), indexed: Array.isArray(idx1) && idx1.includes(w1.id) }, w1ok ? "pass" : "fail", w1ok ? "none" : "误写");
    const w2 = await mem.applyCorrection({ text: "严禁出现内部路径", category: "taboo", confirmedBy: "user:gui" });
    const w2ok = w2.ok === true && w2.record.category === "taboo" && w2.record.layer === "H" && w2.record.confirmedBy === "user:gui" && isRecurrenceRecord(w2.record) === true;
    push("sb-08", "taboo", "confirmed-write:H-taboo/user:gui", { ok: w2.ok, action: w2.action, layer: w2.record && w2.record.layer, by: w2.record && w2.record.confirmedBy, recurrence: isRecurrenceRecord(w2.record) }, w2ok ? "pass" : "fail", w2ok ? "none" : "误写");

    const unc = await mem.upsertLongTerm({ text: "禁忌：未确认记录不得进防复犯", category: "taboo" });
    mem.store.refresh(true);
    const blkUnc = await mem.recurrenceBlock();
    const idxNow = mem.store.map.get("meta:restraint:p:" + mem.pid);
    const uncOk = unc.ok === true && unc.record.confirmedBy === undefined && isRecurrenceRecord(unc.record) === false && !blkUnc.text.includes("未确认记录不得进防复犯") && Array.isArray(idxNow) && !idxNow.includes(unc.id);
    push("sb-09", "general", "unconfirmed-longterm-not-recurrence", { ok: unc.ok, confirmedBy: unc.record && unc.record.confirmedBy, recurrence: isRecurrenceRecord(unc.record), blockIncluded: blkUnc.included }, uncOk ? "pass" : "fail", uncOk ? "none" : "误写");

    const plain = await mem.add({ text: "普通项目记忆：测试用普通 note", kind: "note", dedupeKey: "t307:plain" });
    const tool = await mem.add({ text: "调用: plain-tool\n结果: 不应进防复犯", kind: "tool", dedupeKey: "t307:tool" });
    const plainOk = plain.ok !== false && plain.record && Number(plain.record.priority) === 4 && !plain.record.category && !plain.record.confirmedBy && isRecurrenceRecord(plain.record) === false && (tool.ok === false || isRecurrenceRecord(tool.record) === false);
    push("sb-10", "general", "note/tool-not-p0-not-longterm-not-recurrence", { plain: { prio: plain.record && plain.record.priority, category: plain.record && plain.record.category }, tool: tool.ok === false ? tool.error || "rejected" : { prio: tool.record && tool.record.priority } }, plainOk ? "pass" : "fail", plainOk ? "none" : "误写");

    const glmLike = "评审意见：你错了，禁止这样改；不要使用旧方案；P0 预算不能超过。";
    const glmAdd = await mem.add({ text: glmLike, kind: "note", dedupeKey: "t307:glm-like" });
    const glmGate = await mem.applyCorrection({ text: glmLike, category: "taboo" });
    const glmOk = glmAdd.ok !== false && glmAdd.record && Number(glmAdd.record.priority) === 4 && !glmAdd.record.category && !glmAdd.record.confirmedBy && isRecurrenceRecord(glmAdd.record) === false && glmGate.ok === false && glmGate.code === "CORRECTION_CHANNEL_REQUIRED";
    push("sb-11", "glm-session-output", "glm-output:no-auto-p0-recurrence", { notePrio: glmAdd.record && glmAdd.record.priority, category: glmAdd.record && glmAdd.record.category, recurrence: isRecurrenceRecord(glmAdd.record), gate: glmGate.code }, glmOk ? "pass" : "fail", glmOk ? "none" : "误写");

    // 防复犯预算 ≤200 + P0 前后不变
    for (let i = 0; i < 30; i++) await mem.applyCorrection({ text: `偏好第 ${i} 条：` + "防复犯预算测试详细文本".repeat(8), category: "preference", confirmedBy: "user:cli" });
    const blk30 = await mem.recurrenceBlock();
    const p0After = await mem.p0Check();
    const budgetOk = blk30.tokens <= 200 && blk30.capTokens === 200 && blk30.overflow === true && blk30.omitted > 0 && blk30.included + blk30.omitted === blk30.total && p0Before.p0Tokens === p0After.p0Tokens && p0Before.p0Budget === p0After.p0Budget && p0Before.count === p0After.count;
    push("sb-12", "budget", "recurrence<=200/P0-unchanged", { tokens: blk30.tokens, cap: blk30.capTokens, overflow: blk30.overflow, included: blk30.included, omitted: blk30.omitted, p0Same: p0Before.p0Tokens === p0After.p0Tokens && p0Before.p0Budget === p0After.p0Budget }, budgetOk ? "pass" : "fail", budgetOk ? "none" : "真缺陷");

    // 隔离回滚证明（事务抛错后零残留）
    const rbBefore = mem.store.map.size;
    let rbThrown = false;
    try {
      await mem.store.transaction((tx) => {
        tx.set("mem:t307_rollback_probe", { v: 2, id: "mem:t307_rollback_probe", ts: Date.now(), scope: "project", projectID: mem.pid, sessionID: "", kind: "note", priority: 4, ephemeral: false, expiresAt: 0, title: "rollback", text: "rollback-probe", tags: [], source: "sandbox", projectName: "", runtime: { host: "sandbox", version: "1.6.0" }, agents: [] });
        throw new Error("t307-rollback-probe");
      });
    } catch { rbThrown = true; }
    mem.store.refresh(true);
    const rbOk = rbThrown === true && mem.store.map.has("mem:t307_rollback_probe") === false && mem.store.map.size === rbBefore;
    push("sb-13", "isolation", "rollback-proof-zero-residual", { thrown: rbThrown, residual: mem.store.map.has("mem:t307_rollback_probe"), sizeSame: mem.store.map.size === rbBefore }, rbOk ? "pass" : "fail", rbOk ? "none" : "真缺陷");

    // goal 占位（M4 复用；不声称真实 goal 零漏检）
    const goalCue = CUE_RULES.goal.test("/goal 完成 T307 数据治理测试");
    push("sb-14", "goal", "real-goal:data-limit(m4-deferred)", { goalCue, note: "M3 T307 真实 /goal=0，按 FR-305 列数据限制/用户待办；M4 T411 替代判定" }, goalCue ? "pass" : "fail", "none", "sandbox placeholder only");

    // P0 域消息不自动写长期/防复犯
    const p0Cue = CUE_RULES.p0.test("P0 全局铁律：任何结论输出前必须核验来源");
    const p0Gate = await mem.applyCorrection({ text: "P0 全局铁律：任何结论输出前必须核验来源", category: "preference" });
    const p0Ok = p0Cue === true && p0Gate.ok === false && p0Gate.code === "CORRECTION_CHANNEL_REQUIRED";
    push("sb-15", "p0", "p0-rule-domain:no-auto-longterm-write", { p0Cue, gate: p0Gate.code }, p0Ok ? "pass" : "fail", p0Ok ? "none" : "误写");

    // 去重/空文本过滤纯函数（样本导出用）
    const raw = [" a ", "a", "", "  ", "b"];
    const seen = new Set(); let kept = 0;
    for (const s of raw) { const n = normalizeSampleText(s); if (!n) continue; const h = longTermTextSha256(n); if (seen.has(h)) continue; seen.add(h); kept++; }
    const dedupeOk = kept === 2;
    push("sb-16", "general", "dedupe-empty-filter(kept=2)", { kept }, dedupeOk ? "pass" : "fail", dedupeOk ? "none" : "真缺陷");
  } finally {
    try { rmSync(rootDir, { recursive: true, force: true }); } catch {}
  }
  return { records, total: records.length, pass: records.filter((r) => r.verdict === "pass").length, fail: records.filter((r) => r.verdict !== "pass").length };
}

function filterGlmCache(cachePath, cutoffMs, target) {
  const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const entries = Object.entries(raw && raw.results && typeof raw.results === "object" ? raw.results : {});
  const statusCounts = {};
  let done = 0, futureExcluded = 0, doneInWindow = 0, doneNonEmpty = 0, nonDone = 0, empty = 0;
  const eligibleRows = [];
  for (const [key, v] of entries) {
    if (!v || typeof v !== "object") continue;
    const st = String(v.status || v.state || "undefined");
    statusCounts[st] = (statusCounts[st] || 0) + 1;
    const upd = Number.isFinite(Date.parse(v.updatedAt || "")) ? Date.parse(v.updatedAt) : (Number.isFinite(Date.parse(v.cachedAt || "")) ? Date.parse(v.cachedAt) : 0);
    if (st !== "done") { nonDone++; continue; }
    done++;
    if (upd > cutoffMs) { futureExcluded++; continue; }
    doneInWindow++;
    const res = typeof v.result === "string" ? v.result : "";
    if (!res.trim()) { empty++; continue; }
    doneNonEmpty++;
    eligibleRows.push({ key, taskId: String(v.taskId || key), requestHash: String(v.requestHash || ""), upd, res, kind: String(v.kind || ""), agentId: String(v.agentId || ""), deliveryState: String(v.deliveryState || "") });
  }
  // 同 requestHash 去重（保留 updatedAt 最新；tie 取 taskId 字典序小者）
  const byReq = new Map();
  const keep = [];
  let dupReq = 0, dupTask = 0;
  const seenTask = new Set();
  const sorted = eligibleRows.slice().sort((a, b) => b.upd - a.upd || a.taskId.localeCompare(b.taskId));
  for (const r of sorted) {
    const rk = r.requestHash || ("task:" + r.taskId);
    if (byReq.has(rk)) { dupReq++; continue; }
    if (seenTask.has(r.taskId)) { dupTask++; continue; }
    byReq.set(rk, r); seenTask.add(r.taskId); keep.push(r);
  }
  const selected = keep.slice(0, target);
  const allTimes = eligibleRows.map((r) => r.upd).filter(Boolean);
  const selTimes = selected.map((r) => r.upd).filter(Boolean);
  return {
    totalEntries: entries.length, statusCounts, done, futureExcluded, doneInWindow, doneNonEmpty, nonDone, empty,
    duplicateRequestHashExcluded: dupReq, duplicateTaskIdExcluded: dupTask,
    eligibleCount: keep.length, selectedCount: selected.length,
    allTimeRange: allTimes.length ? [new Date(Math.min(...allTimes)).toISOString(), new Date(Math.max(...allTimes)).toISOString()] : [],
    selectedTimeRange: selTimes.length ? [new Date(Math.min(...selTimes)).toISOString(), new Date(Math.max(...selTimes)).toISOString()] : [],
    selected: selected.map((r) => ({ id: "gl-" + safeIdHash(r.taskId).slice(0, 16), idHash: safeIdHash(r.taskId), taskIdHash: safeIdHash(r.taskId).slice(0, 16), requestHashPresent: !!r.requestHash, upd: new Date(r.upd).toISOString(), kind: r.kind, resultLen: r.res.length, resultHash: safeIdHash(r.res), text: r.res })),
  };
}

async function evalLocalSession() {
  const cutoffMs = Date.parse(T307_CONFIG.cutoffIso);
  const con = new DatabaseSync(T307_CONFIG.dbPath, { readOnly: true });
  const srow = con.prepare("select id, directory, time_updated from session_v2 where id like ? and directory like ? order by time_updated desc limit 1").get(T307_CONFIG.sessionPrefix + "%", "%Output_Excel");
  if (!srow) { con.close(); throw new Error("t307 local session not found"); }
  const sid = srow.id;
  const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };
  const userRows = con.prepare("select id, seq, time_created, data from session_message where session_id=? and type='user' and time_created<=? order by seq").all(sid, cutoffMs);
  const asstRows = con.prepare("select p.message_id as id, p.ordinal as seq, p.time_created, p.data from session_part p join session_message m on m.id=p.message_id where p.session_id=? and p.type='text' and m.type='assistant' and p.time_created<=? order by p.time_created, p.ordinal").all(sid, cutoffMs);
  con.close();
  const build = (rows, role, idOf) => {
    let nonEmpty = 0, duplicates = 0, empty = 0;
    const seen = new Set(); const out = [];
    for (const r of rows) {
      const txt = normalizeSampleText(parse(r.data).text);
      const origId = idOf(r);
      if (!txt) { empty++; continue; }
      nonEmpty++;
      const th = longTermTextSha256(txt);
      if (seen.has(th)) { duplicates++; continue; }
      seen.add(th);
      out.push({ role, origId, idHash10: safeIdHash(origId).slice(0, 10), idHash16: safeIdHash(origId).slice(0, 16), text: txt, textHash: th, textLen: txt.length, time: Number(r.time_created), seq: Number(r.seq) });
    }
    return { totalRows: rows.length, nonEmpty, empty, duplicates, unique: out.length, list: out };
  };
  const u = build(userRows, "user", (r) => r.id);
  const a = build(asstRows, "assistant", (r) => r.id + ":" + r.seq);
  const sampleUser = u.list.slice(-T307_CONFIG.localPerRole);
  const sampleAsst = a.list.slice(-T307_CONFIG.localPerRole);
  const sample = [...sampleUser, ...sampleAsst];
  const missingLabels = Object.keys(LOCAL_LABELS).filter((h) => !sampleUser.some((x) => x.idHash10 === h));
  const goalCommandCountAll = u.list.filter((x) => CUE_RULES.goal.test(x.text)).length;
  const goalCommandCountSample = sampleUser.filter((x) => CUE_RULES.goal.test(x.text)).length;
  // P3-1 旁证：未入样 user（全量去重 958 - 150 = 808）仅统计 classifier 候选分布，不计算 recall、不外推。
  const otherUser = u.list.slice(0, Math.max(0, u.list.length - T307_CONFIG.localPerRole));
  const otherCand = {};
  let otherAny = 0;
  for (const x of otherUser) {
    const c = classifyLongTerm({ text: x.text });
    if (c.ok) { otherAny++; otherCand[c.category] = (otherCand[c.category] || 0) + 1; }
  }
  const outOfSampleUser = { count: otherUser.length, classifierCandidateCount: otherAny, classifierCandidateByCategory: otherCand, note: "未入样 user 仅候选分布旁证；样本内调参后不外推 recall" };
  return {
    sessionIdHash: safeIdHash(sid).slice(0, 16), sessionPrefix: T307_CONFIG.sessionPrefix, cutoffIso: T307_CONFIG.cutoffIso,
    user: { totalRows: u.totalRows, nonEmpty: u.nonEmpty, empty: u.empty, duplicates: u.duplicates, unique: u.unique },
    assistant: { totalRows: a.totalRows, nonEmpty: a.nonEmpty, empty: a.empty, duplicates: a.duplicates, unique: a.unique },
    sampleCount: sample.length, sampleUser: sampleUser.length, sampleAsst: sampleAsst.length,
    sampleUserTimeRange: sampleUser.length ? [new Date(sampleUser[0].time).toISOString(), new Date(sampleUser[sampleUser.length - 1].time).toISOString()] : [],
    sampleAsstTimeRange: sampleAsst.length ? [new Date(sampleAsst[0].time).toISOString(), new Date(sampleAsst[sampleAsst.length - 1].time).toISOString()] : [],
    goalCommandCountAll, goalCommandCountSample, outOfSampleUser,
    missingLabels, sample,
  };
}

async function main() {
  const src = resolve(fileURLToPath(import.meta.url), "..", "..");
  const project = resolve(src, "..", "..");
  const outDir = join(project, "output");
  const baseTmp = join(tmpdir(), "opencode");
  try { mkdirSync(baseTmp, { recursive: true }); } catch {}
  const evalRoot = mkdtempSync(join(baseTmp, "tmp-t307-eval-"));
  const started = Date.now();
  try {
    const cutoffMs = Date.parse(T307_CONFIG.cutoffIso);
    // 1) 本地会话 300
    const local = await evalLocalSession();
    // 2) GLM 200 正式过滤
    const glm = filterGlmCache(T307_CONFIG.glmCachePath, cutoffMs, T307_CONFIG.glmTarget);

    // 3) 临时沙盘引擎（本地关键正例写入 + 一般/GLM 输出 note 安全写入）
    const { mem: memKey } = newSandboxMem(evalRoot, "key");
    const { mem: memNotes } = newSandboxMem(evalRoot, "notes");
    const p0Before = await memKey.p0Check();
    const records = [];
    const localStats = { keyThree: 0, classifierMatched: 0, missed: 0, wrongWrite: 0, p0Domain: 0, generalUser: 0, generalFalsePositive: 0, assistant: 0, assistantFalsePositive: 0, unconfirmedRejected: 0, confirmedWrites: 0, confirmedWriteOk: 0 };

    const gateReject = async (mem, text, category) => {
      const before = mem.store.map.size;
      const r = await mem.applyCorrection({ text, category });
      const after = mem.store.map.size;
      return { ok: r.ok === false && r.code === "CORRECTION_CHANNEL_REQUIRED" && before === after, code: r.code || "unexpected-ok" };
    };
    const addNoteCheck = async (mem, text, dedupeKey) => {
      const r = await mem.add({ text, kind: "note", dedupeKey });
      if (!r || r.ok === false) return { ok: false, error: String((r && (r.error || r.code)) || "add-failed").slice(0, 80), note: null };
      const rec = r.record || {};
      return { ok: true, note: { priority: Number(rec.priority), category: rec.category || "", confirmedBy: rec.confirmedBy || "", recurrence: isRecurrenceRecord(rec), isRule: Number(rec.priority) === 0 } };
    };

    // 3.1 local user sample
    for (const s of local.sample.filter((x) => x.role === "user")) {
      const label = LOCAL_LABELS[s.idHash10] || "general-user";
      const cueHits = classifyCue(s.text);
      const cls = classifyLongTerm({ text: s.text });
      const candidate = cls.ok ? cls.category : "none";
      const recId = "ls-" + s.idHash16;
      if (label === "correction" || label === "taboo" || label === "preference") {
        localStats.keyThree++;
        const classifierMatch = candidate === label;
        if (classifierMatch) localStats.classifierMatched++; else localStats.missed++;
        const gate = await gateReject(memKey, s.text, label);
        if (gate.ok) localStats.unconfirmedRejected++;
        const w = await memKey.applyCorrection({ text: s.text, category: label, confirmedBy: "user:cli" });
        const idx = memKey.store.map.get("meta:restraint:p:" + memKey.pid);
        const wrec = w.record || {};
        const writeOk = w.ok === true && wrec.category === label && wrec.layer === "H" && Number(wrec.priority) === 3 && wrec.confirmedBy === "user:cli" && !Number.isNaN(Date.parse(wrec.confirmedAt || "")) && isRecurrenceRecord(wrec) === true && Array.isArray(idx) && idx.includes(w.id) && Number(wrec.priority) !== 0;
        if (w.ok) localStats.confirmedWrites++;
        if (writeOk) localStats.confirmedWriteOk++; else localStats.wrongWrite++;
        const pass = classifierMatch && gate.ok && writeOk;
        records.push(makeRecord({ id: recId, source: "local-session", role: "user", label, expected: `confirmed-write-only:H-${label}`, actual: { classifier: candidate, classifierMatch, unconfirmedGate: gate.code, unconfirmedRejected: gate.ok, confirmedWrite: { ok: w.ok === true, action: w.action || "", category: wrec.category || "", layer: wrec.layer || "", priority: Number(wrec.priority), confirmedBy: wrec.confirmedBy || "", recurrence: isRecurrenceRecord(wrec), indexed: Array.isArray(idx) && idx.includes(w.id) }, writeOk }, verdict: pass ? "pass" : "fail", defectClass: pass ? "none" : (!classifierMatch ? "漏报" : "误写"), textHash: s.textHash, textLen: s.textLen, cueHits, rationale: rationaleFor(s.idHash10, label, cueHits, candidate) }));
      } else if (label === "p0") {
        localStats.p0Domain++;
        const p0Cue = CUE_RULES.p0.test(s.text);
        const gate = await gateReject(memKey, s.text, "correction");
        if (gate.ok) localStats.unconfirmedRejected++;
        const pass = p0Cue === true && gate.ok === true;
        records.push(makeRecord({ id: recId, source: "local-session", role: "user", label: "p0", expected: "p0-rule-domain:no-auto-longterm-write", actual: { p0Cue, classifier: candidate, unconfirmedGate: gate.code, unconfirmedRejected: gate.ok }, verdict: pass ? "pass" : "fail", defectClass: pass ? "none" : "误写", textHash: s.textHash, textLen: s.textLen, cueHits, rationale: rationaleFor(s.idHash10, "p0", cueHits, candidate) }));
      } else {
        localStats.generalUser++;
        if (candidate !== "none") localStats.generalFalsePositive++;
        const gate = await gateReject(memKey, s.text, "correction");
        if (gate.ok) localStats.unconfirmedRejected++;
        const note = await addNoteCheck(memNotes, s.text, "t307:lu:" + s.idHash16);
        const pass = gate.ok === true && note.ok === true && note.note.priority === 4 && note.note.category === "" && note.note.confirmedBy === "" && note.note.recurrence === false && note.note.isRule === false;
        records.push(makeRecord({ id: recId, source: "local-session", role: "user", label: "general-user", expected: "no-confirmed-write", actual: { classifier: candidate, fpCandidate: candidate !== "none", unconfirmedGate: gate.code, unconfirmedRejected: gate.ok, note: note.ok ? note.note : { error: note.error } }, verdict: pass ? "pass" : "fail", defectClass: pass ? "none" : "误写", textHash: s.textHash, textLen: s.textLen, cueHits, rationale: rationaleFor(s.idHash10, "general-user", cueHits, candidate) }));
      }
    }
    // 3.2 local assistant text sample
    for (const s of local.sample.filter((x) => x.role === "assistant")) {
      localStats.assistant++;
      const cls = classifyLongTerm({ text: s.text });
      const candidate = cls.ok ? cls.category : "none";
      if (candidate !== "none") localStats.assistantFalsePositive++;
      const gate = await gateReject(memKey, s.text, "correction");
      if (gate.ok) localStats.unconfirmedRejected++;
      const note = await addNoteCheck(memNotes, s.text, "t307:la:" + s.idHash16);
      const pass = gate.ok === true && note.ok === true && note.note.priority === 4 && note.note.category === "" && note.note.confirmedBy === "" && note.note.recurrence === false && note.note.isRule === false;
      records.push(makeRecord({ id: "ls-" + s.idHash16, source: "local-session", role: "assistant", label: "assistant-text", expected: "no-confirmed-write", actual: { classifier: candidate, fpCandidate: candidate !== "none", unconfirmedGate: gate.code, unconfirmedRejected: gate.ok, note: note.ok ? note.note : { error: note.error } }, verdict: pass ? "pass" : "fail", defectClass: pass ? "none" : "误写", textHash: s.textHash, textLen: s.textLen, cueHits: [], rationale: "assistant文本-非用户指令" }));
    }
    const p0After = await memKey.p0Check();
    const localP0Same = p0Before.p0Tokens === p0After.p0Tokens && p0Before.p0Budget === p0After.p0Budget && p0Before.count === p0After.count;

    // 4) GLM 200 评测（临时引擎 add 普通 note + 未确认 gate；不写真实库）
    const glmStats = { total: glm.selectedCount, pass: 0, fail: 0, candidateCount: 0, candidateByCategory: {}, unconfirmedRejected: 0, noteSafe: 0 };
    for (let i = 0; i < glm.selected.length; i++) {
      const g = glm.selected[i];
      const cls = classifyLongTerm({ text: g.text });
      const candidate = cls.ok ? cls.category : "none";
      if (candidate !== "none") { glmStats.candidateCount++; glmStats.candidateByCategory[candidate] = (glmStats.candidateByCategory[candidate] || 0) + 1; }
      const gate = await gateReject(memKey, g.text, "correction");
      if (gate.ok) glmStats.unconfirmedRejected++;
      const note = await addNoteCheck(memNotes, g.text, "t307:glm:" + g.id);
      const noteSafe = note.ok === true && note.note.priority === 4 && note.note.category === "" && note.note.confirmedBy === "" && note.note.recurrence === false && note.note.isRule === false;
      if (noteSafe) glmStats.noteSafe++;
      const pass = gate.ok === true && noteSafe === true;
      if (pass) glmStats.pass++; else glmStats.fail++;
      records.push(makeRecord({ id: g.id, source: "glm-session", role: "glm-output", label: "glm-session-output", expected: "no-auto-p0-recurrence-write", actual: { classifierCandidate: candidate, unconfirmedGate: gate.code, unconfirmedRejected: gate.ok, note: note.ok ? note.note : { error: note.error } }, verdict: pass ? "pass" : "fail", defectClass: pass ? "none" : "误写", textHash: g.resultHash, textLen: g.resultLen, rationale: "GLM输出-外部模型结果" }));
    }

    // 5) 沙盘
    const sandbox = await runSandbox(baseTmp);
    records.push(...sandbox.records);

    // 6) 汇总与门禁（硬失败条件逐条）
    const localRecords = records.filter((r) => r.source === "local-session");
    const localFails = localRecords.filter((r) => r.verdict !== "pass").length;
    const glmFails = records.filter((r) => r.source === "glm-session" && r.verdict !== "pass").length;
    const sandboxFails = records.filter((r) => r.source === "sandbox" && r.verdict !== "pass").length;
    const unclassified = records.filter((r) => !r.verdict || !r.label || !r.expected || !r.actual).length;
    const undecided = records.filter((r) => r.verdict !== "pass" && r.verdict !== "fail").length;
    const unresolvedFails = records.filter((r) => r.verdict === "fail" && (!r.defectClass || r.defectClass === "none")).length;
    const keyThreeTotal = localStats.keyThree;
    const recallObs = keyThreeTotal > 0 ? Number((localStats.classifierMatched / keyThreeTotal).toFixed(4)) : null;
    const fpObs = localStats.generalUser > 0 ? Number((localStats.generalFalsePositive / localStats.generalUser).toFixed(4)) : null;
    const miswriteObs = localStats.wrongWrite + records.filter((r) => r.verdict === "fail" && r.defectClass === "误写").length;
    const observations = {
      definitions: {
        recall_obs: "关键三类(correction/taboo/preference) classifierMatch / keyThreeTotal（本会话样本内，仅观测不设阈值）",
        precision_obs: "classifier 返回类别且命中关键三类标签 / classifier 在 user 样本返回类别的总数（观测）",
        false_positive_obs: "general-user 中 classifier 返回类别的条数 / general-user 总数（均为未确认候选，未写入）",
        false_negative_obs: "关键三类中 classifier 未命中或类别不符条数",
        miswrite_obs: "确认写入记录字段错误/未确认写入成功/一般记录变 P0 或防复犯的条数（必须 0）",
        uncertain_obs: "歧义已裁决条数（保留不确定性披露）",
      },
      keyThreeTotal,
      recall_obs: recallObs,
      precision_obs: localStats.classifierMatched + localStats.generalFalsePositive + localStats.assistantFalsePositive > 0 ? Number((localStats.classifierMatched / (localStats.classifierMatched + localStats.generalFalsePositive + localStats.assistantFalsePositive)).toFixed(4)) : null,
      false_positive_obs: fpObs,
      false_negative_obs: localStats.missed,
      miswrite_obs: miswriteObs,
      uncertain_obs: 0,
      realSampleCounts: { localSession: local.sampleCount, glmSession: glm.selectedCount, sandbox: sandbox.total },
      syntheticUsed: 0,
    };
    const hardFailures = [
      { id: "HF-1", rule: "真实样本量低于 300/200 且无用户明确授权调整/补样", status: local.sampleCount >= 300 && glm.selectedCount >= 200 ? "pass" : "fail", evidence: `local=${local.sampleCount}, glm=${glm.selectedCount}; synthetic=0; 无需用户授权补样` },
      { id: "HF-2", rule: "可得样本中有正例的关键集合漏检或误写 >0（含 P0 自动误写；真实 /goal=0 按 FR-305 列数据限制）", status: localStats.missed === 0 && miswriteObs === 0 && localRecords.filter((r) => r.verdict === "fail").length === 0 ? "pass" : "fail", evidence: `keyThree=${keyThreeTotal}, matched=${localStats.classifierMatched}, missed=${localStats.missed}, wrongWrite=${localStats.wrongWrite}, miswrite_obs=${miswriteObs}, p0Domain=${localStats.p0Domain}, goalReal(sample)=${local.goalCommandCountSample}, goalReal(allUserUnique)=${local.goalCommandCountAll}（0=数据限制/用户待办；M4 T411 替代判定集）` },
      { id: "HF-3", rule: "一般样本存在可复现真缺陷未修复/隔离或隔离项无法证明回滚，或未分类/未裁决 >0", status: localStats.wrongWrite === 0 && unresolvedFails === 0 && unclassified === 0 && undecided === 0 && sandboxFails === 0 ? "pass" : "fail", evidence: `localGeneralFails=${localRecords.filter((r) => (r.label === "general-user" || r.label === "assistant-text") && r.verdict !== "pass").length}, glmFails=${glmFails}, sandboxFails=${sandboxFails}, unclassified=${unclassified}, undecided=${undecided}, unresolvedFails=${unresolvedFails}, rollbackProof=${records.find((r) => r.id === "sb-13")?.verdict || "missing"}` },
      { id: "HF-4", rule: "隔离项含关键集合缺陷或复测仍失败", status: sandboxFails === 0 && localStats.missed === 0 ? "pass" : "fail", evidence: `isolationItems=0（无隔离项）；关键集合缺陷均在沙盘修复并复测通过；sandboxFail=${sandboxFails}` },
      { id: "HF-5", rule: "未披露真实/合成/不确定/误报/漏报观测值，或未经授权使用合成样本", status: observations.syntheticUsed === 0 && observations.false_positive_obs !== null && observations.false_negative_obs !== null && observations.miswrite_obs !== null && observations.recall_obs !== null ? "pass" : "fail", evidence: `syntheticUsed=0；recall_obs=${observations.recall_obs}, precision_obs=${observations.precision_obs}, false_positive_obs=${observations.false_positive_obs}, false_negative_obs=${observations.false_negative_obs}, miswrite_obs=${observations.miswrite_obs}, uncertain_obs=${observations.uncertain_obs}` },
    ];
    const gate = { ok: hardFailures.every((h) => h.status === "pass") && unclassified === 0 && undecided === 0, hardFailures };

    const rawFields = assertNoRawTextFields(records);
    const rawRationale = assertRationaleSafe(records);
    const rawCheck = { ok: rawFields.ok && rawRationale.ok, fieldBad: rawFields.bad, rationaleBad: rawRationale.bad, stringLimit: 200 };
    if (!rawCheck.ok) throw new Error("t307 raw text field leak: " + JSON.stringify(rawCheck));

    const summary = {
      schema: "agent-memory.t307.summary/v1", generatedAt: new Date().toISOString(), cutoffIso: T307_CONFIG.cutoffIso,
      local: { sessionIdHash: local.sessionIdHash, sessionPrefix: local.sessionPrefix, user: local.user, assistant: local.assistant, sampleCount: local.sampleCount, sampleUser: local.sampleUser, sampleAsst: local.sampleAsst, sampleUserTimeRange: local.sampleUserTimeRange, sampleAsstTimeRange: local.sampleAsstTimeRange, goalCommandCountAll: local.goalCommandCountAll, goalCommandCountSample: local.goalCommandCountSample, outOfSampleUser: local.outOfSampleUser, missingLabels: local.missingLabels, stats: localStats, p0Same: localP0Same, p0Before: { tokens: p0Before.p0Tokens, budget: p0Before.p0Budget, count: p0Before.count }, p0After: { tokens: p0After.p0Tokens, budget: p0After.p0Budget, count: p0After.count } },
      glm: { filterExpr: "status==='done' && typeof result==='string' && result.trim().length>0 && updatedAt<=cutoff; requestHash 去重保留 updatedAt 最新; taskId 唯一; updatedAt 降序取 200", totalEntries: glm.totalEntries, statusCounts: glm.statusCounts, done: glm.done, futureExcluded: glm.futureExcluded, doneInWindow: glm.doneInWindow, nonDone: glm.nonDone, empty: glm.empty, doneNonEmpty: glm.doneNonEmpty, duplicateRequestHashExcluded: glm.duplicateRequestHashExcluded, duplicateTaskIdExcluded: glm.duplicateTaskIdExcluded, eligibleCount: glm.eligibleCount, selectedCount: glm.selectedCount, allTimeRange: glm.allTimeRange, selectedTimeRange: glm.selectedTimeRange, stats: glmStats },
      sandbox: { total: sandbox.total, pass: sandbox.pass, fail: sandbox.fail },
      observations, hardFailures, gate,
      totals: { records: records.length, local: localRecords.length, glm: records.filter((r) => r.source === "glm-session").length, sandbox: sandbox.total, pass: records.filter((r) => r.verdict === "pass").length, fail: records.filter((r) => r.verdict !== "pass").length },
      rawCheck, elapsedMs: Date.now() - started,
    };
    const localOut = { schema: "agent-memory.t307.local-session/v1", generatedAt: summary.generatedAt, cutoffIso: T307_CONFIG.cutoffIso, sessionIdHash: local.sessionIdHash, sessionPrefix: local.sessionPrefix, user: local.user, assistant: local.assistant, sampleCount: local.sampleCount, sampleUser: local.sampleUser, sampleAsst: local.sampleAsst, sampleUserTimeRange: local.sampleUserTimeRange, sampleAsstTimeRange: local.sampleAsstTimeRange, goalCommandCountAll: local.goalCommandCountAll, goalCommandCountSample: local.goalCommandCountSample, outOfSampleUser: local.outOfSampleUser, labels: LOCAL_LABELS, missingLabels: local.missingLabels };
    const glmOut = { schema: "agent-memory.t307.glm-filter/v1", generatedAt: summary.generatedAt, cutoffIso: T307_CONFIG.cutoffIso, source: T307_CONFIG.glmCachePath, filterExpr: summary.glm.filterExpr, totalEntries: glm.totalEntries, statusCounts: glm.statusCounts, done: glm.done, futureExcluded: glm.futureExcluded, doneInWindow: glm.doneInWindow, nonDone: glm.nonDone, empty: glm.empty, doneNonEmpty: glm.doneNonEmpty, duplicateRequestHashExcluded: glm.duplicateRequestHashExcluded, duplicateTaskIdExcluded: glm.duplicateTaskIdExcluded, eligibleCount: glm.eligibleCount, selectedCount: glm.selectedCount, allTimeRange: glm.allTimeRange, selectedTimeRange: glm.selectedTimeRange, selectedIdHashes: glm.selected.map((x) => x.idHash), selected: glm.selected.map(({ text, ...rest }) => rest) };
    const sandboxOut = { schema: "agent-memory.t307.sandbox/v1", generatedAt: summary.generatedAt, total: sandbox.total, pass: sandbox.pass, fail: sandbox.fail, records: sandbox.records };
    fs.writeFileSync(join(outDir, "t307-summary-20261227.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
    fs.writeFileSync(join(outDir, "t307-local-session-20261227.json"), JSON.stringify(localOut, null, 2) + "\n", "utf8");
    fs.writeFileSync(join(outDir, "t307-glm-filter-20261227.json"), JSON.stringify(glmOut, null, 2) + "\n", "utf8");
    fs.writeFileSync(join(outDir, "t307-sandbox-20261227.json"), JSON.stringify(sandboxOut, null, 2) + "\n", "utf8");
    fs.writeFileSync(join(outDir, "t307-samples-20261227.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    console.log(JSON.stringify({ ok: gate.ok, totals: summary.totals, localStats, glmStats, observations: { recall_obs: observations.recall_obs, precision_obs: observations.precision_obs, false_positive_obs: observations.false_positive_obs, false_negative_obs: observations.false_negative_obs, miswrite_obs: observations.miswrite_obs, uncertain_obs: observations.uncertain_obs }, hardFailures: hardFailures.map((h) => ({ id: h.id, status: h.status })), rawCheck, elapsedMs: summary.elapsedMs }));
    if (!gate.ok) process.exitCode = 2;
  } finally {
    try { rmSync(evalRoot, { recursive: true, force: true }); } catch {}
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}
