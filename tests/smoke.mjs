// 引擎离线冒烟：add / search / list / digest / config / forget（临时数据目录，不碰真实记忆）
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { openMemory } from "../engine/memory-engine.mjs";

const dir = mkdtempSync(join(tmpdir(), "am-project-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-data-"));
const m = openMemory({ projectDir: dir, dataDir });

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const a1 = await m.add({ text: "容器端口 8080 是网关入口", kind: "note" });
const a2 = await m.add({ text: "口径：金额单位一律用元", kind: "fact", scope: "global" });
const a3 = await m.add({ text: "容器端口 8080 是网关入口", kind: "note" }); // 重复 → 幂等跳过

check("add 返回 id", typeof a1.id === "string" && a1.id.startsWith("mem:"), a1.id);
check("重复 add 幂等（skipped）", a3.skipped === true, String(a3.skipped));

const s1 = await m.search("容器端口");
check("search 命中项目条目", s1.hits.length >= 1 && s1.hits[0].record.text.includes("8080"), "hits=" + s1.hits.length);

const s2 = await m.search("金额单位 口径", { scope: "global" });
check("search scope=global 命中全局 fact", s2.hits.length >= 1 && s2.hits[0].record.kind === "fact", "hits=" + s2.hits.length);

const l1 = await m.list({ limit: 10 });
check("list 总数 = 2（去重后）", l1.total === 2, "total=" + l1.total);

const st = await m.stats();
check("stats 分域计数", st.projectCount === 1 && st.globalCount === 1, JSON.stringify({ p: st.projectCount, g: st.globalCount }));

const cliRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliStats = execFileSync(process.execPath, [join(cliRoot, "engine", "cli.mjs"), "stats", "--data-dir", dataDir], { encoding: "utf8" });
check("CLI stats 文件行显示 shard 路径", cliStats.includes("文件：shard=") && !cliStats.includes("文件：journal=undefined"), cliStats.split("\n").find((l) => l.startsWith("文件：")) || "");

const cfg = await m.config({ apply: { hotWindow: 600 } });
check("config 覆盖生效", cfg.params.hotWindow === 600, "hotWindow=" + cfg.params.hotWindow);
const iso = await m.config({ apply: { isolate: false } });
check("config 支持 isolate", iso.params.isolate === false, "isolate=" + iso.params.isolate);
await m.config({ apply: { isolate: true } });
const up = await m.updateRecord(a1.id, { text: "容器端口 9090 是网关入口", title: "端口更新" });
check("updateRecord 原地更新", up.ok === true && up.record.id === a1.id && up.record.text.includes("9090"), JSON.stringify(up));
const s4 = await m.search("9090");
check("更新后可按新正文检索", s4.hits.some((h) => h.record.id === a1.id), "hits=" + s4.hits.length);
const cfgBack = await m.config({ clear: true });
check("config 恢复默认", cfgBack.params.hotWindow === 5000 && cfgBack.params.isolate === true, "hotWindow=" + cfgBack.params.hotWindow);

const dg = await m.digest({ maxItems: 10 });
check("digest 写入 MEMORY.md", existsSync(dg.path) && readFileSync(dg.path, "utf8").includes("agent-memory-digest:begin"), dg.path);
const dg2 = await m.digest({ maxItems: 10 });
const txt = readFileSync(dg2.path, "utf8");
check("digest 幂等（标记块只有一个）", (txt.match(/agent-memory-digest:begin/g) || []).length === 1, "blocks=" + (txt.match(/agent-memory-digest:begin/g) || []).length);

const f = await m.forget(a1.id);
const s3 = await m.search("容器端口 8080");
check("forget 后检索不到", f.ok === true && !s3.hits.some((h) => h.record.id === a1.id), JSON.stringify(f));

m.flush();
console.log(fail === 0 ? "\nSMOKE OK" : "\nSMOKE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);