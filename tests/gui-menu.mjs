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
check("卡片自适应高度不裁切", /\.mcp-card\s*\{[^}]*min-height:\s*196px[^}]*height:\s*auto[^}]*overflow:\s*visible/s.test(css) && /grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(300px,\s*1fr\)\)/.test(css) && /\.mcp-card-ft\s*\{[^}]*flex-wrap:\s*wrap/.test(css));
check("服务端 toggle/update/refresh 路由", server.includes('"/api/mcp-plugins/toggle"') && server.includes('"/api/mcp-plugins/update"') && server.includes('"/api/mcp-plugins/refresh"'));
check("GitHub 最新版入口/单一函数/三条路由", app.includes("mcpGithubBtn") && app.includes("openGithubLatestPanel") && app.includes("mcpGhInstall") && server.includes('"/api/mcp-plugins/github/latest"') && server.includes('"/api/mcp-plugins/github/install"') && server.includes("github\\/jobs\\/"));
check("MCP v1.4 GUI 标准握手/降级禁用/风险提示/详情 tabs", app.includes("/api/mcp-plugins/capabilities") && app.includes("standardVersion") && app.includes("productVersion") && app.includes("features.pauseResume") && app.includes("暂停/恢复不可用（降级）") && app.includes("legacy_degraded（carryOverOnly）") && app.includes("只保证不再派发新任务，在途任务可能丢失") && app.includes("集成已暂停（integrationSuspended）") && app.includes('data-mcp-act="detail"') && app.includes("data-mcp-tab") && ["概览", "健康", "工具", "准入记录", "日志"].every((s) => app.includes(s)) && app.includes("/admission") && app.includes("/tickets") && app.includes("/tools"));
check("Node 治理 restart-blocked/hard-warn 横幅与配置提示", app.includes("restart-blocked") && app.includes("nodeMemorySoftMB") && app.includes("nodeMemoryHardMB") && app.includes("Node 后端内存重启风暴保护") && app.includes("hard-warn") && app.includes("warn-only 仅告警模式") && app.includes("nodeMemoryRestartMode"));
check("GitHub 下载≠可运行/二次确认文案", app.includes("下载 ≠ 可运行") && app.includes("mcpGhAck"));
check("P0 候选并入合并单表：四类条目与精简详情表（基本信息/条款与依据/冲突对比/操作与 CLI）", ["待确认候选", "已隔离候选", "基本信息", "条款与依据", "评分 / 门槛 / 引用数", "隔离原因", "冲突分析", "冲突对比", "操作与 CLI 等价命令", "前 → 后", "data-mv-detail", "data-mv-all"].every((s) => app.includes(s)));
const aside = html.slice(html.indexOf('<aside class="right">'), html.indexOf("</aside>", html.indexOf('<aside class="right">')));
check("垃圾清理模板不再位于记忆右栏", !aside.includes('id="sweepCard"'));
check("无旧 MCP 插件管理分支残留", !app.includes('name === "MCP 插件管理"'));
console.log(fail ? "\nGUI MENU FAIL " + fail : "\nGUI MENU OK");
process.exit(fail ? 1 : 0);
