// 1.3.0 结构化召回：版本过滤 / 一跳实体扩展 / 时间解析
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-schema-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-schema-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });

const facts = [
  "林舟的工位号在2025-01-12时是B3-17。",
  "林舟的工位号在2026-01-12起改为D2-08。",
  "「星槎」项目的负责人是林舟。",
  "林舟常驻临川。",
  "林舟养了一只布偶猫团子。",
  "林舟最常喝桂花冷萃。",
  "「星槎」项目在2025-01-09完成灰度发布。",
];
for (const text of facts) await mem.add({ text, kind: "fact", scope: "project" });
mem.flush();

const top = async (q) => (await mem.search(q, { limit: 4 })).hits.map((h) => h.record.text);
const cur = await top("林舟现在的工位号是什么？");
check("当前版本只命中新值", cur.some((t) => t.includes("D2-08")) && !cur.some((t) => t.includes("B3-17")), cur.join(" | "));
const old = await top("在2025-06时，林舟的工位号是什么？");
check("历史版本只命中旧值", old.some((t) => t.includes("B3-17")) && !old.some((t) => t.includes("D2-08")), old.join(" | "));
const city = await top("负责「星槎」项目的人常驻哪座城市？");
check("两跳：负责人 + 城市", city.some((t) => t.includes("林舟")) && city.some((t) => t.includes("临川")), city.join(" | "));
const pet = await top("「星槎」项目的负责人养了什么宠物？");
check("两跳：负责人 + 宠物", pet.some((t) => t.includes("林舟")) && pet.some((t) => t.includes("团子")), pet.join(" | "));
const drink = await top("「星槎」项目的负责人最常喝什么？");
check("两跳：负责人 + 饮品", drink.some((t) => t.includes("林舟")) && drink.some((t) => t.includes("桂花冷萃")), drink.join(" | "));
const event = await top("「星槎」项目完成灰度发布发生在哪一天？");
check("事件日期不被版本过滤误删", event.some((t) => t.includes("2025-01-09")), event.join(" | "));

mem.flush();
console.log(fail === 0 ? "\nSCHEMA OK" : "\nSCHEMA FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
