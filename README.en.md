# agent-local-memory 1.5.14

[简体中文](README.md) | English

**Local cross-project persistent memory and skill management for multiple agents — OpenCode-first, with Pi / WorkBuddy / Codex / Loomy / Hermes support; precise recall, P0–P6 memory tiers (skills use their own 0–9 priority), dynamic budget/recall, cache-friendly injection preserving provider prefix cache. Evolved from the principles of the `opencode-local-memory` plugin.**

A local memory and skill infrastructure: it stores project conventions, facts, preferences, decisions and reusable workflows on your own machine, recalls the relevant context for the next request, keeps P0 rules stable in context, and turns repeated experience into reusable skills.

> Current version: **1.5.14** · See [CHANGELOG.md](CHANGELOG.md)

## Features

### New in 1.5.14

- **alm-mcp-v1 v1.5 standard-compliance auto admission and v1.5.1 errata (compatibility tightening + implementation alignment)**: `standardVersion:"1.5"` and manifest `schema:1` stay unchanged. New `official` admissions are automatically admitted with an HMAC ticket once H1–H12 standard compliance passes (L0–L2 automatic; L3 still requires explicit `confirm + confirmL3` plus an authorized actor). Declared `installer` and `lifecycle.start|stop|pause|resume` require a 64-hex `sha256` matching the actual script bytes; a declared installer must have exactly one script candidate token (`.exe/.ps1/.bat/.cmd/.sh/.py/.js/.mjs/.cjs` at root or subdirectory, runtime names such as node/cmd/powershell excluded); platform hosts are allowed only in fixed non-inline form for one-time installers while runtime lifecycle still forbids shell wrapping; `local` profile is capped at L2 and rejects L3 / `skill.manage` / `agents.manage`; legacy admission requires explicit `--profile local` (`legacy_degraded + carryOverOnly`); `runtimePaths` defaults to `["config.json","output"]` when omitted.
- **Genericity and admission stability**: generic logic no longer special-cases a plugin id (only legacy plugin-glm compatibility remains, removed at version 0.12 or 2027-03-31); `computeTreeHash` skips only `.lock`, `.preseed.json` and exact `.lock.<pid>.<rand>.tmp`; run-lock atomic temp files are written under `mcp-plugins/_staging`, dead-pid residue is cleaned while live locks and user files are kept; the admission gate clears a stale legacy `needsRevalidate` flag only when ticket HMAC, manifestHash and treeHash all verify, and keeps needs-revalidate on real tampering or mismatches.
- **Installer contract**: a whitelist-minimal environment (required OS variables + `AGENT_MEMORY_*` + `AGENT_MEMORY_NODE`/PATH injection, no host credentials or other plugin contexts); installer output is redacted before storing the last ≤4000 characters; timeouts terminate the full process tree; `--no-run-installer` records log/audit diagnostics without silent execution; installer failures roll back and map to CLI exit 5; installers run by default and `runtimePaths` preservation is verified.
- **P0 "merge & distill" read-only preview**: the bulk-action merge flow first shows a `dryRun` preview with merged title, deduplicated merged body, priority/type/tags/scope, source refs and the exact list of records to delete; confirmation then performs the merge/delete, cancel writes nothing.
- **Parameter naming and four groups**: the GUI parameters page uses the established names (P0 rules, P0 budget, P0 candidates, priorities P0–P6, type, tags, scope, distillation ladder, merge/distill, bulk operations, etc.) and adds a category filter, category column and four groups (rules & injection / memory organization & distillation / auto capture & conversation conclusions / UI, logs, backup & runtime); the P0 budget is an editable parameter p0BudgetTokens (default 2400, range 200–20000), editable from CLI memory config --apply and the GUI parameter editor; backend config keys remain compatible.
### New in 1.5.13

- **Cross-agent conversation conclusion sharing** (`autoConclusion` defaults to `off`; opt in with `on`): before recall, each turn reads local host session stores (OpenCode/Loomy SQLite; Codex/WorkBuddy/Pi JSONL) read-only for the current project and stores the final assistant-visible text per turn as project-scope P4 ephemeral `auto-conclusion` notes (tags include `auto-conclusion`/`auto-capture`; TTL follows `autoCaptureTtlDays`; separate daily cap `autoConclusionDailyMax=20`; `autoConclusionMaxChars=1200`; redacted). Fingerprint dedupe and echo protection; kept out of ordinary automatic recall — visible only via the first-turn/continue handoff block (≤1 item / ≤400 chars, with an unverified notice) or explicit `memory search` / `memory handoff`; `memory conversations sync|status` and MCP `memory_handoff`. Test/isolation modes never read real session stores (`conversationRoots="none"` / `AGENT_MEMORY_TEST`).
- **Work-start permission gate**: `AGENTS.md` template (`memory governance init`) + a global P0 rule + built-in skills in the same wording — before any side-effecting action: restate understanding and options, raise blockers and key-decision questions, then ask for explicit permission; `memory governance upgrade` appends idempotently with a backup.
- **Subproject and directory governance**: `memory governance init --subproject` (subproject trio + parent pointer), `memory governance classify` (role priority governance/input/deliverable/tool; ambiguous → needsHuman; `--strict` exit code 4), `memory governance check` (subproject trio/pointer diagnostics), `configVersion=2` (`output` in roots, explicit bundle row exemption, `upgrade --migrate-config`).
- **P0 governance (merged table + CLI parity)**: a single entry "Global list & P0 candidates" in the memory view merges global records, pending candidates, quarantined candidates and pending conflicts into one table distinguished by a **Category** column; columns: expand / ID (own column) / Category / Priority / Theme·Title / Source / Before → After / Conflict analysis / Status / Actions. Expanded rows are multiple field tables (basic info, score & quarantine, clause list, conflict summary & criteria, conflict targets, source references, before → after, actions & CLI; conflict rows show conflict basic info, side-by-side comparison, A/B clause lists and actions & CLI); expand-all/collapse-all and per-row toggling; a CLI-parity bar sits on top (`memory help`). Global rows: promote to P0, demote (P4/P5/P6, default P6), ignore / restore (disabled, kept), delete (automatic partial backup + confirmation + audit); pending candidates: confirm/merge/replace P0, reject, defer 7 days, coexist, re-isolate (restored from quarantine); quarantined candidates: restore candidate, promote directly to P0 (`confirm:true` double confirmation + audit + `quarantine-restored` tag; L0/L1 conflicts go to the pending queue only, no write, no demotion); conflict rows: keep A / keep B / merge / defer / reject B. Every write asks for confirmation; cancelling returns to the merged table. CLI: `memory p0-candidates --confirm <id|all>`, `--quarantine-restore <id>`, `--quarantine-reisolate <id>`, `--quarantine-promote <id|all> --confirm`, `--resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject`; `memory disable <id...>` / `memory enable <id...>`; `memory forget <id> --confirm` (missing confirmation exits 2 without deleting; writes a partial backup before deleting; aborts if backup fails); `memory priority <id> 0|1 --confirm` (missing confirmation exits 2; unresolved L0/L1 conflict exits 3 without writing).
- **MCP plugin collaboration protocol v0.4**: `memory mcp capabilities|detect|install [--dry-run]|adopt [--dry-run]|rollback [--dry-run]|probe [--deep]|log`; managed install (`install.ps1 -Managed`) with recursion-safe env merge, preseed takeover, `runtimePaths=["config.json","output"]` preserved across upgrade/rollback, one paired rollback snapshot per `opId`, `/health` identity/ready checks, `serviceEnabled`/`pausedByUser`/global switch and Guardian probing; blocks when the official zip asset is missing, zipball only with explicit `--allow-zipball` and marked non-official digest.
- **Unified consumption policy and explicit handoff**: ordinary recall, distillation intake and auto-conclusions share one eligibility policy (excluding expired auto-capture items, unconfirmed candidates, superseded records, P5/P6, etc.); explicit handoff records use `sourceKind=explicit-handoff` as the leading classification and adhere to 1–4000 chars / ≤3000 tokens; P0 candidate confirmation and quarantine promotion write `confirmedBy`/`confirmedAt` audit metadata.
- **Hot-path retrieval optimization**: single snapshot refresh, read-only `getSync`, whole-object top-N copies and finite cosine math reduce retrieval latency on large stores.
- **2026-12-20 UI and garbage-cleanup polish**: the merged table is trimmed to 7 visible columns (select / expand / category / priority / content·title·ID / status / actions) with a one-line summary; expanded details are 2 field tables (basic info / clauses & basis; conflicts: conflict comparison / actions & CLI equivalents); action buttons are a uniform 80×24 in a two-column grid, demotion uses one select, short status pills avoid overlap, and MCP cards grow without clipping. Low-value or meaningless distillation residue (`RAW_JSON`/`memoryBlock`/raw-session residue, incomplete-sentence distillates) is deleted or rejected and removed from counts across distillation/candidate/list paths (including garbage in other project shards, while valid foreign-project memories are never cross-deleted); real-store historical cleanup runs after a full backup. `run-all` now runs concurrently with isolated sandboxes, configurable concurrency and annotated serial retry on timeout; MCP probe timeouts tolerate plugin-glm's occasional slow `/health` (0.9–6.3s) so healthy instances are not misclassified.
- **MCP standard v1.4 admission, control plane and API test channel (2026-12-20)**: full v1.4 manifest validation (`profile×tier`, static rules H1–H12, shell/secret/path/queue checks, JCS `manifestHash`/`treeHash`); allowlist, HMAC admission tickets (`mcp-admissions.json`), hash-chained audit log (`logs/mcp-audit.jsonl`), upgrade/rollback ops journal (`logs/mcp-ops.jsonl`), revocation and recovery exceptions; new HTTP routes `/api/mcp-admission/*` (`validate`/`admit`/`admission`/`tickets`/`tools`/`ticket`/`revoke`/`audit`/`test`/`test/{id}`) and CLI `memory mcp validate|admit|tools|ticket|pause|resume|upgrade|test-token|test|reconcile|revalidate|ops`, with exit codes 8/7/9/6 for admission block / missing confirmation / runtime failure / busy-or-conflict. `GET /api/mcp-plugins/capabilities` handshake returns `standard`, `standardVersion`, `productVersion`, `features.pauseResume` and `apiTestChannel`; the GUI shows warnings for `legacy_degraded` ("no new dispatch only; in-flight tasks may be lost") and `integrationSuspended`, disables unsupported actions and offers read-only detail tabs. One-time HMAC `testToken` values are bound to purpose/pluginId/path; the API test channel is loopback-only and fail-closed. Pause/resume uses the Core `desired`/`pausedByUser` state machine: native B keeps the process and port alive, `stop-only` A uses a persistent operation queue; `memory mcp pause|resume <id> --yes` and a single-button GUI status flow are available.
- **Rust gateway and Node root-cause governance (2026-12-20)**: `memory gui` starts the Rust gateway `tools/alm-gateway/alm-gateway.exe` (parametrized host/port, hot snapshots, SSE proxy, `server=rust`/`executor=rust`) plus a persistent Node `--backend-only` backend; plugin lifecycle can run through `alm-lifecycle.exe` (Windows named Job Object, mutex, no console window). The Node backend refreshes `/api/gateway/snapshot` (loopback-only; the gateway returns 404 to browsers) from `engine/plugin-snapshot-worker.mjs` in `worker_threads` every 80 ms; the gateway polls in a single 80 ms loop with a 1 s post-write 20 ms boost, and `x-state-age-ms`/`stateAgeMs` are computed from `computedAt`. Configuration: `nodeMemorySoftMB=512`, `nodeMemoryHardMB=1024` (range 128–8192, soft<hard), `nodeMemCacheMax=4` (range 1–8, LRU with flush before evict), `nodeMemoryRestartMode` defaults to `warn-only` (audits `node.memory.hard` only; no automatic restart; choose `restart` explicitly after verification). The watchdog adds a 30 s startup grace period, soft-line audit, 10 s hard-line draining (new writes return 503 `backend-restarting`, timed-out in-flight writes return 503 and audit `node.op.aborted`, safe same-port replacement after handlers settle), failed-rebind handling (`node.restart.canceled`/`node.restart.pid-restored`), 10-minute 3-restart storm protection (`restart-blocked` read-only degradation with a GUI banner), and isolated subprocess migration `engine/migrate-worker.mjs` (audits `node.migrate.worker-*`; restart drains wait for an in-flight migration to finish naturally). `/health` and `/api/runtime` expose `nodeGuard{rssMB,heapUsedMB,externalMB,arrayBuffersMB,softMB,hardMB,memoryState,restarts,restartMode,migrateWorker,eventLoopLagMs}`; `--bench-sandbox` provides a read-only benchmark mode.
- **2026-12-21 P0 decision rule and first-start auto gate for fresh installs**: added the sixth global P0 rule "decision briefing before asking the user to decide" and built-in P0 skill `decision-briefing-seven-elements` (load it before asking for a choice, approval, scope or risk acceptance; output the four-sentence headline + seven elements + five options + explicit recommendation + no-decision impact; never list open items only; post-acceptance non-blocking notes are advice/notice only). The work-start permission gate and related built-in skills were updated to match. Fresh installs without an explicit `nodeMemoryRestartMode` start in `warn-only`, wait 30s to settle and then observe for 30s; when RSS peak/last stay below `nodeMemorySoftMB`, event-loop P95≤50ms and no hard-line warning occurred, it persists `restart` first, then atomically writes `node-auto-gate.json` and audits `node.restart.gate-start`/`node.restart.gate-passed`. On failure it stays `warn-only` with up to 3 retries before `failed-terminal`; upgrades/existing installs and explicit settings take precedence; test hooks only take effect when `AGENT_MEMORY_TEST=1`.

### Precise memory management and recall

- **Project isolation + global sharing**: one memory store per project; cross-project conventions in global scope; all connected agents share the same local data.
- **P0–P6 memory tiers**: P0 rules in system every turn (global scope keeps P0 only); P1–P4 are eligible every turn for on-demand relevance recall (no round gate; relevance + priority ordering weight, bounded by budget/item caps; project scope by default); P5–P6 (summary+evidence / index archive) are manual-only and never auto-injected.
- **Non-decaying facts**: `kind=fact` is excluded from time decay and fragment eviction.
- **Hybrid recall**: bilingual keyword search + optional local ONNX embeddings (`bge-small-zh-v1.5`); keyword-only fallback when unavailable.
- **Structured facts**: `subject / attribute / value / validFrom`, version filtering and one-hop entity expansion.
- **Precision filters**: semantic relative window, anchor-word matching, small-talk intent filtering.
- **Stable injection**: P0 rules stay in system; dynamic blocks are appended to the latest user message without rewriting history, preserving the provider prefix cache.
- **Reliability**: cross-process locks, WAL, snapshots, daily/weekly/monthly backups, `memory doctor`.
- **Automatic capture (on by default since 1.5.12 P0 batch 2)**: `autoCapture` defaults to `prompt` — the OpenCode plugin and WorkBuddy/Codex hooks store user prompts (≥20 chars) into project scope as `priority=4`, `ephemeral=true` (TTL parameter `autoCaptureTtlDays`, default **7 days**, configurable **1–30 days**, `auto-capture` tag, redacted), at most `autoCaptureDailyMax=30` per project per day; disable with `memory config --apply '{"autoCapture":"off"}'`, extend with `'{"autoCaptureTtlDays":30}'`. Never auto-writes global scope, facts, or P0–P3. WorkBuddy/Codex hooks capture prompts only (missing/invalid cwd logs `hook.cwd-missing` and skips instead of falling back to the host install dir); the OpenCode plugin also records tool summaries. Prompt text stays in the local store and backups (default ≤7 days, configurable up to ≤30 days; backups rotate daily 14 / weekly 8 / monthly 6; keep default or disable for sensitive projects).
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

### MCP tools and governance

- MCP tools (provided by the plugin-glm plugin): `glm_wait(timeoutSec)` waits for task results, with `timeoutSec` capping a single wait; `glm_status` reports login, page, and task status.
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
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Target opencode -Yes
.\install.ps1 -Target pi -Yes
.\install.ps1 -Target workbuddy -Yes
.\install.ps1 -Target codex -Yes
```

Linux / macOS:

```bash
sh ./install.sh --yes
```

The installer backs up the previous runtime, runs delivery checks, and keeps existing memory data in `~/.agent-memory`.

### Run and inspect

```text
memory --version
memory stats
memory add "Run tests before claiming a fix" --kind fact --scope project --priority 2 --q1 --q2 --q3
memory search "tests before claiming a fix"
memory gui                # web UI, default 127.0.0.1:8784
memory cache-standard --agent all
```

`--q1 --q2 --q3` are the three pre-write questions; P0/P1 cannot be written directly via `memory add` and must go through P0 candidate confirmation (`memory p0-candidates --confirm <id|all>`); re-prioritizing to P0/P1 uses `memory priority <id> 0|1 --confirm`; deleting uses `memory forget <id> --confirm` (a partial backup is written first). `memory stats --json` shows counts and vector state.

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

## Full command index (aligned with CLI / PLAN / SKILL)

- Memory and candidates: `memory remember`, `memory p1-candidates`, `memory capture`, `memory add`, `memory search`, `memory import`, `memory p0-candidates [--json | --confirm <id|all> | --reject <id> | --undo-reject <id> | --defer <id> | --merge <idA>,<idB> | --coexist <id> | --resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject | --quarantine-restore/--quarantine-reisolate <id> | --quarantine-promote <id|all> --confirm]`, `memory conflicts`, `memory priority <id> <0-6> [--confirm] [--allow-global-non-p0]`, `memory disable <id...>`, `memory enable <id...>`, `memory forget <id> --confirm`.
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
