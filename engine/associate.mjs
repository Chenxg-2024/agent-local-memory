// 一键关联项目文件（1.4.4）：把无路径的项目桶从记录内容里推断出真实文件夹。
// 证据链：
//   1) 记录正文里的绝对文件路径（CLI 调用、工具输出天然携带 cwd / 操作对象路径）
//      → 提取 → 过滤垃圾根（临时目录 / AppData / 点目录 / node_modules）→
//      detectProjectRoot 吸附到项目根 → 按提及记录数选出最强候选；
//   2) 兜底：与已登记路径项目做关键词 Jaccard 相似度，显著最优者归并进去。
// 产出 plans（dry 可预览）；apply 落库：assign（新路径）或 merge（路径已被其他项目占用）。
import { existsSync, statSync } from "node:fs";
import { dirname, basename, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { detectProjectRoot } from "./memory-engine.mjs";
import { writePartialBackup } from "./backup.mjs";

const WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'`<>|?*\x00-\x1f\u3000-\u303f\uff00-\uffef]*/g;
const POSIX_HOME_RE = /(?:~|\/Users\/[\w.-]+|\/home\/[\w.-]+)[^\s"'`<>|?*\x00-\x1f\u3000-\u303f\uff00-\uffef]*/g;

function cleanPath(p) {
  let s = String(p || "").trim();
  // 去掉结尾常见标点 / 引号 / 括号 / 分隔符
  s = s.replace(/[\\/]+$/, "").replace(/[.,;:!?)\]}'"」，。；：、）】》]+$/u, "");
  if (/^[A-Za-z]:$/.test(s)) return "";
  return s;
}

/** 垃圾根过滤：临时目录、AppData、用户点目录、node_modules、系统目录、盘符根。
 *  includeTemp=true 供测试使用（测试项目目录就在临时目录下）。 */
function isJunkPath(p, includeTemp) {
  const s = resolve(p).replace(/\\/g, "/").toLowerCase();
  const home = homedir().replace(/\\/g, "/").toLowerCase();
  const tmp = tmpdir().replace(/\\/g, "/").toLowerCase();
  // includeTemp（测试场景）：跳过 临时目录 + AppData 两类检查（测试项目目录就在其下）
  if (!includeTemp) {
    if (s === tmp || s.startsWith(tmp + "/")) return true;
    if (/\/appdata(\/|$)/.test(s)) return true;
  }
  if (/\/windows(\/|$)/.test(s) || /\/program files(\/|$)/.test(s)) return true;
  if (/\/node_modules(\/|$)/.test(s)) return true;
  if (/\/\.[a-z0-9_.-]+(\/|$)/.test(s.slice(home.length))) return true; // ~/.xxx 及其子目录
  if (s === home) return true;
  if (/^[a-z]:\/?$/.test(s)) return true; // 盘符根
  return false;
}

function extractPaths(text) {
  const out = new Set();
  const raw = String(text || "");
  for (const m of raw.matchAll(WIN_PATH_RE)) {
    const p = cleanPath(m[0]);
    if (p && p.length > 3) out.add(p);
  }
  for (const m of raw.matchAll(POSIX_HOME_RE)) {
    let p = cleanPath(m[0]);
    if (!p) continue;
    if (p.startsWith("~")) p = p.replace(/^~/, homedir());
    if (p.length > 3) out.add(p);
  }
  return out;
}

/** 简易分词：CJK 连续段取二元组 + ASCII 词；用于 Jaccard 相似度兜底。 */
function tokenize(text) {
  const s = String(text || "").toLowerCase();
  const tokens = new Set();
  for (const m of s.matchAll(/[a-z0-9_#+.-]{2,}/g)) tokens.add("w:" + m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) tokens.add("c:" + run);
    for (let i = 0; i < run.length - 1; i++) tokens.add("c:" + run.slice(i, i + 2));
  }
  return tokens;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function groupByPid(mem) {
  const groups = new Map();
  for (const [k, v] of mem.store.map) {
    if (!k.startsWith("mem:") || !v || typeof v !== "object" || typeof v.text !== "string") continue;
    if (v.disabled === true || v.scope === "global") continue;
    const pid = String(v.projectID || "");
    if (!pid) continue;
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push(v);
  }
  return groups;
}

/**
 * 一键关联项目文件。
 * - apply=false：只出计划（dry）。
 * - minRatio：路径候选至少被多大比例的记录提及（自适应，单条桶 1 条即可）。
 * - simMin / simGap：相似度兜底的最小分与领先差距。
 * 返回 { plans, skipped }；plan = { pid, size, action: assign|merge, path?, targetPid?, hits, evidence }
 */
export async function associateProjects(mem, options = {}) {
  try {
    if (mem && mem.store && typeof mem.store.refresh === "function") mem.store.refresh(true);
  } catch {
    // 读失败按空库处理
  }
  const apply = options.apply === true;
  const includeTemp = options.includeTemp === true;
  const minRatio = Math.max(0.1, Math.min(1, Number(options.minRatio) || 0.3));
  // 1.4.4 评审修复（N4）：相似度兜底默认收紧到 0.45 / 领先 0.2，避免共享通用词的项目误合并。
  const simMinRaw = options.simMin === undefined || options.simMin === null ? 0.45 : Number(options.simMin);
  const simMin = Number.isFinite(simMinRaw) ? Math.max(0, simMinRaw) : 0.45;
  const simGap = Math.max(0.05, Number(options.simGap) || 0.2);
  const metaRaw = await mem.store.get("meta:projects");
  const meta = metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw) ? { ...metaRaw } : {};

  const groups = groupByPid(mem);
  // 已登记路径项目的词袋（相似度兜底用）
  const known = [];
  for (const [pid, item] of Object.entries(meta)) {
    if (!item || !item.path) continue;
    const recs = groups.get(pid) || [];
    const bag = new Set();
    for (const r of recs) for (const t of tokenize((r.title || "") + "\n" + r.text)) bag.add(t);
    known.push({ pid, path: String(item.path), name: item.projectName || item.alias || basename(String(item.path)), bag, size: recs.length });
  }

  const plans = [];
  let skipped = 0;
  for (const [pid, recs] of groups) {
    const item = meta[pid] || {};
    if (item.path) continue; // 已关联，不动
    const size = recs.length;
    // ── 证据 1：记录文本中的真实路径
    const cands = new Map(); // dir -> Set(recIndex)
    for (let i = 0; i < recs.length; i++) {
      const paths = extractPaths((recs[i].title || "") + "\n" + recs[i].text);
      for (const p of paths) {
        if (isJunkPath(p, includeTemp) || !existsSync(p)) continue;
        let dir = p;
        try {
          if (statSync(p).isFile()) dir = dirname(p);
        } catch {
          continue;
        }
        // 吸附到项目根（.git / package.json / AGENTS.md 等标记）
        dir = detectProjectRoot(dir);
        if (isJunkPath(dir, includeTemp)) continue;
        if (!cands.has(dir)) cands.set(dir, new Set());
        cands.get(dir).add(i);
      }
    }
    let best = null;
    let bestHits = 0;
    for (const [dir, hits] of cands) {
      const n = hits.size;
      if (n > bestHits || (n === bestHits && best && dir.length > best.length)) {
        best = dir;
        bestHits = n;
      }
    }
    const minHits = Math.max(1, Math.ceil(size * minRatio));
    if (best && bestHits >= minHits) {
      // 路径已被别的项目登记 → 归并；否则给该桶登记路径
      const owner = Object.entries(meta).find(([, v]) => v && v.path && resolve(String(v.path)).replace(/\\/g, "/").toLowerCase() === resolve(best).replace(/\\/g, "/").toLowerCase());
      if (owner && owner[0] !== pid) plans.push({ pid, size, action: "merge", targetPid: owner[0], path: best, hits: bestHits, evidence: "记录文本中的路径证据 " + bestHits + "/" + size });
      else plans.push({ pid, size, action: "assign", path: best, hits: bestHits, evidence: "记录文本中的路径证据 " + bestHits + "/" + size });
      continue;
    }
    // ── 证据 2：与已知项目的相似度兜底
    const bag = new Set();
    for (const r of recs) for (const t of tokenize((r.title || "") + "\n" + r.text)) bag.add(t);
    if (!bag.size) {
      skipped++;
      continue;
    }
    const scored = known
      .map((k) => ({ pid: k.pid, name: k.name, score: jaccard(bag, k.bag) }))
      .sort((a, b) => b.score - a.score);
    const top = scored[0];
    const second = scored[1];
    if (top && top.score >= simMin && (!second || top.score - second.score >= simGap)) {
      plans.push({ pid, size, action: "merge", targetPid: top.pid, path: "", hits: 0, evidence: "内容相似度 " + top.score.toFixed(2) + " → " + top.name });
      continue;
    }
    skipped++;
  }

  // ── apply：执行计划
  let assigned = 0;
  let merged = 0;
  let mergedRecords = 0;
  let backup = null;
  if (apply) {
    // 1.4.4 评审修复（N4）：合并前强制生成部分备份，误合并可恢复。
    // 评审 P3-5：备份范围纳入 merge 目标桶（to 侧）——mergeProjects 会重命名冲突项。
    const affected = new Set(plans.map((p) => p.pid));
    for (const p of plans) if (p.targetPid) affected.add(String(p.targetPid));
    const records = [];
    for (const [k, v] of mem.store.map) {
      if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
      if (v.scope === "global") continue;
      if (!affected.has(String(v.projectID || ""))) continue;
      records.push(v);
    }
    if (records.length) {
      backup = writePartialBackup(
        records,
        { operation: "project.associate", projectName: "一键关联项目文件 " + records.length + " 条" },
        { dataDir: dirname(mem.store.base) },
      );
      if (!backup || backup.ok !== true) {
        return {
          dry: false,
          plans,
          skipped,
          assigned: 0,
          merged: 0,
          mergedRecords: 0,
          buckets: groups.size,
          pathless: plans.length + skipped,
          backup,
          error: "关联前备份失败，已取消执行: " + ((backup && backup.error) || "unknown"),
        };
      }
    }
    const warnings = [];
    for (const plan of plans) {
      if (plan.action === "merge" && plan.targetPid) {
        const r = await mem.mergeProjects(plan.pid, plan.targetPid);
        if (r.ok) {
          merged++;
          mergedRecords += r.moved;
        } else {
          warnings.push(plan.pid + "→" + plan.targetPid + ": " + String(r.error || "merge 失败"));
        }
      } else if (plan.action === "assign" && plan.path) {
        const metaNow = (await mem.store.get("meta:projects")) || {};
        // 动态再判：前面的计划可能刚把该路径登记给别人 → 改判为 merge，保证「同路径只有一个项目」
        const norm = (x) => resolve(String(x || "")).replace(/\\/g, "/").toLowerCase();
        const owner = Object.entries(metaNow).find(
          ([id, v]) => id !== plan.pid && v && v.path && norm(v.path) === norm(plan.path),
        );
        if (owner) {
          const r = await mem.mergeProjects(plan.pid, owner[0]);
          if (r.ok) {
            merged++;
            mergedRecords += r.moved;
          }
          continue;
        }
        const item = { ...(metaNow[plan.pid] || {}) };
        item.path = plan.path;
        item.orphan = false;
        item.updatedAt = new Date().toISOString();
        const name = item.alias || basename(plan.path);
        item.projectName = name;
        metaNow[plan.pid] = item;
        await mem.setMeta("meta:projects", metaNow);
        await mem.applyProjectNames({ [plan.pid]: name });
        assigned++;
      }
    }
  }
  return {
    dry: !apply,
    plans,
    skipped,
    assigned,
    merged,
    mergedRecords,
    buckets: groups.size,
    pathless: plans.length + skipped,
    backup,
    warnings: typeof warnings !== "undefined" ? warnings : [],
  };
}

/**
 * 1.4.7 整改（评审升级报告）：手工归位通道。
 * `associate --pid <id> --path <dir> [--apply]`：把指定项目桶登记到给定目录。
 * - 目录必须真实存在（不存在即拒绝，避免写入假路径）；
 * - 该目录已被其他项目占用 → 先把占用者记录并入目标（同路径只允许一个项目）；
 * - apply 前对涉及记录做部分备份；dry-run 完全只读。
 */
export async function manualAssociate(mem, options = {}) {
  const apply = options.apply === true;
  const pid = String(options.pid || "").trim();
  if (!/^[0-9a-f]{8,64}$/i.test(pid)) return { ok: false, error: "项目 id 非法（需 8–64 位十六进制）" };
  const rawPath = String(options.path || "").trim();
  if (!rawPath) return { ok: false, error: "缺少 --path（目标文件夹）" };
  const targetPath = resolve(rawPath);
  let isDir = false;
  try {
    isDir = existsSync(targetPath) && statSync(targetPath).isDirectory();
  } catch {}
  if (!isDir) return { ok: false, error: "目录不存在或不是文件夹：" + targetPath };

  const metaRaw = (await mem.store.get("meta:projects")) || {};
  const meta = metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw) ? { ...metaRaw } : {};
  const norm = (x) => resolve(String(x || "")).replace(/\\/g, "/").toLowerCase();
  const occupiedBy = Object.entries(meta)
    .filter(([id, v]) => id !== pid && v && typeof v === "object" && v.path && norm(v.path) === norm(targetPath))
    .map(([id]) => id);
  const records = [];
  for (const [k, v] of mem.store.map) {
    if (!k.startsWith("mem:") || !v || typeof v !== "object") continue;
    if (v.scope !== "project" || String(v.projectID || "") !== pid) continue;
    records.push(v);
  }
  const plan = { pid, path: targetPath, records: records.length, occupiedBy, action: occupiedBy.length ? "merge" : "assign" };
  if (!apply) return { ok: true, dry: true, ...plan, mergedRecords: 0, backup: null };
  let backup = null;
  if (records.length) {
    backup = writePartialBackup(
      records,
      { operation: "project.manual-associate", projectName: "手工归位 " + records.length + " 条" },
      { dataDir: dirname(mem.store.base) },
    );
    if (!backup || backup.ok !== true) {
      return { ok: false, dry: false, ...plan, error: "归位前备份失败，已取消执行: " + ((backup && backup.error) || "unknown") };
    }
  }
  let mergedRecords = 0;
  const warnings = [];
  for (const other of occupiedBy) {
    const r = await mem.mergeProjects(other, pid);
    if (r.ok) mergedRecords += Number(r.moved) || 0;
    else warnings.push(other + "→" + pid + ": " + String(r.error || "merge 失败"));
  }
  const metaNow = (await mem.store.get("meta:projects")) || {};
  const next = metaNow && typeof metaNow === "object" && !Array.isArray(metaNow) ? { ...metaNow } : {};
  const prev = next[pid] && typeof next[pid] === "object" ? next[pid] : {};
  const nowIso = new Date().toISOString();
  const name = String(options.alias || prev.projectName || basename(targetPath)).trim().slice(0, 80) || basename(targetPath);
  next[pid] = { ...prev, path: targetPath, projectName: name, createdAt: prev.createdAt || nowIso, updatedAt: nowIso };
  await mem.setMeta("meta:projects", next);
  await mem.applyProjectNames({ [pid]: name });
  return { ok: true, dry: false, ...plan, mergedRecords, backup, warnings };
}
