// tx-reentrancy：复现真实宿主日志里的「队列嵌入失败 … null is not an object (tx.set)」。
// 场景：外层事务执行期间 spawn 的 fire-and-forget 写（嵌入队列泵）继承 AsyncLocalStorage 上下文；
// 外层事务结束（currentTx=null）后延迟写进来，可重入分支把 null 当 tx 传进去 → tx.set 崩溃、向量丢失。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalStore } from "../engine/shard.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dir = mkdtempSync(join(tmpdir(), "am-tx-re-"));
const store = new JournalStore(join(dir, "memory"));
await store.ensureLoaded();

// 1) 复现场景：外层事务内 spawn 延迟写（不 await、带真实异步间隔），外层提交结束后才执行。
//    真实宿主里是嵌入泵：写入事务里 enqueueEmbed，泵内 onnx 推理要几百毫秒，回来时外层早已结束。
let lateErr = null;
await store.transaction(async (tx) => {
  tx.set("mem:outer", { v: 1, text: "outer" });
  const p = new Promise((r) => setTimeout(r, 60))
    .then(() =>
      store.transaction((t2) => {
        t2.set("vec:mem:late", { v: 1, dim: 4, q: "AAA=" });
      }),
    )
    .catch((err) => {
      lateErr = err;
    });
  void p;
});
await new Promise((r) => setTimeout(r, 120));
check(
  "外层结束后的延迟写不再崩溃（tx 不再是 null）",
  lateErr === null,
  lateErr ? String(lateErr).slice(0, 100) : "ok",
);

// 2) 延迟写必须真正持久化（重开可见）
store.flush();
const store2 = new JournalStore(join(dir, "memory"));
await store2.ensureLoaded();
const late = store2.getSync("vec:mem:late");
check("延迟写持久化（重开可见）", !!late && late.dim === 4, JSON.stringify(late || null));

// 3) 真正的嵌套（外层未结束时的可重入）仍复用同一事务，不死锁、立即可见
//    （记录带完整 id/ts 字段：载入按 id 过滤，缺 id 的记录不落载入路径）
let nestedOk = false;
await store2.transaction(async (tx) => {
  tx.set("mem:a", { id: "mem:a", ts: Date.now(), text: "record a", kind: "note" });
  const inner = await store2.transaction((t2) => {
    t2.set("mem:b", { id: "mem:b", ts: Date.now(), text: "record b", kind: "note" });
    return tx.get("mem:b"); // 同一事务中立即可见
  });
  nestedOk = !!inner;
});
check("嵌套可重入不死锁且同事务可见", nestedOk, "inner.get=" + nestedOk);
store2.flush();

const b = new JournalStore(join(dir, "memory"));
await b.ensureLoaded();
check("嵌套写入同样持久化", !!b.getSync("mem:b"), String(!!b.getSync("mem:b")));

console.log(fail ? "TX REENTRANCY FAIL(" + fail + ")" : "TX REENTRANCY OK");
process.exit(fail ? 1 : 0);
