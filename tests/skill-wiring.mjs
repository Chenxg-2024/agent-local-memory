// 1.5.6 C3：接线静态回归（防后续改动丢失 hook/plugin/MCP/CLI 接点）。
// 1.6.0-fixed-r4：P1 不自动注入（不查询不显示）；查询传导库内目录/脚本/调用提示；ALM 库内开关/删除接线。
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const hook = read("engine/hook-bridge.mjs");
const mcp = read("engine/mcp-core.mjs");
const plugin = read("local-memory.ts");
const cli = read("engine/cli.mjs");
const gui = read("engine/gui-server.mjs");
const recall = read("engine/skill-recall.mjs");
const registry = read("engine/skill-registry.mjs");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

check("hook 导入 skill-recall（仅 P0 索引）", hook.includes('from "./skill-recall.mjs"') && hook.includes("skillIndexSnapshot") && !hook.includes("recallWithGate"), "");
check("hook P0 索引常驻（闲聊分支）", hook.includes("joinBlocks(ruleBlock, skillIndexText)"), "");
check("hook skill 份额上限", hook.includes("memoryFloor") && hook.includes("skillCap") && hook.includes("skillTextAll"), "");
check("hook 不自动召回/注入 P1 卡片（r4）", !hook.includes("recallWithGate(") && !hook.includes("renderSkillCard") && !hook.includes("auditSkillEvent"), "");
check("MCP 工具定义", mcp.includes('name: "skill_search"') && mcp.includes('name: "skill_get"') && mcp.includes('name: "memory_skill_recall"') && mcp.includes('name: "memory_skill_read"'), "");
check("MCP 分发实现", mcp.includes("skillSearch(") && mcp.includes("skillGet(") && mcp.includes("auditSkillEvent("), "");
check("MCP 查询传导字段 + 关闭错误码", mcp.includes("skillDir") && mcp.includes("scripts") && mcp.includes("callHint") && mcp.includes("SKILL_DISABLED"), "");
check("插件 system 索引", plugin.includes("[agent-memory-skill-index]") && plugin.includes("skillIndexSnapshot(") && plugin.includes('applySystemBlock(event.system, "[agent-memory-skill-index]"'), "");
check("插件不自动召回（r4：P1 不查询不显示）", !plugin.includes("recallWithGate(") && !plugin.includes("renderSkillCard(") && !plugin.includes("auditSkillEvent("), "");
check("CLI recall/index + 开关/删除 + 附件收录", cli.includes("recallSkills(") && cli.includes("writeSkillIndexFiles(") && cli.includes('sub === "recall"') && cli.includes('sub === "index"') && cli.includes('sub === "disable" || sub === "enable"') && cli.includes('sub === "delete"') && cli.includes("copySkillAttachments"), "");
check("GUI 开关/删除/传导接线", gui.includes("libSetSkillEnabled") && gui.includes("libDeleteSkill") && gui.includes("skillAttachments") && gui.includes('action === "disable" || action === "enable"'), "");
check("召回模块 P0 marker + 开关过滤 + 传导", recall.includes("[agent-memory-skill-index]") && recall.includes("INDEX_MAX_LINES") && recall.includes("INDEX_MAX_CHARS") && recall.includes("skill.enabled === false") && recall.includes("skillAttachments(") && recall.includes("callHint"), "");
check("registry 开关/删除/附件", registry.includes("export function setSkillEnabled") && registry.includes("export function deleteSkill") && registry.includes("export function copySkillAttachments"), "");

console.log(pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL WIRING OK(" + pass + ")");