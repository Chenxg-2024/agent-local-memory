// 1.5.6 C3：Skill 召回（确定性关键词打分、P0 索引、会话 gate、MCP/CLI 查询辅助）。
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, rmSync, statSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { listSkills, getSkill, skillPaths } from "./skill-registry.mjs";
import { redactText } from "./redact.mjs";

const GENERIC = new Set([
  "记忆", "任务", "治理", "项目", "流程", "规则", "使用", "必须", "需要", "工作",
  "帮助", "问题", "系统", "用户", "技能", "skill", "p0", "p1", "p2", "agent",
  "这个", "那个", "怎么", "如何", "我们", "你们", "可以", "一下", "什么", "哪些",
]);
const INDEX_MAX_LINES = 10;
const INDEX_MAX_CHARS = 600;
const CARD_SUMMARY_CHARS = 120;
const CARD_MAX = 2;

function bigrams(text) {
  const s = String(text || "");
  const out = [];
  if (s.length <= 2) return s ? [s] : [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

/** 去噪归一化：剔除 skills 清单、记忆块、系统提醒、P0 注入标记。 */
export function normalize(text) {
  return String(text || "")
    .replace(/<available_skills>[\s\S]*?<\/available_skills>/gi, " ")
    .replace(/<memory[^>]*>[\s\S]*?<\/memory>/gi, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/\[agent-memory-[^\]]*\]/gi, " ")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** 切词：英文/数字按词（≥2），中文按连续段二元组。 */
export function tokensOf(text) {
  const s = normalize(text);
  const out = [];
  const re = /[\p{Unified_Ideograph}]+|[a-z0-9][a-z0-9_-]*/gu;
  for (const m of s.matchAll(re)) {
    const t = m[0];
    if (/^[a-z0-9]/.test(t)) {
      if (t.length >= 2) out.push(t);
    } else if (t.length <= 2) {
      out.push(t);
    } else {
      for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
    }
  }
  return [...new Set(out)];
}

function generic(token) {
  return GENERIC.has(String(token || "").toLowerCase());
}

/** 打分：trigger 完整 +3/子串 +2；name +2；description 交集 +1/词（≤3）；泛化词 -1 不单独触发。 */
export function scoreSkill(prompt, skill, { strict = true } = {}) {
  const pNorm = normalize(prompt);
  if (!pNorm) return { score: 0, signals: [] };
  const pCompact = pNorm.replace(/\s+/g, "");
  const pTokens = new Set(tokensOf(prompt));
  const used = new Set();
  let score = 0;
  let triggerSignal = false;
  let exactSignal = false;
  for (const raw of skill.triggers || []) {
    const tr = normalize(raw);
    if (!tr) continue;
    const ascii = /^[a-z0-9_-]+$/.test(tr);
    let hit = 0;
    if (pTokens.has(tr) || (!ascii && tr.length >= 2 && pNorm.includes(tr))) hit = 3;
    else if (/\p{Unified_Ideograph}/u.test(tr)) {
      const tb = bigrams(tr);
      let n = 0;
      for (const b of tb) if (pTokens.has(b) || pNorm.includes(b)) n++;
      if (tb.length && n >= 2 && n / tb.length >= 0.6) hit = 3;
      else if (tr.length >= 2 && n >= 1 && pNorm.includes(tr.slice(0, 2))) hit = 2;
    }
    if (!hit) continue;
    if (generic(tr)) {
      score -= 1;
      continue;
    }
    // 用户只输入完整触发词（如“GLM 五问三查”“五问三查”）时，触发词本身即第二信号；
    // 仅对长度≥4的完整短语生效，避免“部署”这类单词/泛化词单独注入（保留原防误触语义）。
    if (tr.length >= 4 && (pNorm === tr || pCompact === tr.replace(/\s+/g, "")) && !bigrams(tr).some((b) => generic(b))) exactSignal = true;
    for (const b of tokensOf(tr)) used.add(b);
    score += hit;
    triggerSignal = true;
  }
  const signals = new Set();
  if (triggerSignal) signals.add("trigger");
  if (exactSignal) signals.add("exact");
  const name = normalize(skill.name);
  if (name && (pTokens.has(name) || (name.length >= 2 && pNorm.includes(name)))) {
    score += 2;
    signals.add("name");
    for (const b of tokensOf(name)) used.add(b);
  }
  const descTokens = new Set(tokensOf(skill.description || ""));
  let dHits = 0;
  for (const t of pTokens) {
    if (dHits >= 3) break;
    if (t.length < 2 || generic(t) || used.has(t)) continue;
    if (descTokens.has(t)) {
      dHits++;
      used.add(t);
    }
  }
  if (dHits) {
    score += dHits;
    signals.add("desc");
  }
  if (strict && (score < 3 || signals.size < 2)) return { score: 0, signals: [...signals] };
  return { score, signals: [...signals] };
}

function insideDir(root, file) {
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const r = norm(root);
  const f = norm(file);
  return f === r || f.startsWith(r + sep);
}

function walkSkillDir(dir, base = dir, acc = [], depth = 0) {
  if (depth > 6) return acc;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (e.name === "__pycache__" || e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walkSkillDir(p, base, acc, depth + 1);
    else if (e.isFile()) {
      let bytes = 0;
      try {
        bytes = statSync(p).size;
      } catch {}
      acc.push({ rel: p.slice(base.length + 1).replace(/\\/g, "/"), bytes });
    }
  }
  return acc;
}

/**
 * 1.6.0-fixed-r4：查询传导——返回技能库内目录、附件清单、可直接执行的脚本绝对路径与调用提示。
 * 宿主拿到即可调用（正文用 memory_skill_read / skill_get；脚本按 scripts 绝对路径执行）。
 */
export function skillAttachments(dataDir, item) {
  const empty = { skillDir: "", files: [], scripts: [], references: [], callHint: "" };
  if (!item || item.status !== "active" || item.enabled === false) return empty;
  const root = skillPaths(dataDir).root;
  const bodyFile = join(root, String(item.bodyPath || ""));
  if (!insideDir(root, bodyFile)) return empty;
  const skillDir = dirname(bodyFile);
  if (resolve(skillDir) === resolve(root)) return empty;
  const files = walkSkillDir(skillDir).filter((f) => f.rel !== "SKILL.md" && f.rel !== ".skill-meta.json");
  const scripts = files
    .filter((f) => /^scripts\//.test(f.rel) || /\.(py|js|mjs|cjs|ps1|sh|cmd|bat)$/i.test(f.rel))
    .map((f) => join(skillDir, ...f.rel.split("/")));
  const references = files.filter((f) => /^references\//.test(f.rel)).map((f) => f.rel);
  // builtin 的脚本随包放在 <包根>/skills/<name>/scripts 等，库内目录只有 SKILL.md；一并传导包内脚本绝对路径。
  if (item.source === "builtin") {
    try {
      const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills");
      const pkgDir = join(pkgRoot, String(item.name));
      if (insideDir(pkgRoot, pkgDir) && existsSync(pkgDir)) {
        const pkgFiles = walkSkillDir(pkgDir).filter((f) => f.rel !== "SKILL.md");
        for (const f of pkgFiles) {
          const abs = join(pkgDir, ...f.rel.split("/"));
          if (!scripts.includes(abs) && (/^scripts\//.test(f.rel) || /\.(py|js|mjs|cjs|ps1|sh|cmd|bat)$/i.test(f.rel))) scripts.push(abs);
          if (/^references\//.test(f.rel) && !files.some((x) => x.rel === f.rel)) files.push({ rel: f.rel, bytes: f.bytes });
        }
      }
    } catch {}
  }
  const scriptsRel = scripts.map((p) => {
    const d = dirname(p);
    return d === resolve(skillDir) || insideDir(skillDir, p) ? p.slice(resolve(skillDir).length + 1).replace(/\\/g, "/") : p;
  });
  const dirAbs = resolve(skillDir);
  const callHint =
    "库内目录：" +
    dirAbs +
    "；脚本：" +
    (scripts.length ? scripts.join("、") + "（用 python/node 等执行；相对路径以脚本所在目录为当前目录）" : "无") +
    "；正文/使用说明：memory_skill_read(name=\"" + item.name + "\") 或 skill_get(name=\"" + item.name + "\")";
  return { skillDir: dirAbs, files, scripts, scriptsRel, references, callHint };
}

/** 候选范围：全局级 + 当前项目级；默认不召回 P2。关闭（enabled=false）的 skill 不参与查询/召回。 */
export function recallSkills(dataDir, prompt, { projectId, limit = CARD_MAX, includeP2 = false } = {}) {
  const scored = [];
  for (const skill of listSkills(dataDir)) {
    if (skill.status !== "active") continue;
    if (skill.enabled === false) continue;
    if (!includeP2 && skill.level === 2) continue;
    if (skill.level !== 0 && skill.level !== 1 && !includeP2) continue;
    if (skill.scope === "project" && (!projectId || skill.projectId !== projectId)) continue;
    // 1.6.0-fixed-r4：取消自动注入后，recall 只用于主动查询；放宽为 score≥3 即命中（不再要求两类信号），保证单个触发词或自然语言查询也能返回。
    const r = scoreSkill(prompt, skill, { strict: false });
    if (r.score >= 3) scored.push({ skill, score: r.score, signals: r.signals, ...skillAttachments(dataDir, skill) });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.skill.level - b.skill.level ||
      String(a.skill.name).localeCompare(String(b.skill.name)),
  );
  return scored.slice(0, Math.max(1, Math.min(20, Number(limit) || CARD_MAX)));
}

function gateFile(dataDir) {
  return join(skillPaths(dataDir).root, ".recall-gate.json");
}

function readGate(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(gateFile(dataDir), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function writeGate(dataDir, gate) {
  try {
    mkdirSync(skillPaths(dataDir).root, { recursive: true });
    const keys = Object.keys(gate);
    if (keys.length > 60) {
      for (const k of keys.slice(0, keys.length - 60)) delete gate[k];
    }
    const file = gateFile(dataDir);
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(gate) + "\n", "utf8");
    rmSync(file, { force: true });
    renameSync(tmp, file);
  } catch {}
}

/** 会话 gate：同一 session 同一 skill 最多注入 3 次。 */
export function recallWithGate(dataDir, prompt, { sessionID = "", projectId, limit = CARD_MAX } = {}) {
  const cap = Math.max(1, Math.min(20, Number(limit) || CARD_MAX));
  const hits = recallSkills(dataDir, prompt, { projectId, limit: Math.max(6, cap) });
  const key = String(sessionID || "").slice(0, 80);
  if (!key || !hits.length) return hits.slice(0, cap);
  const gate = readGate(dataDir);
  const seen = gate[key] && typeof gate[key] === "object" ? gate[key] : {};
  const out = [];
  for (const h of hits) {
    const id = String(h.skill.id);
    if ((Number(seen[id]) || 0) >= 3) continue;
    seen[id] = (Number(seen[id]) || 0) + 1;
    out.push(h);
    if (out.length >= cap) break;
  }
  gate[key] = seen;
  writeGate(dataDir, gate);
  return out;
}

export function renderSkillCard(hit) {
  const s = hit.skill;
  const summary = String(s.whenToUse || s.description || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CARD_SUMMARY_CHARS);
  const triggers = (s.triggers || []).slice(0, 4).join("、");
  const lines = [
    `[skill] ${s.name} (P${s.level}) — ${summary}`,
    `触发：${triggers}`,
    `按需读取：memory_skill_read(name="${s.name}")（MCP）；CLI：memory skill show ${s.name}`,
  ];
  if (hit.callHint) {
    lines.push(hit.skillDir ? `库内目录：${hit.skillDir}` : "");
    if (hit.scripts && hit.scripts.length) lines.push(`脚本：${hit.scripts.join("、")}`);
    lines.push(`调用：${hit.callHint}`);
  }
  return lines.filter(Boolean).join("\n");
}

function registrySignature(dataDir) {
  try {
    const reg = JSON.parse(readFileSync(skillPaths(dataDir).registry, "utf8"));
    const parts = (reg.items || [])
      .filter((s) => s.status === "active" && Number(s.level) === 0 && s.scope === "global")
      .map((s) => `${s.id}:${s.updatedAt || ""}:${s.bodySha || ""}:${hash12(s.description || "")}:${hash12(s.whenToUse || "")}:${s.enabled === false ? "0" : "1"}`)
      .sort();
    return createHash("sha256").update("v4|" + parts.join("|")).digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

/** P0 常驻索引（≤10 行 / ≤600 字符，按行截断不切半行）；关闭（enabled=false）的 P0 不进索引。 */
export function buildSkillIndex(dataDir) {
  const items = listSkills(dataDir).filter((s) => s.level === 0 && s.status === "active" && s.scope === "global" && s.enabled !== false);
  const lines = items.slice(0, INDEX_MAX_LINES).map((s) => {
    const hint = String(s.whenToUse || s.description || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 30);
    return `- [P0] ${s.name}${hint ? " — " + hint : ""}`;
  });
  if (!lines.length) return "";
  return clipLines("[agent-memory-skill-index]\n" + lines.join("\n"), INDEX_MAX_CHARS);
}

/** 索引快照：registry 签名不变则文本字节不变（保护前缀缓存）。 */
export function skillIndexSnapshot(dataDir) {
  const sig = registrySignature(dataDir);
  const file = join(skillPaths(dataDir).root, ".index-snapshot.json");
  try {
    const prev = JSON.parse(readFileSync(file, "utf8"));
    if (prev && prev.sig === sig && typeof prev.text === "string") return prev.text;
  } catch {}
  const text = buildSkillIndex(dataDir);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sig, text }) + "\n", "utf8");
  } catch {}
  return text;
}

function clipLines(text, max) {
  const out = [];
  let len = 0;
  for (const line of String(text || "").split(/\r?\n/)) {
    const add = line.length + (out.length ? 1 : 0);
    if (len + add > max) break;
    out.push(line);
    len += add;
  }
  return out.join("\n");
}

function clip(text, n) {
  return String(text || "").slice(0, Math.max(0, n));
}

/** 主动查询：元数据（不返回全文），最多 20 条，每条 ≤120 字；非空查询零命中返回 []。 */
export function skillSearch(dataDir, query, { level, scope, projectId, limit = 20 } = {}) {
  let lvNum;
  if (level !== undefined && level !== null && level !== "") {
    const n = Number(level);
    lvNum = Number.isFinite(n) ? n : { p0: 0, p1: 1, p2: 2 }[String(level).toLowerCase()];
    if (lvNum === undefined) return [];
  }
  const items = listSkills(dataDir).filter((s) => {
    if (s.status !== "active") return false;
    if (s.enabled === false) return false;
    if (lvNum !== undefined && s.level !== lvNum) return false;
    if (scope === "global") return s.scope === "global";
    if (scope === "project") return s.scope === "project" && !!projectId && s.projectId === projectId;
    return s.scope === "global" || (s.scope === "project" && !!projectId && s.projectId === projectId);
  });
  const meta = (s, score) => {
    const att = skillAttachments(dataDir, s);
    return {
      id: s.id,
      name: s.name,
      level: s.level,
      scope: s.scope,
      projectId: s.projectId || "",
      enabled: s.enabled !== false,
      callMode: skillCallMode(s),
      description: clip(s.description || "", 120),
      whenToUse: clip(s.whenToUse || "", 120),
      skillDir: att.skillDir,
      files: att.files,
      scripts: att.scripts,
      callHint: att.callHint,
      score,
    };
  };
  const max = Math.max(1, Math.min(20, Number(limit) || 20));
  const rawQuery = String(query || "").trim();
  if (!rawQuery) return items.slice(0, max).map((s) => meta(s, 0));
  const q = normalize(query);
  if (!q) return [];
  const ranked = items
    .map((s) => ({ s, score: scoreSkill(query, s, { strict: false }).score }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.s.level - b.s.level || String(a.s.name).localeCompare(String(b.s.name)));
  if (!ranked.length) return [];
  return ranked.slice(0, max).map((x) => meta(x.s, x.score));
}

/** 正文读取：≤200 行；超出返回 path + 截断提示。 */
export function skillGet(dataDir, name, { projectId, maxLines = 200 } = {}) {
  const item = getSkill(dataDir, name, { projectId });
  if (!item) return null;
  if (item.status !== "active") {
    return { ok: false, error: "skill 未批准（仅 active 可取正文）", name: item.name, status: item.status };
  }
  if (item.enabled === false) {
    return {
      ok: false,
      disabled: true,
      error: "skill 已关闭（ALM 内查询不可用；开启后再取）",
      name: item.name,
      status: item.status,
      enabled: false,
    };
  }
  const lines = String(item.text || "").split(/\r?\n/);
  const truncated = lines.length > maxLines;
  const att = skillAttachments(dataDir, item);
  return {
    ok: true,
    name: item.name,
    level: item.level,
    scope: item.scope,
    projectId: item.projectId || "",
    enabled: true,
    callMode: skillCallMode(item),
    bodyPath: item.bodyPath,
    totalLines: lines.length,
    truncated,
    text: truncated ? lines.slice(0, maxLines).join("\n") : item.text,
    skillDir: att.skillDir,
    files: att.files,
    scripts: att.scripts,
    references: att.references,
    callHint: att.callHint,
  };
}

function hash12(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 12);
}

/** 召回/查询审计（logs/skill.jsonl；query 脱敏 + session 哈希；>10MB 轮转一份）。 */
export function auditSkillEvent(dataDir, event = {}) {
  try {
    const safe = { ...event };
    if (safe.session) safe.session = hash12(safe.session);
    if (typeof safe.query === "string") {
      const raw = safe.query;
      const red = redactText(raw);
      safe.query = red.text.slice(0, 80);
      safe.queryHash = hash12(raw);
      safe.queryLen = raw.length;
      if (red.hits.length) safe.redactions = red.hits;
    }
    const dir = join(dataDir, "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "skill.jsonl");
    try {
      if (statSync(file).size > 10 * 1024 * 1024) {
        rmSync(file + ".1", { force: true });
        renameSync(file, file + ".1");
      }
    } catch {}
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...safe }) + "\n", "utf8");
  } catch {}
}

/** 生成人读索引：skills/_index/INDEX.md（全局）+ 项目 INDEX（含项目级）。 */
export function writeSkillIndexFiles(dataDir, { projectId } = {}) {
  const root = skillPaths(dataDir).root;
  const all = listSkills(dataDir);
  const lineOf = (s) => {
    const where = s.scope === "project" ? `project:${s.projectId}` : "global";
    const hint = clip(String(s.whenToUse || s.description || "").replace(/\s+/g, " "), 80);
    return `- [P${s.level}] ${s.name} (${where})${hint ? " — " + hint : ""}`;
  };
  const globalLines = all.filter((s) => s.scope === "global").map(lineOf);
  const globalFile = join(root, "_index", "INDEX.md");
  mkdirSync(dirname(globalFile), { recursive: true });
  writeFileSync(
    globalFile,
    ["# Skill 库索引（全局级）", "", ...(globalLines.length ? globalLines : ["（空）"]), ""].join("\n"),
    "utf8",
  );
  const out = [globalFile];
  if (projectId) {
    const projectLines = all.filter((s) => s.scope === "project" && s.projectId === projectId).map(lineOf);
    const projectFile = join(root, "_index", "projects", projectId, "INDEX.md");
    mkdirSync(dirname(projectFile), { recursive: true });
    writeFileSync(
      projectFile,
      ["# Skill 库索引（项目 " + projectId + "）", "", ...(projectLines.length ? projectLines : ["（空）"]), ""].join("\n"),
      "utf8",
    );
    out.push(projectFile);
  }
  return { ok: true, files: out };
}

const callableCache = new Map();

/** 1.6.0 F3：本地可调用自检——recall（按自身触发词/描述可被召回）+ get（active 可取正文）；60s 缓存，仅作 UI 徽章/验收自检。 */
export function skillLocalCallable(dataDir, item, { projectId } = {}) {
  if (!item || typeof item !== "object" || item.status !== "active" || item.enabled === false) return { recall: false, get: false, ok: false };
  const cacheKey = [dataDir, item.id, item.updatedAt || "", item.bodySha || "", item.level, item.scope, item.projectId || "", projectId || "", item.enabled === false ? "0" : "1"].join("|");
  const cached = callableCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  let get = false;
  let recall = false;
  try {
    const got = skillGet(dataDir, item.name, { projectId: item.scope === "project" ? item.projectId || projectId : undefined });
    get = !!(got && got.ok === true && got.name === item.name);
  } catch {}
  try {
    // P2-5：probe 不含技能名（避免恒真）；要求命中且至少两个非 name 信号（如 trigger+desc / trigger+exact）。
    const probe = [item.whenToUse || "", item.description || "", ...(Array.isArray(item.triggers) ? item.triggers : [])]
      .filter((x) => typeof x === "string" && x.trim())
      .join(" ");
    const hits = recallSkills(dataDir, probe, {
      projectId: item.scope === "project" ? item.projectId || projectId : projectId || undefined,
      limit: 20,
      includeP2: true,
    });
    const hit = hits.find((h) => h.skill && (h.skill.id === item.id || h.skill.name === item.name));
    const nonName = hit && Array.isArray(hit.signals) ? hit.signals.filter((x) => x !== "name") : [];
    recall = !!hit && nonName.length >= 2;
  } catch {}
  const value = { recall, get, ok: recall && get };
  if (callableCache.size > 500) {
    for (const k of [...callableCache.keys()].slice(0, 100)) callableCache.delete(k);
  }
  callableCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

/** 1.6.0 F3：卡片短摘要（≤120 字，优先 whenToUse）。 */
export function skillCardSummary(item) {
  return String((item && (item.whenToUse || item.description)) || "").replace(/\s+/g, " ").trim().slice(0, CARD_SUMMARY_CHARS);
}

/** 1.6.0 F3：调用模式——P0 全局 active 且开启=常驻索引（每轮注入）；P1/P2 或关闭=按需/不可查。 */
export function skillCallMode(item) {
  if (item && Number(item.level) === 0 && item.status === "active" && item.enabled !== false && (item.scope || "global") === "global") return "resident";
  return "on-demand";
}
