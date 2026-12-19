// 1.5.4：治理写前内容校验（OpenCode 插件 / Codex/WorkBuddy PreToolUse 共用）。
// 原则：只校验“全量写入内容”的结构；edit 片段与 shell 命令放行，由事后 governance check 兜底。
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const P0_KEYS = ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："];
const SIX_DIRS = ["docs", "history", "trash", "scripts", "output", "programfiles"];
const PROGRESS_HEADER =
  "| 任务描述 | 过关标准 | 计划 | 测试 | 自检 | 验收 | 复核 | 初盘通过标识 | 复盘原因 | 复盘测试 | 复盘验收 | 复盘通过标识 | 证据/备注 | 开始执行时间 | 完成时间 |";
const LEDGER_HEADER_PREFIX = "| 序号 | 资产名称 |";

export function governanceFileKind(filePath) {
  const base = basename(String(filePath == null ? "" : filePath).replace(/\\/g, "/"));
  if (base === "AGENTS.md") return "agents";
  if (base === "progress.md") return "progress";
  if (base === "资产台账.md") return "ledger";
  return "";
}

/** 向上查找同时含 AGENTS.md 与 progress.md 的项目根；找不到返回 ""。 */
export function findGovernanceRoot(start) {
  let dir = resolve(String(start || process.cwd()));
  for (;;) {
    if (existsSync(join(dir, "AGENTS.md")) && existsSync(join(dir, "progress.md"))) return dir;
    const parent = dirname(dir);
    if (parent === dir || !parent) return "";
    dir = parent;
  }
}

/** 判断一段内容是否是“全量治理文件”，而不是 edit 片段。 */
export function isFullGovernanceContent(kind, text) {
  const s = String(text == null ? "" : text);
  if (kind === "agents") return s.includes("## 四条 P0");
  if (kind === "progress") return s.includes("## 统计");
  if (kind === "ledger") return s.includes("## 变更记录") || s.includes(LEDGER_HEADER_PREFIX);
  return false;
}

export function validateGovernanceContent(kind, content) {
  const text = String(content == null ? "" : content);
  if (!text.trim()) return { ok: false, error: "写入内容为空" };
  if (kind === "agents") {
    for (const key of P0_KEYS) {
      if (!text.includes(key)) return { ok: false, error: "AGENTS.md 缺 P0 条款：" + key };
    }
    for (const dir of SIX_DIRS) {
      if (!text.includes("`" + dir + "/`")) return { ok: false, error: "AGENTS.md 缺目录说明：" + dir };
    }
    return { ok: true };
  }
  if (kind === "progress") {
    if (!text.includes(PROGRESS_HEADER)) return { ok: false, error: "progress.md 缺 15 列表头" };
    if (!/^#\s+.+\s+\d+\.\d+\.\d+\s+任务分解总表/m.test(text)) {
      return { ok: false, error: "progress.md 标题缺版本号" };
    }
    return { ok: true };
  }
  if (kind === "ledger") {
    const header = text.split(/\r?\n/).find((l) => l.trim().startsWith(LEDGER_HEADER_PREFIX));
    if (!header) return { ok: false, error: "资产台账缺 12 列表头" };
    const cols = header.split("|").length - 2;
    if (cols !== 12) return { ok: false, error: "资产台账列数不是 12（实际 " + cols + "）" };
    if (!text.includes("## 变更记录")) return { ok: false, error: "资产台账缺变更记录章节" };
    return { ok: true };
  }
  return { ok: true };
}

/**
 * 写前放行判断：
 * - 非治理文件 / 无 path（shell 命令）/ 找不到项目根 → 放行；
 * - 无内容（只读或宿主未给内容）→ 放行；
 * - 首次创建或全量覆盖 → 校验内容结构；
 * - edit 片段 → 放行（事后 check 兜底）。
 */
export function evaluateGovernanceWrite({ path, content, cwd } = {}) {
  const rawPath = String(path == null ? "" : path).trim();
  if (!rawPath) return { allow: true, reason: "无文件路径（命令或只读）" };
  const kind = governanceFileKind(rawPath);
  if (!kind) return { allow: true, reason: "非治理文件" };

  const abs = resolve(String(cwd || process.cwd()), rawPath);
  const root = findGovernanceRoot(dirname(abs));
  if (!root) return { allow: true, reason: "未找到项目根（未初始化）" };

  const text = String(content == null ? "" : content);
  if (!text.trim()) return { allow: true, reason: "无写入内容（只读或命令）" };

  const exists = existsSync(abs);
  if (exists && !isFullGovernanceContent(kind, text)) {
    return { allow: true, kind, root, reason: "edit 片段，交由事后 check" };
  }
  const result = validateGovernanceContent(kind, text);
  if (!result.ok) return { allow: false, kind, root, reason: result.error };
  return { allow: true, kind, root, reason: exists ? "全量覆盖内容校验通过" : "首次创建内容校验通过" };
}
