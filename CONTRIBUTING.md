# Contributing

Thanks for improving agent-local-memory.

## Development setup

1. Install Node.js **>= 22.5.0**.
2. Clone the repository.
3. Install optional dependencies: `npm install --omit=optional` (or `npm install` if you need local ONNX embedding).
4. Run focused checks:

```bash
node tests/node-policy.mjs
node tests/version-sync.mjs
node tests/consistency.mjs
node tests/smoke.mjs
node tests/mcp-home.mjs
node tests/log-governance.mjs
```

5. Run the full local suite before opening a pull request:

```bash
node tests/run-all.mjs --no-log
```

The suite isolates itself under `.test-sandbox/` and does not touch `~/.agent-memory`. In a public source checkout some tests skip automatically (exit code 77): those needing the optional `models/bge-small-zh-v1.5` embedding model, the bundled installer runtime, or internal release/review documents that are not distributed with this repository.

## Pull request expectations

- Keep changes small and scoped; update tests and docs alongside code.
- Do not include personal data, local absolute paths, host configuration dumps, logs, or real memory exports.
- New tests must not depend on Windows-only paths; use `os.tmpdir()` and `path.join()`.
- If you change installers, launchers, or gates, run `node tests/install-smoke.mjs` and `node tests/change-gate.mjs` (they run when the matching local fixtures are present).
- By submitting a pull request you agree that your contribution is licensed under the MIT License (inbound = outbound). No separate CLA is required.

## Reporting bugs

Open a normal issue for non-security bugs. For security issues follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Code style

- Plain ESM `.mjs`/TypeScript; avoid new build steps.
- Prefer small, explicit functions and deterministic tests.
- Keep user-facing strings in Chinese/English consistent with the surrounding code.
