// Author: Ansel · Chen
// T404：主动验收询问/确认判据/goal_complete accepted/停注入/归档快照；取消两层（归属校验、cancel_requested、层 A 围栏 ≤10s、层 B 心跳 5s 安全点、分支 join 终态 canceled 不归档 accepted）；误接受恢复 goal_reopen（保留 accepted 审计、revision+1、重新注入）；MCP 4 工具；T403 r3 P3 修复。
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseGoalInput } from "../engine/goal-parser.mjs";
import { buildActiveGoal, renderGoalBlock, activateGoal } from "../engine/goal-runtime.mjs";
import { parseUserDecisionText, activateGoalWithConflictCheck, CONFLICT_HISTORY_META_KEY } from "../engine/goal-conflict.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import { TOOLS, createDispatcher } from "../engine/mcp-core.mjs";
import * as gl from "../engine/goal-lifecycle.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 260) : "")); if (!ok) fail++; };
const mkMem = () => {
  const m = new Map();
  return { m, getMeta: async (k) => (m.has(k) ? m.get(k) : undefined), setMeta: async (k, v) => { m.set(k, v); return true; }, flush: () => {} };
};
const P = (text, extra = {}) => parseGoalInput({ text, host: "opencode", channel: "user-direct", sessionId: "s-404", projectId: "p-404", ...extra });
const mkGoal = (text = "/goal 完成 T404 验收与取消生命周期\n约束：不得写真实库\n验收：全链路通过", extra = {}) => buildActiveGoal(P(text, extra), { now: 1000 });
const tmp = mkdtempSync(join(tmpdir(), "t404-life-"));

try {
  // 1) askAcceptance：active → awaiting_acceptance，停注入；prompt 绑定 goalId/revision；重复幂等
  const g1 = mkGoal();
  const m1 = mkMem(); await m1.setMeta("meta:goal:active", g1);
  const ask1 = await gl.askAcceptance(m1, { actor: "assistant", now: 2000 });
  const ask2 = await gl.askAcceptance(m1, { now: 2100 });
  const map1 = new Map([["meta:goal:active", ask1.goal]]);
  const pctx1 = { storage: { get: async (k) => map1.get(k), set: async (k, v) => { map1.set(k, v); return true; }, remove: async (k) => { map1.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpAwait = await pluginHooks.buildGoalForCtx(pctx1, { goalBudgetTokens: 512 }, null);
  const askNo = await gl.askAcceptance(mkMem(), { now: 2200 });
  check("askAcceptance：active 目标 → awaiting_acceptance，acceptanceAsked={goalId,revision:1,at:2000,actor:assistant}，prompt 含“是否验收合格/达成目标”、goalId、rev 1、“模糊/反问不算确认”；重复 ask 幂等 alreadyAsked；无活动目标 → NO_ACTIVE_GOAL；插件 buildGoalForCtx 对 awaiting_acceptance 返回 null（停注入）",
    ask1.ok === true && ask1.status === "awaiting_acceptance" && ask1.asked.goalId === g1.goalId && ask1.asked.revision === 1 && ask1.asked.at === 2000 && ask1.asked.actor === "assistant" && ask1.prompt.includes("是否验收合格/达成目标") && ask1.prompt.includes(g1.goalId) && ask1.prompt.includes("rev 1") && ask1.prompt.includes("模糊/反问不算确认") &&
    ask2.ok === true && ask2.alreadyAsked === true && ask2.status === "awaiting_acceptance" && gpAwait === null && askNo.ok === false && askNo.code === "NO_ACTIVE_GOAL",
    JSON.stringify({ status: ask1.status, asked: ask1.asked, already: ask2.alreadyAsked, gp: gpAwait === null, no: askNo.code }));

  const awaiting = ask1.goal;

  // 2) 确认判据：明确肯定语义（验收合格/达成目标/通过/可以了/accept 等）+ 已询问
  const affirmTexts = ["验收合格", "达成目标", "通过", "可以了", "验收通过", "目标达成", "accept", "通过。"];
  const affirmRes = affirmTexts.map((t) => gl.parseAcceptanceReply(t, { goal: awaiting, asked: awaiting.acceptanceAsked, goalId: g1.goalId, revision: 1, now: 2500 }));
  check("确认判据（明确肯定）：验收合格/达成目标/通过/可以了/验收通过/目标达成/accept/通过。 均在“已询问+绑定 goalId+revision”下 confirmed=true（reason=explicit-affirmative）",
    affirmRes.every((r) => r.confirmed === true && r.reason === "explicit-affirmative" && r.goalId === g1.goalId && r.revision === 1),
    JSON.stringify(affirmRes.map((r) => r.confirmed + ":" + r.matched)));

  // 3) 模糊/反问/否定/子命令不算确认
  const badTexts = ["还行吧", "应该可以", "可能通过", "差不多", "再看看", "你觉得呢", "可以了吗？", "是否验收合格？", "通过了吗", "不通过", "没达成", "不算", "行不行", "？", "验收合格吗", "我不认为验收合格", "不是验收合格，只是测试通过", "还没到验收合格的程度", "可以了吧", "通过，但还有两个小问题没改"];
  const badRes = badTexts.map((t) => gl.parseAcceptanceReply(t, { goal: awaiting, asked: awaiting.acceptanceAsked, goalId: g1.goalId, revision: 1, now: 2500 }));
  const subRes = ["/goal done", "/goal accept"].map((t) => gl.parseAcceptanceReply(t, { goal: awaiting, asked: awaiting.acceptanceAsked, goalId: g1.goalId, revision: 1, now: 2500 }));
  check("确认判据（模糊/反问/否定/保留语/子命令不算，r2 P2-1）：20 例（原 15 例 + 我不认为验收合格/不是验收合格，只是测试通过/还没到验收合格的程度/可以了吧/通过，但还有两个小问题没改）全部 confirmed=false（问句→question-not-confirmation；否定/保留/模糊→vague-or-negative；其它 not-explicit-affirmative）；/goal done、/goal accept 不算确认（reason=goal-subcommand-not-confirmation）",
    badRes.every((r) => r.confirmed === false) && badRes.some((r) => r.reason === "question-not-confirmation") && badRes.some((r) => r.reason === "vague-or-negative") && subRes.every((r) => r.confirmed === false && r.reason === "goal-subcommand-not-confirmation"),
    JSON.stringify(badRes.map((r, i) => badTexts[i] + "=" + r.reason)));

  // 4) 未询问不算 + 绑定不匹配不算
  const notAskedGoal = { ...g1, status: "active" };
  const rNotAsked = gl.parseAcceptanceReply("验收合格", { goal: notAskedGoal, asked: null, goalId: g1.goalId, revision: 1, now: 2500 });
  const rWrongId = gl.parseAcceptanceReply("验收合格", { goal: awaiting, asked: awaiting.acceptanceAsked, goalId: "goal-other", revision: 1, now: 2500 });
  const rWrongRev = gl.parseAcceptanceReply("验收合格", { goal: awaiting, asked: awaiting.acceptanceAsked, goalId: g1.goalId, revision: 2, now: 2500 });
  check("确认判据（未询问/绑定不匹配）：active 未询问时“验收合格”confirmed=false（acceptance-not-asked）；goalId 不匹配 → false；revision 不匹配 → false（revision-mismatch）",
    rNotAsked.confirmed === false && rNotAsked.reason === "acceptance-not-asked" && rWrongId.confirmed === false && rWrongId.reason === "acceptance-not-asked" && rWrongRev.confirmed === false && rWrongRev.reason === "revision-mismatch",
    JSON.stringify({ na: rNotAsked.reason, wid: rWrongId.reason, wrev: rWrongRev.reason }));

  // 5) completeGoal 拒绝路径（模糊/非授权/userConfirmed=false/错误 goalId/revision/未询问）不写库
  const mRej = mkMem(); await mRej.setMeta("meta:goal:active", awaiting);
  const rRejVague = await gl.completeGoal(mRej, { goalId: g1.goalId, revision: 1, actor: "user:cli", text: "还行吧", now: 2600 });
  const rRejAgent = await gl.completeGoal(mRej, { goalId: g1.goalId, revision: 1, actor: "agent:worker", text: "验收合格", now: 2601 });
  const rRejUnconf = await gl.completeGoal(mRej, { goalId: g1.goalId, revision: 1, actor: "user:cli", userConfirmed: false, text: "验收合格", now: 2602 });
  const rRejId = await gl.completeGoal(mRej, { goalId: "goal-other", revision: 1, actor: "user:cli", text: "验收合格", now: 2603 });
  const rRejRev = await gl.completeGoal(mRej, { goalId: g1.goalId, revision: 2, actor: "user:cli", text: "验收合格", now: 2604 });
  const mNoAsk = mkMem(); await mNoAsk.setMeta("meta:goal:active", g1);
  const rRejNoAsk = await gl.completeGoal(mNoAsk, { goalId: g1.goalId, revision: 1, actor: "user:cli", text: "验收合格", now: 2605 });
  const stRej = await mRej.getMeta("meta:goal:active");
  check("goal_complete 拒绝路径不写库：模糊 → CONFIRMATION_NOT_VALID；agent actor → UNAUTHORIZED_CONFIRM；userConfirmed=false → CONFIRMATION_NOT_VALID；错误 goalId → GOAL_MISMATCH；错误 revision → REVISION_MISMATCH；未询问（active）→ ACCEPTANCE_NOT_ASKED；active 仍 awaiting、archive 未写",
    rRejVague.ok === false && rRejVague.code === "CONFIRMATION_NOT_VALID" && rRejAgent.code === "UNAUTHORIZED_CONFIRM" && rRejUnconf.code === "CONFIRMATION_NOT_VALID" && rRejId.code === "GOAL_MISMATCH" && rRejRev.code === "REVISION_MISMATCH" && rRejNoAsk.code === "ACCEPTANCE_NOT_ASKED" && stRej.status === "awaiting_acceptance" && (await mRej.getMeta("meta:goal:archive")) === undefined,
    JSON.stringify({ vague: rRejVague.code, agent: rRejAgent.code, unconf: rRejUnconf.code, id: rRejId.code, rev: rRejRev.code, noask: rRejNoAsk.code }));

  // 6) 全链路 accepted：ask → completeGoal → accepted/归档快照/停注入/历史
  const m2 = mkMem(); await m2.setMeta("meta:goal:active", g1);
  const askOk = await gl.askAcceptance(m2, { now: 3000 });
  const done = await gl.completeGoal(m2, { goalId: g1.goalId, revision: 1, actor: "user:cli", text: "验收合格", now: 3100 });
  const act2 = await m2.getMeta("meta:goal:active");
  const arch2 = await m2.getMeta("meta:goal:archive");
  const hist2 = await gl.getGoalHistory(m2);
  const snap2 = arch2 && arch2.snapshots && arch2.snapshots[0];
  const map2 = new Map([["meta:goal:active", act2]]);
  const pctx2 = { storage: { get: async (k) => map2.get(k), set: async (k, v) => { map2.set(k, v); return true; }, remove: async (k) => { map2.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpAcc = await pluginHooks.buildGoalForCtx(pctx2, { goalBudgetTokens: 512 }, null);
  check("全链路 accepted：ask→completeGoal(验收合格)→status=accepted、archived=true、stopInjection=true、phasePath=[P2-CONFIRM,P2-CANCEL]；acceptedAt/acceptedBy=user:cli/acceptedRevision=1；归档快照 meta:goal:archive.snapshots[0] 含 goalId/revision/constraints/acceptance/quoteHash/acceptedAt/acceptedBy/phasePath；history 含 goal.acceptance.asked 与 goal.accepted（checkpoint=P2-CANCEL、snapshotSaved=true、phasePath）；插件 buildGoalForCtx 返回 null（停止注入）",
    askOk.ok === true && done.ok === true && done.status === "accepted" && done.archived === true && done.archivedAt === 3100 && done.stopInjection === true && JSON.stringify(done.phasePath) === JSON.stringify(["P2-CONFIRM", "P2-CANCEL"]) && act2.status === "accepted" && act2.acceptedAt === 3100 && act2.acceptedBy === "user:cli" && act2.acceptedRevision === 1 && act2.archived === true &&
    snap2 && snap2.goalId === g1.goalId && snap2.revision === 1 && snap2.snapshot.goal.constraints.includes("不得写真实库") && snap2.snapshot.goal.acceptance.includes("全链路通过") && snap2.snapshot.goal.quoteHash === g1.quoteHash && snap2.snapshot.acceptedAt === 3100 && snap2.snapshot.acceptedBy === "user:cli" && JSON.stringify(snap2.phasePath) === JSON.stringify(["P2-CONFIRM", "P2-CANCEL"]) &&
    hist2.some((e) => e.event === "goal.acceptance.asked" && e.goalId === g1.goalId) && hist2.some((e) => e.event === "goal.accepted" && e.checkpoint === "P2-CANCEL" && e.snapshotSaved === true && JSON.stringify(e.phasePath) === JSON.stringify(["P2-CONFIRM", "P2-CANCEL"])) && gpAcc === null,
    JSON.stringify({ st: done.status, arch: done.archived, phase: done.phasePath, snap: snap2 && { gid: snap2.goalId, rev: snap2.revision }, gpNull: gpAcc === null, hist: hist2.map((e) => e.event) }));

  // 7) accepted 后取消拒绝（提示 goal_reopen）
  const rCancelAcc = await gl.requestCancel(m2, { goalId: g1.goalId, actor: "user:cli", now: 3200 });
  const cAcc = await gl.isGoalFenced(m2, g1.goalId);
  check("accepted 后取消拒绝：requestCancel → GOAL_ALREADY_ACCEPTED、applied=false、hint 提示用 goal_reopen；审计 goal.cancel.denied 写入 history；未写 cancel 记录/fenced=false；active 仍 accepted",
    rCancelAcc.ok === false && rCancelAcc.code === "GOAL_ALREADY_ACCEPTED" && rCancelAcc.applied === false && String(rCancelAcc.hint || "").includes("goal_reopen") && rCancelAcc.audit && rCancelAcc.audit.event === "goal.cancel.denied" && (await gl.getGoalHistory(m2)).some((e) => e.event === "goal.cancel.denied" && e.code === "GOAL_ALREADY_ACCEPTED") && cAcc.fenced === false && (await m2.getMeta("meta:goal:active")).status === "accepted",
    JSON.stringify({ code: rCancelAcc.code, hint: rCancelAcc.hint && rCancelAcc.hint.slice(0, 30), fenced: cAcc.fenced }));

  // 8) 授权 actor 识别
  const authT = ["user:cli", "user:gui", "user:mcp", "user:opencode-prompt", "master", "owner"].map((a) => gl.isUserAuthorizedActor(a));
  const authF = ["agent:worker", "model:self", "worker:b1", "", "assistant"].map((a) => gl.isUserAuthorizedActor(a));
  check("授权 actor 识别（同用户授权通道）：user:cli/user:gui/user:mcp/user:opencode-prompt/master/owner=true；agent:worker/model:self/worker:b1/空/assistant=false",
    authT.every(Boolean) && authF.every((x) => x === false), JSON.stringify({ t: authT, f: authF }));

  // 9) 取消权限拒绝 + 归属/错误 goalId/revision/无 active 拒绝并审计
  const m3 = mkMem(); const g3 = mkGoal(); await m3.setMeta("meta:goal:active", g3);
  const rUnauth = await gl.requestCancel(m3, { goalId: g3.goalId, actor: "agent:worker", issuedBy: { sessionId: "s-404" }, now: 4000 });
  const rIdBad = await gl.requestCancel(m3, { goalId: "goal-other", actor: "user:cli", now: 4001 });
  const rRevBad = await gl.requestCancel(m3, { goalId: g3.goalId, revision: 2, actor: "user:cli", now: 4002 });
  const rNoActive = await gl.requestCancel(mkMem(), { goalId: g3.goalId, actor: "user:cli", now: 4003 });
  const h3 = await gl.getGoalHistory(m3);
  check("取消归属/权限校验（master/账本入口）：非授权 actor（agent:worker）→ UNAUTHORIZED_CANCEL + 审计 goal.cancel.denied + active 仍 active + 未写 cancel/fenced=false；错误 goalId → GOAL_MISMATCH+审计；错误 revision → REVISION_MISMATCH+审计；无 active → NO_ACTIVE_GOAL+审计",
    rUnauth.ok === false && rUnauth.code === "UNAUTHORIZED_CANCEL" && rUnauth.applied === false && rUnauth.audit.event === "goal.cancel.denied" && String(rUnauth.audit.reason).includes("non-user-channel") && rUnauth.requiresUserChannel === true && rUnauth.actorDeclaredBy === "agent:worker" && (await m3.getMeta("meta:goal:active")).status === "active" && (await m3.getMeta("meta:goal:cancel")) === undefined && (await gl.isGoalFenced(m3, g3.goalId)).fenced === false &&
    rIdBad.code === "GOAL_MISMATCH" && rIdBad.audit.event === "goal.cancel.denied" && rRevBad.code === "REVISION_MISMATCH" && rNoActive.code === "NO_ACTIVE_GOAL" &&
    h3.filter((e) => e.event === "goal.cancel.denied").length >= 3,
    JSON.stringify({ unauth: rUnauth.code, id: rIdBad.code, rev: rRevBad.code, no: rNoActive.code, denials: h3.filter((e) => e.event === "goal.cancel.denied").length }));

  // 10) 非发起会话取消（跨会话）→ 入口代写 cancel_requested
  const m4 = mkMem(); const g4 = mkGoal(); await m4.setMeta("meta:goal:active", g4);
  const rCross = await gl.requestCancel(m4, { goalId: g4.goalId, revision: 1, actor: "user:cli", issuedBy: { sessionId: "s-OTHER", host: "codex", channel: "prompt" }, reason: "跨会话取消", now: 5000 });
  const act4 = await m4.getMeta("meta:goal:active");
  const can4 = await m4.getMeta("meta:goal:cancel");
  check("非发起会话取消：goal.sessionId=s-404，取消命令由 s-OTHER/codex 发出（actor=user:cli 用户授权通道）→ 入口校验归属后代写 cancel_requested（crossSession=true、issuedBy.sessionId=s-OTHER、cancelRequestedAt=5000、active.status=cancel_requested）",
    rCross.ok === true && rCross.alreadyRequested === false && rCross.status === "cancel_requested" && rCross.crossSession === true && rCross.cancel.issuedBy.sessionId === "s-OTHER" && rCross.cancel.issuedBy.host === "codex" && rCross.cancel.crossSession === true && act4.status === "cancel_requested" && act4.cancelRequestedAt === 5000 && can4.status === "cancel_requested" && can4.crossSession === true,
    JSON.stringify({ cross: rCross.crossSession, issued: rCross.cancel && rCross.cancel.issuedBy, st: act4.status }));

  // 11) 层 A 账本围栏 ≤10s：立即生效 + 拒绝新事件/写入 + 审计
  const m5 = mkMem(); const g5 = mkGoal(); await m5.setMeta("meta:goal:active", g5);
  const rFence = await gl.requestCancel(m5, { goalId: g5.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 6000 });
  const fenceInfo = await gl.isGoalFenced(m5, g5.goalId);
  const evReject1 = await gl.appendGoalEvent(m5, { goalId: g5.goalId, type: "branch.progress", branchId: "b1", at: 6000 });
  const evReject2 = await gl.appendGoalEvent(m5, { goalId: g5.goalId, type: "tool.call", branchId: "b1", at: 6001 });
  const evOther = await gl.appendGoalEvent(m5, { goalId: "goal-unrelated", type: "branch.progress", branchId: "b9", at: 6002 });
  const led5 = await gl.getGoalLedger(m5);
  const hist5 = await gl.getGoalHistory(m5);
  check("层 A 账本围栏 ≤10s：requestCancel(now=6000) → fence{requestedAt:6000,fencedAt:6000,fenceEffectiveMs:0,deadlineAt:16000,maxMs:10000,guaranteedWithinMax:true}（fencedAt-requestedAt=0≤10000 确定性断言）；isGoalFenced=true；之后 branch.progress/tool.call 新事件被拒（ok=false, code=GOAL_FENCED）并写审计 goal.ledger.rejected_fenced；不得进入 ledger；其它目标事件不受影响（ok=true）；ledger 含 goal.cancel.requested",
    rFence.ok === true && rFence.fence.requestedAt === 6000 && rFence.fence.fencedAt === 6000 && rFence.fence.fenceEffectiveMs === 0 && rFence.fence.deadlineAt === 16000 && rFence.fence.maxMs === 10000 && rFence.fence.guaranteedWithinMax === true && (rFence.fence.fencedAt - rFence.fence.requestedAt) <= 10000 && fenceInfo.fenced === true && fenceInfo.fencedAt === 6000 &&
    evReject1.ok === false && evReject1.code === "GOAL_FENCED" && evReject1.audit.event === "goal.ledger.rejected_fenced" && evReject2.ok === false && evReject2.code === "GOAL_FENCED" && evOther.ok === true && !led5.some((e) => e.goalId === g5.goalId && (e.type === "branch.progress" || e.type === "tool.call")) && led5.some((e) => e.type === "goal.cancel.requested") && hist5.filter((e) => e.event === "goal.ledger.rejected_fenced").length === 2,
    JSON.stringify({ fence: rFence.fence && { req: rFence.fence.requestedAt, fen: rFence.fence.fencedAt, eff: rFence.fence.fenceEffectiveMs, max: rFence.fence.maxMs }, r1: evReject1.code, r2: evReject2.code, other: evOther.ok, led: led5.map((e) => e.type) }));

  // 12) 账本事件幂等（T405 预埋）：同 eventId 不双写
  const evA = await gl.appendGoalEvent(m5, { goalId: "goal-idem", type: "branch.progress", branchId: "b1", dedupeKey: "k1", at: 6100 });
  const evA2 = await gl.appendGoalEvent(m5, { goalId: "goal-idem", type: "branch.progress", branchId: "b1", dedupeKey: "k1", at: 6101 });
  const evB = await gl.appendGoalEvent(m5, { goalId: "goal-idem", type: "branch.progress", branchId: "b1", dedupeKey: "k2", at: 6102 });
  const ledIdem = (await gl.getGoalLedger(m5)).filter((e) => e.goalId === "goal-idem");
  check("账本事件幂等键（T405 预埋）：相同 goalId+type+branchId+dedupeKey 生成同 eventId → 第二次 duplicate=true/skipped=true 不双写；不同 dedupeKey 正常追加；ledger 中 goal-idem 事件数=2",
    evA.ok === true && evA.duplicate === false && evA2.ok === true && evA2.duplicate === true && evA2.skipped === true && evA2.eventId === evA.eventId && evB.ok === true && evB.duplicate === false && ledIdem.length === 2,
    JSON.stringify({ a: evA.eventId, a2: evA2.eventId, dup: evA2.duplicate, n: ledIdem.length }));

  // 13) 层 B 安全点（短任务）：心跳 5s，安全点停手并上报 canceled，观测时延
  const m6 = mkMem(); const g6 = mkGoal(); await m6.setMeta("meta:goal:active", g6);
  const hbPre = await gl.branchHeartbeat(m6, { goalId: g6.goalId, branchId: "b1", now: 6500, activeWork: "short-task" });
  await gl.requestCancel(m6, { goalId: g6.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 7000 });
  const hbShort = await gl.branchHeartbeat(m6, { goalId: g6.goalId, branchId: "b1", now: 7000 + 1500, activeWork: "short-task", interruptible: false, sideEffects: false });
  check("层 B 分支心跳/安全点（短任务）：未取消时 heartbeat → fenced=false、shouldStop=false、action=continue、allowNewToolCalls/allowLaterWrites=true、heartbeatMs=5000；cancel_requested(7000) 后心跳（now=8500）→ fenced=true、shouldStop=true、action=stop-at-safe-point、allowNewToolCalls=false、allowLaterWrites=false、stopDeferred=false、mayExceed10s=false、observedStopDelayMs=1500、report.kind=branch.canceled、latencyObservation.guaranteedWithin10s=true（沙盘短任务观测值）",
    hbPre.ok === true && hbPre.fenced === false && hbPre.shouldStop === false && hbPre.action === "continue" && hbPre.allowNewToolCalls === true && hbPre.allowLaterWrites === true && hbPre.heartbeatMs === 5000 &&
    hbShort.ok === true && hbShort.fenced === true && hbShort.shouldStop === true && hbShort.action === "stop-at-safe-point" && hbShort.allowNewToolCalls === false && hbShort.allowLaterWrites === false && hbShort.stopDeferred === false && hbShort.mayExceed10s === false && hbShort.observedStopDelayMs === 1500 && hbShort.report.kind === "branch.canceled" && hbShort.report.safePoint === true && hbShort.latencyObservation.observedStopDelayMs === 1500 && hbShort.latencyObservation.guaranteedWithin10s === true,
    JSON.stringify({ pre: { f: hbPre.fenced, cont: hbPre.action }, short: { stop: hbShort.shouldStop, action: hbShort.action, defer: hbShort.stopDeferred, may: hbShort.mayExceed10s, obs: hbShort.observedStopDelayMs, hb: hbShort.heartbeatMs } }));

  // 14) 层 B 长调用披露（>10s 不保证）：长工具调用 12s 后心跳 → deferred/mayExceed10s/interrupt/sideEffects/观测值
  const hbLong = await gl.branchHeartbeat(m6, { goalId: g6.goalId, branchId: "b1", now: 7000 + 12000, activeWork: "long-tool-call", interruptible: false, sideEffects: true });
  const hbLongInt = await gl.branchHeartbeat(m6, { goalId: g6.goalId, branchId: "b2", now: 7000 + 12000, activeWork: "long-generation", interruptible: true, sideEffects: true });
  check("层 B 长调用披露：长工具调用（elapsed=12000>10000）→ stopDeferred=true、mayExceed10s=true、observedStopDelayMs=12000、interruptAttempted=false、sideEffects={detected:true,rollback:'pending'}、guaranteedWithin10s=false、note 披露“长工具/长生成实际停手可能 >10s，不作自动保证”；可中断长生成（interruptible=true）→ interruptAttempted=true、rollback='attempted'",
    hbLong.ok === true && hbLong.shouldStop === true && hbLong.stopDeferred === true && hbLong.mayExceed10s === true && hbLong.observedStopDelayMs === 12000 && hbLong.interruptAttempted === false && hbLong.sideEffects.detected === true && hbLong.sideEffects.rollback === "pending" && hbLong.latencyObservation.guaranteedWithin10s === false && hbLong.latencyObservation.note.includes("长工具") && hbLong.latencyObservation.note.includes("不作自动保证") &&
    hbLongInt.interruptAttempted === true && hbLongInt.sideEffects.rollback === "attempted" && hbLongInt.mayExceed10s === true,
    JSON.stringify({ long: { defer: hbLong.stopDeferred, may: hbLong.mayExceed10s, obs: hbLong.observedStopDelayMs, int: hbLong.interruptAttempted, eff: hbLong.sideEffects, g10: hbLong.latencyObservation.guaranteedWithin10s }, intCase: { int: hbLongInt.interruptAttempted, rb: hbLongInt.sideEffects.rollback } }));

  // 15) 分支上报 + join 终态（P2-CANCEL-CHECK 仅终态路由检查点；不归档 accepted）
  const m7 = mkMem(); const g7 = mkGoal(); await m7.setMeta("meta:goal:active", g7);
  const r7 = await gl.requestCancel(m7, { goalId: g7.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 8000, declaredBranches: ["b1", "b2"] });
  const rb1 = await gl.reportBranchCanceled(m7, { goalId: g7.goalId, branchId: "b1", now: 9500, observedStopDelayMs: 1500 });
  const finPending = await gl.finalizeCancel(m7, { goalId: g7.goalId, actor: "user:cli", now: 9600 });
  const actPend = await m7.getMeta("meta:goal:active");
  const rb2 = await gl.reportBranchCanceled(m7, { goalId: g7.goalId, branchId: "b2", now: 20000, observedStopDelayMs: 12000, deferred: true });
  const fin = await gl.finalizeCancel(m7, { goalId: g7.goalId, actor: "user:cli", now: 20100 });
  const act7 = await m7.getMeta("meta:goal:active");
  const cancel7 = await m7.getMeta("meta:goal:cancel");
  const led7 = await gl.getGoalLedger(m7);
  const hist7 = await gl.getGoalHistory(m7);
  const arch7 = await m7.getMeta("meta:goal:archive");
  const map7 = new Map([["meta:goal:active", act7]]);
  const pctx7 = { storage: { get: async (k) => map7.get(k), set: async (k, v) => { map7.set(k, v); return true; }, remove: async (k) => { map7.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpCanceled = await pluginHooks.buildGoalForCtx(pctx7, { goalBudgetTokens: 512 }, null);
  check("取消两层→join 终态：requestCancel(declaredBranches=[b1,b2]) → cancel_requested；b1 安全点上报（1500ms）→ allCanceled=false、pending=[b2]；finalizeCancel → BRANCHES_PENDING、active 仍 cancel_requested；b2 上报（12000ms/deferred）→ allCanceled=true；finalizeCancel → status=canceled、archived=false、accepted=false、checkpoint=P2-CANCEL-CHECK、cancelRequestedAt=8000、canceledAt=20100、branchesSummary 2 条；ledger 含 branch.canceled×2 与 goal.cancel.finalized（fenced 允许终态事件）；history 含 goal.canceled（checkpoint=P2-CANCEL-CHECK、accepted=false、archived=false、cancelRequestedAt=8000）；active 写回 canceled、archived=false、accepted=false；meta:goal:archive 无 accepted 快照（不归档 accepted）；插件 buildGoalForCtx=null（停注入）",
    r7.ok === true && r7.status === "cancel_requested" && rb1.ok === true && rb1.allCanceled === false && JSON.stringify(rb1.pendingBranches) === JSON.stringify(["b2"]) && finPending.ok === false && finPending.code === "BRANCHES_PENDING" && JSON.stringify(finPending.pendingBranches) === JSON.stringify(["b2"]) && actPend.status === "cancel_requested" &&
    rb2.ok === true && rb2.allCanceled === true && fin.ok === true && fin.status === "canceled" && fin.archived === false && fin.accepted === false && fin.checkpoint === "P2-CANCEL-CHECK" && fin.cancelRequestedAt === 8000 && fin.canceledAt === 20100 && fin.branches.length === 2 &&
    act7.status === "canceled" && act7.archived === false && act7.accepted === false && act7.canceledAt === 20100 && act7.cancelRequestedAt === 8000 && cancel7.status === "canceled" && cancel7.phase === "P2-CANCEL-CHECK" &&
    led7.filter((e) => e.type === "branch.canceled").length === 2 && led7.some((e) => e.type === "goal.cancel.finalized" && e.checkpoint === "P2-CANCEL-CHECK") &&
    hist7.some((e) => e.event === "goal.canceled" && e.checkpoint === "P2-CANCEL-CHECK" && e.accepted === false && e.archived === false && e.cancelRequestedAt === 8000) &&
    (arch7 === undefined || !Array.isArray(arch7.snapshots) || arch7.snapshots.every((s) => s.goalId !== g7.goalId)) && gpCanceled === null,
    JSON.stringify({ pending: finPending.code, final: { st: fin.status, ckpt: fin.checkpoint, arch: fin.archived, acc: fin.accepted, n: fin.branches && fin.branches.length }, act: { st: act7.status, arch: act7.archived, acc: act7.accepted }, led: led7.map((e) => e.type), gp: gpCanceled === null }));

  // 16) 单步 cancelGoal（无分支）→ cancel_requested + finalize → canceled
  const m8 = mkMem(); const g8 = mkGoal(); await m8.setMeta("meta:goal:active", g8);
  const cg = await gl.cancelGoal(m8, { goalId: g8.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 9000 });
  const act8 = await m8.getMeta("meta:goal:active");
  check("单步 cancelGoal（无显式分支）：request_cancel→层 A 围栏→直接 finalize → ok、status=canceled、checkpoint=P2-CANCEL-CHECK、archived=false、accepted=false；active 状态为 canceled；request.fence.maxMs=10000",
    cg.ok === true && cg.status === "canceled" && cg.checkpoint === "P2-CANCEL-CHECK" && cg.archived === false && cg.accepted === false && act8.status === "canceled" && cg.request && cg.request.ok === true && cg.request.fence.maxMs === 10000,
    JSON.stringify({ st: cg.status, ckpt: cg.checkpoint, req: cg.request && cg.request.status }));

  // 17) 误接受恢复 goal_reopen：归档前快照恢复 Active、原 accepted 审计保留、revision+1、重新注入
  const m9 = mkMem(); const g9 = mkGoal(); await m9.setMeta("meta:goal:active", g9);
  await gl.askAcceptance(m9, { now: 10000 });
  const done9 = await gl.completeGoal(m9, { goalId: g9.goalId, revision: 1, actor: "user:cli", text: "通过", now: 10100 });
  const re9 = await gl.reopenGoal(m9, { goalId: g9.goalId, actor: "user:cli", userConfirmed: true, text: "撤销验收，重开目标", reason: "误接受", now: 10200 });
  const act9 = await m9.getMeta("meta:goal:active");
  const arch9 = await m9.getMeta("meta:goal:archive");
  const hist9 = await gl.getGoalHistory(m9);
  const map9 = new Map([["meta:goal:active", act9]]);
  const pctx9 = { storage: { get: async (k) => map9.get(k), set: async (k, v) => { map9.set(k, v); return true; }, remove: async (k) => { map9.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpRe = await pluginHooks.buildGoalForCtx(pctx9, { goalBudgetTokens: 512 }, null);
  const blockRe = renderGoalBlock(act9, { maxTokens: 300 });
  const snap9 = arch9.snapshots.find((s) => s.goalId === g9.goalId);
  check("误接受恢复 goal_reopen：accepted（complete）→ reopenGoal(撤销验收，重开目标) → status=active、revision=旧+1(=2)、reopenedFromAccepted=true、auditPreserved=true、reopenedAt/reopenedBy/reopenReason；acceptedAuditPreserved={acceptedAt:10100,acceptedBy:user:cli,acceptedRevision:1}；archive 快照保留 accepted 内容 + reopenedAt/reopenedRevision=2；history 中 goal.accepted（acceptedAt=10100）仍在且追加 goal.reopened（previousRevision=1,revision=2,from=accepted,acceptedAuditPreserved=true）；active 写回 active；插件 buildGoalForCtx 重新返回目标块（含 goalId，rev=2/reopened）；renderGoalBlock 含“rev=2”与“reopened”；acceptedSnapshot 保留",
    done9.ok === true && re9.ok === true && re9.status === "active" && re9.revision === 2 && re9.previousRevision === 1 && re9.reopenedFromAccepted === true && re9.auditPreserved === true && act9.status === "active" && act9.revision === 2 && act9.reopenedFromAccepted === true && act9.reopenedAt === 10200 && act9.reopenedBy === "user:cli" && act9.reopenReason === "误接受" && act9.acceptedAuditPreserved && act9.acceptedAuditPreserved.acceptedAt === 10100 && act9.acceptedAuditPreserved.acceptedBy === "user:cli" && act9.acceptedAuditPreserved.acceptedRevision === 1 && act9.archived === false &&
    snap9 && snap9.reopenedAt === 10200 && snap9.reopenedRevision === 2 && snap9.snapshot.acceptedAt === 10100 && snap9.acceptedBy === "user:cli" &&
    hist9.some((e) => e.event === "goal.accepted" && e.acceptedAt === 10100 && e.revision === 1) && hist9.some((e) => e.event === "goal.reopened" && e.previousRevision === 1 && e.revision === 2 && e.from === "accepted" && e.acceptedAuditPreserved === true && e.acceptedAt === 10100) &&
    gpRe && gpRe.goalBlock && gpRe.goalBlock.text.includes(g9.goalId) && gpRe.goalBlock.text.includes("rev=2") && blockRe.text.includes("rev=2") && blockRe.text.includes("reopened") && re9.acceptedSnapshot && re9.acceptedSnapshot.goal.constraints.includes("不得写真实库"),
    JSON.stringify({ st: act9.status, rev: act9.revision, reopened: act9.reopenedFromAccepted, auditP: act9.acceptedAuditPreserved, hist: hist9.map((e) => e.event + (e.revision ? "@" + e.revision : "")), gp: !!(gpRe && gpRe.goalBlock), blockRev: /rev=2/.test(blockRe.text), blockReo: blockRe.text.includes("reopened") }));

  // 18) reopen 拒绝路径 + 解析
  const rReopenAgent = await gl.reopenGoal(m9, { goalId: g9.goalId, actor: "agent:worker", userConfirmed: true, text: "重开目标", now: 10300 });
  const rReopenAgain = await gl.reopenGoal(m9, { goalId: g9.goalId, actor: "user:cli", userConfirmed: true, text: "重开目标", now: 10301 });
  const rReopenVague = await gl.reopenGoal(m9, { goalId: g9.goalId, actor: "user:cli", userConfirmed: true, text: "嗯 再看看", now: 10302 });
  const rReopenId = await gl.reopenGoal(m9, { goalId: "goal-other", actor: "user:cli", userConfirmed: true, text: "撤销验收", now: 10303 });
  const pNeg = gl.parseReopenText("不要重开目标");
  const pNeg2 = gl.parseReopenText("暂时别重开目标");
  const pFile1 = gl.parseReopenText("重新打开那个文件");
  const pFile2 = gl.parseReopenText("reopen the file");
  const pOk = gl.parseReopenText("撤销验收，重开目标");
  check("goal_reopen 拒绝路径（r2 P3-1 前置状态+锚定正则）：非授权 actor → UNAUTHORIZED_REOPEN（requiresUserChannel true、审计 denied）；当前 active 非 accepted（已 reopen 的 rev2 active）再次 reopen → GOAL_NOT_ACCEPTED（前置状态检查，不覆盖 active）；模糊文本“嗯 再看看”→ REOPEN_NOT_REQUESTED；错误 goalId → NO_ARCHIVE；parseReopenText 反例 不要重开目标/暂时别重开目标/重新打开那个文件/reopen the file 全 false；正例 撤销验收，重开目标 true；被拒后 active 仍 active rev=2",
    rReopenAgent.ok === false && rReopenAgent.code === "UNAUTHORIZED_REOPEN" && rReopenAgent.requiresUserChannel === true && rReopenAgent.audit.event === "goal.reopen.denied" && rReopenAgain.ok === false && rReopenAgain.code === "GOAL_NOT_ACCEPTED" && rReopenVague.ok === false && rReopenVague.code === "REOPEN_NOT_REQUESTED" && rReopenId.ok === false && rReopenId.code === "GOAL_MISMATCH" && pNeg.matched === false && pNeg2.matched === false && pFile1.matched === false && pFile2.matched === false && pOk.matched === true && (await m9.getMeta("meta:goal:active")).status === "active" && (await m9.getMeta("meta:goal:active")).revision === 2,
    JSON.stringify({ agent: rReopenAgent.code, again: rReopenAgain.code, vague: rReopenVague.code, id: rReopenId.code, neg: [pNeg.matched, pNeg2.matched, pFile1.matched, pFile2.matched], ok: pOk.matched }));

  // 19) parseCancelCommand
  const ccOk = ["取消目标", "停止目标", "取消目标 goal-abc123", "停止目标 goal-xyz789。", "取消目标：goal-abc123"].map((t) => gl.parseCancelCommand(t));
  const ccNo = ["取消目标是什么意思", "我想取消目标", "取消目标吗？", "取消", "/goal cancel goal-abc123", "别取消目标"].map((t) => gl.parseCancelCommand(t));
  check("parseCancelCommand：匹配 取消目标/停止目标/取消目标 goal-abc123/停止目标 goal-xyz789。/取消目标：goal-abc123（提取 goalId）；不匹配 取消目标是什么意思/我想取消目标/取消目标吗？/取消//goal cancel goal-abc123/别取消目标",
    ccOk.every((x) => x.matched === true) && ccOk[0].goalId === "" && ccOk[2].goalId === "goal-abc123" && ccOk[3].goalId === "goal-xyz789" && ccOk[4].goalId === "goal-abc123" && ccNo.every((x) => x.matched === false),
    JSON.stringify({ ok: ccOk.map((x) => x.matched + ":" + x.goalId), no: ccNo.map((x) => x.matched) }));

  // 20) 插件 onPrompt 静态断言（T404 段位于 /goal 分支前，与引擎共用函数）
  const lm = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  const t404At = lm.indexOf("T404：验收确认 / 撤销验收重开 / 取消目标");
  const goalAt = lm.indexOf("用户直接消息通道 /goal");
  check("插件 onPrompt 集成（静态）：含 T404 段（parseAcceptanceReply/completeGoal/parseReopenText/reopenGoal/parseCancelCommand/cancelGoal、awaiting_acceptance 条件、actor user:opencode-prompt、meta:goal:active）；T404 段位于 /goal 分支之前；验收确认成功 flog“goal_complete → accepted/停止注入/归档”；重开 flog“goal_reopen → active”；取消 flog“request_cancel→层 A 围栏”",
    t404At > 0 && goalAt > 0 && t404At < goalAt && lm.includes("gl.parseAcceptanceReply(text") && lm.includes("gl.completeGoal(memLife") && lm.includes("gl.parseReopenText(text)") && lm.includes("gl.reopenGoal(memLife") && lm.includes("gl.parseCancelCommand(text)") && lm.includes("gl.cancelGoal(memLife") && lm.includes('activeLife.status === "awaiting_acceptance"') && lm.includes("goal_complete → accepted/停止注入/归档") && lm.includes("goal_reopen → active") && lm.includes("request_cancel→层 A 围栏"),
    JSON.stringify({ t404At, goalAt, order: t404At > 0 && t404At < goalAt }));

  // 21) MCP 17 工具 + 生命周期调用流（r2 P2-2：MCP 非用户通道 actor=mcp:agent；args.actor 仅声明；complete/cancel/reopen 需用户通道签发 userConfirmToken）
  const dir = join(tmp, "data"), proj = join(tmp, "proj"); mkdirSync(dir, { recursive: true }); mkdirSync(proj, { recursive: true });
  const memM = openMemory({ projectDir: proj, dataDir: dir });
  const actM = await activateGoal(memM, { text: "/goal 完成 T404 MCP 生命周期\n验收：链路通过", host: "opencode", channel: "user-direct", sessionId: "s-mcp", projectId: "p-mcp" }, { now: 11000 });
  try { memM.flush(); } catch {}
  let disp = createDispatcher({ projectDir: proj, dataDir: dir });
  const call = async (n, a) => JSON.parse((await disp.callTool(n, a)).content[0].text);
  const toolNames = TOOLS.map((t) => t.name);
  const qAsk = await call("memory_goal_ask", { actor: "assistant" });
  const qBadNoToken = await call("memory_goal_complete", { goalId: actM.goal.goalId, revision: 1, text: "验收合格", actor: "user:mcp" });
  const qBadToken = await call("memory_goal_complete", { goalId: actM.goal.goalId, revision: 1, text: "验收合格", actor: "user:mcp", userConfirmToken: "ut-deadbeef" });
  const tkC = await gl.issueUserConfirmToken(memM, { goalId: actM.goal.goalId, actions: ["complete"], actor: "user:opencode-prompt", now: Date.now() });
  disp = createDispatcher({ projectDir: proj, dataDir: dir });
  const qHold = await call("memory_goal_complete", { goalId: actM.goal.goalId, revision: 1, text: "可以吗？", actor: "user:mcp", userConfirmToken: tkC.token });
  const qGood = await call("memory_goal_complete", { goalId: actM.goal.goalId, revision: 1, text: "验收合格", actor: "user:mcp", userConfirmToken: tkC.token });
  const qReuseAgain = await call("memory_goal_complete", { goalId: actM.goal.goalId, revision: 1, text: "验收合格", actor: "user:mcp", userConfirmToken: tkC.token });
  const qGetAfterAcc = await call("memory_goal_get", { host: "generic-mcp" });
  const qReopenNoToken = await call("memory_goal_reopen", { goalId: actM.goal.goalId, actor: "user:mcp", text: "撤销验收，重开目标" });
  const tkR = await gl.issueUserConfirmToken(memM, { goalId: actM.goal.goalId, actions: ["reopen"], actor: "user:opencode-prompt", now: Date.now() });
  disp = createDispatcher({ projectDir: proj, dataDir: dir });
  const qReopenBad = await call("memory_goal_reopen", { goalId: actM.goal.goalId, actor: "user:mcp", text: "重新打开那个文件", userConfirmToken: tkR.token });
  const qReopen = await call("memory_goal_reopen", { goalId: actM.goal.goalId, actor: "user:mcp", text: "撤销验收，重开目标", userConfirmToken: tkR.token });
  const qCancelNoToken = await call("memory_goal_cancel", { goalId: actM.goal.goalId, actor: "user:mcp", sessionId: "s-other-mcp" });
  const tkCan = await gl.issueUserConfirmToken(memM, { goalId: actM.goal.goalId, actions: ["cancel"], actor: "user:opencode-prompt", now: Date.now() });
  disp = createDispatcher({ projectDir: proj, dataDir: dir });
  const qCancel = await call("memory_goal_cancel", { goalId: actM.goal.goalId, actor: "user:mcp", sessionId: "s-other-mcp", userConfirmToken: tkCan.token });
  const qGetAfterCancel = await call("memory_goal_get", { host: "generic-mcp" });
  const tkBadIssuer = await gl.issueUserConfirmToken(memM, { goalId: actM.goal.goalId, actions: ["cancel"], actor: "mcp:agent" });
  check("MCP 18 工具 + T404 生命周期流（r3）：TOOLS 18 含 ask/complete/cancel/reopen/resume；ask→awaiting；无 token MCP complete（args.actor=user:mcp）→ UNAUTHORIZED_CONFIRM + requiresUserChannel=true + actorDeclaredBy=user:mcp（不采信 args.actor）；错误 token 同拒；用户通道签发 complete token → 先以“可以吗？”调用 → CONFIRMATION_NOT_VALID 且 token 未消耗（r3 P3-2）→ 同 token“验收合格”→ accepted/archived/phasePath、goal.acceptedBy=user:opencode-prompt、actorDeclaredBy=user:mcp、authVia=user-confirm-token；同 token 重用 → UNAUTHORIZED_CONFIRM；get→active=false；无 token reopen → UNAUTHORIZED_REOPEN；reopen token 先以“重新打开那个文件”→ REOPEN_NOT_REQUESTED 未消耗 → 同 token“撤销验收，重开目标”→ active rev=2；无 token cancel → UNAUTHORIZED_CANCEL；cancel token（sessionId=s-other-mcp）→ canceled/P2-CANCEL-CHECK、goal.cancelFinalizedBy/cancelActor=user:opencode-prompt（r3 P3-3）；get→active=false；非用户签发 token（mcp:agent）→ UNAUTHORIZED_ISSUER",
    TOOLS.length === 18 && ["memory_goal_ask", "memory_goal_complete", "memory_goal_cancel", "memory_goal_reopen", "memory_goal_resume"].every((n) => toolNames.includes(n)) && qAsk.ok === true && qAsk.status === "awaiting_acceptance" && qAsk.prompt.includes("是否验收合格/达成目标") &&
    qBadNoToken.ok === false && qBadNoToken.code === "UNAUTHORIZED_CONFIRM" && qBadNoToken.requiresUserChannel === true && qBadNoToken.actorDeclaredBy === "user:mcp" && qBadToken.ok === false && qBadToken.code === "UNAUTHORIZED_CONFIRM" &&
    tkC.ok === true && qHold.ok === false && qHold.code === "CONFIRMATION_NOT_VALID" && qGood.ok === true && qGood.status === "accepted" && qGood.archived === true && JSON.stringify(qGood.phasePath) === JSON.stringify(["P2-CONFIRM", "P2-CANCEL"]) && qGood.goal.acceptedBy === "user:opencode-prompt" && qGood.actorDeclaredBy === "user:mcp" && qGood.authVia === "user-confirm-token" &&
    qReuseAgain.ok === false && qReuseAgain.code === "UNAUTHORIZED_CONFIRM" && qGetAfterAcc.active === false &&
    qReopenNoToken.ok === false && qReopenNoToken.code === "UNAUTHORIZED_REOPEN" && tkR.ok === true && qReopenBad.ok === false && qReopenBad.code === "REOPEN_NOT_REQUESTED" && qReopen.ok === true && qReopen.status === "active" && qReopen.revision === 2 && qReopen.reopenedFromAccepted === true && qReopen.goal.reopenedBy === "user:opencode-prompt" && qReopen.actorDeclaredBy === "user:mcp" && qReopen.authVia === "user-confirm-token" &&
    qCancelNoToken.ok === false && qCancelNoToken.code === "UNAUTHORIZED_CANCEL" && tkCan.ok === true && qCancel.ok === true && qCancel.status === "canceled" && qCancel.checkpoint === "P2-CANCEL-CHECK" && qCancel.request && qCancel.request.actorDeclaredBy === "user:mcp" && qCancel.request.authVia === "user-confirm-token" && qCancel.goal.cancelFinalizedBy === "user:opencode-prompt" && qCancel.goal.cancelActor === "user:opencode-prompt" && qGetAfterCancel.active === false &&
    tkBadIssuer.ok === false && tkBadIssuer.code === "UNAUTHORIZED_ISSUER",
    JSON.stringify({ n: TOOLS.length, ask: qAsk.status, bad: qBadNoToken.code, hold: qHold.code, tkC: tkC.ok, good: { ok: qGood.ok, st: qGood.status, by: qGood.goal && qGood.goal.acceptedBy, decl: qGood.actorDeclaredBy, via: qGood.authVia }, re: { ok: qReopen.ok, bad: qReopenBad.code, via: qReopen.authVia }, can: { ok: qCancel.ok, code: qCancel.code, fin: qCancel.goal && qCancel.goal.cancelFinalizedBy }, reuse: qReuseAgain.code, issuer: tkBadIssuer.code }));


  // 22) T403 r3 P3-1：D 档前缀限定词 & 自定义
  const dp1 = parseUserDecisionText("D 盘空间不足");
  const dp2 = parseUserDecisionText("D 日志里报错");
  const dp3 = parseUserDecisionText("自定义 一个 hook 来处理");
  const dp4 = parseUserDecisionText("自定义 一个方案");
  const dpOk1 = parseUserDecisionText("D 先把范围缩到只读审计");
  const dpOk2 = parseUserDecisionText("D：可以加日志");
  const dpOk3 = parseUserDecisionText("自定义：加日志");
  const dpOk4 = parseUserDecisionText("自定义 先加日志");
  check("T403 r3 P3-1 修复（D 档/自定义限定）：D 盘空间不足 / D 日志里报错 / 自定义 一个 hook 来处理 / 自定义 一个方案 → matched=false；正例 D 先把范围缩到只读审计 / D：可以加日志 / 自定义：加日志 / 自定义 先加日志 → custom（customText 分别为 先把范围缩到只读审计 / 可以加日志 / 加日志 / 先加日志）",
    dp1.matched === false && dp2.matched === false && dp3.matched === false && dp4.matched === false && dpOk1.matched === true && dpOk1.choice === "custom" && dpOk1.customText === "先把范围缩到只读审计" && dpOk2.matched === true && dpOk2.customText === "可以加日志" && dpOk3.matched === true && dpOk3.customText === "加日志" && dpOk4.matched === true && dpOk4.customText === "先加日志",
    JSON.stringify({ bad: [dp1, dp2, dp3, dp4].map((x) => x.matched + ":" + x.reason), good: [dpOk1, dpOk2, dpOk3, dpOk4].map((x) => x.matched + ":" + x.customText) }));

  // 23) T403 r3 P3-2：单字母与后续限定词档位一致
  const lp1 = parseUserDecisionText("C 取消");
  const lp2 = parseUserDecisionText("E 保留现有");
  const lp3 = parseUserDecisionText("C 目标不要了");
  const lpOk1 = parseUserDecisionText("A 保留现有目标");
  const lpOk2 = parseUserDecisionText("B 采用新目标");
  const lpOk3 = parseUserDecisionText("C 合并约束");
  const lpOk4 = parseUserDecisionText("E 取消目标");
  const lpOk5 = parseUserDecisionText("C 合并 约束采用新");
  const lpOk6 = parseUserDecisionText("A");
  const lpOk7 = parseUserDecisionText("C 约束");
  check("T403 r3 P3-2 修复（字母与限定词档位一致）：C 取消 / E 保留现有 / C 目标不要了 → matched=false（letter-limit-mismatch / letter-not-decision）；正例 A 保留现有目标→keep-existing、B 采用新目标→adopt-new、C 合并约束→merge、E 取消目标→cancel、C 合并 约束采用新→merge+adopt-new、A→keep-existing、C 约束→merge",
    lp1.matched === false && lp2.matched === false && lp3.matched === false && lpOk1.matched === true && lpOk1.choice === "keep-existing" && lpOk2.matched === true && lpOk2.choice === "adopt-new" && lpOk3.matched === true && lpOk3.choice === "merge" && lpOk4.matched === true && lpOk4.choice === "cancel" && lpOk5.matched === true && lpOk5.choice === "merge" && lpOk5.constraintResolution === "adopt-new" && lpOk6.matched === true && lpOk6.choice === "keep-existing" && lpOk7.matched === true && lpOk7.choice === "merge",
    JSON.stringify({ bad: [lp1, lp2, lp3].map((x) => x.matched + ":" + x.reason), good: [lpOk1, lpOk2, lpOk3, lpOk4, lpOk5, lpOk6, lpOk7].map((x) => x.matched + ":" + x.choice) }));

  // 24) T403 r3 P3-3：活动键为非 active 旧目标时新 /goal 覆盖前转 history/superseded
  const mOld = mkMem(); const gOld = mkGoal();
  await mOld.setMeta("meta:goal:active", gOld);
  await gl.cancelGoal(mOld, { goalId: gOld.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 12200 });
  const oldAct = await mOld.getMeta("meta:goal:active");
  const pNewGoal = P("/goal 新目标覆盖旧 canceled 记录\n验收：新链路");
  const newBuilt = buildActiveGoal(pNewGoal, { now: 13000 });
  const rOver = await activateGoalWithConflictCheck(mOld, null, pNewGoal, { now: 13000, actor: "user:opencode-prompt" });
  const histOver = (await mOld.getMeta(CONFLICT_HISTORY_META_KEY)) || [];
  const supOver = await mOld.getMeta("meta:goal:superseded");
  check("T403 r3 P3-3 修复（非 active 旧目标覆盖前转 history/superseded）：active 为 canceled 旧目标（goalId=gOld）时新 /goal activateGoalWithConflictCheck(mem,null,new) → ok、next=activate、supersededPrevious=旧 goalId；history 追加 goal.superseded（reason=new-goal-overwrote-non-active、previous={goalId,status:canceled,revision:1}、newGoalId、actor）；meta:goal:superseded 记录 {goalId:旧,status:canceled,supersededBy:新,reason}；旧 canceled 记录未丢",
    oldAct.status === "canceled" && rOver.ok === true && rOver.next === "activate" && rOver.supersededPrevious === gOld.goalId && rOver.goal.goalId === newBuilt.goalId && histOver.some((e) => e.event === "goal.superseded" && e.reason === "new-goal-overwrote-non-active" && e.previous && e.previous.goalId === gOld.goalId && e.previous.status === "canceled" && e.newGoalId === newBuilt.goalId && e.actor === "user:opencode-prompt") &&
    supOver && supOver.goalId === gOld.goalId && supOver.status === "canceled" && supOver.supersededBy === newBuilt.goalId && supOver.reason === "new-goal-overwrote-non-active",
    JSON.stringify({ old: oldAct.status, next: rOver.next, supPrev: rOver.supersededPrevious === gOld.goalId, hist: histOver.filter((e) => e.event === "goal.superseded").length, sup: supOver && { gid: supOver.goalId === gOld.goalId, st: supOver.status } }));

  // 25) r2 P1-1：取消后同会话重发同文本 /goal（同 goalId 新实例）→ 旧 cancel 记录 superseded，不再永久围栏；ask 账本事件可写入
  const mCanRe = mkMem(); const gCanRe = mkGoal();
  await mCanRe.setMeta("meta:goal:active", gCanRe);
  const cRe = await gl.cancelGoal(mCanRe, { goalId: gCanRe.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 14000 });
  const fenceBefore = (await gl.isGoalFenced(mCanRe, gCanRe.goalId)).fenced;
  const pRe = P("/goal 完成 T404 验收与取消生命周期\n约束：不得写真实库\n验收：全链路通过");
  const actRe = await activateGoalWithConflictCheck(mCanRe, null, pRe, { now: 14100, actor: "user:opencode-prompt" });
  const canRec = await mCanRe.getMeta("meta:goal:cancel");
  const fenceAfter = (await gl.isGoalFenced(mCanRe, gCanRe.goalId)).fenced;
  await mCanRe.setMeta("meta:goal:active", actRe.goal);
  const askRe = await gl.askAcceptance(mCanRe, { now: 14200 });
  const ledRe = await gl.getGoalLedger(mCanRe);
  const evReOk = await gl.appendGoalEvent(mCanRe, { goalId: gCanRe.goalId, type: "branch.progress", branchId: "b1", at: 14201 });
  check("r2 P1-1 取消后重发同目标不被永久围栏：cancelGoal→canceled、isGoalFenced=true；同会话同文本 /goal 解析 goalId 与原相同（goal- 相同）→ activateGoalWithConflictCheck(mem,null,parsed) → next=activate、supersededPrevious=旧 goalId；meta:goal:cancel 标 status=superseded/supersededBy；isGoalFenced=false；写回新 active 后 askAcceptance → awaiting_acceptance 且 ledger 含 goal.acceptance.asked（ask 的账本事件成功写入）；branch.progress 事件不再 GOAL_FENCED（ok=true）",
    cRe.ok === true && cRe.status === "canceled" && fenceBefore === true && actRe.ok === true && actRe.next === "activate" && actRe.supersededPrevious === gCanRe.goalId && pRe.goal.goalId === gCanRe.goalId && canRec && canRec.status === "superseded" && canRec.supersededBy === actRe.goal.goalId && fenceAfter === false && askRe.ok === true && askRe.status === "awaiting_acceptance" && ledRe.some((e) => e.type === "goal.acceptance.asked" && e.goalId === gCanRe.goalId) && evReOk.ok === true && evReOk.code !== "GOAL_FENCED",
    JSON.stringify({ before: fenceBefore, next: actRe.next, sup: actRe.supersededPrevious === gCanRe.goalId, canStatus: canRec && canRec.status, after: fenceAfter, ask: askRe.status, ledAsk: ledRe.some((e) => e.type === "goal.acceptance.asked"), ev: evReOk.ok }));

  // 26) r2 P2-2：非用户通道必须携带用户通道签发的 userConfirmToken（一次性/动作/目标/时效）；审计 actorDeclaredBy
  const mTok = mkMem(); const gTok = mkGoal(); await mTok.setMeta("meta:goal:active", gTok);
  await gl.askAcceptance(mTok, { now: 15000 });
  const noTok = await gl.completeGoal(mTok, { goalId: gTok.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:cli", text: "验收合格", now: 15001 });
  const badIssuer = await gl.issueUserConfirmToken(mTok, { goalId: gTok.goalId, actions: ["complete"], actor: "agent:worker", now: 15002 });
  const tkWrongAction = await gl.issueUserConfirmToken(mTok, { goalId: gTok.goalId, actions: ["cancel"], actor: "user:cli", now: 15003 });
  const wrongAct = await gl.completeGoal(mTok, { goalId: gTok.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:cli", userConfirmToken: tkWrongAction.token, text: "验收合格", now: 15004 });
  const tkExp = await gl.issueUserConfirmToken(mTok, { goalId: gTok.goalId, actions: ["complete"], actor: "user:cli", now: 15005, ttlMs: 1000 });
  const expRes = await gl.completeGoal(mTok, { goalId: gTok.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:cli", userConfirmToken: tkExp.token, text: "验收合格", now: 15005 + 1001 });
  const tkOk = await gl.issueUserConfirmToken(mTok, { goalId: gTok.goalId, actions: ["complete"], actor: "user:cli", now: 15010 });
  const tokVague = await gl.completeGoal(mTok, { goalId: gTok.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:cli", userConfirmToken: tkOk.token, text: "可以吗？", now: 15010 });
  const tokGood = await gl.completeGoal(mTok, { goalId: gTok.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:cli", userConfirmToken: tkOk.token, text: "验收合格", now: 15011 });
  const tokReuse = await gl.completeGoal(mTok, { goalId: gTok.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:cli", userConfirmToken: tkOk.token, text: "验收合格", now: 15012 });
  const hTok = await gl.getGoalHistory(mTok);
  check("r2 P2-2 用户确认令牌（非用户通道）：MCP/agent 无 token → UNAUTHORIZED_CONFIRM + requiresUserChannel=true + actorDeclaredBy=user:cli（审计 goal.complete.denied 记录 actorDeclaredBy，不写库）；非用户 actor 签发 token → UNAUTHORIZED_ISSUER；动作不符/过期 → UNAUTHORIZED_CONFIRM；用户通道签发 complete token → 先以“可以吗？”调用（r3 P3-2：判据失败 → CONFIRMATION_NOT_VALID 且 token 不消耗）→ 同 token completeGoal(actor=mcp:agent, declaredActor=user:cli, text=验收合格) → accepted（acceptedBy=user:cli 真实用户通道 actor、actorDeclaredBy=user:cli、authVia=user-confirm-token）；同 token 重用 → UNAUTHORIZED_CONFIRM",
    noTok.ok === false && noTok.code === "UNAUTHORIZED_CONFIRM" && noTok.requiresUserChannel === true && noTok.actorDeclaredBy === "user:cli" && badIssuer.ok === false && badIssuer.code === "UNAUTHORIZED_ISSUER" && wrongAct.ok === false && wrongAct.code === "UNAUTHORIZED_CONFIRM" && expRes.ok === false && expRes.code === "UNAUTHORIZED_CONFIRM" &&
    tokVague.ok === false && tokVague.code === "CONFIRMATION_NOT_VALID" && tokGood.ok === true && tokGood.status === "accepted" && tokGood.goal.acceptedBy === "user:cli" && tokGood.actorDeclaredBy === "user:cli" && tokGood.authVia === "user-confirm-token" && tokReuse.ok === false && tokReuse.code === "UNAUTHORIZED_CONFIRM" && hTok.some((e) => e.event === "goal.complete.denied" && e.actorDeclaredBy === "user:cli"),
    JSON.stringify({ noTok: noTok.code, decl: noTok.actorDeclaredBy, issuer: badIssuer.code, wrongAct: wrongAct.code, exp: expRes.code, good: tokGood.status, by: tokGood.goal && tokGood.goal.acceptedBy, reuse: tokReuse.code }));

  // 27) r2 P3-1/P3-3：reopen 前置状态（active 非 accepted → GOAL_NOT_ACCEPTED；active 被其他目标占用 → GOAL_MISMATCH）与 cancel_requested 下未授权先拒绝
  const mPre = mkMem(); const gPre = mkGoal(); await mPre.setMeta("meta:goal:active", gPre);
  const reNotAcc = await gl.reopenGoal(mPre, { goalId: gPre.goalId, actor: "user:cli", userConfirmed: true, text: "撤销验收，重开目标", now: 16000 });
  await gl.askAcceptance(mPre, { now: 16010 });
  await gl.completeGoal(mPre, { goalId: gPre.goalId, revision: 1, actor: "user:cli", text: "验收合格", now: 16011 });
  const gOther = { ...gPre, goalId: "goal-other-active", status: "active", revision: 1 };
  await mPre.setMeta("meta:goal:active", gOther);
  const reWrongActive = await gl.reopenGoal(mPre, { goalId: gPre.goalId, actor: "user:cli", userConfirmed: true, text: "撤销验收，重开目标", now: 16020 });
  const mCr = mkMem(); const gCr = mkGoal(); await mCr.setMeta("meta:goal:active", gCr);
  await gl.requestCancel(mCr, { goalId: gCr.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 16100 });
  const crAgent = await gl.requestCancel(mCr, { goalId: gCr.goalId, actor: "agent:worker", now: 16101 });
  const crUserAgain = await gl.requestCancel(mCr, { goalId: gCr.goalId, actor: "user:cli", now: 16102 });
  check("r2 P3-1/P3-3 修复：active 为 active（未 accepted）时 reopen → GOAL_NOT_ACCEPTED（前置状态检查，不覆盖 active）；accepted 快照存在但当前 active 为另一目标（goal-other-active）→ reopen 旧 goalId → GOAL_MISMATCH（不覆盖另一活动目标）；cancel_requested 状态下未授权 agent 调用 → UNAUTHORIZED_CANCEL + requiresUserChannel + 审计（不是 ok alreadyRequested）；授权用户重复请求 → alreadyRequested=true",
    reNotAcc.ok === false && reNotAcc.code === "GOAL_NOT_ACCEPTED" && reWrongActive.ok === false && reWrongActive.code === "GOAL_MISMATCH" && crAgent.ok === false && crAgent.code === "UNAUTHORIZED_CANCEL" && crAgent.requiresUserChannel === true && crAgent.audit && crAgent.audit.event === "goal.cancel.denied" && crUserAgain.ok === true && crUserAgain.alreadyRequested === true,
    JSON.stringify({ reNotAcc: reNotAcc.code, wrongAct: reWrongActive.code, crAgent: crAgent.code, crAgain: crUserAgain.alreadyRequested }));


  // 28) r3 P2-1 + r4 P3-1/P3-2：否定/继续回复→resumeAcceptance 回 active；ask 两次账本不撞键；resume 需用户通道或 resume 令牌且 text 必填
  const mDec = mkMem(); const gDec = mkGoal(); await mDec.setMeta("meta:goal:active", gDec);
  await gl.askAcceptance(mDec, { now: 18000 });
  const ddOk = gl.parseAcceptanceDecline("还没有，继续做第三步");
  const ddOk2 = gl.parseAcceptanceDecline("未达成");
  const ddOk3 = gl.parseAcceptanceDecline("不合格");
  const ddNo1 = gl.parseAcceptanceDecline("还行吧");
  const ddNo2 = gl.parseAcceptanceDecline("可以吗？");
  const ddNo3 = gl.parseAcceptanceDecline("验收合格");
  const rs1 = await gl.resumeAcceptance(mDec, { goalId: gDec.goalId, revision: 1, actor: "user:opencode-prompt", text: "还没有，继续做第三步", now: 18100 });
  const actDec = await mDec.getMeta("meta:goal:active");
  const histDec = await gl.getGoalHistory(mDec);
  const ledDec = await gl.getGoalLedger(mDec);
  const mapDec = new Map([["meta:goal:active", actDec]]);
  const pctxDec = { storage: { get: async (k) => mapDec.get(k), set: async (k, v) => { mapDec.set(k, v); return true; }, remove: async (k) => { mapDec.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } };
  const gpDec = await pluginHooks.buildGoalForCtx(pctxDec, { goalBudgetTokens: 512 }, null);
  const askAgain = await gl.askAcceptance(mDec, { now: 18200 });
  const ledDec2 = await gl.getGoalLedger(mDec);
  const askEvents = ledDec2.filter((e) => e.type === "goal.acceptance.asked" && e.goalId === gDec.goalId);
  const mDec2 = mkMem(); const gDec2 = mkGoal(); await mDec2.setMeta("meta:goal:active", gDec2);
  await gl.askAcceptance(mDec2, { now: 18300 });
  const rsvNoAuth = await gl.resumeAcceptance(mDec2, { goalId: gDec2.goalId, revision: 1, actor: "assistant", text: "未达成", now: 18301 });
  const rsvEmpty = await gl.resumeAcceptance(mDec2, { goalId: gDec2.goalId, revision: 1, actor: "user:cli", text: "  ", now: 18302 });
  const rsvVague = await gl.resumeAcceptance(mDec2, { goalId: gDec2.goalId, revision: 1, actor: "user:cli", text: "再看看", now: 18303 });
  const stMid = await mDec2.getMeta("meta:goal:active");
  const tkRsv = await gl.issueUserConfirmToken(mDec2, { goalId: gDec2.goalId, actions: ["resume"], actor: "user:cli", now: 18304 });
  const rsvTok = await gl.resumeAcceptance(mDec2, { goalId: gDec2.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:mcp", userConfirmToken: tkRsv.token, text: "未达成", now: 18305 });
  await gl.askAcceptance(mDec2, { now: 18310 });
  const rsvTokReuse = await gl.resumeAcceptance(mDec2, { goalId: gDec2.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:mcp", userConfirmToken: tkRsv.token, text: "未达成", now: 18311 });
  const histDec2 = await gl.getGoalHistory(mDec2);
  const lmDec = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  check("r3 P2-1 + r4 P3-1/P3-2 否定/继续回复回 active：parseAcceptanceDecline 3 正 3 反；用户通道 resumeAcceptance → ok/active/acceptanceAsked=null、history/ledger declined、buildGoalForCtx 非空（重新注入）、再次 ask alreadyAsked=false 且 ledger 含两条 goal.acceptance.asked（eventId 不同，P3-1）；模糊“再看看”→ DECLINE_NOT_RECOGNIZED；空 text → DECLINE_NOT_RECOGNIZED(empty-text)；assistant 无令牌 → UNAUTHORIZED_RESUME+requiresUserChannel+审计 goal.acceptance.resume_denied（状态仍 awaiting）；用户签发 resume 令牌 → actor=mcp:agent/declaredActor=user:mcp 调 resume → ok、history actor=user:cli/actorDeclaredBy=user:mcp/via=user-confirm-token；同 token 重用 → UNAUTHORIZED_RESUME；静态断言 onPrompt 含 parseAcceptanceDecline+resumeAcceptance(memLife",
    ddOk.matched === true && ddOk2.matched === true && ddOk3.matched === true && ddNo1.matched === false && ddNo2.matched === false && ddNo3.matched === false && rs1.ok === true && rs1.status === "active" && rs1.backTo === "active" && rs1.acceptanceAskedCleared === true && actDec.status === "active" && actDec.acceptanceAsked === null && histDec.some((e) => e.event === "goal.acceptance.declined" && e.backTo === "active") && ledDec.some((e) => e.type === "goal.acceptance.declined") && gpDec && gpDec.goalBlock && gpDec.goalBlock.text.includes(gDec.goalId) && askAgain.ok === true && askAgain.alreadyAsked === false && askAgain.status === "awaiting_acceptance" && askEvents.length === 2 && askEvents[0].eventId !== askEvents[1].eventId &&
    rsvNoAuth.ok === false && rsvNoAuth.code === "UNAUTHORIZED_RESUME" && rsvNoAuth.requiresUserChannel === true && rsvNoAuth.actorDeclaredBy === "assistant" && rsvEmpty.ok === false && rsvEmpty.code === "DECLINE_NOT_RECOGNIZED" && rsvEmpty.reason === "empty-text" && rsvVague.ok === false && rsvVague.code === "DECLINE_NOT_RECOGNIZED" && stMid.status === "awaiting_acceptance" &&
    tkRsv.ok === true && rsvTok.ok === true && rsvTok.status === "active" && rsvTok.actorDeclaredBy === "user:mcp" && rsvTok.authVia === "user-confirm-token" && rsvTok.goal.status === "active" && rsvTokReuse.ok === false && rsvTokReuse.code === "UNAUTHORIZED_RESUME" && histDec2.some((e) => e.event === "goal.acceptance.declined" && e.actor === "user:cli" && e.actorDeclaredBy === "user:mcp" && e.via === "user-confirm-token") && histDec2.some((e) => e.event === "goal.acceptance.resume_denied") &&
    lmDec.includes("gl.parseAcceptanceDecline(text)") && lmDec.includes("gl.resumeAcceptance(memLife"),
    JSON.stringify({ askN: askEvents.length, rs: { ok: rs1.ok, st: rs1.status, cleared: rs1.acceptanceAskedCleared }, noAuth: rsvNoAuth.code, empty: rsvEmpty.code + ":" + rsvEmpty.reason, vague: rsvVague.code, tok: { ok: rsvTok.ok, by: rsvTok.actorDeclaredBy, via: rsvTok.authVia }, reuse: rsvTokReuse.code }));

  // 29) r3 P2-2：用户授权命令签发 userConfirmToken（真实入口）→ system [agent-memory-goal-auth] 块交模型 → MCP/引擎用 token 完成；一次性/已用不再注入
  const pAc1 = gl.parseUserAuthorizationCommand("授权完成目标");
  const pAc2 = gl.parseUserAuthorizationCommand("授权取消目标 goal-abc123");
  const pAc3 = gl.parseUserAuthorizationCommand("授权 MCP 重开目标");
  const pAc4 = gl.parseUserAuthorizationCommand("允许验收目标");
  const pAc5 = gl.parseUserAuthorizationCommand("授权继续目标");
  const pAc6 = gl.parseUserAuthorizationCommand("允许恢复目标 goal-resume1");
  const pAcNo1 = gl.parseUserAuthorizationCommand("授权完成目标吗？");
  const pAcNo2 = gl.parseUserAuthorizationCommand("我想授权取消目标");
  const pAcNo3 = gl.parseUserAuthorizationCommand("授权取消");
  const mAuth = mkMem(); const gAuth = mkGoal(); await mAuth.setMeta("meta:goal:active", gAuth);
  const tkAuth = await gl.issueUserConfirmToken(mAuth, { goalId: gAuth.goalId, actions: ["complete"], actor: "user:opencode-prompt", now: Date.now(), ttlMs: 120000 });
  const recAuth = await mAuth.getMeta("meta:goal:user-token");
  const blkAuth = gl.renderUserAuthTokenBlock(recAuth, { maxTokens: 120 });
  const sysAuth = [];
  const ra1 = pluginHooks.applyGoalInjectionToSystem(sysAuth, null, null, { authToken: recAuth });
  const txAuth = sysAuth.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  await gl.askAcceptance(mAuth, { now: Date.now() });
  const doneAuth = await gl.completeGoal(mAuth, { goalId: gAuth.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:mcp", userConfirmToken: tkAuth.token, text: "验收合格", now: Date.now() });
  const recAfter = await mAuth.getMeta("meta:goal:user-token");
  const sysAuth2 = [];
  const ra2 = pluginHooks.applyGoalInjectionToSystem(sysAuth2, null, null, { authToken: recAfter });
  const txAuth2 = sysAuth2.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  const lmA = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  check("r3 P2-2 用户授权签发入口（真实可用）：parseUserAuthorizationCommand 正例 授权完成目标→complete / 授权取消目标 goal-abc123→cancel+goalId / 授权 MCP 重开目标→reopen / 允许验收目标→complete；反例 授权完成目标吗？/我想授权取消目标/授权取消 不匹配；签发 token → meta:goal:user-token（未用、2 分钟）；renderUserAuthTokenBlock 含 token/action/goalId/memory_goal_complete/userConfirmToken/有效至；applyGoalInjectionToSystem(...,{authToken}) → authApplied=true、system 含 [agent-memory-goal-auth] 与 token 与 memory_goal_complete 指引；用该 token 以 actor=mcp:agent/declaredActor=user:mcp 调 completeGoal → accepted（acceptedBy=user:opencode-prompt、actorDeclaredBy=user:mcp、authVia=user-confirm-token）；token 置 usedAt 后再 apply → authApplied=false、system 不含 auth 块（已用不再注入）；local-memory.ts 静态断言含 gl.parseUserAuthorizationCommand(text)+issueUserConfirmToken(memLife、meta:goal:user-token、[agent-memory-goal-auth]、renderUserAuthTokenBlock、gl.resumeAcceptance",
    pAc1.matched === true && pAc1.action === "complete" && pAc2.matched === true && pAc2.action === "cancel" && pAc2.goalId === "goal-abc123" && pAc3.matched === true && pAc3.action === "reopen" && pAc4.matched === true && pAc4.action === "complete" && pAc5.matched === true && pAc5.action === "resume" && pAc6.matched === true && pAc6.action === "resume" && pAc6.goalId === "goal-resume1" && pAcNo1.matched === false && pAcNo2.matched === false && pAcNo3.matched === false &&
    tkAuth.ok === true && recAuth && recAuth.goalId === gAuth.goalId && recAuth.actions.includes("complete") && recAuth.actor === "user:opencode-prompt" && recAuth.usedAt === null && blkAuth.valid === true && blkAuth.text.includes(tkAuth.token) && blkAuth.text.includes("memory_goal_complete") && blkAuth.text.includes("userConfirmToken=") && blkAuth.text.includes("有效至=") && ra1.authApplied === true && txAuth.includes("[agent-memory-goal-auth]") && txAuth.includes(tkAuth.token) && txAuth.includes("memory_goal_complete") &&
    doneAuth.ok === true && doneAuth.status === "accepted" && doneAuth.goal.acceptedBy === "user:opencode-prompt" && doneAuth.actorDeclaredBy === "user:mcp" && doneAuth.authVia === "user-confirm-token" && recAfter && recAfter.usedAt > 0 && ra2.authApplied === false && !txAuth2.includes("[agent-memory-goal-auth]") &&
    lmA.includes("gl.parseUserAuthorizationCommand(text)") && lmA.includes("gl.issueUserConfirmToken(memLife") && lmA.includes("meta:goal:user-token") && lmA.includes("[agent-memory-goal-auth]") && lmA.includes("renderUserAuthTokenBlock") && lmA.includes("gl.resumeAcceptance(memLife"),
    JSON.stringify({ ac: [pAc1.action, pAc2.action + ":" + pAc2.goalId, pAc3.action, pAc4.action, pAc5.action, pAc6.action], no: [pAcNo1.matched, pAcNo2.matched, pAcNo3.matched], blk: { valid: blkAuth.valid, tok: blkAuth.text.includes(tkAuth.token), tool: blkAuth.text.includes("memory_goal_complete") }, ra1: ra1.authApplied, ra2: ra2.authApplied, done: { ok: doneAuth.ok, by: doneAuth.goal && doneAuth.goal.acceptedBy, via: doneAuth.authVia }, used: recAfter && recAfter.usedAt > 0 }));

  // 30) r3 P2-3：在途取消（cancel_requested+declaredBranches）期间重发同一目标 → cancel superseded；旧分支上报/finalize 拒绝 CANCEL_SUPERSEDED，不误取消新 active
  const mIn = mkMem(); const gIn = mkGoal(); await mIn.setMeta("meta:goal:active", gIn);
  const rqIn = await gl.requestCancel(mIn, { goalId: gIn.goalId, actor: "user:cli", issuedBy: { sessionId: "s-404" }, now: 19000, declaredBranches: ["b1"] });
  const pInRe = P("/goal 完成 T404 验收与取消生命周期\n约束：不得写真实库\n验收：全链路通过");
  const actIn = await activateGoalWithConflictCheck(mIn, null, pInRe, { now: 19100, actor: "user:opencode-prompt" });
  const canIn = await mIn.getMeta("meta:goal:cancel");
  await mIn.setMeta("meta:goal:active", actIn.goal);
  const rbIn = await gl.reportBranchCanceled(mIn, { goalId: gIn.goalId, branchId: "b1", now: 19200, observedStopDelayMs: 200 });
  const finIn = await gl.finalizeCancel(mIn, { goalId: gIn.goalId, actor: "user:cli", now: 19300 });
  const actInAfter = await mIn.getMeta("meta:goal:active");
  const ledIn = await gl.getGoalLedger(mIn);
  check("r3 P2-3 在途取消重发保护：requestCancel(declaredBranches [b1]) → cancel_requested；同会话同文本重发（goalId 相同）→ next=activate、cancel 记录 superseded、新 active 写回；旧分支 reportBranchCanceled(b1) → CANCEL_SUPERSEDED（applied=false，不写 branch.canceled）；旧 cancel finalizeCancel → CANCEL_SUPERSEDED（不 finalize 新实例）；新 active 仍 active（未被误写 canceled）；ledger 无 branch.canceled 与 goal.cancel.finalized",
    rqIn.ok === true && rqIn.status === "cancel_requested" && actIn.ok === true && actIn.next === "activate" && canIn.status === "superseded" && actIn.goal.goalId === gIn.goalId && rbIn.ok === false && rbIn.code === "CANCEL_SUPERSEDED" && rbIn.applied === false && finIn.ok === false && finIn.code === "CANCEL_SUPERSEDED" && finIn.applied === false && actInAfter.status === "active" && actInAfter.goalId === gIn.goalId && !ledIn.some((e) => e.type === "branch.canceled" || e.type === "goal.cancel.finalized"),
    JSON.stringify({ rq: rqIn.status, next: actIn.next, can: canIn.status, rb: rbIn.code, fin: finIn.code, act: actInAfter.status, led: ledIn.map((e) => e.type) }));

  // 31) T407 前置（T404 r3 P3-3）：授权闭环钩子级行为测试——onPrompt 真实调用签发（goalId 缺省取 active/显式 goalId/无 active 不签发）→ onContext 等价令牌读取+applyGoalInjectionToSystem 注入 → MCP 代理用 token 完成验收 → 已用/过期不再注入
  const mapH = new Map();
  const gHook = mkGoal();
  mapH.set("meta:goal:active", gHook);
  const mkCtxMap = (m) => ({ storage: { get: async (k) => m.get(k), set: async (k, v) => { m.set(k, v); return true; }, remove: async (k) => { m.delete(k); return true; } }, location: { directory: "." }, options: { isolate: true, goalBudgetTokens: 512 } });
  const hctx = mkCtxMap(mapH);
  await pluginHooks.onPrompt(hctx, { sessionID: "s-hook", messageID: "m-hook-1", prompt: { text: "授权完成目标" } });
  const tkHook1 = mapH.get("meta:goal:user-token");
  await pluginHooks.onPrompt(hctx, { sessionID: "s-hook", messageID: "m-hook-2", prompt: { text: "授权取消目标 goal-abc123" } });
  const tkHook2 = mapH.get("meta:goal:user-token");
  await pluginHooks.onPrompt(hctx, { sessionID: "s-hook", messageID: "m-hook-2b", prompt: { text: "授权完成目标吗？" } });
  const tkHook2b = mapH.get("meta:goal:user-token");
  const mapNo = new Map();
  const hctxNo = mkCtxMap(mapNo);
  await pluginHooks.onPrompt(hctxNo, { sessionID: "s-hook-no", messageID: "m-hook-3", prompt: { text: "授权完成目标" } });
  await pluginHooks.onPrompt(hctxNo, { sessionID: "s-hook-no", messageID: "m-hook-4", prompt: { text: "随便聊聊" } });
  const mapNoHas = mapNo.has("meta:goal:user-token");
  // onContext 令牌读取（镜像 local-memory.ts onContext 5089-5097 的判定；下方静态断言保证一致）
  const readCtxToken = (rec, now) => (rec && typeof rec === "object" && rec.token && !rec.usedAt && Number(rec.expiresAt || 0) > now ? rec : null);
  const nowHook = Date.now();
  const sysHook1 = [];
  const giHook1 = pluginHooks.applyGoalInjectionToSystem(sysHook1, null, null, { authToken: readCtxToken(tkHook1, nowHook) });
  const txHook1 = sysHook1.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  // 授权闭环：awaiting 目标 + onPrompt 签发 token → MCP 代理 completeGoal 用 token 成功 → 已用后不再注入
  const mapH2 = new Map();
  const gHook2 = mkGoal();
  mapH2.set("meta:goal:active", gHook2);
  const mHook2 = { getMeta: async (k) => mapH2.get(k), setMeta: async (k, v) => { mapH2.set(k, v); return true; }, flush: () => {} };
  await gl.askAcceptance(mHook2, { now: nowHook });
  await pluginHooks.onPrompt(mkCtxMap(mapH2), { sessionID: "s-hook2", messageID: "m-hook-5", prompt: { text: "授权完成目标" } });
  const tkHook3 = mapH2.get("meta:goal:user-token");
  const gcHook = await gl.completeGoal(mHook2, { goalId: gHook2.goalId, revision: 1, actor: "mcp:agent", declaredActor: "user:mcp", userConfirmToken: tkHook3.token, text: "验收合格", now: nowHook + 10 });
  const tkHookUsed = mapH2.get("meta:goal:user-token");
  const sysHookUsed = [];
  const giHookUsed = pluginHooks.applyGoalInjectionToSystem(sysHookUsed, null, null, { authToken: readCtxToken(tkHookUsed, nowHook + 20) });
  const txHookUsed = sysHookUsed.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  const sysHookExp = [];
  const tkHookExpired = { token: "ut-expired-hook", goalId: gHook2.goalId, actions: ["complete"], expiresAt: nowHook - 1, usedAt: null };
  const giHookExp = pluginHooks.applyGoalInjectionToSystem(sysHookExp, null, null, { authToken: readCtxToken(tkHookExpired, nowHook) });
  const txHookExp = sysHookExp.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  const lmHook = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  check("T407 前置（T404 r3 P3-3 钩子级闭环）：真实 onPrompt 授权命令（授权完成目标）→ meta:goal:user-token（goalId=active、actions=[complete]、actor=user:opencode-prompt、TTL 120000、usedAt=null）；授权取消目标 goal-abc123 → goalId=goal-abc123/actions=[cancel]；“授权完成目标吗？”不覆盖 token；无活动目标 onPrompt 授权命令不签发（无 token）；onContext 令牌读取（有效未用未过期→rec）→ applyGoalInjectionToSystem 注入 [agent-memory-goal-auth] 含 token/memory_goal_complete/userConfirmToken=；awaiting 目标用 onPrompt 签发 token 以 actor=mcp:agent/declaredActor=user:mcp 调 completeGoal → accepted（acceptedBy=user:opencode-prompt、authVia=user-confirm-token、usedAt 置位）；已用后读取 null → authApplied=false 且不含 auth 块；过期（expiresAt<now）→ null 不注入；静态断言 onContext 读令牌判定行",
    tkHook1 && tkHook1.goalId === gHook.goalId && JSON.stringify(tkHook1.actions) === JSON.stringify(["complete"]) && tkHook1.actor === "user:opencode-prompt" && tkHook1.usedAt === null && tkHook1.expiresAt - tkHook1.at === 120000 &&
    tkHook2 && tkHook2.goalId === "goal-abc123" && JSON.stringify(tkHook2.actions) === JSON.stringify(["cancel"]) && tkHook2b && tkHook2b.goalId === "goal-abc123" && JSON.stringify(tkHook2b.actions) === JSON.stringify(["cancel"]) &&
    mapNoHas === false &&
    readCtxToken(tkHook1, nowHook) !== null && giHook1 && giHook1.authApplied === true && txHook1.includes("[agent-memory-goal-auth]") && txHook1.includes(tkHook1.token) && txHook1.includes("memory_goal_complete") && txHook1.includes("userConfirmToken=") &&
    tkHook3 && JSON.stringify(tkHook3.actions) === JSON.stringify(["complete"]) && gcHook.ok === true && gcHook.status === "accepted" && gcHook.goal.acceptedBy === "user:opencode-prompt" && gcHook.actorDeclaredBy === "user:mcp" && gcHook.authVia === "user-confirm-token" && tkHookUsed && tkHookUsed.usedAt > 0 &&
    readCtxToken(tkHookUsed, nowHook + 20) === null && giHookUsed && giHookUsed.authApplied === false && !txHookUsed.includes("[agent-memory-goal-auth]") &&
    readCtxToken(tkHookExpired, nowHook) === null && giHookExp && giHookExp.authApplied === false && !txHookExp.includes("[agent-memory-goal-auth]") &&
    lmHook.includes("const authTokRec = await sGet(ctx, \"meta:goal:user-token\");") && lmHook.includes("!authTokRec.usedAt && Number(authTokRec.expiresAt || 0) > Date.now()") && lmHook.includes("applyGoalInjectionToSystem(event.system, gp, pendingConflict, { maxTokens: Math.min(300, slotLeft), slotLeft, authToken })"),
    JSON.stringify({ tk1: tkHook1 && { goalId: tkHook1.goalId, actions: tkHook1.actions, actor: tkHook1.actor, ttl: tkHook1.expiresAt - tkHook1.at, used: tkHook1.usedAt }, tk2: tkHook2 && { goalId: tkHook2.goalId, actions: tkHook2.actions }, noActive: mapNoHas, gi1: giHook1 && giHook1.authApplied, done: { ok: gcHook.ok, status: gcHook.status, by: gcHook.goal && gcHook.goal.acceptedBy, via: gcHook.authVia }, used: tkHookUsed && tkHookUsed.usedAt > 0, giUsed: giHookUsed && giHookUsed.authApplied, giExp: giHookExp && giHookExp.authApplied }));

} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "\nT404 GOAL LIFECYCLE OK" : "\nT404 GOAL LIFECYCLE FAIL " + fail);
process.exitCode = fail ? 1 : 0;
