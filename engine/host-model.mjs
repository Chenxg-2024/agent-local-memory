// 1.5.5 宿主与模型检测：读取各宿主配置里的当前模型，读不到就明确 unknown，不猜、不读密钥。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOST_IDS = Object.freeze(["opencode", "codex", "claude", "pi", "workbuddy", "hermes", "loomy"]);
export const HOST_LABELS = Object.freeze({
  opencode: "OpenCode",
  codex: "Codex",
  claude: "Claude Code",
  pi: "Pi",
  workbuddy: "WorkBuddy",
  hermes: "Hermes",
  loomy: "Loomy",
  unspecified: "未指定",
});

function readText(path) {
  try {
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
function readJson(path) {
  const text = readText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text.replace(new RegExp("^" + String.fromCharCode(0xfeff)), ""));
  } catch {
    return null;
  }
}
function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

/** 只解析 TOML 顶层 key="value"；忽略 [profiles.*] 等 section，避免误读。 */
export function parseTomlTopLevel(text) {
  const out = {};
  let section = "";
  for (const line of String(text || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const sec = s.match(/^\[([^\]]+)\]/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    if (section) continue;
    const kv = s.match(/^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
}

let ocCatalogCache = { at: 0, data: null };
function readOpencodeCatalog(home) {
  const file = join(home, ".cache", "opencode", "models.json");
  if (!existsSync(file)) return null;
  const now = Date.now();
  if (ocCatalogCache.data && now - ocCatalogCache.at < 60000) return ocCatalogCache.data;
  const j = readJson(file);
  ocCatalogCache = { at: now, data: j };
  return j;
}

function parseOpencode(home, projectDir = "") {
  const confFile = join(home, ".config", "opencode", "opencode.json");
  const dbFile = join(home, ".local", "share", "opencode", "opencode.db");
  const conf = readJson(confFile) || {};
  let model = "";
  let provider = "";
  let source = "unknown";
  const known = new Set(["opencode", "opencode-go", "commandcode", "alibaba-cn"]);
  if (conf.providers && typeof conf.providers === "object") {
    for (const k of Object.keys(conf.providers)) known.add(k);
  }
  if (existsSync(dbFile)) {
    try {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const dirKey = String(projectDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
        let row = null;
        if (dirKey) {
          row = db.prepare("SELECT model FROM session_v2 WHERE directory = ? ORDER BY rowid DESC LIMIT 1").get(dirKey);
        }
        if (!row) row = db.prepare("SELECT model FROM session_v2 ORDER BY rowid DESC LIMIT 1").get();
        if (row && row.model) {
          const j = JSON.parse(String(row.model));
          model = str(j.id);
          provider = str(j.providerID);
          if (model) source = "session";
          if (provider) known.add(provider);
        }
      } finally {
        db.close();
      }
    } catch {
      /* 数据库被占用/结构不同则回退配置 */
    }
  }
  if (!model) {
    const j = readJson(confFile);
    if (j) {
      model = str(j.model);
      provider = str(j.provider);
      if (model) source = "config";
    }
  }

  const out = [];
  const seen = new Set();
  const push = (pid, mid, name) => {
    const p = str(pid);
    const m = str(mid);
    if (!p || !m) return;
    const key = p + "|" + m;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: p + "/" + m, provider: p, model: m, name: str(name) || m });
  };
  if (model && provider) push(provider, model, "当前模型");

  for (const pid of known) {
    const p = conf.providers && conf.providers[pid] ? conf.providers[pid] : null;
    const pm = p && p.models && typeof p.models === "object" ? p.models : null;
    if (pm) {
      for (const [mid, m] of Object.entries(pm)) push(pid, mid, m && m.name);
    }
  }
  const catalog = readOpencodeCatalog(home);
  if (catalog && typeof catalog === "object") {
    for (const pid of known) {
      const p = catalog[pid];
      const pm = p && p.models && typeof p.models === "object" ? p.models : null;
      if (!pm) continue;
      for (const [mid, m] of Object.entries(pm)) {
        const label = mid + " " + ((m && m.name) || "");
        if (!/deepseek|glm|hy4|hunyuan/i.test(label)) continue;
        push(pid, mid, m && m.name);
      }
    }
  }

  const detected = existsSync(confFile) || existsSync(dbFile);
  return {
    detected,
    file: existsSync(dbFile) ? dbFile : confFile,
    model,
    provider,
    source: model ? source : detected ? "unknown" : "absent",
    models: out.slice(0, 120),
  };
}

function listJsonl(dir, out = [], depth = 0) {
  if (depth > 4 || !existsSync(dir)) return out;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) listJsonl(p, out, depth + 1);
      else if (e.name.endsWith(".jsonl")) out.push(p);
    }
  } catch {
    /* ignore */
  }
  return out;
}

function parseCodex(home) {
  const file = join(home, ".codex", "config.toml");
  const text = readText(file);
  if (text === null) return { detected: false, file, model: "", provider: "", source: "absent" };
  const top = parseTomlTopLevel(text);
  const model = str(top.model);
  const provider = str(top.model_provider);
  return { detected: true, file, model, provider, source: model ? "config" : "unknown" };
}

function parseClaude(home) {
  const file = join(home, ".claude", "settings.json");
  const j = readJson(file);
  if (!j) return { detected: false, file, model: "", provider: "", source: "absent" };
  const model = str(j.model);
  return { detected: true, file, model, provider: "", source: model ? "config" : "unknown" };
}

function parsePi(home) {
  const dir = join(home, ".pi", "agent");
  const file = join(dir, "models-store.json");
  const sessions = join(dir, "sessions");
  const available = [];
  const store = readJson(file);
  if (store && typeof store === "object") {
    for (const p of Object.values(store)) {
      if (p && Array.isArray(p.models)) {
        for (const m of p.models.slice(0, 50)) {
          if (m && m.id) available.push({ id: String(m.id), name: String(m.name || m.id) });
        }
      }
    }
  }
  let model = "";
  let provider = "";
  let source = "unknown";
  let usedFile = file;
  const files = listJsonl(sessions)
    .map((p) => {
      let mt = 0;
      try {
        mt = statSync(p).mtimeMs;
      } catch {
        /* ignore */
      }
      return { p, mt };
    })
    .sort((a, b) => b.mt - a.mt)
    .slice(0, 3);
  for (const f of files) {
    try {
      const text = readFileSync(f.p, "utf8");
      for (const line of text.split(/\r?\n/).slice(0, 40)) {
        if (!line.includes('"model')) continue;
        try {
          const j = JSON.parse(line);
          const mid = j.modelId || (j.model && (j.model.id || j.model.modelId)) || (typeof j.model === "string" ? j.model : "");
          if (mid) {
            model = String(mid);
            provider = String(j.provider || (j.model && j.model.provider) || "");
            source = "session";
            usedFile = f.p;
            break;
          }
        } catch {
          /* 单行损坏忽略 */
        }
      }
    } catch {
      /* ignore */
    }
    if (model) break;
  }
  const detected = existsSync(file) || existsSync(sessions);
  return {
    detected,
    file: usedFile,
    model,
    provider,
    source: model ? source : detected ? "unknown" : "absent",
    models: available.slice(0, 50),
  };
}

function parseWorkbuddy(home) {
  const dirs = [
    join(home, "WorkBuddyData", ".workbuddy"),
    join(home, "AppData", "Roaming", "WorkBuddy"),
    join(home, "AppData", "Roaming", ".workbuddy"),
    join(home, ".workbuddy"),
    join("D:\\WorkBuddyData", ".workbuddy"),
  ];
  const dir = dirs.find((d) => existsSync(join(d, "settings.json")) || existsSync(join(d, "models.json")));
  if (!dir) return { detected: false, file: dirs[0], model: "", provider: "", source: "absent", models: [] };
  const settingsFile = join(dir, "settings.json");
  const s = readJson(settingsFile) || {};
  const sel = s.modelSelection && typeof s.modelSelection === "object" ? s.modelSelection : {};
  const model = str(s.defaultModel) || str(s.model) || str(sel.modelId) || str(sel.id) || str(s.lastModel);
  const provider = str(s.provider) || str(sel.providerId);
  const list = readJson(join(dir, "models.json"));
  const models = Array.isArray(list)
    ? list
        .slice(0, 50)
        .map((x) => ({ id: String((x && x.id) || ""), name: String((x && (x.name || x.id)) || "") }))
        .filter((x) => x.id)
    : [];
  return { detected: true, file: settingsFile, model, provider, source: model ? "config" : "unknown", models };
}

function parseHermes(home) {
  const candidates = [
    join(home, ".hermes", "config.json"),
    join(home, ".hermes", "settings.json"),
    join(home, ".hermes", "config.toml"),
  ];
  const file = candidates.find((p) => existsSync(p)) || candidates[0];
  const text = readText(file);
  if (text === null) {
    const dir = join(home, ".hermes");
    if (existsSync(dir)) return { detected: true, file, model: "", provider: "", source: "unknown" };
    return { detected: false, file, model: "", provider: "", source: "absent" };
  }
  let model = "";
  let provider = "";
  if (file.endsWith(".toml")) {
    const top = parseTomlTopLevel(text);
    model = str(top.model);
    provider = str(top.model_provider);
  } else {
    const j = readJson(file);
    if (j) {
      model = str(j.model) || str(j.defaultModel);
      provider = str(j.provider);
    }
  }
  return { detected: true, file, model, provider, source: model ? "config" : "unknown" };
}

function parseLoomy(home) {
  const file = join(home, ".loomy", "config.json");
  const j = readJson(file);
  if (!j) return { detected: false, file, model: "", provider: "", source: "absent" };
  const defaults = j.defaults && typeof j.defaults === "object" ? j.defaults : {};
  const last = defaults.lastChatModelSelection && typeof defaults.lastChatModelSelection === "object" ? defaults.lastChatModelSelection : {};
  const sel = defaults.modelSelection && typeof defaults.modelSelection === "object" ? defaults.modelSelection : {};
  const model = str(last.modelId) || str(sel.modelId);
  const provider = str(last.providerId) || str(sel.providerId);
  return { detected: true, file, model, provider, source: model ? "config" : "unknown" };
}

const PARSERS = {
  opencode: parseOpencode,
  codex: parseCodex,
  claude: parseClaude,
  pi: parsePi,
  workbuddy: parseWorkbuddy,
  hermes: parseHermes,
  loomy: parseLoomy,
};

/** 检测所有宿主；只读模型字段，不读 auth/token/密钥文件。 */
export function detectHosts(home = homedir(), projectDir = "") {
  return HOST_IDS.map((id) => {
    const r = PARSERS[id](home, projectDir);
    return {
      id,
      label: HOST_LABELS[id] || id,
      detected: r.detected === true,
      model: r.model || "",
      provider: r.provider || "",
      source: r.source || "absent",
      configPath: r.file,
      models: Array.isArray(r.models) ? r.models : [],
    };
  });
}

/** 显式选择优先；auto 选第一个检测到且读到模型的宿主；读不到就 unset，不编造。 */
export function resolveReviewer(config = {}, hosts = detectHosts()) {
  const wanted = str(config.host) || "auto";
  const manualModel = str(config.model);
  const manualProvider = str(config.reviewerProvider);
  let picked = null;
  if (wanted !== "auto") {
    picked = hosts.find((h) => h.id === wanted) || null;
  } else {
    picked = hosts.find((h) => h.detected && h.model) || null;
  }
  if (!picked) {
    return {
      host: wanted === "auto" ? "unspecified" : wanted,
      label: wanted === "auto" ? HOST_LABELS.unspecified : HOST_LABELS[wanted] || wanted,
      model: manualModel,
      provider: manualProvider,
      source: manualModel ? "manual" : "unset",
      configPath: "",
      models: [],
    };
  }
  const model = manualModel || picked.model;
  return {
    host: picked.id,
    label: picked.label,
    model,
    provider: manualProvider || picked.provider,
    source: manualModel ? "manual" : picked.model ? picked.source : "unset",
    configPath: picked.configPath,
    models: Array.isArray(picked.models) ? picked.models : [],
  };
}
