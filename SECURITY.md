# Security Policy

## Supported versions

Security fixes are provided for the latest released 1.5.x version. Older versions may not receive fixes.

## Reporting a vulnerability

Please do **not** open a public issue for a vulnerability. Use GitHub's **Private Vulnerability Reporting** for this repository (Security tab → Report a vulnerability). If that is unavailable, contact the maintainers through the repository profile's private contact method.

Please include:

- Affected version and host (OpenCode / Codex / WorkBuddy / Pi / Loomy / CLI / GUI)
- Steps to reproduce and impact
- Whether the issue requires local access, a malicious MCP plugin, a crafted memory record, or network exposure
- Any suggested mitigation

We aim to acknowledge reports within 7 days and provide a remediation plan for confirmed issues.

## Security model and boundaries

- Memory data is stored locally under `~/.agent-memory`; the project has no hosted service.
- The HTTP MCP server (`engine/mcp-http.mjs`) binds to loopback by default and validates Host/Origin headers. Do not expose it to untrusted networks. Optional authentication mode exists (`--require-token` / `--token-file`).
- MCP plugins run with your user privileges and can execute lifecycle commands declared in their manifests. Install only plugins you trust and review lifecycle commands before confirming installation.
- Log and error views redact common secret patterns, but no redaction is perfect. Avoid writing sensitive values into memory or logs.
- Install scripts never download and execute remote code for the runtime/model; bundled components are listed in `THIRD-PARTY-NOTICES.md` and `SBOM.json`.

## Out of scope

- Issues requiring a compromised local account with full filesystem access
- Third-party host agent vulnerabilities (report to the respective host project)
- Third-party MCP plugins (report to their authors)
