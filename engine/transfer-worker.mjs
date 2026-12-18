// 1.5.5 导入解析 worker：ZIP/JSON/MD 解析不阻塞 GUI 主线程。
import { parentPort } from "node:worker_threads";
import { parseImport } from "./transfer.mjs";

parentPort.on("message", (msg) => {
  try {
    const result = parseImport(new Uint8Array(msg.bytes || []), String(msg.filename || ""));
    parentPort.postMessage({ ok: true, result });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
});
