// 1000 题快速召回验收：向量 + 语义 + 关键词混合检索。
// 目标：top5 准确率 >= 99.5%，单题 P95 < 250ms。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

const TOTAL = 1000;
const TARGET = 0.995;
const projectDir = mkdtempSync(join(tmpdir(), "am-r1000-p-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-r1000-d-"));
const mem = openMemory({ projectDir, dataDir });

const attrs = [
  ["发布端口", "release port", "上线端口"],
  ["构建工具", "build tool", "打包工具"],
  ["负责人", "owner", "责任人"],
  ["值班时段", "on-call window", "值守时间"],
  ["文档模板", "doc template", "文档样式"],
  ["技术栈", "tech stack", "技术组合"],
  ["常用饮品", "favorite drink", "常喝饮料"],
  ["工位号", "desk number", "座位编号"],
];

const cases = [];
for (let i = 0; i < TOTAL; i++) {
  const code = "ZX" + String(i + 1).padStart(4, "0");
  const [attr, attrEn, syn] = attrs[i % attrs.length];
  const value = `${attr === "负责人" ? "成员" : "值"}-${String(i + 1).padStart(4, "0")}`;
  const text = `${code} 的${attr}是 ${value}。这是 ${code} 的稳定配置，变更需记录版本。`;
  const res = await mem.add({ title: `${code} · ${attr}`, text, kind: "fact", scope: "global" });
  const id = res && res.record ? res.record.id : res && res.id;
  if (!id) throw new Error("add 未返回 id: " + JSON.stringify(res).slice(0, 200));
  const q = [
    `${code} 的${attr}是什么？`,
    `${code} ${attr}`,
    `请告诉我 ${code} 的${attr}。`,
    `What is the ${attrEn} for ${code}?`,
    `${code} 的${syn}是多少？`,
  ][i % 5];
  cases.push({ id, code, q, attr });
}

let st = await mem.stats();
const waitStart = Date.now();
while (st.vecIndexed < TOTAL && Date.now() - waitStart < 180000) {
  await new Promise((r) => setTimeout(r, 200));
  st = await mem.stats();
}

const lat = [];
let top1 = 0;
let top5 = 0;
const misses = [];
const started = Date.now();
for (const c of cases) {
  const t = Date.now();
  const r = await mem.search(c.q, { limit: 5 });
  lat.push(Date.now() - t);
  const ids = (r.hits || []).map((h) => h.record.id);
  if (ids[0] === c.id) top1++;
  if (ids.includes(c.id)) top5++;
  else if (misses.length < 10) misses.push({ q: c.q, want: c.id, got: ids.slice(0, 3) });
}
const totalMs = Date.now() - started;
lat.sort((a, b) => a - b);
const p95 = lat[Math.floor(lat.length * 0.95)] || 0;
const acc5 = top5 / TOTAL;
const acc1 = top1 / TOTAL;

console.log(`records=${TOTAL} vec=${st.vecIndexed} ready=${st.vecReady}`);
console.log(`top1=${(acc1 * 100).toFixed(2)}% top5=${(acc5 * 100).toFixed(2)}% target>=${(TARGET * 100).toFixed(1)}%`);
console.log(`total=${totalMs}ms avg=${(totalMs / TOTAL).toFixed(1)}ms p95=${p95}ms`);
if (misses.length) console.log("misses", JSON.stringify(misses, null, 2));

mem.flush();
const pass = acc5 >= TARGET && p95 < 250 && st.vecReady === true;
console.log(pass ? "\nRETRIEVAL 1000 OK" : "\nRETRIEVAL 1000 FAIL");
process.exit(pass ? 0 : 1);
