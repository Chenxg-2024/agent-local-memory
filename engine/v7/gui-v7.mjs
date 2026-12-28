// v7 F2 GUI backend + standalone console page (/v7, /api/v7/*).
import { existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { loadMemoryState, saveMemoryState, loadProject, matchProfiles, approveCandidate, approveR0Candidate, feedbackProfile } from "./memory-layers.mjs";
import { assembleRound, selfCheckInjection, loadLLMSettings, publicLLMSettings, saveLLMSettings } from "./budget-inject.mjs";
import { patrol } from "./patrol.mjs";

function files(dataDir) { return { state: join(dataDir, "memory", "v7-state.json"), llm: join(dataDir, "memory", "llm.json") }; }
function loadState(dataDir) { const f = files(dataDir).state; return existsSync(f) ? loadMemoryState(f) : null; }
function saveState(dataDir, state) { const f = files(dataDir).state; mkdirSync(dirname(f), { recursive: true }); saveMemoryState(f, state); }
function listCandidates(state, layer, project) {
  if (layer === "R0") return state.r0.candidates.map((c) => ({ layer: "R0", id: c.id, text: String(c.text || "").slice(0, 500), status: c.status, evidenceCount: (c.evidenceRefs || []).length }));
  const layers = layer ? [layer] : ["M", "R1", "H"];
  const out = [];
  for (const l of layers) for (const c of (state.candidates[l] || [])) {
    if (l !== "H" && project && c.projectId !== project) continue;
    out.push({ layer: l, id: c.id, projectId: c.projectId || "", groupKey: c.groupKey || "", text: String(c.text || c.rule || "").slice(0, 500), status: c.status, evidenceCount: (c.evidenceRefs || []).length });
  }
  return out;
}

export async function handleV7Api(req, res, parsed, origin, ctx) {
  const { dataDir, reply, readBody } = ctx;
  const p = parsed.pathname;
  if (!p.startsWith("/api/v7/")) return false;
  const method = req.method || "GET";
  const state = loadState(dataDir);
  const needState = () => { if (!state) { reply(res, 404, { ok: false, error: "v7-state-not-found" }, origin); return false; } return true; };
  if (p === "/api/v7/config") {
    const f = files(dataDir).llm;
    if (method === "GET") { reply(res, 200, { ok: true, settings: publicLLMSettings(loadLLMSettings(f)) }, origin); return true; }
    if (method === "POST") {
      let b = {}; try { b = JSON.parse((await readBody(req)) || "{}"); } catch { reply(res, 400, { ok: false, error: "bad-json" }, origin); return true; }
      const r = saveLLMSettings(f, { provider: b.provider, baseUrl: b.baseUrl, model: b.model, apiKey: b.apiKey }, { secret: b.secret || "" });
      reply(res, r.ok ? 200 : 400, r, origin); return true;
    }
  }
  if (method === "GET" && p === "/api/v7/projects") {
    if (!needState()) return true;
    const projects = Object.values(state.projects).map((pr) => ({ id: pr.id, name: pr.name, path: pr.path, displayPath: pr.displayPath || pr.path, aliases: pr.aliases || [], deleted: !!pr.deleted, memories: (pr.memories || []).filter((m) => m.status === "active").length, rules: (pr.rules || []).filter((r) => r.status === "active").length }));
    reply(res, 200, { ok: true, projects }, origin); return true;
  }
  if (method === "GET" && p === "/api/v7/overview") {
    if (!needState()) return true;
    const project = parsed.searchParams.get("project") || "";
    const queryText = parsed.searchParams.get("q") || "";
    if (!project) { reply(res, 400, { ok: false, error: "project-required" }, origin); return true; }
    const lp = loadProject(state, project);
    if (!lp.ok) { reply(res, lp.error === "project-deleted" ? 410 : 404, { ok: false, error: lp.error }, origin); return true; }
    const round = assembleRound(state, project, { text: queryText }, { profile: parsed.searchParams.get("profile") || "8000" });
    reply(res, 200, { ok: true, project: project, memories: lp.memories.map((m) => ({ id: m.id, text: m.text, provenance: m.provenance })), rules: lp.rules.map((r) => ({ id: r.id, text: r.text })), strategies: lp.strategies.map((s) => ({ id: s.id, text: s.text })), budget_report: round.ok ? round.budget_report : { error: round.error }, selfCheck: round.ok ? selfCheckInjection(round, state, project, { text: queryText }) : { ok: false }, candidates: { M: state.candidates.M.filter((c) => c.projectId === project).length, R1: state.candidates.R1.filter((c) => c.projectId === project).length, H: state.candidates.H.length, R0: state.r0.candidates.length }, counts: { memories: lp.memories.length, rules: lp.rules.length, strategies: lp.strategies.length } }, origin);
    return true;
  }
  if (method === "GET" && p === "/api/v7/candidates") {
    if (!needState()) return true;
    const layer = String(parsed.searchParams.get("layer") || "").toUpperCase();
    const project = parsed.searchParams.get("project") || "";
    if (layer && !["M", "R1", "H", "R0"].includes(layer)) { reply(res, 400, { ok: false, error: "bad-layer" }, origin); return true; }
    const candidates = listCandidates(state, layer, project);
    reply(res, 200, { ok: true, total: candidates.length, candidates }, origin); return true;
  }
  if (method === "POST" && p === "/api/v7/candidates/decide") {
    if (!needState()) return true;
    let b = {}; try { b = JSON.parse((await readBody(req)) || "{}"); } catch { reply(res, 400, { ok: false, error: "bad-json" }, origin); return true; }
    if (b.by !== "user") { reply(res, 403, { ok: false, error: "manual-approval-required" }, origin); return true; }
    const layer = String(b.layer || "").toUpperCase();
    if (layer === "R0" && b.ackFullQuote !== true) { reply(res, 400, { ok: false, error: "full-quote-review-required" }, origin); return true; }
    const r = layer === "R0" ? approveR0Candidate(state, String(b.id || ""), { by: "user", approve: b.approve === true, ackFullQuote: b.ackFullQuote === true }) : approveCandidate(state, layer, String(b.id || ""), { by: "user", approve: b.approve === true, ackFullQuote: b.ackFullQuote === true });
    if (r.ok) saveState(dataDir, state);
    reply(res, r.ok ? 200 : 400, r, origin); return true;
  }
  if (method === "GET" && p === "/api/v7/profiles") {
    if (!needState()) return true;
    const q = parsed.searchParams.get("q") || "";
    if (q) { reply(res, 200, { ok: true, hits: matchProfiles(state, { text: q }) }, origin); return true; }
    reply(res, 200, { ok: true, profiles: state.profiles.map((pr) => ({ id: pr.id, groupKey: pr.groupKey, status: pr.status, rule: pr.rule, hits: pr.hits || 0, ignores: pr.ignores || 0, evidenceCount: (pr.evidenceRefs || []).length })) }, origin); return true;
  }
  if (method === "POST" && p === "/api/v7/patrol") {
    if (!needState()) return true;
    let b = {}; try { b = JSON.parse((await readBody(req)) || "{}"); } catch { reply(res, 400, { ok: false, error: "bad-json" }, origin); return true; }
    const pr = patrol(state, { now: Date.now(), validProjectIds: Object.keys(state.projects) });
    if (b.apply === true) saveState(dataDir, state);
    reply(res, 200, { ok: true, applied: b.apply === true, summary: pr.summary, queues: pr.queues }, origin); return true;
  }
  reply(res, 404, { ok: false, error: "not-found" }, origin); return true;
}

function v7GuiHtmlLegacy() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>ALM v7 记忆控制台</title>
<style>body{font-family:system-ui,sans-serif;margin:0;display:flex;height:100vh}aside{width:280px;border-right:1px solid #ddd;padding:10px;overflow:auto;background:#f7f7f8}#projects li{padding:6px;cursor:pointer;border-radius:6px}#projects li.sel{background:#dbeafe}main{flex:1;padding:14px;overflow:auto}section{border:1px solid #ddd;border-radius:8px;padding:10px;margin-bottom:10px}button{margin:2px;padding:3px 8px}pre{white-space:pre-wrap;word-break:break-all;background:#fafafa;padding:6px;border-radius:6px}input{margin:2px}</style></head><body>
<aside><h3>项目（双击切换并过滤）</h3><ul id="projects"></ul><div><label>Token<input id="token" size="18"></label><button onclick="saveToken()">保存</button></div><p id="sel"></p></aside>
<main><h2>ALM v7 记忆控制台</h2>
<section id="overview-sec"><h3>预算用量 / 当前项目</h3><input id="q" placeholder="场景查询" size="40"><button onclick="refreshAll()">查询</button><pre id="overview">请双击左侧项目</pre></section>
<section id="candidates-sec"><h3>候选审批（仅用户）</h3><button onclick="loadCandidates('')">全部</button><button onclick="loadCandidates('M')">M</button><button onclick="loadCandidates('R1')">R1</button><button onclick="loadCandidates('H')">H</button><button onclick="loadCandidates('R0')">R0</button><pre id="candidates"></pre></section>
<section id="profiles-sec"><h3>用户画像</h3><button onclick="loadProfiles()">刷新画像</button><pre id="profiles"></pre></section>
<section id="patrol-sec"><h3>巡检</h3><button onclick="runPatrol(false)">只读巡检</button><button onclick="runPatrol(true)">巡检并落盘</button><pre id="patrol"></pre></section>
<section id="config-sec"><h3>参数（LLM，apiKey 掩码）</h3><input id="provider" placeholder="provider"><input id="baseUrl" placeholder="baseUrl"><input id="model" placeholder="model"><input id="apiKey" type="password" placeholder="apiKey"><input id="secret" type="password" placeholder="secret"><button onclick="saveConfig()">保存参数</button><pre id="config"></pre></section>
</main><script>
let selected="";let state={projects:[],selected:""};
function token(){return localStorage.getItem("alm_v7_token")||document.getElementById("token").value||""}
function saveToken(){localStorage.setItem("alm_v7_token",document.getElementById("token").value);}
async function api(path,opt){opt=opt||{};opt.headers=Object.assign({"content-type":"application/json","authorization":"Bearer "+token()},opt.headers||{});const r=await fetch(path,opt);return r.json();}
async function loadProjects(){const j=await api("/api/v7/projects");state.projects=j.projects||[];const ul=document.getElementById("projects");ul.innerHTML="";for(const p of state.projects){const li=document.createElement("li");li.textContent=p.name+" ("+p.id+")";li.dataset.project=p.id;li.title=p.path;li.ondblclick=function(){selectProject(p.id)};if(p.id===selected)li.className="sel";ul.appendChild(li);}}
function selectProject(id){selected=id;document.getElementById("sel").textContent="已切换并过滤项目: "+id;loadProjects();refreshAll();loadCandidates("");}
async function refreshAll(){if(!selected){return}const q=document.getElementById("q").value||"";const j=await api("/api/v7/overview?project="+encodeURIComponent(selected)+"&q="+encodeURIComponent(q));document.getElementById("overview").textContent=JSON.stringify(j,null,2);}
async function loadCandidates(layer){const j=await api("/api/v7/candidates?layer="+encodeURIComponent(layer)+(selected&&layer!=="H"&&layer!=="R0"?"&project="+encodeURIComponent(selected):""));const box=document.getElementById("candidates");box.textContent=JSON.stringify(j,null,2);if(j.ok){for(const c of j.candidates){const row=document.createElement("div");row.textContent="["+c.layer+"] "+c.text+" ";const ok=document.createElement("button");ok.textContent="批准";ok.onclick=function(){decide(c.layer,c.id,true)};const no=document.createElement("button");no.textContent="拒绝";no.onclick=function(){decide(c.layer,c.id,false)};row.appendChild(ok);row.appendChild(no);box.appendChild(row);}}}
async function decide(layer,id,approve){const j=await api("/api/v7/candidates/decide",{method:"POST",body:JSON.stringify({layer:layer,id:id,approve:approve,by:"user"})});document.getElementById("patrol").textContent=JSON.stringify(j,null,2);loadCandidates(layer);refreshAll();}
async function loadProfiles(){const j=await api("/api/v7/profiles");document.getElementById("profiles").textContent=JSON.stringify(j,null,2);}
async function runPatrol(apply){const j=await api("/api/v7/patrol",{method:"POST",body:JSON.stringify({apply:apply})});document.getElementById("patrol").textContent=JSON.stringify(j,null,2);}
async function loadConfig(){const j=await api("/api/v7/config");document.getElementById("config").textContent=JSON.stringify(j,null,2);}
async function saveConfig(){const b={provider:document.getElementById("provider").value,baseUrl:document.getElementById("baseUrl").value,model:document.getElementById("model").value,apiKey:document.getElementById("apiKey").value,secret:document.getElementById("secret").value};const j=await api("/api/v7/config",{method:"POST",body:JSON.stringify(b)});document.getElementById("apiKey").value="";document.getElementById("secret").value="";document.getElementById("config").textContent=JSON.stringify(j,null,2);}
loadProjects();loadConfig();loadProfiles();
</script></body></html>`;
}

export const V7_GUI_CSS = "body{font-family:system-ui,sans-serif;margin:0;display:flex;height:100vh}aside{width:280px;border-right:1px solid #ddd;padding:10px;overflow:auto;background:#f7f7f8}#projects li{padding:6px;cursor:pointer;border-radius:6px}#projects li.sel{background:#dbeafe}main{flex:1;padding:14px;overflow:auto}section{border:1px solid #ddd;border-radius:8px;padding:10px;margin-bottom:10px}button{margin:2px;padding:3px 8px}pre{white-space:pre-wrap;word-break:break-all;background:#fafafa;padding:6px;border-radius:6px}input{margin:2px}.row{border-bottom:1px solid #eee;padding:4px 0}";

export const V7_GUI_JS = [
  "let selected='';",
  "function token(){return localStorage.getItem('alm_v7_token')||(document.getElementById('token')&&document.getElementById('token').value)||''}",
  "async function api(path,opt){opt=opt||{};opt.headers=Object.assign({'content-type':'application/json','authorization':'Bearer '+token()},opt.headers||{});const r=await fetch(path,opt);return r.json();}",
  "async function loadProjects(){const j=await api('/api/v7/projects');const ul=document.getElementById('projects');ul.textContent='';for(const p of (j.projects||[])){const li=document.createElement('li');li.textContent=p.name+' ('+p.id+')';li.dataset.project=p.id;li.title=p.path;li.addEventListener('dblclick',function(){selectProject(p.id)});if(p.id===selected)li.className='sel';ul.appendChild(li);}}",
  "function selectProject(id){selected=id;document.getElementById('sel').textContent='已切换并过滤项目: '+id;loadProjects();refreshAll();loadCandidates('');}",
  "async function refreshAll(){if(!selected)return;const q=document.getElementById('q').value||'';const j=await api('/api/v7/overview?project='+encodeURIComponent(selected)+'&q='+encodeURIComponent(q));document.getElementById('overview').textContent=JSON.stringify(j,null,2);}",
  "async function loadCandidates(layer){const j=await api('/api/v7/candidates?layer='+encodeURIComponent(layer)+(selected&&layer!=='H'&&layer!=='R0'?'&project='+encodeURIComponent(selected):''));const box=document.getElementById('candidates');box.textContent=JSON.stringify(j,null,2);if(j.ok){for(const c of j.candidates){const row=document.createElement('div');row.className='row';row.textContent='['+c.layer+'] '+c.text+' ';if(!c.status||c.status==='candidate'||c.status==='pending'){const ok=document.createElement('button');ok.textContent='批准';ok.addEventListener('click',function(){decide(c.layer,c.id,true)});const no=document.createElement('button');no.textContent='拒绝';no.addEventListener('click',function(){decide(c.layer,c.id,false)});row.appendChild(ok);row.appendChild(no);}box.appendChild(row);}}}",
  "async function decide(layer,id,approve){const body={layer:layer,id:id,approve:approve,by:'user'};if(layer==='R0'){const ck=document.getElementById('ackFullQuote');if(!ck.checked){document.getElementById('patrol').textContent='R0 批准需先勾选已阅读全文引文';return;}body.ackFullQuote=true;}const j=await api('/api/v7/candidates/decide',{method:'POST',body:JSON.stringify(body)});document.getElementById('patrol').textContent=JSON.stringify(j,null,2);loadCandidates(layer);refreshAll();}",
  "async function loadProfiles(){const j=await api('/api/v7/profiles');document.getElementById('profiles').textContent=JSON.stringify(j,null,2);}",
  "async function runPatrol(apply){const j=await api('/api/v7/patrol',{method:'POST',body:JSON.stringify({apply:apply})});document.getElementById('patrol').textContent=JSON.stringify(j,null,2);}",
  "async function loadConfig(){const j=await api('/api/v7/config');document.getElementById('config').textContent=JSON.stringify(j,null,2);}",
  "async function saveConfig(){const b={provider:document.getElementById('provider').value,baseUrl:document.getElementById('baseUrl').value,model:document.getElementById('model').value,apiKey:document.getElementById('apiKey').value,secret:document.getElementById('secret').value};const j=await api('/api/v7/config',{method:'POST',body:JSON.stringify(b)});document.getElementById('apiKey').value='';document.getElementById('secret').value='';document.getElementById('config').textContent=JSON.stringify(j,null,2);}",
  "function bind(){document.getElementById('token-save').addEventListener('click',function(){localStorage.setItem('alm_v7_token',document.getElementById('token').value);});document.getElementById('q-btn').addEventListener('click',refreshAll);for(const b of document.querySelectorAll('[data-cand-layer]'))b.addEventListener('click',function(){loadCandidates(b.dataset.candLayer)});document.getElementById('profiles-btn').addEventListener('click',loadProfiles);document.getElementById('patrol-ro').addEventListener('click',function(){runPatrol(false)});document.getElementById('patrol-apply').addEventListener('click',function(){runPatrol(true)});document.getElementById('config-save').addEventListener('click',saveConfig);}",
  "bind();loadProjects();loadConfig();loadProfiles();",
].join("\n");

export function v7GuiHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>ALM v7 记忆控制台</title><link rel="stylesheet" href="/v7.css"></head><body>
<aside><h3>项目（双击切换并过滤）</h3><ul id="projects"></ul><div><label>Token<input id="token" size="18"></label><button id="token-save">保存</button></div><p id="sel"></p></aside>
<main><h2>ALM v7 记忆控制台</h2>
<section id="overview-sec"><h3>预算用量 / 当前项目</h3><input id="q" placeholder="场景查询" size="40"><button id="q-btn">查询</button><pre id="overview">请双击左侧项目</pre></section>
<section id="candidates-sec"><h3>候选审批（仅用户）</h3><button data-cand-layer="">全部</button><button data-cand-layer="M">M</button><button data-cand-layer="R1">R1</button><button data-cand-layer="H">H</button><button data-cand-layer="R0">R0</button><label><input type="checkbox" id="ackFullQuote">已阅读全文引文（R0 批准必须勾选）</label><pre id="candidates"></pre></section>
<section id="profiles-sec"><h3>用户画像</h3><button id="profiles-btn">刷新画像</button><pre id="profiles"></pre></section>
<section id="patrol-sec"><h3>巡检</h3><button id="patrol-ro">只读巡检</button><button id="patrol-apply">巡检并落盘</button><pre id="patrol"></pre></section>
<section id="config-sec"><h3>参数（LLM，apiKey 掩码）</h3><input id="provider" placeholder="provider"><input id="baseUrl" placeholder="baseUrl"><input id="model" placeholder="model"><input id="apiKey" type="password" placeholder="apiKey"><input id="secret" type="password" placeholder="secret"><button id="config-save">保存参数</button><pre id="config"></pre></section>
</main><script src="/v7.js"></script></body></html>`;
}
