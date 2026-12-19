// 1.5.3 安全批：导入逐条过闸门；P0/P1 降级为 P4。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { importMemories } from "../engine/importer.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-import-gate-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  const records = [
    { text: "本机默认端口是 8784", title: "端口", kind: "fact", scope: "project", source: "test", priority: 4, ts: Date.now() },
    { text: "汉".repeat(3001), title: "超长", kind: "note", scope: "project", source: "test", priority: 4, ts: Date.now() },
    { text: "脚本在 docs/secret.md 里", title: "路径", kind: "note", scope: "project", source: "test", priority: 4, ts: Date.now() },
    { text: "保留 strata.exe 的具体路径", title: "exe 路径", kind: "note", scope: "project", source: "test", priority: 4, ts: Date.now() },
    { text: "项目规则：提交前必须跑测试", title: "规则", kind: "fact", scope: "project", source: "test", priority: 0, ts: Date.now() },
  ];
  const stats = await importMemories(mem, records, { dryRun: false, autoExpand: false });
  mem.flush();
  check("正常记录写入", stats.written >= 1, JSON.stringify({ written: stats.written }));
  check("超长记录被闸门拒绝", stats.skippedGate >= 1, JSON.stringify({ skippedGate: stats.skippedGate }));
  check("资产路径被闸门拒绝", stats.skippedGate >= 3, JSON.stringify({ skippedGate: stats.skippedGate }));
  check("P0 导入降级计数", stats.p0p1Downgraded === 1, JSON.stringify({ p0p1Downgraded: stats.p0p1Downgraded }));
  const list = await mem.list({ scope: "project", limit: 20 });
  const rule = (list.items || []).find((x) => String(x.text || "").includes("提交前必须跑测试"));
  check("P0 未直写 priority 0", rule && Number(rule.priority) !== 0, rule ? "priority=" + rule.priority : "missing");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `IMPORT GATE FAIL ${fail}` : "IMPORT GATE OK");
process.exit(fail ? 1 : 0);
