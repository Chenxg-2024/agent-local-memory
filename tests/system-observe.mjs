// T01：常驻 system 观测 —— 每轮记录结构、变化时留全文、绝不改动请求。
// 全部在临时目录内完成，不碰真实数据目录、不调模型。
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { __olmTestHooks as h } from "../local-memory.ts";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sha = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 12);

check("observeRound 已导出", typeof h.observeRound === "function");

if (typeof h.observeRound === "function") {
  const dir = mkdtempSync(join(tmpdir(), "am-observe-"));
  const mk = (text) => ({ sessionID: "sess-1", agent: "build", system: [{ type: "text", text }], messages: [{ role: "user", content: "q" }] });
  const e1 = mk("SYS-A");
  const before = sha(e1);
  h.observeRound(e1, { dir });
  check("观测不修改请求", sha(e1) === before);
  h.observeRound(e1, { dir });
  const e2 = mk("SYS-B");
  h.observeRound(e2, { dir });
  const log = join(dir, "system-observe.jsonl");
  const lines = readFileSync(log, "utf8").trim().split("\n").map((x) => JSON.parse(x));
  check("每轮一行（缺记率 0）", lines.length === 3, "lines=" + lines.length);
  check("结构含段哈希与总哈希", lines[0].systemSha && Array.isArray(lines[0].segments) && lines[0].segments[0].sha);
  check("第二轮标记未变", lines[1].changed === false);
  check("第三轮标记变化", lines[2].changed === true && lines[2].prevSha && lines[2].prevSha !== lines[2].systemSha);
  const changeDir = join(dir, "system-observe-changes");
  const files = readdirSync(changeDir);
  check("变化时留全文", files.length >= 1 && JSON.stringify(JSON.parse(readFileSync(join(changeDir, files[0]), "utf8"))).includes("SYS-B"));
  check("观测记录不含消息正文", !JSON.stringify(lines).includes('"q"'));

  // 会话隔离：另一个会话第一轮不应被标记为“变化”
  const other = { sessionID: "sess-2", agent: "build", system: [{ type: "text", text: "SYS-C" }], messages: [{ role: "user", content: "z" }] };
  h.observeRound(other, { dir });
  const lines2 = readFileSync(log, "utf8").trim().split("\n").map((x) => JSON.parse(x));
  check("不同会话互不比较", lines2[3].changed === false);
}

console.log(fail ? "SYSTEM OBSERVE FAIL(" + fail + ")" : "SYSTEM OBSERVE OK");
process.exit(fail ? 1 : 0);
