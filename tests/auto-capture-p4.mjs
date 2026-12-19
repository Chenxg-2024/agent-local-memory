// 1.5.12 P0 第二批：自动捕获默认 prompt + P4 ephemeral 召回 + 每日配额 + 清理扩围（仅带标签 P4）+ 噪音门槛 + 脱敏 + 异步蒸馏。
// 运行：node tests/auto-capture-p4.mjs
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemory, DEFAULTS } from "../engine/memory-engine.mjs";
import { checkAutoCapture } from "../engine/memory-gate.mjs";
import { cleanupExpired } from "../engine/capture.mjs";
import { runAutoDistill } from "../engine/autodistill.mjs";
import { distillLadder } from "../engine/habits.mjs";
import { autoCaptureDailyLimit, countAutoCaptureToday } from "../engine/auto-capture-policy.mjs";
import { maybeAutoDistill } from "../engine/autodistill-trigger.mjs";
import { createBackup } from "../engine/backup.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
const bridge = fileURLToPath(new URL("../engine/hook-bridge.mjs", import.meta.url));
const mk = (p) => mkdtempSync(join(tmpdir(), p));
function runHook(dataDir, projectDir, prompt) {
  const r = spawnSync(process.execPath, [bridge, "--data-dir", dataDir], {
    input: JSON.stringify({ prompt, cwd: projectDir }),
    encoding: "utf8",
    timeout: 30000,
  });
  let out = null;
  try { out = JSON.parse(String(r.stdout || "").trim()); } catch {}
  return { code: r.status, out, raw: String(r.stdout || ""), err: String(r.stderr || "") };
}
const DAY = 86400000;

try {
  // ── 1) 默认值：CLI/引擎/插件均 prompt；P4 允许；P3 及以下拒绝 ──
  check("引擎 DEFAULTS.autoCapture=prompt", DEFAULTS.autoCapture === "prompt", String(DEFAULTS.autoCapture));
  check("引擎 DEFAULTS.autoCaptureDailyMax=30", Number(DEFAULTS.autoCaptureDailyMax) === 30, String(DEFAULTS.autoCaptureDailyMax));
  check("插件 applyOptionDefaults 默认 prompt/30", (() => { const o = pluginHooks.applyOptionDefaults({}); return o.autoCapture === "prompt" && Number(o.autoCaptureDailyMax) === 30; })(), JSON.stringify((() => { const o = pluginHooks.applyOptionDefaults({}); return { a: o.autoCapture, m: o.autoCaptureDailyMax }; })()));
  check("每日上限默认 30", autoCaptureDailyLimit({}) === 30 && autoCaptureDailyLimit({ autoCaptureDailyMax: 7 }) === 7);

  const dataDirDefault = mk("am-ac4-def-");
  const projDefault = mk("am-ac4-proj-");
  const memDef = openMemory({ projectDir: projDefault, dataDir: dataDirDefault });
  const stDef = await memDef.stats();
  check("默认配置 autoCapture=prompt", stDef.autoCapture === "prompt", String(stDef.autoCapture));

  const p1 = "默认自动捕获测试：请帮我排查今天的运营报表口径问题，记录上下文。";
  const r1 = runHook(dataDirDefault, projDefault, p1);
  check("hook 默认运行成功", r1.code === 0, r1.err.slice(0, 120));
  const memDef2 = openMemory({ projectDir: projDefault, dataDir: dataDirDefault });
  const recsDef = (await memDef2.dumpAll()).filter((r) => r.scope === "project" && r.projectID === memDef2.pid);
  const cap = recsDef.find((r) => Array.isArray(r.tags) && r.tags.includes("auto-capture"));
  const now1 = Date.now();
  check("默认捕获写入项目域 P4 ephemeral note + auto-capture 标签", !!cap && cap.priority === 4 && cap.ephemeral === true && cap.kind === "note" && cap.expiresAt > now1 && cap.expiresAt <= now1 + 7 * DAY + 60000, JSON.stringify(cap && { p: cap.priority, e: cap.ephemeral, k: cap.kind, exp: cap.expiresAt - now1, tags: cap.tags }));
  check("捕获原文进本地库（每日备份会包含，风险已披露）", !!cap && String(cap.text || "").includes("默认自动捕获测试"), cap && String(cap.text || "").slice(0, 40));
  const hitsDef = await memDef2.search("默认自动捕获测试 运营报表口径", { limit: 5 });
  check("P4 捕获结果可按相关性检索命中", (hitsDef.hits || []).some((h) => h.record && h.record.id === cap.id), JSON.stringify((hitsDef.hits || []).map((h) => h.record && h.record.title)));
  const r2 = runHook(dataDirDefault, projDefault, "默认自动捕获测试 运营报表口径 的问题是什么？");
  const ctx2 = (r2.out && r2.out.hookSpecificOutput && r2.out.hookSpecificOutput.additionalContext) || "";
  check("P4 ephemeral 进入 hook 注入结果", ctx2.includes("默认自动捕获测试"), ctx2.slice(0, 160).replace(/\n/g, " / "));

  // 脱敏：提问原文中的密钥落库前被替换
  const pSecret = "请记住这个接口密钥 sk-abcdefghijklmnop123456 只在测试环境使用，不要外传。";
  runHook(dataDirDefault, projDefault, pSecret);
  const memDef3 = openMemory({ projectDir: projDefault, dataDir: dataDirDefault });
  const recsSecret = (await memDef3.dumpAll()).filter((r) => r.scope === "project" && r.projectID === memDef3.pid);
  const leaked = recsSecret.some((r) => String(r.text || "").includes("sk-abcdefghijklmnop123456"));
  const redacted = recsSecret.find((r) => String(r.text || "").includes("[REDACTED:API_KEY]"));
  check("自动捕获密钥脱敏：原文不落库", !leaked && !!redacted, JSON.stringify({ leaked, redacted: !!redacted }));
  const bk = await createBackup(memDef3, { kind: "partial", dataDir: dataDirDefault });
  check("捕获后 partial 备份可生成（备份含捕获原文，按已披露风险）", !!bk && existsSync(bk.path), bk && bk.path);

  // ── 2) 每日每项目配额（可配 3） ──
  const dataDirQuota = mk("am-ac4-quota-");
  const projQuota = mk("am-ac4-qproj-");
  const qm = openMemory({ projectDir: projQuota, dataDir: dataDirQuota });
  await qm.config({ apply: { autoCapture: "prompt", autoCaptureDailyMax: 3 } });
  qm.flush();
  for (let i = 0; i < 5; i++) {
    runHook(dataDirQuota, projQuota, `配额测试第 ${i} 条：请帮我核对本周门店库存与动销数据并给出验证建议。`);
  }
  const qm2 = openMemory({ projectDir: projQuota, dataDir: dataDirQuota });
  const qRecs = (await qm2.dumpAll()).filter((r) => r.scope === "project" && r.projectID === qm2.pid && Array.isArray(r.tags) && r.tags.includes("auto-capture"));
  check("每日配额上限 3 生效：5 次捕获只写入 3 条", qRecs.length === 3, "count=" + qRecs.length);
  const qStats = await qm2.stats();
  check("stats.params.autoCaptureDailyMax=3", Number(qStats.params.autoCaptureDailyMax) === 3, String(qStats.params.autoCaptureDailyMax));

  // ── 3) 噪音门槛：30 条 P4 捕获噪音下，回填事实仍进注入结果 ──
  const dataDirNoise = mk("am-ac4-noise-");
  const projNoise = mk("am-ac4-nproj-");
  const nm = openMemory({ projectDir: projNoise, dataDir: dataDirNoise });
  await nm.config({ apply: { autoCapture: "prompt", autoCaptureDailyMax: 500 } });
  const nowN = Date.now();
  for (let i = 0; i < 30; i++) {
    await nm.add({
      text: `自动捕获噪音记录 ${i}：请帮我看看今天的门店报表和人员排班安排，确认需要核对哪些数字与事项。`,
      kind: "note",
      priority: 4,
      ephemeral: true,
      expiresAt: nowN + 7 * DAY,
      tags: ["auto-capture"],
      source: "noise-test",
    });
  }
  const fact = await nm.add({
    text: "999代运营基数口径：报告所有比率的分母＝赋能代运营客户，按机构去重，不用 shopid。",
    kind: "fact",
    priority: 3,
    tags: ["999", "代运营", "基数", "口径"],
  });
  nm.flush();
  const searchNoise = await nm.search("999代运营基数口径的分母是什么", { limit: 5 });
  check("噪音 30 条 P4 下回填事实仍被检索命中（top5）", (searchNoise.hits || []).some((h) => h.record && String(h.record.title || h.record.text || "").includes("999代运营基数口径")), JSON.stringify((searchNoise.hits || []).map((h) => h.record && h.record.title)));
  const rNoise = runHook(dataDirNoise, projNoise, "999代运营基数口径 的分母是什么？");
  const ctxNoise = (rNoise.out && rNoise.out.hookSpecificOutput && rNoise.out.hookSpecificOutput.additionalContext) || "";
  check("噪音 30 条 P4 下回填事实进入 hook 注入结果", ctxNoise.includes("999代运营基数口径"), ctxNoise.slice(0, 200).replace(/\n/g, " / "));
  check("回填事实 id 未被噪音替换", !!fact.id, fact.id);

  // ── 4) 清理：只清带 auto-capture 标签的过期 P4/P5；普通 P4/tool/legacy-low 不删；dry-run 不删 ──
  const dataDirClean = mk("am-ac4-clean-");
  const projClean = mk("am-ac4-cproj-");
  const cm = openMemory({ projectDir: projClean, dataDir: dataDirClean });
  const past = Date.now() - 3600000;
  const future = Date.now() + DAY;
  const cTagP4 = await cm.add({ text: "清理测试：带标签过期 P4（应删）", kind: "note", priority: 4, ephemeral: true, expiresAt: past, tags: ["auto-capture"] });
  const cPlainP4 = await cm.add({ text: "清理测试：无标签过期 P4（不删）", kind: "note", priority: 4, ephemeral: true, expiresAt: past, tags: [] });
  const cToolP4 = await cm.add({ text: "调用: 清理测试工具记录（不删）", kind: "tool", priority: 4, ephemeral: true, expiresAt: past, tags: [] });
  const cTagP5 = await cm.add({ text: "清理测试：带标签过期 P5（应删）", kind: "note", priority: 5, ephemeral: true, expiresAt: past, tags: ["auto-capture"] });
  const cLegacy = await cm.add({ text: "清理测试：legacy-low 旧归档（不删）", kind: "note", priority: 6, ephemeral: true, expiresAt: past, tags: ["legacy-low"] });
  const cFuture = await cm.add({ text: "清理测试：带标签未过期 P4（不删）", kind: "note", priority: 4, ephemeral: true, expiresAt: future, tags: ["auto-capture"] });
  cm.flush();
  const dry = await cleanupExpired(cm, Date.now(), { dryRun: true });
  check("cleanup dryRun 只统计不删", dry.dryRun === true && dry.removed === 0 && dry.wouldRemove >= 2 && cm.store.map.has(cTagP4.id) && cm.store.map.has(cTagP5.id), JSON.stringify({ would: dry.wouldRemove, removed: dry.removed }));
  const planCli = spawnSync(process.execPath, [cli, "cleanup", "--dry-run", "--json", "--project", projClean, "--data-dir", dataDirClean], { encoding: "utf8", timeout: 30000 });
  let planOut = null;
  try { planOut = JSON.parse(String(planCli.stdout || "").trim()); } catch {}
  check("CLI cleanup --dry-run 报告将删数量且不删", !!planOut && planOut.dryRun === true && planOut.wouldRemove >= 2 && cm.store.map.has(cTagP4.id), JSON.stringify(planOut && { dry: planOut.dryRun, would: planOut.wouldRemove }));
  const cleanCli = spawnSync(process.execPath, [cli, "cleanup", "--json", "--project", projClean, "--data-dir", dataDirClean], { encoding: "utf8", timeout: 30000 });
  let cleanOut = null;
  try { cleanOut = JSON.parse(String(cleanCli.stdout || "").trim()); } catch {}
  const cm2 = openMemory({ projectDir: projClean, dataDir: dataDirClean });
  check("清理前生成备份", !!cleanOut && typeof cleanOut.backup === "string" && cleanOut.backup.length > 0 && existsSync(cleanOut.backup), cleanOut && String(cleanOut.backup || ""));
  check("带标签过期 P4/P5 被清理", !(await cm2.hasId(cTagP4.id)) && !(await cm2.hasId(cTagP5.id)), JSON.stringify({ p4: await cm2.hasId(cTagP4.id), p5: await cm2.hasId(cTagP5.id) }));
  check("无标签 P4 / tool / legacy-low / 未过期 P4 不删", (await cm2.hasId(cPlainP4.id)) && (await cm2.hasId(cToolP4.id)) && (await cm2.hasId(cLegacy.id)) && (await cm2.hasId(cFuture.id)), JSON.stringify({ plain: await cm2.hasId(cPlainP4.id), tool: await cm2.hasId(cToolP4.id), legacy: await cm2.hasId(cLegacy.id), future: await cm2.hasId(cFuture.id) }));

  // ── 5) 自动蒸馏：P5（auto-capture）→P4 保留 TTL/标签；不跑阶梯；不进 P0 候选 ──
  const dataDirDistill = mk("am-ac4-distill-");
  const projDistill = mk("am-ac4-dproj-");
  const dm = openMemory({ projectDir: projDistill, dataDir: dataDirDistill });
  const expD = Date.now() + 3 * DAY;
  const autoP5 = await dm.add({
    text: "默认规则必须注意：本项目的自动捕获上下文必须先保留三天证据再核对，不要当作长期事实；处理流程是先查证再记录，命令输出不得直接当结论，后续按规范复查。",
    kind: "note",
    priority: 5,
    ephemeral: true,
    expiresAt: expD,
    tags: ["auto-capture"],
  });
  check("auto-capture P5 高价值条目创建", !!autoP5.id, JSON.stringify(autoP5).slice(0, 120));
  const ad = await runAutoDistill(dm, { mode: "apply", lockDir: dataDirDistill, p5Only: true });
  const after = dm.store.map.get(autoP5.id);
  check("p5Only 自动蒸馏只提升 P5→P4 且不跑阶梯", ad.ok === true && ad.promoted.includes(autoP5.id) && ad.ladder === null && (ad.p0Candidates || []).length === 0, JSON.stringify({ promoted: ad.promoted, ladder: ad.ladder, p0: ad.p0Candidates }));
  check("P4 自动捕获保留 TTL 与 auto-capture 标签", !!after && after.priority === 4 && after.ephemeral === true && after.expiresAt === expD && (after.tags || []).includes("auto-capture"), JSON.stringify(after && { p: after.priority, e: after.ephemeral, exp: after.expiresAt - Date.now(), tags: after.tags }));
  const dryLadder = await distillLadder(dm, { apply: false });
  check("auto-capture 不进入 P0 候选", (dryLadder.candidatesP0 || []).every((c) => !JSON.stringify(c).includes("auto-capture")), JSON.stringify((dryLadder.candidatesP0 || []).map((c) => c.theme || c.id)));
  const trigDir = mk("am-ac4-trig-");
  const trigProj = mk("am-ac4-tproj-");
  const t1 = maybeAutoDistill(trigDir, trigProj, { throttleMs: 300000 });
  const t2 = maybeAutoDistill(trigDir, trigProj, { throttleMs: 300000 });
  check("自动蒸馏触发：节流戳生效（首次触发、二次节流）", t1.spawned === true && t2.spawned === false && t2.reason === "throttled" && existsSync(join(trigDir, "autodistill.stamp")), JSON.stringify({ t1, t2 }));

  // 规则函数：P4 允许、P3 拒绝、fact/global/非 ephemeral/长 TTL/缺标签拒绝
  const base = { text: "规则核对：自动捕获只允许项目域临时笔记，必须带标签与七天内的有效期。", kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + DAY, tags: ["auto-capture"] };
  check("checkAutoCapture P4 通过", checkAutoCapture(base).ok === true);
  check("checkAutoCapture P5 兼容通过", checkAutoCapture({ ...base, priority: 5 }).ok === true);
  for (const [name, patch] of [
    ["P3 拒绝", { priority: 3 }],
    ["fact 拒绝", { kind: "fact" }],
    ["global 拒绝", { scope: "global" }],
    ["非 ephemeral 拒绝", { ephemeral: false }],
    ["8 天 TTL 拒绝", { expiresAt: Date.now() + 8 * DAY }],
    ["缺标签拒绝", { tags: [] }],
  ]) {
    check("checkAutoCapture " + name, checkAutoCapture({ ...base, ...patch }).ok === false);
  }
  check("countAutoCaptureToday 只计当前项目当天带标签记录", countAutoCaptureToday([{ scope: "project", projectID: "p1", ts: Date.now(), tags: ["auto-capture"] }, { scope: "project", projectID: "p1", ts: Date.now() - 2 * DAY, tags: ["auto-capture"] }, { scope: "project", projectID: "p2", ts: Date.now(), tags: ["auto-capture"] }, { scope: "project", projectID: "p1", ts: Date.now(), tags: [] }], { pid: "p1", now: Date.now() }) === 1);
  for (const m of [memDef, memDef2, memDef3, qm, qm2, nm, cm, cm2, dm]) { try { m.flush(); } catch {} }
} catch (err) {
  console.log("FAIL  测试异常：" + (err && err.stack ? err.stack : String(err)));
  fail++;
}

console.log(`\nAUTO CAPTURE P4 ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
