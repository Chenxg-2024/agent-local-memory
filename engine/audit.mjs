// 操作审计日志：JSONL，单文件默认 5MB，保留 3 个；GUI 与 CLI 共用。
import { mkdirSync, appendFileSync, readFileSync, existsSync, statSync, renameSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveDataDir } from "./paths.mjs";
import { createHash } from "node:crypto";

export const AUDIT_NAME = "audit.log";
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_KEEP = 3;

export function auditPath(dataDir) {
  return join(resolveDataDir(dataDir), "logs", AUDIT_NAME);
}

/** 本地时间 ISO（带时区偏移），用于人看的日志；ts 仍保留 UTC 以便排序。 */
export function localIso(input) {
  const d = input instanceof Date ? input : new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const oh = pad(Math.floor(Math.abs(off) / 60));
  const om = pad(Math.abs(off) % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${oh}:${om}`
  );
}

function rotate(file, maxBytes, keep) {
  try {
    if (!existsSync(file) || statSync(file).size <= maxBytes) return;
    for (let i = keep - 1; i >= 1; i--) {
      const from = file + "." + i;
      const to = file + "." + (i + 1);
      if (existsSync(from)) {
        try { renameSync(from, to); } catch {}
      }
    }
    try { renameSync(file, file + ".1"); } catch {}
    for (let i = keep + 1; i <= keep + 5; i++) {
      try { unlinkSync(file + "." + i); } catch {}
    }
  } catch {}
}

export function auditLog(dataDir, entry = {}, policy = {}) {
  try {
    const dir = join(resolveDataDir(dataDir), "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, AUDIT_NAME);
    const maxBytes = Math.max(1024 * 1024, Number(policy.maxBytes) || DEFAULT_MAX_BYTES);
    const keep = Math.max(1, Math.min(20, Number(policy.keep) || DEFAULT_KEEP));
    rotate(file, maxBytes, keep);
    let prevSha = "";
    try {
      const lines = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
      if (lines.length) prevSha = String(JSON.parse(lines[lines.length - 1]).sha256 || "");
    } catch {}
    const row = {
      ts: new Date().toISOString(),
      tsLocal: localIso(),
      type: String(entry.type || entry.action || "unknown").slice(0, 60),
      action: String(entry.action || "").slice(0, 60),
      project: String(entry.project || "").slice(0, 120),
      projectName: String(entry.projectName || "").slice(0, 80),
      agent: String(entry.agent || "").slice(0, 32),
      count: Number(entry.count) || 0,
      ids: Array.isArray(entry.ids) ? entry.ids.slice(0, 200) : [],
      detail: String(entry.detail || "").slice(0, 2000),
      ok: entry.ok !== false,
      prevSha,
    };
    if (entry.stale === true) row.stale = true;
    if (entry.snapAgeMs !== undefined) row.snapAgeMs = entry.snapAgeMs;
    row.sha256 = createHash("sha256").update(JSON.stringify(row)).digest("hex");
    appendFileSync(file, JSON.stringify(row) + "\n", "utf8");
    return { ok: true, file };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

export function auditQuery(dataDir, filter = {}) {
  const dir = join(resolveDataDir(dataDir), "logs");
  const file = join(dir, AUDIT_NAME);
  const limit = Math.max(1, Math.min(1000, Number(filter.limit) || 200));
  const type = String(filter.type || "").trim().toLowerCase();
  const action = String(filter.action || "").trim().toLowerCase();
  const project = String(filter.project || "").trim().toLowerCase();
  const agent = String(filter.agent || "").trim().toLowerCase();
  const date = String(filter.date || "").trim();
  const from = String(filter.from || "").trim();
  const to = String(filter.to || "").trim();
  const files = [];
  try {
    files.push(file);
    const names = readdirSync(dir).filter((n) => n.startsWith(AUDIT_NAME + ".")).sort();
    for (const n of names) files.push(join(dir, n));
  } catch {}
  const out = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    let text = "";
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const ts = String(row.ts || "");
        if (date && !ts.startsWith(date)) continue;
        if (from && ts.slice(0, 10) < from) continue;
        if (to && ts.slice(0, 10) > to) continue;
        if (type && !String(row.type || "").toLowerCase().includes(type)) continue;
        if (action && !String(row.action || "").toLowerCase().includes(action)) continue;
        if (project && !(String(row.project || "") + " " + String(row.projectName || "")).toLowerCase().includes(project)) continue;
        if (agent && !String(row.agent || "").toLowerCase().includes(agent)) continue;
        // 旧版写入行没有 tsLocal（只有 UTC ts）：读取时按本地时区补算，GUI/CLI 显示不再出现 UTC 时间。
        if (!row.tsLocal && row.ts) {
          const d = new Date(row.ts);
          if (!Number.isNaN(d.getTime())) row.tsLocal = localIso(d);
        }
        out.push(row);
      } catch {}
    }
  }
  out.sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")));
  return { ok: true, file, items: out.slice(0, limit), total: out.length };
}

/** 日志页筛选项：从全部轮转文件里收集出现过的类型 / 操作 / agent / 项目。 */
export function auditFacets(dataDir) {
  const dir = join(resolveDataDir(dataDir), "logs");
  const file = join(dir, AUDIT_NAME);
  const files = [];
  try {
    files.push(file);
    const names = readdirSync(dir).filter((n) => n.startsWith(AUDIT_NAME + ".")).sort();
    for (const n of names) files.push(join(dir, n));
  } catch {}
  const pick = () => new Set();
  const types = pick();
  const actions = pick();
  const agents = pick();
  const projects = pick();
  for (const f of files) {
    if (!existsSync(f)) continue;
    let text = "";
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row.type) types.add(String(row.type));
        if (row.action) actions.add(String(row.action));
        if (row.agent) agents.add(String(row.agent));
        const p = row.projectName || row.project;
        if (p) projects.add(String(p));
      } catch {}
    }
  }
  const sorted = (s) => [...s].sort((a, b) => a.localeCompare(b));
  return { ok: true, types: sorted(types), actions: sorted(actions), agents: sorted(agents), projects: sorted(projects) };
}
