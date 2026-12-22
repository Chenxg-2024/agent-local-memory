# CLI Reference

Command entry: `memory` (installed launcher) or `node engine/cli.mjs`.

Global options: `--project <dir>` selects the project directory (default: current directory); `--data-dir <dir>` overrides the data directory (default: `~/.agent-memory`); `--json` prints machine-readable output where supported.

## Memory records

```text
memory add "content" [--kind fact|note|user|tool] [--scope global|project] [--title <title>]
           [--tags a,b] [--priority 2|3|4] [--q1 --q2 --q3] [--ephemeral] [--expires-at <ms>]
           [--auto-capture]
memory priority <mem:id> <0-6> [--confirm] [--allow-global-non-p0]
memory search "query" [--scope all|global|project] [--limit 20] [--json]
memory list [--limit 20] [--scope all|global|project] [--json]
memory disable <mem:id...>
memory enable <mem:id...>
memory forget <mem:id> --confirm
memory stats [--json]
memory rules [--limit 20] [--json]
memory verify [--json]
memory conflicts [--threshold 0.7] [--limit 30] [--json]
memory merge <id1> <id2> [...] [--dry-run] [--json]
memory merge-similar [--threshold 0.7] [--limit 30] [--apply] [--json]
memory digest [--items 20] [--file <path>]
```

- Memory tiers use `0–6`: `0` = iron rule (P0), `1–3` = distilled layers, `4` = detail, `5` = summary, `6` = index/archive.
- `memory add` accepts priorities `2–4`; P0/P1 are written through the P0 candidate confirmation flow, and P5/P6 through `memory capture`.
- Global scope keeps P0 only. Writing or re-prioritizing non-P0 records in global scope requires `--allow-global-non-p0`.
- `--q1 --q2 --q3` are the three pre-write questions for priorities 2–4.
- Priority changes to `0`/`1` require `--confirm`: missing confirmation exits 2 without writing; an unresolved L0/L1 conflict exits 3 without writing. Successful changes record `confirmedBy=user:cli` and `confirmedAt` and write an audit entry.
- `memory forget` requires `--confirm` (missing exits 2 without deleting). A partial backup is written before deletion; if the backup fails the delete is aborted. The audit entry includes the backup path.
- `memory disable` / `memory enable` ignore (disable) or restore a record via `setDisabled` and audit `memory.disable` / `memory.enable`.

## P0 candidates, conflicts and quarantine

```text
memory p0-candidates [--json]
memory p0-candidates --confirm <id|all> [--replace]
memory p0-candidates --reject <id> | --undo-reject <id> | --defer <id> [--days 7]
memory p0-candidates --merge <idA>,<idB> [--text "..."] | --coexist <id>
memory p0-candidates --resolve <idA>,<idB> --keep keep-a|keep-b|merge|defer|reject
memory p0-candidates --quarantine-restore <id[,id...]>
memory p0-candidates --quarantine-reisolate <id[,id...]>
memory p0-candidates --quarantine-promote <id|all> --confirm
memory conflicts [--threshold 0.7] [--limit 30] [--json]
```

- `--confirm <id|all>` requires a value; a bare `--confirm` exits 2 without writing. The command itself is the explicit user confirmation; successful promotion writes `confirmedBy=user:cli`/`confirmedAt`, demotes the source P1 to P3, and writes an audit entry.
- Candidates are listed but inactive until confirmed. Import pending candidates support merge (`duplicate`), replace (`conflict`, with explicit `--replace`), coexist, reject and defer (7 days).
- Quarantined candidates (test/synthetic pollution) are listed under `quarantinedCandidates`: `--quarantine-restore` moves one back into pending candidates (still requires confirmation), `--quarantine-reisolate` returns a restored one to quarantine, and `--quarantine-promote <id|all> --confirm` promotes directly (missing value or `--confirm` exits 2; unresolved L0/L1 conflicts exit 3 without writing; success adds the `quarantine-restored` tag, records `confirmedBy=user:cli` and audits `p0.quarantine.promote`).
- L0/L1 conflicts that are unresolved are written to a pending queue (`meta:rule:conflicts`, `resolved:false`) and never change or demote existing rules automatically. Resolve them with `--resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject`.
- The GUI entry "Global list & P0 candidates" is the visual equivalent (one merged table with a Category column: global records / pending candidates / quarantined candidates / pending conflicts; expanded field tables plus an Actions & CLI table per row; CLI parity shown on top; `memory help`).

## Conversation conclusions and handoff

```text
memory conversations sync [--if-stale] [--json]
memory conversations status [--json]
memory handoff [--text <text>] [--limit 1] [--json]
memory ladder [--apply] [--confirm-p0]
```

- `autoConclusion` defaults to `off` (opt in with `memory config --apply '{"autoConclusion":"on"}'`). When enabled, local host session stores are read read-only for the current project and the final assistant-visible text per turn is stored as project-scope P4 ephemeral `auto-conclusion` notes (tags include `auto-conclusion` and `auto-capture`; TTL follows `autoCaptureTtlDays`; separate daily cap `autoConclusionDailyMax=20`; `autoConclusionMaxChars=1200`; redacted).
- Ordinary automatic recall excludes these notes; they are visible only via the first-turn/continue handoff block (≤1 item / ≤400 chars, with an unverified notice) or explicit search/handoff. Test/isolation modes never read real session stores (`conversationRoots="none"` or `AGENT_MEMORY_TEST`).

## Governance and subprojects

```text
memory governance init [--subproject --parent <dir> --slug <slug>] [--adopt]
memory governance classify <path> [--project <dir>] [--strict]
memory governance check [--verbose] [--json]
memory governance consistency
memory governance upgrade [--migrate-config]
```

- Subprojects with the full trio (AGENTS.md + progress.md + docs/资产台账.md) are independent roots; the parent registers only a one-line pointer and does not scan inside. `classify` applies role priority governance > input > deliverable > tool; ambiguous paths return `needsHuman` (`--strict` exits 4).
- `configVersion=2` adds `output` to governance roots, exempts explicit bundle rows, falls back to legacy defaults for old configs, and migrates custom configs only with `--migrate-config`.

## Automatic capture, expiry and cleanup

```text
memory capture status|turn --text <text>|cleanup [--dry-run]
memory cleanup [--dry-run]
```

- `autoCapture` (`off|prompt|all`, default `prompt`): OpenCode plugin and WorkBuddy/Codex hooks store prompts (≥20 characters for `prompt`) as project-scope `priority=4`, `ephemeral=true` notes tagged `auto-capture`, after redaction.
- `autoCaptureTtlDays` (integer `1–30`, default `7`): retention for newly captured notes.
- `autoCaptureDailyMax` (integer `1–500`, default `30`): per-project daily capture cap.
- `memory cleanup` removes expired ephemeral records; for P4 it only removes tagged `auto-capture` records. Run without `--dry-run` only after a backup.

## Project identity and binding

```text
memory projects stats|repair [--apply]
memory projects assign --pid <id> --path <dir> [--apply]
memory projects bind --path <dir> [--pid <pid>] [--name <name>] [--force] [--allow-missing]
memory projects unbind --path <dir> [--remove-registry]
memory projects export --out <snapshot.json>
memory projects import --file <snapshot.json> [--replace] --yes
memory projects lookup --path <dir>
```

Project identity is shared by CLI, OpenCode plugin, hooks and GUI. Root markers (`.git`, `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `AGENTS.md`, `.hg`, `.alm-project.json`) and explicit bindings (`project-bound.json`) are resolved with the deepest root winning. Reads never register a project; writes do.

## MCP plugins and GitHub latest

```text
memory mcp list [--query <q>] [--status on|off] [--running running|stopped|error] [--transport remote|stdio] [--refresh] [--json]
memory mcp detect <dir>
memory mcp latest [--repo Chenxg-2024/plugin-glm] [--refresh] [--json]
memory mcp install <dir|zip> --yes [--agents a,b] [--sha256 <hex>] [--force] [--autostart] [--json]
memory mcp install --github Chenxg-2024/plugin-glm --agents opencode,codex --yes [--force] [--autostart] [--sha256 <hex>] [--no-run-installer] [--allow-downgrade] [--json]
memory mcp adopt <dir> --yes [--agents a,b]
memory mcp toggle <id> --on|--off
memory mcp edit <id> [--name <displayName>] [--description <text>] [--agents a,b] [--autostart on|off]
memory mcp enable|disable <id> --agents a,b
memory mcp refresh
memory mcp start|stop <id>
memory mcp delete|uninstall <id> --yes [--keep-skill]
memory mcp global --on|--off
memory mcp capabilities [--json]
memory mcp probe <id> [--deep] [--json]
memory mcp log [--lines <n>] [--json]
memory mcp rollback <id> --yes [--dry-run] [--restore-config] [--json]
memory mcp validate <dir|id> --profile official|local|dev [--json]
memory mcp admit <dir|id> --profile official|local|dev --yes [--dry-run] [--json]
memory mcp tools <id> [--json]
memory mcp ticket list|show|revoke <id> [--json]
memory mcp pause|resume <id> --yes [--json]
memory mcp upgrade <dir|id> --yes [--json]
memory mcp test-token --path <dir> --id <id> [--json]
memory mcp test <dir|id> --yes [--suites manifest,static,admission,protocol,lifecycle,sandbox] [--json]
memory mcp reconcile [--json]
memory mcp revalidate <id> --yes [--json]
memory mcp ops [--json]
```

- `--dry-run` on install / adopt / rollback prints a zero-write plan. Managed install (`install.ps1 -Managed`) merges host environment safely (no recursion), supports `.preseed.json` takeover, keeps `runtimePaths=["config.json","output"]` across upgrade/rollback, keeps one paired rollback snapshot per `opId`, verifies `/health` identity/ready, and implements `serviceEnabled` / `pausedByUser` / global switch plus Guardian probing.
- The only repository allowed for `--github` is `Chenxg-2024/plugin-glm`. When the official ZIP asset is missing the install is blocked; the source zipball is only used with explicit `--allow-zipball` and is marked as a non-official digest.
- `latest` checks the latest release. When a release has no ZIP asset, the command falls back to the source zipball and marks it as a non-reproducible source snapshot without an official digest. Downloaded files still need installation, host configuration and (for plugin-glm) log-in to chatglm.cn before use.
- Installation verifies package name/version identity, preserves an existing plugin `config.json`, and rolls back directory, host configuration, skills and registry on failure.
- MCP standard v1.5 / v1.5.1 errata: `validate` and `admit` follow profile×tier rules with standard-compliance auto admission for `official` L0–L2; `local` is capped at L2; `official` new admission requires `sha256` on declared `installer` and all four `lifecycle` steps; installer contracts use whitelist-minimal env, redacted output and process-tree timeout; `installer-failed` maps to CLI exit 5.
- MCP standard v1.4: `validate` checks the full manifest (profile×tier, H1–H12, shell/secret/path/queue rules, JCS `manifestHash`/`treeHash`). `admit` writes allowlist/HMAC tickets to `mcp-admissions.json`, hash-chained audit entries to `logs/mcp-audit.jsonl` and ops journal entries to `logs/mcp-ops.jsonl`; `--dry-run` returns a provisional plan without writing. `official` admission requires an authorized allowlist entry; `local`/`dev` can be confirmed with `--yes`.
- Exit codes: 7 missing confirmation, 8 admission block, 9 runtime failure, 6 busy/conflict.
- `memory mcp pause|resume <id> --yes` records Core `desired`/`pausedByUser` state. Native (`pauseLevel: B`) pause invokes `lifecycle.pause` and keeps the process and port alive (`state=paused`); `stop-only` (`pauseLevel: A`) operations are persisted in a queue with async status/SSE updates. `memory mcp test-token` issues a one-time HMAC testToken bound to purpose/pluginId/path; `memory mcp test` runs through the loopback-only, fail-closed API test channel (`POST /api/mcp-admission/test`, `GET /api/mcp-admission/test/{testId}`). The `GET /api/mcp-plugins/capabilities` handshake exposes `standard`, `standardVersion`, `productVersion`, `features.pauseResume` and `apiTestChannel`; a degraded legacy plugin is reported as `legacy_degraded` (no new dispatch only; in-flight tasks may be lost) and `integrationSuspended` is a separate suspended state. HTTP routes under `/api/mcp-admission/` cover `validate`, `admit`, `{id}/admission`, `tickets`, `tools`, `ticket`, `revoke`, `audit`, `test` and `test/{testId}`.

## Skills and distillation

```text
memory skill list|install|set-priority|disable|enable|index ...
memory habits [--min 3] [--mark] [--json]
memory distill [--items 40] [--from <file>] [--cross-project] [--min-projects 2] [--promote] [--json]
memory distill auto [--apply] [--p5-only] [--max 20] [--lock-dir <dir>]
memory distill undo <runId> | status
memory grill [--json]
```

## Backup, export and recovery

```text
memory backup [--kind daily|weekly|monthly] [--list] [--json]
memory restore --file <backup path> [--yes]
memory recover [--file <backup path>] [--yes]
memory export [--out memory-bundle.zip] [--json]
memory import-bundle --bundle <zip> [--json]
memory import [--source all|codex,workbuddy,opencode,pi,hindsight] [--mode 30d|90d] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
              [--scope all|global|project] [--hindsight-url <url>] [--bank <id>] [--list-banks]
              [--hermes-home <dir>] [--dry-run] [--yes] [--json]
memory rollback --list | --to <runtime-*>
```

Backups rotate by count: daily 14, weekly 8, monthly 6; partial backups are kept for 30 days.

## Configuration and tuning

```text
memory config [--apply '<json>'] [--clear] [--agent codex|opencode|pi|workbuddy|loomy] [--json]
memory tune [--apply] [--if-empty] [--profile cache|balanced|quality|auto] [--agent <name>] [--context 128k] [--json]
memory cache-audit [--agent all|<name>] [--limit 300] [--since 24h|last-tune] [--db <path>] [--json]
memory cache-standard [--agent all|<name>] [--limit 5000] [--json]
```

Examples:

```text
memory config --apply '{"autoCaptureTtlDays":30}'
memory config --apply '{"autoCapture":"off"}'
memory config --apply '{"autoCaptureTtlDays":7}'
memory config --apply '{"autoConclusion":"on"}'
memory config --apply '{"autoConclusion":"off"}'
memory config --apply '{"nodeMemorySoftMB":512,"nodeMemoryHardMB":1024,"nodeMemCacheMax":4}'
memory config --apply '{"nodeMemoryRestartMode":"warn-only"}'
```

Invalid values are rejected; out-of-range values are normalized (for `autoCaptureTtlDays`: non-numeric → 7, below 1 → 1, above 30 → 30, decimals rounded).

Node backend tuning: `nodeMemorySoftMB` (default 512) and `nodeMemoryHardMB` (default 1024) accept 128–8192 with soft < hard; `nodeMemCacheMax` (default 4) accepts 1–8 with LRU eviction after flush; `nodeMemoryRestartMode` defaults to `warn-only` (audits `node.memory.hard` without restarting) and can be explicitly configured to `restart`. `/health` and `/api/runtime` expose `nodeGuard{rssMB,heapUsedMB,externalMB,arrayBuffersMB,softMB,hardMB,memoryState,restarts,restartMode,migrateWorker,eventLoopLagMs}`; `/api/gateway/snapshot` is loopback-only (returns 404 through the gateway).

## Maintenance and diagnostics

```text
memory selfcheck [--fix] [--agent all|<name>] [--json]
memory doctor [--fix] [--secrets] [--json]
memory logs status [--json]
memory logs config [--json]
memory logs tail [--file <rel>] [--lines <n>] [--json]
memory logs rotate --file <rel> --yes [--json]
memory logs clean [--yes] [--json]
memory audit [--type X] [--action Y] [--agent Z] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--limit N] [--json]
memory p0-check [--json]
memory p0-bootstrap [--json]
memory repair-rules [--json]
memory gc [--json] [--wal [--yes]] | [--clean --yes]
memory purge [--scope project|global] [--yes] [--json]
memory orphans [--apply] [--json]
memory coldread [--days 30] [--json]
memory vec [--backfill] [--limit 20] [--json]
memory redact ["text"] [--mode balanced|strict|off] [--apply] [--json]
memory migration-status [--json]
memory migrate
memory mark-agent <id...> --agent <name>
memory jobs [--items N] [--json]
memory gui [--port 8784] [--no-open] [--json]
memory help
```

`logs clean` is dry-run by default and requires `--yes` to delete. Protected files (audit log, cleanup ledgers, WAL snapshots) are not removed by log cleanup.

`memory gui` starts the Rust gateway (`tools/alm-gateway/alm-gateway.exe`, `server=rust`/`executor=rust`, parametrized host/port, hot snapshots, SSE proxy) with a persistent Node `--backend-only` backend. The backend supports `--bench-sandbox` for read-only benchmark runs (no writes or reconcile); plugin lifecycle can be executed through `tools/alm-gateway/alm-lifecycle.exe` (named Job Object, no console window).
