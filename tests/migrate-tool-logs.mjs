// Author: Ansel Chen
// F1/T103：migrate-tool-logs.mjs 沙盘（临时 dataDir/repo，不碰真实库）：dry-run 条件选取 / apply 迁移 / 幂等重跑修复窗口残留 / 已过期记录不续期 / tags 保留不截断。
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { JournalStore } from "../engine/shard.mjs";
import { isToolLogRecord, TOOL_LOG_TAG, TOOL_LAYER } from "../engine/tool-log-policy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, "..", "tools", "migrate-tool-logs.mjs");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const tmp = mkdtempSync(join(tmpdir(), "f1mig-"));
try {
  const data = join(tmp, "data"), repo = join(tmp, "repo");
  mkdirSync(data, { recursive: true }); mkdirSync(repo, { recursive: true });
  const st = new JournalStore(join(data, "memory"));
  await st.ensureLoaded();
  const now = Date.now();
  const oldExp = now - 5000;
  const manyTags = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10", "t11", "t12"];
  const mk = (id, kind, text, extra = {}) => ({ v: 2, id, ts: now, scope: "project", projectID: "p1", sessionID: "s1", kind, priority: 4, ephemeral: false, expiresAt: 0, title: text.slice(0, 20), text, tags: [], source: "test", ...extra });
  await st.transaction((tx) => {
    tx.set("mem:t1", mk("mem:t1", "tool", "调用: {}\n结果: a"));
    tx.set("mem:t2", mk("mem:t2", "tool", "调用: {}\n结果: b"));
    tx.set("mem:t3", mk("mem:t3", "tool", "调用: {}\n结果: c", { layer: TOOL_LAYER, ephemeral: true, expiresAt: now + 86400000, tags: [TOOL_LOG_TAG] }));
    tx.set("mem:t5", mk("mem:t5", "tool", "调用: {}\n结果: expired", { expiresAt: oldExp, tags: manyTags }));
    tx.set("mem:n1", mk("mem:n1", "note", "普通笔记一"));
    tx.set("mem:n2", mk("mem:n2", "note", "普通笔记二"));
    // 污染：旧窗口里混入 4 个 tool id
    tx.set("meta:recent:p:p1", ["mem:n1", "mem:n2", "mem:t1", "mem:t2", "mem:t3", "mem:t5"]);
    tx.set("meta:count:p:p1", 6);
  });
  st.flush(); st.compact();

  const run = (args) => {
    const r = spawnSync(process.execPath, [TOOL, "--data-dir", data, "--repo-root", repo, ...args], { encoding: "utf8", timeout: 60000 });
    let j = null; try { j = JSON.parse(String(r.stdout || "").trim().split(/\r?\n/).pop()); } catch {}
    return { r, j };
  };

  const { r: r0, j: j0 } = run([]);
  check("dry-run：仅匹配未迁移 tool=3（已标记 t3 不算），不落备份", r0.status === 0 && j0 && j0.matched === 3 && j0.beforeTotal === 6 && !existsSync(join(repo, "history", "archive", "pre-1.6.0-ux-fix-migration", "f1-before", "memory.shard")), String(r0.stdout || r0.stderr || "").slice(-160));

  const { r: r1, j: j1 } = run(["--apply"]);
  check("apply#1：迁移 3 条、toolLogs=4、left=0、备份创建", r1.status === 0 && j1 && j1.migrated === 3 && j1.toolLogs === 4 && j1.leftUnmigrated === 0 && j1.backupCreated === true, String(r1.stdout || r1.stderr || "").slice(-200));
  const st1 = new JournalStore(join(data, "memory")); await st1.ensureLoaded();
  const w1 = st1.map.get("meta:recent:p:p1") || []; const tw1 = st1.map.get("meta:tool-log:p:p1") || []; const c1 = st1.map.get("meta:count:p:p1");
  const rec1 = st1.map.get("mem:t1"); const rec5 = st1.map.get("mem:t5");
  check("apply#1 结果：recent 无 tool/仅 2 note、tool 窗口 4、count=2、t1 带 layer/ephemeral/tool-log", w1.length === 2 && w1.every((k) => !k.startsWith("mem:t")) && tw1.length === 4 && c1 === 2 && rec1 && rec1.layer === "A" && rec1.ephemeral === true && rec1.tags.includes(TOOL_LOG_TAG), JSON.stringify({ w1, tw1, c1 }));
  check("P2-4：已过期记录保留原 expiresAt 不续期；P3-2：旧 tags 全部保留不截断（12+tool-log）", rec5 && rec5.expiresAt === oldExp && rec5.ephemeral === true && rec5.layer === "A" && rec5.tags.includes(TOOL_LOG_TAG) && manyTags.every((t) => rec5.tags.includes(t)) && rec5.tags.length === 13, JSON.stringify({ exp: rec5 && rec5.expiresAt, tags: rec5 && rec5.tags.length }));

  // 旧进程写回污染 + 新增 1 条未迁移 tool → 幂等重跑
  await st1.transaction((tx) => {
    tx.set("mem:t4", mk("mem:t4", "tool", "调用: {}\n结果: d", { ts: now + 1 }));
    tx.set("meta:recent:p:p1", ["mem:n1", "mem:n2", "mem:t4", "mem:t1"]);
    tx.set("meta:count:p:p1", 4);
  });
  st1.flush(); st1.compact();
  const { r: r2, j: j2 } = run(["--apply", "--receipt", "migrate-r2.json"]);
  check("apply#2（幂等重跑）：仅迁移新增 1 条、toolLogs=5、left=0、复用备份不覆盖、--receipt 生效", r2.status === 0 && j2 && j2.migrated === 1 && j2.toolLogs === 5 && j2.leftUnmigrated === 0 && j2.backupCreated === false && existsSync(join(repo, "output", "migrate-r2.json")), String(r2.stdout || r2.stderr || "").slice(-200));
  const st2 = new JournalStore(join(data, "memory")); await st2.ensureLoaded();
  const w2 = st2.map.get("meta:recent:p:p1") || []; const tw2 = st2.map.get("meta:tool-log:p:p1") || []; const c2 = st2.map.get("meta:count:p:p1");
  check("apply#2 结果：recent 残留 t1 被清（仅 2 note）、tool 窗口 5、count=2", w2.length === 2 && w2.every((k) => !k.startsWith("mem:t")) && tw2.length === 5 && c2 === 2 && isToolLogRecord(st2.map.get("mem:t4")), JSON.stringify({ w2, tw2, c2 }));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "MIGRATE TOOL LOGS OK" : "MIGRATE TOOL LOGS FAIL " + fail);
process.exitCode = fail ? 1 : 0;
