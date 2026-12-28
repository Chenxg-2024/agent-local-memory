// Author: Ansel · Chen
// T306：用户纠正/骂人协议（停止→盘点→问哪块→根因+方案→确认后写 correction/taboo/preference→每轮防复犯 ≤200 tokens 独立 goalBudgetTokens 槽，不占 P0）。
import { readFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  CORRECTION_PROTOCOL_STEPS, RECURRENCE_CATEGORIES, RECURRENCE_BLOCK_MAX_TOKENS, GOAL_BUDGET_TOKENS, GOAL_BUDGET_MIN, GOAL_BUDGET_MAX,
  normalizeGoalBudgetTokens, goalBudgetTokens, isRecurrenceRecord, recurrenceTokenCap, renderRecurrenceBlock, allocateGoalBudget,
} from "../engine/goal-budget.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import { classifyLongTerm } from "../engine/longterm-memory.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";
import { repoRootOf } from "../engine/project-paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 260) : "")); if (!ok) fail++; };

// 1) 协议与预算纯函数
check("协议六步顺序：停止动作→盘点错误→问哪块→根因+方案→确认后写 correction/taboo/preference→每轮防复犯（每步含 label/desc）",
  CORRECTION_PROTOCOL_STEPS.map((s) => s.id).join(",") === "stop,review,ask,root-cause-plan,confirm-write,recur" &&
  CORRECTION_PROTOCOL_STEPS.every((s) => s.label && s.desc) &&
  CORRECTION_PROTOCOL_STEPS[4].label.includes("correction/taboo/preference") && CORRECTION_PROTOCOL_STEPS[5].label.includes("每轮防复犯"),
  JSON.stringify(CORRECTION_PROTOCOL_STEPS.map((s) => s.label)));
check("goalBudgetTokens 默认 512 / 可配 200–2000 / clamp；防复犯上限 ≤200 且 ≤槽",
  normalizeGoalBudgetTokens(undefined) === 512 && normalizeGoalBudgetTokens(120) === 200 && normalizeGoalBudgetTokens(5000) === 2000 && normalizeGoalBudgetTokens(700) === 700 &&
  goalBudgetTokens({ goalBudgetTokens: 650 }) === 650 && GOAL_BUDGET_TOKENS === 512 && GOAL_BUDGET_MIN === 200 && GOAL_BUDGET_MAX === 2000 &&
  recurrenceTokenCap(512, { hasActiveGoal: false }) === 200 && recurrenceTokenCap(512, { hasActiveGoal: true }) === 200 && recurrenceTokenCap(2000, { hasActiveGoal: false }) === 200 && recurrenceTokenCap(200, { hasActiveGoal: false }) === 200,
  JSON.stringify({ def: normalizeGoalBudgetTokens(undefined), min: normalizeGoalBudgetTokens(120), max: normalizeGoalBudgetTokens(5000), cap: recurrenceTokenCap(512) }));
const mkRec = (id, category, text, extra = {}) => ({ id, category, text, kind: "note", layer: "H", priority: 3, occurrences: 1, ts: Date.now(), confirmedBy: "user:cli", tags: ["longterm", category, "h-profile"], ...extra });
const recs = [
  mkRec("mem:r1", "correction", "你错了：以后先读资产台账再改文件"),
  mkRec("mem:r2", "taboo", "禁止在提交信息里写内部路径"),
  mkRec("mem:r3", "preference", "回答先给结论再给细节"),
  mkRec("mem:r4", "correction", "禁用记录不应出现", { disabled: true }),
  mkRec("mem:r5", "correction", "被替代旧记录不应出现", { supersededBy: "mem:r1" }),
  mkRec("mem:r6", "habit", "习惯记录不是防复犯"),
  { id: "mem:r7", kind: "note", layer: "M", priority: 4, text: "普通项目记忆不应出现", category: "preference", confirmedBy: "user:cli", tags: ["x"] },
  { id: "mem:r8", kind: "tool", layer: "A", priority: 4, text: "工具流水不应出现", category: "taboo", confirmedBy: "user:cli", tags: ["tool-log", "taboo"] },
  mkRec("mem:r9", "taboo", "未确认禁忌不应出现", { confirmedBy: undefined }),
  mkRec("mem:r10", "correction", "非法通道纠正不应出现", { confirmedBy: "ai" }),
];
const rb1 = renderRecurrenceBlock(recs, { budgetTokens: 512, maxTokens: 200 });
check("防复犯块：仅收录活跃且已确认（confirmedBy=user:cli|user:gui）的 correction/taboo/preference 长期记录（排除 disabled/superseded/habit/普通 note/tool/未确认/非法通道）；含标题与三条、tokens ≤200、included=3/total=3",
  rb1.included === 3 && rb1.total === 3 && rb1.omitted === 0 && rb1.tokens > 0 && rb1.tokens <= 200 && rb1.capTokens === 200 && rb1.overflow === false &&
  rb1.text.includes("【防复犯】") && rb1.text.includes("先读资产台账") && rb1.text.includes("禁止在提交信息里写内部路径") && rb1.text.includes("先给结论再给细节") &&
  !rb1.text.includes("禁用记录") && !rb1.text.includes("被替代旧记录") && !rb1.text.includes("习惯记录") && !rb1.text.includes("普通项目记忆") && !rb1.text.includes("工具流水") && !rb1.text.includes("未确认禁忌") && !rb1.text.includes("非法通道纠正") &&
  RECURRENCE_CATEGORIES.join(",") === "correction,taboo,preference" && RECURRENCE_BLOCK_MAX_TOKENS === 200 &&
  isRecurrenceRecord(recs[0]) === true && isRecurrenceRecord(recs[3]) === false && isRecurrenceRecord(recs[4]) === false && isRecurrenceRecord(recs[5]) === false && isRecurrenceRecord(recs[6]) === false && isRecurrenceRecord(recs[7]) === false && isRecurrenceRecord(recs[8]) === false && isRecurrenceRecord(recs[9]) === false &&
  isRecurrenceRecord({ ...recs[0], confirmedBy: "user:gui" }) === true,
  JSON.stringify({ inc: rb1.included, total: rb1.total, tokens: rb1.tokens, text: rb1.text.slice(0, 80) }));
const rbEmpty = renderRecurrenceBlock([], {});
check("防复犯块空记录：text 空/tokens 0/included 0", rbEmpty.text === "" && rbEmpty.tokens === 0 && rbEmpty.included === 0 && rbEmpty.omitted === 0);
const many = Array.from({ length: 30 }, (_, i) => mkRec("mem:long" + i, "preference", `第${i}条防复犯长文本：` + "这是一段用于触发预算省略的详细说明文字".repeat(6), { ts: 1000 + i }));
const rbBig = renderRecurrenceBlock(many, { budgetTokens: 2000, maxTokens: 200 });
const rb200 = renderRecurrenceBlock(many, { budgetTokens: 200, maxTokens: 200 });
check("防复犯块超限：30 条长文本 → tokens ≤200、overflow=true、omitted>0、included+omitted=total、capTokens=200（槽 2000 仍 ≤200）；槽 200 同样 ≤200",
  rbBig.tokens > 0 && rbBig.tokens <= 200 && rbBig.overflow === true && rbBig.omitted > 0 && rbBig.included >= 2 && rbBig.included + rbBig.omitted === rbBig.total && rbBig.capTokens === 200 && rbBig.text.includes("省略") &&
  rb200.tokens <= 200 && rb200.capTokens === 200 && rb200.overflow === true,
  JSON.stringify({ inc: rbBig.included, om: rbBig.omitted, total: rbBig.total, tokens: rbBig.tokens, cap: rbBig.capTokens }));
const order = renderRecurrenceBlock([mkRec("mem:o1", "preference", "低出现次数条目", { occurrences: 1, ts: 10 }), mkRec("mem:o2", "preference", "高出现次数条目", { occurrences: 5, ts: 5 })], {});
const rbAgain = renderRecurrenceBlock(recs, { budgetTokens: 512, maxTokens: 200 });
check("排序与幂等：同 priority 按 occurrences 高者在前；同输入两次渲染 text/tokens 完全一致（每轮注入稳定）",
  order.text.indexOf("高出现次数条目") >= 0 && order.text.indexOf("高出现次数条目") < order.text.indexOf("低出现次数条目") && rbAgain.text === rb1.text && rbAgain.tokens === rb1.tokens,
  JSON.stringify({ order: order.text.split("\n")[1], same: rbAgain.text === rb1.text }));
const al1 = allocateGoalBudget({ goalBlockTokens: 300, recurrenceTokens: 200, hasActiveGoal: true, goalBudgetTokens: 512 });
const al2 = allocateGoalBudget({ goalBlockTokens: 300, recurrenceTokens: 213, hasActiveGoal: true, goalBudgetTokens: 512 });
const al3 = allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: 180, hasActiveGoal: false, goalBudgetTokens: 512 });
const al4 = allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: 201, hasActiveGoal: false, goalBudgetTokens: 512 });
const al5 = allocateGoalBudget({ goalBlockTokens: 0, recurrenceTokens: 200, hasActiveGoal: false, goalBudgetTokens: 200 });
check("独立槽核算：默认 512 有目标 300+200=500≤512 ok；防复犯 213 超限 not ok+warning/tip；无目标仅防复犯 180 ok/201 not ok；槽 200 防复犯 200 ok；均 p0BudgetUntouched",
  al1.ok === true && al1.used === 500 && al1.remaining === 12 && al1.goalCap === 300 && al1.recurrenceCap === 200 && al1.p0BudgetUntouched === true &&
  al2.ok === false && al2.over === 1 && al2.warning.includes("goalBudgetTokens") && al2.tip.includes("需调整 goalBudgetTokens") &&
  al3.ok === true && al3.goalCap === 0 && al3.recurrenceCap === 200 && al3.remaining === 332 &&
  al4.ok === false && al4.recurrenceOver === 1 && al5.ok === true && al5.recurrenceCap === 200 && al5.remaining === 0,
  JSON.stringify({ al1: { ok: al1.ok, used: al1.used, rem: al1.remaining }, al2: { ok: al2.ok, over: al2.over, tip: al2.tip.slice(0, 24) }, al4: { ok: al4.ok }, al5: { ok: al5.ok } }));

// 2) 引擎沙盘
const tmp = mkdtempSync(join(tmpdir(), "t306-corr-"));
try {
  const dataDir = join(tmp, "data"), projDir = join(tmp, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
  // 2.1 确认门禁
  const un = await mem.applyCorrection({ text: "你错了：应该先读台账再改文件", category: "correction" });
  const confirmOnly = await mem.applyCorrection({ text: "你错了：仅 confirm 无可信通道", category: "correction", confirm: true });
  const badBy = await mem.applyCorrection({ text: "你错了：非法通道", category: "correction", confirmedBy: "ai" });
  const badCat = await mem.applyCorrection({ text: "习惯类不能走纠正协议", category: "habit", confirmedBy: "user:cli" });
  const noCorrInStore = [...mem.store.map.values()].every((r) => !r || r.category !== "correction");
  check("确认门禁：无 confirmedBy → CORRECTION_CHANNEL_REQUIRED；仅 confirm:true 不代为确认（仍 CHANNEL_REQUIRED）；confirmedBy 非法 → CORRECTION_CONFIRM_INVALID；非三类 → CORRECTION_CATEGORY_INVALID；均零写入",
    un.ok === false && un.code === "CORRECTION_CHANNEL_REQUIRED" && confirmOnly.ok === false && confirmOnly.code === "CORRECTION_CHANNEL_REQUIRED" && badBy.ok === false && badBy.code === "CORRECTION_CONFIRM_INVALID" &&
    badCat.ok === false && badCat.code === "CORRECTION_CATEGORY_INVALID" && noCorrInStore === true,
    JSON.stringify({ un: un.code, confirmOnly: confirmOnly.code, badBy: badBy.code, badCat: badCat.code, noCorrInStore }));
  const tBefore = Date.now();
  const c1 = await mem.applyCorrection({ text: "你错了：应该先读台账再改文件", category: "correction", confirmedBy: "user:cli", confirmedAt: "1999-01-01T00:00:00.000Z" });
  const c2 = await mem.applyCorrection({ text: "以后先给结论再展开细节", category: "preference", confirmedBy: "user:gui" });
  const c3 = await mem.applyCorrection({ text: "禁止在提交信息里写内部路径", category: "taboo", confirmedBy: "user:cli" });
  const c1At = Date.parse(c1.record && c1.record.confirmedAt);
  check("可信通道 confirmedBy 写入 H 层三类：protocol=correction、confirmedBy 落盘（user:cli / user:gui）、category/layer H/priority3、confirmedAt 由引擎生成（忽略调用方 1999 传入、接近当前时间）；自动识别“你错了/不对”→correction（显式优先）",
    c1.ok === true && c1.protocol === "correction" && c1.confirmed === true && c1.record.category === "correction" && c1.record.layer === "H" && c1.record.priority === 3 && c1.record.confirmedBy === "user:cli" && !Number.isNaN(c1At) && c1At >= tBefore - 1000 && c1At <= Date.now() + 5000 &&
    c2.ok === true && c2.record.category === "preference" && c2.record.confirmedBy === "user:gui" && c3.ok === true && c3.record.category === "taboo" && c3.record.confirmedBy === "user:cli" &&
    classifyLongTerm({ text: "你错了，这不是我要的口径" }).category === "correction" && classifyLongTerm({ text: "不对，应该是先读台账" }).category === "correction" && classifyLongTerm({ category: "preference", text: "禁止用 npm" }).category === "preference",
    JSON.stringify({ c1: { cat: c1.record && c1.record.category, by: c1.record && c1.record.confirmedBy, atAgoMs: Date.now() - c1At }, c2: { by: c2.record && c2.record.confirmedBy } }));
  const habitMeta = await mem.upsertLongTerm({ text: "习惯：确认元数据不透传测试", category: "habit", confirmedBy: "user:cli" });
  check("P3-3 confirmedBy/confirmedAt 仅 correction/taboo/preference 落盘（habit 等类别 upsertLongTerm 不透传确认元数据）", habitMeta.ok === true && habitMeta.record.confirmedBy === undefined && habitMeta.record.confirmedAt === undefined, JSON.stringify({ by: habitMeta.record && habitMeta.record.confirmedBy }));
  // 2.1b r3 P2-1：未经确认的记录（upsertLongTerm/add 直写，不带合法 confirmedBy）不得进防复犯块/索引
  const uncUpsert = await mem.upsertLongTerm({ text: "禁忌：未确认的禁忌不应进防复犯块", category: "taboo" });
  const uncAdd = await mem.add({ text: "纠正：未确认的 add 纠正不应进防复犯块", kind: "note", tags: ["longterm", "correction", "h-profile"], category: "correction" });
  mem.store.refresh(true);
  const uncIdx = mem.store.map.get("meta:restraint:p:" + mem.pid);
  const blkUnc = await mem.recurrenceBlock();
  check("r3 P2-1 未确认不得进防复犯：upsertLongTerm 三类不带 confirmedBy 写 H 层成功但 isRecurrenceRecord=false、不入索引；add 带 category/tags 无 confirmedBy 同样；recurrenceBlock 不含未确认文本（仍仅 3 条已确认）",
    uncUpsert.ok === true && uncUpsert.record.category === "taboo" && uncUpsert.record.confirmedBy === undefined && isRecurrenceRecord(uncUpsert.record) === false &&
    Array.isArray(uncIdx) && !uncIdx.includes(uncUpsert.id) &&
    (uncAdd.ok !== true || (uncAdd.record && uncAdd.record.confirmedBy === undefined && !uncIdx.includes(uncAdd.id))) &&
    blkUnc.included === 3 && !blkUnc.text.includes("未确认的禁忌") && !blkUnc.text.includes("未确认的 add 纠正"),
    JSON.stringify({ upOk: uncUpsert.ok, upBy: uncUpsert.record && uncUpsert.record.confirmedBy, addOk: uncAdd && uncAdd.ok, addBy: uncAdd && uncAdd.record && uncAdd.record.confirmedBy, idxLen: Array.isArray(uncIdx) ? uncIdx.length : -1, inc: blkUnc.included }));

  // 2.2 P0 记录（直写 + meta:rules 模拟既有全局铁律）与 P0 前后不变
  await mem.store.transaction((tx) => {
    tx.set("mem:t306_p0rule", { v: 2, id: "mem:t306_p0rule", ts: Date.now(), scope: "global", projectID: "*", sessionID: "", kind: "fact", priority: 0, ephemeral: false, expiresAt: 0, title: "全局铁律", text: "全局铁律：任何结论输出前必须先核验事实与台账记录", tags: ["iron"], source: "cli", projectName: "", runtime: { host: "cli", version: "1.6.0" }, agents: [] });
    const prev = tx.get("meta:rules");
    const list = Array.isArray(prev) ? prev.filter((x) => x !== "mem:t306_p0rule") : [];
    tx.set("meta:rules", ["mem:t306_p0rule", ...list].slice(0,200));
  });
  mem.store.refresh(true);
  const p0Before = await mem.p0Check();
  // 普通记录与 tool-log 不应进入防复犯块
  await mem.add({ text: "普通项目记忆：防复犯块不收录普通 note", kind: "note", dedupeKey: "t306:plain" });
  await mem.add({ text: "调用: plain-tool\n结果: 不应进防复犯块", kind: "tool", dedupeKey: "t306:tool" });
  const blk = await mem.recurrenceBlock();
  check("recurrenceBlock：收录三条防复犯（correction/taboo/preference）不含普通 note/tool；tokens ≤200/capTokens 200/scope=goal-independent/goalBudgetTokens 512/allocation.ok/overflow=false",
    blk.ok === true && blk.scope === "goal-independent" && blk.goalBudgetTokens === 512 && blk.allocation && blk.allocation.ok === true && blk.allocation.p0BudgetUntouched === true &&
    blk.capTokens === 200 && blk.tokens > 0 && blk.tokens <= 200 && blk.included === 3 && blk.overflow === false &&
    blk.text.includes("先读台账") && blk.text.includes("先给结论") && blk.text.includes("禁止在提交信息里写内部路径") && !blk.text.includes("普通项目记忆") && !blk.text.includes("plain-tool") && !blk.text.includes("全局铁律"),
    JSON.stringify({ tokens: blk.tokens, inc: blk.included, cap: blk.capTokens, alloc: blk.allocation && blk.allocation.ok }));
  const p0After = await mem.p0Check();
  check("独立槽不占/不挤 P0：p0Check 前后 p0Tokens/p0Budget/count 完全一致；recurrenceBlock.p0Tokens/p0Budget 与 p0Check 一致（含 P0 记录时仍不变）",
    p0Before.ok === true && p0Before.p0Tokens > 0 && p0After.p0Tokens === p0Before.p0Tokens && p0After.p0Budget === p0Before.p0Budget && p0After.count === p0Before.count &&
    blk.p0Tokens === p0After.p0Tokens && blk.p0Budget === p0After.p0Budget,
    JSON.stringify({ before: { t: p0Before.p0Tokens, b: p0Before.p0Budget, c: p0Before.count }, after: { t: p0After.p0Tokens, b: p0After.p0Budget, c: p0After.count }, blk: { t: blk.p0Tokens, b: blk.p0Budget } }));
  const blk2 = await mem.recurrenceBlock();
  const blk2000 = await mem.recurrenceBlock({ goalBudgetTokens: 2000 });
  const blk200 = await mem.recurrenceBlock({ goalBudgetTokens: 200 });
  check("每轮注入稳定幂等（两次 recurrenceBlock text/tokens 相同）；槽 2000/200 时防复犯块仍 ≤200 tokens（capTokens=200）",
    blk2.text === blk.text && blk2.tokens === blk.tokens && blk2000.capTokens === 200 && blk2000.tokens <= 200 && blk2000.goalBudgetTokens === 2000 && blk200.capTokens === 200 && blk200.tokens <= 200 && blk200.goalBudgetTokens === 200,
    JSON.stringify({ same: blk2.text === blk.text, t2000: blk2000.tokens, t200: blk200.tokens }));

  // 2.3 supersede / disabled 退出防复犯块
  const c1sup = await mem.applyCorrection({ text: "纠正：以后先读台账并核验来源再改文件（新版）", category: "correction", confirmedBy: "user:cli", supersedeId: c1.record.id });
  const blk3 = await mem.recurrenceBlock();
  await mem.setDisabled(c2.record.id, true);
  const blk4 = await mem.recurrenceBlock();
  check("覆盖/停用退出防复犯：supersede 后旧纠正文本不再出现、新纠正出现；禁用 preference 后不再出现（active 1 条 correction + 1 条 taboo）",
    c1sup.ok === true && c1sup.action === "superseded" && blk3.text.includes("核验来源再改文件（新版）") && !blk3.text.includes("应该先读台账再改文件") && !blk4.text.includes("以后先给结论") && blk4.text.includes("禁止在提交信息里写内部路径") && blk4.included === 2,
    JSON.stringify({ sup: c1sup.action, hasNew: blk3.text.includes("新版"), hasOld: blk3.text.includes("应该先读台账再改文件"), afterDisableIncluded: blk4.included }));

  // 2.4 goalBudgetTokens 配置归一（120→200、5000→2000、700→700）并影响槽但防复犯 cap 仍 200
  await mem.config({ apply: { goalBudgetTokens: 120 } });
  const stMin = await mem.stats();
  await mem.config({ apply: { goalBudgetTokens: 5000 } });
  const stMax = await mem.stats();
  await mem.config({ apply: { goalBudgetTokens: 700 } });
  const blk700 = await mem.recurrenceBlock();
  check("配置项 goalBudgetTokens：stats.params 归一 120→200、5000→2000；设 700 后 recurrenceBlock.goalBudgetTokens=700 且 capTokens 仍 200",
    Number(stMin.params.goalBudgetTokens) === 200 && Number(stMax.params.goalBudgetTokens) === 2000 && blk700.goalBudgetTokens === 700 && blk700.capTokens === 200 && blk700.tokens <= 200,
    JSON.stringify({ min: stMin.params.goalBudgetTokens, max: stMax.params.goalBudgetTokens, b700: blk700.goalBudgetTokens, cap: blk700.capTokens }));

  // 2.5 大量防复犯 → 省略与 overflow
  for (let i = 0; i < 25; i++) {
    await mem.applyCorrection({ text: `偏好第 ${i} 条：` + "防复犯预算省略测试详细文本".repeat(8), category: "preference", confirmedBy: "user:cli" });
  }
  const blkMany = await mem.recurrenceBlock();
  check("大量防复犯（27 条主动记录）→ recurrenceBlock tokens ≤200、overflow=true、omitted>0、included+omitted=total、明确省略行",
    blkMany.tokens <= 200 && blkMany.overflow === true && blkMany.omitted > 0 && blkMany.included >= 1 && blkMany.included + blkMany.omitted === blkMany.total && blkMany.text.includes("省略"),
    JSON.stringify({ tokens: blkMany.tokens, inc: blkMany.included, om: blkMany.omitted, total: blkMany.total, overflow: blkMany.overflow }));

  // 2.6 静态断言（local-memory 每轮 system 注入 / 预算配置 / skill 同步 / 协议文档）
  const lm = readFileSync(join(HERE, "..", "local-memory.ts"), "utf8");
  const eng = readFileSync(join(HERE, "..", "engine", "memory-engine.mjs"), "utf8");
  const skill = readFileSync(join(HERE, "..", "skills", "start-work-constraint", "SKILL.md"), "utf8");
  const docPath = join(repoRootOf(join(HERE, "..")), "docs", "reviews", "1.6.0-fixed-r2", "t306-correction-protocol.md");
  const docSrc = existsSync(docPath) ? readFileSync(docPath, "utf8") : "";
  check("静态：local-memory 在 P0 后以独立 marker [agent-memory-restraint] 注入 buildRestraintForCtx 防复犯块（索引存在只读索引；无索引有界回退 tail 300 + truncated→overflow + 写回索引）；goalBudgetTokens 入 OPTION_KEYS 归一 512/200–2000",
    lm.includes("[agent-memory-restraint]") && lm.includes("buildRestraintForCtx(ctx, sessionID, opts)") && lm.includes('applySystemBlock(event.system, "[agent-memory-restraint]"') &&
    lm.includes("meta:restraint:p:") && lm.includes("renderRecurrenceBlock(recs as never, { budgetTokens: goalBudgetTokens(opts || {}), maxTokens: 200 })") && lm.includes("buildRestraintForCtx,") &&
    lm.includes("rawById.has(projKey)") && lm.includes("const tail = ids.slice(-300)") && lm.includes("truncated = true") && lm.includes("const overflow = rb.overflow === true || truncated === true") && lm.includes("storageGets") &&
    lm.includes("goalBudgetTokens: num(src.goalBudgetTokens, 512, 200, 2000)") && lm.includes('"goalBudgetTokens"'),
    JSON.stringify({ marker: lm.includes("[agent-memory-restraint]"), build: lm.includes("buildRestraintForCtx(ctx, sessionID, opts)"), idx: lm.includes("meta:restraint:p:"), bounded: lm.includes("const tail = ids.slice(-300)") && lm.includes("truncated = true") }));
  check("静态：memory-engine 默认 goalBudgetTokens 512/OPTION_KEYS/归一 200–2000；restraintIndexKey/meta:restraint 索引/域过滤 scopeFilter/确认门禁 CHANNEL_REQUIRED+CONFIRM_INVALID；skill 与协议文档含六步与独立槽/索引条款",
    eng.includes("goalBudgetTokens: 512") && eng.includes("goalBudgetTokens: num(merged.goalBudgetTokens, DEFAULTS.goalBudgetTokens, 200, 2000)") && eng.includes('"goalBudgetTokens"') &&
    eng.includes("restraintIndexKey") && eng.includes("meta:restraint:") && eng.includes("CORRECTION_CHANNEL_REQUIRED") && eng.includes("CORRECTION_CONFIRM_INVALID") && eng.includes("scopeFilter") && eng.includes("const sameScope = (r) =>") &&
    ["停止动作", "盘点错误", "问哪块", "根因 + 方案", "确认后写", "每轮防复犯", "goalBudgetTokens", "≤200"].every((k) => skill.includes(k)) &&
    docSrc.includes("停止动作") && docSrc.includes("每轮防复犯") && docSrc.includes("goalBudgetTokens") && docSrc.includes("≤200") && docSrc.includes("CORRECTION_CHANNEL_REQUIRED") && docSrc.includes("meta:restraint:"),
    JSON.stringify({ engDefault: eng.includes("goalBudgetTokens: 512"), engIdx: eng.includes("restraintIndexKey"), skillKeys: ["停止动作", "每轮防复犯", "goalBudgetTokens"].every((k) => skill.includes(k)), docLen: docSrc.length }));
  // 2.7 省略行边界（P3-1）：小 cap 下省略行仍出现（退条腾位）
  const rbSmall = renderRecurrenceBlock(many, { budgetTokens: 200, maxTokens: 90 });
  check("P3-1 省略行边界：maxTokens=90 时省略行仍出现（退条腾位）、tokens ≤90、overflow/omitted>0、included+omitted=total",
    rbSmall.overflow === true && rbSmall.omitted > 0 && rbSmall.text.includes("省略") && rbSmall.tokens <= 90 && rbSmall.included + rbSmall.omitted === rbSmall.total,
    JSON.stringify({ tokens: rbSmall.tokens, inc: rbSmall.included, om: rbSmall.omitted, hasOmit: rbSmall.text.includes("省略") }));

  // 2.8 P2-2 多项目隔离 + 专用索引维护
  const dataDirB = join(tmp, "dataB"), projA = join(tmp, "projA"), projB = join(tmp, "projB");
  mkdirSync(dataDirB, { recursive: true }); mkdirSync(projA, { recursive: true }); mkdirSync(projB, { recursive: true });
  const mA = openMemory({ projectDir: projA, dataDir: dataDirB, detectRoot: false });
  const mB = openMemory({ projectDir: projB, dataDir: dataDirB, detectRoot: false });
  const aC = await mA.applyCorrection({ text: "纠正：A 项目防复犯规则 alpha", category: "correction", confirmedBy: "user:cli" });
  const bC = await mB.applyCorrection({ text: "禁忌：B 项目防复犯规则 beta", category: "taboo", confirmedBy: "user:cli" });
  mA.store.refresh(true); mB.store.refresh(true);
  const idxA = mA.store.map.get("meta:restraint:p:" + mA.pid);
  const idxB = mB.store.map.get("meta:restraint:p:" + mB.pid);
  const bA = await mA.recurrenceBlock(); const bB = await mB.recurrenceBlock();
  check("P2-2 防复犯块按实例域过滤 + 专用索引 meta:restraint:p:<pid> 维护：mA 含 alpha 不含 beta；mB 含 beta 不含 alpha；索引各含本域 id；scopeFilter.projectID=mA.pid",
    bA.text.includes("防复犯规则 alpha") && !bA.text.includes("防复犯规则 beta") && bB.text.includes("防复犯规则 beta") && !bB.text.includes("防复犯规则 alpha") &&
    Array.isArray(idxA) && idxA.includes(aC.id) && !idxA.includes(bC.id) && Array.isArray(idxB) && idxB.includes(bC.id) && !idxB.includes(aC.id) && bA.scopeFilter && bA.scopeFilter.projectID === mA.pid,
    JSON.stringify({ aHas: bA.text.includes("防复犯规则 alpha"), aHasB: bA.text.includes("防复犯规则 beta"), bHas: bB.text.includes("防复犯规则 beta"), bHasA: bB.text.includes("防复犯规则 alpha"), idxA, idxB }));

  // 2.9 P1-1/P2-1 插件运行时（buildRestraintForCtx）：索引路径有界；旧库一次性有界回退（tail 300 + truncated→overflow + 写回索引）；后续只读索引
  const pjBase = mkdtempSync(join(tmpdir(), "t306-restraint-"));
  try {
    const pjProj = join(pjBase, "proj"); mkdirSync(pjProj, { recursive: true });
    const pctx = { storage: { get: async (k) => mmap.get(k), set: async (k, v) => { mmap.set(k, v); return true; }, remove: async (k) => { mmap.delete(k); return true; } }, location: { directory: pjProj }, options: { isolate: true } };
    const ppid = pluginHooks.projectIDOf(pctx);
    const mkP = (id, category, text) => ({ id, kind: "note", layer: "H", priority: 3, scope: "project", projectID: ppid, occurrences: 1, ts: Date.now(), text, category, confirmedBy: "user:cli", tags: ["longterm", category, "h-profile"] });
    // A. 专用索引路径：350 条普通记录 + 防复犯在 recent 最前，只读索引（少量 sGet），仍注入 3 条
    var mmap = new Map();
    const rIds = ["mem:r-corr", "mem:r-taboo", "mem:r-pref"];
    mmap.set("mem:r-corr", mkP("mem:r-corr", "correction", "纠正：先读台账再改"));
    mmap.set("mem:r-taboo", mkP("mem:r-taboo", "taboo", "禁忌：不写内部路径"));
    mmap.set("mem:r-pref", mkP("mem:r-pref", "preference", "偏好：先给结论"));
    const recentIds = [...rIds];
    for (let i = 0; i < 350; i++) { const id = "mem:plain" + i; mmap.set(id, { id, kind: "note", priority: 4, scope: "project", projectID: ppid, ts: Date.now(), text: "普通记录" + i, layer: "M", tags: [] }); recentIds.push(id); }
    mmap.set("meta:recent:p:" + ppid, recentIds);
    mmap.set("meta:restraint:p:" + ppid, [...rIds]);
    const rbIdx = await pluginHooks.buildRestraintForCtx(pctx, "", { goalBudgetTokens: 512 });
    check("P1-1 插件运行时（专用索引）：项目含 350 条普通记录且防复犯置于 recent 最前（旧 slice(-300) 会丢），仍注入三条防复犯、source=index、≤200 tokens、storageGets≤8、recentRead=0",
      rbIdx.source === "index" && rbIdx.indexedRead === 3 && rbIdx.included === 3 && rbIdx.tokens <= 200 && rbIdx.storageGets <= 8 && rbIdx.recentRead === 0 && rbIdx.text.includes("先读台账") && rbIdx.text.includes("不写内部路径") && rbIdx.text.includes("先给结论"),
      JSON.stringify({ source: rbIdx.source, indexedRead: rbIdx.indexedRead, inc: rbIdx.included, tokens: rbIdx.tokens, gets: rbIdx.storageGets }));

    // B. 旧库回退（recent ≤300）：一次性读全窗口发现 3 条并写回索引；下一轮只读索引且仍注入
    var mmap = new Map();
    const lgRIds = ["mem:lg-corr", "mem:lg-taboo", "mem:lg-pref"];
    mmap.set("mem:lg-corr", mkP("mem:lg-corr", "correction", "纠正：旧库先读台账"));
    mmap.set("mem:lg-taboo", mkP("mem:lg-taboo", "taboo", "禁忌：旧库不写内部路径"));
    mmap.set("mem:lg-pref", mkP("mem:lg-pref", "preference", "偏好：旧库先给结论"));
    const lgRecent = [...lgRIds];
    for (let i = 0; i < 100; i++) { const id = "mem:lgplain" + i; mmap.set(id, { id, kind: "note", priority: 4, scope: "project", projectID: ppid, ts: Date.now(), text: "旧普通" + i, layer: "M", tags: [] }); lgRecent.push(id); }
    mmap.set("meta:recent:p:" + ppid, lgRecent);
    const rbLegacy = await pluginHooks.buildRestraintForCtx(pctx, "", { goalBudgetTokens: 512 });
    const lgIdx = mmap.get("meta:restraint:p:" + ppid);
    const rbLegacy2 = await pluginHooks.buildRestraintForCtx(pctx, "", { goalBudgetTokens: 512 });
    check("P2-1 旧库一次性有界回退（recent=103≤300）：source=recent、recentRead=103、truncated/overflow=false、注入 3 条、写回索引含 3 个 id；下一轮 source=index、storageGets≤6、仍注入 3 条",
      rbLegacy.source === "recent" && rbLegacy.recentRead === 103 && rbLegacy.truncated === false && rbLegacy.overflow === false && rbLegacy.included === 3 && Array.isArray(lgIdx) && lgIdx.length === 3 && lgRIds.every((x) => lgIdx.includes(x)) &&
      rbLegacy2.source === "index" && rbLegacy2.indexedRead === 3 && rbLegacy2.recentRead === 0 && rbLegacy2.storageGets <= 6 && rbLegacy2.included === 3,
      JSON.stringify({ s1: rbLegacy.source, r1: rbLegacy.recentRead, t1: rbLegacy.truncated, o1: rbLegacy.overflow, inc1: rbLegacy.included, idxLen: Array.isArray(lgIdx) ? lgIdx.length : -1, s2: rbLegacy2.source, g2: rbLegacy2.storageGets }));

    // C. P2-1 有界回退（recent >300 且无防复犯）与写回空索引：sGet 有界（≤310）、truncated→overflow、后续每轮仅 2 次索引键读取、不再扫 recent
    var mmap = new Map();
    const cRecent = [];
    for (let i = 0; i < 1000; i++) { const id = "mem:cplain" + i; mmap.set(id, { id, kind: "note", priority: 4, scope: "project", projectID: ppid, ts: Date.now(), text: "无防复犯普通" + i, layer: "M", tags: [] }); cRecent.push(id); }
    mmap.set("meta:recent:p:" + ppid, cRecent);
    const rbBounded1 = await pluginHooks.buildRestraintForCtx(pctx, "", { goalBudgetTokens: 512 });
    const cIdx = mmap.get("meta:restraint:p:" + ppid);
    const rbBounded2 = await pluginHooks.buildRestraintForCtx(pctx, "", { goalBudgetTokens: 512 });
    check("P2-1 无索引无防复犯项目：首次回退有界（recentRead=300、storageGets≤310、truncated=true、overflow=true、included=0）并写回空索引；次轮只读索引（source=none、recentRead=0、storageGets≤4、included=0），每轮开销有界不重复扫描",
      rbBounded1.source === "recent" && rbBounded1.recentRead === 300 && rbBounded1.storageGets <= 310 && rbBounded1.truncated === true && rbBounded1.overflow === true && rbBounded1.included === 0 && Array.isArray(cIdx) && cIdx.length === 0 &&
      rbBounded2.source === "none" && rbBounded2.recentRead === 0 && rbBounded2.storageGets <= 4 && rbBounded2.included === 0 && rbBounded2.text === "",
      JSON.stringify({ s1: rbBounded1.source, r1: rbBounded1.recentRead, g1: rbBounded1.storageGets, t1: rbBounded1.truncated, o1: rbBounded1.overflow, idxLen: Array.isArray(cIdx) ? cIdx.length : -1, s2: rbBounded2.source, r2: rbBounded2.recentRead, g2: rbBounded2.storageGets }));

    // D. 禁用/被替代排除（索引路径）
    var mmap = new Map();
    mmap.set("mem:d-corr", mkP("mem:d-corr", "correction", "纠正：先读台账再改"));
    mmap.set("mem:d-taboo", mkP("mem:d-taboo", "taboo", "禁忌：不写内部路径"));
    mmap.set("mem:d-pref", mkP("mem:d-pref", "preference", "偏好：先给结论"));
    mmap.set("mem:d-corr", { ...mmap.get("mem:d-corr"), disabled: true });
    mmap.set("mem:d-taboo", { ...mmap.get("mem:d-taboo"), supersededBy: "mem:x" });
    mmap.set("meta:restraint:p:" + ppid, ["mem:d-corr", "mem:d-taboo", "mem:d-pref"]);
    const rbDis = await pluginHooks.buildRestraintForCtx(pctx, "", { goalBudgetTokens: 512 });
    check("P1-1 插件运行时：禁用/被替代的防复犯记录不注入（仅剩 1 条偏好）", rbDis.included === 1 && rbDis.text.includes("先给结论") && !rbDis.text.includes("先读台账") && !rbDis.text.includes("不写内部路径"), JSON.stringify({ inc: rbDis.included }));
  } finally {
    try { rmSync(pjBase, { recursive: true, force: true }); } catch {}
  }

  // 2.10 P3-2 mergeRecords 后防复犯索引维护：新合并 id 入索引、被删来源 id 移出索引
  {
    const dirM = join(tmp, "dataM"), projM = join(tmp, "projM");
    mkdirSync(dirM, { recursive: true }); mkdirSync(projM, { recursive: true });
    const mM = openMemory({ projectDir: projM, dataDir: dirM, detectRoot: false });
    const mr1 = await mM.applyCorrection({ text: "纠正：合并索引测试第一条 alpha", category: "correction", confirmedBy: "user:cli" });
    const mr2 = await mM.applyCorrection({ text: "纠正：合并索引测试第二条 beta", category: "correction", confirmedBy: "user:cli" });
    mM.store.refresh(true);
    const idxBefore = mM.store.map.get("meta:restraint:p:" + mM.pid);
    const merged = await mM.mergeRecords([mr1.id, mr2.id]);
    mM.store.refresh(true);
    const idxAfter = mM.store.map.get("meta:restraint:p:" + mM.pid);
    const blkM = await mM.recurrenceBlock();
    check("P3-2 mergeRecords 后索引维护：合并前索引含两来源 id；合并后索引含 merged.id、不含被删来源 id；合并记录仍在防复犯块中",
      merged.ok === true && Array.isArray(idxBefore) && idxBefore.includes(mr1.id) && idxBefore.includes(mr2.id) && Array.isArray(idxAfter) && idxAfter.includes(merged.id) && !idxAfter.includes(mr1.id) && !idxAfter.includes(mr2.id) && blkM.text.includes("alpha") && blkM.text.includes("beta"),
      JSON.stringify({ before: idxBefore, after: idxAfter, mergedId: merged.id, ok: merged.ok }));
  }

  // 2.11 r4 P2-1 确认后写入走同签名合并 / mergeIntoId：目标记录补 confirmedBy（引擎生成 confirmedAt）、入索引、进防复犯块
  {
    const dirT = join(tmp, "dataT"), projT = join(tmp, "projT");
    mkdirSync(dirT, { recursive: true }); mkdirSync(projT, { recursive: true });
    const mT = openMemory({ projectDir: projT, dataDir: dirT, detectRoot: false });
    const tUnc = await mT.upsertLongTerm({ text: "禁忌：同签名确认测试", category: "taboo" });
    mT.store.refresh(true);
    const tBlk0 = await mT.recurrenceBlock();
    const tBefore = Date.now();
    const tSame = await mT.applyCorrection({ text: "禁忌：同签名确认测试", category: "taboo", confirmedBy: "user:cli", confirmedAt: "1999-01-01T00:00:00.000Z" });
    mT.store.refresh(true);
    const tIdx1 = mT.store.map.get("meta:restraint:p:" + mT.pid);
    const tBlk1 = await mT.recurrenceBlock();
    const tAt = Date.parse(tSame.record && tSame.record.confirmedAt);
    const pUnc = await mT.upsertLongTerm({ text: "偏好：mergeInto 确认测试", category: "preference" });
    const tMerge = await mT.applyCorrection({ text: "偏好：mergeInto 确认测试", category: "preference", confirmedBy: "user:gui", mergeIntoId: pUnc.id });
    mT.store.refresh(true);
    const tIdx2 = mT.store.map.get("meta:restraint:p:" + mT.pid);
    const tBlk2 = await mT.recurrenceBlock();
    check("r4 P2-1 同签名合并/mergeIntoId 确认元数据不丢：未确认 taboo 确认后 action=merged 复用同 id、confirmedBy=user:cli、confirmedAt 引擎生成（忽略 1999）、入索引并进防复犯块；未确认 preference + mergeIntoId 确认后 confirmedBy=user:gui、入索引并进块",
      tUnc.ok === true && tUnc.record.confirmedBy === undefined && tBlk0.included === 0 &&
      tSame.ok === true && tSame.action === "merged" && tSame.id === tUnc.id && tSame.record.confirmedBy === "user:cli" && !Number.isNaN(tAt) && tAt >= tBefore - 1000 && tAt <= Date.now() + 5000 &&
      Array.isArray(tIdx1) && tIdx1.includes(tUnc.id) && tBlk1.included === 1 && tBlk1.text.includes("同签名确认测试") &&
      pUnc.ok === true && pUnc.record.confirmedBy === undefined && tMerge.ok === true && tMerge.action === "merged" && tMerge.id === pUnc.id && tMerge.record.confirmedBy === "user:gui" &&
      Array.isArray(tIdx2) && tIdx2.includes(pUnc.id) && tBlk2.included === 2 && tBlk2.text.includes("mergeInto 确认测试"),
      JSON.stringify({ same: { ok: tSame.ok, action: tSame.action, sameId: tSame.id === tUnc.id, by: tSame.record && tSame.record.confirmedBy, atOk: tAt >= tBefore - 1000 }, blk1: tBlk1.included, merge: { ok: tMerge.ok, action: tMerge.action, sameId: tMerge.id === pUnc.id, by: tMerge.record && tMerge.record.confirmedBy }, blk2: tBlk2.included, idx1: tIdx1, idx2: tIdx2 }));
  }
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "\nT306 CORRECTION PROTOCOL OK" : "\nT306 CORRECTION PROTOCOL FAIL " + fail);
process.exitCode = fail ? 1 : 0;
