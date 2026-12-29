/* Author: Ansel · Chen
 * T501（1.6.0-fixed-r2）：宿主 Skill 卡片/列表双视图共用渲染模块。
 * 同时兼容两种加载方式：
 *   - 浏览器经典脚本：index.html 在 app.js 之前用 script 标签（src 带 host-skill-view.js?v=1600）加载；
 *   - Node ESM 测试：import "../gui/host-skill-view.js" 仅执行副作用，读取 globalThis.HostSkillView。
 * 两视图由同一 items、同一组 helper（标签/操作/勾选）渲染；切换仅改 st.hostView，不动 st.hostSel。
 */
(function (root) {
  "use strict";
  const HOST_SKILL_VIEWS = Object.freeze(["card", "list"]);
  const HOST_SKILL_EMPTY = "该宿主没有扫描到 Skill（_archive* 与 .backups 已跳过）";
  function hsvEsc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function hostSkillViewOf(st) { return st && st.hostView === "list" ? "list" : "card"; }
  function hostSkillSwitchView(st, view) {
    if (!st || typeof st !== "object") return st;
    st.hostView = HOST_SKILL_VIEWS.includes(view) ? view : "card";
    return st;
  }
  function hostSkillTagsHtml(x) {
    const tags = [];
    if (x.managed) tags.push('<span class="pill ok">托管</span>');
    else tags.push('<span class="pill muted">非托管</span>');
    if (x.excluded) tags.push('<span class="pill warn">已排除同步</span>');
    if (x.archived) tags.push('<span class="pill muted">已归档</span>');
    return tags.join(" ");
  }
  function hostSkillActionsHtml(x) {
    return `<button class="btn" data-host-act="import" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}" data-category="${hsvEsc(x.category || "")}">导入本机</button>`
      + (x.managed ? `<button class="btn" data-host-act="archive" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}" data-category="${hsvEsc(x.category || "")}">归档/删除</button>` : "")
      + (x.excluded
        ? `<button class="btn" data-host-act="unexclude" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}" data-category="${hsvEsc(x.category || "")}">取消排除</button>`
        : `<button class="btn" data-host-act="exclude" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}" data-category="${hsvEsc(x.category || "")}">排除同步</button>`);
  }
  function hostSkillCheckHtml(x, selSet) {
    return `<input type="checkbox" class="host-skill-check" aria-label="选择 ${hsvEsc(x.name)}" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}" ${selSet && selSet.has(x.name) ? "checked" : ""}>`;
  }
  function hostSkillCardHtml(x, selSet) {
    return `<div class="skill-card host-skill-card" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}" style="border:1px solid #d8dee9;border-radius:10px;padding:12px;background:#fff;display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;gap:8px">${hostSkillCheckHtml(x, selSet)}<b style="flex:1;min-width:0;overflow-wrap:anywhere">${hsvEsc(x.name)}</b>${x.category ? `<span class="pill muted">${hsvEsc(x.category)}</span>` : ""}</div>
          <div class="host-skill-tags" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">${hostSkillTagsHtml(x)}</div>
          <div class="hint" style="min-height:30px">${hsvEsc(x.description || "（无描述）")}</div>
          <div class="hint mono" title="宿主目录">${hsvEsc(x.dir || "")}</div>
          <div class="host-skill-actions" style="display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap">${hostSkillActionsHtml(x)}</div>
        </div>`;
  }
  function hostSkillRowHtml(x, selSet) {
    return `<tr class="host-skill-row" data-host="${hsvEsc(x.host)}" data-name="${hsvEsc(x.name)}"><td>${hostSkillCheckHtml(x, selSet)}</td><td class="cell-clamp1"><b title="${hsvEsc(x.name)}">${hsvEsc(x.name)}</b></td><td class="host-skill-tags cell-clamp1">${hostSkillTagsHtml(x)}</td><td class="cell-clamp1">${x.category ? `<span class="pill muted">${hsvEsc(x.category)}</span>` : ""}</td><td class="host-skill-desc"><div class="cell-clamp2" title="${hsvEsc(x.description || "（无描述）")}">${hsvEsc(x.description || "（无描述）")}</div></td><td class="hint mono cell-clamp1" title="${hsvEsc(x.dir || "")}">${hsvEsc(x.dir || "")}</td><td class="host-skill-actions"><div style="display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap">${hostSkillActionsHtml(x)}</div></td></tr>`;
  }
  function renderHostSkillView(items, view, selSet) {
    const list = Array.isArray(items) ? items : [];
    if (view === "list") {
      const rows = list.length ? list.map((x) => hostSkillRowHtml(x, selSet)).join("") : `<tr class="host-skill-empty"><td colspan="7" class="hint" style="padding:20px;text-align:center;color:#94a3b8">${HOST_SKILL_EMPTY}</td></tr>`;
      // 1.6.0-fixed-r3：统一 ALM 表格列宽（描述自适应 + 两行截断；目录单行省略）
      return `<div class="host-skill-table-wrap"><table class="host-skill-list" id="hostList" style="width:100%;border-collapse:collapse"><colgroup><col style="width:34px"><col style="width:200px"><col style="width:132px"><col style="width:96px"><col><col style="width:220px"><col style="width:150px"></colgroup><thead><tr><th>选</th><th>名称</th><th>状态</th><th>类别</th><th>描述</th><th>目录</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }
    const cards = list.length ? list.map((x) => hostSkillCardHtml(x, selSet)).join("") : `<div class="hint host-skill-empty" style="padding:20px;text-align:center;color:#94a3b8">${HOST_SKILL_EMPTY}</div>`;
    return `<div class="skill-cards" id="hostCards" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:12px">${cards}</div>`;
  }
  root.HostSkillView = Object.freeze({
    HOST_SKILL_VIEWS,
    HOST_SKILL_EMPTY,
    hostSkillViewOf,
    hostSkillSwitchView,
    hostSkillTagsHtml,
    hostSkillActionsHtml,
    hostSkillCheckHtml,
    hostSkillCardHtml,
    hostSkillRowHtml,
    renderHostSkillView,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
