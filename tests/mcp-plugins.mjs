// 1.5.9：MCP 插件识别、宿主写入、skill 纳入、篡改拒绝。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { detectPlugin, installPlugin, adoptPlugin, listPlugins, setAgents, setAutostart, setGlobalEnabled, autostartPlugins, startPlugin, uninstallPlugin, readRegistry, verifyAdmission, forceKillPluginProcesses } from "../engine/mcp-plugins.mjs";
import { verifyTicketRecord } from "../engine/mcp-admission.mjs";
import { getSkill } from "../engine/skill-registry.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

const base = mkdtempSync(join(tmpdir(), "am-mcp-"));
const src = join(base, "plugin");
const home = join(base, "home");
const data = join(base, "data");
const mk = (p, text) => { mkdirSync(join(src, p, ".."), { recursive: true }); writeFileSync(join(src, p), text, "utf8"); };
mkdirSync(join(src, "scripts"), { recursive: true });
mkdirSync(join(src, "programfiles", "skills", "mcp-demo"), { recursive: true });
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
mkdirSync(join(home, ".codex"), { recursive: true });
writeFileSync(join(src, "package.json"), JSON.stringify({ name: "mcp-demo", version: "9.9.9", description: "demo mcp" }, null, 2), "utf8");
writeFileSync(join(src, "config.json"), JSON.stringify({ mcpPort: 19333, mcpHost: "127.0.0.1" }), "utf8");
writeFileSync(join(src, "scripts", "mcp-server.mjs"), "console.log('demo');\n", "utf8");
writeFileSync(join(src, "programfiles", "skills", "mcp-demo", "SKILL.md"), "---\nname: mcp-demo\ndescription: demo skill\n---\n\n# demo\n", "utf8");
writeFileSync(join(home, ".config", "opencode", "opencode.json"), '{\n  // keep this comment\n  "theme": "dark"\n}\n', "utf8");
writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.mcp-demo]\ncommand = "node"\nargs = ["old"]\n', "utf8");

try {
  const d = detectPlugin(src);
  check("识别 id/version/transport", d.manifest.id === "mcp-demo" && d.manifest.version === "9.9.9" && d.manifest.transport === "remote", JSON.stringify({ id: d.manifest.id, v: d.manifest.version, t: d.manifest.transport }));
  check("识别 skill", !!d.manifest.skill && d.manifest.skill.path.includes("SKILL.md"), JSON.stringify(d.manifest.skill));
  const ins = await installPlugin(data, src, { profile: "local", home, agents: ["opencode", "pi"], autostart: false, confirmed: true });
  check("安装成功", ins.ok && ins.id === "mcp-demo", JSON.stringify(ins).slice(0, 160));
  const adm0 = (readRegistry(data).plugins["mcp-demo"] || {}).admission || {};
  const audit0 = existsSync(join(data, "logs", "mcp-audit.jsonl")) ? readFileSync(join(data, "logs", "mcp-audit.jsonl"), "utf8") : "";
  const store0 = existsSync(join(data, "mcp-admissions.json")) ? JSON.parse(readFileSync(join(data, "mcp-admissions.json"), "utf8")) : { tickets: {} };
  check("自动准入票据含 profile/tier/自动 actor，持久化并写审计", !!adm0.ticketId && adm0.profile === "local" && adm0.tier === "L2" && adm0.admissionBasis === "legacy-compat" && adm0.decidedBy === "alm-standard-auto" && !!store0.tickets[adm0.ticketId] && audit0.includes(adm0.ticketId) && readRegistry(data).plugins["mcp-demo"].desired === undefined, JSON.stringify({ ticketId: adm0.ticketId, profile: adm0.profile, tier: adm0.tier, basis: adm0.admissionBasis, stored: !!store0.tickets[adm0.ticketId], audit: audit0.includes(adm0.ticketId), desired: readRegistry(data).plugins["mcp-demo"].desired }));
  const regEntry0 = readRegistry(data).plugins["mcp-demo"];
  let vt0 = { ok: false, code: "not-run" };
  try { vt0 = verifyTicketRecord(data, regEntry0.admission, { manifest: JSON.parse(readFileSync(join(ins.sourceDir, "mcp-plugin.json"), "utf8")), sourceDir: ins.sourceDir }); } catch (e) { vt0 = { ok: false, code: String(e && e.message || e) }; }
  const va0 = verifyAdmission(data, regEntry0);
  const vaFuture = verifyAdmission(data, regEntry0, { now: Date.now() + 10 * 365 * 24 * 3600 * 1000 });
  check("makeAdmission 与 verifyTicketRecord 统一 HMAC/哈希口径并可过 verifyAdmission（不过期）", /^[a-f0-9]{64}$/.test(String(adm0.hmac || "")) && /^[a-f0-9]{64}$/.test(String(adm0.mac || "")) && adm0.allowlistRequired === false && adm0.expiresAt === 0 && vt0.ok === true && va0.ok === true && va0.profile === "local" && va0.tier === "L2" && vaFuture.ok === true, JSON.stringify({ hmac: !!adm0.hmac, mac: !!adm0.mac, exp: adm0.expiresAt, vt: vt0.ok, vtc: vt0.code || vt0.error || "", va: va0.ok, vac: va0.code || va0.error || "", vf: vaFuture.ok }));
  const oc = readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8");
  check("OpenCode 写入", oc.includes("mcp-demo") && oc.includes("remote"), oc.slice(0, 200));
  check("JSONC 注释保留", oc.includes("keep this comment"), oc.slice(0, 200));
  const pi = readFileSync(join(home, ".pi", "agent", "mcp.json"), "utf8");
  check("Pi 写入 stdio", pi.includes("mcp-demo") && pi.includes("command"), pi.slice(0, 200));
  const skill = getSkill(data, "mcp-demo");
  check("skill P1 全局 active", !!skill && skill.level === 1 && skill.scope === "global" && skill.status === "active", JSON.stringify(skill && { level: skill.level, scope: skill.scope, status: skill.status }));
  const reg = readRegistry(data);
  check("注册表 skill 记录", !!reg.plugins["mcp-demo"] && reg.plugins["mcp-demo"].skill && reg.plugins["mcp-demo"].skill.status === "active", JSON.stringify(reg.plugins["mcp-demo"] && reg.plugins["mcp-demo"].skill));
  const list = listPlugins(data, { home });
  check("列表 agent 状态", list.items[0].agents.opencode.enabled === true && list.items[0].agents.pi.enabled === true, JSON.stringify(list.items[0].agents));
  const dis = await setAgents(data, "mcp-demo", { pi: false }, { home });
  check("禁用 Pi 移除配置", dis.ok && dis.results.pi.ok, JSON.stringify(dis.results.pi));
  const pi2 = readFileSync(join(home, ".pi", "agent", "mcp.json"), "utf8");
  check("Pi 条目已移除", !pi2.includes("mcp-demo"), pi2);
  const conflict = await setAgents(data, "mcp-demo", { codex: true }, { home });
  check("Codex 无标记同名表报 conflict", conflict.results.codex && conflict.results.codex.conflict === true, JSON.stringify(conflict.results.codex));
  const auto = await setAutostart(data, "mcp-demo", true);
  check("autostart 开关", auto.ok && auto.autostart === true, JSON.stringify(auto));
  const autoOff = await autostartPlugins(data);
  check("无 lifecycle 的 autostart 不抛错", autoOff.ok === true, JSON.stringify(autoOff));
  await setGlobalEnabled(data, false);
  const autoGlobal = await autostartPlugins(data);
  check("全局关闭优先", autoGlobal.ok === true && autoGlobal.skipped === "global-disabled", JSON.stringify(autoGlobal));
  await setGlobalEnabled(data, true);
  // 篡改受管副本的 skill 后 start 必须拒绝
  const skillFile = join(ins.sourceDir, "programfiles", "skills", "mcp-demo", "SKILL.md");
  writeFileSync(skillFile, readFileSync(skillFile, "utf8") + "\ntampered\n", "utf8");
  const start = await startPlugin(data, "mcp-demo");
  check("篡改哈希拒绝启动", start.ok === false && start.tampered === true, JSON.stringify(start));
  const un = await uninstallPlugin(data, "mcp-demo", { profile: "local", home });
  check("卸载归档", un.ok === true, JSON.stringify(un));
  check("注册表已移除", !readRegistry(data).plugins["mcp-demo"]);

  // 1.5.9：GUI/CLI ZIP 自动解压安装（受管目录 + 归档）
  const zip = join(base, "mcp-demo.zip");
  const zr = spawnSync("tar", ["-a", "-cf", zip, "-C", src, "."], { encoding: "utf8", windowsHide: true });
  if (zr.status === 0 && existsSync(zip)) {
    const zdata = join(base, "zipdata");
    const zhome = join(base, "ziphome");
    const zi = await installPlugin(zdata, zip, { profile: "local", home: zhome, agents: [], confirmed: true });
    const zreg = readRegistry(zdata);
    const zentry = zreg.plugins["mcp-demo"];
    check("ZIP 自动解压安装", zi.ok && zi.fromZip === zip && !!zentry, JSON.stringify({ ok: zi.ok, fromZip: zi.fromZip, id: zi.id }));
    check("ZIP 安装进入受管目录", !!zi.sourceDir && zi.sourceDir.includes("mcp-plugins") && existsSync(join(zi.sourceDir, "package.json")), zi.sourceDir || "");
    check("ZIP 原件归档", !!zentry && !!zentry.sourceArchive && existsSync(zentry.sourceArchive), zentry && zentry.sourceArchive || "");
    const { createHash } = await import("node:crypto");
    const zipHash = createHash("sha256").update(readFileSync(zip)).digest("hex");
    const zi2 = await installPlugin(join(base, "zipdata2"), zip, { profile: "local", home: join(base, "ziphome2"), agents: [], confirmed: true, expectedHash: zipHash });
    check("ZIP 正确 expectedHash 放行", zi2.ok === true && zi2.sourceHash === zipHash, JSON.stringify({ ok: zi2.ok, hash: zi2.sourceHash }));
    const bad = await installPlugin(join(base, "zipdata3"), zip, { profile: "local", home: join(base, "ziphome3"), agents: [], confirmed: true, expectedHash: "deadbeef" });
    check("ZIP 错误 expectedHash 拒绝", bad.ok === false, JSON.stringify(bad));
    const staging3 = join(base, "zipdata3", "mcp-plugins", "_staging");
    check("失败后 staging 无残留", !existsSync(staging3) || readdirSync(staging3).length === 0, staging3);
  } else {
    check("ZIP 自动解压安装（tar 不可用，跳过）", true, "tar status=" + zr.status);
  }

  // 1.6.0 修复轮 F10（P0）：强制停止/野进程清理/更新与手动接管（沙盘，不碰真实进程）
  const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
  const spawnWild = (marker) => {
    const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", marker], { stdio: "ignore", windowsHide: true });
    return c.pid;
  };
  const waitDead = async (pid, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 100)); } return !alive(pid); };
  // 1) forceKillPluginProcesses：命令行含插件 root 的野进程被强制终止
  const fkRoot = join(base, "fk-plugin");
  mkdirSync(join(fkRoot, "scripts"), { recursive: true });
  const wild1 = spawnWild(fkRoot);
  await new Promise((r) => setTimeout(r, 200));
  const fk1 = await forceKillPluginProcesses(data, "fk-demo", { sourceDir: fkRoot, manifest: { lifecycle: { start: { args: ["scripts/mcp-server.mjs"] } } } }, { timeoutMs: 3000 });
  check("forceKillPluginProcesses 强制终止野进程（root 匹配）", fk1.ok === true && fk1.killed.includes(wild1) && (await waitDead(wild1)), JSON.stringify({ ok: fk1.ok, killed: fk1.killed, wild1, alive: alive(wild1) }));

  // 2) uninstallPlugin：停止脚本失败/暂停保留进程场景下仍强制清理野进程后才卸载
  const src2 = join(base, "plugin2");
  mkdirSync(join(src2, "scripts"), { recursive: true });
  writeFileSync(join(src2, "package.json"), JSON.stringify({ name: "mcp-stop-demo", version: "1.0.0", description: "stop demo" }, null, 2), "utf8");
  writeFileSync(join(src2, "config.json"), JSON.stringify({ mcpPort: 19334, mcpHost: "127.0.0.1" }), "utf8");
  writeFileSync(join(src2, "scripts", "mcp-server.mjs"), "setInterval(()=>{},1000);\n", "utf8");
  writeFileSync(join(src2, "scripts", "stop-fail.mjs"), "process.exit(1);\n", "utf8");
  writeFileSync(join(src2, "mcp-plugin.json"), JSON.stringify({ schema: 1, id: "mcp-stop-demo", name: "mcp-stop-demo", version: "1.0.0", transport: "remote", url: "http://127.0.0.1:19334/mcp", lifecycle: { start: { command: "node", args: ["scripts/mcp-server.mjs"], cwd: ".", timeoutMs: 5000 }, stop: { command: "node", args: ["scripts/stop-fail.mjs"], cwd: ".", timeoutMs: 2000 } } }, null, 2), "utf8");
  const data2 = join(base, "data2");
  const home2 = join(base, "home2");
  const ins2 = await installPlugin(data2, src2, { profile: "local", home: home2, agents: [], confirmed: true });
  check("F10 夹具插件安装", ins2.ok === true, JSON.stringify(ins2).slice(0, 160));
  const wild2 = spawnWild(ins2.sourceDir);
  await new Promise((r) => setTimeout(r, 200));
  writeFileSync(join(ins2.sourceDir, ".lock"), JSON.stringify({ pluginId: "mcp-stop-demo", pid: wild2, external: false, startedAt: Date.now(), at: new Date().toISOString(), root: ins2.sourceDir, version: "1.0.0" }), "utf8");
  const un2 = await uninstallPlugin(data2, "mcp-stop-demo", { profile: "local", home: home2 });
  check("uninstallPlugin 停止脚本失败仍强制清理野进程并卸载", un2.ok === true && (await waitDead(wild2)) && !readRegistry(data2).plugins["mcp-stop-demo"], JSON.stringify({ ok: un2.ok, wild2, alive: alive(wild2), err: un2.error || "" }));

  // 3) adoptPlugin（重新接管）：注册能力前强制清理野进程
  const src3 = join(base, "plugin3");
  mkdirSync(join(src3, "scripts"), { recursive: true });
  writeFileSync(join(src3, "package.json"), JSON.stringify({ name: "mcp-adopt-demo", version: "1.0.0", description: "adopt demo" }, null, 2), "utf8");
  writeFileSync(join(src3, "config.json"), JSON.stringify({ mcpPort: 19335, mcpHost: "127.0.0.1" }), "utf8");
  writeFileSync(join(src3, "scripts", "mcp-server.mjs"), "setInterval(()=>{},1000);\n", "utf8");
  writeFileSync(join(src3, "mcp-plugin.json"), JSON.stringify({ schema: 1, id: "mcp-adopt-demo", name: "mcp-adopt-demo", version: "1.0.0", transport: "remote", url: "http://127.0.0.1:19335/mcp", lifecycle: { start: { command: "node", args: ["scripts/mcp-server.mjs"], cwd: ".", timeoutMs: 5000 } } }, null, 2), "utf8");
  const data3 = join(base, "data3");
  const home3 = join(base, "home3");
  const ins3 = await installPlugin(data3, src3, { profile: "local", home: home3, agents: [], confirmed: true });
  const wild3 = spawnWild(ins3.sourceDir);
  await new Promise((r) => setTimeout(r, 200));
  const ad3 = await adoptPlugin(data3, ins3.sourceDir, { profile: "local", home: home3, force: true, allowUnmarked: true, confirmed: true, agents: [] });
  check("adoptPlugin 注册能力前强制清理野进程", ad3.ok === true && (await waitDead(wild3)) && !!readRegistry(data3).plugins["mcp-adopt-demo"], JSON.stringify({ ok: ad3.ok, wild3, alive: alive(wild3), err: ad3.error || "" }));

  // 4) 前端/路由静态断言：停止/更新/重新接管按钮与 stop 路由调用 stopPlugin（非 pausePlugin）
  const appSrc = readFileSync(join(process.cwd(), "gui", "app.js"), "utf8");
  const srvSrc = readFileSync(join(process.cwd(), "engine", "gui-server.mjs"), "utf8");
  check("GUI 卡片含 停止/更新/重新接管 按钮与更新弹窗（目录或 ZIP）", appSrc.includes('data-mcp-act="stop"') && appSrc.includes('data-mcp-act="update"') && appSrc.includes('data-mcp-act="resync"') && appSrc.includes("mcpUpdDir") && appSrc.includes("mcpUpdZip") && appSrc.includes("mcp-plugins/stop") && appSrc.includes("mcp-plugins/upload") && appSrc.includes("mcp-plugins/install") && appSrc.includes("mcp-plugins/adopt"));
  check("stop 路由调用 stopPlugin(force:true,scanWild:true) 而非 pausePlugin", /\/api\/mcp-plugins\/stop[\s\S]{0,900}stopPlugin\(dd, id, \{ home: homedir\(\), force: true, scanWild: true \}\)/.test(srvSrc) && !/\/api\/mcp-plugins\/stop[\s\S]{0,600}pausePlugin\(/.test(srvSrc));
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}

console.log(fail ? "\nMCP PLUGINS FAIL " + fail : "\nMCP PLUGINS OK");
process.exit(fail ? 1 : 0);
