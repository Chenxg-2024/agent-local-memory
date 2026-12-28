// Author: Ansel · Chen
// 1.6.0-fixed-r2 M4 T404：主动验收询问/确认判据（明确肯定+当前 goalId/revision+已询问）→ goal_complete accepted/停注入/归档（归档前快照）；
// 取消两层（取消命令携带 goalId+actor，master/账本入口校验归属与授权代写 cancel_requested；层 A 账本围栏 ≤10s；层 B 心跳 5s 安全点停手并上报 canceled，长调用不保证 10s）；分支 join 后 canceled（不归档 accepted）；误接受恢复 goal_reopen（保留 accepted 审计、revision+1、重新注入）。
import { longTermTextSha256 } from "./longterm-memory.mjs";
import { estimateTokens } from "./p0-budget.mjs";

export const CANCEL_FENCE_MAX_MS = 10000;
export const HEARTBEAT_MS = 5000;
export const GOAL_ARCHIVE_KEY = "meta:goal:archive";
export const GOAL_CANCEL_KEY = "meta:goal:cancel";
export const GOAL_LEDGER_KEY = "meta:goal:ledger";
export const GOAL_HISTORY_KEY = "meta:goal:history";
export const GOAL_ACTIVE_KEY = "meta:goal:active";
export const PHASE_CONFIRM = "P2-CONFIRM";
export const PHASE_CANCEL = "P2-CANCEL";
export const PHASE_CANCEL_CHECK = "P2-CANCEL-CHECK";
export const FENCE_ALLOWED_EVENTS = Object.freeze(["goal.cancel.requested", "branch.canceled", "goal.cancel.finalized", "goal.canceled", "goal.completed", "goal.accepted", "goal.reopened", "goal.cancel.denied", "goal.acceptance.asked"]);
export const GOAL_USER_TOKEN_KEY = "meta:goal:user-token";

const AFFIRM_EXACT_RE = /^(验收合格|验收通过|通过验收|达成目标|目标达成|验收确认|确认验收|可以了|完成验收|通过|accept|accepted|pass)$/i;
// r2 P2-1：句中出现任一否定/保留/模糊语（不/没/未/别/非/吧/但/不过/只是/还/却/然而/虽然/除了）即拒绝；肯定词仅整条匹配且 ≤12 字。
const ACCEPT_NEG_RE = /(不|没|未|别|非|吧|但|不过|只是|还|却|然而|虽然|除了)/;
const QUESTION_RE = /(？|\?|吗|是否|呢\s*$|能不能|算不算|可不可以)/;
const DECLINE_RE = /(还没有|还没|还没完成|未达成|没达成|没有达成|未完成|没完成|不合格|不通过|未通过|不验收|不算合格|没达标|不达标|继续做|继续推进|继续|再等等|还不行|先继续|没到验收|未到验收)/;
const REOPEN_RE = /^(撤销验收|重开目标|重新打开目标|重开验收)(?:[，,。.!！\s]|$)/;
const CANCEL_CMD_RE = /^(取消目标|停止目标)(?:[\s：:]+(goal-[a-z0-9]+))?[。.!！\s]*$/i;

function memOk(mem) {
  return !!(mem && typeof mem.getMeta === "function" && typeof mem.setMeta === "function");
}
function flushMem(mem) {
  try { if (mem && typeof mem.flush === "function") mem.flush(); } catch {}
}
function deepCopy(obj) {
  try { return JSON.parse(JSON.stringify(obj)); } catch { return { ...obj }; }
}
export function isUserAuthorizedActor(actor) {
  const a = String(actor == null ? "" : actor).trim();
  if (!a) return false;
  if (/^(user:[a-z0-9_.-]+)$/i.test(a)) return true;
  if (/^(master|owner|cli:user|gui:user)$/i.test(a)) return true;
  return false;
}

async function readArr(mem, key) {
  const v = await mem.getMeta(key);
  return Array.isArray(v) ? v : [];
}
async function appendHistory(mem, event) {
  if (!memOk(mem)) return 0;
  const h = await readArr(mem, GOAL_HISTORY_KEY);
  const next = [...h, event].slice(-500);
  await mem.setMeta(GOAL_HISTORY_KEY, next);
  return next.length;
}
export async function getGoalHistory(mem) {
  return memOk(mem) ? readArr(mem, GOAL_HISTORY_KEY) : [];
}
export async function getGoalLedger(mem) {
  return memOk(mem) ? readArr(mem, GOAL_LEDGER_KEY) : [];
}

/** 层 A 账本围栏：cancel_requested/canceled 后该 goal 的新事件/写入一律拒绝（立即生效，保证 ≤10s）。 */
export async function isGoalFenced(mem, goalId) {
  if (!memOk(mem)) return { fenced: false, requestedAt: 0, fencedAt: 0, cancel: null };
  const cancel = await mem.getMeta(GOAL_CANCEL_KEY);
  const c = cancel && typeof cancel === "object" ? cancel : null;
  // P1-1：取消记录已 superseded（旧目标被新实例覆盖）→ 不再围栏（即使 active 键尚未写回新目标，也按新实例放行）。
  if (c && c.goalId === String(goalId || "") && c.status === "superseded") return { fenced: false, requestedAt: 0, fencedAt: 0, cancel: c };
  if (c && c.goalId === String(goalId || "") && ["cancel_requested", "canceled"].includes(c.status)) {
    return { fenced: true, requestedAt: Number(c.requestedAt) || 0, fencedAt: Number(c.fencedAt) || Number(c.requestedAt) || 0, cancel: c };
  }
  const active = await mem.getMeta(GOAL_ACTIVE_KEY);
  if (active && typeof active === "object" && active.goalId === String(goalId || "") && ["cancel_requested", "canceled"].includes(active.status)) {
    return { fenced: true, requestedAt: Number(active.cancelRequestedAt) || 0, fencedAt: Number(active.cancelRequestedAt) || 0, cancel: c };
  }
  return { fenced: false, requestedAt: 0, fencedAt: 0, cancel: c };
}

/** 账本事件追加（T404 预埋 T405 幂等键）：fenced 后拒绝非终态事件并写审计；相同 eventId 不双写。 */
export async function appendGoalEvent(mem, event = {}, { now = Date.now() } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const goalId = String(event.goalId || "");
  const type = String(event.type || event.event || "").trim();
  if (!goalId || !type) return { ok: false, code: "INVALID_EVENT" };
  const at = Number.isFinite(Number(event.at)) ? Number(event.at) : now;
  const eventId = String(event.eventId || ("gev-" + longTermTextSha256([goalId, type, String(event.branchId || ""), String(event.dedupeKey || ""), String(event.seq == null ? "" : event.seq)].join("|")).slice(0, 20)));
  const ledger = await readArr(mem, GOAL_LEDGER_KEY);
  if (ledger.some((e) => e && e.eventId === eventId)) {
    return { ok: true, duplicate: true, skipped: true, eventId, ledgerCount: ledger.length };
  }
  const fenced = await isGoalFenced(mem, goalId);
  if (fenced.fenced && !FENCE_ALLOWED_EVENTS.includes(type)) {
    const audit = { event: "goal.ledger.rejected_fenced", goalId, type, eventId, at, reason: "goal-fenced-cancel-requested", requestedAt: fenced.requestedAt };
    await appendHistory(mem, audit);
    flushMem(mem);
    return { ok: false, code: "GOAL_FENCED", eventId, audit, grammar: "层 A 账本围栏：cancel_requested 之后拒绝该目标分支新事件/后续写入" };
  }
  const rec = { ...event, goalId, type, at, eventId };
  const next = [...ledger, rec].slice(-1000);
  await mem.setMeta(GOAL_LEDGER_KEY, next);
  flushMem(mem);
  return { ok: true, duplicate: false, eventId, ledgerCount: next.length, event: rec };
}


// ─────────────────────────── 用户确认令牌（MCP/非用户通道：同用户授权通道签发的一次性短期令牌） ───────────────────────────

export async function issueUserConfirmToken(mem, { goalId, actions = [], actor = "user:opencode-prompt", now = Date.now(), ttlMs = 120000 } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  if (!isUserAuthorizedActor(actor)) return { ok: false, code: "UNAUTHORIZED_ISSUER" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const acts = (Array.isArray(actions) ? actions : [actions]).map(String).filter(Boolean);
  if (!goalId || !acts.length) return { ok: false, code: "INVALID_TOKEN_REQUEST" };
  const token = "ut-" + longTermTextSha256([String(goalId), acts.join(","), String(actor), String(at), String(Math.random())].join("|")).slice(0, 24);
  const rec = { token, goalId: String(goalId), actions: acts, actor: String(actor), at, expiresAt: at + (Number(ttlMs) || 120000), issuedBy: "user-channel", usedAt: null };
  await mem.setMeta(GOAL_USER_TOKEN_KEY, rec);
  flushMem(mem);
  return { ok: true, token, record: { goalId: rec.goalId, actions: rec.actions, actor: rec.actor, at, expiresAt: rec.expiresAt } };
}

export async function verifyUserConfirmToken(mem, { token, goalId, action, now = Date.now() } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const rec = await mem.getMeta(GOAL_USER_TOKEN_KEY);
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!rec || typeof rec !== "object" || !rec.token) return { ok: false, code: "INVALID_USER_TOKEN", reason: "no-token" };
  if (String(token || "") !== rec.token) return { ok: false, code: "INVALID_USER_TOKEN", reason: "token-mismatch" };
  if (rec.usedAt) return { ok: false, code: "INVALID_USER_TOKEN", reason: "token-used" };
  if (at > Number(rec.expiresAt || 0)) return { ok: false, code: "INVALID_USER_TOKEN", reason: "token-expired" };
  if (String(rec.goalId) !== String(goalId || "")) return { ok: false, code: "INVALID_USER_TOKEN", reason: "goal-mismatch" };
  if (!Array.isArray(rec.actions) || !rec.actions.includes(String(action || ""))) return { ok: false, code: "INVALID_USER_TOKEN", reason: "action-mismatch" };
  if (!isUserAuthorizedActor(rec.actor)) return { ok: false, code: "INVALID_USER_TOKEN", reason: "issuer-not-user" };
  // r3 P3-2：校验不消耗令牌；最终成功路径才调用 consumeUserConfirmToken（失败不浪费一次性令牌）。
  return { ok: true, actor: String(rec.actor), issuedAt: rec.at, via: "user-confirm-token" };
}

export async function consumeUserConfirmToken(mem, { token, action, now = Date.now() } = {}) {
  if (!memOk(mem)) return false;
  const rec = await mem.getMeta(GOAL_USER_TOKEN_KEY);
  if (!rec || typeof rec !== "object" || String(rec.token || "") !== String(token || "") || rec.usedAt) return false;
  await mem.setMeta(GOAL_USER_TOKEN_KEY, { ...rec, usedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(), usedAction: String(action || "") });
  flushMem(mem);
  return true;
}

/** 授权解析：直接用户通道（actor user:*，无 declaring 非用户包装）或非用户通道携带用户通道签发的 userConfirmToken；审计记录 actorDeclaredBy。 */
async function authorizeUserAction(mem, { actor, declaredActor, userConfirmToken, goalId, action, now, denyCode }) {
  const declared = String(declaredActor || "").trim();
  const act = String(actor || "").trim();
  if (isUserAuthorizedActor(act)) return { ok: true, actor: act, actorDeclaredBy: declared || "user-channel", via: declared ? "user-channel-declared" : "direct-user-channel" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const v = await verifyUserConfirmToken(mem, { token: userConfirmToken, goalId, action, now: at });
  if (v.ok) return { ok: true, actor: v.actor, actorDeclaredBy: declared || act || "non-user-channel", via: "user-confirm-token", issuedAt: v.issuedAt };
  return { ok: false, code: denyCode, reason: "non-user-channel-without-valid-user-confirm-token", requiresUserChannel: true, actorDeclaredBy: declared || act || "unknown", tokenReason: v.reason || v.code };
}

// ─────────────────────────── 验收询问 / 确认判据 / goal_complete ───────────────────────────

export function buildAcceptancePrompt(goal) {
  const g = goal && typeof goal === "object" ? goal : {};
  return "【验收询问】目标 " + String(g.goalId || "") + "（rev " + String(g.revision == null ? 1 : g.revision) + "）：是否验收合格/达成目标？请回复明确结论（例如“验收合格”“达成目标”“通过”或“可以了”）；模糊/反问不算确认。";
}

export async function askAcceptance(mem, { goalId = "", actor = "assistant", now = Date.now() } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const active = await mem.getMeta(GOAL_ACTIVE_KEY);
  if (!active || typeof active !== "object" || !active.goalId) return { ok: false, code: "NO_ACTIVE_GOAL" };
  if (goalId && String(goalId) !== active.goalId) return { ok: false, code: "GOAL_MISMATCH" };
  if (active.status === "awaiting_acceptance" && active.acceptanceAsked) {
    return { ok: true, alreadyAsked: true, status: "awaiting_acceptance", goalId: active.goalId, revision: Number(active.revision) || 1, asked: active.acceptanceAsked, prompt: buildAcceptancePrompt(active) };
  }
  if (active.status !== "active") return { ok: false, code: "GOAL_NOT_ACTIVE", status: active.status };
  const asked = { goalId: active.goalId, revision: Number(active.revision) || 1, at: Number.isFinite(Number(now)) ? Number(now) : Date.now(), actor: String(actor || "assistant") };
  const prompt = buildAcceptancePrompt(active);
  const goal = { ...active, status: "awaiting_acceptance", acceptanceAsked: asked, acceptancePrompt: prompt, updatedAt: asked.at };
  await mem.setMeta(GOAL_ACTIVE_KEY, goal);
  await appendHistory(mem, { event: "goal.acceptance.asked", goalId: goal.goalId, revision: asked.revision, at: asked.at, actor: asked.actor, prompt });
  // r4 P3-1：eventId 含询问时间戳（同 revision 的 decline 后再询问不再被当作重复事件跳过账本）。
  await appendGoalEvent(mem, { goalId: goal.goalId, type: "goal.acceptance.asked", revision: asked.revision, at: asked.at, actor: asked.actor, eventId: "ask-" + goal.goalId + "-" + asked.revision + "-" + asked.at });
  flushMem(mem);
  return { ok: true, alreadyAsked: false, status: "awaiting_acceptance", goalId: goal.goalId, revision: asked.revision, asked, prompt, goal };
}

/** 验收确认判据：用户在模型明确提出该问题后以明确肯定语义表达验收/达成（accept/通过/验收合格/达成目标/可以了），绑定当前 goalId+revision；模糊/反问/一般语句/子命令不算。 */
export function parseAcceptanceReply(text, { goal = null, asked = null, goalId = "", revision = null, now = 0 } = {}) {
  const raw = String(text == null ? "" : text).trim();
  const g = goal && typeof goal === "object" ? goal : null;
  const reqGoalId = String(goalId || (g && g.goalId) || "");
  const reqRev = revision == null ? (g ? Number(g.revision) || 1 : null) : Number(revision);
  const base = { confirmed: false, goalId: reqGoalId, revision: reqRev, text: raw };
  if (!raw) return { ...base, reason: "empty" };
  if (/^\/goal(?:\s|$)/i.test(raw)) return { ...base, reason: "goal-subcommand-not-confirmation" };
  if (QUESTION_RE.test(raw)) return { ...base, reason: "question-not-confirmation" };
  if (ACCEPT_NEG_RE.test(raw)) return { ...base, reason: "vague-or-negative" };
  const norm = raw.replace(/[。.!！~\s]+$/g, "");
  if (norm.length > 12) return { ...base, reason: "too-long-not-explicit" };
  const m = norm.match(AFFIRM_EXACT_RE);
  if (!m) return { ...base, reason: "not-explicit-affirmative" };
  const a = asked || (g && g.acceptanceAsked) || null;
  if (!g || !a || !a.goalId || String(a.goalId) !== reqGoalId) return { ...base, reason: "acceptance-not-asked", confirmed: false };
  if (Number(a.revision) !== Number(reqRev)) return { ...base, reason: "revision-mismatch", confirmed: false };
  if (g.status !== "awaiting_acceptance") return { ...base, reason: "goal-not-awaiting-acceptance", confirmed: false };
  if (Number.isFinite(Number(now)) && Number(now) > 0 && Number(a.at) > Number(now)) return { ...base, reason: "asked-after-reply" };
  return { ...base, confirmed: true, reason: "explicit-affirmative", matched: m[1] };
}

/** r3 P2-1：验收询问后的明确否定/继续语义（如“还没有，继续做第三步”“未达成”“不合格”），用于从 awaiting_acceptance 回到 active 继续执行。 */
export function parseAcceptanceDecline(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return { matched: false };
  if (/^\/goal(?:\s|$)/i.test(raw)) return { matched: false, reason: "subcommand" };
  if (QUESTION_RE.test(raw)) return { matched: false, reason: "question" };
  const m = raw.match(DECLINE_RE);
  if (!m) return { matched: false, reason: "not-decline" };
  return { matched: true, reason: "declined-or-continue", matchedWord: m[1], text: raw };
}

/** r3 P2-1：否定/继续回复 → 清 acceptanceAsked、回到 active（重新注入目标块；写 history/ledger）；模糊/反问不处理（保持 awaiting）。 */
export async function resumeAcceptance(mem, { goalId, revision, actor = "assistant", declaredActor = "", userConfirmToken = "", text = "", reason = "", now = Date.now() } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const active = await mem.getMeta(GOAL_ACTIVE_KEY);
  if (!active || typeof active !== "object" || !active.goalId) return { ok: false, code: "NO_ACTIVE_GOAL" };
  if (!goalId || String(goalId) !== active.goalId) return { ok: false, code: "GOAL_MISMATCH", activeGoalId: active.goalId };
  if (revision != null && Number(revision) !== (Number(active.revision) || 1)) return { ok: false, code: "REVISION_MISMATCH" };
  if (active.status !== "awaiting_acceptance") return { ok: false, code: "GOAL_NOT_AWAITING_ACCEPTANCE", status: active.status };
  // r4 P3-2：授权校验（用户通道直接通过；非用户通道须用户通道签发的 resume 令牌）+ text 必填且必须匹配否定/继续语义。
  const auth = await authorizeUserAction(mem, { actor, declaredActor, userConfirmToken, goalId, action: "resume", now: at, denyCode: "UNAUTHORIZED_RESUME" });
  if (!auth.ok) {
    await appendHistory(mem, { event: "goal.acceptance.resume_denied", goalId: String(goalId || ""), actorDeclaredBy: auth.actorDeclaredBy, reason: auth.reason, code: auth.code, tokenReason: auth.tokenReason || "", at });
    flushMem(mem);
    return { ok: false, code: "UNAUTHORIZED_RESUME", applied: false, requiresUserChannel: true, actorDeclaredBy: auth.actorDeclaredBy, reason: auth.reason, tokenReason: auth.tokenReason || "" };
  }
  actor = auth.actor;
  const rawText = String(text == null ? "" : text).trim();
  if (!rawText) return { ok: false, code: "DECLINE_NOT_RECOGNIZED", reason: "empty-text", message: "resumeAcceptance 需要用户否定/继续回复原文（text 必填且须匹配否定/继续语义）" };
  const decline = parseAcceptanceDecline(rawText);
  if (!decline.matched) return { ok: false, code: "DECLINE_NOT_RECOGNIZED", reason: decline.reason || "not-decline" };
  if (auth.via === "user-confirm-token") await consumeUserConfirmToken(mem, { token: userConfirmToken, action: "resume", now: at });
  const asked = active.acceptanceAsked || null;
  const goal = { ...active, status: "active", acceptanceAsked: null, acceptancePrompt: "", acceptanceDeclinedAt: at, acceptanceDeclineReason: String(reason || text || "").slice(0, 160), updatedAt: at };
  await mem.setMeta(GOAL_ACTIVE_KEY, goal);
  await appendHistory(mem, { event: "goal.acceptance.declined", goalId: goal.goalId, revision: Number(goal.revision) || 1, actor: String(actor || "assistant"), actorDeclaredBy: auth.actorDeclaredBy, via: auth.via, at, text: String(text || "").slice(0, 160), reason: goal.acceptanceDeclineReason, askedRevision: asked ? asked.revision : null, backTo: "active" });
  await appendGoalEvent(mem, { goalId: goal.goalId, type: "goal.acceptance.declined", revision: Number(goal.revision) || 1, at, actor: String(actor || "assistant"), eventId: "decline-" + goal.goalId + "-" + (Number(goal.revision) || 1) + "-" + at });
  flushMem(mem);
  return { ok: true, status: "active", backTo: "active", goal, goalId: goal.goalId, revision: Number(goal.revision) || 1, acceptanceAskedCleared: true, decline, actorDeclaredBy: auth.actorDeclaredBy, authVia: auth.via };
}

/** r3 P2-2：用户通道授权命令（为 MCP/非用户通道签发一次性 userConfirmToken）：授权完成目标 / 授权验收目标 / 授权取消目标 [goalId] / 授权重开目标 / 允许 MCP 取消目标 等。 */
export function parseUserAuthorizationCommand(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return { matched: false };
  const m = raw.match(/^(?:授权|允许)\s*(?:MCP\s*)?(完成验收|验收|完成|取消|重开|继续|恢复)\s*目标(?:\s+(goal-[a-z0-9]+))?[。.!！\s]*$/i);
  if (!m) return { matched: false };
  const act = m[1];
  const action = act === "取消" ? "cancel" : act === "重开" ? "reopen" : (act === "继续" || act === "恢复") ? "resume" : "complete";
  return { matched: true, action, goalId: m[2] || "", text: raw };
}

/** r3 P2-2：把有效授权令牌渲染为 [agent-memory-goal-auth] 块（system 交模型使用；≤120 tokens，不占 goal/P0 槽）。 */
export function renderUserAuthTokenBlock(rec, { maxTokens = 120 } = {}) {
  const r = rec && typeof rec === "object" ? rec : null;
  if (!r || !r.token || r.usedAt) return { text: "", tokens: 0, marker: "[agent-memory-goal-auth]", valid: false };
  const acts = Array.isArray(r.actions) ? r.actions : [];
  const first = acts[0] || "complete";
  const toolName = "memory_goal_" + first;
  const text = "【目标授权令牌】用户已授权 action=" + (acts.join("/") || first) + "｜goalId=" + String(r.goalId || "") + "｜token=" + String(r.token) + "｜有效至=" + new Date(Number(r.expiresAt) || 0).toISOString() + "。模型调用 " + toolName + " 时携带 userConfirmToken=" + String(r.token) + "（一次性；过期或已用即失效；仅用户授权命令可签发）。";
  const cap = Math.max(20, Math.min(120, Number.isFinite(Number(maxTokens)) ? Math.round(Number(maxTokens)) : 120));
  return { text, tokens: estimateTokens(text), capTokens: cap, marker: "[agent-memory-goal-auth]", valid: true, action: acts.join("/"), goalId: r.goalId, token: r.token, expiresAt: Number(r.expiresAt) || 0, overflow: estimateTokens(text) > cap };
}

/** goal_complete：确认判据通过 → accepted/停止注入/归档（归档前写快照；accepted 审计保留；phase P2-CONFIRM→P2-CANCEL）。 */
export async function completeGoal(mem, { goalId, revision, actor, declaredActor = "", userConfirmToken = "", userConfirmed = true, text = "", now = Date.now() } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const active = await mem.getMeta(GOAL_ACTIVE_KEY);
  if (!active || typeof active !== "object" || !active.goalId) return { ok: false, code: "NO_ACTIVE_GOAL", applied: false };
  if (!goalId || String(goalId) !== active.goalId) return { ok: false, code: "GOAL_MISMATCH", applied: false, goalId: String(goalId || ""), activeGoalId: active.goalId };
  const rev = Number(revision);
  if (!Number.isFinite(rev) || rev !== (Number(active.revision) || 1)) return { ok: false, code: "REVISION_MISMATCH", applied: false, expectedRevision: Number(active.revision) || 1, revision };
  const auth = await authorizeUserAction(mem, { actor, declaredActor, userConfirmToken, goalId, action: "complete", now, denyCode: "UNAUTHORIZED_CONFIRM" });
  if (!auth.ok) {
    await appendHistory(mem, { event: "goal.complete.denied", goalId: String(goalId || ""), actorDeclaredBy: auth.actorDeclaredBy, reason: auth.reason, code: auth.code, tokenReason: auth.tokenReason || "", at: Number.isFinite(Number(now)) ? Number(now) : Date.now() });
    flushMem(mem);
    return { ok: false, code: auth.code, applied: false, requiresUserChannel: auth.requiresUserChannel === true, actorDeclaredBy: auth.actorDeclaredBy, reason: auth.reason, tokenReason: auth.tokenReason || "" };
  }
  actor = auth.actor;
  if (userConfirmed !== true) return { ok: false, code: "CONFIRMATION_NOT_VALID", applied: false, reason: "user-confirmed-false" };
  if (active.status !== "awaiting_acceptance") return { ok: false, code: "ACCEPTANCE_NOT_ASKED", applied: false, status: active.status };
  const parsed = parseAcceptanceReply(text, { goal: active, asked: active.acceptanceAsked, goalId, revision: rev, now });
  if (!parsed.confirmed) return { ok: false, code: "CONFIRMATION_NOT_VALID", applied: false, reason: parsed.reason, parsed };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  // r3 P3-2：仅在判据全部通过、即将写 accepted 时消耗一次性令牌（失败路径不浪费）。
  if (auth.via === "user-confirm-token") await consumeUserConfirmToken(mem, { token: userConfirmToken, action: "complete", now: at });
  const phasePath = [PHASE_CONFIRM, PHASE_CANCEL];
  const snapshot = deepCopy(active);
  const archiveEvent = {
    event: "goal.accepted", goalId: active.goalId, revision: rev, actor: String(actor), at, acceptedAt: at, archivedAt: at,
    snapshot: { goal: snapshot, acceptedAt: at, acceptedBy: String(actor), acceptedRevision: rev, acceptanceAsked: snapshot.acceptanceAsked || null, phasePath },
    phasePath, archived: true, snapshotSaved: true,
  };
  const goal = { ...active, status: "accepted", acceptedAt: at, acceptedBy: String(actor), acceptedRevision: rev, archived: true, archivedAt: at, phasePath, acceptanceEvidence: String(text).slice(0, 200), updatedAt: at };
  await mem.setMeta(GOAL_ACTIVE_KEY, goal);
  const prevArchive = await mem.getMeta(GOAL_ARCHIVE_KEY);
  const snapshots = prevArchive && Array.isArray(prevArchive.snapshots) ? prevArchive.snapshots : [];
  const nextArchive = { latestGoalId: goal.goalId, latestRevision: rev, snapshots: [...snapshots, { goalId: goal.goalId, revision: rev, acceptedAt: at, acceptedBy: String(actor), archivedAt: at, phasePath, snapshot: archiveEvent.snapshot, reopenedAt: null, reopenedRevision: null }].slice(-50) };
  await mem.setMeta(GOAL_ARCHIVE_KEY, nextArchive);
  await appendHistory(mem, { event: "goal.accepted", goalId: goal.goalId, revision: rev, actor: String(actor), at, acceptedAt: at, archived: true, snapshotSaved: true, phasePath, checkpoint: PHASE_CANCEL });
  const ev = await appendGoalEvent(mem, { goalId: goal.goalId, type: "goal.completed", revision: rev, at, actor: String(actor), phasePath, eventId: "acc-" + goal.goalId + "-" + rev });
  flushMem(mem);
  return { ok: true, status: "accepted", archived: true, archivedAt: at, stopInjection: true, goal, snapshot: archiveEvent.snapshot, phasePath, actorDeclaredBy: auth.actorDeclaredBy, authVia: auth.via, audit: { event: "goal.accepted", goalId: goal.goalId, revision: rev, actor: String(actor), actorDeclaredBy: auth.actorDeclaredBy, via: auth.via, at, acceptedAt: at, phasePath, checkpoint: PHASE_CANCEL, snapshotSaved: true, snapshotRef: GOAL_ARCHIVE_KEY }, ledger: ev };
}

// ─────────────────────────── 取消两层：归属校验 / request_cancel / 围栏 / 分支安全点 / join 终态 ───────────────────────────

export function parseCancelCommand(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return { matched: false, goalId: "" };
  const m = raw.match(CANCEL_CMD_RE);
  if (!m) return { matched: false, goalId: "" };
  return { matched: true, goalId: m[2] || "", text: raw };
}

/** 取消入口（master/账本入口）：校验归属（goalId+actor；同用户授权通道）后立即代写 cancel_requested + 层 A 围栏 ≤10s；无权限/不匹配拒绝并审计。 */
export async function requestCancel(mem, { goalId, revision, actor, declaredActor = "", userConfirmToken = "", issuedBy = {}, reason = "", now = Date.now(), declaredBranches = null } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const active = await mem.getMeta(GOAL_ACTIVE_KEY);
  const deny = async (code, why, extra = {}) => {
    const audit = { event: "goal.cancel.denied", goalId: String(goalId || ""), activeGoalId: active && active.goalId ? active.goalId : "", actor: String(actor || ""), actorDeclaredBy: extra.actorDeclaredBy || String(declaredActor || actor || ""), reason: why, code, at, ...extra };
    await appendHistory(mem, audit);
    flushMem(mem);
    return { ok: false, code, applied: false, audit, ...extra };
  };
  if (!active || typeof active !== "object" || !active.goalId) return deny("NO_ACTIVE_GOAL", "no-active-goal");
  if (!goalId || String(goalId) !== active.goalId) return deny("GOAL_MISMATCH", "goal-id-mismatch");
  if (revision != null && Number(revision) !== (Number(active.revision) || 1)) return deny("REVISION_MISMATCH", "revision-mismatch");
  // r2 P3-3：授权检查提前到 cancel_requested 幂等返回之前（未授权调用方不得拿到 ok:true/围栏详情）。
  const auth = await authorizeUserAction(mem, { actor, declaredActor, userConfirmToken, goalId, action: "cancel", now, denyCode: "UNAUTHORIZED_CANCEL" });
  if (!auth.ok) return deny("UNAUTHORIZED_CANCEL", auth.reason, { requiresUserChannel: true, actorDeclaredBy: auth.actorDeclaredBy, tokenReason: auth.tokenReason || "" });
  actor = auth.actor;
  if (active.status === "accepted") return deny("GOAL_ALREADY_ACCEPTED", "accepted-goal-not-cancelable", { hint: "accepted 目标不可取消；如属误接受请使用 goal_reopen（撤销验收/重开目标）", actorDeclaredBy: auth.actorDeclaredBy });
  if (active.status === "canceled") return deny("GOAL_ALREADY_CANCELED", "already-canceled", { actorDeclaredBy: auth.actorDeclaredBy });
  if (active.status === "cancel_requested") {
    const existing = await mem.getMeta(GOAL_CANCEL_KEY);
    return { ok: true, alreadyRequested: true, status: "cancel_requested", cancel: existing, fence: { requestedAt: existing && existing.requestedAt, fencedAt: existing && existing.fencedAt, deadlineAt: existing && existing.deadlineAt, maxMs: CANCEL_FENCE_MAX_MS } };
  }
  if (auth.via === "user-confirm-token") await consumeUserConfirmToken(mem, { token: userConfirmToken, action: "cancel", now: at });
  const ib = issuedBy && typeof issuedBy === "object" ? issuedBy : {};
  const crossSession = !!(ib.sessionId && active.sessionId && String(ib.sessionId) !== String(active.sessionId));
  const branches = Array.isArray(declaredBranches) ? declaredBranches.map((b) => String(b)).filter(Boolean) : (Array.isArray(active.branches) ? active.branches.map((b) => String(b)).filter(Boolean) : []);
  const cancel = {
    event: "goal.cancel.requested", goalId: active.goalId, revision: Number(active.revision) || 1, actor: String(actor), actorDeclaredBy: auth.actorDeclaredBy, via: auth.via,
    issuedBy: { sessionId: String(ib.sessionId || ""), host: String(ib.host || ""), channel: String(ib.channel || "") },
    crossSession, reason: String(reason || "").slice(0, 200),
    requestedAt: at, fencedAt: at, deadlineAt: at + CANCEL_FENCE_MAX_MS, fenceGuaranteedMs: CANCEL_FENCE_MAX_MS, fenceEffectiveMs: 0,
    status: "cancel_requested", declaredBranches: branches, branches: {}, phase: "P1-CANCEL",
  };
  const goal = { ...active, status: "cancel_requested", cancelRequestedAt: at, cancelActor: String(actor), updatedAt: at };
  await mem.setMeta(GOAL_CANCEL_KEY, cancel);
  await mem.setMeta(GOAL_ACTIVE_KEY, goal);
  await appendHistory(mem, { event: "goal.cancel.requested", goalId: goal.goalId, revision: cancel.revision, actor: String(actor), actorDeclaredBy: auth.actorDeclaredBy, via: auth.via, at, crossSession, issuedBy: cancel.issuedBy, fencedAt: at, deadlineAt: cancel.deadlineAt, phase: "P1-CANCEL" });
  await appendGoalEvent(mem, { goalId: goal.goalId, type: "goal.cancel.requested", revision: cancel.revision, at, actor: String(actor), crossSession, eventId: "cancel-" + goal.goalId + "-" + (Number(goal.revision) || 1) + "-" + at });
  flushMem(mem);
  return {
    ok: true, alreadyRequested: false, status: "cancel_requested", goalId: goal.goalId, revision: cancel.revision, crossSession, actorDeclaredBy: auth.actorDeclaredBy, authVia: auth.via,
    cancel, goal,
    fence: { requestedAt: at, fencedAt: at, deadlineAt: cancel.deadlineAt, fenceEffectiveMs: 0, maxMs: CANCEL_FENCE_MAX_MS, guaranteedWithinMax: true, layerA: "账本围栏：cancel_requested 之后拒绝该目标分支新事件/后续写入；≤10s 保证（实测立即 0ms）" },
    notifyBranches: ["cancel_requested"], notice: "已写 cancel_requested；层 A 账本围栏立即生效；分支在下次心跳/安全点停手并上报 canceled（长工具/长生成不保证 10s 内停手）。",
  };
}

/** 层 B：分支心跳/安全点检查（heartbeat 5s）。长工具/长生成可能 >10s，实际停手不作自动保证；尝试中断、副作用标记/回滚；返回观测时延。 */
export async function branchHeartbeat(mem, { goalId, branchId = "branch", now = Date.now(), activeWork = "short-task", interruptible = false, sideEffects = false } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const fenced = await isGoalFenced(mem, goalId);
  if (!fenced.fenced) return { ok: true, fenced: false, shouldStop: false, action: "continue", heartbeatMs: HEARTBEAT_MS, allowNewToolCalls: true, allowLaterWrites: true, goalId: String(goalId || ""), branchId: String(branchId), at };
  const elapsed = Math.max(0, at - Number(fenced.requestedAt || at));
  const longWork = activeWork === "long-tool-call" || activeWork === "long-generation";
  const mayExceed10s = longWork && elapsed > CANCEL_FENCE_MAX_MS;
  const interruptAttempted = longWork && interruptible === true;
  const effects = { detected: sideEffects === true, rollback: sideEffects === true ? (interruptible ? "attempted" : "pending") : "none" };
  return {
    ok: true, fenced: true, shouldStop: true, action: "stop-at-safe-point", heartbeatMs: HEARTBEAT_MS,
    allowNewToolCalls: false, allowLaterWrites: false, stopDeferred: longWork, mayExceed10s, interruptAttempted, sideEffects: effects,
    observedStopDelayMs: elapsed,
    report: { kind: "branch.canceled", goalId: String(goalId || ""), branchId: String(branchId), at, safePoint: true, deferred: longWork, activeWork },
    latencyObservation: { observedStopDelayMs: elapsed, guaranteedWithin10s: !longWork, note: "沙盘短任务仅证账本围栏≤10s与安全点逻辑；长工具/长生成实际停手可能 >10s，不作自动保证（真实时延作观测值）" },
  };
}

/** 分支安全点上报 canceled（终态事件允许在 fenced 后写入）。 */
export async function reportBranchCanceled(mem, { goalId, branchId = "branch", now = Date.now(), observedStopDelayMs = 0, deferred = false } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cancel = await mem.getMeta(GOAL_CANCEL_KEY);
  if (!cancel || typeof cancel !== "object" || !cancel.goalId) return { ok: false, code: "NO_CANCEL_REQUESTED" };
  if (String(goalId || "") !== cancel.goalId) return { ok: false, code: "GOAL_MISMATCH" };
  // r3 P2-3：该取消已被新目标实例 supersede → 旧分支安全点上报不再写入新实例账本。
  if (cancel.status === "superseded") return { ok: false, code: "CANCEL_SUPERSEDED", applied: false, message: "该取消已被新目标实例 supersede，旧分支上报不再作用到新实例" };
  const bid = String(branchId || "branch");
  const branches = { ...(cancel.branches || {}) };
  if (!branches[bid] || branches[bid].status !== "canceled") {
    branches[bid] = { status: "canceled", at, observedStopDelayMs: Number(observedStopDelayMs) || 0, deferred: deferred === true, reportedBy: "branch-safe-point" };
  }
  const declared = Array.isArray(cancel.declaredBranches) && cancel.declaredBranches.length ? cancel.declaredBranches : Object.keys(branches);
  const pendingBranches = declared.filter((b) => !branches[b] || branches[b].status !== "canceled");
  const nextCancel = { ...cancel, branches };
  await mem.setMeta(GOAL_CANCEL_KEY, nextCancel);
  await appendHistory(mem, { event: "branch.canceled", goalId: cancel.goalId, branchId: bid, at, observedStopDelayMs: Number(observedStopDelayMs) || 0, deferred: deferred === true, pendingBranches });
  await appendGoalEvent(mem, { goalId: cancel.goalId, type: "branch.canceled", branchId: bid, at, observedStopDelayMs: Number(observedStopDelayMs) || 0, deferred: deferred === true, eventId: "bc-" + cancel.goalId + "-" + bid });
  flushMem(mem);
  return { ok: true, branchId: bid, branches: nextCancel.branches, pendingBranches, allCanceled: pendingBranches.length === 0, cancel: nextCancel };
}

/** 分支 join 汇合后的取消终态（P2-CANCEL-CHECK 仅终态路由检查点，非首次取消时点）；不归档 accepted。 */
export async function finalizeCancel(mem, { goalId, actor = "master", now = Date.now(), branches = null } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cancel = await mem.getMeta(GOAL_CANCEL_KEY);
  if (!cancel || typeof cancel !== "object" || !cancel.goalId) return { ok: false, code: "NO_CANCEL_REQUESTED" };
  if (String(goalId || "") !== cancel.goalId) return { ok: false, code: "GOAL_MISMATCH" };
  // r3 P2-3：superseded 取消不得 finalize（否则会把重发的新 active 实例误写成 canceled）。
  if (cancel.status === "superseded") return { ok: false, code: "CANCEL_SUPERSEDED", applied: false, message: "该取消已被新目标实例 supersede，不能 finalize 新实例" };
  const declared = Array.isArray(branches) && branches.length ? branches.map(String) : (Array.isArray(cancel.declaredBranches) && cancel.declaredBranches.length ? cancel.declaredBranches : Object.keys(cancel.branches || {}));
  const br = cancel.branches || {};
  const pending = declared.filter((b) => !br[b] || br[b].status !== "canceled");
  if (pending.length > 0) {
    return { ok: false, code: "BRANCHES_PENDING", applied: false, pendingBranches: pending, message: "分支尚未全部在安全点上报 canceled，等待 join 汇合后再终态（P2-CANCEL-CHECK 仅终态路由检查点）" };
  }
  if (cancel.status === "canceled") {
    const a0 = await mem.getMeta(GOAL_ACTIVE_KEY);
    return { ok: true, alreadyCanceled: true, status: "canceled", archived: false, accepted: false, checkpoint: PHASE_CANCEL_CHECK, goal: a0, cancel };
  }
  const active = await mem.getMeta(GOAL_ACTIVE_KEY);
  if (!active || typeof active !== "object" || active.goalId !== cancel.goalId) return { ok: false, code: "GOAL_MISMATCH", applied: false };
  if (active.status === "accepted") return { ok: false, code: "GOAL_ALREADY_ACCEPTED", applied: false };
  const summary = declared.map((b) => ({ branchId: b, status: "canceled", at: (br[b] && br[b].at) || at, observedStopDelayMs: (br[b] && br[b].observedStopDelayMs) || 0 }));
  const goal = { ...active, status: "canceled", canceledAt: at, archived: false, accepted: false, cancelRequestedAt: cancel.requestedAt, cancelActor: cancel.actor || String(actor), cancelFinalizedBy: String(actor), phasePath: [PHASE_CANCEL_CHECK], branchesSummary: summary, updatedAt: at };
  const nextCancel = { ...cancel, status: "canceled", canceledAt: at, phase: PHASE_CANCEL_CHECK, branchesSummary: summary, finalizedBy: String(actor) };
  await mem.setMeta(GOAL_ACTIVE_KEY, goal);
  await mem.setMeta(GOAL_CANCEL_KEY, nextCancel);
  await appendHistory(mem, { event: "goal.canceled", goalId: goal.goalId, revision: Number(goal.revision) || 1, at, actor: String(actor), accepted: false, archived: false, checkpoint: PHASE_CANCEL_CHECK, branches: summary, cancelRequestedAt: cancel.requestedAt, canceledAt: at, phase: PHASE_CANCEL_CHECK });
  await appendGoalEvent(mem, { goalId: goal.goalId, type: "goal.cancel.finalized", at, actor: String(actor), checkpoint: PHASE_CANCEL_CHECK, eventId: "cfin-" + goal.goalId + "-" + at });
  flushMem(mem);
  return { ok: true, status: "canceled", archived: false, accepted: false, checkpoint: PHASE_CANCEL_CHECK, cancelRequestedAt: cancel.requestedAt, canceledAt: at, goal, cancel: nextCancel, branches: summary };
}

/** 单步取消 helper：requestCancel + 无显式分支时直接 finalize（插件/MCP 单目标场景）；有分支时等待分支安全点上报。 */
export async function cancelGoal(mem, opts = {}) {
  const r = await requestCancel(mem, opts);
  if (!r.ok) return r;
  const cancel = (await mem.getMeta(GOAL_CANCEL_KEY)) || r.cancel;
  const declared = Array.isArray(cancel && cancel.declaredBranches) ? cancel.declaredBranches : [];
  if (declared.length === 0) {
    // r3 P3-3：单步取消 finalize 的 actor 用授权后的真实用户通道 actor（cancel.actor），不用 MCP 传输层 mcp:agent。
    const realActor = (cancel && cancel.actor) || (r.cancel && r.cancel.actor) || opts.actor || "master";
    const fin = await finalizeCancel(mem, { goalId: opts.goalId, actor: realActor, now: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now() });
    return { ...fin, request: r };
  }
  return { ...r, needsBranchJoin: true };
}

// ─────────────────────────── 误接受恢复 goal_reopen ───────────────────────────

export function parseReopenText(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return { matched: false };
  if (/^(不|别|暂不|先不|不要)/.test(raw)) return { matched: false, reason: "negated" };
  // r2 P3-1：锚定整句开头（撤销验收/重开目标/重新打开目标/重开验收 + 分隔/结束）或整条英文 reopen；防“重新打开那个文件”“reopen the file”“暂时别重开目标”。
  if (REOPEN_RE.test(raw)) return { matched: true, text: raw };
  if (/^reopen(?:\s+(?:goal|target))?[\s.!]*$/i.test(raw)) return { matched: true, text: raw };
  return { matched: false, reason: "not-reopen-request" };
}

/** goal_reopen：按归档前快照恢复 active（原 accepted 审计保留、revision+1、重新注入）。 */
export async function reopenGoal(mem, { goalId, actor, declaredActor = "", userConfirmToken = "", userConfirmed = true, text = "", reason = "", now = Date.now() } = {}) {
  if (!memOk(mem)) return { ok: false, code: "MEM_MISSING" };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const deny = async (code, why, extra = {}) => {
    const audit = { event: "goal.reopen.denied", goalId: String(goalId || ""), actor: String(actor || ""), actorDeclaredBy: extra.actorDeclaredBy || String(declaredActor || actor || ""), reason: why, code, at, ...extra };
    await appendHistory(mem, audit);
    flushMem(mem);
    return { ok: false, code, applied: false, audit, ...extra };
  };
  const auth = await authorizeUserAction(mem, { actor, declaredActor, userConfirmToken, goalId, action: "reopen", now: at, denyCode: "UNAUTHORIZED_REOPEN" });
  if (!auth.ok) return deny("UNAUTHORIZED_REOPEN", auth.reason, { requiresUserChannel: true, actorDeclaredBy: auth.actorDeclaredBy, tokenReason: auth.tokenReason || "" });
  actor = auth.actor;
  if (userConfirmed !== true) return deny("CONFIRMATION_NOT_VALID", "user-confirmed-false");
  const rp = parseReopenText(text);
  if (!rp.matched) return deny("REOPEN_NOT_REQUESTED", "text-not-reopen-request");
  // r2 P3-1：前置状态检查（先于 archive 查找）——当前 active 必须是同一 accepted 目标（防重开时覆盖另一活动目标/非 accepted 实例/旧快照套新实例）。
  const curActive = await mem.getMeta(GOAL_ACTIVE_KEY);
  if (!curActive || typeof curActive !== "object" || String(curActive.goalId || "") !== String(goalId || "")) return deny("GOAL_MISMATCH", "active-goal-mismatch", { activeGoalId: curActive && curActive.goalId ? curActive.goalId : "" });
  if (curActive.status !== "accepted") return deny("GOAL_NOT_ACCEPTED", "active-not-accepted", { activeStatus: curActive.status });
  const archive = await mem.getMeta(GOAL_ARCHIVE_KEY);
  const snaps = archive && Array.isArray(archive.snapshots) ? archive.snapshots : [];
  let idx = -1;
  for (let i = snaps.length - 1; i >= 0; i--) {
    if (snaps[i] && snaps[i].goalId === String(goalId || "") && snaps[i].snapshot && snaps[i].snapshot.goal) { idx = i; break; }
  }
  if (idx < 0) return deny("NO_ARCHIVE", "no-accepted-snapshot-for-goal");
  if (snaps[idx].reopenedAt) return deny("ALREADY_REOPENED", "snapshot-already-reopened");
  if (Number(curActive.acceptedRevision || curActive.revision || 0) !== Number(snaps[idx].revision || 0)) return deny("STALE_ACCEPTED_SNAPSHOT", "accepted-revision-mismatch");
  const snap = snaps[idx];
  if (auth.via === "user-confirm-token") await consumeUserConfirmToken(mem, { token: userConfirmToken, action: "reopen", now: at });
  const acceptedSnap = deepCopy(snap);
  const prevRev = Number(snap.snapshot.goal.revision) || Number(snap.revision) || 1;
  const newRev = prevRev + 1;
  const goal = {
    ...deepCopy(snap.snapshot.goal),
    status: "active", master: "master", initiator: "master",
    revision: newRev, updatedAt: at, activatedAt: at,
    archived: false, archivedAt: null,
    reopenedAt: at, reopenedBy: String(actor), reopenReason: String(reason || text || "").slice(0, 160),
    reopenedFromAccepted: true,
    acceptedAuditPreserved: { acceptedAt: snap.snapshot.acceptedAt || snap.acceptedAt, acceptedBy: snap.snapshot.acceptedBy || snap.acceptedBy, acceptedRevision: prevRev, snapshotArchivedAt: snap.archivedAt },
    acceptanceAsked: null, acceptancePrompt: "",
  };
  const nextSnaps = snaps.map((s, i) => (i === idx ? { ...s, reopenedAt: at, reopenedBy: String(actor), reopenedRevision: newRev, reopenReason: goal.reopenReason } : s));
  const nextArchive = { ...(archive || {}), snapshots: nextSnaps };
  await mem.setMeta(GOAL_ACTIVE_KEY, goal);
  await mem.setMeta(GOAL_ARCHIVE_KEY, nextArchive);
  await appendHistory(mem, { event: "goal.reopened", goalId: goal.goalId, previousRevision: prevRev, revision: newRev, actor: String(actor), actorDeclaredBy: auth.actorDeclaredBy, via: auth.via, at, from: "accepted", acceptedAuditPreserved: true, acceptedRevision: prevRev, acceptedAt: snap.snapshot.acceptedAt || snap.acceptedAt, acceptedBy: snap.snapshot.acceptedBy || snap.acceptedBy, reason: goal.reopenReason });
  await appendGoalEvent(mem, { goalId: goal.goalId, type: "goal.reopened", revision: newRev, at, actor: String(actor), eventId: "reopen-" + goal.goalId + "-" + newRev });
  flushMem(mem);
  return { ok: true, applied: true, status: "active", goal, goalId: goal.goalId, revision: newRev, previousRevision: prevRev, reopenedFromAccepted: true, auditPreserved: true, acceptedSnapshot: acceptedSnap.snapshot, phase: "reopen", actorDeclaredBy: auth.actorDeclaredBy, authVia: auth.via };
}
