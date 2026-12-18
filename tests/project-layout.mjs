// 1.5.0：项目根目录规范测试（临时目录，不碰真实仓库）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT_DIRS, ROOT_FILES, validateLayout } from "../engine/project-layout.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const make = (files = [], dirs = []) => {
  const root = mkdtempSync(join(tmpdir(), "am-layout-"));
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  for (const f of files) writeFileSync(join(root, f), "x", "utf8");
  return root;
};

const good = make(ROOT_FILES, ROOT_DIRS);
check("合法根通过", validateLayout(good).ok === true, JSON.stringify(validateLayout(good).errors));
rmSync(good, { recursive: true, force: true });

const extraFile = make([...ROOT_FILES, "README.md"], ROOT_DIRS);
const ef = validateLayout(extraFile);
check("根多文件失败", ef.ok === false && ef.errors.some((e) => e.startsWith("EXTRA_FILE")), ef.errors.join(","));
rmSync(extraFile, { recursive: true, force: true });

const extraDir = make(ROOT_FILES, [...ROOT_DIRS, ".github"]);
const ed = validateLayout(extraDir);
check("根多目录失败", ed.ok === false && ed.errors.some((e) => e.startsWith("EXTRA_DIR")), ed.errors.join(","));
rmSync(extraDir, { recursive: true, force: true });

const lower = make(["agent.md", "progress.md"], ROOT_DIRS);
const lo = validateLayout(lower);
check("agent.md 小写失败", lo.ok === false && lo.errors.some((e) => e.startsWith("AGENT_MD_LOWERCASE")), lo.errors.join(","));
rmSync(lower, { recursive: true, force: true });

const missing = make(["AGENTS.md"], ["docs"]);
const mi = validateLayout(missing);
check("缺文件/目录失败", mi.ok === false && mi.errors.some((e) => e.startsWith("MISSING_FILE")), mi.errors.join(","));
rmSync(missing, { recursive: true, force: true });

const sub = make(ROOT_FILES, ROOT_DIRS);
mkdirSync(join(sub, "docs", "nested"), { recursive: true });
check("子目录不误判", validateLayout(sub).ok === true);
rmSync(sub, { recursive: true, force: true });

console.log(fail ? "PROJECT LAYOUT FAIL(" + fail + ")" : "PROJECT LAYOUT OK");
process.exit(fail ? 1 : 0);
