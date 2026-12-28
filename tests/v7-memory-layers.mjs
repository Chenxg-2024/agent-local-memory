import { readFileSync, existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distill } from "../engine/v7/distill.mjs";
import { ArchiveStore } from "../engine/v7/archive-store.mjs";
import {
  createMemoryState, addProject, addRule, addMemory, enforceQuota, searchMemory, restoreCold, correctMemory,
  deleteMemory, deleteProject, effectiveRules, optOutRule, loadProject, importDistill, registerProfiles, resolveConflict,
  matchProfiles, feedbackProfile, mergeProfiles, submitR0Candidate, approveR0Candidate, revokeR0,
  renderAllRules, saveMemoryState, loadMemoryState, buildContextHits,
} from "../engine/v7/memory-layers.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const NOW = Date.parse("2026-12-26T12:00:00Z");
const normKey = (s) => String(s == null ? "" : s).replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v7/five-projects.json", import.meta.url), "utf8"));
const tmpRoot = mkdtempSync(join(tmpdir(), "v7-memory-"));
const state = createMemoryState();
const distilled = {};
for (const p of fixture.projects) {
  addProject(state, { id: p.id, name: p.name, path: p.path, aliases: p.aliases, now: NOW });
  distilled[p.id] = distill(p.events, { projectId: p.id, now: NOW, llmMode: "available" });
  registerProfiles(state, distilled[p.id].profiles, { now: NOW });
  importDistill(state, p.id, distilled[p.id], { now: NOW });
}

// C1 project memory: default load, implicit accept, evidence snapshot, correction
const loadedP1 = loadProject(state, "proj_data_analysis");
check("C1 loadProject default loads active memories/rules/strategies", loadedP1.ok && loadedP1.memories.length >= 2 && loadedP1.strategies.length >= 1 && loadedP1.memories.every((m) => m.acceptedBy === "implicit"));
check("C1 evidence snapshot quote <=500 with session/ts", loadedP1.memories.every((m) => Array.isArray(m.evidenceRefs) && m.evidenceRefs.length >= 1 && m.evidenceRefs[0].quote.length <= 500 && m.evidenceRefs[0].session && m.evidenceRefs[0].ts));
const gmwMem = loadedP1.memories.find((m) => /GMV/.test(m.text));
const corr = correctMemory(state, "proj_data_analysis", gmwMem.id, { text: "报告口径：销售分析按 GMV 去重，渠道按线上口径（用户已修订）", at: NOW, messageId: "corr-1", by: "user" });
const loadedAfterCorr = loadProject(state, "proj_data_analysis");
check("C1 user correction immediately supersedes old and activates updated memory", corr.ok && corr.old.status === "superseded" && corr.new.provenance === "user_explicit" && corr.new.supersedes === gmwMem.id && loadedAfterCorr.memories.some((m) => m.id === corr.new.id && /已修订/.test(m.text)) && !loadedAfterCorr.memories.some((m) => m.id === gmwMem.id));

// C1 long-term retention: no 30-day TTL; archive cleanup does not touch M
const dataDir = join(tmpRoot, "data"); mkdirSync(join(dataDir, "memory"), { recursive: true });
const stateFile = join(dataDir, "memory", "v7-state.json");
saveMemoryState(stateFile, state);
const arch = new ArchiveStore(dataDir);
arch.append({ project: "proj_data_analysis", agent: "opencode", session: "a1", turn: 1, eventTs: "2026-12-01T00:00:00Z", ingestedAt: "2026-12-01T00:00:01Z", role: "user", text: "旧归档事件用于TTL清理测试", source: "prod" });
const cleaned = arch.cleanupExpired(NOW + 120 * 86400000);
arch.close();
const reloaded = loadMemoryState(stateFile);
check("C1 project memory survives 120 days and archive TTL cleanup", cleaned.removed === 1 && reloaded && loadProject(reloaded, "proj_data_analysis").memories.some((m) => /GMV/.test(m.text) && /已修订/.test(m.text)));

// C1 quota / cold storage: searchable, loadable on demand, restore hot
const coldState = createMemoryState({ memoryHotQuota: 2 });
addProject(coldState, { id: "proj_cold", name: "冷存测试", path: "<local-path>" });
for (let i = 1; i <= 4; i++) addMemory(coldState, "proj_cold", { text: "项目记忆条目编号" + i + "用于冷存测试", updatedAt: NOW + i * 1000 });
const q = enforceQuota(coldState, "proj_cold");
const coldHit = searchMemory(coldState, "proj_cold", "编号1");
check("C1 quota moves oldest to cold; cold still searchable", q.ok && q.moved.length === 2 && q.hot === 2 && q.cold === 2 && coldHit.hits.length === 1 && coldHit.hits[0].cold === true);
const restored = restoreCold(coldState, "proj_cold", coldHit.hits[0].id);
check("C1 cold memory can be restored to hot layer on demand", restored.ok && loadProject(coldState, "proj_cold").memories.some((m) => m.id === coldHit.hits[0].id) && searchMemory(coldState, "proj_cold", "编号1").hits[0].cold === false, JSON.stringify({ ok: restored.ok, err: restored.error, lp: loadProject(coldState, "proj_cold").memories.map((m) => m.id), hit: coldHit.hits[0].id, sm: searchMemory(coldState, "proj_cold", "编号1").hits.map((h) => [h.id, h.cold]) }));

// C1 tombstone: deleted memory does not resurrect on re-import
const p1Active = loadProject(state, "proj_data_analysis").memories;
const victim = p1Active.find((m) => /很早以前/.test(m.text)) || p1Active[0];
const deleted = deleteMemory(state, "proj_data_analysis", victim.id, { by: "user" });
const reimport = importDistill(state, "proj_data_analysis", distilled.proj_data_analysis, { now: NOW });
check("C1 deleted memory leaves tombstone; re-import does not resurrect", deleted.ok && deleted.tombstone === true && !loadProject(state, "proj_data_analysis").memories.some((m) => m.id === victim.id) && !loadProject(state, "proj_data_analysis").memories.some((m) => m.text === victim.text) && reimport.ok);

// C1 delete project -> local full backup; project no longer loads
const stateClone = JSON.parse(JSON.stringify(state));
const backupDir = join(tmpRoot, "backups"); mkdirSync(backupDir, { recursive: true });
const delProj = deleteProject(stateClone, "proj_consulting", { backupDir, now: NOW });
const backupJson = delProj.ok && existsSync(delProj.backupPath) ? JSON.parse(readFileSync(delProj.backupPath, "utf8")) : null;
check("C1 delete project writes local full backup then removes memory", delProj.ok && backupJson && backupJson.projectId === "proj_consulting" && backupJson.project.memories.length >= 1 && loadProject(stateClone, "proj_consulting").ok === false && loadProject(stateClone, "proj_consulting").error === "project-deleted");
check("C1 fix: addProject rejects re-creating deleted project id", addProject(stateClone, { id: "proj_consulting", name: "重新创建", path: "<local-path>" }).error === "project-deleted");
check("C1 atomic save: no tmp leftover", saveMemoryState(stateFile, state).ok && !existsSync(stateFile + ".tmp"));
const gmwNew = loadProject(state, "proj_data_analysis").memories.find((m) => /已修订/.test(m.text));
const otherMem = loadProject(state, "proj_data_analysis").memories.find((m) => m.id !== gmwNew.id && m.provenance !== "manual");
const autoCorrectProtected = correctMemory(state, "proj_data_analysis", gmwNew.id, { text: "自动伪造修订不应成功", by: "auto" });
check("C1 fix: auto correction on user_explicit memory rejected manual-protected", autoCorrectProtected.ok === false && autoCorrectProtected.error === "manual-protected" && loadProject(state, "proj_data_analysis").memories.some((m) => m.id === gmwNew.id));
const dupCorrect = correctMemory(state, "proj_data_analysis", otherMem.id, { text: gmwNew.text, by: "user" });
check("C1 fix: failed correction keeps old memory active (no data loss)", dupCorrect.ok === false && dupCorrect.error === "duplicate-memory" && loadProject(state, "proj_data_analysis").memories.some((m) => m.id === otherMem.id));
const reimportAfterCorr = importDistill(state, "proj_data_analysis", distilled.proj_data_analysis, { now: NOW });
check("C1 fix: corrected-away text tombstoned; re-import keeps only revised GMV memory", reimportAfterCorr.ok && !loadProject(state, "proj_data_analysis").memories.some((m) => /GMV去重口径，渠道按线上口径，记住了/.test(m.text)) && loadProject(state, "proj_data_analysis").memories.filter((m) => /GMV/.test(m.text)).length === 1);
const autoState = createMemoryState();
addProject(autoState, { id: "proj_auto", name: "自动纠正", path: "<local-path>", now: NOW });
const autoMem = addMemory(autoState, "proj_auto", { text: "自动来源记忆原文内容用于纠正测试", provenance: "auto", updatedAt: NOW }).item;
const autoCorr = correctMemory(autoState, "proj_auto", autoMem.id, { text: "自动来源记忆修订后内容用于纠正测试" });
const autoNoop = correctMemory(autoState, "proj_auto", autoCorr.new.id, { text: "自动来源记忆修订后内容用于纠正测试！", by: "user" });
const stillAfterNoop = autoState.projects.proj_auto.memories.some((m) => m.id === autoCorr.new.id);
const autoDel = deleteMemory(autoState, "proj_auto", autoCorr.new.id, { by: "auto" });
check("C1 fix R2: auto correction stays auto/implicit (no fake user_explicit); same-text noop; deletable by auto", autoCorr.ok && autoCorr.new.provenance === "auto" && autoCorr.new.acceptedBy === "implicit" && autoNoop.ok && autoNoop.noop === true && stillAfterNoop && autoDel.ok && autoDel.tombstone === true);

// C2 user profiles H: trigger matching, skill, <10 not pooled, feedback, merge, revoke
const pHits = matchProfiles(state, { text: "帮我做数据分析 HTML 报告" });
const sigHit = pHits.find((h) => h.groupKey === "report-html-signature");
check("C2 data-analysis HTML profile triggers with skill call", !!sigHit && sigHit.layer === "H" && sigHit.callSkill === "watermark-author");
check("C2 unrelated query does not trigger profiles", matchProfiles(state, { text: "今天天气怎么样" }).length === 0);
const sigProfile = state.profiles.find((p) => p.groupKey === "report-html-signature");
sigProfile.triggers.negative = ["不要生成"];
check("C2 negative trigger suppresses profile hit", !matchProfiles(state, { text: "不要生成 HTML 报告" }).some((h) => h.groupKey === "report-html-signature"));
sigProfile.triggers.negative = [];
const feState = createMemoryState();
registerProfiles(feState, [{ id: "h_fe", groupKey: "ext-only", status: "active", provenance: "auto", rule: "导出 PDF 前检查", triggers: { intents: ["export"], keywords: [], fileExts: ["pdf"], tools: ["pandoc"], negative: [] } }]);
check("C2 fileExt/tool/intent triggers match", matchProfiles(feState, { text: "随便", fileExt: "pdf" }).length === 1 && matchProfiles(feState, { text: "随便", tool: "Pandoc" }).length === 1 && matchProfiles(feState, { text: "随便", intent: "export" }).length === 1 && matchProfiles(feState, { text: "随便" }).length === 0);
const lowEvents = [
  { agent: "opencode", session: "low1", turn: 1, eventTs: "2026-12-20T08:00:00Z", role: "user", text: "数据分析 HTML 报告必须署名 Ansel Chen，先结论后依据。", source: "prod" },
  { agent: "opencode", session: "low2", turn: 1, eventTs: "2026-12-21T08:00:00Z", role: "user", text: "以后数据分析 HTML 都署名 Ansel Chen。", source: "prod" },
];
const lowState = createMemoryState();
const lowDistill = distill(lowEvents, { projectId: "proj_low", now: NOW, llmMode: "available" });
const regLow = registerProfiles(lowState, lowDistill.profiles, { now: NOW });
check("C2 profile below 10 sessions never enters active pool", lowDistill.profiles.length === 1 && lowDistill.profiles[0].status === "candidate" && regLow.added.length === 0 && lowState.profiles.length === 0 && matchProfiles(lowState, { text: "数据分析 HTML 报告署名" }).length === 0);
const fb = feedbackProfile(state, sigProfile.id, "hit");
const ig = feedbackProfile(state, sigProfile.id, "ignore");
check("C2 profile feedback hit/ignore counters", fb.ok && fb.hits === 1 && ig.ok && ig.ignores === 1);
const mergeState = createMemoryState();
registerProfiles(mergeState, [
  { id: "h_a", groupKey: "g1", status: "active", provenance: "auto", rule: "同一报告偏好", frequency: 6, selectionCount: 12, triggers: { keywords: ["报告"] }, mergedFrom: [] },
  { id: "h_b", groupKey: "g2", status: "active", provenance: "auto", rule: "同一报告偏好", frequency: 5, selectionCount: 11, triggers: { keywords: ["HTML", "报告"] }, mergedFrom: [] },
  { id: "h_c", groupKey: "g3", status: "active", provenance: "auto", rule: "不同规则", frequency: 1, selectionCount: 10, triggers: { keywords: ["代码"] }, mergedFrom: [] },
]);
const merged = mergeProfiles(mergeState, "h_a", "h_b");
const mergeConflict = mergeProfiles(mergeState, "h_a", "h_c");
check("C2 merge profiles sums frequency and unions keywords; different rule conflicts", merged.ok && merged.frequency === 11 && merged.keywords.includes("HTML") && mergeState.profiles.find((p) => p.id === "h_b").status === "merged" && mergeConflict.ok === false && mergeConflict.error === "profile-rule-conflict");
const revState = createMemoryState();
registerProfiles(revState, [{ id: "h_rev", groupKey: "rv", status: "active", provenance: "auto", rule: "可撤销画像", triggers: { keywords: ["x"] } }]);
const revAuto = feedbackProfile(revState, "h_rev", "revoke", { by: "auto" });
check("C2 profile revoke feedback works for auto profile", revAuto.ok && revState.profiles[0].status === "revoked" && matchProfiles(revState, { text: "x" }).length === 0);

// C3 strategies T vs profiles H: same query hits both, separate arrays, distinct storage
const ctxOps = buildContextHits(state, "proj_ops_release", { text: "发布前先备份并跑 change-gate，生成 HTML 报告" });
check("C3 release query hits H profile + project T strategies + R1 rules + M memory", ctxOps.ok && ctxOps.counts.profiles >= 1 && ctxOps.counts.strategies >= 2 && ctxOps.counts.rules >= 1 && ctxOps.counts.memories >= 1, JSON.stringify(ctxOps.counts));
check("C3 H hits are user-layer with skill; T hits are project-layer with condition", ctxOps.hits.profiles.every((p) => p.layer === "H") && ctxOps.hits.profiles.some((p) => p.callSkill === "watermark-author") && ctxOps.hits.strategies.every((s) => s.layer === "T" && s.scope === "project" && s.projectId === "proj_ops_release" && Array.isArray(s.condition.keywords)));
const profileIds = ctxOps.ids.profiles; const strategyIds = ctxOps.ids.strategies;
check("C3 H and T stored separately with distinct ids (no duplicate storage)", profileIds.every((id) => !strategyIds.includes(id)) && state.profiles.some((p) => profileIds.includes(p.id)) && !state.projects.proj_ops_release.strategies.some((s) => profileIds.includes(s.id)));
const ctxP1 = buildContextHits(state, "proj_data_analysis", { text: "按项目口径做销售分析，输出 HTML 报告" });
check("C3 data-analysis query hits signature H profile + 口径 T/M", ctxP1.ok && ctxP1.counts.profiles >= 1 && ctxP1.counts.strategies >= 1 && ctxP1.counts.memories >= 1, JSON.stringify(ctxP1.counts));

// C4 R0 builtin + candidate manual approval + revoke; R1 auto/conflict/manual notice; chain/opt-out; no truncation
const r0State = createMemoryState();
const rulesR = renderAllRules(r0State, "none");
check("C4 R0 builtin preinstalled (5 items) rendered", r0State.r0.builtin.length === 5 && rulesR.builtin.length === 5 && rulesR.truncated === false);
const cand = submitR0Candidate(r0State, "所有项目发布前都必须先跑检查，这是全局规则。", [{ quote: "所有项目发布前都必须先跑检查" }]);
const r0Auto = approveR0Candidate(r0State, cand.id, { by: "auto", approve: true });
const r0User = approveR0Candidate(r0State, cand.id, { by: "user", approve: true });
const r0Dup = approveR0Candidate(r0State, cand.id, { by: "user", approve: true });
check("C4 R0 candidate requires user approval; approve idempotent", r0Auto.ok === false && r0Auto.error === "manual-approval-required" && r0User.ok && r0User.approved === true && r0Dup.duplicate === true && r0State.r0.active.length === 1);
const r0DupReject = approveR0Candidate(r0State, cand.id, { by: "user", approve: false });
check("C4 fix: approve:false after approved returns already-approved", r0DupReject.ok === false && r0DupReject.error === "already-approved");
const r0RevAuto = revokeR0(r0State, r0User.id, { by: "auto" });
const r0RevUser = revokeR0(r0State, r0User.id, { by: "user" });
check("C4 R0 active protected from auto revoke, user can revoke", r0RevAuto.ok === false && r0RevAuto.error === "manual-protected" && r0RevUser.ok && r0State.r0.active[0].status === "revoked");
const r0Render = renderAllRules(r0State, "none");
check("C4 fix: revoked R0 is not rendered/counted as active", !r0Render.activeR0.some((r) => r.id === r0User.id) && r0Render.counts.activeR0 === 0);
const cand2 = submitR0Candidate(r0State, "另一条全局候选规则必须人工审批", []);
const cand2Dup = submitR0Candidate(r0State, "另一条全局候选规则必须人工审批", []);
const rej = approveR0Candidate(r0State, cand2.id, { by: "user", approve: false });
const reApprove = approveR0Candidate(r0State, cand2.id, { by: "user", approve: true });
check("C4 fix: rejected R0 candidate is terminal (cannot re-approve); duplicate submit deduped", cand2.ok && cand2Dup.duplicate === true && rej.ok && rej.status === "rejected" && reApprove.ok === false && reApprove.error === "candidate-rejected" && !r0State.r0.active.some((x) => /另一条全局候选规则/.test(x.text)));
const r0Import = createMemoryState();
addProject(r0Import, { id: "proj_r0", name: "R0导入", path: "<local-path>", now: NOW });
const r0Distill = distill([{ agent: "opencode", session: "r0s", turn: 1, eventTs: "2026-12-24T15:00:00Z", role: "user", text: "所有项目发布前都必须先跑检查，这是全局规则。", source: "prod", kind: "rule" }], { projectId: "proj_r0", now: NOW, llmMode: "available" });
const r0Imp = importDistill(r0Import, "proj_r0", r0Distill, { now: NOW });
const r0Imp2 = importDistill(r0Import, "proj_r0", r0Distill, { now: NOW });
check("C4 fix: importDistill forwards r0Candidates to manual approval queue (never auto active, deduped)", r0Distill.r0Candidates.length === 1 && r0Imp.r0Candidates === 1 && r0Import.r0.candidates.length === 1 && r0Import.r0.active.length === 0 && r0Imp2.r0Candidates === 0 && r0Import.r0.candidates.length === 1);
addProject(r0State, { id: "proj_c4", name: "R1测试", path: "<local-path>", now: NOW });
const r1 = addRule(r0State, "proj_c4", { text: "发布前必须先跑 lint 全量检查", provenance: "auto", now: NOW });
check("C4 R1 auto rule becomes active", r1.ok && r1.item.status === "active" && loadProject(r0State, "proj_c4").rules.some((x) => x.id === r1.item.id));
const r1Conflict = addRule(r0State, "proj_c4", { text: "发布前不要跑 lint 全量检查", provenance: "auto", now: NOW });
check("C4 R1 conflict goes to conflict queue, not auto-active", r1Conflict.ok === false && r1Conflict.conflict === true && r0State.conflictQueue.length === 1 && r0State.conflictQueue[0].existingId === r1.item.id && loadProject(r0State, "proj_c4").rules.length === 1);
const r1Manual = addRule(r0State, "proj_c4", { text: "发布前不要跑 lint 全量检查", provenance: "manual", now: NOW });
check("C4 user manual conflicting rule saved with notice only (superpower)", r1Manual.ok === true && r1Manual.warning === "manual-conflict-notice" && r1Manual.item.provenance === "manual" && loadProject(r0State, "proj_c4").rules.some((x) => x.id === r1Manual.item.id));
const cq = r0State.conflictQueue[0];
const cqAuto = resolveConflict(r0State, cq.id, "approve", { by: "auto" });
const cqRej = resolveConflict(r0State, cq.id, "reject", { by: "user" });
check("C4 fix: conflict queue requires user resolution; reject closes without adding", cqAuto.ok === false && cqAuto.error === "manual-approval-required" && cqRej.ok && r0State.conflictQueue.length === 0 && loadProject(r0State, "proj_c4").rules.length === 2);
addProject(r0State, { id: "proj_parent", name: "父项目", path: "<local-path>", now: NOW });
const parentRule = addRule(r0State, "proj_parent", { text: "父子项目统一：提交前必须检查文档编号", provenance: "auto", now: NOW });
addProject(r0State, { id: "proj_child", name: "子项目", path: "<local-path>", inheritFrom: "proj_parent", now: NOW });
const childEff = effectiveRules(r0State, "proj_child");
const opt = optOutRule(r0State, "proj_child", parentRule.item.id);
const childAfter = effectiveRules(r0State, "proj_child");
check("C4 project chain inherits parent R1; child opt-out removes it", childEff.chain.join(">") === "proj_child>proj_parent" && childEff.rules.some((r) => r.id === parentRule.item.id) && opt.ok && !childAfter.rules.some((r) => r.id === parentRule.item.id));
const many = createMemoryState();
addProject(many, { id: "proj_many", name: "多规则", path: "<local-path>", now: NOW });
for (let i = 1; i <= 30; i++) addRule(many, "proj_many", { text: "规则条目唯一编号" + i + "必须执行全量检查", provenance: "auto", now: NOW + i });
const rendered = renderAllRules(many, "proj_many");
check("C4 R0/R1 never silently truncated (30/30 rendered, truncated=false)", rendered.truncated === false && rendered.counts.projectRules === 30 && rendered.rules.length === 30 && rendered.builtin.length === 5);
const overState = createMemoryState({ memoryHotQuota: 1 });
addProject(overState, { id: "proj_over", name: "超配额", path: "<local-path>", now: NOW });
addMemory(overState, "proj_over", { text: "人工第一条超配额项目记忆内容", provenance: "manual" });
const overManual = addMemory(overState, "proj_over", { text: "人工第二条超配额项目记忆内容", provenance: "manual", updatedAt: NOW + 1 }, { warnOnlyBudget: true });
check("C4 manual save over quota warns but still saves (not blocked)", overManual.ok && overManual.saved === true && Array.isArray(overManual.warnings) && overManual.warnings.includes("over-quota-notice") && loadProject(overState, "proj_over").memories.length === 2);

// D-R1 fix: T strategies only from accepted stored items, idempotent across re-import, tombstone removes T, conflicts never become T
const tState = createMemoryState();
addProject(tState, { id: "proj_t", name: "T幂等", path: "<local-path>", now: NOW });
const tImp1 = importDistill(tState, "proj_t", distilled.proj_data_analysis, { now: NOW });
const tCount1 = tState.projects.proj_t.strategies.length;
const tImp2 = importDistill(tState, "proj_t", distilled.proj_data_analysis, { now: NOW });
const gmvT = tState.projects.proj_t.strategies.find((s) => /GMV/.test(s.text));
check("D-R1: strategies built only from accepted items; re-import is idempotent (no T accumulation)", tImp1.strategies > 0 && tImp2.strategies === 0 && tState.projects.proj_t.strategies.length === tCount1 && !!gmvT);
const gmvM = tState.projects.proj_t.memories.find((m) => normKey(m.text) === normKey(gmvT.text));
deleteMemory(tState, "proj_t", gmvM.id, { by: "user" });
const tImp3 = importDistill(tState, "proj_t", distilled.proj_data_analysis, { now: NOW });
check("D-R1: tombstoned memory text never re-enters T on re-import", !tState.projects.proj_t.strategies.some((s) => /GMV/.test(s.text)) && tImp3.strategies === 0);
const cState = createMemoryState();
addProject(cState, { id: "proj_c", name: "T冲突", path: "<local-path>", now: NOW });
const conflictDistill = { memories: [], rules: [{ id: "rr1", status: "active", text: "发布前必须先备份全量数据", evidenceRefs: [] }, { id: "rr2", status: "active", text: "发布前不要备份全量数据", evidenceRefs: [] }], profiles: [], r0Candidates: [] };
const cImp = importDistill(cState, "proj_c", conflictDistill, { now: NOW });
check("D-R1: conflicting rule goes to queue and does not create T strategy", cImp.rules === 1 && cImp.rulesConflict === 1 && cState.conflictQueue.length === 1 && cState.projects.proj_c.strategies.length === 1 && cState.projects.proj_c.strategies[0].text === "发布前必须先备份全量数据");

const badSessions = { proj_data_analysis: ["da-bad1", "da-bad2", "da-test1"], proj_dev_tool: ["dev-bad1"], proj_ecommerce: ["ec-bad1", "ec-bad2"], proj_consulting: ["cs-bad1"], proj_ops_release: ["ops-bad1"] };
for (const p of fixture.projects) {
  const rejSessions = distilled[p.id].rejected.map((r) => r.session);
  const lp = loadProject(state, p.id);
  const texts = [...lp.memories, ...lp.rules].map((x) => x.text).join("\n");
  check("neg-path: mustReject blocked upstream and absent from final M/R1: " + p.id, badSessions[p.id].every((s) => rejSessions.includes(s)) && !/随机数据|big64|Artificial intelligence|\bTODO\b|lorem ipsum|测试数据/.test(texts), JSON.stringify({ rejSessions, bad: badSessions[p.id] }));
}

console.log(fail === 0 ? "V7 MEMORY LAYERS OK" : "V7 MEMORY LAYERS FAIL " + fail);
process.exitCode = fail ? 1 : 0;
