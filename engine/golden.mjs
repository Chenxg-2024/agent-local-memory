// 1.4.8 整改（T17/T18）：金标准任务框架 —— schema 校验 + 确定性判分 + Wilson 下限。
// 说明：本模块只提供“可执行框架”；任务集规模（≥50）另由 tests/golden/tasks 提供，未达标前不得记 T17 通过。
export const GOLDEN_MIN_TASKS = 50;

export function validateTasks(tasks) {
  const errs = [];
  if (!Array.isArray(tasks) || !tasks.length) errs.push("empty");
  const ids = new Set();
  for (const [i, t] of (tasks || []).entries()) {
    const tag = t && t.id ? t.id : "#" + i;
    if (!t || !t.id) errs.push(tag + " id");
    else if (ids.has(t.id)) errs.push(tag + " duplicate");
    else ids.add(t.id);
    if (!t || !t.prompt) errs.push(tag + " prompt");
    if (!t || !Array.isArray(t.constraints) || !t.constraints.length) errs.push(tag + " constraints");
    if (!t || !Array.isArray(t.mustRecall)) errs.push(tag + " mustRecall");
    if (!t || !Array.isArray(t.mustNotRecall)) errs.push(tag + " mustNotRecall");
    if (!t || !Array.isArray(t.subtasks)) errs.push(tag + " subtasks");
  }
  return { ok: errs.length === 0, errors: errs, count: Array.isArray(tasks) ? tasks.length : 0, meetsMin: Array.isArray(tasks) && tasks.length >= GOLDEN_MIN_TASKS };
}

/** 请求侧判分：TUC（约束可见率）、HA（衔接事实可见率）、precision、recall。 */
export function scoreTask(task, observed) {
  const obs = observed || {};
  const constraintIds = (task.constraints || []).map((c) => (typeof c === "string" ? c : c.id)).filter(Boolean);
  const visible = new Set(obs.visibleConstraintIds || []);
  const tuc = constraintIds.length ? constraintIds.filter((id) => visible.has(id)).length / constraintIds.length : 1;

  const facts = obs.subtaskFacts || {};
  let pairs = 0;
  let hitPairs = 0;
  for (const st of task.subtasks || []) {
    const seen = new Set(facts[st.id] || []);
    for (const f of st.requires || []) {
      pairs++;
      if (seen.has(f)) hitPairs++;
    }
  }
  const ha = pairs ? hitPairs / pairs : 1;

  const recalled = new Set(obs.recalledIds || []);
  const mustNot = new Set(task.mustNotRecall || []);
  const precision = recalled.size ? [...recalled].filter((id) => !mustNot.has(id)).length / recalled.size : 1;
  const must = task.mustRecall || [];
  const recall = must.length ? must.filter((id) => recalled.has(id)).length / must.length : 1;

  return { tuc, ha, precision, recall };
}

/** 零失败时事件率的 Wilson 95% 下限。 */
export function wilsonLower(k, n, z = 1.96) {
  if (!n || n < 0) return 0;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, (center - spread) / denom);
}

/** 达标判定：点估计 ≥ 目标，且 Wilson 下限 ≥ 目标 − 1 个百分点，且样本量 ≥ 最小样本。 */
export function verdict(metric, target, points, minSamples) {
  const lower = wilsonLower(points, points);
  const ok = points >= minSamples && metric >= target && lower >= target - 0.01;
  return { ok, lower, points, target, minSamples };
}
