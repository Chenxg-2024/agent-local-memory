// 1.5.5 记忆导入/导出传输层：三格式解析、导出、普通导入净化、项目归属。
// 设计约束：不直接碰 HTTP；P0 计划/池操作在 B2 扩展；所有写入仍走 mem.add。
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportBundle, readBundle } from "./bundle.mjs";
import { makeTempDir } from "./paths.mjs";
import { compareIronRules, isIronRule } from "./iron-rule.mjs";
import { addPendingCandidate, countPending, P0_PENDING_MAX } from "./p0-candidates.mjs";
import { estimateTokens, lineTokens, P0_BUDGET_TOKENS } from "./p0-budget.mjs";
import { renderP0Lines } from "./p0-render.mjs";
import { p0LowValueReason } from "./priority-policy.mjs";

export const IMPORT_FORMAT = "agent-local-memory";
export const IMPORT_VERSION = 1;
export const MAX_IMPORT_TEXT = 4000;
export const MAX_IMPORT_TITLE = 200;
export const MAX_IMPORT_TAGS = 12;
export const MAX_IMPORT_RECORDS = 50000;
const GOVERNANCE_TAGS = new Set([
  "iron",
  "rule",
  "铁律",
  "p0",
  "pinned",
  "p0-conflict-candidate",
  "p0-superseded",
  "p0-merged",
  "user-original",
]);
const KINDS = new Set(["fact", "user", "tool", "note"]);
const SCOPES = new Set(["global", "project"]);

function clamp(s, n) {
  const t = String(s == null ? "" : s);
  return t.length > n ? t.slice(0, n) : t;
}
function firstLine(text) {
  return String(text || "").split(/\r?\n/).find((x) => x.trim()) || "";
}
function safeTs(ts) {
  const n = Number(ts);
  const min = Date.UTC(2000, 0, 1);
  const max = Date.UTC(2100, 0, 1);
  return Number.isFinite(n) && n >= min && n <= max ? n : Date.now();
}
function asTags(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((t) => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, MAX_IMPORT_TAGS)
    .map((t) => clamp(t, 40));
}
function isDisabled(r) {
  return r && (r.disabled === true || r.enabled === false || r.deleted === true);
}
function isPinned(r) {
  const tags = Array.isArray(r && r.tags) ? r.tags.map((t) => String(t).toLowerCase()) : [];
  return (r && r.pinned === true) || tags.includes("pinned") || String((r && r.source) || "") === "user-original";
}

/** 导出范围筛选：project=当前项目含全局；global=仅全局；all=全部。排除 disabled/pinned。 */
export function selectExportRecords(records, { scope = "project", projectId = "", includePinned = false } = {}) {
  const list = Array.isArray(records) ? records : [];
  const out = [];
  let pinnedSkipped = 0;
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    if (isDisabled(r)) continue;
    if (isPinned(r)) {
      if (!includePinned) {
        pinnedSkipped++;
        continue;
      }
    }
    const isGlobal = r.scope === "global";
    if (scope === "global" && !isGlobal) continue;
    if (scope === "project" && !isGlobal && projectId && r.projectID !== projectId) continue;
    out.push(r);
  }
  out.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0) || String(a.id).localeCompare(String(b.id)));
  return { records: out, pinnedSkipped };
}

function exportRecord(r) {
  return {
    id: r.id,
    ts: r.ts,
    scope: r.scope,
    projectID: r.projectID,
    projectName: r.projectName || "",
    kind: r.kind,
    priority: r.priority,
    title: r.title,
    text: r.text,
    tags: r.tags || [],
    source: r.source || "",
    agents: r.agents || [],
    updatedAt: r.updatedAt || 0,
  };
}

/** JSON envelope v1。 */
export function toJson(records, meta = {}) {
  const list = (records || []).map(exportRecord);
  return JSON.stringify(
    {
      format: IMPORT_FORMAT,
      version: IMPORT_VERSION,
      exportedAt: new Date().toISOString(),
      scope: meta.scope || "project",
      project: { id: meta.projectId || "", name: meta.projectName || "" },
      count: list.length,
      records: list,
    },
    null,
    2,
  );
}

/** Markdown：HTML 注释携带元数据，人读友好。 */
export function toMarkdown(records, meta = {}) {
  const list = (records || []).map(exportRecord);
  const lines = [
    "# agent-memory 导出",
    "",
    "- 导出时间：" + new Date().toISOString(),
    "- 范围：" + (meta.scope || "project"),
    "- 条目：" + list.length,
    "",
    '<!-- alm-export ' +
      JSON.stringify({
        format: "agent-memory-md",
        version: IMPORT_VERSION,
        exportedAt: new Date().toISOString(),
        scope: meta.scope || "project",
        count: list.length,
      }) +
      " -->",
    "",
  ];
  for (const r of list) {
    lines.push("## " + (r.title || firstLine(r.text) || "记录"));
    lines.push("");
    lines.push(
      "<!-- alm-record " +
        JSON.stringify({
          id: r.id,
          ts: r.ts,
          kind: r.kind,
          scope: r.scope,
          priority: r.priority,
          tags: r.tags,
          projectID: r.projectID,
          projectName: r.projectName,
        }) +
        " -->",
    );
    lines.push("");
    lines.push(String(r.text || ""));
    lines.push("");
    lines.push("---");
    lines.push("");
  }
  return lines.join("\n");
}

/** ZIP：复用 bundle v2，manifest.source 标记 GUI。 */
export function toBundleZip(mem, outPath, records, meta = {}) {
  return exportBundle(mem, outPath, (records || []).map(exportRecord), {
    source: meta.source || "agent-memory-gui",
  });
}

/** 字节嗅探优先，扩展名兜底。 */
export function detectFormat(bytes, filename = "") {
  let b;
  if (bytes instanceof Uint8Array) b = bytes;
  else if (typeof bytes === "string") b = new Uint8Array(Array.from(bytes, (c) => c.codePointAt(0) & 255));
  else b = new Uint8Array(0);
  if (b.length >= 4 && b[0] === 80 && b[1] === 75 && b[2] === 3 && b[3] === 4) return "zip";
  let text = "";
  try {
    text = new TextDecoder("utf-8").decode(b).trimStart();
  } catch {
    text = String(bytes || "").trimStart();
  }
  if (text.charCodeAt(0) === 65279) text = text.slice(1);
  if (text.startsWith("{") || text.startsWith("[")) return "json";
  if (/\.(md|markdown)$/i.test(String(filename || ""))) return "md";
  return text ? "md" : "unknown";
}

/** 解析 JSON：envelope 或裸数组。 */
export function parseJsonImport(text) {
  const warnings = [];
  let raw;
  try {
    raw = JSON.parse(String(text || ""));
  } catch (e) {
    throw new Error("JSON 解析失败：" + String(e.message || e));
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.format && raw.format !== IMPORT_FORMAT) warnings.push("未知 format：" + raw.format);
    if (Number(raw.version) > IMPORT_VERSION) warnings.push("版本较新：" + raw.version);
    raw = Array.isArray(raw.records) ? raw.records : [];
  }
  if (!Array.isArray(raw)) throw new Error("JSON 顶层必须是对象或数组");
  return { format: "json", version: Number(IMPORT_VERSION), records: raw, warnings };
}

/** 解析本系统 Markdown + 普通 Markdown。 */
export function parseMarkdownImport(text) {
  const bom = String.fromCharCode(65279);
  const src = String(text || "").startsWith(bom) ? String(text || "").slice(1) : String(text || "");
  const warnings = [];
  const records = [];
  const blocks = [...src.matchAll(/<!--\s*alm-record\s+(\{[\s\S]*?\})\s*-->/g)];
  if (blocks.length) {
    for (let i = 0; i < blocks.length; i++) {
      let meta = {};
      try {
        meta = JSON.parse(blocks[i][1]);
      } catch {
        warnings.push("alm-record 元数据坏块，已跳过");
        continue;
      }
      const start = blocks[i].index + blocks[i][0].length;
      const end = i + 1 < blocks.length ? blocks[i + 1].index : src.length;
      let body = src.slice(start, end).replace(/\n---\s*\n?/g, "\n").trim();
      body = body.replace(/^#+\s+.*$/gm, "").trim();
      records.push({ ...meta, text: body, kind: meta.kind || "note", scope: meta.scope || "project" });
    }
    return { format: "md", version: Number(IMPORT_VERSION), records, warnings };
  }
  const sections = src.split(/^##\s+/m).map((x) => x.trim()).filter(Boolean);
  if (sections.length > 1) {
    for (const sec of sections) {
      const nl = sec.indexOf("\n");
      const title = nl >= 0 ? sec.slice(0, nl).trim() : sec.trim();
      const body = nl >= 0 ? sec.slice(nl + 1).trim() : "";
      records.push({ title, text: body || title, kind: "note", scope: "project" });
    }
  } else {
    for (const part of src.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean)) {
      records.push({ text: part, kind: "note", scope: "project" });
    }
  }
  return { format: "md", version: Number(IMPORT_VERSION), records, warnings };
}

/** 解析 bundle ZIP。 */
export function parseBundleImport(path) {
  const { manifest, records } = readBundle(path);
  return {
    format: "zip",
    version: Number(manifest.version || 0),
    manifest,
    records,
    warnings: Number(manifest.version) > 2 ? ["bundle 版本较新"] : [],
  };
}

/** 统一解析入口；ZIP 字节落临时文件后立即删除。 */
export function parseImport(bytes, filename = "") {
  const format = detectFormat(bytes, filename);
  if (format === "unknown") throw new Error("无法识别文件格式");
  if (format === "json") return parseJsonImport(new TextDecoder("utf-8").decode(bytes));
  if (format === "md") return parseMarkdownImport(new TextDecoder("utf-8").decode(bytes));
  if (format === "zip") {
    const dir = makeTempDir("plugin", "import");
    const file = join(dir, "bundle.zip");
    try {
      writeFileSync(file, bytes instanceof Uint8Array ? bytes : new Uint8Array(0));
      return parseBundleImport(file);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
  throw new Error("无法识别文件格式：" + format);
}

/** P0 识别：priority=0 或“全局 fact + 治理标签”。 */
export function detectP0Records(records) {
  const list = Array.isArray(records) ? records : [];
  const p0 = [];
  const normal = [];
  for (const r of list) {
    if (r && (Number(r.priority) === 0 || isIronRule(r))) p0.push(r);
    else normal.push(r);
  }
  return { p0, normal };
}

/** 项目归属四段解析：projectID → projectName → project:<name> → 当前项目。 */
export function resolveImportProject(record, projects = {}, fallback = { id: "", name: "" }) {
  const meta = projects && typeof projects === "object" ? projects : {};
  if (!record || record.scope === "global") return { scope: "global", projectID: "global", projectName: "" };
  const byId = meta[String(record.projectID || "")];
  if (byId) return { scope: "project", projectID: String(record.projectID), projectName: String(byId.projectName || byId.alias || byId.path || "") };
  if (record.projectName) {
    const hit = Object.entries(meta).find(([, v]) => v && (String(v.projectName || "") === String(record.projectName) || String(v.alias || "") === String(record.projectName)));
    if (hit) return { scope: "project", projectID: hit[0], projectName: String(record.projectName) };
  }
  const tag = (Array.isArray(record.tags) ? record.tags : []).find((t) => /^project:/i.test(String(t)));
  if (tag) {
    const name = String(tag).slice(String("project:").length);
    if (name === "global") return { scope: "global", projectID: "global", projectName: "" };
    const hit = Object.entries(meta).find(([, v]) => v && (String(v.projectName || "") === name || String(v.alias || "") === name));
    if (hit) return { scope: "project", projectID: hit[0], projectName: name };
  }
  return { scope: "project", projectID: String(fallback.id || ""), projectName: String(fallback.name || "") };
}

/** 普通导入净化：剥治理标签、固定 P4、忽略 priority、截断计数。 */
export function sanitizeImportRecords(records, { projects = {}, fallback = {}, mode = "standard" } = {}) {
  const list = Array.isArray(records) ? records : [];
  const out = [];
  const skipped = { invalid: 0, disabled: 0 };
  const stats = { total: list.length, valid: 0, invalid: 0, truncated: 0, tagsStripped: 0, priorityIgnored: 0 };
  for (const r of list) {
    if (!r || typeof r !== "object") {
      stats.invalid++;
      skipped.invalid++;
      continue;
    }
    if (isDisabled(r)) {
      skipped.disabled++;
      continue;
    }
    const rawText = String(r.text == null ? "" : r.text);
    if (!rawText.trim()) {
      stats.invalid++;
      continue;
    }
    const text = clamp(rawText, MAX_IMPORT_TEXT);
    if (text.length < rawText.length) stats.truncated++;
    const title = clamp(String(r.title || firstLine(rawText) || "").trim(), MAX_IMPORT_TITLE);
    const tags = [];
    for (const t of asTags(r.tags)) {
      const low = String(t).toLowerCase();
      if (GOVERNANCE_TAGS.has(low)) {
        stats.tagsStripped++;
        continue;
      }
      if (!tags.includes(t)) tags.push(t);
    }
    if (Number(r.priority) !== 4) stats.priorityIgnored++;
    const owner = resolveImportProject(r, projects, fallback);
    out.push({
      text,
      title,
      kind: KINDS.has(r.kind) ? r.kind : "note",
      scope: SCOPES.has(owner.scope) ? owner.scope : "project",
      projectID: owner.projectID,
      projectName: owner.projectName,
      priority: mode === "standard" ? 4 : Number(r.priority) === 0 ? 0 : 4,
      tags,
      ts: safeTs(r.ts),
      source: "import",
    });
  }
  stats.valid = out.length;
  return { records: out, stats, warnings: skipped.disabled ? ["停用记录已跳过：" + skipped.disabled] : [] };
}

/** 报告：预览/应用共用（全文在 p0.entries）。 */
export function buildImportReport({ format, mode, stats, p0, warnings = [], source = "preview" }) {
  return {
    format,
    mode,
    source,
    stats,
    p0: p0 || null,
    warnings: warnings || [],
    generatedAt: new Date().toISOString(),
  };
}

/** P0 导入规划：只读，与现有 P0 逐条比较。 */
export async function planP0Import(mem, p0Records, opts = {}) {
  const list = Array.isArray(p0Records) ? p0Records : [];
  const ruleIds = (await mem.store.get("meta:rules")) || [];
  const existing = [];
  for (const id of ruleIds) {
    if (typeof id !== "string") continue;
    const r = await mem.store.get(id);
    if (r && !r.disabled) existing.push(r);
  }
  const pool = await countPending(mem);
  const plan = {
    detected: list.length,
    existingP0: existing.length,
    pool,
    poolFull: pool >= P0_PENDING_MAX,
    direct: [],
    similar: [],
    duplicate: [],
    conflict: [],
  };
  for (const r of list) {
    let best = null;
    for (const old of existing) {
      const c = compareIronRules(old.text || "", r.text || "");
      if (!best || c.similarity > best.similarity) best = { old, ...c };
    }
    const sim = best ? best.similarity : 0;
    const item = { record: r, match: best };
    if (!best || sim < 0.70) plan.direct.push(item);
    else if (sim < 0.85) plan.similar.push(item);
    else if (best.relation === "same") plan.duplicate.push(item);
    else plan.conflict.push(item);
  }
  return plan;
}

/** P0 导入执行：direct/similar 直接生效；duplicate/conflict 进暂存或按池满降级。 */
export async function applyP0Plan(mem, plan, onProgress) {
  const stats = { written: 0, skipped: 0, pending: 0, pendingDuplicates: 0, pendingConflicts: 0, merged: 0, poolFullSkipped: 0, lowValueDowngraded: 0 };
  const lowValue = [];
  const total =
    (plan.direct ? plan.direct.length : 0) +
    (plan.similar ? plan.similar.length : 0) +
    (plan.duplicate ? plan.duplicate.length : 0) +
    (plan.conflict ? plan.conflict.length : 0);
  let done = 0;
  const addP0 = async (rec) => {
    const title = String(rec.title || rec.text || "").slice(0, MAX_IMPORT_TITLE);
    const lowReason = rec && rec.lowValueManual === true ? "人工标记为低价值内容" : p0LowValueReason(rec && rec.text, title);
    if (lowReason) {
      // 联合终稿 v3：低价值 P0 导入不静默按 P0 写入、不丢弃——仍写入但降为 P6 并移除铁律/治理标签，结果逐条列明。
      const rawTags = Array.isArray(rec.tags) ? rec.tags : [];
      const tags = rawTags.filter((t) => !GOVERNANCE_TAGS.has(String(t).toLowerCase())).slice(0, 12);
      const out = await mem.add({
        text: String(rec.text || ""),
        title,
        kind: "fact",
        scope: rec.scope === "global" ? "global" : "project",
        priority: 6,
        tags,
        skipRuleScan: true,
        deferEmbed: true,
      });
      stats.lowValueDowngraded++;
      lowValue.push({ id: (out && out.id) || "", title, reason: lowReason, priority: 6, skipped: !!(out && out.skipped) });
      if (out && out.skipped) stats.skipped++;
      else stats.written++;
      return out;
    }
    const out = await mem.add({
      text: String(rec.text || ""),
      title,
      kind: "fact",
      scope: rec.scope === "global" ? "global" : "project",
      priority: 0,
      tags: ["iron", ...(Array.isArray(rec.tags) ? rec.tags : [])],
      skipRuleScan: true,
      deferEmbed: true,
    });
    if (out && out.skipped) stats.skipped++;
    else stats.written++;
    return out;
  };
  for (const item of plan.direct || []) {
    await addP0(item.record);
    done++;
    onProgress && onProgress("write", done, total);
  }
  for (const item of plan.similar || []) {
    await addP0(item.record);
    done++;
    onProgress && onProgress("write", done, total);
  }
  for (const item of plan.duplicate || []) {
    if (plan.poolFull) {
      const old = item.match && item.match.old;
      if (old) {
        const tags = [...new Set([...(Array.isArray(old.tags) ? old.tags : []), ...(Array.isArray(item.record.tags) ? item.record.tags : [])])].slice(0, 12);
        await mem.store.transaction((tx) => tx.set(old.id, { ...old, tags, updatedAt: Date.now() }));
        stats.merged++;
      } else stats.skipped++;
    } else {
      const p = await addPendingCandidate(mem, {
        text: item.record.text,
        title: item.record.title,
        relation: "duplicate",
        matchId: item.match && item.match.old ? item.match.old.id : "",
        similarity: item.match ? item.match.similarity : 0,
        protected: !!(item.match && item.match.old && (item.match.old.pinned === true || item.match.old.source === "user-original")),
        tags: item.record.tags,
        scope: item.record.scope,
        projectID: item.record.projectID,
        projectName: item.record.projectName,
      });
      if (p.ok && !p.skipped) {
        stats.pending++;
        stats.pendingDuplicates++;
      } else stats.skipped++;
    }
    done++;
    onProgress && onProgress("pending", done, total);
  }
  for (const item of plan.conflict || []) {
    if (plan.poolFull) {
      stats.poolFullSkipped++;
      stats.skipped++;
    } else {
      const p = await addPendingCandidate(mem, {
        text: item.record.text,
        title: item.record.title,
        relation: "conflict",
        matchId: item.match && item.match.old ? item.match.old.id : "",
        similarity: item.match ? item.match.similarity : 0,
        protected: !!(item.match && item.match.old && (item.match.old.pinned === true || item.match.old.source === "user-original")),
        tags: item.record.tags,
        scope: item.record.scope,
        projectID: item.record.projectID,
        projectName: item.record.projectName,
      });
      if (p.ok && !p.skipped) {
        stats.pending++;
        stats.pendingConflicts++;
      } else stats.skipped++;
    }
    done++;
    onProgress && onProgress("pending", done, total);
  }
  return { ...stats, lowValue };
}

/** 预算估算：调用注入侧唯一实现 renderP0Lines，不复制逻辑。 */
export function estimateP0Injection(records, opts = {}) {
  const rendered = renderP0Lines(records || [], opts);
  const included = Number(rendered.included) || 0;
  const total = Number(rendered.total) || (records || []).length;
  const notInjected = included < (records || []).length ? (records || []).slice(included) : [];
  return {
    tokens: rendered.tokens,
    total,
    included,
    over: rendered.over,
    budget: rendered.budget,
    lines: rendered.lines || [],
    notInjected,
  };
}

export const __transferTestHooks = { GOVERNANCE_TAGS, isPinned };
