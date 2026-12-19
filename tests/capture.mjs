// 1.5.3：P6 索引 / P5 摘要+证据 / 待验证 / 清理。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { captureTurn, verifyP5, cleanupExpired, captureStatus } from "../engine/capture.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-capture-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  const text = "本机默认端口是 8784，必须只在本机回环监听；测试前先备份。";
  const r = await captureTurn(mem, { text, sessionID: "s1", turn: 1 });
  check("capture 写入 P6/P5", r.ok && r.p6Id && r.p5Id, JSON.stringify(r));
  const st = await captureStatus(mem);
  check("状态 P5=1/P6=1/pending=1", st.p5 === 1 && st.p6 === 1 && st.pending === 1, JSON.stringify(st));
  const reject = await verifyP5(mem, r.p5Id, false);
  check("verify reject", reject.ok && reject.status === "rejected", JSON.stringify(reject));
  const accept = await verifyP5(mem, r.p5Id, true);
  check("verify accept → P4", accept.ok && accept.status === "promoted", JSON.stringify(accept));
  const p4 = mem.store.map.get(r.p5Id);
  check("accept 后 priority=4", Number(p4.priority) === 4, String(p4 && p4.priority));

  const old = await mem.add({ text: "过期 P5 条目", kind: "note", priority: 5, tags: ["p5"], expiresAt: Date.now() - 1000 });
  const clean = await cleanupExpired(mem);
  check("cleanup 删除过期 P5", clean.removed >= 1 && !mem.store.map.has(old.id), JSON.stringify(clean));
  mem.flush();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `CAPTURE FAIL ${fail}` : "CAPTURE OK");
process.exit(fail ? 1 : 0);
