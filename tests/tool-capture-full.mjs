// Author: Ansel Chen
// 1.6.0 修复轮 F1：工具调用完整预算 + 工具流水归 A 层/TTL/tool-log + 默认路径端到端（list/search/stats/gc）+ F2 P2-2 断言。
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import http from "node:http";
import {
  formatToolLogText, isToolLogRecord, normalizeRecordLayer, clampToolPart,
  toolLogEnabled, toolLogTtlDays, toolLogDailyLimit, countToolLogToday,
  TOOL_INPUT_MAX, TOOL_RESULT_MAX, TOOL_RESULT_ERROR_MAX, TOOL_TOTAL_MAX, TOOL_LOG_TAG,
} from "../engine/tool-log-policy.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import { layerOfRecord } from "../engine/v7/terms.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };

// 1) 策略纯函数
const longIn = "A".repeat(2600);
const longRes = "B".repeat(2000);
const t1 = formatToolLogText({ input: longIn, result: longRes, status: "completed" });
const inPart1 = t1.split("\n结果: ")[0].slice("调用: ".length);
const resPart1 = t1.split("\n结果: ")[1];
check("入参预算 ≤2000 且显式省略计数（无 [已截断]）", inPart1.length > TOOL_INPUT_MAX && inPart1.startsWith("A".repeat(TOOL_INPUT_MAX)) && inPart1.includes("超出预算省略 600 字") && !t1.includes("[已截断]"), inPart1.slice(-30));
check("成功也写结果且结果预算 ≤1500 且显式省略计数", t1.includes("\n结果: ") && resPart1.startsWith("B".repeat(TOOL_RESULT_MAX)) && resPart1.includes("超出预算省略 500 字"), resPart1.slice(-30));
const tErr = formatToolLogText({ input: "ok", result: "E".repeat(1200), status: "error" });
const errPart = tErr.split("\n结果: ")[1];
check("错误结果预算 ≤800 且显式省略计数", errPart.startsWith("E".repeat(TOOL_RESULT_ERROR_MAX)) && errPart.includes("超出预算省略 400 字"), errPart.slice(-30));
const tSmall = formatToolLogText({ input: '{"command":"echo hi"}', result: "hi", status: "completed" });
check("预算内完整无省略、无占位标记", tSmall === '调用: {"command":"echo hi"}\n结果: hi' && !tSmall.includes("省略") && !tSmall.includes("[已截断]"), tSmall);
check("任意极限总长 ≤ TOOL_TOTAL_MAX(4000)", t1.length <= TOOL_TOTAL_MAX && tErr.length <= TOOL_TOTAL_MAX, "len=" + t1.length);
check("clampToolPart 边界", clampToolPart("abc", 3) === "abc" && clampToolPart("abcd", 3).startsWith("abc…") && clampToolPart("abcd", 3).includes("省略 1 字"));
check("normalizeRecordLayer 白名单（A/M…；非法空）", normalizeRecordLayer("a") === "A" && normalizeRecordLayer("M") === "M" && normalizeRecordLayer("X") === "" && normalizeRecordLayer("") === "");
check("isToolLogRecord：kind=tool 且 layer=A 或 tag tool-log；非 tool/无标记 false", isToolLogRecord({ kind: "tool", layer: "A" }) && isToolLogRecord({ kind: "tool", tags: [TOOL_LOG_TAG] }) && !isToolLogRecord({ kind: "tool", layer: "M", tags: [] }) && !isToolLogRecord({ kind: "note", layer: "A" }));
check("toolLog 默认策略：enabled true / TTL 30(1–90) / daily 100(1–500)", toolLogEnabled({}) && !toolLogEnabled({ toolLogEnabled: false }) && !toolLogEnabled({ toolLogEnabled: "off" }) && toolLogTtlDays({}) === 30 && toolLogTtlDays({ toolLogTtlDays: 120 }) === 90 && toolLogTtlDays({ toolLogTtlDays: 0 }) === 1 && toolLogDailyLimit({}) === 100 && toolLogDailyLimit({ toolLogDailyMax: 999 }) === 500 && toolLogDailyLimit({ toolLogDailyMax: 7 }) === 7);
const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
const cntRecs = [
  { kind: "tool", layer: "A", tags: [TOOL_LOG_TAG], scope: "project", projectID: "p1", ts: todayStart.getTime() + 10 },
  { kind: "tool", layer: "A", tags: [TOOL_LOG_TAG], scope: "project", projectID: "p2", ts: todayStart.getTime() + 10 },
  { kind: "tool", layer: "A", tags: [TOOL_LOG_TAG], scope: "project", projectID: "p1", ts: todayStart.getTime() - 86400000 },
  { kind: "note", scope: "project", projectID: "p1", ts: todayStart.getTime() + 10 },
];
check("countToolLogToday 只计本项目当天 tool-log", countToolLogToday(cntRecs, { pid: "p1", now: todayStart.getTime() + 3600000 }) === 1 && countToolLogToday(cntRecs, { pid: "p2" }) === 1);

// 2) 默认路径端到端（不看 v7；memory-engine 主要接口）
const tmp = mkdtempSync(join(tmpdir(), "tool-capture-"));
try {
  const dataDir = join(tmp, "data"), projDir = join(tmp, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
  const now = Date.now();
  const toolText = formatToolLogText({ input: '{"command":"Get-NetTCPConnection -LocalPort 9024 | Select-Object LocalPort,OwningProcess | Format-Table -AutoSize","workdir":"D:\\\\Documents\\\\Desktop\\\\Output_Excel"}', result: "LocalPort 9024 PID 1234", status: "completed" });
  const addT = await mem.add({ text: toolText, title: "shell · completed", kind: "tool", priority: 4, ephemeral: true, expiresAt: now + 86400000, layer: "A", tags: ["shell", "completed", TOOL_LOG_TAG], source: "opencode", dedupeKey: "t:full:1" });
  const toolId = addT && addT.record ? addT.record.id : addT && addT.id;
  const addN = await mem.add({ text: "普通项目记忆：渠道口径只按线上统计。", title: "普通项目记忆", kind: "note", priority: 4, tags: [], dedupeKey: "n:full:1" });
  const addExp = await mem.add({ text: "已过期工具流水", title: "old tool", kind: "tool", priority: 4, ephemeral: true, expiresAt: now - 1000, layer: "A", tags: ["shell", TOOL_LOG_TAG], dedupeKey: "t:full:expired" });
  const addBadLayer = await mem.add({ text: "非法 layer 透传测试", title: "bad layer", kind: "note", priority: 4, layer: "X", dedupeKey: "n:full:badlayer" });
  const recT = (addT && addT.record) || addT;
  check("engine.add 透传 layer=A 且白名单过滤（X 被忽略）", !!recT && recT.layer === "A" && layerOfRecord(recT) === "A" && (addBadLayer.record ? addBadLayer.record.layer === undefined : true), JSON.stringify({ layer: recT && recT.layer, bad: addBadLayer.record && addBadLayer.record.layer }));

  // 模拟旧版本/旧进程把 tool-log id 混入普通 recent/facts 窗口：默认 list/search/stats 仍须排除（防御性）
  const expRec = (addExp && addExp.record) || addExp;
  const expId = expRec && expRec.id;
  await mem.store.transaction((tx) => {
    for (const wk of ["meta:recent:p:" + mem.pid, "meta:facts:p:" + mem.pid]) {
      const prev = tx.get(wk);
      const arr = Array.isArray(prev) ? prev.slice() : [];
      for (const id of [toolId, expId]) if (id && !arr.includes(id)) arr.push(id);
      tx.set(wk, arr);
    }
  });

  const listDefault = await mem.list({ scope: "all", limit: 50 });
  const listAll = await mem.list({ scope: "all", limit: 50, includeToolLog: true });
  const listKindTool = await mem.list({ scope: "all", limit: 50, kind: "tool" });
  check("list 默认排除 tool-log；includeToolLog/kind=tool 可查（过期仍隐藏）", listDefault.items.every((r) => !isToolLogRecord(r)) && listDefault.items.some((r) => r.title === "普通项目记忆") && listAll.items.some((r) => isToolLogRecord(r) && r.id === toolId) && !listAll.items.some((r) => r.text === "已过期工具流水") && listKindTool.items.some((r) => r.id === toolId) && listAll.items.some((r) => isToolLogRecord(r)), JSON.stringify({ d: listDefault.items.length, a: listAll.items.length, k: listKindTool.items.length }));

  const sDefault = await mem.search("Get-NetTCPConnection", { scope: "all" });
  const sInc = await mem.search("Get-NetTCPConnection", { scope: "all", includeToolLog: true });
  const sKind = await mem.search("Get-NetTCPConnection", { scope: "all", kind: "tool" });
  check("search 默认排除 tool-log；includeToolLog/kind=tool 命中", sDefault.hits.every((h) => !isToolLogRecord(h.record)) && sInc.hits.some((h) => h.record.id === toolId) && sKind.hits.some((h) => h.record.id === toolId), JSON.stringify({ d: sDefault.hits.length, i: sInc.hits.length, k: sKind.hits.length }));

  const st = await mem.stats();
  check("stats 默认计数/分层排除 tool-log（projectCount 不含 tool-log）", st.visible === 2 && (!st.kinds.tool || st.kinds.tool === 0) && Number(st.projectCount) === 2 && (!st.layers || Number(st.layers.A) === 0), JSON.stringify({ visible: st.visible, kinds: st.kinds, projectCount: st.projectCount, layers: st.layers }));

  let defaultsOk = false, normalizedOk = false;
  try { await mem.config({ apply: { toolLogEnabled: true, toolLogTtlDays: 30, toolLogDailyMax: 100 } }); defaultsOk = true; } catch {}
  try { await mem.config({ apply: { toolLogTtlDays: 120, toolLogDailyMax: 9999 } }); const st2 = await mem.stats(); normalizedOk = Number(st2.params.toolLogTtlDays) === 90 && Number(st2.params.toolLogDailyMax) === 500; } catch {}
  check("配置项 toolLogEnabled/toolLogTtlDays(1–90)/toolLogDailyMax(1–500) 可设并归一", defaultsOk && normalizedOk);

  const gcRes = await mem.gc({});
  const afterGc = await mem.list({ scope: "all", limit: 50, includeToolLog: true });
  check("gc 按 expiresAt 清除过期 tool-log、保留未过期", afterGc.items.some((r) => r.id === toolId) && !afterGc.items.some((r) => r.text === "已过期工具流水"), JSON.stringify({ expired: gcRes && (gcRes.expired ?? gcRes.removed), left: afterGc.items.length }));

  // T304：新写入 kind=tool 无标记默认隔离（A 层+tool-log+TTL）；显式 layer=M+toolLog:false 保留旧式普通工具记录（兼容）
  const addLegacyTool = await mem.add({ text: "旧式普通工具记录无标记", title: "legacy tool", kind: "tool", priority: 4, dedupeKey: "t:full:legacy" });
  const legacyRec = addLegacyTool.record || addLegacyTool;
  const listLegacy = await mem.list({ scope: "all", limit: 80 });
  const listLegacyInc = await mem.list({ scope: "all", limit: 80, includeToolLog: true });
  check("T304：新写入 kind=tool 无标记默认隔离（A 层+tool-log+ephemeral+TTL）；默认不可见、includeToolLog 可见", legacyRec.layer === "A" && legacyRec.tags.includes(TOOL_LOG_TAG) && legacyRec.ephemeral === true && Number(legacyRec.expiresAt) > Date.now() && isToolLogRecord(legacyRec) && !listLegacy.items.some((r) => r.id === legacyRec.id) && listLegacyInc.items.some((r) => r.id === legacyRec.id), JSON.stringify({ layer: legacyRec.layer, tags: legacyRec.tags }));
  const addPlainTool = await mem.add({ text: "显式旧式普通工具记录", title: "plain tool", kind: "tool", priority: 4, layer: "M", toolLog: false, dedupeKey: "t:full:plain" });
  const plainToolRec = addPlainTool.record || addPlainTool;
  check("T304：显式 layer=M + toolLog:false 旧式普通 kind=tool 不算 tool-log（默认可见，兼容）", plainToolRec.layer === "M" && !isToolLogRecord(plainToolRec) && (await mem.list({ scope: "all", limit: 80 })).items.some((r) => r.id === plainToolRec.id), JSON.stringify({ layer: plainToolRec.layer }));

  // F2 P2-2：shell 包装文本作为工具流水内容仍可正常写入/读取（不被 looksLikeInjection 吞掉）；仅宿主注入判定的 user/note 才被过滤
  const shellPack = '<shell id="sh_test001" state="completed" command="echo hi">\nhi\n</shell>';
  const addShell = await mem.add({ text: formatToolLogText({ input: shellPack, result: "hi", status: "completed" }), title: "shell · completed", kind: "tool", priority: 4, ephemeral: true, expiresAt: now + 86400000, layer: "A", tags: ["shell", "completed", TOOL_LOG_TAG], dedupeKey: "t:full:shellwrap" });
  const shellRec = addShell.record || addShell;
  const listShell = await mem.list({ scope: "all", limit: 80, includeToolLog: true });
  check("F2 P2-2：工具结果含 shell 包装不被判为注入（仍写入/可读）", listShell.items.some((r) => r.id === shellRec.id) && String(shellRec.text || "").includes("sh_test001"));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 2b) GUI API 沙盘（gui-server 子进程 + 临时 dataDir/project；不碰真实库）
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
const guiTmp = mkdtempSync(join(tmpdir(), "tool-gui-"));
try {
  const gData = join(guiTmp, "data"), gProj = join(guiTmp, "proj");
  mkdirSync(gData, { recursive: true }); mkdirSync(gProj, { recursive: true });
  const gmem = openMemory({ projectDir: gProj, dataDir: gData, detectRoot: false });
  const gNow = Date.now();
  const gToolText = formatToolLogText({ input: JSON.stringify({ command: "Get-NetTCPConnection -LocalPort 9024", note: "C".repeat(600) }), result: "LocalPort 9024 PID 1234", status: "completed" });
  const gAddT = await gmem.add({ text: gToolText, title: "shell · completed", kind: "tool", priority: 4, ephemeral: true, expiresAt: gNow + 86400000, layer: "A", tags: ["shell", "completed", TOOL_LOG_TAG], dedupeKey: "t:gui:1" });
  const gToolId = gAddT.record ? gAddT.record.id : gAddT.id;
  await gmem.add({ text: "GUI 沙盘普通记忆：渠道口径只按线上统计。", title: "GUI普通记忆", kind: "note", priority: 4, dedupeKey: "n:gui:1" });
  const gPort = await freePort();
  const gChild = spawn(process.execPath, [GUI, "--backend-only", "--port", String(gPort), "--data-dir", gData, "--project", gProj, "--no-auth"], { stdio: "ignore", windowsHide: true });
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) { const h = await gReq(gPort, "/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
    check("GUI API 沙盘启动（临时 dataDir/project）", ready === true, "port=" + gPort);
    if (ready) {
      const l1 = await gReq(gPort, "/api/memories?scope=all&limit=50");
      const l2 = await gReq(gPort, "/api/memories?scope=all&kind=tool&limit=50");
      const l3 = await gReq(gPort, "/api/memories?scope=all&layer=A&limit=50");
      const s0 = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("Get-NetTCPConnection"));
      const sA = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("Get-NetTCPConnection") + "&layer=A");
      const sK = await gReq(gPort, "/api/memories?scope=all&q=" + encodeURIComponent("Get-NetTCPConnection") + "&kind=tool");
      const one = await gReq(gPort, "/api/memories/" + encodeURIComponent(gToolId));
      const st0 = await gReq(gPort, "/api/stats");
      const hasTool = (r) => r.status === 200 && r.json && Array.isArray(r.json.items) && r.json.items.some((x) => x.id === gToolId);
      check("GUI API 列表默认含 tool-log（管理界面），kind=tool / layer=A 可筛选", hasTool(l1) && hasTool(l2) && hasTool(l3) && (l3.json.items || []).every((x) => x.layer === "A"), JSON.stringify({ l1: l1.json && l1.json.total, l2: l2.json && l2.json.total, l3: l3.json && l3.json.total }));
      check("GUI API 搜索默认不含 tool-log；layer=A 或 kind=tool 时命中", s0.status === 200 && s0.json && Array.isArray(s0.json.items) && !s0.json.items.some((x) => x.id === gToolId) && sA.status === 200 && (sA.json.items || []).some((x) => x.id === gToolId) && sK.status === 200 && (sK.json.items || []).some((x) => x.id === gToolId), JSON.stringify({ d: s0.json && s0.json.items && s0.json.items.length, a: sA.json && sA.json.items && sA.json.items.length, k: sK.json && sK.json.items && sK.json.items.length }));
      const detailText = one.json && one.json.record ? String(one.json.record.text || "") : "";
      check("GUI API 详情返回 tool-log 编辑全文（不截断 400 字）；stats 默认排除 tool-log（projectCount/visible/layers.A）", one.status === 200 && detailText.length > 400 && detailText.includes("C".repeat(500)) && st0.status === 200 && st0.json && Number(st0.json.projectCount) === 1 && Number(st0.json.visible) === 1 && (!st0.json.layers || Number(st0.json.layers.A) === 0), JSON.stringify({ len: detailText.length, projectCount: st0.json && st0.json.projectCount, visible: st0.json && st0.json.visible, layersA: st0.json && st0.json.layers && st0.json.layers.A }));
    }
    // CLI 入口与 GUI 同规则（GLM F1 初检 P2-2）：--layer A / kind=tool / --include-tool-log 才含 tool-log；默认不含
    const CLI = join(HERE, "..", "engine", "cli.mjs");
    const baseArgs = ["--data-dir", gData, "--project", gProj];
    const runCli = (args) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 30000 }); let j = null; try { j = JSON.parse(String(r.stdout || "")); } catch {} return { status: r.status, json: j }; };
    const cA = runCli(["list", "--layer", "A", ...baseArgs, "--json"]);
    const cM = runCli(["list", "--layer", "M", ...baseArgs, "--json"]);
    const cInc = runCli(["list", "--include-tool-log", ...baseArgs, "--json"]);
    const cDefault = runCli(["list", ...baseArgs, "--json"]);
    const cSearchA = runCli(["search", "Get-NetTCPConnection", "--layer", "A", ...baseArgs, "--json"]);
    const cSearchDefault = runCli(["search", "Get-NetTCPConnection", ...baseArgs, "--json"]);
    const hasItem = (r) => r.status === 0 && r.json && Array.isArray(r.json.items) && r.json.items.some((x) => x.id === gToolId);
    const hasHit = (r) => r.status === 0 && r.json && Array.isArray(r.json.hits) && r.json.hits.some((h) => h.record && h.record.id === gToolId);
    check("CLI 入口与 GUI 同规则：list --layer A / --include-tool-log 含 tool-log；默认与 --layer M 不含", hasItem(cA) && hasItem(cInc) && !hasItem(cM) && !hasItem(cDefault), JSON.stringify({ A: cA.json && cA.json.total, inc: cInc.json && cInc.json.total, M: cM.json && cM.json.total, def: cDefault.json && cDefault.json.total }));
    check("CLI search：--layer A 命中 tool-log；默认搜索不含", hasHit(cSearchA) && !hasHit(cSearchDefault), JSON.stringify({ a: cSearchA.json && cSearchA.json.hits && cSearchA.json.hits.length, d: cSearchDefault.json && cSearchDefault.json.hits && cSearchDefault.json.hits.length }));
  } finally {
    try { gChild.kill(); } catch {}
  }
} finally {
  try { rmSync(guiTmp, { recursive: true, force: true }); } catch {}
}

// 3) 插件源码静态断言（onToolAfter 使用共享策略，不再 200 字 SUMMARY_MAX 截断）
const src = readFileSync(join(HERE, "..", "local-memory.ts"), "utf8");
check("local-memory.ts onToolAfter 使用 formatToolLogText 且成功写结果", src.includes("formatToolLogText") && src.includes("TOOL_LAYER") && src.includes("TOOL_LOG_TAG"));
check("local-memory.ts 已移除旧 SUMMARY_MAX 截断存储路径", !src.includes("clamp(inputHint, SUMMARY_MAX)") && !src.includes("调用: ${clamp(inputHint"));
check("local-memory.ts addEntry 使用 applyToolLogDefaults（layer 白名单 + 工具流水默认隔离/TTL）", src.includes("applyToolLogDefaults({ kind: partial.kind || \"note\", input: partial, tags: safeTags, ts: recTs, opts })") && src.includes("...(toolDefaults.layer ? { layer: toolDefaults.layer } : {})"));
check("local-memory.ts 写 tool-log 时使用专用窗口/不计入普通 count（pushToolLogWindow + pushScopedRecent 分支）", src.includes("pushToolLogWindow") && src.includes("meta:tool-log:"));
check("local-memory.ts 使用 toolLogEnabled/toolLogDailyLimit/toolLogTtlDays", src.includes("toolLogEnabled") && src.includes("toolLogDailyLimit") && src.includes("toolLogTtlDays"));
const indexHtml = readFileSync(join(HERE, "..", "gui", "index.html"), "utf8");
check("GUI KPI 文案注明不含工具流水(tool-log) 口径（项目域条目/可见条目）", (indexHtml.match(/不含工具流水\(tool-log\)/g) || []).length >= 2);

// 4) 插件 addEntry 行为：tool-log 进专用窗口 / 不进 recent / 不计 count；普通记录仍进 recent
const bizBase = mkdtempSync(join(tmpdir(), "tool-behav-"));
try {
  const projDir = join(bizBase, "proj");
  mkdirSync(projDir, { recursive: true });
  const m = new Map();
  const ctx = {
    storage: {
      get: async (k) => m.get(k),
      set: async (k, v) => { m.set(k, v); return true; },
      remove: async (k) => { m.delete(k); return true; },
    },
    location: { directory: projDir },
    options: { isolate: true },
  };
  const nowB = Date.now();
  await pluginHooks.addEntry(ctx, { sessionID: "s-tool-1", kind: "tool", priority: 4, ephemeral: true, expiresAt: nowB + 86400000, layer: "A", tags: ["shell", "completed", TOOL_LOG_TAG], title: "shell · completed", text: "调用: {}\n结果: ok", dedupeKey: "t:behav:1" });
  await pluginHooks.addEntry(ctx, { sessionID: "s-tool-1", kind: "note", priority: 4, tags: [], title: "普通记忆", text: "普通项目记忆行为测试", dedupeKey: "n:behav:1" });
  const valOf = (pfx) => { const k = [...m.keys()].find((x) => x.startsWith(pfx)); return k ? m.get(k) : undefined; };
  const toolWin = valOf("meta:tool-log:p:") || [];
  const recentWin = valOf("meta:recent:p:") || [];
  const count = valOf("meta:count:p:");
  const toolRec = m.get("mem:t_behav_1");
  check("local-memory addEntry 行为：tool-log 进专用窗口/不进 recent/不计 count，普通记录仍进 recent", Array.isArray(toolWin) && toolWin.includes("mem:t_behav_1") && recentWin.includes("mem:n_behav_1") && !recentWin.includes("mem:t_behav_1") && count === 1 && !!toolRec && toolRec.layer === "A" && toolRec.ephemeral === true && Number(toolRec.expiresAt) > nowB && Array.isArray(toolRec.tags) && toolRec.tags.includes(TOOL_LOG_TAG), JSON.stringify({ toolWin, recentWin, count, layer: toolRec && toolRec.layer }));
} finally {
  try { rmSync(bizBase, { recursive: true, force: true }); } catch {}
}

// 5) onToolAfter 行为测试（GLM F1 初检 P2-1）：成功写结果/超预算省略/错误预算/开关/每日上限
const afterBase = mkdtempSync(join(tmpdir(), "tool-after-"));
try {
  const projDir = join(afterBase, "proj");
  mkdirSync(projDir, { recursive: true });
  const mkCtx = (opts = {}) => {
    const m = new Map();
    return {
      map: m,
      storage: {
        get: async (k) => m.get(k),
        set: async (k, v) => { m.set(k, v); return true; },
        remove: async (k) => { m.delete(k); return true; },
      },
      location: { directory: projDir },
      options: { isolate: true, ...opts },
    };
  };
  const recsOf = (ctx) => [...ctx.map.entries()].filter(([k]) => k.startsWith("mem:")).map(([, v]) => v);
  const ctxA = mkCtx();
  await pluginHooks.onToolAfter(ctxA, { tool: "shell", sessionID: "s-on", id: "call-1", status: "completed", input: { command: "echo hi" }, result: "ok-result" }, new Set());
  const rA = recsOf(ctxA)[0];
  const winA = [...ctxA.map.keys()].find((k) => k.startsWith("meta:tool-log:p:"));
  const recentA = ctxA.map.get("meta:recent:p:" + pluginHooks.projectIDOf(ctxA)) || [];
  check("P2-1 onToolAfter 行为：成功写入 tool-log（结果写入/层 A/TTL/tool-log 标签/专用窗口，不进 recent）", !!rA && rA.kind === "tool" && rA.layer === "A" && rA.ephemeral === true && Number(rA.expiresAt) > Date.now() && Array.isArray(rA.tags) && rA.tags.includes(TOOL_LOG_TAG) && String(rA.text).includes("调用: ") && String(rA.text).includes("结果: ok-result") && !!winA && (ctxA.map.get(winA) || []).includes(rA.id) && !recentA.includes(rA.id), JSON.stringify({ text: rA && rA.text }));

  const ctxB = mkCtx();
  await pluginHooks.onToolAfter(ctxB, { tool: "shell", sessionID: "s-on", id: "call-2", status: "completed", input: { command: "X".repeat(2600) }, result: "Y".repeat(2000) }, new Set());
  const rB = recsOf(ctxB)[0];
  const tB = rB ? String(rB.text) : "";
  check("P2-1 onToolAfter 行为：入参/结果超预算显式省略计数（2000/1500）且无 [已截断]", tB.includes("超出预算省略") && tB.includes("\n结果: ") && !tB.includes("[已截断]") && tB.length <= 4000, "len=" + tB.length + " tail=" + tB.slice(-36));

  const ctxC = mkCtx();
  await pluginHooks.onToolAfter(ctxC, { tool: "shell", sessionID: "s-on", id: "call-3", status: "error", input: { command: "bad" }, error: { message: "M".repeat(1200) } }, new Set());
  const rC = recsOf(ctxC)[0];
  const tC = rC ? String(rC.text) : "";
  check("P2-1 onToolAfter 行为：错误状态写错误结果并按 800 预算省略", !!rC && String(rC.title).includes("error") && tC.includes("\n结果: ") && tC.includes("超出预算省略 400 字") && tC.length <= 4000, "len=" + tC.length);

  const ctxD = mkCtx({ toolLogEnabled: false });
  await pluginHooks.onToolAfter(ctxD, { tool: "shell", sessionID: "s-on", id: "call-4", status: "completed", input: {}, result: "off" }, new Set());
  check("P2-1 onToolAfter 行为：toolLogEnabled=false 不写入", recsOf(ctxD).length === 0);

  const ctxE = mkCtx({ toolLogDailyMax: 1 });
  await pluginHooks.onToolAfter(ctxE, { tool: "shell", sessionID: "s-on", id: "call-5a", status: "completed", input: {}, result: "one" }, new Set());
  await pluginHooks.onToolAfter(ctxE, { tool: "shell", sessionID: "s-on", id: "call-5b", status: "completed", input: {}, result: "two" }, new Set());
  const recsE = recsOf(ctxE);
  check("P2-1 onToolAfter 行为：每日上限触发后停止写入（上限 1 时只 1 条）", recsE.length === 1 && String(recsE[0].text).includes("one"), "n=" + recsE.length);
} finally {
  try { rmSync(afterBase, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "TOOL CAPTURE FULL OK" : "TOOL CAPTURE FULL FAIL " + fail);
process.exitCode = fail ? 1 : 0;
