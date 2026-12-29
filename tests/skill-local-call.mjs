// Author: Ansel Chen
// 1.6.0 修复轮 F3/T301：MCP 自带 Skill 调用模型（P0 常驻索引 / P1 调用才显示）+ localCallable/callMode + archive/unarchive + batch API（临时 dataDir/project，不写宿主）。
import { mkdtempSync, mkdirSync, rmSync, cpSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import net from "node:net";
import { registerBuiltins, addSkill, approveSkill, getSkill, skillPaths, recordSync, retireSkill, setSkillEnabled, deleteSkill, copySkillAttachments, listSkillAttachments } from "../engine/skill-registry.mjs";
import { buildSkillIndex, skillIndexSnapshot, skillSearch, skillGet } from "../engine/skill-recall.mjs";
import { createDispatcher, TOOLS } from "../engine/mcp-core.mjs";
import { resolveProjectIdentity } from "../engine/project-identity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const W = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const root = mkdtempSync(join(tmpdir(), "am-skillcall-"));
const data = join(root, "data"), proj = join(root, "proj"), builtinRoot = join(root, "builtin");
mkdirSync(data, { recursive: true }); mkdirSync(proj, { recursive: true });
cpSync(join(W, "skills"), builtinRoot, { recursive: true });
registerBuiltins(data, builtinRoot);
const p1 = addSkill(data, { name: "ops-checklist", level: "p1", scope: "global", description: "运营巡检清单与发布前检查。", whenToUse: "用户要做发布检查或巡检清单时使用。", triggers: ["巡检清单", "发布检查"], body: "# ops checklist\n\n发布前逐项核对：口径、备份、回滚。\n" });
approveSkill(data, p1.id, { level: "p1", by: "user" });
const p2 = addSkill(data, { name: "ops-candidate", level: "p2", scope: "global", description: "候选技能测试。", whenToUse: "候选测试专用。", triggers: ["候选测试"], body: "# candidate\n\n候选正文。\n" });
const p0 = addSkill(data, { name: "p0-resident-test", level: "p0", scope: "global", description: "P0 常驻索引测试技能。", whenToUse: "常驻索引测试专用。", triggers: ["常驻测试甲", "常驻测试乙", "常驻测试丙"], evidence: ["证据一", "证据二", "证据三"], body: "# 常驻测试\n\n这是一个 P0 常驻索引测试技能。\n" });
approveSkill(data, p0.id, { level: "p0", evidence: ["证据一", "证据二", "证据三"], by: "user" });

// 1) P0 常驻索引：含 P0（内置+自建），不含 P1/P2
const idx = buildSkillIndex(data);
const idxLines = idx.split("\n").filter(Boolean);
const idxHasLine = (name) => idxLines.some((l) => l.includes("] " + name + " ") || l.endsWith("] " + name));
check("P0 常驻索引：含 P0 自建与内置，≤10 行/≤600 字符，不含 P1/P2", idx.includes("[agent-memory-skill-index]") && idxHasLine("p0-resident-test") && idxHasLine("grill-me") && !idxHasLine("ops-checklist") && !idxHasLine("local-memory") && idxLines.length <= 10 && idx.length <= 600, JSON.stringify({ lines: idxLines.length, chars: idx.length }));
const snap1 = skillIndexSnapshot(data);
const snap2 = skillIndexSnapshot(data);
check("skillIndexSnapshot 缓存：未变更时文本一致", snap1 === snap2 && snap1.includes("p0-resident-test"));

// 2) MCP 工具：memory_skill_recall / memory_skill_read（P1 按需返回卡片/正文）
const toolNames = TOOLS.map((t) => t.name);
check("MCP 工具清单含 memory_skill_recall / memory_skill_read（保留 skill_search/skill_get 兼容）", toolNames.includes("memory_skill_recall") && toolNames.includes("memory_skill_read") && toolNames.includes("skill_search") && toolNames.includes("skill_get"), toolNames.join(","));
const dispatcher = createDispatcher({ projectDir: proj, dataDir: data, agent: "test" });
const parseRes = (res) => { try { return JSON.parse(res.content[0].text); } catch { return null; } };
const mcpRecall = parseRes(await dispatcher.callTool("memory_skill_recall", { prompt: "巡检清单 发布检查 ops-checklist" }));
check("MCP memory_skill_recall：P1 按需返回卡片（含 score/card/callMode）", !!mcpRecall && Array.isArray(mcpRecall.items) && mcpRecall.items.some((x) => x.name === "ops-checklist" && x.level === 1 && x.callMode === "on-demand" && String(x.card || "").includes("[skill] ops-checklist (P1)")), JSON.stringify(mcpRecall && mcpRecall.items && mcpRecall.items.map((x) => x.name)));
const mcpRead = parseRes(await dispatcher.callTool("memory_skill_read", { name: "ops-checklist" }));
check("MCP memory_skill_read：P1 按需返回正文", !!mcpRead && mcpRead.ok === true && mcpRead.name === "ops-checklist" && String(mcpRead.text || "").includes("# ops checklist"), JSON.stringify(mcpRead && { ok: mcpRead.ok, name: mcpRead.name }));
const mcpMiss = parseRes(await dispatcher.callTool("memory_skill_read", { name: "nope-skill" }));
check("MCP memory_skill_read：不存在返回 SKILL_NOT_FOUND", !!mcpMiss && mcpMiss.ok === false && mcpMiss.code === "SKILL_NOT_FOUND", JSON.stringify(mcpMiss));

// 3) GUI 沙盘
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [join(W, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", data, "--project", proj, "--no-auth"], { stdio: "ignore", windowsHide: true });
const api = async (path, opts = {}) => {
  const headers = Object.assign({}, opts.body ? { "content-type": "application/json", origin: base } : {}, opts.headers || {});
  let r;
  try { r = await fetch(base + path, Object.assign({}, opts, { headers })); } catch { return { status: 0, json: null }; }
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
};
const post = (path, obj) => api(path, { method: "POST", body: JSON.stringify(obj) });
try {
  let ready = false;
  for (let i = 0; i < 80; i++) { const h = await api("/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
  check("GUI 沙盘启动（临时 dataDir/project）", ready, "port=" + port);
  if (ready) {
    const l0 = await api("/api/skill-registry?scope=global");
    const items = (l0.json && l0.json.items) || [];
    const ip1 = items.find((x) => x.name === "ops-checklist");
    const ip0 = items.find((x) => x.name === "p0-resident-test");
    check("GET /api/skill-registry：每项含 localCallable/callMode/callModeLabel/summary；P1 自检 ok、P0 callMode=resident", l0.status === 200 && items.length >= 3 && items.every((x) => x.localCallable && typeof x.localCallable.recall === "boolean" && typeof x.localCallable.get === "boolean" && typeof x.localCallable.ok === "boolean" && typeof x.callMode === "string" && typeof x.callModeLabel === "string" && typeof x.summary === "string") && !!ip1 && ip1.localCallable.ok === true && ip1.localCallable.recall === true && ip1.localCallable.get === true && ip1.callMode === "on-demand" && ip1.callModeLabel.includes("P1") && !!ip0 && ip0.callMode === "resident" && ip0.callModeLabel.includes("常驻") && ip0.localCallable.ok === true, JSON.stringify({ n: items.length, p1: ip1 && ip1.localCallable, p0: ip0 && ip0.callMode }));
    const lc = await api("/api/skill-registry?scope=global&candidates=1");
    const ic = ((lc.json && lc.json.items) || []).find((x) => x.name === "ops-candidate");
    check("候选 P2：localCallable.ok=false（recall/get 自检均 false）", !!ic && ic.status === "candidate" && !!ic.localCallable && ic.localCallable.ok === false && ic.localCallable.recall === false && ic.localCallable.get === false, JSON.stringify(ic && ic.localCallable));
    const rc = await api("/api/skill-recall?q=" + encodeURIComponent("巡检清单 发布检查 ops-checklist"));
    check("GET /api/skill-recall：按需返回 P1 卡片", rc.status === 200 && (rc.json.items || []).some((x) => x.name === "ops-checklist" && String(x.card || "").includes("[skill] ops-checklist (P1)")), JSON.stringify(rc.json && rc.json.items && rc.json.items.map((x) => x.name)));
    const gt = await api("/api/skill-registry/get?name=ops-checklist");
    check("GET /api/skill-registry/get：返回 P1 正文", gt.status === 200 && gt.json.item && String(gt.json.item.text || "").includes("# ops checklist"));

    // 4) 批量归档 P0 → tar.gz + _archive/index.json + 原目录移除 + 索引刷新
    const tarP0 = join(skillPaths(data).root, "_archive", "global", "general", "p0-resident-test.tar.gz");
    const arch = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["p0-resident-test"] });
    const ar = arch.json && arch.json.results && arch.json.results[0];
    const idxAfterArch = existsSync(join(skillPaths(data).archive, "index.json")) ? JSON.parse(readFileSync(join(skillPaths(data).archive, "index.json"), "utf8")) : { entries: [] };
    const entry0 = (idxAfterArch.entries || []).find((e) => e.name === "p0-resident-test");
    check("batch archive P0：tar.gz 落盘 _archive/global/general/<name>.tar.gz、原目录移除、registry retired", arch.status === 200 && arch.json.ok === true && arch.json.succeeded === 1 && !!ar && ar.ok === true && ar.archive === "_archive/global/general/p0-resident-test.tar.gz" && existsSync(tarP0) && !existsSync(join(skillPaths(data).root, "global", "p0-resident-test")) && !existsSync(join(skillPaths(data).root, "global", "p0", "SKILL.md")), JSON.stringify({ st: arch.status, ar }));
    check("_archive/index.json 含三级归档条目（host/tier1/category/name/at/sha256/level/triggers/description）", !!entry0 && entry0.host === "global" && entry0.tier1 === "global" && entry0.category === "general" && entry0.archive === "_archive/global/general/p0-resident-test.tar.gz" && /^[0-9a-f]{64}$/.test(String(entry0.sha256 || "")) && typeof entry0.at === "string" && Array.isArray(entry0.triggers) && typeof entry0.description === "string" && entry0.level === 0, JSON.stringify(entry0 && { host: entry0.host, cat: entry0.category, sha: entry0.sha256 && entry0.sha256.slice(0, 8) }));
    const idxAfter = buildSkillIndex(data);
    const snapAfter = skillIndexSnapshot(data);
    check("P0 归档后常驻索引刷新（buildSkillIndex 与 skillIndexSnapshot 不再含该 P0）", !idxAfter.includes("p0-resident-test") && !snapAfter.includes("p0-resident-test") && idxAfter.includes("grill-me"), JSON.stringify({ before: idx.includes("p0-resident-test"), after: idxAfter.includes("p0-resident-test") }));
    const ret = await api("/api/skill-registry?scope=global&retired=1");
    const retItem = ((ret.json && ret.json.items) || []).find((x) => x.name === "p0-resident-test");
    check("归档后 registry 条目为 retired 且 bodyPath 指向 tar.gz", !!retItem && retItem.status === "retired" && String(retItem.bodyPath || "").includes("_archive/global/general/"), JSON.stringify(retItem && { status: retItem.status, bodyPath: retItem.bodyPath }));

    // 5) 批量唤出 P0 → 恢复 active + 索引重新包含
    const un = await post("/api/skill-registry/batch", { confirm: true, action: "unarchive", ids: ["p0-resident-test"] });
    const ur = un.json && un.json.results && un.json.results[0];
    const idxAfterUn = buildSkillIndex(data);
    const idxJson2 = JSON.parse(readFileSync(join(skillPaths(data).archive, "index.json"), "utf8"));
    check("batch unarchive P0：原目录与正文恢复、status active、索引重新包含、tar 与 index 条目清理", un.status === 200 && un.json.ok === true && !!ur && ur.ok === true && existsSync(join(skillPaths(data).root, "global", "p0-resident-test", "SKILL.md")) && !existsSync(tarP0) && !(idxJson2.entries || []).some((e) => e.name === "p0-resident-test") && idxAfterUn.includes("p0-resident-test") && skillIndexSnapshot(data).includes("p0-resident-test"), JSON.stringify({ st: un.status, ur }));

    // 6) r4：disable/enable=ALM 库内开关（关闭后查询/召回/索引/get 查不到，不删文件，可再开）；delete=从 ALM 库删除
    const p0Dir = join(skillPaths(data).root, "global", "p0-resident-test", "SKILL.md");
    const p0Off = await post("/api/skill-registry/batch", { confirm: true, action: "disable", ids: ["p0-resident-test"] });
    const idxP0Off = buildSkillIndex(data);
    const recP0Off = parseRes(await dispatcher.callTool("memory_skill_recall", { prompt: "常驻测试甲 常驻测试乙 常驻测试丙 p0-resident-test" }));
    const p0On = await post("/api/skill-registry/batch", { confirm: true, action: "enable", ids: ["p0-resident-test"] });
    const idxP0On = buildSkillIndex(data);
    check("r4 开关 P0：关闭后不自动注入索引/查询查不到（文件保留），开启后恢复", p0Off.status === 200 && p0Off.json.ok === true && p0Off.json.results[0].enabled === false && existsSync(p0Dir) && !idxP0Off.includes("p0-resident-test") && !(recP0Off && (recP0Off.items || []).some((x) => x.name === "p0-resident-test")) && p0On.status === 200 && p0On.json.ok === true && p0On.json.results[0].enabled === true && idxP0On.includes("p0-resident-test"), JSON.stringify({ off: p0Off.json && p0Off.json.results, on: p0On.json && p0On.json.results }));

    const disP1 = await post("/api/skill-registry/batch", { confirm: true, action: "disable", ids: ["ops-checklist"] });
    const qClosed = skillSearch(data, "巡检清单 发布检查 ops-checklist", {});
    const recClosed = parseRes(await dispatcher.callTool("memory_skill_recall", { prompt: "巡检清单 发布检查 ops-checklist" }));
    const readClosed = parseRes(await dispatcher.callTool("memory_skill_read", { name: "ops-checklist" }));
    const getClosed = await api("/api/skill-registry/get?name=ops-checklist");
    const rcClosed = await api("/api/skill-recall?q=" + encodeURIComponent("巡检清单 发布检查 ops-checklist"));
    const adminClosed = await api("/api/skill-registry?scope=global");
    const adminItem = ((adminClosed.json && adminClosed.json.items) || []).find((x) => x.name === "ops-checklist");
    check("r4 开关 P1：关闭后 ALM 查询/召回/读取全查不到（skill_search/recall/get/read/API），管理列表可见 enabled=false，文件保留", disP1.status === 200 && disP1.json.ok === true && disP1.json.results[0].enabled === false && existsSync(join(skillPaths(data).root, "global", "ops-checklist", "SKILL.md")) && qClosed.every((x) => x.name !== "ops-checklist") && recClosed && (recClosed.items || []).every((x) => x.name !== "ops-checklist") && readClosed && readClosed.ok === false && readClosed.code === "SKILL_DISABLED" && getClosed.status === 200 && getClosed.json.item.enabled === false && (rcClosed.json.items || []).every((x) => x.name !== "ops-checklist") && !!adminItem && adminItem.enabled === false && adminItem.localCallable && adminItem.localCallable.ok === false, JSON.stringify({ dis: disP1.json && disP1.json.results, q: qClosed.map((x) => x.name), read: readClosed && readClosed.code, admin: adminItem && { enabled: adminItem.enabled, lc: adminItem.localCallable } }));
    const getClosedDir = skillGet(data, "ops-checklist");
    check("r4 skillGet 对已关闭条目返回 disabled（不返回正文/路径）", !!getClosedDir && getClosedDir.ok === false && getClosedDir.disabled === true && getClosedDir.text === undefined, JSON.stringify(getClosedDir));
    const enP1 = await post("/api/skill-registry/batch", { confirm: true, action: "enable", ids: ["ops-checklist"] });
    const qOpen = skillSearch(data, "巡检清单 发布检查 ops-checklist", {});
    const getOpen = await api("/api/skill-registry/get?name=ops-checklist");
    check("r4 开启恢复：enable 后查询/API 恢复命中（开关不动文件、不动宿主）", enP1.status === 200 && enP1.json.ok === true && enP1.json.results[0].enabled === true && qOpen.some((x) => x.name === "ops-checklist" && x.enabled === true) && getOpen.status === 200 && String(getOpen.json.item.text || "").includes("# ops checklist"), JSON.stringify(enP1.json && enP1.json.results));

    // 6b) r4：查询传导——库内目录 + 附件/脚本绝对路径 + callHint（技能目录含 scripts 附件）
    const attachDirSrc = join(root, "attach-src");
    mkdirSync(join(attachDirSrc, "scripts"), { recursive: true });
    mkdirSync(join(attachDirSrc, "references"), { recursive: true });
    mkdirSync(join(attachDirSrc, "__pycache__"), { recursive: true });
    writeFileSync(join(attachDirSrc, "SKILL.md"), "# watermark-like\n\n用法：python scripts/run.py add <file>\n", "utf8");
    writeFileSync(join(attachDirSrc, "scripts", "run.py"), "print('ok')\n", "utf8");
    writeFileSync(join(attachDirSrc, "references", "how.md"), "# how\n", "utf8");
    writeFileSync(join(attachDirSrc, "requirements.txt"), "pypdf\n", "utf8");
    writeFileSync(join(attachDirSrc, "__pycache__", "x.pyc"), "x", "utf8");
    const attachBody = readFileSync(join(attachDirSrc, "SKILL.md"), "utf8");
    const attach = addSkill(data, { name: "attach-skill", level: "p1", scope: "global", description: "带脚本附件的查询传导测试。", whenToUse: "脚本附件与调用传导测试专用。", triggers: ["附件检查", "脚本附件"], body: attachBody });
    approveSkill(data, attach.id, { level: "p1", by: "user" });
    const attList = listSkillAttachments(attachDirSrc);
    const attCopy = copySkillAttachments(data, getSkill(data, attach.id), attachDirSrc);
    const attFiles = ["scripts/run.py", "references/how.md", "requirements.txt"];
    const attExcluded = !attList.some((f) => f.rel.includes("SKILL.md") || f.rel.includes("__pycache__")) && !existsSync(join(skillPaths(data).root, "global", attach.id, "__pycache__"));
    const attSearch = skillSearch(data, "附件检查 脚本附件 带脚本附件", {});
    const attHit = attSearch.find((x) => x.name === "attach-skill");
    const attGet = skillGet(data, "attach-skill");
    const attApi = await api("/api/skill-registry/get?name=attach-skill");
    const attExpectDir = join(skillPaths(data).root, "global", attach.id);
    check("r4 附件收录：copySkillAttachments 复制 scripts/references/requirements 到库目录，跳过 SKILL.md/__pycache__", attList.some((f) => f.rel === "scripts/run.py") && attCopy.ok === true && attCopy.copied.length === 3 && attFiles.every((rel) => existsSync(join(attExpectDir, rel))) && attExcluded, JSON.stringify({ list: attList.map((f) => f.rel), copied: attCopy.copied }));
    check("r4 查询传导：skill_search 返回 skillDir/scripts(绝对路径)/callHint，正文仍不返回", !!attHit && attHit.enabled === true && attHit.text === undefined && attHit.skillDir && attHit.skillDir.toLowerCase() === attExpectDir.toLowerCase() && Array.isArray(attHit.scripts) && attHit.scripts.length === 1 && attHit.scripts[0].toLowerCase().endsWith(join("scripts", "run.py").toLowerCase()) && existsSync(attHit.scripts[0]) && String(attHit.callHint || "").includes("库内目录") && String(attHit.callHint || "").includes("memory_skill_read"), JSON.stringify(attHit && { dir: attHit.skillDir, scripts: attHit.scripts, hint: attHit.callHint }));
    check("r4 查询传导：skill_get / API get 同样返回 skillDir/scripts/callHint 且正文可读", attGet.ok === true && attGet.skillDir && attGet.scripts && attGet.scripts.length === 1 && String(attGet.callHint || "").includes("脚本") && attApi.status === 200 && attApi.json.item.skillDir && (attApi.json.item.scripts || []).length === 1 && attApi.json.item.enabled === true && String(attApi.json.item.callHint || "").includes("库内目录"), JSON.stringify({ get: { ok: attGet.ok, dir: attGet.skillDir, scripts: attGet.scripts }, api: attApi.json && attApi.json.item && { dir: attApi.json.item.skillDir, scripts: attApi.json.item.scripts } }));
    const recAtt = parseRes(await dispatcher.callTool("memory_skill_recall", { prompt: "附件检查 脚本附件 带脚本附件" }));
    const recAttItem = recAtt && (recAtt.items || []).find((x) => x.name === "attach-skill");
    check("r4 MCP memory_skill_recall：卡片/字段带库内目录与脚本路径", !!recAttItem && recAttItem.skillDir && (recAttItem.scripts || []).length === 1 && String(recAttItem.card || "").includes("库内目录") && String(recAttItem.card || "").includes("scripts"), JSON.stringify(recAttItem && { dir: recAttItem.skillDir, scripts: recAttItem.scripts }));
    const mcpSearch = parseRes(await dispatcher.callTool("skill_search", { query: "附件检查 脚本附件 带脚本附件" }));
    check("r4 MCP skill_search：返回元数据 + 传导字段（不返回正文）", !!mcpSearch && (mcpSearch.items || []).some((x) => x.name === "attach-skill" && x.text === undefined && x.skillDir && (x.scripts || []).length === 1 && String(x.callHint || "").includes("库内目录")), JSON.stringify(mcpSearch && mcpSearch.items && mcpSearch.items.map((x) => x.name)));

    // 6c) r4：delete=从 ALM 库目录+registry 移除（查不到、不可恢复；不动宿主）
    const delSkill = addSkill(data, { name: "ops-delete-me", level: "p1", scope: "global", description: "删除测试技能。", whenToUse: "删除测试专用。", triggers: ["删除测试技能"], body: "# delete me\n\n正文。\n" });
    approveSkill(data, delSkill.id, { level: "p1", by: "user" });
    const delDir = join(skillPaths(data).root, "global", delSkill.id);
    const del = await post("/api/skill-registry/batch", { confirm: true, action: "delete", ids: ["ops-delete-me"] });
    const qDel = skillSearch(data, "删除测试技能", {});
    const gDel = await api("/api/skill-registry/get?name=ops-delete-me");
    const lDel = await api("/api/skill-registry?scope=global&retired=1");
    const delRetired = ((lDel.json && lDel.json.items) || []).some((x) => x.name === "ops-delete-me");
    const delNoTar = !existsSync(join(skillPaths(data).root, "_archive", "global", "general", "ops-delete-me.tar.gz"));
    const delReg = JSON.parse(readFileSync(skillPaths(data).registry, "utf8"));
    check("r4 删除：从 ALM 库目录与 registry 移除、查询/取正文查不到、不进归档", del.status === 200 && del.json.ok === true && del.json.results[0].ok === true && del.json.results[0].deleted === true && !existsSync(delDir) && !delReg.items.some((x) => x.name === "ops-delete-me") && qDel.every((x) => x.name !== "ops-delete-me") && gDel.status === 404 && !delRetired && delNoTar, JSON.stringify({ del: del.json && del.json.results, dirGone: !existsSync(delDir) }));
    // 单条 delete 接口 + 已删除再查：skill_get 返回 SKILL_NOT_FOUND
    const del2Skill = addSkill(data, { name: "ops-delete-me2", level: "p1", scope: "global", description: "单条删除测试。", whenToUse: "单条删除测试专用。", triggers: ["单条删除测试"], body: "# delete me2\n\n正文。\n" });
    approveSkill(data, del2Skill.id, { level: "p1", by: "user" });
    const delOne = await post("/api/skill-registry/delete", { confirm: true, name: "ops-delete-me2", scope: "global" });
    const readDel = parseRes(await dispatcher.callTool("memory_skill_read", { name: "ops-delete-me" }));
    check("r4 单条 delete 接口 / 已删除条目 MCP 读取返回 SKILL_NOT_FOUND", delOne.status === 200 && delOne.json.ok === true && delOne.json.deleted === true && !existsSync(join(skillPaths(data).root, "global", del2Skill.id)) && readDel && readDel.ok === false && readDel.code === "SKILL_NOT_FOUND", JSON.stringify({ one: delOne.json && { ok: delOne.json.ok, deleted: delOne.json.deleted }, read: readDel && readDel.code }));
    const enErr = await post("/api/skill-registry/enable", { confirm: true, name: "ops-delete-me", scope: "global" });
    check("r4 已删除条目不能再开关（400 找不到）", enErr.status === 400, String(enErr.status));

    // 7) 批量 approve/reject 沿用单条语义
    const ap = await post("/api/skill-registry/batch", { confirm: true, action: "approve", ids: ["ops-candidate"] });
    const gC = await api("/api/skill-registry/get?name=ops-candidate");
    const p2b = addSkill(data, { name: "ops-reject-me", level: "p2", scope: "global", description: "待拒绝候选。", whenToUse: "拒绝测试专用。", triggers: ["拒绝测试"], body: "# reject me\n\n正文。\n" });
    const rj = await post("/api/skill-registry/batch", { confirm: true, action: "reject", ids: ["ops-reject-me"] });
    const lr = await api("/api/skill-registry?scope=global&candidates=1&retired=1");
    const rjItem = ((lr.json && lr.json.items) || []).find((x) => x.name === "ops-reject-me");
    check("batch approve（候选→P1 active）/ reject（候选→rejected）沿用单条语义", ap.status === 200 && ap.json.ok === true && gC.status === 200 && gC.json.item.level === 1 && rj.status === 200 && rj.json.ok === true && (!rjItem || rjItem.status === "rejected"), JSON.stringify({ ap: ap.json && ap.json.results, rj: rj.json && rj.json.results }));

    // P2-1：目录名与 id 不一致的旧布局：归档 tar 顶层统一为 <id>，唤出按原目录恢复
    const legacyDirSkill = addSkill(data, { name: "legacy-dir-skill", level: "p1", scope: "global", description: "目录名与 id 不一致测试。", whenToUse: "目录布局测试专用。", triggers: ["目录布局测试"], body: "# legacy dir\n\n目录名不等于 id 的旧布局。\n" });
    approveSkill(data, legacyDirSkill.id, { level: "p1", by: "user" });
    {
      const regFile = skillPaths(data).registry;
      const regObj = JSON.parse(readFileSync(regFile, "utf8"));
      const it = regObj.items.find((x) => x.id === legacyDirSkill.id);
      renameSync(join(skillPaths(data).root, "global", legacyDirSkill.id), join(skillPaths(data).root, "global", "legacy-dir-name"));
      it.id = "legacy-dir-id";
      it.bodyPath = "global/legacy-dir-name/SKILL.md";
      writeFileSync(regFile, JSON.stringify(regObj, null, 2), "utf8");
    }
    const archL = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["legacy-dir-skill"] });
    const tarL = join(skillPaths(data).root, "_archive", "global", "general", "legacy-dir-skill.tar.gz");
    const tarLExists = existsSync(tarL);
    const dirGoneL = !existsSync(join(skillPaths(data).root, "global", "legacy-dir-name"));
    const unL = await post("/api/skill-registry/batch", { confirm: true, action: "unarchive", ids: ["legacy-dir-skill"] });
    const lDirBack = join(skillPaths(data).root, "global", "legacy-dir-name", "SKILL.md");
    check("P2-1：目录名≠id 的技能归档（tar 顶层统一 <id>）并唤出回原目录", archL.status === 200 && archL.json.ok === true && tarLExists && dirGoneL && unL.status === 200 && unL.json.ok === true && existsSync(lDirBack) && readFileSync(lDirBack, "utf8").includes("# legacy dir"), JSON.stringify({ arch: archL.json && archL.json.results, un: unL.json && unL.json.results }));

    // P2-6：内置 P0（registerBuiltins 已复制到 dataDir/skills/global/<id>）可归档并可唤出，索引刷新/恢复
    const archG = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["grill-me"] });
    const tarG = join(skillPaths(data).root, "_archive", "global", "general", "grill-me.tar.gz");
    const tarGExists = existsSync(tarG);
    const dirGoneG = !existsSync(join(skillPaths(data).root, "global", "grill-me"));
    const idxAfterG = buildSkillIndex(data);
    const unG = await post("/api/skill-registry/batch", { confirm: true, action: "unarchive", ids: ["grill-me"] });
    const idxAfterG2 = buildSkillIndex(data);
    check("P2-6：内置 P0 归档（tar + 原目录移除 + 索引不含）与唤出（恢复 + 索引含）", archG.status === 200 && archG.json.ok === true && tarGExists && dirGoneG && !idxAfterG.includes("grill-me") && unG.status === 200 && unG.json.ok === true && existsSync(join(skillPaths(data).root, "global", "grill-me", "SKILL.md")) && idxAfterG2.includes("grill-me"), JSON.stringify({ arch: archG.json && archG.json.results, un: unG.json && unG.json.results }));

    // category 非法值：归一到 general（不落恶意路径），可正常唤出
    const archCat = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["ops-checklist"], category: "../evil/cat" });
    const catFile = join(skillPaths(data).root, "_archive", "global", "general", "ops-checklist.tar.gz");
    const catRes = archCat.json && archCat.json.results && archCat.json.results[0];
    const catFileExists = existsSync(catFile);
    const evilGone = !existsSync(join(skillPaths(data).root, "_archive", "evil"));
    const unCat = await post("/api/skill-registry/batch", { confirm: true, action: "unarchive", ids: ["ops-checklist"] });
    check("P2-8/category 非法值：归一到 general（不落恶意路径），可正常唤出", archCat.status === 200 && archCat.json.ok === true && catRes.category === "general" && catRes.archive === "_archive/global/general/ops-checklist.tar.gz" && catFileExists && evilGone && unCat.status === 200 && unCat.json.ok === true && existsSync(join(skillPaths(data).root, "global", "ops-checklist", "SKILL.md")), JSON.stringify({ cat: catRes && catRes.category, archive: catRes && catRes.archive }));

    // P2-8：项目级技能归档再唤出（恢复 projects/<pid>/<id>/SKILL.md 与 project 状态）
    const pjPid = resolveProjectIdentity(proj, { dataDir: data }).pid;
    const pjSkill = addSkill(data, { name: "proj-skill-test", level: "p1", scope: "project", projectId: pjPid, description: "项目级归档测试。", whenToUse: "项目级归档与唤出测试专用。", triggers: ["项目归档测试"], body: "# proj skill\n\n项目级正文。\n" });
    approveSkill(data, pjSkill.id, { level: "p1", projectId: pjPid, by: "user" });
    const pjList0 = await api("/api/skill-registry?scope=project&projectId=" + encodeURIComponent(pjPid));
    const archPj = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["proj-skill-test"] });
    const tarPj = join(skillPaths(data).root, "_archive", "global", "general", "proj-skill-test.tar.gz");
    const tarPjExists = existsSync(tarPj);
    const pjDirGone = !existsSync(join(skillPaths(data).root, "projects", pjPid, pjSkill.id));
    const pjList1 = await api("/api/skill-registry?scope=project&projectId=" + encodeURIComponent(pjPid) + "&retired=1");
    const unPj = await post("/api/skill-registry/batch", { confirm: true, action: "unarchive", ids: ["proj-skill-test"] });
    const pjFile = join(skillPaths(data).root, "projects", pjPid, pjSkill.id, "SKILL.md");
    const pjList2 = await api("/api/skill-registry?scope=project&projectId=" + encodeURIComponent(pjPid));
    check("P2-8：项目级技能归档（tar + projects 目录移除 + retired）与唤出（projects 原路径恢复 active）", pjList0.status === 200 && (pjList0.json.items || []).some((x) => x.name === "proj-skill-test" && x.status === "active") && archPj.status === 200 && archPj.json.ok === true && tarPjExists && pjDirGone && (pjList1.json.items || []).some((x) => x.name === "proj-skill-test" && x.status === "retired") && unPj.status === 200 && unPj.json.ok === true && existsSync(pjFile) && readFileSync(pjFile, "utf8").includes("# proj skill") && (pjList2.json.items || []).some((x) => x.name === "proj-skill-test" && x.status === "active"), JSON.stringify({ pid: pjPid, arch: archPj.json && archPj.json.results, un: unPj.json && unPj.json.results }));

    // P2-8：同名歧义（归档后重新添加同名）→ 批量按名称操作报歧义，逐条失败
    const dup1 = addSkill(data, { name: "dup-skill-test", level: "p1", scope: "global", description: "同名歧义测试一。", whenToUse: "同名歧义测试专用。", triggers: ["同名歧义测试"], body: "# dup one\n\n第一版。\n" });
    approveSkill(data, dup1.id, { level: "p1", by: "user" });
    const dupArch = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["dup-skill-test"] });
    const dup2 = addSkill(data, { name: "dup-skill-test", level: "p2", scope: "global", description: "同名歧义测试二。", whenToUse: "同名歧义测试专用。", triggers: ["同名歧义测试"], body: "# dup two\n\n第二版。\n" });
    const dupRej = await post("/api/skill-registry/batch", { confirm: true, action: "reject", ids: ["dup-skill-test"] });
    const dupRes = dupRej.json && dupRej.json.results && dupRej.json.results[0];
    check("P2-8：同名歧义（retired + active/candidate 同名）按名称批量操作逐条报错不误伤", dupArch.status === 200 && dupArch.json.ok === true && !!dup2 && dupRej.status === 200 && dupRej.json.ok === false && !!dupRes && dupRes.ok === false && String(dupRes.error || "").includes("同名歧义"), JSON.stringify(dupRes));

    // P2-7：归档前宿主同步副本未能移除（skipped）→ 中止归档，不产生孤儿/不产生 tar
    const fakeDir = join(root, "fakehost", "sync-safety-test");
    mkdirSync(fakeDir, { recursive: true });
    const fakeFile = join(fakeDir, "SKILL.md");
    writeFileSync(fakeFile, "# 用户手改副本（无受管标记）\n", "utf8");
    const syncSafety = addSkill(data, { name: "sync-safety-test", level: "p1", scope: "global", description: "同步校验测试。", whenToUse: "同步校验测试专用。", triggers: ["同步校验测试"], body: "# sync safety\n\n同步校验。\n" });
    approveSkill(data, syncSafety.id, { level: "p1", by: "user" });
    recordSync(data, syncSafety.id, { host: "testhost", path: fakeFile });
    const archBlocked = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["sync-safety-test"] });
    const blockedRes = archBlocked.json && archBlocked.json.results && archBlocked.json.results[0];
    const tarBlocked = join(skillPaths(data).root, "_archive", "global", "general", "sync-safety-test.tar.gz");
    const getBlocked = await api("/api/skill-registry/get?name=sync-safety-test");
    check("P2-7：宿主副本未移除（无受管标记→skipped）时中止归档，技能保持 active 且无 tar", archBlocked.status === 200 && archBlocked.json.ok === false && !!blockedRes && blockedRes.ok === false && String(blockedRes.error || "").includes("宿主同步副本未能移除") && !existsSync(tarBlocked) && getBlocked.status === 200 && getBlocked.json.item && getBlocked.json.item.status === "active", JSON.stringify(blockedRes));
    {
      const regFile = skillPaths(data).registry;
      const regObj = JSON.parse(readFileSync(regFile, "utf8"));
      const it = regObj.items.find((x) => x.id === syncSafety.id);
      it.sync = {};
      writeFileSync(regFile, JSON.stringify(regObj, null, 2), "utf8");
    }
    const archOk = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["sync-safety-test"] });
    check("P2-7：清除同步记录后归档正常成功", archOk.status === 200 && archOk.json.ok === true && existsSync(tarBlocked), JSON.stringify(archOk.json && archOk.json.results));

    // P2-8：批量 sync/unsync 分发路径（retired 项 sync 直接拒绝不写宿主；沙盘专属名 unsync 返回结构）
    const syncRetired = await post("/api/skill-registry/batch", { confirm: true, action: "sync", ids: ["sync-safety-test"] });
    const sr = syncRetired.json && syncRetired.json.results && syncRetired.json.results[0];
    const unsyncRetired = await post("/api/skill-registry/batch", { confirm: true, action: "unsync", ids: ["sync-safety-test"] });
    const unsyncRes = unsyncRetired.json && unsyncRetired.json.results && unsyncRetired.json.results[0];
    check("P2-8：批量 sync（retired 项拒绝，不写宿主）/ unsync（返回 removed/skipped 结构）路径", syncRetired.status === 200 && syncRetired.json.ok === false && !!sr && sr.ok === false && String(sr.error || "").includes("不可同步") && unsyncRetired.status === 200 && unsyncRetired.json.ok === true && !!unsyncRes && unsyncRes.ok === true && Array.isArray(unsyncRes.removed) && unsyncRes.removed.length === 0 && Array.isArray(unsyncRes.skipped), JSON.stringify({ sync: sr, unsync: unsyncRes }));

    // P2-3：旧 retireSkill（_archive/<id>/vN/SKILL.md 无 index 条目）也能通过唤出恢复
    const legacyRet = addSkill(data, { name: "legacy-retire-test", level: "p1", scope: "global", description: "旧式退役恢复测试。", whenToUse: "旧式退役恢复测试专用。", triggers: ["旧式退役测试"], body: "# legacy retire\n\n旧式退役正文。\n" });
    approveSkill(data, legacyRet.id, { level: "p1", by: "user" });
    retireSkill(data, legacyRet.id);
    const legacyArchived = !existsSync(join(skillPaths(data).root, "global", legacyRet.id, "SKILL.md")) && existsSync(join(skillPaths(data).root, "_archive", legacyRet.id, "v1", "SKILL.md"));
    const unLegacy = await post("/api/skill-registry/batch", { confirm: true, action: "unarchive", ids: ["legacy-retire-test"] });
    const legacyBack = join(skillPaths(data).root, "global", legacyRet.id, "SKILL.md");
    const legacyMoved = !existsSync(join(skillPaths(data).root, "_archive", legacyRet.id));
    check("P2-3：旧式 retireSkill 条目 batch unarchive 恢复 active（旧 _archive/<id> 移入 _legacy-restored）", legacyArchived && unLegacy.status === 200 && unLegacy.json.ok === true && unLegacy.json.results[0].ok === true && existsSync(legacyBack) && readFileSync(legacyBack, "utf8").includes("# legacy retire") && legacyMoved, JSON.stringify({ archived: legacyArchived, res: unLegacy.json && unLegacy.json.results }));

    // 8) 非法参数与路径名拒绝（不写 _archive 外文件）
    const badC = await post("/api/skill-registry/batch", { action: "archive", ids: ["ops-checklist"] });
    const badA = await post("/api/skill-registry/batch", { confirm: true, action: "explode", ids: ["ops-checklist"] });
    const badE = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: [] });
    const badP = await post("/api/skill-registry/batch", { confirm: true, action: "archive", ids: ["../evil", "global/ops-checklist", "no-such-skill"] });
    const pRes = (badP.json && badP.json.results) || [];
    check("batch 非法请求：缺 confirm/未知 action/空 ids → 400；路径名/不存在名逐条失败且不落归档", badC.status === 400 && badA.status === 400 && badE.status === 400 && badP.status === 200 && badP.json.ok === false && pRes.length === 3 && pRes.every((x) => x.ok === false) && !existsSync(join(skillPaths(data).archive, "global", "general", "evil.tar.gz")) && !existsSync(join(skillPaths(data).archive, "global", "general", "..", "evil.tar.gz")), JSON.stringify({ c: badC.status, a: badA.status, e: badE.status, p: badP.status, pRes: pRes.map((x) => ({ id: x.id, ok: x.ok })) }));
  }
} finally {
  try { child.kill(); } catch {}
  await sleep(200);
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "SKILL LOCAL CALL OK" : "SKILL LOCAL CALL FAIL " + fail);
process.exitCode = fail ? 1 : 0;


