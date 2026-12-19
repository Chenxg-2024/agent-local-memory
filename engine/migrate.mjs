// 1.5.12 B 方案：P6 已是合法层级；仅旧 P7–P9（>6）迁 P6 + legacy-low/archived。旧 1.5.3 口径兼容（ng ≥6 改为 >6）。
export async function migrateOldPriorities(mem, { apply = false, now = Date.now() } = {}) {
  // 独立工具/未预热 store 时先加载，避免读到空 map（dry-run 误报 0 条）。
  try {
    mem.store.refresh(true);
  } catch {}
  const rows = [];
  for (const [id, rec] of mem.store.map.entries()) {
    if (!id.startsWith("mem:") || !rec || typeof rec !== "object") continue;
    const p = Number(rec.priority);
    if (!Number.isFinite(p) || p <= 6) continue;
    const tags = Array.isArray(rec.tags) ? rec.tags : [];
    rows.push({ id, from: p, to: 6, title: String(rec.title || "").slice(0, 60), legacy: p >= 7 || tags.includes("legacy-low") });
  }
  let migrated = 0;
  if (apply) {
    await mem.store.transaction((tx) => {
      for (const row of rows) {
        const rec = tx.get(row.id);
        if (!rec) continue;
        const tags = Array.isArray(rec.tags) ? rec.tags : [];
        const nextTags = [...new Set([...tags, "legacy-low", row.from >= 7 ? "archived" : "p6"])];
        tx.set(row.id, { ...rec, priority: 6, tags: nextTags, migratedAt: now });
        migrated++;
      }
    });
  }
  return { ok: true, dryRun: !apply, total: rows.length, migrated, rows: rows.slice(0, 50) };
}
