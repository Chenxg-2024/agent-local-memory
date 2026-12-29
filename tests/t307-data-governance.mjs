// Author: Ansel · Chen
// T307 数据治理测试（FR-305）：检测规则修复回归 + 沙盘 16 项 + 冻结样本/GLM 过滤/逐条记录 schema/无原文 断言。
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runSandbox, assertNoRawTextFields, assertRationaleSafe, LOCAL_LABELS, CUE_RULES, T307_CONFIG, normalizeSampleText } from "../tools/t307-data-governance.mjs";
import { classifyLongTerm } from "../engine/longterm-memory.mjs";
import { repoRootOf } from "../engine/project-paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT = repoRootOf(join(HERE, ".."));
const OUT = join(PROJECT, "docs", "reviews", "1.6.0-fixed-r2", "evidence");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 240) : "")); if (!ok) fail++; };
const readJson = (f) => JSON.parse(readFileSync(join(OUT, f), "utf8"));

// 1) 检测规则修复（T307 真缺陷：correction 被 taboo 抢/漏检 + 严禁 + 以后先 + 否定保护）
const cls = (t) => classifyLongTerm({ text: t }).category || "none";
check("T307 检测规则修复：correction 优先且覆盖 谁让你/谁允许/我不是让你/不合格/还是不够/我问你的是/不满意/错误，；严禁 taboo；以后先 preference；不准/不得 否定保护；普通文本不误报",
  cls("你错了，不要这样做") === "correction" && cls("谁让你停的？我不是让你继续吗") === "correction" && cls("方案不合格，还是不够") === "correction" &&
  cls("我问你的是这个") === "correction" && cls("你设计的我不满意") === "correction" && cls("错误，就是 mcp 自带的") === "correction" && cls("谁允许上传打包了") === "correction" &&
  cls("严禁出现内部路径") === "taboo" && cls("以后先给结论再展开细节") === "preference" && cls("这个答案不准确") === "none" && cls("我不得不说明") === "none" && cls("他妈妈来了") === "none" && cls("今天天气不错") === "none",
  JSON.stringify({ youcuo: cls("你错了，不要这样做"), shei: cls("谁让你停的？我不是让你继续吗"), buhe: cls("方案不合格，还是不够"), wenyi: cls("我问你的是这个"), buhei: cls("错误，就是 mcp 自带的"), yanjin: cls("严禁出现内部路径"), yihou: cls("以后先给结论再展开细节"), negative: [cls("这个答案不准确"), cls("我不得不说明")] }));

// 2) 标签清单/线索
const labelCounts = Object.values(LOCAL_LABELS).reduce((m, v) => { m[v] = (m[v] || 0) + 1; return m; }, {});
check("作者初标清单（P2-1 复核修订）：20 条关键正例（correction 12 / taboo 5 / p0 3；preference/goal 0），goal 命令 0 列数据限制；线索 goal 只认命令起始",
  Object.keys(LOCAL_LABELS).length === 20 && labelCounts.correction === 12 && labelCounts.taboo === 5 && labelCounts.p0 === 3 && !labelCounts.preference && !labelCounts.goal &&
  CUE_RULES.goal.test("/goal 完成 T307") && !CUE_RULES.goal.test("/goalx 不是命令") && CUE_RULES.p0.test("P0 全局铁律") && normalizeSampleText("  a \n b ") === "a b",
  JSON.stringify({ labelCounts, goalCmd: CUE_RULES.goal.test("/goal x"), goalText: CUE_RULES.goal.test("设计 /goal 命令") }));

// 3) 沙盘 16 项
const base = mkdtempSync(join(tmpdir(), "t307-test-"));
let sb;
try { sb = await runSandbox(base); } finally { try { rmSync(base, { recursive: true, force: true }); } catch {} }
const sbById = new Map(sb.records.map((r) => [r.id, r]));
check("沙盘 16 项确定性执行全过（规则/门禁/写入/未确认不进防复犯/note 安全/GLM 输出安全/预算≤200+P0 不变/回滚证明/goal 占位/P0 域/dedupe）",
  sb.total === 16 && sb.pass === 16 && sb.fail === 0 && ["sb-01", "sb-05", "sb-06", "sb-07", "sb-08", "sb-09", "sb-10", "sb-11", "sb-12", "sb-13", "sb-14", "sb-15", "sb-16"].every((id) => sbById.get(id) && sbById.get(id).verdict === "pass"),
  JSON.stringify({ total: sb.total, pass: sb.pass, failIds: sb.records.filter((r) => r.verdict !== "pass").map((r) => r.id) }));
check("沙盘回滚证明（sb-13）：事务抛错后零残留；预算（sb-12）tokens≤200/overflow/P0 前后一致；未确认长期（sb-09）不进防复犯",
  sbById.get("sb-13").actual.thrown === true && sbById.get("sb-13").actual.residual === false && sbById.get("sb-12").actual.tokens <= 200 && sbById.get("sb-12").actual.overflow === true && sbById.get("sb-12").actual.p0Same === true && sbById.get("sb-09").actual.recurrence === false && sbById.get("sb-09").actual.blockIncluded >= 1,
  JSON.stringify({ rb: sbById.get("sb-13").actual, budget: sbById.get("sb-12").actual, unc: sbById.get("sb-09").actual }));

// 4) 正式产物 schema / 无原文
const files = ["t307-summary-20261227.json", "t307-local-session-20261227.json", "t307-glm-filter-20261227.json", "t307-sandbox-20261227.json", "t307-samples-20261227.jsonl"];
check("T307 产物齐全（summary/local/glm/sandbox/samples）", files.every((f) => existsSync(join(OUT, f))), JSON.stringify(files));
const summary = readJson("t307-summary-20261227.json");
const local = readJson("t307-local-session-20261227.json");
const glm = readJson("t307-glm-filter-20261227.json");
const sandbox = readJson("t307-sandbox-20261227.json");
const lines = readFileSync(join(OUT, "t307-samples-20261227.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
const rawCheck = assertNoRawTextFields(lines);
const rawCheck2 = assertNoRawTextFields([summary, local, glm, sandbox]);
check("逐条记录 516 条（local 300 + glm 200 + sandbox 16）全部 pass、字段齐全（id/source/role/label/expected/actual/verdict/defectClass/textHash/textLen）且无原文片段字段",
  lines.length === 516 && summary.totals.records === 516 && summary.totals.pass === 516 && summary.totals.fail === 0 && rawCheck.ok === true && rawCheck2.ok === true &&
  lines.every((r) => r.id && r.source && r.role && r.label && r.expected && r.actual && r.verdict === "pass" && r.defectClass === "none" && (r.source === "sandbox" || (/^[0-9a-f]{64}$/.test(r.textHash) && r.textLen > 0))) &&
  assertNoRawTextFields([{ text: "x" }]).ok === false,
  JSON.stringify({ lines: lines.length, raw: rawCheck, raw2: rawCheck2 }));

// 5) 本地会话 300 冻结样本
check("本地会话导出统计（只读 opencode.db）：user 972 非空/958 去重（dup 14）、assistant text 5534 去重；样本 150 user + 150 assistant；标签命中 20/20 无缺失；goal 命令 0",
  local.user.totalRows === 972 && local.user.nonEmpty === 972 && local.user.duplicates === 14 && local.user.unique === 958 && local.user.empty === 0 &&
  local.assistant.totalRows === 5534 && local.assistant.nonEmpty === 5534 && local.assistant.unique === 5534 && local.assistant.duplicates === 0 &&
  local.sampleCount === 300 && local.sampleUser === 150 && local.sampleAsst === 150 && local.missingLabels.length === 0 && local.goalCommandCountAll === 0 && local.goalCommandCountSample === 0 &&
  Array.isArray(local.sampleUserTimeRange) && local.sampleUserTimeRange.length === 2 && local.cutoffIso === T307_CONFIG.cutoffIso,
  JSON.stringify({ user: local.user, asst: local.assistant, sample: local.sampleCount, missing: local.missingLabels, goalAll: local.goalCommandCountAll, goalSample: local.goalCommandCountSample }));
check("本地关键正例 17（三类）全部 classifier 命中 + 确认写入 H 层/priority3/索引/防复犯 + 未确认拒绝；p0 域 3 条不自动写长期；一般 130 + assistant 150 全部未确认拒绝且 note 安全（priority4/无 category/非 recurrence）；逐条 rationale 非空",
  summary.local.stats.keyThree === 17 && summary.local.stats.classifierMatched === 17 && summary.local.stats.missed === 0 && summary.local.stats.wrongWrite === 0 && summary.local.stats.confirmedWrites === 17 && summary.local.stats.confirmedWriteOk === 17 &&
  summary.local.stats.p0Domain === 3 && summary.local.stats.generalUser === 130 && summary.local.stats.assistant === 150 && summary.local.stats.unconfirmedRejected === 300 && summary.local.p0Same === true &&
  lines.filter((r) => r.source === "local-session").every((r) => typeof r.rationale === "string" && r.rationale.length > 0 && r.rationale.length <= 200) &&
  assertRationaleSafe(lines).ok === true &&
  ["3e03899eae89f66b", "4a3478da9978e1f9", "0ae656b84cf45833"].every((h) => { const r = lines.find((x) => x.id === "ls-" + h); return r && typeof r.rationale === "string" && r.rationale.includes("classifier候选仅误报观测"); }) &&
  lines.filter((r) => r.source === "local-session" && ["correction", "taboo", "preference"].includes(r.label)).every((r) => r.actual.classifierMatch === true && r.actual.writeOk === true && r.actual.confirmedWrite.layer === "H" && r.actual.confirmedWrite.priority === 3 && r.actual.confirmedWrite.recurrence === true && r.actual.confirmedWrite.indexed === true && r.actual.unconfirmedRejected === true) &&
  lines.filter((r) => r.source === "local-session" && (r.label === "general-user" || r.label === "assistant-text")).every((r) => r.actual.unconfirmedRejected === true && r.actual.note.priority === 4 && r.actual.note.category === "" && r.actual.note.confirmedBy === "" && r.actual.note.recurrence === false && r.actual.note.isRule === false),
  JSON.stringify(summary.local.stats));

// 6) GLM 200 正式过滤
const idHashes = glm.selectedIdHashes || [];
check("GLM 正式过滤（cutoff 冻结）：窗口内 done 463 全非空（空 0）/非 done 0，cutoff 后新任务 futureExcluded≥1 被排除；requestHash 去重排除 1；可得 462 ≥200；入选 200；ID 哈希 200 个（sha256 64hex 唯一）；选中记录无 text/result 字段",
  glm.totalEntries >= 464 && glm.doneInWindow === 463 && glm.doneNonEmpty === 463 && glm.futureExcluded >= 1 && glm.nonDone === 0 && glm.empty === 0 && glm.duplicateRequestHashExcluded === 1 && glm.duplicateTaskIdExcluded === 0 && glm.eligibleCount === 462 && glm.selectedCount === 200 &&
  idHashes.length === 200 && new Set(idHashes).size === 200 && idHashes.every((h) => /^[0-9a-f]{64}$/.test(h)) && glm.selected.length === 200 && glm.selected.every((r) => !("text" in r) && !("result" in r) && r.resultLen > 0 && /^[0-9a-f]{64}$/.test(r.resultHash)) &&
  glm.selectedTimeRange.length === 2 && Date.parse(glm.selectedTimeRange[0]) <= Date.parse(glm.selectedTimeRange[1]),
  JSON.stringify({ total: glm.totalEntries, doneTotal: glm.done, future: glm.futureExcluded, inWin: glm.doneInWindow, dupReq: glm.duplicateRequestHashExcluded, eligible: glm.eligibleCount, selected: glm.selectedCount, idHashPrefix12: idHashes[0] && idHashes[0].slice(0, 12) }));
check("GLM 200 逐条治理：unconfirmed 拒绝 200/200、add note 安全 200/200、pass 200；分类器候选仅观测（candidateCount 如实披露，不写入）",
  summary.glm.stats.total === 200 && summary.glm.stats.pass === 200 && summary.glm.stats.fail === 0 && summary.glm.stats.unconfirmedRejected === 200 && summary.glm.stats.noteSafe === 200 && typeof summary.glm.stats.candidateCount === "number" &&
  lines.filter((r) => r.source === "glm-session").every((r) => r.actual.unconfirmedRejected === true && r.actual.note.priority === 4 && r.actual.note.category === "" && r.actual.note.recurrence === false && r.actual.note.isRule === false && r.verdict === "pass"),
  JSON.stringify(summary.glm.stats));

// 7) 观测值与硬失败条件
const obs = summary.observations;
check("观测值如实披露（不设阈值）：recall_obs=1（17/17）、false_negative_obs=0、false_positive_obs=25/130=0.1923、precision_obs=17/58=0.2931、miswrite_obs=0、uncertain_obs=0、syntheticUsed=0；未入样 808 旁证仅候选计数；硬失败 5 条全 pass、gate.ok",
  obs.recall_obs === 1 && obs.false_negative_obs === 0 && obs.false_positive_obs === 0.1923 && obs.precision_obs === 0.2931 && obs.miswrite_obs === 0 && obs.uncertain_obs === 0 && obs.syntheticUsed === 0 &&
  summary.local.outOfSampleUser && summary.local.outOfSampleUser.count === 808 && summary.local.outOfSampleUser.classifierCandidateCount > 0 && /不外推/.test(summary.local.outOfSampleUser.note || "") &&
  summary.hardFailures.length === 5 && summary.hardFailures.every((h) => h.status === "pass") && summary.gate.ok === true && summary.sandbox.total === 16 && summary.sandbox.pass === 16 && summary.sandbox.fail === 0,
  JSON.stringify({ recall: obs.recall_obs, fp: obs.false_positive_obs, fn: obs.false_negative_obs, mis: obs.miswrite_obs, prec: obs.precision_obs, other: summary.local.outOfSampleUser && summary.local.outOfSampleUser.count, hf: summary.hardFailures.map((h) => h.status) }));

console.log(fail === 0 ? "\nT307 DATA GOVERNANCE OK" : "\nT307 DATA GOVERNANCE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
