// MCP server 冒烟：拉起真实子进程，走 initialize → tools/list → tools/call(add/search)
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = mkdtempSync(join(tmpdir(), "am-mcp-"));
const engineDir = fileURLToPath(new URL("../engine/", import.meta.url));
const child = spawn(process.execPath, [join(engineDir, "mcp-server.mjs"), "--project", projectDir], {
  cwd: engineDir,
});

let buffer = "";
const pending = new Map();
child.stdout.on("data", (d) => {
  buffer += d.toString();
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout: " + method)), 8000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
check("initialize 握手", init.result && init.result.serverInfo.name === "agent-memory", JSON.stringify(init.result && init.result.serverInfo));

const list = await rpc("tools/list", {});
check("tools/list 返回 18 个工具（含 memory_handoff、F3 memory_skill_recall/memory_skill_read、T402 memory_goal_get、T404 memory_goal_ask/complete/cancel/reopen/resume）", list.result && list.result.tools.length === 18 && ["memory_handoff", "memory_skill_recall", "memory_skill_read", "memory_goal_get", "memory_goal_ask", "memory_goal_complete", "memory_goal_cancel", "memory_goal_reopen", "memory_goal_resume"].every((n) => list.result.tools.some((t) => t.name === n)), list.result && list.result.tools.map((t) => t.name).join(","));

const add = await rpc("tools/call", {
  name: "memory_add",
  arguments: { text: "MCP 冒烟：记忆引擎的向量维度是 512", kind: "note", q1: true, q2: true, q3: true },
});
const addText = add.result && add.result.content && add.result.content[0].text;
check("memory_add 成功", !!addText && addText.includes("mem:"), addText && addText.slice(0, 80));

const search = await rpc("tools/call", {
  name: "memory_search",
  arguments: { query: "向量维度" },
});
const searchText = search.result && search.result.content && search.result.content[0].text;
check("memory_search 命中", !!searchText && searchText.includes("512"), searchText && searchText.slice(0, 80));

const stats = await rpc("tools/call", { name: "memory_stats", arguments: {} });
const statsText = stats.result && stats.result.content && stats.result.content[0].text;
check("memory_stats 返回分域计数", !!statsText && statsText.includes("projectCount"), statsText && statsText.slice(0, 60));

const cfg = await rpc("tools/call", { name: "memory_config", arguments: { apply: { globalMax: 6 } } });
const cfgText = cfg.result && cfg.result.content && cfg.result.content[0].text;
check("memory_config apply 生效", !!cfgText && cfgText.includes('"globalMax": 6'), cfgText && cfgText.slice(0, 120));

const evil = join(tmpdir(), "am-evil-digest-" + Date.now() + ".md");
const digest = await rpc("tools/call", { name: "memory_digest", arguments: { filePath: evil } });
check("memory_digest 拒绝项目外路径", !!digest.error && /项目目录/.test(digest.error.message), JSON.stringify(digest.error));

const evilDir = mkdtempSync(join(tmpdir(), "am-evil-pd-"));
const digest2 = await rpc("tools/call", { name: "memory_digest", arguments: { projectDir: evilDir, filePath: "MEMORY.md" } });
check(
  "memory_digest 不按 projectDir 写到任意目录",
  !!digest2.result && !existsSync(join(evilDir, "MEMORY.md")),
  "created=" + existsSync(join(evilDir, "MEMORY.md")),
);
check("memory_digest 固定写默认项目目录", existsSync(join(projectDir, "MEMORY.md")), join(projectDir, "MEMORY.md"));

child.kill();
console.log(fail === 0 ? "\nMCP SMOKE OK" : "\nMCP SMOKE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);