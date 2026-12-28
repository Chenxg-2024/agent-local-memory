// v7 E4 atomic task test summary + F-E3-01 full-text re-verification (real messages from opencode.db fullText evidence).
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { repoRootOf } from "../engine/project-paths.mjs";
import { evaluate } from "../engine/v7/quality-gate.mjs";
import { distill, approveR0 } from "../engine/v7/distill.mjs";
import { createMemoryState, submitR0Candidate, approveR0Candidate, registerProfiles, importDistill, addProject, approveCandidate } from "../engine/v7/memory-layers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = repoRootOf(join(HERE, ".."));
const REVIEW_DIR = join(REPO, "docs", "reviews", "1.6.0-memory-redesign-v5");
const NOW = Date.parse("2026-12-26T12:00:00Z");
const normKey = (s) => String(s == null ? "" : s).replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
const outArg = process.argv.find((a) => a.startsWith("--out="));
const fulltext = JSON.parse(readFileSync(join(REVIEW_DIR, "v7-f-e3-01-real-messages-fulltext-20261226.json"), "utf8"));

// F-E3-01: strict re-verification on FULL text of the 10 real messages (verdict for 6 previously failed = should-have-artifact, distill rules extended)
const previouslyFailed = new Set(["S4-03", "S4-04", "S4-05", "S4-06", "S4-08", "S4-09"]);
const s4 = [];
for (const row of fulltext.rows) {
  const ev = { agent: "opencode", session: row.sessionId, turn: 1, eventTs: row.timeFromDb, ingestedAt: row.timeFromDb, role: "user", text: row.fullText, source: "prod" };
  const gate = evaluate({ ...ev, project: "proj_alm_sample", provenance: "user_quote" }, { now: NOW });
  const d = distill([ev], { projectId: "proj_alm_sample", now: NOW, llmMode: "available" });
  const produced = d.memories.length + d.rules.length + d.profiles.length + d.r0Candidates.length;
  const memNoise = d.memories.some((m) => m.status === "active" && (m.text.length > 200 || /[\n\r]/.test(m.text) || m.text.includes("【") || /[？?]/.test(m.text)));
  const activeRuleRaw = d.rules.some((r) => r.status === "active" && r.derivedFrom !== "direct-rule");
  const r0Long = d.r0Candidates.some((r) => r.text.length > 200);
  const pass = gate.decision === "ACCEPT" ? (d.rejected.length === 0 && produced >= 1 && d.stats.acceptedButNoArtifact === 0 && !memNoise && !activeRuleRaw && !r0Long) : (d.rejected.length === 1 && !!gate.rule && d.rejected[0].rule === gate.rule);
  s4.push({
    pointId: row.pointId, messageId: row.messageId, sessionId: row.sessionId, time: row.timeFromDb, fullTextLength: row.fullTextLength,
    verdict: previouslyFailed.has(row.pointId) ? "in-sample fit only (not generalization evidence): F-E3-01 fix re-verified; held-out report below" : "keep-accounted (in-sample)",
    decision: gate.decision, gateRule: gate.rule || "", produced, producedDetail: { memories: d.memories.length, rules: d.rules.length, profiles: d.profiles.length, r0Candidates: d.r0Candidates.length },
    productSamples: { rules: d.rules.map((r) => ({ text: r.text.slice(0, 120), status: r.status, derivedFrom: r.derivedFrom, length: r.text.length })), memories: d.memories.slice(0, 3).map((m) => ({ text: m.text.slice(0, 120), derivedFrom: m.derivedFrom || "", status: m.status })), profiles: d.profiles.map((p) => ({ groupKey: p.groupKey, status: p.status, rule: p.rule.slice(0, 120) })) },
    profileGroups: d.profiles.map((p) => p.groupKey), rejected: d.rejected.length, rejectedRule: d.rejected[0] ? d.rejected[0].rule : "", memNoise, activeRuleRaw, r0Long, pass,
  });
}
const s4Passed = s4.filter((x) => x.pass).length;

// P1-2: held-out 100 real historical user messages NOT used to design rules (deterministic sample from opencode.db; S4 10 excluded)
const holdout = JSON.parse(readFileSync(join(REVIEW_DIR, "v7-e4-holdout-100-20261226.json"), "utf8"));
const ho = { sampleSize: holdout.rows.length, sessions: holdout.sessionCount, gateAccepted: 0, gateRejected: 0, acceptedProduced: 0, acceptedProducedClean: 0, acceptedProducedNoActiveNoise: 0, producedNoise: 0, acceptedNoArtifact: 0, rejectedWithRule: 0, ruleActiveDirect: 0, ruleCandidate: 0, candidateJunk: 0, ruleActiveFromLongTextViolations: 0, ruleLongTextViolations: 0, memoryLongTextViolations: 0, memoryActiveNoise: 0, r0LongText: 0, examples: [] };
const CJ_QUESTION = /怎么|为啥|为什么|能不能|是不是|(?<!无论|不管|不论)(?:如何|是否)/;
const CJ_ONEOFF = /这轮|这次|本轮|初稿|解释清楚|重新设计|先解释|先送审|我同意后|你动工/;
const isJunkClause = (s) => { const c = String(s || ""); return c.length < 10 || c.length > 120 || CJ_QUESTION.test(c) || CJ_ONEOFF.test(c) || /^[，,；;、]|[，,；;、]$/.test(c) || /[，,；;、]\s*[，,；;、]/.test(c) || /^(没商量|必须如此)/.test(c) || /[：:]$/.test(c) || /^(这|那|还|也|才|就|此|它|其|而且|并且|但是|所以|因为)/.test(c); };
for (const row of holdout.rows) {
  const ev = { agent: "opencode", session: row.sessionId, turn: 1, eventTs: row.time, ingestedAt: row.time, role: "user", text: row.fullText, source: "prod" };
  const gate = evaluate({ ...ev, project: "proj_holdout", provenance: "user_quote" }, { now: NOW });
  const d = distill([ev], { projectId: "proj_holdout", now: NOW, llmMode: "available" });
  const produced = d.memories.length + d.rules.length + d.profiles.length + d.r0Candidates.length;
  let msgNoise = 0;
  for (const m of d.memories) { if (m.text.length > 200) ho.memoryLongTextViolations++; if (m.status === "active" && (/[\n\r]/.test(m.text) || m.text.includes("【") || /[？?]/.test(m.text) || m.text.length > 200)) { ho.memoryActiveNoise++; msgNoise++; } if (m.derivedFrom && /candidate|durable/.test(m.derivedFrom) && isJunkClause(m.text)) ho.candidateJunk++; }
  for (const r0c of d.r0Candidates) { if (r0c.text.length > 200) { ho.r0LongText++; msgNoise++; } if (isJunkClause(r0c.text)) ho.candidateJunk++; }
  for (const rr of d.rules) { if (rr.status === "active") { if (rr.derivedFrom === "direct-rule") ho.ruleActiveDirect++; else { ho.ruleActiveFromLongTextViolations++; msgNoise++; } } else { ho.ruleCandidate++; if (isJunkClause(rr.text)) ho.candidateJunk++; } if (rr.text.length > 120) ho.ruleLongTextViolations++; }
  if (gate.decision === "ACCEPT") { ho.gateAccepted++; if (produced >= 1) { ho.acceptedProduced++; if (msgNoise === 0) { ho.acceptedProducedClean++; ho.acceptedProducedNoActiveNoise++; } else ho.producedNoise++; } else ho.acceptedNoArtifact++; } else { ho.gateRejected++; if (d.rejected.length === 1 && gate.rule && gate.reasons.length > 0) ho.rejectedWithRule++; }
  if (ho.examples.length < 8 && produced >= 1 && msgNoise === 0) {
    let ex = null;
    if (d.rules[0]) ex = { type: "rule", status: d.rules[0].status, text: d.rules[0].text.slice(0, 100) };
    else if (d.profiles[0]) ex = { type: "profile", status: d.profiles[0].status, text: d.profiles[0].rule.slice(0, 100) };
    else if (d.memories[0]) ex = { type: "memory", status: d.memories[0].status, text: d.memories[0].text.slice(0, 100) };
    else if (d.r0Candidates[0]) ex = { type: "r0candidate", status: d.r0Candidates[0].status, text: d.r0Candidates[0].text.slice(0, 100) };
    if (ex) ho.examples.push({ messageId: row.messageId, ...ex });
  }
}
ho.producedRate = Number((ho.acceptedProducedClean / Math.max(1, ho.gateAccepted)).toFixed(3));
ho.rawProducedRate = Number((ho.acceptedProduced / Math.max(1, ho.gateAccepted)).toFixed(3));
ho.noArtifactRate = Number((ho.acceptedNoArtifact / Math.max(1, ho.gateAccepted)).toFixed(3));
ho.verdict = "held-out real messages not used to design rules: existence rate + false-positive check only; not generalization proof of accuracy";

// P2 closures: 5 noise messageId regressions, durable-clause candidate evidence, R0 long-quote approval guard
const noisePrefixes = ["msg_25e9fa0cf", "msg_28ac4bddd", "msg_29b7676f", "msg_2a23b627", "msg_25d7c192"];
const noiseChecks = noisePrefixes.map((pre) => {
  const row = holdout.rows.find((r) => r.messageId.startsWith(pre));
  if (!row) return { prefix: pre, found: false, pass: false };
  const ev = { agent: "opencode", session: row.sessionId, turn: 1, eventTs: row.time, ingestedAt: row.time, role: "user", text: row.fullText, source: "prod" };
  const d = distill([ev], { projectId: "proj_holdout", now: NOW, llmMode: "available" });
  const activeMemNoise = d.memories.some((m) => m.status === "active" && (/[\n\r]/.test(m.text) || m.text.includes("【") || /[？?]/.test(m.text) || m.text.length > 200));
  const activeRuleNoise = d.rules.some((r) => r.status === "active" && r.derivedFrom !== "direct-rule");
  const junk = [...d.rules.filter((r) => r.status !== "active").map((r) => r.text), ...d.memories.filter((m) => m.status !== "active").map((m) => m.text), ...d.r0Candidates.map((r) => r.text)].filter(isJunkClause).length;
  const producedN = d.memories.length + d.rules.length + d.profiles.length + d.r0Candidates.length;
  const pass = producedN === 0 && !activeMemNoise && !activeRuleNoise && d.r0Candidates.every((r) => r.text.length <= 200) && junk === 0;
  return { prefix: pre, found: true, messageId: row.messageId, fullTextLength: row.fullTextLength, produced: producedN, activeMemNoise, activeRuleNoise, candidateJunk: junk, pass };
});
const r0Row = holdout.rows.find((r) => r.messageId.startsWith("msg_25dd6138"));
let r0DanglingCheck = { found: !!r0Row, pass: false };
if (r0Row) {
  const d = distill([{ agent: "opencode", session: r0Row.sessionId, turn: 1, eventTs: r0Row.time, ingestedAt: r0Row.time, role: "user", text: r0Row.fullText, source: "prod" }], { projectId: "proj_holdout", now: NOW, llmMode: "available" });
  const memNoise = d.memories.some((m) => m.status === "active" && (/[\n\r]/.test(m.text) || m.text.includes("【") || /[？?]/.test(m.text) || m.text.length > 200));
  r0DanglingCheck = { found: true, messageId: r0Row.messageId, r0Candidates: d.r0Candidates.length, memNoise, pass: d.r0Candidates.length === 0 && !memNoise };
}
const durableEv = distill([{ agent: "opencode", session: "durable-check", turn: 1, eventTs: "2026-12-25T00:00:00Z", ingestedAt: "2026-12-25T00:00:00Z", role: "user", text: "抽 100 条历史会话，一一检验啊，别只测本会话。", source: "prod" }], { projectId: "proj_durable", now: NOW, llmMode: "available" });
const durableHits = durableEv.memories.filter((m) => m.derivedFrom === "durable-clause-candidate");
const durableEvidence = { pass: durableHits.length >= 1 && durableHits.every((m) => m.status === "candidate" && m.text.length <= 120), hits: durableHits.map((m) => ({ text: m.text, status: m.status, derivedFrom: m.derivedFrom })) };
const r0State = createMemoryState();
const longQ = "用户原话：".repeat(30);
const r0c = submitR0Candidate(r0State, "所有项目发布前都必须先跑全量检查并留证据", [{ quote: longQ }]);
const r0NoAck = approveR0Candidate(r0State, r0c.id, { by: "user", approve: true });
const r0Ack = approveR0Candidate(r0State, r0c.id, { by: "user", approve: true, ackFullQuote: true });
const r0QuoteGuard = { pass: r0c.ok && r0NoAck.ok === false && r0NoAck.error === "full-quote-review-required" && r0Ack.ok === true && r0State.r0.active.length === 1, noAckError: r0NoAck.error || "", quoteLength: longQ.length };
const r0dState = { r0Candidates: [{ id: "r0d1", text: "所有项目必须全量检查并留证据", evidenceRefs: [{ quote: "原话".repeat(80) }], status: "candidate" }] };
const r0dNoAck = approveR0(r0dState, "r0d1", { by: "user", approve: true });
const r0dAck = approveR0(r0dState, "r0d1", { by: "user", approve: true, ackFullQuote: true });
const r0DistillGuard = { pass: r0dNoAck.ok === false && r0dNoAck.error === "full-quote-review-required" && r0dAck.ok === true, noAckError: r0dNoAck.error || "" };

// A: B3 -> C1-C4 persistence channel: candidates from real S4 distill must be stored (not silently dropped) and only user can approve
const pState = createMemoryState();
addProject(pState, { id: "proj_alm_sample", name: "ALM S4", path: "<local-path>", now: NOW });
let persistChecked = 0, persistPassed = 0;
for (const row of fulltext.rows) {
  const ev = { agent: "opencode", session: row.sessionId, turn: 1, eventTs: row.timeFromDb, ingestedAt: row.timeFromDb, role: "user", text: row.fullText, source: "prod" };
  const d = distill([ev], { projectId: "proj_alm_sample", now: NOW, llmMode: "available" });
  const msgCandKeys = [...d.memories.filter((m) => m.status !== "active").map((m) => "M:" + normKey(m.text)), ...d.rules.filter((r) => r.status !== "active").map((r) => "R1:" + normKey(r.text)), ...d.profiles.filter((p) => p.status !== "active").map((p) => "H:" + (p.groupKey || ""))];
  if (msgCandKeys.length < 1) continue;
  const reg = registerProfiles(pState, d.profiles, { now: NOW });
  const imp = importDistill(pState, "proj_alm_sample", d, { now: NOW });
  const storedKeys = new Set([...pState.candidates.M.map((c) => "M:" + normKey(c.text)), ...pState.candidates.R1.map((c) => "R1:" + normKey(c.text)), ...pState.candidates.H.map((c) => "H:" + (c.groupKey || ""))]);
  persistChecked++;
  if (msgCandKeys.every((k) => storedKeys.has(k)) && imp.ok && reg.ok) persistPassed++;
}
const storedCounts = { M: pState.candidates.M.length, R1: pState.candidates.R1.length, H: pState.candidates.H.length };
const cLayer = pState.candidates.M[0] ? "M" : (pState.candidates.R1[0] ? "R1" : "H");
const cand0 = pState.candidates[cLayer][0];
const cAuto = cand0 ? approveCandidate(pState, cLayer, cand0.id, { by: "auto", approve: true }) : { ok: false, error: "none" };
const cUser = cand0 ? approveCandidate(pState, cLayer, cand0.id, { by: "user", approve: true }) : { ok: false, error: "none" };
const historyOk = pState.history.some((h) => h.action === "approve-candidate" && h.by === "user" && h.itemId === (cand0 && cand0.id));
const r1c = pState.candidates.R1[0];
let r1Approval = { pass: false, evidenceCount: -1 };
if (r1c) { const a = approveCandidate(pState, "R1", r1c.id, { by: "user", approve: true }); r1Approval = { pass: !!(a.ok && a.item && Array.isArray(a.item.evidenceRefs) && a.item.evidenceRefs.length >= 1), evidenceCount: a.item && a.item.evidenceRefs ? a.item.evidenceRefs.length : -1 }; }
let rejectAudit = { pass: false };
const rejLayer = pState.candidates.H[0] ? "H" : (pState.candidates.M[0] ? "M" : (pState.candidates.R1[0] ? "R1" : ""));
if (rejLayer) { const rjCand = pState.candidates[rejLayer][0]; const beforeLen = pState.history.length; const rj = approveCandidate(pState, rejLayer, rjCand.id, { by: "user", approve: false }); rejectAudit = { pass: rj.ok === true && rj.approved === false && pState.history.length > beforeLen && pState.history[pState.history.length - 1].action === "reject-candidate" && pState.history[pState.history.length - 1].layer === rejLayer }; }
const persistence = { checked: persistChecked, passed: persistPassed, storedCandidates: storedCounts, layer: cLayer, approvalByAuto: cAuto.ok === false, approvalByAutoErr: cAuto.error || "", approvalByUser: cUser.ok === true, historyOk, r1Approval, rejectAudit, pass: persistChecked > 0 && persistPassed === persistChecked && storedCounts.M + storedCounts.R1 + storedCounts.H > 0 && cAuto.ok === false && cAuto.error === "manual-approval-required" && cUser.ok === true && historyOk && r1Approval.pass && rejectAudit.pass };

// E4 suite run
const SUITES = [
  { id: "quality-gate", file: "v7-quality-gate.mjs", expect: "V7 QUALITY GATE OK" },
  { id: "identity", file: "v7-identity.mjs", expect: "V7 IDENTITY OK" },
  { id: "archive", file: "v7-archive.mjs", expect: "V7 ARCHIVE OK" },
  { id: "distill-patrol", file: "v7-distill-patrol.mjs", expect: "V7 DISTILL PATROL OK" },
  { id: "memory-layers", file: "v7-memory-layers.mjs", expect: "V7 MEMORY LAYERS OK" },
  { id: "budget-perm", file: "v7-budget-perm.mjs", expect: "V7 BUDGET PERM OK" },
  { id: "e2-five-projects", file: "v7-five-projects-e2e.mjs", expect: "V7 E2 FIVE PROJECTS OK" },
  { id: "e3-hundred-checkpoints", file: "v7-hundred-checkpoints.mjs", expect: "manifestOk=true" },
  { id: "cli-v7", file: "v7-cli.mjs", expect: "V7 CLI OK" },
  { id: "gui-v7", file: "v7-gui.mjs", expect: "V7 GUI OK" },
  { id: "legacy-bridge", file: "v7-legacy-bridge.mjs", expect: "V7 LEGACY BRIDGE OK" },
];
const suites = [];
for (const s of SUITES) {
  const r = spawnSync(process.execPath, [join(HERE, s.file)], { cwd: HERE, encoding: "utf8", timeout: 90000 });
  const out = String(r.stdout || "") + "\n" + String(r.stderr || "");
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lastLine = lines.length ? lines[lines.length - 1] : "";
  const pass = r.status === 0 && out.includes(s.expect);
  suites.push({ id: s.id, file: s.file, status: r.status, expect: s.expect, lastLine: lastLine.slice(0, 240), pass });
}

// atomic task manifest (GLM initial review evidence)
const TASKS = [
  ["A1", "项目身份", "done-glp-pass1", "tests/v7-identity.mjs", "task-my3cqlwe-1saz4m"],
  ["A2", "原始归档写入", "done-glp-pass1", "tests/v7-archive.mjs", "task-my3cqlwe-1saz4m"],
  ["A3", "漏记补偿与恢复", "done-glp-pass1", "tests/v7-archive.mjs", "task-my3cqlwe-1saz4m"],
  ["A4", "TTL/备份/清理", "done-glp-pass1", "tests/v7-archive.mjs", "task-my3cqlwe-1saz4m"],
  ["A5", "旧数据迁移映射", "done-glp-pass1", "tests/v7-identity.mjs", "task-my3cqlwe-1saz4m"],
  ["B1", "硬规则 D1-D12", "done-glp-pass1", "tests/v7-quality-gate.mjs", "task-my3bqzjx-lurjoo"],
  ["B2", "置信度与去重", "done-glp-pass1", "tests/v7-quality-gate.mjs", "task-my3bqzjx-lurjoo"],
  ["B3", "蒸馏治理", "done-glp-pass1", "tests/v7-distill-patrol.mjs", "task-my3deq92-kp5ljn"],
  ["B4", "质量门回归报告", "done-glp-pass1", "tests/v7-distill-patrol.mjs", "task-my3deq92-kp5ljn"],
  ["B5", "巡检纠错", "done-glp-pass1", "tests/v7-distill-patrol.mjs", "task-my3deq92-kp5ljn"],
  ["C1", "项目记忆 M", "done-glp-pass1", "tests/v7-memory-layers.mjs", "task-my3dyz7o-za954c"],
  ["C2", "用户画像 H", "done-glp-pass1", "tests/v7-memory-layers.mjs", "task-my3dyz7o-za954c"],
  ["C3", "场景策略 T", "done-glp-pass1", "tests/v7-memory-layers.mjs", "task-my3dyz7o-za954c"],
  ["C4", "铁律 R0/R1", "done-glp-pass1", "tests/v7-memory-layers.mjs", "task-my3dyz7o-za954c"],
  ["D1", "预算路由", "done-glp-pass1", "tests/v7-budget-perm.mjs", "task-my3edvfs-s33c9l"],
  ["D2", "项目链与每轮注入", "done-glp-pass1", "tests/v7-budget-perm.mjs", "task-my3edvfs-s33c9l"],
  ["D3", "用户超级权限", "done-glp-pass1", "tests/v7-budget-perm.mjs", "task-my3edvfs-s33c9l"],
  ["D4", "LLM 参数与降级", "done-glp-pass1", "tests/v7-budget-perm.mjs", "task-my3edvfs-s33c9l"],
  ["E1", "五项目 fixture", "done-glp-pass1", "tests/fixtures/v7/five-projects.json", "task-my3epnhl-vzv6zi"],
  ["E2", "五项目端到端模拟", "done-glp-pass1", "tests/v7-five-projects-e2e.mjs", "task-my3epnhl-vzv6zi"],
  ["E3", "100 检验点模拟装置", "done-glp-pass1 (snippet rerun 99/100 after F-E3-01 rule fix; 1 left due truncated snippet; fulltext reverified in E4)", "tests/v7-hundred-checkpoints.mjs", "task-my3f60ma-t70z7u"],
  ["E4", "原子任务测试汇总 + F-E3-01 全文复验 + 留出100 + F3/P2前置关闭", "done-glp-pass3 (R3 task-my3fnf15-3jha3o; R4-R6 P2 closure)", "tests/v7-e4-atomic-summary.mjs", "task-my3g543f-9i7ju1"],
  ["F1", "CLI 新命令/参数 + 候选队列消费/上限", "done-glp-pass3", "tests/v7-cli.mjs", "task-my3gljpm-mf4gx5"],
  ["F2", "GUI 后端/前端（v7 控制台 + 项目双击过滤 + 候选审批 + 参数掩码）", "done-glp-pass2", "tests/v7-gui.mjs", "task-my3gvvdr-g65fuw"],
  ["F3", "旧引擎单链桥接（灰度/旧只读/回滚/capture 接线/policy·habits·autodistill·hook·local-memory 适配）", "done-glp-pass3", "tests/v7-legacy-bridge.mjs", "task-my3h9y6a-na4o9p"],
  ["F4", "文档/蓝图/台账/Spec Kit 同步", "done-glp-pass1", "docs/reviews/1.6.0-memory-redesign-v5/v7-implementation-summary-20261226.md", "task-my3hh5yi-syq3na"],
  ["F5", "全量回归+change-gate+打包/安装/一致性", "done-glp-pass1", "docs/reviews/1.6.0-memory-redesign-v5/v7-f5-release-evidence-20261226.md", "task-my3jf89q-swm79o"],
  ["F6", "整体复核 + GLM 模拟运行评审", "done-glp-pass1", "output/v7-f6-final-review-packet-20261226.md", "task-my3k0fmg-em6nou"],
];
const tasks = TASKS.map(([id, name, status, evidence, glm]) => ({ id, name, status, evidence, glm }));
const suitesPassed = suites.filter((s) => s.pass).length;
const tasksDone = tasks.filter((t) => t.status.startsWith("done")).length;
const tasksPending = tasks.filter((t) => t.status === "pending").length;
const allCoreOk = suitesPassed === suites.length && s4Passed === s4.length && ho.ruleActiveFromLongTextViolations === 0 && ho.ruleLongTextViolations === 0 && ho.memoryLongTextViolations === 0 && ho.memoryActiveNoise === 0 && ho.r0LongText === 0 && ho.candidateJunk === 0 && noiseChecks.every((x) => x.pass) && durableEvidence.pass && r0QuoteGuard.pass && r0DistillGuard.pass && r0DanglingCheck.pass && persistence.pass;
const result = {
  schema: "alm.v7.e4-atomic-summary/1", generatedAt: new Date().toISOString(), run: { node: process.version, argv: process.argv.slice(2) },
  suites, s4Fulltext: { source: "v7-f-e3-01-real-messages-fulltext-20261226.json", rulesDesignedFrom: "rules were extended from these 10 messages => in-sample fit only, NOT generalization evidence", passed: s4Passed, total: s4.length, points: s4 },
  heldOut: ho,
  noiseChecks, durableEvidence, r0QuoteGuard, r0DistillGuard, r0DanglingCheck, persistence,
  taskManifest: tasks,
  summary: { suites: suites.length, suitesPassed, s4Passed, s4Total: s4.length, heldOut: { sampleSize: ho.sampleSize, sessions: ho.sessions, gateAccepted: ho.gateAccepted, gateRejected: ho.gateRejected, acceptedProduced: ho.acceptedProduced, acceptedProducedClean: ho.acceptedProducedClean, producedNoise: ho.producedNoise, acceptedNoArtifact: ho.acceptedNoArtifact, producedRate: ho.producedRate, rawProducedRate: ho.rawProducedRate, noArtifactRate: ho.noArtifactRate, ruleActiveFromLongTextViolations: ho.ruleActiveFromLongTextViolations, ruleLongTextViolations: ho.ruleLongTextViolations, memoryLongTextViolations: ho.memoryLongTextViolations, memoryActiveNoise: ho.memoryActiveNoise, r0LongText: ho.r0LongText, candidateJunk: ho.candidateJunk, noiseChecksPass: noiseChecks.filter((x) => x.pass).length, noiseChecksTotal: noiseChecks.length, durablePass: durableEvidence.pass, r0QuoteGuardPass: r0QuoteGuard.pass, r0DistillGuardPass: r0DistillGuard.pass, r0DanglingPass: r0DanglingCheck.pass, persistencePass: persistence.pass, persistenceChecked: persistence.checked, persistenceStored: persistence.storedCandidates }, tasksTotal: tasks.length, tasksDone, tasksPending, allCoreOk, overallDone: tasksPending === 0 },
};
if (outArg) { const outFile = outArg.slice("--out=".length); writeFileSync(outFile, JSON.stringify(result, null, 2), "utf8"); console.log("WROTE " + outFile); }
for (const s of suites) console.log((s.pass ? "PASS" : "FAIL") + "  suite " + s.id + "  :: " + s.lastLine);
for (const p of s4) console.log((p.pass ? "PASS" : "FAIL") + "  S4-ft " + p.pointId + "  :: " + p.verdict + " decision=" + p.decision + " produced=" + p.produced + " groups=" + p.profileGroups.join(","));
console.log("V7 E4 HELDOUT sample=" + ho.sampleSize + " sessions=" + ho.sessions + " gateAccepted=" + ho.gateAccepted + " gateRejected=" + ho.gateRejected + " acceptedProducedClean=" + ho.acceptedProducedClean + " producedNoise=" + ho.producedNoise + " acceptedNoArtifact=" + ho.acceptedNoArtifact + " producedRate=" + ho.producedRate + " memoryLongTextViolations=" + ho.memoryLongTextViolations + " memoryActiveNoise=" + ho.memoryActiveNoise + " r0LongText=" + ho.r0LongText + " ruleActiveFromLongTextViolations=" + ho.ruleActiveFromLongTextViolations + " ruleLongTextViolations=" + ho.ruleLongTextViolations + " (held-out: not generalization proof)");
console.log("V7 E4 P2-CLOSURE candidateJunk=" + ho.candidateJunk + " noiseChecks=" + noiseChecks.filter((x) => x.pass).length + "/" + noiseChecks.length + " durablePass=" + durableEvidence.pass + " r0QuoteGuardPass=" + r0QuoteGuard.pass);
console.log("V7 E4 F3-GATE r0DistillGuard=" + r0DistillGuard.pass + " r0Dangling=" + r0DanglingCheck.pass + " persistence=" + persistence.pass + " candidatesChecked=" + persistence.checked + "/" + persistence.passed + " stored=" + JSON.stringify(persistence.storedCandidates) + " approveLayer=" + persistence.layer + " autoErr=" + persistence.approvalByAutoErr + " userOk=" + persistence.approvalByUser + " historyOk=" + persistence.historyOk + " r1Evidence=" + persistence.r1Approval.evidenceCount + " rejectAudit=" + persistence.rejectAudit.pass);
console.log("V7 E4 ATOMIC SUMMARY " + (allCoreOk ? "CORE-OK" : "CORE-FAIL") + " suites=" + suitesPassed + "/" + suites.length + " s4Fulltext=" + s4Passed + "/" + s4.length + " tasksDone=" + tasksDone + "/" + tasks.length + " pending=" + tasksPending + " overallDone=" + (tasksPending === 0));
process.exitCode = allCoreOk ? 0 : 1;
