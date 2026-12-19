// 1.5.4：rootFiles 配置生效（默认拦截 / 追加放行 / 非法项 warning / 上限 / 默认合并）。
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject, checkProject, readGovernanceConfig, syncProject } from "../engine/governance.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
};

const dir = mkdtempSync(join(tmpdir(), "alm-rootfiles-"));
try {
  const init = initProject({ project: dir, name: "npm-demo", version: "1.5.4" });
  check("init 成功", init.ok === true, JSON.stringify(init.errors));
  const cfg0 = readGovernanceConfig(dir);
  check("默认 rootFiles 两文件", JSON.stringify(cfg0.rootFiles) === JSON.stringify(["AGENTS.md", "progress.md"]), JSON.stringify(cfg0.rootFiles));

  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }), "utf8");
  const before = checkProject({ project: dir, version: "1.5.4" });
  check("默认拦截根 package.json", before.ok === false && before.errors.some((e) => e.includes("package.json")), JSON.stringify(before.errors.slice(0, 3)));

  const govPath = join(dir, "governance.json");
  const gov = JSON.parse(readFileSync(govPath, "utf8"));
  gov.rootFiles = ["package.json"];
  writeFileSync(govPath, JSON.stringify(gov, null, 2) + "\n", "utf8");
  const cfg1 = readGovernanceConfig(dir);
  check("配置追加且保留默认", cfg1.rootFiles.includes("package.json") && cfg1.rootFiles.includes("AGENTS.md") && cfg1.rootFiles.includes("progress.md"), JSON.stringify(cfg1.rootFiles));

  const layoutOk = checkProject({ project: dir, version: "1.5.4" });
  check("追加后布局通过但台账漏登", layoutOk.ok === false && layoutOk.errors.some((e) => e.includes("台账漏登")), JSON.stringify(layoutOk.errors.slice(0, 3)));

  const add = syncProject({
    project: dir,
    version: "1.5.4",
    change: { add: [{ seq: "A-0004", name: "package.json", type: "配置", path: "package.json", version: "v1.0.0" }] },
  });
  check("sync 登记 package.json", add.ok === true, JSON.stringify(add.errors));
  const after = checkProject({ project: dir, version: "1.5.4" });
  check("登记后 check 通过", after.ok === true, JSON.stringify(after.errors.slice(0, 3)));

  const gov2 = JSON.parse(readFileSync(govPath, "utf8"));
  gov2.rootFiles = ["package.json", "../evil", "sub/*.md", ".git", "docs", "a".repeat(1) + ".txt"];
  for (let i = 0; i < 25; i++) gov2.rootFiles.push("extra-" + i + ".txt");
  writeFileSync(govPath, JSON.stringify(gov2, null, 2) + "\n", "utf8");
  const cfg2 = readGovernanceConfig(dir);
  check("非法项被过滤", !cfg2.rootFiles.includes("../evil") && !cfg2.rootFiles.includes("sub/*.md"), JSON.stringify(cfg2.rootFiles));
  check("非法项产生 warning", cfg2.warnings.some((w) => w.includes("非法项")), JSON.stringify(cfg2.warnings.slice(0, 3)));
  check("上限 20 生效", cfg2.rootFiles.length <= 20, String(cfg2.rootFiles.length));
  check("上限产生 warning", cfg2.warnings.some((w) => w.includes("上限")), JSON.stringify(cfg2.warnings.slice(0, 3)));
  check("目录/基础设施重名被过滤", !cfg2.rootFiles.includes("docs") && !cfg2.rootFiles.includes(".git"), JSON.stringify(cfg2.rootFiles));

  const withWarn = checkProject({ project: dir, version: "1.5.4" });
  check("check 返回配置 warning", withWarn.warnings.some((w) => w.includes("非法项")), JSON.stringify(withWarn.warnings.slice(0, 2)));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail ? "GOVERNANCE ROOTFILES FAIL(" + fail + ")" : "GOVERNANCE ROOTFILES OK");
process.exit(fail ? 1 : 0);
