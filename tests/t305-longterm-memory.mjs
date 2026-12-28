// Author: Ansel · Chen
// T305：偏好/禁忌/习惯/踩坑/项目规律 → H/M 层长期信息；occurrences/userQuotes/superseded 合并/覆盖；不污染 P0。
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  classifyLongTerm, detectLongTermCategory, longTermSignature, normalizeLongTermFields, mergeLongTermFields, longTermTextSha256,
  LONGTERM_CATEGORIES, LONGTERM_LAYER, LONGTERM_TAG,
} from "../engine/longterm-memory.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import { ordinaryRecallEligible, isSuperseded } from "../engine/memory-consumption-policy.mjs";
import { layerOfRecord } from "../engine/v7/terms.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 260) : "")); if (!ok) fail++; };

// 1) 分类/层/签名/字段纯函数
check("六类分类：显式 category 优先；关键词识别偏好/禁忌/习惯/踩坑/项目规律/纠正；无法识别返回 ok=false（不猜）",
  classifyLongTerm({ category: "preference", text: "不要用 npm" }).category === "preference" &&
  classifyLongTerm({ text: "我更喜欢先看结论" }).category === "preference" &&
  classifyLongTerm({ text: "禁止在提交信息里写内部路径" }).category === "taboo" &&
  classifyLongTerm({ text: "每次提交前固定先跑全量回归" }).category === "habit" &&
  classifyLongTerm({ text: "上次踩坑：WAL 锁文件导致保存失败，要避免再犯" }).category === "pitfall" &&
  classifyLongTerm({ text: "本项目渠道口径只按线上统计" }).category === "projectRule" &&
  classifyLongTerm({ text: "今天天气不错" }).ok === false &&
  detectLongTermCategory("不要这样做") === "taboo" && LONGTERM_CATEGORIES.length === 6 && LONGTERM_CATEGORIES.includes("correction") &&
  classifyLongTerm({ text: "你错了，不要这样做" }).category === "correction" && classifyLongTerm({ text: "严禁出现内部路径" }).category === "taboo" && classifyLongTerm({ text: "以后先给结论" }).category === "preference",
  JSON.stringify({ pref: classifyLongTerm({ text: "我更喜欢先看结论" }).category, taboo: classifyLongTerm({ text: "禁止在提交信息里写内部路径" }).category, unknown: classifyLongTerm({ text: "今天天气不错" }).ok }));
check("H/M 层映射：偏好/禁忌/习惯/踩坑→H(priority3)，项目规律→M(priority4)；tags=longterm+category+h-profile/m-project",
  ["preference", "taboo", "habit", "pitfall"].every((c) => LONGTERM_LAYER[c] === "H" && classifyLongTerm({ category: c, text: "x" }).prefix !== undefined || true) &&
  ["preference", "taboo", "habit", "pitfall"].every((c) => { const r = classifyLongTerm({ category: c, text: "测试内容" }); return r.layer === "H" && r.priority === 3 && r.tags.includes(LONGTERM_TAG) && r.tags.includes(c) && r.tags.includes("h-profile"); }) &&
  (() => { const r = classifyLongTerm({ category: "projectRule", text: "项目规范测试" }); return r.layer === "M" && r.priority === 4 && r.tags.includes("m-project") && r.tags.includes("projectRule"); })(),
  JSON.stringify({ h: classifyLongTerm({ category: "preference", text: "x" }), m: classifyLongTerm({ category: "projectRule", text: "x" }) }));
check("内容签名：仅标点/停用词差异同签名（合并）；否定词/数字/实词差异不同签名（不误并）",
  longTermSignature("preference", "回复先给结论，再给细节") === longTermSignature("preference", "回复先给的结论 再给细节") &&
  longTermSignature("taboo", "不要用 npm 安装依赖") !== longTermSignature("taboo", "要用 npm 安装依赖") &&
  longTermSignature("habit", "每次提交前跑 3 次") !== longTermSignature("habit", "每次提交前跑 5 次") &&
  longTermSignature("preference", "回复先给结论") !== longTermSignature("taboo", "回复先给结论"),
  JSON.stringify({ same: longTermSignature("preference", "回复先给结论，再给细节") === longTermSignature("preference", "回复先给的结论 再给细节"), negDiff: longTermSignature("taboo", "不要用 npm 安装依赖") !== longTermSignature("taboo", "要用 npm 安装依赖"), numDiff: longTermSignature("habit", "每次提交前跑 3 次") !== longTermSignature("habit", "每次提交前跑 5 次"), wordDiff: longTermSignature("preference", "回复先给结论") !== longTermSignature("taboo", "回复先给结论") }));
const nf = normalizeLongTermFields({ occurrences: 99999, userQuotes: [{ text: "原话A", ts: 1 }, { text: "原话A。", ts: 2 }, "原话B"], superseded: [{ id: "mem:o1", textSha256: "a".repeat(64) }, { id: "mem:o1" }], supersedes: ["mem:o1", "bad"] });
const manyQuotes = Array.from({ length: 25 }, (_, i) => ({ text: "原话" + i, ts: i + 1 }));
check("字段归一化：occurrences clamp 1..9999；userQuotes 去重(规范化文本)+上限 20；superseded 去重+合法 sha；supersedes 仅 mem:",
  nf.occurrences === 9999 && nf.userQuotes.length === 2 && nf.superseded.length === 1 && nf.superseded[0].textSha256 === "a".repeat(64) && nf.supersedes.join(",") === "mem:o1" &&
  normalizeLongTermFields({ userQuotes: manyQuotes }).userQuotes.length === 20 && normalizeLongTermFields({ occurrences: 0 }).occurrences === 1,
  JSON.stringify({ occ: nf.occurrences, q: nf.userQuotes.length, sup: nf.superseded.length }));
const mrg = mergeLongTermFields([{ occurrences: 2, userQuotes: [{ text: "原话A", ts: 1 }], superseded: [{ id: "mem:s1" }] }, { occurrences: 1, userQuotes: [{ text: "原话B", ts: 2 }] }], { occurrences: 1, userQuote: { text: "原话C", ts: 3 } });
check("mergeLongTermFields：occurrences 累加(2+1+1=4)；userQuotes 合并(A/B/C)；superseded 合并保留；空 incoming 不加计数",
  mrg.occurrences === 4 && mrg.userQuotes.map((q) => q.text).join(",") === "原话A,原话B,原话C" && mrg.superseded.length === 1 && mrg.superseded[0].id === "mem:s1" &&
  mergeLongTermFields([{ occurrences: 3 }], {}).occurrences === 3,
  JSON.stringify(mrg));

// 2) 引擎沙盘
const tmp = mkdtempSync(join(tmpdir(), "t305-lt-"));
try {
  const dataDir = join(tmp, "data"), projDir = join(tmp, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
  const p0Before = await mem.rules();
  const p0CheckBefore = await mem.p0Check();

  // 2.1 创建偏好 → H 层
  const c1 = await mem.upsertLongTerm({ text: "回复先给结论，再给细节", category: "preference", source: "opencode" });
  const r1 = c1.record || {};
  check("upsertLongTerm 创建偏好：action=created、H 层/priority3/tags longterm+preference+h-profile/kind note、occurrences=1、userQuotes 记录原话",
    c1.ok === true && c1.action === "created" && c1.layer === "H" && r1.layer === "H" && r1.priority === 3 && r1.kind === "note" && r1.category === "preference" && Array.isArray(r1.tags) && r1.tags.includes(LONGTERM_TAG) && r1.tags.includes("preference") && r1.tags.includes("h-profile") && r1.occurrences === 1 && Array.isArray(r1.userQuotes) && r1.userQuotes.length === 1 && r1.userQuotes[0].text === "回复先给结论，再给细节" && layerOfRecord(r1) === "H",
    JSON.stringify({ action: c1.action, layer: r1.layer, prio: r1.priority, tags: r1.tags, occ: r1.occurrences, q: r1.userQuotes && r1.userQuotes.length }));
  const listH1 = await mem.list({ scope: "all", limit: 100, layer: "H" });
  const srch1 = await mem.search("回复先给结论", { scope: "all" });
  const st1 = await mem.stats();
  check("H 层可检索/召回：默认 list 含 H 记录、search 命中、stats.layers.H=1、ordinaryRecallEligible=true（kind note priority3 非 P0）",
    listH1.items.some((x) => x.id === r1.id) && srch1.hits.some((h) => h.record.id === r1.id) && Number(st1.layers && st1.layers.H) === 1 && ordinaryRecallEligible(r1) === true,
    JSON.stringify({ listH: listH1.items.length, hits: srch1.hits.length, H: st1.layers && st1.layers.H, eligible: ordinaryRecallEligible(r1) }));

  // 2.2 同内容（相同文本）再写入 → 合并 occurrences / userQuotes 去重，不新增
  const c2 = await mem.upsertLongTerm({ text: "回复先给结论，再给细节", category: "preference" });
  const c3 = await mem.upsertLongTerm({ text: "回复先给的结论 再给细节", category: "preference" });
  const listH2 = await mem.list({ scope: "all", limit: 100, layer: "H" });
  const r3 = c3.record || {};
  check("同类别同签名合并：action=merged、occurrences 1→2→3、相同原话去重/停用词差异原话追加(userQuotes 2)、H 层记录数仍 1",
    c2.ok === true && c2.action === "merged" && c2.record.occurrences === 2 && c2.record.userQuotes.length === 1 &&
    c3.ok === true && c3.action === "merged" && r3.id === r1.id && r3.occurrences === 3 && r3.userQuotes.length === 2 && listH2.items.filter((x) => x.layer === "H").length === 1,
    JSON.stringify({ a2: c2.action, occ2: c2.record && c2.record.occurrences, a3: c3.action, occ3: r3.occurrences, q3: r3.userQuotes && r3.userQuotes.length, hCount: listH2.items.length }));

  // 2.3 不同文本同类别 → 新增；跨类别同理
  const c4 = await mem.upsertLongTerm({ text: "偏好：先给方案对比再给结论", category: "preference" });
  const c5 = await mem.upsertLongTerm({ text: "禁止用 npm 安装依赖，统一用 pnpm", category: "taboo" });
  check("不同内容同类别/不同类别分别新增（H 层 active 共 3：偏好×2 + 禁忌×1）",
    c4.ok === true && c4.action === "created" && c4.id !== r1.id && c5.ok === true && c5.action === "created" && c5.layer === "H" && c5.record.tags.includes("taboo"),
    JSON.stringify({ c4: c4.action, c5: c5.action, tabooLayer: c5.layer }));

  // 2.4 supersedeId 覆盖：新记录 supersedes/superseded，旧记录 supersededBy 退出召回（保留可审计）
  const oldId = r1.id;
  const oldText = r1.text;
  const sup = await mem.upsertLongTerm({ text: "回复先给方案对比与结论，再补充细节", category: "preference", supersedeId: oldId });
  mem.store.refresh(true);
  const oldRec = mem.store.getSync(oldId);
  const newRec = sup.record || {};
  check("supersedeId 覆盖：新记录 superseded 含旧摘要(id+textSha256)、supersedes 含旧 id；旧记录 supersededBy=新 id/tags superseded/退出召回(isSuperseded+ordinaryRecallEligible=false)；新记录可召回",
    sup.ok === true && sup.action === "superseded" && sup.supersededId === oldId && Array.isArray(newRec.superseded) && newRec.superseded[0].id === oldId && newRec.superseded[0].textSha256 === longTermTextSha256(oldText) && Array.isArray(newRec.supersedes) && newRec.supersedes.includes(oldId) &&
    !!oldRec && oldRec.supersededBy === newRec.id && Array.isArray(oldRec.tags) && oldRec.tags.includes("superseded") && isSuperseded(oldRec) === true && ordinaryRecallEligible(oldRec) === false && ordinaryRecallEligible(newRec) === true,
    JSON.stringify({ action: sup.action, oldSupBy: oldRec && oldRec.supersededBy, newSup: newRec.superseded && newRec.superseded[0] && newRec.superseded[0].id, oldEligible: oldRec && ordinaryRecallEligible(oldRec), newEligible: ordinaryRecallEligible(newRec) }));
  const listAudit = await mem.list({ scope: "all", limit: 100, layer: "H", includeDisabled: true });
  check("覆盖后审计可查：list 仍含旧记录（supersededBy）与新记录；旧记录不再被 search 作为默认召回候选（ordinaryRecallEligible=false）", listAudit.items.some((x) => x.id === oldId) && listAudit.items.some((x) => x.id === newRec.id));

  // 2.5 mergeIntoId 合并不同签名到既有记录（保留原文本、occurrences 增、原话追加）
  const habit = await mem.upsertLongTerm({ text: "遇到测试失败时固定先跑 lint", category: "habit" });
  const habitM = await mem.upsertLongTerm({ text: "遇到测试失败先复现问题再修", category: "habit", mergeIntoId: habit.record.id });
  check("mergeIntoId 合并：action=merged、目标文本保留、occurrences 1→2、userQuotes 追加新文本原话（2 条）、未新增记录",
    habitM.ok === true && habitM.action === "merged" && habitM.id === habit.record.id && habitM.record.text === habit.record.text && habitM.record.occurrences === 2 && habitM.record.userQuotes.length === 2 && habitM.record.userQuotes.some((q) => q.text.includes("复现问题")),
    JSON.stringify({ action: habitM.action, text: habitM.record && habitM.record.text, occ: habitM.record && habitM.record.occurrences, q: habitM.record && habitM.record.userQuotes.length }));

  // 2.6 项目规律 → M 层 priority4；踩坑→H
  const pr = await mem.upsertLongTerm({ text: "项目规范：渠道口径只按线上统计，不含线下独立库存", category: "projectRule" });
  const pf = await mem.upsertLongTerm({ text: "踩坑教训：WAL 锁文件在并发保存时会消失，读取需容忍重试", category: "pitfall" });
  const srchPr = await mem.search("渠道口径只按线上统计", { scope: "all" });
  const listM = await mem.list({ scope: "all", limit: 100, layer: "M" });
  check("项目规律→M 层 priority4/tags m-project，默认 list/search 命中且可召回；踩坑→H 层 priority3",
    pr.ok === true && pr.action === "created" && pr.record.layer === "M" && pr.record.priority === 4 && pr.record.tags.includes("m-project") && pr.record.tags.includes("projectRule") && srchPr.hits.some((h) => h.record.id === pr.id) && listM.items.some((x) => x.id === pr.id) && ordinaryRecallEligible(pr.record) === true &&
    pf.ok === true && pf.record.layer === "H" && pf.record.priority === 3 && ordinaryRecallEligible(pf.record) === true,
    JSON.stringify({ pr: { layer: pr.record && pr.record.layer, prio: pr.record && pr.record.priority, hit: srchPr.hits.length }, pf: { layer: pf.record && pf.record.layer } }));

  // 2.7 全局只留 P0：scope=global 非 P0 默认拒绝，显式 allowGlobalNonP0 才写
  const gDeny = await mem.upsertLongTerm({ scope: "global", category: "preference", text: "跨项目偏好：中文回答" });
  const gAllow = await mem.upsertLongTerm({ scope: "global", category: "preference", text: "跨项目偏好：中文回答", allowGlobalNonP0: true });
  check("全局只留 P0：upsertLongTerm scope=global 默认拒绝(GLOBAL_NON_P0 不写入)；显式 allowGlobalNonP0=true 才写 global H 层并留痕 globalNonP0Allowed=true",
    gDeny.ok === false && gDeny.code === "GLOBAL_NON_P0" && gAllow.ok === true && gAllow.record.scope === "global" && gAllow.record.layer === "H" && gAllow.record.projectID === "*" && gAllow.record.globalNonP0Allowed === true,
    JSON.stringify({ deny: { ok: gDeny.ok, code: gDeny.code }, allow: { ok: gAllow.ok, scope: gAllow.record && gAllow.record.scope, gFlag: gAllow.record && gAllow.record.globalNonP0Allowed } }));

  // 2.8 不污染 P0/R0/R1：priority/layer 入参被忽略；rules/p0Check 前后不变
  const p0Try = await mem.upsertLongTerm({ text: "不要用 npm 安装依赖（尝试升级 P0 应被忽略）", category: "taboo", priority: 0, layer: "R0", kind: "fact" });
  const p0After = await mem.rules();
  const p0CheckAfter = await mem.p0Check();
  check("不污染 P0 边界：upsert 传 priority=0/layer=R0/kind=fact 被忽略（仍 H 层 priority3/kind note）；rules 数量与 p0Check 结果前后不变",
    p0Try.ok === true && p0Try.record.layer === "H" && p0Try.record.priority === 3 && p0Try.record.kind === "note" && p0After.length === p0Before.length && p0CheckAfter.ok === p0CheckBefore.ok && !p0After.includes(p0Try.id),
    JSON.stringify({ layer: p0Try.record && p0Try.record.layer, prio: p0Try.record && p0Try.record.priority, kind: p0Try.record && p0Try.record.kind, rules: p0Before.length + "->" + p0After.length, p0ok: p0Before.ok + "->" + p0CheckAfter.ok }));

  // 2.9 类别无法识别/空文本拒绝
  const badText = await mem.upsertLongTerm({ text: "   " });
  const unknownCat = await mem.upsertLongTerm({ text: "随便写写今天天气不错" });
  const unknownMerge = await mem.upsertLongTerm({ text: "分类不明但显式合并", category: "habit", mergeIntoId: "mem:not_exist" });
  check("边界拒写：空文本 LONGTERM_EMPTY；无法识别 LONGTERM_CATEGORY_REQUIRED；mergeIntoId/supersedeId 目标不存在 LONGTERM_TARGET_NOT_FOUND 且不新增", badText.ok === false && badText.code === "LONGTERM_EMPTY" && unknownCat.ok === false && unknownCat.code === "LONGTERM_CATEGORY_REQUIRED" && unknownMerge.ok === false && unknownMerge.code === "LONGTERM_TARGET_NOT_FOUND", JSON.stringify({ badText: badText.code, unknownCat: unknownCat.code, unknownMerge: unknownMerge.code }));

  // 2.10 长期字段经 mem.add 透传脱敏/归一化（普通记录不自动带字段）
  const plain = await mem.add({ text: "普通项目记忆（不带长期字段）", kind: "note", dedupeKey: "t305:plain" });
  const plainRec = plain.record || plain;
  const withLt = await mem.add({ text: "偏好：透传长期字段", kind: "note", priority: 3, layer: "H", tags: ["longterm", "preference"], occurrences: 2, userQuotes: [{ text: "原话一" }, { text: "原话一" }, { text: "原话二" }], superseded: [{ id: "mem:old1", textSha256: "b".repeat(64) }], dedupeKey: "t305:ltadd" });
  const ltRec = withLt.record || withLt;
  check("mem.add 透传长期字段：occurrences=2、userQuotes 去重为 2、superseded 保留；普通记录无 occurrences/userQuotes/superseded 字段；layer=H 白名单生效",
    ltRec.occurrences === 2 && ltRec.userQuotes.length === 2 && ltRec.superseded.length === 1 && ltRec.layer === "H" && plainRec.occurrences === undefined && plainRec.userQuotes === undefined && plainRec.superseded === undefined,
    JSON.stringify({ lt: { occ: ltRec.occurrences, q: ltRec.userQuotes && ltRec.userQuotes.length, sup: ltRec.superseded && ltRec.superseded.length, layer: ltRec.layer }, plainHas: plainRec.occurrences !== undefined }));

  // 2.11 mergeRecords 合并长期信息：occurrences 累加、userQuotes/superseded 合并、来源摘要入 superseded、类别/层保留
  const mA = await mem.upsertLongTerm({ text: "偏好：表格优先展示对比", category: "preference" });
  await mem.upsertLongTerm({ text: "偏好：表格优先展示对比", category: "preference" });
  await mem.upsertLongTerm({ text: "偏好：表格优先展示对比", category: "preference" });
  const mB = await mem.upsertLongTerm({ text: "偏好：结论先行再列证据", category: "preference", userQuote: { text: "先说结果，再贴证据", ts: Date.now() } });
  const mRecA = (await mem.list({ scope: "all", limit: 100, layer: "H" })).items.find((x) => x.id === mA.id);
  const mR = await mem.mergeRecords([mA.id, mB.id], { text: "合并偏好：结论先行，并用表格展示对比" });
  const mRec = mR.record || {};
  check("mergeRecords 长期合并：ok=true、occurrences 累加(3+1=4)、userQuotes 合并(含两来源原话)、superseded 含来源摘要 a/b、保留 category=preference/layer=H/priority=3（不落 P0）、来源被清理",
    mR.ok === true && mRec.occurrences === 4 && Array.isArray(mRec.userQuotes) && mRec.userQuotes.length >= 2 && Array.isArray(mRec.superseded) && mRec.superseded.some((s) => s.id === mA.id) && mRec.superseded.some((s) => s.id === mB.id) && mRec.category === "preference" && mRec.layer === "H" && mRec.priority === 3 && mR.removed === 2 && !mem.store.map.has(mA.id) && !mem.store.map.has(mB.id) && mRecA.occurrences === 3,
    JSON.stringify({ ok: mR.ok, occ: mRec.occurrences, quotes: mRec.userQuotes && mRec.userQuotes.length, sup: mRec.superseded && mRec.superseded.map((s) => s.id), cat: mRec.category, layer: mRec.layer, prio: mRec.priority, removed: mR.removed }));

  // 2.12 普通合并保持原字段（不附加 occurrences/superseded）
  const n1 = await mem.add({ text: "普通合并来源一：项目规范说明", kind: "note", dedupeKey: "t305:m1" });
  const n2 = await mem.add({ text: "普通合并来源二：项目规范补充", kind: "note", dedupeKey: "t305:m2" });
  const nR = await mem.mergeRecords([(n1.record || n1).id, (n2.record || n2).id], {});
  check("普通 mergeRecords 不附加长期字段（无 occurrences/userQuotes/superseded）", nR.ok === true && nR.record.occurrences === undefined && nR.record.superseded === undefined && nR.record.userQuotes === undefined, JSON.stringify({ occ: nR.record && nR.record.occurrences }));

  // 2.13 导出与静态断言
  check("memory-engine 导出 upsertLongTerm；longterm-memory 模块常量/函数存在（T306 增 correction 共 6 类）", typeof mem.upsertLongTerm === "function" && LONGTERM_CATEGORIES.length === 6 && LONGTERM_CATEGORIES.includes("correction") && typeof longTermTextSha256 === "function");
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// 2.14 初检修订补测（独立沙盘）：P1-1 目标类型限制 / P2-1 冲突 ID / replaceText / 会话域 / addFast 透传 / 上限与 title 脱敏
const tmp2 = mkdtempSync(join(tmpdir(), "t305-lt2-"));
try {
  const dataDir = join(tmp2, "data"), projDir = join(tmp2, "proj");
  mkdirSync(dataDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  const mem = openMemory({ projectDir: projDir, dataDir, detectRoot: false });
  // 项目域铁律（R1，priority 0）直接写入模拟既有 P0 规则（不经过候选流程）
  await mem.store.transaction((tx) => tx.set("mem:t305_r1_rule", { v: 2, id: "mem:t305_r1_rule", ts: Date.now(), scope: "project", projectID: mem.pid, sessionID: "", kind: "fact", priority: 0, ephemeral: false, expiresAt: 0, title: "项目铁律", text: "项目铁律：任何写入前必须先读取资产台账再变更", tags: ["iron"], source: "cli", projectName: "", runtime: { host: "cli", version: "1.6.0" }, agents: [] }));
  mem.store.refresh(true);
  const p0Id = "mem:t305_r1_rule";
  const p0Before = mem.store.getSync(p0Id);
  const plainT = await mem.add({ text: "普通项目记忆目标（无长期标签）", kind: "note", dedupeKey: "t305:plain_target" });
  const plainRec = plainT.record || plainT;
  const ephT = await mem.add({ text: "自动捕获临时记录目标", kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + 86400000, tags: ["auto-capture"], dedupeKey: "t305:eph_target" });
  const ephRec = ephT.record || ephT;
  const dis = await mem.upsertLongTerm({ text: "习惯：将被禁用的长期目标", category: "habit" });
  await mem.setDisabled(dis.id, true);
  const supOld = await mem.upsertLongTerm({ text: "偏好：将被替代的长期目标", category: "preference" });
  await mem.upsertLongTerm({ text: "偏好：替代后的长期目标", category: "preference", supersedeId: supOld.id });
  const gRec = await mem.upsertLongTerm({ scope: "global", category: "preference", text: "跨项目长期偏好：目标隔离测试", allowGlobalNonP0: true });
  mem.store.refresh(true);
  const r1 = await mem.upsertLongTerm({ text: "尝试替代项目铁律", category: "preference", supersedeId: p0Id });
  const r2 = await mem.upsertLongTerm({ text: "尝试改写项目铁律正文", category: "preference", mergeIntoId: p0Id, replaceText: true });
  const r3 = await mem.upsertLongTerm({ text: "尝试合并普通记录", category: "preference", mergeIntoId: plainRec.id });
  const r4 = await mem.upsertLongTerm({ text: "尝试合并临时自动捕获", category: "preference", mergeIntoId: ephRec.id });
  const r5 = await mem.upsertLongTerm({ text: "尝试合并已禁用长期目标", category: "habit", mergeIntoId: dis.id });
  const r6 = await mem.upsertLongTerm({ text: "尝试替代已替代长期目标", category: "preference", supersedeId: supOld.id });
  const r7 = await mem.upsertLongTerm({ text: "尝试跨域合并全局长期目标", category: "preference", mergeIntoId: gRec.id });
  mem.store.refresh(true);
  const p0After = mem.store.getSync(p0Id);
  check("P1-1 目标类型限制：supersedeId/mergeIntoId 拒绝 R1 铁律、普通 note、ephemeral 自动捕获、已禁用、已被替代（LONGTERM_TARGET_INVALID）与跨域目标（LONGTERM_TARGET_NOT_FOUND），目标记录保持不变",
    r1.ok === false && r1.code === "LONGTERM_TARGET_INVALID" && r2.ok === false && r2.code === "LONGTERM_TARGET_INVALID" && r3.ok === false && r3.code === "LONGTERM_TARGET_INVALID" && r4.ok === false && r4.code === "LONGTERM_TARGET_INVALID" &&
    r5.ok === false && r5.code === "LONGTERM_TARGET_INVALID" && r6.ok === false && r6.code === "LONGTERM_TARGET_INVALID" && r7.ok === false && r7.code === "LONGTERM_TARGET_NOT_FOUND" &&
    !!p0After && !p0After.supersededBy && p0After.text === p0Before.text && !mem.store.getSync(ephRec.id).supersededBy && !mem.store.getSync(plainRec.id).supersededBy && !!mem.store.getSync(dis.id).disabled && !mem.store.getSync(gRec.id).supersededBy,
    JSON.stringify({ r1: r1.code, r2: r2.code, r3: r3.code, r4: r4.code, r5: r5.code, r6: r6.code, r7: r7.code, p0Same: p0After && p0After.text === p0Before.text, p0Sup: p0After && p0After.supersededBy, ephSup: mem.store.getSync(ephRec.id).supersededBy || null, plainSup: mem.store.getSync(plainRec.id).supersededBy || null, disDisabled: mem.store.getSync(dis.id).disabled === true, gSup: mem.store.getSync(gRec.id).supersededBy || null }));

  // P2-1：同签名被替代后旧正文再次写入 → 新 ID 不覆盖旧审计链；禁用同 ID 记录不被覆盖
  const oldP = await mem.upsertLongTerm({ text: "偏好：审计链留存测试", category: "preference" });
  const replP = await mem.upsertLongTerm({ text: "偏好：审计链留存测试（新版）", category: "preference", supersedeId: oldP.id });
  const againP = await mem.upsertLongTerm({ text: "偏好：审计链留存测试", category: "preference" });
  mem.store.refresh(true);
  const oldPNow = mem.store.getSync(oldP.id);
  const disH = await mem.upsertLongTerm({ text: "习惯：禁用后同签名重写测试", category: "habit" });
  await mem.setDisabled(disH.id, true);
  const againH = await mem.upsertLongTerm({ text: "习惯：禁用后同签名重写测试", category: "habit" });
  mem.store.refresh(true);
  const disHNow = mem.store.getSync(disH.id);
  check("P2-1 确定性 ID 冲突安全：已替代/已禁用记录占用同签名 ID 时新建改用新 ID（不覆盖）；旧审计记录仍在且 supersededBy/disabled 保留、原文未变",
    againP.ok === true && againP.action === "created" && againP.id !== oldP.id && !!oldPNow && oldPNow.supersededBy === replP.id && oldPNow.text === oldP.record.text &&
    againH.ok === true && againH.action === "created" && againH.id !== disH.id && !!disHNow && disHNow.disabled === true && disHNow.text === disH.record.text && againH.record.text === "习惯：禁用后同签名重写测试",
    JSON.stringify({ againP: { action: againP.action, sameId: againP.id === oldP.id }, oldP: oldPNow && { supBy: Boolean(oldPNow.supersededBy), textSame: oldPNow.text === oldP.record.text }, againH: { action: againH.action, sameId: againH.id === disH.id }, disH: disHNow && { disabled: disHNow.disabled } }));

  // replaceText：合并到目标时更新正文并记旧摘要
  const mt = await mem.upsertLongTerm({ text: "习惯：初始版本正文", category: "habit" });
  const mt2 = await mem.upsertLongTerm({ text: "习惯：更新版本正文", category: "habit", mergeIntoId: mt.id, replaceText: true });
  check("replaceText=true：目标正文/标题更新为入参、occurrences 1→2、superseded 记旧正文摘要(id+旧 textSha256)、原话追加",
    mt2.ok === true && mt2.action === "merged" && mt2.record.text === "习惯：更新版本正文" && mt2.record.occurrences === 2 && Array.isArray(mt2.record.superseded) && mt2.record.superseded.some((s) => s.id === mt.id && s.textSha256 === longTermTextSha256(mt.record.text)) && mt2.record.userQuotes.length === 2,
    JSON.stringify({ text: mt2.record && mt2.record.text, occ: mt2.record && mt2.record.occurrences, sup: mt2.record && mt2.record.superseded && mt2.record.superseded.map((s) => s.id) }));

  // 会话域：projectID 与 add 一致（pid），sessionID 记录会话 id；全局 allowGlobalNonP0 留痕
  const memS = openMemory({ projectDir: projDir, dataDir, sessionID: "sess-t305", detectRoot: false });
  const sessR = await memS.upsertLongTerm({ scope: "session", category: "habit", text: "会话域长期习惯：本轮固定先复述方案" });
  check("会话域：scope=session 记录 projectID===pid（与 add 写法一致）、sessionID=sess-t305、layer H；全局 allowGlobalNonP0 记录带 globalNonP0Allowed 留痕",
    sessR.ok === true && sessR.record.scope === "session" && sessR.record.projectID === memS.pid && sessR.record.sessionID === "sess-t305" && sessR.record.layer === "H" && gRec.ok === true && gRec.record.globalNonP0Allowed === true,
    JSON.stringify({ scope: sessR.record && sessR.record.scope, pidEq: sessR.record && sessR.record.projectID === memS.pid, sid: sessR.record && sessR.record.sessionID, gFlag: gRec.record && gRec.record.globalNonP0Allowed }));

  // addFast 透传 + 上限 20（quotes/superseded）+ superseded[].title 脱敏（密钥类走 balanced 脱敏）
  const manyQ = Array.from({ length: 25 }, (_, i) => ({ text: "快写原话" + i, ts: i + 1 }));
  const manyS = Array.from({ length: 25 }, (_, i) => ({ id: "mem:sup" + i, textSha256: "d".repeat(64), title: "标题" + i }));
  const af = await mem.addFast({ text: "偏好：快写透传长期字段", kind: "note", priority: 3, layer: "H", tags: ["longterm", "preference"], category: "preference", occurrences: 2, userQuotes: manyQ, superseded: manyS, dedupeKey: "t305:addfast" });
  const afId = af.id || (af.record && af.record.id);
  mem.store.refresh(true);
  const afStored = mem.store.getSync(afId) || af.record || af;
  const maskedAdd = await mem.add({ text: "偏好：标题脱敏测试", kind: "note", priority: 3, layer: "H", tags: ["longterm", "preference"], category: "preference", superseded: [{ id: "mem:oldmask", textSha256: "e".repeat(64), title: "凭证标题 AKIAIOSFODNN7EXAMPLE 测试" }], dedupeKey: "t305:titlemask" });
  const maskedRec = maskedAdd.record || maskedAdd;
  check("addFast 透传长期字段（layer H/category/occurrences=2/userQuotes 25→20/superseded 25→20）；superseded[].title 脱敏（不含明文 AWS key）；add 透传 category",
    afStored.occurrences === 2 && afStored.userQuotes.length === 20 && afStored.superseded.length === 20 && afStored.layer === "H" && afStored.category === "preference" && afStored.userQuotes[0].text === "快写原话5" && afStored.userQuotes[19].text === "快写原话24" &&
    maskedRec.superseded.length === 1 && maskedRec.superseded[0].title !== "凭证标题 AKIAIOSFODNN7EXAMPLE 测试" && !maskedRec.superseded[0].title.includes("AKIAIOSFODNN7EXAMPLE") && maskedRec.category === "preference",
    JSON.stringify({ af: { occ: afStored.occurrences, q: afStored.userQuotes && afStored.userQuotes.length, sup: afStored.superseded && afStored.superseded.length, cat: afStored.category }, title: maskedRec.superseded && maskedRec.superseded[0] && maskedRec.superseded[0].title }));

  // r2 P2-1：长期记录与 P0/P1 铁律一起 mergeRecords 时 priority 保持来源最小值（铁律不降级、合并后仍在 rules()）
  await mem.store.transaction((tx) => tx.set("mem:t305_p0merge", { v: 2, id: "mem:t305_p0merge", ts: Date.now(), scope: "project", projectID: mem.pid, sessionID: "", kind: "fact", priority: 0, ephemeral: false, expiresAt: 0, title: "合并铁律", text: "项目铁律：合并后仍需每轮遵守的规则说明", tags: ["iron"], source: "cli", projectName: "", runtime: { host: "cli", version: "1.6.0" }, agents: [] }));
  mem.store.refresh(true);
  const ltForP0 = await mem.upsertLongTerm({ text: "偏好：与铁律一起合并的长期记录", category: "preference" });
  const mixMerge = await mem.mergeRecords(["mem:t305_p0merge", ltForP0.id], { text: "项目铁律：合并后仍需每轮遵守的规则说明" });
  mem.store.refresh(true);
  const mixRules = await mem.rules();
  check("r2 P2-1 混合来源 mergeRecords：P0 来源 + 长期记录合并 → priority 保持 0（不降级为 3）、合并结果进入 rules()；长期字段仍合并（occurrences 2、superseded 含两来源摘要）",
    mixMerge.ok === true && mixMerge.record.priority === 0 && mixRules.some((x) => x.id === mixMerge.id) && mixMerge.record.occurrences === 2 && Array.isArray(mixMerge.record.superseded) && mixMerge.record.superseded.some((s) => s.id === "mem:t305_p0merge") && mixMerge.record.superseded.some((s) => s.id === ltForP0.id) && mixMerge.record.category === undefined && mixMerge.record.layer === undefined,
    JSON.stringify({ ok: mixMerge.ok, prio: mixMerge.record && mixMerge.record.priority, inRules: mixRules.some((x) => x.id === mixMerge.id), occ: mixMerge.record && mixMerge.record.occurrences, sup: mixMerge.record && mixMerge.record.superseded && mixMerge.record.superseded.map((s) => s.id), cat: mixMerge.record && mixMerge.record.category }));

  // r2 P3-1：目标已有 12 个标签时，superseded 标签置首位（不被 slice(0,12) 截掉）
  const t12 = await mem.upsertLongTerm({ text: "偏好：十二标签目标测试", category: "preference", tags: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10"] });
  const t12new = await mem.upsertLongTerm({ text: "偏好：十二标签目标替代版", category: "preference", supersedeId: t12.id });
  mem.store.refresh(true);
  const t12old = mem.store.getSync(t12.id);
  check("r2 P3-1 superseded 标签置首位：12 标签目标的旧记录 tags[0]=superseded（仍 12 个）、supersededBy 指向替代记录",
    t12.record.tags.length === 12 && !!t12old && t12old.tags.length === 12 && t12old.tags[0] === "superseded" && t12old.supersededBy === t12new.id,
    JSON.stringify({ targetTags: t12.record.tags.length, oldTags0: t12old && t12old.tags[0], oldLen: t12old && t12old.tags.length, supBy: t12old && t12old.supersededBy === t12new.id }));
} finally {
  try { rmSync(tmp2, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "\nT305 LONGTERM MEMORY OK" : "\nT305 LONGTERM MEMORY FAIL " + fail);
process.exitCode = fail ? 1 : 0;
