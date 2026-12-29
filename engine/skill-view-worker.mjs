// Author: Ansel · Chen
// 1.6.0-fixed-r2 T204 Skill 视图 worker：在 worker_threads 内计算 /api/skill-registry 列表（避免主线程同步全量扫描/自检）。
import { parentPort, workerData } from "node:worker_threads";
import { listSkills, skillRegistryStats } from "./skill-registry.mjs";
import { skillLocalCallable, skillCallMode, skillCardSummary } from "./skill-recall.mjs";

const dd = String((workerData && workerData.dataDir) || "");
const testDelayMs = Math.max(0, Math.min(15000, Number(workerData && workerData.testDelayMs) || 0));
let queue = Promise.resolve();

function compute(msg) {
  const p = (msg && msg.params) || {};
  const lv = p.level === 0 || p.level === 1 || p.level === 2 ? p.level : undefined;
  const rawItems = listSkills(dd, {
    scope: p.scope || undefined,
    projectId: p.scope === "project" ? p.projectId || undefined : undefined,
    level: lv,
    includeCandidates: p.candidates === true,
    includeRetired: p.retired === true,
  });
  const items = rawItems.map((s) => {
    const callMode = skillCallMode(s);
    return {
      ...s,
      localCallable: skillLocalCallable(dd, s, { projectId: p.projectId || "" }),
      callMode,
      callModeLabel:
        s.enabled === false
          ? "已关闭（不参与查询）"
          : callMode === "resident"
            ? "P0 常驻"
            : "P" + (Number.isFinite(Number(s.level)) ? Number(s.level) : "?") + " 按需",
      summary: skillCardSummary(s),
    };
  });
  return { items, stats: skillRegistryStats(dd), computedAt: Date.now() };
}

async function run(msg) {
  try {
    if (testDelayMs > 0) await new Promise((r) => setTimeout(r, testDelayMs));
    const out = compute(msg);
    parentPort.postMessage({ type: "result", id: msg && msg.id, items: out.items, stats: out.stats, computedAt: out.computedAt });
  } catch (e) {
    parentPort.postMessage({ type: "error", id: msg && msg.id, error: String((e && e.message) || e).slice(0, 300) });
  }
}

parentPort.on("message", (m) => {
  if (!m || typeof m !== "object") return;
  if (m.type === "query") queue = queue.then(() => run(m));
  else if (m.type === "stop") { try { parentPort.close(); } catch {} }
});
