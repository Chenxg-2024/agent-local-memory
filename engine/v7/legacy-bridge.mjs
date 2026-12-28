// v7 F3 legacy bridge: single-chain wiring (memory-layers only), gray switch, legacy read-only compat, rollback.
import { existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { ArchiveStore, redactAll } from "./archive-store.mjs";
import { distill } from "./distill.mjs";
import { createMemoryState, addProject, loadMemoryState, saveMemoryState, loadProject, searchMemory, matchProfiles, registerProfiles, importDistill } from "./memory-layers.mjs";
import { assembleRound, selfCheckInjection } from "./budget-inject.mjs";

export const LEGACY_ADAPTERS = { policy: "memory-consumption-policy.mjs", habits: "habits.mjs", autodistill: "autodistill.mjs", hookBridge: "hook-bridge.mjs", localMemory: "local-memory.ts", capture: "capture.mjs" };
export function grayBucket(projectId) { return parseInt(createHash("sha256").update("v7gray:" + String(projectId || "")).digest("hex").slice(0, 4), 16) % 100; }
export function isV7Enabled(projectId, opts = {}) { if (opts.enabled === false) return false; if (opts.enabled === true && opts.force === true) return true; const percent = Number.isFinite(Number(opts.grayPercent)) ? Math.max(0, Math.min(100, Number(opts.grayPercent))) : 100; if (percent >= 100) return true; if (percent <= 0) return false; return grayBucket(projectId) < percent; }
function clone(v) { return JSON.parse(JSON.stringify(v)); }

export function createLegacyBridge(opts = {}) {
  const dataDir = opts.dataDir || ".";
  const stateFile = opts.stateFile || join(dataDir, "memory", "v7-state.json");
  const bridgeOpts = { enabled: opts.enabled, force: opts.force === true, grayPercent: opts.grayPercent };
  const legacyStore = opts.legacyStore || { records: [] };
  const now = () => (typeof opts.now === "function" ? opts.now() : (opts.now || Date.now()));
  let state = existsSync(stateFile) ? loadMemoryState(stateFile) : createMemoryState();
  state.bridgeHistory = state.bridgeHistory || [];
  let arch = null;
  const archive = () => { if (!arch) { if (opts.archiveStore) arch = opts.archiveStore; else { mkdirSync(join(dataDir, "archive"), { recursive: true }); arch = new ArchiveStore(dataDir); } } return arch; };
  const grayOff = () => bridgeOpts.enabled === false || Number(bridgeOpts.grayPercent) === 0;
  const persist = () => { mkdirSync(dirname(stateFile), { recursive: true }); saveMemoryState(stateFile, state); };
  const audit = (action, detail) => { state.bridgeHistory.push({ action, at: now(), ...detail }); };
  const ensureProject = (projectId, path) => { if (!state.projects[projectId]) addProject(state, { id: projectId, name: projectId, path: path || "legacy/" + projectId, now: now() }); return state.projects[projectId]; };

  const bridge = {
    dataDir, stateFile, state: () => state, opts: bridgeOpts,
    enabled(projectId) { return isV7Enabled(projectId, bridgeOpts); },
    captureTurn(input = {}) {
      const projectId = String(input.projectId || input.mem && input.mem.pid || "legacy-default");
      if (!bridge.enabled(projectId)) { audit("capture-skipped", { projectId, reason: "gray-disabled-legacy-readonly" }); return { ok: false, mode: "legacy-readonly", skipped: true, reason: "v7-disabled" }; }
      try {
        ensureProject(projectId, input.projectDir);
        const rawText = String(input.text || "").trim();
        if (!rawText) return { ok: false, reason: "empty" };
        const red = redactAll(rawText);
        const text = red.text;
        const ev = { project: projectId, agent: input.agent || "opencode", session: input.sessionID || input.session || "legacy-session", turn: Number(input.turn) || 0, eventTs: input.eventTs || new Date(now()).toISOString(), ingestedAt: new Date(now()).toISOString(), role: input.role || "user", source: input.source === "test" || input.source === "probe" ? input.source : "prod", text };
        const w = archive().append(ev);
        if (!w || w.ok === false) { audit("capture-v7-archive-failed", { projectId }); return { ok: false, mode: "v7", error: "archive-write-failed" }; }
        if (w.duplicate) { audit("capture-v7-duplicate-skip", { projectId, eventId: w.id || "" }); return { ok: true, mode: "v7", duplicate: true, eventId: w.id || "", imported: null }; }
        const distillFn = opts.distillFn || distill;
        const d = distillFn([ev], { projectId, now: now(), llmMode: opts.llmMode || "available" });
        registerProfiles(state, d.profiles, { now: now() });
        const imp = importDistill(state, projectId, d, { now: now() });
        audit("capture-v7", { projectId, archived: true, eventId: w.id || "", imported: { memories: imp.memories, rules: imp.rules, candidatesM: imp.candidatesM, candidatesR1: imp.candidatesR1 } });
        persist();
        return { ok: true, mode: "v7", eventId: w.id, duplicate: false, redacted: red.kinds, imported: imp, distill: { memories: d.memories.length, rules: d.rules.length, profiles: d.profiles.length } };
      } catch (e) {
        try { audit("capture-v7-error", { projectId, error: String((e && e.message) || e) }); } catch (e2) {}
        return { ok: false, mode: "v7", error: "v7-error:" + String((e && e.message) || e) };
      }
    },
    policyEvaluate(projectId, query = {}) {
      if (!bridge.enabled(projectId)) { const records = clone((legacyStore.records || []).filter((r) => !r.projectId || r.projectId === projectId)); return { ok: true, mode: "legacy-readonly", readOnly: true, legacyRecords: records }; }
      const round = assembleRound(state, projectId, { text: String(query.text || "") }, { profile: query.profile || "8000" });
      return round.ok ? { ok: true, mode: "v7", budget_report: round.budget_report, selfCheck: selfCheckInjection(round, state, projectId, { text: String(query.text || "") }), counts: Object.fromEntries(Object.entries(round.blocks).map(([k, v]) => [k, v.length])) } : { ok: false, mode: "v7", error: round.error };
    },
    habitsFind(projectId, query = {}) {
      if (!bridge.enabled(projectId)) return { ok: true, mode: "legacy-readonly", readOnly: true, habits: clone(legacyStore.habits || []) };
      return { ok: true, mode: "v7", matches: matchProfiles(state, { text: String(query.text || "") }), profiles: state.profiles.filter((p) => p.status === "active").map((p) => ({ id: p.id, groupKey: p.groupKey, rule: p.rule })) };
    },
    autoDistillOnce(projectId, events = []) {
      if (!bridge.enabled(projectId)) { audit("autodistill-skipped", { projectId, reason: "gray-disabled-legacy-readonly" }); return { ok: false, mode: "legacy-readonly", skipped: true }; }
      ensureProject(projectId);
      const d = distill(events, { projectId, now: now(), llmMode: opts.llmMode || "available" });
      registerProfiles(state, d.profiles, { now: now() });
      const imp = importDistill(state, projectId, d, { now: now() });
      audit("autodistill-v7", { projectId, imported: { memories: imp.memories, rules: imp.rules } });
      persist();
      return { ok: true, mode: "v7", imported: imp };
    },
    hookProcess(payload = {}) {
      const projectId = String(payload.projectId || payload.cwd || "legacy-default");
      if (!bridge.enabled(projectId)) return { mode: "legacy-readonly", skipped: true, disableV7: true };
      const res = bridge.captureTurn({ projectId, text: payload.prompt || payload.text || "", sessionID: payload.sessionID, turn: payload.turn, projectDir: payload.cwd });
      return { mode: "v7", captured: res.ok, result: res };
    },
    localMemoryRead(projectId) {
      if (!bridge.enabled(projectId)) return { ok: true, mode: "legacy-readonly", readOnly: true, records: clone((legacyStore.records || []).filter((r) => !r.projectId || r.projectId === projectId)) };
      const lp = loadProject(state, projectId);
      return lp.ok ? { ok: true, mode: "v7", readOnly: false, memories: lp.memories, rules: lp.rules, strategies: lp.strategies } : { ok: false, mode: "v7", error: lp.error };
    },
    localMemoryWrite(projectId, payload = {}) {
      if (!bridge.enabled(projectId)) return { ok: false, mode: "legacy-readonly", readOnly: true, error: "legacy-readonly-no-write" };
      return bridge.captureTurn({ projectId, text: payload.text, sessionID: payload.sessionID || "local-memory", turn: payload.turn || 0, source: payload.source });
    },
    search(projectId, query) { if (!bridge.enabled(projectId)) return { ok: true, mode: "legacy-readonly", readOnly: true, hits: clone((legacyStore.records || []).filter((r) => String(r.text || "").includes(String(query || "")))) }; return { ...searchMemory(state, projectId, query), mode: "v7" }; },
    checkpoint() { if (grayOff()) return { ok: false, mode: "legacy-readonly", error: "v7-disabled-readonly" }; const snap = JSON.stringify(state); state.bridgeHistory.push({ action: "checkpoint", at: now() }); persist(); return { ok: true, snapshot: snap, historyLength: state.bridgeHistory.length }; },
    rollback(snapshot) {
      if (grayOff()) return { ok: false, mode: "legacy-readonly", error: "v7-disabled-readonly" };
      if (typeof snapshot !== "string") return { ok: false, error: "snapshot-required" };
      let restored = null;
      try { restored = JSON.parse(snapshot); } catch (e) { return { ok: false, error: "invalid-snapshot-json" }; }
      if (!restored || typeof restored !== "object" || !restored.projects || typeof restored.projects !== "object" || Array.isArray(restored.projects)) return { ok: false, error: "invalid-snapshot-shape" };
      restored.profiles = Array.isArray(restored.profiles) ? restored.profiles : [];
      restored.bridgeHistory = Array.isArray(restored.bridgeHistory) ? restored.bridgeHistory : [];
      restored.bridgeHistory.push({ action: "rollback", at: now() });
      const prev = state; state = restored;
      try { persist(); } catch (e) { state = prev; return { ok: false, error: "persist-failed" }; }
      return { ok: true, mode: "v7", memories: Object.values(state.projects).reduce((a, p) => a + (p.memories || []).length, 0), historyLength: state.bridgeHistory.length };
    },
    close() { if (arch) arch.close(); },
  };
  return bridge;
}
