// 1.5.3：自动蒸馏调度。P5→P4 先做质量门；P4+ 复用 distillLadder。
// 默认 apply 到 P1（项目级）；P0 只候选。支持 runId/限流/undo。
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { distillLadder } from "./habits.mjs";
import { qualityScore } from "./capture.mjs";

const DAY = 86400000;

function lockPath(dir) {
  return join(dir || join(homedir(), ".agent-memory"), "locks", "autodistill.lock");
}

function acquireLock(file, now = Date.now()) {
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    if (existsSync(file)) {
      const raw = Number(readFileSync(file, "utf8").trim()) || 0;
      if (raw && now - raw < 30 * 60000) return false;
    }
    writeFileSync(file, String(now), "utf8");
    return true;
  } catch {
    return false;
  }
}

function releaseLock(file) {
  try {
    unlinkSync(file);
  } catch {}
}

function runIdOf(now = Date.now()) {
  return "run-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 6);
}

/** 自动蒸馏：mode=off|candidates|apply；candidates 只出计划，apply 写 P4/P3/P2/P1。
 *  p5Only=true 时只做 P5→P4（轻量自动触发用；不跑 P4+ 阶梯，P0 永不自动晋升）。 */
export async function runAutoDistill(mem, { mode = "candidates", max = 20, lockDir, now = Date.now(), p5Only = false } = {}) {
  const runId = runIdOf(now);
  const result = { ok: true, runId, mode, p5Only, promoted: 0, candidates: 0, ladder: null, locked: false, skipped: 0 };
  if (mode === "off") return { ...result, skipped: 1 };
  const file = lockPath(lockDir);
  if (!acquireLock(file, now)) return { ...result, ok: false, locked: true, error: "autodistill 正在运行（锁未释放）" };
  try {
    const promoted = [];
    for (const [id, rec] of mem.store.map.entries()) {
      if (promoted.length >= Math.max(1, Number(max) || 20)) break;
      if (!id.startsWith("mem:") || !rec || typeof rec !== "object") continue;
      if (Number(rec.priority) !== 5) continue;
      const tags = Array.isArray(rec.tags) ? rec.tags : [];
      const isAuto = tags.some((t) => String(t).toLowerCase() === "auto-capture");
      if (tags.includes("rejected")) continue;
      if (!isAuto && !tags.includes("p5")) continue;
      if (rec.ephemeral === true && Number(rec.expiresAt) > 0 && Number(rec.expiresAt) <= now) continue;
      const score = qualityScore(rec.text);
      if (score < 6) {
        result.skipped++;
        continue;
      }
      if (mode !== "apply") {
        result.candidates++;
        continue;
      }
      const patch = {
        priority: 4,
        tags: [...new Set([...tags, "p4", "promoted", "run:" + runId])],
      };
      if (isAuto) {
        // 自动捕获条目保留有效期（≤7 天）与 auto-capture 标签，过期仍由清理规则回收。
        patch.ephemeral = rec.ephemeral === true;
        patch.expiresAt = Number(rec.expiresAt) || 0;
      } else {
        patch.ephemeral = false;
        patch.expiresAt = 0;
      }
      const r = await mem.updateRecord(id, patch);
      if (r && r.ok) {
        result.promoted++;
        promoted.push(id);
      } else {
        result.skipped++;
      }
    }
    // P4→P3→P2→P1；P0 只候选。apply 时由 distillLadder 写库。p5Only 不跑阶梯。
    if (!p5Only) {
      result.ladder = await distillLadder(mem, { apply: mode === "apply", autoP0: false, minSources: 2, minP3: 2, minP2: 2 });
    }
    const logDir = join(lockDir || join(homedir(), ".agent-memory"), "logs", "autodistill");
    try {
      mkdirSync(logDir, { recursive: true });
      appendFileSync(join(logDir, runId + ".jsonl"), JSON.stringify({ ts: now, runId, mode, p5Only, promoted: promoted.length, candidates: result.candidates, ladder: result.ladder }) + "\n", "utf8");
    } catch {}
    return { ...result, promoted, p0Candidates: (result.ladder && result.ladder.candidatesP0) || [] };
  } finally {
    releaseLock(file);
  }
}

/** 回滚一次 run：删除/降级带 run:<id> 的产物。 */
export async function undoAutoDistill(mem, runId) {
  const key = "run:" + String(runId || "");
  const ids = [];
  for (const [id, rec] of mem.store.map.entries()) {
    if (!id.startsWith("mem:") || !rec || !Array.isArray(rec.tags)) continue;
    if (rec.tags.includes(key)) ids.push(id);
  }
  let removed = 0;
  for (const id of ids) {
    const r = await mem.forget(id);
    if (r && r.ok) removed++;
  }
  return { ok: true, runId, removed, ids: ids.slice(0, 20) };
}

export async function autoDistillStatus(mem, { lockDir } = {}) {
  const file = lockPath(lockDir);
  let locked = false;
  try {
    if (existsSync(file)) {
      const raw = Number(readFileSync(file, "utf8").trim()) || 0;
      locked = Boolean(raw && Date.now() - raw < 30 * 60000);
    }
  } catch {}
  let p5 = 0;
  let p4 = 0;
  for (const rec of mem.store.map.values()) {
    if (!rec || typeof rec !== "object") continue;
    if (Number(rec.priority) === 5) p5++;
    if (Number(rec.priority) === 4) p4++;
  }
  return { ok: true, locked, p5, p4 };
}
