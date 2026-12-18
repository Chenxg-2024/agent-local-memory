// B0.5 项目域修复回归：dry-run 不写库、apply 恢复路径/清 recovered、记录数不变、项目表可回滚。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { projectStats, planProjectRepair, applyProjectRepair } from "../engine/project-repair.mjs";

const root = mkdtempSync(join(tmpdir(), "am-proj-repair-"));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

try {
  const target = join(root, "target");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), "{}", "utf8");

  const mem = openMemory({ projectDir: join(root, "proj"), dataDir: join(root, "data"), detectRoot: false });
  const fake = "fake_project_pid";
  await mem.store.transaction((tx) => {
    tx.set("meta:projects", { [fake]: { recovered: true } });
    tx.set("mem:fake1", {
      v: 2,
      id: "mem:fake1",
      ts: Date.now(),
      scope: "project",
      projectID: fake,
      projectName: "",
      kind: "note",
      priority: 4,
      title: "路径证据",
      text: "项目路径证据 " + target,
      tags: [],
      source: "test",
      agents: [],
    });
  });
  mem.flush();
  mem.store.refresh(true);

  const before = await projectStats(mem);
  const fakeBefore = before.list.find((x) => x.pid === fake);
  check("初始：fake 项目 recovered 且无路径", !!fakeBefore && fakeBefore.recovered && !fakeBefore.path, JSON.stringify(fakeBefore || {}));
  check("初始：fake 记录 1 条", fakeBefore && fakeBefore.records === 1, JSON.stringify(fakeBefore || {}));

  const plan = await planProjectRepair(mem, { includeTemp: true });
  const metaAfterPlan = (await mem.store.get("meta:projects")) || {};
  check("dry-run 不写 fake.path", !metaAfterPlan[fake] || !metaAfterPlan[fake].path, JSON.stringify(metaAfterPlan[fake] || {}));
  const assign = plan.plans.find((p) => p.pid === fake && p.action === "assign");
  check("dry-run 推断 assign 计划", !!assign && assign.path === target, JSON.stringify(assign || {}));

  const metaSnapshot = JSON.stringify(metaAfterPlan);
  const applied = await applyProjectRepair(mem, { includeTemp: true });
  const fakeAfter = applied.after.list.find((x) => x.pid === fake);
  check("apply 后 recovered=0", applied.after.recovered === 0, "recovered=" + applied.after.recovered);
  check("apply 后 fake 有路径", !!fakeAfter && fakeAfter.path === target, JSON.stringify(fakeAfter || {}));
  check("apply 后记录总数不变", applied.after.totalRecords === before.totalRecords, before.totalRecords + " -> " + applied.after.totalRecords);
  check("apply 计数 assigned>=1", applied.assigned >= 1, "assigned=" + applied.assigned);

  await mem.store.transaction((tx) => {
    tx.set("meta:projects:removed", [fake]);
    tx.set("meta:projects", JSON.parse(metaSnapshot));
  });
  const rolled = await projectStats(mem);
  const fakeRolled = rolled.list.find((x) => x.pid === fake);
  check("项目表回滚 recovered=1", !!fakeRolled && fakeRolled.recovered === true, JSON.stringify(fakeRolled || {}));
  check("项目表回滚 path 为空", !!fakeRolled && !fakeRolled.path, JSON.stringify(fakeRolled || {}));
  check("回滚后记录总数不变", rolled.totalRecords === before.totalRecords, before.totalRecords + " -> " + rolled.totalRecords);
  // 1.5.9：CLI 入口可用
  const cli = spawnSync(process.execPath, [
    "engine/cli.mjs",
    "projects",
    "stats",
    "--json",
    "--data-dir",
    join(root, "data"),
    "--project",
    join(root, "proj"),
  ], { cwd: join(fileURLToPath(new URL("..", import.meta.url))), encoding: "utf8" });
  let cliJson = null;
  try { cliJson = JSON.parse(cli.stdout); } catch {}
  check("CLI projects stats 可用", cli.status === 0 && cliJson && cliJson.totalProjects >= 1, "exit=" + cli.status + " out=" + String(cli.stdout || "").slice(0, 120));
} catch (err) {
  fail++;
  console.log("FAIL  测试异常  " + String(err && err.stack ? err.stack : err));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log(fail ? "\nPROJECT REPAIR FAIL " + fail : "\nPROJECT REPAIR OK");
process.exit(fail === 0 ? 0 : 1);
