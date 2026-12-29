// 1.6.0-fixed-r2/r5：预制 P0 基线（v3 6 条；v2 8 条与 legacy 7 条保留只读）+ 多版本归属/快照/候选/守卫（T103；M1 只生成候选/预览，不写真实库 P0）。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GOVERNANCE_P0, BASELINE_P0, BASELINE_P0_VERSIONS, P0_BASELINE_VERSION } from "./governance.mjs";
import { isIronRule } from "./iron-rule.mjs";
import { P0_BUDGET_TOKENS, lineTokens } from "./p0-budget.mjs";

export const BASELINE_VERSION = 4;
export { P0_BASELINE_VERSION };
const MAP = {
  "任务与方案：": "任务完整性：",
  "项目治理与文件：": "项目治理：",
  "记忆边界：": "记忆边界与写入三问：",
};
const BASELINE_ID_BY_KEY = Object.freeze({
  "决策：": "decision",
  "任务与方案：": "task-plan",
  "任务完整性：": "task-complete",
  "项目治理：": "project-governance",
  "项目治理与文件：": "project-governance",
  "记忆边界：": "memory-boundary",
  "记忆边界与写入三问：": "memory-boundary",
  "Skill 使用：": "skill-usage",
  "提请拍板：": "decision-briefing",
  "GLM 五问三查：": "glm-five-whys",
});
const LEGACY_TEMPLATES = [...new Set([...GOVERNANCE_P0, ...BASELINE_P0_VERSIONS.legacy])];

export function hashText(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

/** 规范化文本（全半角/空白/零宽差异归一），用于无标记旧库回退匹配与快照保护。 */
export function normalizeBaselineText(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function keyOf(text) {
  const s = String(text || "");
  const i = s.indexOf("：");
  return i > 0 ? s.slice(0, i + 1) : "";
}

function titleOf(text) {
  return String(text || "").split(/\r?\n/)[0].slice(0, 200);
}

function baselineIdOf(text) {
  const key = keyOf(text);
  return BASELINE_ID_BY_KEY[key] || "rule-" + hashText(normalizeBaselineText(text)).slice(0, 8);
}

/** 取指定版本基线组条目：{ version, baselineId, id(别名带版本), key, text, hash, normHash }。 */
export function baselineEntries(version = P0_BASELINE_VERSION) {
  const texts = BASELINE_P0_VERSIONS[version] || [];
  return texts.map((text) => {
    const baselineId = baselineIdOf(text);
    return { version, baselineId, id: version + ":" + baselineId, key: keyOf(text), text, hash: hashText(text), normHash: hashText(normalizeBaselineText(text)) };
  });
}

export function allBaselineEntries() {
  return Object.keys(BASELINE_P0_VERSIONS).flatMap((v) => baselineEntries(v));
}

/**
 * 基线归属（T103）：
 * - source=baseline 或带 baselineId → 基线（改写文本仍按 baselineId 血缘保护）；
 * - 无标记旧库 / cli / merge / user-approved：按历史/现行基线组规范化文本哈希匹配 → 基线；
 * - 仍未匹配 → 用户规则。
 */
export function resolveBaselineOwnership(rec) {
  const source = String((rec && rec.source) || "");
  const baselineId = String((rec && rec.baselineId) || "");
  const entries = allBaselineEntries();
  if (source === "user-migrated") return { owner: "user", reason: "user-migrated", baselineId: "", entry: null };
  const norm = hashText(normalizeBaselineText(rec && rec.text));
  if (baselineId) {
    const entry = entries.find((e) => e.baselineId === baselineId) || null;
    return { owner: "baseline", reason: "baseline-lineage", baselineId, entry };
  }
  if (source === "baseline") {
    const entry = entries.find((e) => e.normHash === norm) || null;
    return { owner: "baseline", reason: "source-baseline", baselineId: entry ? entry.baselineId : "", entry };
  }
  const entry = entries.find((e) => e.normHash === norm) || null;
  if (entry) return { owner: "baseline", reason: "fallback-norm-hash", baselineId: entry.baselineId, entry };
  const govText = GOVERNANCE_P0.find((t) => hashText(normalizeBaselineText(t)) === norm);
  if (govText) {
    const gkey = keyOf(govText);
    const gid = BASELINE_ID_BY_KEY[gkey] || "governance-template";
    return { owner: "baseline", reason: "fallback-governance-template", baselineId: gid, entry: { version: "governance-1.5.5", baselineId: gid, key: gkey, text: govText } };
  }
  return { owner: "user", reason: "no-baseline-match", baselineId: "", entry: null };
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
    const snapItems = items.map((r) => ({ id: String(r.id || ""), key: keyOf(r.text), text: r.text, priority: Number(r.priority) || 0, source: r.source || "", baselineId: r.baselineId || "", baselineVersion: r.baselineVersion || "", originBaselineId: r.originBaselineId || "", tags: Array.isArray(r.tags) ? r.tags : [] }));
    writeFileSync(file, JSON.stringify({ state, ruleIds: snapItems.map((r) => r.id), items: snapItems }, null, 2) + "\n");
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
 * 写入/升级预制基线（v3 6 条）：
 * - 全新安装（库内无 P0 规则）：写 6 条；
 * - 既有库（已有 P0 规则）：默认不应用，返回 P0_UPGRADE_CONFIRM_REQUIRED（保持原 P0 与 state 不变）；仅在用户确认后显式 allowExisting:true 升级；
 * - 已应用基线：lastAppliedHash 相同才替换；用户改过保留；tombstone 跳过。
 * 版本：BASELINE_VERSION=4 为 p0-baseline.json state 结构版本；P0_BASELINE_VERSION=v3 为基线内容版本（两者不同维度）。
 */
export async function applyBaseline(mem, { dataDir, now = Date.now(), source = "baseline", allowExisting = false, p0BudgetTokens } = {}) {
  const base = dataDir || mem.dataDir;
  const stateFile = join(base, "p0-baseline.json");
  const state = readJson(stateFile, {});
  const list = await mem.list({ scope: "global", limit: 300 });
  const items = (list.items || []).filter(isP0);
  if (items.length > 0 && allowExisting !== true) {
    if (String(state.p0BaselineVersion || "") === P0_BASELINE_VERSION) {
      return {
        ok: true,
        applied: false,
        noop: true,
        code: "P0_BASELINE_ALREADY_APPLIED",
        error: "",
        added: [],
        replaced: [],
        kept: items.map((r) => keyOf(r.text)),
        skipped: [],
        tombstones: [],
        backup: "",
        version: BASELINE_VERSION,
        p0BaselineVersion: P0_BASELINE_VERSION,
      };
    }
    return {
      ok: false,
      code: "P0_UPGRADE_CONFIRM_REQUIRED",
      error: "既有库 P0 基线升级需用户确认后显式应用（未确认保持原 P0/原标记）",
      applied: false,
      added: [],
      replaced: [],
      kept: items.map((r) => keyOf(r.text)),
      skipped: [],
      tombstones: [],
      backup: "",
      version: BASELINE_VERSION,
      p0BaselineVersion: String(state.p0BaselineVersion || ""),
    };
  }
  const byKey = (key) => items.find((r) => String(r.text || "").startsWith(key));
  // 旧库（无 v2 标记）显式升级前预检：存在用户改写/非旧模板的规则时禁止直接 applyBaseline，改为走候选确认+applyBaselineCandidate。
  if (!state.p0BaselineVersion && items.length > 0) {
    const conflicts = [];
    for (const text of BASELINE_P0) {
      const key = keyOf(text);
      if (!key) continue;
      const cur = byKey(key);
      if (!cur) continue;
      const curHash = hashText(cur.text);
      const exact = curHash === hashText(text);
      const legacyTpl = LEGACY_TEMPLATES.some((t) => t.startsWith(key) && curHash === hashText(t));
      if (!exact && !legacyTpl) conflicts.push(key);
    }
    if (conflicts.length) {
      return {
        ok: false,
        code: "P0_UPGRADE_USER_MODIFIED_CONFLICT",
        error: "既有库存在用户改写/非旧模板的 P0 规则，禁止经 applyBaseline 直接升级；请生成候选并经用户确认后用 applyBaselineCandidate 应用",
        conflicts,
        applied: false,
        added: [],
        replaced: [],
        kept: items.map((r) => keyOf(r.text)),
        skipped: [],
        tombstones: [],
        backup: "",
        version: BASELINE_VERSION,
        p0BaselineVersion: String(state.p0BaselineVersion || ""),
      };
    }
  }
  // 显式升级（旧库无 v2 标记）前预算预估：与新装/候选同口径（8 条新基线 + 保留的用户 P0）；超限拒绝并保持原状。
  let budget = null;
  if (items.length > 0 && !state.p0BaselineVersion) {
    budget = estimateCandidateBudget(items, P0_BASELINE_VERSION, p0BudgetTokens);
    if (budget.over) {
      return {
        ok: false,
        code: "P0_BUDGET_OVER",
        error: "基线升级后 P0 预算预估超限，拒绝应用并保持原状（不截断）",
        applied: false,
        added: [],
        replaced: [],
        kept: items.map((r) => keyOf(r.text)),
        skipped: [],
        tombstones: [],
        backup: "",
        budget,
        version: BASELINE_VERSION,
        p0BaselineVersion: String(state.p0BaselineVersion || ""),
      };
    }
  }
  const last = state.lastAppliedHash && typeof state.lastAppliedHash === "object" ? { ...state.lastAppliedHash } : {};
  const tombstones = new Set(Array.isArray(state.tombstones) ? state.tombstones : []);
  // 仅"当前版本已应用后缺失"才记墓碑（上方 state.version>=BASELINE_VERSION 分支处理）；
  // 旧库升级缺失的键一律按新增写入，不再用 hasLegacy 猜测用户删除（避免假墓碑）。
  const backup = backupState(base, state, items, now);
  const result = { ok: true, added: [], replaced: [], kept: [], skipped: [], tombstones: [], migrated: [], backup, budget };
  const audit = [];
  const at = new Date(now).toISOString();
  const version = P0_BASELINE_VERSION;
  const addBaseline = (extra) => mem.add({ text: extra.text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], ...extra, source: "baseline" });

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
    const baselineId = baselineIdOf(text);
    if (cur) {
      const curHash = hashText(cur.text);
      const isLegacyTemplate = LEGACY_TEMPLATES.some((t) => t.startsWith(key) && curHash === hashText(t));
      if (curHash === baseHash) {
        const tagged = cur.source === "baseline" && String(cur.baselineId || "") === baselineId && String(cur.baselineVersion || "") === version;
        if (!tagged) await mem.updateRecord(cur.id, { source: "baseline", baselineId, baselineVersion: version, title: titleOf(text) });
        result.kept.push(key);
        last[key] = baseHash;
        audit.push({ ts: at, action: "keep", key, source });
      } else if (isLegacyTemplate || (last[key] && last[key] === curHash)) {
        await mem.updateRecord(cur.id, { text, title: titleOf(text), source: "baseline", baselineId, baselineVersion: version });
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
    const legacyReused = legacyKey && BASELINE_P0.some((t) => keyOf(t) === legacyKey);
    if (legacyKey && !legacyReused) {
      const old = byKey(legacyKey);
      if (old) {
        const legacyTemplate = LEGACY_TEMPLATES.find((t) => t.startsWith(legacyKey));
        if (legacyTemplate && hashText(old.text) === hashText(legacyTemplate)) {
          // 先加新条目再删旧，崩溃最多重复、不丢失。
          const rec = await addBaseline({ text, source, baselineId, baselineVersion: version });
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
    }

    const rec = await addBaseline({ text, source, baselineId, baselineVersion: version });
    result.added.push(key);
    last[key] = baseHash;
    audit.push({ ts: at, action: "add", key, source, id: rec.id });
  }

  // 清理旧模板残留（仅当内容仍等于旧模板；用户改过的保留）。
  for (const legacyText of LEGACY_TEMPLATES) {
    const lk = keyOf(legacyText);
    if (!lk || BASELINE_P0.some((t) => t.startsWith(lk))) continue;
    const old = byKey(lk);
    if (!old) continue;
    if (hashText(old.text) === hashText(legacyText)) {
      await mem.forget(old.id);
      audit.push({ ts: at, action: "cleanup-legacy", key: lk, source });
    }
  }

  // 迁移未匹配的基线归属旧规则（改名键/旧模板/旧专属）：转 user-migrated + 原血缘 + legacy-baseline 标签并降为非 P0（priority=3）。
  result.migrated = (await downgradeUnmatchedBaselineRules(mem, { at, audit })).map((m) => m.originBaselineId);

  const next = {
    version: BASELINE_VERSION,
    p0BaselineVersion: version,
    appliedAt: at,
    lastAppliedHash: last,
    tombstones: [...tombstones],
  };
  writeAtomic(stateFile, JSON.stringify(next, null, 2) + "\n");
  appendAudit(base, audit);
  result.version = BASELINE_VERSION;
  result.p0BaselineVersion = version;
  return result;
}

/** 回滚：按备份恢复旧规则文本/来源/优先级/标签/state，并删除备份后新增的 P0 规则（ruleIds 差集）；旧格式备份无 ruleIds 时仅恢复不删除。 */
export async function rollbackBaseline(mem, { dataDir, to } = {}) {
  const base = dataDir || mem.dataDir;
  if (!to || !existsSync(to)) return { ok: false, error: "备份不存在" };
  const data = readJson(to, null);
  if (!data || !Array.isArray(data.items)) return { ok: false, error: "备份格式无效" };
  const list = await mem.list({ scope: "global", limit: 300 });
  const items = list.items || [];
  const restored = [];
  for (const row of data.items) {
    if (!row || !row.text) continue;
    const cur = row.id ? items.find((r) => String(r.id) === String(row.id)) : items.find((r) => String(r.text || "").startsWith(keyOf(row.text)));
    if (cur) {
      const patch = { text: row.text, title: titleOf(row.text) };
      for (const f of ["source", "baselineId", "baselineVersion", "originBaselineId"]) {
        if (typeof row[f] === "string") patch[f] = row[f];
      }
      if (Number.isFinite(Number(row.priority))) patch.priority = Number(row.priority);
      if (Array.isArray(row.tags)) patch.tags = row.tags;
      await mem.updateRecord(cur.id, patch);
    } else {
      await mem.add({
        ...(typeof row.id === "string" && row.id.startsWith("mem:") ? { reuseId: row.id } : {}),
        text: row.text,
        kind: "rule",
        scope: "global",
        priority: Number.isFinite(Number(row.priority)) ? Number(row.priority) : 0,
        tags: Array.isArray(row.tags) && row.tags.length ? row.tags : ["iron"],
        source: row.source || "baseline-rollback",
        ...(typeof row.baselineId === "string" && row.baselineId ? { baselineId: row.baselineId } : {}),
        ...(typeof row.baselineVersion === "string" && row.baselineVersion ? { baselineVersion: row.baselineVersion } : {}),
        ...(typeof row.originBaselineId === "string" && row.originBaselineId ? { originBaselineId: row.originBaselineId } : {}),
        allowLowValue: true,
      });
    }
    restored.push(keyOf(row.text));
  }
  const removed = [];
  if (Array.isArray(data.ruleIds)) {
    const keepIds = new Set(data.ruleIds.map(String));
    const after = await mem.list({ scope: "global", limit: 300 });
    for (const r of (after.items || []).filter(isP0)) {
      if (!keepIds.has(String(r.id))) {
        await mem.forget(r.id);
        removed.push(String(r.id));
      }
    }
  }
  if (data.state && typeof data.state === "object") {
    try {
      const stateFile = join(base, "p0-baseline.json");
      writeAtomic(stateFile, JSON.stringify(data.state, null, 2) + "\n");
    } catch {}
  }
  return { ok: true, restored, removed };
}

async function baselineRuleItems(mem) {
  const all = typeof mem.dumpAll === "function" ? await mem.dumpAll() : ((await mem.list({ scope: "global", limit: 500, includeDisabled: true })).items || []);
  return (Array.isArray(all) ? all : []).filter((x) => x && isIronRule(x) && String(x.scope || "global") === "global");
}

/**
 * 迁移未匹配的基线归属旧规则：不在新 8 条 key 的基线归属 P0 规则 → source=user-migrated、originBaselineId、legacy-baseline 标签、priority=3（移出 P0），
 * 并清空 baselineId/baselineVersion 残留字段；不静默删除记录。用于 applyBaseline 显式升级与 applyBaselineCandidate 两条路径（同口径）。
 */
async function downgradeUnmatchedBaselineRules(mem, { at = "", audit = [] } = {}) {
  const entries = baselineEntries(P0_BASELINE_VERSION);
  const byId = new Map(entries.map((e) => [e.baselineId, e]));
  const list = await mem.list({ scope: "global", limit: 300 });
  const strip = new Set(["iron", "rule", "p0", "铁律"]);
  const migrated = [];
  for (const r of list.items || []) {
    if (!isP0(r)) continue;
    const own = resolveBaselineOwnership(r);
    if (own.owner !== "baseline") continue;
    const e = byId.get(String(r.baselineId || ""));
    const proper = r.source === "baseline" && !!e && keyOf(r.text) === keyOf(e.text);
    if (proper) continue;
    const oldId = String(r.baselineId || own.baselineId || (own.entry && own.entry.baselineId) || "legacy-baseline");
    const nextTags = [...new Set([...(Array.isArray(r.tags) ? r.tags : []).filter((t) => !strip.has(String(t).toLowerCase())), "legacy-baseline"])].slice(0, 12);
    await mem.updateRecord(r.id, { source: "user-migrated", originBaselineId: oldId, tags: nextTags, priority: 3, baselineId: "", baselineVersion: "" });
    migrated.push({ id: r.id, originBaselineId: oldId, priority: 3, downgradedFromP0: true });
    audit.push({ ts: at, action: "user-migrated", id: r.id, originBaselineId: oldId, priority: 3 });
  }
  return migrated;
}

function snapshotRulesOf(items) {
  return (Array.isArray(items) ? items : []).map((r) => {
    const own = resolveBaselineOwnership(r);
    return {
      id: String(r.id || ""),
      source: String(r.source || ""),
      baselineId: String(r.baselineId || own.baselineId || ""),
      baselineVersion: String(r.baselineVersion || ""),
      key: keyOf(r.text),
      hash: hashText(String(r.text || "")),
      normHash: hashText(normalizeBaselineText(r.text)),
      text: String(r.text || ""),
      priority: Number(r.priority) || 0,
      disabled: r.disabled === true,
      owner: own.owner,
      ownerReason: own.reason,
      entryId: own.entry ? own.entry.baselineId : "",
    };
  });
}

/** 冻结基线规则快照（只读库内规则，写数据目录元数据 p0-baseline-snapshot.json；非记忆分片）。 */
export async function createBaselineSnapshot(mem, { dataDir, baselineVersion = P0_BASELINE_VERSION, capturedAt = new Date().toISOString(), persist = true } = {}) {
  const base = dataDir || mem.dataDir;
  const items = await baselineRuleItems(mem);
  const rules = snapshotRulesOf(items);
  const core = { schema: 1, capturedAt, baselineVersion, rules };
  const snapshotSha256 = hashText(JSON.stringify(core));
  const snapshot = { ...core, snapshotSha256 };
  const file = join(base, "p0-baseline-snapshot.json");
  if (persist) writeAtomic(file, JSON.stringify(snapshot, null, 2) + "\n");
  return { ok: true, snapshot, file, snapshotSha256 };
}

function computeBaselineDiff(rules, targetVersion) {
  const entries = baselineEntries(targetVersion);
  const items = [];
  for (const e of entries) {
    const hit = rules.find((r) => String(r.baselineId || "") === e.baselineId || hashText(normalizeBaselineText(r.text)) === e.normHash);
    if (!hit) { items.push({ id: e.baselineId, state: "missing" }); continue; }
    const same = hashText(normalizeBaselineText(hit.text)) === e.normHash;
    items.push({ id: e.baselineId, state: same ? "in-sync" : "changed", recordId: hit.id, from: hit.source || "" });
  }
  const oldOnly = [];
  for (const r of rules) {
    if (r.disabled === true) continue;
    const own = resolveBaselineOwnership(r);
    if (own.owner !== "baseline") continue;
    const matchedEntry = entries.find((e) => keyOf(r.text) === keyOf(e.text) || hashText(normalizeBaselineText(r.text)) === e.normHash);
    if (!matchedEntry) oldOnly.push({ recordId: r.id, from: r.source || "", baselineId: String(r.baselineId || (own.entry && own.entry.baselineId) || "legacy-baseline"), label: keyOf(r.text), action: "user-migrated", downgradeToPriority: 3, removedFromP0: true, legacyBaseline: true });
  }
  return { targetVersion, items, oldOnly, counts: { inSync: items.filter((i) => i.state === "in-sync").length, changed: items.filter((i) => i.state === "changed").length, missing: items.filter((i) => i.state === "missing").length, oldOnly: oldOnly.length } };
}

/** 候选预算（按 p0Check 同口径）：保留的非基线 P0 + 新基线 8 条（title 取文本首行）。 */
export function estimateCandidateBudget(rules = [], baselineVersion = P0_BASELINE_VERSION, p0BudgetTokens) {
  const cap = Number.isFinite(Number(p0BudgetTokens)) && Number(p0BudgetTokens) > 0 ? Number(p0BudgetTokens) : P0_BUDGET_TOKENS;
  let keptCost = 0;
  let keptRules = 0;
  for (const r of rules) {
    if (!r || r.disabled === true) continue;
    if (resolveBaselineOwnership(r).owner === "baseline") continue;
    keptRules++;
    const line = `- [铁律] ${String(r.title || "")}${r.text ? " :: " + String(r.text) : ""}`;
    keptCost += lineTokens(line);
  }
  let baselineCost = 0;
  const entries = baselineEntries(baselineVersion);
  for (const e of entries) {
    const title = String(e.text).split(/\r?\n/)[0].slice(0, 200);
    baselineCost += lineTokens(`- [铁律] ${title} :: ${e.text}`);
  }
  const total = keptCost + baselineCost;
  return { tokens: total, keptTokens: keptCost, baselineTokens: baselineCost, baselineRules: entries.length, keptRules, budget: cap, over: total > cap };
}

/** 生成候选/预览（M1 仅生成候选，不写真实记忆 P0）：冻结快照 + diff + 预算预估 + 候选元数据 p0-candidates.json；超限拒绝不截断。 */
export async function generateBaselineCandidate(mem, { dataDir, baselineVersion = P0_BASELINE_VERSION, capturedAt = new Date().toISOString(), persist = true, p0BudgetTokens } = {}) {
  const base = dataDir || mem.dataDir;
  const rules = await baselineRuleItems(mem);
  const budget = estimateCandidateBudget(rules, baselineVersion, p0BudgetTokens);
  if (budget.over) return { ok: false, code: "P0_BUDGET_OVER", error: "候选新基线预算超限，拒绝应用并保持原状（不截断）", budget };
  const snap = await createBaselineSnapshot(mem, { dataDir: base, baselineVersion, capturedAt, persist });
  const diff = computeBaselineDiff(rules, baselineVersion);
  const candidate = { schema: 1, generatedAt: capturedAt, baselineVersion, snapshotSha256: snap.snapshotSha256, diff, budget, applied: false, appliedAt: null, status: "preview" };
  const file = join(base, "p0-candidates.json");
  if (persist) writeAtomic(file, JSON.stringify(candidate, null, 2) + "\n");
  return { ok: true, snapshot: snap.snapshot, snapshotSha256: snap.snapshotSha256, snapshotFile: snap.file, candidate, candidateFile: file, budget, diff };
}

export function readBaselineCandidate(dataDir) {
  return readJson(join(String(dataDir || ""), "p0-candidates.json"), null);
}

/**
 * 应用已确认的基线候选（T806 原子能力，M1 仅引擎+沙盒测试，不写真实库）：
 * 需用户显式 confirmed:true；校验候选快照与当前库规则一致（不一致→CANDIDATE_STALE 预确认失效）；应用前预算复核（超限→P0_BUDGET_OVER 不截断）；
 * 写 8 条 source=baseline/baselineId/baselineVersion=v2；旧基线不在新 8 条内转 source=user-migrated + originBaselineId + legacy-baseline 标签并降为 P3（不再占 P0 预算/不与新基线同义重复）；
 * 写 p0BaselineVersion=v2；更新候选 applied=true；备份可 rollbackBaseline；应用后复核守卫并返回回执。
 */
export async function applyBaselineCandidate(mem, { dataDir, confirmed = false, confirmedBy = "", expectedSnapshotSha = "", now = Date.now(), p0BudgetTokens } = {}) {
  const base = dataDir || mem.dataDir;
  const candidate = readBaselineCandidate(base);
  const snap = readJson(join(base, "p0-baseline-snapshot.json"), null);
  if (!candidate || !snap || !Array.isArray(snap.rules)) return { ok: false, code: "CANDIDATE_MISSING", error: "缺候选或基线快照，请先重新冻结并生成候选" };
  if (confirmed !== true) return { ok: false, code: "CONFIRM_REQUIRED", error: "应用 P0 候选需用户明确确认（confirmed:true）" };
  if (expectedSnapshotSha && String(expectedSnapshotSha) !== String(candidate.snapshotSha256)) return { ok: false, code: "SNAPSHOT_MISMATCH", error: "确认时的快照哈希与候选不一致，请重新冻结/生成候选并重新确认" };
  if (String(candidate.snapshotSha256 || "") !== String(snap.snapshotSha256 || "")) return { ok: false, code: "CANDIDATE_STALE", error: "候选快照与当前快照文件不一致，预确认失效；请重新冻结/生成候选并重新确认" };
  const items = await baselineRuleItems(mem);
  const currentRules = snapshotRulesOf(items);
  if (JSON.stringify(currentRules) !== JSON.stringify(snap.rules)) return { ok: false, code: "CANDIDATE_STALE", error: "当前库规则与候选快照不一致，预确认失效；请重新冻结/生成候选并重新确认", expectedSnapshotSha: candidate.snapshotSha256 };
  const version = String(candidate.baselineVersion || P0_BASELINE_VERSION);
  const budget = estimateCandidateBudget(items, version, p0BudgetTokens);
  if (budget.over) return { ok: false, code: "P0_BUDGET_OVER", error: "应用前预算复核超限，拒绝应用并保持原状（不截断）", budget };
  const stateFile = join(base, "p0-baseline.json");
  const state = readJson(stateFile, {});
  const backup = backupState(base, state, items, now);
  const at = new Date(now).toISOString();
  const entries = baselineEntries(version);
  const added = [];
  const replaced = [];
  const kept = [];
  const audit = [];
  const usedIds = new Set();
  for (const e of entries) {
    const label = keyOf(e.text);
    let cur = items.find((r) => String(r.baselineId || "") === e.baselineId && !usedIds.has(String(r.id)));
    if (!cur) cur = items.find((r) => !usedIds.has(String(r.id)) && resolveBaselineOwnership(r).owner === "baseline" && keyOf(r.text) === label);
    if (cur) {
      usedIds.add(String(cur.id));
      const already = String(cur.text) === e.text && cur.source === "baseline" && String(cur.baselineId || "") === e.baselineId && String(cur.baselineVersion || "") === version;
      if (already) {
        kept.push(label);
        audit.push({ ts: at, action: "keep", key: label, id: cur.id });
      } else {
        await mem.updateRecord(cur.id, { text: e.text, title: titleOf(e.text), source: "baseline", baselineId: e.baselineId, baselineVersion: version });
        replaced.push(label);
        audit.push({ ts: at, action: "replace", key: label, id: cur.id });
      }
      continue;
    }
    const rec = await mem.add({ text: e.text, kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "baseline", baselineId: e.baselineId, baselineVersion: version });
    added.push(label);
    audit.push({ ts: at, action: "add", key: label, id: rec.id });
  }
  const migrated = await downgradeUnmatchedBaselineRules(mem, { at, audit });
  const lastAppliedHash = {};
  for (const e of entries) lastAppliedHash[keyOf(e.text)] = e.hash;
  const nextState = { version: BASELINE_VERSION, p0BaselineVersion: version, appliedAt: at, lastAppliedHash, tombstones: Array.isArray(state.tombstones) ? state.tombstones : [] };
  writeAtomic(stateFile, JSON.stringify(nextState, null, 2) + "\n");
  // 应用后守卫复核；若失败自动回滚到应用前备份，不把半应用状态留给调用方。
  const guard = await checkBaselineGuard(mem, { dataDir: base });
  if (guard.ok !== true) {
    const rb = await rollbackBaseline(mem, { dataDir: base, to: backup });
    appendAudit(base, [...audit, { ts: at, action: "apply-guard-failed-rollback", rolledBack: rb.ok === true, removed: rb.removed || [], snapshotSha256: candidate.snapshotSha256 }]);
    return { ok: false, code: "APPLY_GUARD_FAILED_ROLLED_BACK", error: "应用后守卫复核失败，已尝试自动回滚到应用前备份", applied: false, rolledBack: rb.ok === true, removed: rb.removed || [], guard, backup, added, replaced, kept, migrated, budget };
  }
  const candFile = join(base, "p0-candidates.json");
  writeAtomic(candFile, JSON.stringify({ ...candidate, applied: true, appliedAt: at, appliedBy: String(confirmedBy || "user") }, null, 2) + "\n");
  appendAudit(base, [...audit, { ts: at, action: "apply-candidate", baselineVersion: version, snapshotSha256: candidate.snapshotSha256 }]);
  return { ok: true, applied: true, appliedAt: at, backup, added, replaced, kept, migrated, budget, snapshotSha256: candidate.snapshotSha256, confirmedBy: String(confirmedBy || ""), guard };
}

function matchControlRule(rules, control) {
  if (control.id) {
    const byId = rules.find((r) => String(r.id) === String(control.id));
    if (byId) return byId;
  }
  if (control.baselineId) {
    const byB = rules.find((r) => String(r.baselineId || "") === String(control.baselineId));
    if (byB) return byB;
  }
  if (control.normHash) {
    const byH = rules.find((r) => hashText(normalizeBaselineText(r.text)) === control.normHash);
    if (byH) return byH;
  }
  return null;
}

/**
 * 运行时基线守卫（纯函数输入；由 p0Check/checkBaselineGuard 调用）：
 * - 有 p0BaselineVersion 标记→marked 严格；无标记且有规则→既有库 legacy（快照/内置历史组旧守卫严格 + 新 8 条 baselineDiff warning）；
 *   无标记且无规则→uninitialized（不误报 missing）。
 * - 快照/内置条目按 id/血缘→规范化文本哈希与库内规则逐条匹配；无匹配→missing（含无 baselineId 旧规则删除检测）；禁用/索引缺失/stale→fail。
 */
export function evaluateBaselineGuard({ allRules = [], index = [], dataDir } = {}) {
  const all = Array.isArray(allRules) ? allRules : [];
  const rules = all.filter((r) => r && (isIronRule(r) || (r.disabled === true && isP0(r))) && String(r.scope || "global") === "global");
  const state = readJson(join(String(dataDir || ""), "p0-baseline.json"), {});
  const snapRaw = readJson(join(String(dataDir || ""), "p0-baseline-snapshot.json"), null);
  const snapshot = snapRaw && Array.isArray(snapRaw.rules) ? snapRaw : null;
  const ruleMarkedVersion = (rules.find((r) => r.baselineVersion) || {}).baselineVersion || "";
  const marked = String(state.p0BaselineVersion || ruleMarkedVersion || "");
  const mode = marked ? "marked" : rules.length ? "legacy" : "uninitialized";
  const targetVersion = marked || P0_BASELINE_VERSION;
  const idx = (Array.isArray(index) ? index : []).map(String);
  if (mode === "uninitialized") {
    return { ok: true, state: "uninitialized", baselineVersion: targetVersion, snapshotUsed: false, strictActive: false, missing: [], disabled: [], indexMissing: [], stale: [], baselineDiff: null };
  }
  const hasBaselineRules = rules.some((r) => resolveBaselineOwnership(r).owner === "baseline");
  let controls = null;
  let snapshotUsed = false;
  if (mode === "marked") {
    controls = baselineEntries(targetVersion).map((e) => ({ id: "", baselineId: e.baselineId, normHash: e.normHash, label: keyOf(e.text) }));
  } else {
    if (snapshot) {
      const baseRules = snapshot.rules.filter((r) => r && r.owner === "baseline");
      if (baseRules.length) {
        snapshotUsed = true;
        controls = baseRules.map((r) => ({ id: r.id, baselineId: r.baselineId || "", normHash: r.normHash || hashText(normalizeBaselineText(r.text)), label: keyOf(r.text) || r.baselineId || r.id }));
      }
    }
    if (!controls) {
      controls = baselineEntries("legacy").map((e) => ({ id: "", baselineId: e.baselineId, normHash: e.normHash, label: keyOf(e.text) }));
    }
  }
  const missing = [];
  const disabled = [];
  const indexMissing = [];
  for (const c of controls) {
    const hit = matchControlRule(rules, c);
    if (!hit) { missing.push(c.label || c.baselineId); continue; }
    if (hit.disabled === true) { disabled.push(c.label || hit.id); continue; }
    if (!idx.includes(String(hit.id))) indexMissing.push(String(hit.id));
  }
  const stale = idx.filter((id) => {
    const rec = rules.find((r) => String(r.id) === id) || all.find((r) => r && String(r.id) === id);
    return !rec || !isIronRule(rec) || rec.disabled === true;
  });
  const baselineDiff = mode === "legacy" ? computeBaselineDiff(rules, targetVersion) : null;
  const strictActive = mode === "marked" ? true : mode === "legacy" ? snapshotUsed || hasBaselineRules : false;
  const rawOk = missing.length === 0 && disabled.length === 0 && indexMissing.length === 0 && stale.length === 0;
  // 普通自定义库（无基线归属规则且无快照）不启用严格校验：ok 不受未启用严格校验的 missing 影响；诊断字段仍保留。
  const ok = strictActive ? rawOk : true;
  return { ok, rawOk, state: mode, baselineVersion: targetVersion, snapshotUsed, strictActive, hasBaselineRules, missing, disabled, indexMissing, stale, baselineDiff };
}

export async function checkBaselineGuard(mem, { dataDir } = {}) {
  const all = typeof mem.dumpAll === "function" ? await mem.dumpAll() : ((await mem.list({ scope: "global", limit: 500, includeDisabled: true })).items || []);
  const rawIndex = await mem.store.get("meta:rules");
  const index = Array.isArray(rawIndex) ? rawIndex.filter((x) => typeof x === "string") : [];
  return evaluateBaselineGuard({ allRules: all, index, dataDir: dataDir || mem.dataDir });
}
