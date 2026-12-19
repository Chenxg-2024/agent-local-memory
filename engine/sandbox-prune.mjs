// 1.5.6 A6：测试沙箱回收（保留最近 5 次；失败现场优先；旧无状态目录清理）。
import {
  existsSync,
  mkdirSync,
  readdirSync,
  lstatSync,
  statSync,
  rmSync,
  readFileSync,
  writeFileSync,
  renameSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";

const MARKER = "agent-memory test sandbox";
const MIN_ORPHAN_AGE_MS = 5 * 60000;

export function markSandboxRoot(baseDir) {
  try {
    mkdirSync(baseDir, { recursive: true });
    const flag = join(baseDir, ".alm-sandbox");
    if (!existsSync(flag)) writeFileSync(flag, MARKER + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

export function writeRunState(runDir, patch = {}) {
  try {
    mkdirSync(runDir, { recursive: true });
    const file = join(runDir, ".alm-run.json");
    let st = {};
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) st = parsed;
    } catch {}
    const next = { ...st, ...patch };
    const tmp = file + ".tmp-" + process.pid;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function insideBase(dir, base) {
  try {
    const d = realpathSync(dir).replace(/\\/g, "/").toLowerCase();
    const b = realpathSync(base).replace(/\\/g, "/").toLowerCase();
    return d !== b && d.startsWith(b + "/");
  } catch {
    return false;
  }
}

function failedState(st) {
  if (!st || typeof st !== "object") return true;
  if (st.status === "fail" || st.status === "crashed") return true;
  if (st.status === "running") return true; // 无存活 pid 的 running 由调用方降级为失败
  if (st.finishedAt && (st.exitCode === null || st.exitCode === undefined)) return true;
  if (st.exitCode !== undefined && st.exitCode !== null && Number(st.exitCode) !== 0) return true;
  return false;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

/**
 * 保留最近 keep 次（失败优先最多 failKeep）；
 * - 无状态目录：1 天内不删（防并发/瞬态），旧的直接删；
 * - 有状态且 >maxAgeDays 删；失败现场最多保留 2×maxAgeDays 后降级删除；
 * - 读状态非 ENOENT 错误、stat 失败、链接：跳过。
 */
export function pruneSandboxes(baseDir, { keep = 5, failKeep = 3, maxAgeDays = 7, now = Date.now() } = {}) {
  const result = { ok: true, kept: [], removed: [], skipped: [] };
  const marker = join(baseDir, ".alm-sandbox");
  if (!existsSync(marker)) return { ...result, ok: false, error: "no-marker" };
  let markerText = "";
  try {
    markerText = readFileSync(marker, "utf8").trim();
  } catch {
    return { ...result, ok: false, error: "marker-unreadable" };
  }
  if (markerText !== MARKER) return { ...result, ok: false, error: "bad-marker" };
  const dirs = [];
  for (const e of readdirSync(baseDir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const dir = join(baseDir, e.name);
    let st = null;
    let hasState = false;
    let readError = false;
    try {
      st = JSON.parse(readFileSync(join(dir, ".alm-run.json"), "utf8"));
      hasState = true;
    } catch (err) {
      if (err && err.code === "ENOENT") hasState = false;
      else {
        hasState = true;
        st = null;
      }
    }
    let mtime = 0;
    let statError = false;
    try {
      mtime = statSync(dir).mtimeMs;
    } catch {
      statError = true;
    }
    const running = !!(
      hasState &&
      st &&
      st.status === "running" &&
      Number(st.pid) > 0 &&
      pidAlive(Number(st.pid)) &&
      mtime > 0 &&
      now - mtime < 24 * 3600000
    );
    const failed = hasState ? running ? false : failedState(st) : false;
    dirs.push({
      dir,
      name: e.name,
      st,
      hasState,
      mtime,
      failed,
      skip: statError || mtime === 0,
      running,
    });
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  const kept = new Set();
  let failCount = 0;
  for (const d of dirs) {
    if (!d.failed || d.running || d.skip || failCount >= failKeep || kept.size >= keep) continue;
    kept.add(d.dir);
    failCount++;
  }
  for (const d of dirs) {
    if (kept.size >= keep) break;
    if (d.skip) continue;
    kept.add(d.dir);
  }
  for (const d of dirs) {
    if (kept.has(d.dir)) {
      result.kept.push(d.name);
      continue;
    }
    if (d.skip) {
      result.skipped.push(d.name);
      continue;
    }
    const age = now - d.mtime;
    let removable = false;
    if (!d.hasState) {
      removable = age > MIN_ORPHAN_AGE_MS;
    } else if (d.running) {
      removable = false;
    } else {
      removable = true;
    }
    if (!removable) {
      result.skipped.push(d.name);
      continue;
    }
    try {
      if (lstatSync(d.dir).isSymbolicLink()) {
        result.skipped.push(d.name);
        continue;
      }
      if (!insideBase(d.dir, baseDir)) {
        result.skipped.push(d.name);
        continue;
      }
      rmSync(d.dir, { recursive: true, force: true });
      result.removed.push(d.name);
    } catch {
      result.skipped.push(d.name);
    }
  }
  return result;
}
