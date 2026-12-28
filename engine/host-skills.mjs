// Author: Ansel Chen
// 1.6.0 修复轮 F6：宿主 Skill 管理（6 宿主只读扫描 + 30s 缓存 + mtime 失效；跳过 _archive*/.backups）
// + 三级目录归档/唤出（_archive/hosts/<host>/<category>/<name>.tar.gz + _archive/index.json）
// + hostState 排除/归档（同步不复活；install/强制同步显式解除并记 restoredAt）+ 导入/安装。
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  mkdirSync,
  rmSync,
  renameSync,
  cpSync,
  writeFileSync,
} from "node:fs";
import { join, dirname, resolve, sep, basename } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { skillRoots } from "./skills.mjs";
import {
  skillPaths,
  getHostState,
  updateHostState,
  readArchiveIndex,
  addHostArchiveEntry,
  removeHostArchiveEntry,
  importExternalSkill,
  getSkill,
} from "./skill-registry.mjs";
import { syncSkill } from "./skill-sync.mjs";
import { runTar } from "./tar.mjs";

export const HOST_NAMES = ["opencode", "codex", "workbuddy", "pi", "hermes", "loomy"];
const CACHE_TTL_MS = 30000;

function sha256Buf(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function hostSafeSeg(value, fallback = "general") {
  const s = String(value || "")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\.\./g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 60);
  return s || fallback;
}

function parseFrontmatter(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|]$/.test(v)) v = "";
    v = v.replace(/^["']|["']$/g, "");
    if (v) data[kv[1]] = v;
  }
  return data;
}

function inside(root, file) {
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const r = norm(root);
  const f = norm(file);
  return f === r || f.startsWith(r + sep);
}

/** 6 宿主全局 skill 根（复用 engine/skills.mjs skillRoots；只保留存在且 host ∈ 6 宿主）。 */
export function hostSkillRoots({ home } = {}) {
  const h = home || homedir();
  let roots = [];
  try {
    roots = skillRoots({ home: h }) || [];
  } catch {
    roots = [];
  }
  const out = [];
  const seen = new Set();
  for (const r of roots) {
    if (!r || !r.root) continue;
    const host = String(r.host || "").toLowerCase();
    if (!HOST_NAMES.includes(host)) continue;
    if ((r.scope || "global") !== "global") continue;
    const key = resolve(r.root).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, root: r.root });
  }
  return out;
}

const scanCache = new Map();

function dirsSignature(roots, dataDir) {
  const parts = [];
  for (const r of roots) {
    try {
      const st = statSync(r.root);
      parts.push(r.host + "|" + r.root + "|" + st.mtimeMs);
      const subs = readdirSync(r.root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .slice(0, 300);
      for (const d of subs) {
        try {
          const s = statSync(join(r.root, d.name));
          parts.push(d.name + "|" + s.mtimeMs);
        } catch {}
      }
    } catch {}
  }
  // 1.6.0 F6：归档索引/归档文件变化同样触发重扫（未登记归档与归档条目实时可见）。
  if (dataDir) {
    try {
      const rootBase = skillPaths(dataDir).root;
      const idxFile = join(rootBase, "_archive", "index.json");
      if (existsSync(idxFile)) {
        const st = statSync(idxFile);
        parts.push("index|" + st.mtimeMs + "|" + st.size);
      }
      const hostsDir = join(rootBase, "_archive", "hosts");
      const walk = (dir, depth) => {
        if (depth < 0) return;
        let es = [];
        try {
          es = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of es) {
          const p = join(dir, e.name);
          if (e.isDirectory()) {
            walk(p, depth - 1);
            continue;
          }
          try {
            const st = statSync(p);
            parts.push("arc|" + p + "|" + st.mtimeMs + "|" + st.size);
          } catch {}
        }
      };
      walk(hostsDir, 2);
    } catch {}
  }
  return createHash("sha1").update(parts.join("\n")).digest("hex");
}

function skipDirName(n) {
  return /^_archive/i.test(n) || n.startsWith(".") || n === "_index" || n === "node_modules" || n === "_backups" || n === ".backups";
}

/** 6 宿主扫描（只读）：直接子目录 + 一层分类目录；跳过 _archive* 与 .backups；缓存 30s 且 mtime 变化即失效。 */
export function scanHostSkills({ home, dataDir } = {}) {
  const h = home || homedir();
  const dd = dataDir || "";
  const key = resolve(h) + "|" + resolve(dd || ".");
  const roots = hostSkillRoots({ home: h });
  const sig = dirsSignature(roots, dd || "");
  const now = Date.now();
  const hostState = dd ? getHostState(dd) : {};
  const withHostState = (baseItems) =>
    baseItems.map((it) => {
      const hs = (hostState && hostState[it.host]) || { excluded: [], archived: {} };
      const names = [it.name, it.almId].filter(Boolean);
      const excluded = Array.isArray(hs.excluded) && names.some((n) => hs.excluded.includes(n));
      const archEntry = (hs.archived && (hs.archived[it.name] || (it.almId && hs.archived[it.almId]))) || null;
      return {
        ...it,
        excluded,
        archived: archEntry ? { archive: String(archEntry.archive || ""), at: String(archEntry.at || "") } : null,
      };
    });
  const finalize = (base, cacheHit) => {
    const idx = dd ? readArchiveIndex(dd) : { entries: [] };
    const entries = (idx.entries || []).filter((e) => e && String(e.host) !== "global");
    return {
      ok: true,
      generatedAt: new Date(now).toISOString(),
      home: h,
      hosts: base.hosts,
      items: withHostState(base.items),
      hostState,
      archive: { entries, unregistered: base.unregistered },
      cacheHit,
    };
  };
  const hit = scanCache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS && hit.sig === sig) return finalize(hit.base, true);
  const hostMap = {};
  for (const hn of HOST_NAMES) hostMap[hn] = { roots: [], count: 0 };
  for (const r of roots) {
    if (!hostMap[r.host]) hostMap[r.host] = { roots: [], count: 0 };
    hostMap[r.host].roots.push(r.root);
  }
  const items = [];
  const readSkillDir = (host, root, dir, name, category) => {
    const file = join(dir, "SKILL.md");
    if (!existsSync(file)) return null;
    let text = "";
    let mtime = 0;
    try {
      text = readFileSync(file, "utf8");
      mtime = statSync(file).mtimeMs;
    } catch {
      return null;
    }
    const fm = parseFrontmatter(text);
    let marker = null;
    try {
      const raw = JSON.parse(readFileSync(join(dir, ".alm-managed.json"), "utf8"));
      if (raw && raw.managed === true) marker = raw;
    } catch {}
    const managed = !!marker;
    const almId = marker && marker.id ? String(marker.id) : "";
    return {
      host,
      root,
      name,
      category: category || "",
      dir: dir.replace(/\\/g, "/"),
      managed,
      almId,
      source: marker && marker.source ? String(marker.source) : "",
      description: String(fm.description || "").slice(0, 200),
      triggers: fm.triggers ? String(fm.triggers).split(/[,，]/).map((x) => x.trim()).filter(Boolean).slice(0, 20) : [],
      excluded: false,
      archived: null,
      mtime,
    };
  };
  for (const r of roots) {
    let entries = [];
    try {
      entries = readdirSync(r.root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || skipDirName(e.name)) continue;
      const d1 = join(r.root, e.name);
      const direct = readSkillDir(r.host, r.root, d1, e.name, "");
      if (direct) {
        items.push(direct);
        continue;
      }
      let subs = [];
      try {
        subs = readdirSync(d1, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const s of subs) {
        if (!s.isDirectory() || skipDirName(s.name)) continue;
        const it = readSkillDir(r.host, r.root, join(d1, s.name), s.name, e.name);
        if (it) items.push(it);
      }
    }
  }
  items.sort(
    (a, b) =>
      HOST_NAMES.indexOf(a.host) - HOST_NAMES.indexOf(b.host) ||
      String(a.category).localeCompare(String(b.category)) ||
      String(a.name).localeCompare(String(b.name)),
  );
  for (const hn of Object.keys(hostMap)) hostMap[hn].count = items.filter((x) => x.host === hn).length;
  const idxNow = dd ? readArchiveIndex(dd) : { entries: [] };
  const registered = new Set(
    (idxNow.entries || []).filter((e) => e && String(e.host) !== "global").map((e) => String(e.archive || "").replace(/\\/g, "/")),
  );
  const unregistered = [];
  if (dd) {
    const rootBase = skillPaths(dd).root;
    const base = join(rootBase, "_archive", "hosts");
    const walk = (dir, depth) => {
      if (depth < 0) return;
      let es = [];
      try {
        es = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of es) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          walk(p, depth - 1);
          continue;
        }
        if (!/\.tar\.gz$/i.test(e.name)) continue;
        const rel = p.slice(rootBase.length).replace(/\\/g, "/").replace(/^\/+/, "");
        if (registered.has(rel)) continue;
        let bytes = 0;
        try {
          bytes = statSync(p).size;
        } catch {}
        const parts = rel.split("/");
        unregistered.push({ path: rel, host: parts[2] || "", bytes });
      }
    };
    walk(base, 2);
  }
  const base = { hosts: hostMap, items, unregistered };
  scanCache.set(key, { at: now, sig, base });
  return finalize(base, false);
}

function findHostSkill(home, dataDir, host, name, category) {
  const scan = scanHostSkills({ home, dataDir });
  let hits = scan.items.filter((x) => x.host === host && x.name === name);
  if (category !== undefined && category !== null) {
    hits = hits.filter((x) => String(x.category || "") === String(category));
  }
  if (!hits.length) return { item: null, error: "宿主技能不存在: " + host + "/" + name };
  if (hits.length > 1) {
    return {
      item: null,
      error: "同名歧义（多个分类下同名：" + hits.map((x) => x.category || "<root>").join("、") + "；请提供 category）",
    };
  }
  return { item: hits[0], error: "" };
}

function samePathLoose(a, b) {
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

/** 解除 hostState 排除/归档：excluded 去掉、archived 删除，并按 host+name 清理 _archive/index.json 条目与 tar（P2-1）。 */
function releaseExclusion(dataDir, host, names, markRestored) {
  const wanted = names.filter(Boolean);
  const removedKeys = new Set(wanted);
  updateHostState(dataDir, (cur) => {
    const h = cur[host] && typeof cur[host] === "object" ? cur[host] : { excluded: [], archived: {}, restoredAt: {} };
    h.excluded = (h.excluded || []).filter((n) => !wanted.includes(n));
    if (h.archived && typeof h.archived === "object") {
      for (const n of wanted) {
        if (h.archived[n]) {
          removedKeys.add(n);
          delete h.archived[n];
        }
      }
    }
    if (markRestored) {
      h.restoredAt = Object.assign({}, h.restoredAt || {});
      for (const n of wanted) h.restoredAt[n] = new Date().toISOString();
    }
    cur[host] = h;
    return cur;
  });
  try {
    const rootBase = skillPaths(dataDir).root;
    const idx = readArchiveIndex(dataDir);
    for (const e of idx.entries || []) {
      if (String(e.host) !== host) continue;
      if (!(removedKeys.has(String(e.name || "")) || (e.almId && removedKeys.has(String(e.almId))))) continue;
      const rel = String(e.archive || "");
      if (rel) {
        try {
          const p = join(rootBase, rel);
          if (inside(rootBase, p)) rmSync(p, { force: true });
        } catch {}
      }
      removeHostArchiveEntry(dataDir, host, e.name);
    }
  } catch {}
}

function doOne(dataDir, action, host, name, ctx) {
  const { roots, builtinRoot, home } = ctx;
  const hostRoots = roots || [];
  if (action === "exclude") {
    updateHostState(dataDir, (cur) => {
      const h = cur[host] && typeof cur[host] === "object" ? cur[host] : { excluded: [], archived: {}, restoredAt: {} };
      h.excluded = [...new Set([...(h.excluded || []), name])];
      cur[host] = h;
      return cur;
    });
    return { ok: true, host, excluded: true };
  }
  if (action === "unexclude") {
    updateHostState(dataDir, (cur) => {
      const h = cur[host] && typeof cur[host] === "object" ? cur[host] : { excluded: [], archived: {}, restoredAt: {} };
      h.excluded = (h.excluded || []).filter((n) => n !== name);
      cur[host] = h;
      return cur;
    });
    return { ok: true, host, excluded: false };
  }
  if (action === "install") {
    const sk = getSkill(dataDir, name);
    if (!sk) throw new Error("本机 registry 不存在技能: " + name);
    if (sk.status !== "active") throw new Error("本机技能未批准（仅 active 可安装到宿主）: " + name);
    if (!hostRoots.length) throw new Error("宿主根目录不存在: " + host);
    const targets = hostRoots.map((r) => ({ host, root: r.root, scope: "global" }));
    // P2-5：先同步（ignoreHostState 绕过排除判定），成功后才解除 excluded/archived 并清理 index/tar；
    // 同步失败不解除，避免下一次普通同步静默复活用户明确排除/归档的技能。
    // P3-1：install 不透传 force（避免 force 分支在同步失败时提前解除排除）；强制接管冲突走强制同步入口。
    const r = syncSkill(dataDir, sk.id, { targets, builtinRoot: builtinRoot || "", force: false, ignoreHostState: true });
    const results = Array.isArray(r.results) ? r.results : [];
    if (r.ok !== true) {
      return { ok: false, host, installed: [], results, error: "同步未成功（冲突/不可写）；hostState 保持原样未解除排除" };
    }
    releaseExclusion(dataDir, host, [sk.name, sk.id], true);
    return { ok: true, host, installed: results.filter((x) => x.ok).map((x) => x.path || x.host), results };
  }
  if (action === "import") {
    const foundImp = findHostSkill(home, dataDir, host, name, ctx.category);
    if (!foundImp.item) throw new Error(foundImp.error);
    const item = foundImp.item;
    const file = join(item.dir, "SKILL.md");
    let body = "";
    try {
      body = readFileSync(file, "utf8");
    } catch {
      throw new Error("读取宿主技能正文失败: " + name);
    }
    const r = importExternalSkill(dataDir, {
      name: item.name,
      body,
      description: item.description || "",
      triggers: item.triggers && item.triggers.length ? item.triggers : [item.name],
      source: "host:" + host,
      active: true,
    });
    if (!r || r.ok === false) throw new Error((r && r.error) || "导入失败");
    return { ok: true, host, imported: r.item ? { id: r.item.id, name: r.item.name, level: r.item.level, scope: r.item.scope, status: r.item.status, source: r.item.source } : null, updated: r.updated === true };
  }
  if (action === "archive") {
    const foundArch = findHostSkill(home, dataDir, host, name, ctx.category);
    if (!foundArch.item) throw new Error(foundArch.error);
    const item = foundArch.item;
    if (item.managed !== true) throw new Error("非托管技能不可归档/删除（仅可排除同步 exclude）: " + name);
    const root = item.root;
    const skillDir = resolve(item.dir);
    if (!inside(root, skillDir)) throw new Error("宿主技能目录越界");
    // P1-1：index/hostState/返回值保留真实分类（根级为空串），仅 tar 路径段用 general 兜底。
    const realCategory = String(item.category || "");
    const archiveCat = hostSafeSeg(realCategory, "general");
    const safeName = hostSafeSeg(item.name, "skill");
    const rel = join("_archive", "hosts", host, archiveCat, safeName + ".tar.gz").replace(/\\/g, "/");
    const archiveFile = join(skillPaths(dataDir).root, rel);
    mkdirSync(dirname(archiveFile), { recursive: true });
    const tmpTar = archiveFile + "." + process.pid + ".tmp";
    try {
      runTar(["-czf", tmpTar, "-C", dirname(skillDir), basename(skillDir)]);
      renameSync(tmpTar, archiveFile);
    } catch (err) {
      try {
        rmSync(tmpTar, { force: true });
      } catch {}
      throw new Error("归档 tar 失败，已中止：" + String((err && err.message) || err));
    }
    let sha256 = "";
    let bytes = 0;
    try {
      const buf = readFileSync(archiveFile);
      sha256 = sha256Buf(buf);
      bytes = buf.length;
    } catch {}
    const now = new Date().toISOString();
    // P2-2：顺序 tar → index → 删宿主目录（失败回滚 index/tar）→ hostState；崩溃后 index/未登记仍可恢复。
    addHostArchiveEntry(dataDir, {
      host,
      tier1: "hosts/" + host,
      category: realCategory,
      name: item.name,
      archive: rel,
      sha256,
      bytes,
      at: now,
      root,
      description: item.description || "",
      managed: true,
      almId: item.almId || "",
    });
    try {
      rmSync(skillDir, { recursive: true, force: true });
    } catch (err) {
      try {
        removeHostArchiveEntry(dataDir, host, item.name);
      } catch {}
      try {
        rmSync(archiveFile, { force: true });
      } catch {}
      throw new Error("归档后移除宿主目录失败，已回滚：" + String((err && err.message) || err));
    }
    updateHostState(dataDir, (cur) => {
      const h = cur[host] && typeof cur[host] === "object" ? cur[host] : { excluded: [], archived: {}, restoredAt: {} };
      h.archived = Object.assign({}, h.archived || {}, { [name]: { archive: rel, at: now, sha256, category: realCategory } });
      h.excluded = (h.excluded || []).filter((n) => n !== name);
      cur[host] = h;
      return cur;
    });
    return { ok: true, host, archive: rel, sha256, bytes, category: realCategory, archiveCategory: archiveCat };
  }
  if (action === "restore") {
    const idx = readArchiveIndex(dataDir);
    let entries = (idx.entries || []).filter((e) => String(e.host) === host && (String(e.name) === name || String(e.id || "") === name));
    if (ctx.category !== undefined && ctx.category !== null) {
      entries = entries.filter((e) => String(e.category || "") === String(ctx.category));
    }
    if (!entries.length) throw new Error("未找到宿主归档条目: " + host + "/" + name);
    if (entries.length > 1) {
      throw new Error("同名归档条目歧义（" + entries.map((e) => e.category || "<root>").join("、") + "；请提供 category）");
    }
    entries.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    const entry = entries[0];
    if (!hostRoots.length) throw new Error("宿主根目录不存在: " + host);
    const archiveFile = join(skillPaths(dataDir).root, String(entry.archive || ""));
    if (!inside(skillPaths(dataDir).root, archiveFile)) throw new Error("归档路径越界");
    if (!existsSync(archiveFile)) throw new Error("归档文件不存在: " + entry.archive);
    const buf = readFileSync(archiveFile);
    if (entry.sha256 && sha256Buf(buf) !== entry.sha256) throw new Error("归档文件校验失败（sha256 不一致）");
    const list = String(runTar(["-tzf", archiveFile]) || "").split(/\r?\n/).filter(Boolean);
    for (const nm of list) {
      if (!nm || nm.startsWith("/") || nm.startsWith("\\") || /^[A-Za-z]:/.test(nm) || nm.split(/[\\/]+/).includes("..")) {
        throw new Error("归档条目含非法路径，拒绝解包");
      }
    }
    const skillsRoot = skillPaths(dataDir).root;
    const tmpDir = join(skillsRoot, ".restoreHost-" + process.pid + "-" + randomBytes(3).toString("hex"));
    mkdirSync(tmpDir, { recursive: true });
    try {
      runTar(["-xzf", archiveFile, "-C", tmpDir]);
      let srcDir = join(tmpDir, entry.name);
      if (!existsSync(join(srcDir, "SKILL.md"))) {
        const cand = readdirSync(tmpDir, { withFileTypes: true }).find((d) => d.isDirectory() && existsSync(join(tmpDir, d.name, "SKILL.md")));
        if (!cand) throw new Error("归档内容缺少 SKILL.md");
        srcDir = join(tmpDir, cand.name);
      }
      // P2-3：优先还原到归档时记录的宿主 root（loomy 等可能多 root）；记录缺失/不可用时回退首个 root。
      let root = hostRoots[0].root;
      if (entry.root) {
        const hitRoot = hostRoots.find((r) => samePathLoose(r.root, entry.root));
        if (hitRoot) root = hitRoot.root;
      }
      const category = hostSafeSeg(entry.category || "", "general");
      const targetDir = entry.category ? join(root, category, hostSafeSeg(entry.name, "skill")) : join(root, hostSafeSeg(entry.name, "skill"));
      if (!inside(root, targetDir)) throw new Error("还原目标越界");
      if (existsSync(targetDir)) {
        let same = false;
        try {
          const a = readFileSync(join(targetDir, "SKILL.md"), "utf8");
          const b = readFileSync(join(srcDir, "SKILL.md"), "utf8");
          const extra = readdirSync(targetDir).filter((n) => n !== "SKILL.md" && n !== ".alm-managed.json");
          same = a === b && extra.length === 0;
        } catch {
          same = false;
        }
        if (!same) throw new Error("目标目录已存在且内容不同，拒绝覆盖");
        rmSync(targetDir, { recursive: true, force: true });
      }
      mkdirSync(dirname(targetDir), { recursive: true });
      try {
        renameSync(srcDir, targetDir);
      } catch {
        cpSync(srcDir, targetDir, { recursive: true });
      }
      removeHostArchiveEntry(dataDir, host, entry.name);
      try {
        rmSync(archiveFile, { force: true });
      } catch {}
      releaseExclusion(dataDir, host, [entry.name, entry.almId || ""].filter(Boolean), true);
      return { ok: true, host, name: entry.name, restoredTo: targetDir.replace(/\\/g, "/"), category: entry.category || "" };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
  throw new Error("不支持的操作: " + action);
}

/** 宿主 Skill 动作：archive/delete=archive、restore、install、import、exclude、unexclude（仅 registry/索引名称，不接受路径）。 */
export function runHostAction(dataDir, action, body = {}, { home, builtinRoot } = {}) {
  const h = home || homedir();
  const host = String(body.host || "").trim().toLowerCase();
  if (!HOST_NAMES.includes(host)) {
    const e = new Error("未知宿主: " + (body.host || ""));
    e.badRequest = true;
    throw e;
  }
  const names = [];
  if (Array.isArray(body.names)) for (const n of body.names) if (typeof n === "string" && n.trim()) names.push(n.trim());
  if (typeof body.name === "string" && body.name.trim()) names.push(body.name.trim());
  const uniq = [...new Set(names)];
  if (!uniq.length) {
    const e = new Error("缺少 name/names");
    e.badRequest = true;
    throw e;
  }
  const a = String(action || "").trim().toLowerCase();
  const norm = a === "delete" ? "archive" : a;
  const allowed = ["archive", "restore", "install", "import", "exclude", "unexclude"];
  if (!allowed.includes(norm)) {
    const e = new Error("不支持的操作: " + a);
    e.badRequest = true;
    throw e;
  }
  for (const n of uniq) {
    if (/[\\/]/.test(n) || n.includes("..")) {
      const e = new Error("非法名称（仅接受 registry/索引名称，不接受路径）: " + n);
      e.badRequest = true;
      throw e;
    }
  }
  const roots = hostSkillRoots({ home: h }).filter((r) => r.host === host);
  const results = [];
  for (const name of uniq) {
    try {
      const r = doOne(dataDir, norm, host, name, {
        roots,
        builtinRoot,
        home: h,
        force: body.force === true,
        category: typeof body.category === "string" ? body.category.trim() : undefined,
      });
      results.push({ name, ...r });
    } catch (e) {
      results.push({ name, ok: false, error: String((e && e.message) || e) });
    }
  }
  const succeeded = results.filter((x) => x.ok).length;
  const failed = results.length - succeeded;
  return { ok: failed === 0, action: a, normalizedAction: norm, host, total: uniq.length, succeeded, failed, results };
}
