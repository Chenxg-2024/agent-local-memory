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
const state = { project: "", pid: "", all: true, scope: "all", kind: "", q: "", offset: 0, limit: 20, items: [], selected: new Set(), allIds: [], filters: {}, total: 0, projectDir: "", dataDir: "", patrolModelProvider: "" };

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
    if (state.all) path += (path.includes("?") ? "&" : "?") + "all=1";
    else if (state.pid) path += (path.includes("?") ? "&" : "?") + "project=pid:" + encodeURIComponent(state.pid);
    else if (state.project) path += (path.includes("?") ? "&" : "?") + "project=" + encodeURIComponent(state.project);
  }
  const headers = Object.assign(
    { "content-type": "application/json" },
    ALM_TOKEN ? { authorization: "Bearer " + ALM_TOKEN } : {},
    (opts && opts.headers) || {},
  );
  const r = await fetch(path, Object.assign({}, opts, { headers }));
  const j = await r.json().catch(() => ({ ok: false, error: "HTTP " + r.status }));
  if (r.status === 401 && ALM_TOKEN) {
    // 1.4.6：会话过期后不能靠 reload 自愈（首页不再下发新凭据），清掉旧会话并提示重新授权。
    almStoreToken("");
    ALM_TOKEN = "";
    throw new Error("会话已过期，请重新运行 memory gui");
  }
  if (!r.ok || j.ok === false) throw new Error(j.error || "HTTP " + r.status);
  return j;
}
function toast(text, bad) {
  const el = document.createElement("div");
  el.className = "alm-toast" + (bad ? " bad" : "");
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}
function closeModal() {
  const m = $("#modal");
  if (m) { m.style.display = "none"; m.innerHTML = ""; }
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
window.addEventListener("resize", closeRowMenus);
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
  m.style.display = "block";
  const wide = opts && opts.wide ? " wide" : "";
  m.innerHTML = `<div class="alm-mask" data-act="close"></div><div class="alm-modal${wide}"><div class="alm-modal-hd"><b>${esc(title)}</b><span class="alm-modal-hd-actions"><button class="icon-btn" data-act="max" title="最大化">⤢</button><button class="icon-btn" data-act="close">×</button></span></div><div class="alm-modal-bd">${html}</div></div>`;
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
  }
}

// 统一危险确认：删除类操作必须显式警告，默认「取消」。
function warnConfirm(title, message, confirmText) {
  return new Promise((resolve) => {
    modal(title, `<div class="alm-item" style="background:#fff7ed;border-color:#fed7aa"><b style="color:#9a3412">⚠ 此操作不可撤销</b><p style="color:#9a3412;margin-bottom:0">${esc(message)}</p></div>
      <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" id="wcCancel">取消</button><button class="btn primary" id="wcOk" style="background:#dc2626;border-color:#dc2626">${esc(confirmText || "确认删除")}</button></div>`);
    const done = (v) => { closeModal(); resolve(v); };
    $("#wcCancel").onclick = () => done(false);
    $("#wcOk").onclick = () => done(true);
    const mask = document.querySelector("#modal .alm-mask");
    if (mask) mask.onclick = () => done(false);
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

async function loadProjects() {
  try {
    const r = await api("/api/projects");
    const sel = $("#projectSelect");
    if (!sel) return;
    sel.innerHTML = `<option value="__all__">全部项目</option><option value="">当前项目</option><option value="__global__">全局记忆</option>` + (r.items || []).map((x) => `<option value="pid:${esc(x.id)}">${esc(x.projectName || x.label || x.id)}（${x.count}）</option>`).join("");
    if (!state.pid && !state.project) { state.all = true; sel.value = "__all__"; }
  } catch (err) { toast("项目列表失败: " + err.message, true); }
}

async function loadStats() {
  try {
    const s = await api("/api/stats");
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
  } catch (err) { toast("stats 失败: " + err.message, true); }
}

async function loadInjections() {
  try {
    const r = await api("/api/injections");
    const rows = (r.items || []).map((x) => `<tr><td class="mono">${esc(x.at || "")}</td><td>${esc(String(x.rules ?? 0))}</td><td>${esc(String(x.items ?? 0))}</td><td>${esc(String(x.chars ?? 0))}</td><td>${esc(x.where || "")}</td></tr>`).join("");
    modal("最近注入", `<p>最近 ${(r.items || []).length} 轮；数据来自本机调试日志。</p><table class="alm-table"><thead><tr><th>时间</th><th>P0 rules</th><th>items</th><th>chars</th><th>通道</th></tr></thead><tbody>${rows || '<tr><td colspan="5">暂无注入记录</td></tr>'}</tbody></table>`, { wide: true });
  } catch (err) { toast("注入记录读取失败: " + err.message, true); }
}

async function loadRuntime() {
  try {
    const r = await api("/api/runtime");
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
  } catch (err) { toast("runtime 失败: " + err.message, true); }
}

/** 记忆分级徽章：0=铁律 1–3=蒸馏层 4=明细 5=摘要 6=索引/归档（1.5.12 B 方案 P0–P6）。 */
function prioChip(p) {
  const n = Number.isFinite(Number(p)) ? Number(p) : 4;
  const cls = n === 0 ? "prio p0" : n === 1 ? "prio p1" : n === 2 ? "prio p2" : n === 3 ? "prio p3" : n === 4 ? "prio p4" : "prio px";
  const label = n === 0 ? "铁律P0" : "P" + n;
  const desc =
    n === 0 ? "铁律（每轮 system 注入）" :
    n <= 3 ? "蒸馏层 P1–P3（每轮有资格按需相关性召回）" :
    n === 4 ? "明细 P4（每轮有资格按需相关性召回）" :
    n === 5 ? "摘要+证据 P5（不自动注入）" :
    n === 6 ? "索引/归档 P6（不自动注入）" : "未知层级";
  return `<span class="${cls}" title="优先级 P${n}：${desc}">${label}</span>`;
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
    <td class="prio-cell">${prioChip(x.priority)}</td>
    <td class="proj-cell" title="${esc(x.projectName || x.projectID || "")}">${project}</td>
    <td class="title-cell"><div class="title" title="${esc(title)}">${esc(title)}</div><div class="snippet" title="${esc(snippet)}">${esc(snippet)}</div></td>
    <td class="agent-cell">${agents}</td>
    <td class="op-cell"><div class="rowMenu" data-id="${esc(x.id)}">
      <button type="button" class="rowMenuBtn" aria-haspopup="true" aria-expanded="false">操作 ▾</button>
      <div class="rowMenuList" hidden>
        <button type="button" data-act="detail">详情</button>
        <button type="button" data-act="edit">编辑</button>
        <button type="button" data-act="p0">设为铁律 P0</button>
        <button type="button" data-act="p4">降为明细 P4</button>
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

async function loadRows() {
  const p = new URLSearchParams({ scope: state.scope, limit: String(state.limit), offset: String(state.offset) });
  if (state.q) p.set("q", state.q);
  if (state.kind) p.set("kind", state.kind);
  for (const [k, v] of Object.entries(state.filters || {})) if (v) p.set(k, v);
  try {
    const r = await api("/api/memories?" + p.toString());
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
  } catch (err) { toast("加载失败: " + err.message, true); }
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
    <div class="meta"><span class="tag ${esc(rec.kind || "note")}">${esc(rec.kind || "note")}</span><span class="scope ${rec.scope === "global" ? "g" : "p"}">${rec.scope === "global" ? "全局" : "项目"}</span>${prioChip(rec.priority)}${tags}</div>
    <div class="textbox">${esc(rec.text || "")}</div>
    <div class="kv"><span>项目</span><b>${esc(rec.projectName || rec.projectID || "—")}</b><span>写入</span><b>${new Date(Number(rec.ts || Date.now())).toLocaleString()}</b><span>运行时</span><b>${esc(rec.runtime && rec.runtime.host || "—")}</b></div>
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
    if (level === 0 && !(await warnConfirm("设为铁律 P0", "P0 铁律将无条件置顶注入本机所有 agent 会话；删除或降级也需在此界面显式操作。确认？", "设为铁律"))) return;
    const body = { id, level };
    const isGlobalRow = (state.items || []).some((x) => x.id === id && x.scope === "global");
    if (level !== 0 && isGlobalRow) {
      // 1.5.12 B 方案：全局只留 P0——降级全局记录需显式确认（显式确认参数放行）。
      if (!(await warnConfirm("全局只留 P0", "全局记录默认只共享 P0 铁律；把这条全局记录降为 P4 需你显式确认（降级后不再自动跨项目注入）。确认降级？", "确认降级"))) return;
      body.allowGlobalNonP0 = true;
    }
    await api("/api/memory/priority", { method: "POST", body: JSON.stringify(body) });
    toast(level === 0 ? "已设为铁律 P0" : "已降为明细 P4");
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
    const summary = `P3 要点 ${n3} 条 · P2 专题 ${n2} 条 · P1 规律 ${n1} 条${cand ? ` · P0 铁律候选 ${cand} 条` : ""}；价值不足的蒸馏产物将留在项目级 ${pre.lowValue || 0} 项`;
    if (!(await warnConfirm("记忆蒸馏阶梯", `${summary}。执行写入？`, "执行蒸馏"))) return;
    const r = await api("/api/ladder", { method: "POST", body: JSON.stringify({ dry: false }) });
    let msg = `蒸馏完成：P3=${r.p3} P2=${r.p2} P1=${r.p1} P0=${r.p0}（留项目级 ${r.keptProject}，价值拦下 ${r.lowValue}）`;
    if ((r.candidatesP0 || []).length) msg += `；P0 候选 ${r.candidatesP0.length} 条 —— 在行操作「设为铁律 P0」逐条确认`;
    toast(msg);
    loadStats();
    loadRows();
  } catch (err) { toast("蒸馏失败: " + err.message, true); }
}

/** 1.5.12 B 方案：全局非 P0 清单（只读展示；由用户逐条展开看全文后自行决定是否升 P0；旧铁律保持原样）。 */
async function runGlobalTriage() {
  try {
    const r = await api("/api/global-triage");
    const items = r.items || [];
    const st = r.stats || {};
    const pc = r.p0Check || null;
    const statusText = (x) =>
      x.status === "triage" ? '<span class="pill warn">待处理</span>' :
      x.status === "legacyIron" ? '<span class="pill info">旧铁律·仍每轮生效</span>' :
      x.status === "p6" ? '<span class="pill muted">P6 归档·不注入</span>' :
      x.status === "p5" ? '<span class="pill muted">P5 摘要·不注入</span>' :
      x.status === "p0" ? '<span class="pill ok">已是 P0</span>' :
      x.status === "disabled" ? '<span class="pill warn">已停用</span>' : '<span class="pill muted">其他</span>';
    const budget = pc ? `当前 P0 预算：${pc.count} 条 · ${pc.p0Tokens}/${pc.p0Budget} tokens${pc.p0Over ? "（已超预算）" : ""}；超出 ${pc.p0Budget} 后仍可写入（用户最高权限），但 p0-check/自检会标红 p0Over=true，请留意剩余额度。` : "";
    const rows = items.map((x) => {
      const id = String(x.id || "");
      const canPromote = x.status === "triage";
      const ops = canPromote
        ? `<button class="btn primary" type="button" data-gt-promote="${esc(id)}" data-gt-tokens="${esc(String(Number(x.planTokens) || 0))}">设为铁律 P0</button>`
        : "";
      const main = `<tr data-gt-row="${esc(id)}" style="border-top:1px solid #e5e7eb">
        <td style="width:44px;vertical-align:top"><button class="btn" type="button" data-gt-toggle="${esc(id)}" aria-expanded="false">▸</button></td>
        <td class="mono" style="font-size:11px;word-break:break-all;vertical-align:top">${esc(id)}</td>
        <td style="vertical-align:top">${prioChip(x.priority)}</td>
        <td style="vertical-align:top">${esc(x.title || "(无标题)")}</td>
        <td style="vertical-align:top">${statusText(x)}</td>
        <td style="vertical-align:top;text-align:right">${ops}</td>
      </tr>`;
      const tags = (x.tags || []).map((t) => `<span class="pill muted">#${esc(t)}</span>`).join(" ");
      const refs = (x.refs || []).length ? `<div class="alm-hint" style="word-break:break-all">来源 refs：${esc((x.refs || []).join("、"))}</div>` : "";
      const ts = x.ts ? new Date(Number(x.ts)).toLocaleString() : "—";
      const detail = `<tr data-gt-detail="${esc(id)}" style="display:none;background:#f8fafc"><td colspan="6" style="padding:10px 12px;border-left:3px solid #2563eb">
        <div style="white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;line-height:1.65;font-size:12.5px">${esc(x.text || "")}</div>
        <div class="alm-hint" style="margin-top:8px">优先级 P${esc(String(x.priority))} · ${esc(String(x.kind || "note"))} · 写入 ${esc(ts)}${x.source ? " · 来源 " + esc(String(x.source)) : ""}${x.disabled ? " · 已停用" : ""}</div>
        <div style="margin-top:6px">${tags}</div>
        ${refs}
      </td></tr>`;
      return main + detail;
    }).join("");
    const html = `<div class="alm-item" style="background:#eff6ff;border-color:#bfdbfe;line-height:1.7">
      <b>全局只留 P0 过渡期</b>：<code>globalPriorityMax=0</code>，全局只共享 P0 铁律；下列非 P0 条目保留原位，当前不会自动注入本机上下文。<br>
      旧铁律（带铁律标签、非 P0）保持原样、仍每轮在 system 生效；<b>待处理</b>条目由你逐条展开看完整正文后决定是否升为 P0（升 P0 后每轮注入本机所有会话）。<br>
      ${esc(budget)}<br>
      统计：全局共 ${Number(st.total || items.length)} 条 · 已是 P0 ${Number(st.p0 || 0)} 条 · 旧铁律 ${Number(st.legacyIron || 0)} 条 · 待处理 ${Number(st.triage || 0)} 条 · P6 归档 ${Number(st.p6 || 0)} 条（本清单只读，不删除/不迁移任何条目）。</div>
      <div style="margin:8px 0;display:flex;gap:8px;align-items:center">
        <button class="btn" type="button" data-gt-all="expand">全部展开</button>
        <button class="btn" type="button" data-gt-all="collapse">全部收起</button>
        <span class="pill muted">${items.length} 条全局条目</span>
      </div>
      <div style="overflow:auto">
      <table class="alm-table" style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr><th style="width:44px">展开</th><th style="width:170px">ID</th><th style="width:78px">优先级</th><th>标题</th><th style="width:130px">状态</th><th style="width:120px;text-align:right">操作</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" style="padding:16px;text-align:center;color:#64748b">全局没有条目</td></tr>'}</tbody>
      </table></div>`;
    modal("全局非 P0 清单（升 P0 由你决定）", html, { wide: true });
    const detailOf = (id) => Array.from(document.querySelectorAll("tr[data-gt-detail]")).find((tr) => tr.dataset.gtDetail === id);
    document.querySelectorAll("[data-gt-toggle]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.gtToggle;
        const tr = detailOf(id);
        if (!tr) return;
        const open = tr.style.display === "none";
        tr.style.display = open ? "table-row" : "none";
        btn.textContent = open ? "▾" : "▸";
        btn.setAttribute("aria-expanded", open ? "true" : "false");
      };
    });
    document.querySelectorAll("[data-gt-all]").forEach((btn) => {
      btn.onclick = () => {
        const expand = btn.dataset.gtAll === "expand";
        document.querySelectorAll("tr[data-gt-detail]").forEach((tr) => { tr.style.display = expand ? "table-row" : "none"; });
        document.querySelectorAll("[data-gt-toggle]").forEach((b) => { b.textContent = expand ? "▾" : "▸"; b.setAttribute("aria-expanded", expand ? "true" : "false"); });
      };
    });
    document.querySelectorAll("[data-gt-promote]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.gtPromote;
        const est = Number(btn.dataset.gtTokens || 0);
        const curTok = pc ? Number(pc.p0Tokens || 0) : 0;
        const budgetTok = pc ? Number(pc.p0Budget || 2400) : 2400;
        const afterTok = curTok + (Number.isFinite(est) ? est : 0);
        const over = afterTok > budgetTok;
        const remain = Math.max(0, Math.floor((budgetTok - afterTok) / Math.max(1, est || 110)));
        const msg =
          "设为 P0 后：本机所有项目的每个会话每轮都会在 system 注入这条铁律。" +
          (pc ? "当前 P0 预算 " + pc.count + " 条 · " + curTok + "/" + budgetTok + " tokens；" : "") +
          "本条预计 +" + (Number.isFinite(est) ? est : 0) + " → 约 " + afterTok + "/" + budgetTok + " tokens" +
          (over
            ? "（超出预算！仍可写入，但 p0-check/自检将标红 p0Over=true，建议先降级/删除其它 P0）"
            : "（约还可再升 " + remain + " 条同类）") +
          "。确认设为 P0？";
        const ok = await warnConfirm("设为铁律 P0", msg, "设为铁律 P0");
        if (!ok) { runGlobalTriage(); return; }
        try {
          await api("/api/memory/priority", { method: "POST", body: JSON.stringify({ id, level: 0 }) });
          toast("已设为铁律 P0");
          await loadStats();
          await refreshP0Badge();
          setTimeout(runGlobalTriage, 200);
        } catch (err) {
          toast("设为 P0 失败: " + err.message, true);
        }
      };
    });
  } catch (err) {
    toast("全局非 P0 清单加载失败: " + err.message, true);
  }
}

/** P0 候选交互：逐条确认/否决/暂缓；树形表格，展开正文/来源/冲突/前后。 */
async function runP0Candidates() {
  try {
    const r = await api("/api/p0/candidates");
    const list = r.candidates || [];
    const quarantined = Array.isArray(r.quarantinedCandidates) ? r.quarantinedCandidates : [];
    if (!list.length && !quarantined.length) return toast("没有待确认的 P0 候选");
    const rows = list.map((c) => {
      const id = String(c.id || "");
      const rel = c.relation || "";
      const src = c.source === "import" ? (rel === "conflict" ? "导入冲突" : "导入重复") : "蒸馏";
      const why = c.why || {};
      const conflict = c.conflict || { hasConflict: false, count: 0, duplicateCount: 0, matches: [], summary: "未发现冲突分析数据", semantics: "" };
      const refs = Array.isArray(why.refs) ? why.refs : [];
      const text = String(c.text || c.excerpt || "");
      const textOk = text.trim().length > 0;
      const noText = textOk ? "" : '<div class="pill warn" style="margin:6px 0">未读取到候选正文，确认按钮已禁用；请刷新或修复数据源后再操作。</div>';
      const label = c.action === "conflict" ? "确认替换 P0" : c.action === "duplicate" ? "确认合并到 P0" : "确认晋升 P0";
      let ops = '<button class="btn primary" data-p0="confirm" data-id="' + esc(id) + '" data-rel="' + esc(rel) + '" data-action="' + esc(c.action || "") + '"' + (textOk ? "" : " disabled") + '>' + label + '</button>';
      ops += ' <button class="btn" data-p0="reject" data-id="' + esc(id) + '">否决</button>';
      ops += ' <button class="btn" data-p0="defer" data-id="' + esc(id) + '">暂缓 7 天</button>';
      if (rel === "conflict") ops += ' <button class="btn" data-p0="coexist" data-id="' + esc(id) + '">并存</button>';

      const conflictPill = conflict.hasConflict ? '<span class="pill warn">有冲突</span>' : (conflict.duplicateCount ? '<span class="pill warn">重复/相似</span>' : '<span class="pill ok">未冲突</span>');
      const conflictMatches = (Array.isArray(conflict.matches) ? conflict.matches : []).map((m) =>
        '<div style="background:#fff7ed;border:1px solid #fed7aa;padding:6px 8px;border-radius:6px;margin:5px 0"><code>' + esc(m.id || "") + '</code> <b>' + (m.relation === "conflict" ? "冲突" : m.relation === "duplicate" ? "重复/相似" : "同主题低相似（不判冲突）") + '</b> · 相似度 ' + esc(String(m.similarity == null ? "" : m.similarity)) + (m.protected ? " · 保护条" : "") + '<div style="white-space:pre-wrap;word-break:break-word;margin-top:4px">' + esc(m.text || "") + '</div></div>'
      ).join("");
      const conflictHtml = '<div>' + conflictPill + '</div><div class="alm-hint">' + esc(conflict.summary || "") + ' · 冲突 ' + esc(String(conflict.conflictCount || 0)) + ' / 重复 ' + esc(String(conflict.duplicateCount || 0)) + ' / 同主题低相似 ' + esc(String(conflict.themeOnlyCount || 0)) + '</div>' + (conflictMatches || '<div class="alm-hint" style="margin-top:4px">无匹配现有 P0（未冲突）</div>') + (conflict.semantics ? '<div class="alm-hint" style="margin-top:4px">判定：' + esc(conflict.semantics) + '</div>' : "");

      let whyHtml = "";
      if (why.kind === "import") {
        whyHtml = "导入候选 · " + (why.relation === "conflict" ? "冲突" : "重复") + " · 相似度 " + esc(String(why.similarity == null ? "" : why.similarity)) + (why.protected ? " · 保护条需再次确认" : "");
      } else {
        whyHtml = "价值分 <b>" + esc(String(why.score == null ? (c.score == null ? "" : c.score) : why.score)) + "</b>（门槛 " + esc(String(why.threshold == null ? "" : why.threshold)) + "）· 引用 " + esc(String(why.sourceCount || 0)) + " 条";
      }
      const refsHtml = refs.length
        ? refs.map((x) => '<div style="margin:4px 0;white-space:pre-wrap;word-break:break-word"><code>' + esc(x.id || "") + '</code> ' + esc(x.text || "") + '</div>').join("")
        : '<div class="alm-hint">无引用来源（仅本条 P1 自身）</div>';
      const title = c.title ? '<div class="alm-hint">标题：' + esc(c.title) + '</div>' : "";
      const tags = (c.tags || []).length ? '<div class="alm-hint">标签：' + esc((c.tags || []).join(", ")) + '</div>' : "";
      const effect = c.effect || "新建全局 P0 铁律，原 P1 降为 P3。";
      const before = c.before || (c.source === "import" ? "暂存候选（未生效）" : "当前 P1（不进入每轮 system）");
      const actionTxt = c.action === "conflict" ? "替换现有 P0" : c.action === "duplicate" ? "合并入现有 P0" : "新建全局 P0";

      const main = '<tr data-p0-row="' + esc(id) + '" style="border-top:1px solid #e5e7eb">' +
        '<td style="width:44px;vertical-align:top"><button class="btn" type="button" data-p0-toggle="' + esc(id) + '" aria-expanded="true">▾</button></td>' +
        '<td style="width:150px;vertical-align:top;word-break:break-all"><code>' + esc(id) + '</code><div class="alm-hint">' + esc(c.scope || "") + ' · ' + esc(src) + '</div></td>' +
        '<td style="width:110px;vertical-align:top"><b>' + esc(c.theme || "(无主题)") + '</b></td>' +
        '<td style="width:180px;vertical-align:top"><span class="alm-hint">前：</span>' + esc(before) + '<br><span class="alm-hint">后：</span>' + esc(actionTxt) + '</td>' +
        '<td style="width:150px;vertical-align:top"><div>' + conflictPill + '</div><div class="alm-hint">' + esc(conflict.summary || "") + '</div></td>' +
        '<td style="width:250px;vertical-align:top">' + ops + '</td></tr>';

      const detail = '<tr data-p0-detail="' + esc(id) + '" style="display:table-row;background:#f8fafc"><td colspan="6" style="padding:10px 12px;border-left:3px solid #2563eb">' +
        '<div style="margin-bottom:10px"><b>候选内容</b>' + noText + '<div style="white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;line-height:1.55;margin:4px 0">' + esc(text) + '</div>' + title + tags + '</div>' +
        '<div class="alm-grid2" style="margin:8px 0"><div><b>为什么能升级</b><p style="margin:4px 0">' + whyHtml + '</p><b>来源 / 引用</b>' + refsHtml + '</div><div><b>冲突分析（是否冲突）</b>' + conflictHtml + '</div></div>' +
        '<div style="background:#f0fdf4;border-left:3px solid #16a34a;padding:8px 10px;margin:8px 0"><b>前 → 后</b><p style="margin:4px 0"><b>前：</b>' + esc(before) + '</p><p style="margin:4px 0"><b>后：</b>' + esc(effect) + '</p></div></td></tr>';
      return main + detail;
    }).join("");

    const table = '<div style="display:flex;gap:8px;align-items:center;margin:8px 0"><b>待合并/确认候选（树形表格）</b><button class="btn" type="button" data-p0-all="expand">全部展开</button><button class="btn" type="button" data-p0-all="collapse">全部折叠</button></div>' +
      '<div style="overflow:auto;max-height:62vh"><table style="width:100%;table-layout:fixed;border-collapse:collapse;font-size:13px"><thead><tr style="background:#f1f5f9"><th style="width:44px">展</th><th>ID（独立列）</th><th>主题</th><th>前 → 后</th><th>冲突分析</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>';

    const qHtml = quarantined.length
      ? '<details class="alm-item" style="margin-top:12px"><summary><b>已隔离 ' + quarantined.length + ' 条测试/合成候选（不进入确认）</b></summary><p style="color:#6b7280;margin:6px 0">只读审计；不会自动删除、写入 P0 或执行合并。</p>' + quarantined.slice(0, 80).map((q) => '<div style="border-top:1px solid #e5e7eb;padding:7px 0"><code>' + esc(q.id) + '</code> <span class="pill muted">' + esc(q.theme || "") + '</span> <span class="pill warn">' + esc(q.reason || "污染") + '</span><p style="white-space:pre-wrap;word-break:break-word;margin:4px 0;color:#6b7280">' + esc(String(q.text || "").slice(0, 500)) + '</p></div>').join("") + (quarantined.length > 80 ? '<div class="alm-hint">仅展示前 80 条，共 ' + quarantined.length + ' 条</div>' : '') + '</details>'
      : "";

    modal("P0 候选确认", "<p>候选默认不生效；确认后才写入 P0。可确认 " + list.length + " 条；已隔离 " + quarantined.length + " 条。树形表格每行：独立 ID 列、主题、前→后、冲突分析、操作；展开行显示完整正文（自动换行）/来源/匹配现有 P0/冲突明细。</p>" + table + qHtml, { wide: true });

    document.querySelectorAll("[data-p0-toggle]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.p0Toggle;
        const detailRow = Array.from(document.querySelectorAll("tr[data-p0-detail]")).find((tr) => tr.dataset.p0Detail === id);
        if (!detailRow) return;
        const show = detailRow.style.display === "none";
        detailRow.style.display = show ? "table-row" : "none";
        btn.textContent = show ? "▾" : "▸";
        btn.setAttribute("aria-expanded", show ? "true" : "false");
      };
    });
    document.querySelectorAll("[data-p0-all]").forEach((btn) => {
      btn.onclick = () => {
        const expand = btn.dataset.p0All === "expand";
        document.querySelectorAll("tr[data-p0-detail]").forEach((tr) => { tr.style.display = expand ? "table-row" : "none"; });
        document.querySelectorAll("[data-p0-toggle]").forEach((b) => { b.textContent = expand ? "▾" : "▸"; b.setAttribute("aria-expanded", expand ? "true" : "false"); });
      };
    });

    document.querySelectorAll("[data-p0]").forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.p0;
        const id = btn.dataset.id;
        const rel = btn.dataset.rel || "";
        const action = btn.dataset.action || "";
        if (act === "confirm" && (rel === "conflict" || action === "conflict")) {
          const ok = await warnConfirm("替换现有 P0", "确认后将把匹配的现有 P0 降为 P3，候选成为新 P0。保护条会被拒绝，需再次显式确认。继续？", "替换");
          if (!ok) return;
        }
        const path =
          act === "confirm"
            ? "/api/p0/candidates/confirm"
            : act === "reject"
              ? "/api/p0/candidates/reject"
              : act === "coexist"
                ? "/api/p0/candidates/coexist"
                : "/api/p0/candidates/defer";
        const body = act === "defer" ? { ids: [id], days: 7 } : act === "coexist" ? { id } : { ids: [id], replace: act === "confirm" && (rel === "conflict" || action === "conflict") };
        try {
          const res = await api(path, { method: "POST", body: JSON.stringify(body) });
          toast(res.ok ? "已处理：" + act : "处理失败", !res.ok);
          closeModal();
          setTimeout(runP0Candidates, 200);
        } catch (err) {
          toast("处理失败: " + err.message, true);
        }
      };
    });
  } catch (err) {
    toast("P0 候选加载失败: " + err.message, true);
  }
}

/** P0 冲突对：并排 A/B，保留 A、保留 B、合并、暂缓、否决。 */
async function runP0Conflicts() {
  try {
    const r = await api("/api/p0/conflicts");
    const list = r.conflicts || [];
    if (!list.length) return toast("暂无 P0 冲突记录");
    const cards = list
      .slice(0, 12)
      .map(
        (c) =>
          `<div class="alm-item"><div class="alm-grid2"><div><b>A（P${c.aPriority == null ? "-" : c.aPriority}）</b><p>${esc(c.aText || c.a)}</p><code>${esc(c.a)}</code></div><div><b>B（P${c.bPriority == null ? "-" : c.bPriority}）</b><p>${esc(c.bText || c.b)}</p><code>${esc(c.b)}</code></div></div><p>原因：${esc(c.reason)}</p><div><button class="btn" data-conf="keep-a" data-a="${esc(c.a)}" data-b="${esc(c.b)}">保留 A</button> <button class="btn" data-conf="keep-b" data-a="${esc(c.a)}" data-b="${esc(c.b)}">保留 B</button> <button class="btn primary" data-conf="merge" data-a="${esc(c.a)}" data-b="${esc(c.b)}">合并</button> <button class="btn" data-conf="defer" data-a="${esc(c.a)}" data-b="${esc(c.b)}">暂缓</button> <button class="btn" data-conf="reject" data-a="${esc(c.a)}" data-b="${esc(c.b)}">否决 B</button></div></div>`,
      )
      .join("");
    modal(
      "P0 冲突裁决",
      `<p>并排显示 A/B；未裁决前只注入高来源，不同时注入互斥项。</p>${cards}`,
      { wide: true },
    );
    document.querySelectorAll("[data-conf]").forEach((btn) => {
      btn.onclick = async () => {
        const mode = btn.dataset.conf;
        const a = btn.dataset.a;
        const b = btn.dataset.b;
        try {
          const res = await api("/api/p0/conflicts/resolve", {
            method: "POST",
            body: JSON.stringify({ a, b, mode }),
          });
          toast(res.ok ? "已裁决：" + mode : "裁决失败", !res.ok);
          closeModal();
          setTimeout(runP0Conflicts, 200);
        } catch (err) {
          toast("裁决失败: " + err.message, true);
        }
      };
    });
  } catch (err) {
    toast("P0 冲突加载失败: " + err.message, true);
  }
}

async function bulkAction() {
  const ids = [...state.selected];
  if (!ids.length) return toast("先勾选记忆", true);
  const act = (document.querySelector("#bulkAct") || {}).value || "";
  if (!act) return toast("先选择批量操作", true);
  if (act === "merge") {
    if (ids.length < 2) return toast("至少勾选 2 条记忆", true);
    modal(
      "自动合并蒸馏",
      `<p>已选 ${ids.length} 条；将自动合并蒸馏为 1 条新记忆，旧记录全部删除。</p>
       <div class="alm-item" style="background:#f8fafc"><b>自动规则</b><br>取最完整标题 · 正文去重合并 · 保留最高优先级/类型/标签 · 新记录 refs 指回旧记录</div>
       <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mgGo">自动合并并删除旧记录</button></div>`,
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
    if (level === 0 && !(await warnConfirm("批量设为铁律 P0", `选中的 ${ids.length} 条将无条件置顶注入所有 agent 会话。确认？`, "设为铁律"))) return;
    const body = { ids, level };
    if (level !== 0) {
      const touchesGlobal = ids.some((id) => {
        const it = (state.items || []).find((x) => x.id === id);
        return !it || it.scope === "global";
      });
      if (touchesGlobal) {
        if (!(await warnConfirm("全局只留 P0", "选中项包含（或可能包含）全局记录；把全局记录降为 P4 需你显式确认（全局非 P0 不自动跨项目注入）。确认？", "确认降级"))) return;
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
  modal(editing ? "编辑记忆" : "新增记忆", `<label>标题<input id="mTitle" value="${esc(rec?.title || "")}"></label><label>正文<textarea id="mText" rows="6">${esc(rec?.text || "")}</textarea></label><div class="alm-grid2"><label>类型<select id="mKind">${["fact", "note", "user", "tool"].map((k) => `<option ${rec?.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select></label><label>作用域<select id="mScope"><option value="project" ${rec?.scope !== "global" ? "selected" : ""}>项目</option><option value="global" ${rec?.scope === "global" ? "selected" : ""}>全局</option></select></label></div><div class="alm-grid2"><label>优先级<select id="mPriority">${[[0, "P0 铁律（每轮 system 注入）"], [1, "P1 规律（蒸馏层·按需召回）"], [2, "P2 专题（蒸馏层·按需召回）"], [3, "P3 要点（蒸馏层·按需召回）"], [4, "P4 明细（默认·按需召回）"], [5, "P5 摘要+证据（不自动注入）"], [6, "P6 索引/归档（不自动注入）"]].map(([v, t]) => `<option value="${v}" ${(Number(rec?.priority ?? 4)) === v ? "selected" : ""}>${t}</option>`).join("")}</select></label><label>项目<select id="mProject"><option value="">（当前项目）</option></select></label></div><label>agent 标签（多选）<div class="alm-agents">${agentList.map((a) => `<label><input type="checkbox" class="mAgent" value="${a}" ${currentAgents.has(a) ? "checked" : ""}> ${a}</label>`).join("")}</div></label><label>标签<input id="mTags" value="${esc((rec?.tags || []).join(","))}"></label><div class="alm-gate3" id="mGate3" style="margin:10px 0;padding:10px;border:1px solid #d8dee9;border-radius:8px;background:#f8fafc"><b>写入前自检（可选；用户手动编辑不拦截保存）</b><label style="display:block;margin:6px 0"><input type="checkbox" id="mQ1"> Q1 下次新开对话没有它，AI 会做错吗？</label><label style="display:block;margin:6px 0"><input type="checkbox" id="mQ2"> Q2 这件事从现有文件、文档或系统里完全一点都查不到吗？</label><label style="display:block;margin:6px 0"><input type="checkbox" id="mQ3"> Q3 三十天后，这个信息还成立吗？</label></div><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mSave">${editing ? "保存" : "写入"}</button></div>`);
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
  $("#mPriority").onchange = syncGate;
  syncGate();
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
    const scope = $("#mScope").value;
    const toProject = $("#mProject").value;
    // 1.5.12 B 方案：全局只留 P0——把记录写成/改级为全局非 P0 前需显式确认（确认后带 allowGlobalNonP0）。
    if (scope === "global" && priority !== 0) {
      const recPrio = rec && rec.priority !== undefined ? Number(rec.priority) : 4;
      const needConfirm = !editing || rec?.scope !== "global" || recPrio !== priority || recPrio === 0;
      if (needConfirm) {
        const okG = await warnConfirm("全局只留 P0", "全局只留 P0 铁律；把这条以非 P0 优先级写入/改级到全局域需要你显式确认（全局非 P0 不自动跨项目注入）。确认保存？", "确认保存");
        if (!okG) return;
        payload.allowGlobalNonP0 = true;
      }
    }
    const btn = $("#mSave");
    const original = editing ? "保存" : "写入";
    btn.disabled = true;
    btn.textContent = "保存中…";
    try {
      if (editing) {
        await api("/api/memories/" + encodeURIComponent(rec.id), {
          method: "PATCH",
          body: JSON.stringify(Object.assign({}, payload, { scope, projectID: scope === "global" ? "" : toProject })),
        });
      } else {
        await api("/api/memories", { method: "POST", body: JSON.stringify(Object.assign({ scope }, payload)) });
      }
      btn.textContent = "已保存";
      btn.style.background = "#16a34a";
      btn.style.borderColor = "#16a34a";
      toast(editing ? "已更新" : "已写入");
      setTimeout(() => {
        closeModal();
        loadStats();
        loadRows();
      }, 320);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = original;
      btn.style.background = "";
      btn.style.borderColor = "";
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
    const rows = items.map((x) => `<tr data-id="${esc(x.id)}"><td><b>${esc(x.projectName || x.label || x.id)}</b>${x.orphan ? ' <span class="pill warn">孤儿</span>' : ""}<div class="mono">${esc(x.id)}</div></td><td>${x.count}</td><td class="mono">${esc(x.path || "未设置路径")}</td><td class="ops"><button class="btn" data-edit="${esc(x.id)}">编辑</button> <button class="btn" data-merge="${esc(x.id)}">合并到…</button> <button class="btn" data-move="${esc(x.id)}">移动记忆</button> <button class="btn" data-del="${esc(x.id)}">删除</button></td></tr>`).join("");
    modal("项目管理", `<div class="alm-actions" style="margin-bottom:8px"><button class="btn" id="btnOrganize">一键整理归属</button> <button class="btn" id="btnAssociate" title="从记录内容推断无路径项目的真实文件夹：路径证据优先，内容相似度兜底">一键关联项目文件</button><span class="alm-hint" style="margin-left:10px">同一文件夹只保留一个项目：把路径分配给某项目时，其他占用该路径的桶会自动并入。</span></div><table class="alm-table"><thead><tr><th style="width:250px">项目名称 / 别名</th><th style="width:64px">条数</th><th>文件夹</th><th style="width:300px">操作</th></tr></thead><tbody>${rows}</tbody></table>`, { wide: true });
    const body = document.querySelector("#modal .alm-modal-bd");
    body.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => openProjectForm(items.find((x) => x.id === b.dataset.edit))));
    body.querySelectorAll("[data-merge]").forEach((b) => (b.onclick = () => openProjectMerge(items.find((x) => x.id === b.dataset.merge), items)));
    body.querySelectorAll("[data-move]").forEach((b) => (b.onclick = () => openProjectMove(items.find((x) => x.id === b.dataset.move), items)));
    body.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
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
    }));
    $("#btnAssociate").onclick = async () => {
      const pre = await api("/api/projects/associate", { method: "POST", body: JSON.stringify({ dry: true }) });
      const plans = pre.plans || [];
      if (!plans.length) return toast(`没有可关联的桶（无路径 ${pre.pathless} 个，均无足够证据）`);
      const nAssign = plans.filter((x) => x.action === "assign").length;
      const nMerge = plans.filter((x) => x.action === "merge").length;
      const sample = plans.slice(0, 8).map((x) => `· ${(x.path || x.targetPid || "").slice(0, 48)}（${x.size} 条，${x.evidence}）`).join("\n");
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

function openProjectForm(item) {
  if (!item) return;
  modal("编辑项目", `<label>别名<input id="pjAlias" value="${esc(item.alias || "")}" placeholder="例如：数据分析"></label><label>文件夹<input id="pjPath" value="${esc(item.path || "")}" placeholder="D:\\work\\项目目录"></label><div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="pjSave">保存</button></div>`);
  $("#pjSave").onclick = async () => {
    const r = await api("/api/projects/update", { method: "POST", body: JSON.stringify({ id: item.id, alias: $("#pjAlias").value.trim(), path: $("#pjPath").value.trim() }) });
    closeModal();
    toast(`项目已更新：${r.projectName || item.id}，同步记忆 ${r.renamed || 0} 条`);
    loadProjects();
    loadStats();
    loadRows();
  };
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

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1073741824) return (v / 1073741824).toFixed(2) + " GB";
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return v + " B";
}

async function loadSweep() {
  const el = $("#sweepSizes");
  if (!el) return;
  try {
    const r = await api("/api/sweep/status");
    const s = r.sizes || {};
    const st = $("#sweepState");
    if (st) st.textContent = r.state && r.state.lastRun ? "上次 " + String(r.state.lastRun).slice(0, 19).replace("T", " ") : "未运行";
    el.innerHTML = `tmp ${fmtBytes(s.tmp && s.tmp.bytes)}（${(s.tmp && s.tmp.files) || 0} 文件）<br>trash ${fmtBytes(s.trash && s.trash.bytes)} · logs ${fmtBytes(s.logs && s.logs.bytes)} · hooks ${fmtBytes(s.hooks && s.hooks.bytes)}`;
  } catch (e) {
    el.textContent = "读取失败：" + (e.message || e);
  }
}

function bindSweep() {
  const dry = $("#sweepDry");
  const run = $("#sweepRun");
  const refresh = $("#sweepRefresh");
  if (refresh) refresh.onclick = () => loadSweep();
  if (dry) dry.onclick = async () => {
    const box = $("#sweepResult");
    if (box) box.textContent = "预演中…";
    try {
      const r = await api("/api/sweep/run", { method: "POST", body: JSON.stringify({ confirm: true, dryRun: true, mode: "fast" }) });
      if (box) box.textContent = r.queued ? "已排队，稍后刷新状态" : `预演：扫描 ${r.scanned || 0}，将删 ${r.deleted || 0}，释放 ${fmtBytes(r.bytes)}`;
      loadSweep();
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
      loadSweep();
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
      b.textContent = n + " 条待确认 P0";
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
      (p0 ? '<div class="alm-item">P0 检测 ' + p0.detected + " 条：直接生效 " + p0.direct + " / 近似 " + p0.similar + " / 待确认 重复 " + p0.duplicateCandidates + " · 冲突 " + p0.conflictCandidates + (p0.poolFull ? "（池已满）" : "") + "</div>" : "") +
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
    toast("导入完成：写入 " + done.written + " · 重复 " + done.duplicates + " · P0 生效 " + (p0.written || 0) + " · 待确认 " + (p0.pending || 0) + " · 备份 " + (done.backup || ""));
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

async function renderSkillLibrary(body) {
  const st = state.skillLib || (state.skillLib = { q: "", scope: "global", level: "", candidates: false, recall: "" });
  const q = new URLSearchParams();
  q.set("scope", st.scope);
  if (st.level) q.set("level", st.level);
  if (st.candidates) q.set("candidates", "1");
  const r = await api("/api/skill-registry?" + q.toString());
  const s = r.stats || {};
  const lvName = { 0: "P0", 1: "P1", 2: "P2", 9: "P9" };
  const items = (r.items || []).filter((x) => !st.q || x.name.includes(st.q) || String(x.description || "").includes(st.q));
  const synced = items.filter((x) => x.sync && Object.keys(x.sync).length).length;
  const candCount = (s.byStatus && s.byStatus.candidate) || 0;
  const rows = items.length
    ? items
        .map((x, i) => {
          const where = x.scope === "project" ? "项目" : "全局";
          const syncN = x.sync ? Object.keys(x.sync).length : 0;
          return `<tr>
        <td style="color:#94a3b8">${i + 1}</td>
        <td><div class="skill-name" title="${esc(x.name)}">${esc(x.name)}</div><div class="skill-sub" title="${esc(x.description || "")}">${esc(x.description || "（无描述）")}</div></td>
        <td><span class="pri p${esc(String(x.level))}">${esc(lvName[x.level] || "P" + x.level)}</span></td>
        <td><span class="pill ${x.status === "active" ? "ok" : "muted"}">${esc(x.status)}</span></td>
        <td><span class="pill ${x.scope === "project" ? "warn" : "muted"}">${where}</span></td>
        <td class="hint">${esc((x.triggers || []).slice(0, 4).join("、"))}</td>
        <td>${syncN ? `<span class="pill ok">${syncN} 宿主</span>` : '<span class="pill muted">未同步</span>'}</td>
        <td class="ops"><div class="rowMenu" data-name="${esc(x.name)}" data-scope="${esc(x.scope)}" data-status="${esc(x.status)}" data-project="${esc(x.projectId || "")}">
          <button type="button" class="rowMenuBtn" aria-haspopup="true" aria-expanded="false">操作 ▾</button>
          <div class="rowMenuList" hidden>
            <button type="button" data-act="preview">预览</button>
            <button type="button" data-act="edit">编辑</button>
            ${x.status === "candidate" ? '<button type="button" data-act="approve">批准 P1</button><button type="button" data-act="reject">拒绝</button>' : ""}
            ${x.status === "active" ? '<button type="button" data-act="sync">同步</button><button type="button" data-act="forceSync">强制同步（先备份）</button><button type="button" data-act="unsync">取消同步</button><button type="button" data-act="retire">退役</button>' : ""}
          </div>
        </div></td>
      </tr>`;
        })
        .join("")
    : '<tr><td colspan="8" style="padding:26px;text-align:center;color:#94a3b8">没有符合条件的 Skill</td></tr>';
  body.innerHTML = `
    <div class="skill-stats">
      <div class="skill-stat"><div class="n">${s.total || 0}</div><div class="l">库总数</div></div>
      <div class="skill-stat"><div class="n">${(s.byLevel && s.byLevel.p0) || 0}</div><div class="l">P0</div></div>
      <div class="skill-stat"><div class="n">${(s.byLevel && s.byLevel.p1) || 0}</div><div class="l">P1</div></div>
      <div class="skill-stat"><div class="n">${(s.byLevel && s.byLevel.p2) || 0}</div><div class="l">P2</div></div>
      <div class="skill-stat"><div class="n">${candCount}</div><div class="l">候选池</div></div>
      <div class="skill-stat"><div class="n">${synced}</div><div class="l">已同步条目</div></div>
    </div>
    <div class="alm-hint">只展示插件自有库，不读取宿主已有 skill；同步只写带 alm-managed 标记的文件；旧版无标记目录用「强制同步」接管（原文件先备份到 _archive/_host-adopt）。</div>
    <div class="alm-toolbar">
      <button class="btn ${st.scope === "global" ? "primary" : ""}" data-scope="global">全局级</button>
      <button class="btn ${st.scope === "project" ? "primary" : ""}" data-scope="project">项目级</button>
      <button class="btn ${st.candidates ? "primary" : ""}" data-cand="1">候选池</button>
      <input id="libQ" placeholder="名称 / 描述" value="${esc(st.q)}" style="width:160px">
      <select id="libLevel"><option value="">全部等级</option>${["p0", "p1", "p2"]
        .map((l) => `<option value="${l}" ${st.level === l ? "selected" : ""}>${l.toUpperCase()}</option>`)
        .join("")}</select>
      <button class="btn" id="libQuery">查询</button>
      <button class="btn" id="libSyncAll">同步当前作用域</button>
      <button class="btn" id="libIndex">生成索引</button>
      <button class="btn primary" id="libAdd" style="margin-left:auto">＋ 添加 Skill</button>
    </div>
    <table class="alm-table"><thead><tr><th style="width:44px">序号</th><th>名称</th><th style="width:60px">等级</th><th style="width:78px">状态</th><th style="width:64px">作用域</th><th>触发</th><th style="width:84px">同步</th><th style="width:110px">操作</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="alm-hint" style="margin-top:12px">召回测试（与 hook/插件同算法；P2 不自动召回）</div>
    <div class="alm-toolbar"><input id="libRecallQ" placeholder="输入本轮用户文本" value="${esc(st.recall)}" style="width:320px"><button class="btn primary" id="libRecallGo">测试召回</button></div>
    <pre id="libRecallOut" class="hint" style="white-space:pre-wrap;max-height:220px;overflow:auto">—</pre>`;

  const refresh = () => renderSkillLibrary(body);
  body.querySelectorAll("[data-scope]").forEach((b) => {
    b.onclick = () => {
      st.scope = b.dataset.scope === "project" ? "project" : "global";
      st.candidates = false;
      refresh();
    };
  });
  const candBtn = body.querySelector("[data-cand]");
  if (candBtn) {
    candBtn.onclick = () => {
      st.candidates = !st.candidates;
      refresh();
    };
  }
  $("#libQuery").onclick = () => {
    st.q = $("#libQ").value.trim();
    st.level = $("#libLevel").value;
    refresh();
  };
  $("#libSyncAll").onclick = async () => {
    const box = $("#libRecallOut");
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
        ? x.items.map((it) => `score=${it.score} [P${it.level}] ${it.name}  信号=${(it.signals || []).join("+")}\n${it.card}`).join("\n\n")
        : "无命中（阈值不足；P0 索引仍常驻）";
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
          modal("Skill：" + name, `<pre class="skill-preview">${esc((x.item && x.item.text) || "")}</pre>`);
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
        if (act === "retire") {
          const ok = await warnConfirm("退役 Skill", `将把「${name}」移入 _archive 并从宿主同步目录移除；历史版本保留。`, "退役");
          if (!ok) return;
          await api("/api/skill-registry/retire", { method: "POST", body: JSON.stringify({ confirm: true, name, scope }) });
          toast("已退役");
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
            <label style="display:inline-flex;align-items:center;gap:4px;margin:4px 12px 4px 0"><input type="checkbox" class="mcpAuto" data-id="${esc(p.id)}" ${p.autostart ? "checked" : ""}> 随记忆插件启动</label>
            <div style="margin:6px 0">${rows}</div>
            <div class="alm-actions"><button class="btn" data-act="apply" data-id="${esc(p.id)}">应用勾选</button><button class="btn" data-act="start" data-id="${esc(p.id)}">启动</button><button class="btn" data-act="stop" data-id="${esc(p.id)}">停止</button><button class="btn" data-act="log" data-id="${esc(p.id)}">日志</button><button class="btn danger" data-act="uninstall" data-id="${esc(p.id)}">卸载</button></div>
          </div>`;
        }).join("")
      : '<div class="alm-item">尚未登记 MCP 插件。选择插件目录后识别/安装。</div>';
    const agentChecks = HOSTS.map((h) => `<label style="margin-right:10px"><input type="checkbox" class="mcpInstAgent" value="${h}"> ${h}</label>`).join("");
    body.innerHTML = `
      <div class="alm-item"><b>MCP 插件总开关</b><p>全局关闭后，所有插件的 autostart 都不执行；单插件开关仍保留。</p><label><input type="checkbox" id="mcpEnabled" ${r.enabled ? "checked" : ""}> 启用 MCP 插件体系</label></div>
      <div class="alm-item"><b>安装/接管</b><p>选择本地插件目录或 ZIP 包（如 plugin-glm 0.8.10）。ZIP 自动解压到 ~/.agent-memory/mcp-plugins 并纳入管理；已知插件先执行自身安装器。安装前会识别版本、传输、lifecycle 命令与 skill；需确认后才执行。</p>
        <div class="alm-actions" style="margin-bottom:8px"><button class="btn primary" id="mcpGithubBtn2">获取 GitHub 最新版</button><span class="alm-hint">仅白名单 Chenxg-2024/plugin-glm；下载后需安装，不等于可运行</span></div>
        <div class="alm-actions"><input id="mcpDir" placeholder="插件目录或 ZIP 路径" style="min-width:360px"><button class="btn" id="mcpDetect">识别</button><button class="btn primary" id="mcpInstall">安装</button></div>
        <div class="alm-actions" style="margin-top:8px"><input id="mcpHash" placeholder="可选：发布页 SHA-256（建议粘贴）" style="min-width:260px"><input type="file" id="mcpZip" accept=".zip"><button class="btn primary" id="mcpZipInstall">上传 ZIP 并安装</button></div>
        <label style="display:block;margin-top:6px"><input type="checkbox" id="mcpAdopt"> 仅接管（不复制到受管目录）</label>
        <label style="display:block;margin-top:4px"><input type="checkbox" id="mcpAutoInstall"> 安装后随记忆插件启动</label>
        <div style="margin-top:6px">${agentChecks}</div>
        <pre id="mcpDetectOut" class="alm-log" style="margin-top:8px;display:none"></pre>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin:10px 0"><b>已登记插件</b><button class="btn" id="mcpRefresh">刷新</button></div>
      <div id="mcpList">${cards}</div>
      <pre id="mcpLog" class="alm-log" style="display:none;margin-top:10px"></pre>`;
    if ($("#mcpGithubBtn2")) $("#mcpGithubBtn2").onclick = openGithubLatestPanel;
    if ($("#mcpEnabled")) $("#mcpEnabled").onchange = async () => {
      await api("/api/mcp-plugins/enabled", { method: "POST", body: JSON.stringify({ enabled: $("#mcpEnabled").checked }) });
      toast("MCP 插件总开关已保存");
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
      if (!confirm("将安装/接管插件：\n" + dir + "\n启用宿主：" + (agents.join(",") || "无") + "\n\nZIP 会自动解压到 ~/.agent-memory/mcp-plugins；这会写入宿主 MCP 配置并导入 P1 skill，确认执行？")) return;
      try {
        const r = await api("/api/mcp-plugins/install", { method: "POST", body: JSON.stringify({ dir, agents, autostart: $("#mcpAutoInstall").checked, adopt: $("#mcpAdopt").checked, hash: $("#mcpHash").value.trim(), confirm: true }) });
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
        const qs = new URLSearchParams({ agents: agents.join(","), autostart: $("#mcpAutoInstall").checked ? "1" : "0" });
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
      await api("/api/mcp-plugins/autostart", { method: "POST", body: JSON.stringify({ id: el.dataset.id, enabled: el.checked }) });
      toast("autostart 已保存");
    }));
    body.querySelectorAll("[data-act]").forEach((btn) => (btn.onclick = async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      try {
        if (act === "apply") {
          const agents = {};
          body.querySelectorAll('.mcpAgent[data-id="' + CSS.escape(id) + '"]').forEach((x) => (agents[x.dataset.agent] = x.checked));
          const r = await api("/api/mcp-plugins/agents", { method: "POST", body: JSON.stringify({ id, agents }) });
          const bad = Object.entries(r.results || {}).filter(([, v]) => v && v.ok === false);
          toast(bad.length ? "部分宿主失败：" + bad.map(([k]) => k).join(",") : "已应用", bad.length > 0);
        } else if (act === "start" || act === "stop") {
          const r = await api("/api/mcp-plugins/" + act, { method: "POST", body: JSON.stringify({ id }) });
          toast(act + "：" + (r.ok ? "OK" : r.error));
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
        if (act !== "log") paint();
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
  const tpl = document.getElementById("sweepTpl");
  body.innerHTML = tpl ? tpl.innerHTML : '<div class="alm-item">垃圾清理模板缺失</div>';
  const deep = $("#sweepDryDeep");
  if (deep) deep.onclick = async () => {
    const box = $("#sweepResult");
    if (box) box.textContent = "深度预演中…";
    try {
      const r = await api("/api/sweep/run", { method: "POST", body: JSON.stringify({ confirm: true, dryRun: true, mode: "deep" }) });
      if (box) box.textContent = r.queued ? "已排队，稍后刷新状态" : `深度预演：扫描 ${r.scanned || 0}，将删 ${r.deleted || 0}，释放 ${fmtBytes(r.bytes)}`;
      loadSweep();
    } catch (e) { if (box) box.textContent = "预演失败：" + (e.message || e); }
  };
  bindSweep();
  const cfgBox = $("#sweepConfigBox");
  if (cfgBox) {
    try {
      const c = await api("/api/sweep/config");
      const v = c.config || c;
      cfgBox.innerHTML = `配置：项目回收站 ${esc(String(v.trashDays ?? v.projectTrashDays ?? "—"))} 天 · 日志 ${esc(String(v.logMaxMB ?? "—"))}MB 上限 / 单文件 ${esc(String(v.logRotateMB ?? "—"))}MB / 保留 ${esc(String(v.logDays ?? "—"))} 天 · MCP 归档 ${esc(String(v.mcpArchiveDays ?? "—"))} 天 <span class="mono">（memory sweep config / memory config）</span>`;
    } catch { cfgBox.textContent = "配置读取失败（可用 CLI memory sweep config 查看）"; }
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

async function renderMcpHome(body) {
  const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];
  state.mcpFilters = state.mcpFilters || { q: "", status: "all", running: "all", transport: "all" };
  let inFlight = false;
  const paint = async (refreshFirst) => {
    if (inFlight) return;
    inFlight = true;
    try {
      if (refreshFirst) {
        try { await api("/api/mcp-plugins/refresh", { method: "POST" }); } catch {}
      }
      const qs = new URLSearchParams(state.mcpFilters).toString();
      const r = await api("/api/mcp-plugins" + (qs ? "?" + qs : ""));
      const items = r.items || [];
      body.innerHTML = `<div class="mcp-home-hd"><div><h1 style="margin:0;font-size:20px">MCP 服务管理</h1><p class="alm-hint" style="margin:6px 0 0">安装 MCP 服务，为 AI 扩展更多工具能力</p></div><div class="alm-actions"><button class="btn" id="mcpGithubBtn">获取 GitHub 最新版</button><button class="btn primary" id="mcpConnectorBtn">MCP 连接器管理</button></div></div>
        <div class="alm-toolbar" style="margin-top:14px">
          <input id="mcpQ" placeholder="搜索 id / 名称 / 描述 / 版本 / 地址" value="${esc(state.mcpFilters.q)}" style="width:260px">
          <select id="mcpStatus"><option value="all">全部启用态</option><option value="on">已开启</option><option value="off">已关闭</option></select>
          <select id="mcpRunning"><option value="all">全部运行态</option><option value="running">运行中</option><option value="stopped">已停止</option><option value="error">异常</option></select>
          <select id="mcpTransport"><option value="all">全部传输</option><option value="remote">remote</option><option value="stdio">stdio</option></select>
          <button class="btn primary" id="mcpQuery">查询</button>
          <button class="btn" id="mcpReset">重置</button>
          <span class="pill muted" id="mcpCount">${items.length} / ${r.total || 0}</span>
        </div>
        <div id="mcpCards" class="mcp-grid"></div>`;
      $("#mcpStatus").value = state.mcpFilters.status;
      $("#mcpRunning").value = state.mcpFilters.running;
      $("#mcpTransport").value = state.mcpFilters.transport;
      $("#mcpCards").innerHTML = items.map((p) => mcpCardHtml(p)).join("");
      if (r.total !== 0 && items.length === 0) $("#mcpCards").innerHTML = '<div class="alm-item" style="text-align:center;padding:28px">没有匹配的 MCP 服务<button class="btn" id="mcpReset2" style="margin-left:10px">重置查询</button></div>';
      const reset2 = $("#mcpReset2");
      if (reset2) reset2.onclick = () => { state.mcpFilters = { q: "", status: "all", running: "all", transport: "all" }; paint(false); };
      $("#mcpConnectorBtn").onclick = () => showPanel("MCP 连接器管理");
      if ($("#mcpGithubBtn")) $("#mcpGithubBtn").onclick = openGithubLatestPanel;
      $("#mcpQuery").onclick = () => {
        state.mcpFilters.q = $("#mcpQ").value.trim();
        state.mcpFilters.status = $("#mcpStatus").value;
        state.mcpFilters.running = $("#mcpRunning").value;
        state.mcpFilters.transport = $("#mcpTransport").value;
        paint(false);
      };
      $("#mcpReset").onclick = () => { state.mcpFilters = { q: "", status: "all", running: "all", transport: "all" }; paint(false); };
      bindMcpCardActions(body, items, HOSTS, () => paint(false));
    } finally { inFlight = false; }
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

function mcpCardHtml(p) {
  const enabledAgents = Object.entries(p.agents || {}).filter(([, v]) => v && v.enabled).map(([k]) => k);
  const icon = String(p.displayName || p.id || "M").slice(0, 1).toUpperCase();
  const st = p.state || "stopped";
  const pillCls = st === "running" ? "ok" : st === "pending" ? "warn" : (st === "error" || st === "tampered") ? "bad" : "muted";
  const pillStyle = pillCls === "bad" ? ' style="background:#fee2e2;color:#b91c1c"' : pillCls === "warn" ? ' style="background:#fff7ed;color:#c2410c"' : "";
  return `<div class="mcp-card" data-id="${esc(p.id)}">
    <div class="mcp-card-hd"><div class="mcp-ico">${esc(icon)}</div><div class="mcp-name"><b title="${esc(p.displayName || p.id)}">${esc(p.displayName || p.id)}</b><span class="mono" title="${esc(p.id + " · v" + (p.version || ""))}">${esc(p.id)} · v${esc(p.version || "")}</span></div><span class="pill ${pillCls}"${pillStyle} title="${esc(p.pill || "")}">${esc(p.pill || "")}</span></div>
    <div class="mcp-line" title="${esc((p.transport || "") + " " + (p.url || "stdio"))}">${esc(p.transport || "stdio")}${p.url ? " · " + esc(p.url) : ""}</div>
    <div class="mcp-line" title="${esc(enabledAgents.join(", ") || "未启用宿主")}">宿主 ${enabledAgents.length}${enabledAgents.length ? "：" + esc(enabledAgents.join(", ")) : ""}</div>
    <div class="mcp-card-ft"><label title="autostart 意图：随记忆插件 setup/cleanup 启停；运行事实以状态 pill 为准"><input type="checkbox" class="mcpToggle" data-id="${esc(p.id)}" ${p.autostart ? "checked" : ""}> 随记忆插件自动启停</label><div class="mcp-acts"><button class="btn" data-mcp-act="edit" data-id="${esc(p.id)}">编辑</button><button class="btn danger" data-mcp-act="del" data-id="${esc(p.id)}">删除</button></div></div>
  </div>`;
}

function bindMcpCardActions(body, items, HOSTS, repaint) {
  body.querySelectorAll(".mcpToggle").forEach((el) => (el.onchange = async () => {
    el.disabled = true;
    try {
      const r = await api("/api/mcp-plugins/toggle", { method: "POST", body: JSON.stringify({ id: el.dataset.id, enabled: el.checked }) });
      if (!r.ok) toast(r.error || "切换失败", true);
      else toast(el.checked ? "已开启并尝试启动" : "已关闭");
    } catch (e) { toast("切换失败：" + e.message, true); }
    el.disabled = false;
    repaint();
  }));
  body.querySelectorAll("[data-mcp-act]").forEach((btn) => (btn.onclick = async () => {
    const p = items.find((x) => x.id === btn.dataset.id);
    if (!p) return;
    if (btn.dataset.mcpAct === "edit") {
      const agentChecks = HOSTS.map((h) => `<label style="display:inline-flex;align-items:center;gap:5px;margin:3px 12px 3px 0"><input type="checkbox" class="mcpEditAgent" value="${h}" ${p.agents && p.agents[h] && p.agents[h].enabled ? "checked" : ""}> ${h}</label>`).join("");
      modal("编辑 MCP 服务：" + esc(p.displayName || p.id), `
        <label>显示名（≤80）<input id="mcpEditName" maxlength="80" value="${esc(p.displayName || p.id)}"></label>
        <label>描述（≤200）<textarea id="mcpEditDesc" maxlength="200" rows="3">${esc(p.description || "")}</textarea></label>
        <label style="display:block">启用宿主<div class="alm-agents" style="margin-top:6px">${agentChecks}</div></label>
        <label style="display:flex;flex-direction:row;align-items:center;gap:6px"><input type="checkbox" id="mcpEditAuto" ${p.autostart ? "checked" : ""}> 随记忆插件自动启停</label>
        <div class="alm-modal-ft" style="padding:12px 0 0"><button class="btn" data-act="close">取消</button><button class="btn primary" id="mcpEditSave">保存</button></div>`);
      $("#mcpEditSave").onclick = async () => {
        const agents = {};
        body.querySelectorAll(".mcpEditAgent").forEach((x) => (agents[x.value] = x.checked));
        const payload = { id: p.id, confirm: true, displayName: $("#mcpEditName").value, description: $("#mcpEditDesc").value, autostart: $("#mcpEditAuto").checked, agents };
        const r = await api("/api/mcp-plugins/update", { method: "POST", body: JSON.stringify(payload) });
        document.querySelectorAll(".alm-mask").forEach((x) => x.remove());
        if (!r.ok) return toast("保存失败：" + (r.error || ""), true);
        toast(r.integrity && r.integrity.ok === false ? "已保存，但检测到文件篡改，启动将被拒绝" : "已保存");
        repaint();
      };
      return;
    }
    if (btn.dataset.mcpAct === "del") {
      const ok = await warnConfirm("删除 MCP 服务", `将卸载「${p.displayName || p.id}」：移除宿主配置、retire skill，受管目录归档（不删原始源目录）。若插件仍在运行会先尝试停止；不支持停止时会拒绝。继续？`, "删除");
      if (!ok) return;
      try {
        const r = await api("/api/mcp-plugins/uninstall", { method: "POST", body: JSON.stringify({ id: p.id, confirm: true }) });
        toast(r.ok ? "已删除" : "删除失败：" + (r.error || ""), !r.ok);
      } catch (e) { toast("删除失败：" + e.message, true); }
      repaint();
    }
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
      const port = rt.port || 8784;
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
        const list = keys.filter((k) => {
          const d = metaFor(k);
          if (kw && !(k.toLowerCase().includes(kw) || String(d.label || "").toLowerCase().includes(kw))) return false;
          if (ty && d.type !== ty) return false;
          return true;
        });
        const rowsEl = $("#qRows");
        if (!rowsEl) return;
        rowsEl.innerHTML = list.length
          ? list.map((k) => {
              const d = metaFor(k);
              const v = qParams[k];
              return `<tr><td class="mono" style="color:#0f172a">${esc(k)}</td><td>${esc(d.label || "")}</td><td>${esc(v === undefined || v === null ? "" : String(v))}</td><td>${esc(String(defaults[k] === undefined ? "" : defaults[k]))}</td><td>${esc(typeLabel(d.type))}</td><td>${esc(rangeText(k))}</td><td class="wrap">${esc(d.desc || "")}</td></tr>`;
            }).join("")
          : `<tr><td colspan="7" style="color:#94a3b8;padding:20px;text-align:center">没有匹配的参数</td></tr>`;
      };
      const paintQuery = () => {
        pane.innerHTML = `<div class="alm-item" style="margin-bottom:10px;background:#f8fafc"><b>CLI 查询 / 执行说明</b><p class="mono" style="line-height:1.9">查询：memory config --json　|　按 agent 查询：memory config --agent codex --json<br>执行：memory config --apply '{"hotWindow":5000}'　|　恢复默认：memory config --clear<br>自动调参：memory tune --apply --profile cache　|　命中率审计：memory cache-audit --agent all</p></div>
          <div class="alm-toolbar">
            <input id="qKey" placeholder="参数名 / 说明关键字" style="width:190px">
            <select id="qType"><option value="">全部类型</option><option value="number">数字</option><option value="bool">布尔</option><option value="select">枚举</option></select>
            <select id="qAgent"><option value="">全局参数</option>${agentOpts.filter(Boolean).map((a) => `<option value="${a}">${a} 覆盖</option>`).join("")}</select>
            <button class="btn primary" id="qRun">查询</button>
            <button class="btn" id="qReset">重置</button>
          </div>
          <table class="alm-table"><thead><tr><th style="width:150px">参数</th><th style="width:130px">名称</th><th style="width:90px">当前值</th><th style="width:90px">默认值</th><th style="width:96px">类型</th><th style="width:150px">取值范围</th><th>说明</th></tr></thead><tbody id="qRows"></tbody></table>`;
        $("#qKey").oninput = paintRows;
        $("#qType").onchange = paintRows;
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
          $("#qType").value = "";
          $("#qAgent").value = "";
          qAgent = "";
          qParams = initial;
          paintRows();
        };
        paintRows();
      };
      const paintConfig = () => {
        pane.innerHTML = `<div class="alm-item" style="margin-bottom:10px;background:#f8fafc"><b>填写规则</b><p>类型与范围由后端定义，超出范围或留空会被拒绝保存；布尔项用勾选，脱敏强度只能选 balanced / strict / off。</p></div>
          <div class="alm-form">${keys.map((k) => {
            const d = metaFor(k);
            const v = initial[k];
            let control = "";
            if (d.type === "bool") control = `<input type="checkbox" id="cfg_${k}" ${v !== false ? "checked" : ""}>`;
            else if (d.type === "select") control = `<select id="cfg_${k}">${(d.options || []).map((o) => `<option ${v === o ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
            else control = `<input type="number" id="cfg_${k}" value="${esc(v === undefined || v === null ? "" : v)}" min="${d.min}" max="${d.max}" step="${d.step || 1}" required>`;
            return `<label><span class="cfg-name">${esc(d.label || k)}<br><code style="font-size:10px;color:#94a3b8">${esc(k)}</code></span>${control}<span class="cfg-meta">默认 ${esc(String(defaults[k] === undefined ? "" : defaults[k]))} · 类型 ${esc(typeLabel(d.type))} · 范围 ${esc(rangeText(k))}</span><span class="cfg-desc">${esc(d.desc || "")}</span></label>`;
          }).join("")}</div>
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
                <tr><td style="width:110px"><b>P0 铁律</b></td><td>${ck.p0.ok ? '<span class="pill ok">达标</span>' : '<span class="pill warn">异常</span>'}</td><td>可见 ${ck.p0.count} 条 · 索引 ${ck.p0.indexed} · 缺失 ${ck.p0.missing} · 悬空 ${ck.p0.stale} · 未决冲突 ${ck.p0.conflicts} · 已整流 ${ck.p0.resolved}</td></tr>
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
  const table = document.querySelector(".table-wrap table");
  if (!table) return;
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem("aml-col-widths-v2") || "[]"); } catch { saved = []; }
  // 评审 P3-14：只接受 px 数字，拒绝任意字符串注入样式。
  if (Array.isArray(saved)) saved = saved.map((v) => (/^\d{2,4}px$/.test(String(v)) ? String(v) : ""));
  else saved = [];
  const ths = table.querySelectorAll("thead th");
  if (saved.length !== ths.length) saved = [];
  ths.forEach((th, i) => {
    if (saved[i]) th.style.width = saved[i];
    if (th.querySelector(".col-resize")) return;
    const grip = document.createElement("span");
    grip.className = "col-resize";
    th.appendChild(grip);
    grip.onmousedown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = th.getBoundingClientRect().width;
      const move = (ev) => { th.style.width = Math.max(40, startW + ev.clientX - startX) + "px"; };
      const up = () => {
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        localStorage.setItem("aml-col-widths-v2", JSON.stringify([...table.querySelectorAll("thead th")].map((x) => x.style.width)));
      };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    };
  });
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
        <select id="filterPriority" class="select"><option value="">全部优先级</option><option value="0">P0 铁律</option><option value="1">P1 规律</option><option value="2">P2 专题</option><option value="3">P3 要点</option><option value="4">P4 明细</option><option value="5">P5 摘要</option><option value="6">P6 索引/归档</option></select>
        <input id="filterAgents" placeholder="agent，逗号分隔">
        <select id="filterHost" class="select"><option value="">全部运行时</option><option value="opencode">OpenCode</option><option value="codex">Codex</option><option value="workbuddy">WorkBuddy</option><option value="pi">Pi</option><option value="loomy">Loomy</option></select>
        <label class="chk"><input type="checkbox" id="filterOrphan"> 孤儿</label>
      </div>
      <div id="filterActions" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px;padding-top:10px;border-top:1px dashed #e2e8f0">
        <button class="btn primary" id="btnQuery">查询</button>
        <button class="btn" id="btnAll">全选</button>
        <button class="btn" id="btnClear">取消全选</button>
        <span class="pill muted" id="selCount">已选 0</span>
        <select id="bulkAct" class="select"><option value="">批量操作</option><option value="merge">合并蒸馏</option><option value="disable">停用</option><option value="enable">启用</option><option value="p0">设为铁律 P0</option><option value="p4">降为明细 P4</option><option value="delete">删除</option><option value="move">移动到项目</option></select>
        <button class="btn" id="btnBulk">执行</button>
        <button class="btn" id="btnLadder" title="记忆蒸馏阶梯：P4 明细 → P3 要点 → P2 专题 → P1 规律 → P0 铁律；有价值才进全局">蒸馏阶梯</button>
        <button class="btn" id="btnGlobalTriage" title="全局非 P0 清单：逐条展开看全文，由你决定是否升为铁律 P0（旧铁律保持原样仍每轮生效）">全局非 P0 清单</button>
        <button class="btn" id="btnP0Candidates" title="P0 候选：默认不生效；逐条确认、否决或暂缓 7 天">P0 候选</button>
        <span class="pill warn" id="p0PendingBadge" hidden></span>
        <button class="btn" id="btnP0Conflicts" title="P0 冲突对并排裁决：保留 A/B、合并、暂缓、否决">P0 冲突</button>
        <button class="btn" id="btnInjections" title="最近注入的 rules/matched/shown/chars/ids">最近注入</button>
      </div>`;
  }
  function runMemQuery() {
    const val = (k) => (document.getElementById(k) ? document.getElementById(k).value.trim() : "");
    state.q = "";
    state.scope = document.getElementById("scopeSel").value;
    state.kind = document.getElementById("kindSel").value;
    state.filters = { id: val("filterId"), title: val("filterTitle"), text: val("filterText"), projectName: val("filterProject"), agents: val("filterAgents"), host: val("filterHost"), priority: val("filterPriority"), orphan: document.getElementById("filterOrphan").checked ? "1" : "" };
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
    else if (id === "btnGlobalTriage") runGlobalTriage();
    else if (id === "btnP0Candidates") runP0Candidates();
    else if (id === "btnP0Conflicts") runP0Conflicts();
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
    const alert = Number(r.pluginAlert) || 0;
    const available = r.split ? r.split.available !== false : true;
    el.textContent = !available ? "⚪ 不可判定" : alert > 0 ? "🔴 插件漂移 " + alert : "🟢 正常";
    el.style.color = alert > 0 ? "#e5534b" : !available ? "#64748b" : "";
    const d = $("#coldreadDetail");
    if (d) {
      d.textContent = !available
        ? "system-observe 不可用，无法判定插件 P0 漂移。"
        : "最近 1 天：插件 P0 漂移 " + alert + " 次" + (alert ? "（需排查注入段）" : "（未发现插件故障）");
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

bootstrapAuth().then((ok) => {
  if (!ok) return;
  bindMemories();
  const impFile = $("#importFile");
  if (impFile) impFile.addEventListener("change", onImportFile);
  refreshP0Badge();
  upgradeUI();
  const patrolTpl = document.getElementById("patrolTpl");
  if (patrolTpl && patrolTpl.parentElement !== document.body) document.body.appendChild(patrolTpl);
  enableColumnResize();
  loadRuntime();
  loadProjects().then(() => { loadStats(); loadRows(); });
  loadColdread();
});
