// P1：autoCaptureTtlDays（默认 7、可配 1–30）+ 三写入端（hook/插件/CLI）+ 闸门上限防绕过 + 逐 agent 覆盖。
// 运行：node tests/auto-capture-ttl.mjs
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemory, DEFAULTS } from "../engine/memory-engine.mjs";
import { checkAutoCapture } from "../engine/memory-gate.mjs";
import { autoCaptureTtlDays, autoCaptureExpiryAt, AUTO_CAPTURE_DEFAULT_TTL_DAYS, AUTO_CAPTURE_MAX_TTL_DAYS } from "../engine/auto-capture-policy.mjs";
import { cleanupExpired } from "../engine/capture.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const DAY = 86400000;
const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
const bridge = fileURLToPath(new URL("../engine/hook-bridge.mjs", import.meta.url));
const pluginMod = await import("../local-memory.ts");
const pluginDef = pluginMod.default;
function runCli(args, dataDir) {
  const r = spawnSync(process.execPath, [cli, ...args, "--data-dir", dataDir, "--json"], { encoding: "utf8", timeout: 30000 });
  let out = null;
  try { out = JSON.parse(String(r.stdout || "").trim()); } catch {}
  return { code: r.status, out, raw: String(r.stdout || "") + String(r.stderr || "") };
}
function runHook(dataDir, projectDir, prompt, host = "") {
  const args = [bridge, "--data-dir", dataDir];
  if (host) args.push("--host", host);
  const r = spawnSync(process.execPath, args, {
    input: JSON.stringify({ prompt, cwd: projectDir }),
    encoding: "utf8",
    timeout: 30000,
  });
  return { code: r.status, raw: String(r.stdout || "") + String(r.stderr || "") };
}
const nearDays = (expiresAt, now, days) => Math.abs((Number(expiresAt) - now) - days * DAY) <= 15000;
const mk = (p) => mkdtempSync(join(tmpdir(), p));

// ── 1) 默认值 / 采样/夹取（不走配置注入时） ──
check("引擎 DEFAULTS.autoCaptureTtlDays=7", Number(DEFAULTS.autoCaptureTtlDays) === 7, String(DEFAULTS.autoCaptureTtlDays));
check("插件 applyOptionDefaults 默认 autoCaptureTtlDays=7", Number(pluginHooks.applyOptionDefaults({}).autoCaptureTtlDays) === 7, JSON.stringify(pluginHooks.applyOptionDefaults({}).autoCaptureTtlDays));
check("policy 常量：默认7/上限30", AUTO_CAPTURE_DEFAULT_TTL_DAYS === 7 && AUTO_CAPTURE_MAX_TTL_DAYS === 30);
check("policy：非法值回7、越界夹到1/30、小数四舍五入", autoCaptureTtlDays({}) === 7 && autoCaptureTtlDays({ autoCaptureTtlDays: "abc" }) === 7 && autoCaptureTtlDays({ autoCaptureTtlDays: 0 }) === 1 && autoCaptureTtlDays({ autoCaptureTtlDays: 999 }) === 30 && autoCaptureTtlDays({ autoCaptureTtlDays: 7.6 }) === 8);
check("policy：autoCaptureExpiryAt 按天数计算", Math.abs(autoCaptureExpiryAt({ autoCaptureTtlDays: 30 }, 1000000) - (1000000 + 30 * DAY)) === 0);

// ── 2) 闸门：默认7天；maxTtlDays 允许30；>30/超上限/其他类型全部拒绝；传超大上限夹到30 ──
const now = Date.now();
const gateBase = { text: "TTL闸门测试：这是一条带自动捕获标签的临时笔记。", kind: "note", priority: 4, scope: "project", ephemeral: true, tags: ["auto-capture"], expiresAt: now + 30 * DAY };
check("闸门默认上限7天：30天 TTL 拒绝", checkAutoCapture({ ...gateBase }).ok === false && checkAutoCapture({ ...gateBase }).code === "AUTOCAPTURE_TTL");
check("闸门默认上限7天：7天内通过", checkAutoCapture({ ...gateBase, expiresAt: now + 7 * DAY }).ok === true);
check("闸门 maxTtlDays=30：30天通过", checkAutoCapture({ ...gateBase, maxTtlDays: 30 }).ok === true);
check("闸门 maxTtlDays=30：31天拒绝", checkAutoCapture({ ...gateBase, maxTtlDays: 30, expiresAt: now + 31 * DAY }).ok === false && checkAutoCapture({ ...gateBase, maxTtlDays: 30, expiresAt: now + 31 * DAY }).code === "AUTOCAPTURE_TTL");
check("手动加标签/超30天：maxTtlDays=999 被夹到30仍拒绝31天", checkAutoCapture({ ...gateBase, maxTtlDays: 999, expiresAt: now + 31 * DAY }).ok === false);
check("ttlDays 别名同样生效（10天拒绝9天? 10天允许）", checkAutoCapture({ ...gateBase, ttlDays: 10, expiresAt: now + 10 * DAY }).ok === true && checkAutoCapture({ ...gateBase, ttlDays: 10, expiresAt: now + 11 * DAY }).ok === false);
check("其他安全条件不变：fact / global / P3 / 非 ephemeral / 缺标签均拒", [
  { ...gateBase, maxTtlDays: 30, kind: "fact" },
  { ...gateBase, maxTtlDays: 30, scope: "global" },
  { ...gateBase, maxTtlDays: 30, priority: 3 },
  { ...gateBase, maxTtlDays: 30, ephemeral: false },
  { ...gateBase, maxTtlDays: 30, tags: [] },
].every((x) => checkAutoCapture(x).ok === false));

// ── 3) hook 写入端：默认 7 天 / 配置 30 天 / 逐宿主覆盖（workbuddy=7, codex 继承全局30） ──
const hd = mk("am-ttl-hook-");
const hp = mk("am-ttl-hp-");
const hm = openMemory({ projectDir: hp, dataDir: hd });
const t0 = Date.now();
runHook(hd, hp, "TTL默认测试：请记住这是一条用于验证默认七天有效期的提问内容。");
hm.store.refresh(true);
const hrecs = () => [...hm.store.map.values()].filter((r) => r && typeof r.text === "string" && (r.tags || []).includes("auto-capture"));
const hDef = hrecs().find((r) => r.text.includes("TTL默认测试"));
check("hook 默认捕获：TTL≈7天 + P4 ephemeral + auto-capture", !!hDef && hDef.priority === 4 && hDef.ephemeral === true && nearDays(hDef.expiresAt, t0, 7), JSON.stringify(hDef && { p: hDef.priority, e: hDef.ephemeral, days: (hDef.expiresAt - t0) / DAY }));
await hm.config({ apply: { autoCaptureTtlDays: 30 } });
hm.flush();
const t1 = Date.now();
runHook(hd, hp, "TTL三十天测试：请记住这是一条用于验证三十天有效期的提问内容。");
hm.store.refresh(true);
const h30 = hrecs().find((r) => r.text.includes("TTL三十天测试"));
check("hook 配置 autoCaptureTtlDays=30：TTL≈30天", !!h30 && nearDays(h30.expiresAt, t1, 30), JSON.stringify(h30 && { days: (h30.expiresAt - t1) / DAY }));
await hm.config({ agent: "workbuddy", apply: { autoCaptureTtlDays: 7 } });
hm.flush();
const t2 = Date.now();
runHook(hd, hp, "TTL宿主覆盖测试：请记住这是一条验证 workbuddy 单独覆盖七天的提问。", "workbuddy");
hm.store.refresh(true);
const hwb = hrecs().find((r) => r.text.includes("TTL宿主覆盖测试"));
check("hook 逐宿主覆盖：workbuddy=7天", !!hwb && nearDays(hwb.expiresAt, t2, 7), JSON.stringify(hwb && { days: (hwb.expiresAt - t2) / DAY }));
const t3 = Date.now();
runHook(hd, hp, "TTL宿主继承测试：请记住这是一条验证 codex 继承全局三十天的提问。", "codex");
hm.store.refresh(true);
const hcx = hrecs().find((r) => r.text.includes("TTL宿主继承测试"));
check("hook 逐宿主覆盖：codex 继承全局30天", !!hcx && nearDays(hcx.expiresAt, t3, 30), JSON.stringify(hcx && { days: (hcx.expiresAt - t3) / DAY }));
const hmCfg = await hm.config({});
check("config 返回 autoCaptureTtlDays（全局30 / workbuddy 覆盖7）", Number(hmCfg.params.autoCaptureTtlDays) === 30 && Number((await hm.readOptions("workbuddy")).autoCaptureTtlDays) === 7, JSON.stringify({ global: hmCfg.params.autoCaptureTtlDays, wb: (await hm.readOptions("workbuddy")).autoCaptureTtlDays }));

// ── 4) CLI add --auto-capture：配置30天生效；显式 --expires-at 31天被闸门拒绝 ──
const cd = mk("am-ttl-cli-");
const cpj = mk("am-ttl-cp-");
const cm = openMemory({ projectDir: cpj, dataDir: cd });
await cm.config({ apply: { autoCaptureTtlDays: 30 } });
cm.flush();
const c0 = Date.now();
const add = runCli(["add", "CLI三十天测试：请记住这是一条验证命令行自动捕获三十天有效期的提问。", "--auto-capture", "--scope", "project", "--project", cpj], cd);
const cRec = add.out && add.out.record;
check("CLI add --auto-capture 配置30天：expiresAt≈30天", add.code === 0 && !!cRec && cRec.priority === 4 && cRec.ephemeral === true && (cRec.tags || []).includes("auto-capture") && nearDays(cRec.expiresAt, c0, 30), JSON.stringify(cRec && { p: cRec.priority, e: cRec.ephemeral, days: (cRec.expiresAt - c0) / DAY }));
const bad = runCli(["add", "CLI超期拒绝测试：显式31天有效期应被闸门拒绝，不得落库。", "--auto-capture", "--scope", "project", "--project", cpj, "--expires-at", String(Date.now() + 31 * DAY)], cd);
const cm2 = openMemory({ projectDir: cpj, dataDir: cd });
const badRec = (await cm2.dumpAll()).find((r) => String(r.text || "").includes("CLI超期拒绝测试"));
check("CLI 显式 --expires-at 31天：拒绝且不落库", bad.code !== 0 && /AUTOCAPTURE_TTL/.test(bad.raw) && !badRec, bad.raw.slice(0, 140));
// 配置越界夹取
const cm3 = openMemory({ projectDir: cpj, dataDir: cd });
await cm3.config({ apply: { autoCaptureTtlDays: 99 } });
cm3.flush();
check("config 应用 99 被夹到30；0 被夹到1；非法回7", Number((await cm3.readOptions()).autoCaptureTtlDays) === 30 && Number((await (async () => { await cm3.config({ apply: { autoCaptureTtlDays: 0 } }); return cm3.readOptions(); })()).autoCaptureTtlDays) === 1 && Number((await (async () => { await cm3.config({ apply: { autoCaptureTtlDays: "abc" } }); return cm3.readOptions(); })()).autoCaptureTtlDays) === 7);

// ── 5) 插件捕获端（OpenCode）：全局10天 / opencode agent 覆盖30天 ──
function makePluginCtx(optsObj) {
  const map = new Map();
  map.set("meta:opts", { v: 1, set: { autoCapture: "prompt", autoCaptureTtlDays: 10, autoCaptureDailyMax: 30 }, agents: optsObj.agents || {} });
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const api = {
    async get(key) { return clone(map.get(key)); },
    async set(key, value) { map.set(key, clone(value)); },
    async remove(key) { map.delete(key); },
    async scan({ prefix, limit = 100 }) {
      const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { entries: keys.slice(0, limit).map((k) => ({ key: k, value: clone(map.get(k)) })) };
    },
  };
  const hooks = {};
  const dir = "C:/proj/ttl_plugin";
  const ctx = {
    location: { directory: dir, project: { id: "ttl_plugin", directory: dir, canonical: dir } },
    options: { storage: "host", autoGui: false, syncSkillsToHost: false },
    storage: api,
    session: { async hook(name, cb) { hooks[name] = cb; return { dispose: async () => {} }; } },
    tool: {
      async hook() { return { dispose: async () => {} }; },
      async transform(cb) { cb({ list: () => [], get: () => null, namespace: () => {}, add() {}, update() {}, remove() {} }); return { dispose: async () => {} }; },
    },
  };
  return { ctx, hooks, map };
}
async function pluginCapture(label, optsObj) {
  const { ctx, hooks, map } = makePluginCtx(optsObj);
  const dispose = await pluginDef.setup(ctx);
  const t = Date.now();
  const text = `${label}插件捕获测试：请记住这是一条验证插件自动捕获有效期的较长提问内容。`;
  try {
    await hooks.prompt({ sessionID: "ttl-session-" + label, messageID: "ttl-msg-" + label, prompt: { text } });
  } finally {
    try { if (typeof dispose === "function") await dispose(); } catch {}
  }
  const recs = [...map.values()].filter((r) => r && typeof r === "object" && typeof r.text === "string" && r.text.includes(label));
  return { rec: recs[0] || null, now: t };
}
const p10 = await pluginCapture("TLTEN", {});
check("插件捕获（全局10天）：expiresAt≈10天", !!p10.rec && p10.rec.priority === 4 && p10.rec.ephemeral === true && nearDays(p10.rec.expiresAt, p10.now, 10), JSON.stringify(p10.rec && { p: p10.rec.priority, e: p10.rec.ephemeral, days: (p10.rec.expiresAt - p10.now) / DAY }));
const p30 = await pluginCapture("TLTHIRTY", { agents: { opencode: { set: { autoCaptureTtlDays: 30 } } } });
check("插件捕获（opencode 覆盖30天）：expiresAt≈30天", !!p30.rec && p30.rec.priority === 4 && p30.rec.ephemeral === true && nearDays(p30.rec.expiresAt, p30.now, 30), JSON.stringify(p30.rec && { p: p30.rec.priority, e: p30.rec.ephemeral, days: (p30.rec.expiresAt - p30.now) / DAY }));

// ── 6) 清理仍按 expiresAt：30天未到期不删、到期删；引擎/命令行手工贴 auto-capture 标签也受闸门 ──
const cl = openMemory({ projectDir: mk("am-ttl-cl4-"), dataDir: mk("am-ttl-cd4-") });
await cl.config({ apply: { autoCaptureTtlDays: 30 } });
cl.flush();
const future30 = await cl.add({ text: "TTL清理测试：30天记录未到期不删", kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + 30 * DAY, tags: ["auto-capture"] });
let engineOver = "";
try {
  await cl.add({ text: "TLT引擎绕过测试：手工贴标签31天必须拒绝", kind: "note", priority: 4, ephemeral: true, expiresAt: Date.now() + 31 * DAY, tags: ["auto-capture"] });
} catch (e) { engineOver = String(e && e.message ? e.message : e); }
check("引擎 add 手工贴 auto-capture 标签 31天被拒（AUTOCAPTURE_TTL）", /AUTOCAPTURE_TTL/.test(engineOver), engineOver.slice(0, 120));
const cleanEarly = await cleanupExpired(cl, Date.now(), { dryRun: true });
const cleanLate = await cleanupExpired(cl, Date.now() + 30 * DAY + 1000, { dryRun: true });
check("清理：30天 TTL 未到期不被清，到期后可清（dryRun）", !cleanEarly.ids.includes(future30.id) && cleanLate.ids.includes(future30.id), JSON.stringify({ early: cleanEarly.wouldRemove, late: cleanLate.wouldRemove }));
// CLI 不带 --auto-capture 但手工贴 auto-capture 标签 + 31天同样被拒（走引擎闸门）
const manualBad = runCli(["add", "CLI手工标签超期测试：未带自动捕获开关但手工贴 auto-capture 标签31天应拒绝。", "--scope", "project", "--project", cpj, "--kind", "note", "--priority", "4", "--ephemeral", "--tags", "auto-capture", "--expires-at", String(Date.now() + 31 * DAY), "--q1", "--q2", "--q3"], cd);
check("CLI 手工贴 auto-capture 标签 + 31天：拒绝且不落库", manualBad.code !== 0 && /AUTOCAPTURE_TTL/.test(manualBad.raw), manualBad.raw.slice(0, 160));

console.log(`\nAUTO CAPTURE TTL ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
