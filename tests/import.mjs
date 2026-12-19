// 导入器 + bundle 测试：夹具覆盖 codex / workbuddy / 时间过滤 / 去重 / 导出换机
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { collectMemories, importMemories, rangeOf, classify } from "../engine/importer.mjs";
import { exportBundle, readBundle, importBundleRecords } from "../engine/bundle.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

// ── 夹具：伪造一个 home ──
const home = mkdtempSync(join(tmpdir(), "am-home-"));
mkdirSync(join(home, ".codex", "memories"), { recursive: true });
writeFileSync(
  join(home, ".codex", "memories", "raw_memories.md"),
  [
    "# 部署口径",
    "生产环境只允许走 CI，禁止手推，这是全局约定。",
    "",
    "# 某项目的临时笔记",
    "这个仓库用 pnpm，本地调试端口 3000。",
    "",
  ].join("\n"),
  "utf8",
);

const oldTs = Date.now() - 60 * 86400000;
const newTs = Date.now() - 5 * 86400000;
mkdirSync(join(home, ".codex", "sessions", "2025", "11", "01"), { recursive: true });
writeFileSync(
  join(home, ".codex", "sessions", "2025", "11", "01", "rollout-old.jsonl"),
  JSON.stringify({ timestamp: new Date(oldTs).toISOString(), role: "user", text: "六十天前的会话内容，关于旧项目的构建脚本调整。" }) + "\n",
  "utf8",
);
mkdirSync(join(home, ".codex", "sessions", "2026", "11", "15"), { recursive: true });
writeFileSync(
  join(home, ".codex", "sessions", "2026", "11", "15", "rollout-new.jsonl"),
  JSON.stringify({ timestamp: new Date(newTs).toISOString(), role: "user", text: "最近的会话：把记忆插件升级到共享库方案。" }) + "\n",
  "utf8",
);

mkdirSync(join(home, ".workbuddy", "memory"), { recursive: true });
writeFileSync(
  join(home, ".workbuddy", "memory", "u_memory.md"),
  [
    "# User Memory Profile",
    "> Last updated: 2026-11-01T10:00:00+08:00",
    "",
    "## Memory Block",
    "",
    "**工作背景**",
    "用户负责 WorkBuddy 与飞书集成，使用 claw 频道。",
    "",
    "**偏好**",
    "回复用中文，尽量少用 emoji。",
    "",
  ].join("\n"),
  "utf8",
);

// ── 1) 采集与分类 ──
const raw = await collectMemories({ sources: ["all"], home });
check("采集到多源记录", raw.length >= 4, "records=" + raw.length);
const factSample = raw.find((r) => r.text.includes("CI"));
const cls = classify(factSample);
check("口径类记录判为 fact + global", cls.kind === "fact" && cls.scope === "global", JSON.stringify(cls));
const noteSample = raw.find((r) => r.text.includes("pnpm"));
const cls2 = classify(noteSample);
check("普通笔记判为 note + project", cls2.kind === "note" && cls2.scope === "project", JSON.stringify(cls2));

// ── 2) 时间过滤 ──
const dataDir = mkdtempSync(join(tmpdir(), "am-imp-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-imp-proj-"));
const mem = openMemory({ projectDir, dataDir });

const dry = await importMemories(mem, raw, Object.assign({ dryRun: true, scope: "all" }, rangeOf({ mode: "90d" })));
check("dry-run 不写库", dry.written === 0 && dry.kept > 0, JSON.stringify({ kept: dry.kept, written: dry.written }));
check("90天模式保留旧会话", dry.kept >= 1, "kept=" + dry.kept);

const d30 = await importMemories(mem, raw, Object.assign({ dryRun: true, scope: "all" }, rangeOf({ mode: "30d" })));
check("30天模式过滤掉旧会话（ts 已知）", d30.kept < dry.kept, "30d=" + d30.kept + " 90d=" + dry.kept);

const custom = await importMemories(mem, raw, Object.assign({ dryRun: true, scope: "all" }, rangeOf({ from: "2025-10-01", to: "2025-12-01" })));
check("自定义区间可用", custom.kept >= 1, "kept=" + custom.kept);

// ── 3) 真正导入 + 去重 ──
const st1 = await importMemories(mem, raw, Object.assign({ scope: "all" }, rangeOf({ mode: "90d" })));
check("导入写入成功", st1.written > 0, "written=" + st1.written);
const st2 = await importMemories(mem, raw, Object.assign({ scope: "all" }, rangeOf({ mode: "90d" })));
check("重复导入全部去重", st2.written === 0 && st2.duplicates === st2.kept, JSON.stringify({ written: st2.written, dup: st2.duplicates }));

const stats1 = await mem.stats();
check("全局域有导入的口径事实", stats1.globalCount >= 1, "global=" + stats1.globalCount);
check("项目域有导入的笔记", stats1.projectCount >= 1, "project=" + stats1.projectCount);

// ── 4) 导出 → 换机导入 ──
const bundlePath = join(mkdtempSync(join(tmpdir(), "am-bundle-")), "mem.zip");
const records = await mem.dumpAll();
const exp = exportBundle(mem, bundlePath, records);
check("导出 bundle 成功", exp.records === records.length && exp.records > 0, "records=" + exp.records);

const parsed = readBundle(bundlePath);
check("bundle 可读且版本正确", parsed.manifest.version === 2 && parsed.records.length === records.length, JSON.stringify(parsed.manifest));

const mem2 = openMemory({ projectDir: mkdtempSync(join(tmpdir(), "am-imp2-")), dataDir: mkdtempSync(join(tmpdir(), "am-data2-")) });
const imp = await importBundleRecords(mem2, parsed.records);
check("换机导入成功", imp.written === parsed.records.length, JSON.stringify(imp));
const stats2 = await mem2.stats();
check("换机后计数一致", stats2.projectCount + stats2.globalCount === stats1.projectCount + stats1.globalCount, JSON.stringify({ a: stats1.projectCount + stats1.globalCount, b: stats2.projectCount + stats2.globalCount }));

mem.flush();
mem2.flush();
console.log(fail === 0 ? "\nIMPORT OK" : "\nIMPORT FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);