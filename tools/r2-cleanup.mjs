// Author: Ansel · Chen
// 1.6.0-fixed-r2 M3 T301：r2 时点真实库冻结/备份/审计分类（只读真实库；不删除任何记录）。
// 用法：node tools/r2-cleanup.mjs freeze [--root <dir>] [--home <dir>] [--run-date YYYYMMDD]
//       node tools/r2-cleanup.mjs classify [--root <dir>] [--run-date YYYYMMDD] [--archive-dir <dir>] [--out <file>]
//       node tools/r2-cleanup.mjs verify [--archive-dir <dir>]
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JournalStore } from "../engine/shard.mjs";
import { pollutionReason, hasCompleteSemantics } from "../engine/habits.mjs";
import { isHostInjectedText, hostInjectedReason } from "../engine/auto-capture-policy.mjs";
import { p0LowValueReason } from "../engine/priority-policy.mjs";
import { ensureCleanBackup, verifyCleanBackup, whitelistHit } from "./cleanup-history.mjs";

export const FREEZE_SCHEMA = "r2-cleanup-freeze/v1";
export const MANIFEST_SCHEMA = "r2-cleanup-freeze-manifest/v1";
export const CLASSIFY_SCHEMA = "r2-cleanup-classification/v1";
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..", "..", "..");
const ARCHIVE_PREFIX = "pre-1.6.0-fixed-r2-cleanup-";

export function localRunDate(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function normRunDate(v, now) {
  const s = String(v || "").trim();
  if (/^\d{8}$/.test(s)) return s;
  return localRunDate(now);
}

export function dateIsoFromRunDate(runDate) {
  const s = String(runDate || "");
  if (!/^\d{8}$/.test(s)) throw new Error("runDate 必须为 YYYYMMDD");
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

export function sha256File(file) {
  const h = createHash("sha256");
  const fd = openSync(file, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let n = 0;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

function toPosix(p) {
  return String(p).split(sep).join("/");
}

function listFiles(dir, base = dir, out = [], opts = {}) {
  if (!existsSync(dir)) return out;
  const excludeRel = typeof opts.excludeRel === "function" ? opts.excludeRel : null;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, ent.name);
    const rel = toPosix(relative(base, f));
    if (excludeRel && excludeRel(rel)) continue;
    let st = null;
    try { st = lstatSync(f); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) listFiles(f, base, out, opts);
    else if (st.isFile()) out.push({ abs: f, path: rel, size: st.size });
  }
  return out;
}

export function scanTreeWithHash(dir, opts = {}) {
  const list = listFiles(dir, dir, [], opts).sort((a, b) => a.path.localeCompare(b.path));
  const files = [];
  let totalBytes = 0;
  for (const it of list) {
    let sha256 = "";
    try { sha256 = sha256File(it.abs); } catch (e) { if (opts.skipVanished === true && e && e.code === "ENOENT") continue; throw e; }
    files.push({ path: it.path, size: it.size, sha256 });
    totalBytes += it.size;
  }
  const treeSha256 = createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { files, totalFiles: files.length, totalBytes, treeSha256 };
}

function fingerprintTree(dir) {
  const map = new Map();
  for (const it of listFiles(dir)) {
    const st = lstatSync(it.abs);
    map.set(it.path, { size: it.size, mtimeMs: Math.round(st.mtimeMs) });
  }
  return map;
}

function diffFingerprints(before, after) {
  const added = [];
  const removed = [];
  const modified = [];
  for (const [k, v] of after) {
    if (!before.has(k)) added.push(k);
    else {
      const b = before.get(k);
      if (b.size !== v.size || b.mtimeMs !== v.mtimeMs) modified.push(k);
    }
  }
  for (const k of before.keys()) if (!after.has(k)) removed.push(k);
  added.sort(); removed.sort(); modified.sort();
  return { added, removed, modified, changedCount: added.length + removed.length + modified.length };
}

export function verifyFreezeArchive(archiveDir) {
  const manifestPath = join(archiveDir, "freeze-manifest.json");
  if (!existsSync(manifestPath)) return { ok: false, code: "manifest-missing", mismatches: [] };
  let manifest = null;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); } catch (e) {
    return { ok: false, code: "manifest-unreadable", mismatches: [String((e && e.message) || e)] };
  }
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA) return { ok: false, code: "manifest-schema", mismatches: [] };
  const snapDir = join(archiveDir, String(manifest.snapshotRoot || "memory.shard"));
  const now = scanTreeWithHash(snapDir);
  const mismatches = [];
  if (now.totalFiles !== Number(manifest.totalFiles)) mismatches.push("totalFiles");
  if (now.totalBytes !== Number(manifest.totalBytes)) mismatches.push("totalBytes");
  if (now.treeSha256 !== manifest.treeSha256) mismatches.push("treeSha256");
  const listed = new Map((Array.isArray(manifest.files) ? manifest.files : []).map((x) => [x.path, x]));
  for (const f of now.files) {
    const old = listed.get(f.path);
    if (!old) mismatches.push("unlisted:" + f.path);
    else if (Number(old.size) !== f.size || old.sha256 !== f.sha256) mismatches.push("changed:" + f.path);
  }
  for (const k of listed.keys()) if (!now.files.some((f) => f.path === k)) mismatches.push("missing:" + k);
  return {
    ok: mismatches.length === 0,
    code: mismatches.length ? "verify-failed" : "ok",
    manifestSha256: sha256File(manifestPath),
    fileCount: now.totalFiles,
    totalBytes: now.totalBytes,
    treeSha256: now.treeSha256,
    mismatches: mismatches.slice(0, 20),
  };
}

function hostProcesses() {
  try {
    const ps = "Get-Process | Where-Object { $_.ProcessName -match '^(node|bun|opencode|workbuddy|electron|chrome|msedge|Code|powershell|pwsh)$' } | ForEach-Object { $s=''; try { $s=$_.StartTime.ToUniversalTime().ToString('o') } catch {}; [pscustomobject]@{ pid=$_.Id; name=$_.ProcessName; startedAt=$s } } | ConvertTo-Json -Compress";
    const raw = String(execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 15000, windowsHide: true }) || "").trim();
    if (!raw) return [];
    const j = JSON.parse(raw);
    return (Array.isArray(j) ? j : [j]).map((x) => ({ pid: Number(x.pid) || 0, name: String(x.name || ""), startedAt: String(x.startedAt || "") })).sort((a, b) => a.name.localeCompare(b.name) || a.pid - b.pid);
  } catch (e) {
    return [{ error: String((e && e.message) || e).slice(0, 160) }];
  }
}

export function freezeStore({ home = homedir(), root = DEFAULT_ROOT, runDate, now = new Date(), dataDir } = {}) {
  const rd = normRunDate(runDate, now);
  const h = resolve(home);
  const r = resolve(root);
  const am = resolve(dataDir || join(h, ".agent-memory"));
  const shardSrc = join(am, "memory.shard");
  if (!existsSync(shardSrc)) throw new Error("memory.shard 不存在：" + shardSrc);
  const archiveDir = join(r, "history", "archive", ARCHIVE_PREFIX + rd);
  if (existsSync(archiveDir)) throw new Error("冻结目录已存在（拒绝覆盖）：" + archiveDir);
  const archiveParent = dirname(archiveDir);
  mkdirSync(archiveParent, { recursive: true });
  const stage = archiveDir + ".tmp-" + process.pid;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const startedAt = new Date();
  const procsBefore = hostProcesses();
  const fpBefore = fingerprintTree(shardSrc);
  try {
    cpSync(shardSrc, join(stage, "memory.shard"), { recursive: true });
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
  const fpAfter = fingerprintTree(shardSrc);
  const finishedAt = new Date();
  const procsAfter = hostProcesses();
  const diff = diffFingerprints(fpBefore, fpAfter);
  const scanned = scanTreeWithHash(join(stage, "memory.shard"));
  const manifest = {
    schema: MANIFEST_SCHEMA,
    projectVersion: "1.6.0",
    runDate: rd,
    createdAt: startedAt.toISOString(),
    source: "~/.agent-memory/memory.shard（副本内为冻结快照；只读真实库）",
    snapshotRoot: "memory.shard",
    totalFiles: scanned.totalFiles,
    totalBytes: scanned.totalBytes,
    treeSha256: scanned.treeSha256,
    files: scanned.files,
  };
  writeFileSync(join(stage, "freeze-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const writerWindow = {
    schema: "r2-cleanup-writer-window/v1",
    runDate: rd,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    hostsStopped: false,
    stopPolicy: "默认不暂停/停止用户正在运行的宿主会话；仅记录写者窗口边界，窗口内可能新增旧格式量交 M8 T805 幂等迁移与残留复检收口",
    processesBefore: procsBefore,
    processesAfter: procsAfter,
    sourceDuringCopy: diff,
    sourceShardBefore: { files: fpBefore.size },
    sourceShardAfter: { files: fpAfter.size },
  };
  writeFileSync(join(stage, "writer-window.json"), JSON.stringify(writerWindow, null, 2) + "\n", "utf8");
  renameSync(stage, archiveDir);
  const verify = verifyFreezeArchive(archiveDir);
  if (!verify.ok) throw new Error("冻结清单校验失败：" + JSON.stringify(verify.mismatches.slice(0, 5)));
  const clean = ensureCleanBackup({ home: h, now: new Date(Date.UTC(Number(rd.slice(0, 4)), Number(rd.slice(4, 6)) - 1, Number(rd.slice(6, 8)), 12, 0, 0)) });
  if (!clean.ok) throw new Error("clean 备份失败：" + JSON.stringify(clean));
  const cleanVerify = verifyCleanBackup(clean.path);
  const ctx = { root: r, home: h, tempDir: tmpdir() };
  const receipt = {
    schema: FREEZE_SCHEMA,
    runDate: rd,
    createdAt: startedAt.toISOString(),
    dataDir: am,
    archiveDir,
    archiveRel: toPosix(relative(r, archiveDir)),
    manifest: { fileCount: verify.fileCount, totalBytes: verify.totalBytes, treeSha256: verify.treeSha256, manifestSha256: verify.manifestSha256, verified: verify.ok },
    cleanBackup: { path: clean.path, existing: clean.existing === true, bytes: clean.bytes, sha256: clean.sha256, verified: clean.verified === true && cleanVerify.ok, entries: cleanVerify.entries, hasShard: cleanVerify.hasShard, hasManifest: cleanVerify.hasManifest, hasTombstones: cleanVerify.hasTombstones },
    writerWindow: { startedAt: writerWindow.startedAt, finishedAt: writerWindow.finishedAt, durationMs: writerWindow.durationMs, hostsStopped: false, stopPolicy: writerWindow.stopPolicy, processCountBefore: procsBefore.length, processCountAfter: procsAfter.length, sourceDuringCopy: { added: diff.added.length, removed: diff.removed.length, modified: diff.modified.length, changedCount: diff.changedCount } },
    whitelist: { archiveHit: whitelistHit(archiveDir, ctx), cleanHit: whitelistHit(clean.path, ctx) },
    deletionsPerformed: 0,
    note: "T301 冻结/备份完成；不删除任何真实库记录。分类见 classify 输出。",
  };
  const outDir = join(r, "output");
  mkdirSync(outDir, { recursive: true });
  const receiptPath = join(outDir, "r2-cleanup-freeze-" + rd + ".json");
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  return { ...receipt, receiptPath, writerWindowFull: writerWindow };
}

const AUTO_TAGS = new Set(["auto-capture", "auto-conclusion", "distilled", "p2", "p3", "completed", "edit", "shell", "write"]);
const AUTO_SOURCES = new Set(["opencode", "workbuddy", "mcp", "cli", "sync-md", "loomy"]);

function autoFlagReasons(rec, tags) {
  const out = [];
  for (const t of tags) if (AUTO_TAGS.has(t)) out.push("tag:" + t);
  const src = String(rec.source || "").toLowerCase();
  if (AUTO_SOURCES.has(src)) out.push("source:" + src);
  if (String(rec.captureKind || "").trim()) out.push("captureKind:" + String(rec.captureKind).slice(0, 30));
  if (rec.ephemeral === true) out.push("ephemeral:true");
  return out;
}

export const CLASSIFY_RULES_VERSION = "r2-cleanup-rules/v2";
const LEGACY_TRUNC_RE = /…\[已截断\]|\.\.\.\[已截断\]/;

export function classifyRecord(rec) {
  const kind = String((rec && rec.kind) || "note");
  const text = String((rec && rec.text) || "");
  const title = String((rec && rec.title) || "");
  const tags = Array.isArray(rec && rec.tags) ? rec.tags.map((x) => String(x).toLowerCase()) : [];
  const pr = pollutionReason(text);
  const inj = isHostInjectedText(text) ? (hostInjectedReason ? hostInjectedReason(text) || "host-injected" : "host-injected") : "";
  const pollReason = [pr, inj ? "注入污染:" + inj : ""].filter(Boolean).join(";");
  if (kind === "tool") {
    if (LEGACY_TRUNC_RE.test(text)) return { action: "delete", category: "oldTruncatedTool", reason: "旧截断 tool：正文含旧格式 …/...[已截断] 标记" };
    if (pollReason) return { action: "delete", category: "pollutionAutoTool", reason: "tool 污染（自动流水）：" + pollReason };
    return { action: "keep", category: "modernToolLog", reason: "合规 A 层 tool-log（无旧截断标记/无污染）" };
  }
  if (pollReason) {
    const auto = autoFlagReasons(rec, tags);
    if (auto.length) return { action: "quarantine", category: "pollutionAuto", reason: "自动来源/标记污染命中者改为隔离复核（不直接删）：" + pollReason + "；" + auto.join("+") };
    return { action: "restore", category: "manualUnknownPollution", reason: "无自动标记且无来源 pollution：不直接删（恢复/复核）：" + pollReason };
  }
  const low = p0LowValueReason(text, title);
  const sem = hasCompleteSemantics(text, title);
  if (!sem || low) {
    const auto = autoFlagReasons(rec, tags);
    if (kind === "note" && auto.length) return { action: "quarantine", category: "garbageNoteAuto", reason: "无语义 note 且带自动来源/标记者改为隔离复核（不直接删）：" + auto.join("+") };
    return { action: "quarantine", category: "manualNoSemantics", reason: "无自动标记且无污染但无完整语义/低价值（隔离待审）" };
  }
  return { action: "keep", category: "cleanSemantic", reason: "语义完整且无污染" };
}

export function redactPreview(text, max = 160) {
  const raw = String(text || "");
  let out = "";
  for (const ch of raw) {
    const c = ch.charCodeAt(0);
    if (c >= 19968 && c <= 40959) out += ch;
    else if (c >= 12288 && c <= 12351) out += ch;
    else if (c >= 65280 && c <= 65519) out += ch;
    else if (ch === " " || ch === "\n" || ch === "\t") out += " ";
    else out += "*";
  }
  out = out.replace(/\*+/g, "*").replace(/\s+/g, " ").trim();
  if (out.length > max) out = out.slice(0, max) + "…";
  return out;
}

export async function classifySnapshot({ archiveDir, runDate, outFile, root = DEFAULT_ROOT } = {}) {
  const ad = resolve(archiveDir);
  const verify = verifyFreezeArchive(ad);
  if (!verify.ok) throw new Error("冻结清单校验失败，拒绝分类：" + JSON.stringify(verify.mismatches.slice(0, 5)));
  const manifest = JSON.parse(readFileSync(join(ad, "freeze-manifest.json"), "utf8"));
  const rd = normRunDate(runDate || manifest.runDate, new Date());
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-classify-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  mkdirSync(tmpRoot, { recursive: true });
  const work = join(tmpRoot, "memory.shard");
  let store = null;
  try {
    cpSync(join(ad, "memory.shard"), work, { recursive: true });
    store = new JournalStore(join(tmpRoot, "memory"));
    await store.ensureLoaded();
    const actions = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
    const categories = {};
    const byKind = {};
    const byKindAction = {};
    const pollutionReasons = {};
    const previewCandidates = [];
    const seenCats = {};
    let memKeys = 0, metaKeys = 0, disabledTotal = 0, keptDisabled = 0, truncToolPollutionOverlap = 0;
    for (const [k, rec] of store.map) {
      if (!k.startsWith("mem:")) { metaKeys++; continue; }
      if (!rec || typeof rec !== "object") continue;
      memKeys++;
      const kind = String(rec.kind || "note");
      const cls = classifyRecord(rec);
      actions[cls.action] = (actions[cls.action] || 0) + 1;
      categories[cls.category] = (categories[cls.category] || 0) + 1;
      byKind[kind] = (byKind[kind] || 0) + 1;
      byKindAction[kind] = byKindAction[kind] || { delete: 0, restore: 0, quarantine: 0, keep: 0 };
      byKindAction[kind][cls.action] = (byKindAction[kind][cls.action] || 0) + 1;
      const text = String(rec.text || "");
      const pr = pollutionReason(text);
      if (pr) pollutionReasons[pr] = (pollutionReasons[pr] || 0) + 1;
      const isTruncTool = kind === "tool" && text.includes("[已截断]");
      if (isTruncTool && (pr || isHostInjectedText(text))) truncToolPollutionOverlap++;
      if (rec.disabled === true) {
        disabledTotal++;
        if (cls.action === "keep") keptDisabled++;
      }
      if (cls.action === "restore" || cls.action === "quarantine") {
        const raw = text;
        previewCandidates.push({
          id: k,
          kind,
          action: cls.action,
          category: cls.category,
          source: rec.source === undefined || rec.source === "" ? "(none)" : String(rec.source),
          rawLength: raw.length,
          rawSha256: createHash("sha256").update(raw).digest("hex"),
          preview: redactPreview(raw, 160),
        });
      }
      seenCats[cls.category] = (seenCats[cls.category] || 0) + 1;
    }
    previewCandidates.sort((a, b) => cmpId(a.action + "|" + a.id, b.action + "|" + b.id));
    const actionSum = actions.delete + actions.restore + actions.quarantine + actions.keep;
    if (actionSum !== memKeys) throw new Error("分类计数与库存不一致：" + actionSum + "!=" + memKeys);
    const out = {
      schema: CLASSIFY_SCHEMA,
      rulesVersion: CLASSIFY_RULES_VERSION,
      runDate: rd,
      createdAt: new Date().toISOString(),
      archiveDir: ad,
      archiveManifest: { fileCount: verify.fileCount, totalBytes: verify.totalBytes, treeSha256: verify.treeSha256, manifestSha256: verify.manifestSha256 },
      store: { mapKeys: store.map.size, memKeys, metaKeys, disabledCount: disabledTotal, visibleNonDisabled: memKeys - disabledTotal },
      actions,
      categories,
      byKind,
      byKindAction,
      pollutionReasons,
      overlaps: { truncatedToolWithPollution: truncToolPollutionOverlap },
      keptDisabled,
      previewRedaction: "仅保留中文/全角/空白，其余字符折叠为 *；previewCandidates 仅存脱敏 preview + rawLength + rawSha256，不存非中文原文/完整原文",
      previewCount: previewCandidates.length,
      previewCandidates,
      rules: {
        delete: "旧截断 tool（正文含旧格式 …/...[已截断]）∪ tool 污染；非 tool 一律不直接删",
        restore: "无自动标记且无来源 pollution 命中：不直接删，恢复/复核并附脱敏预览",
        quarantine: "自动来源/标记污染非 tool、无语义自动 note、无自动标记且无污染无语义（含 user/fact）：隔离待审并附脱敏预览；不直接删",
        keep: "语义完整且无污染记录 + 合规现代 A 层 tool-log（含 disabled 记录计入保留）",
        autoTags: [...AUTO_TAGS],
        autoSources: [...AUTO_SOURCES],
        markers: { truncated: "[已截断]", pollutionFn: "habits.pollutionReason", semanticsFn: "habits.hasCompleteSemantics", hostInjectedFn: "auto-capture-policy.isHostInjectedText" },
      },
      verification: { sumEqualsMemKeys: actionSum === memKeys, actionSum, memKeys, manifestVerified: verify.ok },
      deletionsPerformed: 0,
    };
    const outPath = resolve(outFile || join(root, "output", "r2-cleanup-classification-" + rd + ".json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", "utf8");
    return { ...out, outPath };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

export const PLAN_SCHEMA = "r2-cleanup-plan/v2";
export const SANDBOX_SCHEMA = "r2-cleanup-sandbox/v2";
export const PLAN_RULES_VERSION = "r2-cleanup-rules/v2";

export function cmpId(a, b) {
  const x = String(a || "");
  const y = String(b || "");
  return x < y ? -1 : x > y ? 1 : 0;
}
export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x)).join(",") + "]";
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
}

function sha256Text(s) {
  return createHash("sha256").update(String(s)).digest("hex");
}

function recordHashes(rec) {
  const recordSha256 = sha256Text(canonicalJson(rec));
  const core = { ...rec };
  delete core.disabled;
  const coreSha256 = sha256Text(canonicalJson(core));
  return { recordSha256, coreSha256 };
}

function planDigestPayload(plan) {
  return {
    schema: plan.schema,
    rulesVersion: plan.rulesVersion,
    runDate: plan.runDate,
    archiveRel: plan.archiveRel,
    archiveTreeSha256: plan.archiveTreeSha256,
    archiveManifestSha256: plan.archiveManifestSha256,
    totalItems: plan.totalItems,
    changedItems: plan.changedItems,
    keepItems: plan.keepItems,
    actions: plan.actions,
    categories: plan.categories,
    bytesByAction: plan.bytesByAction,
    items: plan.items,
  };
}

function summarizePlanItems(items) {
  const actions = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
  const categories = {};
  const bytesByAction = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== "object") continue;
    if (Object.prototype.hasOwnProperty.call(actions, it.action)) {
      actions[it.action]++;
      bytesByAction[it.action] += Number(it.bytes) || 0;
    }
    if (typeof it.category === "string" && it.category) categories[it.category] = (categories[it.category] || 0) + 1;
  }
  return { actions, categories, bytesByAction };
}

function sameCounts(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i] || Number(a[ka[i]]) !== Number(b[kb[i]])) return false;
  return true;
}

function countMem(map) {
  let n = 0;
  for (const k of map.keys()) if (String(k).startsWith("mem:")) n++;
  return n;
}

async function loadStoreFromArchive(archiveDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  cpSync(join(archiveDir, "memory.shard"), join(targetDir, "memory.shard"), { recursive: true });
  const store = new JournalStore(join(targetDir, "memory"));
  await store.ensureLoaded();
  return store;
}

async function flushStore(store) {
  try { if (typeof store.repair === "function") await store.repair(); } catch {}
  try { if (typeof store.flush === "function") store.flush(); } catch {}
  try {
    if (typeof store.compact === "function") {
      const x = store.compact();
      if (x && typeof x.then === "function") await x;
    }
  } catch {}
}

export async function buildPlan({ archiveDir, runDate, outFile, root = DEFAULT_ROOT } = {}) {
  const ad = resolve(archiveDir || join(root, "history", "archive", ARCHIVE_PREFIX + normRunDate(runDate, new Date())));
  const verify = verifyFreezeArchive(ad);
  if (!verify.ok) throw new Error("冻结清单校验失败，拒绝生成计划：" + JSON.stringify(verify.mismatches.slice(0, 5)));
  const manifest = JSON.parse(readFileSync(join(ad, "freeze-manifest.json"), "utf8"));
  const rd = normRunDate(runDate || manifest.runDate, new Date());
  const archiveRel = toPosix(relative(resolve(root), ad));
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-plan-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  try {
    const store = await loadStoreFromArchive(ad, tmpRoot);
    const items = [];
    const actions = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
    const categories = {};
    const bytesByAction = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
    for (const [k, rec] of store.map) {
      if (!k.startsWith("mem:") || !rec || typeof rec !== "object") continue;
      const cls = classifyRecord(rec);
      const text = String(rec.text || "");
      const h = recordHashes(rec);
      const source = rec.source === undefined || rec.source === "" ? "(none)" : String(rec.source);
      const bytes = Buffer.byteLength(text, "utf8");
      items.push({
        id: k,
        action: cls.action,
        category: cls.category,
        kind: String(rec.kind || "note"),
        scope: String(rec.scope || ""),
        source,
        wasDisabled: rec.disabled === true,
        bytes,
        textSha256: sha256Text(text),
        recordSha256: h.recordSha256,
        coreSha256: h.coreSha256,
        summary: redactPreview(text, 80),
      });
      actions[cls.action]++;
      categories[cls.category] = (categories[cls.category] || 0) + 1;
      bytesByAction[cls.action] += bytes;
    }
    items.sort((a, b) => cmpId(a.id, b.id));
    const actionsSum = actions.delete + actions.restore + actions.quarantine + actions.keep;
    if (items.length !== actionsSum) throw new Error("计划项与动作计数不一致");
    const plan = {
      schema: PLAN_SCHEMA,
      rulesVersion: PLAN_RULES_VERSION,
      runDate: rd,
      createdAt: new Date().toISOString(),
      archiveRel,
      archiveDir: ad,
      archiveTreeSha256: verify.treeSha256,
      archiveManifestSha256: verify.manifestSha256,
      classificationRules: {
        delete: "仅 旧截断 tool（正文含旧格式 …/...[已截断]）∪ tool 污染（自动流水）；非 tool 不直接删",
        restore: "无自动标记且无来源 pollution 命中：恢复/保留（不删）",
        quarantine: "自动来源/标记污染非 tool、无语义自动 note、无自动标记且无污染无语义（含 user/fact）：disabled:true 隔离待审（不直接删）",
        keep: "语义完整且无污染 + 合规现代 A 层 tool-log",
      },
      actions,
      categories,
      bytesByAction,
      totalItems: items.length,
      changedItems: actions.delete + actions.restore + actions.quarantine,
      keepItems: actions.keep,
      checks: { noWildcard: true, idsUnique: true, actionsSumEqualsItems: actionsSum === items.length },
      planSha256Formula: "sha256(canonicalJson({schema,rulesVersion,runDate,archiveRel,archiveTreeSha256,archiveManifestSha256,totalItems,changedItems,keepItems,actions,categories,bytesByAction,items}))",
      planSha256: "",
      items,
    };
    plan.planSha256 = sha256Text(canonicalJson(planDigestPayload(plan)));
    const outPath = resolve(outFile || join(root, "output", "r2-cleanup-plan-" + rd + ".json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(plan, null, 2) + "\n", "utf8");
    return { ...plan, planFile: outPath };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

export function verifyPlanObject(plan) {
  const errors = [];
  if (!plan || typeof plan !== "object" || plan.schema !== PLAN_SCHEMA) errors.push("plan-schema");
  const items = plan && typeof plan === "object" && Array.isArray(plan.items) ? plan.items : [];
  const seen = new Set();
  const actions = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
  const categories = {};
  const bytesByAction = { delete: 0, restore: 0, quarantine: 0, keep: 0 };
  for (const it of items) {
    if (!it || typeof it !== "object") { errors.push("bad-item"); continue; }
    const id = String(it.id || "");
    if (!id.startsWith("mem:")) errors.push("bad-id:" + id.slice(0, 60));
    if (/[*?\[\]{}]/.test(id)) errors.push("wildcard-id:" + id);
    if (seen.has(id)) errors.push("duplicate-id:" + id);
    seen.add(id);
    if (!["delete", "restore", "quarantine", "keep"].includes(it.action)) errors.push("bad-action:" + id);
    else {
      actions[it.action]++;
      bytesByAction[it.action] += Number(it.bytes) || 0;
    }
    if (typeof it.category === "string" && it.category) categories[it.category] = (categories[it.category] || 0) + 1;
    if (!Number.isInteger(it.bytes) || it.bytes < 0) errors.push("bad-bytes:" + id);
    if (!/^[0-9a-f]{64}$/.test(String(it.recordSha256 || ""))) errors.push("bad-record-sha:" + id);
    if (!/^[0-9a-f]{64}$/.test(String(it.coreSha256 || ""))) errors.push("bad-core-sha:" + id);
  }
  const actionSum = actions.delete + actions.restore + actions.quarantine + actions.keep;
  if (actionSum !== items.length) errors.push("action-sum-mismatch");
  if (plan && typeof plan === "object") {
    if (!sameCounts(actions, plan.actions)) errors.push("actions-summary-mismatch");
    if (!sameCounts(categories, plan.categories)) errors.push("categories-summary-mismatch");
    if (!sameCounts(bytesByAction, plan.bytesByAction)) errors.push("bytes-summary-mismatch");
    if (Number(plan.totalItems) !== items.length) errors.push("totalItems-mismatch");
    if (Number(plan.changedItems) !== actions.delete + actions.restore + actions.quarantine) errors.push("changedItems-mismatch");
    if (Number(plan.keepItems) !== actions.keep) errors.push("keepItems-mismatch");
    const sorted = items.filter((x) => x && typeof x === "object" && typeof x.id === "string").map((x) => x.id);
    for (let i = 1; i < sorted.length; i++) if (cmpId(sorted[i - 1], sorted[i]) > 0) { errors.push("items-not-sorted"); break; }
  }
  let computed = "";
  if (plan && typeof plan === "object" && plan.schema === PLAN_SCHEMA) computed = sha256Text(canonicalJson(planDigestPayload(plan)));
  if (!plan || plan.planSha256 !== computed) errors.push("plan-sha256-mismatch");
  return { ok: errors.length === 0, errors: errors.slice(0, 20), planSha256: plan && plan.planSha256 || "", computedSha256: computed, items: items.length, actions, categories, bytesByAction };
}

export function verifyPlan(planFile) {
  let plan = null;
  try { plan = JSON.parse(readFileSync(planFile, "utf8")); } catch (e) { return { ok: false, errors: ["plan-unreadable:" + String((e && e.message) || e)], planSha256: "" }; }
  return verifyPlanObject(plan);
}

export function planAuthorizationSummary(planOrFile, { root = DEFAULT_ROOT } = {}) {
  let plan = null;
  try { plan = typeof planOrFile === "string" ? JSON.parse(readFileSync(planOrFile, "utf8")) : planOrFile; } catch (e) { return { ok: false, errors: ["plan-unreadable:" + String((e && e.message) || e)], planSha256: "", computedSha256: "" }; }
  const v = verifyPlanObject(plan);
  if (!v.ok) return { ok: false, errors: v.errors, planSha256: plan && plan.planSha256 || "", computedSha256: v.computedSha256 || "" };
  const s = summarizePlanItems(plan.items);
  const deleteItems = (plan.items || []).filter((it) => it && it.action === "delete");
  const deleteCategories = {};
  for (const it of deleteItems) deleteCategories[it.category] = (deleteCategories[it.category] || 0) + 1;
  let cleanBackup = null;
  try {
    const fr = JSON.parse(readFileSync(join(root, "output", "r2-cleanup-freeze-" + plan.runDate + ".json"), "utf8"));
    cleanBackup = fr && fr.cleanBackup ? { path: fr.cleanBackup.path, bytes: fr.cleanBackup.bytes, sha256: fr.cleanBackup.sha256, verified: fr.cleanBackup.verified, entries: fr.cleanBackup.entries, hasTombstones: fr.cleanBackup.hasTombstones } : null;
  } catch {}
  return {
    ok: true,
    schema: "r2-cleanup-auth-summary/v3",
    runDate: plan.runDate,
    rulesVersion: plan.rulesVersion,
    planSha256: plan.planSha256,
    archiveRel: plan.archiveRel,
    archiveTreeSha256: plan.archiveTreeSha256,
    archiveManifestSha256: plan.archiveManifestSha256,
    totalItems: s.actions.delete + s.actions.restore + s.actions.quarantine + s.actions.keep,
    actions: s.actions,
    categories: s.categories,
    bytesByAction: s.bytesByAction,
    deleteSummary: { count: deleteItems.length, bytes: s.bytesByAction.delete, categories: deleteCategories, sha256OfDeleteIds: sha256Text(canonicalJson(deleteItems.map((it) => it.id))) },
    cleanBackup,
    authorizationNote: "T303 真实执行前须先 verifyPlan（planSha256）通过，再对以上 planSha256/删除条数/字节/备份摘要取得用户当轮明确授权并留档；授权摘要由工具从 items 现算并自验计划哈希",
  };
}

export function verifyStoreAgainstPlan(store, plan, { allowIdempotent = false, limit = 20 } = {}) {
  const errors = [];
  const byId = new Map((plan.items || []).map((it) => [it.id, it]));
  let checked = 0;
  for (const it of plan.items || []) {
    const rec = store.map.get(it.id);
    if (it.action === "delete") {
      if (!rec) { if (!allowIdempotent) errors.push({ id: it.id, action: it.action, reason: "missing" }); continue; }
      const h = recordHashes(rec);
      if (h.recordSha256 !== it.recordSha256 || h.coreSha256 !== it.coreSha256) errors.push({ id: it.id, action: it.action, reason: "hash-mismatch" });
      checked++;
    } else if (it.action === "quarantine") {
      if (!rec) { errors.push({ id: it.id, action: it.action, reason: "missing" }); continue; }
      const h = recordHashes(rec);
      if (h.coreSha256 !== it.coreSha256) errors.push({ id: it.id, action: it.action, reason: "core-hash-mismatch" });
      if (rec.disabled === true) {
        if (!allowIdempotent && it.wasDisabled !== true) errors.push({ id: it.id, action: it.action, reason: "unexpected-disabled" });
      } else if (h.recordSha256 !== it.recordSha256) errors.push({ id: it.id, action: it.action, reason: "record-hash-mismatch" });
      checked++;
    } else if (it.action === "restore") {
      if (!rec) { errors.push({ id: it.id, action: it.action, reason: "missing" }); continue; }
      const h = recordHashes(rec);
      if (h.coreSha256 !== it.coreSha256) errors.push({ id: it.id, action: it.action, reason: "core-hash-mismatch" });
      if (rec.disabled === true) {
        if (!allowIdempotent && it.wasDisabled !== true) errors.push({ id: it.id, action: it.action, reason: "unexpected-disabled" });
      } else if (h.recordSha256 !== it.recordSha256) errors.push({ id: it.id, action: it.action, reason: "record-hash-mismatch" });
      checked++;
    } else if (it.action === "keep") {
      if (!rec) { errors.push({ id: it.id, action: it.action, reason: "missing" }); continue; }
      const h = recordHashes(rec);
      if (h.recordSha256 !== it.recordSha256) errors.push({ id: it.id, action: it.action, reason: "hash-mismatch" });
      checked++;
    }
  }
  let unplannedCount = 0;
  for (const k of store.map.keys()) if (String(k).startsWith("mem:") && !byId.has(k)) unplannedCount++;
  return { ok: errors.length === 0, errors: errors.slice(0, Math.max(0, limit)), errorCount: errors.length, checked, unplannedCount };
}

export async function applyPlanToStore(store, plan, { allowIdempotent = false, limit = 20 } = {}) {
  const planCheck = verifyPlanObject(plan);
  if (!planCheck.ok) {
    return { ok: false, code: "plan-sha-mismatch", errors: planCheck.errors, errorCount: planCheck.errors.length, unplannedCount: 0, checked: 0, deleted: 0, skippedMissing: 0, quarantined: 0, alreadyQuarantined: 0, restoredVerified: 0, restoredActivated: 0, restoreMissing: 0, quarantineMissing: 0, vectorsRemoved: 0, appliedChanges: 0 };
  }
  const guard = verifyStoreAgainstPlan(store, plan, { allowIdempotent, limit });
  if (!guard.ok) {
    return { ok: false, code: "plan-drift", errors: guard.errors, errorCount: guard.errorCount, unplannedCount: guard.unplannedCount, checked: guard.checked, deleted: 0, skippedMissing: 0, quarantined: 0, alreadyQuarantined: 0, restoredVerified: 0, restoredActivated: 0, restoreMissing: 0, quarantineMissing: 0, vectorsRemoved: 0, appliedChanges: 0 };
  }
  const res = { ok: true, code: "ok", deleted: 0, skippedMissing: 0, quarantined: 0, alreadyQuarantined: 0, restoredVerified: 0, restoredActivated: 0, restoreMissing: 0, quarantineMissing: 0, vectorsRemoved: 0, appliedChanges: 0, checked: guard.checked, unplannedCount: guard.unplannedCount, inTxCheck: false };
  await store.transaction((tx) => {
    const txGuard = verifyStoreAgainstPlan(store, plan, { allowIdempotent, limit });
    res.inTxCheck = txGuard.ok === true;
    if (!txGuard.ok) {
      res.ok = false;
      res.code = "plan-drift-in-tx";
      res.errors = txGuard.errors;
      res.errorCount = txGuard.errorCount;
      return;
    }
    for (const it of plan.items) {
      if (it.action === "delete") {
        if (store.map.has(it.id)) {
          tx.remove(it.id);
          const vecKey = "vec:" + it.id;
          const hasVec = typeof store.hasSync === "function" ? store.hasSync(vecKey) : !!(store.vec && typeof store.vec.has === "function" && store.vec.has(vecKey));
          if (hasVec) { tx.remove(vecKey); res.vectorsRemoved++; }
          res.deleted++;
        } else res.skippedMissing++;
      } else if (it.action === "quarantine") {
        const rec = store.map.get(it.id);
        if (!rec) { res.quarantineMissing++; continue; }
        if (rec.disabled === true) { res.alreadyQuarantined++; continue; }
        tx.set(it.id, { ...rec, disabled: true });
        res.quarantined++;
      } else if (it.action === "restore") {
        const rec = store.map.get(it.id);
        if (!rec) { res.restoreMissing++; continue; }
        res.restoredVerified++;
        if (rec.disabled === true) { tx.set(it.id, { ...rec, disabled: false }); res.restoredActivated++; }
      }
    }
  });
  if (!res.ok) return res;
  await flushStore(store);
  res.appliedChanges = res.deleted + res.quarantined + res.restoredActivated;
  return res;
}

export const INSTANT_BACKUP_SCHEMA = "r2-cleanup-instant-backup/v1";

export function readVectorStateFromShard(shardDir) {
  const file = join(resolve(String(shardDir || "")), "vectors", "vectors.jsonl");
  const keys = new Set();
  try {
    const raw = readFileSync(file, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec.k !== "string" || !rec.k.startsWith("vec:")) continue;
        if (rec.r === 1 || rec.v === undefined || rec.v === null) keys.delete(rec.k);
        else keys.add(rec.k);
      } catch {}
    }
  } catch {}
  const list = [...keys].sort(cmpId);
  return { count: list.length, keysSha256: sha256Text(canonicalJson(list)) };
}

function replaceShardDirFromBackup(workDir, backupShardDir) {
  const target = join(workDir, "memory.shard");
  const staging = join(workDir, "memory.shard.restore-staging-" + process.pid);
  const prev = join(workDir, "memory.shard.pre-rollback-" + process.pid);
  try { rmSync(staging, { recursive: true, force: true }); rmSync(prev, { recursive: true, force: true }); } catch {}
  cpSync(backupShardDir, staging, { recursive: true });
  let movedOld = false, activated = false;
  try {
    if (existsSync(target)) { renameSync(target, prev); movedOld = true; }
    renameSync(staging, target); activated = true;
    if (movedOld) rmSync(prev, { recursive: true, force: true });
    return { ok: true, mode: "staging-copy-then-rename" };
  } catch (e) {
    try { if (!activated && movedOld && !existsSync(target)) renameSync(prev, target); } catch {}
    try { rmSync(staging, { recursive: true, force: true }); } catch {}
    return { ok: false, mode: "staging-copy-then-rename", error: String((e && e.message) || e) };
  }
}

export function verifyBackupSnapshot(dir) {
  const manifestPath = join(dir, "backup-manifest.json");
  if (!existsSync(manifestPath)) return { ok: false, code: "manifest-missing", mismatches: [] };
  let manifest = null;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); } catch (e) { return { ok: false, code: "manifest-unreadable", mismatches: [String((e && e.message) || e)] }; }
  if (!manifest || manifest.schema !== INSTANT_BACKUP_SCHEMA) return { ok: false, code: "manifest-schema", mismatches: [] };
  const snapDir = join(dir, String(manifest.snapshotRoot || "memory.shard"));
  const now = scanTreeWithHash(snapDir);
  const mismatches = [];
  if (now.totalFiles !== Number(manifest.totalFiles)) mismatches.push("totalFiles");
  if (now.totalBytes !== Number(manifest.totalBytes)) mismatches.push("totalBytes");
  if (now.treeSha256 !== manifest.treeSha256) mismatches.push("treeSha256");
  const listed = new Map((Array.isArray(manifest.files) ? manifest.files : []).map((x) => [x.path, x]));
  for (const f of now.files) {
    const old = listed.get(f.path);
    if (!old) mismatches.push("unlisted:" + f.path);
    else if (Number(old.size) !== f.size || old.sha256 !== f.sha256) mismatches.push("changed:" + f.path);
  }
  for (const k of listed.keys()) if (!now.files.some((f) => f.path === k)) mismatches.push("missing:" + k);
  const vec = readVectorStateFromShard(snapDir);
  const mv = manifest.vectors && typeof manifest.vectors === "object" ? manifest.vectors : null;
  if (!mv) mismatches.push("vectors-manifest-missing");
  else {
    if (Number(mv.count) !== vec.count) mismatches.push("vectors-count");
    if (String(mv.keysSha256 || "") !== vec.keysSha256) mismatches.push("vectors-keys-sha256");
  }
  return { ok: mismatches.length === 0, code: mismatches.length ? "verify-failed" : "ok", manifestSha256: sha256File(manifestPath), fileCount: now.totalFiles, totalBytes: now.totalBytes, treeSha256: now.treeSha256, vectors: vec, mismatches: mismatches.slice(0, 20) };
}

export function createInstantBackup({ sourceDir, destDir, label = "pre-execute", now = new Date() } = {}) {
  const src = resolve(String(sourceDir || ""));
  const dest = resolve(String(destDir || ""));
  if (!existsSync(src)) throw new Error("即时备份源不存在：" + src);
  if (existsSync(dest)) throw new Error("即时备份目标已存在（拒绝覆盖）：" + dest);
  mkdirSync(dest, { recursive: true });
  cpSync(src, join(dest, "memory.shard"), { recursive: true, filter: (p) => { const rel = toPosix(relative(src, p)); return !(rel === "locks" || rel.startsWith("locks/")); } });
  const scanned = scanTreeWithHash(join(dest, "memory.shard"));
  const vectors = readVectorStateFromShard(join(dest, "memory.shard"));
  const manifest = {
    schema: INSTANT_BACKUP_SCHEMA,
    projectVersion: "1.6.0",
    kind: "instant",
    label: String(label || "pre-execute"),
    createdAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    snapshotRoot: "memory.shard",
    totalFiles: scanned.totalFiles,
    totalBytes: scanned.totalBytes,
    treeSha256: scanned.treeSha256,
    vectors,
    files: scanned.files,
    note: "写入静止后对当前真实 memory.shard 的即时完整备份（含向量/墓碑/wal）；T303 回滚以本备份为准，冻结归档仅二级兜底",
  };
  writeFileSync(join(dest, "backup-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const v = verifyBackupSnapshot(dest);
  if (!v.ok) throw new Error("即时备份校验失败：" + JSON.stringify(v.mismatches.slice(0, 5)));
  return { ok: true, dir: dest, manifestSha256: v.manifestSha256, fileCount: v.fileCount, totalBytes: v.totalBytes, treeSha256: v.treeSha256, vectors: v.vectors, verified: true };
}

function vectorState(store) {
  const vec = store && store.vec && typeof store.vec.keys === "function" ? store.vec : new Map();
  const keys = [...vec.keys()].sort();
  return { count: keys.length, keysSha256: sha256Text(canonicalJson(keys)) };
}

function realShardFingerprint(dataDir) {
  const shard = join(resolve(String(dataDir || "")), "memory.shard");
  if (!existsSync(shard)) return { exists: false, files: 0, totalBytes: 0, treeSha256: "" };
  const opts = { excludeRel: (rel) => rel === "locks" || rel.startsWith("locks/"), skipVanished: true };
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const s = scanTreeWithHash(shard, opts);
      return { exists: true, files: s.totalFiles, totalBytes: s.totalBytes, treeSha256: s.treeSha256 };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

export async function runSandbox({ planFile, archiveDir, outFile, root = DEFAULT_ROOT, realDataDir = join(homedir(), ".agent-memory") } = {}) {
  const vp = verifyPlan(planFile);
  if (!vp.ok) throw new Error("计划校验失败，拒绝沙盘：" + JSON.stringify(vp.errors.slice(0, 5)));
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const ad = resolve(archiveDir || plan.archiveDir || join(root, "history", "archive", ARCHIVE_PREFIX + plan.runDate));
  const av = verifyFreezeArchive(ad);
  if (!av.ok) throw new Error("冻结快照校验失败：" + JSON.stringify(av.mismatches.slice(0, 5)));
  if (av.manifestSha256 !== plan.archiveManifestSha256 || av.treeSha256 !== plan.archiveTreeSha256) throw new Error("计划与冻结快照 archive 哈希不一致");
  const realBefore = realShardFingerprint(realDataDir);
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-sandbox-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  mkdirSync(tmpRoot, { recursive: true });
  const workDir = join(tmpRoot, "work");
  try {
    const before = await loadStoreFromArchive(ad, workDir);
    const beforeCount = countMem(before.map);
    const precheck = { missing: 0, hashMismatch: 0, extra: 0, unplanned: 0 };
    const byId = new Map(plan.items.map((it) => [it.id, it]));
    for (const it of plan.items) {
      const rec = before.map.get(it.id);
      if (!rec || typeof rec !== "object") { precheck.missing++; continue; }
      const h = recordHashes(rec);
      if (h.recordSha256 !== it.recordSha256 || h.coreSha256 !== it.coreSha256) precheck.hashMismatch++;
    }
    for (const k of before.map.keys()) if (String(k).startsWith("mem:") && !byId.has(k)) precheck.unplanned++;
    if (precheck.missing || precheck.hashMismatch || precheck.unplanned || beforeCount !== plan.items.length) {
      throw new Error("沙盘预检不一致：" + JSON.stringify({ beforeCount, planItems: plan.items.length, precheck }));
    }
    const vecBeforeActual = vectorState(before);
    const instantBackup = createInstantBackup({ sourceDir: join(workDir, "memory.shard"), destDir: join(tmpRoot, "instant-backup-main"), label: "sandbox-pre-apply", now: new Date() });
    const backupVec = instantBackup.vectors;
    const vecBefore = backupVec;
    const firstRes = await applyPlanToStore(before, plan, { allowIdempotent: false });
    if (!firstRes.ok) throw new Error("沙盘首次应用被逐条哈希预检拒绝：" + JSON.stringify(firstRes.errors || []));
    const after = new JournalStore(join(workDir, "memory"));
    await after.ensureLoaded();
    const vecAfterApply = vectorState(after);
    const orphanVectorsRemoved = Math.max(0, (backupVec.count - vecAfterApply.count) - (firstRes.vectorsRemoved || 0));
    const expectedVectorKeysAfterApply = backupVec.count - (firstRes.vectorsRemoved || 0) - orphanVectorsRemoved;
    const afterCount = countMem(after.map);
    let afterDisabled = 0;
    const mismatches = { deleteStillPresent: 0, restoreMissing: 0, restoreMismatch: 0, quarantineMissing: 0, quarantineMismatch: 0, keepMissing: 0, keepMismatch: 0 };
    for (const [k, rec] of after.map) if (k.startsWith("mem:") && rec && rec.disabled === true) afterDisabled++;
    for (const it of plan.items) {
      const rec = after.map.get(it.id);
      if (it.action === "delete") { if (rec) mismatches.deleteStillPresent++; }
      else if (it.action === "restore") {
        if (!rec) mismatches.restoreMissing++;
        else {
          const h = recordHashes(rec);
          if (h.coreSha256 !== it.coreSha256 || rec.disabled === true) mismatches.restoreMismatch++;
        }
      } else if (it.action === "quarantine") {
        if (!rec) mismatches.quarantineMissing++;
        else {
          const h = recordHashes(rec);
          if (h.coreSha256 !== it.coreSha256 || rec.disabled !== true) mismatches.quarantineMismatch++;
        }
      } else if (it.action === "keep") {
        if (!rec) mismatches.keepMissing++;
        else {
          const h = recordHashes(rec);
          if (h.recordSha256 !== it.recordSha256) mismatches.keepMismatch++;
        }
      }
    }
    const deleteRemaining = plan.items.filter((it) => it.action === "delete" && after.map.has(it.id)).length;
    const secondRes = await applyPlanToStore(after, plan, { allowIdempotent: true });
    const after2 = new JournalStore(join(workDir, "memory"));
    await after2.ensureLoaded();
    const afterCount2 = countMem(after2.map);
    let afterDisabled2 = 0;
    for (const [k, rec] of after2.map) if (k.startsWith("mem:") && rec && rec.disabled === true) afterDisabled2++;
    const vecAfter2 = vectorState(after2);
    const idempotentChanges = secondRes.ok === true ? secondRes.appliedChanges : -1;
    const idempotentOk = secondRes.ok === true && idempotentChanges === 0 && secondRes.skippedMissing === plan.actions.delete && secondRes.alreadyQuarantined === plan.actions.quarantine && secondRes.restoredVerified === plan.actions.restore && afterCount2 === afterCount && afterDisabled2 === afterDisabled && vecAfter2.count === vecAfterApply.count && vecAfter2.keysSha256 === vecAfterApply.keysSha256;

    // 就地回滚：以执行前即时备份（含向量/墓碑/wal）通过暂存复制+重命名替换已应用的临时 workDir/memory.shard，重载并逐条比对记录哈希与向量键（期望值取自即时备份，不写死冻结数字）
    const replaceRes = replaceShardDirFromBackup(workDir, join(instantBackup.dir, "memory.shard"));
    const rb = new JournalStore(join(workDir, "memory"));
    await rb.ensureLoaded();
    const vecAfterRollback = vectorState(rb);
    const rbCount = countMem(rb.map);
    let rbMismatch = 0;
    for (const it of plan.items) {
      const rec = rb.map.get(it.id);
      if (!rec || typeof rec !== "object") { rbMismatch++; continue; }
      const h = recordHashes(rec);
      if (h.recordSha256 !== it.recordSha256 || h.coreSha256 !== it.coreSha256) rbMismatch++;
    }
    const unplannedAfterRollback = rbCount - plan.items.length;
    const vectorsRestored = vecAfterRollback.count === backupVec.count && vecAfterRollback.keysSha256 === backupVec.keysSha256;
    const rollbackOk = replaceRes.ok === true && rbCount === beforeCount && rbMismatch === 0 && vectorsRestored;

    // 漂移闸门夹具：冻结后修改一条 delete 记录，逐条哈希预检必须整体拒绝且零变更
    const target = plan.items.find((it) => it.action === "delete");
    let driftGuard = { skipped: !target, tamperedId: target ? target.id : "", rejected: false, code: "", errors: 0, errorSample: [], preserved: false, changedRecords: 0, ok: !target };
    if (target) {
      const rec = rb.map.get(target.id);
      if (rec) {
        await rb.transaction((tx) => { tx.set(target.id, { ...rec, text: String(rec.text || "") + " [drift-sandbox]" }); });
        await flushStore(rb);
        const drifted = new JournalStore(join(workDir, "memory"));
        await drifted.ensureLoaded();
        const beforeDriftCount = countMem(drifted.map);
        const dr = await applyPlanToStore(drifted, plan, { allowIdempotent: false });
        const afterDrift = new JournalStore(join(workDir, "memory"));
        await afterDrift.ensureLoaded();
        const afterDriftCount = countMem(afterDrift.map);
        const rejected = dr.ok === false && dr.code === "plan-drift";
        const preserved = afterDriftCount === beforeDriftCount && afterDrift.map.has(target.id);
        driftGuard = { skipped: false, tamperedId: target.id, rejected, code: dr.code, errors: dr.errorCount || (dr.errors ? dr.errors.length : 0), errorSample: (dr.errors || []).slice(0, 2), preserved, changedRecords: Math.abs(afterDriftCount - beforeDriftCount) + ((dr.deleted || 0) + (dr.quarantined || 0) + (dr.restoredActivated || 0)), ok: rejected && preserved && (dr.deleted || 0) === 0 && (dr.quarantined || 0) === 0 && (dr.restoredActivated || 0) === 0 };
      }
    }

    // 即时备份 + 窗口增量演练：模拟写入静止后即时备份包含冻结后窗口新增记录/向量；计划执行后从即时备份就地回滚，验证窗口增量与向量均未丢失（冻结归档无该增量）
    const drillDir = join(tmpRoot, "drill");
    const drillStore = await loadStoreFromArchive(ad, drillDir);
    const deltaId = "mem:window-delta-sandbox";
    await drillStore.transaction((tx) => {
      tx.set(deltaId, { id: deltaId, ts: Date.now(), scope: "project", projectID: "p_window", kind: "note", priority: 4, text: "窗口新增记录（沙盘演练）", tags: [] });
      tx.set("vec:" + deltaId, { v: [0.11, 0.22, 0.33] });
    });
    await flushStore(drillStore);
    const drillBefore = new JournalStore(join(drillDir, "memory"));
    await drillBefore.ensureLoaded();
    const drillVecBefore = vectorState(drillBefore);
    const drillMemBefore = countMem(drillBefore.map);
    const deltaRecBefore = drillBefore.map.get(deltaId);
    const deltaHashBefore = deltaRecBefore ? recordHashes(deltaRecBefore).recordSha256 : "";
    const drillBackup = createInstantBackup({ sourceDir: join(drillDir, "memory.shard"), destDir: join(tmpRoot, "instant-backup-drill"), label: "sandbox-window-delta", now: new Date() });
    const drillBackupVec = drillBackup.vectors;
    const drillBackupVectorsMatch = drillVecBefore.count === drillBackupVec.count && drillVecBefore.keysSha256 === drillBackupVec.keysSha256;
    const drillApply = await applyPlanToStore(drillBefore, plan, { allowIdempotent: false });
    const drillAfter = new JournalStore(join(drillDir, "memory"));
    await drillAfter.ensureLoaded();
    const drillMemAfter = countMem(drillAfter.map);
    const deltaAfterApply = drillAfter.map.get(deltaId);
    const drillVecAfter = vectorState(drillAfter);
    const drillOrphanVectors = Math.max(0, (drillBackupVec.count - drillVecAfter.count) - (drillApply.vectorsRemoved || 0));
    const drillExpectedVectorAfterApply = drillBackupVec.count - (drillApply.vectorsRemoved || 0) - drillOrphanVectors;
    const drillReplace = replaceShardDirFromBackup(drillDir, join(drillBackup.dir, "memory.shard"));
    const drillRb = new JournalStore(join(drillDir, "memory"));
    await drillRb.ensureLoaded();
    const drillMemRb = countMem(drillRb.map);
    const deltaRb = drillRb.map.get(deltaId);
    const drillVecRb = vectorState(drillRb);
    let drillPlanMismatch = 0;
    for (const it of plan.items) {
      const rec = drillRb.map.get(it.id);
      if (!rec || recordHashes(rec).recordSha256 !== it.recordSha256) drillPlanMismatch++;
    }
    const deltaPreserved = !!deltaRb && recordHashes(deltaRb).recordSha256 === deltaHashBefore && drillAfter.map.has(deltaId);
    const drillVectorsRestored = drillVecRb.count === drillBackupVec.count && drillVecRb.keysSha256 === drillBackupVec.keysSha256;
    const drillUnplannedAfterRollback = drillMemRb - plan.items.length;
    const instantBackupDrill = {
      deltaId,
      instantBackup: { fileCount: drillBackup.fileCount, totalBytes: drillBackup.totalBytes, treeSha256: drillBackup.treeSha256, verified: drillBackup.verified, vectors: drillBackupVec },
      before: { memCount: drillMemBefore, vectorKeys: drillBackupVec.count, vectorsKeysSha256: drillBackupVec.keysSha256, actualVectorKeys: drillVecBefore.count, backupVectorsMatchActual: drillBackupVectorsMatch },
      afterApply: { ok: drillApply.ok === true, memCount: drillMemAfter, expectedMemCount: drillBackup.fileCount ? drillMemBefore - plan.actions.delete : drillMemBefore - plan.actions.delete, vectorKeys: drillVecAfter.count, vectorsRemoved: drillApply.vectorsRemoved || 0, orphanVectorsRemoved: drillOrphanVectors, expectedVectorKeys: drillExpectedVectorAfterApply, deltaPresent: !!deltaAfterApply, unplannedCount: drillApply.unplannedCount || 0 },
      afterRollback: { memCount: drillMemRb, expectedMemCount: drillMemBefore, unplannedCount: drillUnplannedAfterRollback, planHashMismatch: drillPlanMismatch, vectorKeys: drillVecRb.count, expectedVectorKeys: drillBackupVec.count, vectorsKeysSha256: drillVecRb.keysSha256, expectedVectorsKeysSha256: drillBackupVec.keysSha256, deltaPresent: !!deltaRb, deltaHashMatch: deltaPreserved, replaceMode: drillReplace.mode, replaceOk: drillReplace.ok === true },
      vectorsRestored: drillVectorsRestored,
      note: "回滚以写入静止后的即时备份为准（含窗口增量与向量）；期望值全部取自即时备份清单 vectors 字段；冻结归档不含窗口增量仅作二级兜底",
      ok: drillApply.ok === true && drillMemAfter === drillMemBefore - plan.actions.delete && drillVecAfter.count === drillExpectedVectorAfterApply && !!deltaAfterApply && drillReplace.ok === true && drillMemRb === drillMemBefore && drillPlanMismatch === 0 && deltaPreserved && drillVectorsRestored && drillBackupVectorsMatch,
    };

    const mismatchTotal = Object.values(mismatches).reduce((a, b) => a + b, 0);
    const expectedAfterDisabled = plan.actions.quarantine + plan.items.filter((it) => it.action === "keep" && it.wasDisabled === true).length;
    const applyOk = firstRes.ok === true && firstRes.deleted === plan.actions.delete && firstRes.skippedMissing === 0 && firstRes.quarantined === plan.actions.quarantine && firstRes.alreadyQuarantined === 0 && firstRes.restoredVerified === plan.actions.restore && firstRes.restoredActivated === 0 && firstRes.restoreMissing === 0 && firstRes.quarantineMissing === 0 && mismatchTotal === 0 && afterCount === beforeCount - plan.actions.delete && afterDisabled === expectedAfterDisabled && vecAfterApply.count === expectedVectorKeysAfterApply;
    const ok = applyOk && idempotentOk && rollbackOk && driftGuard.ok === true && instantBackupDrill.ok === true && verifyFreezeArchive(ad).ok === true;
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    const cleaned = !existsSync(tmpRoot);
    const realAfter = realShardFingerprint(realDataDir);
    const realUnchanged = realBefore.exists === realAfter.exists && realBefore.files === realAfter.files && realBefore.totalBytes === realAfter.totalBytes && realBefore.treeSha256 === realAfter.treeSha256;
    const receipt = {
      schema: SANDBOX_SCHEMA,
      runDate: plan.runDate,
      createdAt: new Date().toISOString(),
      planFile: resolve(planFile),
      planSha256: plan.planSha256,
      rulesVersion: plan.rulesVersion,
      archiveRel: plan.archiveRel,
      archiveDir: ad,
      archiveManifestVerified: true,
      archiveHashMatchesPlan: true,
      precheck: { beforeCount, planItems: plan.items.length, ...precheck },
      instantBackup: { fileCount: instantBackup.fileCount, totalBytes: instantBackup.totalBytes, treeSha256: instantBackup.treeSha256, vectors: backupVec, verified: instantBackup.verified },
      apply: {
        deleted: firstRes.deleted,
        skippedMissing: firstRes.skippedMissing,
        quarantined: firstRes.quarantined,
        alreadyQuarantined: firstRes.alreadyQuarantined,
        restoredVerified: firstRes.restoredVerified,
        restoredActivated: firstRes.restoredActivated,
        restoreMissing: firstRes.restoreMissing,
        quarantineMissing: firstRes.quarantineMissing,
        vectorsRemoved: firstRes.vectorsRemoved || 0,
        orphanVectorsRemoved,
        vectorKeysBefore: backupVec.count,
        actualVectorKeysBefore: vecBeforeActual.count,
        vectorKeysAfterApply: vecAfterApply.count,
        expectedVectorKeysAfterApply,
        backupMemCount: beforeCount,
        afterCount,
        expectedAfterCount: beforeCount - plan.actions.delete,
        afterDisabled,
        expectedAfterDisabled,
        deleteRemaining,
        mismatches,
      },
      idempotent: { secondApply: secondRes, appliedChanges: idempotentChanges, afterCount: afterCount2, afterDisabled: afterDisabled2, vectorKeys: vecAfter2.count, ok: idempotentOk },
      rollback: { source: "instant backup (pre-apply full memory.shard with vectors/tombstones/wal)", mode: "in-place-replace-from-instant-backup", replaceMode: replaceRes.mode, replaceOk: replaceRes.ok === true, backupMemCount: beforeCount, restoredCount: rbCount, expectedCount: beforeCount, unplannedAfterRollback, hashMismatch: rbMismatch, expectedVectorKeys: backupVec.count, vectorKeysAfterRollback: vecAfterRollback.count, expectedVectorsKeysSha256: backupVec.keysSha256, vectorsKeysAfterRollbackSha256: vecAfterRollback.keysSha256, vectorsRestored, ok: rollbackOk },
      driftGuard,
      instantBackupDrill,
      realLibraryCheck: { path: "~/.agent-memory/memory.shard", before: realBefore, after: realAfter, unchanged: realUnchanged, note: "只读前后比对真实库文件树哈希；沙盘仅对冻结归档临时副本读写" },
      realLibraryTouched: !realUnchanged,
      deletionsPerformedOnReal: realUnchanged ? 0 : null,
      tempCleaned: cleaned,
      ok: ok && cleaned && realUnchanged && verifyFreezeArchive(ad).ok === true,
    };
    const outPath = resolve(outFile || join(root, "output", "r2-cleanup-sandbox-" + plan.runDate + ".json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
    return { ...receipt, sandboxFile: outPath };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
export function readVectorKeysFromShard(shardDir) {
  const file = join(resolve(String(shardDir || "")), "vectors", "vectors.jsonl");
  const keys = new Set();
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec.k !== "string" || !rec.k.startsWith("vec:")) continue;
        if (rec.r === 1 || rec.v === undefined || rec.v === null) keys.delete(rec.k);
        else keys.add(rec.k);
      } catch {}
    }
  } catch {}
  return keys;
}

export function readAuthorizationFile(authFile, plan, authSummary, { now = new Date(), maxAuthAgeMs = 72 * 3600 * 1000 } = {}) {
  const file = resolve(String(authFile || ""));
  if (!existsSync(file)) return { ok: false, code: "AUTH_REQUIRED", errors: ["授权文件不存在：" + file] };
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (e) { return { ok: false, code: "AUTH_INVALID", errors: ["授权文件不可读：" + String((e && e.message) || e)] }; }
  const m = text.match(/```json\s*([\s\S]*?)```/);
  if (!m) return { ok: false, code: "AUTH_INVALID", errors: ["授权文件缺少结构化 json 块"] };
  let a = null;
  try { a = JSON.parse(m[1]); } catch (e) { return { ok: false, code: "AUTH_INVALID", errors: ["授权 JSON 解析失败：" + String((e && e.message) || e)] }; }
  const errors = [];
  if (!a || a.schema !== "r2-cleanup-authorization/v1") errors.push("schema");
  if (!a || !a.userQuote || !String(a.userQuote).trim()) errors.push("userQuote");
  const authTime = a && a.authorizedAt ? Date.parse(String(a.authorizedAt)) : NaN;
  if (!a || !a.authorizedAt || Number.isNaN(authTime)) errors.push("authorizedAt");
  else {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
    const planTime = plan && plan.createdAt ? Date.parse(String(plan.createdAt)) : NaN;
    if (!Number.isNaN(planTime) && authTime < planTime) errors.push("authorizedAt-before-plan");
    if (!Number.isNaN(nowMs)) {
      if (authTime > nowMs + 5 * 60 * 1000) errors.push("authorizedAt-in-future");
      if (Number(maxAuthAgeMs) > 0 && nowMs - authTime > Number(maxAuthAgeMs)) errors.push("authorization-expired");
    }
  }
  if (!a || !a.planSha256 || a.planSha256 !== plan.planSha256) errors.push("planSha256");
  const ds = (a && a.deleteSummary) || {};
  if (Number(ds.count) !== authSummary.deleteSummary.count) errors.push("deleteSummary.count");
  if (Number(ds.bytes) !== authSummary.deleteSummary.bytes) errors.push("deleteSummary.bytes");
  if (String(ds.sha256OfDeleteIds || "") !== authSummary.deleteSummary.sha256OfDeleteIds) errors.push("deleteSummary.sha256OfDeleteIds");
  const scope = a && Array.isArray(a.scope) ? a.scope : [];
  for (const s of ["delete", "restore", "quarantine", "write-quiescence", "instant-backup", "rollback"]) if (!scope.includes(s)) errors.push("scope:" + s);
  if (!a || a.writeQuiescenceAuthorized !== true) errors.push("writeQuiescenceAuthorized");
  if (!a || a.instantBackupAuthorized !== true) errors.push("instantBackupAuthorized");
  if (!a || a.rollbackFromInstantBackupAuthorized !== true) errors.push("rollbackFromInstantBackupAuthorized");
  if (!a || !a.oldVersionRuleDecision) errors.push("oldVersionRuleDecision");
  if (errors.length) return { ok: false, code: "AUTH_INVALID", errors };
  return { ok: true, authorization: a, file };
}

function verifyAppliedStore(store, plan, { backupMemCount, unplannedBefore, backupVecKeys, expectedRemainingSet, deleteVecKeysExpected, applyRes }) {
  const memCount = countMem(store.map);
  let disabledCount = 0;
  for (const [k, rec] of store.map) if (k.startsWith("mem:") && rec && rec.disabled === true) disabledCount++;
  const mismatches = { deleteStillPresent: 0, restoreMissing: 0, restoreMismatch: 0, quarantineMissing: 0, quarantineMismatch: 0, keepMissing: 0, keepMismatch: 0, unplannedMissing: 0, unplannedMismatch: 0 };
  for (const it of plan.items) {
    const rec = store.map.get(it.id);
    if (it.action === "delete") { if (rec) mismatches.deleteStillPresent++; }
    else if (it.action === "restore") {
      if (!rec) mismatches.restoreMissing++;
      else {
        const h = recordHashes(rec);
        if (h.coreSha256 !== it.coreSha256 || rec.disabled === true) mismatches.restoreMismatch++;
      }
    } else if (it.action === "quarantine") {
      if (!rec) mismatches.quarantineMissing++;
      else {
        const h = recordHashes(rec);
        if (h.coreSha256 !== it.coreSha256 || rec.disabled !== true) mismatches.quarantineMismatch++;
      }
    } else if (it.action === "keep") {
      if (!rec) mismatches.keepMissing++;
      else if (recordHashes(rec).recordSha256 !== it.recordSha256) mismatches.keepMismatch++;
    }
  }
  for (const u of unplannedBefore) {
    const rec = store.map.get(u.id);
    if (!rec) mismatches.unplannedMissing++;
    else if (recordHashes(rec).recordSha256 !== u.recordSha256) mismatches.unplannedMismatch++;
  }
  const expectedDisabled = plan.actions.quarantine + plan.items.filter((it) => it.action === "keep" && it.wasDisabled === true).length;
  const actualVec = new Set(store.vec && typeof store.vec.keys === "function" ? store.vec.keys() : []);
  const expected = new Set(expectedRemainingSet || []);
  const actualSorted = [...actualVec].sort(cmpId);
  const extraKeys = actualSorted.filter((k) => !expected.has(k));
  const missingExpected = [...expected].sort(cmpId).filter((k) => !actualVec.has(k));
  const orphanRemovedKeys = missingExpected.filter((k) => !store.map.has(k.slice(4)));
  const missingButRecordExists = missingExpected.filter((k) => store.map.has(k.slice(4)));
  const orphanKeysHaveNoRecord = missingButRecordExists.length === 0;
  const expectedAfterOrphan = expected.size - orphanRemovedKeys.length;
  const vectorsRemovedMatches = (applyRes.vectorsRemoved || 0) === (deleteVecKeysExpected ? deleteVecKeysExpected.length : 0);
  const vectorOk = extraKeys.length === 0 && orphanKeysHaveNoRecord && actualVec.size === expectedAfterOrphan && vectorsRemovedMatches;
  const mismatchTotal = Object.values(mismatches).reduce((a, b) => a + b, 0);
  const countsOk = memCount === backupMemCount - plan.actions.delete && disabledCount === expectedDisabled;
  return {
    ok: mismatchTotal === 0 && countsOk && vectorOk,
    memCount,
    expectedMemCount: backupMemCount - plan.actions.delete,
    disabledCount,
    expectedDisabled,
    unplannedCount: unplannedBefore.length,
    mismatches,
    vectors: {
      backupVectorKeys: backupVecKeys ? backupVecKeys.size : null,
      deleteVectorKeys: deleteVecKeysExpected ? deleteVecKeysExpected.length : null,
      expectedRemainingVectorKeys: expected.size,
      actualVectorKeys: actualVec.size,
      extraKeys: extraKeys.slice(0, 100),
      orphanRemovedCount: orphanRemovedKeys.length,
      orphanRemovedKeys: orphanRemovedKeys.slice(0, 100),
      missingButRecordExists: missingButRecordExists.slice(0, 100),
      orphanKeysHaveNoRecord,
      expectedAfterOrphanCleanup: expectedAfterOrphan,
      vectorsRemovedMatches,
      ok: vectorOk,
    },
  };
}

export async function runInstalledEngineCompat({ planFile, root = DEFAULT_ROOT, realDataDir = join(homedir(), ".agent-memory"), installedEnginePath = "", installedPackageJson = "", outFile } = {}) {
  const installedAbs = resolve(installedEnginePath || join(homedir(), ".config", "opencode", "plugins", "agent-local-memory", "engine", "shard.mjs"));
  const installedPkg = resolve(installedPackageJson || join(dirname(installedAbs), "..", "package.json"));
  const vp = verifyPlan(planFile);
  if (!vp.ok) throw new Error("计划校验失败，拒绝兼容性验证：" + JSON.stringify(vp.errors.slice(0, 5)));
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const realAbs = resolve(String(realDataDir || ""));
  const realShard = join(realAbs, "memory.shard");
  if (!existsSync(realShard)) throw new Error("真实库 memory.shard 不存在：" + realShard);
  if (!existsSync(installedAbs)) throw new Error("已安装引擎不存在：" + installedAbs);
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-compat-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  mkdirSync(tmpRoot, { recursive: true });
  try {
    const realBefore = realShardFingerprint(realAbs);
    const workDir = join(tmpRoot, "work");
    mkdirSync(workDir, { recursive: true });
    cpSync(realShard, join(workDir, "memory.shard"), { recursive: true });
    const realAfterCopy = realShardFingerprint(realAbs);
    const realReadOnly = realBefore.exists === true && realBefore.files === realAfterCopy.files && realBefore.totalBytes === realAfterCopy.totalBytes && realBefore.treeSha256 === realAfterCopy.treeSha256;
    const devStore = new JournalStore(join(workDir, "memory"));
    await devStore.ensureLoaded();
    const guard = verifyStoreAgainstPlan(devStore, plan, { allowIdempotent: false });
    const planIds = new Set(plan.items.map((it) => it.id));
    const unplannedBefore = [];
    for (const [k, rec] of devStore.map) if (k.startsWith("mem:") && !planIds.has(k)) unplannedBefore.push({ id: k, recordSha256: recordHashes(rec).recordSha256 });
    const backupMemCount = countMem(devStore.map);
    const backupVecKeys = readVectorKeysFromShard(join(workDir, "memory.shard"));
    const deleteVecKeysExpected = plan.items.filter((it) => it.action === "delete" && backupVecKeys.has("vec:" + it.id)).map((it) => "vec:" + it.id);
    const expectedRemainingSet = new Set(backupVecKeys);
    for (const k of deleteVecKeysExpected) expectedRemainingSet.delete(k);
    let applyRes = null;
    try {
      applyRes = await applyPlanToStore(devStore, plan, { allowIdempotent: false });
    } catch (e) {
      applyRes = { ok: false, code: "apply-threw", error: String((e && e.message) || e), deleted: 0, quarantined: 0, restoredVerified: 0, vectorsRemoved: 0, appliedChanges: 0 };
    }
    const devAfterTree = scanTreeWithHash(join(workDir, "memory.shard"));
    const compatDir = join(tmpRoot, "installed-open");
    mkdirSync(compatDir, { recursive: true });
    cpSync(join(workDir, "memory.shard"), join(compatDir, "memory.shard"), { recursive: true });
    const fpBeforeInstalled = scanTreeWithHash(join(compatDir, "memory.shard"));
    const mod = await import(pathToFileURL(installedAbs).href);
    const InstalledStore = mod.JournalStore;
    if (typeof InstalledStore !== "function") throw new Error("已安装引擎未导出 JournalStore：" + installedAbs);
    const installedStore = new InstalledStore(join(compatDir, "memory"));
    await installedStore.ensureLoaded();
    const applyCtx = { backupMemCount, unplannedBefore, backupVecKeys, expectedRemainingSet, deleteVecKeysExpected, applyRes };
    const installedCheck = verifyAppliedStore(installedStore, plan, applyCtx);
    const installedVec = vectorState(installedStore);
    const fpAfterInstalled = scanTreeWithHash(join(compatDir, "memory.shard"));
    const installedOpenReadOnly = fpBeforeInstalled.treeSha256 === fpAfterInstalled.treeSha256 && fpBeforeInstalled.totalFiles === fpAfterInstalled.totalFiles && fpBeforeInstalled.totalBytes === fpAfterInstalled.totalBytes;
    const installedAgain = new InstalledStore(join(compatDir, "memory"));
    await installedAgain.ensureLoaded();
    const installedCheckReload = verifyAppliedStore(installedAgain, plan, applyCtx);
    const installedVecReload = vectorState(installedAgain);
    let installedVersion = "";
    try { installedVersion = JSON.parse(readFileSync(installedPkg, "utf8")).version || ""; } catch {}
    const devEngineSha = sha256File(fileURLToPath(new URL("../engine/shard.mjs", import.meta.url)));
    const installedEngineSha = sha256File(installedAbs);
    const out = {
      schema: "r2-cleanup-installed-compat/v1",
      runDate: plan.runDate,
      createdAt: new Date().toISOString(),
      planFile: resolve(planFile),
      planSha256: plan.planSha256,
      rulesVersion: plan.rulesVersion,
      realDataDir: realAbs,
      realLibraryFingerprintBefore: realBefore,
      realLibraryFingerprintAfterCopy: realAfterCopy,
      realLibraryReadOnlyUnchanged: realReadOnly,
      installedEngine: { path: installedAbs, version: installedVersion, sha256: installedEngineSha, devEngineSha256: devEngineSha, sameAsDevEngine: installedEngineSha === devEngineSha },
      devPrecheck: { ok: guard.ok, checked: guard.checked, errorCount: guard.errorCount, unplannedCount: unplannedBefore.length, backupMemCount, backupVectorKeys: backupVecKeys.size },
      devApply: { ok: applyRes.ok === true, code: applyRes.code || "ok", deleted: applyRes.deleted, quarantined: applyRes.quarantined, restoredVerified: applyRes.restoredVerified, vectorsRemoved: applyRes.vectorsRemoved || 0, appliedChanges: applyRes.appliedChanges, inTxCheck: applyRes.inTxCheck === true },
      devAfterTree: { files: devAfterTree.totalFiles, bytes: devAfterTree.totalBytes, treeSha256: devAfterTree.treeSha256 },
      installedOpen: { check: installedCheck, vectors: installedVec, fingerprintBefore: { files: fpBeforeInstalled.totalFiles, bytes: fpBeforeInstalled.totalBytes, treeSha256: fpBeforeInstalled.treeSha256 }, fingerprintAfter: { files: fpAfterInstalled.totalFiles, bytes: fpAfterInstalled.totalBytes, treeSha256: fpAfterInstalled.treeSha256 }, openReadOnlyUnchanged: installedOpenReadOnly },
      installedReload: { check: installedCheckReload, vectors: installedVecReload },
      ok: guard.ok === true && applyRes.ok === true && installedCheck.ok === true && installedCheckReload.ok === true && installedOpenReadOnly === true && realReadOnly === true,
      note: "只读原始复制真实库 memory.shard 到临时目录→开发版引擎应用精确计划→复制清理后分片→已安装版本引擎（.config/opencode/plugins/agent-local-memory/engine/shard.mjs）打开并复验记录数/disabled/逐条哈希/未计划记录/向量；打开前后副本指纹一致证明旧宿主引擎打开不改写；全程不打开、不写真实库",
    };
    const outPath = resolve(outFile || join(root, "output", "r2-cleanup-compat-" + plan.runDate + ".json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", "utf8");
    return { ...out, compatFile: outPath };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

export async function runPostcheck({ planFile, root = DEFAULT_ROOT, realDataDir = join(homedir(), ".agent-memory"), backupDir = "", outFile } = {}) {
  const vp = verifyPlan(planFile);
  if (!vp.ok) throw new Error("计划校验失败，拒绝执行后复检：" + JSON.stringify(vp.errors.slice(0, 5)));
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const realAbs = resolve(String(realDataDir || ""));
  const realShard = join(realAbs, "memory.shard");
  if (!existsSync(realShard)) throw new Error("真实库 memory.shard 不存在：" + realShard);
  let backupAbs = backupDir ? resolve(String(backupDir)) : "";
  let backupAutoSelected = false;
  if (!backupAbs) {
    const archRoot = join(resolve(root), "history", "archive");
    try {
      const names = readdirSync(archRoot).filter((n) => n.startsWith(ARCHIVE_PREFIX + plan.runDate + "-instant-")).sort();
      if (names.length) { backupAbs = join(archRoot, names[names.length - 1]); backupAutoSelected = true; }
    } catch {}
  }
  let backup = null;
  if (backupAbs && existsSync(backupAbs)) {
    const v = verifyBackupSnapshot(backupAbs);
    backup = { dir: backupAbs, autoSelected: backupAutoSelected, ok: v.ok === true, code: v.code, mismatches: v.mismatches, fileCount: v.fileCount, totalBytes: v.totalBytes, treeSha256: v.treeSha256, vectors: v.vectors, manifestSha256: v.manifestSha256 };
  }
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-postcheck-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  mkdirSync(tmpRoot, { recursive: true });
  try {
    const fpBefore = realShardFingerprint(realAbs);
    cpSync(realShard, join(tmpRoot, "memory.shard"), { recursive: true });
    const fpAfterCopy = realShardFingerprint(realAbs);
    const readOnlyUnchanged = fpBefore.exists === true && fpBefore.treeSha256 === fpAfterCopy.treeSha256 && fpBefore.files === fpAfterCopy.files && fpBefore.totalBytes === fpAfterCopy.totalBytes;
    const store = new JournalStore(join(tmpRoot, "memory"));
    await store.ensureLoaded();
    const planIds = new Set(plan.items.map((it) => it.id));
    const counts = { deletePresent: 0, restoreMissing: 0, restoreMismatch: 0, quarantineMissing: 0, quarantineMismatch: 0, keepMissing: 0, keepMismatch: 0 };
    for (const it of plan.items) {
      const rec = store.map.get(it.id);
      if (it.action === "delete") { if (rec) counts.deletePresent++; }
      else if (it.action === "restore") {
        if (!rec) counts.restoreMissing++;
        else { const h = recordHashes(rec); if (h.coreSha256 !== it.coreSha256 || rec.disabled === true) counts.restoreMismatch++; }
      } else if (it.action === "quarantine") {
        if (!rec) counts.quarantineMissing++;
        else { const h = recordHashes(rec); if (h.coreSha256 !== it.coreSha256 || rec.disabled !== true) counts.quarantineMismatch++; }
      } else if (it.action === "keep") {
        if (!rec) counts.keepMissing++;
        else if (recordHashes(rec).recordSha256 !== it.recordSha256) counts.keepMismatch++;
      }
    }
    let memCount = 0, disabledCount = 0;
    const unplanned = [];
    for (const [k, rec] of store.map) {
      if (!k.startsWith("mem:")) continue;
      memCount++;
      if (rec && rec.disabled === true) disabledCount++;
      if (!planIds.has(k)) unplanned.push({ id: k, kind: String((rec && rec.kind) || "note"), disabled: rec && rec.disabled === true, recordSha256: recordHashes(rec).recordSha256 });
    }
    const actualVecKeys = new Set(store.vec && typeof store.vec.keys === "function" ? store.vec.keys() : []);
    let vectorCheck = null;
    if (backup && backup.ok) {
      const backupVecKeys = readVectorKeysFromShard(join(backup.dir, "memory.shard"));
      const deleteVecKeys = plan.items.filter((it) => it.action === "delete" && backupVecKeys.has("vec:" + it.id)).map((it) => "vec:" + it.id);
      const expectedRemaining = new Set(backupVecKeys);
      for (const k of deleteVecKeys) expectedRemaining.delete(k);
      const unplannedVecKeys = new Set(unplanned.map((u) => "vec:" + u.id));
      const extraKeys = [...actualVecKeys].filter((k) => !expectedRemaining.has(k) && !unplannedVecKeys.has(k)).sort(cmpId);
      const missingExpected = [...expectedRemaining].filter((k) => !actualVecKeys.has(k)).sort(cmpId);
      const orphanMissing = missingExpected.filter((k) => !store.map.has(k.slice(4)));
      const missingButRecordExists = missingExpected.filter((k) => store.map.has(k.slice(4)));
      vectorCheck = {
        backupVectorKeys: backupVecKeys.size,
        deleteVectorKeys: deleteVecKeys.length,
        expectedRemaining: expectedRemaining.size,
        actual: actualVecKeys.size,
        extraKeys: extraKeys.slice(0, 100),
        missingExpected: missingExpected.slice(0, 100),
        orphanMissing: orphanMissing.slice(0, 100),
        missingButRecordExists: missingButRecordExists.slice(0, 100),
        unplannedVectorKeysPresent: [...unplannedVecKeys].filter((k) => actualVecKeys.has(k)).length,
        ok: extraKeys.length === 0 && missingButRecordExists.length === 0,
      };
    }
    const expectedMemCount = plan.totalItems - plan.actions.delete + unplanned.length;
    const expectedDisabled = plan.actions.quarantine + plan.items.filter((it) => it.action === "keep" && it.wasDisabled === true).length + unplanned.filter((u) => u.disabled === true).length;
    const mismatchTotal = Object.values(counts).reduce((a, b) => a + b, 0);
    const ok = mismatchTotal === 0 && memCount === expectedMemCount && disabledCount === expectedDisabled && (vectorCheck ? vectorCheck.ok === true : true) && readOnlyUnchanged === true;
    const dataDirEntries = readdirSync(realAbs).filter((n) => n.startsWith("memory.shard")).sort();
    const out = {
      schema: "r2-cleanup-postcheck/v1",
      runDate: plan.runDate,
      createdAt: new Date().toISOString(),
      planFile: resolve(planFile),
      planSha256: plan.planSha256,
      rulesVersion: plan.rulesVersion,
      realDataDir: realAbs,
      realLibraryFingerprintBefore: fpBefore,
      realLibraryFingerprintAfterCopy: fpAfterCopy,
      realLibraryReadOnlyUnchanged: readOnlyUnchanged,
      realDataDirShardEntries: dataDirEntries,
      backup,
      counts,
      memCount,
      expectedMemCount,
      disabledCount,
      expectedDisabled,
      unplannedCount: unplanned.length,
      unplanned: unplanned.slice(0, 50),
      vectors: vectorCheck,
      ok,
      note: "独立执行后复检：只读原始复制真实库 memory.shard 到临时目录后由引擎加载核对（不打开真实库）；窗口增量记录（unplanned）保留并逐条记录哈希；向量按备份键集−删除键集核对，孤儿向量仅当对应记录不存在时允许",
    };
    const outPath = resolve(outFile || join(root, "output", "r2-cleanup-postcheck-" + plan.runDate + ".json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", "utf8");
    return { ...out, postcheckFile: outPath };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

export async function runPrecheck({ planFile, root = DEFAULT_ROOT, realDataDir = join(homedir(), ".agent-memory"), outFile } = {}) {
  const vp = verifyPlan(planFile);
  if (!vp.ok) throw new Error("计划校验失败，拒绝预检：" + JSON.stringify(vp.errors.slice(0, 5)));
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const realAbs = resolve(String(realDataDir || ""));
  const shard = join(realAbs, "memory.shard");
  if (!existsSync(shard)) throw new Error("真实库 memory.shard 不存在：" + shard);
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-precheck-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  mkdirSync(tmpRoot, { recursive: true });
  try {
    const before = realShardFingerprint(realAbs);
    cpSync(shard, join(tmpRoot, "memory.shard"), { recursive: true });
    const afterCopy = realShardFingerprint(realAbs);
    const store = new JournalStore(join(tmpRoot, "memory"));
    const tOpen = Date.now();
    await store.ensureLoaded();
    const openMs = Date.now() - tOpen;
    const guard = verifyStoreAgainstPlan(store, plan, { allowIdempotent: false });
    const planIds = new Set(plan.items.map((it) => it.id));
    const unplanned = [];
    for (const [k, rec] of store.map) if (k.startsWith("mem:") && !planIds.has(k)) unplanned.push({ id: k, kind: String(rec.kind || "note"), recordSha256: recordHashes(rec).recordSha256 });
    const vec = vectorState(store);
    let disabledCount = 0;
    for (const [k, rec] of store.map) if (k.startsWith("mem:") && rec && rec.disabled === true) disabledCount++;
    const unchanged = before.exists === afterCopy.exists && before.files === afterCopy.files && before.totalBytes === afterCopy.totalBytes && before.treeSha256 === afterCopy.treeSha256;
    const out = {
      schema: "r2-cleanup-precheck/v1",
      runDate: plan.runDate,
      createdAt: new Date().toISOString(),
      planSha256: plan.planSha256,
      realDataDir: realAbs,
      realLibraryFingerprintBefore: before,
      realLibraryFingerprintAfterCopy: afterCopy,
      realLibraryReadOnlyUnchanged: unchanged,
      copyOpenMs: openMs,
      store: { memCount: countMem(store.map), disabledCount, vectorKeys: vec.count, vectorsKeysSha256: vec.keysSha256 },
      check: { ok: guard.ok, checked: guard.checked, errorCount: guard.errorCount, errors: guard.errors, unplannedCount: unplanned.length, unplanned },
      ok: guard.ok === true && unchanged === true,
      note: "只读复制真实库 memory.shard 到临时目录后由引擎加载；不打开真实库、不写真实库；实际 T303 执行前需写入静止并重跑",
    };
    const outPath = resolve(outFile || join(root, "output", "r2-cleanup-precheck-" + plan.runDate + ".json"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n", "utf8");
    return { ...out, precheckFile: outPath };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

function atomicSwapShardIntoLive(realDataDir, newShardDir, tag) {
  const realAbs = resolve(String(realDataDir || ""));
  const target = join(realAbs, "memory.shard");
  const suffix = String(tag || "t303") + "-" + process.pid + "-" + Math.random().toString(36).slice(2, 6);
  const staging = join(realAbs, "memory.shard.staging-" + suffix);
  const oldLive = join(realAbs, "memory.shard.pre-" + suffix);
  try { rmSync(staging, { recursive: true, force: true }); rmSync(oldLive, { recursive: true, force: true }); } catch {}
  cpSync(newShardDir, staging, { recursive: true });
  let movedOld = false, activated = false;
  try {
    if (existsSync(oldLive)) throw new Error("old-live-exists");
    renameSync(target, oldLive);
    movedOld = true;
    renameSync(staging, target);
    activated = true;
    return { ok: true, activated: true, movedOld, oldLiveDir: oldLive, stagingDir: staging };
  } catch (e) {
    if (!activated && movedOld && !existsSync(target)) { try { renameSync(oldLive, target); } catch {} }
    try { rmSync(staging, { recursive: true, force: true }); } catch {}
    return { ok: false, activated, movedOld, oldLiveDir: oldLive, error: String((e && e.message) || e) };
  }
}

export async function runExecute({ planFile, root = DEFAULT_ROOT, realDataDir = join(homedir(), ".agent-memory"), authorizationFile = join(root, "docs", "reviews", "1.6.0-fixed-r2", "m3-delete-authorization.md"), outFile, quiescenceMs = 2000, minFreeBytes = 3 * 1024 * 1024 * 1024, maxAuthAgeMs = 72 * 3600 * 1000, testFailAfterSwap = false, testThrowAfterSwap = false, testMutateAfterBackup = null, testMutateDuringQuiescence = null, runDate: runDateArg = "" } = {}) {
  const startedAt = new Date();
  let baseRunDate = normRunDate(runDateArg || "", startedAt);
  try { const p = JSON.parse(readFileSync(planFile, "utf8")); if (p && p.runDate) baseRunDate = normRunDate(p.runDate, startedAt); } catch {}
  const outPath = resolve(outFile || join(root, "output", "r2-cleanup-execute-" + baseRunDate + ".json"));
  const writeReceipt = (receipt) => {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
    return outPath;
  };
  const finishBlock = (code, extra = {}) => {
    const receipt = { schema: "r2-cleanup-execute/v1", runDate: baseRunDate, createdAt: new Date().toISOString(), ok: false, code, planSha256: "", realLibraryWritten: false, ...extra };
    receipt.receiptFile = writeReceipt(receipt);
    return receipt;
  };
  const vp = verifyPlan(planFile);
  if (!vp.ok) return finishBlock("PLAN_INVALID", { errors: vp.errors });
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const authSummary = planAuthorizationSummary(plan, { root });
  if (!authSummary.ok) return finishBlock("PLAN_INVALID", { planSha256: plan.planSha256, errors: authSummary.errors });
  const auth = readAuthorizationFile(authorizationFile, plan, authSummary, { now: startedAt, maxAuthAgeMs });
  if (!auth.ok) return finishBlock(auth.code, { planSha256: plan.planSha256, errors: auth.errors });
  const realAbs = resolve(String(realDataDir || ""));
  const realShard = join(realAbs, "memory.shard");
  if (!existsSync(realShard)) return finishBlock("REAL_SHARD_MISSING", { planSha256: plan.planSha256 });
  let diskFreeBytes = null;
  try { const st = statfsSync(realAbs); diskFreeBytes = Number(st.bavail) * Number(st.bsize); } catch {}
  if (diskFreeBytes !== null && diskFreeBytes < minFreeBytes) return finishBlock("DISK_SPACE_INSUFFICIENT", { planSha256: plan.planSha256, diskFreeBytes, minFreeBytes });
  const fp1 = realShardFingerprint(realAbs);
  const realBefore = fp1;
  if (typeof testMutateDuringQuiescence === "function") setTimeout(() => { try { testMutateDuringQuiescence(); } catch {} }, Math.max(1, Math.floor(quiescenceMs / 2)));
  await new Promise((r) => setTimeout(r, quiescenceMs));
  const fp2 = realShardFingerprint(realAbs);
  const quiescent = fp1.exists && fp2.exists && fp1.files === fp2.files && fp1.totalBytes === fp2.totalBytes && fp1.treeSha256 === fp2.treeSha256;
  if (!quiescent) return finishBlock("NOT_QUIESCENT", { planSha256: plan.planSha256, quiescence: { intervalMs: quiescenceMs, before: fp1, after: fp2, stable: false } });
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const backupDir = join(resolve(root), "history", "archive", ARCHIVE_PREFIX + plan.runDate + "-instant-" + ts);
  const wlCtx = { root: resolve(root), home: homedir(), tempDir: tmpdir() };
  const wl = whitelistHit(backupDir, wlCtx);
  if (wl !== "r2-freeze-backup") return finishBlock("BACKUP_NOT_WHITELISTED", { planSha256: plan.planSha256, backupDir, whitelistHit: wl });
  let instantBackup = null;
  try {
    instantBackup = createInstantBackup({ sourceDir: realShard, destDir: backupDir, label: "t303-pre-execute", now: new Date() });
  } catch (e) {
    let cleaned = false;
    try { rmSync(backupDir, { recursive: true, force: true }); cleaned = !existsSync(backupDir); } catch {}
    return finishBlock("BACKUP_CREATE_FAILED", { planSha256: plan.planSha256, backupDir, error: String((e && e.message) || e), backupDirCleaned: cleaned });
  }
  if (!instantBackup || instantBackup.verified !== true) return finishBlock("BACKUP_VERIFY_FAILED", { planSha256: plan.planSha256, backupDir, instantBackup });
  if (typeof testMutateAfterBackup === "function") { try { testMutateAfterBackup({ realShard, backupDir }); } catch {} }
  const tmpParent = join(homedir(), ".agent-memory", "tmp", "opencode");
  mkdirSync(tmpParent, { recursive: true });
  const tmpRoot = join(tmpParent, "tmp-m3-execute-" + process.pid + "-" + Math.random().toString(36).slice(2, 7));
  mkdirSync(tmpRoot, { recursive: true });
  const cleanupBackupIfUntouched = (receipt) => {
    try {
      const fpNow = realShardFingerprint(realAbs);
      const untouched = fpNow.exists === true && fpNow.treeSha256 === instantBackup.treeSha256 && fpNow.files === instantBackup.fileCount && fpNow.totalBytes === instantBackup.totalBytes;
      receipt.realLibraryUntouched = untouched;
      if (untouched) {
        let cleaned = false, err = "";
        try { rmSync(backupDir, { recursive: true, force: true }); cleaned = !existsSync(backupDir); } catch (e) { err = String((e && e.message) || e); }
        receipt.instantBackupCleaned = cleaned;
        if (!cleaned) receipt.instantBackupCleanupError = err || "backup-dir-still-exists";
      } else {
        receipt.instantBackupCleaned = false;
        receipt.instantBackupCleanupNote = "真实库指纹与即时备份不一致，保留即时备份";
      }
    } catch (e) {
      receipt.instantBackupCleaned = false;
      receipt.instantBackupCleanupError = String((e && e.message) || e);
    }
    return receipt;
  };
  const mkReceipt = (code, extra = {}) => ({ schema: "r2-cleanup-execute/v1", runDate: plan.runDate, createdAt: new Date().toISOString(), planFile: resolve(planFile), planSha256: plan.planSha256, rulesVersion: plan.rulesVersion, ok: false, code, realLibraryWritten: false, backupDir, instantBackup, ...extra });
  const failZeroWrite = (code, extra = {}) => {
    const receipt = mkReceipt(code, { realLibraryWritten: false, ...extra });
    cleanupBackupIfUntouched(receipt);
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    receipt.tempCleaned = !existsSync(tmpRoot);
    receipt.receiptFile = writeReceipt(receipt);
    return receipt;
  };
  try {
    const workDir = join(tmpRoot, "work");
    const workStore = await loadStoreFromArchive(backupDir, workDir);
    const storeVec = vectorState(workStore);
    const backupVecMatch = storeVec.count === instantBackup.vectors.count && storeVec.keysSha256 === instantBackup.vectors.keysSha256;
    if (!backupVecMatch) return failZeroWrite("BACKUP_VECTOR_MISMATCH", { storeVec });
    const guard = verifyStoreAgainstPlan(workStore, plan, { allowIdempotent: false });
    const planIds = new Set(plan.items.map((it) => it.id));
    const unplannedBefore = [];
    for (const [k, rec] of workStore.map) if (k.startsWith("mem:") && !planIds.has(k)) unplannedBefore.push({ id: k, recordSha256: recordHashes(rec).recordSha256 });
    const backupMemCount = countMem(workStore.map);
    if (!guard.ok) return failZeroWrite("PLAN_DRIFT", { errors: guard.errors, errorCount: guard.errorCount, unplannedCount: guard.unplannedCount, checked: guard.checked, backupMemCount });
    const backupVecKeys = readVectorKeysFromShard(join(backupDir, "memory.shard"));
    const deleteVecKeysExpected = plan.items.filter((it) => it.action === "delete" && backupVecKeys.has("vec:" + it.id)).map((it) => "vec:" + it.id);
    const expectedRemainingSet = new Set(backupVecKeys);
    for (const k of deleteVecKeysExpected) expectedRemainingSet.delete(k);
    const applyRes = await applyPlanToStore(workStore, plan, { allowIdempotent: false });
    if (!applyRes.ok) return failZeroWrite(applyRes.code || "APPLY_FAILED", { errors: applyRes.errors, applyRes });
    const afterWork = new JournalStore(join(workDir, "memory"));
    await afterWork.ensureLoaded();
    const applyCtx = { backupMemCount, unplannedBefore, backupVecKeys, expectedRemainingSet, deleteVecKeysExpected, applyRes };
    const workCheck = verifyAppliedStore(afterWork, plan, applyCtx);
    if (!workCheck.ok) return failZeroWrite("WORK_COPY_VERIFY_FAILED", { workCheck, applyRes });
    const livePreSwap = realShardFingerprint(realAbs);
    if (livePreSwap.treeSha256 !== instantBackup.treeSha256 || livePreSwap.files !== instantBackup.fileCount || livePreSwap.totalBytes !== instantBackup.totalBytes) return failZeroWrite("LIVE_CHANGED_DURING_EXECUTION", { livePreSwap });
    const workTree = scanTreeWithHash(join(workDir, "memory.shard"));
    const swap = atomicSwapShardIntoLive(realAbs, join(workDir, "memory.shard"), "t303");
    if (!swap.ok || swap.activated !== true) return failZeroWrite("LIVE_SWAP_FAILED", { swap });
    const baseReceipt = {
      schema: "r2-cleanup-execute/v1",
      runDate: plan.runDate,
      createdAt: new Date().toISOString(),
      planFile: resolve(planFile),
      planSha256: plan.planSha256,
      rulesVersion: plan.rulesVersion,
      authorization: { file: auth.file, userQuote: auth.authorization.userQuote, authorizedAt: auth.authorization.authorizedAt, oldVersionRuleDecision: auth.authorization.oldVersionRuleDecision, scope: auth.authorization.scope },
      quiescence: { intervalMs: quiescenceMs, before: fp1, after: fp2, stable: true },
      diskFreeBytes,
      precheck: { backupMemCount, planItems: plan.items.length, checked: guard.checked, unplannedCount: unplannedBefore.length, unplanned: unplannedBefore.slice(0, 20) },
      instantBackup: { dir: backupDir, manifestSha256: instantBackup.manifestSha256, fileCount: instantBackup.fileCount, totalBytes: instantBackup.totalBytes, treeSha256: instantBackup.treeSha256, vectors: instantBackup.vectors, verified: instantBackup.verified },
      storeVecBefore: storeVec,
      backupVectorMatchesStore: backupVecMatch,
      apply: { deleted: applyRes.deleted, quarantined: applyRes.quarantined, restoredVerified: applyRes.restoredVerified, vectorsRemoved: applyRes.vectorsRemoved || 0, appliedChanges: applyRes.appliedChanges, unplannedCount: applyRes.unplannedCount || 0, inTxCheck: applyRes.inTxCheck === true },
      workVerify: workCheck,
      liveBefore: realBefore,
      livePreSwap,
      swap: { activated: swap.activated, oldLiveDir: swap.oldLiveDir },
      realLibraryWritten: true,
    };
    const rollbackAndReport = (code, extra = {}) => {
      const rb = replaceShardDirFromBackup(realAbs, join(backupDir, "memory.shard"));
      const rbFp = realShardFingerprint(realAbs);
      const rbOk = rb.ok === true && rbFp.exists === true && rbFp.treeSha256 === instantBackup.treeSha256 && rbFp.files === instantBackup.fileCount && rbFp.totalBytes === instantBackup.totalBytes;
      const oldDirAfterRollback = { path: swap.oldLiveDir, attempted: false, ok: false, error: "", note: "" };
      if (rbOk) {
        try { oldDirAfterRollback.attempted = true; rmSync(swap.oldLiveDir, { recursive: true, force: true }); oldDirAfterRollback.ok = !existsSync(swap.oldLiveDir); } catch (e) { oldDirAfterRollback.error = String((e && e.message) || e); }
      } else {
        oldDirAfterRollback.note = "回滚未确认成功，保留旧目录与即时备份";
      }
      const receipt = { ...baseReceipt, ...extra, ok: false, code: rbOk ? code : "ROLLBACK_FAILED", rolledBack: rbOk, rollback: { from: backupDir, mode: rb.mode, ok: rb.ok, error: rb.error || "", fingerprintAfter: rbFp, matchesInstantBackup: rbOk }, oldLiveDirAfterRollback: oldDirAfterRollback, tempCleaned: false };
      try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
      receipt.tempCleaned = !existsSync(tmpRoot);
      receipt.receiptFile = writeReceipt(receipt);
      return receipt;
    };
    try {
      const liveAfter = realShardFingerprint(realAbs);
      const verifyDir = join(tmpRoot, "postverify");
      cpSync(realShard, join(verifyDir, "memory.shard"), { recursive: true });
      const postStore = new JournalStore(join(verifyDir, "memory"));
      await postStore.ensureLoaded();
      const postCheck = verifyAppliedStore(postStore, plan, applyCtx);
      const liveTreeMatchesWork = liveAfter.treeSha256 === workTree.treeSha256 && liveAfter.files === workTree.totalFiles && liveAfter.totalBytes === workTree.totalBytes;
      if (testThrowAfterSwap === true) throw new Error("injected-post-swap-exception");
      const postOk = postCheck.ok === true && liveTreeMatchesWork === true && testFailAfterSwap !== true;
      if (!postOk) return rollbackAndReport("POST_VERIFY_FAILED_ROLLED_BACK", { liveAfter, postVerify: postCheck, liveTreeMatchesWork });
      const oldCleanup = { attempted: true, ok: false, error: "" };
      try { rmSync(swap.oldLiveDir, { recursive: true, force: true }); oldCleanup.ok = !existsSync(swap.oldLiveDir); } catch (e) { oldCleanup.error = String((e && e.message) || e); }
      try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
      const receipt = {
        ...baseReceipt,
        liveAfter,
        liveTreeMatchesWork,
        postVerify: postCheck,
        ok: true,
        code: "OK",
        oldLiveCleanup: oldCleanup,
        oldLiveCleanupSeparated: true,
        tempCleaned: !existsSync(tmpRoot),
        deletionsPerformedOnReal: applyRes.deleted,
        quarantineAppliedOnReal: applyRes.quarantined,
        restoreVerifiedOnReal: applyRes.restoredVerified,
      };
      receipt.receiptFile = writeReceipt(receipt);
      return receipt;
    } catch (e) {
      return rollbackAndReport("POST_SWAP_EXCEPTION_ROLLED_BACK", { postSwapException: String((e && e.stack) || e) });
    }
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
function argVal(args, name, def = "") {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0] || "";
  const root = resolve(argVal(args, "--root", DEFAULT_ROOT));
  const home = resolve(argVal(args, "--home", homedir()));
  const now = new Date();
  const runDate = normRunDate(argVal(args, "--run-date", ""), now);
  if (mode === "freeze") {
    const r = freezeStore({ home, root, runDate, now });
    console.log(JSON.stringify({ ok: true, mode, runDate, archiveRel: r.archiveRel, manifest: r.manifest, cleanBackup: r.cleanBackup, writerWindow: r.writerWindow, whitelist: r.whitelist, receiptPath: r.receiptPath }, null, 2));
    return;
  }
  if (mode === "classify") {
    const archiveDir = resolve(argVal(args, "--archive-dir", join(root, "history", "archive", ARCHIVE_PREFIX + runDate)));
    const outFile = argVal(args, "--out", "");
    const r = await classifySnapshot({ archiveDir, runDate, outFile, root });
    console.log(JSON.stringify({ ok: true, mode, rulesVersion: r.rulesVersion, runDate, outPath: r.outPath, store: r.store, actions: r.actions, categories: r.categories, pollutionReasons: r.pollutionReasons, overlaps: r.overlaps, previewCount: r.previewCount, verification: r.verification }, null, 2));
    return;
  }
  if (mode === "verify") {
    const archiveDir = resolve(argVal(args, "--archive-dir", join(root, "history", "archive", ARCHIVE_PREFIX + runDate)));
    const v = verifyFreezeArchive(archiveDir);
    console.log(JSON.stringify(v, null, 2));
    if (!v.ok) process.exitCode = 1;
    return;
  }
  if (mode === "plan") {
    const archiveDir = resolve(argVal(args, "--archive-dir", join(root, "history", "archive", ARCHIVE_PREFIX + runDate)));
    const outFile = argVal(args, "--out", "");
    const p = await buildPlan({ archiveDir, runDate, outFile, root });
    console.log(JSON.stringify({ ok: true, mode, runDate: p.runDate, planFile: p.planFile, planSha256: p.planSha256, totalItems: p.totalItems, changedItems: p.changedItems, keepItems: p.keepItems, actions: p.actions, categories: p.categories, bytesByAction: p.bytesByAction, archiveRel: p.archiveRel, archiveTreeSha256: p.archiveTreeSha256, archiveManifestSha256: p.archiveManifestSha256, checks: p.checks }, null, 2));
    return;
  }
  if (mode === "verify-plan") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const v = verifyPlan(planFile);
    console.log(JSON.stringify(v, null, 2));
    if (!v.ok) process.exitCode = 1;
    return;
  }
  if (mode === "auth-summary") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const v = verifyPlan(planFile);
    if (!v.ok) { console.log(JSON.stringify({ ok: false, errors: v.errors }, null, 2)); process.exitCode = 1; return; }
    const s = planAuthorizationSummary(JSON.parse(readFileSync(planFile, "utf8")), { root });
    console.log(JSON.stringify(s, null, 2));
    if (!s.ok) process.exitCode = 1;
    return;
  }
  if (mode === "sandbox") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const archiveDir = argVal(args, "--archive-dir", "");
    const outFile = argVal(args, "--out", "");
    const realDataDir = argVal(args, "--real-data-dir", join(home, ".agent-memory"));
    const r = await runSandbox({ planFile, archiveDir: archiveDir || undefined, outFile: outFile || undefined, root, realDataDir });
    console.log(JSON.stringify({ ok: r.ok, mode, runDate: r.runDate, planSha256: r.planSha256, sandboxFile: r.sandboxFile, precheck: r.precheck, apply: r.apply, idempotent: r.idempotent, rollback: r.rollback, driftGuard: r.driftGuard, realLibraryCheck: r.realLibraryCheck, realLibraryTouched: r.realLibraryTouched, deletionsPerformedOnReal: r.deletionsPerformedOnReal, tempCleaned: r.tempCleaned }, null, 2));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (mode === "precheck") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const realDataDir = argVal(args, "--real-data-dir", join(home, ".agent-memory"));
    const outFile = argVal(args, "--out", "");
    const r = await runPrecheck({ planFile, root, realDataDir, outFile: outFile || undefined });
    console.log(JSON.stringify({ ok: r.ok, mode, runDate: r.runDate, planSha256: r.planSha256, precheckFile: r.precheckFile, realLibraryFingerprintBefore: r.realLibraryFingerprintBefore, realLibraryFingerprintAfterCopy: r.realLibraryFingerprintAfterCopy, realLibraryReadOnlyUnchanged: r.realLibraryReadOnlyUnchanged, store: r.store, check: r.check }, null, 2));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (mode === "execute") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const realDataDir = argVal(args, "--real-data-dir", join(home, ".agent-memory"));
    const authFile = resolve(argVal(args, "--authorization", join(root, "docs", "reviews", "1.6.0-fixed-r2", "m3-delete-authorization.md")));
    const outFile = argVal(args, "--out", "");
    const qms = Math.max(100, Number(argVal(args, "--quiescence-ms", "2000")) || 2000);
    const r = await runExecute({ planFile, root, realDataDir, authorizationFile: authFile, outFile: outFile || undefined, quiescenceMs: qms });
    const summary = { ok: r.ok, code: r.code, mode, runDate: r.runDate, planSha256: r.planSha256, realLibraryWritten: r.realLibraryWritten, authorization: r.authorization ? { authorizedAt: r.authorization.authorizedAt, oldVersionRuleDecision: r.authorization.oldVersionRuleDecision } : undefined, quiescence: r.quiescence, precheck: r.precheck, instantBackup: r.instantBackup ? { dir: r.instantBackup.dir, verified: r.instantBackup.verified, vectors: r.instantBackup.vectors, treeSha256: r.instantBackup.treeSha256 } : undefined, instantBackupCleaned: r.instantBackupCleaned, realLibraryUntouched: r.realLibraryUntouched, apply: r.apply, liveAfter: r.liveAfter, postVerify: r.postVerify ? { ok: r.postVerify.ok, memCount: r.postVerify.memCount, disabledCount: r.postVerify.disabledCount, vectors: r.postVerify.vectors } : undefined, oldLiveCleanup: r.oldLiveCleanup, oldLiveDirAfterRollback: r.oldLiveDirAfterRollback, rolledBack: r.rolledBack, postSwapException: r.postSwapException ? true : undefined, receiptFile: r.receiptFile, tempCleaned: r.tempCleaned, errors: r.errors };
    console.log(JSON.stringify(summary, null, 2));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (mode === "postcheck") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const realDataDir = argVal(args, "--real-data-dir", join(home, ".agent-memory"));
    const backupDir = argVal(args, "--backup-dir", "");
    const outFile = argVal(args, "--out", "");
    const r = await runPostcheck({ planFile, root, realDataDir, backupDir: backupDir || undefined, outFile: outFile || undefined });
    console.log(JSON.stringify({ ok: r.ok, mode, runDate: r.runDate, planSha256: r.planSha256, postcheckFile: r.postcheckFile, realLibraryReadOnlyUnchanged: r.realLibraryReadOnlyUnchanged, realLibraryFingerprintBefore: r.realLibraryFingerprintBefore, realLibraryFingerprintAfterCopy: r.realLibraryFingerprintAfterCopy, realDataDirShardEntries: r.realDataDirShardEntries, backup: r.backup ? { ok: r.backup.ok, autoSelected: r.backup.autoSelected, vectors: r.backup.vectors, treeSha256: r.backup.treeSha256 } : null, counts: r.counts, memCount: r.memCount, expectedMemCount: r.expectedMemCount, disabledCount: r.disabledCount, expectedDisabled: r.expectedDisabled, unplannedCount: r.unplannedCount, unplanned: r.unplanned, vectors: r.vectors }, null, 2));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (mode === "compat") {
    const planFile = resolve(argVal(args, "--plan-file", join(root, "output", "r2-cleanup-plan-" + runDate + ".json")));
    const realDataDir = argVal(args, "--real-data-dir", join(home, ".agent-memory"));
    const installedEngine = argVal(args, "--installed-engine", "");
    const outFile = argVal(args, "--out", "");
    const r = await runInstalledEngineCompat({ planFile, root, realDataDir, installedEnginePath: installedEngine || undefined, outFile: outFile || undefined });
    console.log(JSON.stringify({ ok: r.ok, mode, runDate: r.runDate, planSha256: r.planSha256, compatFile: r.compatFile, installedEngine: r.installedEngine, devPrecheck: r.devPrecheck, devApply: r.devApply, installedOpen: { ok: r.installedOpen.check.ok, memCount: r.installedOpen.check.memCount, disabledCount: r.installedOpen.check.disabledCount, vectors: r.installedOpen.vectors, openReadOnlyUnchanged: r.installedOpen.openReadOnlyUnchanged }, installedReloadOk: r.installedReload.check.ok, realLibraryReadOnlyUnchanged: r.realLibraryReadOnlyUnchanged }, null, 2));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  console.error("用法：node tools/r2-cleanup.mjs freeze|classify|verify|plan|verify-plan|auth-summary|sandbox|precheck|compat|execute|postcheck [--root <dir>] [--home <dir>] [--run-date YYYYMMDD] [--archive-dir <dir>] [--out <file>] [--plan-file <file>] [--real-data-dir <dir>] [--authorization <file>] [--quiescence-ms N] [--installed-engine <file>] [--backup-dir <dir>]");
  process.exit(2);
}

const entry = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : "";
if (entry === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}
