/* Author: Ansel · Chen
 * M5 T503（1.6.0-fixed-r2）：记忆列表列宽拖动 + 持久化恢复 + 非法/越界值回落。
 * 兼容浏览器经典 script 标签（index.html 在 app.js 之前用 script src 带 col-widths.js?v=1600 加载）
 * 与 Node ESM 副作用导入（globalThis.ColWidths）。
 * 存储键沿用 aml-col-widths-v2（向后兼容已存列宽）；宽度范围 [40, 1200] px；
 * 非法/越界项回落空串（不应用、保持默认列宽）；长度不符/非数组/坏 JSON 整体回落 []。
 */
(function (root) {
  "use strict";
  const STORAGE_KEY = "aml-col-widths-v2";
  const MIN_WIDTH = 40;
  const MAX_WIDTH = 1200;
  const WIDTH_RE = /^\d{2,4}px$/;
  // 记忆列表 8 列默认宽度（与 gui/index.html 记忆表 thead 内联 width 一致；空串=自动宽度，不设内联 width）
  const DEFAULT_WIDTHS = Object.freeze(["40px", "92px", "62px", "74px", "118px", "", "104px", "118px"]);
  function clampWidth(px) {
    const n = Number(px);
    if (!Number.isFinite(n)) return MIN_WIDTH;
    const r = Math.round(n);
    if (r < MIN_WIDTH) return MIN_WIDTH;
    if (r > MAX_WIDTH) return MAX_WIDTH;
    return r;
  }
  function parseWidth(v) {
    // 仅接受字符串 px 值（存储/序列化/应用统一口径）：^\d{2,4}px$ 且 40–1200px；非字符串/越界/非法一律回落空串
    if (typeof v !== "string") return "";
    const s = v.trim();
    if (!WIDTH_RE.test(s)) return "";
    const n = parseInt(s, 10);
    if (!Number.isFinite(n) || n < MIN_WIDTH || n > MAX_WIDTH) return "";
    return n + "px";
  }
  function normalizeWidths(saved, count) {
    let arr = saved;
    if (typeof arr === "string") { try { arr = JSON.parse(arr); } catch { return []; } }
    if (!Array.isArray(arr) || !Number.isInteger(count) || count <= 0 || arr.length !== count) return [];
    return arr.map((v) => parseWidth(v));
  }
  function serializeWidths(widths) {
    const arr = Array.isArray(widths) ? widths : [];
    return JSON.stringify(arr.map((v) => parseWidth(v)));
  }
  function loadWidths(storage, count) {
    try {
      const raw = storage && typeof storage.getItem === "function" ? storage.getItem(STORAGE_KEY) : null;
      return normalizeWidths(raw, count);
    } catch { return []; }
  }
  function saveWidths(storage, widths) {
    try {
      if (!storage || typeof storage.setItem !== "function") return false;
      storage.setItem(STORAGE_KEY, serializeWidths(widths));
      return true;
    } catch { return false; }
  }
  function clearWidths(storage) {
    try {
      if (!storage || typeof storage.removeItem !== "function") return false;
      storage.removeItem(STORAGE_KEY);
      return true;
    } catch { return false; }
  }
  function applyWidths(ths, saved) {
    if (!Array.isArray(ths) || !Array.isArray(saved)) return 0;
    let applied = 0;
    for (let i = 0; i < ths.length; i++) {
      const w = parseWidth(saved[i]);
      if (!w) continue;
      const th = ths[i];
      if (!th || !th.style) continue;
      th.style.width = w;
      applied++;
    }
    return applied;
  }
  // 绑定记忆表列宽拖动（浏览器 enableColumnResize 入口；也供 Node DOM 桩行为测试直接调用）。
  // opts: { document, window, table?, ths?, storage? }；返回 { ok, bindings, applied, saved, reason? }。
  function bindColumnResize(opts) {
    const o = opts || {};
    const doc = o.document || null;
    const win = o.window || null;
    if (!doc) return { ok: false, reason: "no-document", bindings: 0, applied: 0, saved: [] };
    const table = o.table && typeof o.table === "object" ? o.table : (typeof doc.querySelector === "function" ? doc.querySelector(".table-wrap table") : null);
    if (!table) return { ok: false, reason: "no-table", bindings: 0, applied: 0, saved: [] };
    const ths = Array.isArray(o.ths) ? o.ths : (typeof table.querySelectorAll === "function" ? [...table.querySelectorAll("thead th")] : []);
    if (!ths.length) return { ok: false, reason: "no-ths", bindings: 0, applied: 0, saved: [] };
    let storage = null;
    if ("storage" in o) {
      storage = o.storage;
    } else {
      try { storage = win && win.localStorage ? win.localStorage : null; } catch { storage = null; }
    }
    const saved = loadWidths(storage, ths.length);
    const applied = applyWidths(ths, saved);
    let bindings = 0;
    ths.forEach((th, i) => {
      if (!th || typeof th.querySelector !== "function") return;
      if (th.querySelector(".col-resize")) return;
      const grip = doc.createElement("span");
      grip.className = "col-resize";
      grip.title = "拖动调整列宽（双击恢复默认）";
      if (typeof th.appendChild === "function") th.appendChild(grip);
      grip.ondblclick = (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();
        th.style.width = DEFAULT_WIDTHS[i] || "";
        saveWidths(storage, ths.map((x) => x.style.width));
      };
      grip.onmousedown = (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();
        const startX = e && e.clientX != null ? Number(e.clientX) : 0;
        const startW = th && typeof th.getBoundingClientRect === "function" ? Number(th.getBoundingClientRect().width) || 0 : 0;
        let done = false;
        const up = () => {
          if (done) return;
          done = true;
          if (typeof doc.removeEventListener === "function") doc.removeEventListener("mousemove", move);
          if (typeof doc.removeEventListener === "function") doc.removeEventListener("mouseup", up);
          if (win && typeof win.removeEventListener === "function") win.removeEventListener("blur", up);
          saveWidths(storage, ths.map((x) => x.style.width));
        };
        const move = (ev) => {
          if (done) return;
          if (ev && ev.buttons === 0) { up(); return; }
          const x = ev && ev.clientX != null ? Number(ev.clientX) : startX;
          th.style.width = clampWidth(startW + x - startX) + "px";
        };
        if (typeof doc.addEventListener === "function") {
          doc.addEventListener("mousemove", move);
          doc.addEventListener("mouseup", up);
        }
        if (win && typeof win.addEventListener === "function") win.addEventListener("blur", up);
      };
      bindings++;
    });
    return { ok: true, bindings, applied, saved };
  }
  root.ColWidths = Object.freeze({
    STORAGE_KEY,
    MIN_WIDTH,
    MAX_WIDTH,
    DEFAULT_WIDTHS,
    clampWidth,
    parseWidth,
    normalizeWidths,
    serializeWidths,
    loadWidths,
    saveWidths,
    clearWidths,
    applyWidths,
    bindColumnResize,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
