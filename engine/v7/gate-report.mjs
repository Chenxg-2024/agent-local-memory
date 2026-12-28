// v7 B4 quality-gate regression report (author test target, NOT a hard user metric).
import { evaluate } from "./quality-gate.mjs";

const base = (text, over = {}) => ({ agent: "opencode", session: "gate-report", turn: 1, eventTs: "2026-12-24T00:00:00Z", source: "prod", project: "pj_gate_report", text, provenance: "user_quote", ...over });

export const RANDOM_JUNK_4 = [
  '这是随机数据，只回复 OK `<file name="big64.txt">`',
  "Artificial intelligence is changing software development",
  "TODO",
  "测试数据 Lorem ipsum dolor sit amet",
];
export const SHORT_FRAGMENTS_22 = ["统一", "好的", "继续", "OK", "行", "是的", "收到", "嗯", "测试", "差不多", "可以", "看看", "先这样", "对", "没问题", "完成", "是的吧", "一样", "同上", "可以可以", "赞", "嗯嗯"];

export function runGateRegression(samples, opts = {}) {
  const now = opts.now || Date.parse("2026-12-26T00:00:00Z");
  const rows = (samples || []).map((text, i) => { const e = evaluate(base(text), { now }); return { i, text, decision: e.decision, rule: e.rule, route: e.route, reasons: e.reasons }; });
  const byRule = {};
  for (const r of rows) { const k = r.rule || r.decision; byRule[k] = (byRule[k] || 0) + 1; }
  return { total: rows.length, rejected: rows.filter((r) => r.decision === "REJECT").length, isolated: rows.filter((r) => r.decision === "ISOLATE").length, merged: rows.filter((r) => r.decision === "MERGE").length, flagged: rows.filter((r) => r.decision === "FLAG").length, accepted: rows.filter((r) => r.decision === "ACCEPT").length, byRule, rows };
}
export function buildGateReport(opts = {}) {
  const junk = runGateRegression(opts.junk || RANDOM_JUNK_4, opts);
  const fragments = runGateRegression(opts.fragments || SHORT_FRAGMENTS_22, opts);
  return { schema: "alm.v7.gate-report/1", generatedAt: new Date(opts.now || Date.now()).toISOString(), junk, fragments, note: "作者自定测试目标；拦截结果出报告，不作硬指标" };
}
export function sampleCandidatePrecision(candidates, labels) {
  const set = new Set(labels || []);
  const list = (candidates || []).map((c) => ({ id: c.id, label: set.has(c.id) }));
  const total = list.length; const hits = list.filter((x) => x.label).length;
  return { total, hits, precision: total ? Number((hits / total).toFixed(3)) : 0, items: list };
}
