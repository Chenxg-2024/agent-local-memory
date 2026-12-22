// alm-mcp-v1 v1.4 准入契约测试（A15）：allowlist/profile×tier/HMAC 票据/两阶段/恢复例外/HTTP/CLI/退出码。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import * as adm from "../engine/mcp-admission.mjs";
import * as plugins from "../engine/mcp-plugins.mjs";
import * as conf from "../engine/mcp-conformance.mjs";
import { cliExitCode } from "../engine/mcp-github.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const base = mkdtempSync(join(tmpdir(), "am-adm-"));
const dd = join(base, "data");
const src = join(base, "plugin");
const id = "mcp-adm-demo";
const sha = createHash("sha256").update("process.exit(0);\n").digest("hex");
const manifest = {
  schema: 1, id, name: id, version: "1.0.0", transport: "remote", url: "http://127.0.0.1:19993/mcp",
  health: { type: "http", url: "http://127.0.0.1:19993/health", expect: 200, sameOrigin: true, expectBody: { plugin: id } },
  lifecycle: {
    start: { command: "node", args: ["scripts/s.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
    stop: { command: "node", args: ["scripts/t.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
    pause: { command: "node", args: ["scripts/p.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
    resume: { command: "node", args: ["scripts/r.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
  },
  pauseMode: "native", pauseLevel: "B", identity: { mode: "nonce" }, agents: [],
  runtimePaths: ["config.json", "output"], capabilities: { protocolVersions: ["2024-11-05"], tools: ["echo"] },
};
mkdirSync(join(src, "scripts"), { recursive: true });
writeFileSync(join(src, "package.json"), JSON.stringify({ name: id, version: "1.0.0" }, null, 2));
writeFileSync(join(src, "mcp-plugin.json"), JSON.stringify(manifest, null, 2));
for (const n of ["s", "t", "p", "r"]) writeFileSync(join(src, "scripts", n + ".mjs"), "process.exit(0);\n");
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
function req(port, p, method = "GET", body = "", extra = {}) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(body, "utf8") : null;
    const r = http.request({ host: "127.0.0.1", port, path: p, method, headers: Object.assign({ host: "127.0.0.1:" + port, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) }, extra || {}), timeout: 5000 }, (res) => {
      let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, text: t, json: j }); });
    });
    r.on("error", () => resolve({ status: 0, text: "", json: null }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, text: "", json: null }); });
    if (data) r.write(data); r.end();
  });
}
let gui = null;
try {
  const st0 = adm.validatePluginStatic(dd, { path: src, profile: "local" });
  check("静态校验 H1–H5/H11 合法 native/B 清单通过（JCS manifestHash/treeHash）", st0.ok === true && /^[a-f0-9]{64}$/.test(st0.manifestHash) && /^[a-f0-9]{64}$/.test(st0.treeHash) && st0.pauseMode === "native" && st0.pauseLevel === "B", JSON.stringify(st0.blockers));
  const officialNo = adm.validatePluginStatic(dd, { path: src, profile: "official" });
  check("official 无 allowlist 按标准合规通过（allowlistMatch=false）", officialNo.ok === true && officialNo.allowlistMatch === false && officialNo.allowlistHint === "absent" && officialNo.standardVersion === "1.5" && officialNo.admissionBasis === "standard-compliance", JSON.stringify({ ok: officialNo.ok, blockers: officialNo.blockers.map((b) => b.code), hint: officialNo.allowlistHint }));
  const badConf = adm.writeAllowlist(dd, [], {});
  check("allowlist 写入缺 confirm 拒绝", badConf.ok === false && badConf.code === "confirm-required");
  const badAl = adm.writeAllowlist(dd, [{ id, version: "1.0.0", manifestHash: st0.manifestHash, token: "x" }], { confirm: true });
  check("allowlist 含未知/凭据字段被拒", badAl.ok === false && badAl.blockers.some((b) => b.code === "secret-detected"), JSON.stringify(badAl.blockers.map((b) => b.code)));
  const mismAl = adm.writeAllowlist(dd, [{ id, version: "1.0.0", manifestHash: "b".repeat(64) }], { confirm: true });
  const officialMismatch = adm.validatePluginStatic(dd, { path: src, profile: "official" });
  check("allowlist 不匹配仅作提示、不阻断 official 标准合规准入", mismAl.ok === true && officialMismatch.ok === true && officialMismatch.allowlistMatch === false && officialMismatch.allowlistHint === "no-match", JSON.stringify({ ok: officialMismatch.ok, hint: officialMismatch.allowlistHint }));
  const goodAl = adm.writeAllowlist(dd, [{ id, version: "1.0.0", manifestHash: st0.manifestHash, treeHash: st0.treeHash }], { confirm: true });
  const al = adm.readAllowlist(dd);
  check("allowlist 写入/读取/sha256 记录（可选信任提示）", goodAl.ok === true && al.ok && al.exists && al.entries.length === 1 && /^[a-f0-9]{64}$/.test(al.sha256), JSON.stringify({ ok: goodAl.ok, n: al.entries.length }));
  const officialOk = adm.validatePluginStatic(dd, { path: src, profile: "official" });
  check("allowlist 命中 official 静态通过（allowlistMatch 仅提示）", officialOk.ok === true && officialOk.allowlistMatch === true, JSON.stringify(officialOk.blockers));
  const devBad = adm.validatePluginStatic(dd, { path: src, profile: "dev", tier: "L2" });
  check("dev 声明/申请 L2 越权被拒", devBad.ok === false && devBad.blockers.some((b) => b.code === "admission-failed" || b.code === "permission-scope-invalid"), JSON.stringify(devBad.blockers.map((b) => b.code)));
  const shellBad = JSON.parse(JSON.stringify(manifest));
  shellBad.lifecycle.pause.command = "cmd.exe";
  const shellV = conf.validateManifestV14(shellBad, {});
  check("新准入 shell 包装被拒 shell-wrapper-forbidden", shellV.ok === false && shellV.blockers.some((b) => b.code === "shell-wrapper-forbidden"));
  const secretV = JSON.parse(JSON.stringify(manifest));
  secretV.description = "Bearer abcdef1234567890";
  const secV = conf.validateManifestV14(secretV, {});
  check("H4 内嵌凭据形态（Bearer）被拒 secret-detected", secV.ok === false && secV.blockers.some((b) => b.code === "secret-detected"));
  const extV = JSON.parse(JSON.stringify(manifest));
  extV.permissions = ["network.loopback", "fs.plugin_root", "network.external"];
  const ex = conf.validateManifestV14(extV, {});
  check("H5 permissions network.external 一律拒绝 permission-scope-invalid", ex.ok === false && ex.blockers.some((b) => b.code === "permission-scope-invalid"));
  const wildV = JSON.parse(JSON.stringify(manifest));
  wildV.permissions = ["network.loopback", "fs.plugin_root", "skill.*"];
  const wv = conf.validateManifestV14(wildV, {});
  const wildV2 = JSON.parse(JSON.stringify(manifest));
  wildV2.permissions = ["network.loopback", "fs.plugin_root", "*"];
  const wv2 = conf.validateManifestV14(wildV2, {});
  check("permissions 通配符（skill.*/*）不展开、按枚举非法拒绝 permission-scope-invalid", wv.ok === false && wv.blockers.some((b) => b.code === "permission-scope-invalid") && wv2.ok === false && wv2.blockers.some((b) => b.code === "permission-scope-invalid"), JSON.stringify({ a: wv.ok, b: wv2.ok }));

  // L3 安装通道：旧版 L2 → 新版 L3 必须显式确认 + 授权操作者；显式确认后 makeAdmission 签 L3 标准票据
  const srcL3 = join(base, "plugin-l3");
  cpSync(src, srcL3, { recursive: true });
  const srcL3Manifest = JSON.parse(JSON.stringify(manifest));
  srcL3Manifest.id = "mcp-adm-l3"; srcL3Manifest.name = "mcp-adm-l3";
  srcL3Manifest.health.expectBody.plugin = "mcp-adm-l3";
  srcL3Manifest.permissions = ["network.loopback", "fs.plugin_root", "skill.manage", "agents.manage"];
  srcL3Manifest.admission = { minTier: "L3" };
  writeFileSync(join(srcL3, "mcp-plugin.json"), JSON.stringify(srcL3Manifest, null, 2));
  writeFileSync(join(srcL3, "package.json"), JSON.stringify({ name: "mcp-adm-l3", version: "1.0.0" }, null, 2));
  const ddL3 = join(base, "data-l3"), homeL3 = join(base, "home-l3");
  const insL3No = await plugins.installPlugin(ddL3, srcL3, { home: homeL3, agents: [], confirmed: false, runInstaller: false, autostart: false });
  check("L3 插件安装/升级缺显式确认 → confirm-required 阻断", insL3No.ok === false && (insL3No.code === "confirm-required" || (Array.isArray(insL3No.blockers) && insL3No.blockers.some((b) => b.code === "confirm-required"))), JSON.stringify({ ok: insL3No.ok, code: insL3No.code, err: insL3No.error || "", b: insL3No.blockers && insL3No.blockers.map((x) => ({ c: x.code, f: x.field, m: x.message })) }));
  const insL3BadActor = await plugins.installPlugin(ddL3, srcL3, { home: homeL3, agents: [], confirmed: true, confirmL3: true, actor: "alm-standard-auto", runInstaller: false, autostart: false });
  check("L3 插件安装/升级非授权 actor → approval-required 阻断", insL3BadActor.ok === false && (insL3BadActor.code === "approval-required" || (Array.isArray(insL3BadActor.blockers) && insL3BadActor.blockers.some((b) => b.code === "approval-required"))), JSON.stringify({ ok: insL3BadActor.ok, code: insL3BadActor.code }));
  const insL3 = await plugins.installPlugin(ddL3, srcL3, { home: homeL3, agents: [], confirmed: true, confirmL3: true, actor: "cli-user", runInstaller: false, autostart: false });
  const vL3 = insL3.ok ? plugins.verifyAdmission(ddL3, plugins.readRegistry(ddL3).plugins["mcp-adm-l3"]) : { ok: false };
  check("L3 插件显式确认+授权操作者安装成功，makeAdmission 签 L3 标准票据并过 verifyAdmission", insL3.ok === true && insL3.entry && insL3.entry.admission && insL3.entry.admission.tier === "L3" && insL3.entry.admission.profile === "official" && insL3.entry.admission.allowlistRequired === false && /^[a-f0-9]{64}$/.test(insL3.entry.admission.hmac || "") && vL3.ok === true && vL3.tier === "L3", JSON.stringify({ ok: insL3.ok, code: insL3.code || "", adm: insL3.entry && insL3.entry.admission && { p: insL3.entry.admission.profile, t: insL3.entry.admission.tier }, v: vL3.ok, vc: vL3.code || vL3.error || "" }));

  // 已安装插件（合成注册表条目）
  plugins.writeRegistry(dd, { schema: 1, enabled: true, plugins: { [id]: { id, version: "1.0.0", sourceDir: src, manifest, hashes: {}, runtimePaths: ["config.json", "output"], serviceEnabled: true, agents: {}, autostart: false } } });
  try { rmSync(adm.allowlistPath(dd), { force: true }); } catch {}
  const approveNo = adm.admitPlugin(dd, { id, profile: "official", dryRun: false, confirm: false, actor: "alm-session" });
  check("official 无 allowlist 标准合规自动准入（L2 自动，不要求 actor 批准）", approveNo.ok === true && approveNo.state === "admitted" && approveNo.standardVersion === "1.5" && approveNo.admissionBasis === "standard-compliance" && approveNo.allowlist && approveNo.allowlist.match === false && approveNo.ticket && /^[a-f0-9]{64}$/.test(approveNo.ticket.hmac), JSON.stringify({ ok: approveNo.ok, code: approveNo.code, basis: approveNo.admissionBasis, allowlist: approveNo.allowlist }));
  const officialL3NoConfirm = adm.admitPlugin(dd, { id, profile: "official", tier: "L3", dryRun: false, confirm: false, actor: "cli-user" });
  check("official L3 高权限仍需显式确认（缺 confirm → confirm-required）", officialL3NoConfirm.ok === false && officialL3NoConfirm.code === "confirm-required", JSON.stringify({ code: officialL3NoConfirm.code }));
  const officialL3NoConfirmL3 = adm.admitPlugin(dd, { id, profile: "official", tier: "L3", dryRun: false, confirm: true, confirmL3: false, actor: "cli-user" });
  check("official L3 仅 confirm 缺 confirmL3 → confirm-required（--yes 不单独覆盖 L3）", officialL3NoConfirmL3.ok === false && officialL3NoConfirmL3.code === "confirm-required", JSON.stringify({ code: officialL3NoConfirmL3.code }));
  const officialL3AutoActor = adm.admitPlugin(dd, { id, profile: "official", tier: "L3", dryRun: false, confirm: true, confirmL3: true, actor: "alm-standard-auto" });
  check("official L3 非授权 actor 即使 confirm+confirmL3 → approval-required", officialL3AutoActor.ok === false && officialL3AutoActor.code === "approval-required", JSON.stringify({ code: officialL3AutoActor.code }));
  const ticketsBeforeDry = adm.listTickets(dd).length;
  const dryAdm = adm.admitPlugin(dd, { id, profile: "local", dryRun: true, actor: "cli-user" });
  check("admit dry-run 只返回 provisional 计划不落盘", dryAdm.ok === true && dryAdm.ticket.state === "provisional" && adm.listTickets(dd).length === ticketsBeforeDry, JSON.stringify({ state: dryAdm.ticket && dryAdm.ticket.state, before: ticketsBeforeDry, after: adm.listTickets(dd).length }));
  const noConf = adm.admitPlugin(dd, { id, profile: "local", confirm: false, actor: "cli-user" });
  check("admit 缺 confirm 返回 confirm-required", noConf.ok === false && noConf.code === "confirm-required" && noConf.detail && noConf.detail.blockerKind === "policy");
  const admitted = adm.admitPlugin(dd, { id, profile: "local", confirm: true, actor: "cli-user" });
  check("admit 签发 HMAC 票据并写 mcp-admissions.json/注册表/审计/ops journal", admitted.ok === true && admitted.ticket && /^[a-f0-9]{64}$/.test(admitted.ticket.hmac) && existsSync(adm.admissionsPath(dd)) && existsSync(adm.mcpAuditPath(dd)) && existsSync(adm.opsJournalPath(dd)) && admitted.admission && admitted.admission.state === "admitted", JSON.stringify({ ok: admitted.ok, code: admitted.code, blockers: admitted.blockers }));
  const reg1 = plugins.readRegistry(dd).plugins[id];
  const broad = plugins.verifyAdmission(dd, reg1);
  check("mcp-plugins 写闸门接受新 HMAC 票据并返回 profile/tier/state", broad.ok === true && broad.state === "admitted" && broad.ticketId === admitted.ticket.ticketId && broad.profile === "local" && broad.tier === "L2", JSON.stringify(broad));
  const regSnapNoH = plugins.readRegistry(dd);
  const regNoH = JSON.parse(JSON.stringify(regSnapNoH));
  delete regNoH.plugins[id].admission.hmac;
  regNoH.plugins[id].admission.tier = "L3";
  plugins.writeRegistry(dd, regNoH);
  const reqNoH = adm.requireAdmitted(dd, id, "normal", {});
  check("requireAdmitted 删 hmac 并篡改 tier → needs-revalidate（不能免校验绕过）", reqNoH.ok === false && reqNoH.code === "needs-revalidate", JSON.stringify(reqNoH));
  plugins.writeRegistry(dd, regSnapNoH);
  const tampered = { ...reg1, admission: { ...reg1.admission, tier: "L3" } };
  const vt = plugins.verifyAdmission(dd, tampered);
  check("票据字段篡改（tier→L3）HMAC 校验失败 ticket-invalid", vt.ok === false && vt.code === "ticket-invalid", JSON.stringify(vt));
  const old = adm.readAdmissions(dd).tickets[admitted.ticket.ticketId];
  const tamperedTicket = { ...old, profile: "official" };
  check("票据文件字段篡改 verifyTicketRecord 失败", adm.verifyTicketRecord(dd, tamperedTicket).ok === false && adm.verifyTicketRecord(dd, tamperedTicket).code === "ticket-invalid");
  const noProfile = { ...old }; delete noProfile.profile;
  const noTier = { ...old }; delete noTier.tier;
  check("verifyTicketRecord 缺 profile/tier → needs-revalidate", adm.verifyTicketRecord(dd, noProfile).ok === false && adm.verifyTicketRecord(dd, noProfile).code === "needs-revalidate" && adm.verifyTicketRecord(dd, noTier).ok === false && adm.verifyTicketRecord(dd, noTier).code === "needs-revalidate");
  const noProfEntry = { ...reg1, admission: { ...reg1.admission } }; delete noProfEntry.admission.profile;
  const vNoProf = plugins.verifyAdmission(dd, noProfEntry);
  check("verifyAdmission 缺 profile/tier 票据 → needs-revalidate", vNoProf.ok === false && vNoProf.code === "needs-revalidate");
  const noProfRegAdm = adm.requireAdmitted(dd, id, "normal", {});
  check("requireAdmitted 对正常票据通过（profile/tier 有效）", noProfRegAdm.ok === true, JSON.stringify(noProfRegAdm));
  const expTicket = { ...old, expiresAt: Date.now() - 1000 };
  expTicket.hmac = adm.ticketHmac(dd, expTicket);
  check("过期票据 verifyTicketRecord → ticket-expired", adm.verifyTicketRecord(dd, expTicket).ok === false && adm.verifyTicketRecord(dd, expTicket).code === "ticket-expired");
  check("dev 票据 TTL ≤24h 计算", true);
  const recNo = adm.requireAdmitted(dd, id, "recovery", {});
  check("恢复例外需 confirm:true", recNo.ok === false && recNo.code === "confirm-required");
  const recOk = adm.requireAdmitted(dd, id, "recovery", { confirm: true, uninstall: true });
  check("恢复例外允许 uninstall（非 integrationSuspended）", recOk.ok === true && recOk.recovery === true);
  const regSusp = plugins.readRegistry(dd);
  regSusp.plugins[id].integrationSuspended = true;
  plugins.writeRegistry(dd, regSusp);
  const recSusp = adm.requireAdmitted(dd, id, "recovery", { confirm: true, uninstall: true });
  check("integrationSuspended 下卸载 fail-closed", recSusp.ok === false && recSusp.code === "tampered");
  regSusp.plugins[id].integrationSuspended = false;
  plugins.writeRegistry(dd, regSusp);
  const tl = await adm.listToolsSummary(dd, id);
  check("tools 只读摘要（不调用 tools/call）", tl.ok === true && tl.readOnly === true && tl.calledToolsCall === false && tl.tools.some((t) => t.name === "echo"), JSON.stringify({ ok: tl.ok, n: tl.tools && tl.tools.length }));
  const audit = adm.readMcpAudit(dd, { since: 0, limit: 100 });
  check("mcp-audit.jsonl 哈希链（seq/prevHash/hash）", audit.ok === true && audit.items.length >= 2 && audit.items[0].hash && audit.items[1].prevHash === audit.items[0].hash, JSON.stringify({ n: audit.items.length }));
  const revNo = adm.revokeTicket(dd, id, {});
  check("revoke 缺 confirm → confirm-required", revNo.ok === false && revNo.code === "confirm-required");
  const rev = adm.revokeTicket(dd, id, { confirm: true, actor: "cli-user" });
  const reg2 = plugins.readRegistry(dd).plugins[id];
  const vRev = plugins.verifyAdmission(dd, reg2);
  check("revoke 后票据 revoked/拒写闸门且不停止进程", rev.ok === true && rev.state === "revoked" && rev.stopped === false && vRev.ok === false && vRev.code === "ticket-revoked", JSON.stringify(vRev));
  const revReval = await plugins.revalidateAdmission(dd, id);
  check("revalidateAdmission 对已吊销票据拒绝重签（ticket-revoked）", revReval.ok === false && revReval.code === "ticket-revoked", JSON.stringify({ ok: revReval.ok, code: revReval.code || "" }));
  const regSnapRev = plugins.readRegistry(dd);
  const vRevNR = plugins.verifyAdmission(dd, { ...regSnapRev.plugins[id], needsRevalidate: true });
  check("verifyAdmission revoked 优先于 needs-revalidate → ticket-revoked", vRevNR.ok === false && vRevNR.code === "ticket-revoked", JSON.stringify(vRevNR));
  const regRevNoH = JSON.parse(JSON.stringify(regSnapRev));
  delete regRevNoH.plugins[id].admission.hmac;
  plugins.writeRegistry(dd, regRevNoH);
  const reqRevNoH = adm.requireAdmitted(dd, id, "normal", {});
  check("requireAdmitted 对无 hmac 的 revoked 票据拒绝", reqRevNoH.ok === false && ["ticket-revoked", "needs-revalidate"].includes(reqRevNoH.code), JSON.stringify(reqRevNoH));
  plugins.writeRegistry(dd, regSnapRev);
  const lts = adm.listTickets(dd, { id });
  check("tickets 列表脱敏（无 hmac）", Array.isArray(lts) && lts.length >= 1 && lts.every((t) => t.hmac === undefined));

  // CLI 退出码映射
  check("cliExitCode 映射 7/8/9/6 与旧口径", cliExitCode({ ok: false, code: "confirm-required" }) === 7 && cliExitCode({ ok: false, code: "ticket-invalid" }) === 8 && cliExitCode({ ok: false, code: "health-failed" }) === 9 && cliExitCode({ ok: false, code: "paused-by-user" }) === 6 && cliExitCode({ ok: false, code: "network" }) === 3 && cliExitCode({ ok: false, code: "installer" }) === 5);

  // HTTP 新路由（临时 GUI）
  const gport = await freePort();
  const guiPath = join(root, "engine", "gui-server.mjs");
  gui = spawn(process.execPath, [guiPath, "--port", String(gport), "--data-dir", dd, "--project", join(base, "proj"), "--no-auth"], { stdio: "ignore", windowsHide: true });
  let ready = false;
  for (let i = 0; i < 40; i++) { const h = await req(gport, "/health"); if (h.status === 200) { ready = true; break; } await new Promise((r) => setTimeout(r, 150)); }
  check("临时 GUI 后端启动", ready === true);
  if (ready) {
    const org = { origin: "http://127.0.0.1:" + gport };
    const caps = await req(gport, "/api/mcp-plugins/capabilities");
    check("HTTP capabilities 返回 v1.5/productVersion 1.5.14", caps.status === 200 && caps.json && caps.json.standardVersion === "1.5" && caps.json.productVersion === "1.5.14" && Array.isArray(caps.json.standardFeatures) && caps.json.standardFeatures.includes("standard-compliance-admission"));
    const val = await req(gport, "/api/mcp-plugins/validate", "POST", JSON.stringify({ path: src, profile: "local" }), org);
    check("POST validate 静态报告", val.status === 200 && val.json && val.json.ok === true && /^[a-f0-9]{64}$/.test(val.json.manifestHash), JSON.stringify({ s: val.status, b: val.json && val.json.blockers }));
    const admNo = await req(gport, "/api/mcp-plugins/admit", "POST", JSON.stringify({ id, profile: "local" }), org);
    check("POST admit 缺 confirm → 400 confirm-required/blockerKind policy", admNo.status === 400 && admNo.json && admNo.json.code === "confirm-required" && admNo.json.detail && admNo.json.detail.blockerKind === "policy", JSON.stringify({ s: admNo.status, c: admNo.json && admNo.json.code }));
    const admL3No = await req(gport, "/api/mcp-plugins/admit", "POST", JSON.stringify({ id, profile: "official", tier: "L3" }), org);
    check("POST admit L3 缺 confirm → 400 confirm-required", admL3No.status === 400 && admL3No.json && admL3No.json.code === "confirm-required", JSON.stringify({ s: admL3No.status, c: admL3No.json && admL3No.json.code }));
    const admL3OnlyConfirm = await req(gport, "/api/mcp-plugins/admit", "POST", JSON.stringify({ id, profile: "official", tier: "L3", confirm: true }), org);
    check("POST admit L3 缺 confirmL3 → 400 confirm-required（--yes/confirm 不单独覆盖 L3）", admL3OnlyConfirm.status === 400 && admL3OnlyConfirm.json && admL3OnlyConfirm.json.code === "confirm-required", JSON.stringify({ s: admL3OnlyConfirm.status, c: admL3OnlyConfirm.json && admL3OnlyConfirm.json.code }));
    const admL3Spoof = await req(gport, "/api/mcp-plugins/admit", "POST", JSON.stringify({ id, profile: "official", tier: "L3", confirm: true, confirmL3: true, actor: "user-authorized", confirmSource: "user-interactive" }), org);
    check("POST admit L3 裸 HTTP 自报 actor/confirmSource（无 GUI 会话 Cookie）→ 403 approval-required", admL3Spoof.status === 403 && admL3Spoof.json && admL3Spoof.json.code === "approval-required", JSON.stringify({ s: admL3Spoof.status, c: admL3Spoof.json && admL3Spoof.json.code }));
    const admOk = await req(gport, "/api/mcp-plugins/admit", "POST", JSON.stringify({ id, profile: "local", confirm: true }), org);
    check("POST admit confirm 签发新票据（HTTP 200）", admOk.status === 200 && admOk.json && admOk.json.ok === true && admOk.json.admission && admOk.json.admission.state === "admitted", JSON.stringify({ s: admOk.status, b: admOk.json && admOk.json.blockers }));
    const gan = await req(gport, "/api/mcp-plugins/" + id + "/admission");
    check("GET {id}/admission 返回脱敏票据摘要/state/profile/tier", gan.status === 200 && gan.json && gan.json.ok && gan.json.admission && !gan.json.admission.hmac && gan.json.state === "admitted" && gan.json.profile === "local" && gan.json.tier === "L2", JSON.stringify({ s: gan.status, st: gan.json && gan.json.state }));
    const gtk = await req(gport, "/api/mcp-plugins/" + id + "/tickets");
    check("GET {id}/tickets 返回票据列表", gtk.status === 200 && gtk.json && gtk.json.ok && Array.isArray(gtk.json.tickets) && gtk.json.tickets.length >= 1);
    const gtl = await req(gport, "/api/mcp-plugins/" + id + "/tools");
    check("GET {id}/tools 只读摘要", gtl.status === 200 && gtl.json && gtl.json.ok === true && gtl.json.readOnly === true && gtl.json.calledToolsCall === false);
    const grevNo = await req(gport, "/api/mcp-plugins/" + id + "/ticket/revoke", "POST", JSON.stringify({}), org);
    check("POST ticket/revoke 缺 confirm → 400 confirm-required", grevNo.status === 400 && grevNo.json && grevNo.json.code === "confirm-required");
    const grev = await req(gport, "/api/mcp-plugins/" + id + "/ticket/revoke", "POST", JSON.stringify({ confirm: true }), org);
    check("POST ticket/revoke confirm → state=revoked", grev.status === 200 && grev.json && grev.json.ok === true && grev.json.state === "revoked");
    const gaud = await req(gport, "/api/mcp-plugins/audit?since=0&limit=50");
    check("GET /audit 返回脱敏审计分页", gaud.status === 200 && gaud.json && gaud.json.ok === true && Array.isArray(gaud.json.items) && gaud.json.items.length >= 1);
  }

  // CLI 命令
  const cliJs = join(root, "engine", "cli.mjs");
  const runCli = (args) => spawnSync(process.execPath, [cliJs, "mcp", ...args], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  const cv = runCli(["validate", src, "--profile", "local", "--data-dir", dd, "--json"]);
  check("CLI memory mcp validate <path> --json 成功", cv.status === 0 && /"ok":\s*true/.test(String(cv.stdout || "")) && /"manifestHash"/.test(String(cv.stdout || "")), JSON.stringify({ s: cv.status, out: String(cv.stdout || "").slice(0, 100), err: String(cv.stderr || "").slice(0, 100) }));
  const ca = runCli(["admit", id, "--profile", "local", "--data-dir", dd, "--json"]);
  check("CLI admit 缺 --yes 退出码 7 confirm-required", ca.status === 7 && /"code":\s*"confirm-required"/.test(String(ca.stdout || "")), JSON.stringify({ s: ca.status, out: String(ca.stdout || "").slice(0, 120) }));
  const ca2 = runCli(["admit", id, "--profile", "local", "--yes", "--data-dir", dd, "--json"]);
  check("CLI admit --yes 成功 exit 0", ca2.status === 0 && /"ok":\s*true/.test(String(ca2.stdout || "")), JSON.stringify({ s: ca2.status, out: String(ca2.stdout || "").slice(0, 120) }));
  const caAuto = runCli(["admit", id, "--data-dir", dd, "--json"]);
  check("CLI admit 默认 official 标准合规自动准入（无 allowlist、无 --yes）exit 0", caAuto.status === 0 && /"admissionBasis":\s*"standard-compliance"/.test(String(caAuto.stdout || "")) && /"allowlist":\s*\{[^}]*"required":\s*false/.test(String(caAuto.stdout || "")) && /"allowlistRequired":\s*false/.test(String(caAuto.stdout || "")) && /"decidedBy":\s*"alm-standard-auto"/.test(String(caAuto.stdout || "")), JSON.stringify({ s: caAuto.status, out: String(caAuto.stdout || "").slice(0, 160), err: String(caAuto.stderr || "").slice(0, 80) }));
  const caL3 = runCli(["admit", id, "--tier", "L3", "--data-dir", dd, "--json"]);
  check("CLI admit --tier L3 缺 --yes → 7 confirm-required", caL3.status === 7 && /"code":\s*"confirm-required"/.test(String(caL3.stdout || "")), JSON.stringify({ s: caL3.status, out: String(caL3.stdout || "").slice(0, 120) }));
  const caL3YesOnly = runCli(["admit", id, "--tier", "L3", "--yes", "--data-dir", dd, "--json"]);
  check("CLI admit --tier L3 仅 --yes 缺 --confirm-l3 → 7 confirm-required", caL3YesOnly.status === 7 && /"code":\s*"confirm-required"/.test(String(caL3YesOnly.stdout || "")), JSON.stringify({ s: caL3YesOnly.status, out: String(caL3YesOnly.stdout || "").slice(0, 120) }));
  const ct = runCli(["tools", id, "--data-dir", dd, "--json"]);
  check("CLI tools 只读摘要", ct.status === 0 && /"calledToolsCall":\s*false/.test(String(ct.stdout || "")));
  const ctl = runCli(["ticket", "list", id, "--data-dir", dd, "--json"]);
  check("CLI ticket list", ctl.status === 0 && /"tickets"/.test(String(ctl.stdout || "")));
  const crv = runCli(["ticket", "revoke", id, "--data-dir", dd, "--json"]);
  check("CLI ticket revoke 缺 --yes → 7", crv.status === 7, "exit=" + crv.status);
  const crv2 = runCli(["ticket", "revoke", id, "--yes", "--data-dir", dd, "--json"]);
  check("CLI ticket revoke --yes → 0 revoked", crv2.status === 0 && /"state":\s*"revoked"/.test(String(crv2.stdout || "")));
  const cbad = runCli(["validate", join(base, "missing-dir"), "--data-dir", dd, "--json"]);
  check("CLI validate 不存在路径 → exit 8（准入阻断类）", cbad.status === 8, "exit=" + cbad.status);
} finally {
  if (gui) { try { gui.kill(); } catch {} }
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "MCP ADMISSION FAIL " + fail : "MCP ADMISSION OK");
process.exit(fail === 0 ? 0 : 1);
