// 并行度：auto = clamp(floor(逻辑核/3), 1, 4)；小库/低内存强制 1。
import { cpus, freemem } from "node:os";

export function autoJobs(options = {}) {
  const cores = Number(options.cores) || cpus().length || 1;
  const items = Number(options.items) || 0;
  const freeMB = Number(options.freeMB) || Math.round(freemem() / 1048576);
  let jobs = Math.floor(cores / 3);
  jobs = Math.max(1, Math.min(4, jobs));
  if (items > 0 && items < 1000) jobs = 1;
  if (freeMB < 2048) jobs = 1;
  return jobs;
}

/** 有界并发 map，保持结果顺序。 */
export async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const n = Math.max(1, Math.min(list.length || 1, Number(limit) || 1));
  const out = new Array(list.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  }
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}