// 1.5.12：GitHub latest 获取/下载安全/zipball 回退/缓存冷却/版本比较（无网络，注入 fetch）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  parseRepo, isAllowedRepo, compareVersions, normalizeTagVersion, selectReleaseSource,
  fetchLatestRelease, downloadReleaseZip, installLatestPlugin, clearGithubCache, cliExitCode,
} from "../engine/mcp-github.mjs";
import { readRegistry } from "../engine/mcp-plugins.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

const base = mkdtempSync(join(tmpdir(), "am-gh-"));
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
const release = {
  tag_name: "v0.8.10-fixed-v5",
  name: "plugin-glm 0.8.10-fixed-v5",
  published_at: "2026-12-15T09:25:49Z",
  html_url: "https://github.com/Chenxg-2024/plugin-glm/releases/tag/v0.8.10-fixed-v5",
  assets: [],
  zipball_url: "https://api.github.com/repos/Chenxg-2024/plugin-glm/zipball/v0.8.10-fixed-v5",
};

try {
  check("parseRepo", parseRepo("https://github.com/Chenxg-2024/plugin-glm.git").full === "Chenxg-2024/plugin-glm");
  check("allowlist 正例", isAllowedRepo("Chenxg-2024/plugin-glm") === true);
  check("allowlist 反例", isAllowedRepo("evil/repo") === false);
  check("版本归一", normalizeTagVersion("v0.8.10-fixed-v5") === "0.8.10-fixed-v5");
  check("版本比较 v5 > v4", compareVersions("0.8.10-fixed-v5", "0.8.10-fixed-v4") === 1);
  check("版本比较相同", compareVersions("v0.8.10-fixed-v5", "0.8.10-fixed-v5") === 0);

  const assetRel = {
    tag_name: "v1.0.0",
    assets: [
      { name: "plugin-glm-1.0.0.zip", size: 123, digest: "sha256:" + "a".repeat(64), browser_download_url: "https://github.com/Chenxg-2024/plugin-glm/releases/download/v1.0.0/plugin-glm-1.0.0.zip" },
      { name: "other.txt", size: 1, browser_download_url: "https://github.com/x" },
    ],
    zipball_url: "https://api.github.com/repos/Chenxg-2024/plugin-glm/zipball/v1.0.0",
  };
  const srcAsset = selectReleaseSource(assetRel);
  check("asset 优先", srcAsset.kind === "asset" && srcAsset.name === "plugin-glm-1.0.0.zip" && srcAsset.digestKind === "official", JSON.stringify(srcAsset));
  const srcZip = selectReleaseSource(release);
  check("无 asset 回退 zipball", srcZip.kind === "zipball" && srcZip.digestKind === "download-record", JSON.stringify(srcZip));

  let calls = 0;
  const fakeLatest = async (url) => {
    calls++;
    if (!String(url).includes("/releases/latest")) throw new Error("unexpected " + url);
    return new Response(JSON.stringify(release), { status: 200, headers: { "content-type": "application/json" } });
  };
  clearGithubCache();
  const v1 = await fetchLatestRelease("Chenxg-2024/plugin-glm", { fetchImpl: fakeLatest });
  const v2 = await fetchLatestRelease("Chenxg-2024/plugin-glm", { fetchImpl: fakeLatest });
  check("latest 缓存命中", v1.tag === "v0.8.10-fixed-v5" && v2.fromCache === true && calls === 1, "calls=" + calls);
  let cooldown = "";
  await fetchLatestRelease("Chenxg-2024/plugin-glm", { fetchImpl: fakeLatest, refresh: true });
  try { await fetchLatestRelease("Chenxg-2024/plugin-glm", { fetchImpl: fakeLatest, refresh: true }); }
  catch (e) { cooldown = e.code; }
  check("refresh 30s 冷却", cooldown === "refresh-cooldown", cooldown);

  const good = async (url, opts) => {
    const u = String(url);
    if (u.includes("/zipball/")) return new Response(null, { status: 302, headers: { location: "https://codeload.github.com/Chenxg-2024/plugin-glm/zip/v0.8.10-fixed-v5" } });
    if (u.includes("codeload.github.com")) return new Response(zipBytes, { status: 200 });
    throw new Error("unexpected " + u);
  };
  const dest = join(base, "download.zip");
  const dl = await downloadReleaseZip(srcZip, dest, { fetchImpl: good });
  check("zipball 下载 + 哈希", dl.bytes === zipBytes.length && /^[0-9a-f]{64}$/.test(dl.sha256), JSON.stringify({ bytes: dl.bytes }));
  let apiAccept = "";
  const acceptAware = async (url, opts) => {
    const u = String(url);
    if (u.includes("/zipball/")) {
      apiAccept = String((opts.headers && opts.headers.accept) || "");
      if (apiAccept === "application/octet-stream") return new Response(JSON.stringify({ message: "Unsupported media type" }), { status: 415, headers: { "content-type": "application/json" } });
      return new Response(null, { status: 302, headers: { location: "https://codeload.github.com/Chenxg-2024/plugin-glm/zip/v0.8.10-fixed-v5" } });
    }
    if (u.includes("codeload.github.com")) return new Response(zipBytes, { status: 200 });
    throw new Error("unexpected " + u);
  };
  const dlAccept = await downloadReleaseZip(srcZip, join(base, "download-accept.zip"), { fetchImpl: acceptAware });
  check("GitHub API zipball 不使用 octet-stream（防真实 415）", dlAccept.bytes === zipBytes.length && apiAccept !== "application/octet-stream", apiAccept);
  let authAtCodeload = "missing";
  await downloadReleaseZip(srcZip, join(base, "download2.zip"), { fetchImpl: async (url, opts) => {
    if (String(url).includes("codeload.github.com")) { authAtCodeload = (opts.headers && opts.headers.authorization) || ""; return new Response("ok", { status: 200 }); }
    return new Response(null, { status: 302, headers: { location: "https://codeload.github.com/x" } });
  } });
  check("跨主机重定向不带 Authorization", authAtCodeload === "", JSON.stringify(authAtCodeload));

  async function expectCode(name, fn, code) {
    let got = "";
    try { await fn(); } catch (e) { got = e.code || ""; }
    check(name, got === code, got);
  }
  await expectCode("拒绝 http 重定向", () => downloadReleaseZip({ url: "https://api.github.com/zipball" }, join(base, "x1"), { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/x" } }) }), "url-insecure");
  await expectCode("拒绝非白名单主机", () => downloadReleaseZip({ url: "https://api.github.com/zipball" }, join(base, "x2"), { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/x" } }) }), "url-host");
  await expectCode("拒绝超大 Content-Length", () => downloadReleaseZip({ url: "https://api.github.com/zipball" }, join(base, "x3"), { fetchImpl: async () => new Response(Buffer.alloc(0), { status: 200, headers: { "content-length": String(50 * 1024 * 1024 + 1) } }) }), "too-large");
  await expectCode("拒绝 Content-Length 撒谎", () => downloadReleaseZip({ url: "https://api.github.com/zipball" }, join(base, "x4"), { fetchImpl: async () => new Response(Buffer.from("abc"), { status: 200, headers: { "content-length": "10" } }) }), "download-truncated");

  const data = join(base, "data");
  const home = join(base, "home");
  const r = await installLatestPlugin(data, "Chenxg-2024/plugin-glm", { fetchImpl: good, home, agents: ["opencode"], runInstaller: false, confirmed: true, profile: "local" });
  const e = readRegistry(data).plugins["plugin-glm"];
  check("zipball 安装身份/来源", r.ok && e && e.manifest.transport === "remote" && e.source.kind === "zipball" && e.source.tag === "v0.8.10-fixed-v5", JSON.stringify({ ok: r.ok, source: e && e.source }));

  const fakeToken = "ghp_fixture_secret_value_123456";
  clearGithubCache();
  let authSeen = false, leaked = "";
  let tokenErr = null;
  try {
    await fetchLatestRelease("Chenxg-2024/plugin-glm", {
      token: fakeToken,
      refresh: true,
      fetchImpl: async (url, opts) => {
        authSeen = !!(opts.headers && String(opts.headers.authorization || "").includes(fakeToken));
        return new Response("{}", { status: 403 });
      },
    });
  } catch (err) {
    tokenErr = err;
    leaked = JSON.stringify({ message: String(err.message || ""), code: String(err.code || "") });
  }
  check("token 只发 API 且不出现在错误", authSeen === true && !!tokenErr && !leaked.includes(fakeToken), JSON.stringify({ authSeen, code: tokenErr && tokenErr.code }));
  check("CLI 退出码矩阵", cliExitCode({ ok: false, code: "network" }) === 3 && cliExitCode({ ok: false, code: "digest-mismatch" }) === 4 && cliExitCode({ ok: false, code: "installer" }) === 5 && cliExitCode({ ok: false, code: "busy" }) === 6 && cliExitCode({ ok: false, code: "repo-not-allowed" }) === 2, "ok");
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}

console.log(fail ? "\nMCP GITHUB FAIL " + fail : "\nMCP GITHUB OK");
process.exit(fail ? 1 : 0);
