// 1.5.9：MCP 插件识别、宿主写入、skill 纳入、篡改拒绝。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { detectPlugin, installPlugin, listPlugins, setAgents, setAutostart, setGlobalEnabled, autostartPlugins, startPlugin, uninstallPlugin, readRegistry, verifyAdmission } from "../engine/mcp-plugins.mjs";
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
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}

console.log(fail ? "\nMCP PLUGINS FAIL " + fail : "\nMCP PLUGINS OK");
process.exit(fail ? 1 : 0);
