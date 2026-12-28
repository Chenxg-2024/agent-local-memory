// Author: Ansel · Chen
// T403：目标/约束/范围/原话冲突 → 不自行拍板，澄清问题 + 七要素决策简报（门禁）；用户决定后收敛继续；取消记 canceled 不归档 accepted；未确认/模糊继续等待。
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGoalInput } from "../engine/goal-parser.mjs";
import { buildActiveGoal, loadActiveGoal, renderGoalBlock, GOAL_ACTIVE_META_KEY } from "../engine/goal-runtime.mjs";
import { validateQuestion, validateBrief } from "../engine/decision-grill.mjs";
import { longTermTextSha256 } from "../engine/longterm-memory.mjs";
import {
  constraintsConflict, detectGoalConflict, buildClarification, parseUserDecisionText, applyConflictDecision,
  activateGoalWithConflictCheck, recordPendingConflict, loadPendingConflict, resolveGoalConflict, resolveConflictFromUserText,
  isConfirmText, renderPendingConflictBlock, CONFLICT_META_KEY, CONFLICT_HISTORY_META_KEY, ALLOWED_DECISIONS,
} from "../engine/goal-conflict.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 240) : "")); if (!ok) fail++; };
const mkMem = () => {
  const m = new Map();
  return { m, getMeta: async (k) => (m.has(k) ? m.get(k) : undefined), setMeta: async (k, v) => { m.set(k, v); return true; }, flush: () => {} };
};
const P = (text, extra = {}) => parseGoalInput({ text, host: "opencode", channel: "user-direct", sessionId: "s-403", projectId: "p-403", ...extra });

try {
  // 1) 无现存 active：不冲突
  const pNull = P("/goal 完成 T403 冲突处理");
  const m0 = mkMem();
  const r0 = await activateGoalWithConflictCheck(m0, null, pNull, { now: 1000 });
  check("无现存 active 目标：detectGoalConflict 返回 conflict=false；activateGoalWithConflictCheck 正常激活（next=activate、goal 为 master active、不写 pending）",
    detectGoalConflict(null, pNull).conflict === false && r0.ok === true && r0.applied === false && r0.needsUserDecision === false && r0.next === "activate" && r0.goal && r0.goal.master === "master" && r0.goal.status === "active" && (await loadPendingConflict(m0)) === null,
    JSON.stringify({ next: r0.next, id: r0.goal && r0.goal.goalId }));

  // 2) 同目标重复 /goal：幂等不冲突
  const exGoal = buildActiveGoal(P("/goal 完成 T403 冲突处理\n\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过"), { now: 1000 });
  const pSame = P("/goal 完成 T403 冲突处理\n\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过");
  const cSame = detectGoalConflict(exGoal, pSame);
  const mSame = mkMem();
  const rSame = await activateGoalWithConflictCheck(mSame, exGoal, pSame, { now: 1001 });
  check("相同 /goal 重复：detectGoalConflict conflict=false；activateGoalWithConflictCheck 返回 next=keep-existing-same-goal、idempotent=true、goal.goalId 不变（不触 conflict-pending）",
    cSame.conflict === false && rSame.ok === true && rSame.conflict === false && rSame.idempotent === true && rSame.next === "keep-existing-same-goal" && rSame.goal.goalId === exGoal.goalId && (await loadPendingConflict(mSame)) === null,
    JSON.stringify({ conflict: cSame.conflict, next: rSame.next, sameId: rSame.goal.goalId === exGoal.goalId }));

  // 3) 目标冲突 + 澄清/七要素门禁
  const pNew = P("/goal 改为只做 T404 验收询问\n验收：验收提问通过");
  const pNewGoal = buildActiveGoal(pNew, { now: 1002 });
  const cObj = detectGoalConflict(exGoal, pNew);
  const clar = buildClarification(cObj, { existingGoal: exGoal, incomingGoal: pNewGoal, now: 1002 });
  const qOK = validateQuestion(clar.question), bOK = validateBrief(clar.brief);
  const md = clar.briefMarkdown || "";
  check("目标冲突 + 七要素门禁：types 含 objective；clarification ok、needsUserDecision、actionsBlocked、gate=seven-elements；question 通过 validateQuestion（5 档方案 A–E）、brief 通过 validateBrief；briefMarkdown 含七要素标题（是什么/为什么现在处理/多严重/方案有哪些/利弊/建议/未定）、A–E 档与“不决定的影响”",
    cObj.conflict === true && cObj.types.includes("objective") && clar.ok === true && clar.needsUserDecision === true && clar.actionsBlocked === true && clar.gate === "seven-elements" && clar.gateType === "conflict" && qOK.ok === true && bOK.ok === true && clar.question.options.length === 5 && clar.question.options[0].startsWith("A.") && clar.question.options[4].startsWith("E.") &&
    ["是什么", "为什么现在处理", "多严重", "方案有哪些", "利弊", "我的建议", "还没确定", "A.", "B.", "C.", "D.", "E.", "不决定的影响"].every((k) => md.includes(k)),
    JSON.stringify({ types: cObj.types, qOK, bOK, qErr: clar.questionErrors, bErr: clar.briefErrors, mdLen: md.length }));

  // 4) 约束冲突
  const pCons = P("/goal 完成 T403 冲突处理\n约束：可以写真实库\n约束：保持 P0 不变\n约束：先读台账\n验收：新验收");
  const cCons = detectGoalConflict(exGoal, pCons);
  check("约束冲突：相反极性且主体相近 → conflict=true 且 types 含 constraint（不得写真实库 vs 可以写真实库）；非互斥约束不同极性但主体无关（不得写内部路径 vs 先给结论）不冲突；同极性不冲突（必须保留 P0 vs 保持 P0 不变）；直接函数 constraintsConflict 断言 3 例",
    cCons.conflict === true && cCons.types.includes("constraint") && cCons.conflicts.some((x) => x.type === "constraint" && x.existing.includes("不得写真实库") && x.incoming.includes("可以写真实库")) &&
    constraintsConflict("不得写真实库", "可以写真实库") === true && constraintsConflict("不得写内部路径", "先给结论") === false && constraintsConflict("必须保留 P0", "保持 P0 不变") === false,
    JSON.stringify({ types: cCons.types, cons: cCons.conflicts.filter((x) => x.type === "constraint").map((x) => x.existing + " vs " + x.incoming) }));

  // 5) 范围冲突
  const pProj = P("/goal 完成 T403 冲突处理\n\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过", { projectId: "p-OTHER" });
  const pSess = P("/goal 完成 T403 会话范围差异目标\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过", { sessionId: "s-OTHER" });
  const pHost = P("/goal 完成 T403 冲突处理\n\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过", { host: "codex" });
  const pBlank = P("/goal 完成 T403 冲突处理\n\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过", { projectId: "", sessionId: "" });
  const pSessSame = P("/goal 完成 T403 冲突处理\n\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过", { sessionId: "s-NEW" });
  const cProj = detectGoalConflict(exGoal, pProj), cSess = detectGoalConflict(exGoal, pSess), cHost = detectGoalConflict(exGoal, pHost), cBlank = detectGoalConflict(exGoal, pBlank);
  const cSessSame = detectGoalConflict(exGoal, pSessSame);
  const mSess = mkMem();
  await mSess.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  const rSessSame = await activateGoalWithConflictCheck(mSess, exGoal, pSessSame, { now: 1500 });
  check("范围冲突：projectId 不同 → scope(projectId)；不同目标+sessionId 不同 → scope(sessionId)；host 不同 → scope(host)；单侧空范围不判冲突；且均不单独产生 objective（目标文本/原话哈希相同）；P3-5 同文本同哈希换会话重述 → conflict=false、幂等（next=keep-existing-same-goal、sessionUpdated=true、sessionId 更新为 s-NEW、revision 不变、不写 pending）",
    cProj.types.includes("scope") && cProj.conflicts.some((x) => x.type === "scope" && x.field === "projectId") && !cProj.types.includes("objective") &&
    cSess.conflicts.some((x) => x.type === "scope" && x.field === "sessionId") && cHost.conflicts.some((x) => x.type === "scope" && x.field === "host") && cBlank.conflict === false &&
    cSessSame.conflict === false && rSessSame.ok === true && rSessSame.idempotent === true && rSessSame.next === "keep-existing-same-goal" && rSessSame.sessionUpdated === true && rSessSame.goal.sessionId === "s-NEW" && rSessSame.goal.revision === exGoal.revision && (await loadPendingConflict(mSess)) === null,
    JSON.stringify({ proj: cProj.types, sess: cSess.types, host: cHost.types, blank: cBlank.conflict, sessSame: cSessSame.conflict, rSess: { idem: rSessSame.idempotent, next: rSessSame.next, sid: rSessSame.goal && rSessSame.goal.sessionId, rev: rSessSame.goal && rSessSame.goal.revision } }));

  // 6) 原话冲突
  const forgedParsed = { ok: true, kind: "user_goal", goal: { ...pNew.goal, quoteHash: "b".repeat(64) }, quotes: [{ source: "user_quote_direct", quoteHash: "", directUserChannel: false }], channel: "host-injected" };
  const cQuoteForge = detectGoalConflict(exGoal, forgedParsed);
  const sameIdDiff = { ok: true, kind: "user_goal", goal: { ...exGoal, quoteHash: "c".repeat(64) }, quotes: [{ source: "user_quote_direct", quoteHash: "a".repeat(64), directUserChannel: true }], channel: "user-direct" };
  const cQuoteSameId = detectGoalConflict(exGoal, sameIdDiff);
  check("原话冲突：非直接通道/无哈希却声称 user_quote_direct → quote 冲突（含 directUserChannel/hash 与 channel 原因）；同一 goalId 不同 quoteHash → quote 冲突；正常直接原话（同目标）不产生 quote 冲突",
    cQuoteForge.types.includes("quote") && cQuoteForge.conflicts.some((x) => x.type === "quote") && cQuoteSameId.types.includes("quote") && cQuoteSameId.conflicts.some((x) => x.type === "quote" && x.reason.includes("同一 goalId")) && cSame.types.includes("quote") === false && cSame.conflicts.some((x) => x.type === "quote") === false,
    JSON.stringify({ forge: cQuoteForge.conflicts.filter((x) => x.type === "quote").map((x) => x.reason), sameId: cQuoteSameId.conflicts.filter((x) => x.type === "quote").map((x) => x.reason) }));

  // 7) 冲突时不覆盖 active（门禁写入 pending + 七要素澄清）
  const m1 = mkMem();
  await m1.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  const rGate = await activateGoalWithConflictCheck(m1, exGoal, pNew, { now: 2000, actor: "user:opencode-prompt" });
  const activeAfter = await loadActiveGoal(m1);
  const pend = await loadPendingConflict(m1);
  check("冲突门禁不自行覆盖：activateGoalWithConflictCheck 返回 applied=false、needsUserDecision=true、actionsBlocked=true、next=await-user、conflict.types 非空、clarification.ok=true；meta:goal:active 仍为旧 goal（未改写）；meta:goal:conflict-pending 写入 event=goal.conflict.pending 且含 existing/incoming/conflict/clarification（briefMarkdown 七要素）",
    rGate.ok === true && rGate.applied === false && rGate.needsUserDecision === true && rGate.actionsBlocked === true && rGate.next === "await-user" && rGate.conflict.conflict === true && rGate.clarification.ok === true && activeAfter && activeAfter.goalId === exGoal.goalId && activeAfter.updatedAt === exGoal.updatedAt && pend && pend.event === "goal.conflict.pending" && pend.existingGoal.goalId === exGoal.goalId && pend.incomingGoal.goalId === pNewGoal.goalId && Array.isArray(pend.conflict.types) && pend.conflict.types.length > 0 && pend.clarification.briefMarkdown.includes("是什么"),
    JSON.stringify({ applied: rGate.applied, next: rGate.next, activeOld: activeAfter && activeAfter.goalId === exGoal.goalId, pendEvent: pend && pend.event }));

  // 8) 未确认/模糊/无 actor 决定不继续、不写库
  const rUnconf = await resolveGoalConflict(m1, { choice: "adopt-new", actor: "user:cli", userConfirmed: false });
  const rMaybe = await resolveGoalConflict(m1, { choice: "maybe", actor: "user:cli", userConfirmed: true });
  const rNoActor = await resolveGoalConflict(m1, { choice: "adopt-new", userConfirmed: true });
  const activeStill = await loadActiveGoal(m1);
  const pendStill = await loadPendingConflict(m1);
  check("未确认/模糊决定不继续：userConfirmed=false → DECISION_NOT_CONFIRMED/next=await-user；choice=maybe → INVALID_CHOICE；缺 actor → MISSING_ACTOR；三者 applied=false 且 active 仍旧 goal、pending 仍在、history 未写（不写库）",
    rUnconf.ok === false && rUnconf.code === "DECISION_NOT_CONFIRMED" && rUnconf.applied === false && rUnconf.next === "await-user" && rMaybe.ok === false && rMaybe.code === "INVALID_CHOICE" && rNoActor.ok === false && rNoActor.code === "MISSING_ACTOR" && activeStill.goalId === exGoal.goalId && activeStill.status === "active" && pendStill && pendStill.event === "goal.conflict.pending" && m1.m.get(CONFLICT_HISTORY_META_KEY) === undefined,
    JSON.stringify({ a: rUnconf.code, b: rMaybe.code, c: rNoActor.code, pend: !!pendStill }));

  // 9) 用户拍板 A 保留现有
  const rA = await resolveConflictFromUserText(m1, "A 保留现有目标", { actor: "user:cli", now: 3000 });
  const actA = await loadActiveGoal(m1);
  const histA = m1.m.get(CONFLICT_HISTORY_META_KEY);
  check("用户拍板 A 保留现有：resolveConflictFromUserText 解析 A → action=keep-existing、outcome=continue-existing、goal.goalId/status/revision 不变；resolution.event=goal.conflict.resolved 且 choice/actor/conflictTypes 记录；pending 清除；history 追加 1 条；active 读回旧目标",
    rA.ok === true && rA.choice === "keep-existing" && rA.action === "keep-existing" && rA.outcome === "continue-existing" && rA.goal.goalId === exGoal.goalId && rA.goal.status === "active" && rA.goal.revision === exGoal.revision && rA.resolution && rA.resolution.event === "goal.conflict.resolved" && rA.resolution.choice === "keep-existing" && rA.resolution.actor === "user:cli" && rA.resolution.conflictTypes.includes("objective") && (await loadPendingConflict(m1)) === null && Array.isArray(histA) && histA.length === 1 && histA[0].event === "goal.conflict.resolved" && actA.goalId === exGoal.goalId && actA.revision === exGoal.revision,
    JSON.stringify({ action: rA.action, outcome: rA.outcome, hist: Array.isArray(histA) ? histA.length : -1, types: rA.resolution && rA.resolution.conflictTypes }));

  // 10) adopt-new
  const m2 = mkMem();
  await m2.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m2, exGoal, pNew, { now: 2100 });
  const rB = await resolveConflictFromUserText(m2, "B 采用新目标", { actor: "user:cli", now: 3100 });
  const actB = await loadActiveGoal(m2);
  const supB = m2.m.get("meta:goal:superseded");
  const histB = m2.m.get(CONFLICT_HISTORY_META_KEY);
  check("用户拍板 B 采用新目标：action=adopt-new、goal.goalId=incoming（新目标）、status=active、master=master、revision=旧+1(=2)、supersedes=旧 goalId；meta:goal:superseded 记录 supersededBy 新 goalId；pending 清除；history 追加；active 读回新目标",
    rB.ok === true && rB.action === "adopt-new" && rB.outcome === "adopted-new" && rB.goal.goalId === pNewGoal.goalId && rB.goal.status === "active" && rB.goal.master === "master" && rB.goal.revision === 2 && rB.goal.supersedes === exGoal.goalId && supB && supB.supersededBy === pNewGoal.goalId && (await loadPendingConflict(m2)) === null && Array.isArray(histB) && histB.length === 1 && histB[0].choice === "adopt-new" && histB[0].supersededGoalId === exGoal.goalId && actB.goalId === pNewGoal.goalId && actB.revision === 2 && rB.resolution.actor === "user:cli",
    JSON.stringify({ action: rB.action, id: rB.goal && rB.goal.goalId, rev: rB.goal && rB.goal.revision, sup: supB && supB.supersededBy }));

  // 11) merge（默认保留现有约束 / 约束采用新）
  const m3 = mkMem();
  await m3.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m3, exGoal, pCons, { now: 2200 });
  const rC = await resolveConflictFromUserText(m3, "C 合并约束与验收", { actor: "user:cli", now: 3200 });
  const actC = await loadActiveGoal(m3);
  const expAccHash = longTermTextSha256(rC.goal.acceptance.join("\n"));
  const m4 = mkMem();
  await m4.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m4, exGoal, pCons, { now: 2200 });
  const rC2 = await resolveConflictFromUserText(m4, "C 合并 约束采用新", { actor: "user:cli", now: 3201 });
  check("用户拍板 C 合并：默认约束保留现有（保留 不得写真实库/保持 P0 不变，丢弃冲突 incoming 可以写真实库、追加 先读台账；droppedConflictingIncoming 记录；revision=旧+1=2；goalId/原话哈希保持旧；mergedFrom 含新 goalId；acceptanceHash 重算一致）；“C 合并 约束采用新”→ constraintResolution=adopt-new、约束改为 可以写真实库/保持 P0 不变、不含 不得写真实库",
    rC.ok === true && rC.action === "merge" && rC.outcome === "merged" && rC.goal.goalId === exGoal.goalId && rC.goal.goalText === exGoal.goalText && rC.goal.quoteHash === exGoal.quoteHash && rC.goal.revision === 2 && rC.goal.constraints.includes("不得写真实库") && rC.goal.constraints.includes("保持 P0 不变") && rC.goal.constraints.includes("先读台账") && !rC.goal.constraints.includes("可以写真实库") && Array.isArray(rC.resolution.droppedConflictingIncoming) && rC.resolution.droppedConflictingIncoming.includes("可以写真实库") && rC.resolution.constraintResolution === "keep-existing" && rC.goal.mergedFrom.includes(buildActiveGoal(pCons, { now: 2200 }).goalId) && rC.goal.acceptance.includes("新验收") && rC.goal.acceptanceHash === expAccHash && actC.goalId === exGoal.goalId && actC.revision === 2 && (await loadPendingConflict(m3)) === null &&
    rC2.ok === true && rC2.action === "merge" && rC2.resolution.constraintResolution === "adopt-new" && rC2.goal.constraints.includes("可以写真实库") && rC2.goal.constraints.includes("保持 P0 不变") && rC2.goal.constraints.includes("先读台账") && !rC2.goal.constraints.includes("不得写真实库"),
    JSON.stringify({ c1: rC.goal && rC.goal.constraints, drop: rC.resolution && rC.resolution.droppedConflictingIncoming, c2: rC2.goal && rC2.goal.constraints, cr: rC2.resolution && rC2.resolution.constraintResolution, accHashOk: rC.goal.acceptanceHash === expAccHash }));

  // 12) 用户取消：记 canceled 不归档 accepted；停注入
  const m5 = mkMem();
  await m5.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m5, exGoal, pNew, { now: 2300 });
  const rE = await resolveConflictFromUserText(m5, "E 取消目标", { actor: "user:cli", now: 3300 });
  const actE = await loadActiveGoal(m5);
  const histE = m5.m.get(CONFLICT_HISTORY_META_KEY);
  const pmap = new Map([[GOAL_ACTIVE_META_KEY, actE]]);
  const pctx = { storage: { get: async (k) => pmap.get(k), set: async (k, v) => { pmap.set(k, v); return true; }, remove: async (k) => { pmap.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpCanceled = await pluginHooks.buildGoalForCtx(pctx, { goalBudgetTokens: 512 }, null);
  check("用户取消目标：resolveConflictFromUserText E → action=cancel、outcome=canceled、goal.status=canceled、archived=false、无 accepted 状态/acceptedAt、cancelActor=user:cli；resolution.outcome=canceled 且 accepted=false；pending 清除；active 读回 canceled；插件 buildGoalForCtx 对 canceled 返回 null（停止注入）",
    rE.ok === true && rE.action === "cancel" && rE.outcome === "canceled" && rE.goal.status === "canceled" && rE.goal.archived === false && rE.goal.acceptedAt === undefined && rE.goal.cancelActor === "user:cli" && rE.resolution.outcome === "canceled" && rE.resolution.accepted === false && rE.resolution.archived === false && (await loadPendingConflict(m5)) === null && actE.status === "canceled" && Array.isArray(histE) && histE.length === 1 && gpCanceled === null,
    JSON.stringify({ st: rE.goal && rE.goal.status, arch: rE.goal && rE.goal.archived, acc: rE.goal && rE.goal.acceptedAt, gp: gpCanceled === null }));

  // 13) custom 与缺失文本
  const m6 = mkMem();
  await m6.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m6, exGoal, pNew, { now: 2400 });
  const rCustomEmpty = await resolveGoalConflict(m6, { choice: "custom", actor: "user:cli", userConfirmed: true, text: "   " });
  const pendC = await loadPendingConflict(m6);
  const rD = await resolveConflictFromUserText(m6, "D 先把范围缩到只读审计", { actor: "user:cli", now: 3400 });
  const rDBlock = renderGoalBlock(rD.goal, { maxTokens: 300 });
  const expDConsHash = longTermTextSha256(rD.goal.constraints.join("\n"));
  const rDConf = applyConflictDecision({ existingGoal: exGoal, incomingGoal: pNewGoal, conflict: cObj, decision: { choice: "custom", actor: "user:cli", userConfirmed: true, text: "可以写真实库", at: 3450 } });
  const rDConfBlock = renderGoalBlock(rDConf.goal, { maxTokens: 300 });
  check("用户自定义决定（P2-2 收敛 + r3 P3-2 冲突检测）：custom 缺文本 → CUSTOM_TEXT_REQUIRED（applied=false、pending 仍在、active 未变）；“D 先把范围缩到只读审计”→ action=custom、outcome=custom-applied、revision=旧+1(=2)、constraints 追加该文本并重算 constraintsHash 一致、goal.userDecision 记录、resolution.userDecision/addedConstraint 记录、pending 清除、目标块渲染“用户补充要求：…范围缩到只读审计…”且无“用户补充冲突”；“D 可以写真实库”与现有约束“不得写真实库”冲突 → goal.userDecisionConflict.conflicts=[“不得写真实库”]、resolution.userDecisionConflict 记录、目标块含“用户补充冲突：与“不得写真实库”冲突（待确认）”",
    rCustomEmpty.ok === false && rCustomEmpty.code === "CUSTOM_TEXT_REQUIRED" && rCustomEmpty.applied === false && pendC && pendC.event === "goal.conflict.pending" && rD.ok === true && rD.action === "custom" && rD.outcome === "custom-applied" && rD.goal.userDecision.includes("范围缩到只读审计") && rD.goal.goalId === exGoal.goalId && rD.goal.revision === (Number(exGoal.revision) || 1) + 1 && rD.goal.constraints.includes("先把范围缩到只读审计") && rD.goal.constraintsHash === expDConsHash && rD.goal.userDecisionConflict === null && rD.resolution.userDecision.includes("范围缩到只读审计") && rD.resolution.addedConstraint === true && (await loadPendingConflict(m6)) === null && rDBlock.text.includes("用户补充要求：") && rDBlock.text.includes("范围缩到只读审计") && !rDBlock.text.includes("用户补充冲突") &&
    rDConf.ok === true && rDConf.goal.userDecisionConflict && rDConf.goal.userDecisionConflict.conflicts.includes("不得写真实库") && rDConf.resolution.userDecisionConflict.includes("不得写真实库") && rDConfBlock.text.includes("用户补充冲突：与“不得写真实库”冲突（待确认）") && rDConfBlock.text.includes("用户补充要求：可以写真实库"),
    JSON.stringify({ empty: rCustomEmpty.code, action: rD.action, rev: rD.goal && rD.goal.revision, cons: rD.goal && rD.goal.constraints, ud: rD.goal && rD.goal.userDecision, blockHas: rDBlock.text.includes("用户补充要求："), conf: rDConf.goal.userDecisionConflict, confLine: rDConfBlock.text.split("\n").find((x) => x.startsWith("用户补充冲突")) }));

  // 14) 模糊/否定文本不匹配；无 pending 决定拒绝；解析别名
  const m7 = mkMem();
  await m7.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m7, exGoal, pNew, { now: 2500 });
  const tNeg = parseUserDecisionText("不采用新目标");
  const tHold = parseUserDecisionText("暂不取消");
  const tMaybe = parseUserDecisionText("maybe");
  const tMergeNew = parseUserDecisionText("C 合并 约束采用新");
  const tEngA = parseUserDecisionText("A couple of things…（保留现有）");
  const tEngE = parseUserDecisionText("E.g. 取消目标");
  const tEngD = parseUserDecisionText("D: something");
  const tMidMerge = parseUserDecisionText("先合并这两个分支");
  const tMidAdopt = parseUserDecisionText("我建议采用新的方案");
  const tR3a = parseUserDecisionText("合并 main 到 develop");
  const tR3b = parseUserDecisionText("合并一下这两个分支");
  const tR3c = parseUserDecisionText("自定义一个 hook 来处理");
  const tR3d = parseUserDecisionText("merge main into develop");
  const tR3e = parseUserDecisionText("C 语言的问题…");
  const tR3f = parseUserDecisionText("C 盘空间不足");
  const tPos1 = parseUserDecisionText("保留现有目标");
  const tPos2 = parseUserDecisionText("合并约束");
  const tPos2b = parseUserDecisionText("合并约束与验收");
  const tPos3 = parseUserDecisionText("自定义：加日志");
  const tConfirm1 = isConfirmText("确认");
  const tConfirm2 = isConfirmText("确认取消");
  const tConfirmNo1 = isConfirmText("不确认");
  const tConfirmNo2 = isConfirmText("暂不确认");
  const rNoMatch = await resolveConflictFromUserText(m7, "嗯 我再想想", { actor: "user:cli", now: 3500 });
  const pend7 = await loadPendingConflict(m7);
  const rNoPend = await resolveGoalConflict(mkMem(), { choice: "keep-existing", actor: "user:cli", userConfirmed: true });
  check("否定/模糊/普通指令不匹配（P2-1 + r3 P2-2/P3-1）：parseUserDecisionText 对 14 个反例（不采用新目标/暂不取消/maybe/A couple of things…（保留现有）/E.g. 取消目标/D: something/先合并这两个分支/我建议采用新的方案/合并 main 到 develop/合并一下这两个分支/自定义一个 hook 来处理/merge main into develop/C 语言的问题…/C 盘空间不足）均 matched=false；正例 保留现有目标→keep-existing、合并约束→merge、合并约束与验收→merge、自定义：加日志→custom（customText=加日志）；isConfirmText 确认/确认取消=true、不确认/暂不确认=false；别名“C 合并 约束采用新”→ merge+adopt-new；非决定文本 resolve → NO_USER_DECISION；无 pending → NO_PENDING_CONFLICT",
    tNeg.matched === false && tHold.matched === false && tMaybe.matched === false && tEngA.matched === false && tEngE.matched === false && tEngD.matched === false && tMidMerge.matched === false && tMidAdopt.matched === false && tR3a.matched === false && tR3b.matched === false && tR3c.matched === false && tR3d.matched === false && tR3e.matched === false && tR3f.matched === false &&
    tPos1.matched === true && tPos1.choice === "keep-existing" && tPos2.matched === true && tPos2.choice === "merge" && tPos2b.matched === true && tPos2b.choice === "merge" && tPos3.matched === true && tPos3.choice === "custom" && tPos3.customText === "加日志" &&
    tConfirm1 === true && tConfirm2 === true && tConfirmNo1 === false && tConfirmNo2 === false &&
    tMergeNew.matched === true && tMergeNew.choice === "merge" && tMergeNew.constraintResolution === "adopt-new" && rNoMatch.ok === false && rNoMatch.code === "NO_USER_DECISION" && rNoMatch.applied === false && pend7 && pend7.event === "goal.conflict.pending" && rNoPend.ok === false && rNoPend.code === "NO_PENDING_CONFLICT" && ALLOWED_DECISIONS.join(",") === "keep-existing,adopt-new,merge,cancel,custom",
    JSON.stringify({ neg: [tNeg, tHold, tMaybe, tEngA, tEngE, tEngD, tMidMerge, tMidAdopt, tR3a, tR3b, tR3c, tR3d, tR3e, tR3f].map((x) => x.matched), pos: [tPos1.choice, tPos2.choice, tPos2b.choice, tPos3.choice + ":" + tPos3.customText], conf: [tConfirm1, tConfirm2, tConfirmNo1, tConfirmNo2], merge: tMergeNew.choice + ":" + tMergeNew.constraintResolution }));

  // 15) 插件集成静态断言（r3）
  const lm = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  const orderOk = lm.indexOf("meta:goal:conflict-pending") < lm.indexOf("用户直接消息通道 /goal") && lm.indexOf("用户直接消息通道 /goal") > 0;
  check("插件 onPrompt/onContext 集成（静态，r3）：onPrompt pending 决定处理（resolveConflictFromUserText(memAdapter, text, …user:opencode-prompt、requireConfirm: true、needsConfirm 待确认日志）；/goal 分支走 activateGoalWithConflictCheck(memAdapter, prev, parsed, …) → needsUserDecision 冲突待拍板日志 / next=keep-existing-same-goal 幂等日志（revision/约束不变）/ 否则 sSet active；onContext 读 meta:goal:conflict-pending → recTokens/slotLeft=goalBudgetTokens(opts)-recTokens → applyGoalInjectionToSystem(event.system, gp, pendingConflict, {maxTokens, slotLeft}) + 冲突块日志（slotOverflow/confirmPending）；决定处理在 /goal 分支之前",
    lm.includes("meta:goal:conflict-pending") && lm.includes("resolveConflictFromUserText(memAdapter, text") && lm.includes("user:opencode-prompt") && lm.includes("requireConfirm: true") && lm.includes("rr.needsConfirm") && lm.includes("目标冲突决定待确认") && lm.includes("activateGoalWithConflictCheck(memAdapter, prev") && lm.includes("act.needsUserDecision") && lm.includes('act.next === "keep-existing-same-goal"') && lm.includes("sSet(ctx, gr.GOAL_ACTIVE_META_KEY, act.goal)") && lm.includes("目标冲突待用户拍板（不自行覆盖，七要素门禁）") && lm.includes("幂等：保留现有目标（revision/约束不变）") && lm.includes("目标冲突已按用户决定处理（七要素拍板记录）") && lm.includes('sGet(ctx, "meta:goal:conflict-pending")') && lm.includes("goalBudgetTokens(opts) - recTokens") && lm.includes("applyGoalInjectionToSystem(event.system, gp, pendingConflict,") && lm.includes("目标冲突待拍板块注入 system") && orderOk,
    JSON.stringify({ pending: lm.includes("meta:goal:conflict-pending"), act: lm.includes("activateGoalWithConflictCheck(memAdapter, prev"), idem: lm.includes('act.next === "keep-existing-same-goal"'), confirm: lm.includes("requireConfirm: true") && lm.includes("rr.needsConfirm"), sys: lm.includes("applyGoalInjectionToSystem(event.system, gp, pendingConflict,"), slot: lm.includes("goalBudgetTokens(opts) - recTokens"), order: orderOk }));

  // 16) P1-1：待拍板冲突简报块 renderPendingConflictBlock → system 注入 [agent-memory-goal-conflict]（替代旧目标块）；恢复无冲突后清旧冲突并回目标块
  const m8 = mkMem();
  await m8.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m8, exGoal, pNew, { now: 4000 });
  const pend8 = await loadPendingConflict(m8);
  const cb = renderPendingConflictBlock(pend8, { maxTokens: 300 });
  const cmap = new Map([[GOAL_ACTIVE_META_KEY, exGoal]]);
  const cctx = { storage: { get: async (k) => cmap.get(k), set: async (k, v) => { cmap.set(k, v); return true; }, remove: async (k) => { cmap.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpAct = await pluginHooks.buildGoalForCtx(cctx, { goalBudgetTokens: 512 }, null);
  const cb110 = renderPendingConflictBlock(pend8, { maxTokens: 110 });
  const sysSmall = [];
  const rSmall = pluginHooks.applyGoalInjectionToSystem(sysSmall, gpAct, pend8, { maxTokens: 10, slotLeft: 10 });
  const sysC = ["[agent-memory-goal]\n旧目标块应被清除"];
  const rc1 = pluginHooks.applyGoalInjectionToSystem(sysC, gpAct, pend8, { maxTokens: 300 });
  const txC1 = sysC.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  const rc2 = pluginHooks.applyGoalInjectionToSystem(sysC, gpAct, null, { maxTokens: 300 });
  const txC2 = sysC.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  check("P1-1 冲突澄清到达模型：renderPendingConflictBlock(pending) 返回 ≤300 tokens、marker=[agent-memory-goal-conflict]、text 含“/goal 冲突待拍板”、类型、现有/新 goalId、A/B/C/D/E 选项、“请向用户转述”与不决定影响；applyGoalInjectionToSystem(sys, gpAct, pend8) → kind=conflict、sys 含 [agent-memory-goal-conflict] 且旧 [agent-memory-goal] 被清除、无 notice；pend=null 再调用 → kind=goal、旧冲突块被清、恢复目标块（含 goalId）",
    cb.text && cb.tokens <= 300 && cb.marker === "[agent-memory-goal-conflict]" && cb.text.includes("/goal 冲突待拍板") && cb.text.includes("objective") && cb.text.includes(exGoal.goalId) && cb.text.includes(pNewGoal.goalId) && ["A 保留现有", "B 采用新目标", "C 合并", "D+自定义", "E 取消目标", "请向用户转述", "不决定的影响"].every((k) => cb.text.includes(k)) &&
    rc1.kind === "conflict" && rc1.applied === true && rc1.changed === true && txC1.includes("[agent-memory-goal-conflict]") && txC1.includes("请向用户转述") && !txC1.includes("[agent-memory-goal]\n旧目标块应被清除") && !txC1.includes("[agent-memory-goal-notice]") &&
    rc2.kind === "goal" && txC2.includes("[agent-memory-goal]") && txC2.includes(exGoal.goalId) && !txC2.includes("[agent-memory-goal-conflict]") && cb110.tokens <= 110 && cb110.capTokens === 110 && rSmall.kind === "conflict" && rSmall.slotOverflow === true && rSmall.tokens <= 40 && sysSmall.some((s) => { const tx = typeof s === "string" ? s : (s && s.text) || ""; return tx.includes("[agent-memory-goal-conflict]") && tx.includes("冲突待拍板"); }),
    JSON.stringify({ cb: { t: cb.tokens, marker: cb.marker, head: cb.text.slice(0, 60) }, rc1, rc2, hasConflict1: txC1.includes("[agent-memory-goal-conflict]"), hasGoal2: txC2.includes("[agent-memory-goal]"), conflictGone2: !txC2.includes("[agent-memory-goal-conflict]") }));

  // 17) P2-1 插件二次确认流：requireConfirm=true 时 cancel/adopt-new 需确认；A/C/D 直接生效
  const m9 = mkMem();
  await m9.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m9, exGoal, pNew, { now: 4100 });
  const rE1 = await resolveConflictFromUserText(m9, "E 取消目标", { actor: "user:opencode-prompt", requireConfirm: true, now: 5100 });
  const actE1 = await loadActiveGoal(m9);
  const pendE1 = await loadPendingConflict(m9);
  const histAfterE1 = m9.m.get(CONFLICT_HISTORY_META_KEY);
  const rE2 = await resolveConflictFromUserText(m9, "确认", { actor: "user:opencode-prompt", requireConfirm: true, now: 5101 });
  const actE2 = await loadActiveGoal(m9);
  const m10 = mkMem();
  await m10.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m10, exGoal, pNew, { now: 4200 });
  const rB1 = await resolveConflictFromUserText(m10, "B 采用新目标", { actor: "user:opencode-prompt", requireConfirm: true, now: 5200 });
  const actB1 = await loadActiveGoal(m10);
  const rB2 = await resolveConflictFromUserText(m10, "确认", { actor: "user:opencode-prompt", requireConfirm: true, now: 5201 });
  const m11 = mkMem();
  await m11.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m11, exGoal, pNew, { now: 4300 });
  const rAConf = await resolveConflictFromUserText(m11, "A 保留现有目标", { actor: "user:opencode-prompt", requireConfirm: true, now: 5300 });
  check("P2-1 插件二次确认：requireConfirm=true 时 E 取消 → needsConfirm、applied=false、pending.confirm.choice=cancel、active 仍 active、history 未写；回复“确认”→ applied=true、confirmed=true、action=cancel、status canceled；B 采用新 → needsConfirm（active 未变）→ 回复“确认”→ action=adopt-new、新 goal active、revision=2；A 保留现有不需确认直接生效",
    rE1.ok === true && rE1.needsConfirm === true && rE1.applied === false && rE1.choice === "cancel" && rE1.next === "await-confirm" && actE1.status === "active" && actE1.goalId === exGoal.goalId && pendE1 && pendE1.confirm && pendE1.confirm.choice === "cancel" && histAfterE1 === undefined &&
    rE2.ok === true && rE2.applied === true && rE2.confirmed === true && rE2.action === "cancel" && rE2.goal.status === "canceled" && actE2.status === "canceled" && (await loadPendingConflict(m9)) === null &&
    rB1.ok === true && rB1.needsConfirm === true && rB1.applied === false && rB1.choice === "adopt-new" && actB1.status === "active" && actB1.goalId === exGoal.goalId &&
    rB2.ok === true && rB2.applied === true && rB2.confirmed === true && rB2.action === "adopt-new" && rB2.goal.goalId === pNewGoal.goalId && rB2.goal.status === "active" && rB2.goal.revision === 2 &&
    rAConf.ok === true && rAConf.applied === true && rAConf.action === "keep-existing" && rAConf.needsConfirm === undefined,
    JSON.stringify({ e1: { nc: rE1.needsConfirm, ap: rE1.applied, act: actE1.status }, e2: { ap: rE2.applied, act: rE2.goal && rE2.goal.status }, b1: { nc: rB1.needsConfirm, ap: rB1.applied }, b2: { ap: rB2.applied, id: rB2.goal && rB2.goal.goalId }, a: { ap: rAConf.applied, nc: rAConf.needsConfirm } }));

  // 18) P3 修复：否定词边界；NO_ACTIVE_GOAL 不复活；merge adopt-new 多旧冲突全删；A+约束采用新显式忽略
  const m12 = mkMem();
  await m12.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m12, exGoal, pNew, { now: 4400 });
  await m12.setMeta(GOAL_ACTIVE_META_KEY, { ...exGoal, status: "canceled" });
  const rNoActive = await resolveGoalConflict(m12, { choice: "keep-existing", actor: "user:cli", userConfirmed: true });
  const act12 = await loadActiveGoal(m12);
  const pMulti = P("/goal 完成 T403 冲突处理\n约束：禁止改真实库\n约束：可以写真实库\n验收：冲突测试通过");
  const exMulti = { ...exGoal, constraints: ["不得写真实库", "禁止改真实库", "保持 P0 不变"], constraintsHash: longTermTextSha256(["不得写真实库", "禁止改真实库", "保持 P0 不变"].join("\n")) };
  const m13 = mkMem();
  await m13.setMeta(GOAL_ACTIVE_META_KEY, exMulti);
  const rAct = await activateGoalWithConflictCheck(m13, exMulti, pMulti, { now: 4500 });
  const rMergeMulti = await resolveConflictFromUserText(m13, "C 合并 约束采用新", { actor: "user:cli", now: 5500 });
  const rKeepIgn = applyConflictDecision({ existingGoal: exGoal, incomingGoal: pNewGoal, conflict: cObj, decision: { choice: "keep-existing", actor: "user:cli", userConfirmed: true, constraintResolution: "adopt-new", at: 5600 } });
  check("P3 修复：无需写测试 vs 不要写测试（同否定）不冲突、特别保留日志 vs 保留日志 不冲突；active 已 canceled 时 resolve 待拍板 → NO_ACTIVE_GOAL、pending 清空、active 仍 canceled（不复活）；merge 约束采用新 时 禁止改真实库 与 不得写真实库 两条旧冲突约束全部移除、保留 保持 P0 不变、采用 可以写真实库；A 保留现有搭配 约束采用新 → resolution.constraintResolutionIgnored=true 且有说明（非静默忽略）",
    constraintsConflict("无需写测试", "不要写测试") === false && constraintsConflict("特别保留日志", "保留日志") === false && constraintsConflict("不得写真实库", "可以写真实库") === true &&
    rNoActive.ok === false && rNoActive.code === "NO_ACTIVE_GOAL" && rNoActive.applied === false && (await loadPendingConflict(m12)) === null && act12.status === "canceled" &&
    rAct.ok === true && rAct.conflict && rAct.conflict.conflict === true && rMergeMulti.ok === true && rMergeMulti.action === "merge" && rMergeMulti.resolution.constraintResolution === "adopt-new" && !rMergeMulti.goal.constraints.includes("不得写真实库") && !rMergeMulti.goal.constraints.includes("禁止改真实库") && rMergeMulti.goal.constraints.includes("保持 P0 不变") && rMergeMulti.goal.constraints.includes("可以写真实库") &&
    rKeepIgn.ok === true && rKeepIgn.resolution.constraintResolutionIgnored === true && String(rKeepIgn.resolution.note || "").includes("仅在 C 合并档生效"),
    JSON.stringify({ noActive: rNoActive.code, mergeMulti: rMergeMulti.goal && rMergeMulti.goal.constraints, ign: rKeepIgn.resolution && rKeepIgn.resolution.constraintResolutionIgnored, cn: constraintsConflict("无需写测试", "不要写测试") }));
  // 19) r3 P2-1：待确认提示到达模型；确认词严格；普通消息/过期清除 confirm 且不生效
  const m14 = mkMem();
  await m14.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m14, exGoal, pNew, { now: 6100 });
  const rE3 = await resolveConflictFromUserText(m14, "E 取消目标", { actor: "user:opencode-prompt", requireConfirm: true, now: 6200 });
  const pendConf = await loadPendingConflict(m14);
  const cbConf = renderPendingConflictBlock(pendConf, { maxTokens: 300 });
  const tLoose1 = isConfirmText("好的，先看日志");
  const tLoose2 = isConfirmText("是，先看日志");
  const tShortOk = isConfirmText("好的");
  const rLoose = await resolveConflictFromUserText(m14, "好的，先看日志", { actor: "user:opencode-prompt", requireConfirm: true, now: 6201 });
  const actLoose = await loadActiveGoal(m14);
  const pendAfterLoose = await loadPendingConflict(m14);
  const rLateConfirm = await resolveConflictFromUserText(m14, "确认", { actor: "user:opencode-prompt", requireConfirm: true, now: 6202 });
  const actLate = await loadActiveGoal(m14);
  const m15 = mkMem();
  await m15.setMeta(GOAL_ACTIVE_META_KEY, exGoal);
  await activateGoalWithConflictCheck(m15, exGoal, pNew, { now: 6300 });
  const rE4 = await resolveConflictFromUserText(m15, "E 取消目标", { actor: "user:opencode-prompt", requireConfirm: true, now: 6400 });
  const pend4 = await loadPendingConflict(m15);
  await m15.setMeta(CONFLICT_META_KEY, { ...pend4, confirm: { ...pend4.confirm, at: 6400 } });
  const rExpired = await resolveConflictFromUserText(m15, "确认", { actor: "user:opencode-prompt", requireConfirm: true, now: 6400 + 600000 + 1 });
  const actExp = await loadActiveGoal(m15);
  const pendExp = await loadPendingConflict(m15);
  check("r3 P2-1 确认提示/严格确认/过期：E→needsConfirm 后 renderPendingConflictBlock 输出“待确认：确认取消当前目标？请直接回复“确认”生效”（confirmPending=true，≤300）；isConfirmText(“好的，先看日志”)===false、“是，先看日志”===false、“好的”===true；夹普通消息“好的，先看日志”→ 不生效（NO_USER_DECISION）、confirm 被清除、active 仍 active、history 未写；之后“确认”→ 不生效（NO_USER_DECISION，confirm 已清）；过期：confirm.at 距今 >10 分钟再发“确认”→ CONFIRM_EXPIRED、confirm 清除、active 仍 active、history 未写",
    rE3.needsConfirm === true && pendConf && pendConf.confirm && pendConf.confirm.choice === "cancel" && cbConf.confirmPending === true && cbConf.tokens <= 300 && cbConf.text.includes("待确认：") && cbConf.text.includes("确认取消当前目标") && cbConf.text.includes("请直接回复“确认”生效") &&
    tLoose1 === false && tLoose2 === false && tShortOk === true && rLoose.ok === false && rLoose.code === "NO_USER_DECISION" && actLoose.status === "active" && actLoose.goalId === exGoal.goalId && pendAfterLoose && pendAfterLoose.confirm === undefined && m14.m.get(CONFLICT_HISTORY_META_KEY) === undefined &&
    rLateConfirm.ok === false && rLateConfirm.code === "NO_USER_DECISION" && actLate.status === "active" &&
    rE4.needsConfirm === true && rExpired.ok === false && rExpired.code === "CONFIRM_EXPIRED" && rExpired.expired === true && rExpired.applied === false && actExp.status === "active" && pendExp && pendExp.confirm === undefined && m15.m.get(CONFLICT_HISTORY_META_KEY) === undefined,
    JSON.stringify({ conf: { t: cbConf.tokens, cp: cbConf.confirmPending, line: (cbConf.text.match(/待确认：[^\n]+/) || [""])[0].slice(0, 50) }, loose: [tLoose1, tLoose2, tShortOk], rLoose: rLoose.code, pendNoConfirm: pendAfterLoose && pendAfterLoose.confirm === undefined, late: rLateConfirm.code, expired: rExpired.code }));

  // 20) r3 P2-3：C 合并后的目标在新会话重发同目标 → 引擎幂等仅更新 sessionId，revision/合并约束/mergedFrom 保留；插件走 activateGoalWithConflictCheck（静态）
  const mergedGoal = rC.goal;
  const pSameNewSess = P("/goal 完成 T403 冲突处理\n约束：不得写真实库\n约束：保持 P0 不变\n验收：冲突测试通过", { sessionId: "s-NEW2" });
  const cMerged = detectGoalConflict(mergedGoal, pSameNewSess);
  const m16 = mkMem();
  await m16.setMeta(GOAL_ACTIVE_META_KEY, mergedGoal);
  const rMerged = await activateGoalWithConflictCheck(m16, mergedGoal, pSameNewSess, { now: 7000 });
  const actMerged = await loadActiveGoal(m16);
  const lm2 = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  check("r3 P2-3 插件重发同目标幂等不丢收敛：对 C 合并结果（revision=2、constraints 含 先读台账/保持 P0 不变、mergedFrom 非空）在新会话重发同文本 → detectGoalConflict conflict=false；activateGoalWithConflictCheck（插件 /goal 同函数）→ idempotent=true、sessionUpdated=true、next=keep-existing-same-goal、goal.sessionId=s-NEW2、revision 仍 2、constraints 保留 先读台账/保持 P0 不变、mergedFrom 保留、active 写回同样保留 revision 2 与合并约束（不归 1、不丢合并结果）；local-memory.ts 静态断言 /goal 分支调 activateGoalWithConflictCheck(memAdapter, prev…) 并按 needsUserDecision / keep-existing-same-goal / sSet active 分支处理（不再用 gr.buildActiveGoal 直接覆盖）",
    cMerged.conflict === false && rMerged.ok === true && rMerged.idempotent === true && rMerged.sessionUpdated === true && rMerged.next === "keep-existing-same-goal" && rMerged.goal.goalId === mergedGoal.goalId && rMerged.goal.revision === 2 && rMerged.goal.sessionId === "s-NEW2" && rMerged.goal.constraints.includes("先读台账") && rMerged.goal.constraints.includes("保持 P0 不变") && Array.isArray(rMerged.goal.mergedFrom) && rMerged.goal.mergedFrom.length >= 1 && actMerged.revision === 2 && actMerged.constraints.includes("先读台账") && actMerged.sessionId === "s-NEW2" &&
    lm2.includes("activateGoalWithConflictCheck(memAdapter, prev") && lm2.includes("act.needsUserDecision") && lm2.includes('act.next === "keep-existing-same-goal"') && lm2.includes("sSet(ctx, gr.GOAL_ACTIVE_META_KEY, act.goal)") && !lm2.includes("const ag = gr.buildActiveGoal(parsed"),
    JSON.stringify({ c: cMerged.conflict, r: { idem: rMerged.idempotent, sessUpd: rMerged.sessionUpdated, rev: rMerged.goal && rMerged.goal.revision, cons: rMerged.goal && rMerged.goal.constraints, sid: rMerged.goal && rMerged.goal.sessionId, mf: rMerged.goal && rMerged.goal.mergedFrom && rMerged.goal.mergedFrom.length }, act: { rev: actMerged.revision, sid: actMerged.sessionId }, static: lm2.includes("activateGoalWithConflictCheck(memAdapter, prev") }));

} finally {
}
console.log(fail === 0 ? "\nT403 GOAL CONFLICT OK" : "\nT403 GOAL CONFLICT FAIL " + fail);
process.exitCode = fail ? 1 : 0;
