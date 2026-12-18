// 记忆导入器：从其他 agent 的原始记忆文件提取 → 分类 → 去重 → 写入本机共享库
// 设计原则：只在调用时运行（CLI/MCP 子命令），不进入插件热路径。
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { redactText } from "./redact.mjs";
import { checkMemoryWrite } from "./memory-gate.mjs";

const DAY = 86400000;

function hashText(s) {
  let h = 5381;
  const t = String(s || "");
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.codePointAt(i)) | 0;
  return (h >>> 0).toString(16);
}

function safeRead(p, limit = 2000000) {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size > limit) return "";
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

function walkFiles(dir, extSet, depth = 6, out = []) {
  if (depth < 0 || out.length > 5000) return out;
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (/node_modules|\.git$|cache|logs|binaries/.test(n)) continue;
      walkFiles(p, extSet, depth - 1, out);
    } else {
      const dot = n.lastIndexOf(".");
      const ext = dot >= 0 ? n.slice(dot + 1).toLowerCase() : "";
      if (extSet.has(ext)) out.push(p);
    }
  }
  return out;
}

/** 从 markdown 文本切出记忆块：按标题/加粗小标题/空行分段，长块再切分。 */
function splitMarkdownBlocks(text, { minLen = 12, maxBlocks = 500 } = {}) {
  const blocks = [];
  const lines = String(text || "").split(/\r?\n/);
  let buf = [];
  let heading = "";
  const pushBlock = (h, body) => {
    if (body.replace(/\s+/g, "").length < minLen) return;
    if (body.length <= 900) {
      blocks.push({ heading: h, body });
      return;
    }
    // 长块按行切到 ~600 字符
    let cur = [];
    let len = 0;
    const flushChunk = () => {
      if (!cur.length) return;
      const text2 = cur.join("\n").trim();
      if (text2.replace(/\s+/g, "").length >= minLen) blocks.push({ heading: h, body: text2 });
      cur = [];
      len = 0;
    };
    for (const line of body.split("\n")) {
      cur.push(line);
      len += line.length + 1;
      if (len >= 600) flushChunk();
    }
    flushChunk();
  };
  const flush = () => {
    const body = buf.join("\n").trim();
    buf = [];
    pushBlock(heading, body);
  };
  for (const line of lines) {
    const trimmed = line.trim();
    const h = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flush();
      heading = h[2].trim();
      continue;
    }
    const bold = trimmed.match(/^\*\*(.+)\*\*$/);
    if (bold) {
      flush();
      heading = bold[1].trim();
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    buf.push(line);
    if (blocks.length >= maxBlocks) break;
  }
  flush();
  return blocks.slice(0, maxBlocks);
}

// ── 源：Codex ──
function collectCodex(home) {
  const out = [];
  const base = join(home, ".codex");
  if (!existsSync(base)) return out;

  const rawMem = join(base, "memories", "raw_memories.md");
  if (existsSync(rawMem)) {
    const text = safeRead(rawMem);
    for (const b of splitMarkdownBlocks(text, { minLen: 10, maxBlocks: 400 })) {
      out.push({
        source: "codex",
        sourceId: "raw:" + hashText(b.body),
        title: b.heading || b.body.split("\n")[0].slice(0, 60),
        text: b.body,
        ts: 0,
      });
    }
  }

  const rollDir = join(base, "memories", "rollout_summaries");
  if (existsSync(rollDir)) {
    for (const f of walkFiles(rollDir, new Set(["md"]), 2)) {
      const text = safeRead(f);
      if (!text.trim()) continue;
      out.push({
        source: "codex",
        sourceId: "roll:" + basename(f),
        title: "rollout: " + basename(f).replace(/\.md$/, ""),
        text: text.slice(0, 4000),
        ts: 0,
      });
    }
  }

  const sessDir = join(base, "sessions");
  if (existsSync(sessDir)) {
    const files = walkFiles(sessDir, new Set(["jsonl"]), 6).slice(0, 200);
    for (const f of files) {
      const raw = safeRead(f, 4000000);
      if (!raw) continue;
      let ts = 0;
      const collected = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const t = obj && typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : 0;
        if (t > ts) ts = t;
        const role = obj && (obj.role || (obj.payload && obj.payload.role));
        const text =
          obj &&
          (obj.text ||
            (obj.payload && obj.payload.text) ||
            (obj.content && typeof obj.content === "string" ? obj.content : ""));
        if ((role === "user" || role === "assistant") && typeof text === "string" && text.trim().length > 20) {
          collected.push({ role, text: text.trim().slice(0, 2000) });
        }
      }
      if (!collected.length) continue;
      for (let i = 0; i < collected.length; i += 6) {
        const chunk = collected.slice(i, i + 6);
        const body = chunk.map((c) => c.role + ": " + c.text).join("\n");
        out.push({
          source: "codex",
          sourceId: "sess:" + basename(f) + ":" + i,
          title: "会话 " + basename(f).slice(0, 40) + " #" + (i / 6 + 1),
          text: body,
          ts,
          kindHint: "user",
        });
      }
    }
  }
  return out;
}

// ── 源：WorkBuddy ──
function collectWorkbuddy(home) {
  const out = [];
  const dir = join(home, ".workbuddy", "memory");
  if (!existsSync(dir)) return out;
  for (const f of walkFiles(dir, new Set(["md"]), 2).slice(0, 50)) {
    const text = safeRead(f);
    if (!text.trim()) continue;
    let ts = 0;
    const m = text.match(/Last updated:\s*([0-9T:+\-.Z]+)/);
    if (m) ts = Date.parse(m[1]) || 0;
    for (const b of splitMarkdownBlocks(text, { minLen: 10, maxBlocks: 200 })) {
      out.push({
        source: "workbuddy",
        sourceId: "wb:" + basename(f) + ":" + hashText(b.body),
        title: b.heading || b.body.split("\n")[0].slice(0, 60),
        text: b.body,
        ts,
      });
    }
  }
  return out;
}

// ── 源：OpenCode 旧库（opencode.db 的 kv 表，只读） ──
async function collectOpencode(home) {
  const out = [];
  const dbPath = join(home, ".local", "share", "opencode", "opencode.db");
  if (!existsSync(dbPath)) return out;
  let DatabaseSync = null;
  try {
    const mod = await import("node:sqlite");
    DatabaseSync = mod.DatabaseSync;
  } catch {
    return out;
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("select * from kv").all();
    for (const row of rows) {
      const raw = typeof row.value === "string" ? row.value : null;
      if (!raw) continue;
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }
      const candidates = Array.isArray(obj) ? obj : [obj];
      for (const rec of candidates) {
        if (!rec || typeof rec !== "object") continue;
        if (typeof rec.id !== "string" || !rec.id.startsWith("mem:")) continue;
        if (typeof rec.text !== "string" || rec.text.trim().length < 10) continue;
        out.push({
          source: "opencode",
          sourceId: rec.id,
          title: typeof rec.title === "string" ? rec.title : "",
          text: rec.text,
          ts: typeof rec.ts === "number" ? rec.ts : 0,
          kindHint: rec.kind,
          scopeHint: rec.scope,
          projectDirHint: typeof rec.projectDir === "string" ? rec.projectDir : "",
        });
      }
    }
    db.close();
  } catch {
    // 读不到就跳过（宿主占用/权限）
  }
  return out;
}

// ── 源：Pi（未安装时为空；有则按通用 md 提取） ──
function collectPi(home) {
  const out = [];
  for (const rel of [".pi", ".pi-agent"]) {
    const dir = join(home, rel);
    if (!existsSync(dir)) continue;
    for (const f of walkFiles(dir, new Set(["md"]), 3).slice(0, 200)) {
      const text = safeRead(f);
      if (!text.trim()) continue;
      out.push({
        source: "pi",
        sourceId: "pi:" + basename(f),
        title: basename(f).replace(/\.md$/, ""),
        text: text.slice(0, 4000),
        ts: 0,
      });
    }
  }
  return out;
}

// ---- Source: Hermes + Hindsight (HTTP API, opt-in) ----
// Reads bank memories page by page. No SDK dependency; works from any host that can reach the API.
async function collectHindsight({ url, bank = "", pageSize = 500, maxItems = 50000 } = {}) {
  const out = [];
  if (!url) return out;
  const base = String(url).replace(/\/+$/, "");
  let bankId = bank;
  if (!bankId) {
    const banks = await listHindsightBanks({ url: base });
    if (banks.length === 1) {
      bankId = banks[0].id;
    } else {
      const err = new Error(
        banks.length
          ? "Hindsight 有 " + banks.length + " 个 bank，请用 --bank 指定（" + banks.map((b) => b.id).join(", ") + "）"
          : "Hindsight 没有可用 bank",
      );
      err.code = "HINDSIGHT_BANK";
      err.candidates = banks;
      throw err;
    }
  }
  let offset = 0;
  let total = Infinity;
  for (let page = 0; page < 400; page++) {
    let res;
    try {
      const qs = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
      res = await fetch(base + "/v1/default/banks/" + encodeURIComponent(bankId) + "/memories/list?" + qs.toString(), {
        method: "GET",
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      break;
    }
    if (!res.ok) break;
    let data;
    try {
      data = await res.json();
    } catch {
      break;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    if (typeof data.total === "number") total = data.total;
    for (const it of items) {
      if (!it || typeof it.text !== "string" || !it.text.trim()) continue;
      const ts = Date.parse(it.date || it.mentioned_at || it.created_at || "");
      out.push({
        source: "hindsight",
        sourceId: it.id || "hs:" + hashText(it.text),
        title: it.text.split("\n")[0].slice(0, 60),
        text: it.text,
        ts: Number.isFinite(ts) ? ts : 0,
        kindHint: it.fact_type === "observation" ? "note" : undefined,
      });
      if (out.length >= maxItems) break;
    }
    offset += items.length;
    if (!items.length || out.length >= maxItems) break;
    if (total !== Infinity && offset >= total) break;
  }
  return out;
}

// ---- Hindsight bank discovery ----
// The bank is host-specific (hermes_memory is only one example). Never assume it:
// list banks, then let the caller confirm or pass --bank explicitly.
export async function listHindsightBanks({ url, limit = 100 } = {}) {
  if (!url) return [];
  const base = String(url).replace(/\/+$/, "");
  const res = await fetch(base + "/v1/default/banks?limit=" + encodeURIComponent(String(limit)), {
    method: "GET",
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error("Hindsight 返回 HTTP " + res.status);
  const data = await res.json();
  const arr = Array.isArray(data.banks) ? data.banks : [];
  return arr.map((b) => ({
    id: String(b.bank_id || b.name || ""),
    name: String(b.name || b.bank_id || ""),
    facts: Number(b.fact_count) || 0,
    lastWrite: String(b.last_write_at || ""),
  })).filter((b) => b.id);
}

/** Unique exact or prefix match; returns null when not unique. */
export function matchBank(banks, wanted) {
  if (!wanted) return null;
  const idOf = (b) => String(b && (b.id || b.bank_id) || "");
  const exact = banks.find((b) => idOf(b) === wanted);
  if (exact) return exact;
  const pref = banks.filter((b) => idOf(b).startsWith(wanted));
  return pref.length === 1 ? pref[0] : null;
}

/**
 * Discover the Hindsight URL/bank from a Hermes installation on this machine.
 * Works for copy-in deployments: pass --hermes-home, or let common paths be probed.
 */
export function detectHindsightConfig({ hermesHome = "", home = homedir() } = {}) {
  const roots = [];
  if (hermesHome) roots.push(hermesHome);
  roots.push(join(home, ".hermes"), "/opt/data", "/data/hermes-agent/hermes-data");
  const seen = new Set();
  for (const root of roots) {
    if (!root || seen.has(root)) continue;
    seen.add(root);
    for (const rel of ["hindsight/config.json", "plugins/hindsight/config.json"]) {
      const p = join(root, rel);
      if (!existsSync(p)) continue;
      try {
        const obj = JSON.parse(readFileSync(p, "utf8"));
        const url = typeof obj.api_url === "string" ? obj.api_url : typeof obj.url === "string" ? obj.url : "";
        const bank = typeof obj.bank_id === "string" ? obj.bank_id : typeof obj.bankId === "string" ? obj.bankId : "";
        if (url) return { url, bank, source: p };
      } catch {
        // keep probing
      }
    }
    const yml = join(root, "config.yaml");
    if (existsSync(yml)) {
      try {
        const lines = readFileSync(yml, "utf8").split(/\r?\n/);
        let inBlock = false;
        let url = "";
        let bank = "";
        for (const line of lines) {
          if (/^\s*hindsight:\s*$/.test(line)) {
            inBlock = true;
            continue;
          }
          if (inBlock) {
            if (/^\S/.test(line)) break;
            const mu = line.match(/^\s+url:\s*(\S+)/);
            if (mu) url = mu[1].replace(/["']/g, "");
            const mb = line.match(/^\s+bank_id:\s*(\S+)/);
            if (mb) bank = mb[1].replace(/["']/g, "");
          }
        }
        if (url) return { url, bank, source: yml };
      } catch {
        // keep probing
      }
    }
  }
  return null;
}

export const IMPORT_SOURCES = ["codex", "workbuddy", "opencode", "pi", "hindsight"];

/** 收集指定源的原始记忆（不做过滤）。 */
export async function collectMemories({
  sources = ["codex", "workbuddy", "opencode", "pi"],
  home = homedir(),
  hindsightUrl = "",
  hindsightBank = "",
} = {}) {
  const want = sources.includes("all") ? IMPORT_SOURCES.filter((s) => s !== "hindsight") : sources;
  const out = [];
  for (const s of want) {
    try {
      if (s === "codex") out.push(...collectCodex(home));
      else if (s === "workbuddy") out.push(...collectWorkbuddy(home));
      else if (s === "opencode") out.push(...(await collectOpencode(home)));
      else if (s === "pi") out.push(...collectPi(home));
      else if (s === "hindsight") {
        out.push(...(await collectHindsight({ url: hindsightUrl, bank: hindsightBank })));
      }
    } catch (err) {
      if (err && err.code === "HINDSIGHT_BANK") throw err;
      // 单源失败不影响其他源
    }
  }
  return out;
}

// ── 分类器（确定性，零 LLM） ──
const FACT_RE = /口径|约定|以后都|一律|统一用|禁止|必须|规范|默认用|不要用|只用/;
const GLOBAL_RE = /跨项目|所有项目|全局|通用|偏好|环境|工具链|账号|口径|一律|统一用/;
const TAG_RULES = [
  ["部署", /部署|发布|CI|上线|回滚/i],
  ["数据库", /数据库|SQL|表结构|迁移|索引/i],
  ["前端", /前端|React|Vue|CSS|页面|样式/i],
  ["后端", /后端|接口|服务|API|网关/i],
  ["记忆", /记忆|memory|召回|向量|嵌入/i],
  ["权限", /权限|认证|登录|角色/i],
  ["构建", /构建|编译|打包|依赖|npm|pip/i],
];

export function classify(rec) {
  const text = String((rec.title || "") + " " + (rec.text || ""));
  const kind =
    rec.kindHint === "user" || rec.kindHint === "tool" || rec.kindHint === "fact"
      ? rec.kindHint
      : FACT_RE.test(text)
        ? "fact"
        : "note";
  const scope = rec.scopeHint === "global" || GLOBAL_RE.test(text) ? "global" : "project";
  const tags = [];
  for (const rule of TAG_RULES) {
    if (rule[1].test(text)) tags.push(rule[0]);
  }
  if (rec.source) tags.push("from:" + rec.source);
  return { kind, scope, tags };
}

/** 时间过滤：ts 缺失的记录按"命中"处理（无法判定，宁导勿丢）。 */
export function inRange(rec, { from = 0, to = 0 } = {}) {
  if (!from && !to) return true;
  const ts = typeof rec.ts === "number" ? rec.ts : 0;
  if (!ts) return true;
  if (from && ts < from) return false;
  if (to && ts > to) return false;
  return true;
}

export function rangeOf({ mode, from, to, now = Date.now() }) {
  if (mode === "30d") return { from: now - 30 * DAY, to: 0 };
  if (mode === "90d") return { from: now - 90 * DAY, to: 0 };
  const f = from ? Date.parse(from + "T00:00:00") : 0;
  const t = to ? Date.parse(to + "T23:59:59") : 0;
  return { from: Number.isFinite(f) ? f : 0, to: Number.isFinite(t) ? t : 0 };
}

/** 导入主流程：过滤 → 分类 → 去重写入。返回统计。 */
export async function importMemories(mem, rawRecords, { from = 0, to = 0, scope = "all", dryRun = false, autoExpand = true } = {}) {
  const stats = {
    total: rawRecords.length,
    kept: 0,
    skippedRange: 0,
    skippedScope: 0,
    written: 0,
    duplicates: 0,
    bySource: {},
    byKind: {},
    byScope: {},
    samples: [],
    caps: null,
    skippedGate: 0,
    p0p1Downgraded: 0,
  };
  const range = { from, to };
  let redactMode = "balanced";
  try {
    const cur = await mem.config();
    if (cur && cur.params && cur.params.redact) redactMode = cur.params.redact;
  } catch {
    // keep default
  }

  // 大库导入前自动扩容窗口：否则 2000 条上限会在导入过程中静默淘汰旧条目。
  if (!dryRun && autoExpand && typeof mem.config === "function") {
    const counts = { "project:frag": 0, "project:fact": 0, "global:frag": 0, "global:fact": 0 };
    for (const rec of rawRecords) {
      if (!inRange(rec, range)) continue;
      const cls = classify(rec);
      if (scope === "global" && cls.scope !== "global") continue;
      if (scope === "project" && cls.scope !== "project") continue;
      counts[cls.scope + ":" + (cls.kind === "fact" ? "fact" : "frag")]++;
    }
    const needHot = Math.max(counts["project:frag"], counts["global:frag"]);
    const needFact = Math.max(counts["project:fact"], counts["global:fact"]);
    try {
      const cur = await mem.config();
      const hotWindow = Math.min(10000, Math.max(Number(cur.params.hotWindow) || 0, needHot + 64));
      const factMax = Math.min(10000, Math.max(Number(cur.params.factMax) || 0, needFact + 64));
      if (hotWindow > cur.params.hotWindow || factMax > cur.params.factMax) {
        await mem.config({ apply: { hotWindow, factMax } });
        stats.caps = { hotWindow, factMax, expanded: true };
      }
    } catch {
      // 扩容失败不阻塞导入（仍按当前窗口写入）
    }
  }
  for (const rec of rawRecords) {
    if (!inRange(rec, range)) {
      stats.skippedRange++;
      continue;
    }
    const cls = classify(rec);
    if (scope === "global" && cls.scope !== "global") {
      stats.skippedScope++;
      continue;
    }
    if (scope === "project" && cls.scope !== "project") {
      stats.skippedScope++;
      continue;
    }
    // 已在库中（按原 id 判重，dry-run 也算）：避免重复导入已迁移的 OpenCode 数据
    if (rec.source === "opencode" && typeof mem.hasId === "function") {
      if (await mem.hasId(rec.sourceId)) {
        stats.duplicates++;
        continue;
      }
    }
    stats.kept++;
    stats.bySource[rec.source] = (stats.bySource[rec.source] || 0) + 1;
    stats.byKind[cls.kind] = (stats.byKind[cls.kind] || 0) + 1;
    stats.byScope[cls.scope] = (stats.byScope[cls.scope] || 0) + 1;
    if (stats.samples.length < 10) {
      stats.samples.push({
        source: rec.source,
        kind: cls.kind,
        scope: cls.scope,
        title: redactText(rec.title || rec.text.slice(0, 40), redactMode).text,
      });
    }
    if (dryRun) continue;
    try {
      const safe = redactText(rec.text, redactMode);
      const safeTitle = redactText(rec.title || "", redactMode).text;
      const gate = checkMemoryWrite({
        text: safe.text,
        kind: cls.kind,
        tags: cls.tags,
        q1: true,
        q2: true,
        q3: true,
      });
      if (!gate.ok) {
        stats.skippedGate++;
        continue;
      }
      // 导入不直写 P0/P1：旧铁律/规律降为 P4，标 imported；需用户后续确认。
      const rawPriority = Number(rec.priority);
      const priority =
        Number.isFinite(rawPriority) && rawPriority >= 2 && rawPriority <= 4 ? rawPriority : undefined;
      if (Number.isFinite(rawPriority) && rawPriority <= 1) stats.p0p1Downgraded++;
      const r = await mem.add({
        text: safe.text,
        title: safeTitle,
        kind: cls.kind,
        scope: cls.scope,
        tags: cls.tags,
        priority,
        ts: rec.ts || undefined,
        reuseId: rec.source === "opencode" ? rec.sourceId : undefined,
        dedupeKey: "import:" + rec.source + ":" + hashText(safe.text),
      });
      if (r.skipped) stats.duplicates++;
      else stats.written++;
    } catch {
      stats.duplicates++;
    }
  }
  return stats;
}