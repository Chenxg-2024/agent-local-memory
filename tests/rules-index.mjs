// rules-index：铁律索引口径必须与注入层一致——旧格式（仅 iron 标签、无 priority）也要进 meta:rules。
// 评审文件 P1-5 复现：rebuildRules 只认 priority===0 → 旧铁律被索引层丢掉 → P0 永不注入。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-ri-data-"));
const proj = mkdtempSync(join(tmpdir(), "am-ri-p-"));
const mem = openMemory({ projectDir: proj, dataDir });
const now = Date.now();

const legacyId = "mem:u_ruletestlegacy00001";
const p6Id = "mem:u_ruletestp6000000002";
const p0Id = "mem:u_ruletestp0000000003";
await mem.store.transaction((tx) => {
  tx.set(legacyId, { id: legacyId, title: "语言铁律（旧格式）", text: "所有内部推理必须使用中文", kind: "fact", scope: "global", tags: ["iron"], ts: now - 3 });
  tx.set(p6Id, { id: p6Id, title: "P6 带铁标签的低优先记录", text: "不应进入铁律索引", kind: "fact", scope: "global", tags: ["iron"], priority: 6, ts: now - 2 });
  tx.set(p0Id, { id: p0Id, title: "显式 P0", text: "priority=0 必须进索引", kind: "fact", scope: "global", tags: ["iron"], priority: 0, ts: now - 1 });
});
mem.store.refresh(true);

const idx = (await mem.store.get("meta:rules")) || [];
check("旧格式铁律（仅 iron 标签）进入 meta:rules", idx.includes(legacyId), JSON.stringify(idx));
check("显式 priority=0 进入 meta:rules", idx.includes(p0Id), JSON.stringify(idx));
check("P6 即使带 iron 标签也不进 meta:rules", !idx.includes(p6Id), JSON.stringify(idx));

const rules = await mem.rules();
const ruleIds = (Array.isArray(rules) ? rules : []).map((r) => r && r.id);
check("memory.rules() 能读到旧格式铁律", ruleIds.includes(legacyId), JSON.stringify(ruleIds));

console.log(fail ? "RULES INDEX FAIL(" + fail + ")" : "RULES INDEX OK");
process.exit(fail ? 1 : 0);
