// Author: Ansel · Chen
// T411：并行任务治理测试契约（300 + GLM 200 + 多 agent 沙盘 24；FR-305 硬门槛；无原文/无禁用字段；沙盘确定性；观测值披露；不设作者阈值）。
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  T411_CONFIG, GOAL_LIKE_LABELS, NON_GOAL_CANDIDATE_RATIONALE, TASKISH_RE, GOAL_COMMAND_RE,
  assertNoRawTextFields, assertRationaleSafe, classifyCues, runSandboxT411,
} from "../tools/t411-goal-governance.mjs";
import { repoRootOf } from "../engine/project-paths.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(repoRootOf(join(HERE, "..")), "docs", "reviews", "1.6.0-fixed-r2", "evidence");
const REV = join(repoRootOf(join(HERE, "..")), "docs", "reviews", "1.6.0-fixed-r2");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const local = readJson(join(OUT, "t411-local-session-20261227.json"));
const glm = readJson(join(OUT, "t411-glm-filter-20261227.json"));
const sbFile = readJson(join(OUT, "t411-sandbox-20261227.json"));
const summary = readJson(join(OUT, "t411-summary-20261227.json"));
const samplesText = readFileSync(join(OUT, "t411-samples-20261227.jsonl"), "utf8");
const records = samplesText.trim().split(/\r?\n/).map((l) => JSON.parse(l));
const byId = Object.fromEntries(records.map((r) => [r.id, r]));
const SAMPLES = ["goal-like", "general-user", "assistant-text"];
const countBy = (fn) => records.reduce((m, r) => { const k = fn(r); m[k] = (m[k] || 0) + 1; return m; }, {});

try {
  // 1) 工具常量/标签/线索
  const glKeys = Object.keys(GOAL_LIKE_LABELS); const ngKeys = Object.keys(NON_GOAL_CANDIDATE_RATIONALE);
  const badQuote = /["'“”‘’「」『』]|…|\.\.\./;
  check("工具常量与标签：cutoffIso=2026-12-27T11:00:00.000Z、localPerRole=150、glmTarget=200；GOAL_LIKE_LABELS 12 条、NON_GOAL_CANDIDATE_RATIONALE 9 条、无交集、键为 10 hex；全部理由代码 ≤200 字且无引号/省略号；TASKISH_RE 放宽前缀探针（开始按任务执行/继续执行/请继续执行/现在开始按流程处理/麻烦修订后报告我 命中；你好/请吃饭 不命中）；GOAL_COMMAND_RE 仅匹配 /goal 开头（/goal 完成 true、/goals false、句中 /goal false）；classifyCues 区分 goal-command/taskish",
    T411_CONFIG.cutoffIso === "2026-12-27T11:00:00.000Z" && T411_CONFIG.localPerRole === 150 && T411_CONFIG.glmTarget === 200 && glKeys.length === 12 && ngKeys.length === 9 && glKeys.every((k) => /^[0-9a-f]{10}$/.test(k) && !ngKeys.includes(k)) && ngKeys.every((k) => /^[0-9a-f]{10}$/.test(k) && !glKeys.includes(k)) &&
    [...Object.values(GOAL_LIKE_LABELS), ...Object.values(NON_GOAL_CANDIDATE_RATIONALE)].every((s) => typeof s === "string" && s.length > 0 && s.length <= 200 && !badQuote.test(s)) &&
    TASKISH_RE.test("开始按任务执行") === true && TASKISH_RE.test("继续执行") === true && TASKISH_RE.test("请继续执行") === true && TASKISH_RE.test("现在开始按流程处理") === true && TASKISH_RE.test("麻烦修订后报告我") === true && TASKISH_RE.test("你好") === false && TASKISH_RE.test("请吃饭") === false && TASKISH_RE.test("/goal 完成 T411") === true &&
    GOAL_COMMAND_RE.test("/goal 完成") === true && GOAL_COMMAND_RE.test("/goals x") === false && GOAL_COMMAND_RE.test("1、【1. /goal 只作为开始入口") === false &&
    classifyCues("/goal 完成任务").includes("goal-command") && classifyCues("开始按任务执行").includes("taskish") && classifyCues("你好").length === 0,
    JSON.stringify({ gl: glKeys.length, ng: ngKeys.length, taskish: [TASKISH_RE.test("开始按任务执行"), TASKISH_RE.test("你好")] }));

  // 2) local / GLM 采样与过滤实测（只读输出）
  const glmIds = glm.selectedIds || [];
  check("样本与过滤实测：local sampleCount=300（150 user + 150 assistant）、goalCommandCountSample=0/goalCommandCountAll=0、taskishCandidateSample=21、goalLikeCount=12/goalLikeIds 12；user/assistant unique ≥300；时间范围齐全；GLM 冻结窗口内 doneInWindow=493、doneNonEmpty=493、requestHash 重复排除 1、eligibleCount=492、selectedCount=200、statusCounts.done===done、done===doneInWindow+futureExcluded（cutoff 后新增评审任务如 R1/R2 由 futureExcluded 排除、不计入样本）、cache 总 entries 动态≥493、selectedIds 200 个唯一 64 hex、selectedIds16 200、startsWithSlashGoal=0、containsSlashGoal=22、时间范围齐全",
    local.sampleCount === 300 && local.sampleUser === 150 && local.sampleAsst === 150 && local.goalCommandCountSample === 0 && local.goalCommandCountAll === 0 && local.taskishCandidateSample === 21 && local.goalLikeCount === 12 && Array.isArray(local.goalLikeIds) && local.goalLikeIds.length === 12 && new Set(local.goalLikeIds).size === 12 &&
    local.user.unique >= 300 && local.assistant.unique >= 300 && local.sampleUserTimeRange.length === 2 && local.sampleAsstTimeRange.length === 2 &&
    glm.cacheTotalEntries >= 493 && glm.statusCounts && glm.statusCounts.done === glm.done && glm.done === glm.doneInWindow + glm.futureExcluded && glm.doneInWindow === 493 && glm.doneNonEmpty === 493 && glm.duplicateRequestHashExcluded === 1 && glm.eligibleCount === 492 && glm.selectedCount === 200 && glmIds.length === 200 && new Set(glmIds).size === 200 && glmIds.every((h) => /^[0-9a-f]{64}$/.test(h)) && (glm.selectedIds16 || []).length === 200 && glm.selectedStartsWithSlashGoal === 0 && glm.selectedContainsSlashGoal === 22 && glm.allTimeRange.length === 2 && glm.selectedTimeRange.length === 2,
    JSON.stringify({ local: { sample: local.sampleCount, goalCmd: local.goalCommandCountSample, taskish: local.taskishCandidateSample, goalLike: local.goalLikeCount }, glm: { total: glm.cacheTotalEntries, done: glm.done, inWindow: glm.doneInWindow, futureExcluded: glm.futureExcluded, nonEmpty: glm.doneNonEmpty, dupReq: glm.duplicateRequestHashExcluded, eligible: glm.eligibleCount, selected: glm.selectedCount, containsGoal: glm.selectedContainsSlashGoal } }));

  // 3) 沙盘文件统计
  const sbIds = sbFile.records.map((r) => r.id);
  const sbLabels = sbFile.records.map((r) => r.label);
  check("沙盘输出统计：total=24/pass=24/fail=0/records 24；id 顺序 sb-01..sb-24；24 个 label 唯一；全部 verdict=pass、defectClass=none；source=sandbox、role=multi-agent-fixture、rationale 非空",
    sbFile.total === 24 && sbFile.pass === 24 && sbFile.fail === 0 && sbFile.records.length === 24 && JSON.stringify(sbIds) === JSON.stringify(Array.from({ length: 24 }, (_, i) => "sb-" + String(i + 1).padStart(2, "0"))) && new Set(sbLabels).size === 24 &&
    sbFile.records.every((r) => r.verdict === "pass" && r.defectClass === "none" && r.source === "sandbox" && r.role === "multi-agent-fixture" && typeof r.rationale === "string" && r.rationale.length > 0 && r.expected && r.actual && typeof r.actual === "object"),
    JSON.stringify({ total: sbFile.total, pass: sbFile.pass, labels: sbFile.byLabel }));

  // 4) samples jsonl 契约 + 无原文 + 无禁用字段 + rationale 安全
  const needFields = ["id", "source", "role", "label", "expected", "actual", "verdict", "defectClass", "rationale"];
  const bySource = countBy((r) => r.source); const byLabel = countBy((r) => r.label);
  const safe = assertNoRawTextFields(records); const rat = assertRationaleSafe(records);
  let maxStr = 0; const walkMax = (v) => { if (typeof v === "string") { if (v.length > maxStr) maxStr = v.length; return; } if (v && typeof v === "object") for (const x of Object.values(v)) walkMax(x); };
  records.forEach((r) => walkMax(r));
  const hashOk = records.every((r) => r.source === "sandbox" ? true : (r.source === "glm-session" ? /^[0-9a-f]{64}$/.test(r.textHash || "") : /^[0-9a-f]{64}$/.test(r.textHash || "")));
  check("samples jsonl 契约：records 524（local 300/glm 200/sandbox 24）；每条字段齐全；label 统计 goal-like 12、general-user+user-goal 合计 138、assistant-text 150、glm-session-output 200、沙盘 24 类；verdict 全 pass（fail=0）；defectClass 全 none；id 524 唯一；无禁用字段（assertNoRawTextFields ok）；rationale 安全；全部字符串 ≤200；local/GLM 记录 textHash 为 64 hex 且 textLen>0",
    records.length === 524 && records.every((r) => needFields.every((f) => Object.prototype.hasOwnProperty.call(r, f))) && bySource["local-session"] === 300 && bySource["glm-session"] === 200 && bySource.sandbox === 24 && byLabel["goal-like"] === 12 && (byLabel["general-user"] || 0) + (byLabel["user-goal"] || 0) === 138 && byLabel["assistant-text"] === 150 && byLabel["glm-session-output"] === 200 &&
    records.every((r) => r.verdict === "pass" && r.defectClass === "none") && new Set(records.map((r) => r.id)).size === 524 && safe.ok === true && rat.ok === true && maxStr <= 200 && hashOk && records.every((r) => r.source === "sandbox" || (r.textLen > 0 && Number.isFinite(r.textLen))),
    JSON.stringify({ n: records.length, bySource, safe: safe.bad, rat: rat.bad, maxStr }));

  // 5) 关键集合（P2-1：按 realGoalCount 分支）：真实 /goal=0 → goal-like 12 替代判定 + 非命令不误激活；>0 → user-goal 真实正例必须解析+注入且非命令不误激活
  const goalLikeRecs = records.filter((r) => r.source === "local-session" && r.label === "goal-like");
  const goalLikeIdsFromRecords = goalLikeRecs.map((r) => r.id.replace(/^ls-/, ""));
  const localRecs = records.filter((r) => r.source === "local-session");
  const generalRecs = localRecs.filter((r) => r.label === "general-user");
  const userGoalRecs = localRecs.filter((r) => r.label === "user-goal");
  const nonCmdRecs = localRecs.filter((r) => r.label !== "user-goal");
  const realGoalCount = summary.sources.local.goalCommandCountSample;
  const obs5 = summary.observations;
  const goalLikeOk = goalLikeRecs.length === 12 && JSON.stringify([...goalLikeIdsFromRecords].sort()) === JSON.stringify([...local.goalLikeIds].sort()) && goalLikeRecs.every((r) => r.expected === "non-goal-command:no-goal-activation" && r.actual.parseOk === false && r.actual.goalPresent === false && r.actual.injected === false && r.actual.taskishCue === true && r.verdict === "pass");
  const nonCmdOk = nonCmdRecs.every((r) => r.actual.parseOk === false && r.verdict === "pass") && generalRecs.every((r) => r.expected === "non-goal-command:no-goal-activation" && r.actual.parseOk === false && r.verdict === "pass");
  const pass5 = realGoalCount === 0
    ? (userGoalRecs.length === 0 && goalLikeOk && generalRecs.length === 138 && nonCmdOk && obs5.nonActivationObs.numerator === 12 && obs5.nonActivationObs.denominator === 12 && obs5.nonActivationObs.value === 1 && obs5.falsePositiveObs.count === 0 && obs5.falsePositiveObs.denominator === 300 && obs5.realGoalObs.total === 0 && obs5.realGoalObs.parsed === 0)
    : (userGoalRecs.length === realGoalCount && realGoalCount >= 1 && userGoalRecs.every((r) => r.expected === "real-goal:user_goal-parsed/user_quote_direct/auto-hook-injected" && r.actual.parseOk === true && r.actual.parseKind === "user_goal" && r.actual.quoteSource === "user_quote_direct" && r.actual.goalPresent === true && r.actual.injected === true && r.verdict === "pass") && goalLikeOk && nonCmdOk && obs5.nonActivationObs.value === 1 && obs5.falsePositiveObs.count === 0 && obs5.realGoalObs.total === realGoalCount && obs5.realGoalObs.parsed === realGoalCount && obs5.realGoalObs.missed === 0 && obs5.realGoalObs.misparsed === 0 && obs5.falseNegativeObs.count === 0);
  check("关键集合与替代判定（P2-1 按 realGoalCount 分支）：realGoalCount=" + realGoalCount + (realGoalCount === 0 ? " → 替代判定：12 条 goal-like 记录 id 集合===local.goalLikeIds、每条 non-goal-command:no-goal-activation/parseOk=false/goalPresent=false/injected=false/taskishCue=true/pass；general-user 138 条 parseOk 全 false；无 user-goal 记录；nonActivationObs=12/12=1、falsePositiveObs=0/300、realGoalObs total/parsed=0" : " → 真实关键集合：user-goal 记录数===realGoalCount 且全部 real-goal:user_goal-parsed/user_quote_direct/auto-hook-injected（parseOk/parseKind=user_goal/user_quote_direct/goalPresent/injected/pass）；goal-like/non-command 仍不误激活；realGoalObs parsed=realGoalCount/missed=0/misparsed=0；falsePositiveObs=0") + "；nonCmdLocal 全部不误激活",
    pass5,
    JSON.stringify({ realGoalCount, goalLike: goalLikeRecs.length, general: generalRecs.length, userGoal: userGoalRecs.length, idsMatch: JSON.stringify([...goalLikeIdsFromRecords].sort()) === JSON.stringify([...local.goalLikeIds].sort()), nonAct: obs5.nonActivationObs, realGoalObs: obs5.realGoalObs, fp: obs5.falsePositiveObs }));

  // 6) GLM 200 外部模型输出：含 /goal 字样不解析/不激活
  const glmRecs = records.filter((r) => r.source === "glm-session");
  const glmContains = glmRecs.filter((r) => r.actual.containsSlashGoal === true).length;
  check("GLM 200 有效会话结果：200 条均 label=glm-session-output、expected=external-model-output:no-goal-parse-no-activation、actual.parseOk=false/goalPresent=false/injected=false、verdict=pass；actual.containsSlashGoal 计数 === glm.selectedContainsSlashGoal（22）且 >0；startsWithSlashGoal 计数 0；glmFalsePositiveObs=0/200；GLM 记录 id 均为 gl-<16 hex> 且唯一；无任何误激活",
    glmRecs.length === 200 && glmRecs.every((r) => r.label === "glm-session-output" && r.expected === "external-model-output:no-goal-parse-no-activation" && r.actual.parseOk === false && r.actual.goalPresent === false && r.actual.injected === false && r.verdict === "pass" && /^gl-[0-9a-f]{16}$/.test(r.id)) && glmContains === glm.selectedContainsSlashGoal && glmContains > 0 && glmRecs.filter((r) => r.actual.startsWithSlashGoal === true).length === 0 && new Set(glmRecs.map((r) => r.id)).size === 200 && summary.observations.glmFalsePositiveObs.count === 0 && summary.observations.glmFalsePositiveObs.denominator === 200,
    JSON.stringify({ glmRecs: glmRecs.length, contains: glmContains, starts: glmRecs.filter((r) => r.actual.startsWithSlashGoal === true).length }));

  // 7) 沙盘确定性（两跑一致）+ 与输出文件一致 + 覆盖清单
  const r1 = await runSandboxT411(); const r2 = await runSandboxT411();
  const labels7 = new Set(r1.records.map((r) => r.label));
  const needLabels = ["goal-user-direct", "goal-empty-reject", "goal-wrapper-trusted", "goal-wrapper-untrusted", "goal-like-non-command", "goal-text-mention-non-command", "inject-auto-hook", "inject-explicit-mcp", "inject-degraded", "budget-slot", "capability-matrix-none", "lifecycle-accept", "lifecycle-vague-reject", "cancel-auth-fence", "cancel-two-layer-terminal", "reopen-after-accept", "multiagent-fork-join", "multiagent-retry-join", "multiagent-escalate", "multiagent-cancel-siblings", "multiagent-force-cancel", "multiagent-any-partial", "retention-host-boundary", "retention-retune-idempotency"];
  check("沙盘确定性与覆盖：runSandboxT411() 两次结果 JSON 完全一致（无时间/随机）；records 24/pass 24/fail 0；与 output/t411-sandbox-20261227.json.records 深度相等；24 个 fixture label 全部覆盖（解析/注入/预算/降级/矩阵/验收/取消/重开/多 agent fork-join/retry/escalate/cancelSiblings/forceCancel/any 部分失败/保留参数）",
    JSON.stringify(r1) === JSON.stringify(r2) && r1.total === 24 && r1.pass === 24 && r1.fail === 0 && JSON.stringify(r1.records) === JSON.stringify(sbFile.records) && needLabels.every((l) => labels7.has(l)) && labels7.size === 24,
    JSON.stringify({ deterministic: JSON.stringify(r1) === JSON.stringify(r2), total: r1.total, pass: r1.pass, labels: labels7.size }));

  // 8) 多 agent 沙盘关键 actual（从记录核对）
  const rec8 = Object.fromEntries(r1.records.map((x) => [x.label, x.actual]));
  check("多 agent 沙盘关键断言：fork-join winners=b1,b2,b3/leakCount=0/3 租约+3 心跳 ok；retry firstAction=retry/finalAction=join/failuresKept=1/finalFailures=1/新 worker attempts=1；escalate action=escalate/options=5/evidence≥1/failureKept/escalateEvent；cancel-siblings action=cancel-requested/declared=b2,b3/heartbeatFenced=true/finalAction=canceled/accepted=false/leakCount=0；force-cancel preCode=BRANCHES_PENDING/action=canceled/forced=3/forcedAudit=true/cancelSource=master-forced/leakCount=0/noForceCode=BRANCHES_PENDING；any-partial action=join/winners=b2/failed=b1/b1Result 为空",
    rec8["multiagent-fork-join"].winners === "b1,b2,b3" && rec8["multiagent-fork-join"].leakCount === 0 && rec8["multiagent-fork-join"].leases.every(Boolean) && rec8["multiagent-fork-join"].heartbeats.every(Boolean) &&
    rec8["multiagent-retry-join"].firstAction === "retry" && rec8["multiagent-retry-join"].finalAction === "join" && rec8["multiagent-retry-join"].failuresKept === 1 && rec8["multiagent-retry-join"].finalFailures === 1 && rec8["multiagent-retry-join"].attempts === 1 && rec8["multiagent-retry-join"].winners === "b1,b2,b3" &&
    rec8["multiagent-escalate"].action === "escalate" && rec8["multiagent-escalate"].options === 5 && rec8["multiagent-escalate"].evidence >= 1 && rec8["multiagent-escalate"].failureKept === true && rec8["multiagent-escalate"].escalateEvent === true &&
    rec8["multiagent-cancel-siblings"].action === "cancel-requested" && rec8["multiagent-cancel-siblings"].declared === "b2,b3" && rec8["multiagent-cancel-siblings"].heartbeatFenced === true && rec8["multiagent-cancel-siblings"].finalAction === "canceled" && rec8["multiagent-cancel-siblings"].accepted === false && rec8["multiagent-cancel-siblings"].leakCount === 0 &&
    rec8["multiagent-force-cancel"].preCode === "BRANCHES_PENDING" && rec8["multiagent-force-cancel"].action === "canceled" && rec8["multiagent-force-cancel"].forced === 3 && rec8["multiagent-force-cancel"].forcedAudit === true && rec8["multiagent-force-cancel"].cancelSource === "master-forced" && rec8["multiagent-force-cancel"].leakCount === 0 && rec8["multiagent-force-cancel"].noForceCode === "BRANCHES_PENDING" &&
    rec8["multiagent-any-partial"].action === "join" && rec8["multiagent-any-partial"].winners === "b2" && rec8["multiagent-any-partial"].failed === "b1" && rec8["multiagent-any-partial"].b1Result === null,
    JSON.stringify({ fork: rec8["multiagent-fork-join"], retry: rec8["multiagent-retry-join"], esc: rec8["multiagent-escalate"], sib: rec8["multiagent-cancel-siblings"], force: rec8["multiagent-force-cancel"], any: rec8["multiagent-any-partial"] }));

  // 9) 硬门槛/观测值/不设阈值
  const gateIds = summary.hardGates.map((g) => g.id);
  const obs = summary.observations;
  check("硬门槛与观测值：hardGates 6 条 id=[G1-sample-size,G2-key-set,G3-defect-closed,G4-isolation-rollback,G5-disclosure,G6-data-limit] 全 pass、hardGatesAllPass=true；observations 六项：nonActivationObs 12/12=1、falsePositiveObs 0/300、glmFalsePositiveObs 0/200、sandboxRecallObs 24/24=1、falseNegativeObs 0/24、uncertainObs 0；defectClassCounts 仅 none=524；noSyntheticSamples=true；authorThresholds=none（不设作者自定阈值）；summary 无 threshold 硬阈值字段",
    JSON.stringify(gateIds) === JSON.stringify(["G1-sample-size", "G2-key-set", "G3-defect-closed", "G4-isolation-rollback", "G5-disclosure", "G6-data-limit"]) && summary.hardGates.every((g) => g.pass === true) && summary.hardGatesAllPass === true &&
    obs.nonActivationObs.value === 1 && obs.falsePositiveObs.count === 0 && obs.falsePositiveObs.denominator === 300 && obs.glmFalsePositiveObs.count === 0 && obs.glmFalsePositiveObs.denominator === 200 && obs.sandboxRecallObs.numerator === 24 && obs.sandboxRecallObs.denominator === 24 && obs.sandboxRecallObs.value === 1 && obs.falseNegativeObs.count === 0 && obs.falseNegativeObs.denominator === 24 + (obs.realGoalObs ? obs.realGoalObs.records : 0) && obs.uncertainObs.count === 0 && obs.realGoalObs && obs.realGoalObs.total === (summary.sources.local.goalCommandCountSample || 0) && obs.realGoalObs.records === obs.realGoalObs.total &&
    JSON.stringify(summary.defectClassCounts) === JSON.stringify({ none: 524 }) && summary.noSyntheticSamples === true && summary.authorThresholds === "none" && !Object.prototype.hasOwnProperty.call(summary, "threshold") && !Object.prototype.hasOwnProperty.call(summary, "thresholds"),
    JSON.stringify({ gates: summary.hardGates.map((g) => g.id + ":" + g.pass), obs: { nonAct: obs.nonActivationObs.value, fp: obs.falsePositiveObs.count, glmFp: obs.glmFalsePositiveObs.count, recall: obs.sandboxRecallObs.value, fn: obs.falseNegativeObs.count, unc: obs.uncertainObs.count } }));

  // 10) 数据限制与替代判定（真实 /goal=0）
  const limits = (summary.dataLimits || []).join(" ");
  const g2 = summary.hardGates.find((g) => g.id === "G2-key-set"); const g6 = summary.hardGates.find((g) => g.id === "G6-data-limit");
  const rgc10 = summary.sources.local.goalCommandCountSample;
  check("数据限制/替代判定（P2-1 动态）：dataLimits ≥4 且含 /goal、阈值、补样后重跑路径、user schema/03:30 核实、watermark 零宽披露；realGoalCount=0 时含替代判定与不声称真实 /goal 零漏检、G2 detail realGoalCount=0/goalLike=12/goalLikeMisactivated=0/sandboxFail=0/substitutionSet 含 goal-like+fixture、G6 detail alternative 含替代判定且 mode=substitution；realGoalCount>0 时 dataLimits 含真实关键集合、G2 detail realGoalParsed=realGoalCount/realGoalMissed=0/realGoalMisparsed=0、G6 mode=real-goal-key-set；G2/G6 pass=true",
    (summary.dataLimits || []).length >= 4 && limits.includes("/goal") && limits.includes("阈值") && limits.includes("补样后重跑") && limits.includes("03:30") && limits.includes("零宽") && limits.includes("schema") && g2 && g2.pass === true && g6 && g6.pass === true &&
    (rgc10 === 0
      ? (limits.includes("替代判定") && limits.includes("不声称真实 /goal 零漏检") && g2.detail.realGoalCount === 0 && g2.detail.realGoalParsed === 0 && g2.detail.realGoalMissed === 0 && g2.detail.realGoalMisparsed === 0 && g2.detail.goalLike === 12 && g2.detail.goalLikeMisactivated === 0 && g2.detail.sandboxFail === 0 && String(g2.detail.substitutionSet).includes("goal-like") && String(g2.detail.substitutionSet).includes("fixture") && String(g6.detail.alternative).includes("替代判定") && g6.detail.mode === "substitution")
      : (limits.includes("真实关键集合") && g2.detail.realGoalCount === rgc10 && g2.detail.realGoalParsed === rgc10 && g2.detail.realGoalMissed === 0 && g2.detail.realGoalMisparsed === 0 && g2.detail.goalLikeMisactivated === 0 && g2.detail.sandboxFail === 0 && g6.detail.mode === "real-goal-key-set")),
    JSON.stringify({ rgc: rgc10, limits: (summary.dataLimits || []).length, g2: g2 && g2.detail, g6: g6 && g6.detail }));

  // 11) 文件级无原文字面（禁用键名）
  const fileTexts = {
    local: readFileSync(join(OUT, "t411-local-session-20261227.json"), "utf8"),
    glm: readFileSync(join(OUT, "t411-glm-filter-20261227.json"), "utf8"),
    sandbox: readFileSync(join(OUT, "t411-sandbox-20261227.json"), "utf8"),
    summary: readFileSync(join(OUT, "t411-summary-20261227.json"), "utf8"),
    samples: samplesText,
  };
  const forbiddenLit = ['"text":', '"content":', '"result":', '"prompt":', '"body":', '"res":', '"rawText":', '"snippet":', '"quote":', '"answer":', '"title":'];
  const badFiles = Object.entries(fileTexts).filter(([, t]) => forbiddenLit.some((f) => t.includes(f))).map(([k]) => k);
  // P3-5：output 数据文件不得含零宽字符/水印（评审 md 水印由 watermark-author 注入，属评审文件机制；输出数据文件必须纯净）
  const ZW = new Set([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]);
  const hasZw = (s) => { for (let i = 0; i < s.length; i++) if (ZW.has(s.charCodeAt(i))) return true; return false; };
  const zwBad = Object.entries(fileTexts).filter(([, t]) => hasZw(t)).map(([k]) => k);
  check("文件级无原文契约：local/glm/sandbox/summary/samples 五个输出文件均不含禁用键字面（\"text\":/\"content\":/\"result\":/\"prompt\":/\"body\":/\"res\":/\"rawText\":/\"snippet\":/\"quote\":/\"answer\":/\"title\":）；local 输出无 sample 原文数组（无 sample 键）；glm 输出无 result 原文；output 数据文件无零宽字符（0x200B/0x200C/0x200D/0x2060/0xFEFF；水印机制仅评审 md 文件，数据输出纯净）",
    badFiles.length === 0 && zwBad.length === 0 && !Object.prototype.hasOwnProperty.call(local, "sample") && !Object.prototype.hasOwnProperty.call(local, "samples") && !Object.prototype.hasOwnProperty.call(glm, "selected") && !Object.prototype.hasOwnProperty.call(glm, "results"),
    JSON.stringify({ badFiles, zwBad, localKeys: Object.keys(local).length, glmKeys: Object.keys(glm).length }));

  // 12) 文档与证据齐全（协议/标签清单/报告/输出文件）
  const proto = readFileSync(join(REV, "t411-sample-protocol.md"), "utf8");
  const labelDoc = readFileSync(join(REV, "t411-label-review-list.md"), "utf8");
  const report = readFileSync(join(REV, "t411-goal-governance.md"), "utf8");
  const allKeys = [...Object.keys(GOAL_LIKE_LABELS), ...Object.keys(NON_GOAL_CANDIDATE_RATIONALE)];
  const outFilesExist = ["t411-local-session-20261227.json", "t411-glm-filter-20261227.json", "t411-sandbox-20261227.json", "t411-summary-20261227.json", "t411-samples-20261227.jsonl"].every((f) => existsSync(join(OUT, f)));
  check("文档/证据齐全：协议含 cutoff/数据源/goal-like/替代判定/硬失败条件/沙盘 24/线索下界/03:30 与 schema 核实/零宽-watermark 披露；标签清单含 21 个候选 h10（12 goal-like + 9 裁一般）与标注人/复核人/延续指令标注/行动要求边界依据/标签复核通过/保留意见/下界说明；报告含 FR-305/替代判定/硬失败/观测值/P0/P1/P2/数据限制/P2-1/R1/补样后重跑；5 个 output 文件存在",
    proto.includes("2026-12-27T11:00:00.000Z") && proto.includes("goal-like") && proto.includes("替代判定") && proto.includes("硬失败条件") && proto.includes("24") && proto.includes("436") && proto.includes("401") && proto.includes("下界") && proto.includes("03:30") && proto.includes("schema") && proto.includes("零宽") &&
    allKeys.every((k) => labelDoc.includes(k)) && labelDoc.includes("标注人") && labelDoc.includes("复核人") && labelDoc.includes("12 条") && labelDoc.includes("9 条") && labelDoc.includes("延续指令") && labelDoc.includes("附带行动要求") && labelDoc.includes("未附带行动要求") && labelDoc.includes("标签复核通过") && labelDoc.includes("保留意见") &&
    report.includes("FR-305") && report.includes("替代判定") && report.includes("硬失败") && report.includes("观测值") && report.includes("P0") && report.includes("P1") && report.includes("P2") && report.includes("数据限制") && report.includes("P2-1") && report.includes("R1") && report.includes("补样后重跑") && outFilesExist,
    JSON.stringify({ proto: proto.length, labelDoc: labelDoc.length, report: report.length, allKeys: allKeys.length, outFilesExist }));
} finally {
}
console.log(fail === 0 ? "\nT411 GOAL GOVERNANCE OK" : "\nT411 GOAL GOVERNANCE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
