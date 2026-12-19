// associate：一键关联项目文件 —— 路径证据 / 相似度兜底 / 垃圾根过滤
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, projectIdOf } from "../engine/memory-engine.mjs";
import { associateProjects } from "../engine/associate.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-as-data-"));
const dirMain = mkdtempSync(join(tmpdir(), "am-as-main-"));
mkdirSync(join(dirMain, "src"), { recursive: true });
writeFileSync(join(dirMain, ".git"), ""); // 项目根标记
writeFileSync(join(dirMain, "src", "app.js"), "console.log(1)"); // 路径证据指向的真实文件
const dirOther = mkdtempSync(join(tmpdir(), "am-as-other-"));

const memMain = openMemory({ projectDir: dirMain, dataDir });
const memOther = openMemory({ projectDir: dirOther, dataDir });
const pidMain = projectIdOf(dirMain);
const pidOther = projectIdOf(dirOther);

// 主项目登记路径
const meta0 = (await memMain.store.get("meta:projects")) || {};
meta0[pidMain] = { path: dirMain, projectName: "main-proj", createdAt: new Date().toISOString() };
await memMain.setMeta("meta:projects", meta0);

// 主项目记忆
await memMain.add({ text: "构建规范：必须先跑 lint 再重试", kind: "fact", tags: ["build"] });
await memMain.add({ text: "构建规范：统一使用 pnpm 管理依赖", kind: "fact", tags: ["build"] });
await memMain.add({ text: "构建规范：提交前必须跑全量回归测试", kind: "fact", tags: ["build"] });
// 另一个桶：记录文本里反复出现 dirMain 的文件路径 → 应推断归属 main-proj（merge）
await memOther.add({ text: '调用: {"command":"node ' + join(dirMain, "src", "app.js") + ' --check"}', kind: "tool", dedupeKey: "as-1" });
await memOther.add({ text: "修复了 " + join(dirMain, "src", "app.js") + " 里的空指针", kind: "note", dedupeKey: "as-2" });
await memOther.add({ text: "按照 " + dirMain + " 的规范重跑构建", kind: "user", dedupeKey: "as-3" });

// 相似度兜底桶：无路径证据，但内容和 main-proj 高度同题
const dirSim = mkdtempSync(join(tmpdir(), "am-as-sim-"));
const memSim = openMemory({ projectDir: dirSim, dataDir });
await memSim.add({ text: "构建规范补充：统一使用 pnpm 管理依赖的工作区", kind: "fact", dedupeKey: "as-s1" });
await memSim.add({ text: "构建规范细节：提交前必须跑全量回归测试确认", kind: "note", dedupeKey: "as-s2" });
await memSim.add({ text: "构建规范历史：必须先跑 lint 再重试的处理办法", kind: "user", dedupeKey: "as-s3" });

// 评审整改后「写入即登记」：模拟升级前遗留的「无路径桶」——清掉自动登记并加删除墓碑，
// 否则 associate 会因已有 path 直接跳过（这是新契约的正确行为）。
const removed = (await memMain.getMeta("meta:projects:removed")) || [];
await memMain.setMeta("meta:projects:removed", [...new Set([...removed, pidOther, projectIdOf(dirSim)])].slice(-200));
const metaPre = (await memMain.store.get("meta:projects")) || {};
delete metaPre[pidOther];
delete metaPre[projectIdOf(dirSim)];
await memMain.setMeta("meta:projects", metaPre);
// 清除后再次写入记录（保持桶存在）不重新登记：tombstone 只用于模拟旧库，生产路径不会出现。

// dry：出计划（测试目录在系统临时目录下 → includeTemp 放行）
const dry = await associateProjects(memMain, { apply: false, includeTemp: true, simMin: 0.2, simGap: 0.05 });
const planOther = (dry.plans || []).find((p) => p.pid === pidOther);
const planSim = (dry.plans || []).find((p) => p.pid === projectIdOf(dirSim));
check("dry：路径证据桶 → merge 进 main", !!planOther && planOther.action === "merge" && planOther.targetPid === pidMain, JSON.stringify(planOther || null));
check("dry：相似度桶 → merge 进 main", !!planSim && planSim.action === "merge" && planSim.targetPid === pidMain, JSON.stringify(planSim || null));

// apply：合并落地
const r = await associateProjects(memMain, { apply: true, includeTemp: true, simMin: 0.2, simGap: 0.05 });
check("apply：merged=2", r.merged === 2, JSON.stringify({ merged: r.merged, assigned: r.assigned }));
memOther.store.refresh(true);
const leftOther = [...memOther.store.map.values()].filter((x) => x && typeof x === "object" && x.scope !== "global" && x.projectID === pidOther).length;
check("other 桶已清空（记录并入 main）", leftOther === 0, String(leftOther));
const meta1 = await memMain.store.get("meta:projects");
check("meta 去重：other/sim 桶已删除", !!meta1 && !(pidOther in meta1) && !(projectIdOf(dirSim) in meta1), JSON.stringify(Object.keys(meta1 || {})));

// 幂等：再跑无计划
const r2 = await associateProjects(memMain, { apply: true, includeTemp: true, simMin: 0.2, simGap: 0.05 });
check("重复执行无计划", (r2.plans || []).length === 0, JSON.stringify(r2.plans || []));

memMain.flush();
console.log(fail === 0 ? "\nASSOCIATE OK" : "\nASSOCIATE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
