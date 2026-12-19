// 1.5.3 安全批：MCP memory_add 必须过三问/3000/内容闸门。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatcher } from "../engine/mcp-core.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const parse = (r) => {
  try {
    return JSON.parse(r.content[0].text);
  } catch {
    return {};
  }
};

const dir = mkdtempSync(join(tmpdir(), "am-mcp-gate-"));
try {
  const d = createDispatcher({ projectDir: join(dir, "proj"), dataDir: join(dir, "data") });
  const noQ = await d.callTool("memory_add", { text: "测试记忆内容", q1: false, q2: true, q3: true });
  check("MCP 缺三问拒绝", noQ.isError === true && parse(noQ).code === "MEMORY_GATE_Q", JSON.stringify(parse(noQ)));
  const long = "汉".repeat(3001);
  const longR = await d.callTool("memory_add", { text: long, q1: true, q2: true, q3: true });
  check("MCP 超 3000 拒绝", longR.isError === true && parse(longR).code === "MEMORY_MAX", JSON.stringify(parse(longR)));
  const asset = await d.callTool("memory_add", { text: "脚本在 docs/secret.md 里", q1: true, q2: true, q3: true });
  check("MCP 资产路径拒绝", asset.isError === true && parse(asset).code === "MEMORY_ASSET", JSON.stringify(parse(asset)));
  const strata = await d.callTool("memory_add", { text: "保留 strata.exe 的具体路径", q1: true, q2: true, q3: true });
  check("MCP strata.exe 仍拒绝", strata.isError === true && parse(strata).code === "MEMORY_ASSET", JSON.stringify(parse(strata)));
  const p0 = await d.callTool("memory_add", { text: "稳定事实", q1: true, q2: true, q3: true, priority: 0 });
  check("MCP priority 0 拒绝", p0.isError === true && parse(p0).code === "MCP_PRIORITY", JSON.stringify(parse(p0)));
  const ok = await d.callTool("memory_add", { text: "本机默认端口是 8784", q1: true, q2: true, q3: true });
  check("MCP 正常写入", ok.isError !== true && parse(ok).id, JSON.stringify(parse(ok)).slice(0, 80));
  d.syncAll();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `MCP GATE FAIL ${fail}` : "MCP GATE OK");
process.exit(fail ? 1 : 0);
