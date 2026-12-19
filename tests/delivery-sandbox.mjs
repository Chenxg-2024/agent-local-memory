// 交付沙盘 S1–S5：只用 zip + 安装脚本，不 import 源码仓 engine。
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, cpSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request } from "node:http";

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(here);
// 源码仓布局：programfiles/agent-memory-cross -> 仓库根 output；解压包布局：包根 output。
const outDir = existsSync(join(repo, "output")) ? join(repo, "output") : join(repo, "..", "..", "output");
const sandbox = mkdtempSync(join(tmpdir(), "alm-delivery-"));
let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const tail = (s, n = 18) => String(s || "").trim().split(/\r?\n/).slice(-n).join("\n");
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout || 900000, cwd: opts.cwd || sandbox });
  return { status: r.status, out: String(r.stdout || "") + String(r.stderr || "") };
}
const nodeRun = (script, args = [], cwd = sandbox) => run(process.execPath, [script, ...args], { cwd });
const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const jsonOf = (p) => {
  try {
    return JSON.parse(read(p));
  } catch {
    return {};
  }
};

function findZip() {  // 显式 --zip 优先：在解压包目录内运行时，包内没有 output/，必须由调用方指明。
  const i = process.argv.indexOf("--zip");
  if (i >= 0 && process.argv[i + 1] && existsSync(process.argv[i + 1])) return process.argv[i + 1];
  if (!existsSync(outDir)) return "";
  let version = "1.5.2";
  try {
    version = String(JSON.parse(read(join(repo, "project-meta.json"))).version || version);
  } catch {}
  const re = new RegExp("^agent-local-memory-" + version.replace(/\./g, "\\.") + "-\\d{8}\\.zip$");
  const list = readdirSync(outDir)
    .filter((n) => re.test(n))
    .map((n) => join(outDir, n))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return list[0] || "";
}

function extract(zip, dir) {
  mkdirSync(dir, { recursive: true });
  const tar = existsSync("C:/Windows/System32/tar.exe") ? "C:/Windows/System32/tar.exe" : "tar";
  return run(tar, ["-xf", zip, "-C", dir]);
}

function installArgs(ps1, home, extra = []) {
  return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-HomeRoot", home, "-Target", "opencode", "-Yes", "-NoElevate", "-NoGuiRestart", "-NoLog", "-AllowRunningHost", ...extra];
}
const install = (ps1, home) => run("powershell.exe", installArgs(ps1, home), { timeout: 900000 });

function httpGet(port, path) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(raw) });
        } catch {
          resolve({ status: res.statusCode, text: raw });
        }
      });
    });
    req.on("error", () => resolve({ status: 0 }));
    req.setTimeout(3000, () => {
      req.destroy();
      resolve({ status: 0 });
    });
    req.end();
  });
}

async function guiHealth(rt, home, dataDir) {
  const port = 19400 + Math.floor(Math.random() * 300);
  const child = spawn(process.execPath, [join(rt, "engine", "gui-server.mjs"), "--port", String(port), "--data-dir", dataDir, "--project", home], { stdio: "ignore" });
  try {
    for (let i = 0; i < 80; i++) {
      const h = await httpGet(port, "/health");
      if (h.status === 200 && h.json && h.json.name === "agent-memory") return { port, json: h.json };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { port, json: null };
  } finally {
    try {
      child.kill();
    } catch {}
  }
}

const VERSION = (() => {
  try {
    return String(JSON.parse(read(join(repo, "project-meta.json"))).version || "1.5.2");
  } catch {
    return "1.5.2";
  }
})();
const zip = findZip();
if (!zip) {
  console.error("FAIL  未找到 output/agent-local-memory-" + VERSION + "-<date>.zip；先运行 node tools/repack.mjs");
  process.exit(1);
}
const zipSha = createHash("sha256").update(readFileSync(zip)).digest("hex");
console.log("DELIVERY ZIP = " + zip);
console.log("DELIVERY SHA256 = " + zipSha);
console.log("SANDBOX = " + sandbox + "\n");

// ── S1 包自检 ──
console.log("== S1 包自检 ==");
const s1 = join(sandbox, "s1");
const ex = extract(zip, s1);
check("S1 zip 可解压", ex.status === 0, tail(ex.out));
check("S1 解压目录含 install.ps1", existsSync(join(s1, "install.ps1")));
for (const rel of ["AGENTS.md", "progress.md", "docs/资产台账.md", "runtime.json"]) {
  check("S1 包内无源码仓产物 " + rel, !existsSync(join(s1, rel)));
}
const self1 = nodeRun(join(s1, "tools", "selfcheck-package.mjs"), ["--json"], s1);
let selfJson = {};
try {
  selfJson = JSON.parse(self1.out);
} catch {}
check("S1 selfcheck-package 全过", self1.status === 0 && selfJson.ok === true, "exit=" + self1.status + " total=" + (selfJson.total || "?"));
for (const tool of ["check-layout.mjs", "check-assets.mjs", "check-doc-numbers.mjs", "check-progress.mjs"]) {
  const r = nodeRun(join(s1, "tools", tool), [], s1);
  check("S1 包内 " + tool + " 为 REPO-ONLY", r.status === 0 && r.out.includes("REPO-ONLY"), "exit=" + r.status + " " + tail(r.out, 2));
}
const gate1 = nodeRun(join(s1, "tools", "change-gate.mjs"), ["--package"], s1);
check("S1 change-gate --package 通过", gate1.status === 0 && gate1.out.includes("CHANGE GATE OK"), "exit=" + gate1.status);

// ── S2 干净 HOME 首次安装 ──
console.log("\n== S2 干净 HOME 首次安装 ==");
const home2 = join(sandbox, "s2-home");
mkdirSync(home2, { recursive: true });
const inst2 = install(join(s1, "install.ps1"), home2);
writeFileSync(join(sandbox, "s2-install.log"), inst2.out, "utf8");
check("S2 安装退出码 0", inst2.status === 0, "exit=" + inst2.status + " :: " + tail(inst2.out, 6));
const rt2 = join(home2, ".config", "opencode", "plugins", "agent-local-memory");
check("S2 共享运行时存在", existsSync(join(rt2, "engine", "cli.mjs")), rt2);
if (existsSync(join(rt2, "project-meta.json"))) {
  const meta2 = jsonOf(join(rt2, "project-meta.json"));
  check("S2 运行时版本 " + VERSION, String(meta2.version) === VERSION, String(meta2.version || "缺失"));
  const manifest2 = jsonOf(join(rt2, "tools", "install-manifest.json"));
  const missing = [];
  const resolve = (s) => String(s).replace(/\{\{version\}\}/g, String(meta2.version));
  for (const d of manifest2.dirs || []) if (!existsSync(join(rt2, String(d)))) missing.push(d);
  for (const f of manifest2.files || []) if (!existsSync(join(rt2, resolve(f)))) missing.push(resolve(f));
  for (const f of manifest2.optionalFiles || []) if (!existsSync(join(rt2, resolve(f)))) missing.push(resolve(f));
  for (const f of manifest2.entrypoints || []) if (!existsSync(join(rt2, resolve(f)))) missing.push(resolve(f));
  for (const f of manifest2.runtimeChecks || []) if (!existsSync(join(rt2, resolve(f)))) missing.push(resolve(f));
  check("S2 安装清单逐项齐全", missing.length === 0, missing.join(",") || "全部");
  check("S2 运行时含 REVIEW", existsSync(join(rt2, "REVIEW-" + VERSION + ".md")));
  check("S2 运行时含 tools/selfcheck-package.mjs", existsSync(join(rt2, "tools", "selfcheck-package.mjs")));
  check("S2 运行时含内置 node.exe", existsSync(join(rt2, "runtime", "win32-x64", "node.exe")));
  check("S2 测试残留 .test-sandbox 已清理", !existsSync(join(rt2, ".test-sandbox")));
  check("S2 三件套未进入运行时", !existsSync(join(rt2, "AGENTS.md")) && !existsSync(join(rt2, "progress.md")) && !existsSync(join(rt2, "docs", "资产台账.md")));
  const shim = read(join(rt2, "adapters", "loomy", "agent-memory-loomy.mjs"));
  const impl = read(join(rt2, "adapters", "loomy", "plugin", "agent-memory-loomy.mjs"));
  check("S2 Loomy 根入口为垫片", shim.includes("./plugin/agent-memory-loomy.mjs") && shim.length < 2000, "len=" + shim.length);
  check("S2 Loomy 实现只在 plugin", impl.length > 2000 && shim !== impl, "pluginLen=" + impl.length);
  check("S2 运行时不含源码仓绝对路径", !read(join(rt2, "memory.cmd")).includes("agent-memory-cross") && !read(join(rt2, "local-memory.ts")).includes("agent-memory-cross"));
  const stats2 = nodeRun(join(rt2, "engine", "cli.mjs"), ["stats", "--project", home2], rt2);
  check("S2 memory stats 正常", stats2.status === 0 && !stats2.out.includes("undefined"), "exit=" + stats2.status + " " + tail(stats2.out, 2));
  // 指针权威路径：~/.config/agent-local-memory/runtime.json；运行时自身另有 runtime.json 标记。
  const ptr2 = jsonOf(join(home2, ".config", "agent-local-memory", "runtime.json"));
  const marker2 = jsonOf(join(rt2, "runtime.json"));
  check("S2 用户指针 runtime.json 版本 " + VERSION, String(ptr2.version) === VERSION, String(ptr2.version || "缺失"));
  check("S2 运行时标记 runtime.json 版本 " + VERSION, String(marker2.version) === VERSION, String(marker2.version || "缺失"));
  check("S2 指针路径指向本沙盘运行时", String(ptr2.path || "") === rt2, String(ptr2.path || "缺失"));
}

// ── S3 运行时重装（P1-1 回归） ──
console.log("\n== S3 运行时重装 ==");
const home3 = join(sandbox, "s3-home");
mkdirSync(home3, { recursive: true });
const inst3 = install(join(rt2, "install.ps1"), home3);
writeFileSync(join(sandbox, "s3-install.log"), inst3.out, "utf8");
check("S3 从运行时重装退出码 0", inst3.status === 0, "exit=" + inst3.status + " :: " + tail(inst3.out, 8));
const rt3 = join(home3, ".config", "opencode", "plugins", "agent-local-memory");
check("S3 第二运行时存在", existsSync(join(rt3, "engine", "cli.mjs")), rt3);
if (existsSync(join(rt3, "tools", "change-gate.mjs"))) {
  const gate3 = nodeRun(join(rt3, "tools", "change-gate.mjs"), ["--runtime", "--runtime-dir", rt3, "--home", home3], rt3);
  check("S3 运行时门禁通过", gate3.status === 0 && gate3.out.includes("CHANGE GATE OK"), "exit=" + gate3.status + " :: " + tail(gate3.out, 4));
  check("S3 重装后含 tools/REVIEW/runtime", existsSync(join(rt3, "tools", "selfcheck-package.mjs")) && existsSync(join(rt3, "REVIEW-" + VERSION + ".md")) && existsSync(join(rt3, "runtime", "win32-x64", "node.exe")));
}

// ── S4 干净用户/源码仓不可达 ──
console.log("\n== S4 干净用户 / 隔离 ==");
check("S4 安装源在临时目录（非源码仓）", rt2.startsWith(tmpdir()) && !rt2.includes("agent-memory-cross"), rt2);
const doctor4 = nodeRun(join(rt2, "engine", "cli.mjs"), ["doctor", "--json", "--project", home2], rt2);
check("S4 已安装 CLI doctor 可执行", doctor4.status === 0 || doctor4.out.includes('"ok"'), "exit=" + doctor4.status + " " + tail(doctor4.out, 2));
const data4 = join(sandbox, "s4-data");
mkdirSync(data4, { recursive: true });
const gui4 = await guiHealth(rt2, home2, data4);
check("S4 已安装 GUI health 正常", !!gui4.json && String(gui4.json.version) === VERSION, JSON.stringify(gui4.json || {}));
const confs = [];
for (const rel of [".config/opencode/opencode.json", ".codex/config.toml", ".workbuddy/settings.json"]) {
  const p = join(home2, rel);
  if (existsSync(p)) confs.push(p);
}
const leaked = confs.filter((p) => read(p).includes("agent-memory-cross"));
check("S4 宿主配置不含源码仓路径", leaked.length === 0, leaked.join(",") || "none");
// T101：用已安装运行时的测试脚本验证 GUI/HTTP 写入闸门（不 import 源码仓 engine）。
const gate4 = nodeRun(join(rt2, "tests", "gui-write-gate.mjs"), [], rt2);
check("S4 GUI 写入闸门", gate4.status === 0 && gate4.out.includes("GUI WRITE GATE OK"), "exit=" + gate4.status + " " + tail(gate4.out, 3));

// ── S5 升级 / 回滚 / 脏项目 ──
console.log("\n== S5 升级 / 回滚 / 脏项目 ==");
try {
  const metaPath = join(rt2, "project-meta.json");
  const oldMeta = jsonOf(metaPath);
  oldMeta.version = "1.5.0";
  writeFileSync(metaPath, JSON.stringify(oldMeta, null, 2), "utf8");
  const lmPath = join(rt2, "local-memory.ts");
  const lm = read(lmPath).replace(/PLUGIN_BUILD\s*=\s*"[^"]+"/, 'PLUGIN_BUILD = "1.5.0-old"');
  writeFileSync(lmPath, lm, "utf8");
  mkdirSync(join(rt2, ".test-sandbox"), { recursive: true });
  writeFileSync(join(rt2, ".test-sandbox", "leftover.txt"), "old test data", "utf8");
  const impl5 = read(join(rt2, "adapters", "loomy", "plugin", "agent-memory-loomy.mjs"));
  writeFileSync(join(rt2, "adapters", "loomy", "agent-memory-loomy.mjs"), impl5, "utf8");
  check("S5 已预置旧版脏运行时", true, "1.5.0 + .test-sandbox + 双份 Loomy");
  const beforeSha = createHash("sha256").update(read(join(rt2, "adapters", "loomy", "agent-memory-loomy.mjs"))).digest("hex").slice(0, 12);
  const inst5 = install(join(s1, "install.ps1"), home2);
  writeFileSync(join(sandbox, "s5-install.log"), inst5.out, "utf8");
  check("S5 升级安装退出码 0", inst5.status === 0, "exit=" + inst5.status + " :: " + tail(inst5.out, 8));
  const meta5 = jsonOf(join(rt2, "project-meta.json"));
  check("S5 升级后版本 " + VERSION, String(meta5.version) === VERSION, String(meta5.version || "缺失"));
  check("S5 .test-sandbox 已清理", !existsSync(join(rt2, ".test-sandbox")));
  const shim5 = read(join(rt2, "adapters", "loomy", "agent-memory-loomy.mjs"));
  const afterSha = createHash("sha256").update(shim5).digest("hex").slice(0, 12);
  check("S5 Loomy 根入口升级后为垫片", shim5.includes("./plugin/agent-memory-loomy.mjs") && shim5.length < 2000 && beforeSha !== afterSha, "before=" + beforeSha + " after=" + afterSha);
  const bakRoot = join(home2, ".config", "agent-local-memory", "backups");
  const baks = existsSync(bakRoot) ? readdirSync(bakRoot).filter((n) => n.startsWith("runtime-")).sort() : [];
  const bak = baks.length ? join(bakRoot, baks[baks.length - 1]) : "";
  check("S5 升级前备份存在", !!bak && existsSync(join(bak, "project-meta.json")), bak || "缺失");
  if (bak && existsSync(join(bak, "project-meta.json"))) {
    const bakMeta = jsonOf(join(bak, "project-meta.json"));
    check("S5 备份记录旧版本 1.5.0", String(bakMeta.version) === "1.5.0", String(bakMeta.version || "缺失"));
    cpSync(bak, rt2, { recursive: true, force: true });
    const rollMeta = jsonOf(join(rt2, "project-meta.json"));
    check("S5 回滚后版本回到 1.5.0", String(rollMeta.version) === "1.5.0", String(rollMeta.version || "缺失"));
    const fix = install(join(s1, "install.ps1"), home2);
    check("S5 回滚后可再次升级到 " + VERSION, fix.status === 0 && String(jsonOf(join(rt2, "project-meta.json")).version) === VERSION, "exit=" + fix.status);
  }
  const dirty = join(sandbox, "s5-dirty-project");
  mkdirSync(dirty, { recursive: true });
  writeFileSync(join(dirty, "junk.txt"), "junk", "utf8");
  writeFileSync(join(dirty, "old.zip"), "zip", "utf8");
  mkdirSync(join(dirty, "history"), { recursive: true });
  writeFileSync(join(dirty, "history", "old.txt"), "old", "utf8");
  const cli5 = join(rt2, "engine", "cli.mjs");
  const init5 = nodeRun(cli5, ["governance", "init", "--project", dirty, "--name", "dirty", "--version", VERSION, "--json"], rt2);
  check("S5 已安装 CLI governance init", init5.status === 0, "exit=" + init5.status + " " + tail(init5.out, 3));
  const bad5 = nodeRun(cli5, ["governance", "check", "--project", dirty, "--version", VERSION, "--json"], rt2);
  let badJson = {};
  try {
    badJson = JSON.parse(bad5.out);
  } catch {}
  check("S5 脏项目 check 如实失败", bad5.status !== 0 && badJson.ok === false, "exit=" + bad5.status);
  rmSync(join(dirty, "junk.txt"), { force: true });
  rmSync(join(dirty, "old.zip"), { force: true });
  writeFileSync(join(dirty, "history", "old.zip"), "zip", "utf8");
  const good5 = nodeRun(cli5, ["governance", "check", "--project", dirty, "--version", VERSION, "--json"], rt2);
  let goodJson = {};
  try {
    goodJson = JSON.parse(good5.out);
  } catch {}
  check("S5 归位后 check 通过", good5.status === 0 && goodJson.ok === true, "exit=" + good5.status + " " + tail(good5.out, 3));
} catch (err) {
  check("S5 执行异常", false, String(err && err.stack ? err.stack : err));
}

console.log("\n" + (fail === 0 ? "DELIVERY SANDBOX OK" : "DELIVERY SANDBOX FAIL " + fail));
console.log("证据目录: " + sandbox);
if (fail === 0) {
  try {
    rmSync(sandbox, { recursive: true, force: true });
  } catch {}
  console.log("（通过后临时目录已清理）");
}
process.exit(fail === 0 ? 0 : 1);

