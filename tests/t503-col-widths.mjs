// Author: Ansel · Chen
// M5 T503：记忆列表列宽拖动 + 持久化恢复 + 非法值回落（gui/col-widths.js 模块行为 + app.js/index.html 接入静态断言 + DOM 桩执行 bindColumnResize 按下→移动→松开/buttons=0/blur→保存→刷新恢复→双击恢复默认 全链路）。
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import "../gui/col-widths.js";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 900) : "")); if (!ok) fail++; };
const HERE = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(HERE, "..", "gui", "app.js"), "utf8");
const indexHtml = readFileSync(join(HERE, "..", "gui", "index.html"), "utf8");
const moduleSrc = readFileSync(join(HERE, "..", "gui", "col-widths.js"), "utf8");
const C = globalThis.ColWidths;

const mkStore = () => {
  const m = new Map();
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); } };
};
const mkThs = () => C.DEFAULT_WIDTHS.map((w) => ({ style: { width: w } }));
const mkThrowing = () => ({ getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); }, removeItem() { throw new Error("denied"); } });

// DOM 桩：模拟 document/window/table/ths/grip，用于直接执行 bindColumnResize 的 onmousedown/mousemove/mouseup/ondblclick 全链路
const mkDom = (storage) => {
  const win = { listeners: new Map(), localStorage: storage, addEventListener(n, fn) { this.listeners.set(n, fn); }, removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); } };
  const mkTh = (w) => ({
    style: { width: w }, _grip: null, _appends: 0,
    querySelector(sel) { return sel === ".col-resize" ? this._grip : null; },
    appendChild(el) { this._grip = el; this._appends++; },
    getBoundingClientRect() { return { width: parseFloat(this.style.width) || 41 }; },
  });
  const ths = C.DEFAULT_WIDTHS.map(mkTh);
  const table = { querySelectorAll(sel) { return sel === "thead th" ? ths : []; } };
  const doc = {
    listeners: new Map(), _table: table,
    querySelector(sel) { return sel === ".table-wrap table" ? this._table : null; },
    createElement(tag) { return { tagName: String(tag).toUpperCase(), className: "", title: "" }; },
    addEventListener(n, fn) { this.listeners.set(n, fn); },
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); },
  };
  return { doc, win, table, ths };
};
const evt = (clientX, buttons) => ({ clientX, buttons, preventDefault() {}, stopPropagation() {} });

try {
  // 1) 静态·模块加载/导出/双端兼容
  const fnKeys = ["clampWidth", "parseWidth", "normalizeWidths", "serializeWidths", "loadWidths", "saveWidths", "clearWidths", "applyWidths", "bindColumnResize"];
  const missing = fnKeys.filter((k) => !C || typeof C[k] !== "function");
  check("静态·模块：import ../gui/col-widths.js 后 globalThis.ColWidths 存在且冻结；STORAGE_KEY=aml-col-widths-v2、MIN_WIDTH=40、MAX_WIDTH=1200、DEFAULT_WIDTHS 长度 8 且冻结；9 个函数齐全（含 bindColumnResize）；IIFE 挂载（root.ColWidths = Object.freeze、typeof globalThis 判定）、无顶层 export 语句、无 CommonJS 导出写法",
    !!C && Object.isFrozen(C) && C.STORAGE_KEY === "aml-col-widths-v2" && C.MIN_WIDTH === 40 && C.MAX_WIDTH === 1200 && Array.isArray(C.DEFAULT_WIDTHS) && C.DEFAULT_WIDTHS.length === 8 && Object.isFrozen(C.DEFAULT_WIDTHS) && missing.length === 0 &&
    moduleSrc.includes("root.ColWidths = Object.freeze(") && moduleSrc.includes("typeof globalThis !== \"undefined\" ? globalThis : this") && !/^export\s/m.test(moduleSrc) && !moduleSrc.includes("exports."),
    JSON.stringify({ loaded: !!C, frozen: !!(C && Object.isFrozen(C)), key: C && C.STORAGE_KEY, missing }));

  // 2) 静态·默认列宽与 index 记忆表一致 + 加载顺序 + app.js 入口 + 模块 DOM 处理链（P3-1/P3-2 处置）
  const thead = (indexHtml.match(/<div class="table-wrap">[\s\S]*?<thead>([\s\S]*?)<\/thead>/) || [])[1] || "";
  const thTags = [...thead.matchAll(/<th\b[^>]*>/g)].map((m) => m[0]);
  const htmlDefaults = thTags.map((t) => { const m = t.match(/width:(\d+)px/); return m ? m[1] + "px" : ""; });
  const iHost = indexHtml.indexOf('script src="host-skill-view.js?v=1601"');
  const iSkill = indexHtml.indexOf('script src="skill-layout.js?v=1601"');
  const iCol = indexHtml.indexOf('script src="col-widths.js?v=1601"');
  const iApp = indexHtml.indexOf('script src="app.js?v=1601"');
  const deconstruct = "const { bindColumnResize: colBindColumnResize } = globalThis.ColWidths;";
  check("静态·默认列宽/加载/入口/处理链：index.html 记忆表 thead 为 8 列且初始宽度（40/92/62/74/118/空/104/118px）=== DEFAULT_WIDTHS；加载顺序 host-skill-view.js → skill-layout.js → col-widths.js → app.js?v=1601（索引递增）；app.js 解构行 bindColumnResize；enableColumnResize 仅 return colBindColumnResize({ document, window })（app.js 不再含 grip.onmousedown/grip.ondblclick/旧直接 localStorage 列宽读写/Math.max(40, startW）；模块内含 bindColumnResize、窗口外松开终止（ev.buttons === 0 → up(); return;）、window blur 清理（win.addEventListener(\"blur\", up) / removeEventListener）、双击恢复 COL_DEFAULT_WIDTHS[i] || \"\"、storage try/catch 安全获取",
    thTags.length === 8 && JSON.stringify(htmlDefaults) === JSON.stringify([...C.DEFAULT_WIDTHS]) && iHost >= 0 && iSkill > iHost && iCol > iSkill && iApp > iCol && app.includes(deconstruct) &&
    app.includes("function enableColumnResize() {") && app.includes("return colBindColumnResize({ document, window });") &&
    !app.includes("grip.onmousedown") && !app.includes("grip.ondblclick") && !app.includes("colLoadWidths") && !app.includes("colSaveWidths") && !app.includes("colApplyWidths") && !app.includes("colClampWidth") &&
    !app.includes('localStorage.getItem("aml-col-widths-v2")') && !app.includes('localStorage.setItem("aml-col-widths-v2"') && !app.includes("Math.max(40, startW") &&
    moduleSrc.includes("function bindColumnResize(") && moduleSrc.includes("if (ev && ev.buttons === 0) { up(); return; }") && moduleSrc.includes('win.addEventListener("blur", up)') && moduleSrc.includes('win.removeEventListener("blur", up)') && moduleSrc.includes('DEFAULT_WIDTHS[i] || ""') && moduleSrc.includes("try { storage = win && win.localStorage ? win.localStorage : null; } catch { storage = null; }"),
    JSON.stringify({ htmlDefaults, defaults: [...C.DEFAULT_WIDTHS], order: [iHost, iSkill, iCol, iApp], appClean: !app.includes("grip.onmousedown") }));

  // 3) 行为·clampWidth 边界
  check("行为·clampWidth：10→40、40→40、92→92、1200→1200、1201→1200、5000→1200、-5→40、123.6→124、\"200\"→200、\"abc\"→40、NaN→40、Infinity→40、undefined→40、null→40",
    C.clampWidth(10) === 40 && C.clampWidth(40) === 40 && C.clampWidth(92) === 92 && C.clampWidth(1200) === 1200 && C.clampWidth(1201) === 1200 && C.clampWidth(5000) === 1200 && C.clampWidth(-5) === 40 && C.clampWidth(123.6) === 124 && C.clampWidth("200") === 200 && C.clampWidth("abc") === 40 && C.clampWidth(NaN) === 40 && C.clampWidth(Infinity) === 40 && C.clampWidth(undefined) === 40 && C.clampWidth(null) === 40,
    JSON.stringify({ a: C.clampWidth(10), b: C.clampWidth(5000), c: C.clampWidth(123.6), d: C.clampWidth("abc") }));

  // 4) 行为·parseWidth（仅字符串 px 值；非字符串/越界/非法一律回落空串）
  check("行为·parseWidth：\"40px\"→40px、\"1200px\"→1200px、\"1201px\"→\"\"、\"39px\"→\"\"、\"0px\"→\"\"、\"-5px\"→\"\"、\"12.5px\"→\"\"、\"abc\"→\"\"、\" 88px \"→88px（trim）、\"040px\"→40px；非字符串（数字 120/39、null、undefined、{}、true）一律→\"\"（存储/应用口径只接受字符串，数字拖动值走 clampWidth）",
    C.parseWidth("40px") === "40px" && C.parseWidth("1200px") === "1200px" && C.parseWidth("1201px") === "" && C.parseWidth("39px") === "" && C.parseWidth("0px") === "" && C.parseWidth("-5px") === "" && C.parseWidth("12.5px") === "" && C.parseWidth("abc") === "" && C.parseWidth(" 88px ") === "88px" && C.parseWidth("040px") === "40px" &&
    C.parseWidth(120) === "" && C.parseWidth(39) === "" && C.parseWidth(null) === "" && C.parseWidth(undefined) === "" && C.parseWidth({}) === "" && C.parseWidth(true) === "",
    JSON.stringify({ ok: C.parseWidth(" 88px "), over: C.parseWidth("1201px"), low: C.parseWidth("39px"), num: C.parseWidth(120), bad: C.parseWidth("abc") }));

  // 5) 行为·normalizeWidths 合法（JSON 字符串/数组；非字符串项回落空串）
  const n1 = C.normalizeWidths(JSON.stringify(["40px", "152px", "", "600px", "", "1200px", "104px", "118px"]), 8);
  const n2 = C.normalizeWidths(["40px", "88px"], 2);
  const n3 = C.normalizeWidths([120, "80px"], 2);
  const n4 = C.normalizeWidths(["1200px"], 1);
  const n5 = C.normalizeWidths(["", ""], 2);
  check("行为·normalizeWidths 合法：JSON 字符串 8 项（含空串/600px/1200px）原样规范化；数组 2 项；混合 [120,\"80px\"] → 非字符串数字项回落空串 [\"\",\"80px\"]；\"1200px\" 合法；全空 [\"\",\"\"] 合法（长度 2）",
    JSON.stringify(n1) === JSON.stringify(["40px", "152px", "", "600px", "", "1200px", "104px", "118px"]) && JSON.stringify(n2) === JSON.stringify(["40px", "88px"]) && JSON.stringify(n3) === JSON.stringify(["", "80px"]) && JSON.stringify(n4) === JSON.stringify(["1200px"]) && JSON.stringify(n5) === JSON.stringify(["", ""]),
    JSON.stringify({ n1, n3, n5 }));

  // 6) 行为·normalizeWidths 非法/越界回落
  const over8 = C.normalizeWidths(JSON.stringify(["40px", "9999px", "abc", "10px", "0px", "-5px", "1201px", "1200px"]), 8);
  check("行为·normalizeWidths 非法回落：\"not json\"→[]、\"{}\"→[]、JSON 对象→[]、数字 123→[]、null→[]、长度不符（2 项配 4 列）→[]、\"[]\" 配 0 列→[]、2 项配 -1→[]；越界/非法 8 项 → 对应项回落空串（仅 40px 与 1200px 保留：[\"40px\",\"\",\"\",\"\",\"\",\"\",\"\",\"1200px\"]）",
    Array.isArray(C.normalizeWidths("not json", 4)) && C.normalizeWidths("not json", 4).length === 0 && C.normalizeWidths("{}", 4).length === 0 && C.normalizeWidths(JSON.stringify({ a: 1 }), 4).length === 0 && C.normalizeWidths(123, 4).length === 0 && C.normalizeWidths(null, 4).length === 0 && C.normalizeWidths(["40px", "88px"], 4).length === 0 && C.normalizeWidths("[]", 0).length === 0 && C.normalizeWidths(["88px", "88px"], -1).length === 0 &&
    JSON.stringify(over8) === JSON.stringify(["40px", "", "", "", "", "", "", "1200px"]),
    JSON.stringify({ over8, lenBad: C.normalizeWidths(["40px", "88px"], 4).length }));

  // 7) 行为·serializeWidths 存前规范化（仅字符串 px 合法；数字项/越界/非法 → 空串）
  const s1 = JSON.parse(C.serializeWidths(["40px", "9999px", "10px", "abc", "1200px", "", "88px", 120]));
  check("行为·serializeWidths：[\"40px\",\"9999px\",\"10px\",\"abc\",\"1200px\",\"\",\"88px\",120] → [\"40px\",\"\",\"\",\"\",\"1200px\",\"\",\"88px\",\"\"]（越界/非法/非字符串不写入存储）；serializeWidths(null) 与 serializeWidths(\"x\") → \"[]\"",
    JSON.stringify(s1) === JSON.stringify(["40px", "", "", "", "1200px", "", "88px", ""]) && C.serializeWidths(null) === "[]" && C.serializeWidths("x") === "[]",
    JSON.stringify({ s1, nullOut: C.serializeWidths(null) }));

  // 8) 行为·存储读写/清除/异常安全（假 storage）
  const st = mkStore();
  const savedOk = C.saveWidths(st, ["40px", "9999px", "", "88px"]);
  const rawAfterSave = st.getItem(C.STORAGE_KEY);
  const loaded = C.loadWidths(st, 4);
  const loadedBadLen = C.loadWidths(st, 3);
  const cleared = C.clearWidths(st);
  const loadedAfterClear = C.loadWidths(st, 4);
  const st2 = mkStore();
  C.saveWidths(st2, ["88px"]);
  const loaded1 = C.loadWidths(st2, 1);
  const th = mkThrowing();
  let throwErr = "";
  let loadThrow = null; let saveThrow = null; let clearThrow = null;
  try { loadThrow = C.loadWidths(th, 4); saveThrow = C.saveWidths(th, ["88px"]); clearThrow = C.clearWidths(th); } catch (e) { throwErr = String(e && e.message || e); }
  check("行为·存储读写：saveWidths 返回 true 且原始存储值为规范化 JSON（9999px 落为空串）[\"40px\",\"\",\"\",\"88px\"]；loadWidths(4) 还原同数组；loadWidths(3) 长度不符→[]；clearWidths→true 且 loadWidths→[]；单列 [88px] 存取一致；异常 storage（getItem/setItem/removeItem 均抛错）不抛异常（loadWidths→[]、saveWidths→false、clearWidths→false）；null storage（loadWidths→[]、saveWidths→false、clearWidths→false）",
    savedOk === true && rawAfterSave === JSON.stringify(["40px", "", "", "88px"]) && JSON.stringify(loaded) === JSON.stringify(["40px", "", "", "88px"]) && loadedBadLen.length === 0 && cleared === true && loadedAfterClear.length === 0 && JSON.stringify(loaded1) === JSON.stringify(["88px"]) &&
    throwErr === "" && Array.isArray(loadThrow) && loadThrow.length === 0 && saveThrow === false && clearThrow === false && C.loadWidths(null, 4).length === 0 && C.saveWidths(null, ["1px"]) === false && C.clearWidths(null) === false,
    JSON.stringify({ savedOk, rawAfterSave, loaded, loadedBadLen: loadedBadLen.length, cleared, loadedAfterClear: loadedAfterClear.length, throwErr, loadThrow, saveThrow, clearThrow }));

  // 9) 行为·applyWidths 与越界值不破坏布局（含非字符串数字项不接受）
  const ths = mkThs();
  const applied = C.applyWidths(ths, ["", "152px", "", "9999px", "abc", "", "88px", ""]);
  const afterApply = ths.map((x) => x.style.width);
  const thsMix = [{ style: { width: "40px" } }, null, { style: { width: "62px" } }, { style: { width: "74px" } }];
  let mixErr = "";
  let mixApplied = -1;
  try { mixApplied = C.applyWidths(thsMix, ["", "", "72px", "9px"]); } catch (e) { mixErr = String(e && e.message || e); }
  const thsShort = mkThs();
  const shortApplied = C.applyWidths(thsShort, ["100px"]);
  const thsNum = mkThs();
  const numApplied = C.applyWidths(thsNum, [120]);
  check("行为·applyWidths 越界不破坏布局：默认 8 列 th 应用 [\"\",\"152px\",\"\",\"9999px\",\"abc\",\"\",\"88px\",\"\"] → 返回 2；第 2 列=152px、第 7 列=88px；越界 9999px（第 4 列保持默认 74px）与 abc（第 5 列保持 118px）及空串（第 1 列保持 40px）不被应用；applyWidths(ths, [])→0；applyWidths(null, [])→0；含 null/无 style 的混合数组不抛错且只应用到 {style} 项（72px；9px 低于下限/位数不合法被忽略；null 跳过）→ 1；saved 短于 ths 时只应用首项（100px）→ 1；数字项 [120] 非字符串不接受 → 0",
    applied === 2 && afterApply[1] === "152px" && afterApply[6] === "88px" && afterApply[3] === "74px" && afterApply[4] === "118px" && afterApply[0] === "40px" && C.applyWidths(ths, []) === 0 && C.applyWidths(null, []) === 0 &&
    mixErr === "" && mixApplied === 1 && thsMix[0].style.width === "40px" && thsMix[2].style.width === "72px" && thsMix[3].style.width === "74px" && shortApplied === 1 && thsShort[0].style.width === "100px" && numApplied === 0 && thsNum[0].style.width === "40px",
    JSON.stringify({ applied, afterApply, mixErr, mixApplied, shortApplied, numApplied }));

  // 10) 行为·DOM 桩执行 bindColumnResize 全链路（按下→移动→松开/buttons=0/blur→保存→刷新恢复→越界拖动→双击恢复默认；重复绑定去重；空环境/隐私模式安全）
  const store = mkStore();
  const d1 = mkDom(store);
  const r1 = C.bindColumnResize({ document: d1.doc, window: d1.win }); // 默认 document.querySelector(".table-wrap table") 查找
  const gripsOk = d1.ths.every((th) => th._grip && th._grip.className === "col-resize" && th._grip.title === "拖动调整列宽（双击恢复默认）" && typeof th._grip.onmousedown === "function" && typeof th._grip.ondblclick === "function" && th._appends === 1);
  const r1b = C.bindColumnResize({ document: d1.doc, window: d1.win });
  const dedupOk = r1b.ok === true && r1b.bindings === 0 && d1.ths.every((th) => th._appends === 1);
  // 拖动第 2 列（时间列 i=1，默认 92px）+60px → 152px；按下→移动→松开
  d1.ths[1]._grip.onmousedown(evt(100, 1));
  const listenersOn = d1.doc.listeners.has("mousemove") && d1.doc.listeners.has("mouseup") && d1.win.listeners.has("blur");
  d1.doc.listeners.get("mousemove")(evt(160, 1));
  const dragW = d1.ths[1].style.width;
  d1.doc.listeners.get("mouseup")(evt(160, 0));
  const savedAfterDrag = JSON.parse(store.getItem(C.STORAGE_KEY) || "null");
  const listenersOff = !d1.doc.listeners.has("mousemove") && !d1.doc.listeners.has("mouseup") && !d1.win.listeners.has("blur");
  // 刷新：新 DOM + 同存储 → 恢复 152px（applied=7，自动宽标题列不设内联）
  const d2 = mkDom(store);
  const r2 = C.bindColumnResize({ document: d2.doc, window: d2.win, table: d2.table, ths: d2.ths });
  const reloadW = d2.ths.map((x) => x.style.width);
  // 窗口外松开 / buttons===0：move 检测到 buttons===0 → up() 终止并保存，不继续改宽度
  d2.ths[1]._grip.onmousedown(evt(200, 1));
  d2.doc.listeners.get("mousemove")(evt(260, 0));
  const btn0W = d2.ths[1].style.width;
  const btn0ListenersOff = !d2.doc.listeners.has("mousemove") && !d2.doc.listeners.has("mouseup") && !d2.win.listeners.has("blur");
  const savedAfterBtn0 = JSON.parse(store.getItem(C.STORAGE_KEY) || "null");
  // window blur 清理：拖动 +30px 后 blur → 终止并保存（152+30=182px）
  d2.ths[1]._grip.onmousedown(evt(100, 1));
  d2.doc.listeners.get("mousemove")(evt(130, 1));
  const beforeBlurW = d2.ths[1].style.width;
  d2.win.listeners.get("blur")(evt(0, 0));
  const blurListenersOff = !d2.doc.listeners.has("mousemove") && !d2.doc.listeners.has("mouseup") && !d2.win.listeners.has("blur");
  const savedAfterBlur = JSON.parse(store.getItem(C.STORAGE_KEY) || "null");
  // 越界拖动：+5000 → 1200px；再 -5000 → 40px；各保存
  d2.ths[1]._grip.onmousedown(evt(0, 1));
  d2.doc.listeners.get("mousemove")(evt(5000, 1));
  const overDragW = d2.ths[1].style.width;
  d2.doc.listeners.get("mouseup")(evt(5000, 0));
  const savedOver = JSON.parse(store.getItem(C.STORAGE_KEY) || "null");
  d2.ths[1]._grip.onmousedown(evt(0, 1));
  d2.doc.listeners.get("mousemove")(evt(-5000, 1));
  const lowDragW = d2.ths[1].style.width;
  d2.doc.listeners.get("mouseup")(evt(-5000, 0));
  const savedLow = JSON.parse(store.getItem(C.STORAGE_KEY) || "null");
  // 双击恢复默认（时间列 → DEFAULT_WIDTHS[1] = 92px）并保存 → 刷新恢复
  d2.ths[1]._grip.ondblclick(evt(0, 0));
  const dblW = d2.ths[1].style.width;
  const savedDbl = JSON.parse(store.getItem(C.STORAGE_KEY) || "null");
  const d3 = mkDom(store);
  const r3 = C.bindColumnResize({ document: d3.doc, window: d3.win, table: d3.table, ths: d3.ths });
  // 空环境 / 隐私模式（window.localStorage getter 抛错）
  const rEmpty = C.bindColumnResize({});
  const rNoTable = C.bindColumnResize({ document: { querySelector: () => null } });
  const rNoThs = C.bindColumnResize({ document: { querySelector: () => ({ querySelectorAll: () => [] }) } });
  const winThrow = { addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(winThrow, "localStorage", { get() { throw new Error("denied"); } });
  const d4 = mkDom(mkStore());
  let privErr = "";
  let rPriv = null;
  let privDragErr = "";
  try {
    rPriv = C.bindColumnResize({ document: d4.doc, window: winThrow, table: d4.table, ths: d4.ths });
    d4.ths[1]._grip.onmousedown(evt(100, 1));
    d4.doc.listeners.get("mousemove")(evt(140, 1));
    d4.doc.listeners.get("mouseup")(evt(140, 0));
  } catch (e) { privErr = String(e && e.message || e); }
  check("行为·DOM 桩 bindColumnResize 全链路：自动查找 table 绑定 8 列（bindings=8、applied=0、grip class/title/onmousedown/ondblclick 齐全、append 各 1）；重复绑定去重（bindings=0、append 仍 1）；按下→移动 → document mousemove/mouseup + window blur 挂上；move +60 → 152px；mouseup → 存储第 2 列 152px 且监听清除；刷新新 DOM 同存储 → applied=7、第 2 列=152px、第 1 列=40px、第 6 列（标题）空串自动宽；buttons===0 的 move → 终止保存（宽度保持 152px、监听清除、存储 152px）；blur 清理（+30 → 182px，blur 后监听清除、存储 182px）；越界拖动 +5000→1200px、-5000→40px 并保存；双击恢复默认 92px 并保存 → 新 DOM 恢复 92px（applied=7、第 2 列=92px）；空环境返回 {ok:false, reason:no-document/no-table/no-ths}；window.localStorage getter 抛错时不抛（ok=true、applied=0、拖动/保存不抛）",
    r1.ok === true && r1.bindings === 8 && r1.applied === 0 && gripsOk && dedupOk && listenersOn && dragW === "152px" && JSON.stringify(savedAfterDrag) === JSON.stringify(["40px", "152px", "62px", "74px", "118px", "", "104px", "118px"]) && listenersOff &&
    r2.ok === true && r2.bindings === 8 && r2.applied === 7 && JSON.stringify(reloadW) === JSON.stringify(["40px", "152px", "62px", "74px", "118px", "", "104px", "118px"]) &&
    btn0W === "152px" && btn0ListenersOff && JSON.stringify(savedAfterBtn0) === JSON.stringify(["40px", "152px", "62px", "74px", "118px", "", "104px", "118px"]) &&
    beforeBlurW === "182px" && blurListenersOff && savedAfterBlur[1] === "182px" &&
    overDragW === "1200px" && savedOver[1] === "1200px" && lowDragW === "40px" && savedLow[1] === "40px" &&
    dblW === "92px" && savedDbl[1] === "92px" && r3.ok === true && r3.applied === 7 && d3.ths[1].style.width === "92px" &&
    rEmpty.ok === false && rEmpty.reason === "no-document" && rNoTable.ok === false && rNoTable.reason === "no-table" && rNoThs.ok === false && rNoThs.reason === "no-ths" &&
    privErr === "" && rPriv && rPriv.ok === true && rPriv.applied === 0,
    JSON.stringify({ r1: { ok: r1.ok, b: r1.bindings, a: r1.applied }, gripsOk, dedupOk, listenersOn, dragW, savedAfterDrag, listenersOff, r2: { a: r2.applied }, reloadW, btn0W, btn0ListenersOff, beforeBlurW, savedAfterBlur1: savedAfterBlur[1], overDragW, savedOver1: savedOver[1], lowDragW, savedLow1: savedLow[1], dblW, savedDbl1: savedDbl[1], d3w: d3.ths[1].style.width, rEmpty, rNoTable, rNoThs, privErr }));
} finally {
}
console.log(fail === 0 ? "\nT503 COL WIDTHS OK" : "\nT503 COL WIDTHS FAIL " + fail);
process.exitCode = fail ? 1 : 0;
