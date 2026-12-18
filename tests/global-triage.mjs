// 1.5.12 B 方案：GUI 全局非 P0 清单（/api/global-triage + 升 P0）、全局只留 P0 写入防护（GUI/MCP/CLI）、0–6 校验。
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { openMemory } from "../engine/memory-engine.mjs";
import { createDispatcher } from "../engine/mcp-core.mjs";

let pass = 0;
let fail = 0;
const failNames = [];
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else {
    fail++;
    failNames.push(name + (detail ? " :: " + String(detail).slice(0, 200) : ""));
  }
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "am-globaltriage-"));
const data = join(root, "data");
const proj = join(root, "proj");
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });

let child = null;
try {
  // ── 准备测试数据（真实引擎写入）──
  const mem = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  const rP0 = await mem.add({ text: "全局铁律 P0 测试条目（每轮注入）", kind: "fact", scope: "global", priority: 0 });
  const longText = "全局待处理 P1 长文本：" + "甲".repeat(520) + " TAIL-P1-END";
  const rP1 = await mem.add({ text: longText, kind: "fact", scope: "global", priority: 1 });
  const rIron = await mem.add({ text: "旧铁律 P3 测试（仍每轮生效）", kind: "fact", scope: "global", priority: 3, tags: ["iron"] });
  const rP4 = await mem.add({ text: "全局 P4 明细待处理条目", kind: "note", scope: "global", priority: 4 });
  const rP6 = await mem.add({ text: "全局 P6 归档条目", kind: "fact", scope: "global", priority: 6, tags: ["legacy-low", "archived"] });
  const rDis = await mem.add({ text: "全局停用 P2 条目", kind: "fact", scope: "global", priority: 2 });
  await mem.setDisabled(rDis.id, true);
  const rProj = await mem.add({ text: "项目域 P4 条目不进全局清单", kind: "note", scope: "project", priority: 4 });
  mem.flush();
  const idP0 = rP0.id, idP1 = rP1.id, idIron = rIron.id, idP4 = rP4.id, idP6 = rP6.id, idDis = rDis.id, idProj = rProj.id;
  check("测试数据写入（全局 P0/P1/P3iron/P4/P6/停用P2 + 项目 P4）", [idP0, idP1, idIron, idP4, idP6, idDis, idProj].every(Boolean), "");

  // ── 启动真实 GUI HTTP 服务（临时数据目录）──
  const server = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
  const port = 20000 + Math.floor(Math.random() * 2000);
  child = spawn(process.execPath, [server, "--port", String(port), "--data-dir", data, "--project", proj], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  let token = "";
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      if (!token && existsSync(join(data, "http.token"))) token = readFileSync(join(data, "http.token"), "utf8").trim();
    } catch {}
    try {
      const r = await fetch(base + "/api/health", { headers: token ? { authorization: "Bearer " + token } : {} });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(100);
  }
  check("GUI 服务启动", ready, base);
  if (!ready) throw new Error("gui-server 未就绪");
  const api = async (path, opts) => {
    const headers = Object.assign({}, token ? { authorization: "Bearer " + token } : {}, (opts && opts.headers) || {});
    const r = await fetch(base + path, Object.assign({}, opts, { headers }));
    let body = null;
    try {
      body = await r.json();
    } catch {}
    return { status: r.status, body };
  };
  const post = (path, obj) => api(path, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(obj) });

  // ── 1) GET /api/global-triage ──
  const tri = await api("/api/global-triage");
  const items = (tri.body && tri.body.items) || [];
  const byId = (id) => items.find((x) => x.id === id);
  const st = (tri.body && tri.body.stats) || {};
  check("GET /api/global-triage 200 且返回 items/stats/p0Check", tri.status === 200 && tri.body.ok === true && Array.isArray(items) && !!tri.body.p0Check, `status=${tri.status} items=${items.length}`);
  check("每条带 planTokens（P0 预算增量预估，用于确认弹窗升级后用量/超限警示）", items.every((x) => Number.isFinite(Number(x.planTokens)) && Number(x.planTokens) > 0) && byId(idP1)?.planTokens >= 20, JSON.stringify({ p1: byId(idP1)?.planTokens, iron: byId(idIron)?.planTokens }));
  check("只含全局条目（项目域条目不出现）", items.every((x) => x.scope === "global") && !byId(idProj) && !items.some((x) => String(x.text || "").includes("项目域 P4 条目不进全局清单")), "");
  const itP1 = byId(idP1);
  check("P1 长文本全文不截断（>500 字且含尾部标记）", !!itP1 && itP1.text.length > 500 && itP1.text.includes("TAIL-P1-END"), itP1 ? `len=${itP1.text.length}` : "missing");
  check("状态判定：P1/P4 待处理，P0 已是 P0，P3+iron 旧铁律，P6 归档，停用可辨", byId(idP1)?.status === "triage" && byId(idP4)?.status === "triage" && byId(idP0)?.status === "p0" && byId(idIron)?.status === "legacyIron" && byId(idIron)?.iron === true && byId(idP6)?.status === "p6" && byId(idDis)?.status === "disabled", JSON.stringify({ p1: byId(idP1)?.status, p4: byId(idP4)?.status, p0: byId(idP0)?.status, iron: byId(idIron)?.status, p6: byId(idP6)?.status, dis: byId(idDis)?.status }));
  check("stats 计数正确（total/p0/legacyIron/triage/p6/disabled）", st.total === items.length && st.p0 === 1 && st.legacyIron === 1 && st.triage === 2 && st.p6 === 1 && st.disabled === 1, JSON.stringify(st));
  check("p0Check 返回预算信息（budget=2400）", tri.body.p0Check && tri.body.p0Check.p0Budget === 2400 && tri.body.p0Check.count >= 1 && tri.body.p0Check.p0Tokens > 0, JSON.stringify(tri.body.p0Check));

  // ── 2) 用户显式升 P0：POST /api/memory/priority {id, level:0} ──
  const up = await post("/api/memory/priority", { id: idP1, level: 0 });
  check("升 P0 成功（POST /api/memory/priority level=0）", up.status === 200 && up.body.ok === true && up.body.changed === 1, JSON.stringify(up.body).slice(0, 120));
  const tri2 = await api("/api/global-triage");
  const itP1b = ((tri2.body && tri2.body.items) || []).find((x) => x.id === idP1);
  check("升 P0 后清单状态变为 p0，stats.p0=2 / triage=1", itP1b?.status === "p0" && tri2.body.stats.p0 === 2 && tri2.body.stats.triage === 1, JSON.stringify({ status: itP1b?.status, stats: tri2.body.stats }));
  const mem2 = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  mem2.store.refresh(true);
  const rules = await mem2.rules();
  check("升 P0 后进入 rules()（meta:rules 铁律注入层）", rules.some((x) => x.id === idP1), rules.map((x) => x.id).join(","));

  // ── 3) 0–6 校验与全局只留 P0 防护 ──
  const badLevel = await post("/api/memory/priority", { id: idP4, level: 7 });
  check("level=7 被拒（0–6 校验，400）", badLevel.status === 400 && /0–6/.test(String(badLevel.body && badLevel.body.error)), JSON.stringify(badLevel.body).slice(0, 140));
  const demoteBlocked = await post("/api/memory/priority", { id: idP0, level: 4 });
  check("全局 P0 降级为 P4 无显式确认被拒（400）", demoteBlocked.status === 400 && /全局只留 P0/.test(String(demoteBlocked.body && demoteBlocked.body.error)), JSON.stringify(demoteBlocked.body).slice(0, 140));
  const demoteOk = await post("/api/memory/priority", { id: idP0, level: 4, allowGlobalNonP0: true });
  check("带 allowGlobalNonP0=true 显式确认降级成功（200）", demoteOk.status === 200 && demoteOk.body.ok === true, JSON.stringify(demoteOk.body).slice(0, 120));
  const tri3 = await api("/api/global-triage");
  check("降级后该条回到 triage 待处理", ((tri3.body && tri3.body.items) || []).find((x) => x.id === idP0)?.status === "triage", "");

  // ── 4) GUI POST/PATCH 全局非 P0 写入防护 ──
  const gPostBlocked = await post("/api/memories", { text: "GUI 全局 P4 拦截测试条目", scope: "global", priority: 4, kind: "note" });
  check("GUI 新增全局非 P0 默认拒绝（400）", gPostBlocked.status === 400 && /全局只留 P0/.test(String(gPostBlocked.body && gPostBlocked.body.error)), JSON.stringify(gPostBlocked.body).slice(0, 120));
  const gPostOk = await post("/api/memories", { text: "GUI 全局 P4 显式确认测试条目", scope: "global", priority: 4, kind: "note", allowGlobalNonP0: true });
  const gId = (gPostOk.body && gPostOk.body.record && gPostOk.body.record.id) || (gPostOk.body && gPostOk.body.id) || "";
  check("GUI 带 allowGlobalNonP0=true 新增成功（200）", gPostOk.status === 200 && !!gId, `status=${gPostOk.status} id=${gId}`);
  const gPatchBlocked = await api(`/api/memories/${encodeURIComponent(gId)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ priority: 3 }) });
  check("GUI PATCH 把全局记录改为非 0 默认拒绝（400）", gPatchBlocked.status === 400 && /全局只留 P0/.test(String(gPatchBlocked.body && gPatchBlocked.body.error)), JSON.stringify(gPatchBlocked.body).slice(0, 120));
  const gPatchOk = await api(`/api/memories/${encodeURIComponent(gId)}`, { method: "PATCH", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ priority: 3, allowGlobalNonP0: true }) });
  check("GUI PATCH 带 allowGlobalNonP0=true 成功（200）", gPatchOk.status === 200 && gPatchOk.body.ok === true, JSON.stringify(gPatchOk.body).slice(0, 100));
  const gGet = await api(`/api/memories/${encodeURIComponent(gId)}`);
  check("PATCH 后记录 priority=3 且 allowGlobalNonP0 未写入记录", gGet.body?.record?.priority === 3 && gGet.body?.record?.allowGlobalNonP0 === undefined, JSON.stringify(gGet.body?.record && { p: gGet.body.record.priority, extra: gGet.body.record.allowGlobalNonP0 }));

  // ── 5) MCP memory_add 全局非 P0 防护 ──
  const d = createDispatcher({ projectDir: proj, dataDir: data });
  const mcpBlocked = await d.callTool("memory_add", { text: "MCP 全局非 P0 拦截测试条目", scope: "global", priority: 2, kind: "note", q1: true, q2: true, q3: true });
  check("MCP memory_add 全局非 P0 默认拒绝", mcpBlocked.isError === true && /全局只留 P0|MCP_GLOBAL_NON_P0/.test(mcpBlocked.content?.[0]?.text || ""), (mcpBlocked.content?.[0]?.text || "").slice(0, 140));
  const mcpOk = await d.callTool("memory_add", { text: "MCP 全局非 P0 显式确认测试条目", scope: "global", priority: 2, kind: "note", q1: true, q2: true, q3: true, allowGlobalNonP0: true });
  check("MCP memory_add 带 allowGlobalNonP0=true 成功", !mcpOk.isError && /"id"\s*:\s*"mem:/.test(mcpOk.content?.[0]?.text || ""), (mcpOk.content?.[0]?.text || "").slice(0, 120));

  // ── 6) CLI add 全局非 P0 防护 ──
  const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
  const baseArgs = [cli, "add", "CLI 全局非 P0 拦截测试条目", "--scope", "global", "--priority", "2", "--q1", "--q2", "--q3", "--data-dir", data, "--project", proj];
  const cliBlocked = spawnSync(process.execPath, baseArgs, { encoding: "utf8" });
  check("CLI add --scope global 非 P0 默认拒绝（exit 1 + 全局只留 P0）", cliBlocked.status === 1 && /全局只留 P0/.test(String(cliBlocked.stdout || "")) && /拒绝/.test(String(cliBlocked.stdout || "")), `status=${cliBlocked.status} out=${String(cliBlocked.stdout || "").slice(0, 100)}`);
  const cliOk = spawnSync(process.execPath, baseArgs.concat(["--allow-global-non-p0"]), { encoding: "utf8" });
  check("CLI add 带 --allow-global-non-p0 成功（exit 0）", cliOk.status === 0, `status=${cliOk.status} out=${String(cliOk.stdout || "").slice(0, 100)} ${String(cliOk.stderr || "").slice(0, 100)}`);

  // ── 7) GUI 静态展示断言（树形表格 / 展开全文 / 设为 P0 按钮）──
  const appJs = readFileSync(fileURLToPath(new URL("../gui/app.js", import.meta.url)), "utf8");
  const indexHtml = readFileSync(fileURLToPath(new URL("../gui/index.html", import.meta.url)), "utf8");
  check("app.js 含全局非 P0 清单入口/只读接口/树形展开与全文样式", appJs.includes("btnGlobalTriage") && appJs.includes("runGlobalTriage") && appJs.includes("/api/global-triage") && appJs.includes("data-gt-toggle") && appJs.includes("data-gt-detail") && appJs.includes("white-space:pre-wrap") && appJs.includes("全部展开"));
  check("app.js 待处理行有「设为铁律 P0」确认与调用；旧铁律不给升 P0 按钮", appJs.includes("data-gt-promote") && appJs.includes("data-gt-tokens") && appJs.includes("约还可再升") && appJs.includes("p0Over=true") && appJs.includes('x.status === "legacyIron"') && appJs.includes("设为铁律 P0") && appJs.includes("/api/memory/priority"));
  check("app.js prioChip/filterPriority/openAdd 已对齐 0–6（含 P5/P6，不含 P9 选项）", appJs.includes("P5 摘要+证据") && appJs.includes("P6 索引/归档") && appJs.includes('<option value="6">P6 索引/归档</option>') && !appJs.includes('[9, "P9 归档/低价值"]'));
  check("index.html 引用 app.js?v=1512（破旧缓存）", indexHtml.includes("app.js?v=1512"));
} catch (err) {
  check("测试未抛异常", false, String(err && err.stack ? err.stack : err).slice(0, 600));
} finally {
  try {
    if (child) child.kill();
  } catch {}
  await wait(300);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}
if (fail) console.log("FAILS:\n" + failNames.map((x) => " - " + x).join("\n"));
console.log(fail ? `GLOBAL TRIAGE FAIL ${fail}` : "GLOBAL TRIAGE OK");
process.exit(fail ? 1 : 0);
