// 1.5.5 冷读归因：只有 system P0 段哈希变化才算插件故障漂移。
import { annotateEvents, splitSummary } from "../engine/coldread-split.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const events = [
  { at: "2026-12-11T00:00:00.000Z", longContext: false, prefixChanged: false },
  { at: "2026-12-11T00:00:10.000Z", longContext: false, prefixChanged: false },
  { at: "2026-12-11T00:00:20.000Z", longContext: true, prefixChanged: false },
  { at: "2026-12-11T00:00:30.000Z", longContext: false, prefixChanged: false },
];
const system = {
  available: true,
  changes: [
    { at: "2026-12-11T00:00:01.000Z", session: "a", p0Changed: true, p0Sha: "p0-a", segmentLens: [10] },
    { at: "2026-12-11T00:00:11.000Z", session: "a", p0Changed: false, p0Sha: "p0-a", segmentLens: [10] },
  ],
};
const s = splitSummary(events, system);
check("P0 段变化归插件漂移", s.pluginSystemDrift === 1, JSON.stringify(s));
check("非 P0 system 变化归宿主", s.hostSystemChange === 1);
check("无 system 匹配的长上下文归 provider", s.providerCacheMiss === 1);
check("无 system 匹配的普通冷读归 other", s.other === 1);

const noMatch = splitSummary([{ at: "2026-12-11T01:00:00.000Z", longContext: false, prefixChanged: false }], { available: true, changes: [] });
check("无 system 匹配不误报插件", noMatch.pluginSystemDrift === 0 && noMatch.other === 1);

const unavailable = splitSummary(events, { available: false, changes: [] });
check("无 system-observe 时不可判定", unavailable.available === false);

const onlyHost = annotateEvents([{ at: "2026-12-11T00:00:10.000Z" }], system.changes);
check("只有 P0 变化才标 plugin-system-drift", onlyHost[0].split === "host-system-change");

console.log("");
if (fail) {
  console.log("COLDREAD SPLIT FAIL(" + fail + ")");
  process.exit(1);
}
console.log("COLDREAD SPLIT OK(" + pass + ")");
process.exit(0);
