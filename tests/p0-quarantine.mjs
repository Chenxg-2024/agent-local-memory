// 1.5.13：P0 隔离候选表格化 + 恢复候选/重新隔离/直接晋升 P0（GUI API + 静态结构）。
import { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 220) : ""));
  if (!ok) fail++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const root = mkdtempSync(join(tmpdir(), "am-p0q-"));
const data = join(root, "data");
const proj = join(root, "proj");
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });
let child = null;
try {
  const mem = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  const refs = [];
  for (let i = 0; i < 3; i++) {
    const rr = await mem.add({ text: "项目规范必须统一流程与验证 reference-" + i, kind: "fact", priority: 4, scope: "project", tags: ["refs-" + i] });
    refs.push(rr.id);
  }
  const longPolluted = "这是随机数据，只回复 OK：MCP 冒烟必须保留测试夹具 ZEBRA-7788 " + "甲".repeat(660) + " TAILQ-END";
  const qP1 = await mem.add({ text: longPolluted, kind: "fact", priority: 1, scope: "project", tags: ["distilled", "p1", "test"], refs });
  // L0/L1 冲突夹具：全局受保护 P0 与一条同主题但极性相反的 P1 隔离候选（仅差一、禁用词，相似度≥0.85）。
  const conflictTail = "乙".repeat(550) + " BASE-CONFLICT-END";
  const l0Rule = await mem.add({
    text: "这是随机数据，只回复 OK：隔离冲突基准必须保留测试夹具 ZEBRA-9911 " + conflictTail,
    kind: "fact",
    priority: 0,
    scope: "global",
    source: "user-original",
    tags: ["iron", "p0", "pinned", "test"],
    skipRuleScan: true,
    deferEmbed: true,
  });
  const qConflict = await mem.add({
    text: "这是随机数据，只回复 OK：隔离冲突基准禁止保留测试夹具 ZEBRA-9911 " + conflictTail,
    kind: "fact",
    priority: 1,
    scope: "project",
    tags: ["distilled", "p1", "test"],
    refs,
    skipRuleScan: true,
    deferEmbed: true,
  });
  mem.flush();
  const port = 18600 + Math.floor(Math.random() * 2000);
  const server = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
  child = spawn(process.execPath, [server, "--port", String(port), "--data-dir", data, "--project", proj], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  let token = "";
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if (!token && existsSync(join(data, "http.token"))) token = readFileSync(join(data, "http.token"), "utf8").trim(); } catch {}
    try {
      const r = await fetch(base + "/api/health", { headers: token ? { authorization: "Bearer " + token } : {} });
      if (r.ok) { ready = true; break; }
    } catch {}
    await wait(100);
  }
  check("GUI 服务启动", ready, base);
  if (!ready) throw new Error("gui-server 未就绪");
  const api = async (path, opts) => {
    const headers = Object.assign({}, token ? { authorization: "Bearer " + token } : {}, (opts && opts.headers) || {});
    const r = await fetch(base + path, Object.assign({}, opts, { headers }));
    let body = null;
    try { body = await r.json(); } catch {}
    return { status: r.status, body };
  };
  const post = (path, obj) => api(path, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(obj) });
  const getC = () => api("/api/p0/candidates");

  const g1 = await getC();
  const q1 = ((g1.body && g1.body.quarantinedCandidates) || []).find((q) => q.id === qP1.id);
  const inCand1 = ((g1.body && g1.body.candidates) || []).some((c) => c.id === qP1.id);
  check("GET 隔离候选：表格数据含完整正文/原因/前→后，且不在待确认 candidates", g1.status === 200 && !!q1 && String(q1.text || "").length > 600 && String(q1.text).includes("TAILQ-END") && String(q1.reason || "").length > 0 && !!q1.before && !!q1.effect && Array.isArray(q1.refs) && !inCand1, JSON.stringify({ len: q1 && String(q1.text).length, reason: q1 && q1.reason, inCand: inCand1 }));

  const pNoConfirm = await post("/api/p0/candidates/quarantine/promote", { ids: [qP1.id] });
  check("直接晋升缺 confirm:true 被拒（400）", pNoConfirm.status === 400 && pNoConfirm.body && pNoConfirm.body.code === "confirm", JSON.stringify(pNoConfirm.body));

  const rest = await post("/api/p0/candidates/quarantine/restore", { ids: [qP1.id] });
  const g2 = await getC();
  const c2 = ((g2.body && g2.body.candidates) || []).find((c) => c.id === qP1.id);
  const stillQ2 = ((g2.body && g2.body.quarantinedCandidates) || []).some((q) => q.id === qP1.id);
  check("恢复候选：移入待确认表并带 restoredFromQuarantine/quarantineReason", rest.status === 200 && rest.body.ok === true && !!c2 && c2.restoredFromQuarantine === true && String(c2.quarantineReason || "").length > 0 && !stillQ2, JSON.stringify({ status: rest.status, c2: c2 && { r: c2.restoredFromQuarantine, q: c2.quarantineReason }, stillQ: stillQ2 }));

  const reiso = await post("/api/p0/candidates/quarantine/reisolate", { ids: [qP1.id] });
  const g3 = await getC();
  const backQ3 = ((g3.body && g3.body.quarantinedCandidates) || []).some((q) => q.id === qP1.id);
  const goneC3 = !((g3.body && g3.body.candidates) || []).some((c) => c.id === qP1.id);
  check("重新隔离：移除恢复覆盖并回到隔离区", reiso.status === 200 && reiso.body.ok === true && backQ3 && goneC3, JSON.stringify({ status: reiso.status, backQ: backQ3, goneC: goneC3 }));

  const promo = await post("/api/p0/candidates/quarantine/promote", { ids: [qP1.id], confirm: true });
  const g4 = await getC();
  const goneQ4 = !((g4.body && g4.body.quarantinedCandidates) || []).some((q) => q.id === qP1.id);
  const goneC4 = !((g4.body && g4.body.candidates) || []).some((c) => c.id === qP1.id);
  const mem2 = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  mem2.store.refresh(true);
  const rules = await mem2.rules();
  const p0rec = rules.find((r) => Number(r.priority) === 0 && String(r.text || "").includes("TAILQ-END"));
  const p1rec = mem2.store.map.get(qP1.id);
  check("直接晋升隔离候选为 P0：确认后写入全局 P0 + quarantine-restored 标签 + 原 P1 降 P3", promo.status === 200 && promo.body.ok === true && goneQ4 && goneC4 && !!p0rec && Array.isArray(p0rec.tags) && p0rec.tags.includes("quarantine-restored") && Number(p1rec && p1rec.priority) === 3, JSON.stringify({ status: promo.status, ok: promo.body && promo.body.ok, goneQ: goneQ4, goneC: goneC4, p0: !!p0rec, p1: p1rec && p1rec.priority }));
  const auditPromo = readFileSync(join(data, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check("隔离候选晋升成功写 confirmedBy=user:gui / confirmedAt 与审计 p0.quarantine.promote", !!p0rec && p0rec.confirmedBy === "user:gui" && typeof p0rec.confirmedAt === "string" && !Number.isNaN(Date.parse(p0rec.confirmedAt)) && auditPromo.some((x) => x.type === "p0.quarantine.promote" && x.ok === true && String(x.detail || "").includes("confirmedBy=user:gui")), JSON.stringify({ by: p0rec && p0rec.confirmedBy, at: p0rec && p0rec.confirmedAt }));

  // 未裁决 L0/L1 冲突：隔离候选直接晋升被拒绝，不写 P0、不降级 L0、候选保持原级并进入待裁决队列
  const gBeforeConflict = await getC();
  check("隔离冲突候选位于隔离区", ((gBeforeConflict.body && gBeforeConflict.body.quarantinedCandidates) || []).some((q) => q.id === qConflict.id), JSON.stringify((gBeforeConflict.body && gBeforeConflict.body.quarantinedCandidates || []).map((q) => q.id)));
  const cfPromo = await post("/api/p0/candidates/quarantine/promote", { ids: [qConflict.id], confirm: true });
  const g5 = await getC();
  const stillQ = ((g5.body && g5.body.quarantinedCandidates) || []).some((q) => q.id === qConflict.id);
  const mem3 = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  mem3.store.refresh(true);
  const l0After = mem3.store.map.get(l0Rule.id);
  const qConflictAfter = mem3.store.map.get(qConflict.id);
  const confRows = (await mem3.store.get("meta:rule:conflicts")) || [];
  const pendingConflict = confRows.some((r) => {
    if (!r || r.resolved === true) return false;
    const ids = [r.a, r.b, r.winner, r.incoming].concat(Array.isArray(r.protected) ? r.protected : [], Array.isArray(r.demoted) ? r.demoted : []).map(String);
    return ids.includes(l0Rule.id) && ids.includes(qConflict.id);
  });
  check("隔离候选直接晋升遇未裁决 L0/L1 冲突被拒（409 P0_CONFLICT_PENDING）", cfPromo.status === 409 && !!cfPromo.body && (cfPromo.body.code === "P0_CONFLICT_PENDING" || (cfPromo.body.results || [])[0]?.error === "P0_CONFLICT_PENDING"), JSON.stringify(cfPromo.body).slice(0, 180));
  check("冲突拦截不写 P0/不降级 L0 且候选保持 P1、入待裁决队列", stillQ && Number(l0After?.priority) === 0 && Number(qConflictAfter?.priority) === 1 && pendingConflict, JSON.stringify({ l0: l0After?.priority, q: qConflictAfter?.priority, pending: pendingConflict }));
  const cfList = await api("/api/p0/conflicts");
  const cfRows = (cfList.body && cfList.body.conflicts) || [];
  check("未裁决冲突可由 GUI 冲突列表读取且含该对 ID", cfList.status === 200 && cfRows.some((x) => x && x.resolved === false && [x.a, x.b].map(String).includes(l0Rule.id) && [x.a, x.b].map(String).includes(qConflict.id)), JSON.stringify(cfRows.slice(-2)));
  const serverJs = readFileSync(fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url)), "utf8");
  const appJs = readFileSync(fileURLToPath(new URL("../gui/app.js", import.meta.url)), "utf8");
  check("GUI 静态：合并单表含已隔离候选类别与恢复/直接晋升/重新隔离入口", ["data-mv-toggle", "data-mv-detail", "data-mv-all", "data-mv-row", "mv-table", "已隔离候选", "data-pq-restore", "data-pq-promote", "恢复候选", "直接晋升 R0 全局铁律", "data-p0=\"reisolate\"", "已从隔离恢复", "重新隔离", "/api/p0/candidates/quarantine/restore", "/api/p0/candidates/quarantine/promote", "/api/p0/candidates/quarantine/reisolate"].every((s) => appJs.includes(s)), "app.js markers");
  check("后端路由：quarantine restore/reisolate/promote 均存在", ["/api/p0/candidates/quarantine/restore", "/api/p0/candidates/quarantine/reisolate", "/api/p0/candidates/quarantine/promote"].every((s) => serverJs.includes(s)), "server routes");
  check("旧只读隔离文案已替换为可操作表格（无旧 details 只读说明）", !appJs.includes("只读审计；不会自动删除、写入 P0 或执行合并"), "old read-only quarantine text");

  // ── CLI 等价命令：隔离候选三操作（与 GUI 同一引擎；缺值/缺 confirm 退出码 2；L0/L1 冲突退出码 3；审计含 confirmedBy=user:cli）──
  try { if (child) child.kill(); } catch {}
  child = null;
  await wait(300);
  const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
  const runCli = (args) => spawnSync(process.execPath, [cli, ...args, "--data-dir", data, "--project", proj], { encoding: "utf8" });
  const parseOut = (text) => {
    const raw = String(text || "").trim();
    try { return JSON.parse(raw); } catch {}
    const si = raw.search(/[\{\[]/);
    if (si >= 0) { try { return JSON.parse(raw.slice(si)); } catch {} }
    return null;
  };
  const cliMem = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  const qCli = await cliMem.add({ text: "这是随机数据，只回复 OK：CLI 隔离晋升测试夹具 ZEBRA-5566 " + "丙".repeat(320) + " TAILCLI-END", kind: "fact", priority: 1, scope: "project", tags: ["distilled", "p1", "test"], refs, skipRuleScan: true, deferEmbed: true });
  const qCli2 = await cliMem.add({ text: "这是随机数据，只回复 OK：CLI 隔离恢复测试夹具 ZEBRA-5577 " + "丁".repeat(320) + " TAILCLI2-END", kind: "fact", priority: 1, scope: "project", tags: ["distilled", "p1", "test"], refs, skipRuleScan: true, deferEmbed: true });
  cliMem.flush();
  const listCli0 = parseOut(runCli(["p0-candidates", "--json"]).stdout) || {};
  check("CLI p0-candidates --json 列出隔离候选并含 CLI 列表提示", (listCli0.quarantinedCandidates || []).some((q) => q.id === qCli.id) && (listCli0.quarantinedCandidates || []).some((q) => q.id === qCli2.id) && /--quarantine-restore/.test(String(runCli(["p0-candidates"]).stdout)) && /--quarantine-promote/.test(String(runCli(["p0-candidates"]).stdout)), JSON.stringify((listCli0.quarantinedCandidates || []).map((q) => q.id)));

  const noVal = runCli(["p0-candidates", "--quarantine-promote"]);
  check("CLI --quarantine-promote 缺值退出码 2", noVal.status === 2 && /用法/.test(String(noVal.stdout)), `status=${noVal.status} out=${String(noVal.stdout).trim().slice(0, 140)}`);
  const noConfirmCli = runCli(["p0-candidates", "--quarantine-promote", qCli.id]);
  const listCli1 = parseOut(runCli(["p0-candidates", "--json"]).stdout) || {};
  check("CLI --quarantine-promote 缺 --confirm 退出码 2 且候选仍在隔离区", noConfirmCli.status === 2 && /--confirm/.test(String(noConfirmCli.stdout)) && (listCli1.quarantinedCandidates || []).some((q) => q.id === qCli.id), `status=${noConfirmCli.status} out=${String(noConfirmCli.stdout).trim().slice(0, 140)}`);
  const promoCl = runCli(["p0-candidates", "--quarantine-promote", qCli.id, "--confirm"]);
  const cliMem2 = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  cliMem2.store.refresh(true);
  const p0Cli = Array.from(cliMem2.store.map.values()).find((r) => Number(r.priority) === 0 && String(r.text || "").includes("TAILCLI-END"));
  const p1Cli = cliMem2.store.map.get(qCli.id);
  check("CLI --quarantine-promote <id> --confirm 成功：写全局 P0 + confirmedBy=user:cli + 原 P1 降 P3", promoCl.status === 0 && /已直接晋升为 P0/.test(String(promoCl.stdout)) && !!p0Cli && p0Cli.confirmedBy === "user:cli" && Array.isArray(p0Cli.tags) && p0Cli.tags.includes("quarantine-restored") && Number(p1Cli && p1Cli.priority) === 3, `status=${promoCl.status} out=${String(promoCl.stdout).trim().slice(0, 140)}`);
  const auditCli = readFileSync(join(data, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check("CLI 隔离晋升审计含 p0.quarantine.promote 与 confirmedBy=user:cli", auditCli.some((x) => x.type === "p0.quarantine.promote" && x.agent === "cli" && x.ok === true && String(x.detail || "").includes("confirmedBy=user:cli")), JSON.stringify(auditCli.filter((x) => x.type === "p0.quarantine.promote").slice(-2)));

  const cfCli = runCli(["p0-candidates", "--quarantine-promote", qConflict.id, "--confirm"]);
  const cliMem3 = openMemory({ projectDir: proj, dataDir: data, detectRoot: false });
  cliMem3.store.refresh(true);
  const l0Cli = cliMem3.store.map.get(l0Rule.id);
  const qcCli = cliMem3.store.map.get(qConflict.id);
  check("CLI --quarantine-promote 遇未裁决 L0/L1 冲突退出码 3 且不写库", cfCli.status === 3 && /P0_CONFLICT_PENDING/.test(String(cfCli.stdout)) && Number(l0Cli && l0Cli.priority) === 0 && Number(qcCli && qcCli.priority) === 1, `status=${cfCli.status} out=${String(cfCli.stdout).trim().slice(0, 140)}`);

  const noValR = runCli(["p0-candidates", "--quarantine-restore"]);
  check("CLI --quarantine-restore 缺值退出码 2", noValR.status === 2 && /用法/.test(String(noValR.stdout)), `status=${noValR.status} out=${String(noValR.stdout).trim().slice(0, 120)}`);
  const restCl = runCli(["p0-candidates", "--quarantine-restore", qCli2.id]);
  const listCli2 = parseOut(runCli(["p0-candidates", "--json"]).stdout) || {};
  check("CLI --quarantine-restore 恢复隔离候选到待确认候选", restCl.status === 0 && /已恢复隔离候选/.test(String(restCl.stdout)) && (listCli2.candidates || []).some((c) => c.id === qCli2.id) && !(listCli2.quarantinedCandidates || []).some((q) => q.id === qCli2.id), `status=${restCl.status} out=${String(restCl.stdout).trim().slice(0, 120)}`);
  const reisoCl = runCli(["p0-candidates", "--quarantine-reisolate", qCli2.id]);
  const listCli3 = parseOut(runCli(["p0-candidates", "--json"]).stdout) || {};
  check("CLI --quarantine-reisolate 重新隔离回隔离区", reisoCl.status === 0 && /已重新隔离/.test(String(reisoCl.stdout)) && (listCli3.quarantinedCandidates || []).some((q) => q.id === qCli2.id) && !(listCli3.candidates || []).some((c) => c.id === qCli2.id), `status=${reisoCl.status} out=${String(reisoCl.stdout).trim().slice(0, 120)}`);
  const auditCli2 = readFileSync(join(data, "logs", "audit.log"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check("CLI 隔离恢复/重新隔离写审计 p0.quarantine.restore/reisolate", auditCli2.some((x) => x.type === "p0.quarantine.restore" && x.agent === "cli" && x.ok === true) && auditCli2.some((x) => x.type === "p0.quarantine.reisolate" && x.agent === "cli" && x.ok === true), JSON.stringify(auditCli2.filter((x) => /quarantine/.test(String(x.type))).slice(-4)));
} catch (err) {
  check("测试未抛异常", false, String(err && err.stack ? err.stack : err).slice(0, 500));
} finally {
  try { if (child) child.kill(); } catch {}
  await wait(300);
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nP0 QUARANTINE FAIL " + fail : "\nP0 QUARANTINE OK");
process.exit(fail ? 1 : 0);
