// 1.5.2：文档契约一致性。校验 PLAN/README/AGENTS/SKILL、P0 四处、脚本契约、归档规则。
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootOf, isPackaged } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
if (isPackaged(pkgRoot)) {
  console.log("SKIP contract-consistency 依赖源码仓 docs/history/AGENTS（包内布局）");
  process.exit(77);
}
const repoRoot = repoRootOf(pkgRoot);
const strict = process.argv.includes("--strict");
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const readJson = (p) => {
  try {
    return JSON.parse(read(p));
  } catch {
    return {};
  }
};
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const meta = readJson(join(pkgRoot, "project-meta.json"));
const version = String(meta.version || "");
const plan = read(join(repoRoot, "docs", "BLUEPRINT.md"));
const readme = read(join(repoRoot, "docs", "README.md"));
const agents = read(join(repoRoot, "AGENTS.md"));
const skill = read(join(pkgRoot, "skills", "project-governance", "SKILL.md"));
const gov = read(join(pkgRoot, "engine", "governance.mjs"));
const manifest = readJson(join(pkgRoot, "tools", "install-manifest.json"));

// 1) E4 契约路径存在
const e4Start = plan.indexOf("## E4.");
const e4End = plan.indexOf("## E5.", e4Start);
const e4 = e4Start >= 0 && e4End > e4Start ? plan.slice(e4Start, e4End) : "";
const e4Paths = new Set();
for (const m of e4.matchAll(/`((?:tools|engine|tests|scripts)\/[^`\s]+\.(?:mjs|ps1|sh|py))`/g)) e4Paths.add(m[1]);
const missing = [...e4Paths].filter((p) => !existsSync(join(pkgRoot, p)) && !existsSync(join(repoRoot, p)));
check("E4 契约路径存在", e4Paths.size > 0 && missing.length === 0, missing.join(",") || "paths=" + e4Paths.size);

// 2) 包内清单覆盖（dirs 或 files 首段）
const dirs = new Set(manifest.dirs || []);
const files = new Set(manifest.files || []);
const uncovered = [...e4Paths].filter((p) => {
  const top = p.split("/")[0];
  if (dirs.has(top)) return false;
  if (files.has(p)) return false;
  if (top === "scripts" && files.has(p.split("/").pop())) return false;
  return true;
});
check("安装清单覆盖 E4 脚本", uncovered.length === 0, uncovered.join(",") || "all");

// 3) P0 四处一致
const keys = ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："];
const p0Texts = (gov.match(/const P0_TEXTS = \[([\s\S]*?)\];/) || [])[1] || "";
for (const k of keys) {
  check("P0 一致 AGENTS " + k, agents.includes(k));
  check("P0 一致 PLAN " + k, plan.includes(k));
  check("P0 一致 governance 模板 " + k, p0Texts.includes(k));
}

// 4) 文档职责关键词
check("PLAN 唯一规范源", plan.includes("唯一规范源"));
check("README 写执行", readme.includes("执行"));
check("AGENTS 唯一入口", agents.includes("唯一入口"));
check("SKILL 执行步骤", skill.includes("执行步骤"));

// 5) 可复用开关
for (const k of ["governance.json", "--adopt", "--no-coverage", "rollback"]) {
  check("可复用开关 PLAN " + k, plan.includes(k));
  check("可复用开关 README " + k, readme.includes(k));
  check("可复用开关 SKILL " + k, skill.includes(k));
}

// 6) 归档规则
for (const k of ["history/<version>/", "history/archive/", "历史归档"]) {
  check("归档规则 PLAN " + k, plan.includes(k));
}

// 7) 旧版本未归档（docs 旧版且台账生效）
const ledger = read(join(repoRoot, "docs", "资产台账.md"));
const active = new Set();
for (const line of ledger.split(/\r?\n/)) {
  if (!/^\| A-\d+ \|/.test(line)) continue;
  const c = line.split("|").map((s) => s.trim());
  if (c[7] !== "生效") continue;
  active.add((c[11] || "").replace(/\\/g, "/"));
}
const oldDocs = [];
const archiveWhitelist = new Set(["1.4.8-ACCEPTANCE.md"]);
const archivedVersions = ["1.4.8", "1.5.0", "1.5.1"];
const walkDocs = (dir, rel = "") => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) {
      walkDocs(join(dir, e.name), next);
      continue;
    }
    if (archiveWhitelist.has(e.name)) continue;
    if (!archivedVersions.some((v) => new RegExp("(?:^|[/_-])" + v.replace(/\./g, "\\.") + "(?!\\d)").test(next))) continue;
    if (active.has("docs/" + next)) oldDocs.push(next);
  }
};
if (existsSync(join(repoRoot, "docs"))) walkDocs(join(repoRoot, "docs"));
if (strict) check("当前 docs 无旧版本生效", oldDocs.length === 0, oldDocs.join(",") || "none");
else if (oldDocs.length) console.log("WARN  docs 旧版本未归档（批次 3 归档后 --strict 转 FAIL） :: " + oldDocs.join(","));
else console.log("PASS  docs 无旧版本生效");

// 8) output 旧包警告（不 FAIL）
const outDir = join(repoRoot, "output");
const zips = existsSync(outDir) ? readdirSync(outDir).filter((n) => n.endsWith("." + "zip")) : [];
const cur = zips.filter((n) => n.includes(version + "-")).sort((a, b) => statSync(join(outDir, b)).mtimeMs - statSync(join(outDir, a)).mtimeMs);
const oldZips = zips.filter((n) => !cur.includes(n));
if (oldZips.length) console.log("WARN  output 旧包未归档 :: " + oldZips.join(","));
else console.log("PASS  output 只有当前包");

console.log(fail ? "CONTRACT CONSISTENCY FAIL(" + fail + ")" : "CONTRACT CONSISTENCY OK");
process.exit(fail ? 1 : 0);
