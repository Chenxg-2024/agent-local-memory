// Author: Ansel · Chen
// M3 T303：执行器定向测试（临时夹具；授权/时效/静默/只读预检/成功执行/异常与失败自动回滚/备份后变更/失败清备份/事务内核对/已安装引擎兼容；不触真实库）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { JournalStore } from "../engine/shard.mjs";
import { freezeStore, buildPlan, planAuthorizationSummary, runPrecheck, runExecute, runPostcheck, runInstalledEngineCompat, applyPlanToStore } from "../tools/r2-cleanup.mjs";
import { whitelistHit } from "../tools/cleanup-history.mjs";

let pass = 0, fail = 0, skip = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 220) : "")); if (ok) pass++; else fail++; };
const base = mkdtempSync(join(tmpdir(), "am-r2exec-"));
const runDate = "20991231";
const now = new Date("2099-12-31T08:00:00.000Z");
function countMemOf(store) { let n = 0; for (const k of store.map.keys()) if (String(k).startsWith("mem:")) n++; return n; }
function disabledOf(store) { let n = 0; for (const [k, rec] of store.map) if (String(k).startsWith("mem:") && rec && rec.disabled === true) n++; return n; }
function vectorStateFor(store) { const keys = [...(store.vec ? store.vec.keys() : [])].sort(); return { count: keys.length, keys }; }
async function makeFixture(tag) {
  const root = join(base, tag, "repo");
  const home = join(base, tag, "home");
  const am = join(home, ".agent-memory");
  mkdirSync(join(root, "output"), { recursive: true });
  mkdirSync(am, { recursive: true });
  writeFileSync(join(am, "opts.json"), "{}\n", "utf8");
  const store = new JournalStore(join(am, "memory"));
  await store.ensureLoaded();
  const ts = now.getTime();
  const recs = [
    ["mem:tool_old1", { kind: "tool", scope: "project", projectID: "p1", priority: 4, layer: "A", source: "opencode", tags: ["tool-log"], text: "调用: ls …[已截断]\n结果: 输出 …[已截断]", ts }],
    ["mem:tool_new", { kind: "tool", scope: "project", projectID: "p1", priority: 4, layer: "A", source: "opencode", tags: ["tool-log"], text: "调用: ls\n结果: 正常完整结果", ts }],
    ["mem:user_auto_poll", { kind: "user", scope: "project", projectID: "p1", priority: 4, source: "cli", tags: [], text: "这是随机数据用于容量测试", ts }],
    ["mem:fact_manual_poll", { kind: "fact", scope: "project", projectID: "p1", priority: 3, source: "", tags: [], text: "这是随机数据 ABC123 测试", ts }],
    ["mem:note_manual_nosem", { kind: "note", scope: "project", projectID: "p1", priority: 4, source: "", tags: [], text: "abc123 好", ts }],
    ["mem:note_auto_nosem", { kind: "note", scope: "project", projectID: "p1", priority: 4, source: "opencode", tags: [], text: "嗯", ts }],
    ["mem:user_manual_nosem", { kind: "user", scope: "project", projectID: "p1", priority: 4, source: "", tags: [], text: "ok", ts }],
    ["mem:note_clean", { kind: "note", scope: "project", projectID: "p1", priority: 4, source: "", tags: [], text: "项目治理必须保留台账记录。", ts }],
    ["mem:fact_disabled", { kind: "fact", scope: "global", priority: 3, source: "", tags: [], disabled: true, text: "系统必须记录禁用事实的保留情况。", ts }],
    ["mem:user_clean", { kind: "user", scope: "project", projectID: "p1", priority: 4, source: "workbuddy", tags: ["auto-capture"], text: "用户偏好：接口返回必须脱敏后再写入日志。", ts }],
  ];
  await store.transaction((tx) => { for (const [k, v] of recs) tx.set(k, { id: k, ...v }); tx.set("vec:mem:tool_old1", { v: [0.1, 0.2, 0.3] }); });
  await store.flush?.();
  const fr = freezeStore({ home, root, runDate, now });
  const planFile = join(root, "plan.json");
  const plan = await buildPlan({ archiveDir: fr.archiveDir, runDate, outFile: planFile, root });
  // 冻结后窗口新增记录/向量（逻辑库总数 11；计划仍 10 条）
  const live = new JournalStore(join(am, "memory"));
  await live.ensureLoaded();
  await live.transaction((tx) => {
    tx.set("mem:live-delta", { id: "mem:live-delta", ts: now.getTime(), scope: "project", projectID: "p1", kind: "note", priority: 4, text: "窗口新增记录（T303 执行器夹具）", tags: [] });
    tx.set("vec:mem:live-delta", { v: [0.7, 0.8] });
  });
  await live.flush?.();
  const authDir = join(root, "docs", "reviews", "1.6.0-fixed-r2");
  mkdirSync(authDir, { recursive: true });
  const authFile = join(authDir, "m3-delete-authorization.md");
  const authSummary = planAuthorizationSummary(plan, { root });
  const authObj = { schema: "r2-cleanup-authorization/v1", userQuote: "测试夹具授权原文", authorizedAt: new Date().toISOString(), planSha256: plan.planSha256, deleteSummary: authSummary.deleteSummary, scope: ["delete", "restore", "quarantine", "write-quiescence", "instant-backup", "rollback"], writeQuiescenceAuthorized: true, instantBackupAuthorized: true, rollbackFromInstantBackupAuthorized: true, oldVersionRuleDecision: "keep-current-rule-isolate-66" };
  const writeAuth = (o) => writeFileSync(authFile, "# fixture auth\n\n```json\n" + JSON.stringify(o, null, 2) + "\n```\n", "utf8");
  return { root, home, am, fr, planFile, plan, authFile, authSummary, authObj, writeAuth, liveShard: join(am, "memory.shard") };
}
try {
  const A = await makeFixture("A");
  // 1) 无授权 → AUTH_REQUIRED，真实库不动，且写阻断回执
  const noAuthOut = join(A.root, "exec-noauth.json");
  const rNoAuth = await runExecute({ planFile: A.planFile, root: A.root, realDataDir: A.am, authorizationFile: join(A.root, "no-such-auth.md"), quiescenceMs: 60, outFile: noAuthOut });
  check("execute 闸门：缺授权文件 → AUTH_REQUIRED、零写入、写回执", rNoAuth.ok === false && rNoAuth.code === "AUTH_REQUIRED" && rNoAuth.realLibraryWritten === false && existsSync(A.liveShard) && existsSync(noAuthOut) && JSON.parse(readFileSync(noAuthOut, "utf8")).code === "AUTH_REQUIRED", JSON.stringify({ code: rNoAuth.code, errors: rNoAuth.errors }));
  // 2) 篡改授权 planSha → AUTH_INVALID，写回执
  A.writeAuth({ ...A.authObj, planSha256: "0".repeat(64) });
  const badAuthOut = join(A.root, "exec-badauth.json");
  const rBadAuth = await runExecute({ planFile: A.planFile, root: A.root, realDataDir: A.am, authorizationFile: A.authFile, quiescenceMs: 60, outFile: badAuthOut });
  check("execute 闸门：授权 planSha 不匹配 → AUTH_INVALID、零写入、写回执", rBadAuth.ok === false && rBadAuth.code === "AUTH_INVALID" && rBadAuth.realLibraryWritten === false && existsSync(badAuthOut) && JSON.parse(readFileSync(badAuthOut, "utf8")).code === "AUTH_INVALID", JSON.stringify(rBadAuth.errors));
  A.writeAuth(A.authObj);
  // 3) 静默检查：期间写入 → NOT_QUIESCENT，真实库不动，写回执
  const probe = join(A.liveShard, "quiesce-probe.tmp");
  const noQuietOut = join(A.root, "exec-noquiet.json");
  const rNoQuiet = await runExecute({ planFile: A.planFile, root: A.root, realDataDir: A.am, authorizationFile: A.authFile, quiescenceMs: 100, testMutateDuringQuiescence: () => writeFileSync(probe, "x", "utf8"), outFile: noQuietOut });
  check("execute 闸门：静默窗口内真实 shard 变化 → NOT_QUIESCENT、零写入、写回执", rNoQuiet.ok === false && rNoQuiet.code === "NOT_QUIESCENT" && rNoQuiet.realLibraryWritten === false && rNoQuiet.quiescence && rNoQuiet.quiescence.stable === false && existsSync(noQuietOut), JSON.stringify({ code: rNoQuiet.code, q: rNoQuiet.quiescence && rNoQuiet.quiescence.stable }));
  try { unlinkSync(probe); } catch {}
  // 4) 只读预检：unplanned=1、计划项全匹配、真实库只读未变
  const pc = await runPrecheck({ planFile: A.planFile, root: A.root, realDataDir: A.am, outFile: join(A.root, "precheck.json") });
  check("precheck：只读复制真实库副本加载，计划项 checked10/error0、unplannedCount=1(live-delta)、只读指纹前后未变", pc.ok === true && pc.realLibraryReadOnlyUnchanged === true && pc.check.ok === true && pc.check.checked === 10 && pc.check.errorCount === 0 && pc.check.unplannedCount === 1 && pc.check.unplanned[0].id === "mem:live-delta" && pc.store.memCount === 11 && pc.store.vectorKeys === 2 && existsSync(join(A.root, "precheck.json")), JSON.stringify({ store: pc.store, check: { checked: pc.check.checked, unplanned: pc.check.unplannedCount } }));
  // 5) 成功执行（夹具）：即时备份+工作副本 apply+原子切换+复验 11→10（delta 保留）、向量集合级核对、旧目录清理
  const rOk = await runExecute({ planFile: A.planFile, root: A.root, realDataDir: A.am, authorizationFile: A.authFile, quiescenceMs: 80, outFile: join(A.root, "execute.json") });
  check("execute 成功：授权+静默+即时备份(vectors)+计划应用+真实库原子切换+只读副本复验，delta 保留/10条/向量1/旧目录清理", rOk.ok === true && rOk.code === "OK" && rOk.realLibraryWritten === true && rOk.apply.deleted === 1 && rOk.apply.quarantined === 4 && rOk.apply.restoredVerified === 1 && rOk.apply.vectorsRemoved === 1 && rOk.apply.inTxCheck === true && rOk.precheck.backupMemCount === 11 && rOk.precheck.unplannedCount === 1 && rOk.postVerify.ok === true && rOk.postVerify.memCount === 10 && rOk.postVerify.disabledCount === 5 && rOk.postVerify.unplannedCount === 1 && rOk.postVerify.vectors.actualVectorKeys === 1 && rOk.postVerify.vectors.orphanRemovedCount === 0 && rOk.liveTreeMatchesWork === true && rOk.oldLiveCleanup.ok === true && rOk.tempCleaned === true && existsSync(rOk.receiptFile) && existsSync(rOk.instantBackup.dir), JSON.stringify({ code: rOk.code, apply: rOk.apply, post: { mem: rOk.postVerify && rOk.postVerify.memCount, vec: rOk.postVerify && rOk.postVerify.vectors && rOk.postVerify.vectors.actualVectorKeys } }));
  check("execute：即时备份持久目录位于 history/archive/pre-1.6.0-fixed-r2-cleanup-20991231-instant-* 且命中 r2-freeze-backup 白名单、verified=true、含 vectors 清单（成功路径保留备份）", rOk.instantBackup && rOk.instantBackup.dir.includes("pre-1.6.0-fixed-r2-cleanup-20991231-instant-") && whitelistHit(rOk.instantBackup.dir, { root: A.root, home: A.home, tempDir: tmpdir() }) === "r2-freeze-backup" && rOk.instantBackup.verified === true && rOk.instantBackup.vectors && rOk.instantBackup.vectors.count === 2 && existsSync(join(rOk.instantBackup.dir, "backup-manifest.json")), JSON.stringify({ dir: rOk.instantBackup && rOk.instantBackup.dir.split("archive").slice(-1)[0], wl: rOk.instantBackup ? whitelistHit(rOk.instantBackup.dir, { root: A.root, home: A.home, tempDir: tmpdir() }) : "" }));
  const liveA = new JournalStore(join(A.am, "memory"));
  await liveA.ensureLoaded();
  check("execute 后真实库状态：tool_old1 不存在、live-delta 保留、10 条、disabled5、向量仅 vec:mem:live-delta", !liveA.map.has("mem:tool_old1") && liveA.map.has("mem:live-delta") && countMemOf(liveA) === 10 && disabledOf(liveA) === 5 && liveA.vec.size === 1 && liveA.vec.has("vec:mem:live-delta"), JSON.stringify({ mem: countMemOf(liveA), vec: [...liveA.vec.keys()] }));
  const postA = await runPostcheck({ planFile: A.planFile, root: A.root, realDataDir: A.am, backupDir: rOk.instantBackup.dir, outFile: join(A.root, "postcheck.json") });
  check("postcheck 独立复检（只读副本）：counts 全 0、memCount10/expected10、disabled5、unplanned1(live-delta)保留、向量期望1/实际1/孤儿0、备份 verify=true、只读指纹未变", postA.ok === true && postA.realLibraryReadOnlyUnchanged === true && Object.values(postA.counts).every((n) => n === 0) && postA.memCount === 10 && postA.expectedMemCount === 10 && postA.disabledCount === 5 && postA.expectedDisabled === 5 && postA.unplannedCount === 1 && postA.unplanned[0].id === "mem:live-delta" && postA.backup && postA.backup.ok === true && postA.vectors && postA.vectors.expectedRemaining === 1 && postA.vectors.actual === 1 && postA.vectors.extraKeys.length === 0 && postA.vectors.missingButRecordExists.length === 0 && postA.realDataDirShardEntries.includes("memory.shard") && existsSync(join(A.root, "postcheck.json")), JSON.stringify({ ok: postA.ok, counts: postA.counts, mem: postA.memCount, unplanned: postA.unplannedCount, vectors: postA.vectors && { exp: postA.vectors.expectedRemaining, act: postA.vectors.actual, ok: postA.vectors.ok } }));

  // 6) 失败注入（复验失败）：自动从即时备份回滚，真实库恢复 11 条+2 向量，回执 rolledBack=true，旧目录清理独立报告
  const B = await makeFixture("B");
  B.writeAuth(B.authObj);
  const rbRes = await runExecute({ planFile: B.planFile, root: B.root, realDataDir: B.am, authorizationFile: B.authFile, quiescenceMs: 80, testFailAfterSwap: true, outFile: join(B.root, "execute-rollback.json") });
  const liveB = new JournalStore(join(B.am, "memory"));
  await liveB.ensureLoaded();
  const Bvec = vectorStateFor(liveB);
  check("execute 回滚演练：切换后复验失败 → 自动从即时备份就地回滚，真实库恢复 11 条/2 向量、指纹=即时备份、旧目录已清理、回执存在", rbRes.ok === false && rbRes.code === "POST_VERIFY_FAILED_ROLLED_BACK" && rbRes.rolledBack === true && rbRes.rollback && rbRes.rollback.matchesInstantBackup === true && rbRes.realLibraryWritten === true && rbRes.oldLiveDirAfterRollback && rbRes.oldLiveDirAfterRollback.ok === true && countMemOf(liveB) === 11 && Bvec.count === 2 && existsSync(rbRes.receiptFile) && existsSync(B.liveShard), JSON.stringify({ code: rbRes.code, rolledBack: rbRes.rolledBack, mem: countMemOf(liveB), vec: Bvec.count, oldDir: rbRes.oldLiveDirAfterRollback }));

  // 7) P2-1：切换后复验段抛异常 → 自动回滚 + 写回执 POST_SWAP_EXCEPTION_ROLLED_BACK
  const E = await makeFixture("E");
  E.writeAuth(E.authObj);
  const teRes = await runExecute({ planFile: E.planFile, root: E.root, realDataDir: E.am, authorizationFile: E.authFile, quiescenceMs: 80, testThrowAfterSwap: true, outFile: join(E.root, "execute-throw.json") });
  const liveE = new JournalStore(join(E.am, "memory"));
  await liveE.ensureLoaded();
  const Evec = vectorStateFor(liveE);
  check("execute 异常回滚：切换后抛异常 → 自动回滚、真实库恢复 11 条/2 向量、指纹=即时备份、写回执 POST_SWAP_EXCEPTION_ROLLED_BACK、旧目录清理", teRes.ok === false && teRes.code === "POST_SWAP_EXCEPTION_ROLLED_BACK" && teRes.rolledBack === true && teRes.rollback && teRes.rollback.matchesInstantBackup === true && String(teRes.postSwapException || "").includes("injected-post-swap-exception") && teRes.oldLiveDirAfterRollback && teRes.oldLiveDirAfterRollback.ok === true && countMemOf(liveE) === 11 && Evec.count === 2 && existsSync(teRes.receiptFile), JSON.stringify({ code: teRes.code, rolledBack: teRes.rolledBack, mem: countMemOf(liveE), vec: Evec.count, oldDir: teRes.oldLiveDirAfterRollback && teRes.oldLiveDirAfterRollback.ok }));

  // 8) D-2：备份之后、切换之前真实库变化 → LIVE_CHANGED_DURING_EXECUTION、零写入、保留备份
  const F = await makeFixture("F");
  F.writeAuth(F.authObj);
  const lateOut = join(F.root, "execute-late.json");
  const lateRes = await runExecute({ planFile: F.planFile, root: F.root, realDataDir: F.am, authorizationFile: F.authFile, quiescenceMs: 80, testMutateAfterBackup: ({ realShard }) => writeFileSync(join(realShard, "late-write.tmp"), "late", "utf8"), outFile: lateOut });
  check("execute 备份后变更：实时库指纹≠即时备份 → LIVE_CHANGED_DURING_EXECUTION、零写入、备份保留(untouched=false)、回执存在", lateRes.ok === false && lateRes.code === "LIVE_CHANGED_DURING_EXECUTION" && lateRes.realLibraryWritten === false && lateRes.realLibraryUntouched === false && lateRes.instantBackupCleaned === false && lateRes.livePreSwap && lateRes.livePreSwap.treeSha256 !== lateRes.instantBackup.treeSha256 && existsSync(lateRes.instantBackup.dir) && existsSync(join(F.liveShard, "late-write.tmp")) && existsSync(lateOut), JSON.stringify({ code: lateRes.code, untouched: lateRes.realLibraryUntouched, backupKept: existsSync(lateRes.instantBackup.dir) }));

  // 9) P3-7：计划漂移（零写入失败）→ 写回执并清理本次即时备份（避免失败尝试累积约 643MB）
  const G = await makeFixture("G");
  G.writeAuth(G.authObj);
  const gStore = new JournalStore(join(G.am, "memory"));
  await gStore.ensureLoaded();
  const gRec = gStore.map.get("mem:tool_old1");
  await gStore.transaction((tx) => tx.set("mem:tool_old1", { ...gRec, text: String(gRec.text) + " [drift]" }));
  await gStore.flush?.();
  const driftRes = await runExecute({ planFile: G.planFile, root: G.root, realDataDir: G.am, authorizationFile: G.authFile, quiescenceMs: 80, outFile: join(G.root, "execute-drift.json") });
  const liveG = new JournalStore(join(G.am, "memory"));
  await liveG.ensureLoaded();
  check("execute 计划漂移：PLAN_DRIFT、零写入、真实库未变、本次即时备份已清理(instantBackupCleaned=true)、回执存在", driftRes.ok === false && driftRes.code === "PLAN_DRIFT" && driftRes.realLibraryWritten === false && driftRes.realLibraryUntouched === true && driftRes.instantBackupCleaned === true && !existsSync(driftRes.instantBackup.dir) && existsSync(driftRes.receiptFile) && liveG.map.has("mem:tool_old1") && String(liveG.map.get("mem:tool_old1").text).includes("[drift]"), JSON.stringify({ code: driftRes.code, cleaned: driftRes.instantBackupCleaned, backupExists: existsSync(driftRes.instantBackup.dir) }));

  // 10) P3-3：事务内二次核对（事务外校验通过后、事务内校验前发生漂移）→ plan-drift-in-tx 且零 ops
  const H = await makeFixture("H");
  const hStore = new JournalStore(join(H.am, "memory"));
  await hStore.ensureLoaded();
  const origTx = hStore.transaction.bind(hStore);
  let injected = false;
  hStore.transaction = async (fn) => origTx(async (tx) => {
    if (!injected) {
      injected = true;
      const rec = hStore.map.get("mem:note_clean");
      hStore.map.set("mem:note_clean", { ...rec, text: String(rec.text) + " [in-tx-drift]" });
    }
    return fn(tx);
  });
  const txRes = await applyPlanToStore(hStore, H.plan, { allowIdempotent: false });
  check("applyPlanToStore 事务内二次核对：进入事务后检测漂移 → plan-drift-in-tx、inTxCheck=false、零变更、delete 项仍在", txRes.ok === false && txRes.code === "plan-drift-in-tx" && txRes.inTxCheck === false && txRes.appliedChanges === 0 && txRes.deleted === 0 && txRes.quarantined === 0 && txRes.restoredActivated === 0 && hStore.map.has("mem:tool_old1") && injected === true, JSON.stringify({ code: txRes.code, inTxCheck: txRes.inTxCheck, applied: txRes.appliedChanges }));

  // 11) P3-8：授权时间时效（早于计划/过期、未来时间均 AUTH_INVALID 零写入）
  const I = await makeFixture("I");
  I.writeAuth({ ...I.authObj, authorizedAt: new Date(Date.now() - 73 * 3600 * 1000).toISOString() });
  const oldAuthOut = join(I.root, "exec-oldauth.json");
  const rOldAuth = await runExecute({ planFile: I.planFile, root: I.root, realDataDir: I.am, authorizationFile: I.authFile, quiescenceMs: 60, outFile: oldAuthOut });
  const oldErr = Array.isArray(rOldAuth.errors) ? rOldAuth.errors : [];
  I.writeAuth({ ...I.authObj, authorizedAt: "2099-01-01T00:00:00.000Z" });
  const futAuthOut = join(I.root, "exec-futauth.json");
  const rFutAuth = await runExecute({ planFile: I.planFile, root: I.root, realDataDir: I.am, authorizationFile: I.authFile, quiescenceMs: 60, outFile: futAuthOut });
  const futErr = Array.isArray(rFutAuth.errors) ? rFutAuth.errors : [];
  check("authorization 时效：早 73h 授权 → AUTH_INVALID(before-plan/expired)、未来授权 → AUTH_INVALID(in-future)、均零写入写回执", rOldAuth.ok === false && rOldAuth.code === "AUTH_INVALID" && (oldErr.includes("authorizedAt-before-plan") || oldErr.includes("authorization-expired")) && rFutAuth.ok === false && rFutAuth.code === "AUTH_INVALID" && futErr.includes("authorizedAt-in-future") && existsSync(oldAuthOut) && existsSync(futAuthOut), JSON.stringify({ old: oldErr, future: futErr }));

  // 12) P2-2：已安装宿主引擎打开清理后分片（沙盘只读副本）→ 记录数/disabled/哈希/向量一致，打开前后副本指纹不变
  const installedEngine = join(homedir(), ".config", "opencode", "plugins", "agent-local-memory", "engine", "shard.mjs");
  if (existsSync(installedEngine)) {
    const J = await makeFixture("J");
    const compatFile = join(J.root, "compat.json");
    const compat = await runInstalledEngineCompat({ planFile: J.planFile, root: J.root, realDataDir: J.am, installedEnginePath: installedEngine, outFile: compatFile });
    check("已安装宿主引擎兼容：沙盘清理后分片由已安装引擎打开两次 → 10 条/disabled5/逐条哈希/未计划保留/向量1、打开前后指纹一致、真实库只读未变", compat.ok === true && compat.installedEngine.sameAsDevEngine === true && compat.devApply.ok === true && compat.installedOpen.openReadOnlyUnchanged === true && compat.installedOpen.check.ok === true && compat.installedOpen.check.memCount === 10 && compat.installedOpen.check.disabledCount === 5 && compat.installedOpen.check.unplannedCount === 1 && compat.installedOpen.vectors.count === 1 && compat.installedReload.check.ok === true && compat.installedReload.vectors.count === 1 && compat.realLibraryReadOnlyUnchanged === true && existsSync(compatFile), JSON.stringify({ engineSha: compat.installedEngine.sha256.slice(0, 12), same: compat.installedEngine.sameAsDevEngine, open: { ok: compat.installedOpen.check.ok, mem: compat.installedOpen.check.memCount, disabled: compat.installedOpen.check.disabledCount, vec: compat.installedOpen.vectors.count, readOnly: compat.installedOpen.openReadOnlyUnchanged }, reloadOk: compat.installedReload.check.ok }));
  } else {
    skip++;
    console.log("SKIP  已安装宿主引擎不存在（" + installedEngine + "），本机无此路径时跳过兼容夹具");
  }
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log("\nR2 CLEANUP EXECUTE OK pass=" + pass + " fail=" + fail + (skip ? " skip=" + skip : ""));
if (fail) process.exit(1);
