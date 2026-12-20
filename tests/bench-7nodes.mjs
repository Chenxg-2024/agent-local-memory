// 1.5.13 R2：7 关键节点 Node 基线 vs Rust 网关基准 + 阻塞 Node 2s 负测 + 50ms 受理/SSE 首帧/状态陈旧实测。
// 仅用临时数据目录；不触碰真实数据/真实 GUI；压测工具固定（Node http.request agent:false Connection:close，完整请求延迟）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir, homedir, cpus, totalmem, release, platform, arch } from "node:os";
import { join, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";
import * as mcp from "../engine/mcp-plugins.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const argOf = (name, def) => {
  const i = process.argv.indexOf("--" + name);
  if (i >= 0 && process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return def;
};
const durationMs = Math.max(200, Number(argOf("duration", "60000")));
const warmupMs = Math.max(0, Number(argOf("warmup", "30000")));
const concList = String(argOf("concurrency", "1,8,32,64")).split(",").map((x) => Math.max(1, Math.min(128, Number(x) || 1)));
const blockMs = Math.max(0, Math.min(5000, Number(argOf("block-ms", "2000"))));
const blockConc = Math.max(1, Math.min(64, Number(argOf("block-concurrency", "8"))));
const cpuIsolate = String(argOf("cpu-isolate", "0")) === "1";
const setAffinity = (pid, mask) => { try { spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "(Get-Process -Id " + Number(pid) + ").ProcessorAffinity = " + Number(mask)], { windowsHide: true, timeout: 8000, stdio: "ignore" }); } catch {} };
const outFile = argOf("out", join(tmpdir(), "bench-7nodes-r2.json"));
// 1.5.13 R2 A29：v1.2 分层通过线/复测规则、只读快照输入模式与 --bench-sandbox 透传。
const v12Rules = String(argOf("v12", "0")) === "1";
const snapshotDir = String(argOf("data-dir", "")).trim();
const useSnapshot = snapshotDir !== "";
const benchSandbox = String(argOf("bench-sandbox", useSnapshot ? "1" : "0")) === "1";
const snapshotLabel = argOf("snapshot-label", useSnapshot ? "real-data-readonly-snapshot" : "controlled-fixture");
const scopeNote = String(argOf("scope-note", "")).trim();
const fixtureId = "bench-fixture";
const V12 = {
  thresholdVersion: "v1.2",
  referenceReportSha256: "c2308f277df338308eddc6db1d0634312bb53def9678237875b96928dc4a3d7a",
  heavyNodes: ["runtime", "mcp_plugins", "mcp_state", "mcp_summary"],
  lightNodes: ["root", "health", "gui_config"],
  heavyMinRatio: 10,
  heavyTargetRatio: 100,
  heavyRetestBelowRatio: 12,
  lightMinRatio: 1.5,
  lightMinQpsRatio: 2,
  bandCapMs: { "1": 0.5, "8": 2, "32": 15, "64": 50 },
  referenceP95Ms: {
    root: { "1": 0.165, "8": 1.045, "32": 7.625, "64": 29.5 },
    health: { "1": 0.115, "8": 0.275, "32": 1.135, "64": 2.315 },
    gui_config: { "1": 0.115, "8": 0.275, "32": 1.125, "64": 2.645 },
  },
  effectiveCapMs: {
    root: { "1": 0.33, "8": 2.0, "32": 15.0, "64": 50.0 },
    health: { "1": 0.23, "8": 0.55, "32": 2.27, "64": 4.63 },
    gui_config: { "1": 0.23, "8": 0.55, "32": 2.25, "64": 5.29 },
  },
  repeat: 3,
  retestGapPct: 10,
};
const med = (arr) => { const a = arr.slice().sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : 0; };
function judgeV12Cell(nodeName, conc, rounds) {
  const isLight = V12.lightNodes.includes(nodeName);
  const nodeP95 = med(rounds.map((r) => r.node.p95Ms));
  const rustP95 = med(rounds.map((r) => r.rust.p95Ms));
  const nodeQps = med(rounds.map((r) => r.node.qps));
  const rustQps = med(rounds.map((r) => r.rust.qps));
  const ratioP95 = rustP95 > 0 ? nodeP95 / rustP95 : Infinity;
  const qpsRatio = nodeQps > 0 ? rustQps / nodeQps : Infinity;
  const errorsNode = rounds.reduce((s, r) => s + (Number(r.node.errors) || 0), 0);
  const errorsRust = rounds.reduce((s, r) => s + (Number(r.rust.errors) || 0), 0);
  const errOk = errorsNode === 0 && errorsRust === 0;
  let pass = false;
  let reason = "";
  if (isLight) {
    const cap = V12.effectiveCapMs[nodeName][String(conc)];
    const capOk = rustP95 <= cap;
    const ratioOk = ratioP95 >= V12.lightMinRatio;
    const qpsOk = qpsRatio >= V12.lightMinQpsRatio;
    pass = errOk && capOk && ratioOk && qpsOk;
    reason = "light: err=" + errOk + " rustP95=" + round(rustP95) + "ms≤" + cap + "(" + capOk + ") ratio=" + round(ratioP95, 2) + "x≥1.5(" + ratioOk + ") qpsRatio=" + round(qpsRatio, 2) + "x≥2(" + qpsOk + ")";
  } else {
    pass = errOk && ratioP95 >= V12.heavyMinRatio;
    reason = "heavy: err=" + errOk + " ratio=" + round(ratioP95, 2) + "x≥10(" + (ratioP95 >= V12.heavyMinRatio) + ") target100x=" + (ratioP95 >= V12.heavyTargetRatio);
  }
  return {
    classification: isLight ? "light" : "heavy",
    roundsCount: rounds.length,
    rounds: rounds.map((r, i) => ({ round: i + 1, nodeP95Ms: r.node.p95Ms, rustP95Ms: r.rust.p95Ms, ratioP95: r.rust.p95Ms > 0 ? round(r.node.p95Ms / r.rust.p95Ms, 2) : null, nodeQps: r.node.qps, rustQps: r.rust.qps, qpsRatio: r.node.qps > 0 ? round(r.rust.qps / r.node.qps, 2) : null, nodeErrors: r.node.errors, rustErrors: r.rust.errors })),
    median: { nodeP95Ms: round(nodeP95), rustP95Ms: round(rustP95), ratioP95: round(ratioP95, 2), nodeQps, rustQps, qpsRatio: round(qpsRatio, 2), errorsNode, errorsRust },
    pass,
    reason,
    target100x: !isLight && ratioP95 >= V12.heavyTargetRatio,
  };
}
function needRetest(nodeName, conc, rounds) {
  if (!v12Rules) return false;
  if (V12.lightNodes.includes(nodeName)) return true;
  const judge = judgeV12Cell(nodeName, conc, rounds);
  if (rounds.length === 1 && judge.median.ratioP95 < V12.heavyRetestBelowRatio) return true;
  // 单次不通过且差距在 10% 以内：重节点 ratio ≥ 10×0.9（<12 已被上面覆盖；该分支为语义完备保留）。
  if (rounds.length === 1 && !judge.pass && judge.median.errorsNode + judge.median.errorsRust === 0 && judge.median.ratioP95 >= V12.heavyMinRatio * (1 - V12.retestGapPct / 100)) return true;
  return false;
}
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
const round = (n, d = 3) => +Number(n).toFixed(d);

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

function requestOnce(port, path, options = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const body = options.body === undefined ? null : Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body), "utf8");
    const req = http.request({
      host: "127.0.0.1", port, path, method: options.method || "GET", agent: false,
      headers: { Host: "127.0.0.1:" + port, Connection: "close", Accept: options.accept || "application/json", ...(body ? { "content-type": "application/json", "content-length": body.length } : {}) },
      timeout: options.timeoutMs || 8000,
    }, (res) => {
      let text = "";
      res.on("data", (c) => { if (text.length < 262144) text += String(c); });
      res.on("end", () => resolve({ ok: res.statusCode === 200, status: res.statusCode, ms: performance.now() - t0, headers: res.headers, text }));
    });
    req.on("error", () => resolve({ ok: false, status: 0, ms: performance.now() - t0, headers: {}, text: "", error: true }));
    req.on("timeout", () => { try { req.destroy(); } catch {} resolve({ ok: false, status: 0, ms: performance.now() - t0, headers: {}, text: "", error: "timeout" }); });
    if (body) req.write(body);
    req.end();
  });
}

async function waitServer(port, pathCheck, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await requestOnce(port, "/health", { timeoutMs: 1000 });
    if (r.status === 200) {
      if (!pathCheck || pathCheck(r)) return true;
    }
    await sleep(120);
  }
  return false;
}

const HIST_N = 1280;
function histValue(idx) {
  if (idx < 1000) return (idx + 0.5) * 0.01;
  if (idx < 1090) return 10 + (idx - 1000 + 0.5);
  return 100 + (idx - 1090 + 0.5) * 10;
}
const loadWorkerFile = fileURLToPath(new URL("./bench-load-worker.mjs", import.meta.url));
async function loadStage(port, path, conc, durationMs, warmupMs = 0) {
  const clientThreads = Math.max(1, Math.min(Number(argOf("client-threads", "16")) || 16, conc));
  const base = Math.floor(conc / clientThreads);
  const extra = conc % clientThreads;
  const workers = [];
  for (let i = 0; i < clientThreads; i++) {
    const lanes = base + (i < extra ? 1 : 0);
    workers.push(new Promise((resolve) => {
      const w = new Worker(loadWorkerFile, { workerData: { port, path, warmupMs, durationMs, lanes, timeoutMs: 10000 } });
      let msg = null;
      let done = false;
      const fin = (v) => { if (done) return; done = true; resolve(v); };
      w.once("message", (m) => { msg = m; });
      w.once("error", () => fin(null));
      w.once("exit", () => fin(msg));
    }));
  }
  const parts = (await Promise.all(workers)).filter(Boolean);
  const buckets = new Array(HIST_N).fill(0);
  let errors = 0, count = 0, totalMs = 0, maxMs = 0;
  const errorStatuses = {};
  for (const p of parts) {
    for (let i = 0; i < HIST_N; i++) buckets[i] += (p.buckets && p.buckets[i]) || 0;
    errors += Number(p.errors) || 0;
    count += Number(p.count) || 0;
    totalMs += Number(p.totalMs) || 0;
    maxMs = Math.max(maxMs, Number(p.maxMs) || 0);
    for (const [k, v] of Object.entries(p.errorStatuses || {})) errorStatuses[k] = (errorStatuses[k] || 0) + (Number(v) || 0);
  }
  const q = (p) => {
    if (!count) return 0;
    const target = Math.max(1, Math.ceil(p * count));
    let acc = 0;
    for (let i = 0; i < HIST_N; i++) { acc += buckets[i]; if (acc >= target) return histValue(i); }
    return histValue(HIST_N - 1);
  };
  const total = count + errors;
  return {
    requests: total,
    okCount: count,
    errors,
    errorRate: total ? round(errors / total, 6) : 1,
    qps: round(total / Math.max(0.001, durationMs / 1000), 1),
    p50Ms: round(q(0.50), 3),
    p95Ms: round(q(0.95), 3),
    p99Ms: round(q(0.99), 3),
    meanMs: round(count ? totalMs / count : 0, 3),
    maxMs: round(maxMs, 3),
    errorStatuses,
    clientThreads,
    warmupMs,
  };
}

function sseFirstFrame(port) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let done = false;
    const finish = (ms, ok, note) => { if (done) return; done = true; resolve({ ms: round(ms), ok, note }); };
    const req = http.request({ host: "127.0.0.1", port, path: "/api/mcp-plugins/events", method: "GET", agent: false, headers: { Host: "127.0.0.1:" + port, Accept: "text/event-stream", Connection: "close" }, timeout: 2500 }, (res) => {
      res.on("data", (chunk) => {
        const ms = performance.now() - t0;
        finish(ms, res.statusCode === 200, "first-chunk:" + String(chunk).length + "B");
        try { req.destroy(); } catch {}
        try { res.destroy(); } catch {}
      });
    });
    req.on("error", () => finish(performance.now() - t0, false, "error"));
    req.on("timeout", () => { try { req.destroy(); } catch {} finish(2500, false, "timeout"); });
    req.end();
  });
}

function makeFixturePlugin(base, id) {
  const src = join(base, "src-" + id);
  write(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
  write(join(src, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: 9 }), "utf8");
  write(join(src, "scripts", "server.mjs"), "setInterval(() => {}, 1000);\n");
  write(join(src, "scripts", "stop.mjs"), "process.exit(0);\n");
  write(join(src, "mcp-plugin.json"), JSON.stringify({
    schema: 1, id, name: id, version: "1.0.0", transport: "remote",
    url: "http://127.0.0.1:9/mcp",
    health: { type: "http", url: "http://127.0.0.1:9/health", expect: 200, sameOrigin: true, expectBody: { plugin: id } },
    lifecycle: {
      start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 3000 },
      stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 3000 },
    },
    pauseMode: "stop-only", pauseLevel: "A",
    queue: { persistence: { path: "output/queue.json", format: "json" } },
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output"],
  }, null, 2));
  return src;
}

const ownBase = !useSnapshot;
const baseDir = ownBase ? mkdtempSync(join(tmpdir(), "alm-bench7-")) : "";
const dd = useSnapshot ? resolve(snapshotDir) : join(baseDir, "data");
const proj = ownBase ? join(baseDir, "proj") : mkdtempSync(join(tmpdir(), "alm-bench7-proj-"));
mkdirSync(proj, { recursive: true });
let nodeChild = null;
let gwChild = null;
const report = {
  schema: 1, generatedAt: new Date().toISOString(),
  host: {
    platform: platform(), release: release(), arch: arch(), cpus: cpus().length,
    cpuModel: (cpus()[0] && cpus()[0].model) || "", totalMemMB: Math.round(totalmem() / 1048576), node: process.version,
  },
  params: {
    durationMs, warmupMs, concurrency: concList, blockMs, blockConcurrency: blockConc,
    v12Rules, benchSandbox, snapshot: useSnapshot, snapshotLabel, scopeNote,
    cpuIsolation: cpuIsolate ? { clientMask: "0xF", rustMask: "0xFF0", nodeBackendMask: "0xFF0" } : null,
    tool: "tests/bench-7nodes.mjs: worker_threads client (up to 16 threads, keep-alive http.Agent, lanes per concurrency) + latency histogram (10us bucket 0-10ms, 1ms 10-100ms, 10ms 100ms+); per round: Node baseline phase without Rust gateway → Rust gateway phase same Node backend/data; sequential cells",
    dataScale: { plugins: 0, fixtureId: "", mode: useSnapshot ? "readonly-snapshot" : "controlled-fixture", snapshotLabel },
  },
  preflight: {},
  results: {},
  nodeGuard: { nodeDirectAfterPhase1: null, nodeDirectFinal: null, rustProxyFinal: null, referencePass: null },
  v12: {},
  blockedNode: null,
  slo: {},
  summary: {},
  pass: {},
};

try {
  if (cpuIsolate) setAffinity(process.pid, 15);
  // ---- 数据：受控临时数据安装 1 个未运行 fixture（不写宿主）；只读快照模式直接使用 --data-dir 传入的只读副本，不安装/不 reconcile ----
  let snapPlugins = 0;
  let statePluginId = fixtureId;
  if (useSnapshot) {
    try {
      const reg = mcp.readRegistry(dd);
      const ids = Object.keys((reg && reg.plugins) || {});
      snapPlugins = ids.length;
      if (ids.length) statePluginId = ids[0];
    } catch {}
  } else {
    const src = makeFixturePlugin(baseDir, fixtureId);
    const ins = await mcp.installPlugin(dd, src, { home: homedir(), agents: [], confirmed: true, runInstaller: false, autostart: false });
    if (!ins || ins.ok !== true) throw new Error("fixture install failed: " + String(ins && ins.error));
    snapPlugins = 1;
  }
  report.params.dataScale = {
    plugins: snapPlugins,
    fixtureId: useSnapshot ? "" : fixtureId,
    statePluginId,
    mode: useSnapshot ? "readonly-snapshot" : "controlled-fixture",
    snapshotLabel,
    pluginCondition: useSnapshot
      ? "只读快照注册表插件数=" + snapPlugins + "（不拉起插件、不 reconcile；" + snapshotLabel + "；与 v1.2 参考基线 1 插件未运行条件不同时须声明偏差）"
      : "受控 fixture 1 个未运行 stop-only 插件（与 v1.2 参考基线一致）",
  };
  const guiDir = join(root, "gui");
  const guiServer = join(root, "engine", "gui-server.mjs");
  const gwExe = join(root, "tools", "alm-gateway", "alm-gateway.exe");

  const nodePort = await freePort();
  nodeChild = spawn(process.execPath, [guiServer, "--port", String(nodePort), "--data-dir", dd, "--project", proj, "--no-auth", "--backend-only", "--bench-allow-block", ...(benchSandbox ? ["--bench-sandbox"] : [])], {
    cwd: root, stdio: "ignore", windowsHide: true,
  });
  const nodeReady = await waitServer(nodePort, (r) => { try { return JSON.parse(r.text).ok === true; } catch { return false; } });
  if (cpuIsolate) setAffinity(nodeChild.pid, 4080);
  if (!nodeReady) throw new Error("Node backend not ready");

  const nodes = [
    { name: "root", path: "/" },
    { name: "health", path: "/health" },
    { name: "runtime", path: "/api/runtime" },
    { name: "mcp_plugins", path: "/api/mcp-plugins" },
    { name: "mcp_state", path: "/api/mcp-plugins/" + statePluginId + "/state" },
    { name: "gui_config", path: "/api/gui/config" },
    { name: "mcp_summary", path: "/api/mcp-plugins/summary" },
  ];
  const onlyArg = String(argOf("only", "")).trim();
  const selNodes = onlyArg ? nodes.filter((n) => onlyArg.split(",").map((x) => x.trim()).includes(n.name)) : nodes;
  if (!selNodes.length) throw new Error("--only 未匹配任何节点：" + onlyArg);
  report.nodes = selNodes.map((n) => n.name);

  async function sampleNodeGuard(port) {
    const r = await requestOnce(port, "/api/runtime", { timeoutMs: 3000 });
    try {
      const j = JSON.parse(r.text);
      const ng = j && j.nodeGuard;
      if (!ng) return null;
      return {
        rssMB: ng.rssMB, heapUsedMB: ng.heapUsedMB, externalMB: ng.externalMB, arrayBuffersMB: ng.arrayBuffersMB,
        softMB: ng.softMB, hardMB: ng.hardMB, memoryState: ng.memoryState, restartMode: ng.restartMode,
        peakP95Ms: ng.eventLoopLagMs ? ng.eventLoopLagMs.peakP95Ms : null,
        maxObservedMs: ng.eventLoopLagMs ? ng.eventLoopLagMs.maxObservedMs : null,
        windows: ng.eventLoopLagMs ? ng.eventLoopLagMs.windows : [],
      };
    } catch { return null; }
  }

  let activeRustPort = 0;
  const stopGateway = async () => {
    try { if (gwChild) gwChild.kill(); } catch {}
    gwChild = null;
    await sleep(250);
  };
  const startGatewayAndWait = async () => {
    await stopGateway();
    activeRustPort = await freePort();
    gwChild = spawn(gwExe, ["--host", "127.0.0.1", "--port", String(activeRustPort), "--gui-dir", guiDir, "--backend-port", String(nodePort), "--data-dir", dd, "--project", proj, "--no-auth", ...(cpuIsolate ? ["--affinity", "0xFF0"] : [])], { cwd: root, stdio: "ignore", windowsHide: true });
    const rustReady = await waitServer(activeRustPort, (r) => { try { const j = JSON.parse(r.text); return j.server === "rust" && j.executor === "rust"; } catch { return false; } });
    if (!rustReady) throw new Error("Rust gateway not ready");
    let snapReady = false;
    const snapEnd = Date.now() + 8000;
    while (Date.now() < snapEnd) {
      const m = await requestOnce(activeRustPort, "/api/mcp-plugins", { timeoutMs: 1000 });
      const s = await requestOnce(activeRustPort, "/api/mcp-plugins/summary", { timeoutMs: 1000 });
      const c = await requestOnce(activeRustPort, "/api/gui/config", { timeoutMs: 1000 });
      if (m.status === 200 && s.status === 200 && c.status === 200 && m.text.includes('"items"') && c.text.includes('"ok":true')) { snapReady = true; break; }
      await sleep(100);
    }
    return snapReady;
  };

  // ---- 多轮测量：每轮先停 Rust 测 Node 基线，再起 Rust 同后端测；v1.2 规则下复测集合（轻节点 12 格 + 重节点 ratio<12x）共 3 轮 ----
  const cellRounds = {};
  for (const n of selNodes) { cellRounds[n.name] = {}; for (const conc of concList) cellRounds[n.name][String(conc)] = []; }
  const retestSet = new Set();
  let snapReady = false;
  const maxRounds = v12Rules ? V12.repeat : 1;
  for (let roundIdx = 0; roundIdx < maxRounds; roundIdx++) {
    const roundCells = [];
    for (const n of selNodes) for (const conc of concList) if (roundIdx === 0 || retestSet.has(n.name + "|" + conc)) roundCells.push([n, conc]);
    if (!roundCells.length) break;
    await stopGateway();
    console.log("[bench] round " + (roundIdx + 1) + "/" + maxRounds + " Node baseline cells=" + roundCells.length + " duration=" + durationMs + " warmup=" + warmupMs);
    const nodeRound = {};
    for (const [n, conc] of roundCells) {
      const nr = await loadStage(nodePort, n.path, conc, durationMs, warmupMs);
      nodeRound[n.name + "|" + conc] = nr;
      console.log("[bench-node] r" + (roundIdx + 1) + " " + n.name + " c=" + conc + " p95=" + nr.p95Ms + "ms qps=" + nr.qps + " err=" + nr.errors);
    }
    if (roundIdx === 0) report.nodeGuard.nodeDirectAfterPhase1 = await sampleNodeGuard(nodePort);
    await sleep(250);
    snapReady = await startGatewayAndWait();
    console.log("[bench] round " + (roundIdx + 1) + "/" + maxRounds + " Rust duration=" + durationMs + " warmup=" + warmupMs + " snap=" + snapReady);
    for (const [n, conc] of roundCells) {
      const rr = await loadStage(activeRustPort, n.path, conc, durationMs, warmupMs);
      const nr = nodeRound[n.name + "|" + conc];
      cellRounds[n.name][String(conc)].push({ node: nr, rust: rr });
      console.log("[bench] r" + (roundIdx + 1) + " " + n.name + " c=" + conc + " nodeP95=" + nr.p95Ms + "ms rustP95=" + rr.p95Ms + "ms ratio=" + round(nr.p95Ms / Math.max(0.0001, rr.p95Ms), 2) + "x err=" + nr.errors + "/" + rr.errors + " qps=" + nr.qps + "/" + rr.qps);
    }
    if (roundIdx === 0 && v12Rules) {
      for (const n of selNodes) for (const conc of concList) if (needRetest(n.name, conc, cellRounds[n.name][String(conc)])) retestSet.add(n.name + "|" + conc);
      console.log("[bench] v1.2 retest cells=" + retestSet.size + " -> " + JSON.stringify(Array.from(retestSet)));
    }
  }

  report.preflight = {
    nodePort, rustPort: activeRustPort, rustHealth: JSON.parse((await requestOnce(activeRustPort, "/health")).text),
    snapshotReady: snapReady,
    rustExe: { sizeBytes: statSync(gwExe).size, sha256: sha256File(gwExe) },
    nodeMcpOk: (await requestOnce(nodePort, "/api/mcp-plugins")).status === 200,
    rustMcpOk: (await requestOnce(activeRustPort, "/api/mcp-plugins")).status === 200,
    rustSummaryOk: (await requestOnce(activeRustPort, "/api/mcp-plugins/summary")).status === 200,
    rustStateOk: (await requestOnce(activeRustPort, "/api/mcp-plugins/" + statePluginId + "/state")).status === 200,
    rustGuiConfigOk: (await requestOnce(activeRustPort, "/api/gui/config")).status === 200,
  };

  const failureCells = [];
  let minRatio = Infinity;
  let cellsGe10 = 0;
  let cellsGe100 = 0;
  let allErrZero = true;
  report.v12 = {
    thresholdVersion: V12.thresholdVersion,
    enabled: v12Rules,
    referenceReportSha256: V12.referenceReportSha256,
    rules: {
      heavyNodes: V12.heavyNodes, lightNodes: V12.lightNodes,
      heavyMinRatio: V12.heavyMinRatio, heavyTargetRatio: V12.heavyTargetRatio, heavyRetestBelowRatio: V12.heavyRetestBelowRatio,
      lightMinRatio: V12.lightMinRatio, lightMinQpsRatio: V12.lightMinQpsRatio,
      bandCapMs: V12.bandCapMs, referenceP95Ms: V12.referenceP95Ms, effectiveCapMs: V12.effectiveCapMs,
      repeat: V12.repeat, retestGapPct: V12.retestGapPct,
      referenceMachine: "AMD Ryzen 5 5600U 12 逻辑核 / 15,681MB / Windows 10.0.19044 x64（仅适用于同机验收）",
      note: "轻节点 12 格与重节点 P95 比值<12x 的格正式测量 3 次取中位；其余 1 次；单次不通过且差距≤10%可补测 3 次；三次仍不达标判不通过且不得再补测；中位数按各轮 Node/Rust P95 与 QPS 分别取中位后计算比值；rss/内存类指标仅参考",
    },
    cells: {},
    summary: {},
  };
  for (const n of selNodes) {
    report.results[n.name] = {};
    report.v12.cells[n.name] = {};
    for (const conc of concList) {
      const rounds = cellRounds[n.name][String(conc)];
      const first = rounds[0];
      const j = judgeV12Cell(n.name, conc, rounds);
      const ratio = j.median.ratioP95;
      const nodeAgg = Object.assign({}, first.node, { p95Ms: j.median.nodeP95Ms, qps: j.median.nodeQps, errors: j.median.errorsNode, errorsAllRounds: j.median.errorsNode });
      const rustAgg = Object.assign({}, first.rust, { p95Ms: j.median.rustP95Ms, qps: j.median.rustQps, errors: j.median.errorsRust, errorsAllRounds: j.median.errorsRust });
      const cell = { node: nodeAgg, rust: rustAgg, ratioP95: ratio, nodeP95Ms: j.median.nodeP95Ms, rustP95Ms: j.median.rustP95Ms, rounds: rounds.length, roundsData: rounds, v12: j };
      report.results[n.name][String(conc)] = cell;
      report.v12.cells[n.name][String(conc)] = j;
      if (Number.isFinite(ratio)) minRatio = Math.min(minRatio, ratio);
      if (ratio >= 10) cellsGe10++;
      if (ratio >= 100) cellsGe100++;
      const errBad = j.median.errorsNode > 0 || j.median.errorsRust > 0;
      if (errBad) allErrZero = false;
      if (!(ratio >= 10) || errBad) failureCells.push({ node: n.name, conc, ratioP95: ratio, ratioGe10: ratio >= 10, nodeErrors: j.median.errorsNode, rustErrors: j.median.errorsRust });
    }
  }
  const cells = selNodes.length * concList.length;
  report.summary = { cells, minRatioP95: round(minRatio, 2), cellsGe10, cellsGe100, allCellsGe10: cellsGe10 === cells, allErrorRateZero: allErrZero, failureCells, note: v12Rules ? "v1.2 分层判定见 report.v12；summary 保留原始 10x/100x 逐格统计供参考" : "" };
  const failedV12 = [];
  for (const n of selNodes) for (const conc of concList) { const j = report.v12.cells[n.name][String(conc)]; if (!j.pass) failedV12.push({ node: n.name, conc, reason: j.reason }); }
  const v12RetestCells = Array.from(retestSet);
  report.v12.summary = {
    cells: cells,
    passed: cells - failedV12.length,
    failed: failedV12.length,
    failedCells: failedV12,
    cellsGe10,
    cellsGe100,
    retestCells: v12RetestCells,
    roundsExecuted: v12Rules ? (1 + (v12RetestCells.length ? 2 : 0)) : 1,
    allPass: failedV12.length === 0,
    note: v12Rules ? "v1.2 分层通过线（重节点≥10x；轻节点有效上限+比值≥1.5x+QPS≥2x+错误率0%）" : "smoke 模式（--v12 1 启用 v1.2 判定与 3 次中位复测）",
  };

  // ---- 阻塞 Node 2s 负测（Rust 热节点 P95 劣化 ≤10%） ----
  if (blockMs > 0) {
    const br = [];
    for (const n of selNodes) {
      const baseStage = await loadStage(activeRustPort, n.path, blockConc, 1500);
      const blockPromise = requestOnce(nodePort, "/api/__bench/block", { method: "POST", body: { ms: blockMs }, timeoutMs: blockMs + 2500 });
      await sleep(80);
      const blockedStage = await loadStage(activeRustPort, n.path, blockConc, Math.max(700, blockMs - 300));
      const ack = await blockPromise;
      const degrade = baseStage.p95Ms > 0 ? ((blockedStage.p95Ms - baseStage.p95Ms) / baseStage.p95Ms) * 100 : 0;
      br.push({ node: n.name, baseP95Ms: baseStage.p95Ms, blockedP95Ms: blockedStage.p95Ms, degradationPct: round(degrade, 2), blockAckOk: ack.ok === true, blockAckMs: ack.text ? (() => { try { return JSON.parse(ack.text).blockedMs; } catch { return 0; } })() : 0, rustErrors: blockedStage.errors });
      console.log("[block] " + n.name + " baseP95=" + baseStage.p95Ms + " blockedP95=" + blockedStage.p95Ms + " degrade=" + round(degrade, 2) + "% ack=" + ack.ok);
    }
    report.blockedNode = { blockMs, concurrency: blockConc, results: br, maxDegradationPct: round(Math.max(...br.map((x) => x.degradationPct)), 2), allLe10Pct: br.every((x) => x.degradationPct <= 10 && x.blockAckOk === true) };
  }

  await sleep(600);
  // ---- SLO：点击/受理 ≤50ms、SSE 首帧 ≤200ms、状态陈旧 ≤200ms（只读快照模式下写类 SLO 跳过并注明偏差） ----
  let clickSyncBeforeAwait = false;
  let opP95 = 0;
  let opAccepted = 0;
  if (benchSandbox) {
    report.slo.operationAccept = { skipped: true, ok: null, reason: "bench-sandbox 只读快照模式禁止写入，跳过写类受理 SLO（不视为通过）" };
    report.slo.clickFeedback = { skipped: true, ok: null, reason: "bench-sandbox 只读快照模式禁止写入，跳过服务端受理 P95 与点击反馈判定（不视为通过）" };
  } else {
    const opLat = [];
    for (let i = 0; i < 15; i++) {
      const r = await requestOnce(activeRustPort, "/api/mcp-plugins/pause", { method: "POST", body: { id: "bench-no-such-plugin", confirm: true } });
      opLat.push(r.ms);
      if (r.status === 202 && /"operationId"/.test(r.text)) opAccepted++;
    }
    opLat.sort((a, b) => a - b);
    opP95 = opLat[Math.min(opLat.length - 1, Math.floor(0.95 * opLat.length))];
    const opMax = opLat[opLat.length - 1];
    try {
      const app = readFileSync(join(guiDir, "app.js"), "utf8");
      const seg = app.slice(app.indexOf('if (act === "start" || act === "stop" || act === "pause" || act === "resume")'));
      const toastAt = seg.indexOf("toast(tip);");
      const awaitAt = seg.indexOf('await api("/api/mcp-plugins/" + endpoint');
      clickSyncBeforeAwait = toastAt > 0 && awaitAt > toastAt && seg.slice(0, awaitAt).includes("btn.disabled = true;") && seg.slice(0, awaitAt).includes("btn.textContent = busyText;");
    } catch {}
    report.slo.operationAccept = { samples: opLat.length, accepted202: opAccepted, p95Ms: round(opP95), maxMs: round(opMax), thresholdMs: 50, ok: opAccepted === opLat.length && opP95 <= 50 };
    report.slo.clickFeedback = { serverAcceptedP95Ms: round(opP95), thresholdMs: 100, clientSyncBeforeAwait: clickSyncBeforeAwait, note: "前端点击同步更新按钮与 toast（无网络等待）+ 服务端受理 P95 " + round(opP95) + "ms" };
  }

  const sse = [];
  for (let i = 0; i < 10; i++) { sse.push(await sseFirstFrame(activeRustPort)); await sleep(40); }
  const sseOk = sse.every((x) => x.ok);
  const sseMax = Math.max(...sse.map((x) => x.ms));
  const sseSorted = sse.map((x) => x.ms).sort((a, b) => a - b);
  report.slo.sseFirstFrame = { samples: sse.length, allOk: sseOk, p95Ms: round(sseSorted[Math.min(sseSorted.length - 1, Math.floor(0.95 * sseSorted.length))]), maxMs: round(sseMax), thresholdMs: 200, detail: sse, ok: sseOk && sseMax <= 200 };

  const agePaths = ["/api/mcp-plugins", "/api/runtime", "/api/gui/config", "/api/mcp-plugins/summary", "/api/mcp-plugins/" + statePluginId + "/state"];
  const ageRes = {};
  for (const p of agePaths) {
    let maxAge = 0; let allOk = true;
    for (let i = 0; i < 30; i++) {
      const r = await requestOnce(activeRustPort, p);
      if (!r.ok) { allOk = false; continue; }
      const v = Number(r.headers["x-state-age-ms"]);
      if (Number.isFinite(v)) maxAge = Math.max(maxAge, v); else allOk = false;
      await sleep(12);
    }
    ageRes[p] = { maxAgeMs: maxAge, samples: 30, ok: allOk && maxAge <= 200 };
  }
  let healthAgeMax = 0;
  for (let i = 0; i < 20; i++) {
    const r = await requestOnce(activeRustPort, "/health");
    try { const j = JSON.parse(r.text); healthAgeMax = Math.max(healthAgeMax, Number(j.backend && j.backend.stateAgeMs) || 0); } catch {}
    await sleep(12);
  }
  ageRes["/health"] = { maxAgeMs: healthAgeMax, samples: 20, ok: healthAgeMax <= 200 };
  const propagation = [];
  let propagationSkipped = false;
  if (benchSandbox) {
    propagationSkipped = true;
  } else {
    for (let i = 1; i <= 3; i++) {
      const marker = "bench-" + Date.now().toString(36) + "-" + i;
      let wrote = false;
      for (let k = 0; k < 30 && !wrote; k++) {
        try {
          const regNow = mcp.readRegistry(dd);
          if (regNow.plugins[statePluginId]) { regNow.plugins[statePluginId].displayName = marker; mcp.writeRegistry(dd, regNow); wrote = true; }
        } catch { await sleep(15); }
      }
      const t0 = Date.now();
      let seen = false;
      while (Date.now() - t0 < 1500) {
        const r = await requestOnce(activeRustPort, "/api/mcp-plugins");
        if (r.status === 200 && r.text.includes(marker)) { seen = true; break; }
        await sleep(8);
      }
      propagation.push({ marker, seen, ms: Date.now() - t0 });
      await sleep(20);
    }
  }
  const ageOk = Object.values(ageRes).every((x) => x.ok) && (propagationSkipped || propagation.every((x) => x.seen && x.ms <= 200));
  report.slo.stateFreshness = { headerMaxAgeMsByPath: ageRes, e2ePropagation: propagation, propagationSkipped, thresholdMs: 200, ok: ageOk };

  // ---- nodeGuard / event loop 参考采集（不并入 7 节点 pass.all；主验收为直连 Node 负载 P95≤50ms） ----
  report.nodeGuard.nodeDirectFinal = await sampleNodeGuard(nodePort);
  report.nodeGuard.rustProxyFinal = await sampleNodeGuard(activeRustPort);
  const ngFinal = report.nodeGuard.nodeDirectFinal;
  report.nodeGuard.referencePass = {
    eventLoopPeakP95Le50Ms: !!(ngFinal && Number(ngFinal.peakP95Ms) <= 50),
    rssBelowSoftMB: !!(ngFinal && Number(ngFinal.rssMB) < Number(ngFinal.softMB)),
    note: "7 节点压测中 Rust 直出时 Node 近空载，nodeGuard/eventLoopLag 仅作参考列，不替代直连 Node 并发8+写负载 60s（排除10s预热）窗口 P95≤50ms 主验收",
  };

  report.disclosure = {
    thresholdVersion: v12Rules ? "v1.2" : "raw-10x-smoke",
    timing: { durationMs, warmupMs, note: "单个格测量时长/预热；正式 v1.2 原口径为 60000/30000；若 scopeNote 非空则本次按用户指示的口径执行并如实标注" },
    scopeNote: scopeNote || "",
    baselineNote: "受控基线：仅 1 个未运行插件的受控数据；Node /health 基线为亚毫秒级（约 0.3ms 量级），并非 0.6–1.0s；轻节点倍数偏保守，不能用于证明真实使用时的改善幅度",
    lightNodesNote: "轻节点（/、/health、/api/gui/config）在原始 10x 线下仅 2.12–12.38x 未达 10x；v1.2 双签口径改为绝对上限（并叠加 2×参考值）+ P95≥1.5x + QPS≥2x + 错误率 0%",
    snapshotNote: useSnapshot ? ("只读快照模式（" + snapshotLabel + "）：数据来自真实部署数据只读副本；Node 后端带 --bench-sandbox 禁写/跳过 reconcile，写类 SLO 与端到端传播跳过；直连 Node lag 仅作参考列并存在只读快照偏差") : "受控临时 fixture 数据（可写一次性沙箱）",
  };

  const passObj = {
    rustServerAndExecutor: !!(report.preflight.rustHealth && report.preflight.rustHealth.server === "rust" && report.preflight.rustHealth.executor === "rust"),
    snapshotReady: snapReady,
    allErrorRateZero: allErrZero,
    blockedNodeDegradeLe10Pct: report.blockedNode ? report.blockedNode.allLe10Pct : null,
    operationAcceptLe50Ms: benchSandbox ? null : report.slo.operationAccept.ok,
    clickFeedbackLe100Ms: benchSandbox ? null : (report.slo.operationAccept.ok && clickSyncBeforeAwait),
    sseFirstFrameLe200Ms: report.slo.sseFirstFrame.ok,
    stateFreshnessLe200Ms: ageOk,
  };
  report.reference = {
    rawCellsGe10: report.summary.allCellsGe10,
    rawCellsGe100: cellsGe100 === cells,
    rawCellsGe10Count: cellsGe10,
    rawCellsGe100Count: cellsGe100,
    v12AllCellsPass: v12Rules ? report.v12.summary.allPass : null,
  };
  if (v12Rules) passObj.v12AllCellsPass = report.v12.summary.allPass;
  else passObj.allCellsRatioGe10 = report.summary.allCellsGe10;
  report.pass = passObj;
  report.pass.all = Object.values(report.pass).every((v) => v === true || v === null) && (!v12Rules || report.v12.summary.allPass === true);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("[bench] REPORT " + outFile);
  console.log("[bench] SUMMARY " + JSON.stringify({ summary: { cells: report.summary.cells, cellsGe10, cellsGe100, minRatioP95: report.summary.minRatioP95 }, v12: v12Rules ? report.v12.summary : null, pass: report.pass }));
} catch (e) {
  report.error = String((e && e.stack) || e).slice(0, 1200);
  try { mkdirSync(dirname(outFile), { recursive: true }); writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8"); } catch {}
  console.error("[bench] FAILED " + report.error);
  process.exitCode = 1;
} finally {
  try { if (gwChild) gwChild.kill(); } catch {}
  try { if (nodeChild) nodeChild.kill(); } catch {}
  await sleep(300);
  try { if (ownBase && baseDir) rmSync(baseDir, { recursive: true, force: true }); } catch {}
  try { if (useSnapshot && proj) rmSync(proj, { recursive: true, force: true }); } catch {}
}
