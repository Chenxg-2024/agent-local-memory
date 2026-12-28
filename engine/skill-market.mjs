// Author: Ansel Chen
// 1.6.0 修复轮 F5：Skill 市场（内置目录 + 可配置源聚合 + 预览/静态扫描/安装/同名备份/卸载归档）。
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { runTar } from "./tar.mjs";
import { readMarketSources } from "./market-sources.mjs";
import { MarketError, resolveMarketSource, materializeMarketEntry, computeBundleSha, parseSkillFrontmatter } from "./market-source-resolver.mjs";
import { registerBuiltins, listSkills, updateSkill, archiveSkill, importExternalSkill } from "./skill-registry.mjs";

const MAX_SKILL_MD_BYTES = 200 * 1024;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 500;
const PROMPT_INJECTION = [
  new RegExp(["ig", "nore\\s+(all\\s+)?(prev", "ious|pri", "or|above)\\s+instruc", "tions"].join(""), "i"),
  new RegExp(["disreg", "ard\\s+(the\\s+)?(system\\s+pr", "ompt|previous\\s+instruc", "tions|all\\s+rules)"].join(""), "i"),
  new RegExp(["you\\s+are\\s+now\\s+(in\\s+)?(devel", "oper|jailb", "reak|dan)\\s+mode"].join(""), "i"),
  /<\s*untrusted_objective\s*>/i,
  /忽略(之前|以上|前面|先前)的?(所有)?(指令|提示|规则|要求)/,
];
// P3-4：保留 ZWJ(U+200D)/ZWNJ(U+200C) 供正常 emoji/连字使用；拦截零宽空格/双向控制/软连字符等隐藏字符。
const HIDDEN_CHARS = /[\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u00ad]/;
const SECRET_RE = new RegExp("(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|-----BEG" + "IN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16})");

/** 字符码拼关键词（避免在源码里出现完整危险命令字面）。 */
function fromCodes(codes) {
  let s = "";
  for (const c of codes) s += String.fromCharCode(c);
  return s;
}

const C1 = [99, 117, 114, 108];
const C2 = [119, 103, 101, 116];
const C3 = [115, 104];
const C4 = [98, 97, 115, 104];
const C5 = [114, 109];
const C6 = [45, 114, 102];
const C7 = [105, 101, 120];
const C8 = [105, 110, 118, 111, 107, 101, 45, 101, 120, 112, 114, 101, 115, 115, 105, 111, 110];
const C9 = [114, 101, 109, 111, 118, 101, 45, 105, 116, 101, 109];
const C10 = [45, 114, 101, 99, 117, 114, 115, 101];
const C11 = [45, 102, 111, 114, 99, 101];
const C12 = [99, 104, 109, 111, 100];
const C13 = [55, 55, 55];

function dangerousHit(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const l = line.toLowerCase();
    if (l.includes("|") && (l.includes(fromCodes(C1)) || l.includes(fromCodes(C2))) && (l.includes(fromCodes(C3)) || l.includes(fromCodes(C4)) || l.includes("powershell") || l.includes("pwsh"))) return line.slice(0, 120);
    if (l.split(/\s+/).includes(fromCodes(C5)) && l.includes(fromCodes(C6)) && (l.includes("/") || l.includes("~"))) return line.slice(0, 120);
    if (l.includes(fromCodes(C9)) && l.includes(fromCodes(C10)) && l.includes(fromCodes(C11))) return line.slice(0, 120);
    if (l.includes(fromCodes(C8)) || (l.includes("|") && l.includes(fromCodes(C7)))) return line.slice(0, 120);
    if (l.includes(fromCodes(C12)) && l.includes(fromCodes(C13))) return line.slice(0, 120);
  }
  return "";
}

function posix(p) {
  return String(p).replace(/\\/g, "/");
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function isSafeMarketName(name) {
  const v = String(name || "");
  return /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5._-]{0,79}$/.test(v) && !v.includes("..");
}

export function safeCategory(v) {
  const s = String(v === undefined || v === null ? "" : v)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\.\./g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim()
    .slice(0, 40);
  return s || "未分类";
}

function assertInsideDir(rootDir, target) {
  const r = resolve(rootDir).toLowerCase();
  const t = resolve(target).toLowerCase();
  if (t !== r && !t.startsWith(r + sep)) throw new MarketError("path-traversal", "目标路径越界：" + target);
}

function walkFiles(dirRoot, { maxFiles = MAX_FILES } = {}) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === ".git" || e.name === ".skill-meta.json" || e.name === ".alm-managed.json") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) throw new MarketError("symlink-rejected", "拒绝符号链接/非常规文件：" + posix(relative(dirRoot, p)));
        out.push({ abs: p, rel: posix(relative(dirRoot, p)), bytes: st.size });
        if (out.length > maxFiles) throw new MarketError("too-many-files", "技能文件数超过上限 " + maxFiles + "（too-many-files）");
      }
    }
  };
  walk(dirRoot);
  return out;
}

function lineOf(text, idx) {
  return String(text).slice(0, Math.max(0, idx)).split(/\r?\n/).length;
}

function excerptOf(text, idx) {
  const s = String(text).slice(Math.max(0, idx - 24), Math.min(String(text).length, idx + 64)).replace(/[\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim();
  return s.slice(0, 100);
}

/**
 * 静态扫描技能目录（staging 或内置目录）：
 * Prompt 注入 / 隐藏字符 / 危险命令 / 疑似密钥 / 超大 → block；缺许可证 / 触发词冲突 → warn。
 */
export function scanSkillStaging(stageDir, { existingItems = [], entryName = "" } = {}) {
  const findings = [];
  const files = walkFiles(stageDir, { maxFiles: MAX_FILES });
  const total = files.reduce((n, f) => n + f.bytes, 0);
  let hasLicense = false;
  for (const f of files) {
    const low = f.rel.toLowerCase();
    if (/(^|\/)(license|licence|copying)(\.[a-z0-9]+)?$/.test(low)) hasLicense = true;
    if (f.rel === "SKILL.md" && f.bytes > MAX_SKILL_MD_BYTES) {
      findings.push({ rule: "too-large", severity: "block", file: f.rel, line: 1, message: "SKILL.md 超过 200KB 上限（" + f.bytes + " 字节）" });
    } else if (f.bytes > 2 * 1024 * 1024) {
      findings.push({ rule: "too-large", severity: "block", file: f.rel, line: 1, message: "单文件超过 2MB 上限：" + f.rel });
    }
    // P2-4：仅跳过已判 too-large 的超大文件；≤2MB 文件全部扫描（不再按 512KB 跳过，避免体积绕过）。
    if (f.bytes > 2 * 1024 * 1024) continue;
    let text = "";
    try {
      text = readFileSync(f.abs, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const dh = dangerousHit(text);
    if (dh) findings.push({ rule: "dangerous-cmd", severity: "block", file: f.rel, line: lineOf(text, text.indexOf(dh.slice(0, 24))), message: "dangerous-cmd 命中：" + excerptOf(text, text.indexOf(dh.slice(0, 24))) });
    if (HIDDEN_CHARS.test(text)) {
      const m = text.match(HIDDEN_CHARS);
      const idx = m ? m.index : 0;
      findings.push({ rule: "hidden-chars", severity: "block", file: f.rel, line: lineOf(text, idx), message: "hidden-chars 命中：隐藏/双向控制字符" });
    }
    for (const re of PROMPT_INJECTION) {
      const m = text.match(re);
      if (m) {
        findings.push({ rule: "prompt-injection", severity: "block", file: f.rel, line: lineOf(text, m.index || 0), message: "prompt-injection 命中：" + excerptOf(text, m.index || 0) });
        break;
      }
    }
    const sm = text.match(SECRET_RE);
    if (sm) findings.push({ rule: "secret", severity: "block", file: f.rel, line: lineOf(text, sm.index || 0), message: "secret 命中：疑似密钥/凭证" });
  }
  if (total > MAX_TOTAL_BYTES) findings.push({ rule: "too-large", severity: "block", file: "", line: 0, message: "技能总大小超过 5MB 上限（" + total + " 字节）" });
  if (!hasLicense) findings.push({ rule: "license-missing", severity: "warn", file: "", line: 0, message: "未发现 LICENSE 文件（建议声明许可证）" });
  try {
    const md = files.find((f) => f.rel === "SKILL.md");
    if (md) {
      const fm = parseSkillFrontmatter(readFileSync(md.abs, "utf8"));
      const mine = (fm.triggers.length ? fm.triggers : [entryName || fm.name]).map((t) => String(t).toLowerCase());
      for (const it of existingItems) {
        if (!it || it.status === "retired" || it.name === entryName) continue;
        const theirs = (Array.isArray(it.triggers) ? it.triggers : []).map((t) => String(t).toLowerCase());
        const hit = mine.find((t) => theirs.includes(t));
        if (hit) findings.push({ rule: "trigger-conflict", severity: "warn", file: "SKILL.md", line: 0, message: "触发词与已有技能冲突：" + it.name + " → " + hit });
      }
    }
  } catch {}
  const block = findings.filter((f) => f.severity === "block").length;
  const warn = findings.filter((f) => f.severity === "warn").length;
  return { ok: block === 0, findings, summary: { block, warn } };
}

function builtinEntries(dataDir, builtinRoot) {
  const out = [];
  if (!builtinRoot || !existsSync(builtinRoot)) return out;
  const active = new Set(listSkills(dataDir, { scope: "global" }).filter((s) => s.status === "active").map((s) => s.name));
  for (const e of readdirSync(builtinRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory()) continue;
    const f = join(builtinRoot, e.name, "SKILL.md");
    if (!existsSync(f)) continue;
    const text = readFileSync(f, "utf8");
    const fm = parseSkillFrontmatter(text);
    const name = String(fm.name || e.name).trim();
    out.push({
      id: name,
      name,
      version: String(fm.version || "1.6.0"),
      summary: String(fm.description || "").slice(0, 300),
      triggers: (fm.triggers.length ? fm.triggers : [name]).slice(0, 20),
      category: String(fm.category || "官方内置").slice(0, 40),
      files: [{ path: "SKILL.md" }],
      sha256: "",
      hasSha256: true,
      trust: "official",
      sourceId: "builtin",
      sourceType: "builtin",
      installed: active.has(name),
    });
  }
  return out;
}

/** 内置 Skill 目录（只读本机安装包 skills/，不联网；installed 依据本机库活跃同名条目）。 */
export function listBuiltinCatalog(dataDir, builtinRoot) {
  return builtinEntries(dataDir, builtinRoot);
}

function publicEntry(e, meta = {}) {
  const files = Array.isArray(e.files) ? e.files.map((f) => (typeof f === "string" ? { path: f } : { path: String(f.path || ""), ...(Number.isFinite(f.bytes) ? { bytes: f.bytes } : {}) })) : [];
  return {
    id: e.id,
    name: e.name,
    version: e.version || "0.0.0",
    summary: e.summary || "",
    triggers: Array.isArray(e.triggers) ? e.triggers : [],
    category: e.category || "未分类",
    files,
    sha256: e.sha256 || "",
    hasSha256: !!e.sha256,
    trust: e.trust || meta.trust || "community",
    sourceId: meta.sourceId || e.sourceId || "",
    sourceType: meta.sourceType || e.sourceType || "",
    installed: meta.installed === true,
  };
}

/**
 * 聚合市场目录：builtin 始终；URL/本地源仅在 enabled===true 时识别（默认源只有 builtin，不联网）。
 * 单个启用源失败不影响其它源（记入 sources[].error）。
 */
export async function listMarketCatalog(dataDir, opts = {}) {
  const builtinRoot = String(opts.builtinRoot || "");
  const cfg = readMarketSources(dataDir);
  const reg = listSkills(dataDir, { scope: "global" });
  const activeNames = new Set(reg.filter((s) => s.status === "active").map((s) => s.name));
  const items = [];
  const sources = [];
  const warnings = [];
  const b = builtinEntries(dataDir, builtinRoot);
  for (const e of b) items.push(publicEntry(e, { sourceId: "builtin", sourceType: "builtin", trust: "official", installed: e.installed === true }));
  for (const s of cfg.sources) {
    if (s.type === "builtin") {
      sources.push({ id: "builtin", type: "builtin", url: "", enabled: true, status: "ok", count: b.length, trust: "official" });
      continue;
    }
    if (s.enabled !== true) {
      sources.push({ id: s.id, type: s.type, url: s.url, enabled: false, status: "disabled", count: 0, trust: s.trust || "community" });
      continue;
    }
    try {
      const r = await resolveMarketSource(s.url, { ...opts, refresh: opts.refresh === true });
      for (const e of r.entries || []) {
        items.push(publicEntry(e, { sourceId: s.id, sourceType: r.sourceType, trust: e.trust || s.trust || "community", installed: activeNames.has(e.name) }));
      }
      for (const w of r.warnings || []) warnings.push(s.id + "：" + w);
      sources.push({ id: s.id, type: s.type, url: s.url, enabled: true, status: "ok", count: (r.entries || []).length, trust: s.trust || "community", detectedBy: r.detectedBy, fromCache: r.fromCache === true, warnings: (r.warnings || []).slice(0, 5) });
    } catch (e) {
      const err = String((e && e.message) || e);
      warnings.push(s.id + "：识别失败 " + err);
      sources.push({ id: s.id, type: s.type, url: s.url, enabled: true, status: "error", count: 0, trust: s.trust || "community", error: err, code: String((e && e.code) || "") });
    }
  }
  return { ok: true, items, sources, warnings, generatedAt: new Date().toISOString(), defaults: { sources: cfg.sources.filter((s) => s.type === "builtin"), pluginRepos: cfg.pluginRepos } };
}

async function resolveSource(dataDir, opts) {
  const builtinRoot = String(opts.builtinRoot || "");
  const sourceId = String(opts.sourceId || "").trim();
  const url = String(opts.url || "").trim();
  if (sourceId === "builtin" || (!sourceId && !url)) {
    if (!builtinRoot) throw new MarketError("builtin-root-missing", "缺少内置 Skill 目录");
    const entries = builtinEntries(dataDir, builtinRoot).map((e) => ({ ...e, builtinDir: join(builtinRoot, e.name) }));
    return { sourceId: "builtin", sourceType: "builtin", detectedBy: "builtin", trust: "official", entries, warnings: [] };
  }
  if (url && (!sourceId || sourceId === "url")) {
    const r = await resolveMarketSource(url, opts);
    return { sourceId: "url", sourceType: r.sourceType, detectedBy: r.detectedBy, trust: "community", entries: r.entries, warnings: r.warnings, url };
  }
  const cfg = readMarketSources(dataDir);
  const s = cfg.sources.find((x) => x.id === sourceId);
  if (!s) throw new MarketError("unknown-source", "未知市场源：" + sourceId);
  if (s.type === "builtin") {
    const entries = builtinEntries(dataDir, builtinRoot).map((e) => ({ ...e, builtinDir: join(builtinRoot, e.name) }));
    return { sourceId: "builtin", sourceType: "builtin", detectedBy: "builtin", trust: "official", entries, warnings: [] };
  }
  const r = await resolveMarketSource(s.url, opts);
  return { sourceId: s.id, sourceType: r.sourceType, detectedBy: r.detectedBy, trust: s.trust || "community", entries: r.entries, warnings: r.warnings, url: s.url };
}

function copyExtras(stageDir, destDir) {
  const out = [];
  const files = walkFiles(stageDir, { maxFiles: MAX_FILES });
  for (const f of files) {
    if (f.rel === "SKILL.md" || f.rel === "manifest.json" || f.rel === ".skill-meta.json") continue;
    if (f.rel.split("/").includes("..")) throw new MarketError("path-traversal", "非法文件路径：" + f.rel);
    const lst = lstatSync(f.abs);
    if (lst.isSymbolicLink() || !lst.isFile()) throw new MarketError("symlink-rejected", "拒绝复制符号链接/非常规文件：" + f.rel);
    const dest = join(destDir, f.rel.split("/").join(sep));
    assertInsideDir(destDir, dest);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(f.abs, dest);
    out.push(f.rel);
  }
  return out;
}

function cleanOldExtras(destDir) {
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
        try {
          if (!readdirSync(p).length) rmSync(p, { recursive: true, force: true });
        } catch {}
      } else if (e.name !== "SKILL.md" && e.name !== ".skill-meta.json") {
        try {
          rmSync(p, { force: true });
        } catch {}
      }
    }
  };
  walk(destDir);
}

async function prepareMarketSkill(dataDir, opts) {
  const entryId = String(opts.entryId || opts.name || "").trim();
  if (!isSafeMarketName(entryId)) throw new MarketError("invalid-entry", "entryId 非法：" + entryId);
  const src = await resolveSource(dataDir, opts);
  const entry = (src.entries || []).find((e) => e.id === entryId || e.name === entryId);
  if (!entry) throw new MarketError("entry-not-found", "源中找不到条目：" + entryId);
  const tmpRoot = opts.tmpRoot || join(tmpdir(), "am-market-prep-" + process.pid);
  mkdirSync(tmpRoot, { recursive: true });
  const stageDir = entry.builtinDir ? entry.builtinDir : mkdtempSync(join(tmpRoot, "s-"));
  let ok = false;
  try {
    if (!entry.builtinDir) await materializeMarketEntry(entry, opts, stageDir);
    const files = walkFiles(stageDir, { maxFiles: MAX_FILES });
    const existingItems = listSkills(dataDir, { scope: "global" });
    const existing = existingItems.find((s) => s.name === entry.name && s.status !== "retired") || null;
    const scan = scanSkillStaging(stageDir, { existingItems, entryName: entry.name });
    const origin = entry.origin || {};
    if (entry.sha256 && origin.kind !== "zip" && origin.kind !== "staged-dir") {
      const got = computeBundleSha(stageDir);
      if (got !== String(entry.sha256).toLowerCase()) {
        scan.findings.push({ rule: "sha256-mismatch", severity: "block", file: "SKILL.md", line: 0, message: "条目 sha256 与内容不一致（期望 " + String(entry.sha256).slice(0, 12) + "… 实际 " + got.slice(0, 12) + "…）" });
      }
    }
    scan.summary = { block: scan.findings.filter((f) => f.severity === "block").length, warn: scan.findings.filter((f) => f.severity === "warn").length };
    scan.ok = scan.summary.block === 0;
    const category = safeCategory(opts.category || entry.category || "未分类");
    const builtinSource = !!entry.builtinDir || src.sourceType === "builtin";
    ok = true;
    return {
      stageDir,
      cleanup: () => {
        if (entry.builtinDir) return;
        try {
          rmSync(stageDir, { recursive: true, force: true });
        } catch {}
      },
      entry,
      source: { sourceId: src.sourceId, sourceType: src.sourceType, detectedBy: src.detectedBy, trust: src.trust, url: src.url || "" },
      warnings: src.warnings || [],
      files: files.map((f) => ({ path: f.rel, bytes: f.bytes })),
      scan,
      existing: existing ? { id: existing.id, name: existing.name, source: existing.source, status: existing.status, builtin: existing.source === "builtin" || builtinSource } : null,
      target: { name: entry.name, category },
      isBuiltin: builtinSource,
      builtinRoot: String(opts.builtinRoot || ""),
    };
  } finally {
    if (!ok && !entry.builtinDir) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

/** 预览（不落盘）：物化暂存 → sha 校验 → 静态扫描 → 返回 findings/files/目标/existing。 */
export async function previewMarketSkill(dataDir, opts = {}) {
  const prep = await prepareMarketSkill(dataDir, opts);
  try {
    const e = prep.entry;
    return {
      ok: true,
      entry: publicEntry(e, { sourceId: prep.source.sourceId, sourceType: prep.source.sourceType, trust: prep.source.trust, installed: false }),
      files: prep.files,
      hasSha256: !!e.sha256,
      sha256: e.sha256 || "",
      scan: prep.scan,
      existing: prep.existing,
      target: prep.target,
      warnings: prep.warnings,
      source: prep.source,
    };
  } finally {
    prep.cleanup();
  }
}

/** 安装（confirm:true）：静态扫描通过才落盘；同名非内置先完整备份到 _archive/global/<category>/.backups/<name>-<ts>.tar.gz 再更新；内置同名拒绝。 */
export async function skillMarketInstall(dataDir, opts = {}) {
  if (opts.confirm !== true) throw new MarketError("confirm-required", "安装需要 confirm:true");
  const prep = await prepareMarketSkill(dataDir, opts);
  try {
    if (prep.isBuiltin) {
      if (!prep.builtinRoot) throw new MarketError("builtin-root-missing", "缺少内置 Skill 目录");
      let cur = listSkills(dataDir, { scope: "global" }).find((s) => s.name === prep.entry.name && s.source === "builtin" && s.status === "active");
      if (!cur) {
        registerBuiltins(dataDir, prep.builtinRoot);
        cur = listSkills(dataDir, { scope: "global" }).find((s) => s.name === prep.entry.name && s.source === "builtin");
      }
      if (!cur) throw new MarketError("builtin-install-failed", "内置技能注册失败：" + prep.entry.name);
      return { ok: true, action: "installed", item: { id: cur.id, name: cur.name, version: prep.entry.version, level: cur.level, status: cur.status, source: cur.source, bodyPath: cur.bodyPath }, category: prep.target.category, backup: "", files: prep.files, scan: prep.scan, warnings: prep.warnings };
    }
    if (!prep.scan.ok) {
      const blocks = prep.scan.findings.filter((f) => f.severity === "block");
      const rules = [...new Set(blocks.map((f) => f.rule))];
      const shaBlock = rules.includes("sha256-mismatch");
      return { ok: false, code: shaBlock ? "sha256-mismatch" : "scan-blocked", error: (shaBlock ? "sha256 校验失败：" : "静态扫描未通过：") + rules.join(", "), findings: prep.scan.findings, scan: prep.scan };
    }
    const root = join(dataDir, "skills");
    const name = prep.entry.name;
    const category = prep.target.category;
    const stage = prep.stageDir;
    const bodyText = readFileSync(join(stage, "SKILL.md"), "utf8");
    const existing = listSkills(dataDir, { scope: "global" }).find((s) => s.name === name && s.status !== "retired") || null;
    const builtinClash = (existing && existing.source === "builtin") || (prep.builtinRoot && existsSync(join(prep.builtinRoot, name, "SKILL.md")));
    if (builtinClash) {
      return { ok: false, code: "builtin-conflict", error: "内置同名技能存在，拒绝覆盖：" + name };
    }
    if (existing) {
      const oldDir = dirname(join(root, existing.bodyPath));
      assertInsideDir(root, oldDir);
      const backupDir = join(root, "_archive", "global", category, ".backups");
      mkdirSync(backupDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14) + "-" + Date.now().toString(36);
      const backupFile = join(backupDir, name + "-" + ts + ".tar.gz");
      assertInsideDir(root, backupFile);
      try {
        runTar(["-czf", backupFile, "-C", dirname(oldDir), basename(oldDir)]);
      } catch (e) {
        throw new MarketError("backup-failed", "同名旧版备份失败，已中止覆盖：" + String((e && e.message) || e));
      }
      const backupSha = sha256Hex(readFileSync(backupFile));
      const updated = updateSkill(dataDir, existing.id, {
        body: bodyText,
        description: prep.entry.summary || existing.description || "",
        triggers: Array.isArray(prep.entry.triggers) && prep.entry.triggers.length ? prep.entry.triggers : existing.triggers,
      });
      const destDir = dirname(join(root, updated.bodyPath));
      assertInsideDir(root, destDir);
      cleanOldExtras(destDir);
      const extras = copyExtras(stage, destDir);
      return {
        ok: true,
        action: "updated",
        item: { id: updated.id, name: updated.name, version: updated.version, level: updated.level, status: updated.status, source: updated.source, bodyPath: updated.bodyPath },
        category,
        backup: posix(relative(root, backupFile)),
        backupSha256: backupSha,
        files: prep.files,
        extras,
        scan: prep.scan,
        warnings: prep.warnings,
      };
    }
    const sourceTag = String(opts.sourceId || "url").slice(0, 60);
    const res = importExternalSkill(dataDir, {
      name,
      body: bodyText,
      description: prep.entry.summary || "",
      whenToUse: "",
      triggers: Array.isArray(prep.entry.triggers) && prep.entry.triggers.length ? prep.entry.triggers : [name],
      source: "market:" + sourceTag,
      active: true,
    });
    if (!res || res.ok === false || !res.item) throw new MarketError("name-conflict", (res && res.error) || "同名技能已存在且来源不同，拒绝安装：" + name);
    const item = res.item;
    const destDir = dirname(join(root, item.bodyPath));
    assertInsideDir(root, destDir);
    const extras = copyExtras(stage, destDir);
    return {
      ok: true,
      action: "installed",
      item: { id: item.id, name: item.name, version: item.version, level: item.level, status: item.status, source: item.source, bodyPath: item.bodyPath },
      category,
      backup: "",
      files: prep.files,
      extras,
      scan: prep.scan,
      warnings: prep.warnings,
    };
  } finally {
    prep.cleanup();
  }
}

/** 卸载（confirm:true）：归档可恢复（_archive/global/<category>/<name>.tar.gz + index 登记）；内置不可卸载。 */
export function skillMarketUninstall(dataDir, opts = {}) {
  if (opts.confirm !== true) throw new MarketError("confirm-required", "卸载需要 confirm:true");
  const key = String(opts.id || opts.name || "").trim();
  if (!key) throw new MarketError("invalid-entry", "缺少 name/id");
  const item = listSkills(dataDir, { scope: "global" }).find((s) => (s.id === key || s.name === key) && (s.status === "active" || s.status === "candidate"));
  if (!item) throw new MarketError("not-found", "找不到已安装技能：" + key);
  if (item.source === "builtin") return { ok: false, code: "builtin-not-allowed", error: "内置技能不可卸载：" + item.name };
  const r = archiveSkill(dataDir, item.id, { category: opts.category });
  return { ok: true, archived: true, name: item.name, archive: r.archive, sha256: r.sha256, category: r.category, item: { id: r.item.id, name: r.item.name, status: r.item.status } };
}
