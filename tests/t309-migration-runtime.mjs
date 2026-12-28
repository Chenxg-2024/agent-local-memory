// Author: Ansel · Chen
// T309 迁移运行时机制测试：版本标记/只读状态/加锁幂等迁移/receipt/后台 worker/启动自检/运行时宿主登记/待重启宿主检测/CLI。
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { VERSION } from "../engine/version.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import {
  MIGRATION_TARGET_VERSION, MIGRATION_MARKER_FILE, MIGRATION_RECEIPT_FILE, MIGRATION_LOCK_FILE, RUNTIME_HOSTS_FILE,
  readMigrationMarker, readMigrationTargetVersion, readMigrationReceipt, readMigrationStatus, writeMigrationMarker,
  runMigrationRuntime, acquireMigrationLock, startBackgroundMigration, startupSelfCheckMigration,
  registerRuntimeHost, touchRuntimeHost, listRuntimeHosts, readInstallTime, detectPendingHosts, recheckPendingHosts,
  parseTimeMs, isManagedHostCommand, listOsProcesses,
} from "../engine/migration-runtime.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "engine", "cli.mjs");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 240) : "")); if (!ok) fail++; };
const tmp = mkdtempSync(join(tmpdir(), "t309-"));
const listDir = (d) => { try { return readdirSync(d).sort().map((n) => n + ":" + statSync(join(d, n)).size + ":" + statSync(join(d, n)).mtimeMs); } catch { return []; } };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 60000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
const lastJson = (stdout) => { const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean); for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch {} } return null; };
const seedOldStore = async (dataDir, projDir, text) => {
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir });
  const r = await mem.add({ text, kind: "note", dedupeKey: "t309:old:" + text });
  await mem.store.transaction((tx) => {
    const rec = tx.get(r.id);
    tx.set(r.id, { ...rec, projectName: "", runtime: { host: "codex", version: "" } });
    return null;
  });
  try { mem.flush(); } catch {}
  return r.id;
};
try {
  // 1) 读状态：缺标记=只读旧态 pending，且零写（不建目录/文件）
  const d1 = join(tmp, "d1");
  const before1 = listDir(d1);
  const st1 = readMigrationStatus({ dataDir: d1 });
  const after1 = listDir(d1);
  check("读查询接口 readMigrationStatus（缺标记）：readOnly=true/pending=true/oldState=true/hint 含 pending；不建目录/不写文件（零写）",
    st1.ok === true && st1.readOnly === true && st1.latest === false && st1.pending === true && st1.oldState === true && st1.targetVersion === VERSION && /pending|只读旧态/.test(st1.hint) && existsSync(d1) === false && before1.length === 0 && after1.length === 0,
    JSON.stringify({ st1, exists: existsSync(d1) }));
  check("版本标记常量：MIGRATION_TARGET_VERSION === VERSION；marker 文件字段名 migrationTargetVersion", MIGRATION_TARGET_VERSION === VERSION && MIGRATION_MARKER_FILE === "migration-target.json" && MIGRATION_RECEIPT_FILE === "migration-receipt.json" && MIGRATION_LOCK_FILE === "migration.lock" && RUNTIME_HOSTS_FILE === "runtime-hosts.json", MIGRATION_TARGET_VERSION);

  // 2) 显式加锁幂等迁移（过期+旧格式）：跑一次写 receipt+marker；二次标记最新零写
  const d2 = join(tmp, "d2"), p2 = join(tmp, "p2");
  const oldId = await seedOldStore(d2, p2, "T309 旧格式迁移样本 MIG-A");
  const dry = await runMigrationRuntime({ dataDir: d2, projectDir: p2, apply: false, reason: "test-dry" });
  check("dry-run（apply=false）：pending 只读，不写 marker/receipt/lock、不改 store", dry.ok === true && dry.dryRun === true && dry.wrote === false && dry.pending === true && !existsSync(join(d2, MIGRATION_MARKER_FILE)) && !existsSync(join(d2, MIGRATION_RECEIPT_FILE)) && !existsSync(join(d2, MIGRATION_LOCK_FILE)), JSON.stringify({ dry: { skipped: dry.skipped, pending: dry.pending, wrote: dry.wrote } }));
  const m1 = await runMigrationRuntime({ dataDir: d2, projectDir: p2, apply: true, reason: "test-explicit" });
  const memChk = openMemory({ projectDir: p2, dataDir: d2 });
  memChk.store.refresh(true);
  const recAfter = memChk.store.map.get(oldId);
  const receipt1 = readMigrationReceipt(d2);
  const marker1 = readMigrationMarker(d2);
  check("显式迁移（过期+旧格式）：ran=true/wrote=true；旧记录补 runtime.version=VERSION；marker migrationTargetVersion=VERSION；receipt 含 reason/result/receiptSha256；锁已释放",
    m1.ok === true && m1.ran === true && m1.wrote === true && m1.result.versioned >= 1 && recAfter && recAfter.runtime && recAfter.runtime.version === VERSION && marker1 && marker1.migrationTargetVersion === VERSION && readMigrationTargetVersion(d2) === VERSION &&
    receipt1 && receipt1.ok === true && receipt1.reason === "test-explicit" && receipt1.migrationTargetVersion === VERSION && receipt1.result.versioned >= 1 && /^[0-9a-f]{64}$/.test(receipt1.receiptSha256) && !existsSync(join(d2, MIGRATION_LOCK_FILE)),
    JSON.stringify({ m1: { ran: m1.ran, wrote: m1.wrote, ver: m1.result && m1.result.versioned, receipt: m1.receipt }, marker: marker1 && marker1.migrationTargetVersion, receiptSha: receipt1 && receipt1.receiptSha256 && receipt1.receiptSha256.slice(0, 8) }));
  const st2 = readMigrationStatus({ dataDir: d2 });
  const snap2 = JSON.stringify({ marker: statSync(join(d2, MIGRATION_MARKER_FILE)).mtimeMs, receipt: statSync(join(d2, MIGRATION_RECEIPT_FILE)).mtimeMs, dir: listDir(d2) });
  await new Promise((r) => setTimeout(r, 20));
  const m2 = await runMigrationRuntime({ dataDir: d2, projectDir: p2, apply: true, reason: "test-second" });
  const snap2b = JSON.stringify({ marker: statSync(join(d2, MIGRATION_MARKER_FILE)).mtimeMs, receipt: statSync(join(d2, MIGRATION_RECEIPT_FILE)).mtimeMs, dir: listDir(d2) });
  check("标记最新零写（重复触发幂等）：status latest=true/pending=false；第二次 run 返回 skipped=up-to-date/wrote=false，marker/receipt mtime 与目录文件集合不变、无 lock",
    st2.latest === true && st2.pending === false && st2.hint === "" && m2.ok === true && m2.skipped === true && m2.reason === "up-to-date" && m2.wrote === false && m2.ran !== true && snap2 === snap2b && !existsSync(join(d2, MIGRATION_LOCK_FILE)),
    JSON.stringify({ st2: { latest: st2.latest, pending: st2.pending }, m2: { skipped: m2.skipped, reason: m2.reason, wrote: m2.wrote }, same: snap2 === snap2b }));

  // 2b) --force 显式重跑（标记最新也执行，写新 receipt/marker）
  const m2f = await runMigrationRuntime({ dataDir: d2, projectDir: p2, apply: true, force: true, reason: "test-force" });
  const receipt2f = readMigrationReceipt(d2);
  check("--force 显式重跑：标记最新时 force=true 仍加锁执行 ran=true/wrote=true，receipt reason=test-force，marker 仍最新且锁释放",
    m2f.ok === true && m2f.ran === true && m2f.wrote === true && receipt2f && receipt2f.reason === "test-force" && receipt2f.ok === true && readMigrationTargetVersion(d2) === VERSION && !existsSync(join(d2, MIGRATION_LOCK_FILE)),
    JSON.stringify({ ran: m2f.ran, wrote: m2f.wrote, reason: receipt2f && receipt2f.reason }));

  // 2c) 失败路径：迁移抛错 → 失败 receipt、不写成功 marker、锁释放（migrateImpl 注入）
  const d2e = join(tmp, "d2e"), p2e = join(tmp, "p2e");
  mkdirSync(d2e, { recursive: true }); mkdirSync(p2e, { recursive: true });
  const mErr = await runMigrationRuntime({ dataDir: d2e, projectDir: p2e, apply: true, reason: "test-fail", migrateImpl: async () => { throw new Error("injected-migrate-failure"); } });
  const receiptErr = readMigrationReceipt(d2e);
  const cliFailDir = join(tmp, "d-cli-fail-file");
  writeFileSync(cliFailDir, "not-a-directory", "utf8");
  const cFail = runCli(["migrate", "--json", "--data-dir", cliFailDir, "--project", p2e]);
  const jFail = lastJson(cFail.stdout);
  check("失败路径：注入 mem.migrate 抛错 → ok=false/wrote=false、receipt ok=false 含 error、无成功 marker、锁释放；CLI 在 dataDir 不可用时 exit=1 且 JSON ok=false",
    mErr.ok === false && mErr.wrote === false && String(mErr.error).includes("injected-migrate-failure") && receiptErr && receiptErr.ok === false && String(receiptErr.error).includes("injected-migrate-failure") && !existsSync(join(d2e, MIGRATION_MARKER_FILE)) && !existsSync(join(d2e, MIGRATION_LOCK_FILE)) &&
    cFail.status === 1 && jFail && jFail.ok === false,
    JSON.stringify({ mErr: { ok: mErr.ok, error: mErr.error, wrote: mErr.wrote }, receipt: receiptErr && { ok: receiptErr.ok, error: receiptErr.error }, marker: existsSync(join(d2e, MIGRATION_MARKER_FILE)), lock: existsSync(join(d2e, MIGRATION_LOCK_FILE)), cli: { code: cFail.status, ok: jFail && jFail.ok } }));

  // 3) 并发触发：进程内锁 + 文件锁保证只有一个执行者
  const d3 = join(tmp, "d3"), p3 = join(tmp, "p3");
  await seedOldStore(d3, p3, "T309 并发迁移样本 MIG-B");
  const conc = await Promise.all([runMigrationRuntime({ dataDir: d3, projectDir: p3, apply: true, reason: "conc-1" }), runMigrationRuntime({ dataDir: d3, projectDir: p3, apply: true, reason: "conc-2" }), runMigrationRuntime({ dataDir: d3, projectDir: p3, apply: true, reason: "conc-3" })]);
  const ranCount = conc.filter((x) => x.ran === true).length;
  const skippedCount = conc.filter((x) => x.skipped === true).length;
  const receipt3 = readMigrationReceipt(d3);
  check("并发触发（3 路 Promise.all）：加锁保证仅 1 个 ran=true/wrote=true，其余 skipped（in-process-lock/lock-held/up-to-date）；receipt 存在且结果一致；锁释放",
    ranCount === 1 && skippedCount === 2 && conc.every((x) => x.ok === true) && conc.filter((x) => x.skipped).every((x) => ["in-process-lock", "lock-held", "up-to-date"].includes(x.reason)) && receipt3 && receipt3.ok === true && readMigrationTargetVersion(d3) === VERSION && !existsSync(join(d3, MIGRATION_LOCK_FILE)),
    JSON.stringify({ ran: ranCount, skipped: skippedCount, reasons: conc.map((x) => x.reason || "ran"), rc: receipt3 && receipt3.reason }));

  // 4) 锁：外部新鲜锁阻止迁移；陈旧锁可接管；进程内互斥
  const d4 = join(tmp, "d4"), p4 = join(tmp, "p4");
  await seedOldStore(d4, p4, "T309 锁样本 MIG-C");
  writeFileSync(join(d4, MIGRATION_LOCK_FILE), JSON.stringify({ pid: 999999, token: "ext", at: Date.now() }) + "\n", "utf8");
  const locked = await runMigrationRuntime({ dataDir: d4, projectDir: p4, apply: true, reason: "lock-test" });
  const lockStill = existsSync(join(d4, MIGRATION_LOCK_FILE));
  writeFileSync(join(d4, MIGRATION_LOCK_FILE), JSON.stringify({ pid: 999999, token: "ext-stale", at: Date.now() - 120000 }) + "\n", "utf8");
  const taken = await runMigrationRuntime({ dataDir: d4, projectDir: p4, apply: true, reason: "lock-stale-test" });
  const l1 = acquireMigrationLock(d4, { now: Date.now() + 5000 });
  const l2 = acquireMigrationLock(d4, { now: Date.now() + 5000 });
  const l2b = l1.acquired ? l1.release() : false;
  const l3 = acquireMigrationLock(d4, { now: Date.now() + 6000 });
  if (l3.acquired) l3.release();
  check("锁语义：新鲜外部锁→skipped lock-held/wrote=false 且锁保留；陈旧锁（>60s）可接管迁移成功并释放；进程内二次 acquire 返回 false；release 后可再取",
    locked.ok === true && locked.skipped === true && locked.reason === "lock-held" && locked.wrote === false && lockStill === true && taken.ok === true && taken.ran === true && taken.wrote === true && !existsSync(join(d4, MIGRATION_LOCK_FILE)) &&
    l1.acquired === true && l2.acquired === false && l2b === true && l3.acquired === true,
    JSON.stringify({ locked: { reason: locked.reason, wrote: locked.wrote }, lockStill, taken: { ran: taken.ran, wrote: taken.wrote }, l1: l1.acquired, l2: l2.acquired }));
  await runMigrationRuntime({ dataDir: d4, projectDir: p4, apply: true, reason: "noop" });

  // 4b) 锁续期（renew 后不被接管）+ 跨进程子进程持锁持续 renew 时父进程不得接管
  const d4b = join(tmp, "d4b"); mkdirSync(d4b, { recursive: true });
  const Tlock = 1000000;
  const lr1 = acquireMigrationLock(d4b, { now: Tlock, staleMs: 100 });
  const renewed = lr1.acquired ? lr1.renew(Tlock + 80) : false;
  const lockAtAfterRenew = (() => { try { return JSON.parse(readFileSync(join(d4b, MIGRATION_LOCK_FILE), "utf8")).at; } catch { return 0; } })();
  if (lr1.acquired) lr1.release();
  writeFileSync(join(d4b, MIGRATION_LOCK_FILE), JSON.stringify({ pid: 888, token: "other", at: Tlock + 80 }) + "\n", "utf8");
  const lr2 = acquireMigrationLock(d4b, { now: Tlock + 130, staleMs: 100 }); // age=50<100，不应接管
  const lr2b = lr2.acquired ? lr2.release() : false;
  const lr3 = acquireMigrationLock(d4b, { now: Tlock + 200, staleMs: 100 }); // age=120>100，可接管
  if (lr3.acquired) lr3.release();
  const childScript = join(tmp, "lock-holder.mjs");
  const modUrl = JSON.stringify(new URL("../engine/migration-runtime.mjs", import.meta.url).href);
  writeFileSync(childScript, `import { acquireMigrationLock } from ${modUrl};\nconst dd = process.argv[2];\nconst l = acquireMigrationLock(dd, { staleMs: 100 });\nif (!l.acquired) { console.log("FAILED"); process.exit(2); }\nconsole.log("LOCKED");\nconst t = setInterval(() => { l.renew(Date.now()); }, 40);\nsetTimeout(() => { clearInterval(t); l.release(); process.exit(0); }, 700);\n`, "utf8");
  const d4c = join(tmp, "d4c"); mkdirSync(d4c, { recursive: true });
  const holder = spawn(process.execPath, [childScript, d4c], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let holderOut = "";
  await new Promise((resolve) => { let done = false; const fin = () => { if (!done) { done = true; resolve(); } }; holder.stdout.on("data", (d) => { holderOut += String(d); if (holderOut.includes("LOCKED")) fin(); }); holder.on("exit", fin); holder.on("error", fin); setTimeout(fin, 3000); });
  await new Promise((r) => setTimeout(r, 320));
  const parentTry = acquireMigrationLock(d4c, { staleMs: 100 }); // 子进程已续期，不应接管
  if (parentTry.acquired) parentTry.release();
  await new Promise((resolve) => { let done = false; const fin = () => { if (!done) { done = true; resolve(); } }; holder.on("exit", fin); setTimeout(fin, 3000); });
  const afterChild = acquireMigrationLock(d4c, { staleMs: 100 });
  if (afterChild.acquired) afterChild.release();
  check("锁续期/跨进程：renew 写回锁 at=T+80；age 50ms 不接管、age 120ms 可接管；子进程持锁 700ms 每 40ms renew，父进程 320ms 时（>100ms 阈值）不得接管；子进程退出释放后父进程可取锁",
    lr1.acquired === true && renewed === true && lockAtAfterRenew === Tlock + 80 && lr2.acquired === false && lr2b === false && lr3.acquired === true && holderOut.includes("LOCKED") && parentTry.acquired === false && afterChild.acquired === true,
    JSON.stringify({ renewed, lockAtAfterRenew, lr2: lr2.acquired, lr3: lr3.acquired, holderOut: holderOut.trim(), parentTry: parentTry.acquired && parentTry.reason, afterChild: afterChild.acquired }));

  // 5) 后台 worker + 启动自检 hook（异步、锁、receipt）
  const d5 = join(tmp, "d5"), p5 = join(tmp, "p5");
  await seedOldStore(d5, p5, "T309 后台 worker 样本 MIG-D");
  const tStart = Date.now();
  const bg = startBackgroundMigration({ dataDir: d5, projectDir: p5, reason: "test-background", wait: true });
  const bgElapsed = Date.now() - tStart;
  const bgRes = bg.started ? await bg.done : null;
  const receipt5 = readMigrationReceipt(d5);
  const st5 = readMigrationStatus({ dataDir: d5 });
  check("后台迁移 worker（过期+异步）：startBackgroundMigration 立即返回 started/pid；子进程加锁迁移完成 ok=true/ran=true；marker latest+receipt reason=test-background；锁释放",
    bg.ok === true && bg.started === true && bg.pid > 0 && bgElapsed < 3000 && bgRes && bgRes.ok === true && bgRes.ran === true && bgRes.wrote === true && st5.latest === true && receipt5 && receipt5.reason === "test-background" && receipt5.ok === true && !existsSync(join(d5, MIGRATION_LOCK_FILE)),
    JSON.stringify({ elapsed: bgElapsed, pid: bg.pid, bgRes: bgRes && { ok: bgRes.ok, ran: bgRes.ran, wrote: bgRes.wrote, exit: bgRes.exitCode }, receiptReason: receipt5 && receipt5.reason }));
  const bg2 = startBackgroundMigration({ dataDir: d5, projectDir: p5, reason: "test-background-2", wait: true });
  const stS = startupSelfCheckMigration({ dataDir: d5, projectDir: p5, wait: true });
  check("标记最新时后台/启动自检 hook 零写：startBackgroundMigration 与 startupSelfCheckMigration 均 skipped/started=false/wrote=false（不派生 worker）",
    bg2.ok === true && bg2.skipped === true && bg2.started === false && bg2.wrote === false && bg2.reason === "up-to-date" && stS.ok === true && stS.skipped === true && stS.started === false && stS.wrote === false,
    JSON.stringify({ bg2: { skipped: bg2.skipped, started: bg2.started }, stS: { skipped: stS.skipped, started: stS.started } }));

  const d5b = join(tmp, "d5b"), p5b = join(tmp, "p5b");
  await seedOldStore(d5b, p5b, "T309 启动自检 hook 样本 MIG-D2");
  const sc1 = startupSelfCheckMigration({ dataDir: d5b, projectDir: p5b, wait: true });
  const sc1Res = sc1.started ? await sc1.done : null;
  const scReceipt = readMigrationReceipt(d5b);
  const sc2 = startupSelfCheckMigration({ dataDir: d5b, projectDir: p5b, wait: true });
  check("启动自检 hook startupSelfCheckMigration（过期+pending）：异步 worker 幂等补跑 ok=true/ran=true、写 receipt reason=startup-hook、marker latest；二次启动自检 skipped/started=false（标记最新零写）",
    sc1.ok === true && sc1.started === true && sc1Res && sc1Res.ok === true && sc1Res.ran === true && sc1Res.wrote === true && readMigrationTargetVersion(d5b) === VERSION && scReceipt && scReceipt.reason === "startup-hook" && scReceipt.ok === true &&
    sc2.ok === true && sc2.skipped === true && sc2.started === false && sc2.wrote === false && sc2.reason === "up-to-date",
    JSON.stringify({ first: sc1Res && { ok: sc1Res.ok, ran: sc1Res.ran, wrote: sc1Res.wrote }, receipt: scReceipt && scReceipt.reason, second: { skipped: sc2.skipped, started: sc2.started } }));

  // 6) 读查询接口（CLI migrate --status / --dry-run）只读零写
  const d6 = join(tmp, "d6"), p6 = join(tmp, "p6");
  mkdirSync(d6, { recursive: true }); mkdirSync(p6, { recursive: true });
  writeFileSync(join(d6, MIGRATION_MARKER_FILE), JSON.stringify({ migrationTargetVersion: "1.5.14", updatedAt: "2026-12-26T00:00:00.000Z" }) + "\n", "utf8");
  const dirBefore6 = listDir(d6);
  const cStatus = runCli(["migrate", "--status", "--json", "--data-dir", d6, "--project", p6]);
  const jStatus = lastJson(cStatus.stdout);
  const dirAfter6 = listDir(d6);
  const cDry = runCli(["migrate", "--dry-run", "--json", "--data-dir", d6, "--project", p6]);
  const jDry = lastJson(cDry.stdout);
  const dirAfter6b = listDir(d6);
  check("读查询 CLI（stale 标记）：`migrate --status --json` 输出 readOnly/pending/oldState/hint 且目录零变化；`migrate --dry-run` 同样零写（无 store/lock/receipt 生成）",
    cStatus.status === 0 && jStatus && jStatus.readOnly === true && jStatus.pending === true && jStatus.oldState === true && /pending|只读旧态/.test(jStatus.hint || "") && JSON.stringify(dirBefore6) === JSON.stringify(dirAfter6) &&
    cDry.status === 0 && jDry && jDry.dryRun === true && jDry.wrote === false && JSON.stringify(dirBefore6) === JSON.stringify(dirAfter6b) && !existsSync(join(d6, "memory.shard")),
    JSON.stringify({ status: jStatus && { readOnly: jStatus.readOnly, pending: jStatus.pending, oldState: jStatus.oldState }, dry: jDry && { dryRun: jDry.dryRun, wrote: jDry.wrote }, dirBefore6, dirAfter6, dirAfter6b }));

  // 6b) GUI 读查询接口 /api/migration/status 与 /api/migration/pending-hosts：只读旧态提示 pending，不写数据目录；启动登记 runtime-hosts.json
  {
    const d6g = join(tmp, "d6g"), p6g = join(tmp, "p6g");
    mkdirSync(d6g, { recursive: true }); mkdirSync(p6g, { recursive: true });
    writeFileSync(join(d6g, MIGRATION_MARKER_FILE), JSON.stringify({ migrationTargetVersion: "1.5.14", updatedAt: "2026-12-26T00:00:00.000Z" }) + "\n", "utf8");
    const gui = join(HERE, "..", "engine", "gui-server.mjs");
    const port = await new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
    const child = spawn(process.execPath, [gui, "--backend-only", "--port", String(port), "--data-dir", d6g, "--project", p6g, "--no-auth"], { stdio: "ignore", windowsHide: true });
    const getJson = (path) => new Promise((resolve) => { const r = http.get({ host: "127.0.0.1", port, path, timeout: 3000 }, (res) => { let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j }); }); }); r.on("error", () => resolve({ status: 0, json: null })); r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, json: null }); }); });
    let ready = false;
    for (let i = 0; i < 80; i++) { const h = await getJson("/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await new Promise((r) => setTimeout(r, 100)); }
    let apiSt = { status: 0, json: null }, apiPh = { status: 0, json: null }, apiRt = { status: 0, json: null };
    let dirBefore = [], dirAfter = [];
    try {
      if (ready) {
        dirBefore = listDir(d6g);
        apiSt = await getJson("/api/migration/status");
        apiPh = await getJson("/api/migration/pending-hosts");
        apiRt = await getJson("/api/runtime");
        dirAfter = listDir(d6g);
      }
    } finally { try { child.kill(); } catch {} }
    check("GUI 读查询接口（/api/migration/status + /api/migration/pending-hosts + /api/runtime.migration）：stale 标记返回 readOnly=true/pending=true/oldState=true/hint；pendingHosts 数组；请求期间数据目录零变化；启动登记 runtime-hosts.json",
      ready === true && apiSt.status === 200 && apiSt.json && apiSt.json.readOnly === true && apiSt.json.pending === true && apiSt.json.oldState === true && /pending|只读旧态/.test(apiSt.json.hint || "") &&
      apiPh.status === 200 && apiPh.json && Array.isArray(apiPh.json.pendingHosts) && apiPh.json.ok === true &&
      apiRt.status === 200 && apiRt.json && apiRt.json.migration && apiRt.json.migration.pending === true &&
      JSON.stringify(dirBefore) === JSON.stringify(dirAfter) && existsSync(join(d6g, RUNTIME_HOSTS_FILE)),
      JSON.stringify({ ready, st: apiSt.json && { readOnly: apiSt.json.readOnly, pending: apiSt.json.pending, oldState: apiSt.json.oldState }, ph: apiPh.json && apiPh.json.pendingCount, dirSame: JSON.stringify(dirBefore) === JSON.stringify(dirAfter), hosts: existsSync(join(d6g, RUNTIME_HOSTS_FILE)) }));
  }

  // 7) 显式 CLI migrate：stale+旧记录 → 迁移+receipt+marker；二次调用零写
  const d7 = join(tmp, "d7"), p7 = join(tmp, "p7");
  const oldId7 = await seedOldStore(d7, p7, "T309 CLI 迁移样本 MIG-E");
  const c1 = runCli(["migrate", "--json", "--data-dir", d7, "--project", p7]);
  const j1 = lastJson(c1.stdout);
  const mem7 = openMemory({ projectDir: p7, dataDir: d7 });
  mem7.store.refresh(true);
  const rec7 = mem7.store.map.get(oldId7);
  const stat1 = { marker: statSync(join(d7, MIGRATION_MARKER_FILE)).mtimeMs, receipt: statSync(join(d7, MIGRATION_RECEIPT_FILE)).mtimeMs };
  await new Promise((r) => setTimeout(r, 20));
  const c2 = runCli(["migrate", "--json", "--data-dir", d7, "--project", p7]);
  const j2 = lastJson(c2.stdout);
  const stat2 = { marker: statSync(join(d7, MIGRATION_MARKER_FILE)).mtimeMs, receipt: statSync(join(d7, MIGRATION_RECEIPT_FILE)).mtimeMs };
  check("显式 CLI `migrate`（无 hook 宿主/手动补跑）：首次 ran=true/wrote=true、旧记录迁移、marker+receipt 写入；二次 skipped=up-to-date/wrote=false 且 marker/receipt mtime 不变",
    c1.status === 0 && j1 && j1.ok === true && j1.ran === true && j1.wrote === true && j1.migrationTargetVersion === VERSION && rec7 && rec7.runtime && rec7.runtime.version === VERSION &&
    c2.status === 0 && j2 && j2.skipped === true && j2.reason === "up-to-date" && j2.wrote === false && stat1.marker === stat2.marker && stat1.receipt === stat2.receipt,
    JSON.stringify({ c1: { code: c1.status, ok: j1 && j1.ok, ran: j1 && j1.ran, wrote: j1 && j1.wrote, mt: j1 && j1.migrationTargetVersion, rec: rec7 && rec7.runtime && rec7.runtime.version }, c2: { code: c2.status, skipped: j2 && j2.skipped, reason: j2 && j2.reason, wrote: j2 && j2.wrote }, sameStat: stat1.marker === stat2.marker && stat1.receipt === stat2.receipt }));

  // 8) runtime-hosts.json 登记 / heartbeat / 列表
  const d8 = join(tmp, "d8");
  const t0 = Date.now();
  const r1 = registerRuntimeHost({ dataDir: d8, host: "opencode-plugin", version: VERSION, pid: 1001, startedAt: t0 - 10000, heartbeatAt: t0 - 2000, commandLine: "opencode agent-local-memory", pluginPath: "plugin/local-memory.ts" });
  const touch = touchRuntimeHost({ dataDir: d8, host: "opencode-plugin", pid: 1001, heartbeatAt: t0, version: VERSION });
  const r2 = registerRuntimeHost({ dataDir: d8, host: "gui", version: VERSION, pid: 1002, startedAt: t0, heartbeatAt: t0 });
  const hosts8 = listRuntimeHosts(d8);
  const raw8 = JSON.parse(readFileSync(join(d8, RUNTIME_HOSTS_FILE), "utf8"));
  const h1001 = hosts8.find((h) => Number(h.pid) === 1001);
  check("运行时宿主登记 runtime-hosts.json：写 version/pid/startedAt/heartbeatAt/commandLine/pluginPath；touch 更新 heartbeatAt；列表含多宿主且按 pid+host 去重 upsert",
    r1.ok === true && touch.ok === true && touch.created === false && r2.ok === true && Array.isArray(raw8.hosts) && raw8.hosts.length === 2 && hosts8.length === 2 && h1001 && h1001.version === VERSION && h1001.host === "opencode-plugin" && Date.parse(h1001.heartbeatAt) === t0 && h1001.pluginPath === "plugin/local-memory.ts",
    JSON.stringify({ count: hosts8.length, h1001: h1001 && { host: h1001.host, ver: h1001.version, hb: h1001.heartbeatAt } }));

  // 9) pendingHosts 检测：旧进程/旧版本/stale heartbeat；复检 pendingHosts=[]；install-time.json 读取
  const d9 = join(tmp, "d9");
  mkdirSync(d9, { recursive: true });
  const now9 = Date.now();
  const installT = now9 - 100000;
  writeFileSync(join(d9, "install-time.json"), JSON.stringify({ installedAt: new Date(installT).toISOString() }) + "\n", "utf8");
  const runtimeHosts9 = [
    { host: "opencode", pid: 111, version: "1.5.14", startedAt: new Date(installT - 20000).toISOString(), heartbeatAt: new Date(now9 - 10000).toISOString() },
    { host: "opencode", pid: 222, version: VERSION, startedAt: new Date(installT + 5000).toISOString(), heartbeatAt: new Date(now9).toISOString() },
    { host: "gui", pid: 333, version: VERSION, startedAt: new Date(installT + 5000).toISOString(), heartbeatAt: new Date(now9 - 400000).toISOString() },
    { host: "pi", pid: 444, version: "1.5.14", startedAt: new Date(installT + 5000).toISOString(), heartbeatAt: new Date(now9).toISOString() },
  ];
  const procs9 = [
    { pid: 111, startedAt: installT - 20000, commandLine: "opencode run --plugin agent-local-memory" },
    { pid: 222, startedAt: installT + 5000, commandLine: "opencode run" },
    { pid: 333, startedAt: installT + 5000, commandLine: "node engine/gui-server.mjs" },
    { pid: 555, startedAt: installT + 5000, commandLine: "notepad.exe unrelated" },
    { pid: 666, startedAt: installT - 50000, commandLine: "codex run --plugin local-memory" },
  ];
  const pend = detectPendingHosts({ dataDir: d9, processes: procs9, runtimeHosts: runtimeHosts9, heartbeatStaleMs: 60000, now: now9, currentPid: 222 });
  const byPid = new Map(pend.pendingHosts.map((x) => [x.pid, x]));
  const staleByPid = new Map((pend.staleHosts || []).map((x) => [x.pid, x]));
  check("pendingHosts 检测（P2-1）：旧进程先于安装+runtime 旧版本（111）、无注册旧进程（666）入 pendingHosts；版本正确但心跳过期（333）入 staleHosts 不入 pendingHosts；当前新版本（222）/非受管（555）/已退出注册表（444）不入列；install-time.json 生效",
    readInstallTime(d9) === installT && pend.ok === true && pend.cleared === false && pend.pendingCount === 2 && staleByPid.has(333) && pend.staleCount === 1 && pend.installTime === new Date(installT).toISOString() &&
    byPid.has(111) && byPid.get(111).reasons.includes("started-before-install") && byPid.get(111).reasons.includes("runtime-version-old") &&
    byPid.has(666) && byPid.get(666).reasons.includes("started-before-install") && !byPid.has(333) &&
    !byPid.has(222) && !byPid.has(555) && !byPid.has(444),
    JSON.stringify({ installT, pending: pend.pendingHosts.map((x) => ({ pid: x.pid, host: x.host, reasons: x.reasons })), stale: (pend.staleHosts || []).map((x) => ({ pid: x.pid, reasons: x.reasons })) }));
  const cleared = recheckPendingHosts({ dataDir: d9, installedAt: installT, now: now9, heartbeatStaleMs: 60000, currentPid: 999, processes: [{ pid: 222, startedAt: installT + 5000, commandLine: "opencode run" }, { pid: 333, startedAt: installT + 5000, commandLine: "node engine/gui-server.mjs" }], runtimeHosts: [{ host: "opencode", pid: 222, version: VERSION, startedAt: new Date(installT + 5000).toISOString(), heartbeatAt: new Date(now9).toISOString() }, { host: "gui", pid: 333, version: VERSION, startedAt: new Date(installT + 5000).toISOString(), heartbeatAt: new Date(now9).toISOString() }] });
  check("`pendingHosts=[]` 复检入口 recheckPendingHosts：所有宿主重启为 VERSION 且 heartbeat 新鲜后 cleared=true/pendingHosts=[]/staleHosts=[]/pendingCount=0/ok=true",
    cleared.ok === true && cleared.cleared === true && cleared.pendingHosts.length === 0 && cleared.pendingCount === 0 && (cleared.staleHosts || []).length === 0,
    JSON.stringify({ pendingCount: cleared.pendingCount, cleared: cleared.cleared, stale: cleared.staleCount }));
  // PID 复用：旧注册表 pid 被新进程复用（startedAt 差 >5s）不继承旧版本；非受管复用进程不列
  const reuse = detectPendingHosts({ dataDir: d9, installedAt: installT, now: now9, heartbeatStaleMs: 60000, currentPid: 999,
    processes: [{ pid: 777, startedAt: installT + 5000, commandLine: "notepad.exe readme.txt" }, { pid: 778, startedAt: installT + 5000, commandLine: "opencode run new session" }],
    runtimeHosts: [{ host: "opencode", pid: 777, version: "1.5.14", startedAt: new Date(installT - 90000).toISOString(), heartbeatAt: new Date(now9).toISOString() }, { host: "opencode", pid: 778, version: "1.5.14", startedAt: new Date(installT - 90000).toISOString(), heartbeatAt: new Date(now9).toISOString() }] });
  const narrow = isManagedHostCommand("notepad.exe C:\\proj\\agent-local-memory\\docs\\x.md") === false && isManagedHostCommand("code C:\\work\\pi\\readme.md") === false && isManagedHostCommand("node tests\\run-all.mjs --only local-memory") === false && isManagedHostCommand("node engine/gui-server.mjs --backend-only") === true && isManagedHostCommand("opencode run") === true && isManagedHostCommand("codex run --plugin local-memory") === true && isManagedHostCommand("node tools\\x.mjs local-memory.ts") === true && isManagedHostCommand("\"node\" scripts/glm-mcp-server.mjs") === false && isManagedHostCommand("node C:\\Users\\x\\.agent-memory\\mcp-plugins\\plugin-glm\\scripts\\glm-mcp.mjs") === false && isManagedHostCommand("node C:\\x\\agent-local-memory\\engine\\mcp-server.mjs") === true && isManagedHostCommand("node <local-path>") === true && isManagedHostCommand("node C:\\other\\mcp-server.mjs") === false && isManagedHostCommand("node engine/mcp-server.mjs") === true;
  check("PID 复用/受管匹配收窄：旧注册表 pid 777（被 notepad 复用）/778（被新 opencode 复用、startedAt 不一致）均不再被当作旧版本 pending；notepad/code 路径含 agent-local-memory/pi 不误判；node gui-server/opencode/codex 命中",
    reuse.ok === true && reuse.pendingHosts.length === 0 && (reuse.staleHosts || []).length === 0 && narrow === true,
    JSON.stringify({ pending: reuse.pendingHosts.map((x) => x.pid), stale: (reuse.staleHosts || []).map((x) => x.pid), narrow }));
  // P2-A：plugin-glm 常驻服务（glm-mcp-server.mjs）不再被误判为 ALM 受管宿主（无 ALM 登记、早于安装也不入 pendingHosts）
  const glmp = detectPendingHosts({ dataDir: d9, installedAt: installT, now: now9, heartbeatStaleMs: 60000, currentPid: 999,
    processes: [{ pid: 9512, startedAt: installT - 50000, commandLine: "\"node\" scripts/glm-mcp-server.mjs" }, { pid: 222, startedAt: installT + 5000, commandLine: "opencode run" }],
    runtimeHosts: [{ host: "opencode", pid: 222, version: VERSION, startedAt: new Date(installT + 5000).toISOString(), heartbeatAt: new Date(now9).toISOString() }] });
  check("P2-A 受管宿主边界匹配：plugin-glm 常驻服务 node scripts/glm-mcp-server.mjs（早于安装、无 ALM 登记）不再入 pendingHosts；opencode 新宿主不列；isManagedHostCommand 反例（glm-mcp-server/glm-mcp 路径）false、正例（ALM 的 mcp-server/mcp-http/gui-server）true",
    glmp.ok === true && glmp.pendingHosts.length === 0 && glmp.cleared === true &&
    isManagedHostCommand('"node" scripts/glm-mcp-server.mjs') === false && isManagedHostCommand("node C:\\Users\\x\\.agent-memory\\mcp-plugins\\plugin-glm\\scripts\\glm-mcp.mjs") === false && isManagedHostCommand("node C:\\x\\agent-local-memory\\engine\\mcp-server.mjs") === true && isManagedHostCommand("node <local-path>") === true,
    JSON.stringify({ pending: glmp.pendingHosts.map((x) => x.pid), cleared: glmp.cleared }));
  // P1-1：时间解析（PowerShell 5.1 /Date()/、ISO、数字）与真实机器 OS 进程表探针（当前进程 startedAt>0）
  const parseOk = parseTimeMs("/Date(1798351481535)/") === 1798351481535 && parseTimeMs("/Date(1798351481535+0800)/") === 1798351481535 && parseTimeMs("2026-12-27T00:00:00.000Z") === Date.parse("2026-12-27T00:00:00.000Z") && parseTimeMs("bad") === 0;
  const osProbe = listOsProcesses({ timeoutMs: 8000 });
  const osSelf = osProbe.ok ? osProbe.processes.find((p) => p.pid === process.pid) : null;
  check("P1-1 时间解析/真实 OS 进程探针：/Date(ms)/ 与 /Date(ms+0800)/ 解析成功；listOsProcesses() 真实执行 ok=true、进程表非空、当前进程 startedAt>0（Windows Win32_Process ISO/Date 解析生效）",
    parseOk === true && osProbe.ok === true && osProbe.processes.length > 0 && osSelf && Number(osSelf.startedAt) > 0 && Number(osSelf.startedAt) <= Date.now() + 60000,
    JSON.stringify({ parseOk, os: { ok: osProbe.ok, source: osProbe.source, count: osProbe.processes.length, selfStartedAt: osSelf && osSelf.startedAt, err: osProbe.error || "" } }));

  // 9b) CLI `migrate --pending-hosts --json` 复检入口（空注册表→pendingHosts=[]，只读）
  const d9b = join(tmp, "d9b"); mkdirSync(d9b, { recursive: true });
  const dirBefore9b = listDir(d9b);
  const cPend = runCli(["migrate", "--pending-hosts", "--json", "--data-dir", d9b, "--project", join(tmp, "p9b")]);
  const jPend = lastJson(cPend.stdout);
  const dirAfter9b = listDir(d9b);
  check("CLI `migrate --pending-hosts --json` 复检入口：输出 pendingHosts=[]/cleared=true/ok=true/latestVersion=VERSION；只读零写（目录不变）",
    cPend.status === 0 && jPend && jPend.ok === true && Array.isArray(jPend.pendingHosts) && jPend.pendingHosts.length === 0 && jPend.cleared === true && jPend.latestVersion === VERSION && JSON.stringify(dirBefore9b) === JSON.stringify(dirAfter9b),
    JSON.stringify({ status: cPend.status, pendingCount: jPend && jPend.pendingCount, cleared: jPend && jPend.cleared, dirSame: JSON.stringify(dirBefore9b) === JSON.stringify(dirAfter9b) }));

  // 10) 读路径/挂接静态断言（local-memory 启动 hook、GUI 读接口与登记、worker 使用 runtime、CLI 前置分派）
  const lm = readFileSync(join(HERE, "..", "local-memory.ts"), "utf8");
  const gui = readFileSync(join(HERE, "..", "engine", "gui-server.mjs"), "utf8");
  const worker = readFileSync(join(HERE, "..", "engine", "migrate-worker.mjs"), "utf8");
  const cliSrc = readFileSync(CLI, "utf8");
  check("挂接静态：local-memory setup 调用 registerRuntimeHost+startupSelfCheckMigration（异步不阻塞）+ onPrompt/onContext/onToolAfter 调 touchPluginRuntimeHost 续心跳；GUI /api/migration/status + /api/migration/pending-hosts 只读路由 + 启动登记 heartbeat + migrateAllStores 标记最新跳过；worker 调 runMigrationRuntime；CLI migrate 在 openMemory 前分派",
    lm.includes("migration-runtime.mjs") && lm.includes("registerRuntimeHost") && lm.includes("startupSelfCheckMigration") && lm.includes("touchPluginRuntimeHost") && (lm.match(/void touchPluginRuntimeHost\(ctx\)/g) || []).length >= 3 &&
    gui.includes('p === "/api/migration/status"') && gui.includes('p === "/api/migration/pending-hosts"') && gui.includes("registerRuntimeHost") && gui.includes("touchRuntimeHost") && gui.includes("readMigrationStatus({ dataDir: resolveDataDir(dataDir) })") &&
    worker.includes("runMigrationRuntime") && worker.includes('argOf("agent"') && cliSrc.indexOf('if (cmd === "migrate")') >= 0 && cliSrc.indexOf('if (cmd === "migrate")') < cliSrc.indexOf("const mem = openMemory"),
    JSON.stringify({ lm: lm.includes("startupSelfCheckMigration"), touch: (lm.match(/void touchPluginRuntimeHost\(ctx\)/g) || []).length, guiRoute: gui.includes("/api/migration/status"), worker: worker.includes("runMigrationRuntime"), cliEarly: cliSrc.indexOf('if (cmd === "migrate")') < cliSrc.indexOf("const mem = openMemory") }));

  // 11) T805 收口：已迁移 1.6.0 库的 tool-log 专用窗口残留/计数不一致 → mem.migrate 幂等对齐 + hygiene 标记；二次零写
  const d11 = join(tmp, "d11"), p11 = join(tmp, "p11");
  mkdirSync(d11, { recursive: true }); mkdirSync(p11, { recursive: true });
  const mem11 = openMemory({ projectDir: p11, dataDir: d11 });
  const pid11 = mem11.pid;
  const n1 = await mem11.add({ text: "T805 收口样本 普通记录一", kind: "note", dedupeKey: "t805:n1" });
  const t1 = await mem11.add({ text: "调用: toolA\n结果: 结果A", kind: "tool", layer: "A", tags: ["tool-log"], dedupeKey: "t805:t1" });
  const t2 = await mem11.add({ text: "调用: toolB\n结果: 结果B", kind: "tool", layer: "A", tags: ["tool-log"], dedupeKey: "t805:t2" });
  const t3 = await mem11.add({ text: "调用: toolC\n结果: 结果C", kind: "tool", layer: "A", tags: ["tool-log"], dedupeKey: "t805:t3" });
  await mem11.store.transaction((tx) => {
    tx.set("meta:migrate:version", { version: VERSION, at: Date.now() });
    tx.set("meta:tool-log:p:" + pid11, ["mem:t_missing_ghost", t1.id, t1.id]);
    tx.set("meta:count:p:" + pid11, 99);
    return null;
  });
  try { mem11.flush(); } catch {}
  const r11a = await mem11.migrate();
  const toolWin11 = await mem11.store.get("meta:tool-log:p:" + pid11);
  const count11 = await mem11.store.get("meta:count:p:" + pid11);
  const recent11 = await mem11.store.get("meta:recent:p:" + pid11);
  const hyg11 = await mem11.store.get("meta:migrate:hygiene");
  const state11 = join(d11, "memory.shard", "state.json");
  const st11a = statSync(state11).mtimeMs;
  await new Promise((r) => setTimeout(r, 20));
  const r11b = await mem11.migrate();
  const st11b = statSync(state11).mtimeMs;
  check("T805 收口：已迁移 1.6.0 库 tool-log 专用窗口悬空 id/重复/缺活跃 tool 与 count 虚高 → migrate 幂等对齐（窗口=[t1,t2,t3]、count=1、普通窗口保留 n1）、写 hygiene；二次 migrate skipped=true 且 state.json 零写",
    r11a.ok === true && r11a.skipped === false && r11a.hygiene && r11a.hygiene.changed >= 2 &&
    JSON.stringify(toolWin11) === JSON.stringify([t1.id, t2.id, t3.id]) && count11 === 1 && JSON.stringify(recent11) === JSON.stringify([n1.id]) &&
    hyg11 && hyg11.version === "1.6.0-r2-window-count-v1" && hyg11.changed >= 2 &&
    r11b.ok === true && r11b.skipped === true && st11a === st11b,
    JSON.stringify({ a: { skipped: r11a.skipped, hygiene: r11a.hygiene }, toolWin: toolWin11, count: count11, recent: recent11, b: r11b.skipped, sameMtime: st11a === st11b }));
  // 11b) store.repair()/rebuildWindows 同步清理 tool-log 专用窗口悬空 id
  await mem11.store.transaction((tx) => { tx.set("meta:tool-log:p:" + pid11, [t1.id, "mem:t_ghost_repair", t2.id, t3.id]); return null; });
  await mem11.store.repair();
  const toolWin11b = await mem11.store.get("meta:tool-log:p:" + pid11);
  check("T805 收口：store.repair()/rebuildWindows 同步清理 tool-log 专用窗口悬空 id（保留 [t1,t2,t3]）",
    JSON.stringify(toolWin11b) === JSON.stringify([t1.id, t2.id, t3.id]),
    JSON.stringify({ toolWin11b }));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "\nT309 MIGRATION RUNTIME OK" : "\nT309 MIGRATION RUNTIME FAIL " + fail);
process.exitCode = fail ? 1 : 0;
