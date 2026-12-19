// 1.5.6 C2：Skill CLI 回归（add/list/approve/reject/sync/unsync/P0 拒绝/项目隔离）。
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { registerBuiltins } from "../engine/skill-registry.mjs";

const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
const builtinRoot = fileURLToPath(new URL("../skills", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "am-skillcli-"));
const data = join(root, "data");
const home = join(root, "home");
const project = join(root, "proj");
mkdirSync(join(home, ".config", "opencode", "skills"), { recursive: true });
mkdirSync(join(project, ".opencode", "skills"), { recursive: true });
registerBuiltins(data, builtinRoot);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const run = (args) => {
  const r = spawnSync(process.execPath, [cli, "skill", ...args, "--data-dir", data], { encoding: "utf8" });
  return { code: r.status, out: String(r.stdout || "") + String(r.stderr || "") };
};
const writeSkill = (name, extra = "") => {
  const file = join(root, name + ".md");
  writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${name} 说明\ntriggers: ${name}-a,${name}-b\n---\n# ${name}\n正文\n${extra}`,
    "utf8",
  );
  return file;
};

try {
  const list0 = run(["list"]);
  check("库只列 builtin", list0.code === 0 && list0.out.includes("project-governance") && list0.out.includes("[P0]"), list0.out);

  const p1File = writeSkill("cli-p1");
  const add1 = run(["add", "--file", p1File]);
  check("add 默认 P1 自动批准", add1.code === 0 && add1.out.includes("已批准 P1"), add1.out);
  const list1 = run(["list"]);
  check("list 显示 P1", list1.out.includes("[P1] cli-p1"), list1.out);

  const p2File = writeSkill("cli-p2");
  const add2 = run(["add", "--file", p2File, "--level", "p2"]);
  check("add --level p2 进候选", add2.code === 0 && add2.out.includes("候选 P2"), add2.out);
  check("候选默认不在 list", !run(["list"]).out.includes("cli-p2"), "");
  const ap2 = run(["approve", "cli-p2"]);
  check("approve 候选默认升 P1", ap2.code === 0 && ap2.out.includes("P1"), ap2.out);
  check("approve 后 list 可见", run(["list"]).out.includes("[P1] cli-p2"), "");

  const p0File = writeSkill("cli-p0");
  const addP0 = run(["add", "--file", p0File, "--level", "p0"]);
  check("add 拒绝直接 P0", addP0.code === 1 && addP0.out.includes("不允许直接 P0"), addP0.out);

  const rejFile = writeSkill("cli-rej");
  run(["add", "--file", rejFile, "--level", "p2"]);
  const rej = run(["reject", "cli-rej"]);
  check("reject 成功", rej.code === 0 && rej.out.includes("已拒绝"), rej.out);
  check("rejected 默认不可见", !run(["list"]).out.includes("cli-rej"), "");
  check("list --rejected 可审计", run(["list", "--rejected"]).out.includes("cli-rej"), "");

  const approveBuiltin = run(["approve", "project-governance"]);
  check("approve 不降级 builtin P0", approveBuiltin.code === 0 && approveBuiltin.out.includes("P0"), approveBuiltin.out);
  const downgrade = run(["approve", "project-governance", "--level", "p1"]);
  check("builtin P0 显式降级拒绝", downgrade.code === 1 && downgrade.out.includes("不可降级"), downgrade.out);
  const badAddLevel = run(["add", "--file", p1File, "--level", "px"]);
  check("add 非法 level 报错", badAddLevel.code === 1 && badAddLevel.out.includes("p1|p2"), badAddLevel.out);
  const badApproveLevel = run(["approve", "cli-p1", "--level", "p2"]);
  check("approve 非法 level 报错", badApproveLevel.code === 1 && badApproveLevel.out.includes("p0|p1"), badApproveLevel.out);

  const sync = run(["sync", "--home", home, "--hosts", "opencode"]);
  const syncedFile = join(home, ".config", "opencode", "skills", "project-governance", "SKILL.md");
  check("sync 写宿主目录", sync.code === 0 && existsSync(syncedFile), sync.out);
  const unsync = run(["unsync", "project-governance", "--home", home, "--hosts", "opencode"]);
  check("unsync 移除宿主目录", unsync.code === 0 && !existsSync(join(home, ".config", "opencode", "skills", "project-governance")), unsync.out);

  const retireFile = writeSkill("cli-retire");
  run(["add", "--file", retireFile]);
  run(["sync", "--home", home, "--hosts", "opencode"]);
  const retire = run(["retire", "cli-retire", "--home", home, "--hosts", "opencode"]);
  check(
    "CLI retire 同步卸宿主",
    retire.code === 0 && !existsSync(join(home, ".config", "opencode", "skills", "cli-retire")) && !run(["list"]).out.includes("cli-retire"),
    retire.out,
  );

  const projFile = writeSkill("cli-proj");
  const addProj = run(["add", "--file", projFile, "--scope", "project", "--project", project]);
  check("项目级 add 自动批准", addProj.code === 0 && addProj.out.includes("已批准 P1"), addProj.out);
  check("项目级 list 隔离", run(["list", "--scope", "project", "--project", project]).out.includes("cli-proj"), "");
  check("全局 list 不含项目级", !run(["list", "--scope", "global"]).out.includes("cli-proj"), "");
  const projSync = run(["sync", "--scope", "project", "--project", project]);
  check("项目级 sync", projSync.code === 0 && existsSync(join(project, ".opencode", "skills", "cli-proj", "SKILL.md")), projSync.out);
  const projUnsync = run(["unsync", "cli-proj", "--scope", "project", "--project", project]);
  check("项目级 unsync", projUnsync.code === 0 && !existsSync(join(project, ".opencode", "skills", "cli-proj")), projUnsync.out);

  const badScope = run(["list", "--scope", "bad"]);
  check("非法 scope 报错", badScope.code === 1 && badScope.out.includes("--scope 只能"), badScope.out);
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL CLI OK(" + pass + ")");
