// 1.4.7：不同上下文长度（4k/8k/16k/32k/64k/128k 字符）召回准确率验收。
// 每档 30 问，统计 top1/top5、时延 P95、项目域泄漏。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

const SIZES = [4096, 8192, 16384, 32768, 65536, 131072];
const PER_BUCKET = 30;
let failed = 0;
const rows = [];

function p95(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}

for (const size of SIZES) {
  const projectDir = mkdtempSync(join(tmpdir(), "am-rl-p-"));
  const dataDir = mkdtempSync(join(tmpdir(), "am-rl-d-"));
  const mem = openMemory({ projectDir, dataDir, detectRoot: false });

  const targets = [];
  const filler = "本档位用于验证长上下文注入召回，内容为无害占位说明。检索只应命中唯一编号，不应串档。";
  let chars = 0;
  let seq = 0;
  // 先放目标事实，再填满到指定字符数，保证目标分散在语料中。
  for (let i = 0; i < PER_BUCKET; i++) {
    seq++;
    const code = `RL${size}-${String(i + 1).padStart(2, "0")}`;
    const value = `值-${size}-${i + 1}`;
    const text = `${code} 的发布端口是 ${value}。这是 ${code} 的稳定配置，变更必须记录版本。`;
    const r = await mem.addFast({ text, title: `${code} · 发布端口`, kind: "fact", source: "recall-test" });
    targets.push({ id: r.id, code, value, text });
    chars += text.length;
    for (let k = 0; k < 4 && chars < size; k++) {
      seq++;
      const f = `FILL-${size}-${seq} ${filler} 占位 ${seq}。`;
      await mem.addFast({ text: f, kind: "note", source: "recall-test" });
      chars += f.length;
    }
  }
  while (chars < size) {
    seq++;
    const f = `FILL-${size}-${seq} ${filler} 占位 ${seq}。`;
    await mem.addFast({ text: f, kind: "note", source: "recall-test" });
    chars += f.length;
  }

  let top1 = 0;
  let top5 = 0;
  const lat = [];
  for (const t of targets) {
    const q = `${t.code} 的发布端口是什么？`;
    const t0 = performance.now();
    const res = await mem.search(q, { scope: "all", limit: 5 });
    lat.push(performance.now() - t0);
    const ids = (res.hits || []).map((h) => h.id || (h.record && h.record.id));
    if (ids[0] === t.id) top1++;
    if (ids.slice(0, 5).includes(t.id)) top5++;
  }
  const top1Rate = top1 / PER_BUCKET;
  const top5Rate = top5 / PER_BUCKET;
  const latency = p95(lat);

  // 项目域泄漏：另一个项目的同题事实不应返回。
  const otherProject = mkdtempSync(join(tmpdir(), "am-rl-other-"));
  const other = openMemory({ projectDir: otherProject, dataDir, detectRoot: false });
  await other.addFast({
    text: `LEAK-${size} 的发布端口是 泄漏值。这是 LEAK-${size} 的稳定配置。`,
    title: `LEAK-${size}`,
    kind: "fact",
    source: "recall-test",
  });
  const leak = await mem.search(`LEAK-${size} 的发布端口是什么？`, { scope: "project", limit: 5 });
  const leakHit = (leak.hits || []).some((h) => String(h.id || (h.record && h.record.id) || "").includes("leak"));
  // 由于同 dataDir 的其他项目记录在 project 域不会进入当前项目，按文本兜底判定。
  const leakTextHit = (leak.hits || []).some((h) => JSON.stringify(h).includes("LEAK-" + size));

  const pass = top1Rate >= 0.95 && top5Rate >= 0.99 && !leakHit && !leakTextHit && latency <= 100;
  if (!pass) failed++;
  rows.push({ size, records: seq, top1: (top1Rate * 100).toFixed(1), top5: (top5Rate * 100).toFixed(1), p95: latency.toFixed(2), leak: leakTextHit ? 1 : 0, pass: pass ? "PASS" : "FAIL" });
  mem.flush();
  other.flush();
}

console.log("长度档 | 记录数 | top1% | top5% | P95ms | 泄漏 | 判定");
for (const r of rows) {
  console.log(`${r.size} | ${r.records} | ${r.top1} | ${r.top5} | ${r.p95} | ${r.leak} | ${r.pass}`);
}
console.log(failed ? `RECALL LENGTHS FAIL ${failed}` : "RECALL LENGTHS OK");
process.exit(failed ? 1 : 0);
