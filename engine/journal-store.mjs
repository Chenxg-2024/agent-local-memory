// JournalStore：追加日志 + 周期压缩的跨进程 KV 存储（写 O(1)，读按行增量）
// 文件：<base>.snapshot.json（全量快照）、<base>.journal（逐行操作）、<base>.lock
// 行格式：{"o":"s","k":key,"v":value} 写入；{"o":"r","k":key} 删除
// 安全：写/压缩持锁；读免锁（按已应用行数增量重放），快照变化时重载。
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  openSync,
  closeSync,
  readSync,
  writeSync,
  fsyncSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

const LOCK_TIMEOUT_MS = 25000; // 必须大于过期阈值，否则慢盘 compact 会被误判为锁死
const LOCK_STALE_MS = 15000;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const WINDOW_HARD_CAP = 50000;
const positive = (value, def) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : def;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
};
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** 可选锁参数：<dataDir>/lock.json，缺省或损坏时用内置值。 */
function readLockConfig(basePath) {
  try {
    const raw = readFileSync(dirname(basePath) + "/lock.json", "utf8");
    const j = JSON.parse(raw);
    return { staleMs: Number(j.staleMs) || 0, timeoutMs: Number(j.timeoutMs) || 0 };
  } catch {
    return { staleMs: 0, timeoutMs: 0 };
  }
}

export class JournalStore {
  constructor(basePath, options = {}) {
    this.base = basePath;
    this.snapPath = basePath + ".snapshot.json";
    this.journalPath = basePath + ".journal";
    this.lockPath = basePath + ".lock";
    this.maxJournalBytes =
      typeof options.maxJournalBytes === "number" && options.maxJournalBytes > 0
        ? options.maxJournalBytes
        : MAX_JOURNAL_BYTES;
    // 慢盘 / 杀毒扫描可能让合法持锁超过 15s；可在 <dataDir>/lock.json 按磁盘等级调大。
    // 例：{"staleMs": 30000, "timeoutMs": 60000}（timeout 至少为 stale 的 2 倍）
    const lockCfg = readLockConfig(basePath);
    this.lockStaleMs = positive(options.lockStaleMs, positive(lockCfg.staleMs, LOCK_STALE_MS));
    this.lockTimeoutMs = Math.max(
      this.lockStaleMs * 2,
      positive(options.lockTimeoutMs, positive(lockCfg.timeoutMs, LOCK_TIMEOUT_MS)),
    );
    this.compactFailures = 0;
    this.lastCompactError = "";
    this.lastCompactAt = 0;
    this.staleReplaySkips = 0;
    this.map = new Map();
    this.loaded = false;
    this.snapStamp = { mtimeMs: 0, size: -1 };
    this.journalStamp = { mtimeMs: 0, size: -1 };
    this.appliedLines = 0;
    this.staleJournal = false;
    this.lockHeld = false;
    this.lockNonce = "";
    this.lockTimer = null;
    this.writeChain = Promise.resolve();
  }

  stampOf(p) {
    try {
      const st = statSync(p);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return { mtimeMs: 0, size: -1 };
    }
  }

  loadSnapshot() {
    const st = this.stampOf(this.snapPath);
    const fresh = new Map();
    if (st.size > 0) {
      let raw = null;
      for (let i = 0; i < 5 && raw === null; i++) {
        try {
          raw = readFileSync(this.snapPath, "utf8");
        } catch (err) {
          if (err && err.code === "ENOENT") raw = "";
          else sleepSync(5 + i * 10);
        }
      }
      if (raw === null) throw new Error("读取快照失败: " + this.snapPath);
      if (raw) {
        try {
          const obj = JSON.parse(raw);
          for (const k of Object.keys(obj)) fresh.set(k, obj[k]);
        } catch (err) {
          // 自愈：快照损坏 → 改名留证，按空快照 + 全量重放日志恢复
          const bad = this.snapPath + ".corrupt-" + Date.now();
          try {
            renameSync(this.snapPath, bad);
          } catch {
            // 改名失败也不能阻塞启动
          }
          this.needsRepair = true;
          this.repairNote = "快照损坏，已隔离到 " + bad + "；将从日志重建";
        }
      }
    }
    this.map = fresh;
    this.snapStamp = st;
    this.appliedLines = 0;
    this.staleJournal = false;
    this.journalStamp = { mtimeMs: 0, size: -1 };
  }

  /** 应用一行日志。s/r 是旧格式；a/n/u 是快写格式（追加窗口、计数、幂等记录）。 */
  applyOp(op) {
    if (!op || typeof op.k !== "string") return;
    if (op.o === "s") {
      this.map.set(op.k, op.v);
      return;
    }
    if (op.o === "r") {
      this.map.delete(op.k);
      return;
    }
    if (op.o === "a") {
      const cur = this.map.get(op.k);
      const arr = Array.isArray(cur) ? cur : [];
      if (typeof op.v === "string") {
        if (!arr.includes(op.v)) arr.push(op.v);
      } else {
        arr.push(op.v);
      }
      if (arr.length > WINDOW_HARD_CAP) arr.splice(0, arr.length - WINDOW_HARD_CAP);
      this.map.set(op.k, arr);
      return;
    }
    if (op.o === "n") {
      this.map.set(op.k, (Number(this.map.get(op.k)) || 0) + (Number(op.v) || 0));
      return;
    }
    if (op.o === "u") {
      // 快写：记录已存在则整条跳过（幂等），窗口加入 id、计数 +1。
      if (this.map.has(op.k)) return;
      const rec = op.v;
      if (!rec || typeof rec !== "object") return;
      this.map.set(op.k, rec);
      const isFact = rec.kind === "fact";
      const dom = rec.scope === "global" ? "g" : "p:" + (rec.projectID || "unknown");
      const winKey = (isFact ? "meta:facts:" : "meta:recent:") + dom;
      const countKey = "meta:count:" + dom;
      const cur = this.map.get(winKey);
      const arr = Array.isArray(cur) ? cur : [];
      if (!arr.includes(op.k)) arr.push(op.k);
      if (arr.length > WINDOW_HARD_CAP) arr.splice(0, arr.length - WINDOW_HARD_CAP);
      this.map.set(winKey, arr);
      this.map.set(countKey, (Number(this.map.get(countKey)) || 0) + 1);
    }
  }

  /** 重放日志：只处理新增行（按行数增量）。 */
  replay() {
    const st = this.stampOf(this.journalPath);
    if (st.size === this.journalStamp.size && st.mtimeMs === this.journalStamp.mtimeMs && this.appliedLines > 0) {
      return;
    }
    // compact 先 rename 快照、再清空日志：读到“快照比日志新”说明日志是被替换前的旧内容，
    // 快照已包含这些操作，必须整体跳过（避免 n 等非幂等操作重复计数）。
    if (st.size > 0 && this.snapStamp.mtimeMs > st.mtimeMs) {
      this.staleReplaySkips++;
      this.staleJournal = true;
      this.journalStamp = st;
      this.appliedLines = 0;
      return;
    }
    this.staleJournal = false;
    let raw = "";
    try {
      raw = st.size > 0 ? readFileSync(this.journalPath, "utf8") : "";
    } catch {
      return;
    }
    const lines = raw.split("\n");
    // 末段没有换行 = 半行，不应用（lines.length - 1 同时覆盖有/无末尾换行两种情形）。
    const complete = Math.max(0, lines.length - 1);
    for (let i = this.appliedLines; i < complete; i++) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      let op;
      try {
        op = JSON.parse(line);
      } catch {
        continue; // 崩溃残留坏行
      }
      this.applyOp(op);
    }
    this.appliedLines = complete;
    this.journalStamp = st;
  }

  refresh(force = false) {
    const snap = this.stampOf(this.snapPath);
    const changed =
      force ||
      !this.loaded ||
      snap.mtimeMs !== this.snapStamp.mtimeMs ||
      snap.size !== this.snapStamp.size;
    if (changed) this.loadSnapshot();
    this.replay();
    this.loaded = true;
  }

  /** 读取锁文件里的属主信息（pid / nonce）。坏文件返回 null。 */
  readLockInfo() {
    try {
      const raw = readFileSync(this.lockPath, "utf8").split("\n")[0];
      const info = JSON.parse(raw);
      return info && typeof info === "object" ? info : null;
    } catch {
      return null;
    }
  }

  /** 进程是否还活着：signal 0 不发送信号，只探测。EPERM 说明存在但无权限 → 视为活着。 */
  isLockPidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    if (n === process.pid) return true;
    try {
      process.kill(n, 0);
      return true;
    } catch (err) {
      return !!(err && err.code === "EPERM");
    }
  }

  /** 长事务心跳：每 3s 刷一次 mtime，避免慢盘 compact 被别的进程误判过期。 */
  startHeartbeat() {
    this.stopHeartbeat();
    this.lockTimer = setInterval(() => {
      try {
        if (!this.lockHeld) return this.stopHeartbeat();
        const info = this.readLockInfo();
        if (!info || info.nonce !== this.lockNonce || Number(info.pid) !== process.pid) {
          this.stopHeartbeat();
          return;
        }
        const now = new Date();
        utimesSync(this.lockPath, now, now);
      } catch {
        this.stopHeartbeat();
      }
    }, 3000);
    if (this.lockTimer && typeof this.lockTimer.unref === "function") this.lockTimer.unref();
  }

  stopHeartbeat() {
    if (this.lockTimer) {
      clearInterval(this.lockTimer);
      this.lockTimer = null;
    }
  }

  async acquireLock() {
    if (this.lockHeld) return;
    mkdirSync(dirname(this.base), { recursive: true });
    const started = Date.now();
    let attempt = 0;
    for (;;) {
      try {
        const fd = openSync(this.lockPath, "wx");
        const nonce = randomBytes(8).toString("hex");
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }) + "\n");
        } finally {
          closeSync(fd);
        }
        this.lockNonce = nonce;
        this.lockHeld = true;
        this.startHeartbeat();
        return;
      } catch (err) {
        const code = err && err.code;
        // Windows 在锁文件被并发创建/删除时可能返回 EPERM/EACCES/EBUSY，按争用重试。
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw err;
      }
      // 1.4.4 评审修复（P1-6）：不再只看 mtime。锁属主进程已死 → 立即清理；
      // 属主还活着 → 即使 mtime 老也等它心跳/结束，避免误删别人的锁。
      const info = this.readLockInfo();
      let staleByAge = false;
      try {
        const st = statSync(this.lockPath);
        staleByAge = Date.now() - st.mtimeMs > this.lockStaleMs;
      } catch {
        // 锁刚消失
        continue;
      }
      if (info && Number(info.pid) > 0 && !this.isLockPidAlive(Number(info.pid))) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          // 已被别的进程清理
        }
        continue;
      }
      if (staleByAge && (!info || !(Number(info.pid) > 0))) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          // 已被别的进程清理
        }
        continue;
      }
      if (Date.now() - started > this.lockTimeoutMs) {
        throw new Error("存储锁超时（另一进程长时间持有）：" + this.lockPath);
      }
      await sleep(Math.min(20, 1 + attempt) + Math.floor(Math.random() * 4));
      attempt++;
    }
  }

  releaseLock() {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    this.stopHeartbeat();
    // 1.4.4 评审修复（P1-6）：只删自己持有（nonce 匹配）的锁。
    // 若锁已被别的进程重建，绝不能把别人的锁删掉。
    try {
      const info = this.readLockInfo();
      if (info && this.lockNonce && info.nonce === this.lockNonce) unlinkSync(this.lockPath);
    } catch {
      // 已过期清理或不可读：留给下一次 acquire 按 pid/年龄处理
    }
    this.lockNonce = "";
  }

  /** 判断文件末尾是否为换行（崩溃可能留下半行）；只读最后 1 字节。 */
  endsWithNewline(path) {
    try {
      const st = statSync(path);
      if (!st.size) return true;
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(1);
        readSync(fd, buf, 0, 1, st.size - 1);
        return buf[0] === 10;
      } finally {
        closeSync(fd);
      }
    } catch {
      return true;
    }
  }

  /** 追加操作（持锁方调用）：末尾缺换行（崩溃残留）时先补一个。 */
  appendOps(ops) {
    if (!ops.length) return;
    mkdirSync(dirname(this.journalPath), { recursive: true });
    let prefix = "";
    if (!this.endsWithNewline(this.journalPath)) prefix = "\n";
    const payload = prefix + ops.map((o) => JSON.stringify(o)).join("\n") + "\n";
    appendFileSync(this.journalPath, payload, "utf8");
    this.journalStamp = this.stampOf(this.journalPath);
    this.appliedLines += ops.length;
    this.staleJournal = false;
    // 1.4.4 评审修复：掉电窗口治理。追加不再只靠 OS 缓冲 —— 按 256KB / 2 秒节流
    // 强制刷盘，最坏丢失窗口从「无界」压到 256KB 或 2 秒；flush()/compact() 全量刷。
    this.bytesSinceFsync = (this.bytesSinceFsync || 0) + payload.length;
    this.maybeFsync(false);
  }

  /** 节流 fsync：force=true 立即刷（flush / compact 边界）。失败不阻塞写入路径。 */
  maybeFsync(force) {
    const now = Date.now();
    const due =
      force === true ||
      (this.bytesSinceFsync || 0) >= 262144 ||
      ((this.bytesSinceFsync || 0) > 0 && now - (this.lastFsyncAt || 0) >= 2000);
    if (!due) return;
    try {
      const fd = openSync(this.journalPath, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.lastFsyncAt = now;
      this.bytesSinceFsync = 0;
    } catch {
      // 文件不可打开等异常不致命：下次追加/flush 会再试
    }
  }

  /** 压缩：快照落盘 + 清空日志（持锁）。 */
  compact() {
    mkdirSync(dirname(this.base), { recursive: true });
    const obj = {};
    for (const [k, v] of this.map) obj[k] = v;
    const tmp = this.snapPath + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    writeFileSync(tmp, JSON.stringify(obj), "utf8");
    // 1.4.4 评审修复：rename 前先把快照数据块刷盘；再清空 journal 后同样刷盘。
    // 顺序保证：快照已持久 → journal 才允许清空 —— 掉电不再可能出现
    // 「journal 已清空而快照数据未落盘」的全库丢失窗口。
    try {
      const fd = openSync(tmp, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // 打不开（极老系统）退回旧行为：至少顺序不变
    }
    let lastErr = null;
    for (let i = 0; i < 25; i++) {
      try {
        renameSync(tmp, this.snapPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY" && code !== "ENOENT") break;
        sleepSync(10 + i * 5);
      }
    }
    if (lastErr) throw lastErr;
    writeFileSync(this.journalPath, "", "utf8");
    this.maybeFsync(true);
    this.snapStamp = this.stampOf(this.snapPath);
    this.journalStamp = { mtimeMs: 0, size: -1 };
    this.appliedLines = 0;
    this.staleJournal = false;
    this.lastCompactAt = Date.now();
  }

  /** 压缩失败不再静默：调用方 try/catch 后记数，stats/health 可读。 */
  noteCompactFailure(err) {
    this.compactFailures++;
    this.lastCompactError = String((err && err.message) || err || "").slice(0, 200);
  }

  compactStatus() {
    let bytes = 0;
    try {
      bytes = statSync(this.journalPath).size;
    } catch {
      bytes = 0;
    }
    return {
      journalBytes: bytes,
      maxJournalBytes: this.maxJournalBytes,
      compactFailures: this.compactFailures,
      lastCompactError: this.lastCompactError,
      lastCompactAt: this.lastCompactAt || null,
      lockStaleMs: this.lockStaleMs,
      lockTimeoutMs: this.lockTimeoutMs,
      staleReplaySkips: this.staleReplaySkips,
    };
  }

  /**
   * 自愈修复（锁内）：按条目重建窗口与计数、清理孤儿向量、压缩快照。
   * 触发条件：快照损坏（needsRepair）、计数/窗口漂移、孤儿向量过多。
   */
  async repair(options = {}) {
    const hotWindow = typeof options.hotWindow === "number" ? options.hotWindow : 2000;
    const factMax = typeof options.factMax === "number" ? options.factMax : 1000;
    await this.acquireLock();
    try {
      this.refresh(true);
      const report = {
        records: 0,
        domains: 0,
        orphanVectorsRemoved: 0,
        note: this.repairNote || "",
      };

      const entries = [];
      for (const [k, v] of this.map) {
        if (k.startsWith("mem:") && v && typeof v === "object" && typeof v.id === "string") entries.push(v);
      }
      entries.sort((a, b) => (a.ts || 0) - (b.ts || 0));

      for (const k of [...this.map.keys()]) {
        if (k.startsWith("meta:recent") || k.startsWith("meta:facts") || k.startsWith("meta:count")) {
          this.map.delete(k);
        }
      }

      const windows = new Map();
      for (const rec of entries) {
        const dom = rec.scope === "global" ? "g" : "p:" + (rec.projectID || "unknown");
        if (!windows.has(dom)) windows.set(dom, { frag: [], fact: [] });
        const bucket = windows.get(dom);
        (rec.kind === "fact" ? bucket.fact : bucket.frag).push(rec.id);
      }
      for (const [dom, w] of windows) {
        const frag = w.frag.slice(Math.max(0, w.frag.length - hotWindow));
        const fact = w.fact.slice(Math.max(0, w.fact.length - factMax));
        this.map.set("meta:recent:" + dom, frag);
        this.map.set("meta:facts:" + dom, fact);
        this.map.set("meta:count:" + dom, frag.length + fact.length);
        report.domains++;
      }

      for (const k of [...this.map.keys()]) {
        if (k.startsWith("vec:") && k !== "vec:meta") {
          const id = k.slice(4);
          if (!this.map.has(id)) {
            this.map.delete(k);
            report.orphanVectorsRemoved++;
          }
        }
      }

      report.records = entries.length;
      this.compact();
      this.needsRepair = false;
      this.repairNote = "";
      return report;
    } finally {
      this.releaseLock();
    }
  }

  /** 串行化本进程内的所有写事务（跨进程仍靠文件锁）。 */
  enqueueWrite(fn) {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async transaction(fn) {
    return this.enqueueWrite(async () => {
      await this.acquireLock();
      try {
        // 增量刷新：快照变了自动重载，否则只补日志尾部
        this.refresh(false);
        const ops = [];
        const tx = {
          get: (k) => clone(this.map.get(k)),
          has: (k) => this.map.has(k),
          set: (k, v) => {
            const val = clone(v);
            this.map.set(k, val);
            ops.push({ o: "s", k: k, v: val });
          },
          remove: (k) => {
            if (this.map.has(k)) {
              this.map.delete(k);
              ops.push({ o: "r", k: k });
            }
          },
          size: () => this.map.size,
        };
        const result = await fn(tx);
        if (ops.length) {
          this.appendOps(ops);
          try {
            if (this.journalStamp.size > this.maxJournalBytes) this.compact();
          } catch (err) {
            // 压缩失败不影响本次提交，但要留痕，避免日志无限膨胀无人知晓。
            this.noteCompactFailure(err);
          }
        }
        return result;
      } finally {
        this.releaseLock();
      }
    });
  }

  /**
   * 快写：只拿锁追加日志，不装载快照、不刷新全量 map。
   * 用于 hook / CLI 的高频自动写入；读进程重放 a/n/u 操作即可看到结果。
   */
  async fastAppend(ops) {
    if (!Array.isArray(ops) || !ops.length) return { appended: 0, needsCompact: false, bytes: 0 };
    return this.enqueueWrite(async () => {
      await this.acquireLock();
      try {
        // 已加载的进程仍要先补日志尾部，保证 appliedLines/窗口计数正确。
        if (this.loaded) this.refresh(false);
        this.appendOps(ops);
        if (this.loaded) {
          for (const op of ops) this.applyOp(op);
        }
        const size = this.journalStamp.size;
        if (this.loaded && size > this.maxJournalBytes) {
          try {
            this.compact();
          } catch (err) {
            // 压缩失败不影响本次提交，但要留痕。
            this.noteCompactFailure(err);
          }
        }
        return { appended: ops.length, needsCompact: size > this.maxJournalBytes, bytes: size };
      } finally {
        this.releaseLock();
      }
    });
  }

  async get(k) {
    this.refresh(false);
    return clone(this.map.get(k));
  }

  async set(k, v) {
    await this.transaction((tx) => tx.set(k, v));
    return true;
  }

  async remove(k) {
    return this.transaction((tx) => tx.remove(k));
  }

  async scan({ prefix, after, limit } = {}) {
    this.refresh(false);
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
    this.refresh(false);
    return this.map.size;
  }

  flush() {
    this.maybeFsync(true); // 1.4.4：进程退出/手动 flush 前把 journal 刷盘
    this.refresh(false);
  }
}

export const JOURNAL_MAX_BYTES = MAX_JOURNAL_BYTES;
export const journalPaths = (basePath) => ({
  snapshot: basePath + ".snapshot.json",
  journal: basePath + ".journal",
  lock: basePath + ".lock",
});