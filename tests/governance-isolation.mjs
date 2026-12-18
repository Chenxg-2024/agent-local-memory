// 1.5.4：父子根隔离（父根跳过三件套子根；子项目指针；子根不吸附父根）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject, checkProject, syncProject } from "../engine/governance.mjs";
import { resolveProjectRoot } from "../engine/project-root.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
};

const dir = mkdtempSync(join(tmpdir(), "alm-isolation-"));
try {
  const parent = initProject({ project: dir, name: "parent", version: "1.5.4" });
  check("父根 init 成功", parent.ok === true, JSON.stringify(parent.errors));

  const childDir = join(dir, "programfiles", "sub");
  mkdirSync(childDir, { recursive: true });
  const child = initProject({ project: childDir, name: "sub", version: "0.8.1" });
  check("子根 init 成功", child.ok === true, JSON.stringify(child.errors));
  check("子根 check 通过（未显式传版本）", checkProject({ project: childDir }).ok === true);
  check("子根不吸附父根", resolveProjectRoot(childDir) === childDir, resolveProjectRoot(childDir));

  writeFileSync(join(childDir, "docs", "child-only.md"), "child", "utf8");
  const parentAfterChild = checkProject({ project: dir, version: "1.5.4" });
  check("父根跳过子根内部文件", parentAfterChild.ok === true, JSON.stringify(parentAfterChild.errors.slice(0, 3)));

  const add = syncProject({
    project: dir,
    version: "1.5.4",
    change: { add: [{ seq: "A-0004", name: "子项目 sub", type: "子项目指针", path: "programfiles/sub/AGENTS.md", version: "v1.0.0" }] },
  });
  check("父根登记子项目指针", add.ok === true, JSON.stringify(add.errors));
  const withPointer = checkProject({ project: dir, version: "1.5.4" });
  check("指针不破坏父根 check", withPointer.ok === true, JSON.stringify(withPointer.errors.slice(0, 3)));

  const plain = join(dir, "programfiles", "plain");
  mkdirSync(join(plain, "docs"), { recursive: true });
  writeFileSync(join(plain, "docs", "unregistered.md"), "plain", "utf8");
  const withPlain = checkProject({ project: dir, version: "1.5.4" });
  check("普通目录仍纳入父根扫描", withPlain.ok === false && withPlain.errors.some((e) => e.includes("台账漏登")), JSON.stringify(withPlain.errors.slice(0, 3)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail ? "GOVERNANCE ISOLATION FAIL(" + fail + ")" : "GOVERNANCE ISOLATION OK");
process.exit(fail ? 1 : 0);
