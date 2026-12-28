// Author: Ansel · Chen
// 1.6.0-fixed-r2 T201：首屏并行请求 + 骨架屏 + 错误重试 + 10s 总超时 定向测试。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const app = readFileSync(path.join(ROOT, "gui", "app.js"), "utf8");
const html = readFileSync(path.join(ROOT, "gui", "index.html"), "utf8");
const css = readFileSync(path.join(ROOT, "gui", "style.css"), "utf8");
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};

check("index.html 含骨架行、首屏错误框与重试按钮", (html.match(/class="skeleton-row"/g) || []).length >= 6 && html.includes('id="firstScreenError"') && html.includes('id="firstScreenRetry"') && html.includes("首屏加载失败"), "");
check("style.css 含骨架闪烁与首屏错误态样式", css.includes(".first-screen-error") && css.includes(".sk-line") && css.includes("@keyframes sk-shimmer") && css.includes(".first-screen-loading"), "");
check("app.js 默认 10s 总超时与错误重试绑定", app.includes("const FIRST_SCREEN_TIMEOUT_MS = 10000;") && app.includes('firstRetry.addEventListener("click"') && app.includes("loadFirstScreen();") && app.includes("首屏加载失败：") && app.includes("可点击重试"), "");
check("app.js 首屏并行加载（runtime/projects/stats/rows 均 strict）", /Promise\.all\(\[\s*loadRuntime\(\{ strict: true \}\),\s*loadProjects\(\{ strict: true \}\),\s*loadStats\(\{ strict: true \}\),\s*loadRows\(\{ strict: true \}\),\s*\]\)/.test(app) && app.includes("Promise.race"), "");
check("app.js 冷读不阻塞首屏（位于首屏 Promise.all 外）", (() => { const seg = app.slice(app.indexOf("T201-FIRST-SCREEN-BEGIN"), app.indexOf("T201-FIRST-SCREEN-END")); const all = seg.slice(seg.indexOf("Promise.all(["), seg.indexOf("]),\n      timeoutPromise")); const cold = seg.indexOf("loadColdread();"); return cold > seg.indexOf("timeoutPromise") && !all.includes("loadColdread"); })(), "");
check("app.js api 支持 timeoutMs/AbortController/外部首屏 signal", app.includes("opts.timeoutMs") && app.includes("new AbortController()") && app.includes("opts.firstScreen && state.firstScreenSignal") && app.includes('e.name === "AbortError"') && app.includes("delete fetchOpts.timeoutMs") && app.includes("fetchOpts.signal = fetchSignal"), "");

const m = app.match(/\/\/ T201-FIRST-SCREEN-BEGIN[\s\S]*?\/\/ T201-FIRST-SCREEN-END/);
check("可提取首屏函数段用于行为测试", !!m, m ? String(m[0].length) : "missing");
if (m) {
  const code = m[0];
  let impl = {};
  const calls = [];
  const loaders = {
    loadRuntime: (o) => impl.runtime(o),
    loadProjects: (o) => impl.projects(o),
    loadStats: (o) => impl.stats(o),
    loadRows: (o) => impl.rows(o),
    loadColdread: () => { calls.push("cold"); return Promise.resolve(); },
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const state = { firstScreenSignal: null, firstScreenLoading: false };
  const els = { firstScreenError: { hidden: true }, firstScreenErrorMsg: { textContent: "" }, rows: { innerHTML: "" } };
  const classes = new Set();
  const document = {
    body: { classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)), contains: (x) => classes.has(x) } },
    getElementById: (id) => els[id] || null,
  };
  const factory = new Function("state", "document", "esc", ...Object.keys(loaders), code + "\nreturn { loadFirstScreen, skeletonRowsHtml, FIRST_SCREEN_TIMEOUT_MS };");
  const mod = factory(state, document, esc, loaders.loadRuntime, loaders.loadProjects, loaders.loadStats, loaders.loadRows, loaders.loadColdread);
  check("默认超时常量=10000ms；skeletonRowsHtml 生成 6 骨架行", mod.FIRST_SCREEN_TIMEOUT_MS === 10000 && (mod.skeletonRowsHtml().match(/skeleton-row/g) || []).length === 6, String(mod.FIRST_SCREEN_TIMEOUT_MS));

  const delay = (ms, name) => new Promise((res) => setTimeout(() => { calls.push("done:" + name); res(); }, ms));
  impl = {
    runtime: (o) => { calls.push("start:runtime:" + (o && o.strict === true)); return delay(80, "runtime"); },
    projects: (o) => { calls.push("start:projects:" + (o && o.strict === true)); return delay(80, "projects"); },
    stats: (o) => { calls.push("start:stats:" + (o && o.strict === true)); return delay(80, "stats"); },
    rows: (o) => { calls.push("start:rows:" + (o && o.strict === true)); return delay(80, "rows"); },
  };
  const t0 = Date.now();
  const ok1 = await mod.loadFirstScreen({ timeoutMs: 1000 });
  const elapsed1 = Date.now() - t0;
  check("首屏成功：四项并行启动、全部 strict、<200ms 完成（串行需 ≥320ms）", ok1 === true && elapsed1 < 200 && ["runtime", "projects", "stats", "rows"].every((n) => calls.includes("start:" + n + ":true")) && calls.includes("cold") && els.firstScreenError.hidden === true && !classes.has("first-screen-loading") && !classes.has("first-screen-failed"), JSON.stringify({ elapsed1, calls }));

  impl = {
    runtime: () => Promise.resolve(),
    projects: () => Promise.resolve(),
    stats: () => Promise.reject(new Error("HTTP 500")),
    rows: () => Promise.resolve(),
  };
  const ok2 = await mod.loadFirstScreen({ timeoutMs: 500 });
  check("首屏失败显示错误态与重试文案（不白屏）", ok2 === false && els.firstScreenError.hidden === false && els.firstScreenErrorMsg.textContent.includes("HTTP 500") && els.firstScreenErrorMsg.textContent.includes("可点击重试") && els.rows.innerHTML.includes("首屏加载失败") && classes.has("first-screen-failed") && !classes.has("first-screen-loading"), JSON.stringify({ msg: els.firstScreenErrorMsg.textContent }));
  impl = {
    runtime: () => Promise.resolve(),
    projects: () => Promise.resolve(),
    stats: () => Promise.resolve(),
    rows: () => Promise.resolve(),
  };
  const ok3 = await mod.loadFirstScreen({ timeoutMs: 500 });
  check("失败后重试成功清除错误态", ok3 === true && els.firstScreenError.hidden === true && !classes.has("first-screen-failed") && state.firstScreenLoading === false, JSON.stringify({ hidden: els.firstScreenError.hidden, classes: [...classes] }));

  const never = () => new Promise(() => {});
  impl = { runtime: never, projects: never, stats: never, rows: never };
  const t1 = Date.now();
  const ok4 = await mod.loadFirstScreen({ timeoutMs: 40 });
  const elapsed4 = Date.now() - t1;
  check("10s 总超时机制：超时返回失败并显示超时错误（测试用 40ms）", ok4 === false && elapsed4 < 500 && els.firstScreenError.hidden === false && els.firstScreenErrorMsg.textContent.includes("首屏加载超时") && classes.has("first-screen-failed"), JSON.stringify({ elapsed4, msg: els.firstScreenErrorMsg.textContent }));
}

console.log("\nFIRST SCREEN OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
