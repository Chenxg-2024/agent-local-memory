# Privacy and Data Handling

## What is stored where

- Memory records, metadata, embeddings, backups, and logs are stored under `~/.agent-memory` (or `AGENT_MEMORY_DIR`).
- Host configuration files are read/written only for the hosts you choose during installation (for example, adding MCP entries or hooks).
- No data is uploaded to a hosted service by the core memory engine. Network access only occurs when you explicitly use an integration (for example, an MCP plugin, a remote host model, `memory import` with a URL you provide, or the GitHub latest-release check in the MCP plugin manager, which contacts `api.github.com` and download hosts for the allowlisted repository).

## Automatic capture

- Since 1.5.12, `autoCapture` defaults to `prompt`: the OpenCode plugin and WorkBuddy/Codex hooks may store user prompts of at least 20 characters as project-scope `priority=4`, `ephemeral=true` memory notes tagged `auto-capture`, after best-effort redaction.
- Captured notes expire after `autoCaptureTtlDays` (default 7 days, configurable 1–30 days) and are capped at `autoCaptureDailyMax` (default 30 per project per day).
- Captured prompts are stored locally in the memory store and included in daily backups. Backups rotate by count (daily 14, weekly 8, monthly 6) and partial backups are kept for 30 days, so captured text may remain in backup snapshots longer than its live TTL.
- Disable automatic capture with `memory config --apply '{"autoCapture":"off"}'`. For sensitive projects, keep the default 7-day TTL or disable capture.
- WorkBuddy/Codex hooks capture prompts only; the OpenCode plugin also records tool summaries.

## Logs and redaction

- Log views redact common access-token/password patterns before display.
- Redaction is best-effort; do not store sensitive values in memory titles/text if that is a concern for your environment.
- `audit.log`, cleanup ledgers, WAL snapshots, and output/history/docs artifacts are protected from cleanup routines.

## Deleting your data

- Uninstall removes installer-managed runtime and host entries but keeps memory data by default.
- To remove memory data explicitly, use your uninstaller's documented purge option or delete `~/.agent-memory` yourself after backing up what you need.
- To remove auto-captured notes earlier: run `memory backup`, list project records with `memory list --scope project --json`, choose ids whose `tags` include `auto-capture`, and run `memory forget <id>` for each. Changing `autoCaptureTtlDays` back to 7 only affects newly captured records; existing records keep their own `expiresAt`.

## Repository hygiene

- The public repository excludes local paths, host configuration dumps, logs, memory exports, bundled binaries/models, private client skills, and internal review/ledger artifacts.
- Bundled third-party components in the installer package are documented in `THIRD-PARTY-NOTICES.md` and `SBOM.json`.
