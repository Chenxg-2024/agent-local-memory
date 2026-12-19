// U-27：观测覆盖率 —— 区分“经过插件 context 钩子的请求”与“不经过钩子的请求”。
// 结论口径：钩子请求缺记率必须为 0；不经过钩子的请求（标题/摘要/子代理等）由会话库补记并单列。
// 用法：node tools/observe-coverage.mjs [--hours 24] [--json]
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 与插件 observeRound 相同的 FNV 变体（session 哈希）。 */
export function hash32(s) {
  let h = 0x811c9dc5;
  const str = String(s || "");
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) ^ (h << 4) ^ (h << 7) ^ (h << 8) ^ (h << 24))) >>> 0;
  }
  return h.toString(36);
}

/** 纯函数：按 session + 时间窗匹配观测行与请求行。 */
export function matchCoverage(obsLines, requestRows, windowMs = 120000) {
  const bySession = new Map();
  for (const o of obsLines || []) {
    const t = Date.parse(o && o.at);
    if (!Number.isFinite(t)) continue;
    const s = String(o.session || "");
    if (!bySession.has(s)) bySession.set(s, []);
    bySession.get(s).push(t);
  }
  let covered = 0;
  const missing = [];
  for (const r of requestRows || []) {
    const list = bySession.get(String(r.session || "")) || [];
    const hit = list.some((t) => Math.abs(t - Number(r.t)) <= windowMs);
    if (hit) covered++;
    else missing.push(r);
  }
  const total = (requestRows || []).length;
  return { total, covered, missing: missing.length, rate: total ? +((100 * covered) / total).toFixed(2) : null, missingRows: missing.slice(0, 30) };
}

export function defaultObsPath() {
  return join(homedir(), ".agent-memory", "logs", "system-observe.jsonl");
}

export function readObs(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function readRequests(dbPath, hours) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const since = Date.now() - Math.max(1, hours) * 3600 * 1000;
  return db
    .prepare(
      `select session_id s, time_created t, (json_extract(data,'$.model.providerID') || '/' || json_extract(data,'$.model.id')) model
       from session_message where type='assistant' and time_created >= ? order by time_created`,
    )
    .all(since)
    .map((r) => ({ session: hash32(r.s), t: Number(r.t), model: r.model }));
}

if (process.argv[1] && /observe-coverage\.mjs$/i.test(process.argv[1].replace(/\\/g, "/"))) {
  const argv = process.argv.slice(2);
  const hours = Number((argv[argv.indexOf("--hours") + 1] || "24").replace(/\D/g, "")) || 24;
  const obsLines = readObs(defaultObsPath());
  const from = obsLines.length ? Date.parse(obsLines[0].at) : 0;
  const reqAll = readRequests(join(homedir(), ".local", "share", "opencode", "opencode.db"), hours);
  const req = from ? reqAll.filter((r) => r.t >= from) : reqAll;
  const cov = matchCoverage(obsLines, req);
  if (argv.includes("--json")) console.log(JSON.stringify({ hours, obsLines: obs.length, ...cov }, null, 2));
  else {
    console.log("观测覆盖率（最近 " + hours + " 小时，只读；从观测首行起统计）");
    console.log("  观测行 " + obsLines.length + " / 会话库请求 " + cov.total + " / 匹配 " + cov.covered + "（" + cov.rate + "%）");
    console.log("  未观测请求 " + cov.missing + "（这些是不经过插件 context 钩子的请求，需由会话库补记）");
    for (const m of cov.missingRows.slice(0, 5)) console.log("   - " + new Date(m.t).toISOString() + "  " + m.session + "  " + m.model);
  }
}
