import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../docs/PLAN.md", import.meta.url)) && !__pubExists(new URL("../PLAN.md", import.meta.url))) {
  console.log("SKIP change-gate 依赖内部治理文档（PLAN/REVIEW，公开源码仓未分发）");
  process.exit(77);
}
// 变更门禁自身测试：quick/package 必须通过；版本被篡改、post-install 不符必须失败。
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { findDoc, scriptsDirOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const GATE = join(W, "tools", "change-gate.mjs");
const docs = dirname(findDoc(W, "PLAN.md"));
const meta = JSON.parse(readFileSync(join(W, "project-meta.json"), "utf8"));
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const runGate = (extra, cwd = W) =>
  spawnSync(process.execPath, [GATE, ...extra], { cwd, encoding: "utf8", timeout: 180000 });

const workspace = existsSync(join(W, "..", "..", "AGENTS.md"));
const okRun = runGate([workspace ? "--quick" : "--package"]);
check((workspace ? "工作副本 quick" : "包内 package") + " 通过", okRun.status === 0, "exit=" + okRun.status);

const pkgRun = runGate(["--package"]);
check("包内安装模式通过", pkgRun.status === 0, "exit=" + pkgRun.status);

// 伪造安装结果：post-install 必须校验运行时版本/构建/skill/安装清单/tools。
// 运行时检查按安装清单逐项，因此这里构造一个“最小完整运行时”，而不是只放两个文件。
const tmp = mkdtempSync(join(tmpdir(), "am-gate-"));
const fakeHome = join(tmp, "home");
const fakeRuntime = join(tmp, "runtime");
mkdirSync(join(fakeHome, ".agent-memory"), { recursive: true });
writeFileSync(join(fakeHome, ".agent-memory", "runtime.json"), JSON.stringify({ version: meta.version }), "utf8");
const manifest = JSON.parse(readFileSync(join(W, "tools", "install-manifest.json"), "utf8"));
const resolveV = (s) => String(s).replace(/\{\{version\}\}/g, meta.version);
const findSrc = (name) =>
  [join(W, name), join(docs, name), join(scriptsDirOf(W), name), /^README(\.[A-Za-z0-9_-]+)?\.md$/.test(name) ? join(docs, meta.version + "-" + name) : ""]
    .filter(Boolean)
    .find((p) => existsSync(p)) || "";
const copyInto = (name) => {
  const src = findSrc(name);
  if (!src) return false;
  const dst = join(fakeRuntime, name);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst);
  return true;
};
for (const d of manifest.dirs || []) mkdirSync(join(fakeRuntime, String(d)), { recursive: true });
// 1.5.11-fixed：运行时无包内 node.exe 时，用 system-node marker 代表系统 Node 模式。
mkdirSync(join(fakeRuntime, "runtime"), { recursive: true });
writeFileSync(join(fakeRuntime, "runtime", "system-node.json"), JSON.stringify({ mode: "system", path: process.execPath, version: process.versions.node, minVersion: "22.5.0" }), "utf8");
for (const f of manifest.files || []) copyInto(resolveV(f));
for (const f of manifest.optionalFiles || []) copyInto(resolveV(f));
for (const f of manifest.entrypoints || []) {
  const dst = join(fakeRuntime, String(f));
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, "@echo off\r\n", "utf8");
}
for (const f of manifest.runtimeChecks || []) copyInto(resolveV(f));
for (const rel of ["engine/cli.mjs", "engine/gui-server.mjs", "tests/run-all.mjs", "adapters/workbuddy/.codebuddy-plugin/plugin.json", "adapters/workbuddy/.codebuddy-plugin/plugin-http.json", "adapters/hermes/SKILL.md", "skills/agent-local-memory-journal/SKILL.md", "package.json", manifest.loomyShim, manifest.loomyPlugin].filter(Boolean)) {
  copyInto(rel);
}
writeFileSync(join(fakeRuntime, "runtime.json"), JSON.stringify({ version: meta.version }), "utf8");
// 运行时夹具必须带已注入的构建串，模拟真实安装产物（源码是 dev）。
const fakeEntry = join(fakeRuntime, "local-memory.ts");
writeFileSync(
  fakeEntry,
  readFileSync(fakeEntry, "utf8").replace(/PLUGIN_BUILD\s*=\s*"[^"]*"/, 'PLUGIN_BUILD = "' + meta.version + '-shard-test"'),
  "utf8",
);
const postArgs = ["--post-install", "--home", fakeHome, "--runtime-dir", fakeRuntime];
const markerPath = join(fakeRuntime, "runtime", "system-node.json");
const markerText = readFileSync(markerPath, "utf8");
rmSync(markerPath, { force: true });
const postNoNode = runGate(postArgs);
check("运行时无 node.exe 且无 marker 时 post-install 失败", postNoNode.status !== 0, "exit=" + postNoNode.status);
writeFileSync(markerPath, markerText, "utf8");
const postOk = runGate(postArgs);
check("post-install 通过", postOk.status === 0, "exit=" + postOk.status + (postOk.status === 0 ? "" : "\n" + String(postOk.stdout || postOk.stderr || "").slice(-2500)));
// 版本漂移必须被捕获：运行时自身标记与 HOME 指针都是门禁候选源，两处同时篡改才构成真实“版本不符”。
writeFileSync(join(fakeRuntime, "runtime.json"), JSON.stringify({ version: "0.0.0" }), "utf8");
writeFileSync(join(fakeHome, ".agent-memory", "runtime.json"), JSON.stringify({ version: "0.0.0" }), "utf8");
const postBad = runGate(postArgs);
check("运行时版本不符时 post-install 失败", postBad.status !== 0, "exit=" + postBad.status);
writeFileSync(join(fakeRuntime, "runtime.json"), JSON.stringify({ version: meta.version }), "utf8");
writeFileSync(join(fakeHome, ".agent-memory", "runtime.json"), JSON.stringify({ version: meta.version }), "utf8");

// 复制一份到临时目录，破坏版本 → quick 必须失败
for (const rel of ["project-meta.json", "package.json", "local-memory.ts"]) {
  try {
    cpSync(join(W, rel), join(tmp, rel));
  } catch {}
}
for (const rel of ["PLAN.md", `REVIEW-${meta.version}.md`, "UPGRADE-SPEC.md"]) {
  try {
    cpSync(join(docs, rel), join(tmp, rel));
  } catch {}
}
for (const rel of ["install.ps1", "install.sh"]) {
  try {
    cpSync(join(scriptsDirOf(W), rel), join(tmp, rel));
  } catch {}
}
for (const rel of ["engine/cli.mjs", "engine/gui-server.mjs", "tests/run-all.mjs", "tests/non-regression.json", "tools/change-gate.mjs", "adapters/workbuddy/.codebuddy-plugin/plugin.json", "adapters/workbuddy/.codebuddy-plugin/plugin-http.json", "adapters/hermes/SKILL.md", "skills/agent-local-memory-journal/SKILL.md", "archive/snapshots/change-manifest-20261207.json"]) {
  mkdirSync(dirname(join(tmp, rel)), { recursive: true });
  try {
    cpSync(join(W, rel), join(tmp, rel));
  } catch {}
}
try {
  cpSync(join(W, "tests"), join(tmp, "tests"), { recursive: true });
} catch {}
writeFileSync(join(tmp, "package.json"), JSON.stringify({ version: "0.0.0" }), "utf8");
const badRun = spawnSync(process.execPath, [join(tmp, "tools", "change-gate.mjs"), "--package"], { cwd: tmp, encoding: "utf8", timeout: 120000 });
check("版本被篡改时 package 失败", badRun.status !== 0, "exit=" + badRun.status);

console.log(fail ? "CHANGE GATE TEST FAIL(" + fail + ")" : "CHANGE GATE TEST OK");
process.exit(fail ? 1 : 0);
