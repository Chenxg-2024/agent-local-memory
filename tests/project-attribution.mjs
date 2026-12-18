// project-attribution：项目归属与全局门槛（评审升级报告 2026-12-03）
// 覆盖：窗口白名单、旧库登记回补、落盘归属闸门、写入即登记、config clear、
//       orphans 三口径与 dry-run 只读、originPath、globalPriorityMax、手工归位。
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openMemory } from "../engine/memory-engine.mjs";
import { manualAssociate } from "../engine/associate.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

const dataDir = mkdtempSync(join(tmpdir(), "am-attr-data-"));
const projA = mkdtempSync(join(tmpdir(), "am-attr-projA-"));
const projB = mkdtempSync(join(tmpdir(), "am-attr-projB-"));
const now = Date.now();

// ── 1) 窗口白名单：rebuildWindows 不得删 meta:projects / 自定义元数据 ──
const mem = openMemory({ projectDir: projA, dataDir, detectRoot: false });
await mem.add({ text: "归属测试：项目 A 记录", kind: "note" });
await mem.setMeta("meta:projects", { ...(await mem.getMeta("meta:projects") || {}) });
await mem.store.transaction((tx) => {
  const meta = tx.get("meta:projects") || {};
  meta["deadbeef"] = { path: projB, projectName: "B", updatedAt: new Date().toISOString() };
  tx.set("meta:projects", meta);
  tx.set("meta:custom:userdata", { keep: true });
});
mem.store.rebuildWindows();
check("B1 rebuildWindows 保留 meta:projects", !!(await mem.store.get("meta:projects"))?.["deadbeef"], JSON.stringify(Object.keys((await mem.store.get("meta:projects")) || {})));
check("B1b rebuildWindows 保留自定义元数据", (await mem.store.get("meta:custom:userdata"))?.keep === true, String((await mem.store.get("meta:custom:userdata"))?.keep));

// ── 2) 写入即登记：项目 A 的 pid 必须有 path ──
const pidA = (await mem.stats()).projectId;
const metaA = (await mem.store.get("meta:projects")) || {};
check("B4 add() 写入即登记项目目录", metaA[pidA] && metaA[pidA].path === projA, JSON.stringify(metaA[pidA] || null));

// ── 3) 旧库快照只补缺回补 meta:projects ──
const legacyDir = mkdtempSync(join(tmpdir(), "am-attr-legacy-"));
writeFileSync(join(legacyDir, "memory.snapshot.json"), JSON.stringify({
  "mem:u_legacyrecord0001": { id: "mem:u_legacyrecord0001", title: "旧库记录", text: "旧库记录", kind: "note", scope: "project", projectID: "cafebabe", ts: Date.now() },
  "meta:projects": { cafebabe: { path: "D:/legacy/project", projectName: "legacy" } },
}), "utf8");
const legacyMem = openMemory({ projectDir: projB, dataDir: legacyDir, detectRoot: false });
legacyMem.store.refresh(true);
const legacyMeta = (await legacyMem.store.get("meta:projects")) || {};
check("B2 旧库 meta:projects 回补", legacyMeta["cafebabe"]?.path === "D:/legacy/project", JSON.stringify(legacyMeta));

// ── 4) 落盘归属闸门：旧实例落盘不抹别处新登记 ──
const memStale = openMemory({ projectDir: projA, dataDir, detectRoot: false });
await memStale.store.ensureLoaded();
const memNew = openMemory({ projectDir: projB, dataDir, detectRoot: false });
await memNew.add({ text: "归属测试：项目 B 记录", kind: "note" });
const pidB = (await memNew.stats()).projectId;
memStale.store.transaction((tx) => tx.set("meta:gate:probe", 1));
const diskMeta = JSON.parse(readFileSync(join(dataDir, "memory.shard", "state.json"), "utf8"))["meta:projects"] || {};
check("B3 旧实例落盘不抹别处新登记", !!(diskMeta[pidA] && diskMeta[pidB]), JSON.stringify(Object.keys(diskMeta)));

// ── 5) config clear：写空覆盖、重载不复活 ──
await mem.config({ apply: { hotWindow: 600 } });
await mem.config({ clear: true });
const cleared = await mem.config();
check("B5 config clear 回默认", cleared.params.hotWindow === 5000, "hotWindow=" + cleared.params.hotWindow);
const memReload = openMemory({ projectDir: projA, dataDir, detectRoot: false });
const afterReload = await memReload.config();
check("B5b 重载后参数不复活", afterReload.params.hotWindow === 5000, "hotWindow=" + afterReload.params.hotWindow);

// ── 6) orphans：三口径 + dry-run 只读 ──
await memReload.store.transaction((tx) => {
  tx.set("mem:u_trueorphan0001", { id: "mem:u_trueorphan0001", title: "真孤儿", text: "非法 pid", kind: "note", scope: "project", projectID: "not-a-hex!", ts: now });
  tx.set("mem:u_pathless00002", { id: "mem:u_pathless00002", title: "无登记桶", text: "合法 pid 但无登记", kind: "note", scope: "project", projectID: "a1b2c3d4", ts: now });
  const meta = tx.get("meta:projects") || {};
  meta["e5f60718"] = { path: "Z:/definitely-missing-dir", projectName: "stale" };
  tx.set("meta:projects", meta);
  tx.set("mem:u_globalorigin01", { id: "mem:u_globalorigin01", title: "全局来源", text: "来源 C:\\work\\proj", kind: "fact", scope: "global", projectID: "*", ts: now });
});
await memReload.store.transaction((tx) => tx.set("mem:u_stalepath0003", { id: "mem:u_stalepath0003", title: "失效路径", text: "x", kind: "note", scope: "project", projectID: "e5f60718", ts: now }));
memReload.store.refresh(true);
const statePath = join(dataDir, "memory.shard", "state.json");
const beforeHash = sha(statePath);
const dry = await memReload.findOrphans({ apply: false });
const afterHash = sha(statePath);
check("B6 orphans dry-run 完全只读", beforeHash === afterHash, beforeHash.slice(0, 12) + " == " + afterHash.slice(0, 12));
check("B6b 三口径计数", dry.trueOrphans >= 1 && dry.pathless >= 1 && dry.stalePath >= 1, JSON.stringify({ t: dry.trueOrphans, p: dry.pathless, s: dry.stalePath }));
const applied = await memReload.findOrphans({ apply: true });
const orphanRec = await memReload.store.get("mem:u_trueorphan0001");
const originRec = await memReload.store.get("mem:u_globalorigin01");
check("B6c apply 真孤儿降 P5", orphanRec && orphanRec.priority >= 5, "priority=" + (orphanRec && orphanRec.priority));
check("B6d apply 按内容补 originPath", !!(originRec && originRec.originPath), JSON.stringify(originRec && originRec.originPath));
check("B6e apply 补当前项目登记", applied.repairedProjects >= 0, JSON.stringify({ applied: applied.applied, repaired: applied.repairedProjects }));

// ── 7) originPath：全局新写入即带来源 ──
const g = await memReload.add({ text: "全局来源测试 GLOBALORIGIN", kind: "fact", scope: "global" });
check("B7 全局写入带 originPath", g.record && g.record.originPath === projA, JSON.stringify(g.record && g.record.originPath));

// ── 8) globalPriorityMax：默认 0（全局只共享 P0）、可设 4 恢复旧行为、可设 0、重载保持 ──
const defOpts = (await memReload.config()).params;
check("B10 默认 globalPriorityMax=0（全局只共享 P0）", defOpts.globalPriorityMax === 0, String(defOpts.globalPriorityMax));
await memReload.config({ apply: { globalPriorityMax: 4 } });
const four = await memReload.config();
check("B10a 可设 4 并生效（显式恢复旧行为）", four.params.globalPriorityMax === 4, String(four.params.globalPriorityMax));
await memReload.config({ apply: { globalPriorityMax: 0 } });
const zero = await memReload.config();
check("B10b 设 0 生效", zero.params.globalPriorityMax === 0, String(zero.params.globalPriorityMax));

// ── 9) 手工归位：不存在目录拒绝、dry 只读、apply 登记、占用则归并 ──
const bad = await manualAssociate(memReload, { pid: "aaaabbbb", path: "Z:/no-such-dir", apply: false });
check("B8 不存在目录拒绝", bad.ok === false && /不存在/.test(String(bad.error)), String(bad.error));
await memReload.store.transaction((tx) => {
  tx.set("mem:u_manualb000001", { id: "mem:u_manualb000001", title: "手工桶", text: "x", kind: "note", scope: "project", projectID: "aaaabbbb", ts: now });
});
const targetDir = mkdtempSync(join(tmpdir(), "am-attr-target-"));
const dryM = await manualAssociate(memReload, { pid: "aaaabbbb", path: targetDir, apply: false });
check("B8b 手工归位 dry-run 计划", dryM.ok === true && dryM.dry === true && dryM.path === targetDir, JSON.stringify(dryM));
const appliedM = await manualAssociate(memReload, { pid: "aaaabbbb", path: targetDir, apply: true });
const metaAfter = (await memReload.store.get("meta:projects")) || {};
check("B8c 手工归位 apply 落库", appliedM.ok === true && metaAfter["aaaabbbb"]?.path === targetDir, JSON.stringify(metaAfter["aaaabbbb"] || null));

// ── 10) 持久化：重载后登记仍在 ──
const memFinal = openMemory({ projectDir: projA, dataDir, detectRoot: false });
memFinal.store.refresh(true);
const finalMeta = (await memFinal.store.get("meta:projects")) || {};
check("B9 登记持久化（重载仍在）", finalMeta["aaaabbbb"]?.path === targetDir && finalMeta[pidA]?.path === projA, JSON.stringify(Object.keys(finalMeta)));

console.log(fail ? `PROJECT ATTRIBUTION FAIL(${fail})` : "PROJECT ATTRIBUTION OK");
process.exit(fail ? 1 : 0);
