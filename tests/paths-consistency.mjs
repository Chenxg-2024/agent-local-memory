// B0 路径一致性：禁止测试/工具各自用相对层级推导仓库根。
// 规则：命中 join(x, "..", "..") / join(x, "..", "..", "..") 的文件必须 import project-paths.mjs。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const testsDir = join(root, "tests");
const toolsDir = join(root, "tools");
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  check.line = name;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

const REL = /join\(\s*[A-Za-z_$][\w$]*\s*,\s*"\.\."\s*,\s*"\.\."/;
const ALLOW = new Set(["project-paths.mjs", "delivery-sandbox.mjs", "repack.mjs", "paths-consistency.mjs"]);

function scan(dir, label) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".mjs")) continue;
    if (ALLOW.has(name)) continue;
    const file = join(dir, name);
    const text = readFileSync(file, "utf8");
    if (!REL.test(text)) continue;
    const usesPaths = /project-paths\.mjs/.test(text);
    check(label + " 根解析 " + name, usesPaths, usesPaths ? "" : "命中相对层级但未 import project-paths.mjs");
  }
}
scan(testsDir, "tests");
scan(toolsDir, "tools");

const pathsText = readFileSync(join(root, "engine", "project-paths.mjs"), "utf8");
check("project-paths 提供 isPackaged", /export function isPackaged/.test(pathsText));
check("project-paths 提供 skipIfPackaged", /export function skipIfPackaged/.test(pathsText));
const runAll = readFileSync(join(testsDir, "run-all.mjs"), "utf8");
check("run-all 支持 SKIP(77)", /SKIP_CODE|=== 77|skip/.test(runAll), "");

console.log(fail ? "\nPATHS CONSISTENCY FAIL " + fail : "\nPATHS CONSISTENCY OK");
process.exit(fail === 0 ? 0 : 1);
