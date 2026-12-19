// 最小计时探针：定位召回评测的慢点（open/add/search/vec/embed）。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { __olmTestHooks as h } from "../local-memory.ts";

const t0 = Date.now();
const mark = (label) => console.log(label + " +" + (Date.now() - t0) + "ms");

const projectDir = mkdtempSync(join(tmpdir(), "am-probe-p-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-probe-d-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });
mark("open");

await mem.add({ title: "发布端口", text: "发布端口是 8080，变更需登记。", kind: "fact", scope: "global", source: "probe" });
mark("add1");

for (let i = 0; i < 9; i++) {
  await mem.add({ title: "主题" + i, text: "主题" + i + " 的说明内容，固定值 V" + i + "。", kind: "fact", scope: "global", source: "probe" });
}
mark("add10");

const st = await mem.stats();
mark("stats vecIndexed=" + st.vecIndexed + " ready=" + st.vecReady);

const r = await mem.search("发布端口是什么", { limit: 5, scope: "all" });
mark("search hits=" + (r.hits || []).length);

const ok = await h.loadVecRuntime();
mark("vecRuntime=" + ok);
const v = await h.embedText("发布端口是什么");
mark("embed dim=" + (v && v.length));
mem.flush();
