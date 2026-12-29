/* Author: Ansel · Chen
 * M5 T502（1.6.0-fixed-r2）：Skill 本机库「固定查询/筛选/批量操作栏 + 独立列表滚动区」布局与客户端筛选纯函数。
 * 同时兼容两种加载方式：
 *   - 浏览器经典脚本：index.html 在 app.js 之前用 script 标签（src 带 skill-layout.js?v=1600）加载；
 *   - Node ESM 测试：import "../gui/skill-layout.js" 仅执行副作用，读取 globalThis.SkillLayout。
 * 设计要点：操作栏 #libFixedBar（sticky top=66px，紧贴 .top 吸顶条之下）位于列表滚动区 #libScroll 之外/之上；
 * 长列表只在 #libScroll 内滚动，操作栏始终可见；卡片网格 #libCards / 列表 #libList 保持在 #libScroll 内。
 * 1.6.0-fixed-r2 P1 修复：本机库补齐「卡片 / 列表」双视图（对齐宿主 Skill 双视图模式）：LOCAL_SKILL_VIEWS=[card,list]，
 * localSkillViewOf/localSkillSwitchView 切换仅改 st.localView、不动勾选；renderSkillLocalLayout 支持 view/listHtml/viewBarHtml，
 * 默认（未传 view 或 view=card）时输出与旧布局完全一致。
 */
(function (root) {
  "use strict";
  const STICKY_TOP_PX = 66;
  const LOCAL_SKILL_VIEWS = Object.freeze(["card", "list"]);
  function skillMatchesFilter(x, st) {
    if (!x || typeof x !== "object") return false;
    const s = st || {};
    const status = String(s.status || "");
    if (status && x.status !== status) return false;
    const q = String(s.q || "").trim().toLowerCase();
    if (!q) return true;
    const name = String(x.name || "").toLowerCase();
    const desc = String(x.description || "").toLowerCase();
    const summary = String(x.summary || "").toLowerCase();
    const triggers = (Array.isArray(x.triggers) ? x.triggers : []).map((t) => String(t).toLowerCase());
    return name.includes(q) || desc.includes(q) || summary.includes(q) || triggers.some((t) => t.includes(q));
  }
  function filterLocalSkills(items, st) {
    const list = Array.isArray(items) ? items : [];
    return list.filter((x) => skillMatchesFilter(x, st));
  }
  function localSkillViewOf(st) {
    return st && st.localView === "list" ? "list" : "card";
  }
  function localSkillSwitchView(st, view) {
    if (!st || typeof st !== "object") return st;
    st.localView = LOCAL_SKILL_VIEWS.includes(view) ? view : "card";
    return st;
  }
  function renderSkillLocalLayout(parts) {
    const p = parts || {};
    const view = p.view === "list" ? "list" : "card";
    const stats = String(p.statsHtml == null ? "" : p.statsHtml);
    const hint = String(p.hintHtml == null ? "" : p.hintHtml);
    const filterBar = String(p.filterBarHtml == null ? "" : p.filterBarHtml);
    const bulkBar = String(p.bulkBarHtml == null ? "" : p.bulkBarHtml);
    const viewBar = String(p.viewBarHtml == null ? "" : p.viewBarHtml);
    const cards = String(p.cardsHtml == null ? "" : p.cardsHtml);
    const listHtml = String(p.listHtml == null ? "" : p.listHtml);
    const recall = String(p.recallHtml == null ? "" : p.recallHtml);
    // 1.6.0-fixed-r3：统一 ALM 表格列宽（描述列自适应占满剩余宽；固定布局 + 两行截断，行高不再拉高）
    const listTable = `<table class="skill-table" style="width:100%;border-collapse:collapse"><colgroup><col style="width:34px"><col style="width:210px"><col style="width:180px"><col><col style="width:150px"><col style="width:118px"><col style="width:86px"></colgroup><thead><tr><th>选</th><th>名称 / 等级</th><th>状态 / 范围 / 宿主</th><th>描述</th><th>触发词</th><th>本地自检</th><th>操作</th></tr></thead><tbody>${listHtml}</tbody></table>`;
    const bodyHtml =
      view === "list"
        ? `<div class="skill-list" id="libList" style="overflow-x:auto">${listTable}</div>`
        : `<div class="skill-cards" id="libCards" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:12px">${cards}</div>`;
    return `${stats}
${hint}
<div class="skill-fixed-bar" id="libFixedBar" data-sticky-top="${STICKY_TOP_PX}" role="region" aria-label="Skill 查询筛选与批量操作">
${filterBar}
${bulkBar}${viewBar ? "\n" + viewBar : ""}
</div>
<div class="skill-scroll" id="libScroll" tabindex="0" aria-label="Skill 列表（可滚动）">
${bodyHtml}
</div>
${recall}`;
  }
  root.SkillLayout = Object.freeze({
    STICKY_TOP_PX,
    LOCAL_SKILL_VIEWS,
    skillMatchesFilter,
    filterLocalSkills,
    localSkillViewOf,
    localSkillSwitchView,
    renderSkillLocalLayout,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
