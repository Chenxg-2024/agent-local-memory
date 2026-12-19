// 1.5.3：重复动作/指令 → skill/规则草案；只生成草案，用户确认后才写入。
const SKIP = new Set(["iron", "rule", "p0", "p1", "distilled", "auto-capture", "p5", "p6"]);

function norm(text) {
  return String(text || "").toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 80);
}

export async function proposeSkills(mem, { min = 3, limit = 10 } = {}) {
  const groups = new Map();
  for (const [id, rec] of mem.store.map.entries()) {
    if (!id.startsWith("mem:") || !rec || typeof rec !== "object") continue;
    if (rec.ephemeral === true) continue;
    const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
    if (tags.some((t) => SKIP.has(t))) continue;
    const key = norm(rec.title || rec.text);
    if (!key || key.length < 6) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id, title: rec.title || "", text: String(rec.text || "").slice(0, 200), tags });
  }
  const drafts = [];
  for (const [key, items] of groups) {
    if (items.length < Math.max(2, Number(min) || 3)) continue;
    drafts.push({
      name: key.slice(0, 40),
      trigger: "出现同类请求时",
      steps: ["读取最近同类记录", "按固定流程执行", "记录结果并复盘"],
      sources: items.slice(0, 10).map((x) => x.id),
      count: items.length,
      type: "skill-draft",
    });
    if (drafts.length >= limit) break;
  }
  return { ok: true, count: drafts.length, drafts };
}

export async function proposeRules(mem, { min = 3 } = {}) {
  const { drafts } = await proposeSkills(mem, { min });
  const rules = drafts.map((d) => ({
    text: "当出现「" + d.name + "」类请求时，按固定流程执行（待用户确认）",
    scope: "project",
    priority: 1,
    sources: d.sources,
  }));
  return { ok: true, count: rules.length, rules };
}
