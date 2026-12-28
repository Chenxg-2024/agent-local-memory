// Author: Ansel Chen
// 1.6.0 修复轮 F5：市场源 URL 自动识别（第一步索引类：GitHub raw 索引/raw index JSON/GitHub Releases/zip/本地目录；
// 第二步 GitHub repo tree 扫描含 SKILL.md 的目录）。仅 https 与本地目录；DNS 解析后 IP 复检；超时 10s/响应≤2MB/zip≤20MB/文件≤500/缓存 600s。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { lookup } from "node:dns/promises";
import { runTar } from "./tar.mjs";
import {
  validateMarketSourceUrl, isPrivateOrLoopbackIp, MAX_URL_BYTES, MAX_ZIP_BYTES, MAX_MARKET_FILES, MARKET_TIMEOUT_MS, MARKET_CACHE_TTL_MS,
} from "./market-sources.mjs";

export class MarketError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = "MarketError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const INDEX_FILES = ["market-index.json", "index.json", "skills-index.json", "market/index.json"];
const MAX_REDIRECTS = 3;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_SKILL_BYTES = 20 * 1024 * 1024;
const DEFAULT_CACHE = new Map();

export function clearMarketCache() {
  DEFAULT_CACHE.clear();
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function posix(p) {
  return String(p).replace(/\\/g, "/");
}

function frontmatterBlock(text) {
  const m = String(text || "").match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return m ? m[1] : "";
}

function unquote(v) {
  const s = String(v || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

/** 轻量 frontmatter 解析：name/description/version/category/license/triggers（支持内联数组与 - 列表）。 */
export function parseSkillFrontmatter(text) {
  const block = frontmatterBlock(text);
  const data = { name: "", description: "", version: "", category: "", license: "", triggers: [] };
  if (!block) return data;
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2];
    if (key === "triggers" || key === "tags") {
      const inline = val.trim().match(/^\[(.*)\]$/);
      if (inline) {
        data.triggers = inline[1].split(",").map((x) => unquote(x)).filter(Boolean);
      } else {
        const list = [];
        for (let j = i + 1; j < lines.length; j++) {
          const lm = lines[j].match(/^\s*-\s+(.*)$/);
          if (!lm) break;
          list.push(unquote(lm[1]));
        }
        data.triggers = list.filter(Boolean);
      }
    } else if (["name", "description", "version", "category", "license"].includes(key)) {
      data[key] = unquote(val);
    }
  }
  return data;
}

/** 文件集合的 bundle sha256：按相对路径排序（POSIX），排除 manifest.json；拼接 `rel:sha256(file)\n` 后取 sha256。 */
export function computeBundleSha(dir, fileList = null) {
  let rels = [];
  if (Array.isArray(fileList)) {
    rels = fileList.map(posix).filter((r) => r !== "manifest.json");
  } else {
    const walk = (d, base) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === ".git" || e.name === ".skill-meta.json") continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p, base);
        else {
          const rel = posix(relative(base, p));
          if (rel === "manifest.json") continue;
          rels.push(rel);
        }
      }
    };
    walk(dir, dir);
  }
  rels.sort();
  const h = createHash("sha256");
  for (const rel of rels) {
    h.update(rel + ":" + sha256Hex(readFileSync(join(dir, rel.split("/").join(sep)))) + "\n");
  }
  return h.digest("hex");
}

function isSafeName(s) {
  const v = String(s || "");
  return /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5._-]{0,79}$/.test(v) && !v.includes("..");
}

function publicFileEntry(f) {
  if (typeof f === "string") return { path: f };
  return { path: String(f.path || ""), ...(Number.isFinite(f.bytes) ? { bytes: f.bytes } : {}), ...(f.sha256 ? { sha256: String(f.sha256) } : {}) };
}

/** zip 条目列表校验：路径穿越/绝对路径/反斜杠/文件数上限。 */
export function checkZipEntryList(names, { maxFiles = MAX_MARKET_FILES } = {}) {
  const files = [];
  for (const rawName of Array.isArray(names) ? names : []) {
    const raw = String(rawName || "").trim();
    if (!raw) continue;
    const name = raw.replace(/^\.\//, "");
    if (raw.endsWith("/") || name.endsWith("/")) continue;
    if (name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name) || name.includes("\\") || name.includes("\0")) {
      return { ok: false, code: "zip-path-traversal", error: "zip 条目含非法路径（路径穿越防护）：" + raw };
    }
    if (name.split("/").includes("..")) {
      return { ok: false, code: "zip-path-traversal", error: "zip 条目含非法路径（路径穿越防护）：" + raw };
    }
    files.push(name);
    if (files.length > maxFiles) {
      return { ok: false, code: "too-many-files", error: "zip 文件数超过上限 " + maxFiles + "（too-many-files）" };
    }
  }
  return { ok: true, files };
}

/**
 * P1-1：解析 zip 中央目录（平台无关）读取每条的 UNIX 模式：symlink / 非普通条目（设备/管道等）一律拒绝。
 * 解析失败返回 null（由 tar -tvf 类型列与解压后 lstat 巡检兜底）。
 */
function zipMetaEntries(buf) {
  try {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const n = u8.byteLength;
    let eocd = -1;
    for (let i = n - 22; i >= Math.max(0, n - 65557); i--) {
      if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;
    const total = dv.getUint16(eocd + 10, true);
    const cdOff = dv.getUint32(eocd + 16, true);
    const out = [];
    let p = cdOff;
    for (let i = 0; i < total; i++) {
      if (p + 46 > n || dv.getUint32(p, true) !== 0x02014b50) return null;
      const madeBy = dv.getUint16(p + 4, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const extAttr = dv.getUint32(p + 38, true);
      if (p + 46 + nameLen > n) return null;
      const name = new TextDecoder("utf-8").decode(u8.subarray(p + 46, p + 46 + nameLen));
      const unix = (madeBy >> 8) === 3 || (madeBy >> 8) === 19;
      const mode = unix ? (extAttr >>> 16) & 0xffff : 0;
      const type = mode & 0o170000;
      out.push({ name, mode, type, symlink: unix && type === 0o120000, dir: name.endsWith("/") || type === 0o040000, regular: type === 0 || type === 0o100000 });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } catch {
    return null;
  }
}

/** P1-1：tar -tvf 列表类型列校验：仅允许普通文件(-)与目录(d)；符号链接(l)/硬链接(h)/设备等一律拒绝。 */
export function checkZipListing(listing) {
  for (const raw of Array.isArray(listing) ? listing : []) {
    const line = String(raw || "").trim();
    const m = line.match(/^([\-dlhbcps?])[rwxStTs\-]{9}/);
    if (!m) continue;
    if (m[1] !== "-" && m[1] !== "d") {
      throw new MarketError("invalid-zip", "zip 含符号链接/非常规条目（类型 " + m[1] + "），拒绝解压：" + line.slice(0, 120));
    }
  }
  return { ok: true };
}

/** P1-1：解压后目录巡检：任何符号链接/非常规文件（非普通文件、非目录）直接拒绝。 */
function assertNoLinks(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new MarketError("invalid-zip", "解压结果含符号链接，拒绝：" + e.name);
    if (st.isDirectory()) assertNoLinks(p);
    else if (!st.isFile()) throw new MarketError("invalid-zip", "解压结果含非常规文件，拒绝：" + e.name);
  }
}

function assertSafeRel(rel) {
  const r = posix(rel);
  if (!r || r.startsWith("/") || /^[A-Za-z]:/.test(r) || r.includes("\0") || r.split("/").includes("..") || r.includes("\\")) {
    throw new MarketError("path-traversal", "条目文件路径非法（路径穿越防护）：" + rel);
  }
  return r;
}

function isPublicIp(ip) {
  return !isPrivateOrLoopbackIp(ip);
}

async function defaultResolveHost(host) {
  const all = await lookup(host, { all: true, verbatim: true });
  return (Array.isArray(all) ? all : [all]).map((x) => (typeof x === "string" ? x : x && x.address)).filter(Boolean);
}

function assertHttpsUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new MarketError("url-invalid", "URL 非法");
  }
  if (u.protocol !== "https:") throw new MarketError("url-insecure", "仅允许 https（重定向/资源地址拒绝非 https）");
  if (u.port && u.port !== "443") throw new MarketError("url-invalid", "仅允许 443 端口");
  if (u.username || u.password) throw new MarketError("url-invalid", "URL 不允许携带凭据");
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new MarketError("private-address", "拒绝本机/内网主机名：" + host);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    if (!isPublicIp(host)) throw new MarketError("private-address", "拒绝内网/回环 IP：" + host);
    return u;
  }
  return u;
}

async function assertSafeHttps(rawUrl, options) {
  const u = assertHttpsUrl(rawUrl);
  const host = u.hostname.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return u;
  const resolveHost = typeof options.resolveHost === "function" ? options.resolveHost : defaultResolveHost;
  let addrs;
  try {
    addrs = await resolveHost(host);
  } catch (e) {
    throw new MarketError("network", "域名解析失败：" + host + "：" + String((e && e.message) || e));
  }
  const list = (Array.isArray(addrs) ? addrs : [addrs]).filter(Boolean).map(String);
  if (!list.length) throw new MarketError("network", "域名无解析结果：" + host);
  if (list.some(isPrivateOrLoopbackIp)) {
    throw new MarketError("private-address", "域名解析到内网/回环地址，拒绝访问：" + host);
  }
  return u;
}

/**
 * P2-1：响应体读取（计时器覆盖到读取结束）：优先流式累计，超过上限立即中止；否则回退 arrayBuffer。
 */
async function readLimitedBody(res, maxBytes, tooLargeCode, label) {
  const clRaw = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("content-length") : "";
  const cl = Number(clRaw);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new MarketError(tooLargeCode, label + "超过上限（" + tooLargeCode + "）");
  }
  const body = res && res.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const v = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += v.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new MarketError(tooLargeCode, label + "超过上限（" + tooLargeCode + "）");
      }
      chunks.push(v);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }
  const ab = await res.arrayBuffer();
  const buf = ab instanceof Uint8Array ? ab : new Uint8Array(ab);
  if (buf.byteLength > maxBytes) {
    throw new MarketError(tooLargeCode, label + "超过上限（" + tooLargeCode + "）");
  }
  return buf;
}

/**
 * 安全 https 请求：仅 https、443、无凭据、DNS 解析后 IP 复检（TOCTOU 已知限制登记 plan）、手动重定向逐跳复检、超时、响应大小上限。
 * 返回 { res, url, buf }。
 */
async function safeFetch(rawUrl, options = {}, { maxBytes = MAX_URL_BYTES, tooLargeCode = "response-too-large", label = "响应" } = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Math.max(10, Number(options.timeoutMs) || MARKET_TIMEOUT_MS);
  let current = String(rawUrl || "");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = await assertSafeHttps(current, options);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res = null;
      try {
        res = await fetchImpl(u.href, {
          method: "GET",
          headers: { "user-agent": "agent-memory-market/1.6.0", accept: "application/json, application/zip, text/plain, */*" },
          redirect: "manual",
          signal: ctrl.signal,
        });
      } catch (e) {
        if (e && (e.name === "AbortError" || e.code === "ABORT_ERR")) throw new MarketError("timeout", "请求超时（>" + timeoutMs + "ms）");
        throw new MarketError("network", "网络请求失败：" + String((e && e.message) || e));
      }
      if ([301, 302, 303, 307, 308].includes(Number(res && res.status))) {
        const loc = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("location") : "";
        if (!loc) throw new MarketError("redirect-invalid", "重定向缺少 Location");
        if (hop === MAX_REDIRECTS) throw new MarketError("redirect-too-many", "重定向次数过多");
        let next;
        try {
          next = new URL(String(loc), u.href).href;
        } catch {
          throw new MarketError("redirect-invalid", "重定向地址非法");
        }
        current = next;
        continue;
      }
      const buf = await readLimitedBody(res, maxBytes, tooLargeCode, label);
      return { res, url: u.href, buf };
    } catch (e) {
      if (e instanceof MarketError) throw e;
      if (e && (e.name === "AbortError" || e.code === "ABORT_ERR")) throw new MarketError("timeout", "请求超时（>" + timeoutMs + "ms）");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new MarketError("redirect-too-many", "重定向次数过多");
}

function decodeText(buf) {
  return new TextDecoder("utf-8").decode(buf);
}

async function fetchJson(rawUrl, options, opts = {}) {
  const r = await safeFetch(rawUrl, options, { maxBytes: opts.maxBytes || MAX_URL_BYTES, tooLargeCode: opts.tooLargeCode || "response-too-large", label: opts.label || "响应" });
  if (opts.allow404 && r.res.status === 404) return { status: 404, json: null, url: r.url };
  if (r.res.status !== 200) throw new MarketError("http-status", "HTTP " + r.res.status + "：" + rawUrl);
  let json;
  try {
    json = JSON.parse(decodeText(r.buf));
  } catch {
    throw new MarketError("invalid-json", "返回不是合法 JSON：" + rawUrl);
  }
  return { status: 200, json, url: r.url };
}

async function fetchBuffer(rawUrl, options, opts = {}) {
  const r = await safeFetch(rawUrl, options, { maxBytes: opts.maxBytes || MAX_URL_BYTES, tooLargeCode: opts.tooLargeCode || "response-too-large", label: opts.label || "响应" });
  if (r.res.status !== 200) throw new MarketError("http-status", "HTTP " + r.res.status + "：" + rawUrl);
  return r;
}

function classifyGithubUrl(u) {
  const segs = u.pathname.split("/").filter(Boolean);
  if (segs.length < 2) throw new MarketError("unsupported-url", "GitHub URL 需包含 owner/repo");
  const owner = segs[0], repo = segs[1];
  const rest = segs.slice(2);
  if (!rest.length) return { kind: "github-repo", owner, repo, url: "https://github.com/" + owner + "/" + repo };
  if (rest[0] === "releases") {
    if (rest[1] === "download" && /\.zip$/i.test(u.pathname)) return { kind: "zip-url", url: u.href };
    const tag = rest[1] === "tag" && rest[2] ? decodeURIComponent(rest[2]) : "";
    return { kind: "github-release", owner, repo, tag, url: u.href };
  }
  if (rest[0] === "blob" || rest[0] === "raw") {
    const branch = rest[1] || "";
    const path = rest.slice(2).join("/");
    if (!branch || !path) throw new MarketError("unsupported-url", "GitHub blob/raw URL 缺少分支或文件路径");
    const raw = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/" + branch + "/" + path;
    if (/\.zip$/i.test(path)) return { kind: "zip-url", owner, repo, url: raw };
    if (/\.json$/i.test(path)) return { kind: "raw-index", owner, repo, url: raw };
    throw new MarketError("unsupported-url", "GitHub blob/raw 仅支持 .json/.zip：" + path);
  }
  if (rest[0] === "tree") return { kind: "github-repo", owner, repo, url: "https://github.com/" + owner + "/" + repo };
  if (/\.zip$/i.test(u.pathname)) return { kind: "zip-url", owner, repo, url: u.href };
  if (/\.json$/i.test(u.pathname)) return { kind: "raw-index", owner, repo, url: u.href };
  if (rest.length === 2) return { kind: "github-repo", owner, repo, url: "https://github.com/" + owner + "/" + repo };
  throw new MarketError("unsupported-url", "无法识别的 GitHub URL：" + u.href);
}

/** 规范化并分类输入：github-repo / github-release / raw-index / zip-url / local-dir。 */
export function classifyMarketInput(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new MarketError("url-invalid", "URL/路径不能为空");
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  if (!hasScheme) {
    if (/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.test(raw)) {
      const [owner, repo] = raw.split("/");
      return { kind: "github-repo", owner, repo, url: "https://github.com/" + owner + "/" + repo };
    }
    const v = validateMarketSourceUrl(raw);
    if (v.ok && v.kind === "local-dir") return { kind: "local-dir", dir: v.normalized, url: raw };
    throw new MarketError("url-invalid", v.error || "无法识别的输入（需 https URL、owner/repo 或存在的本地目录）");
  }
  const v = validateMarketSourceUrl(raw);
  if (!v.ok) throw new MarketError("url-invalid", v.error || "URL 非法");
  if (v.kind === "local-dir") return { kind: "local-dir", dir: v.normalized, url: raw };
  const u = new URL(v.normalized);
  const host = u.hostname.toLowerCase();
  if (host === "github.com") return classifyGithubUrl(u);
  if (host === "raw.githubusercontent.com") {
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length < 4) throw new MarketError("unsupported-url", "raw.githubusercontent.com URL 缺少 owner/repo/branch/路径");
    const [owner, repo] = segs;
    if (/\.zip$/i.test(u.pathname)) return { kind: "zip-url", owner, repo, url: u.href };
    if (/\.json$/i.test(u.pathname)) return { kind: "raw-index", owner, repo, url: u.href };
    throw new MarketError("unsupported-url", "raw URL 仅支持 .json/.zip");
  }
  if (host === "api.github.com") {
    const m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/releases(?:\/(?:latest|tags\/([^/]+)))?\/?$/);
    if (m) return { kind: "github-release", owner: m[1], repo: m[2], tag: m[3] ? decodeURIComponent(m[3]) : "", url: u.href };
    throw new MarketError("unsupported-url", "api.github.com 仅支持 releases 地址");
  }
  if (/\.zip$/i.test(u.pathname)) return { kind: "zip-url", url: u.href };
  if (/\.json$/i.test(u.pathname)) return { kind: "raw-index", url: u.href };
  throw new MarketError("unsupported-url", "仅支持 GitHub 仓库/Release/JSON 索引/ZIP/本地目录：" + u.href);
}

// ---------- 目录扫描 ----------

function listSkillDirs(dirRoot) {
  const skip = (name) => name.startsWith(".") || name === "node_modules" || name.startsWith("_archive") || name === ".backups" || name === ".git";
  if (existsSync(join(dirRoot, "SKILL.md"))) return [dirRoot];
  const out = [];
  const top = readdirSync(dirRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && !skip(e.name));
  if (!top.length) return [];
  // 单包 zip 常见形态：顶层唯一目录含 SKILL.md（pack/SKILL.md）
  if (top.length === 1 && existsSync(join(dirRoot, top[0].name, "SKILL.md"))) return [join(dirRoot, top[0].name)];
  for (const e of top) {
    const d1 = join(dirRoot, e.name);
    if (existsSync(join(d1, "SKILL.md"))) {
      out.push(d1);
      continue;
    }
    let subs = [];
    try {
      subs = readdirSync(d1, { withFileTypes: true }).filter((x) => x.isDirectory() && !skip(x.name));
    } catch {}
    for (const s of subs) {
      const d2 = join(d1, s.name);
      if (existsSync(join(d2, "SKILL.md"))) out.push(d2);
    }
  }
  return out;
}

function collectFiles(dirRoot, { maxFiles = MAX_MARKET_FILES } = {}) {
  const files = [];
  let total = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === ".git" || e.name === ".skill-meta.json" || e.name === ".alm-managed.json") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) throw new MarketError("symlink-rejected", "拒绝符号链接/非常规文件：" + posix(relative(dirRoot, p)));
        if (st.size > MAX_SINGLE_FILE_BYTES) throw new MarketError("too-large", "单个文件超过 2MB：" + posix(relative(dirRoot, p)));
        files.push({ abs: p, rel: posix(relative(dirRoot, p)), bytes: st.size, sha256: sha256Hex(readFileSync(p)) });
        total += st.size;
        if (files.length > maxFiles) throw new MarketError("too-many-files", "技能文件数超过上限 " + maxFiles + "（too-many-files）");
        if (total > MAX_TOTAL_SKILL_BYTES) throw new MarketError("too-large", "技能总大小超过 20MB");
      }
    }
  };
  walk(dirRoot);
  return { files, total };
}

function readManifest(dirRoot) {
  const f = join(dirRoot, "manifest.json");
  if (!existsSync(f)) return null;
  try {
    const j = JSON.parse(readFileSync(f, "utf8"));
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

/**
 * 扫描目录得到技能条目（SKILL.md 目录各一条）。
 * 返回 {entries, warnings}；entry.origin 用于安装取文件。
 */
export function scanSkillDirectory(dirRoot, { trust = "local", sourceType = "local-dir", maxFiles = MAX_MARKET_FILES, warnings = [] } = {}) {
  const dirs = listSkillDirs(dirRoot);
  if (!dirs.length) throw new MarketError("no-skills", "目录中未找到含 SKILL.md 的技能");
  const entries = [];
  for (const d of dirs) {
    const { files } = collectFiles(d, { maxFiles });
    const skillFile = files.find((f) => f.rel === "SKILL.md");
    if (!skillFile) continue;
    const text = readFileSync(skillFile.abs, "utf8");
    const fm = parseSkillFrontmatter(text);
    const manifest = readManifest(d);
    const name = String((manifest && (manifest.name || manifest.id)) || fm.name || basename(d)).trim();
    if (!isSafeName(name)) throw new MarketError("invalid-name", "技能名非法：" + name);
    const triggers = Array.isArray(manifest && manifest.triggers) && manifest.triggers.length ? manifest.triggers.map(String) : fm.triggers.length ? fm.triggers : [name];
    const originKind = sourceType === "zip-url" || sourceType === "github-release-zip" ? "staged-dir" : "local-dir";
    const entry = {
      id: name,
      name,
      version: String((manifest && manifest.version) || fm.version || "0.0.0"),
      summary: String((manifest && (manifest.summary || manifest.description)) || fm.description || "").slice(0, 300),
      triggers: triggers.slice(0, 20),
      category: String((manifest && manifest.category) || fm.category || "未分类").slice(0, 40),
      files: files.map((f) => ({ path: f.rel, bytes: f.bytes, sha256: f.sha256 })),
      sha256: String((manifest && manifest.sha256) || "").toLowerCase(),
      trust,
      origin: { kind: originKind, dir: d, ...(originKind === "staged-dir" ? { dirRel: posix(relative(dirRoot, d)) } : {}) },
    };
    if (entry.sha256 && !/^[0-9a-f]{64}$/.test(entry.sha256)) entry.sha256 = "";
    if (!entry.sha256) warnings.push(entry.id + ": 条目未提供 sha256，无法校验完整性");
    entries.push(entry);
  }
  if (!entries.length) throw new MarketError("no-skills", "目录中未找到含 SKILL.md 的技能");
  return { entries, warnings };
}

function resolveUrlMaybe(maybe, baseUrl) {
  const s = String(maybe || "").trim();
  if (!s) return "";
  let abs;
  try {
    abs = new URL(s, baseUrl || undefined).href;
  } catch {
    throw new MarketError("url-invalid", "资源地址非法：" + s);
  }
  assertHttpsUrl(abs);
  return abs;
}

function parseIndexJson(json, { indexUrl, assetMap = null, rawBase = "", mode = "raw-index", trust = "community" } = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new MarketError("invalid-index", "索引不是 JSON 对象");
  if (Number(json.indexVersion) !== 1) throw new MarketError("index-version", "不支持的索引版本（需 indexVersion:1）：" + String(json.indexVersion));
  const list = Array.isArray(json.entries) ? json.entries : Array.isArray(json.skills) ? json.skills : Array.isArray(json.items) ? json.items : null;
  if (!list) throw new MarketError("invalid-index", "索引缺少 entries 数组");
  const base = indexUrl ? new URL(".", indexUrl).href : rawBase;
  const warnings = [];
  const entries = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const name = String(e.id || e.name || "").trim();
    if (!name) continue;
    const entry = {
      id: name,
      name,
      version: String(e.version || "0.0.0"),
      summary: String(e.summary || e.description || "").slice(0, 300),
      triggers: (Array.isArray(e.triggers) ? e.triggers : Array.isArray(e.tags) ? e.tags : [name]).map(String).slice(0, 20),
      category: String(e.category || "未分类").slice(0, 40),
      files: [],
      sha256: String(e.sha256 || "").toLowerCase(),
      trust: String(e.trust || trust).slice(0, 20),
      origin: { kind: "none" },
    };
    if (entry.sha256 && !/^[0-9a-f]{64}$/.test(entry.sha256)) entry.sha256 = "";
    if (e.zip || e.zipUrl || e.downloadUrl) {
      let zipRaw = String(e.zip || e.zipUrl || e.downloadUrl || "");
      let zipUrl = "";
      const assetKey = assetMap ? basename(zipRaw) : "";
      if (assetMap && assetMap[assetKey]) {
        zipUrl = assetMap[assetKey].url;
        if (!entry.sha256 && assetMap[assetKey].sha256) entry.sha256 = assetMap[assetKey].sha256;
      } else if (/^https?:\/\//i.test(zipRaw)) {
        zipUrl = resolveUrlMaybe(zipRaw, rawBase || base);
      } else {
        const relBase = rawBase || base;
        zipUrl = resolveUrlMaybe(zipRaw.replace(/^\.\//, ""), relBase);
      }
      entry.origin = { kind: "zip", url: zipUrl };
      if (Array.isArray(e.files)) entry.files = e.files.map(publicFileEntry);
    } else if (Array.isArray(e.files)) {
      const inlineFiles = [];
      let allInline = true;
      for (const f of e.files) {
        if (typeof f === "string") {
          allInline = false;
          break;
        }
        if (typeof f.content === "string") {
          const rel = assertSafeRel(f.path);
          inlineFiles.push({ path: rel, content: f.content, sha256: String(f.sha256 || "").toLowerCase() });
        } else {
          allInline = false;
          break;
        }
      }
      if (allInline && inlineFiles.length) {
        entry.origin = { kind: "inline-files", files: inlineFiles };
        entry.files = inlineFiles.map((f) => ({ path: f.path, bytes: new TextEncoder().encode(f.content).byteLength, ...(f.sha256 ? { sha256: f.sha256 } : {}) }));
      } else if (Array.isArray(e.files) && e.files.some((f) => f && typeof f === "object" && f.url)) {
        const urlFiles = e.files.map((f) => ({ path: assertSafeRel(f.path), url: resolveUrlMaybe(f.url, rawBase || base), sha256: String(f.sha256 || "").toLowerCase() }));
        entry.origin = { kind: "url-files", files: urlFiles };
        entry.files = urlFiles.map((f) => ({ path: f.path, ...(f.sha256 ? { sha256: f.sha256 } : {}) }));
      } else {
        entry.files = e.files.map(publicFileEntry);
      }
    } else if (e.dir) {
      // P3-2：dir 来源未声明 zip/files 时无法安全物化；不生成不支持的 origin，安装时报 entry-no-source。
      warnings.push(entry.id + ": 条目仅声明 dir 未提供 zip/files，暂不支持安装来源");
    }
    if (!entry.sha256) warnings.push(entry.id + ": 条目未提供 sha256，无法校验完整性");
    entries.push(entry);
  }
  return { entries, warnings };
}

async function githubRepoTree(owner, repo, options) {
  const apiUrl = "https://api.github.com/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/git/trees/HEAD?recursive=1";
  const { json } = await fetchJson(apiUrl, options);
  const tree = Array.isArray(json && json.tree) ? json.tree : [];
  const blobs = tree.filter((x) => x && x.type === "blob" && typeof x.path === "string");
  const maxFiles = Number(options.maxFiles) || MAX_MARKET_FILES;
  if (blobs.length > maxFiles) throw new MarketError("too-many-files", "仓库文件数超过上限 " + maxFiles + "（too-many-files）");
  const warnings = [];
  if (json && json.truncated === true) warnings.push("仓库文件树被 GitHub 截断（truncated），仅识别返回的部分文件");
  const skillDirs = new Map();
  for (const b of blobs) {
    if (basename(b.path) !== "SKILL.md") continue;
    const d = b.path.includes("/") ? b.path.replace(/\/SKILL\.md$/, "") : "";
    if (!skillDirs.has(d)) skillDirs.set(d, []);
  }
  if (!skillDirs.size) throw new MarketError("no-skills", "仓库中未找到含 SKILL.md 的技能目录");
  const rawBase = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/HEAD/";
  for (const b of blobs) {
    for (const d of skillDirs.keys()) {
      if (d === "" ? !b.path.includes("/") : b.path.startsWith(d + "/")) skillDirs.get(d).push(b.path);
    }
  }
  const entries = [];
  let noSha = 0;
  for (const [d, paths] of skillDirs) {
    const mdPath = d ? d + "/SKILL.md" : "SKILL.md";
    const r = await fetchBuffer(rawBase + mdPath, options, { maxBytes: MAX_URL_BYTES });
    const text = decodeText(r.buf);
    if (new TextEncoder().encode(text).byteLength > 200 * 1024) throw new MarketError("too-large", "技能 SKILL.md 超过 200KB：" + mdPath);
    const fm = parseSkillFrontmatter(text);
    const name = String(fm.name || (d ? basename(d) : repo)).trim();
    if (!isSafeName(name)) throw new MarketError("invalid-name", "技能名非法：" + name);
    const relFiles = paths.map((p) => (d ? p.slice(d.length + 1) : p));
    const entry = {
      id: name,
      name,
      version: String(fm.version || "0.0.0"),
      summary: String(fm.description || "").slice(0, 300),
      triggers: (fm.triggers.length ? fm.triggers : [name]).slice(0, 20),
      category: String(fm.category || "未分类").slice(0, 40),
      files: relFiles.map((p) => ({ path: p })),
      sha256: "",
      trust: "community",
      origin: {
        kind: "github-tree",
        owner,
        repo,
        ref: "HEAD",
        dir: d,
        files: relFiles.map((p) => ({ path: p, url: rawBase + (d ? d + "/" : "") + p })),
      },
    };
    noSha++;
    entries.push(entry);
  }
  if (noSha) warnings.push(noSha + " 个条目未提供 sha256，无法校验完整性");
  return { entries, warnings };
}

async function handleGithubRepo(owner, repo, options) {
  const rawBase = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/HEAD/";
  for (const fname of INDEX_FILES) {
    const url = rawBase + fname;
    const r = await fetchJson(url, options, { allow404: true });
    if (r.status === 404) continue;
    const parsed = parseIndexJson(r.json, { indexUrl: url, rawBase, mode: "github-raw" });
    return { sourceType: "github-repo", detectedBy: "github-raw-index", sourceUrl: url, entries: parsed.entries, warnings: parsed.warnings };
  }
  const t = await githubRepoTree(owner, repo, options);
  return { sourceType: "github-repo", detectedBy: "github-repo-tree", sourceUrl: "https://github.com/" + owner + "/" + repo, entries: t.entries, warnings: t.warnings };
}

function stageZip(buf, options, label = "zip") {
  const tmpRoot = options.tmpRoot || join(tmpdir(), "am-market-" + process.pid);
  mkdirSync(tmpRoot, { recursive: true });
  const stage = mkdtempSync(join(tmpRoot, "stage-"));
  const zipPath = join(stage, "pkg.zip");
  writeFileSync(zipPath, buf);
  try {
    // P1-1 第 1 层：zip 中央目录 UNIX 模式（平台无关）——符号链接/设备/管道等一律拒绝
    const metas = zipMetaEntries(buf);
    if (metas) {
      for (const m of metas) {
        if (m.symlink || (!m.regular && !m.dir)) throw new MarketError("invalid-zip", "zip 含符号链接/非常规条目，拒绝解压：" + m.name);
      }
    }
    let names = [];
    try {
      names = String(runTar(["-tf", zipPath]) || "").split(/\r?\n/).filter(Boolean);
    } catch (e) {
      throw new MarketError("invalid-zip", "无法读取 zip 条目：" + String((e && e.message) || e));
    }
    const chk = checkZipEntryList(names, { maxFiles: Number(options.maxFiles) || MAX_MARKET_FILES });
    if (!chk.ok) throw new MarketError(chk.code, chk.error);
    // P1-1 第 2 层：tar -tvf 类型列（仅允许普通文件/目录）
    try {
      const listing = String(runTar(["-tvf", zipPath]) || "").split(/\r?\n/).filter(Boolean);
      checkZipListing(listing);
    } catch (e) {
      if (e instanceof MarketError) throw e;
      throw new MarketError("invalid-zip", "无法读取 zip 详情：" + String((e && e.message) || e));
    }
    const out = join(stage, "x");
    mkdirSync(out, { recursive: true });
    try {
      runTar(["-xf", zipPath, "-C", out]);
    } catch (e) {
      throw new MarketError("invalid-zip", "zip 解压失败：" + String((e && e.message) || e));
    }
    // P1-1 第 3 层：解压后 lstat 巡检（符号链接/非常规文件一律拒绝）
    assertNoLinks(out);
    return { stage, zipPath, out, sha256: sha256Hex(buf) };
  } catch (e) {
    try {
      rmSync(stage, { recursive: true, force: true });
    } catch {}
    throw e;
  }
}

async function handleZipUrl(url, options) {
  const r = await fetchBuffer(url, options, { maxBytes: Number(options.zipMaxBytes) || MAX_ZIP_BYTES, tooLargeCode: "zip-too-large", label: "zip" });
  const zipSha = sha256Hex(r.buf);
  const st = stageZip(r.buf, options, "zip-url");
  const scanned = scanSkillDirectory(st.out, { trust: "community", sourceType: "zip-url", maxFiles: Number(options.maxFiles) || MAX_MARKET_FILES });
  const warnings = scanned.warnings.slice();
  warnings.push("zip 来源未提供发布者 sha256，仅记录下载 zip 哈希（无法校验发布者完整性）");
  // P2-A：无发布者声明 sha256 时 entry.sha256 置空（hasSha256=false，UI 不显示 sha256 ✓）；仅记录 downloadSha256 供展示。
  const entries = scanned.entries.map((e) => ({
    ...e,
    sha256: "",
    downloadSha256: zipSha,
    origin: { kind: "staged-dir", dir: e.origin.dir, dirRel: e.origin.dirRel || "", zipPath: st.zipPath, zipSha256: zipSha },
  }));
  return { sourceType: "zip-url", detectedBy: "zip-url", sourceUrl: url, entries, warnings };
}

async function handleRawIndex(url, options) {
  const r = await fetchJson(url, options);
  const parsed = parseIndexJson(r.json, { indexUrl: r.url, mode: "raw-index" });
  return { sourceType: "raw-index", detectedBy: "raw-index", sourceUrl: r.url, entries: parsed.entries, warnings: parsed.warnings };
}

async function handleGithubRelease(owner, repo, options) {
  const apiUrl = "https://api.github.com/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/releases/latest";
  const { json: rel } = await fetchJson(apiUrl, options);
  const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
  const assetMap = {};
  for (const a of assets) {
    if (!a || !a.name || !a.browser_download_url) continue;
    const digest = String(a.digest || "").match(/^sha256:([0-9a-f]{64})$/i);
    assetMap[String(a.name)] = { url: String(a.browser_download_url), sha256: digest ? digest[1].toLowerCase() : "", size: Number(a.size) || 0 };
  }
  const idxAsset = assets.find((a) => a && a.name && /^(market-index|index|skills-index)\.json$/i.test(String(a.name)));
  if (idxAsset) {
    const idxUrl = String(idxAsset.browser_download_url || "");
    assertHttpsUrl(idxUrl);
    const r = await fetchJson(idxUrl, options);
    const parsed = parseIndexJson(r.json, { indexUrl: idxUrl, assetMap, mode: "github-release" });
    return { sourceType: "github-release", detectedBy: "github-release-index", sourceUrl: apiUrl, entries: parsed.entries, warnings: parsed.warnings };
  }
  const zipAsset = assets.find((a) => a && a.name && /\.zip$/i.test(String(a.name)) && /skill|market/i.test(String(a.name))) || assets.find((a) => a && a.name && /\.zip$/i.test(String(a.name)));
  if (!zipAsset) throw new MarketError("release-no-source", "Release 资产既没有索引 JSON，也没有技能 zip");
  const zurl = String(zipAsset.browser_download_url || "");
  assertHttpsUrl(zurl);
  const r = await fetchBuffer(zurl, options, { maxBytes: Number(options.zipMaxBytes) || MAX_ZIP_BYTES, tooLargeCode: "zip-too-large", label: "zip" });
  const st = stageZip(r.buf, options, "release");
  const scanned = scanSkillDirectory(st.out, { trust: "community", sourceType: "github-release-zip", maxFiles: Number(options.maxFiles) || MAX_MARKET_FILES });
  const digest = assetMap[String(zipAsset.name)] && assetMap[String(zipAsset.name)].sha256 ? assetMap[String(zipAsset.name)].sha256 : "";
  // P2-A：Release 资产声明了 digest 时必须与下载内容一致（不符直接拒绝）；仅声明值可作为 entry.sha256（否则置空）。
  if (digest && digest !== st.sha256) throw new MarketError("sha256-mismatch", "Release 资产 digest 与下载内容不一致，拒绝使用");
  const warnings = scanned.warnings.filter((w) => !(digest && w.includes("未提供 sha256")));
  if (!digest) warnings.push("Release 资产未声明 sha256，仅记录下载 zip 哈希（无法校验发布者完整性）");
  const entries = scanned.entries.map((e) => ({
    ...e,
    sha256: digest || "",
    downloadSha256: st.sha256,
    origin: { kind: "staged-dir", dir: e.origin.dir, dirRel: e.origin.dirRel || "", zipPath: st.zipPath, zipSha256: st.sha256 },
  }));
  return { sourceType: "github-release", detectedBy: "github-release-zip", sourceUrl: apiUrl, entries, warnings };
}

function cacheKeyOf(cls) {
  if (cls.kind === "local-dir") return "local|" + resolve(cls.dir).toLowerCase();
  return cls.kind + "|" + cls.url;
}

function publicResult(r) {
  return {
    sourceType: r.sourceType,
    detectedBy: r.detectedBy,
    sourceUrl: r.sourceUrl,
    entries: r.entries,
    warnings: r.warnings || [],
    fetchedAt: r.fetchedAt,
  };
}

/**
 * 解析/识别市场源（第一步索引类，第二步 GitHub repo tree）。
 * 选项：fetchImpl / resolveHost / timeoutMs / maxBytes / zipMaxBytes / maxFiles / cacheTtlMs / refresh / tmpRoot。
 */
export async function resolveMarketSource(input, options = {}) {
  const cls = classifyMarketInput(input);
  const cache = options.cache instanceof Map ? options.cache : DEFAULT_CACHE;
  const key = cacheKeyOf(cls);
  const ttl = Number.isFinite(Number(options.cacheTtlMs)) ? Number(options.cacheTtlMs) : MARKET_CACHE_TTL_MS;
  const now = Date.now();
  if (options.refresh !== true) {
    const hit = cache.get(key);
    if (hit && now - hit.at < ttl) return { ...publicResult(hit.value), fromCache: true };
  }
  let out;
  if (cls.kind === "local-dir") {
    const scanned = scanSkillDirectory(cls.dir, { trust: "local", sourceType: "local-dir", maxFiles: Number(options.maxFiles) || MAX_MARKET_FILES });
    out = { sourceType: "local-dir", detectedBy: "local-dir", sourceUrl: cls.dir, entries: scanned.entries, warnings: scanned.warnings };
  } else if (cls.kind === "github-repo") {
    out = await handleGithubRepo(cls.owner, cls.repo, options);
  } else if (cls.kind === "github-release") {
    out = await handleGithubRelease(cls.owner, cls.repo, options);
  } else if (cls.kind === "raw-index") {
    out = await handleRawIndex(cls.url, options);
  } else if (cls.kind === "zip-url") {
    out = await handleZipUrl(cls.url, options);
  } else {
    throw new MarketError("unsupported-url", "不支持的输入类型：" + cls.kind);
  }
  const value = { ...out, fetchedAt: new Date().toISOString() };
  cache.set(key, { at: Date.now(), value });
  return { ...publicResult(value), fromCache: false };
}

/** 安装层取条目文件时用：按 origin 物化到临时目录（调用方负责清理）。 */
export async function materializeMarketEntry(entry, options = {}, stageDir) {
  const origin = entry && entry.origin ? entry.origin : null;
  if (!origin || origin.kind === "none") throw new MarketError("entry-no-source", "条目未提供可下载来源（无 zip/files）");
  mkdirSync(stageDir, { recursive: true });
  const writeRel = (rel, data) => {
    const safe = assertSafeRel(rel);
    const dest = join(stageDir, safe.split("/").join(sep));
    const base = resolve(stageDir);
    if (!resolve(dest).toLowerCase().startsWith(base.toLowerCase() + sep)) throw new MarketError("path-traversal", "目标路径越界：" + rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  };
  if (origin.kind === "local-dir" || origin.kind === "staged-dir") {
    const src = String(origin.dir || "");
    if (!src || !existsSync(join(src, "SKILL.md"))) throw new MarketError("invalid-source", "来源技能目录不存在");
    if (origin.kind === "staged-dir" && origin.zipPath) {
      const zsha = sha256Hex(readFileSync(origin.zipPath));
      if (origin.zipSha256 && zsha !== String(origin.zipSha256).toLowerCase()) throw new MarketError("sha256-mismatch", "zip 包下载记录 sha256 不一致");
      if (entry.sha256 && zsha !== String(entry.sha256).toLowerCase()) throw new MarketError("sha256-mismatch", "zip 包 sha256 校验失败（与来源声明不一致）");
    }
    const { files } = collectFiles(src, { maxFiles: Number(options.maxFiles) || MAX_MARKET_FILES });
    for (const f of files) {
      if (f.rel === "manifest.json") continue;
      writeRel(f.rel, readFileSync(f.abs));
    }
    return { files: files.filter((f) => f.rel !== "manifest.json").map((f) => ({ path: f.rel, bytes: f.bytes })) };
  }
  if (origin.kind === "inline-files") {
    for (const f of Array.isArray(origin.files) ? origin.files : []) {
      const rel = assertSafeRel(f.path);
      const content = String(f.content || "");
      const buf = new TextEncoder().encode(content);
      if (f.sha256 && sha256Hex(buf) !== String(f.sha256).toLowerCase()) throw new MarketError("sha256-mismatch", "文件 sha256 校验失败：" + rel);
      writeRel(rel, buf);
    }
    return { files: (origin.files || []).map((f) => ({ path: f.path, bytes: new TextEncoder().encode(String(f.content || "")).byteLength })) };
  }
  if (origin.kind === "url-files" || origin.kind === "github-tree") {
    const files = Array.isArray(origin.files) ? origin.files : [];
    if (!files.length || files.length > (Number(options.maxFiles) || MAX_MARKET_FILES)) throw new MarketError("too-many-files", "条目文件数非法或超过上限");
    let total = 0;
    for (const f of files) {
      const rel = assertSafeRel(f.path);
      const r = await fetchBuffer(f.url, options, { maxBytes: MAX_URL_BYTES });
      if (f.sha256 && sha256Hex(r.buf) !== String(f.sha256).toLowerCase()) throw new MarketError("sha256-mismatch", "文件 sha256 校验失败：" + rel);
      total += r.buf.byteLength;
      if (total > MAX_TOTAL_SKILL_BYTES) throw new MarketError("too-large", "技能总大小超过 20MB");
      writeRel(rel, r.buf);
    }
    return { files: files.map((f) => ({ path: f.path })) };
  }
  if (origin.kind === "zip") {
    const r = await fetchBuffer(origin.url, options, { maxBytes: Number(options.zipMaxBytes) || MAX_ZIP_BYTES, tooLargeCode: "zip-too-large", label: "zip" });
    const zsha = sha256Hex(r.buf);
    if (entry.sha256 && zsha !== String(entry.sha256).toLowerCase()) throw new MarketError("sha256-mismatch", "zip 包 sha256 校验失败（与声明不一致）");
    const st = stageZip(r.buf, options, "install");
    try {
      // 从解压结果找 SKILL.md 根：优先唯一顶层目录
      const dirs = listSkillDirs(st.out);
      if (!dirs.length) throw new MarketError("no-skills", "zip 中未找到含 SKILL.md 的技能");
      const src = dirs.length === 1 ? dirs[0] : join(st.out, basename(String(entry.name || "skill")));
      const pick = dirs.includes(src) ? src : dirs[0];
      const { files } = collectFiles(pick, { maxFiles: Number(options.maxFiles) || MAX_MARKET_FILES });
      for (const f of files) {
        if (f.rel === "manifest.json") continue;
        writeRel(f.rel, readFileSync(f.abs));
      }
      return { files: files.filter((f) => f.rel !== "manifest.json").map((f) => ({ path: f.rel, bytes: f.bytes })), zipSha256: zsha };
    } finally {
      try {
        rmSync(st.stage, { recursive: true, force: true });
      } catch {}
    }
  }
  throw new MarketError("unsupported-origin", "不支持的条目来源类型：" + String(origin.kind));
}
