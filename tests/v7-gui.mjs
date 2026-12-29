import { readFileSync, mkdtempSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { distill } from "../engine/v7/distill.mjs";
import { createMemoryState, addProject, registerProfiles, importDistill, saveMemoryState } from "../engine/v7/memory-layers.mjs";
import { handleV7Api, v7GuiHtml, V7_GUI_JS, V7_GUI_CSS } from "../engine/v7/gui-v7.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const W = join(HERE, "..");
let fail = 0;
const check = (n, ok, d = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + n + (d ? "  :: " + d : "")); if (!ok) fail++; };
const NOW = Date.parse("2026-12-26T12:00:00Z");
const fixture = JSON.parse(readFileSync(new URL("./fixtures/v7/five-projects.json", import.meta.url), "utf8"));
const tmpRoot = mkdtempSync(join(tmpdir(), "v7-gui-"));
const dataDir = join(tmpRoot, "data"); mkdirSync(join(dataDir, "memory"), { recursive: true });
const stateFile = join(dataDir, "memory", "v7-state.json");
const state = createMemoryState();
for (const p of fixture.projects) {
  addProject(state, { id: p.id, name: p.name, path: p.path, aliases: p.aliases, now: NOW });
  const d = distill(p.events, { projectId: p.id, now: NOW, llmMode: "available" });
  registerProfiles(state, d.profiles, { now: NOW });
  importDistill(state, p.id, d, { now: NOW });
}
importDistill(state, "proj_ops_release", { memories: [{ id: "g_cand_m", status: "candidate", text: "GUI 候选记忆：发布前需复核证据清单", evidenceRefs: [{ quote: "x" }] }], rules: [], profiles: [], r0Candidates: [] }, { now: NOW });
state.candidates.H.push({ id: "g_cand_h", groupKey: "gui-cand-h", layer: "H", scope: "user", status: "candidate", rule: "GUI 候选画像", text: "GUI 候选画像", triggers: { keywords: ["gui"] }, evidenceRefs: [{ quote: "GUI 候选画像" }] });
state.r0.candidates.push({ id: "g_r0", layer: "R0", scope: "global", status: "candidate", requiresApproval: true, provenance: "governance_candidate", text: "所有项目发布前都必须先跑全量检查", evidenceRefs: [{ quote: "所有项目发布前都必须先跑全量检查" }] });
saveMemoryState(stateFile, state);

const reply = (res, status, obj, origin) => { res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": origin || "*" }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((ok, bad) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => ok(b)); req.on("error", bad); });
const server = createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://127.0.0.1");
    const origin = "http://127.0.0.1";
    if (req.method === "GET" && u.pathname === "/v7") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(v7GuiHtml()); return; }
    if (req.method === "GET" && u.pathname === "/v7.js") { res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" }); res.end(V7_GUI_JS); return; }
    if (req.method === "GET" && u.pathname === "/v7.css") { res.writeHead(200, { "content-type": "text/css; charset=utf-8" }); res.end(V7_GUI_CSS); return; }
    const handled = await handleV7Api(req, res, u, origin, { dataDir, reply, readBody });
    if (!handled) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error: "nf" })); }
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = "http://127.0.0.1:" + server.address().port;
const getJ = async (p) => { const r = await fetch(base + p); return { status: r.status, json: await r.json() }; };
const postJ = async (p, body) => { const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };

const page = await fetch(base + "/v7"); const html = await page.text();
const jsRes = await fetch(base + "/v7.js"); const js = await jsRes.text();
const cssRes = await fetch(base + "/v7.css"); const css = await cssRes.text();
const noInlineScript = !/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && !/\son[a-z]+\s*=/i.test(html);
check("F2 GUI page /v7 external JS/CSS, CSP-safe (no inline script/handlers)", page.status === 200 && jsRes.status === 200 && cssRes.status === 200 && html.includes('id="projects"') && html.includes('src="/v7.js"') && html.includes('href="/v7.css"') && html.includes('id="candidates-sec"') && html.includes('id="profiles-sec"') && html.includes('id="patrol-sec"') && html.includes('id="config-sec"') && html.includes("双击切换并过滤") && html.includes('id="ackFullQuote"') && noInlineScript);
check("F2 GUI JS implements dblclick project filter + overview project param + user approval", js.includes("addEventListener('dblclick'") && js.includes("selectProject") && js.includes("/api/v7/overview?project=") && js.includes("ackFullQuote") && js.includes("by:'user'") && !js.includes("onclick="));
let r;
r = await getJ("/api/v7/projects");
check("F2 api projects lists 5 projects with memory/rule counts", r.status === 200 && r.json.ok === true && r.json.projects.length === 5 && r.json.projects.every((p) => p.id && p.path && typeof p.memories === "number"));
r = await getJ("/api/v7/overview?project=proj_data_analysis&q=GMV");
const ovP1 = r.json;
r = await getJ("/api/v7/overview?project=proj_ops_release&q=" + encodeURIComponent("发布前先备份并跑 change-gate"));
const ovOps = r.json;
const p1Texts = ovP1.memories.map((m) => m.text); const opsTexts = ovOps.memories.map((m) => m.text);
check("F2 overview project filter isolates M/R1 and shows budget<=8000 + selfCheck", ovP1.ok && ovOps.ok && ovP1.budget_report.used <= 8000 && ovOps.budget_report.used <= 8000 && ovP1.selfCheck.ok === true && ovOps.selfCheck.ok === true && p1Texts.length >= 1 && opsTexts.length >= 1 && opsTexts.every((t) => !p1Texts.includes(t)) && ovP1.rules.length === 0 && ovOps.rules.length >= 1, JSON.stringify({ p1: ovP1.counts, ops: ovOps.counts }));
r = await getJ("/api/v7/overview");
check("F2 overview requires project", r.status === 400 && r.json.error === "project-required");
r = await getJ("/api/v7/candidates?layer=M&project=proj_ops_release");
const cM = r.json.candidates || [];
check("F2 candidates list M filtered by project", r.status === 200 && r.json.ok === true && cM.some((c) => c.id === "g_cand_m"));
r = await getJ("/api/v7/candidates?layer=R0");
check("F2 candidates list R0", r.status === 200 && r.json.candidates.some((c) => c.id === "g_r0"));
const decAuto = await postJ("/api/v7/candidates/decide", { layer: "M", id: "g_cand_m", by: "auto", approve: true });
const decUser = await postJ("/api/v7/candidates/decide", { layer: "M", id: "g_cand_m", by: "user", approve: true });
const afterDec = JSON.parse(readFileSync(stateFile, "utf8"));
check("F2 decide requires user; approves persist state + history", decAuto.status === 403 && decAuto.json.error === "manual-approval-required" && decUser.status === 200 && decUser.json.ok === true && !afterDec.candidates.M.some((c) => c.id === "g_cand_m") && afterDec.history.some((h) => h.action === "approve-candidate" && h.by === "user"));
const r0No = await postJ("/api/v7/candidates/decide", { layer: "R0", id: "g_r0", by: "user", approve: true });
const r0Yes = await postJ("/api/v7/candidates/decide", { layer: "R0", id: "g_r0", by: "user", approve: true, ackFullQuote: true });
const afterR0 = JSON.parse(readFileSync(stateFile, "utf8"));
check("F2 R0 decide requires ackFullQuote then persists active R0", r0No.status === 400 && r0No.json.error === "full-quote-review-required" && r0Yes.status === 200 && r0Yes.json.ok === true && afterR0.r0.active.length >= 1 && afterR0.r0.candidates.find((c) => c.id === "g_r0").status === "approved");
r = await getJ("/api/v7/profiles");
check("F2 profiles list has active profiles", r.status === 200 && r.json.ok === true && r.json.profiles.some((p) => p.status === "active"));
r = await getJ("/api/v7/profiles?q=" + encodeURIComponent("帮我做数据分析 HTML 报告"));
check("F2 profiles match returns signature skill", r.status === 200 && r.json.hits.some((h) => h.groupKey === "report-html-signature" && h.callSkill === "watermark-author"));
r = await postJ("/api/v7/patrol", { apply: true });
check("F2 patrol apply persists and returns summary", r.status === 200 && r.json.ok === true && r.json.applied === true && !!r.json.summary);
r = await getJ("/api/v7/config");
check("F2 config default local-strata masked view", r.status === 200 && r.json.ok === true && r.json.settings.provider === "local-strata");
const passVal = "guiVal12345678";
const cfgNo = await postJ("/api/v7/config", { provider: "openai-compatible", apiKey: passVal });
const cfgOk = await postJ("/api/v7/config", { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1234/v1", model: "strata", apiKey: passVal, secret: "guiUnitSecret" });
const cfgGet = await getJ("/api/v7/config");
check("F2 config save requires secret, returns masked, no plaintext", cfgNo.status === 400 && cfgNo.json.error === "llm-secret-required" && cfgOk.status === 200 && cfgOk.json.settings.apiKeyMasked === "••••5678" && cfgGet.json.settings.provider === "openai-compatible" && !JSON.stringify(cfgOk.json).includes(passVal) && !JSON.stringify(cfgGet.json).includes(passVal));
server.close();

const gs = readFileSync(join(W, "engine", "gui-server.mjs"), "utf8");
check("F2 gui-server wired /api/v7/* + /v7 page + external js/css + resolved dataDir", gs.includes("/api/v7/") && gs.includes("handleV7Api") && gs.includes('parsed.pathname === "/v7"') && gs.includes("/v7.js") && gs.includes("V7_GUI_JS") && gs.includes("dataDir: resolveDataDir(dataDir)"));
const appFixed = createHash("sha256").update(readFileSync(join(W, "gui", "app.js"))).digest("hex").toUpperCase();
check("F2 GUI memory terms unified to v7 layers (app.js hash locked; T201 first-screen skeleton/retry + T203 coldread timeout + T304 filterIncludeToolLog + M5 T501–T503 refreshed hash; 1.6.0-fixed-r3 顶栏高度动态/市场双视图/端口默认8784/统一表格)", appFixed === "E35009844BFDE0156A7A6B3ED7E9C1B40E330C159D96DE7C517F0A54C35C030F" && appFixed !== "7A898FA36C242DF898AFC703EE67EA2749BBCFFBF0E95971BEFA890A8A642898", appFixed);
check("F2 v7 state/llm files created under dataDir/memory", existsSync(stateFile) && existsSync(join(dataDir, "memory", "llm.json")));
console.log(fail === 0 ? "V7 GUI OK" : "V7 GUI FAIL " + fail);
process.exitCode = fail ? 1 : 0;
