// 1.5.11 P3#11：WAL 归档/墓碑一致性证据（change-gate 读取本文件字段）。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

function arg(name, def = "") {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function listJsonl(dir, out = [], depth = 0) {
  if (!existsSync(dir) || depth > 3) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listJsonl(p, out, depth + 1);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

export function buildWalCompare(dataDir) {
  const shard = join(resolve(dataDir), "memory.shard");
  const walFiles = [];
  for (const e of readdirSync(shard, { withFileTypes: true })) {
    if (e.isDirectory() && (e.name === "wal" || e.name.startsWith("wal-archive-") || e.name.startsWith("wal-before-"))) {
      listJsonl(join(shard, e.name), walFiles);
    }
  }
  listJsonl(join(shard, "wal"), walFiles);
  const uniqWal = [...new Set(walFiles)];
  const sets = new Set();
  const dels = new Set();
  let ops = 0;
  for (const file of uniqWal) {
    let raw = "";
    try { raw = readFileSync(file, "utf8"); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let op;
      try { op = JSON.parse(line); } catch { continue; }
      if (!op || typeof op.k !== "string") continue;
      ops++;
      if (!op.k.startsWith("mem:")) continue;
      if (op.o === "r") dels.add(op.k);
      else if (op.o === "s") sets.add(op.k);
    }
  }
  const tomb = new Set();
  const tombFile = join(shard, "tombstones.jsonl");
  let tombOps = 0;
  if (existsSync(tombFile)) {
    try {
      for (const line of readFileSync(tombFile, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || typeof rec.id !== "string") continue;
        tombOps++;
        if (rec.op === "s") tomb.delete(rec.id);
        else tomb.add(rec.id);
      }
    } catch {}
  }
  const missing = [...dels].filter((id) => !tomb.has(id));
  const orphan = [...tomb].filter((id) => !dels.has(id));
  return {
    schema: "agent-memory.wal-compare/v1",
    ok: missing.length === 0,
    at: new Date().toISOString(),
    dataDir: resolve(dataDir),
    fields: ["missingNotInTombstones", "missingSamples", "orphanTombstones", "orphanSamples", "counts"],
    counts: {
      walFiles: uniqWal.length,
      ops,
      setOps: sets.size,
      deleteOps: dels.size,
      tombstoneOps: tombOps,
      finalTombstones: tomb.size,
    },
    missingNotInTombstones: missing.length,
    missingSamples: missing.slice(0, 20),
    orphanTombstones: orphan.length,
    orphanSamples: orphan.slice(0, 20),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const data = arg("data", arg("data-dir", join(homedir(), ".agent-memory")));
  const out = arg("out", "");
  const r = buildWalCompare(data);
  if (out) {
    writeFileSync(resolve(out), JSON.stringify(r, null, 2) + "\n", "utf8");
    console.log("wal-compare -> " + resolve(out) + " missing=" + r.missingNotInTombstones);
  }
  if (process.argv.includes("--json") || !out) console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
