// 1.5.6 A4：清理调度（不阻塞宿主；12h 快扫 + 跨日深扫由 GUI/启动触发）。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sweepPaths } from "./sweep.mjs";

export const FAST_INTERVAL_MS = 12 * 3600000;
export const ATTEMPT_WATCHDOG_MS = 10 * 60000;
// 1.6.0 修复轮 F9（P2-3）：清理锁被其他进程占用时 CLI 的专用退出码（不是失败，不记 spawnErrors/退避）。
export const SWEEP_EXIT_LOCKED = 75;

function readState(dataDir) {
  try {
    return JSON.parse(readFileSync(sweepPaths(dataDir).state, "utf8"));
  } catch {
    return {};
  }
}

function writeState(dataDir, state) {
  const file = sweepPaths(dataDir).state;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

/** 距上次快扫是否已到 12h；无记录视为到期；时钟回拨（last 远超 now）视为无效。 */
export function sweepDue(dataDir, { now = Date.now(), intervalMs = FAST_INTERVAL_MS } = {}) {
  const st = readState(dataDir);
  const last = Date.parse(st.lastFastAt || st.lastRun || "") || 0;
  if (last > now + 60000) return { due: true, last: 0 };
  return { due: !last || now - last >= intervalMs, last };
}

/** 跨日深扫是否到期（仅 GUI 常驻/启动调用）；退避期内不触发。 */
export function deepSweepDue(dataDir, { now = Date.now() } = {}) {
  const st = readState(dataDir);
  const retryAt = Date.parse(st.nextRetryAt || "") || 0;
  if (retryAt > now) return { due: false, retryAt: st.nextRetryAt };
  const last = Date.parse(st.lastDeepAt || "") || 0;
  if (!last) return { due: true };
  // 未来时间（时钟回拨/测试注入）与 sweepDue 一致：视为无效记录、到期。否则会被当成“跨日”反复触发。
  if (last > now + 60000) return { due: true, last: 0 };
  return { due: new Date(last).toDateString() !== new Date(now).toDateString() };
}

/** 失败退避：1m、2m、4m…上限 1h。 */
export function backoffMs(errors) {
  const n = Math.max(1, Number(errors) || 1);
  return Math.min(3600000, 60000 * Math.pow(2, Math.min(6, n - 1)));
}

/** 记录 spawn/子进程失败，写入退避时间，防每轮重试风暴。 */
export function recordSpawnFailure(dataDir, { now = Date.now(), error = "" } = {}) {
  const st = readState(dataDir);
  st.spawnErrors = (Number(st.spawnErrors) || 0) + 1;
  st.lastSpawnError = String(error).slice(0, 200);
  st.nextRetryAt = new Date(now + backoffMs(st.spawnErrors)).toISOString();
  writeState(dataDir, st);
  return st;
}

/** 成功：清零失败计数与退避。 */
function recordSpawnSuccess(dataDir) {
  const st = readState(dataDir);
  st.spawnErrors = 0;
  delete st.nextRetryAt;
  delete st.lastSpawnError;
  writeState(dataDir, st);
}

/** 读取项目注册表（projects.json 优先，兼容 project-meta.json），供 deep sweep 自动带项目。 */
export function loadProjectPaths(dataDir) {
  const base = sweepPaths(dataDir).dataDir;
  for (const file of [join(base, "projects.json"), join(base, "project-meta.json")]) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw.projects)
          ? raw.projects
          : raw.projects && typeof raw.projects === "object"
            ? Object.values(raw.projects)
            : [];
      return list.map((x) => (typeof x === "string" ? x : x && x.path)).filter((x) => typeof x === "string" && x.trim());
    } catch {}
  }
  return [];
}

/** 构造 CLI 参数（纯函数，供单测验证 --projects 传递）。 */
export function sweepArgs(dataDir, { mode = "fast", projects } = {}) {
  const p = sweepPaths(dataDir);
  const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
  const args = [cli, "sweep", mode === "deep" ? "" : "--fast", "--data-dir", p.dataDir, "--json"].filter(Boolean);
  if (mode === "deep") {
    const list = Array.isArray(projects) && projects.length ? projects : loadProjectPaths(p.dataDir);
    if (list.length) args.push("--projects", list.join(","));
  }
  return args;
}

/** 异步 spawn CLI；detached + unref；监听 error/exit，失败记录并去重。 */
export function spawnSweep(dataDir, { mode = "fast", onExit, projects } = {}) {
  const p = sweepPaths(dataDir);
  try {
    const args = sweepArgs(dataDir, { mode, projects });
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    let failed = false;
    const fail = (msg) => {
      if (failed) return;
      failed = true;
      try {
        recordSpawnFailure(p.dataDir, { error: msg });
      } catch {}
    };
    child.once("error", (err) => fail(String((err && err.message) || err)));
    child.once("exit", (code) => {
      if (code === SWEEP_EXIT_LOCKED) {
        // 1.6.0 修复轮 F9（P2-3）：已有清理任务持锁，本子进程早退未写 state 属正常跳过；不记失败、不退避。
      } else if (code !== 0) {
        fail("exit=" + code);
      } else {
        try {
          const st = readState(p.dataDir);
          const last = Date.parse((mode === "deep" ? st.lastDeepAt : st.lastFastAt) || "") || 0;
          if (!last || Date.now() - last > 60000) fail("no-state");
          else recordSpawnSuccess(p.dataDir);
        } catch {}
      }
      if (typeof onExit === "function") {
        try {
          onExit(code);
        } catch {}
      }
    });
    child.unref();
    return { ok: true, pid: child.pid, mode };
  } catch (err) {
    try {
      recordSpawnFailure(p.dataDir, { error: String((err && err.message) || err) });
    } catch {}
    return { ok: false, mode, error: String((err && err.message) || err) };
  }
}

/**
 * 达到 12h 且不在退避/挂起期才触发。
 * lastAttemptAt 是 claim：子进程未在 watchdog 内写成功记录时，不再重复 spawn。
 */
export function maybeSweep(dataDir, { now = Date.now(), mode = "fast", onExit } = {}) {
  const st = readState(dataDir);
  const retryAt = Date.parse(st.nextRetryAt || "") || 0;
  if (retryAt > now) return { skipped: true, retryAt: st.nextRetryAt };
  const lastAttempt = Date.parse(st.lastAttemptAt || "") || 0;
  const lastSuccess = Date.parse((mode === "deep" ? st.lastDeepAt : st.lastFastAt) || "") || 0;
  if (lastAttempt && now - lastAttempt < ATTEMPT_WATCHDOG_MS && lastAttempt > lastSuccess) {
    return { skipped: true, attempting: true };
  }
  const d = sweepDue(dataDir, { now });
  if (!d.due) return { skipped: true, last: d.last };
  st.lastAttemptAt = new Date(now).toISOString();
  writeState(dataDir, st);
  return spawnSweep(dataDir, { mode, onExit });
}
