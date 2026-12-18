// 1.5.6 A2：临时目录/日志清理策略（纯函数，无 IO 副作用）。
// A1 已提供 owner 校验与孤儿识别；A2 补配置边界、TTL、后代 mtime、批量安全阀、日志清理计划。
import { readFileSync, lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** 统一根下的临时目录命名：<purpose>-<pid>-<32位hex>。 */
export const TEMP_DIR_RE = /^[a-z0-9._-]+-\d+-[0-9a-f]{32}$/i;

export const SWEEP_DEFAULTS = Object.freeze({
  tmpTtlHours: 24,
  transferTtlHours: 6,
  trashDays: 3,
  trashMaxDays: 7,
  logMaxMB: 50,
  logRotateMB: 10,
  gateDays: 30,
  logDays: 30,
  mcpArchiveDays: 30,
  projectTmpDays: 7,
  sandboxKeep: 5,
  sandboxFailKeep: 3,
  maxFastFiles: 2000,
  maxDeepFiles: 20000,
  bulkFiles: 500,
  bulkBytes: 200 * 1024 * 1024,
});

/** 允许用户配置的键；其余为内部常量，不可配。 */
export const CONFIG_KEYS = Object.freeze([
  "tmpTtlHours",
  "transferTtlHours",
  "trashDays",
  "logMaxMB",
  "logRotateMB",
  "gateDays",
  "logDays",
  "mcpArchiveDays",
  "projectTmpDays",
]);

export function readOwner(dir) {
  try {
    const owner = JSON.parse(readFileSync(join(dir, ".alm-owner.json"), "utf8"));
    return owner && typeof owner === "object" ? owner : null;
  } catch {
    return null;
  }
}

function isoUsable(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function hasValidOwner(dir) {
  const owner = readOwner(dir);
  return !!(
    owner &&
    owner.v === 1 &&
    owner.owner === "alm" &&
    Number(owner.pid) > 0 &&
    isoUsable(owner.createdAt) &&
    isoUsable(owner.heartbeatAt) &&
    isoUsable(owner.procStartedAt) &&
    Number(owner.ttlMs) > 0
  );
}

/**
 * 孤儿临时目录：命名匹配统一根规则、位于 tmpRoot/<host>/ 下、非符号链接、owner 缺失/损坏。
 * A3 清理器对超 TTL 孤儿做受限回收（只删普通文件/目录，不跟随链接）。
 */
export function isOrphanTempDir(dir, tmpRoot) {
  if (!tmpRoot) throw new Error("isOrphanTempDir 需要 tmpRoot");
  if (!TEMP_DIR_RE.test(basename(dir))) return false;
  const hostDir = resolve(tmpRoot).toLowerCase();
  if (resolve(dirname(dirname(dir))).toLowerCase() !== hostDir) return false;
  try {
    if (lstatSync(dir).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return !hasValidOwner(dir);
}

/** 配置边界：trash 1–7 天；日志 10–500MB；全部取整数；未知键报错。越界拒绝。 */
export function normalizeConfig(input = {}) {
  const config = { ...SWEEP_DEFAULTS };
  const errors = [];
  const known = new Set(CONFIG_KEYS);  for (const key of Object.keys(input || {})) {
    if (!known.has(key)) errors.push("未知配置项: " + key);
  }
  const take = (key, min, max) => {
    if (!(key in (input || {}))) return;
    if (typeof input[key] !== "number") {
      errors.push(`${key} 必须是 ${min}–${max} 的整数`);
      return;
    }
    const n = input[key];
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
      errors.push(`${key} 必须是 ${min}–${max} 的整数`);
      return;
    }
    config[key] = n;
  };
  take("tmpTtlHours", 1, 168);
  take("transferTtlHours", 1, 168);
  take("trashDays", 1, 7);
  take("logMaxMB", 10, 500);
  take("logRotateMB", 1, 100);
  take("gateDays", 1, 365);
  take("logDays", 1, 365);
  take("mcpArchiveDays", 1, 365);
  take("projectTmpDays", 1, 30);
  if (errors.length) return { ok: false, config: { ...SWEEP_DEFAULTS }, errors };
  return { ok: true, config, errors };
}

/** owner 是否过期：7×TTL 硬上限优先；heartbeat 优先（坏/未来回退 createdAt）；pid 存活顺延。 */
export function ownerExpired(owner, { now = Date.now(), pidAlive = false } = {}) {
  if (!owner || typeof owner !== "object") return true;
  const ttl = Number(owner.ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) return true;
  const created = Date.parse(owner.createdAt);
  if (Number.isFinite(created) && now - created > 7 * ttl) return true;
  let last = Date.parse(owner.heartbeatAt);
  if (!Number.isFinite(last) || last > now + 120000) last = created;
  if (!Number.isFinite(last)) return true;
  if (now - last <= ttl) return false;
  if (pidAlive) return false;
  return true;
}

/** 目录内全部后代文件的最新 mtime（不跟随链接）；空目录 null；读取失败计入 errors，A3 遇 errors>0 跳过。 */
export function latestMtimeMs(dir, { maxFiles = 2000 } = {}) {
  let max = null;
  let count = 0;
  let truncated = false;
  let errors = 0;
  const walk = (d) => {
    let entries = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      errors++;
      return;
    }
    for (const e of entries) {
      if (count >= maxFiles) {
        truncated = true;
        return;
      }
      count++;
      const p = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile()) {
        try {
          const mtime = lstatSync(p).mtimeMs;
          max = max === null ? mtime : Math.max(max, mtime);
        } catch {
          errors++;
        }
      }
    }
  };
  walk(dir);
  return { maxMtimeMs: max, count, truncated, errors };
}

/** 单轮删除安全阀：超 500 文件或 200MB 降级 dry-run；非法/负数 fail-closed。 */
export function shouldBulkDryRun({ files = 0, bytes = 0 } = {}) {
  const f = Number(files);
  const b = Number(bytes);
  if (!Number.isFinite(f) || !Number.isFinite(b) || f < 0 || b < 0) return true;
  return f > SWEEP_DEFAULTS.bulkFiles || b > SWEEP_DEFAULTS.bulkBytes;
}

/** Q4 历史遗留白名单前缀（系统 temp 顶层）。 */
export function isLegacyWhitelist(name) {
  return /^(alm-|amb-|\.alm-export-|\.alm-import-)/.test(String(name || ""));
}

/**
 * 审计日志判定（fail-safe）：只要文件名以审计基名开头就豁免“从最旧删”，
 * 不依赖轮转后缀形态；宁过豁免，不误删审计归档。
 */
export function isAuditLog(name) {
  const s = String(name || "");
  return /^(audit\.log|cleanup\.jsonl|skill\.jsonl|p0-write\.jsonl)/i.test(s) || /^(cleanup|skill|p0-write)\.\d+\.jsonl/i.test(s);
}

/** 统一轮转命名（A5 必须使用）：<原名>.<序号>；序号从 1 开始。 */
export function rotateLogName(name, index) {
  const n = Math.max(1, Math.floor(Number(index) || 1));
  return String(name || "") + "." + n;
}

/**
 * 日志清理计划：总量超 maxMB 时从最旧的非审计文件删到 80%；审计文件豁免。
 * - 审计文件本身已超限（删光非审计也无收益）时直接 warn，不做无效删除。
 * - mtime 无效的文件按“最新”处理，不优先删。
 * files: [{ name, size, mtimeMs, audit? }]
 */
export function planLogCleanup(files, { maxMB = SWEEP_DEFAULTS.logMaxMB } = {}) {
  const raw = Number(maxMB);
  const m = Number.isInteger(raw) && raw >= 10 && raw <= 500 ? raw : SWEEP_DEFAULTS.logMaxMB;
  const limit = m * 1024 * 1024;
  const list = (Array.isArray(files) ? files : []).map((f) => {
    const mtime = Number(f.mtimeMs);
    return {
      name: String(f.name || ""),
      size: Math.max(0, Number(f.size) || 0),
      mtimeMs: Number.isFinite(mtime) ? mtime : Number.POSITIVE_INFINITY,
      audit: f.audit === true || isAuditLog(f.name),
    };
  });
  const total = list.reduce((s, f) => s + f.size, 0);
  if (total <= limit) return { delete: [], bytes: 0, total, remaining: total, limit, warn: false };
  const auditBytes = list.filter((f) => f.audit).reduce((s, f) => s + f.size, 0);
  const normalBytes = total - auditBytes;
  const lowerBound = total - normalBytes;
  if (lowerBound > limit) {
    return { delete: [], bytes: 0, total, remaining: total, limit, warn: true };
  }
  const target = Math.max(Math.floor(limit * 0.8), lowerBound);
  const normal = list.filter((f) => !f.audit).sort((a, b) => a.mtimeMs - b.mtimeMs);
  const removed = [];
  let remaining = total;
  for (const f of normal) {
    if (remaining <= target) break;
    removed.push(f.name);
    remaining -= f.size;
  }
  return {
    delete: removed,
    bytes: total - remaining,
    total,
    remaining,
    limit,
    warn: remaining > limit,
  };
}
