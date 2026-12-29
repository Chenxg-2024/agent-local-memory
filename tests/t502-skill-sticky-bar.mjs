// Author: Ansel · Chen
// M5 T502：Skill 查询/筛选/批量操作栏固定在滚动区之外（#libFixedBar sticky + #libScroll 独立滚动 + #libCards 在滚动区内）；筛选（q/status 客户端 + scope/level/candidates 后端契约）与批量操作（全选/反选/已选 N/批量 API）生效；样式与行为断言。
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import "../gui/skill-layout.js";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const HERE = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(HERE, "..", "gui", "app.js"), "utf8");
const indexHtml = readFileSync(join(HERE, "..", "gui", "index.html"), "utf8");
const css = readFileSync(join(HERE, "..", "gui", "style.css"), "utf8");
const moduleSrc = readFileSync(join(HERE, "..", "gui", "skill-layout.js"), "utf8");
const server = readFileSync(join(HERE, "..", "engine", "gui-server.mjs"), "utf8");
const L = globalThis.SkillLayout;

try {
  // 1) 静态：独立布局/筛选模块导出与双端兼容
  const apiKeys = ["STICKY_TOP_PX", "LOCAL_SKILL_VIEWS", "skillMatchesFilter", "filterLocalSkills", "localSkillViewOf", "localSkillSwitchView", "renderSkillLocalLayout"];
  const missingApi = apiKeys.filter((k) => !L || !(k in L));
  check("静态·模块：import ../gui/skill-layout.js 后 globalThis.SkillLayout 存在且 Object.isFrozen；STICKY_TOP_PX=66；API 7 项齐全（6 函数+LOCAL_SKILL_VIEWS 常量）；IIFE 挂载（root.SkillLayout = Object.freeze、typeof globalThis 判定）、无顶层 export 语句、无 CommonJS 导出写法",
    !!L && Object.isFrozen(L) && L.STICKY_TOP_PX === 66 && missingApi.length === 0 && ["skillMatchesFilter", "filterLocalSkills", "localSkillViewOf", "localSkillSwitchView", "renderSkillLocalLayout"].every((k) => typeof L[k] === "function") && Object.isFrozen(L.LOCAL_SKILL_VIEWS) &&
    moduleSrc.includes("root.SkillLayout = Object.freeze(") && moduleSrc.includes("typeof globalThis !== \"undefined\" ? globalThis : this") && !/^export\s/m.test(moduleSrc) && !moduleSrc.includes("exports."),
    JSON.stringify({ loaded: !!L, frozen: !!(L && Object.isFrozen(L)), top: L && L.STICKY_TOP_PX, missingApi }));

  // 2) 静态：加载顺序、版本串与 app.js 接入
  const idxLayout = indexHtml.indexOf('script src="skill-layout.js?v=1601"');
  const idxHost = indexHtml.indexOf('script src="host-skill-view.js?v=1601"');
  const idxApp = indexHtml.indexOf('script src="app.js?v=1601"');
  const deconstruct = "const { filterLocalSkills, renderSkillLocalLayout } = globalThis.SkillLayout;";
  const layoutCall = "body.innerHTML = renderSkillLocalLayout({ statsHtml, hintHtml, filterBarHtml, bulkBarHtml, viewBarHtml, cardsHtml: cards, listHtml: rows, view, recallHtml });";
  const filterCall = "const items = filterLocalSkills(r.items || [], { q: st.q, status: st.status });";
  check("静态·加载与接入：index.html 含 skill-layout.js?v=1601 且位于 app.js?v=1601 之前、host-skill-view.js?v=1601 也在 app.js 之前、style.css?v=1513；app.js 含解构行（filterLocalSkills/renderSkillLocalLayout 自 globalThis.SkillLayout）、布局调用体（renderSkillLocalLayout({...})）、客户端筛选调用（filterLocalSkills(r.items || [], { q: st.q, status: st.status })）；旧的内联卡片网格模板已移出 app.js（app.js 不再含 id=\"libCards\" / class=\"skill-cards\"）",
    idxLayout >= 0 && idxApp > idxLayout && idxHost >= 0 && idxHost < idxApp && indexHtml.includes('href="style.css?v=1513"') && app.includes(deconstruct) && app.includes(layoutCall) && app.includes(filterCall) && !app.includes('id="libCards"') && !app.includes('class="skill-cards"'),
    JSON.stringify({ idxLayout, idxHost, idxApp, hasDeconstruct: app.includes(deconstruct), hasLayoutCall: app.includes(layoutCall), hasFilterCall: app.includes(filterCall), appStillHasCardsId: app.includes('id="libCards"') }));

  // 3) 静态：CSS 固定栏与滚动区
  const barRule = (css.match(/\.skill-fixed-bar\s*\{[^}]*\}/) || [""])[0];
  const scrollRule = (css.match(/\.skill-scroll\s*\{[^}]*\}/) || [""])[0];
  const topBarRule = (indexHtml.match(/\.top\s*\{[^}]*\}/) || [""])[0];
  const cssTopPx = Number((barRule.match(/top:\s*(\d+)px/) || [])[1] || NaN);
  check("静态·CSS 样式：.skill-fixed-bar 规则含 position: sticky、top: 66px、z-index: 6、不透明 background: #fff、border/box-shadow；.skill-fixed-bar .alm-toolbar 规则 margin-bottom: 0；.skill-scroll 规则含 max-height: min(62vh, 720px)、overflow-y: auto、overflow-x: hidden；.skill-scroll:focus-visible 存在；三处高度绑定：CSS top 值 === STICKY_TOP_PX === .top 吸顶条高度 66px（data-sticky-top 在第 4 项按常量断言）",
    barRule.includes("position: sticky") && barRule.includes("top: 66px") && barRule.includes("z-index: 6") && barRule.includes("background: #fff") && barRule.includes("border:") && barRule.includes("box-shadow") &&
    /\.skill-fixed-bar\s+\.alm-toolbar\s*\{[^}]*margin-bottom:\s*0/.test(css) &&
    scrollRule.includes("max-height: min(62vh, 720px)") && scrollRule.includes("overflow-y: auto") && scrollRule.includes("overflow-x: hidden") && /\.skill-scroll:focus-visible\s*\{/.test(css) &&
    cssTopPx === L.STICKY_TOP_PX && L.STICKY_TOP_PX === 66 && topBarRule.includes("height:66px") && topBarRule.includes("position:sticky"),
    JSON.stringify({ barRule: barRule.slice(0, 260), scrollRule: scrollRule.slice(0, 200), cssTopPx, topBarRule: topBarRule.slice(0, 160) }));

  // 4) 行为·布局分段：操作栏在滚动区之外/之上，卡片网格在滚动区之内
  const parts = { statsHtml: "<i data-m=\"stats\"></i>", hintHtml: "<i data-m=\"hint\"></i>", filterBarHtml: "<i data-m=\"filter\"></i>", bulkBarHtml: "<i data-m=\"bulk\"></i>", cardsHtml: "<i data-m=\"cards\"></i>", recallHtml: "<i data-m=\"recall\"></i>" };
  const html = L.renderSkillLocalLayout(parts);
  const iStats = html.indexOf("data-m=\"stats\""); const iHint = html.indexOf("data-m=\"hint\"");
  const iFix = html.indexOf('id="libFixedBar"'); const iScroll = html.indexOf('id="libScroll"');
  const iFilter = html.indexOf("data-m=\"filter\""); const iBulk = html.indexOf("data-m=\"bulk\"");
  const iCardsWrap = html.indexOf('id="libCards"'); const iCards = html.indexOf("data-m=\"cards\""); const iRecall = html.indexOf("data-m=\"recall\"");
  const fixedOpen = html.slice(html.lastIndexOf("<div", iFix), iScroll);
  check("行为·布局分段：顺序为 stats < hint < libFixedBar < libScroll < libCards < cards 内容 < recall；filter/bulk 标记位于 libFixedBar 段内（libFixedBar < filter < bulk < libScroll）且卡片/召回标记不在固定栏段内；cards 标记位于 libScroll 之后、recall 之前；libFixedBar 开标签含 data-sticky-top=\"66\"（=== STICKY_TOP_PX）、role=\"region\"、aria-label=\"Skill 查询筛选与批量操作\"；libScroll 开标签含 tabindex=\"0\"、aria-label=\"Skill 列表（可滚动）\" 且不含内联 style/overflow/max-height（样式唯一来源 .skill-scroll CSS，避免内联覆盖 overflow-x:hidden）；libCards 开标签紧接在 libScroll 开标签内（正则嵌套匹配）",
    iStats >= 0 && iStats < iHint && iHint < iFix && iFix < iFilter && iFilter < iBulk && iBulk < iScroll && iScroll < iCardsWrap && iCardsWrap < iCards && iCards < iRecall &&
    !fixedOpen.includes("data-m=\"cards\"") && !fixedOpen.includes("data-m=\"recall\"") &&
    html.includes('data-sticky-top="' + L.STICKY_TOP_PX + '" role="region" aria-label="Skill 查询筛选与批量操作"') && html.includes('<div class="skill-scroll" id="libScroll" tabindex="0" aria-label="Skill 列表（可滚动）">') &&
    !/id="libScroll"[^>]*style=/.test(html) && !/<div class="skill-scroll"[^>]*overflow/.test(html) &&
    /<div class="skill-scroll" id="libScroll"[^>]*>\s*<div class="skill-cards" id="libCards"[^>]*>/.test(html),
    JSON.stringify({ iStats, iHint, iFix, iFilter, iBulk, iScroll, iCardsWrap, iCards, iRecall }));

  // 5) 行为·长列表 100 项全在滚动区内、固定栏不重复/不丢失
  const many = Array.from({ length: 100 }, (_, i) => `<div class="skill-card" data-name="skill-${String(i).padStart(3, "0")}">card ${i}</div>`).join("");
  const longHtml = L.renderSkillLocalLayout({ statsHtml: "<div>s</div>", hintHtml: "", filterBarHtml: "<div id=\"libFilterBar\"></div>", bulkBarHtml: "<div id=\"libBulkBar\"></div>", cardsHtml: many, recallHtml: "<div id=\"recall\"></div>" });
  const lFix = longHtml.indexOf('id="libFixedBar"'); const lScroll = longHtml.indexOf('id="libScroll"'); const lCards = longHtml.indexOf('data-name="skill-000"'); const lLast = longHtml.indexOf('data-name="skill-099"');
  const fixedSegLong = longHtml.slice(lFix, lScroll);
  const count = (h, re) => (h.match(re) || []).length;
  const emptyHtml = L.renderSkillLocalLayout({});
  const nullHtml = L.renderSkillLocalLayout();
  check("行为·长列表 100 项：cardsHtml 100 条 → 输出中 data-name=\"skill- 出现 100 次（无丢失/无重复）、skill-000 与 skill-099 均在 libScroll 之后；libFixedBar 段内 skill-card 出现 0 次；libFixedBar/libScroll/libCards 各 1 次；空 parts 与无参调用不抛错且仍输出 libFixedBar/libScroll/libCards 结构（字符串）",
    count(longHtml, /data-name="skill-/g) === 100 && count(longHtml, /data-name="skill-000"/g) === 1 && count(longHtml, /data-name="skill-099"/g) === 1 && lScroll < lCards && lScroll < lLast && lFix < lScroll && !fixedSegLong.includes("skill-card") && count(longHtml, /id="libFixedBar"/g) === 1 && count(longHtml, /id="libScroll"/g) === 1 && count(longHtml, /id="libCards"/g) === 1 &&
    typeof emptyHtml === "string" && emptyHtml.includes('id="libFixedBar"') && emptyHtml.includes('id="libScroll"') && emptyHtml.includes('id="libCards"') && typeof nullHtml === "string" && nullHtml.includes('id="libFixedBar"'),
    JSON.stringify({ cards: count(longHtml, /data-name="skill-/g), fixedHasCard: fixedSegLong.includes("skill-card"), lFix, lScroll, lCards, lLast }));

  // 6) 行为·筛选 q（名称/描述/摘要/触发词；大小写不敏感 + trim）
  const items = [
    { name: "Alpha-Skill", description: "desc one", summary: "sum one", triggers: ["t-alpha"], status: "active" },
    { name: "beta", description: "has SKILL in desc", summary: "", triggers: [], status: "active" },
    { name: "gamma", description: "", summary: "summary mentions skill", triggers: [], status: "candidate" },
    { name: "delta", description: "no match", summary: "none", triggers: ["Skill-Trigger"], status: "rejected" },
  ];
  const names = (list) => list.map((x) => x.name).join(",");
  const qSkill = L.filterLocalSkills(items, { q: "skill" });
  const qSkillPad = L.filterLocalSkills(items, { q: "  SKILL  " });
  const qTrig = L.filterLocalSkills(items, { q: "skill-trigger" });
  const qBeta = L.filterLocalSkills(items, { q: "beta" });
  const qNone = L.filterLocalSkills(items, { q: "zzz" });
  check("行为·筛选 q：q=\"skill\" 命中 4 条（name=Alpha-Skill / description=has SKILL in desc / summary=summary mentions skill / triggers=[Skill-Trigger]）；q=\"  SKILL  \"（trim+大小写不敏感）同样 4 条；q=\"skill-trigger\" → [delta]；q=\"beta\" → [beta]；q=\"zzz\" → []",
    names(qSkill) === "Alpha-Skill,beta,gamma,delta" && names(qSkillPad) === "Alpha-Skill,beta,gamma,delta" && names(qTrig) === "delta" && names(qBeta) === "beta" && names(qNone) === "",
    JSON.stringify({ qSkill: names(qSkill), qSkillPad: names(qSkillPad), qTrig: names(qTrig), qBeta: names(qBeta), qNone: names(qNone) }));

  // 7) 行为·筛选 status 与组合、空输入安全
  check("行为·筛选 status 与组合：{status:active} → [Alpha-Skill,beta]；{status:candidate} → [gamma]；{q:skill,status:active} → [Alpha-Skill,beta]；{q:delta,status:active} → []；{} → 4 条；{<local-path>"\",status:\"\"} → 4 条；filterLocalSkills(null,{}) → []；filterLocalSkills(undefined,{<local-path>"a\"}) → []",
    names(L.filterLocalSkills(items, { status: "active" })) === "Alpha-Skill,beta" && names(L.filterLocalSkills(items, { status: "candidate" })) === "gamma" && names(L.filterLocalSkills(items, { q: "skill", status: "active" })) === "Alpha-Skill,beta" && names(L.filterLocalSkills(items, { q: "delta", status: "active" })) === "" &&
    names(L.filterLocalSkills(items, {})) === "Alpha-Skill,beta,gamma,delta" && names(L.filterLocalSkills(items, { q: "", status: "" })) === "Alpha-Skill,beta,gamma,delta" && Array.isArray(L.filterLocalSkills(null, {})) && L.filterLocalSkills(null, {}).length === 0 && Array.isArray(L.filterLocalSkills(undefined, { q: "a" })) && L.filterLocalSkills(undefined, { q: "a" }).length === 0,
    JSON.stringify({ active: names(L.filterLocalSkills(items, { status: "active" })), combo: names(L.filterLocalSkills(items, { q: "skill", status: "active" })), all: names(L.filterLocalSkills(items, {})) }));

  // 8) 行为·筛选边界（缺字段/null 安全、空白 q、数字 q、大小写混合）
  const weird = [
    { name: "x", description: null, summary: null, triggers: null, status: "active" },
    { name: "", description: "only desc", summary: undefined, triggers: ["T-ONE"], status: "candidate" },
    { status: "active" },
    { name: "strig", description: "", summary: "", triggers: "TWO", status: "active" },
  ];
  let weirdErr = "";
  let weirdRes = [];
  try { weirdRes = L.filterLocalSkills(weird, { q: "  X  " }); } catch (e) { weirdErr = String(e && e.message || e); }
  let strigErr = "";
  let strigRes = [];
  try { strigRes = L.filterLocalSkills(weird, { q: "two" }); } catch (e) { strigErr = String(e && e.message || e); }
  const nullTrig = L.filterLocalSkills(weird, { q: "t-one" });
  const emptyQ = L.filterLocalSkills(weird, { q: "   " });
  const numQ = L.filterLocalSkills(items, { q: 123 });
  // 数组元素为 null/undefined/0/字符串：不抛错且被过滤（P3 处置：skillMatchesFilter 首行守卫）
  const nullItems = [null, undefined, { name: "ok", status: "active", triggers: [] }, 0, "str"];
  let nullElemErr = "";
  let nullElemRes = [];
  let nullElemQ = [];
  try { nullElemRes = L.filterLocalSkills(nullItems, { q: "" }); nullElemQ = L.filterLocalSkills(nullItems, { q: "ok" }); } catch (e) { nullElemErr = String(e && e.message || e); }
  const nullEmptyQ = L.filterLocalSkills([null, undefined], { q: "" });
  check("行为·筛选边界：缺字段/null/undefined/非数组 triggers 的 items 不抛错（weirdErr 与 strigErr 均为空）；q=\"  X  \" 命中 name=x 的 1 条（null description/summary/triggers 安全）；q=\"t-one\" 命中 triggers=[T-ONE] 大小写不敏感 1 条；triggers 为字符串 TWO 的非数组值安全忽略（q=\"two\" → 0 条）；q=\"   \"（纯空白）返回全部 4 条；数字 q=123 不抛错返回 []；数组元素含 null/undefined/0/字符串不抛错（nullElemErr 为空：q=\"\" 与 q=\"ok\" 均仅留有效对象 1 条；[null,undefined] → 0 条）",
    weirdErr === "" && weirdRes.length === 1 && weirdRes[0].name === "x" && strigErr === "" && Array.isArray(strigRes) && strigRes.length === 0 && nullTrig.length === 1 && nullTrig[0].description === "only desc" && emptyQ.length === 4 && Array.isArray(numQ) && numQ.length === 0 &&
    nullElemErr === "" && Array.isArray(nullElemRes) && nullElemRes.length === 1 && nullElemRes[0].name === "ok" && Array.isArray(nullElemQ) && nullElemQ.length === 1 && nullElemQ[0].name === "ok" && Array.isArray(nullEmptyQ) && nullEmptyQ.length === 0,
    JSON.stringify({ weirdErr, strigErr, weirdLen: weirdRes.length, strigLen: strigRes.length, nullTrigLen: nullTrig.length, emptyQLen: emptyQ.length, numQLen: numQ.length, nullElemErr, nullElemLen: nullElemRes.length, nullElemQLen: nullElemQ.length, nullEmptyQLen: nullEmptyQ.length }));

  // 9) 静态·筛选/批量绑定与固定栏控件
  const filterBarIdx = app.indexOf('id="libFilterBar"'); const bulkBarIdx = app.indexOf('id="libBulkBar"');
  const filterBarOk = filterBarIdx >= 0 && bulkBarIdx > filterBarIdx && ["libQ", "libLevel", "libStatus", "libQuery", "libIndex", "libAdd"].every((id) => app.slice(filterBarIdx, bulkBarIdx).includes('id="' + id + '"'));
  const bulkBarSeg = bulkBarIdx >= 0 ? app.slice(bulkBarIdx, bulkBarIdx + 2600) : "";
  const bulkBarOk = ["libSelAll", "libSelInv", "libSelCount", "libBulkAct", "libBulkGo", "libSyncAll"].every((id) => bulkBarSeg.includes('id="' + id + '"'));
  const bindOk = app.includes('const filterBarHtml = `<div class="alm-toolbar" id="libFilterBar"') && app.includes('const bulkBarHtml = `<div class="alm-toolbar" id="libBulkBar"') &&
    app.includes('q.set("scope", st.scope);') && app.includes('if (st.level) q.set("level", st.level);') && app.includes('if (st.candidates) q.set("candidates", "1");') &&
    app.includes('$("#libQuery").onclick = () => {') && app.includes("st.q = $(\"#libQ\").value.trim();") && app.includes("st.level = $(\"#libLevel\").value;") && app.includes("st.status = $(\"#libStatus\").value;") &&
    app.includes('$("#libSelAll").onclick = () => {') && app.includes('$("#libSelInv").onclick = () => {') && app.includes("body.querySelectorAll(\".skill-check\")") && app.includes("const syncSelCount = () => {") &&
    app.includes("st.sel = names;") && app.includes("已选 ${names.length} 项") && app.includes('$("#libBulkGo").onclick = async () => {') && app.includes('api("/api/skill-registry/batch"') && app.includes("JSON.stringify({ confirm: true, action, ids })") && app.includes("warnConfirm(") && app.includes("st.sel = [];") && app.includes("refresh();");
  check("静态·固定栏控件与筛选/批量绑定：app.js 中 libFilterBar 包含 libQ/libLevel/libStatus/libQuery/libIndex/libAdd；libBulkBar 包含 libSelAll/libSelInv/libSelCount/libBulkAct/libBulkGo/libSyncAll；filterBarHtml/bulkBarHtml 定义并在 renderSkillLocalLayout 调用中传入；q 参数含 scope/level/candidates；#libQuery 更新 st.q/st.level/st.status 后 refresh；#libSelAll/#libSelInv 遍历 .skill-check 并 syncSelCount（更新 st.sel 与“已选 N 项”）；#libBulkGo 取 .skill-check 勾选 ids 调 /api/skill-registry/batch（confirm:true, action, ids）+ 危险动作 warnConfirm + 后清 st.sel 并 refresh",
    filterBarOk && bulkBarOk && bindOk,
    JSON.stringify({ filterBarOk, bulkBarOk, bindOk }));

  // 10) 静态·后端筛选/批量契约（level 映射 + batch 路由）
  check("静态·后端契约：gui-server 含 GET /api/skill-registry（p === \"/api/skill-registry\" && method === \"GET\"）与 level 映射 { p0: 0, p1: 1, p2: 2 }[String(url.searchParams.get(\"level\") || \"\")]（前端 libLevel 选项 p0/p1/p2 生效）；含 POST /api/skill-registry/batch 路由（p === \"/api/skill-registry/batch\" && method === \"POST\"）",
    server.includes('p === "/api/skill-registry" && method === "GET"') && server.includes('const lv = { p0: 0, p1: 1, p2: 2 }[String(url.searchParams.get("level") || "")];') && server.includes('p === "/api/skill-registry/batch" && method === "POST"'),
    JSON.stringify({ get: server.includes('p === "/api/skill-registry" && method === "GET"'), lv: server.includes("{ p0: 0, p1: 1, p2: 2 }"), batch: server.includes('p === "/api/skill-registry/batch" && method === "POST"') }));

  // 11) 1.6.0-fixed-r2 P1 修复：本机库卡片/列表双视图（列表模式补齐）
  const listParts = { statsHtml: "<i data-m=\"stats\"></i>", hintHtml: "", filterBarHtml: "<i data-m=\"filter\"></i>", bulkBarHtml: "<i data-m=\"bulk\"></i>", viewBarHtml: "<i data-m=\"viewbar\"></i>", cardsHtml: "<div data-m=\"cards\"></div>", listHtml: "<table data-m=\"rows\"></table>", view: "list", recallHtml: "<i data-m=\"recall\"></i>" };
  const listHtmlOut = L.renderSkillLocalLayout(listParts);
  const cardHtmlOut = L.renderSkillLocalLayout(Object.assign({}, listParts, { view: "card" }));
  const sw1View = L.localSkillSwitchView({ localView: "card" }, "list").localView;
  const sw2View = L.localSkillSwitchView({ localView: "list" }, "invalid").localView;
  check("P1 行为·本机库卡片/列表双视图：LOCAL_SKILL_VIEWS=[card,list]；localSkillViewOf 默认 card、localView=list 返回 list；localSkillSwitchView 切 list/card、非法值回落 card；renderSkillLocalLayout(view=list) 输出 #libList 列表在 #libScroll 内且不含 #libCards、view=card 输出 #libCards 且不含 #libList；两视图共用 viewBar（filter < bulk < viewbar < libScroll）",
    JSON.stringify(L.LOCAL_SKILL_VIEWS) === JSON.stringify(["card", "list"]) && L.localSkillViewOf({}) === "card" && L.localSkillViewOf({ localView: "list" }) === "list" && sw1View === "list" && sw2View === "card" &&
    listHtmlOut.includes('id="libList"') && !listHtmlOut.includes('id="libCards"') && listHtmlOut.includes('class="skill-table"') && listHtmlOut.includes("<tbody>") && listHtmlOut.includes('data-m="rows"') && listHtmlOut.indexOf('id="libScroll"') < listHtmlOut.indexOf('data-m="rows"') && listHtmlOut.includes("data-m=\"viewbar\"") &&
    cardHtmlOut.includes('id="libCards"') && !cardHtmlOut.includes('id="libList"') && cardHtmlOut.includes('data-m="cards"') &&
    listHtmlOut.indexOf("data-m=\"viewbar\"") > listHtmlOut.indexOf("data-m=\"bulk\"") && listHtmlOut.indexOf("data-m=\"viewbar\"") < listHtmlOut.indexOf('id="libScroll"') && cardHtmlOut.indexOf("data-m=\"viewbar\"") < cardHtmlOut.indexOf('id="libScroll"'),
    JSON.stringify({ views: L.LOCAL_SKILL_VIEWS, def: L.localSkillViewOf({}), sw1: sw1View, sw2: sw2View, listHasList: listHtmlOut.includes('id="libList"'), listHasCards: listHtmlOut.includes('id="libCards"') }));
  const vBarIdx = app.indexOf('id="libViewBar"'); const viewSeg = vBarIdx >= 0 ? app.slice(vBarIdx, vBarIdx + 900) : "";
  const p1StaticOk = app.includes('data-lib-view="card"') && app.includes('data-lib-view="list"') && app.includes("localSkillViewOf(st)") && app.includes("localSkillSwitchView(st, b.dataset.libView)") && app.includes('const viewBarHtml = `<div class="alm-toolbar" id="libViewBar"') && app.includes("viewBarHtml, cardsHtml: cards, listHtml: rows, view, recallHtml") && app.includes("const rows = items.length") && app.includes('class="skill-row"') && app.includes('const view = localSkillViewOf(st);') && app.includes('localView: "card"') && viewSeg.includes("卡片视图") && viewSeg.includes("列表视图") && !/^export\s/m.test(moduleSrc);
  check("P1 静态·本机库双视图接入：app.js state.skillLib.localView 初始化 card；renderSkillLocalTab 生成 rows（skill-row 列表行，含 .skill-check/.rowMenu 同源操作）、viewBarHtml（卡片视图/列表视图 data-lib-view）、layout 调用传 view/listHtml/viewBarHtml；data-lib-view 点击调 localSkillSwitchView 后 refresh（不清 st.sel）；模块仍无顶层 export",
    p1StaticOk, JSON.stringify({ p1StaticOk, vBarIdx, hasRows: app.includes("const rows = items.length") }));
  // 12) 1.6.0-fixed-r2 P1 修复：GUI 静态路由必须提供 host-skill-view.js 与 skill-layout.js（否则浏览器 404）
  const staticRouteOk = server.includes('"/host-skill-view.js": ["host-skill-view.js", "application/javascript; charset=utf-8"]') && server.includes('"/skill-layout.js": ["skill-layout.js", "application/javascript; charset=utf-8"]') && server.includes('"/col-widths.js": ["col-widths.js", "application/javascript; charset=utf-8"]');
  check("P1 静态·GUI 静态路由：gui-server STATIC 含 /host-skill-view.js、/skill-layout.js 与 /col-widths.js（application/javascript），index.html 引用的双视图/布局/列宽脚本不再 404", staticRouteOk, JSON.stringify({ staticRouteOk }));
  // 13) P2-F：index.html 全部本地 script/link 引用穷举 → gui-server STATIC 必须包含且文件存在
  const refs = [...indexHtml.matchAll(/<(?:script[^>]*\bsrc|link[^>]*\bhref)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(?:https?:)?\/\//i.test(u)).map((u) => u.split("?")[0]).filter((u) => /\.(?:js|css)$/i.test(u));
  const refPaths = [...new Set(refs.map((u) => (u.startsWith("/") ? u : "/" + u)))];
  const missingStatic = refPaths.filter((p) => !server.includes('"' + p + '": ['));
  const missingFile = refPaths.filter((p) => !existsSync(join(HERE, "..", "gui", p.replace(/^\//, ""))));
  check("P2-F 静态·index.html 全部本地 script/link 引用穷举：每个引用都在 gui-server STATIC 且文件存在（不再靶子式硬编码）", refPaths.length >= 5 && missingStatic.length === 0 && missingFile.length === 0, JSON.stringify({ refPaths, missingStatic, missingFile }));
  check("P2-F 静态·favicon.ico 返回 204（headless console 无 404 噪声）", server.includes('parsed.pathname === "/favicon.ico"') && server.includes("res.writeHead(204"), "");
} finally {
}
console.log(fail === 0 ? "\nT502 SKILL STICKY BAR OK" : "\nT502 SKILL STICKY BAR FAIL " + fail);
process.exitCode = fail ? 1 : 0;
