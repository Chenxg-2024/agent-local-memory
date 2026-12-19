// 1.5.1 P0 候选提示：可查、7 天去重、否决不再提示、不自动晋升。
// 运行：node tests/p0-candidates.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { listP0Candidates, nudgeP0Candidates, rejectP0Candidate, confirmP0Candidate, undoRejectP0Candidate, deferP0Candidate, restoreQuarantinedCandidates, reisolateQuarantinedCandidates, promoteQuarantinedCandidates, addPendingCandidate, coexistP0Candidate, resolveP0Conflict, mergeP0Candidates, getPendingCandidate } from "../engine/p0-candidates.mjs";
import { pollutionReason } from "../engine/habits.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-p0n-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-p0n-proj-"));
const mem = openMemory({ projectDir, dataDir });
const candidates = [
  { id: "mem:dist_p1_a", theme: "build", score: 12 },
  { id: "mem:dist_p1_b", theme: "deploy", score: 9 },
];

const listed = await listP0Candidates(mem, { candidates });
check("候选可查", listed.ok === true && listed.count === 2, JSON.stringify(listed));

const n1 = await nudgeP0Candidates(mem, { candidates, now: 1000000 });
check("首次提示", n1.nudge === true && n1.count === 2, JSON.stringify(n1));

const n2 = await nudgeP0Candidates(mem, { candidates, now: 1000000 + 1000 });
check("7 天内不重复提示", n2.nudge === false && n2.reason === "cooldown", JSON.stringify(n2));

const n3 = await nudgeP0Candidates(mem, { candidates, now: 1000000 + 8 * 86400000 });
check("冷却到期再次提示", n3.nudge === true, JSON.stringify(n3));

const rejected = await rejectP0Candidate(mem, "mem:dist_p1_a");
check("否决记录", rejected.ok === true, JSON.stringify(rejected));
const listed2 = await listP0Candidates(mem, { candidates });
check("否决后不再列出", listed2.count === 1 && !listed2.candidates.some((c) => c.id === "mem:dist_p1_a"), JSON.stringify(listed2));

const n4 = await nudgeP0Candidates(mem, { candidates, now: 1000000 + 9 * 86400000 });
check("否决后提示只剩 1 条", n4.nudge === true && n4.count === 1 && n4.ids.includes("mem:dist_p1_b"), JSON.stringify(n4));

const rulesBefore = await mem.rules();
check("候选不会自动晋升 P0", !rulesBefore.some((r) => String(r.id || "").includes("dist_p1_")), JSON.stringify(rulesBefore.map((r) => r.id)));

const p1 = await mem.add({
  text: "构建规范要点：必须统一 pnpm 并锁定版本，提交前跑回归测试。",
  kind: "fact",
  priority: 1,
  scope: "project",
  tags: ["distilled", "p1", "build"],
});
const confirmed = await confirmP0Candidate(mem, p1.id);
check("confirm 晋升 P0", confirmed.ok === true && !!confirmed.results[0].promoted, JSON.stringify(confirmed));
const rulesAfter = await mem.rules();
check(
  "晋升后 rules 含新 P0",
  rulesAfter.some((r) => Number(r.priority) === 0 && String(r.text || "").includes("pnpm")),
  JSON.stringify(rulesAfter.map((r) => r.id)),
);
const p1after = mem.store.map.get(p1.id);
check("确认后 P1 降为 P3", Number(p1after && p1after.priority) === 3, JSON.stringify(p1after && p1after.priority));

const undo = await undoRejectP0Candidate(mem, "mem:dist_p1_a");
check("撤销否决", undo.ok === true, JSON.stringify(undo));
const listed3 = await listP0Candidates(mem, { candidates });
check("撤销后候选恢复", listed3.count === 2, JSON.stringify(listed3));

const deferred = await deferP0Candidate(mem, "mem:dist_p1_b", 7);
check("暂缓 7 天", deferred.ok === true && deferred.days === 7, JSON.stringify(deferred));
const listed4 = await listP0Candidates(mem, { candidates });
check("暂缓期间不再列出", listed4.count === 1 && !listed4.candidates.some((c) => c.id === "mem:dist_p1_b"), JSON.stringify(listed4));

check("测试/合成污染可识别", pollutionReason("这是随机数据，只回复 OK") !== "" && pollutionReason("ZEBRA-7788") !== "" && pollutionReason("统一使用 pnpm 并锁定版本") === "");
check("真实内容不因 RAW_JSON/memoryBlock 被误隔离", pollutionReason("【记忆】规律 RAW_JSON_START memoryBlock 工作背景") === "");
const bad = await mem.add({ text: "这是随机数据，只回复 OK <file name=\"big64.txt\">", kind: "fact", priority: 1, scope: "global", tags: ["distilled", "p1", "test"] });
const badConfirm = await confirmP0Candidate(mem, bad.id);
check("污染候选拒绝确认", badConfirm.ok === false && Array.isArray(badConfirm.results) && badConfirm.results[0] && badConfirm.results[0].error === "quarantined", JSON.stringify(badConfirm));

// 1.5.13：隔离候选表格恢复/重新隔离/直接晋升（持久恢复名单 meta:p0:quarantineRestored）
const refIds = [];
for (let i = 0; i < 3; i++) {
  const rr = await mem.add({ text: "项目规范必须统一流程与验证步骤 reference-" + i, kind: "fact", priority: 4, scope: "project", tags: ["refs-" + i] });
  refIds.push(rr.id);
}
const qP1 = await mem.add({ text: "QZEBRA-7788 必须保留测试夹具流程（MCP 冒烟文本）", kind: "fact", priority: 1, scope: "project", tags: ["distilled", "p1", "test"], refs: refIds });
const lq = await listP0Candidates(mem);
check("污染 P1 进入隔离候选（quarantinedCandidates）", lq.quarantinedCandidates.some((q) => q.id === qP1.id) && !lq.candidates.some((c) => c.id === qP1.id), JSON.stringify({ q: lq.quarantinedCandidates.map((x) => x.id), c: lq.candidates.map((x) => x.id) }));
const badDirect = await confirmP0Candidate(mem, qP1.id);
check("隔离候选普通 confirm 被拒（quarantined）", badDirect.ok === false && badDirect.results[0].error === "quarantined", JSON.stringify(badDirect));
const restQ = await restoreQuarantinedCandidates(mem, [qP1.id]);
const lrQ = await listP0Candidates(mem);
check("恢复候选：移入正常候选表并标记 restoredFromQuarantine", restQ.ok === true && lrQ.candidates.some((c) => c.id === qP1.id && c.restoredFromQuarantine === true && String(c.quarantineReason || "").length > 0) && !lrQ.quarantinedCandidates.some((q) => q.id === qP1.id), JSON.stringify({ rest: restQ, c: lrQ.candidates.map((x) => ({ id: x.id, r: x.restoredFromQuarantine })) }));
const reQ = await reisolateQuarantinedCandidates(mem, [qP1.id]);
const liQ = await listP0Candidates(mem);
check("重新隔离：移除恢复覆盖回到隔离区", reQ.ok === true && liQ.quarantinedCandidates.some((q) => q.id === qP1.id) && !liQ.candidates.some((c) => c.id === qP1.id), JSON.stringify(reQ));
const prQ = await promoteQuarantinedCandidates(mem, [qP1.id]);
const rulesQ = await mem.rules();
const qRecAfter = mem.store.map.get(qP1.id);
check("直接晋升隔离候选为 P0：原 P1 降 P3 + quarantine-restored 标签", prQ.ok === true && prQ.results[0].ok === true && prQ.results[0].promoted && Number(qRecAfter && qRecAfter.priority) === 3 && rulesQ.some((r) => Number(r.priority) === 0 && String(r.text || "").includes("QZEBRA-7788") && Array.isArray(r.tags) && r.tags.includes("quarantine-restored")), JSON.stringify({ pr: prQ, p: qRecAfter && qRecAfter.priority }));

// 1.5.13 低价值/疑似测试残留闸门：COUNTVERIFY2 代号/测试残留、RAW_JSON 会话残片不可晋升 P0
const { p0LowValueReason } = await import("../engine/priority-policy.mjs");
check(
  "p0LowValueReason：测试残留/RAW_JSON 判低价值，真实规则放行",
  p0LowValueReason("COUNTVERIFY2 计数自愈回归，写入后即删除。", "").length > 0 &&
    p0LowValueReason("【记忆】规律 RAW_JSON_START memoryBlock 背景", "").length > 0 &&
    p0LowValueReason("构建规范要点：必须统一 pnpm 并锁定版本，提交前跑回归测试。", "").length === 0 &&
    p0LowValueReason("决策：发布前必须双人复核并记录签名。", "").length === 0,
  JSON.stringify({ junk: p0LowValueReason("COUNTVERIFY2 计数自愈回归，写入后即删除。", ""), raw: p0LowValueReason("【记忆】规律 RAW_JSON_START memoryBlock 背景", "") }),
);
const junkP1 = await mem.add({ text: "COUNTVERIFY2 计数自愈回归，写入后即删除。", kind: "note", priority: 2, scope: "project", tags: ["distilled", "p1", "general"] });
const junkDirect = await mem.setPriority(junkP1.id, 0, { confirmedBy: "user:cli", confirmedAt: new Date().toISOString() });
check("memory-engine setPriority 到 P0 对低价值内容返回 low-value 且不改级", junkDirect.ok === false && junkDirect.error === "low-value" && Number(mem.store.map.get(junkP1.id)?.priority) === 2, JSON.stringify(junkDirect));

// ── 联合终稿 v3 自检：A1 规则正反例、A3 候选/隔离/coexist、A5 add/update/merge、A6 人工标记/no-op、A8 隔离判定不变 ──
const lowPos = [
  "构建规范要点：必须统一 pnpm 并锁定版本，提交前跑回归测试。",
  "决策：发布前必须双人复核并记录签名。",
  "SHA256 校验采用 hex 小写输出",
  "使用中文回复",
  "统一使用 pnpm 并锁定版本",
  "Use pnpm",
  "be careful",
  "临时文件写入后即删除",
];
const lowNeg = [
  "COUNTVERIFY2 计数自愈回归，写入后即删除。",
  "COUNTVERIFY2",
  "必须删除此条，写入后即删除。",
  "【记忆】规律 RAW_JSON_START memoryBlock 背景",
  "test",
  "OK",
  "foo",
  "tbd",
  "AAAAAA",
  "",
];
const posBad = lowPos.filter((t) => p0LowValueReason(t, "").length > 0);
const negBad = lowNeg.filter((t) => p0LowValueReason(t, "").length === 0);
check("A1 p0LowValueReason 正例全放行（含 SHA256/使用中文回复/Use pnpm/临时文件写入后即删除）", posBad.length === 0, JSON.stringify(posBad.map((t) => [t, p0LowValueReason(t, "")])));
check("A1 p0LowValueReason 反例全拦截（含纯代号/必须删除此条/RAW_JSON/test/OK）", negBad.length === 0, JSON.stringify(negBad.map((t) => [t, p0LowValueReason(t, "")])));
check("A8 隔离判定 pollutionReason 保持：真实规则不隔离、随机数据/OK 仍隔离", pollutionReason("统一使用 pnpm 并锁定版本") === "" && pollutionReason("这是随机数据，只回复 OK") !== "" && pollutionReason("【记忆】规律 RAW_JSON_START memoryBlock 工作背景") === "");

const addLow = await mem.add({ text: "COUNTVERIFY2 计数自愈回归，写入后即删除。", kind: "note", priority: 0, scope: "project", dedupeKey: "test-low-add" });
check("A5 memory-engine.add(priority=0) 低价值拒绝且不创建记录", addLow.ok === false && addLow.error === "low-value" && typeof addLow.detail === "string" && !mem.store.map.has("mem:" + "test-low-add"), JSON.stringify(addLow).slice(0, 180));
const addRealP0 = await mem.add({ text: "发布规范：上线前必须双人复核并记录签名。", kind: "fact", priority: 0, scope: "project", tags: ["iron"], dedupeKey: "test-real-p0" });
const realP0Id = addRealP0.id;
check("A5 正常真实规则 add(priority=0) 通过", !!realP0Id && Number(mem.store.map.get(realP0Id)?.priority) === 0, JSON.stringify(addRealP0).slice(0, 120));
const editP0Bad = await mem.updateRecord(realP0Id, { text: "COUNTVERIFY2 计数自愈回归，写入后即删除。" });
check("A5 updateRecord 已有 P0 编辑为低价值文本拒绝且原文不变", editP0Bad.ok === false && editP0Bad.error === "low-value" && String(mem.store.map.get(realP0Id)?.text || "").includes("双人复核"), JSON.stringify(editP0Bad).slice(0, 160));
const markP0 = await mem.updateRecord(realP0Id, { lowValueManual: true });
check("A6 已有 P0 可人工标记 lowValueManual（不自动降级、不拦标记本身）", markP0.ok === true && mem.store.map.get(realP0Id)?.lowValueManual === true && Number(mem.store.map.get(realP0Id)?.priority) === 0, JSON.stringify({ ok: markP0.ok, r: { m: mem.store.map.get(realP0Id)?.lowValueManual, p: mem.store.map.get(realP0Id)?.priority } }).slice(0, 160));
const noopP0 = await mem.setPriority(realP0Id, 0);
check("A6 setPriority 已是 P0 时 no-op 成功（unchanged=true，不触发闸门）", noopP0.ok === true && noopP0.unchanged === true && Number(mem.store.map.get(realP0Id)?.priority) === 0, JSON.stringify(noopP0).slice(0, 140));
const unmarkP0 = await mem.updateRecord(realP0Id, { lowValueManual: false });
check("A6 已有 P0 可取消人工标记（字段移除）", unmarkP0.ok === true && mem.store.map.get(realP0Id)?.lowValueManual === undefined, JSON.stringify({ ok: unmarkP0.ok, v: mem.store.map.get(realP0Id)?.lowValueManual }));

const junkP1b = await mem.add({ text: "COUNTVERIFY2 计数自愈回归，写入后即删除。候选", kind: "fact", priority: 1, scope: "project", tags: ["distilled", "p1", "general"] });
const junkConfirm = await confirmP0Candidate(mem, junkP1b.id);
check("A3 confirmP0Candidate 低价值拒绝（low-value，原 P1 不改级、不建新 P0）", junkConfirm.ok === false && junkConfirm.results[0]?.error === "low-value" && Number(mem.store.map.get(junkP1b.id)?.priority) === 1 && !(await mem.rules()).some((r) => String(r.text || "").includes("写入后即删除。候选")), JSON.stringify(junkConfirm).slice(0, 180));

const pendLow = await addPendingCandidate(mem, { text: "COUNTVERIFY2 计数自愈回归，写入后即删除。", title: "低价值候选", relation: "new", tags: [], scope: "project" });
const pendConfirm = await confirmP0Candidate(mem, pendLow.id);
check("A3 confirmPendingCandidate 低价值拒绝且候选仍保留（不移除）", pendLow.ok === true && pendConfirm.ok === false && pendConfirm.error === "low-value" && !!(await getPendingCandidate(mem, pendLow.id)), JSON.stringify({ p: pendLow.id, r: pendConfirm }).slice(0, 200));

const p0Before = (await mem.rules()).find((r) => Number(r.priority) === 0);
const coexLow = await addPendingCandidate(mem, { text: "COUNTVERIFY2 计数自愈回归，写入后即删除。", title: " coexist", relation: "conflict", matchId: p0Before?.id || "", tags: [], scope: "project" });
const coexR = await coexistP0Candidate(mem, coexLow.id);
check("A3 coexistP0Candidate 低价值拒绝（不新建 P0）", coexR.ok === false && coexR.error === "low-value", JSON.stringify(coexR).slice(0, 160));

const qLow = await mem.add({ text: "QZEBRA-7788 计数自愈回归，写入后即删除（MCP 冒烟文本）", kind: "fact", priority: 1, scope: "project", tags: ["distilled", "p1", "test"], refs: refIds, dedupeKey: "test-q-low" });
const ql = await listP0Candidates(mem);
check("A3 垃圾蒸馏记录自动删除：低价值/无完整语义蒸馏不进入候选/隔离清单、不占条数", !mem.store.map.has(qLow.id) && ql.quarantinedCandidates.every((q) => q.id !== qLow.id) && ql.candidates.every((c) => c.id !== qLow.id), JSON.stringify({ gone: !mem.store.map.has(qLow.id), qs: ql.quarantinedCandidates.map((q) => q.id), cs: ql.candidates.map((c) => c.id) }).slice(0, 200));

const targetBefore = mem.store.map.get(p0Before.id);
const pdup = await addPendingCandidate(mem, { text: targetBefore.text, title: targetBefore.title, relation: "duplicate", matchId: p0Before.id, tags: [], scope: "project" });
const dupR = await confirmP0Candidate(mem, pdup.id);
const targetAfter = mem.store.map.get(p0Before.id);
check("A3 duplicate 合并路径不改目标记录文本/优先级（逐字节不变，候选移出）", dupR.ok === true && targetAfter.text === targetBefore.text && Number(targetAfter.priority) === Number(targetBefore.priority) && Number(targetAfter.priority) === 0 && !mem.store.map.has(pdup.id), JSON.stringify({ ok: dupR.ok, eq: targetAfter.text === targetBefore.text, p: targetAfter.priority }).slice(0, 180));

const mA = await mem.add({ text: "合并来源一 计数自愈", kind: "fact", priority: 1, scope: "project", dedupeKey: "test-merge-a" });
const mB = await mem.add({ text: "合并来源二 写入后即删除", kind: "fact", priority: 1, scope: "project", dedupeKey: "test-merge-b" });
const mergedLow = await mem.mergeRecords([mA.id, mB.id], { priority: 0 });
check("A5 mergeRecords 结果 P0 低价值拒绝且来源记录保留", mergedLow.ok === false && mergedLow.error === "low-value" && !!mem.store.map.get(mA.id) && !!mem.store.map.get(mB.id), JSON.stringify(mergedLow).slice(0, 160));

console.log(fail ? "P0 CANDIDATES FAIL(" + fail + ")" : "P0 CANDIDATES OK");
process.exit(fail ? 1 : 0);
