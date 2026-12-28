// 1.4.7 分片存储：records/{g|p_|s_}/YYYY-MM.jsonl + facts + state + 删除标记
// 兼容旧 JournalStore 的异步 API：transaction/get/set/remove/scan/count/compact/repair。
// 启动不解析旧 state.json 里的向量大对象（18MB+），必要时从分片重建窗口。
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  copyFileSync,
  mkdirSync,
  existsSync,
  statSync,
  renameSync,
  unlinkSync,
  rmdirSync,
  rmSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  readdirSync,
} from "node:fs";
import { join, dirname, basename } from "node:path";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { isIronRule } from "./iron-rule.mjs";
import { isToolLogRecord } from "./tool-log-policy.mjs";

const FORMAT = 2;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const HOT_WINDOW = 5000;
const FACT_WINDOW = 2000;
// 1.4.7 整改（评审升级报告 2026-12-03）：窗口是可重建数据，只有 recent/facts/count 允许被
// rebuildWindows 删除；meta:projects / meta:opts / meta:rule:conflicts 等属用户数据，必须保留。
const WINDOW_PREFIXES = ["meta:recent", "meta:facts", "meta:count"];
function isWindowKey(k) {
  return WINDOW_PREFIXES.some((p) => k === p || k.startsWith(p + ":"));
}
const LOCK_STALE_MS = 30000;
const LOCK_TIMEOUT_MS = 60000;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
// 单条 WAL op 上限：超过只降级审计，不影响 records/state 落盘。
const MAX_WAL_OP_BYTES = 256 * 1024;
const ENTRY_PREFIX = "mem:";
const VEC_PREFIX = "vec:";

const positive = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeId = (v) => String(v || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96) || "unknown";
const monthOf = (ts) => new Date(Number(ts) || Date.now()).toISOString().slice(0, 7);
const dayOf = () => new Date().toISOString().slice(0, 10);

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + randomBytes(3).toString("hex");
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, JSON.stringify(value), "utf8");
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function fsyncFile(file) {
  const fd = openSync(file, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function tsTag() {
  return new Date().toISOString().replace(/[-:.]/g, "").replace("T", "-").replace("Z", "");
}

function dirSize(dir) {
  let n = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      try {
        n += e.isDirectory() ? dirSize(p) : statSync(p).size;
      } catch {}
    }
  } catch {}
  return n;
}

function stampOf(file) {
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { mtimeMs: 0, size: -1 };
  }
}

function shardOf(rec) {
  const ts = Number(rec && rec.ts) || Date.now();
  const isFact = rec && rec.kind === "fact";
  const scope = rec && rec.scope;
  if (scope === "global") return isFact ? "facts/g.jsonl" : `records/g/${monthOf(ts)}.jsonl`;
  if (scope === "session") {
    const sid = safeId(rec.sessionID);
    return isFact ? `facts/s_${sid}.jsonl` : `records/s_${sid}/${monthOf(ts)}.jsonl`;
  }
  const pid = safeId(rec && rec.projectID);
  return isFact ? `facts/p_${pid}.jsonl` : `records/p_${pid}/${monthOf(ts)}.jsonl`;
}

function windowKeys(rec) {
  const scope = rec && rec.scope;
  const isFact = rec && rec.kind === "fact";
  const domain =
    scope === "global"
      ? "g"
      : scope === "session"
        ? "s:" + safeId(rec.sessionID)
        : "p:" + safeId(rec.projectID);
  return {
    window: (isFact ? "meta:facts:" : "meta:recent:") + domain,
    count: "meta:count:" + domain,
  };
}

export class JournalStore {
  constructor(basePath, options = {}) {
    this.base = String(basePath);
    this.dir = this.base + ".shard";
    this.metaPath = join(this.dir, "meta.json");
    this.statePath = join(this.dir, "state.json");
    this.deletedPath = join(this.dir, "tombstones.jsonl");
    this.walDir = join(this.dir, "wal");
    this.lockPath = join(this.dir, "locks", "writer.lock");
    this.vectorPath = join(this.dir, "vectors", "vectors.jsonl");
    this.lockStaleMs = positive(options.lockStaleMs, LOCK_STALE_MS);
    this.lockTimeoutMs = Math.max(this.lockStaleMs * 2, positive(options.lockTimeoutMs, LOCK_TIMEOUT_MS));
    this.maxJournalBytes = positive(options.maxJournalBytes, MAX_JOURNAL_BYTES);
    this.map = new Map();
    this.vec = new Map();
    this.meta = null;
    this.loaded = false;
    this.loading = null;
    this.writeChain = Promise.resolve();
    this.txStore = new AsyncLocalStorage();
    this.currentTx = null;
    this.stateStamp = { mtimeMs: 0, size: -1 };
    this.compactFailures = 0;
    this.lastCompactError = "";
    this.lastCompactAt = 0;
    this.oversizeOps = 0;
    this.staleReplaySkips = 0;
    this._needsRepair = false;
    this._skipState = false;
  }

  get needsRepair() {
    return this._needsRepair;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    this.loadSync();
  }

  loadSync() {
    mkdirSync(this.walDir, { recursive: true });
    mkdirSync(dirname(this.lockPath), { recursive: true });
    mkdirSync(dirname(this.vectorPath), { recursive: true });
    this.meta = readJson(this.metaPath) || { format: FORMAT, at: Date.now(), shards: [] };
    if (!Array.isArray(this.meta.shards)) this.meta.shards = [];
    this.meta.format = FORMAT;
    const wm = this.meta.wal && typeof this.meta.wal === "object" ? this.meta.wal : {};
    this.oversizeOps = Number(wm.oversizeOps) || 0;
    this.compactFailures = Number(wm.compactFailures) || 0;
    this.lastCompactError = String(wm.lastCompactError || "");
    this.stateStamp = stampOf(this.statePath);

    // 旧 state.json 可能含 18MB 向量；超过阈值时跳过，改从分片重建窗口。
    let state = null;
    try {
      const st = statSync(this.statePath);
      if (st.size > 0 && st.size <= MAX_STATE_BYTES) state = readJson(this.statePath);
      else if (st.size > MAX_STATE_BYTES) this._skipState = true;
    } catch {}
    if (state && typeof state === "object") {
      for (const k of Object.keys(state)) {
        if (k.startsWith(VEC_PREFIX)) continue;
        this.map.set(k, state[k]);
      }
    }

    this.loadVectors();
    const deleted = this.loadDeleted();
    // 1.4.8：保留已删集合，供 commit 判断「复活事件」，避免每次写入都追加一条影子记录。
    this.deletedSet = deleted;
    this.loadShards(deleted);
    // 1.4.8：窗口此前只随新写入增量维护，历史分片可能进不了检索池（实测 2645 条只剩 28 条可检索）。
    // 载入后只要窗口条目明显少于实际记录，就按分片重建窗口。
    if (this._skipState || this.windowsIncomplete()) this.rebuildWindows();
    // 1.4.7 四轮（评审 P0-1）：旧库（snapshot+journal）改为「永久合并、只补缺」——
    // 旧实现以「分片是否为空」为开关，安装后任意一次写入（如后台蒸馏）就让旧记忆永久不可见。
    // 合并规则：只填分片里没有的 id、跳过墓碑、不覆盖分片中的新版本。
    this.loadLegacySnapshot(deleted);
    this.rebuildRules();
    // 1.5.11 P3#4：wal-before 默认保留 7 天，启动时清理过期目录。
    try { this.cleanupBeforeDirs(7); } catch {}
    this.loaded = true;
    this.meta.at = Date.now();
  }

  rebuildRules() {
    const rules = [];
    for (const [k, rec] of this.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !rec || typeof rec !== "object") continue;
      if (rec.scope === "session" || rec.disabled === true) continue;
      // 1.4.7 四轮（评审 P1-5）：与引擎/插件同一判定口径 —— 旧格式仅带 iron 标签的铁律
      // 也必须进 meta:rules，否则 P0 注入层读不到、语言铁律等永不生效。
      if (!isIronRule(rec)) continue;
      rules.push(rec);
    }
    rules.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    const ids = rules.slice(0, 200).map((r) => r.id);
    if (ids.length) this.map.set("meta:rules", ids);
  }

  refresh(force = false) {
    if (!force) {
      const st = stampOf(this.statePath);
      if (st.mtimeMs === this.stateStamp.mtimeMs && st.size === this.stateStamp.size) return;
    }
    this.loaded = false;
    this.map.clear();
    this.vec.clear();
    this._skipState = false;
    this.loadSync();
  }

  async maybeRefresh() {
    if (!this.loaded) return;
    const st = stampOf(this.statePath);
    if (st.mtimeMs === this.stateStamp.mtimeMs && st.size === this.stateStamp.size) return;
    this.loaded = false;
    this.map.clear();
    this.vec.clear();
    this._skipState = false;
    await this.ensureLoaded();
  }

  recordCount() {
    let n = 0;
    for (const [k, v] of this.map) if (k.startsWith(ENTRY_PREFIX) && !isToolLogRecord(v)) n++;
    return n;
  }

  loadVectors() {
    try {
      const raw = readFileSync(this.vectorPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && typeof rec.k === "string" && rec.k.startsWith(VEC_PREFIX)) {
            // 删除行（commit 的 r 标记，或旧格式里没有 v 的行）是「删除」不是「复活」：
            // 旧写法把 remove 写成 {k}（JSON.stringify 丢掉 undefined 的 v），载入时被
            // vec.set(k, undefined) 复活 → 向量删不掉、has 永真、backfill 永不收敛、stats 虚高。
            if (rec.r === 1 || rec.v === undefined || rec.v === null) this.vec.delete(rec.k);
            else this.vec.set(rec.k, rec.v);
          }
        } catch {}
      }
    } catch {}
  }

  loadDeleted() {
    const set = new Set();
    try {
      const raw = readFileSync(this.deletedPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (!rec || typeof rec.id !== "string") continue;
          if (rec.op === "s") set.delete(rec.id);
          else set.add(rec.id);
        } catch {}
      }
    } catch {}
    return set;
  }

  shardFiles() {
    const out = new Set(this.meta.shards || []);
    for (const root of ["records", "facts"]) {
      const base = join(this.dir, root);
      const walk = (d) => {
        let items = [];
        try {
          items = readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const it of items) {
          const p = join(d, it.name);
          if (it.isDirectory()) walk(p);
          else if (it.name.endsWith(".jsonl")) out.add(p.slice(this.dir.length + 1).replace(/\\/g, "/"));
        }
      };
      walk(base);
    }
    return [...out];
  }

  loadShards(deleted) {
    const files = this.shardFiles();
    const shards = [];
    for (const rel of files) {
      const file = join(this.dir, rel);
      let raw = "";
      try {
        raw = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      let used = false;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && typeof rec.id === "string" && rec.id.startsWith(ENTRY_PREFIX)) {
            if (!deleted.has(rec.id)) {
              const prev = this.map.get(rec.id);
              const nextAt = Number(rec.updatedAt) || Number(rec.ts) || 0;
              const prevAt = prev ? Number(prev.updatedAt) || Number(prev.ts) || 0 : -1;
              if (!prev || nextAt >= prevAt) this.map.set(rec.id, rec);
            }
            used = true;
          }
        } catch {
          // 半行损坏只跳过该行
        }
      }
      if (used) shards.push(rel);
    }
    this.meta.shards = [...new Set(shards)];
  }

  loadLegacySnapshot(deleted) {
    const snap = this.base + ".snapshot.json";
    const journal = this.base + ".journal";
    if (!existsSync(snap) && !existsSync(journal)) return;
    const tomb = deleted instanceof Set ? deleted : new Set();
    const legacyKeys = new Set();
    let touched = false;
    const put = (k, v) => {
      if (typeof k !== "string" || !k.startsWith(ENTRY_PREFIX)) return;
      if (tomb.has(k) || this.map.has(k)) return; // 不复活墓碑条目、不覆盖分片中的新版本
      this.map.set(k, v);
      legacyKeys.add(k);
      touched = true;
    };
    // 旧库的项目目录登记只补缺（评审升级报告：旧快照里 7 条 path 登记必须能回来）。
    const mergeLegacyProjects = (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const removedRaw = this.map.get("meta:projects:removed");
      const removed = new Set(Array.isArray(removedRaw) ? removedRaw.filter((x) => typeof x === "string") : []);
      const curRaw = this.map.get("meta:projects");
      const cur = curRaw && typeof curRaw === "object" && !Array.isArray(curRaw) ? { ...curRaw } : {};
      let added = false;
      for (const [pid, info] of Object.entries(raw)) {
        if (removed.has(pid)) continue;
        if (!cur[pid] && info && typeof info === "object") {
          cur[pid] = info;
          added = true;
        }
      }
      if (added) {
        this.map.set("meta:projects", cur);
        touched = true;
      }
    };
    try {
      const obj = readJson(snap);
      if (obj && typeof obj === "object") {
        for (const k of Object.keys(obj)) put(k, obj[k]);
        mergeLegacyProjects(obj["meta:projects"]);
      }
    } catch {}
    try {
      const raw = readFileSync(journal, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const op = JSON.parse(line);
          if (!op || typeof op.k !== "string") continue;
          if (op.k === "meta:projects") {
            if ((op.o === "s" || op.o === "u") && op.v) mergeLegacyProjects(op.v);
            continue;
          }
          if (op.o === "r") {
            // 旧库删除行只作用于本次从旧库补进来的条目，不得删掉分片里已存在的记录
            if (legacyKeys.has(op.k)) {
              this.map.delete(op.k);
              legacyKeys.delete(op.k);
              touched = true;
            }
            continue;
          }
          if (op.o === "s" || op.o === "u") put(op.k, op.v);
        } catch {}
      }
    } catch {}
    if (touched) this.rebuildWindows();
  }

  /**
   * 1.4.8：窗口完整性检查。按窗口域逐个比对——只看总和会被其他项目占满，
   * 掩盖「当前项目窗口只有 4 条、实际记录 2414 条」的缺失。
   */
  windowsIncomplete() {
    const need = new Map();
    const have = new Map();
    const recentPrefix = "meta" + ":recent" + ":";
    const factsPrefix = "meta" + ":facts" + ":";
    for (const [k, v] of this.map) {
      if (k.startsWith(ENTRY_PREFIX)) {
        if (!v || typeof v !== "object" || v.disabled === true) continue;
        if (isToolLogRecord(v)) continue; // 1.6.0 F1：tool-log 不进普通 recent/count 窗口
        const { window } = windowKeys(v);
        need.set(window, (need.get(window) || 0) + 1);
        continue;
      }
      if (k.startsWith(recentPrefix) || k.startsWith(factsPrefix)) {
        have.set(k, Array.isArray(v) ? v.length : 0);
      }
    }
    for (const [win, n] of need) {
      const cap = Math.min(n, win.startsWith(factsPrefix) ? FACT_WINDOW : HOT_WINDOW);
      if ((have.get(win) || 0) < cap) return true;
    }
    return false;
  }

  rebuildWindows() {
    for (const k of [...this.map.keys()]) {
      if (k.startsWith(ENTRY_PREFIX) || k.startsWith(VEC_PREFIX)) continue;
      // 只删可重建窗口与铁律索引；用户数据（meta:projects/opts/rule:conflicts 等）一律保留。
      if (isWindowKey(k) || k === "meta:rules") this.map.delete(k);
    }
    const recent = new Map();
    const facts = new Map();
    const counts = new Map();
    const all = [];
    for (const [k, rec] of this.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !rec || typeof rec !== "object") continue;
      if (rec.disabled === true) continue;
      if (isToolLogRecord(rec)) continue; // 1.6.0 F1：tool-log 不重建进普通窗口/计数
      const { window, count } = windowKeys(rec);
      const target = rec.kind === "fact" ? facts : recent;
      if (!target.has(window)) target.set(window, []);
      target.get(window).push({ k, ts: Number(rec.ts) || 0 });
      counts.set(count, (counts.get(count) || 0) + 1);
      all.push(k);
    }
    for (const [window, list] of recent) {
      list.sort((a, b) => a.ts - b.ts);
      this.map.set(window, list.slice(-HOT_WINDOW).map((x) => x.k));
    }
    for (const [window, list] of facts) {
      list.sort((a, b) => a.ts - b.ts);
      this.map.set(window, list.slice(-FACT_WINDOW).map((x) => x.k));
    }
    for (const [count, n] of counts) this.map.set(count, n);
    this.pruneToolLogWindows();
    const rules = all
      .map((k) => this.map.get(k))
      .filter((r) => r && Number(r.priority) === 0 && r.scope !== "session")
      .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0))
      .slice(0, 200)
      .map((r) => r.id);
    if (rules.length) this.map.set("meta:rules", rules);
  }

  /** 1.6.0-fixed-r2 T805：清理专用 tool-log 窗口——仅保留仍存在且为 tool-log 的活跃 id（保持顺序/去重；空窗口删除），避免 gc/repair 后留下已删 id 残留。 */
  pruneToolLogWindows() {
    for (const k of [...this.map.keys()]) {
      if (!k.startsWith("meta:tool-log:")) continue;
      const raw = this.map.get(k);
      const seen = new Set();
      const next = [];
      for (const id of Array.isArray(raw) ? raw : []) {
        if (typeof id !== "string" || seen.has(id)) continue;
        const rec = this.map.get(id);
        if (!rec || rec.disabled === true || !isToolLogRecord(rec)) continue;
        seen.add(id);
        next.push(id);
      }
      if (next.length) this.map.set(k, next);
      else this.map.delete(k);
    }
  }

  async acquireLock({ timeoutMs = this.lockTimeoutMs } = {}) {
    const end = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    let first = true;
    while (first || Date.now() < end) {
      first = false;
      try {
        const fd = openSync(this.lockPath, "wx");
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        closeSync(fd);
        this.lockHeld = true;
        return;
      } catch {
        try {
          const st = statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > this.lockStaleMs) {
            unlinkSync(this.lockPath);
            continue;
          }
        } catch {}
        if (Number(timeoutMs) <= 0) break;
        await sleep(10);
      }
    }
    throw new Error("获取写锁超时: " + this.lockPath);
  }

  async tryAcquireLock() {
    try {
      await this.acquireLock({ timeoutMs: 0 });
      return true;
    } catch {
      return false;
    }
  }

  releaseLock() {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    try {
      unlinkSync(this.lockPath);
    } catch {}
  }

  async transaction(fn) {
    await this.ensureLoaded();
    await this.maybeRefresh();
    // 可重入只在「当前确有事务在跑」时成立。1.4.7 三轮修复：写入事务里 spawn 的
    // fire-and-forget 续作（嵌入泵补写向量等）继承 AsyncLocalStorage 上下文，外层提交
    // 结束后才回来；旧写法把已置空的 currentTx(null) 当 tx 传入 → "null is not an
    // object (evaluating 'tx.set')"（宿主日志实测 176 次，向量写入静默丢失）。
    // 现在这种延迟改写回排队分支，作为独立新事务真正落盘。
    if (this.txStore.getStore() === this && this.currentTx) return await fn(this.currentTx);
    const run = async () => {
      await this.acquireLock();
      // 跨进程并发修复：state.json 的 mtime+size 在快速连续删除时可能完全相同
      // （删除不改变文件大小、mtime 毫秒精度不足），maybeRefresh 会误判“未变化”，
      // 导致后一个事务用旧内存全量写回、覆盖前一个事务的删除（实测并发 forget 32-8 得 25）。
      // 持锁后强制重载磁盘最新状态，保证读-改-写基于最新快照。
      this.refresh(true);
      const ops = [];
      const tx = {
        get: (k) => clone(this.getSync(k)),
        set: (k, v) => {
          const val = clone(v);
          this.setSync(k, val);
          ops.push({ o: "s", k, v: val });
        },
        remove: (k) => {
          if (this.hasSync(k)) {
            this.removeSync(k);
            ops.push({ o: "r", k });
          }
        },
      };
      this.currentTx = tx;
      try {
        const result = await this.txStore.run(this, () => fn(tx));
        if (ops.length) this.commit(ops);
        return result;
      } finally {
        this.currentTx = null;
        this.releaseLock();
      }
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  getSync(k) {
    if (String(k).startsWith(VEC_PREFIX)) return this.vec.get(k);
    return this.map.get(k);
  }

  hasSync(k) {
    return String(k).startsWith(VEC_PREFIX) ? this.vec.has(k) : this.map.has(k);
  }

  setSync(k, v) {
    if (String(k).startsWith(VEC_PREFIX)) this.vec.set(k, v);
    else this.map.set(k, v);
  }

  removeSync(k) {
    if (String(k).startsWith(VEC_PREFIX)) this.vec.delete(k);
    else this.map.delete(k);
  }

  commit(ops) {
    const walFile = join(this.walDir, dayOf() + ".jsonl");
    mkdirSync(dirname(walFile), { recursive: true });
    for (const op of ops) {
      const line = JSON.stringify(op);
      if (Buffer.byteLength(line) > MAX_WAL_OP_BYTES) {
        this.oversizeOps++;
        this._persistWalMeta();
        continue;
      }
      appendFileSync(walFile, line + "\n", "utf8");
    }
    let metaChanged = false;
    for (const op of ops) {
      const key = op.k;
      if (key.startsWith(VEC_PREFIX)) {
        if (op.o === "r") appendFileSync(this.vectorPath, JSON.stringify({ k: key, r: 1 }) + "\n", "utf8");
        else appendFileSync(this.vectorPath, JSON.stringify({ k: key, v: op.v }) + "\n", "utf8");
        continue;
      }
      if (!key.startsWith(ENTRY_PREFIX)) continue;
      if (op.o === "r") {
        appendFileSync(this.deletedPath, JSON.stringify({ id: key, at: Date.now(), op: "r" }) + "\n", "utf8");
        if (this.deletedSet) this.deletedSet.add(key);
        continue;
      }
      const rec = op.v;
      if (!rec || typeof rec !== "object") continue;
      // 1.4.8：只有「曾经删掉、又被重新写入」才追加复活记录。
      // 普通写入不再写影子记录，避免墓碑文件只增不减（实测 15119 行里 15097 行是影子）。
      if (this.deletedSet && this.deletedSet.has(key)) {
        appendFileSync(this.deletedPath, JSON.stringify({ id: key, at: Date.now(), op: "s" }) + "\n", "utf8");
        this.deletedSet.delete(key);
      }
      const rel = shardOf(rec);
      const file = join(this.dir, rel);
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
      if (!this.meta.shards.includes(rel)) {
        this.meta.shards.push(rel);
        metaChanged = true;
      }
    }
    this.writeState();
    if (metaChanged || ops.some((op) => op && op.o === "r")) {
      this.meta.at = Date.now();
      this.meta.counts = { records: this.recordCount() };
      writeJson(this.metaPath, this.meta);
    }
  }

  writeState() {
    const state = {};
    for (const [k, v] of this.map) {
      if (k.startsWith(ENTRY_PREFIX) || k.startsWith(VEC_PREFIX)) continue;
      state[k] = v;
    }
    // 1.4.7 整改（评审升级报告）：归属闸门。旧/常驻进程载入早于别处写入，全量落盘会把
    // 别的进程刚写好的 meta:projects（及其它非窗口元数据）回抹。落盘前与磁盘 state 合并：
    // - 缺的键补回；meta:projects 逐条合并，保留有 path/alias 的一方（不覆盖别名）。
    const tsOf = (x) => {
      const raw = x && (x.updatedAt || x.createdAt);
      const n = typeof raw === "number" ? raw : Date.parse(String(raw || ""));
      return Number.isFinite(n) ? n : 0;
    };
    const disk = readJson(this.statePath) || {};
    for (const [k, v] of Object.entries(disk)) {
      if (k.startsWith(ENTRY_PREFIX) || k.startsWith(VEC_PREFIX) || isWindowKey(k) || k === "meta:rules") continue;
      if (!(k in state)) {
        state[k] = v;
        continue;
      }
      if (k === "meta:projects" && v && typeof v === "object" && state[k] && typeof state[k] === "object") {
        const merged = { ...v };
        const removedRaw = state["meta:projects:removed"];
        const removed = new Set(Array.isArray(removedRaw) ? removedRaw.filter((x) => typeof x === "string") : []);
        for (const pid of removed) delete merged[pid];
        for (const [pid, info] of Object.entries(state[k])) {
          const cur = merged[pid];
          if (!cur || typeof cur !== "object") {
            merged[pid] = info;
            continue;
          }
          const pick = tsOf(info) >= tsOf(cur) ? info : cur;
          const other = pick === info ? cur : info;
          merged[pid] = {
            ...other,
            ...pick,
            path: pick.path || other.path || "",
            alias: pick.alias || other.alias || "",
            updatedAt: pick.updatedAt || other.updatedAt,
          };
        }
        state[k] = merged;
        this.map.set("meta:projects", merged);
      }
    }
    writeJson(this.statePath, state);
    this.stateStamp = stampOf(this.statePath);
  }

  async fastAppend(ops) {
    if (!Array.isArray(ops) || !ops.length) return { needsCompact: false };
    await this.transaction(async (tx) => {
      for (const op of ops) {
        if (!op || typeof op.k !== "string") continue;
        if (op.o === "u" || op.o === "s") {
          if (op.o === "u" && tx.get(op.k) !== undefined) continue;
          tx.set(op.k, op.v);
          if (op.w) {
            const cur = tx.get(op.w);
            const list = Array.isArray(cur) ? cur.filter((k) => k !== op.k) : [];
            list.push(op.k);
            tx.set(op.w, list);
          }
          if (op.n) tx.set(op.n, Number(tx.get(op.n) || 0) + 1);
        } else if (op.o === "r") {
          tx.remove(op.k);
        }
      }
    });
    return { needsCompact: false };
  }

  async get(k) {
    await this.ensureLoaded();
    await this.maybeRefresh();
    return clone(this.getSync(k));
  }

  async set(k, v) {
    await this.transaction((tx) => tx.set(k, v));
    return true;
  }

  async remove(k) {
    return this.transaction((tx) => tx.remove(k));
  }

  async scan({ prefix, after, limit } = {}) {
    await this.ensureLoaded();
    await this.maybeRefresh();
    const keys = [...this.map.keys(), ...this.vec.keys()]
      .filter((k) => !prefix || k.startsWith(prefix))
      .sort();
    let start = 0;
    if (after) {
      const idx = keys.indexOf(after);
      start = idx >= 0 ? idx + 1 : 0;
    }
    const n = typeof limit === "number" && limit > 0 ? limit : 100;
    const slice = keys.slice(start, start + n);
    const entries = slice.map((k) => ({ key: k, value: clone(this.getSync(k)) }));
    const last = slice[slice.length - 1];
    const hasMore = last !== undefined && keys.indexOf(last) + 1 < keys.length;
    return hasMore ? { entries, next: last } : { entries };
  }

  count() {
    return this.map.size;
  }

  _persistWalMeta() {
    try {
      this.meta.wal = {
        ...(this.meta.wal && typeof this.meta.wal === "object" ? this.meta.wal : {}),
        oversizeOps: this.oversizeOps,
        compactFailures: this.compactFailures,
        lastCompactError: this.lastCompactError,
      };
      writeJson(this.metaPath, this.meta);
    } catch {}
  }

  compact() {
    try {
      this.writeState();
      this.meta.at = Date.now();
      this.meta.counts = { records: this.recordCount() };
      writeJson(this.metaPath, this.meta);
      this.lastCompactAt = Date.now();
    } catch (err) {
      this.compactFailures++;
      this.lastCompactError = String((err && err.message) || err).slice(0, 200);
      this._persistWalMeta();
      throw err;
    }
  }

  /** 1.4.8：WAL 只用于追加审计，按天分文件；保留当天，删除更早的已合并文件。 */
  pruneWal() {
    let names = [];
    try {
      names = readdirSync(this.walDir);
    } catch {
      return 0;
    }
    const keep = dayOf() + ".jsonl";
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".jsonl") || name === keep) continue;
      try {
        unlinkSync(join(this.walDir, name));
        removed++;
      } catch {}
    }
    return removed;
  }

  async repair() {
    this.map.clear();
    this.vec.clear();
    this.loaded = false;
    this._needsRepair = false;
    this._skipState = false;
    await this.ensureLoaded();
    // 1.4.8：repair 要真正重建窗口；旧实现只把计数改成残缺窗口的长度，把问题抹平了。
    if (this.windowsIncomplete()) this.rebuildWindows();
    else this.pruneToolLogWindows(); // 1.6.0-fixed-r2 T805：窗口完整时也清理 tool-log 专用窗口悬空 id
    // 清理没有对应记录的孤儿向量。必须放在 rewriteShards 之后：
    // rewriteShards 走事务，事务持锁后强制重载会把 vectorPath 里的孤儿重新读回，
    // 若先删后重写，孤儿会被 783-785 的写回“复活”（实测 purge/resilience 失败）。
    const orphans = [];
    for (const k of [...this.vec.keys()]) {
      if (!this.map.has(k.slice(VEC_PREFIX.length))) {
        this.vec.delete(k);
        orphans.push(k);
      }
    }
    this.meta.at = Date.now();
    this.meta.counts = { records: this.recordCount() };
    // 1.4.7 三轮：重写分片物理文件，墓碑过滤过的死行不再永久驻留载入路径。
    try {
      await this.rewriteShards(); // 内部已更新 this.meta.shards
    } catch (err) {
      this.compactFailures++;
      this.lastCompactError = String((err && err.message) || err).slice(0, 200);
      this._persistWalMeta();
    }
    // rewriteShards 的事务可能重载 vec；再删一次，保证孤儿不会进入写回文件。
    for (const k of [...this.vec.keys()]) {
      if (!this.map.has(k.slice(VEC_PREFIX.length)) && !orphans.includes(k)) orphans.push(k);
    }
    for (const k of orphans) this.vec.delete(k);
    writeJson(this.metaPath, this.meta);
    // 重算计数：用真实记录数（不是窗口长度），封顶域也保持真实总数。
    const domainCounts = this.recordCountsByDomain();
    for (const k of [...this.map.keys()]) {
      if (!k.startsWith("meta:count:")) continue;
      const dom = k.slice("meta:count:".length);
      this.map.set(k, domainCounts[dom] || 0);
    }
    // 清掉过期/残留写锁
    try {
      unlinkSync(this.lockPath);
    } catch {}
    // 1.5.11 P3#14：最后一次 state/vector 写回也必须在锁内，避免覆盖并发写者。
    await this.acquireLock();
    try {
      // 1.5.11：rewriteShards 内部 refresh 可能回载旧 meta，最终持锁段重写真实 counts 与 state。
      // 1.6.0-fixed-r2 T805：最终持锁段（refresh 之后）重建/清理窗口与域计数，保证持久化结果无 tool-log 专用窗口悬空 id 且计数与可见记录一致。
      if (this.windowsIncomplete()) this.rebuildWindows();
      else this.pruneToolLogWindows();
      const domainCountsFinal = this.recordCountsByDomain();
      for (const k of [...this.map.keys()]) {
        if (!k.startsWith("meta:count:")) continue;
        this.map.set(k, domainCountsFinal[k.slice("meta:count:".length)] || 0);
      }
      this.meta.at = Date.now();
      this.meta.counts = { records: this.recordCount() };
      writeJson(this.metaPath, this.meta);
      this.writeState();
      try {
        writeFileSync(this.vectorPath, "", "utf8");
        for (const [k, v] of this.vec) appendFileSync(this.vectorPath, JSON.stringify({ k, v }) + "\n", "utf8");
      } catch {}
    } finally {
      this.releaseLock();
    }
    return { ok: true, records: this.recordCount(), orphans: orphans.length, note: "reloaded from shards" };
  }

  /**
   * 1.4.7 三轮：分片物理重写。
   * 存储是 append-only：删除只写墓碑，loadShards 载入时用墓碑过滤——但分片文件不重写就永远增长。
   * 实测：清理掉 5065 条测试污染后，假项目域 records/p_4fd89e3cd04010b4 仍物理残留 18,081 行，
   * 每次载入都要读这些死行。rewriteShards 从内存 map 的有效条目按 shardOf 分组重写分片
   * （先写 .rewrite.tmp 再 rename，原子替换），并删除空分片文件与空域目录。
   * 在事务锁内执行，防与宿主并发追加互踩；墓碑保留（防旧 WAL/并发写复活已删条目）。
   */
  _rewriteShardsSync() {
    const byShard = new Map();
    for (const [k, v] of this.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !v || typeof v !== "object") continue;
      const rel = shardOf(v);
      if (!byShard.has(rel)) byShard.set(rel, []);
      byShard.get(rel).push(v);
    }
    let rewritten = 0;
    for (const [rel, recs] of byShard) {
      recs.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
      const file = join(this.dir, rel);
      const tmp = file + ".rewrite.tmp";
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, recs.map((r) => JSON.stringify(r) + "\n").join(""), "utf8");
      renameSync(tmp, file);
      rewritten++;
    }
    // 删不再被引用的旧分片文件与空目录
    let removedFiles = 0;
    for (const top of ["records", "facts"]) {
      const base = join(this.dir, top);
      if (!existsSync(base)) continue;
      const walk = (d) => {
        let items = [];
        try {
          items = readdirSync(d, { withFileTypes: true });
        } catch {
          return false;
        }
        for (const it of items) {
          const p = join(d, it.name);
          if (it.isDirectory()) {
            if (walk(p)) {
              try {
                rmdirSync(p);
              } catch {}
            }
          } else if (it.name.endsWith(".jsonl") && !it.name.endsWith(".tmp")) {
            const rel = p.slice(this.dir.length + 1).replace(/\\/g, "/");
            if (!byShard.has(rel)) {
              try {
                unlinkSync(p);
                removedFiles++;
              } catch {}
            }
          }
        }
        try {
          return readdirSync(d).length === 0;
        } catch {
          return false;
        }
      };
      walk(base);
    }
    this.meta.shards = [...byShard.keys()].sort();
    return { shards: rewritten, removedFiles };
  }

  async rewriteShards() {
    return this.transaction(() => this._rewriteShardsSync());
  }

  recordCountsByDomain() {
    const counts = {};
    for (const [k, rec] of this.map) {
      if (!k.startsWith(ENTRY_PREFIX) || !rec || typeof rec !== "object") continue;
      if (rec.disabled === true) continue; // 1.6.0-fixed-r2 T805：与 rebuildWindows/windowsIncomplete 口径一致（停用记录不计入可见域计数）
      if (isToolLogRecord(rec)) continue; // 1.6.0 F1：tool-log 不计入域计数（M 层/项目计数口径）
      const dom =
        rec.scope === "global"
          ? "g"
          : rec.scope === "session"
            ? "s:" + safeId(rec.sessionID)
            : "p:" + safeId(rec.projectID);
      counts[dom] = (counts[dom] || 0) + 1;
    }
    return counts;
  }

  verifyState() {
    const counts = this.recordCountsByDomain();
    const total = Object.values(counts).reduce((n, x) => n + Number(x || 0), 0);
    const bad = [];
    for (const [k, v] of this.map) {
      if (!k.startsWith("meta:count:")) continue;
      const dom = k.slice("meta:count:".length);
      const expected = counts[dom] || 0;
      if (Number(v) !== expected) bad.push(dom + "=" + v + "(期望 " + expected + ")");
    }
    if (this.meta && this.meta.counts && Number(this.meta.counts.records) !== total) {
      bad.push("meta.counts.records=" + this.meta.counts.records + "(期望 " + total + ")");
    }
    if (bad.length) throw new Error("state 校验失败：" + bad.slice(0, 6).join("；"));
    return { records: total, domains: Object.keys(counts).length, counts };
  }

  async archiveWal({ auto = false, wait = true } = {}) {
    await this.ensureLoaded();
    if (!wait && !(await this.tryAcquireLock())) return { ok: false, skipped: true, reason: "lock-busy" };
    if (wait) await this.acquireLock();
    const locked = this.lockHeld;
    try {
      this.refresh(true);
      const beforeDir = join(this.dir, "wal-before-" + tsTag() + "-" + randomBytes(3).toString("hex"));
      mkdirSync(beforeDir, { recursive: true });
      for (const name of ["state.json", "meta.json"]) {
        const src = join(this.dir, name);
        if (existsSync(src)) copyFileSync(src, join(beforeDir, name));
      }
      this.writeState();
      this.meta.counts = { records: this.recordCount() };
      writeJson(this.metaPath, this.meta);
      fsyncFile(this.statePath);
      fsyncFile(this.metaPath);
      const state = readJson(this.statePath);
      if (!state || typeof state !== "object") throw new Error("state.json 回读失败");
      this.verifyState();
      let bytes = 0;
      const files = [];
      if (existsSync(this.walDir)) {
        for (const e of readdirSync(this.walDir, { withFileTypes: true })) {
          if (!e.isFile()) continue;
          try {
            bytes += statSync(join(this.walDir, e.name)).size;
            files.push(e.name);
          } catch {}
        }
      }
      const archivedDir = join(this.dir, "wal-archive-" + tsTag() + "-" + randomBytes(3).toString("hex") + (auto ? "-auto" : ""));
      if (existsSync(archivedDir)) rmSync(archivedDir, { recursive: true, force: true });
      if (existsSync(this.walDir)) renameSync(this.walDir, archivedDir);
      else mkdirSync(archivedDir, { recursive: true });
      mkdirSync(this.walDir, { recursive: true });
      writeFileSync(
        join(archivedDir, auto ? "auto" : "retain"),
        JSON.stringify({ at: Date.now(), beforeDir, files }, null, 2),
        "utf8",
      );
      return { ok: true, archivedDir, beforeDir, bytes, files: files.length };
    } finally {
      if (locked) this.releaseLock();
    }
  }

  cleanupAutoArchives(keepHours = 24) {
    const cutoff = Date.now() - Math.max(0, Number(keepHours) || 0) * 3600 * 1000;
    let removed = 0;
    let bytes = 0;
    try {
      for (const e of readdirSync(this.dir, { withFileTypes: true })) {
        if (!e.isDirectory() || !e.name.startsWith("wal-archive-")) continue;
        const dir = join(this.dir, e.name);
        if (existsSync(join(dir, "retain"))) continue;
        try {
          if (statSync(dir).mtimeMs >= cutoff) continue;
          bytes += dirSize(dir);
          rmSync(dir, { recursive: true, force: true });
          removed++;
        } catch {}
      }
    } catch {}
    return { removed, bytes };
  }

  cleanRetainedArchives() {
    // 显式 --clean：删除所有 wal-archive-*（手动 retain + 自动 auto）；wal-before-* 保留。
    let removed = 0;
    let bytes = 0;
    try {
      for (const e of readdirSync(this.dir, { withFileTypes: true })) {
        if (!e.isDirectory() || !e.name.startsWith("wal-archive-")) continue;
        const dir = join(this.dir, e.name);
        try {
          bytes += dirSize(dir);
          rmSync(dir, { recursive: true, force: true });
          removed++;
        } catch {}
      }
    } catch {}
    return { removed, bytes };
  }

  compactStatus() {
    let journalBytes = 0;
    let todayBytes = 0;
    let walFiles = 0;
    const days = new Set();
    try {
      const today = dayOf() + ".jsonl";
      for (const name of readdirSync(this.walDir)) {
        try {
          const size = statSync(join(this.walDir, name)).size;
          journalBytes += size;
          walFiles++;
          if (name === today) todayBytes += size;
          const m = name.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/);
          if (m) days.add(m[1]);
        } catch {}
      }
    } catch {}
    return {
      journalBytes,
      todayBytes,
      oldBytes: Math.max(0, journalBytes - todayBytes),
      walDays: days.size,
      walFiles,
      maxJournalBytes: this.maxJournalBytes,
      oversizeOps: this.oversizeOps,
      lockStaleMs: this.lockStaleMs,
      lockTimeoutMs: this.lockTimeoutMs,
      compactFailures: this.compactFailures,
      lastCompactError: this.lastCompactError,
      lastCompactAt: this.lastCompactAt,
    };
  }

  cleanupBeforeDirs(keepDays = 7) {
    const cutoff = Date.now() - Math.max(0, Number(keepDays) || 0) * 86400000;
    let removed = 0;
    let bytes = 0;
    try {
      for (const e of readdirSync(this.dir, { withFileTypes: true })) {
        if (!e.isDirectory() || !e.name.startsWith("wal-before-")) continue;
        const dir = join(this.dir, e.name);
        try {
          if (statSync(dir).mtimeMs >= cutoff) continue;
          bytes += dirSize(dir);
          rmSync(dir, { recursive: true, force: true });
          removed++;
        } catch {}
      }
    } catch {}
    return { removed, bytes, keepDays };
  }

  flush() {
    try {
      this.writeState();
    } catch {}
  }
}

export const JOURNAL_MAX_BYTES = MAX_JOURNAL_BYTES;
export const journalPaths = (basePath) => ({
  dir: basePath + ".shard",
  meta: join(basePath + ".shard", "meta.json"),
  state: join(basePath + ".shard", "state.json"),
  journal: join(basePath + ".shard", "wal"),
  snapshot: join(basePath + ".shard", "meta.json"),
});
