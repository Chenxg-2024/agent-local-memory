// 变更门禁（UPGRADE-SPEC 的可执行化）：任何更改/升级/修订/删除前后都必须运行。
// 用法：
//   node tools/change-gate.mjs --quick                 变更前：版本/关键文件/矩阵/集合/文档/备份/变更清单（快）
//   node tools/change-gate.mjs --source                源码仓模式（与 --quick/--full 同口径）
//   node tools/change-gate.mjs --full                  变更后：quick + 全量回归 + harness + 四件套
//   node tools/change-gate.mjs --package               交付包模式：只校验包内完整性，跳过源码仓专属文档/备份
//   node tools/change-gate.mjs --runtime [--home <HomeRoot>] [--runtime <安装目录>]
//                                                      运行时模式：版本/插件/runtime/构建串/自检工具
//   node tools/change-gate.mjs --post-install           兼容旧名，等同 --runtime
//   node tools/change-gate.mjs --record <stage>        把结果写入 archive/gates/gate-<stage>-<ts>.json
// 退出码：0=通过；1=有失败项。安装脚本在失败时必须中止。
import { readFileSync, existsSync, readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { repoRootOf, findDoc, scriptsDirOf } from "../engine/project-paths.mjs";
import { validateSystemNodeMarker } from "../engine/node-resolve.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = repoRootOf(W);
const args = process.argv.slice(2);
const has = (f) => args.includes("--" + f);
const val = (f, d) => {
  const i = args.indexOf("--" + f);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const PACKAGE_MODE = has("package");
const RUNTIME_MODE = has("post-install") || has("runtime");
const SOURCE_MODE = !PACKAGE_MODE && !RUNTIME_MODE;
const stage = has("record")
  ? val("record", "manual")
  : has("full")
    ? "full"
    : RUNTIME_MODE
      ? "runtime"
      : PACKAGE_MODE
        ? "package"
        : has("source")
          ? "source"
          : "quick";
const HOME_DIR = val("home", "");
const RUNTIME_DIR = val("runtime-dir", "");
// 运行时模式：安装后校验的目标是 SharedRuntime，而不是安装包自身；
// 版本/构建串仍以工作副本（W）为基准，确保“包 -> 安装目录”没有漂移。
const BASE = W;
const TARGET = RUNTIME_MODE && RUNTIME_DIR ? RUNTIME_DIR : W;

let fail = 0;
let warnings = 0;
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail, level: "fail" });
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const warn = (name, detail) => {
  warnings++;
  results.push({ name, ok: false, detail, level: "warn" });
  console.log("WARN  " + name + (detail === undefined ? "" : "  :: " + detail));
};
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12);

// 1) 版本六处 + 构建串（基准=工作副本，校验目标=包/运行时）
const meta = JSON.parse(read(join(BASE, "project-meta.json")) || "{}");
const version = String(meta.version || "");
check("project-meta 版本格式", /^\d+\.\d+\.\d+$/.test(version), version);
let targetMeta = meta;
try {
  targetMeta = JSON.parse(read(join(TARGET, "project-meta.json")));
} catch {}
check("校验目标 project-meta 与工作副本一致", String(targetMeta.version || "") === version, String(targetMeta.version || "缺失"));
const verOfJson = (rel) => {
  try {
    return JSON.parse(read(join(TARGET, rel))).version;
  } catch {
    return "";
  }
};
check("package.json 与 project-meta 一致", verOfJson("package.json") === version);
check("WorkBuddy plugin.json 一致", verOfJson("adapters/workbuddy/.codebuddy-plugin/plugin.json") === version);
check("WorkBuddy plugin-http.json 一致", verOfJson("adapters/workbuddy/.codebuddy-plugin/plugin-http.json") === version);
for (const rel of ["adapters/hermes/SKILL.md", "skills/agent-local-memory-journal/SKILL.md"]) {
  const m = read(join(TARGET, rel)).match(/^version:\s*(.+)$/m);
  check(rel + " 版本一致", !!m && m[1].trim() === version, m ? m[1].trim() : "缺失");
}
const build = (read(join(BASE, "local-memory.ts")).match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
check("构建串为 dev 或版本前缀", build === "dev" || build.startsWith(version + "-"), build);
const targetBuild = (read(join(TARGET, "local-memory.ts")).match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
// 源码/包根同源（TARGET===BASE）时构建串仍是 dev；真正 zip/运行时必须已注入。
const sameAsBase = TARGET === BASE;
if (SOURCE_MODE || sameAsBase) {
  check("校验目标构建串 = 工作副本", targetBuild === build, targetBuild || "缺失");
} else {
  check("包/运行时构建串已注入", targetBuild.startsWith(version + "-") && targetBuild !== "dev", targetBuild || "缺失");
}

// 2) 关键文件
for (const rel of ["local-memory.ts", "engine/cli.mjs", "engine/gui-server.mjs", "tests/run-all.mjs"]) {
  check("关键文件存在 " + rel, existsSync(join(TARGET, rel)));
}
for (const rel of ["install.ps1", "install.sh"]) {
  if (RUNTIME_MODE && rel === "install.sh") {
    check("关键文件存在 scripts/" + rel, true, "运行时模式不要求（Windows 安装不需要 .sh）");
    continue;
  }
  const p = join(scriptsDirOf(TARGET), rel);
  const rootCopy = join(TARGET, rel);
  check("关键文件存在 scripts/" + rel, existsSync(p) || existsSync(rootCopy));
}
check(
  "关键文件存在 UPGRADE-SPEC.md",
  SOURCE_MODE ? existsSync(findDoc(BASE, "UPGRADE-SPEC.md")) : true,
  SOURCE_MODE ? "" : "包/运行时模式不要求（规范随源码仓）",
);
if (PACKAGE_MODE || RUNTIME_MODE) {
  check("含包自检 tools/selfcheck-package.mjs", existsSync(join(TARGET, "tools/selfcheck-package.mjs")));
}
if (RUNTIME_MODE) {
  check("安装目录含 tools/change-gate.mjs", existsSync(join(TARGET, "tools/change-gate.mjs")));
  check("安装目录含 REVIEW-" + version + ".md", existsSync(join(TARGET, "REVIEW-" + version + ".md")));
}
const installManifest = JSON.parse(read(join(TARGET, "tools/install-manifest.json")) || "{}");
const manifestName = (s) => String(s).replace(/\{\{version\}\}/g, version);
const manifestFileExists = (name) =>
  existsSync(join(TARGET, name)) ||
  existsSync(join(scriptsDirOf(TARGET), name)) ||
  existsSync(join(ROOT, "docs", name)) ||
  (/^README(\.[A-Za-z0-9_-]+)?\.md$/.test(name) &&
    (existsSync(join(ROOT, "docs", version + "-" + name)) ||
      (name === "README.md" && existsSync(join(ROOT, "docs", version + "-README-中文.md")))));
if (PACKAGE_MODE || RUNTIME_MODE) {
  check("安装清单存在 tools/install-manifest.json", Object.keys(installManifest).length > 0);
  for (const rel of installManifest.dirs || []) {
    check("安装清单目录 " + rel, existsSync(join(TARGET, String(rel))));
  }
  for (const rel of installManifest.files || []) {
    const name = manifestName(rel);
    check("安装清单文件 " + name, manifestFileExists(name));
  }
  for (const rel of installManifest.optionalFiles || []) {
    const name = manifestName(rel);
    check("可选平台文件 " + name, manifestFileExists(name));
  }
  for (const rel of installManifest.runtimeChecks || []) {
    const name = manifestName(rel);
    check("运行时自检项 " + name, manifestFileExists(name));
  }
  if (PACKAGE_MODE) {
    for (const rel of installManifest.packageChecks || []) {
      const name = manifestName(rel);
      check("包内发行项 " + name, manifestFileExists(name));
    }
  }
  if (RUNTIME_MODE) {
    const nodeExe = join(TARGET, "runtime", "win32-x64", "node.exe");
    const markerFile = join(TARGET, "runtime", "system-node.json");
    let marker = null;
    try { marker = JSON.parse(read(join(TARGET, "runtime", "system-node.json")) || "null"); } catch {}
    const markerOk = !!marker && validateSystemNodeMarker(marker).ok;
    check("运行时 Node（包内或系统 Node marker）", existsSync(nodeExe) || markerOk, existsSync(nodeExe) ? "bundled" : markerOk ? "system:" + marker.path : "missing");
  }
  for (const rel of installManifest.cleanup || []) {
    // 只在运行时安装目录要求“已清理”；源码仓/包在测试期间会生成 .test-sandbox，不能误判。
    if (RUNTIME_MODE) {
      if (existsSync(join(TARGET, String(rel)))) warn("测试残留（不阻断） " + rel, "安装器忽略；可手动删除或由 run-all 清理");
      else check("测试残留已清理 " + rel, true);
    }
  }
  if (installManifest.loomyShim) {
    const shim = read(join(TARGET, String(installManifest.loomyShim)));
    check("Loomy 根入口为转发垫片", shim.includes("./plugin/agent-memory-loomy.mjs") && shim.length < 2000, "len=" + shim.length);
  }
}
if (RUNTIME_MODE) {
  for (const rel of installManifest.entrypoints || []) {
    check("安装入口 " + rel, existsSync(join(TARGET, String(rel))));
  }
}

// 3) 测试矩阵 + 集合归属（运行时模式只校验安装完整性，不要求源码仓 BLUEPRINT 矩阵）
const runAll = read(join(W, "tests/run-all.mjs"));
const block = runAll.match(/const LOCAL = \[([\s\S]*?)\];/);
const local = block ? [...block[1].matchAll(/"([a-z0-9.-]+)"/g)].map((m) => m[1]) : [];
const plan = read(findDoc(W, "BLUEPRINT.md"));
const rows = (plan.match(/^\| T\d+ \|/gm) || []).length;
if (!RUNTIME_MODE) {
  const missing = local.filter((n) => !plan.includes("| " + n + " |"));
  check("LOCAL 全部在 BLUEPRINT 矩阵", local.length > 0 && missing.length === 0, missing.join(",") || "none");
  check("BLUEPRINT 行数不少于 LOCAL", rows >= local.length, "rows=" + rows + " local=" + local.length);
  const extra = [...runAll.matchAll(/extra\.push\("([^"]+)"\)/g)].map((m) => m[1]);
  const regPath = join(W, "tests/non-regression.json");
  const registered = existsSync(regPath) ? Object.keys(JSON.parse(read(regPath)).files || {}) : [];
  const actual = readdirSync(join(W, "tests")).filter((f) => f.endsWith(".mjs") && f !== "run-all.mjs").map((f) => f.replace(/\.mjs$/, ""));
  const known = new Set([...local, ...extra, ...registered.map((f) => f.replace(/\.mjs$/, ""))]);
  const unowned = actual.filter((t) => !known.has(t));
  check("每个测试有归属（LOCAL/extra/登记）", unowned.length === 0, unowned.join(",") || "none");
} else {
  check("运行时模式：测试矩阵", true, "跳过（只校验安装完整性）");
}

// 3.5) PowerShell 静态门禁（1.5.14-fixed r2）：未定义变量 + 语法错误（AST）。
// 源码仓/包模式必须跑；运行时模式不要求携带 scripts/，跳过。
if (!RUNTIME_MODE) {
  const psv = spawnSync(process.execPath, [join(W, "tools", "check-ps-vars.mjs")], { cwd: W, encoding: "utf8", timeout: 180000 });
  const psvBad = String(psv.stdout || "")
    .split(/\r?\n/)
    .filter((l) => /FAIL|未定义|语法/.test(l))
    .slice(0, 4)
    .join(" | ");
  check("PowerShell 静态变量/语法检查", psv.status === 0, "exit=" + psv.status + (psv.status === 0 ? "" : psvBad ? " :: " + psvBad : ""));
  // 1.5.14-fixed r3（U-38）：脚本静态规则集（禁 PS5.1 BOM 写入 / Ask-CloseHost 条件 / change-gate 全量参数）。
  const stat = spawnSync(process.execPath, [join(W, "tools", "check-static-rules.mjs")], { cwd: W, encoding: "utf8", timeout: 180000 });
  const statBad = String(stat.stdout || "")
    .split(/\r?\n/)
    .filter((l) => /FAIL/.test(l))
    .slice(0, 4)
    .join(" | ");
  check("脚本静态规则集（U-38）", stat.status === 0, "exit=" + stat.status + (stat.status === 0 ? "" : statBad ? " :: " + statBad : ""));
}

// 4) 文档数字（源码仓严格；包内校验包内 REVIEW；运行时跳过源码仓文档）
const review = read(findDoc(TARGET, "REVIEW-" + version + ".md"));
if (SOURCE_MODE || PACKAGE_MODE) {
  check("REVIEW 存在", review.length > 0, findDoc(TARGET, "REVIEW-" + version + ".md"));
  check("REVIEW 回归计数 = LOCAL", review.includes(local.length + "/" + local.length), "local=" + local.length);
  check("REVIEW 矩阵行数 = 实际", review.includes("tests=" + local.length + " rows=" + rows), "rows=" + rows);
}
try {
  const { runConsistency } = await import("../engine/consistency.mjs");
  const c = runConsistency(W, {
    packageDir: PACKAGE_MODE || RUNTIME_MODE ? TARGET : "",
    runtimeDir: RUNTIME_MODE ? TARGET : "",
    release: has("release"),
  });
  check("文档/运行时/包一致性", c.ok, (c.failed || []).map((x) => x.name + "(" + x.actual + ")").slice(0, 5).join(",") || "PASS");
} catch (err) {
  check("文档/运行时/包一致性", false, "异常：" + String((err && err.message) || err));
}
if (SOURCE_MODE) {
  check("仓库 docs 含 BLUEPRINT", existsSync(findDoc(W, "BLUEPRINT.md")));
  check("仓库 docs 含 REVIEW", existsSync(findDoc(W, "REVIEW-" + version + ".md")));
} else {
  check("非源码仓：BLUEPRINT/REVIEW 根镜像", true, "跳过（包/运行时没有父级源码仓）");
}

// 5) 备份与变更清单（U-01/U-02/U-06；仅源码仓模式）
if (!SOURCE_MODE || !existsSync(join(ROOT, ".git")) || !existsSync(join(ROOT, "history"))) {
  check("非源码仓：备份/变更清单", true, "跳过（无 .git 或 history/；由安装器自身备份流程负责）");
} else {
  const daily = join(homedir(), ".agent-memory", "backups", "daily");
  let backupOk = false;
  try {
    backupOk = existsSync(daily) && readdirSync(daily).some((f) => Date.now() - statSync(join(daily, f)).mtimeMs < 7 * 86400000);
  } catch {}
  check("近 7 天有库备份", backupOk, daily);
  const snapDir = join(ROOT, "history", "archive", "snapshots");
  const snapOk = existsSync(snapDir) && readdirSync(snapDir).some((f) => f.startsWith("change-manifest-"));
  check("变更清单存在", snapOk, snapDir);
}

// 6) 安装后 / 运行时（post-install 兼容旧名）
// 隔离要求：未显式传 --home 时只查运行时自身标记，绝不回落到真实用户目录，
// 否则沙盘/CI 会读到宿主机指针，产生假 PASS 或串扰真实数据。
if (RUNTIME_MODE) {
  const home = HOME_DIR;
  const rt = RUNTIME_DIR || (home ? join(home, ".config", "opencode", "plugins", "agent-local-memory") : W);
  let rtVersion = "";
  try {
    rtVersion = String(JSON.parse(read(join(rt, "project-meta.json"))).version || "");
  } catch {}
  check("安装目录版本 = 工作副本", rtVersion === version, rtVersion || "缺失");
  const rtBuild = (read(join(rt, "local-memory.ts")).match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
  check("安装目录构建串已注入", rtBuild.startsWith(version + "-") && rtBuild !== "dev", rtBuild || "缺失");
  let regVersion = "";
  let regPath = "";
  const candidates = [join(rt, "runtime.json")];
  if (home) {
    candidates.push(join(home, ".config", "agent-local-memory", "runtime.json"), join(home, ".agent-memory", "runtime.json"));
  }
  for (const p of candidates) {
    try {
      const v = String(JSON.parse(read(p)).version || "");
      if (v) {
        regVersion = v;
        regPath = p;
        break;
      }
    } catch {}
  }
  check("runtime.json 版本 = 工作副本", regVersion === version, (regVersion || "缺失") + (regPath ? " @ " + regPath : ""));
  check("安装目录含 journal skill", existsSync(join(rt, "skills", "agent-local-memory-journal", "SKILL.md")));
}

// 7) full：全量回归 + harness + 四件套
if (has("full")) {
  const run = (file, extraArgs = [], timeout = 1800000) => spawnSync(process.execPath, [join(W, "tests", file), ...extraArgs], { cwd: W, encoding: "utf8", timeout });
  // 1.5.14-fixed r2（GLM r2 复核）：全量回归固定并发 4 + 单测 120s 预算，避免高并发/宿主占用时独占测试（如 v143b）偶发超时。
  const full = run("run-all.mjs", ["--no-log", "--concurrency", "4", "--timeout", "120"]);
  check("全量回归", full.status === 0, "exit=" + full.status);
  if (full.status !== 0) {
    const lines = String(full.stdout || "").split(/\r?\n/).filter((l) => /FAIL|TIMEOUT/.test(l));
    if (lines.length) console.log(lines.slice(-10).join("\n"));
  }
  const harness = run("harness.mjs", [], 900000);
  check("harness", harness.status === 0, "exit=" + harness.status);
  for (const s of ["check-plan-tests.mjs", "check-test-coverage.mjs", "check-doc-numbers.mjs", "check-progress.mjs"]) {
    const r = spawnSync(process.execPath, [join(W, "tools", s)], { cwd: W, encoding: "utf8", timeout: 300000 });
    check(s, r.status === 0, "exit=" + r.status);
  }
}

// 8) 证据落盘
// 1.5.11 P3#11：全量门禁必须读取 wal-compare 证据（字段缺失或 missing>0 即失败）。
if (stage === "full") {
  const candidates = [join(ROOT, "output", "wal-compare.json"), join(ROOT, "docs", "wal-compare.json")];
  const file = candidates.find((p) => existsSync(p)) || "";
  check("wal-compare 证据存在", !!file, file || candidates.join(" | "));
  if (file) {
    let wc = null;
    try { wc = JSON.parse(read(file)); } catch {}
    const fields = wc && Array.isArray(wc.fields) ? wc.fields : [];
    const need = ["missingNotInTombstones", "missingSamples", "orphanTombstones", "orphanSamples", "counts"];
    check("wal-compare 字段完整", need.every((f) => fields.includes(f)), JSON.stringify(fields));
    check("wal-compare missingNotInTombstones=0", !!wc && Number(wc.missingNotInTombstones) === 0, wc ? String(wc.missingNotInTombstones) : "missing");
  }
}

const summary = { stage, at: new Date().toISOString(), version, build, fail, warnings, total: results.length, results };
if (has("record")) {
  const dir = join(ROOT, "history", "archive", "gates");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "gate-" + stage + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json");
  writeFileSync(file, JSON.stringify(summary, null, 2), "utf8");
  console.log("GATE_RECORD=" + file);
}
console.log(fail ? "CHANGE GATE FAIL(" + fail + "/" + results.length + ")" : "CHANGE GATE OK(" + results.length + ")" + (warnings ? " WARN(" + warnings + ")" : ""));
process.exit(fail ? 1 : 0);
