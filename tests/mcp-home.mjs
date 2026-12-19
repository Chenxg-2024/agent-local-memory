// 1.5.11：MCP 首页状态机/过滤/编辑/toggle/refresh/锁/卸载前置停止。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import {
  writeRegistry, readRegistry, listPlugins, pluginState, filterPlugins, normalizePluginMeta,
  updatePlugin, togglePlugin, refreshPlugins, uninstallPlugin, runtimeLockPath, registryLockPath, inspectReservedPlugin,
} from "../engine/mcp-plugins.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

const base = mkdtempSync(join(tmpdir(), "am-mcphome-"));
const data = join(base, "data");
const home = join(base, "home");
mkdirSync(data, { recursive: true });

function mkEntry(id, o = {}) {
  const health = o.health || "";
  const manifest = {
    schema: 1, id, name: o.name || id, version: "1.0.0",
    transport: health ? "remote" : "stdio",
    url: health ? health.replace(/\/health$/, "/mcp") : "",
    health: health ? { type: "http", url: health } : null,
    lifecycle: {},
    agents: [],
  };
  if (o.start) manifest.lifecycle.start = { command: "node", args: ["noop.mjs"], timeoutMs: 1000 };
  if (o.stop !== false) manifest.lifecycle.stop = { command: process.platform === "win32" ? "cmd.exe" : "true", args: process.platform === "win32" ? ["/c", "exit", "0"] : [], timeoutMs: 5000 };
  return {
    id, name: manifest.name, version: "1.0.0", sourceDir: join(data, "mcp-plugins", id),
    managed: true, manifest, hashes: {}, agents: {}, autostart: o.autostart === true,
    skill: null, installedAt: new Date().toISOString(), lastHealth: o.lastHealth || "unknown", lastError: o.lastError || "",
  };
}
function setLock(id, lock) {
  const p = runtimeLockPath(data, id);
  mkdirSync(join(data, "mcp-plugins", id), { recursive: true });
  if (!lock) { try { rmSync(p, { force: true }); } catch {} return; }
  writeFileSync(p, JSON.stringify(lock), "utf8");
}
function reset(entries) {
  const reg = { schema: 1, enabled: true, plugins: {} };
  for (const e of entries) reg.plugins[e.id] = e;
  writeRegistry(data, reg);
  for (const e of entries) setLock(e.id, null);
}

// 1) 19 行真值表（18 行 + 第 19 行 error+running+no-stop）
const rows = [
  [0, 0, "healthy", true, "ok", "stopped", 0, 0, "已停止"],
  [0, 0, "stale", true, "ok", "stopped", 0, 0, "已停止"],
  [1, 0, "healthy", true, "ok", "pending", 0, 0, "已配置自启，待启动"],
  [1, 0, "stale", true, "ok", "pending", 0, 0, "已配置自启，待启动"],
  [1, 0, "error", true, "ok", "error", 0, 0, "启动失败/异常"],
  [1, 1, "healthy", true, "ok", "running", 0, 0, "运行中"],
  [0, 1, "healthy", true, "ok", "running", 1, 0, "孤儿"],
  [1, 1, "healthy", false, "ok", "running", 0, 1, "不支持自动停止"],
  [0, 1, "healthy", false, "ok", "running", 1, 1, "孤儿"],
  [1, 1, "tampered", true, "fail", "tampered", 0, 0, "仍在运行"],
  [1, 0, "tampered", true, "fail", "tampered", 0, 0, "已篡改（未运行）"],
  [1, 1, "error", true, "ok", "error", 0, 0, "运行中（异常"],
  [0, 0, "error", true, "ok", "error", 0, 0, "未运行"],
  [1, 0, "error", false, "ok", "error", 0, 0, "未运行"],
  [0, 1, "stale", true, "ok", "running", 1, 0, "外部锁存在"],
  [1, 1, "healthy", true, "ok", "running", 0, 0, "运行中"],
  [0, 0, "unknown", true, "ok", "stopped", 0, 0, "未检测（已停止）"],
  [1, 0, "unknown", true, "ok", "pending", 0, 0, "未检测（已配置自启"],
  [1, 1, "error", false, "ok", "error", 0, 1, "运行中（异常"],
];
for (let i = 0; i < rows.length; i++) {
  const [autostart, running, health, stop, integrity, state, orphan, unsupported, pillPart] = rows[i];
  const id = "row" + (i + 1);
  const e = mkEntry(id, { autostart: autostart === 1, lastHealth: health, stop, lastError: health === "error" ? "探测失败" : "" });
  if (integrity === "fail") e.lastHealth = "tampered";
  reset([e]);
  if (running === 1) setLock(id, { pluginId: id, pid: 0, external: true, at: new Date().toISOString() });
  const item = listPlugins(data, { home }).items[0];
  const ok = item.state === state && item.orphan === (orphan === 1) && item.unsupportedStop === (unsupported === 1) && item.running === (running === 1) && String(item.pill || "").includes(pillPart);
  check("真值表第 " + (i + 1) + " 行", ok, JSON.stringify({ state: item.state, pill: item.pill, orphan: item.orphan, unsupportedStop: item.unsupportedStop }));
}

// 2) list 只读：registry mtime 不变
reset([mkEntry("ro", { lastHealth: "healthy" })]);
const before = statSync(join(data, "mcp-plugins.json")).mtimeMs;
listPlugins(data, { home });
await new Promise((r) => setTimeout(r, 30));
const after = statSync(join(data, "mcp-plugins.json")).mtimeMs;
check("list 只读不写 registry", before === after, before + " -> " + after);

// 3) 过滤函数
const fitted = [
  { id: "a", name: "Alpha", displayName: "阿尔法", description: "评审工具", version: "1", url: "http://x", autostart: true, running: true, state: "running", transport: "remote" },
  { id: "b", name: "Beta", displayName: "贝塔", description: "本地工具", version: "2", url: "", autostart: false, running: false, state: "stopped", transport: "stdio" },
  { id: "c", name: "Gamma", displayName: "伽马", description: "异常工具", version: "3", url: "", autostart: false, running: true, state: "error", transport: "stdio" },
];
check("过滤关键词（中文显示名/描述）", filterPlugins(fitted, { q: "阿尔法" }).length === 1 && filterPlugins(fitted, { q: "评审" })[0].id === "a");
check("过滤启用态", filterPlugins(fitted, { status: "on" }).length === 1 && filterPlugins(fitted, { status: "off" }).length === 2);
check("过滤运行态", filterPlugins(fitted, { running: "running" }).length === 2 && filterPlugins(fitted, { running: "stopped" }).length === 1 && filterPlugins(fitted, { running: "error" })[0].id === "c");
check("过滤传输", filterPlugins(fitted, { transport: "remote" }).length === 1 && filterPlugins(fitted, { transport: "stdio" }).length === 2);

// 4) 编辑元数据校验
const meta = normalizePluginMeta({ displayName: "  A\u0001B  ", description: "x".repeat(300) + "\n\t", autostart: true, agents: { pi: true, codex: false } });
check("displayName 去控制字符/裁剪", meta.displayName === "AB", JSON.stringify(meta.displayName));
check("description 裁剪 200", meta.description.length === 200, String(meta.description.length));
check("agents 只保留已知宿主", meta.agents && meta.agents.pi === true && meta.agents.codex === false && !("nope" in meta.agents));

// 5) updatePlugin
reset([mkEntry("edit")]);
const upd = await updatePlugin(data, "edit", { displayName: "<新名字>", description: "新描述", confirm: true }, { home });
const e2 = readRegistry(data).plugins.edit;
check("update 保存显示名/描述", upd.ok && e2.displayName === "<新名字>" && e2.description === "新描述", JSON.stringify({ ok: upd.ok, d: e2 && e2.displayName }));

// 6) toggle on 失败保留 autostart、running=false
reset([mkEntry("t1", { health: "http://127.0.0.1:9/health", stop: true })]);
const t1 = await togglePlugin(data, "t1", true, { home, probeTimeoutMs: 120, healthTimeoutMs: 120 });
const t1e = readRegistry(data).plugins.t1;
check("toggle on 失败保留 autostart", t1.ok === false && t1.autostart === true && t1e.autostart === true && t1.running === false, JSON.stringify(t1));

// 7) toggle off 无 stop 且 external running -> unsupportedStop，运行事实不变
reset([mkEntry("t2", { stop: false, health: "http://127.0.0.1:9/health" })]);
setLock("t2", { pluginId: "t2", pid: 0, external: true, at: new Date().toISOString() });
const t2 = await togglePlugin(data, "t2", false, { home });
check("toggle off 无 stop 返回 unsupportedStop", t2.ok === false && t2.unsupportedStop === true && t2.running === true && t2.autostart === false, JSON.stringify(t2));

// 8) refresh：外部健康保留；失败删锁；busy 不写
let healthy = true;
const server = http.createServer((req, res) => {
  if (req.url === "/health" && healthy) { res.writeHead(200); res.end("ok"); } else { res.writeHead(503); res.end("no"); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
reset([mkEntry("ext", { health: "http://127.0.0.1:" + port + "/health" })]);
setLock("ext", { pluginId: "ext", pid: 0, external: true, at: new Date().toISOString() });
const r1 = await refreshPlugins(data, { probeTimeoutMs: 300 });
check("refresh 外部健康保留锁", r1.ok && readRegistry(data).plugins.ext.lastHealth === "healthy" && !!listPlugins(data, { home }).items[0].running, JSON.stringify(r1));
healthy = false;
const r2 = await refreshPlugins(data, { probeTimeoutMs: 300 });
check("refresh 外部失败删锁+error", r2.ok && readRegistry(data).plugins.ext.lastHealth === "error" && listPlugins(data, { home }).items[0].running === false, JSON.stringify(r2));
setLock("ext", { pluginId: "ext", pid: 0, external: true, at: new Date().toISOString() });
writeFileSync(registryLockPath(data), JSON.stringify({ pid: process.pid, heartbeat: Date.now(), at: new Date().toISOString() }), "utf8");
const r3 = await refreshPlugins(data, { lockWaitMs: 120, probeTimeoutMs: 100 });
check("refresh 拿不到 registry 锁返回 busy", r3.ok === false && r3.busy === true, JSON.stringify(r3));
rmSync(registryLockPath(data), { force: true });

// 9) uninstall 运行中无 stop 拒绝；未运行可卸载
reset([mkEntry("u1", { stop: false })]);
setLock("u1", { pluginId: "u1", pid: 0, external: true, at: new Date().toISOString() });
const u1 = await uninstallPlugin(data, "u1", { home });
check("uninstall 运行中无 stop 拒绝", u1.ok === false && !!readRegistry(data).plugins.u1, JSON.stringify(u1));
setLock("u1", null);
const u2 = await uninstallPlugin(data, "u1", { home });
check("uninstall 未运行成功", u2.ok === true && !readRegistry(data).plugins.u1, JSON.stringify(u2));

// 10) 注册表锁陈旧接管
reset([mkEntry("lock")]);
writeFileSync(registryLockPath(data), JSON.stringify({ pid: 999999, heartbeat: Date.now() - 10 * 60 * 1000 }), "utf8");
const lk = await updatePlugin(data, "lock", { displayName: "接管" }, { home });
check("registry 锁陈旧可接管", lk.ok === true && readRegistry(data).plugins.lock.displayName === "接管", JSON.stringify(lk));

// 11) 联合终稿 v3：inspect 外部实例探测（预留目录不存在也探测、只读不写锁/注册表、缺 root→matchingReserved=null）
let extBody = { ok: true, plugin: "plugin-glm", version: "0.10.0", pid: 43210, root: "D:\\dev\\plugin-glm" };
const extSrv = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(extBody)); }
  else { res.writeHead(404); res.end("no"); }
});
await new Promise((r) => extSrv.listen(0, "127.0.0.1", r));
const extPort = extSrv.address().port;
const inspExt = await inspectReservedPlugin(data, { home, port: extPort, probeTimeoutMs: 300 });
check("inspect 预留目录不存在仍探测外部实例（external.detected/pid/version/root/matchingReserved=false）", inspExt.ok === true && inspExt.found === false && inspExt.reservedExists === false && inspExt.external && inspExt.external.detected === true && inspExt.external.port === extPort && inspExt.external.pid === 43210 && inspExt.external.version === "0.10.0" && inspExt.external.root === "D:\\dev\\plugin-glm" && inspExt.external.matchingReserved === false, JSON.stringify(inspExt).slice(0, 260));
check("inspect 外部探测只读：不写运行锁/注册表条目", !readRegistry(data).plugins["plugin-glm"] && !listPlugins(data, { home }).items.some((p) => p.id === "plugin-glm"), JSON.stringify(readRegistry(data).plugins));
extBody = { ok: true, plugin: "plugin-glm", version: "0.10.1" };
const inspNoRoot = await inspectReservedPlugin(data, { home, port: extPort, probeTimeoutMs: 300 });
check("inspect 外部实例缺 root/pid 兜底：version 可读、matchingReserved=null、pid≥0", inspNoRoot.external && inspNoRoot.external.detected === true && inspNoRoot.external.version === "0.10.1" && inspNoRoot.external.root === "" && inspNoRoot.external.matchingReserved === null && Number.isInteger(inspNoRoot.external.pid) && inspNoRoot.external.pid >= 0, JSON.stringify(inspNoRoot.external));
await new Promise((r) => extSrv.close(r));
const inspDown = await inspectReservedPlugin(data, { home, port: extPort, probeTimeoutMs: 200 });
check("inspect 端口无服务 → external.detected=false", inspDown.ok === true && inspDown.external && inspDown.external.detected === false, JSON.stringify(inspDown.external));

server.close();
try { rmSync(base, { recursive: true, force: true }); } catch {}
console.log(fail ? "\nMCP HOME FAIL " + fail : "\nMCP HOME OK");
process.exit(fail ? 1 : 0);
