// 1.5.6 C3：Skill 召回回归（打分/阈值/去噪/Top2/分域/gate/P0 索引/查询/截断）。
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerBuiltins, addSkill, approveSkill, getSkill, skillPaths, setSkillEnabled, deleteSkill } from "../engine/skill-registry.mjs";
import {
  normalize,
  tokensOf,
  scoreSkill,
  recallSkills,
  recallWithGate,
  renderSkillCard,
  buildSkillIndex,
  skillIndexSnapshot,
  skillSearch,
  skillGet,
  auditSkillEvent,
  writeSkillIndexFiles,
} from "../engine/skill-recall.mjs";

const root = mkdtempSync(join(tmpdir(), "am-skillrecall-"));
const data = join(root, "data");
const builtinRoot = join(root, "builtin");
cpSync(fileURLToPath(new URL("../skills", import.meta.url)), builtinRoot, { recursive: true });
registerBuiltins(data, builtinRoot);

const mk = (name, extra = {}) => {
  const item = addSkill(data, {
    name,
    level: "p1",
    scope: "global",
    description: name + " 说明",
    triggers: [name],
    body: "# " + name + "\n",
    ...extra,
  });
  if (extra.level === "p0" || extra.level === "p2") return item;
  approveSkill(data, item.id, {
    level: "p1",
    projectId: item.scope === "project" ? item.projectId : undefined,
  });
  return item;
};

mk("deploy-flow", {
  description: "部署上线与回滚步骤，发布检查",
  triggers: ["部署", "上线流程"],
  whenToUse: "需要发布或回滚时使用",
});
const proj = mk("proj-a-flow", {
  scope: "project",
  projectId: "p_a",
  description: "项目 A 专属发布流程",
  triggers: ["项目专属召回"],
});
const p2 = mk("p2-skill", {
  level: "p2",
  description: "候选试验流程",
  triggers: ["候选试验"],
});
approveSkill(data, p2.id, { level: "p2" });
const longBody = "# long\n" + Array.from({ length: 249 }, (_, i) => "line " + i).join("\n") + "\n";
mk("long-skill", { description: "长正文", triggers: ["长正文"], body: longBody });
mk("p0-sort", {
  level: "p0",
  description: "排序专用词",
  triggers: ["排序测试", "优先级排序", "次序检查"],
  body: "# p0 sort\n",
});
approveSkill(data, "p0-sort", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] });
mk("p1-sort", { description: "排序专用词", triggers: ["排序测试", "优先级排序", "次序检查"] });
mk("third-sort", { description: "排序专用词 第三个", triggers: ["排序测试"] });
mk("deploy", { description: "部署", triggers: ["部署"] });
mk("ci-skill", { description: "ci 检查", triggers: ["ci"] });
const projB = mk("proj-b-flow", {
  scope: "project",
  projectId: "p_b",
  description: "项目 B 专属流程",
  triggers: ["项目B专属"],
});

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

try {
  check("归一化去噪", !normalize("<available_skills>deploy-flow</available_skills> 帮我部署").includes("deploy-flow"), normalize("<available_skills>x</available_skills> 帮我部署"));
  check("中文二元组切词", tokensOf("部署上线").includes("部署") && tokensOf("部署上线").includes("署上"), JSON.stringify(tokensOf("部署上线")));

  const hit = recallSkills(data, "帮我部署上线流程并回滚", {});
  check("trigger+desc 双信号召回", hit.length >= 1 && hit[0].skill.name === "deploy-flow", JSON.stringify(hit.map((h) => [h.skill.name, h.score, h.signals])));
  check("r4 主动查询放宽：单个 trigger 查询可命中（部署→deploy-flow）", recallSkills(data, "部署", {}).some((h) => h.skill.name === "deploy-flow"), JSON.stringify(recallSkills(data, "部署", {}).map((h) => [h.skill.name, h.score])));
  const hitGlmExact = recallSkills(data, "GLM 五问三查", {});
  check("完整短语触发词可命中（GLM 五问三查）", hitGlmExact.some((h) => h.skill.name === "glm-five-whys-three-checks" && h.signals.includes("exact")), JSON.stringify(hitGlmExact.map((h) => [h.skill.name, h.score, h.signals])));
  const hitWuwuExact = recallSkills(data, "五问三查", {});
  check("完整短语触发词可命中（五问三查）", hitWuwuExact.some((h) => h.skill.name === "glm-five-whys-three-checks" && h.signals.includes("exact")), JSON.stringify(hitWuwuExact.map((h) => [h.skill.name, h.score, h.signals])));
  for (const q of ["GLM 评审", "5 个 Why", "5个Why", "三查"]) {
    const neg = recallSkills(data, q, {});
    check("非完整短语不触发（" + q + "）", neg.every((h) => h.skill.name !== "glm-five-whys-three-checks"), JSON.stringify(neg.map((h) => h.skill.name)));
  }
  const negGlm = recallSkills(data, "查看 plugin-glm 状态与健康", {});
  check("普通 plugin-glm 状态查询不触发", negGlm.every((h) => h.skill.name !== "glm-five-whys-three-checks"), JSON.stringify(negGlm.map((h) => h.skill.name)));
  check("泛化词不单独计分（纯泛化词查询 0；专属 trigger 主动查询可命中 project-governance）", recallSkills(data, "用户 任务 系统", {}).length === 0 && recallSkills(data, "项目治理", {}).some((h) => h.skill.name === "project-governance"), JSON.stringify(recallSkills(data, "项目治理", {}).map((h) => h.skill.name)));
  check("无关文本不召回", recallSkills(data, "今天天气怎么样", {}).length === 0, "");
  check("技能清单去噪", recallSkills(data, "<available_skills>deploy-flow</available_skills>", {}).length === 0, "");
  const depHits = recallSkills(data, "部署", {});
  check("同一 token 不重复计（去重后不重复 id）", depHits.length >= 1 && new Set(depHits.map((h) => h.skill.id)).size === depHits.length, JSON.stringify(depHits.map((h) => h.skill.name)));

  const both = recallSkills(data, "排序测试 优先级排序 排序专用词", {});
  check("Top2 限制", both.length === 2, String(both.length));
  check("P0 同分优先", both.length >= 1 && both[0].skill.name === "p0-sort" && both[0].skill.level === 0, JSON.stringify(both.map((h) => [h.skill.name, h.score])));

  // 1.5.7 P2-5：同触发词多个 skill 同时存在时，按 分数→等级→名称 稳定排序，不重复。
  mk("dup-a", { triggers: ["同触发词", "共同词"] });
  mk("dup-b", { triggers: ["同触发词", "共同词"] });
  const dupHits = recallSkills(data, "同触发词 共同词 说明", {});
  const dupPair = dupHits.filter((h) => String(h.skill.name).startsWith("dup-"));
  check("同触发词不重复 id", new Set(dupHits.map((h) => h.skill.id)).size === dupHits.length, JSON.stringify(dupHits.map((h) => h.skill.name)));
  check("同分按名称升序", dupPair.length === 2 && dupPair[0].skill.name === "dup-a", JSON.stringify(dupHits.map((h) => [h.skill.name, h.score])));

  const projHit = recallSkills(data, "项目专属召回怎么发布", { projectId: "p_a" });
  check("项目级仅本项目召回", projHit.length === 1 && projHit[0].skill.name === "proj-a-flow", JSON.stringify(projHit.map((h) => h.skill.name)));
  check("项目级跨项目隔离", recallSkills(data, "项目专属召回怎么发布", { projectId: "p_b" }).length === 0 && recallSkills(data, "项目专属召回怎么发布", {}).length === 0, "");

  const p2Hit = recallSkills(data, "候选试验流程", {});
  check("P2 不自动召回", p2Hit.length === 0, "");
  check("P2 可选包含", recallSkills(data, "候选试验流程", { includeP2: true }).length === 1, "");

  const card = renderSkillCard({ skill: { name: "deploy-flow", level: 1, description: "部署上线与回滚步骤", whenToUse: "需要发布或回滚时使用", triggers: ["部署", "上线流程"] }, score: 6 });
  const summaryLine = card.split("\n")[0];
  check(
    "摘要卡格式",
    card.startsWith("[skill] deploy-flow (P1)") && card.includes("触发：") && card.includes("memory skill show deploy-flow"),
    JSON.stringify({
      start: card.startsWith("[skill] deploy-flow (P1)"),
      trigger: card.includes("触发："),
      load: card.includes("memory skill show deploy-flow"),
    }),
  );
  check("摘要卡长度", summaryLine.length <= 160, String(summaryLine.length));

  const g1 = recallWithGate(data, "帮我部署上线流程并回滚", { sessionID: "s1" });
  const g2 = recallWithGate(data, "帮我部署上线流程并回滚", { sessionID: "s1" });
  const g3 = recallWithGate(data, "帮我部署上线流程并回滚", { sessionID: "s1" });
  const g4 = recallWithGate(data, "帮我部署上线流程并回滚", { sessionID: "s1" });
  check("会话 gate 3 次上限", g1.length >= 1 && g2.length >= 1 && g3.length >= 1 && g4.length === 0, [g1.length, g2.length, g3.length, g4.length].join(","));
  check("新会话重新计数", recallWithGate(data, "帮我部署上线流程并回滚", { sessionID: "s2" }).length >= 1, "");

  const index = buildSkillIndex(data);
  const indexLines = index.split(/\r?\n/);
  check("P0 索引存在", index.startsWith("[agent-memory-skill-index]") && index.includes("p0-sort") && index.includes("project-governance"), index);
  check("P0 索引预算", indexLines.length <= 11 && index.length <= 600, String(index.length));
  const snap1 = skillIndexSnapshot(data);
  const snap2 = skillIndexSnapshot(data);
  check("索引快照字节稳定", snap1 === snap2 && existsSync(join(skillPaths(data).root, ".index-snapshot.json")), "");
  const regFile = skillPaths(data).registry;
  const reg = JSON.parse(readFileSync(regFile, "utf8"));
  reg.items = reg.items.map((s) => (s.name === "p0-sort" ? { ...s, updatedAt: new Date().toISOString(), description: "排序专用词变更" } : s));
  writeFileSync(regFile, JSON.stringify(reg, null, 2) + "\n", "utf8");
  check("registry 变更刷新索引", skillIndexSnapshot(data) !== snap1, "");

  const search = skillSearch(data, "部署", {});
  check(
    "查询返回元数据",
    search.length >= 1 && search.some((s) => s.name === "deploy-flow") && search[0].text === undefined,
    JSON.stringify(search[0]),
  );
  check(
    "查询 score 与排序一致",
    search[0].score === scoreSkill("部署", getSkill(data, search[0].name), { strict: false }).score,
    JSON.stringify({ got: search[0].score }),
  );
  check("查询零命中返回空", skillSearch(data, "zzzz-no-hit-zzzz", {}).length === 0, "");
  check("纯标点查询返回空", skillSearch(data, "???", {}).length === 0, "");
  check("查询按分数降序", search.every((s, i) => i === 0 || search[i - 1].score >= s.score), "");
  check("查询字段限长", search.every((s) => s.description.length <= 120 && s.whenToUse.length <= 120), "");
  check("查询 level 过滤", skillSearch(data, "部署", { level: "p2" }).every((s) => s.level === 2), "");
  check("查询非法 level 返回空", skillSearch(data, "部署", { level: "p9" }).length === 0, "");
  check("查询 scope 过滤", skillSearch(data, "项目专属召回", { scope: "project", projectId: "p_a" }).some((s) => s.name === "proj-a-flow"), "");
  check(
    "查询 scope=global 排除项目级",
    skillSearch(data, "项目专属召回", { scope: "global", projectId: "p_a" }).every((s) => s.scope === "global"),
    "",
  );

  const got = skillGet(data, "deploy-flow");
  check("正文读取", got.ok === true && got.text.includes("# deploy-flow"), "");
  const longGot = skillGet(data, "long-skill");
  check("长正文截断 200 行", longGot.ok === true && longGot.truncated === true && longGot.totalLines === 251 && longGot.text.split(/\r?\n/).length === 200, JSON.stringify({ total: longGot.totalLines, lines: longGot.text.split(/\r?\n/).length }));
  const candGet = mk("cand-get", { level: "p2", description: "未批准候选", triggers: ["未批准候选"] });
  const candGot = skillGet(data, candGet.id);
  check("候选不可取正文", candGot.ok === false && /未批准/.test(candGot.error), JSON.stringify(candGot));

  // 1.6.0-fixed-r4：ALM 库内开关（enabled）+ 查询传导 + 删除
  const offSkill = mk("off-skill", { description: "开关测试技能", triggers: ["开关测试词"] });
  setSkillEnabled(data, "off-skill", false);
  const offSearch = skillSearch(data, "开关测试词 开关测试技能", {});
  const offRecall = recallSkills(data, "开关测试词 开关测试技能", {});
  check("关闭后查询/召回查不到", offSearch.every((s) => s.name !== "off-skill") && offRecall.every((h) => h.skill.name !== "off-skill"), JSON.stringify({ q: offSearch.map((s) => s.name), r: offRecall.map((h) => h.skill.name) }));
  const offGet = skillGet(data, "off-skill");
  check("关闭后取正文返回 disabled（无正文）", !!offGet && offGet.ok === false && offGet.disabled === true && offGet.text === undefined, JSON.stringify(offGet));
  check("关闭后列表保留条目 enabled=false", getSkill(data, "off-skill").enabled === false, "");
  setSkillEnabled(data, "off-skill", true);
  const onHit = skillSearch(data, "开关测试词 开关测试技能", {}).find((s) => s.name === "off-skill");
  check("开启后查询恢复 + 传导库内目录/调用提示（无正文）", !!onHit && onHit.enabled === true && onHit.text === undefined && !!onHit.skillDir && String(onHit.callHint || "").includes("库内目录") && String(onHit.callHint || "").includes("memory_skill_read"), JSON.stringify(onHit && { dir: onHit.skillDir, hint: onHit.callHint }));
  const p0SnapBefore = skillIndexSnapshot(data);
  check("P0 索引含 p0-sort（用于关闭刷新测试）", p0SnapBefore.includes("p0-sort"), "");
  setSkillEnabled(data, "p0-sort", false);
  const idxP0Off = buildSkillIndex(data);
  const snapP0Off = skillIndexSnapshot(data);
  setSkillEnabled(data, "p0-sort", true);
  check("关闭 P0 后常驻索引与快照刷新（不含该 P0），开启恢复", !idxP0Off.includes("p0-sort") && !snapP0Off.includes("p0-sort") && buildSkillIndex(data).includes("p0-sort"), JSON.stringify({ off: idxP0Off.includes("p0-sort"), snap: snapP0Off.includes("p0-sort") }));
  check("删除前 off-skill 存在", !!getSkill(data, "off-skill"), "");
  deleteSkill(data, "off-skill");
  check("删除后查询/取正文/库记录都不存在（不可恢复）", skillSearch(data, "开关测试词 开关测试技能", {}).every((s) => s.name !== "off-skill") && skillGet(data, "off-skill") === null && !getSkill(data, "off-skill") && !getSkill(data, "off-skill", { includeRetired: true }), "");

  auditSkillEvent(data, { event: "recall", session: "s1", skills: ["deploy-flow"] });
  const secretProbe = "sk-" + "A".repeat(24);
  auditSkillEvent(data, { event: "search", query: secretProbe, session: "/home/user/.local/session-abc" });
  const auditFile = join(data, "logs", "skill.jsonl");
  const auditText = readFileSync(auditFile, "utf8");
  check("召回审计落盘", existsSync(auditFile) && auditText.includes('"event":"recall"'), "");
  check("审计 query 脱敏", !auditText.includes(secretProbe) && auditText.includes('"queryHash"'), "");
  check("审计 session 哈希", !auditText.includes("/home/user/.local/session-abc"), "");

  const idx = writeSkillIndexFiles(data, { projectId: "p_a" });
  const globalIndex = idx.files[0];
  const projIndex = idx.files[1];
  check("人读索引生成", idx.ok === true && existsSync(globalIndex) && readFileSync(globalIndex, "utf8").includes("[P1] deploy-flow"), "");
  check("项目索引生成", existsSync(projIndex) && readFileSync(projIndex, "utf8").includes("proj-a-flow"), "");
  check("项目索引不含其他项目", !readFileSync(projIndex, "utf8").includes("proj-b-flow"), "");

  check(
    "英文 trigger 词边界",
    recallSkills(data, "circle", {}).every((h) => h.skill.name !== "ci-skill") &&
      skillSearch(data, "circle", {}).every((s) => s.name !== "ci-skill"),
    "",
  );

  for (let i = 0; i < 22; i++) {
    mk("bulk-" + i, { description: "批量", triggers: ["批量" + i] });
  }
  check("查询最多 20 条", skillSearch(data, "", { limit: 100 }).length === 20, String(skillSearch(data, "", { limit: 100 }).length));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL RECALL OK(" + pass + ")");
