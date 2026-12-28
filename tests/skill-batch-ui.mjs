// Author: Ansel Chen
// 1.6.0 修复轮 F3/T301：Skill 页卡片化 + checkbox/全选/反选/已选 N + 批量下拉 + P0 常驻/P1 本地可调用徽章（静态 UI 断言）。
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const app = readFileSync(join(HERE, "..", "gui", "app.js"), "utf8");
// 1.6.0-fixed-r2 M5 T502：卡片网格容器抽到 gui/skill-layout.js（renderSkillLocalLayout），静态断言合并检查两文件
const layout = readFileSync(join(HERE, "..", "gui", "skill-layout.js"), "utf8");
const skillUi = app + "\n" + layout;

check("Skill 页卡片网格与卡片容器（renderSkillLibrary 重写；T502 起卡片网格由 gui/skill-layout.js 渲染）", skillUi.includes("skill-cards") && app.includes("skill-card") && app.includes("renderSkillLibrary"));
check("卡片 checkbox + 全选 + 反选 + 已选 N", app.includes('type="checkbox"') && app.includes('class="skill-check"') && app.includes('id="libSelAll"') && app.includes('id="libSelInv"') && app.includes('id="libSelCount"') && app.includes("已选 "));
check("批量下拉含启停/同步/取消同步/归档/删除/批准/拒绝 + 执行按钮调用 batch API", ['id="libBulkAct"', 'value="enable"', 'value="disable"', 'value="sync"', 'value="unsync"', 'value="archive"', 'value="delete"', 'value="approve"', 'value="reject"', 'id="libBulkGo"', "/api/skill-registry/batch"].every((s) => app.includes(s)));
check("P0 常驻 / P1 本地可调用徽章（callModeLabel + localCallable）", app.includes("callModeLabel") && app.includes("localCallable") && app.includes("P0 常驻") && app.includes("P1 本地可调用") && app.includes("按需"));
check("卡片操作菜单：预览/编辑/批准/拒绝/同步/强制同步/取消同步/退役/归档/唤出", ['data-act="preview">预览</button>', 'data-act="edit">编辑</button>', 'data-act="approve">批准</button>', 'data-act="reject">拒绝</button>', 'data-act="sync">同步</button>', 'data-act="forceSync">强制同步', 'data-act="unsync">取消同步</button>', 'data-act="retire">退役</button>', 'data-act="archive">归档</button>', 'data-act="unarchive">唤出</button>'].every((s) => app.includes(s)));
check("搜索 + 等级 + 状态过滤 + 作用域/候选 Tab", ['id="libQ"', 'id="libLevel"', 'id="libStatus"', 'data-scope="global"', 'data-scope="project"', 'data-cand="1"'].every((s) => app.includes(s)));
check("界面文案说明 P0 常驻/P1 按需调用（MCP memory_skill_recall/read）", app.includes("P0 常驻") && app.includes("memory_skill_recall") && app.includes("memory_skill_read"));

// DOM 回执（GLM F3 P2-8）：抽取 app.js 顶层 skillBadgeHtml 在沙盘执行，验证 P0 不会被标成 P1、P1 本地可调用、候选按需。
const badgeStart = app.indexOf("function skillBadgeHtml(x) {");
const badgeEnd = badgeStart >= 0 ? app.indexOf("\n}", badgeStart) : -1;
const badgeSrc = badgeStart >= 0 && badgeEnd > badgeStart ? app.slice(badgeStart, badgeEnd + 2) : "";
const escFn = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
let badgeFn = null;
try {
  badgeFn = new Function("esc", badgeSrc + "\nreturn skillBadgeHtml;")(escFn);
} catch {}
const outP0 = badgeFn ? badgeFn({ level: 0, scope: "global", status: "active", callMode: "resident", callModeLabel: "P0 常驻", localCallable: { recall: true, get: true, ok: true } }) : "";
const outP1 = badgeFn ? badgeFn({ level: 1, scope: "global", status: "active", callMode: "on-demand", callModeLabel: "P1 按需", localCallable: { recall: true, get: true, ok: true } }) : "";
const outP2 = badgeFn ? badgeFn({ level: 2, scope: "global", status: "candidate", callMode: "on-demand", callModeLabel: "P2 按需", localCallable: { recall: false, get: false, ok: false } }) : "";
console.log("DOM 回执 :: " + JSON.stringify({ outP0, outP1, outP2 }));
check("DOM 回执：skillBadgeHtml 逻辑（P0 常驻不出现 P1 字样 / P1 本地可调用 / 候选按需）", !!badgeFn && outP0.includes("P0 常驻") && !outP0.includes("P1 本地可调用") && outP1.includes("P1 本地可调用") && !outP1.includes("P0 常驻") && outP2.includes("P2 按需") && !outP2.includes("P1 本地可调用") && !outP2.includes("P0 常驻"));

console.log(fail === 0 ? "SKILL BATCH UI OK" : "SKILL BATCH UI FAIL " + fail);
process.exitCode = fail ? 1 : 0;
