#!/usr/bin/env node
// agent-memory MCP server（stdio 传输，按行 JSON-RPC）
// 用法：node mcp-server.mjs [--project <目录>] [--data-dir <目录>]
import { createInterface } from "node:readline";
import { createDispatcher, handleMessage } from "./mcp-core.mjs";
import { isAlmPaused } from "./alm-task-queue.mjs";
import { resolveDataDir } from "./paths.mjs";

const argv = process.argv.slice(2);
let projectDir = process.cwd();
let dataDir;
const pi = argv.indexOf("--project");
if (pi >= 0 && argv[pi + 1]) projectDir = argv[pi + 1];
const di = argv.indexOf("--data-dir");
if (di >= 0 && argv[di + 1]) dataDir = argv[di + 1];
const ai = argv.indexOf("--agent");
const agent = ai >= 0 && argv[ai + 1] ? argv[ai + 1] : "";

const dispatcher = createDispatcher({ projectDir, dataDir, agent });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", async (line) => {
  const s = line.trim();
  if (!s) return;
  if (s.length > 2 * 1024 * 1024) {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "message too large" } });
    return;
  }
  let msg;
  try {
    msg = JSON.parse(s);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  try {
    const list = Array.isArray(msg) ? msg : [msg];
    if (list.length > 200) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "batch too large" } });
      return;
    }
    const responses = [];
    const almPaused = isAlmPaused(resolveDataDir(dataDir));
    for (const m of list) {
      if (almPaused && m && m.method === "tools/call") {
        responses.push({ jsonrpc: "2.0", id: m.id === undefined ? null : m.id, error: { code: -32000, message: "paused-by-user" } });
        continue;
      }
      const r = await handleMessage(m, dispatcher);
      if (r) responses.push(r);
    }
    if (responses.length === 1) send(responses[0]);
    else if (responses.length > 1) send(responses);
  } catch {
    send({ jsonrpc: "2.0", id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32603, message: "internal error" } });
  }
});

rl.on("close", () => {
  dispatcher.syncAll();
  process.exit(0);
});

process.on("SIGINT", () => {
  dispatcher.syncAll();
  process.exit(0);
});