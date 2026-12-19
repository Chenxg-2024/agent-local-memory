// ladder：记忆蒸馏阶梯 P4→P3→P2→P1→P0；价值门槛；1.4.7 apply 默认自动 P0；setPriority ↔ rules() 联动
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { distillLadder } from "../engine/habits.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-ld-data-"));
const dirA = mkdtempSync(join(tmpdir(), "am-ld-a-"));
const dirB = mkdtempSync(join(tmpdir(), "am-ld-b-"));
const memA = openMemory({ projectDir: dirA, dataDir });
const memB = openMemory({ projectDir: dirB, dataDir });

// P4 明细（同主题 build，规则语气，来源 ≥3）
for (const t of [
  "构建失败必须先跑 lint 再重试（构建规范细节说明，超过二十四字符）",
  "统一用 pnpm，禁止 npm 装依赖（构建规范细节说明，超过二十四字符）",
  "提交前必须跑全量回归测试（构建规范细节说明，超过二十四字符）",
]) {
  await memA.add({ text: t, kind: "fact", tags: ["build"] });
}
// 1.5.8：同主题近似重复句（用于验证蒸馏去重）+ 溢出用例
for (const t of [
  "构建日志必须保留最近三次失败记录（构建规范细节说明，超过二十四字符）",
  "提交前必须跑全量回归测试（构建规范细节说明，超过二十四字符）！",
  "构建缓存必须按 lockfile 校验后复用（构建规范细节说明，超过二十四字符）",
  "发布产物必须带版本号与校验和（构建规范细节说明，超过二十四字符）",
  "回滚脚本必须在发布前演练一次（构建规范细节说明，超过二十四字符）",
]) {
  await memA.add({ text: t, kind: "fact", tags: ["build"] });
}
// 不足门槛的第二主题（只有 2 条 → 不产 P3）
await memA.add({ text: "部署脚本细节 A：必须先停服务再发布（部署细节说明超长一点）", kind: "note", tags: ["deploy"] });
await memA.add({ text: "部署脚本细节 B：必须校验端口占用（部署细节说明超长一点）", kind: "note", tags: ["deploy"] });

// dry：出计划不写库
const dry = await distillLadder(memA, { apply: false });
check("dry P3 计划=1（build 达标；deploy 仅 2 条不达标）", (dry.p3Plans || []).length === 1, JSON.stringify(dry.p3Plans || []));
check("dry 不写库", (await memA.list({ limit: 50 })).items.filter((x) => x.priority === 3).length === 0);

// apply：P3 生成（项目级要点）
const r1 = await distillLadder(memA, { apply: true });
check("apply P3=1", r1.p3 === 1, JSON.stringify({ p3: r1.p3, kept: r1.keptProject }));
const p3rec = (await memA.list({ limit: 50 })).items.find((x) => x.priority === 3);
check("P3 是项目级 note", !!p3rec && p3rec.scope === "project" && p3rec.kind === "note", p3rec && p3rec.scope + "/" + p3rec.kind);
check("P3 带来源 refs（8 条明细）", !!p3rec && Array.isArray(p3rec.refs) && p3rec.refs.length === 8, p3rec && String((p3rec.refs || []).length));
{
  const bullets = String(p3rec && p3rec.text || "").split(/\n+/).filter((x) => x.startsWith("- "));
  const normalized = bullets.filter((x) => !x.includes("还有") && !x.includes("另有")).map((x) => x.replace(/^-\s*/, "").replace(/\s+/g, ""));
  const hasLineDup = normalized.length !== new Set(normalized).size;
  const hitCount = (String(p3rec && p3rec.text || "").match(/全量回归/g) || []).length;
  check("P3 蒸馏正文无重复句（近似句只留一条）", bullets.length > 0 && !hasLineDup && hitCount === 1, JSON.stringify({ bullets, hitCount }));
  check("P3 超限不静默丢弃（有溢出标记）", String(p3rec && p3rec.text || "").includes("还有") && String(p3rec.text).includes("未展示"), JSON.stringify({ text: String(p3rec && p3rec.text || "").slice(-120) }));
}

// P2：跨项目归并（B 项目同主题 P3）→ 价值达标进全局
await memB.add({ text: "构建规范（B 项目）：必须统一 pnpm 工作区，禁止混用 npm 与 pnpm 装依赖", kind: "fact", tags: ["distilled", "p3", "build"], priority: 3, dedupeKey: "b-p3" });
const r2 = await distillLadder(memA, { apply: true });
check("apply P2=1（跨项目价值达标）", r2.p2 === 1, JSON.stringify({ p2: r2.p2, lowValue: r2.lowValue }));
const p2rec = (await memA.list({ limit: 50 })).items.find((x) => x.priority === 2);
check("P2 留在项目域（1.5.12 全局只留 P0：蒸馏不自动产全局 P2）", !!p2rec && p2rec.scope === "project" && p2rec.kind === "fact", p2rec && p2rec.scope + "/" + p2rec.kind);

// P1：只有一个域的 P2 → 不产 P1
const r3 = await distillLadder(memA, { apply: true });
check("P1=0（单域 P2 不足）", r3.p1 === 0, JSON.stringify({ p1: r3.p1 }));

// 幂等：重复执行不堆积（同层同主题 upsert）
const before = (await memA.list({ limit: 100 })).items.length;
const r4 = await distillLadder(memA, { apply: true });
const after = (await memA.list({ limit: 100 })).items.length;
check("重复执行不堆积（upsert 刷新）", before === after, `before=${before} after=${after} r4=${JSON.stringify({ p3: r4.p3, p2: r4.p2 })}`);

// 1.4.7 三轮：升级路径标题必须保持内容摘要口径，不得回退成「P3 · build」纯主题词
{
  const p3u = (await memA.list({ limit: 100 })).items.find((x) => x.priority === 3);
  check(
    "upsert 后标题仍是内容摘要（含内容词，不是纯主题）",
    !!p3u && String(p3u.title || "").startsWith("P3 · ") && String(p3u.title).includes("构建"),
    p3u && p3u.title,
  );
}

// 1.4.7 三轮：连接词标签组（继续）与来源标签组（from:cli）不得产生 P3 蒸馏条目
{
  for (const t of [
    "继续，保持现有配置不变直到评审结束再统一处理后续修改（低价值组明细甲）",
    "继续执行当前任务并等待完成通知，不要提前收尾或重复询问（低价值组明细乙）",
    "继续观察日志输出，出现新错误再决定是否调整参数（低价值组明细丙）",
  ]) {
    await memA.add({ text: t, kind: "note", tags: ["继续"] });
  }
  for (const t of [
    "命令行捕获记录甲：执行了检索命令并返回三条结果（from 标签组明细）",
    "命令行捕获记录乙：执行了体检命令并返回零问题（from 标签组明细）",
    "命令行捕获记录丙：执行了统计命令并返回条目计数（from 标签组明细）",
  ]) {
    await memA.add({ text: t, kind: "note", tags: ["from:cli"] });
  }
  const p3Before = (await memA.list({ limit: 200 })).items.filter((x) => x.priority === 3).length;
  const rBad = await distillLadder(memA, { apply: true });
  const p3After = (await memA.list({ limit: 200 })).items.filter((x) => x.priority === 3).length;
  check("连接词/来源标签组不出 P3（坏主题拦截）", p3After === p3Before, JSON.stringify({ p3: rBad.p3, lowValue: rBad.lowValue, before: p3Before, after: p3After }));
}

// P2→P1：B 项目注入同主题 P2 → 跨项目规律
await memB.add({ text: "构建规范（B 项目 P2 专题）：必须统一 pnpm 工作区并锁定 lockfile 版本", kind: "fact", tags: ["distilled", "p2", "build"], priority: 2, dedupeKey: "b-p2" });
const r5 = await distillLadder(memA, { apply: true });
check("P1=1（跨项目规律）", r5.p1 === 1, JSON.stringify({ p1: r5.p1 }));
{
  const p1rec = (await memA.list({ limit: 100 })).items.find((x) => x.priority === 1);
  check("P1 留在项目域（1.5.12 全局只留 P0）", !!p1rec && p1rec.scope === "project", p1rec && p1rec.scope);
}

// P0：1.5.1 起 apply 默认只列候选，不自动晋升；confirmP0/autoP0 才晋升
check("apply 默认不自动 P0", r5.p0 === 0 && (r5.candidatesP0 || []).length >= 1, JSON.stringify({ p0: r5.p0, candidates: r5.candidatesP0 || [] }));
const r6 = await distillLadder(memA, { apply: true });
check("再次 apply 仍不自动 P0", r6.p0 === 0, JSON.stringify({ p0: r6.p0 }));
const r6b = await distillLadder(memA, { apply: true, autoP0: false });
check("autoP0:false 只列候选不写 P0", r6b.p0 === 0 && (r6b.candidatesP0 || []).length >= 1, JSON.stringify(r6b.candidatesP0 || []));
const r7 = await distillLadder(memA, { apply: true, confirmP0: true });
check("confirmP0 才晋升 P0", r7.p0 === 1, JSON.stringify({ p0: r7.p0 }));
const rulesA = await memA.rules();
check("P0 铁律进入 rules()（注入层可见）", rulesA.some((x) => x.priority === 0), JSON.stringify(rulesA.map((x) => x.id)));
const r8 = await distillLadder(memA, { apply: true, confirmP0: true });
check("同题铁律不重复生成", r8.p0 === 0, JSON.stringify({ p0: r8.p0 }));

// setPriority ↔ rules() 联动
const some = (await memA.list({ limit: 50 })).items.find((x) => x.priority === 4);
const sp = await memA.setPriority(some.id, 0);
check("setPriority 0 → 进入 rules()", !!sp.ok && (await memA.rules()).some((x) => x.id === some.id));
const sp2 = await memA.setPriority(some.id, 4);
check("setPriority 4 → 退出 rules()", !!sp2.ok && !(await memA.rules()).some((x) => x.id === some.id));

memA.flush();
memB.flush();
console.log(fail === 0 ? "\nLADDER OK" : "\nLADDER FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
