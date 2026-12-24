// 1.5.6 B1：预制 P0 基线 v3 写入/替换（7 条，含 GLM 五问三查；用户修改优先；新增基线键可随版本升级补入）。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GOVERNANCE_P0, BASELINE_P0 } from "./governance.mjs";

export const BASELINE_VERSION = 3;
const MAP = {
  "任务与方案：": "任务完整性：",
  "项目治理与文件：": "项目治理：",
  "记忆边界：": "记忆边界与写入三问：",
};

export function hashText(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

function keyOf(text) {
  const s = String(text || "");
  const i = s.indexOf("：");
  return i > 0 ? s.slice(0, i + 1) : "";
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeAtomic(file, text) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

function isP0(rec) {
  if (!rec) return false;
  if (Number(rec.priority) === 0) return true;
  const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
  return tags.some((t) => t === "iron" || t === "rule" || t === "铁律" || t === "p0");
}

function backupState(dataDir, state, items, now) {
  try {
    const dir = join(dataDir, "backups");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "p0-baseline-" + new Date(now).toISOString().replace(/[-:T.]/g, "").slice(0, 14) + "-" + process.pid + ".json");
    writeFileSync(file, JSON.stringify({ state, items: items.map((r) => ({ key: keyOf(r.text), text: r.text })) }, null, 2) + "\n");
    const all = readdirSync(dir)
      .filter((n) => /^p0-baseline-.*\.json$/.test(n))
      .sort();
    while (all.length > 5) {
      try {
        unlinkSync(join(dir, all.shift()));
      } catch {}
    }
    return file;
  } catch {
    return "";
  }
}

function appendAudit(dataDir, rows) {
  try {
    const file = join(dataDir, "logs", "p0-write.jsonl");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { flag: "a" });
  } catch {}
}

/**
 * 写入/升级预制基线：
 * - 全新安装：写 5 条；
 * - 1.5.5 升级：旧模板按映射替换；用户改过保留；无映射的新规则新增；
 * - 已应用基线：lastAppliedHash 相同才替换；用户改过保留；tombstone 跳过。
 */
export async function applyBaseline(mem, { dataDir, now = Date.now(), source = "baseline" } = {}) {
  const base = dataDir || mem.dataDir;
  const stateFile = join(base, "p0-baseline.json");
  const state = readJson(stateFile, {});
  const list = await mem.list({ scope: "global", limit: 300 });
  const items = (list.items || []).filter(isP0);
  const byKey = (key) => items.find((r) => String(r.text || "").startsWith(key));
  const last = state.lastAppliedHash && typeof state.lastAppliedHash === "object" ? { ...state.lastAppliedHash } : {};
  const tombstones = new Set(Array.isArray(state.tombstones) ? state.tombstones : []);
  const hasLegacy = GOVERNANCE_P0.some((t) => {
    const k = keyOf(t);
    return k && items.some((r) => String(r.text || "").startsWith(k));
  });
  const backup = backupState(base, state, items, now);
  const result = { ok: true, added: [], replaced: [], kept: [], skipped: [], tombstones: [], backup };
  const audit = [];
  const at = new Date(now).toISOString();

  for (const text of BASELINE_P0) {
    const key = keyOf(text);
    if (!key) continue;
    if (tombstones.has(key)) {
      result.skipped.push(key);
      audit.push({ ts: at, action: "skip", key, reason: "tombstone", source });
      continue;
    }
    const cur = byKey(key);
    const baseHash = hashText(text);
    if (cur) {
      const curHash = hashText(cur.text);
      const legacy = GOVERNANCE_P0.find((t) => t.startsWith(key));
      const isLegacyTemplate = legacy && curHash === hashText(legacy);
      if (curHash === baseHash) {
        result.kept.push(key);
        last[key] = baseHash;
        audit.push({ ts: at, action: "keep", key, source });
      } else if (isLegacyTemplate || (last[key] && last[key] === curHash)) {
        await mem.updateRecord(cur.id, { text });
        result.replaced.push(key);
        last[key] = baseHash;
        audit.push({ ts: at, action: "replace", key, source });
      } else {
        result.kept.push(key);
        audit.push({ ts: at, action: "keep-user", key, source });
      }
      continue;
    }

    // 新版本 baseline 新增的键（当前 state 版本较旧）在缺失且无 tombstone 时按新增写入；
    // 当前版本已应用后，再缺失才视为用户删除/归档，记 tombstone 防复活。
    if (state.version && Number(state.version) >= BASELINE_VERSION) {
      tombstones.add(key);
      result.tombstones.push(key);
      audit.push({ ts: at, action: "tombstone", key, source });
      continue;
    }

    const legacyKey = MAP[key];
    if (legacyKey) {
      const old = byKey(legacyKey);
      if (old) {
        const legacyTemplate = GOVERNANCE_P0.find((t) => t.startsWith(legacyKey));
        if (legacyTemplate && hashText(old.text) === hashText(legacyTemplate)) {
          // 先加新条目再删旧，崩溃最多重复、不丢失。
          const rec = await mem.add({ text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source });
          await mem.forget(old.id);
          result.replaced.push(key);
          last[key] = baseHash;
          audit.push({ ts: at, action: "replace-legacy", key, source, id: rec.id });
        } else {
          result.kept.push(key);
          audit.push({ ts: at, action: "keep-user-legacy", key, source });
        }
        continue;
      }
      if (hasLegacy) {
        tombstones.add(key);
        result.tombstones.push(key);
        audit.push({ ts: at, action: "tombstone", key, source });
        continue;
      }
    }

    const rec = await mem.add({ text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source });
    result.added.push(key);
    last[key] = baseHash;
    audit.push({ ts: at, action: "add", key, source, id: rec.id });
  }

  // 清理旧模板残留（仅当内容仍等于 1.5.5 模板；用户改过的保留）。
  for (const legacyText of GOVERNANCE_P0) {
    const lk = keyOf(legacyText);
    if (!lk || BASELINE_P0.some((t) => t.startsWith(lk))) continue;
    const old = byKey(lk);
    if (!old) continue;
    if (hashText(old.text) === hashText(legacyText)) {
      await mem.forget(old.id);
      audit.push({ ts: at, action: "cleanup-legacy", key: lk, source });
    }
  }

  const next = {
    version: BASELINE_VERSION,
    appliedAt: at,
    lastAppliedHash: last,
    tombstones: [...tombstones],
  };
  writeAtomic(stateFile, JSON.stringify(next, null, 2) + "\n");
  appendAudit(base, audit);
  result.version = BASELINE_VERSION;
  return result;
}

/** 回滚：按备份中的 key/text 恢复；不删除备份外的新增规则。 */
export async function rollbackBaseline(mem, { dataDir, to } = {}) {
  const base = dataDir || mem.dataDir;
  if (!to || !existsSync(to)) return { ok: false, error: "备份不存在" };
  const data = readJson(to, null);
  if (!data || !Array.isArray(data.items)) return { ok: false, error: "备份格式无效" };
  const list = await mem.list({ scope: "global", limit: 300 });
  const items = (list.items || []).filter(isP0);
  const restored = [];
  for (const row of data.items) {
    if (!row || !row.text) continue;
    const cur = items.find((r) => String(r.text || "").startsWith(keyOf(row.text)));
    if (cur) {
      await mem.updateRecord(cur.id, { text: row.text });
    } else {
      await mem.add({ text: row.text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "baseline-rollback" });
    }
    restored.push(keyOf(row.text));
  }
  if (data.state && typeof data.state === "object") {
    try {
      const stateFile = join(base, "p0-baseline.json");
      writeAtomic(stateFile, JSON.stringify(data.state, null, 2) + "\n");
    } catch {}
  }
  return { ok: true, restored };
}
