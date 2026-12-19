// 1.5.11 P3#1：热路径 state 写 fsync 基准（100 次中位/P95 自动裁决）。
import { mkdtempSync, writeFileSync, openSync, fsyncSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function arg(name, def = "") {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
function pct(list, p) {
  const a = [...list].sort((x, y) => x - y);
  if (!a.length) return 0;
  return a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
}
function measure(fn) {
  const out = [];
  for (let i = 0; i < 100; i++) {
    const t = process.hrtime.bigint();
    fn(i);
    out.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  return { median: pct(out, 50), p95: pct(out, 95), min: Math.min(...out), max: Math.max(...out) };
}

const dir = mkdtempSync(join(tmpdir(), "am-bench-fsync-"));
const payload = Buffer.alloc(768 * 1024, 0x61);
try {
  const plain = measure((i) => writeFileSync(join(dir, "state-" + (i % 4) + ".json"), payload));
  const synced = measure((i) => {
    const file = join(dir, "state-fsync-" + (i % 4) + ".json");
    const fd = openSync(file, "w");
    try {
      writeFileSync(fd, payload);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  });
  const decision = synced.median <= 5 && synced.p95 <= 15 ? "fsync-hot-path" : "archive-only-fsync";
  const result = {
    at: new Date().toISOString(),
    bytes: payload.length,
    iterations: 100,
    noFsync: plain,
    fsync: synced,
    decision,
    rule: "fsync 中位 ≤5ms 且 P95 ≤15ms 才启用热路径 fsync；否则保持归档/备份路径 fsync+回读",
  };
  const out = arg("out", "");
  if (out) writeFileSync(resolve(out), JSON.stringify(result, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
