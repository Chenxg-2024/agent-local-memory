// HTTP MCP 冒烟：拉起真实服务进程 → health → initialize → tools/list → add → search
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../engine/version.mjs";

const projectDir = mkdtempSync(join(tmpdir(), "am-http-p-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-http-d-"));
const engineDir = fileURLToPath(new URL("../engine/", import.meta.url));
let port = 0;

// --port 0：由系统分配可用端口，避免随机端口撞车导致偶发失败
const child = spawn(
  process.execPath,
  [join(engineDir, "mcp-http.mjs"), "--port", "0", "--project", projectDir, "--data-dir", dataDir],
  { cwd: engineDir },
);

const ready = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("server start timeout")), 8000);
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/listening on http:\/\/[^:]+:(\d+)\//);
    if (m) {
      port = Number(m[1]);
      clearTimeout(timer);
      resolve(true);
    }
  });
  child.stderr.on("data", (d) => process.stderr.write(d));
});
void ready;
if (!port) throw new Error("server 未返回实际端口");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

async function rpc(method, params, id) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: id ?? 1, method, params }),
  });
  return res.json();
}

const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
check("GET /health", health.ok === true, JSON.stringify(health));
check("health 版本与环境一致", health.version === VERSION, String(health.version));

const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} }, 1);
check("initialize 握手", init.result && init.result.serverInfo.name === "agent-memory", JSON.stringify(init.result && init.result.serverInfo));

const list = await rpc("tools/list", {}, 2);
check(
  "tools/list 18 个工具（含 memory_handoff / memory_skill_recall / memory_skill_read / memory_goal_get / ask / complete / cancel / reopen / resume）",
  list.result &&
    list.result.tools.length === 18 &&
    ["memory_handoff", "memory_skill_recall", "memory_skill_read", "memory_goal_get", "memory_goal_ask", "memory_goal_complete", "memory_goal_cancel", "memory_goal_reopen", "memory_goal_resume"].every((n) => list.result.tools.some((t) => t.name === n)),
  list.result && String(list.result.tools.length),
);

const add = await rpc("tools/call", { name: "memory_add", arguments: { text: "HTTP MCP 冒烟条目：端口 8765 是默认端口", q1: true, q2: true, q3: true } }, 3);
const addText = add.result && add.result.content && add.result.content[0].text;
check("memory_add 成功", !!addText && addText.includes("mem:"), addText && addText.slice(0, 60));

const search = await rpc("tools/call", { name: "memory_search", arguments: { query: "默认端口" } }, 4);
const searchText = search.result && search.result.content && search.result.content[0].text;
check("memory_search 命中", !!searchText && searchText.includes("8765"), searchText && searchText.slice(0, 60));

// 并发两个请求（同一进程）
const [r1, r2] = await Promise.all([
  rpc("tools/call", { name: "memory_list", arguments: { limit: 5 } }, 5),
  rpc("tools/call", { name: "memory_stats", arguments: {} }, 6),
]);
check("HTTP 并发请求正常", !!r1.result && !!r2.result, "list=" + !!r1.result + " stats=" + !!r2.result);

// --- security: Origin / Host / token ---
const goodOrigin = `http://127.0.0.1:${port}`;
const rpcWithOrigin = async (origin, body) => {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body),
  });
  return { status: res.status, acao: res.headers.get("access-control-allow-origin"), json: await res.json().catch(() => null) };
};

const okOrigin = await rpcWithOrigin(goodOrigin, { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
check("同源 Origin 允许且回显 ACAO", okOrigin.status === 200 && okOrigin.acao === goodOrigin, `status=${okOrigin.status} acao=${okOrigin.acao}`);

const badOrigin = await rpcWithOrigin("http://evil.example", { jsonrpc: "2.0", id: 8, method: "tools/list", params: {} });
check("外部 Origin 被拒（403，无 ACAO）", badOrigin.status === 403 && !badOrigin.acao, `status=${badOrigin.status} acao=${badOrigin.acao}`);

const preflight = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "OPTIONS", headers: { origin: "http://evil.example" } });
check("外部 Origin 预检被拒", preflight.status === 403 && !preflight.headers.get("access-control-allow-origin"), "status=" + preflight.status);

const http = await import("node:http");
const badHostStatus = await new Promise((resolve) => {
  const req = http.request(
    { host: "127.0.0.1", port, path: "/health", method: "GET", headers: { host: "evil.example" } },
    (res) => {
      res.resume();
      resolve(res.statusCode);
    },
  );
  req.on("error", () => resolve(0));
  req.end();
});
check("伪造 Host 被拒（DNS rebinding）", badHostStatus === 403, "status=" + badHostStatus);

// token server（同样让系统分配端口）
let port2 = 0;
const child2 = spawn(
  process.execPath,
  [join(engineDir, "mcp-http.mjs"), "--port", "0", "--project", projectDir, "--data-dir", dataDir, "--token", "test-token-123"],
  { cwd: engineDir },
);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("token server start timeout")), 8000);
  let buf = "";
  child2.stdout.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/listening on http:\/\/[^:]+:(\d+)\//);
    if (m) {
      port2 = Number(m[1]);
      clearTimeout(timer);
      resolve(true);
    }
  });
});
if (!port2) throw new Error("token server 未返回实际端口");
const noAuth = await fetch(`http://127.0.0.1:${port2}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
});
check("令牌缺失被拒（401）", noAuth.status === 401, "status=" + noAuth.status);
const withAuth = await fetch(`http://127.0.0.1:${port2}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer test-token-123" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} }),
});
check("正确令牌放行", withAuth.status === 200, "status=" + withAuth.status);
const h2 = await fetch(`http://127.0.0.1:${port2}/health`).then((r) => r.json());
check("token 模式 health 不回显项目路径", h2.ok === true && !h2.projectDir, JSON.stringify(h2));
child2.kill();

child.kill();
console.log(fail === 0 ? "\nHTTP MCP SMOKE OK" : "\nHTTP MCP SMOKE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);