// 1.4.7：审计时间/链路验证（合并、蒸馏必须有记录；tsLocal 必须带时区）。
import { mkdtempSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "engine", "cli.mjs");
const data = mkdtempSync(join(tmpdir(), "am-audit-data-"));
const project = mkdtempSync(join(tmpdir(), "am-audit-proj-"));
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

function run(args) {
  const r = spawnSync(process.execPath, [cli, ...args, "--data-dir", data, "--project", project], { encoding: "utf8", timeout: 30000 });
  if (r.status !== 0) {
    console.log("CMD FAIL", args.join(" "), String(r.stderr || r.stdout).slice(0, 300));
  }
  return String(r.stdout || "");
}

const a = JSON.parse(run(["add", "AUDIT-A 发布端口 8101", "--q1", "--q2", "--q3", "--kind", "fact", "--sync", "--json"]).trim().split(/\r?\n/).pop());
const b = JSON.parse(run(["add", "AUDIT-B 发布端口 8102", "--q1", "--q2", "--q3", "--kind", "fact", "--sync", "--json"]).trim().split(/\r?\n/).pop());
check("两条测试记忆已写入", !!(a.id && b.id), `${a.id || "?"} ${b.id || "?"}`);

run(["merge", a.id, b.id, "--json"]);
run(["ladder", "--apply", "--json"]);

const log = join(data, "logs", "audit.log");
check("审计日志存在", existsSync(log));
const rows = readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const types = rows.map((r) => r.type);
check("合并写入审计", types.includes("memory.merge"), types.join(","));
check("蒸馏写入审计", types.includes("memory.ladder"), types.join(","));
check("审计有时间戳", rows.every((r) => /^\d{4}-\d{2}-\d{2}T/.test(r.ts || "")), "");
check("审计有本地时间", rows.every((r) => /^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}$/.test(r.tsLocal || "")), rows[0] && rows[0].tsLocal);
check("审计链有 prevSha/sha256", rows.slice(1).every((r) => !!r.prevSha && !!r.sha256), "");

// 旧行兼容：1.4.7 之前写入的审计行没有 tsLocal（只有 UTC ts），查询时必须按本地时区补算。
const mod = await import("file:///" + join(here, "..", "engine", "audit.mjs").replace(/\\/g, "/"));
const legacyTs = new Date(Date.now() - 3600000).toISOString();
appendFileSync(log, JSON.stringify({ ts: legacyTs, type: "memory.merge", action: "merge", count: 5, ok: true }) + "\n", "utf8");
const q = mod.auditQuery(data, { type: "memory.merge" });
const legacy = q.items.find((r) => r.ts === legacyTs);
check("旧行查询补算 tsLocal", !!legacy && /^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}$/.test(legacy.tsLocal || ""), legacy && legacy.tsLocal);
check("补算值=UTC 换本地时区", !!legacy && legacy.tsLocal === mod.localIso(new Date(legacyTs)), mod.localIso(new Date(legacyTs)));

console.log(fail ? `AUDIT LOG FAIL ${fail}` : "AUDIT LOG OK");
process.exit(fail ? 1 : 0);
