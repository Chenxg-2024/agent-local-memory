// backfill-converge：补缺口径必须看 vec 实际存储（store.vec），不得看 store.map.has。
// 场景：3 条记录，其中 2 条已有向量 → total 应为 1；修复前 vec 键永远查不到 → total=3、全量重嵌不收敛。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-bf-data-"));
const proj = mkdtempSync(join(tmpdir(), "am-bf-p-"));
const mem = openMemory({ projectDir: proj, dataDir });

const ids = [];
for (const t of [
  "补齐口径测试记录甲：验证向量存在性检查走真实向量存储",
  "补齐口径测试记录乙：已有向量的记录不得重复嵌入",
  "补齐口径测试记录丙：唯一真正缺向量的记录应被统计",
]) {
  const r = await mem.add({ text: t, kind: "fact" });
  ids.push(r.id);
}

// 先排空 add 时入队的异步嵌入（backfillVectors 内部 await 嵌入泵，跑一轮即排空），
// 否则嵌入会在下面的 remove 之后又把向量写回来，测试会被自己跟自己竞态。
await mem.backfillVectors({ limit: 500 });

// 清空所有向量，再只给前两条手工写入向量。
await mem.store.transaction((tx) => {
  for (const id of ids) tx.remove("vec:" + id);
  for (const id of ids.slice(0, 2)) tx.set("vec:" + id, { v: 1, dim: 4, q: "AAAA", ts: Date.now() });
});
mem.store.refresh(true);

// 根因直证：vec 键确实不在 store.map 里（旧口径 map.has 因此永远查不到）。
check(
  "vec 键不在 store.map（map.has 口径必然失效）",
  ids.slice(0, 2).every((id) => !mem.store.map.has("vec:" + id) && mem.store.hasSync("vec:" + id)) &&
    !mem.store.hasSync("vec:" + ids[2]),
  "map.has=false & hasSync=true（前两条有、第三条无）",
);

const r = await mem.backfillVectors({ limit: 500 });
check("只统计真正缺向量的条目（total=1）", r.total === 1, JSON.stringify(r));
check("本轮嵌入 1 条、remaining 归零", r.embedded === 1 && r.remaining === 0, JSON.stringify(r));

// 再跑一次：向量已写入则收敛（total=0）。模型不在场时第二次可能仍缺（嵌入失败不写 vec），
// 但只要第一次写入过向量就应被跳过：直接验证 hasSync 口径——手动再写第三条向量后应为 0。
await mem.store.transaction((tx) => tx.set("vec:" + ids[2], { v: 1, dim: 4, q: "AAAA", ts: Date.now() }));
mem.store.refresh(true);
const r2 = await mem.backfillVectors({ limit: 500 });
check("全部有向量后 total=0（收敛）", r2.total === 0 && r2.embedded === 0, JSON.stringify(r2));

console.log(fail ? "BACKFILL CONVERGE FAIL(" + fail + ")" : "BACKFILL CONVERGE OK");
process.exit(fail ? 1 : 0);
