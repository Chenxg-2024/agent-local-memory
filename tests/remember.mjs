// 1.5.3：remember 先建候选，确认后写 P0/P1；不确认不写。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { createRememberCandidate, listRememberCandidates, confirmRememberCandidate } from "../engine/remember.mjs";
import { suggestScope } from "../engine/remember.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-remember-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  const g = await createRememberCandidate(mem, { text: "所有项目输出必须用中文" });
  check("全局建议 P0", g.ok && g.candidate.scope === "global" && g.candidate.priority === 0, JSON.stringify(g.candidate));
  const before = (await listRememberCandidates(mem)).count;
  const c = await confirmRememberCandidate(mem, g.candidate.id);
  check("确认后写 P0", c.ok && c.priority === 0 && Number(mem.store.map.get(c.id).priority) === 0, JSON.stringify(c));
  const after = (await listRememberCandidates(mem)).count;
  check("候选状态更新", before === 1 && after === 1, JSON.stringify({ before, after }));

  const p = await createRememberCandidate(mem, { text: "本项目提交前必须跑测试", scope: "project" });
  const pc = await confirmRememberCandidate(mem, p.candidate.id);
  check("项目候选写 P1", pc.ok && pc.priority === 1 && Number(mem.store.map.get(pc.id).priority) === 1, JSON.stringify(pc));
  const s = suggestScope("本项目目录只允许六目录");
  check("项目建议 P1", s.scope === "project" && s.priority === 1, JSON.stringify(s));
  mem.flush();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `REMEMBER FAIL ${fail}` : "REMEMBER OK");
process.exit(fail ? 1 : 0);
