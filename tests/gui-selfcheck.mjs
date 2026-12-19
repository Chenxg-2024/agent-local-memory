import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../models/bge-small-zh-v1.5/onnx/model_quantized.onnx", import.meta.url))) {
  console.log("SKIP gui-selfcheck 需要可选向量模型 models/bge-small-zh-v1.5（公开源码仓不含模型）");
  process.exit(77);
}

// gui-selfcheck：GUI「自检 / 一键修复」端到端——标准检查项齐全、修复真实生效。
// 覆盖：doctor 问题（计数漂移）+ P0 同题冲突 → 一键修复后问题清零、P0 只留最新、冲突记 resolved。
import { mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { createServer } from "node:net";
import { openMemory } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dataDir = mkdtempSync(join(tmpdir(), "am-gsc-data-"));
const proj = mkdtempSync(join(tmpdir(), "am-gsc-p-"));
const mem = openMemory({ projectDir: proj, dataDir, detectRoot: false });
const now = Date.now();
const oldId = "mem:u_guicheckold0001";
const newId = "mem:u_guichecknew0002";

// 同题冲突的两条 P0（直接写库，绕过写入期拦截）+ 一条正常全局事实（建立窗口/计数）
await mem.store.transaction((tx) => {
  tx.set(oldId, { id: oldId, title: "语言铁律", text: "所有回复必须使用中文。", kind: "fact", scope: "global", projectID: "*", priority: 0, tags: ["iron"], ts: now - 1000 });
  tx.set(newId, { id: newId, title: "语言铁律", text: "所有回复必须使用英文。", kind: "fact", scope: "global", projectID: "*", priority: 0, tags: ["iron"], ts: now });
});
await mem.add({ text: "GUI 自检样本：全局正常条目", kind: "fact", scope: "global" });
await mem.add({ text: "GUI 自检样本：本项目条目", kind: "note" });
// 人为制造计数漂移（doctor 的 count-mismatch）：先把窗口补全（防载入时 rebuildWindows 抹掉），再篡改 count
await mem.store.transaction((tx) => {
  const ids = [oldId, newId];
  for (const k of ["meta:facts:g"]) {
    const cur = Array.isArray(tx.get(k)) ? tx.get(k) : [];
    tx.set(k, [...new Set([...cur, ...ids])]);
  }
  tx.set("meta:count:g", 9999);
});
mem.flush();

// 1.5.13 提速/抗碰撞：由系统分配空闲端口（避免与并行测试固定端口段冲突），HTTP 调用加超时防挂死。
const port = await new Promise((resolve, reject) => {
  const s = createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const cwd = fileURLToPath(new URL("..", import.meta.url));
const child = spawn(process.execPath, ["engine/gui-server.mjs", "--port", String(port), "--data-dir", dataDir, "--project", proj, "--no-auth", "--no-open"], { cwd, stdio: "ignore" });

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.setTimeout(90000, () => req.destroy(new Error("HTTP timeout " + path)));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

try {
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await call("GET", "/api/stats")).status === 200) { ready = true; break; } } catch {}
    await sleep(100);
  }
  check("GUI 测试实例启动", ready);

  const before = await call("POST", "/api/selfcheck");
  const b = before.json || {};
  check("自检返回标准检查项（P0/向量/域）", !!(b.checks && b.checks.p0 && b.checks.vectors && typeof b.checks.domains === "number"), JSON.stringify(b.checks ? b.checks.error || Object.keys(b.checks) : null));
  check("自检识别出计数漂移问题", Array.isArray(b.doctor && b.doctor.problems) && b.doctor.problems.some((p) => p.id === "count-mismatch"), JSON.stringify((b.doctor && b.doctor.problems || []).map((p) => p.id)));

  const fix = await call("POST", "/api/selfcheck/fix");
  const f = fix.json || {};
  check("一键修复返回成功", fix.status === 200 && f.ok === true, `status=${fix.status} ok=${f.ok} err=${f.error || ""}`);
  check("修复前有报告、修复后 doctor 清零", f.before && f.before.problems >= 1 && f.doctor && Array.isArray(f.doctor.problems) && f.doctor.problems.length === 0, `before=${f.before && f.before.problems} after=${(f.doctor && f.doctor.problems || []).length}`);
  check("P0 冲突已蒸馏合并（只留最新一条）", f.checks && f.checks.p0 && f.checks.p0.count === 1 && f.checks.p0.conflicts === 0 && f.checks.p0.resolved >= 1, JSON.stringify(f.checks && f.checks.p0));
  check("修复结果含 gc 统计（向量/域）", f.gc && typeof f.gc.removedVectors === "number" && typeof f.gc.domains === "number" && f.gc.domains >= 1, JSON.stringify(f.gc));

  const cached = await call("GET", "/api/selfcheck");
  const cj = cached.json || {};
  check("修复结果写入缓存（下次打开直接可见）", cached.status === 200 && cj.cached === true && !!cj.checks && cj.doctor && cj.doctor.problems.length === 0, `cached=${cj.cached} problems=${cj.doctor && cj.doctor.problems.length}`);

  // 项目归属可视化（评审升级报告）：/api/projects 必须给出 hasPath/stalePath/pathless 并自愈当前项目
  const projects = await call("GET", "/api/projects");
  const pj = projects.json || {};
  check(
    "项目归属字段齐全（hasPath/stalePath/pathless）",
    projects.status === 200 && Array.isArray(pj.items) && pj.items.length > 0 && pj.items.every((x) => "hasPath" in x && "stalePath" in x) && typeof pj.pathless === "number" && typeof pj.stalePath === "number",
    JSON.stringify({ status: projects.status, n: (pj.items || []).length, pathless: pj.pathless, stale: pj.stalePath }),
  );
  check(
    "当前项目已登记真实路径",
    Array.isArray(pj.items) && pj.items.some((x) => x.id === pj.currentPid && x.hasPath === true && x.stalePath === false),
    JSON.stringify((pj.items || []).find((x) => x.id === pj.currentPid) || null),
  );
} finally {
  try { child.kill("SIGKILL"); } catch {}
}

console.log(fail ? "GUI SELFCHECK FAIL(" + fail + ")" : "GUI SELFCHECK OK");
if (typeof process.reallyExit === "function") process.reallyExit(fail ? 1 : 0);
process.exit(fail ? 1 : 0);
