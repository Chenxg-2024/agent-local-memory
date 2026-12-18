#!/usr/bin/env node
// agent-memory MCP server: HTTP transport, long-running process, default loopback only.
// Usage: node mcp-http.mjs [--port 8765] [--host 127.0.0.1] [--project DIR] [--data-dir DIR]
//        [--require-token] [--token TOKEN] [--token-file PATH]
// Endpoints: POST /mcp (JSON-RPC), GET /health.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveDataDir } from "./paths.mjs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createDispatcher, handleMessage } from "./mcp-core.mjs";
import { collectBody } from "./http-body.mjs";
import { VERSION } from "./version.mjs";

const argv = process.argv.slice(2);
function argOf(name, def) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}

const rawPort = argOf("port", "8765");
const parsedPort = Number(rawPort);
let port = Number.isFinite(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8765;
const host = argOf("host", "127.0.0.1");
const projectDir = argOf("project", process.cwd());
const dataDir = argOf("data-dir", undefined);
const agent = argOf("agent", "");

function isLoopbackName(name) {
  const n = String(name || "").toLowerCase();
  return n === "127.0.0.1" || n === "localhost" || n === "::1" || n === "[::1]";
}

// Host header must name the local machine and, when present, the exact port.
// This blocks DNS-rebinding: a page on evil.example resolving to 127.0.0.1 still sends Host: evil.example.
function hostAllowed(hostHeader) {
  const raw = String(hostHeader || "").trim();
  if (!raw) return false;
  let name = raw;
  let portPart = "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) return false;
    name = raw.slice(0, end + 1);
    portPart = raw.slice(end + 1).replace(/^:/, "");
  } else {
    const colon = raw.lastIndexOf(":");
    if (colon > 0 && /^\d+$/.test(raw.slice(colon + 1))) {
      name = raw.slice(0, colon);
      portPart = raw.slice(colon + 1);
    }
  }
  if (!isLoopbackName(name)) {
    // 显式绑定非回环地址且启用 token 时，允许 LAN/DNS Host；token 仍是最终门槛。
    if (isLoopbackName(host) || !requireToken) return false;
  }
  return !portPart || Number(portPart) === port;
}

// A browser always sends Origin on cross-origin requests. Only loopback origins
// on the same port are accepted; anything else is rejected before any mutation.
function originAllowed(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!isLoopbackName(u.hostname)) return false;
    return !u.port || Number(u.port) === port;
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    vary: "Origin",
  };
}

let token = typeof argOf("token", "") === "string" ? argOf("token", "") : "";
const tokenFileArg = typeof argOf("token-file", "") === "string" ? argOf("token-file", "") : "";
const requireToken = argv.includes("--require-token") || token !== "" || tokenFileArg !== "";
let tokenFile = "";
if (requireToken) {
  tokenFile = tokenFileArg || join(resolveDataDir(dataDir), "http.token");
  if (!token) {
    if (existsSync(tokenFile)) {
      try {
        token = readFileSync(tokenFile, "utf8").trim();
      } catch {
        token = "";
      }
    }
    if (!token) {
      token = randomBytes(24).toString("hex");
      try {
        mkdirSync(join(tokenFile, ".."), { recursive: true });
        writeFileSync(tokenFile, token + "\n", { encoding: "utf8", mode: 0o600 });
        try {
          chmodSync(tokenFile, 0o600);
        } catch {
          // Windows and some mounts ignore mode
        }
      } catch {
        // if the file cannot be written, keep the in-memory token for this run
      }
    }
  }
}

function tokenOk(req) {
  if (!requireToken) return true;
  const h = String(req.headers.authorization || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const got = Buffer.from(m[1].trim());
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

// 绑定到非回环地址时，必须显式要求 Bearer token；否则拒绝启动。
if (!isLoopbackName(host) && !requireToken) {
  process.stderr.write("拒绝启动 MCP HTTP：--host " + host + " 不是回环地址，必须同时加 --require-token\n");
  process.exit(1);
}

const dispatcher = createDispatcher({ projectDir, dataDir, agent });
const MAX_BODY = 2 * 1024 * 1024;

function reply(res, status, obj, origin) {
  const body = JSON.stringify(obj);
  res.writeHead(
    status,
    Object.assign(
      {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
      corsHeaders(origin),
    ),
  );
  res.end(body);
}

async function readBody(req) {
  return collectBody(req, MAX_BODY);
}

const server = createServer(async (req, res) => {
  const url = String(req.url || "/");
  const origin = String(req.headers.origin || "");

  if (!hostAllowed(req.headers.host)) {
    reply(res, 403, { error: "host not allowed" }, "");
    return;
  }
  if (!originAllowed(origin)) {
    reply(res, 403, { error: "origin not allowed" }, "");
    return;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }
  if (req.method === "GET" && url.startsWith("/health")) {
    // 启用 token 时不再回显本机项目路径（/health 不需要令牌）。
    reply(res, 200, { ok: true, name: "agent-memory", version: VERSION, ...(requireToken ? {} : { projectDir }), auth: requireToken }, origin);
    return;
  }
  if (req.method === "GET" && url.startsWith("/mcp")) {
    reply(res, 405, { error: "use POST /mcp" }, origin);
    return;
  }
  if (req.method !== "POST" || !url.startsWith("/mcp")) {
    reply(res, 404, { error: "not found" }, origin);
    return;
  }
  if (!tokenOk(req)) {
    reply(res, 401, { error: "unauthorized" }, origin);
    return;
  }
  let raw = "";
  try {
    raw = await readBody(req);
  } catch {
    reply(res, 413, { error: "body too large" }, origin);
    return;
  }
  if (!raw.trim()) {
    reply(res, 400, { error: "empty body" }, origin);
    return;
  }
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    reply(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, origin);
    return;
  }
  try {
    const list = Array.isArray(msg) ? msg : [msg];
    if (list.length > 200) {
      reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "batch too large" } }, origin);
      return;
    }
    const responses = [];
    for (const m of list) {
      const r = await handleMessage(m, dispatcher);
      if (r) responses.push(r);
    }
    if (!responses.length) {
      res.writeHead(202, { "content-type": "application/json" });
      res.end();
      return;
    }
    reply(res, 200, responses.length === 1 ? responses[0] : responses, origin);
  } catch (err) {
    reply(
      res,
      200,
      {
        jsonrpc: "2.0",
        id: msg && msg.id !== undefined ? msg.id : null,
        error: { code: -32603, message: String(err && err.message ? err.message : err) },
      },
      origin,
    );
  }
});

server.requestTimeout = 30000;
server.headersTimeout = 15000;
server.on("error", (err) => {
  process.stderr.write("MCP HTTP 启动失败: " + (err && err.message ? err.message : String(err)) + "\n");
  process.exit(1);
});
server.listen(port, host, () => {
  const addr = server.address();
  if (addr && typeof addr === "object") port = addr.port;
  process.stdout.write(
    "agent-memory MCP (HTTP) listening on http://" + host + ":" + port + "/mcp\n" +
      "health: http://" + host + ":" + port + "/health\n" +
      "project: " + projectDir + "\n" +
      "auth: " + (requireToken ? "bearer required (" + (tokenFile || "in-memory") + ")" : "off (loopback + origin checks only)") + "\n",
  );
});

process.on("SIGINT", () => {
  dispatcher.syncAll();
  server.close(() => process.exit(0));
});
process.on("SIGTERM", () => {
  dispatcher.syncAll();
  server.close(() => process.exit(0));
});