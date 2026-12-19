// 1.5.13 第一组确定性修复 P1/W1：通道矩阵纯函数回归测试。
// 运行：node tests/channel-matrix.mjs
import {
  verificationOf,
  ordinaryRecallEligible,
  handoffEligible,
  distillIntakeEligible,
  sourceKindOf,
  isAutoConclusionRecord,
  isAutoCaptureRecord,
  isAutoDerivedRecord,
} from "../engine/memory-consumption-policy.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const now = Date.now();

const manualP4 = { id: "mem:m1", kind: "fact", priority: 4, scope: "project", text: "手工事实：项目统一使用 Node 验证流程并保持测试通过", tags: ["manual"] };
const autoCapFresh = { id: "mem:ac1", kind: "note", priority: 4, scope: "project", ephemeral: true, expiresAt: now + 3600000, text: "用户提问原话超过二十个字的示例内容用于捕获", tags: ["auto-capture"] };
const autoCapExpired = { ...autoCapFresh, id: "mem:ac2", expiresAt: now - 1000 };
const toolRec = { id: "mem:t1", kind: "tool", priority: 4, scope: "project", text: "调用: node -v\n结果: v24", tags: ["tool", "completed"] };
const userRec = { id: "mem:u1", kind: "user", priority: 4, scope: "project", text: "用户旧消息", tags: [] };
const autoConc = { id: "mem:cc1", kind: "note", priority: 4, scope: "project", ephemeral: true, expiresAt: now + 3600000, text: "另一 agent 的最终回答文本快照", tags: ["auto-conclusion", "auto-capture", "codex"], origin: { viaHandoff: false } };
const autoConcExpired = { ...autoConc, id: "mem:cc2", expiresAt: now - 1000 };
const explicitHandoff = { id: "mem:hh1", kind: "note", priority: 4, scope: "project", ephemeral: true, expiresAt: now + 3600000, text: "显式交接口径", tags: ["auto-conclusion", "auto-capture", "cli"], captureKind: "auto-conclusion", sourceKind: "explicit-handoff", origin: { viaHandoff: false, syncKey: "handoff:abc123" } };
const explicitHandoffLegacy = { ...explicitHandoff, id: "mem:hh2", sourceKind: undefined, origin: { viaHandoff: false, syncKey: "handoff:legacy456" } };
const explicitHandoffId = { ...explicitHandoff, id: "mem:handoff-id789", sourceKind: undefined, origin: { viaHandoff: false } };
const p5 = { id: "mem:p5", kind: "fact", priority: 5, scope: "project", text: "P5 摘要不自动注入的测试文本", tags: [] };
const p6 = { id: "mem:p6", kind: "fact", priority: 6, scope: "project", text: "P6 归档不自动注入的测试文本", tags: ["legacy-low"] };
const p0 = { id: "mem:p0", kind: "fact", priority: 0, scope: "global", text: "铁律内容", tags: ["iron", "rule"] };
const legacyP3 = { id: "mem:l3", kind: "note", priority: 3, scope: "project", text: "旧蒸馏 P3 要点内容", tags: ["distilled", "topic"] };
const confirmedP3 = { ...legacyP3, id: "mem:c3", verification: "user-confirmed" };
const supersededP3 = { ...confirmedP3, id: "mem:s3", supersededBy: "mem:c3" };
const unconfirmedCand = { id: "mem:q3", kind: "note", priority: 3, scope: "project", text: "未确认蒸馏候选内容", tags: ["distilled", "candidate"], verification: "unverified", candidateStatus: "unconfirmed" };
const unconfirmedNoVerif = { ...unconfirmedCand, id: "mem:q3b", verification: undefined };
const confirmedP2 = { id: "mem:c2", kind: "fact", priority: 2, scope: "project", text: "已确认专题内容", tags: ["distilled", "topic"], verification: "user-confirmed" };
const confirmedP1 = { id: "mem:c1", kind: "fact", priority: 1, scope: "project", text: "已确认规律内容", tags: ["distilled", "topic"], verification: "user-confirmed" };
const wrongKindP2 = { ...confirmedP2, id: "mem:wk2", kind: "note" };
const manualDistilled = { id: "mem:legacy25", kind: "fact", priority: 2, scope: "project", text: "历史 legacy 蒸馏事实内容", tags: ["distilled", "old"] };

// 普通召回
check("人工 P4 fact 参与普通召回", ordinaryRecallEligible(manualP4, { now }) === true);
check("auto-capture 未过期参与普通召回", ordinaryRecallEligible(autoCapFresh, { now }) === true);
check("auto-capture 过期两路径统一排除（函数层）", ordinaryRecallEligible(autoCapExpired, { now }) === false);
check("kind=tool 排除", ordinaryRecallEligible(toolRec, { now }) === false);
check("kind=user 排除", ordinaryRecallEligible(userRec, { now }) === false);
check("auto-conclusion 不进普通召回", ordinaryRecallEligible(autoConc, { now }) === false);
check("显式 handoff 不进普通召回", ordinaryRecallEligible(explicitHandoff, { now }) === false);
check("显式 handoff 旧记录（syncKey/记录id 推导）同样不进普通召回", ordinaryRecallEligible(explicitHandoffLegacy, { now }) === false && ordinaryRecallEligible(explicitHandoffId, { now }) === false);
check("显式 handoff 不归为自动对话结论（即使带兼容标签）", isAutoConclusionRecord(explicitHandoff) === false && isAutoConclusionRecord(explicitHandoffLegacy) === false && isAutoConclusionRecord(explicitHandoffId) === false);
check("显式 handoff 归类为 explicit-handoff（含旧记录推导）", sourceKindOf(explicitHandoff) === "explicit-handoff" && sourceKindOf(explicitHandoffLegacy) === "explicit-handoff" && sourceKindOf(explicitHandoffId) === "explicit-handoff" && sourceKindOf(autoConc) === "auto-conclusion");
check("显式 handoff isAutoCaptureRecord=true / isAutoDerivedRecord=true", isAutoCaptureRecord(explicitHandoff) === true && isAutoDerivedRecord(explicitHandoff) === true);
check("P5/P6 不参与普通召回", ordinaryRecallEligible(p5, { now }) === false && ordinaryRecallEligible(p6, { now }) === false);
check("P0 铁律不进动态召回", ordinaryRecallEligible(p0, { now }) === false);
check("已确认蒸馏 P3 参与普通召回", ordinaryRecallEligible(confirmedP3, { now }) === true);
check("legacy 25 条蒸馏保留普通召回资格", verificationOf(legacyP3) === "legacy-unverified" && ordinaryRecallEligible(legacyP3, { now }) === true);
check("主库内未确认候选（verification=unverified）两路径均排除", ordinaryRecallEligible(unconfirmedCand, { now }) === false && handoffEligible(unconfirmedCand, { now }) === false);
check("主库内未确认候选（无 verification 但有 candidateStatus）排除", ordinaryRecallEligible(unconfirmedNoVerif, { now }) === false && handoffEligible(unconfirmedNoVerif, { now }) === false);
check("supersededBy 旧版本普通召回排除", ordinaryRecallEligible(supersededP3, { now }) === false);
check("isNoise 回调可排除噪音", ordinaryRecallEligible(manualP4, { now, isNoise: () => true }) === false);

// handoff 通道
check("auto-conclusion 首轮 handoff 参与（auto-unverified 通道例外）", handoffEligible(autoConc, { now }) === true);
check("auto-conclusion 过期不参与 handoff", handoffEligible(autoConcExpired, { now }) === false);
check("显式 handoff 同类参与 handoff", handoffEligible(explicitHandoff, { now }) === true);
check("显式 handoff 旧记录（syncKey/记录id 推导）同样参与 handoff", handoffEligible(explicitHandoffLegacy, { now }) === true && handoffEligible(explicitHandoffId, { now }) === true);
check("viaHandoff=true 不重复参与", handoffEligible({ ...autoConc, origin: { viaHandoff: true } }, { now }) === false);
check("auto-capture prompt 不参与 handoff", handoffEligible(autoCapFresh, { now }) === false);
check("普通人工记录不参与 handoff", handoffEligible(manualP4, { now }) === false);

// 蒸馏取材
check("P4→P3：人工 P4 可作源", distillIntakeEligible(manualP4, { level: 3 }) === true);
check("P4→P3：P5/P6 不因 priority>=4 被纳入", distillIntakeEligible(p5, { level: 3 }) === false && distillIntakeEligible(p6, { level: 3 }) === false);
check("P4→P3：auto-capture/过期/auto-conclusion/tool 均不参与", [autoCapFresh, autoCapExpired, autoConc, toolRec].every((r) => distillIntakeEligible(r, { level: 3 }) === false));
check("P3→P2：legacy 25 条可作源（精确值）", distillIntakeEligible(legacyP3, { level: 2 }) === true);
check("P3→P2：已确认 P3 可作源", distillIntakeEligible(confirmedP3, { level: 2 }) === true);
check("P3→P2：未确认候选不可作源", distillIntakeEligible(unconfirmedCand, { level: 2 }) === false && distillIntakeEligible(unconfirmedNoVerif, { level: 2 }) === false);
check("P3→P2：supersededBy 旧版本不可作源", distillIntakeEligible(supersededP3, { level: 2 }) === false);
check("P3→P2：kind 必须为 note", distillIntakeEligible({ ...confirmedP3, kind: "fact" }, { level: 2 }) === false);
check("P2→P1：已确认 P2 fact 可作源", distillIntakeEligible(confirmedP2, { level: 1 }) === true);
check("P2→P1：kind 错误排除", distillIntakeEligible(wrongKindP2, { level: 1 }) === false);
check("P2→P1：legacy 蒸馏事实可作源", distillIntakeEligible(manualDistilled, { level: 1 }) === true);
check("P1→P0 候选：已确认 P1 fact 可作源", distillIntakeEligible(confirmedP1, { level: 0 }) === true);
check("P1→P0 候选：P2/P3 不越级", distillIntakeEligible(confirmedP2, { level: 0 }) === false && distillIntakeEligible(confirmedP3, { level: 0 }) === false);
check("verification 精确值：legacy-unverified 不等于 unverified", verificationOf({ tags: ["distilled"] }) === "legacy-unverified" && verificationOf({ verification: "unverified" }) === "unverified");
check("显式 verification 保留 user-confirmed/auto-unverified", verificationOf({ verification: "user-confirmed" }) === "user-confirmed" && verificationOf({ verification: "auto-unverified" }) === "auto-unverified");

console.log(fail ? "\nCHANNEL MATRIX FAIL " + fail : "\nCHANNEL MATRIX OK");
process.exit(fail ? 1 : 0);
