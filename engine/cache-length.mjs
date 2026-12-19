// 分档基准的引擎入口：CLI / GUI / tools 共用，避免三处重复统计。
import { collectCacheRecs } from "./cache-audit.mjs";
import { summarizeByLength, judgeBuckets } from "./length-standard.mjs";

export async function benchAgent(agent, options = {}) {
  const got = await collectCacheRecs(agent, options);
  if (!got.ok) return { ok: false, agent, error: got.error };
  const buckets = summarizeByLength(got.recs);
  return { ok: true, agent, db: got.db, total: got.recs.length, buckets, judgement: judgeBuckets(buckets) };
}

export async function benchAll(options = {}) {
  const agents = ["opencode", "codex", "workbuddy", "pi", "loomy"];
  const out = {};
  for (const a of agents) out[a] = await benchAgent(a, options);
  return out;
}

export function formatLengthTable(result) {
  const lines = [];
  for (const [name, r] of Object.entries(result || {})) {
    if (!r || !r.ok) {
      lines.push(name + "：不可用（" + ((r && r.error) || "无数据") + "）");
      continue;
    }
    lines.push(name + "  samples=" + r.total + (r.db ? "  db=" + r.db : ""));
    lines.push("档位        n    稳态n   整体    稳态    P50     P95    中位未命中  中位P    判定");
    for (const b of r.buckets) {
      const c = (v) => (v === null || v === undefined ? "-" : String(v));
      lines.push(
        b.label.padEnd(11) +
          String(b.n).padStart(4) +
          String(b.steadyN).padStart(7) +
          c(b.overall).padStart(8) +
          c(b.steady).padStart(7) +
          c(b.p50).padStart(8) +
          c(b.p95).padStart(8) +
          c(b.medianMissTokens).padStart(10) +
          c(b.medianPrompt).padStart(9) +
          "  " + b.verdict + (b.verdict === "fail" ? "（标准 " + b.standard + "）" : ""),
      );
      if (b.models && b.models.length) {
        lines.push("          模型：" + b.models.map((m) => m.model + " n=" + m.n + " P50=" + m.p50).join(" | "));
      }
    }
    lines.push("判定：" + (r.judgement.pass ? "PASS" : "FAIL") + (r.judgement.insufficient.length ? "（样本不足：" + r.judgement.insufficient.map((x) => Number(x) / 1000 + "k").join(",") + "）" : ""));
  }
  return lines.join("\n");
}
