// 1.5.6 B1：预制基线 v1（全新/1.5.5 升级/用户修改/tombstone/幂等/预算）。
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { GOVERNANCE_P0, BASELINE_P0 } from "../engine/governance.mjs";
import { applyBaseline, rollbackBaseline, hashText } from "../engine/p0-baseline.mjs";
import { lineTokens } from "../engine/p0-budget.mjs";

const root = mkdtempSync(join(tmpdir(), "am-p0base-"));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

async function p0Texts(mem) {
  const list = await mem.list({ scope: "global", limit: 300 });
  return (list.items || []).filter((r) => Number(r.priority) === 0).map((r) => String(r.text || ""));
}

try {
  const data1 = join(root, "d1");
  const mem1 = openMemory({ projectDir: join(root, "p1"), dataDir: data1, detectRoot: false });
  const a1 = await applyBaseline(mem1, { dataDir: data1 });
  const t1 = await p0Texts(mem1);
  check("全新安装写 7 条", a1.added.length === 7 && t1.length === 7, JSON.stringify({ added: a1.added, n: t1.length }));
  check("全新安装也生成备份", !!a1.backup && existsSync(a1.backup), a1.backup);
  mem1.flush();

  const a2 = await applyBaseline(mem1, { dataDir: data1 });
  check("重复 apply 幂等", a2.added.length === 0 && a2.replaced.length === 0, JSON.stringify(a2));
  check("二次 apply 生成备份", !!a2.backup && existsSync(a2.backup), a2.backup);

  const cur = (await mem1.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("任务与方案："));
  await mem1.updateRecord(cur.id, { text: cur.text + "（用户补充）" });
  const a3 = await applyBaseline(mem1, { dataDir: data1 });
  const t3 = await p0Texts(mem1);
  check("用户修改保留", a3.kept.includes("任务与方案：") && t3.some((t) => t.includes("（用户补充）")), JSON.stringify(a3.kept));

  const skill = (await mem1.list({ scope: "global", limit: 300 })).items.find((r) => String(r.text || "").startsWith("Skill 使用："));
  await mem1.forget(skill.id);
  await applyBaseline(mem1, { dataDir: data1 });
  const state1 = JSON.parse(readFileSync(join(data1, "p0-baseline.json"), "utf8"));
  const t4 = await p0Texts(mem1);
  check("tombstone 不写回", state1.tombstones.includes("Skill 使用：") && !t4.some((t) => t.startsWith("Skill 使用：")), JSON.stringify(state1.tombstones));
  mem1.flush();

  const data2 = join(root, "d2");
  const mem2 = openMemory({ projectDir: join(root, "p2"), dataDir: data2, detectRoot: false });
  for (const text of GOVERNANCE_P0) {
    await mem2.add({ text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "legacy-test" });
  }
  const b1 = await applyBaseline(mem2, { dataDir: data2 });
  const t5 = await p0Texts(mem2);
  check("1.5.5 升级为 7 条", b1.replaced.length >= 4 && t5.length === 7 && b1.tombstones.length === 0, JSON.stringify({ replaced: b1.replaced, added: b1.added, tombstones: b1.tombstones, n: t5.length, texts: t5.map((t) => t.slice(0, 10)) }));
  check("旧 key 不残留", !t5.some((t) => t.startsWith("任务完整性：")) && !t5.some((t) => t.startsWith("记忆边界与写入三问：")), "");
  check("新基线 key 齐全", ["决策：", "任务与方案：", "项目治理与文件：", "记忆边界：", "Skill 使用：", "提请拍板：", "GLM 五问三查："].every((k) => t5.some((t) => t.startsWith(k))), "");
  mem2.flush();

  // v2 状态（已有 6 条基线）升级：新基线键未在 tombstone 中时应补入，不误当用户删除。
  const data3 = join(root, "d3");
  const mem3 = openMemory({ projectDir: join(root, "p3"), dataDir: data3, detectRoot: false });
  const oldBaseline = BASELINE_P0.filter((t) => !t.startsWith("GLM 五问三查："));
  for (const text of oldBaseline) await mem3.add({ text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "legacy-test" });
  writeFileSync(join(data3, "p0-baseline.json"), JSON.stringify({ version: 2, lastAppliedHash: {}, tombstones: [] }, null, 2));
  const c1 = await applyBaseline(mem3, { dataDir: data3 });
  const t6 = await p0Texts(mem3);
  check("v2 状态升级补入新增 GLM 五问三查（不误 tombstone）", c1.added.includes("GLM 五问三查：") && t6.length === 7 && t6.some((t) => t.startsWith("GLM 五问三查：")), JSON.stringify({ added: c1.added, n: t6.length }));
  mem3.flush();

  const tokens = BASELINE_P0.reduce((s, t) => s + lineTokens("- [铁律] " + t), 0);
  check("基线 token ≤2700", tokens <= 2700, String(tokens));
  check("基线 token 余量 ≥10%（预算 2700，现行 p0BudgetTokens）", 2700 - tokens >= 270, "tokens=" + tokens + " margin=" + (2700 - tokens));
  const glmRule = BASELINE_P0.find((t) => t.startsWith("GLM 五问三查：")) || "";
  const requiredClauses = ["GLM 五问三查", "Spec Kit", "spec/plan/tasks", "5 个 Why", "还能优化吗", "其他更好方法吗", "会造成冲突吗", "通过前不实施", "不通过", "修改后再送", "漏项", "不算通过"];
  check("第 7 条强制语义逐条保留", requiredClauses.every((k) => glmRule.includes(k)), JSON.stringify(requiredClauses.filter((k) => !glmRule.includes(k))));
  check("hash 稳定", hashText("x") === hashText("x"), "");
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("P0 BASELINE OK(" + pass + ")");
