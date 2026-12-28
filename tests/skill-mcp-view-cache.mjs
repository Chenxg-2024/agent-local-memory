// Author: Ansel · Chen
// 1.6.0-fixed-r2 T204：Skill/MCP 视图缓存 + 后台刷新（worker 计算、TTL、写后失效、超时态不阻塞主线程）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverSrc = fs.readFileSync(path.join(ROOT, "engine", "gui-server.mjs"), "utf8");
const skillWorkerPath = path.join(ROOT, "engine", "skill-view-worker.mjs");
const skillWorkerSrc = fs.existsSync(skillWorkerPath) ? fs.readFileSync(skillWorkerPath, "utf8") : "";
const snapshotWorkerSrc = fs.readFileSync(path.join(ROOT, "engine", "plugin-snapshot-worker.mjs"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + String(detail).slice(0, 260) : ""));
  if (ok) pass++;
  else fail++;
};
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

const mcpListRoute = (serverSrc.match(/if \(p === "\/api\/mcp-plugins" && method === "GET"\) \{[\s\S]*?\n  \}/) || [""])[0];
const mcpSummaryRoute = (serverSrc.match(/if \(p === "\/api\/mcp-plugins\/summary" && method === "GET"\) \{[\s\S]*?\n  \}/) || [""])[0];
const skillGetRoute = (serverSrc.match(/if \(p === "\/api\/skill-registry" && method === "GET"\) \{[\s\S]*?\n  \}/) || [""])[0];

check("skill-view-worker.mjs 存在且在工作线程计算 listSkills/skillRegistryStats/skillLocalCallable（query 消息）", !!skillWorkerSrc && skillWorkerSrc.includes('from "node:worker_threads"') && skillWorkerSrc.includes("listSkills(dd") && skillWorkerSrc.includes("skillRegistryStats(dd") && skillWorkerSrc.includes("skillLocalCallable(dd") && skillWorkerSrc.includes('m.type === "query"'), "");
check("gui-server Skill 视图走 worker 缓存（默认 TTL 30000/wait 1500）+ 写后失效函数", serverSrc.includes('snapshotArg("skill-view-cache-ttl-ms", 30000)') && serverSrc.includes('snapshotArg("skill-view-wait-ms", 1500)') && serverSrc.includes('new URL("./skill-view-worker.mjs"') && serverSrc.includes("function getSkillView(") && serverSrc.includes("function invalidateSkillViewCache()") && serverSrc.includes("invalidateViewCachesForWrite(parsed.pathname)"), "");
check("Skill GET 路由改走 getSkillView（不再直接 libListSkills）", skillGetRoute.includes("await getSkillView(cacheKey") && !skillGetRoute.includes("libListSkills(") && !skillGetRoute.includes("skillLocalCallable("), "");
check("MCP GET/summary 走 ngSnapshot 缓存（不再同步 listPlugins）；快照 worker 回传 seq", mcpListRoute.includes("await ngSnapshot()") && !mcpListRoute.includes("listPlugins(") && mcpSummaryRoute.includes("await ngSnapshot()") && !mcpSummaryRoute.includes("listPlugins(") && /type:\s*"snapshot",\s*seq,/.test(snapshotWorkerSrc) && serverSrc.includes("m.seq !== undefined && Number(m.seq) !== snapshotPendingSeq") && serverSrc.includes("function invalidateMcpViewCache()"), "");
check("MCP 写后失效接入（skill-registry/host-skills/market-skills + mcp-plugins/mcp-admission/market-plugins）", serverSrc.includes('pathname.startsWith("/api/skill-registry")') && serverSrc.includes('pathname.startsWith("/api/host-skills/action")') && serverSrc.includes('pathname.startsWith("/api/market/skills")') && serverSrc.includes('pathname.startsWith("/api/mcp-plugins")') && serverSrc.includes('pathname.startsWith("/api/mcp-admission")') && serverSrc.includes('pathname.startsWith("/api/market/plugins")'), "");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-view-cache-"));
const dataDir = path.join(root, "data");
const projDir = path.join(root, "proj");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });

async function withServer(extraArgs, fn) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", dataDir, "--project", projDir, "--no-auth", ...extraArgs], { stdio: "ignore", windowsHide: true });
  const base = "http://127.0.0.1:" + port;
  async function req(p, opts = {}) {
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.ms || 6000);
    try {
      const r = await fetch(base + p, { method: opts.method || "GET", headers: opts.body ? { "content-type": "application/json" } : undefined, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ctrl.signal });
      const j = await r.json().catch(() => null);
      return { status: r.status, json: j, ms: Date.now() - t0 };
    } catch (e) {
      return { status: 0, error: String((e && e.message) || e), ms: Date.now() - t0 };
    } finally { clearTimeout(timer); }
  }
  try {
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) break;
      const h = await req("/health", { ms: 1000 });
      if (h.status === 200) { await fn(req); return; }
      await sleep(100);
    }
    check("夹具后端启动就绪", false, "port=" + port);
  } finally {
    try { if (child.exitCode === null) child.kill(); } catch {}
    await sleep(200);
  }
}

try {
  // 场景 A：Skill 视图缓存/TTL/后台刷新/写后失效 + MCP 视图缓存/写后失效/TTL
  await withServer(["--skill-view-cache-ttl-ms", "400", "--skill-view-wait-ms", "2500", "--skill-view-test-delay-ms", "300", "--snapshot-ttl-ms", "250", "--snapshot-wait-ms", "1500", "--snapshot-test-delay-ms", "0"], async (req) => {
    const a1 = await req("/api/skill-registry/add", { method: "POST", body: { confirm: true, name: "t204-alpha", description: "T204 缓存测试技能甲", triggers: "t204缓存,视图缓存", scope: "global", level: "p1", body: "# t204 alpha\n" } });
    check("Skill 写接口（add alpha）成功并触发失效", a1.status === 200 && a1.json && a1.json.ok !== false && a1.json.status === "active", JSON.stringify({ status: a1.status, ok: a1.json && a1.json.ok, st: a1.json && a1.json.status }));

    const s1 = await req("/api/skill-registry?scope=global");
    const j1 = s1.json || {};
    const c1 = j1.computedAt;
    check("Skill 首次无缓存：worker 计算（注入延迟 300ms）→ 返回新数据 cached=false/stale=false 且含 alpha", s1.status === 200 && j1.ok === true && j1.cached === false && j1.stale === false && j1.cacheAgeMs === 0 && Number.isFinite(c1) && Array.isArray(j1.items) && j1.items.some((x) => x.name === "t204-alpha") && j1.stats && j1.stats.total >= 1 && s1.ms >= 260, JSON.stringify({ ms: s1.ms, cached: j1.cached, stale: j1.stale, computedAt: c1, total: j1.stats && j1.stats.total }));

    const s2 = await req("/api/skill-registry?scope=global");
    const j2 = s2.json || {};
    check("Skill TTL 内再次请求命中缓存（快速、cached=true、computedAt 相同）", s2.status === 200 && j2.cached === true && j2.stale === false && j2.computedAt === c1 && j2.cacheAgeMs >= 0 && j2.cacheAgeMs <= 400 && s2.ms < 200, JSON.stringify({ ms: s2.ms, cached: j2.cached, stale: j2.stale, age: j2.cacheAgeMs }));

    await sleep(500);
    const s3 = await req("/api/skill-registry?scope=global");
    const j3 = s3.json || {};
    check("Skill TTL(400ms) 过期：立即返回旧缓存 stale=true（仍在 worker 300ms 计算期间）", s3.status === 200 && j3.cached === true && j3.stale === true && j3.computedAt === c1 && j3.cacheAgeMs > 400 && j3.items.some((x) => x.name === "t204-alpha") && s3.ms < 200, JSON.stringify({ ms: s3.ms, cached: j3.cached, stale: j3.stale, age: j3.cacheAgeMs }));
    const rt = await req("/api/runtime");
    check("Skill 后台刷新期间主线程不被阻塞（/api/runtime 快速 200）", rt.status === 200 && rt.json && rt.json.ok === true && rt.ms < 200, JSON.stringify({ ms: rt.ms, status: rt.status }));
    const s3b = await req("/api/skill-registry?scope=global");
    check("Skill 后台刷新 single-flight：并发/紧邻请求仍立即返回旧缓存 stale=true", s3b.status === 200 && s3b.json && s3b.json.stale === true && s3b.json.computedAt === c1 && s3b.ms < 200, JSON.stringify({ ms: s3b.ms, stale: s3b.json && s3b.json.stale }));

    await sleep(650);
    const s4 = await req("/api/skill-registry?scope=global");
    const j4 = s4.json || {};
    const c2 = j4.computedAt;
    check("Skill 后台刷新完成后：返回新缓存 stale=false、computedAt 更新、cacheAgeMs 小", s4.status === 200 && j4.cached === true && j4.stale === false && c2 > c1 && j4.cacheAgeMs >= 0 && j4.cacheAgeMs <= 400 && j4.items.some((x) => x.name === "t204-alpha"), JSON.stringify({ ms: s4.ms, stale: j4.stale, computedAt: c2, age: j4.cacheAgeMs }));

    const a2 = await req("/api/skill-registry/add", { method: "POST", body: { confirm: true, name: "t204-beta", description: "T204 缓存测试技能乙", triggers: "t204缓存,写失效", scope: "global", level: "p1", body: "# t204 beta\n" } });
    const s5 = await req("/api/skill-registry?scope=global");
    const j5 = s5.json || {};
    check("Skill 写后失效：add beta 后 GET 重新 worker 计算（cached=false、含 beta、computedAt 更新）", a2.status === 200 && a2.json && a2.json.ok !== false && s5.status === 200 && j5.cached === false && j5.stale === false && j5.computedAt > c2 && j5.items.some((x) => x.name === "t204-beta") && j5.items.some((x) => x.name === "t204-alpha") && s5.ms >= 260, JSON.stringify({ ms: s5.ms, cached: j5.cached, computedAt: j5.computedAt, hasBeta: j5.items && j5.items.some((x) => x.name === "t204-beta") }));

    const m1r = await req("/api/mcp-plugins");
    const m1 = m1r.json || {};
    const mc1 = m1.computedAt;
    check("MCP 列表 GET 走 ngSnapshot 缓存（stale=false、snapAgeMs 数值、computedAt>0、items 数组）", m1r.status === 200 && m1.ok === true && m1.stale === false && Number.isFinite(mc1) && mc1 > 0 && Number.isFinite(m1.snapAgeMs) && m1.snapAgeMs >= 0 && Array.isArray(m1.items) && Number.isFinite(m1.total), JSON.stringify({ ms: m1r.ms, stale: m1.stale, snapAgeMs: m1.snapAgeMs, computedAt: mc1, items: m1.items && m1.items.length }));

    const m2r = await req("/api/mcp-plugins/summary");
    const m2 = m2r.json || {};
    check("MCP summary 复用同一快照缓存（同 computedAt、stale=false、items 数组）", m2r.status === 200 && m2.ok === true && m2.summary === true && m2.stale === false && m2.computedAt === mc1 && Array.isArray(m2.items), JSON.stringify({ ms: m2r.ms, computedAt: m2.computedAt, same: m2.computedAt === mc1, stale: m2.stale }));

    const off = await req("/api/mcp-plugins/enabled", { method: "POST", body: { enabled: false, confirm: true } });
    const m3r = await req("/api/mcp-plugins");
    const m3 = m3r.json || {};
    check("MCP 写后失效：enabled=false 后 GET 返回新 enabled=false 且 computedAt 更新（旧快照未复用）", off.status === 200 && off.json && off.json.ok === true && m3r.status === 200 && m3.enabled === false && m3.stale === false && m3.computedAt > mc1, JSON.stringify({ off: off.status, enabled: m3.enabled, stale: m3.stale, computedAt: m3.computedAt }));
    const on = await req("/api/mcp-plugins/enabled", { method: "POST", body: { enabled: true, confirm: true } });
    const m4r = await req("/api/mcp-plugins");
    const m4 = m4r.json || {};
    const mc4 = m4.computedAt;
    check("MCP 再次写后失效：enabled=true 恢复且 computedAt 继续更新", on.status === 200 && on.json && on.json.ok === true && m4r.status === 200 && m4.enabled === true && m4.stale === false && m4.computedAt > m3.computedAt, JSON.stringify({ enabled: m4.enabled, computedAt: m4.computedAt }));

    await sleep(320);
    const m5r = await req("/api/mcp-plugins");
    const m5 = m5r.json || {};
    check("MCP 视图 TTL(250ms) 过期后刷新：stale=false 且 computedAt 更新（非旧缓存）", m5r.status === 200 && m5.ok === true && m5.stale === false && m5.computedAt > mc4 && m5.enabled === true, JSON.stringify({ ms: m5r.ms, stale: m5.stale, computedAt: m5.computedAt }));
  });

  // 场景 B：慢 worker 超时/陈旧态与主线程不阻塞
  await withServer(["--skill-view-cache-ttl-ms", "400", "--skill-view-wait-ms", "120", "--skill-view-test-delay-ms", "900", "--snapshot-ttl-ms", "800", "--snapshot-wait-ms", "120", "--snapshot-test-delay-ms", "400"], async (req) => {
    const rt0 = await req("/api/runtime");
    check("首屏/运行态接口不等待慢 worker（启动后 /api/runtime 快速 200）", rt0.status === 200 && rt0.json && rt0.json.ok === true && rt0.ms < 200, JSON.stringify({ ms: rt0.ms }));

    const sk = await req("/api/skill-registry?scope=global");
    const sj = sk.json || {};
    check("Skill 首次慢(900ms)>等待(120ms)：返回超时陈旧态 timeout=true/stale=true/items=[]/error 清晰，不挂起", sk.status === 200 && sj.ok === true && sj.timeout === true && sj.stale === true && sj.cached === false && Array.isArray(sj.items) && sj.items.length === 0 && String(sj.error || "").includes("Skill 视图加载超时") && sk.ms < 600, JSON.stringify({ ms: sk.ms, timeout: sj.timeout, stale: sj.stale, error: sj.error }));

    const mc0 = await req("/api/mcp-plugins");
    const mj0 = mc0.json || {};
    check("MCP 首次慢(400ms)>等待(120ms)：返回 stale=true 空快照（snapAgeMs=null），无主线程同步扫描", mc0.status === 200 && mj0.ok === true && mj0.stale === true && mj0.snapAgeMs === null && Array.isArray(mj0.items) && mj0.items.length === 0 && mc0.ms < 500, JSON.stringify({ ms: mc0.ms, stale: mj0.stale, snapAgeMs: mj0.snapAgeMs, items: mj0.items && mj0.items.length }));
    await sleep(520);
    const mc1 = await req("/api/mcp-plugins");
    const mj1 = mc1.json || {};
    check("MCP worker 回传后 TTL 内返回新鲜快照（stale=false、snapAgeMs 数值、computedAt>0）", mc1.status === 200 && mj1.ok === true && mj1.stale === false && Number.isFinite(mj1.snapAgeMs) && mj1.computedAt > 0 && Array.isArray(mj1.items), JSON.stringify({ ms: mc1.ms, stale: mj1.stale, snapAgeMs: mj1.snapAgeMs, computedAt: mj1.computedAt }));
  });
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

console.log("\nSKILL MCP VIEW CACHE OK pass=" + pass + " fail=" + fail);
if (fail) process.exit(1);
