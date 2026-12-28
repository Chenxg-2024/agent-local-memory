// Author: Ansel · Chen
// 1.6.0-fixed-r2 T203 冷读 worker：在工作线程内执行 /api/coldread 审计（不阻塞主线程/事件循环）。
import { parentPort, workerData } from "node:worker_threads";
import { audit, defaultDbPath } from "./coldread.mjs";

const dbPath = String((workerData && workerData.dbPath) || "") || defaultDbPath();
const testDelayMs = Math.max(0, Math.min(15000, Number(workerData && workerData.testDelayMs) || 0));
let queue = Promise.resolve();

async function run(msg) {
  try {
    if (testDelayMs > 0) await new Promise((r) => setTimeout(r, testDelayMs));
    const days = Number(msg && msg.days) || 1;
    const result = audit(dbPath, days);
    parentPort.postMessage({ type: "result", id: msg && msg.id, days, result, computedAt: Date.now() });
  } catch (e) {
    parentPort.postMessage({ type: "error", id: msg && msg.id, days: Number(msg && msg.days) || 1, error: String((e && e.message) || e) });
  }
}

parentPort.on("message", (m) => {
  if (!m || typeof m !== "object") return;
  if (m.type === "query") queue = queue.then(() => run(m));
  else if (m.type === "stop") { try { parentPort.close(); } catch {} }
});
