// GUI 单例回归：同版本复用、旧版本提示不重复拉起、非 agent-memory 端口不误判
import { spawn } from "node:child_process";
import { createServer, get } from "node:http";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createNetServer } from "node:net";

const here = dirname(fileURLToPath(import.meta.url));
const gui = join(here, "..", "engine", "gui-server.mjs");
const dataDir = mkdtempSync(join(tmpdir(), "am-gui-single-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-gui-single-proj-"));

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function health(port) {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path: "/health", timeout: 1000 }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

async function waitHealth(port, ms = 12000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const h = await health(port);
    if (h && h.name === "agent-memory") return h;
    await sleep(150);
  }
  return null;
}

function startGui(port) {
  const child = spawn(
    process.execPath,
    [gui, "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--project", projectDir],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const state = { out: "", err: "" };
  child.stdout.on("data", (d) => (state.out += d));
  child.stderr.on("data", (d) => (state.err += d));
  return { child, state };
}

function waitExit(child, ms = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ code: null, timeout: true });
    }, ms);
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timeout: false });
    });
  });
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

const port = await freePort();
const a = startGui(port);
const first = await waitHealth(port);
check("GUI 首实例可启动", !!first, first ? "version=" + first.version : "no health");

const b = startGui(port);
const bExit = await waitExit(b.child);
check(
  "同版本第二实例不重复拉起",
  bExit.code === 0 && /GUI 单例/.test(b.state.out) && /已有/.test(b.state.out),
  "code=" + bExit.code + " out=" + b.state.out.trim().slice(0, 120) + " err=" + b.state.err.trim().slice(0, 80),
);
check("第一实例仍存活", !!(await health(port)));
if (!a.child.killed) a.child.kill();
await waitExit(a.child);

// 旧版本健康实例：只提示，不拉起第二个
const oldPort = await freePort();
const oldFake = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, name: "agent-memory", version: "0.0.1" }));
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => oldFake.listen(oldPort, "127.0.0.1", r));
const c = startGui(oldPort);
const cExit = await waitExit(c.child);
check(
  "不同版本 GUI 不重复拉起且提示版本",
  cExit.code === 0 && /版本不一致/.test(c.state.out) && /0\.0\.1/.test(c.state.out),
  "code=" + cExit.code + " out=" + c.state.out.trim().slice(0, 160),
);
const guiLog = join(dataDir, "logs", "gui.log");
const logText = existsSync(guiLog) ? readFileSync(guiLog, "utf8") : "";
check(
  "不同版本提示写入 gui.log",
  /版本不一致/.test(logText) && /0\.0\.1/.test(logText),
  "log=" + logText.trim().slice(-120),
);
await closeServer(oldFake);

// 非 agent-memory 服务占用端口：不能误判为已有 GUI
const otherPort = await freePort();
const otherFake = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, name: "other-service" }));
});
await new Promise((r) => otherFake.listen(otherPort, "127.0.0.1", r));
const d = startGui(otherPort);
const dExit = await waitExit(d.child);
check(
  "非 agent-memory 端口不误判",
  dExit.code === 1 && /非 agent-memory/.test(d.state.err),
  "code=" + dExit.code + " err=" + d.state.err.trim().slice(0, 120),
);
await closeServer(otherFake);

console.log(fail === 0 ? "\nGUI SINGLETON OK" : "\nGUI SINGLETON FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
