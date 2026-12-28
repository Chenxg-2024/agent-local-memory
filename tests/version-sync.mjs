// 版本单一来源一致性：project-meta.json 必须与派生文件一致，GUI 不得硬编码版本号。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { docsDirOf } from "../engine/project-paths.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let bad = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (!ok) bad++;
}
const meta = JSON.parse(readFileSync(join(root, "project-meta.json"), "utf8"));
const version = String(meta.version || "");
check("project-meta.json 版本格式", /^\d+\.\d+\.\d+$/.test(version), version);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
check("package.json 与 project-meta 一致", pkg.version === version, "pkg=" + pkg.version);

const im = JSON.parse(readFileSync(join(root, "tools/install-manifest.json"), "utf8"));
check("install-manifest 与 project-meta 一致", im.version === version, "manifest=" + im.version);

for (const rel of ["adapters/workbuddy/.codebuddy-plugin/plugin.json", "adapters/workbuddy/.codebuddy-plugin/plugin-http.json"]) {
  const j = JSON.parse(readFileSync(join(root, rel), "utf8"));
  check(rel + " 与 project-meta 一致", j.version === version, "version=" + j.version);
}

const hermes = readFileSync(join(root, "adapters/hermes/SKILL.md"), "utf8");
const fm = hermes.match(/^version:\s*(.+)$/m);
check("Hermes SKILL frontmatter 一致", !!fm && fm[1].trim() === version, fm ? fm[1].trim() : "缺失");

const skill = readFileSync(join(root, "skills/agent-local-memory-journal/SKILL.md"), "utf8");
const sfm = skill.match(/^version:\s*(.+)$/m);
check("主 SKILL frontmatter 一致", !!sfm && sfm[1].trim() === version, sfm ? sfm[1].trim() : "缺失");

const projectBlueprintSkill = readFileSync(join(root, "skills/project-blueprint/SKILL.md"), "utf8");
const pbfm = projectBlueprintSkill.match(/^version:\s*(.+)$/m);
const pbfmValue = pbfm ? pbfm[1].trim().replace(/^["']|["']$/g, "") : "";
check("project-blueprint SKILL frontmatter 一致", !!pbfm && pbfmValue === version, pbfmValue || "缺失");
for (const extra of ["mermaid-flowchart-standard", "start-work-constraint"]) {
  const txt = readFileSync(join(root, "skills", extra, "SKILL.md"), "utf8");
  const m = txt.match(/^version:\s*(.+)$/m);
  check(extra + " SKILL frontmatter 一致", !!m && m[1].trim().replace(/^["']|["']$/g, "") === version, m ? m[1].trim() : "缺失");
}

const html = readFileSync(join(root, "gui/index.html"), "utf8");
check("GUI 使用版本占位符而非硬编码", html.includes("__ALM_VERSION__") && !/v?\d+\.\d+\.\d+ · 管理界面/.test(html));

const ver = readFileSync(join(root, "engine/version.mjs"), "utf8");
check("engine/version.mjs 以 project-meta 为唯一来源", /project-meta\.json/.test(ver) && /META\.version\s*\|\|/.test(ver));

// 文档与构建串只允许“声明/派生”，必须与唯一事实源一致；不一致即失败。
const build = (readFileSync(join(root, "local-memory.ts"), "utf8").match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
check("local-memory.ts 构建串为 dev 或版本前缀", build === "dev" || build.startsWith(version + "-"), build || "缺失");

const docDir = docsDirOf(root);
const readDoc = (name) => {
  try {
    return readFileSync(join(docDir, name), "utf8");
  } catch {
    return "";
  }
};
const plan = readDoc("BLUEPRINT.md");
const planTitle = (plan.match(/^#\s+(.+)$/m) || [])[1] || "";
if (/\d+\.\d+\.\d+/.test(planTitle)) {
  const v = planTitle.match(/(\d+\.\d+\.\d+)/)[1];
  check("BLUEPRINT 标题版本 = project-meta", v === version, v);
} else {
  check("BLUEPRINT 标题不含手写版本（由数字块声明）", true, "标题无版本号");
}
const readme = readDoc("README.md");
const rmVer = (readme.match(/agent-memory\s+(\d+\.\d+\.\d+)/) || [])[1] || "";
if (rmVer) check("README 版本 = project-meta", rmVer === version, rmVer);
else check("README 无手写版本（由数字块声明）", true, "未发现版本号");
for (const name of ["REVIEW-" + version + ".md", version + "-DELIVERY.md"]) {
  const text = readDoc(name);
  const declared = [...text.matchAll(/版本[：:]\s*\*{0,2}(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  const badV = declared.filter((v) => v !== version);
  check(name + " 版本声明一致", badV.length === 0, badV.length ? badV.join(",") : declared.join(",") || "未声明");
}

console.log(bad ? "\nVERSION SYNC FAIL " + bad : "\nVERSION SYNC OK");
process.exit(bad ? 1 : 0);
