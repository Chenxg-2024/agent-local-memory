// 1.5.13 R2：ALM 自身任务队列——挂起/持久化快照/恢复读回/补发事件。
// 文件（均在 dataDir）：alm-pause.json（ALM 集成冻结态）、alm-task-queue.json（任务队列快照）、alm-task-events.jsonl（事件）。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { resolveDataDir } from "./paths.mjs";

const QUEUE_VERSION = 1;
const MAX_TASKS = 5000;
const MAX_EVENT_READ = 2000;

function redactTaskError(e) {
  const s = String((e && e.message) || e || "");
  return s.replace(/[A-Za-z0-9_.\-]{16,}/g, "<redacted>").slice(0, 120);
}
function nowIso() { return new Date().toISOString(); }
export function queuePaths(dataDir) {
  const dd = resolveDataDir(dataDir);
  return {
    queue: join(dd, "alm-task-queue.json"),
    pause: join(dd, "alm-pause.json"),
    events: join(dd, "alm-task-events.jsonl"),
  };
}
function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + randomBytes(4).toString("hex");
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}
function appendEvent(dd, event) {
  try {
    mkdirSync(dd, { recursive: true });
    appendFileSync(queuePaths(dd).events, JSON.stringify({ at: nowIso(), ...event }) + "\n", "utf8");
  } catch {}
}
function backupCorrupt(file, text) {
  const backup = file + ".corrupt-" + Date.now();
  try { writeFileSync(backup, text, "utf8"); } catch {}
  try { renameSync(file, backup + ".orig"); } catch {}
  return backup;
}

/** 读取暂停/集成冻结态；文件损坏时 fail-closed（视为 paused=true，避免误放行）。 */
export function readAlmPause(dataDir) {
  const dd = resolveDataDir(dataDir);
  const file = queuePaths(dd).pause;
  if (!existsSync(file)) return { ok: true, paused: false, reasons: [], updatedAt: "" };
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("bad pause state");
    const reasons = Array.isArray(j.reasons) ? j.reasons.filter((r) => r && typeof r === "object").map((r) => ({ pluginId: String(r.pluginId || "alm").slice(0, 80), reason: String(r.reason || "").slice(0, 80), at: String(r.at || "") })) : [];
    const paused = j.paused === true || reasons.length > 0;
    return { ok: true, paused, reasons, updatedAt: String(j.updatedAt || "") };
  } catch {
    return { ok: false, paused: true, corrupt: true, reasons: [], updatedAt: "", error: "pause-state-corrupt（fail-closed）" };
  }
}
export function isAlmPaused(dataDir) {
  return readAlmPause(dataDir).paused === true;
}

/** 读取队列快照；损坏时备份原文件并返回 queue-corrupt（不静默丢数据）。 */
export function readAlmQueue(dataDir) {
  const dd = resolveDataDir(dataDir);
  const file = queuePaths(dd).queue;
  if (!existsSync(file)) return { ok: true, version: QUEUE_VERSION, updatedAt: "", tasks: [] };
  let text = "";
  try {
    text = readFileSync(file, "utf8");
    const j = JSON.parse(text);
    if (!j || typeof j !== "object" || !Array.isArray(j.tasks)) throw new Error("bad queue shape");
    return { ok: true, version: Number(j.version) || QUEUE_VERSION, updatedAt: String(j.updatedAt || ""), tasks: j.tasks.filter((t) => t && typeof t === "object" && t.id) };
  } catch {
    const backup = backupCorrupt(file, text);
    return { ok: false, code: "queue-corrupt", error: "任务队列文件损坏，原文件已备份", backup, version: QUEUE_VERSION, tasks: [] };
  }
}
function writeQueue(dd, tasks) {
  atomicWrite(queuePaths(dd).queue, JSON.stringify({ version: QUEUE_VERSION, updatedAt: nowIso(), tasks }, null, 2) + "\n");
}

/** 入队一条 ALM 任务；暂停期间新任务同样持久化为 held（不派发），待恢复后读回继续。 */
export function enqueueAlmTask(dataDir, task = {}, options = {}) {
  const dd = resolveDataDir(dataDir);
  const t = task && typeof task === "object" ? task : {};
  const kind = String(t.kind || "generic").slice(0, 60) || "generic";
  const id = String(t.id || ("atk-" + randomBytes(8).toString("hex"))).slice(0, 90);
  const snapshot = isAlmPaused(dd);
  const q = readAlmQueue(dd);
  if (!q.ok) {
    // 损坏已备份；继续重建新队列文件前先确认备份成功
  }
  const tasks = Array.isArray(q.tasks) ? q.tasks.slice() : [];
  const existing = tasks.find((x) => x.id === id);
  if (existing) return { ok: true, duplicate: true, task: existing, paused: snapshot };
  if (tasks.length >= MAX_TASKS) return { ok: false, code: "queue-limit-exceeded", error: "任务队列超出上限", paused: snapshot };
  const row = {
    id,
    kind,
    payload: t.payload === undefined ? null : t.payload,
    state: snapshot ? "held" : "queued",
    enqueuedAt: nowIso(),
    attempts: 0,
    lastError: "",
  };
  tasks.push(row);
  try { writeQueue(dd, tasks); }
  catch (e) { return { ok: false, code: "queue-write-failed", error: String((e && e.message) || e).slice(0, 160) }; }
  appendEvent(dd, { event: row.state, taskId: id, kind, pluginId: String(options.pluginId || "") });
  return { ok: true, task: row, paused: snapshot, queueVersion: QUEUE_VERSION };
}

export function listAlmTasks(dataDir) {
  const dd = resolveDataDir(dataDir);
  const q = readAlmQueue(dd);
  const p = readAlmPause(dd);
  if (!q.ok) return { ok: false, code: q.code, error: q.error, backup: q.backup || "", paused: p.paused, tasks: [], total: 0 };
  return { ok: true, paused: p.paused, reasons: p.reasons || [], tasks: q.tasks, total: q.tasks.length, version: q.version };
}

/** 挂起 ALM 任务队列：写 pause 状态（多插件 reasons）+ 把 queued 任务快照置 held 并原子落盘，返回确认的 held 列表。 */
export function holdAlmQueue(dataDir, options = {}) {
  const dd = resolveDataDir(dataDir);
  const pluginId = String(options.pluginId || "alm").slice(0, 80) || "alm";
  const reason = String(options.reason || "paused-by-user").slice(0, 80);
  const cur = readAlmPause(dd);
  const reasons = Array.isArray(cur.reasons) ? cur.reasons.slice() : [];
  if (!reasons.some((r) => r.pluginId === pluginId)) reasons.push({ pluginId, reason, at: nowIso() });
  try {
    atomicWrite(queuePaths(dd).pause, JSON.stringify({ version: 1, paused: true, reasons, updatedAt: nowIso() }, null, 2) + "\n");
  } catch (e) {
    return { ok: false, code: "pause-state-write-failed", error: String((e && e.message) || e).slice(0, 160) };
  }
  const q = readAlmQueue(dd);
  const held = [];
  let snapshotOk = q.ok;
  if (q.ok) {
    const tasks = q.tasks.map((t) => {
      if (t.state === "queued" || t.state === "held") {
        if (t.state !== "held") held.push(t.id);
        return { ...t, state: "held", heldAt: nowIso() };
      }
      return t;
    });
    const allHeld = q.tasks.filter((t) => t.state === "held").map((t) => t.id);
    try { writeQueue(dd, tasks); }
    catch (e) { snapshotOk = false; appendEvent(dd, { event: "queue-snapshot-failed", pluginId, error: String((e && e.message) || e).slice(0, 120) }); }
    for (const hid of held) appendEvent(dd, { event: "held", taskId: hid, pluginId });
    appendEvent(dd, { event: "queue-held", pluginId, reason, heldCount: allHeld.length, heldNow: held });
    return { ok: snapshotOk, paused: true, pluginId, held, heldTotal: allHeld.length, reasons, snapshotOk };
  }
  appendEvent(dd, { event: "queue-held", pluginId, reason, heldCount: 0, corrupt: true });
  return { ok: false, paused: true, pluginId, held: [], heldTotal: 0, reasons, code: q.code, backup: q.backup || "", snapshotOk: false };
}

/** 解除某插件（或全部）的冻结；reasons 清空才恢复 paused=false。幂等。 */
export function releaseAlmQueue(dataDir, options = {}) {
  const dd = resolveDataDir(dataDir);
  const cur = readAlmPause(dd);
  const all = options.all === true;
  const pluginId = String(options.pluginId || "").slice(0, 80);
  const reasons = (Array.isArray(cur.reasons) ? cur.reasons : []).filter((r) => !(all || !pluginId || r.pluginId === pluginId));
  const paused = reasons.length > 0;
  try {
    atomicWrite(queuePaths(dd).pause, JSON.stringify({ version: 1, paused, reasons, updatedAt: nowIso() }, null, 2) + "\n");
  } catch (e) {
    return { ok: false, code: "pause-state-write-failed", error: String((e && e.message) || e).slice(0, 160), paused: cur.paused };
  }
  appendEvent(dd, { event: "release", pluginId: all ? "*" : pluginId, paused, remainingReasons: reasons.length });
  return { ok: true, paused, reasons };
}

/**
 * 恢复后读回快照继续处理：暂停中返回 paused-by-user 不执行；否则逐条交给 handler（缺省标记完成）。
 * 失败的保留在队列（attempts+1、lastError 脱敏）；成功写 completed，原为 held 的写 replayed（补发暂停期间事件）。
 */
export async function drainAlmQueue(dataDir, handler, options = {}) {
  const dd = resolveDataDir(dataDir);
  const pause = readAlmPause(dd);
  if (pause.paused) return { ok: false, code: "paused-by-user", processed: 0, failed: [], remaining: null, replayedEvents: [], paused: true };
  const q = readAlmQueue(dd);
  if (!q.ok) return { ok: false, code: q.code, error: q.error, backup: q.backup || "", processed: 0, failed: [], remaining: 0, replayedEvents: [] };
  const keep = [];
  const completed = [];
  const replayedEvents = [];
  const failed = [];
  const limit = Math.max(1, Math.min(MAX_TASKS, Number(options.limit) || MAX_TASKS));
  let processed = 0;
  for (const t of q.tasks) {
    if (processed >= limit) { keep.push(t); continue; }
    const wasHeld = t.state === "held";
    try {
      if (typeof handler === "function") await handler(t);
      processed++;
      completed.push(t.id);
      const ev = { event: wasHeld ? "replayed" : "completed", taskId: t.id, kind: t.kind, at: nowIso() };
      appendEvent(dd, ev);
      replayedEvents.push(ev);
    } catch (e) {
      const row = { ...t, state: "held", attempts: (Number(t.attempts) || 0) + 1, lastError: redactTaskError(e) };
      keep.push(row);
      failed.push({ id: t.id, error: row.lastError });
      appendEvent(dd, { event: "failed", taskId: t.id, attempts: row.attempts, error: row.lastError });
    }
  }
  try { writeQueue(dd, keep); }
  catch (e) { return { ok: false, code: "queue-write-failed", error: String((e && e.message) || e).slice(0, 160), processed, failed, remaining: q.tasks.length, replayedEvents }; }
  return { ok: true, processed, completed, failed, remaining: keep.length, replayedEvents, replayedCount: replayedEvents.filter((x) => x.event === "replayed").length };
}

export function readAlmTaskEvents(dataDir, limit = 200) {
  const dd = resolveDataDir(dataDir);
  const file = queuePaths(dd).events;
  try {
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
    const n = Math.max(1, Math.min(MAX_EVENT_READ, Number(limit) || 200));
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}
