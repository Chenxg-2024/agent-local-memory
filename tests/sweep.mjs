// 1.5.6 A1/A2：统一临时根、所有权标记、临时目录异常无残留。
// 后续 A3 在此扩展清理引擎、日志上限、trash 策略用例。
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, mkdirSync, symlinkSync, writeFileSync, utimesSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openSandbox, makeTempDir, touchTempDir, tmpRoot, resolveDataDir } from "../engine/paths.mjs";
import { isOrphanTempDir, hasValidOwner, normalizeConfig, ownerExpired, latestMtimeMs, shouldBulkDryRun, isLegacyWhitelist, isAuditLog, rotateLogName, planLogCleanup, SWEEP_DEFAULTS } from "../engine/sweep-policy.mjs";
import { runSweep, sweepStatus, readSweepConfig, setSweepConfig } from "../engine/sweep.mjs";
import { parseImport } from "../engine/transfer.mjs";
import { exportBundle } from "../engine/bundle.mjs";
import { runTar } from "../engine/tar.mjs";

const root = mkdtempSync(join(tmpdir(), "am-sweep-"));
openSandbox(root);

let pass = 0;
let fail = 0;
let skip = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const checkSkip = (name, detail = "") => {
  skip++;
  console.log("SKIP  " + name + (detail ? "  :: " + detail : ""));
};

const pluginTmp = () => join(resolveDataDir(), "tmp", "plugin");
const countPrefix = (dir, prefix) => readdirSync(dir).filter((n) => n.startsWith(prefix)).length;
const engineText = (name) => readFileSync(new URL("../engine/" + name, import.meta.url), "utf8");

try {
  check("tmpRoot 指向数据目录 tmp", tmpRoot().toLowerCase() === join(resolveDataDir(), "tmp").toLowerCase(), tmpRoot());

  const d1 = makeTempDir("opencode", "import");
  const owner1 = JSON.parse(readFileSync(join(d1, ".alm-owner.json"), "utf8"));
  check(
    "makeTempDir 父目录正确",
    dirname(d1).toLowerCase() === join(tmpRoot(), "opencode").toLowerCase(),
    d1,
  );
  check(
    "owner 字段完整",
    owner1.v === 1 &&
      owner1.owner === "alm" &&
      owner1.host === "opencode" &&
      owner1.purpose === "import" &&
      owner1.pid === process.pid &&
      owner1.ttlMs === 6 * 3600000 &&
      typeof owner1.procStartedAt === "string" &&
      typeof owner1.heartbeatAt === "string",
    JSON.stringify(owner1),
  );

  const d2 = makeTempDir("opencode", "import");
  check("临时目录唯一", d1 !== d2, d1 + " vs " + d2);

  const d3 = makeTempDir("plugin", "ttlcheck");
  const owner3 = JSON.parse(readFileSync(join(d3, ".alm-owner.json"), "utf8"));
  check("普通用途 TTL 24h", owner3.ttlMs === 24 * 3600000, String(owner3.ttlMs));

  const d4 = makeTempDir("plugin", "bundle");
  const owner4 = JSON.parse(readFileSync(join(d4, ".alm-owner.json"), "utf8"));
  check("打包用途 TTL 6h", owner4.ttlMs === 6 * 3600000, String(owner4.ttlMs));

  check("touchTempDir 可续期", touchTempDir(d1) === true, d1);
  const hbBefore = JSON.parse(readFileSync(join(d1, ".alm-owner.json"), "utf8")).heartbeatAt;
  await new Promise((r) => setTimeout(r, 5));
  touchTempDir(d1);
  const hbAfter = JSON.parse(readFileSync(join(d1, ".alm-owner.json"), "utf8")).heartbeatAt;
  check("heartbeat 实际前移", Date.parse(hbAfter) >= Date.parse(hbBefore), hbBefore + " -> " + hbAfter);

  // 孤儿目录（命名匹配但 owner 缺失）可被策略识别，供 A3 回收。
  const orphan = join(pluginTmp(), "orphan-" + process.pid + "-" + "a".repeat(32));
  mkdirSync(orphan, { recursive: true });
  check("孤儿目录可识别", isOrphanTempDir(orphan, tmpRoot()) === true, orphan);
  check("有主目录非孤儿", isOrphanTempDir(d1, tmpRoot()) === false && hasValidOwner(d1) === true, d1);
  const noMatch = join(pluginTmp(), "not-a-temp-dir");
  mkdirSync(noMatch, { recursive: true });
  check("非命名目录不算孤儿", isOrphanTempDir(noMatch, tmpRoot()) === false, noMatch);
  const wrongParent = join(root, "outside", "orphan-" + process.pid + "-" + "b".repeat(32));
  mkdirSync(wrongParent, { recursive: true });
  check("错误父目录不算孤儿", isOrphanTempDir(wrongParent, tmpRoot()) === false, wrongParent);
  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  const badOwnerDir = join(pluginTmp(), "badowner-" + process.pid + "-" + "c".repeat(32));
  mkdirSync(badOwnerDir, { recursive: true });
  writeFileSync(join(badOwnerDir, ".alm-owner.json"), "{bad json");
  check("坏 owner 视为孤儿", isOrphanTempDir(badOwnerDir, tmpRoot()) === true, badOwnerDir);
  let missingRootThrew = false;
  try {
    isOrphanTempDir(badOwnerDir);
  } catch {
    missingRootThrew = true;
  }
  check("缺少 tmpRoot 直接报错", missingRootThrew === true, "");
  const linkOrphan = join(pluginTmp(), "linkorphan-" + process.pid + "-" + "d".repeat(32));
  try {
    symlinkSync(outside, linkOrphan, "junction");
    check("链接目录不判孤儿", isOrphanTempDir(linkOrphan, tmpRoot()) === false, linkOrphan);
  } catch (err) {
    checkSkip("链接孤儿用例（" + String(err && err.message || err).slice(0, 80) + "）");
  }

  // A2 配置边界
  check("默认配置", SWEEP_DEFAULTS.trashDays === 3 && SWEEP_DEFAULTS.logMaxMB === 50, JSON.stringify([SWEEP_DEFAULTS.trashDays, SWEEP_DEFAULTS.logMaxMB]));
  check("trash 3 天合法", normalizeConfig({ trashDays: 3 }).ok === true, "");
  check("trash 1/7 合法", normalizeConfig({ trashDays: 1 }).ok && normalizeConfig({ trashDays: 7 }).ok, "");
  check("trash 0/8 拒绝", normalizeConfig({ trashDays: 0 }).ok === false && normalizeConfig({ trashDays: 8 }).ok === false, "");
  check("trash 小数拒绝", normalizeConfig({ trashDays: 3.5 }).ok === false, "");
  check("未知配置项拒绝", normalizeConfig({ nope: 1 }).ok === false, "");
  const badCfg = normalizeConfig({ trashDays: 9, logMaxMB: 9 });
  check("拒绝时保留默认值", badCfg.config.trashDays === 3 && badCfg.config.logMaxMB === 50 && badCfg.errors.length === 2, JSON.stringify(badCfg.errors));
  check("日志 10/500 合法", normalizeConfig({ logMaxMB: 10 }).ok && normalizeConfig({ logMaxMB: 500 }).ok, "");
  check("日志 9/501 拒绝", normalizeConfig({ logMaxMB: 9 }).ok === false && normalizeConfig({ logMaxMB: 501 }).ok === false, "");

  // A2 TTL
  const fresh = { heartbeatAt: new Date().toISOString(), createdAt: new Date().toISOString(), ttlMs: 1000 };
  check("新鲜 owner 未过期", ownerExpired(fresh) === false, "");
  const stale = { heartbeatAt: new Date(Date.now() - 5000).toISOString(), createdAt: new Date(Date.now() - 5000).toISOString(), ttlMs: 1000 };
  check("超 TTL 过期", ownerExpired(stale) === true, "");
  check("pid 存活顺延", ownerExpired(stale, { pidAlive: true }) === false, "");
  check("坏时间视为过期", ownerExpired({ heartbeatAt: "bad" }) === true, "");
  const tooOld = { heartbeatAt: new Date(Date.now() - 9000).toISOString(), createdAt: new Date(Date.now() - 9000).toISOString(), ttlMs: 1000 };
  check("pid 存活也受 7×TTL 硬上限", ownerExpired(tooOld, { pidAlive: true }) === true, "");
  check("坏 heartbeat 回退 createdAt", ownerExpired({ heartbeatAt: "bad", createdAt: new Date().toISOString(), ttlMs: 60000 }) === false, "");
  check("未来心跳不绕过硬上限", ownerExpired({ heartbeatAt: new Date(Date.now() + 3600000).toISOString(), createdAt: new Date(Date.now() - 9000).toISOString(), ttlMs: 1000 }) === true, "");

  // A2 后代 mtime
  const mtimeDir = join(root, "mtime");
  mkdirSync(join(mtimeDir, "sub"), { recursive: true });
  const oldFile = join(mtimeDir, "old.txt");
  writeFileSync(oldFile, "old");
  utimesSync(oldFile, new Date(Date.now() - 86400000), new Date(Date.now() - 86400000));
  const newFile = join(mtimeDir, "sub", "new.txt");
  writeFileSync(newFile, "new");
  const mt = latestMtimeMs(mtimeDir);
  check("后代最新 mtime 命中新文件", mt.maxMtimeMs >= Date.now() - 5000, String(mt.maxMtimeMs));
  check("文件预算截断", latestMtimeMs(mtimeDir, { maxFiles: 1 }).truncated === true, "");
  const emptyDir = join(root, "empty");
  mkdirSync(emptyDir, { recursive: true });
  check("空目录 mtime 为 null", latestMtimeMs(emptyDir).maxMtimeMs === null, "");
  const missingMt = latestMtimeMs(join(root, "missing-dir"));
  check("读取失败计入 errors", missingMt.errors > 0 && missingMt.maxMtimeMs === null, JSON.stringify(missingMt));
  const outsideNew = join(root, "outside-new");
  mkdirSync(outsideNew, { recursive: true });
  const futureFile = join(outsideNew, "future.txt");
  writeFileSync(futureFile, "future");
  const future = new Date(Date.now() + 86400000);
  utimesSync(futureFile, future, future);
  let mtimeLinkMade = false;
  try {
    symlinkSync(outsideNew, join(mtimeDir, "linkdir"), "junction");
    mtimeLinkMade = true;
  } catch {}
  const mt2 = latestMtimeMs(mtimeDir);
  if (mtimeLinkMade) {
    check("mtime 不跟随链接", mt2.maxMtimeMs < future.getTime(), String(mt2.maxMtimeMs));
  } else {
    checkSkip("mtime 链接用例（无创建链接权限）");
  }

  // A2 批量安全阀
  check("500 文件不降级", shouldBulkDryRun({ files: 500, bytes: 0 }) === false, "");
  check("501 文件降级", shouldBulkDryRun({ files: 501, bytes: 0 }) === true, "");
  check("超 200MB 降级", shouldBulkDryRun({ files: 1, bytes: 201 * 1024 * 1024 }) === true, "");
  check("非法数值 fail-closed", shouldBulkDryRun({ files: NaN, bytes: 0 }) === true && shouldBulkDryRun({ files: "x" }) === true, "");
  check("负数 fail-closed", shouldBulkDryRun({ files: -1, bytes: 0 }) === true && shouldBulkDryRun({ files: 0, bytes: -1 }) === true, "");

  // A2 白名单与审计
  check("白名单前缀", isLegacyWhitelist("alm-abc") && isLegacyWhitelist("amb-x") && isLegacyWhitelist(".alm-export-1"), "");
  check("非白名单不匹配", isLegacyWhitelist("local-memory.log") === false, "");
  check("审计文件识别", isAuditLog("cleanup.jsonl") && isAuditLog("audit.log") && isAuditLog("p0-write.jsonl") && isAuditLog("skill.jsonl"), "");
  check("审计轮转名识别", isAuditLog(rotateLogName("audit.log", 1)) && isAuditLog(rotateLogName("cleanup.jsonl", 1)) && isAuditLog(rotateLogName("skill.jsonl", 3)) && isAuditLog("p0-write.jsonl.gz"), "");
  check("审计复合后缀识别", isAuditLog("audit.log.1.gz") && isAuditLog("cleanup.jsonl.20260101.gz") && isAuditLog("skill.3.jsonl.gz"), "");

  // A2 日志清理计划
  const files = [
    { name: "old.log", size: 30 * 1024 * 1024, mtimeMs: 1 },
    { name: "mid.log", size: 30 * 1024 * 1024, mtimeMs: 2 },
    { name: "cleanup.jsonl", size: 30 * 1024 * 1024, mtimeMs: 3 },
  ];
  const plan = planLogCleanup(files, { maxMB: 50 });
  check(
    "日志超限删最旧至 80%",
    plan.delete.length === 2 && plan.delete[0] === "old.log" && plan.delete[1] === "mid.log" && plan.remaining <= 40 * 1024 * 1024,
    JSON.stringify(plan),
  );
  const mixed = planLogCleanup(
    [
      { name: "cleanup.jsonl", size: 60 * 1024 * 1024, mtimeMs: 1 },
      { name: "recent.log", size: 10 * 1024 * 1024, mtimeMs: 9 },
    ],
    { maxMB: 50 },
  );
  check("审计自身超限不删普通日志", mixed.warn === true && mixed.delete.length === 0, JSON.stringify(mixed));
  const auditOnly = planLogCleanup([{ name: "cleanup.jsonl", size: 60 * 1024 * 1024, mtimeMs: 1 }], { maxMB: 50 });
  check("全审计超限只告警", auditOnly.warn === true && auditOnly.delete.length === 0, JSON.stringify(auditOnly));
  const noMtime = planLogCleanup(
    [
      { name: "a.log", size: 40 * 1024 * 1024, mtimeMs: 1 },
      { name: "b.log", size: 40 * 1024 * 1024 },
    ],
    { maxMB: 50 },
  );
  check("mtime 无效不优先删", noMtime.delete[0] === "a.log" && noMtime.delete.length === 1, JSON.stringify(noMtime));

  // host 目录被预置为 junction -> 必须拒绝，不能逃逸统一根。
  // outside 已在孤儿用例前创建。
  let linkMade = false;
  try {
    symlinkSync(outside, join(tmpRoot(), "evilhost"), "junction");
    linkMade = true;
  } catch {
    // 无权限创建链接时跳过，记录原因
  }
  if (linkMade) {
    let linkedThrew = false;
    try {
      makeTempDir("evilhost", "x");
    } catch {
      linkedThrew = true;
    }
    check("junction host 被拒绝", linkedThrew === true, "");
  } else {
    checkSkip("junction host 用例（无创建链接权限）");
  }

  const before = countPrefix(pluginTmp(), "import-");
  try {
    parseImport(Buffer.from("not a zip"), "x.zip");
  } catch {
    // 预期抛错
  }
  const after = countPrefix(pluginTmp(), "import-");
  check("parseImport 异常无残留", after === before, before + " -> " + after);

  const bundleBefore = countPrefix(pluginTmp(), "bundle-");
  const zipPath = join(root, "out.zip");
  exportBundle({ projectDir: join(root, "proj"), pid: "p_test" }, zipPath, [], { source: "test" });
  const bundleAfter = countPrefix(pluginTmp(), "bundle-");
  check("exportBundle 成功无残留", bundleAfter === bundleBefore, bundleBefore + " -> " + bundleAfter);
  check("exportBundle 产物存在", existsSync(zipPath), zipPath);

  const zipList = runTar(["-tf", zipPath]);
  check("导出包不含 owner 文件", !String(zipList).includes(".alm-owner.json"), String(zipList).replace(/\n/g, " "));

  const badBefore = countPrefix(pluginTmp(), "bundle-");
  let badThrew = false;
  try {
    exportBundle({ projectDir: join(root, "proj"), pid: "p_test" }, join(root, "no-such-dir", "bad.zip"), [], {});
  } catch {
    badThrew = true;
  }
  const badAfter = countPrefix(pluginTmp(), "bundle-");
  check("exportBundle 异常抛错", badThrew, "");
  check("exportBundle 异常无残留", badAfter === badBefore, badBefore + " -> " + badAfter);

  const transferCode = engineText("transfer.mjs");
  const bundleCode = engineText("bundle.mjs");
  const guiCode = engineText("gui-server.mjs");
  check("transfer 走统一根", transferCode.includes("makeTempDir") && !transferCode.includes("mkdtempSync") && !transferCode.includes("node:os"), "");
  check("bundle 走统一根", bundleCode.includes("makeTempDir") && !bundleCode.includes("mkdtempSync") && !bundleCode.includes("node:os"), "");
  check("gui 导出走统一根", guiCode.includes('makeTempDir("plugin", "export")') && !guiCode.includes("alm-export-"), "");
  check("transfer/bundle 有 finally 清理", /finally\s*\{\s*try\s*\{\s*rmSync/s.test(transferCode) && /finally\s*\{\s*try\s*\{\s*rmSync/s.test(bundleCode), "");

  // ===== A3 引擎 =====
  const dd = resolveDataDir();
  const oldDir = makeTempDir("engine", "old");
  const ownerFile = join(oldDir, ".alm-owner.json");
  const oldOwner = JSON.parse(readFileSync(ownerFile, "utf8"));
  oldOwner.createdAt = new Date(Date.now() - 10 * 86400000).toISOString();
  oldOwner.heartbeatAt = oldOwner.createdAt;
  oldOwner.pid = 999999;
  writeFileSync(ownerFile, JSON.stringify(oldOwner));
  const r1 = runSweep({ dataDir: dd, osTmp: false, mode: "deep" });
  check("过期 owner 被清理", !existsSync(oldDir) && r1.deleted >= 1, JSON.stringify(r1));

  const keepDir = makeTempDir("engine", "keep");
  runSweep({ dataDir: dd, osTmp: false, mode: "fast" });
  check("新鲜 owner 保留", existsSync(keepDir), keepDir);

  const orphan2 = join(pluginTmp(), "engine-" + process.pid + "-" + "e".repeat(32));
  mkdirSync(orphan2);
  writeFileSync(join(orphan2, "x.txt"), "x");
  const old3 = new Date(Date.now() - 2 * 86400000);
  utimesSync(join(orphan2, "x.txt"), old3, old3);
  utimesSync(orphan2, old3, old3);
  runSweep({ dataDir: dd, osTmp: false, mode: "fast" });
  check("孤儿目录被清理", !existsSync(orphan2), orphan2);

  const dryDir = makeTempDir("engine", "dry");
  const dryOwnerFile = join(dryDir, ".alm-owner.json");
  const dryOwner = JSON.parse(readFileSync(dryOwnerFile, "utf8"));
  dryOwner.createdAt = new Date(Date.now() - 10 * 86400000).toISOString();
  dryOwner.heartbeatAt = dryOwner.createdAt;
  dryOwner.pid = 999999;
  writeFileSync(dryOwnerFile, JSON.stringify(dryOwner));
  const rDry = runSweep({ dataDir: dd, osTmp: false, mode: "fast", dryRun: true });
  check("dry-run 不删除", existsSync(dryDir) && rDry.dryRun === true, JSON.stringify(rDry));
  runSweep({ dataDir: dd, osTmp: false, mode: "fast" });
  check("dry-run 后正常清理", !existsSync(dryDir), dryDir);

  const logsDir = join(dd, "logs");
  mkdirSync(logsDir, { recursive: true });
  const bigLog = join(logsDir, "big.log");
  writeFileSync(bigLog, Buffer.alloc(2 * 1024 * 1024, 97));
  setSweepConfig(dd, { logRotateMB: 1, logMaxMB: 10 });
  runSweep({ dataDir: dd, osTmp: false, mode: "fast" });
  check("单文件超限轮转", !existsSync(bigLog) && existsSync(bigLog + ".1"), "");

  // 审计豁免：审计 6MB + 普通 4MB/1MB，总量超 10MB，只删最旧普通日志，审计保留。
  const auditBig = join(logsDir, "cleanup.jsonl");
  writeFileSync(auditBig, Buffer.alloc(6 * 1024 * 1024, 97));
  const oldLog = join(logsDir, "old.log");
  writeFileSync(oldLog, Buffer.alloc(4 * 1024 * 1024, 97));
  const oldTime = new Date(Date.now() - 3600000);
  utimesSync(oldLog, oldTime, oldTime);
  const newLog = join(logsDir, "new.log");
  writeFileSync(newLog, Buffer.alloc(1 * 1024 * 1024, 97));
  setSweepConfig(dd, { logMaxMB: 10, logRotateMB: 100 });
  runSweep({ dataDir: dd, osTmp: false, mode: "fast" });
  check("审计超限仍保留", existsSync(auditBig), "");
  check("最旧普通日志被删", !existsSync(oldLog), "");
  check("新普通日志保留", existsSync(newLog), "");

  const hooksDir = join(dd, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const oldGate = join(hooksDir, "gate-old.json");
  writeFileSync(oldGate, "{}");
  const gOld = new Date(Date.now() - 40 * 86400000);
  utimesSync(oldGate, gOld, gOld);
  const newGate = join(hooksDir, "gate-new.json");
  writeFileSync(newGate, "{}");
  runSweep({ dataDir: dd, osTmp: false, mode: "deep" });
  check("过期 gate 清理", !existsSync(oldGate) && existsSync(newGate), "");

  check("审计文件写入", existsSync(join(logsDir, "cleanup.jsonl")) && readFileSync(join(logsDir, "cleanup.jsonl"), "utf8").trim().split(/\r?\n/).length >= 1, "");
  const st = sweepStatus(dd);
  check("status 含上次运行", !!st.state.lastRun && st.sizes.logs.bytes > 0, JSON.stringify(st.state));

  // trash 以入站时间为准：刚移入的旧 mtime 文件不删；入站超 3 天才删。
  const trashDir = join(dd, "trash");
  mkdirSync(trashDir, { recursive: true });
  const trashedOld = join(trashDir, "old-file.txt");
  writeFileSync(trashedOld, "old");
  const tOld = new Date(Date.now() - 5 * 86400000);
  utimesSync(trashedOld, tOld, tOld);
  runSweep({ dataDir: dd, osTmp: false, mode: "deep" });
  check("刚移入的旧 mtime 文件不删", existsSync(trashedOld), trashedOld);
  const trIndex = JSON.parse(readFileSync(join(trashDir, "index.json"), "utf8"));
  check("trash 入站时间已登记", !!trIndex["old-file.txt"], JSON.stringify(trIndex));
  runSweep({ dataDir: dd, osTmp: false, mode: "deep", now: Date.now() + 4 * 86400000 });
  check("入站超 3 天删除", !existsSync(trashedOld), trashedOld);

  // rename 方式重新移入同名条目：index 旧 at 早于 ctime -> 重置，不早删。
  const staging = join(root, "staging.txt");
  writeFileSync(staging, "x");
  const sOld = new Date(Date.now() - 5 * 86400000);
  utimesSync(staging, sOld, sOld);
  writeFileSync(
    join(trashDir, "index.json"),
    JSON.stringify({ "renamed.txt": { at: new Date(Date.now() - 4 * 86400000).toISOString() } }),
  );
  renameSync(staging, join(trashDir, "renamed.txt"));
  const rRenamed = runSweep({ dataDir: dd, osTmp: false, mode: "deep" });
  check("rename 重入不早删", existsSync(join(trashDir, "renamed.txt")), JSON.stringify(rRenamed));

  const lockFile = join(dd, "tmp", "cleanup", ".lock");
  mkdirSync(dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  const rLock = runSweep({ dataDir: dd, osTmp: false, mode: "fast" });
  check("并发锁生效", rLock.locked === true, JSON.stringify(rLock));
  rmSync(lockFile, { force: true });

  const bulkName = "bulk-" + process.pid;
  const bulkDir = join(dd, "trash", bulkName);
  mkdirSync(bulkDir, { recursive: true });
  for (let i = 0; i < 501; i++) writeFileSync(join(bulkDir, "f" + i + ".txt"), "x");
  const bOld = new Date(Date.now() - 10 * 86400000);
  for (let i = 0; i < 501; i++) utimesSync(join(bulkDir, "f" + i + ".txt"), bOld, bOld);
  utimesSync(bulkDir, bOld, bOld);
  writeFileSync(
    join(dd, "trash", "index.json"),
    JSON.stringify({ [bulkName]: { at: new Date().toISOString() } }),
  );
  const rBulk = runSweep({ dataDir: dd, osTmp: false, mode: "deep", now: Date.now() + 4 * 86400000 });
  check("批量超限降级", rBulk.pending === true && existsSync(bulkDir), JSON.stringify({ pending: rBulk.pending, dryRun: rBulk.dryRun }));
  rmSync(bulkDir, { recursive: true, force: true });

  const osTmp = join(root, "os-tmp");
  mkdirSync(osTmp, { recursive: true });
  const legacyFile = join(osTmp, "alm-sweep-test-" + process.pid + "-" + Date.now() + ".tmp");
  writeFileSync(legacyFile, "x");
  const lOld = new Date(Date.now() - 4 * 86400000);
  utimesSync(legacyFile, lOld, lOld);
  const otherFile = join(osTmp, "not-whitelist-" + process.pid + ".tmp");
  writeFileSync(otherFile, "x");
  utimesSync(otherFile, lOld, lOld);
  // 1.6.0 修复轮 F9（P2-3）：目录版白名单（先 latestMtimeMs 判定，超 3 天才 treeSize + 删除）。
  const legacyDirOld = join(osTmp, "alm-sweep-dir-old-" + process.pid);
  mkdirSync(join(legacyDirOld, "sub"), { recursive: true });
  writeFileSync(join(legacyDirOld, "sub", "a.tmp"), "x");
  utimesSync(join(legacyDirOld, "sub", "a.tmp"), lOld, lOld);
  utimesSync(join(legacyDirOld, "sub"), lOld, lOld);
  utimesSync(legacyDirOld, lOld, lOld);
  const legacyDirNew = join(osTmp, "alm-sweep-dir-new-" + process.pid);
  mkdirSync(legacyDirNew, { recursive: true });
  writeFileSync(join(legacyDirNew, "b.tmp"), "x");
  runSweep({ dataDir: dd, osTmp, mode: "deep" });
  check("历史白名单自动删", !existsSync(legacyFile), legacyFile);
  check("非白名单保留", existsSync(otherFile), otherFile);
  check("历史白名单目录（超 3 天）自动删", !existsSync(legacyDirOld), legacyDirOld);
  check("历史白名单目录（新文件）保留", existsSync(legacyDirNew), legacyDirNew);
  rmSync(otherFile, { force: true });
  rmSync(legacyDirNew, { recursive: true, force: true });

  // A8 项目 trash：入站 3 天自动删、keep 标记、purge 记录。
  const projDir = join(root, "proj-a8");
  const projTrash = join(projDir, "trash");
  mkdirSync(projTrash, { recursive: true });
  const ptOld = join(projTrash, "old.txt");
  writeFileSync(ptOld, "x");
  const ptNew = join(projTrash, "new.txt");
  writeFileSync(ptNew, "x");
  const a8base = Date.now();
  writeFileSync(
    join(projTrash, "index.json"),
    JSON.stringify({
      "old.txt": { at: new Date(a8base).toISOString() },
      "new.txt": { at: new Date(a8base + 4 * 86400000).toISOString() },
    }),
  );
  runSweep({ dataDir: dd, osTmp: false, mode: "deep", projects: [projDir], now: a8base + 4 * 86400000 });
  check("项目 trash 3 天删除", !existsSync(ptOld), "");
  check("项目 trash 新条目保留", existsSync(ptNew), "");
  check("项目 trash purge 记录", existsSync(join(projTrash, "purge.jsonl")));

  const ptKeep = join(projTrash, "keep.txt");
  writeFileSync(ptKeep, "x");
  writeFileSync(
    join(projTrash, "index.json"),
    JSON.stringify({
      "keep.txt": { at: new Date(a8base).toISOString(), keep: true },
      "new.txt": { at: new Date(a8base + 4 * 86400000).toISOString() },
    }),
  );
  runSweep({ dataDir: dd, osTmp: false, mode: "deep", projects: [projDir], now: a8base + 4 * 86400000 });
  check("项目 trash keep 标记", existsSync(ptKeep), "");

  const purgeFile = join(projTrash, "purge.jsonl");
  const purgeBefore = readFileSync(purgeFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
  const ptDry = join(projTrash, "dry.txt");
  writeFileSync(ptDry, "x");
  writeFileSync(
    join(projTrash, "index.json"),
    JSON.stringify({
      "dry.txt": { at: new Date(a8base).toISOString() },
      "new.txt": { at: new Date(a8base + 4 * 86400000).toISOString() },
    }),
  );
  runSweep({ dataDir: dd, osTmp: false, mode: "deep", projects: [projDir], now: a8base + 4 * 86400000, dryRun: true });
  const purgeAfter = readFileSync(purgeFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
  check("dry-run 不写 purge", purgeAfter === purgeBefore && existsSync(ptDry), purgeBefore + " -> " + purgeAfter);

  const c1 = setSweepConfig(dd, { trashDays: 5, logMaxMB: 60 });
  const c2 = setSweepConfig(dd, { trashDays: 8 });
  check("配置保存与越界拒绝", c1.ok === true && readSweepConfig(dd).config.trashDays === 5 && c2.ok === false, JSON.stringify(c2.errors));

  rmSync(keepDir, { recursive: true, force: true });
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail) + (skip ? "，跳过 " + skip : ""));
if (fail) {
  process.exit(1);
} else {
  console.log("SWEEP OK(" + pass + ")" + (skip ? " SKIP(" + skip + ")" : ""));
}
