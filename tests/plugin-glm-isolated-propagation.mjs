// 1.5.13 R2 A35 补测：真实 plugin-glm 0.11.0 隔离实例暂停/恢复传播计时（不触碰真实 9030/真实数据目录）。
// 用法：node tests/plugin-glm-isolated-propagation.mjs [--src <真实 plugin-glm 目录>] [--out <json>]
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import net from "node:net";
import http from "node:http";
import * as mcp from "../engine/mcp-plugins.mjs";

const argOf = (name, def = "") => {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : def;
};
const src = argOf("src", join(homedir(), ".agent-memory", "mcp-plugins", "plugin-glm"));
const outFile = argOf("out", "");
if (!existsSync(join(src, "mcp-plugin.json")) || !existsSync(join(src, "scripts", "glm-mcp-server.mjs"))) {
  console.log("SKIP plugin-glm-isolated-propagation 未找到真实 plugin-glm 安装目录：" + src);
  process.exit(77);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});
const health = (port) => new Promise((resolve) => {
  const r = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 900 }, (res) => {
    let t = "";
    res.on("data", (c) => { t += c; });
    res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, json: j }); });
  });
  r.on("error", () => resolve({ status: 0, json: null }));
  r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, json: null }); });
});
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok, detail: String(detail || "") });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
};

const base = mkdtempSync(join(tmpdir(), "alm-plugin-glm-isolated-"));
const dd = join(base, "data");
const home = join(base, "home");
const pluginSrc = join(base, "src-plugin-glm");
const id = "plugin-glm";
let pid = 0;
let installed = false;
let pkgVersion = "";
try {
  const realPort = 9030;
  const port = await freePort();
  let guardPort = port;
  while (guardPort === port || guardPort === realPort) guardPort = await freePort();
  const cdpPort = await freePort();
  const profileDir = join(base, "profile");
  mkdirSync(profileDir, { recursive: true });
  pkgVersion = String(JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version || "");
  cpSync(src, pluginSrc, {
    recursive: true,
    filter: (from) => {
      const rel = from.slice(src.length).replace(/\\/g, "/");
      if (rel === "" || rel === "/") return true;
      if (rel === "/output" || rel.startsWith("/output/")) return false;
      if (rel === "/docs" || rel.startsWith("/docs/")) return false;
      if (rel === "/config.json" || rel === "/.lock") return false;
      return true;
    },
  });
  const mfPath = join(pluginSrc, "mcp-plugin.json");
  const mf = JSON.parse(readFileSync(mfPath, "utf8"));
  mf.port = port;
  mf.url = "http://127.0.0.1:" + port + "/mcp";
  mf.health = { type: "http", url: "http://127.0.0.1:" + port + "/health", expect: 200, sameOrigin: true, expectBody: { plugin: "plugin-glm" } };
  writeFileSync(mfPath, JSON.stringify(mf, null, 2) + "\n", "utf8");
  // 隔离副本：使用临时 profile/cdpPort/随机端口 + autoStart=false（不拉起 Chrome、不读取真实 profile/数据目录）；保留生产模式调度器心跳以验证真实 native 暂停/恢复语义。
  writeFileSync(join(pluginSrc, "config.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: port, cdpPort, chromeProfileDir: profileDir, patrolIntervalSec: 30, model: "GLM-5.4 深度思考", autoStart: false }, null, 2) + "\n", "utf8");
  mkdirSync(dd, { recursive: true });
  mkdirSync(home, { recursive: true });

  const ins = await mcp.installPlugin(dd, pluginSrc, { home, agents: [], confirmed: true, runInstaller: false, autostart: false });
  check("隔离实例安装（临时数据目录/随机端口，不触碰真实目录）", ins.ok === true, JSON.stringify({ id: ins.id, version: ins.version, port, error: ins.error || ins.code || "" }));
  if (ins.ok) {
    installed = true;
    await mcp.setAutostart(dd, id, true);
    const st = await mcp.startPlugin(dd, id, { home });
    pid = Number(st.pid || 0);
    const h0 = await health(port);
    check("隔离 plugin-glm 启动且健康（running/ready/autoStart=false）", st.ok === true && pid > 0 && h0.status === 200 && h0.json && h0.json.plugin === "plugin-glm" && h0.json.version === pkgVersion && h0.json.state === "running" && h0.json.paused === false && h0.json.ready === true, JSON.stringify({ pid, version: h0.json && h0.json.version, mode: h0.json && h0.json.mode, ready: h0.json && h0.json.ready, scheduler: h0.json && h0.json.scheduler }));
    const guard0 = await mcp.guardianTick(dd, { home, probeTimeoutMs: 700 });
    check("隔离实例 Guardian 检查正常且不重复拉起", Array.isArray(guard0.restarted) && guard0.restarted.length === 0, JSON.stringify(guard0.restarted || []));

    // 暂停传播：ALM pausePlugin → listPlugins 状态 → 原生 /health state=paused（同时确认进程/端口保持）
    const tPause0 = performance.now();
    const p = await mcp.pausePlugin(dd, id, { home });
    const tPause1 = performance.now();
    let listPausedMs = -1;
    const deadlineP = Date.now() + 3000;
    while (Date.now() < deadlineP) {
      const items = mcp.listPlugins(dd, { home }).items || [];
      const it = items.find((x) => x.id === id);
      if (it && it.state === "paused" && it.paused === true) { listPausedMs = performance.now() - tPause0; break; }
      await sleep(5);
    }
    let healthPausedMs = -1;
    const deadlineHP = Date.now() + 3000;
    let hp = null;
    while (Date.now() < deadlineHP) {
      hp = await health(port);
      if (hp.status === 200 && hp.json && hp.json.state === "paused" && hp.json.paused === true) { healthPausedMs = performance.now() - tPause0; break; }
      await sleep(5);
    }
    const regP = mcp.readRegistry(dd).plugins[id];
    check("暂停传播：pausePlugin 成功，desired=paused/pausedByUser=true，进程保留（native B）", p.ok === true && p.paused === true && p.pauseMode === "native" && regP && regP.desired === "paused" && regP.pausedByUser === true && pid > 0, JSON.stringify({ ok: p.ok, pauseMode: p.pauseMode, pauseMs: +(tPause1 - tPause0).toFixed(2) }));
    check("暂停传播：ALM listPlugins 观察到 paused 且 /health state=paused", listPausedMs >= 0 && healthPausedMs >= 0 && hp && hp.json.pid === pid, JSON.stringify({ listPausedMs: +listPausedMs.toFixed(2), healthPausedMs: +healthPausedMs.toFixed(2), healthPid: hp && hp.json && hp.json.pid, pid }));
    const gP = await mcp.guardianTick(dd, { home, probeTimeoutMs: 700 });
    check("暂停态 Guardian 不拉起", Array.isArray(gP.restarted) && gP.restarted.length === 0, JSON.stringify(gP.restarted || []));

    // 恢复传播：ALM resumePlugin → listPlugins 状态 → 原生 /health state=running（同 pid）
    const tResume0 = performance.now();
    const r = await mcp.resumePlugin(dd, id, { home });
    const tResume1 = performance.now();
    let listRunningMs = -1;
    const deadlineL = Date.now() + 3000;
    while (Date.now() < deadlineL) {
      const items = mcp.listPlugins(dd, { home }).items || [];
      const it = items.find((x) => x.id === id);
      if (it && it.state === "running" && it.paused !== true) { listRunningMs = performance.now() - tResume0; break; }
      await sleep(5);
    }
    let healthRunningMs = -1;
    let hr = null;
    const deadlineHR = Date.now() + 3000;
    while (Date.now() < deadlineHR) {
      hr = await health(port);
      if (hr.status === 200 && hr.json && hr.json.state === "running" && hr.json.paused !== true) { healthRunningMs = performance.now() - tResume0; break; }
      await sleep(5);
    }
    const regR = mcp.readRegistry(dd).plugins[id];
    check("恢复传播：resumePlugin 成功，desired=run/pausedByUser=false，同 pid 不重启", r.ok === true && r.resumed === true && r.pauseMode === "native" && regR && regR.desired === "run" && regR.pausedByUser === false && hr && hr.json && hr.json.pid === pid && pid > 0, JSON.stringify({ ok: r.ok, code: r.code || "", error: r.error || "", pauseMode: r.pauseMode, resumeMs: +(tResume1 - tResume0).toFixed(2), pid }));
    check("恢复传播：ALM listPlugins 观察到 running 且 /health state=running", listRunningMs >= 0 && healthRunningMs >= 0, JSON.stringify({ listRunningMs: +listRunningMs.toFixed(2), healthRunningMs: +healthRunningMs.toFixed(2) }));
    const gR = await mcp.guardianTick(dd, { home, probeTimeoutMs: 700 });
    check("恢复后 Guardian 检查正常且不重复拉起", Array.isArray(gR.restarted) && gR.restarted.length === 0, JSON.stringify(gR.restarted || []));

    const report = {
      schema: "agent-memory.plugin-glm-isolated-propagation/v1",
      at: new Date().toISOString(),
      mode: "isolated-instance",
      sourceVersion: pkgVersion,
      isolatedPort: port,
      untouchedRealPort: realPort,
      pid,
      pause: { apiMs: +(tPause1 - tPause0).toFixed(2), listPropagationMs: +listPausedMs.toFixed(2), healthPropagationMs: +healthPausedMs.toFixed(2) },
      resume: { apiMs: +(tResume1 - tResume0).toFixed(2), listPropagationMs: +listRunningMs.toFixed(2), healthPropagationMs: +healthRunningMs.toFixed(2) },
      checks: results,
      ok: results.every((x) => x.ok),
    };
    if (outFile) {
      mkdirSync(join(outFile, ".."), { recursive: true });
      writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");
    }
    console.log("SUMMARY " + JSON.stringify({ ...report, checks: undefined }));
  } else {
    check("隔离实例安装失败后的收尾（不执行后续测试）", false, String(ins.error || ins.code || ""));
  }
} catch (e) {
  check("隔离实例补测异常", false, String((e && e.stack) || e).slice(0, 600));
} finally {
  try {
    if (installed) {
      try { await mcp.stopPlugin(dd, id, { home }); } catch {}
    }
  } catch {}
  try { if (pid > 0) process.kill(pid); } catch {}
  await sleep(250);
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
const failed = results.filter((x) => !x.ok).length;
console.log(failed ? ("PLUGIN GLM ISOLATED PROPAGATION FAIL " + failed) : "PLUGIN GLM ISOLATED PROPAGATION OK");
process.exit(failed ? 1 : 0);
