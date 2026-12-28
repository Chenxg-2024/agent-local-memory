// Author: Ansel Chen
// 1.6.0 修复轮 F5：市场源配置（dataDir/market-sources.json）：默认仅 builtin；URL 源默认关；
// 仅 https 与本地目录，拒绝 http/内网/回环（解析后 IP 复检在 resolver 的 fetch 前做）。
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export const SOURCE_TYPES = ["builtin", "github-repo", "github-release", "raw-index", "zip-url", "local-dir"];
export const DEFAULT_PLUGIN_REPOS = ["Chenxg-2024/plugin-glm"];
export const MAX_SOURCES = 20;
export const MAX_URL_BYTES = 2 * 1024 * 1024;
export const MAX_ZIP_BYTES = 20 * 1024 * 1024;
export const MAX_MARKET_FILES = 500;
export const MARKET_TIMEOUT_MS = 10000;
export const MARKET_CACHE_TTL_MS = 600000;

export function marketSourcesPath(dataDir) {
  return join(String(dataDir || ""), "market-sources.json");
}

function defaultConfig() {
  return {
    sources: [{ id: "builtin", type: "builtin", url: "", enabled: true, trust: "official" }],
    pluginRepos: [...DEFAULT_PLUGIN_REPOS],
  };
}

/** 读取市场源配置（文件不存在/损坏返回默认：仅 builtin；URL 源默认关闭；不自动联网、不自动落盘）。 */
export function readMarketSources(dataDir) {
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(marketSourcesPath(dataDir), "utf8"));
  } catch {}
  const base = defaultConfig();
  const map = new Map();
  for (const s of base.sources) map.set(String(s.id), { ...s });
  for (const s of raw && Array.isArray(raw.sources) ? raw.sources : []) {
    if (!s || typeof s !== "object") continue;
    const type = SOURCE_TYPES.includes(String(s.type)) ? String(s.type) : "raw-index";
    if (type === "builtin") continue;
    const id = String(s.id || "").trim().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40) || "src-" + map.size;
    if (map.has(id)) continue;
    map.set(id, {
      id,
      type,
      url: String(s.url || ""),
      enabled: s.enabled === true, // URL 源默认关闭（仅显式 true 才启用）
      trust: typeof s.trust === "string" ? s.trust.slice(0, 20) : "community",
    });
  }
  const pluginRepos = [];
  for (const r of raw && Array.isArray(raw.pluginRepos) ? raw.pluginRepos : []) {
    if (typeof r === "string" && r.trim()) pluginRepos.push(r.trim());
  }
  for (const d of DEFAULT_PLUGIN_REPOS) {
    if (!pluginRepos.some((x) => x.toLowerCase() === d.toLowerCase())) pluginRepos.unshift(d);
  }
  return {
    sources: [...map.values()].slice(0, MAX_SOURCES),
    pluginRepos: [...new Set(pluginRepos)].slice(0, 30),
  };
}

/** 保存市场源配置（校验每项 URL 合法性；写前强制包含 builtin 与官方 plugin repo；原子写）。 */
export function writeMarketSources(dataDir, cfg) {
  const dir = String(dataDir || "");
  if (!dir) throw new Error("dataDir 不能为空");
  const next = { sources: [{ id: "builtin", type: "builtin", url: "", enabled: true, trust: "official" }], pluginRepos: [] };
  const seen = new Set(["builtin"]);
  for (const s of Array.isArray(cfg && cfg.sources) ? cfg.sources : []) {
    if (!s || typeof s !== "object") continue;
    const type = String(s.type || "");
    if (type === "builtin") continue;
    if (!SOURCE_TYPES.includes(type)) throw new Error("不支持的市场源类型: " + type);
    let id = String(s.id || "").trim().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
    if (!id) id = "src-" + (next.sources.length + 1) + "-" + Date.now().toString(36);
    if (seen.has(id)) throw new Error("市场源 id 重复: " + id);
    const v = validateMarketSourceUrl(s.url);
    if (!v.ok) throw new Error("市场源 URL 非法（" + id + "）：" + v.error);
    next.sources.push({
      id,
      type,
      url: v.normalized,
      enabled: s.enabled === true, // 未显式启用则默认关闭
      trust: typeof s.trust === "string" ? s.trust.slice(0, 20) : v.kind === "local-dir" ? "local" : "community",
    });
    seen.add(id);
    if (next.sources.length >= MAX_SOURCES) break;
  }
  for (const r of Array.isArray(cfg && cfg.pluginRepos) ? cfg.pluginRepos : []) {
    if (typeof r === "string" && r.trim()) next.pluginRepos.push(r.trim());
  }
  for (const d of DEFAULT_PLUGIN_REPOS) {
    if (!next.pluginRepos.some((x) => x.toLowerCase() === d.toLowerCase())) next.pluginRepos.unshift(d);
  }
  const file = marketSourcesPath(dir);
  mkdirSync(dir, { recursive: true });
  const tmp = file + "." + process.pid + "." + Date.now().toString(36) + ".tmp";
  writeFileSync(
    tmp,
    JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), sources: next.sources, pluginRepos: [...new Set(next.pluginRepos)].slice(0, 30) }, null, 2) + "\n",
    "utf8",
  );
  renameSync(tmp, file);
  return readMarketSources(dir);
}

function ipv4IsPrivate(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(ipRaw) {
  let s = String(ipRaw || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const p = dotted[1].split(".").map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n > 255)) return null;
    const hi = ((p[0] << 8) | p[1]).toString(16);
    const lo = ((p[2] << 8) | p[3]).toString(16);
    s = s.slice(0, dotted.index) + hi + ":" + lo;
  }
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part) => (part ? part.split(":").filter((x) => x.length > 0) : []);
  const left = toGroups(halves[0]);
  const right = halves.length === 2 ? toGroups(halves[1]) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length > 7) return null;
  if (left.concat(right).some((g) => g.length > 4)) return null;
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

/**
 * 内网/回环/保留地址判定：
 * IPv4 10/8、172.16/12、192.168/16、169.254/16、127/8、0/8、100.64/10、192.0.0/24、192.0.2/24、198.18/15、198.51.100/24、203.0.113/24、>=224；
 * IPv6 ::、::1、fc00::/7、fe80::/10、::ffff:0:0/96（含十六进制映射如 ::ffff:7f00:1 → 递归判内嵌 IPv4）。
 */
export function isPrivateOrLoopbackIp(ipRaw) {
  const ip = String(ipRaw || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return ipv4IsPrivate(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  if (ip.includes(":")) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    if (g.every((x) => x === 0)) return true;
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return ipv4IsPrivate((g[6] >> 8) & 255, g[6] & 255, (g[7] >> 8) & 255, g[7] & 255);
    }
    return false;
  }
  return true;
}

/** 市场源 URL 校验：仅 https://（443、禁凭据、禁 localhost/内网 IP 字面量）或存在的本地目录；拒绝 http:// 与其它协议。 */
export function validateMarketSourceUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return { ok: false, error: "URL 不能为空" };
  if (/^http:\/\//i.test(s)) return { ok: false, error: "仅允许 https://（拒绝 http://）" };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https:\/\//i.test(s)) return { ok: false, error: "仅允许 https:// 与本地目录" };
  if (/^https:\/\//i.test(s)) {
    let u;
    try {
      u = new URL(s);
    } catch {
      return { ok: false, error: "URL 无法解析" };
    }
    if (u.protocol !== "https:") return { ok: false, error: "仅允许 https://" };
    if (u.port && u.port !== "443") return { ok: false, error: "仅允许 443 端口" };
    if (u.username || u.password) return { ok: false, error: "URL 不允许携带凭据" };
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
      return { ok: false, error: "拒绝本机/回环主机名: " + host };
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
      if (isPrivateOrLoopbackIp(host)) return { ok: false, error: "拒绝内网/回环 IP: " + host };
    }
    return { ok: true, kind: "https", normalized: u.href };
  }
  let p;
  try {
    p = resolve(s);
  } catch {
    return { ok: false, error: "路径无法解析" };
  }
  let st = null;
  try {
    st = statSync(p);
  } catch {}
  if (!st || !st.isDirectory()) return { ok: false, error: "本地目录不存在: " + s };
  return { ok: true, kind: "local-dir", normalized: p };
}
