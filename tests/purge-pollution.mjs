// 1.4.7 回归：tools/purge-test-pollution.mjs 只删测试污染域，不碰正常条目与全局条目。
// 全程跑在临时目录（沙箱），不依赖也不触碰真实库。
import { mkdtempSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { JournalStore } from "../engine/shard.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-pollution-"));
const storeBase = join(dataDir, "memory");
const store = new JournalStore(storeBase);
await store.ensureLoaded();

// 合成：测试污染（假 pid 域 + t_ 探针）、正常项目条目、全局条目、对应向量
await store.transaction((tx) => {
  tx.set("mem:0001-001-bad001", { v: 2, id: "mem:0001-001-bad001", ts: 1, projectID: "4fd89e3cd04010b4", scope: "project", kind: "note", title: "批量填充条目 0", text: "批量填充条目 0，用于验证 meta:recent 的容量治理与最旧条目回收" });
  tx.set("mem:0001-002-bad002", { v: 2, id: "mem:0001-002-bad002", ts: 2, projectID: "4fd89e3cd04010b4", scope: "project", kind: "fact", title: "存储前缀", text: "local-memory 插件约定：存储前缀使用 mem2，跨会话也不变" });
  tx.set("mem:t_ses_test0001_call_edit_1", { v: 2, id: "mem:t_ses_test0001_call_edit_1", ts: 3, projectID: "4fd89e3cd04010b4", scope: "project", kind: "tool", title: "edit", text: "调用: {\"filePath\":\"<local-path>"}" });
  tx.set("mem:0001-003-cf001", { v: 2, id: "mem:0001-003-cf001", ts: 4, projectID: "proj_F", scope: "project", kind: "fact", title: "部署口径", text: "部署口径：生产环境只允许走 CI，禁止手推" });
  tx.set("vec:mem:0001-001-bad001", { dim: 4, vec: [1, 0, 0, 0] });
  tx.set("mem:0001-010-good01", { v: 2, id: "mem:0001-010-good01", ts: 10, projectID: "abcd1234abcd1234", scope: "project", kind: "note", title: "真实笔记", text: "真实项目笔记：这个项目要保留" });
  tx.set("vec:mem:0001-010-good01", { dim: 4, vec: [0, 1, 0, 0] });
  tx.set("mem:0001-020-goodgl", { v: 2, id: "mem:0001-020-goodgl", ts: 20, projectID: "*", scope: "global", kind: "fact", title: "全局事实", text: "全局事实：与测试无关，必须保留" });
});
store.flush();

const runTool = (extra) =>
  spawnSync(process.execPath, ["tools/purge-test-pollution.mjs", "--data-dir", dataDir, ...extra], {
    cwd: root,
    encoding: "utf8",
  });

// 1) dry-run：报告命中但不删
const dry = runTool([]);
const dryOut = dry.stdout || "";
check("dry-run 退出码 0", dry.status === 0, "status=" + dry.status + " stderr=" + String(dry.stderr || "").slice(0, 120));
check("dry-run 命中 4 条污染", /命中测试污染条目：4 条/.test(dryOut), dryOut.split("\n").find((l) => l.includes("命中")) || "");
store.refresh(true);
check("dry-run 后污染条目仍在（未真删）", store.map.has("mem:0001-001-bad001"));

// 2) 缺 --yes 时拒绝真删
const guard = runTool(["--apply"]);
check("只给 --apply 不给 --yes 时拒绝", guard.status === 2);

// 3) --apply --yes：删污染、留正常
const real = runTool(["--apply", "--yes"]);
const realOut = String(real.stdout || "");
check("真删退出码 0", real.status === 0, realOut.slice(-200));
check("真删报告 removed=4", /"removed":4/.test(realOut), realOut.split("\n").find((l) => l.includes("removed")) || "");
check("验证行 OK", /验证 OK/.test(realOut));
check("备份目录已生成", /backups\\pre-cleanup-|backups\/pre-cleanup-/.test(realOut), realOut.match(/备份完成：.+/)?.[0] || "");

const store2 = new JournalStore(storeBase);
store2.loadDeleted();
await store2.ensureLoaded();
for (const id of ["mem:0001-001-bad001", "mem:0001-002-bad002", "mem:t_ses_test0001_call_edit_1", "mem:0001-003-cf001"]) {
  check("污染已删 " + id, !store2.map.has(id));
  check("向量已删 vec:" + id, !store2.map.has("vec:" + id) && !store2.vec.has("vec:" + id));
}
check("正常项目条目保留", store2.map.has("mem:0001-010-good01"));
check("正常项目向量保留", store2.vec.has("vec:mem:0001-010-good01") || store2.map.has("vec:mem:0001-010-good01"));
check("全局条目保留", store2.map.has("mem:0001-020-goodgl"));

// 4) 墓碑：4 个污染 id 全部写入 tombstones（防复活）
const tombText = existsSync(join(store2.dir, "tombstones.jsonl")) ? readFileSync(join(store2.dir, "tombstones.jsonl"), "utf8") : "";
let tombOk = true;
for (const id of ["mem:0001-001-bad001", "mem:0001-002-bad002", "mem:t_ses_test0001_call_edit_1", "mem:0001-003-cf001"]) {
  if (!tombText.includes(JSON.stringify(id).slice(1, -1))) tombOk = false;
}
check("墓碑包含全部 4 个污染 id", tombOk);

// 5) 重开库（模拟重启宿主）：删除保持（墓碑过滤）
const store3 = new JournalStore(storeBase);
await store3.ensureLoaded();
check("重启后污染仍不复活", !store3.map.has("mem:0001-001-bad001") && !store3.map.has("mem:0001-003-cf001"));
check("重启后正常条目还在", store3.map.has("mem:0001-010-good01") && store3.map.has("mem:0001-020-goodgl"));

// 6) 物理重写（1.4.7 三轮）：repair 之后分片文件里不应再残留已删条目的死行
check("污染域目录已删（records/p_4fd89e3cd04010b4 不存在）", !existsSync(join(store3.dir, "records", "p_4fd89e3cd04010b4")));
check("污染 fact 文件已删（facts/p_4fd89e3cd04010b4.jsonl）", !existsSync(join(store3.dir, "facts", "p_4fd89e3cd04010b4.jsonl")));
check("污染 fact 文件已删（facts/p_proj_F.jsonl）", !existsSync(join(store3.dir, "facts", "p_proj_F.jsonl")));
let physicalPollution = 0;
const scanDir = (d) => {
  if (!existsSync(d)) return;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) scanDir(p);
    else if (e.name.endsWith(".jsonl")) {
      const t = readFileSync(p, "utf8");
      for (const id of ["mem:0001-001-bad001", "mem:0001-002-bad002", "mem:t_ses_test0001_call_edit_1", "mem:0001-003-cf001"]) {
        if (t.includes(JSON.stringify(id).slice(1, -1))) physicalPollution++;
      }
    }
  }
};
scanDir(join(store3.dir, "records"));
scanDir(join(store3.dir, "facts"));
check("分片物理文件零残留（墓碑死行已被重写清除）", physicalPollution === 0, "残留引用=" + physicalPollution);
const vecText = existsSync(store3.vectorPath) ? readFileSync(store3.vectorPath, "utf8") : "";
check("vectors 文件不含污染向量", !/001-bad001/.test(vecText));
check("正常条目物理行保留", (() => {
  for (const e of readdirSync(join(store3.dir, "records"), { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    for (const f of readdirSync(join(store3.dir, "records", e.name))) {
      if (readFileSync(join(store3.dir, "records", e.name, f), "utf8").includes("mem:0001-010-good01")) return true;
    }
  }
  return false;
})());

console.log(fail ? `\nPURGE POLLUTION FAIL ${fail}` : "\nPURGE POLLUTION OK");
process.exit(fail ? 1 : 0);
