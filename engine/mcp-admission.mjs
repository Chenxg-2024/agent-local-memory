// alm-mcp-v1 v1.5 准入标准 H1–H12/票据/标准合规自动准入/审计/ops journal（allowlist 仅可选信任提示）。
// 纯本地：仅读写 dataDir 下状态；不写宿主配置、不打印凭据。
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, appendFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateManifestFull, manifestHashOf, computeTreeHash } from "./mcp-manifest-v14.mjs";

export const ADMISSION_STANDARD_VERSION = "1.5";
export const ADMISSION_BASIS = "standard-compliance";
export const PROFILES = ["official", "local", "dev"];
export const TIERS = ["L0", "L1", "L2", "L3"];
export const TICKET_STATES = ["provisional", "admitted", "expired", "revoked", "needs-revalidate"];
const ENTRY_TICKET_STATES = ["provisional", "admitted", "expired", "revoked", "needs-revalidate", "recovered", "legacy_degraded"];
const ADMISSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEV_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const AUTH_ACTORS = new Set(["user", "cli-user", "gui-user", "user-authorized"]);
const BLOCKER_KIND = {
  "source-not-allowlisted": "admission", "approval-required": "auth", "admission-required": "admission",
  "manifest-invalid": "admission", "path-unsafe": "admission", "shell-wrapper-forbidden": "admission",
  "secret-detected": "admission", "permission-scope-invalid": "admission", "transport-unsupported": "admission",
  "endpoint-not-loopback": "admission", "queue-persistence-missing": "admission", "lifecycle-missing": "admission",
  "extract-limit-exceeded": "admission", "admission-failed": "admission", "trial_failed": "policy",
  "ticket-invalid": "ticket", "ticket-expired": "ticket", "ticket-revoked": "ticket", "ticket-state-invalid": "ticket",
  "confirm-required": "policy", "paused-by-user": "policy",
};

export function sha256Text(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}
function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}
function renameWithRetry(tmp, file) {
  let lastErr = null;
  for (let i = 0; i < 12; i++) {
    try { renameSync(tmp, file); return; } catch (e) {
      lastErr = e;
      const code = String((e && e.code) || "");
      if (!["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(code) || i === 11) break;
      sleepSync(20 + i * 25);
    }
  }
  try { rmSync(tmp, { force: true }); } catch {}
  throw lastErr;
}
function atomicWrite(file, text) {
  mkdirSync(resolve(file, ".."), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex");
  writeFileSync(tmp, text, "utf8");
  renameWithRetry(tmp, file);
  try { if (process.platform !== "win32") chmodSync(file, 0o600); } catch {}
}
export function blockerKindOf(code) {
  return BLOCKER_KIND[String(code || "")] || "admission";
}
export function admissionsPath(dataDir) { return join(resolve(dataDir), "mcp-admissions.json"); }
export function allowlistPath(dataDir) { return join(resolve(dataDir), "mcp-admission-allowlist.json"); }
export function admissionSignerPath(dataDir) { return join(resolve(dataDir), "mcp-admission-signer.dat"); }
export function mcpAuditPath(dataDir) { return join(resolve(dataDir), "logs", "mcp-audit.jsonl"); }
export function opsJournalPath(dataDir) { return join(resolve(dataDir), "logs", "mcp-ops.jsonl"); }

function admissionSigner(dataDir) {
  const file = admissionSignerPath(dataDir);
  try {
    const k = readFileSync(file, "utf8").trim();
    if (/^[a-f0-9]{64}$/i.test(k)) return Buffer.from(k, "hex");
  } catch {}
  mkdirSync(resolve(dataDir), { recursive: true });
  const seed = randomBytes(32);
  try {
    writeFileSync(file, seed.toString("hex"), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return seed;
  } catch (e) {
    try {
      const k2 = readFileSync(file, "utf8").trim();
      if (/^[a-f0-9]{64}$/i.test(k2)) return Buffer.from(k2, "hex");
    } catch {}
    throw e;
  }
}

export function validateAllowlistObject(obj) {
  const blockers = [];
  const o = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  if (!o) return { ok: false, blockers: [{ code: "manifest-invalid", field: "allowlist", message: "allowlist 必须是对象", blockerKind: "admission" }], entries: [] };
  if (Number(o.schema) !== 1) blockers.push({ code: "manifest-invalid", field: "schema", message: "allowlist schema 必须为 1", blockerKind: "admission" });
  if (!Array.isArray(o.entries)) blockers.push({ code: "manifest-invalid", field: "entries", message: "entries 必须是数组", blockerKind: "admission" });
  const entries = [];
  const allowedKeys = new Set(["id", "version", "manifestHash", "treeHash", "sourceDigest", "repo"]);
  for (let i = 0; i < (Array.isArray(o.entries) ? o.entries.length : 0); i++) {
    const e = o.entries[i];
    const f = "entries[" + i + "]";
    if (!e || typeof e !== "object" || Array.isArray(e)) { blockers.push({ code: "manifest-invalid", field: f, message: "条目必须是对象", blockerKind: "admission" }); continue; }
    for (const k of Object.keys(e)) {
      if (!allowedKeys.has(k)) blockers.push({ code: "secret-detected", field: f + "." + k, message: "allowlist 仅允许固定字段", blockerKind: "admission" });
    }
    if (!/^[a-z][a-z0-9._-]{2,47}$/.test(String(e.id || ""))) blockers.push({ code: "manifest-invalid", field: f + ".id", message: "id 格式非法", blockerKind: "admission" });
    if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(e.version || ""))) blockers.push({ code: "manifest-invalid", field: f + ".version", message: "version 非 semver", blockerKind: "admission" });
    if (!/^[a-f0-9]{64}$/i.test(String(e.manifestHash || ""))) blockers.push({ code: "manifest-invalid", field: f + ".manifestHash", message: "manifestHash 必须 64 位 sha256", blockerKind: "admission" });
    if (e.treeHash !== undefined && !/^[a-f0-9]{64}$/i.test(String(e.treeHash || ""))) blockers.push({ code: "manifest-invalid", field: f + ".treeHash", message: "treeHash 必须 64 位 sha256", blockerKind: "admission" });
    if (e.sourceDigest !== undefined && !/^[a-f0-9]{64}$/i.test(String(e.sourceDigest || ""))) blockers.push({ code: "manifest-invalid", field: f + ".sourceDigest", message: "sourceDigest 必须 64 位 sha256", blockerKind: "admission" });
    entries.push({
      id: String(e.id || ""), version: String(e.version || ""), manifestHash: String(e.manifestHash || "").toLowerCase(),
      ...(e.treeHash !== undefined ? { treeHash: String(e.treeHash || "").toLowerCase() } : {}),
      ...(e.sourceDigest !== undefined ? { sourceDigest: String(e.sourceDigest || "").toLowerCase() } : {}),
      ...(e.repo !== undefined ? { repo: String(e.repo) } : {}),
    });
  }
  return { ok: blockers.length === 0, blockers, entries };
}
export function readAllowlist(dataDir) {
  const file = allowlistPath(dataDir);
  if (!existsSync(file)) return { ok: true, exists: false, entries: [], updatedAt: "", sha256: "" };
  let obj = null;
  try { obj = JSON.parse(readFileSync(file, "utf8")); } catch {}
  const v = validateAllowlistObject(obj);
  return { ok: v.ok, exists: true, entries: v.entries, updatedAt: String((obj && obj.updatedAt) || ""), sha256: createHash("sha256").update(readFileSync(file)).digest("hex"), blockers: v.blockers };
}
export function writeAllowlist(dataDir, entries, options = {}) {
  if (options.confirm !== true) return { ok: false, code: "confirm-required", error: "写 allowlist 需要 confirm:true", blockers: [{ code: "confirm-required", message: "写 allowlist 需要 confirm:true", blockerKind: "policy" }] };
  const obj = { schema: 1, updatedAt: new Date().toISOString(), entries: Array.isArray(entries) ? entries : [] };
  const v = validateAllowlistObject(obj);
  if (!v.ok) return { ok: false, code: "manifest-invalid", error: "allowlist 校验失败", blockers: v.blockers };
  atomicWrite(allowlistPath(dataDir), JSON.stringify({ ...obj, entries: v.entries }, null, 2) + "\n");
  const a = appendMcpAudit(dataDir, { type: "mcp.allowlist.write", action: "write", actor: String(options.actor || "user"), pluginId: "", ok: true, detail: "entries=" + v.entries.length });
  return { ok: true, updatedAt: obj.updatedAt, entries: v.entries, sha256: readAllowlist(dataDir).sha256, auditId: a && a.hash ? String(a.hash).slice(0, 16) : "" };
}
export function matchAllowlist(dataDir, info) {
  const al = readAllowlist(dataDir);
  const hit = al.entries.find((e) => e.id === info.id && e.version === info.version && e.manifestHash === String(info.manifestHash || "").toLowerCase()
    && (!e.treeHash || e.treeHash === String(info.treeHash || "").toLowerCase())
    && (!e.sourceDigest || e.sourceDigest === String(info.sourceDigest || "").toLowerCase()));
  return { hit: !!hit, entry: hit || null, allowlistSha256: al.sha256, exists: al.exists };
}

function registryPath(dataDir) { return join(resolve(dataDir), "mcp-plugins.json"); }
function readRegistryRaw(dataDir) {
  let j = null;
  try { j = JSON.parse(readFileSync(registryPath(dataDir), "utf8")); } catch {}
  if (!j || typeof j !== "object") return { schema: 1, enabled: true, plugins: {} };
  return { schema: 1, enabled: j.enabled !== false, plugins: j.plugins && typeof j.plugins === "object" ? j.plugins : {} };
}
function writeRegistryRaw(dataDir, reg) { atomicWrite(registryPath(dataDir), JSON.stringify(reg, null, 2) + "\n"); }
function manifestFromEntry(entry) {
  if (entry && entry.manifest && typeof entry.manifest === "object") return entry.manifest;
  try { return JSON.parse(readFileSync(join(entry.sourceDir, "mcp-plugin.json"), "utf8")); } catch { return null; }
}
export function manifestInfo(manifest, sourceDir) {
  const mh = manifest ? manifestHashOf(manifest) : "";
  let treeHash = "";
  if (sourceDir) {
    const rps = Array.isArray(manifest && manifest.runtimePaths) && manifest.runtimePaths.length ? manifest.runtimePaths : ["config.json", "output"];
    const tree = computeTreeHash(sourceDir, { runtimePaths: rps });
    if (tree.ok) treeHash = tree.treeHash;
  }
  return { manifestHash: mh, treeHash };
}
export function readAdmissions(dataDir) {
  let j = null;
  try { j = JSON.parse(readFileSync(admissionsPath(dataDir), "utf8")); } catch {}
  return { v: 1, schema: 1, updatedAt: String((j && j.updatedAt) || ""), tickets: j && j.tickets && typeof j.tickets === "object" ? j.tickets : {} };
}
export function writeAdmissions(dataDir, store) {
  atomicWrite(admissionsPath(dataDir), JSON.stringify({ v: 1, schema: 1, updatedAt: new Date().toISOString(), tickets: store.tickets || {} }, null, 2) + "\n");
}
export function ticketMacPayload(t) {
  const keys = ["v", "ticketId", "pluginId", "version", "profile", "tier", "state", "manifestHash", "treeHash", "identityMode", "permissions", "carryOverOnly", "decidedBy", "decidedAt", "expiresAt", "revoked"];
  return JSON.stringify(keys.map((k) => [k, t[k] === undefined ? null : t[k]]));
}
export function ticketHmac(dataDir, ticket) {
  return createHmac("sha256", admissionSigner(dataDir)).update(ticketMacPayload(ticket)).digest("hex");
}
export function verifyTicketRecord(dataDir, ticket, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  if (!ticket || typeof ticket !== "object") return { ok: false, code: "ticket-invalid", blockerKind: "ticket", error: "票据不存在" };
  if (ticket.revoked === true || ticket.state === "revoked") return { ok: false, code: "ticket-revoked", blockerKind: "ticket", error: "票据已吊销" };
  if (!ENTRY_TICKET_STATES.includes(String(ticket.state || ""))) return { ok: false, code: "ticket-state-invalid", blockerKind: "ticket", error: "票据状态非法" };
  if (!PROFILES.includes(String(ticket.profile || "")) || !TIERS.includes(String(ticket.tier || ""))) return { ok: false, code: "needs-revalidate", blockerKind: "ticket", error: "票据缺少或非法 profile/tier，需重新校验" };
  if (ticket.state === "needs-revalidate" || ticket.state === "expired") return { ok: false, code: "needs-revalidate", blockerKind: "ticket", error: "票据需重新校验" };
  if (Number(ticket.expiresAt) > 0 && Number(ticket.expiresAt) <= now) return { ok: false, code: "ticket-expired", blockerKind: "ticket", error: "票据已过期" };
  let expect = "";
  try { expect = ticketHmac(dataDir, ticket); } catch { return { ok: false, code: "ticket-invalid", blockerKind: "ticket", error: "票据 HMAC 计算失败" }; }
  const a = Buffer.from(expect, "utf8");
  const b = Buffer.from(String(ticket.hmac || ""), "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: "ticket-invalid", blockerKind: "ticket", error: "票据 HMAC 无效" };
  if (options.manifest && options.sourceDir) {
    const info = manifestInfo(options.manifest, options.sourceDir);
    if (ticket.manifestHash !== info.manifestHash) return { ok: false, code: "manifest-hash-mismatch", blockerKind: "ticket", error: "票据 manifestHash 与清单不一致" };
    if (ticket.treeHash && ticket.treeHash !== info.treeHash) return { ok: false, code: "tree-hash-mismatch", blockerKind: "ticket", error: "票据 treeHash 与源码树不一致" };
  }
  return { ok: true, ticketId: String(ticket.ticketId || ""), state: String(ticket.state || "") };
}
export function persistTicket(dataDir, ticket) {
  const store = readAdmissions(dataDir);
  store.tickets[ticket.ticketId] = ticket;
  writeAdmissions(dataDir, store);
}
export function listTickets(dataDir, options = {}) {
  const store = readAdmissions(dataDir);
  let arr = Object.values(store.tickets).filter((t) => t && typeof t === "object");
  if (options.id) arr = arr.filter((t) => t.pluginId === options.id);
  arr.sort((a, b) => String(b.decidedAt || "").localeCompare(String(a.decidedAt || "")));
  return arr.map((t) => ({ ...t, hmac: undefined }));
}
export function latestTicket(dataDir, id) {
  const arr = Object.values(readAdmissions(dataDir).tickets).filter((t) => t && t.pluginId === String(id) && typeof t === "object");
  arr.sort((a, b) => String(b.decidedAt || "").localeCompare(String(a.decidedAt || "")));
  return arr[0] || null;
}
export function appendMcpAudit(dataDir, event) {
  const file = mcpAuditPath(dataDir);
  mkdirSync(resolve(file, ".."), { recursive: true });
  let seq = 1;
  let prevHash = "genesis";
  try {
    const lines = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
    if (lines.length) {
      const last = JSON.parse(lines[lines.length - 1]);
      seq = Number(last.seq || lines.length) + 1;
      prevHash = String(last.hash || prevHash);
    }
  } catch {}
  const row = {
    seq, ts: new Date().toISOString(), actor: String(event.actor || "system"), opId: String(event.opId || ""),
    ...(event.ticketId ? { ticketId: String(event.ticketId) } : {}), type: String(event.type || "mcp"), action: String(event.action || ""),
    pluginId: String(event.pluginId || ""), ok: event.ok !== false, detail: String(event.detail || "").slice(0, 500),
    ...(event.count !== undefined ? { count: Number(event.count) || 0 } : {}),
    ...(event.degraded === true ? { degraded: true } : {}),
    prevHash,
  };
  row.hash = sha256Text(JSON.stringify(row));
  appendFileSync(file, JSON.stringify(row) + "\n", "utf8");
  return row;
}
export function readMcpAudit(dataDir, options = {}) {
  const since = Number(options.since || 0);
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 100)));
  const file = mcpAuditPath(dataDir);
  if (!existsSync(file)) return { ok: true, items: [], total: 0, nextSince: since };
  const rows = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (Number(j.seq) > since) rows.push(j); } catch {}
  }
  const items = rows.slice(0, limit);
  return { ok: true, items, total: rows.length, nextSince: items.length ? Number(items[items.length - 1].seq) : since };
}
export function appendOpsJournal(dataDir, row) {
  const file = opsJournalPath(dataDir);
  mkdirSync(resolve(file, ".."), { recursive: true });
  const rec = { at: new Date().toISOString(), ...row };
  appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
  return rec;
}

export function validatePluginStatic(dataDir, options = {}) {
  const dd = resolve(dataDir);
  let sourceDir = "";
  let manifest = null;
  let entryRec = null;
  if (options.id) {
    entryRec = readRegistryRaw(dd).plugins[String(options.id)] || null;
    if (entryRec) {
      sourceDir = String(entryRec.sourceDir || "");
      try { manifest = JSON.parse(readFileSync(join(sourceDir, "mcp-plugin.json"), "utf8")); } catch {}
      if (!manifest) manifest = manifestFromEntry(entryRec);
    }
  } else if (options.path) sourceDir = resolve(String(options.path));
  if (!manifest && sourceDir) {
    try { manifest = JSON.parse(readFileSync(join(sourceDir, "mcp-plugin.json"), "utf8")); } catch {}
  }
  if (!manifest) {
    return { ok: false, pluginId: String(options.id || ""), version: "", profile: String(options.profile || ""), tier: "", manifestHash: "", treeHash: "", blockers: [{ code: "manifest-invalid", field: "mcp-plugin.json", message: "清单缺失或不是合法 JSON", blockerKind: "admission" }], warnings: [], checks: {}, manifest: null, sourceDir };
  }
  const pre = manifestInfo(manifest, sourceDir);
  let sourceDigest = String(options.sourceDigest || "").toLowerCase();
  if (!sourceDigest && entryRec) sourceDigest = String(entryRec.sourceHash || "").toLowerCase();
  const allow = matchAllowlist(dd, { id: String(manifest.id || ""), version: String(manifest.version || ""), manifestHash: pre.manifestHash, treeHash: pre.treeHash, sourceDigest });
  const requested = PROFILES.includes(String(options.profile || "")) ? String(options.profile) : "";
  // v1.5：标准合规自动准入；未显式指定 profile 时默认 official（标准合规通道）。allowlist 不再决定 profile。
  const profile = requested || "official";
  const full = validateManifestFull(manifest, {
    profile, tier: TIERS.includes(String(options.tier || "")) ? String(options.tier) : undefined,
    confirmL3: options.confirmL3 === true,
    sourceDir, legacy: options.legacy === true, legacyIdentity: options.legacyIdentity === true,
    legacyCarryOver: options.legacyCarryOver === true,
  });
  const blockers = [];
  for (const b of full.blockers || []) blockers.push({ ...b, blockerKind: blockerKindOf(b.code) });
  if (profile === "dev" && options.tier && TIERS.indexOf(options.tier) > 1) blockers.push({ code: "admission-failed", field: "tier", message: "dev 最高 L1", blockerKind: "admission" });
  return {
    ok: blockers.length === 0, pluginId: String(manifest.id || ""), version: String(manifest.version || ""), profile, tier: full.tier || (profile === "dev" ? "L1" : "L2"),
    pauseMode: full.pauseMode || "stop-only", pauseLevel: full.pauseLevel || "A", identityMode: full.identityMode || "legacy",
    permissions: (full.normalized && full.normalized.permissions) || [], carryOverOnly: !!(full.normalized && full.normalized.carryOverOnly),
    manifestHash: pre.manifestHash, treeHash: pre.treeHash, sourceDir, manifest,
    allowlistMatch: allow.hit, allowlistSha256: allow.allowlistSha256, allowlistHint: allow.hit ? "match" : (allow.exists ? "no-match" : "absent"),
    standard: "alm-mcp-v1", standardVersion: ADMISSION_STANDARD_VERSION, admissionBasis: ADMISSION_BASIS,
    blockers, warnings: (full.warnings || []).map((w) => ({ ...w, blockerKind: "admission" })), checks: full.checks || {},
  };
}

function newTicketFields(st, actor, legacy, expiresAt, state) {
  const basis = st.profile === "official" && !legacy ? ADMISSION_BASIS : (legacy ? "legacy-compat" : "local-dev");
  return {
    v: 1, state, ticketId: randomBytes(12).toString("hex"), pluginId: st.pluginId, version: st.version,
    profile: st.profile, tier: st.tier, manifestHash: st.manifestHash, treeHash: st.treeHash, identityMode: st.identityMode,
    permissions: Array.isArray(st.permissions) ? st.permissions.slice() : [], carryOverOnly: legacy,
    standardVersion: ADMISSION_STANDARD_VERSION, admissionBasis: basis, allowlistRequired: false, allowlistMatch: st.allowlistMatch === true,
    decidedBy: actor, decidedAt: new Date().toISOString(), expiresAt, revoked: false,
  };
}

export function admitPlugin(dataDir, options = {}) {
  const dd = resolve(dataDir);
  const dryRun = options.dryRun === true;
  const requestedActor = String(options.actor || "alm-standard-auto");
  const st = validatePluginStatic(dd, options);
  const reqLocalL3 = st.profile === "local" && (String(options.tier || "") === "L3" || (st.manifest && st.manifest.admission && st.manifest.admission.minTier === "L3") || (Array.isArray(st.permissions) && (st.permissions.includes("skill.manage") || st.permissions.includes("agents.manage"))));
  if (reqLocalL3) {
    const blockers = [{ code: "permission-scope-invalid", field: "tier", message: "local profile 最高 L2；声明/请求 L3 或 skill.manage/agents.manage 一律拒绝（不裁剪）", blockerKind: "admission" }];
    appendMcpAudit(dd, { type: "mcp.admit", action: "blocked", actor: requestedActor, pluginId: st.pluginId, ok: false, detail: "local-l3-denied" });
    return { ok: false, code: "permission-scope-invalid", error: "local profile 最高 L2；声明/请求 L3 一律拒绝（不裁剪）", detail: { blockerKind: "admission" }, blockers, pluginId: st.pluginId, profile: st.profile, tier: "L2", standardVersion: ADMISSION_STANDARD_VERSION, stage: "A" };
  }
  if (!st.ok) {
    appendMcpAudit(dd, { type: "mcp.admit", action: "blocked", actor: requestedActor, pluginId: st.pluginId, ok: false, detail: "blockers=" + st.blockers.length });
    return { ok: false, code: "admission-failed", error: "准入静态校验失败", detail: { blockerKind: "admission" }, blockers: st.blockers, warnings: st.warnings, checks: st.checks, pluginId: st.pluginId, profile: st.profile, standardVersion: ADMISSION_STANDARD_VERSION, stage: "A" };
  }
  const officialL3 = st.profile === "official" && st.tier === "L3";
  // v1.5：official L0–L2 标准合规自动准入未显式 confirm 时记标准自动 actor；确认/人工与 L3 记实际操作者。
  const actor = (st.profile === "official" && !officialL3 && options.confirm !== true) ? "alm-standard-auto" : requestedActor;
  if (!dryRun && officialL3) {
    if (options.confirm !== true || options.confirmL3 !== true) {
      const blockers = [{ code: "confirm-required", field: "tier", message: "L3 高权限准入需要显式确认（confirm:true + confirmL3:true；CLI --yes + --confirm-l3）", blockerKind: "policy" }];
      appendMcpAudit(dd, { type: "mcp.admit", action: "blocked", actor, pluginId: st.pluginId, ok: false, detail: "l3-confirm-required" });
      return { ok: false, code: "confirm-required", error: "L3 高权限准入需要显式确认（confirm + confirmL3）", detail: { blockerKind: "policy" }, blockers, pluginId: st.pluginId, profile: st.profile, tier: st.tier, stage: "A" };
    }
    if (!AUTH_ACTORS.has(actor) && options.userApproved !== true) {
      const blockers = [{ code: "approval-required", field: "tier", message: "L3 高权限准入需用户本人或授权操作者批准", blockerKind: "auth" }];
      appendMcpAudit(dd, { type: "mcp.admit", action: "blocked", actor, pluginId: st.pluginId, ok: false, detail: "approval-required" });
      return { ok: false, code: "approval-required", error: "L3 高权限准入批准权限不足", detail: { blockerKind: "auth" }, blockers, pluginId: st.pluginId, profile: st.profile, stage: "A" };
    }
  }
  if (!dryRun && st.profile !== "official" && options.confirm !== true) {
    return { ok: false, code: "confirm-required", error: "local/dev 准入需要 confirm:true/--yes", detail: { blockerKind: "policy" }, blockers: [{ code: "confirm-required", message: "准入需要 confirm:true/--yes", blockerKind: "policy" }] };
  }
  const legacy = st.carryOverOnly || !!(st.manifest && st.manifest.pauseMode === undefined && st.manifest.pauseLevel === undefined);
  const state = legacy ? "legacy_degraded" : "admitted";
  const now = Date.now();
  const expiresAt = st.profile === "dev" ? now + Math.min(Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEV_MAX_TTL_MS, DEV_MAX_TTL_MS) : 0;
  const ticket = newTicketFields(st, actor, legacy, expiresAt, dryRun ? "provisional" : state);
  ticket.hmac = dryRun ? "dry-run" : ticketHmac(dd, ticket);
  const admissionBasis = ticket.admissionBasis;
  const result = {
    ok: true, dryRun, stage: dryRun ? "A" : "A+B", standard: "alm-mcp-v1", standardVersion: ADMISSION_STANDARD_VERSION,
    admissionBasis, allowlist: { required: false, match: st.allowlistMatch === true, hint: st.allowlistHint, sha256: st.allowlistSha256 },
    compliance: { standard: "alm-mcp-v1", standardVersion: ADMISSION_STANDARD_VERSION, staticPassed: st.ok, checks: st.checks || {} },
    pluginId: st.pluginId, id: st.pluginId, version: st.version, profile: st.profile, tier: st.tier,
    admissionState: state, state: dryRun ? "provisional" : state, pauseMode: st.pauseMode, pauseLevel: st.pauseLevel, carryOverOnly: legacy,
    ticket: { ...ticket }, manifestHash: st.manifestHash, treeHash: st.treeHash, identityMode: st.identityMode,
    permissions: st.permissions, warnings: st.warnings || [], blockers: [],
  };
  if (dryRun) return result;
  const reg = readRegistryRaw(dd);
  const entry = reg.plugins[st.pluginId];
  if (!entry) {
    appendMcpAudit(dd, { type: "mcp.admit", action: "blocked", actor, pluginId: st.pluginId, ok: false, detail: "not-installed" });
    return { ok: false, code: "not-installed", error: "插件未安装，无法签发准入票据；请先 install/adopt 或使用 --dry-run 仅做阶段 A 校验", detail: { blockerKind: "admission" }, blockers: [{ code: "not-installed", message: "插件未安装", blockerKind: "admission" }], pluginId: st.pluginId, stage: "A" };
  }
  const admissionRecord = { ...ticket, state };
  persistTicket(dd, { ...ticket });
  entry.admission = admissionRecord;
  entry.carryOverOnly = legacy;
  entry.needsRevalidate = false;
  entry.legacyUnverified = false;
  if (legacy) entry.legacyDegraded = true;
  if (Array.isArray(st.permissions)) entry.permissions = st.permissions;
  writeRegistryRaw(dd, reg);
  appendOpsJournal(dd, { opId: options.opId || "", pluginId: st.pluginId, stage: "admitted", profile: st.profile, tier: st.tier, pluginVersion: st.version, standardVersion: ADMISSION_STANDARD_VERSION, admissionBasis });
  const audit = appendMcpAudit(dd, { type: "mcp.admit", action: "admitted", actor, pluginId: st.pluginId, ticketId: ticket.ticketId, ok: true, detail: "profile=" + st.profile + " tier=" + st.tier + " state=" + state + " basis=" + admissionBasis + " allowlistHint=" + st.allowlistHint });
  return { ...result, ticket: { ...ticket }, admission: admissionRecord, auditId: String(audit.hash || "").slice(0, 16), admissionState: state, state };
}

export function requireAdmitted(dataDir, id, mode = "normal", options = {}) {
  const dd = resolve(dataDir);
  const entry = readRegistryRaw(dd).plugins[String(id)] || null;
  if (!entry) return { ok: false, code: "not-installed", error: "未安装插件", blockerKind: "admission" };
  if (mode === "recovery") {
    if (!options.confirm) return { ok: false, code: "confirm-required", blockerKind: "policy", error: "恢复类操作需要 confirm:true" };
    if (entry.integrationSuspended === true && options.uninstall === true) return { ok: false, code: "tampered", blockerKind: "admission", error: "integrationSuspended 下卸载 fail-closed" };
    return { ok: true, recovery: true, entry, state: entry.admission && entry.admission.state || "blocked" };
  }
  const ad = entry.admission;
  if (!ad) return { ok: false, code: "admission-required", blockerKind: "admission", error: "缺少准入票据" };
  if (!PROFILES.includes(String(ad.profile || "")) || !TIERS.includes(String(ad.tier || ""))) return { ok: false, code: "needs-revalidate", blockerKind: "ticket", error: "票据缺少或非法 profile/tier，需重新校验" };
  if (ad.hmac) {
    // 与 verifyAdmission 同口径：优先用 sourceDir/mcp-plugin.json 原文对象（注册表 manifest 为规范化对象，JCS 不同）。
    let rawManifest = entry.manifest;
    try { const rp = join(entry.sourceDir || "", "mcp-plugin.json"); if (entry.sourceDir && existsSync(rp)) rawManifest = JSON.parse(readFileSync(rp, "utf8")); } catch {}
    const v = verifyTicketRecord(dd, ad, { manifest: rawManifest, sourceDir: entry.sourceDir });
    if (!v.ok) return { ...v, blockerKind: "ticket" };
    const st = String(ad.state || "");
    if (!["admitted", "recovered"].includes(st) && !(ad.carryOverOnly === true && st === "legacy_degraded")) return { ok: false, code: "ticket-state-invalid", blockerKind: "ticket", error: "票据状态不可用" };
    return { ok: true, state: st, ticketId: String(ad.ticketId || ""), legacyDegraded: st === "legacy_degraded" };
  }
  // v1.5：非 hmac（旧/被删字段）票据不再走免校验 legacyTicket 兜底；缺 hmac 一律重新校验（防删 hmac 绕过 mac/revoked/expiry）。
  return { ok: false, code: "needs-revalidate", blockerKind: "ticket", error: "票据缺少 hmac 签名，需重新校验或重新准入" };
}

export function revokeTicket(dataDir, id, options = {}) {
  const dd = resolve(dataDir);
  if (options.confirm !== true) return { ok: false, code: "confirm-required", error: "吊销票据需要 confirm:true/--yes", detail: { blockerKind: "policy" }, blockers: [{ code: "confirm-required", message: "吊销票据需要 confirm:true/--yes", blockerKind: "policy" }] };
  const reg = readRegistryRaw(dd);
  const entry = reg.plugins[String(id)] || null;
  if (!entry) return { ok: false, code: "not-installed", error: "未找到插件 " + id, detail: { blockerKind: "admission" }, blockers: [{ code: "not-installed", message: "未找到插件", blockerKind: "admission" }] };
  const now = new Date().toISOString();
  const actor = String(options.actor || "cli-user");
  let changed = 0;
  const store = readAdmissions(dd);
  for (const t of Object.values(store.tickets)) {
    if (t && t.pluginId === String(id) && t.revoked !== true) {
      t.revoked = true; t.revokedAt = now; t.revokedBy = actor; t.state = "revoked";
      t.hmac = ticketHmac(dd, t);
      changed++;
    }
  }
  if (changed) writeAdmissions(dd, store);
  const ad = entry.admission && typeof entry.admission === "object" ? { ...entry.admission } : { v: 1, ticketId: randomBytes(12).toString("hex"), pluginId: String(id), version: String(entry.manifest && entry.manifest.version || ""), manifestHash: "", treeHash: "" };
  ad.state = "revoked"; ad.revoked = true; ad.revokedAt = now; ad.revokedBy = actor;
  ad.hmac = ticketHmac(dd, ad);
  entry.admission = ad;
  writeRegistryRaw(dd, reg);
  appendMcpAudit(dd, { type: "mcp.ticket.revoke", action: "revoke", actor, pluginId: String(id), ok: true, detail: "changed=" + changed });
  return { ok: true, id: String(id), revoked: true, changed, state: "revoked", stopped: false };
}

export async function listToolsSummary(dataDir, id) {
  const entry = readRegistryRaw(resolve(dataDir)).plugins[String(id)] || null;
  if (!entry) return { ok: false, code: "not-found", error: "未找到插件 " + id, detail: { blockerKind: "admission" } };
  const manifest = manifestFromEntry(entry) || {};
  const declared = manifest.capabilities && Array.isArray(manifest.capabilities.tools) ? manifest.capabilities.tools : [];
  const tools = declared.map((t) => typeof t === "string"
    ? { name: t, description: "", annotations: {}, schemaSummary: [] }
    : { name: String((t && (t.name || t.id)) || ""), description: String((t && t.description) || "").slice(0, 200), annotations: (t && t.annotations) || {}, schemaSummary: t && t.inputSchema && typeof t.inputSchema === "object" ? Object.keys(t.inputSchema.properties || {}) : [] });
  return { ok: true, id: String(id), readOnly: true, calledToolsCall: false, source: "manifest", tools, count: tools.length, warnings: ["只读摘要来自清单声明；未调用 tools/call"] };
}
