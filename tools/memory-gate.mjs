// A23 deployment memory gate (diagnostic, sandbox-only): 1/2/3 openMemory instance RSS + reload-after-evict cost,
// and default-budget backend steady RSS on a readonly copy of real data (--snapshot <dir> --out <json>).
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { performance } from "node:perf_hooks";

const argOf = (name, def) => {
  const i = process.argv.indexOf("--" + name);
  if (i >= 0 && process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return def;
};
const snapshot = argOf("snapshot", "");
const outFile = argOf("out", join(tmpdir(), "node-memory-gate.json"));
const enginePath = argOf("engine", "");
const engineUrl = enginePath ? pathToFileURL(enginePath).href : new URL("../engine/memory-engine.mjs", import.meta.url).href;
const gui = argOf("gui", new URL("../engine/gui-server.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (!snapshot || !existsSync(snapshot)) { console.error("snapshot dir required"); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rssMB = () => Math.round((process.memoryUsage().rss / 1048576) * 10) / 10;
const heapMB = () => Math.round((process.memoryUsage().heapUsed / 1048576) * 10) / 10;
const round = (n, d = 2) => +Number(n).toFixed(d);
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});
function req(port, path, method = "GET", body = "") {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(body, "utf8") : null;
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: Object.assign({ host: "127.0.0.1:" + port, connection: "close" }, data ? { "content-type": "application/json", "content-length": data.length } : {}, method !== "GET" ? { origin: "http://127.0.0.1:" + port } : {}), timeout: 8000 }, (res) => {
      let t = "";
      res.on("data", (c) => t += c);
      res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, text: t, json: j }); });
    });
    r.on("error", () => resolve({ status: 0, text: "", json: null }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, text: "", json: null }); });
    if (data) r.write(data);
    r.end();
  });
}

const report = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  snapshotLabel: "real-data-readonly-copy",
  gcAvailable: typeof global.gc === "function",
  instances: [],
  reloadAfterEvict: null,
  backend: null,
  gate: {},
  note: "",
};
let child = null;
try {
  const mod = await import(engineUrl);
  const openMemory = mod.openMemory;
  const work = mkdtempSync(join(tmpdir(), "alm-memgate-work-"));
  mkdirSync(join(work, "logs"), { recursive: true });
  const base = rssMB();
  report.instances.push({ count: 0, rssMB: base, heapUsedMB: heapMB(), note: "process baseline (engine imported)" });
  const keep = [];
  for (let i = 1; i <= 3; i++) {
    const proj = join(work, "proj-" + i);
    mkdirSync(proj, { recursive: true });
    const t0 = performance.now();
    const m = openMemory({ projectDir: proj, dataDir: snapshot });
    const st = await m.stats();
    const loadMs = performance.now() - t0;
    keep.push(m);
    report.instances.push({ count: i, rssMB: rssMB(), heapUsedMB: heapMB(), loadMs: round(loadMs), projectCount: st && typeof st.projectCount === "number" ? st.projectCount : null });
    console.log("[gate] instance " + i + " rss=" + rssMB() + "MB heap=" + heapMB() + "MB load=" + round(loadMs) + "ms");
  }
  keep[1] = null;
  keep[2] = null;
  keep.length = 1;
  if (typeof global.gc === "function") { global.gc(); await sleep(150); global.gc(); }
  const beforeReloadRss = rssMB();
  const projR = join(work, "proj-reload");
  mkdirSync(projR, { recursive: true });
  const tR = performance.now();
  const mr = openMemory({ projectDir: projR, dataDir: snapshot });
  await mr.stats();
  const reloadMs = performance.now() - tR;
  report.reloadAfterEvict = { rssBeforeReloadMB: beforeReloadRss, rssAfterReloadMB: rssMB(), heapUsedMB: heapMB(), reloadMs: round(reloadMs), note: "evict instances 2/3, GC when available, reopen openMemory+stats; RSS return to OS depends on GC/runtime" };
  keep.length = 0;
  if (typeof global.gc === "function") { global.gc(); await sleep(100); }

  const port = await freePort();
  const backendProj = join(work, "proj-backend");
  mkdirSync(backendProj, { recursive: true });
  child = spawn(process.execPath, [gui, "--backend-only", "--host", "127.0.0.1", "--port", String(port), "--data-dir", snapshot, "--project", backendProj, "--no-auth", "--bench-sandbox", "--event-loop-window-ms", "1000"], { stdio: "ignore", windowsHide: true });
  let ready = false;
  for (let i = 0; i < 120; i++) { const h = await req(port, "/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
  if (!ready) throw new Error("backend not ready");
  await sleep(6000);
  const rt1 = await req(port, "/api/runtime");
  const rt1p = rt1.json || {};
  const steady = {
    rssMB: rt1p.nodeGuard && rt1p.nodeGuard.rssMB,
    heapUsedMB: rt1p.nodeGuard && rt1p.nodeGuard.heapUsedMB,
    externalMB: rt1p.nodeGuard && rt1p.nodeGuard.externalMB,
    arrayBuffersMB: rt1p.nodeGuard && rt1p.nodeGuard.arrayBuffersMB,
    softMB: rt1p.nodeGuard && rt1p.nodeGuard.softMB,
    hardMB: rt1p.nodeGuard && rt1p.nodeGuard.hardMB,
    restartMode: rt1p.nodeGuard && rt1p.nodeGuard.restartMode,
    memoryState: rt1p.nodeGuard && rt1p.nodeGuard.memoryState,
    memCache: rt1p.memCache || null,
    params: {
      nodeMemorySoftMB: rt1p.nodeGuardConfig && rt1p.nodeGuardConfig.nodeMemorySoftMB,
      nodeMemoryHardMB: rt1p.nodeGuardConfig && rt1p.nodeGuardConfig.nodeMemoryHardMB,
      nodeMemCacheMax: rt1p.nodeGuardConfig && rt1p.nodeGuardConfig.nodeMemCacheMax,
      nodeMemoryRestartMode: rt1p.nodeGuardConfig && rt1p.nodeGuardConfig.nodeMemoryRestartMode,
    },
    peakP95Ms: rt1p.eventLoopLagMs && rt1p.eventLoopLagMs.peakP95Ms,
  };
  const extra = [];
  for (let i = 1; i <= 5; i++) {
    const pj = join(work, "cache-proj-" + i);
    mkdirSync(pj, { recursive: true });
    const x = await req(port, "/api/runtime?project=" + encodeURIComponent(pj));
    extra.push({ i, status: x.status, memCache: x.json && x.json.memCache });
  }
  await sleep(3000);
  const rt2 = await req(port, "/api/runtime");
  const rt2p = rt2.json || {};
  report.backend = {
    port,
    ready,
    steady,
    afterMemCacheFill: {
      rssMB: rt2p.nodeGuard && rt2p.nodeGuard.rssMB,
      heapUsedMB: rt2p.nodeGuard && rt2p.nodeGuard.heapUsedMB,
      externalMB: rt2p.nodeGuard && rt2p.nodeGuard.externalMB,
      softMB: rt2p.nodeGuard && rt2p.nodeGuard.softMB,
      hardMB: rt2p.nodeGuard && rt2p.nodeGuard.hardMB,
      memoryState: rt2p.nodeGuard && rt2p.nodeGuard.memoryState,
      memCache: rt2p.memCache || null,
      peakP95Ms: rt2p.eventLoopLagMs && rt2p.eventLoopLagMs.peakP95Ms,
    },
    extra,
  };
  const hard = steady.hardMB || 2048;
  const soft = steady.softMB || 1024;
  report.gate = {
    steadyRssMB: steady.rssMB,
    afterFillRssMB: rt2p.nodeGuard && rt2p.nodeGuard.rssMB,
    belowHardMB: Number(steady.rssMB) < Number(hard),
    belowSoftMB: Number(steady.rssMB) < Number(soft),
    targetSoftMB: 1024,
    hardMB: hard,
    defaultModeWarnOnly: steady.restartMode === "warn-only",
    deployDecision: Number(steady.rssMB) < Number(hard)
      ? (Number(steady.rssMB) < 1024 ? "steady<1024MB: sandbox hard-restart case passed -> may switch restart per process" : "steady<hard but>=1024MB: keep warn-only and report truthfully")
      : "not below hard limit: auto-restart must NOT be deployed; warn-only only and report truthfully",
  };
  report.note = "Real runtime keeps writing to the real data dir; this gate copies only selected data (memory.shard + mcp-plugins + registry + opts) into a temp dir and points all test instances at the copy. 1/2/3 instances = multiple openMemory instances in one process sharing the copied dataDir with different projectDir values.";
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("[gate] REPORT " + outFile);
  console.log("[gate] SUMMARY " + JSON.stringify({ instances: report.instances, reloadAfterEvict: report.reloadAfterEvict, steady: report.backend.steady, afterFill: report.backend.afterMemCacheFill, gate: report.gate }));
  try { rmSync(work, { recursive: true, force: true }); } catch {}
  rmSync(snapshot, { recursive: true, force: true });
} catch (e) {
  report.error = String((e && e.stack) || e).slice(0, 1500);
  try { mkdirSync(dirname(outFile), { recursive: true }); writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8"); } catch {}
  console.error("[gate] FAILED " + report.error);
  process.exitCode = 1;
} finally {
  try { if (child) child.kill(); } catch {}
}
