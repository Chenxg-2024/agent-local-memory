// 1.4.3：项目归属 / agent 索引 / 审计 / 删除备份 / 作用域切换
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { auditLog, auditQuery } from "../engine/audit.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "am143-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am143-proj-"));
let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name + "  " + (detail || "")); }
}

try {
  const mem = openMemory({ projectDir, dataDir });
  const pid = mem.pid;
  await mem.setMeta("meta:projects", {
    [pid]: { path: projectDir, projectName: "DemoProj", createdAt: new Date().toISOString() },
  });

  const a = await mem.add({ text: "项目归属测试一条", scope: "project", source: "opencode" });
  check("add 自动 projectName", a.record.projectName === "DemoProj", JSON.stringify(a.record.projectName));
  check("add 默认 runtime", a.record.runtime && a.record.runtime.host === "opencode", JSON.stringify(a.record.runtime));

  await mem.setAgents(a.id, ["opencode", "pi"]);
  const idx = await mem.getMeta("meta:agent-index");
  check("agent-index 写入", Array.isArray(idx.opencode) && idx.opencode.includes(a.id) && idx.pi.includes(a.id), JSON.stringify(idx));
  const mark = await mem.markAgent(a.id, "pi");
  check("markAgent 去重", mark.skipped === true, JSON.stringify(mark));

  const audit = auditLog(dataDir, { type: "test.op", action: "run", project: pid, projectName: "DemoProj", agent: "test", count: 1, ids: [a.id] });
  check("audit 写入", audit.ok === true, JSON.stringify(audit));
  const q = auditQuery(dataDir, { type: "test.op", limit: 10 });
  check("audit 查询", q.ok === true && q.items.length >= 1, JSON.stringify(q.items[0] || {}));

  const moved = await mem.changeScope(a.id, "global", "");
  check("changeScope 项目→全局", moved.ok === true && moved.record.scope === "global", JSON.stringify(moved));
  const back = await mem.changeScope(a.id, "project", pid);
  check("changeScope 全局→项目", back.ok === true && back.record.scope === "project", JSON.stringify(back));

  const del = await mem.deleteProject(pid);
  check("deleteProject 返回被删记录", del.ok === true && del.removed >= 1 && Array.isArray(del.records), JSON.stringify({ removed: del.removed }));
  const left = await mem.list({ scope: "all", limit: 10, includeDisabled: true });
  check("deleteProject 后项目域清空", (left.items || []).filter((x) => x.scope !== "global").length === 0, JSON.stringify(left.total));
} finally {
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  try { rmSync(projectDir, { recursive: true, force: true }); } catch {}
}

console.log("RESULT " + pass + "/" + (pass + fail));
process.exit(fail === 0 ? 0 : 1);
