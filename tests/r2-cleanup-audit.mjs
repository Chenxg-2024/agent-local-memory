// Author: Ansel · Chen
// M3 T301：r2 冻结/备份/分类审计定向测试（临时 home/root 夹具；不触真实库）。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { JournalStore } from "../engine/shard.mjs";
import { freezeStore, verifyFreezeArchive, classifySnapshot } from "../tools/r2-cleanup.mjs";
import { whitelistHit, isLegacyPreArchive, assertWhitelistSafe, verifyCleanBackup } from "../tools/cleanup-history.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 220) : "")); if (ok) pass++; else fail++; };
const base = mkdtempSync(join(tmpdir(), "am-r2clean-"));
const root = join(base, "repo");
const home = join(base, "home");
const am = join(home, ".agent-memory");
const runDate = "20991231";
const now = new Date("2099-12-31T08:00:00.000Z");
try {
  mkdirSync(root, { recursive: true });
  mkdirSync(am, { recursive: true });
  writeFileSync(join(am, "opts.json"), JSON.stringify({ v: 1 }) + "\n", "utf8");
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
  await store.transaction((tx) => { for (const [k, v] of recs) tx.set(k, { id: k, ...v }); });

  const r = freezeStore({ home, root, runDate, now });
  check("freeze：冻结目录按 runDate 命名并落在 history/archive，回执 schema/不删除", existsSync(r.archiveDir) && r.archiveRel === "history/archive/pre-1.6.0-fixed-r2-cleanup-" + runDate && r.schema === "r2-cleanup-freeze/v1" && r.deletionsPerformed === 0 && existsSync(r.receiptPath), r.archiveRel);
  const v = verifyFreezeArchive(r.archiveDir);
  check("freeze：manifest 校验通过（文件数/总字节/treeSha256/manifestSha256）", v.ok === true && v.fileCount >= 1 && v.totalBytes > 0 && /^[0-9a-f]{64}$/.test(v.treeSha256) && /^[0-9a-f]{64}$/.test(v.manifestSha256) && r.manifest.verified === true, JSON.stringify({ files: v.fileCount, bytes: v.totalBytes }));
  check("freeze：clean 备份写入 backups/clean/<runDate>.tgz 并校验（含 memory.shard + manifest，sha256/bytes）", existsSync(r.cleanBackup.path) && r.cleanBackup.path === join(am, "backups", "clean", "2099-12-31.tgz") && statSync(r.cleanBackup.path).size > 0 && r.cleanBackup.verified === true && r.cleanBackup.hasShard === true && r.cleanBackup.hasManifest === true && /^[0-9a-f]{64}$/.test(r.cleanBackup.sha256) && verifyCleanBackup(r.cleanBackup.path).ok === true, JSON.stringify({ bytes: r.cleanBackup.bytes, entries: r.cleanBackup.entries }));
  check("writer window：默认不暂停宿主，记录起止时间与进程快照字段", r.writerWindow.hostsStopped === false && r.writerWindow.durationMs >= 0 && String(r.writerWindow.stoppedAt || r.writerWindow.finishedAt || "").length > 10 && r.writerWindow.processCountBefore >= 0 && r.writerWindow.processCountAfter >= 0, JSON.stringify(r.writerWindow));
  const ctx = { root, home, tempDir: tmpdir() };
  check("白名单：冻结目录及子文件命中 r2-freeze-backup；clean 备份命中 clean-backup；旧 pre 规则不匹配 r2 冻结", whitelistHit(r.archiveDir, ctx) === "r2-freeze-backup" && whitelistHit(join(r.archiveDir, "memory.shard"), ctx) === "r2-freeze-backup" && whitelistHit(join(r.archiveDir, "freeze-manifest.json"), ctx) === "r2-freeze-backup" && whitelistHit(r.cleanBackup.path, ctx) === "clean-backup" && isLegacyPreArchive("pre-1.6.0-fixed-r2-cleanup-" + runDate) === false && isLegacyPreArchive("pre-1.6.0-ux-fix-20261226") === false && isLegacyPreArchive("pre-1.5.14-github") === true, "hit=" + whitelistHit(r.archiveDir, ctx));
  const safe = assertWhitelistSafe({ items: [{ path: join(r.archiveDir, "freeze-manifest.json") }] }, ctx);
  check("白名单：任何删除清单包含冻结目录文件被 assertWhitelistSafe 拒绝", safe.ok === false && safe.violations.some((x) => String(x.reason).includes("whitelist:r2-freeze-backup")), JSON.stringify(safe.violations.slice(0, 2)));
  let dupErr = "";
  try { freezeStore({ home, root, runDate, now }); } catch (e) { dupErr = String((e && e.message) || e); }
  check("freeze 幂等保护：同 runDate 已存在目录时拒绝覆盖", dupErr.includes("已存在"), dupErr.slice(0, 80));

  const c = await classifySnapshot({ archiveDir: r.archiveDir, runDate, outFile: join(base, "classification.json") });
  check("classify：mem 总数与四类动作计数一致（delete1/restore1/quarantine4/keep4；disabled1 保留）", c.store.memKeys === 10 && c.actions.delete === 1 && c.actions.restore === 1 && c.actions.quarantine === 4 && c.actions.keep === 4 && c.store.disabledCount === 1 && c.keptDisabled === 1 && c.verification.sumEqualsMemKeys === true && c.verification.actionSum === 10, JSON.stringify({ store: c.store, actions: c.actions }));
  check("classify：分类明细（旧截断 tool/自动污染/自动垃圾 note；人工未知污染恢复；人工无语义隔离；现代 tool/语义保留）", c.categories.oldTruncatedTool === 1 && c.categories.pollutionAuto === 1 && c.categories.garbageNoteAuto === 1 && c.categories.manualUnknownPollution === 1 && c.categories.manualNoSemantics === 2 && c.categories.cleanSemantic === 3 && c.categories.modernToolLog === 1, JSON.stringify(c.categories));
  check("classify：人工内容预览 5 条（restore1+quarantine4），仅保留中文/全角/空白，拉丁数字折叠为 *，含 rawLength/rawSha256", c.previewCount === 5 && c.previewCandidates.length === 5 && c.previewCandidates.every((x) => x.action === "restore" || x.action === "quarantine") && c.previewCandidates.every((x) => /^[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef\s*]+$/.test(x.preview)) && c.previewCandidates.every((x) => !/[A-Za-z0-9]/.test(x.preview) && x.rawLength > 0 && /^[0-9a-f]{64}$/.test(x.rawSha256)), JSON.stringify(c.previewCandidates.map((x) => ({ id: x.id, action: x.action, preview: x.preview, len: x.rawLength }))));
  const jsonText = readFileSync(join(base, "classification.json"), "utf8");
  check("classify：输出 JSON 不存原文（无 ABC123/abc123 明文）且写出 schema/verification", !jsonText.includes("ABC123") && !jsonText.includes("abc123") && JSON.parse(jsonText).schema === "r2-cleanup-classification/v1" && JSON.parse(jsonText).verification.sumEqualsMemKeys === true, "written");
  const v2 = verifyFreezeArchive(r.archiveDir);
  check("classify：分类后冻结清单仍完整（未改冻结快照）", v2.ok === true && v2.manifestSha256 === v.manifestSha256 && v2.treeSha256 === v.treeSha256, "manifest same");
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log("\nR2 CLEANUP AUDIT OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
