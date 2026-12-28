// 1.5.6 D1：GUI 存储与清理 API（真实 gui-server 子进程）。
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { sweepArgs } from "../engine/sweep-schedule.mjs";
import { runSweep } from "../engine/sweep.mjs";

const root = mkdtempSync(join(tmpdir(), "am-sweepgui-"));
const data = join(root, "data");
const proj = join(root, "proj");
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });
const server = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
const port = 14800 + Math.floor(Math.random() * 1000);
const child = spawn(process.execPath, [server, "--port", String(port), "--data-dir", data, "--project", proj], {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const base = `http://127.0.0.1:${port}`;
let token = "";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, opts) => {
  const headers = Object.assign({}, token ? { authorization: "Bearer " + token } : {}, (opts && opts.headers) || {});
  const r = await fetch(base + path, Object.assign({}, opts, { headers }));
  let body = null;
  try {
    body = await r.json();
  } catch {}
  return { status: r.status, body };
};
const post = (path, obj) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(obj),
  });

try {
  const trashDir = join(data, "trash");
  const trashEntry = join(trashDir, "deep-expired");
  mkdirSync(trashEntry, { recursive: true });
  writeFileSync(join(trashEntry, "old.bin"), "old\n", "utf8");
  writeFileSync(join(trashDir, "index.json"), JSON.stringify({ "deep-expired": { at: new Date().toISOString() } }) + "\n", "utf8");
  const engineDeep = runSweep({
    dataDir: data,
    osTmp: false,
    mode: "deep",
    dryRun: false,
    now: Date.now() + 4 * 86400000,
    projects: [proj],
  });
  // 1.6.0 修复轮 F9（P2-3）：engineDeep 用未来 now 触发 trash 过期，会把 state.lastDeepAt 写成 4 天后；
  // GUI 启动时 deepSweepDue 会把它当“跨日”自动 spawn 无 projects 的 deep 子进程，与下面带 projects 的排队抢锁（偶发 30s 超时）。
  // 这里把 state 的 lastDeepAt/lastRun 归一为当前时间（模拟“今天已深扫过”），GUI 启动不再自动 spawn。
  const statePath = join(data, "tmp", "cleanup", "state.json");
  const st0 = JSON.parse(readFileSync(statePath, "utf8"));
  const nowIso = new Date().toISOString();
  st0.lastDeepAt = nowIso;
  st0.lastRun = nowIso;
  writeFileSync(statePath, JSON.stringify(st0, null, 2) + "\n", "utf8");
  check(
    "deep 引擎删除过期 trash",
    engineDeep.ok === true && !existsSync(trashEntry),
    JSON.stringify({ ok: engineDeep.ok, deleted: engineDeep.deleted, exists: existsSync(trashEntry) }),
  );

  let ready = false;
  for (let i = 0; i < 50; i++) {
    try {
      token = readFileSync(join(data, "http.token"), "utf8").trim();
    } catch {}
    try {
      const r = await fetch(base + "/api/health", { headers: token ? { authorization: "Bearer " + token } : {} });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(120);
  }
  check("GUI 启动", ready, base);
  if (!ready) throw new Error("gui-server 未就绪");

  const st = await api("/api/sweep/status");
  check("sweep 状态", st.status === 200 && st.body.ok === true && st.body.sizes && st.body.config, JSON.stringify(st.body).slice(0, 160));

  const noConfirm = await post("/api/sweep/config", { set: { trashDays: 2 } });
  check("config 需 confirm", noConfirm.status === 400, String(noConfirm.status));

  const cfg = await post("/api/sweep/config", { confirm: true, set: { trashDays: 2, tmpTtlHours: 1 } });
  check("config 保存", cfg.status === 200 && cfg.body.ok === true, JSON.stringify(cfg.body).slice(0, 160));

  const noRun = await post("/api/sweep/run", { dryRun: true });
  check("run 需 confirm", noRun.status === 400, String(noRun.status));

  const dry = await post("/api/sweep/run", { confirm: true, dryRun: true, mode: "fast" });
  check("run 预演", dry.status === 200 && dry.body.ok === true && typeof dry.body.scanned === "number", JSON.stringify(dry.body).slice(0, 200));

  const noToken = await fetch(base + "/api/sweep/status");
  check("缺 token 401", noToken.status === 401, String(noToken.status));
  const noOrigin = await api("/api/sweep/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true, set: { trashDays: 2 } }),
  });
  check("缺 origin 403", noOrigin.status === 403, String(noOrigin.status));
  const badCfg = await post("/api/sweep/config", { confirm: true, set: { trashDays: 9999 } });
  check("config 越界 400", badCfg.status === 400, String(badCfg.status));

  const tmpDir = join(data, "tmp", "opencode");
  const orphan = join(tmpDir, "test-1234-" + "a".repeat(32));
  mkdirSync(orphan, { recursive: true });
  const orphanFile = join(orphan, "x.tmp");
  writeFileSync(orphanFile, "old\n", "utf8");
  const oldDate = new Date(Date.now() - 2 * 3600 * 1000);
  utimesSync(orphanFile, oldDate, oldDate);
  utimesSync(orphan, oldDate, oldDate);
  const clean = await post("/api/sweep/run", { confirm: true, mode: "fast", dryRun: false });
  check(
    "真删旧孤儿 tmp",
    clean.status === 200 && clean.body.ok === true && clean.body.deleted >= 1 && !existsSync(orphan),
    JSON.stringify({ deleted: clean.body.deleted, exists: existsSync(orphan) }),
  );

  const args = sweepArgs(data, { mode: "deep", projects: [proj] });
  const pi = args.indexOf("--projects");
  check(
    "deep CLI 参数含 projects",
    pi >= 0 && String(args[pi + 1] || "").includes(proj),
    JSON.stringify(args).slice(0, 240),
  );

  const badProjects = await post("/api/sweep/run", {
    confirm: true,
    mode: "deep",
    dryRun: false,
    projects: [join(root, "no-such-project")],
  });
  check(
    "deep 无效 projects 400",
    badProjects.status === 400 && /projects/.test(String(badProjects.body && badProjects.body.error)),
    JSON.stringify(badProjects.body).slice(0, 140),
  );

  const beforeDeep = Date.now() - 1;
  const t0 = Date.now();
  const deep = await post("/api/sweep/run", { confirm: true, mode: "deep", dryRun: false, projects: [proj] });
  const elapsed = Date.now() - t0;
  check(
    "deep 排队并保留范围",
    deep.status === 200 && deep.body.queued === true && deep.body.projects === 1 && elapsed < 3000,
    JSON.stringify({ queued: deep.body.queued, projects: deep.body.projects, elapsed }),
  );

  let deepState = null;
  for (let i = 0; i < 300; i++) {
    const s = await api("/api/sweep/status");
    deepState = s.body.state || null;
    // 1.6.0 修复轮 F9（P2-3）：必须等到“带 projects 的 deep”写回（同时含 lastMode/lastDeepAt/lastProjects），
    // 避免读到其它清理（fast 或自动 deep）的旧 state 误判通过/失败。
    if (
      deepState &&
      deepState.lastMode === "deep" &&
      Date.parse(deepState.lastDeepAt || "") >= beforeDeep &&
      Array.isArray(deepState.lastProjects) &&
      deepState.lastProjects.some((p) => String(p).includes("am-sweepgui"))
    )
      break;
    await wait(100);
  }
  check(
    "deep 后台执行（lastDeepAt）",
    !!deepState && deepState.lastMode === "deep" && Date.parse(deepState.lastDeepAt || "") >= beforeDeep,
    JSON.stringify(deepState || {}).slice(0, 200),
  );
  check(
    "deep 按 projects 范围",
    !!deepState && Array.isArray(deepState.lastProjects) && deepState.lastProjects.some((p) => String(p).includes("am-sweepgui")),
    JSON.stringify((deepState && deepState.lastProjects) || []),
  );

  const deep2 = await post("/api/sweep/run", { confirm: true, mode: "deep", dryRun: false, projects: [proj] });
  check("重复排队不报错", deep2.status === 200 && deep2.body.queued === true, String(deep2.status));

  const old = await api("/api/skills");
  check("旧 API 410", old.status === 410, String(old.status));
} finally {
  try {
    child.kill();
  } catch {}
  await wait(300);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SWEEP GUI OK(" + pass + ")");
