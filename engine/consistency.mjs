// 1.5.9：文档/运行时/安装包一致性检查。
// 目标：版本、必需文档、文档声明（命令/工具/参数）、历史标记、包/运行时一致。
// 无 docs/consistency.json 时只做保守版本/存在检查，不猜工具名。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, basename, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { docsDirOf, findDoc } from "./project-paths.mjs";

const VERSION_RE = /(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/;
const ARCHIVE_RE = /\[历史归档\]|status:\s*archived|归档/;

function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
function readJson(file) {
  try {
    return JSON.parse(read(file));
  } catch {
    return null;
  }
}
function sha(file) {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
}
function docsDir(root) {
  return docsDirOf(root);
}
function assetPath(root, rel) {
  const candidates = [
    join(root, rel),
    join(root, "programfiles", "agent-memory-cross", rel),
    join(root, "programfiles", "agent-memory-cross", "programfiles", "agent-memory-cross", rel),
  ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}
function firstMatch(text, re) {
  const m = String(text || "").match(re);
  return m ? m[1] : "";
}

export function loadManifest(root) {
  let file = findDoc(root, "consistency.json");
  if (!existsSync(file)) file = findDoc(root, "一致性清单.json");
  if (!existsSync(file)) return null;
  const j = readJson(file);
  if (!j || typeof j !== "object") throw new Error("一致性清单.json 解析失败");
  return j;
}

export function checkVersionConsistency(root) {
  const results = [];
  const meta = readJson(join(root, "project-meta.json")) || {};
  const pkg = readJson(join(root, "package.json")) || {};
  const manifest = readJson(join(root, "tools", "install-manifest.json")) || {};
  const version = String(meta.version || pkg.version || "");
  const add = (name, actual, detail = "") => results.push({ name, ok: !!actual && actual === version, actual, expected: version, detail });
  add("project-meta.json", String(meta.version || ""));
  add("package.json", String(pkg.version || ""));
  add("tools/install-manifest.json", String(manifest.version || ""));
  const docs = docsDir(root);
  const readme = read(findDoc(root, "README.md"));
  if (readme) {
    const v = firstMatch(readme, /(?:agent-memory|版本[：:\s]+)\s*v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/i) || firstMatch(readme, VERSION_RE);
    add("README.md 版本", v);
  }
  const plan = read(findDoc(root, "BLUEPRINT.md"));
  if (plan) {
    const v = firstMatch(plan, /^#\s+.*?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/m) || firstMatch(plan, /(?:BLUEPRINT|PLAN)\s*版本[：:\s]*v?(\d+\.\d+\.\d+)/i);
    add("BLUEPRINT.md 版本", v);
  }
  const changelog = read(findDoc(root, "CHANGELOG.md"));
  if (changelog) {
    const line = changelog.split(/\r?\n/).find((l) => /^##\s+/.test(l) && !/unreleased/i.test(l)) || "";
    const v = firstMatch(line, VERSION_RE);
    add("CHANGELOG 最新版本", v);
  }
  const skill = read(join(root, "skills", "agent-local-memory-journal", "SKILL.md"));
  if (skill) {
    const v = firstMatch(skill, /^version:\s*v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/m);
    add("主 SKILL frontmatter 版本", v);
  }
  return { version, results };
}

export function checkDocsInventory(root, manifest) {
  const results = [];
  const docs = docsDir(root);
  const required = Array.isArray(manifest && manifest.docs) && manifest.docs.length
    ? manifest.docs
    : ["README.md", "BLUEPRINT.md", "CHANGELOG.md"];
  for (const name of required) {
    const file = findDoc(root, name);
    results.push({ name: "文档存在 " + name, ok: existsSync(file), actual: existsSync(file) ? "存在" : "缺失", expected: "存在" });
  }
  const historyGlobs = Array.isArray(manifest && manifest.historyCheck) ? manifest.historyCheck : [];
  if (historyGlobs.length && existsSync(docs)) {
    const files = readdirSync(docs).filter((f) => /\.md$/i.test(f));
    const projectVersion = String((readJson(join(root, "project-meta.json")) || {}).version || "");
    for (const file of files) {
      const hit = historyGlobs.some((g) => {
        const re = new RegExp("^" + String(g).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
        return re.test(file);
      });
      if (!hit) continue;
      const text = read(join(docs, file));
      const head = text.split(/\r?\n/).slice(0, 20).join("\n");
      if (ARCHIVE_RE.test(head)) continue;
      const v = firstMatch(text, VERSION_RE);
      if (v && projectVersion && v !== projectVersion) {
        results.push({ name: "历史文档标记 " + file, ok: false, actual: "未标记 " + v, expected: "history/ 或 [历史归档]" });
      }
    }
  }
  return { results };
}

function docTexts(root, names) {
  const out = [];
  for (const name of names || []) {
    const file = findDoc(root, name);
    out.push({ name, text: read(file), exists: existsSync(file) });
  }
  return out;
}

export function checkDocClaims(root, manifest) {
  const results = [];
  if (!manifest) return { results };
  const docs = docTexts(root, manifest.docs || []);
  const all = docs.map((d) => d.text).join("\n");
  const need = (label, ok, detail = "") => results.push({ name: label, ok, actual: ok ? "存在" : "缺失", expected: detail || "存在" });
  for (const cmd of manifest.commands || []) {
    need("命令被文档提及 " + cmd, all.includes(String(cmd)));
  }
  for (const tool of manifest.mcpTools || []) {
    need("MCP 工具被文档提及 " + tool, all.includes(String(tool)));
  }
  for (const [file, items] of Object.entries(manifest.docsCoverage || {})) {
    const rootFile = assetPath(root, file);
    const d = docs.find((x) => x.name === file) || { text: read(existsSync(rootFile) ? rootFile : join(docsDir(root), file)) };
    for (const item of items || []) {
      results.push({ name: file + " 覆盖 " + item, ok: String(d.text || "").includes(String(item)), actual: String(d.text || "").includes(String(item)) ? "存在" : "缺失", expected: "出现 " + item });
    }
  }
  for (const [cmd, params] of Object.entries(manifest.commandSignatures || {})) {
    const hit = docs.some((d) => d.text.includes(cmd));
    const allParams = (params || []).every((p) => all.includes(p));
    results.push({ name: "命令参数 " + cmd, ok: hit && allParams, actual: hit ? (allParams ? "参数齐全" : "缺参数") : "命令缺失", expected: (params || []).join(",") });
  }
  for (const [tool, params] of Object.entries(manifest.toolSignatures || {})) {
    const hit = all.includes(tool);
    const allParams = (params || []).every((p) => all.includes(p));
    results.push({ name: "工具参数 " + tool, ok: hit && allParams, actual: hit ? (allParams ? "参数齐全" : "缺参数") : "工具缺失", expected: (params || []).join(",") });
  }
  const ex = manifest.packageDocsExceptions;
  if (ex !== undefined) {
    if (!Array.isArray(ex)) {
      results.push({ name: "packageDocsExceptions 结构", ok: false, actual: "非数组", expected: "对象数组" });
    } else {
      for (const item of ex) {
        const ok = item && typeof item === "object" && item.glob && item.reason && item.addedIn && item.reviewedBy;
        results.push({ name: "例外治理 " + String(item && item.glob || "?"), ok, actual: ok ? "完整" : "缺字段", expected: "{glob,reason,addedIn,reviewedBy}" });
      }
    }
  }
  return { results };
}

export function checkPackageRuntime(packageDir, runtimeDir, options = {}) {
  const results = [];
  const pkgMeta = readJson(join(packageDir, "project-meta.json")) || {};
  const rtMeta = readJson(join(runtimeDir, "project-meta.json")) || {};
  const okVersion = !!pkgMeta.version && pkgMeta.version === rtMeta.version;
  results.push({ name: "包/运行时版本一致", ok: okVersion, actual: String(pkgMeta.version || "") + "/" + String(rtMeta.version || ""), expected: "相同" });
  if (options.release === true && existsSync(join(packageDir, "engine"))) {
    for (const name of ["engine/cli.mjs", "engine/mcp-server.mjs", "skills/agent-local-memory-journal/SKILL.md"]) {
      results.push({ name: "包内关键文件 " + name, ok: existsSync(join(packageDir, name)), actual: existsSync(join(packageDir, name)) ? "存在" : "缺失", expected: "存在" });
    }
  }
  if (options.release === true) {
    const manifest = loadManifest(packageDir) || {};
    const exceptions = Array.isArray(manifest.packageDocsExceptions) ? manifest.packageDocsExceptions : [];
    const globOk = (file) => exceptions.some((e) => {
      const re = new RegExp("^" + String(e.glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
      return re.test(file) && e.reason && e.addedIn && e.reviewedBy;
    });
    const docs = join(packageDir, "docs");
    const rtDocs = join(runtimeDir, "docs");
    if (existsSync(docs) && existsSync(rtDocs)) {
      for (const file of readdirSync(docs).filter((f) => /\.md$/i.test(f))) {
        if (globOk(file)) continue;
        const a = sha(join(docs, file));
        const b = sha(join(rtDocs, file));
        if (a && b && a !== b) results.push({ name: "包/工作区文档一致 " + file, ok: false, actual: "不同", expected: "相同" });
      }
    }
  }
  return { results };
}

export function resolveConsistencyRoot(root) {
  const candidates = [
    root,
    join(root, "programfiles", "agent-memory-cross"),
    join(root, "programfiles", "agent-memory-cross", "programfiles", "agent-memory-cross"),
  ];
  return candidates.find((p) => existsSync(join(p, "project-meta.json")) && existsSync(join(p, "package.json"))) || root;
}

export function runConsistency(root, options = {}) {
  const base = resolveConsistencyRoot(root);
  const version = checkVersionConsistency(base);
  const manifest = loadManifest(base);
  const inventory = checkDocsInventory(base, manifest);
  const claims = checkDocClaims(base, manifest);
  const all = [...version.results, ...inventory.results, ...claims.results];
  let pkg = { results: [] };
  if (options.packageDir) pkg = checkPackageRuntime(options.packageDir, options.runtimeDir || base, { release: options.release === true });
  const results = [...all, ...pkg.results];
  const failed = results.filter((x) => !x.ok);
  return { ok: failed.length === 0, version: version.version, results, failed };
}
