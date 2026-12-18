// 1.5.6 B1：p0-bootstrap 兼容入口，实际走预制基线 apply（用户修改优先）。
import { applyBaseline } from "./p0-baseline.mjs";

export async function bootstrapP0(mem, { source = "template", dataDir } = {}) {
  const r = await applyBaseline(mem, { dataDir: dataDir || mem.dataDir, source });
  return {
    ok: r.ok,
    added: r.added,
    replaced: r.replaced,
    kept: r.kept,
    before: 0,
    after: 0,
    baseline: r,
  };
}
