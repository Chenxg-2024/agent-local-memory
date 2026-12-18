# Third-Party Notices

This project is released under the MIT License (see `LICENSE`).

## Bundled runtime and dependencies (installer package)

| Component | Version | License | Source | Notes |
|---|---|---|---|---|
| Node.js (win32-x64 `node.exe`) | 24.21.0 | MIT + bundled third-party notices | https://nodejs.org / https://github.com/nodejs/node | Included for zero-prerequisite installs; see `licenses/NODE-LICENSE.txt`. After install, systems with Node.js >=22.5.0 may use their system Node instead (bundled binary retained as fallback). |
| onnxruntime-node | 1.31.1 | MIT | https://github.com/microsoft/onnxruntime | Optional vector inference runtime; see `licenses/ONNXRUNTIME-LICENSE.txt`. |
| onnxruntime-common | 1.31.1 | MIT | https://github.com/microsoft/onnxruntime | Shared typings/runtime helpers for onnxruntime-node. |
| BAAI/bge-small-zh-v1.5 (ONNX quantized) | upstream snapshot | MIT (see upstream model card) | https://huggingface.co/BAAI/bge-small-zh-v1.5 | Model files shipped for local embedding; hashes in `models/bge-small-zh-v1.5/manifest.sha256` and `SBOM.json`. |

## Upstream hash list (model)

```text
d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f  config.json
48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26  wordpiece.json
15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc  onnx/model_quantized.onnx
```

## Notes

- The open-source repository (`*-github/`) does not redistribute `models/`, `node_modules/`, or `runtime/`; those are present only in the installer package for offline/zero-prerequisite installation.
- If you redistribute the installer package, keep this file, `licenses/`, and `SBOM.json` together with the package.
- Host names (OpenCode, Codex, WorkBuddy, Pi, Loomy, Hermes) are trademarks of their respective owners; this project is not affiliated with or endorsed by them.
