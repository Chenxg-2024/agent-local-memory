// v0.4 协议验收只读探针：GET /health 状态判定 + 可选 --deep 仅做 MCP initialize/tools/list（不调用业务工具、不写文件）。
// 用法：node tools/probe-mcp-plugin.mjs [--id plugin-glm] [--deep] [--data-dir DIR] [--json]
import { resolveDataDir } from "../engine/paths.mjs";
import { probePlugin } from "../engine/mcp-plugins.mjs";

function parseArgs(argv) {
  const out = { id: "plugin-glm", deep: false, json: false, dataDir: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--deep") out.deep = true;
    else if (a === "--json") out.json = true;
    else if (a === "--id" && argv[i + 1]) out.id = argv[++i];
    else if (a === "--data-dir" && argv[i + 1]) out.dataDir = argv[++i];
    else if (!a.startsWith("--") && out.id === "plugin-glm") out.id = a;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const dd = resolveDataDir(args.dataDir || undefined);
let r;
try {
  r = await probePlugin(dd, args.id, { deep: args.deep, timeoutMs: 1500 });
  r.dataDir = dd;
  if (!r.id) r.id = args.id;
} catch (e) {
  r = { ok: false, state: "unknown", id: args.id, dataDir: dd, checks: [], error: String((e && e.message) || e) };
}
if (args.json) {
  console.log(JSON.stringify(r, null, 2));
} else {
  console.log(`MCP probe ${r.id || args.id}：state=${r.state} ok=${r.ok ? "true" : "false"} dataDir=${dd}`);
  for (const c of r.checks || []) console.log(`  [${c.ok ? "OK" : (c.warning ? "WARN" : "FAIL")}] ${c.name}${c.detail ? " :: " + c.detail : ""}`);
  if (r.error) console.log("  error=" + r.error);
  if (r.deepProbe) console.log("  deep=" + JSON.stringify({ ok: r.deepProbe.ok, toolCount: r.deepProbe.toolCount || 0, error: r.deepProbe.error || "" }));
}
process.exit(r.ok === true ? 0 : 2);
