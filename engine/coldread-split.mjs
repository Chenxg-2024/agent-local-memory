// 冷读归因：只有 system P0 段哈希变化才算插件故障漂移；其余冷读不预警。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 读取 system-observe 日志中的 changed 事件；p0Changed 表示第一段（P0 注入段）哈希是否变化。 */
export function loadSystemChanges() {
  const p = join(homedir(), ".agent-memory", "logs", "system-observe.jsonl");
  if (!existsSync(p)) return { available: false, changes: [] };
  const changes = [];
  const lastSegments = new Map();
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (!j || !j.at || !Array.isArray(j.segments)) continue;
    const prev = lastSegments.get(j.session);
    const p0Changed = Boolean(prev && prev[0] && j.segments[0] && prev[0].sha !== j.segments[0].sha);
    if (j.changed === true) {
      changes.push({
        at: j.at,
        session: j.session,
        systemSha: j.systemSha,
        prevSha: j.prevSha,
        p0Changed,
        p0Sha: j.segments[0] ? j.segments[0].sha : null,
        segmentLens: j.segments.map((s) => s.len),
      });
    }
    lastSegments.set(j.session, j.segments);
  }
  return { available: true, changes };
}

/** 给异常事件匹配 ±5 秒内的 system 变化；只有 P0 段变化才归 plugin-system-drift。 */
export function annotateEvents(events, changes = []) {
  const ms = (s) => Date.parse(s);
  return events.map((e) => {
    let best = null;
    for (const c of changes) {
      const d = Math.abs(ms(c.at) - ms(e.at));
      if (d <= 5000 && (!best || d < best.d)) best = { d, c };
    }
    if (!best) {
      return {
        ...e,
        systemChanged: false,
        split: e.longContext || e.prefixChanged ? "provider-cache-miss" : "other",
      };
    }
    return {
      ...e,
      systemChanged: true,
      systemChangeAt: best.c.at,
      systemChangeDeltaMs: best.d,
      systemP0Changed: best.c.p0Changed,
      systemP0Sha: best.c.p0Sha,
      systemSegmentLens: best.c.segmentLens,
      split: best.c.p0Changed ? "plugin-system-drift" : "host-system-change",
    };
  });
}

export function splitSummary(events, system) {
  const changes = system && Array.isArray(system.changes) ? system.changes : [];
  const annotated = annotateEvents(events, changes);
  return {
    available: Boolean(system && system.available),
    pluginSystemDrift: annotated.filter((e) => e.split === "plugin-system-drift").length,
    hostSystemChange: annotated.filter((e) => e.split === "host-system-change").length,
    providerCacheMiss: annotated.filter((e) => e.split === "provider-cache-miss").length,
    other: annotated.filter((e) => e.split === "other").length,
    events: annotated,
  };
}
