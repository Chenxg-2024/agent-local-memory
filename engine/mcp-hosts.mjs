// 1.5.9：MCP 插件宿主配置适配（OpenCode / Codex / WorkBuddy / Pi / Loomy / Hermes）。
// 只改自己的 key/块；写入前备份，temp+rename；禁用时值被用户改过则报 conflict。
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, copyFileSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { upsertJsonProperty, removeJsonProperty, getJsonProperty, parseJsonc } from "./jsonc.mjs";

export const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];

function nowTag() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + Date.now().toString(36) + ".tmp";
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}
function backup(file) {
  if (!existsSync(file)) return "";
  const to = file + ".bak-alm-" + nowTag();
  copyFileSync(file, to);
  return to;
}
function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
function parse(file) {
  const text = read(file);
  if (!text.trim()) return {};
  return parseJsonc(text);
}
function jsonHost(file, objectKey) {
  return {
    kind: "json",
    file,
    objectKey,
    get(id) {
      try {
        return getJsonProperty(read(file), objectKey, id);
      } catch {
        return null;
      }
    },
    set(id, value) {
      const old = read(file);
      const text = old.trim() ? old : "{\n}\n";
      return upsertJsonProperty(text, objectKey, id, value);
    },
    remove(id) {
      return removeJsonProperty(read(file), objectKey, id);
    },
  };
}

function findLoomyRoots() {
  const roots = [];
  const pub = "C:\\Users\\Public\\Loomy";
  try {
    for (const name of readdirSync(pub)) {
      const p = join(pub, name, "opencode", "opencode.json");
      if (existsSync(p)) roots.push(p);
    }
  } catch {}
  return roots;
}

export function hostSpec(home, agent) {
  const h = String(home || "");
  if (agent === "opencode") return jsonHost(join(h, ".config", "opencode", "opencode.json"), "mcp");
  if (agent === "codex") return { kind: "toml", file: join(h, ".codex", "config.toml") };
  if (agent === "workbuddy") {
    return {
      ...jsonHost(join(h, ".workbuddy", "settings.json"), "mcpServers"),
      pluginFile: join(h, ".workbuddy", "plugins", "mcp", "PLUGIN_ID", ".codebuddy-plugin", "plugin.json"),
    };
  }
  if (agent === "pi") return jsonHost(join(h, ".pi", "agent", "mcp.json"), "mcpServers");
  if (agent === "loomy") {
    const candidates = findLoomyRoots();
    if (!candidates.length) return { kind: "json", file: "", objectKey: "mcp", candidates, get: () => null, set: () => "", remove: () => "" };
    const spec = jsonHost(candidates[0], "mcp");
    return { ...spec, candidates };
  }
  if (agent === "hermes") return { kind: "command" };
  return null;
}

export function hostStatus(home, agent, id) {
  const spec = hostSpec(home, agent);
  if (!spec) return { agent, supported: false, error: "unknown host" };
  if (agent === "hermes") return { agent, supported: true, configPath: "hermes mcp", installed: null, transport: "stdio", note: "manual/command" };
  if (!spec.file) return { agent, supported: true, configPath: "", installed: false, transport: "stdio", error: "未找到配置目录" };
  if (spec.kind === "toml") {
    const text = read(spec.file);
    const marker = "# ── alm-mcp:" + id + " begin ──";
    const plain = new RegExp("^\\s*\\[mcp_servers\\." + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\]\\s*$", "m");
    return { agent, supported: true, configPath: spec.file, installed: text.includes(marker) || plain.test(text), transport: "stdio" };
  }
  let value = null;
  try {
    value = spec.get(id);
  } catch (err) {
    return { agent, supported: true, configPath: spec.file, installed: false, error: String((err && err.message) || err) };
  }
  return { agent, supported: true, configPath: spec.file, installed: !!value, transport: value && value.type === "remote" ? "remote" : "stdio" };
}

function stdioEntry(plugin, home) {
  const src = resolve(String(plugin.sourceDir || ""));
  const m = plugin.manifest || {};
  const cmd = String((m.stdio && m.stdio.command) || "node");
  const args = (m.stdio && Array.isArray(m.stdio.args) ? m.stdio.args : ["scripts/glm-mcp.mjs"]).map((a) => resolve(src, String(a)));
  return { command: cmd, args };
}

export function hostEntry(plugin, agent) {
  const m = plugin.manifest || {};
  const remote = m.transport === "remote" && m.url;
  if (remote && (agent === "opencode" || agent === "loomy")) return { type: "remote", url: String(m.url), enabled: true };
  const s = stdioEntry(plugin, "");
  if (agent === "opencode" || agent === "loomy") return { type: "local", command: [s.command, ...s.args], enabled: true };
  return { command: s.command, args: s.args };
}

function tomlBlock(plugin, agent) {
  const id = plugin.id;
  const e = hostEntry(plugin, agent);
  const args = (e.args || []).map((a) => JSON.stringify(String(a))).join(", ");
  return [
    "# ── alm-mcp:" + id + " begin ──",
    "[mcp_servers." + id + "]",
    'command = ' + JSON.stringify(e.command || "node"),
    "args = [" + args + "]",
    "# ── alm-mcp:" + id + " end ──",
  ].join("\n");
}

export function enableHost(home, agent, plugin) {
  const spec = hostSpec(home, agent);
  if (!spec) return { ok: false, agent, error: "unknown host" };
  if (agent === "hermes") {
    const s = stdioEntry(plugin, home);
    const r = spawnSync("hermes", ["mcp", "add", plugin.id, "--command", s.command, "--args", s.args.join(" ")], { encoding: "utf8", timeout: 15000, windowsHide: true });
    if (r.error || r.status !== 0) {
      return {
        ok: false,
        agent,
        status: "manual-required",
        error: String((r.error && r.error.message) || r.stderr || "hermes failed").slice(0, 300),
        command: "hermes mcp add " + plugin.id + " --command " + s.command + " --args " + s.args.join(" "),
      };
    }
    return { ok: true, agent, status: "enabled", transport: "stdio", configPath: "hermes mcp" };
  }
  if (!spec.file) return { ok: false, agent, error: "未找到配置目录" };
  try {
    const bak = backup(spec.file);
    const beforeM = mtimeOf(spec.file);
    if (spec.kind === "toml") {
      const text = read(spec.file);
      const plain = new RegExp("^\\s*\\[mcp_servers\\." + plugin.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\]\\s*$", "m");
      const marker = "# ── alm-mcp:" + plugin.id + " begin ──";
      if (plain.test(text) && !text.includes(marker)) {
        return { ok: false, agent, conflict: true, configPath: spec.file, backup: bak, error: "已存在无标记同名 MCP 表，请手动处理" };
      }
      const re = new RegExp("# ── alm-mcp:" + plugin.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " begin ──[\\s\\S]*?# ── alm-mcp:" + plugin.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " end ──", "m");
      const block = tomlBlock(plugin, agent);
      const next = re.test(text) ? text.replace(re, block) : (text.replace(/\s+$/, "") + "\n\n" + block + "\n");
      if (mtimeOf(spec.file) !== beforeM) return { ok: false, agent, conflict: true, configPath: spec.file, backup: bak, error: "宿主配置在写入前被修改，已中止" };
      atomicWrite(spec.file, next);
      return { ok: true, agent, transport: "stdio", configPath: spec.file, backup: bak };
    }
    const value = hostEntry(plugin, agent);
    const old = read(spec.file);
    const original = spec.get(plugin.id);
    const text = spec.set(plugin.id, value);
    if (mtimeOf(spec.file) !== beforeM) return { ok: false, agent, conflict: true, configPath: spec.file, backup: bak, error: "宿主配置在写入前被修改，已中止" };
    atomicWrite(spec.file, text);
    if (spec.pluginFile && agent === "workbuddy") {
      const file = spec.pluginFile.replace("PLUGIN_ID", plugin.id);
      const manifest = {
        name: plugin.id,
        version: plugin.version,
        mcpServers: { [plugin.id]: { command: value.command, args: value.args } },
      };
      atomicWrite(file, JSON.stringify(manifest, null, 2) + "\n");
    }
    return { ok: true, agent, transport: value.type === "remote" ? "remote" : "stdio", configPath: spec.file, backup: bak, written: value, original };
  } catch (err) {
    return { ok: false, agent, error: String((err && err.message) || err) };
  }
}

export function disableHost(home, agent, plugin, written, original) {
  const spec = hostSpec(home, agent);
  if (!spec) return { ok: false, agent, error: "unknown host" };
  if (agent === "hermes") return { ok: true, agent, status: "manual", configPath: "hermes mcp" };
  if (!spec.file) return { ok: false, agent, error: "未找到配置目录" };
  try {
    const bak = backup(spec.file);
    if (spec.kind === "toml") {
      const text = read(spec.file);
      const re = new RegExp("\\n?# ── alm-mcp:" + plugin.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " begin ──[\\s\\S]*?# ── alm-mcp:" + plugin.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " end ──\\n?", "m");
      const next = text.replace(re, "\n");
      atomicWrite(spec.file, next);
      return { ok: true, agent, removed: true, configPath: spec.file, backup: bak };
    }
    const cur = spec.get(plugin.id);
    if (!cur) return { ok: true, agent, removed: false, configPath: spec.file };
    if (written && JSON.stringify(cur) !== JSON.stringify(written)) {
      return { ok: false, agent, conflict: true, configPath: spec.file, backup: bak, current: cur };
    }
    if (!written && original && typeof original === "object") {
      atomicWrite(spec.file, spec.set(plugin.id, original));
      return { ok: true, agent, restored: true, configPath: spec.file, backup: bak };
    }
    atomicWrite(spec.file, spec.remove(plugin.id));
    return { ok: true, agent, removed: true, configPath: spec.file, backup: bak };
  } catch (err) {
    return { ok: false, agent, error: String((err && err.message) || err) };
  }
}
