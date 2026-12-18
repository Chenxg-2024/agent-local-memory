// B0.5 项目域修复：只读诊断 / dry-run 计划 / apply / 统计复查。
// 约束：只写 meta:projects 与必要 projectName，不移动或删除任何记录；备份由调用方负责。
import { associateProjects } from "./associate.mjs";
import { readBoundRoots } from "./project-identity.mjs";

function normMap(meta) {
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
}

export async function projectStats(mem) {
  const meta = normMap(await mem.store.get("meta:projects"));
  const roots = readBoundRoots(mem.dataDir);
  const boundByPath = new Map(roots.map((r) => [String(r.path || "").replace(/\\/g, "/").toLowerCase(), r]));
  const records = await mem.dumpAll();
  const counts = new Map();
  for (const r of records) {
    if (r.scope !== "project") continue;
    const pid = String(r.projectID || "");
    counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  const list = Object.entries(meta)
    .map(([pid, item]) => {
      const p = String(item.path || "");
      const b = p ? boundByPath.get(p.replace(/\\/g, "/").toLowerCase()) : null;
      return {
        pid,
        projectName: String(item.projectName || ""),
        alias: String(item.alias || ""),
        path: p,
        recovered: item.recovered === true,
        records: counts.get(pid) || 0,
        bound: !!(b && b.pid === pid),
      };
    })
    .sort((a, b) => b.records - a.records);
  return {
    totalProjects: list.length,
    recovered: list.filter((x) => x.recovered && !x.path).length,
    withPath: list.filter((x) => x.path).length,
    bound: list.filter((x) => x.bound).length,
    totalRecords: records.length,
    projectRecords: records.filter((r) => r.scope === "project").length,
    list,
  };
}

export async function planProjectRepair(mem, opts = {}) {
  const before = await projectStats(mem);
  const r = await associateProjects(mem, { ...opts, apply: false });
  return {
    dry: true,
    before,
    plans: Array.isArray(r.plans) ? r.plans : [],
    skipped: Number(r.skipped) || 0,
    warnings: Array.isArray(r.warnings) ? r.warnings : [],
  };
}

export async function applyProjectRepair(mem, opts = {}) {
  const before = await projectStats(mem);
  const r = await associateProjects(mem, { ...opts, apply: true });
  // associate 只补 path，不会删除历史 recovered 标记；这里统一清掉。
  const meta = (await mem.store.get("meta:projects")) || {};
  let cleared = 0;
  for (const item of Object.values(meta)) {
    if (item && item.path && item.recovered === true) {
      delete item.recovered;
      item.updatedAt = new Date().toISOString();
      cleared++;
    }
  }
  if (cleared) {
    await mem.setMeta("meta:projects", meta);
    try {
      mem.flush();
    } catch {}
  }
  const after = await projectStats(mem);
  return {
    dry: false,
    before,
    after,
    plans: Array.isArray(r.plans) ? r.plans : [],
    assigned: Number(r.assigned) || 0,
    merged: Number(r.merged) || 0,
    mergedRecords: Number(r.mergedRecords) || 0,
    skipped: Number(r.skipped) || 0,
    recoveredCleared: cleared,
    warnings: Array.isArray(r.warnings) ? r.warnings : [],
  };
}
