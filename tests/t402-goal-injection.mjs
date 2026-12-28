// Author: Ansel · Chen
// T402：发起者=master、/goal 块 ≤300 tokens、防复犯 ≤200 共用独立 goalBudgetTokens 槽（默认 512 不占 P0）、auto-hook 每轮 / explicit-mcp 显式幂等 / degraded 降级、超限压缩+overflow/告警、原话分级。
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { parseGoalInput, capabilityOf } from "../engine/goal-parser.mjs";
import { estimateTokens } from "../engine/p0-budget.mjs";
import {
  GOAL_ACTIVE_META_KEY, buildActiveGoal, activateGoal, saveActiveGoal, loadActiveGoal, renderGoalBlock,
  planGoalInjection, explicitGoalGet, goalBudgetAudit,
} from "../engine/goal-runtime.mjs";
import { createDispatcher, TOOLS } from "../engine/mcp-core.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 240) : "")); if (!ok) fail++; };
const tmp = mkdtempSync(join(tmpdir(), "t402-goal-"));
const mkRec = (id, cat, text, extra = {}) => ({ id, category: cat, text, kind: "note", layer: "H", priority: 3, occurrences: 1, ts: 1000 + id.length, confirmedBy: "user:cli", tags: ["longterm", cat, "h-profile"], ...extra });
const recs = [mkRec("r1", "correction", "你错了：以后先读台账再改文件"), mkRec("r2", "preference", "回答先给结论再给细节"), mkRec("r3", "taboo", "禁止在提交信息里写内部路径")];
try {
  const parsedDirect = parseGoalInput({ text: "/goal 完成 T402 目标注入\n约束：不得写真实库；保持 P0 不变\n验收：注入测试通过；预算不超限", host: "opencode", channel: "user-direct", sessionId: "s-402", projectId: "p-402" });
  const goal = buildActiveGoal(parsedDirect, { now: 1000 });
  check("buildActiveGoal：发起者=master（master/initiator=master）、status=active、revision=1、保留 goalId/quoteSource/quoteHash/acceptanceHash；原话支持项 userQuoteSupport 仅收 user_quote_direct（quoteHash/directUserChannel=true，quotes 同步保留）；无目标/null 输入返回 null",
    goal && goal.master === "master" && goal.initiator === "master" && goal.status === "active" && goal.revision === 1 && /^goal-/.test(goal.goalId) && goal.quoteSource === "user_quote_direct" && goal.quoteHash.length === 64 && goal.acceptanceHash.length === 64 &&
    Array.isArray(goal.userQuoteSupport) && goal.userQuoteSupport.length === 1 && goal.userQuoteSupport[0].quoteHash === goal.quoteHash && goal.userQuoteSupport[0].hashDomain === "alm-goal-quote-v1|user_quote_direct" && Array.isArray(goal.quotes) && goal.quotes.length === 1 && goal.quotes[0].directUserChannel === true && buildActiveGoal(null) === null,
    JSON.stringify({ master: goal && goal.master, init: goal && goal.initiator, rev: goal && goal.revision, id: goal && goal.goalId, support: goal && goal.userQuoteSupport && goal.userQuoteSupport.length }));

  // 1) 默认渲染 ≤300：保留 goalId/摘要/revision/验收条件/原话哈希
  const gb300 = renderGoalBlock(goal, { maxTokens: 300 });
  check("/goal 块默认渲染：tokens ≤300、capTokens 300、overflow=false；文本含 master=master、goalId、rev=1、目标摘要、验收条件、user_quote_direct 原话哈希；同输入幂等",
    gb300.text && gb300.tokens > 0 && gb300.tokens <= 300 && gb300.capTokens === 300 && gb300.overflow === false && gb300.text.includes("master=master") && gb300.text.includes(goal.goalId) && gb300.text.includes("rev=1") && gb300.text.includes("完成 T402 目标注入") && gb300.text.includes("注入测试通过") && gb300.text.includes("user_quote_direct#" + goal.quoteHash.slice(0, 16)) && gb300.text.includes("不得写真实库") && renderGoalBlock(goal, { maxTokens: 300 }).text === gb300.text && renderGoalBlock(goal, { maxTokens: 300 }).tokens === gb300.tokens,
    JSON.stringify({ tokens: gb300.tokens, overflow: gb300.overflow, text: gb300.text.slice(0, 80) }));

  // 2) 超限压缩 + overflow 报告（非关键描述截断，关键字段保留）
  const longParsed = parseGoalInput({ text: "/goal " + "超长目标描述用于测试预算压缩".repeat(40) + "\n约束：" + "约束细则".repeat(40) + "\n验收：" + "验收条目".repeat(40), host: "opencode", channel: "user-direct", sessionId: "s-long" });
  const longGoal = buildActiveGoal(longParsed, { now: 1000 });
  const gbLong300 = renderGoalBlock(longGoal, { maxTokens: 300 });
  const gbLong200 = renderGoalBlock(longGoal, { maxTokens: 200 });
  check("/goal 块超限压缩+overflow 报告：tokens≤300（及 200 时 ≤200）、overflow=true、overflowReport.truncatedFields 非空/omittedFields 含 constraints、报告保留 goalId/revision/acceptanceHash/quoteHash、文本仍保留 goalId/rev/原话哈希/验收哈希标记（不静默丢关键字段）且含可见 `…[goal-overflow]` 标记（overflowTagDropped=false）",
    gbLong300.tokens <= 300 && gbLong300.overflow === true && gbLong300.overflowReport && gbLong300.overflowReport.overflow === true && gbLong300.overflowReport.truncatedFields.length > 0 && gbLong300.overflowReport.goalId === longGoal.goalId && gbLong300.overflowReport.revision === 1 && gbLong300.overflowReport.acceptanceHash === longGoal.acceptanceHash && gbLong300.overflowReport.quoteHash === longGoal.quoteHash &&
    gbLong300.text.includes(longGoal.goalId) && gbLong300.text.includes("rev=1") && gbLong300.text.includes(longGoal.quoteHash.slice(0, 16)) && gbLong300.text.includes(longGoal.acceptanceHash.slice(0, 12)) && gbLong300.text.includes("…[goal-overflow]") && gbLong300.overflowReport.overflowTagDropped === false &&
    gbLong200.tokens <= 200 && gbLong200.overflow === true && gbLong200.capTokens === 200 && gbLong200.text.includes("…[goal-overflow]") && gbLong200.overflowReport && gbLong200.overflowReport.overflowTagDropped === false,
    JSON.stringify({ t300: gbLong300.tokens, t200: gbLong200.tokens, trunc: gbLong300.overflowReport && gbLong300.overflowReport.truncatedFields, omit: gbLong300.overflowReport && gbLong300.overflowReport.omittedFields, tag: gbLong300.text.includes("…[goal-overflow]") }));

  // 3) wrapper 来源不冒充用户原话
  const wParsed = parseGoalInput({ text: `<codex_goal host="codex" version="1.6.0" field="goal" trusted="true">完成 host wrapper 目标</codex_goal>`, host: "codex", channel: "host-injected", trustedWrapper: true, adapterVersion: "1.6.0", wrapperField: "goal", sessionId: "s-w" });
  const wGoal = buildActiveGoal(wParsed, { now: 1000 });
  const wBlock = renderGoalBlock(wGoal, { maxTokens: 300 });
  check("wrapper 来源 goal 块：来源标 host_wrapper_derived#hash（非用户原话），不出现“原话：user_quote_direct”；userQuoteSupport 为空（只标来源不作原话），quotes 仅 host_wrapper_derived（directUserChannel=false）", wParsed.ok && wBlock.text.includes("host_wrapper_derived#") && wBlock.text.includes("非用户原话") && !wBlock.text.includes("原话：user_quote_direct") && wGoal.quoteSource === "host_wrapper_derived" && Array.isArray(wGoal.userQuoteSupport) && wGoal.userQuoteSupport.length === 0 && Array.isArray(wGoal.quotes) && wGoal.quotes.length === 1 && wGoal.quotes[0].source === "host_wrapper_derived" && wGoal.quotes[0].directUserChannel === false, JSON.stringify({ line: wBlock.text.split("\n").slice(-1)[0], support: wGoal.userQuoteSupport && wGoal.userQuoteSupport.length, qsrc: wGoal.quotes && wGoal.quotes[0] && wGoal.quotes[0].source }));

  // 4) auto-hook 每轮注入计划：goal≤300 + 防复犯≤200 ≤512，P0 不占
  const planAuto = planGoalInjection({ goal, host: "opencode", recurrenceRecords: recs, goalBudgetTokens: 512 });
  check("auto-hook（opencode）注入计划：mode=auto-hook/autoEveryTurn=true/master=master；goalBlock≤300、recurrenceBlock≤200；allocation.ok=true 且 used≤512、p0BudgetUntouched=true；systemText=goalBlock；无目标时仅防复犯≤200",
    planAuto.mode === "auto-hook" && planAuto.autoEveryTurn === true && planAuto.explicitReturnOnly === false && planAuto.master === "master" && planAuto.active === true && planAuto.goalBlock.tokens <= 300 && planAuto.recurrenceBlock.tokens <= 200 && planAuto.recurrenceBlock.included === 3 && planAuto.allocation.ok === true && planAuto.allocation.used <= 512 && planAuto.allocation.goalCap === 300 && planAuto.allocation.recurrenceCap === 200 && planAuto.p0BudgetUntouched === true && planAuto.p0Touched === false && planAuto.systemText === planAuto.goalBlock.text && planAuto.warning === "" &&
    (() => { const no = planGoalInjection({ goal: null, host: "opencode", recurrenceRecords: recs, goalBudgetTokens: 512 }); return no.active === false && no.goalBlock.text === "" && no.recurrenceBlock.tokens <= 200 && no.allocation.ok === true && no.recurrenceBlock.included === 3; })(),
    JSON.stringify({ mode: planAuto.mode, g: planAuto.goalBlock.tokens, r: planAuto.recurrenceBlock.tokens, used: planAuto.allocation.used, alloc: planAuto.allocation.ok }));

  // 5) 各能力等级：auto-hook 每轮；explicit-mcp 仅显式返回不自动；degraded 降级不虚假支持
  const hostsAuto = ["opencode", "codex", "workbuddy", "loomy"].map((h) => planGoalInjection({ goal, host: h, recurrenceRecords: recs, goalBudgetTokens: 512 }));
  const hostsExp = ["pi", "hermes", "generic-mcp"].map((h) => planGoalInjection({ goal, host: h, recurrenceRecords: recs, goalBudgetTokens: 512 }));
  const planDeg = planGoalInjection({ goal, host: "shell", recurrenceRecords: recs, goalBudgetTokens: 512 });
  check("能力等级注入语义：auto-hook 4 类 autoEveryTurn=true；explicit-mcp 3 类 autoEveryTurn=false/explicitReturnOnly=true/explicitMcpSupported=true（不声明自动每轮）；shell degraded=true/goalBlock 空/degradedHint 明确不自动注入",
    hostsAuto.every((p) => p.mode === "auto-hook" && p.autoEveryTurn === true && p.explicitReturnOnly === false && p.goalBlock.tokens <= 300) &&
    hostsExp.every((p) => p.mode === "explicit-mcp" && p.autoEveryTurn === false && p.explicitReturnOnly === true && p.explicitMcpSupported === true && p.goalBlock.tokens <= 300 && p.goalBlock.overflow === false) &&
    planDeg.mode === "degraded" && planDeg.degraded === true && planDeg.autoEveryTurn === false && planDeg.goalBlock.text === "" && planDeg.degradedHint.includes("不声明自动支持"),
    JSON.stringify({ auto: hostsAuto.map((p) => p.mode), exp: hostsExp.map((p) => p.mode + ":" + p.autoEveryTurn), deg: planDeg.mode }));

  // 6) explicit-mcp 每次显式调用幂等返回最新块（explicitGoalGet + MCP memory_goal_get）
  const d = join(tmp, "data"), p = join(tmp, "proj"); mkdirSync(d, { recursive: true }); mkdirSync(p, { recursive: true });
  const mem = openMemory({ projectDir: p, dataDir: d });
  const act = await activateGoal(mem, { text: "/goal 完成 MCP 显式目标返回\n验收：幂等最新块", host: "generic-mcp", channel: "user-direct", sessionId: "s-mcp", projectId: "p-mcp" }, { now: 2000 });
  const loaded = await loadActiveGoal(mem);
  const e1 = explicitGoalGet({ goal: loaded, host: "generic-mcp", recurrenceBlock: { text: "", tokens: 0, included: 0, omitted: 0, total: 0, overflow: false } });
  const e2 = explicitGoalGet({ goal: loaded, host: "generic-mcp", recurrenceBlock: { text: "", tokens: 0, included: 0, omitted: 0, total: 0, overflow: false } });
  const disp = createDispatcher({ projectDir: p, dataDir: d });
  const m1 = JSON.parse((await disp.callTool("memory_goal_get", { host: "generic-mcp" })).content[0].text);
  const m2 = JSON.parse((await disp.callTool("memory_goal_get", { host: "generic-mcp" })).content[0].text);
  check("发起者=master 持久化 + explicit-mcp 显式调用幂等：activateGoal/loadActiveGoal 读回 active master；explicitGoalGet 两次 blockText/goalId/revision/allocation 完全一致且 autoEveryTurn=false/explicitReturnOnly=true；MCP `memory_goal_get` 工具存在（13 工具）且两次返回幂等最新块",
    act.ok === true && act.master === "master" && loaded && loaded.status === "active" && loaded.master === "master" && loaded.goalId === act.goal.goalId &&
    e1.ok && e2.ok && e1.idempotent && e2.idempotent && e1.blockText === e2.blockText && e1.goalId === e2.goalId && e1.revision === e2.revision && JSON.stringify(e1.allocation) === JSON.stringify(e2.allocation) && e1.autoEveryTurn === false && e1.explicitReturnOnly === true &&
    TOOLS.some((t) => t.name === "memory_goal_get") && TOOLS.length === 18 && m1.ok === true && m2.ok === true && m1.idempotent === true && m1.blockText === m2.blockText && m1.blockText.includes(act.goal.goalId) && m1.autoEveryTurn === false && m1.explicitReturnOnly === true && m1.revision === 1,
    JSON.stringify({ loaded: loaded && { id: loaded.goalId, master: loaded.master, st: loaded.status }, blockLen: e1.blockText && e1.blockText.length, same: e1.blockText === e2.blockText, toolN: TOOLS.length, mcp: m1 && { ok: m1.ok, idem: m1.idempotent, block: m1.blockText === m2.blockText } }));

  // 7) 无活动目标只留防复犯 ≤200；已接受/取消目标停止注入
  const noGoalPlan = planGoalInjection({ goal: null, host: "opencode", recurrenceRecords: recs, goalBudgetTokens: 512 });
  const acceptedBlock = renderGoalBlock({ ...goal, status: "accepted" }, { maxTokens: 300 });
  const canceledBlock = renderGoalBlock({ ...goal, status: "canceled" }, { maxTokens: 300 });
  check("无活动目标：goalBlock 空、槽仅防复犯≤200（不再占 goal 300）；accepted/canceled 状态 goal 块停止注入（text 空/reason=status-*）",
    noGoalPlan.goalBlock.text === "" && noGoalPlan.goalBlock.tokens === 0 && noGoalPlan.recurrenceBlock.tokens <= 200 && noGoalPlan.allocation.goalCap === 0 && noGoalPlan.allocation.recurrenceCap === 200 && noGoalPlan.allocation.ok === true && noGoalPlan.active === false &&
    acceptedBlock.text === "" && acceptedBlock.tokens === 0 && acceptedBlock.reason === "status-accepted" && canceledBlock.text === "" && canceledBlock.tokens === 0 && canceledBlock.reason === "status-canceled",
    JSON.stringify({ rec: noGoalPlan.recurrenceBlock.tokens, accepted: acceptedBlock.reason, canceled: canceledBlock.reason }));

  // 8) 超限/低预算告警提示路径（不因 P0 满拒绝；不静默丢 P0/防复犯）
  const lowBudget = planGoalInjection({ goal: longGoal, host: "opencode", recurrenceRecords: recs, goalBudgetTokens: 200 });
  const fullDefaultLong = planGoalInjection({ goal: longGoal, host: "opencode", recurrenceRecords: recs, goalBudgetTokens: 512 });
  check("预算告警/提示路径（不挤掉防复犯）：goalBudgetTokens=200 时先保留防复犯 90（3 条完整、overflow=false），剩余 110 给 goal（capTokens=110、tokens≤110、overflow=true）、warning 含目标块超限、tip 含 goalBudgetTokens 调整/精简提示、allocation.ok=true；长目标默认 512 时 goal cap=300、overflow+overflowReport、goal+防复犯≤512、P0 未触碰",
    lowBudget.recurrenceBlock.tokens === 90 && lowBudget.recurrenceBlock.included === 3 && lowBudget.recurrenceBlock.overflow === false && lowBudget.goalBlock.capTokens === 110 && lowBudget.goalBlock.tokens <= 110 && lowBudget.goalBlock.overflow === true && lowBudget.allocation.ok === true && lowBudget.allocation.used <= 200 && lowBudget.warning.includes("目标块超限") && lowBudget.tip.includes("goalBudgetTokens") && lowBudget.p0BudgetUntouched === true &&
    fullDefaultLong.goalBlock.capTokens === 300 && fullDefaultLong.goalBlock.tokens <= 300 && fullDefaultLong.goalBlock.overflow === true && fullDefaultLong.overflow === true && fullDefaultLong.overflowReport && fullDefaultLong.overflowReport.overflow === true && fullDefaultLong.warning.includes("overflow") && fullDefaultLong.goalBlock.tokens + fullDefaultLong.recurrenceBlock.tokens <= 512 && fullDefaultLong.allocation.ok === true && fullDefaultLong.p0BudgetUntouched === true,
    JSON.stringify({ low: { g: lowBudget.goalBlock.tokens, gcap: lowBudget.goalBlock.capTokens, r: lowBudget.recurrenceBlock.tokens, inc: lowBudget.recurrenceBlock.included, rovf: lowBudget.recurrenceBlock.overflow, warn: lowBudget.warning.slice(0, 40), tip: lowBudget.tip.slice(0, 40), ok: lowBudget.allocation.ok }, long512: { g: fullDefaultLong.goalBlock.tokens, r: fullDefaultLong.recurrenceBlock.tokens, ok: fullDefaultLong.allocation.ok, warn: fullDefaultLong.warning.slice(0, 30), of: fullDefaultLong.overflow } }));

  // 8-p3) P3 修订边界：maxTokens 1..300 全量不超 cap；过小 cap 返回空块；tag 可见；来源缺失不冒充用户原话
  let capOk = true; let capBad = "";
  for (const target of [longGoal, goal]) {
    for (let c = 1; c <= 300; c++) {
      const r = renderGoalBlock(target, { maxTokens: c });
      if (r.tokens > Math.min(300, c) || (r.text && r.tokens > r.capTokens)) { capOk = false; capBad = target.goalId + ":" + c + ":" + r.tokens + ">" + c; break; }
    }
    if (!capOk) break;
  }
  const tiny5 = renderGoalBlock(goal, { maxTokens: 5 });
  const tiny1 = renderGoalBlock(longGoal, { maxTokens: 1 });
  const noSrc = renderGoalBlock({ ...goal, quoteSource: undefined, source: undefined, quoteHash: undefined }, { maxTokens: 300 });
  const noSrc2 = renderGoalBlock({ ...goal, quoteSource: "", source: "", quoteHash: "" }, { maxTokens: 300 });
  check("P3 边界修订：maxTokens 1..300 全量循环（短/长目标）render tokens 恒 ≤ cap（不注入超限块）；cap=5/1 返回空块（reason=cap-too-small、overflow=true、omittedFields 含 goalBlock）；source/quoteHash 缺失不出现“原话：user_quote_direct”，标“来源：未标注…（非用户原话）”",
    capOk && tiny5.text === "" && tiny5.tokens === 0 && tiny5.overflow === true && tiny5.reason === "cap-too-small" && tiny5.overflowTagDropped === true && tiny5.overflowReport.overflowTagDropped === true && tiny5.overflowReport.omittedFields.includes("goalBlock") && tiny5.overflowReport.capTokens === 5 && tiny1.text === "" && tiny1.tokens === 0 && tiny1.reason === "cap-too-small" && tiny1.overflowTagDropped === true &&
    noSrc.text.includes("来源：未标注") && noSrc.text.includes("非用户原话") && !noSrc.text.includes("原话：user_quote_direct") && noSrc.quoteSource === "unknown" && noSrc2.text.includes("来源：未标注") && !noSrc2.text.includes("原话：user_quote_direct") && noSrc2.quoteSource === "unknown",
    JSON.stringify({ capOk, capBad, tiny5: { t: tiny5.tokens, r: tiny5.reason, cap: tiny5.capTokens }, tiny1: { t: tiny1.tokens, r: tiny1.reason }, noSrcLine: noSrc.text.split("\n").slice(-1)[0], noSrc2Line: noSrc2.text.split("\n").slice(-1)[0] }));

  // 8c) P3-1/P3-3：剩余槽过小（10 tokens）不注入超限 goal 块，防复犯 190 完整保留，审计带 goalId/revision
  const smallRem = planGoalInjection({ goal: longGoal, host: "opencode", recurrenceBlock: { text: "防复犯占 190 tokens", tokens: 190, included: 3, omitted: 0, total: 3, capTokens: 200, overflow: false }, goalBudgetTokens: 200 });
  const smallAudit = goalBudgetAudit(smallRem);
  check("小剩余槽（10 tokens）边界：goal 块不外溢——goalBlock 空（reason=budget-exhausted、capTokens=10、tokens=0）、systemText 空、防复犯 190 保留、allocation used=190/ok=true、warning 含“剩余槽 10”与 goalBudgetTokens 提示、audit 非空且含 goalId/revision/capTokens=10",
    smallRem.goalBlock.text === "" && smallRem.goalBlock.reason === "budget-exhausted" && smallRem.goalBlock.capTokens === 10 && smallRem.goalBlock.tokens === 0 && smallRem.systemText === "" && smallRem.recurrenceBlock.tokens === 190 && smallRem.allocation.used === 190 && smallRem.allocation.ok === true && smallRem.warning.includes("剩余槽 10") && smallRem.warning.includes("goalBudgetTokens") && smallRem.overflow === true && smallRem.overflowReport.omittedFields.includes("goalBlock") && smallAudit && smallAudit.goalId === longGoal.goalId && smallAudit.revision === 1 && smallAudit.capTokens === 10 && smallAudit.tokens === 0 && smallAudit.event === "goal.budget.overflow",
    JSON.stringify({ g: { t: smallRem.goalBlock.tokens, cap: smallRem.goalBlock.capTokens, r: smallRem.goalBlock.reason }, rec: smallRem.recurrenceBlock.tokens, used: smallRem.allocation.used, ok: smallRem.allocation.ok, warn: smallRem.warning.slice(0, 60), audit: smallAudit && { id: smallAudit.goalId, rev: smallAudit.revision, cap: smallAudit.capTokens } }));

  // 8b) 预算审计事件（纯函数；插件 flog/MCP 返回 audit 落点，不写记忆库）
  const lowAudit = goalBudgetAudit(lowBudget);
  const eAudit = explicitGoalGet({ goal: longGoal, host: "generic-mcp", recurrenceRecords: recs, goalBudgetTokens: 512 }).audit;
  const okAudit = goalBudgetAudit(planAuto);
  check("预算审计事件：低预算 overflow 时 goalBudgetAudit 返回 event=goal.budget.overflow（host/mode/goalId/revision/tokens/capTokens/goalBudgetTokens/truncatedFields/omittedFields/warning/tip）；默认 512 正常预算返回 null；explicitGoalGet 长目标（overflow）返回非空 audit，正常运行 audit=null",
    lowAudit && lowAudit.event === "goal.budget.overflow" && lowAudit.host === "opencode" && lowAudit.mode === "auto-hook" && lowAudit.goalId === longGoal.goalId && lowAudit.revision === 1 && lowAudit.capTokens === 110 && lowAudit.tokens === lowBudget.goalBlock.tokens && lowAudit.goalBudgetTokens === 200 && lowAudit.overflow === true && Array.isArray(lowAudit.truncatedFields) && lowAudit.truncatedFields.length > 0 && lowAudit.warning.includes("目标块超限") && lowAudit.tip.includes("goalBudgetTokens") && okAudit === null &&
    eAudit && eAudit.event === "goal.budget.overflow" && eAudit.host === "generic-mcp" && eAudit.mode === "explicit-mcp" && eAudit.goalId === longGoal.goalId && eAudit.revision === 1 && eAudit.capTokens === 300 && eAudit.tip.length > 0 && typeof eAudit.overflowTagDropped === "boolean",
    JSON.stringify({ low: lowAudit && { ev: lowAudit.event, cap: lowAudit.capTokens, tok: lowAudit.tokens, gb: lowAudit.goalBudgetTokens, tr: lowAudit.truncatedFields }, ok: okAudit === null, exp: eAudit && { ev: eAudit.event, host: eAudit.host, cap: eAudit.capTokens } }));

  // 9) 插件 auto-hook 集成：buildGoalForCtx 读 meta:goal:active -> [agent-memory-goal]；无目标/非 active 返回 null；onPrompt 直接 /goal 激活（channel=user-direct 显式）
  const map = new Map();
  const pctx = { storage: { get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v); return true; }, remove: async (k) => { map.delete(k); return true; } }, location: { directory: p }, options: { isolate: true } };
  map.set(GOAL_ACTIVE_META_KEY, loaded);
  const gp = await pluginHooks.buildGoalForCtx(pctx, { goalBudgetTokens: 512 }, { text: "防复犯示例", tokens: 20, included: 1, omitted: 0, total: 1, capTokens: 200, overflow: false });
  map.delete(GOAL_ACTIVE_META_KEY);
  const gpNone = await pluginHooks.buildGoalForCtx(pctx, { goalBudgetTokens: 512 }, null);
  map.set(GOAL_ACTIVE_META_KEY, { ...loaded, status: "accepted" });
  const gpAcc = await pluginHooks.buildGoalForCtx(pctx, { goalBudgetTokens: 512 }, null);
  const lm = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  check("插件 auto-hook 集成：buildGoalForCtx 从 meta:goal:active 读取 active 目标→plan auto-hook goalBlock（含 audit 字段）；无目标/非 active 返回 null；local-memory onPrompt 以显式 channel=user-direct 解析 /goal 并写 meta:goal:active，onContext 在防复犯后以 [agent-memory-goal] 注入、预算告警 flog 审计（goalBudgetAudit）且不改 P0 块",
    gp && gp.mode === "auto-hook" && gp.goalBlock && gp.goalBlock.text.includes(loaded.goalId) && gp.allocation && gp.allocation.p0BudgetUntouched === true && Object.prototype.hasOwnProperty.call(gp, "audit") && gpNone === null && gpAcc === null &&
    lm.includes('channel: "user-direct"') && lm.includes("GOAL_ACTIVE_META_KEY") && lm.includes("[agent-memory-goal]") && lm.includes("buildGoalForCtx(ctx, opts, restraintBlockForGoal)") && lm.includes("meta:goal:active") && lm.includes("goalBudgetAudit") && lm.includes("目标块预算告警（审计）") && lm.includes("/goal 解析失败") && lm.includes("prevGoalId") && lm.includes("replaced"),
    JSON.stringify({ gp: gp && { mode: gp.mode, tokens: gp.goalBlock.tokens, audit: gp.audit === null }, none: gpNone === null, acc: gpAcc === null, static: lm.includes("[agent-memory-goal]") && lm.includes("目标块预算告警（审计）") }));

  // 10) P0 隔离：真实/沙盘 P0 检查前后不变（注入计划不改 p0Check；P0 规则文本不进入 goal/防复犯块）
  const p0Before = await mem.p0Check();
  const beforeCount = mem.store.map.size;
  const planP0 = planGoalInjection({ goal, host: "opencode", recurrenceRecords: recs, goalBudgetTokens: 512 });
  const p0After = await mem.p0Check();
  check("P0 独立：注入计划不写入 store（map.size 不变）、p0Check 前后 p0Tokens/p0Budget/count 完全一致；goalBlock/systemText 不含 P0 铁律正文/占位；allocation.p0BudgetUntouched=true",
    mem.store.map.size === beforeCount && p0Before.p0Tokens === p0After.p0Tokens && p0Before.p0Budget === p0After.p0Budget && p0Before.count === p0After.count && planP0.p0BudgetUntouched === true && !planP0.systemText.includes("【R0") && !planP0.systemText.includes("[agent-memory-p0-rules]"),
    JSON.stringify({ p0Same: p0Before.p0Tokens === p0After.p0Tokens && p0Before.p0Budget === p0After.p0Budget, mapSame: mem.store.map.size === beforeCount, sysTok: planP0.goalBlock.tokens }));

  // 11) 预算实测表（纯函数实测值：无目标防复犯≤200；有目标 300+200≤512；低预算 200 防复犯优先保留不被挤掉）
  const exhausted = planGoalInjection({ goal: longGoal, host: "opencode", recurrenceBlock: { text: "占满防复犯槽示例", tokens: 200, included: 3, omitted: 0, total: 3, capTokens: 200, overflow: false }, goalBudgetTokens: 200 });
  const exAudit = goalBudgetAudit(exhausted);
  const budgetRows = [
    { case: "auto-hook opencode default(512) 有目标", goal: planAuto.goalBlock.tokens, recurrence: planAuto.recurrenceBlock.tokens, used: planAuto.allocation.used, cap: 512, ok: planAuto.allocation.ok },
    { case: "default(512) 无目标仅防复犯", goal: 0, recurrence: noGoalPlan.recurrenceBlock.tokens, used: noGoalPlan.allocation.used, cap: 512, ok: noGoalPlan.allocation.ok },
    { case: "goalBudgetTokens=200 有目标+防复犯（防复犯先占90，goal 用剩余110）", goal: lowBudget.goalBlock.tokens, recurrence: lowBudget.recurrenceBlock.tokens, used: lowBudget.allocation.used, cap: 200, ok: lowBudget.allocation.ok },
    { case: "goalBudgetTokens=200 防复犯占满200（目标块预算耗尽显式告警）", goal: exhausted.goalBlock.tokens, recurrence: exhausted.recurrenceBlock.tokens, used: exhausted.allocation.used, cap: 200, ok: exhausted.allocation.ok },
    { case: "explicit-mcp generic-mcp default(512) 有目标", goal: hostsExp[2].goalBlock.tokens, recurrence: hostsExp[2].recurrenceBlock.tokens, used: hostsExp[2].allocation.used, cap: 512, ok: hostsExp[2].allocation.ok },
    { case: "degraded shell", goal: 0, recurrence: 0, used: 0, cap: 512, ok: true },
  ];
  check("T402 预算测算表（实测值）：默认 512 有目标 goal+防复犯≤512 且 allocation.ok；无目标仅防复犯≤200；200 下限槽防复犯 90 不被挤掉、goal 压到剩余 110 且 overflow+告警；防复犯占满 200 时 goal 块空（budget-exhausted）+告警提示调高/精简；degraded 0 token；全部 p0BudgetUntouched",
    budgetRows[0].used <= 512 && budgetRows[0].ok === true && budgetRows[0].goal <= 300 && budgetRows[0].recurrence <= 200 && budgetRows[1].recurrence <= 200 && budgetRows[1].used <= 512 && budgetRows[1].ok === true && budgetRows[2].ok === true && budgetRows[2].used <= 200 && budgetRows[2].goal <= 110 && budgetRows[2].recurrence === 90 && lowBudget.recurrenceBlock.included === 3 && lowBudget.recurrenceBlock.overflow === false && lowBudget.goalBlock.overflow === true && lowBudget.warning.includes("目标块超限") && lowBudget.tip.includes("goalBudgetTokens") && budgetRows[3].ok === true && budgetRows[3].used === 200 && budgetRows[3].goal === 0 && budgetRows[3].recurrence === 200 && exhausted.goalBlock.text === "" && exhausted.goalBlock.reason === "budget-exhausted" && exhausted.overflow === true && exhausted.warning.includes("目标块预算不足") && exhausted.tip.includes("goalBudgetTokens") && exhausted.systemText === "" && exhausted.overflowReport && exhausted.overflowReport.omittedFields.includes("goalBlock") && exAudit && exAudit.event === "goal.budget.overflow" && exAudit.goalBudgetTokens === 200 && exAudit.omittedFields.includes("goalBlock") && exAudit.tokens === 0 && exAudit.capTokens === 0 && exAudit.warning.includes("目标块预算不足") && exAudit.goalId === longGoal.goalId && exAudit.revision === 1 && budgetRows[4].used <= 512 && budgetRows[4].ok === true && hostsExp[2].audit === undefined && planAuto.warning === "" && budgetRows[5].used === 0 && budgetRows.every((r) => r.used <= r.cap),
    JSON.stringify({ rows: budgetRows, lowWarn: lowBudget.warning, lowTip: lowBudget.tip, exWarn: exhausted.warning, lowRec: { tokens: lowBudget.recurrenceBlock.tokens, overflow: lowBudget.recurrenceBlock.overflow, included: lowBudget.recurrenceBlock.included, omitted: lowBudget.recurrenceBlock.omitted } }));

  // 16) P2-1：耗尽/不足提示块（≤40 tokens，独立 marker，不静默）——纯函数 + explicit-mcp 返回
  const smallEx = explicitGoalGet({ goal: longGoal, host: "generic-mcp", recurrenceBlock: { text: "占 190", tokens: 190, included: 3, omitted: 0, total: 3, capTokens: 200, overflow: false }, goalBudgetTokens: 200 });
  const normalEx = explicitGoalGet({ goal, host: "generic-mcp", recurrenceBlock: { text: "", tokens: 0, included: 0, omitted: 0, total: 0, overflow: false }, goalBudgetTokens: 512 });
  check("P2-1 耗尽提示块（纯函数/explicit-mcp）：小剩余槽 plan 与占满 200 plan 均带 noticeBlock（text 含“/goal 未注入”、goalId、“剩余槽10/剩余槽0”、“goalBudgetTokens”，tokens≤40，marker=[agent-memory-goal-notice]）；正常预算 plan 无 noticeBlock；explicitGoalGet 小剩余槽返回 noticeBlock/noticeText（≤40 tokens）而非静默，正常预算 noticeBlock=null/noticeText 空",
    smallRem.noticeBlock && smallRem.noticeBlock.text.includes("/goal 未注入") && smallRem.noticeBlock.text.includes(longGoal.goalId) && smallRem.noticeBlock.text.includes("剩余槽10") && smallRem.noticeBlock.text.includes("goalBudgetTokens") && smallRem.noticeBlock.tokens <= 40 && smallRem.noticeBlock.tokens > 0 && smallRem.noticeBlock.marker === "[agent-memory-goal-notice]" &&
    exhausted.noticeBlock && exhausted.noticeBlock.text.includes("剩余槽0") && exhausted.noticeBlock.text.includes(longGoal.goalId) && exhausted.noticeBlock.text.includes("goalBudgetTokens") && exhausted.noticeBlock.tokens <= 40 &&
    !planAuto.noticeBlock && smallEx.noticeBlock && smallEx.noticeBlock.tokens <= 40 && smallEx.noticeText.includes("/goal 未注入") && smallEx.overflow === true && normalEx.noticeBlock === null && normalEx.noticeText === "" && normalEx.blockText.includes(goal.goalId),
    JSON.stringify({ small: smallRem.noticeBlock, ex: exhausted.noticeBlock, exMcp: smallEx.noticeBlock, normalNull: normalEx.noticeBlock === null }));

  // 17) P2-1：system 注入（onContext 同一函数）——耗尽时 system 出现提示行；恢复预算后清旧提示并注入目标块（幂等）
  const cmap = new Map();
  const cctx = { storage: { get: async (k) => cmap.get(k), set: async (k, v) => { cmap.set(k, v); return true; }, remove: async (k) => { cmap.delete(k); return true; } }, location: { directory: p }, options: { isolate: true, goalBudgetTokens: 200 } };
  cmap.set(GOAL_ACTIVE_META_KEY, loaded);
  const rb190 = { text: "防复犯占 190", tokens: 190, included: 3, omitted: 0, total: 3, capTokens: 200, overflow: false };
  const gpLow = await pluginHooks.buildGoalForCtx(cctx, { goalBudgetTokens: 200 }, rb190);
  const sys = [];
  const rLow = pluginHooks.applyGoalInjectionToSystem(sys, gpLow);
  const tx1 = sys.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  const noticeShownOk = tx1.includes("[agent-memory-goal-notice]") && tx1.includes("/goal 未注入") && tx1.includes("goalBudgetTokens") && tx1.includes("剩余槽10") && !tx1.includes("【/goal】");
  const gpOk = await pluginHooks.buildGoalForCtx(cctx, { goalBudgetTokens: 512 }, rb190);
  const rOk = pluginHooks.applyGoalInjectionToSystem(sys, gpOk);
  const tx2 = sys.map((s) => (typeof s === "string" ? s : (s && s.text) || "")).join("\n");
  const beforeIdem = JSON.stringify(sys);
  const rOk2 = pluginHooks.applyGoalInjectionToSystem(sys, gpOk);
  const lm2 = readFileSync(join(SRC, "local-memory.ts"), "utf8");
  check("P2-1 system 注入（onContext 同一函数）：预算耗尽 gpLow → applyGoalInjectionToSystem kind=notice、system 出现 [agent-memory-goal-notice] 提示行（含 /goal 未注入、剩余槽10、goalBudgetTokens，≤40 tokens）且无目标块；预算恢复 gpOk → kind=goal、旧 notice 被清除、注入含 goalId 的 [agent-memory-goal] 目标块；同 gp 再次应用幂等（system 字节不变）；local-memory.ts 静态断言 onContext 调用 applyGoalInjectionToSystem(event.system, gp) 且导出该函数",
    gpLow && gpLow.noticeBlock && gpLow.noticeBlock.tokens <= 40 && rLow.kind === "notice" && rLow.applied === true && rLow.changed === true && noticeShownOk && estimateTokens((tx1.match(/\[agent-memory-goal-notice\]\n([^\n]+)/) || ["", ""])[1]) <= 40 &&
    gpOk && gpOk.goalBlock && gpOk.goalBlock.text && rOk.kind === "goal" && rOk.applied === true && rOk.changed === true && !tx2.includes("[agent-memory-goal-notice]") && tx2.includes("[agent-memory-goal]\n") && tx2.includes(loaded.goalId) && tx2.includes("【/goal】") && !tx2.includes("未注入") &&
    rOk2.kind === "goal" && rOk2.changed === false && JSON.stringify(sys) === beforeIdem && lm2.includes("applyGoalInjectionToSystem(event.system, gp, pendingConflict,") && lm2.includes("applyGoalInjectionToSystem,"),
    JSON.stringify({ rLow, notice: gpLow && gpLow.noticeBlock, rOk, rOk2, hasNotice1: tx1.includes("[agent-memory-goal-notice]"), hasGoal2: tx2.includes(loaded.goalId), idem: JSON.stringify(sys) === beforeIdem }));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "\nT402 GOAL INJECTION OK" : "\nT402 GOAL INJECTION FAIL " + fail);
process.exitCode = fail ? 1 : 0;
