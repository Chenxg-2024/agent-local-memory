// alm-fastcheck 门禁薄入口（Batch 6）：优先 Rust regress；二进制缺失/强制回退时回退旧 tests/run-all.mjs 并注明。
// 支持 --only a,b / --threads N / --concurrency N / --json / --legacy / --exe <path>。
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf("--" + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : ""; };
const has = (name) => argv.includes("--" + name);
let exe = join(here, "alm-fastcheck.exe");
if (opt("exe")) exe = resolve(opt("exe"));
const forceLegacy = has("legacy") || has("live") || has("hindsight") || has("embed") || has("delivery") || has("retrieval") || has("recall");
const useLegacy = forceLegacy || !existsSync(exe);

if (useLegacy) {
  const note = !existsSync(exe) ? "未找到 alm-fastcheck.exe" : "已指定回退或含旧执行器专用参数";
  process.stderr.write("[alm-fastcheck] " + note + "，回退旧 Node 机制：tests/run-all.mjs\n");
  const r = spawnSync(process.execPath, [join(repo, "tests", "run-all.mjs"), ...argv], { cwd: repo, stdio: "inherit", windowsHide: true });
  process.exit(r.status === null ? 1 : r.status);
}

const args = ["regress", "--root", repo];
const only = opt("only");
if (only) args.push("--only", only);
const threads = opt("threads") || opt("concurrency");
if (threads) args.push("--threads", threads);
if (has("json")) args.push("--json");
process.stderr.write("[alm-fastcheck] 使用 Rust 多线程回归入口 regress\n");
const r = spawnSync(exe, args, { cwd: repo, stdio: "inherit", windowsHide: true, timeout: 3600000 });
process.exit(r.status === null ? 1 : r.status);
