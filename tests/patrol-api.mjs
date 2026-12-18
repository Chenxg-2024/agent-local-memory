// 1.5.0：巡检 GUI/API 端点测试（临时 dataDir，不碰真实库）。
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const data = mkdtempSync(join(tmpdir(), "am-patrol-api-"));
const proj = mkdtempSync(join(tmpdir(), "am-patrol-proj-"));
const port = 19000 + Math.floor(Math.random() * 1000);
const child = spawn(process.execPath, [join(W, "engine", "gui-server.mjs"), "--port", String(port), "--data-dir", data, "--project", proj, "--no-auth", "--no-open"], { cwd: W, stdio: "ignore" });
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(100);
  }
  return false;
}
try {
  check("GUI 启动", await waitReady(), "port=" + port);
  const g = await (await fetch(`http://127.0.0.1:${port}/api/patrol`)).json();
  check("默认关闭/无模型", g.ok && g.config.enabled === false && g.config.provider === "off" && g.config.model === "");
  const p = await fetch(`http://127.0.0.1:${port}/api/patrol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true, provider: "api", model: "test-model" }) });
  const pj = await p.json();
  check("保存配置", p.ok && pj.ok && pj.config.enabled === true && pj.config.model === "test-model");
  const saved = JSON.parse(readFileSync(join(data, "patrol.json"), "utf8"));
  check("配置文件落盘", saved.enabled === true && saved.model === "test-model");
  const bad = await fetch(`http://127.0.0.1:${port}/api/patrol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "cloud" }) });
  check("非法 provider 400", bad.status === 400);
  const g2 = await (await fetch(`http://127.0.0.1:${port}/api/patrol`)).json();
  check("读取一致", g2.config.provider === "api" && g2.config.model === "test-model");
} finally {
  try { child.kill("SIGKILL"); } catch {}
}
console.log(fail ? "PATROL API FAIL(" + fail + ")" : "PATROL API OK");
process.exit(fail ? 1 : 0);
