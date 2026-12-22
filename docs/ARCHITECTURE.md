# Architecture

## Components

| Path | Role |
|---|---|
| `local-memory.ts` | Host plugin entry (OpenCode/Codex/WorkBuddy/Pi/Loomy adapters consume the shared engine) |
| `engine/` | Memory engine, shard store, MCP servers/hosts/plugins, MCP v1.4/v1.5 manifest validation/admission/conformance, snapshot worker, migration worker, task queue, sweep, log governance, config, audit, health, CLI, P0 candidates/conflicts/quarantine, conversation sync, handoff, consumption policy, governance |
| `gui/` | Local single-page web UI (5 top-level views, system/log tabs, MCP cards, merged "Global list & P0 candidates" table) served by `engine/gui-server.mjs` |
| `adapters/` | Host-specific adapters and installers |
| `skills/` | Built-in public skills (memory journal, project governance, local memory, etc.) |
| `tools/` | Install gates, packaging, cleanup, WAL/delivery checks, benchmarks; Rust gateway and lifecycle executor sources (`alm-gateway/`, binaries built separately) |
| `tests/` | Sandboxed regression and gate tests |
| `licenses/` | Third-party license texts for bundled components |

Key 1.5.14 engine modules:

| Module | Role |
|---|---|
| `engine/memory-consumption-policy.mjs` | Unified eligibility/verification policy: `ordinaryRecallEligible`, `handoffEligible`, `distillIntakeEligible`, verification and confirmation metadata sanitization |
| `engine/auto-capture-policy.mjs` | Automatic capture/conclusion classification and TTL/quota guard helpers |
| `engine/conversation-sync.mjs` | Read-only host session readers (OpenCode/Loomy SQLite; Codex/WorkBuddy/Pi JSONL), project two-stage window, P4 auto-conclusion notes, fingerprint dedupe, handoff markers |
| `engine/handoff.mjs` | Explicit handoff recording and selection for the first-turn/continue block |
| `engine/priority-policy.mjs` | P0–P6 priority scale, eligibility and ranking factor helpers |
| `engine/project-identity.mjs`, `engine/project-bind.mjs` | Shared project identity resolution and `projects bind/unbind/export/import/lookup` |
| `engine/p0-candidates.mjs` | P0 candidates, conflict gate (`checkRuleConflictGate`), conflict resolution, quarantine restore/reisolate/promote |
| `engine/governance.mjs` (+ `governance-upgrade.mjs`) | Six-directory governance, subprojects, `classify`, `check`, `init`, `upgrade` |
| `engine/mcp-manifest-v14.mjs`, `engine/mcp-admission.mjs`, `engine/mcp-conformance.mjs` | MCP standard v1.4/v1.5/v1.5.1 manifest validation, standard-compliance auto admission and HMAC tickets, hash-chained audit and ops journal, API test channel core |
| `engine/mcp-plugins.mjs` installer contract | Whitelist-minimal installer/run environment, output redaction, process-tree timeout, `--no-run-installer` audit, rollback + installer-failed exit 5, generic `.exe` candidates, run-lock staging and treeHash stability |
| `engine/alm-task-queue.mjs` | Persistent operation queue for `stop-only` pause/resume tasks with SSE status |
| `engine/plugin-snapshot-worker.mjs`, `engine/migrate-worker.mjs` | `worker_threads` 80 ms hot-snapshot refresh; isolated subprocess store migration (no main-thread full load) |
| `engine/mcp-plugins.mjs`, `engine/mcp-github.mjs`, `engine/mcp-hosts.mjs` | MCP plugin lifecycle, protocol v0.4/v1.4 capabilities/adopt/rollback/pause-resume/health/Guardian, GitHub latest |

## Storage model

- Data directory: `~/.agent-memory` (overridable via `AGENT_MEMORY_DIR`).
- Sharded append-only store: `memory.shard/records/`, `facts/`, `state.json`, `meta.json`, `tombstones.jsonl`, and `wal/` plus archived WAL folders.
- WAL is advisory/audit-oriented; loading is from state + shards with tombstones. `archiveWal()` copies state/meta snapshots to `wal-before-*`, rewrites state/meta under lock, then moves `wal/` to `wal-archive-*`.
- Protected artifacts (audit log, cleanup ledger, WAL snapshots, output/history/docs) are defined once in `engine/protected-paths.mjs`.
- Confirmation metadata (`confirmedBy` = `user:gui` or `user:cli`, `confirmedAt` ISO) is stored on records confirmed through the P0 candidate / priority paths; rejected/untriaged fields are not stored.
- Conversation auto-conclusion notes are project-scope P4 ephemeral notes tagged `auto-conclusion`/`auto-capture`; explicit handoff notes carry `sourceKind=explicit-handoff`.

## Process model

- The host agent loads the memory plugin in-process (or via hook bridge) and calls the engine.
- The GUI is a single local Node process bound to `127.0.0.1`; do not expose it.
- MCP servers are spawned either as stdio children by hosts or as a loopback HTTP server (`engine/mcp-http.mjs`). Each stdio MCP server is a host-managed process; this is expected protocol behavior.
- Node selection: installers prefer system Node.js >= 22.5.0 and use the bundled runtime as a fallback. Installed launchers route through `runtime/node-run.cmd` (Windows) or a generated shell launcher with an absolute Node path, so PATH changes at runtime do not break hooks.
- `memory gui` starts the Rust gateway `tools/alm-gateway/alm-gateway.exe` (parametrized host/port, hot snapshots, SSE proxy, dynamic port switch) alongside a persistent Node `--backend-only` backend. Plugin lifecycle commands can run through `alm-lifecycle.exe` (Windows named Job Object, named mutex, no console window). The Node backend serves `/api/gateway/snapshot` on loopback only; the gateway returns 404 for browser requests to that path. Gateway hot routes carry `x-state-age-ms` computed from the snapshot's `computedAt` and refresh in a single 80 ms poll loop with a 1 s post-write 20 ms boost.
- The public source tree includes `tools/alm-gateway/main.rs` and `lifecycle.rs`; compiled `.exe` files, the bundled runtime and models are not tracked and are supplied by the installer package or built separately.

## Safety and gates

- Install order: pre-copy delivery check → copy → package/delivery check → WAL data check → remove install-state → write host configuration.
- Update/repair paths use registry/file locks; log/WAL cleanup uses shared protected-path rules.
- `tools/change-gate.mjs` verifies version/build/file consistency; `tools/selfcheck-package.mjs` verifies package/runtime contents.
- 1.5.13 gates: priority changes to P0/P1 require `--confirm` / `confirm:true`; a conflict gate blocks unresolved L0/L1 conflicts (similarity ≥ 0.85 and opposite polarity) and only writes a pending row to `meta:rule:conflicts` without changing or demoting existing rules. P0 confirmations and quarantine promotions record `confirmedBy`/`confirmedAt` and audit entries.
- Global scope keeps P0 only: non-P0 global writes/re-prioritization require explicit `--allow-global-non-p0` / `allowGlobalNonP0=true`. Quarantined candidates never auto-activate or auto-delete.
- Automatic conversation conclusions are isolated from ordinary automatic recall; test/isolation modes (`conversationRoots="none"`, `AGENT_MEMORY_TEST`) never read real host session stores.
- MCP standard v1.4/v1.5 gates (including v1.5.1 errata): full manifest validation (profile×tier, H1–H12, shell/secret/path/queue, JCS manifestHash/treeHash); allowlist and HMAC tickets (`mcp-admissions.json`, hash-chained `logs/mcp-audit.jsonl`, ops journal `logs/mcp-ops.jsonl`); the API test channel requires a one-time HMAC testToken and is loopback-only. Exit codes: 7 missing confirmation, 8 admission block, 9 runtime failure, 6 busy/conflict.
- Node backend governance: `nodeMemorySoftMB=512`, `nodeMemoryHardMB=1024` (128–8192, soft<hard), `nodeMemCacheMax=4` (1–8, LRU with flush), `nodeMemoryRestartMode=warn-only` by default (only audits `node.memory.hard`; choose `restart` explicitly after verification). Watchdog: 30 s startup grace, 10 s draining with 503 `backend-restarting` and `node.op.aborted`, safe same-port replacement with cancel/rebind audits, 10-minute 3-restart storm guard (`restart-blocked`), in-flight migration worker waits without termination; `/health` and `/api/runtime` expose `nodeGuard` and event-loop lag.

- 1.5.14 gates: P0 merge/distill preview is read-only before confirmation; parameter names are grouped into four categories and the P0 budget displays a fixed 2400 tokens; generic plugin installer contract validates declared sha256, one script token, minimal environment, redacted output and runtimePaths preservation.
