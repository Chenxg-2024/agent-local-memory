// 交付包/运行时零仓库依赖自检。
// 用法：
//   node tools/selfcheck-package.mjs            人工可读
//   node tools/selfcheck-package.mjs --json     机器可读
// 说明：本脚本只检查“拿到 zip 或安装后的运行时”应该具备的文件，不要求
//       AGENTS.md、progress.md、docs/资产台账.md 等源码仓产物。
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { validateSystemNodeMarker } from "../engine/node-resolve.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const json = args.includes("--json");
let fail = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail: detail === undefined ? "" : String(detail) });
  if (!json) console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const jsonOf = (p) => {
  try {
    return JSON.parse(read(p));
  } catch {
    return {};
  }
};

const meta = jsonOf(join(W, "project-meta.json"));
const pkg = jsonOf(join(W, "package.json"));
const manifest = jsonOf(join(W, "tools", "install-manifest.json"));
const version = String(meta.version || "");
const pkgVersion = String(pkg.version || "");
const resolve = (s) => String(s).replace(/\{\{version\}\}/g, version);
check("project-meta 版本格式", /^\d+\.\d+\.\d+$/.test(version), version || "缺失");
check("package.json 版本一致", pkgVersion === version, pkgVersion || "缺失");

const build = (read(join(W, "local-memory.ts")).match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
check("构建串以版本开头", build.startsWith(version + "-"), build || "缺失");

check("安装清单存在 tools/install-manifest.json", Object.keys(manifest).length > 0, join(W, "tools", "install-manifest.json"));
for (const rel of [
  "local-memory.ts",
  "engine/cli.mjs",
  "engine/gui-server.mjs",
  "engine/mcp-server.mjs",
  "engine/hook-bridge.mjs",
  "engine/memory-gate.mjs",
  "tests/run-all.mjs",
  "install.ps1",
  "install.cmd",
  "tools/change-gate.mjs",
  "tools/selfcheck-package.mjs",
  "REVIEW-" + version + ".md",
]) {
  check("关键文件存在 " + rel, existsSync(join(W, rel)));
}
for (const rel of manifest.dirs || []) {
  check("安装清单目录 " + rel, existsSync(join(W, String(rel))));
}
for (const rel of manifest.files || []) {
  const name = resolve(rel);
  check("安装清单文件 " + name, existsSync(join(W, name)));
}
for (const rel of manifest.entrypoints || []) {
  const name = resolve(rel);
  check("安装入口 " + name, existsSync(join(W, name)));
}
for (const rel of manifest.optionalFiles || []) {
  const name = resolve(rel);
  check("可选平台文件 " + name, existsSync(join(W, name)));
}
for (const rel of manifest.runtimeChecks || []) {
  const name = resolve(rel);
  check("运行时自检项 " + name, existsSync(join(W, name)));
}
for (const rel of manifest.packageChecks || []) {
  if (existsSync(join(W, "runtime.json"))) continue; // 已安装运行时允许用 system-node marker
  const name = resolve(rel);
  check("包内发行项 " + name, existsSync(join(W, name)));
}
for (const rel of manifest.cleanup || []) {
  // 只对“已安装运行时”要求清理；源码仓/解压包在测试期间会产生 .test-sandbox。
  const isRuntime = existsSync(join(W, "runtime.json"));
  if (isRuntime) check("测试残留已清理 " + rel, !existsSync(join(W, String(rel))));
}
if (manifest.loomyShim) {
  const shim = read(join(W, String(manifest.loomyShim)));
  check("Loomy 根入口为转发垫片", shim.includes("./plugin/agent-memory-loomy.mjs") && shim.length < 2000, "len=" + shim.length);
}
if (manifest.loomyPlugin) {
  check("Loomy 实现只保留 plugin 一份", existsSync(join(W, String(manifest.loomyPlugin))));
}

// 安装包必须携带最新 P0 治理条款，防止“源码改了、包里还是旧模板”。
const govText = read(join(W, "engine", "governance.mjs"));
check(
  "包内 P0 治理条款为最新",
  govText.includes("冻结变更前后的文件清单") && govText.includes("missing=0") && govText.includes("ghost=0"),
  govText ? "关键子串" : "缺失",
);

const nodeExe = join(W, "runtime", "win32-x64", "node.exe");
const markerPath = join(W, "runtime", "system-node.json");
const isInstalledRuntime = existsSync(join(W, "runtime.json"));
let marker = null;
try { marker = JSON.parse(read(markerPath) || "null"); } catch {}
const markerOk = !!marker && validateSystemNodeMarker(marker).ok;
if (isInstalledRuntime) {
  check("运行时 Node（包内 node.exe 或 system-node.json marker）", existsSync(nodeExe) || markerOk, existsSync(nodeExe) ? "bundled" : markerOk ? "system:" + marker.path : "missing");
} else {
  check("内置 runtime/win32-x64/node.exe", existsSync(nodeExe), nodeExe);
  check("发布包不含 runtime/system-node.json（防污染）", !existsSync(markerPath), markerPath);
}

const onnx = join(W, "node_modules", "onnxruntime-node", "dist", "ort-bundle.cjs");
check("内置 onnxruntime bundle", existsSync(onnx), onnx);

for (const rel of ["AGENTS.md", "progress.md", "docs/资产台账.md", "docs\\资产台账.md"]) {
  check("包内不含源码仓产物 " + rel, !existsSync(join(W, rel)));
}

// 1.5.11 P3#8：ZIP 内入口必须与解包/运行时逐字节一致（仅 --zip 时检查）。
const zipArg = (() => {
  const i = args.indexOf("--zip");
  return i >= 0 ? String(args[i + 1] || "") : "";
})();
if (zipArg && existsSync(zipArg)) {
  const sha = (buf) => createHash("sha256").update(buf).digest("hex");
  for (const rel of ["memory.cmd", "start-mcp-http.cmd"]) {
    const local = join(W, rel);
    const r = spawnSync("tar", ["-xOf", zipArg, rel], { encoding: "buffer", windowsHide: true, timeout: 60000 });
    const localHash = existsSync(local) ? sha(readFileSync(local)) : "";
    const zipHash = r.status === 0 ? sha(r.stdout) : "";
    check("ZIP 入口与解包一致 " + rel, !!localHash && localHash === zipHash, localHash ? localHash.slice(0, 12) + "/" + zipHash.slice(0, 12) : "missing");
  }
} else if (zipArg) {
  check("ZIP 路径存在 " + zipArg, false, zipArg);
}

let bytes = 0;
for (const rel of ["local-memory.ts", "engine/cli.mjs", "install.ps1"]) {
  try {
    bytes += statSync(join(W, rel)).size;
  } catch {}
}
check("核心文件非空", bytes > 0, "bytes=" + bytes);

const out = { ok: fail === 0, version, build, fail, total: results.length, results };
if (json) console.log(JSON.stringify(out, null, 2));
else console.log(fail ? "PACKAGE SELFCHECK FAIL(" + fail + "/" + results.length + ")" : "PACKAGE SELFCHECK OK(" + results.length + ")");
process.exit(fail ? 1 : 0);
