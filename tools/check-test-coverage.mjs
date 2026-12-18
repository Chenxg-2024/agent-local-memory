// U-12：测试集合三方一致 —— tests/*.mjs = LOCAL ∪ extra ∪ non-regression 登记。
// 用法：node tools/check-test-coverage.mjs
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = readFileSync(join(root, "tests", "run-all.mjs"), "utf8");
const local = [...(src.match(/const LOCAL = \[([\s\S]*?)\];/) || [])[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const extra = [...(src.match(/extra\.push\("([^"]+)"\)/g) || [])].map((s) => (s.match(/"([^"]+)"/) || [])[1]);
const regPath = join(root, "tests", "non-regression.json");
const registered = existsSync(regPath) ? Object.keys(JSON.parse(readFileSync(regPath, "utf8")).files || {}) : [];
const actual = readdirSync(join(root, "tests")).filter((f) => f.endsWith(".mjs") && f !== "run-all.mjs").map((f) => f.replace(/\.mjs$/, ""));

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const known = new Set([...local, ...extra, ...registered.map((f) => f.replace(/\.mjs$/, ""))]);
const unowned = actual.filter((t) => !known.has(t));
const missing = [...local, ...extra, ...registered.map((f) => f.replace(/\.mjs$/, ""))].filter((t) => !actual.includes(t));
check("每个测试都有归属（LOCAL/extra/登记）", unowned.length === 0, unowned.join(",") || "无");
check("LOCAL/extra/登记的文件都存在", missing.length === 0, missing.join(",") || "无");
check("non-regression 每条都有理由", registered.every((f) => String(JSON.parse(readFileSync(regPath, "utf8")).files[f] || "").length >= 4));
console.log("LOCAL=" + local.length + " extra=" + extra.length + " registered=" + registered.length + " actual=" + actual.length);
console.log(fail ? "TEST COVERAGE FAIL(" + fail + ")" : "TEST COVERAGE OK");
process.exit(fail ? 1 : 0);
