// alm 1.5.13 R2 Node 根因治理：插件列表快照 worker（固定 80ms 主动刷新，不阻塞主事件循环）。
import { parentPort, workerData } from "node:worker_threads";
import { homedir } from "node:os";
import { listPlugins } from "./mcp-plugins.mjs";

const dd = String(workerData && workerData.dataDir || "");
const home = String(workerData && workerData.home || homedir());
const intervalMs = Math.max(20, Math.min(5000, Number(workerData && workerData.intervalMs) || 80));
let busy = false;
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
function compute() {
  if (busy) return;
  busy = true;
  try {
    const all = listPlugins(dd, { home });
    const items = Array.isArray(all.items) ? all.items : [];
    const computedAt = Date.now();
    parentPort.postMessage({
      type: "snapshot",
      computedAt,
      mcp: { ok: true, enabled: all.enabled !== false, refreshedAt: all.refreshedAt || "", items, total: items.length },
      summary: { ok: true, summary: true, enabled: all.enabled !== false, refreshedAt: all.refreshedAt || "", total: items.length, items: items.map(summaryItem) },
    });
  } catch (e) {
    parentPort.postMessage({ type: "error", error: String((e && e.message) || e), at: Date.now() });
  } finally {
    busy = false;
  }
}
parentPort.on("message", (m) => {
  if (m && m.type === "refreshNow") compute();
  else if (m && m.type === "stop") { try { clearInterval(timer); } catch {} parentPort.close(); }
});
const timer = setInterval(compute, intervalMs);
if (typeof timer.unref === "function") timer.unref();
compute();
