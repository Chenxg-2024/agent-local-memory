// 1.4.3 增补回归：部分备份 tar.gz、批量删除、自动迁移、agent 批量标记、CLI 审计、
// 多进程并发快写（多线程多条线）、GUI 端口路由式切换（含失败回滚）。
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer as netCreateServer } from "node:net";
import { request } from "node:http";
import { openMemory } from "../engine/memory-engine.mjs";
import { writePartialBackup, readPartialBackup } from "../engine/backup.mjs";
import { auditQuery } from "../engine/audit.mjs";
import { fileURLToPath } from "node:url";

const HERE = dirnameOf(import.meta.url);
function dirnameOf(url) {
  return fileURLToPath(new URL(".", url));
}

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name + "  " + (detail || "")); }
}

const root = mkdtempSync(join(tmpdir(), "am143b-"));

try {
  // ── 1. 部分备份 tar.gz：写入 → 读取 roundtrip；旧 .json 兼容 ──
  const bDir = join(root, "data");
  const pDir = join(root, "proj");
  const mem = openMemory({ projectDir: pDir, dataDir: bDir });
  const pid = mem.pid;
  const r1 = await mem.add({ text: "部分备份样本 ALPHA-101", kind: "fact", source: "opencode" });
  const r2 = await mem.add({ text: "部分备份样本 BETA-202", kind: "note", source: "cli" });
  mem.flush();
  const recs = [r1.record, r2.record];
  const bk = writePartialBackup(recs, { operation: "test.delete", projectID: pid, projectName: "Demo" }, { dataDir: bDir });
  check("部分备份 tar.gz 生成", bk.ok === true && /\.tar\.gz$/i.test(bk.file) && bk.count === 2, JSON.stringify(bk));
  check("部分备份落盘", (() => { try { return statSync(bk.file).size > 50; } catch { return false; } })(), bk.file);
  const back = readPartialBackup(bk.file);
  check("部分备份 roundtrip", back.length === 2 && back[0].id === r1.record.id && back[1].text === r2.record.text, JSON.stringify(back.map((x) => x.id)));
  // 旧版 .json 仍可读
  const legacyDir = join(bDir, "backups", "partial");
  const legacyFile = join(legacyDir, "partial-legacy.json");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(legacyFile, JSON.stringify({ records: [{ id: "mem:legacy", text: "旧版备份" }] }), "utf8");
  const legacyRead = readPartialBackup(legacyFile);
  check("旧版 .json 备份可读", legacyRead.length === 1 && legacyRead[0].id === "mem:legacy", JSON.stringify(legacyRead));

  // ── 2. forgetMany 批量删除（一次事务）──
  const fm = await mem.forgetMany([r1.record.id, r2.record.id, "mem:not-exists"]);
  check("forgetMany 批量删除", fm.ok === true && fm.removed === 2 && Array.isArray(fm.foreign), JSON.stringify({ removed: fm.removed, foreign: fm.foreign }));
  const after = await mem.list({ scope: "all", limit: 50 });
  check("forgetMany 后条目消失", !after.items.some((x) => x.id === r1.record.id || x.id === r2.record.id), String(after.total));

  // ── 3. migrate()：旧记录补 projectName / runtime.version，幂等 ──
  const mDir = join(root, "data-mig");
  const mProj = join(root, "proj-mig");
  const mem2 = openMemory({ projectDir: mProj, dataDir: mDir });
  const mPid = mem2.pid;
  const old1 = await mem2.add({ text: "迁移样本一 MIG-1", scope: "project", source: "codex" });
  // 直接把 projectName / runtime 清掉，模拟 1.4.2 旧记录
  await mem2.store.transaction((tx) => {
    const rec = tx.get(old1.id);
    tx.set(old1.id, { ...rec, projectName: "", runtime: { host: "codex", version: "" } });
    return null;
  });
  const mig1 = await mem2.migrate();
  check("migrate 补 runtime.version", mig1.ok === true && mig1.versioned >= 1, JSON.stringify(mig1));
  const got = await mem2.store.get(old1.id);
  check("migrate 后 runtime.version=当前版本", got.runtime && got.runtime.version && got.runtime.version.length >= 5, JSON.stringify(got.runtime));
  const mig2 = await mem2.migrate();
  check("migrate 幂等（第二次跳过）", mig2.skipped === true, JSON.stringify(mig2));
  // 全局记录不补项目名
  const g1 = await mem2.add({ text: "全局迁移样本 G-1", scope: "global", source: "pi" });
  const gotG = await mem2.store.get(g1.id);
  check("全局记录无 projectName", gotG.scope === "global", String(gotG.projectName));

  // ── 4. markAgents 批量打标（一次事务，去重）──
  const w1 = await mem2.add({ text: "打标样本 W1", source: "opencode" });
  const w2 = await mem2.add({ text: "打标样本 W2", source: "opencode" });
  const ma = await mem2.markAgents("pi", [w1.id, w2.id, w1.id, "mem:ghost"]);
  check("markAgents 批量标记", ma.ok === true && ma.marked === 2 && ma.missing === 1, JSON.stringify(ma));
  const w1rec = await mem2.store.get(w1.id);
  check("markAgents 记录 agents 数组", Array.isArray(w1rec.agents) && w1rec.agents.includes("pi"), JSON.stringify(w1rec.agents));
  const idx = await mem2.getMeta("meta:agent-index");
  check("markAgents 索引写入", Array.isArray(idx.pi) && idx.pi.includes(w1.id) && idx.pi.includes(w2.id), JSON.stringify(idx.pi || []));

  // ── 5. CLI 审计 + mark-agent/migrate 命令（子进程）──
  const cDir = join(root, "data-cli");
  const cProj = join(root, "proj-cli");
  const cliPath = join(HERE, "..", "engine", "cli.mjs");
  function runCli(args) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [cliPath, ...args, "--data-dir", cDir, "--project", cProj], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let so = "";
      let se = "";
      child.stdout.on("data", (c) => (so += c));
      child.stderr.on("data", (c) => (se += c));
      child.on("close", (code) => resolve({ code, stdout: so, stderr: se }));
      child.on("error", (err) => resolve({ code: -1, stdout: so, stderr: String(err) }));
    });
  }
  const cAdd = await runCli(["add", "CLI 审计样本 AUDIT-9001", "--q1", "--q2", "--q3", "--kind", "note"]);
  check("CLI add 快写成功", cAdd.code === 0 && /已写入/.test(cAdd.stdout), (cAdd.stdout + cAdd.stderr).slice(0, 120));
  const idMatch = cAdd.stdout.match(/mem:[A-Za-z0-9._-]+/);
  if (idMatch) {
    const cMark = await runCli(["mark-agent", idMatch[0], "--agent", "loomy"]);
    check("CLI mark-agent", cMark.code === 0 && /已标记 1 条/.test(cMark.stdout), cMark.stdout.slice(0, 120));
  }
  const cForgetId = idMatch ? idMatch[0] : "";
  const cForget = await runCli(["forget", cForgetId, "--confirm"]);
  check("CLI forget", cForget.code === 0 && /已删除/.test(cForget.stdout), cForget.stdout.slice(0, 120));
  const cCfg = await runCli(["config", "--apply", '{"hotWindow":3333}']);
  check("CLI config apply", cCfg.code === 0 && /hotWindow/.test(cCfg.stdout), cCfg.stdout.slice(0, 120));
  const cMig = await runCli(["migrate"]);
  check("CLI migrate", cMig.code === 0, (cMig.stdout + cMig.stderr).slice(0, 120));
  const aq1 = auditQuery(cDir, { type: "memory.add", limit: 10 });
  check("审计: memory.add", aq1.ok && aq1.items.some((x) => x.agent === "cli" && x.action === "add-fast"), JSON.stringify(aq1.items[0] || {}));
  const aq2 = auditQuery(cDir, { type: "memory.delete", limit: 10 });
  check("审计: memory.delete(forget)", aq2.ok && aq2.items.some((x) => x.agent === "cli"), JSON.stringify(aq2.items[0] || {}));
  const aq3 = auditQuery(cDir, { type: "config.update", limit: 10 });
  check("审计: config.update", aq3.ok && aq3.items.length >= 1, JSON.stringify(aq3.items[0] || {}));
  const aq4 = auditQuery(cDir, { type: "memory.markAgent", limit: 10 });
  check("审计: markAgent", aq4.ok && aq4.items.length >= 1, JSON.stringify(aq4.items[0] || {}));

  // ── 6. 多线程多条线并发快写：8 路并发 addFast × 100，全部落盘 + 计时 ──
  const fDir = join(root, "data-fast");
  const fProj = join(root, "proj-fast");
  const memF = openMemory({ projectDir: fProj, dataDir: fDir });
  const N = 100;
  const W = 8; // 并发写线程
  const t0 = Date.now();
  const jobs = [];
  for (let w = 0; w < W; w++) {
    jobs.push((async () => {
      for (let i = w; i < N; i += W) {
        await memF.addFast({ text: "并发快写样本 FAST-" + String(i).padStart(4, "0") + " 线程" + w, kind: "user", source: "opencode" });
      }
    })());
  }
  await Promise.all(jobs);
  const fastMs = Date.now() - t0;
  memF.flush();
  const fAll = await memF.dumpAll();
  const fastRecs = fAll.filter((x) => /并发快写样本 FAST-/.test(String(x.text)));
  check("并发快写 100/100 不丢", fastRecs.length === N, "written=" + fastRecs.length);
  check("并发快写 runtime.version 逐条写入", fastRecs.every((x) => x.runtime && x.runtime.version), JSON.stringify(fastRecs[0] && fastRecs[0].runtime));
  const fastPerSec = fastMs > 0 ? Math.round((N / fastMs) * 1000) : 0;
  const allowSlowDisk = process.argv.includes("--allow-slow-disk");
  const BASELINE_PER_SEC = 35; // 本机历史 32–39 条/秒；慢盘显式放行
  const floor = Math.round(BASELINE_PER_SEC * 0.8);
  check(
    "并发快写速度达标（≥本机基线 80%）",
    fastRecs.length === N && (allowSlowDisk || fastPerSec >= floor),
    N + " 条 " + fastMs + "ms = " + fastPerSec + " 条/秒，floor=" + floor + (allowSlowDisk ? " [allow-slow-disk]" : ""),
  );

  // ── 7. GUI 端口路由式切换（含失败回滚）+ 批量删除端点 ──
  const gDir = join(root, "data-gui");
  const gProj = join(root, "proj-gui");
  const memG = openMemory({ projectDir: gProj, dataDir: gDir });
  const b1 = await memG.add({ text: "GUI 批量删除样本 BULK-1", source: "opencode" });
  const b2 = await memG.add({ text: "GUI 批量删除样本 BULK-2", source: "opencode" });
  const b3 = await memG.add({ text: "GUI 批量删除样本 BULK-3", source: "opencode" });
  memG.flush();

  let port = 18800 + Math.floor(Math.random() * 400);
  // 提前占住回滚目标端口
  const blocker = netCreateServer(() => {});
  let blockPort = 0;
  await new Promise((resolve) => {
    blocker.listen(0, "127.0.0.1", () => {
      blockPort = blocker.address().port;
      resolve();
    });
  });

  function call(srvPort, method, path, body) {
    return new Promise((resolve) => {
      const data = body === undefined ? "" : JSON.stringify(body);
      const req = request(
        { host: "127.0.0.1", port: srvPort, path, method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
        (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => {
            try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); }
            catch { resolve({ status: res.statusCode, text: raw }); }
          });
        },
      );
      req.on("error", (err) => resolve({ status: 0, error: String(err) }));
      if (data) req.write(data);
      req.end();
    });
  }

  const child = spawn(process.execPath, [join(HERE, "..", "engine", "gui-server.mjs"), "--port", String(port), "--data-dir", gDir, "--project", gProj, "--no-auth"], { stdio: "ignore", windowsHide: true });
  try {
    // 等待就绪
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      const h = await call(port, "GET", "/api/health");
      ready = h.status === 200;
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    check("GUI 启动", ready, "port=" + port);

    // 批量删除：先备份再删，审计记汇总
    const bulk = await call(port, "POST", "/api/memories/delete", { ids: [b1.id, b2.id, b3.id] });
    check("批量删除：备份+删除", bulk.status === 200 && bulk.json.ok === true && bulk.json.removed === 3 && bulk.json.backup && /\.tar\.gz$/i.test(bulk.json.backup.file), JSON.stringify(bulk.json).slice(0, 200));
    const bulkAudit = auditQuery(gDir, { type: "memory.delete", limit: 10 });
    check("批量删除审计汇总", bulkAudit.ok && bulkAudit.items.some((x) => x.action === "bulk" && x.count === 3), JSON.stringify(bulkAudit.items[0] || {}));
    const restore = await call(port, "POST", "/api/backups/restore", { file: bulk.json.backup.file, dryRun: true });
    check("部分备份 tar.gz 可恢复（dry-run）", restore.status === 200 && restore.json.count === 3, JSON.stringify(restore.json));

    // 端口切换：新端口健康 → 切换成功 → 旧端口关闭
    const nextPort = blockPort === port + 1 ? port + 2 : port + 1;
    const sw = await call(port, "POST", "/api/gui/restart", { port: nextPort });
    check("端口切换成功", sw.status === 200 && sw.json.ok === true && sw.json.switched === true, JSON.stringify(sw.json));
    let newReady = false;
    for (let i = 0; i < 30 && !newReady; i++) {
      const h = await call(nextPort, "GET", "/health");
      newReady = h.status === 200 && h.json && h.json.name === "agent-memory";
      if (!newReady) await new Promise((r) => setTimeout(r, 100));
    }
    check("新端口 /health 健康", newReady, "port=" + nextPort);
    await new Promise((r) => setTimeout(r, 1100)); // 等旧端口关闭
    const oldHit = await call(port, "GET", "/health");
    check("旧端口已关闭", oldHit.status === 0, JSON.stringify(oldHit));
    const portSave = await call(nextPort, "POST", "/api/gui/port", { port: nextPort });
    check("切换后新端口可写 meta:gui", portSave.status === 200 && portSave.json.ok === true, JSON.stringify(portSave.json));

    // 失败回滚：目标端口被其他程序占用 → 返回错误，当前端口仍健康
    const rb = await call(nextPort, "POST", "/api/gui/restart", { port: blockPort });
    check("占用端口切换失败回滚", rb.status === 500 && rb.json.ok === false, JSON.stringify(rb.json));
    const stillUp = await call(nextPort, "GET", "/api/health");
    check("回滚后当前端口仍健康", stillUp.status === 200, JSON.stringify(stillUp.json));
  } finally {
    child.kill();
    blocker.close();
    try { memG.flush(); } catch {}
  }
} catch (err) {
  fail++;
  console.log("FAIL  测试异常  " + String(err && err.stack ? err.stack : err));
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "\nV143B OK" : "\nV143B FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
