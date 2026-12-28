// Author: Ansel · Chen
// 沙盘测试：v7 统一分层术语 / 查询条件（terms + memory-engine + CLI + GUI API + GUI 界面静态断言），全部用临时 dataDir/project，不碰真实库。
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { layerOfRecord, layerLabel, parseLayerFilter, composeRecordFilter, LAYER_ORDER, LAYER_ALIASES } from "../engine/v7/terms.mjs";
import { openMemory } from "../engine/memory-engine.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "engine", "cli.mjs");
const GUI = join(HERE, "..", "engine", "gui-server.mjs");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
function req(port, path, method = "GET", body = "") {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(body, "utf8") : null;
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: Object.assign({ host: "127.0.0.1:" + port }, data ? { "content-type": "application/json", "content-length": data.length } : {}), timeout: 10000 }, (res) => {
      let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    r.on("error", () => resolve({ status: 0, json: null, text: "" }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, json: null, text: "" }); });
    if (data) r.write(data); r.end();
  });
}

// 1) 术语映射（R0 仅 priority 0 全局铁律；旧 P1 已确认项目铁律→R1，候选与全局域→G——分类口径不改变注入行为）
const tm = [
  [{ priority: 0, scope: "global" }, "R0"], [{ priority: 0, scope: "project" }, "R1"],
  [{ priority: 1, scope: "project" }, "R1"], [{ priority: 1, scope: "project", status: "candidate" }, "G"], [{ priority: 1, scope: "global" }, "G"], [{ priority: 1, scope: "session" }, "G"],
  [{ priority: 2, scope: "project" }, "G"], [{ priority: 4, scope: "project" }, "M"],
  [{ priority: 6, scope: "global" }, "A"], [{ layer: "T", priority: 4 }, "T"], [{ layer: "H" }, "H"],
];
check("v7 terms: P0–P6→R0/R1/M/G/A 映射（R0 仅 priority 0 全局；旧 P1 已确认项目→R1、候选/全局/会话→G）与显式 layer", tm.every(([r, want]) => layerOfRecord(r) === want) && layerLabel("R0") === "R0 全局铁律" && layerLabel("R1") === "R1 项目铁律" && layerLabel("M") === "M 项目记忆" && layerLabel("A") === "A 原始归档" && LAYER_ORDER.length === 7 && LAYER_ALIASES.R0.includes("全局铁律"));
const pfP0 = parseLayerFilter("P0"), pfP1 = parseLayerFilter("P1"), pfCN = parseLayerFilter("全局铁律"), pfM = parseLayerFilter("M"), pfBad = parseLayerFilter("不存在层"), pfAll = parseLayerFilter("all");
check("v7 terms: 查询条件解析（P0→R0,R1 / P1→R1,G / 中文 / M / 无效 / all）", pfP0.ok && pfP0.layers.join(",") === "R0,R1" && pfP1.ok && pfP1.layers.join(",") === "R1,G" && pfCN.layers.join(",") === "R0" && pfM.layers.join(",") === "M" && pfBad.ok === false && pfBad.error === "invalid-layer" && pfAll.layers === null);
const mf = composeRecordFilter({ layer: "M", kind: "fact", status: "active" });
const cfScope = composeRecordFilter({ condScope: "project" });
const cfTagMulti = composeRecordFilter({ tag: "ops+caliber" });
const cfBadKey = composeRecordFilter({ bogus: "x" });
const cfBadStatus = composeRecordFilter({ status: "weird" });
const cfBadScope = composeRecordFilter({ scope: "planet" });
const cfTitle = composeRecordFilter({ title: "口径" });
check("v7 terms: 条件内容组合（layer+kind+status / condScope / tag 多值+ / title）", mf.ok && mf.match({ priority: 4, kind: "fact" }) === true && mf.match({ priority: 2, kind: "fact" }) === false && mf.match({ priority: 4, kind: "fact", disabled: true }) === false && cfScope.ok && cfScope.match({ priority: 4, scope: "project" }) === true && cfScope.match({ priority: 4, scope: "global" }) === false && cfTagMulti.ok && cfTagMulti.match({ priority: 4, tags: ["ops", "caliber"] }) === true && cfTagMulti.match({ priority: 4, tags: ["ops"] }) === false && cfTitle.ok && cfTitle.match({ priority: 4, title: "口径M" }) === true && cfTitle.match({ priority: 4, title: "其他" }) === false);
check("v7 terms: 未知条件键/非法 status/非法 scope 明确报错（不静默放宽）", cfBadKey.ok === false && cfBadKey.error === "invalid-condition-key" && cfBadStatus.ok === false && cfBadStatus.error === "invalid-condition-value" && cfBadScope.ok === false && cfBadScope.error === "invalid-condition-value");

// 2) memory-engine 查询函数：search/list 的 layer / condition 过滤（临时沙盘）
const tmp = mkdtempSync(join(tmpdir(), "v7-terms-"));
const dataDir = join(tmp, "data"), projDir = join(tmp, "proj");
mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
const addM = await mem.add({ text: "沙盘口径：渠道统计只按线上口径汇总，不得混入线下推断。", title: "口径M", kind: "fact", priority: 4, scope: "project", tags: ["ops", "caliber"] });
const addG = await mem.add({ text: "沙盘蒸馏：周报先结论后依据，这是长期偏好。", title: "蒸馏G", kind: "note", priority: 2, scope: "project", tags: ["distill", "weekly"] });
const all4 = await mem.list({ scope: "all", limit: 50 });
const listM = await mem.list({ scope: "all", limit: 50, layer: "M" });
const listG = await mem.list({ scope: "all", limit: 50, layer: "G" });
const listLegacy = await mem.list({ scope: "all", limit: 50, layer: "P4" });
const searchM = await mem.search("渠道统计", { scope: "all", layer: "M" });
const searchG = await mem.search("渠道统计", { scope: "all", layer: "G" });
const condBad = await mem.list({ scope: "all", layer: "不存在的层" });
const listScope = await mem.list({ scope: "all", limit: 50, condScope: "project" });
const listTitle = await mem.list({ scope: "all", limit: 50, title: "口径" });
const listTag = await mem.list({ scope: "all", limit: 50, tag: "ops+caliber" });
const listTagMiss = await mem.list({ scope: "all", limit: 50, tag: "ops+none" });
const listBadKey = await mem.list({ scope: "all", bogus: "x" });
const condList = await mem.list({ scope: "all", limit: 50, layer: "M", kind: "fact", status: "active" });
check("memory-engine: list({layer:M/G/P4}) 返回对应分层", !!addM.id && !!addG.id && all4.items.length >= 2 && listM.items.length >= 1 && listM.items.every((r) => layerOfRecord(r) === "M") && listG.items.length >= 1 && listG.items.every((r) => layerOfRecord(r) === "G") && listLegacy.items.length === listM.items.length && Array.isArray(listM.layers) === false && listM.layers && listM.layers.M >= 1);
check("memory-engine: search(query,{layer}) 条件过滤 + 无效 layer 拒绝", searchM.hits.length >= 1 && searchM.hits.every((h) => layerOfRecord(h.record) === "M") && searchG.hits.length === 0 && condBad.error === "invalid-layer" && Array.isArray(condBad.items) && condBad.items.length === 0);
check("memory-engine: condScope/title/tag 多值(+) 与未知键拒绝", listScope.items.length >= 2 && listScope.items.every((r) => r.scope === "project") && listTitle.items.length === 1 && listTitle.items[0].title === "口径M" && listTag.items.length === 1 && listTag.items[0].title === "口径M" && listTagMiss.items.length === 0 && listBadKey.error === "invalid-condition-key");
const st = await mem.stats();
check("memory-engine: stats().layers 按 v7 分层计数", st.layers && st.layers.M >= 1 && st.layers.G >= 1 && Object.keys(st.layers).sort().join(",") === [...LAYER_ORDER].sort().join(","));
check("memory-engine: 条件组合 layer+kind+status", condList.items.length >= 1 && condList.items.every((r) => layerOfRecord(r) === "M" && r.kind === "fact" && r.disabled !== true));

// 3) CLI 沙盘：list/search/stats 的 layer / condition（子进程只带临时 data-dir/project）
const baseArgs = ["--data-dir", dataDir, "--project", projDir];
const runCli = (args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 30000 });
  let j = null; try { j = JSON.parse(String(r.stdout || "")); } catch {}
  return { status: r.status, out: String(r.stdout || ""), err: String(r.stderr || ""), json: j };
};
const cliListM = runCli(["list", "--layer", "M", ...baseArgs, "--json"]);
const cliListG = runCli(["list", "--layer", "G", ...baseArgs, "--json"]);
const cliCond = runCli(["list", "--condition", "layer=M,kind=fact,status=active", ...baseArgs, "--json"]);
const cliScope = runCli(["list", "--condition", "layer=M,scope=project,tag=ops+caliber", ...baseArgs, "--json"]);
const cliBad = runCli(["list", "--layer", "nope", ...baseArgs]);
const cliBadCond = runCli(["list", "--condition", "foo=bar", ...baseArgs]);
const cliStats = runCli(["stats", ...baseArgs, "--json"]);
const cliText = runCli(["list", ...baseArgs]);
const cliSearchM = runCli(["search", "渠道统计", "--layer", "M", ...baseArgs, "--json"]);
const cliSearchG = runCli(["search", "渠道统计", "--layer", "G", ...baseArgs, "--json"]);
const cliSearchCond = runCli(["search", "渠道统计", "--condition", "layer=M,title=口径", ...baseArgs, "--json"]);
check("CLI: list --layer M/G 与 --condition 条件内容（临时沙盘，严格断言 priority/layer）", cliListM.status === 0 && cliListM.json && cliListM.json.items.length >= 1 && cliListM.json.items.every((x) => x.priority === 4 && layerOfRecord(x) === "M") && cliListG.status === 0 && cliListG.json && cliListG.json.items.every((x) => layerOfRecord(x) === "G" && x.priority === 2) && cliCond.status === 0 && cliCond.json && cliCond.json.items.every((x) => layerOfRecord(x) === "M" && x.kind === "fact") && cliScope.status === 0 && cliScope.json && cliScope.json.items.length === 1 && cliScope.json.items[0].title === "口径M");
check("CLI: search --layer / --condition 过滤", cliSearchM.status === 0 && cliSearchM.json && cliSearchM.json.hits.length >= 1 && cliSearchM.json.hits.every((h) => layerOfRecord(h.record) === "M") && cliSearchG.status === 0 && cliSearchG.json && cliSearchG.json.hits.length === 0 && cliSearchCond.status === 0 && cliSearchCond.json && cliSearchCond.json.hits.length >= 1);
check("CLI: 无效 --layer / 未知条件键退出码 2 且输出图例或错误；list 文本为 v7 分层标签", cliBad.status === 2 && /R0 全局铁律/.test(cliBad.out) && /分层条件无效/.test(cliBad.out) && cliBadCond.status === 2 && /invalid-condition-key/.test(cliBadCond.out) && cliText.status === 0 && /R0 全局铁律/.test(cliText.out) && /\[M 项目记忆\]/.test(cliText.out));
check("CLI: stats 输出/JSON 含 layers 分层计数", cliStats.status === 0 && cliStats.json && cliStats.json.layers && cliStats.json.layers.M >= 1 && cliStats.json.layers.G >= 1);

// 4) GUI API 沙盘：真实 gui-server 子进程（随机端口 + 临时 dataDir/project + --no-auth）
const port = await freePort();
const child = spawn(process.execPath, [GUI, "--backend-only", "--port", String(port), "--data-dir", dataDir, "--project", projDir, "--no-auth"], { stdio: "ignore", windowsHide: true });
try {
  let ready = false;
  for (let i = 0; i < 80; i++) { const h = await req(port, "/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
  check("GUI API: 沙盘后端启动", ready === true, "port=" + port);
  if (ready) {
    const aM = await req(port, "/api/memories?scope=all&all=1&layer=M&limit=50");
    const aG = await req(port, "/api/memories?scope=all&all=1&layer=G&limit=50");
    const aCond = await req(port, "/api/memories?scope=all&all=1&condition=" + encodeURIComponent("layer=M,kind=fact,status=active"));
    const aTag = await req(port, "/api/memories?scope=all&all=1&condition=" + encodeURIComponent("layer=M,tag=ops+caliber"));
    const aScope = await req(port, "/api/memories?scope=all&all=1&condition=" + encodeURIComponent("layer=M,scope=project"));
    const aTitle = await req(port, "/api/memories?scope=all&all=1&condition=" + encodeURIComponent("layer=M,title=口径"));
    const aBad = await req(port, "/api/memories?scope=all&layer=" + encodeURIComponent("不存在层"));
    const aBadCond = await req(port, "/api/memories?scope=all&all=1&condition=" + encodeURIComponent("foo=bar"));
    const aSearch = await req(port, "/api/memories?scope=all&q=" + encodeURIComponent("渠道统计") + "&layer=M");
    const aStats = await req(port, "/api/stats?all=1");
    check("GUI API: /api/memories 支持 layer / condition（scope/tag 多值/title）并返回 layer+layerLabel", aM.status === 200 && aM.json && aM.json.items.length >= 1 && aM.json.items.every((x) => layerOfRecord(x) === "M" && x.layer === "M" && x.layerLabel === "M 项目记忆") && aG.status === 200 && aG.json && aG.json.items.every((x) => layerOfRecord(x) === "G" && x.layer === "G") && aCond.status === 200 && aCond.json && aCond.json.items.every((x) => layerOfRecord(x) === "M" && x.kind === "fact") && aTag.status === 200 && aTag.json && aTag.json.items.length === 1 && aTag.json.items[0].title === "口径M" && aScope.status === 200 && aScope.json && aScope.json.items.every((x) => x.scope === "project") && aTitle.status === 200 && aTitle.json && aTitle.json.items.length === 1);
    check("GUI API: 无效 layer 400 invalid-layer；未知条件键 400 invalid-condition；搜索 layer 过滤；stats 含 v7 分层计数", aBad.status === 400 && aBad.json && aBad.json.error === "invalid-layer" && aBadCond.status === 400 && aBadCond.json && aBadCond.json.error === "invalid-condition" && aBadCond.json.code === "invalid-condition-key" && aSearch.status === 200 && aSearch.json && aSearch.json.items.length >= 1 && aSearch.json.items.every((x) => layerOfRecord(x) === "M") && aStats.status === 200 && aStats.json && aStats.json.layers && aStats.json.layers.M >= 1 && aStats.json.layers.G >= 1 && aStats.json.layerLabels && aStats.json.layerLabels.R0 === "R0 全局铁律");
  }
} finally {
  try { child.kill(); } catch {}
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 5) GUI 界面层（静态 DOM/文案断言）：记忆叫法、分层筛选下拉、条件输入、徽章与合并视图均统一 v7
const appJs = readFileSync(join(HERE, "..", "gui", "app.js"), "utf8");
const indexHtml = readFileSync(join(HERE, "..", "gui", "index.html"), "utf8");
const labels = ["R0 全局铁律", "R1 项目铁律", "M 项目记忆", "T 场景策略", "H 用户画像", "G 治理与蒸馏", "A 原始归档"];
check("GUI 界面层: 记忆分层文案/徽章/筛选下拉/条件输入/合并视图统一 v7，旧记忆叫法已移除", labels.every((l) => appJs.includes(l)) && ['id="filterLayer"', '<option value="R0">R0 全局铁律</option>', '<option value="R1">R1 项目铁律</option>', '<option value="M">M 项目记忆</option>', '<option value="T">T 场景策略</option>', '<option value="H">H 用户画像</option>', '<option value="G">G 治理与蒸馏</option>', '<option value="A">A 原始归档</option>', 'id="filterCondition"', "layerChip(", "layerLabelByPrio", "设为 R0/R1 铁律", "降为 M 项目记忆（明细）", "R0/R1 铁律清单与候选", "A 原始归档（索引）", "低价值·不可升 R0 全局铁律"].every((s) => appJs.includes(s)) && ["铁律P0", "设为铁律 P0", "P6 索引/归档", "P5 摘要+证据", "低价值·不可升 P0", "P0 铁律（每轮 system 注入）"].every((s) => !appJs.includes(s)));
check("GUI 界面层: 表单优先级/确认标题/徽章/合并预览与 terms 分层函数一致（R0 仅 priority 0 全局；P1 项目→R1、全局/候选→G）", ["function layerLabelByPrio(p, scope)", 'if (n <= 0) return scope === "global" ? "R0 全局铁律" : scope ? "R1 项目铁律" : "R0 全局铁律 / R1 项目铁律"', 'if (n === 1) return scope === "project" ? "R1 项目铁律" : scope ? "G 治理与蒸馏" : "R1 项目铁律 / G 治理与蒸馏"', 'if (n === 1) return sc === "project" ? "R1" : "G"', "R1 项目铁律（项目）/ G 治理与蒸馏（全局等，按需召回）", '"设为 " + (priority === 0 ? "R0/R1 铁律" : "R1 项目铁律 / G 治理与蒸馏")', "layerLabelByPrio(curPrio, \"global\")", "prioText(x.priority, x.scope)", "分类口径，不改变注入行为"].every((s) => appJs.includes(s)) && ["G 治理与蒸馏·规律（按需召回）", '"设为 " + (priority === 0 ? "R0/R1 铁律" : "G 治理与蒸馏")', "插件 P0 漂移"].every((s) => !appJs.includes(s)));
check("GUI 界面层: index.html 分层文案/列头", indexHtml.includes("H 用户画像 / R0 全局铁律") && indexHtml.includes("分层（v7）"));

console.log(fail === 0 ? "V7 LAYER TERMS OK" : "V7 LAYER TERMS FAIL " + fail);
process.exitCode = fail ? 1 : 0;
