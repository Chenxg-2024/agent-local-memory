// 1.5.6 D2/D3：GUI Skill 库 API（列表/添加/批准/拒绝/召回/正文/410）。
import { mkdtempSync, rmSync, mkdirSync, cpSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { registerBuiltins } from "../engine/skill-registry.mjs";
import { syncTargets } from "../engine/skills.mjs";

const root = mkdtempSync(join(tmpdir(), "am-skillgui-"));
const data = join(root, "data");
const proj = join(root, "proj");
mkdirSync(data, { recursive: true });
mkdirSync(proj, { recursive: true });
const builtinRoot = join(root, "builtin");
cpSync(fileURLToPath(new URL("../skills", import.meta.url)), builtinRoot, { recursive: true });
registerBuiltins(data, builtinRoot);

const server = fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url));
const port = 13800 + Math.floor(Math.random() * 1000);
const child = spawn(process.execPath, [server, "--port", String(port), "--data-dir", data, "--project", proj], {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const base = `http://127.0.0.1:${port}`;
let token = "";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (path, opts) => {
  const headers = Object.assign({}, token ? { authorization: "Bearer " + token } : {}, (opts && opts.headers) || {});
  const r = await fetch(base + path, Object.assign({}, opts, { headers }));
  let body = null;
  try {
    body = await r.json();
  } catch {}
  return { status: r.status, body };
};
const post = (path, obj) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(obj),
  });

try {
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try {
      token = readFileSync(join(data, "http.token"), "utf8").trim();
    } catch {}
    try {
      const r = await fetch(base + "/api/health", { headers: token ? { authorization: "Bearer " + token } : {} });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(120);
  }
  check("GUI 启动", ready, base);
  if (!ready) throw new Error("gui-server 未就绪");

  const list0 = await api("/api/skill-registry?scope=global");
  check(
    "库列表只含 builtin",
    list0.status === 200 && list0.body.ok === true && list0.body.stats.total >= 3 && list0.body.items.some((x) => x.name === "project-governance"),
    JSON.stringify(list0.body.stats),
  );

  const noConfirm = await post("/api/skill-registry/add", {
    name: "gui-skill",
    description: "GUI 添加",
    triggers: "gui,测试",
    scope: "global",
    level: "p1",
    body: "# gui\n",
  });
  check("add 需 confirm", noConfirm.status === 400, String(noConfirm.status));

  const add = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-skill",
    description: "GUI 添加",
    triggers: "gui,测试",
    scope: "global",
    level: "p1",
    body: "# gui\n",
  });
  check("add P1 自动批准", add.status === 200 && add.body.ok !== false && add.body.status === "active", JSON.stringify(add.body).slice(0, 160));

  const list1 = await api("/api/skill-registry?scope=global");
  check("列表含新条目", list1.body.items.some((x) => x.name === "gui-skill"), "");

  const recall = await api("/api/skill-recall?q=" + encodeURIComponent("项目治理 台账 资产"));
  check(
    "召回测试命中",
    recall.status === 200 && recall.body.items.some((x) => x.name === "project-governance" && x.score >= 3 && x.card.includes("[skill]")),
    JSON.stringify(recall.body.items.map((x) => [x.name, x.score])),
  );

  const get = await api("/api/skill-registry/get?name=gui-skill");
  check("正文读取", get.status === 200 && get.body.item.text.includes("# gui"), "");

  const addP2 = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-p2",
    description: "候选",
    triggers: "候选",
    scope: "global",
    level: "p2",
    body: "# p2\n",
  });
  check("add P2 进候选", addP2.status === 200 && addP2.body.status === "candidate", JSON.stringify(addP2.body).slice(0, 120));
  const candList = await api("/api/skill-registry?scope=global&candidates=1");
  check("候选池可见", candList.body.items.some((x) => x.name === "gui-p2"), "");

  const approve = await post("/api/skill-registry/approve", { confirm: true, name: "gui-p2", level: "p1" });
  check("批准候选", approve.status === 200 && approve.body.status === "active", "");

  const addRej = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-rej",
    description: "拒绝",
    triggers: "拒绝",
    scope: "global",
    level: "p2",
    body: "# rej\n",
  });
  const reject = await post("/api/skill-registry/reject", { confirm: true, name: addRej.body.name });
  check("拒绝候选", reject.status === 200 && reject.body.status === "rejected", "");
  const listRej = await api("/api/skill-registry?scope=global&candidates=1");
  check("rejected 不进候选池", !listRej.body.items.some((x) => x.name === "gui-rej"), "");

  const addProj = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-proj",
    description: "项目级",
    triggers: "项目级",
    scope: "project",
    level: "p1",
    body: "# proj\n",
  });
  check("项目级添加", addProj.status === 200 && addProj.body.scope === "project", JSON.stringify(addProj.body).slice(0, 120));
  const projList = await api("/api/skill-registry?scope=project");
  check("项目级列表隔离", projList.body.items.some((x) => x.name === "gui-proj") && projList.body.items.every((x) => x.scope === "project"), "");
  const globalList = await api("/api/skill-registry?scope=global");
  check(
    "全局列表不含项目级",
    !globalList.body.items.some((x) => x.name === "gui-proj") && globalList.body.items.every((x) => x.scope === "global"),
    "",
  );

  const projCandAdd = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-proj-cand",
    description: "项目候选",
    triggers: "项目候选",
    scope: "project",
    level: "p2",
    body: "# cand\n",
  });
  const projApprove = await post("/api/skill-registry/approve", {
    confirm: true,
    name: projCandAdd.body.name,
    scope: "project",
    level: "p1",
  });
  check("项目级批准", projApprove.status === 200 && projApprove.body.status === "active", JSON.stringify(projApprove.body).slice(0, 120));
  const projRejAdd = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-proj-rej",
    description: "项目拒绝",
    triggers: "项目拒绝",
    scope: "project",
    level: "p2",
    body: "# rej\n",
  });
  const projReject = await post("/api/skill-registry/reject", {
    confirm: true,
    name: projRejAdd.body.name,
    scope: "project",
  });
  check("项目级拒绝", projReject.status === 200 && projReject.body.status === "rejected", JSON.stringify(projReject.body).slice(0, 120));

  const crossGlobal = await post("/api/skill-registry/approve", { confirm: true, name: "gui-skill", scope: "project" });
  check("全局记录不接受项目 scope", crossGlobal.status >= 400, String(crossGlobal.status));
  const crossProj = await post("/api/skill-registry/retire", { confirm: true, name: "gui-proj", scope: "global" });
  check("项目记录不接受全局 scope", crossProj.status >= 400, String(crossProj.status));

  const old = await api("/api/skills/preview?name=x");
  check("旧 preview 410", old.status === 410, String(old.status));

  const noToken = await fetch(base + "/api/skill-registry?scope=global");
  check("缺 token 401", noToken.status === 401, String(noToken.status));
  const noOrigin = await api("/api/skill-registry/approve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true, name: "gui-p2" }),
  });
  check("缺 origin 403", noOrigin.status === 403, String(noOrigin.status));

  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  const badPath = await post("/api/skill-registry/add", {
    confirm: true,
    name: "outside-skill",
    description: "越界",
    triggers: "越界",
    scope: "project",
    level: "p1",
    body: "# x\n",
    projectPath: outside,
  });
  check("未登记 projectPath 400", badPath.status === 400, String(badPath.status));

  mkdirSync(join(proj, ".opencode", "skills"), { recursive: true });
  const sync = await post("/api/skill-registry/sync", { confirm: true, name: "gui-proj", scope: "project" });
  const syncedFile = join(proj, ".opencode", "skills", "gui-proj", "SKILL.md");
  check("项目级同步", sync.status === 200 && sync.body.ok === true && existsSync(syncedFile), JSON.stringify(sync.body).slice(0, 160));

  writeFileSync(syncedFile, readFileSync(syncedFile, "utf8") + "\nUSER EDIT\n", "utf8");
  const unsync = await post("/api/skill-registry/unsync", { confirm: true, name: "gui-proj", scope: "project" });
  check(
    "用户改动 unsync 保留",
    unsync.status === 200 && unsync.body.skipped.length === 1 && existsSync(syncedFile),
    JSON.stringify(unsync.body).slice(0, 160),
  );

  const upd = await post("/api/skill-registry/update", {
    confirm: true,
    name: "gui-proj",
    scope: "project",
    body: "# gui-proj v2\n",
  });
  check("更新正文", upd.status === 200 && upd.body.version >= 2, JSON.stringify(upd.body).slice(0, 120));

  // 1.5.7：编辑可调等级/作用域（项目 ↔ 全局），移动后同步状态清零。
  const libProjList = await api("/api/skill-registry?scope=project&projectPath=" + encodeURIComponent(proj));
  const guiProj = (libProjList.body.items || []).find((s) => s.name === "gui-proj");
  const guiPid = guiProj ? guiProj.projectId : "";
  check("项目级条目可定位 projectId", !!guiPid, JSON.stringify(libProjList.body.items || []).slice(0, 120));
  const lvDown = await post("/api/skill-registry/update", { confirm: true, name: "gui-proj", fromScope: "project", fromProjectId: guiPid, level: "p2" });
  check("编辑降为 P2", lvDown.status === 200 && lvDown.body.level === 2, JSON.stringify(lvDown.body).slice(0, 120));
  const toGlobal = await post("/api/skill-registry/update", { confirm: true, name: "gui-proj", fromScope: "project", fromProjectId: guiPid, level: "p1", scope: "global" });
  check("项目→全局", toGlobal.status === 200 && toGlobal.body.scope === "global" && toGlobal.body.level === 1, JSON.stringify(toGlobal.body).slice(0, 140));
  const toProj = await post("/api/skill-registry/update", { confirm: true, name: "gui-proj", fromScope: "global", scope: "project", projectId: guiPid, level: "p1" });
  check(
    "全局→项目",
    toProj.status === 200 && toProj.body.scope === "project" && toProj.body.projectId === guiPid,
    JSON.stringify(toProj.body).slice(0, 140),
  );

  // 1.5.7 P1-5：作用域移动要清掉旧宿主副本，不能留下幽灵 skill。
  await post("/api/skill-registry/add", {
    confirm: true,
    name: "move-host",
    description: "move host cleanup",
    triggers: "mh1,mh2,mh3",
    scope: "project",
    projectId: guiPid,
    level: "p1",
    body: "# move host\n",
  });
  await post("/api/skill-registry/sync", { confirm: true, name: "move-host", scope: "project" });
  const mvFile = join(proj, ".opencode", "skills", "move-host", "SKILL.md");
  check("move 前已同步宿主", existsSync(mvFile), mvFile);
  const mvG = await post("/api/skill-registry/update", {
    confirm: true,
    name: "move-host",
    fromScope: "project",
    fromProjectId: guiPid,
    scope: "global",
    level: "p1",
  });
  check("move 到全局", mvG.status === 200 && mvG.body.scope === "global", JSON.stringify(mvG.body).slice(0, 120));
  check("move 清旧宿主副本", !existsSync(mvFile), String(existsSync(mvFile)));

  const p0add = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-p0",
    description: "P0 候选",
    triggers: "p0a,p0b,p0c",
    scope: "global",
    level: "p2",
    body: "# p0\n",
  });
  const p0ap = await post("/api/skill-registry/approve", { confirm: true, name: p0add.body.name, level: "p0" });
  check("P0 缺证据拒绝", p0ap.status === 400, String(p0ap.status) + " " + JSON.stringify(p0ap.body).slice(0, 120));

  const okPath = await api("/api/skill-registry?scope=project&projectPath=" + encodeURIComponent(proj));
  check("当前项目路径白名单通过", okPath.status === 200 && okPath.body.ok === true, String(okPath.status));
  const badPid = await api("/api/skill-registry?projectId=p_other");
  check("任意 projectId 400", badPid.status === 400, String(badPid.status));

  const rawPost = (action, obj) =>
    api("/api/skill-registry/" + action, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify(obj),
    });
  for (const [action, obj] of [
    ["approve", { name: "gui-p2" }],
    ["reject", { name: "gui-p2" }],
    ["update", { name: "gui-p2", body: "# x\n" }],
    ["sync", { name: "gui-p2" }],
    ["unsync", { name: "gui-p2" }],
    ["retire", { name: "gui-p2" }],
    ["index", {}],
  ]) {
    const r = await rawPost(action, obj);
    check("缺 confirm 400：" + action, r.status === 400, String(r.status));
  }
  const badPostPid = await rawPost("approve", { confirm: true, name: "gui-p2", projectId: "p_other" });
  check("POST 任意 projectId 400", badPostPid.status === 400, String(badPostPid.status));
  const longQ = await api("/api/skill-recall?q=" + "x".repeat(2001));
  check("recall q 超长 400", longQ.status === 400, String(longQ.status));

  const oldNoToken = await fetch(base + "/api/skills");
  check("旧 API 缺 token 仍 401", oldNoToken.status === 401, String(oldNoToken.status));

  const oldQ = await api("/api/skills?x=1");
  check("旧 API 带 query 仍 410", oldQ.status === 410, String(oldQ.status));
  const oldPost = await api("/api/skills/toggle", {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: "{}",
  });
  check("旧 API POST 410", oldPost.status === 410, String(oldPost.status));
  const oldDelete = await api("/api/skills", { method: "DELETE", headers: { origin: base } });
  check("旧 API DELETE 410", oldDelete.status === 410, String(oldDelete.status));
  for (const path of ["/api/skills/preview?name=x", "/api/skills/save", "/api/skills/delete", "/api/skills/move"]) {
    const r = path.includes("preview")
      ? await api(path)
      : await api(path, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: "{}" });
    check("旧子路径 410 " + path.split("?")[0], r.status === 410, String(r.status));
  }
  {
    const src = readFileSync(server, "utf8");
    const n = src.split(/\r?\n/).filter((l) => l.includes("/api/skills")).length;
    check("源码 /api/skills 只保留 410 两行", n === 2, String(n));
  }
  {
    const h = await api("/api/config/meta");
    check("digest 与 sha256 同值", !!h.body && !!h.body.digest && h.body.digest === h.body.sha256, String(h.body && h.body.digest || ""));
  }

  const evil = await post("/api/skill-registry/add", {
    confirm: true,
    name: "../../evil",
    description: "路径穿越",
    triggers: "evil",
    scope: "global",
    level: "p1",
    body: "# evil\n",
  });
  check(
    "技能名路径穿越被净化",
    evil.status === 200 && !/[\\/]/.test(evil.body.id) && !evil.body.id.includes(".."),
    JSON.stringify(evil.body.id),
  );

  const badScopeAdd = await post("/api/skill-registry/add", {
    confirm: true,
    name: "bad-scope",
    description: "x",
    triggers: "x",
    scope: "bad",
    level: "p1",
    body: "# x\n",
  });
  check("非法 scope 400", badScopeAdd.status === 400, String(badScopeAdd.status));
  const badScopeGet = await api("/api/skill-registry?scope=bad");
  check("GET 非法 scope 400", badScopeGet.status === 400, String(badScopeGet.status));
  const badLevel = await post("/api/skill-registry/approve", { confirm: true, name: "gui-p2", level: "p9" });
  check("非法 approve level 400", badLevel.status === 400, String(badLevel.status));
  const pidConflict = await api(
    "/api/skill-registry?projectPath=" + encodeURIComponent(proj) + "&projectId=p_other",
  );
  check("projectId 与 projectPath 冲突 400", pidConflict.status === 400, String(pidConflict.status));

  const p0addOk = await post("/api/skill-registry/add", {
    confirm: true,
    name: "gui-p0-ok",
    description: "P0 证据齐全",
    triggers: "pa,pb,pc",
    scope: "global",
    level: "p2",
    body: "# p0 ok\n",
  });
  const p0ok = await post("/api/skill-registry/approve", {
    confirm: true,
    name: p0addOk.body.name,
    level: "p0",
    evidence: ["proj-a", "proj-b", "proj-c"],
  });
  check("P0 证据齐全通过", p0ok.status === 200 && p0ok.body.level === 0, JSON.stringify(p0ok.body).slice(0, 120));

  // 1.5.7：P0 等级可调（需证据 ≥3），P0 不能落到项目级。
  const p0down = await post("/api/skill-registry/update", { confirm: true, name: "gui-p0-ok", level: "p1" });
  check("P0 降 P1", p0down.status === 200 && p0down.body.level === 1, JSON.stringify(p0down.body).slice(0, 100));
  const p0bad = await post("/api/skill-registry/update", { confirm: true, name: "gui-p0-ok", level: "p0", evidence: ["x"] });
  check("升 P0 证据不足 400", p0bad.status === 400, String(p0bad.status) + " " + JSON.stringify(p0bad.body).slice(0, 100));
  const p0up = await post("/api/skill-registry/update", {
    confirm: true,
    name: "gui-p0-ok",
    level: "p0",
    evidence: ["证据甲乙丙", "证据丁戊己", "证据庚辛壬"],
  });
  check("升 P0 带证据通过", p0up.status === 200 && p0up.body.level === 0, JSON.stringify(p0up.body).slice(0, 120));
  const p0proj = await post("/api/skill-registry/update", {
    confirm: true,
    name: "gui-p0-ok",
    level: "p0",
    scope: "project",
    projectId: guiPid,
    evidence: ["证据甲乙丙", "证据丁戊己", "证据庚辛壬"],
  });
  check("P0 + 项目级拒绝", p0proj.status === 400, String(p0proj.status) + " " + JSON.stringify(p0proj.body).slice(0, 120));

  // 1.5.8（用户裁定）：GUI 用户手动编辑是最高权限，P9→P4 不再要求三问；三问答案仍不落库。
  const p9add = await post("/api/memories", { text: "P9 门禁升级测试条目", priority: 9, kind: "note" });
  const p9id = (p9add.body.record && p9add.body.record.id) || p9add.body.id || "";
  check("P9 免三问写入", p9add.status === 200 && !!p9id, String(p9add.status) + " " + JSON.stringify(p9add.body).slice(0, 120));
  const noQ = await api("/api/memories/" + encodeURIComponent(p9id), {
    method: "PATCH",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ priority: 4 }),
  });
  check(
    "P9→P4 缺三问也可保存（用户最高权限）",
    noQ.status === 200 && noQ.body.record && Number(noQ.body.record.priority) === 4,
    String(noQ.status) + " " + JSON.stringify(noQ.body).slice(0, 100),
  );
  const withQ = await api("/api/memories/" + encodeURIComponent(p9id), {
    method: "PATCH",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ priority: 4, q1: true, q2: true, q3: true }),
  });
  check("P9→P4 补三问同样通过", withQ.status === 200, String(withQ.status) + " " + JSON.stringify(withQ.body).slice(0, 100));
  const rec9 = withQ.body.record || {};
  check("三问答案不落库", !("q1" in rec9) && !("q2" in rec9) && !("q3" in rec9), JSON.stringify(Object.keys(rec9).filter((k) => /^q[123]$/.test(k))));

  const fakeHome = join(root, "fakehome");
  mkdirSync(join(fakeHome, ".config", "opencode", "skills"), { recursive: true });
  const gt = syncTargets({ home: fakeHome, scope: "global" });
  check(
    "global 同步目标可由 home 注入",
    gt.some((t) => t.root.toLowerCase().includes("fakehome")),
    JSON.stringify(gt.map((t) => t.root)),
  );

  // 1.5.7：Skill 行菜单必须保留编辑入口并接通 registry update；get 需带 source 判定内置。
  const appSrc = readFileSync(fileURLToPath(new URL("../gui/app.js", import.meta.url)), "utf8");
  check("Skill 行菜单含编辑入口", appSrc.includes('data-act="edit">编辑</button>'), "");
  check("编辑弹窗接线 update", appSrc.includes("openSkillLibEdit") && appSrc.includes("/api/skill-registry/update"), "");
  check(
    "编辑弹窗含等级/作用域/证据",
    appSrc.includes('id="libLvl"') && appSrc.includes('id="libScopeSel"') && appSrc.includes('id="libEv"'),
    "",
  );
  check("P0 行数/体积限制提示", appSrc.includes("P0 正文限制：≤200 行、≤20KB"), "");
  check("强制同步入口", appSrc.includes('data-act="forceSync"') && appSrc.includes("force: true"), "");
  const cssSrc = readFileSync(fileURLToPath(new URL("../gui/style.css", import.meta.url)), "utf8");
  check("弹窗按钮水平并排 CSS", cssSrc.includes(".alm-modal-hd-actions { display: inline-flex; flex-direction: row;"), "");
  const srvSrc = readFileSync(fileURLToPath(new URL("../engine/gui-server.mjs", import.meta.url)), "utf8");
  check("get 返回 source/projectId", srvSrc.includes("source: item.source") && srvSrc.includes("projectId: item.projectId"), "");
  const getUpd = await api("/api/skill-registry/get?name=gui-p0-ok");
  check("get 正文与来源字段", getUpd.status === 200 && typeof getUpd.body.item.text === "string" && "source" in getUpd.body.item, JSON.stringify(getUpd.body.item || {}).slice(0, 120));
} finally {
  try {
    child.kill();
  } catch {}
  await wait(300);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL GUI OK(" + pass + ")");
