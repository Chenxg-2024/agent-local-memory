import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../models/bge-small-zh-v1.5/onnx/model_quantized.onnx", import.meta.url))) {
  console.log("SKIP cli-1511 需要可选向量模型 models/bge-small-zh-v1.5（公开源码仓不含模型）");
  process.exit(77);
}
// 1.5.11：CLI 日志治理 / MCP 全管理 / 自检 / 运行时参数命令矩阵。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const root = mkdtempSync(join(tmpdir(), "am-cli1511-"));
const data = join(root, "data");
const home = join(root, "home");
mkdirSync(join(data, "logs"), { recursive: true });
mkdirSync(join(home), { recursive: true });
writeFileSync(join(data, "logs", "app.log"), "hello\n", "utf8");
mkdirSync(join(data, "mcp-plugins", "demo"), { recursive: true });
const manifest = { schema: 1, id: "demo", name: "Demo", version: "1.0.0", transport: "stdio", url: "", health: null, lifecycle: {}, agents: [] };
writeFileSync(join(data, "mcp-plugins.json"), JSON.stringify({ schema: 1, enabled: true, plugins: { demo: { id: "demo", name: "Demo", version: "1.0.0", sourceDir: join(data, "mcp-plugins", "demo"), managed: true, manifest, hashes: {}, agents: {}, autostart: false, skill: null, installedAt: new Date().toISOString(), lastHealth: "unknown", lastError: "" } } }, null, 2), "utf8");
const cli = join(process.cwd(), "engine", "cli.mjs");
const run = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args, "--data-dir", data], { encoding: "utf8", timeout: 120000, cwd: process.cwd() });
  let json = null;
  try { json = JSON.parse(String(r.stdout || "")); } catch {}
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), json };
};

try {
  const help = run("help");
  check("帮助含 logs/selfcheck/mcp", help.stdout.includes("memory logs status") && help.stdout.includes("memory selfcheck") && help.stdout.includes("memory mcp toggle"));
  check("帮助含 GitHub latest/--github", help.stdout.includes("memory mcp latest") && help.stdout.includes("install --github"));
  const noYes = run("mcp", "install", "--github", "Chenxg-2024/plugin-glm");
  check("--github 缺 --yes 退出 2", noYes.status === 2, String(noYes.status));
  const mutual = run("mcp", "install", "--github", "Chenxg-2024/plugin-glm", "--dir", "x", "--yes");
  check("--github 与 --dir 互斥退出 2", mutual.status === 2, String(mutual.status));
  const notAllowed = run("mcp", "install", "--github", "evil/repo", "--yes");
  check("非白名单仓库退出 2", notAllowed.status === 2, String(notAllowed.status));
  const ls = run("logs", "status", "--json");
  check("logs status", ls.status === 0 && ls.json && ls.json.ok === true && ls.json.files.some((f) => f.rel === "app.log"), ls.stdout.slice(0, 200));
  const lc = run("logs", "clean", "--json");
  check("logs clean 默认 dry-run", lc.status === 0 && lc.json && lc.json.dryRun === true && existsSync(join(data, "logs", "app.log")), lc.stdout.slice(0, 240));
  const ml = run("mcp", "list", "--json");
  check("mcp list JSON 合同", ml.status === 0 && ml.json && Array.isArray(ml.json.items) && ml.json.items[0].state === "stopped" && "pill" in ml.json.items[0], ml.stdout.slice(0, 240));
  const me = run("mcp", "edit", "demo", "--name", "新名字", "--json");
  check("mcp edit", me.status === 0 && me.json && me.json.ok === true, me.stdout.slice(0, 200));
  const mt = run("mcp", "toggle", "demo", "--off", "--json");
  check("mcp toggle off 未运行", mt.status === 0 && mt.json && mt.json.ok === true && mt.json.autostart === false, mt.stdout.slice(0, 240));
  const md = run("mcp", "delete", "demo", "--yes", "--json");
  check("mcp delete alias", md.status === 0 && md.json && md.json.ok === true, md.stdout.slice(0, 200));
  const sc = run("selfcheck", "--json");
  check("selfcheck 聚合", sc.status === 0 && sc.json && "doctor" in sc.json && "cache" in sc.json, sc.stdout.slice(0, 260));
  const cfg = run("config", "--agent", "codex", "--json");
  check("config --agent 查询", cfg.status === 0 && cfg.json && cfg.json.agent === "codex", cfg.stdout.slice(0, 200));
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nCLI 1511 FAIL " + fail : "\nCLI 1511 OK");
process.exit(fail ? 1 : 0);
