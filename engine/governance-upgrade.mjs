// 1.5.2：旧项目 AGENTS/P0 迁移。默认 dry-run，只替换四条 P0 行，保留其他章节。
// 1.5.4：追加“项目边界”章节（幂等），不覆盖用户自定义内容。
import { readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { renderAgents } from "./governance.mjs";

const KEYS = ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："];
const BOUNDARY = [
  "## 项目边界",
  "",
  "- 本文件只治理本项目根内资产；不读取、不修改父项目或其他项目的治理文件与台账。",
  "- 父项目只登记本项目的“子项目指针”，不登记本项目内部文件。",
  "- 跨项目操作先停下问用户，不擅自合并、移动、覆盖。",
  "",
];

export function upgradeAgents({ project, apply = false, version = "1.5.2" } = {}) {
  const file = join(String(project || ""), "AGENTS.md");
  if (!existsSync(file)) return { ok: false, error: "缺少 AGENTS.md：" + file };
  const before = readFileSync(file, "utf8");
  const templateLines = renderAgents(version).split(/\r?\n/);
  const lines = before.split(/\r?\n/);
  let replaced = 0;
  for (const key of KEYS) {
    const idx = lines.findIndex((l) => l.trim().startsWith("- " + key) || l.trim().startsWith(key));
    const src = templateLines.find((l) => l.includes(key));
    if (idx >= 0 && src && lines[idx] !== src) {
      lines[idx] = src;
      replaced++;
    }
  }
  let boundaryAdded = false;
  if (!before.includes("## 项目边界")) {
    const at = lines.findIndex((l) => l.trim() === "## 禁止");
    if (at >= 0) lines.splice(at, 0, ...BOUNDARY);
    else lines.push("", ...BOUNDARY);
    boundaryAdded = true;
  }
  const after = lines.join("\n");
  let backup = "";
  if (apply && (replaced > 0 || boundaryAdded)) {
    backup = file + ".bak-" + Date.now();
    copyFileSync(file, backup);
    writeFileSync(file, after, "utf8");
  }
  return { ok: true, apply, replaced, boundaryAdded, backup, changed: replaced > 0 || boundaryAdded };
}
