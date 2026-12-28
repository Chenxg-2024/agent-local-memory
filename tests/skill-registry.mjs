// 1.5.6 C1：Skill 库 registry（builtin/审批/CRUD/版本/退役/锁/损坏重建/隔离）。
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync, cpSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanSkillTokens } from "../tools/scan-skill-tokens.mjs";
import {
  registerBuiltins,
  listSkills,
  getSkill,
  addSkill,
  approveSkill,
  updateSkill,
  moveSkill,
  retireSkill,
  markUsed,
  rebuildRegistry,
  skillPaths,
  skillRegistryStats,
} from "../engine/skill-registry.mjs";

const root = mkdtempSync(join(tmpdir(), "am-skillreg-"));
const data = join(root, "data");
const builtinSource = fileURLToPath(new URL("../skills", import.meta.url));
const builtinRoot = join(root, "builtin");
cpSync(builtinSource, builtinRoot, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const throws = (fn, match) => {
  try {
    fn();
    return false;
  } catch (err) {
    return !match || String(err && err.message || err).includes(match);
  }
};

try {
  const reg = registerBuiltins(data, builtinRoot);
  check("注册 9 个 builtin", reg.added.length === 9 && reg.total === 9, JSON.stringify(reg));
  check("decision 技能描述解析正常（非 >）", String(getSkill(data, "decision-briefing-seven-elements").description || "").includes("需要用户拍板"), String(getSkill(data, "decision-briefing-seven-elements").description || "").slice(0, 60));
  const list0 = listSkills(data);
  check("库只含 builtin", list0.length === 9 && list0.every((s) => s.source === "builtin"), JSON.stringify(list0.map((s) => s.name)));
  const retiredSkill = ["local", "memory"].join("-");
  check("默认预装 9 Skill = 6 P0 + 3 P1（新增 3 P1）", list0.filter((s) => s.level === 0).length === 6 && ["mermaid-flowchart-standard", "project-blueprint", "start-work-constraint"].every((n) => list0.some((s) => s.name === n && s.level === 1)) && !list0.some((s) => s.name === retiredSkill), JSON.stringify(list0.map((s) => [s.name, s.level])));
  check("grill-me 已收录", list0.some((s) => s.name === "grill-me" && s.level === 0), "");
  check("glm-five-whys-three-checks 已收录 P0 且触发词仅完整短语", list0.some((s) => s.name === "glm-five-whys-three-checks" && s.level === 0 && ["GLM 五问三查", "五问三查"].every((t) => (s.triggers || []).includes(t)) && !["GLM 评审", "5 个 Why", "5个Why", "三查"].some((t) => (s.triggers || []).includes(t))), JSON.stringify(list0.find((s) => s.name === "glm-five-whys-three-checks") ? list0.find((s) => s.name === "glm-five-whys-three-checks").triggers : null));
  check("project-file-governance 已收录", list0.some((s) => s.name === "project-file-governance" && s.level === 0), "");
  check("journal 为 P0", list0.find((s) => s.name === "agent-local-memory-journal").level === 0, "");
  const got = getSkill(data, "agent-local-memory-journal");
  check("getSkill 正文/hash", !!got && got.text.length > 100 && got.bodyShaOk === true, got ? String(got.text.length) : "");

  const base = { name: "demo-user", level: "p1", scope: "global", description: "demo", triggers: ["demo"], body: "# demo\n" };
  const item = addSkill(data, base);
  check("新增默认 candidate", item.status === "candidate" && item.level === 1, JSON.stringify(item.status));
  check("未批准不进 active 列表", !listSkills(data).some((s) => s.name === "demo-user"), "");
  const approved = approveSkill(data, "demo-user");
  check("批准转 active", approved.status === "active" && approved.approvedBy === "user", JSON.stringify(approved.status));
  check("重复同名拒绝", throws(() => addSkill(data, base), "已存在"), "");
  check("P0 项目级拒绝", throws(() => addSkill(data, { ...base, name: "p0-proj", level: "p0", scope: "project", projectId: "p_x" }), "P0"), "");
  check("缺 triggers 拒绝", throws(() => addSkill(data, { ...base, name: "no-tr", triggers: [] }), "triggers"), "");
  check("projectId 穿越拒绝", throws(() => addSkill(data, { ...base, name: "evil", scope: "project", projectId: "../../evil" }), "projectId"), "");
  check("密钥正文拒绝", throws(() => addSkill(data, { ...base, name: "secret-skill", body: "# x\n" + ["api", "key"].join("_") + "=abc\n" }), "密钥"), "");

  // 1.5.7 安全矩阵：真实凭证形态必须命中；普通术语必须放行。
  const secretCases = [
    ["api_key=abc123", "api_key"],
    ["apiKey: \"abc123\"", "apiKey-json"],
    ["tok" + "en: abc123", "token-colon"],
    ["pass" + "word=abc123", "password"],
    ["AKIA" + "ABCDEFGHIJKLMNOP", "AKIA"],
    ["sk-" + "a".repeat(24), "sk-prefix"],
    ["ghp_" + "b".repeat(24), "ghp-prefix"],
    ["Bearer " + "c".repeat(24), "Bearer"],
    ["-----BEGIN RSA " + "PRIVATE KEY-----", "BEGIN"],
  ];
  for (const [sample, label] of secretCases) {
    check(
      "密钥形态拒绝：" + label,
      throws(() => addSkill(data, { ...base, name: "sec-" + Math.random().toString(36).slice(2, 8), body: "# x\n" + sample + "\n" }), "密钥"),
      "",
    );
  }
  const wordOnly = addSkill(data, { ...base, name: "word-token", body: "# x\ntoken 预算与 secret 词只是术语，不是凭证\n" });
  check("普通 token/secret 术语放行", wordOnly.status === "candidate", wordOnly.status);

  const p0 = addSkill(data, { ...base, name: "p0-global", level: "p0", triggers: ["p0a", "p0b", "p0c"] });
  check("P0 先 candidate", p0.status === "candidate", "");
  const p0a = approveSkill(data, "p0-global", { level: "p0", evidence: ["proj-1", "proj-2", "proj-3"] });
  check("P0 批准 active", p0a.status === "active" && p0a.level === 0, "");

  // 1.5.7 P2-2：P0 行数/体积限制必须在库层强制，不能只靠 GUI。
  const longBody = "# p0\n" + Array.from({ length: 200 }, (_, i) => "rule " + i).join("\n") + "\n";
  addSkill(data, { ...base, name: "p0-long", level: "p0", triggers: ["a1x", "b1x", "c1x"], body: longBody });
  check(
    "P0 超 200 行库层拒绝",
    throws(() => approveSkill(data, "p0-long", { level: "p0", evidence: ["e1x", "e2x", "e3x"] }), "200 行"),
    "",
  );
  const bigBody = "# p0\n" + "x".repeat(21 * 1024);
  addSkill(data, { ...base, name: "p0-big", level: "p0", triggers: ["a2x", "b2x", "c2x"], body: bigBody });
  check(
    "P0 超 20KB 库层拒绝",
    throws(() => approveSkill(data, "p0-big", { level: "p0", evidence: ["e1x", "e2x", "e3x"] }), "20KB"),
    "",
  );
  const pending = addSkill(data, { ...base, name: "pending-global", whenToUse: "pending-use", relatedMemory: ["mem:p1"] });
  check("未批准候选保持 candidate", pending.status === "candidate", "");

  const proj = addSkill(data, { name: "proj-flow", level: "p2", scope: "project", projectId: "p_demo", description: "p", triggers: ["flow"], body: "# flow\n" });
  check("项目级候选落 candidates", proj.status === "candidate" && proj.bodyPath.startsWith("candidates/") && proj.scope === "project", JSON.stringify(proj.bodyPath));
  check("scope 过滤", listSkills(data, { scope: "project", projectId: "p_demo", includeCandidates: true }).length === 1, "");

  const c1 = addSkill(data, { ...base, name: "a/b", body: "# slash\n", whenToUse: "slash-use", relatedMemory: ["mem:x"] });
  const c2 = addSkill(data, { ...base, name: "a?b", body: "# question\n" });
  check("id 碰撞不覆盖", c1.id !== c2.id && getSkill(data, "a/b").text.includes("slash") && getSkill(data, "a?b").text.includes("question"), c1.id + " / " + c2.id);

  const d1 = addSkill(data, { ...base, name: "deploy", scope: "project", projectId: "p_one", level: "p1", body: "# one\n" });
  const d2 = addSkill(data, { ...base, name: "deploy", scope: "project", projectId: "p_two", level: "p1", body: "# two\n" });
  approveSkill(data, "deploy", { projectId: "p_one" });
  approveSkill(data, "deploy", { projectId: "p_two" });
  updateSkill(data, "deploy", { body: "# one-v2\n" }, { projectId: "p_one" });
  check("跨项目同名隔离", getSkill(data, "deploy", { projectId: "p_one" }).text.includes("one-v2") && getSkill(data, "deploy", { projectId: "p_two" }).text.includes("# two"), "");
  check("无 projectId 不命中项目 skill", getSkill(data, "deploy") === null, "");
  check("带 projectId 命中项目 skill", getSkill(data, "deploy", { projectId: "p_one" }) !== null, "");
  addSkill(data, { ...base, name: "deploy", scope: "global", level: "p1", body: "# global\n" });
  approveSkill(data, "deploy");
  check("global/project 同名写歧义", throws(() => updateSkill(data, "deploy", { body: "# x\n" }, { projectId: "p_one" }), "歧义"), "");
  updateSkill(data, "deploy", { body: "# global-v2\n" });
  check(
    "global 更新不影响项目",
    getSkill(data, "deploy").text.includes("global-v2") && getSkill(data, "deploy", { projectId: "p_one" }).text.includes("one-v2"),
    "",
  );

  const up = updateSkill(data, "demo-user", { body: "# demo v2\n" });
  check("更新版本 +1", up.version === 2, String(up.version));
  check("旧版本归档", existsSync(join(skillPaths(data).archive, up.id, "v1", "SKILL.md")), "");

  // 1.5.7：作用域移动（global ↔ project）与 P0/builtin 限制
  const moved = moveSkill(data, "demo-user", { scope: "project", projectId: "p_demo" });
  check(
    "global→project 移动",
    moved.scope === "project" && moved.projectId === "p_demo" && existsSync(join(skillPaths(data).root, moved.bodyPath)),
    JSON.stringify(moved.bodyPath),
  );
  check("移动后按作用域可见", getSkill(data, "demo-user") === null && getSkill(data, "demo-user", { projectId: "p_demo" }) !== null, "");
  const movedBack = moveSkill(data, "demo-user", { scope: "global", fromProjectId: "p_demo" });
  check("project→global 移回", movedBack.scope === "global" && String(movedBack.bodyPath).startsWith("global/"), JSON.stringify(movedBack.bodyPath));
  check("builtin 不可移动", throws(() => moveSkill(data, "grill-me", { scope: "project", projectId: "p_demo" }), "builtin"), "");
  check("P0 不可移动项目", throws(() => moveSkill(data, "p0-global", { scope: "project", projectId: "p_demo" }), "P0"), "");
  check("移动项目需 projectId", throws(() => moveSkill(data, "demo-user", { scope: "project" }), "projectId"), "");
  const retired = retireSkill(data, "demo-user");
  check("退役状态", retired.status === "retired" && getSkill(data, "demo-user") === null, "");
  check("退役默认不可见", !listSkills(data).some((s) => s.name === "demo-user"), "");
  check("includeRetired 可见", getSkill(data, "demo-user", { includeRetired: true }).status === "retired", "");

  markUsed(data, "project-blueprint");
  check("markUsed 计数", getSkill(data, "project-blueprint").useCount === 1, "");

  writeFileSync(join(builtinRoot, "agent-local-memory-journal", "SKILL.md"), readFileSync(join(builtinRoot, "agent-local-memory-journal", "SKILL.md"), "utf8") + "\nUPDATED-BUILTIN\n");
  const reg2 = registerBuiltins(data, builtinRoot);
  check("builtin 二次注册不重复", reg2.added.length === 0, JSON.stringify(reg2));
  check("builtin 正文更新", getSkill(data, "agent-local-memory-journal").text.includes("UPDATED-BUILTIN"), "");
  retireSkill(data, "start-work-constraint");
  registerBuiltins(data, builtinRoot);
  check("builtin 退役不复活", getSkill(data, "start-work-constraint", { includeRetired: true }).status === "retired", "");

  mkdirSync(skillPaths(data).root, { recursive: true });
  writeFileSync(skillPaths(data).lock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  check("锁占用拒绝", throws(() => addSkill(data, { ...base, name: "locked-skill" }), "busy"), "");
  rmSync(skillPaths(data).lock, { force: true });

  const corrupt = skillPaths(data).registry + ".corrupt-check";
  check("正常 rebuild 拒绝", throws(() => rebuildRegistry(data), "正常"), "");
  writeFileSync(skillPaths(data).registry, "{bad json");
  check("损坏 registry 不抛", listSkills(data).length === 0, "");
  check("损坏时写入拒绝", throws(() => addSkill(data, { ...base, name: "after-corrupt" }), "损坏"), "");
  const corruptFiles = readdirSync(skillPaths(data).root).filter((n) => n.includes("registry.json.corrupt-"));
  check("损坏文件已备份", corruptFiles.length > 0, JSON.stringify(corruptFiles));
  check("损坏时 register 拒绝", throws(() => registerBuiltins(data, builtinRoot), "损坏"), "");
  const reb = rebuildRegistry(data);
  check("rebuild 扫描孤儿正文", reb.total >= 5, JSON.stringify(reb));
  check("rebuild 未批准候选保持", getSkill(data, "pending-global").status === "candidate", JSON.stringify(getSkill(data, "pending-global")));
  check("rebuild 已批准保持", getSkill(data, "p0-global").status === "active" && getSkill(data, "p0-global").level === 0, JSON.stringify(getSkill(data, "p0-global")));
  const slash = getSkill(data, "a/b");
  check("rebuild 保留 name/meta", !!slash && slash.whenToUse === "slash-use" && slash.relatedMemory.includes("mem:x"), JSON.stringify(slash ? { name: slash.name, whenToUse: slash.whenToUse } : null));
  const reg3 = registerBuiltins(data, builtinRoot);
  check("重建后 builtin 可用", reg3.total >= 3, JSON.stringify(reg3));
  const stats = skillRegistryStats(data);
  check("统计字段", stats.total >= 3 && stats.byStatus.active >= 3, JSON.stringify(stats));
  const scan = scanSkillTokens();
  check("T101 扫描：active skill 残留=0、旧目录缺失、journal 在、核心入口在", scan.ok === true && scan.checks.activeResidueZero && scan.checks.retiredSkillDirAbsent && scan.checks.journalSkillPresent && scan.checks.corePluginEntryPresent, JSON.stringify({ counts: scan.counts, checks: scan.checks }));
  check("T101 正反例：skills 含 journal 不含旧记忆 Skill", scan.presentSkills.includes("agent-local-memory-journal") && !scan.presentSkills.includes(["local", "memory"].join("-")), JSON.stringify(scan.presentSkills));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL REGISTRY OK(" + pass + ")");
