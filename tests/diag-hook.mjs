// 诊断 hook 召回：直接调用引擎 search，打印 hits 的 score/cos/priority。
import { openMemory } from "../engine/memory-engine.mjs";
import { homedir } from "node:os";
import { join } from "node:path";

// 诊断脚本：默认当前用户数据目录，可用参数覆盖；不写死作者机器。
const dataDir = process.argv[2] || join(homedir(), ".agent-memory");
const projectDir = process.argv[3] || process.cwd();
const mem = openMemory({
  projectDir,
  dataDir,
  detectRoot: false,
});
for (const q of ["评审报告 写法 是什么", "先报问题点 是什么意思"]) {
  const r = await mem.search(q, { limit: 8 });
  console.log("== " + q + " hits=" + (r.hits || []).length);
  for (const h of (r.hits || []).slice(0, 6)) {
    console.log(
      JSON.stringify({
        title: String(h.record && h.record.title).slice(0, 24),
        score: h.score,
        cos: h.cos,
        kind: h.record && h.record.kind,
        p: h.record && h.record.priority,
      }),
    );
  }
}
