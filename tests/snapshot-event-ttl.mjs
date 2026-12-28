// Author: Ansel · Chen
// 1.6.0-fixed-r2 T202：快照事件驱动 + TTL + 超时旧快照 stale（无主线程同步兜底/无 80ms 周期）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const workerSrc = fs.readFileSync(path.join(ROOT, "engine", "plugin-snapshot-worker.mjs"), "utf8");
const serverSrc = fs.readFileSync(path.join(ROOT, "engine", "gui-server.mjs"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 220) : ""));
  if (ok) pass++;
  else fail++;
};
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});
function readLogText(dir) {
  let out = "";
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, ent.name);
      if (ent.isDirectory()) walk(f);
      else if (/\.(jsonl|log)$/i.test(ent.name)) { try { out += fs.readFileSync(f, "utf8") + "\n"; } catch {} }
    }
  };
  walk(dir);
  return out;
}

check("worker 事件驱动：无 80ms 周期 setInterval/intervalMs", !/setInterval\s*\(/.test(workerSrc) && !/intervalMs/.test(workerSrc) && workerSrc.includes('m.type === "refreshNow"'), "");
check("gui-server 取消主线程同步兜底与 80ms 全量刷新", !serverSrc.includes("ngFallbackSnapshot") && !serverSrc.includes("node.snapshot.fallback") && !/intervalMs:\s*80/.test(serverSrc), "");
check("gui-server TTL/stale 事件与字段", serverSrc.includes("SNAPSHOT_TTL_MS") && serverSrc.includes("SNAPSHOT_WAIT_MS") && serverSrc.includes('ngAudit("snapshot.stale"') && serverSrc.includes("snapAgeMs") && serverSrc.includes("stale: true") && serverSrc.includes('stale: snap.stale === true'), "");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-snap-ttl-"));
const data = path.join(root, "data");
const proj = path.join(root, "proj");
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(proj, { recursive: true });
let child = null;
try {
  const port = await freePort();
  child = spawn(
    process.execPath,
    [
      path.join(ROOT, "engine", "gui-server.mjs"),
      "--backend-only", "--port", String(port), "--data-dir", data, "--project", proj, "--no-auth",
      "--snapshot-ttl-ms", "600", "--snapshot-wait-ms", "70", "--snapshot-test-delay-ms", "320", "--snapshot-route-max-age-ms", "600",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const base = "http://127.0.0.1:" + port;
  async function req(p, ms = 4000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(base + p, { signal: ctrl.signal });
      const j = await r.json().catch(() => null);
      return { status: r.status, json: j };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e) };
    } finally { clearTimeout(t); }
  }
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) break;
    const h = await req("/health", 1200);
    if (h.status === 200) { ready = true; break; }
    await sleep(100);
  }
  check("夹具后端启动就绪", ready, "port=" + port);
  if (ready) {
    const t0 = Date.now();
    const s1 = await req("/api/gateway/snapshot");
    const ms1 = Date.now() - t0;
    check("首次无缓存 + worker 慢(320ms>wait70ms)：超时返回 stale=true 空快照（不主线程同步兜底）", s1.status === 200 && s1.json && s1.json.ok === true && s1.json.stale === true && s1.json.snapAgeMs === null && Array.isArray(s1.json.mcp && s1.json.mcp.items) && ms1 < 1500, JSON.stringify({ ms1, stale: s1.json && s1.json.stale, age: s1.json && s1.json.snapAgeMs }));
    let readyCount = 0;
    const waitEnd = Date.now() + 6000;
    while (Date.now() < waitEnd) {
      const rt = await req("/api/runtime");
      const tel = rt.json && rt.json.snapshotTelemetry;
      if (tel && tel.computedCount >= 1 && tel.pending === false) { readyCount = tel.computedCount; break; }
      await sleep(20);
    }
    check("等待 worker 首次回传（/api/runtime.snapshotTelemetry.computedCount≥1，替代固定睡眠防并发抖动）", readyCount >= 1, "computedCount=" + readyCount);
    const s2 = await req("/api/gateway/snapshot");
    check("worker 事件回传后 TTL 内返回新鲜快照 stale=false", s2.status === 200 && s2.json && s2.json.ok === true && s2.json.stale === false && s2.json.snapAgeMs !== null && s2.json.computedAt > 0, JSON.stringify({ stale: s2.json && s2.json.stale, age: s2.json && s2.json.snapAgeMs, items: s2.json && s2.json.mcp && s2.json.mcp.items && s2.json.mcp.items.length }));
    await sleep(700);
    const t1 = Date.now();
    const s3 = await req("/api/gateway/snapshot");
    const ms3 = Date.now() - t1;
    check("TTL(600ms) 过期 + worker 慢：返回旧快照且 stale=true、snapAgeMs>600（旧快照内容保留）", s3.status === 200 && s3.json && s3.json.ok === true && s3.json.stale === true && Number(s3.json.snapAgeMs) > 600 && s3.json.computedAt === s2.json.computedAt && JSON.stringify(s3.json.mcp) === JSON.stringify(s2.json.mcp) && ms3 < 1200, JSON.stringify({ ms3, stale: s3.json && s3.json.stale, age: s3.json && s3.json.snapAgeMs, same: s3.json && s2.json && s3.json.computedAt === s2.json.computedAt }));
    const logText = readLogText(path.join(data, "logs"));
    const lines = logText.split(/\r?\n/).filter((l) => l.includes("snapshot.stale") || l.includes("snapshot.fallback"));
    const staleRows = lines.filter((l) => l.includes("snapshot.stale")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    check("日志含 snapshot.stale 且带 snapAgeMs/stale=true；无 snapshot.fallback", staleRows.length >= 2 && staleRows.every((r) => r.stale === true && Object.prototype.hasOwnProperty.call(r, "snapAgeMs")) && !lines.some((l) => l.includes("snapshot.fallback")), JSON.stringify({ stale: staleRows.length, fallback: lines.filter((l) => l.includes("snapshot.fallback")).length, sample: staleRows[staleRows.length - 1] }));
  }
} finally {
  try { if (child && child.exitCode === null) child.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log("\nSNAPSHOT EVENT TTL OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
