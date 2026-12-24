import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import net from "node:net";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as conf from "../engine/mcp-conformance.mjs";
import { pluginCapabilities } from "../engine/mcp-plugins.mjs";
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sha = createHash("sha256").update("process.exit(0);\n").digest("hex");
const base = mkdtempSync(join(tmpdir(), "am-v14-"));
const pluginDir = join(base, "plugin"); mkdirSync(pluginDir, { recursive: true });
writeFileSync(join(pluginDir, "package.json"), JSON.stringify({ name: "mcp-v14-demo", version: "1.0.0" }, null, 2));
for (const n of ["s.mjs", "t.mjs", "p.mjs", "r.mjs"]) writeFileSync(join(pluginDir, n), "process.exit(0);\n");
const manifest = {
  schema: 1, id: "mcp-v14-demo", name: "mcp-v14-demo", version: "1.0.0", transport: "remote",
  url: "http://127.0.0.1:19994/mcp", health: { type: "http", url: "http://127.0.0.1:19994/health", expect: 200, sameOrigin: true, expectBody: { plugin: "mcp-v14-demo" } },
  lifecycle: {
    start: { command: "node", args: ["s.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
    stop: { command: "node", args: ["t.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
    pause: { command: "node", args: ["p.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
    resume: { command: "node", args: ["r.mjs"], cwd: ".", timeoutMs: 5000, sha256: sha },
  },
  pauseMode: "native", pauseLevel: "B", agents: [], runtimePaths: ["config.json", "output"],
};
writeFileSync(join(pluginDir, "mcp-plugin.json"), JSON.stringify(manifest, null, 2));
const native = conf.validateManifestV14(manifest);
check("native v1.4 manifest 通过", native.ok === true, JSON.stringify(native.blockers));
const stopOnlyMissing = { ...manifest, pauseMode: "stop-only", pauseLevel: "A" };
const so1 = conf.validateManifestV14(stopOnlyMissing);
check("stop-only 缺 queue.persistence 被拒", so1.ok === false && so1.blockers.some((b) => b.code === "queue-persistence-missing"), JSON.stringify(so1.blockers));
const stopOnlyOk = { ...stopOnlyMissing, queue: { persistence: { path: "output/queue.json", format: "json" } } };
const so2 = conf.validateManifestV14(stopOnlyOk, { profile: "local" });
check("stop-only 带合法 queue.persistence 通过", so2.ok === true, JSON.stringify(so2.blockers));
const shellBad = { ...manifest, lifecycle: { ...manifest.lifecycle, pause: { ...manifest.lifecycle.pause, command: "cmd.exe" } } };
const sb = conf.validateManifestV14(shellBad);
check("新准入 shell 包装被拒", sb.ok === false && sb.blockers.some((b) => b.code === "shell-wrapper-forbidden"), JSON.stringify(sb.blockers));
const legacyManifest = { ...manifest, pauseMode: undefined, pauseLevel: undefined, lifecycle: { start: { command: "cmd.exe", args: ["/c", "start.bat"], cwd: ".", timeoutMs: 5000 }, stop: { command: "cmd.exe", args: ["/c", "stop.bat"], cwd: ".", timeoutMs: 5000 } } };
const lg = conf.validateManifestV14(legacyManifest, { legacy: true });
check("legacy 0.10.x 豁免仅 warning 可通过", lg.ok === true && lg.warnings.some((w) => w.code === "legacy-v14-exempt"), JSON.stringify({ b: lg.blockers, w: lg.warnings }));
const cap = pluginCapabilities(join(base, "data"));
check("capabilities 暴露 v1.5/productVersion/测试通道/暂停恢复/标准自动准入", cap.standard === "alm-mcp-v1" && cap.standardVersion === "1.5" && cap.productVersion === "1.5.14" && Array.isArray(cap.standardFeatures) && cap.standardFeatures.length === 7 && cap.standardFeatures.includes("pause-resume") && cap.standardFeatures.includes("api-test-channel") && cap.standardFeatures.includes("standard-compliance-admission") && cap.features.pauseResume === true && cap.features.apiTestChannel === true && cap.features.standardComplianceAdmission === true);
const r1 = await conf.runMcpTest({ dataDir: join(base, "data"), path: pluginDir, suites: ["manifest", "error-envelope"], confirm: true, dryRun: true });
check("测试通道静态套件通过", r1.ok === true && r1.standardVersion === "1.5" && r1.suites.length === 2, JSON.stringify(r1.blockers));
const r2 = await conf.runMcpTest({ dataDir: join(base, "data"), path: pluginDir, confirm: false });
check("测试通道缺 confirm 被拒", r2.ok === false && r2.blockers[0].code === "confirm-required");
const r3 = await conf.runMcpTest({ dataDir: join(base, "data"), path: pluginDir, suites: ["manifest", "pause-resume"], confirm: true, dryRun: true });
check("沙箱套件真实执行：缺可运行脚本返回 sandbox-start-failed blocker 不伪造通过", r3.ok === false && r3.blockers.some((b) => b.code === "sandbox-start-failed"), JSON.stringify(r3.blockers));
// HTTP 测试通道：一次性 HMAC 票据/一次提交/短 TTL 报告/作用域/过期/审计 fail-closed/CLI
const dd = join(base, "data");
const port = await new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const child = spawn(process.execPath, [new URL("../engine/gui-server.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--port", String(port), "--data-dir", dd, "--project", join(base, "proj"), "--no-auth"], { cwd: join(process.cwd()), stdio: "ignore", windowsHide: true });
function req(path, method = "GET", body = "", extra = {}) { return new Promise((resolve) => { const r = http.request({ host: "127.0.0.1", port, path, method, headers: Object.assign({ host: "127.0.0.1:" + port }, body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}, extra || {}), timeout: 15000 }, (res) => { let t = ""; res.on("data", (c) => t += c); res.on("end", () => resolve({ status: res.statusCode, text: t, json: (() => { try { return JSON.parse(t); } catch { return null; } })() })); }); r.on("error", () => resolve({ status: 0, text: "" })); r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, text: "" }); }); if (body) r.write(body); r.end(); }); }
const originH = { origin: "http://127.0.0.1:" + port };
const postTest = (token, body, extra = {}) => req("/api/mcp-admission/test", "POST", JSON.stringify(body), Object.assign({}, originH, token ? { authorization: "Bearer " + token } : {}, extra || {}));
try {
  let ready = false;
  for (let i = 0; i < 40; i++) { const h = await req("/health"); if (h.status === 200) { ready = true; break; } await new Promise((r) => setTimeout(r, 150)); }
  check("临时 GUI 后端启动", ready === true);
  const c = await req("/api/mcp-plugins/capabilities");
  check("HTTP capabilities 返回 v1.5/productVersion 1.5.14", c.status === 200 && c.json && c.json.standard === "alm-mcp-v1" && c.json.standardVersion === "1.5" && c.json.productVersion === "1.5.14" && c.json.standardFeatures.includes("api-test-channel") && c.json.standardFeatures.includes("standard-compliance-admission") && c.json.features && c.json.features.pauseResume === true && c.json.features.apiTestChannel === true);
  const noTok = await postTest("", { path: pluginDir, confirm: true, dryRun: true });
  check("HTTP 测试通道无票据返回 401 test-token-required", noTok.status === 401 && noTok.json && noTok.json.code === "test-token-required", JSON.stringify({ s: noTok.status, c: noTok.json && noTok.json.code }));
  const tok1 = conf.issueTestToken(dd, { path: pluginDir });
  check("签发一次性 HMAC 测试票据（默认 120s、绑定 path 作用域）", tok1.ok === true && tok1.ttlSec === 120 && tok1.testToken.startsWith("almtest.v1.") && tok1.scope && /^[a-f0-9]{64}$/.test(tok1.scope.pathHash), JSON.stringify({ ttl: tok1.ttlSec, scope: tok1.scope }));
  const noOrigin = await postTest(tok1.testToken, { path: pluginDir, confirm: true, dryRun: true }, { origin: "" });
  check("HTTP 测试通道缺回环 Origin 返回 403 origin-invalid", noOrigin.status === 403 && noOrigin.json && noOrigin.json.code === "origin-invalid", JSON.stringify({ s: noOrigin.status, c: noOrigin.json && noOrigin.json.code }));
  const nf = await postTest(tok1.testToken, { path: pluginDir, confirm: false, dryRun: true });
  check("HTTP 测试通道缺 confirm 返回 409 且票据未消费", nf.status === 409 && nf.json && nf.json.code === "confirm-required" && conf.verifyTestToken(dd, tok1.testToken).ok === true, JSON.stringify({ s: nf.status, c: nf.json && nf.json.code }));
  const t = await postTest(tok1.testToken, { path: pluginDir, suites: ["manifest", "error-envelope"], confirm: true, dryRun: true });
  const reportId = t.json && t.json.testId;
  check("HTTP /api/mcp-admission/test 带票据返回报告与 reportUrl", t.status === 200 && t.json && t.json.ok === true && t.json.standardVersion === "1.5" && t.json.redacted === true && t.json.reportUrl === "/api/mcp-admission/test/" + reportId && typeof t.json.expiresAt === "string", JSON.stringify({ s: t.status, b: t.json && t.json.blockers, url: t.json && t.json.reportUrl }));
  const reused = await postTest(tok1.testToken, { path: pluginDir, confirm: true, dryRun: true });
  check("同一测试票据二次提交被拒（一次性）", reused.status === 401 && reused.json && reused.json.code === "test-token-used", JSON.stringify({ s: reused.status, c: reused.json && reused.json.code }));
  const rep = await req(t.json.reportUrl, "GET", "", { authorization: "Bearer " + tok1.testToken });
  check("GET reportUrl 带同一票据读取该次脱敏报告", rep.status === 200 && rep.json && rep.json.testId === reportId && rep.json.reportUrl === t.json.reportUrl && rep.json.redacted === true && !Object.prototype.hasOwnProperty.call(rep.json, "jti") && !JSON.stringify(rep.json).includes(dd), JSON.stringify({ s: rep.status, id: rep.json && rep.json.testId }));
  const repNoTok = await req(t.json.reportUrl, "GET");
  check("GET reportUrl 无票据返回 401", repNoTok.status === 401);
  const repOther = await req("/api/mcp-admission/test/test-00000000deadbeef", "GET", "", { authorization: "Bearer " + tok1.testToken });
  check("票据不能读取其他测试报告（403 test-token-scope）", repOther.status === 403 && repOther.json && repOther.json.code === "test-token-scope", JSON.stringify({ s: repOther.status, c: repOther.json && repOther.json.code }));
  const tokScope = conf.issueTestToken(dd, { pluginId: "other-plugin" });
  const scopeRej = await postTest(tokScope.testToken, { path: pluginDir, confirm: true, dryRun: true });
  check("测试票据作用域不匹配返回 403 且不消费", scopeRej.status === 403 && scopeRej.json && scopeRej.json.code === "test-token-scope" && conf.verifyTestToken(dd, tokScope.testToken).ok === true, JSON.stringify({ s: scopeRej.status, c: scopeRej.json && scopeRej.json.code }));
  const tok2 = conf.issueTestToken(dd, {});
  const sandbox = await postTest(tok2.testToken, { path: pluginDir, suites: ["manifest", "pause-resume"], confirm: true, dryRun: true });
  check("沙箱套件真实执行失败时带票据提交返回 422 报告含 blocker 不伪造通过", sandbox.status === 422 && sandbox.json && sandbox.json.ok === false && sandbox.json.blockers.some((b) => b.code === "sandbox-start-failed"), JSON.stringify({ s: sandbox.status, b: sandbox.json && sandbox.json.blockers.map((x) => x.code) }));
  const sboxRep = await req(sandbox.json.reportUrl, "GET", "", { authorization: "Bearer " + tok2.testToken });
  check("失败报告仍可在有效期内由同票据读取", sboxRep.status === 200 && sboxRep.json && sboxRep.json.ok === false && sboxRep.json.testId === sandbox.json.testId);
  const now0 = Date.now();
  const tokExp = conf.issueTestToken(dd, { now: now0 - 60000, ttlSec: 5 });
  const vExp = conf.verifyTestToken(dd, tokExp.testToken, { now: now0 });
  const subExp = await conf.submitMcpTestWithToken({ dataDir: dd, token: tokExp.testToken, body: { path: pluginDir, confirm: true }, origin: "http://127.0.0.1:" + port, loopback: true, now: now0 });
  check("过期测试票据被拒（verify test-token-expired / 提交 401）", vExp.ok === false && vExp.code === "test-token-expired" && subExp.status === 401 && subExp.body.code === "test-token-expired", JSON.stringify({ v: vExp.code, s: subExp.status }));
  // 审计 fail-closed：把 audit.log 换成目录使审计不可写 → 503 且票据未消费、不执行；恢复后同票据可提交成功
  const auditFile = join(dd, "logs", "audit.log");
  rmSync(auditFile, { force: true });
  mkdirSync(auditFile, { recursive: true });
  const tok3 = conf.issueTestToken(dd, {});
  const audFail = await postTest(tok3.testToken, { path: pluginDir, suites: ["manifest"], confirm: true, dryRun: true });
  check("审计不可写时测试通道 fail-closed 返回 503 audit-unavailable", audFail.status === 503 && audFail.json && audFail.json.code === "audit-unavailable", JSON.stringify({ s: audFail.status, c: audFail.json && audFail.json.code }));
  rmSync(auditFile, { recursive: true, force: true });
  const afterAud = await postTest(tok3.testToken, { path: pluginDir, suites: ["manifest"], confirm: true, dryRun: true });
  check("审计恢复后同一票据未消费可成功提交", afterAud.status === 200 && afterAud.json && afterAud.json.ok === true, JSON.stringify({ s: afterAud.status, b: afterAud.json && afterAud.json.blockers }));
  const root = fileURLToPath(new URL("..", import.meta.url));
  const cli = join(root, "engine", "cli.mjs");
  const cTok = spawnSync(process.execPath, [cli, "mcp", "test-token", "--data-dir", dd, "--path", pluginDir, "--json"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  check("CLI memory mcp test-token 签发一次性票据", cTok.status === 0 && /almtest\.v1\.[a-f0-9]{32}\.[a-f0-9]{64}/.test(String(cTok.stdout || "")), JSON.stringify({ code: cTok.status, out: String(cTok.stdout || "").slice(0, 90) }));
  const cTest = spawnSync(process.execPath, [cli, "mcp", "test", "--data-dir", dd, "--path", pluginDir, "--suites", "manifest,error-envelope", "--yes", "--json"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  check("CLI memory mcp test 经票据闸门通过", cTest.status === 0 && /"ok":\s*true/.test(String(cTest.stdout || "")) && /"standardVersion":\s*"1\.5"/.test(String(cTest.stdout || "")), JSON.stringify({ code: cTest.status, out: String(cTest.stdout || "").slice(0, 120), err: String(cTest.stderr || "").slice(0, 80) }));
  const cNoConfirm = spawnSync(process.execPath, [cli, "mcp", "test", "--data-dir", dd, "--path", pluginDir, "--suites", "manifest", "--json"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  check("CLI memory mcp test 缺 --yes 返回 confirm-required", /"code":\s*"confirm-required"/.test(String(cNoConfirm.stdout || "")) || /"code":\s*"confirm-required"/.test(String(cNoConfirm.stderr || "")), JSON.stringify({ code: cNoConfirm.status, out: String(cNoConfirm.stdout || "").slice(0, 100) }));
} finally { try { child.kill(); } catch {} }
try { rmSync(base, { recursive: true, force: true }); } catch {}
console.log(fail ? "MCP V14 CONFORMANCE FAIL " + fail : "MCP V14 CONFORMANCE OK");
process.exit(fail ? 1 : 0);
