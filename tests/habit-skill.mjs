// 1.5.3：重复动作 → skill/规则草案（只生成，不写）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { proposeSkills, proposeRules } from "../engine/habit-skill.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-habit-skill-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  for (let i = 0; i < 3; i++) {
    await mem.add({ text: "发布前先跑全量测试并保存日志 " + i, title: "发布前跑测试", kind: "note", priority: 4 });
  }
  mem.flush();
  const s = await proposeSkills(mem, { min: 3 });
  check("重复 3 次生成草案", s.ok && s.count >= 1, JSON.stringify(s));
  const r = await proposeRules(mem, { min: 3 });
  check("生成规则候选", r.ok && r.count >= 1 && r.rules[0].priority === 1, JSON.stringify(r.rules && r.rules[0]));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `HABIT SKILL FAIL ${fail}` : "HABIT SKILL OK");
process.exit(fail ? 1 : 0);
