// 1.5.8：GUI 用户写入最高权限。验证用户手动新增/编辑不受 AI 记忆闸门限制：
// 资产路径、进度/待办、三问未勾选都应放行；空正文仍拒绝。
// AI/CLI/MCP 通道的闸门由 tests/memory-gate.mjs、tests/mcp-gate.mjs 覆盖。
import { mkdtempSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-gui-gate-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-gui-gate-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });
const seed = await mem.add({ text: "GUI 闸门预置记录 ZEBRA-GATE-0", kind: "fact", title: "预置" });
const l0Gate = await mem.add({
  text: "决策：必须使用中文回复。",
  kind: "fact",
  priority: 0,
  scope: "global",
  source: "user-original",
  tags: ["iron", "p0", "pinned", "gate-test"],
  skipRuleScan: true,
  deferEmbed: true,
});
mem.flush();

const port = 19000 + Math.floor(Math.random() * 300);
const child = spawn(process.execPath, ["engine/gui-server.mjs", "--port", String(port), "--data-dir", dataDir, "--project", projectDir, "--no-auth"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdio: "ignore",
});

function call(method, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...extraHeaders } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode, text: raw });
          }
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitReady() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await call("GET", "/api/health");
      if (r.status === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

try {
  check("服务启动", await waitReady(), "port=" + port);

  const evil = await call("POST", "/api/memories", { text: "跨站写入测试" }, { origin: "http://evil.example" });
  check("跨站 Origin 写入拒绝（403）", evil.status === 403, String(evil.status) + " " + JSON.stringify(evil.json || {}).slice(0, 120));

  const noQ = await call("POST", "/api/memories", { text: "项目使用 pnpm 作为包管理器", kind: "fact" });
  check("用户不勾三问也可保存", noQ.status === 200 && noQ.json.ok === true, JSON.stringify(noQ.json));

  const state = await call("POST", "/api/memories", { text: "当前进度 60%，下一步待拍板", kind: "note" });
  check("用户写进度/待办不拦截", state.status === 200 && state.json.ok === true, JSON.stringify(state.json));

  const asset = await call("POST", "/api/memories", { text: "C:/work/Desktop/report.pdf 是本轮资产路径", kind: "note" });
  check("用户写资产路径不拦截", asset.status === 200 && asset.json.ok === true, JSON.stringify(asset.json));

  // 1.5.13：GUI 手动新增/编辑设 P0/P1 危险操作二次确认 + 冲突检查（T101）
  const exe = await call("POST", "/api/memories", { text: "用户指定保留 strata.exe 的具体路径，作为本机工具入口", kind: "note", priority: 0, confirm: true });
  check("用户写 P0 + strata.exe 路径（带 confirm:true）不拦截", exe.status === 200 && exe.json.ok === true, JSON.stringify(exe.json));
  const exeRec = exe.json && exe.json.id ? await call("GET", "/api/memories/" + encodeURIComponent(exe.json.id)) : { json: {} };
  check(
    "GUI 手动新增 P0 写 confirmedBy=user:gui / confirmedAt（ISO）",
    exe.status === 200 && exeRec.json?.record?.confirmedBy === "user:gui" && typeof exeRec.json?.record?.confirmedAt === "string" && !Number.isNaN(Date.parse(exeRec.json.record.confirmedAt)),
    JSON.stringify({ by: exeRec.json?.record?.confirmedBy, at: exeRec.json?.record?.confirmedAt }),
  );

  const p0NoConfirm = await call("POST", "/api/memories", { text: "决策：发布前必须双人复核并记录签名。", kind: "fact", priority: 0 });
  check("GUI 手动新增 P0 缺 confirm:true 被拒（400 code=confirm）", p0NoConfirm.status === 400 && p0NoConfirm.json?.code === "confirm", JSON.stringify(p0NoConfirm.json).slice(0, 160));
  const p1NoConfirm = await call("POST", "/api/memories", { text: "决策：发布前必须记录回滚阈值并复核。", kind: "fact", priority: 1 });
  check("GUI 手动新增 P1 缺 confirm:true 被拒（400 code=confirm）", p1NoConfirm.status === 400 && p1NoConfirm.json?.code === "confirm", JSON.stringify(p1NoConfirm.json).slice(0, 160));
  const noConfirmWrote = await call("GET", "/api/memories?all=1&q=" + encodeURIComponent("发布前必须记录回滚阈值并复核"));
  check("缺 confirm 被拒后未写库", Number(noConfirmWrote.json?.total) === 0, JSON.stringify(noConfirmWrote.json?.total));

  const p0ConflictAdd = await call("POST", "/api/memories", { text: "决策：禁止使用中文回复。", kind: "fact", priority: 0, confirm: true });
  check("GUI 手动新增 P0 遇未裁决 L0/L1 冲突返回 409 P0_CONFLICT_PENDING", p0ConflictAdd.status === 409 && p0ConflictAdd.json?.code === "P0_CONFLICT_PENDING", JSON.stringify(p0ConflictAdd.json).slice(0, 180));
  const conflictAddWrote = await call("GET", "/api/memories?all=1&q=" + encodeURIComponent("禁止使用中文回复"));
  check("冲突拦截后未写库（新增）", Number(conflictAddWrote.json?.total) === 0, JSON.stringify(conflictAddWrote.json?.total));
  const conflictsList = await call("GET", "/api/p0/conflicts");
  check("未裁决冲突进入待裁决队列（GET /api/p0/conflicts 可见 l0Gate 与 resolved=false）", conflictsList.status === 200 && Array.isArray(conflictsList.json?.conflicts) && conflictsList.json.conflicts.some((x) => x && x.resolved === false && [x.a, x.b].map(String).includes(l0Gate.id)), JSON.stringify((conflictsList.json?.conflicts || []).slice(0, 2)).slice(0, 220));

  const empty = await call("POST", "/api/memories", { text: "   ", kind: "note" });
  check("空正文仍拒绝", empty.status === 400, JSON.stringify(empty.json));

  const badPatch = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { text: "待办：补齐安装器文档" });
  check("用户编辑进度文本不拦截", badPatch.status === 200 && badPatch.json.ok === true, JSON.stringify(badPatch.json));

  const goodPatch = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { text: "项目使用 pnpm 作为包管理器（已确认）" });
  check("用户编辑正常文本放行", goodPatch.status === 200 && goodPatch.json.ok === true, JSON.stringify(goodPatch.json));

  const editNoConfirm = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { priority: 0 });
  check("GUI 手动编辑设 P0 缺 confirm:true 被拒（400 code=confirm）", editNoConfirm.status === 400 && editNoConfirm.json?.code === "confirm", JSON.stringify(editNoConfirm.json).slice(0, 160));
  const editNoConfirmRec = await call("GET", "/api/memories/" + encodeURIComponent(seed.id));
  check("编辑缺 confirm 未改库（priority 仍非 0）", Number(editNoConfirmRec.json?.record?.priority) !== 0, JSON.stringify(editNoConfirmRec.json?.record?.priority));

  const editOk = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { priority: 0, confirm: true });
  const editOkRec = await call("GET", "/api/memories/" + encodeURIComponent(seed.id));
  check(
    "GUI 手动编辑设 P0 带 confirm:true 成功写 confirmedBy=user:gui / confirmedAt",
    editOk.status === 200 && editOk.json.ok === true && Number(editOkRec.json?.record?.priority) === 0 && editOkRec.json?.record?.confirmedBy === "user:gui" && typeof editOkRec.json?.record?.confirmedAt === "string" && !Number.isNaN(Date.parse(editOkRec.json.record.confirmedAt)) && editOkRec.json?.record?.confirm === undefined,
    JSON.stringify({ st: editOk.status, p: editOkRec.json?.record?.priority, by: editOkRec.json?.record?.confirmedBy }),
  );

  const editConflict = await call("PATCH", "/api/memories/" + encodeURIComponent(seed.id), { text: "决策：禁止使用中文回复。", confirm: true });
  check("GUI 手动编辑 P0 文本遇未裁决 L0/L1 冲突返回 409 P0_CONFLICT_PENDING", editConflict.status === 409 && editConflict.json?.code === "P0_CONFLICT_PENDING", JSON.stringify(editConflict.json).slice(0, 180));
  const editConflictRec = await call("GET", "/api/memories/" + encodeURIComponent(seed.id));
  check("冲突拦截不写库（编辑保持原文本/原 P0）", String(editConflictRec.json?.record?.text || "").includes("pnpm") && Number(editConflictRec.json?.record?.priority) === 0, JSON.stringify({ t: String(editConflictRec.json?.record?.text || "").slice(0, 24), p: editConflictRec.json?.record?.priority }));

  const auditAll = readFileSync(join(dataDir, "logs", "audit.log"), "utf8");
  check("GUI 手动新增/编辑 P0 成功确认的审计含 confirmedBy=user:gui", auditAll.includes('"type":"memory.gate"') && auditAll.includes("confirmedBy=user:gui"), "audit.log");

  for (const r of [noQ, state, asset, exe]) {
    if (r.json && r.json.id) await call("DELETE", "/api/memories/" + encodeURIComponent(r.json.id));
  }
} finally {
  child.kill();
  try {
    mem.flush();
  } catch {}
}

console.log(fail === 0 ? "\nGUI WRITE GATE OK" : "\nGUI WRITE GATE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
