// 1.5.11：日志治理（只操作 <dataDir>/logs；审计/证据统一走 protected-paths）。
import { existsSync, readdirSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join, sep, basename } from "node:path";
import { isProtected, protectedRule } from "./protected-paths.mjs";
import { redactText } from "./redact.mjs";
import { auditLog } from "./audit.mjs";
import { readSweepConfig } from "./sweep.mjs";
import { planLogCleanup } from "./sweep-policy.mjs";

const MAX_FILES = 500;
const SCAN_TIMEOUT_MS = 2000;

export function logsRoot(dataDir) {
  return join(dataDir, "logs");
}

function kindOf(rel) {
  if (/^engine\//i.test(rel)) return "engine";
  if (/audit\.log/i.test(rel)) return "audit";
  if (/\.\d+$/.test(rel)) return "rotated";
  if (/\.jsonl$/i.test(rel)) return "jsonl";
  return "log";
}

function protectedOf(rel) {
  return /(^|\/)audit\.log(\.\d+)?$/i.test(rel) || /(^|\/)cleanup\.(jsonl|log)(\.\d+)?$/i.test(rel) || rel === "engine/agent-memory.log" || isProtected(rel);
}

function scan(dataDir) {
  const root = logsRoot(dataDir);
  const files = [];
  const state = { truncated: false, deadline: Date.now() + SCAN_TIMEOUT_MS };
  if (!existsSync(root)) return { root, files, truncated: false };
  const walk = (dir, depth) => {
    if (state.truncated) return;
    if (Date.now() > state.deadline) { state.truncated = true; return; }
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (state.truncated) return;
      if (files.length >= MAX_FILES) { state.truncated = true; return; }
      const full = join(dir, e.name);
      const rel = full.slice(root.length + 1).replace(/\\/g, "/");
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (depth < 1) walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = lstatSync(full); } catch { continue; }
      files.push({ rel, bytes: st.size, mtimeMs: st.mtimeMs, mtime: new Date(st.mtimeMs).toISOString(), kind: kindOf(rel), protected: protectedOf(rel), rotated: /\.\d+$/.test(rel) });
    }
  };
  walk(root, 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { root, files, truncated: state.truncated };
}

export function logStatus(dataDir) {
  const { files, truncated } = scan(dataDir);
  const totalBytes = files.reduce((s, f) => s + f.bytes, 0);
  return {
    ok: true,
    totalBytes,
    files,
    truncated,
    protectedCount: files.filter((f) => f.protected).length,
    protectedPaths: files.filter((f) => f.protected).map((f) => f.rel),
    limits: { maxFiles: MAX_FILES, scanTimeoutMs: SCAN_TIMEOUT_MS },
  };
}

function safeRel(dataDir, rel) {
  const s = String(rel || "").replace(/\\/g, "/").trim();
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.split("/").some((p) => p === ".." || p === ".")) return null;
  const parts = s.split("/").filter(Boolean);
  if (parts.length < 1 || parts.length > 2) return null;
  if (parts[0] === "engine" && parts.length !== 2) return null;
  const root = logsRoot(dataDir);
  const full = join(root, ...parts);
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(full);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return { rel: parts.join("/"), full, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function tailLog(dataDir, rel, lines = 200) {
  const info = safeRel(dataDir, rel);
  if (!info) return { ok: false, error: "非法日志路径" };
  const n = Math.max(1, Math.min(500, Number(lines) || 200));
  let text = "";
  try {
    text = readFileSync(info.full, "utf8");
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  const out = text.split(/\r?\n/).slice(-n).map((line) => {
    const s = line.length > 1000 ? line.slice(0, 1000) + "…" : line;
    return redactText(s, "balanced").text;
  });
  return { ok: true, file: info.rel, lines: out.length, text: out.join("\n"), truncated: info.size > 512 * 1024 };
}

export function rotateLog(dataDir, rel, options = {}) {
  const info = safeRel(dataDir, rel);
  if (!info) return { ok: false, error: "非法日志路径" };
  if (/^engine\//i.test(info.rel)) return { ok: false, error: "engine 日志由引擎自身轮转" };
  if (protectedRule(info.rel) && !/audit\.log/i.test(info.rel)) return { ok: false, error: "受保护日志不允许此入口轮转" };
  const cfg = readSweepConfig(dataDir).config;
  const threshold = Math.max(1, Number(cfg.logRotateMB) || 10) * 1024 * 1024;
  if (!options.force && info.size <= threshold) return { ok: true, skipped: true, reason: "未达到轮转阈值", bytes: info.size, threshold };
  const old = info.full + ".1";
  try {
    if (existsSync(old)) rmSync(old, { force: true });
    renameSync(info.full, old);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  auditLog(dataDir, { type: "logs.rotate", action: "rotate", agent: "gui", ok: true, detail: info.rel, bytes: info.size });
  return { ok: true, file: info.rel, rotatedTo: basename(old), bytes: info.size };
}

export function cleanLogs(dataDir, options = {}) {
  const dryRun = options.dryRun !== false;
  if (!dryRun && options.confirm !== true) return { ok: false, error: "实际清理需要 confirm:true" };
  const cfg = readSweepConfig(dataDir).config;
  const { files } = scan(dataDir);
  const plan = planLogCleanup(files, { maxMB: cfg.logMaxMB });
  const cutoff = Date.now() - Math.max(1, Number(cfg.logDays) || 30) * 86400000;
  const protectedFiles = new Set(files.filter((f) => f.protected).map((f) => f.rel));
  const targets = new Set(plan.delete.filter((rel) => !protectedFiles.has(rel)));
  for (const f of files) {
    if (f.protected || f.rel === "engine/agent-memory.log") continue;
    if (f.mtimeMs && f.mtimeMs < cutoff) targets.add(f.rel);
  }
  const selected = files.filter((f) => targets.has(f.rel));
  const bytes = selected.reduce((s, f) => s + f.bytes, 0);
  const deleted = [];
  if (!dryRun) {
    for (const f of selected) {
      try { rmSync(join(logsRoot(dataDir), ...f.rel.split("/")), { force: true }); deleted.push(f.rel); } catch {}
    }
    auditLog(dataDir, { type: "logs.clean", action: "clean", agent: "gui", ok: true, count: deleted.length, bytes, detail: "dryRun=false" });
  }
  return {
    ok: true,
    dryRun,
    deleted: dryRun ? selected.length : deleted.length,
    bytes,
    files: (dryRun ? selected : deleted.map((rel) => ({ rel }))).map((f) => f.rel || f),
    plan: { delete: plan.delete, warn: plan.warn, total: plan.total, limit: plan.limit },
    config: { logMaxMB: cfg.logMaxMB, logRotateMB: cfg.logRotateMB, logDays: cfg.logDays },
  };
}

export function logGovernanceConfig(dataDir) {
  const cfg = readSweepConfig(dataDir).config;
  return { ok: true, config: { logMaxMB: cfg.logMaxMB, logRotateMB: cfg.logRotateMB, logDays: cfg.logDays } };
}
