/* agent-local-memory 管理界面 */
const $ = (s) => document.querySelector(s);
function almVersion() {
  const m = document.querySelector('meta[name="alm-version"]');
  return m ? String(m.getAttribute("content") || "") : "";
}
// 1.4.6（P0-1）：浏览器凭据来自 URL fragment（#k=...），由能读本机权限文件的
// `memory gui` 生成；首页 HTML 不再包含任何可用凭据，fragment 也不会发给服务器。
let ALM_TOKEN = "";
function almAuthRequired() {
  const m = document.querySelector('meta[name="alm-auth"]');
  return !!m && m.getAttribute("content") === "required";
}
function almHashProof() {
  try {
    const h = String(location.hash || "").replace(/^#/, "");
    const p = new URLSearchParams(h);
    return p.get("k") || p.get("browser") || "";
  } catch {
    return "";
  }
}
function almDropHashProof() {
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch {}
}
function almStoredToken() {
  try {
    return sessionStorage.getItem("alm-session") || "";
  } catch {
    return "";
  }
}
function almStoreToken(t) {
  try {
    if (t) sessionStorage.setItem("alm-session", t);
    else sessionStorage.removeItem("alm-session");
  } catch {}
}
async function bootstrapAuth() {
  if (!almAuthRequired()) return true; // --no-auth 调试模式
  const stored = almStoredToken();
  if (stored) {
    ALM_TOKEN = stored;
    return true;
  }
  const proof = almHashProof();
  if (!proof) return true; // 无凭据放行：是否鉴权由服务端决定，--no-auth 下页面完全可用（1.4.6 评审加的“未授权”阻断提示已移除）
  almDropHashProof();
  try {
    const r = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ browser: proof }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.token) throw new Error(j.error || "HTTP " + r.status);
    ALM_TOKEN = String(j.token);
    almStoreToken(ALM_TOKEN);
    toast("GUI 会话已授权（12 小时）");
    return true;
  } catch (err) {
    toast("GUI 授权失败：" + err.message, true);
    return false;
  }
}
const state = { project: "", pid: "", all: true, scope: "all", kind: "", q: "", offset: 0, limit: 20, items: [], selected: new Set(), allIds: [], filters: {}, total: 0, projectDir: "", dataDir: "", patrolModelProvider: "", viewProjectId: "", viewProjectName: "" };
const { HOST_SKILL_VIEWS, HOST_SKILL_EMPTY, hostSkillViewOf, hostSkillSwitchView, hostSkillTagsHtml, hostSkillActionsHtml, hostSkillCheckHtml, hostSkillCardHtml, hostSkillRowHtml, renderHostSkillView } = globalThis.HostSkillView;
// T502：Skill 本机库固定操作栏 + 列表滚动区布局与客户端筛选（gui/skill-layout.js 由 index.html 先于 app.js 加载并挂载 globalThis.SkillLayout）
const { filterLocalSkills, renderSkillLocalLayout } = globalThis.SkillLayout;
// 1.6.0-fixed-r2 P1 修复：本机库「卡片/列表」双视图切换（状态存 st.localView，切换保留勾选）
const { localSkillViewOf, localSkillSwitchView } = globalThis.SkillLayout;
// T503：记忆列表列宽拖动 + 持久化恢复 + 非法/越界值回落（逻辑在 gui/col-widths.js 的 bindColumnResize；index.html 先于 app.js 加载并挂载 globalThis.ColWidths）
const { bindColumnResize: colBindColumnResize } = globalThis.ColWidths;

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmt(ts) {
  const d = new Date(Number(ts || Date.now()));
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
async function api(path, opts = {}) {
  // 只有记忆/统计请求带当前项目作用域；日志、Skill、参数等必须是全局视图，
  // 否则查不到其他项目或“全局记忆”的操作记录。
  const scoped = path.startsWith("/api/memories") || path.startsWith("/api/stats");
  if (scoped) {
    if (state.viewProjectId && (path === "/api/memories" || path.startsWith("/api/memories?"))) {
      // 1.6.0 F4：项目管理「查看记忆」=只读视图过滤（加 projectId+all=1），不改变当前项目绑定。
      path += (path.includes("?") ? "&" : "?") + "projectId=" + encodeURIComponent(state.viewProjectId) + "&all=1";
    } else if (state.all) path += (path.includes("?") ? "&" : "?") + "all=1";
    else if (state.pid) path += (path.includes("?") ? "&" : "?") + "project=pid:" + encodeURIComponent(state.pid);
    else if (state.project) path += (path.includes("?") ? "&" : "?") + "project=" + encodeURIComponent(state.project);
  }
  const headers = Object.assign(
    { "content-type": "application/json" },
    ALM_TOKEN ? { authorization: "Bearer " + ALM_TOKEN } : {},
    (opts && opts.headers) || {},
  );
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  const fsSignal = opts.firstScreen && state.firstScreenSignal ? state.firstScreenSignal : null;
  let ctrl = null;
  let timer = null;
  let fetchSignal;
  if (timeoutMs || fsSignal) {
    ctrl = new AbortController();
    const baseSig = opts.signal || null;
    if (fsSignal) {
      if (fsSignal.aborted) ctrl.abort();
      else fsSignal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    if (baseSig) {
      if (baseSig.aborted) ctrl.abort();
      else baseSig.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    if (timeoutMs) timer = setTimeout(() => ctrl.abort(), timeoutMs);
    fetchSignal = ctrl.signal;
  }
  const fetchOpts = Object.assign({}, opts, { headers });
  delete fetchOpts.timeoutMs;
  delete fetchOpts.firstScreen;
  if (fetchSignal) fetchOpts.signal = fetchSignal;
  try {
    const r = await fetch(path, fetchOpts);
    const j = await r.json().catch(() => ({ ok: false, error: "HTTP " + r.status }));
    if (r.status === 401 && ALM_TOKEN) {
      // 1.4.6：会话过期后不能靠 reload 自愈（首页不再下发新凭据），清掉旧会话并提示重新授权。
      almStoreToken("");
      ALM_TOKEN = "";
      throw new Error("会话已过期，请重新运行 memory gui");
    }
    if (!r.ok || j.ok === false) throw new Error(j.error || "HTTP " + r.status);
    return j;
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error(timeoutMs ? "请求超时（" + Math.round(timeoutMs / 100) / 10 + "s）" : "请求已取消");
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function toast(text, bad) {
  const el = document.createElement("div");
  el.className = "alm-toast" + (bad ? " bad" : "");
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}
let MODAL_PREV_FOCUS = null;
let MODAL_ON_ESC = null;
let CONFIRM_LAYER_CANCEL = null;
function modalFocusables(box) {
  if (!box) return [];
  return Array.from(box.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')).filter((el) => !el.disabled && el.offsetParent !== null);
}
function closeModal() {
  const m = $("#modal");
  const wasOpen = !!(m && m.style.display !== "none" && m.innerHTML);
  if (m) { m.style.display = "none"; m.innerHTML = ""; }
  MODAL_ON_ESC = null;
  if (wasOpen && MODAL_PREV_FOCUS && document.contains(MODAL_PREV_FOCUS)) {
    try { MODAL_PREV_FOCUS.focus({ preventScroll: true }); } catch {}
  }
  MODAL_PREV_FOCUS = null;
}
// 1.5.7：行内操作统一用可控菜单（原生 select 在部分环境点开后立即收起）。
// 点击按钮展开、点页面其他位置或 Esc 收起；fixed 定位避免被表格滚动容器裁剪。
function closeRowMenus() {
  document.querySelectorAll(".rowMenuList").forEach((list) => {
    if (list.hidden) return;
    list.hidden = true;
    const btn = list.parentElement && list.parentElement.querySelector(".rowMenuBtn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  });
  // 1.5.8：收起时恢复操作格层级，避免长期抬高 sticky 单元格。
  document.querySelectorAll("td.row-menu-open").forEach((td) => td.classList.remove("row-menu-open"));
}
function bindRowMenus(root) {
  closeRowMenus();
  (root || document).querySelectorAll(".rowMenuBtn").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const list = btn.nextElementSibling;
      const wasOpen = !!list && !list.hidden;
      closeRowMenus();
      if (!list || wasOpen) return;
      list.hidden = false;
      list.style.position = "fixed";
      list.style.width = "150px";
      // 1.5.8：td.op-cell 是 sticky + z-index 的层叠上下文，菜单的 z-index 只在格内有效；
      // 展开时必须抬高所在单元格，否则会被后续行的操作按钮盖住。
      const cell = btn.closest("td");
      if (cell) cell.classList.add("row-menu-open");
      const r = btn.getBoundingClientRect();
      const left = Math.max(6, Math.min(r.right - 150, window.innerWidth - 158));
      list.style.left = left + "px";
      list.style.top = "0px";
      const h = list.offsetHeight || 0;
      list.style.top = Math.max(6, Math.min(r.bottom + 4, window.innerHeight - h - 8)) + "px";
      btn.setAttribute("aria-expanded", "true");
    };
  });
  (root || document).querySelectorAll(".rowMenuList button").forEach((btn) => {
    btn.onclick = (e) => e.stopPropagation();
  });
}
document.addEventListener("click", closeRowMenus);
document.addEventListener("keydown", (e) => { if (e.code === "Escape") closeRowMenus(); });
// 1.6.0-fixed-r3：顶栏 .top 可换行变高；动态写入 --alm-top-h 供 .skill-fixed-bar sticky top 使用，避免与顶栏穿模
function syncAlmTopHeight() {
  try {
    const el = document.querySelector(".top");
    if (!el) return;
    const h = Math.max(66, Math.round(el.getBoundingClientRect().height));
    document.documentElement.style.setProperty("--alm-top-h", h + "px");
  } catch {}
}
window.addEventListener("resize", closeRowMenus);
window.addEventListener("resize", syncAlmTopHeight);
window.addEventListener("scroll", closeRowMenus, true);
// 1.4.6（P3-2）：CSP 去掉 script-src 'unsafe-inline' 后内联 onclick 会被拦截，
// 关闭按钮统一走事件委托。
document.addEventListener("click", (e) => {
  const el = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
  if (!el) return;
  const act = el.getAttribute("data-act");
  if (act === "close") closeModal();
  if (act === "max") {
    const box = document.querySelector("#modal .alm-modal");
    if (!box) return;
    box.classList.toggle("maximized");
    el.textContent = box.classList.contains("maximized") ? "❐" : "⤢";
    el.title = box.classList.contains("maximized") ? "还原" : "最大化";
  }
});
function saveModalSize(box) {
  if (!box || box.classList.contains("maximized")) return;
  try {
    localStorage.setItem("alm-modal-size", JSON.stringify({ w: box.offsetWidth, h: box.offsetHeight }));
  } catch {}
}
function restoreModalSize(box) {
  if (!box) return;
  try {
    const raw = localStorage.getItem("alm-modal-size");
    if (!raw) return;
    const s = JSON.parse(raw);
    if (s && s.w >= 380) box.style.width = Math.min(Number(s.w), window.innerWidth * 0.96) + "px";
    if (s && s.h >= 240) box.style.height = Math.min(Number(s.h), window.innerHeight * 0.9) + "px";
  } catch {}
}
function modal(title, html, opts) {
  const m = $("#modal");
  const wasVisible = !!(m && m.style.display !== "none" && m.innerHTML);
  if (!wasVisible) {
    const ae = document.activeElement;
    MODAL_PREV_FOCUS = ae && ae !== document.body ? ae : null;
  }
  MODAL_ON_ESC = null;
  m.style.display = "block";
  const wide = opts && opts.wide ? " wide" : "";
  const xwide = opts && opts.xwide ? " xwide" : "";
  m.innerHTML = `<div class="alm-mask" data-act="close"></div><div class="alm-modal${wide}${xwide}" role="dialog" aria-modal="true" aria-label="${esc(title)}" tabindex="-1"><div class="alm-modal-hd"><b>${esc(title)}</b><span class="alm-modal-hd-actions"><button class="icon-btn" data-act="max" title="最大化">⤢</button><button class="icon-btn" data-act="close">×</button></span></div><div class="alm-modal-bd">${html}</div></div>`;
  const box = m.querySelector(".alm-modal");
  restoreModalSize(box);
  if (box) {
    box.addEventListener("pointerup", () => saveModalSize(box));
    box.addEventListener("mouseup", () => saveModalSize(box));
    try {
      let timer = 0;
      new ResizeObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => saveModalSize(box), 200);
      }).observe(box);
    } catch {}
    setTimeout(() => {
      if (!box || !document.contains(box)) return;
      const bodyFirst = modalFocusables(box.querySelector(".alm-modal-bd"))[0];
      const target = bodyFirst || modalFocusables(box)[0] || box;
      try { target.focus({ preventScroll: true }); } catch {}
    }, 0);
  }
}

// 1.5.13（联合终稿 v3）：模态键盘可访问性——Esc 关闭/取消、Tab 焦点陷阱（按 e.code 判定，避免点号访问键名字面）。
document.addEventListener("keydown", (e) => {
  const m = $("#modal");
  const box = m && m.style.display !== "none" ? m.querySelector(".alm-modal") : null;
  if (!box) return;
  if (e.code === "Escape") {
    e.preventDefault();
    if (typeof MODAL_ON_ESC === "function") { const fn = MODAL_ON_ESC; MODAL_ON_ESC = null; fn(); }
    else closeModal();
    return;
  }
  if (e.code === "Tab") {
    const list = modalFocusables(box);
    if (!list.length) { e.preventDefault(); try { box.focus(); } catch {} return; }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || active === box || !box.contains(active)) { e.preventDefault(); last.focus(); }
    } else if (active === last || active === box || !box.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
});

// 统一危险确认：删除类操作必须显式警告，默认「取消」。
function warnConfirm(title, message, confirmText, warningText) {
  // 1.5.15 修复：确认框必须是叠在当前弹窗之上的独立图层。
  // 旧实现复用 #modal 会清空底下的新增/编辑表单，确认后 $("#mSave") 为 null，
  // 触发 “Cannot set properties of null (setting 'disabled')” 且保存请求不会发出。
  return new Promise((resolve) => {
    if (typeof CONFIRM_LAYER_CANCEL === "function") CONFIRM_LAYER_CANCEL();
    const prev = document.getElementById("almConfirmLayer");
    if (prev) prev.remove();
    const layer = document.createElement("div");
    layer.id = "almConfirmLayer";
    layer.innerHTML = `<div class="alm-mask" style="z-index:60"></div>
      <div class="alm-modal" role="dialog" aria-modal="true" aria-label="${esc(title)}" tabindex="-1" style="z-index:61;top:22%;min-height:0;width:480px">
        <div class="alm-modal-hd"><b>${esc(title)}</b><span class="alm-modal-hd-actions"><button class="icon-btn" id="wcX" title="关闭">×</button></span></div>
        <div class="alm-modal-bd">
          <div class="alm-item" style="background:#fff7ed;border-color:#fed7aa"><b style="color:#9a3412">${esc(warningText || "⚠ 此操作不可撤销")}</b><p style="color:#9a3412;margin-bottom:0">${esc(message)}</p></div>
          <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" id="wcCancel">取消</button><button class="btn primary" id="wcOk" style="background:#dc2626;border-color:#dc2626">${esc(confirmText || "确认删除")}</button></div>
        </div>
      </div>`;
    document.body.appendChild(layer);
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (CONFIRM_LAYER_CANCEL === cancelSelf) CONFIRM_LAYER_CANCEL = null;
      document.removeEventListener("keydown", onKey, true);
      layer.remove();
      resolve(v);
    };
    const cancelSelf = () => done(false);
    CONFIRM_LAYER_CANCEL = cancelSelf;
    const onKey = (e) => {
      if (e.code === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); done(false); return; }
      if (e.code === "Tab") {
        const list = Array.from(layer.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')).filter((el) => !el.disabled);
        if (!list.length) { e.preventDefault(); e.stopImmediatePropagation(); return; }
        const first = list[0];
        const last = list[list.length - 1];
        const active = document.activeElement;
        const inside = !!(active && layer.contains(active));
        e.stopImmediatePropagation();
        if (e.shiftKey) {
          if (active === first || !inside) { e.preventDefault(); last.focus(); }
        } else if (active === last || !inside) {
          e.preventDefault(); first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    layer.querySelector("#wcCancel").onclick = () => done(false);
    layer.querySelector("#wcX").onclick = () => done(false);
    layer.querySelector("#wcOk").onclick = () => done(true);
    layer.querySelector(".alm-mask").onclick = () => done(false);
    try { layer.querySelector(".alm-modal").focus({ preventScroll: true }); } catch {}
  });
}
function dateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function fmtAudit(ts) {
  const s = String(ts || "");
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function loadProjects(opts = {}) {
  try {
    const r = await api("/api/projects", { firstScreen: true });
    const sel = $("#projectSelect");
    if (!sel) return;
    sel.innerHTML = `<option value="__all__">全部项目</option><option value="">当前项目</option><option value="__global__">全局记忆</option>` + (r.items || []).map((x) => `<option value="pid:${esc(x.id)}">${esc(x.projectName || x.label || x.id)}（${x.count}）</option>`).join("");
    if (!state.pid && !state.project) { state.all = true; sel.value = "__all__"; }
  } catch (err) { if (opts.strict) throw err; toast("项目列表失败: " + err.message, true); }
}

async function loadStats(opts = {}) {
  try {
    const s = await api("/api/stats", { firstScreen: true });
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set("kpiProject", (s.projectCount || 0).toLocaleString());
    set("kpiGlobal", (s.globalCount || 0).toLocaleString());
    set("kpiVisible", (s.visible || 0).toLocaleString());
    set("kpiVec", (s.vecIndexed || 0).toLocaleString());
    set("kpiVecSub", `bge-small-zh-v1.5 · ${s.vecStatus || "lazy"} · dim=512`);
    let hint = document.getElementById("currentProjectHint");
    if (!hint) {
      hint = document.createElement("div");
      hint.id = "currentProjectHint";
      hint.className = "hint";
      hint.style.margin = "8px 0";
      const anchor = document.getElementById("kpiProject");
      if (anchor && anchor.closest(".kpi")) anchor.closest(".kpi").insertAdjacentElement("afterend", hint);
      else return;
    }
    const curCount = s.currentProjectCount !== undefined ? s.currentProjectCount : s.projectCount;
    const registered = s.currentProjectRegistered !== undefined ? s.currentProjectRegistered : s.projectRegistered;
    if (s.allProjects && Number(curCount) === 0 && registered === false) {
      hint.style.display = "";
      hint.innerHTML =
        `当前项目域 0 条：未登记${s.currentProjectBound ? "（已绑定）" : "（未绑定）"}；autoCapture=${esc(s.autoCapture || "off")}。 ` +
        `<button id="btnBindCurrentProject" class="btn">绑定当前项目</button>`;
      const b = document.getElementById("btnBindCurrentProject");
      if (b) b.onclick = async () => {
        try {
          const r = await api("/api/projects/bind", { method: "POST", body: JSON.stringify({ path: s.currentProjectDir || "" }) });
          toast("已绑定：" + (r.projectName || r.pid));
          loadStats();
          loadProjects();
        } catch (err) {
          toast("绑定失败：" + err.message, true);
        }
      };
    } else {
      hint.style.display = "none";
    }
  } catch (err) { if (opts.strict) throw err; toast("stats 失败: " + err.message, true); }
}

async function loadInjections() {
  try {
    const r = await api("/api/injections");
    const rows = (r.items || []).map((x) => `<tr><td class="mono">${esc(x.at || "")}</td><td>${esc(String(x.rules ?? 0))}</td><td>${esc(String(x.items ?? 0))}</td><td>${esc(String(x.chars ?? 0))}</td><td>${esc(x.where || "")}</td></tr>`).join("");
    modal("最近注入", `<p>最近 ${(r.items || []).length} 轮；数据来自本机调试日志。</p><table class="alm-table"><thead><tr><th>时间</th><th>R0/R1 铁律</th><th>items</th><th>chars</th><th>通道</th></tr></thead><tbody>${rows || '<tr><td colspan="5">暂无注入记录</td></tr>'}</tbody></table>`, { wide: true });
  } catch (err) { toast("注入记录读取失败: " + err.message, true); }
}

async function loadRuntime(opts = {}) {
  try {
    const r = await api("/api/runtime", { firstScreen: true });
    state.projectDir = r.projectDir || "";
    state.dataDir = r.dataDir || "";
    const bar = $("#runtimeBar");
    if (bar) {
      // 三态灯：绿=已挂载，红=宿主在但未挂载，灰=未安装
      bar.innerHTML = (r.agents || []).map((a) => {
        const st = a.state || (a.ok ? "on" : "off");
        return `<span class="rt-chip ${st}" title="${esc(a.detail || "")}"><span class="dot"></span>${esc(a.label || a.name)}<span class="kind">${esc(a.kind || "")}</span></span>`;
      }).join("");
    }
    for (const id of ["miniVersion", "footVersion", "heroVersion"]) {
      const el = document.getElementById(id);
      if (el) el.textContent = id === "footVersion" ? "v" + r.version : id === "heroVersion" ? r.version + " · 管理界面" : r.version;
    }
    const foot = $("#sideFoot");
    if (foot) foot.innerHTML = `127.0.0.1:${esc(String(r.port || 8784))} · 仅本机`;
    const fr = document.getElementById("footRuntimePath");
    if (fr) { fr.textContent = r.runtime || ""; fr.title = r.runtime || ""; }
    const fd = document.getElementById("footDataPath");
    if (fd) { fd.textContent = r.dataDir || ""; fd.title = r.dataDir || ""; }
  } catch (err) { if (opts.strict) throw err; toast("runtime 失败: " + err.message, true); }
}

/** v7 统一分层术语（与 engine/v7/terms.mjs 一致；旧 P0–P6 只作兼容输入，不再作为界面叫法）。 */
const LAYER_META = {
  R0: { label: "R0 全局铁律", desc: "全局无条件注入的最高铁律（预装/人工/治理候选人工验收）" },
  R1: { label: "R1 项目铁律", desc: "项目铁律（旧 P1 已确认项目铁律归此层；分类口径，不改变注入行为）" },
  M: { label: "M 项目记忆", desc: "项目约定/事实/决策/口径；默认加载、长期保留（无 30 天 TTL）" },
  T: { label: "T 场景策略", desc: "绑定项目/环境条件的场景触发策略" },
  H: { label: "H 用户画像", desc: "跨项目用户偏好与习惯；命中场景调用 Skill" },
  G: { label: "G 治理与蒸馏", desc: "蒸馏产物、候选队列、巡检纠错与冲突治理" },
  A: { label: "A 原始归档", desc: "原始事件归档、摘要证据与索引" },
};
function layerLabelByPrio(p, scope) {
  const n = Number.isFinite(Number(p)) ? Number(p) : 4;
  if (n <= 0) return scope === "global" ? "R0 全局铁律" : scope ? "R1 项目铁律" : "R0 全局铁律 / R1 项目铁律";
  if (n === 1) return scope === "project" ? "R1 项目铁律" : scope ? "G 治理与蒸馏" : "R1 项目铁律 / G 治理与蒸馏";
  if (n <= 3) return "G 治理与蒸馏";
  if (n === 4) return "M 项目记忆";
  return "A 原始归档";
}
function layerOfRow(r) {
  const explicit = String((r && r.layer) || "").toUpperCase();
  if (LAYER_META[explicit]) return explicit;
  const n = Number.isFinite(Number(r && r.priority)) ? Number(r.priority) : 4;
  const sc = (r && r.scope) || ((r && r.projectID && r.projectID !== "unknown") ? "project" : "global");
  if (n <= 0) return sc === "global" ? "R0" : "R1";
  if (n === 1) return sc === "project" ? "R1" : "G";
  if (n <= 3) return "G";
  if (n === 4) return "M";
  return "A";
}
function layerChip(r) {
  const lid = layerOfRow(r);
  const def = LAYER_META[lid] || LAYER_META.M;
  return `<span class="prio ${lid.toLowerCase()}" title="${def.label}：${def.desc}">${def.label}</span>`;
}
/** 兼容旧调用：按记录（或优先级+作用域）显示 v7 分层徽章。 */
function prioChip(p, scope, layer) {
  const r = layer && LAYER_META[String(layer).toUpperCase()] ? { layer: String(layer).toUpperCase() } : { priority: p, scope: scope || "project" };
  return layerChip(r);
}

function rowHTML(x) {
  const scope = x.scope === "global" ? '<span class="scope g">全局</span>' : '<span class="scope p">项目</span>';
  const dis = x.disabled ? ' <span class="pill warn">停用</span>' : "";
  const project = x.scope === "global" ? '<span class="pill muted">全局</span>' : esc(x.projectName || String(x.projectID || "").slice(0, 12) || "-");
  const agents = (x.agents && x.agents.length ? x.agents : [x.source || "legacy"]).map((a) => `<span class="pill info">${esc(a)}</span>`).join("");
  const title = String(x.title || x.text || "(无标题)");
  const snippet = String(x.text || "");
  return `<tr data-id="${esc(x.id)}" class="${x.disabled ? "is-disabled" : ""}">
    <td class="chk-cell"><input type="checkbox" class="rowChk" data-id="${esc(x.id)}" /></td>
    <td class="time-cell">${fmt(x.ts)}</td>
    <td class="scope-cell">${scope}${dis}</td>
    <td class="prio-cell">${layerChip(x)}</td>
    <td class="proj-cell" title="${esc(x.projectName || x.projectID || "")}">${project}</td>
    <td class="title-cell"><div class="title" title="${esc(title)}">${esc(title)}</div><div class="snippet" title="${esc(snippet)}">${esc(snippet)}</div></td>
    <td class="agent-cell">${agents}</td>
    <td class="op-cell"><div class="rowMenu" data-id="${esc(x.id)}">
      <button type="button" class="rowMenuBtn" aria-haspopup="true" aria-expanded="false">操作 ▾</button>
      <div class="rowMenuList" hidden>
        <button type="button" data-act="detail">详情</button>
        <button type="button" data-act="edit">编辑</button>
        <button type="button" data-act="p0">设为铁律（R0 全局 / R1 项目）</button>
        <button type="button" data-act="p4">降为 M 项目记忆（明细）</button>
        <button type="button" data-act="move">移动到项目</button>
        <button type="button" data-act="${x.disabled ? "enable" : "disable"}">${x.disabled ? "启用" : "停用"}</button>
        <button type="button" data-act="delete" class="danger">删除</button>
      </div>
    </div></td>
  </tr>`;
}

function syncSelected() {
  const el = document.getElementById("selCount");
  if (el) el.textContent = "已选 " + state.selected.size;
}

function viewProjectBannerState(viewProjectId, viewProjectName) {
  if (!viewProjectId) return { show: false, html: "" };
  const nm = viewProjectName || viewProjectId;
  return {
    show: true,
    html: `视图过滤：<b>${esc(nm)}</b>（仅过滤下方记忆列表，不改当前项目绑定与 KPI） <button class="btn" id="btnClearViewProject">清除视图过滤</button>`,
  };
}
function projectDetailHtml(d) {
  const layerNames = { R0: "R0 全局铁律", R1: "R1 项目铁律", M: "M 项目记忆", T: "T 场景策略", H: "H 用户画像", G: "G 治理与蒸馏", A: "A 原始归档" };
  const prioNames = { 0: "P0", 1: "P1", 2: "P2", 3: "P3", 4: "P4", 5: "P5", 6: "P6", 9: "P9" };
  const fmtTs = (ts) => (ts ? new Date(Number(ts)).toLocaleString() : "—");
  const layerTxt = Object.entries(d.byLayer || {}).map(([k, n]) => `${esc(layerNames[k] || k)} ${n}`).join(" · ") || "—";
  const prioTxt = Object.entries(d.byPriority || {}).map(([k, n]) => `${esc(prioNames[k] || "P" + k)} ${n}`).join(" · ") || "—";
  const kindTxt = Object.entries(d.byKind || {}).map(([k, n]) => `${esc(k)} ${n}`).join(" · ") || "—";
  const agentTxt = Object.entries(d.agents || {}).map(([k, n]) => `${esc(k)} ${n}`).join(" · ") || "—";
  const disN = Number(d.disabledCount || 0);
  const recent = (d.recent || [])
    .map((x) => `<li><span class="mono">${esc(fmtTs(x.ts))}</span> <b>${esc(x.title || "（无标题）")}</b><div class="hint">${esc(x.text || "")}</div></li>`)
    .join("");
  return `<div class="card" style="padding:10px;margin-bottom:10px">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>${esc(d.projectName || d.label || d.id)}</b>${d.alias ? `<span class="pill muted">别名 ${esc(d.alias)}</span>` : ""}${d.current ? '<span class="pill info">当前项目</span>' : ""}${d.bound ? '<span class="pill ok">已绑定</span>' : ""}<span class="pill ${d.pathExists ? "ok" : "warn"}">路径${d.pathExists ? "存在" : "不存在"}</span></div>
      <div class="mono" style="margin-top:4px">${esc(d.id)}</div>
      <div class="kv" style="margin-top:8px"><span>条数</span><b>${Number(d.count || 0).toLocaleString()}${disN ? `（其中停用 ${disN} 条）` : ""}</b><span>最近活跃</span><b>${esc(fmtTs(d.lastAt))}</b><span>文件夹</span><b class="mono">${esc(d.path || "未设置")}</b><span>摘要</span><b>${esc(d.summary || "—")}</b><span>分层</span><b>${layerTxt}</b><span>类型</span><b>${kindTxt}</b><span>优先级</span><b>${prioTxt}</b><span>agent 统计</span><b>${agentTxt}</b></div>
      <div style="margin-top:8px"><b class="hint">最近 5 条</b>${recent ? `<ul style="margin:6px 0 0 18px;padding:0">${recent}</ul>` : '<div class="hint">暂无记录</div>'}</div>
    </div>
    <label>别名<input id="pjAlias" value="${esc(d.alias || "")}" placeholder="例如：保仕婷"></label>
    <label>文件夹<input id="pjPath" value="${esc(d.path || "")}" placeholder="项目目录路径"></label>
    <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="pjSave">保存别名/路径</button></div>`;
}
function syncViewProjectBanner() {
  const rowsEl = $("#rows");
  if (!rowsEl) return;
  const wrap = rowsEl.closest(".table-wrap");
  if (!wrap || !wrap.parentNode) return;
  let el = document.getElementById("viewProjectHint");
  if (!el) {
    el = document.createElement("div");
    el.id = "viewProjectHint";
    el.className = "alm-hint";
    el.style.margin = "6px 0";
    wrap.parentNode.insertBefore(el, wrap);
  }
  const vs = viewProjectBannerState(state.viewProjectId, state.viewProjectName);
  if (vs.show) {
    el.style.display = "";
    el.innerHTML = vs.html;
    const b = document.getElementById("btnClearViewProject");
    if (b) b.onclick = clearViewProjectFilter;
  } else {
    el.style.display = "none";
    el.innerHTML = "";
  }
}
function setViewProjectFilter(id, name) {
  state.viewProjectId = String(id || "");
  state.viewProjectName = String(name || "");
  state.offset = 0;
  state.selected = new Set();
  syncViewProjectBanner();
  loadRows();
}
function clearViewProjectFilter() {
  state.viewProjectId = "";
  state.viewProjectName = "";
  state.offset = 0;
  syncViewProjectBanner();
  loadRows();
}

async function loadRows(opts = {}) {
  syncViewProjectBanner();
  const p = new URLSearchParams({ scope: state.scope, limit: String(state.limit), offset: String(state.offset) });
  if (state.q) p.set("q", state.q);
  if (state.kind) p.set("kind", state.kind);
  for (const [k, v] of Object.entries(state.filters || {})) if (v) p.set(k, v);
  try {
    const r = await api("/api/memories?" + p.toString(), { firstScreen: true });
    const rowsEl = $("#rows");
    if (!rowsEl) return; // 已切到其他面板，避免 null.innerHTML
    state.total = r.total || 0;
    state.items = r.items || [];
    state.allIds = r.ids || state.items.map((x) => x.id);
    rowsEl.innerHTML = state.items.length ? state.items.map(rowHTML).join("") : `<tr><td colspan="8" style="padding:30px;text-align:center;color:#94a3b8">没有匹配的记忆</td></tr>`;
    const pages = Math.max(1, Math.ceil(state.total / state.limit));
    const cur = Math.floor(state.offset / state.limit) + 1;
    const nums = [];
    for (let i = 1; i <= pages; i++) {
      if (pages <= 7 || i === 1 || i === pages || Math.abs(i - cur) <= 1) nums.push(i);
      else if (nums[nums.length - 1] !== "…") nums.push("…");
    }
    const pager = `<span data-page="prev">‹</span>` + nums.map((n) => n === "…" ? `<span>…</span>` : `<span data-page="${n}" class="${n === cur ? "on" : ""}">${n}</span>`).join("") + `<span data-page="next">›</span>`;
    $("#tableFoot").innerHTML = `<span>显示 ${state.total ? state.offset + 1 : 0}–${Math.min(state.offset + state.items.length, state.total)} / ${state.total.toLocaleString()} 条 · 第 ${cur}/${pages} 页</span><div class="pager">${pager}</div>`;
    document.querySelectorAll(".pager [data-page]").forEach((b) => (b.onclick = () => {
      const v = b.dataset.page;
      if (v === "next" && state.offset + state.limit < state.total) state.offset += state.limit;
      else if (v === "prev" && state.offset >= state.limit) state.offset -= state.limit;
      else if (/^\d+$/.test(v)) state.offset = (Number(v) - 1) * state.limit;
      loadRows();
    }));
    document.querySelectorAll("#rows tr[data-id]").forEach((tr) => tr.onclick = () => selectRecord(tr.dataset.id));
    document.querySelectorAll(".rowChk").forEach((c) => {
      c.checked = state.selected.has(c.dataset.id);
      c.onclick = (e) => e.stopPropagation();
      c.onchange = () => {
        if (c.checked) state.selected.add(c.dataset.id);
        else state.selected.delete(c.dataset.id);
        syncSelected();
      };
    });
    // 每行不再放「执行」按钮：展开菜单点选后立即执行；删除另弹警告确认。
    bindRowMenus(rowsEl);
    rowsEl.querySelectorAll(".rowMenuList button").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        closeRowMenus();
        const menu = btn.closest(".rowMenu");
        const act = btn.dataset.act;
        if (!menu || !act) return;
        await rowAction({ dataset: { id: menu.dataset.id }, value: act });
      };
    });
    syncSelected();
    if (state.items[0]) selectRecord(state.items[0].id);
  } catch (err) { if (opts.strict) throw err; toast("加载失败: " + err.message, true); }
}

async function selectRecord(id) {
  try {
    const r = await api("/api/memories/" + encodeURIComponent(id));
    renderDetail(r.record);
    document.querySelectorAll("#rows tr").forEach((tr) => tr.classList.toggle("selected", tr.dataset.id === id));
  } catch (err) { toast("详情失败: " + err.message, true); }
}

function renderDetail(rec) {
  const body = $("#detailBody");
  if (!body) return;
  const tags = (rec.tags || []).map((t) => `<span class="pill muted">#${esc(t)}</span>`).join("");
  body.innerHTML = `<h3>${esc(rec.title || "（无标题）")}</h3><div class="idline">${esc(rec.id)}</div>
    <div class="meta"><span class="tag ${esc(rec.kind || "note")}">${esc(rec.kind || "note")}</span><span class="scope ${rec.scope === "global" ? "g" : "p"}">${rec.scope === "global" ? "全局" : "项目"}</span>${layerChip(rec)}${tags}</div>
    <div class="textbox">${esc(rec.text || "")}</div>
    <div class="kv"><span>项目</span><b>${esc(rec.projectName || rec.projectID || "—")}</b><span>写入</span><b>${new Date(Number(rec.ts || Date.now())).toLocaleString()}</b><span>运行时</span><b>${esc(rec.runtime && rec.runtime.host || "—")}</b><span>到期</span><b>${rec.expiresAt ? new Date(Number(rec.expiresAt)).toLocaleString() : "—"}</b></div>
    <div class="acts"><button class="btn" id="btnEdit">编辑</button><button class="btn" id="btnDelete" style="color:#b91c1c;border-color:#fecaca">删除</button></div>`;
  $("#btnEdit").onclick = () => openAdd(rec);
  $("#btnDelete").onclick = async () => {
    if (!(await warnConfirm("删除记忆", "将删除这条记忆，并在删除前生成一份可恢复的部分备份。", "删除记忆"))) return;
    await api("/api/memories/delete", { method: "POST", body: JSON.stringify({ ids: [rec.id] }) });
    toast("已删除");
    await loadStats();
    await loadRows();
  };
}

async function rowAction(el) {
  const id = el.dataset.id;
  const act = el.value;
  el.value = "";
  if (act === "detail") return selectRecord(id);
  if (act === "edit") {
    const r = await api("/api/memories/" + encodeURIComponent(id));
    return openAdd(r.record);
  }
  if (act === "move") {
    const r = await api("/api/projects");
    const opts = (r.items || []).map((x) => `<option value="${esc(x.id)}">${esc(x.projectName || x.label || x.id)}（${x.count}）</option>`).join("");
    modal("移动记忆到项目", `<select id="oneTarget">${opts}</select><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="oneMove">移动</button></div>`);
    $("#oneMove").onclick = async () => {
      const to = $("#oneTarget").value;
      if (!to) return;
      await api("/api/memories/" + encodeURIComponent(id) + "/move", { method: "POST", body: JSON.stringify({ to }) });
      closeModal();
      toast("已移动");
      loadStats();
      loadRows();
    };
    return;
  }
  if (act === "disable" || act === "enable") {
    await api("/api/memories/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify({ disabled: act === "disable" }) });
    toast(act === "disable" ? "已停用" : "已启用");
    return loadRows();
  }
  if (act === "p0" || act === "p4") {
    const level = act === "p0" ? 0 : 4;
    if (level === 0 && !(await warnConfirm("设为 R0/R1 铁律", "R0 全局铁律无条件置顶注入本机所有 agent 会话；R1 项目铁律在项目内生效；删除或降级也需在此界面显式操作。确认？", "设为铁律"))) return;
    const body = { id, level, ...(level === 0 || level === 1 ? { confirm: true } : {}) };
    const isGlobalRow = (state.items || []).some((x) => x.id === id && x.scope === "global");
    if (level !== 0 && isGlobalRow) {
      // 1.5.12 B 方案：全局只留 P0——降级全局记录需显式确认（显式确认参数放行）。
      if (!(await warnConfirm("全局只留 R0 全局铁律", "全局记录默认只共享 R0 全局铁律；把这条全局记录降为 M 项目记忆（明细）需你显式确认（降级后不再自动跨项目注入）。确认降级？", "确认降级"))) return;
      body.allowGlobalNonP0 = true;
    }
    await api("/api/memory/priority", { method: "POST", body: JSON.stringify(body) });
    toast(level === 0 ? "已设为 R0/R1 铁律" : "已降为 M 项目记忆（明细）");
    return loadRows();
  }
  if (act === "delete") {
    if (!(await warnConfirm("删除记忆", "将删除这条记忆，并在删除前生成一份可恢复的部分备份。", "删除记忆"))) return;
    await api("/api/memories/delete", { method: "POST", body: JSON.stringify({ ids: [id] }) });
    toast("已删除");
    await loadStats();
    await loadRows();
  }
}

/** 1.4.4 记忆蒸馏阶梯：dry 出计划 → 确认 → 写入；P0 候选单列，需行操作逐条确认。 */
async function runLadder() {
  try {
    const pre = await api("/api/ladder", { method: "POST", body: JSON.stringify({ dry: true }) });
    const plans = [].concat(pre.p3Plans || [], pre.p2Plans || [], pre.p1Plans || []);
    const cand = (pre.candidatesP0 || []).length;
    if (!plans.length && !cand) return toast("没有可蒸馏的记忆（明细数量或价值未达门槛）");
    const n3 = plans.filter((x) => x.level === 3).length;
    const n2 = plans.filter((x) => x.level === 2).length;
    const n1 = plans.filter((x) => x.level === 1).length;
    const summary = `G 治理与蒸馏：要点 ${n3} 条 · 专题 ${n2} 条 · 规律 ${n1} 条${cand ? ` · R0 全局铁律候选 ${cand} 条` : ""}；价值不足的蒸馏产物将留在项目级 ${pre.lowValue || 0} 项`;
    if (!(await warnConfirm("记忆蒸馏阶梯", `${summary}。执行写入？`, "执行蒸馏"))) return;
    const r = await api("/api/ladder", { method: "POST", body: JSON.stringify({ dry: false }) });
    let msg = `蒸馏完成（M→G→R0）：要点=${r.p3} 专题=${r.p2} 规律=${r.p1} R0候选=${r.p0}（留项目级 ${r.keptProject}，价值拦下 ${r.lowValue}）`;
    if ((r.candidatesP0 || []).length) msg += `；R0 全局铁律候选 ${r.candidatesP0.length} 条 —— 在行操作「设为 R0/R1 铁律」逐条确认`;
    toast(msg);
    loadStats();
    loadRows();
  } catch (err) { toast("蒸馏失败: " + err.message, true); }
}

/** 1.5.13 合并界面（apple-design 风格）：全局清单 + 待确认候选 + 已隔离候选 + 待裁决冲突 → 一张可勾选、可批量、表头吸顶、可展开多张字段表的表格。 */
const MV_UI_KEY = "alm.mergedP0View.v2";
let MV_ACTIVE = null;
let MV_STORAGE_BOUND = false;
function mvBindStorage() {
  if (MV_STORAGE_BOUND || typeof window === "undefined") return;
  MV_STORAGE_BOUND = true;
  window.addEventListener("storage", (ev) => {
    if (!MV_ACTIVE || ev["key"] !== MV_UI_KEY) return;
    try {
      const j = ev.newValue ? JSON.parse(ev.newValue) : null;
      if (j && (j.mode === "all" || j.mode === "none" || j.mode === "custom") && j.open && typeof j.open === "object") {
        MV_ACTIVE.ui.mode = j.mode;
        MV_ACTIVE.ui.open = Object.assign({}, j.open);
        MV_ACTIVE.applyExpand();
      }
    } catch {}
  });
}
function mvLoadUi() {
  try {
    const raw = window.localStorage.getItem(MV_UI_KEY);
    const j = raw ? JSON.parse(raw) : null;
    if (j && (j.mode === "all" || j.mode === "none" || j.mode === "custom") && j.open && typeof j.open === "object") {
      return { mode: j.mode, open: Object.assign({}, j.open) };
    }
  } catch {}
  return { mode: "none", open: {} };
}
function mvSaveUi(ui) {
  try { window.localStorage.setItem(MV_UI_KEY, JSON.stringify(ui)); } catch {}
}

async function runMergedP0View(carry = {}) {
  let gt, candRes, confRes;
  try {
    [gt, candRes, confRes] = await Promise.all([api("/api/global-triage"), api("/api/p0/candidates"), api("/api/p0/conflicts")]);
  } catch (err) {
    return toast("R0/R1 铁律清单与候选加载失败: " + ((err && err.message) || err), true);
  }
  const items = Array.isArray(gt.items) ? gt.items : [];
  const st = gt.stats || {};
  const pc = gt.p0Check || null;
  const cands = Array.isArray(candRes.candidates) ? candRes.candidates : [];
  const quars = Array.isArray(candRes.quarantinedCandidates) ? candRes.quarantinedCandidates : [];
  const conflicts = (Array.isArray(confRes.conflicts) ? confRes.conflicts : []).filter((c) => c && c.resolved === false && c.a && c.b);
  const loadedUi = mvLoadUi();

  const statusOfGlobal = (x) => {
    if (x.disabled === true) return { label: "已忽略", full: "已忽略（停用·可恢复）", cls: "warn" };
    const p = Number(x.priority);
    if (p === 0) return { label: "已是 R0 全局铁律", full: "已是 R0 全局铁律（每轮注入）", cls: "ok" };
    if (x.status === "legacyIron" || (x.iron === true && p >= 1 && p <= 4)) return { label: "旧铁律（R0/R1 兼容）", full: "旧铁律（仍每轮生效，按 v7 归入 R0/R1）", cls: "info" };
    if (x.status === "p6" || p === 6) return { label: "A 原始归档（索引）", full: "A 原始归档（索引，不注入）", cls: "muted" };
    if (x.status === "p5" || p === 5) return { label: "A 原始归档（摘要）", full: "A 原始归档（摘要，不注入）", cls: "muted" };
    if (x.status === "triage" || (p >= 1 && p <= 4)) return { label: "待处理", full: "待处理（未生效）", cls: "warn" };
    return { label: "其他", full: "其他", cls: "muted" };
  };
  const statusPill = (x) => {
    const info = statusOfGlobal(x);
    return `<span class="pill ${info.cls}">${esc(info.label)}</span>`;
  };
  const mvPill = (text, bg, fg) => `<span class="mv-pill" style="background:${bg};color:${fg}">${esc(text)}</span>`;
  const catPill = (cat) => {
    if (cat === "全局条目") return mvPill("全局条目", "#e0f2fe", "#0369a1");
    if (cat === "待确认候选") return mvPill("待确认候选", "#ede9fe", "#6d28d9");
    if (cat === "已隔离候选") return mvPill("已隔离候选", "#ffedd5", "#c2410c");
    return mvPill("待裁决冲突", "#fee2e2", "#b91c1c");
  };
  const candSourceKind = (c) => (c.source === "import" ? (c.relation === "conflict" ? "导入冲突" : "导入重复") : (c.restoredFromQuarantine === true ? "蒸馏·已从隔离恢复" : "蒸馏"));
  const actionShort = (c) => (c.action === "conflict" ? "替换现有 R0 全局铁律" : c.action === "duplicate" ? "合并入现有 R0 全局铁律" : "新建 R0 全局铁律");
  const confirmLabelOf = (c) => (c.action === "conflict" ? "确认替换" : c.action === "duplicate" ? "确认合并" : "确认晋升");
  const beforeShort = (c) => (c.source === "import" ? "暂存候选（未生效）" : (c.restoredFromQuarantine === true ? "隔离恢复候选（待确认）" : "G 治理候选 · " + (c.scope || "project")));
  const fmTime = (ts) => (ts && Number(ts) > 0 ? new Date(Number(ts)).toLocaleString() : "—");
  const clip = (s, n) => {
    const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, Math.max(0, n - 1)) + "…" : t;
  };
  const splitClauses = (text) => String(text || "").split(/[；;。]\n?|\n+/).map((s) => s.trim()).filter((s) => s.length > 1).slice(0, 8);
  const clausesTableHtml = (row, title, party, text, idBase) => {
    const segs = splitClauses(text);
    const type = row.kind === "conflict" ? "fact" : String(row.item.kind || "fact");
    let conflictTxt = "—";
    if (row.kind === "conflict") conflictTxt = "互斥：与对方条款极性相反（相似度 " + String(row.item.similarity == null ? "—" : row.item.similarity) + "）";
    else if (row.kind === "iso") conflictTxt = "—（未分析）";
    else if (row.kind === "global") conflictTxt = "—";
    else {
      const cf = row.item.conflict || {};
      const ms = Array.isArray(cf.matches) ? cf.matches : [];
      if (cf.hasConflict) conflictTxt = ms.length ? "冲突：" + ms[0].id + "（相似度 " + ms[0].similarity + "）" : "冲突";
      else if (cf.duplicateCount) conflictTxt = ms.length ? "重复：" + ms[0].id + "（相似度 " + ms[0].similarity + "）" : "重复/相似";
      else conflictTxt = "无";
    }
    let refIds = [];
    if (row.kind === "cand") refIds = ((row.item.why && row.item.why.refs) || []).map((r) => String(r.id || ""));
    else if (row.kind === "iso") refIds = (row.item.refs || []).map((r) => String(r.id || ""));
    const rows = (segs.length ? segs : [String(text || "—")]).map((seg, i) => {
      const cid = (idBase || String(row.item.id || "item")) + "#c" + (i + 2);
      const ref = refIds[i] || refIds[0] || (row.kind === "global" ? "本条正文" : "—");
      const preParty = party ? "<td>" + esc(party) + "</td>" : "";
      return `<tr>${preParty}<td>${i + 1}</td><td><code class="mv-mono">${esc(cid)}</code></td><td>${esc(seg)}</td><td>${esc(seg)}</td><td>${esc(type)}</td><td>${esc(conflictTxt)}</td><td>${esc(ref)}</td></tr>`;
    }).join("");
    const heads = (party ? ["方"] : []).concat(["序号", "条款 ID", "条款", "内容", "类型", "冲突", "来源 / 引用"]);
    return `<table class="mv-table mv-detail-table"><thead><tr><th colspan="${heads.length}">${esc(title)}</th></tr></thead><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>`;
  };
  const tableHtml = (title, heads, rowsHtml) => `<table class="mv-table mv-detail-table"><thead><tr><th colspan="${heads.length}">${esc(title)}</th></tr></thead><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rowsHtml || `<tr>${heads.map(() => "<td>—</td>").join("")}</tr>`}</tbody></table>`;
  const tdRow = (cells) => `<tr>${cells.map((c) => `<td>${c === "" || c == null ? "—" : c}</td>`).join("")}</tr>`;

  const rows = [];
  for (const x of items) rows.push({ rk: "g:" + String(x.id || ""), kind: "global", cat: "全局条目", item: x });
  for (const c of cands) rows.push({ rk: "c:" + String(c.id || ""), kind: "cand", cat: "待确认候选", item: c });
  for (const q of quars) rows.push({ rk: "q:" + String(q.id || ""), kind: "iso", cat: "已隔离候选", item: q });
  for (const c of conflicts) rows.push({ rk: "f:" + [String(c.a || ""), String(c.b || "")].sort().join("|"), kind: "conflict", cat: "待裁决冲突", item: c });
  // 联合终稿 v3：上次全部展开但本次行数>30 时降级折叠并提示（不改写 localStorage，用户显式点全部展开才展开）。
  let capNotice = false;
  let ui = loadedUi;
  if (loadedUi.mode === "all" && rows.length > 30) {
    capNotice = true;
    ui = { mode: "none", open: {} };
  }
  const carrySel = carry && carry.selected instanceof Set ? carry.selected : new Set();
  const selected = new Set();
  for (const rk of carrySel) if (rows.some((r) => r.rk === rk)) selected.add(rk);

  const viewOf = (row) => {
    const it = row.item;
    if (row.kind === "global") {
      const si = statusOfGlobal(it);
      const p = Number(it.priority);
      const curPrio = Number.isFinite(p) ? p : 4;
      const levels = [4, 5, 6].filter((lv) => lv > curPrio);
      const tags = Array.isArray(it.tags) ? it.tags : [];
      const isIron = tags.map((t) => String(t).toLowerCase()).includes("iron");
      const lowValue = it.lowValue === true;
      const lowValueReason = String(it.lowValueReason || "");
      let before = "当前 " + layerLabelByPrio(curPrio, "global") + " · 待处理";
      let after = "设为 R0/R1 铁律或降级/忽略/删除";
      if (si.label === "已忽略") { before = "已忽略（停用）"; after = "恢复启用或删除"; }
      else if (si.label === "已是 R0 全局铁律") { before = "已是 R0 全局铁律 · 每轮注入"; after = "可降级/忽略/删除"; }
      else if (si.cls === "info") { before = "旧 R0/R1 铁律（原优先级 " + curPrio + "） · 仍每轮生效"; after = "可降级为 A 原始归档（停注）/忽略/删除"; }
      else if (si.label === "A 原始归档（索引）" || si.label === "A 原始归档（摘要）") { before = layerLabelByPrio(curPrio, "global") + " · 不注入"; after = "可忽略/删除"; }
      return {
        cat: "全局条目", id: String(it.id), idSub: String(it.kind || "note") + " · global", prio: curPrio, prioText: layerLabelByPrio(curPrio, "global"),
        titleLine: String(it.title || "").trim(), content: String(it.text || "").trim(), source: it.source || "—",
        before, after, status: lowValue ? (curPrio === 0 ? "低价值·已是 R0 全局铁律（建议降级）" : "低价值·不可升 R0 全局铁律") : si.label,
        statusHtml: lowValue ? mvPill(curPrio === 0 ? "⚠ 低价值·已是 R0 全局铁律" : "低价值·不可升 R0 全局铁律", "#fef3c7", "#92400e") : statusPill(it),
        conflict: null, levels, isIron, lowValue, lowValueReason, lowValueManual: it.lowValueManual === true,
      };
    }
    if (row.kind === "cand") {
      const c = it;
      const cf = c.conflict || { hasConflict: false, duplicateCount: 0, conflictCount: 0, matches: [], summary: "" };
      const lowValue = c.lowValue === true;
      const lowValueReason = String(c.lowValueReason || "");
      const conflict = {
        label: cf.hasConflict ? "有冲突" : (cf.duplicateCount ? "重复/相似" : "未冲突"),
        cls: cf.hasConflict ? "bad" : (cf.duplicateCount ? "warn" : "ok"),
        bg: cf.hasConflict ? "#fee2e2" : (cf.duplicateCount ? "#fef3c7" : "#dcfce7"),
        fg: cf.hasConflict ? "#b91c1c" : (cf.duplicateCount ? "#b45309" : "#15803d"),
        summary: cf.summary || "",
      };
      return {
        cat: "待确认候选", id: String(c.id), idSub: String(c.kind || "fact") + " · " + String(c.scope || "project"), prio: 1, prioText: "G 候选→R0",
        titleLine: "主题：" + String(c.theme || c.title || "—"), content: String(c.text || c.excerpt || "").trim(), source: candSourceKind(c),
        before: beforeShort(c), after: actionShort(c), status: lowValue ? "低价值·不可升 R0 全局铁律" : "待确认",
        statusHtml: lowValue ? mvPill("低价值·不可升 R0 全局铁律", "#fef3c7", "#92400e") : mvPill("待确认", "#ede9fe", "#6d28d9"),
        conflict, levels: [], isIron: false, lowValue, lowValueReason, lowValueManual: c.lowValueManual === true,
      };
    }
    if (row.kind === "iso") {
      const q = it;
      const lowValue = q.lowValue === true;
      const lowValueReason = String(q.lowValueReason || "");
      return {
        cat: "已隔离候选", id: String(q.id), idSub: String(q.kind || "fact") + " · " + String(q.scope || "project"), prio: 1, prioText: "G 候选",
        titleLine: "主题：" + String(q.theme || q.title || "—"), content: String(q.text || "").trim(), source: "隔离候选",
        before: "隔离候选（未生效）", after: lowValue ? "低价值·不可直接晋升 R0 全局铁律（可恢复候选/暂缓/否决）" : "恢复候选 / 直接晋升 R0 全局铁律", status: lowValue ? "低价值·不可升 R0 全局铁律" : "已隔离",
        statusHtml: lowValue ? mvPill("低价值·不可升 R0 全局铁律", "#fef3c7", "#92400e") : mvPill("已隔离", "#ffedd5", "#c2410c"), conflict: null, levels: [], isIron: false, lowValue, lowValueReason, lowValueManual: false,
      };
    }
    const c = it;
    return {
      cat: "待裁决冲突", id: String(c.a) + " ↔ " + String(c.b), idSub: "L0/L1 冲突对", prio: null,
      prioText: "P" + (c.aPriority == null ? "-" : c.aPriority) + "↔P" + (c.bPriority == null ? "-" : c.bPriority),
      titleLine: "冲突对 A ↔ B（相似度 " + String(c.similarity == null ? "—" : c.similarity) + "）",
      content: "A：" + String(c.aText || c.a || "") + "\nB：" + String(c.bText || c.b || ""), source: "人工冲突",
      before: "未裁决（互斥并存）", after: "人工裁决：保留一方/合并/暂缓/否决",
      status: "待裁决", statusHtml: mvPill("待裁决", "#fee2e2", "#b91c1c"),
      conflict: { label: "冲突", cls: "bad", bg: "#fee2e2", fg: "#b91c1c", summary: "极性相反 · " + String(c.similarity == null ? "—" : c.similarity) },
      levels: [], isIron: false, lowValue: false, lowValueReason: "", lowValueManual: false,
    };
  };

  const opButtonHtml = (op) => `<button class="mv-opbtn${op.kind === "primary" ? " primary" : ""}${op.kind === "danger" ? " danger" : ""}" type="button" ${op.attrs}${op.disabled ? " disabled" : ""}>${esc(op.label)}</button>`;
  const dropSelectHtml = (id, levels) => {
    if (!levels || !levels.length) return "";
    const lvLabel = (lv) => (lv === 4 ? "M 项目记忆（明细）" : lv === 5 ? "A 原始归档（摘要）" : "A 原始归档（索引）");
    return `<select class="select mv-level" data-gt-level="${esc(id)}" title="选择降级目标层级（默认 A 原始归档/索引）">${levels.map((lv) => `<option value="${lv}"${lv === 6 ? " selected" : ""}>${lvLabel(lv)}</option>`).join("")}</select>`;
  };
  const opsOf = (row) => {
    const it = row.item;
    const v = viewOf(row);
    if (row.kind === "global") {
      const id = String(it.id);
      const stInfo = statusOfGlobal(it);
      const ops = [];
      if (stInfo.label === "待处理" && !v.lowValue) {
        ops.push({ label: "设为 R0/R1 铁律", kind: "primary", attrs: `data-gt-promote="${esc(id)}" data-gt-tokens="${esc(String(Number(it.planTokens) || 0))}"`, cli: "memory priority " + id + " 0 --confirm" });
      }
      if (v.levels.length) ops.push({ label: "降级", kind: "", control: "level", levelId: id, levels: v.levels, cli: "memory priority " + id + " 4|5|6 --allow-global-non-p0" });
      if (it.disabled === true) ops.push({ label: "恢复启用", kind: "", attrs: `data-gt-restore="${esc(id)}"`, cli: "memory enable " + id });
      else ops.push({ label: "忽略", kind: "", attrs: `data-gt-ignore="${esc(id)}"`, cli: "memory disable " + id });
      ops.push({ label: "删除", kind: "danger", attrs: `data-gt-delete="${esc(id)}"`, cli: "memory forget " + id + " --confirm" });
      return ops;
    }
    if (row.kind === "cand") {
      const c = it;
      const id = String(c.id);
      const rel = c.relation || "";
      const action = c.action || "";
      const textOk = String(c.text || c.excerpt || "").trim().length > 0;
      const lowTip = c.lowValue === true ? ` title="${esc("低价值内容，不可晋升 R0 全局铁律：" + String(c.lowValueReason || ""))}"` : "";
      const ops = [
        { label: confirmLabelOf(c), kind: "primary", attrs: `data-p0="confirm" data-id="${esc(id)}" data-rel="${esc(rel)}" data-action="${esc(action)}"${lowTip}`, disabled: !textOk || c.lowValue === true, cli: "memory p0-candidates --confirm " + id },
        { label: "否决", kind: "danger", attrs: `data-p0="reject" data-id="${esc(id)}"`, cli: "memory p0-candidates --reject " + id },
        { label: "暂缓 7 天", kind: "", attrs: `data-p0="defer" data-id="${esc(id)}"`, cli: "memory p0-candidates --defer " + id + " --days 7" },
      ];
      if (rel === "conflict") ops.push({ label: "并存", kind: "", attrs: `data-p0="coexist" data-id="${esc(id)}"`, cli: "memory p0-candidates --coexist " + id });
      if (c.restoredFromQuarantine === true) ops.push({ label: "重新隔离", kind: "", attrs: `data-p0="reisolate" data-id="${esc(id)}"`, cli: "memory p0-candidates --quarantine-reisolate " + id });
      return ops;
    }
    if (row.kind === "iso") {
      const v = viewOf(row);
      const id = String(it.id);
      const ops = [
        { label: "恢复候选", kind: "", attrs: `data-pq-restore="${esc(id)}"`, cli: "memory p0-candidates --quarantine-restore " + id },
      ];
      if (!v.lowValue) ops.push({ label: "直接晋升 R0 全局铁律", kind: "primary", attrs: `data-pq-promote="${esc(id)}"`, cli: "memory p0-candidates --quarantine-promote " + id + " --confirm" });
      return ops;
    }
    const c = it;
    return [
      { label: "保留 A", kind: "primary", attrs: `data-conf="keep-a" data-a="${esc(c.a)}" data-b="${esc(c.b)}"`, cli: "memory p0-candidates --resolve " + c.a + "," + c.b + " --keep keep-a" },
      { label: "保留 B", kind: "", attrs: `data-conf="keep-b" data-a="${esc(c.a)}" data-b="${esc(c.b)}"`, cli: "memory p0-candidates --resolve " + c.a + "," + c.b + " --keep keep-b" },
      { label: "合并", kind: "", attrs: `data-conf="merge" data-a="${esc(c.a)}" data-b="${esc(c.b)}"`, cli: "memory p0-candidates --resolve " + c.a + "," + c.b + " --keep merge" },
      { label: "暂缓", kind: "", attrs: `data-conf="defer" data-a="${esc(c.a)}" data-b="${esc(c.b)}"`, cli: "memory p0-candidates --resolve " + c.a + "," + c.b + " --keep defer" },
      { label: "否决 B", kind: "danger", attrs: `data-conf="reject" data-a="${esc(c.a)}" data-b="${esc(c.b)}"`, cli: "memory p0-candidates --resolve " + c.a + "," + c.b + " --keep reject" },
    ];
  };
  const opsTableHtml = (row) => {
    const ops = opsOf(row);
    const bodies = ops.map((op) => `<tr><td>${opButtonHtml(op)}</td><td><code class="mv-mono">${esc(op.cli)}</code></td></tr>`).join("");
    return tableHtml("操作与 CLI 表（CLI 等价命令 memory help 可查）", ["操作", "CLI 等价命令"], bodies);
  };
  const refsOf = (row) => {
    const it = row.item;
    if (row.kind === "global") return (Array.isArray(it.refs) ? it.refs : []).map((r) => ({ id: String(r), text: "—", note: "refs ID（全局条目）" }));
    if (row.kind === "cand") return ((it.why && Array.isArray(it.why.refs)) ? it.why.refs : []).map((r) => ({ id: String(r.id || ""), text: String(r.text || ""), note: "蒸馏引用" }));
    if (row.kind === "iso") return (Array.isArray(it.refs) ? it.refs : []).map((r) => ({ id: String(r.id || ""), text: String(r.text || ""), note: "隔离候选引用" }));
    return [];
  };
  const refsTableHtml = (refs, title) => {
    const body = refs.length ? refs.map((r) => tdRow([`<code class="mv-mono">${esc(r.id)}</code>`, esc(r.text || "—"), esc(r.note || "—")])).join("") : tdRow(["—", "—", "无引用来源"]);
    return tableHtml(title || "来源引用", ["引用 ID", "引用内容", "说明"], body);
  };
  const detailHtmlOf = (row) => {
    const v = viewOf(row);
    const it = row.item;
    const kvTable = (title, rows) => `<table class="mv-table mv-detail-table"><thead><tr><th colspan="2">${esc(title)}</th></tr></thead><tbody>${rows.map(([k, val]) => `<tr><th class="mv-kv-k">${esc(k)}</th><td class="mv-kv-v">${val == null || val === "" ? "—" : val}</td></tr>`).join("")}</tbody></table>`;
    if (row.kind === "conflict") {
      const c = it;
      const aText = String(c.aText || c.a || "");
      const bText = String(c.bText || c.b || "");
      const cmpRows = [
        ["完整 ID", `<code class="mv-mono">${esc(c.a)}</code>`, `<code class="mv-mono">${esc(c.b)}</code>`],
        ["类别 / 分层", "已是 R0 全局铁律 · " + esc(layerLabelByPrio(c.aPriority, "global")), "待确认候选 · " + esc(layerLabelByPrio(c.bPriority, "global"))],
        ["类型 / 作用域", esc(c.aKind || "—") + " · " + esc(c.aScope || "—"), esc(c.bKind || "—") + " · " + esc(c.bScope || "—")],
        ["来源", esc(c.aSource || "—"), esc(c.bSource || "—")],
        ["条款内容", esc(aText), esc(bText)],
        ["冲突判定", "极性与现行 R0 全局铁律相反（相似度 " + esc(String(c.similarity == null ? "—" : c.similarity)) + "）", "未裁决前不修改/降级任何一方"],
        ["前 → 后", "保留 A：A 保持 R0 全局铁律；B 降为 G 治理与蒸馏留痕", "保留 B 时相反；合并/暂缓/否决 B 见操作"],
      ].map((r) => `<tr><th class="mv-kv-k">${esc(r[0])}</th><td>${r[1]}</td><td>${r[2]}</td></tr>`).join("");
      const cmp = `<table class="mv-table mv-detail-table"><thead><tr><th colspan="3">冲突对比</th></tr><tr><th>字段</th><th>A</th><th>B</th></tr></thead><tbody>${cmpRows}</tbody></table>`;
      const cli = kvTable("操作与 CLI 等价命令", opsOf(row).map((op) => [op.label, `<code class="mv-mono">${esc(op.cli)}</code>`]));
      return cmp + cli;
    }
    const isCand = row.kind === "cand";
    const isIso = row.kind === "iso";
    const cf = isCand ? (it.conflict || {}) : {};
    const why = isCand ? (it.why || {}) : {};
    const refs = refsOf(row);
    const tags = Array.isArray(it.tags) ? it.tags : [];
    const tagsHtml = tags.length ? tags.map((t) => `<span class="pill muted">#${esc(t)}</span>`).join(" ") : "—";
    const prioCell = row.kind === "global" ? esc(layerLabelByPrio(it.priority, "global")) : (isCand ? "候选 → R0" : "G 候选");
    const lowTxt = v.lowValue ? "低价值·不可升 R0 全局铁律：" + (v.lowValueReason || "疑似测试残留/占位内容") : "";
    const statusFull = row.kind === "global" ? (v.lowValue ? lowTxt : statusOfGlobal(it).full) : (isCand ? (v.lowValue ? "待确认（" + lowTxt + "）" : "待确认（未生效）") : "已隔离（未生效）");
    const source = row.kind === "global" ? (it.source || "—") : (isCand ? candSourceKind(it) : "隔离候选");
    const timeOrStage = row.kind === "global" ? fmTime(it.ts) : (isCand ? "暂存候选（未生效）" : "隔离暂存（未生效）");
    const score = isCand && why.kind !== "import" ? String(why.score == null ? (it.score == null ? "—" : it.score) : why.score) : "—";
    const threshold = isCand && why.kind !== "import" ? String(why.threshold == null ? "—" : why.threshold) : "—";
    const refCount = isCand && why.kind !== "import" ? String(why.sourceCount == null ? refs.length : why.sourceCount) : "—";
    const isoReason = isIso ? String(it.reason || "测试/合成特征") : (isCand && it.restoredFromQuarantine === true ? String(it.quarantineReason || "测试/合成特征") : "—");
    const cfQual = isCand ? (cf.hasConflict ? "冲突" : (cf.duplicateCount ? "重复/相似" : "未冲突")) : "—";
    const cfRule = isCand ? (cf.semantics || "—") : "—";
    const rows = [
      ["完整 ID", `<code class="mv-mono" style="word-break:break-all">${esc(String(it.id || ""))}</code>`],
      ["类别 / 分层 / 状态", `${catPill(v.cat)} · ${esc(prioCell)} · ${esc(statusFull)}`],
      ["标题", esc(String(it.title || "(无标题)"))],
      ["来源 / 类型 / 作用域", `${esc(source)} · ${esc(String(it.kind || "fact"))} · ${esc(String(it.scope || (row.kind === "global" ? "global" : "project")))}`],
      ["写入时间 / 暂存", esc(timeOrStage)],
      ["标签", tagsHtml],
    ];
    if (isCand) rows.push(["评分 / 门槛 / 引用数", `${esc(score)} / ${esc(threshold)} / ${esc(refCount)}`], ["冲突分析", `${esc(cfQual)}${cf.summary ? " · " + esc(cf.summary) : ""}${cfRule !== "—" ? " · " + esc(cfRule) : ""}`]);
    if (isIso) rows.push(["隔离原因", esc(isoReason)]);
    if (v.lowValue) rows.push(["低价值原因", esc(v.lowValueReason || "低价值内容，不可晋升为 R0 全局铁律")]);
    const beforeTxt = row.kind === "global" ? ("当前：" + v.before) : (isCand ? (it.before || "暂存候选（未生效）") : ("隔离候选（未生效；命中：" + isoReason + "）"));
    const afterTxt = row.kind === "global" ? ("按操作处理：" + v.after) : (isCand ? (it.effect || "确认后按动作处理") : "恢复后进入待确认候选表；直接晋升需显式确认后写入 R0 全局铁律并记审计。");
    const clauses = splitClauses(String(it.text || ""));
    const clauseRows = (clauses.length ? clauses : ["—"]).map((seg, i) => [`条款 ${i + 1}`, esc(seg)]);
    for (const r of refs) clauseRows.push([`引用 ${r.id}`, esc(r.text || "—")]);
    clauseRows.push(["前 → 后", esc(beforeTxt + " → " + afterTxt)]);
    clauseRows.push(["CLI 等价命令", opsOf(row).map((op) => `<code class="mv-mono">${esc(op.cli)}</code>`).join("<br>") || "—"]);
    return kvTable("基本信息", rows) + kvTable("条款与依据", clauseRows);
  };

  const views = new Map();
  for (const r of rows) views.set(r.rk, viewOf(r));
  const expandedOf = (rk) => ui.mode === "all" || (ui.mode === "custom" && ui.open[rk] === true);

  const levelSelectHtml = (op) => `<select class="mv-opctrl mv-select" data-gt-level-select="${esc(op.levelId)}" title="选择降级目标（M 项目记忆 / A 原始归档）"><option value="">降级…</option>${(op.levels || []).map((lv) => `<option value="${lv}">${lv === 4 ? "M 项目记忆（明细）" : lv === 5 ? "A 原始归档（摘要）" : "A 原始归档（索引）"}</option>`).join("")}</select>`;
  const rowsHtml = rows.map((row) => {
    const v = views.get(row.rk);
    const ops = opsOf(row);
    const opsHtml = ops.map((op) => (op.control === "level" ? levelSelectHtml(op) : opButtonHtml(op))).join("");
    const titleDup = v.titleLine && v.content && (v.content === v.titleLine || v.content.indexOf(v.titleLine) === 0);
    const titleHtml = v.titleLine && !titleDup ? `<div class="mv-title-hint" title="${esc(v.titleLine)}">${esc(clip(v.titleLine, 70))}</div>` : "";
    const contentText = v.content || "";
    const metaBits = [`<span class="mv-id-inline" title="${esc(v.id)}">${esc(v.id)}</span>`, `<span>${esc(v.source || "—")}</span>`];
    if (v.conflict) metaBits.push(`<span>${esc(v.conflict.label)}</span>`);
    const contentHtml = `${titleHtml}<div class="mv-content${contentText ? "" : " mv-content-empty"}" title="${esc(clip(contentText, 800))}"><div class="mv-clamp">${esc(clip(contentText, 300)) || "（无内容）"}</div></div><div class="mv-meta">${metaBits.join('<span class="mv-dot">·</span>')}</div>${v.lowValue ? `<div class="mv-low-note" title="${esc(v.lowValueReason || "")}">⚠ ${esc(v.lowValueReason || "低价值内容，不可升为 R0 全局铁律")}</div>` : ""}`;
    const open = expandedOf(row.rk);
    const main = `<tr class="mv-row${selected.has(row.rk) ? " is-sel" : ""}" data-mv-row="${esc(row.rk)}" data-mv-cat="${esc(row.cat)}">
      <td class="mv-td-chk"><label class="mv-chk-hit"><input type="checkbox" class="mv-chk" data-mv-check="${esc(row.rk)}" ${selected.has(row.rk) ? "checked" : ""} aria-label="选择 ${esc(v.id)}" /></label></td>
      <td class="mv-td-exp"><button class="mv-expbtn" type="button" data-mv-toggle="${esc(row.rk)}" aria-expanded="${open ? "true" : "false"}" aria-label="展开详情" title="展开 / 收起详情">${open ? "▾" : "▸"}</button></td>
      <td class="mv-td-cat">${catPill(v.cat)}</td>
      <td class="mv-td-prio"><span class="mv-prio">${esc(v.prioText)}</span></td>
      <td class="mv-td-content">${contentHtml}</td>
      <td class="mv-td-st">${v.statusHtml}</td>
      <td class="mv-td-ops"><div class="mv-acts">${opsHtml}</div></td>
    </tr>`;
    const detail = `<tr class="mv-detail-row" data-mv-detail="${esc(row.rk)}" style="display:${open ? "table-row" : "none"}"><td colspan="7" class="mv-detail">${detailHtmlOf(row)}</td></tr>`;
    return main + detail;
  }).join("");

  const budget = pc ? `R0 全局铁律预算 ${pc.count} 条 · ${pc.p0Tokens}/${pc.p0Budget} tokens${pc.p0Over ? "（已超预算）" : ""}` : "";
  const total = rows.length;
  const headHtml = `<div class="mv-head">
      <div class="mv-head-main mv-summary">
        <button class="mv-tbtn" type="button" data-mv-all="expand">全部展开</button>
        <button class="mv-tbtn" type="button" data-mv-all="collapse">全部折叠</button>
        <span class="mv-count">共 ${total} 条</span>
        <span class="mv-count">全局 ${items.length}</span>
        <span class="mv-count">候选 ${cands.length}</span>
        <span class="mv-count">隔离 ${quars.length}</span>
        <span class="mv-count">冲突 ${conflicts.length}</span>
        <span class="mv-count">已选 <b data-mv-selcount>0</b></span>
      </div>
      ${pc ? `<div class="mv-budget${pc.p0Over ? " over" : ""}">${esc(budget)}</div>` : ""}
    </div>
    <div class="mv-bulk" data-mv-bulk style="display:none">
      <span class="mv-bulk-label">批量操作</span>
      <span class="mv-bulk-btns" data-mv-bulk-btns></span>
      <button class="mv-linkbtn" type="button" data-mv-clear-sel>取消选择</button>
    </div>
    <div class="mv-scroll">
      <table class="mv-table mv-grid">
        <colgroup>
          <col class="mv-c-chk" /><col class="mv-c-exp" /><col class="mv-c-cat" /><col class="mv-c-prio" /><col class="mv-c-content" /><col class="mv-c-st" /><col class="mv-c-ops" />
        </colgroup>
        <thead><tr>
          <th class="mv-th-chk"><label class="mv-chk-hit"><input type="checkbox" class="mv-chk" data-mv-check-all aria-label="全选" title="全选 / 取消全选" /></label></th>
          <th class="mv-th-exp" title="展开详情">展</th>
          <th class="mv-th-cat">类别</th>
          <th class="mv-th-prio">分层</th>
          <th class="mv-th-content">内容 / 标题 / ID</th>
          <th class="mv-th-st">状态</th>
          <th class="mv-th-ops">操作</th>
        </tr></thead>
        <tbody>${rowsHtml || '<tr><td colspan="7" style="padding:18px;text-align:center;color:#6e6e73">没有全局条目、候选或待裁决冲突</td></tr>'}</tbody>
      </table>
    </div>${capNotice ? `<div class="mv-cap-note">上次为全部展开（${total} 行超过 30），本次已自动折叠；点击「全部展开」可显式展开。</div>` : ""}`;
  modal("R0/R1 铁律清单与候选", headHtml, { wide: true, xwide: true });

  const scrollEl = document.querySelector(".mv-scroll");
  if (scrollEl && carry && Number(carry.scrollTop) > 0) scrollEl.scrollTop = Number(carry.scrollTop);
  mvBindStorage();

  const findDetail = (rk) => Array.from(document.querySelectorAll("tr[data-mv-detail]")).find((tr) => tr.dataset.mvDetail === rk);
  const applyExpand = () => {
    document.querySelectorAll("tr[data-mv-detail]").forEach((tr) => {
      const open = expandedOf(tr.dataset.mvDetail);
      tr.style.display = open ? "table-row" : "none";
    });
    document.querySelectorAll("[data-mv-toggle]").forEach((b) => {
      const open = expandedOf(b.dataset.mvToggle);
      b.textContent = open ? "▾" : "▸";
      b.setAttribute("aria-expanded", open ? "true" : "false");
    });
  };
  MV_ACTIVE = { ui, rows, applyExpand };
  document.querySelectorAll("[data-mv-toggle]").forEach((btn) => {
    btn.onclick = () => {
      const rk = btn.dataset.mvToggle;
      const cur = expandedOf(rk);
      if (ui.mode === "all") {
        ui.mode = "custom"; ui.open = {};
        for (const r of rows) if (r.rk !== rk) ui.open[r.rk] = true;
      } else if (ui.mode === "none") {
        ui.mode = "custom"; ui.open = {};
        if (!cur) ui.open[rk] = true;
      } else {
        if (cur) delete ui.open[rk]; else ui.open[rk] = true;
      }
      mvSaveUi(ui);
      applyExpand();
    };
  });
  document.querySelectorAll("[data-mv-all]").forEach((btn) => {
    btn.onclick = () => {
      const expand = btn.dataset.mvAll === "expand";
      ui.mode = expand ? "all" : "none"; ui.open = {};
      mvSaveUi(ui);
      applyExpand();
    };
  });
  let lastScrollTop = 0;
  const askInView = async (...args) => {
    const sc = document.querySelector(".mv-scroll");
    const keepScroll = sc ? sc.scrollTop : 0;
    lastScrollTop = keepScroll;
    const okay = await warnConfirm(...args);
    if (!okay) setTimeout(() => runMergedP0View({ selected: new Set(selected), scrollTop: keepScroll }), 40);
    return okay;
  };
  const reload = async (opts = {}) => {
    const sc = document.querySelector(".mv-scroll");
    const scrollTop = sc ? sc.scrollTop : 0;
    try { await loadStats(); await refreshP0Badge(); } catch {}
    const nextSel = opts.clearSel === true ? new Set() : new Set(selected);
    setTimeout(() => runMergedP0View({ selected: nextSel, scrollTop }), 150);
  };

  // ── 勾选与批量操作 ──
  const bulkBar = document.querySelector("[data-mv-bulk]");
  const bulkBtns = document.querySelector("[data-mv-bulk-btns]");
  const selCountEl = document.querySelector("[data-mv-selcount]");
  const checkAll = document.querySelector("[data-mv-check-all]");
  const rowByRk = new Map(rows.map((r) => [r.rk, r]));
  const pickedRows = () => rows.filter((r) => selected.has(r.rk));
  const bulkBtnHtml = (act, label, kind) => `<button class="mv-opbtn${kind === "primary" ? " primary" : ""}${kind === "danger" ? " danger" : ""}" type="button" data-mv-bulk-act="${esc(act)}">${esc(label)}</button>`;
  const renderBulk = () => {
    const picked = pickedRows();
    const defs = [];
    const addDef = (group, act, label, kind) => defs.push({ group, act, label, kind });
    const g = picked.filter((r) => r.kind === "global");
    const cp = picked.filter((r) => r.kind === "cand");
    const ip = picked.filter((r) => r.kind === "iso");
    const xp = picked.filter((r) => r.kind === "conflict");
    const gElig = g.filter((r) => !views.get(r.rk).lowValue && statusOfGlobal(r.item).label === "待处理");
    const cElig = cp.filter((r) => !views.get(r.rk).lowValue && String(r.item.text || r.item.excerpt || "").trim());
    const iElig = ip.filter((r) => !views.get(r.rk).lowValue);
    if (gElig.length) addDef("全局", "bulk-promote", "设为 R0/R1 铁律", "primary");
    if (g.some((r) => Number(r.item.priority) !== 6)) addDef("全局", "bulk-demote", "降为 A 原始归档（索引）", "");
    if (g.some((r) => r.item.disabled !== true)) addDef("全局", "bulk-ignore", "忽略", "");
    if (g.some((r) => r.item.disabled === true)) addDef("全局", "bulk-restore", "恢复启用", "");
    if (g.length) addDef("全局", "bulk-delete", "删除", "danger");
    if (cElig.length) addDef("候选", "bulk-confirm", "确认晋升", "primary");
    if (cp.length) { addDef("候选", "bulk-reject", "否决", "danger"); addDef("候选", "bulk-defer", "暂缓 7 天", ""); }
    if (ip.length) addDef("隔离", "bulk-q-restore", "恢复候选", "");
    if (iElig.length) addDef("隔离", "bulk-q-promote", "直接晋升", "danger");
    if (xp.length) addDef("冲突", "bulk-conflict-defer", "暂缓", "");
    if (selCountEl) selCountEl.textContent = String(picked.length);
    if (bulkBar) bulkBar.style.display = picked.length ? "flex" : "none";
    if (bulkBtns) {
      let html = "";
      let lastGroup = "";
      for (const d of defs) {
        if (d.group !== lastGroup) { html += `<span class="mv-bulk-grp">${esc(d.group)}</span>`; lastGroup = d.group; }
        html += bulkBtnHtml(d.act, d.label, d.kind);
      }
      bulkBtns.innerHTML = html;
    }
    if (checkAll) {
      checkAll.checked = rows.length > 0 && picked.length === rows.length;
      checkAll.indeterminate = picked.length > 0 && picked.length < rows.length;
    }
  };
  document.querySelectorAll("[data-mv-check]").forEach((cb) => {
    cb.onchange = () => {
      const rk = cb.dataset.mvCheck;
      if (cb.checked) selected.add(rk); else selected.delete(rk);
      const tr = cb.closest("tr");
      if (tr) tr.classList.toggle("is-sel", cb.checked);
      renderBulk();
    };
  });
  if (checkAll) {
    checkAll.onchange = () => {
      selected.clear();
      document.querySelectorAll("[data-mv-check]").forEach((cb) => {
        cb.checked = checkAll.checked;
        if (checkAll.checked) selected.add(cb.dataset.mvCheck);
        const tr = cb.closest("tr");
        if (tr) tr.classList.toggle("is-sel", checkAll.checked);
      });
      renderBulk();
    };
  }
  const clearSel = document.querySelector("[data-mv-clear-sel]");
  if (clearSel) clearSel.onclick = () => {
    selected.clear();
    document.querySelectorAll("[data-mv-check]").forEach((cb) => { cb.checked = false; const tr = cb.closest("tr"); if (tr) tr.classList.remove("is-sel"); });
    renderBulk();
  };
  renderBulk();
  if (bulkBtns) bulkBtns.onclick = async (ev) => {
    const b = ev.target.closest("[data-mv-bulk-act]");
    if (!b) return;
    const act = b.dataset.mvBulkAct || "";
    const picked = pickedRows();
    const g = picked.filter((r) => r.kind === "global");
    const cp = picked.filter((r) => r.kind === "cand");
    const ip = picked.filter((r) => r.kind === "iso");
    const xp = picked.filter((r) => r.kind === "conflict");
    const lowG = g.filter((r) => views.get(r.rk).lowValue);
    const lowC = cp.filter((r) => views.get(r.rk).lowValue || !String(r.item.text || r.item.excerpt || "").trim());
    const lowI = ip.filter((r) => views.get(r.rk).lowValue);
    const errText = (e) => String((e && e.message) || e || "未知错误");
    const failKeep = (msg) => {
      toast(msg, true);
      if (!document.querySelector(".alm-modal .mv-grid")) setTimeout(() => runMergedP0View({ selected: new Set(selected), scrollTop: lastScrollTop }), 50);
    };
    const loopPatch = async (list, patchBody, okMsg) => {
      let okN = 0, failN = 0;
      for (const r of list) { try { await api("/api/memories/" + encodeURIComponent(String(r.item.id)), { method: "PATCH", body: JSON.stringify(patchBody) }); okN++; } catch { failN++; } }
      if (okN > 0) { toast(failN ? `${okMsg} ${okN} 条，失败 ${failN} 条` : `${okMsg} ${okN} 条`, failN > 0); reload({ clearSel: true }); }
      else failKeep(`${okMsg}失败：0/${list.length} 条`);
    };
    if (act === "bulk-promote") {
      const elig = g.filter((r) => !views.get(r.rk).lowValue && statusOfGlobal(r.item).label === "待处理");
      if (!elig.length) return failKeep("所选全局条目无可设为 R0/R1 铁律的条目（已是 R0 全局铁律、已忽略或低价值）");
      const ids = elig.map((r) => String(r.item.id));
      const excludeNote = lowG.length ? `已自动排除 ${lowG.length} 条低价值条目（不可升 R0 全局铁律）。` : "";
      const curTok = pc ? Number(pc.p0Tokens || 0) : 0;
      const budgetTok = pc ? Number(pc.p0Budget || 2400) : 2400;
      const addTok = elig.reduce((s, r) => s + (Number(r.item.planTokens) || 0), 0);
      const over = curTok + addTok > budgetTok;
      const budgetNote = pc ? `当前 R0 全局铁律 ${Number(pc.count || 0)} 条 · ${curTok}/${budgetTok} tokens；本次新增 ${ids.length} 条预计 +${Math.round(addTok)} → 约 ${Math.round(curTok + addTok)}/${budgetTok}${over ? "（预计超出预算：仍可写入但将标红 p0Over 告警，不静默截断）" : ""}。` : "";
      const ok = await askInView(over ? "批量设为 R0/R1 铁律（预计超出预算）" : "批量设为 R0/R1 铁律", `将把所选 ${ids.length} 条全局条目设为 R0 全局铁律（每轮 system 注入本机所有会话）。${excludeNote}${budgetNote}确认？`, over ? `仍设为 R0/R1 铁律（${ids.length} 条）` : `设为 R0/R1 铁律（${ids.length} 条）`);
      if (!ok) return;
      try {
        const res = await api("/api/memory/priority", { method: "POST", body: JSON.stringify({ ids, level: 0, confirm: true }) });
        toast(`已设为 R0/R1 铁律：${Number((res && res.changed) || 0)}/${ids.length} 条`);
        reload({ clearSel: true });
      } catch (e) { failKeep("批量设为 R0/R1 铁律失败（整批不写，已保留勾选）：" + errText(e)); }
      return;
    }
    if (act === "bulk-demote") {
      const ids = g.filter((r) => Number(r.item.priority) !== 6).map((r) => String(r.item.id));
      if (!ids.length) return failKeep("所选全局条目已是 A 原始归档（索引）");
      const ok = await askInView("批量降级全局条目为 A 原始归档（索引）", `将把所选 ${ids.length} 条全局条目降级为 A 原始归档·索引（不再自动注入；原本是 R0 全局铁律或旧铁律的将不再每轮 system 注入）。确认？`, `降为 A 原始归档（${ids.length} 条）`);
      if (!ok) return;
      try {
        const res = await api("/api/memory/priority", { method: "POST", body: JSON.stringify({ ids, level: 6, allowGlobalNonP0: true }) });
        toast(`已降级为 A 原始归档（索引）：${Number((res && res.changed) || 0)}/${ids.length} 条`);
        reload({ clearSel: true });
      } catch (e) { failKeep("批量降级失败（整批不写，已保留勾选）：" + errText(e)); }
      return;
    }
    if (act === "bulk-ignore") {
      const list = g.filter((r) => r.item.disabled !== true);
      if (!list.length) return failKeep("所选全局条目均已是忽略（停用）状态");
      const ok = await askInView("批量忽略（停用）全局条目", `将停用所选 ${list.length} 条全局记忆：不删除、不迁移，停用后不再注入/召回；可随时在清单中恢复启用。确认？`, `忽略（${list.length} 条）`, "⚠ 无法通过「撤销」回退；停用不删除、不迁移，可在清单中「恢复启用」");
      if (!ok) return;
      return loopPatch(list, { disabled: true }, "已忽略");
    }
    if (act === "bulk-restore") {
      const list = g.filter((r) => r.item.disabled === true);
      if (!list.length) return failKeep("所选全局条目没有处于忽略（停用）状态的");
      const ok = await askInView("批量恢复启用全局条目", `将恢复启用所选 ${list.length} 条已忽略（停用）的全局记忆：恢复后按原优先级注入/召回。确认？`, `恢复启用（${list.length} 条）`);
      if (!ok) return;
      return loopPatch(list, { disabled: false }, "已恢复启用");
    }
    if (act === "bulk-delete") {
      const ids = g.map((r) => String(r.item.id));
      if (!ids.length) return;
      const p0Ids = g.filter((r) => Number(r.item.priority) === 0).map((r) => String(r.item.id));
      const idsText = ids.slice(0, 20).join("、") + (ids.length > 20 ? ` … 共 ${ids.length} 条` : "");
      const ok = await askInView("批量删除全局条目", `将删除所选 ${ids.length} 条全局记忆：${idsText}。删除前会自动生成一份可恢复的部分备份。确认删除？`, `删除 ${ids.length} 条`);
      if (!ok) return;
      if (p0Ids.length > 0 || ids.length > 5) {
        const need = `删除 ${ids.length} 条`;
        const answer = window.prompt(`所选含 R0 全局铁律 ${p0Ids.length} 条 / 共 ${ids.length} 条（含 R0 或超过 5 条需二次确认）。请输入「${need}」确认：`);
        if (answer !== need) return failKeep("已取消批量删除（确认文本不匹配）");
      }
      try {
        const res = await api("/api/memories/delete", { method: "POST", body: JSON.stringify({ ids }) });
        if ((state.items || []).some((x) => ids.includes(String(x.id)))) { try { await loadRows(); } catch {} }
        toast("已删除 " + Number((res && res.removed) || 0) + " 条（已生成部分备份）");
        reload({ clearSel: true });
      } catch (e) { failKeep("批量删除失败：" + errText(e)); }
      return;
    }
    if (act === "bulk-confirm") {
      const elig = cp.filter((r) => !views.get(r.rk).lowValue && String(r.item.text || r.item.excerpt || "").trim());
      if (!elig.length) return failKeep("所选候选均为低价值内容或无正文，不可晋升 R0 全局铁律");
      const ids = elig.map((r) => String(r.item.id));
      const excludeNote = lowC.length ? `已自动排除 ${lowC.length} 条低价值/无正文候选（不可升 R0 全局铁律）。` : "";
      const hasConflict = elig.some((r) => r.item.relation === "conflict" || r.item.action === "conflict");
      const ok = await askInView(hasConflict ? "批量确认候选（含替换现有 R0 全局铁律）" : "批量确认晋升 R0 候选", `将确认所选 ${ids.length} 条候选：普通候选新建 R0 全局铁律（原 G 治理候选降为 G 治理留痕）；重复候选并入现有 R0 全局铁律；冲突候选替换现有 R0 全局铁律（原 R0 降为 G 治理留痕，保护条需显式替换）。${excludeNote}继续？`, `确认 ${ids.length} 条`);
      if (!ok) return;
      try {
        const res = await api("/api/p0/candidates/confirm", { method: "POST", body: JSON.stringify({ ids, confirm: true, replace: hasConflict }) });
        const rs = (res && res.results) || [];
        const okN = rs.filter((x) => x && x.ok).length;
        const bad = rs.find((x) => x && !x.ok);
        if (okN > 0) {
          toast(bad ? `已处理 ${okN}/${rs.length} 条；失败：${bad.error || "未知"}${bad.detail ? "（" + bad.detail + "）" : ""}` : `已处理 ${okN} 条候选`, !!bad);
          reload({ clearSel: true });
        } else failKeep("批量确认失败：0/" + ids.length + " 条" + (bad ? "（" + (bad.error || "未知") + (bad.detail ? "：" + bad.detail : "") + "）" : ""));
      } catch (e) { failKeep("批量确认失败或部分失败：" + errText(e)); }
      return;
    }
    if (act === "bulk-reject") {
      const ids = cp.map((r) => String(r.item.id));
      if (!ids.length) return;
      const ok = await askInView("批量否决 R0 候选", `将否决所选 ${ids.length} 条候选（不再提示；可用 CLI --undo-reject 撤销）。确认？`, `否决（${ids.length} 条）`);
      if (!ok) return;
      try { await api("/api/p0/candidates/reject", { method: "POST", body: JSON.stringify({ ids }) }); toast(`已否决 ${ids.length} 条候选`); reload({ clearSel: true }); } catch (e) { failKeep("批量否决失败：" + errText(e)); }
      return;
    }
    if (act === "bulk-defer") {
      const ids = cp.map((r) => String(r.item.id));
      if (!ids.length) return;
      const ok = await askInView("批量暂缓 R0 候选 7 天", `将把所选 ${ids.length} 条候选暂缓 7 天（期间不再提示）。确认？`, `暂缓 7 天（${ids.length} 条）`);
      if (!ok) return;
      try { await api("/api/p0/candidates/defer", { method: "POST", body: JSON.stringify({ ids, days: 7 }) }); toast(`已暂缓 ${ids.length} 条候选 7 天`); reload({ clearSel: true }); } catch (e) { failKeep("批量暂缓失败：" + errText(e)); }
      return;
    }
    if (act === "bulk-q-restore") {
      const ids = ip.map((r) => String(r.item.id));
      if (!ids.length) return;
      const ok = await askInView("批量恢复隔离候选", `将把所选 ${ids.length} 条隔离候选移入待确认候选（仍需手动确认/否决/暂缓，不会自动写入 R0 全局铁律）。确认恢复？`, `恢复候选（${ids.length} 条）`);
      if (!ok) return;
      try { await api("/api/p0/candidates/quarantine/restore", { method: "POST", body: JSON.stringify({ ids }) }); toast(`已恢复 ${ids.length} 条隔离候选`); reload({ clearSel: true }); } catch (e) { failKeep("批量恢复隔离候选失败：" + errText(e)); }
      return;
    }
    if (act === "bulk-q-promote") {
      const elig = ip.filter((r) => !views.get(r.rk).lowValue);
      if (!elig.length) return failKeep("所选隔离候选均为低价值内容，不可直接晋升 R0 全局铁律");
      const ids = elig.map((r) => String(r.item.id));
      const excludeNote = lowI.length ? `已自动排除 ${lowI.length} 条低价值条目（不可升 R0 全局铁律）。` : "";
      const ok = await askInView("批量直接晋升隔离候选为 R0 全局铁律", `所选 ${ids.length} 条隔离候选命中测试/合成污染特征；直接晋升将按显式确认写入 R0 全局铁律（每轮注入本机所有会话）并记审计。${excludeNote}确认？`, `直接晋升 ${ids.length} 条`);
      if (!ok) return;
      try {
        const res = await api("/api/p0/candidates/quarantine/promote", { method: "POST", body: JSON.stringify({ ids, confirm: true }) });
        const rs = (res && res.results) || [];
        const okN = rs.filter((x) => x && x.ok).length;
        if (okN > 0) { toast(`已直接晋升 ${okN} 条隔离候选为 R0 全局铁律`); reload({ clearSel: true }); }
        else failKeep("批量直接晋升失败：0/" + ids.length + " 条");
      } catch (e) { failKeep("批量直接晋升失败：" + errText(e)); }
      return;
    }
    if (act === "bulk-conflict-defer") {
      if (!xp.length) return;
      const ok = await askInView("批量暂缓待裁决冲突", `将对所选 ${xp.length} 个待裁决冲突执行「暂缓」（不裁决方向；保留 A/保留 B/合并/否决 B 仅单条逐条可用）。确认？`, `暂缓（${xp.length} 个）`);
      if (!ok) return;
      let okN = 0, failN = 0;
      for (const r of xp) { try { await api("/api/p0/conflicts/resolve", { method: "POST", body: JSON.stringify({ a: r.item.a, b: r.item.b, mode: "defer" }) }); okN++; } catch { failN++; } }
      if (okN > 0) { toast(failN ? `已暂缓 ${okN} 个冲突，失败 ${failN} 个` : `已暂缓 ${okN} 个冲突`, failN > 0); reload({ clearSel: true }); }
      else failKeep("批量暂缓失败：0/" + xp.length + " 个");
      return;
    }
  };

  document.querySelectorAll("[data-gt-promote]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.gtPromote;
      const est = Number(btn.dataset.gtTokens || 0);
      const curTok = pc ? Number(pc.p0Tokens || 0) : 0;
      const budgetTok = pc ? Number(pc.p0Budget || 2400) : 2400;
      const afterTok = curTok + (Number.isFinite(est) ? est : 0);
      const over = afterTok > budgetTok;
      const remain = Math.max(0, Math.floor((budgetTok - afterTok) / Math.max(1, est || 110)));
      const msg = "设为 R0/R1 铁律后：全局记录在每个会话每轮 system 注入，项目记录在项目内生效。" + (pc ? "当前 R0 全局铁律预算 " + pc.count + " 条 · " + curTok + "/" + budgetTok + " tokens；" : "") + "本条预计 +" + (Number.isFinite(est) ? est : 0) + " → 约 " + afterTok + "/" + budgetTok + " tokens" + (over ? "（超出预算！仍可写入，但 p0-check/自检将标红 p0Over=true，建议先降级/删除其它 R0 全局铁律）" : "（约还可再升 " + remain + " 条同类）") + "。确认设为 R0/R1 铁律？";
      if (!(await askInView("设为 R0/R1 铁律", msg, "设为 R0/R1 铁律"))) return;
      try {
        await api("/api/memory/priority", { method: "POST", body: JSON.stringify({ id, level: 0, confirm: true }) });
        toast("已设为 R0/R1 铁律");
        reload();
      } catch (err) { toast("设为 R0/R1 铁律失败: " + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-gt-level-select]").forEach((sel) => {
    sel.onchange = async () => {
      const id = sel.dataset.gtLevelSelect;
      const level = Number(sel.value);
      sel.value = "";
      if (![4, 5, 6].includes(level)) return;
      const item = items.find((v) => String(v.id) === id) || {};
      const lvTxt = level === 4 ? "M 项目记忆（明细；每轮有资格按需召回，不跨项目自动注入）" : level === 5 ? "A 原始归档·摘要+证据（不自动注入）" : "A 原始归档·索引（不自动注入）";
      const oldIron = item.status === "legacyIron" || item.iron === true;
      const msg = "将把全局条目 " + id + " 降级为 " + lvTxt + "。" + (oldIron && level >= 5 ? "旧铁律降为 A 原始归档后将不再每轮 system 注入。" : "") + "确认降级？";
      if (!(await askInView("降级全局条目", msg, "降级"))) return;
      try {
        const res = await api("/api/memory/priority", { method: "POST", body: JSON.stringify({ id, level, allowGlobalNonP0: true }) });
        if (!res || res.ok === false) throw new Error((res && res.error) || "降级失败");
        toast("已降级为 P" + level);
        reload();
      } catch (err) { toast("降级失败：" + ((err && err.message) || err), true); reload(); }
    };
  });
  document.querySelectorAll("[data-gt-ignore]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.gtIgnore;
      if (!(await askInView("忽略（停用）全局条目", "将停用该记忆：不删除、不迁移，停用后不再注入/召回；可随时在清单中恢复启用。确认忽略？", "忽略", "⚠ 无法通过「撤销」回退；停用不删除、不迁移，可在清单中「恢复启用」"))) return;
      try {
        const res = await api("/api/memories/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify({ disabled: true }) });
        if (!res || res.ok === false) throw new Error((res && res.error) || "忽略失败");
        toast("已忽略（停用），可恢复启用");
        reload();
      } catch (err) { toast("忽略失败：" + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-gt-restore]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.gtRestore;
      if (!(await askInView("恢复启用全局条目", "将恢复启用该记忆：恢复后按原分层注入/召回。确认恢复启用？", "恢复启用"))) return;
      try {
        const res = await api("/api/memories/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify({ disabled: false }) });
        if (!res || res.ok === false) throw new Error((res && res.error) || "恢复失败");
        toast("已恢复启用");
        reload();
      } catch (err) { toast("恢复失败：" + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-gt-delete]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.gtDelete;
      if (!(await askInView("删除记忆", "将删除这条全局记忆，并在删除前生成一份可恢复的部分备份。确认删除？", "删除记忆"))) return;
      try {
        const res = await api("/api/memories/delete", { method: "POST", body: JSON.stringify({ ids: [id] }) });
        if (!res || res.ok === false) throw new Error((res && res.error) || "删除失败");
        toast("已删除（已生成部分备份）");
        if ((state.items || []).some((x) => x.id === id)) await loadRows();
        reload();
      } catch (err) { toast("删除失败：" + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-p0]").forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.p0;
      const id = btn.dataset.id;
      const rel = btn.dataset.rel || "";
      const action = btn.dataset.action || "";
      if (act === "confirm" && (rel === "conflict" || action === "conflict")) {
        const ok = await askInView("替换现有 R0 全局铁律", "确认后将把匹配的现有 R0 全局铁律降为 G 治理与蒸馏留痕，候选成为新 R0 全局铁律。保护条会被拒绝，需再次显式确认。继续？", "替换");
        if (!ok) return;
      }
      const path = act === "confirm" ? "/api/p0/candidates/confirm" : act === "reject" ? "/api/p0/candidates/reject" : act === "coexist" ? "/api/p0/candidates/coexist" : act === "reisolate" ? "/api/p0/candidates/quarantine/reisolate" : "/api/p0/candidates/defer";
      const body = act === "defer" ? { ids: [id], days: 7 } : act === "coexist" ? { id } : act === "reisolate" ? { ids: [id] } : { ids: [id], ...(act === "confirm" ? { confirm: true } : {}), replace: act === "confirm" && (rel === "conflict" || action === "conflict") };
      try {
        const res = await api(path, { method: "POST", body: JSON.stringify(body) });
        toast(res.ok ? "已处理：" + act : "处理失败", !res.ok);
        reload();
      } catch (err) { toast("处理失败: " + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-pq-restore]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.pqRestore;
      if (!(await askInView("恢复隔离候选", "将把隔离候选移入待确认候选行（仍在同一张表里按类别显示，仍需手动确认/否决/暂缓，不会自动写入 R0 全局铁律）。确认恢复？", "恢复候选"))) return;
      try {
        const res = await api("/api/p0/candidates/quarantine/restore", { method: "POST", body: JSON.stringify({ ids: [id] }) });
        if (!res || res.ok === false) throw new Error((res && res.error) || "恢复失败");
        toast("已恢复候选，类别变为待确认候选");
        reload();
      } catch (err) { toast("恢复失败：" + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-pq-promote]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.pqPromote;
      const q = quars.find((x) => String(x.id) === String(id)) || {};
      const snippet = String(q.text || "").slice(0, 260);
      const msg = "该候选命中测试/合成污染特征：" + String(q.reason || "污染") + "。\n直接晋升将按你的显式确认写入 R0 全局铁律（每轮注入本机所有会话），日后可在全局清单降级/忽略/删除。\nID：" + id + (snippet ? "\n内容摘要：" + snippet : "") + "\n确认直接晋升为 R0 全局铁律？";
      if (!(await askInView("直接晋升隔离候选为 R0 全局铁律", msg, "直接晋升 R0 全局铁律"))) return;
      try {
        const res = await api("/api/p0/candidates/quarantine/promote", { method: "POST", body: JSON.stringify({ ids: [id], confirm: true }) });
        if (!res || res.ok === false) throw new Error((res && res.error) || ((res.results || []).find((x) => !x.ok) || {}).error || "晋升失败");
        toast("已直接晋升为 R0 全局铁律");
        reload();
      } catch (err) { toast("直接晋升失败：" + ((err && err.message) || err), true); }
    };
  });
  document.querySelectorAll("[data-conf]").forEach((btn) => {
    btn.onclick = async () => {
      const mode = btn.dataset.conf;
      const a = btn.dataset.a;
      const b = btn.dataset.b;
      try {
        const res = await api("/api/p0/conflicts/resolve", { method: "POST", body: JSON.stringify({ a, b, mode }) });
        toast(res.ok ? "已裁决：" + mode : "裁决失败", !res.ok);
        reload();
      } catch (err) { toast("裁决失败: " + ((err && err.message) || err), true); }
    };
  });
}

async function bulkAction() {
  const ids = [...state.selected];
  if (!ids.length) return toast("先勾选记忆", true);
  const act = (document.querySelector("#bulkAct") || {}).value || "";
  if (!act) return toast("先选择批量操作", true);
  if (act === "merge") {
    if (ids.length < 2) return toast("至少勾选 2 条记忆", true);
    // P0 修复：先只读预览（dryRun），展示合并后标题/正文/属性/refs/将删除旧记录，确认后才执行合并并删除。
    modal("合并蒸馏预览", `<p>正在生成合并蒸馏预览…</p>`, { wide: true });
    let pv = null;
    try {
      pv = await api("/api/memories/merge", { method: "POST", body: JSON.stringify({ ids, dryRun: true }) });
    } catch (err) {
      modal("合并蒸馏预览", `<p>预览生成失败：${esc(String((err && err.message) || err))}</p><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">关闭</button></div>`, { wide: true });
      return;
    }
    const rec = (pv && pv.record) || {};
    const prioText = (n, sc) => layerLabelByPrio(n, sc);
    const kindText = (k) => ({ fact: "事实", note: "笔记", user: "用户", tool: "工具" }[k] || String(k || "笔记"));
    const scopeText = (s) => ({ global: "全局", project: "项目", session: "会话" }[s] || String(s || "项目"));
    const tagText = Array.isArray(rec.tags) && rec.tags.length ? rec.tags.map(esc).join("、") : "无";
    const sources = Array.isArray(pv && pv.sources) ? pv.sources : [];
    const sourceRows = sources.length
      ? sources.map((x) => `<li><b>${esc(x.title || x.id || "")}</b> <span class="mono">${esc(x.id || "")}</span> · ${esc(prioText(x.priority, x.scope))} · ${esc(kindText(x.kind))} · ${esc(scopeText(x.scope))}</li>`).join("")
      : `<li>${esc((pv && pv.remove || ids).join("、"))}</li>`;
    modal(
      "合并蒸馏预览",
      `<p>已选 ${ids.length} 条 → 将自动合并蒸馏为 <b>1 条新记忆</b>，旧记录全部删除。以下为合并后预览（只读）：</p>
       <div class="alm-item" style="background:#f8fafc"><b>合并后标题：</b>${esc(rec.title || "")}</div>
       <div class="alm-item" style="background:#f8fafc"><b>合并后正文（去重合并）</b><div id="mgPreviewText" style="white-space:pre-wrap;max-height:220px;overflow:auto;margin-top:6px">${esc(rec.text || "")}</div></div>
       <div class="alm-item" style="background:#f8fafc"><b>保留属性：</b>分层 ${esc(prioText(rec.priority))} · 类型 ${esc(kindText(rec.kind))} · 标签 ${tagText} · 作用域 ${esc(scopeText(rec.scope))}<br><b>refs 指回旧记录：</b><span class="mono">${esc((rec.refs || []).join(", "))}</span></div>
       <div class="alm-item" style="background:#fff7ed"><b>将删除的旧记录（${sources.length || ids.length} 条）</b><ul style="margin:6px 0 0 18px">${sourceRows}</ul></div>
       <div class="alm-item" style="background:#f8fafc"><b>自动规则</b><br>取最完整标题 · 正文去重合并 · 保留最高分层/类型/标签 · 新记录 refs 指回旧记录</div>
       <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mgGo">确认合并并删除旧记录</button></div>`,
      { wide: true },
    );
    $("#mgGo").onclick = async () => {
      const r = await api("/api/memories/merge", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      closeModal();
      toast(`已自动合并 ${r.removed || 0} 条 → ${r.id || "新记忆"}`);
      state.selected.clear();
      syncSelected();
      loadStats();
      loadRows();
    };
    return;
  }
  if (act === "delete" && !(await warnConfirm("批量删除记忆", `将删除选中的 ${ids.length} 条记忆；服务端会先生成一份部分备份，然后事务内批量删除。`, `删除 ${ids.length} 条`))) return;
  if (act === "move") {
    const r = await api("/api/projects");
    const opts = (r.items || []).map((x) => `<option value="${esc(x.id)}">${esc(x.projectName || x.label || x.id)}（${x.count}）</option>`).join("");
    modal("批量移动到项目", `<p>已选 ${ids.length} 条</p><select id="bulkTarget">${opts}</select><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="bulkGo">移动</button></div>`);
    $("#bulkGo").onclick = async () => {
      const to = $("#bulkTarget").value;
      if (!to) return;
      for (const id of ids) await api("/api/memories/" + encodeURIComponent(id) + "/move", { method: "POST", body: JSON.stringify({ to }) });
      closeModal();
      toast("已移动 " + ids.length + " 条");
      state.selected.clear();
      loadStats();
      loadRows();
    };
    return;
  }
  if (act === "p0" || act === "p4") {
    const level = act === "p0" ? 0 : 4;
    if (level === 0 && !(await warnConfirm("批量设为 R0/R1 铁律", `选中的 ${ids.length} 条将按 R0/R1 铁律生效（R0 全局每轮注入，R1 项目内生效）。确认？`, "设为铁律"))) return;
    const body = { ids, level, ...(level === 0 || level === 1 ? { confirm: true } : {}) };
    if (level !== 0) {
      const touchesGlobal = ids.some((id) => {
        const it = (state.items || []).find((x) => x.id === id);
        return !it || it.scope === "global";
      });
      if (touchesGlobal) {
        if (!(await warnConfirm("全局只留 R0 全局铁律", "选中项包含（或可能包含）全局记录；把全局记录降为 M 项目记忆（明细）需你显式确认（全局非 R0 不自动跨项目注入）。确认？", "确认降级"))) return;
        body.allowGlobalNonP0 = true;
      }
    }
    const r = await api("/api/memory/priority", { method: "POST", body: JSON.stringify(body) });
    toast(`批量完成：${r.changed || 0}/${r.total || ids.length} 条 → P${level}`);
    state.selected.clear();
    syncSelected();
    loadStats();
    loadRows();
    return;
  }
  if (act === "delete") {
    // 1.4.3：批量删除走专用端点 —— 服务端先生成一份部分备份，再批量删，审计记汇总
    const r = await api("/api/memories/delete", { method: "POST", body: JSON.stringify({ ids }) });
    const bf = r.backup && r.backup.file ? r.backup.file.split(/[\\/]/).pop() : "-";
    toast("批量删除完成：" + (r.removed || 0) + "/" + ids.length + " 条；备份 " + bf);
  } else {
    for (const id of ids) await api("/api/memories/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify({ disabled: act === "disable" }) });
    toast("批量操作完成：" + ids.length + " 条");
  }
  state.selected.clear();
  syncSelected();
  loadStats();
  loadRows();
}

function openAdd(rec) {
  const editing = !!rec;
  const agentList = ["opencode", "codex", "workbuddy", "pi", "loomy"];
  const currentAgents = new Set(Array.isArray(rec?.agents) ? rec.agents : rec?.source ? [rec.source] : []);
  modal(editing ? "编辑记忆" : "新增记忆", `<label>标题<input id="mTitle" value="${esc(rec?.title || "")}"></label><label>正文<textarea id="mText" rows="6">${esc(rec?.text || "")}</textarea></label><div class="alm-grid2"><label>类型<select id="mKind">${["fact", "note", "user", "tool"].map((k) => `<option ${rec?.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select></label><label>作用域<select id="mScope"><option value="project" ${rec?.scope !== "global" ? "selected" : ""}>项目</option><option value="global" ${rec?.scope === "global" ? "selected" : ""}>全局</option></select></label></div><label class="chk" id="mToolLogWrap" style="margin:6px 0;display:none"><input type="checkbox" id="mToolLog"> 工具流水审计（仅类型 tool：A 层 + 30 天 TTL；不勾选=普通工具记录）</label><div class="alm-grid2"><label>优先级<select id="mPriority">${[[0, "R0 全局铁律 / R1 项目铁律"], [1, "R1 项目铁律（项目）/ G 治理与蒸馏（全局等，按需召回）"], [2, "G 治理与蒸馏·专题（按需召回）"], [3, "G 治理与蒸馏·要点（按需召回）"], [4, "M 项目记忆（默认·按需召回）"], [5, "A 原始归档·摘要+证据（不自动注入）"], [6, "A 原始归档·索引（不自动注入）"]].map(([v, t]) => `<option value="${v}" ${(Number(rec?.priority ?? 4)) === v ? "selected" : ""}>${t}</option>`).join("")}</select></label><label>项目<select id="mProject"><option value="">（当前项目）</option></select></label></div><label>agent 标签（多选）<div class="alm-agents">${agentList.map((a) => `<label><input type="checkbox" class="mAgent" value="${a}" ${currentAgents.has(a) ? "checked" : ""}> ${a}</label>`).join("")}</div></label><label>标签<input id="mTags" value="${esc((rec?.tags || []).join(","))}"></label><div class="alm-gate3" id="mGate3" style="margin:10px 0;padding:10px;border:1px solid #d8dee9;border-radius:8px;background:#f8fafc"><b>写入前自检（可选；用户手动编辑不拦截保存）</b><label style="display:block;margin:6px 0"><input type="checkbox" id="mQ1"> Q1 下次新开对话没有它，AI 会做错吗？</label><label style="display:block;margin:6px 0"><input type="checkbox" id="mQ2"> Q2 这件事从现有文件、文档或系统里完全一点都查不到吗？</label><label style="display:block;margin:6px 0"><input type="checkbox" id="mQ3"> Q3 三十天后，这个信息还成立吗？</label></div><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mSave">${editing ? "保存" : "写入"}</button></div>`);
  api("/api/projects").then((r) => {
    const sel = $("#mProject");
    if (!sel) return;
    const items = r.items || [];
    sel.innerHTML = `<option value="">（当前项目）</option>` + items.map((x) => `<option value="${esc(x.id)}" ${rec?.projectID === x.id ? "selected" : ""}>${esc(x.projectName || x.label || x.id)}</option>`).join("");
  }).catch(() => {});
  const syncGate = () => {
    const need = Number($("#mPriority").value) <= 4;
    const box = $("#mGate3");
    if (box) box.style.display = need ? "" : "none";
  };
  const syncToolLog = () => {
    const wrap = $("#mToolLogWrap");
    if (wrap) wrap.style.display = !editing && $("#mKind").value === "tool" ? "" : "none";
  };
  $("#mPriority").onchange = syncGate;
  syncGate();
  if ($("#mKind")) $("#mKind").onchange = syncToolLog;
  syncToolLog();
  $("#mSave").onclick = async () => {
    const text = $("#mText").value.trim();
    if (!text) return toast("正文不能为空", true);
    const priority = Number($("#mPriority").value);
    // 1.5.8（用户裁定）：用户手动编辑最高权限；三问只作自检记录，不阻断保存。
    const q1 = $("#mQ1") ? $("#mQ1").checked : false;
    const q2 = $("#mQ2") ? $("#mQ2").checked : false;
    const q3 = $("#mQ3") ? $("#mQ3").checked : false;
    const payload = {
      text,
      q1,
      q2,
      q3,
      priority,
      title: $("#mTitle").value.trim(),
      kind: $("#mKind").value,
      tags: $("#mTags").value.split(",").map((s) => s.trim()).filter(Boolean),
      agents: [...document.querySelectorAll(".mAgent:checked")].map((x) => x.value),
      runtime: rec?.runtime || { host: "gui", version: almVersion() },
    };
    // T304 P2-1：GUI 手动新增 kind=tool 默认普通记录；勾选“工具流水审计”才写 A 层+TTL 审计流水。
    if (!editing && payload.kind === "tool" && $("#mToolLog") && $("#mToolLog").checked) payload.toolLog = true;
    const scope = $("#mScope").value;
    const toProject = $("#mProject").value;
    // 1.5.12 B 方案：全局只留 P0——把记录写成/改级为全局非 P0 前需显式确认（确认后带 allowGlobalNonP0）。
    if (scope === "global" && priority !== 0) {
      const recPrio = rec && rec.priority !== undefined ? Number(rec.priority) : 4;
      const needConfirm = !editing || rec?.scope !== "global" || recPrio !== priority || recPrio === 0;
      if (needConfirm) {
        const okG = await warnConfirm("全局只留 R0 全局铁律", "全局只留 R0 全局铁律；把这条以非 R0 分层写入/改级到全局域需要你显式确认（全局非 R0 不自动跨项目注入）。确认保存？", "确认保存");
        if (!okG) return;
        payload.allowGlobalNonP0 = true;
      }
    }
    // 1.5.13：用户手动新增/编辑设 P0/P1 须危险操作二次确认（带 confirm:true）；与现有 L0/L1 未裁决互斥冲突由后端 409 拦截。
    if (priority === 0 || priority === 1) {
      const okP = await warnConfirm(
        "设为 " + (priority === 0 ? "R0/R1 铁律" : "R1 项目铁律 / G 治理与蒸馏"),
        "优先级 0 为 R0 全局铁律（每轮注入）或 R1 项目铁律；优先级 1 项目域已确认归 R1 项目铁律、全局域与候选归 G 治理与蒸馏（分类口径，不改变注入行为）。保存前会做与现有铁律的互斥冲突检查，存在未裁决冲突时不会写入。确认保存？",
        "确认保存",
      );
      if (!okP) return;
      payload.confirm = true;
    }
    const btn = $("#mSave");
    const original = editing ? "保存" : "写入";
    if (btn) { btn.disabled = true; btn.textContent = "保存中…"; }
    try {
      if (editing) {
        await api("/api/memories/" + encodeURIComponent(rec.id), {
          method: "PATCH",
          body: JSON.stringify(Object.assign({}, payload, { scope, projectID: scope === "global" ? "" : toProject })),
        });
      } else {
        await api("/api/memories", { method: "POST", body: JSON.stringify(Object.assign({ scope }, payload)) });
      }
      if (btn) {
        btn.textContent = "已保存";
        btn.style.background = "#16a34a";
        btn.style.borderColor = "#16a34a";
      }
      toast(editing ? "已更新" : "已写入");
      setTimeout(() => {
        closeModal();
        loadStats();
        loadRows();
      }, 320);
    } catch (e) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = original;
        btn.style.background = "";
        btn.style.borderColor = "";
      }
      toast("保存失败：" + (e.message || e), true);
    }
  };
}

/** 1.4.4 项目合并：把 from 的全部记忆并入目标项目（事务内完成，from 桶删除）。 */
function openProjectMerge(item, items) {
  if (!item) return;
  const others = items.filter((x) => x.id !== item.id);
  if (!others.length) return toast("没有可合并的目标项目", true);
  const opts = others
    .map((x) => `<option value="${esc(x.id)}">${esc(x.projectName || x.label || x.id)}（${x.count} 条）</option>`)
    .join("");
  modal(
    "合并项目",
    `<p>把「${esc(item.projectName || item.label || item.id)}」的全部 ${item.count} 条记忆并入目标项目；记录会改用目标项目名，原桶删除。</p><select id="mergeTarget">${opts}</select><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mergeGo">合并</button></div>`,
  );
  $("#mergeGo").onclick = async () => {
    const to = $("#mergeTarget").value;
    if (!to) return;
    const target = items.find((x) => x.id === to);
    if (!(await warnConfirm("合并项目", `将把 ${item.count} 条记忆并入「${target.projectName || target.id}」，此操作不可撤销（删除前生成部分备份）。`, "合并"))) return;
    const r = await api("/api/projects/merge", { method: "POST", body: JSON.stringify({ from: item.id, to }) });
    closeModal();
    toast(`已合并 ${r.moved || 0} 条到「${r.projectName || to}」`);
    loadProjects();
    loadStats();
    loadRows();
  };
}

function openProjectManager() {
  api("/api/projects").then((r) => {
    const items = r.items || [];
    const rows = items
      .map(
        (x) =>
          `<tr data-id="${esc(x.id)}" title="双击查看该项目记忆（只读视图过滤，不改当前绑定）"><td><b>${esc(x.projectName || x.label || x.id)}</b>${x.orphan ? ' <span class="pill warn">孤儿</span>' : ""}${x.bound ? ' <span class="pill ok">当前绑定</span>' : ""}<div class="mono">${esc(x.id)}</div></td><td>${x.count}</td><td class="mono">${esc(x.path || "未设置路径")}${x.stalePath ? ' <span class="pill warn">路径不存在</span>' : ""}</td><td class="ops"><button class="btn" data-view="${esc(x.id)}">查看记忆</button> <button class="btn" data-setcur="${esc(x.id)}" ${!x.path || x.stalePath ? "disabled" : ""}>设为当前项目</button> <button class="btn" data-edit="${esc(x.id)}">详情/编辑</button> <button class="btn" data-merge="${esc(x.id)}">合并到…</button> <button class="btn" data-move="${esc(x.id)}">移动记忆</button> <button class="btn" data-del="${esc(x.id)}">删除</button></td></tr>`,
      )
      .join("");
    modal(
      "项目管理",
      `<div class="alm-actions" style="margin-bottom:8px"><button class="btn" id="btnOrganize">一键整理归属</button> <button class="btn" id="btnAssociate" title="从记录内容推断无路径项目的真实文件夹：路径证据优先，内容相似度兜底">一键关联项目文件</button><span class="alm-hint" style="margin-left:10px">双击项目行或「查看记忆」=只读视图过滤（不改当前绑定）；「设为当前项目」=改变当前项目绑定；同一文件夹只保留一个项目。</span></div><table class="alm-table"><thead><tr><th style="width:250px">项目名称 / 别名</th><th style="width:64px">条数</th><th>文件夹</th><th style="width:420px">操作</th></tr></thead><tbody>${rows}</tbody></table>`,
      { wide: true },
    );
    const body = document.querySelector("#modal .alm-modal-bd");
    const viewProject = (item) => {
      if (!item) return;
      closeModal();
      showPanel("memories")
        .then(() => setViewProjectFilter(item.id, item.projectName || item.label || item.id))
        .catch(() => {});
    };
    body.querySelectorAll("tbody tr[data-id]").forEach((tr) => {
      tr.ondblclick = (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest("button")) return;
        viewProject(items.find((x) => x.id === tr.dataset.id));
      };
    });
    body.querySelectorAll("[data-view]").forEach((b) => (b.onclick = () => viewProject(items.find((x) => x.id === b.dataset.view))));
    body.querySelectorAll("[data-setcur]").forEach(
      (b) =>
        (b.onclick = async () => {
          const item = items.find((x) => x.id === b.dataset.setcur);
          if (!item || !item.path) return toast("该项目未设置路径，不能设为当前项目", true);
          const ok = await warnConfirm(
            "设为当前项目",
            `将把当前项目绑定切换为「${item.projectName || item.label || item.id}」（${item.path}）。只影响当前界面/默认作用域，不改记忆数据。确认？`,
            "设为当前项目",
          );
          if (!ok) return;
          try {
            const rr = await api("/api/projects/bind", { method: "POST", body: JSON.stringify({ path: item.path }) });
            state.viewProjectId = "";
            state.viewProjectName = "";
            toast("已设为当前项目：" + (rr.projectName || rr.pid || item.id));
            closeModal();
            loadProjects();
            loadStats();
            loadRows();
          } catch (e) {
            toast("设置失败：" + (e.message || e), true);
          }
        }),
    );
    body.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => openProjectDetail(items.find((x) => x.id === b.dataset.edit))));
    body.querySelectorAll("[data-merge]").forEach((b) => (b.onclick = () => openProjectMerge(items.find((x) => x.id === b.dataset.merge), items)));
    body.querySelectorAll("[data-move]").forEach((b) => (b.onclick = () => openProjectMove(items.find((x) => x.id === b.dataset.move), items)));
    body.querySelectorAll("[data-del]").forEach(
      (b) =>
        (b.onclick = async () => {
          const item = items.find((x) => x.id === b.dataset.del);
          if (!item) return;
          const label = item.projectName || item.label || item.id;
          const typed = prompt(`删除项目「${label}」会删除该项目下全部记忆（全局记忆不动）。\n输入项目名确认：`);
          if (typed !== label && typed !== item.id) return toast("确认名称不匹配，已取消", true);
          const r = await api("/api/projects/delete", { method: "POST", body: JSON.stringify({ id: item.id, confirm: typed }) });
          toast("已删除 " + (r.removed || 0) + " 条；备份：" + (r.backup && r.backup.file ? r.backup.file.split(/[\\/]/).pop() : "-"));
          closeModal();
          loadProjects();
          loadStats();
          loadRows();
        }),
    );
    $("#btnAssociate").onclick = async () => {
      const pre = await api("/api/projects/associate", { method: "POST", body: JSON.stringify({ dry: true }) });
      const plans = pre.plans || [];
      if (!plans.length) return toast(`没有可关联的桶（无路径 ${pre.pathless} 个，均无足够证据）`);
      const nAssign = plans.filter((x) => x.action === "assign").length;
      const nMerge = plans.filter((x) => x.action === "merge").length;
      const sample = plans
        .slice(0, 8)
        .map((x) => `· ${(x.path || x.targetPid || "").slice(0, 48)}（${x.size} 条，${x.evidence}）`)
        .join("\n");
      if (!confirm(`推断出 ${plans.length} 个可关联桶：登记路径 ${nAssign} 个、并入已有项目 ${nMerge} 个。\n\n${sample}\n\n${plans.length > 8 ? "…其余见执行结果\n" : ""}执行？`)) return;
      const r = await api("/api/projects/associate", { method: "POST", body: JSON.stringify({ dry: false }) });
      toast(`关联完成：登记路径 ${r.assigned} 个，并入 ${r.merged} 个桶（${r.mergedRecords} 条记忆）；未定 ${r.skipped} 个`);
      closeModal();
      loadProjects();
      loadStats();
      loadRows();
    };
    $("#btnOrganize").onclick = async () => {
      const pre = await api("/api/projects/organize", { method: "POST", body: JSON.stringify({ dry: true }) });
      if (!confirm(`将同步 ${pre.named} 个项目名（其中 ${pre.orphan} 个无路径/孤儿），并更新这些项目下的记忆。执行？`)) return;
      const r = await api("/api/projects/organize", { method: "POST", body: JSON.stringify({ dry: false }) });
      toast(`整理完成：项目名 ${r.named} 个，同步记忆 ${r.renamed || 0} 条`);
      closeModal();
      loadProjects();
      loadStats();
      loadRows();
    };
  }).catch((err) => toast("项目列表失败: " + err.message, true));
}

async function openProjectDetail(item) {
  if (!item) return;
  let d;
  try {
    d = await api("/api/projects/detail?id=" + encodeURIComponent(item.id));
  } catch (e) {
    return toast("项目详情失败：" + (e.message || e), true);
  }
  modal("项目详情", projectDetailHtml(d));
  $("#pjSave").onclick = async () => {
    try {
      const r = await api("/api/projects/update", { method: "POST", body: JSON.stringify({ id: d.id, alias: $("#pjAlias").value.trim(), path: $("#pjPath").value.trim() }) });
      closeModal();
      toast(`项目已更新：${r.projectName || d.id}，同步记忆 ${r.renamed || 0} 条`);
      loadProjects();
      loadStats();
      loadRows();
    } catch (e) {
      toast("保存失败：" + (e.message || e), true);
    }
  };
}

function openProjectForm(item) {
  return openProjectDetail(item);
}

function openProjectMove(item, items) {
  if (!item) return;
  const opts = items.filter((x) => x.id !== item.id).map((x) => `<option value="${esc(x.id)}">${esc(x.projectName || x.label || x.id)}（${x.count}）</option>`).join("");
  modal("移动记忆", `<p>把「${esc(item.projectName || item.label || item.id)}」的记忆移动到：</p><select id="mvTarget">${opts}</select><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mvSave">移动</button></div>`);
  $("#mvSave").onclick = async () => {
    const to = $("#mvTarget").value;
    if (!to) return;
    const r = await api("/api/projects/move", { method: "POST", body: JSON.stringify({ from: item.id, to }) });
    closeModal();
    toast("已移动 " + r.moved + " 条");
    loadProjects();
    loadStats();
    loadRows();
  };
}

function bindMemories() {
  const add = $("#btnAdd");
  if (add) add.onclick = () => openAdd(null);
  bindSweep();
}

const SWEEP_PANEL_CACHE_MS = 15000;

function sweepStatusHtml(r) {
  const s = (r && r.sizes) || {};
  const pair = (k) => `${fmtBytes(s[k] && s[k].bytes)}（${(s[k] && s[k].files) || 0} 文件）`;
  const ts = r && r.sizesComputedAt ? String(r.sizesComputedAt).slice(0, 19).replace("T", " ") : "";
  const mode = r && r.sizesFallback ? `近似（统计失败：${r.sizesError || "worker 失败"}，点刷新重试）` : r && r.sizesApprox ? "近似（后台统计中）" : "精确";
  const extra = r && r.refreshing && !(r && r.sizesApprox) ? " · 后台刷新中…" : "";
  return `tmp ${pair("tmp")}<br>trash ${fmtBytes(s.trash && s.trash.bytes)} · logs ${fmtBytes(s.logs && s.logs.bytes)} · hooks ${fmtBytes(s.hooks && s.hooks.bytes)}` + `<br><span class="mono">统计时间：${esc(ts || "—")} · ${esc(mode)}${esc(extra)}</span>`;
}

async function fetchSweepStatus(bypassClientCache, serverRefresh) {
  const now = Date.now();
  const c = state.sweepStatusCache;
  if (!bypassClientCache && c && c.data && now - Number(c.at || 0) < SWEEP_PANEL_CACHE_MS) return c.data;
  const r = await api("/api/sweep/status" + (serverRefresh ? "?refresh=1" : ""));
  state.sweepStatusCache = { at: Date.now(), data: r };
  return r;
}

async function fetchSweepConfig(force) {
  const now = Date.now();
  const c = state.sweepConfigCache;
  if (!force && c && c.data && now - Number(c.at || 0) < SWEEP_PANEL_CACHE_MS) return c.data;
  const r = await api("/api/sweep/config");
  state.sweepConfigCache = { at: Date.now(), data: r };
  return r;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1073741824) return (v / 1073741824).toFixed(2) + " GB";
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return v + " B";
}

async function loadSweep(mode) {
  const nowFn = () => ((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now());
  const t0 = nowFn();
  const el = $("#sweepSizes");
  if (!el) return;
  const bypass = mode === "bypass" || mode === "refresh" || mode === true;
  const serverRefresh = mode === "refresh";
  try {
    const r = await fetchSweepStatus(bypass, serverRefresh);
    const st = $("#sweepState");
    if (st) st.textContent = r.state && r.state.lastRun ? "上次 " + String(r.state.lastRun).slice(0, 19).replace("T", " ") : "未运行";
    const cur = $("#sweepSizes");
    if (cur) cur.innerHTML = sweepStatusHtml(r);
    const base = state.sweepTiming && Number.isFinite(Number(state.sweepTiming.start)) ? Number(state.sweepTiming.start) : t0;
    state.sweepTiming = Object.assign({}, state.sweepTiming || {}, { dataAt: Math.round(nowFn() - base) });
    const tries = Number(state.sweepRetry || 0);
    if ((r.sizesApprox === true || r.refreshing === true) && r.sizesFallback !== true && tries < 6) {
      state.sweepRetry = tries + 1;
      setTimeout(() => {
        const p = $("#sweepSizes");
        if (p) loadSweep("bypass");
      }, 700);
    } else {
      state.sweepRetry = 0;
    }
  } catch (e) {
    const cur = $("#sweepSizes");
    if (cur) cur.textContent = "读取失败：" + (e.message || e);
  }
}

function bindSweep() {
  const dry = $("#sweepDry");
  const run = $("#sweepRun");
  const refresh = $("#sweepRefresh");
  if (refresh) refresh.onclick = () => loadSweep("refresh");
  if (dry) dry.onclick = async () => {
    const box = $("#sweepResult");
    if (box) box.textContent = "预演中…";
    try {
      const r = await api("/api/sweep/run", { method: "POST", body: JSON.stringify({ confirm: true, dryRun: true, mode: "fast" }) });
      if (box) box.textContent = r.queued ? "已排队，稍后刷新状态" : `预演：扫描 ${r.scanned || 0}，将删 ${r.deleted || 0}，释放 ${fmtBytes(r.bytes)}`;
      loadSweep("refresh");
    } catch (e) {
      if (box) box.textContent = "预演失败：" + (e.message || e);
    }
  };
  if (run) run.onclick = async () => {
    const ok = await warnConfirm("立即清理", "将清理 tmp / 旧 trash / 轮转日志 / 无主 hooks；审计不删。继续？", "开始清理");
    if (!ok) return;
    const box = $("#sweepResult");
    if (box) box.textContent = "清理中…";
    try {
      const r = await api("/api/sweep/run", { method: "POST", body: JSON.stringify({ confirm: true, mode: "deep", dryRun: false }) });
      if (box) box.textContent = r.queued ? "深度清理已排队，稍后刷新状态" : `完成：扫描 ${r.scanned || 0}，删除 ${r.deleted || 0}，释放 ${fmtBytes(r.bytes)}，跳过 ${r.skipped || 0}`;
      loadSweep("refresh");
    } catch (e) {
      if (box) box.textContent = "清理失败：" + (e.message || e);
    }
  };
  loadSweep();
}

function authHeaders(extra) {
  return Object.assign({}, ALM_TOKEN ? { authorization: "Bearer " + ALM_TOKEN } : {}, extra || {});
}
async function refreshP0Badge() {
  try {
    const r = await api("/api/p0/candidates");
    const n = Number(r.count) || 0;
    const b = $("#p0PendingBadge");
    if (b) {
      b.hidden = !n;
      b.textContent = n + " 条待确认 R0 全局铁律候选";
    }
  } catch {}
}
async function quickBackup() {
  try {
    const r = await api("/api/backup", { method: "POST", body: JSON.stringify({ kind: "daily" }) });
    toast("已备份 " + r.records + " 条 → " + String(r.path || "").split(/[\\/]/).pop());
  } catch (e) {
    toast("备份失败：" + (e.message || e), true);
  }
}
async function quickDoctor() {
  try {
    const r = await api("/api/doctor");
    toast("doctor：" + (r.ok ? "PASS" : "FAIL"));
  } catch (e) {
    toast("doctor 失败：" + (e.message || e), true);
  }
}
async function quickGc() {
  const ok = await warnConfirm("清理孤儿向量", "将清理过期 ephemeral、孤儿向量并修复存储（不只是清向量）。继续？", "执行清理");
  if (!ok) return;
  try {
    const r = await api("/api/gc", { method: "POST", body: "{}" });
    toast("已清理：向量 " + (r.removedVectors || 0) + " · 过期 " + (r.expiredEphemeral || 0) + " · 修复 " + (r.repaired || 0));
  } catch (e) {
    toast("清理失败：" + (e.message || e), true);
  }
}
function pickExport() {
  modal(
    "导出记忆",
    '<div class="alm-item"><label>格式 <select id="expFormat"><option value="json">JSON</option><option value="md">Markdown</option><option value="zip">ZIP（bundle v2）</option></select></label>' +
      '<label style="margin-left:12px">范围 <select id="expScope"><option value="project">当前项目（含全局）</option><option value="global">仅全局</option><option value="all">全部项目</option></select></label>' +
      '<label style="margin-left:12px"><input type="checkbox" id="expPinned"> 包含 pinned/受保护记录本体</label></div>' +
      '<div class="alm-modal-ft"><button class="btn" data-act="close">取消</button><button class="btn primary" id="expDo">导出</button></div>',
  );
  $("#expDo").onclick = exportNow;
}
async function exportNow() {
  const format = $("#expFormat").value;
  const scope = $("#expScope").value;
  const includePinned = $("#expPinned").checked;
  try {
    const r = await fetch("/api/export", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ format, scope, includePinned, asTicket: true }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error(j.error || "HTTP " + r.status);
    if (!j.ticket) throw new Error("导出 ticket 缺失");
    window.open("/api/export/download?ticket=" + encodeURIComponent(j.ticket), "_blank");
    closeModal();
    toast("已导出 " + j.filename);
  } catch (e) {
    toast("导出失败：" + (e.message || e), true);
  }
}
function runImport() {
  const f = $("#importFile");
  if (f) f.click();
}
async function onImportFile(ev) {
  const file = ev && ev.target && ev.target.files && ev.target.files[0];
  if (!file) return;
  ev.target.value = "";
  if (file.size > 64 * 1024 * 1024) {
    toast("文件超过 64MB，请改用 CLI import-bundle", true);
    return;
  }
  let pv;
  try {
    const r = await fetch("/api/import/preview?name=" + encodeURIComponent(file.name) + "&mode=auto", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/octet-stream" }),
      body: file,
    });
    pv = await r.json().catch(() => ({}));
    if (!r.ok || pv.ok === false) throw new Error(pv.error || "HTTP " + r.status);
  } catch (e) {
    toast("预览失败：" + (e.message || e), true);
    return;
  }
  const p0 = pv.p0;
  modal(
    "导入预览：" + esc(file.name),
    '<div class="alm-item"><b>' + esc(pv.format) + "</b> · " + esc(pv.mode) + " · " + pv.total + " 条 · 有效 " + pv.valid + " / 无效 " + pv.invalid + " / 截断 " + pv.truncated + "</div>" +
      (p0 ? '<div class="alm-item">R0 全局铁律检测 ' + p0.detected + " 条：直接生效 " + p0.direct + " / 近似 " + p0.similar + " / 待确认 重复 " + p0.duplicateCandidates + " · 冲突 " + p0.conflictCandidates + (p0.poolFull ? "（池已满）" : "") + "</div>" : "") +
      '<div class="alm-item" style="font-size:12px;color:#666">治理标签剥离 ' + pv.governanceTagsStripped + " · priority 忽略 " + pv.priorityIgnored + "</div>" +
      '<div class="alm-modal-ft"><button class="btn" data-act="close">取消</button><button class="btn primary" id="impGo">确认导入</button></div>',
    { wide: true },
  );
  $("#impGo").onclick = () => {
    closeModal();
    applyImport(file, pv.mode, pv.planId);
  };
}
async function applyImport(file, mode, planId) {
  modal(
    "导入进度",
    '<div id="impMsg">准备…</div><div style="height:10px;background:#e5e7eb;border-radius:5px;margin:8px 0"><div id="impFill" style="height:10px;width:0;background:#2563eb;border-radius:5px"></div></div>' +
      '<div class="alm-modal-ft"><button class="btn" id="impCancel">取消导入</button></div>',
  );
  const ac = new AbortController();
  const cancel = $("#impCancel");
  if (cancel) cancel.onclick = () => ac.abort();
  const setMsg = (t) => {
    const el = $("#impMsg");
    if (el) el.textContent = t;
  };
  const setPct = (n) => {
    const el = $("#impFill");
    if (el) el.style.width = Math.max(0, Math.min(100, n)) + "%";
  };
  let done = null;
  let err = "";
  try {
    const r = await fetch("/api/import/apply?name=" + encodeURIComponent(file.name) + "&mode=" + mode + "&planId=" + encodeURIComponent(planId), {
      method: "POST",
      headers: authHeaders({ "content-type": "application/octet-stream" }),
      body: file,
      signal: ac.signal,
    });
    if (r.status === 409) throw new Error("库已变化，请重新预览");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (o.type === "progress") {
          const pct = o.total ? Math.round((o.done / o.total) * 100) : 0;
          setPct(pct);
          setMsg("阶段 " + o.stage + " · " + o.done + "/" + o.total + " · 已写入 " + (o.written || 0) + " · 重复 " + (o.duplicates || 0));
        } else if (o.type === "stage") {
          setMsg(o.message || o.stage);
        } else if (o.type === "done") {
          done = o.result;
          setPct(100);
        } else if (o.type === "error") {
          err = o.error || "导入失败";
        }
      }
    }
  } catch (e) {
    if (e && e.name === "AbortError") err = "已取消；已写入记录保留，可用导入前快照恢复";
    else err = String(e.message || e);
  }
  closeModal();
  await refreshP0Badge();
  if (err) toast(err, true);
  else if (done) {
    const p0 = done.p0 || {};
    toast("导入完成：写入 " + done.written + " · 重复 " + done.duplicates + " · R0 全局铁律生效 " + (p0.written || 0) + " · 待确认 " + (p0.pending || 0) + " · 备份 " + (done.backup || ""));
    loadRows();
  }
}

function applyProj() {
  const v = document.getElementById("projInput");
  state.project = v ? v.value.trim() : "";
  state.pid = "";
  state.all = false;
  state.scope = "all";
  // 防护：当前不在记忆面板（如日志/参数页）时先切回记忆管理
  if (!document.getElementById("rows")) {
    showPanel("memories").then(() => { loadStats(); loadRows(); }).catch(() => {});
    return;
  }
  loadStats();
  loadRows();
}

async function skillProjectChoices() {
  try {
    const r = await api("/api/projects");
    const items = (r.items || []).filter((x) => x.path).map((x) => ({ path: x.path, name: x.projectName || x.label || x.path }));
    if (items.length) return items;
  } catch {}
  return state.projectDir ? [{ path: state.projectDir, name: String(state.projectDir).split(/[\\/]/).pop() }] : [];
}

function skillModalHosts(item) {
  const all = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes", "claude"];
  const cur = new Set((item && item.hosts) || []);
  return `<div class="alm-agents">${all.map((h) => `<label><input type="checkbox" class="skHost" value="${h}" ${cur.has(h) ? "checked" : ""}> ${h}</label>`).join("")}</div>`;
}

async function openSkillForm(item) {
  const isNew = !item;
  const projects = await skillProjectChoices();
  modal(isNew ? "添加 Skill" : "编辑 Skill", `
    <div class="alm-grid2"><label>名称<input id="skName" value="${esc(item ? item.name : "")}" ${isNew ? "" : "readonly"} placeholder="唯一名称"></label>
    <label>分类<input id="skCategory" list="skCatList" value="${esc(item ? item.category : "")}" placeholder="如：网页操作 / 咨询分析"><datalist id="skCatList">${["网页操作", "咨询分析", "内容生成", "记忆与蒸馏", "自进化", "工程安全", "通用"].map((c) => `<option>${c}</option>`).join("")}</datalist></label></div>
    <label>描述<textarea id="skDesc" rows="3" placeholder="一句话说明这个 skill 做什么、何时触发">${esc(item ? item.description : "")}</textarea></label>
    <div class="alm-grid2"><label>优先级（0–9，留空=自动分层）<input id="skPri" type="number" min="0" max="9" step="1" placeholder="自动" value="${item && item.prioritySource === "manual" ? item.priority : ""}"></label>
    ${isNew ? `<label>作用域<select id="skScope"><option value="global">全局 / 跨项目</option><option value="project">项目内专属</option></select></label>` : `<label>作用域<input value="${item.scope === "project" ? "项目：" + esc(item.project) : "全局 / 跨项目"}" readonly></label>`}</div>
    ${isNew ? `<label id="skProjWrap" style="display:none">项目<select id="skProject">${projects.map((p) => `<option value="${esc(p.path)}">${esc(p.name)} · ${esc(p.path)}</option>`).join("") || '<option value="">（没有已知项目路径）</option>'}</select></label>
    <label>宿主（可多选）${skillModalHosts(null)}</label>` : `<label>宿主<input value="${esc((item.hosts || []).join(", "))}" readonly></label>`}
    <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="skSave">${isNew ? "添加" : "保存"}</button></div>`);
  if (isNew) {
    $("#skScope").onchange = () => { $("#skProjWrap").style.display = $("#skScope").value === "project" ? "flex" : "none"; };
  }
  $("#skSave").onclick = async () => {
    const name = $("#skName").value.trim();
    if (!name) return toast("名称不能为空", true);
    const payload = {
      name,
      description: $("#skDesc").value.trim(),
      priority: $("#skPri").value.trim(),
      category: $("#skCategory").value.trim(),
      isNew,
    };
    if (isNew) {
      payload.scope = $("#skScope").value;
      payload.projectPath = payload.scope === "project" ? $("#skProject").value : "";
      payload.hosts = [...document.querySelectorAll(".skHost:checked")].map((x) => x.value);
    }
    const r = await api("/api/skills/save", { method: "POST", body: JSON.stringify(payload) });
    closeModal();
    toast((isNew ? "已添加" : "已保存") + `（${(r.saved || []).length} 个宿主）`);
    showPanel("Skill");
  };
}

async function openSkillPreview(item) {
  const q = new URLSearchParams({ name: item.name, scope: item.scope, project: item.project || "" });
  const r = await api("/api/skills/preview?" + q.toString());
  const it = r.item || {};
  modal("Skill 预览", `<div class="skill-preview-meta"><span class="pill info">${esc(it.category || "未分类")}</span><span class="pill muted">P${it.priority || 0}</span><span class="pill muted">${it.scope === "project" ? "项目：" + esc(it.project || "") : "跨项目"}</span>${(it.hosts || []).map((h) => `<span class="pill muted">${esc(h)}</span>`).join("")}</div>
    <div class="mono">${esc(it.path || "")}</div>
    <pre class="skill-preview">${esc(it.text || "（空）")}</pre>
    <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">关闭</button></div>`);
}

async function openSkillMove(item) {
  const projects = await skillProjectChoices();
  modal("移动 Skill 归属", `<div class="alm-item" style="background:#fff7ed;border-color:#fed7aa"><p style="color:#9a3412;margin:0">会先把「${esc(item.name)}」复制到目标位置，再从原位置删除；目标已存在同名文件时覆盖。Loomy 只读目录可能失败，失败项会列出来。</p></div>
    <label>目标归属<select id="skMoveTo"><option value="__global__">全局 / 跨项目</option>${projects.map((p) => `<option value="${esc(p.path)}">项目：${esc(p.name)}（${esc(p.path)}）</option>`).join("")}</select></label>
    <label>分类<input id="skMoveCat" value="${esc(item.category === "未分类" ? "" : item.category)}" placeholder="留空保持原分类"></label>
    <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="skMoveGo">移动</button></div>`);
  $("#skMoveGo").onclick = async () => {
    const v = $("#skMoveTo").value;
    const payload = {
      name: item.name,
      scope: item.scope,
      project: item.project || "",
      category: $("#skMoveCat").value.trim(),
      to: v === "__global__" ? "global" : "project",
      projectPath: v === "__global__" ? "" : v,
    };
    const r = await api("/api/skills/move", { method: "POST", body: JSON.stringify(payload) });
    closeModal();
    toast(`已移动 ${(r.moved || []).length} 个宿主${r.errors && r.errors.length ? "；失败 " + r.errors.length + " 项" : ""}`, !!(r.errors && r.errors.length));
    showPanel("Skill");
  };
}

async function openSkillBulkMove(items) {
  const projects = await skillProjectChoices();
  modal("批量移动 Skill 归属", `<div class="alm-item" style="background:#fff7ed;border-color:#fed7aa"><p style="color:#9a3412;margin:0">已选 ${items.length} 个；会复制到目标位置后删除原位置，同名覆盖。Loomy 只读目录失败项会统计。</p></div>
    <label>目标归属<select id="skBulkTo"><option value="__global__">全局 / 跨项目</option>${projects.map((p) => `<option value="${esc(p.path)}">项目：${esc(p.name)}（${esc(p.path)}）</option>`).join("")}</select></label>
    <label>分类<input id="skBulkCat" placeholder="留空则保留各自原分类"></label>
    <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="skBulkMoveGo">移动</button></div>`);
  $("#skBulkMoveGo").onclick = async () => {
    const v = $("#skBulkTo").value;
    const category = $("#skBulkCat").value.trim();
    let ok = 0;
    let fail = 0;
    for (const g of items) {
      try {
        await api("/api/skills/move", {
          method: "POST",
          body: JSON.stringify({
            name: g.name,
            scope: g.scope,
            project: g.project || "",
            category,
            to: v === "__global__" ? "global" : "project",
            projectPath: v === "__global__" ? "" : v,
          }),
        });
        ok += 1;
      } catch {
        fail += 1;
      }
    }
    closeModal();
    if (state.skillSelected) state.skillSelected.clear();
    toast(`批量移动完成 ${ok} 个${fail ? `，失败 ${fail}` : ""}`, fail > 0);
    showPanel("Skill");
  };
}

function skillBadgeHtml(x) {
  if (x.enabled === false) return '<span class="pill warn" title="ALM 库内开关已关闭：查询/召回/索引查不到；开启后恢复，宿主副本未动">已关闭（不参与查询）</span>';
  const callMode = x.callMode || (Number(x.level) === 0 && x.status === "active" && x.scope === "global" ? "resident" : "on-demand");
  if (callMode === "resident") return '<span class="pill ok" title="每轮常驻索引注入（≤10 行/≤600 字符）">P0 常驻</span>';
  if (x.localCallable && x.localCallable.ok) return '<span class="pill ok" title="recall/get 自检通过：MCP memory_skill_recall / memory_skill_read 按需调用">P1 本地可调用</span>';
  return `<span class="pill muted" title="${esc(x.callModeLabel || "按需调用")}">${esc(x.callModeLabel || "按需")}</span>`;
}

async function loadHostSkills(force) {
  const now = Date.now();
  const cache = state.hostSkillsCache;
  if (!force && cache && cache.data && now - Number(cache.at || 0) < 15000) return cache.data;
  const r = await api("/api/host-skills");
  state.hostSkillsCache = { at: now, data: r };
  return r;
}

function renderSkillTabs(st) {
  const tabs = [
    ["local", "本机库"],
    ["market", "Skill 市场"],
    ["hosts", "宿主"],
    ["archive", "归档"],
  ];
  return `<div class="alm-toolbar" id="libTabs" style="gap:6px;flex-wrap:wrap">${tabs.map(([k, label]) => `<button class="btn ${st.tab === k ? "primary" : ""}" data-skill-tab="${k}">${label}</button>`).join("")}</div>`;
}

async function renderSkillLibrary(body) {
  const st = state.skillLib || (state.skillLib = { q: "", scope: "global", level: "", status: "", candidates: false, recall: "", sel: [], tab: "local", host: "opencode", hostSel: [], hostView: "card", archiveSel: [], localView: "card" });
  if (!Array.isArray(st.sel)) st.sel = [];
  if (!Array.isArray(st.hostSel)) st.hostSel = [];
  if (!Array.isArray(st.archiveSel)) st.archiveSel = [];
  if (!st.tab) st.tab = "local";
  if (!st.host) st.host = "opencode";
  body.innerHTML = renderSkillTabs(st) + `<div id="skillTabBody"></div>`;
  body.querySelectorAll("[data-skill-tab]").forEach((b) => {
    b.onclick = () => {
      st.tab = b.dataset.skillTab;
      renderSkillLibrary(body);
    };
  });
  const tabBody = body.querySelector("#skillTabBody");
  if (!tabBody) return;
  try {
    if (st.tab === "local") return await renderSkillLocalTab(tabBody, st);
    if (st.tab === "market") return renderSkillMarketTab(tabBody, st);
    if (st.tab === "hosts") return await renderSkillHostsTab(tabBody, st);
    if (st.tab === "archive") return await renderSkillArchiveTab(tabBody, st);
  } catch (e) {
    tabBody.innerHTML = `<div class="alm-hint">加载失败：${esc(e.message || e)}</div>`;
  }
}

function marketSkillCardHtml(x) {
  const icon = esc(String(x.name || "?").slice(0, 1).toUpperCase());
  const srcName = x.sourceId === "builtin" ? "内置 Skill 包" : "来源：" + esc(x.sourceId);
  const srcPill = x.sourceId === "builtin" ? '<span class="pill ok">内置官方</span>' : x.trust === "local" ? '<span class="pill info">本地源</span>' : '<span class="pill warn">第三方</span>';
  const sha = x.hasSha256 ? '<span class="pill ok">sha256 ✓</span>' : '<span class="pill warn">无 sha256（无法校验完整性）</span>';
  const trig = (x.triggers || []).slice(0, 4).map((t) => `<span class="pill muted" style="font-size:10px">${esc(t)}</span>`).join(" ");
  const act = x.installed
    ? `<button class="btn" data-mk-uninstall="${esc(x.name)}" data-mk-src="${esc(x.sourceId)}">卸载</button><span class="pill ok">已安装</span>`
    : `<button class="btn primary" data-mk-install="${esc(x.name)}" data-mk-src="${esc(x.sourceId)}" data-mk-entry="${esc(x.id || x.name)}">安装</button>`;
  return `<div class="skill-card" style="border:1px solid #e2e8f0;border-radius:10px;padding:12px;background:#fff;display:flex;flex-direction:column;gap:6px">
    <div style="display:flex;gap:8px;align-items:center"><div style="width:34px;height:34px;border-radius:8px;background:#eef2ff;color:#3730a3;display:flex;align-items:center;justify-content:center;font-weight:700">${icon}</div><div style="flex:1;min-width:0"><div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(x.name)}</div><div class="alm-hint" style="margin:0">${srcName} · v${esc(x.version || "0.0.0")}</div></div></div>
    <div class="alm-hint" style="margin:0;min-height:32px">${esc(x.summary || "（无摘要）")}</div>
    <div style="display:flex;gap:4px;flex-wrap:wrap">${srcPill} ${sha}${x.category ? ` <span class="pill muted" style="font-size:10px">${esc(x.category)}</span>` : ""}</div>
    <div style="display:flex;gap:4px;flex-wrap:wrap;min-height:18px">${trig}</div>
    <div class="alm-actions" style="margin-top:4px">${act}</div>
  </div>`;
}

function marketSkillGridHtml(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return `<div class="alm-hint">没有匹配的市场技能。可在“市场源管理”添加并启用 https 仓库/索引/zip URL 或本地目录。</div>`;
  return `<div class="market-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px">${list.map(marketSkillCardHtml).join("")}</div>`;
}

// 1.6.0-fixed-r3：Skill 市场列表视图（与 ALM 统一表格样式/列宽一致：摘要自适应两行截断）
function marketSkillRowHtml(x) {
  const srcName = x.sourceId === "builtin" ? "内置官方" : esc(x.sourceId);
  const srcPill = x.sourceId === "builtin" ? '<span class="pill ok">内置</span>' : x.trust === "local" ? '<span class="pill info">本地源</span>' : '<span class="pill warn">第三方</span>';
  const sha = x.hasSha256 ? '<span class="pill ok">sha256 ✓</span>' : '<span class="pill warn">无 sha256</span>';
  const trig = (x.triggers || []).slice(0, 3).map((t) => `<span class="pill muted">${esc(t)}</span>`).join(" ");
  const act = x.installed
    ? `<button class="btn" data-mk-uninstall="${esc(x.name)}" data-mk-src="${esc(x.sourceId)}">卸载</button> <span class="pill ok">已安装</span>`
    : `<button class="btn primary" data-mk-install="${esc(x.name)}" data-mk-src="${esc(x.sourceId)}" data-mk-entry="${esc(x.id || x.name)}">安装</button>`;
  return `<tr class="market-skill-row" data-name="${esc(x.name)}"><td class="cell-clamp1"><b title="${esc(x.name)}">${esc(x.name)}</b></td><td class="cell-clamp1">${srcPill} <span class="hint" style="margin:0">${esc(x.sourceId === "builtin" ? "内置 Skill 包" : srcName)}</span></td><td class="cell-clamp1">v${esc(x.version || "0.0.0")}</td><td class="cell-clamp1">${x.category ? `<span class="pill muted">${esc(x.category)}</span>` : "—"}</td><td><div class="cell-clamp2" title="${esc(x.summary || "（无摘要）")}">${esc(x.summary || "（无摘要）")}${trig ? " " + trig : ""}</div></td><td class="cell-clamp1">${sha}</td><td class="sk-ops">${act}</td></tr>`;
}
function marketSkillListHtml(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return `<div class="alm-hint">没有匹配的市场技能。可在“市场源管理”添加并启用 https 仓库/索引/zip URL 或本地目录。</div>`;
  return `<div class="market-skill-list-wrap"><table class="market-skill-table" style="width:100%;border-collapse:collapse"><colgroup><col style="width:200px"><col style="width:170px"><col style="width:76px"><col style="width:108px"><col><col style="width:110px"><col style="width:130px"></colgroup><thead><tr><th>名称</th><th>来源</th><th>版本</th><th>分类</th><th>摘要 / 触发词</th><th>校验</th><th>操作</th></tr></thead><tbody>${list.map(marketSkillRowHtml).join("")}</tbody></table></div>`;
}

function marketSourceRowHtml(s) {
  if (!s || s.type === "builtin") return '<div class="alm-item" style="padding:6px 8px"><b>内置 Skill 包</b> <span class="pill ok">官方</span> <span class="alm-hint">本机安装包自带（只读，不联网）</span></div>';
  return `<div class="alm-item" style="padding:6px 8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap"><b>${esc(s.id)}</b><span class="pill muted">${esc(s.type)}</span><span class="mono" style="flex:1;word-break:break-all">${esc(s.url)}</span><span class="pill ${s.enabled ? "ok" : "muted"}">${s.enabled ? "已启用" : "默认关闭"}</span><button class="btn" data-src-toggle="${esc(s.id)}">${s.enabled ? "停用" : "启用"}</button><button class="btn danger" data-src-del="${esc(s.id)}">移除</button></div>`;
}

async function renderSkillMarketTab(body, st) {
  const mst = state.marketLib || (state.marketLib = { q: "", cat: "", showSources: false, testUrl: "", testResult: null, sources: null, data: null, err: "", view: "card" });
  if (!mst.view) mst.view = "card";
  body.innerHTML = `<div class="alm-toolbar" style="gap:6px;flex-wrap:wrap"><input data-mk-search id="marketQ" placeholder="搜索 Skill 市场（名称/摘要/触发词）" value="${esc(mst.q || "")}" style="min-width:220px;flex:1 1 260px"><button class="btn" data-mk-refresh id="marketRefresh">刷新</button><button class="btn" id="marketSrcToggle">市场源管理</button></div>
    <div id="marketSrcBox" style="display:none"></div>
    <div id="marketCatChips" class="alm-toolbar" style="gap:4px;flex-wrap:wrap;margin:6px 0"></div>
    <div class="alm-toolbar alm-viewbar" id="marketViewBar" style="gap:6px;flex-wrap:wrap"></div>
    <div id="marketGrid"><div class="market-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px">${'<div class="alm-item" style="height:120px"><div class="alm-hint">加载骨架…</div></div>'.repeat(4)}</div></div>`;
  const gridEl = () => body.querySelector("#marketGrid");
  const chipsEl = () => body.querySelector("#marketCatChips");
  const srcBox = () => body.querySelector("#marketSrcBox");
  const paintChips = (data) => {
    const cats = [...new Set((data.items || []).map((x) => x.category || "未分类"))];
    const el = chipsEl();
    if (!el) return;
    el.innerHTML = [`<button class="btn ${!mst.cat ? "primary" : ""}" data-mcat="">全部</button>`, ...cats.map((c) => `<button class="btn ${mst.cat === c ? "primary" : ""}" data-mcat="${esc(c)}">${esc(c)}</button>`)].join("");
    el.querySelectorAll("[data-mcat]").forEach((b) => (b.onclick = () => { mst.cat = b.dataset.mcat; paintGrid(mst.data); }));
  };
  const doInstall = async (name, sourceId, entryId) => {
    if (!confirm(`安装市场技能 ${name}（来源 ${sourceId}）？将做静态扫描与 sha256 校验；同名非内置会先完整备份旧版到 .backups，内置同名拒绝覆盖。`)) return;
    try {
      const r = await api("/api/market/skills/install", { method: "POST", body: JSON.stringify({ confirm: true, sourceId, entryId, trustThirdParty: true }) });
      if (r.ok) toast(`${r.action === "updated" ? "已更新" : "已安装"}：${name}${r.category ? "（" + r.category + "）" : ""}`);
      else toast(`安装被拒（${r.code || "blocked"}）：${r.error || ""}`, true);
      await load(false);
    } catch (e) { toast("安装失败：" + (e.message || e), true); }
  };
  const doUninstall = async (name) => {
    if (!confirm(`卸载 ${name}？将归档到 _archive/global/<分类>/ 并可随时唤出，不删除数据。`)) return;
    try {
      const r = await api("/api/market/skills/uninstall", { method: "POST", body: JSON.stringify({ confirm: true, name }) });
      toast(r.ok ? `已卸载并归档：${name}` : `卸载失败：${r.error || r.code || ""}`, !r.ok);
      await load(false);
    } catch (e) { toast("卸载失败：" + (e.message || e), true); }
  };
  // 1.6.0-fixed-r3：市场卡片/列表双视图切换条（与 ALM 统一视图条一致）
  const paintViewBar = () => {
    const vb = body.querySelector("#marketViewBar");
    if (!vb) return;
    const view = mst.view === "list" ? "list" : "card";
    vb.innerHTML = `<button class="btn ${view === "card" ? "primary" : ""}" data-mk-view="card" aria-pressed="${view === "card" ? "true" : "false"}">卡片视图</button><button class="btn ${view === "list" ? "primary" : ""}" data-mk-view="list" aria-pressed="${view === "list" ? "true" : "false"}">列表视图</button><span class="hint">当前：${view === "list" ? "列表视图" : "卡片视图"}（两视图同一数据/状态/操作，切换保留筛选）</span>`;
    vb.querySelectorAll("[data-mk-view]").forEach((b) => (b.onclick = () => {
      const next = b.dataset.mkView === "list" ? "list" : "card";
      if ((mst.view === "list" ? "list" : "card") === next) return;
      mst.view = next;
      paintViewBar();
      paintGrid(mst.data || { items: [] });
    }));
  };
  const paintGrid = (data) => {
    const q = String(mst.q || "").trim().toLowerCase();
    const items = ((data && data.items) || []).filter((x) => {
      if (mst.cat && (x.category || "未分类") !== mst.cat) return false;
      if (!q) return true;
      return [x.name, x.summary, x.category, ...(x.triggers || []), x.sourceId].some((v) => String(v || "").toLowerCase().includes(q));
    });
    paintChips(data || { items: [] });
    paintViewBar();
    const g = gridEl();
    if (!g) return;
    const viewBody = mst.view === "list" ? marketSkillListHtml(items) : marketSkillGridHtml(items);
    g.innerHTML = viewBody + ((data && (data.warnings || []).length) ? `<div class="alm-hint" style="margin-top:8px">提示：${esc((data.warnings || []).slice(0, 4).join("；"))}</div>` : "");
    g.querySelectorAll("[data-mk-install]").forEach((b) => (b.onclick = () => doInstall(b.dataset.mkInstall, b.dataset.mkSrc, b.dataset.mkEntry || b.dataset.mkInstall)));
    g.querySelectorAll("[data-mk-uninstall]").forEach((b) => (b.onclick = () => doUninstall(b.dataset.mkUninstall)));
  };
  const paintSources = (s, data) => {
    const box = srcBox();
    if (!box) return;
    box.style.display = mst.showSources ? "block" : "none";
    const srcList = (s.sources || []).filter((x) => x.type !== "builtin");
    const statuses = (data && data.sources) || [];
    const tr = mst.testResult;
    box.innerHTML = `<div class="alm-item"><b>市场源管理</b><p class="alm-hint">仅允许 https:// 与本地目录；拒绝 http/内网/回环（解析后 IP 复检）；URL 源保存后默认关闭，显式启用或测试识别才联网；超时 10s、响应 ≤2MB、zip ≤20MB、文件 ≤500、缓存 600s。</p>
      <div class="alm-toolbar" style="gap:6px;flex-wrap:wrap"><input id="marketSrcUrl" data-mk-src-url placeholder="https://github.com/owner/repo 或 本地目录路径" style="min-width:340px" value="${esc(mst.testUrl || "")}"><button class="btn" id="marketSrcTest">测试/识别</button><button class="btn primary" id="marketSrcSave" ${tr && tr.ok ? "" : "disabled"}>保存并启用该源</button></div>
      <pre id="marketSrcResult" class="alm-log" style="display:${tr ? "block" : "none"};max-height:160px;overflow:auto">${esc(tr ? JSON.stringify(tr.ok ? { ok: true, detectedBy: tr.detectedBy, sourceType: tr.sourceType, entries: (tr.entries || []).map((e) => ({ id: e.id, version: e.version, hasSha256: e.hasSha256 })), warnings: tr.warnings } : tr, null, 2) : "")}</pre>
      <div style="margin-top:8px">${srcList.length ? srcList.map(marketSourceRowHtml).join("") : '<div class="alm-hint">暂无自定义源（仅内置 Skill 包目录）</div>'}</div>
      <div class="alm-hint" style="margin-top:6px">${esc(statuses.map((x) => `${x.id}:${x.status}${x.count ? "(" + x.count + ")" : ""}${x.error ? " " + x.error : ""}`).join(" · "))}</div>
    </div>`;
    const urlInput = box.querySelector("#marketSrcUrl");
    if (urlInput) urlInput.oninput = () => { mst.testUrl = urlInput.value; };
    const testBtn = box.querySelector("#marketSrcTest");
    if (testBtn) testBtn.onclick = async () => {
      const u = String((urlInput && urlInput.value) || "").trim();
      if (!u) return toast("请填写市场源 URL 或本地目录", true);
      mst.testUrl = u;
      try {
        const r = await api("/api/market/sources/test", { method: "POST", body: JSON.stringify({ url: u }) });
        mst.testResult = { ok: true, ...r };
        toast(`识别成功：${r.detectedBy}，${(r.entries || []).length} 个条目`);
      } catch (e) {
        mst.testResult = { ok: false, error: e.message || String(e) };
        toast("识别失败：" + (e.message || e), true);
      }
      paintSources(s, data);
    };
    const saveBtn = box.querySelector("#marketSrcSave");
    if (saveBtn) saveBtn.onclick = async () => {
      const u = String(mst.testUrl || "").trim();
      const trr = mst.testResult || {};
      if (!u || !trr.ok) return toast("请先测试识别成功后再保存", true);
      const typeMap = { "local-dir": "local-dir", "zip-url": "zip-url", "raw-index": "raw-index", "github-release": "github-release", "github-repo": "github-repo" };
      const type = typeMap[trr.sourceType] || "github-repo";
      const next = [...srcList.filter((x) => x.url !== u).map((x) => ({ id: x.id, type: x.type, url: x.url, enabled: x.enabled === true, trust: x.trust || "community" })), { id: "src-" + Date.now().toString(36), type, url: u, enabled: true, trust: type === "local-dir" ? "local" : "community" }];
      try {
        await api("/api/market/sources/save", { method: "POST", body: JSON.stringify({ confirm: true, sources: next, pluginRepos: s.pluginRepos || [] }) });
        toast("市场源已保存并启用");
        mst.testResult = null;
        await load(false);
      } catch (e) { toast("保存失败：" + (e.message || e), true); }
    };
    box.querySelectorAll("[data-src-toggle]").forEach((b) => (b.onclick = async () => {
      const id = b.dataset.srcToggle;
      const next = srcList.map((x) => ({ id: x.id, type: x.type, url: x.url, enabled: x.id === id ? !x.enabled : x.enabled === true, trust: x.trust || "community" }));
      try { await api("/api/market/sources/save", { method: "POST", body: JSON.stringify({ confirm: true, sources: next, pluginRepos: s.pluginRepos || [] }) }); await load(false); } catch (e) { toast("保存失败：" + (e.message || e), true); }
    }));
    box.querySelectorAll("[data-src-del]").forEach((b) => (b.onclick = async () => {
      const id = b.dataset.srcDel;
      const next = srcList.filter((x) => x.id !== id).map((x) => ({ id: x.id, type: x.type, url: x.url, enabled: x.enabled === true, trust: x.trust || "community" }));
      try { await api("/api/market/sources/save", { method: "POST", body: JSON.stringify({ confirm: true, sources: next, pluginRepos: s.pluginRepos || [] }) }); toast("已移除市场源"); await load(false); } catch (e) { toast("保存失败：" + (e.message || e), true); }
    }));
  };
  const load = async (refresh) => {
    try {
      const [r, s] = await Promise.all([api("/api/market/skills" + (refresh ? "?refresh=1" : "")), api("/api/market/sources")]);
      mst.data = r;
      mst.sources = s;
      mst.err = "";
      paintGrid(r);
      paintSources(s, r);
    } catch (e) {
      mst.err = e.message || String(e);
      const g = gridEl();
      if (g) g.innerHTML = `<div class="alm-hint">市场加载失败：${esc(mst.err)}</div>`;
    }
  };
  const qInput = body.querySelector('[data-mk-search]');
  if (qInput) qInput.oninput = () => { mst.q = qInput.value; paintGrid(mst.data); };
  const refreshBtn = body.querySelector("[data-mk-refresh]");
  if (refreshBtn) refreshBtn.onclick = () => load(true);
  const srcToggle = body.querySelector("#marketSrcToggle");
  if (srcToggle) srcToggle.onclick = () => { mst.showSources = !mst.showSources; paintSources(mst.sources || { sources: [] }, mst.data); };
  await load(false);
}

async function renderSkillLocalTab(body, st) {
  const q = new URLSearchParams();
  q.set("scope", st.scope);
  if (st.level) q.set("level", st.level);
  if (st.candidates) q.set("candidates", "1");
  let r;
  try {
    r = await api("/api/skill-registry?" + q.toString());
  } catch (e) {
    body.innerHTML = `<div class="alm-hint">Skill 库加载失败：${esc(e.message || e)}</div>`;
    return;
  }
  const s = r.stats || {};
  const lvName = { 0: "P0", 1: "P1", 2: "P2", 9: "P9" };
  const items = filterLocalSkills(r.items || [], { q: st.q, status: st.status });
  const view = localSkillViewOf(st);
  const selSet = new Set(st.sel);
  const selectedCount = items.filter((x) => selSet.has(x.name)).length;
  const synced = items.filter((x) => x.sync && Object.keys(x.sync).length).length;
  const candCount = (s.byStatus && s.byStatus.candidate) || 0;
  const cards = items.length
    ? items
        .map((x) => {
          const where = x.scope === "project" ? "项目级" : "全局级";
          const syncN = x.sync ? Object.keys(x.sync).length : 0;
          const lv = lvName[x.level] || "P" + x.level;
          const lc = x.localCallable || { recall: false, get: false, ok: false };
          const triggers = (x.triggers || [])
            .slice(0, 6)
            .map((t) => `<span class="pill muted">${esc(t)}</span>`)
            .join(" ");
          return `<div class="skill-card" data-name="${esc(x.name)}" data-scope="${esc(x.scope)}" data-status="${esc(x.status)}" data-enabled="${x.enabled === false ? "0" : "1"}" style="border:1px solid #d8dee9;border-radius:10px;padding:12px;background:#fff;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;gap:8px">
            <input type="checkbox" class="skill-check" data-name="${esc(x.name)}" ${selSet.has(x.name) ? "checked" : ""} title="选择">
            <b class="skill-name" style="flex:1;min-width:0;overflow-wrap:anywhere" title="${esc(x.name)}">${esc(x.name)}</b>
            <span class="pri p${esc(String(x.level))}">${esc(lv)}</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
            <span class="pill ${x.status === "active" ? "ok" : "muted"}">${esc(x.status)}</span>
            ${x.enabled === false ? '<span class="pill warn" title="ALM 内查询/召回/索引查不到；可再开启">已关闭</span>' : ""}
            <span class="pill ${x.scope === "project" ? "warn" : "muted"}">${esc(where)}</span>
            ${skillBadgeHtml(x)}
            ${syncN ? `<span class="pill ok">${syncN} 宿主</span>` : '<span class="pill muted">未同步</span>'}
          </div>
          <div class="hint skill-sub" title="${esc(x.description || "")}" style="min-height:32px">${esc(x.summary || x.description || "（无描述）")}</div>
          <div class="hint" title="触发词">${triggers || "（无触发词）"}</div>
          <div class="hint">本地自检：recall=${lc.recall ? "✓" : "✗"} · get=${lc.get ? "✓" : "✗"}（${lc.ok ? "本地可调用" : "不可调用"}）</div>
          <div style="display:flex;justify-content:flex-end">
            <div class="rowMenu" data-name="${esc(x.name)}" data-scope="${esc(x.scope)}" data-status="${esc(x.status)}" data-project="${esc(x.projectId || "")}">
              <button type="button" class="rowMenuBtn" aria-haspopup="true" aria-expanded="false">操作 ▾</button>
              <div class="rowMenuList" hidden>
                <button type="button" data-act="preview">预览</button>
                <button type="button" data-act="edit">编辑</button>
                ${x.status === "candidate" ? '<button type="button" data-act="approve">批准</button><button type="button" data-act="reject">拒绝</button>' : ""}
                ${x.status === "active" ? `${x.enabled === false ? '<button type="button" data-act="enable">开启（恢复可查询）</button>' : '<button type="button" data-act="disable">关闭（ALM 内查不到）</button>'}<button type="button" data-act="sync">同步</button><button type="button" data-act="forceSync">强制同步</button><button type="button" data-act="unsync">取消同步</button><button type="button" data-act="retire">退役</button><button type="button" data-act="archive">归档</button>` : ""}
                ${x.status === "retired" ? '<button type="button" data-act="unarchive">唤出</button>' : ""}
                <button type="button" data-act="delete" class="danger">删除（从 ALM 库移除）</button>
              </div>
            </div>
          </div>
        </div>`;
        })
        .join("")
    : '<div class="hint" style="padding:26px;text-align:center;color:#94a3b8">没有符合条件的 Skill</div>';
  const rows = items.length
    ? items
        .map((x) => {
          const where = x.scope === "project" ? "项目级" : "全局级";
          const syncN = x.sync ? Object.keys(x.sync).length : 0;
          const lv = lvName[x.level] || "P" + x.level;
          const lc = x.localCallable || { recall: false, get: false, ok: false };
          const triggers = (x.triggers || []).slice(0, 4).map((t) => `<span class="pill muted">${esc(t)}</span>`).join(" ");
          return `<tr class="skill-row" data-name="${esc(x.name)}" data-scope="${esc(x.scope)}" data-status="${esc(x.status)}" data-enabled="${x.enabled === false ? "0" : "1"}">
            <td><input type="checkbox" class="skill-check" data-name="${esc(x.name)}" ${selSet.has(x.name) ? "checked" : ""} title="选择"></td>
            <td class="sk-name"><b class="skill-name" title="${esc(x.name)}">${esc(x.name)}</b> <span class="pri p${esc(String(x.level))}">${esc(lv)}</span></td>
            <td class="cell-clamp1"><div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center"><span class="pill ${x.status === "active" ? "ok" : "muted"}">${esc(x.status)}</span>${x.enabled === false ? '<span class="pill warn">已关闭</span>' : ""}<span class="pill ${x.scope === "project" ? "warn" : "muted"}">${esc(where)}</span>${skillBadgeHtml(x)}${syncN ? `<span class="pill ok">${syncN} 宿主</span>` : '<span class="pill muted">未同步</span>'}</div></td>
            <td><div class="cell-clamp2" title="${esc(x.description || "")}">${esc(x.summary || x.description || "（无描述）")}</div></td>
            <td class="sk-trig hint" title="触发词">${triggers || "—"}</td>
            <td class="sk-self hint">recall=${lc.recall ? "✓" : "✗"} · get=${lc.get ? "✓" : "✗"}</td>
            <td class="sk-ops"><div class="rowMenu" data-name="${esc(x.name)}" data-scope="${esc(x.scope)}" data-status="${esc(x.status)}" data-project="${esc(x.projectId || "")}">
              <button type="button" class="rowMenuBtn" aria-haspopup="true" aria-expanded="false">操作 ▾</button>
              <div class="rowMenuList" hidden>
                <button type="button" data-act="preview">预览</button>
                <button type="button" data-act="edit">编辑</button>
                ${x.status === "candidate" ? '<button type="button" data-act="approve">批准</button><button type="button" data-act="reject">拒绝</button>' : ""}
                ${x.status === "active" ? `${x.enabled === false ? '<button type="button" data-act="enable">开启（恢复可查询）</button>' : '<button type="button" data-act="disable">关闭（ALM 内查不到）</button>'}<button type="button" data-act="sync">同步</button><button type="button" data-act="forceSync">强制同步</button><button type="button" data-act="unsync">取消同步</button><button type="button" data-act="retire">退役</button><button type="button" data-act="archive">归档</button>` : ""}
                ${x.status === "retired" ? '<button type="button" data-act="unarchive">唤出</button>' : ""}
                <button type="button" data-act="delete" class="danger">删除（从 ALM 库移除）</button>
              </div>
            </div></td>
          </tr>`;
        })
        .join("")
    : '<tr class="skill-row-empty"><td colspan="7" class="hint" style="padding:20px;text-align:center;color:#94a3b8">没有符合条件的 Skill</td></tr>';
  const statsHtml = `
    <div class="skill-stats">
      <div class="skill-stat"><div class="n">${s.total || 0}</div><div class="l">库总数</div></div>
      <div class="skill-stat"><div class="n">${(s.byLevel && s.byLevel.p0) || 0}</div><div class="l">P0 常驻</div></div>
      <div class="skill-stat"><div class="n">${(s.byLevel && s.byLevel.p1) || 0}</div><div class="l">P1 按需</div></div>
      <div class="skill-stat"><div class="n">${(s.byLevel && s.byLevel.p2) || 0}</div><div class="l">P2</div></div>
      <div class="skill-stat"><div class="n">${candCount}</div><div class="l">候选池</div></div>
      <div class="skill-stat"><div class="n">${synced}</div><div class="l">已同步条目</div></div>
    </div>`;
  const hintHtml = `<div class="alm-hint">ALM 自带 Skill：<b>P0 常驻</b>（每轮自动注入索引，≤10 行/≤600 字符）；<b>P1 按需</b>（默认不注入、不显示，只有主动查询才返回：<code>skill_search</code> / <code>memory_skill_recall</code> / <code>skill_get</code> / <code>memory_skill_read</code> 或 /api/skill-recall，返回卡片/正文、库内目录与脚本调用方式）；<b>关闭</b>后不参与 ALM 内查询/召回/索引（可再开启），<b>删除</b>即从 ALM 库移除；宿主同步仅分发副本，不是调用前提。</div>`;
  const filterBarHtml = `<div class="alm-toolbar" id="libFilterBar" style="gap:6px;flex-wrap:wrap">
      <button class="btn ${st.scope === "global" ? "primary" : ""}" data-scope="global">全局级</button>
      <button class="btn ${st.scope === "project" ? "primary" : ""}" data-scope="project">项目级</button>
      <button class="btn ${st.candidates ? "primary" : ""}" data-cand="1">候选池</button>
      <input id="libQ" placeholder="名称 / 描述 / 触发词" value="${esc(st.q)}" style="flex:1 1 220px;min-width:200px">
      <select id="libLevel"><option value="">全部等级</option>${["p0", "p1", "p2"].map((l) => `<option value="${l}" ${st.level === l ? "selected" : ""}>${l.toUpperCase()}</option>`).join("")}</select>
      <select id="libStatus"><option value="">全部状态</option>${["active", "candidate", "rejected", "retired"].map((v) => `<option value="${v}" ${st.status === v ? "selected" : ""}>${v}</option>`).join("")}</select>
      <button class="btn" id="libQuery">查询</button>
      <button class="btn" id="libIndex">生成索引</button>
      <button class="btn primary" id="libAdd" style="margin-left:auto">＋ 添加 Skill</button>
    </div>`;
  const bulkBarHtml = `<div class="alm-toolbar" id="libBulkBar" style="gap:6px;flex-wrap:wrap">
      <button class="btn" id="libSelAll">全选</button>
      <button class="btn" id="libSelInv">反选</button>
      <span id="libSelCount" class="hint">已选 ${selectedCount} 项</span>
      <select id="libBulkAct" class="select" style="min-width:180px">
        <option value="">批量操作…</option>
        <option value="enable">开启（恢复 ALM 可查询）</option>
        <option value="disable">关闭（ALM 内查不到，可再开）</option>
        <option value="sync">同步到宿主（副本）</option>
        <option value="unsync">取消同步</option>
        <option value="archive">归档（压缩可唤出）</option>
        <option value="unarchive">唤出归档（解包恢复）</option>
        <option value="delete">删除（从 ALM 库移除，不可恢复）</option>
        <option value="approve">批准为 P1</option>
        <option value="reject">拒绝</option>
      </select>
      <button class="btn primary" id="libBulkGo">执行批量</button>
      <button class="btn" id="libSyncAll" style="margin-left:auto">同步当前作用域</button>
    </div>`;
  const viewBarHtml = `<div class="alm-toolbar" id="libViewBar" style="gap:6px;flex-wrap:wrap"><button class="btn ${view === "card" ? "primary" : ""}" data-lib-view="card" aria-pressed="${view === "card" ? "true" : "false"}">卡片视图</button><button class="btn ${view === "list" ? "primary" : ""}" data-lib-view="list" aria-pressed="${view === "list" ? "true" : "false"}">列表视图</button><span id="libViewMode" class="hint">当前：${view === "list" ? "列表视图" : "卡片视图"}（两视图同一数据/状态/操作，切换保留勾选）</span></div>`;
  const recallHtml = `<div class="alm-hint" style="margin-top:12px">显式查询测试（只测查询返回，不会自动注入任何会话；关闭/删除的 skill 查不到；P2 不自动召回；P0 常驻索引始终可用）</div>
    <div class="alm-toolbar"><input id="libRecallQ" placeholder="输入本轮用户文本" value="${esc(st.recall)}" style="width:320px"><button class="btn primary" id="libRecallGo">测试召回</button></div>
    <pre id="libRecallOut" class="hint" style="white-space:pre-wrap;max-height:220px;overflow:auto">—</pre>`;
  body.innerHTML = renderSkillLocalLayout({ statsHtml, hintHtml, filterBarHtml, bulkBarHtml, viewBarHtml, cardsHtml: cards, listHtml: rows, view, recallHtml });

  const refresh = () => renderSkillLocalTab(body, st);
  const syncSelCount = () => {
    const names = [...body.querySelectorAll(".skill-check")].filter((b) => b.checked).map((b) => b.dataset.name);
    st.sel = names;
    const el = $("#libSelCount");
    if (el) el.textContent = `已选 ${names.length} 项`;
  };
  body.querySelectorAll("[data-lib-view]").forEach((b) => {
    b.onclick = () => {
      if (localSkillViewOf(st) === b.dataset.libView) return;
      localSkillSwitchView(st, b.dataset.libView);
      refresh();
    };
  });
  body.querySelectorAll("[data-scope]").forEach((b) => {
    b.onclick = () => {
      st.scope = b.dataset.scope === "project" ? "project" : "global";
      st.candidates = false;
      st.sel = [];
      refresh();
    };
  });
  const candBtn = body.querySelector("[data-cand]");
  if (candBtn) {
    candBtn.onclick = () => {
      st.candidates = !st.candidates;
      st.sel = [];
      refresh();
    };
  }
  body.querySelectorAll(".skill-check").forEach((cb) => {
    cb.onchange = () => syncSelCount();
  });
  $("#libSelAll").onclick = () => {
    body.querySelectorAll(".skill-check").forEach((cb) => {
      cb.checked = true;
    });
    syncSelCount();
  };
  $("#libSelInv").onclick = () => {
    body.querySelectorAll(".skill-check").forEach((cb) => {
      cb.checked = !cb.checked;
    });
    syncSelCount();
  };
  $("#libQuery").onclick = () => {
    st.q = $("#libQ").value.trim();
    st.level = $("#libLevel").value;
    st.status = $("#libStatus").value;
    refresh();
  };
  $("#libBulkGo").onclick = async () => {
    const sel = $("#libBulkAct");
    const action = sel.value;
    if (!action) return toast("先选择批量操作", true);
    const ids = [...body.querySelectorAll(".skill-check")].filter((b) => b.checked).map((b) => b.dataset.name);
    if (!ids.length) return toast("先勾选 Skill", true);
    const danger = ["archive", "delete", "disable", "reject", "unsync"].includes(action);
    if (danger) {
      const label = sel.selectedOptions && sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : action;
      const msg =
        action === "delete"
          ? `将从 ALM 库目录与 registry 删除 ${ids.length} 个 Skill：${ids.join("、")}。删除后 ALM 内查不到且不可恢复；不动宿主副本。确认？`
          : action === "disable"
            ? `将关闭 ${ids.length} 个 Skill：${ids.join("、")}。关闭后 ALM 内查询/召回/索引查不到；不删文件、可再开启；不动宿主副本。确认？`
            : action === "archive"
              ? `将把 ${ids.length} 个 Skill 压缩归档到 _archive/global/<category>/<name>.tar.gz（可唤出）：${ids.join("、")}；归档会从库目录与宿主同步副本移除。确认？`
              : `将对 ${ids.length} 个 Skill 执行「${label}」：${ids.join("、")}。确认？`;
      const ok = await warnConfirm("批量操作确认", msg, "执行");
      if (!ok) return;
    }
    try {
      const x = await api("/api/skill-registry/batch", {
        method: "POST",
        body: JSON.stringify({ confirm: true, action, ids }),
      });
      toast(`批量完成：成功 ${x.succeeded || 0} / 失败 ${x.failed || 0}`, (x.failed || 0) > 0);
      st.sel = [];
      refresh();
    } catch (e) {
      toast("批量失败：" + (e.message || e), true);
    }
  };
  $("#libSyncAll").onclick = async () => {
    try {
      const x = await api("/api/skill-registry/sync", {
        method: "POST",
        body: JSON.stringify({ confirm: true, scope: st.scope }),
      });
      const ok = (x.results || []).filter((r2) => r2.ok).length;
      toast(`同步完成：${ok}/${(x.results || []).length}`);
      refresh();
    } catch (e) {
      toast("同步失败：" + (e.message || e), true);
    }
  };
  $("#libIndex").onclick = async () => {
    try {
      const x = await api("/api/skill-registry/index", {
        method: "POST",
        body: JSON.stringify({ confirm: true, scope: st.scope }),
      });
      toast("索引已生成：" + (x.files || []).length + " 个文件");
    } catch (e) {
      toast("生成失败：" + (e.message || e), true);
    }
  };
  $("#libAdd").onclick = () => openSkillLibAdd();
  $("#libRecallGo").onclick = async () => {
    const text = $("#libRecallQ").value.trim();
    st.recall = text;
    if (!text) return toast("先输入文本", true);
    try {
      const x = await api("/api/skill-recall?q=" + encodeURIComponent(text));
      const out = $("#libRecallOut");
      out.textContent = x.items.length
        ? x.items
            .map((it) => `score=${it.score} [P${it.level}] ${it.name}  信号=${(it.signals || []).join("+")}${it.skillDir ? "\n库内目录=" + it.skillDir + (it.scripts && it.scripts.length ? "；脚本=" + it.scripts.join("、") : "") : ""}\n${it.card}`)
            .join("\n\n")
        : "无命中（阈值不足或 skill 已关闭/删除；P0 索引仍常驻）";
    } catch (e) {
      $("#libRecallOut").textContent = "召回失败：" + (e.message || e);
    }
  };
  bindRowMenus(body);
  body.querySelectorAll(".rowMenuList button").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      closeRowMenus();
      const menu = btn.closest(".rowMenu");
      const name = menu.dataset.name;
      const scope = menu.dataset.scope;
      const projectId = menu.dataset.project || "";
      const act = btn.dataset.act;
      if (!act) return;
      try {
        if (act === "edit") return openSkillLibEdit(name, scope, projectId);
        if (act === "preview") {
          const x = await api("/api/skill-registry/get?name=" + encodeURIComponent(name));
          const it = x.item || {};
          const meta = [
            it.enabled === false ? "状态：已关闭（不参与 ALM 查询/召回/索引）" : "",
            it.skillDir ? "库内目录：" + it.skillDir : "",
            it.scripts && it.scripts.length ? "脚本：" + it.scripts.join("、") : "",
            it.callHint ? "调用：" + it.callHint : "",
          ].filter(Boolean).join("\n");
          modal("Skill：" + name, (meta ? `<pre class="hint" style="white-space:pre-wrap">${esc(meta)}</pre>` : "") + `<pre class="skill-preview">${esc(it.text || "")}</pre>`);
          return;
        }
        if (act === "approve") {
          const ev = prompt("P0 需至少 3 条证据（逗号分隔）；P1 留空即可", "");
          if (ev === null) return;
          const payload = { confirm: true, name, level: "p1", scope };
          if (ev && ev.trim()) {
            payload.level = "p0";
            payload.evidence = ev.split(",").map((x) => x.trim()).filter(Boolean);
          }
          await api("/api/skill-registry/approve", { method: "POST", body: JSON.stringify(payload) });
          toast("已批准");
          return refresh();
        }
        if (act === "reject") {
          const ok = await warnConfirm("拒绝候选", `将把「${name}」标记为 rejected（不删除正文，可审计）。`, "拒绝");
          if (!ok) return;
          await api("/api/skill-registry/reject", { method: "POST", body: JSON.stringify({ confirm: true, name, scope }) });
          toast("已拒绝");
          return refresh();
        }
        if (act === "disable" || act === "enable") {
          await api("/api/skill-registry/" + act, {
            method: "POST",
            body: JSON.stringify({ confirm: true, name, scope, projectId: projectId || undefined }),
          });
          toast(act === "enable" ? "已开启（ALM 查询可命中）" : "已关闭（ALM 内查询/召回/索引查不到；宿主副本未动）");
          return refresh();
        }
        if (act === "delete") {
          const ok = await warnConfirm(
            "删除 Skill",
            `将从 ALM 库目录与 registry 删除「${name}」，删除后 ALM 内查不到且不可恢复；不动宿主副本。`,
            "删除",
          );
          if (!ok) return;
          await api("/api/skill-registry/delete", {
            method: "POST",
            body: JSON.stringify({ confirm: true, name, scope, projectId: projectId || undefined }),
          });
          toast("已删除（从 ALM 库移除）");
          return refresh();
        }
        if (act === "retire") {
          const ok = await warnConfirm("退役 Skill", `将把「${name}」移入 _archive 并从宿主同步目录移除；历史版本保留。`, "退役");
          if (!ok) return;
          await api("/api/skill-registry/retire", { method: "POST", body: JSON.stringify({ confirm: true, name, scope }) });
          toast("已退役");
          return refresh();
        }
        if (act === "archive") {
          const ok = await warnConfirm("归档 Skill", `将把「${name}」压缩归档到 _archive/global/<category>/<name>.tar.gz（可唤出），并从宿主同步目录移除。`, "归档");
          if (!ok) return;
          const x = await api("/api/skill-registry/batch", { method: "POST", body: JSON.stringify({ confirm: true, action: "archive", ids: [name] }) });
          toast(x.ok ? "已归档（可唤出）" : "归档失败：" + ((x.results && x.results[0] && x.results[0].error) || ""), !x.ok);
          return refresh();
        }
        if (act === "unarchive") {
          const x = await api("/api/skill-registry/batch", { method: "POST", body: JSON.stringify({ confirm: true, action: "unarchive", ids: [name] }) });
          toast(x.ok ? "已唤出" : "唤出失败：" + ((x.results && x.results[0] && x.results[0].error) || ""), !x.ok);
          return refresh();
        }
        if (act === "forceSync") {
          const x = await api("/api/skill-registry/sync", {
            method: "POST",
            body: JSON.stringify({ confirm: true, name, scope, projectId: menu.dataset.project || undefined, force: true }),
          });
          toast(x.ok ? "已强制同步（旧文件已备份到 _archive/_host-adopt）" : "未同步（请查看返回）", !x.ok);
          return refresh();
        }
        if (act === "sync") {
          const x = await api("/api/skill-registry/sync", {
            method: "POST",
            body: JSON.stringify({ confirm: true, name, scope, projectId: menu.dataset.project || undefined }),
          });
          toast(x.ok ? "已同步" : "未同步（冲突或不可写）", !x.ok);
          return refresh();
        }
        if (act === "unsync") {
          const x = await api("/api/skill-registry/unsync", {
            method: "POST",
            body: JSON.stringify({ confirm: true, name, scope }),
          });
          toast(`已移除 ${(x.removed || []).length}，保留 ${(x.skipped || []).length}`);
          return refresh();
        }
      } catch (e) {
        toast("操作失败：" + (e.message || e), true);
      }
    };
  });
}

// T501：宿主 Skill 卡片/列表双视图共用渲染块已抽到 gui/host-skill-view.js（index.html 在 app.js 之前加载并挂载 globalThis.HostSkillView）

async function renderSkillHostsTab(body, st) {
  const data = await loadHostSkills(false);
  const hosts = data.hosts || {};
  const curHost = st.host && hosts[st.host] ? st.host : "opencode";
  st.host = curHost;
  const items = (data.items || []).filter((x) => x.host === curHost);
  const selSet = new Set(st.hostSel || []);
  const hostBtn = (h) => `<button class="btn ${curHost === h ? "primary" : ""}" data-host-tab="${h}">${h}（${(hosts[h] && hosts[h].count) || 0}）</button>`;
  const view = hostSkillViewOf(st);
  const viewHtml = renderHostSkillView(items, view, selSet);
  let localOpts = "";
  try {
    const lr = await api("/api/skill-registry?scope=global");
    localOpts = (lr.items || [])
      .filter((x) => x.status === "active")
      .map((x) => `<option value="${esc(x.name)}">${esc(x.name)}</option>`)
      .join("");
  } catch {}
  body.innerHTML = `
    <div class="alm-hint">宿主 Skill（只读扫描 6 宿主，30s 缓存 + mtime 失效）：托管=带 .alm-managed.json 的同步副本，可归档/删除；非托管仅可排除同步；hostState 记录 excluded/archived，普通同步不会复活（强制同步/安装会显式解除并记 restoredAt）。</div>
    <div class="alm-toolbar" style="gap:6px;flex-wrap:wrap">${["opencode", "codex", "workbuddy", "pi", "hermes", "loomy"].map(hostBtn).join("")}<button class="btn" id="hostRefresh">刷新宿主列表</button></div>
    <div class="alm-toolbar" style="gap:6px;flex-wrap:wrap"><select id="hostInstallSel" class="select">${localOpts || '<option value="">（本机无 active 技能）</option>'}</select><button class="btn" id="hostInstallBtn">安装本机技能到 ${esc(curHost)}</button></div>
    <div class="alm-toolbar" style="gap:6px;flex-wrap:wrap">
      <button class="btn" id="hostSelAll">全选</button><button class="btn" id="hostSelInv">反选</button><span id="hostSelCount" class="hint">已选 ${items.filter((x) => selSet.has(x.name)).length} 项</span>
      <select id="hostBulkAct" class="select"><option value="">批量操作…</option><option value="import">导入本机</option><option value="archive">归档/删除（仅托管）</option><option value="exclude">排除同步</option><option value="unexclude">取消排除</option></select>
      <button class="btn primary" id="hostBulkGo">执行批量</button>
    </div>
    <div class="alm-toolbar" id="hostViewBar" style="gap:6px;flex-wrap:wrap"><button class="btn ${view === "card" ? "primary" : ""}" data-host-view="card" aria-pressed="${view === "card" ? "true" : "false"}">卡片视图</button><button class="btn ${view === "list" ? "primary" : ""}" data-host-view="list" aria-pressed="${view === "list" ? "true" : "false"}">列表视图</button><span id="hostViewMode" class="hint">当前：${view === "list" ? "列表视图" : "卡片视图"}（两视图同一数据/状态/操作，切换保留勾选）</span></div>
    ${viewHtml}`;
  const refresh = () => renderSkillHostsTab(body, st);
  body.querySelectorAll("[data-host-view]").forEach((b) => {
    b.onclick = () => {
      if (hostSkillViewOf(st) === b.dataset.hostView) return;
      hostSkillSwitchView(st, b.dataset.hostView);
      refresh();
    };
  });
  const syncHostSel = () => {
    const names = [...body.querySelectorAll(".host-skill-check")].filter((c) => c.checked).map((c) => c.dataset.name);
    st.hostSel = names;
    const el = $("#hostSelCount");
    if (el) el.textContent = `已选 ${names.length} 项`;
  };
  body.querySelectorAll("[data-host-tab]").forEach((b) => {
    b.onclick = () => {
      st.host = b.dataset.hostTab;
      st.hostSel = [];
      refresh();
    };
  });
  body.querySelectorAll(".host-skill-check").forEach((c) => (c.onchange = syncHostSel));
  $("#hostSelAll").onclick = () => {
    body.querySelectorAll(".host-skill-check").forEach((c) => (c.checked = true));
    syncHostSel();
  };
  $("#hostSelInv").onclick = () => {
    body.querySelectorAll(".host-skill-check").forEach((c) => (c.checked = !c.checked));
    syncHostSel();
  };
  const doHostAct = async (action, names, category) => {
    if (!names.length) return toast("先勾选 Skill", true);
    const danger = ["archive", "delete", "exclude"].includes(action);
    if (danger) {
      const label = action === "archive" || action === "delete" ? "归档/删除（仅托管）" : "排除同步";
      const ok = await warnConfirm(
        "宿主 Skill 操作",
        `将对 ${curHost} 的 ${names.length} 个 Skill 执行「${label}」：${names.join("、")}。归档会删除宿主目录并压缩到 _archive/hosts/${curHost}/<category>/<name>.tar.gz（可在归档页唤出）；排除同步不删目录。确认？`,
        "执行",
      );
      if (!ok) return;
    }
    try {
      const x = await api("/api/host-skills/action", { method: "POST", body: JSON.stringify({ confirm: true, action, host: curHost, names, ...(category !== undefined ? { category } : {}) }) });
      toast(`完成：成功 ${x.succeeded || 0} / 失败 ${x.failed || 0}`, (x.failed || 0) > 0);
      state.hostSkillsCache = null;
      st.hostSel = [];
      refresh();
    } catch (e) {
      toast("操作失败：" + (e.message || e), true);
    }
  };
  body.querySelectorAll("[data-host-act]").forEach((b) => {
    b.onclick = () => doHostAct(b.dataset.hostAct, [b.dataset.name], b.dataset.category);
  });
  $("#hostBulkGo").onclick = () => {
    const act = $("#hostBulkAct").value;
    if (!act) return toast("先选择批量操作", true);
    const names = [...body.querySelectorAll(".host-skill-check")].filter((c) => c.checked).map((c) => c.dataset.name);
    return doHostAct(act, names);
  };
  $("#hostInstallBtn").onclick = async () => {
    const name = $("#hostInstallSel").value;
    if (!name) return toast("先选择本机技能", true);
    try {
      const x = await api("/api/host-skills/action", { method: "POST", body: JSON.stringify({ confirm: true, action: "install", host: curHost, name }) });
      const r0 = (x.results || [])[0] || {};
      toast(r0.ok ? "已安装到宿主 " + curHost : "安装失败：" + (r0.error || "冲突/不可写"), !r0.ok);
      state.hostSkillsCache = null;
      refresh();
    } catch (e) {
      toast("安装失败：" + (e.message || e), true);
    }
  };
  $("#hostRefresh").onclick = async () => {
    state.hostSkillsCache = null;
    try {
      await loadHostSkills(true);
    } catch {}
    refresh();
  };
}

async function renderSkillArchiveTab(body, st) {
  const data = await loadHostSkills(false);
  const arch = data.archive || {};
  const entries = arch.entries || [];
  const unreg = arch.unregistered || [];
  let retired = [];
  try {
    const lr = await api("/api/skill-registry?scope=global&retired=1");
    retired = (lr.items || []).filter((x) => x.status === "retired");
  } catch {}
  const selSet = new Set(st.archiveSel || []);
  const rows = entries
    .map(
      (e) =>
        `<tr data-arch-host="${esc(e.host)}" data-arch-name="${esc(e.name)}"><td><input type="checkbox" class="archive-check" data-host="${esc(e.host)}" data-name="${esc(e.name)}" ${selSet.has(e.host + "::" + e.name) ? "checked" : ""}></td><td>${esc(e.host)}</td><td>${esc(e.category || "")}</td><td><b>${esc(e.name)}</b></td><td class="mono">${esc(e.archive || "")}</td><td class="mono">${esc(String(e.sha256 || "").slice(0, 12))}</td><td>${esc(String(e.at || "").slice(0, 19).replace("T", " "))}</td><td><button class="btn" data-arch-restore="1" data-host="${esc(e.host)}" data-name="${esc(e.name)}">唤出</button></td></tr>`,
    )
    .join("");
  const unregRows = unreg
    .map((u) => `<tr><td class="mono">${esc(u.path || "")}</td><td>${esc(u.host || "")}</td><td>${Number(u.bytes || 0)}</td></tr>`)
    .join("");
  const retiredRows = retired
    .map(
      (x) =>
        `<tr><td>${esc(x.scope || "global")}</td><td>${esc(x.category || "")}</td><td><b>${esc(x.name)}</b> <span class="pill muted">${esc(x.status)}</span></td><td class="mono">${esc(x.bodyPath || "")}</td><td><button class="btn" data-local-unarchive="${esc(x.name)}">唤出</button></td></tr>`,
    )
    .join("");
  body.innerHTML = `
    <div class="alm-hint">归档（三级目录）：宿主归档在 <span class="mono">_archive/hosts/&lt;host&gt;/&lt;category&gt;/&lt;name&gt;.tar.gz</span>，本机归档在 <span class="mono">_archive/global/&lt;category&gt;/&lt;name&gt;.tar.gz</span>，索引 <span class="mono">_archive/index.json</span>；未登记归档只读列出。</div>
    <div class="alm-toolbar" style="gap:6px;flex-wrap:wrap"><button class="btn" id="archSelAll">全选</button><button class="btn" id="archSelInv">反选</button><span id="archSelCount" class="hint">已选 0 项</span><button class="btn primary" id="archRestoreBatch">批量唤出</button><button class="btn" id="archRefresh">刷新归档</button></div>
    <div class="alm-hint">宿主归档（${entries.length}）</div>
    <table class="alm-table"><thead><tr><th style="width:36px"></th><th>宿主</th><th>分类</th><th>名称</th><th>归档路径</th><th>sha256</th><th>时间</th><th style="width:80px">操作</th></tr></thead><tbody>${rows || '<tr><td colspan="8" style="padding:18px;text-align:center;color:#94a3b8">暂无宿主归档</td></tr>'}</tbody></table>
    <div class="alm-hint" style="margin-top:10px">本机归档 / 退役（${retired.length}）</div>
    <table class="alm-table"><thead><tr><th>作用域</th><th>分类</th><th>名称</th><th>归档路径</th><th style="width:80px">操作</th></tr></thead><tbody>${retiredRows || '<tr><td colspan="5" style="padding:18px;text-align:center;color:#94a3b8">暂无本机归档</td></tr>'}</tbody></table>
    <div class="alm-hint" style="margin-top:10px">未登记归档（只读列出，${unreg.length}）</div>
    <table class="alm-table"><thead><tr><th>路径</th><th>宿主</th><th>字节</th></tr></thead><tbody>${unregRows || '<tr><td colspan="3" style="padding:18px;text-align:center;color:#94a3b8">无未登记归档</td></tr>'}</tbody></table>`;
  const refresh = () => renderSkillArchiveTab(body, st);
  const syncArchCount = () => {
    const n = [...body.querySelectorAll(".archive-check")].filter((c) => c.checked).length;
    const el = $("#archSelCount");
    if (el) el.textContent = `已选 ${n} 项`;
  };
  body.querySelectorAll(".archive-check").forEach((c) => (c.onchange = syncArchCount));
  $("#archSelAll").onclick = () => {
    body.querySelectorAll(".archive-check").forEach((c) => (c.checked = true));
    syncArchCount();
  };
  $("#archSelInv").onclick = () => {
    body.querySelectorAll(".archive-check").forEach((c) => (c.checked = !c.checked));
    syncArchCount();
  };
  $("#archRefresh").onclick = async () => {
    state.hostSkillsCache = null;
    refresh();
  };
  const restoreOne = async (host, name) => {
    try {
      const x = await api("/api/host-skills/action", { method: "POST", body: JSON.stringify({ confirm: true, action: "restore", host, name }) });
      const r0 = (x.results || [])[0] || {};
      toast(r0.ok ? `已唤出 ${name} → ${r0.restoredTo || host}` : "唤出失败：" + (r0.error || ""), !r0.ok);
      state.hostSkillsCache = null;
      refresh();
    } catch (e) {
      toast("唤出失败：" + (e.message || e), true);
    }
  };
  body.querySelectorAll("[data-arch-restore]").forEach((b) => (b.onclick = () => restoreOne(b.dataset.host, b.dataset.name)));
  $("#archRestoreBatch").onclick = async () => {
    const picks = [...body.querySelectorAll(".archive-check")].filter((c) => c.checked).map((c) => ({ host: c.dataset.host, name: c.dataset.name }));
    if (!picks.length) return toast("先勾选宿主归档", true);
    if (!(await warnConfirm("批量唤出", `将唤出 ${picks.length} 个宿主归档：${picks.map((p) => p.host + "/" + p.name).join("、")}。`, "唤出"))) return;
    let ok = 0;
    let bad = 0;
    for (const p of picks) {
      try {
        const x = await api("/api/host-skills/action", { method: "POST", body: JSON.stringify({ confirm: true, action: "restore", host: p.host, name: p.name }) });
        if ((x.results || [])[0] && x.results[0].ok) ok++;
        else bad++;
      } catch {
        bad++;
      }
    }
    toast(`批量唤出：成功 ${ok} / 失败 ${bad}`, bad > 0);
    state.hostSkillsCache = null;
    refresh();
  };
  body.querySelectorAll("[data-local-unarchive]").forEach(
    (b) =>
      (b.onclick = async () => {
        try {
          const x = await api("/api/skill-registry/batch", { method: "POST", body: JSON.stringify({ confirm: true, action: "unarchive", ids: [b.dataset.localUnarchive] }) });
          toast(x.ok ? "已唤出" : "唤出失败：" + ((x.results && x.results[0] && x.results[0].error) || ""), !x.ok);
          refresh();
        } catch (e) {
          toast("唤出失败：" + (e.message || e), true);
        }
      }),
  );
}

async function openSkillLibEdit(name, scope, projectId) {
  let item;
  try {
    const qs = new URLSearchParams({ name });
    if (scope === "project" && projectId) qs.set("projectId", projectId);
    const r = await api("/api/skill-registry/get?" + qs.toString());
    item = r.item || {};
  } catch (e) {
    return toast("读取失败：" + (e.message || e), true);
  }
  let projects = [];
  try {
    const pr = await api("/api/projects");
    projects = pr.items || [];
  } catch {}
  const builtin = item.source === "builtin";
  const curLv = "p" + Number(item.level);
  const lvOpts = [["p0", "P0 铁律"], ["p1", "P1 规律"], ["p2", "P2 候选"]]
    .map(([v, t]) => `<option value="${v}" ${curLv === v ? "selected" : ""}>${t}</option>`).join("");
  const curScope = item.scope === "project" ? "project" : "global";
  const projOpts = projects.map((p) => `<option value="${esc(p.id)}" ${String(item.projectId || "") === String(p.id) ? "selected" : ""}>${esc(p.projectName || p.label || p.id)}（${p.count || 0}）</option>`).join("") || '<option value="">（没有可登记的项目）</option>';
  modal(
    builtin ? "编辑 Skill（内置 → 另存副本）" : "编辑 Skill",
    `<div class="alm-item"><label>名称<input id="libName" style="width:100%" value="${esc(item.name || name)}" ${builtin ? "" : "readonly"}></label>
      ${builtin ? '<div class="alm-hint">内置 skill 不允许直接改写。这里保存会另存为一个新的用户 skill（名称需改），原内置项保持不变。</div>' : ""}
      <label>描述<input id="libDesc" style="width:100%" value="${esc(item.description || "")}"></label>
      <label>触发词（逗号分隔）<input id="libTrig" style="width:100%" value="${esc((item.triggers || []).join(", "))}"></label>
      <div class="alm-grid2"><label>等级<select id="libLvl">${lvOpts}</select></label><label>作用域<select id="libScopeSel"><option value="global" ${curScope === "global" ? "selected" : ""}>全局</option><option value="project" ${curScope === "project" ? "selected" : ""}>项目</option></select></label></div>
      <label id="libProjWrap" style="display:${curScope === "project" ? "" : "none"}">项目<select id="libProj">${projOpts}</select></label>
      <label id="libEvWrap" style="display:${curLv === "p0" ? "" : "none"}">P0 证据（至少 3 条，逗号分隔；每条 ≥3 字）<textarea id="libEv" rows="3" style="width:100%">${esc((item.evidence || []).join(", "))}</textarea></label>
      <label>正文<textarea id="libBody" rows="14" style="width:100%">${esc(item.text || "")}</textarea></label>
      <div class="alm-hint" id="libP0Hint" style="display:none"></div>
      <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" id="libCancel">取消</button><button class="btn primary" id="libSave">${builtin ? "另存为副本" : "保存修改"}</button></div></div>`,
    { wide: true },
  );
  const syncScope = () => {
    $("#libProjWrap").style.display = $("#libScopeSel").value === "project" ? "" : "none";
  };
  const syncLvl = () => {
    const isP0 = $("#libLvl").value === "p0";
    $("#libEvWrap").style.display = isP0 ? "" : "none";
    const sel = $("#libScopeSel");
    if (isP0) { sel.value = "global"; sel.disabled = true; } else sel.disabled = false;
    const hint = $("#libP0Hint");
    if (hint) {
      if (isP0) {
        const t = $("#libBody").value;
        const lines = t.split(/\r?\n/).length;
        const kb = Math.round((new Blob([t]).size / 1024) * 10) / 10;
        hint.style.display = "";
        hint.style.color = lines > 200 || kb > 20 ? "#b91c1c" : "#64748b";
        hint.textContent = `P0 正文限制：≤200 行、≤20KB（当前 ${lines} 行 / ${kb}KB）`;
      } else {
        hint.style.display = "none";
      }
    }
    syncScope();
  };
  $("#libLvl").onchange = syncLvl;
  $("#libScopeSel").onchange = syncScope;
  syncLvl();
  $("#libCancel").onclick = closeModal;
  $("#libSave").onclick = async () => {
    const nm = $("#libName").value.trim();
    const description = $("#libDesc").value.trim();
    const body = $("#libBody").value;
    const triggers = $("#libTrig").value.split(",").map((x) => x.trim()).filter(Boolean);
    const level = $("#libLvl").value;
    const sc = $("#libScopeSel").value;
    const pid = $("#libProj").value;
    const evidence = $("#libEv").value.split(",").map((x) => x.trim()).filter((x) => x.length >= 3);
    if (!nm || !description || !body.trim()) return toast("名称/描述/正文不能为空", true);
    if (builtin && nm === item.name) return toast("内置 skill 不可直接改写；请把名称改成新名字再保存", true);
    if (sc === "project" && !pid) return toast("项目级需要选择一个项目", true);
    if (level === "p0") {
      if (sc !== "global") return toast("P0 只能全局级", true);
      if (triggers.length < 3) return toast("P0 需要至少 3 个触发词", true);
      if (evidence.length < 3) return toast("P0 需要至少 3 条有效证据（每条 ≥3 字）", true);
      const lines = body.split(/\r?\n/).length;
      const kb = new Blob([body]).size / 1024;
      if (lines > 200) return toast("P0 正文 " + lines + " 行，超过 200 行；请精简后再保存", true);
      if (kb > 20) return toast("P0 正文 " + Math.round(kb * 10) / 10 + "KB，超过 20KB；请精简后再保存", true);
    }
    const payload = { confirm: true, name: nm, description, triggers, body, scope: sc };
    payload.fromScope = item.scope === "project" ? "project" : "global";
    payload.fromProjectId = item.projectId || "";
    if (sc === "project") payload.projectId = pid;
    try {
      if (builtin || nm !== item.name) {
        payload.level = level === "p0" ? "p2" : level;
        const added = await api("/api/skill-registry/add", { method: "POST", body: JSON.stringify(payload) });
        if (level === "p0") {
          await api("/api/skill-registry/approve", {
            method: "POST",
            body: JSON.stringify({ confirm: true, name: (added && added.name) || nm, level: "p0", evidence }),
          });
        }
        toast(builtin ? "已另存为副本" + (level === "p0" ? "（P0）" : "") : "已保存为新 Skill");
      } else {
        payload.level = level;
        if (level === "p0") payload.evidence = evidence;
        await api("/api/skill-registry/update", { method: "POST", body: JSON.stringify(payload) });
        toast("已保存修改");
      }
      closeModal();
      showPanel("Skill");
    } catch (e) {
      toast("保存失败：" + (e.message || e), true);
    }
  };
}

function openSkillLibAdd() {
  const scope = (state.skillLib && state.skillLib.scope) || "global";
  modal(
    "添加 Skill",
    `<div class="alm-item"><label>名称<input id="libName" style="width:100%"></label>
      <label>描述<input id="libDesc" style="width:100%"></label>
      <label>触发词（逗号分隔）<input id="libTrig" style="width:100%" placeholder="如：部署,上线流程"></label>
      <label>作用域<select id="libScope"><option value="global" ${scope === "global" ? "selected" : ""}>全局级</option><option value="project" ${scope === "project" ? "selected" : ""}>项目级</option></select></label>
      <label>等级<select id="libLvl"><option value="p1">P1（用户批准）</option><option value="p2">P2（候选）</option></select></label>
      <label>正文<textarea id="libBody" rows="10" style="width:100%" placeholder="# 何时使用&#10;..."></textarea></label>
      <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" id="libCancel">取消</button><button class="btn primary" id="libSave">保存</button></div></div>`,
    { wide: true },
  );
  $("#libCancel").onclick = closeModal;
  $("#libSave").onclick = async () => {
    const payload = {
      confirm: true,
      name: $("#libName").value.trim(),
      description: $("#libDesc").value.trim(),
      triggers: $("#libTrig").value,
      scope: $("#libScope").value,
      level: $("#libLvl").value,
      body: $("#libBody").value,
    };
    if (!payload.name || !payload.description || !payload.body.trim()) return toast("名称/描述/正文不能为空", true);
    try {
      await api("/api/skill-registry/add", { method: "POST", body: JSON.stringify(payload) });
      closeModal();
      toast(payload.level === "p2" ? "已加入候选池" : "已添加并批准 P1");
      showPanel("Skill");
    } catch (e) {
      toast("保存失败：" + (e.message || e), true);
    }
  };
}

async function renderSkillPanel(body) {
  const f = state.skillFilters || (state.skillFilters = { q: "", category: "", scope: "", host: "", status: "" });
  const q = new URLSearchParams();
  for (const k of ["q", "category", "scope", "host", "status"]) if (f[k]) q.set(k, f[k]);
  const r = await api("/api/skills" + (q.toString() ? "?" + q.toString() : ""));
  const s = r.stats || {};
  const facets = r.facets || {};
  const items = r.items || [];
  const sel = state.skillSelected || (state.skillSelected = new Set());
  const sigOf = (g) => `${g.name}|${g.scope}|${g.project || ""}`;
  const liveSigs = new Set(items.map(sigOf));
  for (const k of [...sel]) if (!liveSigs.has(k)) sel.delete(k);
  const hostDist = Object.entries(s.byHost || {}).map(([h, n]) => `${esc(h)} ${n}`).join(" · ") || "—";
  const catDist = Object.entries(s.byCategory || {}).map(([c, n]) => `${esc(c)} ${n}`).join(" · ") || "—";
  const priDist = Object.entries(s.byPriority || {})
    .sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))
    .map(([p, n]) => `${esc(p)} ${n}`)
    .join(" · ") || "—";
  body.innerHTML = `
    <div class="skill-stats">
      <div class="skill-stat"><div class="n">${s.total || 0}</div><div class="l">Skill 总数</div></div>
      <div class="skill-stat"><div class="n" style="color:#15803d">${s.enabled || 0}</div><div class="l">启用</div></div>
      <div class="skill-stat"><div class="n" style="color:#b45309">${s.disabled || 0}</div><div class="l">停用 / 归档</div></div>
      <div class="skill-stat"><div class="n">${s.global || 0}</div><div class="l">跨项目</div></div>
      <div class="skill-stat"><div class="n">${s.project || 0}</div><div class="l">项目内专属</div></div>
      <div class="skill-stat"><div class="n">${Object.keys(s.byHost || {}).length}</div><div class="l">运行时 / 宿主</div></div>
    </div>
    <div class="alm-hint">宿主分布：${hostDist}<br>分类分布：${catDist}<br>优先级分布：${priDist}（P0 最高，P9 最低；铁律/底层规则优先，使用次数越多、宿主覆盖越广越靠前）</div>
    <div class="alm-toolbar">
      <input id="skQ" placeholder="名称 / 描述关键字" value="${esc(f.q)}" style="width:180px">
      <select id="skCat"><option value="">全部分类</option>${(facets.categories || []).map((c) => `<option ${f.category === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      <select id="skScope"><option value="">全部作用域</option><option value="global" ${f.scope === "global" ? "selected" : ""}>跨项目</option><option value="project" ${f.scope === "project" ? "selected" : ""}>项目内专属</option></select>
      <select id="skHost"><option value="">全部宿主</option>${(facets.hosts || []).map((h) => `<option ${f.host === h ? "selected" : ""}>${esc(h)}</option>`).join("")}</select>
      <select id="skStatus"><option value="">全部状态</option><option value="enabled" ${f.status === "enabled" ? "selected" : ""}>启用</option><option value="disabled" ${f.status === "disabled" ? "selected" : ""}>停用</option></select>
      <button class="btn" id="skQuery">查询</button>
      <button class="btn" id="skReset">重置</button>
      <span class="pill muted" id="skSelCount">已选 ${sel.size}</span>
      <select id="skBulkAct"><option value="">批量操作</option><option value="disable">停用</option><option value="enable">启用</option><option value="delete">删除</option><option value="move">移动归属</option></select>
      <button class="btn" id="skBulkGo">执行</button>
      <button class="btn primary" id="skAdd" style="margin-left:auto">＋ 添加 Skill</button>
    </div>
    <table class="alm-table"><thead><tr>
      <th style="width:34px" class="pick"><input id="skChkAll" type="checkbox" title="全选当前结果"></th>
      <th style="width:44px">序号</th><th>名称</th><th style="width:86px">分类</th><th style="width:92px">作用域</th><th style="width:66px">优先级</th><th style="width:104px">宿主</th><th style="width:92px">操作</th>
    </tr></thead><tbody>
      ${items.length ? items.map((g, i) => {
        const k = g.name + "|" + g.scope + "|" + (g.project || "");
        return `<tr data-sig="${esc(k)}">
        <td class="pick"><input type="checkbox" class="skChk" data-sig="${esc(k)}" ${sel.has(k) ? "checked" : ""}></td>
        <td style="color:#94a3b8">${i + 1}</td>
        <td><div class="skill-name" title="${esc(g.name)}">${esc(g.name)}</div><div class="skill-sub" title="${esc(g.description || "")}">${esc(g.description || "（无描述）")}</div></td>
        <td><span class="pill info">${esc(g.category || "未分类")}</span></td>
        <td>${g.scope === "project" ? `<span class="pill warn">项目：${esc(g.project || "?")}</span>` : '<span class="pill muted">跨项目</span>'}</td>
        <td><span class="pri p${g.priority}" title="使用 ${g.usage || 0} 次 · ${g.prioritySource === "manual" ? "手动锁定" : "自动分层"}">P${g.priority}</span><span style="font-size:9px;color:#94a3b8;margin-left:3px">${g.usage || 0}次</span></td>
        <td>${(g.hosts || []).map((h) => `<span class="pill muted" style="font-size:9.5px;padding:1px 5px;margin:1px 2px 0 0">${esc(h)}</span>`).join("")}</td>
        <td class="ops">
          <select class="rowAct skAct" data-si="${i}" title="选择操作后立即执行">
            <option value="">操作</option>
            <option value="preview">预览</option>
            <option value="edit">编辑</option>
            <option value="toggle">${g.archived ? "启用" : "停用"}</option>
            <option value="move">移动归属</option>
            <option value="del">删除</option>
          </select>
        </td>
      </tr>`; }).join("") : '<tr><td colspan="8" style="padding:26px;text-align:center;color:#94a3b8">没有匹配的 Skill</td></tr>'}
    </tbody></table>
    <div class="alm-hint" style="margin-top:8px">共 ${r.total || 0} 个；作用域由 skill 所在根目录判定：宿主全局目录 = 跨项目，项目目录下的 .opencode/.claude/.codex 技能 = 项目内专属。</div>`;
  const syncSel = () => {
    const el = document.getElementById("skSelCount");
    if (el) el.textContent = "已选 " + sel.size;
    const all = document.getElementById("skChkAll");
    if (all) {
      all.checked = items.length > 0 && items.every((g) => sel.has(sigOf(g)));
      all.indeterminate = sel.size > 0 && !all.checked;
    }
  };
  syncSel();
  $("#skChkAll").onchange = (e) => {
    for (const g of items) {
      if (e.target.checked) sel.add(sigOf(g));
      else sel.delete(sigOf(g));
    }
    body.querySelectorAll(".skChk").forEach((c) => (c.checked = e.target.checked));
    syncSel();
  };
  body.querySelectorAll(".skChk").forEach((c) => (c.onchange = () => {
    if (c.checked) sel.add(c.dataset.sig);
    else sel.delete(c.dataset.sig);
    syncSel();
  }));
  const readFilters = () => {
    f.q = $("#skQ").value.trim();
    f.category = $("#skCat").value;
    f.scope = $("#skScope").value;
    f.host = $("#skHost").value;
    f.status = $("#skStatus").value;
  };
  $("#skQuery").onclick = () => { readFilters(); sel.clear(); renderSkillPanel(body); };
  $("#skReset").onclick = () => { state.skillFilters = { q: "", category: "", scope: "", host: "", status: "" }; sel.clear(); renderSkillPanel(body); };
  $("#skAdd").onclick = () => openSkillForm(null);
  body.querySelectorAll(".skAct").forEach((b) => (b.onchange = async () => {
    const item = items[Number(b.dataset.si)];
    const act = b.value;
    b.value = "";
    if (!item || !act) return;
    if (act === "preview") return openSkillPreview(item);
    if (act === "edit") return openSkillForm(item);
    if (act === "move") return openSkillMove(item);
    if (act === "toggle") {
      await api("/api/skills/toggle", { method: "POST", body: JSON.stringify({ name: item.name, scope: item.scope, project: item.project || "", enabled: item.archived }) });
      toast(item.archived ? "已启用" : "已停用（归档到 _archive）");
      return renderSkillPanel(body);
    }
    if (act === "del") {
      const ok = await warnConfirm("删除 Skill", `将把「${item.name}」从所有宿主归档到 _archive（不是永久删除，可在“停用”列表恢复）。`, "归档删除");
      if (!ok) return;
      await api("/api/skills/delete", { method: "POST", body: JSON.stringify({ name: item.name, scope: item.scope, project: item.project || "" }) });
      toast("已归档删除");
      sel.clear();
      return renderSkillPanel(body);
    }
  }));
  $("#skBulkGo").onclick = async () => {
    const act = $("#skBulkAct").value;
    const chosen = items.filter((g) => sel.has(sigOf(g)));
    if (!chosen.length) return toast("先勾选 Skill", true);
    if (!act) return toast("先选择批量操作", true);
    if (act === "move") return openSkillBulkMove(chosen);
    if (act === "delete") {
      const go = await warnConfirm("批量删除 Skill", `将把选中的 ${chosen.length} 个 Skill 从所有宿主归档到 _archive。`, `归档删除 ${chosen.length} 个`);
      if (!go) return;
    }
    let ok = 0;
    let fail = 0;
    let skipped = 0;
    for (const g of chosen) {
      try {
        if (act === "delete") {
          await api("/api/skills/delete", { method: "POST", body: JSON.stringify({ name: g.name, scope: g.scope, project: g.project || "" }) });
        } else if (act === "disable" || act === "enable") {
          if (act === "disable" && g.archived) { skipped += 1; continue; }
          if (act === "enable" && !g.archived) { skipped += 1; continue; }
          await api("/api/skills/toggle", { method: "POST", body: JSON.stringify({ name: g.name, scope: g.scope, project: g.project || "", enabled: act === "enable" }) });
        }
        ok += 1;
      } catch {
        fail += 1;
      }
    }
    sel.clear();
    toast(`批量完成 ${ok} 个${skipped ? `，跳过 ${skipped}` : ""}${fail ? `，失败 ${fail}` : ""}`, fail > 0);
    renderSkillPanel(body);
  };
}

async function renderMcpPanel(body) {
  const st = state.mcpPanel || (state.mcpPanel = { tab: "plugins", pluginLatest: {} });
  if (!st.tab) st.tab = "plugins";
  body.innerHTML = `<div class="alm-toolbar" id="mcpTabs" style="gap:6px;flex-wrap:wrap">${[["plugins", "插件"], ["market", "插件市场"]].map(([k, l]) => `<button class="btn ${st.tab === k ? "primary" : ""}" data-mcp-tab="${k}">${l}</button>`).join("")}</div><div id="mcpTabBody"></div>`;
  body.querySelectorAll("[data-mcp-tab]").forEach((b) => { b.onclick = () => { st.tab = b.dataset.mcpTab; renderMcpPanel(body); }; });
  const tabBody = body.querySelector("#mcpTabBody");
  if (!tabBody) return;
  if (state.mcpTimer) { clearInterval(state.mcpTimer); state.mcpTimer = 0; }
  if (st.tab === "market") return renderPluginMarketTab(tabBody, st);
  return renderMcpPluginTab(tabBody);
}

async function renderMcpPluginTab(body) {
  const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];
  const paint = async () => {
    const r = await api("/api/mcp-plugins");
    const items = r.items || [];
    const cards = items.length
      ? items.map((p) => {
          const agents = p.agents || {};
          const rows = HOSTS.map((h) => {
            const a = agents[h] || {};
            return `<label style="display:inline-flex;align-items:center;gap:4px;margin:2px 8px 2px 0;font-size:11px"><input type="checkbox" class="mcpAgent" data-id="${esc(p.id)}" data-agent="${esc(h)}" ${a.enabled ? "checked" : ""}> ${esc(h)} <span class="pill muted" style="font-size:9px">${esc(a.status || "")}</span></label>`;
          }).join("");
          return `<div class="alm-item" style="margin-bottom:10px" data-id="${esc(p.id)}">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>${esc(p.name || p.id)}</b><span class="pill info">${esc(p.version || "")}</span><span class="pill muted">${esc(p.manifest && p.manifest.transport || "")}</span><span class="pill muted">${esc(p.manifest && p.manifest.url || (p.manifest && p.manifest.stdio ? "stdio" : ""))}</span><span class="pill ${p.lastHealth === "healthy" ? "ok" : "muted"}">${esc(p.lastHealth || "unknown")}</span><span class="pill muted">skill: ${esc(p.skill && p.skill.status || "none")}${p.skill && p.skill.skipped ? " / " + esc(p.skill.skipped) : ""}${p.skill && p.skill.pendingUpdate ? " / 待更新" : ""}</span>${p.installer && p.installer.ok === false ? '<span class="pill" style="background:#fee2e2;color:#b91c1c">installer 失败</span>' : ""}</div>
            <p class="mono" style="margin:6px 0">${esc(p.sourceDir || "")}${p.managed === false ? "（接管，不复制）" : ""}</p>
            <label style="display:inline-flex;align-items:center;gap:4px;margin:4px 12px 4px 0"><input type="checkbox" class="mcpAuto" data-id="${esc(p.id)}" ${(p.serviceEnabled ?? p.autostart) ? "checked" : ""}> 托管运行（保护）${p.pausedByUser ? "·已暂停" : ""}</label>
            <div class="alm-hint">健康：${esc((p.health && p.health.state) || p.lastHealth || "unknown")} · ready=${p.health && p.health.ready ? "true" : "false"}${p.guard && p.guard.state ? " · guard=" + esc(p.guard.state) : ""}${p.health && p.health.lastError ? " · " + esc(p.health.lastError) : ""}</div>
            <div style="margin:6px 0">${rows}</div>
            <div class="alm-actions"><button class="btn" data-act="apply" data-id="${esc(p.id)}">应用勾选</button><button class="btn" data-act="start" data-id="${esc(p.id)}">启动</button><button class="btn" data-act="stop" data-id="${esc(p.id)}">停止</button><button class="btn" data-act="probe" data-id="${esc(p.id)}">刷新健康</button><button class="btn" data-act="rollback" data-id="${esc(p.id)}" ${p.rollback ? "" : "disabled title=\"没有可回滚的上一版本\""}>回滚到上一版本</button><button class="btn" data-act="log" data-id="${esc(p.id)}">日志</button><button class="btn danger" data-act="uninstall" data-id="${esc(p.id)}">卸载</button></div>
          </div>`;
        }).join("")
      : '<div class="alm-item">尚未登记 MCP 插件。选择插件目录后识别/安装。</div>';
    const agentChecks = HOSTS.map((h) => `<label style="margin-right:10px"><input type="checkbox" class="mcpInstAgent" value="${h}"> ${h}</label>`).join("");
    body.innerHTML = `
      <div class="alm-item"><b>MCP 插件总开关</b><p>全局关闭会停止当前由 ALM 托管且运行中的插件实例（不杀手动外部进程）；单插件托管开关保留待重开恢复。</p><label><input type="checkbox" id="mcpEnabled" ${r.enabled ? "checked" : ""}> 启用 MCP 插件体系</label></div>
      <div class="alm-item"><b>安装/接管</b><p>选择本地插件目录或 ZIP 包（如 plugin-glm 0.9.0）。ZIP 自动解压到 ~/.agent-memory/mcp-plugins 并纳入管理；已知插件先执行自身安装器。安装前先展示 dry-run 计划（含 blockers/变更），确认后才执行。</p>
        <div class="alm-actions" style="margin-bottom:8px"><button class="btn primary" id="mcpGithubBtn2">获取 GitHub 最新版</button><span class="alm-hint">仅白名单 Chenxg-2024/plugin-glm；下载后需安装，不等于可运行</span></div>
        <div class="alm-actions"><input id="mcpDir" placeholder="插件目录或 ZIP 路径" style="min-width:360px"><button class="btn" id="mcpDetect">识别</button><button class="btn primary" id="mcpInstall">安装</button></div>
        <div class="alm-actions" style="margin-top:8px"><input id="mcpHash" placeholder="可选：发布页 SHA-256（建议粘贴）" style="min-width:260px"><input type="file" id="mcpZip" accept=".zip"><button class="btn primary" id="mcpZipInstall">上传 ZIP 并安装</button></div>
        <label style="display:block;margin-top:6px"><input type="checkbox" id="mcpAdopt"> 仅接管（不复制到受管目录）</label>
        <label style="display:block;margin-top:4px"><input type="checkbox" id="mcpAutoInstall"> 安装后开启托管运行（保护）并启动</label>
        <div style="margin-top:6px">${agentChecks}</div>
        <pre id="mcpDetectOut" class="alm-log" style="margin-top:8px;display:none"></pre>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin:10px 0"><b>已登记插件</b><button class="btn" id="mcpRefresh">刷新</button></div>
      <div id="mcpList">${cards}</div>
      <pre id="mcpLog" class="alm-log" style="display:none;margin-top:10px"></pre>`;
    if ($("#mcpGithubBtn2")) $("#mcpGithubBtn2").onclick = openGithubLatestPanel;
    if ($("#mcpEnabled")) $("#mcpEnabled").onchange = async () => {
      const want = $("#mcpEnabled").checked;
      if (!want) {
        const ok = await warnConfirm("关闭 MCP 插件总开关", "关闭后将停止当前由 ALM 托管且运行中的插件实例（不杀手动外部进程）；各插件托管开关 serviceEnabled 保留。确认关闭？", "关闭总开关");
        if (!ok) { $("#mcpEnabled").checked = true; return; }
      }
      try {
        await api("/api/mcp-plugins/enabled", { method: "POST", body: JSON.stringify({ enabled: want, confirm: true }) });
        toast("MCP 插件总开关已保存");
      } catch (e) { $("#mcpEnabled").checked = !want; toast("保存失败：" + (e.message || e), true); }
    };
    if ($("#mcpRefresh")) $("#mcpRefresh").onclick = paint;
    if ($("#mcpDetect")) $("#mcpDetect").onclick = async () => {
      try {
        const d = await api("/api/mcp-plugins/detect", { method: "POST", body: JSON.stringify({ dir: $("#mcpDir").value.trim() }) });
        const out = $("#mcpDetectOut");
        out.style.display = "block";
        out.textContent = JSON.stringify(d.detected, null, 2);
      } catch (e) { toast("识别失败：" + e.message, true); }
    };
    if ($("#mcpInstall")) $("#mcpInstall").onclick = async () => {
      const dir = $("#mcpDir").value.trim();
      if (!dir) return toast("请填写插件目录或 ZIP 路径", true);
      const agents = [...document.querySelectorAll(".mcpInstAgent:checked")].map((x) => x.value);
      try {
        const payload = { dir, agents, autostart: $("#mcpAutoInstall").checked, adopt: $("#mcpAdopt").checked, hash: ($("#mcpHash") ? $("#mcpHash").value.trim() : "") };
        const pre = await api("/api/mcp-plugins/install", { method: "POST", body: JSON.stringify({ ...payload, dryRun: true }) });
        const out = $("#mcpDetectOut");
        if (out) { out.style.display = "block"; out.textContent = JSON.stringify(pre, null, 2); }
        if (!pre.ok) {
          const msg = pre.error || (pre.blockers && pre.blockers[0] && (pre.blockers[0].code + ": " + pre.blockers[0].message)) || "预检未通过";
          return toast("安装预检失败：" + msg, true);
        }
        const planText = JSON.stringify(pre.would || pre, null, 2);
        if (!confirm("安装/接管 dry-run 计划：\n" + dir + "\n启用宿主：" + (agents.join(",") || "无") + "\n\n" + planText.slice(0, 2400) + "\n\n确认执行？")) return;
        const r = await api("/api/mcp-plugins/install", { method: "POST", body: JSON.stringify({ ...payload, confirm: true }) });
        toast("已安装 " + r.id + " " + (r.version || "") + "，启用 " + (r.enabled || []).join(","));
        paint();
      } catch (e) { toast("安装失败：" + e.message, true); }
    };
    if ($("#mcpZipInstall")) $("#mcpZipInstall").onclick = async () => {
      const file = $("#mcpZip").files && $("#mcpZip").files[0];
      if (!file) return toast("请选择一个 ZIP 包", true);
      const agents = [...document.querySelectorAll(".mcpInstAgent:checked")].map((x) => x.value);
      if (!confirm("将上传并安装 ZIP：" + file.name + "\n启用宿主：" + (agents.join(",") || "无") + "\n\n自动解压到 ~/.agent-memory/mcp-plugins 并纳入管理，确认？")) return;
      try {
        const qs = new URLSearchParams({ agents: agents.join(","), autostart: $("#mcpAutoInstall").checked ? "1" : "0", confirm: "1" });
        let computed = "";
        try {
          const buf = await file.arrayBuffer();
          const dig = await crypto.subtle.digest("SHA-256", buf);
          computed = [...new Uint8Array(dig)].map((b) => b.toString(16).padStart(2, "0")).join("");
        } catch {}
        const userHash = ($("#mcpHash").value || "").trim().toLowerCase();
        qs.set("hash", userHash || computed);
        const headers = Object.assign({ "content-type": "application/zip" }, ALM_TOKEN ? { authorization: "Bearer " + ALM_TOKEN } : {});
        const res = await fetch("/api/mcp-plugins/upload?" + qs.toString(), { method: "POST", headers, body: file });
        const r = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
        if (!res.ok || r.ok === false) throw new Error(r.error || "HTTP " + res.status);
        toast("已安装 " + r.id + " " + (r.version || "") + "，启用 " + (r.enabled || []).join(","));
        paint();
      } catch (e) { toast("ZIP 安装失败：" + e.message, true); }
    };
    body.querySelectorAll(".mcpAuto").forEach((el) => (el.onchange = async () => {
      if (!el.checked) {
        const ok = await warnConfirm("关闭托管运行（保护）", "关闭将立即停止该插件由 ALM 管理的运行实例，并拒绝 ALM 各入口再次启动；用户手动脚本仍可运行但不受保护。确认关闭？", "关闭托管");
        if (!ok) { el.checked = true; return; }
      }
      try {
        const r = await api("/api/mcp-plugins/autostart", { method: "POST", body: JSON.stringify({ id: el.dataset.id, enabled: el.checked, confirm: true }) });
        if (!r.ok) toast(r.error || "切换失败", true);
        else toast("托管运行开关已保存");
      } catch (e) { toast("切换失败：" + (e.message || e), true); }
      paint();
    }));
    body.querySelectorAll("[data-act]").forEach((btn) => (btn.onclick = async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      try {
        if (act === "apply") {
          const agents = {};
          body.querySelectorAll('.mcpAgent[data-id="' + CSS.escape(id) + '"]').forEach((x) => (agents[x.dataset.agent] = x.checked));
          const r = await api("/api/mcp-plugins/agents", { method: "POST", body: JSON.stringify({ id, agents, confirm: true }) });
          const bad = Object.entries(r.results || {}).filter(([, v]) => v && v.ok === false);
          toast(bad.length ? "部分宿主失败：" + bad.map(([k]) => k).join(",") : "已应用", bad.length > 0);
        } else if (act === "start" || act === "stop") {
          if (act === "stop" && !(await warnConfirm("暂停托管运行", "停止后该插件进入用户暂停（pausedByUser）状态，Guardian 不再自动拉起；重新启动会恢复托管保护。继续？", "停止"))) return;
          const r = await api("/api/mcp-plugins/" + act, { method: "POST", body: JSON.stringify({ id, confirm: true }) });
          toast(act + "：" + (r.ok ? "OK" : r.error));
        } else if (act === "probe") {
          const r = await api("/api/mcp-plugins/probe", { method: "POST", body: JSON.stringify({ id, deep: false }) });
          modal("健康探测：" + esc(id), '<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">' + esc(JSON.stringify({ state: r.state, checks: r.checks, health: r.health }, null, 2)) + '</pre>', { wide: true });
        } else if (act === "rollback") {
          const p = (items || []).find((x) => x.id === id) || {};
          const pre = await api("/api/mcp-plugins/rollback", { method: "POST", body: JSON.stringify({ id, dryRun: true, restoreConfig: false }) });
          if (!pre.ok) return toast("回滚预检失败：" + (pre.error || (pre.blockers && pre.blockers[0] && pre.blockers[0].message) || ""), true);
          const ok = await warnConfirm("回滚到上一版本", `将停止运行实例并把 ${id} 从 ${pre.fromVersion || p.version || ""} 回滚到 ${pre.toVersion || "上一版本"}；当前 config.json 与 output/ 默认保留带入旧版，当前版本成为新的 1 份回滚备份。继续？`, "回滚");
          if (!ok) return;
          const r = await api("/api/mcp-plugins/rollback", { method: "POST", body: JSON.stringify({ id, confirm: true, restoreConfig: false }) });
          toast(r.ok ? "已回滚到 " + (r.toVersion || "") : "回滚失败：" + (r.error || ""), !r.ok);
        } else if (act === "uninstall") {
          if (!confirm("卸载 " + id + "？将移除宿主配置、retire skill，受管目录归档。")) return;
          const r = await api("/api/mcp-plugins/uninstall", { method: "POST", body: JSON.stringify({ id, confirm: true }) });
          toast(r.ok ? "已卸载" : "卸载失败：" + r.error);
        } else if (act === "log") {
          const r = await api("/api/mcp-plugins/log?lines=120");
          const el = $("#mcpLog");
          el.style.display = "block";
          el.textContent = (r.lines || []).join("\n") || "(暂无日志)";
        }
        if (act !== "log" && act !== "probe") paint();
      } catch (e) { toast("操作失败：" + e.message, true); }
    }));
  };
  await paint();
  if (state.mcpTimer) clearInterval(state.mcpTimer);
  state.mcpTimer = setInterval(() => {
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    if (document.querySelector("#mcpList")) paint().catch(() => {});
    else { clearInterval(state.mcpTimer); state.mcpTimer = 0; }
  }, 5000);
}

function pluginMarketCardHtml(x) {
  const inst = x.installed || null;
  const icon = esc(String(x.id || x.repo || "?").slice(0, 1).toUpperCase());
  const badge = x.official ? '<span class="pill ok">官方</span>' : '<span class="pill warn">第三方</span>';
  const ver = inst && inst.version ? `<span class="pill info">已安装 ${esc(inst.version)}</span>` : '<span class="pill muted">未安装</span>';
  return `<div class="market-plugin-card" style="border:1px solid #e2e8f0;border-radius:10px;padding:12px;background:#fff;display:flex;flex-direction:column;gap:6px" data-pm-repo="${esc(x.repo)}">
    <div style="display:flex;gap:8px;align-items:center"><div style="width:34px;height:34px;border-radius:8px;background:#ecfeff;color:#0e7490;display:flex;align-items:center;justify-content:center;font-weight:700">${icon}</div><div style="min-width:0"><div style="font-weight:600;word-break:break-all">${esc(x.repo)}</div><div class="alm-hint" style="margin:0">MCP 插件仓库 · GitHub Release 安装/更新</div></div></div>
    <div style="display:flex;gap:4px;flex-wrap:wrap">${badge} ${ver}${x.official ? "" : ' <span class="pill warn">需勾选信任确认</span>'}</div>
    <div class="alm-actions"><button class="btn" data-pm-check="${esc(x.repo)}">检查最新</button><button class="btn primary" data-pm-install="${esc(x.repo)}">安装/更新</button><button class="btn" data-pm-rollback="${esc(x.id || "")}" ${inst ? "" : "disabled"}>回滚</button><button class="btn danger" data-pm-uninstall="${esc(x.id || "")}" ${inst ? "" : "disabled"}>卸载</button></div>
    <div class="alm-hint" data-pm-status="${esc(x.repo)}">未检查最新版本</div>
  </div>`;
}

async function renderPluginMarketTab(body, st) {
  body.innerHTML = '<div class="alm-item"><div class="alm-hint">加载插件市场骨架…</div></div>';
  let r;
  try {
    r = await api("/api/market/plugins");
  } catch (e) {
    body.innerHTML = `<div class="alm-hint">插件市场加载失败：${esc(e.message || e)}</div>`;
    return;
  }
  const repos = r.repos || [];
  const installed = r.installed || [];
  body.innerHTML = `<div class="alm-item"><b>插件市场仓库（pluginRepos 白名单）</b><p class="alm-hint">可填 GitHub repo（owner/repo 或 https://github.com/owner/repo）；下载/安装/更新/回滚/卸载复用 mcp-plugins/github 接口（jobs 轮询）。第三方仓库需勾选信任确认；默认仅官方 Chenxg-2024/plugin-glm。测试/检查/安装才联网。</p>
    <div class="alm-toolbar" style="gap:6px;flex-wrap:wrap"><input id="marketPluginRepoUrl" placeholder="owner/repo 或 https://github.com/owner/repo" style="min-width:300px"><button class="btn primary" id="marketPluginRepoAdd">添加仓库</button><span class="alm-hint">已安装：${esc(installed.map((x) => x.id + "@" + x.version).join(", ") || "无")}</span></div>
    <div id="marketPluginRepos" class="alm-hint" style="margin-top:6px">${esc(repos.map((x) => x.repo).join(" · "))}</div></div>
    <div class="market-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px">${repos.map(pluginMarketCardHtml).join("")}</div>`;
  const reload = () => renderPluginMarketTab(body, st);
  const pollJob = (jobId) => {
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const jr = await api("/api/mcp-plugins/github/jobs/" + encodeURIComponent(jobId));
        const job = jr.job || {};
        if (job.status === "done") {
          clearInterval(timer);
          toast(`插件安装完成：${(job.result && job.result.id) || ""} ${(job.result && job.result.version) || ""}`);
          reload();
        } else if (job.status === "failed" || tries > 80) {
          clearInterval(timer);
          toast("插件安装失败：" + (job.error || "超时"), true);
          reload();
        }
      } catch {
        if (tries > 6) {
          clearInterval(timer);
          reload();
        }
      }
    }, 1200);
  };
  const addBtn = body.querySelector("#marketPluginRepoAdd");
  if (addBtn) addBtn.onclick = async () => {
    const raw = String($("#marketPluginRepoUrl").value || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    if (!raw) return toast("请填写插件仓库 owner/repo", true);
    const next = repos.map((x) => x.repo);
    if (!next.some((x) => x.toLowerCase() === raw.toLowerCase())) next.push(raw);
    try {
      await api("/api/market/plugins/repos", { method: "POST", body: JSON.stringify({ confirm: true, pluginRepos: next }) });
      toast("插件仓库已保存");
      await reload();
    } catch (e) { toast("保存失败：" + (e.message || e), true); }
  };
  body.querySelectorAll("[data-pm-check]").forEach((b) => (b.onclick = async () => {
    const repo = b.dataset.pmCheck;
    const el = body.querySelector('[data-pm-status="' + CSS.escape(repo) + '"]');
    if (el) el.textContent = "检查中…";
    try {
      const lr = await api("/api/mcp-plugins/github/latest?repo=" + encodeURIComponent(repo) + "&refresh=1");
      st.pluginLatest = st.pluginLatest || {};
      st.pluginLatest[repo] = lr;
      if (el) el.textContent = `最新 ${(lr.latest && lr.latest.tag) || ""} · 已装 ${(lr.installed && lr.installed.version) || "未安装"} · 可更新 ${lr.updateAvailable ? "是" : "否"}${lr.downgradeBlocked ? " · 已装更高版本禁止降级" : ""}`;
    } catch (e) {
      if (el) el.textContent = "检查失败：" + (e.message || e);
      toast("检查失败：" + (e.message || e), true);
    }
  }));
  body.querySelectorAll("[data-pm-install]").forEach((b) => (b.onclick = async () => {
    const repo = b.dataset.pmInstall;
    const meta = repos.find((x) => x.repo === repo) || {};
    if (!confirm(`从 ${repo} 下载并安装/更新 MCP 插件？将写宿主配置并可能运行插件安装器；确认继续？`)) return;
    try {
      let lr = (st.pluginLatest || {})[repo];
      if (!lr) {
        lr = await api("/api/mcp-plugins/github/latest?repo=" + encodeURIComponent(repo));
        st.pluginLatest = st.pluginLatest || {};
        st.pluginLatest[repo] = lr;
      }
      const srcKind = lr.latest && lr.latest.source && lr.latest.source.kind;
      const j = await api("/api/mcp-plugins/github/install", { method: "POST", body: JSON.stringify({ confirm: true, repo, agents: ["opencode"], nonce: lr.nonce, trustThirdParty: !meta.official, allowZipball: srcKind === "zipball" }) });
      if (!j.jobId) throw new Error(j.error || "没有返回 jobId");
      toast("已提交插件安装任务");
      pollJob(j.jobId);
    } catch (e) { toast("安装失败：" + (e.message || e), true); }
  }));
  body.querySelectorAll("[data-pm-rollback]").forEach((b) => (b.onclick = async () => {
    const id = b.dataset.pmRollback;
    if (!id || !confirm(`回滚插件 ${id} 到上一版本？当前 config.json/output 默认保留带入旧版。`)) return;
    try {
      const pre = await api("/api/mcp-plugins/rollback", { method: "POST", body: JSON.stringify({ id, dryRun: true, restoreConfig: false }) });
      if (!pre.ok) return toast("回滚预检失败：" + (pre.error || ""), true);
      const rr = await api("/api/mcp-plugins/rollback", { method: "POST", body: JSON.stringify({ id, confirm: true, restoreConfig: false }) });
      toast(rr.ok ? "已回滚到 " + (rr.toVersion || "") : "回滚失败：" + (rr.error || ""), !rr.ok);
      await reload();
    } catch (e) { toast("回滚失败：" + (e.message || e), true); }
  }));
  body.querySelectorAll("[data-pm-uninstall]").forEach((b) => (b.onclick = async () => {
    const id = b.dataset.pmUninstall;
    if (!id || !confirm(`卸载插件 ${id}？将移除宿主配置、retire skill，受管目录归档。`)) return;
    try {
      const rr = await api("/api/mcp-plugins/uninstall", { method: "POST", body: JSON.stringify({ id, confirm: true }) });
      toast(rr.ok ? "已卸载" : "卸载失败：" + (rr.error || ""), !rr.ok);
      await reload();
    } catch (e) { toast("卸载失败：" + (e.message || e), true); }
  }));
}

function attachTabsForPanel(name, body) {
  const sys = [["垃圾清理", "垃圾清理"], ["参数配置", "参数配置"], ["巡检", "巡检任务"], ["自检 / 修复", "自检修复"], ["插件管理", "插件设置"]];
  const logs = [["日志", "操作日志"], ["日志治理", "日志治理"]];
  const group = sys.some(([n]) => n === name) ? sys : logs.some(([n]) => n === name) ? logs : null;
  if (!group || !body) return;
  const tabs = `<div class="alm-tabs alm-panel-tabs">${group.map(([n, label]) => `<button data-goto="${esc(n)}" class="${n === name ? "on" : ""}">${esc(label)}</button>`).join("")}</div>`;
  body.insertAdjacentHTML("afterbegin", tabs);
  body.querySelectorAll("[data-goto]").forEach((b) => (b.onclick = () => showPanel(b.dataset.goto)));
}

async function renderSweepPanel(body) {
  const nowFn = () => ((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now());
  const t0 = nowFn();
  const tpl = document.getElementById("sweepTpl");
  body.innerHTML = tpl ? tpl.innerHTML : '<div class="alm-item">垃圾清理模板缺失</div>';
  const deep = $("#sweepDryDeep");
  if (deep) deep.onclick = async () => {
    const box = $("#sweepResult");
    if (box) box.textContent = "深度预演中…";
    try {
      const r = await api("/api/sweep/run", { method: "POST", body: JSON.stringify({ confirm: true, dryRun: true, mode: "deep" }) });
      if (box) box.textContent = r.queued ? "已排队，稍后刷新状态" : `深度预演：扫描 ${r.scanned || 0}，将删 ${r.deleted || 0}，释放 ${fmtBytes(r.bytes)}`;
      loadSweep("refresh");
    } catch (e) { if (box) box.textContent = "预演失败：" + (e.message || e); }
  };
  state.sweepRetry = 0;
  bindSweep();
  state.sweepTiming = { start: t0, interactiveAt: Math.round(nowFn() - t0), dataAt: 0 };
  const cfgBox = $("#sweepConfigBox");
  if (cfgBox) {
    cfgBox.textContent = "配置加载中…";
    fetchSweepConfig(false).then((c) => {
      const box = $("#sweepConfigBox");
      if (!box) return;
      const v = c.config || c;
      box.innerHTML = `配置：项目回收站 ${esc(String(v.trashDays ?? v.projectTrashDays ?? "—"))} 天 · 日志 ${esc(String(v.logMaxMB ?? "—"))}MB 上限 / 单文件 ${esc(String(v.logRotateMB ?? "—"))}MB / 保留 ${esc(String(v.logDays ?? "—"))} 天 · MCP 归档 ${esc(String(v.mcpArchiveDays ?? "—"))} 天 <span class="mono">（memory sweep config / memory config）</span>`;
    }).catch(() => {
      const box = $("#sweepConfigBox");
      if (box) box.textContent = "配置读取失败（可用 CLI memory sweep config 查看）";
    });
  }
}

function openGithubLatestPanel() {
  const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];
  const repo = "Chenxg-2024/plugin-glm";
  const agentsHtml = HOSTS.map((h) => `<label style="margin-right:10px"><input type="checkbox" class="mcpGhAgent" value="${h}" ${h === "opencode" ? "checked" : ""}> ${h}</label>`).join("");
  modal("GitHub 最新版 MCP 插件", `
    <div class="alm-item" style="background:#f8fafc">
      <b>来源</b><p class="mono" style="margin:4px 0">${repo}</p>
      <p class="alm-hint" style="margin:4px 0">只允许该白名单仓库。下载 ≠ 可运行：安装后会解压、校验，并运行插件自带 install.ps1（仅勾选 opencode 时）写宿主 MCP 配置、Chrome profile 与 skill；不会自动登录 chatglm.cn，安装后还需启动。</p>
      <div class="alm-actions" style="margin-top:8px"><button class="btn primary" id="mcpGhCheck">检查最新</button><span class="pill muted" id="mcpGhStatus">未检查</span></div>
    </div>
    <div id="mcpGhInfo" class="alm-item" style="display:none;margin-top:10px"></div>
    <div class="alm-item" style="margin-top:10px"><b>安装选项</b>
      <div style="margin:8px 0">${agentsHtml}</div>
      <label style="display:block;margin:4px 0"><input type="checkbox" id="mcpGhAuto"> 安装后随记忆插件启动</label>
      <label style="display:block;margin:4px 0"><input type="checkbox" id="mcpGhForce"> 强制重装/更新</label>
      <label id="mcpGhAckWrap" style="display:none;margin:8px 0;background:#fef2f2;border:1px solid #fecaca;padding:8px;border-radius:6px;color:#991b1b"><input type="checkbox" id="mcpGhAck"> 我确认：这是源码快照、无官方 SHA-256、不可复现，将执行其中的 install.ps1</label>
      <div class="alm-actions" style="margin-top:8px"><button class="btn primary" id="mcpGhInstall" disabled>下载并安装</button></div>
    </div>
    <pre id="mcpGhLog" class="alm-log" style="display:none;margin-top:10px"></pre>`);
  let latest = null;
  let timer = 0;
  const status = (text, bad) => {
    const el = $("#mcpGhStatus");
    if (!el) return;
    el.textContent = text;
    el.style.background = bad ? "#fee2e2" : "";
    el.style.color = bad ? "#b91c1c" : "";
  };
  const info = (html) => {
    const el = $("#mcpGhInfo");
    if (!el) return;
    el.style.display = "block";
    el.innerHTML = html;
  };
  const stageText = { queued: "排队", downloading: "下载中", verifying: "校验中", installing: "安装中", done: "完成", failed: "失败" };
  $("#mcpGhAck").onchange = () => {
    if (latest && latest.source && latest.source.kind === "zipball") {
      $("#mcpGhInstall").disabled = !!latest.downgradeBlocked || !$("#mcpGhAck").checked;
    }
  };
  $("#mcpGhCheck").onclick = async () => {
    const btn = $("#mcpGhCheck");
    btn.disabled = true;
    status("检查中…");
    try {
      const r = await api("/api/mcp-plugins/github/latest?repo=" + encodeURIComponent(repo));
      latest = r.latest ? { ...r.latest, nonce: r.nonce, installed: r.installed, updateAvailable: r.updateAvailable, downgradeBlocked: r.downgradeBlocked } : null;
      if (!latest) throw new Error("没有返回 latest");
      const src = latest.source || {};
      const digest = src.digestKind === "official" && src.digest ? esc(src.digest) : "无官方 SHA-256（本次下载记录）";
      const zipball = src.kind === "zipball";
      $("#mcpGhAckWrap").style.display = zipball ? "block" : "none";
      $("#mcpGhAck").checked = false;
      $("#mcpGhInstall").disabled = !!latest.downgradeBlocked || (zipball && !$("#mcpGhAck").checked);
      info(`<b>${esc(latest.tag)}</b> <span class="pill ${zipball ? "warn" : "ok"}">${zipball ? "源码快照（需安装）" : "安装包"}</span>
        <p class="mono" style="margin:6px 0">${esc(latest.name || "")} · ${esc(latest.publishedAt || "")}</p>
        <p>已安装：<b>${esc((latest.installed && latest.installed.version) || "未安装")}</b> · 可更新：<b>${latest.updateAvailable ? "是" : "否"}</b>${latest.downgradeBlocked ? ' · <span style="color:#b91c1c">已安装更高版本，默认禁止降级</span>' : ""}</p>
        <p>来源类型：<b>${zipball ? "zipball 源码快照" : "release zip asset"}</b> · 大小：${src.size ? fmtBytes(src.size) : "下载时确定"}</p>
        <p class="mono" style="word-break:break-all">SHA-256：${digest}</p>
        ${zipball ? '<p style="color:#991b1b">源码快照不可复现；将执行包内 install.ps1。仅在你信任该仓库时继续。</p>' : ""}`);
      status("已找到 " + latest.tag);
    } catch (e) {
      status("检查失败：" + e.message, true);
      toast("检查失败：" + e.message, true);
    } finally {
      btn.disabled = false;
    }
  };
  $("#mcpGhInstall").onclick = async () => {
    if (!latest) return toast("请先检查最新版", true);
    if (latest.source && latest.source.kind === "zipball" && !$("#mcpGhAck").checked) return toast("请先勾选源码快照确认", true);
    const agents = [...document.querySelectorAll(".mcpGhAgent:checked")].map((x) => x.value);
    if (!agents.length) return toast("至少选择一个宿主", true);
    if (!confirm("将下载并安装 " + latest.tag + "\n来源：" + (latest.source && latest.source.kind) + "\n启用宿主：" + agents.join(",") + "\n\n安装会写宿主配置、Chrome profile 与 skill，并可能运行 install.ps1；确认继续？")) return;
    const btn = $("#mcpGhInstall");
    btn.disabled = true;
    const log = $("#mcpGhLog");
    log.style.display = "block";
    log.textContent = "提交安装任务…";
    try {
      const r = await api("/api/mcp-plugins/github/install", {
        method: "POST",
        body: JSON.stringify({
          repo,
          agents,
          autostart: $("#mcpGhAuto").checked,
          force: $("#mcpGhForce").checked,
          confirm: true,
          allowZipball: !!(latest.source && latest.source.kind === "zipball" && $("#mcpGhAck").checked),
          nonce: latest.nonce,
        }),
      });
      if (!r.jobId) throw new Error("没有返回 jobId");
      if (timer) clearInterval(timer);
      timer = setInterval(async () => {
        try {
          const jr = await api("/api/mcp-plugins/github/jobs/" + encodeURIComponent(r.jobId));
          const job = jr.job || {};
          status((stageText[job.phase] || job.phase || "处理中") + "…");
          if (job.logTail && job.logTail.length) log.textContent = job.logTail.join("\n");
          if (job.status === "done") {
            clearInterval(timer); timer = 0;
            status("安装完成");
            log.textContent = [log.textContent, "安装完成：" + ((job.result && job.result.id) || "plugin-glm") + " " + ((job.result && job.result.version) || "")].join("\n");
            toast("安装完成：" + ((job.result && job.result.version) || ""));
            btn.disabled = false;
          } else if (job.status === "failed") {
            clearInterval(timer); timer = 0;
            status("安装失败", true);
            log.textContent = [log.textContent, "失败：" + (job.error || "unknown"), job.rolledBack ? "回滚：" + JSON.stringify(job.rolledBack) : ""].filter(Boolean).join("\n");
            toast("安装失败：" + (job.error || "unknown"), true);
            btn.disabled = false;
          }
        } catch (e) {
          clearInterval(timer); timer = 0;
          status("轮询失败：" + e.message, true);
          btn.disabled = false;
        }
      }, 700);
    } catch (e) {
      status("提交失败：" + e.message, true);
      log.textContent = "提交失败：" + e.message;
      btn.disabled = false;
    }
  };
}

function mcpPreseedHtml(insp) {
  if (!insp) return "";
  const target = insp.target || "";
  const ext = insp.external || null;
  if (!insp.found) {
    if (ext && (ext.detected || ext.portBusy)) {
      const matchTxt = ext.matchingReserved === true ? "是" : ext.matchingReserved === false ? "否" : "未知";
      const head = ext.detected ? "发现未纳管运行实例" : "发现端口监听（健康探测超时，疑似未纳管实例）";
      const pill = ext.detected ? `plugin-glm @${esc(String(ext.port || 9030))}${ext.pid ? " · pid " + esc(String(ext.pid)) : ""}${ext.version ? " · v" + esc(ext.version) : ""}` : `端口 ${esc(String(ext.port || 9030))} 监听中${ext.pid ? " · pid " + esc(String(ext.pid)) : ""}`;
      const rootTxt = ext.detected ? `（root：${esc(ext.root || "未知")}；与预留目录匹配：${matchTxt}）` : "（健康接口在 1.2 秒内未返回：可能实例忙碌；ALM 不会自动结束外部进程）";
      return `<div class="alm-item" id="mcpExternalCard" style="background:#fff7ed;border-color:#fed7aa"><b>${head}</b> <span class="pill warn">${pill}</span><div class="alm-hint" style="margin-top:4px">预留目录未发现 ${esc(target)}；但本机回环端口存在未登记监听${rootTxt}。请先停止该实例（如 plugin-glm 自带 scripts\\start.bat -stop），再安装/接管到受管目录。</div><div class="alm-hint">已登记 0 个；未纳管实例不计入 ALM 托管。</div></div>`;
    }
    return `<div class="alm-item" style="background:#f8fafc"><b>预留目录检查</b> <span class="pill muted">未发现</span><div class="alm-hint">未发现 ${esc(target)}；可正常安装。</div></div>`;
  }
  if (insp.registry && insp.registry.installed === true) {
    return `<div class="alm-item" id="mcpInspectCard" style="background:#f0fdf4;border-color:#bbf7d0"><b>受管目录已登记</b> <span class="pill ok">${esc(String(insp.registry.version || insp.version || ""))}</span><div class="mono" style="margin:4px 0;word-break:break-all">${esc(target)}</div><div class="alm-hint">已在 ALM 注册表（sourceDir=受管目录，无需重复接管）；托管运行状态见下方服务卡片。</div></div>`;
  }
  const blockers = Array.isArray(insp.blockers) ? insp.blockers : [];
  const bHtml = blockers.length ? `<div style="margin-top:6px">${blockers.map((b) => '<span class="pill warn" title="' + esc(b.message || "") + '">' + esc(b.code || "blocker") + '</span>').join(" ")}</div>` : "";
  const pr = insp.params || {};
  const plan = insp.would || insp.plan || {};
  const okAdopt = insp.adoptable === true && blockers.length === 0;
  return `<div class="alm-item" id="mcpInspectCard" style="background:#eff6ff;border-color:#bfdbfe" data-mcp-preseed="${esc(target)}">
    <b>预留目录发现 plugin-glm</b> <span class="pill info">v${esc(insp.version || "?")}</span> <span class="pill ${okAdopt ? "ok" : "warn"}">${okAdopt ? "可接管" : "不可接管"}</span>
    <div class="mono" style="margin:6px 0">${esc(target)}</div>
    <div class="alm-hint">参数：mcpHost=${esc(pr.mcpHost || "-")} · mcpPort=${esc(String(pr.mcpPort || "-"))} · 配置=${pr.hasConfig ? "已有 config.json" : "将生成"} · marker=${insp.marker && insp.marker.present ? (insp.marker.valid ? "有效" : "无效") : "无"} · 健康=${esc((insp.health && insp.health.kind) || "none")} · 宿主=${insp.hostConfig && insp.hostConfig.installed ? (insp.hostConfig.matches ? "已同值" : "将更新") : "待写入"} · skill=${insp.skill && insp.skill.exists ? (insp.skill.conflict ? "冲突" : (insp.skill.registered ? "已登记" : "待导入")) : "无"}</div>
    <div class="alm-hint">将执行：不重复复制、保留 config.json/output、写 mcp-plugin.json、备份宿主/技能、移除/归档 .preseed.json、运行时路径 ${esc((plan.runtimePaths || ["config.json", "output"]).join(","))}</div>
    ${bHtml}
    <div class="alm-actions" style="margin-top:8px"><button class="btn" data-adopt-dry="1" data-adopt-dir="${esc(target)}" ${okAdopt ? "" : "disabled"}>接管 dry-run</button><button class="btn" data-adopt-run="0" data-adopt-dir="${esc(target)}" ${okAdopt ? "" : "disabled"}>接管（不启动）</button><button class="btn primary" data-adopt-run="1" data-adopt-dir="${esc(target)}" ${okAdopt ? "" : "disabled"}>接管并开启托管运行</button></div>
  </div>`;
}

function bindPreseedActions(body, insp, repaint) {
  const target = insp && insp.target || "";
  const agents = (insp && insp.would && Array.isArray(insp.would.enableHosts) ? insp.would.enableHosts : ["opencode"]).filter((a) => typeof a === "string");
  body.querySelectorAll("[data-adopt-dry]").forEach((btn) => (btn.onclick = async () => {
    try {
      const r = await api("/api/mcp-plugins/adopt", { method: "POST", body: JSON.stringify({ dir: btn.dataset.adoptDir || target, agents, dryRun: true }) });
      modal("接管 dry-run 计划", '<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">' + esc(JSON.stringify(r, null, 2)) + '</pre>', { wide: true });
    } catch (e) { toast("dry-run 失败：" + (e.message || e), true); }
  }));
  body.querySelectorAll("[data-adopt-run]").forEach((btn) => (btn.onclick = async () => {
    const serviceEnabled = btn.dataset.adoptRun === "1";
    const dir = btn.dataset.adoptDir || target;
    try {
      const pre = await api("/api/mcp-plugins/adopt", { method: "POST", body: JSON.stringify({ dir, agents, dryRun: true, serviceEnabled }) });
      if (!pre.ok) return toast("接管预检失败：" + (pre.error || (pre.blockers && pre.blockers[0] && pre.blockers[0].message) || ""), true);
      const ok = await warnConfirm("接管预置 plugin-glm", "将把预留目录纳入 ALM 受管注册表（不重复复制），保留已有 config.json/output，写宿主 MCP 配置并导入 skill；" + (serviceEnabled ? "并开启托管运行（保护）立即启动/采纳。" : "托管运行开关保持关闭，不启动。") + "确认接管？", "确认接管");
      if (!ok) return;
      const r = await api("/api/mcp-plugins/adopt", { method: "POST", body: JSON.stringify({ dir, agents, confirm: true, serviceEnabled, autostart: serviceEnabled }) });
      toast(r.ok ? "已接管 " + (r.id || "plugin-glm") + " " + (r.version || "") : "接管失败：" + (r.error || ""), !r.ok);
      repaint();
    } catch (e) { toast("接管失败：" + (e.message || e), true); }
  }));
}

// [ng-recover-behavior]
// Node 内存守卫恢复按钮行为片段（P2-4：tests/gui-menu.mjs 零依赖 vm 提取执行；勿在此块外复制逻辑）
function ngRecoverPlan(ng) {
  const rssNow = Math.round(Number(ng && ng.rssMB) || 0);
  const recSoft = Math.max(Number(ng && ng.softMB) || 0, 1024);
  const recHard = Math.max(Number(ng && ng.hardMB) || 0, 2048, Math.ceil((rssNow + 256) / 256) * 256);
  return { rssNow, recSoft, recHard };
}
function ngRecoverBannerHtml(ng) {
  const { rssNow } = ngRecoverPlan(ng);
  const main = ng && ng.memoryState === "restart-blocked"
    ? `<div class="mcp-line" style="background:#fee2e2;color:#991b1b;border:1px solid #fecaca;border-radius:6px;padding:6px 8px;margin-bottom:6px"><b>Node 后端内存重启风暴保护（restart-blocked）</b>：当前 ALM GUI/HTTP 写请求返回 503（只读降级；直连 CLI/宿主路径不受此 HTTP 闸门拦截）。可设置 <code>nodeMemorySoftMB</code>/<code>nodeMemoryHardMB</code> 后重启后端，或按建议阈值（不低于 1024/2048MB）<button class="btn" id="ngRecoverBtn" style="margin-left:4px;vertical-align:middle">解除只读并重启后端</button>（当前 RSS ${esc(String(rssNow))}MB）</div>`
    : (ng && ng.memoryState === "hard-warn"
      ? `<div class="mcp-line" style="background:#fef3c7;color:#92400e;border:1px solid #fde68a;border-radius:6px;padding:6px 8px;margin-bottom:6px"><b>Node 后端内存超硬线（warn-only 仅告警模式）</b>：未自动重启；请调整配置项 <code>nodeMemorySoftMB</code>/<code>nodeMemoryHardMB</code>，核实稳态低于软线后再切换 <code>nodeMemoryRestartMode</code>。</div>`
      : "");
  const adm = ng && ng.restartAdmission;
  const degradedLine = adm && adm.requestedMode === "restart" && adm.degraded === true
    ? `<div class="mcp-line" style="background:#fef3c7;color:#92400e;border:1px solid #fde68a;border-radius:6px;padding:6px 8px;margin-bottom:6px"><b>Node 后端重启模式已降级</b>：有效模式 warn-only（restart 因 ${esc((adm.reasons || []).join(",") || "admission")} 降级；未改写 opts.json）。</div>`
    : "";
  return main + degradedLine;
}
// 点击后经同一 HTTP 契约 api("/api/node-guard/recover", { method: "POST", body: JSON.stringify({ nodeMemorySoftMB, nodeMemoryHardMB }) }) 提交（api() 自动附 content-type 与 Bearer 会话令牌；浏览器同源自动带 Origin）。
async function ngRecoverClick(ctx) {
  const { ng, btn, confirmFn, apiFn, toastFn, schedule, repaint } = ctx || {};
  if (!ng || ng.memoryState !== "restart-blocked") return { status: "not-blocked" };
  const { rssNow, recSoft, recHard } = ngRecoverPlan(ng);
  if (!confirmFn("将调高 Node 后端内存阈值并安全重启后端：\nnodeMemorySoftMB=" + recSoft + "，nodeMemoryHardMB=" + recHard + "（当前 RSS≈" + rssNow + "MB）\n恢复后普通写请求重新可用，是否继续？")) return { status: "cancelled" };
  if (btn) btn.disabled = true;
  try {
    const rr = await apiFn("/api/node-guard/recover", { method: "POST", body: JSON.stringify({ nodeMemorySoftMB: recSoft, nodeMemoryHardMB: recHard }) });
    toastFn("已提交解除只读并重启后端（阈值 " + rr.nodeMemorySoftMB + "/" + rr.nodeMemoryHardMB + " MB）…");
    if (schedule) { schedule(() => repaint && repaint(), 1500); schedule(() => repaint && repaint(), 4000); }
    return { status: "submitted", body: { nodeMemorySoftMB: recSoft, nodeMemoryHardMB: recHard } };
  } catch (e) {
    toastFn("恢复失败：" + (e && e.message ? e.message : e), true);
    if (btn) btn.disabled = false;
    return { status: "failed", error: String(e && e.message ? e.message : e) };
  }
}
// [/ng-recover-behavior]
async function renderMcpHome(body) {
  const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];
  state.mcpFilters = state.mcpFilters || { q: "", status: "all", running: "all", transport: "all" };
  let inFlight = false;
  let pendingPaint = false;
  const paint = async (refreshFirst) => {
    if (inFlight) { if (refreshFirst === false) pendingPaint = true; return; }
    inFlight = true;
    try {
      if (refreshFirst) {
        try { await api("/api/mcp-plugins/refresh", { method: "POST" }); } catch {}
      }
      const qs = new URLSearchParams(state.mcpFilters).toString();
      const r = await api("/api/mcp-plugins" + (qs ? "?" + qs : ""));
      let caps = null;
      try { caps = await api("/api/mcp-plugins/capabilities"); } catch (e) { caps = null; }
      state.mcpCaps = caps || null;
      let rt = null;
      try { rt = await api("/api/runtime"); } catch (e) { rt = null; }
      const ng = rt && rt.nodeGuard ? rt.nodeGuard : null;
      const ngBanner = ngRecoverBannerHtml(ng);
      const capsBad = !caps || caps.standard !== "alm-mcp-v1" || !(caps.features && caps.features.pauseResume === true);
      const capsLine = caps
        ? `<span class="pill ${capsBad ? "warn" : "muted"}" style="font-size:11px" title="标准握手（缺特性/失败时降级禁用暂停恢复）">${esc(caps.standard || "unknown")} v${esc(caps.standardVersion || "?")} · 产品 v${esc(caps.productVersion || "")}${capsBad ? " · 降级" : ""}</span>`
        : `<span class="pill warn" style="font-size:11px" title="capabilities 请求失败，暂停/恢复按降级禁用">标准握手失败（降级）</span>`;
      let insp = null;
      try { insp = await api("/api/mcp-plugins/inspect", { method: "POST", body: JSON.stringify({}) }); } catch (e) { insp = { ok: false, found: false, code: "inspect-failed", error: String(e.message || e), target: "mcp-plugins/plugin-glm" }; }
      const items = r.items || [];
      const ext = insp && insp.external;
      const extSeen = !!(ext && (ext.detected || ext.portBusy));
      const unmanagedExt = !!(extSeen && (items.length === 0 || ext.matchingReserved === false));
      const extPill = unmanagedExt ? `<span class="pill warn" style="font-size:11px;vertical-align:middle" title="检测到未纳管的外部实例/端口监听；ALM 不会自动结束外部进程">${ext.detected ? "发现未纳管 plugin-glm" + (ext.pid ? " · pid " + esc(String(ext.pid)) : "") + (ext.version ? " · v" + esc(String(ext.version)) : "") : "端口监听（健康探测超时，未确认身份）"}</span>` : "";
      body.innerHTML = `${ngBanner}<div class="mcp-home-hd"><div>${extPill ? `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:2px">${extPill}</div>` : ""}<p class="alm-hint" style="margin:0;display:flex;align-items:center;gap:6px;flex-wrap:wrap">安装 MCP 服务，为 AI 扩展更多工具能力 ${capsLine}</p></div><div class="alm-actions"><button class="btn" id="mcpInspectBtn">检查预留目录</button><button class="btn" id="mcpGithubBtn">获取 GitHub 最新版</button><button class="btn primary" id="mcpConnectorBtn">MCP 连接器管理</button></div></div>
        <div class="alm-toolbar" style="margin-top:14px">
          <input id="mcpQ" placeholder="搜索 id / 名称 / 描述 / 版本 / 地址" value="${esc(state.mcpFilters.q)}" style="width:260px">
          <select id="mcpStatus"><option value="all">全部启用态</option><option value="on">已开启</option><option value="off">已关闭</option></select>
          <select id="mcpRunning"><option value="all">全部运行态</option><option value="running">运行中</option><option value="stopped">已停止</option><option value="error">异常</option></select>
          <select id="mcpTransport"><option value="all">全部传输</option><option value="remote">remote</option><option value="stdio">stdio</option></select>
          <button class="btn primary" id="mcpQuery">查询</button>
          <button class="btn" id="mcpReset">重置</button>
          <span class="pill muted" id="mcpCount">已登记 ${items.length} / ${r.total || 0}</span>
        </div>
        <div id="mcpInspectWrap" style="margin-top:10px">${mcpPreseedHtml(insp)}</div>
        <div id="mcpCards" class="mcp-grid"></div>`;
      $("#mcpStatus").value = state.mcpFilters.status;
      $("#mcpRunning").value = state.mcpFilters.running;
      $("#mcpTransport").value = state.mcpFilters.transport;
      $("#mcpCards").innerHTML = items.map((p) => mcpCardHtml(p, caps)).join("");
      if (items.length === 0 && r.total === 0) $("#mcpCards").innerHTML = `<div class="alm-item" style="text-align:center;padding:20px;color:#6e6e73">已登记 0 个 MCP 服务${unmanagedExt ? "；检测到未纳管 plugin-glm 实例，见上方提示" : ""}</div>`;
      if (r.total !== 0 && items.length === 0) $("#mcpCards").innerHTML = '<div class="alm-item" style="text-align:center;padding:28px">没有匹配的 MCP 服务<button class="btn" id="mcpReset2" style="margin-left:10px">重置查询</button></div>';
      const reset2 = $("#mcpReset2");
      if (reset2) reset2.onclick = () => { state.mcpFilters = { q: "", status: "all", running: "all", transport: "all" }; paint(false); };
      $("#mcpConnectorBtn").onclick = () => showPanel("MCP 连接器管理");
      if ($("#ngRecoverBtn")) $("#ngRecoverBtn").onclick = async () => {
        await ngRecoverClick({ ng, btn: $("#ngRecoverBtn"), confirmFn: confirm, apiFn: api, toastFn: toast, schedule: (fn, ms) => setTimeout(fn, ms), repaint: () => paint(false).catch(() => {}) });
      };
      if ($("#mcpGithubBtn")) $("#mcpGithubBtn").onclick = openGithubLatestPanel;
      if ($("#mcpInspectBtn")) $("#mcpInspectBtn").onclick = async () => { await paint(false); toast("已重新检查预留目录"); };
      $("#mcpQuery").onclick = () => {
        state.mcpFilters.q = $("#mcpQ").value.trim();
        state.mcpFilters.status = $("#mcpStatus").value;
        state.mcpFilters.running = $("#mcpRunning").value;
        state.mcpFilters.transport = $("#mcpTransport").value;
        paint(false);
      };
      $("#mcpReset").onclick = () => { state.mcpFilters = { q: "", status: "all", running: "all", transport: "all" }; paint(false); };
      bindPreseedActions(body, insp, () => paint(false));
      bindMcpCardActions(body, items, HOSTS, () => paint(false));
    } finally { inFlight = false; if (pendingPaint) { pendingPaint = false; paint(false).catch(() => {}); } }
  };
  await paint(true);
  if (state.mcpHomeTimer) clearInterval(state.mcpHomeTimer);
  state.mcpHomeTimer = setInterval(() => {
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    if (document.querySelector("#mcpCards")) paint(true).catch(() => {});
    else { clearInterval(state.mcpHomeTimer); state.mcpHomeTimer = 0; }
  }, 10000);
}

function mcpCardHtml(p, caps) {
  const enabledAgents = Object.entries(p.agents || {}).filter(([, v]) => v && v.enabled).map(([k]) => k);
  const icon = String(p.displayName || p.id || "M").slice(0, 1).toUpperCase();
  const st = p.state || "stopped";
  const h = p.health || {};
  const hs = h.state || p.lastHealth || "unknown";
  const pillCls = (st === "running" && (hs === "healthy" || hs === "running")) ? "ok" : (st === "paused") ? "ok" : (st === "external-unmanaged" || st === "pending" || hs === "degraded") ? "warn" : (st === "error" || st === "tampered" || hs === "unhealthy" || hs === "tampered") ? "bad" : "muted";
  const svc = p.serviceEnabled !== undefined ? p.serviceEnabled === true : p.autostart === true;
  const paused = p.pausedByUser === true || p.desired === "paused";
  const runningNow = p.running === true || st === "running";
  const gateReason = p.integrationSuspended === true ? "集成已暂停（integrationSuspended）"
    : (p.legacyUnverified === true ? "遗留插件未验证（legacy_unverified）"
    : (p.needsRevalidate === true ? "需要重新校验（needs-revalidate）" : ""));
  const gateBlocked = !!gateReason;
  const guarded = p.guard && typeof p.guard === "object" ? p.guard : {};
  const failed = !paused && !gateBlocked && (st === "error" || st === "tampered" || p.lastHealth === "error" || guarded.state === "failed");
  const capsPauseOk = !caps || (caps.features && caps.features.pauseResume === true);
  const admState = String(p.admissionState || "");
  const legacyNotice = (p.legacyDegraded === true || admState === "legacy_degraded")
    ? `<div class="mcp-line" style="color:#b45309;font-size:11px;line-height:1.5"><b>legacy_degraded（carryOverOnly）：</b>只保证不再派发新任务，在途任务可能丢失；补齐 v1.4 声明并重新准入前禁止扩权/升级。</div>` : "";
  const susBanner = p.integrationSuspended === true
    ? `<div class="mcp-line" style="background:#fee2e2;color:#991b1b;border:1px solid #fecaca;border-radius:6px;padding:4px 8px;font-size:11px;line-height:1.5"><b>集成已暂停（integrationSuspended）</b>：疑似端口冒充/完整性失配/身份不符；不自动停杀，仅恢复类与显式复检可用。</div>` : "";
  const transition = ["pausing", "resuming", "stopping", "starting"].includes(String(st)) || p.pendingOp === true;
  const lockAttr = transition ? ` disabled title="过渡处理中，请稍候"` : "";
  const gateAttr = gateBlocked ? ` disabled title="${esc(gateReason)}"` : lockAttr;
  const lifecycleRaw = paused
    ? `<button class="btn primary" data-mcp-act="resume" data-id="${esc(p.id)}"${gateAttr}>恢复</button>`
    : gateBlocked
      ? `<button class="btn" disabled title="${esc(gateReason)}">启动</button>`
      : failed
        ? `<button class="btn primary" data-mcp-act="start" data-id="${esc(p.id)}"${gateAttr}>重试</button><button class="btn" data-mcp-act="error" data-id="${esc(p.id)}">查看错误</button>`
        : (runningNow ? `<button class="btn" data-mcp-act="pause" data-id="${esc(p.id)}"${gateAttr}>暂停</button>` : `<button class="btn primary" data-mcp-act="start" data-id="${esc(p.id)}"${gateAttr}>启动</button>`);
  const lifecycleBtn = capsPauseOk ? lifecycleRaw : `<button class="btn" disabled title="标准握手未返回 pauseResume 特性，暂停/恢复按降级禁用">暂停/恢复不可用（降级）</button>`;
  const gateBanner = gateBlocked
    ? `<div class="mcp-line" style="color:#b91c1c;font-size:11px;line-height:1.5"><b>准入异常：</b>${esc(gateReason)} · 已禁用启动/暂停/恢复${p.needsRevalidate === true ? ` <button class="btn" data-mcp-act="revalidate" data-id="${esc(p.id)}">重新校验</button>` : ""}</div>`
    : (transition ? `<div class="mcp-line" style="color:#c2410c;font-size:11px"><b>过渡处理中：</b>操作按钮已暂时禁用</div>` : "");
  const sched = h.scheduler ? `scheduler=${h.scheduler.running ? "running" : "stopped"} 心跳=${esc(String(h.scheduler.heartbeatAt || "").replace("T", " ").slice(0, 19) || "-")} queue=${esc(String(h.scheduler.queueDepth ?? 0))} active=${esc(String(h.scheduler.activeTasks ?? 0))}` : "scheduler=-";
  const guard = p.guard || {};
  const rb = p.rollback;
  const rbText = rb ? `可回滚：${esc(rb.fromVersion || "?")} → ${esc(rb.toVersion || "?")} · opId=${esc(rb.opId || "")}` : "无可回滚备份";
  return `<div class="mcp-card" data-id="${esc(p.id)}">
    <div class="mcp-card-hd"><div class="mcp-ico">${esc(icon)}</div><div class="mcp-name"><b title="${esc(p.displayName || p.id)}">${esc(p.displayName || p.id)}</b><span class="mono" title="${esc(p.id + " · v" + (p.version || ""))}">${esc(p.id)} · v${esc(p.version || "")}</span></div><span class="pill ${pillCls}"${pillCls === "bad" ? ' style="background:#fee2e2;color:#b91c1c"' : pillCls === "warn" ? ' style="background:#fff7ed;color:#c2410c"' : ""} title="${esc(p.pill || "")}">${esc(st === "external-unmanaged" ? "手动运行（不受保护）" : (p.pill || ""))}</span></div>
    <div class="mcp-line" title="${esc((p.transport || "") + " " + (p.url || "stdio"))}">${esc(p.transport || "stdio")}${p.url ? " · " + esc(p.url) : ""}</div>
    ${susBanner}
    ${gateBanner}
    ${legacyNotice}
    <div class="mcp-line" style="font-size:11px">准入：<b>${esc(admState || "unknown")}</b> · 暂停模式 ${esc(p.pauseMode || "-")}/${esc(p.pauseLevel || "-")} · carryOverOnly=${p.carryOverOnly === true ? "true" : "false"}${p.needsRevalidate === true ? " · needs-revalidate" : ""}</div>
    <div class="mcp-line" title="${esc(enabledAgents.join(", ") || "未启用宿主")}">宿主 ${enabledAgents.length}${enabledAgents.length ? "：" + esc(enabledAgents.join(", ")) : ""}${p.skill ? " · skill " + esc(p.skill.status || "") + (p.skill.pendingUpdate ? "（待更新）" : "") + (p.skill.conflict ? "（冲突）" : "") : ""}</div>
    <div class="mcp-line" style="font-size:11px;line-height:1.5">健康：<b>${esc(hs)}</b> · ready=${h.ready ? "true" : "false"} · pid=${esc(String(h.pid || 0))} · ${sched}${h.lastError ? ' · <span style="color:#b91c1c">' + esc(h.lastError) + '</span>' : ""}${h.checkedAt ? " · 检查于 " + esc(String(h.checkedAt).replace("T", " ").slice(0, 19)) : ""}</div>
    <div class="mcp-line" style="font-size:11px">guard=${esc(guard.state || "-")}${guard.attempts ? " attempts=" + esc(String(guard.attempts)) : ""}${guard.lastError ? " · " + esc(guard.lastError) : ""} · ${esc(rbText)}</div>
    <div class="mcp-card-ft"><label title="托管运行（保护）：开启后 ALM 启动并 Guardian 守护；关闭会停止 ALM 托管实例且拒绝 ALM 启动；手动脚本仍可运行但不受保护"><input type="checkbox" class="mcpToggle" data-id="${esc(p.id)}" ${svc ? "checked" : ""}> 托管运行（保护）${paused ? " · 已暂停" : ""}</label><div class="mcp-acts"><button class="btn" data-mcp-act="detail" data-id="${esc(p.id)}">详情</button><button class="btn" data-mcp-act="probe" data-id="${esc(p.id)}">刷新健康</button>${lifecycleBtn}<button class="btn" data-mcp-act="stop" data-id="${esc(p.id)}"${gateAttr}>停止</button><button class="btn" data-mcp-act="update" data-id="${esc(p.id)}">更新</button><button class="btn" data-mcp-act="resync" data-id="${esc(p.id)}">重新接管</button><button class="btn" data-mcp-act="rollback" data-id="${esc(p.id)}" ${rb ? "" : 'disabled title="没有可回滚的上一版本"'}>回滚</button><button class="btn" data-mcp-act="edit" data-id="${esc(p.id)}">编辑</button><button class="btn danger" data-mcp-act="del" data-id="${esc(p.id)}">删除</button></div></div>
  </div>`;
}

function bindMcpCardActions(body, items, HOSTS, repaint) {
  body.querySelectorAll(".mcpToggle").forEach((el) => (el.onchange = async () => {
    const want = el.checked;
    if (!want) {
      const ok = await warnConfirm("关闭托管运行（保护）", "关闭将立即停止该插件由 ALM 管理的运行实例，并拒绝 ALM 各入口再次启动；用户手动脚本仍可运行但不受保护。确认关闭？", "关闭托管");
      if (!ok) { el.checked = true; return; }
    }
    el.disabled = true;
    try {
      const r = await api("/api/mcp-plugins/toggle", { method: "POST", body: JSON.stringify({ id: el.dataset.id, enabled: want, confirm: true }) });
      if (!r.ok) toast(r.error || "切换失败", true);
      else toast(want ? "已开启托管保护并尝试启动" : "已关闭托管运行");
    } catch (e) { toast("切换失败：" + e.message, true); }
    el.disabled = false;
    repaint();
  }));
  body.querySelectorAll("[data-mcp-act]").forEach((btn) => (btn.onclick = async () => {
    const p = items.find((x) => x.id === btn.dataset.id);
    if (!p) return;
    const act = btn.dataset.mcpAct;
    try {
    if (act === "detail") {
      const jget = async (u) => { try { return await api(u); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } };
      const [admR, tkR, tlR, logR] = await Promise.all([
        jget("/api/mcp-plugins/" + encodeURIComponent(p.id) + "/admission"),
        jget("/api/mcp-plugins/" + encodeURIComponent(p.id) + "/tickets"),
        jget("/api/mcp-plugins/" + encodeURIComponent(p.id) + "/tools"),
        jget("/api/mcp-plugins/log?lines=120"),
      ]);
      const adm = admR && admR.ok ? admR : { ok: false, error: admR && admR.error || "admission unavailable" };
      const overview = `标准：${esc((state.mcpCaps && state.mcpCaps.standard) || "-")} v${esc((state.mcpCaps && state.mcpCaps.standardVersion) || "-")} · 产品 v${esc((state.mcpCaps && state.mcpCaps.productVersion) || "-")}\n插件：${esc(p.id)} v${esc(p.version || "")} · ${esc(p.pauseMode || "-")}/${esc(p.pauseLevel || "-")}\n准入状态：${esc(adm.state || adm.admission && adm.admission.state || "unknown")} · profile=${esc(adm.profile || "-")} · tier=${esc(adm.tier || "-")}\nlegacy_degraded=${adm.legacyDegraded === true ? "true" : "false"} · carryOverOnly=${adm.carryOverOnly === true ? "true" : "false"} · needsRevalidate=${adm.needsRevalidate === true ? "true" : "false"}\n票据：${esc(adm.latestTicket && adm.latestTicket.ticketId ? adm.latestTicket.ticketId : "无")} · expiresAt=${esc(String(adm.latestTicket && adm.latestTicket.expiresAt || "0"))}\n注意：legacy_degraded 只保证不再派发新任务，在途任务可能丢失；integrationSuspended 时按钮禁用，仅恢复类操作可用。`;
      const tabs = [
        { id: "overview", label: "概览", html: `<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">${esc(overview)}</pre>` },
        { id: "health", label: "健康", html: `<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">${esc(JSON.stringify({ state: p.state, desired: p.desired, health: p.health, lastHealth: p.lastHealth, lastError: p.lastError, guard: p.guard, rollback: p.rollback }, null, 2))}</pre>` },
        { id: "tools", label: "工具", html: `<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">${esc(JSON.stringify(tlR, null, 2))}</pre>` },
        { id: "admission", label: "准入记录", html: `<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">${esc(JSON.stringify({ admission: adm, tickets: (tkR && tkR.tickets) || [], ok: tkR && tkR.ok }, null, 2))}</pre>` },
        { id: "log", label: "日志", html: `<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">${esc(((logR && logR.lines) || []).join("\n") || (logR && logR.error) || "（无日志）")}</pre>` },
      ];
      modal("MCP 服务详情：" + esc(p.id), `<div class="alm-actions" id="mcpDetailTabs">${tabs.map((t, i) => `<button class="btn${i === 0 ? " primary" : ""}" data-mcp-tab="${t.id}">${esc(t.label)}</button>`).join("")}</div><div id="mcpDetailBody" style="margin-top:10px">${tabs[0].html}</div>`, { wide: true });
      document.querySelectorAll("#mcpDetailTabs [data-mcp-tab]").forEach((tb) => (tb.onclick = () => {
        const t = tabs.find((x) => x.id === tb.dataset.mcpTab);
        if (!t) return;
        document.querySelectorAll("#mcpDetailTabs [data-mcp-tab]").forEach((x) => x.classList.remove("primary"));
        tb.classList.add("primary");
        const box = $("#mcpDetailBody");
        if (box) box.innerHTML = t.html;
      }));
      return;
    }
    if (act === "error") {
      modal("错误信息：" + esc(p.id), '<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">' + esc(JSON.stringify({ state: p.state, lastHealth: p.lastHealth, lastError: p.lastError, guard: p.guard, health: { state: p.health && p.health.state, lastError: p.health && p.health.lastError } }, null, 2)) + '</pre>', { wide: true });
      return;
    }
    if (act === "revalidate") {
      const ok = await warnConfirm("重新校验准入票据", "将核对文件哈希并重签 HMAC 准入票据（不改插件源码、不触碰外部进程）。继续？", "重新校验");
      if (!ok) return;
      try {
        const r = await api("/api/mcp-plugins/revalidate", { method: "POST", body: JSON.stringify({ id: p.id, confirm: true }) });
        toast(r && r.ok ? "已重新校验并重签准入票据" : ("重新校验失败：" + ((r && r.error) || "失败")), !(r && r.ok));
      } catch (e) { toast("重新校验失败：" + (e.message || e), true); }
      repaint();
      return;
    }
    if (act === "probe") {
      const r = await api("/api/mcp-plugins/probe", { method: "POST", body: JSON.stringify({ id: p.id, deep: false }) });
      modal("健康探测：" + esc(p.id), '<pre class="alm-log" style="white-space:pre-wrap;word-break:break-word">' + esc(JSON.stringify({ state: r.state, ok: r.ok, checks: r.checks, health: r.health }, null, 2)) + '</pre>', { wide: true });
      return;
    }
    if (act === "stop") {
      const ok = await warnConfirm("停止 MCP 服务", `将强制停止「${p.displayName || p.id}」全部进程（含暂停保留的进程、子进程树与野进程），并确认无存活。继续？`, "停止");
      if (!ok) return;
      const r = await api("/api/mcp-plugins/stop", { method: "POST", body: JSON.stringify({ id: p.id, confirm: true }) });
      toast(r.ok ? "已停止" + (r.terminatedPids && r.terminatedPids.length ? "（pid " + r.terminatedPids.join(",") + "）" : "") : ("停止失败：" + (r.error || "失败")), !r.ok);
      repaint();
      return;
    }
    if (act === "update") {
      const agents = HOSTS.filter((h) => p.agents && p.agents[h] && p.agents[h].enabled);
      modal("更新 MCP 服务：" + esc(p.displayName || p.id), `
        <p class="alm-hint">选择本地更新目录或 ZIP 更新包；ALM 会先强制停止旧实例/野进程，再按已接入的受管安装目录处理（保留 config.json/output 等运行时数据），运行插件安装器并重新注册/准入。</p>
        <label>更新目录（含 mcp-plugin.json）<input id="mcpUpdDir" value="${esc(p.sourceDir || "")}" placeholder="例如 D:\\...\\plugin-glm-0.11.6"></label>
        <label>或选择 ZIP 更新包<input type="file" id="mcpUpdZip" accept=".zip"></label>
        <label style="display:flex;flex-direction:row;align-items:center;gap:6px"><input type="checkbox" id="mcpUpdAuto" ${p.serviceEnabled === true ? "checked" : ""}> 更新后开启托管运行（保护）并启动</label>
        <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mcpUpdGo">开始更新</button></div>`);
      $("#mcpUpdGo").onclick = async () => {
        const dir = ($("#mcpUpdDir") && $("#mcpUpdDir").value || "").trim();
        const file = $("#mcpUpdZip") && $("#mcpUpdZip").files && $("#mcpUpdZip").files[0];
        const auto = !!(($("#mcpUpdAuto") && $("#mcpUpdAuto").checked));
        if (!file && !dir) return toast("请选择更新目录或 ZIP 更新包", true);
        const btn = $("#mcpUpdGo");
        btn.disabled = true;
        btn.textContent = "更新中…";
        try {
          let r;
          if (file) {
            const qs = new URLSearchParams({ confirm: "1", force: "1", autostart: auto ? "1" : "0", serviceEnabled: auto ? "1" : "0", agents: agents.join(",") });
            const headers = Object.assign({}, token ? { authorization: "Bearer " + token } : {}, { "content-type": "application/zip" });
            const resp = await fetch("/api/mcp-plugins/upload?" + qs.toString(), { method: "POST", headers, body: file });
            r = await resp.json().catch(() => ({ ok: false, error: "响应解析失败" }));
          } else {
            r = await api("/api/mcp-plugins/install", { method: "POST", body: JSON.stringify({ dir, confirm: true, force: true, autostart: auto, serviceEnabled: auto, agents }) });
          }
          document.querySelectorAll(".alm-mask").forEach((x) => x.remove());
          if (r && r.ok && auto) {
            try { await api("/api/mcp-plugins/start", { method: "POST", body: JSON.stringify({ id: r.id || p.id, confirm: true }) }); } catch {}
          }
          toast(r && r.ok ? ("已更新：" + (r.id || p.id) + " " + (r.version || "")) : ("更新失败：" + ((r && r.error) || "失败")), !(r && r.ok));
        } catch (e) {
          toast("更新失败：" + (e.message || e), true);
        }
        repaint();
      };
      return;
    }
    if (act === "resync") {
      const ok = await warnConfirm("重新接管 MCP 服务", `将重新识别「${p.displayName || p.id}」受管目录（${p.sourceDir || ""}）的版本/哈希/准入并清理残留野进程后重新注册能力（用于手动运行安装脚本后的接管）。继续？`, "重新接管");
      if (!ok) return;
      const r = await api("/api/mcp-plugins/adopt", { method: "POST", body: JSON.stringify({ dir: p.sourceDir, confirm: true, force: true, allowUnmarked: true, autostart: p.serviceEnabled === true, serviceEnabled: p.serviceEnabled === true }) });
      if (r && r.ok && p.serviceEnabled === true) {
        try { await api("/api/mcp-plugins/start", { method: "POST", body: JSON.stringify({ id: r.id || p.id, confirm: true }) }); } catch {}
      }
      toast(r.ok ? ("已重新接管：" + (r.id || p.id) + " " + (r.version || "")) : ("重新接管失败：" + (r.error || "失败")), !r.ok);
      repaint();
      return;
    }
    if (act === "start" || act === "stop" || act === "pause" || act === "resume") {
      const endpoint = (act === "stop" || act === "pause") ? "pause" : (act === "start" ? "start" : "resume");
      const busyText = (act === "stop" || act === "pause") ? "暂停中…" : (act === "resume" ? "恢复中…" : "启动中…");
      const tip = (act === "stop" || act === "pause") ? "正在暂停…" : (act === "resume" ? "正在恢复…" : "正在启动…");
      const doneText = (act === "stop" || act === "pause") ? "已暂停" : (act === "resume" ? "已恢复" : "已启动");
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = busyText;
      toast(tip);
      try {
        let r = await api("/api/mcp-plugins/" + endpoint, { method: "POST", body: JSON.stringify({ id: p.id, confirm: true }) });
        if (r && r.operationId) {
          toast("已受理，处理中…");
          let final = null;
          for (let i = 0; i < 120; i++) {
            await new Promise((res) => setTimeout(res, 250));
            try {
              const st = await api("/api/mcp-plugins/op/" + encodeURIComponent(r.operationId));
              if (st.status === "done" || st.status === "failed") { final = st; break; }
            } catch {}
          }
          if (!final) { toast("状态未知，请刷新", true); return; }
          r = Object.assign({}, final.result || {}, { ok: final.status === "done", error: final.error || (final.result && final.result.error) || "" });
        }
        toast(r.ok ? doneText : ("操作失败：" + (r.error || "失败")), !r.ok);
        if (!r.ok) { btn.disabled = false; btn.textContent = oldText; }
      } catch (e) {
        toast((endpoint === "pause" ? "暂停失败：" : endpoint === "resume" ? "恢复失败：" : "启动失败：") + (e.message || e), true);
        btn.disabled = false;
        btn.textContent = oldText;
      }
      repaint();
      return;
    }
    if (act === "rollback") {
      if (!p.rollback) return toast("没有可回滚的上一版本", true);
      const pre = await api("/api/mcp-plugins/rollback", { method: "POST", body: JSON.stringify({ id: p.id, dryRun: true, restoreConfig: false }) });
      if (!pre.ok) return toast("回滚预检失败：" + (pre.error || (pre.blockers && pre.blockers[0] && pre.blockers[0].message) || ""), true);
      const ok = await warnConfirm("回滚到上一版本", `将停止运行实例并把 ${p.id} 从 ${pre.fromVersion || p.version || ""} 回滚到 ${pre.toVersion || ""}；当前 config.json 与 output/ 默认保留带入旧版，当前版本成为新的 1 份回滚备份。继续？`, "回滚");
      if (!ok) return;
      const r = await api("/api/mcp-plugins/rollback", { method: "POST", body: JSON.stringify({ id: p.id, confirm: true, restoreConfig: false }) });
      toast(r.ok ? "已回滚到 " + (r.toVersion || "") : "回滚失败：" + (r.error || ""), !r.ok);
      repaint();
      return;
    }
    if (act === "edit") {
      const agentChecks = HOSTS.map((h) => `<label style="display:inline-flex;align-items:center;gap:5px;margin:3px 12px 3px 0"><input type="checkbox" class="mcpEditAgent" value="${h}" ${p.agents && p.agents[h] && p.agents[h].enabled ? "checked" : ""}> ${h}</label>`).join("");
      modal("编辑 MCP 服务：" + esc(p.displayName || p.id), `
        <label>显示名（≤80）<input id="mcpEditName" maxlength="80" value="${esc(p.displayName || p.id)}"></label>
        <label>描述（≤200）<textarea id="mcpEditDesc" maxlength="200" rows="3">${esc(p.description || "")}</textarea></label>
        <label style="display:block">启用宿主<div class="alm-agents" style="margin-top:6px">${agentChecks}</div></label>
        <label style="display:flex;flex-direction:row;align-items:center;gap:6px"><input type="checkbox" id="mcpEditAuto" ${p.serviceEnabled !== undefined ? (p.serviceEnabled ? "checked" : "") : (p.autostart ? "checked" : "")}> 托管运行（保护）</label>
        <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mcpEditSave">保存</button></div>`);
      $("#mcpEditSave").onclick = async () => {
        const agents = {};
        body.querySelectorAll(".mcpEditAgent").forEach((x) => (agents[x.value] = x.checked));
        const payload = { id: p.id, confirm: true, displayName: $("#mcpEditName").value, description: $("#mcpEditDesc").value, serviceEnabled: $("#mcpEditAuto").checked, autostart: $("#mcpEditAuto").checked, agents };
        const r = await api("/api/mcp-plugins/update", { method: "POST", body: JSON.stringify(payload) });
        document.querySelectorAll(".alm-mask").forEach((x) => x.remove());
        if (!r.ok) return toast("保存失败：" + (r.error || ""), true);
        toast(r.integrity && r.integrity.ok === false ? "已保存，但检测到文件篡改，启动将被拒绝" : "已保存");
        repaint();
      };
      return;
    }
    if (act === "del") {
      const ok = await warnConfirm("删除 MCP 服务", `将卸载「${p.displayName || p.id}」：先强制停止该插件全部进程（含暂停保留的进程与野进程）并确认无存活，再移除宿主配置、retire skill、归档受管目录（不删原始源目录）。继续？`, "删除");
      if (!ok) return;
      const r = await api("/api/mcp-plugins/uninstall", { method: "POST", body: JSON.stringify({ id: p.id, confirm: true }) });
      toast(r.ok ? "已删除" : "删除失败：" + (r.error || ""), !r.ok);
      repaint();
    }
    } catch (e) { toast("操作失败：" + (e.message || e), true); }
  }));
}

async function renderMcpConnectors(body) {
  body.innerHTML = '<div class="alm-actions" style="margin-bottom:10px"><button class="btn" id="mcpBack">← 返回 MCP 列表</button><span class="pill muted">连接器安装 / 接管 / 日志 / 总开关</span></div><div id="mcpConnectorBody"></div>';
  $("#mcpBack").onclick = () => showPanel("MCP 服务管理");
  await renderMcpPanel($("#mcpConnectorBody"));
}

async function renderLogGovernance(body) {
  const st = await api("/api/logs/status");
  const files = st.files || [];
  const rows = files.length ? files.map((f) => `<tr><td class="mono" title="${esc(f.rel)}">${esc(f.rel)}</td><td>${fmtBytes(f.bytes)}</td><td class="mono">${esc(String(f.mtime || "").slice(0, 19).replace("T", " "))}</td><td>${esc(f.kind || "")}</td><td>${f.protected ? '<span class="pill warn">受保护</span>' : '<span class="pill muted">可轮转</span>'}</td><td class="ops"><button class="btn" data-log-view="${esc(f.rel)}">查看</button>${f.protected ? "" : `<button class="btn" data-log-rotate="${esc(f.rel)}">轮转</button>`}</td></tr>`).join("") : '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:22px">没有日志文件</td></tr>';
  body.innerHTML = `<div class="alm-actions" style="margin-bottom:10px"><button class="btn primary" id="logRefresh">刷新</button><button class="btn" id="logCleanDry">清理预演</button><button class="btn danger" id="logCleanRun">执行清理</button><span class="pill muted">总 ${fmtBytes(st.totalBytes)} · ${files.length} 文件 · 受保护 ${st.protectedCount || 0}${st.truncated ? " · 已截断扫描" : ""}</span></div>
    <div class="alm-item" style="background:#f8fafc;margin-bottom:10px"><b>日志治理</b><p>audit.log / cleanup.jsonl 受保护，不删除，只允许受控轮转；wal-before / output / history / docs 永不触碰。CLI 等价：<span class="mono">memory logs status|tail|rotate|clean</span></p></div>
    <table class="alm-table"><thead><tr><th>文件</th><th style="width:90px">大小</th><th style="width:140px">修改时间</th><th style="width:80px">类型</th><th style="width:80px">保护</th><th style="width:130px">操作</th></tr></thead><tbody>${rows}</tbody></table>
    <pre id="logTail" class="alm-log" style="display:none;margin-top:10px"></pre>`;
  $("#logRefresh").onclick = () => showPanel("日志治理");
  $("#logCleanDry").onclick = async () => {
    const r = await api("/api/logs/clean", { method: "POST", body: JSON.stringify({ dryRun: true, confirm: false }) });
    toast(`预演：将删 ${r.deleted || 0} 个文件，释放 ${fmtBytes(r.bytes)}`);
  };
  $("#logCleanRun").onclick = async () => {
    const ok = await warnConfirm("清理日志", "将按策略删除过期/超限日志；audit.log、cleanup.jsonl、wal-before、output、history、docs 受保护。继续？", "执行清理");
    if (!ok) return;
    const r = await api("/api/logs/clean", { method: "POST", body: JSON.stringify({ dryRun: false, confirm: true }) });
    toast(`已删除 ${r.deleted || 0} 个文件，释放 ${fmtBytes(r.bytes)}`);
    showPanel("日志治理");
  };
  body.querySelectorAll("[data-log-view]").forEach((b) => (b.onclick = async () => {
    const r = await api("/api/logs/tail?file=" + encodeURIComponent(b.dataset.logView) + "&lines=200");
    const pre = $("#logTail");
    pre.style.display = "block";
    pre.textContent = r.text || "(空)";
  }));
  body.querySelectorAll("[data-log-rotate]").forEach((b) => (b.onclick = async () => {
    if (!confirm("轮转 " + b.dataset.logRotate + "？保留 .1 一份旧文件。")) return;
    const r = await api("/api/logs/rotate", { method: "POST", body: JSON.stringify({ file: b.dataset.logRotate }) });
    toast(r.ok ? "已轮转" : "轮转失败：" + (r.error || ""), !r.ok);
    showPanel("日志治理");
  }));
}

async function showPanel(name) {
  const content = document.querySelector(".content");
  if (!content) return;
  if (state.mcpTimer) { clearInterval(state.mcpTimer); state.mcpTimer = 0; }
  if (state.mcpHomeTimer) { clearInterval(state.mcpHomeTimer); state.mcpHomeTimer = 0; }
  if (name === "system") name = "垃圾清理";
  if (name === "system-logs") name = "日志";
  if (name === "skills") name = "Skill";
  if (name === "mcp-home") name = "MCP 服务管理";
  if (!state.memHTML) state.memHTML = content.innerHTML;
  if (name === "memories") {
    content.innerHTML = state.memHTML;
    bindMemories();
    // 运行时横条只在记忆页显示；返回时补一次短标签与底部路径
    loadRuntime();
    await loadStats();
    await loadRows();
    return;
  }
  content.innerHTML = `<div class="alm-panel"><div class="alm-panel-hd"><h1>${esc(name)}</h1></div><div id="panelBody" class="alm-panel-bd">加载中…</div></div>`;
  const body = $("#panelBody");
  try {
    if (name === "巡检") {
      const tpl = document.getElementById("patrolTpl");
      body.innerHTML = tpl ? tpl.innerHTML : '<div class="alm-item">巡检模板缺失</div>';
      attachTabsForPanel(name, body);
      bindPatrol();
      return;
    }
    if (name === "Skill") {
      await renderSkillLibrary(body);
    } else if (name === "MCP 服务管理") {
      await renderMcpHome(body);
    } else if (name === "MCP 连接器管理") {
      await renderMcpConnectors(body);
    } else if (name === "垃圾清理") {
      await renderSweepPanel(body);
    } else if (name === "日志治理") {
      await renderLogGovernance(body);
    } else if (name === "插件管理") {
      const [cfg, rt] = await Promise.all([api("/api/config"), api("/api/runtime")]);
      const autoGui = !cfg.params || cfg.params.autoGui !== false;
      const port = (window.location && window.location.port ? Number(window.location.port) : 0) || rt.guiPort || rt.publicPort || 8784;
      body.innerHTML = `
        <div class="alm-item"><b>GUI 自启</b><p>宿主启动时是否自动拉起 GUI（autoGui）</p><label><input type="checkbox" id="plAuto" ${autoGui ? "checked" : ""}> 开启自动启动</label></div>
        <div class="alm-item"><b>项目记忆归属</b><p>按文件夹名整理；无路径的项目标记为孤儿</p><button class="btn" id="plOrganize">一键重命名项目记忆归属</button></div>
        <div class="alm-item"><b>Web 端口</b><p>默认 8784；保存 / 重启 / 保存并重启（同进程切换新端口，健康检查通过后跳转并关旧端口，失败自动回滚）</p><input id="plPort" type="number" value="${port}" style="width:110px"> <button class="btn" id="plSave">保存</button> <button class="btn" id="plRestart">重启</button> <button class="btn primary" id="plSaveRestart">保存并重启</button></div>
        <div class="alm-item"><b>备份</b><p>部分备份 30 天；全局备份每日 03:00</p><button class="btn" id="plBackup">立即全局备份</button></div>
        <div class="alm-item"><b>部分备份（可恢复）</b><div id="plBackups">加载中…</div></div>
        <div class="alm-item"><b>项目路径指派</b><p>自动修复只补有证据的项目；无路径域需人工指派。先诊断再应用。</p>
          <div class="alm-actions"><select id="plProj" style="max-width:280px"></select><input id="plProjPath" placeholder="项目目录（绝对路径）" style="min-width:260px"><button class="btn" id="plAssign">指派</button></div>
          <div class="alm-actions" style="margin-top:8px"><button class="btn" id="plRepairDry">诊断</button><button class="btn primary" id="plRepairApply">应用自动修复</button></div>
          <pre id="plRepairOut" class="alm-log" style="display:none;margin-top:8px"></pre>
        </div>`;
      $("#plAuto").onchange = async () => {
        await api("/api/config", { method: "PATCH", body: JSON.stringify({ apply: { autoGui: $("#plAuto").checked } }) });
        toast("已保存");
      };
      $("#plOrganize").onclick = async () => {
        const pre = await api("/api/projects/organize", { method: "POST", body: JSON.stringify({ dry: true }) });
        if (!confirm(`将同步 ${pre.named} 个项目名（其中 ${pre.orphan} 个无路径/孤儿），并更新这些项目下的记忆。执行？`)) return;
        const r = await api("/api/projects/organize", { method: "POST", body: JSON.stringify({ dry: false }) });
        toast(`整理完成：项目名 ${r.named} 个，同步记忆 ${r.renamed || 0} 条`);
      };
      const savePort = async () => {
        const r = await api("/api/gui/port", { method: "POST", body: JSON.stringify({ port: Number($("#plPort").value) }) });
        toast("端口已保存：" + r.port + "（重启 GUI 生效）");
        return r;
      };
      const switchPort = (target) =>
        api("/api/gui/restart", { method: "POST", body: JSON.stringify({ port: target }) }).then((r) => {
          if (r.ok && r.switched) {
            toast("已切换到端口 " + r.port + "，正在跳转…");
            setTimeout(() => (window.location.href = "http://" + window.location.hostname + ":" + r.port + "/"), 900);
          } else if (r.ok) {
            toast(r.note || "端口无变化");
          } else {
            toast("切换失败：" + r.error + "（已回滚，旧端口仍可用）", true);
          }
          return r;
        });
      $("#plSave").onclick = savePort;
      $("#plRestart").onclick = async () => switchPort(Number($("#plPort").value) || 0);
      $("#plSaveRestart").onclick = async () => {
        const r = await savePort();
        await switchPort(r.port);
      };
      $("#plBackup").onclick = async () => { await api("/api/backup", { method: "POST" }); toast("全局备份完成"); };
      const repairOut = $("#plRepairOut");
      const showRepair = (r) => {
        repairOut.style.display = "block";
        repairOut.textContent = JSON.stringify(r, null, 2).slice(0, 12000);
      };
      $("#plRepairDry").onclick = async () => {
        try { showRepair(await api("/api/projects/repair", { method: "POST", body: JSON.stringify({ apply: false }) })); }
        catch (e) { toast("诊断失败：" + e.message, true); }
      };
      $("#plRepairApply").onclick = async () => {
        if (!confirm("应用自动项目修复？只补有路径证据的项目，不猜路径。")) return;
        try { showRepair(await api("/api/projects/repair", { method: "POST", body: JSON.stringify({ apply: true, confirm: true }) })); toast("自动修复完成"); }
        catch (e) { toast("修复失败：" + e.message, true); }
      };
      $("#plAssign").onclick = async () => {
        const pid = $("#plProj").value;
        const path = $("#plProjPath").value.trim();
        if (!pid || !path) return toast("请选择项目并填写目录", true);
        try {
          const r = await api("/api/projects/assign", { method: "POST", body: JSON.stringify({ ids: [pid], path }) });
          toast("已指派：" + (r.projectName || path));
          showRepair(r);
        } catch (e) { toast("指派失败：" + e.message, true); }
      };
      api("/api/projects").then((r) => {
        const sel = $("#plProj");
        if (!sel) return;
        sel.innerHTML = '<option value="">（选择项目）</option>' + (r.items || []).map((x) => `<option value="${esc(x.id)}">${esc(x.projectName || x.label || x.id)}${x.path ? "" : "（无路径，需指派）"}</option>`).join("");
      }).catch(() => {});
      api("/api/backups").then((r) => {
        const box = $("#plBackups");
        if (!box) return;
        const items = (r.items || []).filter((x) => x.kind === "partial" && /\.(json|tar\.gz|tgz)$/i.test(x.name)).slice(-20).reverse();
        box.innerHTML = items.length
          ? items.map((x) => `<div class="alm-actions" style="margin:4px 0;align-items:center"><span class="mono">${esc(x.name)}</span><button class="btn" data-restore="${esc(x.path)}">恢复</button></div>`).join("")
          : "暂无部分备份";
        box.querySelectorAll("[data-restore]").forEach((b) => (b.onclick = async () => {
          if (!confirm("恢复备份 " + b.dataset.restore + "？已存在的 id 会跳过。")) return;
          const rr = await api("/api/backups/restore", { method: "POST", body: JSON.stringify({ file: b.dataset.restore, dryRun: false }) });
          toast("恢复完成：新增 " + rr.restored + "，跳过 " + rr.skipped);
        }));
      }).catch(() => {});
    } else if (name === "参数配置") {
      const [cfg, metaRes] = await Promise.all([api("/api/config"), api("/api/config/meta")]);
      const initial = cfg.params || {};
      const meta = metaRes.meta || {};
      const defaults = metaRes.defaults || {};
      const keys = metaRes.keys || Object.keys(meta);
      const metaFor = (k) => Object.assign({ label: k, type: "number" }, meta[k] || {});
      const groups = Array.isArray(metaRes.groups) && metaRes.groups.length ? metaRes.groups : [{ id: "ops", name: "全部参数", desc: "" }];
      const groupOf = (k) => metaFor(k).group || "ops";
      const groupLabel = (id) => (groups.find((g) => g.id === id) || {}).name || id;
      const groupOrder = Object.fromEntries(groups.map((g, i) => [g.id, i]));
      const p0Info = metaRes.p0Budget || { label: "R0 全局铁律预算", tokens: 2400, editable: true, desc: "每轮注入的 R0 全局铁律/铁律条款总预算（tokens，可编辑；默认 2400，范围 200–20000）" };
      const p0Key = "p0BudgetTokens";
      const p0Meta = metaFor(p0Key);
      const p0Cur = initial[p0Key] !== undefined ? initial[p0Key] : (p0Info.tokens == null ? 2400 : p0Info.tokens);
      const p0Card = `<div class="alm-item" style="margin-bottom:10px;background:#eff6ff"><b>${esc(p0Info.label || "R0 全局铁律预算")}（可编辑）</b>：<b>${esc(String(p0Cur))} tokens</b><br><span class="alm-hint">${esc(p0Info.desc || "每轮注入的 R0 全局铁律/铁律条款总预算（tokens，可编辑）")} 可在参数配置页或 CLI 修改。</span></div>`;
      const p0CardConfig = `<div class="alm-item" style="margin-bottom:10px;background:#eff6ff"><b>${esc(p0Info.label || "R0 全局铁律预算")}（可编辑）</b>：<input type="number" id="cfg_p0BudgetTokens" value="${esc(String(p0Cur))}" min="${esc(String(p0Meta.min))}" max="${esc(String(p0Meta.max))}" step="${esc(String(p0Meta.step || 1))}" required style="width:110px"><br><span class="alm-hint">${esc(p0Info.desc || "每轮注入的 R0 全局铁律/铁律条款总预算（tokens，可编辑）")} 保存后立即生效。</span></div>`;
      const typeLabel = (t) => (t === "bool" ? "布尔 true/false" : t === "select" ? "枚举" : "数字");
      const rangeText = (k) => {
        const d = metaFor(k);
        if (d.type === "bool") return "true / false";
        if (d.type === "select") return (d.options || []).join(" / ");
        return `${d.min} – ${d.max}${d.step ? "，步长 " + d.step : "，整数"}`;
      };
      const agentOpts = ["", "opencode", "codex", "workbuddy", "pi", "loomy"];
      body.innerHTML = `<div class="alm-tabs"><button data-tab="query" class="on">参数查询</button><button data-tab="config">参数配置</button></div><div id="cfgPane"></div>`;
      const pane = $("#cfgPane");
      let qParams = initial;
      let qAgent = "";
      const paintRows = () => {
        const kw = (($("#qKey") || {}).value || "").trim().toLowerCase();
        const ty = (($("#qType") || {}).value || "");
        const gp = (($("#qGroup") || {}).value || "");
        const list = keys.filter((k) => {
          const d = metaFor(k);
          if (gp && groupOf(k) !== gp) return false;
          if (kw && !(k.toLowerCase().includes(kw) || String(d.label || "").toLowerCase().includes(kw) || String(d.desc || "").toLowerCase().includes(kw) || groupLabel(groupOf(k)).toLowerCase().includes(kw))) return false;
          if (ty && d.type !== ty) return false;
          return true;
        }).sort((a, b) => ((groupOrder[groupOf(a)] ?? 9) - (groupOrder[groupOf(b)] ?? 9)) || (keys.indexOf(a) - keys.indexOf(b)));
        const rowsEl = $("#qRows");
        if (!rowsEl) return;
        rowsEl.innerHTML = list.length
          ? list.map((k) => {
              const d = metaFor(k);
              const v = qParams[k];
              return `<tr><td class="mono" style="color:#0f172a">${esc(k)}</td><td>${esc(d.label || "")}</td><td>${esc(groupLabel(groupOf(k)))}</td><td>${esc(v === undefined || v === null ? "" : String(v))}</td><td>${esc(String(defaults[k] === undefined ? "" : defaults[k]))}</td><td>${esc(typeLabel(d.type))}</td><td>${esc(rangeText(k))}</td><td class="wrap">${esc(d.desc || "")}</td></tr>`;
            }).join("")
          : `<tr><td colspan="8" style="color:#94a3b8;padding:20px;text-align:center">没有匹配的参数</td></tr>`;
      };
      const paintQuery = () => {
        pane.innerHTML = `${p0Card}
          <div class="alm-item" style="margin-bottom:10px;background:#f8fafc"><b>CLI 查询 / 执行说明</b><p class="mono" style="line-height:1.9">查询：memory config --json　|　按 agent 查询：memory config --agent codex --json<br>执行：memory config --apply '{"hotWindow":5000}'　|　恢复默认：memory config --clear<br>自动调参：memory tune --apply --profile cache　|　命中率审计：memory cache-audit --agent all</p></div>
          <div class="alm-toolbar">
            <input id="qKey" placeholder="参数名 / 名称 / 分类 / 说明关键字" style="width:200px">
            <select id="qGroup"><option value="">全部分类</option>${groups.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join("")}</select>
            <select id="qType"><option value="">全部类型</option><option value="number">数字</option><option value="bool">布尔</option><option value="select">枚举</option></select>
            <select id="qAgent"><option value="">全局参数</option>${agentOpts.filter(Boolean).map((a) => `<option value="${a}">${a} 覆盖</option>`).join("")}</select>
            <button class="btn primary" id="qRun">查询</button>
            <button class="btn" id="qReset">重置</button>
          </div>
          <table class="alm-table"><thead><tr><th style="width:150px">参数</th><th style="width:140px">名称（用户口径）</th><th style="width:100px">分类</th><th style="width:90px">当前值</th><th style="width:90px">默认值</th><th style="width:96px">类型</th><th style="width:150px">取值范围</th><th>说明</th></tr></thead><tbody id="qRows"></tbody></table>`;
        $("#qKey").oninput = paintRows;
        $("#qType").onchange = paintRows;
        $("#qGroup").onchange = paintRows;
        $("#qRun").onclick = async () => {
          const ag = $("#qAgent").value;
          if (ag !== qAgent) {
            qAgent = ag;
            qParams = ag ? (await api("/api/config?agent=" + encodeURIComponent(ag))).params : initial;
          }
          paintRows();
        };
        $("#qReset").onclick = () => {
          $("#qKey").value = "";
          $("#qGroup").value = "";
          $("#qType").value = "";
          $("#qAgent").value = "";
          qAgent = "";
          qParams = initial;
          paintRows();
        };
        paintRows();
      };
      const paintConfig = () => {
        const entries = keys.map((k) => ({ k, d: metaFor(k) })).filter((e) => e.k !== p0Key);
        const labelHtml = (k) => {
          const d = metaFor(k);
          const v = initial[k];
          let control = "";
          if (d.type === "bool") control = `<input type="checkbox" id="cfg_${k}" ${v !== false ? "checked" : ""}>`;
          else if (d.type === "select") control = `<select id="cfg_${k}">${(d.options || []).map((o) => `<option ${v === o ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
          else control = `<input type="number" id="cfg_${k}" value="${esc(v === undefined || v === null ? "" : v)}" min="${d.min}" max="${d.max}" step="${d.step || 1}" required>`;
          return `<label><span class="cfg-name">${esc(d.label || k)}<br><code style="font-size:10px;color:#94a3b8">${esc(k)}</code><br><span class="alm-hint">分类：${esc(groupLabel(groupOf(k)))}</span></span>${control}<span class="cfg-meta">默认 ${esc(String(defaults[k] === undefined ? "" : defaults[k]))} · 类型 ${esc(typeLabel(d.type))} · 范围 ${esc(rangeText(k))}</span><span class="cfg-desc">${esc(d.desc || "")}</span></label>`;
        };
        const groupedHtml = groups.map((g) => {
          const gs = entries.filter((e) => groupOf(e.k) === g.id);
          if (!gs.length) return "";
          return `<div class="alm-item" style="margin:4px 0 8px;background:#f1f5f9"><b>${esc(g.name)}</b> <span class="alm-hint">${esc(g.desc || "")}</span></div><div class="alm-form">${gs.map((e) => labelHtml(e.k)).join("")}</div>`;
        }).join("");
        pane.innerHTML = `${p0CardConfig}<div class="alm-item" style="margin-bottom:10px;background:#f8fafc"><b>填写规则</b><p>类型与范围由后端定义，超出范围或留空会被拒绝保存；布尔项用勾选，脱敏强度只能选 balanced / strict / off。参数已按分类归纳；名称按用户口径显示。</p></div>
          ${groupedHtml}
          <div class="alm-actions" style="margin-top:14px"><button class="btn primary" id="saveCfg">保存参数</button><button class="btn" id="resetCfg">恢复默认</button></div>`;
        $("#saveCfg").onclick = async () => {
          const apply = {};
          const bad = [];
          for (const k of keys) {
            const el = document.getElementById("cfg_" + k);
            if (!el) continue;
            el.classList.remove("cfg-invalid");
            const d = metaFor(k);
            if (d.type === "bool") { apply[k] = el.checked; continue; }
            if (d.type === "select") {
              if (!(d.options || []).includes(el.value)) { bad.push(`${d.label} 只能选 ${(d.options || []).join(" / ")}`); el.classList.add("cfg-invalid"); continue; }
              apply[k] = el.value;
              continue;
            }
            const raw = String(el.value).trim();
            const n = Number(raw);
            if (!raw || !Number.isFinite(n)) { bad.push(`${d.label} 必须填写数字`); el.classList.add("cfg-invalid"); continue; }
            if (n < d.min || n > d.max) { bad.push(`${d.label} 超出范围 ${d.min} – ${d.max}`); el.classList.add("cfg-invalid"); continue; }
            const step = d.step || 1;
            if (Math.abs(n / step - Math.round(n / step)) > 1e-6) { bad.push(`${d.label} 必须按步长 ${step} 填写`); el.classList.add("cfg-invalid"); continue; }
            apply[k] = n;
          }
          if (bad.length) return toast("未保存：" + bad[0], true);
          await api("/api/config", { method: "PATCH", body: JSON.stringify({ apply }) });
          toast("参数已保存并生效");
          showPanel("参数配置");
        };
        $("#resetCfg").onclick = async () => {
          if (!confirm("恢复全部默认参数？")) return;
          await api("/api/config", { method: "PATCH", body: JSON.stringify({ clear: true }) });
          toast("已恢复默认参数");
          showPanel("参数配置");
        };
      };
      const tabs = body.querySelectorAll(".alm-tabs button");
      tabs.forEach((b) => (b.onclick = () => {
        tabs.forEach((x) => x.classList.toggle("on", x === b));
        if (b.dataset.tab === "query") paintQuery();
        else paintConfig();
      }));
      paintQuery();
    } else if (name === "自检 / 修复") {
      const cached = await api("/api/selfcheck");
      const runSelf = () => {
        const btn = $("#runSelf");
        if (!btn) return;
        btn.disabled = true;
        btn.textContent = "运行中…（doctor + 五 agent 缓存审计）";
        api("/api/selfcheck", { method: "POST" })
          .then((fresh) => { paint(fresh); toast("自检完成"); })
          .catch((err) => { toast("自检失败: " + err.message, true); btn.disabled = false; btn.textContent = "运行自检"; });
      };
      const runFix = () => {
        const btn = $("#fixSelf");
        if (!btn) return;
        if (!window.confirm("将执行：doctor 修复、P0 冲突蒸馏合并、孤儿向量清理与计数重算。继续？")) return;
        btn.disabled = true;
        btn.textContent = "修复中…";
        api("/api/selfcheck/fix", { method: "POST" })
          .then((fresh) => {
            const problems = fresh.doctor && fresh.doctor.problems ? fresh.doctor.problems.length : 0;
            const demoted = fresh.fixed && fresh.fixed.reconciled ? fresh.fixed.reconciled.demoted || 0 : 0;
            const removed = fresh.gc ? fresh.gc.removedVectors || 0 : 0;
            toast("修复完成：问题 " + (fresh.before ? fresh.before.problems : "?") + " → " + problems + "，P0 降级 " + demoted + "，向量清理 " + removed);
            paint({ ts: fresh.ts, doctor: fresh.doctor, cache: fresh.cache, checks: fresh.checks, fixed: fresh.fixed, gc: fresh.gc, before: fresh.before });
          })
          .catch((err) => { toast("修复失败: " + err.message, true); btn.disabled = false; btn.textContent = "一键修复"; });
      };
      const paint = (d) => {
        const doc = d.doctor || {};
        const cache = d.cache || {};
        const ps = doc.problems || [];
        const notes = doc.notes || [];
        const ok = doc.ok === true && ps.length === 0;
        const cacheOk = cache && cache.ok !== false;
        const agentRows = cacheOk && cache.agents
          ? Object.values(cache.agents).map((a) => {
              if (!a || !a.ok) return `<tr><td>${esc((a && a.agent) || "?")}</td><td colspan="4" style="color:#b45309">不可用：${esc((a && a.error) || "无数据")}</td></tr>`;
              const pass = a.pass === true;
              return `<tr><td><b>${esc(a.agent)}</b></td><td>${a.judged === null ? "-" : a.judged + "%"}</td><td>${a.steadyState === null || a.steadyState === undefined ? "-" : a.steadyState + "%"}（${a.steadyN || 0} 次）</td><td>${a.recent5 == null ? "-" : a.recent5 + "%"}</td><td>${pass ? '<span class="pill ok">达标</span>' : '<span class="pill warn">未达标</span>'}</td></tr>`;
            }).join("")
          : "";
        const target = cache && cache.target != null ? cache.target + "%" : "按 agent 分档";
        const when = d.ts ? new Date(d.ts).toLocaleString() : "—";
        const ck = d.checks;
        const ckHtml = ck && !ck.error
          ? `<div class="alm-item" style="margin-top:10px"><b>标准检查项</b><p style="color:#64748b">P0 索引/冲突、向量覆盖、域数（与 CLI 的 p0-check / gc 同口径）</p>
              <table class="alm-table"><tbody>
                <tr><td style="width:110px"><b>R0/R1 铁律</b></td><td>${ck.p0.ok ? '<span class="pill ok">达标</span>' : '<span class="pill warn">异常</span>'}</td><td>可见 ${ck.p0.count} 条 · 索引 ${ck.p0.indexed} · 缺失 ${ck.p0.missing} · 悬空 ${ck.p0.stale} · 未决冲突 ${ck.p0.conflicts} · 已整流 ${ck.p0.resolved}</td></tr>
                <tr><td><b>向量覆盖</b></td><td>${ck.vectors.coverage}%</td><td>已索引 ${ck.vectors.indexed} / 条目 ${ck.vectors.entries}</td></tr>
                <tr><td><b>域</b></td><td>${ck.domains}</td><td>全局/各项目/会话域合计</td></tr>
              </tbody></table></div>`
          : (ck && ck.error ? `<div class="alm-item" style="margin-top:10px;color:#b45309"><b>标准检查项不可用</b>：${esc(ck.error)}</div>` : "");
        const fixedHtml = d.fixed
          ? `<div class="alm-item" style="margin-top:10px;background:#f0f9ff;border-color:#bae6fd"><b>上次修复</b>：P0 索引 ${esc(String(d.fixed.count ?? "-"))} 条，冲突降级 ${esc(String((d.fixed.reconciled && d.fixed.reconciled.demoted) ?? 0))} 条；孤儿向量清理 ${esc(String((d.gc && d.gc.removedVectors) ?? 0))} 条（域 ${esc(String((d.gc && d.gc.domains) ?? "-"))}）</div>`
          : "";
        const tabs = `<div class="alm-tabs"><button class="alm-tab on" data-self-tab="check">自检</button><button class="alm-tab" data-self-tab="fix">修复</button></div>`;
        const checkHtml = `<div id="selfCheck">
          <div class="alm-actions" style="margin-bottom:10px"><button class="btn primary" id="runSelf">运行自检</button><span class="pill muted">上次运行：${esc(when)}${d.cached ? "（缓存结果，打开页面不会自动重跑）" : "（本次运行）"}</span></div>
          <div class="alm-item" style="background:${ok ? "#f0fdf4" : "#fff7ed"};border-color:${ok ? "#bbf7d0" : "#fed7aa"}"><b style="color:${ok ? "#15803d" : "#b45309"}">${ok ? "✓ doctor 全部检查通过" : "⚠ doctor 发现 " + ps.length + " 个问题"}</b>${notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}</div>
          ${ckHtml}
          <div class="alm-item" style="margin-top:12px"><b>缓存命中率对照（动态目标：${target}）</b><p>数据源：各 agent 会话日志（排除首轮冷启动与 >60s 间隔的稳态口径）；CLI 等价命令 <span class="mono">memory cache-audit --agent all</span></p>
            <table class="alm-table"><thead><tr><th style="width:110px">agent</th><th>判定命中率</th><th>稳态命中率</th><th>最近 5 次</th><th style="width:90px">结果</th></tr></thead><tbody>${agentRows || '<tr><td colspan="5" style="color:#94a3b8">没有可用的会话日志（正常：新机器或尚未对话）</td></tr>'}</tbody></table>
            ${cache && cache.hints && cache.hints.length ? `<p style="color:#b45309">提示：${cache.hints.map(esc).join("；")}</p>` : ""}
          </div>
        </div>`;
        const fixHtml = `<div id="selfFix" style="display:none">
          <div class="alm-actions" style="margin-bottom:10px"><button class="btn" id="fixSelf">一键修复</button><span class="pill muted">doctor 修复、P0 冲突蒸馏合并、孤儿向量清理</span></div>
          ${fixedHtml || '<div class="alm-item" style="color:#64748b">暂无上次修复记录</div>'}
          ${ps.length ? `<div class="alm-item" style="margin-top:10px"><b>问题与修复</b>${ps.map((x) => `<div style="margin-top:8px"><span class="pill warn">${esc(x.severity)}</span> <b>${esc(x.id)}</b><p>${esc(x.detail)}</p><code>${esc(x.fix || "")}</code></div>`).join("")}</div>` : ""}
        </div>`;
        body.innerHTML = tabs + checkHtml + fixHtml;
        body.querySelectorAll("[data-self-tab]").forEach((b) => {
          b.onclick = () => {
            const tab = b.getAttribute("data-self-tab");
            body.querySelectorAll("[data-self-tab]").forEach((x) => x.classList.toggle("on", x === b));
            const c = $("#selfCheck");
            const f = $("#selfFix");
            if (c) c.style.display = tab === "check" ? "" : "none";
            if (f) f.style.display = tab === "fix" ? "" : "none";
          };
        });
        $("#runSelf").onclick = runSelf;
        const fixBtn = $("#fixSelf");
        if (fixBtn) fixBtn.onclick = runFix;
      };
      if (!cached.ts || !cached.doctor) {
        body.innerHTML = `<div class="alm-item" style="text-align:center;padding:36px 20px"><b style="font-size:15px">尚未运行过自检</b><p style="margin:10px 0 16px">打开本页不会自动执行，避免每次进入都卡住。点击下面按钮才会运行 doctor 与五 agent 缓存命中率审计，结果会保存下来供下次直接查看。</p><button class="btn primary" id="runSelf">运行自检</button></div>`;
        $("#runSelf").onclick = runSelf;
      } else {
        paint(cached);
      }
    } else if (name === "日志") {
      const today = new Date();
      const start = new Date(today.getTime() - 7 * 86400000);
      const [facets, r] = await Promise.all([
        api("/api/audit/facets").catch(() => ({ types: [], actions: [], agents: [] })),
        api("/api/audit?limit=200"),
      ]);
      const opts = (list, label) => (list || []).map((v) => `<option value="${esc(v)}">${esc(label ? label(v) : v)}</option>`).join("");
      const render = (items) => (items || []).map((x) => `<tr><td class="mono" style="color:#475569">${esc(fmtAudit(x.ts))}</td><td>${esc(x.type)}</td><td>${esc(x.action)}</td><td title="${esc(x.projectName || x.project || "")}">${esc(x.projectName || x.project || "")}</td><td>${esc(x.agent || "")}</td><td>${x.count || ""}</td><td title="${esc(x.detail || "")}" style="color:#64748b">${esc(x.detail || "")}</td></tr>`).join("");
      body.innerHTML = `<div class="alm-toolbar">
          <label>类型 <select id="auType"><option value="">全部类型</option>${opts(facets.types)}</select></label>
          <label>操作 <select id="auAction"><option value="">全部操作</option>${opts(facets.actions)}</select></label>
          <label>agent <select id="auAgent"><option value="">全部 agent</option>${opts(facets.agents)}</select></label>
          <label>开始 <input id="auFrom" type="date" value="${dateStr(start)}"></label>
          <label>结束 <input id="auTo" type="date" value="${dateStr(today)}"></label>
          <button class="btn primary" id="auQuery">查询</button>
          <button class="btn" id="auReset">刷新（最近 200 条）</button>
        </div>
        <p class="alm-hint">时间范围为闭区间（含起止日）；下拉选项来自现有日志。CLI 等价：<span class="mono">memory audit --type X --action Y --from 2026-11-01 --to 2026-11-30</span></p>
        <table class="alm-table"><thead><tr><th style="width:132px">时间</th><th style="width:110px">类型</th><th style="width:76px">操作</th><th style="width:116px">项目</th><th style="width:70px">agent</th><th style="width:54px">数量</th><th>详情</th></tr></thead><tbody id="auditRows">${render(r.items) || '<tr><td colspan="7" style="padding:20px;text-align:center;color:#94a3b8">暂无操作日志</td></tr>'}</tbody></table>`;
      const runQuery = async () => {
        const q = new URLSearchParams({ limit: "200" });
        if ($("#auType").value) q.set("type", $("#auType").value);
        if ($("#auAction").value) q.set("action", $("#auAction").value);
        if ($("#auAgent").value) q.set("agent", $("#auAgent").value);
        if ($("#auFrom").value) q.set("from", $("#auFrom").value);
        if ($("#auTo").value) q.set("to", $("#auTo").value);
        const rr = await api("/api/audit?" + q.toString());
        $("#auditRows").innerHTML = render(rr.items) || '<tr><td colspan="7" style="padding:20px;text-align:center;color:#94a3b8">没有匹配日志（可放宽起止日期或清空下拉条件）</td></tr>';
      };
      $("#auQuery").onclick = runQuery;
      $("#auReset").onclick = async () => {
        $("#auType").value = "";
        $("#auAction").value = "";
        $("#auAgent").value = "";
        $("#auFrom").value = "";
        $("#auTo").value = "";
        const rr = await api("/api/audit?limit=200");
        $("#auditRows").innerHTML = render(rr.items) || '<tr><td colspan="7" style="padding:20px;text-align:center;color:#94a3b8">暂无操作日志</td></tr>';
      };
    }
    attachTabsForPanel(name, body);
  } catch (err) {
    body.innerHTML = `<p style="color:#b91c1c">加载失败：${esc(err.message)}</p>`;
  }
}

function enableColumnResize() {
  // T503：列宽拖动/持久化恢复/非法值回落全部在 gui/col-widths.js（bindColumnResize），此处仅以浏览器 document/window 入口调用
  return colBindColumnResize({ document, window });
}

function upgradeUI() {
  const projInput = document.getElementById("projInput");
  if (projInput) projInput.style.display = "none";
  const globalSearch = document.getElementById("globalSearch");
  if (globalSearch) globalSearch.style.display = "none";
  const runtimeCard = document.querySelector(".right .runtime");
  if (runtimeCard) runtimeCard.style.display = "none";
  // 运行时横条置顶：index.html 已在工具栏下放置 #runtimeBar；旧缓存页面则补在内容区最前
  if (!document.getElementById("runtimeBar")) {
    const bar = document.createElement("div");
    bar.id = "runtimeBar";
    bar.className = "runtime-bar";
    bar.textContent = "运行时加载中…";
    const main = document.querySelector(".main");
    const content = document.querySelector(".content");
    if (main && content) main.insertBefore(bar, content);
  }
  const filters = document.querySelector(".filters");
  if (filters) {
    filters.innerHTML = `
      <div id="filterConds" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
        <input id="filterId" placeholder="记忆 id">
        <input id="filterTitle" placeholder="标题">
        <input id="filterText" placeholder="正文">
        <input id="filterProject" placeholder="项目名 / 孤儿">
        <select id="scopeSel" class="select"><option value="all">全部作用域</option><option value="project">项目</option><option value="global">全局</option></select>
        <select id="kindSel" class="select"><option value="">全部类型</option><option value="fact">事实</option><option value="user">用户</option><option value="tool">工具</option><option value="note">笔记</option></select>
        <select id="filterLayer" class="select"><option value="">全部分层（v7）</option><option value="R0">R0 全局铁律</option><option value="R1">R1 项目铁律</option><option value="M">M 项目记忆</option><option value="T">T 场景策略</option><option value="H">H 用户画像</option><option value="G">G 治理与蒸馏</option><option value="A">A 原始归档</option></select>
        <label class="chk" title="搜索/筛选时显式包含工具流水(tool-log)；管理列表默认展示，搜索默认不含"><input type="checkbox" id="filterIncludeToolLog"> 包含工具流水</label>
        <input id="filterCondition" placeholder="条件：layer=R0,kind=fact,status=active">
        <input id="filterAgents" placeholder="agent，逗号分隔">
        <select id="filterHost" class="select"><option value="">全部运行时</option><option value="opencode">OpenCode</option><option value="codex">Codex</option><option value="workbuddy">WorkBuddy</option><option value="pi">Pi</option><option value="loomy">Loomy</option></select>
        <label class="chk"><input type="checkbox" id="filterOrphan"> 孤儿</label>
      </div>
      <div id="filterActions" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px;padding-top:10px;border-top:1px dashed #e2e8f0">
        <button class="btn primary" id="btnQuery">查询</button>
        <button class="btn" id="btnAll">全选</button>
        <button class="btn" id="btnClear">取消全选</button>
        <span class="pill muted" id="selCount">已选 0</span>
        <select id="bulkAct" class="select"><option value="">批量操作</option><option value="merge">合并蒸馏（G 治理与蒸馏）</option><option value="disable">停用</option><option value="enable">启用</option><option value="p0">设为铁律（R0 全局 / R1 项目）</option><option value="p4">降为 M 项目记忆（明细）</option><option value="delete">删除</option><option value="move">移动到项目</option></select>
        <button class="btn" id="btnBulk">执行</button>
        <button class="btn" id="btnLadder" title="v7 蒸馏阶梯：M 项目记忆 → G 治理与蒸馏（要点/专题/规律候选）→ R0 全局铁律（人工确认）">蒸馏阶梯（M→G→R0）</button>
        <button class="btn" id="btnMergedP0View" title="R0/R1 铁律清单与候选：一张表按类别区分（铁律条目 / 待确认候选 / 已隔离候选 / 待裁决冲突）">R0/R1 铁律清单与候选</button>
        <span class="pill warn" id="p0PendingBadge" hidden></span>
        <button class="btn" id="btnInjections" title="最近注入的 rules/matched/shown/chars/ids">最近注入</button>
      </div>`;
  }
  function runMemQuery() {
    const val = (k) => (document.getElementById(k) ? document.getElementById(k).value.trim() : "");
    state.q = "";
    state.scope = document.getElementById("scopeSel").value;
    state.kind = document.getElementById("kindSel").value;
    state.filters = { id: val("filterId"), title: val("filterTitle"), text: val("filterText"), projectName: val("filterProject"), agents: val("filterAgents"), host: val("filterHost"), layer: val("filterLayer"), condition: val("filterCondition"), orphan: document.getElementById("filterOrphan").checked ? "1" : "", includeToolLog: (document.getElementById("filterIncludeToolLog") && document.getElementById("filterIncludeToolLog").checked) ? "1" : "" };
    state.offset = 0;
    state.selected.clear();
    loadRows();
  }
  // 条件区任一输入框/下拉按回车即查询（条件/操作已分组，查询按钮高亮）
  document.addEventListener("keydown", (e) => {
    if (e["key"] !== "Enter") return;
    const t = e.target;
    const box = document.getElementById("filterConds");
    if (t && box && box.contains(t) && (t.tagName === "INPUT" || t.tagName === "SELECT")) {
      e.preventDefault();
      runMemQuery();
    }
  });
  const project = document.querySelector(".project");
  if (project) {
    project.innerHTML = `<select id="projectSelect" style="border:0;background:transparent;font:12px inherit;color:#334155;outline:none;max-width:280px"><option value="__all__">全部项目</option><option value="">当前项目</option><option value="__global__">全局记忆</option></select><button class="btn" id="btnManageProjects" style="margin-left:8px">管理项目</button>`;
    $("#projectSelect").onchange = () => {
      const v = $("#projectSelect").value;
      state.all = v === "__all__";
      state.pid = v.startsWith("pid:") ? v.slice(4) : "";
      state.project = "";
      state.scope = v === "__global__" ? "global" : "all";
      state.selected.clear();
      state.offset = 0;
      loadStats();
      loadRows();
    };
    $("#btnManageProjects").onclick = () => openProjectManager();
  }
  document.querySelectorAll(".nav a").forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      document.querySelectorAll(".nav a").forEach((x) => x.classList.remove("active"));
      a.classList.add("active");
      showPanel(a.dataset.panel || "memories");
    };
  });
  document.addEventListener("click", function (e) {
    const kb = e.target && e.target.closest ? e.target.closest("[data-kind]") : null;
    if (kb) {
      state.kind = String(kb.getAttribute("data-kind") || "");
      document.querySelectorAll(".seg [data-kind]").forEach((b) => b.classList.toggle("on", b === kb));
      const sel = $("#kindSel");
      if (sel) sel.value = state.kind;
      state.offset = 0;
      loadRows();
      return;
    }
    const id = e.target && e.target.id;
    if (id === "btnQuery") {
      runMemQuery();
    } else if (id === "btnAll") {
      state.selected = new Set(state.allIds || []);
      document.querySelectorAll(".rowChk").forEach((c) => (c.checked = true));
      syncSelected();
    } else if (id === "btnClear") {
      state.selected.clear();
      document.querySelectorAll(".rowChk").forEach((c) => (c.checked = false));
      syncSelected();
    } else if (id === "btnBulk") bulkAction();
    else if (id === "btnImport") runImport();
    else if (id === "btnExport" || id === "btnQuickExport") pickExport();
    else if (id === "btnQuickBackup") quickBackup();
    else if (id === "btnQuickDoctor") quickDoctor();
    else if (id === "btnQuickGc") quickGc();
    else if (id === "btnLadder") runLadder();
    else if (id === "btnMergedP0View") runMergedP0View();
    else if (id === "btnInjections") loadInjections();
    else if (id === "chkAll") {
      document.querySelectorAll(".rowChk").forEach((c) => {
        c.checked = e.target.checked;
        if (c.checked) state.selected.add(c.dataset.id);
        else state.selected.delete(c.dataset.id);
      });
      syncSelected();
    }
  });
}

window.addEventListener("unhandledrejection", (e) => {
  const msg = e && e.reason && e.reason.message ? e.reason.message : String((e && e.reason) || "未知错误");
  toast("操作失败: " + msg, true);
  if (e && typeof e.preventDefault === "function") e.preventDefault();
});

// 1.4.8 整改（D1）：代理补丁已彻底移除，GUI 不再有补丁卡片与相关请求。

async function loadColdread() {
  const el = $("#coldreadState");
  if (!el) return;
  try {
    const r = await api("/api/coldread?days=1");
    if (r.timeout === true || r.stale === true) {
      el.textContent = r.timeout === true ? "⏱ 冷读超时" : "⚠ 冷读旧缓存";
      el.style.color = r.timeout === true ? "#d97706" : "#64748b";
      const d = $("#coldreadDetail");
      if (d) d.textContent = String(r.error || "冷读超时（最多等待 8s），稍后重试");
      return;
    }
    const alert = Number(r.pluginAlert) || 0;
    const available = r.split ? r.split.available !== false : true;
    el.textContent = !available ? "⚪ 不可判定" : alert > 0 ? "🔴 插件漂移 " + alert : "🟢 正常";
    el.style.color = alert > 0 ? "#e5534b" : !available ? "#64748b" : "";
    const d = $("#coldreadDetail");
    if (d) {
      d.textContent = !available
        ? "system-observe 不可用，无法判定插件 R0 全局铁律漂移。"
        : "最近 1 天：插件 R0 全局铁律漂移 " + alert + " 次" + (alert ? "（需排查注入段）" : "（未发现插件故障）");
    }
  } catch {
    el.textContent = "不可用";
  }
}

// 1.5.5：Agent 巡检（零密钥）。GUI 只生成任务、看报告；提交只走 CLI。
function setPatrolHint(text, bad) {
  const el = $("#patrolHint");
  if (!el) return;
  el.textContent = text || "—";
  el.style.color = bad ? "#b91c1c" : "";
}
function setPatrolWarn(text) {
  const el = $("#patrolWarn");
  if (el) el.textContent = text || "";
}
function patrolHostOf(id) {
  return (state.patrolHosts || []).find((h) => h.id === id) || null;
}
function splitPatrolModel(value) {
  const s = String(value || "").trim();
  const i = s.indexOf("/");
  if (i > 0) return { provider: s.slice(0, i), model: s.slice(i + 1) };
  return { provider: state.patrolModelProvider || "", model: s };
}
function patrolModelCandidates() {
  const sel = $("#patrolHost");
  const hosts = state.patrolHosts || [];
  const id = sel ? sel.value : "auto";
  const out = [];
  const push = (modelId, name, host, provider) => {
    const mid = String(modelId || "").trim();
    if (!mid) return;
    const pid = String(provider || "").trim();
    const full = pid ? pid + "/" + mid : mid;
    if (!out.some((x) => x.id === full && x.host === host)) {
      out.push({ id: full, model: mid, provider: pid, name: String(name || mid), host });
    }
  };
  if (id === "auto") {
    for (const h of hosts) {
      if (!h.detected) continue;
      if (h.model) push(h.model, h.label + " 当前", h.id, h.provider);
      for (const m of Array.isArray(h.models) ? h.models : []) {
        push(m.model || m.id, h.label + " · " + (m.name || m.id), h.id, m.provider || h.provider);
      }
    }
    return out;
  }
  const h = patrolHostOf(id);
  if (h) {
    if (h.model) push(h.model, "当前模型", h.id, h.provider);
    for (const m of Array.isArray(h.models) ? h.models : []) {
      push(m.model || m.id, m.name || m.id, h.id, m.provider || h.provider);
    }
  }
  return out;
}
function renderPatrolModelList(query) {
  const list = $("#patrolModelList");
  if (!list) return;
  const q = String(query || "").trim().toLowerCase();
  const all = patrolModelCandidates();
  const hit = q ? all.filter((x) => String(x.id).toLowerCase().includes(q) || String(x.name || "").toLowerCase().includes(q)) : all;
  list.innerHTML = "";
  if (!hit.length) {
    const d = document.createElement("div");
    d.className = "combo-empty";
    d.textContent = q ? "无匹配；可直接使用输入值" : "该宿主未读到模型；请直接输入";
    list.appendChild(d);
  } else {
    for (const m of hit.slice(0, 50)) {
      const d = document.createElement("div");
      d.className = "combo-item";
      d.setAttribute("role", "option");
      d.setAttribute("data-model", m.id);
      d.setAttribute("data-host", m.host || "");
      d.setAttribute("data-provider", m.provider || "");
      const a = document.createElement("span");
      a.textContent = m.id;
      d.appendChild(a);
      if (m.name && m.name !== m.id) {
        const s = document.createElement("span");
        s.className = "sub";
        s.textContent = m.name;
        d.appendChild(s);
      }
      list.appendChild(d);
    }
  }
  list.classList.add("open");
}
function closePatrolModelList() {
  const l = $("#patrolModelList");
  if (l) l.classList.remove("open");
}
function syncPatrolHost(autofill) {
  const sel = $("#patrolHost");
  const m = $("#patrolModel");
  if (!sel || !m) return;
  const h = patrolHostOf(sel.value);
  if (h && autofill && h.model) {
    m.value = h.provider ? h.provider + "/" + h.model : h.model;
    state.patrolModelProvider = h.provider || "";
  }
  if (h && !h.detected) m.placeholder = "该宿主未检测到，请手动填写模型";
  else if (h && !h.model) m.placeholder = "该宿主未读到当前模型，请手动填写或选择";
  else m.placeholder = "选择或输入模型，可检索";
  closePatrolModelList();
}
function renderPatrolDetected() {
  const el = $("#patrolDetected");
  if (!el) return;
  const hosts = state.patrolHosts || [];
  const avail = hosts.filter((h) => h.detected && h.model);
  const sel = $("#patrolHost");
  const cur = sel && sel.value !== "auto" ? hosts.find((h) => h.id === sel.value) : avail[0];
  el.title = avail.map((h) => h.label + " · " + h.model).join("\n");
  if (!cur) {
    el.textContent = "未检测到可用宿主模型；请选择宿主并手动填写模型。";
    el.style.color = "#b91c1c";
    return;
  }
  el.style.color = "";
  el.textContent = "当前：" + cur.label + " · " + (cur.model || "未读到模型") + (cur.source ? "（" + cur.source + "）" : "");
}
function renderPatrolTasks(tasks) {
  const box = $("#patrolTasks");
  if (!box) return;
  if (!tasks || !tasks.length) {
    box.textContent = "暂无任务；点「生成巡检任务」开始。";
    return;
  }
  box.innerHTML = tasks
    .map((t) => {
      const id = esc(t.id);
      const n = Number(t.summary && t.summary.candidates) || 0;
      const st = t.status === "done" ? "已完成" : t.status === "cancelled" ? "已停止" : "待提交";
      const cls = t.status === "done" ? "done" : t.status === "cancelled" ? "cancelled" : "";
      const rev = t.summary && t.summary.reviewerHost
        ? String(t.summary.reviewerHost) +
          (t.summary.reviewerProvider ? " / " + t.summary.reviewerProvider : "") +
          (t.summary.reviewerModel ? " · " + t.summary.reviewerModel : "")
        : "";
      const stop = t.status === "pending" ? '<button class="btn sm" data-patrol-stop="' + id + '">停止</button>' : "";
      const view = t.status === "done"
        ? '<button class="btn sm" data-patrol-view="' + id + '">查看报告</button>'
        : t.status === "cancelled"
          ? '<button class="btn sm" disabled title="任务已停止">已停止</button>'
          : '<button class="btn sm" disabled title="先复制指令，交给宿主 agent 审阅并执行 memory patrol submit；提交后才有报告">待提交</button>';
      return (
        '<div class="patrol-task">' +
        '<div class="pt-top"><code title="' + id + '">' + id + '</code><span class="pt-badge ' + cls + '">' + st + "</span></div>" +
        '<div class="pt-meta" title="候选 ' + n + (rev ? " · " + esc(rev) : "") + '">候选 ' + n + (rev ? " · " + esc(rev) : "") + "</div>" +
        '<div class="pt-acts">' +
        '<button class="btn sm" data-patrol-copy="' + id + '">复制指令</button>' +
        view +
        stop +
        '<button class="btn sm danger" data-patrol-delete="' + id + '">删除</button>' +
        "</div></div>"
      );
    })
    .join("");
}
async function loadPatrol() {
  const el = $("#patrolState");
  if (!el) return;
  try {
    const r = await api("/api/patrol");
    const cfg = r.config || {};
    const en = $("#patrolEnabled");
    const pv = $("#patrolProvider");
    const hs = $("#patrolHost");
    const md = $("#patrolModel");
    state.patrolHosts = r.hosts || [];
    if (en) en.checked = cfg.enabled === true;
    if (pv) pv.value = cfg.provider || "off";
    if (hs) hs.value = cfg.host || "auto";
    state.patrolModelProvider = cfg.reviewerProvider || "";
    if (md) md.value = cfg.model ? (cfg.reviewerProvider ? cfg.reviewerProvider + "/" + cfg.model : cfg.model) : "";
    syncPatrolHost(false);
    renderPatrolDetected();
    renderPatrolTasks(r.tasks || []);
    el.textContent = cfg.enabled ? "🟢 已启用 · " + cfg.provider : "⚪ 默认关闭";
    el.style.color = cfg.enabled ? "#1a7f37" : "";
  } catch {
    el.textContent = "不可用";
  }
}
async function savePatrol() {
  const en = $("#patrolEnabled");
  const pv = $("#patrolProvider");
  const hs = $("#patrolHost");
  const md = $("#patrolModel");
  const mm = splitPatrolModel(md ? md.value : "");
  try {
    const r = await api("/api/patrol", {
      method: "POST",
      body: JSON.stringify({
        enabled: en ? en.checked === true : false,
        provider: pv ? pv.value : "off",
        host: hs ? hs.value : "auto",
        model: mm.model,
        reviewerProvider: mm.provider,
        mode: "report",
      }),
    });
    setPatrolHint("配置已保存：" + (r.path || ""));
    await loadPatrol();
    toast("巡检配置已保存");
  } catch (e) {
    setPatrolHint("保存失败：" + e.message, true);
  }
}
async function makePatrolTask() {
  setPatrolHint("正在生成任务…");
  try {
    const hs = $("#patrolHost");
    const md = $("#patrolModel");
    const mm = splitPatrolModel(md ? md.value : "");
    const r = await api("/api/patrol/task", {
      method: "POST",
      body: JSON.stringify({ limit: 30, since: "7d", host: hs ? hs.value : "auto", model: mm.model, reviewerProvider: mm.provider }),
    });
    const rev = r.reviewer ? (r.reviewer.label || r.reviewer.host) + " / " + (r.reviewer.model || "未指定模型") : "未指定";
    setPatrolHint("任务已生成：" + r.id + " · 候选 " + ((r.summary && r.summary.candidates) || 0) + " 条 · 审阅 " + rev);
    setPatrolWarn(r.warnings && r.warnings.length ? "任务含疑似密钥模式 " + r.warnings.length + " 处，请勿外发" : "");
    await loadPatrol();
    toast("巡检任务已生成");
  } catch (e) {
    setPatrolHint("生成失败：" + e.message, true);
  }
}
async function copyPatrolCommand(id) {
  const text = "memory patrol submit " + id + " --file <findings.json>";
  try {
    await navigator.clipboard.writeText(text);
    toast("指令已复制");
  } catch {
    setPatrolHint("复制失败，请手动执行：" + text);
  }
}
async function showPatrolReport(id) {
  const pre = $("#patrolReport");
  try {
    const r = await api("/api/patrol/report?id=" + encodeURIComponent(id));
    if (pre) {
      pre.style.display = "block";
      pre.textContent = String(r.markdown || "");
    }
  } catch (e) {
    if (pre) {
      pre.style.display = "block";
      const msg = String((e && e.message) || e);
      pre.textContent = /尚未提交|未提交|PATROL_RESULT_NOT_FOUND/.test(msg)
        ? "该任务还是「待提交」：先点「复制指令」，交给宿主 agent 审阅并执行 memory patrol submit；提交后这里才会生成报告。"
        : "报告不可用：" + msg;
    }
  }
}
async function stopPatrolTask(id) {
  if (!window.confirm("停止任务 " + id + "？停止后不能再提交。")) return;
  try {
    await api("/api/patrol/stop", { method: "POST", body: JSON.stringify({ id }) });
    toast("任务已停止");
    await loadPatrol();
  } catch (e) {
    toast("停止失败：" + e.message, true);
  }
}
async function deletePatrolTask(id) {
  if (!window.confirm("删除任务 " + id + " 及其报告？不可恢复。")) return;
  try {
    await api("/api/patrol/delete", { method: "POST", body: JSON.stringify({ id, yes: true }) });
    toast("任务已删除");
    await loadPatrol();
  } catch (e) {
    toast("删除失败：" + e.message, true);
  }
}
function bindPatrol() {
  const save = $("#patrolSave");
  if (save) save.addEventListener("click", savePatrol);
  const task = $("#patrolTask");
  if (task) task.addEventListener("click", makePatrolTask);
  const refresh = $("#patrolRefresh");
  if (refresh) refresh.addEventListener("click", loadPatrol);
  const pv = $("#patrolProvider");
  if (pv) pv.addEventListener("change", () => syncPatrolHost(false));
  const hs = $("#patrolHost");
  if (hs) hs.addEventListener("change", () => syncPatrolHost(true));
  const detect = $("#patrolDetect");
  if (detect) {
    detect.addEventListener("click", async () => {
      await loadPatrol();
      toast("已重新检测宿主模型");
    });
  }
  const model = $("#patrolModel");
  if (model) {
    model.addEventListener("focus", () => renderPatrolModelList(model.value));
    model.addEventListener("input", () => renderPatrolModelList(model.value));
    model.addEventListener("keydown", (e) => {
      if (e.code === "Escape") {
        closePatrolModelList();
        return;
      }
      if (e.code === "Enter") {
        e.preventDefault();
        closePatrolModelList();
      }
    });
  }
  const toggle = $("#patrolModelToggle");
  if (toggle) {
    toggle.addEventListener("click", (e) => {
      e.preventDefault();
      const l = $("#patrolModelList");
      if (l && l.classList.contains("open")) closePatrolModelList();
      else renderPatrolModelList(model ? model.value : "");
    });
  }
  const mlist = $("#patrolModelList");
  if (mlist) {
    mlist.addEventListener("click", (e) => {
      const item = e.target && e.target.closest ? e.target.closest("[data-model]") : null;
      if (!item) return;
      const host = item.getAttribute("data-host");
      const hs = $("#patrolHost");
      if (host && hs && hs.value === "auto") {
        hs.value = host;
        syncPatrolHost(false);
        renderPatrolDetected();
      }
      state.patrolModelProvider = item.getAttribute("data-provider") || "";
      if (model) model.value = item.getAttribute("data-model");
      closePatrolModelList();
    });
  }
  if (!state.patrolDocBound) {
    state.patrolDocBound = true;
    document.addEventListener("click", (e) => {
      const combo = $("#patrolModelCombo");
      if (combo && !combo.contains(e.target)) closePatrolModelList();
    });
  }
  const box = $("#patrolTasks");
  if (box) {
    box.addEventListener("click", (e) => {
      const s = e.target && e.target.closest ? e.target.closest("[data-patrol-stop]") : null;
      if (s) {
        stopPatrolTask(s.getAttribute("data-patrol-stop"));
        return;
      }
      const d = e.target && e.target.closest ? e.target.closest("[data-patrol-delete]") : null;
      if (d) {
        deletePatrolTask(d.getAttribute("data-patrol-delete"));
        return;
      }
      const c = e.target && e.target.closest ? e.target.closest("[data-patrol-copy]") : null;
      if (c) {
        copyPatrolCommand(c.getAttribute("data-patrol-copy"));
        return;
      }
      const v = e.target && e.target.closest ? e.target.closest("[data-patrol-view]") : null;
      if (v) showPatrolReport(v.getAttribute("data-patrol-view"));
    });
  }
  loadPatrol();
}

// T201-FIRST-SCREEN-BEGIN：首屏并行加载 + 骨架屏 + 错误重试 + 10s 总超时
const FIRST_SCREEN_TIMEOUT_MS = 10000;
function skeletonRowsHtml() {
  return Array.from({ length: 6 }).map(() => '<tr class="skeleton-row"><td colspan="8"><div class="sk-line"></div></td></tr>').join("");
}
async function loadFirstScreen(opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : FIRST_SCREEN_TIMEOUT_MS;
  const errBox = document.getElementById("firstScreenError");
  const msgEl = document.getElementById("firstScreenErrorMsg");
  const rowsEl = document.getElementById("rows");
  if (errBox) errBox.hidden = true;
  if (state.firstScreenSignal && typeof state.firstScreenSignal.abort === "function") { try { state.firstScreenSignal.abort(); } catch {} }
  const ctrl = new AbortController();
  state.firstScreenSignal = ctrl.signal;
  state.firstScreenLoading = true;
  document.body.classList.add("first-screen-loading");
  document.body.classList.remove("first-screen-failed");
  if (rowsEl) rowsEl.innerHTML = skeletonRowsHtml();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ctrl.abort(); } catch {}
      reject(new Error("首屏加载超时（" + Math.max(1, Math.round(timeoutMs / 1000)) + "s）"));
    }, timeoutMs);
  });
  try {
    await Promise.race([
      Promise.all([
        loadRuntime({ strict: true }),
        loadProjects({ strict: true }),
        loadStats({ strict: true }),
        loadRows({ strict: true }),
      ]),
      timeoutPromise,
    ]);
    if (state.firstScreenSignal !== ctrl.signal) return false;
    document.body.classList.remove("first-screen-loading", "first-screen-failed");
    if (errBox) errBox.hidden = true;
    state.firstScreenLoading = false;
    loadColdread();
    return true;
  } catch (e) {
    if (state.firstScreenSignal !== ctrl.signal) return false;
    state.firstScreenLoading = false;
    document.body.classList.remove("first-screen-loading");
    document.body.classList.add("first-screen-failed");
    const msg = String((e && e.message) || e);
    if (rowsEl) rowsEl.innerHTML = '<tr><td colspan="8" style="padding:24px;text-align:center;color:#b91c1c">首屏加载失败：' + esc(msg) + '</td></tr>';
    if (errBox) { errBox.hidden = false; if (msgEl) msgEl.textContent = "首屏加载失败：" + msg + "（可点击重试）"; }
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    if (state.firstScreenSignal === ctrl.signal) state.firstScreenSignal = null;
  }
}
// T201-FIRST-SCREEN-END

bootstrapAuth().then((ok) => {
  if (!ok) return;
  bindMemories();
  const impFile = $("#importFile");
  if (impFile) impFile.addEventListener("change", onImportFile);
  refreshP0Badge();
  upgradeUI();
  syncAlmTopHeight();
  if (typeof ResizeObserver === "function") {
    try { const topEl = document.querySelector(".top"); if (topEl) new ResizeObserver(syncAlmTopHeight).observe(topEl); } catch {}
  }
  const patrolTpl = document.getElementById("patrolTpl");
  if (patrolTpl && patrolTpl.parentElement !== document.body) document.body.appendChild(patrolTpl);
  enableColumnResize();
  const firstRetry = document.getElementById("firstScreenRetry");
  if (firstRetry) firstRetry.addEventListener("click", () => { loadFirstScreen(); });
  loadFirstScreen();
});
