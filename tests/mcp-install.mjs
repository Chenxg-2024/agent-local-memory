// 1.5.12：MCP 安装身份/config 保留/安装顺序/分层回滚/并发锁（无真实宿主写入）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { detectPlugin, installPlugin, readRegistry } from "../engine/mcp-plugins.mjs";
import { installLatestPlugin, clearGithubCache } from "../engine/mcp-github.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const write = (p, text) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, text, "utf8"); };
const base = mkdtempSync(join(tmpdir(), "am-mcpinst-"));
const localZip = join(base, "plugin-glm-fixture.zip");
function writeFixture(p, text) {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text, "utf8");
}
writeFixture(join(base, "fixture", "package.json"), JSON.stringify({ name: "plugin-glm", version: "0.8.10-fixed-v5", description: "fixture" }, null, 2));
writeFixture(join(base, "fixture", "config.example.json"), JSON.stringify({ mcpHost: "127.0.0.1", mcpPort: 19030 }, null, 2));
writeFixture(join(base, "fixture", "install.ps1"), "exit 0\n");
writeFixture(join(base, "fixture", "scripts", "glm-mcp.mjs"), "console.log('stdio');\n");
writeFixture(join(base, "fixture", "programfiles", "skills", "plugin-glm", "SKILL.md"), "---\nname: plugin-glm\ndescription: fixture\n---\n\n# fixture\n");
const tar = spawnSync("tar", ["-a", "-cf", localZip, "-C", join(base, "fixture"), "."], { encoding: "utf8" });
if (tar.status !== 0) throw new Error("fixture zip failed: " + String(tar.stderr || tar.error || ""));
const zipBytes = readFileSync(localZip);

function makeGlm(dir, version = "0.0.1", { failInstaller = false, host = "127.0.0.1", port = 19002 } = {}) {
  write(join(dir, "package.json"), JSON.stringify({ name: "plugin-glm", version, description: "fixture" }, null, 2));
  write(join(dir, "config.example.json"), JSON.stringify({ mcpHost: host, mcpPort: port }, null, 2));
  write(join(dir, "scripts", "glm-mcp.mjs"), "console.log('stdio');\n");
  write(join(dir, "scripts", "start.bat"), "@echo off\r\n");
  write(join(dir, "install.ps1"), failInstaller ? "Write-Output 'forced failure'\nexit 1\n" : "Write-Output 'ok'\nexit 0\n");
  write(join(dir, "programfiles", "skills", "plugin-glm", "SKILL.md"), "---\nname: plugin-glm\ndescription: fixture\n---\n\n# fixture\n");
  return dir;
}

try {
  const valid = makeGlm(join(base, "valid"), "0.0.1", { port: 19001 });
  const d = detectPlugin(valid);
  check("config.example 回退 remote", d.manifest.transport === "remote" && d.manifest.url === "http://127.0.0.1:19001/mcp" && d.manifest.health && d.manifest.health.url === "http://127.0.0.1:19001/health", JSON.stringify(d.manifest));

  for (const [name, host, port] of [["0.0.0.0", "0.0.0.0", 19001], ["evil host", "http://evil.example", 19001], ["bad port", "127.0.0.1", "9030abc"], ["port 0", "127.0.0.1", 0], ["port high", "127.0.0.1", 65536]]) {
    const p = makeGlm(join(base, "bad-" + name.replace(/\W+/g, "-")), "0.0.1", { host, port });
    let code = "";
    try { detectPlugin(p); } catch (e) { code = String(e.message || ""); }
    check("拒绝非法 config：" + name, !!code, code);
  }

  const other = join(base, "other");
  write(join(other, "package.json"), JSON.stringify({ name: "other-plugin", version: "1.0.0" }, null, 2));
  write(join(other, "config.example.json"), JSON.stringify({ mcpHost: "0.0.0.0", mcpPort: 19000 }, null, 2));
  const od = detectPlugin(other);
  check("非 plugin-glm 不回退 example", od.manifest.transport === "stdio", JSON.stringify({ t: od.manifest.transport, url: od.manifest.url }));

  clearGithubCache();
  const badRelease = {
    tag_name: "v9.9.9", assets: [], zipball_url: "https://api.github.com/repos/Chenxg-2024/plugin-glm/zipball/v9.9.9",
  };
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes("/releases/latest")) return new Response(JSON.stringify(badRelease), { status: 200 });
    if (u.includes("/zipball/")) return new Response(null, { status: 302, headers: { location: "https://codeload.github.com/x" } });
    if (u.includes("codeload.github.com")) return new Response(zipBytes, { status: 200 });
    throw new Error("unexpected " + u);
  };
  const mismatch = await installLatestPlugin(join(base, "tagdata"), "Chenxg-2024/plugin-glm", { fetchImpl: fakeFetch, home: join(base, "taghome"), agents: ["opencode"], runInstaller: false, confirmed: true });
  check("tag/version 不一致拒绝且不落注册表", mismatch.ok === false && !readRegistry(join(base, "tagdata")).plugins["plugin-glm"], JSON.stringify({ ok: mismatch.ok, error: mismatch.error }));

  // 真实本地 zip：首次安装 → 自定义 config → force 重装保留 config
  const data = join(base, "data");
  const home = join(base, "home");
  const first = await installPlugin(data, localZip, { profile: "local", home, agents: ["opencode"], runInstaller: false, confirmed: true });
  check("本地 zip 首次安装", first.ok === true, first.error || "");
  const cfgPath = join(data, "mcp-plugins", "plugin-glm", "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.mcpPort = 19099;
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const second = await installPlugin(data, localZip, { profile: "local", home, agents: ["opencode"], runInstaller: false, confirmed: true, force: true });
  const cfg2 = JSON.parse(readFileSync(cfgPath, "utf8"));
  check("升级保留自定义 config", second.ok === true && cfg2.mcpPort === 19099, JSON.stringify({ ok: second.ok, port: cfg2.mcpPort }));

  // commit 失败回滚
  const cdata = join(base, "cdata");
  const chome = join(base, "chome");
  const commitFail = await installPlugin(cdata, localZip, { profile: "local",
    home: chome, agents: ["opencode"], runInstaller: false, confirmed: true,
    commitRegistryImpl: async () => { throw new Error("commit-fail"); },
  });
  const ctarget = join(cdata, "mcp-plugins", "plugin-glm");
  check("commit 失败分层回滚", commitFail.ok === false && commitFail.rolledBack && commitFail.rolledBack.dir === true && !existsSync(ctarget) && !readRegistry(cdata).plugins["plugin-glm"], JSON.stringify({ ok: commitFail.ok, rb: commitFail.rolledBack }));

  // 并发锁
  const ldata = join(base, "ldata");
  mkdirSync(ldata, { recursive: true });
  writeFileSync(join(ldata, "mcp-install.lock"), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), heartbeat: Date.now() }) + "\n", "utf8");
  const busy = await installPlugin(ldata, localZip, { profile: "local", home: join(base, "lhome"), agents: [], runInstaller: false, confirmed: true });
  try { rmSync(join(ldata, "mcp-install.lock"), { force: true }); } catch {}
  check("install mutex 拒绝并发", busy.ok === false && busy.busy === true, JSON.stringify(busy));

  if (process.platform === "win32") {
    const fdata = join(base, "fdata");
    const fhome = join(base, "fhome");
    const bad = makeGlm(join(base, "bad-installer"), "0.0.1", { failInstaller: true, port: 19003 });
    const fr = await installPlugin(fdata, bad, { profile: "local", home: fhome, agents: ["opencode"], runInstaller: true, confirmed: true, github: true, githubTag: "v0.0.1" });
    check("installer 失败回滚", fr.ok === false && fr.rolledBack && fr.rolledBack.dir === true && !existsSync(join(fdata, "mcp-plugins", "plugin-glm")) && !readRegistry(fdata).plugins["plugin-glm"], JSON.stringify({ ok: fr.ok, rb: fr.rolledBack, err: fr.error }));
  } else {
    check("installer 失败回滚（非 Windows 跳过）", true, "skip");
  }
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}

console.log(fail ? "\nMCP INSTALL FAIL " + fail : "\nMCP INSTALL OK");
process.exit(fail ? 1 : 0);
