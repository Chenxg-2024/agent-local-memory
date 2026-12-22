# Installation

## Requirements

- Node.js **>= 22.5.0** (system or bundled in the installer package)
- Windows 10/11 (PowerShell 5.1+), Linux, or macOS

## Windows installer package

If a release installer ZIP is published on GitHub Releases, download it and expand it (the archive name varies by release), then:

```powershell
Expand-Archive .\<release>.zip -DestinationPath .\agent-local-memory
cd .\agent-local-memory
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Yes
```

> This public repository carries source only and does not include the bundled Node.js runtime or ONNX models. A separately published installer package must be prepared from source and must not include private/client-specific skills or internal documents.

Common flags:

| Flag | Effect |
|---|---|
| `-Target all\|opencode\|codex\|workbuddy\|pi\|loomy\|hermes` | Limit host registration |
| `-DryRun` | Print plan only, no writes |
| `-UseBundledNode` | Force bundled Node.js even when system Node.js >= 22.5.0 exists |
| `-WithMcp` | Also register MCP server entries where supported |
| `-NoElevate` | Do not request elevation |
| `-NoGuiRestart` | Do not replace/restart the GUI process |
| `-UpgradeOnly` | Incremental upgrade: refresh package files and skills without re-registering hosts |
| `-AllowRunningHost` | Continue while the host is running: do not kill processes; locked files are renamed/skipped with a pending record |
| `-NoCloseHost` | If OpenCode has loaded DLLs, stop and roll back instead of prompting/closing |
| `-CloseHost` | Explicitly allow closing OpenCode (required for unattended `-Yes` installs that need to replace locked files) |
| `-AllowNoBackup` | Continue if the pre-upgrade backup fails (default aborts to keep a rollback point) |
| `-NoConfigFix` | Do not auto-correct obviously low per-agent overrides |
| `-LogDir <dir>` / `-NoLog` | Installer log directory / disable logging |

### Node runtime policy

1. Installer checks `node` on PATH; if version >= 22.5.0, it uses system Node and skips copying `runtime/win32-x64/node.exe`.
2. A marker `runtime/system-node.json` records the absolute Node path and version snapshot; `runtime/node-run.cmd` invokes that path.
3. If system Node is missing/too old (or `-UseBundledNode`), the bundled `node.exe` is copied and used; any stale system marker is removed.
4. On upgrade from a bundled install, the old `runtime/win32-x64/node.exe` is removed only when no known host config references it; otherwise it is retained with a warning for compatibility.
5. `memory doctor` reports `system-node-unavailable` if the recorded system Node later disappears or drops below 22.5.0.

To switch back to the bundled runtime: rerun the installer with `-UseBundledNode`.

### Upgrading to 1.5.14

- After upgrade, `memory --version` reports `1.5.14`; `memory doctor --json` and `memory logs status --json` should pass.
- 1.5.14 adds alm-mcp-v1 v1.5 standard-compliance auto admission (including the v1.5.1 errata tightening), generic installer contract hardening, P0 merge preview and parameter classification; 1.5.13 defaults remain (`autoConclusion=off`, global scope keeps P0 only, non-P0 global writes require explicit confirmation).

### Upgrading to 1.5.13

- The installer backs up the previous runtime before replacing it and keeps all existing memory data in `~/.agent-memory`.
- Hosts: OpenCode (primary), Codex, WorkBuddy, Pi, Loomy, Hermes. `-Target opencode` refreshes the OpenCode plugin, built-in skills and launchers.
- After upgrade, `memory --version` reports `1.5.13`; `memory doctor --json` and `memory logs status --json` should pass.
- 1.5.13 defaults remain conservative: `autoConclusion=off` (cross-agent conversation conclusion sharing is opt-in), global scope keeps P0 only, and non-P0 global writes still require `--allow-global-non-p0` / `allowGlobalNonP0=true`.
- New CLI commands are listed by `memory help`; the memory GUI exposes the merged "Global list & P0 candidates" table (global records / pending candidates / quarantined candidates / pending conflicts).
- `memory gui` starts the Rust gateway (`tools/alm-gateway/alm-gateway.exe`) with a persistent Node `--backend-only` backend. The public source repository does not include compiled `.exe` binaries; an installer package supplies them, or build them separately from `tools/alm-gateway/main.rs` and `tools/alm-gateway/lifecycle.rs`.
- Node backend governance defaults: `nodeMemorySoftMB=512`, `nodeMemoryHardMB=1024` (range 128–8192, soft < hard), `nodeMemCacheMax=4` (1–8), `nodeMemoryRestartMode=warn-only` (audits `node.memory.hard` without auto-restart; choose `restart` explicitly after verifying memory stability). See `docs/CLI.md` for tuning; `/health` and `/api/runtime` expose `nodeGuard`.

## Linux / macOS

```bash
sh ./install.sh --yes
# or force bundled runtime (if present in package):
sh ./install.sh --yes --bundled-node
```

The shell installer follows the same system-first policy, writes `runtime/system-node.json` and `runtime/node-run.sh`, and updates launchers to point to the selected Node.

## Uninstall

- Run `uninstall.ps1` / `uninstall.sh` (inside the installed runtime or package) to remove installer-written host configuration and runtime copies.
- Memory data under `~/.agent-memory` is **kept by default**; purge only with the explicit purge flag after reading the script.

## Verification

```text
memory --version
memory doctor --json
memory logs status --json
memory p0-candidates --json
```

## Manual/dev install

The source tree does not include `node_modules/`, `models/`, `runtime/`, or compiled Rust binaries (`tools/alm-gateway/*.exe`). For a source checkout, use Node.js >= 22.5.0 and `npm install --omit=optional` (or full `npm install` for vector recall); tests that require the compiled Rust gateway/lifecycle binaries print `SKIP` (exit code 77) when those binaries are absent.
