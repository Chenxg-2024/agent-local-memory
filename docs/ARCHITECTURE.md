# Architecture

## Components

| Path | Role |
|---|---|
| `local-memory.ts` | Host plugin entry (OpenCode/Codex/WorkBuddy/Pi/Loomy adapters consume the shared engine) |
| `engine/` | Memory engine, shard store, MCP servers/hosts/plugins, sweep, log governance, config, audit, health, CLI |
| `gui/` | Local single-page web UI (5 top-level views, system/log tabs, MCP cards) served by `engine/gui-server.mjs` |
| `adapters/` | Host-specific adapters and installers |
| `skills/` | Built-in skills (memory journal, governance, etc.) |
| `tools/` | Install gates, packaging, cleanup, WAL/delivery checks, benchmarks |
| `tests/` | Sandboxed regression and gate tests |
| `licenses/` | Third-party license texts for bundled components |

## Storage model

- Data directory: `~/.agent-memory` (overridable via `AGENT_MEMORY_DIR`).
- Sharded append-only store: `memory.shard/records/`, `facts/`, `state.json`, `meta.json`, `tombstones.jsonl`, and `wal/` plus archived WAL folders.
- WAL is advisory/audit-oriented; loading is from state + shards with tombstones. `archiveWal()` copies state/meta snapshots to `wal-before-*`, rewrites state/meta under lock, then moves `wal/` to `wal-archive-*`.
- Protected artifacts (audit log, cleanup ledger, WAL snapshots, output/history/docs) are defined once in `engine/protected-paths.mjs`.

## Process model

- The host agent loads the memory plugin in-process (or via hook bridge) and calls the engine.
- The GUI is a single local Node process bound to `127.0.0.1`; do not expose it.
- MCP servers are spawned either as stdio children by hosts or as a loopback HTTP server (`engine/mcp-http.mjs`). Each stdio MCP server is a host-managed process; this is expected protocol behavior.
- Node selection: installers prefer system Node.js >= 22.5.0 and use the bundled runtime as a fallback. Installed launchers route through `runtime/node-run.cmd` (Windows) or a generated shell launcher with an absolute Node path, so PATH changes at runtime do not break hooks.

## Safety and gates

- Install order: pre-copy delivery check → copy → package/delivery check → WAL data check → remove install-state → write host configuration.
- Update/repair paths use registry/file locks; log/WAL cleanup uses shared protected-path rules.
- `tools/change-gate.mjs` verifies version/build/file consistency; `tools/selfcheck-package.mjs` verifies package/runtime contents.
