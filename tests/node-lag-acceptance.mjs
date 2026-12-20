// 1.5.13 R2 Node 根因治理主验收（A26/A28a）：可写一次性完整沙箱（临时 dataDir，不复制真实数据）。
// 直连 Node 并发 8 请求 /api/gateway/snapshot + 同时写入操作；先预热（默认 10s），统计随后 60s 每 5s 窗口 P95 最大值 ≤50ms。
// 用法：node tests/node-lag-acceptance.mjs [--warmup 10000] [--duration 60000] [--concurrency 8] [--window 5000] [--threshold 50] [--out <json>]
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { performance } from "node:perf_hooks";

const argOf = (name, def) => {
  const i = process.argv.indexOf("--" + name);
  if (i >= 0 && process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return def;
};
const warmupMs = Math.max(0, Number(argOf("warmup", "10000")) || 0);
const durationMs = Math.max(1000, Number(argOf("duration", "60000")) || 60000);
const conc = Math.max(1, Math.min(32, Number(argOf("concurrency", "8")) || 8));
const windowMs = Math.max(200, Number(argOf("window", "5000")) || 5000);
const thresholdMs = Math.max(1, Number(argOf("threshold", "50")) || 50);
const writeEveryMs = Math.max(20, Number(argOf("write-every", "250")) || 250);
// A31：只读真实数据快照参考模式（--data-dir <copy> --readonly 1）：--bench-sandbox 启动、跳过写负载、报告注明偏差。
const snapshotDir = String(argOf("data-dir", "")).trim();
const useSnapshot = snapshotDir !== "";
const readonly = useSnapshot && String(argOf("readonly", "1")) !== "0";
const outFile = argOf("out", join(tmpdir(), "node-lag-acceptance.json"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n, d = 3) => +Number(n).toFixed(d);

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
function req(port, path, method = "GET", body = "", agent = false) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const data = body ? Buffer.from(body, "utf8") : null;
    const r = http.request({ host: "127.0.0.1", port, path, method, agent, headers: Object.assign({ host: "127.0.0.1:" + port, connection: agent ? "keep-alive" : "close" }, data ? { "content-type": "application/json", "content-length": data.length } : {}, method !== "GET" && method !== "HEAD" ? { origin: "http://127.0.0.1:" + port } : {}), timeout: 8000 }, (res) => {
      let t = ""; res.on("data", (c) => { if (t.length < 262144) t += c; }); res.on("end", () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, ms: performance.now() - t0, text: t }));
    });
    r.on("error", () => resolve({ ok: false, status: 0, ms: performance.now() - t0, text: "" }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ ok: false, status: 0, ms: performance.now() - t0, text: "" }); });
    if (data) r.write(data);
    r.end();
  });
}

const gui = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
const ownBase = !useSnapshot;
const base = ownBase ? mkdtempSync(join(tmpdir(), "alm-nodelag-")) : "";
const dd = useSnapshot ? resolve(snapshotDir) : join(base, "data");
const proj = useSnapshot ? mkdtempSync(join(tmpdir(), "alm-nodelag-proj-")) : join(base, "proj");
if (!useSnapshot) mkdirSync(join(dd, "logs"), { recursive: true });
mkdirSync(proj, { recursive: true });
const port = await freePort();
const report = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  params: {
    warmupMs, durationMs, concurrency: conc, windowMs, thresholdMs, writeEveryMs, nodeBackendPid: 0,
    snapshot: useSnapshot, readonlySnapshot: readonly,
    note: readonly
      ? "readonly real-data snapshot reference: --bench-sandbox, write load skipped; direct-Node lag is reference only with readonly-snapshot deviation (A31)"
      : "writable one-shot sandbox (primary lag acceptance A26/A28a)",
  },
  windows: [], stats: {}, pass: {},
};
let child = null;
try {
  const backendArgs = [gui, "--backend-only", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dd, "--project", proj, "--no-auth", "--event-loop-window-ms", String(windowMs), ...(readonly ? ["--bench-sandbox"] : ["--bench-allow-block", "--node-soft-mb", "4096", "--node-hard-mb", "8192"])];
  child = spawn(process.execPath, backendArgs, { stdio: "ignore", windowsHide: true });
  report.params.nodeBackendPid = child.pid;
  let ready = false;
  for (let i = 0; i < 100; i++) { const h = await req(port, "/health"); if (h.ok) { ready = true; break; } await sleep(120); }
  if (!ready) throw new Error("Node backend not ready");
  // 预热前先触发一次 worker 快照就绪
  for (let i = 0; i < 30; i++) { const s = await req(port, "/api/gateway/snapshot"); if (s.ok && s.text.includes('"computedAt"')) break; await sleep(80); }

  const agent = new http.Agent({ keepAlive: true, maxSockets: conc });
  let loadActive = true;
  const getStats = { count: 0, errors: 0, lat: [] };
  const worker = async () => {
    while (loadActive) {
      const r = await req(port, "/api/gateway/snapshot", "GET", "", agent);
      getStats.count++;
      if (!r.ok) getStats.errors++; else getStats.lat.push(r.ms);
    }
  };
  const workers = [];
  for (let i = 0; i < conc; i++) workers.push(worker());
  const wStats = { count: 0, errors: 0, slowWrite: 0, refresh: 0 };
  const writer = async () => {
    let tick = 0;
    while (loadActive) {
      tick++;
      if (tick % 4 === 0) {
        const r = await req(port, "/api/mcp-plugins/refresh", "POST", "{}");
        wStats.count++; wStats.refresh++; if (!r.ok) wStats.errors++;
      } else {
        const r = await req(port, "/api/__bench/slow-write", "POST", JSON.stringify({ ms: 15 }));
        wStats.count++; wStats.slowWrite++; if (!r.ok) wStats.errors++;
      }
      await sleep(writeEveryMs);
    }
  };
  const writerP = readonly ? Promise.resolve() : writer();
  console.log("[lag] warmup " + warmupMs + "ms conc=" + conc);
  if (warmupMs > 0) await sleep(warmupMs);
  const tStat = Date.now();
  // 每 200ms 采样 windows（仅用于记录窗口何时产生，不影响负载）
  const seen = new Set();
  const collect = async () => {
    const rt = await req(port, "/api/runtime");
    try {
      const j = JSON.parse(rt.text);
      const wins = j && j.nodeGuard && j.nodeGuard.eventLoopLagMs && j.nodeGuard.eventLoopLagMs.windows;
      if (Array.isArray(wins)) for (const w of wins) if (w && Number.isFinite(w.at)) seen.set(w.at, w);
    } catch {}
  };
  const endStat = tStat + durationMs + windowMs;
  while (Date.now() < endStat) { await collect(); await sleep(Math.min(400, Math.max(100, Math.floor(windowMs / 5)))); }
  loadActive = false;
  await Promise.all([Promise.all(workers), writerP]);
  agent.destroy();
  await collect();
  const rtFinal = await req(port, "/api/runtime");
  let ng = null;
  try { ng = (JSON.parse(rtFinal.text) || {}).nodeGuard || null; } catch {}
  // 统计窗口：完整落在统计期内（窗口起点 at-windowMs ≥ tStat 附近，允许 100ms 边界；at ≤ tStat+durationMs+windowMs）
  const merged = new Map();
  for (const w of (ng && ng.eventLoopLagMs && Array.isArray(ng.eventLoopLagMs.windows) ? ng.eventLoopLagMs.windows : [])) if (w && Number.isFinite(w.at)) merged.set(w.at, w);
  for (const [at, w] of seen) merged.set(at, w);
  const allWins = Array.from(merged.values()).sort((a, b) => a.at - b.at);
  const statWins = allWins.filter((w) => w.at - windowMs >= tStat - 150 && w.at <= tStat + durationMs + windowMs + 300);
  report.windows = statWins.map((w) => ({ at: w.at, offsetMs: w.at - tStat, p50Ms: w.p50Ms, p95Ms: w.p95Ms, p99Ms: w.p99Ms, maxMs: w.maxMs }));
  const p95s = statWins.map((w) => Number(w.p95Ms)).filter(Number.isFinite);
  const sortedLat = getStats.lat.slice().sort((a, b) => a - b);
  const pick = (p) => (sortedLat.length ? sortedLat[Math.min(sortedLat.length - 1, Math.floor(p * sortedLat.length))] : 0);
  report.stats = {
    windows: statWins.length,
    windowP95MaxMs: p95s.length ? round(Math.max(...p95s)) : null,
    windowP95MedianMs: p95s.length ? round(p95s.slice().sort((a, b) => a - b)[Math.floor(p95s.length / 2)]) : null,
    peakP95Ms: ng && ng.eventLoopLagMs ? ng.eventLoopLagMs.peakP95Ms : null,
    maxObservedMs: ng && ng.eventLoopLagMs ? ng.eventLoopLagMs.maxObservedMs : null,
    getRequests: getStats.count, getErrors: getStats.errors, getClientP95Ms: round(pick(0.95)), getClientP99Ms: round(pick(0.99)),
    writeRequests: wStats.count, writeErrors: wStats.errors, refreshWrites: wStats.refresh, slowWrites: wStats.slowWrite, writeSkipped: readonly,
    nodeGuard: ng ? { rssMB: ng.rssMB, heapUsedMB: ng.heapUsedMB, externalMB: ng.externalMB, softMB: ng.softMB, hardMB: ng.hardMB, memoryState: ng.memoryState } : null,
  };
  report.pass = {
    windowsSufficient: statWins.length >= Math.max(1, Math.floor(durationMs / windowMs) - 1),
    windowP95LeThreshold: p95s.length > 0 && Math.max(...p95s) <= thresholdMs,
    allRequestsOk: getStats.errors === 0 && getStats.count > 0 && (readonly || (wStats.errors === 0 && wStats.count > 0)),
  };
  report.pass.all = Object.values(report.pass).every((v) => v === true);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("[lag] REPORT " + outFile);
  console.log("[lag] SUMMARY " + JSON.stringify({ stats: report.stats, pass: report.pass }));
  process.exitCode = report.pass.all ? 0 : 1;
} catch (e) {
  report.error = String((e && e.stack) || e).slice(0, 1200);
  try { mkdirSync(dirname(outFile), { recursive: true }); writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8"); } catch {}
  console.error("[lag] FAILED " + report.error);
  process.exitCode = 1;
} finally {
  try { if (child) child.kill(); } catch {}
  await sleep(250);
  try { if (ownBase && base) rmSync(base, { recursive: true, force: true }); } catch {}
  try { if (useSnapshot && proj) rmSync(proj, { recursive: true, force: true }); } catch {}
}
