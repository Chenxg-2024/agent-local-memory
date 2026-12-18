// 1.5.5 Agent 驱动巡检：CLI 生成任务，宿主 agent 用自身模型审阅，CLI 收结果。
// 本模块不调用任何模型、不读取任何密钥；只做确定性采集、任务落盘、结果校验。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, copyFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { auditLog } from "./audit.mjs";
import { redactText } from "./redact.mjs";
import { detectHosts, resolveReviewer } from "./host-model.mjs";

export const TASK_SCHEMA = "agent-memory.patrol.task/v1";
export const RESULT_SCHEMA = "agent-memory.patrol.result/v1";
export const MAX_CANDIDATES = 50;
export const MAX_TASK_BYTES = 512 * 1024;
export const MAX_FINDINGS = 500;
export const MAX_SUBMIT_BYTES = 1024 * 1024;
export const MAX_PENDING_TASKS = 20;
export const DEFAULT_LIMIT = 30;
export const DEFAULT_SINCE = "7d";
export const TASK_ID_RE = /^patrol-\d{8}-\d{6}-[a-z0-9]{4}$/;
export const FINDING_CODES = Object.freeze(["DUP", "CONFLICT", "STALE", "MISFILED", "FORMAT", "OTHER"]);
export const SEVERITIES = Object.freeze(["low", "medium", "high"]);
const KIND_VALUES = Object.freeze(["fact", "user", "tool", "note"]);
const SEVERITY_RANK = { low: 0, medium: 1, high: 2 };

const _s = (...c) => String.fromCharCode(...c);
const SECRET_PATTERNS = [
  new RegExp("\\b" + _s(115, 107) + "-[A-Za-z0-9_-]{16,}\\b", "g"),
  new RegExp("\\b" + _s(66, 101, 97, 114, 101, 114) + "\\s+[A-Za-z0-9._-]{16,}\\b", "g"),
  new RegExp("\\b" + _s(65, 75, 73, 65) + "[0-9A-Z]{16}\\b", "g"),
  new RegExp("\\b" + _s(103, 104, 112, 95) + "[A-Za-z0-9]{20,}\\b", "g"),
  new RegExp("-----BEGIN [A-Z ]*" + _s(80, 82, 73, 86, 65, 84, 69) + " KEY-----", "g"),
];

function taskDir(dataDir) {
  return join(String(dataDir || ""), "patrol", "tasks");
}
function reportDir(dataDir) {
  return join(String(dataDir || ""), "patrol", "reports");
}
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}
function pad(n, w = 2) {
  return String(n).padStart(w, "0");
}
function makeTaskId(now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `patrol-${stamp}-${rand}`;
}
function cpLen(s) {
  return [...String(s === undefined || s === null ? "" : s)].length;
}
function clip(s, limit) {
  const arr = [...String(s === undefined || s === null ? "" : s)];
  if (arr.length <= limit) return { text: arr.join(""), truncated: false };
  return { text: arr.slice(0, limit).join("") + "…[已截断]", truncated: true };
}
function isoNow() {
  return new Date().toISOString();
}

/** 支持 30m / 24h / 7d / ISO；非法返回 null。 */
export function parseSince(input, now = Date.now()) {
  const s = String(input === undefined || input === null || input === "" ? DEFAULT_SINCE : input).trim();
  const m = s.match(/^(\d+)\s*(m|h|d)$/i);
  if (m) {
    const unit = { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return null;
    return now - n * unit;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function normalizeKinds(input) {
  if (input === undefined || input === null || input === "") return { ok: true, kinds: [] };
  const raw = Array.isArray(input) ? input : String(input).split(",");
  const kinds = [...new Set(raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  if (kinds.some((k) => !KIND_VALUES.includes(k))) return { ok: false, kinds: [] };
  return { ok: true, kinds };
}

function projectNameOf(id, meta) {
  const pid = String(id || "");
  if (!pid) return "全局";
  const m = meta && typeof meta === "object" ? meta[pid] : null;
  if (m && typeof m === "object") {
    if (m.alias) return String(m.alias);
    if (m.path) return basename(String(m.path));
  }
  return `未命名项目 ${pid.slice(0, 8)}`;
}

function briefCandidate(rec, projects, opts) {
  const t = clip(rec.title || "", 200);
  const x = clip(rec.text || "", 1200);
  const title = opts.redact ? redactText(t.text).text : t.text;
  const body = opts.redact ? redactText(x.text).text : x.text;
  return {
    id: String(rec.id),
    ts: Number(rec.ts) || 0,
    kind: KIND_VALUES.includes(rec.kind) ? rec.kind : "note",
    scope: rec.scope === "global" ? "global" : "project",
    priority: Number(rec.priority) || 4,
    projectID: String(rec.projectID || ""),
    projectName: projectNameOf(rec.projectID, projects),
    title,
    text: body,
    tags: Array.isArray(rec.tags) ? rec.tags.slice(0, 12).map(String) : [],
    truncated: t.truncated || x.truncated,
  };
}

function detectSecrets(fields) {
  const out = [];
  for (const f of fields) {
    let count = 0;
    for (const re of SECRET_PATTERNS) {
      const m = String(f.text || "").match(re);
      if (m) count += m.length;
    }
    if (count > 0) out.push({ code: "PATROL_SECRET_PATTERN", field: f.path, count });
  }
  return out;
}

function buildInstructions(id) {
  return [
    "你是本机记忆巡检员。用你自己的模型审阅 candidates，不要调用外部 API，不要读取或输出任何密钥。",
    "审阅维度：",
    "1. 重复：同一事实/规则被多条记录重复表达。",
    "2. 矛盾：两条记录互相否定，或与 P0 铁律冲突（P0 只能放 relatedIds）。",
    "3. 过期/一次性：时间敏感、已完成、只对当时有效。",
    "4. 项目归属错误：projectID/projectName 与内容明显不符。",
    "5. 格式/标题问题：标题为空、正文被截断、标签错误。",
    "输出要求：",
    "- 必须列出 reviewedIds，覆盖全部 candidate id；少审一条就提交会失败。",
    "- recordId 只能取 candidates 的 id；P0/待确认只能放 relatedIds。",
    "- findings 可为空数组，但 reviewedIds 必须完整。",
    "- 字段：code(DUP|CONFLICT|STALE|MISFILED|FORMAT|OTHER)、severity(low|medium|high)、recordId、relatedIds(≤5)、detail(1-1000字)、suggestion(≤1000字)、evidence(≤2000字)。",
    "提交：memory patrol submit " + id + " --file <findings.json>",
  ].join("\n");
}

function outputSchema() {
  return {
    taskId: "string",
    reviewedIds: ["mem:…"],
    findings: [
      {
        code: "DUP",
        severity: "high",
        recordId: "mem:…",
        relatedIds: [],
        detail: "…",
        suggestion: "…",
        evidence: "…",
      },
    ],
  };
}

/** 统计 pending 任务数（用于队列上限）。 */
export function pendingCount(dataDir) {
  return listTasks(dataDir).tasks.filter((t) => t.status === "pending").length;
}

/** 生成任务。options: {limit, since, kinds, noP0, redact} */
export async function prepareTask(mem, options = {}) {
  const dataDir = mem && mem.dataDir ? mem.dataDir : "";
  if (!dataDir) return { ok: false, code: "PATROL_TASK_WRITE_FAILED", error: "缺少数据目录" };
  const hosts = detectHosts(homedir(), options.projectDir || mem.projectDir || process.cwd());
  const reviewer = resolveReviewer({ host: options.host, model: options.model, reviewerProvider: options.reviewerProvider }, hosts);

  const limit = options.limit === undefined || options.limit === null ? DEFAULT_LIMIT : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CANDIDATES) {
    return { ok: false, code: "PATROL_ARG_INVALID", field: "limit", error: "limit 必须是 1–50 的整数" };
  }
  const sinceMs = parseSince(options.since);
  if (sinceMs === null) {
    return { ok: false, code: "PATROL_ARG_INVALID", field: "since", error: "since 只支持 30m/24h/7d 或 ISO 时间" };
  }
  const kn = normalizeKinds(options.kinds);
  if (!kn.ok) {
    return { ok: false, code: "PATROL_ARG_INVALID", field: "kinds", error: "kinds 只允许 fact/user/tool/note" };
  }
  if (pendingCount(dataDir) >= MAX_PENDING_TASKS) {
    return { ok: false, code: "PATROL_TASK_QUEUE_FULL", error: "未提交任务已达 " + MAX_PENDING_TASKS + " 个，请先 submit 或 prune" };
  }

  let records;
  try {
    records = await mem.dumpAll();
  } catch (e) {
    return { ok: false, code: "PATROL_TASK_WRITE_FAILED", error: String((e && e.message) || e) };
  }
  const projects = (await mem.store.get("meta:projects")) || {};
  const rules = options.noP0 ? [] : (await mem.store.get("meta:rules")) || [];
  const pending = (await mem.store.get("meta:p0:pending")) || [];

  const picked = (Array.isArray(records) ? records : [])
    .filter((r) => r && r.disabled !== true && typeof r.text === "string" && r.text.trim())
    .filter((r) => Number(r.ts) > 0 && Number(r.ts) >= sinceMs)
    .filter((r) => (kn.kinds.length ? kn.kinds.includes(r.kind) : true))
    .sort((a, b) => Number(b.ts) - Number(a.ts))
    .slice(0, limit);

  if (picked.length === 0) {
    return { ok: false, code: "PATROL_NO_CANDIDATES", error: "窗口内没有候选记忆，可调大 --since 或放宽 --kinds" };
  }

  let truncated = 0;
  const candidates = picked.map((r) => {
    const c = briefCandidate(r, projects, { redact: options.redact === true });
    if (c.truncated) truncated++;
    return c;
  });

  const p0 = (Array.isArray(rules) ? rules : []).slice(0, 20).map((r) => {
    const t = clip(r.title || "", 200);
    const x = clip(r.text || "", 800);
    return {
      id: String(r.id || ""),
      title: t.text,
      text: x.text,
      scope: r.scope === "global" ? "global" : "project",
      projectID: String(r.projectID || ""),
    };
  });

  const pendingP0 = (Array.isArray(pending) ? pending : []).slice(0, 50).map((p) => {
    const x = clip(p.text || p.summary || "", 300);
    return {
      id: String(p.id || ""),
      title: String(p.title || "").slice(0, 200),
      summary: x.text,
      kind: KIND_VALUES.includes(p.kind) ? p.kind : "fact",
    };
  });

  const projectList = Object.entries(projects && typeof projects === "object" ? projects : {})
    .slice(0, 50)
    .map(([id, m]) => ({ id, name: projectNameOf(id, projects), count: Number(m && m.count) || 0 }));

  const secretFields = [];
  for (let i = 0; i < picked.length; i++) {
    secretFields.push({ path: `candidates[${i}].title`, text: String(picked[i].title || "") });
    secretFields.push({ path: `candidates[${i}].text`, text: String(picked[i].text || "") });
  }
  const warnings = detectSecrets(secretFields);
  if (!reviewer.model) {
    warnings.push({ code: "PATROL_REVIEWER_MODEL_UNSET", field: "reviewer", message: "未检测到宿主模型，请用 --model 指定或 GUI 选择" });
  }

  let task = null;
  let id = "";
  let file = "";
  const dir = taskDir(dataDir);
  try {
    ensureDir(dir);
  } catch (e) {
    return { ok: false, code: "PATROL_TASK_WRITE_FAILED", error: String((e && e.message) || e) };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    id = makeTaskId();
    task = {
      schema: TASK_SCHEMA,
      id,
      createdAt: isoNow(),
      status: "pending",
      reviewer,
      redacted: options.redact === true,
      window: { since: new Date(sinceMs).toISOString(), limit, kinds: kn.kinds },
      summary: {
        records: Array.isArray(records) ? records.length : 0,
        candidates: candidates.length,
        p0: p0.length,
        pendingP0: pendingP0.length,
        projects: projectList.length,
        truncated,
        reviewerHost: reviewer.host,
        reviewerModel: reviewer.model,
        reviewerProvider: reviewer.provider,
      },
      instructions: buildInstructions(id),
      outputSchema: outputSchema(),
      warnings,
      p0,
      projects: projectList,
      pendingP0,
      candidates,
    };
    const body = JSON.stringify(task, null, 2);
    if (Buffer.byteLength(body, "utf8") > MAX_TASK_BYTES) {
      return {
        ok: false,
        code: "PATROL_TASK_TOO_LARGE",
        error: "任务文件将超过 512 KB，请减小 --limit 或 --since",
        bytes: Buffer.byteLength(body, "utf8"),
      };
    }
    file = join(dir, id + ".json");
    try {
      writeFileSync(file, body, { encoding: "utf8", flag: "wx" });
      return {
        ok: true,
        id,
        file,
        summary: task.summary,
        reviewer,
        warnings,
        nextCommand: "memory patrol submit " + id + " --file <findings.json>",
        task,
      };
    } catch (e) {
      if (e && e.code === "EEXIST") continue;
      return { ok: false, code: "PATROL_TASK_WRITE_FAILED", error: String((e && e.message) || e) };
    }
  }
  return { ok: false, code: "PATROL_TASK_ID_COLLISION", error: "任务 id 连续 3 次冲突" };
}

export function taskFilePath(dataDir, id) {
  return join(taskDir(dataDir), id + ".json");
}
export function resultFilePath(dataDir, id) {
  return join(taskDir(dataDir), id + ".result.json");
}
export function reportFilePath(dataDir, id) {
  return join(reportDir(dataDir), id + ".md");
}
export function cancelledFilePath(dataDir, id) {
  return join(taskDir(dataDir), id + ".cancelled");
}

function validId(id) {
  return TASK_ID_RE.test(String(id || ""));
}

export function readTask(dataDir, id) {
  if (!validId(id)) return { ok: false, code: "PATROL_TASK_ID_INVALID", error: "任务 id 格式非法" };
  const file = taskFilePath(dataDir, id);
  if (!existsSync(file)) return { ok: false, code: "PATROL_TASK_NOT_FOUND", error: "任务不存在" };
  try {
    return { ok: true, task: JSON.parse(readFileSync(file, "utf8")), file };
  } catch (e) {
    return { ok: false, code: "PATROL_TASK_NOT_FOUND", error: String((e && e.message) || e) };
  }
}

/** 读取结果；若主结果缺失而 prev 存在，复制 prev 回主并告警。 */
export function readResult(dataDir, id) {
  if (!validId(id)) return { ok: false, code: "PATROL_TASK_ID_INVALID", error: "任务 id 格式非法" };
  const file = resultFilePath(dataDir, id);
  const prev = file.replace(/\.json$/, ".prev.json");
  let recovered = false;
  if (!existsSync(file) && existsSync(prev)) {
    try {
      copyFileSync(prev, file);
      recovered = true;
    } catch {
      /* 读不到就按不存在处理 */
    }
  }
  if (!existsSync(file)) return { ok: false, code: "PATROL_RESULT_NOT_FOUND", error: "结果不存在" };
  try {
    return { ok: true, result: JSON.parse(readFileSync(file, "utf8")), file, recovered };
  } catch (e) {
    return { ok: false, code: "PATROL_RESULT_NOT_FOUND", error: String((e && e.message) || e) };
  }
}

/** 列出任务；status 由 result 是否存在派生。 */
export function listTasks(dataDir) {
  const dir = taskDir(dataDir);
  if (!existsSync(dir)) return { ok: true, tasks: [] };
  const tasks = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json") || f.endsWith(".result.json") || f.endsWith(".tmp")) continue;
    const id = f.slice(0, -5);
    if (!validId(id)) continue;
    try {
      const t = JSON.parse(readFileSync(join(dir, f), "utf8"));
      const done = existsSync(resultFilePath(dataDir, id));
      const cancelled = existsSync(cancelledFilePath(dataDir, id));
      const prev = existsSync(resultFilePath(dataDir, id).replace(/\.json$/, ".prev.json"));
      tasks.push({
        id,
        createdAt: String(t.createdAt || ""),
        status: done ? "done" : cancelled ? "cancelled" : "pending",
        recoverable: !done && prev,
        summary: t.summary || {},
        file: join(dir, f),
      });
    } catch {
      /* 损坏任务忽略 */
    }
  }
  tasks.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { ok: true, tasks };
}

function findingError(code, index, field, error) {
  return { ok: false, code, index, field, error };
}

/** 校验 findings；返回 {ok, findings, coverage, stats, deduped} 或 {ok:false,...}。 */
export function validateFindings(task, payload, options = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "PATROL_FINDINGS_INVALID", error: "顶层必须是对象 {taskId, reviewedIds, findings}" };
  }
  if (payload.taskId !== undefined && String(payload.taskId) !== String(task.id)) {
    return { ok: false, code: "PATROL_TASK_MISMATCH", error: "taskId 与命令行 id 不一致" };
  }
  const candidates = Array.isArray(task.candidates) ? task.candidates : [];
  const candidateIds = new Set(candidates.map((c) => String(c.id)));
  const p0Ids = new Set((Array.isArray(task.p0) ? task.p0 : []).map((p) => String(p.id)));
  const pendingIds = new Set((Array.isArray(task.pendingP0) ? task.pendingP0 : []).map((p) => String(p.id)));
  const allowedRelated = new Set([...candidateIds, ...p0Ids, ...pendingIds]);

  if (!Array.isArray(payload.reviewedIds)) {
    return { ok: false, code: "PATROL_FINDINGS_INVALID", field: "reviewedIds", error: "reviewedIds 必须是数组" };
  }
  const reviewed = [...new Set(payload.reviewedIds.map(String))];
  for (const id of reviewed) {
    if (p0Ids.has(id) || pendingIds.has(id)) {
      return { ok: false, code: "PATROL_FINDING_RECORD_NOT_CANDIDATE", field: "reviewedIds", recordId: id, error: "reviewedIds 只能包含 candidate id" };
    }
    if (!candidateIds.has(id)) {
      return { ok: false, code: "PATROL_FINDING_RECORD_UNKNOWN", field: "reviewedIds", recordId: id, error: "reviewedIds 含任务中不存在的 id" };
    }
  }
  if (reviewed.length === 0 && candidateIds.size > 0) {
    return { ok: false, code: "PATROL_COVERAGE_EMPTY", field: "reviewedIds", error: "reviewedIds 为空，无法证明已审阅" };
  }
  if (candidateIds.size > 0 && reviewed.length < candidateIds.size && options.allowPartial !== true) {
    return {
      ok: false,
      code: "PATROL_COVERAGE_INCOMPLETE",
      field: "reviewedIds",
      error: `仅覆盖 ${reviewed.length}/${candidateIds.size}，需覆盖全部或显式 --allow-partial`,
    };
  }

  if (!Array.isArray(payload.findings)) {
    return { ok: false, code: "PATROL_FINDINGS_INVALID", field: "findings", error: "findings 必须是数组" };
  }
  if (payload.findings.length > MAX_FINDINGS) {
    return { ok: false, code: "PATROL_FINDINGS_TOO_MANY", error: `findings 超过 ${MAX_FINDINGS} 条` };
  }

  const reviewedSet = new Set(reviewed);
  const cleaned = [];
  for (let i = 0; i < payload.findings.length; i++) {
    const f = payload.findings[i];
    if (!f || typeof f !== "object" || Array.isArray(f)) return findingError("PATROL_FINDINGS_INVALID", i, "findings", "findings 项必须是对象");
    const code = String(f.code || "").toUpperCase();
    if (!FINDING_CODES.includes(code)) return findingError("PATROL_FINDING_CODE_INVALID", i, "code", "code 不在枚举");
    const severity = String(f.severity || "").toLowerCase();
    if (!SEVERITIES.includes(severity)) return findingError("PATROL_FINDING_SEVERITY_INVALID", i, "severity", "severity 不在枚举");
    const recordId = String(f.recordId || "");
    if (p0Ids.has(recordId) || pendingIds.has(recordId)) {
      return findingError("PATROL_FINDING_RECORD_NOT_CANDIDATE", i, "recordId", "recordId 只能指向 candidate，P0/待确认放 relatedIds");
    }
    if (!reviewedSet.has(recordId)) {
      return findingError("PATROL_FINDING_RECORD_UNKNOWN", i, "recordId", "recordId 不在 reviewedIds 中");
    }
    const related = f.relatedIds === undefined ? [] : f.relatedIds;
    if (!Array.isArray(related)) return findingError("PATROL_FINDINGS_INVALID", i, "relatedIds", "relatedIds 必须是数组");
    if (related.length > 5) return findingError("PATROL_FINDINGS_INVALID", i, "relatedIds", "relatedIds 最多 5 个");
    const relatedIds = [...new Set(related.map(String))];
    for (const rid of relatedIds) {
      if (!allowedRelated.has(rid)) return findingError("PATROL_FINDING_RELATED_UNKNOWN", i, "relatedIds", "relatedIds 含任务外 id");
    }
    const detail = String(f.detail || "");
    if (!detail.trim()) return findingError("PATROL_FINDING_DETAIL_REQUIRED", i, "detail", "detail 不能为空");
    const suggestion = String(f.suggestion || "");
    const evidence = String(f.evidence || "");
    if (cpLen(detail) > 1000) return findingError("PATROL_FINDING_TEXT_TOO_LONG", i, "detail", "detail 超过 1000 字");
    if (cpLen(suggestion) > 1000) return findingError("PATROL_FINDING_TEXT_TOO_LONG", i, "suggestion", "suggestion 超过 1000 字");
    if (cpLen(evidence) > 2000) return findingError("PATROL_FINDING_TEXT_TOO_LONG", i, "evidence", "evidence 超过 2000 字");
    cleaned.push({ code, severity, recordId, relatedIds, detail, suggestion, evidence });
  }

  const deduped = [];
  const seen = new Map();
  for (const f of cleaned) {
    const key = f.code + "|" + f.recordId + "|" + f.detail;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, f);
      deduped.push(f);
      continue;
    }
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[prev.severity]) {
      deduped[deduped.indexOf(prev)] = f;
      seen.set(key, f);
    }
  }

  const byCode = {};
  const stats = { total: deduped.length, high: 0, medium: 0, low: 0, deduped: cleaned.length - deduped.length, byCode };
  for (const f of deduped) {
    stats[f.severity]++;
    byCode[f.code] = (byCode[f.code] || 0) + 1;
  }
  const coverage = {
    reviewed: reviewed.length,
    total: candidateIds.size,
    pct: candidateIds.size ? Math.round((reviewed.length / candidateIds.size) * 100) : 100,
    partial: reviewed.length < candidateIds.size,
  };
  return { ok: true, findings: deduped, coverage, stats, deduped: stats.deduped };
}

function atomicWrite(file, body) {
  ensureDir(join(file, ".."));
  const tmp = file + ".tmp";
  writeFileSync(tmp, body, "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    copyFileSync(tmp, file);
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function recordTitle(task, id) {
  const c = (task.candidates || []).find((x) => String(x.id) === String(id));
  if (c) return c.title || String(id);
  const p = (task.p0 || []).find((x) => String(x.id) === String(id));
  if (p) return p.title || String(id);
  const q = (task.pendingP0 || []).find((x) => String(x.id) === String(id));
  if (q) return q.title || String(id);
  return String(id);
}

export function renderReport(task, result) {
  const lines = [];
  lines.push("# Agent 巡检报告 · " + task.id);
  lines.push("");
  lines.push("- 任务创建：" + String(task.createdAt || ""));
  lines.push("- 提交时间：" + String(result.submittedAt || ""));
  const rev = task.reviewer && typeof task.reviewer === "object" ? task.reviewer : {};
  lines.push("- 审阅宿主：" + (rev.label || rev.host || "未指定") + (rev.model ? " · " + rev.model : "") + (rev.source ? "（" + rev.source + "）" : ""));
  lines.push("- 窗口：" + String((task.window && task.window.since) || ""));
  lines.push("- 候选：" + (task.candidates || []).length + " · P0：" + (task.p0 || []).length + " · 待确认：" + (task.pendingP0 || []).length);
  const cov = result.coverage || {};
  lines.push("- 覆盖率：" + String(cov.reviewed || 0) + "/" + String(cov.total || 0) + "（" + String(cov.pct || 0) + "%）" + (cov.partial ? " · **覆盖不完整**" : ""));
  lines.push("- 结果：" + String((result.stats && result.stats.total) || 0) + " 项（high " + String((result.stats && result.stats.high) || 0) + " / medium " + String((result.stats && result.stats.medium) || 0) + " / low " + String((result.stats && result.stats.low) || 0) + "）");
  if (result.stats && result.stats.deduped) lines.push("- 去重：" + String(result.stats.deduped) + " 条");
  lines.push("");

  const findings = Array.isArray(result.findings) ? result.findings : [];
  if (findings.length === 0) {
    lines.push("## 结果");
    lines.push("");
    lines.push("已覆盖 " + String(cov.reviewed || 0) + "/" + String(cov.total || 0) + "，未发现问题。");
    lines.push("");
  } else {
    for (const sev of ["high", "medium", "low"]) {
      const group = findings.filter((f) => f.severity === sev);
      if (group.length === 0) continue;
      lines.push("## " + sev);
      lines.push("");
      for (const f of group) {
        lines.push("### [" + f.code + "] " + f.recordId + " · " + recordTitle(task, f.recordId));
        lines.push("");
        lines.push("- 详情：" + f.detail);
        if (f.suggestion) lines.push("- 建议：" + f.suggestion);
        if (f.evidence) lines.push("- 证据：" + f.evidence);
        if (f.relatedIds && f.relatedIds.length) lines.push("- 关联：" + f.relatedIds.join(", "));
        lines.push("");
      }
    }
  }

  const p0Ids = new Set((task.p0 || []).map((p) => String(p.id)));
  const pendingIds = new Set((task.pendingP0 || []).map((p) => String(p.id)));
  const involves = findings.filter((f) => (f.relatedIds || []).some((id) => p0Ids.has(String(id)) || pendingIds.has(String(id))));
  if (involves.length) {
    lines.push("## 涉及 P0");
    lines.push("");
    lines.push("以下条目只读，不会自动修改 P0/P1。");
    lines.push("");
    for (const f of involves) {
      const hits = (f.relatedIds || []).filter((id) => p0Ids.has(String(id)) || pendingIds.has(String(id)));
      lines.push("- " + f.recordId + " ↔ " + hits.join(", ") + "（" + f.code + "/" + f.severity + "）");
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** 提交 findings。options: {force, allowPartial} */
export function submitFindings(dataDir, id, payload, options = {}) {
  const t = readTask(dataDir, id);
  if (!t.ok) return t;
  const task = t.task;
  if (existsSync(cancelledFilePath(dataDir, id))) {
    return { ok: false, code: "PATROL_TASK_CANCELLED", error: "任务已停止，不能提交" };
  }
  const existing = resultFilePath(dataDir, id);
  if (existsSync(existing) && options.force !== true) {
    return { ok: false, code: "PATROL_RESULT_EXISTS", error: "已有结果，需 --force 覆盖" };
  }
  const v = validateFindings(task, payload, { allowPartial: options.allowPartial === true });
  if (!v.ok) return v;

  const reviewerRaw = payload && payload.reviewer && typeof payload.reviewer === "object" ? payload.reviewer : {};
  const taskReviewer = task.reviewer && typeof task.reviewer === "object" ? task.reviewer : {};
  const reviewerModel = clip(reviewerRaw.model || taskReviewer.model || "", 200).text;
  const result = {
    schema: RESULT_SCHEMA,
    taskId: id,
    submittedAt: isoNow(),
    replacedAt: options.force === true && existsSync(existing) ? isoNow() : null,
    reviewer: {
      host: String(reviewerRaw.host || taskReviewer.host || "unspecified"),
      label: String(taskReviewer.label || ""),
      model: reviewerModel,
      provider: String(taskReviewer.provider || ""),
      source: String(reviewerRaw.model ? "manual" : taskReviewer.source || "unset"),
    },
    coverage: v.coverage,
    stats: v.stats,
    findings: v.findings,
  };
  const body = JSON.stringify(result, null, 2);
  if (Buffer.byteLength(body, "utf8") > MAX_SUBMIT_BYTES) {
    return { ok: false, code: "PATROL_SUBMIT_TOO_LARGE", error: "结果超过 1 MB" };
  }
  const reportFile = reportFilePath(dataDir, id);
  const markdown = renderReport(task, result);

  try {
    if (options.force === true && existsSync(existing)) {
      const prev = existing.replace(/\.json$/, ".prev.json");
      try {
        if (existsSync(prev)) unlinkSync(prev);
        renameSync(existing, prev);
      } catch {
        /* 旧文件无法转存时仍继续写新结果 */
      }
      if (existsSync(reportFile)) {
        try {
          const prevReport = reportFile.replace(/\.md$/, ".report.prev.md");
          if (existsSync(prevReport)) unlinkSync(prevReport);
          renameSync(reportFile, prevReport);
        } catch {
          /* ignore */
        }
      }
    }
    atomicWrite(existing, body);
    ensureDir(reportDir(dataDir));
    atomicWrite(reportFile, markdown);
  } catch (e) {
    return { ok: false, code: "PATROL_REPORT_WRITE_FAILED", error: String((e && e.message) || e) };
  }

  try {
    auditLog(dataDir, {
      agent: "cli",
      action: options.force === true ? "patrol.submit.force" : "patrol.submit",
      taskId: id,
      findings: result.stats.total,
      coverage: result.coverage.pct,
    });
  } catch {
    /* 审计失败不影响结果 */
  }
  return { ok: true, result, report: reportFile, markdown };
}

/** 重新生成/导出报告。options: {out, force} */
export function writeReport(dataDir, id, options = {}) {
  const t = readTask(dataDir, id);
  if (!t.ok) return t;
  const r = readResult(dataDir, id);
  if (!r.ok) return r;
  const markdown = renderReport(t.task, r.result);
  const out = options.out ? String(options.out) : reportFilePath(dataDir, id);
  if (options.out && existsSync(out) && options.force !== true) {
    return { ok: false, code: "PATROL_REPORT_EXISTS", error: "目标报告已存在，需 --force 覆盖", file: out };
  }
  try {
    ensureDir(join(out, ".."));
    atomicWrite(out, markdown);
  } catch (e) {
    return { ok: false, code: "PATROL_REPORT_WRITE_FAILED", error: String((e && e.message) || e) };
  }
  return { ok: true, file: out, markdown };
}

function relatedFiles(dataDir, id) {
  return [
    taskFilePath(dataDir, id),
    cancelledFilePath(dataDir, id),
    resultFilePath(dataDir, id),
    resultFilePath(dataDir, id).replace(/\.json$/, ".prev.json"),
    resultFilePath(dataDir, id) + ".tmp",
    reportFilePath(dataDir, id),
    reportFilePath(dataDir, id).replace(/\.md$/, ".report.prev.md"),
  ];
}

/** 停止待提交任务：写 .cancelled 标记，不删任务文件；完成后派生状态为 cancelled。 */
export function stopTask(dataDir, id, options = {}) {
  const t = readTask(dataDir, id);
  if (!t.ok) return t;
  if (existsSync(resultFilePath(dataDir, id))) {
    return { ok: false, code: "PATROL_TASK_DONE", error: "任务已完成，只能删除" };
  }
  const file = cancelledFilePath(dataDir, id);
  if (existsSync(file)) return { ok: true, already: true, file };
  try {
    ensureDir(taskDir(dataDir));
    writeFileSync(file, JSON.stringify({ id, stoppedAt: isoNow(), reason: String(options.reason || "") }, null, 2), "utf8");
  } catch (e) {
    return { ok: false, code: "PATROL_TASK_WRITE_FAILED", error: String((e && e.message) || e) };
  }
  try {
    auditLog(dataDir, { agent: "cli", action: "patrol.stop", taskId: id });
  } catch {
    /* ignore */
  }
  return { ok: true, file };
}

/** 删除任务及关联结果/报告；必须显式 yes（CLI --yes / GUI 二次确认）。 */
export function deleteTask(dataDir, id, options = {}) {
  if (!validId(id)) return { ok: false, code: "PATROL_TASK_ID_INVALID", error: "任务 id 格式非法" };
  const t = readTask(dataDir, id);
  if (!t.ok) return t;
  const files = relatedFiles(dataDir, id);
  if (options.yes !== true) {
    return { ok: false, code: "PATROL_DELETE_CONFIRM_REQUIRED", error: "删除需要 --yes 或 GUI 二次确认", files };
  }
  let deleted = 0;
  for (const f of files) {
    try {
      unlinkSync(f);
      deleted++;
    } catch {
      /* 不存在则跳过 */
    }
  }
  try {
    auditLog(dataDir, { agent: "cli", action: "patrol.delete", taskId: id, files: deleted });
  } catch {
    /* ignore */
  }
  return { ok: true, files, deleted };
}

/** 手动清理；默认 dry-run。options: {keep, yes} */
export function pruneTasks(dataDir, options = {}) {
  const keep = options.keep === undefined || options.keep === null ? 200 : Number(options.keep);
  if (!Number.isInteger(keep) || keep < 0) {
    return { ok: false, code: "PATROL_ARG_INVALID", field: "keep", error: "keep 必须是非负整数" };
  }
  const all = listTasks(dataDir).tasks;
  const done = all.filter((t) => t.status === "done");
  const cancelled = all.filter((t) => t.status === "cancelled");
  const victims = [...done.slice(keep), ...cancelled];
  const files = [];
  for (const t of victims) files.push(...relatedFiles(dataDir, t.id));

  const tmpFiles = [];
  const dir = taskDir(dataDir);
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".tmp")) tmpFiles.push(join(dir, f));
    }
  }
  const rdir = reportDir(dataDir);
  if (existsSync(rdir)) {
    for (const f of readdirSync(rdir)) {
      if (f.endsWith(".tmp")) tmpFiles.push(join(rdir, f));
    }
  }
  const allFiles = [...new Set([...files, ...tmpFiles])];
  if (options.yes !== true) {
    return { ok: true, dryRun: true, tasks: victims.map((t) => t.id), files: allFiles, deleted: 0 };
  }
  let deleted = 0;
  for (const f of allFiles) {
    try {
      unlinkSync(f);
      deleted++;
    } catch {
      /* 不存在或占用则跳过 */
    }
  }
  try {
    auditLog(dataDir, { agent: "cli", action: "patrol.prune", tasks: victims.length, files: deleted });
  } catch {
    /* ignore */
  }
  return { ok: true, dryRun: false, tasks: victims.map((t) => t.id), files: allFiles, deleted };
}
