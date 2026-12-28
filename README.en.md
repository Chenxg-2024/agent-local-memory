# agent-local-memory 1.6.0 (v7 unified memory layers)

作者：Ansel Chen

[简体中文](README.md) | English

**Local cross-project persistent memory and skill management for multiple agents — OpenCode-first, with Pi / WorkBuddy / Codex / Loomy / Hermes support; precise recall, v7 unified memory layers (R0 Global Iron Rules / R1 Project Iron Rules / M Project Memory / T Scenario Strategy / H User Profile / G Governance & Distillation / A Raw Archive; legacy P0–P6 are compatibility aliases only; skills use their own 0–9 priority), dynamic budget/recall, cache-friendly injection preserving provider prefix cache. Evolved from the principles of the `opencode-local-memory` plugin.**

A local memory and skill infrastructure: it stores project conventions, facts, preferences, decisions and reusable workflows on your own machine, recalls the relevant context for the next request, keeps R0/R1 iron rules stable in context, and turns repeated experience into reusable skills.

> Current version: **1.6.0** (releaseLabel `1.6.0`) · See [CHANGELOG.md](CHANGELOG.md)
>
> Updated 2026-12-26 (1.6.0): official memory layers are unified as **R0 Global Iron Rules / R1 Project Iron Rules / M Project Memory / T Scenario Strategy / H User Profile / G Governance & Distillation / A Raw Archive** (legacy P0–P6 are compatibility aliases only: P0→R0/R1, P1 confirmed project iron rules→R1 (candidates/global scope→G), P2–P3→G, P4→M, P5–P6→A). CLI/GUI/query functions use layers and conditions (`--layer`, `--condition "layer=R0,kind=fact,status=active"`, `/api/memories?layer=…&condition=…`). Cleaned expired/polluted/auto-tool fragments and temporary files from the real store; version upgraded to 1.6.0, and the runtime is upgraded to 1.6.0 by the installer (verified by `install-postcheck` across the three `runtime.json` files and `/health`). v7 is a parallel engine: the legacy default path is not switched; use `memory v7 …`, the `/v7` console or explicit `v7Bridge`, with `checkpoint`/`rollback` for rollback.
>
> Updated 2026-12-25 (1.5.14-fixed r3): the upgrade mandatory-check spec is upgraded to U2 (U-35 GUI process convergence, U-36 real installer regression and failure injection, U-37 post-install state consistency, U-38 static script rules, U-39 Linux conditional item, U-40 data backup and WAL/journal recovery); fixed the orphaned GUI backend leak (`gui --restart` now terminates pid and backendPid separately and sweeps orphan backends of the same dataRoot; the installer reclaims `backendPid` plus same-dataRoot orphans); added `gui-process-check`, `install-postcheck` and `check-static-rules` checks wired into the gate; fixed 5 remaining PS5.1 BOM writes.
>
> Updated 2026-12-25 (1.5.14-fixed r2): added the Windows main-menu entry `install.cmd` (install/upgrade, repair, status check, uninstall, exit); manual, `-Yes` and non-interactive installs now all default to OpenCode; fixed 10 installer gaps (complete rollback, host cleanup moved after the runtime commit point, Codex legacy MCP controlled by the keep-old choice, GUI PID identity check, host-in-use detection, Pi/Loomy/Codex preflight, releaseLabel propagation, integrity check severity levels, static PowerShell variable gate, real install regression); runtime and package rebuilt.

## Features

### 1.6.0 unified memory layers and query conditions (2026-12-26)

- Official layers (the only user-facing taxonomy): `R0 Global Iron Rules` (injected globally every turn; preinstalled/manual/governance-candidate human acceptance), `R1 Project Iron Rules` (confirmed project P1 iron rules map here; classification only, injection behavior unchanged; candidates/global scope map to G), `M Project Memory` (project conventions/facts/decisions/calibers, retained without a 30-day TTL), `T Scenario Strategy`, `H User Profile`, `G Governance & Distillation` (distillation outputs/candidates/patrol/conflicts), `A Raw Archive` (raw events/summary evidence/index).
- Real-store layer snapshot (1341 records at cleanup completion): R0 6 / R1 3 / M 1315 / T 0 / H 0 / G 15 / A 2 (R0 contains priority-0 global iron rules only; confirmed project P1 → R1; global-scope P1 and P2/P3 → G; R1 is classification only and does not change injection behavior; at receipt update the live store had 1612 records — the 271 added were normal OpenCode auto-captured tool summaries after cleanup, not manual content). `T` and `H` are term/query/condition layers only in this release with no dedicated write entry yet (writes still use the existing kind/scope mechanisms; records with an explicit `layer` field are recognized by queries).
- CLI: `memory list --layer R0|R1|M|T|H|G|A`, `memory search "query" --layer …`, `--condition "layer=R0,scope=global,kind=fact,status=active"`, `memory stats` reports layer counts. Legacy `--priority` remains a compatibility alias (P0→R0/R1, P1 confirmed project→R1 / candidate or global scope→G, P2–P3→G, P4→M, P5–P6→A). Condition keys: `layer,scope,kind,tag` (multi-value with `+`), `status,title`; unknown keys or invalid values fail explicitly (CLI exit code 2; API 400 `invalid-condition`) instead of silently widening the filter.
- GUI/API: layer badges/filter dropdown/condition input/bulk actions use v7 layer terms; `/api/memories?layer=…&condition=…` returns `layer`/`layerLabel`; `/api/stats` returns `layers`; invalid layer → 400 `invalid-layer`.
- Real-store cleanup (2026-12-26): backups `backups/daily/2026-12-26.tgz` and `backups/pre-cleanup-20261226021314` taken before cleanup and archived to `history/archive/cleanup-20261226/` (not rotated); deleted 11500 records (expired 21, pollution 414, auto tool fragments 11000, auto-tagged meaningless notes 65), restored 139 manual/untagged records from backup (22 notes without auto tags + 61 user/fact pollution records with cli/unknown source + 56 note pollution records with unknown source; 139/139 verified present), snapshot after cleanup 1341; per-record IDs/rules/cross-tab in `output/cleanup-real-store-20261226-deleted-audit.json`, receipt in `output/cleanup-real-store-20261226.json`.
- Legacy P0–P6 remain as compatibility aliases only and are no longer interface labels; old terms in historical release notes are kept for traceability.

### 1.5.14-fixed r3 mandatory checks and process convergence (2026-12-25)

- **Upgrade mandatory-check spec U2**: `docs/UPGRADE-SPEC.md` adds U-35..U-40, execution-scope classes and the "Windows delivery pass / conditional items unverified" wording (U-39 Linux is conditional; U-16/U-26 are periodic observations); other docs only reference it.
- **GUI process convergence (fixes orphan backend leak)**: `memory gui --restart` terminates the old gateway and its backend separately and sweeps orphan `--backend-only` backends of the same dataRoot; the installer also reclaims the old `backendPid` and same-dataRoot orphans (matched by command line identity, never by process name); tests sweep sandbox backends on exit. After cleaning 23 stale backends, `gui-process-check` passes (only 1 live backend).
- **Check scripts**: `node tools/gui-process-check.mjs` (U-35, with `--clean-orphans [--apply]`), `node tools/install-postcheck.mjs` (U-37), `node tools/check-static-rules.mjs` (U-38: PS5.1 no BOM config writes, Ask-CloseHost condition, gate full args), wired into `change-gate` / post-install verification.
- **Installer additions**: `install-r2` now also covers "old runtime still starts after rollback (mock `/health`)", "`-WizardDefaults` default-path real install" and "menu input 5 exits"; fixed 5 remaining `Set-Content -Encoding UTF8` (PS5.1 BOM) writes in `install.ps1`/`uninstall.ps1` to UTF-8 without BOM.

### 1.5.14-fixed r2 installer hardening (2026-12-25)

- **Full menu entry**: double-click or run `install.cmd` on Windows to open the main menu: 1 install/upgrade, 2 repair/reinstall (incremental), 3 read-only status check, 4 uninstall, 5 exit; `install.cmd /help` and `install.cmd /status` also work. Host menu: 1 OpenCode (default), 2 Codex, 3 WorkBuddy, 4 Pi, 5 Loomy, 6 Hermes, 7 all detected hosts; pressing Enter, `-Yes` or a non-interactive run defaults to OpenCode.
- **Safer upgrade with real rollback**: the pre-upgrade backup covers code directories, root files and `runtime\node-run.cmd`/`system-node.json`; failures during copy or validation roll back completely and remove files added by this run, leaving host plugins/config untouched; WAL validation failure keeps the new package plus `install-state.json` for retry after repair.
- **Config preflight**: read-only checks before installing for Codex `hooks.json`, WorkBuddy `settings.json`, Pi `mcp.json`, Loomy `opencode.json` (plus Codex `config.toml` readability with `-WithMcp`); malformed JSON aborts without writing anything (`-DryRun` performs the same preflight).
- **Safety and severity levels**: before stopping an old GUI the installer verifies the PID identity from its command line (if it cannot read the command line it does not kill); when the shared runtime lives under OpenCode's plugins directory, installing other hosts still checks for a running OpenCode; the "disable old versions" choice controls old plugins/skills and legacy Codex MCP together; hash/manifest mismatches fail hard while extra files outside the package only warn.
- **Release label everywhere**: the package, runtime `runtime.json`, both pointers (`~/.config/agent-local-memory/runtime.json` and `~/.agent-memory/runtime.json`, refreshed together), `install-state.json` and the banner now carry `releaseLabel=1.5.14-fixed-r2` while keeping `version=1.5.14`; GUI `/health` and the WorkBuddy `plugin.json` `version` stay `1.5.14`.

### New in 1.5.14

- **alm-mcp-v1 v1.5 standard-compliance auto admission (2026-12-21, 1.5.14)**: publishes `alm-mcp-v1 v1.5` (`standardVersion:"1.5"`, manifest `schema:1` unchanged, product 1.5.14); `official` admission now auto-admits and auto-issues an HMAC ticket when standard compliance checks pass (L0–L2 automatic, L3 high-privilege still requires explicit confirmation); allowlist becomes an optional trust hint and no longer blocks compliant plugins; `source-not-allowlisted` is no longer produced; CLI `memory mcp validate/admit` defaults to official standard compliance and HTTP `/api/mcp-plugins/admit` auto-admits L0–L2; plugin-side interfaces/commands remain v1.4-compatible with no new mandatory manifest fields; plugin-glm 0.11.1 can pass automatic compliance validation and managed upgrade under the new standard.
- **ALM global rule "GLM 5-Whys 3-Checks" (2026-12-23)**: global P0 rule #7 (`BASELINE_P0` v3) plus builtin P0 skill `glm-five-whys-three-checks`; triggers `GLM 五问三查`, `五问三查`, and GLM plan/decision review (ordinary plugin-glm status queries do not trigger). On trigger: write spec/plan/tasks with Spec Kit first, then submit to GLM adversarial review; for each decision/plan, ask 5 Whys to reach the root cause and answer "can it be optimized / is there a better method / will it conflict?"; no implementation before review passes, revise and resubmit on failure, missing items do not count as pass. `memory skill register-builtins` + `memory skill sync --force` syncs all hosts (opencode/workbuddy/codex/pi/hermes/loomy); the real global P0 gets rule #7 with backup; `p0-baseline` v3 adds new baseline keys when upgrading from v2 without overwriting user changes or tombstones.
- **Node backend memory guard self-lock fix and budget calibration (2026-12-23)**: defaults changed from 512/1024 MB to `nodeMemorySoftMB=1024` and `nodeMemoryHardMB=2048` (range 128–8192, soft<hard clamped; `nodeMemoryRestartMode=restart` was explicit, not granted by autoGate). `restart-blocked` read-only degradation now has a controlled recovery path: a GUI banner button "解除只读并重启后端" and `POST /api/node-guard/recover` (same Host/Origin/token authentication; accepted only while blocked; validates 128–8192 integers, `hard > soft` and `hard > current RSS`; invalid budget returns 400 `invalid-budget`, stays read-only and audits `recovery-rejected`; concurrent recovery/restart returns 409 `recovery-in-flight` single-flight lock; a valid request persists thresholds and returns 202 `node-guard-recovering`, remains blocked while forcing a same-port safe restart with the new budget passed to the child, clears storm history and unblocks only after the new backend `/health` is ready, auditing `recovery-requested` → `draining(reason=guard-recover)` → `recovery-committed` → `recovered`; failure/cancel stays blocked, keeps history and audits `recovery-failed`). During degradation ALM GUI/HTTP write `/api` requests still return 503 (direct CLI/host write paths are outside this HTTP gate) and resume after recovery. Details in `docs/BLUEPRINT.md` `#node-guard-recovery`, `docs/REVIEW-1.5.14.md` and `tests/node-governance.mjs`.

### 1.5.13 new features

- **Cross-agent conversation conclusion sharing** (`autoConclusion` defaults to `off`; opt in with `on`): before recall, each turn reads local host session stores (OpenCode/Loomy SQLite; Codex/WorkBuddy/Pi JSONL) read-only for the current project and stores the final assistant-visible text per turn as project-scope M layer (legacy priority 4) ephemeral `auto-conclusion` notes (tags include `auto-conclusion`/`auto-capture`; TTL follows `autoCaptureTtlDays`; separate daily cap `autoConclusionDailyMax=20`; `autoConclusionMaxChars=1200`; redacted). Fingerprint dedupe and echo protection; kept out of ordinary automatic recall — visible only via the first-turn/continue handoff block (≤1 item / ≤400 chars, with an unverified notice) or explicit `memory search` / `memory handoff`; `memory conversations sync|status` and MCP `memory_handoff`. Test/isolation modes never read real session stores (`conversationRoots="none"` / `AGENT_MEMORY_TEST`).
- **Work-start permission gate**: `AGENTS.md` template (`memory governance init`) + a global P0 rule + built-in skills in the same wording — before any side-effecting action: restate understanding and options, raise blockers and key-decision questions, then ask for explicit permission; `memory governance upgrade` appends idempotently with a backup.
- **Subproject and directory governance**: `memory governance init --subproject` (subproject trio + parent pointer), `memory governance classify` (role priority governance/input/deliverable/tool; ambiguous → needsHuman; `--strict` exit code 4), `memory governance check` (subproject trio/pointer diagnostics), `configVersion=2` (`output` in roots, explicit bundle row exemption, `upgrade --migrate-config`).
- **P0 governance (merged table + CLI parity)**: a single entry "Global list & P0 candidates" in the memory view merges global records, pending candidates, quarantined candidates and pending conflicts into one table distinguished by a **Category** column; columns: expand / ID (own column) / Category / Priority / Theme·Title / Source / Before → After / Conflict analysis / Status / Actions. Expanded rows are multiple field tables (basic info, score & quarantine, clause list, conflict summary & criteria, conflict targets, source references, before → after, actions & CLI; conflict rows show conflict basic info, side-by-side comparison, A/B clause lists and actions & CLI); expand-all/collapse-all and per-row toggling; a CLI-parity bar sits on top (`memory help`). Global rows: promote to P0, demote (P4/P5/P6, default P6), ignore / restore (disabled, kept), delete (automatic partial backup + confirmation + audit); pending candidates: confirm/merge/replace P0, reject, defer 7 days, coexist, re-isolate (restored from quarantine); quarantined candidates: restore candidate, promote directly to P0 (`confirm:true` double confirmation + audit + `quarantine-restored` tag; L0/L1 conflicts go to the pending queue only, no write, no demotion); conflict rows: keep A / keep B / merge / defer / reject B. Every write asks for confirmation; cancelling returns to the merged table. CLI: `memory p0-candidates --confirm <id|all>`, `--quarantine-restore <id>`, `--quarantine-reisolate <id>`, `--quarantine-promote <id|all> --confirm`, `--resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject`; `memory disable <id...>` / `memory enable <id...>`; `memory forget <id> --confirm` (missing confirmation exits 2 without deleting; writes a partial backup before deleting; aborts if backup fails); `memory priority <id> 0|1 --confirm` (missing confirmation exits 2; unresolved L0/L1 conflict exits 3 without writing).
- **MCP plugin collaboration protocol v0.4**: `memory mcp capabilities|detect|install [--dry-run]|adopt [--dry-run]|rollback [--dry-run]|probe [--deep]|log`; managed install (`install.ps1 -Managed`) with recursion-safe env merge, preseed takeover, `runtimePaths=["config.json","output"]` preserved across upgrade/rollback, one paired rollback snapshot per `opId`, `/health` identity/ready checks, `serviceEnabled`/`pausedByUser`/global switch and Guardian probing; blocks when the official zip asset is missing, zipball only with explicit `--allow-zipball` and marked non-official digest.
- **Rust regression/self-check and alm-mcp-v1 v1.4 (2026-12-20)**: `tools/alm-fastcheck` (pure-std Rust: `inventory/selfcheck/consistency/regress/fix/clean/bench/selftest`; D hot-cache combined ~5.7 ms ≤200 ms; 5-round full regression equivalent 174/174 with positive median wall-clock gain, per user-revised criterion no 10x hard gate; continuing optimization). MCP v1.4 core: full manifest validation (`engine/mcp-manifest-v14.mjs`), allowlist/profile×tier, HMAC admission tickets/revoke (`engine/mcp-admission.mjs`), audit hash chain, HTTP `validate/admit/{id}/admission|tickets|tools/ticket/revoke/audit`, CLI `validate/admit/tools/ticket/pause/resume/upgrade`, exit codes 7/8/9/6, six test suites; GUI capabilities handshake/degraded disable/legacy_degraded and integrationSuspended notices/detail tabs; tests `tests/alm-fastcheck.mjs` and `tests/mcp-admission.mjs`.
- **alm-mcp-v1 v1.4 contract, admission and API test channel (2026-12-20)**: standard identity `alm-mcp-v1` (spec 1.0, manifest `schema:1`, `standardVersion:1.4`, product 1.5.13; 1.x compatible; missing v1.4 fields default to legacy behavior). Manifest fields include `pauseMode` (`stop-only`/`native`), `pauseLevel` (`A`/`B`), `queue.persistence`, `lifecycle.pause`/`lifecycle.resume`, `health.state`/`health.paused`. `GET /api/mcp-plugins/capabilities` returns `standard`/`standardVersion`/`productVersion`/`features.pauseResume`/`apiTestChannel`; GUI disables unsupported actions and shows `legacy_degraded` ("no new dispatch only; in-flight tasks may be lost") and `integrationSuspended` warning banners plus read-only detail tabs. The API test channel (`api-test-channel`) is a one-time HMAC `testToken` bound to purpose/pluginId/path: `POST /api/mcp-admission/test` and `GET /api/mcp-admission/test/{testId}` (loopback-only; fail-closed; six suites: manifest/static/admission/protocol/lifecycle/sandbox); CLI `memory mcp test-token` and `memory mcp test` use the same gate. Admission requires a user-authorized allowlist entry (id + version + manifestHash, optional treeHash/sourceDigest) for `official` profile; `local`/`dev` can be confirmed with audit; `legacy_degraded` tickets keep baseline start/stop/refresh/toggle/rollback/revalidate while denying privilege expansion. New CLI commands: `memory mcp validate <dir|id> --profile official|local|dev`, `memory mcp admit <dir|id> --profile ... --yes [--dry-run]`, `memory mcp tools <id>`, `memory mcp ticket list|show|revoke`, `memory mcp pause|resume <id> --yes`, `memory mcp upgrade <dir|id> --yes`, `memory mcp test-token`, `memory mcp test`, `memory mcp reconcile`, `memory mcp revalidate --yes`, `memory mcp ops`. Specification and schema files in the package: `docs/alm-mcp-v1-v1.4.md`, `docs/alm-mcp-v1-v1.4-版本取代说明.md`, `docs/alm-mcp-v1-manifest-schema-v1.4.json`, `docs/alm-mcp-v1-v1.4-spec-compliance.md`.
- **Rust gateway, Node root-cause governance and event-loop budget (2026-12-20)**: `memory gui` starts the Rust gateway (`tools/alm-gateway/alm-gateway.exe`, parametrized host/port, hot snapshots, SSE stream proxy, `server=rust`/`executor=rust`, dynamic port switch) plus a persistent Node `--backend-only` backend; plugin lifecycle runs through `alm-lifecycle.exe` (Windows Job Object / named mutex / no console window). The Node backend exposes `/api/gateway/snapshot` (loopback-only; the gateway returns 404 to browsers) computed by `engine/plugin-snapshot-worker.mjs` in `worker_threads` every 80 ms; the gateway polls it at a single 80 ms cadence with a 1 s post-write 20 ms boost, and `x-state-age-ms`/`stateAgeMs` are computed from `computedAt`. Configuration: `nodeMemorySoftMB=512`, `nodeMemoryHardMB=1024` (range 128–8192, soft<hard), `nodeMemCacheMax=4` (range 1–8, LRU with flush before evict), `nodeMemoryRestartMode` default `warn-only` (only audits `node.memory.hard`, no auto-restart); switch to `restart` only after sandbox hard-restart tests pass and real-data steady RSS is below 512 MB. Watchdog: 30 s startup grace, soft audit only, 10 s draining of in-flight writes and plugin operations with HTTP 503 `backend-restarting`, same-port replacement after the new backend `/health` is ready (20 s), `node.restart.recovered` recorded by the old process, cancel/rebind restores `gui.pid` without a false recovered record, storm guard blocks after 3 restarts in 10 min (`restart-blocked`, read-only degradation, GUI banner). `/health` and `/api/runtime` expose `nodeGuard{rssMB,heapUsedMB,externalMB,arrayBuffersMB,softMB,hardMB,memoryState,restarts,restartMode,eventLoopLagMs}`; Node event loop lag main acceptance runs a 60 s direct-Node concurrent-8 snapshot + write workload after 10 s warmup (max 5 s-window P95 ≤50 ms, measured 16.38 ms; `tests/node-lag-acceptance.mjs`).
- **Unified consumption policy and explicit handoff**: ordinary recall, distillation intake and auto-conclusions share one eligibility policy (excluding expired auto-capture items, unconfirmed candidates, superseded records, A Raw Archive (legacy P5/P6), etc.); explicit handoff records use `sourceKind=explicit-handoff` as the leading classification and adhere to 1–4000 chars / ≤3000 tokens; P0 candidate confirmation and quarantine promotion write `confirmedBy`/`confirmedAt` audit metadata.
- **Hot-path retrieval optimization**: single snapshot refresh, read-only `getSync`, whole-object top-N copies and finite cosine math reduce retrieval latency on large stores.
- **2026-12-20 UI and garbage-cleanup polish**: the merged table is trimmed to 7 visible columns (select / expand / category / priority / content·title·ID / status / actions) with a one-line summary; expanded details are 2 field tables (basic info / clauses & basis; conflicts: conflict comparison / actions & CLI equivalents); action buttons are a uniform 80×24 in a two-column grid, demotion uses one select, short status pills avoid overlap, and MCP cards grow without clipping. Low-value or meaningless distillation residue (`RAW_JSON`/`memoryBlock`/raw-session residue, incomplete-sentence distillates) is deleted or rejected and removed from counts across distillation/candidate/list paths (including garbage in other project shards, while valid foreign-project memories are never cross-deleted); real-store historical cleanup runs after a full backup. `run-all` now runs concurrently with isolated sandboxes, configurable concurrency and annotated serial retry on timeout; MCP probe timeouts tolerate plugin-glm's occasional slow `/health` (0.9–6.3s) so healthy instances are not misclassified.
- **Decision-briefing P0 rule and P0 skill (2026-12-21)**: new global P0 rule "提请拍板" requires loading `decision-briefing-seven-elements` and producing the four-line decision headline + seven elements + five-tier options + explicit recommendation + impact of not deciding before asking the user to choose, approve, set scope or accept risk; listing pending items only is forbidden; non-blocking notes after acceptance are informational with default advice only. The `AGENTS.md` permission gate and `project-governance` / `project-file-governance` / `agent-local-memory-journal` skills carry the same rule. `decision-briefing-seven-elements` is registered as a builtin P0 skill with `references/REFERENCE.md` and enters the P0 skill index.
- **First-start auto gate for new installs (2026-12-21, revised after GLM review)**: enabled only for a fresh install (the installer writes `node-auto-gate-pending.json` when there was no previous runtime and no existing memory data; upgrades/existing installs without the marker skip without changing configuration) with no explicit `nodeMemoryRestartMode`: start in `warn-only`, wait 30s for startup to settle (`--node-auto-gate-start-ms`, test override), then observe for 30s (`--node-auto-gate-ms`). It passes when RSS peak/last stay below `nodeMemorySoftMB`, at least one event-loop window exists with P95 ≤50ms, no hard-line warning occurred and the budget is valid: persist `nodeMemoryRestartMode=restart` first, then write `node-auto-gate.json` (passed) and audit `node.restart.gate-start` → `node.restart.gate-passed`. On failure stay `warn-only`, record failed+attempts and allow at most 3 retries (`failed-terminal` after the third failure). A pass marker with missing configuration is re-evaluated rather than trusted; explicit configuration takes precedence even with a pending marker; the marker is written atomically; `--node-auto-gate-force/--node-auto-gate-fail/--node-auto-gate-start-ms/--node-auto-gate-ms` only take effect in the test-isolation environment (`AGENT_MEMORY_TEST=1`); `/api/runtime` exposes `nodeGuard.autoGate` state/reason/attempts/RSS peak/event-loop P95. The installer's fresh-install pending write is asserted by `tests/install-duplicate.mjs` (real temporary HomeRoot install) and `tests/node-policy.mjs` statically asserts the pending write comes before post-install checks (`p0-baseline apply`). P0 baseline is 1187/1200 tokens (13 tokens margin, asserted by test). Isolated plugin-glm propagation retest (temporary data dir, random port, temporary profile, `autoStart=false`; real 9030 untouched) measured native pause/resume propagation on the real 0.11.0 package.

### Precise memory management and recall

- **Project isolation + global sharing**: one memory store per project; cross-project conventions in global scope; all connected agents share the same local data.
- **v7 memory layers (official taxonomy; legacy P0–P6 are aliases only)**: R0 Global Iron Rules stay in system every turn (global scope keeps R0 only); R1 Project Iron Rules (confirmed project P1; classification only, injection behavior unchanged) and M Project Memory are eligible every turn for on-demand relevance recall (no round gate; relevance + priority ordering weight, bounded by budget/item caps; project scope by default); G Governance & Distillation carries distillation outputs/candidates/patrol/conflicts; T Scenario Strategy and H User Profile are term/query/condition layers in this release (0 records in the real store); A Raw Archive (summary+evidence / index archive) is manual-only and never auto-injected.
- **Non-decaying facts**: `kind=fact` is excluded from time decay and fragment eviction.
- **Hybrid recall**: bilingual keyword search + optional local ONNX embeddings (`bge-small-zh-v1.5`); keyword-only fallback when unavailable.
- **Structured facts**: `subject / attribute / value / validFrom`, version filtering and one-hop entity expansion.
- **Precision filters**: semantic relative window, anchor-word matching, small-talk intent filtering.
- **Stable injection**: R0 Global Iron Rules stay in system; recallable layers (R1/M etc.) are appended as dynamic blocks to the latest user message without rewriting history, preserving the provider prefix cache.
- **Reliability**: cross-process locks, WAL, snapshots, daily/weekly/monthly backups, `memory doctor`.
- **Automatic capture (on by default since 1.5.12)**: `autoCapture` defaults to `prompt` — the OpenCode plugin and WorkBuddy/Codex hooks store user prompts (≥20 chars) into project scope as `priority=4`, `ephemeral=true` (TTL parameter `autoCaptureTtlDays`, default **7 days**, configurable **1–30 days**, `auto-capture` tag, redacted), at most `autoCaptureDailyMax=30` per project per day; disable with `memory config --apply '{"autoCapture":"off"}'`, extend with `'{"autoCaptureTtlDays":30}'`. Never auto-writes global scope, facts, R0/R1 iron rules or the G governance layer (legacy P0–P3). WorkBuddy/Codex hooks capture prompts only (missing/invalid cwd logs `hook.cwd-missing` and skips instead of falling back to the host install dir); the OpenCode plugin also records tool summaries. Prompt text stays in the local store and backups (default ≤7 days, configurable up to ≤30 days; backups rotate daily 14 / weekly 8 / monthly 6; keep default or disable for sensitive projects).
- **Unified project identity & binding**: `engine/project-identity.mjs` is shared by CLI / OpenCode plugin / hooks / GUI; root markers include `.alm-project.json` (stores only a display name, never an id). Writes auto-register a new project; existing projects can be bound with `memory projects bind --path <project-root>` so subdirectories resolve to the same bucket; `unbind`, `export`/`import` snapshots for rollback, and `lookup` for old buckets. Broad directories (drive root/home/Temp etc.) cannot be bound. Reads never write registration; an unbound subdirectory does not inherit a registered ancestor's memory (hint only).

### Skill management

- Global/project skill registry with P0–P9 priorities, recall and web cards.
- Lifecycle: `memory skill list | install | set-priority | disable | enable | index`.
- Host sync: enabled skills sync to connected hosts; disabled skills are archived and no longer loaded.
- Plugin skills are imported automatically into the global skill library and synced to hosts.
- Distillation: generate skill drafts from memories; P1 → P0 promotion requires explicit confirmation.

### MCP plugin management

- Install local plugin directories or ZIPs: `memory mcp install <dir-or-zip> --agents opencode --yes`.
- Get the latest from GitHub: `memory mcp latest --repo Chenxg-2024/plugin-glm`; GUI entry: "获取 GitHub 最新版".
- Downloading is not running: installation unpacks, validates, writes host config/profile/skill; whether the plugin installer runs depends on selected hosts and confirmations.

### MCP tools and governance (external plugin notes, not bundled)

- Note: `plugin-glm` is a separate external MCP plugin, not bundled with this package; ALM neither calls nor proxies its business tools. The following is compatibility/installation information only (managed by the plugin marketplace from 1.6.0). Tools provided by that external plugin: `glm_wait(timeoutSec)` waits for task results, with `timeoutSec` capping a single wait; `glm_status` reports login, page, and task status.
- Consistency check: `memory governance consistency` verifies README, commands, and tool signatures.

## Data: formulas and how to inspect

### Recall accuracy (KPI)

What it measures: whether injected memory is actually useful.

```text
accuracy = 0.7 × injection precision + 0.2 × recall@5 + 0.1 × irrelevant-query accuracy
```

Target: **>= 99.5%**.

```bash
node tests/recall-accuracy-synth.mjs deepseek
node tests/recall-accuracy-synth.mjs qwen
```

### Cache hit rate (observation)

What it measures: whether injection preserves the provider prefix cache.

```text
cache_read / (input + cache_read)
target = 1 − (Δ_user + Δ_plugin) / P − 0.5pp
```

`target` is derived dynamically from `agent × context tier × Δ`. Inspect:

```bash
memory cache-standard --agent all
```

### Current state

```bash
memory stats --json     # scope counts, vector state (idle/loading/ready/failed), parameters, paths
memory cache-standard --agent all
memory doctor
```

## Quick start

### Install

Windows:

```powershell
# After extracting: double-click install.cmd for the main menu (install/upgrade, repair, status, uninstall, exit)
# Or install from the command line (OpenCode is the default target)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Target opencode -Yes
.\install.ps1 -Target pi -Yes
.\install.ps1 -Target workbuddy -Yes
.\install.ps1 -Target codex -Yes
```

`install.cmd` menu: 1 install/upgrade, 2 repair/reinstall (`-UpgradeOnly`), 3 read-only status check, 4 uninstall, 5 exit; `install.cmd /help` shows usage, `install.cmd /status` runs the read-only check. Host numbers: 1 OpenCode (default), 2 Codex, 3 WorkBuddy, 4 Pi, 5 Loomy, 6 Hermes, 7 all detected hosts.

Linux / macOS:

```bash
sh ./install.sh --yes
```

The installer backs up the previous runtime, runs delivery checks, and keeps existing memory data in `~/.agent-memory`.

### Run and inspect

```text
memory --version
memory stats
memory add "Run tests before claiming a fix" --kind fact --scope project --priority 4 --q1 --q2 --q3   # M Project Memory (legacy priority 4)
memory list --layer M
memory search "tests before claiming a fix" --layer M
memory gui                # web UI, default 127.0.0.1:8784
memory cache-standard --agent all
```

`--q1 --q2 --q3` are the three pre-write questions; R0/R1 iron rules (legacy P0/P1) cannot be written directly via `memory add` and must go through the R0 global iron-rule candidate confirmation flow (`memory p0-candidates --confirm <id|all>`, command name kept for compatibility); re-prioritizing to R0/R1 uses `memory priority <id> 0|1 --confirm`; deleting uses `memory forget <id> --confirm` (a partial backup is written first). `memory stats --json` shows counts, v7 layer counts and vector state.

## Hosts

| Host | Integration | Automatic recall |
|---|---|---|
| OpenCode (primary) | Native plugin + `memory` tool + context hook | Before every request |
| Pi | Native extension | Every turn + capture |
| WorkBuddy | `UserPromptSubmit` hook | First turn + low-frequency refresh |
| Codex | `UserPromptSubmit` hook | First turn + low-frequency refresh |

All hosts share the same local memory and skill data.

## Implementation notes

- Node.js **>= 22.5.0**; Windows installer prefers system Node, with bundled Node fallback.
- Data directory `~/.agent-memory`: `memory.shard/` (records, facts, meta.json, state.json, wal) + `backups/` + `logs/` + cross-process lock; protected logs under `~/.agent-memory/logs`.
- Dynamic injection budget:

```text
budget = clamp(P × ratio(mode) × modelFactor × agentFactor, floor, cap)
```

- `ratio(mode)`: directive 0.6% / recall 0.4% / chat 0;
- `modelFactor`: deepseek 1.0 / qwen 0.7;
- `agentFactor`: opencode 1.0 / codex 0.9 / workbuddy 0.9 / pi 0.8.

## Full command index (aligned with CLI / BLUEPRINT / SKILL)

- Memory and candidates: `memory remember`, `memory p1-candidates` (legacy command name, lists project iron-rule candidates), `memory capture`, `memory add`, `memory search`, `memory list --layer … [--condition …]`, `memory import`, `memory p0-candidates [--json | --confirm <id|all> | --reject <id> | --undo-reject <id> | --defer <id> | --merge <idA>,<idB> | --coexist <id> | --resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject | --quarantine-restore/--quarantine-reisolate <id> | --quarantine-promote <id|all> --confirm]`, `memory conflicts`, `memory priority <id> <0-6> [--confirm] [--allow-global-non-p0]`, `memory disable <id...>`, `memory enable <id...>`, `memory forget <id> --confirm`.
- Projects and distillation: `memory projects stats|repair|assign|bind|unbind|export|import|lookup`, `memory distill`, `memory distill auto --apply [--p5-only]`, `memory conversations sync|status`, `memory handoff`, `memory ladder [--apply]`.
- Quality and governance: `memory verify`, `memory cleanup`, `memory grill`, `memory distill`, `memory p0-bootstrap`, `memory rollback --list | --to <runtime-*>`.
- Ledger and governance: `memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive`; `memory governance init [--subproject] | classify | check | consistency | upgrade`; reusable governance switches in `governance.json`.
- MCP: `memory mcp list|detect|latest|install|adopt|enable|disable|autostart|start|stop|uninstall|capabilities|probe|log|rollback`; `memory mcp install --github Chenxg-2024/plugin-glm --agents opencode --yes`.

## Development

End users should use the Release installer; npm is only for source development/testing.

```bash
npm install                # optional onnxruntime-node
node tests/run-all.mjs --no-log

# keyword-only tests without embedding dependency:
npm install --omit=optional
```

The test suite runs in a sandbox directory and does not touch your real memory store. See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Security and license

- Report vulnerabilities privately per [SECURITY.md](SECURITY.md).
- MIT — see [LICENSE](LICENSE).

## 1.6.0 UX-fix round (2026-12-26; version stays 1.6.0)

- Same version 1.6.0 + `buildTag="ux-fix-20261226"`; previous package archived under `history/archive/pre-1.6.0-ux-fix-20261226/` (one rollback copy); install with `install.ps1 -PackageZip <zip>` records `packageSha256` into runtime.json; `tools/install-postcheck.mjs` compares buildTag/packageSha256 with the DELIVERY record.
- Fixes: (F2) full tool-call capture with dedicated window/log-count exclusion + goal-continue prompt filter + real-store migration (929 tool records); (F1/F3) MCP builtin skills local call (`memory_skill_recall` / `memory_skill_read`, 12 tools) + card/select/batch UI; (F4) project manager double-click/view-filter + detail card; (F6) host skill tabs for 6 hosts + three-level archive/restore + hostState sync guard; (F5) Skill market + MCP plugin market with configurable https/local-dir sources (index class -> repo tree), static scan, sha256, zip symlink 3-layer guard, `.backups`, plugin repo allowlist + third-party trust; (F7) sweep performance (worker_threads + 60s cache + instant depth-1 approx + 15s UI cache/non-blocking; real-store read-only cold 92.6ms/warm 44.65ms); (F8) history cleanup after pre-delete GLM review r1+r2 (110 items / 33,493 files / 9.53 GB removed; clean backup 2026-12-26.tgz 256,507,682B with tombstones; remaining 0, healthy true).
- Every feature passed GLM review (P0=0, P1=0); full regression 192/192; receipts under `output/` and per-feature records in `docs/REVIEW-1.6.0.md` / `docs/1.6.0-DELIVERY.md`.
- F9 delivery (version stays 1.6.0): `buildTag="ux-fix-20261226"` + `install.ps1 -PackageZip` records `packageSha256` in all three runtime.json files; `install-postcheck` checks buildTag/packageSha256; previous 6th build archived to `history/archive/pre-1.6.0-ux-fix-20261226/` (one rollback copy); P2-3 reproduced & fixed (sweep-gui future-now state triggered auto deep competing with POST deep; locked:true early exit now uses CLI exit code 75; deep legacy whitelist checks latestMtimeMs first); F1 regression fixed (habit suggestions read tool-log window via loadToolLogRecords without recall/injection); full regression 192/192 (log `output/v7-160-run-all-20261226-uxfix3.log`).

- F10 P0 fix (MCP stop/update/wild-process cleanup, folded into 1.6.0 fix round): `forceKillPluginProcesses` (lock/health/root/script match -> taskkill /T /F + Rust terminate + poll confirm); stop/uninstall/install/adopt/rollback force-stop and clean wild processes before unregister/register; GUI MCP card adds Stop/Update/Re-adopt buttons (update from local dir or ZIP into managed install dir; re-adopt after manual install script); app.js hash `13CDE82051743FA3EB067CCFC74E2F4597B7EFC444AA3AFFBDCC5366E2D36BAF`; full regression 192/192 (`output/v7-160-run-all-20261226-uxfix9.log`).

<!-- wm:e9c0f9978a WMA:Ansel Chen byline=0 orig=5b22e4bd9ce88085efbc9a416e73656c204368656e225d -->
​‌​‌​​​​​​​​​​​‌​‌​‌‌‌​‌‌‌‌‌‌‌​‌​‌‌‌‌​​​​‌​​​​​‌​‌​‌‌​​​​​​‌‌​‌​​‌‌‌‌​‌​​​​‌‌​‌​