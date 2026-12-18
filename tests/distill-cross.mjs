// 跨项目共同点蒸馏 + 指定文件导入蒸馏
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { distill, distillFile } from "../engine/habits.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-dc-data-"));
const pA = mkdtempSync(join(tmpdir(), "am-dc-a-"));
const pB = mkdtempSync(join(tmpdir(), "am-dc-b-"));
const mA = openMemory({ projectDir: pA, dataDir });
const mB = openMemory({ projectDir: pB, dataDir });

const common = "铁律：所有项目必须使用 pnpm 并禁止直接 npm 装依赖";
await mA.add({ text: common, kind: "fact" });
await mB.add({ text: common, kind: "fact" });
await mA.add({ text: "只有 A 项目才需要的规则：必须使用 A 服务", kind: "fact", dedupeKey: "only-a" });

const cross = await distill(mA, { dataDir, crossProject: true, minProjects: 2 });
check("跨项目共同点被选中", cross.picked >= 1 && cross.crossProject === true, JSON.stringify({ picked: cross.picked, drafts: cross.drafts.length }));

const beforeGlobal = (await mA.stats()).globalCount;
const promoted = await distill(mA, { dataDir, crossProject: true, minProjects: 2, promote: true });
const afterGlobal = (await mA.stats()).globalCount;
check("promote 写入全局事实", promoted.promoted >= 1 && afterGlobal > beforeGlobal, `before=${beforeGlobal} after=${afterGlobal}`);

const file = join(mkdtempSync(join(tmpdir(), "am-dc-file-")), "rules.md");
writeFileSync(file, "# 规范\n\n必须统一使用 UTC 存时间。\n\n禁止在日志中写令牌。\n", "utf8");
const fromFile = await distillFile(mA, file, { dataDir, scope: "global" });
check("指定文件导入并蒸馏", fromFile.imported >= 2 && fromFile.drafts.length >= 1, JSON.stringify({ imported: fromFile.imported, blocks: fromFile.blocks, drafts: fromFile.drafts.length }));

mA.flush();
mB.flush();
console.log(fail === 0 ? "\nDISTILL CROSS OK" : "\nDISTILL CROSS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);