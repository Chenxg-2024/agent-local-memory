# Privacy and Data Handling

## What is stored where

- Memory records, metadata, embeddings, backups, and logs are stored under `~/.agent-memory` (or `AGENT_MEMORY_DIR`).
- Host configuration files are read/written only for the hosts you choose during installation (for example, adding MCP entries or hooks).
- No data is uploaded to a hosted service by the core memory engine. Network access only occurs when you explicitly use an integration (for example, an MCP plugin, a remote host model, `memory import` with a URL you provide, or the GitHub latest-release check in the MCP plugin manager, which contacts `api.github.com` and download hosts for the allowlisted repository).
- MCP standard v1.4 admission state is local: `~/.agent-memory/mcp-admissions.json` (tickets), `logs/mcp-audit.jsonl` (hash-chained audit entries), `logs/mcp-ops.jsonl` (upgrade/rollback ops journal) and persisted pause/resume queue entries. One-time `testToken` values are HMAC-bound to purpose/pluginId/path; API test reports stay local.
- Node backend governance exposes `nodeGuard` memory/event-loop metrics and hot snapshots only on loopback (`/health`, `/api/runtime`, `/api/gateway/snapshot`; the snapshot route is reachable only by direct loopback, never through the gateway). No data is uploaded.

## Automatic capture

- Since 1.5.12, `autoCapture` defaults to `prompt`: the OpenCode plugin and WorkBuddy/Codex hooks may store user prompts of at least 20 characters as project-scope `priority=4`, `ephemeral=true` memory notes tagged `auto-capture`, after best-effort redaction.
- Captured notes expire after `autoCaptureTtlDays` (default 7 days, configurable 1–30 days) and are capped at `autoCaptureDailyMax` (default 30 per project per day).
- Captured prompts are stored locally in the memory store and included in daily backups. Backups rotate by count (daily 14, weekly 8, monthly 6) and partial backups are kept for 30 days, so captured text may remain in backup snapshots longer than its live TTL.
- Disable automatic capture with `memory config --apply '{"autoCapture":"off"}'`. For sensitive projects, keep the default 7-day TTL or disable capture.
- WorkBuddy/Codex hooks capture prompts only; the OpenCode plugin also records tool summaries.

## Conversation conclusion sharing (1.5.13, opt-in)

- `autoConclusion` defaults to `off`. Only when explicitly enabled with `memory config --apply '{"autoConclusion":"on"}'` does the engine read local host session stores for the current project (OpenCode/Loomy SQLite; Codex/WorkBuddy/Pi JSONL) before recall, read-only, to extract each turn's final assistant-visible text.
- Extracted text is trimmed and stored as project-scope `priority=4`, `ephemeral=true` notes tagged `auto-conclusion` (plus `auto-capture`), with redaction, fingerprint dedupe, a separate daily cap `autoConclusionDailyMax` (default 20), max length `autoConclusionMaxChars` (default 1200), and TTL from `autoCaptureTtlDays` (default 7 days, configurable 1–30).
- These notes never enter ordinary automatic recall. They are visible only through the new-session first-turn/continue handoff block (at most 1 item / 400 characters, with an unverified notice) or explicit `memory search` / `memory handoff`.
- Test and isolation modes never read real session stores: set `conversationRoots="none"` or run with `AGENT_MEMORY_TEST`. Disable sharing at any time with `memory config --apply '{"autoConclusion":"off"}'`; existing notes expire by their TTL or can be deleted explicitly.
- Explicit `memory handoff` records are user-directed notes tagged `handoff` with `sourceKind=explicit-handoff` (1–4000 characters, at most 3000 tokens).

## Logs and redaction

- Log views redact common access-token/password patterns before display.
- Redaction is best-effort; do not store sensitive values in memory titles/text if that is a concern for your environment.
- `audit.log`, cleanup ledgers, WAL snapshots, and output/history/docs artifacts are protected from cleanup routines.

## Deleting your data

- Uninstall removes installer-managed runtime and host entries but keeps memory data by default.
- To remove memory data explicitly, use your uninstaller's documented purge option or delete `~/.agent-memory` yourself after backing up what you need.
- To remove auto-captured notes earlier: run `memory backup`, list project records with `memory list --scope project --json`, choose ids whose `tags` include `auto-capture`, and run `memory forget <id> --confirm` for each (a partial backup is written before deletion). Changing `autoCaptureTtlDays` back to 7 only affects newly captured records; existing records keep their own `expiresAt`.
- Quarantined candidates are kept, inactive; restore or delete them explicitly. `memory forget` always requires `--confirm`.

## Repository hygiene

- The public repository excludes local paths, host configuration dumps, logs, memory exports, bundled binaries/models, private client skills, and internal review/ledger artifacts.
- Bundled third-party components in the installer package are documented in `THIRD-PARTY-NOTICES.md` and `SBOM.json`.

## 1.5.14 notes

- No new external telemetry is added. MCP v1.5.1 admission validation and installer contract checks stay local; installer output is stored redacted (tail ≤4000 characters) and run-lock atomic temp files are written under `~/.agent-memory/mcp-plugins/_staging`, not inside plugin source trees.
