// U-02/U-04/U-06/U-08：生成「本次整改 vs 上一版 1.4.8 包」的改动清单，并给运行时目录做回滚点哈希清单。
// 输出：archive/snapshots/change-manifest-20261207.json
import { readdirSync, statSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const WORK = dirname(dirname(fileURLToPath(import.meta.url)));
// 默认路径从当前用户/系统临时目录推导；可用第 2/3 个参数覆盖，不写死作者机器。
const BASE = process.argv[2] ? resolve(process.argv[2]) : join(tmpdir(), "alm-148base");
const RT = process.argv[3] ? resolve(process.argv[3]) : join(homedir(), ".config", "opencode", "plugins", "agent-local-memory");
const SKIP = new Set(["node_modules", ".test-sandbox", "logs", ".git", "archive"]);
const SKIP_FILE = /\.(zip|tgz|gz|log|pid)$/i;
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function list(root, prefix = "", out = []) {
  if (!existsSync(root)) return out;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? prefix + "/" + e.name : e.name;
    const p = join(root, e.name);
    if (e.isDirectory()) {
      if (SKIP.has(e.name)) continue;
      list(p, rel, out);
    } else {
      if (SKIP_FILE.test(e.name)) continue;
      out.push(rel);
    }
  }
  return out;
}

const w = new Map(list(WORK).map((rel) => [rel, sha(join(WORK, rel))]));
const b = new Map(list(BASE).map((rel) => [rel, sha(join(BASE, rel))]));
const added = [...w.keys()].filter((k) => !b.has(k)).sort();
const removed = [...b.keys()].filter((k) => !w.has(k)).sort();
const modified = [...w.keys()].filter((k) => b.has(k) && b.get(k) !== w.get(k)).sort();

const runtime = {};
for (const rel of list(RT)) {
  try {
    runtime[rel] = { sha: sha(join(RT, rel)), bytes: statSync(join(RT, rel)).size };
  } catch {}
}

const outDir = join(WORK, "archive", "snapshots");
mkdirSync(outDir, { recursive: true });
const out = {
  generatedAt: new Date().toISOString(),
  baseline: BASE,
  runtime: RT,
  counts: { work: w.size, baseline: b.size, added: added.length, modified: modified.length, removed: removed.length, runtime: Object.keys(runtime).length },
  added,
  modified,
  removed,
  runtimeFiles: runtime,
};
writeFileSync(join(outDir, "change-manifest-20261207.json"), JSON.stringify(out, null, 2), "utf8");
console.log(JSON.stringify(out.counts));
console.log("added=" + added.join(", "));
console.log("modified=" + modified.join(", "));
console.log("removed=" + removed.join(", "));
