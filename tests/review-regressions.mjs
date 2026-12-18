// B0 评审遗留回归：把 1.5.1/1.5.3 外部评审的“可自动断言”项固定下来。
// 覆盖：版本清单、grill 缺参、Loomy 垫片、GUI 写入闸门、包内 SKIP 约定、v143b 慢盘放行。
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const read = (rel) => readFileSync(join(root, rel), "utf8");

// R-06：install-manifest 必须与 project-meta 同版本
const meta = JSON.parse(read("project-meta.json"));
const man = JSON.parse(read("tools/install-manifest.json"));
check("install-manifest 版本与 project-meta 一致", man.version === meta.version, "manifest=" + man.version + " meta=" + meta.version);

// R-07：grill --validate 缺参必须是用法 + exit 2，不能 TypeError
const grill = spawnSync(process.execPath, [join(root, "engine", "cli.mjs"), "grill", "--validate"], { encoding: "utf8" });
const grillOut = String(grill.stdout || "") + String(grill.stderr || "");
check("grill --validate 缺参 exit=2", grill.status === 2, "status=" + grill.status);
check("grill --validate 缺参打印用法", /用法：memory grill/.test(grillOut) && !/TypeError|Received type boolean/.test(grillOut), grillOut.trim().slice(0, 120));

// R-11：Loomy 根入口必须是转发垫片，不是第二份实现
const loomy = join(root, "adapters", "loomy", "agent-memory-loomy.mjs");
check("Loomy 根入口存在", existsSync(loomy));
if (existsSync(loomy)) {
  const text = readFileSync(loomy, "utf8");
  const size = statSync(loomy).size;
  check("Loomy 根入口是转发垫片", size < 500 && /export\s*\{\s*default\s*\}\s*from\s*"\.\/plugin\//.test(text), "bytes=" + size);
}

// R-12（1.5.8 用户裁定）：GUI 是用户手动编辑，必须绕过 AI 闸门；自动通道仍接入。
const gui = read("engine/gui-server.mjs");
check("GUI 不调用 checkMemoryWrite（用户最高权限）", !/checkMemoryWrite\s*\(/.test(gui));
for (const [name, file] of [
  ["CLI", "engine/cli.mjs"],
  ["MCP", "engine/mcp-core.mjs"],
  ["导入", "engine/importer.mjs"],
]) {
  check(name + " 仍接入 checkMemoryWrite", /checkMemoryWrite\s*\(/.test(read(file)));
}

// B0：包内 SKIP 约定 + 路径统一入口
const runAll = read("tests/run-all.mjs");
check("run-all 支持 SKIP(77)", /code === 77|SKIP_CODE/.test(runAll));
const paths = read("engine/project-paths.mjs");
check("project-paths 提供 isPackaged", /export function isPackaged/.test(paths));

// R-35：快写测试支持 --allow-slow-disk
const v143b = read("tests/v143b.mjs");
check("v143b 支持 --allow-slow-disk", /--allow-slow-disk/.test(v143b));

console.log(fail ? "\nREVIEW REGRESSIONS FAIL " + fail : "\nREVIEW REGRESSIONS OK");
process.exit(fail === 0 ? 0 : 1);
