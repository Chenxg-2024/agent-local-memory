// 1.5.12 P0：统一项目身份（CLI / OpenCode 插件 / hook-bridge / GUI 四入口共用）。
// 规则：根标记优先；显式绑定根只由 `memory projects bind` 写入 dataDir/project-bound.json；
// 显式绑定根比更浅的根标记优先（用于旧桶按 --pid 恢复可见），更深的新根标记仍优先；
// 读取不写任何登记；只做纯路径解析。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ROOT_MARKERS = Object.freeze([
  ".git",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "AGENTS.md",
  ".hg",
  ".alm-project.json",
]);

export const BOUND_FILE = "project-bound.json";

/** 与旧 projectIdOf 完全一致的路径哈希（保持既有项目 id 不变）。 */
export function pidOfDirRaw(projectDir) {
  const norm = resolve(projectDir || ".").replace(/\\/g, "/").toLowerCase();
  return createHash("sha1").update(norm).digest("hex").slice(0, 16);
}

/** 别名：按路径直接计算 pid（不探测根）。 */
export const pidOfDir = pidOfDirRaw;

function canonPath(dir) {
  let s = resolve(dir || ".").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!s) s = "/";
  return s.toLowerCase();
}

export function isAncestorOrSelf(parent, child) {
  const p = canonPath(parent);
  const c = canonPath(child);
  if (p === c) return true;
  if (/^[a-z]:$/.test(p)) return c.startsWith(p + "/");
  return c.startsWith(p + "/");
}

function depthOf(dir) {
  const s = canonPath(dir);
  if (s === "/" || /^[a-z]:$/.test(s)) return 0;
  return s.split("/").length;
}

/** 宽泛目录不可作为绑定根（盘符根 / home / Temp / Desktop / Documents / Downloads）。 */
export function isBroadDirectory(dir) {
  if (!dir) return true;
  const canon = canonPath(dir);
  if (/^[a-z]:$/.test(canon) || canon === "/") return true;
  const home = homedir();
  const excluded = [
    home,
    join(home, "AppData", "Local", "Temp"),
    join(home, "Desktop"),
    join(home, "Documents"),
    join(home, "Downloads"),
    tmpdir(),
  ].map((x) => canonPath(x));
  return excluded.includes(canon);
}

/** 从目录向上找最近的根标记目录；找不到返回 null。遇到第一个含任一标记的目录即停。 */
export function findMarkerRoot(dir) {
  const start = resolve(dir || ".");
  let cur = start;
  for (let depth = 0; depth < 24; depth++) {
    for (const marker of ROOT_MARKERS) {
      if (existsSync(join(cur, marker))) return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/** 兼容旧语义：返回根标记目录；找不到返回原目录。 */
export function detectProjectRoot(projectDir) {
  const start = resolve(projectDir || ".");
  return findMarkerRoot(start) || start;
}

export function boundFilePath(dataDir) {
  if (!dataDir) return "";
  return join(resolve(dataDir), BOUND_FILE);
}

let boundCache = { file: "", mtimeMs: 0, size: -1, roots: [] };

function normalizeBoundEntry(item) {
  if (!item || typeof item !== "object") return null;
  const path = typeof item.path === "string" ? item.path.trim() : "";
  const pid = typeof item.pid === "string" ? item.pid.trim() : "";
  if (!path || !pid) return null;
  if (isBroadDirectory(path)) return null;
  return {
    path: resolve(path),
    pid,
    name: typeof item.name === "string" ? item.name.slice(0, 80) : "",
    boundAt: typeof item.boundAt === "string" ? item.boundAt : "",
  };
}

/** 读显式绑定根（按 mtime+size 缓存；文件不存在返回 []）。 */
export function readBoundRoots(dataDir, options = {}) {
  const file = boundFilePath(dataDir);
  if (!file) return [];
  let st;
  try {
    st = statSync(file);
  } catch {
    return [];
  }
  if (!options.force && boundCache.file === file && boundCache.mtimeMs === st.mtimeMs && boundCache.size === st.size) {
    return boundCache.roots.slice();
  }
  let roots = [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.roots) ? raw.roots : [];
    const seen = new Set();
    for (const item of list) {
      const n = normalizeBoundEntry(item);
      if (!n) continue;
      const key = canonPath(n.path);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(n);
    }
  } catch {
    roots = [];
  }
  boundCache = { file, mtimeMs: st.mtimeMs, size: st.size, roots };
  return roots.slice();
}

export function writeBoundRoots(dataDir, roots) {
  const file = boundFilePath(dataDir);
  if (!file) throw new Error("writeBoundRoots: dataDir 不能为空");
  const clean = [];
  const seen = new Set();
  for (const item of Array.isArray(roots) ? roots : []) {
    const n = normalizeBoundEntry(item);
    if (!n) continue;
    const key = canonPath(n.path);
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(n);
  }
  mkdirSync(dirname(file), { recursive: true });
  const payload = { v: 1, updatedAt: new Date().toISOString(), roots: clean };
  const tmp = file + ".tmp-" + process.pid + "-" + Math.random().toString(16).slice(2);
  writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
  }
  boundCache = { file: "", mtimeMs: 0, size: -1, roots: [] };
  return clean;
}

/** 新增/更新绑定根（按路径去重）。 */
export function upsertBoundRoot(dataDir, entry) {
  const n = normalizeBoundEntry(entry);
  if (!n) throw new Error("upsertBoundRoot: 绑定项无效（需要 path + pid）");
  if (isBroadDirectory(n.path)) throw new Error("upsertBoundRoot: 宽泛目录不可绑定：" + n.path);
  const cur = readBoundRoots(dataDir, { force: true });
  const key = canonPath(n.path);
  const next = cur.filter((x) => canonPath(x.path) !== key);
  next.push(n);
  return writeBoundRoots(dataDir, next);
}

export function removeBoundRoot(dataDir, path) {
  const key = canonPath(path);
  const cur = readBoundRoots(dataDir, { force: true });
  const next = cur.filter((x) => canonPath(x.path) !== key);
  writeBoundRoots(dataDir, next);
  return cur.find((x) => canonPath(x.path) === key) || null;
}

/**
 * 解析项目身份（读写一致的路由；不写任何文件）。
 * - detectRoot=false：不探测根标记/绑定，按给定路径直接算 pid（旧调用/迁移工具兼容）。
 * - pid 显式传入：直接使用（访问旧桶/指定项目）。
 * - 否则：根标记与显式绑定根都取“最深者”；同深度时显式绑定优先（支持旧桶 --pid 恢复可见）；
 *   若显式绑定根是深层子目录（用户主动绑定），它优先于更浅的根标记；更深的新根标记仍优先。
 * - 都没有：按 cwd 自身算 pid（不继承上级已登记项目）。
 */
export function resolveProjectIdentity(dir, options = {}) {
  const start = resolve(dir || ".");
  if (options.detectRoot === false) {
    return { pid: options.pid ? String(options.pid) : pidOfDirRaw(start), root: start, source: options.pid ? "explicit" : "raw" };
  }
  if (options.pid) return { pid: String(options.pid), root: start, source: "explicit" };
  const markerRoot = findMarkerRoot(start);
  const bounds = (Array.isArray(options.boundRoots) ? options.boundRoots : readBoundRoots(options.dataDir))
    .map(normalizeBoundEntry)
    .filter(Boolean);
  const bound = bounds
    .filter((b) => isAncestorOrSelf(b.path, start))
    .sort((a, b) => depthOf(b.path) - depthOf(a.path))[0] || null;
  if (markerRoot) {
    const mDepth = depthOf(markerRoot);
    const bDepth = bound ? depthOf(bound.path) : -1;
    if (bound && bDepth >= mDepth) {
      return { pid: bound.pid, root: resolve(bound.path), source: "bound", boundName: bound.name || "" };
    }
    return { pid: pidOfDirRaw(markerRoot), root: markerRoot, source: "marker" };
  }
  if (bound) {
    return { pid: bound.pid, root: resolve(bound.path), source: "bound", boundName: bound.name || "" };
  }
  return { pid: pidOfDirRaw(start), root: start, source: "cwd" };
}

/** 按路径查找（旧桶/当前桶计数所需，不写数据）。 */
export function lookupIdentityPaths(dir) {
  const start = resolve(dir || ".");
  return { given: start, rawPid: pidOfDirRaw(start), markerRoot: findMarkerRoot(start) || "" };
}
