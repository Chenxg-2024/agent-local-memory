// 文件存储适配器 v2：跨进程安全
// - 写：独占锁（lock 文件 + 过期抢占）→ 锁内重读磁盘 → 应用变更 → 原子 rename 提交
// - 读：按 mtime+size 检测外部写入，变化则重载
// - 无防抖：多进程场景下防抖 = 丢写
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  renameSync,
  statSync,
  unlinkSync,
  openSync,
  closeSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

const LOCK_TIMEOUT_MS = 8000;
const LOCK_STALE_MS = 15000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 同步小睡（Windows rename/read 被占用时的重试用）。 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 不支持就忙等
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export class JsonFileStore {
  constructor(filePath) {
    this.path = filePath;
    this.lockPath = filePath + ".lock";
    this.map = new Map();
    this.loaded = false;
    this.stamp = { mtimeMs: 0, size: -1 };
    this.lockHeld = false;
  }

  readStamp() {
    try {
      const st = statSync(this.path);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return { mtimeMs: 0, size: -1 };
    }
  }

  /** 从磁盘加载（force=true 必读；否则仅当文件变化时重载）。 */
  load(force = false) {
    const st = this.readStamp();
    const unchanged =
      this.loaded && st.mtimeMs === this.stamp.mtimeMs && st.size === this.stamp.size;
    if (!force && unchanged) return;
    let raw = "";
    let ok = false;
    let lastErr = null;
    for (let i = 0; i < 5; i++) {
      try {
        raw = st.size > 0 ? readFileSync(this.path, "utf8") : "";
        ok = true;
        break;
      } catch (err) {
        lastErr = err;
        if (err && err.code === "ENOENT") {
          ok = true;
          raw = "";
          break;
        }
        sleepSync(5 + i * 10);
      }
    }
    if (!ok) {
      // 读不到：事务内必须报错（避免拿旧内存态覆盖别人刚写的盘）
      if (force) throw lastErr || new Error("读取存储失败: " + this.path);
      return;
    }
    const fresh = new Map();
    if (raw) {
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch (err) {
        // 文件损坏：保留旧内存态；事务内直接报错，绝不覆盖
        if (force) throw new Error("数据文件损坏: " + this.path);
        return;
      }
      for (const k of Object.keys(obj)) fresh.set(k, obj[k]);
    }
    this.map = fresh;
    this.loaded = true;
    this.stamp = st;
  }

  /** 原子写：临时文件（唯一名）→ rename（Windows 占用时重试）。 */
  async persistAtomic() {
    mkdirSync(dirname(this.path), { recursive: true });
    const obj = {};
    for (const [k, v] of this.map) obj[k] = v;
    const tmp = this.path + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    writeFileSync(tmp, JSON.stringify(obj), "utf8");
    let lastErr = null;
    for (let i = 0; i < 25; i++) {
      try {
        renameSync(tmp, this.path);
        this.stamp = this.readStamp();
        return;
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY" && code !== "ENOENT") break;
        await sleep(10 + i * 5);
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件留给下次覆盖
    }
    throw lastErr || new Error("写入存储失败: " + this.path);
  }

  async acquireLock() {
    if (this.lockHeld) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const started = Date.now();
    for (;;) {
      try {
        const fd = openSync(this.lockPath, "wx");
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + "\n");
        } finally {
          closeSync(fd);
        }
        this.lockHeld = true;
        return;
      } catch (err) {
        if (err && err.code !== "EEXIST") throw err;
      }
      // 过期锁抢占（持有者崩溃/被杀）
      try {
        const st = statSync(this.lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(this.lockPath);
          } catch {
            // 别人刚删掉/正在抢
          }
          continue;
        }
      } catch {
        // 锁文件刚消失，直接重试
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error("存储锁超时（另一进程长时间持有锁）：" + this.lockPath);
      }
      await sleep(10 + Math.floor(Math.random() * 25));
    }
  }

  releaseLock() {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    try {
      unlinkSync(this.lockPath);
    } catch {
      // 已被过期清理
    }
  }

  /**
   * 事务：锁内重读 → 应用变更 → 原子提交。
   * fn 收到 { get/set/remove }，全部操作落在锁内的最新快照上。
   */
  async transaction(fn) {
    await this.acquireLock();
    try {
      this.load(true);
      const tx = {
        get: (k) => clone(this.map.get(k)),
        has: (k) => this.map.has(k),
        set: (k, v) => {
          this.map.set(k, clone(v));
        },
        remove: (k) => {
          this.map.delete(k);
        },
        size: () => this.map.size,
      };
      const result = await fn(tx);
      await this.persistAtomic();
      return result;
    } finally {
      this.releaseLock();
    }
  }

  async get(k) {
    this.load(false);
    const v = this.map.get(k);
    return clone(v);
  }

  async set(k, v) {
    return this.transaction((tx) => {
      tx.set(k, v);
    });
  }

  async remove(k) {
    return this.transaction((tx) => {
      tx.remove(k);
    });
  }

  async scan({ prefix, after, limit } = {}) {
    this.load(false);
    const keys = [...this.map.keys()]
      .filter((k) => !prefix || k.startsWith(prefix))
      .sort();
    let start = 0;
    if (after) {
      const idx = keys.indexOf(after);
      start = idx >= 0 ? idx + 1 : 0;
    }
    const n = typeof limit === "number" && limit > 0 ? limit : 100;
    const slice = keys.slice(start, start + n);
    const entries = slice.map((k) => ({ key: k, value: clone(this.map.get(k)) }));
    const last = slice[slice.length - 1];
    const hasMore = last !== undefined && keys.indexOf(last) + 1 < keys.length;
    return hasMore ? { entries, next: last } : { entries };
  }

  count() {
    this.load(false);
    return this.map.size;
  }

  /** 兼容旧接口：事务提交是同步落盘的，这里只需重载最新状态。 */
  flush() {
    this.load(false);
  }
}