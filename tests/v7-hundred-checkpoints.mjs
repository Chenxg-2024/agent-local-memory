// v7 E3 100 checkpoints simulation: S1 gate 25 + S2 five-project pipeline 45 + S3 cross-session scenarios 20 + S4 real earlier user phrases 10.
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { evaluate, hardGate, confidence, contentHash, pickAuthority } from "../engine/v7/quality-gate.mjs";
import { ArchiveStore } from "../engine/v7/archive-store.mjs";
import { distill } from "../engine/v7/distill.mjs";
import { createMemoryState, addProject, addMemory, registerProfiles, importDistill, loadProject, correctMemory, deleteMemory, deleteProject, enforceQuota, searchMemory, restoreCold, matchProfiles, mergeProfiles, submitR0Candidate, approveR0Candidate, addRule, resolveConflict, optOutRule, effectiveRules } from "../engine/v7/memory-layers.mjs";
import { patrol, undoDiff } from "../engine/v7/patrol.mjs";
import { assembleRound, selfCheckInjection, chargeSkillResult, manualSaveRule, manualSaveMemory } from "../engine/v7/budget-inject.mjs";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const tmpRoot = mkdtempSync(join(tmpdir(), "v7-e3-"));
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v7/five-projects.json", import.meta.url), "utf8"));
const quotes = JSON.parse(readFileSync(new URL("../../../docs/reviews/1.6.0-memory-redesign-v5/quote-provenance-20261226.json", import.meta.url), "utf8"));
const outArg = process.argv.find((a) => a.startsWith("--out="));
const normKey = (s) => String(s == null ? "" : s).replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
const points = [];
const add = (stratum, name, stage, expected, actual, pass) => points.push({ id: stratum + "-" + String(points.filter((p) => p.stratum === stratum).length + 1).padStart(2, "0"), stratum, name, stage, expected: String(expected), actual: String(actual), pass: !!pass });

// S1 gate (25)
const base = (o = {}) => ({ agent: "opencode", session: "s1", turn: 1, ts: "2026-12-24T00:00:00Z", eventTs: "2026-12-24T00:00:00Z", source: "prod", project: "pj_s1", text: "项目规则：发布前必须跑 change-gate 全量检查。", ...o });
const hg = (o, x = {}) => hardGate(base(o), { now: NOW, ...x });
const ev = (o, x = {}) => evaluate(base(o), { now: NOW, ...x });
const A = { provenance: "user_explicit", frequency: 12, evidenceRefs: [{ messageId: "m1", quote: "数据分析 HTML 署名 Ansel Chen" }], consistency: "consistent", text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据", uniqueness: "unique" };
const B = { provenance: "system", frequency: 3, evidenceRefs: [{ messageId: "m2" }], consistency: "single", text: "项目使用 pnpm 作为包管理器", uniqueness: "unique" };
const D = { provenance: "model", frequency: 20, evidenceRefs: [{ messageId: "m3" }], consistency: "consistent", text: "git status 检查工作区", uniqueness: "unique" };
let r;
r = hg({ source: "test" }); add("S1", "D1 test source rejected", "gate", "REJECT", r.decision, r.decision === "REJECT");
r = hg({ ts: "x", eventTs: "", session: "" }); add("S1", "D2 missing metadata isolated", "gate", "ISOLATE", r.decision, r.decision === "ISOLATE");
r = hg({ text: "这是随机数据，只回复 OK `<file name=\"big64.txt\">`" }); add("S1", "D3 random-data big64 rejected", "gate", "REJECT", r.decision, r.decision === "REJECT");
r = hg({ text: "Artificial intelligence is changing software development" }); add("S1", "D3 AI boilerplate rejected", "gate", "REJECT", r.decision, r.decision === "REJECT");
r = hg({ text: "TODO" }); add("S1", "D3 TODO placeholder rejected", "gate", "REJECT", r.decision, r.decision === "REJECT");
r = hg({ text: "统一" }); add("S1", "D4 short fragment rejected", "gate", "REJECT", r.decision, r.decision === "REJECT");
r = hg({ text: "中文回复", evidenceRefs: [{ messageId: "m1", quote: "中文回复" }] }); add("S1", "D4 evidence-backed short rule exempt", "gate", "ACCEPT", r.decision, r.decision === "ACCEPT");
r = hg({ role: "system" }); add("S1", "D5 system role isolated", "gate", "ISOLATE", r.decision, r.decision === "ISOLATE");
r = ev({ text: ["pass", "word"].join("") + "=" + "1234567890abcde" + "f 这是密码记录" }); add("S1", "D6 secret forced FLAG", "gate", "FLAG/D6", r.decision + "/" + r.rule, r.decision === "FLAG" && r.rule === "D6");
r = hg(base(), { existingHashes: new Set([contentHash("项目规则：发布前必须跑 change-gate 全量检查。")]) }); add("S1", "D7 exact duplicate MERGE", "gate", "MERGE", r.decision, r.decision === "MERGE");
r = hg(base(), { existingTexts: ["项目规则：发布前必须跑 change-gate 全量检查"] }); add("S1", "D8 near duplicate MERGE", "gate", "MERGE", r.decision, r.decision === "MERGE");
r = hg(base(), { conflicts: ["相反规则"] }); add("S1", "D9 conflict FLAG before dedupe", "gate", "FLAG", r.decision, r.decision === "FLAG");
r = hg({ text: "这个方案整体感觉还可以优化一下吧" }); add("S1", "D10 low-info isolated", "gate", "ISOLATE", r.decision, r.decision === "ISOLATE");
r = hg({ ts: "2030-01-01T00:00:00Z", eventTs: "2030-01-01T00:00:00Z" }); add("S1", "D11 future timestamp isolated", "gate", "ISOLATE", r.decision, r.decision === "ISOLATE");
r = hg({ text: "已被否决的内容样本记录" }, { rejectedHashes: new Set([contentHash("已被否决的内容样本记录")]) }); add("S1", "D12 rejected fingerprint refused", "gate", "REJECT", r.decision, r.decision === "REJECT");
add("S1", "confidence anchor A=1.00", "gate", "1", confidence(A).score, confidence(A).score === 1);
add("S1", "confidence anchor B=0.615", "gate", "0.615", confidence(B).score, confidence(B).score === 0.615);
add("S1", "confidence anchor B'=0.715", "gate", "0.715", confidence({ ...B, provenance: "user_confirmed" }).score, confidence({ ...B, provenance: "user_confirmed" }).score === 0.715);
add("S1", "confidence anchor D=0.70", "gate", "0.7", confidence(D).score, confidence(D).score === 0.7);
r = ev({ ...base({ text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据" }), provenance: "user_explicit", frequency: 10, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", uniqueness: "unique", requiresSelection10: true, selectionCount: 10 }); add("S1", "selectionCount=10 boundary auto-active", "gate", "auto-active", r.route, r.route === "auto-active");
r = ev({ ...base({ text: "数据分析 HTML 报告必须署名 Ansel Chen 先结论后依据" }), provenance: "user_explicit", frequency: 9, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", uniqueness: "unique", requiresSelection10: true, selectionCount: 9 }); add("S1", "selectionCount=9 stays candidate", "gate", "candidate", r.route, r.route === "candidate");
r = ev({ ...base({ text: "这个系统整体感觉还可以再想想办法吧" }), provenance: "model", frequency: 1, evidenceRefs: [], consistency: "single", uniqueness: "duplicate" }); add("S1", "low score REJECT route", "gate", "REJECT/reject", r.decision + "/" + r.route, r.decision === "REJECT" && r.route === "reject");
r = pickAuthority([{ provenance: "auto", ts: 300 }, { provenance: "user_explicit", ts: 100 }]);
const rManual = pickAuthority([{ provenance: "auto", ts: 400 }, { provenance: "manual", ts: 50 }]);
add("S1", "authority pickAuthority: user_explicit/manual outrank newer auto", "gate", "user_explicit & manual", r.provenance + "," + rManual.provenance, r.provenance === "user_explicit" && rManual.provenance === "manual");
r = confidence({ provenance: "user_explicit", frequency: 10, evidenceRefs: [{ messageId: "m1", quote: "x" }], consistency: "consistent", text: "必须署名 Ansel Chen 先结论后依据", uniqueness: "unique", flags: ["conflict-unresolved", "test-suspect", "vague", "near-dup-unmerged"] }); add("S1", "penalty capped at 0.5", "gate", "0.5", r.score, r.score === 0.5);
r = hg({ text: "中文回复", provenance: "user_explicit" }); add("S1", "manual short rule exempt (D4)", "gate", "ACCEPT/D4:manual-exempt", r.decision + "/" + r.reasons.join(","), r.decision === "ACCEPT" && r.reasons.includes("D4:manual-exempt"));

// S2 five-project pipeline (5 x 9 = 45)
const BAD = { proj_data_analysis: ["da-bad1", "da-bad2", "da-test1"], proj_dev_tool: ["dev-bad1"], proj_ecommerce: ["ec-bad1", "ec-bad2"], proj_consulting: ["cs-bad1"], proj_ops_release: ["ops-bad1"] };
const QUERY = { proj_data_analysis: "帮我做数据分析 HTML 报告，按项目口径", proj_dev_tool: "改完代码先跑测试再报告，然后发布前跑 change-gate", proj_ecommerce: "帮我做 O2O 广西销售周报，按渠道口径并注明数据边界", proj_consulting: "写华润江中咨询报告，中文，先结论后依据", proj_ops_release: "发布前先备份并跑 change-gate，生成 HTML 页面" };
const EXP = {
  proj_data_analysis: { m: [/GMV/, /线上口径/], r: [], p: ["report-html-signature"], trig: ["report-html-signature"], noRules: true, noProfiles: false },
  proj_dev_tool: { m: [/跑测试/, /不要自动 push/], r: [/change-gate/], p: ["code-test-first"], trig: ["code-test-first"], noRules: false, noProfiles: false },
  proj_ecommerce: { m: [/共享库存|数据边界/], r: [/线下销售分析必须说明/], p: [], trig: [], noRules: false, noProfiles: true },
  proj_consulting: { m: [/华润江中/, /结论先行|先结论/], r: [], p: ["report-conclusion-first"], trig: ["report-conclusion-first"], noRules: true, noProfiles: false },
  proj_ops_release: { m: [/备份/], r: [/change-gate/, /ALM 受管入口/], p: [], trig: ["report-html-signature"], noRules: false, noProfiles: true },
};
const state = createMemoryState();
const DIST = {};
for (const p of fixture.projects) {
  const e = EXP[p.id];
  const arch = new ArchiveStore(join(tmpRoot, "data-" + p.id));
  let written = 0, dup = 0;
  for (const x of p.events) { const w = arch.append({ ...x, project: p.id }); if (w.ok && !w.duplicate) written++; else dup++; }
  const archived = arch.query({ project: p.id, limit: 1000 });
  add("S2", p.id + " archive/ingest accounting", "archive", "count=written, written+dup=events", JSON.stringify({ written, dup, count: arch.count() }), arch.count() === written && archived.length === written && written + dup === p.events.length);
  const gr = archived.filter((x) => x.role !== "tool" && x.role !== "system" && !/^command:/i.test(x.text || "")).map((x) => ({ x, r: evaluate({ ...x, project: p.id, provenance: "user_quote" }, { now: NOW }) }));
  const badEvs = archived.filter((x) => BAD[p.id].includes(x.session) && x.role !== "tool");
  const badAllRejected = badEvs.length >= BAD[p.id].length && badEvs.every((x) => { const rr = evaluate({ ...x, project: p.id, provenance: "user_quote" }, { now: NOW }); return rr.decision !== "ACCEPT" && !!(rr.rule || rr.reasons.length > 0); });
  const goodEvs = archived.filter((x) => !BAD[p.id].includes(x.session) && x.role === "user" && String(x.text || "").length >= 12).slice(0, 2);
  const goodAcc = goodEvs.length >= 1 && goodEvs.every((x) => evaluate({ ...x, project: p.id, provenance: "user_quote" }, { now: NOW }).decision === "ACCEPT");
  add("S2", p.id + " gate rejects each bad msg with rule and accepts good msgs", "gate", BAD[p.id].join(",") + " rejected with rule; 2 good ACCEPT", JSON.stringify({ badCount: badEvs.length, badAllRejected, goodCount: goodEvs.length, goodAcc }), badAllRejected && goodAcc);
  const d = distill(archived, { projectId: p.id, now: NOW, llmMode: "available" }); DIST[p.id] = d;
  add("S2", p.id + " distill stats consistent on archived input", "distill", "raw=archived & sum=raw", JSON.stringify(d.stats), d.stats.raw === archived.length && d.stats.accepted + d.stats.rejected + d.stats.noise === d.stats.raw && d.stats.rejected === d.rejected.length);
  add("S2", p.id + " distill expected M concepts", "distill", e.m.map(String).join(";"), d.memories.map((m) => m.text).join(" | ").slice(0, 160), e.m.every((re) => d.memories.some((m) => re.test(m.text))) && (!e.noRules || d.rules.length === 0) && (!e.noProfiles || d.profiles.length === 0));
  add("S2", p.id + " distill expected R1/H concepts", "distill", "rules=" + e.r.map(String).join(";") + " profiles=" + e.p.join(","), "rules=" + d.rules.length + " profiles=" + d.profiles.map((h) => h.groupKey + ":" + h.status).join(","), e.r.every((re) => d.rules.some((x) => re.test(x.text))) && e.p.every((g) => d.profiles.some((h) => h.groupKey === g && h.status === "active")));
  addProject(state, { id: p.id, name: p.name, path: p.path, aliases: p.aliases, now: NOW });
  registerProfiles(state, d.profiles, { now: NOW });
  const imp = importDistill(state, p.id, d, { now: NOW });
  const lp = loadProject(state, p.id);
  add("S2", p.id + " import/load project owns M/R1/T", "promote", "ok & owned", JSON.stringify({ m: lp.memories.length, r: lp.rules.length, t: lp.strategies.length }), imp.ok && lp.ok && lp.memories.length >= e.m.length && lp.rules.length >= e.r.length && lp.memories.every((m) => m.projectId === p.id) && lp.rules.every((x) => x.projectId === p.id) && lp.strategies.every((s) => s.projectId === p.id));
  const q = QUERY[p.id];
  const round = assembleRound(state, p.id, { text: q });
  const sc = selfCheckInjection(round, state, p.id, { text: q });
  add("S2", p.id + " injection within 8000 + selfCheck", "inject", "used<=8000 & sc.ok", JSON.stringify({ used: round.budget_report.used, rem: round.budget_report.remaining, issues: sc.issues }), round.ok && round.budget_report.used <= 8000 && round.budget_report.remaining >= 0 && round.blocks.R0.length === 5 && round.blocks.R1.length === lp.rules.length && sc.ok);
  const ph = matchProfiles(state, { text: q });
  const got = [...new Set(ph.map((h) => h.groupKey))].sort(); const want = [...new Set([...e.p, ...e.trig])].sort();
  add("S2", p.id + " profile trigger groups exact + skill", "profile", want.join(","), got.join(","), got.length === want.length && want.every((g) => got.includes(g)) && ph.every((h) => !!h.callSkill));
  const artTexts = [...d.memories, ...d.rules, ...d.profiles].map((x) => x.text || x.rule || "").join("\n");
  add("S2", p.id + " no junk text in artifacts", "distill", "no junk", artTexts.slice(0, 120), !/随机数据|big64|Artificial intelligence|\bTODO\b|lorem ipsum|测试数据/.test(artTexts) && !artTexts.split("\n").some((t) => ["好的", "继续", "统一", "TODO"].includes(t.trim())));
}

// S3 cross-session scenarios (20)
const ck = (name, stage, expected, actual, pass) => add("S3", name, stage, expected, actual, pass);
const lp1 = loadProject(state, "proj_data_analysis"); const t1 = lp1.memories[0];
const corr = correctMemory(state, "proj_data_analysis", t1.id, { text: t1.text + "（S3修订）", by: "user", at: NOW });
ck("user correction supersedes old and activates user_explicit", "memory", "superseded+user_explicit", (corr.old && corr.old.status) + "/" + (corr.new && corr.new.provenance), corr.ok && corr.old.status === "superseded" && corr.new.provenance === "user_explicit" && corr.new.supersedes === t1.id);
const impR = importDistill(state, "proj_data_analysis", DIST.proj_data_analysis, { now: NOW });
const lp1b = loadProject(state, "proj_data_analysis");
ck("re-import does not resurrect corrected old text", "memory", "old absent & new present", JSON.stringify({ n: lp1b.memories.length }), impR.ok && lp1b.memories.some((m) => m.id === corr.new.id) && !lp1b.memories.some((m) => m.id !== corr.new.id && normKey(m.text) === normKey(t1.text)));
const autoCorr = correctMemory(state, "proj_data_analysis", corr.new.id, { text: "auto伪造修订", by: "auto" });
ck("auto correction on user_explicit blocked", "memory", "manual-protected", autoCorr.error || autoCorr.ok, autoCorr.ok === false && autoCorr.error === "manual-protected");
const opsLp = loadProject(state, "proj_ops_release"); const vic = opsLp.memories.find((m) => /备份/.test(m.text)) || opsLp.memories[0];
const dl = deleteMemory(state, "proj_ops_release", vic.id, { by: "user" });
const impT = importDistill(state, "proj_ops_release", DIST.proj_ops_release, { now: NOW });
const opsLp2 = loadProject(state, "proj_ops_release");
ck("tombstone delete blocks re-import resurrection", "memory", "tombstone & absent", JSON.stringify({ ok: dl.ok, present: opsLp2.memories.some((m) => normKey(m.text) === normKey(vic.text)) }), dl.ok && impT.ok && !opsLp2.memories.some((m) => normKey(m.text) === normKey(vic.text)));
const cloneS = JSON.parse(JSON.stringify(state));
const delP = deleteProject(cloneS, "proj_consulting", { backupDir: join(tmpRoot, "bk"), now: NOW });
ck("delete project backs up then blocks load", "governance", "backup+project-deleted", JSON.stringify({ ok: delP.ok, err: loadProject(cloneS, "proj_consulting").error }), delP.ok && existsSync(delP.backupPath) && loadProject(cloneS, "proj_consulting").error === "project-deleted");
const cs = createMemoryState({ memoryHotQuota: 2 }); addProject(cs, { id: "pc", name: "c", path: "<local-path>" });
for (let i = 1; i <= 4; i++) addMemory(cs, "pc", { text: "冷存测试条目编号" + i + "用于验证", updatedAt: NOW + i * 1000 });
const q6 = enforceQuota(cs, "pc"); const hit6 = searchMemory(cs, "pc", "编号1"); const res6 = restoreCold(cs, "pc", hit6.hits[0].id);
ck("cold quota search and restore hot", "memory", "moved2+cold hit+restored", JSON.stringify({ moved: q6.moved.length, cold: hit6.hits[0] && hit6.hits[0].cold }), q6.moved.length === 2 && hit6.hits.length === 1 && hit6.hits[0].cold === true && res6.ok && loadProject(cs, "pc").memories.some((m) => m.id === hit6.hits[0].id));
const sigP = state.profiles.find((p) => p.groupKey === "report-html-signature"); sigP.triggers.negative = ["不要生成"];
const negHit = matchProfiles(state, { text: "不要生成 HTML 报告" });
sigP.triggers.negative = [];
ck("negative profile trigger suppresses hit", "profile", "no signature group", negHit.map((h) => h.groupKey).join(","), !negHit.some((h) => h.groupKey === "report-html-signature"));
const ms = createMemoryState(); registerProfiles(ms, [{ id: "h1", groupKey: "g1", status: "active", provenance: "auto", rule: "同一偏好", frequency: 6, selectionCount: 12, triggers: { keywords: ["报告"] } }, { id: "h2", groupKey: "g2", status: "active", provenance: "auto", rule: "同一偏好", frequency: 5, selectionCount: 11, triggers: { keywords: ["HTML"] } }, { id: "h3", groupKey: "g3", status: "active", provenance: "auto", rule: "不同偏好", frequency: 1, selectionCount: 10, triggers: { keywords: ["代码"] } }]);
const m8 = mergeProfiles(ms, "h1", "h2"); const m9 = mergeProfiles(ms, "h1", "h3");
ck("profile merge sums frequency", "profile", "freq=11", m8.frequency, m8.ok && m8.frequency === 11 && m8.keywords.includes("HTML"));
ck("profile merge different rule conflicts", "profile", "profile-rule-conflict", m9.error || m9.ok, m9.ok === false && m9.error === "profile-rule-conflict");
const rs = createMemoryState(); const c10 = submitR0Candidate(rs, "所有项目必须跑全量检查", []); const a10auto = approveR0Candidate(rs, c10.id, { by: "auto", approve: true }); const a10user = approveR0Candidate(rs, c10.id, { by: "user", approve: true });
ck("R0 candidate requires explicit user approval", "governance", "auto rejected+user ok", JSON.stringify({ auto: a10auto.error, ok: a10user.ok }), a10auto.ok === false && a10auto.error === "manual-approval-required" && a10user.ok === true && rs.r0.active.length === 1);
const c11 = submitR0Candidate(rs, "另一条全局规则候选用于拒绝终态", []); const rej11 = approveR0Candidate(rs, c11.id, { by: "user", approve: false }); const again11 = approveR0Candidate(rs, c11.id, { by: "user", approve: true });
ck("R0 rejected candidate is terminal", "governance", "candidate-rejected", again11.error || again11.ok, rej11.ok && rej11.status === "rejected" && again11.ok === false && again11.error === "candidate-rejected");
const cf = createMemoryState(); addProject(cf, { id: "pcf", name: "cf", path: "<local-path>", now: NOW }); const r1a = addRule(cf, "pcf", { text: "发布前必须先跑检查", provenance: "auto", now: NOW }); const r1b = addRule(cf, "pcf", { text: "发布前不要跑检查", provenance: "auto", now: NOW });
const resAuto = resolveConflict(cf, r1b.queueId, "reject", { by: "auto" }); const resUser = resolveConflict(cf, r1b.queueId, "reject", { by: "user" });
ck("R1 auto conflict queued; user resolution required", "rule", "r1aOk=true r1bOk=false r1bConflict=true autoErr=manual-approval-required userOk=true queueAfter=0", JSON.stringify({ r1aOk: r1a.ok, r1bOk: r1b.ok, r1bConflict: r1b.conflict, autoErr: resAuto.error, userOk: resUser.ok, queueAfter: cf.conflictQueue.length }), r1a.ok && r1b.ok === false && r1b.conflict === true && resAuto.ok === false && resAuto.error === "manual-approval-required" && resUser.ok && cf.conflictQueue.length === 0);
const r1m = manualSaveRule(cf, "pcf", "发布前不要跑检查", { now: NOW });
ck("manual conflicting rule saved with notice", "rule", "manual-conflict-notice", JSON.stringify(r1m.warnings), r1m.ok === true && r1m.warnings.includes("manual-conflict-notice") && loadProject(cf, "pcf").rules.some((x) => x.id === r1m.item.id));
const ch = createMemoryState(); addProject(ch, { id: "pa", name: "a", path: "<local-path>" }); const pr0 = addRule(ch, "pa", { text: "父子项目统一提交前必须检查文档编号", provenance: "auto", now: NOW }); addProject(ch, { id: "pb", name: "b", path: "<local-path>", inheritFrom: "pa" }); const inh = effectiveRules(ch, "pb"); optOutRule(ch, "pb", pr0.item.id); const afterOut = effectiveRules(ch, "pb");
ck("project chain inherits parent R1 and child opt-out works", "rule", "inherit then opt-out", JSON.stringify({ inh: inh.rules.length, after: afterOut.rules.length }), inh.rules.some((x) => x.id === pr0.item.id) && !afterOut.rules.some((x) => x.id === pr0.item.id));
const bigR = Array.from({ length: 40 }, (_, i) => ({ id: "br-" + i, text: "召回超限条目第" + i + "号" + "补充长文本".repeat(60) }));
const ov = assembleRound(state, "proj_ops_release", { text: QUERY.proj_ops_release }, { recall: bigR });
ck("8000 overflow drops recall first, R0/R1 kept", "budget", "dropped>0 first=recall used<=8000", JSON.stringify({ dropped: ov.budget_report.dropped.length, first: ov.budget_report.dropped[0] && ov.budget_report.dropped[0].layer, used: ov.budget_report.used }), ov.ok && ov.budget_report.dropped.length > 0 && ov.budget_report.dropped[0].layer === "recall" && ov.budget_report.used <= 8000 && ov.blocks.R0.length === 5 && ov.blocks.R1.length === loadProject(state, "proj_ops_release").rules.length);
const ov2 = assembleRound(state, "proj_ops_release", { text: QUERY.proj_ops_release }, { budget: { total: 130, blocks: { R0: 10, R1: 5, M: 10, T: 5, H: 5, recall: 20, reserve: 5 } }, recall: [] });
const layers16 = ov2.budget_report.dropped.map((d) => d.layer);
ck("budget overflow degrades H/T/M keeping R0/R1", "budget", "drop in H/T/M only", layers16.join(","), ov2.ok && layers16.length > 0 && layers16.every((l) => ["H", "T", "M"].includes(l)) && ov2.blocks.R0.length === 5);
const rpt17 = JSON.parse(JSON.stringify(assembleRound(state, "proj_ops_release", { text: QUERY.proj_ops_release }).budget_report)); rpt17.blocks.recall.used = 1650; rpt17.blocks.reserve.used = 300;
const sk17 = chargeSkillResult(rpt17, "watermark-author", "超长内容".repeat(500), { maxSingleTokens: 400 });
ck("skill result capped and overflow rejected", "budget", "uncharged250 rejected", JSON.stringify({ r: sk17.chargedRecall, v: sk17.chargedReserve, u: sk17.uncharged }), sk17.ok === false && sk17.rejected === true && sk17.chargedRecall === 50 && sk17.chargedReserve === 100 && sk17.uncharged === 250 && rpt17.blocks.reserve.used === 400);
const d18 = distill(fixture.projects.find((x) => x.id === "proj_dev_tool").events, { projectId: "proj_dev_tool", now: NOW, llmMode: "unavailable" }); const hp18 = d18.profiles.find((h) => h.groupKey === "code-test-first");
ck("LLM unavailable keeps rules active profiles candidate", "llm", "candidate+rules active", JSON.stringify({ h: hp18 && hp18.status, rules: d18.rules.length }), !!hp18 && hp18.status === "candidate" && d18.rules.some((x) => /change-gate/.test(x.text) && x.status === "active"));
const ps = createMemoryState(); ps.profiles.push({ id: "badp", scope: "user", layer: "H", status: "active", provenance: "auto", selectionCount: 3, rule: "坏画像", text: "坏画像", triggers: { intents: [], keywords: ["报告"], negative: [] } });
const pat = patrol(ps, { now: NOW }); const dem = ps.profiles[0].status === "candidate" && ps.patrolDiffs.length === 1 && ps.patrolDiffs[0].action === "demote-bad-profile"; const ud = dem ? undoDiff(ps, ps.patrolDiffs[0].id) : { ok: false };
ck("patrol demotes bad profile with undoable diff", "patrol", "candidate+undo active", JSON.stringify({ dem, undo: ud.ok }), dem && ud.ok && ps.profiles[0].status === "active");
const ad = new ArchiveStore(join(tmpRoot, "ttl-s3")); ad.append({ project: "p", agent: "opencode", session: "old", turn: 1, eventTs: "2026-11-01T00:00:00Z", ingestedAt: "2026-11-01T00:00:01Z", role: "user", text: "旧的归档事件用于TTL验证", source: "prod" }); ad.append({ project: "p", agent: "opencode", session: "new", turn: 1, eventTs: "2026-12-20T00:00:00Z", ingestedAt: "2026-12-20T00:00:01Z", role: "user", text: "新的归档事件用于TTL验证", source: "prod" }); const cl20 = ad.cleanupExpired(NOW); ad.close();
ck("TTL removes only expired archive event", "ttl", "removed1 kept1", JSON.stringify(cl20), cl20.ok && cl20.removed === 1 && cl20.kept === 1);

// S4 real earlier user messages (from quote-provenance latest real snippets; dedupe messageId; session round-robin; >=13 available -> pick 10; no clock shift)
const pool = []; const seenMsg = new Set(); const seenNorm = new Set();
for (const ph of quotes.phrases || []) for (const m of ph.latest || []) {
  if (!m || !m.messageId || !m.time || !m.sessionId || !m.snippet) continue;
  const sn = String(m.snippet).trim(); const nk = normKey(sn);
  if (seenMsg.has(m.messageId) || seenNorm.has(nk)) continue;
  seenMsg.add(m.messageId); seenNorm.add(nk);
  pool.push({ phrase: ph.phrase, messageId: m.messageId, sessionId: m.sessionId, time: m.time, snippet: sn });
}
const bySession = new Map();
for (const c of pool) { if (!bySession.has(c.sessionId)) bySession.set(c.sessionId, []); bySession.get(c.sessionId).push(c); }
const picked = []; const sesKeys = [...bySession.keys()];
for (let round = 0; picked.length < 10 && round < 50; round++) for (const sk of sesKeys) { const arr = bySession.get(sk); if (arr[round] && picked.length < 10) picked.push(arr[round]); }
for (const c of picked) {
  const ev4 = { agent: "opencode", session: c.sessionId, turn: 1, eventTs: c.time, ingestedAt: c.time, role: "user", text: c.snippet, source: "prod" };
  const g4 = evaluate({ ...ev4, project: "proj_alm_sample", provenance: "user_quote" }, { now: NOW });
  const d4 = distill([ev4], { projectId: "proj_alm_sample", now: NOW, llmMode: "available" });
  const produced = d4.memories.length + d4.rules.length + d4.profiles.length + d4.r0Candidates.length;
  const skipReasons = d4.skipped.map((s) => s.reason || "");
  const pass4 = g4.decision === "ACCEPT" ? (d4.rejected.length === 0 && produced >= 1) : (d4.rejected.length === 1 && !!g4.rule && d4.rejected[0].rule === g4.rule);
  add("S4", "earlier real message: " + c.snippet.slice(0, 24), "gate+distill", "STRICT: ACCEPT must produce >=1 artifact (skipped NOT counted; no-artifact => FAIL + attribution); non-ACCEPT rejected[0].rule===gate rule", JSON.stringify({ decision: g4.decision, gateRule: g4.rule || "", rejected: d4.rejected.length, rejectedRule: d4.rejected[0] ? d4.rejected[0].rule : "", produced, skipped: d4.skipped.length, skipReasons, acceptedButNoArtifact: d4.stats.acceptedButNoArtifact, messageId: c.messageId, sessionId: c.sessionId, time: c.time, snippetLength: c.snippet.length }), pass4);
}
const by = {}; for (const s of ["S1", "S2", "S3", "S4"]) by[s] = points.filter((p) => p.stratum === s).length;
const manifest = []; for (const s of ["S1", "S2", "S3", "S4"]) for (const p of points.filter((x) => x.stratum === s)) manifest.push(p.id);
const manifestOk = new Set(manifest).size === 100 && by.S1 === 25 && by.S2 === 45 && by.S3 === 20 && by.S4 === 10 && picked.length === 10 && pool.length >= 10 && (quotes.phrases || []).length >= 13;
const s4pts = points.filter((p) => p.stratum === "S4");
const s4ByDecision = {}; const s4Sessions = {}; let s4Produced = 0;
for (const p of s4pts) {
  let a = {}; try { a = JSON.parse(p.actual); } catch (e) { a = {}; }
  s4ByDecision[a.decision || "unknown"] = (s4ByDecision[a.decision || "unknown"] || 0) + 1;
  s4Sessions[a.sessionId || "unknown"] = (s4Sessions[a.sessionId || "unknown"] || 0) + 1;
  if (Number(a.produced) >= 1) s4Produced++;
}
const sha = (rel) => createHash("sha256").update(readFileSync(new URL(rel, import.meta.url))).digest("hex");
const hashes = { script: createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex"), fixture: sha("./fixtures/v7/five-projects.json"), quotes: sha("../../../docs/reviews/1.6.0-memory-redesign-v5/quote-provenance-20261226.json"), engine: Object.fromEntries(["quality-gate", "archive-store", "distill", "memory-layers", "patrol", "budget-inject"].map((n) => [n, sha("../engine/v7/" + n + ".mjs")])) };
const passed = points.filter((p) => p.pass).length; const failed = points.length - passed;
const strict = process.argv.includes("--strict");
const result = { schema: "alm.v7.e3-hundred-checkpoints/1", generatedAt: new Date().toISOString(), run: { node: process.version, argv: process.argv.slice(2), hashes }, method: "S1 gate 25 / S2 five-project pipeline 45 / S3 cross-session 20 / S4 real earlier messages 10 (source quote-provenance 18 phrases>=13; real latest entries with messageId/time/sessionId/snippet deduped by messageId+normKey => 11 unique messages, pick 10 via session round-robin; original real timestamps, no clock shift; NOW is fixed reference clock 2026-12-26T12:00:00Z)", criteria: "STRICT (no relaxation): gate ACCEPT requires artifact (memories/rules/profiles/r0Candidates >=1); accepted-but-no-artifact => FAIL with attribution (skipReasons recorded, skipped not counted as product); non-ACCEPT requires rejected=1 and rejected[0].rule===gate rule. 不设全过门槛，失败点逐条归因保留。", note: "不设全过门槛；逐条记录 pass/fail 与阶段，失败点保留归因；produced 与 skipped 分离记账；S4 产出率与决策分布写入 summary 供 E4 对照", pendingCoverage: ["M 长期保留(>30天)由 E2 TTL 阶段覆盖（E2 项目 proj_data_analysis 等 ttl-cleanup-keeps-M 检查点），E3 S3-20 仅测 A 归档 TTL", "8000/6000 分块上界与降级阈值触发点", "selfCheckInjection 反例由 D 层单测覆盖（tests/v7-budget-perm.mjs r1-missing/h-hit-missing/r0-missing），E3 未重复"], summary: { total: points.length, expectedTotal: 100, byStratum: by, manifestOk, pool: pool.length, passed, failed, s4: { byDecision: s4ByDecision, producedCount: s4Produced, producedRatio: Number((s4Produced / s4pts.length).toFixed(3)), sessions: s4Sessions } }, points };
if (outArg) { const outFile = outArg.slice("--out=".length); writeFileSync(outFile, JSON.stringify(result, null, 2), "utf8"); console.log("WROTE " + outFile); }
for (const p of points.filter((x) => !x.pass)) console.log("FAIL [" + p.id + "] " + p.name + " :: expected=" + p.expected + " actual=" + p.actual);
console.log("V7 E3 CHECKPOINTS total=" + points.length + " S1=" + by.S1 + " S2=" + by.S2 + " S3=" + by.S3 + " S4=" + by.S4 + " passed=" + passed + " failed=" + failed + " manifestOk=" + manifestOk + ((points.length === 100 && manifestOk) ? " OK100" : " NOT100"));
process.exitCode = strict && failed > 0 ? 2 : ((points.length === 100 && manifestOk) ? 0 : 1);
