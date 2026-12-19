// 1.5.11：五导航 / 系统 5 Tab / 日志 2 Tab / MCP 卡片首页静态契约。
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
check("卡片固定 304x196", /\.mcp-card\s*\{[^}]*width:\s*304px[^}]*height:\s*196px/s.test(css) && /grid-template-columns:\s*repeat\(auto-fill,\s*304px\)/.test(css));
check("服务端 toggle/update/refresh 路由", server.includes('"/api/mcp-plugins/toggle"') && server.includes('"/api/mcp-plugins/update"') && server.includes('"/api/mcp-plugins/refresh"'));
check("GitHub 最新版入口/单一函数/三条路由", app.includes("mcpGithubBtn") && app.includes("openGithubLatestPanel") && app.includes("mcpGhInstall") && server.includes('"/api/mcp-plugins/github/latest"') && server.includes('"/api/mcp-plugins/github/install"') && server.includes("github\\/jobs\\/"));
check("GitHub 下载≠可运行/二次确认文案", app.includes("下载 ≠ 可运行") && app.includes("mcpGhAck"));
check("P0 候选并入合并单表：待确认/隔离候选行与展开详情表含内容/隔离原因/冲突匹配/前后对比/冲突分析", app.includes("待确认候选") && app.includes("已隔离候选") && app.includes("条款清单表") && app.includes("评分与隔离表") && app.includes("隔离原因") && app.includes("冲突对象表") && app.includes("来源引用表") && app.includes("前 → 后表") && app.includes("冲突汇总表与判定口径") && app.includes("来源 / 引用") && app.includes("冲突分析") && app.includes("已隔离") && app.includes("data-mv-detail") && app.includes("data-mv-all"));
const aside = html.slice(html.indexOf('<aside class="right">'), html.indexOf("</aside>", html.indexOf('<aside class="right">')));
check("垃圾清理模板不再位于记忆右栏", !aside.includes('id="sweepCard"'));
check("无旧 MCP 插件管理分支残留", !app.includes('name === "MCP 插件管理"'));
console.log(fail ? "\nGUI MENU FAIL " + fail : "\nGUI MENU OK");
process.exit(fail ? 1 : 0);
