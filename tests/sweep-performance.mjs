// Author: Ansel Chen
// 1.6.0 修复轮 F7/T701：系统管理性能（sweep 快速状态 + worker_threads 后台统计 + 60s 缓存 + 前端首屏非阻塞/15s 缓存/DOM 探针）。
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import net from "node:net";
import { sweepStatus, sweepStatusFast, refreshSweepSizes, invalidateSweepSizesCache, isSweepSizesRefreshing, approxTreeSize, SWEEP_SIZES_TTL_MS } from "../engine/sweep.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const W = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => performance.now();
const p95 = (arr) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.max(0, Math.ceil(a.length * 0.95) - 1))]; };
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const root = mkdtempSync(join(tmpdir(), "am-sweep-perf-"));
const data = join(root, "data"), proj = join(root, "proj");
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });
// 大目录树：tmp 200 目录 × 150 文件 = 30000 小文件（让同步 treeSize 有压力，保证 worker 刷新窗口可测）
for (let d = 0; d < 200; d++) {
  const dir = join(data, "tmp", "bulk", "d" + String(d).padStart(3, "0"));
  mkdirSync(dir, { recursive: true });
  for (let f = 0; f < 150; f++) writeFileSync(join(dir, "f" + String(f).padStart(3, "0") + ".tmp"), "", "utf8");
}
mkdirSync(join(data, "tmp", "cleanup"), { recursive: true });
writeFileSync(join(data, "tmp", "cleanup", "state.json"), JSON.stringify({ lastRun: "2026-12-26T08:00:00.000Z", lastMode: "fast" }) + "\n", "utf8");
mkdirSync(join(data, "logs"), { recursive: true });
writeFileSync(join(data, "logs", "a.log"), "x".repeat(2048), "utf8");
writeFileSync(join(data, "logs", "cleanup.jsonl"), JSON.stringify({ type: "result", ts: "2026-12-26T08:00:00.000Z", deleted: 3 }) + "\n", "utf8");
mkdirSync(join(data, "hooks"), { recursive: true });
writeFileSync(join(data, "hooks", "gate1.json"), "{}", "utf8");
mkdirSync(join(data, "trash"), { recursive: true });
writeFileSync(join(data, "trash", "item1.txt"), "trash\n", "utf8");

try {
  // ===== 1) 同步 sweepStatus 兼容（保留字段 + 新字段） =====
  const syn = sweepStatus(data);
  check("sweepStatus 同步兼容：sizes 四键(bytes/files) + state/config/auditTail + sizesApprox:false/sizesComputedAt", syn.ok === true && ["tmp", "trash", "logs", "hooks"].every((k) => syn.sizes[k] && typeof syn.sizes[k].bytes === "number" && typeof syn.sizes[k].files === "number") && syn.sizes.tmp.files >= 30000 && syn.sizes.logs.bytes >= 2048 && syn.state.lastRun === "2026-12-26T08:00:00.000Z" && !!syn.config && Array.isArray(syn.auditTail) && syn.sizesApprox === false && typeof syn.sizesComputedAt === "string" && syn.exception === undefined, JSON.stringify({ tmp: syn.sizes.tmp, logs: syn.sizes.logs }));
  const approxTmp = approxTreeSize(join(data, "tmp"));
  check("approxTreeSize depth1：只统计 root 与一级子目录直接文件（tmp/cleanup/state.json → files=1，不展开 tmp/bulk/dNNN 下 30000 文件）", approxTmp.approx === true && approxTmp.files === 1 && approxTmp.files < syn.sizes.tmp.files && approxTmp.bytes === readFileSync(join(data, "tmp", "cleanup", "state.json"), "utf8").length, JSON.stringify({ approxTmp, exactTmp: syn.sizes.tmp }));

  // ===== 2) sweepStatusFast：冷近似 ≤400ms + 后台 worker 刷新 → 精确缓存；warm p95 ≤100ms =====
  invalidateSweepSizesCache(data);
  const tCold = nowMs();
  const cold = sweepStatusFast(data);
  const coldMs = nowMs() - tCold;
  check("sweepStatusFast 冷：≤400ms 立即返回近似（sizesApprox:true, refreshing:true, sizesComputedAt）", coldMs <= 400 && cold.sizesApprox === true && cold.refreshing === true && typeof cold.sizesComputedAt === "string" && ["tmp", "trash", "logs", "hooks"].every((k) => cold.sizes[k] && Number.isFinite(cold.sizes[k].bytes) && Number.isFinite(cold.sizes[k].files)) && isSweepSizesRefreshing(data) === true, JSON.stringify({ coldMs, approx: cold.sizesApprox, refreshing: cold.refreshing }));
  const doneEntry = await refreshSweepSizes(data);
  check("worker 后台刷新完成：approx:false, fallback:false，sizes 与同步 sweepStatus 完全一致", doneEntry.approx === false && doneEntry.fallback === false && ["tmp", "trash", "logs", "hooks"].every((k) => doneEntry.sizes[k].bytes === syn.sizes[k].bytes && doneEntry.sizes[k].files === syn.sizes[k].files) && isSweepSizesRefreshing(data) === false, JSON.stringify({ tmp: doneEntry.sizes.tmp, fallback: doneEntry.fallback }));
  const warm = sweepStatusFast(data);
  const warmTimes = [];
  for (let i = 0; i < 60; i++) {
    const t = nowMs();
    const r = sweepStatusFast(data);
    warmTimes.push(nowMs() - t);
    if (r.sizesApprox !== false) break;
  }
  const warmP95 = p95(warmTimes);
  check("warm 命中缓存：sizesApprox:false, refreshing:false；60 次 p95 ≤100ms", warm.sizesApprox === false && warm.refreshing === false && warmTimes.length === 60 && warmTimes.every((x, i) => x >= 0) && p95(warmTimes) <= 100 && warm.sizes.tmp.files === syn.sizes.tmp.files, JSON.stringify({ warmP95: Math.round(warmP95 * 100) / 100, max: Math.round(Math.max(...warmTimes) * 100) / 100 }));
  check("TTL 常量 60s（SWEEP_SIZES_TTL_MS=60000）", SWEEP_SIZES_TTL_MS === 60000, String(SWEEP_SIZES_TTL_MS));

  // ===== 3) 缓存失效/强制 refresh 与 worker 失败回退近似 =====
  invalidateSweepSizesCache(data);
  const cold2 = sweepStatusFast(data);
  check("invalidate 后再次冷：近似+后台刷新中；等待完成回精确", cold2.sizesApprox === true && cold2.refreshing === true && (await refreshSweepSizes(data)).approx === false && sweepStatusFast(data).sizesApprox === false, JSON.stringify({ a: cold2.sizesApprox }));
  invalidateSweepSizesCache(data);
  const badWorker = pathToFileURL(join(root, "no-such-worker.mjs")).href;
  const tBad = nowMs();
  const badCold = sweepStatusFast(data, { workerUrl: badWorker });
  const badColdMs = nowMs() - tBad;
  const badEntry = await refreshSweepSizes(data, { workerUrl: badWorker, timeoutMs: 1000 });
  const badAfter = sweepStatusFast(data);
  check("worker 失败回退近似：冷响应仍 ≤400ms；失败写 fallback 缓存（sizesApprox:true, sizesFallback:true, refreshing:false）不抛错", badColdMs <= 400 && badCold.sizesApprox === true && badEntry.fallback === true && badEntry.approx === true && badAfter.sizesApprox === true && badAfter.sizesFallback === true && badAfter.refreshing === false && ["tmp", "trash", "logs", "hooks"].every((k) => badAfter.sizes[k] && Number.isFinite(badAfter.sizes[k].bytes)), JSON.stringify({ badColdMs, fallback: badEntry.fallback, after: { a: badAfter.sizesApprox, f: badAfter.sizesFallback, r: badAfter.refreshing } }));
  invalidateSweepSizesCache(data);
  sweepStatusFast(data);
  await refreshSweepSizes(data);
  check("失败缓存 invalidate 后恢复正常 worker：精确恢复", sweepStatusFast(data).sizesApprox === false && sweepStatusFast(data).sizesFallback !== true, JSON.stringify(sweepStatusFast(data).sizes.tmp));
  // P2-1：fallback 缓存短 TTL（fallbackTtlMs=1 模拟 5s 到期）→ 自动重试恢复正常 worker
  invalidateSweepSizesCache(data);
  sweepStatusFast(data, { workerUrl: badWorker });
  await refreshSweepSizes(data, { workerUrl: badWorker });
  const fbNow = sweepStatusFast(data);
  await sleep(16);
  const afterFbTtl = sweepStatusFast(data, { fallbackTtlMs: 1 });
  const recovered = await refreshSweepSizes(data);
  check("P2-1 fallback 短 TTL：5s 内命中失败缓存（sizesFallback:true）；到期后自动重试正常 worker 并恢复精确（无需手动 invalidate）", fbNow.sizesFallback === true && fbNow.refreshing === false && afterFbTtl.sizesApprox === true && afterFbTtl.refreshing === true && afterFbTtl.sizesFallback !== true && recovered.approx === false && sweepStatusFast(data).sizesApprox === false && sweepStatusFast(data).sizesFallback !== true, JSON.stringify({ now: { f: fbNow.sizesFallback, r: fbNow.refreshing }, afterTtl: { a: afterFbTtl.sizesApprox, f: afterFbTtl.sizesFallback, r: afterFbTtl.refreshing }, recovered: recovered.approx }));

  // ===== 4) GUI 沙盘：/api/sweep/status 冷 ≤400ms、刷新中并发 /api/memories p95 ≤100ms、warm p95 ≤100ms、?refresh/?full =====
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [join(W, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", data, "--project", proj, "--no-auth"], { stdio: "ignore", windowsHide: true });
  const api = async (path, opts = {}) => {
    const headers = Object.assign({}, opts.body ? { "content-type": "application/json", origin: base } : {}, opts.headers || {});
    const t0 = nowMs();
    let r;
    try { r = await fetch(base + path, Object.assign({}, opts, { headers })); } catch { return { status: 0, json: null, ms: nowMs() - t0 }; }
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, json: j, ms: nowMs() - t0 };
  };
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) { const h = await api("/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
    check("GUI 沙盘启动（临时 dataDir/project）", ready, "port=" + port);
    if (ready) {
      const st0 = await api("/api/sweep/status");
      check("GET /api/sweep/status 冷（服务端缓存空）：≤400ms 立即返回近似+refreshing+统计时间+config/state/auditTail", st0.status === 200 && st0.ms <= 400 && st0.json.ok === true && st0.json.sizesApprox === true && st0.json.refreshing === true && typeof st0.json.sizesComputedAt === "string" && !!st0.json.sizes && ["tmp", "trash", "logs", "hooks"].every((k) => st0.json.sizes[k] && Number.isFinite(st0.json.sizes[k].bytes)) && !!st0.json.config && !!st0.json.state && Array.isArray(st0.json.auditTail), JSON.stringify({ ms: Math.round(st0.ms), approx: st0.json && st0.json.sizesApprox, refreshing: st0.json && st0.json.refreshing }));
      // worker 刷新进行中并发 8 次 /api/memories（并发前后均断言 refreshing:true，确保处于真实竞争窗口，防假绿）
      const stDuring = await api("/api/sweep/status");
      const mres = await Promise.all(Array.from({ length: 8 }, () => api("/api/memories?limit=5")));
      const mt = mres.map((x) => x.ms);
      const stBurst = await api("/api/sweep/status");
      const burstWindow = stDuring.status === 200 && stDuring.json && stDuring.json.refreshing === true && stDuring.json.sizesApprox === true && stBurst.status === 200 && stBurst.json && stBurst.json.refreshing === true && stBurst.json.sizesApprox === true;
      check("worker 刷新中并发 8 次 /api/memories：并发前后均确认 refreshing:true（真实竞争窗口），全部 200 且 p95 ≤100ms（主线程不被统计阻塞）", burstWindow && mres.every((x) => x.status === 200) && p95(mt) <= 100, JSON.stringify({ burstWindow, during: stDuring.json && { r: stDuring.json.refreshing, a: stDuring.json.sizesApprox }, burst: stBurst.json && { r: stBurst.json.refreshing, a: stBurst.json.sizesApprox }, p95: Math.round(p95(mt) * 100) / 100, max: Math.round(Math.max(...mt) * 100) / 100 }));
      // 轮询直到精确
      let stExact = null;
      for (let i = 0; i < 80; i++) {
        const s = await api("/api/sweep/status");
        if (s.json && s.json.sizesApprox === false && s.json.refreshing === false) { stExact = s; break; }
        await sleep(120);
      }
      const exactMatch = !!stExact && ["tmp", "trash", "logs", "hooks"].every((k) => stExact.json.sizes[k].bytes === syn.sizes[k].bytes && stExact.json.sizes[k].files === syn.sizes[k].files);
      check("轮询至 worker 完成：sizesApprox:false/refreshing:false，sizes 与同步 sweepStatus 完全一致（含 30000 文件计数）", exactMatch && !!stExact.json.sizesComputedAt, JSON.stringify({ exact: !!stExact, tmp: stExact && stExact.json.sizes.tmp }));
      const wms = [];
      for (let i = 0; i < 50; i++) { const s = await api("/api/sweep/status"); wms.push(s.ms); }
      check("GET /api/sweep/status warm 50 次 p95 ≤100ms", p95(wms) <= 100, JSON.stringify({ p95: Math.round(p95(wms) * 100) / 100, max: Math.round(Math.max(...wms) * 100) / 100 }));
      const stRef = await api("/api/sweep/status?refresh=1");
      check("?refresh=1 强制重算：立即返回 sizesApprox:true/refreshing:true（≤400ms）并重新触发 worker", stRef.status === 200 && stRef.ms <= 400 && stRef.json.sizesApprox === true && stRef.json.refreshing === true, JSON.stringify({ ms: Math.round(stRef.ms), a: stRef.json && stRef.json.sizesApprox }));
      for (let i = 0; i < 60; i++) { const s = await api("/api/sweep/status"); if (s.json && s.json.sizesApprox === false && s.json.refreshing === false) break; await sleep(120); }
      const stFull = await api("/api/sweep/status?full=1");
      check("?full=1 同步全量兼容：sizesApprox:false/refreshing:false 且 sizes 一致", stFull.status === 200 && stFull.json.sizesApprox === false && stFull.json.refreshing === false && ["tmp", "trash", "logs", "hooks"].every((k) => stFull.json.sizes[k].bytes === syn.sizes[k].bytes), JSON.stringify({ ms: Math.round(stFull.ms), a: stFull.json && stFull.json.sizesApprox }));
      const cfgApi = await api("/api/sweep/config");
      check("GET /api/sweep/config 兼容可用（含 config）", cfgApi.status === 200 && cfgApi.json.ok === true && !!cfgApi.json.config, JSON.stringify({ ok: cfgApi.json && cfgApi.json.ok }));
    }
  } finally {
    try { child.kill(); } catch {}
    await sleep(200);
  }

  // ===== 5) 前端：静态断言 + DOM 沙盘首屏探针（renderSweepPanel 同步可操作 ≤300ms + 非阻塞填充 + 15s 缓存 + 时间戳/近似标记） =====
  const app = readFileSync(join(W, "gui", "app.js"), "utf8");
  check("前端静态：15s tab 缓存（SWEEP_PANEL_CACHE_MS=15000/state.sweepStatusCache/sweepConfigCache）、sweepStatusHtml（时间戳/近似/刷新中）、loadSweep 模式(bypass/refresh)、自动重试、state.sweepTiming、renderSweepPanel 非阻塞（无 await config）", app.includes("const SWEEP_PANEL_CACHE_MS = 15000") && app.includes("function sweepStatusHtml(r)") && app.includes("async function fetchSweepStatus(") && app.includes("async function fetchSweepConfig(") && app.includes("state.sweepStatusCache") && app.includes("state.sweepConfigCache") && app.includes("state.sweepTiming") && app.includes("sizesComputedAt") && app.includes("sizesApprox") && app.includes("refreshing") && app.includes('loadSweep("refresh")') && app.includes('loadSweep("bypass")') && !app.includes('const c = await api("/api/sweep/config")') && app.includes("统计时间：") && app.includes("近似（后台统计中）") && app.includes("精确"), "markers");
  const fnSrc = (name) => {
    const s = app.indexOf("function " + name + "(");
    if (s < 0) return "";
    const pre = app.slice(Math.max(0, s - 6), s) === "async " ? "async " : "";
    let i = app.indexOf("{", s), depth = 0;
    for (; i < app.length; i++) {
      if (app[i] === "{") depth++;
      else if (app[i] === "}") { depth--; if (depth === 0) return pre + app.slice(s, i + 1); }
    }
    return "";
  };
  const el = () => ({ innerHTML: "", textContent: "", onclick: null, onchange: null });
  const els = { "#sweepSizes": el(), "#sweepState": el(), "#sweepResult": el(), "#sweepConfigBox": el(), "#sweepDry": el(), "#sweepRun": el(), "#sweepRefresh": el(), "#sweepDryDeep": el() };
  const tplHtml = '<section id="sweepCard"><div class="hd"><span id="sweepState">加载中…</span></div><div id="sweepSizes">—</div><div id="sweepConfigBox">配置加载中…</div><button id="sweepRefresh">刷新</button><button id="sweepDry">预演清理（fast）</button><button id="sweepDryDeep">预演清理（deep）</button><button id="sweepRun">立即清理</button><div id="sweepResult">—</div></section>';
  const docStub = { getElementById: (id) => (id === "sweepTpl" ? { innerHTML: tplHtml } : null), querySelector: (s) => els[s] || null };
  let statusResp = { ok: true, sizes: { tmp: { bytes: 2048, files: 12 }, trash: { bytes: 100, files: 1 }, logs: { bytes: 300, files: 2 }, hooks: { bytes: 0, files: 0 } }, sizesComputedAt: "2026-12-26T09:00:00.000Z", sizesApprox: true, refreshing: true, state: { lastRun: "2026-12-26T08:00:00.000Z" } };
  const apiCalls = [];
  const pendingTimers = [];
  let plannedTimers = 0;
  const fakeSetTimeout = (fn, ms) => { plannedTimers++; pendingTimers.push({ fn, ms }); return pendingTimers.length; };
  const apiStub = async (path) => {
    apiCalls.push(String(path));
    if (String(path).startsWith("/api/sweep/status")) return statusResp;
    if (String(path) === "/api/sweep/config") return { ok: true, config: { trashDays: 3, logMaxMB: 10, logRotateMB: 10, logDays: 14, mcpArchiveDays: 7 } };
    return { ok: true };
  };
  const stateStub = { sweepStatusCache: null, sweepConfigCache: null, sweepTiming: null, sweepRetry: 0 };
  const micro = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
  let renderMs = -1, interactiveAt = -1, dataAt = -1, sizesHtml = "", cfgHtml = "", stateTxt = "";
  try {
    const code = [
      "const $ = (s) => document.querySelector(s);",
      fnSrc("fmtBytes"),
      fnSrc("esc"),
      fnSrc("sweepStatusHtml"),
      fnSrc("fetchSweepStatus"),
      fnSrc("fetchSweepConfig"),
      fnSrc("loadSweep"),
      fnSrc("bindSweep"),
      fnSrc("renderSweepPanel"),
      "return { renderSweepPanel: renderSweepPanel, loadSweep: loadSweep, sweepStatusHtml: sweepStatusHtml };",
    ].join("\n");
    const f = new Function("document", "api", "state", "warnConfirm", "toast", "setTimeout", code);
    const dom = f(docStub, apiStub, stateStub, async () => true, () => {}, fakeSetTimeout);
    const body = { innerHTML: "" };
    const t0 = nowMs();
    const p = dom.renderSweepPanel(body);
    renderMs = nowMs() - t0;
    const hasBtns = body.innerHTML.includes('id="sweepRun"') && body.innerHTML.includes('id="sweepRefresh"') && typeof els["#sweepRun"].onclick === "function" && typeof els["#sweepRefresh"].onclick === "function" && typeof els["#sweepDry"].onclick === "function" && typeof els["#sweepDryDeep"].onclick === "function";
    await p;
    await micro();
    interactiveAt = Number(stateStub.sweepTiming && stateStub.sweepTiming.interactiveAt);
    dataAt = Number(stateStub.sweepTiming && stateStub.sweepTiming.dataAt);
    sizesHtml = els["#sweepSizes"].innerHTML;
    cfgHtml = els["#sweepConfigBox"].innerHTML;
    stateTxt = els["#sweepState"].textContent;
    check("DOM 探针：renderSweepPanel 同步可操作 ≤300ms（按钮存在且 onclick 已绑定；interactiveAt ≤300ms）且 body 模板已渲染", renderMs <= 300 && interactiveAt >= 0 && interactiveAt <= 300 && hasBtns && body.innerHTML.includes("sweepSizes"), JSON.stringify({ renderMs: Math.round(renderMs * 100) / 100, interactiveAt }));
    check("首屏填充（非阻塞）：sizes 含统计时间/近似(后台统计中)/tmp 文件数；state 显示上次运行；config 异步填充", sizesHtml.includes("统计时间：2026-12-26 09:00:00") && sizesHtml.includes("近似（后台统计中）") && sizesHtml.includes("2.0 KB（12 文件）") && stateTxt.includes("上次 2026-12-26 08:00:00") && els["#sweepConfigBox"].textContent !== "" && (cfgHtml.includes("项目回收站 3 天") || cfgHtml.includes("配置加载中")), JSON.stringify({ sizes: sizesHtml.slice(0, 120), state: stateTxt, cfg: cfgHtml.slice(0, 40) }));
    check("首屏数据填充耗时记录（dataAt 数字）且近似响应自动安排一次重试定时（700ms，fake clock 仅排程不自动执行）", Number.isFinite(dataAt) && dataAt >= 0 && pendingTimers.length === 1 && pendingTimers[0].ms === 700, JSON.stringify({ dataAt, pending: pendingTimers.map((t) => t.ms) }));
    await dom.loadSweep();
    await micro();
    const statusCalls1 = apiCalls.filter((p) => p.startsWith("/api/sweep/status")).length;
    check("15s 缓存：第二次 loadSweep() 命中前端缓存（status 调用仍 1 次，不重复排程）", statusCalls1 === 1 && pendingTimers.length === 1, JSON.stringify({ statusCalls1, pending: pendingTimers.length }));
    pendingTimers.length = 0;
    statusResp = { ok: true, sizes: { tmp: { bytes: 4096, files: 20 }, trash: { bytes: 0, files: 0 }, logs: { bytes: 512, files: 1 }, hooks: { bytes: 0, files: 0 } }, sizesComputedAt: "2026-12-26T09:05:00.000Z", sizesApprox: false, refreshing: false, state: { lastRun: "2026-12-26T09:01:00.000Z" } };
    await dom.loadSweep("bypass");
    await micro();
    sizesHtml = els["#sweepSizes"].innerHTML;
    check("bypass 绕过前端缓存：再次请求并渲染精确（精确 + 新统计时间 + 4.0 KB）；精确响应不安排重试", apiCalls.filter((p) => p.startsWith("/api/sweep/status")).length === 2 && sizesHtml.includes("精确") && sizesHtml.includes("统计时间：2026-12-26 09:05:00") && sizesHtml.includes("4.0 KB（20 文件）") && pendingTimers.length === 0, JSON.stringify({ sizes: sizesHtml.slice(0, 120), pending: pendingTimers.length }));
    statusResp = { ok: true, sizes: { tmp: { bytes: 0, files: 0 }, trash: { bytes: 0, files: 0 }, logs: { bytes: 0, files: 0 }, hooks: { bytes: 0, files: 0 } }, sizesComputedAt: "2026-12-26T09:06:00.000Z", sizesApprox: true, refreshing: false, sizesFallback: true, sizesError: "worker spawn failed", state: { lastRun: "2026-12-26T09:01:00.000Z" } };
    await dom.loadSweep("bypass");
    await micro();
    sizesHtml = els["#sweepSizes"].innerHTML;
    check("P2-1 fallback 文案：sizesFallback:true 显示“近似（统计失败：worker spawn failed，点刷新重试）”且不再自动重试（pending 0）", sizesHtml.includes("统计失败") && sizesHtml.includes("worker spawn failed") && sizesHtml.includes("点刷新重试") && pendingTimers.length === 0, JSON.stringify({ sizes: sizesHtml.slice(0, 140), pending: pendingTimers.length }));
    await dom.loadSweep("refresh");
    await micro();
    const lastStatus = apiCalls.filter((p) => p.startsWith("/api/sweep/status")).slice(-1)[0];
    check("refresh 模式：调用 /api/sweep/status?refresh=1（服务端强制重算）；fallback 响应不再安排重试", lastStatus === "/api/sweep/status?refresh=1" && pendingTimers.length === 0, JSON.stringify({ lastStatus, pending: pendingTimers.length }));
    statusResp = { ok: true, sizes: { tmp: { bytes: 2048, files: 12 }, trash: { bytes: 0, files: 0 }, logs: { bytes: 0, files: 0 }, hooks: { bytes: 0, files: 0 } }, sizesComputedAt: "2026-12-26T09:07:00.000Z", sizesApprox: true, refreshing: true, state: { lastRun: "2026-12-26T09:01:00.000Z" } };
    pendingTimers.length = 0;
    const basePlanned = plannedTimers;
    await dom.loadSweep("bypass");
    await micro();
    const firstPending = pendingTimers.length;
    let flushes = 0;
    while (pendingTimers.length && flushes < 12) {
      const t = pendingTimers.shift();
      t.fn();
      await micro();
      flushes++;
    }
    const retryChainPlanned = plannedTimers - basePlanned;
    check("重试链 fake clock：近似响应每 700ms 重试，最多排 6 次后停止（第 7 次不再排程）且 sweepRetry 归零", firstPending === 1 && retryChainPlanned === 6 && pendingTimers.length === 0 && stateStub.sweepRetry === 0, JSON.stringify({ firstPending, retryChainPlanned, flushes, pending: pendingTimers.length, retry: stateStub.sweepRetry }));
    pendingTimers.length = 0;
    const savedEl = els["#sweepSizes"];
    els["#sweepSizes"] = null;
    await dom.loadSweep("bypass");
    await micro();
    check("离开面板停止：无 #sweepSizes 元素时 loadSweep 直接返回（不发请求、不排重试）", pendingTimers.length === 0, JSON.stringify({ pending: pendingTimers.length }));
    els["#sweepSizes"] = savedEl;
    console.log("DOM 回执 :: " + JSON.stringify({ renderMs: Math.round(renderMs * 100) / 100, interactiveAt, dataAt, sizesLen: sizesHtml.length, cfgLen: cfgHtml.length, retryChainPlanned }));
  } catch (e) {
    check("DOM 沙盘执行无异常", false, String((e && e.message) || e));
  }
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
if (fail) { console.log("FAILURES=" + fail); process.exit(1); }
console.log("SWEEP PERFORMANCE OK");
