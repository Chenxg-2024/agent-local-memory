import { readFileSync, existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distill } from "../engine/v7/distill.mjs";
import { createMemoryState, addProject, importDistill, registerProfiles, loadProject } from "../engine/v7/memory-layers.mjs";
import {
  BUDGET_PROFILES, DROP_ORDER, estimateTokens, assembleRound, selfCheckInjection, manualSaveMemory, manualSaveRule,
  manualDeleteMemory, DEFAULT_LLM_SETTINGS, saveLLMSettings, loadLLMSettings, publicLLMSettings, apiKeyMatches, llmDegradedCall, chargeSkillResult, maskApiKey,
} from "../engine/v7/budget-inject.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const NOW = Date.parse("2026-12-26T12:00:00Z");
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v7/five-projects.json", import.meta.url), "utf8"));
const tmpRoot = mkdtempSync(join(tmpdir(), "v7-budget-"));
const state = createMemoryState();
const distilled = {};
for (const p of fixture.projects) {
  addProject(state, { id: p.id, name: p.name, path: p.path, aliases: p.aliases, now: NOW });
  distilled[p.id] = distill(p.events, { projectId: p.id, now: NOW, llmMode: "available" });
  registerProfiles(state, distilled[p.id].profiles, { now: NOW });
  importDistill(state, p.id, distilled[p.id], { now: NOW });
}

// D1 budget profiles + assembly + report
const b8 = BUDGET_PROFILES["8000"], b6 = BUDGET_PROFILES["6000"];
check("D1 8000 transition blocks exact (2700/500/1600/500/600/1700/400)", b8.total === 8000 && b8.blocks.R0 === 2700 && b8.blocks.R1 === 500 && b8.blocks.M === 1600 && b8.blocks.T === 500 && b8.blocks.H === 600 && b8.blocks.recall === 1700 && b8.blocks.reserve === 400 && Object.values(b8.blocks).reduce((a, c) => a + c, 0) === 8000);
check("D1 6000 conditional blocks exact (1500/500/1500/400/500/1200/400)", b6.total === 6000 && b6.blocks.R0 === 1500 && b6.blocks.R1 === 500 && b6.blocks.M === 1500 && b6.blocks.T === 400 && b6.blocks.H === 500 && b6.blocks.recall === 1200 && b6.blocks.reserve === 400 && Object.values(b6.blocks).reduce((a, c) => a + c, 0) === 6000);
const opsQuery = { text: "发布前先备份并跑 change-gate，生成 HTML 报告" };
const round = assembleRound(state, "proj_ops_release", opsQuery);
check("D1 normal round fits 8000 with R0/R1/M/T/H blocks", round.ok && round.budget_report.total === 8000 && round.budget_report.used <= 8000 && round.budget_report.remaining >= 0 && round.blocks.R0.length >= 5 && round.blocks.R1.length >= 1 && round.blocks.M.length >= 1 && round.blocks.T.length >= 2 && round.blocks.H.length >= 1, JSON.stringify({ used: round.budget_report.used, counts: Object.fromEntries(Object.entries(round.blocks).map(([k, v]) => [k, v.length])) }));
check("D1 budget_report + injection_trace complete", ["total", "used", "remaining", "reserve", "blocks", "dropped", "warnings", "overBudget", "trace"].every((k) => k in round.budget_report) && Object.keys(round.budget_report.blocks).length === 7 && round.injection_trace.length >= 5 && round.injection_trace.every((t) => t.action === "keep" || t.action === "drop"));
check("D2 selfCheck passes on normal round", selfCheckInjection(round, state, "proj_ops_release", opsQuery).ok === true);

// D1 drop order: R0/R1 never dropped; overflow drops recall -> H -> T -> M
const tiny = { total: 130, blocks: { R0: 10, R1: 5, M: 10, T: 5, H: 5, recall: 20, reserve: 5 } };
const recall = [{ id: "rc1", text: "召回条目第一条用于预算丢弃顺序验证" }, { id: "rc2", text: "召回条目第二条用于预算丢弃顺序验证" }, { id: "rc3", text: "召回条目第三条用于预算丢弃顺序验证" }];
const overRound = assembleRound(state, "proj_ops_release", opsQuery, { profile: "8000", budget: tiny, recall });
const dropLayers = overRound.budget_report.dropped.map((d) => d.layer);
const firstNonRecall = dropLayers.findIndex((l) => l !== "recall");
check("D1 overflow keeps all R0/R1 (never dropped) and marks overBudget warnings", overRound.ok && overRound.blocks.R0.length === 5 && overRound.blocks.R1.length === loadProject(state, "proj_ops_release").rules.length && !dropLayers.includes("R0") && !dropLayers.includes("R1") && overRound.budget_report.overBudget === true && overRound.budget_report.warnings.some((w) => w.type === "R0-over-block-limit") && overRound.budget_report.warnings.some((w) => w.type === "total-over-budget"));
check("D1 drop order starts with recall (all) then H/T/M", dropLayers.filter((l) => l === "recall").length === 3 && firstNonRecall === 3 && dropLayers.slice(0, 3).join(",") === "recall,recall,recall" && dropLayers.every((l) => ["recall", "H", "T", "M"].includes(l)), JSON.stringify(dropLayers));
check("D1 remaining never negative after drops (clamped 0 + overBudget flag)", overRound.budget_report.remaining === 0 && overRound.budget_report.overBudget === true, JSON.stringify({ used: overRound.budget_report.used, total: overRound.budget_report.total }));
// skill result charged to recall then reserve, with single-call cap
const rpt = round.budget_report;
const skill1 = chargeSkillResult(rpt, "watermark-author", "长内容".repeat(2000), { maxSingleTokens: 120 });
const skill2 = chargeSkillResult(rpt, "watermark-author", "短内容".repeat(10), { maxSingleTokens: 120 });
check("D1 skill result capped per single call and charged to recall/reserve", skill1.capped === true && skill1.tokens === 120 && skill1.chargedRecall === 120 && skill1.chargedReserve === 0 && skill1.withinSingleLimit === false && skill2.tokens > 0 && rpt.skillCharges.length === 2 && rpt.blocks.recall.used >= 120);
check("P2 fix: selfCheck exempts legitimate budget drops", selfCheckInjection(overRound, state, "proj_ops_release", opsQuery).ok === true, JSON.stringify(selfCheckInjection(overRound, state, "proj_ops_release", opsQuery).issues));
const rpt2 = JSON.parse(JSON.stringify(assembleRound(state, "proj_ops_release", opsQuery).budget_report));
rpt2.blocks.recall.used = 1650; rpt2.blocks.reserve.used = 300;
const skillOver = chargeSkillResult(rpt2, "watermark-author", "超长内容".repeat(500), { maxSingleTokens: 400 });
check("P2 fix: skill charge updates reserve/used/remaining and rejects unchargeable overflow", skillOver.ok === false && skillOver.rejected === true && skillOver.chargedRecall === 50 && skillOver.chargedReserve === 100 && skillOver.uncharged === 250 && rpt2.blocks.reserve.used === 400 && rpt2.warnings.some((w) => w.type === "skill-uncharged") && rpt2.trace.some((t) => t.action === "skill-charge"), JSON.stringify(skillOver));

// D2 project chain round injection: chit-chat keeps M, project switch isolation, selfCheck negative
const chat = assembleRound(state, "proj_ops_release", { text: "今天天气怎么样" });
check("D2 chit-chat still injects project M + R1, no T/H hits", chat.ok && chat.blocks.M.length >= 1 && chat.blocks.R1.length >= 1 && chat.blocks.T.length === 0 && chat.blocks.H.length === 0 && selfCheckInjection(chat, state, "proj_ops_release", { text: "今天天气怎么样" }).ok === true);
const roundP1 = assembleRound(state, "proj_data_analysis", { text: "按项目口径做销售分析，输出 HTML 报告" });
const opsMTexts = round.blocks.M.map((x) => x.text);
const p1MTexts = roundP1.blocks.M.map((x) => x.text);
check("D2 project switch isolates M/R1 (no cross-project recall)", roundP1.ok && roundP1.blocks.M.length >= 1 && p1MTexts.every((t) => !opsMTexts.includes(t)) && roundP1.blocks.R1.length === 0 && round.blocks.R1.length >= 1);
const tampered = JSON.parse(JSON.stringify(round));
tampered.blocks.R1.pop();
const scBad = selfCheckInjection(tampered, state, "proj_ops_release", opsQuery);
const tamperedH = JSON.parse(JSON.stringify(round));
tamperedH.blocks.H = [];
const scBadH = selfCheckInjection(tamperedH, state, "proj_ops_release", opsQuery);
check("D2 selfCheck catches missing R1 and missing H hit", scBad.ok === false && scBad.issues.some((x) => x.startsWith("r1-missing:")) && scBadH.ok === false && scBadH.issues.some((x) => x.startsWith("h-hit-missing:")));
const tamperedR0 = JSON.parse(JSON.stringify(round));
tamperedR0.blocks.R0.shift();
const scBadR0 = selfCheckInjection(tamperedR0, state, "proj_ops_release", opsQuery);
check("D2 selfCheck catches missing R0", scBadR0.ok === false && scBadR0.issues.some((x) => x.startsWith("r0-missing:")));

// D3 user superpower: manual add/edit/delete allowed; low-value/conflict/over-budget only notice; delete confirm+backup
const lowSave = manualSaveMemory(state, "proj_ops_release", "好的");
check("D3 manual low-value memory saved with low-value notice", lowSave.ok && lowSave.saved === true && lowSave.warnings.includes("low-value-notice") && loadProject(state, "proj_ops_release").memories.some((m) => m.text === "好的"));
const conflictRule = manualSaveRule(state, "proj_ops_release", "发布前不要跑 change-gate 全量检查，这是发布规则。");
check("D3 manual conflicting R1 saved with manual-conflict notice only", conflictRule.ok === true && conflictRule.warnings.includes("manual-conflict-notice") && loadProject(state, "proj_ops_release").rules.some((r) => r.id === conflictRule.item.id && r.provenance === "manual"));
const overState = createMemoryState({ memoryHotQuota: 1 });
addProject(overState, { id: "proj_manual_over", name: "手动超限", path: "<local-path>", now: NOW });
const m1 = manualSaveMemory(overState, "proj_manual_over", "人工保存第一条项目记忆内容");
const m2 = manualSaveMemory(overState, "proj_manual_over", "人工保存第二条项目记忆内容");
check("D3 manual save over budget saves with notice (not blocked)", m1.ok && m2.ok && m2.saved === true && m2.warnings.includes("over-quota-notice") && loadProject(overState, "proj_manual_over").memories.length === 2);
const dupManual = manualSaveMemory(overState, "proj_manual_over", "人工保存第二条项目记忆内容。");
check("P2 fix: manual duplicate save reports duplicate and saved=false", dupManual.ok && dupManual.saved === false && dupManual.duplicate === true && dupManual.warnings.includes("duplicate-notice") && loadProject(overState, "proj_manual_over").memories.length === 2);
const delNoConfirm = manualDeleteMemory(state, "proj_ops_release", lowSave.item.id, { backupDir: join(tmpRoot, "del-backup") });
check("D3 delete requires confirm (anti-mistouch) and keeps memory", delNoConfirm.ok === false && delNoConfirm.needsConfirm === true && delNoConfirm.error === "delete-confirm-required" && loadProject(state, "proj_ops_release").memories.some((m) => m.id === lowSave.item.id));
const delConfirm = manualDeleteMemory(state, "proj_ops_release", lowSave.item.id, { confirm: true, backupDir: join(tmpRoot, "del-backup") });
const delBackup = delConfirm.ok && existsSync(delConfirm.backupPath) ? JSON.parse(readFileSync(delConfirm.backupPath, "utf8")) : null;
check("D3 confirmed delete writes backup + audit and removes memory", delConfirm.ok && delConfirm.tombstone === true && delBackup && delBackup.item.id === lowSave.item.id && !loadProject(state, "proj_ops_release").memories.some((m) => m.id === lowSave.item.id));

// D4 LLM params: default local-strata, provider/baseUrl/model configurable, apiKey encrypted/masked/not printed, degradation
const llmFile = join(tmpRoot, "llm.json");
const defaults = loadLLMSettings(llmFile);
check("D4 default provider local-strata", defaults.provider === DEFAULT_LLM_SETTINGS.provider && defaults.provider === "local-strata");
const noPass = saveLLMSettings(join(tmpRoot, "llm-missing.json"), { apiKey: "demo-key-12345" });
check("D4 fix: apiKey save requires explicit secret; short key mask hides all", noPass.ok === false && noPass.error === "llm-secret-required" && maskApiKey("abc") === "••••" && !existsSync(join(tmpRoot, "llm-missing.json")));
const plainKey = "sk-test-1234567890";
const saved = saveLLMSettings(llmFile, { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1234/v1", model: "strata-test", apiKey: plainKey }, { secret: "unit-secret" });
const disk = readFileSync(llmFile, "utf8");
check("D4 LLM params saved; apiKey encrypted on disk, masked in public view, never plaintext", saved.ok && saved.settings.provider === "openai-compatible" && saved.settings.baseUrl === "http://127.0.0.1:1234/v1" && saved.settings.model === "strata-test" && saved.settings.apiKeyMasked === "••••7890" && saved.settings.hasApiKey === true && !disk.includes(plainKey) && !JSON.stringify(saved).includes(plainKey) && apiKeyMatches(loadLLMSettings(llmFile), plainKey, "unit-secret") === true && apiKeyMatches(loadLLMSettings(llmFile), plainKey, "wrong-secret") === false);
const deg = llmDegradedCall(saved.settings, { mode: "unavailable" });
const degTimeout = llmDegradedCall(saved.settings, { mode: "timeout" });
const degRes = distill(fixture.projects.find((p) => p.id === "proj_dev_tool").events, { projectId: "proj_dev_tool", now: NOW, llmMode: "unavailable" });
const degProf = degRes.profiles.find((p) => p.groupKey === "code-test-first");
check("D4 LLM unavailable degrades profiles to candidate, rules still active, timeout matrix present", deg.ok === false && deg.degraded === true && deg.maxAutoPromote === "candidate-only" && degTimeout.degraded === true && !!degTimeout.detail && !!degProf && degProf.status === "candidate" && degRes.rules.some((r) => /change-gate/.test(r.text) && r.status === "active"));
console.log(fail === 0 ? "V7 BUDGET PERM OK" : "V7 BUDGET PERM FAIL " + fail);
process.exitCode = fail ? 1 : 0;
