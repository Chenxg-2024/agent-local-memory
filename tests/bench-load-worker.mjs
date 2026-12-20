// 基准负载 worker：独立事件循环线程 + keep-alive Agent 连接复用；每线程 lanes 条并发 lane；warmup 后统计 durationMs 延迟直方图。
import { workerData, parentPort } from "node:worker_threads";
import http from "node:http";
import { performance } from "node:perf_hooks";

const NB = 1280;
function bucketOf(ms) {
  if (ms < 10) return Math.max(0, Math.min(999, Math.floor(ms * 100)));
  if (ms < 100) return 1000 + Math.min(89, Math.floor(ms - 10));
  return 1090 + Math.min(189, Math.floor((ms - 100) / 10));
}

const { port, path, warmupMs = 0, durationMs = 1000, lanes = 1, timeoutMs = 10000 } = workerData || {};
const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(2, lanes + 1), maxFreeSockets: lanes, keepAliveMsecs: 1000 });

function requestOnce() {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", agent, headers: { Host: "127.0.0.1:" + port, Accept: "application/json" }, timeout: timeoutMs }, (res) => {
      res.resume();
      res.on("end", () => resolve({ ok: res.statusCode === 200, status: res.statusCode, ms: performance.now() - t0 }));
    });
    req.on("error", () => resolve({ ok: false, status: 0, ms: performance.now() - t0, error: "error" }));
    req.on("timeout", () => { try { req.destroy(); } catch {} resolve({ ok: false, status: 0, ms: performance.now() - t0, error: "timeout" }); });
    req.end();
  });
}

const buckets = new Array(NB).fill(0);
let errors = 0;
let count = 0;
let totalMs = 0;
let maxMs = 0;
const errorStatuses = {};
const startAt = performance.now();
const warmEnd = startAt + warmupMs;
const endAt = warmEnd + durationMs;

async function laneLoop() {
  for (;;) {
    const tStart = performance.now();
    if (tStart >= endAt) return;
    const r = await requestOnce();
    if (tStart >= warmEnd) {
      if (r.ok) {
        count++;
        totalMs += r.ms;
        if (r.ms > maxMs) maxMs = r.ms;
        buckets[bucketOf(r.ms)]++;
      } else {
        errors++;
        const k = r.status ? String(r.status) : String(r.error || "err");
        errorStatuses[k] = (errorStatuses[k] || 0) + 1;
      }
    }
  }
}

Promise.all(Array.from({ length: Math.max(1, Number(lanes) || 1) }, () => laneLoop()))
  .then(() => {
    parentPort.postMessage({ buckets, errors, errorStatuses, count, totalMs, maxMs, elapsedMs: performance.now() - startAt });
    try { agent.destroy(); } catch {}
    setTimeout(() => process.exit(0), 10);
  })
  .catch(() => {
    parentPort.postMessage({ buckets, errors: errors + 1, errorStatuses: { worker: 1 }, count, totalMs, maxMs, elapsedMs: performance.now() - startAt });
    try { agent.destroy(); } catch {}
    setTimeout(() => process.exit(0), 10);
  });
