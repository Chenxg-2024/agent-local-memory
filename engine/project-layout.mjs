// 1.5.0：项目根目录规范。根只允许 AGENTS.md、progress.md 和六个目录。
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const ROOT_FILES = ["AGENTS.md", "progress.md"];
// 基础设施文件：不是项目资产，但必须允许存在于根（当前仅治理扫描配置）。
export const ROOT_INFRA_FILES = ["governance.json"];
export const ROOT_DIRS = ["history", "trash", "scripts", "docs", "output", "programfiles"];

/**
 * 校验目录结构。
 * @param {string} root
 * @returns {{ok:boolean, errors:string[], entries:{name:string,type:string}[]}}
 */
export function validateLayout(root) {
  const errors = [];
  if (!existsSync(root)) return { ok: false, errors: ["ROOT_MISSING: " + root], entries: [] };
  const entries = readdirSync(root, { withFileTypes: true }).map((d) => ({
    name: d.name,
    type: d.isDirectory() ? "dir" : d.isFile() ? "file" : "other",
  }));
  for (const e of entries) {
    if (e.type === "dir") {
      if (!ROOT_DIRS.includes(e.name)) errors.push("EXTRA_DIR: " + e.name);
      continue;
    }
    if (e.type === "file") {
      if (!ROOT_FILES.includes(e.name) && !ROOT_INFRA_FILES.includes(e.name)) {
        if (e.name.toLowerCase() === "agent.md") errors.push("AGENT_MD_LOWERCASE: 必须用 AGENTS.md");
        else errors.push("EXTRA_FILE: " + e.name);
      }
      continue;
    }
    errors.push("UNSUPPORTED_ENTRY: " + e.name);
  }
  for (const f of ROOT_FILES) if (!entries.some((e) => e.name === f && e.type === "file")) errors.push("MISSING_FILE: " + f);
  for (const d of ROOT_DIRS) if (!entries.some((e) => e.name === d && e.type === "dir")) errors.push("MISSING_DIR: " + d);
  return { ok: errors.length === 0, errors, entries };
}

/** 目录存在且是目录。 */
export function isDir(root, name) {
  try {
    return statSync(join(root, name)).isDirectory();
  } catch {
    return false;
  }
}
