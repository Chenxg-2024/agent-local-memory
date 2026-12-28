// Author: Ansel · Chen
// 1.6.0-fixed-r2 T202/T205 P2-1 修订：网关快照路由事件驱动新鲜度阈值 150ms + worker 计算预算（80ms 轮询上限/空闲 0 计算）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverSrc = fs.readFileSync(path.join(ROOT, "engine", "gui-server.mjs"), "utf8");
const workerSrc = fs.readFileSync(path.join(ROOT, "engine", "plugin-snapshot-worker.mjs"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 260) : ""));
  if (ok) pass++;
  else fail++;
};
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

check("静态：网关路由默认新鲜度阈值 150ms + 计算计数/遥测 + /api/runtime 暴露 snapshotTelemetry", serverSrc.includes('snapshotArg("snapshot-route-max-age-ms", 150)') && serverSrc.includes("snapshotComputedCount += 1;") && serverSrc.includes("function snapshotTelemetry()") && serverSrc.includes("snapshotTelemetry: snapshotTelemetry()") && serverSrc.includes("maxAgeMs: SNAPSHOT_ROUTE_MAX_AGE_MS"), "");
check("静态：快照 worker 仍无 setInterval/intervalMs（无周期全量刷新）", !/setInterval\s*\(/.test(workerSrc) && !/intervalMs/.test(workerSrc), "");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-snap-budget-"));
const dataDir = path.join(root, "data");
const projDir = path.join(root, "proj");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });
let child = null;
try {
  const port = await freePort();
  child = spawn(process.execPath, [path.join(ROOT, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", dataDir, "--project", projDir, "--no-auth", "--snapshot-route-max-age-ms", "150", "--snapshot-ttl-ms", "5000", "--snapshot-wait-ms", "1500", "--snapshot-test-delay-ms", "0"], { stdio: "ignore", windowsHide: true });
  const base = "http://127.0.0.1:" + port;
  async function req(p, ms = 4000) {
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(base + p, { signal: ctrl.signal });
      const j = await r.json().catch(() => null);
      return { status: r.status, json: j, ms: Date.now() - t0 };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e), ms: Date.now() - t0 };
    } finally { clearTimeout(timer); }
  }
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) break;
    const h = await req("/health", 1000);
    if (h.status === 200) { ready = true; break; }
    await sleep(100);
  }
  check("夹具后端启动就绪", ready, "port=" + port);
  if (ready) {
    const rt0 = await req("/api/runtime");
    const t0 = rt0.json && rt0.json.snapshotTelemetry;
    check("启动无预热：/api/runtime.snapshotTelemetry computedCount=0/refreshRequested=0，阈值 150/TTL 5000", rt0.status === 200 && t0 && t0.computedCount === 0 && t0.refreshRequested === 0 && t0.routeMaxAgeMs === 150 && t0.ttlMs === 5000, JSON.stringify(t0));

    await sleep(350);
    const idleRt = await req("/api/runtime");
    const ti = idleRt.json && idleRt.json.snapshotTelemetry;
    check("空闲 350ms 无周期计算：computedCount 仍为 0（无 setInterval 主动刷新）", idleRt.status === 200 && ti && ti.computedCount === 0, JSON.stringify(ti));

    const polls = 12;
    let okPolls = 0;
    let stalePolls = 0;
    let maxMs = 0;
    const start = Date.now();
    for (let i = 0; i < polls; i++) {
      const s = await req("/api/gateway/snapshot");
      if (s.status === 200 && s.json && s.json.ok === true && Number.isFinite(s.json.computedAt)) okPolls++;
      if (s.json && s.json.stale === true) stalePolls++;
      maxMs = Math.max(maxMs, s.ms);
      if (i < polls - 1) await sleep(80);
    }
    const elapsed = Date.now() - start;
    const afterRt = await req("/api/runtime");
    const ta = afterRt.json && afterRt.json.snapshotTelemetry;
    const computed = ta ? ta.computedCount : -1;
    const upper = Math.ceil(elapsed / 160) + 2;
    check("80ms 模拟轮询 12 次：全部 200，worker 计算次数受限且明显少于轮询次数（每约 2 次轮询 1 次计算）", okPolls === polls && stalePolls === 0 && ta && computed >= 4 && computed <= 8 && computed <= upper && computed < polls, JSON.stringify({ polls, okPolls, elapsed, computed, upper, refreshRequested: ta && ta.refreshRequested, maxMs }));

    await sleep(650);
    const idle2 = await req("/api/runtime");
    const td = idle2.json && idle2.json.snapshotTelemetry;
    check("停止轮询 650ms 后：computedCount/refreshRequested 不再增长（空闲 0 计算）", idle2.status === 200 && td && td.computedCount === computed && td.refreshRequested === (ta ? ta.refreshRequested : -1), JSON.stringify({ before: computed, after: td && td.computedCount, reqBefore: ta && ta.refreshRequested, reqAfter: td && td.refreshRequested }));
  }
} finally {
  try { if (child && child.exitCode === null) child.kill(); } catch {}
  await sleep(250);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log("\nSNAPSHOT POLL BUDGET OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
