// 1.5.11：五导航 / 系统 5 Tab / 日志 2 Tab / MCP 卡片首页静态契约。
// 1.5.14 P2-4（003 FR-004/T103）：GUI 恢复按钮双层行为验收（零依赖，不引入 jsdom）：
//   (a) DOM 行为：vm 执行 app.js 中 [ng-recover-behavior] 真实片段——按钮可见条件/点击/confirm/成功失败 toast/禁用态/非 blocked 不可用；
//   (b) 同一 HTTP 契约：对临时真实 backend 发 POST /api/node-guard/recover，验证 method/path/body/鉴权/Origin/headers 与按钮一致。
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import vm from "node:vm";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const html = readFileSync(join(process.cwd(), "gui", "index.html"), "utf8");
const app = readFileSync(join(process.cwd(), "gui", "app.js"), "utf8");
const css = readFileSync(join(process.cwd(), "gui", "style.css"), "utf8");
const server = readFileSync(join(process.cwd(), "engine", "gui-server.mjs"), "utf8");

const nav = [...html.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]);
check("一级导航固定 5 项且顺序正确", JSON.stringify(nav) === JSON.stringify(["memories", "skills", "mcp-home", "system", "system-logs"]), JSON.stringify(nav));
check("旧重复入口已移除", !html.includes("MCP 插件管理") && !html.includes(">搜索</a>") && !html.includes(">Skill</a>"));
check("模板位于 content 外（持久）", html.indexOf('<template id="sweepTpl">') > html.indexOf("</main>") && html.indexOf('<template id="patrolTpl">') > html.indexOf("</main>"));
check("MCP 首页/卡片/连接器函数存在", app.includes("async function renderMcpHome") && app.includes("function mcpCardHtml") && app.includes("async function renderMcpConnectors") && app.includes("bindMcpCardActions"));
check("系统 Tab 5 项 + 日志 Tab 2 项", app.includes('["垃圾清理", "垃圾清理"]') && app.includes('["参数配置", "参数配置"]') && app.includes('["巡检", "巡检任务"]') && app.includes('["自检 / 修复", "自检修复"]') && app.includes('["插件管理", "插件设置"]') && app.includes('["日志", "操作日志"]') && app.includes('["日志治理", "日志治理"]'));
check("日志治理前端（textContent + 清理/轮转）", app.includes("async function renderLogGovernance") && app.includes("pre.textContent") && app.includes("/api/logs/rotate") && app.includes("/api/logs/clean"));
check("卡片自适应高度不裁切", /\.mcp-card\s*\{[^}]*min-height:\s*196px[^}]*height:\s*auto[^}]*overflow:\s*visible/s.test(css) && /grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(300px,\s*1fr\)\)/.test(css) && /\.mcp-card-ft\s*\{[^}]*flex-wrap:\s*wrap/.test(css));
check("服务端 toggle/update/refresh 路由", server.includes('"/api/mcp-plugins/toggle"') && server.includes('"/api/mcp-plugins/update"') && server.includes('"/api/mcp-plugins/refresh"'));
check("GitHub 最新版入口/单一函数/三条路由", app.includes("mcpGithubBtn") && app.includes("openGithubLatestPanel") && app.includes("mcpGhInstall") && server.includes('"/api/mcp-plugins/github/latest"') && server.includes('"/api/mcp-plugins/github/install"') && server.includes("github\\/jobs\\/"));
check("MCP v1.4 GUI 标准握手/降级禁用/风险提示/详情 tabs", app.includes("/api/mcp-plugins/capabilities") && app.includes("standardVersion") && app.includes("productVersion") && app.includes("features.pauseResume") && app.includes("暂停/恢复不可用（降级）") && app.includes("legacy_degraded（carryOverOnly）") && app.includes("只保证不再派发新任务，在途任务可能丢失") && app.includes("集成已暂停（integrationSuspended）") && app.includes('data-mcp-act="detail"') && app.includes("data-mcp-tab") && ["概览", "健康", "工具", "准入记录", "日志"].every((s) => app.includes(s)) && app.includes("/admission") && app.includes("/tickets") && app.includes("/tools"));
check("Node 治理 restart-blocked/hard-warn 横幅与配置提示 + 恢复按钮", app.includes("restart-blocked") && app.includes("nodeMemorySoftMB") && app.includes("nodeMemoryHardMB") && app.includes("Node 后端内存重启风暴保护") && app.includes("hard-warn") && app.includes("warn-only 仅告警模式") && app.includes("nodeMemoryRestartMode") && app.includes("ngRecoverBtn") && app.includes('$("#ngRecoverBtn").onclick') && app.includes('api("/api/node-guard/recover"') && app.includes("confirm(") && app.includes("恢复失败：") && server.includes('"/api/node-guard/recover"'));
check("GitHub 下载≠可运行/二次确认文案", app.includes("下载 ≠ 可运行") && app.includes("mcpGhAck"));
check("P0 候选并入合并单表：四类条目与精简详情表（基本信息/条款与依据/冲突对比/操作与 CLI）", ["待确认候选", "已隔离候选", "基本信息", "条款与依据", "评分 / 门槛 / 引用数", "隔离原因", "冲突分析", "冲突对比", "操作与 CLI 等价命令", "前 → 后", "data-mv-detail", "data-mv-all"].every((s) => app.includes(s)));
const aside = html.slice(html.indexOf('<aside class="right">'), html.indexOf("</aside>", html.indexOf('<aside class="right">')));
check("垃圾清理模板不再位于记忆右栏", !aside.includes('id="sweepCard"'));
check("无旧 MCP 插件管理分支残留", !app.includes('name === "MCP 插件管理"'));
// 1.5.15 紧急修复回归：warnConfirm 必须叠加独立图层，不得清空底下的新增/编辑表单；
// 否则手动设 P0/P1 二次确认后 $("#mSave") 为 null → “Cannot set properties of null (setting 'disabled')” 且不保存。
{
  const wc0 = app.indexOf("function warnConfirm(");
  const wc1 = app.indexOf("function dateStr(", wc0);
  const wcSrc = wc0 >= 0 && wc1 > wc0 ? app.slice(wc0, wc1) : "";
  check("1.5.15 warnConfirm 使用独立叠层 almConfirmLayer，不调用 modal()/closeModal() 销毁原弹窗",
    wcSrc.includes('.id = "almConfirmLayer"') && !/(^|[^A-Za-z])modal\(/.test(wcSrc) && !wcSrc.includes("closeModal(") && wcSrc.includes('layer.querySelector("#wcOk")') && wcSrc.includes('layer.querySelector("#wcCancel")'));
  const oa0 = app.indexOf('$("#mSave").onclick');
  const oa1 = app.indexOf("function openProjectMerge(", oa0);
  const oaSrc = oa0 >= 0 && oa1 > oa0 ? app.slice(oa0, oa1) : "";
  check("1.5.15 保存流程对 $(\"#mSave\") 判空，确认后仍能发出保存请求", oaSrc.includes("if (btn) { btn.disabled = true;") && oaSrc.includes('toast("保存失败："'));
}
// 1.5.15 功能回归：用最小假 DOM 执行真实 warnConfirm 源码，验证叠层不改 #modal、确认/取消/Esc 返回值正确。
{
  const wc0 = app.indexOf("function warnConfirm(");
  const wc1 = app.indexOf("function dateStr(", wc0);
  const wcSrc = wc0 >= 0 && wc1 > wc0 ? app.slice(wc0, wc1) : "";
  let layers = [], modalTouched = false, keydowns = [], idsAsked = [];
  const modalNode = { innerHTML: '<div class="alm-modal">FORM-INTACT</div>' };
  const makeStub = () => ({ onclick: null, disabled: false, focused: false, focus() { this.focused = true; } });
  const fakeDocument = {
    activeElement: null,
    body: { appendChild(el) { layers.push(el); } },
    getElementById(id) {
      idsAsked.push(id);
      if (id === "modal") { modalTouched = true; return modalNode; }
      if (id === "almConfirmLayer") { const l = layers[layers.length - 1]; return l && !l._removed ? l : null; }
      return null;
    },
    createElement() {
      const el = {
        id: "", innerHTML: "", style: {}, _q: {}, _removed: false,
        appendChild() {}, contains(x) { return x && (x === this || this._children && this._children.includes(x)); },
        remove() { el._removed = true; layers = layers.filter((x) => x !== el); },
        focus() {},
        querySelector(sel) { if (!el._q[sel]) el._q[sel] = makeStub(); return el._q[sel]; },
        querySelectorAll() { return [el._q["#wcCancel"], el._q["#wcOk"], el._q["#wcX"]].filter(Boolean); },
      };
      return el;
    },
    addEventListener(type, fn, cap) { if (type === "keydown") keydowns.push(fn); },
    removeEventListener(type, fn) { keydowns = keydowns.filter((x) => x !== fn); },
  };
  const escFn = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const sb = { console, document: fakeDocument, Promise, setTimeout, clearTimeout, esc: escFn };
  vm.createContext(sb);
  try {
    vm.runInContext(wcSrc + "\nthis.__wc = warnConfirm;", sb);
    // A. 确认：resolve(true)、底层 #modal 不被访问/不改写、图层移除、键盘监听移除
    const p1 = sb.__wc("设为 P0 铁律", "测试文案", "确认保存");
    const layer1 = layers[layers.length - 1];
    const cancelBtn = layer1 && layer1._q && layer1._q["#wcCancel"];
    if (layer1 && layer1._q["#wcOk"]) layer1._q["#wcOk"].onclick();
    const r1 = await p1;
    check("1.5.15 功能：确认层独立创建、点确认 resolve(true)、不改动 #modal、层与监听器已移除",
      r1 === true && !modalTouched && layers.length === 0 && keydowns.length === 0 && !!cancelBtn && modalNode.innerHTML.includes("FORM-INTACT") && idsAsked.every((x) => x === "almConfirmLayer"));
    // B. Esc：resolve(false)、preventDefault + stopImmediatePropagation、移除层与监听器、底层弹窗原样
    const p2 = sb.__wc("设为 P0 铁律", "测试文案", "确认保存");
    const kd = keydowns[0];
    let prevented = false, immediate = false, bubbled = false;
    if (kd) kd({ code: "Escape", preventDefault() { prevented = true; }, stopImmediatePropagation() { immediate = true; }, stopPropagation() { bubbled = true; } });
    const r2 = await p2;
    check("1.5.15 功能：Esc 取消 resolve(false)、stopImmediatePropagation 阻止底层 Esc、移除监听器、底层弹窗仍在",
      r2 === false && prevented && immediate && !bubbled && keydowns.length === 0 && layers.length === 0 && !modalTouched && modalNode.innerHTML.includes("FORM-INTACT"));
    // C. 取消按钮
    const p3 = sb.__wc("设为 P0 铁律", "测试文案", "确认保存");
    layers[layers.length - 1]._q["#wcCancel"].onclick();
    const r3 = await p3;
    check("1.5.15 功能：取消按钮 resolve(false) 且清理层/监听器", r3 === false && layers.length === 0 && keydowns.length === 0);
    // D. × 按钮与遮罩
    const p4 = sb.__wc("设为 P0 铁律", "测试文案", "确认保存");
    layers[layers.length - 1]._q["#wcX"].onclick();
    const r4 = await p4;
    const p5 = sb.__wc("设为 P0 铁律", "测试文案", "确认保存");
    layers[layers.length - 1]._q[".alm-mask"].onclick();
    const r5 = await p5;
    check("1.5.15 功能：× 与遮罩点击均 resolve(false) 且清理干净", r4 === false && r5 === false && layers.length === 0 && keydowns.length === 0);
    // E. 重复调用 warnConfirm：旧层被取消(false)、仅保留新层，确认新层正常
    const pOld = sb.__wc("旧确认", "旧", "确认");
    const pNew = sb.__wc("新确认", "新", "确认");
    const oldRes = await pOld;
    const onlyOne = layers.length === 1 && keydowns.length === 1;
    layers[0]._q["#wcOk"].onclick();
    const newRes = await pNew;
    check("1.5.15 功能：重复确认先取消旧层(false)、仅保留新层且监听器不累积", oldRes === false && newRes === true && onlyOne && layers.length === 0 && keydowns.length === 0);
  } catch (e) {
    check("1.5.15 功能：warnConfirm 假 DOM 执行", false, String(e && e.message));
  }
}
// ── P2-4 双层验收 (a) DOM 行为：零依赖 vm 执行 app.js 真实片段 ──
const ngStartTag = "// [ng-recover-behavior]";
const ngEndTag = "// [/ng-recover-behavior]";
const ngI0 = app.indexOf(ngStartTag);
const ngI1 = app.indexOf(ngEndTag);
check("DOM 行为片段标记存在且唯一（app.js [ng-recover-behavior]）", ngI0 >= 0 && ngI1 > ngI0 && app.indexOf(ngStartTag, ngI0 + 1) < 0);
let ngFx = null;
try {
  const escI0 = app.indexOf("function esc(s) {");
  const escI1 = app.indexOf("async function api(", escI0);
  const escSrc = escI0 >= 0 && escI1 > escI0 ? app.slice(escI0, escI1) : "function esc(s){return String(s==null?'':s);}";
  const ngSrc = ngI0 >= 0 && ngI1 > ngI0 ? app.slice(ngI0 + ngStartTag.length, ngI1) : "";
  const sandbox = { console, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(escSrc + "\n" + ngSrc + "\nthis.__ng = { ngRecoverPlan, ngRecoverBannerHtml, ngRecoverClick };", sandbox);
  ngFx = sandbox.__ng;
} catch (e) { ngFx = null; console.log("DOM 片段执行异常：" + (e && e.message)); }
check("DOM 片段可由零依赖 vm 加载（含 esc 与 ngRecover* 三函数）", !!(ngFx && typeof ngFx.ngRecoverPlan === "function" && typeof ngFx.ngRecoverBannerHtml === "function" && typeof ngFx.ngRecoverClick === "function"));
if (ngFx) {
  const ngBlocked = { rssMB: 700, softMB: 1024, hardMB: 2048, memoryState: "restart-blocked" };
  const htmlBlocked = ngFx.ngRecoverBannerHtml(ngBlocked);
  check("DOM 可见条件：仅 restart-blocked 渲染 ngRecoverBtn（含解除只读并重启后端与当前 RSS 700MB）", htmlBlocked.includes('id="ngRecoverBtn"') && htmlBlocked.includes("解除只读并重启后端") && htmlBlocked.includes("当前 RSS 700MB"));
  const htmlNormal = ngFx.ngRecoverBannerHtml({ ...ngBlocked, memoryState: "normal" });
  const htmlHardWarn = ngFx.ngRecoverBannerHtml({ ...ngBlocked, memoryState: "hard-warn" });
  const htmlNull = ngFx.ngRecoverBannerHtml(null);
  check("DOM 可见条件：normal/hard-warn/null 不渲染恢复按钮（hard-warn 仅 warn-only 告警横幅）", !htmlNormal.includes("ngRecoverBtn") && !htmlHardWarn.includes("ngRecoverBtn") && htmlHardWarn.includes("warn-only 仅告警模式") && !htmlNull.includes("ngRecoverBtn"));
  const htmlDegraded = ngFx.ngRecoverBannerHtml({ ...ngBlocked, memoryState: "normal", restartAdmission: { requestedMode: "restart", degraded: true, reasons: ["missing-explicit-threshold"] } });
  check("DOM 可见条件：restart 降级时展示有效模式 warn-only 与原因，且不渲染恢复按钮", htmlDegraded.includes("有效模式 warn-only") && htmlDegraded.includes("missing-explicit-threshold") && !htmlDegraded.includes("ngRecoverBtn"));
  // 点击取消：confirm 返回 false → 不发请求、不禁用、无 toast
  {
    const btn = { disabled: false }; let apiN = 0, toastN = 0, confirmMsg = "";
    const r = await ngFx.ngRecoverClick({ ng: ngBlocked, btn, confirmFn: (m) => { confirmMsg = m; return false; }, apiFn: async () => { apiN++; return {}; }, toastFn: () => { toastN++; }, schedule: () => {}, repaint: () => {} });
    check("DOM 点击取消：confirm 展示阈值/当前RSS/是否继续，取消后不发请求、不禁用、无 toast", r.status === "cancelled" && confirmMsg.includes("nodeMemorySoftMB=1024，nodeMemoryHardMB=2048（当前 RSS≈700MB）") && confirmMsg.includes("是否继续？") && apiN === 0 && toastN === 0 && btn.disabled === false, JSON.stringify({ status: r.status, apiN, toastN, disabled: btn.disabled }));
  }
  // 点击确认（请求中）：同步禁用按钮；api 调用与按钮同一契约；成功后 toast + 两次重绘 + 保持禁用
  {
    const btn = { disabled: false }; const apiCalls = [], toasts = [], scheduled = []; let repaints = 0, resolveApi = null;
    const pending = new Promise((res) => { resolveApi = res; });
    const clickP = ngFx.ngRecoverClick({ ng: ngBlocked, btn, confirmFn: () => true, apiFn: (path, opts) => { apiCalls.push({ path, opts }); return pending; }, toastFn: (t, bad) => toasts.push({ t, bad }), schedule: (fn, ms) => scheduled.push({ fn, ms }), repaint: () => { repaints++; } });
    check("DOM 点击确认（进行中）：按钮立即禁用（btn.disabled=true）；调用同一 HTTP 契约 POST /api/node-guard/recover + JSON body {nodeMemorySoftMB:1024,nodeMemoryHardMB:2048}", btn.disabled === true && apiCalls.length === 1 && apiCalls[0].path === "/api/node-guard/recover" && apiCalls[0].opts && apiCalls[0].opts.method === "POST" && apiCalls[0].opts.body === JSON.stringify({ nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 }), JSON.stringify({ disabled: btn.disabled, calls: apiCalls.length, path: apiCalls[0] && apiCalls[0].path, method: apiCalls[0] && apiCalls[0].opts && apiCalls[0].opts.method }));
    resolveApi({ ok: true, nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 });
    const rOk = await clickP;
    for (const s of scheduled) s.fn();
    check("DOM 成功 toast：非错误 toast 含阈值 1024/2048；调度 1500/4000 两次重绘并执行；按钮保持禁用等待重绘", rOk.status === "submitted" && toasts.length === 1 && toasts[0].bad !== true && toasts[0].t.includes("已提交解除只读并重启后端（阈值 1024/2048 MB）") && JSON.stringify(scheduled.map((s) => s.ms)) === JSON.stringify([1500, 4000]) && repaints === 2 && btn.disabled === true, JSON.stringify({ status: rOk.status, toasts, ms: scheduled.map((s) => s.ms), repaints, disabled: btn.disabled }));
  }
  // 点击失败：toast(bad=true) "恢复失败：…" 且按钮恢复可用
  {
    const btn = { disabled: false }; const toasts = [];
    const r = await ngFx.ngRecoverClick({ ng: ngBlocked, btn, confirmFn: () => true, apiFn: async () => { throw new Error("invalid-budget: hard"); }, toastFn: (t, bad) => toasts.push({ t, bad }), schedule: () => {}, repaint: () => {} });
    check("DOM 失败 toast：toast 为错误态且含“恢复失败：invalid-budget: hard”；按钮恢复可用（disabled=false）", r.status === "failed" && toasts.length === 1 && toasts[0].bad === true && toasts[0].t === "恢复失败：invalid-budget: hard" && btn.disabled === false, JSON.stringify({ r, toasts, disabled: btn.disabled }));
  }
  // 建议阈值随高 RSS 上调；非 blocked 不触发 confirm/请求（按钮不可用）
  {
    const plan = ngFx.ngRecoverPlan({ rssMB: 1800, softMB: 1024, hardMB: 2048 });
    check("DOM 建议阈值：高 RSS(1800MB) 时 hard 建议上调到 2304（> 当前 RSS+256）且 soft≥1024", plan.rssNow === 1800 && plan.recSoft === 1024 && plan.recHard === 2304, JSON.stringify(plan));
    const btn = { disabled: false }; let n = 0;
    const r = await ngFx.ngRecoverClick({ ng: { ...ngBlocked, memoryState: "normal" }, btn, confirmFn: () => { n++; return true; }, apiFn: async () => { n++; return {}; }, toastFn: () => { n++; }, schedule: () => {}, repaint: () => {} });
    check("DOM 非 blocked 不可用：ngRecoverClick 直接返回 not-blocked，不 confirm/不发请求/不禁用", r.status === "not-blocked" && n === 0 && btn.disabled === false, JSON.stringify({ r, n, disabled: btn.disabled }));
  }
}
check("DOM→HTTP 绑定一致性：app.js 恢复按钮 onclick 调用同一 ngRecoverClick 片段（注入 api 与 confirm/toast）", app.includes('$("#ngRecoverBtn").onclick = async () => {') && app.includes('await ngRecoverClick({ ng, btn: $("#ngRecoverBtn"), confirmFn: confirm, apiFn: api, toastFn: toast'));
check("HTTP 契约静态映射：应用 api() 自动附 content-type 与 Bearer 会话令牌；按钮 body 键与 gui-server 读取键一致（nodeMemorySoftMB/nodeMemoryHardMB）", app.includes('{ "content-type": "application/json" }') && app.includes('{ authorization: "Bearer " + ALM_TOKEN }') && app.includes('body: JSON.stringify({ nodeMemorySoftMB: recSoft, nodeMemoryHardMB: recHard })') && server.includes('hasKey("nodeMemorySoftMB")') && server.includes('hasKey("nodeMemoryHardMB")') && server.includes('p === "/api/node-guard/recover" && method === "POST"'));

// ── P2-4 双层验收 (b) HTTP 契约：临时真实 backend（默认 token 鉴权）验证同一 POST /api/node-guard/recover ──
{
  const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
  const reqP = (port, path, method = "GET", body = "", extra = {}) => new Promise((resolve) => {
    const data = body ? Buffer.from(body, "utf8") : null;
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: Object.assign({ host: "127.0.0.1:" + port }, data ? { "content-type": "application/json", "content-length": data.length } : {}, extra || {}), timeout: 8000 }, (res) => {
      let t = ""; res.on("data", (c) => t += c); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, headers: res.headers, text: t, json: j }); });
    });
    r.on("error", () => resolve({ status: 0, headers: {}, text: "", json: null }));
    r.on("timeout", () => { try { r.destroy(); } catch {} resolve({ status: 0, headers: {}, text: "", json: null }); });
    if (data) r.write(data); r.end();
  });
  const baseTmp = mkdtempSync(join(tmpdir(), "am-gui-menu-ng-"));
  const dataDir = join(baseTmp, "d"), proj = join(baseTmp, "p");
  mkdirSync(join(dataDir, "logs"), { recursive: true }); mkdirSync(proj, { recursive: true });
  const port = await freePort();
  const child = spawn(process.execPath, [join(process.cwd(), "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", dataDir, "--project", proj], { stdio: "ignore", windowsHide: true });
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) { const h = await reqP(port, "/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await new Promise((r) => setTimeout(r, 150)); }
    check("HTTP 契约夹具：临时 backend 启动（默认鉴权，/health 200）", ready === true, "port=" + port);
    if (ready) {
      let token = "";
      try { token = readFileSync(join(dataDir, "http.token"), "utf8").trim(); } catch {}
      const originOk = "http://127.0.0.1:" + port;
      const bodyBtn = JSON.stringify({ nodeMemorySoftMB: 1024, nodeMemoryHardMB: 2048 });
      check("HTTP 契约夹具：测试读取临时数据目录 token（不打印）", token.length >= 16);
      const noAuth = await reqP(port, "/api/node-guard/recover", "POST", bodyBtn, { origin: originOk });
      check("HTTP 契约·鉴权：同 path/method/body 无 Authorization → 401 unauthorized", noAuth.status === 401 && noAuth.json && noAuth.json.error === "unauthorized", JSON.stringify({ status: noAuth.status, err: noAuth.json && noAuth.json.error }));
      const badTok = await reqP(port, "/api/node-guard/recover", "POST", bodyBtn, { origin: originOk, authorization: "Bearer wrong-token" });
      check("HTTP 契约·鉴权：错误 Bearer → 401", badTok.status === 401, JSON.stringify({ status: badTok.status }));
      const badOrigin = await reqP(port, "/api/node-guard/recover", "POST", bodyBtn, { origin: "http://127.0.0.1:" + (port + 1), authorization: "Bearer " + token });
      check("HTTP 契约·Origin：非本端口 Origin → 403 origin not allowed（即使带合法 token）", badOrigin.status === 403 && badOrigin.json && badOrigin.json.error === "origin not allowed", JSON.stringify({ status: badOrigin.status, err: badOrigin.json && badOrigin.json.error }));
      const noOrigin = await reqP(port, "/api/node-guard/recover", "POST", bodyBtn, { authorization: "Bearer " + token });
      check("HTTP 契约·Origin：写请求缺 Origin → 403 origin required for write requests", noOrigin.status === 403 && noOrigin.json && String(noOrigin.json.error || "").includes("origin required"), JSON.stringify({ status: noOrigin.status, err: noOrigin.json && noOrigin.json.error }));
      const okNonBlocked = await reqP(port, "/api/node-guard/recover", "POST", bodyBtn, { origin: originOk, authorization: "Bearer " + token });
      check("HTTP 契约·路由与状态：带 Bearer+本机 Origin+按钮同 body → 409 not-blocked（POST 路由命中、非 blocked 不进入换代），回显 CORS Origin", okNonBlocked.status === 409 && okNonBlocked.json && okNonBlocked.json.code === "not-blocked" && okNonBlocked.headers["access-control-allow-origin"] === originOk, JSON.stringify({ status: okNonBlocked.status, code: okNonBlocked.json && okNonBlocked.json.code, acao: okNonBlocked.headers["access-control-allow-origin"] }));
      const getRec = await reqP(port, "/api/node-guard/recover", "GET", "", { origin: originOk, authorization: "Bearer " + token });
      check("HTTP 契约·method：GET /api/node-guard/recover → 404 not found（仅 POST 接受恢复）", getRec.status === 404, JSON.stringify({ status: getRec.status, body: getRec.json }));
    }
  } finally {
    try { process.kill(child.pid); } catch {}
    await new Promise((r) => setTimeout(r, 200));
    try { rmSync(baseTmp, { recursive: true, force: true }); } catch {}
  }
}

console.log(fail ? "\nGUI MENU FAIL " + fail : "\nGUI MENU OK");
process.exit(fail ? 1 : 0);
