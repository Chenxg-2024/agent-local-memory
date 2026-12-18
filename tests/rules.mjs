// 铁律：全局 fact + iron 标签，独立列表、不受普通窗口/评分影响
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-rule-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-rule-proj-"));
const mem = openMemory({ projectDir, dataDir });

const r = await mem.add({ text: "铁律：所有回复必须使用中文", kind: "fact", scope: "global", tags: ["iron"] });
const rules = await mem.rules();
check("iron 全局事实进入铁律", rules.length === 1 && rules[0].id === r.id, JSON.stringify(rules.map((x) => x.text)));

await mem.add({ text: "普通全局事实：项目使用 pnpm", kind: "fact", scope: "global", tags: ["build"] });
check("普通事实不进入铁律", (await mem.rules()).length === 1, String((await mem.rules()).length));

for (let i = 0; i < 10; i++) await mem.add({ text: "噪音全局事实 " + i, kind: "fact", scope: "global", dedupeKey: "noise-" + i });
check("大量普通事实后铁律仍在", (await mem.rules()).length === 1, String((await mem.rules()).length));

await mem.forget(r.id);
check("forget 同步移除铁律", (await mem.rules()).length === 0, String((await mem.rules()).length));

await mem.add({ text: "铁律二：禁止自动删除用户文件", kind: "fact", scope: "global", tags: ["铁律"] });
check("中文标签也识别", (await mem.rules()).length === 1, String((await mem.rules()).length));

mem.flush();
console.log(fail === 0 ? "\nRULES OK" : "\nRULES FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);