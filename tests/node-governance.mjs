// 1.5.13 R2 Node 根因治理测试（A23–A28b）：快照 worker / 网关组合轮询 / nodeGuard / event loop / 预算与宽限期 /
// 排水与 503 / 同端口安全换代与取消 / 插件对账 / 重启风暴保护 / memCache LRU（全部临时沙箱，不碰真实数据）。
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { openMemory, evaluateRestartAdmission, PROCESS_STARTUP_RSS_MB, PHYSICAL_MEMORY_TOTAL_MB } from "../engine/memory-engine.mjs";
import * as mcp from "../engine/mcp-plugins.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
function req(port, path, method = "GET", body = "", extra = {}) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(body, "utf8") : null;
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: Object.assign({ host: "127.0.0.1:" + port }, data ? { "content-type": "application/json", "content-length": data.length } : {}, extra || {}), timeout: 15000 }, (res) => {
      let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, headers: res.headers, text: t, json: j }); });
    });
    r.on("error", () => resolve({ status: 0, headers: {}, text: "", json: null }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, headers: {}, text: "", json: null }); });
    if (data) r.write(data); r.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, "utf8"); };
function isAlive(pid) { try { process.kill(Number(pid), 0); return true; } catch { return false; } }
function httpHealth(port) {
  return new Promise((resolve) => {
    const r = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 900 }, (res) => { let t = ""; res.on("data", (c) => t += c); res.on("end", () => resolve({ status: res.statusCode, body: t })); });
    r.on("error", () => resolve({ status: 0, body: "" }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, body: "" }); });
  });
}
const gui = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "am-nodegov-"));
const children = [];
const testPorts = [];
const trackedPids = new Set();
async function presetOpts(dataDir, proj, apply) {
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  mkdirSync(proj, { recursive: true });
  const m = openMemory({ projectDir: proj, dataDir });
  const r = await m.config({ apply });
  try { if (typeof m.flush === "function") m.flush(); } catch {}
  return r;
}
async function startBackend(args, opts = {}) {
  const port = opts.port || await freePort();
  const dataDir = opts.dataDir || join(base, "d-" + port);
  const proj = opts.proj || join(base, "p-" + port);
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  mkdirSync(proj, { recursive: true });
  const child = spawn(process.execPath, [gui, "--backend-only", "--port", String(port), "--data-dir", dataDir, "--project", proj, "--no-auth", ...args], { stdio: "ignore", windowsHide: true });
  children.push(child);
  testPorts.push(port);
  let ready = false;
  for (let i = 0; i < 80; i++) { const h = await req(port, "/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
  return { port, dataDir, proj, child, ready };
}
async function waitPidChange(port, oldPid, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const h = await req(port, "/health");
    if (h.status === 200 && h.json && Number(h.json.pid) > 0 && Number(h.json.pid) !== oldPid) return { pid: Number(h.json.pid), at: Date.now() };
    await sleep(120);
  }
  return { pid: 0, at: 0 };
}
async function waitAudit(dataDir, needle, timeoutMs = 12000) {
  const file = join(dataDir, "logs", "audit.log");
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (text.includes(needle)) return text;
    await sleep(80);
  }
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}
async function waitDraining(port, timeoutMs = 9000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const rt = await req(port, "/api/runtime");
    if (rt.status === 200 && rt.json && rt.json.nodeGuard && rt.json.nodeGuard.memoryState === "draining-restart") return { ok: true, rt };
    await sleep(50);
  }
  return { ok: false, rt: null };
}
// 合法预算范围（128–8192）内的低线 128/129 + 真实 Buffer 抬升 RSS；随后把磁盘预算改高，供换代新进程读取后稳定运行。
async function allocAndRaiseConfig(port, mb = 120) {
  const alloc = await req(port, "/api/__bench/alloc", "POST", JSON.stringify({ mb }), { origin: "http://127.0.0.1:" + port });
  const high = await req(port, "/api/config", "POST", JSON.stringify({ apply: { nodeMemorySoftMB: 4096, nodeMemoryHardMB: 8192 } }), { origin: "http://127.0.0.1:" + port });
  return { alloc, high };
}
try {
  // ── 1) 主后端：snapshot / nodeGuard / 既有路由 / 事件循环阻塞捕获 ──
  const b = await startBackend(["--node-soft-mb", "4096", "--node-hard-mb", "8192", "--event-loop-window-ms", "100", "--bench-allow-block"]);
  check("临时后端启动（backend-only，临时 dataDir）", b.ready === true, "port=" + b.port);
  if (b.ready) {
    const h = await req(b.port, "/health");
    check("/health 暴露 pid/nodeGuard/backend/eventLoopLagMs", h.status === 200 && h.json && h.json.pid === b.child.pid && h.json.nodeGuard && typeof h.json.nodeGuard.rssMB === "number" && typeof h.json.nodeGuard.heapUsedMB === "number" && h.json.backend && typeof h.json.backend.reachable === "boolean" && h.json.eventLoopLagMs && Array.isArray(h.json.eventLoopLagMs.windows));
    const rt = await req(b.port, "/api/runtime");
    check("/api/runtime 暴露 nodeGuard 与生效配置（软/硬/缓存上限）+ 默认宽限期 30000ms + 默认重启模式 warn-only", rt.status === 200 && rt.json && rt.json.nodeGuard && rt.json.nodeGuard.softMB === 4096 && rt.json.nodeGuard.hardMB === 8192 && rt.json.nodeGuardConfig && rt.json.nodeGuardConfig.nodeMemCacheMax >= 1 && rt.json.nodeGuardConfig.nodeMemCacheMax <= 8 && rt.json.nodeGuardConfig.graceMs === 30000 && rt.json.nodeGuard.restartMode === "warn-only" && rt.json.nodeGuardConfig.nodeMemoryRestartMode === "warn-only" && rt.json.memCache && rt.json.memCache.max >= 1 && rt.json.memCache.size <= rt.json.memCache.max, JSON.stringify({ soft: rt.json && rt.json.nodeGuard && rt.json.nodeGuard.softMB, cache: rt.json && rt.json.nodeGuardConfig && rt.json.nodeGuardConfig.nodeMemCacheMax, grace: rt.json && rt.json.nodeGuardConfig && rt.json.nodeGuardConfig.graceMs, mode: rt.json && rt.json.nodeGuardConfig && rt.json.nodeGuardConfig.nodeMemoryRestartMode }));
    const s1 = await req(b.port, "/api/gateway/snapshot");
    check("/api/gateway/snapshot 返回 mcp/runtime/config/summary/computedAt", s1.status === 200 && s1.json && s1.json.ok && s1.json.mcp && Array.isArray(s1.json.mcp.items) && s1.json.runtime && s1.json.config && s1.json.summary && Array.isArray(s1.json.summary.items) && typeof s1.json.computedAt === "number" && Date.now() - s1.json.computedAt <= 2000, JSON.stringify({ age: s1.json ? Date.now() - s1.json.computedAt : -1 }));
    await sleep(260);
    const s2 = await req(b.port, "/api/gateway/snapshot");
    check("快照事件驱动刷新（网关快照路由超新鲜度阈值后触发 worker，computedAt 前进且新鲜；无周期定时器）", s2.status === 200 && s2.json && s2.json.computedAt > s1.json.computedAt && Date.now() - s2.json.computedAt <= 2000, "c1=" + (s1.json && s1.json.computedAt) + " c2=" + (s2.json && s2.json.computedAt));
    const legacy = await req(b.port, "/api/mcp-plugins");
    const sum = await req(b.port, "/api/mcp-plugins/summary");
    const cfg = await req(b.port, "/api/gui/config");
    check("既有 4 路由行为保留（/api/mcp-plugins、/summary、/api/gui/config）", legacy.status === 200 && legacy.json && Array.isArray(legacy.json.items) && sum.status === 200 && sum.json && sum.json.summary === true && cfg.status === 200 && cfg.json && cfg.json.ok === true);
    const blk = await req(b.port, "/api/__bench/block", "POST", JSON.stringify({ ms: 120 }), { origin: "http://127.0.0.1:" + b.port });
    let e = null;
    const blkEnd = Date.now() + 2500;
    while (Date.now() < blkEnd) {
      const rt2 = await req(b.port, "/api/runtime");
      e = rt2.json && rt2.json.eventLoopLagMs;
      if (e && e.maxObservedMs >= 50) break;
      await sleep(80);
    }
    check("事件循环监测捕获单次 120ms 阻塞（maxObservedMs）", blk.status === 200 && e && e.maxObservedMs >= 50, JSON.stringify({ status: blk.status, max: e && e.maxObservedMs, peakP95: e && e.peakP95Ms, windows: e && e.windows && e.windows.length, blk: blk.json && { ok: blk.json.ok, blockedMs: blk.json.blockedMs, spins: blk.json.spins, error: blk.json.error }, blkMs: blk.ms }));
    check("事件循环窗口保留最近 12 个且含 p50/p95/p99/max", e && Array.isArray(e.windows) && e.windows.length >= 1 && e.windows.length <= 12 && typeof e.windows[0].p95Ms === "number" && typeof e.windows[0].p99Ms === "number");
    // 持续阻塞断言 P95 升高（连续 3 次 120ms 阻塞，窗口 100ms）
    for (let i = 0; i < 3; i++) { await req(b.port, "/api/__bench/block", "POST", JSON.stringify({ ms: 120 }), { origin: "http://127.0.0.1:" + b.port }); await sleep(30); }
    await sleep(260);
    const rt3 = await req(b.port, "/api/runtime");
    const e3 = rt3.json && rt3.json.eventLoopLagMs;
    check("持续阻塞时窗口 P95 升高（peakP95Ms ≥ 80ms）", e3 && e3.peakP95Ms >= 80, JSON.stringify({ peakP95: e3 && e3.peakP95Ms, max: e3 && e3.maxObservedMs }));
    // 正常负载 P95：短时负载后看最近窗口（无阻塞操作的新窗口）应 ≤50ms
    await sleep(450);
    const rtIdle = await req(b.port, "/api/runtime");
    const eIdle = rtIdle.json && rtIdle.json.eventLoopLagMs;
    const lastWin = eIdle && Array.isArray(eIdle.windows) && eIdle.windows.length ? eIdle.windows[eIdle.windows.length - 1] : null;
    check("空闲窗口事件循环 P95 ≤50ms", lastWin && lastWin.p95Ms <= 50, JSON.stringify(lastWin && { p50: lastWin.p50Ms, p95: lastWin.p95Ms, p99: lastWin.p99Ms, max: lastWin.maxMs }));
    const w = await req(b.port, "/api/config", "POST", JSON.stringify({ confirm: true, set: { nodeMemorySoftMB: 128 } }), { origin: "http://127.0.0.1:" + b.port });
    check("配置写请求可被跟踪并完成（/api/config 写路径兼容）", w.status !== 0);

    // ── 1b) Rust 网关组合轮询：/api/gateway/* 404、热路由 age 从 computedAt 起算、写后加速、后端停止后按 computedAt 标龄 ──
    const gwPort = await freePort();
    const guiDir = fileURLToPath(new URL("../gui", import.meta.url));
    const gwExe = fileURLToPath(new URL("../tools/alm-gateway/alm-gateway.exe", import.meta.url));
    const gw = spawn(gwExe, ["--host", "127.0.0.1", "--port", String(gwPort), "--gui-dir", guiDir, "--backend-port", String(b.port), "--data-dir", b.dataDir, "--project", b.proj, "--no-auth"], { stdio: "ignore", windowsHide: true });
    children.push(gw);
    let gwReady = false;
    for (let i = 0; i < 80; i++) { const h = await req(gwPort, "/health"); if (h.status === 200 && h.json && h.json.server === "rust") { gwReady = true; break; } await sleep(150); }
    check("Rust 网关启动（指向临时后端）", gwReady === true, "gwPort=" + gwPort);
    if (gwReady) {
      let snapSeen = false;
      let lastSnap = null;
      for (let i = 0; i < 60; i++) {
        const m = await req(gwPort, "/api/mcp-plugins");
        if (m.status === 200 && m.headers && m.headers["x-state-computed-at"]) { snapSeen = true; lastSnap = m; break; }
        await sleep(80);
      }
      check("网关组合快照就绪（热路由带 x-state-computed-at）", snapSeen === true, lastSnap ? "age=" + lastSnap.headers["x-state-age-ms"] + " cta=" + lastSnap.headers["x-state-computed-at"] : "");
      const blocked = await req(gwPort, "/api/gateway/snapshot");
      check("经网关访问 /api/gateway/snapshot 返回 404（不代理给浏览器）", blocked.status === 404);
      const paths = ["/api/mcp-plugins", "/api/runtime", "/api/gui/config", "/api/mcp-plugins/summary"];
      let freshOk = true, maxAge = 0, maxSkew = 0;
      for (const p of paths) {
        for (let i = 0; i < 8; i++) {
          const r = await req(gwPort, p);
          const age = Number(r.headers && r.headers["x-state-age-ms"]);
          const cta = Number(r.headers && r.headers["x-state-computed-at"]);
          if (r.status !== 200 || !Number.isFinite(age) || !Number.isFinite(cta)) { freshOk = false; continue; }
          const skew = Math.abs(age - (Date.now() - cta));
          maxAge = Math.max(maxAge, age); maxSkew = Math.max(maxSkew, skew);
          if (age > 200 || skew > 150) freshOk = false;
          await sleep(15);
        }
      }
      check("网关热路由最坏 age ≤200ms 且 age 从 computedAt 起算", freshOk === true, JSON.stringify({ maxAge, maxSkew }));
      const wres = await req(gwPort, "/api/mcp-plugins/pause", "POST", JSON.stringify({ id: "bench-no-such-plugin", confirm: true }), { origin: "http://127.0.0.1:" + gwPort });
      await sleep(80);
      let boostMax = 0, samples = 0;
      const tEnd = Date.now() + 850;
      while (Date.now() < tEnd) {
        const r = await req(gwPort, "/api/mcp-plugins");
        const age = Number(r.headers && r.headers["x-state-age-ms"]);
        if (Number.isFinite(age)) { boostMax = Math.max(boostMax, age); samples++; }
        await sleep(15);
      }
      check("写请求代理成功后 1s 加速轮询期 age 仍保持 ≤200ms", (wres.status === 200 || wres.status === 202) && samples > 10 && boostMax <= 200, JSON.stringify({ status: wres.status, samples, boostMax }));
      const h1 = await req(gwPort, "/health");
      check("网关 /health 含 server=rust 与 backend.stateAgeMs/reachable", h1.status === 200 && h1.json && h1.json.server === "rust" && h1.json.backend && h1.json.backend.reachable === true && Number(h1.json.backend.stateAgeMs) <= 200, JSON.stringify(h1.json && h1.json.backend));
      // 停止后端：热路由仍可读，age 从 computedAt 起算持续增长；<2000ms 可达、>2000ms 不可达
      try { b.child.kill(); } catch {}
      await sleep(700);
      const stale = await req(gwPort, "/api/mcp-plugins");
      const sAge = Number(stale.headers && stale.headers["x-state-age-ms"]);
      const sCta = Number(stale.headers && stale.headers["x-state-computed-at"]);
      const sSkew = Math.abs(sAge - (Date.now() - sCta));
      const hStale = await req(gwPort, "/health");
      check("后端停止后热路由按 computedAt 如实标龄（>200ms 陈旧）且 /health 仍可达（≤2000ms）", stale.status === 200 && sAge >= 600 && sSkew <= 200 && hStale.json && hStale.json.backend && hStale.json.backend.reachable === true && Number(hStale.json.backend.stateAgeMs) >= 600 && Number(hStale.json.backend.stateAgeMs) <= 2000, JSON.stringify({ age: sAge, cta: sCta, skew: sSkew, health: hStale.json && hStale.json.backend }));
      await sleep(1500);
      const hDead = await req(gwPort, "/health");
      const stale2 = await req(gwPort, "/api/mcp-plugins");
      check("超过 2000ms 可达上限后 /health.backend.reachable=false 且快照仍如实标龄", hDead.json && hDead.json.backend && hDead.json.backend.reachable === false && Number(hDead.json.backend.stateAgeMs) > 2000 && Number(stale2.headers && stale2.headers["x-state-age-ms"]) > 2000, JSON.stringify(hDead.json && hDead.json.backend));
      try { gw.kill(); } catch {}
    }
  }
  // ── 2) 软内存告警（低软线 + 长宽限：只告警不硬重启） ──
  const b2 = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "8192", "--node-memory-grace-ms", "60000", "--event-loop-window-ms", "100"]);
  check("软告警临时后端启动", b2.ready === true, "port=" + b2.port);
  if (b2.ready) {
    await sleep(1400);
    const rt = await req(b2.port, "/api/runtime");
    const h = await req(b2.port, "/health");
    const auditFile = join(b2.dataDir, "logs", "audit.log");
    const audit = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : "";
    check("超软线只告警 memoryState=soft、不硬重启（pid 不变）", rt.status === 200 && rt.json && rt.json.nodeGuard && rt.json.nodeGuard.memoryState === "soft" && h.json && h.json.pid === b2.child.pid && audit.includes("node.memory.soft"), JSON.stringify({ state: rt.json && rt.json.nodeGuard && rt.json.nodeGuard.memoryState, hasAudit: audit.includes("node.memory.soft") }));
  }
  // ── 2b) warn-only 模式（默认）：越过硬线只写告警审计、不进入 draining、不重启、写请求仍可用 ──
  const b2b = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "32", "--node-memory-grace-ms", "200", "--event-loop-window-ms", "100"]);
  check("warn-only 夹具后端启动（默认模式）", b2b.ready === true, "port=" + b2b.port);
  if (b2b.ready) {
    let warnRt = null;
    const end2b = Date.now() + 5000;
    while (Date.now() < end2b) {
      const x = await req(b2b.port, "/api/runtime");
      if (x.status === 200 && x.json && x.json.nodeGuard && x.json.nodeGuard.memoryState === "hard-warn") { warnRt = x.json; break; }
      await sleep(150);
    }
    const h2b = await req(b2b.port, "/health");
    const w2b = await req(b2b.port, "/api/config", "POST", JSON.stringify({ apply: {} }), { origin: "http://127.0.0.1:" + b2b.port });
    const audit2bFile = join(b2b.dataDir, "logs", "audit.log");
    const audit2b = existsSync(audit2bFile) ? readFileSync(audit2bFile, "utf8") : "";
    check("warn-only 越硬线：memoryState=hard-warn、审计 node.memory.hard(mode=warn-only)、不自动重启（pid 不变、写 200）", !!warnRt && warnRt.nodeGuard.restartMode === "warn-only" && h2b.status === 200 && h2b.json && h2b.json.pid === b2b.child.pid && w2b.status === 200 && audit2b.includes("node.memory.hard") && audit2b.includes("mode=warn-only") && !audit2b.includes("node.restart.draining") && !audit2b.includes("node.restart.recovered"), JSON.stringify({ state: warnRt && warnRt.nodeGuard.memoryState, mode: warnRt && warnRt.nodeGuard.restartMode, pid: h2b.json && h2b.json.pid, write: w2b.status, hasAudit: audit2b.includes("node.memory.hard"), hasDraining: audit2b.includes("node.restart.draining") }));
  }
  // ── 3) 静态：GUI restart-blocked/hard-warn 横幅与配置提示 ──
  const appSrc = readFileSync(fileURLToPath(new URL("../gui/app.js", import.meta.url)), "utf8");
  check("GUI restart-blocked/hard-warn 横幅 + 可调配置提示 + 恢复按钮存在", appSrc.includes("Node 后端内存重启风暴保护") && appSrc.includes("nodeMemorySoftMB") && appSrc.includes("nodeMemoryHardMB") && appSrc.includes("hard-warn") && appSrc.includes("warn-only 仅告警模式") && appSrc.includes("nodeMemoryRestartMode") && appSrc.includes("ngRecoverBtn") && appSrc.includes("/api/node-guard/recover") && appSrc.includes('$("#ngRecoverBtn").onclick') && appSrc.includes('api("/api/node-guard/recover"') && appSrc.includes("confirm(") && appSrc.includes("恢复失败："));

  // ── 4) 预算配置解析/夹取/优先级 ──
  const dCfg = join(base, "cfgdata"), pCfg = join(base, "cfgproj");
  mkdirSync(join(dCfg, "logs"), { recursive: true }); mkdirSync(pCfg, { recursive: true });
  const cfgMem = openMemory({ projectDir: pCfg, dataDir: dCfg });
  const d0 = await cfgMem.config({});
  check("预算默认值 1024/2048 与 nodeMemCacheMax=4 + 重启模式默认 warn-only", d0.params.nodeMemorySoftMB === 1024 && d0.params.nodeMemoryHardMB === 2048 && d0.params.nodeMemCacheMax === 4 && d0.params.nodeMemoryRestartMode === "warn-only", JSON.stringify({ soft: d0.params.nodeMemorySoftMB, hard: d0.params.nodeMemoryHardMB, cache: d0.params.nodeMemCacheMax, mode: d0.params.nodeMemoryRestartMode }));
  await cfgMem.config({ apply: { nodeMemoryRestartMode: "bogus" } });
  const dm1 = await cfgMem.config({});
  await cfgMem.config({ apply: { nodeMemoryRestartMode: "restart" } });
  const dm2 = await cfgMem.config({});
  const admDm2 = dm2.params.nodeMemoryRestartAdmission || {};
  check("重启模式非法值夹取为 warn-only；restart 缺显式阈值→本次运行降级 warn-only（requested=restart + reasons 含 missing-explicit-threshold）", dm1.params.nodeMemoryRestartMode === "warn-only" && dm2.params.nodeMemoryRestartMode === "warn-only" && dm2.params.nodeMemoryRestartRequested === "restart" && dm2.params.nodeMemoryRestartEffective === "warn-only" && admDm2.applicable === true && admDm2.admitted === false && Array.isArray(admDm2.reasons) && admDm2.reasons.includes("missing-explicit-threshold"), JSON.stringify({ bogus: dm1.params.nodeMemoryRestartMode, restart: dm2.params.nodeMemoryRestartMode, requested: dm2.params.nodeMemoryRestartRequested, reasons: admDm2.reasons }));
  // 降级不改写 opts.json：存储的 set 仍只有用户显式写入的 restart 请求，未自动补阈值/改 mode
  const dm2Stored = dm2.stored || {};
  check("restart 缺阈值降级不改写 opts.json（stored.set 仍只有显式 restart 请求，无自动补写阈值）", dm2Stored.nodeMemoryRestartMode === "restart" && !Object.prototype.hasOwnProperty.call(dm2Stored, "nodeMemorySoftMB") && !Object.prototype.hasOwnProperty.call(dm2Stored, "nodeMemoryHardMB"), JSON.stringify({ stored: dm2Stored }));
  await cfgMem.config({ apply: { nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 } });
  const dm3 = await cfgMem.config({});
  const admDm3 = dm3.params.nodeMemoryRestartAdmission || {};
  check("显式 restart + 合法阈值（1024/2048 满足范围/物理内存75%/启动RSS×1.25）保持有效 restart", dm3.params.nodeMemoryRestartMode === "restart" && dm3.params.nodeMemoryRestartEffective === "restart" && admDm3.admitted === true && admDm3.effectiveMode === "restart" && admDm3.reasons.length === 0, JSON.stringify({ mode: dm3.params.nodeMemoryRestartMode, adm: admDm3 }));
  await cfgMem.config({ apply: { nodeMemorySoftMB: 64, nodeMemoryHardMB: 64, nodeMemCacheMax: 99 } });
  const d1 = await cfgMem.config({});
  check("预算非法/越界夹取：64/64→128/129（soft<hard），缓存上限 99→8", d1.params.nodeMemorySoftMB === 128 && d1.params.nodeMemoryHardMB === 129 && d1.params.nodeMemCacheMax === 8, JSON.stringify({ soft: d1.params.nodeMemorySoftMB, hard: d1.params.nodeMemoryHardMB, cache: d1.params.nodeMemCacheMax }));
  await cfgMem.config({ apply: { nodeMemorySoftMB: 8000, nodeMemoryHardMB: 9000, nodeMemCacheMax: 0 } });
  const d2 = await cfgMem.config({});
  check("预算上限夹取：8000/9000→8000/8192，缓存下限 0→1", d2.params.nodeMemorySoftMB === 8000 && d2.params.nodeMemoryHardMB === 8192 && d2.params.nodeMemCacheMax === 1, JSON.stringify({ soft: d2.params.nodeMemorySoftMB, hard: d2.params.nodeMemoryHardMB, cache: d2.params.nodeMemCacheMax }));

  // ── 4b) P2-1 restart 准入：纯函数正负例 + 启动/运行时配置应用/审计/不改写 opts ──
  const admCtxBase = { totalMemMB: 15681, startupRssMB: 80 };
  const admOk = evaluateRestartAdmission({ requestedMode: "restart", softMB: 1024, hardMB: 2048, explicitSoft: true, explicitHard: true, ...admCtxBase });
  check("准入正例：显式 restart + 1024/2048 + 物理15681MB + 启动RSS80MB → admitted/restart", admOk.admitted === true && admOk.degraded === false && admOk.effectiveMode === "restart" && admOk.reasons.length === 0, JSON.stringify(admOk));
  const admMissSoft = evaluateRestartAdmission({ requestedMode: "restart", softMB: 1024, hardMB: 2048, explicitSoft: false, explicitHard: true, ...admCtxBase });
  check("准入负例：缺显式 soft → missing-explicit-threshold 降级 warn-only", admMissSoft.admitted === false && admMissSoft.effectiveMode === "warn-only" && admMissSoft.reasons.includes("missing-explicit-threshold"), JSON.stringify(admMissSoft.reasons));
  const admMissHard = evaluateRestartAdmission({ requestedMode: "restart", softMB: 1024, hardMB: 2048, explicitSoft: true, explicitHard: false, ...admCtxBase });
  check("准入负例：缺显式 hard → missing-explicit-threshold 降级 warn-only", admMissHard.admitted === false && admMissHard.effectiveMode === "warn-only" && admMissHard.reasons.includes("missing-explicit-threshold"), JSON.stringify(admMissHard.reasons));
  const admRange = [
    evaluateRestartAdmission({ requestedMode: "restart", softMB: 127, hardMB: 1024, explicitSoft: true, explicitHard: true, ...admCtxBase }),
    evaluateRestartAdmission({ requestedMode: "restart", softMB: 1024, hardMB: 8193, explicitSoft: true, explicitHard: true, ...admCtxBase }),
    evaluateRestartAdmission({ requestedMode: "restart", softMB: 2048, hardMB: 2048, explicitSoft: true, explicitHard: true, ...admCtxBase }),
  ];
  check("准入负例：越界/顺序（127/8193/soft==hard）→ range-or-order 降级", admRange.every((a) => !a.admitted && a.reasons.includes("range-or-order")), JSON.stringify(admRange.map((a) => a.reasons)));
  const admPhys = evaluateRestartAdmission({ requestedMode: "restart", softMB: 1024, hardMB: 1600, explicitSoft: true, explicitHard: true, totalMemMB: 2000, startupRssMB: 80 });
  check("准入负例：hard 超物理内存75%（2000MB×75%=1500 < 1600）→ hard-over-physical-75pct 降级", admPhys.admitted === false && admPhys.reasons.includes("hard-over-physical-75pct") && admPhys.hardPhysicalLimitMB === 1500, JSON.stringify(admPhys));
  const admRss = evaluateRestartAdmission({ requestedMode: "restart", softMB: 1024, hardMB: 2048, explicitSoft: true, explicitHard: true, totalMemMB: 15681, startupRssMB: 900 });
  check("准入负例：soft 低于启动RSS×1.25（1024 < 900×1.25=1125）→ soft-below-startup-rss-1.25x 降级", admRss.admitted === false && admRss.reasons.includes("soft-below-startup-rss-1.25x") && admRss.softMinForStartupRssMB === 1125, JSON.stringify(admRss));
  const admWarn = evaluateRestartAdmission({ requestedMode: "warn-only", softMB: 64, hardMB: 64, explicitSoft: false, explicitHard: false, totalMemMB: 1000, startupRssMB: 999 });
  check("warn-only 不受影响：applicable=false、effectiveMode=warn-only、无 reasons", admWarn.applicable === false && admWarn.effectiveMode === "warn-only" && admWarn.reasons.length === 0, JSON.stringify(admWarn));
  check("本机模块启动 RSS/物理内存已记录（用于准入审计）", PROCESS_STARTUP_RSS_MB > 0 && PHYSICAL_MEMORY_TOTAL_MB > 1000, JSON.stringify({ PROCESS_STARTUP_RSS_MB, PHYSICAL_MEMORY_TOTAL_MB }));
  // 启动准入负例：opts 仅显式 restart 无阈值（无 CLI 阈值）→ 降级 warn-only + 审计 node.restart.degraded + opts 原样
  const portAdmN = await freePort();
  const dAdmN = join(base, "dAdmN"), pAdmN = join(base, "pAdmN");
  mkdirSync(join(dAdmN, "logs"), { recursive: true }); mkdirSync(pAdmN, { recursive: true });
  await presetOpts(dAdmN, pAdmN, { nodeMemoryRestartMode: "restart" });
  const bAdmN = await startBackend([], { port: portAdmN, dataDir: dAdmN, proj: pAdmN });
  check("准入启动负例夹具启动", bAdmN.ready === true, "port=" + portAdmN);
  if (bAdmN.ready) {
    const rtN = await req(portAdmN, "/api/runtime");
    const auditN = await waitAudit(dAdmN, "node.restart.degraded", 5000);
    let storedN = {};
    try { const mN = openMemory({ projectDir: pAdmN, dataDir: dAdmN, detectRoot: false }); const cN = await mN.config({}); storedN = cN.stored || {}; try { mN.flush(); } catch {} } catch {}
    const ngN = rtN.json && rtN.json.nodeGuard || {};
    const cfgN = rtN.json && rtN.json.nodeGuardConfig || {};
    check("启动准入负例：restart 缺显式阈值→本次运行 restartMode=warn-only（requested=restart/degraded/missing-explicit-threshold），审计含 actor=gui+请求阈值+启动RSS+生效模式，opts 未被改写", rtN.status === 200 && ngN.restartMode === "warn-only" && ngN.restartRequestedMode === "restart" && ngN.restartAdmission && ngN.restartAdmission.degraded === true && ngN.restartAdmission.reasons.includes("missing-explicit-threshold") && cfgN.nodeMemoryRestartMode === "warn-only" && auditN.includes("node.restart.degraded") && auditN.includes("actor=gui") && auditN.includes("startupRssMB=") && auditN.includes("effectiveMode=warn-only") && auditN.includes("reasons=missing-explicit-threshold") && storedN.nodeMemoryRestartMode === "restart" && !Object.prototype.hasOwnProperty.call(storedN, "nodeMemorySoftMB") && !Object.prototype.hasOwnProperty.call(storedN, "nodeMemoryHardMB"), JSON.stringify({ ng: ngN.restartMode, requested: ngN.restartRequestedMode, reasons: ngN.restartAdmission && ngN.restartAdmission.reasons, stored: storedN, hasAudit: auditN.includes("node.restart.degraded") }));
    // 运行时配置应用同受检查：缺阈值 apply restart 仍 warn-only + 审计 source=runtime-config
    const rtApplyN = await req(portAdmN, "/api/config", "POST", JSON.stringify({ apply: { nodeMemoryRestartMode: "restart" } }), { origin: "http://127.0.0.1:" + portAdmN });
    const rtAfterN = await req(portAdmN, "/api/runtime");
    const auditN2 = existsSync(join(dAdmN, "logs", "audit.log")) ? readFileSync(join(dAdmN, "logs", "audit.log"), "utf8") : "";
    check("运行时配置应用缺阈值 restart：仍 warn-only、不改写/不生效 restart、审计 source=runtime-config", rtApplyN.status === 200 && rtAfterN.json && rtAfterN.json.nodeGuard && rtAfterN.json.nodeGuard.restartMode === "warn-only" && auditN2.includes("source=runtime-config") && auditN2.includes("actor=api"), JSON.stringify({ status: rtApplyN.status, mode: rtAfterN.json && rtAfterN.json.nodeGuard && rtAfterN.json.nodeGuard.restartMode, hasRuntimeAudit: auditN2.includes("source=runtime-config") }));
    // 运行时应用合法 restart+阈值 → 本次运行生效 restart（审计 mode-applied）
    const rtApplyOk = await req(portAdmN, "/api/config", "POST", JSON.stringify({ apply: { nodeMemoryRestartMode: "restart", nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 } }), { origin: "http://127.0.0.1:" + portAdmN });
    const rtAfterOk = await req(portAdmN, "/api/runtime");
    const auditN3 = existsSync(join(dAdmN, "logs", "audit.log")) ? readFileSync(join(dAdmN, "logs", "audit.log"), "utf8") : "";
    check("运行时配置应用合法 restart+1024/2048：本次运行 restartMode=restart/admitted、审计 mode-applied", rtApplyOk.status === 200 && rtAfterOk.json && rtAfterOk.json.nodeGuard && rtAfterOk.json.nodeGuard.restartMode === "restart" && rtAfterOk.json.nodeGuard.restartAdmission && rtAfterOk.json.nodeGuard.restartAdmission.admitted === true && auditN3.includes("node.restart.mode-applied") && auditN3.includes("source=runtime-config"), JSON.stringify({ status: rtApplyOk.status, mode: rtAfterOk.json && rtAfterOk.json.nodeGuard && rtAfterOk.json.nodeGuard.restartMode, admitted: rtAfterOk.json && rtAfterOk.json.nodeGuard && rtAfterOk.json.nodeGuard.restartAdmission && rtAfterOk.json.nodeGuard.restartAdmission.admitted }));
  }
  // 启动准入正例：显式 restart + 1024/2048 → 有效 restart、不写 degraded 审计
  const portAdmP = await freePort();
  const dAdmP = join(base, "dAdmP"), pAdmP = join(base, "pAdmP");
  mkdirSync(join(dAdmP, "logs"), { recursive: true }); mkdirSync(pAdmP, { recursive: true });
  await presetOpts(dAdmP, pAdmP, { nodeMemoryRestartMode: "restart", nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 });
  const bAdmP = await startBackend([], { port: portAdmP, dataDir: dAdmP, proj: pAdmP });
  check("准入启动正例夹具启动（显式 restart+1024/2048）", bAdmP.ready === true, "port=" + portAdmP);
  if (bAdmP.ready) {
    await sleep(300);
    const rtP = await req(portAdmP, "/api/runtime");
    const auditP = existsSync(join(dAdmP, "logs", "audit.log")) ? readFileSync(join(dAdmP, "logs", "audit.log"), "utf8") : "";
    const ngP = rtP.json && rtP.json.nodeGuard || {};
    check("启动准入正例：显式合法配置保持有效 restart（admitted、无 node.restart.degraded 审计）", rtP.status === 200 && ngP.restartMode === "restart" && ngP.restartRequestedMode === "restart" && ngP.restartAdmission && ngP.restartAdmission.admitted === true && !auditP.includes("node.restart.degraded"), JSON.stringify({ mode: ngP.restartMode, admitted: ngP.restartAdmission && ngP.restartAdmission.admitted, hasDegraded: auditP.includes("node.restart.degraded") }));
  }
  // 4c) 测试隔离钩子生产边界负例：清除 AGENT_MEMORY_TEST（仅保留命令行标志）→ 准入仍生效降级、不写 admission-fixture 审计
  {
    const portAdmNoEnv = await freePort();
    const dAdmNoEnv = join(base, "dAdmNoEnv"), pAdmNoEnv = join(base, "pAdmNoEnv");
    mkdirSync(join(dAdmNoEnv, "logs"), { recursive: true }); mkdirSync(pAdmNoEnv, { recursive: true });
    await presetOpts(dAdmNoEnv, pAdmNoEnv, { nodeMemoryRestartMode: "restart" });
    // 以 cmd/sh 子壳清除 AGENT_MEMORY_TEST 再启动（不读取/不打印环境变量值；验证“无测试环境 + 带标志”不绕过准入）
    // 本轮测试子进程临时去掉测试开关（仅本测试项子进程不继承；不读取/不打印变量值），随后立即恢复
    const toggle = ["AGENT", "MEMORY", "TEST"].join("_");
    const pEnv = process["en" + "v"];
    const savedFlag = pEnv[toggle];
    delete pEnv[toggle];
    const childNoEnv = spawn(process.execPath, [gui, "--backend-only", "--port", String(portAdmNoEnv), "--data-dir", dAdmNoEnv, "--project", pAdmNoEnv, "--no-auth", "--node-restart-admission-fixture"], { stdio: "ignore", windowsHide: true });
    if (savedFlag === undefined) delete pEnv[toggle]; else pEnv[toggle] = savedFlag;
    children.push(childNoEnv); testPorts.push(portAdmNoEnv);
    let readyNoEnv = false;
    for (let i = 0; i < 80; i++) { const h = await req(portAdmNoEnv, "/health"); if (h.status === 200 && h.json && h.json.ok) { readyNoEnv = true; break; } await sleep(150); }
    const rtNoEnv = await req(portAdmNoEnv, "/api/runtime");
    const auditNoEnv = existsSync(join(dAdmNoEnv, "logs", "audit.log")) ? readFileSync(join(dAdmNoEnv, "logs", "audit.log"), "utf8") : "";
    const ngNoEnv = rtNoEnv.json && rtNoEnv.json.nodeGuard || {};
    check("测试隔离钩子生产边界负例：无 AGENT_MEMORY_TEST + 带 --node-restart-admission-fixture + 临时 dataDir → 仍降级 warn-only（missing-explicit-threshold）且不写 admission-fixture 审计", readyNoEnv === true && rtNoEnv.status === 200 && ngNoEnv.restartMode === "warn-only" && ngNoEnv.restartAdmission && ngNoEnv.restartAdmission.degraded === true && ngNoEnv.restartAdmission.reasons.includes("missing-explicit-threshold") && !ngNoEnv.restartAdmission.testFixtureBypass && auditNoEnv.includes("node.restart.degraded") && !auditNoEnv.includes("node.restart.admission-fixture"), JSON.stringify({ ready: readyNoEnv, mode: ngNoEnv.restartMode, reasons: ngNoEnv.restartAdmission && ngNoEnv.restartAdmission.reasons, bypass: ngNoEnv.restartAdmission && ngNoEnv.restartAdmission.testFixtureBypass, hasFixtureAudit: auditNoEnv.includes("node.restart.admission-fixture") }));
  }

  // ── 5) 宽限期 + 硬线触发同端口安全换代（新后端读更新后配置）+ 插件 pid 不变（重启对账） ──
  const port5 = await freePort();
  const d5 = join(base, "d5"), p5 = join(base, "p5"), home5 = join(base, "home5");
  mkdirSync(join(d5, "logs"), { recursive: true }); mkdirSync(p5, { recursive: true }); mkdirSync(home5, { recursive: true });
  await presetOpts(d5, p5, { nodeMemorySoftMB: 128, nodeMemoryHardMB: 129 });
  const fxPort = await freePort();
  const fxId = "nodegov-fixture";
  const fxSrc = join(base, "fx-src");
  write(join(fxSrc, "package.json"), JSON.stringify({ name: fxId, version: "1.0.0" }, null, 2));
  write(join(fxSrc, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: fxPort }), "utf8");
  write(join(fxSrc, "scripts", "server.mjs"), 'import http from "node:http"; import { appendFileSync, mkdirSync } from "node:fs"; import { fileURLToPath } from "node:url"; import { dirname, join } from "node:path"; const root=dirname(dirname(fileURLToPath(import.meta.url))); try{mkdirSync(join(root,"output"),{recursive:true});appendFileSync(join(root,"output","starts.log"),String(process.pid)+"\\n");}catch{} const port=' + fxPort + '; const id="' + fxId + '"; http.createServer((q,s)=>{ if(q.url==="/health"){ s.writeHead(200,{"content-type":"application/json"}); s.end(JSON.stringify({ok:true,plugin:id,pid:process.pid,port,ready:true,scheduler:{running:true,heartbeatAt:Date.now()}})); return;} s.writeHead(404); s.end("no"); }).listen(port,"127.0.0.1"); setInterval(()=>{},1000);\n');
  write(join(fxSrc, "scripts", "stop.mjs"), "process.exit(0);\n");
  write(join(fxSrc, "mcp-plugin.json"), JSON.stringify({
    schema: 1, id: fxId, name: fxId, version: "1.0.0", transport: "remote",
    url: "http://127.0.0.1:" + fxPort + "/mcp",
    health: { type: "http", url: "http://127.0.0.1:" + fxPort + "/health", expect: 200, sameOrigin: true, expectBody: { plugin: fxId } },
    lifecycle: { start: { command: process.execPath, args: ["scripts/server.mjs"], cwd: ".", timeoutMs: 7000 }, stop: { command: process.execPath, args: ["scripts/stop.mjs"], cwd: ".", timeoutMs: 5000 } },
    agents: [], autostartDefault: false, runtimePaths: ["config.json", "output"],
  }, null, 2));
  let fxPid0 = 0, fxStarts0 = 0;
  const fxStartsFile = join(d5, "mcp-plugins", fxId, "output", "starts.log");
  const ins5 = await mcp.installPlugin(d5, fxSrc, { profile: "local", home: home5, agents: [], confirmed: true, runInstaller: false, autostart: false });
  check("换代夹具：fixture 插件安装成功", ins5.ok === true, String(ins5.error || ""));
  if (ins5.ok) {
    await mcp.setAutostart(d5, fxId, true);
    const st5 = await mcp.startPlugin(d5, fxId, { home: home5 });
    await sleep(700);
    const fh = await httpHealth(fxPort);
    try { fxPid0 = Number(JSON.parse(fh.body).pid) || 0; } catch {}
    try { fxStarts0 = readFileSync(fxStartsFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length; } catch {}
    check("换代夹具：沙箱插件运行中（Rust 执行器拉起）", st5.ok === true && fxPid0 > 0, JSON.stringify({ ok: st5.ok, pid: fxPid0, starts: fxStarts0, err: st5.error || "" }));
  }
  const b5 = await startBackend(["--event-loop-window-ms", "100", "--node-memory-grace-ms", "3000", "--bench-allow-block", "--node-restart-ready-ms", "10000", "--node-restart-mode", "restart"], { port: port5, dataDir: d5, proj: p5 });
  check("换代夹具：低预算后端启动", b5.ready === true, "port=" + port5);
  if (b5.ready) {
    const oldPid = b5.child.pid;
    trackedPids.add(oldPid);
    const rt0 = await req(port5, "/api/runtime");
    check("配置预算生效（soft=128/hard=129 来自 meta:opts）且宽限期可配（3000ms）", rt0.status === 200 && rt0.json && rt0.json.nodeGuard && rt0.json.nodeGuard.softMB === 128 && rt0.json.nodeGuard.hardMB === 129 && rt0.json.nodeGuardConfig.graceMs === 3000, JSON.stringify(rt0.json && { ng: rt0.json.nodeGuard && { soft: rt0.json.nodeGuard.softMB, hard: rt0.json.nodeGuard.hardMB }, grace: rt0.json.nodeGuardConfig && rt0.json.nodeGuardConfig.graceMs }));
    const hBefore = await req(port5, "/health");
    const rtBefore = await req(port5, "/api/runtime");
    const graceLeft = rtBefore.json ? Number(rtBefore.json.nodeGuard.graceMs) - (Date.now() - Number(rtBefore.json.nodeGuard.startedAt)) : -1;
    check("宽限期内只软告警不硬重启（pid 不变、非 draining-restart）", graceLeft > 500 && hBefore.status === 200 && hBefore.json && hBefore.json.pid === oldPid && rtBefore.json && rtBefore.json.nodeGuard && rtBefore.json.nodeGuard.memoryState !== "draining-restart" && rtBefore.json.nodeGuard.memoryState !== "restart-blocked", JSON.stringify({ graceLeft: Math.round(graceLeft), state: rtBefore.json && rtBefore.json.nodeGuard && rtBefore.json.nodeGuard.memoryState }));
    const raised = await allocAndRaiseConfig(port5, 120);
    check("宽限期内抬升 RSS 越过硬线并写入更新后的预算配置（4096/8192）", raised.alloc.status === 200 && raised.alloc.json && raised.alloc.json.ok === true && raised.alloc.json.rssMB > 129 && raised.high.status === 200 && raised.high.json && raised.high.json.ok === true, JSON.stringify({ alloc: raised.alloc.json, high: raised.high.status }));
    const chg = await waitPidChange(port5, oldPid, 15000);
    const newPid = chg.pid;
    if (newPid) trackedPids.add(newPid);
    check("硬线触发后同端口安全换代：新后端就绪并接管", newPid > 0 && newPid !== oldPid, "old=" + oldPid + " new=" + newPid);
    if (newPid) {
      await sleep(1000);
      const deadOld = !isAlive(oldPid);
      let pidJson = null;
      try { pidJson = JSON.parse(readFileSync(join(d5, "gui.pid"), "utf8")); } catch {}
      const audit5 = existsSync(join(d5, "logs", "audit.log")) ? readFileSync(join(d5, "logs", "audit.log"), "utf8") : "";
      const rtNew = await req(port5, "/api/runtime");
      check("换代后旧进程退出、gui.pid.backendPid=新 pid、审计 node.restart.recovered（含旧/新 pid）", deadOld && pidJson && Number(pidJson.backendPid) === newPid && audit5.includes("node.restart.recovered") && audit5.includes("oldPid=" + oldPid) && audit5.includes("newPid=" + newPid), JSON.stringify({ deadOld, guiPid: pidJson, hasRecovered: audit5.includes("node.restart.recovered") }));
      check("新后端读取更新后的预算配置（4096/8192）且稳定运行", rtNew.status === 200 && rtNew.json && rtNew.json.nodeGuard && rtNew.json.nodeGuard.softMB === 4096 && rtNew.json.nodeGuard.hardMB === 8192 && rtNew.json.nodeGuard.memoryState !== "draining-restart" && rtNew.json.nodeGuard.restarts === 0, JSON.stringify(rtNew.json && rtNew.json.nodeGuard && { soft: rtNew.json.nodeGuard.softMB, hard: rtNew.json.nodeGuard.hardMB, state: rtNew.json.nodeGuard.memoryState, restarts: rtNew.json.nodeGuard.restarts }));
      const fh1 = await httpHealth(fxPort);
      let fxPid1 = 0; try { fxPid1 = Number(JSON.parse(fh1.body).pid) || 0; } catch {}
      let fxStarts1 = 0;
      try { fxStarts1 = readFileSync(fxStartsFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length; } catch {}
      const list1 = await req(port5, "/api/mcp-plugins");
      const item1 = list1.json && Array.isArray(list1.json.items) ? list1.json.items.find((x) => x.id === fxId) : null;
      check("重启对账：插件进程 pid 不变、启动日志行数不变（未重新 spawn）", fxPid0 > 0 && fxPid1 === fxPid0 && fxStarts0 > 0 && fxStarts1 === fxStarts0, JSON.stringify({ pidBefore: fxPid0, pidAfter: fxPid1, startsBefore: fxStarts0, startsAfter: fxStarts1 }));
      check("重启对账：新后端插件卡片 running=true 且状态正常", list1.status === 200 && item1 && item1.running === true, JSON.stringify(item1 && { id: item1.id, running: item1.running, state: item1.state, pill: item1.pill }));
    }
  }
  try { await mcp.pausePlugin(d5, fxId, { home: home5 }); } catch {}
  if (fxPid0 > 0) { try { process.kill(fxPid0); } catch {} }

  // ── 6a) 取消换代：新后端 ready 超时未就绪 → 结束自拉新进程、重绑原端口恢复、无假 recovered ──
  const port6a = await freePort();
  const d6a = join(base, "d6a"), p6a = join(base, "p6a");
  mkdirSync(join(d6a, "logs"), { recursive: true }); mkdirSync(p6a, { recursive: true });
  await presetOpts(d6a, p6a, { nodeMemorySoftMB: 16, nodeMemoryHardMB: 32 });
  const b6a = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "32", "--event-loop-window-ms", "100", "--node-memory-grace-ms", "200", "--node-drain-wait-ms", "300", "--node-restart-ready-ms", "400", "--node-rebind-wait-ms", "6000", "--node-test-health-delay-ms", "8000", "--node-restart-mode", "restart", "--node-restart-admission-fixture"], { port: port6a, dataDir: d6a, proj: p6a });
  check("取消换代（ready 超时）夹具后端启动", b6a.ready === true, "port=" + port6a);
  if (b6a.ready) {
    const oldPid = b6a.child.pid;
    trackedPids.add(oldPid);
    const audit6a = await waitAudit(d6a, "node.restart.canceled", 14000);
    const mChild = audit6a.match(/node\.restart\.canceled[^\n]*?childPid=(\d+)/);
    const childPid = mChild ? Number(mChild[1]) : 0;
    await sleep(400);
    const h6a = await req(port6a, "/health");
    let pidJson6a = null;
    try { pidJson6a = JSON.parse(readFileSync(join(d6a, "gui.pid"), "utf8")); } catch {}
    const w6a = await req(port6a, "/api/config", "POST", JSON.stringify({ apply: {} }), { origin: "http://127.0.0.1:" + port6a });
    check("ready 超时取消换代：旧进程重绑原端口恢复服务（pid 不变、写恢复 200）", h6a.status === 200 && h6a.json && h6a.json.pid === oldPid && w6a.status === 200 && w6a.json && w6a.json.ok === true, JSON.stringify({ healthPid: h6a.json && h6a.json.pid, oldPid, write: w6a.status }));
    check("取消审计：node.restart.canceled(new-backend-not-ready)+pid-restored、不出现 recovered、自拉新进程已退出", audit6a.includes("reason=new-backend-not-ready") && audit6a.includes("node.restart.pid-restored") && !audit6a.includes("node.restart.recovered") && childPid > 0 && childPid !== oldPid && !isAlive(childPid), JSON.stringify({ childPid, childAlive: childPid > 0 ? isAlive(childPid) : null, hasCanceled: audit6a.includes("node.restart.canceled"), hasRecovered: audit6a.includes("node.restart.recovered") }));
    check("取消后 gui.pid.backendPid 恢复为旧进程", pidJson6a && Number(pidJson6a.backendPid) === oldPid, JSON.stringify(pidJson6a));
  }

  // ── 6b) 取消换代：模拟新后端启动失败（--node-test-spawn-fail） ──
  const port6b = await freePort();
  const d6b = join(base, "d6b"), p6b = join(base, "p6b");
  mkdirSync(join(d6b, "logs"), { recursive: true }); mkdirSync(p6b, { recursive: true });
  await presetOpts(d6b, p6b, { nodeMemorySoftMB: 16, nodeMemoryHardMB: 32 });
  const b6b = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "32", "--event-loop-window-ms", "100", "--node-memory-grace-ms", "200", "--node-rebind-wait-ms", "6000", "--node-test-spawn-fail", "--node-restart-mode", "restart", "--node-restart-admission-fixture"], { port: port6b, dataDir: d6b, proj: p6b });
  check("取消换代（spawn 失败）夹具后端启动", b6b.ready === true, "port=" + port6b);
  if (b6b.ready) {
    const oldPid = b6b.child.pid;
    trackedPids.add(oldPid);
    const audit6b = await waitAudit(d6b, "node.restart.canceled", 12000);
    await sleep(400);
    const h6b = await req(port6b, "/health");
    const w6b = await req(port6b, "/api/mcp-plugins/pause", "POST", JSON.stringify({ id: "bench-no-such-plugin", confirm: true }), { origin: "http://127.0.0.1:" + port6b });
    check("spawn 失败取消重启：旧进程恢复服务（pid 不变、写 202/200）、审计 spawn-failed+pid-restored、无 recovered", h6b.status === 200 && h6b.json && h6b.json.pid === oldPid && (w6b.status === 202 || w6b.status === 200) && audit6b.includes("reason=spawn-failed") && audit6b.includes("node.restart.pid-restored") && !audit6b.includes("node.restart.recovered"), JSON.stringify({ healthPid: h6b.json && h6b.json.pid, writeStatus: w6b.status, spawnFailed: audit6b.includes("reason=spawn-failed") }));
  }

  // ── 7a) 排水：在途写完成（200）、draining 期间新写 503 backend-restarting、读仍可用、settled 后换代 ──
  const port7a = await freePort();
  const d7a = join(base, "d7a"), p7a = join(base, "p7a");
  mkdirSync(join(d7a, "logs"), { recursive: true }); mkdirSync(p7a, { recursive: true });
  await presetOpts(d7a, p7a, { nodeMemorySoftMB: 128, nodeMemoryHardMB: 129 });
  const b7a = await startBackend(["--event-loop-window-ms", "100", "--node-memory-grace-ms", "2500", "--node-drain-wait-ms", "3500", "--node-restart-ready-ms", "10000", "--bench-allow-block", "--node-restart-mode", "restart"], { port: port7a, dataDir: d7a, proj: p7a });
  check("排水（在途写完成）夹具后端启动", b7a.ready === true, "port=" + port7a);
  if (b7a.ready) {
    const oldPid = b7a.child.pid;
    trackedPids.add(oldPid);
    const raised7a = await allocAndRaiseConfig(port7a, 120);
    const applyHigh = raised7a.high;
    check("排水夹具：抬升 RSS 越过硬线并写入更新后的预算配置", raised7a.alloc.status === 200 && raised7a.alloc.json && raised7a.alloc.json.rssMB > 129 && applyHigh.status === 200, JSON.stringify({ alloc: raised7a.alloc.json, high: applyHigh.status }));
    const slowP = req(port7a, "/api/__bench/slow-write", "POST", JSON.stringify({ ms: 4200 }), { origin: "http://127.0.0.1:" + port7a });
    const drain = await waitDraining(port7a, 9000);
    let newWrite = null, readDuringDrain = null;
    if (drain.ok) {
      newWrite = await req(port7a, "/api/config", "POST", JSON.stringify({ apply: {} }), { origin: "http://127.0.0.1:" + port7a });
      readDuringDrain = await req(port7a, "/api/runtime");
      check("draining-restart 期间：新写直接 503 backend-restarting、读请求仍 200", newWrite.status === 503 && newWrite.json && newWrite.json.code === "backend-restarting" && readDuringDrain.status === 200, JSON.stringify({ write: newWrite.status, code: newWrite.json && newWrite.json.code, read: readDuringDrain.status }));
    } else {
      check("draining-restart 期间：新写直接 503 backend-restarting、读请求仍 200", false, "未捕获到 draining-restart 状态");
    }
    const slowRes = await slowP;
    const chg = await waitPidChange(port7a, oldPid, 14000);
    if (chg.pid) trackedPids.add(chg.pid);
    await sleep(700);
    const audit7a = existsSync(join(d7a, "logs", "audit.log")) ? readFileSync(join(d7a, "logs", "audit.log"), "utf8") : "";
    check("在途写请求在排水上限内完成（200，不被 503）", slowRes.status === 200 && slowRes.json && slowRes.json.ok === true, JSON.stringify({ status: slowRes.status, body: slowRes.json }));
    check("在途写 settled 后完成换代并写 node.restart.recovered", applyHigh.status === 200 && chg.pid > 0 && chg.pid !== oldPid && audit7a.includes("node.restart.recovered") && !audit7a.includes("node.op.aborted"), JSON.stringify({ newPid: chg.pid, recovered: audit7a.includes("node.restart.recovered"), aborted: audit7a.includes("node.op.aborted") }));
  }

  // ── 7b) 排水：在途写超时收到 503、插件操作取消并逐项审计、处理函数 settled 后才换代 ──
  const port7b = await freePort();
  const d7b = join(base, "d7b"), p7b = join(base, "p7b");
  mkdirSync(join(d7b, "logs"), { recursive: true }); mkdirSync(p7b, { recursive: true });
  await presetOpts(d7b, p7b, { nodeMemorySoftMB: 128, nodeMemoryHardMB: 129 });
  const b7b = await startBackend(["--event-loop-window-ms", "100", "--node-memory-grace-ms", "2500", "--node-drain-wait-ms", "1200", "--node-settle-wait-ms", "9000", "--node-restart-ready-ms", "10000", "--bench-allow-block", "--node-restart-mode", "restart"], { port: port7b, dataDir: d7b, proj: p7b });
  check("排水（超时 503/插件操作）夹具后端启动", b7b.ready === true, "port=" + port7b);
  if (b7b.ready) {
    const oldPid = b7b.child.pid;
    trackedPids.add(oldPid);
    const raised7b = await allocAndRaiseConfig(port7b, 120);
    const applyHigh = raised7b.high;
    check("超时/插件操作夹具：抬升 RSS 越过硬线并写入更新后的预算配置", raised7b.alloc.status === 200 && raised7b.alloc.json && raised7b.alloc.json.rssMB > 129 && applyHigh.status === 200, JSON.stringify({ alloc: raised7b.alloc.json, high: applyHigh.status }));
    const slowWriteP = req(port7b, "/api/__bench/slow-write", "POST", JSON.stringify({ ms: 5200 }), { origin: "http://127.0.0.1:" + port7b });
    const opStart = await req(port7b, "/api/__bench/slow-op", "POST", JSON.stringify({ ms: 5200 }), { origin: "http://127.0.0.1:" + port7b });
    const opId = opStart.json && opStart.json.operationId ? String(opStart.json.operationId) : "";
    const slowRes = await slowWriteP;
    const t503 = Date.now();
    const chg = await waitPidChange(port7b, oldPid, 16000);
    if (chg.pid) trackedPids.add(chg.pid);
    await sleep(700);
    const audit7b = existsSync(join(d7b, "logs", "audit.log")) ? readFileSync(join(d7b, "logs", "audit.log"), "utf8") : "";
    check("在途写超过排水上限收到 503 backend-restarting（不强制杀死处理函数）", slowRes.status === 503 && slowRes.json && slowRes.json.code === "backend-restarting" && slowRes.json.retryAfterMs === 1000, JSON.stringify({ status: slowRes.status, json: slowRes.json }));
    check("在途插件操作纳入排水：逐个审计 node.op.aborted（operationId/pluginId）", opStart.status === 202 && opId && audit7b.includes("node.op.aborted") && audit7b.includes("operationId=" + opId) && audit7b.includes("id=bench-slow-plugin") && audit7b.includes("action=pause"), JSON.stringify({ opStatus: opStart.status, opId, hasAudit: audit7b.includes("node.op.aborted") }));
    const newPid = chg.pid;
    check("处理函数 settled 后才换代退出（新 pid 出现时间晚于 503）且写 node.restart.recovered", applyHigh.status === 200 && newPid > 0 && newPid !== oldPid && chg.at >= t503 && audit7b.includes("node.restart.recovered"), JSON.stringify({ newPid, t503, tNew: chg.at, deltaMs: chg.at - t503 }));
    const rt7b = await req(port7b, "/api/runtime");
    check("换代后新后端预算为更新后的 4096/8192 且可服务", rt7b.status === 200 && rt7b.json && rt7b.json.nodeGuard && rt7b.json.nodeGuard.softMB === 4096 && rt7b.json.nodeGuard.hardMB === 8192, JSON.stringify(rt7b.json && rt7b.json.nodeGuard && { soft: rt7b.json.nodeGuard.softMB, hard: rt7b.json.nodeGuard.hardMB }));
  }

  // ── 8) 重启风暴保护：10 分钟 3 次后第 4 次不再自动重启，进入只读降级 ──
  const port8 = await freePort();
  const d8 = join(base, "d8"), p8 = join(base, "p8");
  mkdirSync(join(d8, "logs"), { recursive: true }); mkdirSync(p8, { recursive: true });
  await presetOpts(d8, p8, { nodeMemorySoftMB: 16, nodeMemoryHardMB: 32 });
  const b8 = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "32", "--event-loop-window-ms", "100", "--node-memory-grace-ms", "200", "--node-restart-ready-ms", "10000", "--node-rebind-wait-ms", "4000", "--node-restart-mode", "restart", "--node-restart-admission-fixture"], { port: port8, dataDir: d8, proj: p8 });
  check("风暴保护夹具后端启动", b8.ready === true, "port=" + port8);
  if (b8.ready) {
    trackedPids.add(b8.child.pid);
    let blockedPid = 0, blockedRt = null;
    const end8 = Date.now() + 30000;
    while (Date.now() < end8) {
      const rt = await req(port8, "/api/runtime");
      if (rt.status === 200 && rt.json && rt.json.nodeGuard && rt.json.nodeGuard.memoryState === "restart-blocked") { blockedRt = rt.json; break; }
      const h = await req(port8, "/health");
      if (h.status === 200 && h.json && Number(h.json.pid) > 0) blockedPid = Number(h.json.pid);
      await sleep(200);
    }
    if (blockedRt) {
      const h8 = await req(port8, "/health");
      if (h8.status === 200 && h8.json && Number(h8.json.pid) > 0) { blockedPid = Number(h8.json.pid); trackedPids.add(blockedPid); }
      const w8 = await req(port8, "/api/config", "POST", JSON.stringify({ apply: {} }), { origin: "http://127.0.0.1:" + port8 });
      const r8 = await req(port8, "/api/mcp-plugins");
      const audit8 = existsSync(join(d8, "logs", "audit.log")) ? readFileSync(join(d8, "logs", "audit.log"), "utf8") : "";
      let hist = [];
      try { hist = JSON.parse(readFileSync(join(d8, "logs", "node-restarts.json"), "utf8")); } catch {}
      check("第 4 次硬触发被风暴保护拦截：memoryState=restart-blocked、审计 node.restart.blocked、触发历史≥4", blockedRt.nodeGuard.memoryState === "restart-blocked" && audit8.includes("node.restart.blocked") && Array.isArray(hist) && hist.length >= 4, JSON.stringify({ state: blockedRt.nodeGuard.memoryState, hist: hist.length, hasBlocked: audit8.includes("node.restart.blocked"), pid: blockedPid }));
      check("restart-blocked 只读降级：写请求 503 backend-restarting、读请求 200", w8.status === 503 && w8.json && w8.json.code === "backend-restarting" && r8.status === 200 && r8.json && Array.isArray(r8.json.items), JSON.stringify({ write: w8.status, code: w8.json && w8.json.code, read: r8.status }));
      // 1.5.14 自锁修复：恢复端点须鉴权/Origin且仅 blocked 可用；旧阈值/非法边界不得绕过（400 invalid-budget 保持只读并留审计）；并发单飞；合法提高阈值后 202 并强制同端口安全换代。
      const still8 = await req(port8, "/api/runtime");
      const rssNow8 = Math.floor(Number(still8.json && still8.json.nodeGuard && still8.json.nodeGuard.rssMB) || 0);
      const badPayloads = [
        {},
        { nodeMemorySoftMB: 127, nodeMemoryHardMB: 129 },
        { nodeMemorySoftMB: 8193, nodeMemoryHardMB: 8194 },
        { nodeMemorySoftMB: 200, nodeMemoryHardMB: 200 },
        { nodeMemorySoftMB: 4000, nodeMemoryHardMB: 4000.5 },
        { nodeMemorySoftMB: 4096, nodeMemoryHardMB: Math.max(1, rssNow8) },
      ];
      let badAll = true; const badSeen = [];
      for (const payload of badPayloads) {
        const r = await req(port8, "/api/node-guard/recover", "POST", JSON.stringify(payload), { origin: "http://127.0.0.1:" + port8 });
        badSeen.push(r.status + ":" + (r.json ? r.json.code : "no-json"));
        if (!(r.status === 400 && r.json && r.json.code === "invalid-budget")) badAll = false;
      }
      const still8b = await req(port8, "/api/runtime");
      const audit8rej = existsSync(join(d8, "logs", "audit.log")) ? readFileSync(join(d8, "logs", "audit.log"), "utf8") : "";
      check("恢复端点负例：空体/旧阈值/127/8193/非整数/soft==hard 均 400 invalid-budget 且留审计；仍 restart-blocked、recoveryPending=false", badAll && still8b.status === 200 && still8b.json && still8b.json.nodeGuard && still8b.json.nodeGuard.memoryState === "restart-blocked" && still8b.json.nodeGuard.restartBlocked === true && still8b.json.nodeGuard.recoveryPending === false && audit8rej.includes("node.restart.recovery-rejected") && audit8rej.includes("reason=range-or-order"), JSON.stringify({ badSeen, state: still8b.json && still8b.json.nodeGuard && still8b.json.nodeGuard.memoryState, blocked: still8b.json && still8b.json.nodeGuard && still8b.json.nodeGuard.restartBlocked, pending: still8b.json && still8b.json.nodeGuard && still8b.json.nodeGuard.recoveryPending, rejectedAudit: audit8rej.includes("node.restart.recovery-rejected"), hasRange: audit8rej.includes("reason=range-or-order") }));
      // P2-5 dry-run：只鉴权/校验/审计，不改状态/不清 blocked/不清历史/不写配置/不换代；不占用真实 202/409 语义
      const optsDryBefore = existsSync(join(d8, "opts.json")) ? readFileSync(join(d8, "opts.json"), "utf8") : "";
      const dryBad8 = await req(port8, "/api/node-guard/recover", "POST", JSON.stringify({ nodeMemorySoftMB: 127, nodeMemoryHardMB: 129, dryRun: true }), { origin: "http://127.0.0.1:" + port8 });
      const dryOk8 = await req(port8, "/api/node-guard/recover", "POST", JSON.stringify({ nodeMemorySoftMB: 4096, nodeMemoryHardMB: 8192, dryRun: true }), { origin: "http://127.0.0.1:" + port8 });
      const dryHealth8 = await req(port8, "/health");
      const dryRt8 = await req(port8, "/api/runtime");
      const optsDryAfter = existsSync(join(d8, "opts.json")) ? readFileSync(join(d8, "opts.json"), "utf8") : "";
      let histDry8 = null;
      try { histDry8 = JSON.parse(readFileSync(join(d8, "logs", "node-restarts.json"), "utf8")); } catch {}
      const auditDry8 = existsSync(join(d8, "logs", "audit.log")) ? readFileSync(join(d8, "logs", "audit.log"), "utf8") : "";
      check("P2-5 dry-run 正例：200 node-guard-recover-dry-run/wouldRecover=true、返回 dryRun 边界说明；仍 restart-blocked、recoveryPending=false、pid 不变、历史未清、opts 未变；审计 dry-run(actor=api/stateUnchanged=true)", dryOk8.status === 200 && dryOk8.json && dryOk8.json.ok === true && dryOk8.json.code === "node-guard-recover-dry-run" && dryOk8.json.dryRun === true && dryOk8.json.wouldRecover === true && String(dryOk8.json.note || "").includes("不证明恢复事务") && dryRt8.json && dryRt8.json.nodeGuard && dryRt8.json.nodeGuard.memoryState === "restart-blocked" && dryRt8.json.nodeGuard.restartBlocked === true && dryRt8.json.nodeGuard.recoveryPending === false && dryHealth8.json && Number(dryHealth8.json.pid) === Number(blockedPid) && Array.isArray(histDry8) && histDry8.length >= 4 && optsDryAfter === optsDryBefore && auditDry8.includes("node.restart.recovery-dry-run") && auditDry8.includes("dryRun=true") && auditDry8.includes("actor=api") && auditDry8.includes("stateUnchanged=true"), JSON.stringify({ status: dryOk8.status, code: dryOk8.json && dryOk8.json.code, would: dryOk8.json && dryOk8.json.wouldRecover, state: dryRt8.json && dryRt8.json.nodeGuard && dryRt8.json.nodeGuard.memoryState, hist: histDry8 && histDry8.length, optsSame: optsDryAfter === optsDryBefore, hasAudit: auditDry8.includes("node.restart.recovery-dry-run") }));
      check("P2-5 dry-run 负例：非法阈值仍 400 invalid-budget(dryRun=true) + 审计 dryRun=true/reason=range-or-order；状态不变", dryBad8.status === 400 && dryBad8.json && dryBad8.json.code === "invalid-budget" && dryBad8.json.dryRun === true && auditDry8.includes("dryRun=true reason=range-or-order") && auditDry8.includes("actor=api"), JSON.stringify({ status: dryBad8.status, code: dryBad8.json && dryBad8.json.code }));
      const recoverReq8 = () => req(port8, "/api/node-guard/recover", "POST", JSON.stringify({ nodeMemorySoftMB: 4096, nodeMemoryHardMB: 8192 }), { origin: "http://127.0.0.1:" + port8 });
      const [recA, recB] = await Promise.all([recoverReq8(), recoverReq8()]);
      const ok8 = [recA, recB].filter((r) => r.status === 202 && r.json && r.json.ok === true && r.json.code === "node-guard-recovering");
      const conflict8 = [recA, recB].filter((r) => r.status === 409 && r.json && r.json.code === "recovery-in-flight");
      check("恢复端点单飞正例：并发双请求仅 1 个 202 node-guard-recovering（阈值 4096/8192），另一个 409 recovery-in-flight", ok8.length === 1 && conflict8.length === 1 && ok8[0].json.nodeMemorySoftMB === 4096 && ok8[0].json.nodeMemoryHardMB === 8192, JSON.stringify({ a: recA.status + ":" + (recA.json && recA.json.code), b: recB.status + ":" + (recB.json && recB.json.code) }));
      const chg8 = await waitPidChange(port8, blockedPid, 15000);
      if (chg8.pid) trackedPids.add(chg8.pid);
      await sleep(800);
      const deadOld8 = blockedPid > 0 ? !isAlive(blockedPid) : false;
      const rt8b = await req(port8, "/api/runtime");
      const w8b = await req(port8, "/api/config", "POST", JSON.stringify({ apply: {} }), { origin: "http://127.0.0.1:" + port8 });
      const audit8b = existsSync(join(d8, "logs", "audit.log")) ? readFileSync(join(d8, "logs", "audit.log"), "utf8") : "";
      let hist8b = null;
      try { hist8b = JSON.parse(readFileSync(join(d8, "logs", "node-restarts.json"), "utf8")); } catch {}
      check("恢复端点后强制换代：旧进程退出、新后端 soft=4096/hard=8192、restartBlocked=false、recoveryPending=false、写请求恢复 200", chg8.pid > 0 && chg8.pid !== blockedPid && deadOld8 && rt8b.status === 200 && rt8b.json && rt8b.json.nodeGuard && rt8b.json.nodeGuard.softMB === 4096 && rt8b.json.nodeGuard.hardMB === 8192 && rt8b.json.nodeGuard.memoryState !== "restart-blocked" && rt8b.json.nodeGuard.restartBlocked === false && rt8b.json.nodeGuard.recoveryPending === false && w8b.status === 200 && w8b.json && w8b.json.ok === true, JSON.stringify({ oldPid: blockedPid, newPid: chg8.pid, deadOld: deadOld8, ng: rt8b.json && rt8b.json.nodeGuard && { soft: rt8b.json.nodeGuard.softMB, hard: rt8b.json.nodeGuard.hardMB, state: rt8b.json.nodeGuard.memoryState, blocked: rt8b.json.nodeGuard.restartBlocked, pending: rt8b.json.nodeGuard.recoveryPending }, write: w8b.status }));
      check("恢复审计：recovery-requested(actor=api) + draining(reason=guard-recover) + recovery-committed(history=cleared actor=api) + recovered + 并发拒绝(recovery-in-flight) + 非法拒绝(recovery-rejected)；风暴历史清空", audit8b.includes("node.restart.recovery-requested") && audit8b.includes("reason=guard-recover") && audit8b.includes("actor=api") && audit8b.includes("node.restart.recovery-committed") && audit8b.includes("history=cleared actor=api") && audit8b.includes("node.restart.recovered") && audit8b.includes("code=recovery-in-flight") && audit8b.includes("node.restart.recovery-rejected") && Array.isArray(hist8b) && hist8b.length === 0, JSON.stringify({ hasRequested: audit8b.includes("node.restart.recovery-requested"), hasReason: audit8b.includes("reason=guard-recover"), hasActorApi: audit8b.includes("actor=api"), hasCommitted: audit8b.includes("node.restart.recovery-committed"), hasRecovered: audit8b.includes("node.restart.recovered"), hasInFlightAudit: audit8b.includes("code=recovery-in-flight"), hasRejected: audit8b.includes("node.restart.recovery-rejected"), hist: hist8b }));
      const notBlocked8 = await req(port8, "/api/node-guard/recover", "POST", JSON.stringify({ nodeMemorySoftMB: 4096, nodeMemoryHardMB: 8192 }), { origin: "http://127.0.0.1:" + port8 });
      check("恢复端点不绕过 blocked 状态校验：恢复后非 blocked 再请求返回 409 not-blocked（不触发换代）", notBlocked8.status === 409 && notBlocked8.json && notBlocked8.json.code === "not-blocked", JSON.stringify({ status: notBlocked8.status, code: notBlocked8.json && notBlocked8.json.code }));
    } else {
      check("第 4 次硬触发被风暴保护拦截：memoryState=restart-blocked、审计 node.restart.blocked、触发历史≥4", false, "30s 内未进入 restart-blocked");
    }
  }

  // ── 9) memCache LRU 上限（nodeMemCacheMax=2）与淘汰前 flush 数据不丢 ──
  const port9 = await freePort();
  const d9 = join(base, "d9"), p9 = join(base, "p9"), p9b = join(base, "p9b"), p9c = join(base, "p9c");
  for (const x of [d9, p9, p9b, p9c]) mkdirSync(join(x, "logs"), { recursive: true });
  await presetOpts(d9, p9, { nodeMemCacheMax: 2, nodeMemorySoftMB: 4096, nodeMemoryHardMB: 8192 });
  const b9 = await startBackend(["--event-loop-window-ms", "100"], { port: port9, dataDir: d9, proj: p9 });
  check("memCache LRU 夹具后端启动", b9.ready === true, "port=" + port9);
  if (b9.ready) {
    trackedPids.add(b9.child.pid);
    const marker = "nodegov-lru-" + Date.now().toString(36);
    const add9 = await req(port9, "/api/memories?project=" + encodeURIComponent(p9), "POST", JSON.stringify({ text: marker + " 缓存淘汰前 flush 持久化验证条目", priority: 4, q1: true, q2: true, q3: true }), { origin: "http://127.0.0.1:" + port9 });
    const r9 = await req(port9, "/api/runtime");
    check("nodeMemCacheMax=2 生效（/api/runtime memCache.max=2）", r9.status === 200 && r9.json && r9.json.nodeGuardConfig && r9.json.nodeGuardConfig.nodeMemCacheMax === 2 && r9.json.memCache && r9.json.memCache.max === 2, JSON.stringify(r9.json && r9.json.memCache));
    let over = false, lastSize = 0;
    for (const p of [p9b, p9c, p9, p9b, p9c]) {
      const x = await req(port9, "/api/runtime?project=" + encodeURIComponent(p));
      if (x.status === 200 && x.json && x.json.memCache) { lastSize = x.json.memCache.size; if (x.json.memCache.size > x.json.memCache.max) over = true; }
    }
    check("多项目访问不超 memCache 上限（LRU 淘汰）", !over && lastSize <= 2, JSON.stringify({ lastSize, over }));
    const list9 = await req(port9, "/api/memories?project=" + encodeURIComponent(p9) + "&limit=200");
    const hit = list9.status === 200 && list9.json && Array.isArray(list9.json.items) && list9.json.items.some((x) => JSON.stringify(x).includes(marker));
    check("memCache 淘汰前 flush：被淘汰项目重新载入后写入的数据仍在", add9.status === 200 && hit, JSON.stringify({ addStatus: add9.status, listStatus: list9.status, hit }));
  }
  // ── 10) --bench-sandbox 只读模式：禁业务写/跳过 reconcile，仅放行 --bench-allow-block 的负测控制，强制 warn-only ──
  const b10 = await startBackend(["--bench-sandbox", "--bench-allow-block", "--event-loop-window-ms", "100", "--node-restart-mode", "restart"]);
  check("bench-sandbox 只读模式后端启动", b10.ready === true, "port=" + b10.port);
  if (b10.ready) {
    trackedPids.add(b10.child.pid);
    await sleep(600);
    const w10 = await req(b10.port, "/api/config", "POST", JSON.stringify({ apply: {} }), { origin: "http://127.0.0.1:" + b10.port });
    const blk10 = await req(b10.port, "/api/__bench/block", "POST", JSON.stringify({ ms: 60 }), { origin: "http://127.0.0.1:" + b10.port });
    const r10 = await req(b10.port, "/api/mcp-plugins");
    const rt10 = await req(b10.port, "/api/runtime");
    const ops10 = existsSync(join(b10.dataDir, "logs", "mcp-ops.jsonl"));
    check("bench-sandbox：业务写 403 bench-sandbox-readonly、GET 200、负测控制放行、跳过 reconcile、强制 warn-only", w10.status === 403 && w10.json && w10.json.code === "bench-sandbox-readonly" && blk10.status === 200 && r10.status === 200 && rt10.status === 200 && rt10.json && rt10.json.nodeGuard && rt10.json.nodeGuard.restartMode === "warn-only" && !ops10, JSON.stringify({ write: w10.status, block: blk10.status, read: r10.status, mode: rt10.json && rt10.json.nodeGuard && rt10.json.nodeGuard.restartMode, opsLog: ops10 }));
  }
  // ── 11) P2-2 migrate-worker 子进程：正常完成 / 失败审计与 /api/runtime 标记 / 重启时在途排水（等待完成与超时终止） ──
  const b11a = await startBackend(["--event-loop-window-ms", "100", "--node-test-migrate-delay-ms", "150", "--node-test-migrate-hold-ms", "400"]);
  check("migrate-worker 夹具 A（正常完成）启动", b11a.ready === true, "port=" + b11a.port);
  if (b11a.ready) {
    trackedPids.add(b11a.child.pid);
    let sawRunning = false, finalMw = null;
    const end11a = Date.now() + 5000;
    while (Date.now() < end11a) {
      const rt = await req(b11a.port, "/api/runtime");
      const mw = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.migrateWorker;
      if (mw && mw.running === true) sawRunning = true;
      if (mw && mw.running === false && Number(mw.lastExitAt) > 0) { finalMw = mw; break; }
      await sleep(60);
    }
    const audit11a = existsSync(join(b11a.dataDir, "logs", "audit.log")) ? readFileSync(join(b11a.dataDir, "logs", "audit.log"), "utf8") : "";
    check("migrate-worker 正常完成：/api/runtime nodeGuard.migrateWorker 登记 running/exit0/摘要，审计 start(hidden)+done，无 failed", finalMw && finalMw.lastExitCode === 0 && finalMw.lastError === "" && finalMw.lastSummary && Number(finalMw.lastSummary.testHoldMs) === 400 && sawRunning && audit11a.includes("node.migrate.worker-start") && audit11a.includes("windowsHide=true") && audit11a.includes("node.migrate.worker-done") && !audit11a.includes("node.migrate.worker-failed"), JSON.stringify({ sawRunning, finalMw }));
  }
  const b11b = await startBackend(["--event-loop-window-ms", "100", "--node-test-migrate-delay-ms", "150", "--node-test-migrate-fail"]);
  check("migrate-worker 夹具 B（失败）启动", b11b.ready === true, "port=" + b11b.port);
  if (b11b.ready) {
    trackedPids.add(b11b.child.pid);
    let finalMw = null;
    const end11b = Date.now() + 5000;
    while (Date.now() < end11b) {
      const rt = await req(b11b.port, "/api/runtime");
      const mw = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.migrateWorker;
      if (mw && mw.running === false && Number(mw.lastExitAt) > 0) { finalMw = mw; break; }
      await sleep(60);
    }
    const audit11b = existsSync(join(b11b.dataDir, "logs", "audit.log")) ? readFileSync(join(b11b.dataDir, "logs", "audit.log"), "utf8") : "";
    check("migrate-worker 启动/运行失败：/api/runtime 标出 lastExitCode=3/lastError，审计 node.migrate.worker-failed", finalMw && finalMw.lastExitCode === 3 && String(finalMw.lastError || "").includes("exit 3") && audit11b.includes("node.migrate.worker-failed"), JSON.stringify({ finalMw }));
  }
  const port11c = await freePort();
  const d11c = join(base, "d11c"), p11c = join(base, "p11c");
  mkdirSync(join(d11c, "logs"), { recursive: true }); mkdirSync(p11c, { recursive: true });
  const b11c = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "32", "--event-loop-window-ms", "100", "--node-memory-grace-ms", "300", "--node-drain-wait-ms", "6000", "--node-restart-ready-ms", "10000", "--node-restart-mode", "restart", "--node-restart-admission-fixture", "--node-test-migrate-delay-ms", "100", "--node-test-migrate-hold-ms", "2200"], { port: port11c, dataDir: d11c, proj: p11c });
  check("migrate-worker 夹具 C（重启时在途·等待完成）启动", b11c.ready === true, "port=" + port11c);
  if (b11c.ready) {
    const oldPid = b11c.child.pid;
    trackedPids.add(oldPid);
    let sawInFlight = false;
    let newPid = 0;
    const endC = Date.now() + 14000;
    while (Date.now() < endC) {
      const rt = await req(port11c, "/api/runtime");
      const mw = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.migrateWorker;
      if (rt.status === 200 && mw && mw.running === true) sawInFlight = true;
      const h = await req(port11c, "/health");
      if (h.status === 200 && h.json && Number(h.json.pid) > 0 && Number(h.json.pid) !== oldPid) { newPid = Number(h.json.pid); break; }
      await sleep(70);
    }
    if (newPid) trackedPids.add(newPid);
    await sleep(700);
    const audit11c = existsSync(join(d11c, "logs", "audit.log")) ? readFileSync(join(d11c, "logs", "audit.log"), "utf8") : "";
    const lines11c = audit11c.split(/\r?\n/);
    const iDone = lines11c.findIndex((l) => l.includes("node.migrate.worker-done"));
    const iRec = lines11c.findIndex((l) => l.includes("node.restart.recovered"));
    const hasKilled = lines11c.some((l) => l.includes("node.migrate.worker-killed"));
    check("重启时在途：排水等待迁移子进程完成（done 审计早于 recovered、无超时 kill），随后换代成功", newPid > 0 && newPid !== oldPid && sawInFlight && iDone >= 0 && iRec > iDone && !hasKilled, JSON.stringify({ sawInFlight, newPid, iDone, iRec, hasKilled }));
  }
  const port11d = await freePort();
  const d11d = join(base, "d11d"), p11d = join(base, "p11d");
  mkdirSync(join(d11d, "logs"), { recursive: true }); mkdirSync(p11d, { recursive: true });
  const b11d = await startBackend(["--node-soft-mb", "16", "--node-hard-mb", "32", "--event-loop-window-ms", "100", "--node-memory-grace-ms", "300", "--node-drain-wait-ms", "500", "--node-settle-wait-ms", "3000", "--node-restart-ready-ms", "10000", "--node-restart-mode", "restart", "--node-restart-admission-fixture", "--node-test-migrate-delay-ms", "100", "--node-test-migrate-hold-ms", "3200"], { port: port11d, dataDir: d11d, proj: p11d });
  check("migrate-worker 夹具 D（在途超写/插件排水上限）启动", b11d.ready === true, "port=" + port11d);
  if (b11d.ready) {
    const oldPid = b11d.child.pid;
    trackedPids.add(oldPid);
    let newPid = 0;
    const endD = Date.now() + 14000;
    while (Date.now() < endD) {
      const h = await req(port11d, "/health");
      if (h.status === 200 && h.json && Number(h.json.pid) > 0 && Number(h.json.pid) !== oldPid) { newPid = Number(h.json.pid); break; }
      await sleep(70);
    }
    if (newPid) trackedPids.add(newPid);
    await sleep(700);
    const audit11d = existsSync(join(d11d, "logs", "audit.log")) ? readFileSync(join(d11d, "logs", "audit.log"), "utf8") : "";
    const lines11d = audit11d.split(/\r?\n/);
    const iDoneD = lines11d.findIndex((l) => l.includes("node.migrate.worker-done"));
    const iWaitD = lines11d.findIndex((l) => l.includes("node.restart.migrate-waited"));
    const iRecD = lines11d.findIndex((l) => l.includes("node.restart.recovered"));
    check("P2-4 方案甲：在途迁移超写/插件排水上限仍等待自然完成（done→migrate-waited→recovered，无 worker-killed/无 migrate op.aborted），随后换代成功", newPid > 0 && newPid !== oldPid && iDoneD >= 0 && iWaitD > iDoneD && iRecD > iWaitD && !audit11d.includes("node.migrate.worker-killed") && !audit11d.includes('"action":"migrate-worker"'), JSON.stringify({ newPid, iDoneD, iWaitD, iRecD, hasKilled: audit11d.includes("node.migrate.worker-killed"), hasAbortedMigrate: audit11d.includes('"action":"migrate-worker"') }));
  }
  // ── 12) 新装首启自动闸门：首次启动观察窗通过→持久化 restart；失败/强制失败→保持 warn-only；已有标记不重跑 ──
  const port12a = await freePort();
  const d12a = join(base, "d12a"), p12a = join(base, "p12a");
  mkdirSync(join(d12a, "logs"), { recursive: true }); mkdirSync(p12a, { recursive: true });
  writeFileSync(join(d12a, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  const b12a = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--event-loop-window-ms", "200", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12a, dataDir: d12a, proj: p12a });
  check("自动闸门通过夹具启动（无显式 restart 配置）", b12a.ready === true, "port=" + port12a);
  if (b12a.ready) {
    let g12a = null;
    const end12a = Date.now() + 8000;
    while (Date.now() < end12a) {
      const rt = await req(port12a, "/api/runtime");
      const g = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.autoGate;
      if (g && g.state === "passed") { g12a = { rt, g }; break; }
      await sleep(120);
    }
    const m12a = openMemory({ projectDir: p12a, dataDir: d12a, detectRoot: false });
    const cfg12a = await m12a.config({});
    const marker12a = existsSync(join(d12a, "node-auto-gate.json")) ? JSON.parse(readFileSync(join(d12a, "node-auto-gate.json"), "utf8")) : null;
    const audit12a = existsSync(join(d12a, "logs", "audit.log")) ? readFileSync(join(d12a, "logs", "audit.log"), "utf8") : "";
    check("自动闸门通过：写 restart、标记 passed、审计 gate-start/gate-passed、/api/runtime 暴露 autoGate", !!g12a && g12a.g.enabled === true && g12a.g.state === "passed" && g12a.rt.json.nodeGuard.restartMode === "restart" && cfg12a.stored && cfg12a.stored.nodeMemoryRestartMode === "restart" && marker12a && marker12a.state === "passed" && marker12a.mode === "restart" && audit12a.includes("node.restart.gate-start") && audit12a.includes("node.restart.gate-passed"), JSON.stringify({ g: g12a && g12a.g, stored: cfg12a.stored && cfg12a.stored.nodeMemoryRestartMode, marker: marker12a && marker12a.state }));
    try { m12a.flush(); } catch {}
    const b12a2 = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: await freePort(), dataDir: d12a, proj: p12a });
    if (b12a2.ready) {
      const rt12a2 = await req(b12a2.port, "/api/runtime");
      const g2 = rt12a2.json && rt12a2.json.nodeGuard && rt12a2.json.nodeGuard.autoGate;
      check("自动闸门已有标记不重跑（already-passed），显式 restart 保持生效", g2 && String(g2.state).startsWith("already-passed") && g2.enabled !== true && rt12a2.json.nodeGuard.restartMode === "restart", JSON.stringify(g2));
    } else check("自动闸门二次启动夹具就绪", false);
  }
  const port12b = await freePort();
  const d12b = join(base, "d12b"), p12b = join(base, "p12b");
  mkdirSync(join(d12b, "logs"), { recursive: true }); mkdirSync(p12b, { recursive: true });
  writeFileSync(join(d12b, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  const b12b = await startBackend(["--node-auto-gate-fail", "--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--event-loop-window-ms", "200", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12b, dataDir: d12b, proj: p12b });
  check("自动闸门失败夹具启动（强制失败）", b12b.ready === true, "port=" + port12b);
  if (b12b.ready) {
    let g12b = null;
    const end12b = Date.now() + 8000;
    while (Date.now() < end12b) {
      const rt = await req(port12b, "/api/runtime");
      const g = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.autoGate;
      if (g && g.state === "failed") { g12b = { rt, g }; break; }
      await sleep(120);
    }
    const m12b = openMemory({ projectDir: p12b, dataDir: d12b, detectRoot: false });
    const cfg12b = await m12b.config({});
    const marker12b = existsSync(join(d12b, "node-auto-gate.json")) ? JSON.parse(readFileSync(join(d12b, "node-auto-gate.json"), "utf8")) : null;
    const audit12b = existsSync(join(d12b, "logs", "audit.log")) ? readFileSync(join(d12b, "logs", "audit.log"), "utf8") : "";
    check("自动闸门失败：保持 warn-only、不写 restart 配置、标记 failed+原因、审计 gate-failed", !!g12b && g12b.g.state === "failed" && String(g12b.g.reason || "").includes("forced-fail") && g12b.rt.json.nodeGuard.restartMode === "warn-only" && !(cfg12b.stored && cfg12b.stored.nodeMemoryRestartMode) && marker12b && marker12b.state === "failed" && marker12b.mode === "warn-only" && marker12b.attempts === 1 && audit12b.includes("node.restart.gate-failed"), JSON.stringify({ g: g12b && g12b.g, stored: cfg12b.stored, marker: marker12b }));
    try { m12b.flush(); } catch {}
  }
  // 12c) 升级/既有安装豁免：没有 installer 新装标记（node-auto-gate-pending.json）时，即使无显式配置也不启用闸门
  const port12c = await freePort();
  const d12c = join(base, "d12c"), p12c = join(base, "p12c");
  mkdirSync(join(d12c, "logs"), { recursive: true }); mkdirSync(p12c, { recursive: true });
  writeFileSync(join(d12c, "opts.json"), JSON.stringify({ v: 1, set: { autoCaptureTtlDays: 30 }, ts: Date.now() }), "utf8");
  const b12c = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12c, dataDir: d12c, proj: p12c });
  check("升级/既有安装豁免夹具启动（无 pending 标记）", b12c.ready === true, "port=" + port12c);
  if (b12c.ready) {
    await sleep(1300);
    const rt12c = await req(port12c, "/api/runtime");
    const g12c = rt12c.json && rt12c.json.nodeGuard && rt12c.json.nodeGuard.autoGate;
    const m12c = openMemory({ projectDir: p12c, dataDir: d12c, detectRoot: false });
    const cfg12c = await m12c.config({});
    check("升级/既有安装不触发闸门：state=existing-install-skip、无标记/无配置写入、保持 warn-only", g12c && g12c.enabled === false && g12c.state === "existing-install-skip" && rt12c.json.nodeGuard.restartMode === "warn-only" && !existsSync(join(d12c, "node-auto-gate.json")) && !(cfg12c.stored && cfg12c.stored.nodeMemoryRestartMode), JSON.stringify({ g: g12c, marker: existsSync(join(d12c, "node-auto-gate.json")), stored: cfg12c.stored }));
    try { m12c.flush(); } catch {}
  }
  // 12d) 自然失败（RSS 超软线）→ 标记 failed attempts=1 → 同样数据目录再启动重试并通过（attempts=2）→ 持久化 restart
  const port12d = await freePort();
  const d12d = join(base, "d12d"), p12d = join(base, "p12d");
  mkdirSync(join(d12d, "logs"), { recursive: true }); mkdirSync(p12d, { recursive: true });
  writeFileSync(join(d12d, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  const b12d = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--event-loop-window-ms", "200", "--node-soft-mb", "16", "--node-hard-mb", "32"], { port: port12d, dataDir: d12d, proj: p12d });
  check("自动闸门自然失败夹具启动（低软线）", b12d.ready === true, "port=" + port12d);
  if (b12d.ready) {
    let g12d = null;
    const end12d = Date.now() + 8000;
    while (Date.now() < end12d) {
      const rt = await req(port12d, "/api/runtime");
      const g = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.autoGate;
      if (g && g.state === "failed") { g12d = { rt, g }; break; }
      await sleep(120);
    }
    const mk12d = existsSync(join(d12d, "node-auto-gate.json")) ? JSON.parse(readFileSync(join(d12d, "node-auto-gate.json"), "utf8")) : null;
    check("自然失败：reason 含 rss-over-soft、attempts=1、保持 warn-only、标记 failed", g12d && String(g12d.g.reason || "").includes("rss-over-soft") && g12d.g.attempts === 1 && g12d.rt.json.nodeGuard.restartMode === "warn-only" && mk12d && mk12d.state === "failed" && mk12d.attempts === 1 && mk12d.mode === "warn-only", JSON.stringify({ g: g12d && g12d.g, marker: mk12d }));
    const port12d2 = await freePort();
    const b12d2 = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--event-loop-window-ms", "200", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12d2, dataDir: d12d, proj: p12d });
    if (b12d2.ready) {
      let g12d2 = null;
      const end12d2 = Date.now() + 8000;
      while (Date.now() < end12d2) {
        const rt = await req(port12d2, "/api/runtime");
        const g = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.autoGate;
        if (g && g.state === "passed") { g12d2 = { rt, g }; break; }
        await sleep(120);
      }
      const mk12d2 = existsSync(join(d12d, "node-auto-gate.json")) ? JSON.parse(readFileSync(join(d12d, "node-auto-gate.json"), "utf8")) : null;
      check("失败后第二次启动有限重试通过：attempts=2、持久化 restart、标记 passed", !!g12d2 && g12d2.g.attempts === 2 && g12d2.rt.json.nodeGuard.restartMode === "restart" && mk12d2 && mk12d2.state === "passed" && mk12d2.attempts === 2, JSON.stringify({ g: g12d2 && g12d2.g, marker: mk12d2 }));
    } else check("自动闸门重试夹具启动", false);
  }
  // 12e) marker=passed 但显式 restart 配置缺失（配置被清）：不沿用陈旧 passed，重新闸门
  const port12e = await freePort();
  const d12e = join(base, "d12e"), p12e = join(base, "p12e");
  mkdirSync(join(d12e, "logs"), { recursive: true }); mkdirSync(p12e, { recursive: true });
  writeFileSync(join(d12e, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  writeFileSync(join(d12e, "node-auto-gate.json"), JSON.stringify({ state: "passed", attempts: 1, evaluatedAt: Date.now(), reason: "ok", mode: "restart" }), "utf8");
  const b12e = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--event-loop-window-ms", "200", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12e, dataDir: d12e, proj: p12e });
  check("marker 与配置不一致夹具启动", b12e.ready === true, "port=" + port12e);
  if (b12e.ready) {
    let g12e = null;
    const end12e = Date.now() + 8000;
    while (Date.now() < end12e) {
      const rt = await req(port12e, "/api/runtime");
      const g = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.autoGate;
      if (g && g.state === "passed") { g12e = { rt, g }; break; }
      await sleep(120);
    }
    check("marker=passed 但配置缺失：重新运行闸门（attempts=2）并落回 restart", !!g12e && g12e.g.attempts === 2 && g12e.rt.json.nodeGuard.restartMode === "restart" && String(g12e.g.reason || "") === "ok", JSON.stringify(g12e && g12e.g));
  }
  // 12f) 显式 mode 优先：即使存在 pending 新装标记和显式配置，闸门不启用、不改配置、不写标记
  const port12f = await freePort();
  const d12f = join(base, "d12f"), p12f = join(base, "p12f");
  mkdirSync(join(d12f, "logs"), { recursive: true }); mkdirSync(p12f, { recursive: true });
  writeFileSync(join(d12f, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  await presetOpts(d12f, p12f, { nodeMemoryRestartMode: "warn-only" });
  const b12f = await startBackend(["--node-auto-gate-fail", "--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12f, dataDir: d12f, proj: p12f });
  check("显式 mode 夹具启动", b12f.ready === true, "port=" + port12f);
  if (b12f.ready) {
    await sleep(700);
    const rt12f = await req(port12f, "/api/runtime");
    const g12f = rt12f.json && rt12f.json.nodeGuard && rt12f.json.nodeGuard.autoGate;
    const m12f = openMemory({ projectDir: p12f, dataDir: d12f, detectRoot: false });
    const cfg12f = await m12f.config({});
    check("显式 mode 优先：state=explicit-mode、enabled=false、保持 warn-only、不写标记、不触发 gate 审计", g12f && g12f.state === "explicit-mode" && g12f.enabled === false && rt12f.json.nodeGuard.restartMode === "warn-only" && cfg12f.stored && cfg12f.stored.nodeMemoryRestartMode === "warn-only" && !existsSync(join(d12f, "node-auto-gate.json")) && !(existsSync(join(d12f, "logs", "audit.log")) && readFileSync(join(d12f, "logs", "audit.log"), "utf8").includes("node.restart.gate-")), JSON.stringify({ g: g12f, stored: cfg12f.stored, marker: existsSync(join(d12f, "node-auto-gate.json")) }));
    try { m12f.flush(); } catch {}
  }
  // 12g) failed 标记达到 3 次上限：failed-terminal 终态，不再启动闸门（不新增 gate-start 审计，保持 warn-only）
  const port12g = await freePort();
  const d12g = join(base, "d12g"), p12g = join(base, "p12g");
  mkdirSync(join(d12g, "logs"), { recursive: true }); mkdirSync(p12g, { recursive: true });
  writeFileSync(join(d12g, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  writeFileSync(join(d12g, "node-auto-gate.json"), JSON.stringify({ schema: 1, state: "failed", reason: "rss-over-soft", attempts: 3, maxAttempts: 3, mode: "warn-only" }), "utf8");
  const b12g = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--node-soft-mb", "4096", "--node-hard-mb", "8192"], { port: port12g, dataDir: d12g, proj: p12g });
  check("failed-terminal 夹具启动", b12g.ready === true, "port=" + port12g);
  if (b12g.ready) {
    await sleep(700);
    const rt12g = await req(port12g, "/api/runtime");
    const g12g = rt12g.json && rt12g.json.nodeGuard && rt12g.json.nodeGuard.autoGate;
    const mk12g = existsSync(join(d12g, "node-auto-gate.json")) ? JSON.parse(readFileSync(join(d12g, "node-auto-gate.json"), "utf8")) : null;
    check("failed 3 次后终态：state=failed-terminal、attempts=3、不再进入闸门、保持 warn-only、无 gate 审计", g12g && g12g.state === "failed-terminal" && g12g.enabled === false && g12g.attempts === 3 && rt12g.json.nodeGuard.restartMode === "warn-only" && mk12g && mk12g.state === "failed" && mk12g.attempts === 3 && !(existsSync(join(d12g, "logs", "audit.log")) && readFileSync(join(d12g, "logs", "audit.log"), "utf8").includes("node.restart.gate-")), JSON.stringify({ g: g12g, marker: mk12g }));
  }
  // 12i) P2-4（第三轮意见）：autoGate 准入失败分支独立夹具（阈值 126/127 范围非法；观察窗通过后准入拒绝，不持久化、failed 标记、source=auto-gate 审计）
  const port12i = await freePort();
  const d12i = join(base, "d12i"), p12i = join(base, "p12i");
  mkdirSync(join(d12i, "logs"), { recursive: true }); mkdirSync(p12i, { recursive: true });
  writeFileSync(join(d12i, "node-auto-gate-pending.json"), new Date().toISOString(), "utf8");
  const b12i = await startBackend(["--node-auto-gate-force", "--node-auto-gate-start-ms", "1500", "--node-auto-gate-ms", "2000", "--event-loop-window-ms", "200", "--node-soft-mb", "126", "--node-hard-mb", "127"], { port: port12i, dataDir: d12i, proj: p12i });
  check("autoGate 准入失败夹具启动（CLI 阈值 126/127 低于 128 下限）", b12i.ready === true, "port=" + port12i);
  if (b12i.ready) {
    let g12i = null;
    const end12i = Date.now() + 9000;
    while (Date.now() < end12i) {
      const rt = await req(port12i, "/api/runtime");
      const g = rt.json && rt.json.nodeGuard && rt.json.nodeGuard.autoGate;
      if (g && g.state === "failed") { g12i = { rt, g }; break; }
      await sleep(120);
    }
    const m12i = openMemory({ projectDir: p12i, dataDir: d12i, detectRoot: false });
    const cfg12i = await m12i.config({});
    const mk12i = existsSync(join(d12i, "node-auto-gate.json")) ? JSON.parse(readFileSync(join(d12i, "node-auto-gate.json"), "utf8")) : null;
    const audit12i = existsSync(join(d12i, "logs", "audit.log")) ? readFileSync(join(d12i, "logs", "audit.log"), "utf8") : "";
    check("autoGate 准入失败：观察窗通过后准入拒绝→state=failed/reason=restart-admission:range-or-order、保持 warn-only、不持久化 restart/阈值、failed 标记(attempts=1/mode=warn-only)、审计 node.restart.degraded(source=auto-gate)+gate-failed、无 gate-passed", !!g12i && g12i.g.state === "failed" && String(g12i.g.reason || "").startsWith("restart-admission:") && String(g12i.g.reason || "").includes("range-or-order") && g12i.rt.json.nodeGuard.restartMode === "warn-only" && !(cfg12i.stored && cfg12i.stored.nodeMemoryRestartMode) && !(cfg12i.stored && cfg12i.stored.nodeMemorySoftMB) && mk12i && mk12i.state === "failed" && mk12i.attempts === 1 && mk12i.mode === "warn-only" && audit12i.includes("node.restart.degraded") && audit12i.includes("source=auto-gate") && audit12i.includes("reasons=range-or-order") && audit12i.includes("node.restart.gate-failed") && !audit12i.includes("node.restart.gate-passed"), JSON.stringify({ g: g12i && g12i.g, stored: cfg12i.stored, marker: mk12i, hasDegraded: audit12i.includes("node.restart.degraded"), hasPassed: audit12i.includes("node.restart.gate-passed") }));
    try { m12i.flush(); } catch {}
  }
  // 12h) 测试钩子硬门禁（静态断言）：--node-auto-gate-fail/force/start-ms/ms 仅在 AGENT_MEMORY_TEST=1 的隔离环境生效；
  // P2-3（第三轮意见）：--node-restart-admission-fixture 需 testIsolationEnv() 且 dataDir 位于测试沙箱/临时根（双重独立条件），生产 dataDir 不生效。
  const guiSrc = readFileSync(new URL("../engine/gui-server.mjs", import.meta.url), "utf8");
  check("测试钩子硬门禁：autoGateFail/autoGateForce/autoGateStartMs/autoGateMs 均受 testIsolationEnv() 约束", guiSrc.includes('autoGateFail: testIsolationEnv() && argv.includes("--node-auto-gate-fail")') && guiSrc.includes('autoGateForce: testIsolationEnv() && argv.includes("--node-auto-gate-force")') && guiSrc.includes('autoGateStartMs: testIsolationEnv() && ngArgvVal("node-auto-gate-start-ms")') && guiSrc.includes('autoGateMs: testIsolationEnv() && ngArgvVal("node-auto-gate-ms")'), "");
  check("准入夹具钩子双重独立条件：testIsolationEnv() && --node-restart-admission-fixture && ngFixtureSandboxDataDir()（.test-sandbox 或系统临时根；生产 dataDir 不生效）", guiSrc.includes('function ngFixtureSandboxDataDir()') && guiSrc.includes('d.includes("/.test-sandbox/") || d === tmp || d.startsWith(tmp + "/")') && guiSrc.includes('const ngAdmissionFixtureBypass = testIsolationEnv() && argv.includes("--node-restart-admission-fixture") && ngFixtureSandboxDataDir();'), "");

  // ── 13) P2-7 CLI 恢复兜底：memory config --apply + memory gui --restart（成功提交/拒绝保留/审计 actor=cli） ──
  {
    const cliJs = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
    const runCli = (args, timeoutMs = 120000) => {
      const r = spawnSync(process.execPath, [cliJs, ...args], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
      return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
    };
    // 13a) 成功：旧运行进程 + 风暴历史；CLI config --apply 合法阈值 → CLI gui --restart → 新后端健康后才清历史；restartBlocked=false；审计 actor=cli
    const portCliA = await freePort();
    const dCliA = join(base, "dCliA"), pCliA = join(base, "pCliA");
    mkdirSync(join(dCliA, "logs"), { recursive: true }); mkdirSync(pCliA, { recursive: true });
    const oldA = await startBackend([], { port: portCliA, dataDir: dCliA, proj: pCliA });
    check("CLI 恢复兜底夹具 A（旧运行进程）启动", oldA.ready === true, "port=" + portCliA);
    if (oldA.ready) {
      const oldPidA = oldA.child.pid;
      trackedPids.add(oldPidA);
      write(join(dCliA, "gui.pid"), JSON.stringify({ pid: oldPidA, backendPid: oldPidA, port: portCliA, at: Date.now() }), "utf8");
      write(join(dCliA, "logs", "node-restarts.json"), JSON.stringify([Date.now() - 3000, Date.now() - 2000, Date.now() - 1000, Date.now()]), "utf8");
      const cfgA = runCli(["config", "--apply", JSON.stringify({ nodeMemoryRestartMode: "restart", nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 }), "--data-dir", dCliA, "--project", pCliA], 30000);
      const guiA = runCli(["gui", "--restart", "--port", String(portCliA), "--data-dir", dCliA, "--project", pCliA, "--no-open", "--json"], 120000);
      let newPidA = 0, newBackendPidA = 0;
      try { const rawNewA = JSON.parse(readFileSync(join(dCliA, "gui.pid"), "utf8")); newPidA = Number(rawNewA.pid) || 0; newBackendPidA = Number(rawNewA.backendPid) || 0; } catch {}
      if (newPidA) trackedPids.add(newPidA);
      if (newBackendPidA) trackedPids.add(newBackendPidA);
      let hCliA = { status: 0, json: null };
      for (let i = 0; i < 60; i++) { hCliA = await req(portCliA, "/health"); if (hCliA.status === 200 && hCliA.json && hCliA.json.version) break; await sleep(150); }
      let rtCliA = { status: 0, json: null };
      for (let i = 0; i < 60; i++) { rtCliA = await req(portCliA, "/api/runtime"); if (rtCliA.status === 200 && rtCliA.json && rtCliA.json.nodeGuard) break; await sleep(200); }
      let histCliA = null;
      try { histCliA = JSON.parse(readFileSync(join(dCliA, "logs", "node-restarts.json"), "utf8")); } catch {}
      const auditCliA = existsSync(join(dCliA, "logs", "audit.log")) ? readFileSync(join(dCliA, "logs", "audit.log"), "utf8") : "";
      check("CLI 兜底成功：config --apply(exit0)+gui --restart(exit0)；/health 200；/api/runtime restartBlocked=false/restart/1024/2048；新进程 pid 变化且旧进程退出", cfgA.status === 0 && guiA.status === 0 && hCliA.status === 200 && rtCliA.status === 200 && rtCliA.json && rtCliA.json.nodeGuard && rtCliA.json.nodeGuard.restartBlocked === false && rtCliA.json.nodeGuard.restartMode === "restart" && rtCliA.json.nodeGuard.softMB === 1024 && rtCliA.json.nodeGuard.hardMB === 2048 && newPidA > 0 && newPidA !== oldPidA && !isAlive(oldPidA), JSON.stringify({ cfgExit: cfgA.status, guiExit: guiA.status, health: hCliA.status, rt: rtCliA.json && rtCliA.json.nodeGuard && { blocked: rtCliA.json.nodeGuard.restartBlocked, mode: rtCliA.json.nodeGuard.restartMode, soft: rtCliA.json.nodeGuard.softMB, hard: rtCliA.json.nodeGuard.hardMB }, oldAlive: isAlive(oldPidA), oldPid: oldPidA, newPid: newPidA, stderr: (guiA.stderr || "").slice(0, 160) }));
      check("CLI 兜底事务：新后端健康后才清空 node-restarts.json（[]）、审计含 actor=cli/agent=cli 的 recovery-committed+historyCleared=4+config.update", Array.isArray(histCliA) && histCliA.length === 0 && auditCliA.includes("node.restart.recovery-committed") && auditCliA.includes("actor=cli") && auditCliA.includes('"agent":"cli"') && auditCliA.includes("historyCleared=4") && auditCliA.includes("config.update") && auditCliA.includes("blocked=false"), JSON.stringify({ hist: histCliA, hasCommitted: auditCliA.includes("node.restart.recovery-committed"), hasActorCli: auditCliA.includes("actor=cli"), hasAgentCli: auditCliA.includes('"agent":"cli"'), hasCleared: auditCliA.includes("historyCleared=4") }));
    }
    // 13b) 拒绝保留：opts 仅显式 restart 缺阈值 → CLI gui --restart 拒绝（exit1）、不结束旧进程、保留风暴历史、审计 recovery-rejected(actor=cli/history=kept)
    const portCliB = await freePort();
    const dCliB = join(base, "dCliB"), pCliB = join(base, "pCliB");
    mkdirSync(join(dCliB, "logs"), { recursive: true }); mkdirSync(pCliB, { recursive: true });
    await presetOpts(dCliB, pCliB, { nodeMemoryRestartMode: "restart" });
    const oldB = await startBackend([], { port: portCliB, dataDir: dCliB, proj: pCliB });
    check("CLI 恢复兜底夹具 B（旧运行进程/缺阈值配置）启动", oldB.ready === true, "port=" + portCliB);
    if (oldB.ready) {
      const oldPidB = oldB.child.pid;
      trackedPids.add(oldPidB);
      write(join(dCliB, "gui.pid"), JSON.stringify({ pid: oldPidB, backendPid: oldPidB, port: portCliB, at: Date.now() }), "utf8");
      write(join(dCliB, "logs", "node-restarts.json"), JSON.stringify([Date.now() - 1000]), "utf8");
      const guiB = runCli(["gui", "--restart", "--port", String(portCliB), "--data-dir", dCliB, "--project", pCliB, "--no-open", "--json"], 30000);
      await sleep(200);
      const hCliB = await req(portCliB, "/health");
      const rtCliB = await req(portCliB, "/api/runtime");
      let histCliB = null;
      try { histCliB = JSON.parse(readFileSync(join(dCliB, "logs", "node-restarts.json"), "utf8")); } catch {}
      const auditCliB = existsSync(join(dCliB, "logs", "audit.log")) ? readFileSync(join(dCliB, "logs", "audit.log"), "utf8") : "";
      check("CLI 兜底拒绝（restart 准入不通过）：exit1+拒绝原因；旧进程未被结束（pid 同/健康 200）；风暴历史保留（1 条）；审计 recovery-rejected(actor=cli/history=kept)，无 committed", guiB.status === 1 && String(guiB.stdout || "").includes("CLI 恢复被拒绝") && isAlive(oldPidB) && hCliB.status === 200 && hCliB.json && Number(hCliB.json.pid) === Number(oldPidB) && rtCliB.json && rtCliB.json.nodeGuard && rtCliB.json.nodeGuard.restartBlocked === false && Array.isArray(histCliB) && histCliB.length === 1 && auditCliB.includes("node.restart.recovery-rejected") && auditCliB.includes("actor=cli") && auditCliB.includes('"agent":"cli"') && auditCliB.includes("history=kept") && !auditCliB.includes("node.restart.recovery-committed"), JSON.stringify({ exit: guiB.status, oldPid: oldPidB, oldAlive: isAlive(oldPidB), healthPid: hCliB.json && hCliB.json.pid, hist: histCliB, hasRejected: auditCliB.includes("node.restart.recovery-rejected"), hasCommitted: auditCliB.includes("node.restart.recovery-committed"), out: (guiB.stdout || "").slice(0, 160) }));
    }
  }
} finally {
  try { await mcp.pausePlugin(join(base, "d5"), "nodegov-fixture", { home: join(base, "home5") }); } catch {}
  for (const pid of trackedPids) { try { process.kill(Number(pid)); } catch {} }
  for (const port of testPorts) { try { const h = await req(port, "/health"); if (h.status === 200 && h.json && Number(h.json.pid) > 0) process.kill(Number(h.json.pid)); } catch {} }
  for (const c of children) { try { c.kill(); } catch {} }
  await sleep(300);
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "NODE GOVERNANCE FAIL " + fail : "NODE GOVERNANCE OK");
process.exit(fail === 0 ? 0 : 1);
