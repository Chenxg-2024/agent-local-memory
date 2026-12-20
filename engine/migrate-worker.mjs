// 1.5.13 R2 Node 根因治理：启动后自动迁移移出主线程（独立子进程、单实例全库迁移）。
// 背景：memory.shard 是单一全量库，openMemory({pid}) 只是视图；旧 migrateAllStores 为每个项目 pid 各开一个全量实例，
// 在真实数据上造成主线程数十秒阻塞 + RSS 冲到 1.3GB+。migrate() 本身遍历全库，不按 pid 过滤，故单实例一次即可。
import { openMemory } from "./memory-engine.mjs";
import { resolveDataDir } from "./paths.mjs";
import { auditLog } from "./audit.mjs";

const argv = process.argv.slice(2);
const argOf = (name, def = "") => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith("--") ? argv[i + 1] : def;
};
const dataDir = resolveDataDir(argOf("data-dir", ""));
const projectDir = argOf("project", process.cwd());
let out = { ok: false, skipped: true, error: "" };
try {
  const mem = openMemory({ projectDir, dataDir });
  const r = await mem.migrate();
  out = r && typeof r === "object" ? r : { ok: true, skipped: true };
  try { if (typeof mem.flush === "function") mem.flush(); } catch {}
  if (r && r.ok && !r.skipped) {
    const renamed = Number(r.renamed) || 0;
    const versioned = Number(r.versioned) || 0;
    auditLog(dataDir, {
      type: "project.migrate",
      action: "auto",
      agent: "gui",
      ok: true,
      count: renamed + versioned,
      detail: "stores=1 projectName=" + renamed + " runtime=" + versioned + " normalized=" + (Number(r.normalized) || 0) + " worker=subprocess",
    });
  }
} catch (e) {
  out = { ok: false, error: String((e && e.message) || e) };
}
process.stdout.write(JSON.stringify(out) + "\n");
process.exit(out.ok ? 0 : 1);
