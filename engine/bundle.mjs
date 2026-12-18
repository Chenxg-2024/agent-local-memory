// 记忆打包（zip）：用系统 tar（Windows 10+ / macOS / Linux 均自带），零第三方依赖
import { writeFileSync, existsSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runTar } from "./tar.mjs";
import { makeTempDir } from "./paths.mjs";

export const BUNDLE_VERSION = 2;
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const MAX_RECORDS = 100000;
const MAX_RECORD_TEXT = 100000;
const MAX_TOTAL_TEXT = 128 * 1024 * 1024;

function tar(args, opts = {}) {
  return runTar(args, opts);
}

/** 导出：记录 + 清单 → zip。 */
export function exportBundle(mem, outPath, records, meta = {}) {
  if (records.length > MAX_RECORDS) throw new Error("记录过多（" + records.length + " > " + MAX_RECORDS + "）");
  const manifest = {
    name: "agent-memory-bundle",
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    source: meta.source || "agent-memory",
    projectDir: mem.projectDir,
    projectId: mem.pid,
    records: records.length,
  };
  const dir = makeTempDir("plugin", "bundle");
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    const lines = records.map((r) => JSON.stringify(r)).join("\n");
    writeFileSync(join(dir, "records.jsonl"), lines ? lines + "\n" : "", "utf8");
    tar(["-a", "-c", "-f", outPath, "-C", dir, "manifest.json", "records.jsonl"]);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  return { path: outPath, records: records.length, manifest };
}

/** 读取 bundle：返回 { manifest, records }。 */
export function readBundle(inPath) {
  if (!existsSync(inPath)) throw new Error("找不到文件: " + inPath);
  let size = 0;
  try {
    size = statSync(inPath).size;
  } catch {
    size = 0;
  }
  if (!size) throw new Error("文件为空或不可读: " + inPath);
  if (size > MAX_BUNDLE_BYTES) throw new Error("bundle 过大（" + Math.round(size / 1048576) + "MB > 256MB）");
  const manifestRaw = tar(["-xOf", inPath, "manifest.json"]);
  const recordsRaw = tar(["-xOf", inPath, "records.jsonl"]);
  if (recordsRaw.length > MAX_TOTAL_TEXT) throw new Error("records 解压后过大");
  const manifest = JSON.parse(manifestRaw);
  if (typeof manifest.version === "number" && manifest.version > BUNDLE_VERSION) {
    throw new Error("bundle 版本过新（" + manifest.version + " > " + BUNDLE_VERSION + "）");
  }
  const records = [];
  let total = 0;
  for (const line of recordsRaw.split("\n")) {
    if (!line.trim()) continue;
    if (records.length >= MAX_RECORDS) throw new Error("记录数超过上限 " + MAX_RECORDS);
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec.text === "string") {
        if (rec.text.length > MAX_RECORD_TEXT) throw new Error("单条记录过长");
        total += rec.text.length;
        if (total > MAX_TOTAL_TEXT) throw new Error("文本总量超过上限");
      }
      records.push(rec);
    } catch (err) {
      if (err && /上限|过长/.test(String(err.message))) throw err;
      // 坏行跳过
    }
  }
  return { manifest, records };
}

/** 把 bundle 记录导入到指定 memory 实例（去重、分类保持一致）。 */
export async function importBundleRecords(mem, records) {
  const stats = { total: records.length, written: 0, duplicates: 0, skipped: 0 };
  for (const r of records) {
    if (!r || typeof r.text !== "string" || !r.text.trim()) {
      stats.skipped++;
      continue;
    }
    try {
      const out = await mem.add({
        text: r.text,
        title: typeof r.title === "string" ? r.title : undefined,
        kind: r.kind === "fact" || r.kind === "user" || r.kind === "tool" ? r.kind : "note",
        scope: r.scope === "global" ? "global" : "project",
        tags: Array.isArray(r.tags) ? r.tags.filter((t) => typeof t === "string") : [],
        ts: typeof r.ts === "number" ? r.ts : undefined,
        dedupeKey: "bundle:" + (typeof r.id === "string" ? r.id : r.text.slice(0, 40)),
      });
      if (out.skipped) stats.duplicates++;
      else stats.written++;
    } catch {
      stats.duplicates++;
    }
  }
  return stats;
}