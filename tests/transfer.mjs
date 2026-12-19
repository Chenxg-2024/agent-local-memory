// 1.5.5 B1 transfer：三格式 round-trip、普通模式净化、项目归属、相似度等价。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openMemory } from "../engine/memory-engine.mjs";
import { readBundle } from "../engine/bundle.mjs";
import { compareIronRules, ruleSimilarity } from "../engine/iron-rule.mjs";
import {
  selectExportRecords,
  toJson,
  toMarkdown,
  toBundleZip,
  detectFormat,
  parseImport,
  parseJsonImport,
  parseMarkdownImport,
  sanitizeImportRecords,
  resolveImportProject,
  planP0Import,
  applyP0Plan,
  estimateP0Injection,
} from "../engine/transfer.mjs";
import { listP0Candidates, confirmP0Candidate, rejectP0Candidate, coexistP0Candidate, countPending } from "../engine/p0-candidates.mjs";

const root = mkdtempSync(join(tmpdir(), "am-transfer-"));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

const mem = openMemory({ projectDir: join(root, "proj"), dataDir: join(root, "data"), detectRoot: false });
const pid = mem.pid;
const projects = { [pid]: { projectName: "Demo" }, other_pid: { projectName: "Other" } };
const fallback = { id: pid, name: "Demo" };

try {
  const a = await mem.add({ text: "普通记录 A", title: "A", kind: "note", scope: "project", tags: ["keep", "project:Demo"], ts: 1700000000000 });
  const b = await mem.add({ text: "普通记录 B", title: "B", kind: "fact", scope: "global", tags: ["global"], ts: 1700000001000 });
  mem.flush();
  const all = await mem.dumpAll();
  const selected = selectExportRecords(all, { scope: "all" });
  check("selectExportRecords 条数", selected.records.length === 2, "n=" + selected.records.length);

  // 1 JSON round-trip
  const json = toJson(selected.records, { scope: "all", projectId: pid, projectName: "Demo" });
  const parsedJson = parseJsonImport(json);
  const sanJson = sanitizeImportRecords(parsedJson.records, { projects, fallback });
  check("JSON round-trip 条数", sanJson.records.length === 2, "n=" + sanJson.records.length);
  check(
    "JSON round-trip 字段",
    sanJson.records[0].text === "普通记录 A" && sanJson.records[1].text === "普通记录 B" && sanJson.records[0].title === "A" && sanJson.records[0].ts === 1700000000000,
    JSON.stringify(sanJson.records[0] || {}),
  );

  // 2 MD round-trip
  const md = toMarkdown(selected.records, { scope: "all" });
  const parsedMd = parseMarkdownImport(md);
  const sanMd = sanitizeImportRecords(parsedMd.records, { projects, fallback });
  check("MD round-trip 条数", sanMd.records.length === 2, "n=" + sanMd.records.length);
  check("MD round-trip 正文", sanMd.records[0].text === "普通记录 A" && sanMd.records[1].text === "普通记录 B", JSON.stringify(sanMd.records.map((r) => r.text)));

  // 3 ZIP 导出 + readBundle
  const zipPath = join(root, "export.zip");
  toBundleZip(mem, zipPath, selected.records, { source: "test" });
  const z = readBundle(zipPath);
  check("ZIP 导出可 readBundle", z.records.length === 2 && z.manifest.source === "test", JSON.stringify({ n: z.records.length, source: z.manifest.source }));
  check("ZIP detectFormat", detectFormat(new Uint8Array([80, 75, 3, 4, 0, 0]), "x.zip") === "zip");

  // 4 普通 MD 按 ## 分节
  const plain = parseMarkdownImport("## 第一节\n正文一\n\n## 第二节\n正文二");
  check("普通 MD ## 分节", plain.records.length === 2 && plain.records[0].title === "第一节" && plain.records[1].text === "正文二", JSON.stringify(plain.records));

  // 5 治理标签过滤
  const dirty = sanitizeImportRecords(
    [{ text: "带治理标签", tags: ["iron", "rule", "铁律", "p0", "pinned", "p0-merged", "user-original", "keep"] }],
    { projects, fallback },
  );
  check("治理标签全部剥离", dirty.records.length === 1 && dirty.records[0].tags.join(",") === "keep", JSON.stringify(dirty.records[0] && dirty.records[0].tags));
  check("治理标签计数", dirty.stats.tagsStripped === 7, "stripped=" + dirty.stats.tagsStripped);

  // 6 priority 忽略
  const pr = sanitizeImportRecords([{ text: "P0 走私", priority: 0, tags: ["iron"] }], { projects, fallback });
  check("普通模式 priority 固定 4", pr.records[0].priority === 4, "priority=" + pr.records[0].priority);
  check("priority 被忽略计数", pr.stats.priorityIgnored >= 1, JSON.stringify(pr.stats));

  // 7 停用 / pinned
  const dis = sanitizeImportRecords([{ text: "停用记录", disabled: true }, { text: "正常记录" }], { projects, fallback });
  check("停用记录跳过", dis.records.length === 1 && dis.records[0].text === "正常记录", JSON.stringify(dis.records));
  const pin = selectExportRecords(
    [{ id: "mem:p", text: "pinned", scope: "project", pinned: true }, { id: "mem:o", text: "ok", scope: "project" }],
    { scope: "all" },
  );
  check("pinned 默认不导出", pin.records.length === 1 && pin.pinnedSkipped === 1, JSON.stringify(pin));

  // 8 上限 / 坏 JSON
  const long = sanitizeImportRecords([{ text: "x".repeat(5000) }], { projects, fallback });
  check("超长正文截断 4000", long.records[0].text.length === 4000 && long.stats.truncated === 1, JSON.stringify(long.stats));
  let badJson = false;
  try {
    parseJsonImport("{bad");
  } catch {
    badJson = true;
  }
  check("坏 JSON 抛错", badJson);

  // 9 重复导入同一文件
  const mem2 = openMemory({ projectDir: join(root, "proj2"), dataDir: join(root, "data2"), detectRoot: false });
  let skip1 = 0;
  let skip2 = 0;
  for (const r of sanJson.records) {
    const o = await mem2.add({ text: r.text, title: r.title, kind: r.kind, scope: r.scope, tags: r.tags, ts: r.ts, priority: r.priority, source: "import" });
    if (o.skipped) skip1++;
  }
  for (const r of sanJson.records) {
    const o = await mem2.add({ text: r.text, title: r.title, kind: r.kind, scope: r.scope, tags: r.tags, ts: r.ts, priority: r.priority, source: "import" });
    if (o.skipped) skip2++;
  }
  mem2.flush();
  check("第一次导入无重复", skip1 === 0, "skip1=" + skip1);
  check("第二次导入全部重复", skip2 === 2, "skip2=" + skip2);

  // 10 项目归属四段
  check("归属 projectID", resolveImportProject({ scope: "project", projectID: "other_pid" }, projects, fallback).projectID === "other_pid");
  check("归属 projectName", resolveImportProject({ scope: "project", projectName: "Other" }, projects, fallback).projectID === "other_pid");
  check("归属 project:<name> 标签", resolveImportProject({ scope: "project", tags: ["project:Other"] }, projects, fallback).projectID === "other_pid");
  check("无标签落当前项目", resolveImportProject({ scope: "project" }, projects, fallback).projectID === pid);
  check("global 保持全局", resolveImportProject({ scope: "global" }, projects, fallback).scope === "global");

  // 11 相似度迁移等价
  const same = compareIronRules("禁止使用英文", "不得使用英文");
  check("同义规则相似度 1", same.similarity === 1, JSON.stringify(same));
  check("同义规则同极性", same.relation === "same" && same.polarityA === -1 && same.polarityB === -1, JSON.stringify(same));
  const opp = compareIronRules("必须使用中文", "禁止使用中文");
  check("反向规则反极性", opp.relation === "opposite", JSON.stringify(opp));
  check("ruleSimilarity 自反 1", ruleSimilarity("必须使用中文", "必须使用中文") === 1);

  // 12 P0 新环境：直接全部生效
  const mem3 = openMemory({ projectDir: join(root, "proj3"), dataDir: join(root, "data3"), detectRoot: false });
  const planNew = await planP0Import(mem3, [{ text: "使用中文回复", title: "语言铁律", scope: "global", tags: ["语言"] }]);
  check("P0 新环境归 direct", planNew.direct.length === 1 && planNew.duplicate.length === 0, JSON.stringify({ d: planNew.direct.length }));
  const appliedNew = await applyP0Plan(mem3, planNew);
  const rulesNew = (await mem3.getMeta("meta:rules")) || [];
  const recNew = await mem3.store.get(rulesNew[0]);
  check("P0 新环境直接生效", appliedNew.written === 1 && rulesNew.length === 1 && Number(recNew.priority) === 0, JSON.stringify({ written: appliedNew.written, rules: rulesNew.length }));
  check("P0 新环境池为空", (await countPending(mem3)) === 0);

  // 12.5 A11：P0 导入低价值记录降为 P6（不静默按 P0、不丢弃、逐条报告）
  const memLow = openMemory({ projectDir: join(root, "projLow"), dataDir: join(root, "dataLow"), detectRoot: false });
  const lowRecText = "COUNTVERIFY2 计数自愈回归，写入后即删除。";
  const goodRecText = "决策：发布前必须双人复核并记录签名。";
  const planLow = await planP0Import(memLow, [
    { text: lowRecText, title: "测试残留", scope: "global", tags: ["iron", "keep-tag"] },
    { text: goodRecText, title: "发布规范", scope: "global", tags: [] },
  ]);
  const appliedLow = await applyP0Plan(memLow, planLow);
  const allLow = [...memLow.store.map.values()];
  const lowRec = allLow.find((r) => String(r.text || "") === lowRecText) || null;
  const goodRec = allLow.find((r) => String(r.text || "") === goodRecText) || null;
  const lowRules = (await memLow.rules()) || [];
  check(
    "A11 applyP0Plan 低价值 P0 降为 P6（无 iron、原文保留、逐条报告）且正常规则仍 P0",
    appliedLow.written === 2 && appliedLow.lowValueDowngraded === 1 && Array.isArray(appliedLow.lowValue) && appliedLow.lowValue.length === 1 && String(appliedLow.lowValue[0].reason || "").length > 0 && !!lowRec && Number(lowRec.priority) === 6 && !(Array.isArray(lowRec.tags) ? lowRec.tags : []).includes("iron") && lowRec.text === lowRecText && !!goodRec && Number(goodRec.priority) === 0 && lowRules.some((r) => String(r.text || "") === goodRecText) && !lowRules.some((r) => String(r.text || "") === lowRecText),
    JSON.stringify({ stats: appliedLow, low: lowRec && { p: lowRec.priority, tags: lowRec.tags }, goodP: goodRec && goodRec.priority }).slice(0, 260),
  );
  const expLow = toJson(memLow.dumpAll ? await memLow.dumpAll() : allLow, { scope: "all", projectId: memLow.pid, projectName: "Low" });
  check("A11 导出/往返不丢数据：导出 JSON 仍含被降级为 P6 的原文", String(expLow).includes(lowRecText) && String(expLow).includes(goodRecText), `len=${String(expLow).length}`);

  // 13 重复：进池 → 确认合并；否决移出
  const dupPlan = await planP0Import(mem3, [{ text: "必须使用中文回复", scope: "global" }]);
  check("同义 P0 归 duplicate", dupPlan.duplicate.length === 1, JSON.stringify({ d: dupPlan.duplicate.length, c: dupPlan.conflict.length }));
  const dupApplied = await applyP0Plan(mem3, dupPlan);
  check("重复进池 1 条", dupApplied.pendingDuplicates === 1, JSON.stringify(dupApplied));
  const listedDup = await listP0Candidates(mem3);
  const pcDup = listedDup.candidates.find((c) => c.source === "import" && c.relation === "duplicate");
  check("候选列表含导入重复", !!pcDup, JSON.stringify(listedDup.candidates.map((c) => c.id)));
  const beforeMergeRules = ((await mem3.getMeta("meta:rules")) || []).length;
  const merged = await confirmP0Candidate(mem3, pcDup.id);
  const afterMergeRules = ((await mem3.getMeta("meta:rules")) || []).length;
  check("重复确认=合并，不新增 P0", merged.ok === true && afterMergeRules === beforeMergeRules, JSON.stringify({ before: beforeMergeRules, after: afterMergeRules }));
  check("重复确认后池移除", (await countPending(mem3)) === 0);

  const dup2 = await planP0Import(mem3, [{ text: "使用中文回复。", scope: "global" }]);
  await applyP0Plan(mem3, dup2);
  const pc2 = (await listP0Candidates(mem3)).candidates.find((c) => c.source === "import");
  const rej = await rejectP0Candidate(mem3, pc2.id);
  check("否决移出暂存", rej.ok === true && (await countPending(mem3)) === 0, JSON.stringify(rej));
  const rejectedList = (await mem3.getMeta("meta:p0:rejected")) || [];
  check("否决记 rejected", rejectedList.includes(pc2.id), JSON.stringify(rejectedList));
  const rejRec = await mem3.store.get(pc2.id);
  check("否决不产生 P4 残条", !rejRec, "record=" + String(rejRec && rejRec.priority));

  // 14 冲突：进池 → 确认替换（旧条 P3 且剥 iron）
  const conflictPlan = await planP0Import(mem3, [{ text: "禁止使用中文回复", scope: "global" }]);
  check("反向 P0 归 conflict", conflictPlan.conflict.length === 1, JSON.stringify({ c: conflictPlan.conflict.length, d: conflictPlan.duplicate.length }));
  await applyP0Plan(mem3, conflictPlan);
  const pcConf = (await listP0Candidates(mem3)).candidates.find((c) => c.source === "import" && c.relation === "conflict");
  check("冲突候选进池", !!pcConf && pcConf.protected !== true, JSON.stringify(pcConf || {}));
  const oldRuleId = pcConf.matchId;
  const confRes = await confirmP0Candidate(mem3, pcConf.id);
  const oldRule = await mem3.store.get(oldRuleId);
  check("冲突确认旧条降 P3", Number(oldRule.priority) === 3, "priority=" + oldRule.priority);
  check("冲突确认旧条剥 iron", !(oldRule.tags || []).map((t) => String(t).toLowerCase()).includes("iron"), JSON.stringify(oldRule.tags));
  const rulesAfterConf = (await mem3.getMeta("meta:rules")) || [];
  check("冲突确认新条成为 P0", confRes.ok === true && rulesAfterConf.length === 1 && rulesAfterConf[0] !== oldRuleId, JSON.stringify(rulesAfterConf));

  // 15 保护条：默认拒绝替换，显式 replace 才允许
  const mem6 = openMemory({ projectDir: join(root, "proj6"), dataDir: join(root, "data6"), detectRoot: false });
  await mem6.add({ text: "使用中文回复", priority: 0, tags: ["iron"], source: "user-original", skipRuleScan: true, deferEmbed: true });
  const protPlan = await planP0Import(mem6, [{ text: "禁止使用中文回复" }]);
  await applyP0Plan(mem6, protPlan);
  const pcProt = (await listP0Candidates(mem6)).candidates.find((c) => c.source === "import" && c.relation === "conflict");
  check("保护条候选 protected=true", !!pcProt && pcProt.protected === true, JSON.stringify(pcProt || {}));
  const denied = await confirmP0Candidate(mem6, pcProt.id);
  check("保护条默认拒绝替换", denied.ok === false && denied.error === "protected-needs-replace", JSON.stringify(denied));
  const allowed = await confirmP0Candidate(mem6, pcProt.id, { replace: true });
  check("保护条显式 replace 成功", allowed.ok === true, JSON.stringify(allowed));

  // 16 预算：首条保留、第二条被截断
  const budget = estimateP0Injection([{ title: "长规则", text: "x".repeat(4000) }, { title: "第二条", text: "y" }], { p0BudgetTokens: 50 });
  check("预算首条保留", budget.included === 1, JSON.stringify({ included: budget.included, tokens: budget.tokens }));
  check("预算超限标记", budget.over === true && budget.notInjected.length === 1, JSON.stringify({ over: budget.over, not: budget.notInjected.length }));

  // 17 作用域：全局/项目各自落对
  const mem7 = openMemory({ projectDir: join(root, "proj7"), dataDir: join(root, "data7"), detectRoot: false });
  const scopePlan = await planP0Import(mem7, [
    { text: "全局规则甲", scope: "global" },
    { text: "项目规则乙", scope: "project" },
  ]);
  await applyP0Plan(mem7, scopePlan);
  const scopeRules = (await mem7.getMeta("meta:rules")) || [];
  const scopeRecords = await Promise.all(scopeRules.map((id) => mem7.store.get(id)));
  const globalRec = scopeRecords.find((r) => r && r.text === "全局规则甲");
  const projRec = scopeRecords.find((r) => r && r.text === "项目规则乙");
  check("全局 P0 scope=global", !!globalRec && globalRec.scope === "global");
  check("项目 P0 scope=project", !!projRec && projRec.scope === "project");

  // 22 池满：重复自动合并、冲突 skip、普通暂存不增长
  const mem5 = openMemory({ projectDir: join(root, "proj5"), dataDir: join(root, "data5"), detectRoot: false });
  await mem5.add({ text: "使用中文回复", priority: 0, tags: ["iron"], skipRuleScan: true, deferEmbed: true });
  const pool = Array.from({ length: 200 }, (_, i) => ({ id: "pending:pool" + i, text: "x" + i, matchId: "none", relation: "duplicate", excerpt: "x" + i }));
  await mem5.store.transaction((tx) => tx.set("meta:p0:pending", pool));
  const fullPlan = await planP0Import(mem5, [{ text: "必须使用中文回复" }, { text: "禁止使用中文回复" }]);
  check("池满被识别", fullPlan.poolFull === true && fullPlan.pool === 200, JSON.stringify({ pool: fullPlan.pool, full: fullPlan.poolFull }));
  const fullStats = await applyP0Plan(mem5, fullPlan);
  check("池满重复自动合并", fullStats.merged >= 1, JSON.stringify(fullStats));
  check("池满冲突 skip", fullStats.poolFullSkipped >= 1, JSON.stringify(fullStats));
  check("池满暂存不增长", (await countPending(mem5)) === 200, "pending=" + (await countPending(mem5)));

  // 18 confirm all 不自动确认导入冲突
  const mem8 = openMemory({ projectDir: join(root, "proj8"), dataDir: join(root, "data8"), detectRoot: false });
  const old8 = await mem8.add({ text: "使用中文回复", priority: 0, tags: ["iron"], skipRuleScan: true, deferEmbed: true });
  await mem8.store.transaction((tx) =>
    tx.set("meta:p0:pending", [
      { id: "pending:dup8", text: "必须使用中文回复", relation: "duplicate", matchId: old8.id, excerpt: "必须使用中文回复" },
      { id: "pending:conf8", text: "禁止使用中文回复", relation: "conflict", matchId: old8.id, excerpt: "禁止使用中文回复" },
    ]),
  );
  await confirmP0Candidate(mem8, "all");
  const left8 = (await listP0Candidates(mem8)).candidates;
  check("confirm all 处理重复", !left8.some((c) => c.id === "pending:dup8"), JSON.stringify(left8.map((c) => c.id)));
  check("confirm all 不含冲突", left8.some((c) => c.id === "pending:conf8"), JSON.stringify(left8.map((c) => c.id)));

  // 23 CLI import-bundle 默认导 P0 / --without-p0 关闭
  const memSrc = openMemory({ projectDir: join(root, "proj-src"), dataDir: join(root, "data-src"), detectRoot: false });
  await memSrc.add({ text: "使用中文回复", priority: 0, tags: ["iron"], skipRuleScan: true, deferEmbed: true });
  await memSrc.add({ text: "普通记录 CLI", kind: "note", priority: 4 });
  const srcZip = join(root, "cli-src.zip");
  const { exportBundle: exportBundleTest } = await import("../engine/bundle.mjs");
  exportBundleTest(memSrc, srcZip, await memSrc.dumpAll(), { source: "test" });
  const cliPath = join(process.cwd(), "engine", "cli.mjs");
  const runCli = (args) => spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
  const parseCliJson = (r) => {
    const s = String(r.stdout || "");
    const i = s.indexOf("{");
    return i >= 0 ? JSON.parse(s.slice(i)) : {};
  };
  const dataA = join(root, "cli-data-a");
  const projA = join(root, "cli-proj-a");
  const rA = runCli(["import-bundle", "--bundle", srcZip, "--data-dir", dataA, "--project", projA, "--json"]);
  const jA = parseCliJson(rA);
  check("CLI 默认导 P0", rA.status === 0 && jA.stats && jA.stats.p0 && jA.stats.p0.written >= 1, JSON.stringify(jA.stats || {}));
  const dataB = join(root, "cli-data-b");
  const projB = join(root, "cli-proj-b");
  const rB = runCli(["import-bundle", "--bundle", srcZip, "--data-dir", dataB, "--project", projB, "--without-p0", "--json"]);
  const jB = parseCliJson(rB);
  check("CLI --without-p0 关闭 P0", rB.status === 0 && jB.stats && jB.stats.p0 === null, JSON.stringify(jB.stats || {}));

  // 19 deferEmbed：批量写入后可用 backfillVectors 补全
  const memV = openMemory({ projectDir: join(root, "proj-v"), dataDir: join(root, "data-v"), detectRoot: false });
  await memV.add({ text: "向量补全样本 V-1", kind: "note", deferEmbed: true });
  const bf = await memV.backfillVectors({ limit: 5 });
  check("deferEmbed 后 backfill 可调用", bf && typeof bf.remaining === "number", JSON.stringify(bf));

  // 20 P0 200×200 比对性能
  const mem9 = openMemory({ projectDir: join(root, "proj9"), dataDir: join(root, "data9"), detectRoot: false });
  await mem9.store.transaction((tx) => {
    const rules = [];
    for (let i = 0; i < 200; i++) {
      const id = "mem:perf" + i;
      tx.set(id, { v: 2, id, ts: Date.now(), scope: "global", projectID: "global", kind: "fact", priority: 0, title: "规则" + i, text: "规则" + i, tags: ["iron"], source: "test", agents: [] });
      rules.push(id);
    }
    tx.set("meta:rules", rules);
  });
  const imports200 = Array.from({ length: 200 }, (_, i) => ({ text: "规则" + i, scope: "global" }));
  const t0 = Date.now();
  const perf = await planP0Import(mem9, imports200);
  const perfMs = Date.now() - t0;
  check("P0 200×200 比对在预算内", perfMs < 5000 && perf.duplicate.length === 200, "ms=" + perfMs + " dup=" + perf.duplicate.length);
} catch (err) {
  fail++;
  console.log("FAIL  测试异常  " + String(err && err.stack ? err.stack : err));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log(fail ? "\nTRANSFER B1 FAIL " + fail : "\nTRANSFER B1 OK");
process.exit(fail === 0 ? 0 : 1);
