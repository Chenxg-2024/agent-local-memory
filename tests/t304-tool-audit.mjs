// Author: Ansel · Chen
// T304：工具流水默认隔离 + 最小审计 30 天 TTL（含旧自动摘要过期）+ 关闭审计停写 + GUI 列表/搜索行为。
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { createDispatcher } from "../engine/mcp-core.mjs";
import {
  isToolLogRecord, isLegacyToolSummary, toolLogExpiresAt, toolLogExpired, applyToolLogDefaults,
  formatToolLogText, TOOL_LOG_TAG, toolLogTtlDays, toolLogTtlDays as ttlOf,
} from "../engine/tool-log-policy.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 86400000;
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 260) : "")); if (!ok) fail++; };

// 1) 策略纯函数：旧自动摘要识别 / TTL 兼容 / 默认隔离
const legacyOld = { kind: "tool", text: "调用: old\n结果: y", ts: 1000 };
check("isLegacyToolSummary：无 layer/tag 的旧式“调用:…\\n结果:…”自动摘要识别；显式层 M/plainTool/已隔离/非自动摘要/非 tool 不误判",
  isLegacyToolSummary(legacyOld) === true &&
  isLegacyToolSummary({ kind: "tool", layer: "A", text: "调用: x\n结果: y" }) === false &&
  isLegacyToolSummary({ kind: "tool", layer: "M", text: "调用: x\n结果: y" }) === false &&
  isLegacyToolSummary({ kind: "tool", plainTool: true, text: "调用: x\n结果: y" }) === false &&
  isLegacyToolSummary({ kind: "tool", tags: [TOOL_LOG_TAG], text: "调用: x\n结果: y" }) === false &&
  isLegacyToolSummary({ kind: "tool", text: "调用: x" }) === false &&
  isLegacyToolSummary({ kind: "note", text: "调用: x\n结果: y" }) === false &&
  isToolLogRecord(legacyOld) === true &&
  isToolLogRecord({ kind: "tool", layer: "M", tags: [], text: "普通工具备忘" }) === false &&
  isToolLogRecord({ kind: "tool", layer: "M", tags: [], text: "调用: x\n结果: y" }) === false &&
  isToolLogRecord({ kind: "tool", plainTool: true, tags: [], text: "调用: x\n结果: y" }) === false,
  JSON.stringify({ legacy: isLegacyToolSummary(legacyOld) }));
const nowT = Date.now();
const opts30 = { toolLogTtlDays: 30 };
check("toolLogExpiresAt/toolLogExpired：显式 expiresAt 优先；缺省 ts+TTL（默认 30，clamp 1–90）；旧自动摘要到期可判定",
  toolLogExpiresAt({ kind: "tool", layer: "A", ts: nowT, expiresAt: nowT + 5 * DAY }, opts30) === nowT + 5 * DAY &&
  toolLogExpiresAt({ kind: "tool", layer: "A", ts: nowT - 31 * DAY }, opts30) === nowT - DAY &&
  toolLogExpired({ kind: "tool", layer: "A", ts: nowT - 31 * DAY }, opts30, nowT) === true &&
  toolLogExpired({ kind: "tool", layer: "A", ts: nowT - 29 * DAY }, opts30, nowT) === false &&
  toolLogExpired(legacyOld, opts30, 1000 + 30 * DAY + 1) === true &&
  toolLogExpired(legacyOld, opts30, 1000 + 29 * DAY) === false &&
  toolLogExpired({ kind: "note", ts: 1, expiresAt: 1 }, opts30, nowT) === false &&
  ttlOf({}) === 30 && ttlOf({ toolLogTtlDays: 0 }) === 1 && ttlOf({ toolLogTtlDays: 500 }) === 90,
  JSON.stringify({ ttl: toolLogTtlDays(opts30) }));
const tdNew = applyToolLogDefaults({ kind: "tool", input: {}, tags: [], ts: nowT, opts: opts30 });
const tdPlain = applyToolLogDefaults({ kind: "tool", input: { layer: "M" }, tags: [], ts: nowT, opts: opts30 });
const tdFalse = applyToolLogDefaults({ kind: "tool", input: { toolLog: false }, tags: [], ts: nowT, opts: opts30 });
const tdOff = applyToolLogDefaults({ kind: "tool", input: {}, tags: [], ts: nowT, opts: { toolLogEnabled: false } });
const tdNote = applyToolLogDefaults({ kind: "note", input: {}, tags: ["x"], ts: nowT, opts: opts30 });
const tdForced = applyToolLogDefaults({ kind: "tool", input: { layer: "M", toolLog: true }, tags: [], ts: nowT, opts: opts30 });
check("applyToolLogDefaults：新 kind=tool 默认 A 层+tool-log+ephemeral+TTL；显式 layer=M/toolLog:false 兼容普通并落 plainTool；layer=M+toolLog:true 强制审计；关闭审计 blocked",
  tdNew.layer === "A" && tdNew.tags.includes(TOOL_LOG_TAG) && tdNew.ephemeral === true && tdNew.expiresAt === nowT + 30 * DAY && !tdNew.blocked && tdNew.plainTool === false &&
  tdPlain.layer === "M" && !tdPlain.tags.includes(TOOL_LOG_TAG) && tdPlain.ephemeral === false && !tdPlain.blocked && tdPlain.plainTool === true &&
  tdFalse.layer === "" && !tdFalse.tags.includes(TOOL_LOG_TAG) && !tdFalse.blocked && tdFalse.plainTool === true &&
  tdOff.blocked === true && tdOff.code === "tool-log-disabled" &&
  tdForced.layer === "A" && tdForced.tags.includes(TOOL_LOG_TAG) && tdForced.ephemeral === true && tdForced.plainTool === false &&
  tdNote.layer === "" && tdNote.tags.join(",") === "x" && tdNote.ephemeral === false && tdNote.plainTool === false,
  JSON.stringify({ new: tdNew, plain: tdPlain, forced: tdForced, off: tdOff }));

// 2) 引擎沙盘：新写入隔离 / 旧库兼容 / TTL 过期 / gc / 关闭审计 / 既有审计仍可检索
const tmp = mkdtempSync(join(tmpdir(), "t304-engine-"));
try {
  const dataDir = join(tmp, "data"), projDir = join(tmp, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
  const now = Date.now();
  const pid = mem.pid;
  const newT = await mem.add({ text: "调用: {\"command\":\"echo new\"}\n结果: ok", title: "shell · completed", kind: "tool", dedupeKey: "t304:new1" });
  const newRec = newT.record || newT;
  const plainT = await mem.add({ text: "显式旧式普通工具备忘", title: "plain tool", kind: "tool", layer: "M", toolLog: false, dedupeKey: "t304:plain1" });
  const plainRec = plainT.record || plainT;
  const noteN = await mem.add({ text: "T304 普通项目记忆：渠道口径只按线上统计。", title: "普通记忆T304", kind: "note", dedupeKey: "t304:note1" });
  check("引擎新写入默认隔离：无 layer/tags/expiresAt 的 kind=tool → A 层+tool-log+ephemeral+expiresAt(30d)；显式 layer=M/toolLog:false 普通可见",
    newRec.layer === "A" && Array.isArray(newRec.tags) && newRec.tags.includes(TOOL_LOG_TAG) && newRec.ephemeral === true && Number(newRec.expiresAt) > now + 29 * DAY &&
    plainRec.layer === "M" && !isToolLogRecord(plainRec) && !!noteN,
    JSON.stringify({ layer: newRec.layer, expiresInDays: Number(((newRec.expiresAt - now) / DAY).toFixed(2)) }));

  // 模拟旧库：直接写入（tx）旧自动摘要（过期/未过期）与旧普通 tool，并放进普通 recent 窗口（旧版本行为）
  const recentKey = "meta:recent:p:" + pid;
  const countKey = "meta:count:p:" + pid;
  await mem.store.transaction((tx) => {
    tx.set("mem:legacy-tool-old", { v: 2, id: "mem:legacy-tool-old", ts: now - 31 * DAY, scope: "project", projectID: pid, sessionID: "", kind: "tool", priority: 4, ephemeral: false, expiresAt: 0, title: "old tool", text: "调用: old\n结果: old-out", tags: [], source: "opencode", projectName: "", runtime: { host: "opencode", version: "1.6.0" }, agents: [] });
    tx.set("mem:legacy-tool-new", { v: 2, id: "mem:legacy-tool-new", ts: now - 1 * DAY, scope: "project", projectID: pid, sessionID: "", kind: "tool", priority: 4, ephemeral: false, expiresAt: 0, title: "new legacy tool", text: "调用: newlegacy\n结果: ok", tags: [], source: "opencode", projectName: "", runtime: { host: "opencode", version: "1.6.0" }, agents: [] });
    tx.set("mem:legacy-plain-tool", { v: 2, id: "mem:legacy-plain-tool", ts: now - 40 * DAY, scope: "project", projectID: pid, sessionID: "", kind: "tool", priority: 4, ephemeral: false, expiresAt: 0, title: "legacy plain tool", text: "旧式普通工具备忘（非自动摘要）", tags: [], source: "opencode", projectName: "", runtime: { host: "opencode", version: "1.6.0" }, agents: [] });
    const prev = tx.get(recentKey);
    const arr = Array.isArray(prev) ? prev.slice() : [];
    for (const id of ["mem:legacy-tool-old", "mem:legacy-tool-new", "mem:legacy-plain-tool"]) if (!arr.includes(id)) arr.push(id);
    tx.set(recentKey, arr);
    tx.set(countKey, Number(tx.get(countKey) || 0) + 1);
  });
  const listDef = await mem.list({ scope: "all", limit: 100 });
  const listInc = await mem.list({ scope: "all", limit: 100, includeToolLog: true });
  const idsDef = listDef.items.map((x) => x.id), idsInc = listInc.items.map((x) => x.id);
  check("旧自动摘要默认隔离（不在默认 list）/ 显式 includeToolLog 可检索且未过期可见；旧自动摘要过期按 ts+30d 隐藏；旧式普通 tool 读取兼容默认可见",
    !idsDef.includes("mem:legacy-tool-old") && !idsDef.includes("mem:legacy-tool-new") && !idsDef.includes(newRec.id) && idsDef.includes("mem:legacy-plain-tool") && idsDef.includes(plainRec.id) &&
    idsInc.includes("mem:legacy-tool-new") && !idsInc.includes("mem:legacy-tool-old") && idsInc.includes(newRec.id) && idsInc.includes("mem:legacy-plain-tool") && idsInc.includes(plainRec.id),
    JSON.stringify({ def: idsDef, inc: idsInc }));
  const sDef = await mem.search("old-out", { scope: "all" });
  const sInc = await mem.search("newlegacy", { scope: "all", includeToolLog: true });
  const sPlain = await mem.search("旧式普通工具备忘", { scope: "all" });
  const sKind = await mem.search("echo new", { scope: "all", kind: "tool" });
  check("搜索：默认不含旧自动摘要/新 tool-log；includeToolLog/kind=tool 命中未过期；旧式普通 tool 默认可搜",
    !sDef.hits.some((h) => h.record.id === "mem:legacy-tool-old") && sInc.hits.some((h) => h.record.id === "mem:legacy-tool-new") && sPlain.hits.some((h) => h.record.id === "mem:legacy-plain-tool") && sKind.hits.some((h) => h.record.id === newRec.id),
    JSON.stringify({ def: sDef.hits.length, inc: sInc.hits.length, plain: sPlain.hits.length, kind: sKind.hits.length }));
  const st = await mem.stats();
  check("stats 默认排除 tool-log（可见 3=普通 note1+显式普通工具 2；A 层计数 0；M 层 3=note 默认 M+普通工具 2；tool-log 记录不计入）", st.visible === 3 && st.kinds && st.kinds.note === 1 && st.kinds.tool === 2 && Number(st.layers.A) === 0 && Number(st.layers.M) === 3, JSON.stringify({ visible: st.visible, kinds: st.kinds, A: st.layers && st.layers.A, M: st.layers && st.layers.M }));
  // P3-3：非 tool 字段归一化与旧逻辑等价（字符串型 expiresAt 丢弃为 0；tags/ephemeral/expiresAt 显式值保留）
  const normStr = await mem.add({ text: "T304 非 tool 字段归一化：字符串 expiresAt", kind: "note", tags: ["a"], ephemeral: false, expiresAt: "123", dedupeKey: "t304:norm1" });
  const normStrRec = normStr.record || normStr;
  const normEph = await mem.add({ text: "T304 非 tool 字段归一化：显式 ephemeral 保留", kind: "note", tags: ["b"], ephemeral: true, expiresAt: now + 5 * DAY, dedupeKey: "t304:norm2" });
  const normEphRec = normEph.record || normEph;
  check("P3-3 非 tool 归一化等价：字符串 expiresAt→0、tags 保留、ephemeral=false；显式 ephemeral/expiresAt 保留", normStrRec.expiresAt === 0 && normStrRec.ephemeral === false && normStrRec.tags.join(",") === "a" && normEphRec.ephemeral === true && normEphRec.expiresAt === now + 5 * DAY && normEphRec.tags.join(",") === "b", JSON.stringify({ str: { e: normStrRec.expiresAt, ep: normStrRec.ephemeral, tags: normStrRec.tags }, eph: { e: normEphRec.expiresAt, ep: normEphRec.ephemeral } }));
  const gc1 = await mem.gc({});
  const afterGc1 = await mem.list({ scope: "all", limit: 100, includeToolLog: true });
  const idsG1 = afterGc1.items.map((x) => x.id);
  check("gc：按 ts+TTL 清理过期旧自动摘要（无 expiresAt/ephemeral）；保留未过期旧自动摘要、新 tool-log、旧式普通 tool 与普通记忆",
    gc1.expired >= 1 && !mem.store.map.has("mem:legacy-tool-old") && mem.store.map.has("mem:legacy-tool-new") && mem.store.map.has(newRec.id) && mem.store.map.has("mem:legacy-plain-tool") && mem.store.map.has("mem:legacy-plain-tool") && idsG1.includes("mem:legacy-tool-new") && !idsG1.includes("mem:legacy-tool-old") && idsG1.includes("mem:legacy-plain-tool"),
    JSON.stringify({ expired: gc1.expired, leftHasNew: mem.store.map.has("mem:legacy-tool-new"), hasOld: mem.store.map.has("mem:legacy-tool-old") }));

  // 关闭审计：新工具流水停写；既有审计仍可检索；gc 仍清过期 tool-log 且不清普通记忆；显式普通工具记录可写；重新开启恢复
  const exp2 = await mem.add({ text: "调用: will-expire\n结果: x", kind: "tool", dedupeKey: "t304:exp2" });
  const exp2Rec = exp2.record || exp2;
  await mem.config({ apply: { toolLogEnabled: false } });
  const offAdd = await mem.add({ text: "调用: off\n结果: x", kind: "tool", dedupeKey: "t304:off1" });
  const offPlain = await mem.add({ text: "关闭审计后显式普通工具记录可写", kind: "tool", layer: "M", toolLog: false, dedupeKey: "t304:offplain" });
  const listAudit = await mem.list({ scope: "all", limit: 100, includeToolLog: true });
  const idsAudit = listAudit.items.map((x) => x.id);
  check("关闭审计：新工具流水 add 被拒（tool-log-disabled）不写入；显式普通工具记录可写；既有审计仍可检索（含未过期 tool-log）",
    offAdd && offAdd.ok === false && offAdd.code === "tool-log-disabled" && !mem.store.map.has("mem:t304_off1") &&
    !!(offPlain && (offPlain.record || offPlain).id) && idsAudit.includes(newRec.id) && idsAudit.includes("mem:legacy-tool-new") && idsAudit.includes(exp2Rec.id),
    JSON.stringify({ offAdd: offAdd && { ok: offAdd.ok, code: offAdd.code }, hasOff: mem.store.map.has("mem:t304_off1"), hasNew: idsAudit.includes(newRec.id) }));
  // 让 exp2 过期，再 gc：仍清理过期 tool-log，未过期 tool-log 与普通记忆保留
  await mem.store.transaction((tx) => { const r = tx.get(exp2Rec.id); if (r) tx.set(exp2Rec.id, { ...r, expiresAt: Date.now() - 1000 }); });
  const gc2 = await mem.gc({});
  check("关闭审计下 gc：过期 tool-log 仍按 TTL 清理；未过期 tool-log、普通记忆、旧式普通 tool 保留；普通可见计数不因关闭清空",
    gc2.expired >= 1 && !mem.store.map.has(exp2Rec.id) && mem.store.map.has(newRec.id) && mem.store.map.has("mem:legacy-tool-new") && mem.store.map.has("mem:legacy-plain-tool") && mem.store.map.has(noteN.record ? noteN.record.id : noteN.id),
    JSON.stringify({ expired: gc2.expired, hasNew: mem.store.map.has(newRec.id), hasNote: mem.store.map.has(noteN.record ? noteN.record.id : noteN.id) }));
  await mem.config({ apply: { toolLogEnabled: true } });
  const onAdd = await mem.add({ text: "调用: on-again\n结果: ok", kind: "tool", dedupeKey: "t304:on1" });
  const onRec = onAdd && (onAdd.record || onAdd);
  check("重新开启审计后可写入新 tool-log（A 层+tool-log+TTL）", !!onRec && onRec.layer === "A" && onRec.tags.includes(TOOL_LOG_TAG) && onRec.ephemeral === true && Number(onRec.expiresAt) > Date.now(), JSON.stringify({ layer: onRec && onRec.layer }));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 2b) P1-1：显式普通工具记录（layer=M 或 toolLog:false）即使文本为旧式自动摘要格式也不被判为 tool-log/不被 gc 误删
const p11Base = mkdtempSync(join(tmpdir(), "t304-p11-"));
try {
  const dataDir = join(p11Base, "data"), projDir = join(p11Base, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
  const now = Date.now();
  const p1 = await mem.add({ text: "调用: {\"cmd\":\"old-format-1\"}\n结果: plain-1", title: "plain-M", kind: "tool", layer: "M", toolLog: false, ts: now - 40 * DAY, dedupeKey: "p11:layer_m" });
  const p2 = await mem.add({ text: "调用: {\"cmd\":\"old-format-2\"}\n结果: plain-2", title: "plain-flag", kind: "tool", toolLog: false, ts: now - 40 * DAY, dedupeKey: "p11:flag" });
  const p3 = await mem.add({ text: "调用: {\"cmd\":\"forced-audit\"}\n结果: audit", title: "forced-audit", kind: "tool", layer: "M", toolLog: true, ts: now, dedupeKey: "p11:audit" });
  const r1 = p1.record || p1, r2 = p2.record || p2, r3 = p3.record || p3;
  const listP = await mem.list({ scope: "all", limit: 100 });
  const listPInc = await mem.list({ scope: "all", limit: 100, includeToolLog: true });
  const idsP = listP.items.map((x) => x.id), idsPInc = listPInc.items.map((x) => x.id);
  check("P1-1 显式普通工具记录（layer=M / toolLog:false，文本旧式自动摘要格式）：plainTool 落盘、不判 legacy/tool-log、默认可见；layer=M+toolLog:true 强制审计默认不可见/includeToolLog 可见",
    r1.plainTool === true && r2.plainTool === true && !isLegacyToolSummary(r1) && !isLegacyToolSummary(r2) && !isToolLogRecord(r1) && !isToolLogRecord(r2) &&
    r3.layer === "A" && isToolLogRecord(r3) && idsP.includes(r1.id) && idsP.includes(r2.id) && !idsP.includes(r3.id) && idsPInc.includes(r3.id),
    JSON.stringify({ r1: { layer: r1.layer, plain: r1.plainTool, tool: isToolLogRecord(r1) }, r2: { plain: r2.plainTool, tool: isToolLogRecord(r2) }, r3: { layer: r3.layer, tool: isToolLogRecord(r3) }, idsP }));
  const sP = await mem.search("old-format-1", { scope: "all" });
  check("P1-1 搜索：显式普通工具记录默认可搜（不被旧格式误隔离）", sP.hits.some((h) => h.record.id === r1.id), JSON.stringify({ hits: sP.hits.map((h) => h.record.id) }));
  const gcP = await mem.gc({});
  mem.store.refresh(true);
  check("P1-1 gc：ts 40 天前的显式普通工具记录（即使文本旧式格式）不被审计 TTL 清理；未过期审计流水保留", gcP.expired === 0 && mem.store.map.has(r1.id) && mem.store.map.has(r2.id) && mem.store.map.has(r3.id), JSON.stringify({ expired: gcP.expired, has1: mem.store.map.has(r1.id), has2: mem.store.map.has(r2.id), has3: mem.store.map.has(r3.id) }));
} finally {
  try { rmSync(p11Base, { recursive: true, force: true }); } catch {}
}

// 2c) P2-2：includeToolLog map 兜底扫描按域过滤（多项目不混入跨项目 tool-log）
const mpBase = mkdtempSync(join(tmpdir(), "t304-multiproj-"));
try {
  const dataDir = join(mpBase, "data"), projA = join(mpBase, "projA"), projB = join(mpBase, "projB");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projA, { recursive: true }); mkdirSync(projB, { recursive: true });
  const memA = openMemory({ projectDir: projA, dataDir, detectRoot: false });
  const memB = openMemory({ projectDir: projB, dataDir, detectRoot: false });
  const aT = await memA.add({ text: "调用: {\"cmd\":\"alpha-tool\"}\n结果: a-ok", kind: "tool", dedupeKey: "mp:a" });
  const bT = await memB.add({ text: "调用: {\"cmd\":\"beta-tool\"}\n结果: b-ok", kind: "tool", dedupeKey: "mp:b" });
  const aN = await memA.add({ text: "A 项目普通记忆（多项目隔离测试）", kind: "note", dedupeKey: "mp:an" });
  const aTId = (aT.record || aT).id, bTId = (bT.record || bT).id;
  memA.store.refresh(true); memB.store.refresh(true);
  const lA = await memA.list({ scope: "all", limit: 100, includeToolLog: true });
  const lAp = await memA.list({ scope: "project", limit: 100, includeToolLog: true });
  const lB = await memB.list({ scope: "all", limit: 100, includeToolLog: true });
  const idsA = lA.items.map((x) => x.id), idsAp = lAp.items.map((x) => x.id), idsB = lB.items.map((x) => x.id);
  const sBeta = await memA.search("beta-tool", { scope: "all", includeToolLog: true });
  const sAlpha = await memA.search("alpha-tool", { scope: "all", includeToolLog: true });
  check("P2-2 多项目隔离：memA 的 includeToolLog 列表/搜索仅含 A 项目 tool-log 与 A 普通记录，不混入 B 项目 tool-log；memB 只见 B",
    idsA.includes(aTId) && !idsA.includes(bTId) && idsAp.includes(aTId) && !idsAp.includes(bTId) && idsB.includes(bTId) && !idsB.includes(aTId) &&
    !sBeta.hits.some((h) => h.record.id === bTId) && sAlpha.hits.some((h) => h.record.id === aTId),
    JSON.stringify({ idsA, idsAp, idsB, betaHits: sBeta.hits.map((h) => h.record.id), alphaHits: sAlpha.hits.map((h) => h.record.id) }));
} finally {
  try { rmSync(mpBase, { recursive: true, force: true }); } catch {}
}

// 3) 插件 addEntry 行为：kind=tool 无标记默认隔离；关闭审计停写；显式普通记录保留
const bizBase = mkdtempSync(join(tmpdir(), "t304-plugin-"));
try {
  const projDir = join(bizBase, "proj");
  mkdirSync(projDir, { recursive: true });
  const mkCtx = (opts = {}) => {
    const m = new Map();
    return { map: m, storage: { get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); return true; }, remove: async (k) => { m.delete(k); return true; } }, location: { directory: projDir }, options: { isolate: true, ...opts } };
  };
  const ctx = mkCtx();
  const rec = await pluginHooks.addEntry(ctx, { sessionID: "s-t304", kind: "tool", priority: 4, title: "shell · completed", text: "调用: {\"command\":\"echo p\"}\n结果: ok", dedupeKey: "t304:plugin1" });
  const toolWinKey = [...ctx.map.keys()].find((k) => k.startsWith("meta:tool-log:p:"));
  const recentWinKey = [...ctx.map.keys()].find((k) => k.startsWith("meta:recent:p:"));
  const toolWin = toolWinKey ? ctx.map.get(toolWinKey) : [];
  const recentWin = recentWinKey ? ctx.map.get(recentWinKey) : [];
  const pRec = rec && ctx.map.get(rec.id);
  check("插件 addEntry：kind=tool 无 layer/tags/expiresAt 默认隔离（A 层+tool-log+ephemeral+TTL，进专用窗口不进 recent）",
    !!pRec && pRec.layer === "A" && pRec.tags.includes(TOOL_LOG_TAG) && pRec.ephemeral === true && Number(pRec.expiresAt) > Date.now() &&
    Array.isArray(toolWin) && toolWin.includes(rec.id) && !recentWin.includes(rec.id),
    JSON.stringify({ layer: pRec && pRec.layer, tags: pRec && pRec.tags, toolWin, recentWin }));
  // P3-5：addEntry 自动隔离的 tool-log（项目域）也受每日上限约束（上限 1 时第 2 条跳过）
  const ctxQuota = mkCtx({ toolLogDailyMax: 1 });
  const q1r = await pluginHooks.addEntry(ctxQuota, { sessionID: "s-t304", kind: "tool", priority: 4, title: "shell", text: "调用: quota-1\n结果: 1", dedupeKey: "t304:quota1" });
  const q2r = await pluginHooks.addEntry(ctxQuota, { sessionID: "s-t304", kind: "tool", priority: 4, title: "shell", text: "调用: quota-2\n结果: 2", dedupeKey: "t304:quota2" });
  const quotaMemKeys = [...ctxQuota.map.keys()].filter((k) => k.startsWith("mem:"));
  check("P3-5 插件 addEntry 自动隔离 tool-log 受每日上限约束（上限 1：写入 1 条、第 2 条跳过）", !!q1r && q2r === undefined && quotaMemKeys.length === 1 && quotaMemKeys[0].includes("t304_quota1"), JSON.stringify({ q1: !!q1r, q2: q2r === undefined, keys: quotaMemKeys }));
  const ctxOff = mkCtx({ toolLogEnabled: false });
  const recOff = await pluginHooks.addEntry(ctxOff, { sessionID: "s-t304", kind: "tool", priority: 4, title: "shell", text: "调用: off\n结果: x", dedupeKey: "t304:plugin_off" });
  check("插件 addEntry：关闭审计（toolLogEnabled=false）时新工具流水不写入", recOff === undefined && ![...ctxOff.map.keys()].some((k) => k.startsWith("mem:")), JSON.stringify({ recOff, keys: [...ctxOff.map.keys()] }));
  const ctxPlain = mkCtx();
  const recPlain = await pluginHooks.addEntry(ctxPlain, { sessionID: "s-t304", kind: "tool", priority: 4, layer: "M", toolLog: false, title: "plain", text: "显式普通工具记录", dedupeKey: "t304:plugin_plain" });
  const plainStored = recPlain && ctxPlain.map.get(recPlain.id);
  const recentKeyP = [...ctxPlain.map.keys()].find((k) => k.startsWith("meta:recent:p:"));
  const recentPlain = recentKeyP ? ctxPlain.map.get(recentKeyP) : [];
  check("插件 addEntry：显式 layer=M + toolLog:false 保留普通记录（不进 tool-log 窗口、进 recent）", !!plainStored && plainStored.layer === "M" && !isToolLogRecord(plainStored) && Array.isArray(recentPlain) && recentPlain.includes(recPlain.id), JSON.stringify({ layer: plainStored && plainStored.layer, recentPlain }));
} finally {
  try { rmSync(bizBase, { recursive: true, force: true }); } catch {}
}

// 4) GUI API 沙盘：列表默认含 / 搜索默认不含 / 显式 includeToolLog|kind=tool|layer=A 命中（all=1 与普通分支）/ 详情全文 / stats 排除
const GUI = join(HERE, "..", "engine", "gui-server.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const gReq = (port, path) => new Promise((resolve) => {
  const r = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: "127.0.0.1:" + port }, timeout: 10000 }, (res) => {
    let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j }); });
  });
  r.on("error", () => resolve({ status: 0, json: null }));
  r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, json: null }); });
  r.end();
});
const gPost = (port, path, body) => new Promise((resolve) => {
  const data = JSON.stringify(body || {});
  const r = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { host: "127.0.0.1:" + port, "content-type": "application/json", "content-length": Buffer.byteLength(data) }, timeout: 10000 }, (res) => {
    let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j }); });
  });
  r.on("error", () => resolve({ status: 0, json: null }));
  r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, json: null }); });
  r.write(data);
  r.end();
});
const guiTmp = mkdtempSync(join(tmpdir(), "t304-gui-"));
try {
  const gData = join(guiTmp, "data"), gProj = join(guiTmp, "proj");
  mkdirSync(gData, { recursive: true }); mkdirSync(gProj, { recursive: true });
  const gmem = openMemory({ projectDir: gProj, dataDir: gData, detectRoot: false });
  const gToolText = formatToolLogText({ input: JSON.stringify({ command: "Get-T304Audit -Token", note: "C".repeat(700) }), result: "result-ok", status: "completed" });
  const gAddT = await gmem.add({ text: gToolText, title: "shell · completed", kind: "tool", dedupeKey: "t304:gui1" });
  const gToolId = gAddT.record ? gAddT.record.id : gAddT.id;
  await gmem.add({ text: "T304 GUI 普通记忆：渠道口径只按线上统计。", title: "GUI普通记忆T304", kind: "note", dedupeKey: "t304:gui_note" });
  // P3-1：注入一条已过期 tool-log（在专用窗口内、未 gc）——管理列表 all=1 也不应显示
  const gPid = gmem.pid;
  await gmem.store.transaction((tx) => {
    tx.set("mem:t304-expired-tool", { v: 2, id: "mem:t304-expired-tool", ts: Date.now() - 40 * DAY, scope: "project", projectID: gPid, sessionID: "", kind: "tool", priority: 4, ephemeral: true, expiresAt: Date.now() - DAY, layer: "A", title: "expired tool", text: "调用: expired\n结果: x", tags: [TOOL_LOG_TAG], source: "opencode", projectName: "", runtime: { host: "opencode", version: "1.6.0" }, agents: [] });
    const wk = "meta:tool-log:p:" + gPid;
    const prev = tx.get(wk);
    tx.set(wk, [...(Array.isArray(prev) ? prev : []), "mem:t304-expired-tool"]);
  });
  const gPort = await freePort();
  const gChild = spawn(process.execPath, [GUI, "--backend-only", "--port", String(gPort), "--data-dir", gData, "--project", gProj, "--no-auth"], { stdio: "ignore", windowsHide: true });
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) { const h = await gReq(gPort, "/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
    check("GUI API 沙盘启动（临时 dataDir/project）", ready === true, "port=" + gPort);
    if (ready) {
      const has = (r) => r && r.status === 200 && r.json && Array.isArray(r.json.items) && r.json.items.some((x) => x.id === gToolId);
      const lNormal = await gReq(gPort, "/api/memories?scope=all&limit=50");
      const lAll = await gReq(gPort, "/api/memories?scope=all&all=1&limit=50");
      check("GUI 列表默认含工具流水（007 管理列表完整显示保留：普通分支与 all=1 主路径）", has(lNormal) && has(lAll), JSON.stringify({ normal: lNormal.json && lNormal.json.total, all: lAll.json && lAll.json.total }));
      const hasExp = (r) => r && r.status === 200 && r.json && Array.isArray(r.json.items) && r.json.items.some((x) => x.id === "mem:t304-expired-tool");
      check("P3-1 all=1 管理列表过滤已过期 tool-log（未过期 tool-log 仍含）", has(lNormal) && has(lAll) && !hasExp(lNormal) && !hasExp(lAll), JSON.stringify({ normalExp: hasExp(lNormal), allExp: hasExp(lAll) }));
      const sAllText = await gReq(gPort, "/api/memories?scope=all&all=1&text=" + encodeURIComponent("T304Audit"));
      const sAllTextInc = await gReq(gPort, "/api/memories?scope=all&all=1&text=" + encodeURIComponent("T304Audit") + "&includeToolLog=1");
      const sAllTextKind = await gReq(gPort, "/api/memories?scope=all&all=1&text=" + encodeURIComponent("T304Audit") + "&kind=tool");
      const sAllTextLayer = await gReq(gPort, "/api/memories?scope=all&all=1&text=" + encodeURIComponent("T304Audit") + "&layer=A");
      check("GUI all=1 条件搜索：text 默认不含工具流水；includeToolLog=1 / kind=tool / layer=A 显式命中", sAllText.status === 200 && !has(sAllText) && has(sAllTextInc) && has(sAllTextKind) && has(sAllTextLayer), JSON.stringify({ def: sAllText.json && sAllText.json.total, inc: has(sAllTextInc), kind: has(sAllTextKind), layer: has(sAllTextLayer) }));
      const sQDef = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("T304Audit"));
      const sQInc = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("T304Audit") + "&includeToolLog=1");
      const sQKind = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("T304Audit") + "&kind=tool");
      const sQLayer = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("T304Audit") + "&layer=A");
      check("GUI q 搜索：默认不含工具流水；includeToolLog=1 / kind=tool / layer=A 显式命中", sQDef.status === 200 && !has(sQDef) && has(sQInc) && has(sQKind) && has(sQLayer), JSON.stringify({ def: sQDef.json && sQDef.json.items && sQDef.json.items.length, inc: has(sQInc), kind: has(sQKind), layer: has(sQLayer) }));
      const sAllTitleDef = await gReq(gPort, "/api/memories?scope=all&all=1&title=" + encodeURIComponent("shell"));
      const sAllTitleInc = await gReq(gPort, "/api/memories?scope=all&all=1&title=" + encodeURIComponent("shell") + "&includeToolLog=1");
      check("GUI all=1 title 搜索：默认不含；includeToolLog=1 命中", sAllTitleDef.status === 200 && !has(sAllTitleDef) && has(sAllTitleInc), JSON.stringify({ def: sAllTitleDef.json && sAllTitleDef.json.total, inc: has(sAllTitleInc) }));
      const one = await gReq(gPort, "/api/memories/" + encodeURIComponent(gToolId));
      const detailText = one.json && one.json.record ? String(one.json.record.text || "") : "";
      const st0 = await gReq(gPort, "/api/stats");
      check("GUI 详情全文（>400 字不截断）且 stats 默认排除工具流水（visible/projectCount/layers.A）", one.status === 200 && detailText.length > 400 && detailText.includes("C".repeat(500)) && st0.status === 200 && Number(st0.json.visible) === 1 && Number(st0.json.projectCount) === 1 && (!st0.json.layers || Number(st0.json.layers.A) === 0), JSON.stringify({ len: detailText.length, visible: st0.json && st0.json.visible, projectCount: st0.json && st0.json.projectCount, A: st0.json && st0.json.layers && st0.json.layers.A }));
      // P2-1：GUI 手动新增 kind=tool 默认普通记录；显式 toolLog:true 才写审计流水
      const pPlain = await gPost(gPort, "/api/memories", { text: "T304 GUI 手动普通工具记录", title: "手动普通工具", kind: "tool", priority: 4 });
      const pAudit = await gPost(gPort, "/api/memories", { text: "T304 GUI 手动审计工具流水", title: "手动审计工具", kind: "tool", priority: 4, toolLog: true });
      const plainRec = pPlain.json && pPlain.json.record;
      const auditRec = pAudit.json && pAudit.json.record;
      check("P2-1 GUI 手动新增 kind=tool：默认普通记录（plainTool/无 A 层/无 TTL）；toolLog:true 写审计流水（A 层/tool-log/ephemeral/TTL）",
        pPlain.status === 200 && pPlain.json && pPlain.json.ok === true && pPlain.json.toolLogMode === "plain" && !!plainRec && plainRec.plainTool === true && !isToolLogRecord(plainRec) && Number(plainRec.expiresAt || 0) === 0 &&
        pAudit.status === 200 && pAudit.json && pAudit.json.ok === true && pAudit.json.toolLogMode === "audit" && !!auditRec && auditRec.layer === "A" && Array.isArray(auditRec.tags) && auditRec.tags.includes(TOOL_LOG_TAG) && auditRec.ephemeral === true && Number(auditRec.expiresAt) > Date.now() && isToolLogRecord(auditRec),
        JSON.stringify({ plain: pPlain.json && { ok: pPlain.json.ok, mode: pPlain.json.toolLogMode, layer: plainRec && plainRec.layer, plain: plainRec && plainRec.plainTool, exp: plainRec && plainRec.expiresAt }, audit: pAudit.json && { ok: pAudit.json.ok, mode: pAudit.json.toolLogMode, layer: auditRec && auditRec.layer, exp: auditRec && auditRec.expiresAt } }));
      const sPostDef = await gReq(gPort, "/api/memories?scope=all&all=1&text=" + encodeURIComponent("T304 GUI 手动"));
      const sPostInc = await gReq(gPort, "/api/memories?scope=all&all=1&text=" + encodeURIComponent("T304 GUI 手动") + "&includeToolLog=1");
      const idsPostDef = sPostDef.json && Array.isArray(sPostDef.json.items) ? sPostDef.json.items.map((x) => x.id) : [];
      const idsPostInc = sPostInc.json && Array.isArray(sPostInc.json.items) ? sPostInc.json.items.map((x) => x.id) : [];
      check("P2-1 GUI 手动新增后：all=1 默认搜索命中普通工具记录、不含审计流水；includeToolLog=1 同时命中审计流水", idsPostDef.includes(plainRec.id) && !idsPostDef.includes(auditRec.id) && idsPostInc.includes(auditRec.id) && idsPostInc.includes(plainRec.id), JSON.stringify({ def: idsPostDef, inc: idsPostInc }));
    }
  } finally {
    try { gChild.kill(); } catch {}
  }
} finally {
  try { rmSync(guiTmp, { recursive: true, force: true }); } catch {}
}

// 5) 源码静态断言：GUI 显式“包含工具流水”开关与参数传递；KPI 文案口径
const appSrc = readFileSync(join(HERE, "..", "gui", "app.js"), "utf8");
const htmlSrc = readFileSync(join(HERE, "..", "gui", "index.html"), "utf8");
const engSrc = readFileSync(join(HERE, "..", "engine", "memory-engine.mjs"), "utf8");
check("GUI 前端：包含工具流水复选框 filterIncludeToolLog + runMemQuery 传入 includeToolLog；KPI 文案含“不含工具流水(tool-log)”",
  appSrc.includes("filterIncludeToolLog") && appSrc.includes("包含工具流水") && /includeToolLog:\s*\(document\.getElementById\("filterIncludeToolLog"\)/.test(appSrc) && (htmlSrc.match(/不含工具流水\(tool-log\)/g) || []).length >= 2,
  JSON.stringify({ hasCheckbox: appSrc.includes("filterIncludeToolLog"), hasInclude: appSrc.includes("includeToolLog: (document.getElementById(\"filterIncludeToolLog\")") }));
check("memory-engine 使用 applyToolLogDefaults / toolLogExpired（默认隔离 + 旧自动摘要过期）", engSrc.includes("applyToolLogDefaults") && engSrc.includes("toolLogExpired"), "");

// 5b) P3-2：前端运行时接线沙盘（runMemQuery 复选框 → state.filters.includeToolLog；loadRows 透传）
const rqStart = appSrc.indexOf("function runMemQuery() {");
const rqEnd = appSrc.indexOf("  // 条件区任一输入框/下拉按回车即查询");
const rqSrc = rqStart >= 0 && rqEnd > rqStart ? appSrc.slice(rqStart, rqEnd) : "";
let rqOk = false, rqCalls = 0;
try {
  const rqFn = new Function("document", "state", "loadRows", rqSrc + "\nreturn runMemQuery;");
  const mkDoc = (checked) => ({ getElementById: (id) => (id === "filterIncludeToolLog" ? { value: "", checked } : id === "filterOrphan" ? { value: "", checked: false } : { value: id === "kindSel" ? "tool" : id === "scopeSel" ? "all" : "", checked: false }) });
  const st1 = { selected: new Set() }; const f1 = rqFn(mkDoc(true), st1, () => { rqCalls++; }); f1();
  const st2 = { selected: new Set() }; const f2 = rqFn(mkDoc(false), st2, () => { rqCalls++; }); f2();
  rqOk = !!st1.filters && st1.filters.includeToolLog === "1" && st1.kind === "tool" && !!st2.filters && st2.filters.includeToolLog === "" && st2.kind === "tool" && rqCalls === 2;
} catch {}
check("P3-2 前端运行时接线沙盘：runMemQuery 勾选“包含工具流水”→ state.filters.includeToolLog=\"1\"（并 loadRows）；不勾选→空串；loadRows 对 state.filters 非空值透传到 URLSearchParams", rqOk && /for \(const \[k, v\] of Object\.entries\(state\.filters \|\| \{\}\)\) if \(v\) p\.set\(k, v\)/.test(appSrc), JSON.stringify({ rqOk, rqCalls }));

// 6) P2-1 入口一致性：CLI add --kind tool（默认普通 / --tool-log 审计）与 MCP memory_add（默认普通 / toolLog:true 审计）
const CLI = join(HERE, "..", "engine", "cli.mjs");
const cliBase = mkdtempSync(join(tmpdir(), "t304-cli-"));
try {
  const dataDir = join(cliBase, "data"), projDir = join(cliBase, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const runCli = (args) => { const r = spawnSync(process.execPath, [CLI, ...args, "--project", projDir, "--data-dir", dataDir, "--json"], { encoding: "utf8", timeout: 30000 }); let j = null; try { j = JSON.parse(String(r.stdout || "").trim()); } catch {} return { status: r.status, json: j }; };
  const cPlain = runCli(["add", "T304 CLI 手动普通工具记录", "--kind", "tool", "--q1", "--q2", "--q3"]);
  const cAudit = runCli(["add", "T304 CLI 手动审计工具流水", "--kind", "tool", "--tool-log", "--q1", "--q2", "--q3"]);
  const cListDef = runCli(["list", "--limit", "100"]);
  const cListKind = runCli(["list", "--kind", "tool", "--limit", "100"]);
  const cItemsKind = (cListKind.json && Array.isArray(cListKind.json.items)) ? cListKind.json.items : [];
  const cItemsDef = (cListDef.json && Array.isArray(cListDef.json.items)) ? cListDef.json.items : [];
  const cPlainItem = cItemsKind.find((x) => String(x.text || "").includes("T304 CLI 手动普通工具记录"));
  const cAuditItem = cItemsKind.find((x) => String(x.text || "").includes("T304 CLI 手动审计工具流水"));
  const cDefHasPlain = cItemsDef.some((x) => String(x.text || "").includes("T304 CLI 手动普通工具记录"));
  const cDefHasAudit = cItemsDef.some((x) => String(x.text || "").includes("T304 CLI 手动审计工具流水"));
  check("P2-1 CLI add --kind tool：默认普通记录（plainTool、默认 list 可见）；--tool-log 写审计流水（A 层/tool-log/ephemeral/TTL、默认 list 不可见、--kind tool 可见）",
    cPlain.status === 0 && cAudit.status === 0 && !!cPlainItem && cPlainItem.plainTool === true && !isToolLogRecord(cPlainItem) && Number(cPlainItem.expiresAt || 0) === 0 &&
    !!cAuditItem && cAuditItem.layer === "A" && Array.isArray(cAuditItem.tags) && cAuditItem.tags.includes(TOOL_LOG_TAG) && cAuditItem.ephemeral === true && Number(cAuditItem.expiresAt) > Date.now() &&
    cDefHasPlain && !cDefHasAudit,
    JSON.stringify({ exit: [cPlain.status, cAudit.status], plain: cPlainItem && { layer: cPlainItem.layer, plainTool: cPlainItem.plainTool, exp: cPlainItem.expiresAt, anyTool: isToolLogRecord(cPlainItem) }, audit: cAuditItem && { layer: cAuditItem.layer, tags: cAuditItem.tags, exp: cAuditItem.expiresAt, ephemeral: cAuditItem.ephemeral, anyTool: isToolLogRecord(cAuditItem) }, cDefHasPlain, cDefHasAudit, plainRaw: cPlain.json && Object.keys(cPlain.json), auditRaw: cAudit.json && Object.keys(cAudit.json) }));
} finally {
  try { rmSync(cliBase, { recursive: true, force: true }); } catch {}
}
const mcpBase = mkdtempSync(join(tmpdir(), "t304-mcp-"));
try {
  const dataDir = join(mcpBase, "data"), projDir = join(mcpBase, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const disp = createDispatcher({ projectDir: projDir, dataDir, agent: "opencode" });
  const callJson = async (name, args) => { const r = await disp.callTool(name, args); try { return JSON.parse(String(r.content && r.content[0] && r.content[0].text || "")); } catch { return null; } };
  const mPlain = await callJson("memory_add", { text: "T304 MCP 手动普通工具记录", kind: "tool", q1: true, q2: true, q3: true });
  const mAudit = await callJson("memory_add", { text: "T304 MCP 手动审计工具流水", kind: "tool", toolLog: true, q1: true, q2: true, q3: true });
  const mPlainRec = mPlain && (mPlain.record || mPlain);
  const mAuditRec = mAudit && (mAudit.record || mAudit);
  const mListDef = await callJson("memory_list", { scope: "all", limit: 100 });
  const mListInc = await callJson("memory_list", { scope: "all", limit: 100, includeToolLog: true });
  const mIdsDef = ((mListDef && mListDef.items) || []).map((x) => x.id);
  const mIdsInc = ((mListInc && mListInc.items) || []).map((x) => x.id);
  check("P2-1 MCP memory_add kind=tool：默认普通记录（plainTool、默认 memory_list 含）；toolLog:true 写审计流水（A 层/tool-log/TTL、默认不含、includeToolLog 含）",
    !!mPlainRec && mPlainRec.plainTool === true && !isToolLogRecord(mPlainRec) && Number(mPlainRec.expiresAt || 0) === 0 &&
    !!mAuditRec && mAuditRec.layer === "A" && Array.isArray(mAuditRec.tags) && mAuditRec.tags.includes(TOOL_LOG_TAG) && mAuditRec.ephemeral === true && Number(mAuditRec.expiresAt) > Date.now() &&
    mIdsDef.includes(mPlainRec.id) && !mIdsDef.includes(mAuditRec.id) && mIdsInc.includes(mAuditRec.id) && mIdsInc.includes(mPlainRec.id),
    JSON.stringify({ plain: mPlainRec && { layer: mPlainRec.layer, plainTool: mPlainRec.plainTool, exp: mPlainRec.expiresAt }, audit: mAuditRec && { layer: mAuditRec.layer, tags: mAuditRec.tags, exp: mAuditRec.expiresAt }, def: mIdsDef, inc: mIdsInc }));
} finally {
  try { rmSync(mcpBase, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "\nT304 TOOL AUDIT OK" : "\nT304 TOOL AUDIT FAIL " + fail);
process.exitCode = fail ? 1 : 0;
