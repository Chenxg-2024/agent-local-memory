// 1.4.7 GUI 参数完整性：OPTION_KEYS 必须全部有 PARAM_META，且前端动态渲染
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { OPTION_KEYS, openMemory } from "../engine/memory-engine.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gui = readFileSync(join(root, "engine/gui-server.mjs"), "utf8");
const app = readFileSync(join(root, "gui/app.js"), "utf8");
const cli = readFileSync(join(root, "engine/cli.mjs"), "utf8");
const lm = readFileSync(join(root, "local-memory.ts"), "utf8");

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const block = (gui.match(/const PARAM_META = \{([\s\S]*?)\n\};/) || [])[1] || "";
const metaKeys = [...block.matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]);
const missing = OPTION_KEYS.filter((k) => !metaKeys.includes(k));
const extra = metaKeys.filter((k) => !OPTION_KEYS.includes(k));

check("GUI 参数全部有元数据", missing.length === 0, "missing=" + missing.join(","));
check("GUI 元数据没有孤儿参数", extra.length === 0, "extra=" + extra.join(","));
check("GUI 从 /api/config/meta 动态取 keys", /metaRes\.keys/.test(app) && /keys\.map/.test(app), "");
check("GUI 参数数量一致", OPTION_KEYS.length === metaKeys.length, "OPTION_KEYS=" + OPTION_KEYS.length + " meta=" + metaKeys.length);
check("参数归纳分类：PARAM_GROUPS 定义且所有参数有合法分组", /const PARAM_GROUPS = \[/.test(gui) && /PARAM_META\[k\]\.group = PARAM_GROUP_OF\[k\]/.test(gui) && /const PARAM_GROUP_OF = \{[\s\S]*globalMax: "rules"[\s\S]*autoCapture: "capture"[\s\S]*autoGui: "ops"/.test(gui), "");
check("R0 全局铁律预算为可编辑参数（CLI/GUI 共用 p0BudgetTokens，范围 200–20000）", OPTION_KEYS.includes("p0BudgetTokens") && /p0BudgetTokens: \{ label: "R0 全局铁律预算", type: "number", min: P0_BUDGET_MIN, max: P0_BUDGET_MAX/.test(gui) && /label: "R0 全局铁律预算", key: "p0BudgetTokens", tokens: P0_BUDGET_TOKENS, editable: true/.test(gui) && /p0BudgetTokens: num\(merged\.p0BudgetTokens, DEFAULTS\.p0BudgetTokens, P0_BUDGET_MIN, P0_BUDGET_MAX\)/.test(readFileSync(join(root, "engine/memory-engine.mjs"), "utf8")), "");
check("CLI 与插件参数同样支持 p0BudgetTokens", /p0BudgetTokens/.test(lm) && /p0BudgetTokens: num\(src\.p0BudgetTokens, P0_BUDGET_TOKENS, P0_BUDGET_MIN, P0_BUDGET_MAX\)/.test(lm) && /p0BudgetTokens/.test(lm.match(/const OPTION_KEYS = \[[\s\S]*?\];/) || "" ) && /p0BudgetTokens/.test(cli), "");
check("GUI 参数页有分类筛选/分组渲染与 P0 预算可编辑输入", /qGroup/.test(app) && /groupLabel\(groupOf\(k\)\)/.test(app) && /p0CardConfig/.test(app) && /cfg_p0BudgetTokens/.test(app) && /可编辑/.test(app) && !/固定，不可编辑/.test(app) && /groupedHtml/.test(app), "");
check("参数名称按 v7 分层口径（R0 全局铁律独立字符预算 / R0 全局铁律预算 / 每轮注入字符预算）", /label: "R0 全局铁律独立字符预算"/.test(gui) && /label: "每轮注入字符预算"/.test(gui) && /label: "R0 全局铁律预算"/.test(gui), "");

const td = mkdtempSync(join(tmpdir(), "am-gui-params-"));
try {
  const mem = openMemory({ dataDir: td, projectDir: td, detectRoot: false, pid: "p" });
  const r1 = await mem.config({ apply: { p0BudgetTokens: 3000 } });
  const c1 = await mem.p0Check();
  const r2 = await mem.config({ apply: { p0BudgetTokens: 1 } });
  const r3 = await mem.config({ clear: true });
  check("P0 预算参数可编辑并生效（apply=3000 / clamp 下限 200 / clear 恢复默认 2700 / p0Check 使用生效值）", r1.applied.includes("p0BudgetTokens") && r1.params.p0BudgetTokens === 3000 && c1.p0Budget === 3000 && r2.params.p0BudgetTokens === 200 && r3.params.p0BudgetTokens === 2700, JSON.stringify({ p1: r1.params.p0BudgetTokens, p2: r2.params.p0BudgetTokens, p3: r3.params.p0BudgetTokens, checkBudget: c1.p0Budget }));
} finally {
  try { rmSync(td, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "\nGUI PARAMS OK" : "\nGUI PARAMS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
