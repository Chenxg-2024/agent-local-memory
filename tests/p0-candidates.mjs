// 1.5.1 P0 候选提示：可查、7 天去重、否决不再提示、不自动晋升。
// 运行：node tests/p0-candidates.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { listP0Candidates, nudgeP0Candidates, rejectP0Candidate, confirmP0Candidate, undoRejectP0Candidate, deferP0Candidate, restoreQuarantinedCandidates, reisolateQuarantinedCandidates, promoteQuarantinedCandidates } from "../engine/p0-candidates.mjs";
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

console.log(fail ? "P0 CANDIDATES FAIL(" + fail + ")" : "P0 CANDIDATES OK");
process.exit(fail ? 1 : 0);
