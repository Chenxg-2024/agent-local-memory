// Author: Ansel · Chen
// 1.6.0-fixed-r2 T203：冷读 worker + 5–8s 超时 + 60s 缓存 + 按需打开（不阻塞主线程）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverSrc = fs.readFileSync(path.join(ROOT, "engine", "gui-server.mjs"), "utf8");
const workerPath = path.join(ROOT, "engine", "coldread-worker.mjs");
const workerSrc = fs.existsSync(workerPath) ? fs.readFileSync(workerPath, "utf8") : "";
const appSrc = fs.readFileSync(path.join(ROOT, "gui", "app.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 240) : "")); if (ok) pass++; else fail++; };
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

check("coldread-worker.mjs 存在且在工作线程执行 audit/defaultDbPath", !!workerSrc && workerSrc.includes('from "node:worker_threads"') && workerSrc.includes("audit(dbPath, days)") && workerSrc.includes("defaultDbPath"), "");
check("gui-server 冷读改走 worker、默认 60s 缓存/8s 超时、超时 timeout+stale", serverSrc.includes('new URL("./coldread-worker.mjs"') && serverSrc.includes('snapshotArg("coldread-cache-ttl-ms", 60000)') && serverSrc.includes('snapshotArg("coldread-timeout-ms", 8000)') && serverSrc.includes("coldreadCache") && serverSrc.includes("coldread.timeout") && serverSrc.includes("timeout: true") && serverSrc.includes("stale: true") && !serverSrc.includes('await import("./coldread.mjs")'), "");
check("按需打开：coldread worker 仅在请求路径创建（启动函数不预热）", /if \(p === "\/api\/coldread"[\s\S]*?requestColdreadWorker/.test(serverSrc) && !/startNodeGovernance\(\)[\s\S]{0,400}coldreadWorker/.test(serverSrc), "");
check("前端冷读超时/旧缓存提示", appSrc.includes("r.timeout === true") && appSrc.includes("冷读超时") && appSrc.includes("冷读旧缓存"), "");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-coldread-"));
const dataDir = path.join(root, "data");
const projDir = path.join(root, "proj");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });

async function withServer(extraArgs, fn) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", dataDir, "--project", projDir, "--no-auth", ...extraArgs], { stdio: "ignore", windowsHide: true });
  const base = "http://127.0.0.1:" + port;
  async function req(p, ms = 5000) {
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(base + p, { signal: ctrl.signal });
      const j = await r.json().catch(() => null);
      return { status: r.status, json: j, ms: Date.now() - t0 };
    } catch (e) { return { status: 0, error: String((e && e.message) || e), ms: Date.now() - t0 }; }
    finally { clearTimeout(timer); }
  }
  try {
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) break;
      const h = await req("/health", 1000);
      if (h.status === 200) { await fn(req); return; }
      await sleep(100);
    }
    check("夹具后端启动就绪", false, "port=" + port);
  } finally {
    try { if (child.exitCode === null) child.kill(); } catch {}
    await sleep(200);
  }
}

try {
  let firstComputedAt = 0;
  await withServer(["--coldread-cache-ttl-ms", "250", "--coldread-timeout-ms", "1500", "--coldread-test-delay-ms", "120"], async (req) => {
    const r1 = await req("/api/coldread?days=1");
    const j1 = r1.json || {};
    firstComputedAt = j1.computedAt;
    check("首次冷读由 worker 执行（注入 120ms 延迟）返回 cached=false/stale=false", r1.status === 200 && j1.ok === true && j1.cached === false && j1.stale === false && j1.timeout === false && j1.windowDays === 1 && typeof j1.pluginAlert === "number" && j1.cacheTtlMs === 250 && j1.timeoutMs === 1500 && r1.ms >= 100, JSON.stringify({ ms: r1.ms, cached: j1.cached, timeout: j1.timeout, hitPct: j1.hitPct }));
    const r2 = await req("/api/coldread?days=1");
    const j2 = r2.json || {};
    check("TTL 内再次请求命中缓存（快速 cached=true、computedAt 相同）", r2.status === 200 && j2.cached === true && j2.stale === false && j2.timeout === false && j2.computedAt === firstComputedAt && r2.ms < 80 && j2.cacheAgeMs >= 0, JSON.stringify({ ms: r2.ms, cached: j2.cached, age: j2.cacheAgeMs, same: j2.computedAt === firstComputedAt }));
    await sleep(300);
    const r3 = await req("/api/coldread?days=1");
    const j3 = r3.json || {};
    check("TTL(250ms) 过期后重新 worker 刷新（computedAt 更新、cached=false、耗时≥100ms）", r3.status === 200 && j3.cached === false && j3.timeout === false && j3.computedAt > firstComputedAt && r3.ms >= 100, JSON.stringify({ ms: r3.ms, cached: j3.cached, newer: j3.computedAt > firstComputedAt }));
  });

  await withServer(["--coldread-cache-ttl-ms", "500", "--coldread-timeout-ms", "150", "--coldread-test-delay-ms", "900"], async (req) => {
    const r1 = await req("/api/coldread?days=1");
    const j1 = r1.json || {};
    check("超时(150ms<worker900ms)：快速返回 timeout=true/stale=true 明确提示，不等待 worker", r1.status === 200 && j1.ok === true && j1.timeout === true && j1.stale === true && j1.cached === false && String(j1.error || "").includes("冷读超时") && j1.split && j1.split.available === false && j1.timeoutMs === 150 && r1.ms < 600 && r1.ms >= 120, JSON.stringify({ ms: r1.ms, timeout: j1.timeout, stale: j1.stale, error: j1.error }));
    const rt = await req("/api/runtime");
    check("冷读超时不影响主线程/其他 API（/api/runtime 快速 200）", rt.status === 200 && rt.ms < 500 && rt.json && rt.json.ok === true, JSON.stringify({ ms: rt.ms, status: rt.status }));
    const r2 = await req("/api/coldread?days=1");
    const j2 = r2.json || {};
    check("超时后 worker 终止并可再次请求（仍 timeout 清晰返回）", r2.status === 200 && j2.timeout === true && j2.stale === true && r2.ms < 600, JSON.stringify({ ms: r2.ms, timeout: j2.timeout }));
    let logText = "";
    const walk = (d) => { if (!fs.existsSync(d)) return; for (const ent of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, ent.name); if (ent.isDirectory()) walk(f); else if (/\.(jsonl|log)$/.test(ent.name)) { try { logText += fs.readFileSync(f, "utf8"); } catch {} } } };
    walk(path.join(dataDir, "logs"));
    const hits = (logText.match(/coldread\.timeout/g) || []).length;
    check("审计日志记录 coldread.timeout", hits >= 2, "hits=" + hits);
  });
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log("\nCOLDREAD WORKER CACHE OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
