# agent-local-memory 1.5.12

[简体中文](README.md) | English

**Local cross-project persistent memory and skill management for multiple agents — OpenCode-first, with Pi / WorkBuddy / Codex support; precise recall, P0–P6 memory tiers (skills use their own 0–9 priority), dynamic budget/recall, cache-friendly injection preserving provider prefix cache. Evolved from the principles of the `opencode-local-memory` plugin.**

A local memory and skill infrastructure: it stores project conventions, facts, preferences, decisions and reusable workflows on your own machine, recalls the relevant context for the next request, keeps P0 rules stable in context, and turns repeated experience into reusable skills.

> Current version: **1.5.12** · See [CHANGELOG.md](CHANGELOG.md)

## Features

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
memory add "Run tests before claiming a fix" --kind fact --scope global --priority 2 --q1 --q2 --q3
memory search "tests before claiming a fix"
memory gui                # web UI, default 127.0.0.1:8784
memory cache-standard --agent all
```

`--q1 --q2 --q3` are the three pre-write questions; P0/P1 cannot be written directly via `memory add` and must go through P0 candidate confirmation. `memory stats --json` shows counts and vector state.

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

- Memory and candidates: `memory remember`, `memory p1-candidates`, `memory capture`, `memory add`, `memory search`, `memory import`.
- Quality and governance: `memory verify`, `memory cleanup`, `memory grill`, `memory distill`, `memory p0-bootstrap`, `memory rollback --list | --to <runtime-*>`.
- Ledger and governance: `memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive`; `memory governance ... --adopt --no-coverage`; reusable governance switches in `governance.json`.
- MCP: `memory mcp list|detect|latest|install|adopt|enable|disable|autostart|start|stop|uninstall`; `memory mcp install --github Chenxg-2024/plugin-glm --agents opencode --yes`.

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
