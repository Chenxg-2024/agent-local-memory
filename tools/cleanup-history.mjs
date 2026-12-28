// Author: Ansel Chen
// 1.6.0 修复轮 F8/T801：历史数据清理工具（dryrun 生成显式精确清单，无通配符；execute 仅按已复核 JSON 逐路径删除，
// 删除前先建当前干净库备份 backups/clean/<date>.tgz 并确认 F1/F2 安全备份存在；引用校验豁免；白名单断言）。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runTar } from "../engine/tar.mjs";

export const CLEANUP_SCHEMA = "cleanup-history-plan/v1";
export const RECEIPT_SCHEMA = "cleanup-history-receipt/v1";
export const PROJECT_VERSION = "1.6.0";
export const CLEAN_BACKUP_MANIFEST = { name: "agent-memory-clean-backup", formatVersion: 1 };

/** 旧版 pre-* 归档规则：pre- 前缀且非 pre-1.6.0-ux-fix-*（迁移安全备份/回滚包必须保留，不得被旧归档规则匹配）。 */
export function isLegacyPreArchive(name) {
  const n = String(name || "");
  if (!/^pre-/.test(n)) return false;
  if (/^pre-1\.6\.0-ux-fix-/.test(n)) return false;
  if (/^pre-1\.6\.0-fixed-r2-cleanup-/.test(n)) return false; // r2 M3 T301 冻结快照白名单保护
  return true;
}

/** P2-1：本轮 T802 复核固化的 37 个 history/archive/pre-* 目录名（逐项列名；规则命中但不在名单内 → excluded 待复核，不自动删）。 */
export const REVIEWED_PRE_ARCHIVE = [
  "pre-1.5.12-github", "pre-1.5.13-github", "pre-1.5.14-20261221", "pre-1.5.14-final-20261221", "pre-1.5.14-final-r2-20261221",
  "pre-1.5.14-final-r4-20261221", "pre-1.5.14-final-r5-20261221", "pre-1.5.14-final-v15-20261222", "pre-1.5.14-github",
  "pre-1.5.14-glm-5whys-20261223", "pre-1.5.14-mcp-audit-fix-20261222", "pre-1.5.14-p0budget-20261222", "pre-1.5.14-v151-20261222",
  "pre-1.5.14-v151-r3-20261222", "pre-1.5.14-v152-recheck-20261222", "pre-1.6.0-upgrade-20261226", "pre-consistency-20261220",
  "pre-final-1.5.12", "pre-final-1.5.13", "pre-fixed-1.5.11", "pre-p0-fix-1.5.12", "pre-p1-ttl-1.5.12", "pre-r2-github-20261220",
  "pre-r2-nodegov-20261220", "pre-r2-nodegov-migratefix-20261220", "pre-r2-nodegov-p2-4-20261220", "pre-r2-nodegov-p2fix-20261220",
  "pre-r2-nodegov-p2fix2-20261220", "pre-r2-p0gate-20261221", "pre-r2-p0gate-glmfix-20261221", "pre-r2-p0gate-glmfix2-20261221",
  "pre-r2-p0gate-glmfix3-20261221", "pre-r2-p0gate-glmfix4-20261221", "pre-r2-p0gate-r3-20261221", "pre-r2-p0gate-r4-20261221",
  "pre-r2-repack-20261220", "pre-t7-doc-sync-1.5.12",
];

function norm(p) {
  return resolve(String(p || "")).replace(/\\/g, "/").toLowerCase();
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function statTree(p) {
  const r = { exists: false, kind: "", bytes: 0, files: 0 };
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return r;
  }
  r.exists = true;
  if (st.isSymbolicLink()) {
    r.kind = "symlink";
    return r;
  }
  if (st.isDirectory()) {
    r.kind = "dir";
    const walk = (d) => {
      let list = [];
      try {
        list = readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of list) {
        const q = join(d, e.name);
        let s2 = null;
        try {
          s2 = lstatSync(q);
        } catch {
          continue;
        }
        if (s2.isSymbolicLink()) continue;
        if (s2.isDirectory()) walk(q);
        else if (s2.isFile()) {
          r.files++;
          r.bytes += s2.size;
        }
      }
    };
    walk(p);
    return r;
  }
  r.kind = "file";
  r.files = 1;
  r.bytes = st.size;
  return r;
}

function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** 读取 mcp-plugins registry（dataDir/mcp-plugins.json 或 dataDir/mcp-plugins/registry.json）中被 rollback/归档字段引用的 backup 目录名。 */
export function checkBackupDirReferences(amDir) {
  const refs = new Map();
  const candidates = [join(amDir, "mcp-plugins.json"), join(amDir, "mcp-plugins", "registry.json")];
  let used = "";
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    let j = null;
    try {
      j = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      continue;
    }
    if (!j || typeof j !== "object" || !j.plugins || typeof j.plugins !== "object") continue;
    used = f;
    for (const p of Object.values(j.plugins)) {
      if (!p || typeof p !== "object") continue;
      const rb = p.rollback && typeof p.rollback === "object" ? p.rollback : {};
      for (const field of ["backupDir", "archiveDir", "sourceArchive"]) {
        const v = rb[field] || p[field];
        if (typeof v === "string" && v.trim()) {
          const b = basename(v.replace(/\\/g, "/"));
          if (b && !refs.has(b)) refs.set(b, { plugin: String(p.id || ""), field: "rollback." + field });
        }
      }
    }
  }
  return { used, refs };
}

/** 检查 ~/.config/opencode/plugins/plugins-backup 是否被现有插件目录或 opencode 配置文本引用（排除 plugins-backup 自身目录）。 */
export function checkPluginsBackupReferenced(home) {
  const oc = join(home, ".config", "opencode");
  const backupDir = join(oc, "plugins", "plugins-backup");
  const hits = [];
  const scan = (dir, depth) => {
    if (depth > 4) return;
    for (const e of listDir(dir)) {
      if (e.name === "plugins-backup" && norm(dir) === norm(join(oc, "plugins"))) continue;
      const p = join(dir, e.name);
      let st = null;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (/^(node_modules|\.git)$/.test(e.name)) continue;
        scan(p, depth + 1);
      } else if (st.isFile() && st.size <= 2 * 1024 * 1024 && /\.(js|mjs|cjs|ts|json|jsonc|ps1|sh|cmd|bat|md|txt)$/i.test(e.name)) {
        try {
          if (readFileSync(p, "utf8").includes("plugins-backup")) hits.push(p);
        } catch {}
      }
    }
  };
  for (const e of listDir(oc)) {
    if (e.name === "plugins-backup") continue;
    const p = join(oc, e.name);
    let st = null;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) scan(p, 0);
    else if (st.isFile() && st.size <= 2 * 1024 * 1024 && readFileSync(p, "utf8").includes("plugins-backup")) hits.push(p);
  }
  return { referenced: hits.length > 0, hits: hits.slice(0, 5), backupDir };
}

function whitelistEntries(ctx) {
  const { root, home } = ctx;
  const am = join(home, ".agent-memory");
  const oc = join(home, ".config", "opencode");
  return [
    { id: "docs", path: join(root, "docs"), kind: "dir", required: true, rule: "docs/** 治理与审计留痕" },
    { id: "history-ledger", path: join(root, "history", "ledger"), kind: "dir", required: false, rule: "history/ledger 台账历史" },
    { id: "safe-backup-migration", path: join(root, "history", "archive", "pre-1.6.0-ux-fix-migration"), kind: "dir", required: true, rule: "F1/F2 迁移安全备份（不删）" },
    { id: "safe-backup-rollback", path: join(root, "history", "archive", "pre-1.6.0-ux-fix-20261226"), kind: "dir", required: false, rule: "旧 1.6.0 回滚包目录（T903 创建；白名单保护）" },
    { id: "r2-freeze-backup", path: join(root, "history", "archive"), kind: "globDirPrefix", prefix: "pre-1.6.0-fixed-r2-cleanup-", required: false, rule: "r2 M3 T301 冻结快照（runDate 变量命名；白名单保护不删）" },
    { id: "zip-current", path: join(root, "output", "agent-local-memory-1.6.0-20261226.zip"), kind: "file", required: false, rule: "当前 1.6.0 重打包产物" },
    { id: "output-cleanup-receipts", path: join(root, "output"), kind: "globPrefix", prefix: "cleanup-", required: false, rule: "output/cleanup-*.json 审计回执" },
    { id: "output-v7160-logs", path: join(root, "output"), kind: "globPrefix", prefix: "v7-160-", required: false, rule: "output/v7-160-* 1.6.0 日志" },
    { id: "memory-shard", path: join(am, "memory.shard"), kind: "dir", required: true, rule: "当前记忆库" },
    { id: "opts", path: join(am, "opts.json"), kind: "file", required: false, rule: "当前配置" },
    { id: "runtime-meta", path: join(am, "runtime.json"), kind: "file", required: true, rule: "当前运行时元数据" },
    { id: "mcp-registry-file", path: join(am, "mcp-plugins.json"), kind: "file", required: true, rule: "MCP 插件注册表" },
    { id: "mcp-plugins-dir", path: join(am, "mcp-plugins"), kind: "dir", required: false, rule: "已安装 MCP 插件目录" },
    { id: "patrol", path: join(am, "patrol.json"), kind: "file", required: false, rule: "巡检配置" },
    { id: "project-bound", path: join(am, "project-bound.json"), kind: "file", required: false, rule: "项目绑定" },
    { id: "p0-baseline", path: join(am, "p0-baseline.json"), kind: "file", required: false, rule: "当前 P0 基线" },
    { id: "clean-backup", path: join(am, "backups", "clean"), kind: "dir", required: false, rule: "当前干净库备份（不参与轮转）" },
    { id: "skills-data", path: join(am, "skills"), kind: "skills", required: true, rule: "在用技能库（registry/global/projects/_archive 等；仅允许删 .lock.stale-*.bak 与 *.tmp 垃圾）" },
    { id: "plugin-current", path: join(oc, "plugins", "agent-local-memory"), kind: "dir", required: false, rule: "当前 opencode 插件（安装环境在用）" },
  ];
}

/** 白名单判定：返回命中规则 id 或 ""。skills 目录仅放行 .lock.stale-*.bak 与 *.tmp 垃圾文件。 */
export function whitelistHit(absPath, ctx) {
  const p = norm(absPath);
  const entries = whitelistEntries(ctx);
  for (const e of entries) {
    if (e.kind === "skills") {
      const base = norm(e.path);
      if (p === base) return e.id;
      if (p.startsWith(base + "/")) {
        const rel = p.slice(base.length + 1);
        if (rel.includes(".lock.stale-") && rel.endsWith(".bak")) continue;
        // P3-3：仅放行 registry.json.*.tmp 原子写残留，不再放行任意 *.tmp。
        if (rel.startsWith("registry.json.") && rel.endsWith(".tmp")) continue;
        return e.id;
      }
      continue;
    }
    if (e.kind === "globDirPrefix") {
      const base = norm(e.path);
      if (dirname(p) === base && basename(p).startsWith(e.prefix)) return e.id;
      if (p.startsWith(base + "/")) {
        const top = p.slice(base.length + 1).split("/")[0];
        if (top.startsWith(e.prefix)) return e.id;
      }
      continue;
    }
    if (e.kind === "globPrefix") {
      const base = norm(e.path);
      if (dirname(p) === base && basename(p).startsWith(e.prefix)) return e.id;
      continue;
    }
    const base = norm(e.path);
    if (p === base || p.startsWith(base + "/")) return e.id;
  }
  return "";
}

function allowedRoots(ctx) {
  const { root, home, tempDir } = ctx;
  const am = join(home, ".agent-memory");
  return [
    am,
    join(home, ".config", "opencode", "plugins"),
    join(root, "history"),
    join(root, "trash"),
    join(root, "output"),
    join(root, ".test-sandbox"),
    join(tempDir, "opencode"),
  ].map(norm);
}

/** 白名单/精确路径断言：每个 delete item 无通配符、在允许根内、不命中白名单、history/archive 下仅显式名或 legacy pre。 */
export function assertWhitelistSafe(plan, ctx) {
  const violations = [];
  const roots = allowedRoots(ctx);
  const archiveDir = norm(join(ctx.root, "history", "archive"));
  const explicitArchive = new Set(["cleanup-20261226", "snapshots", "evidence", "manual-tests-1.5.11", "manual-tools-1.5.11", "proxy-branch"]);
  for (const it of Array.isArray(plan.items) ? plan.items : []) {
    const p = String(it.path || "");
    if (!p || !isAbsolute(p)) {
      violations.push({ path: p, reason: "not-absolute" });
      continue;
    }
    if (/[*?\[\]{}]/.test(p)) {
      violations.push({ path: p, reason: "wildcard" });
      continue;
    }
    const np = norm(p);
    const hit = whitelistHit(p, ctx);
    if (hit) {
      violations.push({ path: p, reason: "whitelist:" + hit });
      continue;
    }
    if (!roots.some((r) => np === r || np.startsWith(r + "/"))) {
      violations.push({ path: p, reason: "outside-allowed-roots" });
      continue;
    }
    if (np.startsWith(archiveDir + "/")) {
      const rel = np.slice(archiveDir.length + 1);
      const top = rel.split("/")[0];
      if (!explicitArchive.has(top) && !REVIEWED_PRE_ARCHIVE.includes(top)) {
        violations.push({ path: p, reason: "archive-not-explicit-and-not-reviewed-pre" });
        continue;
      }
    }
  }
  const del = new Set((plan.items || []).map((x) => norm(x.path)));
  for (const ex of Array.isArray(plan.exempt) ? plan.exempt : []) {
    if (ex && ex.path && del.has(norm(ex.path))) violations.push({ path: ex.path, reason: "exempt-also-delete" });
  }
  return { ok: violations.length === 0, violations };
}

/**
 * 生成 dry-run 清单（只读磁盘，不删除任何东西）。
 */
export function buildCleanupPlan(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const root = resolve(input.root || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."));
  const home = resolve(input.home || homedir());
  const tempDir = resolve(input.tempDir || tmpdir());
  const ctx = { root, home, tempDir };
  const am = join(home, ".agent-memory");
  const oc = join(home, ".config", "opencode");
  const items = [];
  const exempt = [];
  const excluded = [];
  const seen = new Set();
  const add = (category, path, extra = {}) => {
    const np = norm(path);
    if (seen.has(np)) return;
    seen.add(np);
    const st = statTree(path);
    if (!st.exists) return;
    items.push({
      id: "D-" + String(items.length + 1).padStart(3, "0"),
      category,
      path: resolve(path),
      kind: st.kind,
      action: "delete",
      bytes: st.bytes,
      files: st.files,
      garbage: extra.garbage === true,
      garbageReason: extra.garbageReason || "",
      reason: extra.reason || "",
    });
  };
  const exclude = (path, reason) => {
    const st = statTree(path);
    if (!st.exists) return;
    excluded.push({ path: resolve(path), kind: st.kind, bytes: st.bytes, files: st.files, reason });
  };

  // 1) 运行时 backups：daily/*、partial/*、monthly/*、pre-cleanup-20261226021314、p0-baseline-*.json
  const backups = join(am, "backups");
  for (const [sub, garbageReason] of [
    ["daily", "每日备份（历史记忆快照，含垃圾记忆）"],
    ["partial", "部分备份（历史记忆快照，含垃圾记忆）"],
    ["monthly", "月度备份（历史记忆快照，含垃圾记忆）"],
  ]) {
    for (const e of listDir(join(backups, sub))) add("runtime-backup-" + sub, join(backups, sub, e.name), { garbage: true, garbageReason, reason: "D8 运行时 backups/" + sub + "/*" });
  }
  add("runtime-backup-precleanup", join(backups, "pre-cleanup-20261226021314"), { garbage: true, garbageReason: "升级后清理前全量备份（含 1.2 万+ 条垃圾记忆）", reason: "D8 运行时 backups/pre-cleanup-20261226021314" });
  for (const e of listDir(backups)) {
    if (/^p0-baseline-.*\.json$/.test(e.name)) add("runtime-p0-baseline", join(backups, e.name), { garbage: false, reason: "D8 运行时 backups/p0-baseline-*.json" });
    else if (e.name === "clean" || ["daily", "partial", "monthly"].includes(e.name)) continue;
    else if (e.name !== "pre-cleanup-20261226021314") exclude(join(backups, e.name), "未在 D8 清单（保留）");
  }

  // 2) ~/.agent-memory/backup/*：引用校验豁免（mcp-plugins rollback.backupDir 等）
  const backupRefs = checkBackupDirReferences(am);
  const refChecks = {
    mcpRegistryUsed: backupRefs.used ? backupRefs.used.replace(home, "~") : "",
    backupDirRefs: [...backupRefs.refs.entries()].map(([name, by]) => ({ name, plugin: by.plugin, field: by.field })),
  };
  for (const e of listDir(join(am, "backup"))) {
    const p = join(am, "backup", e.name);
    const st = statTree(p);
    const ref = backupRefs.refs.get(e.name);
    if (ref) {
      exempt.push({ path: resolve(p), kind: st.kind, bytes: st.bytes, files: st.files, reason: `mcp-plugins 引用（${ref.plugin} ${ref.field} 指向 ${e.name}）→ 保留豁免` });
      continue;
    }
    add("runtime-backup-dir", p, { garbage: false, reason: "D8 运行时 backup/ 历史安装备份（无引用）" });
  }
  const pbRef = checkPluginsBackupReferenced(home);
  refChecks.pluginsBackupReferenced = pbRef.referenced;
  refChecks.pluginsBackupHits = pbRef.hits.map((x) => x.replace(home, "~"));
  const pluginsBackup = join(oc, "plugins", "plugins-backup");
  if (existsSync(pluginsBackup)) {
    const st = statTree(pluginsBackup);
    if (pbRef.referenced) exempt.push({ path: resolve(pluginsBackup), kind: st.kind, bytes: st.bytes, files: st.files, reason: "被现有插件/配置文本引用 → 保留豁免（hits: " + pbRef.hits.length + "）" });
    else add("opencode-plugins-backup", pluginsBackup, { garbage: false, reason: "D8 .config/opencode/plugins/plugins-backup/** 旧插件备份（无引用）" });
  }
  const pluginsBackupRoot = join(oc, "plugins-backup");
  if (existsSync(pluginsBackupRoot)) exclude(pluginsBackupRoot, "发现旧备份但不在 D8 精确清单（默认保留，待复核/后续授权）");

  // 3) history：显式列表 + archive 下 legacy pre-*（排除 pre-1.6.0-ux-fix-*）
  const hist = join(root, "history");
  for (const rel of [
    ["archive", "cleanup-20261226", "旧清理垃圾记忆归档（与 pre-cleanup 同源，含垃圾记忆）", true],
    ["archive", "snapshots", "旧工作快照归档", false],
    ["archive", "evidence", "旧评审/安装证据日志（148 文件，D8 列出：列文件数/用途）", false],
    ["archive", "manual-tests-1.5.11", "1.5.11 手工测试留档", false],
    ["archive", "manual-tools-1.5.11", "1.5.11 手工工具留档", false],
    ["archive", "proxy-branch", "旧代理分支归档", false],
    ["", "runtime-archive", "旧运行时归档（1.5.7–1.5.10）", false],
    ["", "packages", "旧安装包归档（1.5.6–1.5.14，327MB）", false],
    ["", "backups", "旧备份归档", false],
    ["", "1.5.7-selfcheck", "1.5.7 自检日志归档", false],
  ]) {
    const p = join(hist, rel[0], rel[1]);
    add("history-legacy", p, { garbage: rel[3], garbageReason: rel[3] ? rel[2] : "", reason: "D8 history 精确清单：" + rel[2] });
  }
  const archiveDir = join(hist, "archive");
  for (const e of listDir(archiveDir)) {
    if (e.name === "cleanup-20261226" || e.name === "snapshots" || e.name === "evidence" || e.name === "manual-tests-1.5.11" || e.name === "manual-tools-1.5.11" || e.name === "proxy-branch") continue;
    if (REVIEWED_PRE_ARCHIVE.includes(e.name)) {
      add("history-pre-archive", join(archiveDir, e.name), { garbage: false, reason: "D8 history/archive 旧版 pre-* 归档（T802 复核逐项列名 37 项；排除 pre-1.6.0-ux-fix-*）" });
    } else if (/^pre-1\.6\.0-ux-fix-/.test(e.name)) {
      exclude(join(archiveDir, e.name), "pre-1.6.0-ux-fix-* 安全备份/回滚包（白名单，不匹配旧归档规则）");
    } else if (isLegacyPreArchive(e.name)) {
      exclude(join(archiveDir, e.name), "legacy pre-* 规则命中但未在本轮复核 37 项名单（待复核，保留）");
    } else {
      exclude(join(archiveDir, e.name), "未在 D8 精确清单（保留）");
    }
  }

  // 4) trash/ 完整路径（每个一级子项）
  for (const e of listDir(join(root, "trash"))) add("trash", join(root, "trash", e.name), { garbage: false, reason: "D8 项目 trash/ 完整路径" });

  // 5) output 旧交付 + v7-f6-*.log
  const outDir = join(root, "output");
  for (const n of ["1.5.10-selfcheck", "agent-local-memory-1.5.11", "agent-local-memory-1.5.14-github", "workbuddy-recovery-20261208"]) {
    add("output-legacy-dir", join(outDir, n), { garbage: false, reason: "D8 output 旧交付目录" });
  }
  for (const e of listDir(outDir)) {
    if (/^v7-f6-.*\.log$/.test(e.name)) add("output-legacy-log", join(outDir, e.name), { garbage: false, reason: "D8 output/v7-f6-*.log" });
    else if (e.name.startsWith("cleanup-") && e.name.endsWith(".json")) exclude(join(outDir, e.name), "白名单 output/cleanup-*.json 审计回执");
    else if (e.name.startsWith("v7-160-")) exclude(join(outDir, e.name), "白名单 output/v7-160-*");
    else if (e.name === "agent-local-memory-1.6.0-20261226.zip") exclude(join(outDir, e.name), "白名单当前 1.6.0 重打包产物");
    else if (e.name.startsWith("v7-f6-")) exclude(join(outDir, e.name), "未在 D8 清单（保留；仅 v7-f6-*.log 删除）");
  }

  // 6) 临时解压目录 %TEMP%/opencode/pkg-* 与项目 .test-sandbox
  const tmpOc = join(tempDir, "opencode");
  for (const e of listDir(tmpOc)) {
    if (/^pkg-/.test(e.name)) add("temp-pkg-extract", join(tmpOc, e.name), { garbage: false, reason: "D8 %TEMP%/opencode/pkg-* 旧解压目录" });
  }
  if (existsSync(join(root, ".test-sandbox"))) add("test-sandbox", join(root, ".test-sandbox"), { garbage: false, reason: "D8 项目 .test-sandbox" });

  // 7) ~/.agent-memory/tmp：一级项 mtime>24h 且无活跃锁才删
  const tmpDir = join(am, "tmp");
  const locksAlive = (dir) => {
    const alive = [];
    const walk = (d, depth) => {
      if (depth > 6) return;
      for (const e of listDir(d)) {
        const p = join(d, e.name);
        let st = null;
        try {
          st = lstatSync(p);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p, depth + 1);
        else if (/\.lock$/i.test(e.name)) {
          let pid = 0;
          try {
            const t = readFileSync(p, "utf8").trim();
            try {
              pid = Number(JSON.parse(t).pid) || 0;
            } catch {
              pid = Number(t) || 0;
            }
          } catch {}
          if (pid > 0) {
            let aliveFlag = false;
            try {
              process.kill(pid, 0);
              aliveFlag = true;
            } catch {}
            if (aliveFlag) alive.push(p);
          }
        }
      }
    };
    walk(dir, 0);
    return alive;
  };
  for (const e of listDir(tmpDir)) {
    const p = join(tmpDir, e.name);
    const st = lstatSync(p);
    const ageH = (now.getTime() - st.mtimeMs) / 3600000;
    if (st.isDirectory()) {
      const aliveLocks = locksAlive(p);
      if (aliveLocks.length) {
        exclude(p, "含活跃锁（pid 存活）→ 保留");
        continue;
      }
    }
    if (ageH > 24) add("runtime-tmp-old", p, { garbage: false, reason: `D8 ~/.agent-memory/tmp 一级项 mtime ${st.mtime.toISOString()}（>24h）且无活跃锁` });
    else exclude(p, `mtime ≤24h（${st.mtime.toISOString()}，保留）`);
  }

  // 8) logs 旧轮转（保留当前受保护 audit.log / cleanup.jsonl）
  for (const e of listDir(join(am, "logs"))) {
    if (/\.\d+(\.\d+)*$/.test(e.name)) add("logs-rotated", join(am, "logs", e.name), { garbage: false, reason: "D8 旧 logs 轮转（当前 audit.log/cleanup.jsonl 保留）" });
  }

  // 9) stale *.tmp / *.bak（>24h；覆盖 skills 内 .lock.stale-*.bak 与 registry.json.*.tmp）
  const scanStale = (dir, depth, maxDepth) => {
    if (depth > maxDepth) return;
    for (const e of listDir(dir)) {
      const p = join(dir, e.name);
      if (e.name === "node_modules" || e.name === ".git" || e.name === "memory.shard") continue;
      let st = null;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) scanStale(p, depth + 1, maxDepth);
      else if (/\.(tmp|bak)$/i.test(e.name)) {
        const ageH = (now.getTime() - st.mtimeMs) / 3600000;
        if (ageH > 24) add("stale-tmp-bak", p, { garbage: false, reason: "D8 stale *.tmp/*.bak（>24h）" });
        else exclude(p, "stale 候选未满 24h（保留）");
      }
    }
  };
  scanStale(am, 0, 1);
  scanStale(join(am, "skills"), 0, 3);
  scanStale(join(root, "programfiles", "agent-memory-cross"), 0, 3);

  const whitelist = whitelistEntries(ctx).map((e) => ({
    id: e.id,
    path: e.path,
    rule: e.rule,
    required: e.required === true,
    exists: e.kind === "globPrefix" ? listDir(e.path).some((x) => x.name.startsWith(e.prefix)) : existsSync(e.path),
  }));

  const plan = {
    schema: CLEANUP_SCHEMA,
    at: now.toISOString(),
    mode: "dryrun",
    projectVersion: PROJECT_VERSION,
    root,
    home,
    tempDir,
    summary: {
      deleteItems: items.length,
      deleteFiles: items.reduce((n, x) => n + x.files, 0),
      deleteBytes: items.reduce((n, x) => n + x.bytes, 0),
      garbageBackupItems: items.filter((x) => x.garbage).length,
      exemptCount: exempt.length,
      excludedCount: excluded.length,
      whitelistCount: whitelist.length,
    },
    items,
    exempt,
    excluded,
    whitelist,
    refChecks,
    checks: {},
    notes: [
      "精确删除清单：items[].path 均为绝对路径，无通配符；execute 仅按已复核 JSON 逐条删除清单条目，清单外文件不删。",
      "garbage=true 表示该项为历史记忆备份/清理归档（含垃圾记忆）；其余为旧版归档/维护垃圾文件。",
      "exempt：引用校验命中（如 mcp-plugins rollback.backupDir 指向 backup/plugin-glm-*）→ 保留不删。",
      "白名单：docs/**、history/ledger、pre-1.6.0-ux-fix-migration、pre-1.6.0-ux-fix-20261226、当前 1.6.0 zip、output/cleanup-*.json、output/v7-160-*、memory.shard、opts.json、runtime.json、mcp-plugins.json、mcp-plugins/、skills 在用数据、patrol.json、project-bound.json、p0-baseline.json、backups/clean、当前 opencode 插件目录。",
      "execute 前置：确认 history/archive/pre-1.6.0-ux-fix-migration 存在且非空；先建 home/.agent-memory/backups/clean/<date>.tgz（不参与轮转，manifest version=1.6.0）。",
    ],
  };
  const chk = assertWhitelistSafe(plan, ctx);
  plan.checks = { noWildcard: !plan.items.some((x) => /[*?\[\]{}]/.test(x.path)), whitelistSafe: chk.ok, legacyPreExcluded: !plan.items.some((x) => /pre-1\.6\.0-ux-fix-/.test(x.path)), violations: chk.violations };
  if (!chk.ok) throw new Error("清理清单未通过白名单断言：" + JSON.stringify(chk.violations.slice(0, 5)));
  return plan;
}

/** P2-2：校验干净库备份完整性（tar -tzf 列表必须含 memory.shard/ 条目与 manifest.json；含墓碑则记录）。 */
export function verifyCleanBackup(file) {
  if (!existsSync(file) || statSync(file).size <= 0) return { ok: false, entries: 0, hasShard: false, hasManifest: false, hasTombstones: false };
  let list = [];
  try {
    list = String(runTar(["-tzf", file]) || "").split(/\r?\n/).filter(Boolean);
  } catch {
    return { ok: false, entries: 0, hasShard: false, hasManifest: false, hasTombstones: false };
  }
  const hasShard = list.some((n) => n === "memory.shard" || n.startsWith("memory.shard/"));
  const hasManifest = list.includes("manifest.json");
  const hasTombstones = list.includes("memory.shard/tombstones.jsonl");
  return { ok: hasShard && hasManifest, entries: list.length, hasShard, hasManifest, hasTombstones };
}

/** 创建当前干净库备份：home/.agent-memory/backups/clean/<YYYY-MM-DD>.tgz（不参与轮转；manifest version=1.6.0；已存在则校验后复用）。 */
export function ensureCleanBackup({ home, now = new Date(), version = PROJECT_VERSION } = {}) {
  const am = join(resolve(home || homedir()), ".agent-memory");
  const dir = join(am, "backups", "clean");
  const date = now.toISOString().slice(0, 10);
  const file = join(dir, date + ".tgz");
  if (existsSync(file) && statSync(file).size > 0) {
    const v = verifyCleanBackup(file);
    if (!v.ok) return { ok: false, code: "clean-backup-unverified", error: "已存在的干净库备份不完整（缺 memory.shard/ 或 manifest.json），拒绝复用", path: file, verified: v };
    return { ok: true, path: file, existing: true, bytes: statSync(file).size, sha256: sha256File(file), version, verified: true, entries: v.entries, hasTombstones: v.hasTombstones };
  }
  // P2-2：必须存在 memory.shard（整树含 tombstones.jsonl/wal 等）；opts.json 可选。
  if (!existsSync(join(am, "memory.shard"))) return { ok: false, code: "clean-backup-no-shard", error: "当前 dataDir 缺少 memory.shard，拒绝创建不含记忆库的干净备份" };
  const included = [];
  for (const rel of ["memory.shard", "opts.json", "skills/registry.json", "mcp-plugins.json", "project-bound.json", "patrol.json", "p0-baseline.json"]) {
    if (existsSync(join(am, rel))) included.push(rel);
  }
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
  mkdirSync(stage, { recursive: true });
  const manifest = { ...CLEAN_BACKUP_MANIFEST, version, kind: "clean", createdAt: now.toISOString(), included, note: "clean backup created before history cleanup; not in rotation" };
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const tmpOut = join(dir, ".tmp-" + process.pid + "-out.tgz");
  try {
    runTar(["-czf", tmpOut, "-C", am, ...included, "-C", stage, "manifest.json"]);
    const v = verifyCleanBackup(tmpOut);
    if (!v.ok) {
      try {
        rmSync(tmpOut, { force: true });
      } catch {}
      return { ok: false, code: "clean-backup-unverified", error: "干净库备份校验失败（tar 列表缺 memory.shard/ 或 manifest.json）", verified: v };
    }
    renameSync(tmpOut, file);
    return { ok: true, path: file, existing: false, bytes: statSync(file).size, sha256: sha256File(file), version, included, verified: true, entries: v.entries, hasTombstones: v.hasTombstones };
  } catch (e) {
    try {
      rmSync(tmpOut, { force: true });
    } catch {}
    throw new Error("创建干净库备份失败：" + String((e && e.message) || e));
  } finally {
    try {
      rmSync(stage, { recursive: true, force: true });
    } catch {}
  }
}

/** P2-4：execute 前全量文本引用扫描（~/.agent-memory 排除 backup/backups/tmp/logs/memory.shard/wal；~/.config/opencode 排除 plugins-backup 自身）。 */
export function scanExternalReferences(ctx, plan) {
  const needles = [];
  for (const it of plan.items || []) {
    const b = basename(String(it.path || ""));
    if (it.category === "runtime-backup-dir" && b) needles.push(b);
    if (it.category === "opencode-plugins-backup") needles.push("plugins/plugins-backup", "plugins\\plugins-backup");
    // P2-1：tmp 大目录仅对 agent-local-memory 做引用门禁（路径片段，不用裸 basename）；tmp/opencode 的历史脚本文本提及另记信息字段不阻断。
    if (it.category === "runtime-tmp-old" && b === "agent-local-memory") needles.push("tmp/agent-local-memory", "tmp\\agent-local-memory");
  }
  if (!needles.length) return [];
  const hits = [];
  const scan = (dir, depth) => {
    if (depth > 4) return;
    for (const e of listDir(dir)) {
      const p = join(dir, e.name);
      let st = null;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (/^(node_modules|\.git|backup|backups|tmp|logs|memory\.shard|plugins-backup|wal-archive-.*|wal-before-.*)$/.test(e.name)) continue;
        scan(p, depth + 1);
        continue;
      }
      if (!st.isFile() || st.size > 1024 * 1024) continue;
      if (!/\.(js|mjs|cjs|ts|json|jsonc|ps1|sh|cmd|bat|yml|yaml|ini|toml)$/i.test(e.name)) continue;
      let txt = "";
      try {
        txt = readFileSync(p, "utf8");
      } catch {
        continue;
      }
      for (const nd of needles) {
        if (txt.includes(nd)) {
          hits.push({ file: p.replace(ctx.home, "~"), needle: nd });
          break;
        }
      }
    }
  };
  scan(join(ctx.home, ".agent-memory"), 0);
  scan(join(ctx.home, ".config", "opencode"), 0);
  return hits;
}

/** 信息性（不阻断）：历史脚本文本中提及 tmp/opencode 的引用数（如旧 wait-alm 脚本默认路径；tmp/opencode 32h 无写入视为旧数据）。 */
export function legacyTmpOpencodeRefs(ctx) {
  const hits = [];
  const scan = (dir, depth) => {
    if (depth > 4) return;
    for (const e of listDir(dir)) {
      const p = join(dir, e.name);
      let st = null;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (/^(node_modules|\.git|backup|backups|tmp|logs|memory\.shard|plugins-backup|wal-.*)$/.test(e.name)) continue;
        scan(p, depth + 1);
        continue;
      }
      if (!st.isFile() || st.size > 1024 * 1024) continue;
      if (!/\.(ps1|sh|cmd|bat|js|mjs|ts|json|yml|yaml)$/i.test(e.name)) continue;
      try {
        const t = readFileSync(p, "utf8");
        if (t.includes("tmp/opencode") || t.includes("tmp\\opencode")) hits.push({ file: p.replace(ctx.home, "~"), needle: "tmp/opencode" });
      } catch {}
    }
  };
  scan(join(ctx.home, ".agent-memory"), 0);
  scan(join(ctx.home, ".config", "opencode"), 0);
  return hits.slice(0, 10);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 执行/生成清理：mode=dryrun 只写清单；mode=execute 需要 confirm:true + planFile（读取已复核 JSON），
 * 先确认安全备份存在 + 创建 clean 备份，再逐条删除清单路径，最后复检并写回执。
 */
export function runCleanup(opts = {}) {
  const mode = opts.mode === "execute" ? "execute" : "dryrun";
  const now = opts.now instanceof Date ? opts.now : new Date();
  const date = now.toISOString().slice(0, 10);
  const root = resolve(opts.root || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."));
  const home = resolve(opts.home || homedir());
  const tempDir = resolve(opts.tempDir || tmpdir());
  const ctx = { root, home, tempDir };
  if (mode === "dryrun") {
    const plan = buildCleanupPlan({ ...ctx, now });
    const out = resolve(opts.out || join(root, "output", "cleanup-history-dryrun-" + date + ".json"));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(plan, null, 2) + "\n", "utf8");
    return { ok: true, mode: "dryrun", out, summary: plan.summary, checks: plan.checks };
  }
  if (opts.confirm !== true) return { ok: false, code: "confirm-required", error: "execute 需要 confirm:true" };
  const planFile = opts.planFile ? resolve(opts.planFile) : "";
  if (!planFile || !existsSync(planFile)) return { ok: false, code: "plan-required", error: "execute 需要已复核的清单文件（planFile）" };
  let plan;
  try {
    plan = JSON.parse(readFileSync(planFile, "utf8"));
  } catch {
    return { ok: false, code: "plan-invalid", error: "清单不是合法 JSON" };
  }
  if (!plan || plan.schema !== CLEANUP_SCHEMA || !Array.isArray(plan.items)) return { ok: false, code: "plan-invalid", error: "清单 schema 不符（需 " + CLEANUP_SCHEMA + "）" };
  const planRaw = readFileSync(planFile);
  const actualSha = createHash("sha256").update(planRaw).digest("hex");
  if (opts.planSha256 && String(opts.planSha256).toLowerCase() !== actualSha) {
    return { ok: false, code: "plan-sha-mismatch", error: "清单 sha256 与已复核值不一致，拒绝执行", expected: String(opts.planSha256), actual: actualSha };
  }
  const wh = assertWhitelistSafe(plan, ctx);
  if (!wh.ok) return { ok: false, code: "whitelist-violation", error: "清单未通过白名单断言，拒绝执行", violations: wh.violations.slice(0, 10) };
  const safeBackup = join(root, "history", "archive", "pre-1.6.0-ux-fix-migration");
  const sb = statTree(safeBackup);
  if (!sb.exists || sb.kind !== "dir" || sb.files < 1) return { ok: false, code: "safe-backup-missing", error: "缺少 F1/F2 安全备份（history/archive/pre-1.6.0-ux-fix-migration 不存在或为空），拒绝执行" };
  const refHits = scanExternalReferences(ctx, plan);
  if (refHits.length) return { ok: false, code: "external-reference-detected", error: "发现计划删除项仍被外部配置/插件引用，拒绝执行", hits: refHits.slice(0, 10) };
  let cleanBackup;
  try {
    cleanBackup = ensureCleanBackup({ home, now });
  } catch (e) {
    return { ok: false, code: "clean-backup-failed", error: String((e && e.message) || e) };
  }
  if (!cleanBackup.ok) return cleanBackup;
  if (cleanBackup.verified !== true) return { ok: false, code: "clean-backup-unverified", error: "干净库备份未通过完整性校验，拒绝执行", path: cleanBackup.path };
  const deleted = [];
  const skipped = [];
  const errors = [];
  const leftovers = [];
  let freedBytes = 0;
  for (const it of plan.items) {
    const p = resolve(String(it.path || ""));
    const wl = whitelistHit(p, ctx);
    if (wl) {
      errors.push({ path: p, error: "whitelist-refused:" + wl });
      continue;
    }
    let st = null;
    try {
      st = lstatSync(p);
    } catch {
      skipped.push({ path: p, reason: "missing" });
      continue;
    }
    if (st.isSymbolicLink()) {
      errors.push({ path: p, error: "symlink-refused" });
      continue;
    }
    const info = statTree(p);
    const recordDeleted = () => {
      deleted.push({ id: it.id, category: it.category, path: p, kind: it.kind, files: info.files, bytes: info.bytes, garbage: it.garbage === true });
      freedBytes += info.bytes;
    };
    // P2-3：目录项先同目录 rename 为 .deleting-* 再删（失败即回滚 rename 并记 error，避免半删状态）。
    if (st.isDirectory()) {
      const tmpDel = p + ".deleting-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 5);
      try {
        renameSync(p, tmpDel);
      } catch (e) {
        errors.push({ path: p, error: "rename-failed:" + String((e && e.message) || e) });
        continue;
      }
      try {
        rmSync(tmpDel, { recursive: true, force: true });
        if (existsSync(tmpDel)) errors.push({ path: p, error: "still-exists-after-rm" });
        else recordDeleted();
      } catch (e) {
        // P2-2：失败不回滚 rename（避免原名目录看似完好实则半删）；保留 .deleting-* 原样并在回执 leftoverDeleting 列出。
        leftovers.push(tmpDel);
        errors.push({ path: p, error: "partial-delete:" + String((e && e.message) || e) + " leftover:" + tmpDel });
      }
    } else {
      try {
        rmSync(p, { force: true });
        if (existsSync(p)) errors.push({ path: p, error: "still-exists-after-rm" });
        else recordDeleted();
      } catch (e) {
        errors.push({ path: p, error: String((e && e.message) || e) });
      }
    }
  }
  const remaining = plan.items.filter((it) => existsSync(resolve(String(it.path || "")))).map((it) => it.path);
  const wl2 = whitelistEntries(ctx).map((e) => ({
    id: e.id,
    path: e.path,
    required: e.required === true,
    exists: e.kind === "globPrefix" ? listDir(e.path).some((x) => x.name.startsWith(e.prefix)) : existsSync(e.path),
  }));
  const missingRequired = wl2.filter((x) => x.required && !x.exists);
  const whitelistOk = missingRequired.length === 0;
  const am = join(home, ".agent-memory");
  const optOk = existsSync(join(am, "opts.json")) ? !!readJsonSafe(join(am, "opts.json")) : true;
  const runtimeOk = existsSync(join(am, "runtime.json")) ? !!readJsonSafe(join(am, "runtime.json")) : false;
  const mcpOk = existsSync(join(am, "mcp-plugins.json")) ? !!readJsonSafe(join(am, "mcp-plugins.json")) : true;
  const skillRegOk = existsSync(join(am, "skills", "registry.json")) ? !!readJsonSafe(join(am, "skills", "registry.json")) : true;
  const memOk = existsSync(join(am, "memory.shard"));
  const exemptPreserved = (plan.exempt || []).map((x) => ({ path: x.path, exists: existsSync(resolve(String(x.path || ""))) }));
  const tmpRefText = (f) => {
    try {
      const t = readFileSync(f, "utf8");
      return t.includes("tmp/agent-local-memory") || t.includes("tmp\\agent-local-memory");
    } catch {
      return false;
    }
  };
  const legacyTmpRefs = legacyTmpOpencodeRefs(ctx);
  const tmpRefCheck = { optsRefsTmp: tmpRefText(join(am, "opts.json")), rtRefsTmp: tmpRefText(join(am, "runtime.json")), cfgRefsTmp: tmpRefText(join(am, "config.json")), legacyTmpOpencodeTextHits: legacyTmpRefs.length, legacyTmpOpencodeFiles: legacyTmpRefs.map((x) => x.file) };
  const healthy = memOk && runtimeOk && optOk && mcpOk && skillRegOk && whitelistOk && remaining.length === 0 && errors.length === 0 && leftovers.length === 0 && exemptPreserved.every((x) => x.exists) && existsSync(cleanBackup.path) && statSync(cleanBackup.path).size > 0 && !tmpRefCheck.optsRefsTmp && !tmpRefCheck.rtRefsTmp && !tmpRefCheck.cfgRefsTmp;
  const receipt = {
    schema: RECEIPT_SCHEMA,
    at: now.toISOString(),
    mode: "execute",
    projectVersion: PROJECT_VERSION,
    root,
    home,
    planFile,
    planSha256: actualSha,
    planAt: plan.at || "",
    deleteMode: "rename-then-rm-dirs",
    externalRefCheck: { hits: 0 },
    tmpRefCheck,
    leftoverDeleting: leftovers,
    cleanBackup: { path: cleanBackup.path, existing: cleanBackup.existing === true, bytes: cleanBackup.bytes, sha256: cleanBackup.sha256, version: cleanBackup.version || PROJECT_VERSION, included: cleanBackup.included || [], verified: cleanBackup.verified === true, entries: cleanBackup.entries || 0, hasTombstones: cleanBackup.hasTombstones === true },
    deleted: deleted.length,
    deletedFiles: deleted.reduce((n, x) => n + x.files, 0),
    freedBytes,
    skippedMissing: skipped.length,
    errors,
    remaining,
    whitelistOk,
    whitelistMissingRequired: missingRequired.map((x) => x.id),
    healthy,
    exemptPreserved,
    deletedItems: deleted,
    skipped,
  };
  const receiptFile = resolve(opts.receipt || join(root, "output", "cleanup-history-" + date + ".json"));
  mkdirSync(dirname(receiptFile), { recursive: true });
  writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  return { ok: healthy, mode: "execute", receipt: receiptFile, deleted: receipt.deleted, freedBytes, skippedMissing: receipt.skippedMissing, errors: errors.length, remaining: remaining.length, whitelistOk, healthy, cleanBackup: { path: cleanBackup.path, sha256: cleanBackup.sha256, existing: cleanBackup.existing === true } };
}

// ---------- CLI ----------
function parseArgs(argv) {
  const out = { flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out.flags[k] = next;
        i++;
      } else out.flags[k] = true;
    }
  }
  return out.flags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const f = parseArgs(process.argv.slice(2));
  const mode = f.mode === "execute" ? "execute" : "dryrun";
  const r = runCleanup({
    mode,
    confirm: f.confirm === true || f.confirm === "true" || f.confirm === "1",
    planFile: typeof f.plan === "string" ? f.plan : "",
    planSha256: typeof f["plan-sha256"] === "string" ? f["plan-sha256"] : "",
    out: typeof f.out === "string" ? f.out : undefined,
    receipt: typeof f.receipt === "string" ? f.receipt : undefined,
    root: typeof f.root === "string" ? f.root : undefined,
    home: typeof f.home === "string" ? f.home : undefined,
    tempDir: typeof f.temp === "string" ? f.temp : undefined,
  });
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  process.exit(r.ok ? 0 : 1);
}
