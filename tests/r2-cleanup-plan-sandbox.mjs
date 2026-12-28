// Author: Ansel · Chen
// M3 T302：dry-run 精确计划 + 沙盘删除/恢复/隔离/幂等/备份回滚定向测试（临时夹具，不触真实库）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { JournalStore } from "../engine/shard.mjs";
import { freezeStore, verifyFreezeArchive, buildPlan, verifyPlan, planAuthorizationSummary, applyPlanToStore, runSandbox } from "../tools/r2-cleanup.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 220) : "")); if (ok) pass++; else fail++; };
const base = mkdtempSync(join(tmpdir(), "am-r2plan-"));
const root = join(base, "repo");
const home = join(base, "home");
const am = join(home, ".agent-memory");
const runDate = "20991231";
const now = new Date("2099-12-31T08:00:00.000Z");
try {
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
  await store.transaction((tx) => {
    for (const [k, v] of recs) tx.set(k, { id: k, ...v });
    tx.set("vec:mem:tool_old1", { v: [0.1, 0.2, 0.3] });
  });
  const fr = freezeStore({ home, root, runDate, now });
  const archiveDir = fr.archiveDir;

  const planFile = join(base, "plan.json");
  const plan = await buildPlan({ archiveDir, runDate, outFile: planFile, root });
  const vp = verifyPlan(planFile);
  check("plan：逐条生成（10 项：delete1/restore1/quarantine4/keep4），无通配 ID、唯一、按码点排序", plan.totalItems === 10 && plan.actions.delete === 1 && plan.actions.restore === 1 && plan.actions.quarantine === 4 && plan.actions.keep === 4 && plan.items.every((x) => x.id.startsWith("mem:") && !/[*?\[\]{}]/.test(x.id)) && new Set(plan.items.map((x) => x.id)).size === 10 && plan.items.every((x, i, a) => i === 0 || (a[i - 1].id < x.id || a[i - 1].id === x.id)), JSON.stringify(plan.actions));
  check("plan：每项含动作/分类/依据分类/内容 sha256/记录 sha256/字节数/脱敏摘要（不存原文）", plan.items.every((x) => x.action && x.category && /^[0-9a-f]{64}$/.test(x.textSha256) && /^[0-9a-f]{64}$/.test(x.recordSha256) && /^[0-9a-f]{64}$/.test(x.coreSha256) && Number.isInteger(x.bytes) && x.bytes > 0 && typeof x.summary === "string" && !/[A-Za-z0-9]/.test(x.summary)) && !readFileSync(planFile, "utf8").includes("ABC123") && !readFileSync(planFile, "utf8").includes("abc123"), "plan bytes=" + readFileSync(planFile, "utf8").length);
  check("plan：planSha256 固化可验证（verifyPlan ok，sha256 64 位，归档 manifest/tree 哈希写入）", vp.ok === true && /^[0-9a-f]{64}$/.test(plan.planSha256) && vp.planSha256 === plan.planSha256 && vp.computedSha256 === plan.planSha256 && plan.archiveManifestSha256 === fr.manifest.manifestSha256 && plan.archiveTreeSha256 === fr.manifest.treeSha256, plan.planSha256);
  const plan2 = await buildPlan({ archiveDir, runDate, outFile: join(base, "plan2.json"), root });
  check("plan：确定性复算（同快照两次生成 planSha256 一致）", plan2.planSha256 === plan.planSha256, plan2.planSha256);
  const tampered = JSON.parse(readFileSync(planFile, "utf8"));
  tampered.items[0].action = tampered.items[0].action === "keep" ? "delete" : "keep";
  writeFileSync(join(base, "plan-tampered.json"), JSON.stringify(tampered), "utf8");
  const vt = verifyPlan(join(base, "plan-tampered.json"));
  check("plan：篡改任一动作后 verifyPlan 拒绝（plan-sha256-mismatch）", vt.ok === false && vt.errors.some((x) => x.includes("plan-sha256-mismatch")), JSON.stringify(vt.errors));
  const nullPlan = JSON.parse(readFileSync(planFile, "utf8"));
  nullPlan.items.push(null);
  writeFileSync(join(base, "plan-null-item.json"), JSON.stringify(nullPlan), "utf8");
  let nullThrew = false, vn = null;
  try { vn = verifyPlan(join(base, "plan-null-item.json")); } catch { nullThrew = true; }
  check("plan：verifyPlan 对 null 项稳定返回错误（不抛异常）且拒绝", nullThrew === false && vn && vn.ok === false && vn.errors.includes("bad-item"), JSON.stringify(vn && vn.errors));
  const tamperedObj = JSON.parse(readFileSync(planFile, "utf8"));
  tamperedObj.items[0].action = tamperedObj.items[0].action === "keep" ? "delete" : "keep";
  const authTampered = planAuthorizationSummary(tamperedObj, { root });
  const missingAuth = planAuthorizationSummary(join(base, "no-such-plan.json"), { root });
  let fakeTxCalled = false;
  const fakeStore = { map: new Map(), vec: new Map(), transaction: async () => { fakeTxCalled = true; } };
  const guardTampered = await applyPlanToStore(fakeStore, tamperedObj, { allowIdempotent: false });
  check("auth-summary/applyPlanToStore 先自验 planSha256：篡改 items 后 auth-summary 拒绝输出（无 deleteSummary）、applyPlanToStore 返回 plan-sha-mismatch 且不进事务；读不存在计划返回 ok:false 不抛", authTampered.ok === false && authTampered.deleteSummary === undefined && authTampered.errors.some((x) => x.includes("plan-sha256-mismatch")) && missingAuth.ok === false && missingAuth.errors.some((x) => x.includes("plan-unreadable")) && guardTampered.ok === false && guardTampered.code === "plan-sha-mismatch" && fakeTxCalled === false, JSON.stringify({ auth: { ok: authTampered.ok, errors: authTampered.errors }, missing: missingAuth.errors, guard: { ok: guardTampered.ok, code: guardTampered.code } }));

  const sandboxOut = join(base, "sandbox.json");
  const sb = await runSandbox({ planFile, archiveDir, outFile: sandboxOut, root, realDataDir: am });
  check("sandbox：计划校验通过并执行沙盘（before10/delete1/quarantine4/restore1/after9；deleteRemaining0、mismatch0、删除记录向量 vectorsRemoved=1）", sb.ok === true && sb.planSha256 === plan.planSha256 && sb.precheck.beforeCount === 10 && sb.apply.deleted === 1 && sb.apply.skippedMissing === 0 && sb.apply.quarantined === 4 && sb.apply.restoredVerified === 1 && sb.apply.afterCount === 9 && sb.apply.afterDisabled === 5 && sb.apply.deleteRemaining === 0 && sb.apply.vectorsRemoved === 1 && Object.values(sb.apply.mismatches).every((n) => n === 0), JSON.stringify({ apply: sb.apply }));
  check("sandbox：二次应用幂等（appliedChanges=0、skippedMissing1、alreadyQuarantined4、无新增变化）", sb.idempotent.ok === true && sb.idempotent.appliedChanges === 0 && sb.idempotent.secondApply.skippedMissing === 1 && sb.idempotent.secondApply.alreadyQuarantined === 4 && sb.idempotent.secondApply.deleted === 0 && sb.idempotent.afterCount === 9, JSON.stringify(sb.idempotent));
  check("sandbox：以执行前即时备份原子暂存替换就地回滚完整恢复（10/10 记录哈希一致、hashMismatch=0、向量键哈希还原、in-place、即时备份含 vectors 清单）", sb.rollback.ok === true && sb.rollback.mode === "in-place-replace-from-instant-backup" && sb.rollback.replaceMode === "staging-copy-then-rename" && sb.rollback.replaceOk === true && sb.rollback.restoredCount === 10 && sb.rollback.hashMismatch === 0 && sb.rollback.vectorsRestored === true && sb.rollback.expectedVectorKeys === 1 && sb.rollback.vectorKeysAfterRollback === 1 && sb.instantBackup.verified === true && sb.instantBackup.vectors && sb.instantBackup.vectors.count === 1, JSON.stringify({ rollback: sb.rollback, instantBackup: sb.instantBackup }));
  check("sandbox：即时备份+窗口增量演练（期望值取自即时备份 vectors；应用后保留增量，回滚自即时备份恢复 11 条+2 向量、delta 哈希一致、计划 10 条哈希零差异）", sb.instantBackupDrill && sb.instantBackupDrill.ok === true && sb.instantBackupDrill.instantBackup.verified === true && sb.instantBackupDrill.instantBackup.vectors && sb.instantBackupDrill.instantBackup.vectors.count === 2 && sb.instantBackupDrill.before.backupVectorsMatchActual === true && sb.instantBackupDrill.before.memCount === 11 && sb.instantBackupDrill.afterApply.memCount === 10 && sb.instantBackupDrill.afterApply.vectorKeys === 1 && sb.instantBackupDrill.afterApply.expectedVectorKeys === 1 && sb.instantBackupDrill.afterRollback.memCount === 11 && sb.instantBackupDrill.afterRollback.vectorKeys === 2 && sb.instantBackupDrill.afterRollback.expectedVectorKeys === 2 && sb.instantBackupDrill.afterRollback.deltaPresent === true && sb.instantBackupDrill.afterRollback.planHashMismatch === 0 && sb.instantBackupDrill.afterRollback.replaceOk === true && sb.instantBackupDrill.vectorsRestored === true, JSON.stringify(sb.instantBackupDrill));
  check("sandbox：漂移闸门夹具（冻结后篡改 1 条 delete 记录）逐条哈希预检整体拒绝 plan-drift 且零变更", sb.driftGuard.ok === true && sb.driftGuard.rejected === true && sb.driftGuard.code === "plan-drift" && sb.driftGuard.changedRecords === 0 && sb.driftGuard.preserved === true && sb.driftGuard.errors >= 1, JSON.stringify(sb.driftGuard));
  const rc = sb.realLibraryCheck;
  check("sandbox：真实库前后只读指纹比对未变（realLibraryTouched=false、deletionsPerformedOnReal=0）、tempCleaned=true、回执/冻结完整", rc && rc.unchanged === true && rc.before.treeSha256 === rc.after.treeSha256 && rc.before.files === rc.after.files && sb.realLibraryTouched === false && sb.deletionsPerformedOnReal === 0 && sb.tempCleaned === true && JSON.parse(readFileSync(sandboxOut, "utf8")).tempCleaned === true && verifyFreezeArchive(archiveDir).ok === true && verifyPlan(planFile).ok === true && JSON.parse(readFileSync(sandboxOut, "utf8")).ok === true, JSON.stringify({ before: rc && rc.before, after: rc && rc.after, touched: sb.realLibraryTouched }));
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log("\nR2 CLEANUP PLAN SANDBOX OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
