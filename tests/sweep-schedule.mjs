// 1.5.6 A4：12h 快扫调度与不阻塞触发。
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSandbox, resolveDataDir } from "../engine/paths.mjs";
import { sweepPaths } from "../engine/sweep.mjs";
import { sweepDue, deepSweepDue, maybeSweep, recordSpawnFailure, backoffMs, loadProjectPaths, ATTEMPT_WATCHDOG_MS, FAST_INTERVAL_MS, SWEEP_EXIT_LOCKED } from "../engine/sweep-schedule.mjs";

const root = mkdtempSync(join(tmpdir(), "am-sched-"));
openSandbox(root);
const dd = resolveDataDir();
const stateFile = join(dd, "tmp", "cleanup", "state.json");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

try {
  check("无 state 视为到期", sweepDue(dd).due === true, "");
  check("12h 常量", FAST_INTERVAL_MS === 12 * 3600000, String(FAST_INTERVAL_MS));

  writeFileSync(join(dd, "projects.json"), JSON.stringify({ projects: [{ path: "C:\\demo-a" }, { path: "C:\\demo-b" }] }));
  check("项目注册表读取", JSON.stringify(loadProjectPaths(dd)) === JSON.stringify(["C:\\demo-a", "C:\\demo-b"]), JSON.stringify(loadProjectPaths(dd)));
  writeFileSync(join(dd, "projects.json"), JSON.stringify({ projects: ["C:\\demo-c"] }));
  check("项目注册表字符串兼容", JSON.stringify(loadProjectPaths(dd)) === JSON.stringify(["C:\\demo-c"]), "");

  mkdirSync(join(dd, "tmp", "cleanup"), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ lastFastAt: new Date().toISOString() }));
  check("1 小时内不到期", sweepDue(dd).due === false, "");

  const fresh = maybeSweep(dd);
  check("未到期不 spawn", fresh.skipped === true, JSON.stringify(fresh));

  check("退避 1m/2m/上限 1h", backoffMs(1) === 60000 && backoffMs(2) === 120000 && backoffMs(10) === 3600000, "");
  const stFail = recordSpawnFailure(dd, { now: Date.now(), error: "test" });
  check("失败写退避", stFail.spawnErrors === 1 && !!stFail.nextRetryAt, JSON.stringify(stFail));
  check("退避期内跳过", maybeSweep(dd, { now: Date.parse(stFail.nextRetryAt) - 1 }).skipped === true, "");
  const stReset = JSON.parse(readFileSync(stateFile, "utf8"));
  delete stReset.nextRetryAt;
  stReset.spawnErrors = 0;
  writeFileSync(stateFile, JSON.stringify(stReset));

  const oldTs = Date.now() - 13 * 3600000;
  writeFileSync(stateFile, JSON.stringify({ lastFastAt: new Date(oldTs).toISOString() }));
  check("13 小时到期", sweepDue(dd).due === true, "");
  check("watchdog 常量 10m", ATTEMPT_WATCHDOG_MS === 10 * 60000, String(ATTEMPT_WATCHDOG_MS));

  const stClaim = JSON.parse(readFileSync(stateFile, "utf8"));
  stClaim.lastAttemptAt = new Date().toISOString();
  writeFileSync(stateFile, JSON.stringify(stClaim));
  const rClaim = maybeSweep(dd);
  check("claim 挂起期不重复 spawn", rClaim.skipped === true && rClaim.attempting === true, JSON.stringify(rClaim));
  const stClear = JSON.parse(readFileSync(stateFile, "utf8"));
  delete stClear.lastAttemptAt;
  writeFileSync(stateFile, JSON.stringify(stClear));

  const t0 = Date.now();
  let exitResolve;
  let exitCode = null;
  const exited = new Promise((resolve) => {
    exitResolve = resolve;
  });
  const r = maybeSweep(dd, {
    onExit: (code) => {
      exitCode = code;
      exitResolve();
    },
  });
  const elapsed = Date.now() - t0;
  check("到期触发 spawn", r.ok === true && typeof r.pid === "number", JSON.stringify(r));
  check("触发不阻塞", elapsed < 500, elapsed + "ms");

  const finished = await Promise.race([
    exited.then(() => true),
    new Promise((res) => setTimeout(() => res(false), 8000)),
  ]);
  check("子进程已结束", finished, String(r.pid));
  check("子进程退出码 0", exitCode === 0, String(exitCode));
  const stAfter = JSON.parse(readFileSync(stateFile, "utf8"));
  check("spawn 后 state 更新", Date.parse(stAfter.lastFastAt) > oldTs, JSON.stringify(stAfter));

  // 1.6.0 修复轮 F9（P2-3）：清理锁被占用（locked:true）→ CLI 专用退出码 75 → 不记 spawnErrors/no-state、不写退避。
  const lockFile = join(dd, "tmp", "cleanup", ".lock");
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
  writeFileSync(stateFile, JSON.stringify({ lastFastAt: new Date(oldTs).toISOString() }), "utf8");
  let lockedExit = null;
  let lockedResolve;
  const lockedDone = new Promise((resolve) => {
    lockedResolve = resolve;
  });
  const rLocked = maybeSweep(dd, {
    onExit: (code) => {
      lockedExit = code;
      lockedResolve();
    },
  });
  const lockedFinished = await Promise.race([
    lockedDone.then(() => true),
    new Promise((res) => setTimeout(() => res(false), 8000)),
  ]);
  const stLocked = JSON.parse(readFileSync(stateFile, "utf8"));
  check(
    "锁被占用走专用退出码 75 不记失败",
    rLocked.ok === true && lockedFinished && lockedExit === SWEEP_EXIT_LOCKED && !stLocked.spawnErrors && !stLocked.nextRetryAt && !stLocked.lastSpawnError,
    JSON.stringify({ exit: lockedExit, finished: lockedFinished, spawnErrors: stLocked.spawnErrors, nextRetryAt: stLocked.nextRetryAt, lastSpawnError: stLocked.lastSpawnError }),
  );
  try {
    rmSync(lockFile, { force: true });
  } catch {}

  const fixed = Date.parse("2026-12-12T12:00:00Z");
  writeFileSync(stateFile, JSON.stringify({}));
  check("deep 无记录视为到期", deepSweepDue(dd, { now: fixed }).due === true, "");
  writeFileSync(stateFile, JSON.stringify({ lastDeepAt: "2026-12-12T11:00:00Z" }));
  check("当日深扫过不到期", deepSweepDue(dd, { now: fixed }).due === false, "");
  writeFileSync(stateFile, JSON.stringify({ lastDeepAt: "2026-12-12T11:00:00Z", nextRetryAt: "2026-12-12T13:00:00Z" }));
  check("deep 退避期不到期", deepSweepDue(dd, { now: fixed }).due === false, "");
  // 1.6.0 修复轮 F9（P2-3）：未来 lastDeepAt（时钟回拨/测试注入）与 sweepDue 一致按到期处理（返回 last:0）。
  writeFileSync(stateFile, JSON.stringify({ lastDeepAt: "2026-12-15T11:00:00Z" }));
  const futureDue = deepSweepDue(dd, { now: fixed });
  check("deep 未来时间按到期处理", futureDue.due === true && futureDue.last === 0, JSON.stringify(futureDue));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SWEEP SCHEDULE OK(" + pass + ")");
