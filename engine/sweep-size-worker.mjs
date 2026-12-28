// Author: Ansel Chen
// 1.6.0 修复轮 F7：sweep 目录占用统计 worker（worker_threads；递归统计 tmp/trash/logs/hooks，跳过符号链接）。
// 可被父进程以 Worker 启动（workerData.dirs），也可作为普通模块 import 复用 treeSizes。
import { parentPort, workerData } from "node:worker_threads";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function treeSize(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    let list = [];
    try {
      list = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          bytes += statSync(p).size;
          files++;
        } catch {}
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

export function treeSizes(dirs) {
  const sizes = {};
  for (const [key, dir] of Object.entries(dirs || {})) sizes[key] = treeSize(dir);
  return sizes;
}

if (parentPort && workerData) {
  try {
    parentPort.postMessage({ ok: true, sizes: treeSizes(workerData.dirs || {}) });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
}
