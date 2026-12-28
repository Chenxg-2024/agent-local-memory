// Author: Ansel · Chen
// 1.6.0-fixed-r2 T202/T204 插件快照 worker：事件驱动（refreshNow 才计算，回传 seq 供写后失效丢弃旧结果）+ 服务器 TTL；取消 80ms 周期全量刷新。
import { parentPort, workerData } from "node:worker_threads";
import { homedir } from "node:os";
import { listPlugins } from "./mcp-plugins.mjs";

const dd = String(workerData && workerData.dataDir || "");
const home = String(workerData && workerData.home || homedir());
const testDelayMs = Math.max(0, Math.min(10000, Number(workerData && workerData.testDelayMs) || 0));
let computing = false;
let pending = false;
let pendingSeq = 0;

function summaryItem(x) {
  return {
    id: x.id,
    state: x.state,
    pill: x.pill,
    running: x.running === true,
    paused: x.paused === true,
    pausedByUser: x.pausedByUser === true,
    serviceEnabled: x.serviceEnabled === true,
    lastHealth: x.lastHealth || "unknown",
    healthState: x.health && x.health.state ? x.health.state : "",
    guardState: x.guard && x.guard.state ? x.guard.state : "",
    admissionState: x.admissionState || "",
    needsRevalidate: x.needsRevalidate === true,
    integrationSuspended: x.integrationSuspended === true,
    legacyUnverified: x.legacyUnverified === true,
    version: x.version || "",
  };
}

async function compute(seq = 0) {
  if (computing) { pending = true; pendingSeq = seq; return; }
  computing = true;
  try {
    if (testDelayMs > 0) await new Promise((r) => setTimeout(r, testDelayMs));
    const all = listPlugins(dd, { home });
    const items = Array.isArray(all.items) ? all.items : [];
    const computedAt = Date.now();
    parentPort.postMessage({
      type: "snapshot",
      seq,
      computedAt,
      mcp: { ok: true, enabled: all.enabled !== false, refreshedAt: all.refreshedAt || "", items, total: items.length },
      summary: { ok: true, summary: true, enabled: all.enabled !== false, refreshedAt: all.refreshedAt || "", total: items.length, items: items.map(summaryItem) },
    });
  } catch (e) {
    parentPort.postMessage({ type: "error", seq, error: String((e && e.message) || e), at: Date.now() });
  } finally {
    computing = false;
    if (pending) { pending = false; const s = pendingSeq; pendingSeq = 0; void compute(s); }
  }
}

parentPort.on("message", (m) => {
  if (!m || typeof m !== "object") return;
  if (m.type === "refreshNow") void compute(Number(m.seq) || 0);
  else if (m.type === "stop") { try { parentPort.close(); } catch {} }
});
// 事件驱动：不设置周期定时器；首次快照由服务器按 TTL/事件发送 refreshNow 触发。
