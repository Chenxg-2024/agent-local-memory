// 1.5.12 B 方案：GUI 全局非 P0 清单（/api/global-triage + 升 P0）、全局只留 P0 写入防护（GUI/MCP/CLI）、0–6 校验。
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { openMemory } from "../engine/memory-engine.mjs";
import { createDispatcher } from "../engine/mcp-core.mjs";

let pass = 0;
let fail = 0;
const failNames = [];
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else {
    fail++;
    failNames.push(name + (detail ? " :: " + String(detail).slice(0, 200) : ""));
  }
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "am-globaltriage-"));
const data = join(root, "data");
const proj = join(root, "proj");
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });

let child = null;
try {
  // ── 准备测试数据（真实引擎写入）──
  const mem = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  const rP0 = await mem.add({ text: "全局铁律 P0 测试条目（每轮注入）", kind: "fact", scope: "global", priority: 0 });
  const longText = "全局待处理 P1 长文本：" + "甲".repeat(520) + " TAIL-P1-END";
  const rP1 = await mem.add({ text: longText, kind: "fact", scope: "global", priority: 1 });
  const rIron = await mem.add({ text: "旧铁律 P3 测试（仍每轮生效）", kind: "fact", scope: "global", priority: 3, tags: ["iron"] });
  const rP4 = await mem.add({ text: "全局 P4 明细待处理条目", kind: "note", scope: "global", priority: 4 });
  const rP6 = await mem.add({ text: "全局 P6 归档条目", kind: "fact", scope: "global", priority: 6, tags: ["legacy-low", "archived"] });
  const rDis = await mem.add({ text: "全局停用 P2 条目", kind: "fact", scope: "global", priority: 2 });
  await mem.setDisabled(rDis.id, true);
  const rProj = await mem.add({ text: "项目域 P4 条目不进全局清单", kind: "note", scope: "project", priority: 4 });
  mem.flush();
  const idP0 = rP0.id, idP1 = rP1.id, idIron = rIron.id, idP4 = rP4.id, idP6 = rP6.id, idDis = rDis.id, idProj = rProj.id;
  check("测试数据写入（全局 P0/P1/P3iron/P4/P6/停用P2 + 项目 P4）", [idP0, idP1, idIron, idP4, idP6, idDis, idProj].every(Boolean), "");

  // ── 启动真实 GUI HTTP 服务（临时数据目录）──
  const server = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
  const port = await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  child = spawn(process.execPath, [server, "--port", String(port), "--data-dir", data, "--project", proj], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  let token = "";
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if (!token && existsSync(join(data, "http.token"))) token = readFileSync(join(data, "http.token"), "utf8").trim();
    } catch {}
    try {
      const r = await fetch(base + "/api/health", { headers: token ? { authorization: "Bearer " + token } : {}, signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(100);
  }
  check("GUI 服务启动", ready, base);
  if (!ready) throw new Error("gui-server 未就绪");
  const api = async (path, opts) => {
    const headers = Object.assign({}, token ? { authorization: "Bearer " + token } : {}, (opts && opts.headers) || {});
    const r = await fetch(base + path, Object.assign({}, opts, { headers }));
    let body = null;
    try {
      body = await r.json();
    } catch {}
    return { status: r.status, body };
  };
  const post = (path, obj) => api(path, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(obj) });

  // ── 1) GET /api/global-triage ──
  const tri = await api("/api/global-triage");
  const items = (tri.body && tri.body.items) || [];
  const byId = (id) => items.find((x) => x.id === id);
  const st = (tri.body && tri.body.stats) || {};
  check("GET /api/global-triage 200 且返回 items/stats/p0Check", tri.status === 200 && tri.body.ok === true && Array.isArray(items) && !!tri.body.p0Check, `status=${tri.status} items=${items.length}`);
  check("每条带 planTokens（P0 预算增量预估，用于确认弹窗升级后用量/超限警示）", items.every((x) => Number.isFinite(Number(x.planTokens)) && Number(x.planTokens) > 0) && byId(idP1)?.planTokens >= 20, JSON.stringify({ p1: byId(idP1)?.planTokens, iron: byId(idIron)?.planTokens }));
  check("只含全局条目（项目域条目不出现）", items.every((x) => x.scope === "global") && !byId(idProj) && !items.some((x) => String(x.text || "").includes("项目域 P4 条目不进全局清单")), "");
  const itP1 = byId(idP1);
  check("P1 长文本全文不截断（>500 字且含尾部标记）", !!itP1 && itP1.text.length > 500 && itP1.text.includes("TAIL-P1-END"), itP1 ? `len=${itP1.text.length}` : "missing");
  check("状态判定：P1/P4 待处理，P0 已是 P0，P3+iron 旧铁律，P6 归档，停用可辨", byId(idP1)?.status === "triage" && byId(idP4)?.status === "triage" && byId(idP0)?.status === "p0" && byId(idIron)?.status === "legacyIron" && byId(idIron)?.iron === true && byId(idP6)?.status === "p6" && byId(idDis)?.status === "disabled", JSON.stringify({ p1: byId(idP1)?.status, p4: byId(idP4)?.status, p0: byId(idP0)?.status, iron: byId(idIron)?.status, p6: byId(idP6)?.status, dis: byId(idDis)?.status }));
  check("stats 计数正确（total/p0/legacyIron/triage/p6/disabled）", st.total === items.length && st.p0 === 1 && st.legacyIron === 1 && st.triage === 2 && st.p6 === 1 && st.disabled === 1, JSON.stringify(st));
  check("p0Check 返回预算信息（budget=2700）", tri.body.p0Check && tri.body.p0Check.p0Budget === 2700 && tri.body.p0Check.count >= 1 && tri.body.p0Check.p0Tokens > 0, JSON.stringify(tri.body.p0Check));

  // ── 2) 用户显式升 P0：POST /api/memory/priority {id, level:0, confirm:true} ──
  const up = await post("/api/memory/priority", { id: idP1, level: 0, confirm: true });
  check("升 P0 成功（POST /api/memory/priority level=0）", up.status === 200 && up.body.ok === true && up.body.changed === 1, JSON.stringify(up.body).slice(0, 120));
  const tri2 = await api("/api/global-triage");
  const itP1b = ((tri2.body && tri2.body.items) || []).find((x) => x.id === idP1);
  check("升 P0 后清单状态变为 p0，stats.p0=2 / triage=1", itP1b?.status === "p0" && tri2.body.stats.p0 === 2 && tri2.body.stats.triage === 1, JSON.stringify({ status: itP1b?.status, stats: tri2.body.stats }));
  const mem2 = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  mem2.store.refresh(true);
  const rules = await mem2.rules();
  check("升 P0 后进入 rules()（meta:rules 铁律注入层）", rules.some((x) => x.id === idP1), rules.map((x) => x.id).join(","));

  // ── 3) 0–6 校验与全局只留 P0 防护 ──
  const badLevel = await post("/api/memory/priority", { id: idP4, level: 7 });
  check("level=7 被拒（0–6 校验，400）", badLevel.status === 400 && /0–6/.test(String(badLevel.body && badLevel.body.error)), JSON.stringify(badLevel.body).slice(0, 140));
  const demoteBlocked = await post("/api/memory/priority", { id: idP0, level: 4 });
  check("全局 P0 降级为 P4 无显式确认被拒（400）", demoteBlocked.status === 400 && /全局只留 P0/.test(String(demoteBlocked.body && demoteBlocked.body.error)), JSON.stringify(demoteBlocked.body).slice(0, 140));
  const demoteOk = await post("/api/memory/priority", { id: idP0, level: 4, allowGlobalNonP0: true });
  check("带 allowGlobalNonP0=true 显式确认降级成功（200）", demoteOk.status === 200 && demoteOk.body.ok === true, JSON.stringify(demoteOk.body).slice(0, 120));
  const tri3 = await api("/api/global-triage");
  check("降级后该条回到 triage 待处理", ((tri3.body && tri3.body.items) || []).find((x) => x.id === idP0)?.status === "triage", "");

  // ── 4) GUI POST/PATCH 全局非 P0 写入防护 ──
  const gPostBlocked = await post("/api/memories", { text: "GUI 全局 P4 拦截测试条目", scope: "global", priority: 4, kind: "note" });
  check("GUI 新增全局非 P0 默认拒绝（400）", gPostBlocked.status === 400 && /全局只留 P0/.test(String(gPostBlocked.body && gPostBlocked.body.error)), JSON.stringify(gPostBlocked.body).slice(0, 120));
  const gPostOk = await post("/api/memories", { text: "GUI 全局 P4 显式确认测试条目", scope: "global", priority: 4, kind: "note", allowGlobalNonP0: true });
  const gId = (gPostOk.body && gPostOk.body.record && gPostOk.body.record.id) || (gPostOk.body && gPostOk.body.id) || "";
  check("GUI 带 allowGlobalNonP0=true 新增成功（200）", gPostOk.status === 200 && !!gId, `status=${gPostOk.status} id=${gId}`);
  const gPatchBlocked = await api(`/api/memories/${encodeURIComponent(gId)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ priority: 3 }) });
  check("GUI PATCH 把全局记录改为非 0 默认拒绝（400）", gPatchBlocked.status === 400 && /全局只留 P0/.test(String(gPatchBlocked.body && gPatchBlocked.body.error)), JSON.stringify(gPatchBlocked.body).slice(0, 120));
  const gPatchOk = await api(`/api/memories/${encodeURIComponent(gId)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ priority: 3, allowGlobalNonP0: true }) });
  check("GUI PATCH 带 allowGlobalNonP0=true 成功（200）", gPatchOk.status === 200 && gPatchOk.body.ok === true, JSON.stringify(gPatchOk.body).slice(0, 100));
  const gGet = await api(`/api/memories/${encodeURIComponent(gId)}`);
  check("PATCH 后记录 priority=3 且 allowGlobalNonP0 未写入记录", gGet.body?.record?.priority === 3 && gGet.body?.record?.allowGlobalNonP0 === undefined, JSON.stringify(gGet.body?.record && { p: gGet.body.record.priority, extra: gGet.body.record.allowGlobalNonP0 }));
  const disPatch = await api(`/api/memories/${encodeURIComponent(idP4)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ disabled: true }) });
  const triDis = await api("/api/global-triage");
  const itDis = ((triDis.body && triDis.body.items) || []).find((x) => x.id === idP4);
  check("忽略（停用）全局条目：PATCH disabled=true，清单状态 disabled", disPatch.status === 200 && disPatch.body?.ok === true && itDis?.status === "disabled" && itDis?.disabled === true, JSON.stringify({ status: disPatch.status, s: itDis?.status }));
  const resPatch = await api(`/api/memories/${encodeURIComponent(idP4)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ disabled: false }) });
  const triRes = await api("/api/global-triage");
  const itRes = ((triRes.body && triRes.body.items) || []).find((x) => x.id === idP4);
  check("恢复启用：PATCH disabled=false 后回到 triage", resPatch.status === 200 && resPatch.body?.ok === true && itRes?.status === "triage" && itRes?.disabled === false, JSON.stringify({ status: resPatch.status, s: itRes?.status }));
  const delG = await post("/api/memories/delete", { ids: [gId] });
  const triDel = await api("/api/global-triage");
  check("删除全局条目成功且清单消失", delG.status === 200 && delG.body?.ok === true && !((triDel.body && triDel.body.items) || []).some((x) => x.id === gId), JSON.stringify(delG.body).slice(0, 140));

  // ── 4.5) 低价值/垃圾蒸馏自动清理 + P0 闸门 HTTP 级测试（用户 2026-12-20 追加：垃圾不进入清单/不占条数）──
  const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
  const runG = (args) => spawnSync(process.execPath, [cli, ...args, "--data-dir", data, "--project", proj], { encoding: "utf8" });
  const readStore = () => { const m = openMemory({ projectDir: proj, dataDir: data, detectRoot: false }); m.store.refresh(true); return m; };
  const auditNow = () => readFileSync(join(data, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const lowAdd = await mem2.add({ text: "COUNTVERIFY2 计数自愈回归，写入后即删除。", kind: "fact", scope: "global", priority: 1, skipRuleScan: true, deferEmbed: true });
  const lowId = lowAdd.id;
  const { addPendingCandidate, getPendingCandidate } = await import("../engine/p0-candidates.mjs");
  const pendGarbage = await addPendingCandidate(mem2, { text: "【记忆】规律 RAW_JSON_START memoryBlock 工作背景 原始会话残片", title: "垃圾候选", relation: "new", tags: [], scope: "project" });
  const triPurge = await api("/api/global-triage");
  const itemsAfterPurge = (triPurge.body && triPurge.body.items) || [];
  const storeAfterPurge = readStore();
  check("垃圾低价值全局条目自动删除：不进入清单、不占全局条目数", triPurge.status === 200 && !itemsAfterPurge.some((x) => x.id === lowId) && !storeAfterPurge.store.map.has(lowId) && !itemsAfterPurge.some((x) => /COUNTVERIFY2/.test(String(x.text || ""))), JSON.stringify({ inList: itemsAfterPurge.some((x) => x.id === lowId), gone: !storeAfterPurge.store.map.has(lowId) }));
  const candPurge = await api("/api/p0/candidates");
  const candsAfterPurge = (candPurge.body && candPurge.body.candidates) || [];
  check("垃圾 pending 蒸馏候选自动否决并移除：不进入候选清单/不占条数", candPurge.status === 200 && pendGarbage.ok === true && !candsAfterPurge.some((c) => c.id === pendGarbage.id) && !(await getPendingCandidate(mem2, pendGarbage.id)), JSON.stringify({ cand: candsAfterPurge.length, gone: !(await getPendingCandidate(mem2, pendGarbage.id)) }));
  check("自动清理写入审计（memory.hygiene/auto-purge）", auditNow().some((x) => x.type === "memory.hygiene" && x.action === "auto-purge" && x.ok === true), JSON.stringify(auditNow().filter((x) => x.type === "memory.hygiene").slice(-1)).slice(0, 220));
  // 新建低价值条目后、清理前直调 API 仍被引擎闸门拒绝
  const lowAdd2 = await mem2.add({ text: "COUNTVERIFY2 计数自愈回归，写入后即删除。二次", kind: "fact", scope: "project", priority: 1, skipRuleScan: true, deferEmbed: true });
  const lowId2 = lowAdd2.id;
  const lowSingle = await post("/api/memory/priority", { id: lowId2, level: 0, confirm: true });
  check("A2 单条低价值升 P0 被拒（400 code=low-value 不写库）", lowSingle.status === 400 && lowSingle.body?.code === "low-value" && Number(readStore().store.map.get(lowId2)?.priority) === 1, JSON.stringify(lowSingle.body).slice(0, 160));
  const lowBatch = await post("/api/memory/priority", { ids: [idP4, lowId2], level: 0, confirm: true });
  check("A2 混合批量升 P0 整批 400 all-or-nothing（正常条目也不写）", lowBatch.status === 400 && lowBatch.body?.code === "low-value" && Number(readStore().store.map.get(idP4)?.priority) === 4 && Number(readStore().store.map.get(lowId2)?.priority) === 1, JSON.stringify(lowBatch.body).slice(0, 160));
  const budgetUp = await post("/api/memory/priority", { ids: [idP4], level: 0, confirm: true });
  check("A7 正常批量升 P0 返回 p0Budget 评估字段且不拒超预算", budgetUp.status === 200 && budgetUp.body?.ok === true && budgetUp.body?.changed === 1 && budgetUp.body?.p0Budget && Number(budgetUp.body.p0Budget.budget) === 2700 && typeof budgetUp.body.p0Budget.over === "boolean" && typeof budgetUp.body.p0Budget.overCount === "number", JSON.stringify(budgetUp.body?.p0Budget || budgetUp.body).slice(0, 220));
  const backP4 = await post("/api/memory/priority", { id: idP4, level: 4, allowGlobalNonP0: true });
  check("恢复 idP4 为 P4 供后续用例", backP4.status === 200 && Number(readStore().store.map.get(idP4)?.priority) === 4, JSON.stringify(backP4.body).slice(0, 100));
  const lowNewPost = await post("/api/memories", { text: "COUNTVERIFY2 计数自愈回归，写入后即删除。三次", scope: "global", priority: 0, kind: "fact", confirm: true });
  check("POST /api/memories 低价值 P0 被拒（400 code=low-value）", lowNewPost.status === 400 && lowNewPost.body?.code === "low-value", JSON.stringify(lowNewPost.body).slice(0, 140));
  const lowEditP0 = await api(`/api/memories/${encodeURIComponent(idP1)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ text: "COUNTVERIFY2 计数自愈回归，写入后即删除。", confirm: true }) });
  check("A5 已有 P0 编辑为低价值文本被拒（400 code=low-value，原文不变）", lowEditP0.status === 400 && lowEditP0.body?.code === "low-value" && String(readStore().store.map.get(idP1)?.text || "").includes("TAIL-P1-END"), JSON.stringify(lowEditP0.body).slice(0, 160));
  const markP4 = await api(`/api/memories/${encodeURIComponent(idP4)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ lowValueManual: true }) });
  const blockByManual = await post("/api/memory/priority", { id: idP4, level: 0, confirm: true });
  const unmarkP4 = await api(`/api/memories/${encodeURIComponent(idP4)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ lowValueManual: false }) });
  check("A6 人工标记禁止正常条目升 P0，取消标记后恢复", markP4.status === 200 && blockByManual.status === 400 && blockByManual.body?.code === "low-value" && /人工标记/.test(String(blockByManual.body?.error || blockByManual.body?.detail || "")) && unmarkP4.status === 200 && Number(readStore().store.map.get(idP4)?.priority) === 4, JSON.stringify({ b: blockByManual.body }).slice(0, 160));
  const cliLow = runG(["priority", lowId2, "0", "--confirm"]);
  check("A9 CLI priority 低价值拒绝：退出码 4 + 输出原因 + 不写库", cliLow.status === 4 && /low-value|低价值/.test(String(cliLow.stdout || "")) && Number(readStore().store.map.get(lowId2)?.priority) === 1, `status=${cliLow.status} out=${String(cliLow.stdout || "").trim().slice(0, 140)}`);
  const triPurge2 = await api("/api/global-triage");
  check("再次 triage 自动清理 lowId2 并回到干净清单", triPurge2.status === 200 && !((triPurge2.body && triPurge2.body.items) || []).some((x) => x.id === lowId2) && !readStore().store.map.has(lowId2), JSON.stringify({ gone: !readStore().store.map.has(lowId2) }));
  // ── 跨项目分片垃圾蒸馏残留同样自动删除；有效他项目蒸馏记忆不跨域误删（用户 2026-12-20 追加）──
  const foreignPid = "f0e1d2c3b4a59687";
  const fgId = "mem:test_foreign_garbage_raw_json";
  const fvId = "mem:test_foreign_valid_distilled";
  await mem2.store.transaction((tx) => {
    tx.set(fgId, { v: 1, id: fgId, ts: Date.now(), scope: "project", projectID: foreignPid, kind: "fact", priority: 2, title: "P2 · 专题整合 RAW_JSON", text: "【记忆】专题整合：\n- <!-- RAW_JSON_START { \"memoryBlock\": \"原始会话\" }\n- RAW_JSON_END", tags: ["distilled", "p2", "记忆"] });
    tx.set(fvId, { v: 1, id: fvId, ts: Date.now(), scope: "project", projectID: foreignPid, kind: "fact", priority: 2, title: "P2 · 对客口径规则", text: "所有对客报告必须先核对数据口径与来源，禁止使用无依据推断。", tags: ["distilled", "p2", "记忆"] });
  });
  const triPurge3 = await api("/api/global-triage");
  const stF3 = readStore();
  check("跨项目分片垃圾蒸馏残留自动删除，有效他项目蒸馏记忆不跨域误删", triPurge3.status === 200 && !stF3.store.map.has(fgId) && stF3.store.map.has(fvId), JSON.stringify({ garbageGone: !stF3.store.map.has(fgId), validKept: stF3.store.map.has(fvId) }));
  check("低价值拒绝写入审计（memory.gate/low-value + cli）", auditNow().some((x) => x.type === "memory.gate" && x.action === "low-value") && auditNow().some((x) => x.type === "memory.gate" && x.action === "low-value" && x.agent === "cli" && x.ok === false), JSON.stringify(auditNow().filter((x) => x.action === "low-value").slice(-2)).slice(0, 260));

  // ── 5) MCP memory_add 全局非 P0 防护 ──
  const d = createDispatcher({ projectDir: proj, dataDir: data });
  const mcpBlocked = await d.callTool("memory_add", { text: "MCP 全局非 P0 拦截测试条目", scope: "global", priority: 2, kind: "note", q1: true, q2: true, q3: true });
  check("MCP memory_add 全局非 P0 默认拒绝", mcpBlocked.isError === true && /全局只留 P0|MCP_GLOBAL_NON_P0/.test(mcpBlocked.content?.[0]?.text || ""), (mcpBlocked.content?.[0]?.text || "").slice(0, 140));
  const mcpOk = await d.callTool("memory_add", { text: "MCP 全局非 P0 显式确认测试条目", scope: "global", priority: 2, kind: "note", q1: true, q2: true, q3: true, allowGlobalNonP0: true });
  check("MCP memory_add 带 allowGlobalNonP0=true 成功", !mcpOk.isError && /"id"\s*:\s*"mem:/.test(mcpOk.content?.[0]?.text || ""), (mcpOk.content?.[0]?.text || "").slice(0, 120));

  // ── 6) CLI add 全局非 P0 防护 ──
  const baseArgs = [cli, "add", "CLI 全局非 P0 拦截测试条目", "--scope", "global", "--priority", "2", "--q1", "--q2", "--q3", "--data-dir", data, "--project", proj];
  const cliBlocked = spawnSync(process.execPath, baseArgs, { encoding: "utf8" });
  check("CLI add --scope global 非 P0 默认拒绝（exit 1 + 全局只留 P0）", cliBlocked.status === 1 && /全局只留 P0/.test(String(cliBlocked.stdout || "")) && /拒绝/.test(String(cliBlocked.stdout || "")), `status=${cliBlocked.status} out=${String(cliBlocked.stdout || "").slice(0, 100)}`);
  const cliOk = spawnSync(process.execPath, baseArgs.concat(["--allow-global-non-p0"]), { encoding: "utf8" });
  check("CLI add 带 --allow-global-non-p0 成功（exit 0）", cliOk.status === 0, `status=${cliOk.status} out=${String(cliOk.stdout || "").slice(0, 100)} ${String(cliOk.stderr || "").slice(0, 100)}`);

  // ── 6.5) CLI 等价命令：disable / enable / forget --confirm + 删除前部分备份 + help ──
  const disCli = runG(["disable", idP4]);
  const stDis = readStore();
  check("CLI disable <id>：忽略（停用）全局条目", disCli.status === 0 && /已忽略（停用）/.test(String(disCli.stdout)) && stDis.store.map.get(idP4)?.disabled === true, `status=${disCli.status} out=${String(disCli.stdout).trim().slice(0, 140)}`);
  const enCli = runG(["enable", idP4]);
  const stEn = readStore();
  check("CLI enable <id>：恢复启用", enCli.status === 0 && /已恢复启用/.test(String(enCli.stdout)) && stEn.store.map.get(idP4)?.disabled === false, `status=${enCli.status} out=${String(enCli.stdout).trim().slice(0, 140)}`);
  const disNoId = runG(["disable"]);
  check("CLI disable 缺 id 退出码 2", disNoId.status === 2 && /用法/.test(String(disNoId.stdout)), `status=${disNoId.status} out=${String(disNoId.stdout).trim().slice(0, 120)}`);
  const fgNo = runG(["forget", idP6]);
  const stFgNo = readStore();
  check("CLI forget 缺 --confirm：退出码 2 不删库", fgNo.status === 2 && /--confirm/.test(String(fgNo.stdout)) && !!stFgNo.store.map.get(idP6), `status=${fgNo.status} out=${String(fgNo.stdout).trim().slice(0, 140)}`);
  const fgOk = runG(["forget", idP6, "--confirm"]);
  const stFgOk = readStore();
  const partialDir = join(data, "backups", "partial");
  const partialFiles = existsSync(partialDir) ? readdirSync(partialDir).filter((f) => f.startsWith("partial-") && f.endsWith(".tar.gz")) : [];
  check("CLI forget <id> --confirm：删除成功且删除前生成部分备份", fgOk.status === 0 && /已删除/.test(String(fgOk.stdout)) && /部分备份/.test(String(fgOk.stdout)) && !stFgOk.store.map.get(idP6) && partialFiles.length >= 1, `status=${fgOk.status} out=${String(fgOk.stdout).trim().slice(0, 140)} partial=${partialFiles.length}`);
  const auditG = readFileSync(join(data, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check("CLI disable/enable/forget 审计（memory.disable/enable；forget 含 confirmedBy=user:cli 与 backup=）", auditG.some((x) => x.type === "memory.disable" && x.agent === "cli" && x.ok === true) && auditG.some((x) => x.type === "memory.enable" && x.agent === "cli" && x.ok === true) && auditG.some((x) => x.type === "memory.delete" && x.agent === "cli" && x.ok === true && String(x.detail || "").includes("confirmedBy=user:cli") && String(x.detail || "").includes("backup=")), JSON.stringify(auditG.filter((x) => /memory\.(disable|enable|delete)/.test(String(x.type))).slice(-4)));
  const helpCli = runG(["help"]);
  check("CLI memory help 可执行且介绍 disable/enable/forget --confirm/p0-candidates 隔离三操作与冲突裁决", helpCli.status === 0 && ["memory disable", "memory enable", "memory forget <mem:id> --confirm", "部分备份", "--quarantine-restore", "--quarantine-reisolate", "--quarantine-promote <id|all> --confirm", "--resolve <idA>,<idB> --keep keep-a|keep-b|merge|defer|reject", "memory conflicts"].every((s) => String(helpCli.stdout).includes(s)), `status=${helpCli.status} len=${String(helpCli.stdout).length}`);

  // ── 7) GUI 静态展示断言（1.5.13 合并单表：一张表 + 类别列 + 展开多张字段表格 + CLI 等价命令）──
  const appJs = readFileSync(fileURLToPath(new URL("../gui/app.js", import.meta.url)), "utf8");
  const indexHtml = readFileSync(fileURLToPath(new URL("../gui/index.html", import.meta.url)), "utf8");
  check("app.js 唯一合并入口 btnMergedP0View/runMergedP0View；旧三入口与旧视图函数已移除", appJs.includes("btnMergedP0View") && appJs.includes("runMergedP0View") && !appJs.includes("btnGlobalTriage") && !appJs.includes("btnP0Candidates") && !appJs.includes("btnP0Conflicts") && !appJs.includes("runGlobalTriage") && !appJs.includes("runP0Candidates") && !appJs.includes("runP0Conflicts") && !appJs.includes("data-gt-toggle") && !appJs.includes("data-gt-detail") && !appJs.includes("data-pq-toggle"));
  check("app.js 合并单表（精简版）：同一张表融入四类条目 + 类别列 + 内容/标题/ID 主列", ["全局条目", "待确认候选", "已隔离候选", "待裁决冲突", "data-mv-row", "data-mv-cat", "data-mv-toggle", "data-mv-detail", "data-mv-all", "/api/global-triage", "/api/p0/candidates", "/api/p0/conflicts"].every((s) => appJs.includes(s)) && appJs.includes("全部展开") && appJs.includes("全部折叠") && appJs.includes("共 ${total} 条") && appJs.includes("内容 / 标题 / ID"));
  check("app.js 勾选列 + 表头全选 + 批量操作栏（按类别分组；7 个紧凑可见列；操作按钮网格化）", ["data-mv-check", "data-mv-check-all", "data-mv-bulk", "data-mv-clear-sel", "bulk-promote", "bulk-demote", "bulk-ignore", "bulk-restore", "bulk-delete", "bulk-confirm", "bulk-reject", "bulk-defer", "bulk-q-restore", "bulk-q-promote", "bulk-conflict-defer", "mv-bulk-grp", "mv-acts", "data-gt-level-select", "已自动排除", "不裁决方向"].every((s) => appJs.includes(s)) && !appJs.includes("bulk-conflict-keep-a") && !appJs.includes("bulk-conflict-keep-b") && !appJs.includes("bulk-conflict-merge") && !appJs.includes("bulk-conflict-reject") && !appJs.includes("data-gt-marklow") && !appJs.includes("data-gt-unmarklow"));
  check("app.js 展开状态持久化（全部展开/折叠/逐行展开在刷新后保持）：mvLoadUi/mvSaveUi/localStorage + 重新渲染恢复", appJs.includes("MV_UI_KEY") && appJs.includes("mvLoadUi") && appJs.includes("mvSaveUi") && appJs.includes("localStorage.getItem") && appJs.includes("localStorage.setItem") && appJs.includes('ui.mode === "all"') && appJs.includes("applyExpand"));
  check("app.js 内容为主列（标题小字辅助）+ 精简头部（一行摘要/预算，无重复指标 chips/工具条/CLI 大段）", ["mv-head", "mv-summary", "mv-budget", "mv-content", "mv-title-hint", "mv-meta", "mv-id-inline", "mv-opbtn", "mv-expbtn", "mv-chk", "内容 / 标题 / ID"].every((s) => appJs.includes(s)) && !appJs.includes("mv-metrics") && !appJs.includes("mv-cli-wrap") && !appJs.includes("mv-toolbar") && !appJs.includes("主题 / 标题"));
  check("app.js 低价值/垃圾蒸馏自动清理标记（lowValue 兼容展示；垃圾不进列表由服务端 purge 保证）", appJs.includes("lowValue") && appJs.includes("lowValueReason") && appJs.includes("低价值·不可升 R0 全局铁律") && appJs.includes("低价值内容，不可升为 R0 全局铁律"));
  check("index.html 1.5.13 合并界面样式（v3.1 精简）：直接子代吸顶表头 + 详情表头 static + separate + isolation + max-height + 内容 clamp + 24px 热区 + 批量分组 + 按钮统一网格 + Apple 风格", ["table.mv-grid > thead > tr > th{position:sticky", "table.mv-grid > tbody > tr > td{", ".mv-table.mv-detail-table > thead > tr > th{position:static", "isolation:isolate", "max-height:min(62vh,720px)", ".mv-clamp{", ".mv-chk-hit{", ".mv-bulk-grp{", ".mv-cap-note{", ".mv-acts{", ".mv-kv-k{", ".mv-id-inline{", ".alm-modal.wide.xwide{width:1180px}", "-apple-system"].every((s) => indexHtml.includes(s)) && indexHtml.includes(".mv-expbtn{") && !indexHtml.includes(".mv-grid thead th") && !indexHtml.includes(".mv-grid tbody td"));
  check("app.js 联合终稿v3 状态/可访问性/探测标记（rk 命名空间、MV v2、storage 监听、scrollTop、clamp、未见纳管提示、模态 dialog/aria-modal/focus trap）", ["alm.mergedP0View.v2", "MV_ACTIVE", 'addEventListener("storage"', 'rk: "g:"', 'rk: "c:"', 'rk: "q:"', 'rk: "f:"', "scrollTop", "mv-clamp", "lowValueManual", "已自动排除", "发现未纳管", 'role="dialog"', "aria-modal", "modalFocusables", "mv-cap-note"].every((s) => appJs.includes(s)));
  check("app.js 低价值条目禁用升 R0/晋升/直升（全局/候选/隔离）与已有 R0 警示", appJs.includes("低价值·不可升 R0 全局铁律") && appJs.includes("低价值·已是 R0 全局铁律") && appJs.includes("v.lowValue") && appJs.includes('if (!v.lowValue) ops.push({ label: "直接晋升 R0 全局铁律"') && appJs.includes("disabled: !textOk || c.lowValue === true"));
  check("app.js 展开行精简为 2 张字段表（基本信息/条款与依据；冲突为 冲突对比/操作与 CLI 等价命令；kv 表），去除重复 8 表", ["mv-table", "基本信息", "条款与依据", "mv-kv-k", "冲突对比", "操作与 CLI 等价命令"].every((s) => appJs.includes(s)) && !appJs.includes("评分与隔离表") && !appJs.includes("条款清单表") && !appJs.includes("冲突汇总表与判定口径") && !appJs.includes("冲突对象表") && !appJs.includes("来源引用表") && !appJs.includes("前 → 后表"));
  check("app.js 待处理行有「设为 R0/R1 铁律」确认与调用；旧铁律不给升 R0 按钮", appJs.includes("data-gt-promote") && appJs.includes("data-gt-tokens") && appJs.includes("约还可再升") && appJs.includes("p0Over=true") && appJs.includes('x.status === "legacyIron"') && appJs.includes("设为 R0/R1 铁律") && appJs.includes("/api/memory/priority"));
  check("app.js 全类别行内操作齐全并网格化（升 R0/降级 select/忽略/恢复/删除；候选确认/否决/暂缓/并存/重新隔离；隔离恢复/直接晋升；冲突保留 A/B/合并/暂缓/否决 B）", ["data-gt-level-select", "data-gt-ignore", "data-gt-restore", "data-gt-delete", "allowGlobalNonP0: true", "/api/memories/delete", "恢复启用", "忽略（停用）", 'data-p0="confirm"', 'data-p0="reject"', 'data-p0="defer"', 'data-p0="coexist"', 'data-p0="reisolate"', "data-pq-restore", "data-pq-promote", "恢复候选", "直接晋升 R0 全局铁律", "重新隔离", 'data-conf="keep-a"', 'data-conf="keep-b"', 'data-conf="merge"', 'data-conf="defer"', 'data-conf="reject"', "保留 A", "保留 B", "否决 B"].every((s) => appJs.includes(s)) && !appJs.includes("data-gt-downgrade"));
  check("app.js CLI 等价命令在详情中生成（memory priority/disable/enable/forget --confirm/p0-candidates 隔离三操作/冲突裁决）", ["CLI 等价命令", "memory priority ", "memory disable ", "memory enable ", "memory forget ", "memory p0-candidates --quarantine-restore ", "memory p0-candidates --quarantine-promote ", "memory p0-candidates --resolve ", "--keep keep-a"].every((s) => appJs.includes(s)));
  check("app.js 分层徽章/筛选/openAdd 已统一为 v7 分层（R0/R1/M/T/H/G/A，含 A 原始归档摘要与索引，不含 P9 选项）", appJs.includes("A 原始归档·摘要+证据（不自动注入）") && appJs.includes("A 原始归档·索引（不自动注入）") && appJs.includes("A 原始归档（索引）") && appJs.includes("M 项目记忆（明细）") && appJs.includes('id="filterLayer"') && !appJs.includes('[9, "P9 归档/低价值"]'));
  check("index.html 引用 app.js?v=1516 且补合并界面样式（.mv-table/.mv-pill/.mv-detail/.mv-opbar/.mv-grid/.mv-head/.mv-toolbar）", indexHtml.includes("app.js?v=1516") && indexHtml.includes(".mv-table{") && indexHtml.includes(".mv-pill{") && indexHtml.includes(".mv-detail{") && indexHtml.includes(".mv-opbar{") && indexHtml.includes(".mv-grid{") && indexHtml.includes(".mv-head{") && indexHtml.includes(".mv-toolbar{"));
} catch (err) {
  check("测试未抛异常", false, String(err && err.stack ? err.stack : err).slice(0, 600));
} finally {
  try {
    if (child) child.kill();
  } catch {}
  await wait(300);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}
if (fail) console.log("FAILS:\n" + failNames.map((x) => " - " + x).join("\n"));
console.log(fail ? `GLOBAL TRIAGE FAIL ${fail}` : "GLOBAL TRIAGE OK");
process.exit(fail ? 1 : 0);
