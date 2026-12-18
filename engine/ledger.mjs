// 1.5.2：三层账工具链。现行账 docs/资产台账.md 是唯一人读源；
// docs/资产台账.json 是生成物；history/ledger 是快照与审计；history/<version> 是版本归档。
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { ASSET_COLUMNS, CHANGE_COLUMNS, VALIDITY, checkDuplicateAsset, parseLedger, validateLedger } from "./asset-ledger.mjs";
import { auditCoverage, archiveLedger } from "./governance.mjs";
import { injectProjectHeader, projectIdentity, readProjectHeader, resolveProjectRoot, verifyProjectRoot } from "./project-root.mjs";

const MD_REL = "docs/资产台账.md";
const JSON_REL = "docs/资产台账.json";

const nowIso = () => new Date().toISOString();
const actorOf = (actor) => String(actor || "cli");

function sha256(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

function atomicWrite(file, text) {
  const tmp = file + ".tmp-" + process.pid;
  writeFileSync(tmp, text, "utf8");
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, text, "utf8");
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

function fail(error, extra = {}) {
  return { ok: false, error, errors: [error], ...extra };
}

export function ledgerPaths(project) {
  const root = String(project || "");
  return {
    root,
    md: join(root, MD_REL),
    json: join(root, JSON_REL),
    history: join(root, "history"),
    snapshots: join(root, "history", "ledger"),
    archive: join(root, "history", "archive"),
  };
}

/** 解析项目根；显式 --project 时校验必须就是包含 AGENTS/progress 的根。 */
export function resolveLedgerProject(project) {
  const explicit = String(project || "").trim();
  if (explicit) {
    const resolved = resolveProjectRoot(explicit);
    if (!resolved) return fail("不是有效项目根（缺少 AGENTS.md 或 progress.md）：" + explicit);
    return { ok: true, root: resolved };
  }
  const root = resolveProjectRoot(process.cwd());
  if (!root) return fail("未找到项目根（向上查找 AGENTS.md + progress.md 失败）；请显式 --project <dir>");
  return { ok: true, root };
}

function readLedger(root) {
  const p = ledgerPaths(root);
  if (!existsSync(p.md)) return fail("缺少 " + MD_REL);
  const text = readFileSync(p.md, "utf8");
  return { ok: true, text, parsed: parseLedger(text) };
}

function guardIdentity(root, text, { write = true } = {}) {
  const identity = projectIdentity(root);
  const check = verifyProjectRoot(root, text, identity);
  if (!check.ok) return fail(check.error);
  if (write && !readProjectHeader(text)) {
    const next = injectProjectHeader(text, identity);
    atomicWrite(join(root, MD_REL), next);
    return { ok: true, text: next, identity, adopted: true };
  }
  return { ok: true, text, identity, adopted: false };
}

// ── Markdown 表格定位与追加 ───────────────────────────────────────────

function splitRow(line) {
  let s = String(line).trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((cell) => cell.trim());
}

function isSep(line) {
  return /^\s*\|/.test(line) && splitRow(line).every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")));
}

function tableBounds(lines, columns) {
  for (let i = 0; i < lines.length - 1; i++) {
    if (!/^\s*\|/.test(lines[i])) continue;
    const header = splitRow(lines[i]);
    if (header.length !== columns.length) continue;
    if (!columns.every((col, idx) => header[idx] === col)) continue;
    if (!isSep(lines[i + 1])) continue;
    let end = i + 2;
    while (end < lines.length && /^\s*\|/.test(lines[end])) end++;
    return { header: i, first: i + 2, end };
  }
  return null;
}

function escapeCell(value) {
  return String(value == null ? "" : value).replace(/\|/g, "\\|").replace(/\r\n|\r|\n/g, "<br>");
}

function tableLine(columns, row) {
  return "| " + columns.map((col) => escapeCell(row[col])).join(" | ") + " |";
}

function appendRow(text, columns, row) {
  const lines = text.split(/\r?\n/);
  const bounds = tableBounds(lines, columns);
  if (!bounds) return fail("找不到表格：" + columns.join(" | "));
  lines.splice(bounds.end, 0, tableLine(columns, row));
  return { ok: true, text: lines.join("\n") };
}

function updateRow(text, seq, patch) {
  const lines = text.split(/\r?\n/);
  const bounds = tableBounds(lines, ASSET_COLUMNS);
  if (!bounds) return fail("找不到资产台账表");
  for (let i = bounds.first; i < bounds.end; i++) {
    const cells = splitRow(lines[i]);
    if (cells[0] !== seq) continue;
    const row = Object.fromEntries(ASSET_COLUMNS.map((col, idx) => [col, cells[idx]]));
    Object.assign(row, patch);
    lines[i] = tableLine(ASSET_COLUMNS, row);
    return { ok: true, text: lines.join("\n"), row };
  }
  return fail("台账缺少序号：" + seq);
}

function nextSeq(rows) {
  const max = rows.reduce((acc, row) => {
    const m = String(row["序号"] || "").match(/^A-(\d{4})$/);
    return m ? Math.max(acc, Number(m[1])) : acc;
  }, 0);
  return "A-" + String(max + 1).padStart(4, "0");
}

function findRow(parsed, seq) {
  return parsed.rows.find((row) => String(row["序号"] || "").trim() === seq) || null;
}

// ── 审计 ─────────────────────────────────────────────────────────────

export function ledgerAudit(root, entry = {}) {
  const dir = join(root, "history", "ledger");
  mkdirSync(dir, { recursive: true });
  const day = nowIso().slice(0, 10).replace(/-/g, "");
  const line = JSON.stringify({ time: nowIso(), actor: actorOf(entry.actor), action: entry.action || "", seq: entry.seq || "", before: entry.before || "", after: entry.after || "", reason: entry.reason || "" });
  writeFileSync(join(dir, "audit-" + day + ".jsonl"), line + "\n", { encoding: "utf8", flag: "a" });
  return { ok: true, file: join(dir, "audit-" + day + ".jsonl") };
}

// ── 命令实现 ─────────────────────────────────────────────────────────

export function ledgerScan({ project } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const p = ledgerPaths(root);
  const coverage = auditCoverage({ project: root });
  const text = existsSync(p.md) ? readFileSync(p.md, "utf8") : "";
  const parsed = text ? parseLedger(text) : { rows: [], changes: [], errors: ["缺少 " + MD_REL] };
  const activePositions = new Set(
    parsed.rows
      .filter((row) => String(row["有效性"] || "").trim() === "生效")
      .map((row) => String(row["位置"] || "").replace(/\\/g, "/")),
  );
  const missingPositions = parsed.rows
    .filter((row) => row["位置"] && !/历史归档|已否决待处置/.test(String(row["有效性"] || "")))
    .map((row) => String(row["位置"]).replace(/\\/g, "/"))
    .filter((pos) => !existsSync(join(root, pos)));
  const moved = (coverage.fileList || []).filter((rel) => {
    if (activePositions.has(rel)) return false;
    const base = basename(rel);
    return missingPositions.some((pos) => basename(pos) === base);
  });
  const duplicate = [];
  const seen = new Map();
  for (const row of parsed.rows) {
    const key = String(row["位置"] || "").replace(/\\/g, "/");
    if (!key) continue;
    if (seen.has(key)) duplicate.push({ path: key, seqs: [seen.get(key), row["序号"]] });
    else seen.set(key, row["序号"]);
  }
  return {
    ok: coverage.missing.length === 0 && coverage.ghosts.length === 0 && parsed.errors.length === 0,
    project: root,
    files: coverage.files.length,
    registered: coverage.registered,
    bundles: coverage.bundles,
    missing: coverage.missing,
    ghosts: coverage.ghosts,
    moved,
    duplicate,
    ledgerErrors: parsed.errors,
  };
}

export function ledgerSnapshot({ project, actor } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text);
  if (!guard.ok) return guard;
  const snap = archiveLedger({ project: root });
  if (!snap.ok) return snap;
  ledgerAudit(root, { actor, action: "snapshot", after: relative(root, snap.archive).replace(/\\/g, "/"), reason: "7 天/版本节点快照" });
  return { ok: true, project: root, archive: snap.archive, hash: snap.hash, bytes: snap.bytes };
}

export function ledgerQuery({ project, keyword, type, validity, history, limit } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text, { write: false });
  if (!guard.ok) return guard;
  const parsed = read.parsed;
  const rows = parsed.rows.slice();
  const sources = rows.map(() => MD_REL);
  if (history) {
    const dir = join(root, "history", "ledger");
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).filter((n) => n.endsWith(".md"))) {
        const snap = parseLedger(readFileSync(join(dir, name), "utf8"));
        for (const row of snap.rows) {
          rows.push(row);
          sources.push("history/ledger/" + name);
        }
      }
    }
  }
  const kw = String(keyword || "").toLowerCase();
  const ty = String(type || "").trim();
  const va = String(validity || "").trim();
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (ty && String(row["资产类型"] || "") !== ty) continue;
    if (va && String(row["有效性"] || "") !== va) continue;
    if (kw) {
      const hay = [row["资产名称"], row["内容说明"], row["功能作用"], row["关键词命中"], row["位置"], row["备注"]].join(" ").toLowerCase();
      if (!hay.includes(kw)) continue;
    }
    out.push({ ...row, source: sources[i] });
  }
  const cap = Math.max(0, Number(limit) || 0);
  return { ok: true, project: root, total: out.length, rows: cap ? out.slice(0, cap) : out };
}

function allowedRootFiles(root) {
  const out = new Set(["AGENTS.md", "progress.md"]);
  try {
    const raw = JSON.parse(readFileSync(join(root, "governance.json"), "utf8"));
    if (Array.isArray(raw.rootFiles)) for (const f of raw.rootFiles) out.add(String(f).trim());
  } catch {}
  return out;
}

export function ledgerAdd({ project, row = {}, reason, actor } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text);
  if (!guard.ok) return guard;
  const parsed = read.parsed;
  const name = String(row.name || "").trim();
  const position = String(row.position || "").replace(/\\/g, "/").trim();
  if (!name) return fail("缺少资产名称 --name");
  if (!position) return fail("缺少位置 --position");
  const inRootDirs = ["docs/", "history/", "scripts/", "output/", "programfiles/"].some((p) => position.startsWith(p));
  if (!inRootDirs && !allowedRootFiles(root).has(position)) {
    return fail("位置必须位于项目资产目录内：" + position);
  }
  const duplicate = checkDuplicateAsset(parsed.rows, { name, position, fn: row.fn, keywords: row.keywords });
  if (duplicate.duplicate) {
    const match = duplicate.matches[0];
    return fail("重复资产：与 " + (match["序号"] || "?") + " " + (match["资产名称"] || "") + " 冲突", { matches: duplicate.matches.map((m) => m["序号"]) });
  }
  const validity = VALIDITY.includes(String(row.validity || "生效")) ? String(row.validity || "生效") : "生效";
  const seq = nextSeq(parsed.rows);
  const time = nowIso();
  const asset = {
    "序号": seq,
    "资产名称": name,
    "资产类型": String(row.type || "文档"),
    "时间（定稿或创建）": time,
    "更新时间": time,
    "版本": String(row.version || "v1.0.0"),
    "有效性": validity,
    "内容说明": String(row.desc || ""),
    "功能作用": String(row.fn || ""),
    "关键词命中": String(row.keywords || ""),
    "位置": position,
    "备注": String(row.note || ""),
  };
  let text = appendRow(guard.text, ASSET_COLUMNS, asset).text;
  const change = {
    "时间": time,
    "序号": seq,
    "变更类型": "新增",
    "旧版本": "-",
    "新版本": asset["版本"],
    "原因": String(reason || "ledger add"),
    "操作者/会话": actorOf(actor),
  };
  text = appendRow(text, CHANGE_COLUMNS, change).text;
  const validation = validateLedger(text);
  if (!validation.ok) return fail("写入后台账校验失败", { errors: validation.errors });
  atomicWrite(join(root, MD_REL), text);
  ledgerAudit(root, { actor, action: "add", seq, after: position, reason: String(reason || "") });
  return { ok: true, project: root, seq, row: asset };
}

export function ledgerMove({ project, seq, to, reason, actor } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text);
  if (!guard.ok) return guard;
  const row = findRow(read.parsed, String(seq || "").trim());
  if (!row) return fail("台账缺少序号：" + seq);
  const toPath = String(to || "").replace(/\\/g, "/").trim();
  if (!toPath) return fail("缺少新位置 --to");
  const time = nowIso();
  let text = updateRow(guard.text, row["序号"], { "位置": toPath, "更新时间": time }).text;
  const change = {
    "时间": time,
    "序号": row["序号"],
    "变更类型": "移动",
    "旧版本": row["位置"],
    "新版本": toPath,
    "原因": String(reason || "ledger move"),
    "操作者/会话": actorOf(actor),
  };
  text = appendRow(text, CHANGE_COLUMNS, change).text;
  const validation = validateLedger(text);
  if (!validation.ok) return fail("写入后台账校验失败", { errors: validation.errors });
  atomicWrite(join(root, MD_REL), text);
  ledgerAudit(root, { actor, action: "move", seq: row["序号"], before: row["位置"], after: toPath, reason: String(reason || "") });
  return { ok: true, project: root, seq: row["序号"], from: row["位置"], to: toPath };
}

export function ledgerDelete({ project, seq, reason, actor, validity = "历史归档" } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text);
  if (!guard.ok) return guard;
  const row = findRow(read.parsed, String(seq || "").trim());
  if (!row) return fail("台账缺少序号：" + seq);
  if (!["历史归档", "已否决待处置"].includes(validity)) return fail("删除有效性只允许 历史归档/已否决待处置");
  const time = nowIso();
  let text = updateRow(guard.text, row["序号"], { "有效性": validity, "更新时间": time }).text;
  const change = {
    "时间": time,
    "序号": row["序号"],
    "变更类型": "删除",
    "旧版本": row["有效性"],
    "新版本": validity,
    "原因": String(reason || "ledger delete"),
    "操作者/会话": actorOf(actor),
  };
  text = appendRow(text, CHANGE_COLUMNS, change).text;
  const validation = validateLedger(text);
  if (!validation.ok) return fail("写入后台账校验失败", { errors: validation.errors });
  atomicWrite(join(root, MD_REL), text);
  ledgerAudit(root, { actor, action: "delete", seq: row["序号"], before: row["有效性"], after: validity, reason: String(reason || "") });
  return { ok: true, project: root, seq: row["序号"], validity };
}

function moveFile(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    unlinkSync(src);
  }
}

export function ledgerArchive({ project, version, apply = false, actor, dryRun = false, exclude = [], kind = "all" } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text);
  if (!guard.ok) return guard;
  const ver = String(version || "").trim();
  if (!/^\d+\.\d+\.\d+$/.test(ver)) return fail("缺少合法 --version，例如 1.5.1");
  if (!["all", "docs", "output"].includes(kind)) return fail("--kind 只允许 all/docs/output");
  const skipNames = new Set((Array.isArray(exclude) ? exclude : String(exclude || "").split(",")).map((s) => String(s).trim()).filter(Boolean));
  const plan = [];
  if (kind !== "output" && existsSync(join(root, "docs"))) {
    for (const name of readdirSync(join(root, "docs"))) {
      const full = join(root, "docs", name);
      if (!statSync(full).isFile()) continue;
      if (skipNames.has(name)) continue;
      const hit = new RegExp("(^|[-_])" + ver.replace(/\./g, "\\.") + "([-_.]|$)").test(name);
      if (!hit) continue;
      plan.push({ kind: "docs", name, from: "docs/" + name, to: "history/" + ver + "/" + name });
    }
  }
  if (kind !== "docs" && existsSync(join(root, "output"))) {
    for (const name of readdirSync(join(root, "output"))) {
      const full = join(root, "output", name);
      if (!statSync(full).isFile()) continue;
      if (skipNames.has(name)) continue;
      if (!name.includes(ver + "-")) continue;
      plan.push({ kind: "output", name, from: "output/" + name, to: "history/archive/" + name });
    }
  }
  if (dryRun || !apply) return { ok: true, project: root, dryRun: true, apply: false, version: ver, plan };
  if (!plan.length) return { ok: true, project: root, dryRun: false, apply: true, version: ver, moved: [], changed: [] };

  const changed = [];
  let text = guard.text;
  for (const item of plan) {
    const src = join(root, item.from);
    const dest = join(root, item.to);
    if (existsSync(dest)) return fail("归档目标已存在：" + item.to);
    moveFile(src, dest);
    const match = read.parsed.rows.find((row) => String(row["位置"] || "").replace(/\\/g, "/") === item.from);
    if (match) {
      const time = nowIso();
      text = updateRow(text, match["序号"], { "位置": item.to, "有效性": "历史归档", "更新时间": time }).text;
      text = appendRow(text, CHANGE_COLUMNS, {
        "时间": time,
        "序号": match["序号"],
        "变更类型": "归档",
        "旧版本": item.from,
        "新版本": item.to,
        "原因": "ledger archive " + ver,
        "操作者/会话": actorOf(actor),
      }).text;
      changed.push({ seq: match["序号"], from: item.from, to: item.to });
    }
  }
  const validation = validateLedger(text);
  if (!validation.ok) return fail("归档后台账校验失败", { errors: validation.errors, moved: plan, changed });
  atomicWrite(join(root, MD_REL), text);
  for (const c of changed) ledgerAudit(root, { actor, action: "archive", seq: c.seq, before: c.from, after: c.to, reason: "version " + ver });
  if (!changed.length) ledgerAudit(root, { actor, action: "archive", after: "history/" + ver, reason: "version " + ver + "（无台账行匹配，仅移动文件）" });
  return { ok: true, project: root, dryRun: false, apply: true, version: ver, moved: plan, changed };
}

export function ledgerJson({ project, write = true, actor } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const read = readLedger(root);
  if (!read.ok) return read;
  const guard = guardIdentity(root, read.text);
  if (!guard.ok) return guard;
  const p = ledgerPaths(root);
  const text = guard.text;
  const parsed = parseLedger(text);
  const validation = validateLedger(text);
  const identity = projectIdentity(root);
  const payload = {
    schema: "agent-memory-ledger/1",
    project: { name: identity.name, hash: identity.hash },
    source: { path: MD_REL, sha256: sha256(text), bytes: Buffer.byteLength(text, "utf8") },
    rows: parsed.rows,
    changes: parsed.changes,
    stats: validation.stats,
    errors: parsed.errors,
  };
  const body = JSON.stringify(payload, null, 2) + "\n";
  if (!write) return { ok: true, project: root, json: payload };
  atomicWrite(p.json, body);
  ledgerAudit(root, { actor, action: "json", after: JSON_REL, reason: "由 " + MD_REL + " 生成" });
  return { ok: true, project: root, file: p.json, sourceHash: payload.source.sha256, rows: parsed.rows.length, changes: parsed.changes.length };
}

export function ledgerCheckJson({ project } = {}) {
  const resolved = resolveLedgerProject(project);
  if (!resolved.ok) return resolved;
  const root = resolved.root;
  const p = ledgerPaths(root);
  if (!existsSync(p.md)) return fail("缺少 " + MD_REL);
  if (!existsSync(p.json)) return fail("缺少 " + JSON_REL + "；先运行 memory ledger json");
  const text = readFileSync(p.md, "utf8");
  const existing = JSON.parse(readFileSync(p.json, "utf8"));
  const parsed = parseLedger(text);
  const identity = projectIdentity(root);
  const problems = [];
  if (existing.schema !== "agent-memory-ledger/1") problems.push("schema 不匹配");
  if (!existing.project || existing.project.hash !== identity.hash) problems.push("项目标识不匹配");
  if (!existing.source || existing.source.sha256 !== sha256(text)) problems.push("source.sha256 与现行账不一致");
  if (JSON.stringify(existing.rows) !== JSON.stringify(parsed.rows)) problems.push("rows 与现行账不一致");
  if (JSON.stringify(existing.changes) !== JSON.stringify(parsed.changes)) problems.push("changes 与现行账不一致");
  return { ok: problems.length === 0, project: root, problems, rows: parsed.rows.length };
}

export { MD_REL, JSON_REL, VALIDITY, readProjectHeader, projectIdentity };
