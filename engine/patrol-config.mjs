// 1.5.0：巡检配置持久化（默认关闭、无默认模型）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATROL_DEFAULTS, normalizePatrolConfig } from "./patrol.mjs";

export function patrolConfigPath(dataDir) {
  return join(String(dataDir || ""), "patrol.json");
}

export function readPatrolConfig(dataDir) {
  const p = patrolConfigPath(dataDir);
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    const n = normalizePatrolConfig(parsed);
    return n.ok ? n.config : { ...PATROL_DEFAULTS };
  } catch {
    return { ...PATROL_DEFAULTS };
  }
}

/** 合并并保存；非法 provider/mode 不写盘。 */
export function savePatrolConfig(dataDir, patch = {}) {
  const current = readPatrolConfig(dataDir);
  const n = normalizePatrolConfig({ ...current, ...(patch || {}) });
  if (!n.ok) return { ok: false, code: n.code, config: current };
  const p = patrolConfigPath(dataDir);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(p, JSON.stringify(n.config, null, 2), "utf8");
  return { ok: true, code: "OK", config: n.config, path: p };
}
