// Author: Ansel · Chen
// T501：宿主 Skill 卡片 + 列表双视图（gui/host-skill-view.js 双端兼容模块；视图切换保留勾选；两视图同一 items 数据、状态标签/操作按钮/勾选同源，无重复/丢失；空态一致；转义安全；缺省字段；接口数据形状 scanHostSkills 沙盘 + /api/host-skills 路由）。
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { scanHostSkills } from "../engine/host-skills.mjs";
import "../gui/host-skill-view.js";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const HERE = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(HERE, "..", "gui", "app.js"), "utf8");
const server = readFileSync(join(HERE, "..", "engine", "gui-server.mjs"), "utf8");
const indexHtml = readFileSync(join(HERE, "..", "gui", "index.html"), "utf8");
const moduleSrc = readFileSync(join(HERE, "..", "gui", "host-skill-view.js"), "utf8");
const B = globalThis.HostSkillView;

try {
  // 1) 静态：独立模块导出与双端兼容
  const apiKeys = ["HOST_SKILL_VIEWS", "HOST_SKILL_EMPTY", "hostSkillViewOf", "hostSkillSwitchView", "hostSkillTagsHtml", "hostSkillActionsHtml", "hostSkillCheckHtml", "hostSkillCardHtml", "hostSkillRowHtml", "renderHostSkillView"];
  const missingApi = apiKeys.filter((k) => !B || !(k in B));
  const fnKeys = ["hostSkillViewOf", "hostSkillSwitchView", "hostSkillTagsHtml", "hostSkillActionsHtml", "hostSkillCheckHtml", "hostSkillCardHtml", "hostSkillRowHtml", "renderHostSkillView"];
  check("静态·模块加载/导出/双端兼容：import ../gui/host-skill-view.js 后 globalThis.HostSkillView 存在且 Object.isFrozen（含内层 HOST_SKILL_VIEWS 数组冻结）；API 10 项齐全（8 函数均为 function）；HOST_SKILL_VIEWS=[card,list]；HOST_SKILL_EMPTY 含“该宿主没有扫描到 Skill”；checkbox 带 aria-label=\"选择 …\"；文件为 IIFE 挂载（root.HostSkillView = Object.freeze、typeof globalThis 判定），无顶层 export 语句、无 CommonJS 导出（浏览器经典 script 标签与 Node 副作用导入双兼容）",
    !!B && Object.isFrozen(B) && Object.isFrozen(B.HOST_SKILL_VIEWS) && missingApi.length === 0 && fnKeys.every((k) => typeof B[k] === "function") && JSON.stringify([...B.HOST_SKILL_VIEWS]) === JSON.stringify(["card", "list"]) && B.HOST_SKILL_EMPTY.includes("该宿主没有扫描到 Skill") &&
    moduleSrc.includes("root.HostSkillView = Object.freeze(") && moduleSrc.includes('const HOST_SKILL_VIEWS = Object.freeze(["card", "list"]);') && moduleSrc.includes('aria-label="选择 ') && moduleSrc.includes("typeof globalThis !== \"undefined\" ? globalThis : this") && !/^export\s/m.test(moduleSrc) && !moduleSrc.includes("exports.") && moduleSrc.includes("function hsvEsc"),
    JSON.stringify({ loaded: !!B, frozen: !!(B && Object.isFrozen(B)), viewsFrozen: !!(B && Object.isFrozen(B.HOST_SKILL_VIEWS)), missingApi }));

  // 2) 静态：index.html 先加载模块；app.js 解构 + 旧内联行为块/旧卡片映射已移除
  const idxMod = indexHtml.indexOf('script src="host-skill-view.js?v=1601"');
  const idxApp = indexHtml.indexOf('script src="app.js?v=1602"');
  const deconstructLine = "const { HOST_SKILL_VIEWS, HOST_SKILL_EMPTY, hostSkillViewOf, hostSkillSwitchView, hostSkillTagsHtml, hostSkillActionsHtml, hostSkillCheckHtml, hostSkillCardHtml, hostSkillRowHtml, renderHostSkillView } = globalThis.HostSkillView;";
  const oldFns = ["function hostSkillViewOf(", "function hostSkillSwitchView(", "function hostSkillCardHtml(", "function hostSkillRowHtml(", "function renderHostSkillView("].filter((s) => app.includes(s));
  check("静态·加载与解构：index.html 含 script src=host-skill-view.js?v=1601 且位于 script src=app.js?v=1602 之前（app.js 版本串随改动升级，避免缓存旧界面）；app.js 含解构行（10 项从 globalThis.HostSkillView 取）；app.js 已无 [host-skill-view-behavior] 旧行为块、无重复函数定义（hostSkillViewOf/hostSkillSwitchView/hostSkillCardHtml/hostSkillRowHtml/renderHostSkillView 的 function 定义均不在 app.js）",
    idxMod >= 0 && idxApp > idxMod && app.includes(deconstructLine) && !app.includes("[host-skill-view-behavior]") && oldFns.length === 0,
    JSON.stringify({ idxMod, idxApp, hasDeconstruct: app.includes(deconstructLine), oldFns }));

  // 3) 静态：renderSkillHostsTab 接入双视图
  const tabStart = app.indexOf("async function renderSkillHostsTab(body, st) {");
  const tabEnd = app.indexOf("async function renderSkillArchiveTab(body, st) {", tabStart);
  const tabSrc = tabStart >= 0 && tabEnd > tabStart ? app.slice(tabStart, tabEnd) : "";
  const viewBind = tabSrc.indexOf('body.querySelectorAll("[data-host-view]")');
  const viewBindSeg = viewBind >= 0 ? tabSrc.slice(viewBind, viewBind + 320) : "";
  check("静态·renderSkillHostsTab 接入双视图：含 const view = hostSkillViewOf(st)、renderHostSkillView(items, view, selSet)、data-host-view=\"card\"/\"list\"、aria-pressed、id=\"hostViewMode\"、[data-host-view] 绑定调用 hostSkillSwitchView(st, b.dataset.hostView) 后 refresh；无旧内联 const cards = items.length（旧卡片映射已移除）；视图切换绑定段不含 hostSel 重置（保留勾选）；state.skillLib 初始化含 hostView: \"card\"",
    tabSrc.includes("const view = hostSkillViewOf(st);") && tabSrc.includes("renderHostSkillView(items, view, selSet)") && tabSrc.includes('data-host-view="card"') && tabSrc.includes('data-host-view="list"') && tabSrc.includes("aria-pressed=") && tabSrc.includes('id="hostViewMode"') && tabSrc.includes("hostSkillSwitchView(st, b.dataset.hostView)") && tabSrc.includes("refresh();") && !tabSrc.includes("const cards = items.length") && viewBindSeg.length > 0 && !viewBindSeg.includes("hostSel") && app.includes('hostSel: [], hostView: "card", archiveSel: []'),
    JSON.stringify({ hasView: tabSrc.includes("const view = hostSkillViewOf(st);"), hasRender: tabSrc.includes("renderHostSkillView(items, view, selSet)"), oldCardsGone: !tabSrc.includes("const cards = items.length"), bindLen: viewBindSeg.length }));

  // 4) 视图判定/切换/保留勾选/非法回落
  const st = { hostView: "list", hostSel: ["a", "c"], host: "opencode" };
  const sw1 = B.hostSkillSwitchView(st, "card"); const h1 = st.hostView; const sel1 = JSON.stringify(st.hostSel);
  const sw2 = B.hostSkillSwitchView(st, "bogus"); const h2 = st.hostView; const sel2 = JSON.stringify(st.hostSel);
  const sw3 = B.hostSkillSwitchView(st, "list"); const h3 = st.hostView; const sel3 = JSON.stringify(st.hostSel);
  check("视图切换：hostSkillViewOf(null/{}/未知值)→card、{hostView:list}→list；hostSkillSwitchView 连续切换 card→bogus→list：中间 hostView=card/card、最终 list 且三次 hostSel 均保持 [a,c]（切换保留勾选）；hostSkillSwitchView(null)===null；HOST_SKILL_VIEWS=[card,list]",
    B.hostSkillViewOf(null) === "card" && B.hostSkillViewOf({}) === "card" && B.hostSkillViewOf({ hostView: "list" }) === "list" && B.hostSkillViewOf({ hostView: "x" }) === "card" && sw1 === st && h1 === "card" && sel1 === JSON.stringify(["a", "c"]) && sw2 === st && h2 === "card" && sel2 === JSON.stringify(["a", "c"]) && sw3 === st && h3 === "list" && sel3 === JSON.stringify(["a", "c"]) && st.hostView === "list" && JSON.stringify(st.hostSel) === JSON.stringify(["a", "c"]) && B.hostSkillSwitchView(null, "list") === null && JSON.stringify([...B.HOST_SKILL_VIEWS]) === JSON.stringify(["card", "list"]),
    JSON.stringify({ v1: B.hostSkillViewOf({ hostView: "x" }), h: [h1, h2, h3], sel: [sel1, sel2, sel3], after: st }));

  // 5) 双视图数据一致（无重复/丢失）
  const items = [
    { host: "opencode", name: "alpha", category: "研发", description: "desc-A", dir: "/h/alpha", managed: true, excluded: false, archived: null },
    { host: "opencode", name: "beta", category: "", description: "", dir: "/h/beta", managed: false, excluded: true, archived: null },
    { host: "opencode", name: "gamma", category: "文档", description: "desc-C", dir: "/h/gamma", managed: true, excluded: false, archived: { archive: "_archive/hosts/opencode/文档/gamma.tar.gz", at: "2026-12-27" } },
    { host: "opencode", name: "delta", category: "研发", description: "desc-D", dir: "/h/delta", managed: false, excluded: false, archived: null },
  ];
  const selSet = new Set(["alpha", "gamma"]);
  const cardHtml = B.renderHostSkillView(items, "card", selSet);
  const listHtml = B.renderHostSkillView(items, "list", selSet);
  const namesOf = (h) => [...h.matchAll(/data-name="([^"]*)"/g)].map((m) => m[1]);
  // item 级容器名（卡片 div 与列表 tr 各 1 个/item；data-name 亦出现在 checkbox/操作按钮上，不用于 item 计数）
  const cardItemNames = (h) => [...h.matchAll(/class="skill-card host-skill-card" data-host="[^"]*" data-name="([^"]*)"/g)].map((m) => m[1]);
  const rowItemNames = (h) => [...h.matchAll(/<tr class="host-skill-row" data-host="[^"]*" data-name="([^"]*)">/g)].map((m) => m[1]);
  const cardNames = cardItemNames(cardHtml); const listNames = rowItemNames(listHtml);
  const uniq = (a) => [...new Set(a)];
  const count = (h, re) => (h.match(re) || []).length;
  check("双视图数据一致（无重复/丢失）：items 4 条（alpha/beta/gamma/delta）→ 卡片视图 item 级 data-name 顺序=[alpha,beta,gamma,delta]、列表视图同；两视图各 4 个唯一 item（===items.length，无重复/丢失）；host-skill-card 4 次（card）/0（list），host-skill-row 4 次（list）/0（card），host-skill-list 1 次（list）、hostCards 1 次（card）；两视图均无 undefined/null 字样",
    JSON.stringify(cardNames) === JSON.stringify(["alpha", "beta", "gamma", "delta"]) && JSON.stringify(listNames) === JSON.stringify(["alpha", "beta", "gamma", "delta"]) && uniq(cardNames).length === 4 && uniq(listNames).length === 4 && cardNames.length === items.length && listNames.length === items.length &&
    count(cardHtml, /host-skill-card/g) === 4 && count(listHtml, /host-skill-row/g) === 4 && count(listHtml, /host-skill-card/g) === 0 && count(cardHtml, /host-skill-row/g) === 0 && count(listHtml, /host-skill-list/g) === 1 && count(cardHtml, /id="hostCards"/g) === 1 && count(listHtml, /id="hostList"/g) === 1 && !cardHtml.includes("undefined") && !cardHtml.includes("null") && !listHtml.includes("undefined") && !listHtml.includes("null"),
    JSON.stringify({ cardNames, listNames, cards: count(cardHtml, /host-skill-card/g), rows: count(listHtml, /host-skill-row/g) }));

  // 6) 状态标签/操作按钮/勾选一致（两视图同源，逐项一致）
  const tagCounts = (h) => ({ managed: count(h, />托管</g), unmanaged: count(h, />非托管</g), excluded: count(h, />已排除同步</g), archived: count(h, />已归档</g) });
  const actCounts = (h) => ({ import: count(h, /data-host-act="import"/g), archive: count(h, /data-host-act="archive"/g), exclude: count(h, /data-host-act="exclude"/g), unexclude: count(h, /data-host-act="unexclude"/g), checked: count(h, / checked>/g), checkboxes: count(h, /host-skill-check/g) });
  const tc = tagCounts(cardHtml); const tl = tagCounts(listHtml); const ac = actCounts(cardHtml); const al = actCounts(listHtml);
  // 逐项提取每个 item 的字段/标签/操作序列（按 item 级容器切分；含 host/category/description/dir）
  const segCard = cardHtml.split('<div class="skill-card host-skill-card"').slice(1);
  const segList = listHtml.split('<tr class="host-skill-row"').slice(1);
  const actsOf = (s) => [...s.matchAll(/data-host-act="([^"]*)"/g)].map((m) => m[1]).join(",");
  const tagsOf = (s) => [...s.matchAll(/>(托管|非托管|已排除同步|已归档)</g)].map((m) => m[1]).join(",");
  const cardSig = (s) => ({
    host: (s.match(/^ data-host="([^"]*)"/) || [])[1] || "",
    cat: (s.match(/<\/b>(?:<span class="pill muted">([^<]*)<\/span>)?<\/div>/) || [])[1] || "",
    desc: (s.match(/<div class="hint" style="min-height:30px">([^<]*)<\/div>/) || [])[1] || "",
    dir: (s.match(/<div class="hint mono" title="宿主目录">([^<]*)<\/div>/) || [])[1] || "",
    acts: actsOf(s), tags: tagsOf(s), checked: / checked>/.test(s),
  });
  const rowSig = (s) => ({
    host: (s.match(/^ data-host="([^"]*)"/) || [])[1] || "",
    cat: (s.match(/<td class="cell-clamp1">(?:<span class="pill muted">([^<]*)<\/span>)?<\/td><td class="host-skill-desc">/) || [])[1] || "",
    desc: (s.match(/<td class="host-skill-desc"><div class="cell-clamp2"[^>]*>([^<]*)<\/div><\/td>/) || [])[1] || "",
    dir: (s.match(/<td class="hint mono cell-clamp1"[^>]*>([^<]*)<\/td>/) || [])[1] || "",
    acts: actsOf(s), tags: tagsOf(s), checked: / checked>/.test(s),
  });
  const sigCards = segCard.map(cardSig);
  const sigRows = segList.map(rowSig);
  const expSig = [
    { host: "opencode", cat: "研发", desc: "desc-A", dir: "/h/alpha", acts: "import,archive,exclude", tags: "托管", checked: true },
    { host: "opencode", cat: "", desc: "（无描述）", dir: "/h/beta", acts: "import,unexclude", tags: "非托管,已排除同步", checked: false },
    { host: "opencode", cat: "文档", desc: "desc-C", dir: "/h/gamma", acts: "import,archive,exclude", tags: "托管,已归档", checked: true },
    { host: "opencode", cat: "研发", desc: "desc-D", dir: "/h/delta", acts: "import,exclude", tags: "非托管", checked: false },
  ];
  check("状态/操作/勾选一致：两视图标签计数相等（托管 2/非托管 2/已排除同步 1/已归档 1）；data-host-act 计数相等（import 4/archive 2/exclude 3/unexclude 1）；勾选框各 4 个、checked 各 2 个（alpha+gamma，由同一 selSet 决定）；按钮文案计数一致（>导入本机< 4、>归档/删除< 2、>排除同步< 3、>取消排除< 1）；4 个 item 逐项签名（host/cat/desc/dir/acts 序列/tags 序列/checked）两视图各自完全等于期望（alpha opencode/研发/desc-A//h/alpha/import,archive,exclude/托管/checked；beta opencode//（无描述）//h/beta/import,unexclude/非托管,已排除同步；gamma opencode/文档/desc-C//h/gamma/import,archive,exclude/托管,已归档/checked；delta opencode/研发/desc-D//h/delta/import,exclude/非托管）",
    JSON.stringify(tc) === JSON.stringify(tl) && JSON.stringify(ac) === JSON.stringify(al) && tc.managed === 2 && tc.unmanaged === 2 && tc.excluded === 1 && tc.archived === 1 && ac.import === 4 && ac.archive === 2 && ac.exclude === 3 && ac.unexclude === 1 && ac.checked === 2 && al.checked === 2 && ac.checkboxes === 4 && al.checkboxes === 4 &&
    count(cardHtml, />导入本机</g) === 4 && count(listHtml, />导入本机</g) === 4 && count(cardHtml, />归档\/删除</g) === 2 && count(listHtml, />归档\/删除</g) === 2 && count(cardHtml, />排除同步</g) === 3 && count(listHtml, />排除同步</g) === 3 && count(cardHtml, />取消排除</g) === 1 && count(listHtml, />取消排除</g) === 1 &&
    JSON.stringify(sigCards) === JSON.stringify(expSig) && JSON.stringify(sigRows) === JSON.stringify(expSig) && sigCards.length === 4,
    JSON.stringify({ tc, tl, ac, al, sigCards, sigRows }));

  // 7) 空态一致
  const cardEmpty = B.renderHostSkillView([], "card", new Set());
  const listEmpty = B.renderHostSkillView([], "list", new Set());
  const listUndef = B.renderHostSkillView(null, "list", new Set());
  check("空态一致：items=[] → 卡片含 HOST_SKILL_EMPTY 原文、host-skill-empty、无 data-name；列表含同一 HOST_SKILL_EMPTY 原文、host-skill-empty、colspan=\"7\"、无 data-name、仍含 host-skill-list；renderHostSkillView(null,list) 同样空态；两视图空态文案一致（同一常量）",
    cardEmpty.includes(B.HOST_SKILL_EMPTY) && listEmpty.includes(B.HOST_SKILL_EMPTY) && cardEmpty.includes("host-skill-empty") && listEmpty.includes("host-skill-empty") && listEmpty.includes('colspan="7"') && namesOf(cardEmpty).length === 0 && namesOf(listEmpty).length === 0 && listEmpty.includes("host-skill-list") && listUndef.includes(B.HOST_SKILL_EMPTY) && namesOf(listUndef).length === 0,
    JSON.stringify({ cardEmpty: cardEmpty.length, listEmpty: listEmpty.length }));

  // 8) 转义安全
  const evil = [{ host: 'open"code', name: 'x" onmouseover="alert(1)', category: "<b>", description: "<img src=x onerror=1>", dir: "/a&b", managed: true, excluded: false, archived: null }];
  const evCard = B.renderHostSkillView(evil, "card", new Set(["x\" onmouseover=\"alert(1)"]));
  const evList = B.renderHostSkillView(evil, "list", new Set(["x\" onmouseover=\"alert(1)"]));
  const evilNameAttr = "x&quot; onmouseover=&quot;alert(1)";
  check("转义安全：name/host/category/description/dir 含引号/尖括号/& → 两视图均不含 <img 原样、不含未转义 onmouseover=\"alert(1)\"；含 &lt;img src=x onerror=1&gt; 与 &lt;b&gt;；data-name 为转义后 x&quot; onmouseover=&quot;alert(1)（两视图一致）；data-host 为转义后 open&quot;code（卡片与列表视图均断言）；两视图 checked 各 1（checked 用原始 x.name 匹配 selSet）",
    !evCard.includes("<img") && !evList.includes("<img") && !evCard.includes('onmouseover="alert(1)') && !evList.includes('onmouseover="alert(1)') && evCard.includes("&lt;img src=x onerror=1&gt;") && evList.includes("&lt;img src=x onerror=1&gt;") && evCard.includes("&lt;b&gt;") && evList.includes("&lt;b&gt;") && evCard.includes('data-name="' + evilNameAttr + '"') && evList.includes('data-name="' + evilNameAttr + '"') && count(evCard, / checked>/g) === 1 && count(evList, / checked>/g) === 1 && evCard.includes("data-host=\"open&quot;code\"") && evList.includes("data-host=\"open&quot;code\""),
    JSON.stringify({ cardHasImg: evCard.includes("<img"), listNameAttr: evList.includes(evilNameAttr), checked: [count(evCard, / checked>/g), count(evList, / checked>/g)] }));

  // 9) 缺省字段
  const bare = [{ host: "opencode", name: "bare" }];
  const bareCard = B.renderHostSkillView(bare, "card", new Set());
  const bareList = B.renderHostSkillView(bare, "list", new Set());
  check("缺省字段：仅 {host,name} → 两视图均渲染（item 级 data-name=bare）、含“（无描述）”、不含 undefined/null；无 category 时不输出空 pill（<span class=\"pill muted\"></span> 不出现）；两视图 data-host-act import 1/exclude 1（非托管）一致",
    cardItemNames(bareCard).join(",") === "bare" && rowItemNames(bareList).join(",") === "bare" && bareCard.includes("（无描述）") && bareList.includes("（无描述）") && !bareCard.includes("undefined") && !bareList.includes("undefined") && !bareCard.includes("null") && !bareList.includes("null") && count(bareCard, /data-host-act="import"/g) === 1 && count(bareList, /data-host-act="import"/g) === 1 && count(bareCard, /data-host-act="exclude"/g) === 1 && count(bareList, /data-host-act="exclude"/g) === 1 && !bareCard.includes('<span class="pill muted"></span>') && !bareList.includes('<span class="pill muted"></span>'),
    JSON.stringify({ bareCard: cardItemNames(bareCard), bareList: rowItemNames(bareList) }));

  // 10) 接口数据形状：scanHostSkills 沙盘 + /api/host-skills 路由契约
  const tmpRoot = mkdtempSync(join(tmpdir(), "t501-hostskills-"));
  const tmpHome = join(tmpRoot, "home"); const tmpData = join(tmpRoot, "data"); const tmpProj = join(tmpRoot, "proj");
  mkdirSync(join(tmpHome, ".config", "opencode", "skills", "alpha"), { recursive: true }); mkdirSync(tmpData, { recursive: true }); mkdirSync(tmpProj, { recursive: true });
  // 直接从内置技能复制真实 SKILL.md 副本到沙盘临时目录（不向真实宿主写入）
  copyFileSync(join(HERE, "..", "skills", "grill-me", "SKILL.md"), join(tmpHome, ".config", "opencode", "skills", "alpha", "SKILL.md"));
  let scan = null; let scanErr = "";
  try { scan = scanHostSkills({ home: tmpHome, dataDir: tmpData }); } catch (e) { scanErr = String(e && e.message || e); }
  const alpha = scan && Array.isArray(scan.items) ? scan.items.find((x) => x.host === "opencode" && x.name === "alpha") : null;
  const viewFields = alpha ? ["host", "name", "category", "description", "dir", "managed", "excluded", "archived"].filter((k) => !Object.prototype.hasOwnProperty.call(alpha, k)) : ["no-alpha"];
  const ifCard = alpha ? B.renderHostSkillView([alpha], "card", new Set()) : "";
  const ifList = alpha ? B.renderHostSkillView([alpha], "list", new Set()) : "";
  rmSync(tmpRoot, { recursive: true, force: true });
  check("接口数据形状（scanHostSkills 沙盘 + /api/host-skills 路由）：gui-server 含 GET /api/host-skills → scanHostSkills({ home, dataDir }) 调用；沙盘临时 home/data 扫描（alpha 目录为内置 grill-me 的 SKILL.md 副本）→ ok=true、hosts.opencode.count>=1、alpha item 含 host/name/category/description/dir/managed/excluded/archived 全部字段（无缺失，description 含“结构化反方质询”）；用该真实接口 item 渲染两视图 → item 级 data-name 均 [alpha]、标签/操作计数一致（两视图同源）",
    server.includes('p === "/api/host-skills" && method === "GET"') && server.includes("scanHostSkills({ home: skillsHome || undefined, dataDir: dd })") &&
    !!scan && scan.ok === true && scan.hosts && scan.hosts.opencode && scan.hosts.opencode.count >= 1 && !!alpha && viewFields.length === 0 && typeof alpha.description === "string" && alpha.description.includes("结构化反方质询") && alpha.excluded === false && alpha.archived === null &&
    cardItemNames(ifCard).join(",") === "alpha" && rowItemNames(ifList).join(",") === "alpha" && JSON.stringify(tagCounts(ifCard)) === JSON.stringify(tagCounts(ifList)) && JSON.stringify(actCounts(ifCard)) === JSON.stringify(actCounts(ifList)),
    JSON.stringify({ scanErr, hasAlpha: !!alpha, viewFields, hostCount: scan && scan.hosts && scan.hosts.opencode ? scan.hosts.opencode.count : null }));
} finally {
}
console.log(fail === 0 ? "\nT501 HOST SKILL DUAL VIEW OK" : "\nT501 HOST SKILL DUAL VIEW FAIL " + fail);
process.exitCode = fail ? 1 : 0;
