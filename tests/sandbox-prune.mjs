// 1.5.6 A6：测试沙箱回收（保留最近 5；失败优先；旧无主目录清理；链接不删；无标记拒绝）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markSandboxRoot, writeRunState, pruneSandboxes } from "../engine/sandbox-prune.mjs";

const root = mkdtempSync(join(tmpdir(), "am-prune-"));
const base = join(root, ".test-sandbox");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

function makeRun(name, hoursAgo, { failed = false, noState = false, exitCodeNull = false, running = false } = {}) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  if (!noState) {
    const state = {
      runId: name,
      startedAt: new Date(Date.now() - hoursAgo * 3600000 - 60000).toISOString(),
      status: running ? "running" : failed || exitCodeNull ? "fail" : "ok",
    };
    if (!running) state.finishedAt = new Date(Date.now() - hoursAgo * 3600000).toISOString();
    state.exitCode = exitCodeNull ? null : failed ? 1 : 0;
    if (running) {
      state.pid = process.pid;
      state.procStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
    }
    writeFileSync(join(dir, ".alm-run.json"), JSON.stringify(state));
  }
  const t = new Date(Date.now() - hoursAgo * 3600000);
  utimesSync(dir, t, t);
  return dir;
}

try {
  check("标记创建", markSandboxRoot(base) === true && existsSync(join(base, ".alm-sandbox")), "");
  makeRun("run-f1", 8 * 24, { failed: true });
  makeRun("run-f2", 9 * 24, { failed: true });
  makeRun("run-null", 2 * 24, { exitCodeNull: true });
  makeRun("run-run", 1, { running: true });
  for (const d of [1, 2, 3, 4, 5, 8, 10, 12]) makeRun("run-ok-" + d, d * 24);
  makeRun("run-legacy", 30 * 24, { noState: true });
  makeRun("run-fresh", 1 / 60, { noState: true });
  makeRun("run-old-orphan", 48, { noState: true });
  const zombie = join(base, "run-zombie");
  mkdirSync(zombie, { recursive: true });
  writeFileSync(
    join(zombie, ".alm-run.json"),
    JSON.stringify({ runId: "run-zombie", status: "running", pid: 999999, procStartedAt: new Date().toISOString() }),
  );
  const zTime = new Date(Date.now() - 30 * 24 * 3600000);
  utimesSync(zombie, zTime, zTime);

  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  let linkMade = false;
  try {
    symlinkSync(outside, join(base, "run-link"), "junction");
    linkMade = true;
  } catch {}

  const r = pruneSandboxes(base, { keep: 5, failKeep: 3, maxAgeDays: 7 });
  check("保留 5 个", r.kept.length === 5, JSON.stringify(r.kept));
  check("失败现场优先保留", r.kept.includes("run-f1") && r.kept.includes("run-f2"), JSON.stringify(r.kept));
  check("exitCode null 视为失败保留", r.kept.includes("run-null"), JSON.stringify(r.kept));
  check("旧无主目录删除", r.removed.includes("run-legacy"), JSON.stringify(r.removed));
  check("超 7 天成功目录删除", r.removed.includes("run-ok-12") && r.removed.includes("run-ok-10"), JSON.stringify(r.removed));
  check("5 分钟内无状态目录保留", existsSync(join(base, "run-fresh")), "");
  check("超过 5 分钟无状态目录删除", !existsSync(join(base, "run-old-orphan")), "");
  check("zombie running 可回收", !existsSync(zombie), "");
  check("非保留目录删除", !existsSync(join(base, "run-ok-5")), "");
  check("running 目录保留", existsSync(join(base, "run-run")), "");
  if (linkMade) check("链接不删", existsSync(join(base, "run-link")), "");
  const r2 = pruneSandboxes(base, { keep: 5, failKeep: 3, maxAgeDays: 7 });
  check("二次 prune 仍 5", r2.kept.length === 5 && r2.ok === true, JSON.stringify(r2.kept));

  const noMarker = join(root, "no-marker");
  mkdirSync(join(noMarker, "run-x"), { recursive: true });
  const r3 = pruneSandboxes(noMarker);
  check("无标记拒绝且不删", r3.ok === false && existsSync(join(noMarker, "run-x")), JSON.stringify(r3));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SANDBOX PRUNE OK(" + pass + ")");
