// 1.5.13 治理目录语义/子项目/升级/覆盖率回归。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPath,
  initProject,
  initSubproject,
  checkProject,
  syncProject,
  renderAgents,
  readGovernanceConfig,
  auditCoverage,
  listSubprojects,
  DEFAULT_GOVERNANCE_CONFIG,
  LEGACY_GOVERNANCE_CONFIG,
} from "../engine/governance.mjs";
import { upgradeAgents } from "../engine/governance-upgrade.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail) => { if (ok) pass++; else { fail++; console.log("FAIL  " + name + (detail === undefined ? "" : "  :: " + detail)); } };
const dirs = [];
function tmp(prefix) { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; }

try {
  // 模板/新项目
  const agents = renderAgents("1.5.13");
  for (const k of ["开工许可闸门", "output 不等于可公开", "## 子项目", "独立子项目", "判定顺序", "开工许可闸门（先理解与方案 → 提疑问 → 再问是否动手）", "需求本身", "不得顺带修改", "已通过本闸门", "不因本闸门豁免"]) {
    check("renderAgents 含 " + k, agents.includes(k));
  }
  check("四条 P0 原文保留", ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："].every((k) => agents.includes(k)));

  const pdir = tmp("alm-gov1513-p-");
  const init = initProject({ project: pdir, name: "p", version: "1.5.13" });
  check("父根 init 成功", init.ok === true, JSON.stringify(init.errors));
  const cfg = readGovernanceConfig(pdir);
  check("新 configVersion=2", cfg.configVersion === 2);
  check("新 roots 含 output", cfg.roots.includes("output"));
  check("新 bundles 不含 output", !cfg.bundles.includes("output"));
  check("新项目 check ok", checkProject({ project: pdir, version: "1.5.13" }).ok === true);
  check("新项目 AGENTS 含闸门+子项目", readFileSync(join(pdir, "AGENTS.md"), "utf8").includes("开工许可闸门") && readFileSync(join(pdir, "AGENTS.md"), "utf8").includes("## 子项目"));

  // classify 旧断言兼容
  check("classify docs", classifyPath("docs/a.md").target === "docs");
  check("classify scripts", classifyPath("scripts/run.ps1").target === "scripts");
  check("classify output", classifyPath("output/pkg.zip").target === "output");
  check("classify programfiles", classifyPath("programfiles/src/a.ts").target === "programfiles");
  check("classify root file", classifyPath("AGENTS.md").target === ".");
  check("classify unknown txt", classifyPath("notes.txt").target === null);

  // classify 语义示例（§5.3）
  const cases = [
    ["docs/方案-demo双版与20分钟演示PPT-v1.md", { target: "docs", role: "deliverable", recommendedTarget: "output", mismatch: true }],
    ["docs/强生治理对数报告.md", { target: "docs", role: "deliverable", recommendedTarget: "output", mismatch: true }],
    ["programfiles/响应文件-华润江中O2O数据驾驶舱-成都与梦同行科技有限公司.docx", { target: "programfiles", role: "deliverable", recommendedTarget: "output", mismatch: true }],
    ["output/投标文件/成都与梦同行公司介绍（2026）.pptx", { target: "output", role: "input", recommendedTarget: "programfiles", mismatch: true }],
    ["output/投标文件/与梦介绍（运营）.pptx", { target: "output", role: "input", recommendedTarget: "programfiles", mismatch: true }],
    ["output/投标文件/与梦同行-医药新零售厂牌合作介绍.pptx", { target: "output", role: "input", recommendedTarget: "programfiles", mismatch: true }],
    ["output/资格经验/screens/s01_列表_已参与.jpg", { target: "output", role: "input", recommendedTarget: "programfiles", mismatch: true }],
    ["output/资格经验/scan34/p01.jpg", { target: "output", role: "input", recommendedTarget: "programfiles", mismatch: true }],
    ["output/资格经验/投标资格与流程经验总结-华润江中O2O-v2.html", { target: "output", role: "deliverable", mismatch: false }],
    ["docs/reviews/ppt-v5/render/P01.png", { target: "docs", role: "governance", mismatch: false }],
    ["docs/reviews/验收说明.md", { target: "docs", role: "governance", mismatch: false }],
    ["docs/reviews/方案/验收说明.md", { target: "docs", role: "governance", mismatch: false }],
    ["programfiles/参考资料/我方方案-旧版.md", { target: "programfiles", role: "input", mismatch: false }],
    ["programfiles/历史案例/市场调研数据采购项目-响应文件.pdf", { target: "programfiles", role: "input", mismatch: false }],
    ["programfiles/资格经验原始证据/screens/x.jpg", { target: "programfiles", role: "input", mismatch: false }],
    ["programfiles/案例-强生/x.xlsx", { target: "programfiles", role: "input", mismatch: false }],
    ["programfiles/甲方采购文件/x.docx", { target: "programfiles", role: "input", mismatch: false }],
    ["history/方案-v1.md", { target: "history", role: "archive", mismatch: false }],
    ["trash/报告.md", { target: "trash", role: "archive", mismatch: false }],
    ["output/强生治理对数报告.md", { target: "output", role: "deliverable", mismatch: false }],
    ["output/述标技术问答-URS-与梦-v1.md", { target: "output", role: "deliverable", mismatch: false }],
    ["output/URS56条逐条对照索引-v3述标-与梦-v1.md", { target: "output", role: "deliverable", mismatch: false }],
    ["output/资格要求对照清单与补齐方案-华润江中O2O-v1.md", { target: "output", role: "deliverable", mismatch: false }],
    ["output/demo原型/demo/方案-演示包界面设计.md", { target: "output", role: "deliverable", mismatch: false }],
    ["output/投标文件/述标-演示PPT-华润江中O2O驾驶舱-v3(与梦)-照念讲稿.pptx", { target: "output", role: "deliverable", mismatch: false }],
    ["output/投标文件/述标-演示PPT-华润江中O2O驾驶舱-v4(与梦).pptx", { target: "output", role: "deliverable", mismatch: false }],
    ["output/投标文件/述标-演示PPT-华润江中O2O驾驶舱-v5(与梦).pptx", { target: "output", role: "deliverable", mismatch: false }],
    ["output/投标文件/PUR202606300016-成都与梦同行科技有限公司-QUOTATION-CA-FILE-ROUND-1.pdf", { target: "output", role: "deliverable", mismatch: false }],
    ["output/技术问答-约束条件答复.md", { target: "output", role: "deliverable", mismatch: false }],
    ["output/原始数据处理方案.md", { target: "output", role: "deliverable", mismatch: false }],
    ["history/方案-v1.md", { target: "history", role: "archive", mismatch: false }],
    ["trash/报告.md", { target: "trash", role: "archive", mismatch: false }],
  ];
  for (const [p, exp] of cases) {
    const c = classifyPath(p);
    const ok = Object.keys(exp).every((k) => c[k] === exp[k]);
    check("classify " + p, ok, JSON.stringify({ exp, got: { target: c.target, role: c.role, recommendedTarget: c.recommendedTarget, mismatch: c.mismatch } }));
  }
  check("classify AGENTS 不因信号改判", classifyPath("AGENTS.md").target === "." && classifyPath("AGENTS.md").role === "governance");
  check("classify Windows 写法归一化", classifyPath("programfiles\\vendor\\tool.py").role === "input" && classifyPath("programfiles\\vendor\\tool.py").target === "programfiles");
  check("classify ./AGENTS.md", classifyPath(".\\AGENTS.md").target === ".");
  check("classify project 外路径", classifyPath("D:/outside/x.md", undefined, { project: pdir }).target === null);
  const amb = classifyPath("output/投标文件/市场调研数据采购项目-响应文件.pdf");
  check("classify 采购项目歧义（六目录内）", amb.role === "unknown" && amb.target === "output" && amb.needsHuman === true && JSON.stringify(amb.candidates) === JSON.stringify(["programfiles", "output"]));
  const ambTop = classifyPath("XX采购项目响应文件.docx");
  check("classify 采购项目歧义（顶层不兜底）", ambTop.role === "unknown" && ambTop.target === null && ambTop.needsHuman === true && JSON.stringify(ambTop.candidates) === JSON.stringify(["programfiles", "output"]));
  check("classify 无 project 排除子项目", classifyPath("programfiles/sub/docs/x.md", undefined, {}).target === "programfiles");

  // 子项目 init
  const sub = initSubproject({ parent: pdir, slug: "sub", name: "子项目 sub", version: "1.5.13" });
  check("initSubproject 成功", sub.ok === true, JSON.stringify(sub.errors));
  const child = join(pdir, "programfiles", "sub");
  check("子根三件套+新配置", existsSync(join(child, "AGENTS.md")) && existsSync(join(child, "progress.md")) && existsSync(join(child, "docs", "资产台账.md")) && readGovernanceConfig(child).configVersion === 2);
  const pLedger = readFileSync(join(pdir, "docs", "资产台账.md"), "utf8");
  check("父台账子项目指针", pLedger.includes("子项目指针") && pLedger.includes("programfiles/sub/AGENTS.md"));
  const pchk = checkProject({ project: pdir, version: "1.5.13" });
  check("父 check ok 且无未登记指针 warning", pchk.ok === true && !pchk.warnings.some((w) => w.includes("未登记指针")), JSON.stringify({ e: pchk.errors, w: pchk.warnings }));
  const cchk = checkProject({ project: child, version: "1.5.13" });
  check("子 check 独立通过", cchk.ok === true, JSON.stringify(cchk.errors));
  check("classify 子项目内路径 target subproject", classifyPath("programfiles/sub/docs/x.md", undefined, { project: pdir }).target === "subproject");
  const again = initSubproject({ parent: pdir, slug: "sub", version: "1.5.13" });
  check("子项目重复拒绝", again.ok === false && again.errors.some((e) => e.startsWith("exists:")));
  const plainDir = join(pdir, "programfiles", "plain");
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, "a.txt"), "x");
  const plainTry = initSubproject({ parent: pdir, slug: "plain", version: "1.5.13" });
  check("已存在普通目录拒绝", plainTry.ok === false && plainTry.errors.some((e) => e.startsWith("exists:")) && !existsSync(join(plainDir, "AGENTS.md")));
  check("非法 slug 拒绝", initSubproject({ parent: pdir, slug: "CON", version: "1.5.13" }).ok === false && initSubproject({ parent: pdir, slug: "a/b", version: "1.5.13" }).ok === false);
  // 仅有 AGENTS.md / 部分三件套
  const onlyA = join(pdir, "programfiles", "only-agents");
  mkdirSync(onlyA, { recursive: true });
  writeFileSync(join(onlyA, "AGENTS.md"), "# x\n");
  let chk = checkProject({ project: pdir, version: "1.5.13", coverage: false });
  check("仅 AGENTS warning 不阻断", chk.ok === true && chk.warnings.some((w) => w.includes("含 AGENTS.md 但无子项目三件套")), JSON.stringify({ w: chk.warnings, e: chk.errors }));
  const partial = join(pdir, "programfiles", "partial");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "AGENTS.md"), "# x\n");
  writeFileSync(join(partial, "progress.md"), "# x 1.5.13 任务分解总表\n");
  chk = checkProject({ project: pdir, version: "1.5.13", coverage: false });
  check("部分三件套 error", chk.ok === false && chk.errors.some((e) => e.includes("疑似子项目三件套不全")), JSON.stringify(chk.errors));
  rmSync(partial, { recursive: true, force: true });
  // 显式 bundle 覆盖内的 AGENTS 不误报
  syncProject({ project: pdir, change: { add: [{ name: "演示包", type: "资产包", path: "output/demo/", version: "1.5.13" }] }, version: "1.5.13" });
  mkdirSync(join(pdir, "output", "demo", "inner"), { recursive: true });
  writeFileSync(join(pdir, "output", "demo", "inner", "AGENTS.md"), "# sample\n");
  chk = checkProject({ project: pdir, version: "1.5.13" });
  check("bundle 内 AGENTS 不参与子项目误报", !chk.warnings.some((w) => w.includes("output/demo/inner")) && !chk.errors.some((e) => e.includes("output/demo/inner")), JSON.stringify({ e: chk.errors, w: chk.warnings }));

  // 未登记指针 warning（手工建子根不走 initSubproject）
  const manual = join(pdir, "programfiles", "manual");
  initProject({ project: manual, name: "manual", version: "1.5.13" });
  chk = checkProject({ project: pdir, version: "1.5.13", coverage: false });
  check("完整子根未登记指针 warning（父 ok 仍真）", chk.ok === true && chk.warnings.some((w) => w.includes("子项目未登记指针：programfiles/manual/AGENTS.md")), JSON.stringify(chk.warnings));

  // 旧 config 回落 & v2 缺字段
  const oldCfgDir = tmp("alm-gov1513-oldcfg-");
  mkdirSync(join(oldCfgDir, "docs"), { recursive: true });
  writeFileSync(join(oldCfgDir, "governance.json"), JSON.stringify({ rootFiles: ["AGENTS.md", "progress.md"] }));
  const oldCfg = readGovernanceConfig(oldCfgDir);
  check("旧 config 缺字段回落旧默认", oldCfg.configVersion === 1 && !oldCfg.roots.includes("output") && oldCfg.bundles.includes("output"));
  const v2Dir = tmp("alm-gov1513-v2miss-");
  mkdirSync(join(v2Dir, "docs"), { recursive: true });
  writeFileSync(join(v2Dir, "governance.json"), JSON.stringify({ configVersion: 2 }));
  const v2Cfg = readGovernanceConfig(v2Dir);
  check("v2 缺字段回落新默认+warning", v2Cfg.roots.includes("output") && !v2Cfg.bundles.includes("output") && v2Cfg.warnings.some((w) => w.includes("configVersion:2 缺字段")));

  // 覆盖率：output 未登记/v2 ghost vs v1 豁免
  const cov = tmp("alm-gov1513-cov-");
  initProject({ project: cov, name: "cov", version: "1.5.13" });
  writeFileSync(join(cov, "output", "unregistered.md"), "x");
  let ac = auditCoverage({ project: cov });
  check("v2 output 未登记 → missing", ac.missing.includes("output/unregistered.md") && ac.ok === false, JSON.stringify(ac.missing));
  // 显式 bundle 行覆盖
  syncProject({ project: cov, change: { add: [{ name: "打包A", type: "资产包", path: "output/pkg/", version: "1.5.13" }] }, version: "1.5.13" });
  mkdirSync(join(cov, "output", "pkg"), { recursive: true });
  writeFileSync(join(cov, "output", "pkg", "inside.md"), "x");
  check("显式 bundle 行覆盖未登记文件", auditCoverage({ project: cov }).missing.every((x) => x !== "output/pkg/inside.md"));
  // 生效行缺失：v2 报 ghost（即使在 bundle 内），旧 config 豁免
  syncProject({ project: cov, change: { add: [{ seq: "A-9001", name: "bundle 内生效缺失", type: "文档", path: "output/pkg/missing.md", version: "1.5.13" }] }, version: "1.5.13" });
  ac = auditCoverage({ project: cov });
  check("v2 bundle 内生效缺失报 ghost", ac.ghosts.includes("output/pkg/missing.md"), JSON.stringify(ac.ghosts));
  // 改为旧 config 测试豁免
  writeFileSync(join(cov, "governance.json"), JSON.stringify({ roots: ["docs", "scripts", "programfiles"], rootFiles: ["AGENTS.md", "progress.md"], skip: ["node_modules", "models", "runtime", ".git", ".test-sandbox", "logs", "archive", "资产台账.json"], bundles: ["history", "output", "trash"] }));
  ac = auditCoverage({ project: cov });
  check("旧 config bundle 内 ghost 豁免", !ac.ghosts.includes("output/pkg/missing.md"));
  check("历史归档行不计 ghost", (() => { syncProject({ project: cov, change: { add: [{ seq: "A-9002", name: "历史", type: "文档", path: "docs/old.md", version: "1.5.13" }], delete: [{ name: "历史", reason: "test" }] } }); return !auditCoverage({ project: cov }).ghosts.includes("docs/old.md"); })());

  // upgradeAgents 三情形 + 配置迁移
  const up = tmp("alm-gov1513-up-");
  initProject({ project: up, name: "up", version: "1.5.13" });
  const oldAgents = renderAgents("1.5.12")
    .replace(/## 开工许可闸门[\s\S]*?(?=\n## 项目边界)/, "")
    .replace(/## 子项目[\s\S]*?(?=\n## 禁止)/, "")
    .replace(/## 目录\n\n[\s\S]*?(?=\n## 禁止)/, "## 目录\n\n" + "- `history/`：历史版本、旧文档、旧包。\n- `trash/`：无用/待删/已否决资产。\n- `scripts/`：安装、构建、检查、迁移、工具脚本。\n- `docs/`：约束、设计、资产台账、progress-detail、评审、说明。\n- `output/`：构建产物、导出、报告、最终 zip。\n- `programfiles/`：项目基础/原始文件、插件源码包、第三方运行时 bundle。\n");
  writeFileSync(join(up, "AGENTS.md"), oldAgents);
  const dry = upgradeAgents({ project: up, version: "1.5.13" });
  check("upgrade dry-run 不改文件", readFileSync(join(up, "AGENTS.md"), "utf8") === oldAgents && dry.gate === "added" && dry.sub === "added" && dry.dir === "replaced", JSON.stringify({ g: dry.gate, s: dry.sub, d: dry.dir }));
  const applied = upgradeAgents({ project: up, version: "1.5.13", apply: true });
  const upText = readFileSync(join(up, "AGENTS.md"), "utf8");
  check("upgrade apply 加闸门/子项目/目录且备份", applied.ok && upText.includes("## 开工许可闸门") && upText.includes("## 子项目") && upText.includes("output/`：我方工作成果") && applied.backups.length >= 1);
  const again2 = upgradeAgents({ project: up, version: "1.5.13", apply: true });
  check("upgrade 二次幂等", again2.changed === false && again2.gate === "same" && again2.dir === "same" && again2.sub === "same", JSON.stringify(again2));
  // 自定义闸门段：保留 + warning
  writeFileSync(join(up, "AGENTS.md"), upText.replace("## 开工许可闸门（先理解与方案 → 提疑问 → 再问是否动手）", "## 开工许可闸门（自定义）"));
  const diff = upgradeAgents({ project: up, version: "1.5.13", apply: true });
  check("upgrade 自定义段保留+warning", diff.gate === "differ" && diff.warnings.some((w) => w.includes("开工许可闸门")) && readFileSync(join(up, "AGENTS.md"), "utf8").includes("## 开工许可闸门（自定义）"));
  // 配置迁移：exact legacy 自动；custom 需 migrate-config
  const upCfg = join(up, "governance.json");
  writeFileSync(upCfg, JSON.stringify({ roots: LEGACY_GOVERNANCE_CONFIG.roots, rootFiles: LEGACY_GOVERNANCE_CONFIG.rootFiles, skip: LEGACY_GOVERNANCE_CONFIG.skip, bundles: LEGACY_GOVERNANCE_CONFIG.bundles }, null, 2));
  const dm = upgradeAgents({ project: up, version: "1.5.13" });
  check("upgrade dry-run config legacy-exact needed", dm.configMigration.needed === true && dm.configMigration.kind === "legacy-exact" && dm.configMigration.applied === false);
  const am = upgradeAgents({ project: up, version: "1.5.13", apply: true });
  const c2 = JSON.parse(readFileSync(upCfg, "utf8"));
  check("upgrade apply legacy-exact 自动迁移", am.configMigration.applied === true && c2.configVersion === 2 && c2.roots.includes("output") && !c2.bundles.includes("output"));
  // custom config
  const customCfg = { roots: ["docs", "scripts", "programfiles", "custom"], bundles: ["history", "output", "trash"], rootFiles: ["AGENTS.md", "progress.md", "README.md"], skip: ["foo"] };
  writeFileSync(upCfg, JSON.stringify(customCfg, null, 2));
  const cm1 = upgradeAgents({ project: up, version: "1.5.13", apply: true });
  check("upgrade custom 未确认保留+warning", cm1.configMigration.applied === false && JSON.parse(readFileSync(upCfg, "utf8")).bundles.includes("output") && cm1.warnings.some((w) => w.includes("--migrate-config")));
  const cm2 = upgradeAgents({ project: up, version: "1.5.13", apply: true, migrateConfig: true });
  const c3 = JSON.parse(readFileSync(upCfg, "utf8"));
  check("upgrade custom --migrate-config 仅补丁并保留自定义", cm2.configMigration.applied === true && c3.configVersion === 2 && c3.roots.includes("output") && c3.roots.includes("custom") && !c3.bundles.includes("output") && c3.rootFiles.includes("README.md") && c3.skip.includes("foo"));
  // 项目边界/旧模板升级含旧目录替换
  check("DEFAULT/LEGACY config 常量", DEFAULT_GOVERNANCE_CONFIG.configVersion === 2 && LEGACY_GOVERNANCE_CONFIG.configVersion === 1);
} finally {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
console.log("GOVERNANCE 1513 " + (fail ? "FAIL(" + fail + ")" : "OK") + " " + pass + "/" + (pass + fail));
process.exit(fail ? 1 : 0);
