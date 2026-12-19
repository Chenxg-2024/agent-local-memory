// 多 agent 并发复用压测：8 个独立进程同时写同一项目 → 零丢更新
// 场景 A：并行 add（每个进程 4 条，共 32 条）
// 场景 B：并行 forget（各删自己写的 2 条）→ 剩 16 条
// 场景 C：并行 config（10 次不同参数）→ 最终值必须是其中一次，且 JSON 不损坏
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const engineDir = fileURLToPath(new URL("../engine/", import.meta.url));
const projectDir = mkdtempSync(join(tmpdir(), "am-cc-p-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-cc-d-"));
const WORKERS = 8;
const PER_WORKER = 4;

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(engineDir, "cli.mjs"), ...args], { cwd: engineDir });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error((err || "") + " | stdout: " + out.slice(0, 400))),
    );
  });
}

const base = ["--project", projectDir, "--data-dir", dataDir];

// 场景 A：并行写入
const addJobs = [];
for (let w = 0; w < WORKERS; w++) {
  addJobs.push(
    (async () => {
      for (let i = 0; i < PER_WORKER; i++) {
        await cli(["add", `并发压测 worker${w} 条目${i} 唯一标记 w${w}i${i}`, "--q1", "--q2", "--q3", ...base]);
      }
    })(),
  );
}
const t0 = Date.now();
await Promise.all(addJobs);
const addMs = Date.now() - t0;

const statsOut = await cli(["stats", "--json", ...base]);
const stats = JSON.parse(statsOut);
check(
  "并发 add 零丢更新（32 条全在）",
  stats.projectCount === WORKERS * PER_WORKER,
  `projectCount=${stats.projectCount} 用时=${addMs}ms`,
);

const listOut = await cli(["list", "--limit", "100", "--json", ...base]);
const listed = JSON.parse(listOut);
check("list 可见条数一致", listed.scanned === WORKERS * PER_WORKER, "scanned=" + listed.scanned);

// 场景 B：并行删除（每个 worker 删自己写的 2 条）
const idsByWorker = {};
for (const w of [0, 1, 2, 3]) {
  const out = await cli(["search", `worker${w}`, "--limit", "100", "--json", ...base]);
  const hits = JSON.parse(out).hits;
  idsByWorker[w] = hits.slice(0, 2).map((h) => h.record.id);
}
const delJobs = Object.keys(idsByWorker).map((w) =>
  (async () => {
    for (const id of idsByWorker[w]) await cli(["forget", id, "--confirm", ...base]);
  })(),
);
await Promise.all(delJobs);

const stats2 = JSON.parse(await cli(["stats", "--json", ...base]));
check(
  "并行 forget 零丢更新（32-8=24）",
  stats2.projectCount === WORKERS * PER_WORKER - 8,
  "projectCount=" + stats2.projectCount,
);

// 场景 C：并行 config
const cfgJobs = [];
for (let i = 0; i < 10; i++) {
  cfgJobs.push(cli(["config", "--apply", JSON.stringify({ hotWindow: 500 + i * 10 }), ...base]));
}
await Promise.all(cfgJobs);
const cfgOut = JSON.parse(await cli(["config", "--json", ...base]));
const hw = cfgOut.params.hotWindow;
check("并行 config 结果合法（=某一次的值）", hw >= 500 && hw <= 590, "hotWindow=" + hw);

// 数据文件：分片库（dataDir/memory.shard/wal/*.jsonl + meta.json）
const shardDir = join(dataDir, "memory.shard");
const walDir = join(shardDir, "wal");
let lines = [];
try {
  for (const name of readdirSync(walDir)) {
    if (!name.endsWith(".jsonl")) continue;
    lines = lines.concat(readFileSync(join(walDir, name), "utf8").split("\n").filter((l) => l.trim()));
  }
} catch {}
let badLines = 0;
for (const l of lines) {
  try {
    JSON.parse(l);
  } catch {
    badLines++;
  }
}
check("追加日志行全部合法", lines.length > 0 && badLines === 0, "lines=" + lines.length + " bad=" + badLines);
const metaExists = readdirSync(shardDir).includes("meta.json");
const metaOk = metaExists ? !!JSON.parse(readFileSync(join(shardDir, "meta.json"), "utf8")) : true;
check("分片 meta 存在时 JSON 合法", metaOk, metaExists ? "memory.shard/meta.json" : "(未生成)");
const lockFiles = [];
try {
  const walk = (d) => {
    for (const it of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, it.name);
      if (it.isDirectory()) walk(p);
      else if (it.name.endsWith(".lock")) lockFiles.push(p);
    }
  };
  walk(shardDir);
} catch {}
check("锁文件已释放（无残留）", lockFiles.length === 0, "locks=" + JSON.stringify(lockFiles));

console.log(fail === 0 ? "\nCONCURRENCY OK" : "\nCONCURRENCY FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);