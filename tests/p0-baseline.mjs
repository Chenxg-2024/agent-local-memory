// 1.5.6 B1：预制基线 v1（全新/1.5.5 升级/用户修改/tombstone/幂等/预算）。
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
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
  check("全新安装写 6 条", a1.added.length === 6 && t1.length === 6, JSON.stringify({ added: a1.added, n: t1.length }));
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
  check("1.5.5 升级为 6 条", b1.replaced.length >= 4 && t5.length === 6 && b1.tombstones.length === 0, JSON.stringify({ replaced: b1.replaced, added: b1.added, tombstones: b1.tombstones, n: t5.length, texts: t5.map((t) => t.slice(0, 10)) }));
  check("旧 key 不残留", !t5.some((t) => t.startsWith("任务完整性：")) && !t5.some((t) => t.startsWith("记忆边界与写入三问：")), "");
  check("新基线 key 齐全", ["决策：", "任务与方案：", "项目治理与文件：", "记忆边界：", "Skill 使用：", "提请拍板："].every((k) => t5.some((t) => t.startsWith(k))), "");
  mem2.flush();

  const tokens = BASELINE_P0.reduce((s, t) => s + lineTokens("- [铁律] " + t), 0);
  check("基线 token ≤1200", tokens <= 1200, String(tokens));
  check("基线 token 余量 ≥12（预算 1200，GLM F4）", 1200 - tokens >= 12, "tokens=" + tokens + " margin=" + (1200 - tokens));
  check("hash 稳定", hashText("x") === hashText("x"), "");
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("P0 BASELINE OK(" + pass + ")");
