// v7 archive store (atomic A2/A3/A4): compressed project+day shards + SQLite WAL metadata index.
// Shards: archive/<projectHash>/<YYYY-MM-DD>/<eventId>.json.gz ; SQLite stores metadata only.
// Single writer: appendAsync() serializes writes; flush() awaits the queue.
import {
  mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync,
  unlinkSync, rmdirSync, copyFileSync, appendFileSync, renameSync,
} from "node:fs";
import { join, relative, sep, dirname } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { redactSecrets } from "./quality-gate.mjs";

export const ARCHIVE_DEFAULTS = {
  retentionDays: 30,
  backupTtlDays: 90,
  backupMaxTotalBytes: 2 * 1024 ** 3,
  backupMaxSingleBytes: 500 * 1024 ** 2,
  hookTimeoutMs: 200,
};

const sha = (s) => createHash("sha256").update(String(s == null ? "" : s), "utf8").digest("hex");
const isoOf = (ts) => (typeof ts === "number" ? new Date(ts) : new Date(String(ts))).toISOString();
const dayOf = (ts) => isoOf(ts).slice(0, 10);
const projectHash = (p) => sha("alm-v7-archive:" + String(p || "unknown")).slice(0, 16);
const normDedupe = (s) => String(s == null ? "" : s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
function toPosix(p) { return String(p).split(sep).join("/"); }
function removeTree(p) {
  if (!existsSync(p)) return;
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const name of readdirSync(p)) removeTree(join(p, name));
    rmdirSync(p);
  } else {
    unlinkSync(p);
  }
}
export function redactPii(text) {
  let out = String(text == null ? "" : text);
  const kinds = []; const keep = []; const tags = [];
  const put = (kind, raw) => { kinds.push(kind); tags.push("[REDACTED:" + kind + ":" + sha(raw).slice(0, 6) + "]"); return "\u0002N" + (tags.length - 1) + "\u0002"; };
  out = out.replace(/(?:\[REDACTED:[^\]]*\]|«REDACTED[^»]*»)/g, (m) => { keep.push(m); return "\u0002P" + (keep.length - 1) + "\u0002"; });
  out = out.replace(/(?<!\d)(1[3-9]\d{9})(?!\d)/g, (m) => put("phone", m));
  out = out.replace(/(?<!\d)(\d{17}[\dXx])(?!\d)/g, (m) => put("idcard", m));
  out = out.replace(/([A-Za-z]:[\\/]Users[\\/])([^\\/\s"']+)/g, (m, pre, user) => user.includes("\u0002") ? m : pre + put("userpath", user));
  out = out.replace(/(\/home\/)([^/\s"']+)/g, (m, pre, user) => user.includes("\u0002") ? m : pre + put("userpath", user));
  out = out.replace(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (m) => put("email", m));
  out = out.replace(/\u0002N(\d+)\u0002/g, (m, i) => tags[Number(i)]);
  out = out.replace(/\u0002P(\d+)\u0002/g, (m, i) => keep[Number(i)]);
  return { text: out, kinds: [...new Set(kinds)] };
}
export function redactAll(text) {
  const sec = redactSecrets(String(text == null ? "" : text));
  const pii = redactPii(sec.text);
  const kinds = [];
  if (sec.redacted) kinds.push("secret");
  for (const k of pii.kinds) kinds.push(k);
  return { text: pii.text, kinds };
}
export function redactDeep(value, kinds) {
  if (typeof value === "string") { const r = redactAll(value); if (kinds) for (const k of r.kinds) kinds.add(k); return r.text; }
  if (Array.isArray(value)) return value.map((x) => redactDeep(x, kinds));
  if (value && typeof value === "object") { const o = {}; for (const [k, v] of Object.entries(value)) o[k] = redactDeep(v, kinds); return o; }
  return value;
}

/** Backup quota: <= 2GB total, split into <= 500MB batches. Over quota => abort, never delete source. */
export function planBackupBatches(totalBytes, opts = {}) {
  const maxSingle = Number(opts.maxSingleBytes || ARCHIVE_DEFAULTS.backupMaxSingleBytes);
  const maxTotal = Number(opts.maxTotalBytes || ARCHIVE_DEFAULTS.backupMaxTotalBytes);
  const size = Math.max(0, Number(totalBytes) || 0);
  if (size > maxTotal) return { ok: false, abort: true, reason: "exceeds-total-quota", batches: [], totalBytes: size, maxTotal, maxSingle };
  const batches = [];
  for (let left = size; left > 0; left -= maxSingle) batches.push(Math.min(maxSingle, left));
  return { ok: true, abort: false, batches, totalBytes: size, maxTotal, maxSingle };
}

const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, project TEXT NOT NULL, agent TEXT, session TEXT, turn INTEGER, event_ts TEXT NOT NULL, ingested_at TEXT NOT NULL, content_hash TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, shard_path TEXT NOT NULL, bytes INTEGER NOT NULL, redacted TEXT, source TEXT, kind TEXT, role TEXT)`;
const IX_PROJ = `CREATE INDEX IF NOT EXISTS ix_events_proj_ts ON events(project, event_ts)`;
const IX_ING = `CREATE INDEX IF NOT EXISTS ix_events_ingested ON events(ingested_at)`;
const INS_SQL = `INSERT INTO events(id,project,agent,session,turn,event_ts,ingested_at,content_hash,dedupe_key,shard_path,bytes,redacted,source,kind,role) VALUES(:id,:project,:agent,:session,:turn,:event_ts,:ingested_at,:content_hash,:dedupe_key,:shard_path,:bytes,:redacted,:source,:kind,:role)`;
const SEL_DEDUPE = `SELECT id FROM events WHERE dedupe_key = :dedupe_key`;
const SEL_ID = `SELECT * FROM events WHERE id = :id`;

export class ArchiveStore {
  constructor(dataDir, opts = {}) {
    if (!dataDir) throw new Error("dataDir required");
    this.dataDir = dataDir;
    this.archiveDir = join(dataDir, "archive");
    this.dropDir = join(this.archiveDir, "_drop");
    this.opts = { ...ARCHIVE_DEFAULTS, ...opts };
    mkdirSync(this.archiveDir, { recursive: true });
    mkdirSync(this.dropDir, { recursive: true });
    this.db = new DatabaseSync(join(this.archiveDir, "index.sqlite"));
    this.db.prepare("PRAGMA journal_mode=WAL").run();
    this.db.prepare("PRAGMA synchronous=NORMAL").run();
    this.db.prepare("PRAGMA busy_timeout=5000").run();
    this.db.prepare(SCHEMA_SQL).run();
    this.db.prepare(IX_PROJ).run();
    this.db.prepare(IX_ING).run();
    this._queue = Promise.resolve();
    this.corrupt = [];
  }
  append(rec) {
    const r = rec || {};
    if (!r.agent || !r.session || r.turn === undefined || r.turn === null || (!r.eventTs && !r.ts)) throw new Error("missing-metadata");
    const project = String(r.project || "unknown");
    const eventTs = isoOf(r.eventTs !== undefined ? r.eventTs : r.ts);
    const ingestedAt = isoOf(r.ingestedAt !== undefined ? r.ingestedAt : Date.now());
    const kindSet = new Set();
    const safe = redactDeep({ ...r }, kindSet);
    const prevRedacted = Array.isArray(r.redacted) ? r.redacted : [];
    const redKinds = [...new Set([...prevRedacted, ...kindSet])];
    const red = { text: String(safe.text == null ? "" : safe.text), kinds: redKinds };
    const cmd = String(safe.command == null ? "" : safe.command);
    const out = String(safe.output == null ? "" : safe.output);
    const contentHash = sha(normDedupe(red.text) + "|" + normDedupe(cmd) + "|" + normDedupe(out));
    const dedupeKey = project + ":" + contentHash;
    const hit = this.db.prepare(SEL_DEDUPE).get({ dedupe_key: dedupeKey });
    if (hit) return { ok: true, duplicate: true, id: hit.id, dedupeKey };
    const id = safe.id || ("ev_" + sha(dedupeKey + "|" + eventTs + "|" + String(safe.session || "") + "|" + String(safe.turn)).slice(0, 16));
    if (this.db.prepare(SEL_ID).get({ id })) return { ok: false, duplicate: false, conflict: true, error: "id-conflict", id };
    const ph = projectHash(project), day = dayOf(ingestedAt);
    const shardDir = join(this.archiveDir, ph, day);
    mkdirSync(shardDir, { recursive: true });
    const fileName = id + ".json.gz";
    const shardPath = join(shardDir, fileName);
    const payload = { ...safe, id, project, eventTs, ingestedAt, contentHash, redacted: red.kinds, text: red.text, command: cmd, output: out, occurrences: Number(r.occurrences) || 1 };
    const gz = gzipSync(JSON.stringify(payload));
    const tmpPath = shardPath + ".tmp-" + Date.now();
    writeFileSync(tmpPath, gz);
    renameSync(tmpPath, shardPath);
    const row = { id, project, agent: safe.agent, session: safe.session, turn: Number(safe.turn) || 0, event_ts: eventTs, ingested_at: ingestedAt, content_hash: contentHash, dedupe_key: dedupeKey, shard_path: ph + "/" + day + "/" + fileName, bytes: gz.length, redacted: JSON.stringify(red.kinds), source: safe.source || "", kind: safe.kind || "", role: safe.role || "" };
    try { this.db.prepare(INS_SQL).run(row); } catch (e) { unlinkSync(shardPath); throw e; }
    return { ok: true, duplicate: false, id, eventTs, ingestedAt, contentHash, shard: shardPath, bytes: gz.length, redacted: red.kinds };
  }
  appendAsync(rec) { this._queue = this._queue.catch(() => {}).then(() => this.append(rec)); return this._queue; }
  flush() { return this._queue; }
  _hydrate(meta) {
    try {
      const raw = gunzipSync(readFileSync(join(this.archiveDir, meta.shard_path)));
      const txt = new TextDecoder("utf-8").decode(raw);
      return JSON.parse(txt);
    } catch (e) {
      const info = { id: meta.id, project: meta.project, corrupt: true, error: String((e && e.message) || e), eventTs: meta.event_ts, ingestedAt: meta.ingested_at };
      this.corrupt.push(info);
      return info;
    }
  }
  get(id) { const m = this.db.prepare(SEL_ID).get({ id }); return m ? this._hydrate(m) : null; }
  count() { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM events").get().n); }
  query(opts = {}) {
    const where = []; const p = {};
    if (opts.project) { where.push("project = :project"); p.project = opts.project; }
    if (opts.agent) { where.push("agent = :agent"); p.agent = opts.agent; }
    if (opts.session) { where.push("session = :session"); p.session = opts.session; }
    if (opts.turn !== undefined && opts.turn !== null) { where.push("turn = :turn"); p.turn = Number(opts.turn); }
    if (opts.source) { where.push("source = :source"); p.source = opts.source; }
    if (opts.kind) { where.push("kind = :kind"); p.kind = opts.kind; }
    if (opts.from) { where.push("event_ts >= :from"); p.from = isoOf(opts.from); }
    if (opts.to) { where.push("event_ts <= :to"); p.to = isoOf(opts.to); }
    const sql = "SELECT * FROM events" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY event_ts ASC, id ASC LIMIT :limit";
    p.limit = Number(opts.limit) > 0 ? Number(opts.limit) : 1000;
    return this.db.prepare(sql).all(p).map((m) => this._hydrate(m));
  }
  listProjects() { return this.db.prepare("SELECT project, COUNT(*) AS n FROM events GROUP BY project ORDER BY project").all(); }
  addDrop(entry) {
    const e = { agent: entry.agent || "", session: entry.session || "", turn: entry.turn, ts: entry.ts || new Date().toISOString(), eventTs: entry.eventTs || entry.ts || new Date().toISOString(), project: entry.project || "unknown", reason: entry.reason || "hook-timeout", sourceRef: entry.sourceRef || "" };
    appendFileSync(join(this.dropDir, "drop-" + dayOf(e.ts) + ".jsonl"), JSON.stringify(e) + "\n", "utf8");
    return { ok: true, entry: e };
  }
  pendingDrops() {
    const out = [];
    for (const f of readdirSync(this.dropDir).filter((x) => x.startsWith("drop-") && x.endsWith(".jsonl"))) {
      for (const l of readFileSync(join(this.dropDir, f), "utf8").split(/\r?\n/)) { if (l.trim()) { try { out.push(JSON.parse(l)); } catch (e) {} } }
    }
    return out;
  }
  async resolveDrops(loader) {
    const drops = this.pendingDrops();
    const pending = []; const results = []; let recovered = 0;
    for (const d of drops) {
      let rec = null; let err = "";
      try { rec = loader ? await loader(d) : null; } catch (e) { err = String((e && e.message) || e); }
      if (!rec) { pending.push(d); results.push({ ok: false, error: err || "source-not-found" }); continue; }
      let w = null;
      try {
        w = this.append({ ...rec, project: rec.project || d.project || "unknown", agent: rec.agent || d.agent, session: rec.session || d.session, turn: rec.turn !== undefined ? rec.turn : d.turn, eventTs: rec.eventTs || rec.ts || d.eventTs || d.ts });
      } catch (e) { pending.push(d); results.push({ ok: false, error: String((e && e.message) || e) }); continue; }
      results.push({ ok: true, eventId: w.id, duplicate: !!w.duplicate, recovered: true });
      recovered++;
    }
    this._rewriteDrops(drops, pending);
    return { ok: true, total: drops.length, recovered, pending: pending.length, results };
  }
  _rewriteDrops(drops, pending) {
    const nowIso = new Date().toISOString();
    const done = drops.filter((d) => !pending.includes(d));
    if (done.length) {
      const audit = join(this.dropDir, "recovered-" + dayOf(Date.now()) + ".jsonl");
      appendFileSync(audit, done.map((d) => JSON.stringify({ ...d, status: "recovered", recoveredAt: nowIso })).join("\n") + "\n", "utf8");
    }
    for (const f of readdirSync(this.dropDir).filter((x) => x.startsWith("drop-") && x.endsWith(".jsonl"))) unlinkSync(join(this.dropDir, f));
    const byDay = new Map();
    for (const d of pending) { const k = dayOf(d.ts || Date.now()); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(d); }
    for (const [k, list] of byDay) appendFileSync(join(this.dropDir, "drop-" + k + ".jsonl"), list.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
    return { recovered: done.length, pending: pending.length };
  }
  cleanupExpired(now = Date.now(), opts = {}) {
    const days = Number(opts.retentionDays || this.opts.retentionDays);
    const cutoffDay = dayOf(Number(now) - days * 86400000);
    const rows = this.db.prepare("SELECT id, shard_path FROM events WHERE substr(ingested_at, 1, 10) < :cutoff").all({ cutoff: cutoffDay });
    const del = this.db.prepare("DELETE FROM events WHERE id = :id");
    const dayDirs = new Set(); const projDirs = new Set();
    this.db.prepare("BEGIN").run();
    try { for (const r of rows) del.run({ id: r.id }); this.db.prepare("COMMIT").run(); }
    catch (e) { try { this.db.prepare("ROLLBACK").run(); } catch (e2) {} throw e; }
    for (const r of rows) {
      const full = join(this.archiveDir, r.shard_path);
      try { if (existsSync(full)) unlinkSync(full); } catch (e) { if (!e || e.code !== "ENOENT") throw e; }
      dayDirs.add(dirname(full)); projDirs.add(dirname(dirname(full)));
    }
    for (const d of dayDirs) if (existsSync(d) && readdirSync(d).length === 0) rmdirSync(d);
    for (const p of projDirs) if (existsSync(p) && readdirSync(p).length === 0) rmdirSync(p);
    return { ok: true, cutoffDay, removed: rows.length, kept: this.count() };
  }
  close() { this.db.close(); }
}

export async function appendWithHookTimeout(store, rec, hook, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || ARCHIVE_DEFAULTS.hookTimeoutMs);
  const work = Promise.resolve().then(() => hook(store, rec));
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); });
  const r = await Promise.race([work.then((v) => ({ timedOut: false, value: v })).catch((e) => ({ timedOut: false, error: String((e && e.message) || e) })), timeout]);
  clearTimeout(timer);
  if (r.timedOut || r.error) {
    const drop = { agent: rec.agent || "", session: rec.session || "", turn: rec.turn, ts: rec.eventTs || rec.ts || new Date().toISOString(), eventTs: rec.eventTs || rec.ts, project: rec.project || "unknown", reason: r.timedOut ? "hook-timeout" : "hook-error" };
    store.addDrop(drop);
    return { ok: false, dropped: true, reason: drop.reason, timeoutMs };
  }
  return { ok: true, dropped: false, value: r.value };
}

export function backupArchive(store, destRoot, opts = {}) {
  const now = opts.now || Date.now();
  const allRows = store.query({ limit: 1000000 });
  const corrupt = allRows.filter((x) => x && x.corrupt).map((x) => ({ id: x.id, error: x.error || "" }));
  const events = allRows.filter((x) => !(x && x.corrupt));
  const encoder = new TextEncoder();
  const sizes = events.map((e) => encoder.encode(JSON.stringify(e)).length);
  const totalRaw = sizes.reduce((a, b) => a + b, 0);
  const plan = planBackupBatches(totalRaw, opts);
  if (!plan.ok) return { ok: false, abort: true, reason: plan.reason, bytes: totalRaw, sourceDeleted: false };
  const groups = []; let cur = []; let curBytes = 0;
  for (let i = 0; i < events.length; i++) {
    const sz = sizes[i];
    if (cur.length && curBytes + sz > plan.maxSingle) { groups.push({ events: cur, rawBytes: curBytes }); cur = []; curBytes = 0; }
    cur.push(events[i]); curBytes += sz;
  }
  if (cur.length) groups.push({ events: cur, rawBytes: curBytes });
  const stamp = isoOf(now).replace(/[:.]/g, "-");
  const dir = join(destRoot, "backup-" + stamp);
  mkdirSync(dir, { recursive: true });
  const batches = []; let totalGz = 0;
  for (let i = 0; i < groups.length; i++) {
    const file = "events.part" + String(i + 1).padStart(2, "0") + ".json.gz";
    const gz = gzipSync(JSON.stringify(groups[i].events));
    writeFileSync(join(dir, file + ".tmp"), gz);
    renameSync(join(dir, file + ".tmp"), join(dir, file));
    totalGz += gz.length;
    batches.push({ file, bytes: gz.length, rawBytes: groups[i].rawBytes, events: groups[i].events.length });
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema: "alm.v7.archive.backup/2", createdAt: isoOf(now), files: batches.length, events: events.length, corrupt, degraded: corrupt.length > 0, rawBytes: totalRaw, gzBytes: totalGz, maxSingleBytes: plan.maxSingle, maxTotalBytes: plan.maxTotal, batches }, null, 2), "utf8");
  return { ok: corrupt.length === 0, degraded: corrupt.length > 0, corrupt, backupDir: dir, bytes: totalGz, rawBytes: totalRaw, events: events.length, files: batches.length, batches };
}

export function restoreArchiveBackup(backupDir, store) {
  const decoder = new TextDecoder("utf-8");
  const mfPath = join(backupDir, "manifest.json");
  if (!existsSync(mfPath)) return { ok: false, error: "manifest-missing" };
  const mf = JSON.parse(readFileSync(mfPath, "utf8"));
  const files = (mf.batches || []).map((b) => b.file);
  const events = [];
  for (const f of files) {
    const p = join(backupDir, f);
    if (!existsSync(p)) return { ok: false, error: "missing-part:" + f };
    const raw = gunzipSync(readFileSync(p));
    for (const e of JSON.parse(decoder.decode(raw))) events.push(e);
  }
  let restored = 0; let duplicates = 0; let failed = 0; const errors = [];
  for (const e of events) {
    try {
      const w = store.append(e);
      if (!w || w.ok === false) { failed++; errors.push({ id: e && e.id, error: (w && w.error) || "append-failed" }); }
      else if (w.duplicate) duplicates++; else restored++;
    } catch (err) { failed++; errors.push({ id: e && e.id, error: String((err && err.message) || err) }); }
  }
  return { ok: failed === 0, total: events.length, restored, duplicates, failed, errors, files: files.length };
}

export function cleanupBackups(destRoot, now = Date.now(), opts = {}) {
  const ttlDays = Number(opts.ttlDays || ARCHIVE_DEFAULTS.backupTtlDays);
  const cutoff = Number(now) - ttlDays * 86400000;
  let removed = 0; let kept = 0;
  if (!existsSync(destRoot)) return { ok: true, removed: 0, kept: 0 };
  for (const name of readdirSync(destRoot).filter((x) => x.startsWith("backup-"))) {
    const full = join(destRoot, name);
    let created = NaN;
    try { const mf = JSON.parse(readFileSync(join(full, "manifest.json"), "utf8")); created = Date.parse(mf.createdAt); } catch (e) {}
    if (!Number.isFinite(created)) { try { created = statSync(full).mtimeMs; } catch (e) {} }
    if (Number.isFinite(created) && created < cutoff) { removeTree(full); removed++; } else kept++;
  }
  return { ok: true, removed, kept, cutoff: isoOf(cutoff) };
}
