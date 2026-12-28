// Author: Ansel Chen
// 1.6.0 修复轮 F4/T401：项目管理聚合（/api/projects 扩展）+ /api/projects/detail + /api/memories?projectId= 只读过滤 + 缓存写后失效 + 前端静态 DOM 断言（临时 dataDir/project，不碰真实库）。
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import net from "node:net";
import { openMemory } from "../engine/memory-engine.mjs";
import { formatToolLogText, TOOL_LOG_TAG } from "../engine/tool-log-policy.mjs";
import { resolveProjectIdentity } from "../engine/project-identity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const W = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const root = mkdtempSync(join(tmpdir(), "am-projdetail-"));
const data = join(root, "data"), projA = join(root, "projA"), projB = join(root, "projB");
mkdirSync(data, { recursive: true }); mkdirSync(projB, { recursive: true }); mkdirSync(projA, { recursive: true });
const pidA = resolveProjectIdentity(projA, { dataDir: data }).pid;
const pidB = resolveProjectIdentity(projB, { dataDir: data }).pid;
const now = Date.now();
{
  const mA = openMemory({ projectDir: projA, dataDir: data, detectRoot: false });
  await mA.add({ text: "A 项目普通记录一：渠道口径只按线上统计。", title: "A-普通1", kind: "note", priority: 4, agents: ["opencode", "claude"], ts: now - 5000 });
  await mA.add({ text: "A 项目事实：九月铺货延后。", title: "A-事实", kind: "fact", priority: 4, agents: ["opencode"], ts: now - 4000 });
  await mA.add({ text: "A 项目要点：渠道口径待确认。", title: "A-要点", kind: "note", priority: 2, agents: ["claude"], ts: now - 3000 });
  const dis = await mA.add({ text: "A 项目停用记录不应进入聚合。", title: "A-停用", kind: "note", priority: 4, agents: ["opencode"], ts: now - 2000 });
  await mA.setDisabled(dis.record ? dis.record.id : dis.id, true);
  await mA.add({ text: formatToolLogText({ input: "{\"command\":\"echo A\"}", result: "A", status: "completed" }), title: "A-tool", kind: "tool", priority: 4, ephemeral: true, expiresAt: now + 86400000, layer: "A", tags: ["shell", "completed", TOOL_LOG_TAG], ts: now - 1000, agents: ["opencode"] });
  await mA.add({ text: "A 项目最新摘要记录：缓存写后失效验证基线。", title: "A-最新摘要", kind: "note", priority: 4, agents: ["claude"], ts: now - 100 });
  await mA.add({ text: "A 项目已过期临时记录：不应进入聚合。", title: "A-过期", kind: "note", priority: 4, ephemeral: true, expiresAt: now - 1000, agents: ["opencode"], ts: now - 50 });
  const mB = openMemory({ projectDir: projB, dataDir: data, detectRoot: false });
  await mB.add({ text: "B 项目唯一记录：其他项目隔离验证。", title: "B-最新", kind: "note", priority: 4, agents: ["codex"], ts: now - 200 });
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [join(W, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", data, "--project", projA, "--no-auth"], { stdio: "ignore", windowsHide: true });
const api = async (path, opts = {}) => {
  const headers = Object.assign({}, opts.body ? { "content-type": "application/json", origin: base } : {}, opts.headers || {});
  let r;
  try { r = await fetch(base + path, Object.assign({}, opts, { headers })); } catch { return { status: 0, json: null }; }
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
};
const post = (path, obj) => api(path, { method: "POST", body: JSON.stringify(obj) });
try {
  let ready = false;
  for (let i = 0; i < 80; i++) { const h = await api("/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
  check("GUI 沙盘启动（临时 dataDir/project）", ready, "port=" + port);
  if (ready) {
    // 1) /api/projects items 聚合扩展
    const l0 = await api("/api/projects");
    const items = (l0.json && l0.json.items) || [];
    const a0 = items.find((x) => x.id === pidA), b0 = items.find((x) => x.id === pidB);
    check("GET /api/projects：items 含 summary/agents/lastAt/byKind/byPriority/byLayer/disabledCount（A/B 两项目均在）", l0.status === 200 && !!a0 && !!b0 && typeof a0.summary === "string" && a0.summary === "A-最新摘要" && a0.agents && a0.agents.claude === 3 && a0.agents.opencode === 2 && Number(a0.lastAt) === now - 100 && a0.byKind && a0.byKind.note === 3 && a0.byKind.fact === 1 && !a0.byKind.tool && a0.byPriority && a0.byPriority["4"] === 3 && a0.byPriority["2"] === 1 && a0.byLayer && a0.byLayer.M === 3 && a0.byLayer.G === 1 && a0.disabledCount === 1 && !!b0 && b0.summary === "B-最新" && b0.agents && b0.agents.codex === 1 && Number(b0.lastAt) === now - 200 && b0.byLayer && b0.byLayer.M === 1 && b0.disabledCount === 0, JSON.stringify({ a: a0 && { summary: a0.summary, agents: a0.agents, byKind: a0.byKind, byPriority: a0.byPriority, byLayer: a0.byLayer, disabledCount: a0.disabledCount, lastAt: a0.lastAt }, b: b0 && { summary: b0.summary, agents: b0.agents, byLayer: b0.byLayer } }));
    check("聚合排除 disabled / 过期 ephemeral / tool-log（disabledCount=1、byLayer={M:3,G:1}、summary 非停用/过期/工具）", !!a0 && !!a0.byKind && !a0.byKind.tool && a0.summary === "A-最新摘要" && a0.disabledCount === 1 && !!a0.byLayer && a0.byLayer.M === 3 && a0.byLayer.G === 1 && a0.agents && a0.agents.claude === 3 && a0.agents.opencode === 2, JSON.stringify({ byKind: a0 && a0.byKind, byLayer: a0 && a0.byLayer, disabledCount: a0 && a0.disabledCount, agents: a0 && a0.agents }));

    // 2) /api/projects/detail
    const dB = await api("/api/projects/detail?id=" + encodeURIComponent(pidB));
    const d = dB.json || {};
    check("GET /api/projects/detail：返回 count/summary/path/lastAt/agents/recent/pathExists/bound/byKind/byPriority/byLayer/disabledCount", dB.status === 200 && d.ok === true && d.id === pidB && Number(d.count) === 1 && d.summary === "B-最新" && typeof d.path === "string" && Number(d.lastAt) === now - 200 && d.agents && d.agents.codex === 1 && Array.isArray(d.recent) && d.recent.length === 1 && d.recent[0].title === "B-最新" && d.pathExists === true && d.bound === false && d.byKind && d.byKind.note === 1 && d.byPriority && d.byPriority["4"] === 1 && d.byLayer && d.byLayer.M === 1 && d.disabledCount === 0, JSON.stringify({ status: dB.status, id: d.id, count: d.count, summary: d.summary, pathExists: d.pathExists, bound: d.bound, recent: d.recent && d.recent.length, byLayer: d.byLayer }));
    const dA = await api("/api/projects/detail?id=" + encodeURIComponent(pidA));
    const da = dA.json || {};
    check("detail A：recent 最近 5 条不含 disabled/过期/tool-log 且按时间降序、current=true、disabledCount=1、byLayer M3/G1", dA.status === 200 && da.ok === true && da.current === true && Array.isArray(da.recent) && da.recent.length >= 3 && da.recent.length <= 5 && da.recent.every((x) => !String(x.title || "").includes("停用") && !String(x.title || "").includes("tool") && !String(x.title || "").includes("过期")) && da.recent[0].title === "A-最新摘要" && da.recent.every((x, i, arr) => i === 0 || Number(arr[i - 1].ts) >= Number(x.ts)) && da.disabledCount === 1 && da.byLayer && da.byLayer.M === 3 && da.byLayer.G === 1, JSON.stringify({ n: da.recent && da.recent.length, titles: (da.recent || []).map((x) => x.title), disabledCount: da.disabledCount, byLayer: da.byLayer }));
    const dMiss = await api("/api/projects/detail?id=no-such-pid");
    check("GET /api/projects/detail 不存在 → 404；缺 id → 400", dMiss.status === 404 && (await api("/api/projects/detail")).status === 400, String(dMiss.status));

    // 3) /api/memories?projectId= 只读过滤
    const mAll = await api("/api/memories?scope=all&all=1&limit=50");
    const mA = await api("/api/memories?scope=all&projectId=" + encodeURIComponent(pidA) + "&all=1&limit=50");
    const mB = await api("/api/memories?scope=all&projectId=" + encodeURIComponent(pidB) + "&all=1&limit=50");
    const aItems = (mA.json && mA.json.items) || [];
    const bItems = (mB.json && mB.json.items) || [];
    const allItems = (mAll.json && mAll.json.items) || [];
    check("GET /api/memories?projectId= 只读过滤：A 返回仅 A 项目、B 返回仅 B 项目，未带 projectId 仍含 A+B", mA.status === 200 && mA.json && mA.json.projectId === pidA && aItems.length >= 4 && aItems.every((x) => x.projectID === pidA) && bItems.length === 1 && bItems.every((x) => x.projectID === pidB && x.title === "B-最新") && allItems.some((x) => x.projectID === pidA) && allItems.some((x) => x.projectID === pidB), JSON.stringify({ a: aItems.length, b: bItems.length, all: allItems.length }));
    const mBad = await api("/api/memories?scope=all&projectId=no-such-pid&all=1");
    const mBad2 = await api("/api/memories?scope=all&projectId=" + encodeURIComponent(pidB) + "&q=" + encodeURIComponent("B 项目唯一记录"));
    check("projectId 不存在 → 400 invalid-project；projectId+q 在管理视图内搜索命中", mBad.status === 400 && mBad.json && mBad.json.error === "invalid-project" && mBad2.status === 200 && (mBad2.json.items || []).some((x) => x.projectID === pidB && x.title === "B-最新"), JSON.stringify({ bad: mBad.status, q: mBad2.status }));

    // 4) 缓存写后失效（5s TTL 内写操作后应立即反映）
    const l1 = await api("/api/projects"); // 命中/建立缓存
    const a1 = ((l1.json && l1.json.items) || []).find((x) => x.id === pidA);
    const addNew = await post("/api/memories", { text: "A 项目缓存失效新增记录：写后立即可见。", title: "A-缓存失效", kind: "note", priority: 4, scope: "project", agents: ["opencode"] });
    const l2 = await api("/api/projects");
    const a2 = ((l2.json && l2.json.items) || []).find((x) => x.id === pidA);
    check("缓存写后失效：POST /api/memories 后 GET /api/projects 立即更新 summary/lastAt/byKind", addNew.status === 200 && addNew.json && addNew.json.ok !== false && !!a1 && !!a2 && a2.summary === "A-缓存失效" && Number(a2.lastAt) > Number(a1.lastAt) && (a2.byKind.note || 0) === (a1.byKind.note || 0) + 1 && a2.agents.opencode === a1.agents.opencode + 1, JSON.stringify({ before: a1 && { summary: a1.summary, lastAt: a1.lastAt, note: a1.byKind && a1.byKind.note }, after: a2 && { summary: a2.summary, lastAt: a2.lastAt, note: a2.byKind && a2.byKind.note } }));
    const upd = await post("/api/projects/update", { id: pidB, alias: "B别名更新" });
    const l3 = await api("/api/projects");
    const b3 = ((l3.json && l3.json.items) || []).find((x) => x.id === pidB);
    const dB2 = await api("/api/projects/detail?id=" + encodeURIComponent(pidB));
    check("缓存写后失效：POST /api/projects/update 后列表与 detail 立即反映新 alias", upd.status === 200 && !!b3 && b3.alias === "B别名更新" && dB2.status === 200 && dB2.json && dB2.json.alias === "B别名更新", JSON.stringify({ upd: upd.status, alias: b3 && b3.alias }));

    // 5) 前端静态 DOM 断言
    const app = readFileSync(join(W, "gui", "app.js"), "utf8");
    const dbl = app.match(/ondblclick\s*=\s*\(ev\)\s*=>\s*\{[\s\S]{0,600}?\}/) || [""];
    const setcur = app.match(/querySelectorAll\("\[data-setcur\]"\)[\s\S]{0,900}?setViewProjectFilter/) || null;
    check("前端：openProjectManager 行 ondblclick/查看记忆=视图过滤（不调 bind）；设为当前项目独立按钮调 /api/projects/bind", app.includes("function openProjectManager") && app.includes('data-view=') && app.includes('data-setcur=') && dbl[0].includes("viewProject") && app.includes("setViewProjectFilter") && app.includes("/api/projects/bind") && /\[data-setcur\][\s\S]{0,900}?\/api\/projects\/bind/.test(app) && !/ondblclick[\s\S]{0,400}?\/api\/projects\/bind/.test(dbl[0]), "");
    check("前端：openProjectDetail 只读详情卡（条数/摘要/路径存在/最近活跃/分层/类型/agent 统计/最近 5 条）+ 可编辑别名/路径（pjAlias/pjPath/pjSave）", app.includes("async function openProjectDetail") && app.includes("/api/projects/detail?id=") && app.includes("最近 5 条") && app.includes("agent 统计") && app.includes("路径") && app.includes("最近活跃") && app.includes("分层") && app.includes("类型") && app.includes("pjAlias") && app.includes("pjPath") && app.includes("pjSave") && app.includes("openProjectForm"));
    check("前端：state.viewProjectId 视图过滤（api 加 projectId+all=1、提示条可清除、不改当前绑定与 KPI）", app.includes("viewProjectId") && app.includes("setViewProjectFilter") && app.includes("clearViewProjectFilter") && app.includes('projectId=" + encodeURIComponent(state.viewProjectId)') && app.includes("清除视图过滤") && app.includes("不改当前项目绑定与 KPI"));
    check("前端：分层用 v7 byLayer（projectDetailHtml 含 byLayer/layerNames）、详情含停用条数说明、“设为当前项目”成功后清空视图过滤", app.includes("function projectDetailHtml(d)") && app.includes("d.byLayer") && app.includes("其中停用") && app.includes("function viewProjectBannerState(") && /state\.viewProjectId = "";\s*\n\s*state\.viewProjectName = "";/.test(app));
    const escFn = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const fnFrom = (name) => {
      const st = app.indexOf("function " + name + "(");
      const en = st >= 0 ? app.indexOf("\n}", st) : -1;
      if (st < 0 || en < 0) return null;
      try { return new Function("esc", app.slice(st, en + 2) + "\nreturn " + name + ";")(escFn); } catch { return null; }
    };
    const bannerFn = fnFrom("viewProjectBannerState");
    const detailFn = fnFrom("projectDetailHtml");
    const bOn = bannerFn ? bannerFn(pidA, "项目A") : null;
    const bOff = bannerFn ? bannerFn("", "") : null;
    const dHtml = detailFn ? detailFn({ id: pidB, label: "项目B", projectName: "", alias: "B别名", current: false, bound: false, pathExists: true, path: "<local-path>", count: 2, disabledCount: 1, lastAt: now, summary: "B-最新", byLayer: { M: 1, G: 2 }, byKind: { note: 1 }, byPriority: { 4: 1, 2: 2 }, agents: { codex: 1 }, recent: [{ id: "mem:1", title: "B-最新", text: "B 项目唯一记录", ts: now }] }) : "";
    const dHtmlEmpty = detailFn ? detailFn({ id: "x", label: "空项目", pathExists: false, count: 0, byLayer: {}, byKind: {}, byPriority: {}, agents: {}, recent: [] }) : "";
    console.log("DOM 回执 :: " + JSON.stringify({ bannerOn: bOn && bOn.show, bannerOff: bOff && bOff.show, detailLen: dHtml.length }));
    check("DOM 回执（P2-5）：双击后横幅显示（含名称/仅过滤/不改绑定与 KPI/清除按钮）→ 清除后 show=false 且 body 为空", !!bannerFn && !!bOn && bOn.show === true && bOn.html.includes("视图过滤") && bOn.html.includes("项目A") && bOn.html.includes("清除视图过滤") && bOn.html.includes("不改当前项目绑定与 KPI") && !!bOff && bOff.show === false && bOff.html === "", JSON.stringify(bOn));
    check("DOM 回执（P2-5）：projectDetailHtml 渲染只读详情卡（分层 byLayer/停用条数/优先级/类型/agent 统计/最近 5 条/路径存在）+ 可编辑别名路径；空项目暂无记录", !!detailFn && dHtml.includes("路径存在") && dHtml.includes("条数") && dHtml.includes("其中停用 1 条") && dHtml.includes("最近活跃") && dHtml.includes("M 项目记忆 1") && dHtml.includes("G 治理与蒸馏 2") && dHtml.includes("P2 2") && dHtml.includes("agent 统计") && dHtml.includes("codex 1") && dHtml.includes("最近 5 条") && dHtml.includes("B-最新") && dHtml.includes('id="pjAlias"') && dHtml.includes('id="pjPath"') && dHtml.includes('id="pjSave"') && !dHtml.includes("undefined") && dHtmlEmpty.includes("暂无记录") && dHtmlEmpty.includes("路径不存在"), "");
  }
} finally {
  try { child.kill(); } catch {}
  await sleep(200);
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "PROJECTS DETAIL OK" : "PROJECTS DETAIL FAIL " + fail);
process.exitCode = fail ? 1 : 0;
