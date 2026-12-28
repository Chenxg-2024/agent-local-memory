// v7 E2 five-project end-to-end simulation: ingest -> archive -> gate -> distill -> promote/memory -> inject -> profile -> correct -> TTL.
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveStore } from "../engine/v7/archive-store.mjs";
import { evaluate } from "../engine/v7/quality-gate.mjs";
import { distill } from "../engine/v7/distill.mjs";
import { createMemoryState, addProject, registerProfiles, importDistill, loadProject, correctMemory, saveMemoryState, loadMemoryState, matchProfiles } from "../engine/v7/memory-layers.mjs";
import { assembleRound, selfCheckInjection } from "../engine/v7/budget-inject.mjs";
import { buildGateReport } from "../engine/v7/gate-report.mjs";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const normKey = (s) => String(s == null ? "" : s).replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v7/five-projects.json", import.meta.url), "utf8"));
const tmpRoot = mkdtempSync(join(tmpdir(), "v7-e2-"));
const state = createMemoryState();
const outArg = process.argv.find((a) => a.startsWith("--out="));

const BAD = { proj_data_analysis: ["da-bad1", "da-bad2", "da-test1"], proj_dev_tool: ["dev-bad1"], proj_ecommerce: ["ec-bad1", "ec-bad2"], proj_consulting: ["cs-bad1"], proj_ops_release: ["ops-bad1"] };
const QUERIES = {
  proj_data_analysis: "帮我做数据分析 HTML 报告，按项目口径",
  proj_dev_tool: "改完代码先跑测试再报告，然后发布前跑 change-gate",
  proj_ecommerce: "帮我做 O2O 广西销售周报，按渠道口径并注明数据边界",
  proj_consulting: "写华润江中咨询报告，中文，先结论后依据",
  proj_ops_release: "发布前先备份并跑 change-gate，生成 HTML 页面",
};
const EXPECT = {
  proj_data_analysis: { memory: [/GMV/, /线上口径/], rules: [], profile: ["report-html-signature"], noRules: true, noProfiles: false, minStrategies: 1 },
  proj_dev_tool: { memory: [/跑测试/, /不要自动 push/], rules: [/change-gate/], profile: ["code-test-first"], noRules: false, noProfiles: false, minStrategies: 1 },
  proj_ecommerce: { memory: [/共享库存|数据边界/], rules: [/线下销售分析必须说明/], profile: [], noRules: false, noProfiles: true, minStrategies: 1 },
  proj_consulting: { memory: [/华润江中/, /结论先行|先结论/], rules: [], profile: ["report-conclusion-first"], noRules: true, noProfiles: false, minStrategies: 0 },
  // ops has no own profile in fixture; its E2 query explicitly contains HTML -> cross-project H (report-html-signature) must trigger by design (H = cross-project user preference).
  proj_ops_release: { memory: [/备份/], rules: [/change-gate/, /ALM 受管入口/], profile: [], trigger: ["report-html-signature"], noRules: false, noProfiles: true, minStrategies: 1 },
};

const projects = [];
for (const p of fixture.projects) {
  const checks = [];
  const chk = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 220) } : {}) }); };
  const exp = EXPECT[p.id];
  addProject(state, { id: p.id, name: p.name, path: p.path, aliases: p.aliases, now: NOW });
  const dataDir = join(tmpRoot, "data-" + p.id);
  const arch = new ArchiveStore(dataDir);

  // 1) ingest -> archive (shard + dedupe + redaction)
  let written = 0, duplicates = 0;
  for (const ev of p.events) { const w = arch.append({ ...ev, project: p.id }); if (w.ok && !w.duplicate) written++; else duplicates++; }
  const archived = arch.query({ project: p.id, limit: 1000 });
  const devToolCollapsed = p.id !== "proj_dev_tool" || (archived.filter((x) => /npm test/.test(x.text || "")).length === 2 && duplicates === 1);
  chk("ingest-archive", arch.count() === written && archived.length === written && written + duplicates === p.events.length && written >= 5 && devToolCollapsed, JSON.stringify({ written, duplicates, count: arch.count(), devToolCollapsed }));

  // 2) quality gate decisions on archived non-noise events (downstream reads archive query, not raw fixture)
  const gateRows = archived.filter((e) => e.role !== "tool" && e.role !== "system" && !/^command:/i.test(e.text || "")).map((e) => ({ e, r: evaluate({ ...e, project: p.id, provenance: "user_quote" }, { now: NOW }) }));
  const gateCounts = { accept: gateRows.filter((x) => x.r.decision === "ACCEPT").length, reject: gateRows.filter((x) => x.r.decision === "REJECT").length, isolate: gateRows.filter((x) => x.r.decision === "ISOLATE").length };
  const rejectedSessions = new Set(gateRows.filter((x) => x.r.decision !== "ACCEPT").map((x) => x.e.session));
  chk("quality-gate-mustReject", BAD[p.id].every((s) => rejectedSessions.has(s)) && gateCounts.accept > 0, JSON.stringify(gateCounts));

  // 3) distill from archived events (M/R1/H/R0)
  const d = distill(archived, { projectId: p.id, now: NOW, llmMode: "available" });
  const memOk = exp.memory.every((re) => d.memories.some((m) => re.test(m.text)));
  const ruleOk = exp.rules.every((re) => d.rules.some((r) => re.test(r.text)));
  const profOk = exp.profile.every((gid) => d.profiles.some((h) => h.groupKey === gid && h.status === "active"));
  const negativeOk = (!exp.noRules || d.rules.length === 0) && (!exp.noProfiles || d.profiles.length === 0);
  const distillRejectedSessions = new Set(d.rejected.map((r) => r.session));
  const allArtifactTexts = [...d.memories, ...d.rules, ...d.profiles].map((x) => x.text || x.rule || "");
  const noJunkInProducts = !/随机数据|big64|Artificial intelligence|\bTODO\b|lorem ipsum|测试数据/.test(allArtifactTexts.join("\n")) && !allArtifactTexts.some((t) => ["好的", "继续", "统一", "TODO"].includes(String(t).trim()));
  chk("distill-expected-layers", memOk && ruleOk && profOk && negativeOk && noJunkInProducts && BAD[p.id].every((s) => distillRejectedSessions.has(s)) && d.stats.raw === archived.length && d.stats.accepted + d.stats.rejected + d.stats.noise === d.stats.raw && d.stats.rejected === d.rejected.length, JSON.stringify({ memOk, ruleOk, profOk, noJunkInProducts, missingBad: BAD[p.id].filter((s) => !distillRejectedSessions.has(s)), stats: d.stats }));

  // 4) promote into memory layers + default project load
  registerProfiles(state, d.profiles, { now: NOW });
  const imp = importDistill(state, p.id, d, { now: NOW });
  const lp = loadProject(state, p.id);
  chk("promote-and-load-project", imp.ok && lp.ok && lp.memories.length >= exp.memory.length && lp.rules.length >= exp.rules.length && lp.strategies.length >= exp.minStrategies && lp.memories.every((m) => m.projectId === p.id) && lp.rules.every((r) => r.projectId === p.id) && lp.strategies.every((s) => s.projectId === p.id), JSON.stringify({ imp, memories: lp.memories.length, rules: lp.rules.length, strategies: lp.strategies.length }));

  // 5) round injection within 8000 budget + self-check
  const q = QUERIES[p.id];
  const round = assembleRound(state, p.id, { text: q });
  const sc = selfCheckInjection(round, state, p.id, { text: q });
  chk("inject-8000-selfcheck", round.ok && round.budget_report.used <= 8000 && round.budget_report.remaining >= 0 && round.blocks.R0.length === 5 && round.blocks.R1.length === lp.rules.length && sc.ok, JSON.stringify({ used: round.budget_report.used, remaining: round.budget_report.remaining, issues: sc.issues }));

  // 6) profile trigger (H) on scenario query
  const ph = matchProfiles(state, { text: q });
  const gotGroups = [...new Set(ph.map((h) => h.groupKey))].sort();
  const wantGroups = [...new Set([...(exp.profile || []), ...(exp.trigger || [])])].sort();
  const pHitOk = gotGroups.length === wantGroups.length && wantGroups.every((g) => gotGroups.includes(g)) && ph.every((h) => !!h.callSkill) && (p.id !== "proj_ops_release" || ph.some((h) => h.groupKey === "report-html-signature" && h.callSkill === "watermark-author"));
  chk("profile-trigger", pHitOk, JSON.stringify({ gotGroups, wantGroups, skills: ph.map((h) => h.callSkill) }));

  // 7) user correction + re-import no resurrection
  const target = lp.memories[0];
  const oldId = target.id;
  const corr = correctMemory(state, p.id, oldId, { text: target.text + "（E2 用户修订）", by: "user", at: NOW, messageId: "e2-" + p.id, session: "e2-corr" });
  const imp2 = importDistill(state, p.id, d, { now: NOW });
  const lp2 = loadProject(state, p.id);
  const oldOnlyGone = !lp2.memories.some((m) => m.id !== corr.new.id && normKey(m.text) === normKey(target.text));
  chk("memory-correction-no-resurrect", corr.ok && !!corr.new && corr.new.provenance === "user_explicit" && corr.new.supersedes === oldId && lp2.memories.some((m) => m.id === corr.new.id) && !lp2.memories.some((m) => m.id === oldId) && lp2.memories.length === lp.memories.length && oldOnlyGone && imp2.ok, JSON.stringify({ oldStatus: corr.old && corr.old.status, memBefore: lp.memories.length, memAfter: lp2.memories.length, oldOnlyGone }));

  // 8) TTL cleanup: old archive event removed, project memory untouched
  const memFile = join(dataDir, "memory", "v7-state.json");
  mkdirSync(join(dataDir, "memory"), { recursive: true });
  const beforeMem = lp2.memories.length;
  saveMemoryState(memFile, state);
  const oldEv = arch.append({ project: p.id, agent: "opencode", session: "e2-old-" + p.id, turn: 1, eventTs: "2026-11-01T00:00:00Z", ingestedAt: "2026-11-01T00:00:01Z", role: "user", text: "E2 旧归档事件用于TTL清理验证 " + p.id, source: "prod" });
  const beforeClean = arch.count();
  const cleaned = arch.cleanupExpired(NOW);
  const cutoffDay = new Date(NOW - 30 * 86400000).toISOString().slice(0, 10);
  const oldExisting = p.events.filter((e) => String(e.ingestedAt || "").slice(0, 10) < cutoffDay).length;
  const expectRemoved = oldExisting + 1;
  const reloaded = loadMemoryState(memFile);
  const afterCleanMem = reloaded ? (loadProject(reloaded, p.id).memories || []).length : -1;
  arch.close();
  chk("ttl-cleanup-keeps-M", !!oldEv.ok && cleaned.ok && cleaned.removed === expectRemoved && cleaned.kept === beforeClean - expectRemoved && !!reloaded && afterCleanMem === beforeMem, JSON.stringify({ removed: cleaned.removed, expectRemoved, kept: cleaned.kept, beforeMem, afterCleanMem }));

  projects.push({
    projectId: p.id, name: p.name, path: p.path,
    stages: {
      archive: { processed: p.events.length, written, duplicates },
      gate: gateCounts,
      distill: d.stats,
      promote: { memories: lp.memories.length, rules: lp.rules.length, strategies: lp.strategies.length, profilesRegistered: d.profiles.filter((h) => h.status === "active").length },
      inject: { used: round.budget_report.used, remaining: round.budget_report.remaining, blocks: Object.fromEntries(Object.entries(round.budget_report.blocks).map(([k, v]) => [k, { used: v.used, count: v.count }])), dropped: round.budget_report.dropped.length },
      profileHits: ph.map((h) => ({ groupKey: h.groupKey, skill: h.callSkill })),
      memoryLoad: { memories: lp.memories.length, rules: lp.rules.length, strategies: lp.strategies.length },
      correction: { oldStatus: corr.old && corr.old.status, newId: corr.new && corr.new.id, memoriesAfter: lp2.memories.length },
      ttl: { removed: cleaned.removed, kept: cleaned.kept, memoryBefore: beforeMem, memoryAfter: afterCleanMem },
    },
    checks, pass: checks.every((c) => c.ok),
  });
}

const globalChecks = [];
const gchk = (name, ok, detail = "") => globalChecks.push({ name, ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 220) } : {}) });
const fixtureJunk = fixture.projects.flatMap((p) => p.expected.mustReject || []).filter((v, i, a) => a.indexOf(v) === i).slice(0, 4);
const rep = buildGateReport({ now: NOW, junk: fixtureJunk });
gchk("gate-report-4-junk-rejected", fixtureJunk.length === 4 && rep.junk.total === 4 && rep.junk.rejected === 4 && rep.junk.accepted === 0, JSON.stringify(rep.junk.rows.map((r) => r.rule)));
gchk("gate-report-22-fragments-intercept", rep.fragments.total === 22 && rep.fragments.accepted === 0 && rep.fragments.rejected + rep.fragments.isolated === 22 && rep.fragments.byRule.D4 === 22, JSON.stringify(rep.fragments.byRule));
const roundEc = assembleRound(state, "proj_ecommerce", { text: QUERIES.proj_ecommerce });
const roundOps = assembleRound(state, "proj_ops_release", { text: QUERIES.proj_ops_release });
const ecT = new Set(roundEc.blocks.T.map((x) => x.id)); const ecM = new Set(roundEc.blocks.M.map((x) => x.text));
const p1 = assembleRound(state, "proj_data_analysis", { text: QUERIES.proj_data_analysis });
gchk("cross-project-isolation-M/T", roundEc.ok && p1.ok && roundOps.ok && ecT.size > 0 && roundOps.blocks.T.every((x) => !ecT.has(x.id)) && roundOps.blocks.M.every((x) => !ecM.has(x.text)) && roundOps.blocks.R1.length >= 1 && p1.blocks.R1.length === 0, JSON.stringify({ ecT: ecT.size, opsT: roundOps.blocks.T.length, opsM: roundOps.blocks.M.length }));
const bigRecall = Array.from({ length: 40 }, (_, i) => ({ id: "big-rec-" + i, text: "召回超限测试条目第" + i + "号" + "补充长文本".repeat(60) }));
const overRound = assembleRound(state, "proj_ops_release", { text: QUERIES.proj_ops_release }, { profile: "8000", recall: bigRecall });
const overDropped = overRound.budget_report.dropped;
const scOver = selfCheckInjection(overRound, state, "proj_ops_release", { text: QUERIES.proj_ops_release });
const opsRulesNow = loadProject(state, "proj_ops_release").rules.length;
gchk("budget-8000-overflow-drop", overRound.ok && overRound.budget_report.used <= 8000 && overRound.budget_report.remaining >= 0 && overDropped.length > 0 && overDropped[0].layer === "recall" && overDropped.every((d) => ["recall", "H", "T", "M"].includes(d.layer)) && overRound.blocks.R0.length === 5 && overRound.blocks.R1.length === opsRulesNow && scOver.ok, JSON.stringify({ used: overRound.budget_report.used, dropped: overDropped.length, firstLayer: overDropped[0] && overDropped[0].layer, issues: scOver.issues }));
const projectChecks = projects.reduce((a, p) => a + p.checks.length, 0);
const passed = projects.reduce((a, p) => a + p.checks.filter((c) => c.ok).length, 0) + globalChecks.filter((c) => c.ok).length;
const failed = projects.reduce((a, p) => a + p.checks.filter((c) => !c.ok).length, 0) + globalChecks.filter((c) => !c.ok).length;
const result = {
  schema: "alm.v7.e2-five-projects/1", generatedAt: new Date(NOW).toISOString(), fixture: "tests/fixtures/v7/five-projects.json", note: "作者测试目标：失败数=0 为期望，不作为用户硬指标",
  projects, globalChecks, summary: { projects: projects.length, projectChecks, globalChecks: globalChecks.length, totalChecks: projectChecks + globalChecks.length, passed, failed },
};
if (outArg) { const outFile = outArg.slice("--out=".length); writeFileSync(outFile, JSON.stringify(result, null, 2), "utf8"); console.log("WROTE " + outFile); }
for (const p of projects) { for (const c of p.checks) console.log((c.ok ? "PASS" : "FAIL") + "  [" + p.projectId + "] " + c.name + (c.ok ? "" : "  :: " + (c.detail || ""))); }
for (const c of globalChecks) console.log((c.ok ? "PASS" : "FAIL") + "  [global] " + c.name + (c.ok ? "" : "  :: " + (c.detail || "")));
console.log("V7 E2 FIVE PROJECTS " + (failed === 0 ? "OK" : "FAIL " + failed) + "  checks=" + result.summary.totalChecks + " passed=" + passed + " failed=" + failed);
process.exitCode = failed ? 1 : 0;
