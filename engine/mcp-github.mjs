// 1.5.12：从 GitHub release 获取并安装 MCP 插件（白名单、zipball 回退、大小/哈希/重定向校验）。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installPlugin } from "./mcp-plugins.mjs";

export const ALLOWED_REPOS = ["chenxg-2024/plugin-glm"];
const API_HOST = "api.github.com";
const DOWNLOAD_HOSTS = ["api.github.com", "github.com", "codeload.github.com", "objects.githubusercontent.com"];
const USER_AGENT = "agent-memory-mcp/1.5.12";
const MAX_BYTES = 50 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const cache = new Map();

function ghError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function parseRepo(input) {
  const raw = String(input || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  const m = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!m) throw ghError("repo-invalid", "仓库格式必须是 owner/repo：" + raw);
  return { owner: m[1], repo: m[2], full: m[1] + "/" + m[2] };
}

export function isAllowedRepo(input, allowed = ALLOWED_REPOS) {
  try {
    const list = (Array.isArray(allowed) && allowed.length ? allowed : ALLOWED_REPOS)
      .map((x) => {
        try {
          return parseRepo(x).full.toLowerCase();
        } catch {
          return "";
        }
      })
      .filter(Boolean);
    return list.includes(parseRepo(input).full.toLowerCase());
  } catch {
    return false;
  }
}

export function normalizeTagVersion(tag) {
  return String(tag || "").trim().replace(/^v/i, "");
}

export function compareVersions(a, b) {
  const pa = String(a || "").replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(.*)$/);
  const pb = String(b || "").replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(.*)$/);
  if (!pa || !pb) return String(a || "").localeCompare(String(b || ""));
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d > 0 ? 1 : -1;
  }
  return String(pa[4] || "").localeCompare(String(pb[4] || ""));
}

function assertAllowedUrl(input, hosts = DOWNLOAD_HOSTS) {
  let u;
  try { u = new URL(String(input || "")); } catch { throw ghError("url-invalid", "URL 非法"); }
  if (u.protocol !== "https:") throw ghError("url-insecure", "只允许 HTTPS：" + u.href);
  if (u.port && u.port !== "443") throw ghError("url-port", "只允许 443 端口：" + u.href);
  const host = u.hostname.toLowerCase();
  if (!hosts.includes(host)) throw ghError("url-host", "主机不在白名单：" + host);
  return u;
}

async function request(url, { fetchImpl = fetch, headers = {}, timeoutMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
  try {
    return await fetchImpl(url, { method: "GET", headers, redirect: "manual", signal: ctrl.signal });
  } catch (err) {
    if (err && (err.name === "AbortError" || err.code === "ABORT_ERR")) throw ghError("timeout", "请求超时");
    throw ghError("network", "网络请求失败：" + String((err && err.message) || err));
  } finally {
    clearTimeout(timer);
  }
}

function headerGet(res, name) {
  try {
    if (res && res.headers && typeof res.headers.get === "function") return res.headers.get(name);
    if (res && res.headers && res.headers[name] !== undefined) return res.headers[name];
  } catch {}
  return "";
}

function checkRateLimit(res) {
  const remaining = Number(headerGet(res, "x-ratelimit-remaining"));
  if (Number.isFinite(remaining) && remaining <= 0) {
    const reset = Number(headerGet(res, "x-ratelimit-reset"));
    throw ghError("rate-limit", "GitHub API 限流，请稍后重试或使用本地 ZIP", { retryAfterMs: reset ? Math.max(0, reset * 1000 - Date.now()) : 60000 });
  }
}

export function selectReleaseSource(release) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  const zips = assets
    .filter((a) => a && /^plugin-glm.*\.zip$/i.test(String(a.name || "")))
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  if (zips.length) {
    const a = zips[0];
    const digest = String(a.digest || "");
    return {
      kind: "asset",
      name: String(a.name || ""),
      size: Number(a.size) || 0,
      digest,
      digestKind: /^sha256:[0-9a-f]{64}$/i.test(digest) ? "official" : "none",
      url: String(a.browser_download_url || ""),
    };
  }
  if (release && release.zipball_url) {
    return {
      kind: "zipball",
      name: String(release.tag_name || "source") + "-source.zip",
      size: 0,
      digest: "",
      digestKind: "download-record",
      url: String(release.zipball_url),
    };
  }
  throw ghError("no-source", "release 既没有 zip asset，也没有 zipball");
}

export async function fetchLatestRelease(repoInput, options = {}) {
  const parsed = parseRepo(repoInput);
  if (!isAllowedRepo(parsed.full, options.allowedRepos)) throw ghError("repo-not-allowed", "仓库不在白名单：" + parsed.full);
  const fetchImpl = options.fetchImpl || fetch;
  const now = Date.now();
  const key = parsed.full.toLowerCase();
  const cached = cache.get(key);
  const refresh = options.refresh === true;
  if (cached && !refresh && now - cached.fetchedAt < CACHE_TTL_MS) {
    return { ...cached.view, fromCache: true };
  }
  if (cached && refresh && now - cached.refreshAt < REFRESH_COOLDOWN_MS) {
    throw ghError("refresh-cooldown", "刷新过于频繁，请稍后再试", { retryAfterMs: REFRESH_COOLDOWN_MS - (now - cached.refreshAt) });
  }
  const api = "https://api.github.com/repos/" + encodeURIComponent(parsed.owner) + "/" + encodeURIComponent(parsed.repo) + "/releases/latest";
  assertAllowedUrl(api, [API_HOST]);
  const headers = { "user-agent": USER_AGENT, accept: "application/vnd.github+json" };
  if (options.token) headers.authorization = "Bearer " + String(options.token);
  const res = await request(api, { fetchImpl, headers, timeoutMs: options.timeoutMs || 20000 });
  if (!res || !res.ok) {
    checkRateLimit(res);
    const status = res ? res.status : 0;
    throw ghError("http-status", "GitHub API 返回 HTTP " + status, { status });
  }
  let release;
  try { release = await res.json(); } catch { throw ghError("bad-json", "GitHub API 返回非 JSON"); }
  if (!release || !release.tag_name) throw ghError("no-release", "没有找到 latest release");
  const source = selectReleaseSource(release);
  assertAllowedUrl(source.url, DOWNLOAD_HOSTS);
  const view = {
    repo: parsed.full,
    tag: String(release.tag_name),
    name: String(release.name || release.tag_name),
    publishedAt: String(release.published_at || ""),
    releaseUrl: String(release.html_url || ""),
    source,
    fetchedAt: now,
  };
  cache.set(key, { view, fetchedAt: now, refreshAt: refresh ? now : (cached && cached.refreshAt) || 0 });
  return view;
}

function downloadAccept(host) {
  // GitHub API zipball 端点不接受 application/octet-stream（实测会 415）；
  // codeload/资产下载使用 octet-stream 正常。按主机选择 Accept，避免“测试全绿、真实下载 415”。
  return String(host || "").toLowerCase() === API_HOST ? "application/vnd.github+json" : "application/octet-stream";
}

export async function downloadReleaseZip(source, dest, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const maxBytes = Math.min(MAX_BYTES, Number(options.maxBytes) || MAX_BYTES);
  let current = String(source.url || "");
  let headers = { "user-agent": USER_AGENT, accept: downloadAccept(new URL(current).hostname) };
  for (let hop = 0; hop < 6; hop++) {
    assertAllowedUrl(current, DOWNLOAD_HOSTS);
    const res = await request(current, { fetchImpl, headers, timeoutMs: options.timeoutMs || 120000 });
    if (!res) throw ghError("network", "下载无响应");
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = headerGet(res, "location");
      if (!loc) throw ghError("redirect", "重定向缺少 Location");
      const next = new URL(loc, current);
      assertAllowedUrl(next.href, DOWNLOAD_HOSTS);
      if (next.hostname.toLowerCase() !== new URL(current).hostname.toLowerCase()) {
        headers = { "user-agent": USER_AGENT, accept: downloadAccept(next.hostname) };
      }
      current = next.href;
      continue;
    }
    if (!res.ok) {
      checkRateLimit(res);
      throw ghError("download-status", "下载失败 HTTP " + res.status, { status: res.status });
    }
    const declared = Number(headerGet(res, "content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw ghError("too-large", "下载超过 50MB");
    let buf;
    try { buf = Buffer.from(await res.arrayBuffer()); } catch (err) { throw ghError("download-read", "下载读取失败：" + String((err && err.message) || err)); }
    if (buf.length > maxBytes) throw ghError("too-large", "下载超过 50MB");
    if (Number.isFinite(declared) && declared > 0 && buf.length < declared) throw ghError("download-truncated", "下载不完整");
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, buf);
    return { bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex"), finalUrl: current };
  }
  throw ghError("redirect-limit", "重定向次数过多");
}

export function cleanupDownloadTemps(dataDir) {
  const dir = join(dataDir, "tmp");
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("mcp-dl-")) continue;
    const p = join(dir, name);
    try {
      if (Date.now() - statSync(p).mtimeMs > 60 * 60 * 1000) rmSync(p, { recursive: true, force: true });
    } catch {}
  }
}

export async function installLatestPlugin(dataDir, repoInput, options = {}) {
  const view = await fetchLatestRelease(repoInput, options);
  const tagVersion = normalizeTagVersion(view.tag);
  const modern = compareVersions(tagVersion, "0.9.0") >= 0;
  const needsOfficial = modern && view.source.kind !== "asset";
  const allowZipball = options.allowZipball === true;
  if (needsOfficial && !allowZipball) {
    const blocker = { code: "github-asset-missing", message: "GitHub release 缺少官方 plugin-glm*.zip asset（plugin-glm >=0.9.0 必须使用官方 asset）；请改用本地 zip，或显式 --allow-zipball", tag: view.tag, repo: view.repo, sourceKind: view.source.kind };
    if (options.dryRun === true) {
      return {
        ok: false,
        dryRun: true,
        code: "github-asset-missing",
        error: blocker.message,
        id: "plugin-glm",
        version: tagVersion,
        dataDir,
        target: join(dataDir, "mcp-plugins", "plugin-glm"),
        github: { repo: view.repo, tag: view.tag, sourceKind: view.source.kind, digestKind: view.source.digestKind || "" },
        blockers: [blocker],
        warnings: [],
      };
    }
    return {
      ok: false,
      dryRun: false,
      code: "github-asset-missing",
      error: blocker.message,
      id: "plugin-glm",
      version: tagVersion,
      github: { repo: view.repo, tag: view.tag, sourceKind: view.source.kind },
      blockers: [blocker],
      warnings: [],
    };
  }
  const warnings = [];
  if (needsOfficial && allowZipball) warnings.push("zipball 非官方 digest（--allow-zipball 显式确认，非官方发布资产）");
  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      dryRunPlan: true,
      id: "plugin-glm",
      version: tagVersion,
      dataDir,
      target: join(dataDir, "mcp-plugins", "plugin-glm"),
      github: { repo: view.repo, tag: view.tag, sourceKind: view.source.kind, size: Number(view.source.size) || 0, digest: view.source.digest || "", digestKind: needsOfficial && allowZipball ? "non-official" : view.source.digestKind },
      would: { install: true, source: view.source.kind, assetName: view.source.name || "", copyRuntimePaths: ["config.json", "output"], hostChanges: (Array.isArray(options.agents) ? options.agents : []).filter(Boolean) },
      blockers: [],
      warnings,
    };
  }
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const tmp = mkdtempSync(join(dataDir, "tmp", "mcp-dl-"));
  const dest = join(tmp, "source.zip");
  try {
    if (typeof options.onPhase === "function") options.onPhase("downloading");
    const dl = await downloadReleaseZip(view.source, dest, options);
    if (typeof options.onPhase === "function") options.onPhase("verifying");
    if (view.source.digest && String(view.source.digest).toLowerCase().startsWith("sha256:")) {
      const want = String(view.source.digest).toLowerCase().slice(7);
      if (want !== dl.sha256) throw ghError("digest-mismatch", "asset digest 不匹配");
    }
    if (options.expectedHash && String(options.expectedHash).toLowerCase() !== dl.sha256) {
      throw ghError("hash-mismatch", view.source.kind === "zipball" ? "zipball 不可复现，哈希与记录不一致" : "下载哈希与确认值不一致");
    }
    const effectiveDigestKind = needsOfficial && allowZipball ? "non-official" : view.source.digestKind;
    const source = {
      kind: view.source.kind,
      repo: view.repo,
      tag: view.tag,
      sha256: dl.sha256,
      bytes: dl.bytes,
      digestKind: effectiveDigestKind,
      releaseUrl: view.releaseUrl,
      installedAt: new Date().toISOString(),
    };
    if (typeof options.onPhase === "function") options.onPhase("installing");
    const r = await installPlugin(dataDir, dest, {
      home: options.home,
      agents: Array.isArray(options.agents) ? options.agents : [],
      autostart: options.autostart === true,
      force: options.force === true,
      confirmed: options.confirmed === true,
      expectedHash: dl.sha256,
      github: true,
      githubTag: view.tag,
      source,
      runInstaller: options.runInstaller,
      noRunInstaller: options.noRunInstaller === true,
      strictHosts: true,
      profile: typeof options.profile === "string" ? options.profile : undefined,
    });
    return { ...r, warnings, github: { repo: view.repo, tag: view.tag, sourceKind: view.source.kind, size: dl.bytes, sha256: dl.sha256, digestKind: effectiveDigestKind } };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

export function clearGithubCache() {
  cache.clear();
}

export function cliExitCode(r) {
  if (!r || r.ok) return 0;
  const c = String(r.code || "");
  if (c === "installer-failed") return 5;
  if (["network", "timeout", "rate-limit", "http-status", "download-status"].includes(c)) return 3;
  if (["digest-mismatch", "hash-mismatch", "repo-invalid", "identity"].includes(c)) return 4;
  if (c === "installer" || r.installer || r.rolledBack) return 5;
  if (["busy", "port-busy", "external-instance", "state-conflict", "version-conflict", "global-disabled", "service-disabled", "paused-by-user"].includes(c)) return 6;
  if (c === "confirm-required" || c === "confirm") return 7;
  if (c === "test-token-required" || c === "test-token-invalid" || c === "test-token-expired" || c === "test-token-used" || c === "origin-invalid" || c === "loopback-only" || c === "test-token-scope" || c === "report-expired" || c === "unauthorized" || c === "forbidden" || c === "host-invalid" || c === "source-not-allowlisted" || c === "approval-required" || c === "admission-required" || c === "admission-failed" || c === "manifest-invalid" || c === "path-unsafe" || c === "permission-scope-invalid" || c === "secret-detected" || c === "transport-unsupported" || c === "endpoint-not-loopback" || c === "queue-persistence-missing" || c === "shell-wrapper-forbidden" || c === "lifecycle-missing" || c === "extract-limit-exceeded" || c === "ticket-invalid" || c === "ticket-expired" || c === "ticket-revoked" || c === "ticket-state-invalid" || c === "needs-revalidate" || c === "tampered" || c === "legacy_unverified" || c === "duplicate-id") return 8;
  if (["health-failed", "health-timeout", "health-field-missing", "spawn-failed", "stop-unsupported", "stop-failed", "trial-failed", "trial_failed", "pause-failed", "resume-failed", "protocol-incompatible", "tools-invalid", "nonce-mismatch", "ready-false", "skill-sync-busy"].includes(c)) return 9;
  if (c === "paused-by-user") return 6;
  return 2;
}
