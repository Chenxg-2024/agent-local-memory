// 1.5.4：写前 gate 内容校验（首次创建放行 / 完整内容校验 / 只读与 edit 片段放行 / 无根放行）。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject, renderAgents } from "../engine/governance.mjs";
import { evaluateGovernanceWrite } from "../engine/governance-write-check.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
};
const allow = (r) => r && r.allow === true;
const deny = (r) => r && r.allow === false;

const dir = mkdtempSync(join(tmpdir(), "alm-gate-"));
try {
  const beforeInit = evaluateGovernanceWrite({ path: join(dir, "AGENTS.md"), content: renderAgents("1.5.4"), cwd: dir });
  check("未初始化目录放行（不吸附父根）", allow(beforeInit), JSON.stringify(beforeInit));

  initProject({ project: dir, name: "gate-demo", version: "1.5.4" });
  const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
  const progress = readFileSync(join(dir, "progress.md"), "utf8");
  const ledger = readFileSync(join(dir, "docs", "资产台账.md"), "utf8");

  check("完整 AGENTS.md 放行", allow(evaluateGovernanceWrite({ path: join(dir, "AGENTS.md"), content: agents, cwd: dir })));
  check("缺 P0 的 AGENTS.md 拒绝", deny(evaluateGovernanceWrite({ path: join(dir, "AGENTS.md"), content: "## 四条 P0\n\n## 目录\n", cwd: dir })));
  check("完整 progress.md 放行", allow(evaluateGovernanceWrite({ path: join(dir, "progress.md"), content: progress, cwd: dir })));
  check("缺 15 列的 progress.md 拒绝", deny(evaluateGovernanceWrite({ path: join(dir, "progress.md"), content: "# gate-demo 1.5.4 任务分解总表\n\n## 统计\n", cwd: dir })));
  check("完整台账放行", allow(evaluateGovernanceWrite({ path: join(dir, "docs", "资产台账.md"), content: ledger, cwd: dir })));
  check("缺 12 列的台账拒绝", deny(evaluateGovernanceWrite({ path: join(dir, "docs", "资产台账.md"), content: "| 序号 | 资产名称 |\n|---|---|\n", cwd: dir })));
  check("只读（无内容）放行", allow(evaluateGovernanceWrite({ path: join(dir, "AGENTS.md"), content: "", cwd: dir })));
  check("edit 片段放行", allow(evaluateGovernanceWrite({ path: join(dir, "AGENTS.md"), content: "- 决策：只改一行", cwd: dir })));
  check("非治理文件放行", allow(evaluateGovernanceWrite({ path: join(dir, "docs", "note.md"), content: "x", cwd: dir })));
  check("无路径（命令）放行", allow(evaluateGovernanceWrite({ path: "", content: "", cwd: dir })));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail ? "GOVERNANCE GATE FAIL(" + fail + ")" : "GOVERNANCE GATE OK");
process.exit(fail ? 1 : 0);
