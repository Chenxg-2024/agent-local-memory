// 1.5.8：GUI 用户写入最高权限。验证用户手动新增/编辑不受 AI 记忆闸门限制：
// 资产路径、进度/待办、三问未勾选都应放行；空正文仍拒绝。
// AI/CLI/MCP 通道的闸门由 tests/memory-gate.mjs、tests/mcp-gate.mjs 覆盖。
import { mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-gui-gate-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-gui-gate-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });
const seed = await mem.add({ text: "GUI 闸门预置记录 ZEBRA-GATE-0", kind: "fact", title: "预置" });
mem.flush();

const port = 19000 + Math.floor(Math.random() * 300);
const child = spawn(process.execPath, ["engine/gui-server.mjs", "--port", String(port), "--data-dir", dataDir, "--project", projectDir, "--no-auth"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdio: "ignore",
});

function call(method, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...extraHeaders } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode, text: raw });
          }
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitReady() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await call("GET", "/api/health");
      if (r.status === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

try {
  check("服务启动", await waitReady(), "port=" + port);

  const evil = await call("POST", "/api/memories", { text: "跨站写入测试" }, { origin: "http://evil.example" });
  check("跨站 Origin 写入拒绝（403）", evil.status === 403, String(evil.status) + " " + JSON.stringify(evil.json || {}).slice(0, 120));

  const noQ = await call("POST", "/api/memories", { text: "项目使用 pnpm 作为包管理器", kind: "fact" });
  check("用户不勾三问也可保存", noQ.status === 200 && noQ.json.ok === true, JSON.stringify(noQ.json));

  const state = await call("POST", "/api/memories", { text: "当前进度 60%，下一步待拍板", kind: "note" });
  check("用户写进度/待办不拦截", state.status === 200 && state.json.ok === true, JSON.stringify(state.json));

  const asset = await call("POST", "/api/memories", { text: "C:/work/Desktop/report.pdf 是本轮资产路径", kind: "note" });
  check("用户写资产路径不拦截", asset.status === 200 && asset.json.ok === true, JSON.stringify(asset.json));

  const exe = await call("POST", "/api/memories", { text: "用户指定保留 strata.exe 的具体路径，作为本机工具入口", kind: "note", priority: 0 });
  check("用户写 P0 + strata.exe 路径不拦截", exe.status === 200 && exe.json.ok === true, JSON.stringify(exe.json));

  const empty = await call("POST", "/api/memories", { text: "   ", kind: "note" });
  check("空正文仍拒绝", empty.status === 400, JSON.stringify(empty.json));

  const badPatch = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { text: "待办：补齐安装器文档" });
  check("用户编辑进度文本不拦截", badPatch.status === 200 && badPatch.json.ok === true, JSON.stringify(badPatch.json));

  const goodPatch = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { text: "项目使用 pnpm 作为包管理器（已确认）" });
  check("用户编辑正常文本放行", goodPatch.status === 200 && goodPatch.json.ok === true, JSON.stringify(goodPatch.json));

  for (const r of [noQ, state, asset, exe]) {
    if (r.json && r.json.id) await call("DELETE", "/api/memories/" + encodeURIComponent(r.json.id));
  }
} finally {
  child.kill();
  try {
    mem.flush();
  } catch {}
}

console.log(fail === 0 ? "\nGUI WRITE GATE OK" : "\nGUI WRITE GATE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
