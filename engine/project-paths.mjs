// 1.5.0：源码包在 programfiles/agent-memory-cross，文档/台账在仓库根 docs。
// 本模块统一“包根 W / 仓库根 / 文档路径”的解析，避免每个工具各写一套。
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** W 为包根；源码布局返回仓库根，解压包布局返回 W 自身。 */
export function repoRootOf(W) {
  if (basename(dirname(W)) === "programfiles") return dirname(dirname(W));
  return W;
}

export function docsDirOf(W) {
  const repo = repoRootOf(W);
  const a = join(repo, "docs");
  const b = join(W, "docs");
  if (existsSync(a)) return a;
  if (existsSync(b)) return b;
  return a;
}

/** 依次在包根、仓库 docs、仓库根找受管文档；返回首个存在路径，缺省返回仓库 docs 路径。 */
export function findDoc(W, name) {
  const repo = repoRootOf(W);
  // 1.5.14：原 docs/PLAN.md 统一改名为 docs/BLUEPRINT.md；调用方直接传 BLUEPRINT.md，不保留旧名 fallback。
  const candidates = [join(W, name), join(repo, "docs", name), join(repo, name), join(W, "docs", name)];
  return candidates.find((p) => existsSync(p)) || join(repo, "docs", name);
}

/** progress.md：根 progress 优先，其次包内/文档。 */
export function progressPathOf(W) {
  const repo = repoRootOf(W);
  const candidates = [join(repo, "progress.md"), join(W, "progress.md"), join(repo, "docs", "progress.md")];
  return candidates.find((p) => existsSync(p)) || join(repo, "progress.md");
}

/** 资产台账：仓库 docs 优先，其次包内 docs。 */
export function ledgerPathOf(W) {
  return findDoc(W, "资产台账.md");
}

/** 交付包输出目录：仓库根 output；解压包内部则用包根。 */
export function outputDirOf(W) {
  const repo = repoRootOf(W);
  return repo === W ? join(W, "output") : join(repo, "output");
}

/** 源码仓库的 scripts 目录；解压包没有 scripts 时返回包根。 */
export function scriptsDirOf(W) {
  const repo = repoRootOf(W);
  const scripts = join(repo, "scripts");
  return existsSync(scripts) ? scripts : W;
}

/** 包内/运行时布局（repoRootOf 返回自身）；源码仓布局为 false。 */
export function isPackaged(W) {
  return repoRootOf(W) === W;
}

/** 测试目录：源码根与包根都在 W/tests。 */
export function testsDirOf(W) {
  return join(W, "tests");
}

/** 依次在包根、仓库根找仓库内文件；找不到返回空串。 */
export function findRepoFile(W, rel) {
  const repo = repoRootOf(W);
  const candidates = [join(W, rel), join(repo, rel), join(W, "programfiles", "agent-memory-cross", rel)];
  return candidates.find((p) => existsSync(p)) || "";
}

/** 包内模式下源码仓专属断言应 SKIP：统一退出码 77。 */
export const SKIP_CODE = 77;
export function skipIfPackaged(W, reason = "") {
  if (!isPackaged(W)) return false;
  if (reason) console.log("SKIP  " + reason + "  :: packaged layout");
  process.exit(SKIP_CODE);
}
