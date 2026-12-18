// 1.5.6 C3：MCP skill_search / skill_get 回归（真实 dispatcher，不启服务）。
import { mkdtempSync, rmSync, mkdirSync, cpSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerBuiltins, addSkill, approveSkill } from "../engine/skill-registry.mjs";
import { projectIdOf } from "../engine/memory-engine.mjs";
import { createDispatcher, handleMessage } from "../engine/mcp-core.mjs";

const root = mkdtempSync(join(tmpdir(), "am-skillmcp-"));
const data = join(root, "data");
const proj = join(root, "proj");
mkdirSync(proj, { recursive: true });
const builtinRoot = join(root, "builtin");
cpSync(fileURLToPath(new URL("../skills", import.meta.url)), builtinRoot, { recursive: true });
registerBuiltins(data, builtinRoot);

const deploy = addSkill(data, {
  name: "deploy-flow",
  level: "p1",
  scope: "global",
  description: "部署上线与回滚步骤",
  triggers: ["部署", "上线流程"],
  body: "# deploy-flow\n发布步骤\n",
});
approveSkill(data, deploy.id);
const p2 = addSkill(data, {
  name: "trial-skill",
  level: "p2",
  scope: "global",
  description: "候选试验",
  triggers: ["候选试验"],
  body: "# trial\n",
});
approveSkill(data, p2.id, { level: "p2" });

const dispatcher = createDispatcher({ projectDir: proj, dataDir: data });
const parse = (r) => JSON.parse(r.content[0].text);

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

try {
  const listed = await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, dispatcher);
  const names = listed.result.tools.map((t) => t.name);
  check("tools/list 含 skill 工具", names.includes("skill_search") && names.includes("skill_get"), JSON.stringify(names));

  const search = parse(await dispatcher.callTool("skill_search", { query: "部署" }));
  check("skill_search 命中", Array.isArray(search.items) && search.items.some((s) => s.name === "deploy-flow"), JSON.stringify(search.items.map((s) => s.name)));
  check("skill_search 不返回正文", search.items.every((s) => s.text === undefined), "");
  check("skill_search 元数据限长", search.items.every((s) => s.description.length <= 120 && s.whenToUse.length <= 120), "");

  const p2search = parse(await dispatcher.callTool("skill_search", { query: "候选试验", level: "p2" }));
  check("skill_search level 过滤", p2search.items.length >= 1 && p2search.items.every((s) => s.level === 2), JSON.stringify(p2search.items.map((s) => s.name)));

  const got = parse(await dispatcher.callTool("skill_get", { name: "deploy-flow" }));
  check("skill_get 返回正文", got.ok === true && got.text.includes("# deploy-flow"), "");

  const missing = await dispatcher.callTool("skill_get", { name: "no-such-skill" });
  const missingBody = parse(missing);
  check("skill_get 不存在报错", missing.isError === true && missingBody.code === "SKILL_NOT_FOUND", JSON.stringify(missingBody));

  const p2got = await dispatcher.callTool("skill_get", { name: "trial-skill" });
  check("P2 active 可取正文", p2got.isError !== true && parse(p2got).ok === true, "");

  const audit = join(data, "logs", "skill.jsonl");
  check("MCP 审计落盘", existsSync(audit) && readFileSync(audit, "utf8").includes('"event":"search"') && readFileSync(audit, "utf8").includes('"event":"get"'), "");

  const pid = projectIdOf(proj);
  const mine = addSkill(data, {
    name: "local-skill",
    level: "p1",
    scope: "project",
    projectId: pid,
    description: "当前项目",
    triggers: ["当前项目"],
    body: "# mine\n",
  });
  approveSkill(data, mine.id, { level: "p1", projectId: pid });
  const other = addSkill(data, {
    name: "local-skill",
    level: "p1",
    scope: "project",
    projectId: "p_other",
    description: "其他项目",
    triggers: ["其他项目"],
    body: "# other\n",
  });
  approveSkill(data, other.id, { level: "p1", projectId: "p_other" });
  const mineGot = parse(await dispatcher.callTool("skill_get", { name: "local-skill" }));
  check(
    "项目同名取当前项目",
    mineGot.ok === true && mineGot.text.includes("# mine") && !mineGot.text.includes("# other"),
    JSON.stringify({ text: mineGot.text }),
  );
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL MCP OK(" + pass + ")");
