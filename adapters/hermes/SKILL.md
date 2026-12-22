---
name: agent-local-memory-journal
description: Cross-agent persistent memory. Recall project/global facts before work, and write decisions, preferences and reusable findings back with the local agent-local-memory engine.
version: 1.5.14
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [memory, recall, cross-agent, hindsight]
    related_skills: []
---

# agent-local-memory-journal

Use this skill when a task depends on earlier decisions, project conventions, user preferences, or facts learned in another agent (OpenCode / Codex / WorkBuddy / Hermes).

## Rules

1. Recall before large work: search once with the user's own words, then read only the hits you need.
2. Write after a decision or a reusable finding. Do not write raw chatter.
3. Global scope is only for cross-project facts (preferences, conventions, environment quirks).
4. Never store API keys, passwords, tokens or private keys. The engine redacts high-confidence secrets, but do not rely on it.
5. If memory is unavailable, continue the task and say so once; never block on it.

## Commands

Recall:

```sh
{MEMORY_BIN} search "the user's question" --limit 8
{MEMORY_BIN} search "deployment" --scope project --json
```

Write:

```sh
{MEMORY_BIN} add "Decision: use journal + snapshot storage" --kind fact --tags storage,decision
{MEMORY_BIN} add "User prefers Chinese replies" --kind fact --scope global
```

Inspect and maintain:

```sh
{MEMORY_BIN} list --limit 20
{MEMORY_BIN} stats
{MEMORY_BIN} doctor
{MEMORY_BIN} backup --list
```

Hindsight migration (Hermes-specific):

```sh
{MEMORY_BIN} import --source hindsight --list-banks
{MEMORY_BIN} import --source hindsight --bank {confirmed-id} --dry-run
{MEMORY_BIN} import --source hindsight --bank {confirmed-id}
```

The bank id is host-specific. List banks and confirm with the user; never assume `hermes_memory`.

## Notes

- The wrapper already pins the project directory and data directory; do not pass another `--data-dir` unless you know why.
- `--dry-run` first for imports, deletes and restores.
- Backups live under the data directory in `backups/{daily,weekly,monthly}`.