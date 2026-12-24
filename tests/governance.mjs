// 1.5.1 governance CLI 纯文件测试：classify/init/check/sync。
// 运行：node tests/governance.mjs
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootOf } from "../engine/project-paths.mjs";
import {
  classifyPath,
  initProject,
  checkProject,
  syncProject,
  renderAgents,
  SIX_DIRS,
} from "../engine/governance.mjs";

const here = dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
};

const dir = mkdtempSync(join(tmpdir(), "alm-governance-"));
try {
  check("classify docs", classifyPath("docs/a.md").target === "docs");
  check("classify scripts", classifyPath("scripts/run.ps1").target === "scripts");
  check("classify output", classifyPath("output/pkg.zip").target === "output");
  check("classify programfiles", classifyPath("programfiles/src/a.ts").target === "programfiles");
  check("classify root file", classifyPath("AGENTS.md").target === ".");
  const unknown = classifyPath("notes.txt");
  check("classify 未知需人工", unknown.target === null && unknown.candidates.length >= 0, JSON.stringify(unknown));

  const init = initProject({ project: dir, name: "demo", version: "1.5.1", baseline: { file: "docs/BLUEPRINT.md", hash: "sha256:abcdef012345" } });
  check("init 成功", init.ok === true, JSON.stringify(init.errors));
  for (const rel of ["AGENTS.md", "progress.md", "docs/资产台账.md"]) {
    check("init 生成 " + rel, existsSync(join(dir, rel)));
  }
  for (const d of SIX_DIRS) check("init 六目录 " + d, existsSync(join(dir, d)));

  const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
  for (const key of ["决策：", "任务完整性：", "项目治理：", "记忆边界与写入三问："]) {
    check("AGENTS 含 P0 " + key, agents.includes(key));
  }
  const progress = readFileSync(join(dir, "progress.md"), "utf8");
  check("progress 标题带版本", progress.includes("# demo 1.5.1 任务分解总表"));
  check("progress 含 15 列表头", progress.includes("| 任务描述 | 过关标准 | 计划 | 测试 | 自检 | 验收 | 复核 | 初盘通过标识 | 复盘原因 | 复盘测试 | 复盘验收 | 复盘通过标识 | 证据/备注 | 开始执行时间 | 完成时间 |"));

  const checked = checkProject({ project: dir, version: "1.5.1" });
  check("check 初始通过", checked.ok === true, JSON.stringify(checked.errors));

  const initAgain = initProject({ project: dir, name: "demo", version: "1.5.1" });
  check("重复 init 拒绝覆盖", initAgain.ok === false && initAgain.errors.some((e) => e.startsWith("exists:")));

  writeFileSync(join(dir, "junk.txt"), "x", "utf8");
  const dirty = checkProject({ project: dir, version: "1.5.1" });
  check("根目录垃圾 check 失败", dirty.ok === false && dirty.errors.some((e) => e.includes("junk.txt")));
  rmSync(join(dir, "junk.txt"));

  const add = syncProject({
    project: dir,
    change: { add: [{ seq: "A-0004", name: "新文档", type: "文档", path: "docs/new-asset.md", version: "v1.0.0" }] },
  });
  check("sync add 成功", add.ok === true, JSON.stringify(add.errors));
  const ledger = readFileSync(join(dir, "docs", "资产台账.md"), "utf8");
  check("台账新增行", ledger.includes("A-0004") && ledger.includes("docs/new-asset.md"));

  const move = syncProject({ project: dir, change: { move: [{ from: "docs/new-asset.md", to: "docs/moved-asset.md" }] } });
  check("sync move 成功", move.ok === true, JSON.stringify(move.errors));
  // 真实移动后目标文件存在；测试补建目标，避免覆盖率把“台账已更新但文件未建”误判为幽灵。
  writeFileSync(join(dir, "docs", "moved-asset.md"), "moved", "utf8");
  const ledgerMoved = readFileSync(join(dir, "docs", "资产台账.md"), "utf8");
  check("台账位置更新", ledgerMoved.includes("docs/moved-asset.md") && !ledgerMoved.includes("docs/new-asset.md"));

  const del = syncProject({ project: dir, change: { delete: [{ name: "新文档", reason: "测试删除" }] } });
  check("sync delete 成功", del.ok === true, JSON.stringify(del.errors));
  const ledgerDeleted = readFileSync(join(dir, "docs", "资产台账.md"), "utf8");
  check("删除保留原行并改有效性", ledgerDeleted.includes("新文档") && ledgerDeleted.includes("已否决待处置"));

  const finalCheck = checkProject({ project: dir, version: "1.5.1" });
  check("sync 后 check 通过", finalCheck.ok === true, JSON.stringify(finalCheck.errors));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 复用：存量项目 init --adopt 自动登记；配置化 roots；no-coverage 只查格式。
{
  const legacy = mkdtempSync(join(tmpdir(), "am-gov-legacy-"));
  try {
    mkdirSync(join(legacy, "docs"), { recursive: true });
    mkdirSync(join(legacy, "scripts"), { recursive: true });
    writeFileSync(join(legacy, "docs", "legacy.md"), "old doc", "utf8");
    writeFileSync(join(legacy, "scripts", "legacy.mjs"), "// old", "utf8");
    const init = initProject({ project: legacy, name: "legacy", version: "1.5.1", adopt: true });
    check("存量 init --adopt 成功", init.ok === true, JSON.stringify(init.errors));
    check("存量 init 返回 pending", Array.isArray(init.evidence.pending) && init.evidence.pending.length >= 2, JSON.stringify(init.evidence.pending));
    check("存量 init 生成 governance.json", existsSync(join(legacy, "governance.json")));
    const checked = checkProject({ project: legacy, version: "1.5.1" });
    check("存量 adopt 后 check 通过", checked.ok === true, JSON.stringify(checked.errors));
    const ledger = readFileSync(join(legacy, "docs", "资产台账.md"), "utf8");
    check("存量文件已登记", ledger.includes("docs/legacy.md") && ledger.includes("scripts/legacy.mjs"));

    // 漏登时：完整 check 失败，no-coverage 通过（写前 gate 防死锁）。
    writeFileSync(join(legacy, "docs", "unregistered.md"), "new", "utf8");
    const strict = checkProject({ project: legacy, version: "1.5.1" });
    const loose = checkProject({ project: legacy, version: "1.5.1", coverage: false });
    check("漏登时完整 check 失败", strict.ok === false && strict.errors.some((e) => e.includes("台账漏登")), JSON.stringify(strict.errors));
    check("no-coverage 放行写前检查", loose.ok === true, JSON.stringify(loose.errors));
  } finally {
    rmSync(legacy, { recursive: true, force: true });
  }
}

// P0 三处文本一致性（源码仓才校验；包内无 AGENTS.md 时跳过）。
// 防“AGENTS/BLUEPRINT/模板/真实库这改那里缺失”：关键子串必须同时出现在三处。
{
  // tests 在 programfiles/agent-memory-cross/tests：仓库根要上溯三级。
  // 包内解压结构上溯不存在 AGENTS.md，自动跳过（交付包不带三件套）。
  const repoRoot = repoRootOf(join(here, ".."));
  const agentsPath = join(repoRoot, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const agents = readFileSync(agentsPath, "utf8");
    const planPath = join(repoRoot, "docs", "BLUEPRINT.md");
    const plan = readFileSync(planPath, "utf8");
    const gov = readFileSync(join(here, "..", "engine", "governance.mjs"), "utf8");
    const keys = ["冻结变更前后的文件清单", "missing=0", "ghost=0", "未登记的文件视为不存在"];
    for (const k of keys) {
      check("P0 一致性 AGENTS 含 " + k, agents.includes(k));
      check("P0 一致性 PLAN 含 " + k, plan.includes(k));
      check("P0 一致性 governance 模板含 " + k, gov.includes(k));
    }
    const rendered = renderAgents("1.5.1");
    check("P0 一致性 renderAgents 含新条款", keys.every((k) => rendered.includes(k)));

    // 可复用文档必须写全开关，防止“代码支持、文档没写”。
    const readme = readFileSync(join(repoRoot, "docs", "README.md"), "utf8");
    const skill = readFileSync(join(here, "..", "skills", "project-governance", "SKILL.md"), "utf8");
    for (const k of ["governance.json", "--adopt", "--no-coverage"]) {
      check("可复用文档 README 含 " + k, readme.includes(k));
      check("可复用文档 SKILL 含 " + k, skill.includes(k));
    }
  }
}

console.log(fail ? "GOVERNANCE FAIL(" + fail + ")" : "GOVERNANCE OK");
process.exit(fail ? 1 : 0);
