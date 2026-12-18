// 冷读审计（只读）：从 OpenCode 会话库统计异常冷读。
// 口径与 engine/coldread.mjs / REVIEW-1.4.8 整改 / UPGRADE-SPEC U-26 一致。
// 用法：node tools/coldread-audit.mjs [--days 30] [--json] [--strict]
//   --strict：沿用旧口径，要求 abnormal=0 且 hotToCold=0；失败退出码 1。
//   默认：拆分口径，插件侧只考核 P0 段是否漂移；宿主 system 变化与 provider 缓存未命中单列。
// 只读打开 sqlite；不输出消息正文、标题、路径。
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classify, readRows, defaultDbPath, RULE } from "../engine/coldread.mjs";
import { loadSystemChanges, annotateEvents, splitSummary } from "../engine/coldread-split.mjs";

export { classify, readRows, RULE, loadSystemChanges, annotateEvents, splitSummary };

// 归因函数已移到 engine/coldread-split.mjs，tools 仅复用，避免两套口径漂移。

const SELF = fileURLToPath(import.meta.url).replace(/\\/g, "/").toLowerCase();
const ENTRY = process.argv[1] ? process.argv[1].replace(/\\/g, "/").toLowerCase() : "";
if (ENTRY && ENTRY === SELF) {
  const argv = process.argv.slice(2);
  const days = Number((argv[argv.indexOf("--days") + 1] || "30").replace(/\D/g, "")) || 30;
  const strictMode = argv.includes("--strict");
  const r = classify(readRows(defaultDbPath(), days));
  const sys = loadSystemChanges();
  const events = annotateEvents(r.events, sys.changes);

  const split = {
    available: sys.available,
    pluginSystemDrift: events.filter((e) => e.split === "plugin-system-drift").length,
    hostSystemChange: events.filter((e) => e.split === "host-system-change").length,
    providerCacheMiss: events.filter((e) => e.split === "provider-cache-miss").length,
    other: events.filter((e) => e.split === "other").length,
  };
  const strict = { ok: r.totals.abnormal === 0 && r.totals.hotToCold === 0 };
  const pluginSide = { ok: sys.available && split.pluginSystemDrift === 0, ...split };

  if (argv.includes("--json")) {
    console.log(JSON.stringify({
      windowDays: days,
      ...r,
      events: events.slice(-30),
      split,
      strict,
      pluginSide,
    }, null, 2));
  } else {
    console.log("冷读审计（最近 " + days + " 天，只读）");
    console.log("  轮数 " + r.totals.n + " / 命中率 " + r.totals.hitPct + "%");
    console.log("  异常冷读 " + r.totals.abnormal + " 次；真实冷读 " + r.totals.realCold + " / compact 后 " + r.totals.compactCold + " / 模型切换 " + r.totals.modelSwitchCold + " / 长上下文 " + r.totals.longContext + " / 前缀变化 " + r.totals.prefixChanged + "；上热下冷 " + r.totals.hotToCold);
    for (const [k, v] of Object.entries(r.buckets)) console.log("  " + k + "：n=" + v.n + " 冷读=" + v.cold + "（" + v.coldRatePct + "%）");
    console.log("  拆分口径：插件 system 漂移 " + split.pluginSystemDrift + " / 宿主 system 变化 " + split.hostSystemChange + " / provider 缓存未命中 " + split.providerCacheMiss + " / 其他 " + split.other);
    console.log("  严格口径：" + (strict.ok ? "通过" : "未通过") + "（异常 " + r.totals.abnormal + "/上热下冷 " + r.totals.hotToCold + "）");
    console.log("  插件侧：" + (pluginSide.ok ? "通过（P0 段哈希恒定）" : "未通过或不可判定"));
    if (!strictMode && !strict.ok) console.log("  注意：拆分口径仅表示插件侧通过；整体严格口径仍未通过。");
  }

  const fail = strictMode ? !strict.ok : !pluginSide.ok;
  if (fail) process.exit(1);
}
