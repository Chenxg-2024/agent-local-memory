// 1.4.7 会话域：scope=session + sessionID；跨会话零泄漏；P2/P3 不进入 rules()
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-sess-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-sess-proj-"));
const s1 = openMemory({ projectDir, dataDir, sessionID: "s1" });
const s2 = openMemory({ projectDir, dataDir, sessionID: "s2" });

const r = await s1.add({
  text: "本会话临时约定：回答先给结论，再列证据。",
  scope: "session",
  kind: "note",
  priority: 2,
  ephemeral: true,
  expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
});
check("写入 session 成功", !!r && r.skipped !== true, JSON.stringify({ id: r.id }));
const l1 = await s1.list({ scope: "session", limit: 20 });
const rec = l1.items.find((x) => x.id === r.id);
check("记录 scope=session 且带 sessionID", rec && rec.scope === "session" && rec.sessionID === "s1", rec && rec.scope + "/" + rec.sessionID);

const l2 = await s2.list({ scope: "session", limit: 20 });
check("s1 能看到自己的会话记忆", l1.items.some((x) => x.id === r.id), "n=" + l1.items.length);
check("s2 看不到 s1 的会话记忆", !l2.items.some((x) => x.id === r.id), "n=" + l2.items.length);

const q1 = await s1.search("结论 证据", { scope: "session", limit: 10 });
const q2 = await s2.search("结论 证据", { scope: "session", limit: 10 });
check("s1 检索命中会话记忆", q1.hits.some((h) => h.record.id === r.id), "hits=" + q1.hits.length);
check("s2 检索不命中会话记忆", !q2.hits.some((h) => h.record.id === r.id), "hits=" + q2.hits.length);

const rules1 = await s1.rules({ limit: 50 });
check("P2 会话记忆不进入 rules()", !rules1.some((x) => x.id === r.id), "rules=" + rules1.length);

// P0 全局铁律仍跨会话可见
const g = await s1.add({ text: "回复语言：一律中文。", scope: "global", kind: "fact", priority: 0 });
const rules2 = await s2.rules({ limit: 50 });
check("全局 P0 跨会话可见", rules2.some((x) => x.id === g.id), "rules=" + rules2.length);

s1.flush();
s2.flush();
console.log(fail === 0 ? "\nSESSION SCOPE OK" : "\nSESSION SCOPE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
