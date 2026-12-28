// 1.5.6 B1：p0-bootstrap 兼容入口，实际走预制基线 apply（用户修改优先）。
import { applyBaseline } from "./p0-baseline.mjs";

export async function bootstrapP0(mem, { source = "template", dataDir } = {}) {
  const r = await applyBaseline(mem, { dataDir: dataDir || mem.dataDir, source });
  const gate = r.code === "P0_UPGRADE_CONFIRM_REQUIRED" || r.code === "P0_BASELINE_ALREADY_APPLIED";
  return {
    ok: r.ok || gate,
    skipped: gate,
    warning: r.code === "P0_UPGRADE_CONFIRM_REQUIRED" ? r.error : "",
    added: gate ? [] : r.added,
    replaced: gate ? [] : r.replaced,
    kept: r.kept,
    before: 0,
    after: 0,
    baseline: r,
  };
}
