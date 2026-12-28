// 1.5.6 C2：Skill 同步到宿主目录（alm-managed 标记；冲突/用户改动不覆盖；unsync 只删可验证的受管文件）。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, copyFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { getSkill, recordSync, clearSync, listSkills, getHostState, updateHostState, readArchiveIndex, removeHostArchiveEntry } from "./skill-registry.mjs";

const MARKER = ".alm-managed.json";
const MANAGED_RE = /(^|\n)alm-managed:\s*true(\r?\n|$)/;
const ID_RE = /(^|\n)alm-id:\s*([^\r\n]+)/;

function shaFile(file) {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
}

function samePath(a, b) {
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

function inside(root, file) {
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const r = norm(root);
  const f = norm(file);
  return f === r || f.startsWith(r + sep);
}

/** marker.files 白名单：只允许 SKILL.md 与 scripts//bin//references/ 下的相对路径。 */
function isManagedRel(rel) {
  const s = String(rel || "").replace(/\\/g, "/");
  if (s === "SKILL.md") return true;
  if (!/^(scripts|bin|references)\//.test(s)) return false;
  if (s.includes("..") || s.startsWith("/") || s.includes(":")) return false;
  return s.length > "scripts/".length;
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + Date.now().toString(36) + ".tmp";
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

/** 注入/合并 alm-managed 元数据，保留原 frontmatter 与正文。 */
export function injectManaged(text, item) {
  const fields = {
    "alm-managed": "true",
    "alm-id": item.id,
    "alm-version": item.version,
    "alm-source": item.source,
  };
  const body = String(text || "");
  const m = body.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const lines = m ? m[1].split(/\r?\n/).filter((l) => !/^alm-(managed|id|version|source):/.test(l)) : [];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k}: ${v}`);
  const rest = m ? body.slice(m[0].length) : "\n" + body;
  return "---\n" + lines.join("\n") + "\n---" + (rest.startsWith("\n") ? rest : "\n" + rest);
}

function readMarker(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, MARKER), "utf8"));
    return raw && raw.managed === true ? raw : null;
  } catch {
    return null;
  }
}

/** 目标状态：new/managed/modified/unverifiable/orphan/conflict。 */
function inspectTarget(dir, id, expectedText) {
  if (!existsSync(dir)) return { state: "new" };
  const marker = readMarker(dir);
  if (marker) {
    if (String(marker.id) !== String(id)) return { state: "conflict" };
    const hashes = marker.hashes && typeof marker.hashes === "object" ? marker.hashes : null;
    if (!hashes || !hashes["SKILL.md"]) return { state: "unverifiable", marker };
    for (const [rel, expected] of Object.entries(hashes)) {
      if (!isManagedRel(rel)) continue;
      const p = join(dir, rel);
      if (!existsSync(p)) {
        if (rel === "SKILL.md") return { state: "modified", marker };
        continue;
      }
      if (shaFile(p) !== expected) return { state: "modified", marker };
    }
    return { state: "managed", marker };
  }
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return { state: "conflict" };
  }
  if (!names.length) return { state: "new" };
  try {
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    const m = text.match(ID_RE);
    if (MANAGED_RE.test(text) && m && m[2].trim() === String(id)) {
      // 崩溃窗口留下的无 marker 目录：正文必须与 registry 期望完全一致才可补写，否则视为用户改动。
      if (typeof expectedText === "string" && text !== expectedText) return { state: "modified" };
      return { state: "orphan" };
    }
  } catch {}
  return { state: "conflict" };
}

function copyBuiltinScripts(item, builtinRoot, destDir) {
  const files = [];
  if (!builtinRoot || item.source !== "builtin") return files;
  for (const sub of ["scripts", "bin", "references"]) {
    const src = join(builtinRoot, item.name, sub);
    if (!existsSync(src)) continue;
    const walk = (dir, rel = "") => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const from = join(dir, e.name);
        const toRel = rel ? join(rel, e.name) : e.name;
        const to = join(destDir, sub, toRel);
        if (e.isDirectory()) {
          mkdirSync(to, { recursive: true });
          walk(from, toRel);
        } else if (e.isFile()) {
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(from, to);
          files.push(sub + "/" + toRel.replace(/\\/g, "/"));
        }
      }
    };
    walk(src);
  }
  return files;
}

function pruneEmptyDirs(dir) {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) pruneEmptyDirs(join(dir, e.name));
    }
  } catch {
    return;
  }
  try {
    if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** 1.5.7：同步到宿主前替换安装器占位符，避免宿主拿到不可执行的 {GOVERNANCE} 原文。 */
function renderForHost(text, dataDir) {
  let runtime = "";
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "runtime.json"), "utf8"));
    runtime = String(raw.path || "");
  } catch {}
  const isWin = process.platform === "win32";
  const bin = join(dataDir, "bin", isWin ? "governance.cmd" : "governance");
  const archDir = process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const node = runtime ? join(runtime, "runtime", isWin ? "win32-x64" : archDir, isWin ? "node.exe" : "node") : "node";
  return String(text || "")
    .split("{包目录}").join(runtime)
    .split("{RUNTIME}").join(runtime)
    .split("{NODE}").join(node)
    .split("{GOVERNANCE}").join(bin);
}

/**
 * 同步一个 active skill 到 targets（[{host, root}]）。
 * 目标 <root>/<id>/SKILL.md；冲突/用户改动/不可验证 → 跳过并报告。
 */
export function syncSkill(dataDir, name, { targets = [], builtinRoot = "", projectId, force = false, ignoreHostState = false } = {}) {
  const item = getSkill(dataDir, name, { includeRetired: true, projectId });
  if (!item) return { ok: false, error: "skill 不存在" };
  if (item.status !== "active") return { ok: false, error: "skill 未批准（candidate/rejected/retired 不可同步）" };
  if (!item.text || item.bodyShaOk === false) return { ok: false, error: "正文缺失或 hash 不匹配，拒绝同步" };
  const seen = new Set();
  const results = [];
  const expectedText = injectManaged(renderForHost(item.text, dataDir), item);
  // 1.6.0 F6：同步前读 hostState——excluded/archived 的宿主默认跳过；force 时显式解除排除并记 restoredAt。
  const hsAll = (() => {
    try {
      return getHostState(dataDir);
    } catch {
      return {};
    }
  })();
  for (const t of targets) {
    if (!t || !t.root) continue;
    const key = resolve(t.root).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const host = t.host || "unknown";
    const hs = hsAll[host] || { excluded: [], archived: {} };
    const excludedHit =
      (Array.isArray(hs.excluded) && (hs.excluded.includes(item.name) || hs.excluded.includes(item.id))) ||
      !!(hs.archived && (hs.archived[item.name] || hs.archived[item.id]));
    if (excludedHit && force !== true && ignoreHostState !== true) {
      results.push({ host, skipped: "excluded" });
      continue;
    }
    if (excludedHit && force === true) {
      try {
        updateHostState(dataDir, (cur) => {
          const h = cur[host] && typeof cur[host] === "object" ? cur[host] : { excluded: [], archived: {} };
          h.excluded = (h.excluded || []).filter((n) => n !== item.name && n !== item.id);
          if (h.archived) {
            delete h.archived[item.name];
            delete h.archived[item.id];
          }
          h.restoredAt = Object.assign({}, h.restoredAt || {}, { [item.name]: new Date().toISOString() });
          cur[host] = h;
          return cur;
        });
        // P2-1：强制同步解除归档时同步清理 _archive/index.json 条目与 tar，三处状态一致。
        try {
          const idxA = readArchiveIndex(dataDir);
          for (const e of idxA.entries || []) {
            if (String(e.host) !== host) continue;
            if (!(e.name === item.name || e.name === item.id || (e.almId && (e.almId === item.id || e.almId === item.name)))) continue;
            const rel = String(e.archive || "");
            if (rel) {
              try {
                rmSync(join(dataDir, "skills", rel), { force: true });
              } catch {}
            }
            removeHostArchiveEntry(dataDir, host, e.name);
          }
        } catch {}
      } catch {}
    }
    const dir = join(t.root, item.id);
    if (!inside(t.root, dir)) {
      results.push({ host, skipped: "outside" });
      continue;
    }
    const target = inspectTarget(dir, item.id, expectedText);
    // 1.5.7：全局 skill 应挂到所有已注册宿主。旧版安装目录没有 marker（conflict/modified/unverifiable），
    // force 模式先备份原文件到 registry _archive/_host-adopt，再接管写入，避免用户改动无据可查。
    let adopted = "";
    if (target.state === "conflict" || target.state === "modified" || target.state === "unverifiable") {
      if (!force) {
        results.push({ host, path: join(dir, "SKILL.md"), skipped: target.state });
        continue;
      }
      try {
        const safeHost = String(host).replace(/[^\w.-]+/g, "-");
        const bdir = join(dataDir, "skills", "_archive", "_host-adopt", item.id, safeHost + "-" + Date.now().toString(36));
        mkdirSync(bdir, { recursive: true });
        const oldFile = join(dir, "SKILL.md");
        if (existsSync(oldFile)) copyFileSync(oldFile, join(bdir, "SKILL.md"));
        adopted = join(bdir, "SKILL.md");
      } catch (err) {
        results.push({ host, path: join(dir, "SKILL.md"), skipped: "backup-failed", error: String((err && err.message) || err) });
        continue;
      }
    }
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeAtomic(file, expectedText);
    const files = ["SKILL.md", ...copyBuiltinScripts(item, builtinRoot, dir)];
    const hashes = {};
    for (const rel of files) hashes[rel] = shaFile(join(dir, rel));
    // 旧版受管文件若已从新清单移除且未被用户改动，一并清理。
    if (target.marker && Array.isArray(target.marker.files)) {
      for (const rel of target.marker.files) {
        if (!isManagedRel(rel) || files.includes(rel)) continue;
        const expected = target.marker.hashes && target.marker.hashes[rel];
        const p = join(dir, rel);
        if (!expected || !existsSync(p) || shaFile(p) !== expected) continue;
        try {
          rmSync(p, { force: true });
        } catch {}
      }
    }
    writeAtomic(
      join(dir, MARKER),
      JSON.stringify({ managed: true, id: item.id, name: item.name, version: item.version, source: item.source, files, hashes }) + "\n",
    );
    const syncKey = projectId ? `${host}#${projectId}` : host;
    recordSync(dataDir, item.id, { host: syncKey, path: file });
    results.push({ host, path: file, ok: true, ...(adopted ? { adopted } : {}) });
  }
  return { ok: results.some((r) => r.ok), results };
}

/** 1.5.9：setup/启动时同步 builtin skill（只同步 builtin；用户改过的受管副本不覆盖）。 */
export function syncBuiltinSkills(dataDir, { targets = [], builtinRoot = "" } = {}) {
  const list = listSkills(dataDir, { scope: "global", includeCandidates: false });
  const items = (list.items || list || []).filter((s) => s && s.source === "builtin");
  const summary = { synced: 0, skipped: 0, userModified: 0, failed: 0, results: [] };
  for (const item of items) {
    try {
      const r = syncSkill(dataDir, item.name, { targets, builtinRoot, force: false });
      const results = Array.isArray(r.results) ? r.results : [];
      const okHosts = results.filter((x) => x.ok).length;
      const skipped = results.filter((x) => x.skipped).length;
      const modified = results.filter((x) => x.skipped === "modified" || x.skipped === "unverifiable").length;
      if (okHosts) summary.synced++;
      if (skipped) summary.skipped += skipped;
      if (modified) summary.userModified += modified;
      summary.results.push({ name: item.name, okHosts, skipped, modified });
    } catch (err) {
      summary.failed++;
      summary.results.push({ name: item.name, error: String((err && err.message) || err) });
    }
  }
  return { ok: summary.failed === 0, ...summary };
}

export function unsyncSkill(dataDir, name, { hosts = [], targets = [], projectId } = {}) {
  const item = getSkill(dataDir, name, { includeRetired: true, projectId });
  if (!item) return { ok: false, error: "skill 不存在" };
  const hostMatch = (key, h) => key === h || key.startsWith(h + "#");
  const candidates = [];
  for (const [host, file] of Object.entries(item.sync || {})) {
    if (hosts.length && !hosts.some((h) => hostMatch(host, h))) continue;
    candidates.push({ host, file });
  }
  if (targets.length) {
    for (const t of targets) {
      if (!t || !t.root) continue;
      const host = t.host || "unknown";
      if (hosts.length && !hosts.includes(host)) continue;
      const file = join(t.root, item.id, "SKILL.md");
      if (existsSync(file) && !candidates.some((c) => samePath(c.file, file))) {
        candidates.push({ host, file });
      }
    }
  }
  const removed = [];
  const skipped = [];
  const missing = [];
  for (const { host, file } of candidates) {
    if (!existsSync(file)) {
      clearSync(dataDir, item.id, host);
      missing.push(file);
      continue;
    }
    const dir = dirname(resolve(file));
    const marker = readMarker(dir);
    if (!marker || String(marker.id) !== String(item.id)) {
      skipped.push(file);
      continue;
    }
    const hashes = marker.hashes && typeof marker.hashes === "object" ? marker.hashes : null;
    if (!hashes || !hashes["SKILL.md"] || shaFile(file) !== hashes["SKILL.md"]) {
      skipped.push(file);
      continue;
    }
    const files = Array.isArray(marker.files) && marker.files.length ? marker.files : ["SKILL.md"];
    let deletedSkill = false;
    for (const rel of files) {
      if (!isManagedRel(rel)) continue;
      const expected = hashes[rel];
      if (!expected) continue;
      const p = join(dir, rel);
      if (!inside(dir, p) || !existsSync(p) || shaFile(p) !== expected) continue;
      try {
        rmSync(p, { force: true });
        if (rel === "SKILL.md") deletedSkill = true;
      } catch {}
    }
    if (!deletedSkill) {
      skipped.push(file);
      continue;
    }
    try {
      rmSync(join(dir, MARKER), { force: true });
    } catch {}
    pruneEmptyDirs(dir);
    clearSync(dataDir, item.id, host);
    removed.push(file);
  }
  return { ok: true, removed, skipped, missing };
}
