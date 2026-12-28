// Author: Ansel Chen
// 1.6.0 修复轮 F5：MCP 插件市场（pluginRepos 白名单配置 + 已安装摘要；下载/安装/回滚/卸载复用 mcp-plugins/github 接口）。
import { readMarketSources, writeMarketSources, DEFAULT_PLUGIN_REPOS } from "./market-sources.mjs";
import { readRegistry } from "./mcp-plugins.mjs";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function normalizeRepoList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw || "").trim();
    if (!REPO_RE.test(s)) throw new Error("仓库格式非法（需 owner/repo，不含协议/空格）：" + String(raw || ""));
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  if (out.length > 30) throw new Error("插件仓库最多 30 个");
  return out;
}

/** 插件市场视图：repo 列表（官方/第三方）+ 已安装插件摘要（读 dataDir/mcp-plugins/registry.json，不联网）。 */
export function listMarketPlugins(dataDir) {
  const cfg = readMarketSources(dataDir);
  let reg = { enabled: true, plugins: {} };
  try {
    reg = readRegistry(dataDir);
  } catch {}
  const installed = Object.values(reg.plugins || {}).map((p) => ({
    id: String(p.id || ""),
    name: String(p.name || p.id || ""),
    version: String(p.version || ""),
    status: String(p.status || ""),
    transport: String((p.manifest && p.manifest.transport) || ""),
  }));
  const repos = cfg.pluginRepos.map((repo) => {
    const official = DEFAULT_PLUGIN_REPOS.some((d) => d.toLowerCase() === repo.toLowerCase());
    const id = repo.split("/")[1] || repo;
    const hit = installed.find((p) => p.id === id || p.name.toLowerCase() === id.toLowerCase()) || null;
    return { repo, id, official, trust: official ? "official" : "third-party", installed: hit ? { id: hit.id, version: hit.version } : null };
  });
  return { ok: true, repos, installed, pluginRepos: cfg.pluginRepos, defaults: { pluginRepos: DEFAULT_PLUGIN_REPOS } };
}

/** 保存插件仓库白名单（confirm 由调用方校验）：严格校验 owner/repo；强制保留官方 repo。 */
export function setPluginRepos(dataDir, repos) {
  const clean = normalizeRepoList(repos);
  const cfg = readMarketSources(dataDir);
  const saved = writeMarketSources(dataDir, { sources: cfg.sources, pluginRepos: clean });
  return { ok: true, pluginRepos: saved.pluginRepos, ...listMarketPlugins(dataDir) };
}
