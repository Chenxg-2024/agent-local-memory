// 1.5.6 C3：接线静态回归（防后续改动丢失 hook/plugin/MCP/CLI 接点）。
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const hook = read("engine/hook-bridge.mjs");
const mcp = read("engine/mcp-core.mjs");
const plugin = read("local-memory.ts");
const cli = read("engine/cli.mjs");
const recall = read("engine/skill-recall.mjs");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

check("hook 导入 skill-recall", hook.includes('from "./skill-recall.mjs"') && hook.includes("skillIndexSnapshot") && hook.includes("recallWithGate"), "");
check("hook P0 索引常驻（闲聊分支）", hook.includes("joinBlocks(ruleBlock, skillIndexText)"), "");
check("hook skill 份额上限", hook.includes("memoryFloor") && hook.includes("skillCap") && hook.includes("skillTextAll"), "");
check("hook 摘要卡接入", hook.includes("renderSkillCard") && hook.includes("skillCards"), "");
check("hook 召回审计", hook.includes("auditSkillEvent"), "");
check("MCP 工具定义", mcp.includes('name: "skill_search"') && mcp.includes('name: "skill_get"'), "");
check("MCP 分发实现", mcp.includes("skillSearch(") && mcp.includes("skillGet(") && mcp.includes("auditSkillEvent("), "");
check(
  "插件 system 索引",
  plugin.includes("[agent-memory-skill-index]") && plugin.includes("skillIndexSnapshot(") && plugin.includes("applySystemBlock(event.system, \"[agent-memory-skill-index]\"")
, "");
check("插件按需召回", plugin.includes("recallWithGate(") && plugin.includes("map(renderSkillCard)") && plugin.includes("auditSkillEvent("), "");
check("CLI recall/index", cli.includes("recallSkills(") && cli.includes("writeSkillIndexFiles(") && cli.includes('sub === "recall"') && cli.includes('sub === "index"'), "");
check("召回模块 P0 marker", recall.includes("[agent-memory-skill-index]") && recall.includes("INDEX_MAX_LINES") && recall.includes("INDEX_MAX_CHARS"), "");

console.log(pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL WIRING OK(" + pass + ")");
