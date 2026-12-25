// 可重放打包：按排除清单复制到 staging，再用系统 tar 打成 zip，输出大小与 SHA-256。
// 用法：node tools/repack.mjs
// 排除：.git/.github/.test-sandbox/docs/logs/archive 与运行时生成物（runtime.json 等）。
// 说明：archive 是代理分支归档，按决策 D1 不进主包；node_modules 必须保留（embedding 运行时依赖）。
import { existsSync, mkdirSync, readdirSync, copyFileSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { repoRootOf } from "../engine/project-paths.mjs";
import { runConsistency } from "../engine/consistency.mjs";
import { runPostPackClean } from "./post-pack-clean.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = repoRootOf(ROOT);
const META = JSON.parse(readFileSync(join(ROOT, "project-meta.json"), "utf8"));
const VERSION = String(META.version);
const RELEASE_LABEL = String(META.releaseLabel || VERSION);
// 1.5.9：打包前 fail-closed 一致性门禁（版本/文档/声明/历史）
const gate = runConsistency(ROOT, {});
if (!gate.ok) {
  console.error("CONSISTENCY FAIL；拒绝打包：");
  for (const x of gate.failed || []) console.error("  " + x.name + "：期望 " + x.expected + "，实际 " + x.actual);
  process.exit(1);
}
// staging 用系统临时目录，不能写死作者机器路径；换机/CI 才能复现打包。
const STAGE = join(tmpdir(), "alm-stage-" + VERSION);
// 输出带构建日期，避免覆盖已交付的原版本包（如 agent-local-memory-1.4.8.zip）。
// 1.5.2：日期直接取打包当天，不再从源码构建串解析（源码只写 dev）。
const now = new Date();
const TAG = String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
const OUT_DIR = join(REPO, "output");
mkdirSync(OUT_DIR, { recursive: true });
const OUT = join(OUT_DIR, "agent-local-memory-" + RELEASE_LABEL + "-" + TAG + ".zip");

const EXCLUDE_DIRS = new Set([".git", ".github", ".test-sandbox", "docs", "logs", "archive", "output", "history", "trash"]);
const EXCLUDE_FILES = new Set(["agent-memory.log", "runtime.json", "system-node.json", "node-run.cmd"]);

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dst, e.name);
    if (e.isDirectory()) {
      if (EXCLUDE_DIRS.has(e.name)) continue;
      copyTree(s, d);
    } else {
      if (EXCLUDE_FILES.has(e.name)) continue;
      copyFileSync(s, d);
    }
  }
}
let files = 0;
const count = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) count(join(d, e.name));
    else files++;
  }
};

if (existsSync(STAGE)) rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
copyTree(ROOT, STAGE);
// 1.5.2：构建串由版本+日期注入，源码只写 dev；升级只改 project-meta。
const stageEntry = join(STAGE, "local-memory.ts");
if (existsSync(stageEntry)) {
  const injected = readFileSync(stageEntry, "utf8").replace(
    /PLUGIN_BUILD\s*=\s*"dev"/,
    'PLUGIN_BUILD = "' + VERSION + "-shard-" + TAG + '"',
  );
  writeFileSync(stageEntry, injected, "utf8");
}
// 1.5.0：包内需要治理文档与安装/启动脚本（源码仓在 docs/、scripts/）。
const docs = join(REPO, "docs");
if (existsSync(docs)) {
  for (const name of ["BLUEPRINT.md", "README.md", "CHANGELOG.md", "REVIEW-" + VERSION + ".md", "VERSIONING.md", "1.4.8-ACCEPTANCE.md", "UPGRADE-SPEC.md", "consistency.json", "CONTRIBUTING.md", "SECURITY.md"]) {
    const src = join(docs, name);
    if (existsSync(src)) copyFileSync(src, join(STAGE, name));
  }
  const docsSub = join(STAGE, "docs");
  mkdirSync(docsSub, { recursive: true });
  const archSrc = join(docs, "ARCHITECTURE.md");
  if (existsSync(archSrc)) copyFileSync(archSrc, join(docsSub, "ARCHITECTURE.md"));
  // A19/1.5.14：内部交付包收录 alm-mcp-v1 v1.5 规范/版本取代说明/schema/spec-compliance（不含内部评审与签字记录原文）。
  for (const [srcName, dstName] of [
    ["1.5.14-alm-mcp-v1-规范-v1.5.md", "alm-mcp-v1-v1.5.md"],
    ["1.5.14-alm-mcp-v1-v1.5-版本取代说明.md", "alm-mcp-v1-v1.5-版本取代说明.md"],
    ["1.5.14-alm-mcp-v1-manifest-schema-v1.5.json", "alm-mcp-v1-manifest-schema-v1.5.json"],
    ["1.5.14-alm-mcp-v1-v1.5-spec-compliance.md", "alm-mcp-v1-v1.5-spec-compliance.md"],
    ["1.5.14-alm-mcp-v1-v1.5.1-勘误.md", "alm-mcp-v1-v1.5.1-勘误.md"],
    ["1.5.14-alm-mcp-v1-v1.5.2-勘误草案.md", "alm-mcp-v1-v1.5.2-勘误草案.md"],
    ["1.5.14-alm-mcp-v1-v2.0-规范修订草案.md", "alm-mcp-v1-v2.0-规范修订草案.md"],
    ["1.5.13-alm-mcp-v1-规范-v1.4.md", "alm-mcp-v1-v1.4.md"],
    ["1.5.13-alm-mcp-v1-v1.4-版本取代说明.md", "alm-mcp-v1-v1.4-版本取代说明.md"],
    ["1.5.13-alm-mcp-v1-manifest-schema-v1.4.json", "alm-mcp-v1-manifest-schema-v1.4.json"],
    ["1.5.13-alm-mcp-v1-v1.4-spec-compliance.md", "alm-mcp-v1-v1.4-spec-compliance.md"],
  ]) {
    const src = join(docs, srcName);
    if (existsSync(src)) copyFileSync(src, join(docsSub, dstName));
  }
  const consistencySrc = join(docs, "consistency.json");
  console.log("CONSISTENCY_MANIFEST=" + consistencySrc + " exists=" + existsSync(consistencySrc));
  // 1.5.12：包根 README 使用对外的中英终稿（中文主文档 + 英文副文档），避免交付包继续带旧版内部 README。
  const readmeZh = join(docs, VERSION + "-README-中文.md");
  if (existsSync(readmeZh)) copyFileSync(readmeZh, join(STAGE, "README.md"));
  const readmeEn = join(docs, VERSION + "-README.en.md");
  if (existsSync(readmeEn)) copyFileSync(readmeEn, join(STAGE, "README.en.md"));
}
const scripts = join(REPO, "scripts");
if (existsSync(scripts)) {
  // 包根已有 package-local 启动器（memory.cmd/start-mcp-http.cmd）；scripts/ 下是开发入口，
  // 不能覆盖包根，否则 ZIP 内入口会检查 ../programfiles 的开发路径（1.5.10 复核 P3-8）。
  const keepRootEntries = new Set(["memory.cmd", "start-mcp-http.cmd"]);
  for (const name of ["install.ps1", "install.sh", "install.cmd", "uninstall.ps1", "linux-setup.sh", "memory.cmd", "memory.sh", "start-gui.cmd", "start-gui.sh", "start-mcp-http.cmd"]) {
    const dest = join(STAGE, name);
    if (keepRootEntries.has(name) && existsSync(dest)) continue;
    const src = join(scripts, name);
    if (existsSync(src)) copyFileSync(src, dest);
  }
}
count(STAGE);
if (existsSync(OUT)) rmSync(OUT, { force: true });

const TAR = "C:/Windows/System32/tar.exe";
const bin = existsSync(TAR) ? TAR : "tar";
const r = spawnSync(bin, ["-a", "-c", "-f", OUT, "-C", STAGE, "."], { encoding: "utf8" });
if (r.status !== 0) {
  console.error("tar failed: " + (r.stderr || r.stdout));
  process.exit(1);
}
const bytes = statSync(OUT).size;
const sha = createHash("sha256").update(readFileSync(OUT)).digest("hex");
console.log("VERSION=" + VERSION);
console.log("FILES=" + files);
console.log("ZIP=" + OUT);
console.log("BYTES=" + bytes);
console.log("SHA256=" + sha);
// 1.5.11：ZIP 成功后精确清理 stage 与 .test-sandbox；失败保留 stage 便于排查。
const clean = runPostPackClean({ version: VERSION, sourceRoot: ROOT, apply: true });
console.log("POST_PACK_CLEAN=" + JSON.stringify({ dryRun: clean.dryRun, items: clean.items, skipped: clean.skipped, bytes: clean.bytes }));
if (clean.skipped && clean.skipped.length) console.log("POST_PACK_CLEAN_SKIPPED=" + JSON.stringify(clean.skipped));
