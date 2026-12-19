import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../docs/PLAN.md", import.meta.url)) && !__pubExists(new URL("../PLAN.md", import.meta.url))) {
  console.log("SKIP plan-selfcheck 依赖内部治理文档（PLAN/REVIEW，公开源码仓未分发）");
  process.exit(77);
}
// 1.5.1 PLAN 自洽检查：结构断言 + 验收矩阵脚本存在性。
// 运行：node tests/plan-selfcheck.mjs [--structure-only]
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootOf, isPackaged } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const planCandidates = [
  join(root, "PLAN.md"),
  join(root, "docs", "PLAN.md"),
  join(root, "..", "..", "docs", "PLAN.md"),
];
const planPath = planCandidates.find((p) => existsSync(p)) || planCandidates[0];
const metaPath = join(root, "project-meta.json");
const structureOnly = process.argv.includes("--structure-only");

let pass = 0;
let fail = 0;
const failedNames = [];
function check(name, ok, detail) {
  if (ok) pass++;
  else {
    fail++;
    failedNames.push(name);
  }
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
}

if (!existsSync(planPath)) {
  console.log("FAIL  PLAN.md 不存在: " + planPath);
  process.exit(1);
}

const plan = readFileSync(planPath, "utf8");
const meta = JSON.parse(readFileSync(metaPath, "utf8"));
const metaVersion = String(meta.version || "");

check("PLAN 标题版本 = project-meta", plan.startsWith("# agent-memory " + metaVersion + " "), metaVersion);
check("project-meta 版本格式", /^\d+\.\d+\.\d+$/.test(metaVersion), metaVersion);

for (const n of [1, 2, 3, 4]) {
  check("0A.2." + n + " 四条 P0 存在", plan.includes("#### 0A.2." + n + " "));
}

check(
  "progress 15 列表头存在",
  plan.includes(
    "| 任务描述 | 过关标准 | 计划 | 测试 | 自检 | 验收 | 复核 | 初盘通过标识 | 复盘原因 | 复盘测试 | 复盘验收 | 复盘通过标识 | 证据/备注 | 开始执行时间 | 完成时间 |",
  ),
);
check(
  "台账 12 列表头存在",
  plan.includes(
    "| 序号 | 资产名称 | 资产类型 | 时间（定稿或创建） | 更新时间 | 版本 | 有效性 | 内容说明 | 功能作用 | 关键词命中 | 位置 | 备注 |",
  ),
);

for (let i = 1; i <= 15; i++) {
  check("G" + i + " 存在", plan.includes("| G" + i + " |"));
}

check("0A.3 三件套规格存在", plan.includes("### 0A.3 三件套规格"));
check("0A.5 记忆写入闸门存在", plan.includes("### 0A.5 记忆写入闸门"));
check("0A.6 宿主写前阻断存在", plan.includes("### 0A.6 宿主写前阻断"));
check("0A.7 governance CLI 存在", plan.includes("### 0A.7 governance CLI 与 skill"));
check("0A.8 沙盘存在", plan.includes("### 0A.8 真实沙盘 G1–G15"));
check("34 章定稿检查存在", plan.includes("## 34. " + metaVersion + " 定稿检查与执行入口"));

const start = plan.indexOf("## 0A. " + metaVersion + " 项目治理与交付规格（定稿）");
const part1 = plan.indexOf("# 第一部分");
const end = plan.indexOf("## 34. " + metaVersion + " 定稿检查与执行入口");
const scoped =
  start >= 0 && part1 > start
    ? plan.slice(start, part1) + "\n" + (end >= 0 ? plan.slice(end) : "")
    : plan;
const lazyPatterns = [/见\s*[^\s。；;]+\.md/, /\bTBD\b(?=[:：)）])/, /待补(?=[:：)）])/, /不再赘述/, /略。/];
for (const re of lazyPatterns) {
  const hit = scoped.match(re);
  check(metaVersion + " 章节无省略引用 " + re.source, !hit, hit ? hit[0] : "");
}

const matrixStart = plan.indexOf("### 0A.9 " + metaVersion + " 验收矩阵");
const matrixEnd = plan.indexOf("### 0A.10", matrixStart);
const matrix = matrixStart >= 0 && matrixEnd > matrixStart ? plan.slice(matrixStart, matrixEnd) : "";
const paths = new Set();
for (const m of matrix.matchAll(/`([^`]+)`/g)) {
  const cmd = m[1];
  for (const p of cmd.matchAll(/((?:tests|tools|engine)[\\/][^\s`]+\.(?:mjs|py|ps1))|((?:tests|tools|engine)[\\/][^\s`]+)/g)) {
    const raw = p[1] || p[2];
    if (raw && !raw.includes("<")) paths.add(raw.replace(/\\/g, "/"));
  }
}
check("0A.9 验收矩阵可解析", paths.size > 0, "paths=" + paths.size);

const missing = [];
for (const rel of paths) {
  if (!existsSync(join(root, rel))) missing.push(rel);
}
console.log("MISSING_SCRIPTS=" + (missing.length ? missing.join(",") : "none"));

if (!structureOnly) {
  check("0A.9 脚本全部存在", missing.length === 0, missing.join(","));
}

// 1.5.2：PLAN 历史/当前隔离的结构断言
const chapterNums = [...plan.matchAll(/^##\s+(\d+)\./gm)].map((m) => Number(m[1]));
check("章节编号唯一", new Set(chapterNums).size === chapterNums.length, chapterNums.join(","));
const sorted = [...chapterNums].sort((a, b) => a - b);
const contiguous = sorted.every((n, i) => n === i);
check("章节编号从 0 连续", contiguous, sorted.join(","));

const subHeaders = [...plan.matchAll(/^##\s+(\d+\.\d+)\s+/gm)].map((m) => m[1]);
check("子节必须用 ### 而非 ##", subHeaders.length === 0, subHeaders.slice(0, 8).join(","));

const histHits = plan
  .split(/\r?\n/)
  .filter((l) => /1\.4\.7|1\.4\.8|1\.5\.0|1\.5\.1(?!\d)/.test(l))
  .filter((l) => !/1\.4\.8-ACCEPTANCE\.md|fix-1\.4\.8|history\/|历史演进|历史版本|历史验收|历史专项|历史默认/.test(l));
check("当前 PLAN 无历史版本号", histHits.length === 0, histHits.slice(0, 3).join(" | "));

const hRows = [...plan.matchAll(/^\|\s*H\d+\s*\|/gm)];
check("当前 PLAN 无 H 矩阵", hRows.length === 0, "H=" + hRows.length);
const t01 = [...plan.matchAll(/^\|\s*T01\s*\|/gm)];
check("当前 PLAN 只有一套 T 矩阵", t01.length === 1, "T01=" + t01.length);

const mixed = plan.match(/历史章节|只作历史对照|旧章节/);
check("当前 PLAN 无历史混装声明", !mixed, mixed ? mixed[0] : "");

for (const need of ["### 0A.13", "## E4.", "## 35.", "## 36."]) {
  check("关键章节存在 " + need, plan.includes(need));
}

const e4Start = plan.indexOf("## E4.");
const e4End = plan.indexOf("## E5.", e4Start);
const e4 = e4Start >= 0 && e4End > e4Start ? plan.slice(e4Start, e4End) : "";
const e4Paths = new Set();
for (const m of e4.matchAll(/`((?:tools|engine|tests|scripts)\/[^`\s]+\.(?:mjs|ps1|sh|py))`/g)) e4Paths.add(m[1]);
const repoRootForE4 = repoRootOf(root);
const packaged = isPackaged(root);
const e4Missing = [...e4Paths].filter((p) => {
  if (existsSync(join(root, p))) return false;
  if (existsSync(join(repoRootForE4, p))) return false;
  if (packaged) {
    const base = basename(p);
    if (existsSync(join(root, base))) return false;
  }
  return true;
});
check("E4 契约脚本路径存在", e4Missing.length === 0, e4Missing.join(",") || "paths=" + e4Paths.size);

// 1.5.3：0A.14–0A.18 条款与 T108–T137
for (const need of ["### 0A.14", "### 0A.15", "### 0A.16", "### 0A.17", "### 0A.18"]) {
  check("1.5.3 条款存在 " + need, plan.includes(need));
}
const g14 = plan.slice(plan.indexOf("### 0A.14"), plan.indexOf("### 0A.15"));
for (const p of ["P0", "P1", "P2", "P3", "P4", "P5", "P6"]) {
  check("0A.14 含 " + p + " 级", new RegExp("\\|\\s*" + p + "\\s*\\|").test(g14));
}
check("0A.14 无 P7/P8/P9 新层", !/\|\s*P[789]\s*\|/.test(g14));
const g15 = plan.slice(plan.indexOf("### 0A.15"), plan.indexOf("### 0A.16"));
for (const k of ["P5→P4", "autoDistill", "runId", "undo", "locks"]) {
  check("0A.15 含 " + k, g15.includes(k));
}
const g16 = plan.slice(plan.indexOf("### 0A.16"), plan.indexOf("### 0A.17"));
for (const k of ["modelSwitch", "modelSwitchCold", "缓存命中率"]) {
  check("0A.16 含 " + k, g16.includes(k));
}
const g17 = plan.slice(plan.indexOf("### 0A.17"), plan.indexOf("### 0A.18"));
for (const k of ["grillAuto", "七要素", "拍板 ≤5"]) {
  check("0A.17 含 " + k, g17.includes(k));
}
const g18 = plan.slice(plan.indexOf("### 0A.18"), plan.indexOf("---", plan.indexOf("### 0A.18")));
for (const k of ["check-command-matrix", "check-install-matrix", "old-files", "cross-machine", "baseline"]) {
  check("0A.18 含 " + k, g18.includes(k));
}
const tRows = new Set([...plan.matchAll(/^\|\s*(T\d+)\s*\|/gm)].map((m) => m[1]));
for (let i = 108; i <= 137; i++) {
  const id = "T" + i;
  check("T 矩阵含 " + id, tRows.has(id));
}
check("T 矩阵无重复 T108–T137", (() => {
  const ids = [...plan.matchAll(/^\|\s*(T1[0-3]\d)\s*\|/gm)].map((m) => m[1]).filter((id) => {
    const n = Number(id.slice(1));
    return n >= 108 && n <= 137;
  });
  return ids.length === 30 && new Set(ids).size === 30;
})());

console.log("RESULT " + pass + "/" + (pass + fail) + (fail ? " FAIL" : " OK"));
if (fail) process.exit(1);
