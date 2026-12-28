import { readFileSync } from "node:fs";
import { distill, makeState, revokeItem, undoLast, approveR0, propagateRule, LLM_DEGRADATION } from "../engine/v7/distill.mjs";
import { patrol, undoDiff } from "../engine/v7/patrol.mjs";
import { buildGateReport, sampleCandidatePrecision } from "../engine/v7/gate-report.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const NOW = Date.parse("2026-12-26T12:00:00Z");
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v7/five-projects.json", import.meta.url), "utf8"));
const res = {};
for (const p of fixture.projects) res[p.id] = distill(p.events, { projectId: p.id, now: NOW, llmMode: "available" });

// B3 five-project distillation
const p1 = res.proj_data_analysis;
const p1prof = p1.profiles.find((x) => x.groupKey === "report-html-signature");
check("5P-1 beauty analysis: HTML signature profile active (>=10 sessions)", p1prof && p1prof.status === "active" && p1prof.selectionCount >= 10 && /署名/.test(p1prof.rule) && /Ansel Chen/.test(p1prof.rule) && p1.memories.some((m) => /GMV/.test(m.text) && /线上口径/.test(m.text)), JSON.stringify({ status: p1prof && p1prof.status, count: p1prof && p1prof.selectionCount }));
check("5P-1 beauty analysis: junk/test-source rejected, old memory kept, no rules", p1.rejected.some((r) => r.session === "da-bad1") && p1.rejected.some((r) => r.session === "da-bad2") && p1.rejected.some((r) => r.session === "da-test1" && r.rule === "D1") && p1.memories.some((m) => /很早以前/.test(m.text)) && p1.rules.length === 0);
const p2 = res.proj_dev_tool;
const p2prof = p2.profiles.find((x) => x.groupKey === "code-test-first");
check("5P-2 dev: code-test profile active; change-gate R1 active (prefix stripped)", p2prof && p2prof.status === "active" && p2.rules.some((r) => r.status === "active" && /change-gate/.test(r.text) && !/^项目规则/.test(r.text)));
check("5P-2 dev: expected memories (test-first + no auto push) closed, TODO rejected, tool noise skipped", p2.memories.some((m) => /跑测试/.test(m.text)) && p2.memories.some((m) => /不要自动 push/.test(m.text)) && p2.rejected.some((r) => r.session === "dev-bad1") && p2.noise.filter((n) => /dev-tool/.test(n.session)).length === 3);
const p3 = res.proj_ecommerce;
const ecoRule = p3.rules.find((r) => /线下销售分析必须说明/.test(r.text));
check("5P-3 ecommerce: data boundary memory + offline-rule active + no profiles", p3.memories.some((m) => /共享库存/.test(m.text) || /数据边界/.test(m.text)) && !!ecoRule && ecoRule.status === "active" && !!ecoRule.evidenceRefs && p3.profiles.length === 0);
check("5P-3 ecommerce: junk rejected", p3.rejected.some((r) => r.session === "ec-bad1") && p3.rejected.some((r) => r.session === "ec-bad2"));
const p4 = res.proj_consulting;
const p4prof = p4.profiles.find((x) => x.groupKey === "report-conclusion-first");
check("5P-4 consulting: report preference profile active + client memory + no rules", p4prof && p4prof.status === "active" && p4.memories.some((m) => /华润江中/.test(m.text)) && p4.memories.some((m) => /结论先行|先结论/.test(m.text)) && p4.rules.length === 0);
check("5P-4 consulting: junk rejected", p4.rejected.some((r) => r.session === "cs-bad1"));
const p5 = res.proj_ops_release;
const p5all = [...p5.memories, ...p5.rules].map((x) => x.text).join(" ");
check("5P-5 ops: all expected memory/rule concepts closed", /change-gate/.test(p5all) && /备份/.test(p5all) && /ALM 受管入口/.test(p5all) && p5.rules.some((r) => /change-gate/.test(r.text) && r.status === "active") && p5.rules.some((r) => /ALM 受管入口/.test(r.text) && r.status === "active") && p5.memories.some((m) => /备份/.test(m.text)) && p5.profiles.length === 0);
check("5P-5 ops: junk rejected, tool noise skipped", p5.rejected.some((r) => r.session === "ops-bad1") && p5.noise.some((n) => n.session === "ops-tool1"));
for (const p of fixture.projects) { const r = res[p.id]; check("5P stats consistent: " + p.id, r.stats.raw === p.events.length && r.stats.accepted + r.stats.rejected + r.stats.noise === r.stats.raw && r.stats.rejected === r.rejected.length && r.stats.noise === r.noise.length && r.stats.acceptedButNoArtifact === r.skipped.length, JSON.stringify(r.stats)); }

// R0 candidate never auto-active
const ops = fixture.projects.find((p) => p.id === "proj_ops_release");
const opsWithR0 = [...ops.events, { agent: "opencode", session: "ops-r0", turn: 1, eventTs: "2026-12-24T15:00:00Z", ingestedAt: "2026-12-24T15:00:01Z", role: "user", text: "所有项目发布前都必须先跑检查，这是全局规则。", source: "prod", kind: "rule" }];
const dR0 = distill(opsWithR0, { projectId: "proj_ops_release", now: NOW, llmMode: "available" });
check("R0 candidate emitted but never auto-active", dR0.r0Candidates.length === 1 && dR0.r0Active.length === 0 && !dR0.rules.some((r) => /所有项目/.test(r.text)) && dR0.r0Candidates[0].requiresApproval === true);
const r0State = makeState({ r0Candidates: JSON.parse(JSON.stringify(dR0.r0Candidates)) });
const cid = r0State.r0Candidates[0].id;
const autoApprove = approveR0(r0State, cid, { by: "auto", approve: true });
const activeAfterAuto = r0State.r0Active.length;
const userApprove = approveR0(r0State, cid, { by: "user", approve: true });
check("R0 requires explicit user approval", autoApprove.ok === false && autoApprove.error === "manual-approval-required" && activeAfterAuto === 0 && userApprove.ok && userApprove.approved === true && r0State.r0Active.length === 1 && r0State.r0Active[0].provenance === "manual");

// LLM degradation matrix
const dNoLLM = distill(fixture.projects.find((p) => p.id === "proj_dev_tool").events, { projectId: "proj_dev_tool", now: NOW, llmMode: "unavailable" });
const profNo = dNoLLM.profiles.find((p) => p.groupKey === "code-test-first");
check("LLM unavailable: profile downgraded to candidate, rules still active", !!profNo && profNo.status === "candidate" && dNoLLM.rules.some((r) => r.status === "active" && /change-gate/.test(r.text)) && dNoLLM.llmMode === "unavailable" && !!LLM_DEGRADATION.timeout && !!LLM_DEGRADATION.error);
const dLLMok = distill(fixture.projects.find((p) => p.id === "proj_data_analysis").events, { projectId: "proj_data_analysis", now: NOW, llmMode: "available", llm: (g) => ({ rule: g.baseRule + "（LLM 摘要）", keywords: [...g.keywords, "报告", "", "  "] }) });
const pLLM = dLLMok.profiles.find((p) => p.groupKey === "report-html-signature");
check("LLM injected available: profile enriched and active with llmStatus ok (invalid keywords filtered)", !!pLLM && pLLM.status === "active" && pLLM.llmStatus === "ok" && /LLM 摘要/.test(pLLM.rule) && pLLM.triggers.keywords.includes("报告") && !pLLM.triggers.keywords.includes("") && !pLLM.triggers.keywords.includes("  "));
const pLLMDerived = dLLMok.memories.find((m) => m.derivedFrom === "profile:report-html-signature");
check("LLM ok high-confidence: derived memory active with LLM text and supersedes profile", !!pLLMDerived && pLLMDerived.status === "active" && /LLM 摘要/.test(pLLMDerived.text) && pLLMDerived.supersedes === pLLM.id);
const dLLMerr = distill(fixture.projects.find((p) => p.id === "proj_data_analysis").events, { projectId: "proj_data_analysis", now: NOW, llmMode: "available", llm: () => { throw new Error("llm-down"); } });
const pErr = dLLMerr.profiles.find((p) => p.groupKey === "report-html-signature");
check("LLM injected error: profile falls back to candidate, llmErrors recorded, memories still active", !!pErr && pErr.status === "candidate" && pErr.llmStatus === "error" && dLLMerr.llmErrors.length === 1 && /llm-down/.test(dLLMerr.llmErrors[0].error) && dLLMerr.memories.some((m) => m.status === "active"));
const lowEvents = [
  { agent: "opencode", session: "low1", turn: 1, eventTs: "2026-12-20T08:00:00Z", role: "user", text: "数据分析 HTML 报告必须署名 Ansel Chen，先结论后依据。", source: "prod" },
  { agent: "opencode", session: "low2", turn: 1, eventTs: "2026-12-21T08:00:00Z", role: "user", text: "以后数据分析 HTML 都署名 Ansel Chen。", source: "prod" },
];
const dLow = distill(lowEvents, { projectId: "proj_low", now: NOW, llmMode: "available", llm: (g) => ({ rule: "LLM低置信规则内容不应成为active", keywords: g.keywords }) });
const lowProf = dLow.profiles.find((p) => p.groupKey === "report-html-signature");
const lowDerived = dLow.memories.find((m) => m.derivedFrom === "profile:report-html-signature");
check("R2-P1B: low-confidence LLM output stays candidate; derived memory falls back to baseline", !!lowProf && lowProf.status === "candidate" && lowProf.llmStatus === "ok" && !!lowDerived && lowDerived.status === "candidate" && !/LLM低置信规则/.test(lowDerived.text) && lowDerived.supersedes === lowProf.id && !dLow.memories.some((m) => m.status === "active" && /LLM低置信规则/.test(m.text)));

// revoke / undo / manual protect / propagate
const state = makeState({ memories: JSON.parse(JSON.stringify(p2.memories)), rules: JSON.parse(JSON.stringify(p2.rules)), profiles: JSON.parse(JSON.stringify(p2.profiles)) });
const rule = state.rules.find((r) => /change-gate/.test(r.text));
const rv = revokeItem(state, rule.id, { by: "auto", reason: "test-revoke" });
check("auto R1 rule can be revoked", rv.ok && state.rules.find((r) => r.id === rule.id).status === "revoked");
const un = undoLast(state);
check("revoke undo restores active rule", un.ok && state.rules.find((r) => r.id === rule.id).status === "active");
state.memories.push({ id: "manual_1", scope: "project", layer: "M", projectId: "proj_dev_tool", status: "active", provenance: "manual", text: "人工保存内容：不得由自动流程撤销" });
const manDefault = revokeItem(state, "manual_1");
const manAuto = revokeItem(state, "manual_1", { by: "auto" });
const manUser = revokeItem(state, "manual_1", { by: "user" });
check("manual content protected from auto/default revoke, user can revoke", manDefault.ok === false && manDefault.error === "manual-protected" && manAuto.ok === false && manAuto.error === "manual-protected" && manUser.ok === true);
const prop = propagateRule(state, rule.id, ["proj_ecommerce", "proj_ops_release"]);
check("rule propagation copies to target projects", prop.ok && prop.propagated.length === 2 && state.rules.some((r) => r.projectId === "proj_ecommerce" && r.propagatedFrom === rule.id));
const manualRuleState = makeState({ rules: [{ id: "mr1", layer: "R1", projectId: "proj_a", status: "active", provenance: "manual", text: "人工规则" }] });
const propManual = propagateRule(manualRuleState, "mr1", ["proj_b"]);
check("manual rule cannot be auto-propagated", propManual.ok === false && propManual.error === "manual-protected" && manualRuleState.rules.length === 1);

// B5 patrol: bad profile demote, missed trigger fix, conflict queue, expired, wrong-project, undo diff
const pstate = makeState({ memories: JSON.parse(JSON.stringify(p1.memories)), rules: JSON.parse(JSON.stringify(p5.rules)), profiles: JSON.parse(JSON.stringify(p1.profiles)) });
pstate.profiles.push({ id: "bad_prof", scope: "user", layer: "H", status: "active", selectionCount: 3, triggers: { intents: [], keywords: ["报告"] }, rule: "错误画像", text: "错误画像", provenance: "auto" });
const prof = pstate.profiles.find((x) => x.groupKey === "report-html-signature");
prof.triggers.keywords = ["报告"];
pstate.rules.push({ id: "conf_a", layer: "R1", projectId: "proj_conf", status: "active", provenance: "auto", text: "发布前必须跑全量检查" });
pstate.rules.push({ id: "conf_b", layer: "R1", projectId: "proj_conf", status: "active", provenance: "auto", text: "发布前不要跑全量检查" });
pstate.memories.push({ id: "exp_1", layer: "M", projectId: "proj_data_analysis", status: "active", provenance: "auto", text: "过期记忆", expiresAt: NOW - 1000 });
pstate.rules.push({ id: "wrong_1", layer: "R1", projectId: "pj_missing", status: "active", provenance: "auto", text: "孤儿项目规则不得保留" });
pstate.profiles.push({ id: "manual_prof", scope: "user", layer: "H", status: "active", provenance: "manual", text: "人工画像", rule: "人工画像", triggers: { intents: [], keywords: ["人工词"] } });
pstate.memories.push({ id: "manual_exp", layer: "M", projectId: "proj_data_analysis", status: "active", provenance: "manual", text: "人工过期记忆不自动改", expiresAt: NOW - 1000 });
pstate.profiles.push({ id: "neg_prof", scope: "user", layer: "H", status: "active", selectionCount: 12, provenance: "auto", triggers: { intents: [], keywords: ["报告", "HTML", "代码"], negative: [] }, rule: "误命中画像", text: "误命中画像" });
pstate.profiles.push({ id: "empty_prof", scope: "user", layer: "H", status: "active", selectionCount: 12, provenance: "auto", triggers: { intents: [], keywords: [], negative: [] }, rule: "空触发词画像", text: "空触发词画像" });
const pr = patrol(pstate, { now: NOW, validProjectIds: fixture.projects.map((p) => p.id), scenarios: [{ text: "帮我做数据分析HTML", expectId: prof.id, addKeyword: "HTML" }], negatives: [{ itemId: "neg_prof", text: "只看 HTML 模板" }] });
check("patrol demotes active bad profile (selection<10) with revocable diff", pstate.profiles.find((x) => x.id === "bad_prof").status === "candidate" && pr.diffs.some((d) => d.action === "demote-bad-profile" && d.itemId === "bad_prof"));
check("patrol fixes missed trigger keyword", pr.diffs.some((d) => d.action === "add-missing-trigger" && d.itemId === prof.id) && prof.triggers.keywords.includes("HTML"));
check("patrol queues rule conflict (no silent fix)", pr.queues.some((q) => q.type === "conflict" && q.ids.includes("conf_a") && q.ids.includes("conf_b")) && pstate.rules.find((r) => r.id === "conf_a").status === "active");
check("patrol expires expired memory with diff", pstate.memories.find((x) => x.id === "exp_1").status === "expired" && pr.diffs.some((d) => d.action === "expire-item" && d.itemId === "exp_1"));
check("patrol queues wrong-project item", pr.queues.some((q) => q.type === "wrong-project" && q.id === "wrong_1"));
check("patrol P0: manual profile and manual expired memory untouched, queued manual-protected", pstate.profiles.find((x) => x.id === "manual_prof").status === "active" && pstate.profiles.find((x) => x.id === "manual_prof").triggers.keywords.includes("人工词") && pstate.memories.find((x) => x.id === "manual_exp").status === "active" && pr.queues.filter((q) => q.type === "manual-protected").length >= 2);
check("patrol negatives: removes only matching keyword, records negative, non-matching kept", pr.diffs.some((d) => d.action === "remove-false-trigger" && d.itemId === "neg_prof" && d.after.removed.length === 1 && d.after.removed[0] === "HTML") && pstate.profiles.find((x) => x.id === "neg_prof").triggers.keywords.includes("报告") && pstate.profiles.find((x) => x.id === "neg_prof").triggers.keywords.includes("代码") && !pstate.profiles.find((x) => x.id === "neg_prof").triggers.keywords.includes("HTML") && pstate.profiles.find((x) => x.id === "neg_prof").triggers.negative.includes("HTML"));
check("patrol empty triggers without config only queues (no hardcoded keyword injection)", pstate.profiles.find((x) => x.id === "empty_prof").triggers.keywords.length === 0 && pr.queues.some((q) => q.type === "empty-triggers-needs-config" && q.id === "empty_prof"));
const pr2 = patrol(pstate, { now: NOW, validProjectIds: fixture.projects.map((p) => p.id) });
check("patrol second run is idempotent (no oscillation, 0 new diffs)", pr2.ok && pr2.diffs.length === 0, JSON.stringify(pr2.diffs.map((d) => d.action)));
const notLatest = undoDiff(pstate, pr.diffs[0].id);
check("patrol undo enforces latest-first ordering", notLatest.ok === false && notLatest.error === "only-latest-diff-undo");
const lastDiff = pstate.patrolDiffs[pstate.patrolDiffs.length - 1];
const undo1 = undoDiff(pstate, lastDiff.id);
check("patrol undo latest (expire) restores expired memory", undo1.ok && lastDiff.action === "expire-item" && pstate.memories.find((x) => x.id === "exp_1").status === "active");
const negDiff = pstate.patrolDiffs[pstate.patrolDiffs.length - 1];
const undo2 = undoDiff(pstate, negDiff.id);
check("patrol undo remove-false-trigger restores keyword", undo2.ok && negDiff.action === "remove-false-trigger" && pstate.profiles.find((x) => x.id === "neg_prof").triggers.keywords.includes("HTML"));
const demoteDiff = pstate.patrolDiffs[pstate.patrolDiffs.length - 1];
const undo3 = undoDiff(pstate, demoteDiff.id);
check("patrol undo demote restores bad profile active", undo3.ok && demoteDiff.action === "demote-bad-profile" && pstate.profiles.find((x) => x.id === "bad_prof").status === "active");
const addDiff = pstate.patrolDiffs[pstate.patrolDiffs.length - 1];
const undo4 = undoDiff(pstate, addDiff.id);
check("patrol undo add-missing-trigger restores before snapshot", undo4.ok && addDiff.action === "add-missing-trigger" && !pstate.profiles.find((x) => x.id === prof.id).triggers.keywords.includes("HTML"));
const emptyState = makeState({ profiles: [{ id: "empty_cfg", scope: "user", layer: "H", status: "active", selectionCount: 12, provenance: "auto", triggers: { intents: [], keywords: [], negative: [] }, rule: "空触发词", text: "空触发词" }] });
const prCfg = patrol(emptyState, { now: NOW, defaultTriggerKeywords: ["数据分析"], scenarios: [{ text: "帮我出HTML页面", expectId: "empty_cfg", addKeyword: "HTML" }] });
check("patrol empty triggers uses configured default only", emptyState.profiles[0].triggers.keywords.includes("数据分析") && emptyState.profiles[0].triggers.keywords.includes("HTML") && prCfg.diffs.some((d) => d.action === "fix-empty-triggers"));
const capState = makeState({ profiles: [{ id: "cap_prof", status: "active", provenance: "auto", selectionCount: 3, triggers: { intents: [], keywords: ["报告"], negative: [] }, text: "超限画像" }], patrolDiffs: [{ id: "diff_old", bucket: "profiles", itemId: "x", action: "old", before: {}, after: {} }], patrolSeq: 10 });
const capRes = patrol(capState, { now: NOW, maxDiffs: 1 });
check("R2-P1A: diff limit blocks mutation in patrol (no snapshot-less edit)", capState.profiles[0].status === "active" && capRes.diffs.length === 0 && capRes.queues.some((q) => q.type === "diff-limit"));

// B4 gate regression report (report only, not hard metric)
const fixtureJunk = fixture.projects.flatMap((p) => p.expected.mustReject || []).filter((v, i, a) => a.indexOf(v) === i).slice(0, 4);
const rep = buildGateReport({ now: NOW, junk: fixtureJunk });
check("B4 gate report: 4 junk derived from fixture mustReject all rejected", fixtureJunk.length === 4 && fixtureJunk.every((x) => typeof x === "string" && x.length >= 2) && rep.junk.total === 4 && rep.junk.rejected === 4 && rep.junk.accepted === 0, JSON.stringify({ fixtureJunk, rejected: rep.junk.rejected }));
const repDefault = buildGateReport({ now: NOW });
check("B4 default junk corpus (RANDOM_JUNK_4 with file-tag injection) still all rejected", repDefault.junk.total === 4 && repDefault.junk.rejected === 4 && repDefault.junk.rows.some((r) => /big64/.test(r.text)), JSON.stringify(repDefault.junk.rows.map((r) => r.rule)));
check("B4 gate report: 22 fragments all intercepted with rule distribution", rep.fragments.total === 22 && rep.fragments.accepted === 0 && rep.fragments.rejected + rep.fragments.isolated === 22 && rep.fragments.byRule.D4 === 22, JSON.stringify({ total: rep.fragments.total, rejected: rep.fragments.rejected, isolated: rep.fragments.isolated, byRule: rep.fragments.byRule }));
const prec = sampleCandidatePrecision([{ id: "c1" }, { id: "c2" }, { id: "c3" }], ["c1", "c3"]);
check("B4 candidate precision sample is report-only interface", prec.total === 3 && prec.hits === 2 && prec.precision === 0.667 && prec.items.length === 3);

console.log(fail === 0 ? "V7 DISTILL PATROL OK" : "V7 DISTILL PATROL FAIL " + fail);
process.exitCode = fail ? 1 : 0;
