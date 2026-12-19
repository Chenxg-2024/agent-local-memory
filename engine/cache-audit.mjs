// Cache 命中率审计：同一口径统计 OpenCode / Codex / WorkBuddy / Pi。
// 指标：overall（全部请求）、recent（最近 N 条）、steady（排除会话首轮冷启动与 >60s 间隔）。
// 目标：按上下文档位的动态告警线（见 length-standard.mjs CACHE_HIT_BASELINE）；冷启动、切模型、长间隔属于使用纪律，不是参数能修复的。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CACHE_HIT_BASELINE, bucketOf } from "./length-standard.mjs";

function walk(dir, out = [], filter = () => true) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out, filter);
    else if (filter(e.name)) out.push(p);
  }
  return out;
}

const pct = (n, d) => (d > 0 ? Number(((n / d) * 100).toFixed(2)) : null);
const sum = (arr, k) => arr.reduce((a, x) => a + x[k], 0);

function modelOfLine(line) {
  const m = line.match(/"model"\s*:\s*"([^"]+)"/);
  return m ? m[1] : "";
}

/** 计算命中率与诊断。recs: {session, ts, hit, denom, model}。 */
/** 稳态：排除每个会话首轮 + 相邻 >60s 的请求；minPrompt 用于只统计足够长的上下文。 */
function steadyOf(list, minPrompt = 0) {
  let hit = 0;
  let denom = 0;
  let n = 0;
  let coldStarts = 0;
  let longGaps = 0;
  let contextJumps = 0;
  let prev = null;
  for (const r of list) {
    const cold = !prev || r.session !== prev.session;
    const gap = prev ? (r.ts - prev.ts) / 1000 : 0;
    const jump = !cold && r.denom - prev.denom > 2000;
    if (cold) coldStarts++;
    else if (gap > 60) longGaps++;
    else if (jump) contextJumps++;
    else if (r.denom >= minPrompt) {
      hit += r.hit;
      denom += r.denom;
      n++;
    }
    prev = r;
  }
  return { hit, denom, n, coldStarts, longGaps, contextJumps, hitPct: pct(hit, denom), avgDenom: n ? Math.round(denom / n) : 0 };
}

function summarize(agent, recs, limit) {
  recs.sort((a, b) => a.ts - b.ts);
  const recent = recs.slice(-limit);
  const byModel = new Map();
  for (const r of recent) {
    const m = r.model || "(unknown)";
    const cur = byModel.get(m) || [];
    cur.push(r);
    byModel.set(m, cur);
  }
  const models = {};
  for (const [m, list] of byModel) {
    const s = steadyOf(list);
    const long = steadyOf(list, 12000);
    models[m] = {
      n: list.length,
      hit: pct(sum(list, "hit"), sum(list, "denom")),
      steady: s.hitPct,
      steadyN: s.n,
      long: long.hitPct,
      longN: long.n,
    };
  }

  const steady = steadyOf(recent);
  const long = steadyOf(recent, 12000);
  const last5 = recent.slice(-5);
  const last5Hit = pct(sum(last5, "hit"), sum(last5, "denom"));
  const overall = pct(sum(recent, "hit"), sum(recent, "denom"));
  // 短上下文（<16k token）受 provider 128-token 缓存块限制，理论上限低于大上下文档位；
  // 有足够长样本时以长上下文稳态为准，否则回退到全部稳态并标记 shortSample。
  const useLong = long.n >= 10;
  const judged = useLong ? long.hitPct : steady.hitPct;
  const judgedSet = useLong ? long : steady;
  const target = judgedSet.avgDenom > 0 ? CACHE_HIT_BASELINE[bucketOf(judgedSet.avgDenom)] : null;
  const pass = judged !== null && target !== null && judged >= target;

  const reasons = [];
  if (steady.coldStarts) reasons.push("会话首轮冷启动 " + steady.coldStarts + " 次（无法预热）");
  if (steady.longGaps) reasons.push(">60s 间隔 " + steady.longGaps + " 次（provider 缓存可能过期）");
  if (steady.contextJumps) reasons.push("单次新增 >2000 token 的大块内容 " + steady.contextJumps + " 次（读大文件/工具大输出，已从稳态排除）");
  const modelHit = (v) => (v.longN >= 10 ? v.long : v.steady !== null ? v.steady : v.hit);
  const mainEntry = Object.entries(models).sort((a, b) => b[1].n - a[1].n)[0];
  const mainModel = mainEntry ? mainEntry[0] : "";
  const mainHit = mainEntry ? modelHit(mainEntry[1]) : null;
  const weakModels = Object.entries(models).filter(([, v]) => {
    const h = modelHit(v);
    return h !== null && h < 90;
  });
  for (const [m, v] of weakModels) {
    reasons.push("模型 " + m + " 命中 " + modelHit(v) + "%（provider 缓存能力限制，参数无法修复）");
  }
  if (!reasons.length && !pass) reasons.push("注入内容或上下文变化过快；建议 cache profile（1000/1）");
  if (!useLong && steady.n > 0) reasons.push("长上下文样本不足（<10 次），按全部稳态判断；短上下文受 128-token 缓存块限制");

  let recommend;
  if (pass) {
    recommend = { profile: "cache", reason: "稳态已达标；保持不切模型、首轮后间隔 <60s" };
  } else if (weakModels.length && judged !== null && target !== null && judged < target) {
    recommend = { profile: "cache", reason: "低命中模型受 provider 限制；长会话改用缓存稳定的模型，参数侧保持 cache profile" };
  } else {
    recommend = { profile: "cache", reason: "未达标；应用 cache profile 并减少长间隔/切模型" };
  }

  return {
    ok: true,
    agent,
    requests: recs.length,
    recent: recent.length,
    overall,
    recent5: last5Hit,
    steadyState: steady.hitPct,
    steadyN: steady.n,
    longState: long.hitPct,
    longN: long.n,
    judged,
    basis: useLong ? "long12k" : "steady",
    target,
    pass,
    mainModel,
    mainHit,
    mainPass: mainHit !== null && target !== null && mainHit >= target,
    coldStarts: steady.coldStarts,
    longGaps: steady.longGaps,
    contextJumps: steady.contextJumps,
    models,
    reasons,
    recommend,
  };
}

// ---------- OpenCode / Loomy（同一套 message 结构，兼容新旧两种表） ----------
function openCodeRows(db, limit) {
  const sqls = [
    "select data, session_id, time_created from session_message where type='assistant' and data like '%\"cache\"%' order by time_created desc limit ?",
    "select data, session_id, time_created from message where data like '%\"cache\"%' order by time_created desc limit ?",
  ];
  let lastErr = null;
  for (const sql of sqls) {
    try {
      return db.prepare(sql).all(limit);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("未找到会话表");
}

function rowsToRecs(rows) {
  const recs = [];
  for (const row of rows) {
    let d;
    try {
      d = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (d && d.role && d.role !== "assistant") continue;
    const t = d && d.tokens;
    if (!t || typeof t.input !== "number" || !t.cache || typeof t.cache.read !== "number") continue;
    const denom = t.input + t.cache.read;
    if (denom <= 0) continue;
    recs.push({
      session: String(row.session_id || ""),
      ts: Number(row.time_created) || 0,
      hit: t.cache.read,
      denom,
      model:
        (d.model && (d.model.id || d.model.modelID)) ||
        (typeof d.modelID === "string" ? d.modelID : ""),
    });
  }
  return recs;
}

async function opencodeRecs(dbPath, limit) {
  const explicit = typeof dbPath === "string" && dbPath ? [dbPath] : [];
  const candidates = explicit.length ? explicit : opencodeDatabases();
  if (!candidates.length) {
    return { recs: [], error: "找不到 OpenCode DB（已尝试 ~/.local/share/opencode、~/.config/opencode、AppData/*/opencode）" };
  }
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return { recs: [], error: "当前 Node 不支持 node:sqlite（需要 Node 22+）" };
  }
  const tried = [];
  let lastError = "";
  for (const p of candidates) {
    tried.push(p);
    let rows;
    try {
      const db = new DatabaseSync(p, { readOnly: true });
      try {
        rows = openCodeRows(db, Math.max(1, limit * 3));
      } finally {
        try { db.close(); } catch {}
      }
    } catch (err) {
      lastError = String(err.message || err);
      continue;
    }
    const recs = rowsToRecs(rows);
    if (!recs.length) {
      lastError = "没有可用的 tokens.cache 记录";
      continue;
    }
    return { recs, db: p, tried };
  }
  return { recs: [], error: lastError || "没有可用的 tokens.cache 记录", tried };
}

async function auditOpenCode(dbPath, limit, since = 0) {
  const got = await opencodeRecs(dbPath, limit);
  if (!got.recs.length) {
    return { ok: false, agent: "opencode", error: got.error, tried: got.tried };
  }
  const scoped = since ? got.recs.filter((r) => r.ts >= since) : got.recs;
  if (!scoped.length) {
    return { ok: false, agent: "opencode", error: "没有可用的 tokens.cache 记录", tried: got.tried };
  }
  const r = summarize("opencode", scoped, limit);
  return Object.assign(r, { db: got.db, tried: got.tried, since: since || null });
}

/** OpenCode 的 DB 位置随版本/平台变化；只探测 OpenCode 自身目录，避免把 Loomy 库误标成 OpenCode。 */
function opencodeDatabases() {
  const out = [];
  const add = (p) => {
    if (p && existsSync(p) && !out.includes(p)) out.push(p);
  };
  add(join(homedir(), ".local", "share", "opencode", "opencode.db"));
  add(join(homedir(), ".config", "opencode", "opencode.db"));
  add(join(homedir(), ".opencode", "opencode.db"));
  if (process.platform === "win32") {
    add(join(homedir(), "AppData", "Roaming", "opencode", "opencode.db"));
    add(join(homedir(), "AppData", "Local", "opencode", "opencode.db"));
  } else {
    add(join(homedir(), ".local", "share", "opencode", "db.sqlite"));
  }
  return out;
}

// ---------- Codex ----------
function codexRecs(limit) {
  const files = walk(join(homedir(), ".codex", "sessions"), [], (n) => n.endsWith(".jsonl"));
  const recs = [];
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    let model = "";
    for (const line of text.split(/\r?\n/)) {
      if (!model && line.includes('"model"')) model = modelOfLine(line);
      if (!line.includes("token_usage_record")) continue;
      try {
        const o = JSON.parse(line);
        const u = o?.payload?.usage;
        if (!u || typeof u.input_tokens !== "number") continue;
        recs.push({
          session: f,
          ts: Date.parse(o.timestamp) || 0,
          hit: Number(u.cached_input_tokens) || 0,
          denom: u.input_tokens,
          model,
        });
      } catch {}
    }
  }
  return recs.slice(-limit);
}
function auditCodex(limit, since = 0) {
  const recs = codexRecs(limit);
  const scoped = since ? recs.filter((r) => r.ts >= since) : recs;
  if (!scoped.length) return { ok: false, agent: "codex", error: "没有找到 token_usage_record" };
  return Object.assign(summarize("codex", scoped, limit), { since: since || null });
}

// ---------- WorkBuddy ----------
function workbuddyRecs(limit) {
  const files = walk(join(homedir(), ".workbuddy", "projects"), [], (n) => n.endsWith(".jsonl"));
  const recs = [];
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes("rawUsage") && !line.includes("prompt_cache_hit_tokens")) continue;
      try {
        const o = JSON.parse(line);
        const u = o?.providerData?.rawUsage;
        if (!u) continue;
        const hit = Number(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens) || 0;
        const miss = Number(u.prompt_cache_miss_tokens);
        const input = Number(u.prompt_tokens) || 0;
        const denom = Number.isFinite(miss) ? hit + miss : input;
        if (!denom) continue;
        recs.push({
          session: f,
          ts: Date.parse(o.timestamp) || Number(o.timestamp) || 0,
          hit,
          denom,
          model: o?.providerData?.model || "",
        });
      } catch {}
    }
  }
  return recs.slice(-limit);
}
function auditWorkBuddy(limit, since = 0) {
  const recs = workbuddyRecs(limit);
  const scoped = since ? recs.filter((r) => r.ts >= since) : recs;
  if (!scoped.length) return { ok: false, agent: "workbuddy", error: "没有找到 providerData.rawUsage" };
  return Object.assign(summarize("workbuddy", scoped, limit), { since: since || null });
}

// ---------- Pi ----------
function piRecs(limit) {
  const files = walk(join(homedir(), ".pi", "agent", "sessions"), [], (n) => n.endsWith(".jsonl"));
  const recs = [];
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('"usage"')) continue;
      try {
        const o = JSON.parse(line);
        const u = o?.message?.usage;
        if (!u || typeof u.input !== "number") continue;
        const read = Number(u.cacheRead) || 0;
        const denom = u.input + read;
        if (!denom) continue;
        recs.push({
          session: f,
          ts: Date.parse(o.timestamp) || Number(o.message?.timestamp) || 0,
          hit: read,
          denom,
          model: o?.message?.model || "",
        });
      } catch {}
    }
  }
  return recs.slice(-limit);
}
function auditPi(limit, since = 0) {
  const recs = piRecs(limit);
  const scoped = since ? recs.filter((r) => r.ts >= since) : recs;
  if (!scoped.length) return { ok: false, agent: "pi", error: "没有找到 message.usage" };
  return Object.assign(summarize("pi", scoped, limit), { since: since || null });
}

// ---------- Loomy（基于 OpenCode 1.x，独立数据目录） ----------
function loomyDatabases() {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (p && existsSync(p) && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  if (process.platform === "win32") {
    const base = "C:\\Users\\Public\\Loomy";
    try {
      for (const e of readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        // 同一 hash 目录下可能存在两种布局：share\opencode 与 .local\share\opencode。
        add(join(base, e.name, "share", "opencode", "opencode.db"));
        add(join(base, e.name, ".local", "share", "opencode", "opencode.db"));
      }
    } catch {}
  } else {
    for (const p of [
      join(homedir(), ".local", "share", "loomy", "opencode", "opencode.db"),
      join(homedir(), ".local", "share", "loomy", "opencode.db"),
    ]) {
      add(p);
    }
  }
  return out;
}

async function loomyRecs(dbPath, limit) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return { recs: [], error: "当前 Node 不支持 node:sqlite（需要 Node 22+）" };
  }
  const dbs = dbPath ? [dbPath] : loomyDatabases();
  if (!dbs.length) {
    return {
      recs: [],
      error: "找不到 Loomy 数据库（C:\\Users\\Public\\Loomy\\*\\{share,.local\\share}\\opencode\\opencode.db）",
    };
  }
  const recs = [];
  const errors = [];
  for (const p of dbs) {
    try {
      const db = new DatabaseSync(p, { readOnly: true });
      let rows;
      try {
        rows = openCodeRows(db, Math.max(1, limit * 3));
      } finally {
        try { db.close(); } catch {}
      }
      for (const r of rowsToRecs(rows)) recs.push({ ...r, session: p + "|" + r.session });
    } catch (err) {
      errors.push(String(err.message || err));
    }
  }
  return { recs, db: dbs.join("; "), errors };
}

async function auditLoomy(limit, since = 0, dbPath = "") {
  const got = await loomyRecs(dbPath, limit);
  const scoped = since ? got.recs.filter((r) => r.ts >= since) : got.recs;
  if (!scoped.length) {
    return {
      ok: false,
      agent: "loomy",
      error: (got.errors && got.errors.length ? "读取失败: " + got.errors[0] : "") || got.error || "没有可用的 tokens.cache 记录",
      db: got.db,
    };
  }
  const r = summarize("loomy", scoped, limit);
  return Object.assign(r, { db: got.db, since: since || null });
}

function parseSince(value) {
  if (!value) return 0;
  const s = String(value).trim();
  const rel = s.match(/^(\d+)\s*([hd])$/i);
  if (rel) {
    const ms = Number(rel[1]) * (rel[2].toLowerCase() === "d" ? 86400000 : 3600000);
    return Date.now() - ms;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/** 导出逐条样本：供分档基准（tools/cache-length.mjs）按上下文长度统计。 */
export async function collectCacheRecs(agent, options = {}) {
  const name = String(agent || "").toLowerCase();
  const limit = Math.max(1, Math.min(20000, Number(options.limit) || 5000));
  const dbPath = options.db || "";
  if (name === "opencode") {
    const got = await opencodeRecs(dbPath, limit);
    return { ok: got.recs.length > 0, agent: name, recs: got.recs, db: got.db, error: got.error };
  }
  if (name === "loomy") {
    const got = await loomyRecs(dbPath, limit);
    return { ok: got.recs.length > 0, agent: name, recs: got.recs, db: got.db, error: got.error };
  }
  const fn = { codex: codexRecs, workbuddy: workbuddyRecs, pi: piRecs }[name];
  if (!fn) return { ok: false, agent: name, recs: [], error: "未知 agent" };
  const recs = fn(limit);
  return { ok: recs.length > 0, agent: name, recs, error: recs.length ? "" : "没有可用记录" };
}

export async function auditCache(options = {}) {
  const agent = String(options.agent || "all").toLowerCase();
  const limit = Math.max(1, Math.min(5000, Number(options.limit) || 300));
  const since = parseSince(options.since);
  const dbPath = options.db || "";
  if (agent !== "all") {
    if (agent === "opencode") return auditOpenCode(dbPath, limit, since);
    if (agent === "codex") return auditCodex(limit, since);
    if (agent === "workbuddy") return auditWorkBuddy(limit, since);
    if (agent === "pi") return auditPi(limit, since);
    if (agent === "loomy") return auditLoomy(limit, since, options.db || "");
    return { ok: false, error: "未知 agent：" + agent + "（可选 opencode/codex/workbuddy/pi/loomy/all）" };
  }
  const [opencode, codex, workbuddy, pi, loomy] = await Promise.all([
    auditOpenCode(dbPath, limit, since),
    Promise.resolve(auditCodex(limit, since)),
    Promise.resolve(auditWorkBuddy(limit, since)),
    Promise.resolve(auditPi(limit, since)),
    auditLoomy(limit, since),
  ]);
  const agents = { opencode, codex, workbuddy, pi, loomy };
  const reachable = Object.values(agents).filter((x) => x && x.ok);
  return {
    ok: reachable.length > 0,
    agent: "all",
    target: null,
    targets: Object.fromEntries(reachable.map((x) => [x.agent, x.target == null ? null : x.target])),
    since: since || null,
    pass: reachable.length > 0 && reachable.every((x) => x.pass),
    agents,
  };
}

// 仅供离线测试使用的内部函数（不是公开 API）
export const __test = { rowsToRecs, summarize };

if (process.argv[1] && process.argv[1].endsWith("cache-audit.mjs")) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : def;
  };
  const r = await auditCache({ agent: arg("--agent", "all"), limit: Number(arg("--limit", 300)), db: arg("--db", ""), since: arg("--since", "") });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? (r.pass === false ? 2 : 0) : 1);
}

