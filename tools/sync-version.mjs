// 版本同步工具：project-meta.json 是唯一人工维护的版本来源。
// 其它需要字面量版本号的文件（npm package.json、WorkBuddy 模板清单、Hermes skill frontmatter）
// 由本脚本派生；改版本只需要：改 project-meta.json → node tools/sync-version.mjs
// 运行时读取的地方（engine/version.mjs、install.ps1、GUI、OpenCode 插件）都直接引用 project-meta。
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const meta = JSON.parse(readFileSync(join(root, "project-meta.json"), "utf8"));
const version = String(meta.version || "").trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("project-meta.json 的 version 不合法: " + JSON.stringify(version));
  process.exit(1);
}

const changed = [];
function patchJson(rel) {
  const file = join(root, rel);
  const text = readFileSync(file, "utf8");
  const next = text.replace(/"version"\s*:\s*"[^"]*"/, '"version": "' + version + '"');
  if (next !== text) {
    writeFileSync(file, next, "utf8");
    changed.push(rel);
  }
}
function patchFrontmatter(rel) {
  const file = join(root, rel);
  const text = readFileSync(file, "utf8");
  const next = text.replace(/^version:\s*.*$/m, "version: " + version);
  if (next !== text) {
    writeFileSync(file, next, "utf8");
    changed.push(rel);
  }
}

patchJson("package.json");
patchJson("tools/install-manifest.json");
patchJson("adapters/workbuddy/.codebuddy-plugin/plugin.json");
patchJson("adapters/workbuddy/.codebuddy-plugin/plugin-http.json");
patchFrontmatter("adapters/hermes/SKILL.md");
patchFrontmatter("skills/agent-local-memory-journal/SKILL.md");
patchFrontmatter("skills/project-governance/SKILL.md");
// 1.6.0：补齐所有内置 Skill frontmatter（version-sync 与 alm-fastcheck 均要求全部一致）
try {
  for (const d of readdirSync(join(root, "skills"), { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const rel = "skills/" + d.name + "/SKILL.md";
    if (existsSync(join(root, rel))) patchFrontmatter(rel);
  }
} catch {}

console.log("version=" + version + " 已同步: " + (changed.length ? changed.join(", ") : "（无变化）"));
