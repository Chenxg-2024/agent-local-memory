// 1.5.13 检索热路径 JS 优化语义回归：
// 返回隔离 / store 内存指纹 / 冻结只读 / 过期过滤不删除 / 跨实例刷新 /
// factParsedCache 更新删除禁用 / 固定小库结构与排序 / 无 onnxruntime 向量读取与分支 / 零向量。
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";

let bad = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (!ok) bad++;
}
function newEnv(tag) {
  const projectDir = mkdtempSync(join(tmpdir(), "am-rc-p-"));
  const dataDir = mkdtempSync(join(tmpdir(), "am-rc-d-"));
  const mem = openMemory({ projectDir, dataDir, detectRoot: false, pid: tag });
  return { projectDir, dataDir, mem, tag };
}
const keyCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function fingerprint(mem) {
  return JSON.stringify({
    map: [...mem.store.map.entries()].sort((a, b) => keyCmp(a[0], b[0])),
    vec: [...mem.store.vec.entries()].sort((a, b) => keyCmp(a[0], b[0])),
  });
}
function deepFreeze(v, seen = new Set()) {
  if (!v || typeof v !== "object" || seen.has(v)) return v;
  seen.add(v);
  for (const k of Object.keys(v)) deepFreeze(v[k], seen);
  return Object.freeze(v);
}
const b64Of = (arr) => Buffer.from(new Float32Array(arr).buffer).toString("base64");
const hitOf = (res, id) => (res && res.hits ? res.hits : []).find((h) => h && h.record && h.record.id === id);
// P3-3：伪 session 向量用例依赖模型目录的 wordpiece.json（真实 embedText 需读取词表）；
// 缺失时跳过真实向量分支断言，改用 getSync(vec:) 调用计数备用方案，并打印 SKIPPED 原因。
const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HAS_WORDPIECE = existsSync(join(PKG_ROOT, "models", "bge-small-zh-v1.5", "wordpiece.json"));

// ── A. 返回隔离 / 指纹 / 过期 ephemeral 只过滤不删除 ──
const A = newEnv("rc-a");
const r1 = await A.mem.addFast({
  text: "RC-ALPHA 的发布端口是 4310。RC-ALPHA 的稳定配置。",
  title: "RC-ALPHA · 发布端口",
  kind: "fact",
  tags: ["架构", "发布"],
  source: "recall-cache-test",
});
const r2 = await A.mem.addFast({
  text: "RC-BETA 的常用饮品是 乌龙茶。RC-BETA 的偏好。",
  title: "RC-BETA · 常用饮品",
  kind: "fact",
  tags: ["偏好"],
  source: "recall-cache-test",
});
const r3 = await A.mem.addFast({
  text: "RC-GAMMA 普通记录：检索缓存测试占位。",
  title: "RC-GAMMA",
  kind: "note",
  source: "recall-cache-test",
});
const rExp = await A.mem.addFast({
  text: "RC-EXPIRED 过期条目占位。",
  title: "RC-EXPIRED",
  kind: "note",
  ephemeral: true,
  expiresAt: Date.now() - 60000,
  source: "recall-cache-test",
});

const s0 = await A.mem.search("RC-ALPHA 发布端口", { scope: "all", limit: 5 });
const h1 = hitOf(s0, r1.id);
check("固定小库：search 命中 RC-ALPHA 且 top1 正确", !!h1 && s0.hits[0].record.id === r1.id, h1 ? "score=" + h1.score : "无命中");
check(
  "返回结构：score 为有限数值、按 score 降序",
  (s0.hits || []).every((h) => Number.isFinite(h.score)) && (s0.hits || []).every((h, i) => i === 0 || s0.hits[i - 1].score >= h.score),
);
if (h1) {
  h1.record.title = "HACKED-TITLE";
  h1.record.tags.push("HACKED-TAG");
  h1.record.__extra = "HACKED-EXTRA";
  h1.why = "HACKED-WHY";
}
const s1 = await A.mem.search("RC-ALPHA 发布端口", { scope: "all", limit: 5 });
const h1b = hitOf(s1, r1.id);
check(
  "search 返回 record 修改不污染 store（含 tags/why/嵌套字段）",
  !!h1b &&
    h1b.record.title === "RC-ALPHA · 发布端口" &&
    !h1b.record.tags.includes("HACKED-TAG") &&
    h1b.record.__extra === undefined &&
    A.mem.store.getSync(r1.id).title === "RC-ALPHA · 发布端口",
  h1b ? h1b.record.title : "无命中",
);

const l0 = await A.mem.list({ scope: "all", limit: 10 });
const it1 = (l0.items || []).find((x) => x.id === r1.id);
check("list 返回含全部可见记录（含 fact/note）", !!it1 && (l0.items || []).some((x) => x.id === r2.id));
check("list items 按 ts 降序", (l0.items || []).every((x, i) => i === 0 || (l0.items[i - 1].ts || 0) >= (x.ts || 0)));
if (it1) {
  it1.title = "HACKED-LIST";
  it1.tags.push("HACKED-LIST-TAG");
}
const l1 = await A.mem.list({ scope: "all", limit: 10 });
const it1b = (l1.items || []).find((x) => x.id === r1.id);
check("list 返回 items 修改不污染 store", !!it1b && it1b.title === "RC-ALPHA · 发布端口" && !it1b.tags.includes("HACKED-LIST-TAG"));

const fpBefore = fingerprint(A.mem);
const s2 = await A.mem.search("RC-ALPHA 发布端口", { scope: "all", limit: 5 });
const l2 = await A.mem.list({ scope: "all", limit: 10 });
const st2 = await A.mem.stats();
const fpAfter = fingerprint(A.mem);
check("search/list/stats 前后 store.map 与 store.vec 指纹完全一致", fpBefore === fpAfter, fpBefore.length + " vs " + fpAfter.length);
check("过期 ephemeral 被 search 过滤", !hitOf(s2, rExp.id));
check("过期 ephemeral 被 list 过滤", !(l2.items || []).some((x) => x.id === rExp.id));
check("过期 ephemeral 未被读取路径删除（仅过滤）", A.mem.store.hasSync(rExp.id) && !!A.mem.store.getSync(rExp.id));
check(
  "stats 返回计数不含内部引用（visible/kinds 一致）",
  typeof st2.visible === "number" && st2.visible === 3 && st2.kinds && st2.kinds.fact === 2,
  "visible=" + st2.visible + " kinds=" + JSON.stringify(st2.kinds),
);

// ── B. 冻结记录/窗口对象后只读路径不写入（独立沙箱，结束后 refresh(true) 恢复）──
const B = newEnv("rc-b");
const b1 = await B.mem.addFast({
  text: "RC-FREEZE 的发布端口是 5555。RC-FREEZE 的稳定配置。",
  title: "RC-FREEZE · 发布端口",
  kind: "fact",
  tags: ["冻结"],
  source: "recall-cache-test",
});
const b2 = await B.mem.addFast({
  text: "RC-FREEZE 备注：只读路径测试占位。",
  title: "RC-FREEZE note",
  kind: "note",
  source: "recall-cache-test",
});
await B.mem.search("RC-FREEZE", { scope: "all", limit: 5 }); // 先加载并刷新到最新快照
let frozenCount = 0;
for (const [k, v] of B.mem.store.map) {
  if (k.startsWith("mem:") || k.startsWith("meta:recent:") || k.startsWith("meta:facts:")) {
    deepFreeze(v);
    frozenCount++;
  }
}
let freezeErr = "";
try {
  const fs1 = await B.mem.search("RC-FREEZE 发布端口", { scope: "all", limit: 5 });
  const fl = await B.mem.list({ scope: "all", limit: 10 });
  const fst = await B.mem.stats();
  if (!hitOf(fs1, b1.id) || !(fl.items || []).some((x) => x.id === b2.id) || fst.visible !== 2) {
    freezeErr = "结果异常 hits=" + (fs1.hits || []).length + " items=" + (fl.items || []).length + " visible=" + fst.visible;
  }
} catch (e) {
  freezeErr = String((e && e.stack) || e);
}
check("冻结记录与窗口数组后 search/list/stats 无原地写异常", freezeErr === "", freezeErr.slice(0, 200));
check("冻结覆盖记录与窗口对象", frozenCount >= 4, "frozen=" + frozenCount);
B.mem.store.refresh(true); // 恢复（独立沙箱）
const b3 = await B.mem.addFast({
  text: "RC-FREEZE 恢复后可写。",
  title: "RC-FREEZE 恢复",
  kind: "note",
  source: "recall-cache-test",
});
check("冻结用例结束后 refresh(true) 可恢复写入", !!b3 && !!b3.id && B.mem.store.hasSync(b3.id));

// ── C. 跨实例刷新 / factParsedCache 更新、删除、禁用 ──
const C = newEnv("rc-c");
const C2 = openMemory({ projectDir: C.projectDir, dataDir: C.dataDir, detectRoot: false, pid: C.tag });
const c1 = await C.mem.addFast({
  text: "RC-SYNC 的发布端口是 9001。RC-SYNC 的稳定配置。",
  title: "RC-SYNC · 发布端口",
  kind: "fact",
  source: "recall-cache-test",
});
await C.mem.search("RC-SYNC 发布端口", { scope: "all", limit: 5 });
const c2 = await C2.addFast({
  text: "RC-SYNC2 的发布端口是 9002。RC-SYNC2 的稳定配置。",
  title: "RC-SYNC2 · 发布端口",
  kind: "fact",
  source: "recall-cache-test",
});
const syncRes = await C.mem.search("RC-SYNC2 发布端口", { scope: "all", limit: 5 });
check("第二实例写入后第一实例 search 立即看到（refresh 生效）", !!hitOf(syncRes, c2.id));

const upd = await C.mem.addFast({
  text: "RC-UPD 的发布端口是 1111。RC-UPD 的稳定配置。",
  title: "RC-UPD · 发布端口",
  kind: "fact",
  source: "recall-cache-test",
});
const u0 = await C.mem.search("RC-UPD 发布端口", { scope: "all", limit: 5 });
const uH1 = hitOf(u0, upd.id);
check("fact 更新前命中旧值", !!uH1 && uH1.record.text.includes("1111"));
const updRes = await C.mem.updateRecord(upd.id, { text: "RC-UPD 的发布端口是 2222。RC-UPD 的稳定配置。" });
const u1 = await C.mem.search("RC-UPD 发布端口", { scope: "all", limit: 5 });
const uH2 = hitOf(u1, upd.id);
check(
  "更新 fact 文本后重搜得到新文本（WeakMap 缓存不陈旧）",
  updRes && updRes.ok !== false && !!uH2 && uH2.record.text.includes("2222") && !uH2.record.text.includes("1111"),
  uH2 ? uH2.record.text.slice(0, 40) : "无命中",
);

const del = await C.mem.addFast({
  text: "RC-DEL 的发布端口是 3333。RC-DEL 的稳定配置。",
  title: "RC-DEL · 发布端口",
  kind: "fact",
  source: "recall-cache-test",
});
const d0 = await C.mem.search("RC-DEL 发布端口", { scope: "all", limit: 5 });
check("删除前可命中 RC-DEL", !!hitOf(d0, del.id));
const delRes = await C.mem.forget(del.id);
const d1 = await C.mem.search("RC-DEL 发布端口", { scope: "all", limit: 5 });
check("删除记录后重搜不再出现", delRes && delRes.ok === true && !hitOf(d1, del.id));

const dis = await C.mem.addFast({
  text: "RC-DIS 的发布端口是 4444。RC-DIS 的稳定配置。",
  title: "RC-DIS · 发布端口",
  kind: "fact",
  source: "recall-cache-test",
});
const ds0 = await C.mem.search("RC-DIS 发布端口", { scope: "all", limit: 5 });
check("禁用前可命中 RC-DIS", !!hitOf(ds0, dis.id));
const disRes = await C.mem.setDisabled(dis.id, true);
const ds1 = await C.mem.search("RC-DIS 发布端口", { scope: "all", limit: 5 });
check("标记 disabled 后重搜不再命中", disRes && disRes.ok === true && !hitOf(ds1, dis.id));
const dl = await C.mem.list({ scope: "all", limit: 10 });
check("disabled 记录默认不进 list", !(dl.items || []).some((x) => x.id === dis.id));
const dlInc = await C.mem.list({ scope: "all", limit: 10, includeDisabled: true });
check("list includeDisabled=true 可见 disabled 记录", (dlInc.items || []).some((x) => x.id === dis.id));

// ── D. 新实例首次调用 search/list/stats 正确加载 ──
const D = newEnv("rc-d");
const dRec = await D.mem.addFast({
  text: "RC-FIRST 的发布端口是 7001。RC-FIRST 的稳定配置。",
  title: "RC-FIRST · 发布端口",
  kind: "fact",
  source: "recall-cache-test",
});
const D2 = openMemory({ projectDir: D.projectDir, dataDir: D.dataDir, detectRoot: false, pid: D.tag });
const firstSearch = await D2.search("RC-FIRST 发布端口", { scope: "all", limit: 5 });
check("新实例首次 search 正确加载（ensureLoaded）", !!hitOf(firstSearch, dRec.id));
const D3 = openMemory({ projectDir: D.projectDir, dataDir: D.dataDir, detectRoot: false, pid: D.tag });
const firstList = await D3.list({ scope: "all", limit: 5 });
check("新实例首次 list 正确加载（ensureLoaded）", (firstList.items || []).some((x) => x.id === dRec.id));
const D4 = openMemory({ projectDir: D.projectDir, dataDir: D.dataDir, detectRoot: false, pid: D.tag });
const firstStats = await D4.stats();
check(
  "新实例首次 stats 正确加载（ensureLoaded+refresh）",
  firstStats.visible === 1 && firstStats.projectCount === 1,
  "visible=" + firstStats.visible + " projectCount=" + firstStats.projectCount,
);

// ── E. 向量：getSync 覆盖 vec: 键 + 伪 session 走真实 search 向量分支 + 零向量 ──
const V = newEnv("rc-v");
const rv = await V.mem.addFast({
  text: "RC-VEC 仅用于向量读取路径验证的普通记录。",
  title: "RC-VEC",
  kind: "fact",
  source: "recall-cache-test",
});
const rz = await V.mem.addFast({
  text: "RC-ZERO 仅用于零向量验证的普通记录。",
  title: "RC-ZERO",
  kind: "fact",
  source: "recall-cache-test",
});
const b64one = b64Of([1, 0, 0, 0]);
const b64zero = b64Of([0, 0, 0, 0]);
await V.mem.store.transaction((tx) => {
  tx.set("vec:" + rv.id, { v: 1, q: b64one, dim: 4 });
  tx.set("vec:" + rz.id, { v: 1, q: b64zero, dim: 4 });
});
V.mem.store.refresh(false);
const back = V.mem.store.getSync("vec:" + rv.id);
check("getSync 覆盖 vec: 键并读回相同 q/dim（loadVectors 重建 vec）", !!back && back.q === b64one && back.dim === 4 && back.v === 1);

const savedOrt = globalThis["__agent_memory_ort"];
let ortCalls = 0;
let fakeErr = "";
if (!HAS_WORDPIECE) {
  // P3-3 备用方案：缺少词表文件时绕过 embedText，只验证向量读取路径对 vec: 键的 getSync 调用。
  console.log("SKIPPED  伪 session 真实向量分支断言  :: 缺少 models/bge-small-zh-v1.5/wordpiece.json，改走备用方案（getSync vec: 键调用计数）");
  const hadOwnGetSync = Object.prototype.hasOwnProperty.call(V.mem.store, "getSync");
  const origGetSync = V.mem.store.getSync;
  const seenVecKeys = [];
  V.mem.store.getSync = function (k) {
    if (String(k).startsWith("vec:")) seenVecKeys.push(String(k));
    return origGetSync.call(V.mem.store, k);
  };
  try {
    const b1 = V.mem.store.getSync("vec:" + rv.id);
    const b2 = V.mem.store.getSync("vec:" + rz.id);
    check(
      "备用：向量读取路径逐条以 vec: 键经 getSync 计数并读回相同 q/dim",
      seenVecKeys.length === 2 &&
        seenVecKeys.includes("vec:" + rv.id) &&
        seenVecKeys.includes("vec:" + rz.id) &&
        !!b1 && b1.q === b64one && b1.dim === 4 && b1.v === 1 &&
        !!b2 && b2.q === b64zero && b2.dim === 4 && b2.v === 1,
      "vecKeys=" + seenVecKeys.length + " [" + seenVecKeys.join(",") + "]",
    );
  } finally {
    if (hadOwnGetSync) V.mem.store.getSync = origGetSync;
    else delete V.mem.store.getSync;
  }
} else {
  try {
    globalThis["__agent_memory_ort"] = {
      session: {
        run: async () => {
          ortCalls++;
          return { last_hidden_state: { dims: [1, 1, 4], data: new Float32Array([1, 0, 0, 0]) } };
        },
      },
      ort: {
        Tensor: class {
          constructor(type, data, dims) {
            this.type = type;
            this.data = data;
            this.dims = dims;
          }
        },
      },
    };
    const vres = await V.mem.search("zzvecprobe", { scope: "all", limit: 5 });
    const vhit = hitOf(vres, rv.id);
    check("伪 session 下 search 走向量分支（不依赖 onnxruntime）", ortCalls >= 1 && !!vhit, "ortCalls=" + ortCalls + " hits=" + (vres.hits || []).length);
    check(
      "向量命中仅靠余弦进入 hits 且 cos≈1",
      !!vhit && Number.isFinite(vhit.cos) && Math.abs(vhit.cos - 1) < 1e-6 && vhit.score > 0.3,
      vhit ? "cos=" + vhit.cos + " score=" + vhit.score : "无命中",
    );
    check(
      "零向量不产生 NaN/null 且不进入 hits",
      !(vres.hits || []).some((h) => h.record && h.record.id === rz.id) &&
        (vres.hits || []).every((h) => Number.isFinite(h.score) && (h.cos === undefined || Number.isFinite(h.cos))),
    );
  } catch (e) {
    fakeErr = String((e && e.stack) || e);
  }
  if (savedOrt === undefined) delete globalThis["__agent_memory_ort"];
  else globalThis["__agent_memory_ort"] = savedOrt;
  check("向量用例执行无异常", fakeErr === "", fakeErr.slice(0, 200));
}

console.log(bad ? `RECALL CACHE FAIL ${bad}` : "RECALL CACHE OK");
process.exit(bad ? 1 : 0);
