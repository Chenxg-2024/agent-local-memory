// Author: Ansel Chen
// F2：宿主注入/goal 续跑提示过滤（共享判定 + local-memory.ts 双重拒绝 + 正反例）。
import { readFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { isHostInjectedText, hostInjectedReason } from "../engine/auto-capture-policy.mjs";
import { JournalStore } from "../engine/shard.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(HERE, "fixtures", "injected-samples.json"), "utf8"));
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };

const badShare = fx.injected.filter((x) => !isHostInjectedText(x.text));
check("共享判定拒绝全部注入样本 (" + fx.injected.length + ")", badShare.length === 0, badShare.map((x) => x.id).join(","));
const falsePos = fx.normal.filter((x) => isHostInjectedText(x.text));
check("共享判定不误杀正常用户文本 (" + fx.normal.length + ")", falsePos.length === 0, falsePos.map((x) => x.id).join(","));
const badReason = fx.injected.filter((x) => !hostInjectedReason(x.text));
check("hostInjectedReason 返回非空原因", badReason.length === 0, badReason.map((x) => x.id).join(","));
const badHook = fx.injected.filter((x) => !pluginHooks.isHostInjectedText(x.text));
check("local-memory.ts __olmTestHooks.isHostInjectedText 使用共享判定", badHook.length === 0, badHook.map((x) => x.id).join(","));
const hookFalsePos = fx.normal.filter((x) => pluginHooks.isHostInjectedText(x.text));
check("local-memory.ts 判定不误杀正常文本", hookFalsePos.length === 0, hookFalsePos.map((x) => x.id).join(","));

const src = readFileSync(join(HERE, "..", "local-memory.ts"), "utf8");
check("local-memory.ts 导入共享判定（isHostInjectedTextShared）", /import\s*\{[^}]*isHostInjectedText\s+as\s+isHostInjectedTextShared/.test(src) || src.includes("isHostInjectedTextShared"));
check("addEntry 对自动捕获 note 做二次拒绝（拒绝日志标记 + capture.rejected 审计事件）", src.includes("自动捕获拒绝：宿主注入文本") && src.includes("capture.rejected") && /safeTags\.some\(\(t\) => String\(t\)\.toLowerCase\(\) === "auto-capture"\)/.test(src));
check("local-memory.ts 本地 isHostInjectedText 委托共享判定", /function isHostInjectedText\(text\)\s*\{[^}]*isHostInjectedTextShared/.test(src));

// F2 P2-1：addEntry / captureUserMessages 行为测试（mock ctx，不碰真实库）
const tmpCtxBase = mkdtempSync(join(tmpdir(), "inj-behav-"));
try {
  const projDir = join(tmpCtxBase, "proj");
  mkdirSync(projDir, { recursive: true });
  const mkCtx = () => {
    const m = new Map();
    return {
      map: m,
      storage: {
        get: async (k) => m.get(k),
        set: async (k, v) => { m.set(k, v); return true; },
        remove: async (k) => { m.delete(k); return true; },
      },
      location: { directory: projDir },
      options: { autoCapture: "all", isolate: true },
    };
  };
  const recKeys = (ctx) => [...ctx.map.keys()].filter((k) => k.startsWith("mem:"));
  const goalText = "Continue working toward the active goal.\n<untrusted_objective>清理磁盘</untrusted_objective>";
  const ctx1 = mkCtx();
  const r1 = await pluginHooks.addEntry(ctx1, { kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + 86400000, tags: ["auto-capture"], text: goalText, title: "goal" });
  check("F2 P2-1 行为：addEntry 二次拒绝 auto-capture 注入文本（不落库）", r1 === undefined && recKeys(ctx1).length === 0, "keys=" + recKeys(ctx1).length);
  const rOk = await pluginHooks.addEntry(ctx1, { kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + 86400000, tags: ["auto-capture"], text: "客户确认华东区九月铺货计划延后到十月执行，渠道口径只按线上统计。", title: "铺货计划" });
  check("F2 P2-1 行为：addEntry 正常 auto-capture 文本仍可写入", !!rOk && recKeys(ctx1).length === 1, "keys=" + recKeys(ctx1).length);
  const ctx2 = mkCtx();
  await pluginHooks.captureUserMessages(ctx2, "s-inj-1", [goalText, "客户确认华东区九月铺货计划延后到十月执行，渠道口径只按线上统计。"]);
  const keys2 = recKeys(ctx2);
  const recs2 = keys2.map((k) => ctx2.map.get(k));
  check("F2 P2-1 行为：captureUserMessages 过滤 goal 注入、仅捕获正常消息", keys2.length === 1 && !!recs2[0] && recs2[0].kind === "note" && String(recs2[0].text).includes("铺货计划") && !JSON.stringify(recs2).includes("active goal") && Array.isArray(recs2[0].tags) && recs2[0].tags.includes("auto-capture"), "n=" + keys2.length);
  const ctx3 = mkCtx();
  await pluginHooks.captureUserMessages(ctx3, "s-inj-2", ['<shell id="sh_x" state="completed" command="ls">ok</shell>']);
  check("F2 P2-1 行为：captureUserMessages 过滤 shell 包装注入（0 写入）", recKeys(ctx3).length === 0, "n=" + recKeys(ctx3).length);
} finally {
  try { rmSync(tmpCtxBase, { recursive: true, force: true }); } catch {}
}

// 沙盘：cleanup-injected-captures.mjs dry-run/apply 在临时 dataDir/repo 清理误捕获并保留正常记录（不碰真实库）
const tmpBase = mkdtempSync(join(tmpdir(), "inj-clean-"));
try {
  const tmpData = join(tmpBase, "data");
  const tmpRepo = join(tmpBase, "repo");
  mkdirSync(tmpData, { recursive: true });
  mkdirSync(tmpRepo, { recursive: true });
  const st = new JournalStore(join(tmpData, "memory"));
  await st.ensureLoaded();
  const now = Date.now();
  const mk = (id, kind, text, tags) => ({ v: 2, id, ts: now, scope: "project", projectID: "p1", sessionID: "s1", kind, priority: 4, ephemeral: false, expiresAt: 0, title: String(text).slice(0, 40), text, tags: tags || [], source: "test" });
  await st.transaction((tx) => {
    tx.set("mem:keep1", mk("mem:keep1", "note", "正常项目记忆：客户口径只按线上统计。", []));
    tx.set("mem:bad1", mk("mem:bad1", "note", "Continue working toward the active goal.\n<untrusted_objective>x</untrusted_objective>", ["auto-capture"]));
    tx.set("mem:bad2", mk("mem:bad2", "user", "The user resumed the goal.", ["auto-capture"]));
  });
  st.flush();
  st.compact();
  const tool = join(HERE, "..", "tools", "cleanup-injected-captures.mjs");
  const r0 = spawnSync(process.execPath, [tool, "--data-dir", tmpData, "--repo-root", tmpRepo], { encoding: "utf8", timeout: 60000 });
  let j0 = null; try { j0 = JSON.parse(String(r0.stdout || "").trim().split(/\r?\n/).pop()); } catch {}
  check("沙盘 cleanup dry-run 命中 2 条且不改库", r0.status === 0 && j0 && j0.matched === 2 && j0.beforeTotal === 3, String(r0.stdout || r0.stderr || "").slice(-200));
  const r1 = spawnSync(process.execPath, [tool, "--data-dir", tmpData, "--repo-root", tmpRepo, "--apply"], { encoding: "utf8", timeout: 60000 });
  let j1 = null; try { j1 = JSON.parse(String(r1.stdout || "").trim().split(/\r?\n/).pop()); } catch {}
  const receipt = join(tmpRepo, "output", "cleanup-injected-20261226.json");
  const backupShard = join(tmpRepo, "history", "archive", "pre-1.6.0-ux-fix-migration", "memory.shard");
  check("沙盘 cleanup apply 删除 2 条、保留正常 1 条、残留 0、备份与回执落盘", r1.status === 0 && j1 && j1.removed === 2 && j1.afterTotal === 1 && j1.remaining === 0 && existsSync(receipt) && existsSync(backupShard), String(r1.stdout || r1.stderr || "").slice(-200));
  const st2 = new JournalStore(join(tmpData, "memory"));
  await st2.ensureLoaded();
  const left = [...st2.map.keys()].filter((k) => k.startsWith("mem:"));
  check("沙盘 cleanup 后仅剩 keep1", left.length === 1 && left[0] === "mem:keep1", left.join(","));
} finally {
  try { rmSync(tmpBase, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "INJECTED CAPTURE FILTER OK" : "INJECTED CAPTURE FILTER FAIL " + fail);
process.exitCode = fail ? 1 : 0;
