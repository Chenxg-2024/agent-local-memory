// 1.5.12 P0 第二批：自动捕获配额与“今日已捕获”统计（纯函数 + store 遍历）。
export const AUTO_CAPTURE_DEFAULT_DAILY_MAX = 30;
export const AUTO_CAPTURE_DAY_MS = 86400000;
export const AUTO_CAPTURE_DEFAULT_TTL_DAYS = 7;
export const AUTO_CAPTURE_MAX_TTL_DAYS = 30;

/** 自动捕获临时笔记有效期（天）：默认 7，合法范围 1–30；非法值回默认，越界夹到 1/30。 */
export function autoCaptureTtlDays(opts) {
  const n = Number(opts && opts.autoCaptureTtlDays);
  if (!Number.isFinite(n)) return AUTO_CAPTURE_DEFAULT_TTL_DAYS;
  return Math.max(1, Math.min(AUTO_CAPTURE_MAX_TTL_DAYS, Math.round(n)));
}

export function autoCaptureExpiryAt(opts, now = Date.now()) {
  return now + autoCaptureTtlDays(opts) * AUTO_CAPTURE_DAY_MS;
}

export function autoCaptureDayStart(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function autoCaptureDailyLimit(opts) {
  const n = Number(opts && opts.autoCaptureDailyMax);
  if (!Number.isFinite(n) || n <= 0) return AUTO_CAPTURE_DEFAULT_DAILY_MAX;
  return Math.max(1, Math.min(500, Math.round(n)));
}

export function isAutoCaptureRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  const tags = Array.isArray(rec.tags) ? rec.tags : [];
  return tags.some((t) => String(t).toLowerCase() === "auto-capture");
}

/** 统计某项目当天已写入的自动捕获条数（records 可为数组或 Map/可迭代对象的值）。 */
export function countAutoCaptureToday(records, { pid, now = Date.now() } = {}) {
  const since = autoCaptureDayStart(now);
  let n = 0;
  const list = records && typeof records[Symbol.iterator] === "function" ? records : [];
  for (const rec of list) {
    if (!isAutoCaptureRecord(rec)) continue;
    if (rec.scope !== "project" || String(rec.projectID || "") !== String(pid || "")) continue;
    if (Number(rec.ts) < since) continue;
    n++;
  }
  return n;
}

/** 从 JournalStore 的 map 统计当天自动捕获条数（不刷新、不写入）。 */
export function countAutoCaptureTodayInStore(store, { pid, now = Date.now() } = {}) {
  if (!store || !store.map || typeof store.map.values !== "function") return 0;
  return countAutoCaptureToday(store.map.values(), { pid, now });
}
