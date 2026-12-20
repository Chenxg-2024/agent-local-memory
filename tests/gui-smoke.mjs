// GUI smoke: 启动 gui-server，走 stats/list/search/add/delete/config/doctor/skills/logs
import { mkdtempSync } from "node:fs";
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

const dataDir = mkdtempSync(join(tmpdir(), "am-gui-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-gui-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });
await mem.add({ text: "GUI 测试：发布代号 ZEBRA-7788", kind: "fact", title: "GUI 测试" });
mem.flush();

const port = 11000 + Math.floor(Math.random() * 200);
const child = spawn(process.execPath, ["engine/gui-server.mjs", "--port", String(port), "--data-dir", dataDir, "--project", projectDir, "--no-auth"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdio: "ignore",
});

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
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
  const stats = await call("GET", "/api/stats");
  check("stats 返回项目计数", stats.status === 200 && stats.json.projectCount >= 1, JSON.stringify(stats.json && stats.json.projectCount));
  const list = await call("GET", "/api/memories?limit=5");
  check("list 返回条目", list.status === 200 && list.json.items.length >= 1, String(list.json && list.json.items.length));
  const search = await call("GET", "/api/memories?q=ZEBRA-7788");
  check("search 命中", search.status === 200 && search.json.items.some((x) => String(x.text).includes("ZEBRA-7788")), String(search.json && search.json.total));
  const add = await call("POST", "/api/memories", { text: "GUI 写入测试", kind: "note", q1: true, q2: true, q3: true });
  check("add 写入", add.status === 200 && add.json.ok === true && add.json.id, String(add.json && add.json.id));
  const del = await call("DELETE", "/api/memories/" + encodeURIComponent(add.json.id));
  check("delete 删除", del.status === 200 && del.json.ok === true, JSON.stringify(del.json));
  const cfg = await call("GET", "/api/config");
  check("config 返回参数", cfg.status === 200 && cfg.json.params && cfg.json.params.hotWindow, String(cfg.json && cfg.json.params && cfg.json.params.hotWindow));
  const doc = await call("GET", "/api/doctor");
  check("doctor 返回", doc.status === 200 && Array.isArray(doc.json.problems), String(doc.json && doc.json.problems && doc.json.problems.length));
  const skills = await call("GET", "/api/skills");
  check("旧 skills API 410", skills.status === 410, String(skills.status));
  const logs = await call("GET", "/api/logs?limit=5");
  check("logs 返回文本", logs.status === 200 && typeof logs.json.text === "string", String(logs.json && logs.json.text && logs.json.text.length));

  // 全部项目视图：跨项目编辑/删除必须能按记录自己的 projectID 路由。
  const project2 = mkdtempSync(join(tmpdir(), "am-gui-proj2-"));
  const mem2 = openMemory({ projectDir: project2, dataDir, detectRoot: false });
  const r2 = await mem2.add({ text: "跨项目编辑目标 ZEBRA-9900", kind: "note", title: "跨项目" });
  mem2.flush();
  const edit = await call("PATCH", "/api/memories/" + encodeURIComponent(r2.id), { text: "跨项目编辑后 ZEBRA-9901", title: "跨项目改", q1: true, q2: true, q3: true });
  check("全部项目视图可编辑跨项目记录", edit.status === 200 && edit.json.ok === true, JSON.stringify(edit.json));
  const got = await call("GET", "/api/memories/" + encodeURIComponent(r2.id));
  check("编辑保留 id 且正文更新", got.status === 200 && got.json.record.id === r2.id && String(got.json.record.text).includes("ZEBRA-9901"), String(got.json && got.json.record && got.json.record.text));
  const del2 = await call("DELETE", "/api/memories/" + encodeURIComponent(r2.id));
  check("全部项目视图可删除跨项目记录", del2.status === 200 && del2.json.ok === true, JSON.stringify(del2.json));

  const add3 = await call("POST", "/api/memories", { text: "停用可见性测试 ZEBRA-9902", kind: "note", q1: true, q2: true, q3: true });
  await call("PATCH", "/api/memories/" + encodeURIComponent(add3.json.id), { disabled: true });
  const allList = await call("GET", "/api/memories?all=1&limit=100");
  const found3 = (allList.json.items || []).find((x) => x.id === add3.json.id);
  check("全部项目视图包含已停用记录", allList.status === 200 && !!found3 && found3.disabled === true, JSON.stringify(found3 && found3.disabled));
  await call("DELETE", "/api/memories/" + encodeURIComponent(add3.json.id));
  try { mem2.flush(); } catch {}
} finally {
  child.kill();
  try {
    mem.flush();
  } catch {}
}

console.log(fail === 0 ? "\nGUI OK" : "\nGUI FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
