// 1.5.2：P0 bootstrap 与旧项目 AGENTS 迁移。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { bootstrapP0 } from "../engine/p0-bootstrap.mjs";
import { upgradeAgents } from "../engine/governance-upgrade.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-bootstrap-"));
try {
  const dataDir = join(dir, "data");
  const projectDir = join(dir, "proj");
  mkdirSync(projectDir, { recursive: true });
  const mem = openMemory({ projectDir, dataDir, detectRoot: false });
  const first = await bootstrapP0(mem);
  check("空库 bootstrap 写六条（基线 v3）", first.added.length === 6, JSON.stringify(first));
  const second = await bootstrapP0(mem);
  check("重复 bootstrap 不覆盖（已应用 v3 库返回 P0_BASELINE_ALREADY_APPLIED skipped 无告警）", second.added.length === 0 && second.ok === true && second.skipped === true && second.warning === "" && !!second.baseline && second.baseline.code === "P0_BASELINE_ALREADY_APPLIED" && second.baseline.applied === false, JSON.stringify(second));
  const p0 = await mem.p0Check();
  check("bootstrap 后 p0-check 通过", p0.ok === true && p0.count >= 5, "count=" + p0.count);
  mem.flush();

  const data2 = join(dir, "data2");
  const proj2 = join(dir, "proj2");
  mkdirSync(proj2, { recursive: true });
  const mem2 = openMemory({ projectDir: proj2, dataDir: data2, detectRoot: false });
  await mem2.add({ text: "用户规则：提交代码前必须运行测试", kind: "rule", scope: "global", priority: 0, tags: ["iron"], source: "cli", allowLowValue: true });
  const customBoot = await bootstrapP0(mem2);
  const p0Custom = await mem2.p0Check();
  const customItems = (await mem2.list({ scope: "global", limit: 300 })).items.filter((r) => Number(r.priority) === 0);
  check("仅用户内容的自定义库 bootstrap 不写 8 条基线（skipped 告警）且 p0Check 通过", customBoot.ok === true && customBoot.skipped === true && customBoot.added.length === 0 && customBoot.baseline.code === "P0_UPGRADE_CONFIRM_REQUIRED" && customItems.length === 1 && p0Custom.ok === true, JSON.stringify({ ok: customBoot.ok, skipped: customBoot.skipped, added: customBoot.added.length, count: customItems.length, pcOk: p0Custom.ok }));
  mem2.flush();

  const agents = join(projectDir, "AGENTS.md");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    agents,
    "# AGENTS\n\n## 四条 P0\n\n- 决策：旧版决策\n- 任务完整性：旧版任务\n- 项目治理：旧版治理\n- 记忆边界与写入三问：旧版三问\n",
    "utf8",
  );
  const dry = upgradeAgents({ project: projectDir, apply: false, version: "1.5.2" });
  check("upgrade dry-run 检测四条", dry.ok === true && dry.replaced === 4 && dry.apply === false, JSON.stringify(dry));
  const applied = upgradeAgents({ project: projectDir, apply: true, version: "1.5.2" });
  const text = readFileSync(agents, "utf8");
  check("upgrade apply 写入新条款", applied.ok === true && text.includes("冻结变更前后的文件清单") && text.includes("同功能只保留当前版本"), "");
  check("upgrade 备份存在", applied.backup && existsSync(applied.backup), applied.backup);
  const again = upgradeAgents({ project: projectDir, apply: false, version: "1.5.2" });
  check("upgrade 幂等", again.replaced === 0, JSON.stringify(again));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail ? `BOOTSTRAP FAIL ${fail}` : "BOOTSTRAP OK");
process.exit(fail ? 1 : 0);
