// 记忆备份与恢复：日/周/月三级 + 高度压缩（tar.gz）+ 保留策略
// 只在写入后“跨天”时触发一次；不做定时器，不阻塞请求。
// 1.4.3：部分删除备份也走 tar.gz（manifest.json + records.jsonl），旧 .json 备份仍可读。
import { mkdirSync, readdirSync, statSync, unlinkSync, rmdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveDataDir } from "./paths.mjs";
import { createHash, randomBytes } from "node:crypto";
import { runTar } from "./tar.mjs";

export const RETENTION = { daily: 14, weekly: 8, monthly: 6 };
export const PARTIAL_RETENTION_DAYS = 30;
export const PARTIAL_KEEP = 200;

function tar(args, opts = {}) {
  return runTar(args, opts);
}

export function backupsRoot(dataDir) {
  return join(resolveDataDir(dataDir), "backups");
}

/** 读取部分删除备份，返回记录数组（损坏时抛错）。兼容旧版单文件 .json。 */
export function readPartialBackup(file) {
  if (/\.json$/i.test(String(file))) {
    const payload = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(payload && payload.records) ? payload.records : [];
  }
  const manifest = JSON.parse(tar(["-xzOf", String(file), "manifest.json"]));
  if (!manifest || manifest.name !== "agent-memory-partial") {
    throw new Error("不是 agent-memory 部分备份（manifest 不符）");
  }
  const raw = tar(["-xzOf", String(file), "records.jsonl"]);
  const records = [];
  for (const line of String(raw).split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // 坏行跳过
    }
  }
  return records;
}

/**
 * 1.4.3 部分备份（删除前快照）：manifest.json + records.jsonl 打包 tar.gz。
 * 保留 30 天（按文件名时间戳）且最多 PARTIAL_KEEP 个；失败返回 { ok:false }。
 */
export function writePartialBackup(records, info = {}, options = {}) {
  try {
    const root = join(backupsRoot(options.dataDir), "partial");
    mkdirSync(root, { recursive: true });
    const now = info.now instanceof Date ? info.now : new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    const ts =
      now.getFullYear() +
      p2(now.getMonth() + 1) +
      p2(now.getDate()) +
      p2(now.getHours()) +
      p2(now.getMinutes()) +
      p2(now.getSeconds());
    const list = Array.isArray(records) ? records : [];
    const recordsText = list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : "");
    const manifest = {
      name: "agent-memory-partial",
      version: 2,
      createdAt: now.toISOString(),
      operation: String(info.operation || "delete").slice(0, 60),
      projectID: String(info.projectID || "").slice(0, 64),
      projectName: String(info.projectName || "").slice(0, 80),
      count: list.length,
    };
    const tmp = join(root, ".tmp-" + process.pid + "-" + randomBytes(3).toString("hex"));
    mkdirSync(tmp, { recursive: true });
    try {
      writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
      writeFileSync(join(tmp, "records.jsonl"), recordsText, "utf8");
      const file = join(root, "partial-" + ts + "-" + randomBytes(3).toString("hex") + ".tar.gz");
      tar(["-czf", file, "-C", tmp, "manifest.json", "records.jsonl"]);
      const sha256 = createHash("sha256").update(recordsText).digest("hex");
      prunePartial(root);
      return { ok: true, file, count: list.length, sha256, manifest };
    } finally {
      // 1.4.4 评审修复：tar 失败也要清 tmp，不再残留 .tmp-*（prunePartial 的 ^partial- 正则清不掉它们）
      for (const f of ["manifest.json", "records.jsonl"]) {
        try { unlinkSync(join(tmp, f)); } catch {}
      }
      try { rmdirSync(tmp); } catch {}
    }
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/** 部分备份保留策略：30 天内且最多 PARTIAL_KEEP 个。 */
function prunePartial(root) {
  let names = [];
  try {
    names = readdirSync(root).filter((n) => /^partial-.*\.(tar\.gz|tgz|json)$/i.test(n)).sort();
  } catch {
    return { removed: 0 };
  }
  const cutoff = Date.now() - PARTIAL_RETENTION_DAYS * 86400000;
  let removed = 0;
  const keep = [];
  for (const n of names) {
    // 文件名 partial-YYYYMMDDHHMMSS-xxxx
    const m = n.match(/^partial-(\d{14})-/);
    const ts = m ? Date.parse(m[1].replace(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/, "$1-$2-$3T$4:$5:$6Z")) : 0;
    if (ts && ts < cutoff) {
      try { unlinkSync(join(root, n)); removed++; continue; } catch {}
    }
    keep.push(n);
  }
  while (keep.length > PARTIAL_KEEP) {
    const n = keep.shift();
    try { unlinkSync(join(root, n)); removed++; } catch {}
  }
  return { removed };
}

function stamp(kind, d) {
  const p = (n) => String(n).padStart(2, "0");
  const y = d.getFullYear();
  if (kind === "monthly") return y + "-" + p(d.getMonth() + 1);
  if (kind === "weekly") {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    const y2 = t.getUTCFullYear();
    const week = Math.ceil(((t - Date.UTC(y2, 0, 1)) / 86400000 + 1) / 7);
    return y2 + "-W" + p(week);
  }
  return y + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

function fileName(kind, d) {
  return stamp(kind, d) + ".tgz";
}

/** 保留策略：同目录只留最近 N 个（按文件名排序，日期格式可直接比较）。 */
function prune(dir, keep) {
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".tgz")).sort();
  } catch {
    return { removed: 0 };
  }
  let removed = 0;
  while (names.length > keep) {
    const n = names.shift();
    try {
      unlinkSync(join(dir, n));
      removed++;
    } catch {
      // 忽略单个失败
    }
  }
  return { removed };
}

/** 创建一次备份。返回 { path, records, kind }。 */
export async function createBackup(mem, options = {}) {
  const kind = options.kind === "weekly" || options.kind === "monthly" ? options.kind : "daily";
  const now = options.now instanceof Date ? options.now : new Date();
  const dir = join(backupsRoot(options.dataDir), kind);
  mkdirSync(dir, { recursive: true });

  const records = await mem.dumpAll();
  const stored = (await mem.config({})).stored || {};

  const tmp = join(dir, ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
  mkdirSync(tmp, { recursive: true });
  writeFileSync(
    join(tmp, "manifest.json"),
    JSON.stringify(
      {
        name: "agent-memory-backup",
        version: 2,
        kind,
        createdAt: now.toISOString(),
        projectId: mem.pid,
        records: records.length,
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(join(tmp, "records.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  writeFileSync(join(tmp, "opts.json"), JSON.stringify(stored, null, 2), "utf8");

  const out = join(dir, fileName(kind, now));
  tar(["-czf", out, "-C", tmp, "manifest.json", "records.jsonl", "opts.json"]);

  for (const f of ["manifest.json", "records.jsonl", "opts.json"]) {
    try {
      unlinkSync(join(tmp, f));
    } catch {
      // ignore
    }
  }
  try {
    rmdirSync(tmp);
  } catch {
    // ignore
  }

  await mem.setMeta("meta:backup:last", now.toISOString());
  const pruned = prune(dir, RETENTION[kind]);
  return { path: out, records: records.length, kind, pruned: pruned.removed };
}

/** 跨天检查：每天最多一次；周日额外做周备份，每月 1 号做月备份。 */
export async function autoBackupIfDue(mem, options = {}) {
  try {
    const now = options.now instanceof Date ? options.now : new Date();
    const last = await mem.getMeta("meta:backup:last");
    const lastDay = typeof last === "string" ? last.slice(0, 10) : "";
    const today = now.toISOString().slice(0, 10);
    if (lastDay === today) return null;
    const kind = now.getDate() === 1 ? "monthly" : now.getDay() === 0 ? "weekly" : "daily";
    return await createBackup(mem, { kind, dataDir: options.dataDir, now });
  } catch {
    return null;
  }
}

/** 列出已有备份（新→旧）。 */
export function listBackups(dataDir) {
  const root = backupsRoot(dataDir);
  const out = [];
  for (const kind of ["daily", "weekly", "monthly"]) {
    const dir = join(root, kind);
    let names = [];
    try {
      names = readdirSync(dir).filter((n) => n.endsWith(".tgz"));
    } catch {
      continue;
    }
    names.sort().reverse();
    for (const n of names) {
      let size = 0;
      try {
        size = statSync(join(dir, n)).size;
      } catch {
        size = 0;
      }
      out.push({ kind, name: n, path: join(dir, n), size });
    }
  }
  return out;
}

function readMember(archive, name) {
  return tar(["-xzOf", archive, name]);
}

/** 恢复：默认 dry-run；--yes 时先做一次“恢复前快照”，再整体替换。 */
export async function restoreBackup(mem, archivePath, options = {}) {
  if (!existsSync(archivePath)) throw new Error("找不到备份文件: " + archivePath);
  const manifest = JSON.parse(readMember(archivePath, "manifest.json"));
  const raw = readMember(archivePath, "records.jsonl");
  const records = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // 坏行跳过
    }
  }
  if (options.yes !== true) {
    return { dryRun: true, manifest, records: records.length };
  }
  // 恢复前快照（防止恢复错文件）
  await createBackup(mem, { kind: "daily" });
  const result = await mem.replaceAll(records);
  return { restored: result.written, skipped: result.skipped, manifest, preBackup: true };
}