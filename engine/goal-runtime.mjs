// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T402：发起者=master；/goal 块 ≤300 tokens（保留 goalId/摘要/revision/验收条件/原话哈希，超限压缩非关键描述+overflow 报告）；
// 与防复犯块 ≤200 共用独立 goalBudgetTokens 槽（默认 512，200–2000，不占 p0BudgetTokens）；auto-hook 每轮自动 / explicit-mcp 显式调用幂等最新 / degraded 显式降级。
import { estimateTokens } from "./p0-budget.mjs";
import { allocateGoalBudget, normalizeGoalBudgetTokens, renderRecurrenceBlock, GOAL_BLOCK_MAX_TOKENS, RECURRENCE_BLOCK_MAX_TOKENS, GOAL_BUDGET_TOKENS } from "./goal-budget.mjs";
import { capabilityOf, parseGoalInput } from "./goal-parser.mjs";
import { degradedGuidance, DEGRADE_END_STATE, DEGRADED_NOTICE_MARKER } from "./goal-degrade.mjs";

export const GOAL_ACTIVE_META_KEY = "meta:goal:active";
export const GOAL_BLOCK_MAX = GOAL_BLOCK_MAX_TOKENS;
export const GOAL_OVERFLOW_TAG = "…[goal-overflow]";
export const GOAL_DEGRADED_HINT = "当前宿主无 hook 且未配置显式 MCP/CLI 目标通道：不自动注入 /goal；请手动调用 MCP 工具 `memory_goal_get` 或配置 MCP 通道（不声明自动支持）。";

function normGoalStatus(goal) {
  return String((goal && goal.status) || "active").toLowerCase();
}

function tokenizeLines(lines) {
  return estimateTokens(lines.join("\n"));
}

function clampChars(s, n) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  if (n <= 0) return "";
  return t.length > n ? t.slice(0, Math.max(0, n - 1)) + "…" : t;
}

/** 由 goal-parser 输出构建 Active 目标记录（发起者=master；revision 默认 1）。 */
export function buildActiveGoal(parsed, { master = "master", now = Date.now(), revision = 1 } = {}) {
  if (!parsed || parsed.ok !== true || !parsed.goal || !parsed.goal.goalId) return null;
  const g = parsed.goal;
  const quotes = Array.isArray(parsed.quotes) ? parsed.quotes.map((q) => ({ ...q })) : [];
  // 原话支持项：仅 user_quote_direct 可作原话；host_wrapper_derived 只标来源不作原话。
  const userQuoteSupport = quotes
    .filter((q) => q && q.source === "user_quote_direct" && q.directUserChannel === true)
    .map((q) => ({ quoteHash: q.quoteHash, hashDomain: q.hashDomain, summary: q.summary || "" }));
  return {
    ...g,
    revision: Number.isFinite(Number(revision)) && Number(revision) > 0 ? Math.round(Number(revision)) : 1,
    master: "master",
    initiator: "master",
    masterChannel: String(master || "master"),
    status: "active",
    quotes,
    userQuoteSupport,
    activatedAt: now,
    updatedAt: now,
  };
}

/** 从用户输入直接激活（显式 channel 必须由入口给出；T401 P3-2：对象入参未声明 channel 默认 host-injected，不冒充用户原话）。 */
export function activateGoalFromInput(mem, input, opts = {}) {
  const parsed = parseGoalInput(input);
  if (!parsed.ok) return { ok: false, code: "GOAL_PARSE_FAILED", reason: parsed.reason || parsed.kind, parsed };
  const goal = buildActiveGoal(parsed, opts);
  if (!goal) return { ok: false, code: "GOAL_BUILD_FAILED", parsed };
  return { ok: true, goal, parsed, persist: true };
}
export async function saveActiveGoal(mem, goal) {
  if (!mem || typeof mem.setMeta !== "function") return { ok: false, error: "memory-engine setMeta unavailable" };
  await mem.setMeta(GOAL_ACTIVE_META_KEY, goal);
  try { if (typeof mem.flush === "function") mem.flush(); } catch {}
  return { ok: true, key: GOAL_ACTIVE_META_KEY, goal, master: "master" };
}
export async function loadActiveGoal(mem) {
  if (!mem || typeof mem.getMeta !== "function") return null;
  const g = await mem.getMeta(GOAL_ACTIVE_META_KEY);
  return g && typeof g === "object" ? g : null;
}
export async function activateGoal(mem, input, opts = {}) {
  const r = activateGoalFromInput(mem, input, opts);
  if (!r.ok) return r;
  await saveActiveGoal(mem, r.goal);
  return { ok: true, goal: r.goal, master: "master", parsed: r.parsed };
}

/**
 * 渲染 /goal 块（≤maxTokens，默认 300；保留 goalId/摘要/revision/验收条件/原话哈希；超限先压缩非关键描述并写 overflow 报告，不静默丢关键字段）。
 * 非 active 状态（accepted/canceled/archived 等）返回空块（停止注入）。
 */
export function renderGoalBlock(goal, { maxTokens = GOAL_BLOCK_MAX_TOKENS } = {}) {
  const g = goal && typeof goal === "object" ? goal : null;
  const capRaw = Number.isFinite(Number(maxTokens)) ? Math.round(Number(maxTokens)) : GOAL_BLOCK_MAX_TOKENS;
  const cap = Math.max(1, Math.min(GOAL_BLOCK_MAX_TOKENS, capRaw));
  if (!g || !g.goalId) return { text: "", tokens: 0, capTokens: cap, overflow: false, reason: "no-goal", overflowReport: null };
  const status = normGoalStatus(g);
  if (status !== "active") return { text: "", tokens: 0, capTokens: cap, overflow: false, reason: "status-" + status, overflowReport: null };
  const goalId = String(g.goalId || "");
  const revision = Number.isFinite(Number(g.revision)) ? Number(g.revision) : 1;
  const summaryRaw = String(g.summary || g.goalText || "").replace(/\s+/g, " ").trim();
  const acceptance = Array.isArray(g.acceptance) ? g.acceptance.filter(Boolean) : [];
  const constraints = Array.isArray(g.constraints) ? g.constraints.filter(Boolean) : [];
  // T403 P2-2：用户自定义决定（D）收敛为约束并在目标块渲染“用户补充要求”，使后续模型可见。
  const userDecision = String(g.userDecision || "").replace(/\s+/g, " ").trim();
  // P3-4：来源缺失不得默认冒充用户原话（unknown → “未标注（非用户原话）”）；user_quote_direct 还需有 quoteHash。
  const quoteSource = String(g.quoteSource || g.source || "unknown");
  const quoteHash = String(g.quoteHash || "");
  const acceptanceHash = String(g.acceptanceHash || "");
  const constraintsHash = String(g.constraintsHash || "");
  const header = "【/goal】master=master｜goalId=" + goalId + "｜rev=" + revision + (Number(g.revision || 1) > 1 ? "｜reopened" : "");
  const qHashPart = quoteHash ? "#" + quoteHash.slice(0, 16) : "";
  const quoteLine = quoteSource === "user_quote_direct" && quoteHash
    ? "原话：user_quote_direct" + qHashPart
    : quoteSource === "host_wrapper_derived"
      ? "来源：host_wrapper_derived" + qHashPart + "（非用户原话）"
      : "来源：未标注" + qHashPart + "（非用户原话）";
  const aJoin = acceptance.join("；");
  const cJoin = constraints.join("；");
  const fullGoal = clampChars(summaryRaw, 220);
  const fullAcc = aJoin ? "验收：" + clampChars(aJoin, 160) + (acceptanceHash ? "（#" + acceptanceHash.slice(0, 12) + "）" : "") : "验收：#none" + (acceptanceHash ? "（#" + acceptanceHash.slice(0, 12) + "）" : "");
  const fullCons = cJoin ? "约束：" + clampChars(cJoin, 140) : "";

  const build = (goalChars, accChars, consChars, omitCons, truncAcc) => {
    const lines = [header, "目标：" + clampChars(summaryRaw, goalChars)];
    if (truncAcc) lines.push("验收：" + (acceptance.length ? clampChars(aJoin, accChars) : "无") + (acceptanceHash ? "（验收哈希 #" + acceptanceHash.slice(0, 12) + "）" : ""));
    else lines.push(fullAcc);
    if (!omitCons && fullCons) lines.push("约束：" + clampChars(cJoin, consChars));
    if (userDecision) lines.push("用户补充要求：" + clampChars(userDecision, 120));
    if (g.userDecisionConflict && Array.isArray(g.userDecisionConflict.conflicts) && g.userDecisionConflict.conflicts.length) {
      lines.push("用户补充冲突：与“" + clampChars(g.userDecisionConflict.conflicts[0], 40) + "”冲突（待确认）");
    }
    lines.push(quoteLine);
    return lines;
  };
  const initial = build(220, 160, 140, false, false);
  const truncatedFields = [];
  const omittedFields = [];
  let tokens = tokenizeLines(initial);
  if (tokens <= cap) {
    const text = initial.join("\n");
    return {
      text, tokens, capTokens: cap, overflow: false, overflowTagDropped: false, goalId, revision, acceptanceHash, quoteHash, quoteSource, master: "master",
      overflowReport: { overflow: false, capTokens: cap, tokens, goalId, revision, truncatedFields: [], omittedFields: [], acceptanceHash, constraintsHash, quoteHash, overflowTagDropped: false },
    };
  }
  // overflow 路径（P3-2）：为可见 overflow 标记预留 token，压缩目标为 cap - tagTokens；关键字段（goalId/revision/验收哈希/原话哈希）始终保留。
  const tagTokens = estimateTokens(GOAL_OVERFLOW_TAG) + 1;
  const fitCap = Math.max(1, cap - tagTokens);
  // 1) 先尝试保留约束压缩，再省略约束（非关键描述）
  let lines = build(160, 100, 60, false, true);
  truncatedFields.push("summary", "acceptance");
  tokens = tokenizeLines(lines);
  if (tokens > fitCap && fullCons) {
    lines = build(140, 80, 0, true, true);
    omittedFields.push("constraints");
    tokens = tokenizeLines(lines);
  }
  // 2) 逐步压缩摘要/验收，始终保留 goalId/revision/验收哈希/原话哈希
  const tryFit = (goalChars, accChars) => {
    const ls = build(goalChars, accChars, 0, true, true);
    return { ls, t: tokenizeLines(ls) };
  };
  if (tokens > fitCap) {
    for (const [gc, ac] of [[120, 60], [96, 48], [72, 36], [56, 28], [44, 20], [32, 16], [24, 12], [16, 8], [8, 0]]) {
      const f = tryFit(gc, ac);
      lines = f.ls;
      tokens = f.t;
      if (tokens <= fitCap) break;
    }
  }
  if (tokens > fitCap) {
    // 极端小 cap：仅保留 header + 最小摘要 + 哈希行（仍不丢关键字段）
    lines = [header, "目标：" + clampChars(summaryRaw, 8), "验收：" + (acceptanceHash ? "#" + acceptanceHash.slice(0, 16) : "无"), quoteLine];
    tokens = tokenizeLines(lines);
  }
  // P3-1/P3-2：加上可见 overflow 标记；若放不下，退为无标记（报告 overflowTagDropped=true）；若最小块仍超 cap → 返回空块（绝不注入超限块）。
  let overflowTagDropped = false;
  let text = lines.join("\n") + "\n" + GOAL_OVERFLOW_TAG;
  tokens = estimateTokens(text);
  if (tokens > cap) {
    overflowTagDropped = true;
    const noTagText = lines.join("\n");
    const noTagTokens = estimateTokens(noTagText);
    if (noTagTokens <= cap) { text = noTagText; tokens = noTagTokens; }
    else { text = ""; tokens = 0; }
  }
  if (!text) {
    return {
      text: "", tokens: 0, capTokens: cap, overflow: true, overflowTagDropped: true, reason: "cap-too-small", goalId, revision, acceptanceHash, quoteHash, quoteSource, master: "master",
      overflowReport: {
        overflow: true, capTokens: cap, tokens: 0, goalId, revision,
        truncatedFields: [...new Set(truncatedFields.length ? truncatedFields : ["summary"])],
        omittedFields: ["goalBlock"], acceptanceHash, constraintsHash, quoteHash, overflowTagDropped: true,
        note: "cap 过小，关键字段（goalId/revision/验收哈希/原话哈希）无法在槽内保留：返回空块并显式告警",
      },
    };
  }
  return {
    text, tokens, capTokens: cap, overflow: true, overflowTagDropped, goalId, revision, acceptanceHash, quoteHash, quoteSource, master: "master",
    overflowReport: {
      overflow: true, capTokens: cap, tokens, goalId, revision,
      truncatedFields: [...new Set(truncatedFields.length ? truncatedFields : ["summary"])],
      omittedFields: [...new Set(omittedFields)],
      acceptanceHash, constraintsHash, quoteHash, overflowTagDropped,
      note: "超限先压缩非关键描述并显式省略；goalId/revision/验收条件哈希/原话哈希保留",
    },
  };
}

function recurrenceFromInput(recurrenceRecords, recurrenceBlock, goalBudget, recCap) {
  if (Array.isArray(recurrenceRecords)) {
    return renderRecurrenceBlock(recurrenceRecords, { budgetTokens: goalBudget, maxTokens: recCap });
  }
  if (recurrenceBlock && typeof recurrenceBlock === "object") {
    const tokens = Math.max(0, Number(recurrenceBlock.tokens) || 0);
    return {
      text: String(recurrenceBlock.text || ""), tokens, included: Number(recurrenceBlock.included) || 0, omitted: Number(recurrenceBlock.omitted) || 0,
      total: Number(recurrenceBlock.total) || 0, capTokens: Number(recurrenceBlock.capTokens) || recCap, overflow: recurrenceBlock.overflow === true,
    };
  }
  return { text: "", tokens: 0, included: 0, omitted: 0, total: 0, capTokens: recCap, overflow: false };
}

/**
 * 注入计划（纯函数、幂等）：
 * - auto-hook：autoEveryTurn=true，每轮自动注入 visible 的 goal block（+已有防复犯块走同一独立槽）；
 * - explicit-mcp：autoEveryTurn=false，explicitReturnOnly=true，仅显式调用返回幂等最新块；
 * - degraded：不注入，显式降级提示（不声明自动支持）；
 * - 无活动目标：goalBlock 空，槽仅防复犯 ≤200；有目标：goalBlock ≤min(300,goalBudgetTokens) + 防复犯 ≤200 共用独立槽（默认 512）；
 * - 不触碰 p0BudgetTokens（p0BudgetUntouched=true）；超限 warning/tip 提示调 goalBudgetTokens（需用户授权）或切换手工/精简，不因 P0 近满拒绝。
 */
export function planGoalInjection({ goal = null, host = "opencode", recurrenceRecords = null, recurrenceBlock = null, goalBudgetTokens: gbIn = GOAL_BUDGET_TOKENS } = {}) {
  const cap = capabilityOf(host);
  const level = cap ? cap.level : "degraded";
  const gb = normalizeGoalBudgetTokens(gbIn);
  const goalStatus = goal ? normGoalStatus(goal) : "none";
  const active = !!goal && goalStatus === "active";
  const base = {
    ok: true,
    host: String(host || ""),
    mode: level,
    capability: cap ? { host: cap.host, level: cap.level, sampleSource: cap.sampleSource, evidence: cap.evidence } : null,
    autoEveryTurn: level === "auto-hook",
    autoSupported: level === "auto-hook",
    explicitReturnOnly: level === "explicit-mcp",
    explicitMcpSupported: level === "explicit-mcp",
    degraded: level === "degraded",
    degradedHint: level === "degraded" ? GOAL_DEGRADED_HINT : "",
    active,
    master: active ? "master" : "",
    goalBudgetTokens: gb,
    p0BudgetUntouched: true,
    p0Touched: false,
  };
  if (level === "degraded") {
    // T410：显式降级 END-DEGRADED（提示/可选手工路径/能力边界/不写虚假自动支持状态）；保留 T402 兼容字段（degradedHint/tip/goalBlock.reason）。
    const deg = degradedGuidance({ host, goal });
    return {
      ...base,
      endState: DEGRADE_END_STATE,
      autoSupported: false,
      degradedGuidance: { schema: deg.schema, reason: deg.reason, capabilityKnown: deg.capabilityKnown, capability: deg.capability, sampleSource: deg.sampleSource, countedInPass: deg.countedInPass, capabilityBoundary: deg.capabilityBoundary, claims: deg.claims, noFakeAutoSupport: deg.noFakeAutoSupport === true },
      degradedNotice: deg.noticeBlock,
      degradedMarker: DEGRADED_NOTICE_MARKER,
      manualPaths: deg.manualPaths,
      manualPathAvailable: true,
      goalBlock: { text: "", tokens: 0, capTokens: 0, overflow: false, reason: "degraded", overflowReport: null },
      recurrenceBlock: recurrenceFromInput(recurrenceRecords, recurrenceBlock, gb, Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb)),
      allocation: allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: 0, hasActiveGoal: false, goalBudgetTokens: gb }),
      overflow: false, overflowReport: null, warning: "", tip: GOAL_DEGRADED_HINT,
      systemText: "", blockText: "",
    };
  }
  if (!active) {
    const recCap = Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb);
    const rec = recurrenceFromInput(recurrenceRecords, recurrenceBlock, gb, recCap);
    const allocation = allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: rec.tokens, hasActiveGoal: false, goalBudgetTokens: gb });
    return {
      ...base, goalBlock: { text: "", tokens: 0, capTokens: 0, overflow: false, reason: goal ? "status-" + goalStatus : "no-goal", overflowReport: null }, recurrenceBlock: rec,
      allocation, overflow: rec.overflow === true, overflowReport: null,
      warning: allocation.ok ? "" : allocation.warning, tip: allocation.ok ? "" : allocation.tip, systemText: "", blockText: "",
    };
  }
  // 先保留防复犯块（≤min(200,gb)，不挤掉），剩余槽给 /goal 块（≤300）。
  const recCap = Math.min(RECURRENCE_BLOCK_MAX_TOKENS, gb);
  const rec = recurrenceFromInput(recurrenceRecords, recurrenceBlock, gb, recCap);
  const remaining = Math.max(0, gb - rec.tokens);
  const goalMax = Math.max(0, Math.min(GOAL_BLOCK_MAX_TOKENS, remaining));
  const renderedGoal = goalMax > 0 ? renderGoalBlock(goal, { maxTokens: goalMax }) : null;
  // P3-1：剩余槽为 0，或 renderGoalBlock 返回空块/最小关键字段块仍超 goalMax → 空块（不注入超限块），防复犯块保留，显式告警/审计。
  if (!renderedGoal || !renderedGoal.text || renderedGoal.tokens > goalMax) {
    const goalBlock = { text: "", tokens: 0, capTokens: goalMax, overflow: false, reason: "budget-exhausted", overflowReport: null };
    const allocation = allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: rec.tokens, hasActiveGoal: true, goalBudgetTokens: gb });
    const why = goalMax <= 0
      ? "防复犯块优先保留，剩余槽 0"
      : "剩余槽 " + goalMax + " tokens 不足以保留关键字段，防复犯块优先保留";
    const warning = "目标块预算不足（" + why + "）：请授权调高 goalBudgetTokens（200–2000）或切换手工/精简目标";
    // P2-1：耗尽时不能静默——生成 ≤40 tokens 的可见提示行（独立 [agent-memory-goal-notice] 块，不占 goal 槽），由插件写入 system / explicit-mcp 返回。
    const noticeText = "【/goal 未注入】goalId=" + String(goal.goalId || "") + (goalMax <= 0 ? "；剩余槽0" : "；剩余槽" + goalMax + "不足") + "，请授权调高goalBudgetTokens或精简目标。";
    const noticeBlock = { text: noticeText, tokens: estimateTokens(noticeText), marker: "[agent-memory-goal-notice]" };
    return {
      ...base, goalBlock, recurrenceBlock: rec, allocation, overflow: true,
      overflowReport: { overflow: true, capTokens: goalMax, tokens: 0, goalId: goal.goalId, revision: goal.revision, truncatedFields: [], omittedFields: ["goalBlock"], acceptanceHash: goal.acceptanceHash, constraintsHash: goal.constraintsHash, quoteHash: goal.quoteHash, recurrenceOverflow: rec.overflow === true, allocationOk: allocation.ok, note: warning },
      warning, tip: warning, noticeBlock, systemText: "", blockText: "", marker: "[agent-memory-goal]",
    };
  }
  const goalBlock = renderedGoal;
  const allocation = allocateGoalBudget({ goalBlockTokens: goalBlock.tokens, recurrenceTokens: rec.tokens, hasActiveGoal: true, goalBudgetTokens: gb });
  const warnings = [];
  if (goalBlock.overflow) warnings.push("目标块超限：已压缩非关键描述并生成 overflow 报告（goalId/revision/验收哈希/原话哈希保留）");
  if (rec.overflow) warnings.push("防复犯块超限：已显式省略（≤200 tokens）");
  if (!allocation.ok) warnings.push(allocation.warning || "超过独立 goalBudgetTokens 槽");
  const warning = warnings.join("；");
  const tip = allocation.ok ? ((goalBlock.overflow || rec.overflow) ? "如需完整目标描述/防复犯块可授权调高 goalBudgetTokens（200–2000）或切换手工/精简目标" : "") : allocation.tip;
  const systemText = goalBlock.text;
  return {
    ...base,
    goalBlock, recurrenceBlock: rec, allocation,
    overflow: goalBlock.overflow || rec.overflow || !allocation.ok,
    overflowReport: { ...(goalBlock.overflowReport || { overflow: false }), recurrenceOverflow: rec.overflow === true, allocationOk: allocation.ok },
    warning, tip,
    systemText,
    blockText: goalBlock.text,
    // 供 auto-hook 写入 system 的独立 marker 文本（P0 不在内；防复犯块由既有 [agent-memory-restraint] 通道单独注入）
    marker: "[agent-memory-goal]",
  };
}

/** 预算超限/耗尽审计事件（纯函数；由插件 flog 或宿主日志落盘，不写记忆库）。无告警返回 null。 */
export function goalBudgetAudit(plan) {
  if (!plan || typeof plan !== "object" || (!plan.overflow && !plan.warning)) return null;
  const gb = plan.goalBlock || {};
  const rep = plan.overflowReport || {};
  return {
    event: "goal.budget.overflow",
    at: new Date().toISOString(),
    host: plan.host || "",
    mode: plan.mode || "",
    active: plan.active === true,
    // P3-3：budget-exhausted 空块无 goalId/revision，回退读 overflowReport（由 plan 统一写入）。
    goalId: gb.goalId || rep.goalId || "",
    revision: Number(gb.revision || rep.revision) || 0,
    overflow: plan.overflow === true,
    warning: plan.warning || "",
    tip: plan.tip || "",
    tokens: Number(gb.tokens) || 0,
    capTokens: Number(gb.capTokens) || 0,
    goalBudgetTokens: plan.goalBudgetTokens,
    truncatedFields: Array.isArray(rep.truncatedFields) ? rep.truncatedFields : [],
    omittedFields: Array.isArray(rep.omittedFields) ? rep.omittedFields : [],
    overflowTagDropped: rep.overflowTagDropped === true,
  };
}

/** explicit-mcp 宿主每次显式调用返回幂等最新 /goal 块（不宣称自动每轮）。 */
export function explicitGoalGet({ goal = null, host = "generic-mcp", recurrenceRecords = null, recurrenceBlock = null, goalBudgetTokens: gbIn = GOAL_BUDGET_TOKENS } = {}) {
  const plan = planGoalInjection({ goal, host, recurrenceRecords, recurrenceBlock, goalBudgetTokens: gbIn });
  return {
    ok: true,
    idempotent: true,
    host: plan.host,
    mode: plan.mode,
    autoEveryTurn: plan.autoEveryTurn,
    autoSupported: plan.autoSupported === true,
    explicitReturnOnly: plan.explicitReturnOnly,
    explicitMcpSupported: plan.explicitMcpSupported,
    degraded: plan.degraded,
    degradedHint: plan.degradedHint,
    endState: plan.endState || null,
    degradedNotice: plan.degradedNotice || null,
    manualPaths: plan.manualPaths || [],
    active: plan.active,
    master: plan.master,
    goalId: plan.active && goal ? String(goal.goalId || "") : "",
    revision: plan.active && goal ? Number(goal.revision || 1) : 0,
    blockText: plan.blockText,
    goalBlock: plan.goalBlock,
    allocation: plan.allocation,
    overflow: plan.overflow,
    overflowReport: plan.overflowReport,
    warning: plan.warning,
    tip: plan.tip,
    noticeBlock: plan.noticeBlock || null,
    noticeText: plan.noticeBlock ? plan.noticeBlock.text : "",
    audit: goalBudgetAudit(plan),
    p0BudgetUntouched: true,
  };
}
