# CLI Reference

Command entry: `memory` (installed launcher) or `node engine/cli.mjs`.

Global options: `--project <dir>` selects the project directory (default: current directory); `--data-dir <dir>` overrides the data directory (default: `~/.agent-memory`); `--json` prints machine-readable output where supported.

## Memory records

```text
memory add "content" [--kind fact|note|user|tool] [--scope global|project] [--title <title>]
           [--tags a,b] [--priority 2|3|4] [--q1 --q2 --q3] [--ephemeral] [--expires-at <ms>]
           [--auto-capture]
memory priority <mem:id> <0-6> [--allow-global-non-p0]
memory search "query" [--scope all|global|project] [--limit 20] [--json]
memory list [--limit 20] [--scope all|global|project] [--json]
memory forget <mem:id>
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
```

- The only repository allowed for `--github` is `Chenxg-2024/plugin-glm`.
- `latest` checks the latest release. When a release has no ZIP asset, the command falls back to the source zipball and marks it as a non-reproducible source snapshot without an official digest. Downloaded files still need installation, host configuration and (for plugin-glm) log-in to chatglm.cn before use.
- Installation verifies package name/version identity, preserves an existing plugin `config.json`, and rolls back directory, host configuration, skills and registry on failure.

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
```

Invalid values are rejected; out-of-range values are normalized (for `autoCaptureTtlDays`: non-numeric → 7, below 1 → 1, above 30 → 30, decimals rounded).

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
