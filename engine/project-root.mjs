// 1.5.2：项目根解析与台账项目标识（名称 + 根路径哈希）。
// 硬约束：所有 ledger/governance 写操作必须先解析项目根；台账头标识与当前根不一致即拒绝。
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const PROJECT_HEADER_PREFIX = "> 项目：";
export const PROJECT_HEADER_MARK = "根路径哈希：";

/** 向上查找同时含 AGENTS.md 与 progress.md 的项目根；找不到返回 ""。 */
export function resolveProjectRoot(start = process.cwd()) {
  let dir = resolve(String(start || process.cwd()));
  for (;;) {
    if (existsSync(join(dir, "AGENTS.md")) && existsSync(join(dir, "progress.md"))) return dir;
    const parent = dirname(dir);
    if (parent === dir || !parent) return "";
    dir = parent;
  }
}

/** 项目身份：名称 + 规范化根路径 sha256 前 12 位。 */
export function projectIdentity(root) {
  const abs = resolve(String(root || ""));
  if (!abs || !existsSync(abs) || !statSync(abs).isDirectory()) return { name: "", hash: "", line: "" };
  const name = basename(abs);
  const normalized = process.platform === "win32" ? abs.toLowerCase() : abs;
  const hash = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
  return { name, hash, line: PROJECT_HEADER_PREFIX + name + " · " + PROJECT_HEADER_MARK + hash };
}

/** 读取台账头项目标识；无标识返回 null。 */
export function readProjectHeader(markdown) {
  for (const line of String(markdown == null ? "" : markdown).split(/\r?\n/)) {
    const idx = line.indexOf(PROJECT_HEADER_PREFIX);
    if (idx < 0) continue;
    const body = line.slice(idx + PROJECT_HEADER_PREFIX.length).trim();
    const name = body.split("·")[0].trim();
    const m = body.match(/根路径哈希：([0-9a-f]{6,64})/i);
    return { name, hash: m ? m[1].toLowerCase() : "" };
  }
  return null;
}

/** 注入/更新项目标识注释行；不放宽 12 列。 */
export function injectProjectHeader(markdown, identity) {
  const text = String(markdown == null ? "" : markdown);
  if (!identity || !identity.name || !identity.hash) return text;
  const lines = text.split(/\r?\n/);
  const head = lines.findIndex((l) => /^#\s+/.test(l));
  const existing = lines.findIndex((l) => l.includes(PROJECT_HEADER_PREFIX));
  if (existing >= 0) {
    lines[existing] = identity.line;
    return lines.join("\n");
  }
  const at = head >= 0 ? head + 1 : 0;
  lines.splice(at, 0, "", identity.line);
  return lines.join("\n");
}

/** 校验目标项目与当前根一致；返回 {ok, error}。 */
export function verifyProjectRoot(root, markdown, expected = null) {
  const identity = expected || projectIdentity(root);
  const header = readProjectHeader(markdown);
  if (!header) return { ok: true, identity, legacy: true };
  if (header.hash !== identity.hash || header.name !== identity.name) {
    return {
      ok: false,
      identity,
      header,
      error:
        "台账项目标识与当前项目根不一致：台账=" +
        header.name +
        "/" +
        header.hash +
        "，当前=" +
        identity.name +
        "/" +
        identity.hash +
        "；拒绝跨项目写入",
    };
  }
  return { ok: true, identity, header };
}
