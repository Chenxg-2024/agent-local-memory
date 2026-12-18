// 1.4.7 相似记忆合并：新记录保留、旧记录删除、铁律/计数同步
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-merge-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-merge-proj-"));
const mem = openMemory({ projectDir, dataDir });

const a = await mem.add({ text: "网关端口是 8080。", kind: "note", priority: 4 });
const b = await mem.add({ text: "网关入口使用 8080 端口，外部访问统一走这里。", kind: "note", priority: 4 });
const c = await mem.add({ text: "不要把 8080 暴露到公网。", kind: "note", priority: 4 });

const dry = await mem.mergeRecords([a.id, b.id], { dryRun: true });
check("dry-run 不写库", dry.ok && dry.dry === true && (await mem.list({ limit: 20 })).items.length === 3, JSON.stringify({ dry: dry.dry, count: (await mem.list({ limit: 20 })).items.length }));
check("dry-run 自动合并正文", dry.record.text.includes("8080") && dry.record.text.includes("外部访问"), dry.record.text);

const merged = await mem.mergeRecords([a.id, b.id]);
check("自动合并成功并返回新 id", merged.ok && merged.id && merged.removed === 2, JSON.stringify({ id: merged.id, removed: merged.removed }));
const list = await mem.list({ limit: 20 });
check("旧记录已删除", !list.items.some((x) => x.id === a.id || x.id === b.id), list.items.map((x) => x.id).join(","));
check("新记录保留且正文自动合并", list.items.some((x) => x.id === merged.id && x.text.includes("8080") && x.text.includes("外部访问")), JSON.stringify(list.items.find((x) => x.id === merged.id)));
check("新记录带旧 id refs", (await mem.search("网关端口", { limit: 5 })).hits.some((h) => h.record.id === merged.id && (h.record.refs || []).includes(a.id)), "");

// 1.5.9：只差标点的同句才合并；不同事实一律保留
const d1 = await mem.add({ text: "部署前必须运行全量回归，回归通过后才能发布到生产环境。", kind: "note", priority: 4 });
const d2 = await mem.add({ text: "部署前必须运行全量回归，回归通过后才能发布到生产环境！", kind: "note", priority: 4 });
const dm = await mem.mergeRecords([d1.id, d2.id]);
const dupCount = (String(dm.record.text).match(/部署前必须运行全量回归/g) || []).length;
check("合并去重：标点差异同句只出现一次", dm.ok && dupCount === 1, JSON.stringify({ count: dupCount, text: dm.record.text }));
check(
  "合并折叠行留痕 mergeDropped",
  Array.isArray(dm.record.mergeDropped) && dm.record.mergeDropped.length === 1 && String(dm.record.mergeDropped[0]).includes("部署前"),
  JSON.stringify(dm.record.mergeDropped || []),
);

const keepBoth = async (label, a, b) => {
  const x = await mem.add({ text: a, kind: "note", priority: 4 });
  const y = await mem.add({ text: b, kind: "note", priority: 4 });
  const r = await mem.mergeRecords([x.id, y.id]);
  const text = String(r.record && r.record.text || "");
  check(label, r.ok && text.includes(a) && text.includes(b), JSON.stringify({ text }));
};
await keepBoth("每周/每月不同事实保留", "泰恩康库存监控每周按固定脚本生成。", "泰恩康库存监控每月按固定脚本生成。");
await keepBoth("5 家/8 家不同目标保留", "本季度目标为签约 5 家连锁。", "本季度目标为签约 8 家连锁。");
await keepBoth("12 月/11 月不同时间保留", "福牌阿胶项目 2026 年 12 月进入第二阶段。", "福牌阿胶项目 2026 年 11 月进入第二阶段。");
await keepBoth("供应商甲乙不同主体保留", "供应商甲负责华东仓配送。", "供应商乙负责华东仓配送。");
await keepBoth("主宾互换保留", "A 向 B 汇报季度数据。", "B 向 A 汇报季度数据。");
await keepBoth("emoji 极性保留", "同意😀", "同意🙁");
const em1 = await mem.add({ text: "👍", kind: "note", priority: 4 });
const em2 = await mem.add({ text: "👎", kind: "note", priority: 4 });
const em = await mem.mergeRecords([em1.id, em2.id]);
check("纯 emoji 行不判重", em.ok && String(em.record.text).includes("👍") && String(em.record.text).includes("👎"), JSON.stringify({ text: em.record && em.record.text }));
const tagA = await mem.add({ text: "合并字段并集测试甲。", kind: "note", priority: 4, tags: ["a"], agents: ["x"] });
const tagB = await mem.add({ text: "合并字段并集测试乙。", kind: "note", priority: 4, tags: ["b"], agents: ["y"] });
const tagM = await mem.mergeRecords([tagA.id, tagB.id]);
check(
  "合并保留 tags/agents 并集",
  tagM.ok && ["a", "b"].every((t) => (tagM.record.tags || []).includes(t)) && ["x", "y"].every((a) => (tagM.record.agents || []).includes(a)),
  JSON.stringify({ tags: tagM.record && tagM.record.tags, agents: tagM.record && tagM.record.agents }),
);
await keepBoth("补语差异保留", "部署前必须运行全量回归。", "部署前必须运行全量回归并记录发布日志。");

// 合并新值优先：旧值 5、新值 8 仅差数字，属于不同事实，必须两条都在
const oldGoal = await mem.add({ text: "本季度目标为签约 5 家连锁。", kind: "note", priority: 4, ts: 1000 });
const newGoal = await mem.add({ text: "本季度目标为签约 8 家连锁。", kind: "note", priority: 4, ts: 2000 });
const gm = await mem.mergeRecords([oldGoal.id, newGoal.id]);
check(
  "不同数字事实不判重（5/8 都在）",
  gm.ok && String(gm.record.text).includes("5 家") && String(gm.record.text).includes("8 家"),
  JSON.stringify({ text: gm.record.text }),
);

// 同签名（只差标点）合并保留新值
const oldP = await mem.add({ text: "发布前必须运行全量回归。", kind: "note", priority: 4, ts: 1000 });
const newP = await mem.add({ text: "发布前必须运行全量回归！", kind: "note", priority: 4, ts: 2000 });
const pm2 = await mem.mergeRecords([oldP.id, newP.id]);
check(
  "同签名合并保留新值（ts 降序）",
  pm2.ok && String(pm2.record.text).includes("！") && !String(pm2.record.text).includes("。"),
  JSON.stringify({ text: pm2.record.text }),
);

// 全局 P0 合并：新铁律保留，旧铁律删除
const p1 = await mem.add({ text: "全局铁律一：回复一律中文。", scope: "global", kind: "fact", priority: 0, tags: ["iron"] });
const p2 = await mem.add({ text: "全局铁律二：内部推理也必须中文。", scope: "global", kind: "fact", priority: 0, tags: ["iron"] });
const pm = await mem.mergeRecords([p1.id, p2.id], { text: "回复语言：内部推理与最终回复一律中文。", title: "回复语言", scope: "global", priority: 0, tags: ["iron"] });
const rules = await mem.rules({ limit: 50 });
check("P0 合并后新铁律在 rules()", rules.some((x) => x.id === pm.id), rules.map((x) => x.id).join(","));
check("P0 旧铁律已移出 rules()", !rules.some((x) => x.id === p1.id || x.id === p2.id), "");

// 少于 2 条拒绝
const bad = await mem.mergeRecords([c.id], {});
check("少于 2 条拒绝", bad.ok === false, JSON.stringify(bad));

mem.flush();
console.log(fail === 0 ? "\nMERGE OK" : "\nMERGE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
