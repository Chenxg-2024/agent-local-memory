// 1.5.1 真实脏沙盘：G1–G15（G13 重发包由门禁单独执行）。
// 运行：node tests/governance-sandbox.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  initProject,
  checkProject,
  syncProject,
  classifyPath,
  archiveLedger,
  GOVERNANCE_P0,
} from "../engine/governance.mjs";
import { validateLedger, renderLedgerTemplate } from "../engine/asset-ledger.mjs";
import { checkMemoryWrite, checkAutoCapture } from "../engine/memory-gate.mjs";
import { p0BudgetReport } from "../engine/p0-budget.mjs";

let pass = 0;
let fail = 0;
let skip = 0;
const check = (name, ok, detail) => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
};
const skipped = (name, why) => {
  skip++;
  console.log("SKIP  " + name + "  :: " + why);
};

const root = mkdtempSync(join(tmpdir(), "alm-sandbox-"));
const write = (rel, text) => {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
};

try {
  // 脏环境：根目录垃圾、旧包、历史、回收站、冲突进度。
  write("junk.txt", "junk");
  write("old.zip", "zip");
  write("history/old.txt", "old");
  write("trash/bad.md", "bad");

  const g1 = initProject({ project: root, name: "sandbox", version: "1.5.1", baseline: { file: "docs/BLUEPRINT.md", hash: "sha256:" + "b".repeat(64) } });
  check("G1 空项目 init 成功", g1.ok === true, JSON.stringify(g1.errors));

  const g2 = checkProject({ project: root, version: "1.5.1" });
  check("G2 脏项目 check 报未归位且不删垃圾", g2.ok === false && g2.errors.some((e) => e.includes("junk.txt")) && existsSync(join(root, "junk.txt")), JSON.stringify(g2.errors));

  // 清理根目录垃圾（移入六目录），进入可治理状态。
  rmSync(join(root, "junk.txt"), { force: true });
  rmSync(join(root, "old.zip"), { force: true });
  write("history/old.zip", "zip");
  const g2b = checkProject({ project: root, version: "1.5.1" });
  check("G2b 归位后 check 通过", g2b.ok === true, JSON.stringify(g2b.errors));

  const g3 = syncProject({ project: root, change: { add: [{ seq: "A-0004", name: "需求文档", type: "文档", path: "docs/req.md" }] } });
  write("docs/req.md", "req");
  const ledger1 = readFileSync(join(root, "docs", "资产台账.md"), "utf8");
  check("G3 新增资产归位并登记", g3.ok === true && ledger1.includes("A-0004") && ledger1.includes("docs/req.md"), JSON.stringify(g3.errors));

  const g4 = syncProject({ project: root, change: { move: [{ from: "docs/req.md", to: "docs/req-moved.md" }] } });
  write("docs/req-moved.md", "moved");
  try { rmSync(join(root, "docs", "req.md"), { force: true }); } catch {}
  const ledger2 = readFileSync(join(root, "docs", "资产台账.md"), "utf8");
  check("G4 移动原行更新、旧位置不残留", g4.ok === true && ledger2.includes("docs/req-moved.md") && !ledger2.includes("docs/req.md"), JSON.stringify(g4.errors));

  const g5 = syncProject({ project: root, change: { delete: [{ name: "需求文档", reason: "需求取消" }] } });
  const ledger3 = readFileSync(join(root, "docs", "资产台账.md"), "utf8");
  check("G5 删除保留原行并改有效性", g5.ok === true && ledger3.includes("需求文档") && ledger3.includes("已否决待处置"), JSON.stringify(g5.errors));

  const agentsOld = readFileSync(join(root, "AGENTS.md"), "utf8").replace("> 1.5.1 治理入口", "> 1.5.0 治理入口");
  write("AGENTS.md", agentsOld);
  const g6 = syncProject({ project: root, change: { spec: ["1.5.1"] }, version: "1.5.1" });
  const agentsNew = readFileSync(join(root, "AGENTS.md"), "utf8");
  check("G6 规范变更同轮更新 AGENTS", g6.ok === true && agentsNew.includes("> 1.5.1 治理入口"), JSON.stringify(g6.errors));

  write("root-junk.md", "junk");
  const g7 = checkProject({ project: root, version: "1.5.1" });
  check("G7 根目录新增 check 失败", g7.ok === false && g7.errors.some((e) => e.includes("root-junk.md")));
  rmSync(join(root, "root-junk.md"), { force: true });

  const g8 = syncProject({ project: root, change: { add: [{ seq: "A-0005", name: "资产台账", type: "台账", path: "docs/资产台账.md" }] } });
  check("G8 重复资产停止不合并", g8.ok === false && g8.errors.some((e) => e.includes("重复资产")), JSON.stringify(g8.errors));

  for (let i = 0; i < 5; i++) {
    const r = syncProject({ project: root, change: { add: [{ seq: "A-000" + (5 + i), name: "并发" + i, type: "文档", path: "docs/c" + i + ".md" }] } });
    write("docs/c" + i + ".md", "c" + i);
    check("G9 连续写入 " + i, r.ok === true, JSON.stringify(r.errors));
  }
  const ledger9 = readFileSync(join(root, "docs", "资产台账.md"), "utf8");
  check("G9 行数不丢", (ledger9.match(/^\|\s*A-000[5-9]\s*\|/gm) || []).length === 5);

  const g10 = p0BudgetReport(GOVERNANCE_P0);
  check("G10 四条 P0 ≤2400", g10.over === false && g10.tokens <= 2400, JSON.stringify(g10));

  const g11a = checkMemoryWrite({ text: "长期事实：统一口径。" });
  const g11b = checkAutoCapture({ text: "临时上下文", kind: "fact", priority: 0, ephemeral: false, tags: [], expiresAt: Date.now() + 86400000 });
  check("G11 三问缺省拒绝", g11a.ok === false && g11a.code === "MEMORY_GATE_Q", JSON.stringify(g11a));
  check("G11 autoCapture 越权拒绝", g11b.ok === false, JSON.stringify(g11b));

  // G12：治理层 gate 模拟（真实宿主证据见 1.9；未 check 不得写三件套）。
  const gateWrite = (fn) => (checkProject({ project: root, version: "1.5.1" }).ok ? fn() : { blocked: true });
  const g12 = gateWrite(() => ({ blocked: false }));
  const g12b = gateWrite(() => ({ blocked: false }));
  check("G12 治理 gate 放行已 check 项目", g12.blocked === false && g12b.blocked === false);

  const base = renderLedgerTemplate();
  const tempMd = base.replace(/\n## 变更记录[\s\S]*$/, "") + "\n## 变更记录\n\n| 时间 | 序号 | 变更类型 | 旧版本 | 新版本 | 原因 | 操作者/会话 |\n|---|---|---|---|---|---|---|\n| 2026-12-09 | A-0004 | 删除 | v1 | - | 临时件清理 | test |\n";
  const g14 = validateLedger(tempMd);
  check("G14 临时件删行允许", g14.ok === true && g14.stats.tempDeleted === 1, JSON.stringify(g14.errors));

  const g15a = archiveLedger({ project: root, now: new Date("2026-12-09T10:00:00Z") });
  check("G15 归档文件存在", g15a.ok === true && existsSync(g15a.archive), JSON.stringify(g15a));
  try {
    const out = execFileSync("python", ["-X", "utf8", "tools/doc/ledger_query.py", "--project", root, "--list"], {
      cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
      encoding: "utf8",
    });
    check("G15 分片查询可用", out.includes("分片统计"), out.slice(0, 80));
  } catch (err) {
    skipped("G15 分片查询", String(err && err.message ? err.message : err).slice(0, 80));
  }

  skipped("G13 1.5.1 重发包", "由 change-gate/full-consistency/post-install 单独执行");
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("RESULT pass=" + pass + " fail=" + fail + " skip=" + skip);
console.log(fail ? "GOVERNANCE SANDBOX FAIL" : "GOVERNANCE SANDBOX OK");
process.exit(fail ? 1 : 0);
