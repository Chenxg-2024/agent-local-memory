// 向量链路冒烟（真实模型 + 打包运行时）：语义召回不依赖关键词重叠
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

const projectDir = mkdtempSync(join(tmpdir(), "am-vec-p-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-vec-d-"));
const m = openMemory({ projectDir, dataDir });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

await m.add({ text: "容器端口配置 8080 是网关入口", title: "容器端口" });
await m.add({ text: "管网施工的安全规范", title: "管网施工" });

let st = await m.stats();
for (let i = 0; i < 120 && st.vecIndexed < 2; i++) {
  await sleep(100);
  st = await m.stats();
}
check("向量运行时就绪", st.vecReady === true, "vecReady=" + st.vecReady);
check("两条都已建索引", st.vecIndexed >= 2, "vecIndexed=" + st.vecIndexed);

// 语义召回：query 与「管网施工」没有关键词重叠（管道铺设 vs 管网施工）
const sem = await m.search("管道铺设");
const hitTitles = sem.hits.map((h) => h.record.title);
check("纯语义召回命中管网条目", hitTitles.includes("管网施工"), "hits=" + JSON.stringify(hitTitles));

const kw = await m.search("容器端口");
check("关键词命中排最前", kw.hits.length && kw.hits[0].record.title === "容器端口", kw.hits.length ? kw.hits[0].record.title : "none");

m.flush();
console.log(fail === 0 ? "\nEMBED SMOKE OK" : "\nEMBED SMOKE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);