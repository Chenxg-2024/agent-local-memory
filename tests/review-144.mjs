// 1.4.4 代码审查报告回归：P0-1 / P0-2 / P1-3..6 / P2-8
import { mkdtempSync, writeFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { openMemory, projectIdOf } from "../engine/memory-engine.mjs";
import { VERSION } from "../engine/version.mjs";
import { JournalStore } from "../engine/journal-store.mjs";
import { redactText } from "../engine/redact.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const countRecords = (store) => [...store.map.keys()].filter((k) => k.startsWith("mem:")).length;

const dataDir = mkdtempSync(join(tmpdir(), "am-rv-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-rv-proj-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });

// ── P1-4：长中文提问的后半段主题也能命中 ──
await mem.add({ text: "发布窗口固定在每周五下午三点", kind: "fact", title: "发布窗口" });
await mem.add({ text: "构建工具统一使用 pnpm，禁止 npm", kind: "fact", title: "构建工具" });
await mem.add({
  text: ("构建 工具 发布 窗口 项目 说明 ").repeat(180),
  kind: "note",
  title: "超长项目日志",
});
mem.flush();
const longQuery = "背景说明：".repeat(20) + "发布窗口是什么时候";
const longHit = await mem.search(longQuery, { limit: 5 });
check(
  "长提问尾部主题命中",
  longHit.hits.some((h) => String(h.record.text).includes("发布窗口固定在")),
  "hits=" + longHit.hits.length,
);

// ── P1-5：长条目不再天然霸榜（精准事实排第一） ──
const rank = await mem.search("构建工具", { limit: 5 });
check(
  "精准短事实排第一",
  rank.hits[0] && String(rank.hits[0].record.text).includes("构建工具统一使用 pnpm"),
  rank.hits[0] ? String(rank.hits[0].record.text).slice(0, 40) : "none",
);

// ── P1-6：锁 pid 探活 / nonce 属主校验 ──
const lockBase = join(dataDir, "lock-test");
const lockPath = lockBase + ".lock";
const store = new JournalStore(lockBase);
writeFileSync(lockPath, JSON.stringify({ pid: 99999999, nonce: "dead", at: Date.now() }) + "\n", "utf8");
const t0 = Date.now();
await store.acquireLock();
check("死进程锁立即抢占", Date.now() - t0 < 3000, "ms=" + (Date.now() - t0));
store.releaseLock();
check("释放后锁文件消失", !existsSync(lockPath));
await store.acquireLock();
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: "foreign", at: Date.now() }) + "\n", "utf8");
store.releaseLock();
check("不删别人的锁（nonce 不匹配）", existsSync(lockPath));
try { (await import("node:fs")).unlinkSync(lockPath); } catch {}

// ── P2-8：云厂商 / 代码托管 / 支付密钥脱敏 ──
const samples = [
  "LTAI" + "5tAbCdEfGhIjKlMn",
  "AKID" + "zAbCdEfGhIjKlMnOpQrStUvWx",
  "AIza" + "SyA1234567890abcdefghijklmnopqrst",
  "glpat-" + "abcdefghijklmnopqrst",
  "sk_" + "live_" + "abcdefghijklmnopqrstuvwx",
];
for (const s of samples) {
  const r = redactText("key=" + s, "balanced");
  check("脱敏 " + s.slice(0, 8), r.hits.length > 0 && !r.text.includes(s), r.hits.join(","));
}

// ── P0-2：自动捕获默认 off；开启后写 note + ephemeral ──
const secret = "这是一段足够长的提问，用来验证自动捕获开关是否生效，长度超过二十个字。";
let before = countRecords(mem.store);
const offRun = spawnSync(
  process.execPath,
  ["engine/hook-bridge.mjs", "--data-dir", dataDir, "--project", projectDir, "--no-log"],
  { cwd: fileURLToPath(new URL("..", import.meta.url)), input: JSON.stringify({ prompt: secret, cwd: projectDir }), encoding: "utf8" },
);
mem.store.refresh(true);
let after = countRecords(mem.store);
const defaultCaptured = [...mem.store.map.values()].find((v) => v && typeof v.text === "string" && v.text.includes("这是一段足够长"));
check(
  "默认 prompt 写入提问（1.5.12 P0 第二批：项目域 P4 ephemeral）",
  offRun.status === 0 && after === before + 1 && defaultCaptured && defaultCaptured.kind === "note" && defaultCaptured.ephemeral === true && defaultCaptured.priority === 4 && (defaultCaptured.tags || []).includes("auto-capture"),
  JSON.stringify({ status: offRun.status, before, after, rec: defaultCaptured && { kind: defaultCaptured.kind, ephemeral: defaultCaptured.ephemeral, priority: defaultCaptured.priority, tags: defaultCaptured.tags } }),
);

// ── N2：默认注入条数 5（总字符预算不变） ──
await mem.config({ apply: { hookInjectEvery: 1 } });
for (let i = 1; i <= 6; i++) {
  await mem.add({ text: `CAPTOKEN 注入容量测试第 ${i} 条：这是用于验证多条注入的短事实。`, kind: "fact", title: "CAPTOKEN " + i });
}
mem.flush();
const capRun = spawnSync(
  process.execPath,
  ["engine/hook-bridge.mjs", "--data-dir", dataDir, "--project", projectDir, "--no-log"],
  { cwd: fileURLToPath(new URL("..", import.meta.url)), input: JSON.stringify({ prompt: "CAPTOKEN 注入容量测试", cwd: projectDir, session_id: "cap-session-144" }), encoding: "utf8" },
);
let capOut = null;
try { capOut = JSON.parse(capRun.stdout.trim()); } catch {}
const capText = (capOut && capOut.hookSpecificOutput && capOut.hookSpecificOutput.additionalContext) || "";
const capLines = capText.split(/\r?\n/).filter((l) => l.startsWith("- [项目] CAPTOKEN")).length;
check("默认最多注入 5 条", capLines >= 4 && capLines <= 5, "lines=" + capLines + " len=" + capText.length);

await mem.config({ apply: { autoCapture: "prompt" } });
const secret2 = "第二段提问：开启自动捕获后应该以 note 落库，并带七天过期时间。";
before = countRecords(mem.store);
const onRun = spawnSync(
  process.execPath,
  ["engine/hook-bridge.mjs", "--data-dir", dataDir, "--project", projectDir, "--no-log"],
  { cwd: fileURLToPath(new URL("..", import.meta.url)), input: JSON.stringify({ prompt: secret2, cwd: projectDir }), encoding: "utf8" },
);
mem.store.refresh(true);
after = countRecords(mem.store);
const captured = [...mem.store.map.values()].find((v) => v && typeof v.text === "string" && v.text.includes("第二段提问"));
check(
  "开启后写入 note/ephemeral",
  onRun.status === 0 && after === before + 1 && captured && captured.kind === "note" && captured.ephemeral === true && captured.priority === 4 && captured.expiresAt > Date.now(),
  JSON.stringify(captured && { kind: captured.kind, ephemeral: captured.ephemeral, priority: captured.priority, expiresAt: captured.expiresAt }),
);
check("默认参数可设为 prompt", (await mem.config({})).params.autoCapture === "prompt", "（当前已被测试改为 prompt）");

// ── gc：过期 ephemeral 被清理 ──
const expired = await mem.add({ text: "过期自动捕获样本", kind: "note", priority: 5, ephemeral: true, expiresAt: Date.now() - 1000 });
const gc = await mem.gc();
check("gc 清过期 ephemeral", gc.expired >= 1 && !(await mem.store.get(expired.id)), "expired=" + gc.expired);

// ── N3：迁移标记按版本存，不硬编码 143 ──
const mig1 = await mem.migrate();
const mig2 = await mem.migrate();
const migMark = await mem.store.get("meta:migrate:version");
check(
  "迁移标记版本化且幂等",
  mig2.skipped === true && migMark && migMark.version === VERSION,
  JSON.stringify({ first: mig1.skipped, second: mig2.skipped, mark: migMark && migMark.version }),
);
mem.flush();

// ── Codex/WorkBuddy hook 低频门控：首轮注入，第二轮跳过 ──
const gateData = mkdtempSync(join(tmpdir(), "am-gate-data-"));
const gateProj = mkdtempSync(join(tmpdir(), "am-gate-proj-"));
const gateMem = openMemory({ projectDir: gateProj, dataDir: gateData, detectRoot: false });
await gateMem.config({ apply: { hookInjectEvery: 3, autoCapture: "off" } });
await gateMem.add({ text: "GATEKEY 这是一条用于验证 hook 注入门控的长期事实", kind: "fact", title: "GATEKEY" });
gateMem.flush();
const gateRun = (prompt) => {
  const r = spawnSync(
    process.execPath,
    ["engine/hook-bridge.mjs", "--data-dir", gateData, "--project", gateProj, "--no-log"],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), input: JSON.stringify({ prompt, cwd: gateProj, session_id: "gate-session-144" }), encoding: "utf8" },
  );
  try { return JSON.parse(r.stdout.trim()).hookSpecificOutput.additionalContext || ""; } catch { return ""; }
};
const gate1 = gateRun("GATEKEY 第一次提问");
const gate2 = gateRun("GATEKEY 第二次提问");
check("hook 首轮注入记忆", gate1.includes("GATEKEY"), "len=" + gate1.length + " " + gate1.slice(0, 80));
check("hook 第二轮按间隔跳过记忆", !gate2.includes("GATEKEY"), "len=" + gate2.length + " " + gate2.slice(0, 80));
const gDir = mkdtempSync(join(tmpdir(), "am-rv-gui-"));
const gProj = mkdtempSync(join(tmpdir(), "am-rv-guip-"));
const gmem = openMemory({ projectDir: gProj, dataDir: gDir, detectRoot: false });
await gmem.add({ text: "GUI 鉴权测试基线条目", kind: "note" });
gmem.flush();
const port = 13500 + Math.floor(Math.random() * 300);
const child = spawn(process.execPath, ["engine/gui-server.mjs", "--port", String(port), "--data-dir", gDir, "--project", gProj, "--no-auth"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdio: "ignore",
});

function call(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: Object.assign({ "content-type": "application/json", "content-length": Buffer.byteLength(data) }, headers) },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode, text: raw, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

try {
  // --no-auth 模式先确认测试服务器可用；随后重启默认鉴权实例。
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { if ((await call("GET", "/api/stats")).status === 200) { ready = true; break; } } catch {}
    await sleep(100);
  }
  check("GUI 测试实例启动", ready);
} finally {
  child.kill();
}
await sleep(300);

const authPort = port + 1;
const child2 = spawn(process.execPath, ["engine/gui-server.mjs", "--port", String(authPort), "--data-dir", gDir, "--project", gProj], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdio: "ignore",
});
const authCall = (method, path, body, headers = {}) =>
  new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = request(
      { host: "127.0.0.1", port: authPort, path, method, headers: Object.assign({ "content-type": "application/json", "content-length": Buffer.byteLength(data) }, headers) },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode, text: raw, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
try {
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { if ((await authCall("GET", "/health")).status === 200) { ready = true; break; } } catch {}
    await sleep(100);
  }
  check("默认鉴权实例启动", ready);
  const tokenFile = join(gDir, "http.token");
  const persistent = readFileSync(tokenFile, "utf8").trim();
  check("token 文件自动生成", persistent.length >= 32);
  const page = await authCall("GET", "/");
  const authFile = join(gDir, "browser-auth.dat");
  let browserProof = "";
  try { browserProof = readFileSync(authFile, "utf8").trim(); } catch {}
  check(
    "首页不下发任何凭据（1.4.6 P0-1）",
    page.status === 200 &&
      !page.text.includes('name="alm-ticket"') &&
      !page.text.includes('name="alm-token"') &&
      !page.text.includes(persistent) &&
      (!browserProof || !page.text.includes(browserProof)) &&
      page.text.includes('name="alm-auth" content="required"'),
    "len=" + browserProof.length + " status=" + page.status,
  );
  const noProof = await authCall("POST", "/api/session", {}, { origin: "http://127.0.0.1:" + authPort });
  check("无凭据换会话 401", noProof.status === 401, String(noProof.status));
  const badProof = await authCall("POST", "/api/session", { browser: "0".repeat(64) }, { origin: "http://127.0.0.1:" + authPort });
  check("错误凭据换会话 401", badProof.status === 401, String(badProof.status));
  const ses = await authCall("POST", "/api/session", { browser: browserProof }, { origin: "http://127.0.0.1:" + authPort });
  let sessionToken = "";
  try { sessionToken = JSON.parse(ses.text).token || ""; } catch {}
  check("本机凭据换会话令牌", ses.status === 200 && sessionToken.length >= 32, "status=" + ses.status);
  const unauth = await authCall("GET", "/api/stats");
  check("无令牌读取 401", unauth.status === 401, String(unauth.status));
  const noOrigin = await authCall("POST", "/api/memories", { text: "无 Origin 写入" }, { authorization: "Bearer " + sessionToken });
  check("有令牌但无 Origin 写 403", noOrigin.status === 403, String(noOrigin.status));
  const withOrigin = await authCall(
    "POST",
    "/api/memories",
    // 1.5.x 起所有写入路径强制三问（GUI/HTTP 不再绕过），本测试随契约补 q1/q2/q3；
    // 其余鉴权断言（令牌/Origin）保持不变，不削弱安全边界。
    { text: "有 Origin 正常写入 ZEBRA-144", q1: true, q2: true, q3: true },
    { authorization: "Bearer " + sessionToken, origin: "http://127.0.0.1:" + authPort },
  );
  check("会话令牌 + Origin 写入 200", withOrigin.status === 200, String(withOrigin.status) + " " + withOrigin.text.slice(0, 80));
} finally {
  child2.kill();
}

console.log(fail === 0 ? "\nREVIEW 1.4.4 OK" : "\nREVIEW 1.4.4 FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
