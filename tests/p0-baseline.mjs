// 1.5.6 B1：预制基线 v1（全新/1.5.5 升级/用户修改/tombstone/幂等/预算）。
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { GOVERNANCE_P0, BASELINE_P0, BASELINE_P0_VERSIONS } from "../engine/governance.mjs";
import { applyBaseline, rollbackBaseline, hashText, resolveBaselineOwnership, createBaselineSnapshot, generateBaselineCandidate, readBaselineCandidate, checkBaselineGuard, evaluateBaselineGuard, applyBaselineCandidate } from "../engine/p0-baseline.mjs";
import { lineTokens } from "../engine/p0-budget.mjs";

const root = mkdtempSync(join(tmpdir(), "am-p0base-"));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

async function p0Texts(mem) {
  const list = await mem.list({ scope: "global", limit: 300 });
  return (list.items || []).filter((r) => Number(r.priority) === 0).map((r) => String(r.text || ""));
}

try {
  const data1 = join(root, "d1");
  const mem1 = openMemory({ projectDir: join(root, "p1"), dataDir: data1, detectRoot: false });
  const a1 = await applyBaseline(mem1, { dataDir: data1 });
  const t1 = await p0Texts(mem1);
  check("全新安装写 6 条（基线 v3）", a1.added.length === 6 && t1.length === 6, JSON.stringify({ added: a1.added, n: t1.length }));
  check("全新安装也生成备份", !!a1.backup && existsSync(a1.backup), a1.backup);
  mem1.flush();

  const a2 = await applyBaseline(mem1, { dataDir: data1, allowExisting: true });
  check("重复 apply 幂等", a2.added.length === 0 && a2.replaced.length === 0, JSON.stringify(a2));
  check("二次 apply 生成备份", !!a2.backup && existsSync(a2.backup), a2.backup);

  const cur = (await mem1.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("任务与方案："));
  await mem1.updateRecord(cur.id, { text: cur.text + "（用户补充）" });
  const a3 = await applyBaseline(mem1, { dataDir: data1, allowExisting: true });
  const t3 = await p0Texts(mem1);
  check("用户修改保留", a3.kept.includes("任务与方案：") && t3.some((t) => t.includes("（用户补充）")), JSON.stringify(a3.kept));

  const skill = (await mem1.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("Skill 使用："));
  await mem1.forget(skill.id);
  await applyBaseline(mem1, { dataDir: data1, allowExisting: true });
  const state1 = JSON.parse(readFileSync(join(data1, "p0-baseline.json"), "utf8"));
  const t4 = await p0Texts(mem1);
  check("tombstone 不写回", state1.tombstones.includes("Skill 使用：") && !t4.some((t) => t.startsWith("Skill 使用：")), JSON.stringify(state1.tombstones));
  mem1.flush();

  const data2 = join(root, "d2");
  const mem2 = openMemory({ projectDir: join(root, "p2"), dataDir: data2, detectRoot: false });
  for (const text of GOVERNANCE_P0) {
    await mem2.add({ text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "legacy-test" });
  }
  const b1 = await applyBaseline(mem2, { dataDir: data2, allowExisting: true });
  const t5 = await p0Texts(mem2);
  check("1.5.5 升级为 6 条（基线 v3）", b1.replaced.length >= 3 && t5.length === 6 && b1.tombstones.length === 0, JSON.stringify({ replaced: b1.replaced, added: b1.added, tombstones: b1.tombstones, n: t5.length, texts: t5.map((t) => t.slice(0, 10)) }));
  check("旧 key 不残留（旧任务完整性/记忆边界旧名）", !t5.some((t) => t.startsWith("任务完整性：每次任务必须")) && !t5.some((t) => t.startsWith("记忆边界与写入三问：")), "");
  check("新基线 v3 6 条 key 齐全（不再含项目治理与文件/GLM）", ["决策：", "任务与方案：", "任务完整性：", "记忆边界：", "Skill 使用：", "提请拍板："].every((k) => t5.some((t) => t.startsWith(k))) && !t5.some((t) => t.startsWith("项目治理与文件：") || t.startsWith("GLM 五问三查：")), "");
  check("任务完整性新文案（含宿主配置与不得把收尾留给用户）", t5.some((t) => t.includes("一次做完任务") && t.includes("每做完一个功能即时汇报") && t.includes("宿主配置") && t.includes("未完成不得说“已完成”，也不得把收尾留给用户")), "");
  mem2.flush();

  // 旧 state 升级：新基线 v3 缺失键（任务完整性/提请拍板）无 tombstone 时补入，不误当用户删除。
  const data3 = join(root, "d3");
  const mem3 = openMemory({ projectDir: join(root, "p3"), dataDir: data3, detectRoot: false });
  const oldBaseline = BASELINE_P0.filter((t) => !t.startsWith("任务完整性：") && !t.startsWith("提请拍板："));
  for (const text of oldBaseline) await mem3.add({ text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "legacy-test" });
  writeFileSync(join(data3, "p0-baseline.json"), JSON.stringify({ version: 3, lastAppliedHash: {}, tombstones: [] }, null, 2));
  const c1 = await applyBaseline(mem3, { dataDir: data3, allowExisting: true });
  const t6 = await p0Texts(mem3);
  check("旧 state 升级补入任务完整性与提请拍板（不误 tombstone）", c1.added.includes("任务完整性：") && c1.added.includes("提请拍板：") && t6.length === 6 && t6.some((t) => t.startsWith("任务完整性：") && t.includes("一次做完任务")) && t6.some((t) => t.startsWith("提请拍板：")), JSON.stringify({ added: c1.added, n: t6.length }));
  mem3.flush();

  const tokens = BASELINE_P0.reduce((s, t) => s + lineTokens("- [铁律] " + t), 0);
  check("基线 token ≤2700", tokens <= 2700, String(tokens));
  check("基线 token 余量 ≥10%（预算 2700，现行 p0BudgetTokens）", 2700 - tokens >= 270, "tokens=" + tokens + " margin=" + (2700 - tokens));
  const taskRule = BASELINE_P0.find((t) => t.startsWith("任务与方案：")) || "";
  const requiredClauses = ["任务与方案", "开工许可闸门", "先复述理解", "是否开始动手", "不要再问", "视为许可", "写入三问"];
  check("任务与方案 v3 精简版要点保留（开工闸门核心）", requiredClauses.every((k) => taskRule.includes(k)), JSON.stringify(requiredClauses.filter((k) => !taskRule.includes(k))));
  check("hash 稳定", hashText("x") === hashText("x"), "");

  // ===== T103：归属 / 快照 / 候选 / 守卫 =====
  const legacyTexts = BASELINE_P0_VERSIONS.legacy;
  const own1 = resolveBaselineOwnership({ text: legacyTexts[0], source: "" });
  check("归属：无标记旧库按规范化文本哈希→基线", own1.owner === "baseline" && own1.reason === "fallback-norm-hash" && own1.entry && own1.entry.baselineId === "decision", JSON.stringify({ owner: own1.owner, reason: own1.reason, id: own1.baselineId }));
  const own2 = resolveBaselineOwnership({ text: "  " + legacyTexts[0].slice(0, 4) + "\u200B" + legacyTexts[0].slice(4) + "  ", source: "" });
  check("归属：规范化文本（空白/零宽）仍匹配基线", own2.owner === "baseline", own2.reason);
  const own3 = resolveBaselineOwnership({ text: legacyTexts[0] + "（用户补充）", baselineId: "decision", source: "user" });
  check("归属：改写但保留 baselineId 血缘→基线保护", own3.owner === "baseline" && own3.reason === "baseline-lineage", own3.reason);
  const own4 = resolveBaselineOwnership({ text: legacyTexts[1], source: "cli" });
  const own5 = resolveBaselineOwnership({ text: legacyTexts[2], source: "merge" });
  const own6 = resolveBaselineOwnership({ text: legacyTexts[3], source: "user-approved" });
  check("归属：cli/merge/user-approved 文本匹配基线组亦保护", [own4, own5, own6].every((o) => o.owner === "baseline"), JSON.stringify([own4.reason, own5.reason, own6.reason]));
  const own7 = resolveBaselineOwnership({ text: "我的个人规则：每周五备份", source: "cli" });
  check("归属：不匹配基线的规则归用户", own7.owner === "user", own7.reason);

  // 新装：标记 / source=baseline / baselineId / baselineVersion / 严格守卫 / 预算
  const dataInit = join(root, "dinit");
  const memInit = openMemory({ projectDir: join(root, "pinit"), dataDir: dataInit, detectRoot: false });
  await applyBaseline(memInit, { dataDir: dataInit });
  const initRules = ((await memInit.list({ scope: "global", limit: 300 })).items || []).filter((r) => Number(r.priority) === 0);
  const initState = JSON.parse(readFileSync(join(dataInit, "p0-baseline.json"), "utf8"));
  const taskRow = initRules.find((r) => String(r.text || "").startsWith("任务与方案："));
  check("新装写 source=baseline/baselineId/baselineVersion 与 p0BaselineVersion=v3", initState.p0BaselineVersion === "v3" && !!taskRow && taskRow.source === "baseline" && taskRow.baselineId === "task-plan" && taskRow.baselineVersion === "v3", JSON.stringify({ marker: initState.p0BaselineVersion, task: taskRow && [taskRow.source, taskRow.baselineId, taskRow.baselineVersion] }));
  const pcInit = await memInit.p0Check();
  check("marked 新装守卫通过（v3 严格）", !!pcInit.baselineGuard && pcInit.baselineGuard.state === "marked" && pcInit.baselineGuard.ok === true && pcInit.baselineGuard.missing.length === 0 && pcInit.ok === true, JSON.stringify(pcInit.baselineGuard));
  check("新装 6 条预算估算 ≤2700", pcInit.p0Tokens <= 2700 && pcInit.p0Over === false, String(pcInit.p0Tokens));
  memInit.flush();

  // 空库初始化前 uninitialized 不误报 missing
  const dataU = join(root, "du");
  const memU = openMemory({ projectDir: join(root, "pu"), dataDir: dataU, detectRoot: false });
  const pcU = await memU.p0Check();
  check("空库 uninitialized 不误报 missing", pcU.baselineGuard.state === "uninitialized" && pcU.baselineGuard.missing.length === 0 && pcU.missing.length === 0, JSON.stringify(pcU.baselineGuard));
  memU.flush();

  // 删除 / 禁用 / 索引缺失 → 基线守卫 fail
  const dataDel = join(root, "dd");
  const memDel = openMemory({ projectDir: join(root, "pd"), dataDir: dataDel, detectRoot: false });
  await applyBaseline(memDel, { dataDir: dataDel });
  const decRule = (await memDel.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("决策："));
  await memDel.forget(decRule.id);
  const gDel = await checkBaselineGuard(memDel, { dataDir: dataDel });
  check("删除 v2 基线规则→守卫 missing fail", gDel.ok === false && gDel.missing.includes("决策："), JSON.stringify({ ok: gDel.ok, missing: gDel.missing }));
  memDel.flush();

  const dataDis = join(root, "ddis");
  const memDis = openMemory({ projectDir: join(root, "pdis"), dataDir: dataDis, detectRoot: false });
  await applyBaseline(memDis, { dataDir: dataDis });
  const skRule = (await memDis.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("Skill 使用："));
  await memDis.setDisabled(skRule.id, true);
  const gDis = await checkBaselineGuard(memDis, { dataDir: dataDis });
  check("禁用基线规则→守卫 disabled fail", gDis.ok === false && gDis.disabled.includes("Skill 使用："), JSON.stringify({ ok: gDis.ok, disabled: gDis.disabled }));
  memDis.flush();

  const dataIdx = join(root, "didx");
  const memIdx = openMemory({ projectDir: join(root, "pidx"), dataDir: dataIdx, detectRoot: false });
  await applyBaseline(memIdx, { dataDir: dataIdx });
  const idxRec = (await memIdx.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("提请拍板："));
  const idxRules = ((await memIdx.dumpAll()) || []).filter((r) => r && r.scope === "global" && Number(r.priority) === 0);
  const fullIndex = idxRules.map((r) => r.id).filter((id) => id !== idxRec.id);
  const gIdx = evaluateBaselineGuard({ allRules: idxRules, index: fullIndex, dataDir: dataIdx });
  check("索引缺失→守卫 indexMissing fail", gIdx.ok === false && gIdx.indexMissing.includes(String(idxRec.id)), JSON.stringify({ ok: gIdx.ok, indexMissing: gIdx.indexMissing }));
  memIdx.flush();

  // 既有库：无标记/无快照 → 回退内建 legacy 组；存量完整旧守卫 ok，新 8 条差异只 warning
  const dataL = join(root, "dl");
  const memL = openMemory({ projectDir: join(root, "pl"), dataDir: dataL, detectRoot: false });
  const srcs = ["", "cli", "merge", "user-approved", "cli", "merge", ""];
  for (let i = 0; i < legacyTexts.length; i++) {
    await memL.add({ text: legacyTexts[i], kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: srcs[i] });
  }
  const gL0 = await checkBaselineGuard(memL, { dataDir: dataL });
  const pcL0 = await memL.p0Check();
  check("既有库旧守卫：legacy 内建回退（无快照）存量完整→ok，新 8 条差异仅 warning", gL0.state === "legacy" && gL0.snapshotUsed === false && gL0.ok === true && gL0.baselineDiff.counts.missing >= 1 && pcL0.ok === true && pcL0.warnings.some((w) => w.startsWith("baselineDiff:")), JSON.stringify({ state: gL0.state, ok: gL0.ok, diff: gL0.baselineDiff.counts, pcOk: pcL0.ok, p0Tokens: pcL0.p0Tokens }));
  const oldPick = (await memL.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("提请拍板："));
  await memL.forget(oldPick.id);
  const gL1 = await checkBaselineGuard(memL, { dataDir: dataL });
  check("无快照删除不带 baselineId 旧规则→文本哈希回退检出 missing", gL1.ok === false && gL1.missing.includes("提请拍板："), JSON.stringify({ ok: gL1.ok, missing: gL1.missing }));
  memL.flush();

  // 快照/候选：冻结持久化、旧专属规则去向 user-migrated、预算超限拒绝、非基线删改不误伤
  const dataC = join(root, "dc");
  const memC = openMemory({ projectDir: join(root, "pc"), dataDir: dataC, detectRoot: false });
  for (const t of legacyTexts) await memC.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  await memC.add({ text: "旧专属基线规则：历史遗留条目必须保留到迁移完成", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "baseline", baselineId: "obsolete-legacy-rule", allowLowValue: true });
  const cand = await generateBaselineCandidate(memC, { dataDir: dataC });
  const snapExists = existsSync(join(dataC, "p0-baseline-snapshot.json"));
  const candExists = existsSync(join(dataC, "p0-candidates.json"));
  const readBack = readBaselineCandidate(dataC);
  check("候选生成：冻结快照+候选元数据持久化且 applied=false、旧专项 user-migrated", cand.ok === true && snapExists && candExists && !!readBack && readBack.applied === false && readBack.snapshotSha256 === cand.snapshotSha256 && readBack.diff.oldOnly.some((x) => x.baselineId === "obsolete-legacy-rule" && x.action === "user-migrated"), JSON.stringify({ ok: cand.ok, code: cand.code, budget: cand.budget, snapExists, candExists, oldOnly: cand.diff && cand.diff.oldOnly }));
  const gC = await checkBaselineGuard(memC, { dataDir: dataC });
  check("快照旧守卫：快照在场严格对照基线规则（含 cli 归属与旧专属规则）", gC.state === "legacy" && gC.snapshotUsed === true && gC.ok === true && gC.baselineDiff.counts.oldOnly >= 1, JSON.stringify({ state: gC.state, used: gC.snapshotUsed, ok: gC.ok, oldOnly: gC.baselineDiff && gC.baselineDiff.counts.oldOnly }));
  const over = await generateBaselineCandidate(memC, { dataDir: dataC, p0BudgetTokens: 100 });
  check("候选预算超限拒绝（不截断、不应用）", over.ok === false && over.code === "P0_BUDGET_OVER", JSON.stringify({ code: over.code, budget: over.budget && over.budget.budget }));
  const cand2 = readBaselineCandidate(dataC);
  check("预算超限不覆盖既有候选/不应用", !!cand2 && cand2.applied === false && cand2.snapshotSha256 === cand.snapshotSha256, JSON.stringify({ applied: cand2 && cand2.applied }));
  await memC.add({ text: "用户自加规则：团队周报必须周五发送", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const userRule = (await memC.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("用户自加规则："));
  await memC.forget(userRule.id);
  const gC2 = await checkBaselineGuard(memC, { dataDir: dataC });
  check("非基线规则删改不误伤旧守卫", gC2.ok === true && gC2.missing.length === 0, JSON.stringify({ ok: gC2.ok, missing: gC2.missing }));
  memC.flush();

  // 快照在场删除基线规则 → 快照严格检出 missing
  const snapData = join(root, "dsnap");
  const memS = openMemory({ projectDir: join(root, "ps"), dataDir: snapData, detectRoot: false });
  for (const t of legacyTexts) await memS.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "" });
  await createBaselineSnapshot(memS, { dataDir: snapData });
  const snapOld = (await memS.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("项目治理与文件："));
  await memS.forget(snapOld.id);
  const gS = await checkBaselineGuard(memS, { dataDir: snapData });
  check("快照在场删除基线规则→快照严格检出 missing", gS.snapshotUsed === true && gS.ok === false && gS.missing.includes("项目治理与文件："), JSON.stringify({ used: gS.snapshotUsed, ok: gS.ok, missing: gS.missing }));
  memS.flush();

  // ===== M1 初检补强：P1-2 既有库确认门禁 / P2-1 自定义库 / P2-2 候选应用 =====
  const dataOld = join(root, "dold");
  const memOld = openMemory({ projectDir: join(root, "pold"), dataDir: dataOld, detectRoot: false });
  for (const t of legacyTexts) await memOld.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  await memOld.add({ text: "用户规则甲：周报必须周五发送", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  await memOld.add({ text: "用户规则乙：发布必须完成回归", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "merge", allowLowValue: true });
  await memOld.add({ text: "用户规则丙：备份必须保留七天", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "user-approved", allowLowValue: true });
  writeFileSync(join(dataOld, "p0-baseline.json"), JSON.stringify({ version: 3, lastAppliedHash: {}, tombstones: [] }, null, 2));
  const snapOf = async (mem) => (await mem.list({ scope: "global", limit: 300, includeDisabled: true })).items.filter((r) => Number(r.priority) === 0).map((r) => String(r.id) + "=" + hashText(String(r.text)) + "=" + String(r.source || "")).sort();
  const oldBefore = await snapOf(memOld);
  const gateBlocked = await applyBaseline(memOld, { dataDir: dataOld });
  const oldAfter = await snapOf(memOld);
  const oldState = JSON.parse(readFileSync(join(dataOld, "p0-baseline.json"), "utf8"));
  const gOld = await checkBaselineGuard(memOld, { dataDir: dataOld });
  const pcOld = await memOld.p0Check();
  check("既有库未确认 applyBaseline 拒绝应用且 P0/state 标记不变、守卫 legacy 通过（P1-2）", gateBlocked.ok === false && gateBlocked.code === "P0_UPGRADE_CONFIRM_REQUIRED" && gateBlocked.applied === false && JSON.stringify(oldBefore) === JSON.stringify(oldAfter) && oldState.version === 3 && oldState.p0BaselineVersion === undefined && gOld.state === "legacy" && gOld.snapshotUsed === false && gOld.ok === true && pcOld.ok === true, JSON.stringify({ code: gateBlocked.code, same: JSON.stringify(oldBefore) === JSON.stringify(oldAfter), state: { version: oldState.version, marker: oldState.p0BaselineVersion }, guard: { state: gOld.state, ok: gOld.ok, strict: gOld.strictActive }, pcOk: pcOld.ok }));
  const gatedApplied = await applyBaseline(memOld, { dataDir: dataOld, allowExisting: true });
  const afterApplyState = JSON.parse(readFileSync(join(dataOld, "p0-baseline.json"), "utf8"));
  const gOldAfter = await checkBaselineGuard(memOld, { dataDir: dataOld });
  check("既有库显式 allowExisting 确认后升级 v3 6 条并写标记", gatedApplied.ok === true && gatedApplied.added.includes("任务完整性：") && gatedApplied.replaced.includes("任务与方案：") && afterApplyState.p0BaselineVersion === "v3" && gOldAfter.state === "marked" && gOldAfter.ok === true, JSON.stringify({ added: gatedApplied.added, replaced: gatedApplied.replaced, marker: afterApplyState.p0BaselineVersion, guard: { state: gOldAfter.state, ok: gOldAfter.ok } }));
  memOld.flush();

  // 局部旧模板库（hasLegacy 场景）：缺映射旧键时新增而非误记墓碑（r3 P1-1 修复）
  const dataPart = join(root, "dpart");
  const memPart = openMemory({ projectDir: join(root, "ppart"), dataDir: dataPart, detectRoot: false });
  await memPart.add({ text: legacyTexts[1], kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  writeFileSync(join(dataPart, "p0-baseline.json"), JSON.stringify({ version: 3, lastAppliedHash: {}, tombstones: [] }, null, 2));
  const gatedPart = await applyBaseline(memPart, { dataDir: dataPart, allowExisting: true });
  const partRules = (await memPart.list({ scope: "global", limit: 300 })).items.filter((r) => Number(r.priority) === 0);
  const pcPart = await memPart.p0Check();
  check("局部旧模板库升级：缺失键新增不误记墓碑且补齐 v3 6 条、p0Check 通过（r3 P1-1）", gatedPart.ok === true && gatedPart.added.length === 5 && gatedPart.tombstones.length === 0 && partRules.length === 6 && pcPart.ok === true && pcPart.baselineGuard.state === "marked" && pcPart.baselineGuard.ok === true, JSON.stringify({ added: gatedPart.added, tombstones: gatedPart.tombstones, count: partRules.length, pcOk: pcPart.ok }));
  memPart.flush();

  // r4 P2-1：显式升级路径与新装/候选同口径（预算闸门 + 旧基线降级）
  const dataUpOver = join(root, "dupover");
  const memUpOver = openMemory({ projectDir: join(root, "pupover"), dataDir: dataUpOver, detectRoot: false });
  for (const t of legacyTexts) await memUpOver.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  await memUpOver.add({ text: "旧专属基线规则：历史遗留条目必须保留到迁移完成", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "baseline", baselineId: "obsolete-legacy-rule", allowLowValue: true });
  for (let i = 0; i < 12; i++) await memUpOver.add({ text: `用户规则${i}：每次发布前必须完成完整回归测试并记录审计证据，不得省略任何检查项。`, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const upBefore = await snapOf(memUpOver);
  const upOver = await applyBaseline(memUpOver, { dataDir: dataUpOver, allowExisting: true, p0BudgetTokens: 1000 });
  const upAfter = await snapOf(memUpOver);
  const upOverState = existsSync(join(dataUpOver, "p0-baseline.json")) ? JSON.parse(readFileSync(join(dataUpOver, "p0-baseline.json"), "utf8")) : {};
  check("显式升级预算闸门：用户规则导致超限→P0_BUDGET_OVER 拒绝并保持原状（r4 P2-1）", upOver.ok === false && upOver.code === "P0_BUDGET_OVER" && upOver.applied === false && !!upOver.budget && upOver.budget.over === true && JSON.stringify(upBefore) === JSON.stringify(upAfter) && upOverState.p0BaselineVersion === undefined, JSON.stringify({ code: upOver.code, budget: upOver.budget && { tokens: upOver.budget.tokens, budget: upOver.budget.budget, over: upOver.budget.over }, same: JSON.stringify(upBefore) === JSON.stringify(upAfter) }));
  memUpOver.flush();

  const dataUpOk = join(root, "dupok");
  const memUpOk = openMemory({ projectDir: join(root, "pupok"), dataDir: dataUpOk, detectRoot: false });
  for (const t of legacyTexts) await memUpOk.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  await memUpOk.add({ text: "旧专属基线规则：历史遗留条目必须保留到迁移完成", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "baseline", baselineId: "obsolete-legacy-rule", allowLowValue: true });
  await memUpOk.add({ text: "用户规则：发布必须通知值班", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const upOk = await applyBaseline(memUpOk, { dataDir: dataUpOk, allowExisting: true });
  const upList = (await memUpOk.list({ scope: "global", limit: 300 })).items;
  const upP0 = upList.filter((r) => Number(r.priority) === 0);
  const upOld = upList.find((r) => String(r.text || "").startsWith("旧专属基线规则："));
  const pcUp = await memUpOk.p0Check();
  check("显式升级成功：旧基线未匹配者降 P3 user-migrated、v3 6 条 baseline+保留用户、预算实算一致≤2700（r4 P2-1）", upOk.ok === true && upOk.applied !== false && upOk.budget && upOk.budget.over === false && Array.isArray(upOk.migrated) && upOk.migrated.includes("obsolete-legacy-rule") && upP0.length === 7 && upP0.filter((r) => r.source === "baseline").length === 6 && upP0.filter((r) => r.source === "baseline").every((r) => r.baselineVersion === "v3" && !!r.baselineId) && !upP0.some((r) => r.baselineId === "obsolete-legacy-rule") && !!upOld && upOld.source === "user-migrated" && Number(upOld.priority) === 3 && upOld.originBaselineId === "obsolete-legacy-rule" && String(upOld.baselineId || "") === "" && String(upOld.baselineVersion || "") === "" && pcUp.ok === true && pcUp.baselineGuard.state === "marked" && pcUp.count === 7 && pcUp.p0Tokens === upOk.budget.tokens && pcUp.p0Tokens <= 2700 && pcUp.p0Over === false, JSON.stringify({ upOk: upOk.ok, migrated: upOk.migrated, budget: upOk.budget && { tokens: upOk.budget.tokens, over: upOk.budget.over }, p0Count: upP0.length, p0Tokens: pcUp.p0Tokens, pcOk: pcUp.ok, old: upOld && { priority: upOld.priority, source: upOld.source, origin: upOld.originBaselineId, baselineId: upOld.baselineId || "", baselineVersion: upOld.baselineVersion || "" } }));
  memUpOk.flush();

  const dataCust = join(root, "dcust");
  const memCust = openMemory({ projectDir: join(root, "pcust"), dataDir: dataCust, detectRoot: false });
  await memCust.add({ text: "中文规则：回复必须使用中文", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  await memCust.add({ text: "提测规则：提交前必须运行测试", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const gCust = await checkBaselineGuard(memCust, { dataDir: dataCust });
  const pcCust = await memCust.p0Check();
  check("普通自定义库（无基线归属/无快照）守卫 strictActive=false、ok=true 且 p0Check 通过（P2-1）", gCust.state === "legacy" && gCust.strictActive === false && gCust.hasBaselineRules === false && gCust.ok === true && gCust.missing.length >= 1 && pcCust.ok === true && pcCust.baselineGuard.ok === true, JSON.stringify({ guard: { state: gCust.state, ok: gCust.ok, strict: gCust.strictActive, rawOk: gCust.rawOk, missing: gCust.missing.length }, pcOk: pcCust.ok }));
  const custGate = await applyBaseline(memCust, { dataDir: dataCust });
  const custP0 = (await memCust.list({ scope: "global", limit: 300 })).items.filter((r) => Number(r.priority) === 0);
  check("仅用户内容自定义库 applyBaseline 返回确认门禁且不写 8 条基线", custGate.ok === false && custGate.code === "P0_UPGRADE_CONFIRM_REQUIRED" && custGate.applied === false && custP0.length === 2, JSON.stringify({ code: custGate.code, count: custP0.length }));
  memCust.flush();

  const dataMod = join(root, "dmod");
  const memMod = openMemory({ projectDir: join(root, "pmod"), dataDir: dataMod, detectRoot: false });
  await memMod.add({ text: "任务与方案：用户改写版（先讨论，不自动开工）。", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const modBefore = await snapOf(memMod);
  const modUpgrade = await applyBaseline(memMod, { dataDir: dataMod, allowExisting: true });
  const modAfter = await snapOf(memMod);
  const modState = existsSync(join(dataMod, "p0-baseline.json")) ? JSON.parse(readFileSync(join(dataMod, "p0-baseline.json"), "utf8")) : {};
  check("既有库显式升级遇用户改写旧规则→拒绝并提示走候选（不改库/不写标记）（r2 P2-1）", modUpgrade.ok === false && modUpgrade.code === "P0_UPGRADE_USER_MODIFIED_CONFLICT" && Array.isArray(modUpgrade.conflicts) && modUpgrade.conflicts.includes("任务与方案：") && JSON.stringify(modBefore) === JSON.stringify(modAfter) && modState.p0BaselineVersion === undefined, JSON.stringify({ code: modUpgrade.code, conflicts: modUpgrade.conflicts, state: modState }));
  memMod.flush();

  const dataAp = join(root, "dap");
  const memAp = openMemory({ projectDir: join(root, "pap"), dataDir: dataAp, detectRoot: false });
  for (const t of legacyTexts) await memAp.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  await memAp.add({ text: "旧专属基线规则：历史遗留条目必须保留到迁移完成", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "baseline", baselineId: "obsolete-legacy-rule", allowLowValue: true });
  for (const t of GOVERNANCE_P0.filter((x) => x.startsWith("任务完整性：") || x.startsWith("项目治理：") || x.startsWith("记忆边界与写入三问："))) {
    await memAp.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  }
  await memAp.add({ text: "用户规则丁：每周五必须完成备份巡检", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const sigOfP0 = (items) => items.filter((r) => Number(r.priority) === 0).map((r) => [r.id, r.text, r.priority, r.source || "", r.baselineId || "", r.baselineVersion || "", r.originBaselineId || "", (Array.isArray(r.tags) ? r.tags : []).join(",")].join("|")).sort();
  const preApItems = (await memAp.list({ scope: "global", limit: 300 })).items;
  const preApSig = sigOfP0(preApItems);
  const candAp = await generateBaselineCandidate(memAp, { dataDir: dataAp });
  const noConfirm = await applyBaselineCandidate(memAp, { dataDir: dataAp });
  const wrongSha = await applyBaselineCandidate(memAp, { dataDir: dataAp, confirmed: true, expectedSnapshotSha: "deadbeef" });
  const lowBudget = await applyBaselineCandidate(memAp, { dataDir: dataAp, confirmed: true, p0BudgetTokens: 100 });
  const preApGuard = await checkBaselineGuard(memAp, { dataDir: dataAp });
  const ap = await applyBaselineCandidate(memAp, { dataDir: dataAp, confirmed: true, confirmedBy: "user:test", expectedSnapshotSha: candAp.snapshotSha256 });
  const apAll = (await memAp.list({ scope: "global", limit: 300 })).items;
  const apRules = apAll.filter((r) => Number(r.priority) === 0 && r.source === "baseline");
  const apMigrated = apAll.find((r) => String(r.text || "").startsWith("旧专属基线规则："));
  const apOldGovProj = apAll.find((r) => String(r.text || "").startsWith("项目治理："));
  const apOldGovMem = apAll.find((r) => String(r.text || "").startsWith("记忆边界与写入三问："));
  const apCand = readBaselineCandidate(dataAp);
  const pcAp = await memAp.p0Check();
  check("候选应用门禁：未确认/快照哈希不符/预算超限均拒绝且不改库（P2-2）", noConfirm.ok === false && noConfirm.code === "CONFIRM_REQUIRED" && wrongSha.ok === false && wrongSha.code === "SNAPSHOT_MISMATCH" && lowBudget.ok === false && lowBudget.code === "P0_BUDGET_OVER" && preApGuard.state !== "marked", JSON.stringify({ a: noConfirm.code, b: wrongSha.code, c: lowBudget.code, guard: preApGuard.state }));
  const migOk = (r, origin) => !!r && r.source === "user-migrated" && Number(r.priority) === 3 && r.originBaselineId === origin && Array.isArray(r.tags) && r.tags.includes("legacy-baseline") && !r.tags.some((t) => ["iron", "rule", "p0", "铁律"].includes(String(t).toLowerCase()));
  check("候选应用成功：v3 6 条 baseline+marker、改名旧基线降 P3 user-migrated、无同义 P0 重复、保留规则>0 时预算与实算一致≤2700", ap.ok === true && ap.applied === true && apRules.length === 6 && apRules.every((r) => r.baselineVersion === "v3" && r.source === "baseline" && !!r.baselineId) && apRules.some((r) => r.baselineId === "task-complete") && migOk(apMigrated, "obsolete-legacy-rule") && migOk(apOldGovProj, "project-governance") && migOk(apOldGovMem, "memory-boundary") && !apAll.some((r) => Number(r.priority) === 0 && (String(r.text || "").startsWith("项目治理：") || String(r.text || "").startsWith("记忆边界与写入三问："))) && !!apCand && apCand.applied === true && apCand.appliedAt === ap.appliedAt && apCand.diff.oldOnly.length >= 3 && apCand.diff.oldOnly.every((x) => x.downgradeToPriority === 3 && x.removedFromP0 === true) && pcAp.ok === true && pcAp.baselineGuard.state === "marked" && pcAp.count === 7 && ap.budget.keptRules === 1 && pcAp.p0Tokens === ap.budget.tokens && pcAp.p0Tokens <= 2700 && pcAp.p0Over === false, JSON.stringify({ apOk: ap.ok, added: ap.added, replaced: ap.replaced, migrated: ap.migrated, apRules: apRules.length, pcOk: pcAp.ok, pcCount: pcAp.count, tokens: pcAp.p0Tokens, budgetTokens: ap.budget.tokens, keptRules: ap.budget.keptRules, oldOnly: apCand && apCand.diff && apCand.diff.oldOnly.length, candApplied: apCand && apCand.applied }));
  const rb = await rollbackBaseline(memAp, { dataDir: dataAp, to: ap.backup });
  const afterRbList = await memAp.list({ scope: "global", limit: 300 });
  const afterRbState = existsSync(join(dataAp, "p0-baseline.json")) ? JSON.parse(readFileSync(join(dataAp, "p0-baseline.json"), "utf8")) : {};
  check("候选应用备份可完整回滚（P0 集合/文本/优先级/来源/标签等于应用前，state 无 v2 标记）", rb.ok === true && JSON.stringify(sigOfP0(afterRbList.items)) === JSON.stringify(preApSig) && afterRbState.p0BaselineVersion === undefined, JSON.stringify({ rb: rb.ok, removed: rb.removed && rb.removed.length, same: JSON.stringify(sigOfP0(afterRbList.items)) === JSON.stringify(preApSig), marker: afterRbState.p0BaselineVersion }));
  memAp.flush();

  const dataSt = join(root, "dst");
  const memSt = openMemory({ projectDir: join(root, "pst"), dataDir: dataSt, detectRoot: false });
  for (const t of legacyTexts) await memSt.add({ text: t, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli" });
  const candSt1 = await generateBaselineCandidate(memSt, { dataDir: dataSt });
  await memSt.add({ text: "新增用户规则：发布必须通知值班", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const staleAp = await applyBaselineCandidate(memSt, { dataDir: dataSt, confirmed: true, expectedSnapshotSha: candSt1.snapshotSha256 });
  const staleState = existsSync(join(dataSt, "p0-baseline.json")) ? JSON.parse(readFileSync(join(dataSt, "p0-baseline.json"), "utf8")) : {};
  check("快照不一致→预确认失效（CANDIDATE_STALE）且不改 P0/不写标记", staleAp.ok === false && staleAp.code === "CANDIDATE_STALE" && staleState.p0BaselineVersion === undefined, JSON.stringify({ code: staleAp.code, marker: staleState.p0BaselineVersion }));
  const candSt2 = await generateBaselineCandidate(memSt, { dataDir: dataSt });
  const preApplyStIds = (await memSt.list({ scope: "global", limit: 300 })).items.filter((r) => Number(r.priority) === 0).map((r) => String(r.id)).sort();
  const apSt2 = await applyBaselineCandidate(memSt, { dataDir: dataSt, confirmed: true, expectedSnapshotSha: candSt2.snapshotSha256 });
  const appliedStIds = (await memSt.list({ scope: "global", limit: 300 })).items.filter((r) => Number(r.priority) === 0).map((r) => String(r.id)).sort();
  check("重新冻结生成候选后确认应用成功（v3 6 条 + 1 用户规则 = 7）", apSt2.ok === true && apSt2.applied === true && apSt2.guard.state === "marked" && appliedStIds.length === 7, JSON.stringify({ ok: apSt2.ok, guard: apSt2.guard && { state: apSt2.guard.state, ok: apSt2.guard.ok }, before: preApplyStIds.length, after: appliedStIds.length }));
  const rbSt = await rollbackBaseline(memSt, { dataDir: dataSt, to: apSt2.backup });
  const afterStIds = (await memSt.list({ scope: "global", limit: 300 })).items.filter((r) => Number(r.priority) === 0).map((r) => String(r.id)).sort();
  const afterStState = existsSync(join(dataSt, "p0-baseline.json")) ? JSON.parse(readFileSync(join(dataSt, "p0-baseline.json"), "utf8")) : {};
  check("回滚删除应用时新增的规则（P0 集合回到应用前、state 无 v2 标记）", rbSt.ok === true && rbSt.removed.length >= 1 && JSON.stringify(afterStIds) === JSON.stringify(preApplyStIds) && afterStState.p0BaselineVersion === undefined, JSON.stringify({ rb: rbSt.ok, removed: rbSt.removed && rbSt.removed.length, idsEqual: JSON.stringify(afterStIds) === JSON.stringify(preApplyStIds), marker: afterStState.p0BaselineVersion }));
  memSt.flush();
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("P0 BASELINE OK(" + pass + ")");
