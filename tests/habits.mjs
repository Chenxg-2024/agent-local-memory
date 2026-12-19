// habits / distill：重复动作阈值、冷却标记、规则草稿
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { findHabits, distill } from "../engine/habits.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-hb-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-hb-proj-"));
const mem = openMemory({ projectDir, dataDir });

for (let i = 0; i < 4; i++) {
  await mem.add({ text: "npm test 失败后先跑 npm run lint 再重试", kind: "tool", dedupeKey: "hb-" + i });
}
await mem.add({ text: "项目规范：必须使用 pnpm，禁止使用 npm 装依赖", kind: "fact", tags: ["build"] });
await mem.add({ text: "统一用 UTC 存时间，展示时再转本地", kind: "fact", tags: ["build"] });

const h = await findHabits(mem, { min: 3 });
check("识别重复动作 ≥3", h.length >= 1 && h[0].count >= 3, JSON.stringify(h.slice(0, 2)));
const h2 = await findHabits(mem, { min: 3, mark: true });
check("首次提示可标记", h2[0].due === true, JSON.stringify(h2[0]));
const h3 = await findHabits(mem, { min: 3, mark: true });
check("7 天冷却内不再提示", h3[0].due === false, JSON.stringify(h3[0]));

const d = await distill(mem, { dataDir });
check("蒸馏生成草稿", d.drafts.length >= 1 && d.picked >= 2, JSON.stringify(d.drafts));
const file = d.drafts[0].path;
check("草稿文件存在且含规则", existsSync(file) && readFileSync(file, "utf8").includes("## 规则"), file);

// 回归：新进程未 add 也要能统计（store 必须先 refresh）
const mem2 = openMemory({ projectDir, dataDir });
const fresh = await findHabits(mem2, { min: 3 });
check("新实例未写入也能统计（自动加载库）", fresh.length >= 1, JSON.stringify(fresh.slice(0, 1)));

// 回归：入参相同、结果不同 → 仍是同一动作
for (let i = 0; i < 3; i++) {
  await mem.add({
    text: `调用: {"command":"git status"}\n结果: 第 ${i} 次输出不同`,
    kind: "tool",
    dedupeKey: "hb-git-" + i,
  });
}
const byInput = await findHabits(mem, { min: 3 });
const gitGroup = byInput.find((g) => g.label && g.label.includes("git status"));
check("结果不同但入参相同归为同一签名", !!gitGroup && gitGroup.count >= 3, JSON.stringify(gitGroup || null));

// 回归：用户消息重复也参与统计（近似措辞由插件侧聚类）
for (let i = 0; i < 3; i++) {
  await mem.add({ text: "记忆插件为什么不提示总结 skill", kind: "user", dedupeKey: "hb-user-" + i });
}
const withUser = await findHabits(mem, { min: 3 });
check("用户重复诉求参与统计", withUser.some((g) => g.label && g.label.includes("总结 skill")), JSON.stringify(withUser.map((g) => g.label).slice(0, 3)));

mem.flush();
console.log(fail === 0 ? "\nHABITS OK" : "\nHABITS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);