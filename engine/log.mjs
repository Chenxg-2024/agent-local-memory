// 单文件日志：<数据目录>/logs/engine/agent-memory.log
// - 追加写，不按次分文件
// - 跨进程用 .lock 文件互斥（安装器 PS 版本用同名锁，格式一致）
// - 超过 10MB 轮转为 agent-memory.log.1（只留 1 份）
import { mkdirSync, openSync, closeSync, unlinkSync, appendFileSync, statSync, copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { resolveDataDir } from "./paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 惰性解析，避免模块加载时冻结沙箱目录。 */
export function defaultLogDir() {
  return join(resolveDataDir(), "logs", "engine");
}
export const DEFAULT_LOG_DIR = defaultLogDir();
export const LOG_NAME = "agent-memory.log";
const MAX_BYTES = 10 * 1024 * 1024;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export function newRunId(prefix = "run") {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const stamp =
    d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return prefix + "-" + stamp + "-" + randomBytes(3).toString("hex");
}

function stampOf(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" +
    p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + "." +
    String(d.getMilliseconds()).padStart(3, "0") + sign + p(Math.floor(abs / 60)) + ":" + p(abs % 60)
  );
}

function clean(value, max = 500) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/[\r\n]+/g, " / ")
    .replace(/\|/g, "/")
    .slice(0, max);
}

/** 一行日志：time | level | category | run | host | pid | action | detail | extra */
export function formatLine({ level, category, run, host, action, detail, extra }) {
  const parts = [
    stampOf(),
    String(level || "INFO").toUpperCase(),
    clean(category, 40) || "-",
    clean(run, 60) || "-",
    clean(host, 40) || "-",
    String(process.pid),
    clean(action, 60) || "-",
    clean(detail, 800) || "-",
    clean(extra, 1200) || "-",
  ];
  return parts.join(" | ");
}

function acquire(lockPath, tries = 400, waitMs = 10) {
  for (let i = 0; i < tries; i++) {
    try {
      const fd = openSync(lockPath, "wx");
      closeSync(fd);
      return true;
    } catch {
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 10000) {
          try {
            unlinkSync(lockPath);
          } catch {}
          continue;
        }
      } catch {}
      sleepSync(waitMs);
    }
  }
  return false;
}

/**
 * 追加一行日志。返回写入的整行；失败时返回 null（不抛，避免影响主流程）。
 * opts: { logDir?, file?, category?, run?, host?, level?, action?, detail?, extra? }
 */
export function log(opts = {}) {
  try {
    const dir = opts.logDir || defaultLogDir();
    const file = opts.file || join(dir, LOG_NAME);
    const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_BYTES;
    mkdirSync(dir, { recursive: true });
    const line = formatLine(opts);
    const lockPath = file + ".lock";
    const locked = acquire(lockPath);
    try {
      try {
        if (existsSync(file) && statSync(file).size > maxBytes) {
          copyFileSync(file, file + ".1");
          unlinkSync(file);
        }
      } catch {}
      appendFileSync(file, line + "\r\n", "utf8");
    } finally {
      if (locked) {
        try {
          unlinkSync(lockPath);
        } catch {}
      }
    }
    return line;
  } catch {
    return null;
  }
}

/** 便捷：一次性写多行（同一把锁内），用于摘要。 */
export function logMany(entries, base = {}) {
  const out = [];
  for (const e of entries) out.push(log({ ...base, ...e }));
  return out.filter(Boolean);
}