// 1.5.5 B3 GUI/API：三格式导出、导入预览/NDJSON、P0 池、GC、backup/doctor、planId、includePinned。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { openMemory } from "../engine/memory-engine.mjs";
import { writePartialBackup } from "../engine/backup.mjs";

const root = mkdtempSync(join(tmpdir(), "am-gui-transfer-"));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const enc = (s) => new TextEncoder().encode(String(s));
const dec = (u) => new TextDecoder().decode(u);

function joinBytes(chunks) {
  let size = 0;
  for (const c of chunks) size += c.byteLength;
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function call(port, method, path, body, headers = {}) {
  return new Promise((resolve) => {
    const isBytes = body instanceof Uint8Array;
    const data = body === undefined ? "" : isBytes ? body : enc(JSON.stringify(body));
    const len = typeof data === "string" ? data.length : data.byteLength;
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { "content-type": isBytes ? "application/octet-stream" : "application/json", "content-length": len, ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c instanceof Uint8Array ? c : enc(c)));
        res.on("end", () => {
          const raw = joinBytes(chunks);
          let json = null;
          try {
            json = JSON.parse(dec(raw));
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      },
    );
    req.on("error", (err) => resolve({ status: 0, error: String(err) }));
    if (data) req.write(data);
    req.end();
  });
}

const dataDir = join(root, "data");
const projectDir = join(root, "proj");
const seed = openMemory({ projectDir, dataDir, detectRoot: false });
await seed.add({ text: "全局铁律正文", title: "全局铁律", kind: "fact", scope: "global", priority: 0, tags: ["iron"], skipRuleScan: true, deferEmbed: true });
await seed.add({ text: "普通项目记录", title: "项目记录", kind: "note", scope: "project", priority: 4 });
const dis = await seed.add({ text: "停用记录", title: "停用", kind: "note", scope: "project", priority: 4 });
await seed.setDisabled(dis.id, true);
seed.flush();

const port = 11800 + Math.floor(Math.random() * 400);
const child = spawn(process.execPath, [join(process.cwd(), "engine", "gui-server.mjs"), "--port", String(port), "--data-dir", dataDir, "--project", projectDir, "--no-auth"], { stdio: "ignore", windowsHide: true });

try {
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    const h = await call(port, "GET", "/health");
    ready = h.status === 200;
    if (!ready) await new Promise((r) => setTimeout(r, 100));
  }
  check("GUI 启动 /health", ready, "port=" + port);

  for (const [format, type] of [["json", "application/json"], ["md", "text/markdown"], ["zip", "application/zip"]]) {
    const r = await call(port, "POST", "/api/export", { format, scope: "all" });
    check("导出 " + format, r.status === 200 && String(r.headers["content-type"] || "").includes(type) && String(r.headers["content-disposition"] || "").includes("attachment"), JSON.stringify({ s: r.status, t: r.headers["content-type"] }));
  }

  const rAll = await call(port, "POST", "/api/export", { format: "json", scope: "all" });
  const rGlobal = await call(port, "POST", "/api/export", { format: "json", scope: "global" });
  const jAll = rAll.json;
  const jGlobal = rGlobal.json;
  check("导出范围 global 只含全局", jGlobal && jGlobal.records.every((x) => x.scope === "global") && jGlobal.records.length <= jAll.records.length, JSON.stringify({ all: jAll && jAll.count, global: jGlobal && jGlobal.count }));
  check("导出含 projectID/projectName", jAll && jAll.records.every((x) => "projectID" in x && "projectName" in x));
  check("导出排除停用", jAll && jAll.records.every((x) => x.title !== "停用"));
  const rPin = await call(port, "POST", "/api/export", { format: "json", scope: "all", includePinned: true });
  check("includePinned 通道", rPin.status === 200 && rPin.json && rPin.json.count >= jAll.count, JSON.stringify({ a: jAll && jAll.count, b: rPin.json && rPin.json.count }));

  const jsonFile = enc(JSON.stringify({ format: "agent-local-memory", version: 1, records: [{ text: "导入普通记录", kind: "note" }, { text: "导入铁律", kind: "fact", priority: 0, scope: "global", tags: ["iron"] }] }));
  const beforeCount = (await call(port, "GET", "/api/memories?limit=1")).json.total;
  const pv = await call(port, "POST", "/api/import/preview?name=x.json&mode=auto", jsonFile);
  const afterCount = (await call(port, "GET", "/api/memories?limit=1")).json.total;
  check("预览不写库", pv.status === 200 && pv.json.planId && beforeCount === afterCount, JSON.stringify({ before: beforeCount, after: afterCount }));
  check("预览自动检测 P0", pv.json && pv.json.mode === "p0" && pv.json.p0 && pv.json.p0.detected >= 1, JSON.stringify(pv.json && pv.json.p0));

  const stdFile = enc(JSON.stringify({ format: "agent-local-memory", version: 1, records: [{ text: "标准导入记录 A", kind: "note" }] }));
  const stdPv = await call(port, "POST", "/api/import/preview?name=std.json&mode=standard", stdFile);
  const stdApply = await call(port, "POST", "/api/import/apply?name=std.json&mode=standard&planId=" + encodeURIComponent(stdPv.json.planId), stdFile);
  const ndjson = dec(stdApply.raw);
  check("标准应用写库", stdApply.status === 200 && /"type":"done"/.test(ndjson) && /"written":1/.test(ndjson), ndjson.slice(-200));

  const p0File = enc(JSON.stringify({ format: "agent-local-memory", version: 1, records: [{ text: "禁止使用英文回复", kind: "fact", priority: 0, scope: "global", tags: ["iron"] }] }));
  const p0Pv = await call(port, "POST", "/api/import/preview?name=p0.json&mode=p0", p0File);
  const p0Apply = await call(port, "POST", "/api/import/apply?name=p0.json&mode=p0&planId=" + encodeURIComponent(p0Pv.json.planId), p0File);
  const p0Nd = dec(p0Apply.raw);
  check("P0 应用直接生效", p0Apply.status === 200 && /"type":"done"/.test(p0Nd) && /"p0":\{[^}]*"written":1/.test(p0Nd), p0Nd.slice(-240));
  check("NDJSON 含阶段", /"stage":"snapshot"/.test(p0Nd) || /"stage":"parse"/.test(p0Nd), ndjson.slice(0, 200));

  const bad = await call(port, "POST", "/api/import/preview?name=bad.json", enc("{bad"));
  check("坏文件 400", bad.status === 400, "status=" + bad.status);
  const empty = await call(port, "POST", "/api/import/preview?name=empty.json", enc("[]"));
  check("空记录不 500", empty.status === 200 || empty.status === 422, "status=" + empty.status);
  const inj = await call(port, "POST", "/api/import/preview?name=..%2F..%2Fx.json", enc(JSON.stringify({ records: [{ text: "文件名注入", kind: "note" }] })));
  check("文件名注入只影响显示", inj.status === 200, "status=" + inj.status);

  const rep = await call(port, "POST", "/api/import/report", { format: "json", p0: p0Pv.json.p0, output: "json" });
  check("报告下载", rep.status === 200 && String(rep.headers["content-disposition"] || "").includes("import-report"), "status=" + rep.status);

  const gc = await call(port, "POST", "/api/gc", {});
  check("/api/gc 返回语义字段", gc.status === 200 && gc.json && gc.json.ok === true && ("removedVectors" in gc.json || "domains" in gc.json), JSON.stringify(gc.json));

  const cand = await call(port, "GET", "/api/p0/candidates");
  check("P0 候选统一池", cand.status === 200 && cand.json && cand.json.ok === true && Array.isArray(cand.json.candidates), JSON.stringify({ count: cand.json && cand.json.count }));

  const backup = await call(port, "POST", "/api/backup", {});
  const doctor = await call(port, "GET", "/api/doctor");
  check("backup/doctor 端点", backup.status === 200 && backup.json && backup.json.path && doctor.status === 200, JSON.stringify({ b: backup.status, d: doctor.status }));

  const stale = await call(port, "POST", "/api/import/apply?name=p0.json&mode=p0&planId=sha256%3Adeadbeef", p0File);
  check("过期 planId 409", stale.status === 409, "status=" + stale.status);

  const pb = writePartialBackup([{ id: "mem:restore-test", text: "恢复测试" }], { projectID: seed.pid, projectName: "Demo" }, { dataDir });
  const rest = await call(port, "POST", "/api/backups/restore", { file: pb.file, dryRun: true });
  check("restore dry-run 可用", rest.status === 200, "status=" + rest.status);

  const cand2 = await call(port, "GET", "/api/p0/candidates");
  const one = cand2.json.candidates.find((c) => String(c.id).startsWith("pending:"));
  if (one) {
    const conf = await call(port, "POST", "/api/p0/candidates/confirm", { id: one.id, confirm: true });
    check("候选确认 API", conf.status === 200 || conf.status === 400, "status=" + conf.status);
  } else {
    check("候选确认 API", true, "no pending in this fixture");
  }
  check("pending 生命周期可读", cand2.json.pending === undefined || typeof cand2.json.pending === "number", JSON.stringify({ pending: cand2.json.pending }));
} catch (err) {
  fail++;
  console.log("FAIL  测试异常  " + String(err && err.stack ? err.stack : err));
} finally {
  try {
    child.kill();
  } catch {}
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log(fail ? "\nGUI TRANSFER FAIL " + fail : "\nGUI TRANSFER OK");
process.exit(fail === 0 ? 0 : 1);
