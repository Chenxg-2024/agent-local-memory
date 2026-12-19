// 1.5.2：旧项目 AGENTS/P0 迁移。默认 dry-run，只替换四条 P0 行，保留其他章节。
// 1.5.4：追加“项目边界”章节（幂等），不覆盖用户自定义内容。
// 1.5.13：追加开工许可闸门、目录新口径、子项目章节；配置 configVersion:2 迁移（继承旧默认自动/自定义需 --migrate-config）。
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  renderAgents,
  DEFAULT_VERSION,
  PERMISSION_GATE_SECTION,
  NEW_DIRECTORY_BULLETS,
  OLD_DIRECTORY_BULLETS,
  SUBPROJECT_SECTION,
  DEFAULT_GOVERNANCE_CONFIG,
  LEGACY_GOVERNANCE_CONFIG,
} from "./governance.mjs";

const KEYS = ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："];
/** 1.5.13：备份写入 history/backups（不污染根目录；根只允许 AGENTS.md/progress.md 与六目录）。 */
function backupFileFor(root, file, stamp) {
  const bakDir = join(root, "history", "backups");
  mkdirSync(bakDir, { recursive: true });
  return join(bakDir, basename(file) + ".bak-" + stamp);
}
const BOUNDARY = [
  "## 项目边界",
  "",
  "- 本文件只治理本项目根内资产；不读取、不修改父项目或其他项目的治理文件与台账。",
  "- 父项目只登记本项目的“子项目指针”，不登记本项目内部文件。",
  "- 跨项目操作先停下问用户，不擅自合并、移动、覆盖。",
  "",
];

function norm(arr) {
  return arr.map((s) => String(s).trim()).filter(Boolean);
}
function sameLines(a, b) {
  const x = norm(a);
  const y = norm(b);
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}
function findHeading(lines, re) {
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i].trim())) return i;
  return -1;
}
function sectionEnd(lines, start) {
  for (let i = start + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i].trim())) return i;
  return lines.length;
}
function insertBefore(lines, headingRe, block) {
  const at = findHeading(lines, headingRe);
  if (at >= 0) lines.splice(at, 0, ...block);
  else lines.push("", ...block);
}

function ensureSection(lines, titleRe, template, label, result, opts = {}) {
  const at = findHeading(lines, titleRe);
  if (at >= 0) {
    const end = sectionEnd(lines, at);
    const cur = lines.slice(at, end);
    if (sameLines(cur, template)) return { state: "same" };
    result.warnings.push(titleRe.source + " 章节存在但正文与模板不一致（" + label + "），保留原样，请人工合并");
    return { state: "differ" };
  }
  if (opts.replaceOld) {
    const oldMatch = titleRe.test("## 目录") && sameLines(lines.slice(at + 1, sectionEnd(lines, at)), OLD_DIRECTORY_BULLETS);
    if (oldMatch) lines.splice(at, sectionEnd(lines, at) - at, ...template);
    return { state: "replaced" };
  }
  insertBefore(lines, /^##\s*禁止\s*$/, template);
  return { state: "added" };
}

function legacyExact(raw) {
  const L = LEGACY_GOVERNANCE_CONFIG;
  const keys = Object.keys(raw).sort();
  if (keys.join(",") !== "bundles,rootFiles,roots,skip") return false;
  return (
    JSON.stringify(raw.roots) === JSON.stringify(L.roots) &&
    JSON.stringify(raw.bundles) === JSON.stringify(L.bundles) &&
    JSON.stringify(raw.rootFiles) === JSON.stringify(L.rootFiles) &&
    JSON.stringify(raw.skip) === JSON.stringify(L.skip)
  );
}

function inspectConfig(root) {
  const p = join(root, "governance.json");
  if (!existsSync(p)) return { file: p, needed: false, kind: "no-config" };
  let raw;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { file: p, needed: false, kind: "invalid", error: "governance.json 解析失败，保留原样" };
  }
  if (legacyExact(raw)) return { file: p, needed: true, kind: "legacy-exact", raw };
  const rootsMissing = !Array.isArray(raw.roots) || !raw.roots.length;
  const bundlesMissing = !Array.isArray(raw.bundles);
  if (rootsMissing || bundlesMissing) return { file: p, needed: true, kind: "missing-fields", raw };
  if (Number(raw.configVersion) !== 2 || !raw.roots.includes("output") || raw.bundles.includes("output")) {
    return { file: p, needed: true, kind: "custom", raw };
  }
  return { file: p, needed: false, kind: "v2", raw };
}

function makeMigratedConfig(raw, kind) {
  if (kind === "legacy-exact") {
    return {
      configVersion: 2,
      roots: [...DEFAULT_GOVERNANCE_CONFIG.roots],
      rootFiles: [...DEFAULT_GOVERNANCE_CONFIG.rootFiles],
      skip: [...DEFAULT_GOVERNANCE_CONFIG.skip],
      bundles: [...DEFAULT_GOVERNANCE_CONFIG.bundles],
    };
  }
  const out = { ...raw, configVersion: 2 };
  const roots = Array.isArray(raw.roots) && raw.roots.length ? raw.roots.map(String) : [...DEFAULT_GOVERNANCE_CONFIG.roots];
  if (!roots.includes("output")) roots.push("output");
  out.roots = roots;
  const bundles = Array.isArray(raw.bundles) ? raw.bundles.map(String).filter((x) => x !== "output") : [...DEFAULT_GOVERNANCE_CONFIG.bundles];
  out.bundles = bundles;
  if (!Array.isArray(raw.rootFiles) || !raw.rootFiles.length) out.rootFiles = [...DEFAULT_GOVERNANCE_CONFIG.rootFiles];
  if (!Array.isArray(raw.skip)) out.skip = [...DEFAULT_GOVERNANCE_CONFIG.skip];
  return out;
}

export function upgradeAgents({ project, apply = false, version = DEFAULT_VERSION, migrateConfig = false } = {}) {
  const root = String(project || "");
  const file = join(root, "AGENTS.md");
  if (!existsSync(file)) return { ok: false, error: "缺少 AGENTS.md：" + file };
  const before = readFileSync(file, "utf8");
  const templateLines = renderAgents(version).split(/\r?\n/);
  const lines = before.split(/\r?\n/);
  const result = { ok: true, apply, replaced: 0, boundaryAdded: false, gate: "same", dir: "same", sub: "same", warnings: [], backups: [], changed: false };

  for (let i = 0; i < lines.length; i++) {
    if (/^>\s*\d+\.\d+\.\d+\s*治理入口/.test(lines[i].trim())) {
      const nextLine = `> ${version} 治理入口。根目录只允许本文件与 \`progress.md\`；其余资产按六目录归档。`;
      if (lines[i] !== nextLine) {
        lines[i] = nextLine;
        result.replaced++;
      }
      break;
    }
  }
  for (const key of KEYS) {
    const idx = lines.findIndex((l) => l.trim().startsWith("- " + key) || l.trim().startsWith(key));
    const src = templateLines.find((l) => l.includes(key));
    if (idx >= 0 && src && lines[idx] !== src) {
      lines[idx] = src;
      result.replaced++;
    }
  }
  if (!before.includes("## 项目边界")) {
    insertBefore(lines, /^##\s*禁止\s*$/, BOUNDARY);
    result.boundaryAdded = true;
  }

  // 开工许可闸门：插在四条 P0 之后、项目边界之前
  if (findHeading(lines, /^##\s*开工许可闸门/) >= 0) {
    const at = findHeading(lines, /^##\s*开工许可闸门/);
    const cur = lines.slice(at, sectionEnd(lines, at));
    if (sameLines(cur, PERMISSION_GATE_SECTION)) result.gate = "same";
    else {
      result.gate = "differ";
      result.warnings.push("## 开工许可闸门 章节存在但正文与模板不一致，保留原样，请人工合并");
    }
  } else {
    const at = findHeading(lines, /^##\s*项目边界/);
    if (at >= 0) lines.splice(at, 0, ...PERMISSION_GATE_SECTION);
    else insertBefore(lines, /^##\s*禁止\s*$/, PERMISSION_GATE_SECTION);
    result.gate = "added";
  }

  // 目录段：旧 1.5.12 模板整段替换；自定义保留警告
  const dirAt = findHeading(lines, /^##\s*目录\s*$/);
  if (dirAt >= 0) {
    const dirEnd = sectionEnd(lines, dirAt);
    const curDir = lines.slice(dirAt, dirEnd);
    if (sameLines(curDir, ["## 目录", "", ...NEW_DIRECTORY_BULLETS, ""])) result.dir = "same";
    else if (sameLines(curDir, ["## 目录", "", ...OLD_DIRECTORY_BULLETS, ""])) {
      lines.splice(dirAt, dirEnd - dirAt, "## 目录", "", ...NEW_DIRECTORY_BULLETS, "");
      result.dir = "replaced";
    } else {
      result.dir = "differ";
      result.warnings.push("## 目录 章节被自定义或旧版本不一致，保留原样，请人工合并新目录口径");
    }
  } else {
    insertBefore(lines, /^##\s*禁止\s*$/, ["## 目录", "", ...NEW_DIRECTORY_BULLETS, ""]);
    result.dir = "added";
  }

  // 子项目章节（放在目录之后、禁止之前）
  const subAt = findHeading(lines, /^##\s*子项目/);
  if (subAt >= 0) {
    const cur = lines.slice(subAt, sectionEnd(lines, subAt));
    if (sameLines(cur, SUBPROJECT_SECTION)) result.sub = "same";
    else {
      result.sub = "differ";
      result.warnings.push("## 子项目 章节存在但正文与模板不一致，保留原样，请人工合并");
    }
  } else {
    insertBefore(lines, /^##\s*禁止\s*$/, SUBPROJECT_SECTION);
    result.sub = "added";
  }

  const after = lines.join("\n");
  const agentsChanged = after !== before;
  if (agentsChanged) result.changed = true;
  if (apply && agentsChanged) {
    const bak = backupFileFor(root, file, Date.now());
    copyFileSync(file, bak);
    result.backups.push(bak);
    writeFileSync(file, after, "utf8");
  }

  // governance.json 配置迁移
  const cfgInfo = inspectConfig(root);
  result.configMigration = { needed: cfgInfo.needed, kind: cfgInfo.kind, applied: false, backup: "" };
  if (cfgInfo.kind === "invalid") result.warnings.push(cfgInfo.error);
  if (cfgInfo.needed) {
    const allowed = cfgInfo.kind === "legacy-exact" || migrateConfig === true;
    if (!allowed) {
      result.warnings.push("governance.json 为自定义/缺字段配置（" + cfgInfo.kind + "），未自动迁移；如确认升级请加 --migrate-config");
    } else if (apply) {
      const next = makeMigratedConfig(cfgInfo.raw, cfgInfo.kind);
      const bak = backupFileFor(root, cfgInfo.file, Date.now());
      copyFileSync(cfgInfo.file, bak);
      result.backups.push(bak);
      writeFileSync(cfgInfo.file, JSON.stringify(next, null, 2) + "\n", "utf8");
      result.configMigration.applied = true;
      result.configMigration.backup = bak;
      result.changed = true;
    }
  }
  result.backup = result.backups[0] || "";
  return result;
}
