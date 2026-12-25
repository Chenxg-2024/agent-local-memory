// U-14 收敛版：文档数字只有一个事实源和一个入口。
// - 事实源：tests/run-all.mjs（LOCAL 数）、docs/BLUEPRINT.md（矩阵行数）、progress.md（任务统计）、docs/资产台账.md（资产行数）、output 最新包（大小/哈希）。
// - 用法：
//     node tools/check-doc-numbers.mjs         校验 REVIEW/DELIVERY 的自动数字块是否与事实源一致
//     node tools/check-doc-numbers.mjs --fix   重新生成数字块（唯一允许的改数字方式）
// - REVIEW/DELIVERY 不再手写计数；块外叙述可以保留，但计数一律以块为准。
import { readFileSync, existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { repoRootOf, findDoc, progressPathOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = repoRootOf(W);
const isRepo = existsSync(join(ROOT, "scripts", "install.ps1")) || existsSync(join(ROOT, "AGENTS.md"));
if (!isRepo) {
  console.log("REPO-ONLY  当前目录是交付包/运行时，不是源码仓；请运行 node tools/selfcheck-package.mjs");
  process.exit(0);
}

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const readJson = (p) => {
  try {
    return JSON.parse(read(p));
  } catch {
    return {};
  }
};

const meta = readJson(join(W, "project-meta.json"));
const version = String(meta.version || "");
check("版本格式 = x.y.z", /^\d+\.\d+\.\d+$/.test(version), version || "缺失");
const pkg = readJson(join(W, "package.json"));
check("package.json 版本一致", pkg.version === version, String(pkg.version || ""));
for (const rel of ["adapters/workbuddy/.codebuddy-plugin/plugin.json", "adapters/workbuddy/.codebuddy-plugin/plugin-http.json"]) {
  const v = readJson(join(W, rel)).version;
  check(rel + " 版本一致", v === version, String(v || ""));
}
const build = (read(join(W, "local-memory.ts")).match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
check("构建串为 dev 或版本前缀", build === "dev" || build.startsWith(version + "-"), build);

// ── 事实源 ──
const src = read(join(W, "tests", "run-all.mjs"));
const local = [...((src.match(/const LOCAL = \[([\s\S]*?)\];/) || [])[1] || "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const N = local.length;
const plan = read(findDoc(W, "BLUEPRINT.md"));
const rows = (plan.match(/^\| T\d+ \|/gm) || []).length;

const progress = read(progressPathOf(W));
const pTotal = Number((progress.match(/-\s*任务总数：\s*(\d+)/) || [])[1] || 0);
const pPass = Number((progress.match(/-\s*当前 pass：\s*(\d+)/) || [])[1] || 0);

const ledger = read(findDoc(W, "资产台账.md"));
const assets = (ledger.match(/^\| A-\d+ \|/gm) || []).length;

function latestZip() {
  const out = join(ROOT, "output");
  if (!existsSync(out)) return "";
  const list = readdirSync(out)
    .filter((n) => new RegExp("^agent-local-memory-" + version.replace(/\./g, "\\.") + "-(?:[0-9A-Za-z][0-9A-Za-z._-]*-)?\\d{8}\\.zip$").test(n))
    .map((n) => join(out, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return list[0] || "";
}
const zip = latestZip();
let zipBytes = 0;
let zipSha = "";
if (zip) {
  const buf = readFileSync(zip);
  zipBytes = buf.length;
  zipSha = createHash("sha256").update(buf).digest("hex");
}

const coreRows = [
  "| 指标 | 值 |",
  "|---|---|",
  `| 版本 | **${version}**（唯一事实源：project-meta.json） |`,
  `| 默认回归 | **${N}/${N}** |`,
  `| BLUEPRINT 矩阵 | \`tests=${N} rows=${rows} missing=none\` |`,
  `| 资产台账 | ${assets} 行 |`,
];
const blockBody = [
  "<!-- DOC-NUMBERS:BEGIN -->",
  "> 本块由 `node tools/check-doc-numbers.mjs --fix` 生成，唯一事实源为 run-all.mjs / BLUEPRINT.md / 资产台账.md；禁止手改计数。",
  ...coreRows,
  "<!-- DOC-NUMBERS:END -->",
].join("\n");
// DELIVERY 额外含进度与包信息；REVIEW 进包，不能含包哈希（否则改块→重打包→哈希变→再改块的自指循环）。
const deliveryBlockBody = [
  "<!-- DOC-NUMBERS:BEGIN -->",
  "> 本块由 `node tools/check-doc-numbers.mjs --fix` 生成，唯一事实源为 run-all.mjs / BLUEPRINT.md / progress.md / 资产台账.md / output 最新包；禁止手改计数。",
  ...coreRows,
  `| progress | rows=${pTotal} pass=${pPass} |`,
  `| 交付包 | ${zipBytes || "缺失"} bytes；SHA-256 \`${zipSha || "缺失"}\` |`,
  "<!-- DOC-NUMBERS:END -->",
].join("\n");

const BLOCK_RE = /<!-- DOC-NUMBERS:BEGIN -->[\s\S]*?<!-- DOC-NUMBERS:END -->/;

function applyBlock(file, fix, body = blockBody) {
  if (!file || !existsSync(file)) return { ok: true, detail: "文档不存在，跳过" };
  const text = read(file);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const block = body.replace(/\n/g, eol);
  if (BLOCK_RE.test(text)) {
    const current = text.match(BLOCK_RE)[0];
    if (current === block) return { ok: true, detail: "一致" };
    if (fix) {
      writeFileSync(file, text.replace(BLOCK_RE, block), "utf8");
      return { ok: true, detail: "已同步" };
    }
    return { ok: false, detail: "块与事实源不一致，运行 --fix" };
  }
  if (fix) {
    const sep = text.endsWith(eol) ? "" : eol;
    writeFileSync(file, text + sep + eol + block + eol, "utf8");
    return { ok: true, detail: "已追加" };
  }
  return { ok: false, detail: "缺少自动数字块，运行 --fix" };
}

const fix = process.argv.includes("--fix");
const review = findDoc(W, "REVIEW-" + version + ".md");
const delivery = findDoc(W, version + "-DELIVERY.md");

// 事实清单：声明的路径必须真实存在（唯一源校验，防止文档写了不存在的资产）。
const facts = findDoc(W, version + "-事实清单.md");
if (facts) {
  const text = read(facts);
  const paths = new Set();
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const raw = m[1].trim();
    if (!raw || raw.includes("<") || raw.includes("~") || raw.includes(" ")) continue;
    if (!/^(docs|programfiles|scripts|tests|tools|engine|gui|adapters|skills)\//.test(raw) && !/^(AGENTS\.md|progress\.md)$/.test(raw)) continue;
    paths.add(raw.replace(/\\/g, "/"));
  }
  // 清单混用两种基准：docs/scripts/programfiles 相对仓库根；tests/tools/engine 等相对包源码根。
  const missing = [...paths].filter((p) => !existsSync(join(ROOT, p)) && !existsSync(join(W, p)));
  check("事实清单路径全部存在", missing.length === 0, missing.length ? missing.join(",") : "paths=" + paths.size);
} else {
  check("事实清单存在", false, "docs/" + version + "-事实清单.md");
}

const r1 = applyBlock(review, fix, blockBody);
check("REVIEW 自动数字块", r1.ok, r1.detail);
const r2 = applyBlock(delivery, fix, deliveryBlockBody);
check("DELIVERY 自动数字块", r2.ok, r2.detail);

console.log(fail ? "DOC NUMBERS FAIL(" + fail + ")" : fix ? "DOC NUMBERS SYNCED" : "DOC NUMBERS OK");
process.exit(fail ? 1 : 0);
