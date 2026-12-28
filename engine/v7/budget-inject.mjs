// v7 D1-D4: budget router (8000 transition / 6000 conditional), round injection, user superpower, LLM params.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  loadProject, effectiveRules, renderAllRules, matchProfiles, searchMemory,
  addMemory, addRule, deleteMemory,
} from "./memory-layers.mjs";
import { LLM_DEGRADATION } from "./distill.mjs";

export const BUDGET_PROFILES = {
  "8000": { total: 8000, blocks: { R0: 2700, R1: 500, M: 1600, T: 500, H: 600, recall: 1700, reserve: 400 } },
  "6000": { total: 6000, blocks: { R0: 1500, R1: 500, M: 1500, T: 400, H: 500, recall: 1200, reserve: 400 } },
};
export const DROP_ORDER = ["reserve", "recall", "H", "T", "M"];

export function estimateTokens(text) {
  const s = String(text == null ? "" : text);
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const rest = s.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, " ");
  const words = (rest.match(/[A-Za-z0-9_.\-]+/g) || []).length;
  return Math.max(1, Math.ceil(cjk + words * 0.75));
}
function textHit(q, t) {
  const s = String(q || "").toLowerCase();
  if (!s) return false;
  const kws = (String(t || "").match(/[\u3400-\u9fff]{2,}|[A-Za-z0-9_\-]{3,}/g) || []);
  return kws.some((w) => s.includes(w.toLowerCase()));
}
function toItems(layer, arr) { return (arr || []).map((x) => ({ layer, id: x.id || (layer + "_" + (x.profileId || x.text)), text: x.text || x.rule || "", tokens: estimateTokens(x.text || x.rule || ""), raw: x })); }

export function assembleRound(state, projectId, query = {}, opts = {}) {
  const profileName = String(opts.profile || "8000");
  const base = BUDGET_PROFILES[profileName];
  if (!base) return { ok: false, error: "unknown-budget-profile" };
  const budget = opts.budget || base;
  const loaded = loadProject(state, projectId);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const q = String(query.text || "");
  const rulesAll = renderAllRules(state, projectId);
  const blocks = {
    R0: toItems("R0", [...rulesAll.builtin, ...rulesAll.activeR0]),
    R1: toItems("R1", rulesAll.rules),
    M: toItems("M", loaded.memories.slice().sort((a, b) => Number(textHit(q, b.text)) - Number(textHit(q, a.text)))),
    T: toItems("T", loaded.strategies.filter((s) => textHit(q, s.text))),
    H: toItems("H", matchProfiles(state, query).map((h) => ({ id: h.profileId, text: h.rule, callSkill: h.callSkill }))),
    recall: toItems("recall", opts.recall || searchMemory(state, projectId, q).hits.filter((m) => m.cold)),
    reserve: [],
  };
  const warnings = [];
  const usedBy = {}; let used = 0;
  for (const layer of ["R0", "R1", "M", "T", "H", "recall", "reserve"]) {
    const items = blocks[layer];
    const layerUsed = items.reduce((a, b) => a + b.tokens, 0);
    usedBy[layer] = layerUsed; used += layerUsed;
    if ((layer === "R0" || layer === "R1") && layerUsed > budget.blocks[layer]) warnings.push({ type: layer + "-over-block-limit", layer, limit: budget.blocks[layer], used: layerUsed, action: "kept-not-truncated" });
  }
  const dropped = [];
  for (const layer of DROP_ORDER) {
    if (layer === "reserve") continue;
    const items = blocks[layer];
    while (used > budget.total && items.length) {
      const victim = items.pop();
      used -= victim.tokens; usedBy[layer] -= victim.tokens;
      dropped.push({ layer, id: victim.id, tokens: victim.tokens, reason: "over-budget" });
    }
  }
  for (const layer of ["recall", "H", "T", "M"]) {
    const limit = budget.blocks[layer];
    const items = blocks[layer];
    while (usedBy[layer] > limit && items.length) {
      const victim = items.pop();
      used -= victim.tokens; usedBy[layer] -= victim.tokens;
      dropped.push({ layer, id: victim.id, tokens: victim.tokens, reason: "block-limit" });
    }
  }
  const overBudget = used > budget.total;
  if (overBudget) warnings.push({ type: "total-over-budget", used, total: budget.total, action: "R0/R1 kept" });
  const trace = [];
  for (const layer of ["R0", "R1", "M", "T", "H", "recall"]) for (const it of blocks[layer]) trace.push({ action: "keep", layer, id: it.id, tokens: it.tokens });
  for (const d of dropped) trace.push({ action: "drop", layer: d.layer, id: d.id, tokens: d.tokens, reason: d.reason });
  const report = { profile: profileName, total: budget.total, used, remaining: Math.max(0, budget.total - used), reserve: budget.blocks.reserve, blocks: Object.fromEntries(Object.entries(budget.blocks).map(([k, lim]) => [k, { limit: lim, used: usedBy[k] || 0, count: (blocks[k] || []).length }])), dropped, warnings, overBudget, trace };
  return { ok: true, projectId, blocks: { R0: blocks.R0, R1: blocks.R1, M: blocks.M, T: blocks.T, H: blocks.H, recall: blocks.recall }, budget_report: report, injection_trace: trace };
}

export function selfCheckInjection(result, state, projectId, query = {}) {
  const issues = [];
  if (!result || !result.ok) return { ok: false, issues: ["result-not-ok"] };
  const loaded = loadProject(state, projectId);
  if (!loaded.ok) return { ok: false, issues: ["project-load-failed"] };
  const dropped = new Set(((result.budget_report && result.budget_report.dropped) || []).map((d) => d.layer + ":" + d.id));
  const rulesAll = renderAllRules(state, projectId);
  const r0Expected = [...rulesAll.builtin, ...rulesAll.activeR0].map((r) => r.id);
  const r0Got = new Set(result.blocks.R0.map((x) => x.id));
  for (const id of r0Expected) if (!r0Got.has(id)) issues.push("r0-missing:" + id);
  const r1Expected = effectiveRules(state, projectId).rules.filter((r) => r.status === "active").map((r) => r.id);
  const r1Got = new Set(result.blocks.R1.map((x) => x.id));
  for (const id of r1Expected) if (!r1Got.has(id)) issues.push("r1-missing:" + id);
  const activeM = loaded.memories.filter((m) => m.status === "active");
  if (activeM.length && result.blocks.M.length === 0 && !activeM.every((m) => dropped.has("M:" + m.id))) issues.push("m-missing-all");
  const gotT = new Set(result.blocks.T.map((x) => x.id));
  for (const s of loaded.strategies) if (textHit(query.text || "", s.text) && !gotT.has(s.id) && !dropped.has("T:" + s.id)) issues.push("t-hit-missing:" + s.id);
  const gotH = new Set(result.blocks.H.map((x) => x.id));
  for (const h of matchProfiles(state, query)) if (!gotH.has(h.profileId) && !dropped.has("H:" + h.profileId)) issues.push("h-hit-missing:" + h.profileId);
  return { ok: issues.length === 0, issues };
}

export function manualSaveMemory(state, projectId, text, opts = {}) {
  const t = String(text || "").trim();
  const warnings = [];
  if (!t || t.length < 6 || /^(好的|继续|统一)$/.test(t)) warnings.push("low-value-notice");
  const proj = state.projects[projectId];
  if (proj && proj.memories.some((m) => String(m.text).trim() === t)) warnings.push("duplicate-notice");
  const w = addMemory(state, projectId, { text: t, provenance: "manual", updatedAt: opts.now || Date.now() }, {});
  if (!w.ok) return { ok: false, error: w.error, warnings };
  if (w.duplicate) return { ok: true, saved: false, duplicate: true, item: w.item, warnings: [...new Set([...warnings, "duplicate-notice"])] };
  const hot = proj.memories.filter((m) => m.status === "active" && !m.cold).length;
  if (hot > state.opts.memoryHotQuota) warnings.push("over-quota-notice");
  return { ok: true, saved: true, item: w.item, warnings };
}
export function manualSaveRule(state, projectId, text, opts = {}) {
  const w = addRule(state, projectId, { text, provenance: "manual", now: opts.now || Date.now() });
  const warnings = [];
  if (w.warning) warnings.push(w.warning);
  return { ...w, warnings };
}
export function manualDeleteMemory(state, projectId, id, opts = {}) {
  if (opts.confirm !== true) return { ok: false, needsConfirm: true, error: "delete-confirm-required" };
  const proj = state.projects[projectId];
  if (!proj) return { ok: false, error: "project-not-found" };
  const item = [...proj.memories, ...proj.cold].find((m) => m.id === id);
  if (!item) return { ok: false, error: "memory-not-found" };
  const backupDir = opts.backupDir || ".";
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, "delete-backup-" + id + "-" + Date.now() + ".json");
  const body = JSON.stringify({ schema: "alm.v7.delete-backup/1", item, at: Date.now() }, null, 2);
  writeFileSync(backupPath + ".tmp", body, "utf8");
  renameSync(backupPath + ".tmp", backupPath);
  const d = deleteMemory(state, projectId, id, { by: "user" });
  return { ...d, backupPath };
}

const toHex = (buf) => { let s = ""; for (let i = 0; i < buf.length; i++) s += buf[i].toString(16).padStart(2, "0"); return s; };
const fromHex = (hex) => { const n = Math.floor(String(hex || "").length / 2); const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = parseInt(String(hex).slice(i * 2, i * 2 + 2), 16); return b; };
export const DEFAULT_LLM_SETTINGS = { provider: "local-strata", baseUrl: "", model: "", apiKeyEncrypted: "", apiKeyMasked: "" };
export function encryptApiKey(plain, secret) {
  const salt = randomBytes(16); const iv = randomBytes(12);
  const key = scryptSync(String(secret), salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { enc: toHex(Buffer.concat([salt, iv, tag, enc])) };
}
export function maskApiKey(plain) { const s = String(plain || ""); return s ? (s.length <= 4 ? "••••" : "••••" + s.slice(-4)) : ""; }
export function apiKeyMatches(settings, plain, secret) {
  try {
    const buf = fromHex(settings.apiKeyEncrypted);
    if (buf.length < 45) return false;
    const salt = buf.subarray(0, 16), iv = buf.subarray(16, 28), tag = buf.subarray(28, 44), enc = buf.subarray(44);
    const decipher = createDecipheriv("aes-256-gcm", scryptSync(String(secret), salt, 32), iv);
    decipher.setAuthTag(tag);
    const decBuf = Buffer.concat([decipher.update(enc), decipher.final()]);
    const dec = new TextDecoder("utf-8").decode(decBuf);
    return dec === String(plain);
  } catch (e) { return false; }
}
export function saveLLMSettings(file, input = {}, opts = {}) {
  const secret = String(opts.secret || "");
  if (input.apiKey && !secret) return { ok: false, error: "llm-secret-required" };
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { ...DEFAULT_LLM_SETTINGS };
  const out = { ...DEFAULT_LLM_SETTINGS, ...prev };
  for (const k of ["provider", "baseUrl", "model"]) if (input[k] !== undefined) out[k] = String(input[k]);
  if (input.apiKey) { const e = encryptApiKey(input.apiKey, secret); out.apiKeyEncrypted = e.enc; out.apiKeyMasked = maskApiKey(input.apiKey); }
  const body = JSON.stringify(out, null, 2);
  writeFileSync(file + ".tmp", body, "utf8"); renameSync(file + ".tmp", file);
  return { ok: true, settings: publicLLMSettings(out), file };
}
export function publicLLMSettings(s) { return { provider: s.provider, baseUrl: s.baseUrl, model: s.model, apiKeyMasked: s.apiKeyMasked || "", hasApiKey: !!s.apiKeyEncrypted }; }
export function loadLLMSettings(file) { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { ...DEFAULT_LLM_SETTINGS }; }
export function llmDegradedCall(settings, opts = {}) {
  const mode = ["unavailable", "timeout", "error"].includes(opts.mode) ? opts.mode : "unavailable";
  return { ok: false, degraded: true, mode, maxAutoPromote: "candidate-only", detail: LLM_DEGRADATION[mode] || LLM_DEGRADATION.error };
}
export function chargeSkillResult(budgetReport, skillName, text, opts = {}) {
  const maxSingle = Number(opts.maxSingleTokens) || 800;
  let tokens = estimateTokens(text);
  let capped = false;
  if (tokens > maxSingle) { tokens = maxSingle; capped = true; }
  const recallLeft = Math.max(0, budgetReport.blocks.recall.limit - budgetReport.blocks.recall.used);
  const reserveLeft = Math.max(0, budgetReport.blocks.reserve.limit - (budgetReport.blocks.reserve.used || 0));
  const fromRecall = Math.min(recallLeft, tokens);
  const need = tokens - fromRecall;
  const fromReserve = Math.min(reserveLeft, need);
  const uncharged = need - fromReserve;
  budgetReport.blocks.recall.used += fromRecall;
  budgetReport.blocks.reserve.used = (budgetReport.blocks.reserve.used || 0) + fromReserve;
  budgetReport.used = (budgetReport.used || 0) + fromRecall + fromReserve;
  budgetReport.remaining = Math.max(0, budgetReport.total - budgetReport.used);
  budgetReport.overBudget = budgetReport.used > budgetReport.total;
  budgetReport.warnings = budgetReport.warnings || [];
  if (uncharged > 0) budgetReport.warnings.push({ type: "skill-uncharged", skill: skillName, tokens: uncharged, action: "rejected-over-budget" });
  budgetReport.trace.push({ action: "skill-charge", skill: skillName, tokens: fromRecall + fromReserve, chargedRecall: fromRecall, chargedReserve: fromReserve, uncharged });
  budgetReport.skillCharges = budgetReport.skillCharges || [];
  budgetReport.skillCharges.push({ skill: skillName, tokens, capped, cappedTo: capped ? maxSingle : null, chargedRecall: fromRecall, chargedReserve: fromReserve, uncharged, withinSingleLimit: !capped });
  return { ok: uncharged === 0, tokens, capped, cappedTo: capped ? maxSingle : null, chargedRecall: fromRecall, chargedReserve: fromReserve, uncharged, rejected: uncharged > 0, withinSingleLimit: !capped };
}
