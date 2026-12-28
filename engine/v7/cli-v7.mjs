// v7 F1 CLI: memv7 commands (status/budget/memory/profile/gate/patrol/candidates/config).
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate } from "./quality-gate.mjs";
import { loadMemoryState, saveMemoryState, loadProject, searchMemory, correctMemory, matchProfiles, feedbackProfile, approveCandidate, approveR0Candidate, resolveConflict } from "./memory-layers.mjs";
import { assembleRound, selfCheckInjection, manualDeleteMemory, loadLLMSettings, publicLLMSettings, saveLLMSettings } from "./budget-inject.mjs";
import { patrol, undoDiff } from "./patrol.mjs";
import { buildGateReport } from "./gate-report.mjs";

const bool = (v) => v === true || v === "true" || v === "1";
function parse(argv) {
  const positional = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { const k = a.slice(2); const n = argv[i + 1]; if (n !== undefined && !n.startsWith("--")) { flags[k] = n; i++; } else flags[k] = true; }
    else positional.push(a);
  }
  return { positional, flags };
}
function statePath(flags) { return flags.state || join(flags["data-dir"] || flags.data || process.cwd(), "memory", "v7-state.json"); }
function loadState(flags) { const f = statePath(flags); const s = existsSync(f) ? loadMemoryState(f) : null; return { file: f, state: s }; }

export async function runV7Cli(argv, flagsIn = null) {
  const parsed = flagsIn ? { positional: argv, flags: flagsIn } : parse(argv);
  const { positional, flags } = parsed;
  const sub = positional[0] || "help";
  const { file, state } = loadState(flags);
  const reply = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj) + "\n"); return code; };
  if (sub === "help") { process.stdout.write("v7 commands: status | budget | memory list|search|correct|delete | profile list|match|feedback | gate | patrol [--apply] | candidates list|approve|reject (layer M|R1|H|R0) | conflicts list|resolve | config show|set-llm\n"); return 0; }
  if (sub === "config") {
    const action = positional[1] || "show";
    const llmFile = flags.file || join(flags["data-dir"] || process.cwd(), "memory", "llm.json");
    if (action === "show") return reply({ ok: true, settings: publicLLMSettings(loadLLMSettings(llmFile)) });
    if (action === "set-llm") { const r = saveLLMSettings(llmFile, { provider: flags.provider, baseUrl: flags["base-url"], model: flags.model, apiKey: flags["api-key"] }, { secret: flags.secret || "" }); return reply(r, r.ok ? 0 : 2); }
    return reply({ ok: false, error: "unknown-config-action" }, 2);
  }
  if (!state) return reply({ ok: false, error: "state-not-found", file }, 3);
  const project = flags.project || "";
  const save = () => saveMemoryState(file, state);
  if (sub === "status") return reply({ ok: true, projects: Object.keys(state.projects).length, activeProfiles: state.profiles.filter((p) => p.status === "active").length, candidates: { M: state.candidates.M.length, R1: state.candidates.R1.length, H: state.candidates.H.length }, r0: { builtin: state.r0.builtin.length, active: state.r0.active.length, candidates: state.r0.candidates.length }, conflictQueue: state.conflictQueue.length });
  if (sub === "budget") {
    if (!project) return reply({ ok: false, error: "project-required" }, 2);
    const q = String(flags.query || "");
    const round = assembleRound(state, project, { text: q }, { profile: flags.profile || "8000" });
    if (!round.ok) return reply(round, 2);
    return reply({ ok: true, budget_report: round.budget_report, counts: Object.fromEntries(Object.entries(round.blocks).map(([k, v]) => [k, v.length])), selfCheck: selfCheckInjection(round, state, project, { text: q }) });
  }
  if (sub === "memory") {
    const action = positional[1] || "list";
    if (!project) return reply({ ok: false, error: "project-required" }, 2);
    if (action === "list") { const lp = loadProject(state, project); return reply(lp.ok ? { ok: true, memories: lp.memories.map((m) => ({ id: m.id, text: m.text, provenance: m.provenance })), rules: lp.rules.map((r) => ({ id: r.id, text: r.text })), strategies: lp.strategies.length } : lp, lp.ok ? 0 : 2); }
    if (action === "search") { const r = searchMemory(state, project, String(flags.query || "")); return reply({ ok: r.ok, hits: (r.hits || []).map((m) => ({ id: m.id, text: m.text, cold: m.cold })) }, r.ok ? 0 : 2); }
    if (action === "correct") { const r = correctMemory(state, project, String(flags.id || ""), { text: String(flags.text || ""), by: flags.by || "auto", messageId: "cli" }); if (r.ok) save(); return reply(r, r.ok ? 0 : 2); }
    if (action === "delete") { const r = manualDeleteMemory(state, project, String(flags.id || ""), { confirm: bool(flags.confirm), backupDir: flags["backup-dir"] || join(flags["data-dir"] || process.cwd(), "trash"), by: flags.by || "user" }); if (r.ok) save(); return reply(r, r.ok ? 0 : 2); }
    return reply({ ok: false, error: "unknown-memory-action" }, 2);
  }
  if (sub === "profile") {
    const action = positional[1] || "list";
    if (action === "list") return reply({ ok: true, profiles: state.profiles.map((p) => ({ id: p.id, groupKey: p.groupKey, status: p.status, rule: p.rule, evidenceCount: (p.evidenceRefs || []).length })) });
    if (action === "match") return reply({ ok: true, hits: matchProfiles(state, { text: String(flags.query || ""), fileExt: flags["file-ext"], tool: flags.tool, intent: flags.intent }) });
    if (action === "feedback") { const r = feedbackProfile(state, String(flags.id || ""), String(flags.action || ""), { by: flags.by || "auto" }); if (r.ok) save(); return reply(r, r.ok ? 0 : 2); }
    return reply({ ok: false, error: "unknown-profile-action" }, 2);
  }
  if (sub === "gate") {
    if (flags.report) return reply(buildGateReport({}));
    if (!flags.text) return reply({ ok: false, error: "text-required" }, 2);
    return reply(evaluate({ agent: "cli", session: "cli", turn: 1, eventTs: new Date().toISOString(), source: "prod", project: project || "cli", text: String(flags.text), provenance: "user_quote" }));
  }
  if (sub === "patrol") {
    const pr = patrol(state, { now: Date.now(), validProjectIds: Object.keys(state.projects), scenarios: [], negatives: [] });
    if (bool(flags.apply)) save();
    return reply({ ok: true, summary: pr.summary, diffs: pr.diffs.length, queues: pr.queues.length });
  }
  if (sub === "candidates") {
    const action = positional[1] || "list";
    if (action === "list") { const layer = String(flags.layer || "").toUpperCase(); if (layer === "R0") return reply({ ok: true, total: state.r0.candidates.length, candidates: state.r0.candidates.map((c) => ({ layer: "R0", id: c.id, text: String(c.text || "").slice(0, 120), status: c.status, evidenceCount: (c.evidenceRefs || []).length })) }); if (layer && !state.candidates[layer]) return reply({ ok: false, error: "bad-layer" }, 2); const all = layer ? (state.candidates[layer] || []).map((c) => ({ layer, ...c })) : [...state.candidates.M.map((c) => ({ layer: "M", ...c })), ...state.candidates.R1.map((c) => ({ layer: "R1", ...c })), ...state.candidates.H.map((c) => ({ layer: "H", ...c }))]; const filtered = project ? all.filter((c) => c.projectId === project || c.layer === "H") : all; return reply({ ok: true, total: filtered.length, candidates: filtered.map((c) => ({ layer: c.layer, id: c.id, groupKey: c.groupKey, text: String(c.text || c.rule || "").slice(0, 120), evidenceCount: (c.evidenceRefs || []).length })) }); }
    if (action === "approve" || action === "reject") {
      const layer = String(flags.layer || "").toUpperCase();
      const id = String(flags.id || "");
      if (layer === "R0") { const r = approveR0Candidate(state, id, { by: flags.by || "auto", approve: action === "approve", ackFullQuote: bool(flags["ack-full-quote"]) }); if (r.ok) save(); return reply(r, r.ok ? 0 : 2); }
      const r = approveCandidate(state, layer, id, { by: flags.by || "auto", approve: action === "approve", ackFullQuote: bool(flags["ack-full-quote"]) });
      if (r.ok || r.queueId) save();
      return reply(r, r.ok ? 0 : 2);
    }
    return reply({ ok: false, error: "unknown-candidates-action" }, 2);
  }
  if (sub === "conflicts") {
    const action = positional[1] || "list";
    if (action === "list") return reply({ ok: true, total: state.conflictQueue.length, conflicts: state.conflictQueue.map((q) => ({ id: q.id, type: q.type, projectId: q.projectId, existingId: q.existingId, candidateText: String((q.candidate && q.candidate.text) || "").slice(0, 120) })) });
    if (action === "resolve") { const r = resolveConflict(state, String(flags.id || ""), String(flags.action || ""), { by: flags.by || "auto" }); if (r.ok) save(); return reply(r, r.ok ? 0 : 2); }
    return reply({ ok: false, error: "unknown-conflicts-action" }, 2);
  }
  return reply({ ok: false, error: "unknown-command", sub }, 2);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) { const code = await runV7Cli(process.argv.slice(2)); process.exit(code); }
