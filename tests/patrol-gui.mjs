// 1.5.5 Agent 巡检 GUI/API：生成任务、列表、详情、报告、本机写防护、队列上限。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { submitFindings } from "../engine/patrol-agent.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const serverPath = join(here, "..", "engine", "gui-server.mjs");
const htmlPath = join(here, "..", "gui", "index.html");

const root = mkdtempSync(join(tmpdir(), "am-patrol-gui-"));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const enc = (s) => new TextEncoder().encode(String(s));
const dec = (u) => new TextDecoder().decode(u);

function call(port, method, path, body, headers = {}) {
  return new Promise((resolve) => {
    const data = body === undefined ? new Uint8Array(0) : enc(JSON.stringify(body));
    const len = data.byteLength;
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { "content-type": "application/json", "content-length": len, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c instanceof Uint8Array ? c : enc(c)));
        res.on("end", () => {
          let size = 0;
          for (const c of chunks) size += c.byteLength;
          const raw = new Uint8Array(size);
          let off = 0;
          for (const c of chunks) {
            raw.set(c, off);
            off += c.byteLength;
          }
          let json = null;
          try {
            json = JSON.parse(dec(raw));
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json });
        });
      },
    );
    req.on("error", (err) => resolve({ status: 0, error: String(err) }));
    if (data.byteLength) req.write(data);
    req.end();
  });
}

const dataDir = join(root, "data");
const projectDir = join(root, "proj");
const seed = openMemory({ projectDir, dataDir, detectRoot: false });
const s1 = await seed.add({ text: "巡检种子一", title: "种子一", kind: "fact", scope: "global", priority: 1, deferEmbed: true });
const s2 = await seed.add({ text: "巡检种子二", title: "种子二", kind: "note", scope: "project", priority: 4, deferEmbed: true });
seed.flush();

const port = 13200 + Math.floor(Math.random() * 300);
const child = spawn(process.execPath, [serverPath, "--port", String(port), "--data-dir", dataDir, "--project", projectDir, "--no-auth"], {
  stdio: "ignore",
  windowsHide: true,
});

try {
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    const h = await call(port, "GET", "/health");
    ready = h.status === 200;
    if (!ready) await new Promise((r) => setTimeout(r, 100));
  }
  check("GUI 启动 /health", ready, "port=" + port);

  const g0 = await call(port, "GET", "/api/patrol");
  check("GET /api/patrol 含 config/tasks/hosts", g0.status === 200 && g0.json && g0.json.ok && g0.json.config && Array.isArray(g0.json.tasks) && Array.isArray(g0.json.hosts) && g0.json.hosts.length >= 5);

  const made = await call(port, "POST", "/api/patrol/task", { limit: 1, since: "7d", host: "codex", model: "gui-model" });
  check("POST /api/patrol/task 生成成功", made.status === 200 && made.json && made.json.ok && made.json.id && made.json.file, JSON.stringify({ s: made.status, c: made.json && made.json.code }));

  const cross = await call(port, "POST", "/api/patrol/task", { limit: 1 }, { origin: "http://evil.example" });
  check("跨站 Origin 被拒", cross.status === 403, JSON.stringify({ s: cross.status, j: cross.json }));

  const badType = await call(port, "POST", "/api/patrol/task", { limit: 1 }, { "content-type": "text/plain" });
  check("非 JSON Content-Type 被拒", badType.status === 415 && badType.json && badType.json.code === "PATROL_CONTENT_TYPE_INVALID");

  const tooBig = await call(port, "POST", "/api/patrol/task", { limit: 1, pad: "x".repeat(17000) });
  check("超大 body 被拒", tooBig.status === 413 && tooBig.json && tooBig.json.code === "PATROL_BODY_TOO_LARGE");

  const list = await call(port, "GET", "/api/patrol");
  check("生成后任务在列表首位", list.json && list.json.tasks && list.json.tasks[0] && list.json.tasks[0].id === made.json.id);

  const detail = await call(port, "GET", "/api/patrol/task?id=" + encodeURIComponent(made.json.id));
  check("GET 任务详情含审阅宿主", detail.status === 200 && detail.json && detail.json.task && detail.json.task.id === made.json.id && detail.json.status === "pending" && detail.json.task.reviewer && detail.json.task.reviewer.host === "codex" && detail.json.task.reviewer.model === "gui-model");

  const missing = await call(port, "GET", "/api/patrol/task?id=patrol-20200101-000000-zzzz");
  check("不存在任务 404", missing.status === 404);

  const noReport = await call(port, "GET", "/api/patrol/report?id=" + encodeURIComponent(made.json.id));
  check("未提交报告 404", noReport.status === 404);

  const stopMade = await call(port, "POST", "/api/patrol/task", { limit: 1, since: "7d", host: "codex", model: "gui-model" });
  const stopped = await call(port, "POST", "/api/patrol/stop", { id: stopMade.json.id });
  const stopDetail = await call(port, "GET", "/api/patrol/task?id=" + encodeURIComponent(stopMade.json.id));
  check("停止任务 API", stopped.status === 200 && stopDetail.json.status === "cancelled");
  const deleted = await call(port, "POST", "/api/patrol/delete", { id: stopMade.json.id, yes: true });
  const afterDelete = await call(port, "GET", "/api/patrol/task?id=" + encodeURIComponent(stopMade.json.id));
  check("删除任务 API", deleted.status === 200 && afterDelete.status === 404);

  const taskFile = join(dataDir, "patrol", "tasks", made.json.id + ".json");
  const task = JSON.parse(readFileSync(taskFile, "utf8"));
  const ids = task.candidates.map((c) => c.id);
  const sub = submitFindings(dataDir, made.json.id, { taskId: made.json.id, reviewedIds: ids, findings: [] });
  const report = await call(port, "GET", "/api/patrol/report?id=" + encodeURIComponent(made.json.id));
  check("提交后报告 200 且为 Markdown", sub.ok && report.status === 200 && String(report.json.markdown || "").includes("未发现问题"));

  const saveAgent = await call(port, "POST", "/api/patrol", { enabled: true, provider: "agent", host: "codex", model: "gui-model" });
  check("provider=agent 保存宿主与模型", saveAgent.status === 200 && saveAgent.json.config.provider === "agent" && saveAgent.json.config.host === "codex" && saveAgent.json.config.model === "gui-model");

  const tasksDir = join(dataDir, "patrol", "tasks");
  mkdirSync(tasksDir, { recursive: true });
  for (let i = 0; i < 20; i++) {
    const id = "patrol-20260101-000000-q" + String(i).padStart(3, "0");
    writeFileSync(join(tasksDir, id + ".json"), JSON.stringify({ schema: "agent-memory.patrol.task/v1", id, createdAt: new Date(Date.now() - i * 1000).toISOString(), status: "pending", summary: { candidates: 1 } }), "utf8");
  }
  const full = await call(port, "POST", "/api/patrol/task", { limit: 1 });
  check("pending 队列满 429", full.status === 429 && full.json && full.json.code === "PATROL_TASK_QUEUE_FULL");

  const html = readFileSync(htmlPath, "utf8");
  check(
    "GUI DOM 含 agent、宿主、可检索模型、独立巡检菜单与按钮",
    html.includes('value="agent"') && html.includes('id="patrolHost"') && html.includes('id="patrolDetect"') && html.includes('id="patrolModelList"') && html.includes('id="patrolModelToggle"') && html.includes('class="combo"') && html.includes('id="patrolTpl"') && html.includes('data-panel="system"') && html.includes('id="patrolTask"') && html.includes('id="patrolRefresh"') && html.includes('id="patrolTasks"') && html.includes('id="patrolReport"') && html.includes("alm-tabs"),
  );

  check("种子记录存在", Boolean(s1 && s2));
} finally {
  try {
    child.kill();
  } catch {}
  await new Promise((r) => setTimeout(r, 300));
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("");
if (fail) {
  console.log("PATROL GUI FAIL(" + fail + ")");
  process.exit(1);
}
console.log("PATROL GUI OK(" + pass + ")");
process.exit(0);
