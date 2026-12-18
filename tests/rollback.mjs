// 1.5.2：一键回滚测试。只操作临时 HOME，不碰真实运行时。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRuntimeBackups, rollbackRuntime, backupsRoot, defaultRuntime } from "../engine/rollback.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const home = mkdtempSync(join(tmpdir(), "am-rollback-"));
try {
  const rt = defaultRuntime(home);
  mkdirSync(rt, { recursive: true });
  writeFileSync(join(rt, "project-meta.json"), JSON.stringify({ version: "1.5.2" }), "utf8");
  writeFileSync(join(rt, "local-memory.ts"), "// current\n", "utf8");

  const bakDir = join(backupsRoot(home), "runtime-20261209-120000");
  mkdirSync(bakDir, { recursive: true });
  writeFileSync(join(bakDir, "project-meta.json"), JSON.stringify({ version: "1.5.1" }), "utf8");
  writeFileSync(join(bakDir, "local-memory.ts"), "// old\n", "utf8");

  const list = listRuntimeBackups(home);
  check("列出运行时备份", list.length === 1 && list[0].name === "runtime-20261209-120000" && list[0].valid === true, JSON.stringify(list));

  const r = rollbackRuntime({ home, backup: "runtime-20261209-120000", runtime: rt });
  check("回滚成功", r.ok === true && r.version === "1.5.1", JSON.stringify(r));
  check("回滚后版本一致", JSON.parse(readFileSync(join(rt, "project-meta.json"), "utf8")).version === "1.5.1");

  const bad = rollbackRuntime({ home, backup: "runtime-missing", runtime: rt });
  check("缺失备份拒绝", bad.ok === false && String(bad.error).includes("未找到"), JSON.stringify(bad));

  const empty = join(backupsRoot(home), "runtime-empty");
  mkdirSync(empty, { recursive: true });
  const listed = listRuntimeBackups(home).find((b) => b.name === "runtime-empty");
  check("不完整备份带原因", !!listed && listed.valid === false && /缺 project-meta/.test(String(listed.reason)), JSON.stringify(listed));
  const incomplete = rollbackRuntime({ home, backup: "runtime-empty", runtime: rt });
  check("不完整备份拒绝", incomplete.ok === false && String(incomplete.error).includes("不完整"), JSON.stringify(incomplete));
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(fail ? `ROLLBACK FAIL ${fail}` : "ROLLBACK OK");
process.exit(fail ? 1 : 0);
