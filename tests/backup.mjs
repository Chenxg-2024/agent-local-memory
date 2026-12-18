// 备份/恢复测试：创建、跨天触发、保留策略、dry-run、整体回滚
import { mkdtempSync, existsSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { createBackup, autoBackupIfDue, listBackups, restoreBackup, RETENTION } from "../engine/backup.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-bk-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-bk-proj-"));
const mem = openMemory({ projectDir, dataDir });

await mem.add({ text: "备份测试条目一：项目记忆", kind: "note" });
await mem.add({ text: "备份测试条目二：项目记忆", kind: "note" });
await mem.add({ text: "备份测试全局事实：口径统一", kind: "fact", scope: "global" });

const before = await mem.stats();
check("初始计数 2+1", before.projectCount === 2 && before.globalCount === 1, JSON.stringify({ p: before.projectCount, g: before.globalCount }));

// 1) 手动备份
const bk = await createBackup(mem, { kind: "daily", dataDir });
check("备份文件已生成", existsSync(bk.path) && statSync(bk.path).size > 0, bk.path + " " + statSync(bk.path).size + "B");
check("备份记录数正确", bk.records === 3, "records=" + bk.records);
check("备份是 tgz 压缩", bk.path.endsWith(".tgz"), bk.path);

// 2) 列表
const list = listBackups(dataDir);
check("list 能看到备份", list.length >= 1 && list[0].kind === "daily", JSON.stringify(list.slice(0, 2)));

// 3) dry-run 恢复不改变数据
await mem.add({ text: "备份后新增的条目，应被恢复覆盖掉", kind: "note" });
const dry = await restoreBackup(mem, bk.path, { yes: false });
const afterDry = await mem.stats();
check("dry-run 不改变数据", dry.dryRun === true && afterDry.projectCount === 3, JSON.stringify({ dry: dry.dryRun, p: afterDry.projectCount }));

// 4) 真恢复：回到 2+1
const res = await restoreBackup(mem, bk.path, { yes: true });
const after = await mem.stats();
check("恢复后计数回到 2+1", after.projectCount === 2 && after.globalCount === 1, JSON.stringify({ p: after.projectCount, g: after.globalCount, restored: res.restored }));

// 5) 跨天自动备份
const mem2 = openMemory({ projectDir, dataDir: mkdtempSync(join(tmpdir(), "am-bk-data2-")) });
await mem2.add({ text: "自动备份测试条目", kind: "note" });
const auto1 = await autoBackupIfDue(mem2, { dataDir: undefined });
const auto2 = await autoBackupIfDue(mem2, { dataDir: undefined });
check("首次跨天触发自动备份", !!auto1 && auto1.records >= 1, JSON.stringify(auto1 && { kind: auto1.kind, records: auto1.records }));
check("同一天第二次不再备份", auto2 === null, String(auto2));

// 6) 保留策略
const dailyDir = join(dataDir, "backups", "daily");
for (let i = 0; i < 20; i++) {
  writeFileSync(join(dailyDir, "2000-01-" + String(i + 1).padStart(2, "0") + ".tgz"), "x");
}
await createBackup(mem, { kind: "daily", dataDir });
const remain = readdirSync(dailyDir).filter((n) => n.endsWith(".tgz")).length;
check("保留策略生效（daily <= " + RETENTION.daily + "）", remain <= RETENTION.daily, "remain=" + remain);

mem.flush();
mem2.flush();
console.log(fail === 0 ? "\nBACKUP OK" : "\nBACKUP FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);