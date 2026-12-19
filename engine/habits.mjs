// 重复动作识别 + 规则蒸馏（只生成草稿，不自动安装）。
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveDataDir } from "./paths.mjs";
import { uniqueBullets } from "./text-dedupe.mjs";
import { distillIntakeEligible } from "./memory-consumption-policy.mjs";
import { p0LowValueReason } from "./priority-policy.mjs";

/** 完整语义判定（联合终稿 v3.1，用户 2026-12-20 追加）：无完整句/规则谓词/语义长度的蒸馏残留不得进入候选与列表。 */
export function hasCompleteSemantics(text, title = "") {
  const t = String(text == null ? "" : text).trim();
  if (!t) return false;
  if (p0LowValueReason(t, title)) return false;
  if (pollutionReason(t)) return false;
  if (/RAW_JSON|memoryBlock|conversation-checkpoint|system-reminder|available_skills|<!--|-->/i.test(t)) return false;
  const han = (t.match(/\p{Script=Han}/gu) || []).length;
  const hasSentencePunct = /[。！？.!?；;]/.test(t);
  const hasRuleVerb = /(必须|禁止|不得|不要|应当|应该|需要|要求|默认|统一|使用|采用|调用|返回|保存|删除|写入|验证|支持|避免|确保|保证|只允许|仅|优先|先|再|归档|隔离)/.test(t);
  if (han >= 4 && (hasSentencePunct || hasRuleVerb)) return true;
  const words = t.split(/\s+/).filter(Boolean).length;
  return words >= 4 && /[.!?]/.test(t);
}

/** 自动清理垃圾记录与垃圾蒸馏候选：低价值/无完整语义的蒸馏残留直接删除；垃圾 pending 候选否决并移出（不占条数）。 */
export async function purgeLowValueGarbage(mem) {
  ensureLoaded(mem);
  const removedHits = [];
  for (const [k, v] of mem.store.map) {
    if (!k.startsWith("mem:") || !v || typeof v !== "object" || typeof v.text !== "string") continue;
    const tags = Array.isArray(v.tags) ? v.tags.map((t) => String(t).toLowerCase()) : [];
    const low = p0LowValueReason(v.text, v.title);
    const distilled = tags.includes("distilled");
    if (low || (distilled && !pollutionReason(v.text) && !hasCompleteSemantics(v.text, v.title))) removedHits.push({ id: k, reason: low || "蒸馏产物无完整语义" });
  }
  let removedIds = [];
  if (removedHits.length && typeof mem.forgetMany === "function") {
    try {
      const r = await mem.forgetMany(removedHits.map((x) => x.id), { allowForeignGarbage: true });
      removedIds = Array.isArray(r.ids) ? r.ids : [];
    } catch {}
  }
  const removedSet = new Set(removedIds);
  const removedRecords = removedHits.filter((x) => removedSet.has(x.id));
  const rejectedIds = [];
  const pending = await mem.store.get("meta:p0:pending");
  if (Array.isArray(pending) && pending.length) {
    const keep = [];
    for (const p of pending) {
      if (!p || typeof p !== "object") continue;
      const txt = String(p.text || p.excerpt || "");
      const ttl = String(p.title || "");
      if (p0LowValueReason(txt, ttl) || !hasCompleteSemantics(txt, ttl)) rejectedIds.push(String(p.id || ""));
      else keep.push(p);
    }
    if (rejectedIds.length) {
      await mem.store.transaction((tx) => {
        tx.set("meta:p0:pending", keep);
        const prev = tx.get("meta:p0:rejected");
        const arr = Array.isArray(prev) ? prev : [];
        tx.set("meta:p0:rejected", [...new Set([...arr, ...rejectedIds.filter(Boolean)])].slice(-200));
      });
    }
  }
  return { removedRecords, removedCount: removedIds.length, rejectedPending: rejectedIds.filter(Boolean) };
}

const ACTION_RE = /(必须|禁止|统一|总是|默认|只用|不要|规范|约定|流程|口径|规则)/;

function norm(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[0-9a-f]{8,}/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

const NOISE_RE = /^(<conversation-checkpoint>|instructions from:|<system-reminder>|<available_skills>|user requested that )/i;

/**
 * 测试/合成数据隔离：只标记，不删除。命中候选不进入 P0 确认，也不允许被直接确认。
 * 真实业务文本不应命中这些测试夹具/随机串；命中类别用于 UI 只读审计。
 */
export function pollutionReason(text) {
  const t = String(text || "");
  if (/这是随机数据|只回复\s*OK|<file name="(?:big|tier-)|tier-\d+k/i.test(t)) return "随机/文件体积测试数据";
  if (/prompt\. batch index measure|history entry context buffer model metric/i.test(t)) return "合成噪声文本";
  if (/ZEBRA-\d{3,}|HOOK 验证码是|MCP 冒烟|PITEST|cache-probe|agent-local-memory-1\.\d+\.\d+|local-memory\s+v?1\.\d+\.\d+/i.test(t)) return "测试探针/旧版本";
  return "";
}


/** 读取前先加载库；否则新进程里 store.map 为空，统计永远是 0。 */
function ensureLoaded(mem) {
  try {
    if (mem && mem.store && typeof mem.store.refresh === "function") mem.store.refresh(true);
  } catch {
    // 读失败按空库处理，由调用方决定是否报错
  }
}

function entriesOf(mem) {
  const out = [];
  for (const [k, v] of mem.store.map) {
    if (!k.startsWith("mem:") || !v || typeof v !== "object" || typeof v.text !== "string") continue;
    // 隔离：只读当前项目域 + 全局域，别的项目不参与蒸馏/习惯统计
    if (v.scope !== "global" && v.projectID !== mem.pid) continue;
    out.push(v);
  }
  return out;
}

/**
 * 习惯签名：工具条目只看入参（`调用:` 段），不含结果 —— 结果每次不同，
 * 带上结果会导致真实重复动作永远统计不到。用户消息去掉宿主机注入块。
 */
function signatureOf(rec) {
  const raw = String(rec.text || "");
  if (rec.kind === "tool") {
    return norm(raw.split(/\n结果[:：]/)[0]);
  }
  if (rec.kind === "user" && NOISE_RE.test(raw.trim())) return "";
  return norm(raw);
}

/** 给人看的短标签（工具名 + 入参前 60 字）。 */
function labelOf(rec) {
  const raw = String(rec.text || "");
  if (rec.kind === "tool") {
    const tool = Array.isArray(rec.tags) && rec.tags[0] ? rec.tags[0] : "tool";
    const input = raw.split(/\n结果[:：]/)[0].replace(/^调用[:：]\s*/, "").replace(/\s+/g, " ");
    return tool + ": " + input.slice(0, 60);
  }
  return raw.replace(/\s+/g, " ").slice(0, 60);
}

/** 统计重复动作；可选写入 meta:suggested（7 天冷却）。 */
export async function findHabits(mem, options = {}) {
  ensureLoaded(mem);
  const min = Math.max(2, Number(options.min) || 3);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 20));
  const mark = options.mark === true;
  const kinds = Array.isArray(options.kinds) ? options.kinds : ["tool", "note", "user"];
  const now = Date.now();
  const cooldown = 7 * 86400000;
  const groups = new Map();
  for (const rec of entriesOf(mem)) {
    if (kinds.indexOf(rec.kind) < 0) continue;
    const sig = signatureOf(rec);
    if (sig.length < 12) continue;
    if (!groups.has(sig)) {
      groups.set(sig, { signature: sig, label: labelOf(rec), count: 0, lastTs: 0, sampleId: rec.id });
    }
    const g = groups.get(sig);
    g.count++;
    if ((rec.ts || 0) > g.lastTs) {
      g.lastTs = rec.ts || 0;
      g.sampleId = rec.id;
      g.label = labelOf(rec);
    }
  }
  let suggested = {};
  try {
    suggested = (await mem.getMeta("meta:suggested")) || {};
  } catch {
    suggested = {};
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.count < min) continue;
    const last = Number(suggested[g.signature]) || 0;
    const due = !last || now - last > cooldown;
    out.push({ ...g, due });
    if (mark && due) suggested[g.signature] = now;
  }
  out.sort((a, b) => b.count - a.count || b.lastTs - a.lastTs);
  if (mark && Object.keys(suggested).length) {
    for (const k of Object.keys(suggested)) {
      if (now - Number(suggested[k]) > 30 * 86400000) delete suggested[k];
    }
    await mem.setMeta("meta:suggested", suggested);
  }
  return out.slice(0, limit);
}

function slugOf(text) {
  const ascii = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (ascii || "distilled-rules").slice(0, 40);
}

function allEntries(mem) {
  const out = [];
  for (const [k, v] of mem.store.map) {
    if (!k.startsWith("mem:") || !v || typeof v !== "object" || typeof v.text !== "string") continue;
    out.push(v);
  }
  return out;
}

function shortHash(text) {
  let h = 5381;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

/**
 * 规则蒸馏。
 * - 默认：当前项目 + 全局
 * - crossProject：跨项目共同点（同一文本出现在 >= minProjects 个项目）
 * - promote：把共同点提升为全局 fact（scope=global）
 */
export async function distill(mem, options = {}) {
  ensureLoaded(mem);
  const dataDir = resolveDataDir(options.dataDir || options.home);
  const minLen = Number(options.minLen) || 12;
  const maxItems = Number(options.maxItems) || 40;
  const crossProject = options.crossProject === true;
  const minProjects = Math.max(2, Number(options.minProjects) || 2);
  const promote = options.promote === true;

  let picked = [];
  if (crossProject) {
    const groups = new Map();
    for (const rec of allEntries(mem)) {
      if (rec.kind !== "fact" && rec.kind !== "note") continue;
      if (rec.ephemeral === true) continue;
      if (Array.isArray(rec.tags) && rec.tags.some((t) => String(t).toLowerCase() === "auto-capture")) continue;
      const text = String(rec.text || "").trim();
      if (text.length < minLen || text.length > 800) continue;
      if (!ACTION_RE.test(text)) continue;
      const key = text.toLowerCase().replace(/\s+/g, " ");
      if (!groups.has(key)) groups.set(key, { text, rec, owners: new Set() });
      const g = groups.get(key);
      g.owners.add(rec.scope === "global" ? "*" : rec.projectID || "unknown");
    }
    for (const g of groups.values()) {
      if (g.owners.size >= minProjects) picked.push(g.rec);
      if (picked.length >= maxItems) break;
    }
    if (promote) {
      for (const rec of picked) {
        await mem.add({
          text: rec.text,
          kind: "fact",
          scope: "global",
          tags: ["common", "distilled"],
          dedupeKey: "common:" + shortHash(rec.text),
        });
      }
    }
  } else {
    for (const rec of entriesOf(mem)) {
      if (rec.kind !== "fact" && rec.kind !== "note") continue;
      if (rec.ephemeral === true) continue;
      if (Array.isArray(rec.tags) && rec.tags.some((t) => String(t).toLowerCase() === "auto-capture")) continue;
      const text = String(rec.text || "").trim();
      if (text.length < minLen || text.length > 800) continue;
      if (!ACTION_RE.test(text)) continue;
      picked.push(rec);
    }
  }

  const byTag = new Map();
  for (const rec of picked.slice(0, maxItems)) {
    const tag = (Array.isArray(rec.tags) && rec.tags[0]) || (crossProject ? "common" : "general");
    if (!byTag.has(tag)) byTag.set(tag, []);
    byTag.get(tag).push(rec);
  }
  const drafts = [];
  for (const [tag, items] of byTag) {
    const slug = "distilled-" + slugOf(tag);
    const dir = join(dataDir, "drafts", slug);
    mkdirSync(dir, { recursive: true });
    const lines = [
      "---",
      "name: " + slug,
      "description: 从本机记忆蒸馏的规则草稿（" + tag + "），确认后再安装。",
      "priority: 0",
      "---",
      "",
      "# " + slug,
      "",
      "> 草稿：由 `memory distill` 生成，未验证；安装前请人工删改。",
      "",
      "## 规则",
      "",
      ...items.map((r) => "- " + String(r.text).replace(/\s+/g, " ").slice(0, 300)),
      "",
    ];
    const file = join(dir, "SKILL.md");
    writeFileSync(file, lines.join("\n"), "utf8");
    drafts.push({ tag, name: slug, path: file, items: items.length });
  }
  return { drafts, picked: picked.length, crossProject, promoted: crossProject && promote ? picked.length : 0 };
}

/** 指定文件导入后再蒸馏；imported 条目默认写全局域。 */
export async function distillFile(mem, file, options = {}) {
  const raw = readFileSync(file, "utf8");
  const scope = options.scope === "project" ? "project" : "global";
  const blocks = raw
    .split(/\r?\n\s*\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 8)
    .slice(0, 200);
  const lines = blocks.length
    ? blocks
    : raw
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter((x) => x.length >= 8)
        .slice(0, 200);
  let added = 0;
  for (const block of lines) {
    const r = await mem.add({ text: block, kind: "note", scope, tags: ["imported", "file"] });
    if (!r.skipped) added++;
  }
  const r = await distill(mem, options);
  return { ...r, imported: added, blocks: lines.length, file };
}

// ── 记忆蒸馏阶梯（1.4.4）────────────────────────────────────────────
// P4 明细 → P3 要点（同题合并）→ P2 专题（跨条整合）→ P1 规律（跨项目）
// → P0 铁律（必须人工确认）。
// 全局准入有门槛：valueScore 达标的蒸馏产物才允许进全局，否则留在项目级。

const GLOBAL_MIN = 7;

// 1.4.7 三轮（评审 A3「连接词/标签词标题降权」补全）：这些标签不能当蒸馏主题，
// 否则产出「【继续】要点（蒸馏自 23 条明细）」这类无意义条目；泛桶 general 同样不出蒸馏层。
const LOW_THEME_RE =
  /^(继续|只回|你把|我给|通过|结合|好的|收到|完成|ok|done|general|common|shell|grep|read|edit|write|glob|task|bash|cd|node|test|tmp|local)$/i;

function themeQualityOk(theme) {
  const t = String(theme || "").toLowerCase();
  if (!t) return false;
  if (t.startsWith("from:")) return false; // 来源标签不是主题
  if (t.length < 3 && !/[一-鿿]/.test(t)) return false; // 单字符英文标签无信息量
  return !LOW_THEME_RE.test(t);
}

function distThemeOf(rec) {
  const skip = new Set(["imported", "file", "distilled", "common", "general", "iron", "rule", "铁律", "p0", "p1", "p2", "p3", "p4"]);
  const tags = Array.isArray(rec.tags) ? rec.tags.filter((t) => typeof t === "string" && t) : [];
  const found = tags.find((x) => !skip.has(x.toLowerCase()) && themeQualityOk(x));
  return (found ? found.toLowerCase() : "general").slice(0, 24);
}

function oneLine(text, max) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function collectVisible(mem, allProjects) {
  const out = [];
  for (const [k, v] of mem.store.map) {
    if (!k.startsWith("mem:") || !v || typeof v !== "object" || typeof v.text !== "string") continue;
    if (v.disabled === true) continue;
    // P3（要点提炼）保持项目隔离口径；P2/P1 跨项目归并需要看到全部项目（allProjects）
    if (!allProjects && v.scope !== "global" && v.projectID !== mem.pid) continue;
    out.push(v);
  }
  return out;
}

/** 价值评分：来源数、跨项目覆盖、规则语气占比、内容密度。>= globalMin 才有全局准入。 */
function valueScore(items) {
  let score = 1;
  const owners = new Set();
  let actionHits = 0;
  let lenSum = 0;
  for (const r of items) {
    owners.add(r.scope === "global" ? "*" : r.projectID || "?");
    if (r.kind === "fact") score += 1;
    if (ACTION_RE.test(String(r.text || ""))) actionHits++;
    lenSum += String(r.text || "").length;
  }
  if (actionHits >= Math.ceil(items.length / 2)) score += 2;
  score += Math.min(3, items.length);
  if (owners.size >= 2) score += 2;
  if (lenSum / items.length >= 80) score += 1;
  return { score, owners };
}

function groupByTheme(list) {
  const map = new Map();
  for (const rec of list) {
    const theme = distThemeOf(rec);
    if (!map.has(theme)) map.set(theme, []);
    map.get(theme).push(rec);
  }
  return map;
}

async function makeDistilled(mem, options) {
  const { level, theme, items, kind, apply, dedupe, renderText, report, globalMin } = options;
  const { score, owners } = valueScore(items);
  const outText = renderText(items);
  const bulletLines = String(outText || "").split(/\n+/).map((x) => x.trim()).filter((x) => /^[-*•]\s+/.test(x)).map((x) => x.replace(/^[-*•]\s+/, "")).filter((x) => !/^（(?:还有|另有)/.test(x));
  if (!bulletLines.length || !bulletLines.every((b) => hasCompleteSemantics(b) && !p0LowValueReason(b, ""))) {
    report.lowValue += items.length;
    report.garbageSkipped = (report.garbageSkipped || 0) + 1;
    return null;
  }
  // 1.5.12 B 方案：全局只留 P0——蒸馏产物（P3/P2/P1）一律落项目域；
  // P1→P0 铁律候选/确认是独立路径（见 distillLadder 末尾），仍可写全局 P0。
  const allowGlobal = false;
  const scope = allowGlobal ? "global" : "project";
  const crossProject = owners.size >= 2;
  const plan = { level, theme, scope, score, sources: items.length, crossProject };
  if (!apply) {
    const key = level === 3 ? "p3Plans" : level === 2 ? "p2Plans" : "p1Plans";
    (report[key] = report[key] || []).push(plan);
    return null;
  }
  const res = await mem.add({
    text: outText,
    kind,
    scope,
    priority: level,
    tags: ["distilled", "p" + level, theme],
    dedupeKey: dedupe,
    // 1.4.8：标题取内容摘要，不再用标签主题词（避免「P3 · from:workbuddy」这类无意义标题）。
    title: "P" + level + " · " + oneLine(outText, 40),
    refs: items.slice(0, 20).map((r) => r.id),
  });
  if (res.skipped) {
    // 幂等升级：同层同主题已存在 → 刷新内容/来源，必要时按价值门槛升级到全局；
    // 不再新增第二条，避免蒸馏产物随明细增长而堆积。
    const up = await mem.updateRecord(res.id, {
      text: outText,
      // 1.4.7 三轮：升级路径与新增路径同一标题口径（内容摘要）。旧写法把标题改回
      // 「P3 · 继续」这类连接词主题，等于把坏标题重新写回去。
      title: "P" + level + " · " + oneLine(outText, 40),
      priority: level,
      tags: ["distilled", "p" + level, theme],
    });
    if (up.ok && allowGlobal && up.record && up.record.scope !== "global") {
      const mv = await mem.changeScope(up.record.id || res.id, "global");
      report["p" + level + "Global"] = (report["p" + level + "Global"] || 0) + (mv.ok ? 1 : 0);
    }
    report["p" + level + "Updated"] = (report["p" + level + "Updated"] || 0) + 1;
    return up.ok ? up.record : null;
  }
  report["p" + level]++;
  if (allowGlobal) report["p" + level + "Global"] = (report["p" + level + "Global"] || 0) + 1;
  else {
    report.keptProject++;
    if (crossProject && score < globalMin) report.lowValue++;
  }
  return res.record;
}

/**
 * 记忆蒸馏阶梯。
 * - apply=false：只出计划（dry），不写库。
 * - confirmP0=true / 1.4.7 apply 默认：把达标 P1 提为 P0 铁律（全局）；autoP0:false 只列候选。
 * - 手动改级永远可用：memory priority <id> 0（用户显式操作优先于门槛）。
 */
export async function distillLadder(mem, options = {}) {
  ensureLoaded(mem);
  // 用户 2026-12-20 追加：进入蒸馏/候选前自动清理低价值与无完整语义的蒸馏残留，不占条数。
  const purged = options.purge === false ? { removedRecords: [], removedCount: 0, rejectedPending: [] } : await purgeLowValueGarbage(mem);
  let quarantineRestored = {};
  try {
    const raw = await mem.store.get("meta:p0:quarantineRestored");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) quarantineRestored = raw;
  } catch {}
  const apply = options.apply === true;
  // 1.4.7：apply 默认自动晋升 P0（不要求人工确认）；autoP0:false 可退回只列候选。
  // 用户仍可在 GUI/CLI 编辑、降级、锁定、撤销；锁定/人工编辑记录不被覆盖。
  const autoP0 = options.autoP0 === true;
  const confirmP0 = options.confirmP0 === true || (apply && autoP0);
  const minSources = Math.max(2, Number(options.minSources) || 3); // P4→P3 最少来源
  const minP3 = Math.max(2, Number(options.minP3) || 2);
  const minP2 = Math.max(2, Number(options.minP2) || 2);
  const globalMin = Math.max(4, Number(options.globalMin) || GLOBAL_MIN);
  const report = {
    dry: !apply,
    thresholds: { minSources, minP3, minP2, globalMin },
    p3: 0,
    p2: 0,
    p1: 0,
    p0: 0,
    keptProject: 0,
    lowValue: 0,
    garbageSkipped: 0,
    garbageRemoved: purged.removedCount,
    garbagePendingRejected: purged.rejectedPending.length,
    quarantinedP0: 0,
    quarantinedP0Candidates: [],
    candidatesP0: [],
  };

  let visible = collectVisible(mem);
  const isNoise = (rec) => NOISE_RE.test(String(rec.text || "").trim());
  const isAutoCapture = (rec) =>
    rec &&
    (rec.ephemeral === true ||
      (Array.isArray(rec.tags) && rec.tags.some((t) => String(t).toLowerCase() === "auto-capture")));

  // ── P4 → P3：同题合并明细（tool 日志/临时捕获不参与，用户原话噪音不参与）
  const details = visible.filter(
    (r) => distillIntakeEligible(r, { level: 3 }) &&
      !isNoise(r) && !isAutoCapture(r) && String(r.text || "").length >= 24,
  );
  for (const [theme, items] of groupByTheme(details)) {
    if (items.length < minSources) continue;
    // 1.4.7 三轮：泛桶与低信息量主题不出 P3 要点（坏标题源头在这里掐断）。
    if (!themeQualityOk(theme)) {
      report.lowValue += items.length;
      continue;
    }
    await makeDistilled(mem, {
      level: 3,
      theme,
      items,
      kind: "note",
      apply,
      dedupe: "dist:p3:" + shortHash(theme),
      report,
      globalMin,
      renderText: (its) =>
        "【" + theme + "】要点（蒸馏自 " + its.length + " 条明细）：\n" +
        uniqueBullets(its, { limit: 5, maxLen: 140 }).join("\n"),
    });
  }

  // ── P3 → P2：同题专题整合；跨项目归并（看全部项目）；价值达标才进全局，否则留项目级
  visible = collectVisible(mem, true);
  const p3s = visible.filter((r) => distillIntakeEligible(r, { level: 2 }));
  for (const [theme, items] of groupByTheme(p3s)) {
    if (items.length < minP3) continue;
    if (!themeQualityOk(theme)) continue; // 1.4.7 三轮：坏主题不升级
    await makeDistilled(mem, {
      level: 2,
      theme,
      items,
      kind: "fact",
      apply,
      dedupe: "dist:p2:" + shortHash(theme),
      report,
      globalMin,
      renderText: (its) =>
        "【" + theme + "】专题整合（" + its.length + " 条要点 → 1 条）：\n" +
        uniqueBullets(its, { limit: 4, maxLen: 160 }).join("\n"),
    });
  }

  // ── P2 → P1：跨项目（或同题 ≥3 条）提炼规律（看全部项目）
  visible = collectVisible(mem, true);
  const p2s = visible.filter((r) => distillIntakeEligible(r, { level: 1 }));
  for (const [theme, items] of groupByTheme(p2s)) {
    const owners = new Set(items.map((r) => (r.scope === "global" ? "*" : r.projectID || "?")));
    if (items.length < minP2 || (owners.size < 2 && items.length < 3)) continue;
    await makeDistilled(mem, {
      level: 1,
      theme,
      items,
      kind: "fact",
      apply,
      dedupe: "dist:p1:" + shortHash(theme),
      report,
      globalMin,
      renderText: (its) =>
        "【" + theme + "】规律（整合自 " + its.length + " 条专题，覆盖 " +
        new Set(its.map((r) => (r.scope === "global" ? "全局" : r.projectName || r.projectID || "?"))).size + " 个域）：\n" +
        uniqueBullets(its, { limit: 4, maxLen: 160 }).join("\n"),
    });
  }

  // ── P1 → P0：铁律需要人工确认；达标且 confirmP0 才真正升级（同题已有铁律则跳过）
  visible = collectVisible(mem, true);
  const isProbeText = (text) => /ZEBRA-\d{3,}|HOOK 验证码是|MCP 冒烟|PITEST|cache-probe|agent-local-memory-1\.\d+\.\d+|local-memory\s+v?1\.\d+\.\d+/i.test(String(text || ""));
  const p1s = visible.filter((r) => distillIntakeEligible(r, { level: 0 }));
  for (const p1 of p1s) {
    if (!pollutionReason(p1.text) && (p0LowValueReason(p1.text, p1.title) || !hasCompleteSemantics(p1.text, p1.title))) {
      report.lowValue++;
      report.garbageSkipped = (report.garbageSkipped || 0) + 1;
      continue;
    }
    const refs = Array.isArray(p1.refs) ? p1.refs.map((id) => mem.store.map.get(id)).filter(Boolean) : [];
    const { score } = valueScore([p1, ...refs]);
    const ok = score >= globalMin;
    if (!ok) continue;
    const polluted = pollutionReason(p1.text);
    const restoredInfo = quarantineRestored[String(p1.id)];
    if (polluted && !restoredInfo) {
      report.quarantinedP0++;
      report.quarantinedP0Candidates.push({
        id: String(p1.id),
        theme: distThemeOf(p1),
        score,
        text: String(p1.text || "").slice(0, 4000),
        title: String(p1.title || ""),
        tags: Array.isArray(p1.tags) ? p1.tags : [],
        scope: String(p1.scope || ""),
        refs: Array.isArray(p1.refs) ? p1.refs : [],
        reason: polluted,
      });
      continue;
    }
    const cand = {
      id: String(p1.id),
      theme: distThemeOf(p1),
      score,
      text: String(p1.text || ""),
      title: String(p1.title || ""),
      tags: Array.isArray(p1.tags) ? p1.tags : [],
      scope: String(p1.scope || ""),
      refs: Array.isArray(p1.refs) ? p1.refs : [],
    };
    if (restoredInfo) {
      cand.restoredFromQuarantine = true;
      cand.quarantineReason = polluted || String(restoredInfo.reason || "人工恢复");
      cand.restoredAt = Number(restoredInfo.restoredAt) || 0;
    }
    // 隔离项经人工恢复后进入正常候选，但仍只允许显式确认，不随自动晋升通道写 P0。
    if (!confirmP0 || (restoredInfo && polluted)) {
      report.candidatesP0.push(cand);
      continue;
    }
    if (!apply) {
      report.candidatesP0.push(cand);
      continue;
    }
    const theme = distThemeOf(p1);
    // 同题铁律已存在（任意项目域/全局）就不再生成第二条，避免重复铁律污染注入
    if (visible.some((r) => r.priority === 0 && distThemeOf(r) === theme)) continue;
    const res = await mem.add({
      text: oneLine(p1.text, 600),
      kind: "fact",
      scope: "global",
      priority: 0,
      tags: ["iron", "distilled", theme],
      dedupeKey: "dist:p0:" + shortHash(theme),
      title: "铁律 · " + theme,
      refs: [p1.id, ...refs.slice(0, 9).map((r) => r.id)],
    });
    if (!res.skipped) report.p0++;
  }

  report.total = report.p3 + report.p2 + report.p1 + report.p0;
  return report;
}
