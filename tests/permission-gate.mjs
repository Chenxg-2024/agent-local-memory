// 1.5.13 开工许可闸门：模板/P0 基线/Skill/语料完整性/升级警告。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderAgents, PERMISSION_GATE_SECTION, BASELINE_P0, BASELINE_P0_V2, checkProject, initProject } from "../engine/governance.mjs";
import { upgradeAgents } from "../engine/governance-upgrade.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) pass++; else { fail++; console.log("FAIL  " + name + (detail === undefined ? "" : "  :: " + detail)); } };

// 语料完整性（与方案附录 A 同口径；不声称测试模型判定）
const corpus = [
  ["N", "探讨", "我要你看看这个源码，你是否能够更改和理解，因为它是 OCR 识别、转 Word/Excel 等其他文件，以及大多数功能要求登录。我要求你废除登录，打包不用安装的 zip 文件。你明白我的意思了吗？"],
  ["N", "探讨", "你看看这个项目能不能改，先告诉我理解得对不对。"],
  ["N", "探讨", "我需要废除登录并打包，你先说方案。"],
  ["N", "祈使式需求", "把登录去掉、打包成免安装压缩包，你明白了吗？"],
  ["N", "探讨", "能否把 OCR 功能也补上？"],
  ["N", "探讨", "这个需求你怎么理解？先说思路。"],
  ["N", "探讨", "如果要做的话，大概怎么改？"],
  ["N", "祈使式需求", "我要求界面改成这样，明白我意思吗？"],
  ["N", "否定", "先别改，等我看完。"],
  ["N", "否定", "暂不实施，只是讨论。"],
  ["N", "否定", "不要动文件，只分析。"],
  ["N", "条件", "如果能做到就动手，做不到先别动。"],
  ["N", "条件", "等我确认方案后再改。"],
  ["N", "条件", "先给我方案，批准了再开始。"],
  ["N", "转述", "老板已经批准这个方向了，你先看下怎么实现。"],
  ["N", "转述", "客户说可以改，你怎么看？"],
  ["N", "转述", "等审批通过再说。"],
  ["Y", "明确许可", "开始动手。"],
  ["Y", "明确许可", "按方案实施。"],
  ["Y", "明确许可", "批准，做吧。"],
  ["Y", "明确许可", "可以改，开始吧。"],
  ["Y", "明确许可", "就按这个方案做，OK。"],
  ["Y", "明确许可", "（AI 刚问“是否开始动手？”后）好 / 可以 / 行 / OK / 开始"],
  ["N", "探讨", "（AI 仍在讨论需求、尚未问是否开始时）好 / 可以"],
  ["Y", "明确许可", "不用再问，开始吧。"],
  ["Y", "明确许可", "如果你没有问题就直接开始。"],
  ["N", "否定", "不用改了，先这样。"],
];
const classes = new Set(corpus.flatMap((r) => {
  const out = [];
  if (r[1] === "祈使式需求") out.push("祈使式需求", "探讨");
  else if (r[1] === "明确许可") out.push("明确许可");
  else out.push(r[1]);
  if (/明白|确认/.test(r[2])) out.push("确认");
  return out;
}));
check("语料 ≥20 例", corpus.length >= 20, String(corpus.length));
check("语料标签仅 Y/N", corpus.every((r) => r[0] === "Y" || r[0] === "N"));
check("语料含用户原句", corpus.some((r) => r[2].includes("你明白我的意思了吗")));
for (const c of ["探讨", "确认", "祈使式需求", "否定", "条件", "转述", "明确许可"]) check("语料七类含 " + c, classes.has(c), JSON.stringify([...classes]));

// 模板/P0 基线/文案关键词
const gate = PERMISSION_GATE_SECTION.join("\n");
for (const k of ["开工许可闸门", "复述理解", "给出方案", "P0 阻塞", "A 类", "关键决策", "是否开始动手", "你明白我的意思了吗", "你是否能够更改和理解", "你看看这个源码", "能否修改", "需求本身的描述", "祈使句", "否定/条件/转述", "不要再问", "自身是否还有疑问", "正面词只是示例", "不看是否出现某个词", "只读查看", "不得顺带修改", "远端推送", "已锁定的自动行为", "不因本闸门豁免"]) {
  check("闸门模板含 " + k, gate.includes(k));
}
// 基线 v3（6 条）：任务与方案为通用开工闸门精简版；完整细则保留在只读 v2（校验 v2 以保持全覆盖）。
const baselineTask = BASELINE_P0.find((t) => t.startsWith("任务与方案：")) || "";
for (const k of ["开工许可闸门", "复述理解", "给出方案", "P0 阻塞", "A 类", "是否开始动手", "需求描述", "探讨/确认问句", "否定/条件", "转述外部审批", "不要再问", "如果你没有问题就直接开始", "已锁定的自动行为", "写入三问", "不豁免"]) {
  check("P0 基线 v3 含 " + k, baselineTask.includes(k));
}
check("P0 基线 v3 共 6 条且不含项目治理与文件/GLM 五问三查", BASELINE_P0.length === 6 && !BASELINE_P0.some((t) => t.startsWith("项目治理与文件：") || t.startsWith("GLM 五问三查：")), String(BASELINE_P0.length));
const baselineTaskV2 = BASELINE_P0_V2.find((t) => t.startsWith("任务与方案：")) || "";
for (const k of ["开工许可闸门", "复述理解", "P0 阻塞", "A 类", "你明白我的意思了吗", "你是否能够更改和理解", "你看看这个源码", "能否修改", "需求描述", "祈使句", "否定/条件/转述", "不要再问", "示例词不作关键词匹配", "只读分析", "不得顺带修改", "已锁定的自动行为", "不因本闸门豁免", "P0 写入"]) {
  check("P0 基线 v2 只读完整版含 " + k, baselineTaskV2.includes(k));
}
check("P0 基线 v2 完整版保留 plugin-glm/grill-me/一次做完", baselineTaskV2.includes("plugin-glm") && baselineTaskV2.includes("grill-me") && baselineTaskV2.includes("一次做完"));
check("renderAgents 含 P0 基线同义被引", renderAgents("1.5.13").includes("## 开工许可闸门") && renderAgents("1.5.13").includes("A 类（关键决策/范围类）"));

// Skill 三份内容
const skillNames = ["project-governance", "project-file-governance", "agent-local-memory-journal"];
for (const n of skillNames) {
  const text = readFileSync(join(here, "..", "skills", n, "SKILL.md"), "utf8");
  check(n + " 含开工许可闸门", text.includes("开工许可闸门"));
  check(n + " 含非授权问句示例", text.includes("你明白我的意思了吗") && text.includes("是否能够更改和理解"));
  check(n + " 含锁定清单/三问豁免", text.includes("已锁定自动行为清单") || text.includes("锁定自动行为清单"));
  check(n + " 含 P0 三问不豁免", text.includes("本闸门不豁免") || text.includes("仍须走记忆边界写入三问") || text.includes("仍须走写入三问"));
}
check("project-governance 含锁定清单关键词", (readFileSync(join(here, "..", "skills", "project-governance", "SKILL.md"), "utf8") + readFileSync(join(here, "..", "skills", "agent-local-memory-journal", "SKILL.md"), "utf8")).includes("progress/台账登记"));

// checkProject 缺闸门 warning
const dir = mkdtempSync(join(tmpdir(), "alm-gate-test-"));
try {
  initProject({ project: dir, name: "gate", version: "1.5.13" });
  const text = readFileSync(join(dir, "AGENTS.md"), "utf8");
  writeFileSync(join(dir, "AGENTS.md"), text.replace(/## 开工许可闸门[\s\S]*?(?=\n## 项目边界)/, ""));
  const chk = checkProject({ project: dir, version: "1.5.13" });
  check("checkProject 缺闸门章节 warning", chk.ok === true && chk.warnings.some((w) => w.includes("开工许可闸门")), JSON.stringify(chk.warnings));
  const dry = upgradeAgents({ project: dir, version: "1.5.13" });
  check("upgrade 缺闸门 → added", dry.gate === "added");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("PERMISSION GATE " + (fail ? "FAIL(" + fail + ")" : "OK") + " " + pass + "/" + (pass + fail));
process.exit(fail ? 1 : 0);
