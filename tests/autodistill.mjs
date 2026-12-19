// 1.5.3：自动蒸馏 P5→P4、锁、undo。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { captureTurn } from "../engine/capture.mjs";
import { runAutoDistill, undoAutoDistill, autoDistillStatus } from "../engine/autodistill.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-autodistill-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  const text = "项目规则：提交前必须运行 node tests/run-all.mjs，并在报告里写证据。";
  const c = await captureTurn(mem, { text, sessionID: "s1", turn: 1 });
  check("捕获 P5", c.ok, JSON.stringify(c));
  const dry = await runAutoDistill(mem, { mode: "candidates", lockDir: join(dir, "lock") });
  check("candidates 不写库", dry.ok && dry.candidates >= 1 && Number(mem.store.map.get(c.p5Id).priority) === 5, JSON.stringify({ candidates: dry.candidates }));
  const apply = await runAutoDistill(mem, { mode: "apply", lockDir: join(dir, "lock") });
  check("apply 提升 P4", apply.ok && apply.promoted.length === 1 && Number(mem.store.map.get(c.p5Id).priority) === 4, JSON.stringify({ promoted: apply.promoted }));
  const undo = await undoAutoDistill(mem, apply.runId);
  check("undo 删除本次产物", undo.ok && undo.removed === 1 && !mem.store.map.has(c.p5Id), JSON.stringify(undo));

  const lockFile = join(dir, "lock", "locks", "autodistill.lock");
  mkdirSync(join(dir, "lock", "locks"), { recursive: true });
  writeFileSync(lockFile, String(Date.now()), "utf8");
  const locked = await runAutoDistill(mem, { mode: "candidates", lockDir: join(dir, "lock") });
  check("并发锁拒绝", locked.ok === false && locked.locked === true, JSON.stringify(locked));
  const st = await autoDistillStatus(mem, { lockDir: join(dir, "lock") });
  check("status 显示锁", st.locked === true, JSON.stringify(st));
  mem.flush();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `AUTODISTILL FAIL ${fail}` : "AUTODISTILL OK");
process.exit(fail ? 1 : 0);
