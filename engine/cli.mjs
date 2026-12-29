#!/usr/bin/env node
// agent-memory 命令行：给不支持 MCP 的宿主（或人手）用
// 用法：memory <add|search|list|forget|stats|config|digest|help> [...]
import { openMemory, projectIdOf, detectProjectRoot } from "./memory-engine.mjs";
import { collectMemories, importMemories, rangeOf, IMPORT_SOURCES, listHindsightBanks, matchBank, detectHindsightConfig } from "./importer.mjs";
import { exportBundle, readBundle, importBundleRecords } from "./bundle.mjs";
import { detectP0Records, planP0Import, applyP0Plan, sanitizeImportRecords } from "./transfer.mjs";
import { createBackup, autoBackupIfDue, listBackups, restoreBackup } from "./backup.mjs";
import { doctor, recoverLatest } from "./health.mjs";
import { redactText } from "./redact.mjs";
import { syncTargets } from "./skills.mjs";
import { findHabits, distill, distillFile, distillLadder } from "./habits.mjs";
import { associateProjects, manualAssociate } from "./associate.mjs";
import { autoJobs } from "./jobs.mjs";
import { auditLog, auditQuery } from "./audit.mjs";
import { VERSION } from "./version.mjs";
import { runPatrol } from "./patrol.mjs";
import { detectHosts } from "./host-model.mjs";
import { prepareTask, listTasks, readTask, readResult, submitFindings, writeReport, pruneTasks, stopTask, deleteTask } from "./patrol-agent.mjs";
import { readPatrolConfig, savePatrolConfig, patrolConfigPath } from "./patrol-config.mjs";
import { checkMemoryWrite, checkAutoCapture, AUTO_CAPTURE_TAG } from "./memory-gate.mjs";
import { autoCaptureTtlDays } from "./auto-capture-policy.mjs";
import { syncConversationConclusions, readConversationSyncFailures } from "./conversation-sync.mjs";
import { createExplicitHandoff } from "./handoff.mjs";
import { listP0Candidates, nudgeP0Candidates, rejectP0Candidate, confirmP0Candidate, undoRejectP0Candidate, deferP0Candidate, mergeP0Candidates, resolveP0Conflict, coexistP0Candidate, restoreQuarantinedCandidates, reisolateQuarantinedCandidates, promoteQuarantinedCandidates, checkRuleConflictGate, P0_CONFLICT_PENDING } from "./p0-candidates.mjs";
import { captureTurn, verifyP5, cleanupExpired, captureStatus } from "./capture.mjs";
import { runSweep, sweepStatus, readSweepConfig, setSweepConfig } from "./sweep.mjs";
import { SWEEP_EXIT_LOCKED } from "./sweep-schedule.mjs";
import { applyBaseline, rollbackBaseline } from "./p0-baseline.mjs";
import {
  registerBuiltins as registerSkillBuiltins,
  listSkills as libraryListSkills,
  getSkill as getLibrarySkill,
  addSkill as addLibrarySkill,
  approveSkill,
  rejectSkill,
  retireSkill,
  markUsed as markSkillUsed,
  setSkillEnabled as setLibrarySkillEnabled,
  deleteSkill as deleteLibrarySkill,
  copySkillAttachments,
  listSkillAttachments,
} from "./skill-registry.mjs";
import { syncSkill, unsyncSkill } from "./skill-sync.mjs";
import { recallSkills, writeSkillIndexFiles, skillAttachments } from "./skill-recall.mjs";
import { runAutoDistill, undoAutoDistill, autoDistillStatus } from "./autodistill.mjs";
import { createRememberCandidate, listRememberCandidates, confirmRememberCandidate, rejectRememberCandidate } from "./remember.mjs";
import { listP1Candidates, confirmP1Candidate, rejectP1Candidate } from "./p1-candidates.mjs";
import { layerLabel, layerOfRecord, layerLegend, LAYER_ORDER, LAYERS, parseConditionStringChecked, parseLayerFilter } from "./v7/terms.mjs";
import { isGlobalNonP0, GLOBAL_NON_P0_ERROR } from "./priority-policy.mjs";
import { renderBrief, validateBrief } from "./decision-grill.mjs";
import {
  initProject as governanceInit,
  initSubproject as governanceInitSubproject,
  readGovernanceConfig,
  syncProject as governanceSync,
  checkProject as governanceCheck,
  classifyPath,
} from "./governance.mjs";
import { cpus, totalmem, homedir } from "node:os";
import { resolveDataDir } from "./paths.mjs";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, basename, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);

// Piping into head/less closes stdout early; treat EPIPE as a normal exit.
process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
});

function parseArgs(list) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const eq = name.indexOf("=");
      if (eq >= 0) {
        flags[name.slice(0, eq)] = name.slice(eq + 1);
      } else if (i + 1 < list.length && !list[i + 1].startsWith("--")) {
        flags[name] = list[++i];
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

const { positional, flags } = parseArgs(argv);
const cmd = positional.shift() || "help";
// v7 F1: dispatch before opening the legacy store so v7 is fully decoupled from old engine side effects.
if (cmd === "v7") {
  const { runV7Cli } = await import("./v7/cli-v7.mjs");
  process.exit(await runV7Cli(positional, flags));
}
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}
// T309：migrate 命令在打开/初始化 store 前分派（--status/--pending-hosts 只读零写；显式迁移走版本标记+锁+receipt）。
if (cmd === "migrate") {
  const { readMigrationStatus, runMigrationRuntime, recheckPendingHosts } = await import("./migration-runtime.mjs");
  const mDataDir = resolveDataDir(flags["data-dir"]);
  const mProjectDir = flags.project || process.cwd();
  let mr;
  if (flags.status === true) {
    mr = readMigrationStatus({ dataDir: mDataDir });
  } else if (flags["pending-hosts"] === true) {
    mr = recheckPendingHosts({ dataDir: mDataDir, installedAt: flags["installed-at"] || undefined });
  } else {
    mr = await runMigrationRuntime({ dataDir: mDataDir, projectDir: mProjectDir, apply: flags["dry-run"] !== true, force: flags.force === true, reason: "cli-explicit" });
    // 只读/跳过（dry-run、up-to-date、lock-held）不写审计/不写数据目录（读路径零写）；仅真实执行才留审计。
    if (mr.ran === true) {
      try {
        auditLog(mDataDir, { agent: "cli", type: "project.migrate", action: "cli", ok: mr.ok !== false, count: (mr.result && (mr.result.renamed + mr.result.versioned)) || 0, detail: "ran=" + (mr.ran === true) + " skipped=" + (mr.skipped === true) + " reason=" + (mr.reason || "") });
      } catch {}
    }
    if (!flags.json) {
      if (mr.skipped && mr.reason === "up-to-date") process.stdout.write("已迁移过（migrationTargetVersion = " + VERSION + "，跳过零写）\n");
      else if (mr.skipped && mr.reason === "lock-held") process.stdout.write("迁移正在由其他执行者进行（锁占用，跳过）\n");
      else if (mr.dryRun) process.stdout.write("迁移待执行（dry-run 只读，未写库）\n");
      else if (mr.ok && mr.ran) process.stdout.write("迁移完成：补项目名 " + ((mr.result && mr.result.renamed) || 0) + " 条，补运行时版本 " + ((mr.result && mr.result.versioned) || 0) + " 条，归一 priority/ephemeral " + ((mr.result && mr.result.normalized) || 0) + " 条；migrationTargetVersion = " + VERSION + "；receipt = " + (mr.receiptPath || "") + "\n");
      else process.stdout.write("迁移失败：" + String(mr.error || "") + "\n");
    }
  }
  if (flags.json || flags.status === true || flags["pending-hosts"] === true) process.stdout.write(JSON.stringify(mr) + "\n");
  process.exit(mr && mr.ok === false ? 1 : 0);
}
const mem = openMemory({
  projectDir: flags.project || process.cwd(),
  dataDir: flags["data-dir"],
});

function out(text) {
  process.stdout.write(text + "\n");
}


// 1.5.6：版本查询（只读，便于安装后冒烟）
if (argv.includes("--version") || argv.includes("-v")) {
  out(VERSION);
  process.exit(0);
}

// 1.4.3：CLI 写操作进入 audit.log（GUI 同一份）；审计失败绝不影响主流程。
function cliAudit(entry) {
  try {
    auditLog(mem.dataDir, { agent: "cli", project: mem.pid, ...entry });
  } catch {
    // 审计失败忽略
  }
}

// 1.5.6 Skill 库：最小 frontmatter 解析（name/description/triggers），不做 YAML 全家桶。
function skillFrontmatter(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const data = {};
  if (!m) return data;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    data[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return data;
}

function commaList(value) {
  return typeof value === "string"
    ? value
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];
}

function fmtHit(h, idx) {
  const r = h.record || h;
  const day = new Date(r.ts || Date.now()).toISOString().slice(0, 10);
  const layerTxt = layerLabel(layerOfRecord(r));
  const tag = r.scope === "global" ? "[全局]" : "[项目]";
  const body = String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const score = h.score === undefined ? "" : " score=" + h.score.toFixed(2);
  return `${idx + 1}. [${day}] (${r.kind}) [${layerTxt}] ${tag} ${r.title}${score}\n   id=${r.id}\n   ${body}`;
}

/** 归一化后按字符二元组做 Jaccard，用于“相似记忆”冲突提示（不联网、不调模型）。 */
function shingles(text) {
  const s = String(text || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const set = new Set();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const small = a.size <= b.size ? a : b;
  const large = a.size <= b.size ? b : a;
  for (const x of small) if (large.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

async function findConflicts(mem, options = {}) {
  const threshold = Math.max(0.5, Math.min(1, Number(options.threshold) || 0.7));
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 30));
  const all = await mem.dumpAll();
  const records = all
    .filter((r) => r && typeof r.text === "string" && r.kind !== "tool")
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, 1200);
  const sets = records.map((r) => shingles(r.text));
  const pairs = [];
  for (let i = 0; i < records.length; i++) {
    for (let j = i + 1; j < records.length; j++) {
      if (Math.abs(sets[i].size - sets[j].size) > Math.max(8, Math.max(sets[i].size, sets[j].size) * 0.6)) continue;
      const score = similarity(sets[i], sets[j]);
      if (score < threshold) continue;
      pairs.push({ score, a: records[i], b: records[j] });
      if (pairs.length >= limit * 4) break;
    }
    if (pairs.length >= limit * 4) break;
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs.slice(0, limit);
}

function conflictCommands(pair) {
  const older = (pair.a.ts || 0) <= (pair.b.ts || 0) ? pair.a : pair.b;
  return [
    "memory forget " + older.id,
    "# 或保留两条，改成更明确的标题：memory forget " + older.id + " && memory add \"<合并后的准确表述>\" --kind fact --priority 2 --q1 --q2 --q3",
  ];
}

function fmtParams(p) {
  return (
    "isolate=" + (p.isolate !== false) +
    " hotWindow=" + p.hotWindow +
    " factMax=" + p.factMax +
    " globalMax=" + p.globalMax +
    " globalPriorityMax=" + p.globalPriorityMax +
    " globalWeight=" + p.globalWeight +
    " halfLifeDays=" + p.halfLifeDays +
    " contextBudget=" + p.contextBudget +
    " contextMaxItems=" + p.contextMaxItems +
    " p0BudgetTokens=" + p.p0BudgetTokens +
    " cacheTtlMs=" + p.cacheTtlMs +
    " trimBatch=" + p.trimBatch +
    " suggestRepeats=" + p.suggestRepeats +
    " habitMin=" + p.habitMin
  );
}

/** 按本机 CPU/内存 + profile 给出参数。profile: cache / balanced / quality / auto。 */
function hardwarePlan(profile = "auto") {
  const p = ["cache", "balanced", "quality", "auto"].includes(profile) ? profile : "auto";
  const cores = Math.max(1, cpus().length);
  const ramGB = totalmem() / 1024 ** 3;
  const tier = ramGB <= 4 ? 0 : ramGB <= 8 ? 1 : ramGB <= 16 ? 2 : 3;
  const hotWindow = [2000, 4000, 6000, 8000][tier];
  const factMax = [1000, 1500, 2000, 3000][tier];
  const trimBatch = cores <= 4 ? 16 : cores <= 8 ? 32 : 64;
  let contextBudget = ramGB <= 4 ? 1000 : 1500;
  let contextMaxItems = 5;
  let globalMax = ramGB >= 32 ? 6 : 4;
  let suggestRepeats = true;
  if (p === "cache") {
    contextBudget = 1000;
    // 条数增加但总字符不变：5 条短摘要替代 1 条长正文，缓存输入量不增加。
    contextMaxItems = 5;
    globalMax = Math.min(2, globalMax);
    suggestRepeats = false;
  } else if (p === "quality") {
    contextBudget = ramGB <= 4 ? 1500 : 3000;
    contextMaxItems = 8;
    globalMax = ramGB >= 32 ? 6 : 4;
    suggestRepeats = true;
  }
  return {
    profile: p,
    hardware: { cores, ramGB: Number(ramGB.toFixed(1)) },
    params: {
      hotWindow,
      factMax,
      globalMax,
      contextBudget,
      contextMaxItems,
      // 1.4.6（唯一记忆前提）：cache profile 也默认每轮注入，小上下文靠条数/预算控成本。
      hookInjectEvery: 1,
      suggestRepeats,
      trimBatch,
      cacheTtlMs: 45000,
      halfLifeDays: 14,
      globalWeight: 0.85,
      habitMin: 3,
    },
  };
}

try {
  if (cmd === "add") {
    const text = positional.join(" ").trim();
    const autoCapture = flags["auto-capture"] === true;
    let autoCaptureExpiresAt = 0;
    const tags = typeof flags.tags === "string" ? flags.tags.split(",").map((s) => s.trim()) : [];
    const q = (name) => flags[name] === true || flags[name] === "true" || flags["q-all"] === true;
    if (flags["q-all"] === true) {
      cliAudit({ type: "memory.gateBypass", action: "q-all", count: 1, detail: "q1/q2/q3=true" });
    }
    if (autoCapture) {
      const ttlDays = autoCaptureTtlDays(await mem.readOptions());
      autoCaptureExpiresAt = flags["expires-at"]
        ? Number(flags["expires-at"])
        : Date.now() + ttlDays * 86400000;
      const gate = checkAutoCapture({
        text,
        kind: "note",
        priority: 4,
        scope: "project",
        ephemeral: true,
        maxTtlDays: ttlDays,
        expiresAt: autoCaptureExpiresAt,
        tags: [...new Set([...tags, AUTO_CAPTURE_TAG])],
      });
      if (!gate.ok) {
        out("add 拒绝：" + gate.code + " " + gate.reason);
        process.exit(1);
      }
    } else {
      const requested = flags.priority === undefined || flags.priority === "" ? undefined : Number(flags.priority);
      if (requested !== undefined && (!Number.isFinite(requested) || requested <= 1 || requested >= 5)) {
        out("add 拒绝：priority 只允许 P2–P4；P0/P1 走候选，P5/P6 走 capture。");
        process.exit(1);
      }
      // 1.5.12 B 方案：全局只留 P0——全局域写入非 P0 默认拒绝（显式 --allow-global-non-p0 才放行）。
      const addScope = flags.scope === "global" ? "global" : "project";
      if (isGlobalNonP0(addScope, requested) && flags["allow-global-non-p0"] !== true) {
        out("add 拒绝：" + GLOBAL_NON_P0_ERROR);
        process.exit(1);
      }
      const gate = checkMemoryWrite({
        text,
        kind: flags.kind || "note",
        tags,
        q1: q("q1"),
        q2: q("q2"),
        q3: q("q3"),
        allowRuleText: flags["p0-rule"] === true,
      });
      if (!gate.ok) {
        out("add 拒绝：" + gate.code + " " + gate.reason);
        process.exit(1);
      }
    }
    const payload = {
      text,
      kind: autoCapture ? "note" : flags.kind || "note",
      scope: autoCapture || flags.scope !== "global" ? "project" : "global",
      title: flags.title,
      tags: autoCapture ? [...new Set([...tags, AUTO_CAPTURE_TAG])] : tags,
      priority: autoCapture ? 4 : flags.priority === undefined || flags.priority === "" ? undefined : Number(flags.priority),
      source: typeof flags.source === "string" ? flags.source : autoCapture ? "auto-capture" : "cli",
      ephemeral: autoCapture ? true : flags.ephemeral === true,
      expiresAt: autoCapture
        ? autoCaptureExpiresAt
        : flags["expires-at"]
          ? Number(flags["expires-at"])
          : 0,
      // T304 P2-1：CLI 手动新增 kind=tool 默认普通记录；--tool-log 才写入工具流水审计（A 层+TTL）。
      ...(flags.kind === "tool" ? { toolLog: flags["tool-log"] === true } : {}),
    };
    // 默认快写：不装载快照、不等待向量；--sync 走完整事务并建向量。
    const r =
      flags.sync === true || flags.slow === true
        ? await mem.add({ ...payload, embed: true })
        : await mem.addFast({ ...payload, embed: flags.embed === true });
    if (!r.skipped) {
      cliAudit({
        type: "memory.add",
        action: flags.sync === true || flags.slow === true ? "add-sync" : "add-fast",
        count: 1,
        ids: [r.id],
        ok: true,
      });
    }
    if (flags.json) out(JSON.stringify(r));
    else if (r.skipped) out("已存在（幂等跳过）：" + r.id);
    else {
      out("已写入：" + r.id + "\n域：" + (r.record.scope === "global" ? "全局" : "项目") + "\n标题：" + r.record.title + "\n层：" + (r.record.layer || "M（默认）") + " · 到期：" + (r.record.expiresAt ? new Date(r.record.expiresAt).toLocaleString() : "—"));
      if (flags.conflict === true && flags["no-conflict"] !== true) {
        const pairs = (await findConflicts(mem, { threshold: 0.7, limit: 5 })).filter(
          (p) => p.a.id === r.id || p.b.id === r.id,
        );
        if (pairs.length) {
          out("\n注意：发现 " + pairs.length + " 条相似记忆，可能冲突：");
          for (const p of pairs) {
            const other = p.a.id === r.id ? p.b : p.a;
            out("  - " + other.id + " [" + other.scope + "] " + String(other.title || other.text).slice(0, 80));
            for (const c of conflictCommands(p)) out("    " + c);
          }
        }
      }
    }
  } else if (cmd === "search") {
    const cParse = parseConditionStringChecked(flags.condition || flags.where || "");
    if (!cParse.ok) { out(flags.json ? JSON.stringify({ ok: false, error: cParse.error, invalid: cParse.invalid }) : "条件无效：" + cParse.error + "（" + cParse.invalid + "）；可用键：layer,scope,kind,tag,status,title"); process.exit(2); }
    const cond = cParse.cond;
    const layerFlag = flags.layer !== undefined ? flags.layer : cond.layer;
    const layerCheck = parseLayerFilter(layerFlag);
    if (!layerCheck.ok) { out(flags.json ? JSON.stringify({ ok: false, error: "invalid-layer", invalid: layerCheck.invalid, allowed: layerLegend() }) : "分层条件无效：" + layerCheck.invalid + "；可用分层：" + layerLegend()); process.exit(2); }
    const query = positional.join(" ").trim();
    const r = await mem.search(query, { scope: flags.scope || cond.scope || "all", limit: Number(flags.limit) || 20, includeToolLog: flags["include-tool-log"] === true || !!(layerCheck.layers && layerCheck.layers.includes("A")) || (flags.kind || cond.kind) === "tool", layer: layerFlag, kind: flags.kind || cond.kind, tag: flags.tag || cond.tag, tags: cond.tags, status: flags.status || cond.status, disabled: cond.disabled, title: flags.title || cond.title, condScope: cond.scope });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.hits.length) out("没有命中（扫描 " + r.scanned + " 条）" + (r.note ? "，" + r.note : "") + (r.layerFilter ? "；分层筛选=" + layerLegend() : ""));
    else out("命中 " + r.hits.length + " 条：\n\n" + r.hits.map(fmtHit).join("\n"));
  } else if (cmd === "list") {
    const cParse = parseConditionStringChecked(flags.condition || flags.where || "");
    if (!cParse.ok) { out(flags.json ? JSON.stringify({ ok: false, error: cParse.error, invalid: cParse.invalid }) : "条件无效：" + cParse.error + "（" + cParse.invalid + "）；可用键：layer,scope,kind,tag,status,title"); process.exit(2); }
    const cond = cParse.cond;
    const layerFlag = flags.layer !== undefined ? flags.layer : cond.layer;
    const layerCheck = parseLayerFilter(layerFlag);
    if (!layerCheck.ok) { out(flags.json ? JSON.stringify({ ok: false, error: "invalid-layer", invalid: layerCheck.invalid, allowed: layerLegend() }) : "分层条件无效：" + layerCheck.invalid + "；可用分层：" + layerLegend()); process.exit(2); }
    const statusVal = flags.status || cond.status || "";
    const r = await mem.list({ scope: flags.scope || cond.scope || "all", limit: Number(flags.limit) || 20, includeToolLog: flags["include-tool-log"] === true || !!(layerCheck.layers && layerCheck.layers.includes("A")) || (flags.kind || cond.kind) === "tool", layer: layerFlag, kind: flags.kind || cond.kind, tag: flags.tag || cond.tag, tags: cond.tags, status: statusVal && !/^all$/i.test(statusVal) ? statusVal : undefined, disabled: cond.disabled, includeDisabled: /^all$/i.test(statusVal) || flags.includeDisabled === true, title: flags.title || cond.title, condScope: cond.scope });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else out("共 " + r.total + " 条（分层：v7 官方分类；旧 P0–P6 仅兼容别名；图例：" + layerLegend() + "），列出最近 " + r.items.length + " 条：\n\n" + r.items.map((rec, i) => fmtHit({ record: rec }, i)).join("\n"));
  } else if (cmd === "disable" || cmd === "enable") {
    // 1.5.13：全局清单“忽略（停用）/恢复启用”的 CLI 等价入口，与 GUI 同一 setDisabled + 审计。
    const wantDisabled = cmd === "disable";
    const ids = positional.filter((x) => typeof x === "string" && x.startsWith("mem:"));
    if (!ids.length) {
      out("用法：memory " + cmd + " <mem:id...>（" + (wantDisabled ? "忽略（停用）" : "恢复启用") + "；缺 id 退出码 2）");
      process.exitCode = 2;
    } else {
      const results = [];
      for (const id of ids) {
        const r = await mem.setDisabled(id, wantDisabled);
        results.push({ id, ok: !!r.ok, ...(r.ok ? { disabled: r.disabled === true } : { error: r.error || "setDisabled-failed" }) });
      }
      const okCount = results.filter((x) => x.ok).length;
      const ok = okCount === results.length;
      cliAudit({ type: wantDisabled ? "memory.disable" : "memory.enable", action: cmd, count: okCount, ids, ok });
      if (flags.json) out(JSON.stringify({ ok, results }));
      else if (ok) out((wantDisabled ? "已忽略（停用）：" : "已恢复启用：") + ids.join(", "));
      else out("处理失败：" + JSON.stringify(results));
      process.exitCode = ok ? 0 : 1;
    }
  } else if (cmd === "forget") {
    // 1.5.13：CLI 删除对齐 GUI——必须 --confirm（缺值退出码 2），删除前先生成部分备份并记审计，失败不删。
    const id = positional.find((x) => typeof x === "string" && x.startsWith("mem:")) || positional[0];
    if (!id) {
      out("用法：memory forget <mem:id> --confirm（删除前自动生成部分备份；缺值退出码 2）");
      process.exitCode = 2;
    } else if (flags.confirm !== true) {
      out("拒绝：删除需显式确认 --confirm（缺值/未带均不删除）；用法：memory forget <mem:id> --confirm");
      process.exitCode = 2;
    } else {
      const rec = await mem.store.get(id);
      if (!rec) {
        out(flags.json ? JSON.stringify({ ok: false, error: "找不到条目 " + id }) : "删除失败：找不到条目 " + id);
        process.exitCode = 1;
      } else {
        let backup = null;
        try {
          const { writePartialBackup } = await import("./backup.mjs");
          backup = writePartialBackup([rec], { operation: "cli.forget", projectName: rec.projectName || "" }, { dataDir: mem.dataDir });
        } catch (err) {
          backup = { ok: false, error: String((err && err.message) || err) };
        }
        if (!backup || backup.ok !== true) {
          out(flags.json ? JSON.stringify({ ok: false, error: "删除前备份失败，已取消删除", backup }) : "删除失败：删除前备份失败，已取消删除（" + ((backup && backup.error) || "unknown") + "）");
          process.exitCode = 1;
        } else {
          const r = await mem.forget(id);
          cliAudit({ type: "memory.delete", action: "forget", count: r.ok ? 1 : 0, ids: r.ok ? [r.id] : [], ok: !!r.ok, detail: "confirmedBy=user:cli；backup=" + String(backup.file || "") });
          out(flags.json ? JSON.stringify({ ...r, backup, confirmedBy: "user:cli" }) : r.ok ? "已删除 " + r.id + "（" + (r.scope === "global" ? "全局域" : "项目域") + "；已生成部分备份）" : "删除失败：" + r.error);
          if (!r.ok) process.exitCode = 1;
        }
      }
    }
  } else if (cmd === "stats") {
    const r = await mem.stats();
    if (flags.json) out(JSON.stringify(r, null, 2));
    else {
      out("项目域 = " + r.projectCount + " 条 | 全局域 = " + r.globalCount + " 条");
      const vecLabel = r.vecReady
        ? "ready（dim=512，已索引 " + r.vecIndexed + " 条）"
        : r.vecStatus === "failed"
          ? "failed（" + (r.vecError || "未知原因") + "；已索引 " + r.vecIndexed + " 条，已降级关键词）"
          : "lazy（首次检索时加载，已索引 " + r.vecIndexed + " 条）";
      out("可见条目 = " + r.visible + " | 向量 = " + vecLabel);
      out("分层分布（v7 官方；当前项目+全局可见，不含停用/过期） = " + LAYER_ORDER.map((l) => LAYERS[l].label + " " + ((r.layers && r.layers[l]) || 0)).join(" | "));
      out("kind 分布 = " + JSON.stringify(r.kinds));
      const ovKeys = r.overrides && typeof r.overrides === "object" ? Object.keys(r.overrides) : [];
      const ovText = ovKeys.length
        ? "（覆盖 " + ovKeys.map((k) => k + "=" + r.overrides[k]).join(", ") + "；默认值见 README）"
        : "（默认值）";
      out("参数 " + fmtParams(r.params) + ovText);
      out("项目 id = " + r.projectId + "（" + r.projectDir + "）");
      if (r.projectCount === 0) {
        out(
          "提示：本项目域 0 条（" + (r.projectRegistered ? "已登记" : "未登记") +
            "；绑定=" + (r.projectBound ? "是" : "否") +
            "；来源=" + (r.projectSource || "cwd") +
            "；autoCapture=" + (r.autoCapture || "off") +
            "）。可执行 memory projects bind --path <项目根> 或显式 memory add --scope project 写入。",
        );
        if (r.ancestorProject) {
          out(
            "提示：上级项目 " + (r.ancestorProject.projectName || r.ancestorProject.pid) + " 有 " + r.ancestorProject.count +
              " 条；当前未绑定，不继承/不自动注入上级记忆；可 bind 或从项目根进入。",
          );
        }
      } else {
        out(
          "项目状态：" + (r.projectRegistered ? "已登记" : "未登记") +
            "；绑定=" + (r.projectBound ? "是" : "否") +
            "；来源=" + (r.projectSource || "cwd") +
            "；autoCapture=" + (r.autoCapture || "off"),
        );
      }
      const f = r.files;
      const fileText = f && typeof f === "object"
        ? (f.journal || f.snapshot
          ? "journal=" + f.journal + " snapshot=" + f.snapshot
          : "shard=" + (f.shard || "-") + " meta=" + (f.meta || "-") + " state=" + (f.state || "-") + " wal=" + (f.wal || "-"))
        : "未知";
      out("文件：" + fileText);
      if (r.journal && r.journal.compactFailures > 0) {
        out("日志压缩失败 " + r.journal.compactFailures + " 次" + (r.journal.lastCompactError ? "（最近：" + r.journal.lastCompactError + "）" : ""));
      }
    }
  } else if (cmd === "cache-standard") {
    // 1.4.6：按上下文档位判定命中率（64k/128k/192k/262k/400k/1M 各有标准）。
    const { benchAll, benchAgent, formatLengthTable } = await import("./cache-length.mjs");
    const { LENGTH_STANDARD } = await import("./length-standard.mjs");
    const agent = typeof flags.agent === "string" ? flags.agent : "all";
    const limit = Number(flags.limit) || 5000;
    const result = agent === "all" ? await benchAll({ limit }) : { [agent]: await benchAgent(agent, { limit }) };
    if (flags.json) {
      out(JSON.stringify(result, null, 2));
    } else {
      out("分档标准（P50）：" + Object.entries(LENGTH_STANDARD).map(([k, v]) => "≤" + Number(k) / 1000 + "k=" + v).join("  "));
      out(formatLengthTable(result));
    }
    const fails = Object.values(result).filter((x) => x.ok && !x.judgement.pass);
    if (fails.length) process.exitCode = 2;
  } else if (cmd === "cache-audit") {
    const { auditCache } = await import("./cache-audit.mjs");
    let since = typeof flags.since === "string" ? flags.since : "";
    if (since === "last-tune") {
      const cfg = await mem.config({});
      const ts = cfg.cacheUpdatedAt || cfg.updatedAt;
      since = ts ? new Date(ts).toISOString() : "";
    }
    const r = await auditCache({
      agent: typeof flags.agent === "string" ? flags.agent : "all",
      db: flags.db,
      limit: Number(flags.limit) || 300,
      since,
    });
    try {
      const cfgNow = await mem.config({});
      const gm = Number(cfgNow && cfgNow.params && cfgNow.params.globalMax);
      if (Number.isFinite(gm) && gm > 2) {
        r.hints = (r.hints || []).concat(
          "globalMax=" + gm + " 高于 cache profile 默认 2；globalMax 只影响全局域检索候选数（注入条数由 contextMaxItems 决定），需完全对齐可执行 `memory tune --profile cache --apply`",
        );
      }
      const cm = Number(cfgNow && cfgNow.params && cfgNow.params.contextBudget);
      if (Number.isFinite(cm) && cm > 1000) {
        r.hints = (r.hints || []).concat(
          "contextBudget=" + cm + " 高于 cache profile 默认 1000；注入预算越大，未命中 token 越多",
        );
      }
    } catch {
      // 审计不因读配置失败而中断
    }
    if (flags.json) {
      out(JSON.stringify(r, null, 2));
    } else if (r.agent === "all") {
      const rows = ["opencode", "codex", "workbuddy", "pi", "loomy"].map((k) => r.agents[k]).filter(Boolean);
      out("目标：按 agent 上下文档位动态计算（见下方各行；JSON 见 targets；排除会话首轮冷启动与 >60s 间隔）\n");
      for (const a of rows) {
        if (!a.ok) {
          out(a.agent + "：不可用（" + a.error + "）");
          continue;
        }
        out(
          a.agent +
            "：" + (a.pass ? "达标" : "未达标") +
            (a.target != null ? "　目标≥" + a.target + "%" : "") +
            "　判定 " + a.judged + "%（" + (a.basis === "long12k" ? "≥12k 上下文" : "全部稳态") + "）" +
            "　稳态 " + a.steadyState + "%（" + a.steadyN + " 次）" +
            "　最近5次 " + a.recent5 + "%" +
            "　整体 " + a.overall + "%（" + a.recent + " 次）",
        );
        out("  主模型：" + (a.mainModel || "-") + " 命中 " + a.mainHit + "%" + (a.mainPass ? "（达标）" : "（未达标）"));
        if (a.reasons.length) out("  原因：" + a.reasons.join("；"));
        out("  建议：" + a.recommend.profile + " — " + a.recommend.reason);
      }
      out("\n总结：" + (r.pass ? "全部达标" : "存在未达标项"));
    } else if (!r.ok) {
      out(r.agent + "：不可用（" + r.error + "）");
    } else {
      out(
        r.agent + "：" + (r.pass ? "达标" : "未达标") +
          (r.target != null ? "　目标≥" + r.target + "%" : "") +
          "　判定 " + r.judged + "%（" + (r.basis === "long12k" ? "≥12k 上下文" : "全部稳态") + "）" +
          "　稳态 " + r.steadyState + "%（" + r.steadyN + " 次）" +
          "　最近5次 " + r.recent5 + "%" +
          "　整体 " + r.overall + "%（" + r.recent + " 次）",
      );
      out("模型：" + JSON.stringify(r.models));
      if (r.reasons.length) out("原因：" + r.reasons.join("；"));
      out("建议：" + r.recommend.profile + " — " + r.recommend.reason);
    }
    if (!flags.json && Array.isArray(r.hints) && r.hints.length) {
      out("\n提示：");
      for (const h of r.hints) out("  - " + h);
    }
    if (!r.ok) process.exitCode = 1;
    else if (r.pass === false) process.exitCode = 2;
  } else if (cmd === "tune") {
    const plan = hardwarePlan(typeof flags.profile === "string" ? flags.profile : "auto");
    // 1.4.6：按实际上下文长度选注入档位（P4 频率/条数/预算），避免小上下文背负大注入。
    const contextArg = typeof flags.context === "string" ? flags.context : "";
    if (contextArg) {
      const { profileFor } = await import("./length-standard.mjs");
      const lower = contextArg.toLowerCase();
      const n = Number(lower.replace(/k$/, "")) * (lower.endsWith("k") ? 1000 : 1);
      const prof = profileFor(Number.isFinite(n) && n > 0 ? n : 192000);
      plan.params = Object.assign({}, plan.params, {
        contextMaxItems: prof.contextMaxItems,
        contextBudget: prof.contextBudget,
        hookInjectEvery: prof.hookInjectEvery,
      });
      plan.context = prof;
    }
    const agent = typeof flags.agent === "string" ? flags.agent.trim().toLowerCase() : "";
    const current = await mem.config({ agent });
    const stored = agent
      ? (current.agents && current.agents[agent] && current.agents[agent].set) || {}
      : current.stored && typeof current.stored === "object"
        ? current.stored
        : {};
    const hasStored = Object.keys(stored).length > 0;
    let applied = null;
    if (flags.apply) {
      if (flags["if-empty"] && hasStored && !flags.force) {
        if (!flags.json) out("已有运行时覆盖，跳过自动调参（--force 可覆盖）：" + JSON.stringify(stored));
      } else {
        const r = await mem.config({ apply: plan.params, agent });
        applied = r.params;
      }
    }
    if (flags.json) {
      out(JSON.stringify({ profile: plan.profile, context: plan.context || null, agent: agent || null, hardware: plan.hardware, suggested: plan.params, stored, applied }, null, 2));
    } else {
      out("profile：" + plan.profile + (agent ? "　agent：" + agent : "") + "　硬件：CPU " + plan.hardware.cores + " 核 / 内存 " + plan.hardware.ramGB + " GB");
      if (plan.context) {
        out("上下文档位：" + plan.context.label + " → 条数 " + plan.context.contextMaxItems + " / 预算 " + plan.context.contextBudget + " / 注入间隔 " + plan.context.hookInjectEvery + "（P4 每 " + plan.context.p4Every + " 轮）");
      }
      out("建议参数：" + fmtParams(plan.params));
      if (applied) out("已应用：" + fmtParams(applied));
      else if (!flags.apply) out("（只预览；加 --apply 应用，--if-empty 仅在无覆盖时应用）");
    }
  } else if (cmd === "conflicts") {
    const pairs = await findConflicts(mem, {
      threshold: Number(flags.threshold) || 0.7,
      limit: Number(flags.limit) || 30,
    });
    if (flags.json) out(JSON.stringify(pairs, null, 2));
    else if (!pairs.length) out("没有发现相似记忆冲突（阈值 " + (Number(flags.threshold) || 0.7) + "）");
    else {
      out("发现 " + pairs.length + " 组疑似冲突（阈值 " + (Number(flags.threshold) || 0.7) + "）：\n");
      pairs.forEach((p, i) => {
        out(`${i + 1}. 相似度 ${(p.score * 100).toFixed(1)}%`);
        out(`   A ${p.a.id} [${p.a.scope}] ${String(p.a.title || p.a.text).slice(0, 80)}`);
        out(`   B ${p.b.id} [${p.b.scope}] ${String(p.b.title || p.b.text).slice(0, 80)}`);
        for (const c of conflictCommands(p)) out("   " + c);
        out("");
      });
    }
  } else if (cmd === "merge") {
    // 1.4.7：自动合并蒸馏。自动取最完整标题、去重合并正文，保留最高优先级/标签/refs。
    const ids = positional.filter((x) => typeof x === "string" && x.startsWith("mem:"));
    if (ids.length < 2) {
      out("至少选择 2 条 mem: 记忆：memory merge <id1> <id2> [...] [--dry-run] [--json]");
      process.exitCode = 1;
    } else {
      const r = await mem.mergeRecords(ids, {
        dryRun: flags["dry-run"] === true || flags.dry === true,
      });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("合并失败：" + r.error);
      else if (r.dry) out(`[dry] 将自动合并 ${r.remove.length} 条 → ${r.id}\n${r.record.title}\n${r.record.text}`);
      else out(`已自动合并 ${r.removed} 条 → ${r.id}\n${r.record.title}\n${r.record.text}`);
      cliAudit({ type: "memory.merge", action: r.dry ? "dry" : "merge", count: r.removed || 0, ids: r.id ? [r.id] : [], ok: !!r.ok });
      if (!r.ok) process.exitCode = 1;
    }
  } else if (cmd === "merge-similar") {
    // 1.4.7：自动找相似对，确认后逐组合并；默认只预览。
    const pairs = await findConflicts(mem, {
      threshold: Number(flags.threshold) || 0.7,
      limit: Number(flags.limit) || 30,
    });
    if (!pairs.length) out("没有发现可合并的相似记忆（阈值 " + (Number(flags.threshold) || 0.7) + "）");
    else if (flags.apply !== true) {
      out(`发现 ${pairs.length} 组相似记忆（默认只预览；加 --apply 合并）：`);
      for (const p of pairs) out(`- ${(p.score * 100).toFixed(1)}%  ${p.a.id}  <>  ${p.b.id}`);
    } else {
      const used = new Set();
      let merged = 0;
      const failed = [];
      for (const p of pairs) {
        if (used.has(p.a.id) || used.has(p.b.id)) continue;
        const r = await mem.mergeRecords([p.a.id, p.b.id], {});
        if (r.ok) {
          merged++;
          used.add(p.a.id);
          used.add(p.b.id);
        } else failed.push({ ids: [p.a.id, p.b.id], error: r.error });
      }
      out(`已合并 ${merged} 组相似记忆${failed.length ? "，失败 " + failed.length + " 组" : ""}`);
      if (failed.length) out(JSON.stringify(failed, null, 2));
      cliAudit({ type: "memory.merge", action: "merge-similar", count: merged, detail: "pairs=" + pairs.length });
    }
  } else if (cmd === "config") {
    const agent = typeof flags.agent === "string" ? flags.agent.trim().toLowerCase() : "";
    if (flags.clear) {
      const r = await mem.config({ clear: true, agent });
      cliAudit({ type: "config.update", action: "clear", detail: agent ? "agent=" + agent : "" });
      out(flags.json ? JSON.stringify(r) : "已恢复" + (agent ? " agent " + agent + " 的" : "") + "默认参数。\n" + fmtParams(r.params));
    } else if (flags.apply) {
      const apply = JSON.parse(String(flags.apply));
      const r = await mem.config({ apply, agent });
      cliAudit({ type: "config.update", action: "apply", count: r.applied ? r.applied.length : 0, detail: (agent ? "agent=" + agent + " " : "") + String(flags.apply).slice(0, 180) });
      if (flags.json) {
        out(JSON.stringify(r));
      } else {
        out((r.applied.length ? "已设置" + (agent ? "（agent=" + agent + "）" : "") + ": " + r.applied.join(", ") + "\n" : "") + (r.ignored.length ? "忽略未知: " + r.ignored.join(", ") + "\n" : "") + "当前生效：\n" + fmtParams(r.params));
      }
    } else {
      const r = await mem.config({ agent });
      if (flags.json) {
        out(JSON.stringify({ params: r.params, stored: r.stored, agents: r.agents, agent: r.agent, updatedAt: r.updatedAt, cacheUpdatedAt: r.cacheUpdatedAt, keys: r.keys }));
      } else {
        out("当前生效" + (agent ? "（agent=" + agent + "）" : "") + "：\n" + fmtParams(r.params));
        out("全局覆盖明细：" + JSON.stringify(r.stored));
        const agentKeys = r.agents && typeof r.agents === "object" ? Object.keys(r.agents) : [];
        if (agentKeys.length) out("按 agent 覆盖：" + agentKeys.map((k) => k + "=" + JSON.stringify(r.agents[k] && r.agents[k].set ? r.agents[k].set : {})).join("；"));
        out("可设置：" + r.keys.join(" / "));
      }
    }
  } else if (cmd === "import") {
    let sources = typeof flags.source === "string" ? flags.source.split(",").map((s) => s.trim()) : ["all"];
    const range = rangeOf({ mode: flags.mode, from: flags.from, to: flags.to });
    const scope = flags.scope === "global" ? "global" : flags.scope === "project" ? "project" : "all";
    const dryRun = flags["dry-run"] === true;
    let hUrl = typeof flags["hindsight-url"] === "string" ? flags["hindsight-url"] : "";
    let hBank = typeof flags.bank === "string" ? flags.bank : "";
    const wantHindsight = sources.includes("hindsight");
    const explicitHindsight = sources.includes("hindsight");
    let skipImport = false;

    if (wantHindsight && !hUrl) {
      const detected = detectHindsightConfig({
        hermesHome: typeof flags["hermes-home"] === "string" ? flags["hermes-home"] : "",
        home: flags.home || undefined,
      });
      if (detected) {
        hUrl = detected.url;
        if (!hBank && detected.bank) hBank = detected.bank;
        if (!flags.json) out("已从本机 Hermes 配置识别 Hindsight：" + detected.source);
      }
    }

    if (wantHindsight && !hUrl) {
      if (explicitHindsight) {
        out("未找到 Hindsight 地址：请加 --hindsight-url {url}，或用 --hermes-home {目录} 指向 Hermes 配置目录");
        process.exitCode = 1;
        skipImport = true;
      } else {
        sources = sources.filter((s) => s !== "hindsight");
      }
    }

    if (wantHindsight && hUrl && !skipImport) {
      try {
        const banks = await listHindsightBanks({ url: hUrl });
        if (flags["list-banks"] === true) {
          out("Hindsight bank 列表（" + hUrl + "）：");
          if (!banks.length) out("  （没有 bank）");
          for (const b of banks) out("  - " + b.id + "  facts=" + b.facts + "  last_write=" + b.lastWrite);
          out("选择后加 --bank {id}；留空时只有唯一 bank 才会自动使用");
          skipImport = true;
        } else if (hBank) {
          const hit = matchBank(banks, hBank);
          if (!hit) {
            out("找不到 bank \"" + hBank + "\"。可选：" + (banks.map((b) => b.id).join(", ") || "（无）"));
            process.exitCode = 1;
            skipImport = true;
          } else {
            hBank = hit.id || hit.bank_id;
          }
        } else if (banks.length === 1 && flags.yes === true) {
          hBank = banks[0].id;
          if (!flags.json) out("已按 --yes 选择唯一 bank：" + hBank);
        } else if (banks.length > 1) {
          out("Hindsight 有 " + banks.length + " 个 bank，必须显式指定：");
          for (const b of banks) out("  - " + b.id + "  facts=" + b.facts + "  last_write=" + b.lastWrite);
          out("先用 --list-banks 查看，再加 --bank {id} 重新运行");
          process.exitCode = 1;
          skipImport = true;
        } else if (banks.length === 1) {
          out("发现唯一 bank：" + banks[0].id + "。请确认后用 --bank " + banks[0].id + "（或加 --yes 自动选择）");
          process.exitCode = 1;
          skipImport = true;
        } else {
          out("Hindsight 没有可用 bank");
          process.exitCode = 1;
          skipImport = true;
        }
      } catch (err) {
        out("无法读取 Hindsight bank 列表：" + String(err && err.message ? err.message : err));
        if (explicitHindsight) process.exitCode = 1;
        else sources = sources.filter((s) => s !== "hindsight");
        skipImport = true;
      }
    }

    let stats = null;
    if (!skipImport) {
      const raw = await collectMemories({
        sources,
        home: flags.home || undefined,
        hindsightUrl: hUrl,
        hindsightBank: hBank,
      });
      stats = await importMemories(mem, raw, Object.assign({ scope, dryRun }, range));
      if (!dryRun && stats && stats.written) {
        cliAudit({ type: "memory.import", action: "import", count: stats.written, detail: "sources=" + sources.join(",") });
      }
    }
    if (skipImport) {
      // 已输出原因；不写入任何条目
    } else
    if (flags.json) {
      out(JSON.stringify(stats, null, 2));
    } else {
      out(
        (dryRun ? "[dry-run] 计划导入" : "导入完成") +
          "：源 " + sources.join(",") + " | 采集 " + stats.total + " 条 | 命中时间窗 " + stats.kept +
          " 条 | 新写入 " + stats.written + " | 重复跳过 " + stats.duplicates +
          " | 超时间窗跳过 " + stats.skippedRange + " | 作用域过滤跳过 " + stats.skippedScope,
      );
      out("按源：" + JSON.stringify(stats.bySource));
      out("按类型：" + JSON.stringify(stats.byKind) + " | 按作用域：" + JSON.stringify(stats.byScope));
      if (stats.samples.length) {
        out("样例：");
        for (const s of stats.samples) out("  - [" + s.source + "/" + s.kind + "/" + s.scope + "] " + s.title);
      }
    }
  } else if (cmd === "export") {
    const records = await mem.dumpAll();
    const outPath = typeof flags.out === "string" && flags.out ? flags.out : "memory-bundle.zip";
    const r = exportBundle(mem, outPath, records);
    out(flags.json ? JSON.stringify(r) : "已导出 " + r.records + " 条 → " + r.path + "（bundle v" + r.manifest.version + "）");
  } else if (cmd === "import-bundle") {
    const bundlePath = typeof flags.bundle === "string" ? flags.bundle : positional[0];
    if (!bundlePath) {
      out("import-bundle 失败：需要 --bundle <zip 路径>");
      process.exitCode = 1;
    } else {
      const parsed = readBundle(bundlePath);
      const withP0 = flags["without-p0"] !== true;
      const split = detectP0Records(parsed.records);
      const projects = (await mem.getMeta("meta:projects")) || {};
      const fallback = { id: mem.pid, name: (projects[mem.pid] && projects[mem.pid].projectName) || "" };
      const standard = sanitizeImportRecords(withP0 ? split.normal : parsed.records, { projects, fallback, mode: "standard" });
      const stats = { total: parsed.records.length, written: 0, duplicates: 0, skipped: standard.stats.invalid, p0: null };
      for (const r of standard.records) {
        const added = await mem.add({ text: r.text, title: r.title, kind: r.kind, scope: r.scope, tags: r.tags, ts: r.ts, priority: 4, source: "import" });
        if (added.skipped) stats.duplicates++;
        else stats.written++;
      }
      if (withP0 && split.p0.length) {
        const plan = await planP0Import(mem, split.p0);
        stats.p0 = await applyP0Plan(mem, plan);
      }
      cliAudit({ type: "memory.import", action: "import-bundle", count: stats.written, detail: "p0=" + (withP0 ? "on" : "off") });
      out(
        flags.json
          ? JSON.stringify({ manifest: parsed.manifest, stats }, null, 2)
          : "bundle 导入：共 " + stats.total + " 条 | 新写入 " + stats.written + " | 重复 " + stats.duplicates + " | 跳过无效 " + stats.skipped + (stats.p0 ? " | P0 生效 " + stats.p0.written + " | P0 待确认 " + stats.p0.pending : " | P0 关闭"),
      );
    }
  } else if (cmd === "backup") {
    if (flags.list === true) {
      const list = listBackups(flags["data-dir"]);
      if (flags.json) out(JSON.stringify(list, null, 2));
      else if (!list.length) out("暂无备份");
      else out(list.map((b) => `${b.kind}\t${b.name}\t${(b.size / 1024).toFixed(0)}KB`).join("\n"));
    } else {
      const r = await createBackup(mem, { kind: flags.kind, dataDir: flags["data-dir"] });
      cliAudit({ type: "backup.create", action: "backup", count: r.records, detail: r.kind + " → " + r.path });
      out(flags.json ? JSON.stringify(r) : `已备份 ${r.records} 条 → ${r.path}（${r.kind}，清理旧档 ${r.pruned} 个）`);
    }
  } else if (cmd === "rollback") {
    const { listRuntimeBackups, rollbackRuntime } = await import("./rollback.mjs");
    if (flags.list === true) {
      const list = listRuntimeBackups();
      if (flags.json) out(JSON.stringify(list, null, 2));
      else if (!list.length) out("暂无运行时备份");
      else out(list.map((b) => `${b.name}\t${b.version || "?"}\t${b.valid ? "ok" : "incomplete:" + (b.reason || "?")}`).join("\n"));
    } else {
      const r = rollbackRuntime({ backup: flags.to, runtime: flags.runtime });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("rollback 失败：" + r.error);
      else out(`已回滚到 ${r.backup}（版本 ${r.version}）→ ${r.runtime}`);
      if (!r.ok) process.exitCode = 1;
    }
  } else if (cmd === "restore") {
    const file = typeof flags.file === "string" ? flags.file : positional[0];
    if (!file) {
      out("restore 失败：需要 --file {备份路径}");
      process.exitCode = 1;
    } else {
      const r = await restoreBackup(mem, file, { yes: flags.yes === true });
      if (r.dryRun) {
        out(`[dry-run] 将恢复 ${r.records} 条（${r.manifest.kind}，${r.manifest.createdAt}）；确认请加 --yes`);
      } else {
        cliAudit({ type: "backup.restore", action: "restore", count: r.restored, detail: file });
        out(`已恢复 ${r.restored} 条（跳过 ${r.skipped}）；恢复前已自动做一次快照`);
      }
    }
  } else if (cmd === "coldread") {
    // 1.4.8 整改（T13）：冷读审计（只读会话库；口径与 tools/coldread-audit 相同）。
    const m = await import("./coldread.mjs");
    const days = Number(flags.days) || 30;
    const r = m.classify(m.readRows(m.defaultDbPath(), days));
    if (flags.json) out(JSON.stringify({ windowDays: days, ...r, events: r.events.slice(-30) }, null, 2));
    else {
      out("冷读审计（最近 " + days + " 天，只读）");
      out("  轮数 " + r.totals.n + " / 缓存命中率（非召回准确率） " + r.totals.hitPct + "%");
      out("  冷读 " + r.totals.cold + " 次；异常 " + r.totals.abnormal + " 次；上热下冷 " + r.totals.hotToCold + " 次；模型切换剔除 " + r.totals.modelSwitchCold + " 次");
    }
  } else if (cmd === "patrol") {
    // 1.5.5：agent 通道 = CLI 出任务、宿主 agent 审阅、CLI 收结果；零密钥。
    const cfgPath = patrolConfigPath(mem.dataDir);
    const cfg = readPatrolConfig(mem.dataDir);
    const sub = positional.shift() || "";
    const asJson = flags.json === true;
    const BOM_RE = new RegExp("^" + String.fromCharCode(0xfeff));
    const fail = (r, fallback) => {
      const code = String((r && r.code) || fallback || "PATROL_FAILED");
      const msg = String((r && r.error) || code);
      if (asJson) out(JSON.stringify({ ok: false, code, ...r }, null, 2));
      else out("巡检失败：" + code + " " + msg);
      process.exitCode = code === "PATROL_ARG_INVALID" || code === "PATROL_TASK_ID_INVALID" ? 2 : 1;
    };

    if (sub === "hosts") {
      const hosts = detectHosts(homedir(), process.cwd());
      if (asJson) out(JSON.stringify({ ok: true, hosts }, null, 2));
      else {
        out("宿主检测（模型来自各宿主配置/会话；不读取密钥）：");
        for (const h of hosts) {
          const st = h.detected ? (h.model ? h.model + "（" + h.source + "）" : "未读到模型") : "未检测到";
          out("- " + h.id + " " + h.label + "：" + st);
          if (h.detected) out("  配置：" + h.config);
        }
      }
    } else if (sub === "task") {
      const r = await prepareTask(mem, {
        limit: flags.limit,
        since: flags.since,
        kinds: flags.kinds,
        noP0: flags["no-p0"] === true,
        redact: flags.redact === true,
        host: flags.host,
        model: flags.model,
        reviewerProvider: flags["reviewer-provider"],
        projectDir: process.cwd(),
      });
      if (!r.ok) fail(r, "PATROL_TASK_FAILED");
      else if (asJson) {
        out(JSON.stringify({ ok: true, id: r.id, file: r.file, summary: r.summary, reviewer: r.reviewer, warnings: r.warnings, nextCommand: r.nextCommand }, null, 2));
      } else {
        out("巡检任务已生成：" + r.id);
        out("窗口：候选 " + r.summary.candidates + " 条 · P0 " + r.summary.p0 + " 条 · 待确认 " + r.summary.pendingP0 + " 条");
        out("审阅宿主：" + (r.reviewer.label || r.reviewer.host) + " · " + (r.reviewer.model || "未指定模型") + "（" + r.reviewer.source + "）");
        out("任务文件：" + r.file);
        out("敏感提示：" + (r.warnings.length ? r.warnings.length + " 处（只报字段，不显示内容）" : "未发现"));
        out("");
        out("交给宿主 agent（用你自己的模型，不需要任何密钥）：");
        out("  1. 读取上面的任务文件，按 instructions 审阅 candidates。");
        out("  2. 输出 findings JSON，必须包含 reviewedIds（覆盖全部候选）。");
        out("  3. 执行：" + r.nextCommand);
      }
    } else if (sub === "list") {
      const r = listTasks(mem.dataDir);
      if (asJson) out(JSON.stringify(r, null, 2));
      else if (!r.tasks.length) out("暂无巡检任务");
      else {
        out("巡检任务（新→旧）：");
        for (const t of r.tasks) {
          out("- " + t.id + "  " + t.status + (t.recoverable ? "（可恢复）" : "") + "  " + t.createdAt + "  候选 " + String((t.summary && t.summary.candidates) || 0));
        }
      }
    } else if (sub === "show") {
      const id = positional.shift() || "";
      const r = readTask(mem.dataDir, id);
      if (!r.ok) fail(r, "PATROL_TASK_NOT_FOUND");
      else {
        const listed = listTasks(mem.dataDir).tasks.find((x) => x.id === id);
        const status = listed ? listed.status : "pending";
        if (asJson) out(JSON.stringify({ ok: true, status, task: r.task, file: r.file }, null, 2));
        else {
          out("任务：" + r.task.id + "  状态：" + status);
          out("文件：" + r.file);
          out(JSON.stringify(r.task, null, 2));
        }
      }
    } else if (sub === "submit") {
      const id = positional.shift() || "";
      let payload = null;
      let argError = null;
      try {
        if (typeof flags.file === "string" && flags.file) {
          payload = JSON.parse(readFileSync(flags.file, "utf8").replace(BOM_RE, ""));
        } else if (flags.stdin === true) {
          payload = JSON.parse(readFileSync(0, "utf8").replace(BOM_RE, ""));
        } else {
          argError = { code: "PATROL_ARG_INVALID", error: "需要 --file <path> 或 --stdin" };
        }
      } catch (e) {
        argError = { code: "PATROL_FINDINGS_INVALID", error: "findings JSON 解析失败：" + String((e && e.message) || e) };
      }
      if (argError) {
        fail(argError);
      } else {
        const r = submitFindings(mem.dataDir, id, payload, {
          force: flags.force === true,
          allowPartial: flags["allow-partial"] === true,
        });
        if (!r.ok) fail(r, "PATROL_SUBMIT_FAILED");
        else if (asJson) {
          out(JSON.stringify({ ok: true, taskId: id, report: r.report, coverage: r.result.coverage, stats: r.result.stats }, null, 2));
        } else {
          out("已提交：" + id);
          out("覆盖率：" + r.result.coverage.reviewed + "/" + r.result.coverage.total + "（" + r.result.coverage.pct + "%）" + (r.result.coverage.partial ? " · 覆盖不完整" : ""));
          out("结果：" + r.result.stats.total + " 项（high " + r.result.stats.high + " / medium " + r.result.stats.medium + " / low " + r.result.stats.low + "）");
          out("报告：" + r.report);
        }
      }
    } else if (sub === "result") {
      const id = positional.shift() || "";
      const r = readResult(mem.dataDir, id);
      if (!r.ok) fail(r, "PATROL_RESULT_NOT_FOUND");
      else if (asJson) out(JSON.stringify({ ok: true, recovered: r.recovered, result: r.result, file: r.file }, null, 2));
      else {
        if (r.recovered) out("提示：主结果缺失，已从 prev 恢复（保留 prev 审计副本）");
        out(JSON.stringify(r.result, null, 2));
      }
    } else if (sub === "report") {
      const id = positional.shift() || "";
      const r = writeReport(mem.dataDir, id, { out: flags.out, force: flags.force === true });
      if (!r.ok) fail(r, "PATROL_REPORT_WRITE_FAILED");
      else if (asJson) out(JSON.stringify({ ok: true, file: r.file }, null, 2));
      else if (flags.out) out("报告已写入：" + r.file);
      else out(r.markdown);
    } else if (sub === "stop") {
      const id = positional.shift() || "";
      const r = stopTask(mem.dataDir, id);
      if (!r.ok) fail(r, "PATROL_STOP_FAILED");
      else if (asJson) out(JSON.stringify({ ok: true, id, already: r.already === true }, null, 2));
      else out(r.already ? "任务已是停止状态：" + id : "任务已停止：" + id);
    } else if (sub === "delete") {
      const id = positional.shift() || "";
      const r = deleteTask(mem.dataDir, id, { yes: flags.yes === true });
      if (!r.ok) fail(r, "PATROL_DELETE_FAILED");
      else if (asJson) out(JSON.stringify(r, null, 2));
      else out("任务已删除：" + id + "（删除 " + r.deleted + " 个文件）");
    } else if (sub === "prune") {
      const r = pruneTasks(mem.dataDir, { keep: flags.keep, yes: flags.yes === true });
      if (!r.ok) fail(r, "PATROL_PRUNE_FAILED");
      else if (asJson) out(JSON.stringify(r, null, 2));
      else {
        out((r.dryRun ? "dry-run：将删除 " : "已删除 ") + r.tasks.length + " 个任务、" + r.files.length + " 个文件（实际删除 " + r.deleted + "）");
        for (const f of r.files) out("- " + f);
        if (r.dryRun) out("确认删除请加 --yes");
      }
    } else {
      const patch = {};
      if (flags.enable === true) patch.enabled = true;
      if (flags.disable === true) patch.enabled = false;
      if (typeof flags.provider === "string") patch.provider = flags.provider;
      if (typeof flags.host === "string") patch.host = flags.host;
      if (typeof flags.model === "string") patch.model = flags.model;
      if (typeof flags["reviewer-provider"] === "string") patch.reviewerProvider = flags["reviewer-provider"];
      if (typeof flags.mode === "string") patch.mode = flags.mode;
      if (Object.keys(patch).length) {
        const saved = savePatrolConfig(mem.dataDir, patch);
        if (!saved.ok) {
          out("patrol 配置失败：" + saved.code);
          process.exitCode = 1;
        } else {
          out("patrol 配置已保存：" + cfgPath);
          out(JSON.stringify(saved.config, null, 2));
        }
      } else if (flags.run === true) {
        const r = await runPatrol({
          root: process.cwd(),
          config: cfg,
        });
        if (flags.json) out(JSON.stringify(r, null, 2));
        else {
          out("巡检：" + r.code + (r.skipped ? "（未启用）" : "") + "，发现 " + r.findings.length + " 项");
          if (r.nextCommand) out("下一步：" + r.nextCommand);
          for (const f of r.findings) out("- " + (f.code || "FINDING") + " " + (f.detail || ""));
        }
        if (!r.ok) process.exitCode = 1;
      } else {
        out("patrol 配置：" + cfgPath);
        out(JSON.stringify(cfg, null, 2));
        out("巡检：让宿主 agent 用自身模型审阅最近记忆，找重复、矛盾、过期、项目归属错误、格式问题。");
        out("只读报告，不自动改记忆/P0/P1；不调用外部 API，不读密钥。");
        out("范围：--since 7d、--kinds fact,user,tool,note、--limit 1–50（默认 30）；findings 0–500，任务 ≤512KB。");
        out("频率：手动生成，无内置定时；定期请用系统计划任务执行 patrol task，审阅仍由宿主 agent 完成。");
        out("用法：");
        out("  memory patrol hosts [--json]");
        out("  memory patrol task [--limit 30] [--since 7d] [--kinds fact,user] [--no-p0] [--redact] [--host codex] [--model <id>] [--reviewer-provider <id>] [--json]");
        out("  memory patrol list [--json]");
        out("  memory patrol show <id> [--json]");
        out("  memory patrol submit <id> --file <findings.json> [--force] [--allow-partial] [--json]");
        out("  memory patrol result <id> [--json]");
        out("  memory patrol report <id> [--out <path>] [--force] [--json]");
        out("  memory patrol stop <id> [--json]");
        out("  memory patrol delete <id> --yes [--json]");
        out("  memory patrol prune [--keep 200] [--yes] [--json]");
        out("  memory patrol --enable --provider agent | --disable | --run --json");
      }
    }
  } else if (cmd === "ledger") {
    const sub = positional.shift() || "scan";
    const ledger = await import("./ledger.mjs");
    const base = { project: flags.project, actor: flags.actor };
    let r;
    if (sub === "scan") {
      r = ledger.ledgerScan(base);
    } else if (sub === "snapshot") {
      r = ledger.ledgerSnapshot(base);
    } else if (sub === "query") {
      r = ledger.ledgerQuery({ ...base, keyword: flags.keyword, type: flags.type, validity: flags.validity, history: flags.history === true, limit: flags.limit });
    } else if (sub === "json") {
      r = flags.check === true ? ledger.ledgerCheckJson(base) : ledger.ledgerJson(base);
    } else if (sub === "check-json") {
      r = ledger.ledgerCheckJson(base);
    } else if (sub === "add") {
      r = ledger.ledgerAdd({
        ...base,
        row: {
          name: flags.name,
          type: flags["asset-type"] || flags.type,
          position: flags.position || flags.path,
          desc: flags.desc,
          fn: flags.fn,
          keywords: flags.keywords,
          validity: flags.validity,
          version: flags.version,
          note: flags.note,
        },
        reason: flags.reason,
      });
    } else if (sub === "move") {
      r = ledger.ledgerMove({ ...base, seq: flags.seq || positional[0], to: flags.to, reason: flags.reason });
    } else if (sub === "delete") {
      r = ledger.ledgerDelete({ ...base, seq: flags.seq || positional[0], reason: flags.reason, validity: flags.validity || "历史归档" });
    } else if (sub === "archive") {
      r = ledger.ledgerArchive({ ...base, version: flags.version, apply: flags.apply === true, dryRun: flags["dry-run"] === true, exclude: flags.exclude, kind: flags.kind || "all" });
    } else {
      r = { ok: false, error: "未知 ledger 子命令：" + sub };
    }
    if (flags.json) {
      out(JSON.stringify(r, null, 2));
    } else if (!r.ok) {
      out("台账 " + sub + "：FAIL " + (r.error || (r.errors || []).join("; ")));
    } else if (sub === "scan") {
      out("项目：" + r.project);
      out("文件 " + r.files + "  已登记 " + r.registered + "  bundle " + r.bundles);
      out("漏登 " + r.missing.length + "  幽灵 " + r.ghosts.length + "  疑似移动 " + r.moved.length + "  重复位置 " + r.duplicate.length);
      for (const m of r.missing) out("  MISS " + m);
      for (const g of r.ghosts) out("  GHOST " + g);
      for (const d of r.duplicate) out("  DUP " + d.path + " :: " + d.seqs.join(","));
    } else if (sub === "snapshot") {
      out("快照：" + r.archive + "  sha256=" + r.hash + "  " + r.bytes + " bytes");
    } else if (sub === "query") {
      out("共 " + r.total + " 条");
      for (const row of r.rows) out(row["序号"] + "  " + row["有效性"] + "  " + row["资产类型"] + "  " + row["位置"] + "  " + row["资产名称"]);
    } else if (sub === "archive") {
      out(r.dryRun ? "归档预演（未移动）：" : "归档完成：");
      for (const item of r.moved || r.plan || []) out("  " + item.from + " -> " + item.to);
      for (const c of r.changed || []) out("  台账 " + c.seq + " -> " + c.to);
    } else if (sub === "json" || sub === "check-json") {
      out(flags.check === true || sub === "check-json" ? (r.ok ? "台账 JSON 一致（" + r.rows + " 行）" : "台账 JSON 不一致：" + r.problems.join("; ")) : "已生成 " + r.file + "（" + r.rows + " 行 / " + r.changes + " 条变更）");
    } else if (sub === "add") {
      out("已登记 " + r.seq + "  " + r.row["位置"]);
    } else if (sub === "move") {
      out("已移动 " + r.seq + "：" + r.from + " -> " + r.to);
    } else if (sub === "delete") {
      out("已归档/删除 " + r.seq + "：有效性=" + r.validity);
    }
    process.exit(r.ok ? 0 : 2);
  } else if (cmd === "governance") {
    const sub = positional.shift() || "check";
    const project = flags.project || process.cwd();
    const version = flags.version || undefined;
    let result;
    if (sub === "init") {
      const rootFiles = flags["root-files"]
        ? String(flags["root-files"]).split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const baseline = { file: flags["baseline-file"], hash: flags["baseline-hash"] };
      result = flags.subproject
        ? governanceInitSubproject({ parent: project, slug: String(flags.subproject), name: flags.name, version, baseline, rootFiles })
        : governanceInit({ project, name: flags.name, version, baseline, adopt: flags.adopt === true, rootFiles });
    } else if (sub === "consistency") {
      const { runConsistency } = await import("./consistency.mjs");
      const r = runConsistency(project, {
        packageDir: typeof flags.package === "string" ? flags.package : "",
        runtimeDir: typeof flags.runtime === "string" ? flags.runtime : "",
        release: flags.release === true,
      });
      result = {
        ok: r.ok,
        version: r.version,
        actions: r.results.filter((x) => x.ok).map((x) => "PASS " + x.name),
        errors: r.failed.map((x) => x.name + "：期望 " + x.expected + "，实际 " + x.actual),
        details: r.results,
      };
    } else if (sub === "check") {
      result = governanceCheck({ project, version, coverage: flags["no-coverage"] !== true, verbose: flags.verbose === true });
      try {
        const manifestFile = join(project, "docs", "consistency.json");
        if (flags["no-consistency"] !== true && existsSync(manifestFile)) {
          const { runConsistency } = await import("./consistency.mjs");
          const c = runConsistency(project, {
            packageDir: typeof flags.package === "string" ? flags.package : "",
            runtimeDir: typeof flags.runtime === "string" ? flags.runtime : "",
            release: flags.release === true,
          });
          result.details = c.results;
          if (!c.ok) {
            result.ok = false;
            result.errors = [...(result.errors || []), ...c.failed.map((x) => "一致性 " + x.name + "：期望 " + x.expected + "，实际 " + x.actual)];
          }
        }
      } catch (err) {
        result.ok = false;
        result.errors = [...(result.errors || []), "一致性检查异常：" + String((err && err.message) || err)];
      }
    } else if (sub === "sync") {
      let change = {};
      try {
        change = flags.change ? JSON.parse(readFileSync(flags.change, "utf8")) : {};
      } catch (err) {
        result = { ok: false, errors: ["manifest 读取失败：" + String(err && err.message ? err.message : err)] };
      }
      if (!result) result = governanceSync({ project, change, version });
    } else if (sub === "classify") {
      const cliProject = typeof flags.project === "string" && flags.project ? flags.project : undefined;
      const rootFiles = cliProject && existsSync(join(cliProject, "governance.json")) ? readGovernanceConfig(cliProject).rootFiles : undefined;
      const classified = classifyPath(flags.path || positional[0] || "", rootFiles, { project: cliProject });
      const strict = flags.strict === true;
      const okClassified = Boolean(classified.target) || classified.target === "subproject";
      result = { ok: okClassified, strict, ...classified, errors: okClassified ? [] : [classified.reason] };
    } else if (sub === "upgrade") {
      const { upgradeAgents } = await import("./governance-upgrade.mjs");
      result = upgradeAgents({ project, apply: flags.apply === true, version, migrateConfig: flags["migrate-config"] === true });
    } else {
      result = { ok: false, errors: ["未知 governance 子命令：" + sub] };
    }
    if (flags.json) {
      out(JSON.stringify(result, null, 2));
    } else if (sub === "classify") {
      out((result.target || "(需人工决定)") + "  :: " + (result.reason || ""));
      if (Array.isArray(result.candidates) && result.candidates.length) out("候选：" + result.candidates.join(", "));
      if (Array.isArray(result.warnings) && result.warnings.length) for (const w of result.warnings) out("警告：" + w);
    } else {
      out("治理 " + sub + "：" + (result.ok ? "PASS" : "FAIL"));
      for (const a of result.actions || []) out("  " + a);
      for (const e of result.errors || []) out("  错误：" + e);
      for (const w of result.warnings || []) out("  警告：" + w);
    }
    const exitCode = result.ok
      ? (sub === "classify" && flags.strict === true && result.mismatch === true ? 4 : 0)
      : (sub === "classify" ? 3 : 2);
    process.exit(exitCode);
  } else if (cmd === "mcp") {
    // 1.5.9：MCP 插件管理
    const sub = positional.shift() || "list";
    const { listPlugins, detectPlugin, installPlugin, adoptPlugin, rollbackPlugin, probePlugin, pluginCapabilities, readPluginLog, inspectReservedPlugin, setAgents, setAutostart, setGlobalEnabled, startPlugin, stopPlugin, pausePlugin, resumePlugin, uninstallPlugin, togglePlugin, updatePlugin, refreshPlugins, filterPlugins, readRegistry } = await import("./mcp-plugins.mjs");
    const dd = resolveDataDir(flags["data-dir"]);
    let r;
    if (sub === "test") {
      const target = typeof flags.id === "string" ? flags.id : (typeof flags.path === "string" ? flags.path : positional[0] || "");
      const isPath = flags.path !== undefined || (!!target && existsSync(target));
      const suites = typeof flags.suites === "string" ? flags.suites.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const mod = await import("./mcp-conformance.mjs");
      try {
        // R2：CLI 本地签发一次性票据并走同一提交闸门（验签/confirm/作用域/审计 fail-closed/一次性/报告落盘）。
        const tok = mod.issueTestToken(dd, { pluginId: isPath ? "" : target, path: isPath ? target : "" });
        if (!tok.ok) r = tok;
        else {
          const sub2 = await mod.submitMcpTestWithToken({
            dataDir: dd,
            token: tok.testToken,
            local: true,
            agent: "cli",
            body: {
              pluginId: isPath ? "" : target,
              path: isPath ? target : "",
              suites,
              dryRun: flags["dry-run"] !== false,
              confirm: flags.yes === true || flags.confirm === true,
              legacy: flags.legacy === true ? true : undefined,
            },
          });
          r = sub2 && sub2.body ? sub2.body : { ok: false, code: "test-submit-failed", error: "测试提交未返回报告" };
        }
      } catch (e) {
        r = { ok: false, code: "internal-error", error: String((e && e.message) || e) };
      }
    } else if (sub === "test-token") {
      const target = typeof flags.id === "string" ? flags.id : (typeof flags.path === "string" ? flags.path : positional[0] || "");
      const isPath = flags.path !== undefined || (!!target && existsSync(target));
      const mod = await import("./mcp-conformance.mjs");
      try {
        r = mod.issueTestToken(dd, { ttlSec: flags.ttl !== undefined ? Number(flags.ttl) : undefined, pluginId: isPath ? "" : target, path: isPath ? target : "" });
      } catch (e) {
        r = { ok: false, code: "test-token-issue-failed", error: String((e && e.message) || e) };
      }
    } else if (sub === "reconcile") {
      try {
        const mod = await import("./mcp-plugins.mjs");
        r = await mod.reconcilePlugins(dd, { home: homedir() });
      } catch (e) { r = { ok: false, code: "reconcile-failed", error: String((e && e.message) || e) }; }
    } else if (sub === "revalidate") {
      const id = flags.id || positional[0] || "";
      if (!id) r = { ok: false, code: "param", error: "revalidate 需要插件 id" };
      else if (flags.yes !== true && flags.confirm !== true) r = { ok: false, code: "param", error: "重新校验需要 --yes（确认重签准入票据）" };
      else {
        try {
          const mod = await import("./mcp-plugins.mjs");
          r = await mod.revalidateAdmission(dd, id);
        } catch (e) { r = { ok: false, code: "revalidate-failed", error: String((e && e.message) || e) }; r.id = id; }
      }
    } else if (sub === "validate") {
      try {
        const adm = await import("./mcp-admission.mjs");
        const target = typeof flags.dir === "string" ? flags.dir : (typeof flags.path === "string" ? flags.path : positional[0] || "");
        const asPath = flags.dir !== undefined || flags.path !== undefined || (!!target && existsSync(target));
        r = adm.validatePluginStatic(dd, { ...(asPath ? { path: target } : { id: target }), profile: flags.profile, tier: flags.tier, legacy: flags.legacy === true, legacyIdentity: flags["legacy-identity"] === true, sourceDigest: typeof flags["source-digest"] === "string" ? flags["source-digest"] : undefined });
        if (!r.ok) r.code = (r.blockers[0] && r.blockers[0].code) || "admission-failed";
      } catch (e) { r = { ok: false, code: "validate-failed", error: String((e && e.message) || e) }; }
    } else if (sub === "admit") {
      try {
        const adm = await import("./mcp-admission.mjs");
        const target = typeof flags.dir === "string" ? flags.dir : (typeof flags.path === "string" ? flags.path : (flags.id ? String(flags.id) : positional[0] || ""));
        const asPath = flags.dir !== undefined || flags.path !== undefined || (!!target && existsSync(target));
        const profile = flags.profile || "official";
        r = adm.admitPlugin(dd, {
          ...(asPath ? { path: target } : { id: target }),
          profile, tier: flags.tier,
          confirm: flags.yes === true || flags.confirm === true,
          confirmL3: flags["confirm-l3"] === true,
          dryRun: flags["dry-run"] === true || flags.dryRun === true,
          legacyIdentity: flags["legacy-identity"] === true,
          legacy: flags.legacy === true,
          ttlMs: flags.ttl !== undefined ? Number(flags.ttl) * 1000 : undefined,
          sourceDigest: typeof flags["source-digest"] === "string" ? flags["source-digest"] : undefined,
          actor: process.stdin && process.stdin.isTTY ? "cli-user" : "cli-api",
        });
      } catch (e) { r = { ok: false, code: "admit-failed", error: String((e && e.message) || e) }; }
    } else if (sub === "tools") {
      try {
        const adm = await import("./mcp-admission.mjs");
        r = await adm.listToolsSummary(dd, flags.id || positional[0] || "");
      } catch (e) { r = { ok: false, code: "tools-failed", error: String((e && e.message) || e) }; }
    } else if (sub === "ticket") {
      try {
        const adm = await import("./mcp-admission.mjs");
        const act = positional.shift() || "list";
        const id = flags.id || positional[0] || "";
        if (act === "revoke") {
          if (flags.yes !== true) r = { ok: false, code: "confirm-required", error: "吊销票据需要 --yes" };
          else r = adm.revokeTicket(dd, id, { confirm: true, actor: "cli-user" });
        } else if (act === "show") r = { ok: true, id, ticket: adm.latestTicket(dd, id), tickets: adm.listTickets(dd, { id }) };
        else r = { ok: true, id, tickets: adm.listTickets(dd, { id }) };
      } catch (e) { r = { ok: false, code: "ticket-failed", error: String((e && e.message) || e) }; }
    } else if (sub === "pause") {
      const id = flags.id || positional[0] || "";
      if (flags.yes !== true) r = { ok: false, code: "confirm-required", error: "暂停需要 --yes" };
      else r = await pausePlugin(dd, id, { home: homedir() });
    } else if (sub === "resume") {
      const id = flags.id || positional[0] || "";
      if (flags.yes !== true) r = { ok: false, code: "confirm-required", error: "恢复需要 --yes" };
      else r = await resumePlugin(dd, id, { home: homedir() });
    } else if (sub === "upgrade") {
      const target = typeof flags.dir === "string" ? flags.dir : (typeof flags.path === "string" ? flags.path : positional[0] || "");
      const dryRun = flags["dry-run"] === true;
      if (!target) r = { ok: false, code: "param", error: "upgrade 需要目标目录或插件 id" };
      else if (!dryRun && flags.yes !== true) r = { ok: false, code: "confirm-required", error: "升级需要 --yes" };
      else r = await installPlugin(dd, target, { home: homedir(), dryRun, confirmed: flags.yes === true, force: true, actor: process.stdin && process.stdin.isTTY ? "cli-user" : "cli-api", confirmL3: flags["confirm-l3"] === true, runInstaller: flags["no-run-installer"] === true ? false : true, noRunInstaller: flags["no-run-installer"] === true, profile: typeof flags.profile === "string" ? flags.profile : undefined });
    } else if (sub === "ops") {
      try {
        const mod = await import("./mcp-plugins.mjs");
        r = { ok: true, items: mod.readMcpOps(dd, flags.limit !== undefined ? Number(flags.limit) : 100) };
      } catch (e) { r = { ok: false, code: "ops-failed", error: String((e && e.message) || e) }; }
    } else if (sub === "capabilities") {
      r = pluginCapabilities(dd);
    } else if (sub === "log") {
      r = readPluginLog(dd, { lines: flags.lines !== undefined ? Number(flags.lines) : 120 });
    } else if (sub === "probe") {
      const id = flags.id || positional[0] || "";
      if (!id) r = { ok: false, code: "param", error: "probe 需要插件 id" };
      else {
        try {
          r = await probePlugin(dd, id, { deep: flags.deep === true || flags.deep === "true", timeoutMs: flags["probe-timeout"] ? Number(flags["probe-timeout"]) : undefined });
        } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
        r.id = r.id || id;
      }
    } else if (sub === "rollback") {
      const id = flags.id || positional[0] || "";
      const dryRun = flags["dry-run"] === true;
      if (!id) r = { ok: false, code: "param", error: "rollback 需要插件 id" };
      else if (!dryRun && flags.yes !== true) r = { ok: false, code: "param", error: "回滚需要 --yes（确认停止并交换版本）" };
      else {
        try {
          r = await rollbackPlugin(dd, id, { home: homedir(), dryRun, restoreConfig: flags["restore-config"] === true, confirmed: flags.yes === true });
        } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
        r.id = r.id || id;
      }
    } else if (sub === "inspect") {
      try {
        let port;
        if (flags.port !== undefined && flags.port !== true && flags.port !== "") port = Number(flags.port);
        if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) r = { ok: false, code: "param", error: "port 必须为 1–65535 的整数" };
        else r = await inspectReservedPlugin(dd, { home: homedir(), ...(port !== undefined ? { port } : {}) });
      } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    } else if (sub === "latest") {
      const repo = String(flags.repo || "Chenxg-2024/plugin-glm");
      try {
        const gh = await import("./mcp-github.mjs");
        const v = await gh.fetchLatestRelease(repo, { refresh: flags.refresh === true });
        const installed = readRegistry(dd).plugins["plugin-glm"];
        const latestV = gh.normalizeTagVersion(v.tag);
        const cmp = installed ? gh.compareVersions(latestV, installed.version) : 1;
        r = {
          ok: true,
          repo: v.repo,
          latest: { tag: v.tag, name: v.name, publishedAt: v.publishedAt, source: v.source, releaseUrl: v.releaseUrl },
          installed: { id: "plugin-glm", version: installed ? installed.version : "" },
          updateAvailable: cmp > 0,
          downgradeBlocked: cmp < 0,
          code: "",
        };
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e), code: String((e && e.code) || "") };
      }
    } else if (sub === "list" || sub === "status") {
      if (flags.refresh === true) r = await refreshPlugins(dd, {});
      const all = listPlugins(dd, { home: homedir() });
      const items = filterPlugins(all.items, {
        q: flags.query || flags.q || "",
        status: flags.status || "all",
        running: flags.running || "all",
        transport: flags.transport || "all",
      });
      r = { ...(r && r.ok ? r : {}), ...all, items, total: all.items.length };
    } else if (sub === "refresh") {
      r = await refreshPlugins(dd, {});
    } else if (sub === "toggle") {
      r = await togglePlugin(dd, flags.id || positional[0] || "", flags.on === true || flags.enabled === true, { home: homedir() });
    } else if (sub === "edit") {
      const patch = {};
      if (flags.name !== undefined) patch.displayName = flags.name;
      if (flags.description !== undefined) patch.description = flags.description;
      if (flags.autostart !== undefined) patch.autostart = flags.autostart === true || flags.autostart === "on";
      if (typeof flags.agents === "string") {
        patch.agents = {};
        for (const a of flags.agents.split(",").map((s) => s.trim()).filter(Boolean)) patch.agents[a] = true;
      }
      r = await updatePlugin(dd, flags.id || positional[0] || "", patch, { home: homedir() });
    } else if (sub === "detect") {
      try { r = { ok: true, detected: detectPlugin(flags.dir || positional[0] || "") }; }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    } else if (sub === "install" || sub === "adopt") {
      const dryRun = flags["dry-run"] === true;
      const agentsList = typeof flags.agents === "string" ? flags.agents.split(",").map((s) => s.trim()).filter(Boolean) : [];
      if (sub === "install" && flags.github) {
        if (flags.dir || positional[0]) r = { ok: false, code: "param", error: "--github 与 --dir/位置参数互斥" };
        else if (!dryRun && flags.yes !== true) r = { ok: false, code: "param", error: "GitHub 安装需要 --yes（确认下载与 installer）" };
        else {
          try {
            const gh = await import("./mcp-github.mjs");
            const repo = String(flags.github);
            const agents = agentsList.length ? agentsList : ["opencode"];
            const installed = readRegistry(dd).plugins["plugin-glm"];
            const latest = await gh.fetchLatestRelease(repo, { refresh: false });
            const latestV = gh.normalizeTagVersion(latest.tag);
            if (installed && gh.compareVersions(latestV, installed.version) < 0 && flags["allow-downgrade"] !== true) {
              r = { ok: false, code: "param", error: "latest 低于已安装版本 " + installed.version + "，需 --allow-downgrade" };
            } else {
              r = await gh.installLatestPlugin(dd, repo, {
                home: homedir(),
                agents,
                autostart: flags.autostart === true || flags.autostart === "on",
                force: flags.force === true,
                confirmed: flags.yes === true,
                dryRun,
                allowZipball: flags["allow-zipball"] === true,
                runInstaller: flags["no-run-installer"] === true ? false : true,
                expectedHash: typeof flags.sha256 === "string" ? flags.sha256 : "",
                noRunInstaller: flags["no-run-installer"] === true,
              });
              if (r && r.github) {
                const msg = String(r.error || "");
                if (!r.ok && !r.dryRun) r.code = r.ok ? "" : (/身份|tag|version|哈希|hash/i.test(msg) ? "integrity" : (r.installer || r.rolledBack ? "installer" : "integrity"));
              }
            }
          } catch (e) {
            r = { ok: false, code: String((e && e.code) || ""), error: String((e && e.message) || e), ...(Array.isArray(e && e.blockers) ? { blockers: e.blockers } : {}) };
            if (flags["dry-run"] === true && !r.blockers) r.dryRun = true;
          }
        }
      } else if (!dryRun && flags.yes !== true) r = { ok: false, code: "param", error: "安装/接管需要 --yes（确认 lifecycle 命令）" };
      else {
        try {
          if (sub === "adopt") {
            r = await adoptPlugin(dd, flags.dir || positional[0] || "", {
              home: homedir(),
              agents: agentsList,
              dryRun,
              confirmed: flags.yes === true,
              autostart: flags.autostart === true || flags.autostart === "on",
              serviceEnabled: flags.autostart === true || flags.autostart === "on" ? true : undefined,
              force: flags.force === true,
            });
          } else {
            r = await installPlugin(dd, flags.dir || positional[0] || "", {
              home: homedir(),
              id: typeof flags.id === "string" ? flags.id : undefined,
              agents: agentsList,
              autostart: flags.autostart === true || flags.autostart === "on",
              dryRun,
              adopt: flags.adopt === true,
              force: flags.force === true,
              confirmed: flags.yes === true,
              expectedHash: typeof flags.sha256 === "string" ? flags.sha256 : "",
              actor: process.stdin && process.stdin.isTTY ? "cli-user" : "cli-api",
              confirmL3: flags["confirm-l3"] === true,
              runInstaller: flags["no-run-installer"] === true ? false : true,
              noRunInstaller: flags["no-run-installer"] === true,
              profile: typeof flags.profile === "string" ? flags.profile : undefined,
            });
          }
        } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      }
    } else if (sub === "enable" || sub === "disable") {
      const agents = typeof flags.agents === "string" ? flags.agents.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const map = {};
      for (const a of agents) map[a] = sub === "enable";
      r = await setAgents(dd, flags.id || positional[0] || "", map, { home: homedir() });
    } else if (sub === "autostart") {
      r = await togglePlugin(dd, flags.id || positional[0] || "", flags.on === true || flags.autostart === "on" || flags.enabled === true, { home: homedir() });
    } else if (sub === "global") {
      r = await setGlobalEnabled(dd, flags.on === true || flags.enabled === true);
    } else if (sub === "start") {
      r = await startPlugin(dd, flags.id || positional[0] || "");
    } else if (sub === "stop") {
      r = await stopPlugin(dd, flags.id || positional[0] || "");
    } else if (sub === "uninstall" || sub === "delete") {
      if (flags.yes !== true) r = { ok: false, error: "卸载需要 --yes" };
      else r = await uninstallPlugin(dd, flags.id || positional[0] || "", { home: homedir(), keepSkill: flags["keep-skill"] === true });
    } else {
      r = { ok: false, error: "未知 mcp 子命令：" + sub };
    }
    if (r && typeof r === "object" && r.ok !== undefined) {
      if (r.dataDir === undefined) r.dataDir = dd;
    }
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.ok) {
      const msg = r.error || (Array.isArray(r.blockers) && r.blockers[0] && (r.blockers[0].code + ": " + r.blockers[0].message)) || "失败";
      out("MCP " + sub + " 失败：" + msg);
      if (Array.isArray(r.blockers) && r.blockers.length > 1) for (const b of r.blockers) out("  blocker " + b.code + "：" + b.message);
    }
    else if (sub === "capabilities") {
      out(`MCP capabilities version=${r.version} dataDir=${r.dataDir}`);
      out("  features=" + Object.entries(r.features || {}).filter(([, v]) => v).map(([k]) => k).join(","));
    } else if (sub === "log") {
      out(`日志 ${r.path}（${r.bytes}/${r.maxBytes}B，保留 ${r.keep} 份${r.truncated ? "，已截断" : ""}）：`);
      for (const line of r.lines || []) out("  " + line);
    } else if (sub === "probe") {
      out(`MCP probe ${r.id || ""}：state=${r.state} ok=${r.ok ? "true" : "false"}`);
      for (const c of r.checks || []) out("  [" + (c.ok ? "OK" : (c.warning ? "WARN" : "FAIL")) + "] " + c.name + (c.detail ? " :: " + c.detail : ""));
      if (r.deepProbe) out("  deep=" + JSON.stringify({ ok: r.deepProbe.ok, toolCount: r.deepProbe.toolCount || 0, error: r.deepProbe.error || "" }));
    } else if (sub === "inspect") {
      out(`预留目录检查：found=${r.found ? "yes" : "no"}${r.version ? " version=" + r.version : ""}${r.params ? " mcpHost=" + r.params.mcpHost + " mcpPort=" + r.params.mcpPort : ""}${r.adoptable ? " adoptable=yes" : ""}`);
      for (const b of r.blockers || []) out("  blocker " + b.code + "：" + b.message);
    } else if (sub === "list" || sub === "status") {
      out(`MCP 插件 ${r.items.length} 个（总开关 ${r.enabled ? "开" : "关"}）：`);
      for (const p of r.items) {
        const en = Object.entries(p.agents || {}).filter(([, v]) => v.enabled).map(([k]) => k).join(",");
        out(`  ${p.id} ${p.version}  ${p.transport || ""}  autostart=${p.autostart ? "on" : "off"}  service=${p.serviceEnabled ? "on" : "off"}  running=${p.running ? "yes" : "no"}  state=${p.state}  health=${p.health && p.health.state || p.lastHealth || "unknown"}  agents=${en || "-"}  pill=${p.pill}`);
      }
    } else if (sub === "detect") {
      out(JSON.stringify(r.detected, null, 2));
    } else if (sub === "latest") {
      out(`latest ${r.latest.tag}  ${r.latest.source.kind}  ${r.latest.source.size || "?"}B  installed=${r.installed.version || "-"}  update=${r.updateAvailable ? "yes" : "no"}${r.downgradeBlocked ? "  downgrade-blocked" : ""}`);
      if (r.latest.publishedAt) out("  published=" + r.latest.publishedAt);
      if (r.latest.source.digest) out("  digest=" + r.latest.source.digest);
      else out("  digest=无官方摘要（本次下载记录）");
    } else {
      out("MCP " + sub + "：" + (r.ok ? "OK" : "FAIL") + (r.dryRun ? " [dry-run]" : ""));
      if (r.enabled) out("  agents=" + r.enabled.join(","));
      if (r.id) out("  id=" + r.id + (r.version ? " version=" + r.version : ""));
      if (r.state) out("  state=" + r.state);
      if (r.would) out("  would=" + JSON.stringify(r.would));
      if (Array.isArray(r.blockers) && r.blockers.length) for (const b of r.blockers) out("  blocker " + b.code + "：" + b.message);
      if (r.github) out("  source=" + r.github.sourceKind + " " + r.github.tag + " sha256=" + r.github.sha256);
    }
    let exitCode = r.ok ? 0 : 2;
    if (!r.ok) {
      const gh = await import("./mcp-github.mjs");
      exitCode = gh.cliExitCode(r);
    }
    process.exit(exitCode);
  } else if (cmd === "logs") {
    const sub = positional.shift() || "status";
    const dd = resolveDataDir(flags["data-dir"]);
    const mod = await import("./log-governance.mjs");
    let r;
    if (sub === "status" || sub === "list") r = mod.logStatus(dd);
    else if (sub === "config") r = mod.logGovernanceConfig(dd);
    else if (sub === "tail") r = mod.tailLog(dd, flags.file || positional[0] || "engine/agent-memory.log", flags.lines || 200);
    else if (sub === "rotate") {
      if (flags.yes !== true) r = { ok: false, error: "轮转需要 --yes" };
      else r = mod.rotateLog(dd, flags.file || positional[0] || "", { force: flags.force === true });
    } else if (sub === "clean") {
      r = mod.cleanLogs(dd, { dryRun: flags.yes !== true, confirm: flags.yes === true });
      if (flags.yes !== true && r.ok) r.note = "默认 dry-run；实际删除请加 --yes";
    } else r = { ok: false, error: "未知 logs 子命令：" + sub };
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.ok) out("logs " + sub + " 失败：" + r.error);
    else if (sub === "status" || sub === "list") {
      out(`日志 ${r.files.length} 个，总 ${r.totalBytes} 字节，受保护 ${r.protectedCount}${r.truncated ? "（扫描已截断）" : ""}`);
      for (const f of r.files) out(`  ${f.rel}  ${f.bytes}B  ${f.kind}${f.protected ? "  受保护" : ""}`);
    } else if (sub === "tail") out(r.text || "");
    else if (sub === "clean") out(`${r.dryRun ? "预演" : "已清理"}：${r.deleted} 个，${r.bytes} 字节${r.plan && r.plan.warn ? "（受保护日志超限，需人工处理）" : ""}`);
    else out(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 2);
  } else if (cmd === "selfcheck") {
    const doc = await doctor(mem, mem.store, { fix: flags.fix === true, dataDir: flags["data-dir"] });
    const { auditCache } = await import("./cache-audit.mjs");
    let cache;
    try { cache = await auditCache({ agent: flags.agent || "all" }); } catch (e) { cache = { ok: false, error: String((e && e.message) || e) }; }
    const r = { ok: doc.ok !== false && cache.ok !== false, ts: new Date().toISOString(), doctor: doc, cache };
    if (flags.json) out(JSON.stringify(r, null, 2));
    else {
      out("自检：" + (r.ok ? "PASS" : "FAIL"));
      out("  doctor：问题 " + (doc.problems ? doc.problems.length : 0) + (doc.fixed ? "（已修复 " + JSON.stringify(doc.fixed) + "）" : ""));
      out("  缓存审计：" + (cache.ok ? (cache.pass ? "达标" : "未达标") : "不可用 " + (cache.error || "")));
      for (const a of Object.values(cache.agents || {})) if (a && a.ok) out("    " + a.agent + " 判定=" + a.judged + "% 稳态=" + a.steadyState + "%");
    }
    process.exit(r.ok ? 0 : 2);
  } else if (cmd === "doctor") {
    const r = await doctor(mem, mem.store, {
      fix: flags.fix === true,
      dataDir: flags["data-dir"],
      secrets: flags.secrets === true,
    });
    if (flags.json) {
      out(JSON.stringify(r, null, 2));
    } else {
      out(r.ok ? "体检通过：未发现问题" : "体检发现 " + r.problems.length + " 个问题");
      for (const p of r.problems) out(`  [${p.severity}] ${p.id}: ${p.detail}\n    → ${p.fix}`);
      for (const n of r.notes) out("  说明：" + n);
      if (r.fixed) out("  已自动修复：" + JSON.stringify(r.fixed));
    }
    // 1.4.8 整改（T14）：陈旧进程提示（只提示，不改变 doctor 退出码）。
    try {
      const rg = await import("./runtime-guard.mjs");
      const verdict = rg.judgeStaleProcesses(rg.listHostProcesses(), rg.pluginMtime());
      if (verdict.stale.length) {
        out("  提示：有 " + verdict.stale.length + " 个宿主进程启动早于插件文件（可能仍跑旧代码）：" + verdict.stale.map((p) => p.name + "#" + p.pid).join(", "));
        out("       处理：完全退出宿主后重新打开（只关窗口不结束后端进程不算）。");
      }
    } catch {}
  } else if (cmd === "recover") {
    const r = await recoverLatest(mem, {
      file: typeof flags.file === "string" ? flags.file : undefined,
      yes: flags.yes === true,
      dataDir: flags["data-dir"],
    });
    if (r.dryRun) {
      out(`[dry-run] 将从 ${r.manifest.kind} 备份恢复 ${r.records} 条（${r.manifest.createdAt}）；确认请加 --yes`);
    } else {
      out(`已从备份恢复 ${r.restored} 条（跳过 ${r.skipped}）；恢复前已自动做快照`);
    }
  } else if (cmd === "rules") {
    const list = await mem.rules({ limit: Number(flags.limit) || 20 });
    if (flags.render === true) {
      const { renderP0Lines } = await import("./p0-render.mjs");
      const cfg = await mem.config({});
      const rendered = renderP0Lines(list, { p0BudgetTokens: Number(flags.budget) || cfg.params.p0BudgetTokens });
      if (flags.json) out(JSON.stringify(rendered, null, 2));
      else out(rendered.text);
      if (rendered.skipped > 0) process.exitCode = 1;
    } else if (flags.json) out(JSON.stringify(list, null, 2));
    else if (!list.length) out("没有铁律（先运行 memory p0-bootstrap 写入模板，或经 P0 候选确认写入）");
    else for (const r of list) out(`- ${r.text}`);
  } else if (cmd === "p0-bootstrap") {
    const { bootstrapP0 } = await import("./p0-bootstrap.mjs");
    const r = await bootstrapP0(mem, { source: "template" });
    cliAudit({ type: "p0.bootstrap", action: "bootstrap", count: r.added.length, detail: "before=" + r.before + " after=" + r.after });
    out(flags.json ? JSON.stringify(r, null, 2) : `P0 模板：新增 ${r.added.length} 条（原 ${r.before}，现 ${r.after}）`);
  } else if (cmd === "p0-check") {
    // 1.4.7：安装/巡检用。缺 P0 或索引不完整返回非零；--fix 先做冲突蒸馏合并再复查。
    let fixed = null;
    if (flags.fix === true) fixed = await mem.repairRules();
    const r = await mem.p0Check();
    try {
      const { renderP0Lines } = await import("./p0-render.mjs");
      const rendered = renderP0Lines(await mem.rules({ limit: 200 }), { p0BudgetTokens: r.p0Budget });
      r.renderIncluded = rendered.included;
      r.renderSkipped = rendered.skipped;
      r.renderTokens = rendered.tokens;
      r.renderOver = rendered.over;
      r.renderWarning = rendered.warning || "";
    } catch {}
    cliAudit({ type: "p0.check", action: flags.fix === true ? "fix" : "check", count: r.count, detail: "missing=" + r.missing.length + " stale=" + r.stale.length + " conflicts=" + r.conflicts.length + " resolved=" + (r.resolvedConflicts || []).length, ok: r.ok });
    if (flags.json) out(JSON.stringify(fixed ? { ...r, fixed } : r, null, 2));
    else {
      if (fixed) out(`P0 冲突整流：合并 ${fixed.reconciled?.groups || 0} 组，降级 ${fixed.reconciled?.demoted || 0} 条（P3 留痕）`);
      out(`P0 检查：${r.ok ? "PASS" : "FAIL"}  可见 ${r.count} 条（全局 ${r.globalCount} / 项目 ${r.projectCount}），索引 ${r.indexed}，缺失 ${r.missing.length}，悬空 ${r.stale.length}，未决冲突 ${r.conflicts.length}，已整流 ${(r.resolvedConflicts || []).length}，预算 ${r.p0Tokens}/${r.p0Budget} tokens${r.p0Over ? "（超限）" : ""}${r.renderWarning ? "；" + r.renderWarning : ""}`);
      for (const w of r.warnings || []) out("警告：" + w);
    }
    if (!r.ok) process.exitCode = 1;
  } else if (cmd === "repair-rules") {
    // 1.4.7：先做 P0 冲突蒸馏合并，再从真实记录重建索引（可重复执行）。
    const r = await mem.repairRules();
    cliAudit({ type: "p0.repair", action: "rebuild", count: r.count, detail: "groups=" + (r.reconciled?.groups || 0) + " demoted=" + (r.reconciled?.demoted || 0), ok: true });
    out(flags.json ? JSON.stringify(r, null, 2) : `P0 索引已重建：${r.count} 条（冲突合并 ${r.reconciled?.groups || 0} 组、降级 ${r.reconciled?.demoted || 0} 条到 P3）`);
  } else if (cmd === "orphans") {
    // 1.4.7 整改（评审升级报告）：三口径（真孤儿 / 缺文件夹登记 / 失效路径）+ 全局无来源；
    // 默认只报告且完全只读；--apply 只做能确定的补登记/按内容补来源/真孤儿降 P5。
    const r = await mem.findOrphans({ apply: flags.apply === true });
    if (flags.apply === true && (r.total || r.repairedProjects || r.originFilled)) {
      cliAudit({ type: "memory.orphans", action: "apply", count: r.total, detail: "补登记=" + r.repairedProjects + " 补来源=" + r.originFilled + " 真孤儿降级=" + r.total });
    }
    if (flags.json) out(JSON.stringify(r, null, 2));
    else {
      out(`孤儿记忆 ${r.trueOrphans} 条（真孤儿）｜缺文件夹登记 ${r.pathless} 个｜失效路径 ${r.stalePath} 个｜全局无来源 ${r.globalMissingOrigin} 条（内容可追溯 ${r.originCandidates} 条）`);
      for (const x of (r.pathlessItems || []).slice(0, 10)) out(`  无登记  ${x.pid.slice(0, 8)}  ${x.records} 条  ${x.projectName || ""}`);
      for (const x of (r.staleItems || []).slice(0, 10)) out(`  失效路径 ${x.pid.slice(0, 8)}  ${x.records} 条  ${x.path}`);
      for (const x of (r.items || []).slice(0, 10)) out(`  真孤儿  ${x.id}  P${x.priority}  ${x.reason}  ${x.title}`);
      if (!r.applied && (r.total || r.repairedProjects || r.originCandidates)) {
        out("确认处理请加 --apply（仅补当前项目登记 / 按内容补来源 / 真孤儿降 P5；其他桶用 memory associate --pid <id> --path <目录> --apply）");
      }
      if (r.applied) out(`[已写入] 补登记 ${r.repairedProjects} 个；真孤儿降级 ${r.total} 条；补来源 ${r.originFilled} 条`);
    }
  } else if (cmd === "migration-status") {
    // 1.4.7：非旧版升级提示。只读，不自动搬运其他项目/外部记忆。
    const r = await mem.migrationStatus({ newInstall: flags["new-install"] === true });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.needsPrompt) out("迁移检查：没有发现其他项目或外部记忆源");
    else out(`迁移检查：其他项目 ${r.otherProjectCount} 个，外部记录 ${r.foreignRecords} 条，外部源 ${r.externalSources.length} 个\n${r.hint}`);
  } else if (cmd === "redact") {
    const sample = typeof flags.text === "string" ? flags.text : positional[0];
    if (typeof sample === "string" && sample) {
      const cur = await mem.config();
      const mode = typeof flags.mode === "string" ? flags.mode : cur.params.redact;
      const r = redactText(sample, mode);
      out(flags.json ? JSON.stringify(r) : "模式 " + mode + " → " + r.text + (r.hits.length ? "\n命中：" + r.hits.join(", ") : "\n未命中"));
    } else {
      const apply = flags.apply === true;
      const r = await mem.redactAll({ dryRun: !apply });
      if (apply && !r.dryRun) cliAudit({ type: "memory.redact", action: "redact", count: r.changed });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (r.dryRun) out(`[scan] 扫描 ${r.scanned} 条，疑似 ${r.changed} 条；确认请加 --apply`);
      else out(`已脱敏 ${r.changed}/${r.scanned} 条`);
      if (!flags.json && r.ids.length) {
        for (const x of r.ids.slice(0, 10)) out("  - " + x.id + "  " + x.rules.join(","));
      }
    }
  } else if (cmd === "purge") {
    const scope = flags.scope === "global" ? "global" : "project";
    const dryRun = flags.yes !== true;
    const r = await mem.purge({ scope, dryRun });
    if (!dryRun) cliAudit({ type: "memory.purge", action: "purge", count: r.removed, detail: "scope=" + scope });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (dryRun) out(`[dry-run] 将清理 ${scope} 域 ${r.removed} 条；确认请加 --yes`);
    else out(`已清理 ${scope} 域 ${r.removed} 条（剩余 ${r.left} 条）`);
  } else if (cmd === "gc") {
    const wal = flags.wal === true;
    const clean = flags.clean === true;
    if (clean && flags.yes !== true) throw new Error("gc --wal --clean 需要 --yes 确认；会删除带 retain 的归档目录");
    if (clean && !wal) process.stderr.write("[warn] gc --clean 未带 --wal：兼容期仍执行，仅删除 wal-archive（wal-before 始终保留）；推荐 memory gc --wal --clean --yes\n");
    const r = await mem.gc({ wal, clean, dryRun: wal && flags.yes !== true });
    if (flags.json) out(JSON.stringify(r));
    else if (r.dryRun) out(`[dry-run] 将归档 WAL ${(r.walBytes / 1024 / 1024).toFixed(1)}MB（${r.files} 个文件，其中今日 ${(r.todayBytes / 1024 / 1024).toFixed(1)}MB）；确认加 --yes`);
    else {
      const base = `已清理孤儿向量 ${r.removedVectors} 条；条目 ${r.records}，域 ${r.domains}`;
      const parts = [base];
      if (r.wal && r.wal.ok) parts.push(`WAL 已归档 ${(r.wal.bytes / 1024 / 1024).toFixed(1)}MB -> ${r.wal.archivedDir}（保留，待验收后 --clean）`);
      if (r.wal && r.wal.skipped) parts.push("WAL 归档跳过：写锁忙");
      if (r.clean) parts.push(`已删除 retain 归档 ${r.clean.removed} 个，释放 ${(r.clean.bytes / 1024 / 1024).toFixed(1)}MB`);
      out(parts.join("；"));
    }
  } else if (cmd === "vec") {
    const r = await mem.backfillVectors({ limit: Number(flags.limit) || 20 });
    out(flags.json ? JSON.stringify(r) : `已补向量 ${r.embedded} 条（剩余 ${r.remaining}）`);
  } else if (cmd === "digest") {
    const r = await mem.digest({ maxItems: Number(flags.items) || 20, filePath: flags.file });
    out("已写入摘要：" + r.path + "（" + r.items + "/" + r.total + " 条）");
  } else if (cmd === "skill") {
    const sub = positional[0] || "list";
    const dataDir = typeof flags["data-dir"] === "string" && flags["data-dir"] ? flags["data-dir"] : mem.dataDir;
    const explicitProject = typeof flags.project === "string" && flags.project ? flags.project : "";
    if (explicitProject && !existsSync(explicitProject)) throw new Error("项目路径不存在：" + explicitProject);
    const projectId = explicitProject ? projectIdOf(detectProjectRoot(explicitProject)) : mem.pid;
    const projectPath = explicitProject || mem.projectDir || process.cwd();
    if (flags.scope !== undefined && flags.scope !== "global" && flags.scope !== "project") {
      throw new Error("--scope 只能是 global|project");
    }
    const scopeFlag = flags.scope === "project" ? "project" : flags.scope === "global" ? "global" : "";
    const levelOf = { p0: 0, p1: 1, p2: 2 };
    const builtinRoot = fileURLToPath(new URL("../skills", import.meta.url));
    const viewOpts = {
      includeCandidates: flags.candidates === true,
      includeRetired: flags.retired === true,
      includeRejected: flags.rejected === true,
    };

    const importFromFile = (file, defaultLevel = "p1", attachDir = "") => {
      if (!file || !existsSync(file)) throw new Error("文件不存在：" + (file || "(未指定)"));
      const text = readFileSync(file, "utf8");
      const fm = skillFrontmatter(text);
      const name = String(flags.name || fm.name || basename(file).replace(/\.md$/i, "")).trim();
      const description = String(flags.description || fm.description || "").trim();
      const triggers = flags.triggers ? commaList(flags.triggers) : commaList(fm.triggers);
      if (!name) throw new Error("缺少 name（--name 或 frontmatter）");
      if (!description) throw new Error("缺少 description（--description 或 frontmatter）");
      if (!triggers.length) throw new Error("缺少 triggers（--triggers a,b 或 frontmatter）");
      const scope = scopeFlag === "project" ? "project" : "global";
      if (flags.level === "p0") throw new Error("add 不允许直接 P0；先以 P1/P2 入库，再 approve --level p0");
      if (flags.level !== undefined && flags.level !== "p1" && flags.level !== "p2") {
        throw new Error("--level 只能是 p1|p2");
      }
      const level = defaultLevel === "p2" || flags.level === "p2" ? "p2" : "p1";
      const ownerProjectId = scope === "project" ? projectId : "";
      if (attachDir) listSkillAttachments(attachDir); // 先校验附件（数量/大小超限在入库前中止）
      const created = addLibrarySkill(dataDir, {
        name,
        description,
        triggers,
        body: text,
        scope,
        projectId: ownerProjectId,
        level,
      });
      const final =
        level === "p1"
          ? approveSkill(dataDir, created.id, { by: "user", projectId: scope === "project" ? ownerProjectId : undefined })
          : created;
      let attached = [];
      if (attachDir) {
        const cp = copySkillAttachments(dataDir, final, attachDir);
        attached = cp.copied || [];
      }
      cliAudit({ type: "skill.update", action: "add", detail: final.name + (attached.length ? " (+" + attached.length + " 附件)" : "") });
      return { ...final, attachments: attached };
    };

    if (sub === "register-builtins") {
      const r = registerSkillBuiltins(dataDir, builtinRoot);
      cliAudit({ type: "skill.update", action: "register-builtins", detail: r.added.join(",") });
      out(flags.json ? JSON.stringify(r, null, 2) : `已收录 ${r.added.length} 个 builtin（共 ${r.total}）`);
    } else if (sub === "list") {      const base = { ...viewOpts, level: levelOf[flags.level] };
      let items;
      if (scopeFlag === "global") items = libraryListSkills(dataDir, { ...base, scope: "global" });
      else if (scopeFlag === "project") items = libraryListSkills(dataDir, { ...base, scope: "project", projectId });
      else
        items = [
          ...libraryListSkills(dataDir, { ...base, scope: "global" }),
          ...libraryListSkills(dataDir, { ...base, scope: "project", projectId }),
        ];
      items.sort((a, b) => a.level - b.level || String(a.name).localeCompare(String(b.name)));
      if (flags.json) out(JSON.stringify(items, null, 2));
      else if (!items.length) out("库为空；用 memory skill add --file <path> --description ... --triggers a,b 添加");
      else {
        for (const s of items) {
          const where = s.scope === "project" ? `project:${s.projectId}` : "global";
          out(`[P${s.level}] ${s.name} (${where})${s.enabled === false ? " [已关闭]" : ""} — ${s.description || ""}`);
        }
      }
      process.exit(0);
    } else if (sub === "add") {
      const file = typeof flags.file === "string" ? flags.file : positional[1];
      if (!file) throw new Error("用法：memory skill add --file <path> --scope global|project --description ... --triggers a,b [--level p1|p2]");
      const attachDir = basename(file).toLowerCase() === "skill.md" ? resolve(file, "..") : "";
      const item = importFromFile(file, "p1", attachDir);
      out(
        flags.json
          ? JSON.stringify(item, null, 2)
          : `已添加 ${item.name}（${item.status === "active" ? "已批准 P" + item.level : "候选 P2"}，${item.scope}${item.attachments && item.attachments.length ? "，附件 " + item.attachments.length + " 个" : ""}）`,
      );
    } else if (sub === "install") {
      const dir = positional[1];
      if (!dir) throw new Error("用法：memory skill install <草稿目录>（目录入库，scripts/references 等附件一并收录）");
      const file = join(dir, "SKILL.md");
      if (!existsSync(file)) throw new Error("目录缺少 SKILL.md：" + dir);
      const item = importFromFile(file, "p1", dir);
      out(
        `已导入 ${item.name}（${item.status === "active" ? "已批准 P" + item.level : "候选 P2"}，附件 ${(item.attachments || []).length} 个）；同步用 memory skill sync`,
      );
    } else if (sub === "approve") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill approve <name> [--scope project] [--level p0|p1] [--evidence a,b,c]");
      const ownerProjectId = scopeFlag === "project" ? projectId : undefined;
      const current = getLibrarySkill(dataDir, name, { includeRetired: true, projectId: ownerProjectId });
      if (!current) throw new Error("找不到 skill：" + name);
      if (flags.level !== undefined && flags.level !== "p0" && flags.level !== "p1") {
        throw new Error("--level 只能是 p0|p1");
      }
      if (current.level === 0 && current.source === "builtin" && flags.level === "p1") {
        throw new Error("builtin P0 不可降级");
      }
      const level =
        flags.level === "p0" ? "p0" : flags.level === "p1" ? "p1" : current.status === "candidate" ? "p1" : undefined;
      const item = approveSkill(dataDir, name, {
        level,
        projectId: ownerProjectId,
        evidence: commaList(flags.evidence),
        by: "user",
      });
      cliAudit({ type: "skill.update", action: "approve", detail: item.name + "=P" + item.level });
      out(flags.json ? JSON.stringify(item, null, 2) : `已批准 ${item.name}（P${item.level}，${item.scope}）`);
    } else if (sub === "reject") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill reject <name> [--scope project]");
      const item = rejectSkill(dataDir, name, { projectId: scopeFlag === "project" ? projectId : undefined });
      cliAudit({ type: "skill.update", action: "reject", detail: item.name });
      out(flags.json ? JSON.stringify(item, null, 2) : `已拒绝 ${item.name}`);
    } else if (sub === "show") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill show <name> [--scope project]");
      const item = getLibrarySkill(dataDir, name, {
        includeRetired: true,
        projectId: scopeFlag === "project" ? projectId : undefined,
      });
      if (!item) throw new Error("找不到 skill：" + name);
      if (scopeFlag === "project" && item.scope !== "project") {
        throw new Error("当前项目没有该 skill（仅存在全局同名条目）");
      }
      if (flags.json) out(JSON.stringify(item, null, 2));
      else {
        const where = item.scope === "project" ? "project:" + item.projectId : "global";
        out(`[P${item.level}] ${item.name} (${where}) status=${item.status}${item.enabled === false ? " enabled=false（已关闭：ALM 查询/召回查不到，可再 enable）" : " enabled=true"} v${item.version}`);
        if (item.description) out("描述：" + item.description);
        if (item.triggers && item.triggers.length) out("触发：" + item.triggers.join("、"));
        const att = skillAttachments(dataDir, item);
        if (att.skillDir) out("库内目录：" + att.skillDir);
        if (att.files && att.files.length) out("附件：" + att.files.map((f) => f.rel).join("、"));
        if (att.scripts && att.scripts.length) out("脚本：" + att.scripts.join("、"));
        if (att.callHint) out("调用：" + att.callHint);
        out("");
        out(item.text);
      }
    } else if (sub === "recall") {
      const query = typeof flags.query === "string" ? flags.query : positional.slice(1).join(" ");
      if (!query) throw new Error("用法：memory skill recall <query> [--scope project] [--limit 2] [--json]");
      const hits = recallSkills(dataDir, query, {
        projectId: scopeFlag === "project" ? projectId : undefined,
        limit: Number(flags.limit) || 2,
      });
      if (flags.json) {
        out(
          JSON.stringify(
            hits.map((h) => ({
              name: h.skill.name,
              level: h.skill.level,
              score: h.score,
              signals: h.signals,
              skillDir: h.skillDir || "",
              scripts: h.scripts || [],
              callHint: h.callHint || "",
            })),
            null,
            2,
          ),
        );
      } else if (!hits.length) {
        out("无命中（阈值不足、skill 已关闭/删除或库为空；P0 索引仍常驻）");
      } else {
        for (const h of hits) {
          const hint = String(h.skill.whenToUse || h.skill.description || "").replace(/\s+/g, " ").slice(0, 120);
          out(`score=${h.score} [P${h.skill.level}] ${h.skill.name} — ${hint}`);
          if (h.callHint) out(`  库内目录：${h.skillDir || ""}${h.scripts && h.scripts.length ? "；脚本：" + h.scripts.join("、") : ""}`);
        }
      }
    } else if (sub === "index") {
      const r = writeSkillIndexFiles(dataDir, { projectId: scopeFlag === "project" ? projectId : undefined });
      out(flags.json ? JSON.stringify(r) : "索引已生成：" + r.files.join("；"));
    } else if (sub === "sync") {
      const scope = scopeFlag === "project" ? "project" : "global";
      const hosts = commaList(flags.hosts);
      const targets = syncTargets({
        home: typeof flags.home === "string" ? flags.home : undefined,
        projectPath: scope === "project" ? projectPath : undefined,
        hosts,
        scope,
      });
      if (!targets.length) {
        throw new Error(scope === "project" ? "项目未检测到宿主 skill 目录：" + projectPath : "未检测到宿主全局 skill 目录");
      }
      const wanted = typeof flags.name === "string" ? flags.name : positional[1] || "";
      const list = wanted
        ? [getLibrarySkill(dataDir, wanted, { includeRetired: true, projectId: scope === "project" ? projectId : undefined })].filter(Boolean)
        : libraryListSkills(dataDir, { scope, projectId: scope === "project" ? projectId : undefined });
      if (!list.length) throw new Error("没有可同步的 skill");
      if (scope === "project" && wanted && list[0] && list[0].scope !== "project") {
        throw new Error("当前项目没有该 skill（仅存在全局同名条目）");
      }
      const lines = [];
      let okCount = 0;
      for (const s of list) {
        if (s.status !== "active") {
          lines.push(`${s.name}: 跳过（${s.status}）`);
          continue;
        }
        const r = syncSkill(dataDir, s.id, {
          targets,
          builtinRoot,
          projectId: s.scope === "project" ? projectId : undefined,
          force: flags.force === true,
        });
        if (!r.ok) {
          lines.push(`${s.name}: 失败（${r.error || "目标冲突或不可写"}）`);
          continue;
        }
        const ok = r.results.filter((x) => x.ok).length;
        const skipped = r.results.filter((x) => x.skipped).length;
        okCount += ok;
        lines.push(`${s.name}: 同步 ${ok}，跳过 ${skipped}`);
      }
      cliAudit({ type: "skill.update", action: "sync", detail: scope + ":" + okCount + ";" + lines.join("|").slice(0, 500) });
      out(flags.json ? JSON.stringify({ scope, targets, lines }, null, 2) : lines.join("\n"));
      if (lines.some((l) => l.includes("失败")) || (!okCount && list.some((s) => s.status === "active"))) process.exitCode = 1;
    } else if (sub === "unsync") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill unsync <name> [--scope project] [--hosts a,b]");
      const scope = scopeFlag === "project" ? "project" : "global";
      const hosts = commaList(flags.hosts);
      const targets = syncTargets({
        home: typeof flags.home === "string" ? flags.home : undefined,
        projectPath: scope === "project" ? projectPath : undefined,
        hosts,
        scope,
      });
      const r = unsyncSkill(dataDir, name, {
        hosts,
        targets,
        projectId: scope === "project" ? projectId : undefined,
      });
      if (!r.ok) throw new Error(r.error);
      cliAudit({ type: "skill.update", action: "unsync", detail: name + ":" + r.removed.length });
      out(
        flags.json
          ? JSON.stringify(r, null, 2)
          : `已移除 ${r.removed.length}，保留 ${r.skipped.length}（用户改动/无标记），记录失效 ${r.missing.length}`,
      );
    } else if (sub === "retire") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill retire <name> [--scope project]");
      const scope = scopeFlag === "project" ? "project" : "global";
      const hosts = commaList(flags.hosts);
      const targets = syncTargets({
        home: typeof flags.home === "string" ? flags.home : undefined,
        projectPath: scope === "project" ? projectPath : undefined,
        hosts,
        scope,
      });
      const item = retireSkill(dataDir, name, { projectId: scope === "project" ? projectId : undefined });
      const un = unsyncSkill(dataDir, name, {
        hosts,
        targets,
        projectId: scope === "project" ? projectId : undefined,
      });
      cliAudit({ type: "skill.update", action: "retire", detail: item.name + ":" + un.removed.length });
      out(`已退役 ${item.name}；宿主移除 ${un.removed.length}，保留 ${un.skipped.length}，记录失效 ${un.missing.length}`);
    } else if (sub === "mark-used") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill mark-used <name> [--scope project]");
      const item = markSkillUsed(dataDir, name, { projectId: scopeFlag === "project" ? projectId : undefined });
      if (!item) throw new Error("找不到 skill：" + name);
      out(`使用计数 ${item.name}=${item.useCount}`);
    } else if (sub === "disable" || sub === "enable") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill " + sub + " <name> [--scope project]");
      const scope = scopeFlag === "project" ? "project" : "global";
      const item = setLibrarySkillEnabled(dataDir, name, sub === "enable", {
        projectId: scope === "project" ? projectId : undefined,
      });
      cliAudit({ type: "skill.update", action: sub, detail: item.name });
      out(
        flags.json
          ? JSON.stringify(item, null, 2)
          : sub === "enable"
            ? `已开启 ${item.name}（ALM 查询/召回可命中）`
            : `已关闭 ${item.name}（ALM 内查询/召回/索引查不到；可再 enable 开启；宿主副本未动）`,
      );
    } else if (sub === "delete") {
      const name = typeof flags.name === "string" ? flags.name : positional[1];
      if (!name) throw new Error("用法：memory skill delete <name> [--scope project]");
      const scope = scopeFlag === "project" ? "project" : "global";
      const r = deleteLibrarySkill(dataDir, name, { projectId: scope === "project" ? projectId : undefined });
      cliAudit({ type: "skill.update", action: "delete", detail: r.name + ":" + (r.removed || []).length });
      out(flags.json ? JSON.stringify(r, null, 2) : `已删除 ${r.name}（从 ALM 库目录与 registry 移除，ALM 内查不到；宿主副本未动）`);
    } else if (sub === "set-priority") {
      out("1.5.6 起 Skill 库与宿主清单分离：set-priority 已停用；请用 list/add/approve/reject/show/recall/sync/unsync/disable/enable/delete/retire。");
      process.exitCode = 2;
    } else {
      out(
        "skill 子命令：list / register-builtins / add --file / install / approve / reject / show / recall / index / sync / unsync / disable / enable / delete / retire / mark-used",
      );
      process.exitCode = 1;
    }
  } else if (cmd === "habits") {
    const list = await findHabits(mem, {
      min: Number(flags.min) || 3,
      limit: Number(flags.limit) || 20,
      mark: flags.mark === true,
    });
    if (flags.json) out(JSON.stringify(list, null, 2));
    else if (!list.length) out("没有达到阈值的重复动作");
    else {
      for (const h of list) {
        out(`${h.count}x  ${h.label || h.signature}${h.due ? "  (可提示)" : ""}`);
      }
      out("可运行 memory distill 生成 skill 草稿，再 memory skill install <草稿目录>。");
    }
  } else if (cmd === "remember") {
    const sub = positional[0] || (flags.text ? "add" : "list");
    let r;
    if (sub === "add") r = await createRememberCandidate(mem, { text: flags.text, scope: flags.scope, reason: flags.reason });
    else if (sub === "confirm") r = await confirmRememberCandidate(mem, flags.id || positional[1]);
    else if (sub === "reject") r = await rejectRememberCandidate(mem, flags.id || positional[1]);
    else r = await listRememberCandidates(mem);
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.ok) out("remember 失败：" + r.error);
    else if (r.candidate) out("候选 " + r.candidate.id + "：" + r.candidate.scope + " / " + (r.candidate.suggestion && r.candidate.suggestion.reason));
    else out("候选 " + (r.count || 0) + " 条");
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "p1-candidates") {
    const sub = positional[0] || "list";
    let r;
    if (sub === "confirm") r = await confirmP1Candidate(mem, flags.id || positional[1]);
    else if (sub === "reject") r = await rejectP1Candidate(mem, flags.id || positional[1]);
    else r = await listP1Candidates(mem);
    if (flags.json) out(JSON.stringify(r, null, 2));
    else out(r.ok ? (r.id ? "P1 已确认：" + r.id : "P1 候选 " + (r.count || 0) + " 条") : "P1 失败：" + r.error);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "capture") {
    const sub = positional[0] || "status";
    let r;
    if (sub === "turn") r = await captureTurn(mem, { text: flags.text || positional[1] || "", sessionID: flags.session || "", turn: Number(flags.turn) || 0 });
    else if (sub === "cleanup") {
      const plan = await cleanupExpired(mem, Date.now(), { dryRun: true });
      if (flags["dry-run"] === true) r = plan;
      else {
        let backup = "";
        if (plan.wouldRemove > 0) {
          try {
            const b = await createBackup(mem, { kind: "partial", dataDir: mem.dataDir });
            backup = b && b.path ? b.path : "";
          } catch {}
        }
        r = await cleanupExpired(mem);
        r.wouldRemove = plan.wouldRemove;
        if (backup) r.backup = backup;
      }
    }
    else r = await captureStatus(mem);
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.ok) out("capture 失败：" + (r.error || r.reason));
    else if (r.p5Id) out("已捕获：P6=" + r.p6Id + " P5=" + r.p5Id + " score=" + r.score);
    else out("P5=" + (r.p5 || 0) + " P6=" + (r.p6 || 0) + " pending=" + (r.pending || 0) + (r.dryRun ? " 将清理=" + (r.wouldRemove || 0) : r.removed !== undefined ? " removed=" + r.removed : ""));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "verify") {
    const id = flags.id || positional[0] || "";
    const r = await verifyP5(mem, id, flags.accept === true);
    if (flags.json) out(JSON.stringify(r, null, 2));
    else out(r.ok ? "P5 " + r.id + " → " + r.status : "verify 失败：" + r.error);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "cleanup") {
    const plan = await cleanupExpired(mem, Date.now(), { dryRun: true });
    let r = plan;
    let backup = "";
    if (flags["dry-run"] !== true) {
      if (plan.wouldRemove > 0) {
        try {
          const b = await createBackup(mem, { kind: "partial", dataDir: mem.dataDir });
          backup = b && b.path ? b.path : "";
        } catch {}
      }
      r = await cleanupExpired(mem);
      r.wouldRemove = plan.wouldRemove;
      if (backup) r.backup = backup;
    }
    if (flags.json) out(JSON.stringify(r, null, 2));
    else out((r.dryRun ? "[dry-run] 将清理过期 P4(仅 auto-capture)/P5/P6：" + (r.wouldRemove || 0) : "清理过期 P4(仅 auto-capture)/P5/P6：" + r.removed + (r.backup ? "（清理前备份 " + r.backup + "）" : "")));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "p0-baseline") {
    const sub = positional[0] || "";
    if (sub === "apply") {
      const r = await applyBaseline(mem, { dataDir: mem.dataDir });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else out(`基线 v${r.version}：新增 ${r.added.length}，替换 ${r.replaced.length}，保留 ${r.kept.length}，跳过 ${r.skipped.length}，tombstone ${r.tombstones.length}`);
      process.exit(r.ok ? 0 : 1);
    }
    if (sub === "rollback") {
      const r = await rollbackBaseline(mem, { dataDir: mem.dataDir, to: flags.to });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else out(r.ok ? "已回滚：" + r.restored.length + " 条" : "回滚失败：" + r.error);
      process.exit(r.ok ? 0 : 1);
    }
    out("用法：memory p0-baseline apply | rollback --to <backup>");
    process.exit(2);
  } else if (cmd === "sweep") {    const dd = flags["data-dir"];
    const sub = positional[0] || "";
    if (sub === "status") {
      const r = sweepStatus(dd);
      if (flags.json) out(JSON.stringify(r, null, 2));
      else {
        const at = (r.state && r.state.lastRun) || "无";
        out(
          `上次清理：${at}；tmp ${r.sizes.tmp.bytes}B（${r.sizes.tmp.files} 文件）/ trash ${r.sizes.trash.bytes}B / logs ${r.sizes.logs.bytes}B / hooks ${r.sizes.hooks.bytes}B`,
        );
      }
      process.exit(0);
    }
    if (sub === "config") {
      if (typeof flags.set === "string") {
        const patch = {};
        for (const pair of flags.set.split(",")) {
          const eq = pair.indexOf("=");
          if (eq <= 0) continue;
          patch[pair.slice(0, eq).trim()] = Number(pair.slice(eq + 1));
        }
        const r = setSweepConfig(dd, patch);
        if (!r.ok) {
          out("配置无效：" + r.errors.join("; "));
          process.exit(2);
        }
        out(flags.json ? JSON.stringify(r.config, null, 2) : "配置已保存");
        process.exit(0);
      }
      const r = readSweepConfig(dd);
      out(JSON.stringify(r.config, null, 2));
      process.exit(0);
    }
    const r = runSweep({
      dataDir: dd,
      mode: flags.fast === true ? "fast" : "deep",
      dryRun: flags["dry-run"] === true,
      projects: typeof flags.projects === "string" ? flags.projects.split(",").map((x) => x.trim()).filter(Boolean) : [],
    });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else
      out(
        `清理完成：扫描 ${r.scanned}，删除 ${r.deleted}，释放 ${r.bytes} 字节，跳过 ${r.skipped}，耗时 ${r.durationMs}ms` +
          (r.pending ? "（批量超限，已降级 dry-run）" : "") +
          (r.locked ? "（已有清理任务在运行）" : ""),
      );
    // 1.6.0 修复轮 F9（P2-3）：锁被占用（locked:true，未写 state）用专用退出码，spawnSweep 不将其误判为 no-state 失败。
    process.exit(r.locked ? SWEEP_EXIT_LOCKED : r.ok ? 0 : 1);
  } else if (cmd === "grill") {
    const file = typeof flags.validate === "string" ? flags.validate : typeof flags.file === "string" ? flags.file : "";
    if (!file) {
      out("用法：memory grill --validate <brief.json> --json；brief 需含 questions[] 与 decisions[]");
      process.exit(2);
    }
    let brief;
    try {
      brief = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      out("brief 读取失败：" + String(err.message || err));
      process.exit(2);
    }
    const r = validateBrief(brief);
    if (flags.json) out(JSON.stringify(r, null, 2));
    else out(r.ok ? "决策简报 OK（" + r.questionCount + " 题 / " + r.decisionCount + " 拍板）" : "决策简报 FAIL：" + r.errors.join("; "));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "distill") {
    if (positional[0] === "auto" || positional[0] === "undo" || positional[0] === "status") {
      let r;
      if (positional[0] === "undo") r = await undoAutoDistill(mem, flags.run || positional[1] || "");
      else if (positional[0] === "status") r = await autoDistillStatus(mem, { lockDir: flags["lock-dir"] || mem.dataDir });
      else r = await runAutoDistill(mem, { mode: flags.apply === true ? "apply" : "candidates", max: Number(flags.max) || 20, lockDir: flags["lock-dir"] || mem.dataDir, p5Only: flags["p5-only"] === true });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("distill " + positional[0] + " 失败：" + r.error);
      else if (positional[0] === "undo") out("已回滚 " + r.removed + " 条（" + r.runId + "）");
      else if (positional[0] === "status") out("锁=" + r.locked + " P5=" + r.p5 + " P4=" + r.p4);
      else out("run=" + r.runId + " 提升=" + r.promoted.length + " 候选=" + r.candidates + " P0候选=" + (r.p0Candidates || []).length);
      process.exit(r.ok ? 0 : 1);
    }
    const opts = {
      dataDir: flags["data-dir"],
      maxItems: Number(flags.items) || 40,
      crossProject: flags["cross-project"] === true,
      minProjects: Number(flags["min-projects"]) || 2,
      promote: flags.promote === true,
      scope: flags.scope === "project" ? "project" : "global",
    };
    const from = typeof flags.from === "string" ? flags.from : "";
    const r = from ? await distillFile(mem, from, opts) : await distill(mem, opts);
    cliAudit({
      type: "memory.distill",
      action: from ? "file" : "scan",
      count: Array.isArray(r.drafts) ? r.drafts.length : 0,
      detail: "picked=" + (r.picked || 0) + " imported=" + (r.imported || 0) + " promote=" + (r.promoted || 0),
    });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.drafts.length) out("没有可蒸馏的规则型记忆");
    else {
      out(`生成 ${r.drafts.length} 个草稿（来源 ${r.picked} 条${from ? "，导入 " + r.imported + " 块" : ""}）：`);
      for (const d of r.drafts) out(`  - ${d.name}  ${d.items} 条  ${d.path}`);
      if (r.promoted) out(`已提升 ${r.promoted} 条跨项目共同点到全局事实`);
    }
  } else if (cmd === "projects") {
    // 1.5.9：项目域修复入口（评审 P2：project-repair 无入口）
    // 1.5.12 P0：显式绑定根 / 解绑 / 快照导出导入 / 旧桶 lookup。
    const sub = positional[0] || "stats";
    const { projectStats, planProjectRepair, applyProjectRepair } = await import("./project-repair.mjs");
    const { bindProject, unbindProject, exportProjects, importProjects, lookupProject } = await import("./project-bind.mjs");
    if (sub === "bind") {
      const r = await bindProject(mem, {
        path: typeof flags.path === "string" ? flags.path : "",
        pid: typeof flags.pid === "string" ? flags.pid : "",
        name: typeof flags.name === "string" ? flags.name : "",
        force: flags.force === true || flags.yes === true,
        allowMissing: flags["allow-missing"] === true,
        dataDir: mem.dataDir,
      });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("绑定失败：" + r.code + " " + (r.error || "") + (r.warnings && r.warnings.length ? "；冲突：" + r.warnings.map((w) => w.detail).join(" / ") : ""));
      else out("已绑定：" + r.pid + " ← " + r.path + "（" + r.projectName + "；bound=" + r.boundFile + "）" + (r.warnings.length ? "；警告 " + r.warnings.map((w) => w.detail).join(" / ") : ""));
      if (!r.ok) process.exitCode = 1;
    } else if (sub === "unbind") {
      const r = await unbindProject(mem, {
        path: typeof flags.path === "string" ? flags.path : "",
        removeRegistry: flags["remove-registry"] === true,
        dataDir: mem.dataDir,
      });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("解绑失败：" + r.code + " " + (r.error || ""));
      else out("已解绑：" + r.path + "（pid=" + r.pid + (r.registryRemoved ? "；已移除项目登记" : "") + "）");
      if (!r.ok) process.exitCode = 1;
    } else if (sub === "export") {
      const r = await exportProjects(mem, { out: typeof flags.out === "string" ? flags.out : "", dataDir: mem.dataDir });
      if (flags.json || !r.out) out(JSON.stringify(flags.json ? r : r.snapshot || r, null, 2));
      else out("已导出项目登记快照：" + r.out + "（项目 " + r.metaProjects + " 个，绑定根 " + r.boundRoots + " 个）");
    } else if (sub === "import") {
      if (flags.yes !== true && flags.force !== true) {
        const r = { ok: false, code: "IMPORT_NEEDS_YES", error: "导入会改写 meta:projects 与 project-bound.json；确认请加 --yes" };
        if (flags.json) out(JSON.stringify(r, null, 2));
        else out("导入拒绝：" + r.error);
        process.exitCode = 1;
      } else {
        const r = await importProjects(mem, {
          file: typeof flags.file === "string" ? flags.file : "",
          replace: flags.replace === true,
          dataDir: mem.dataDir,
        });
        if (flags.json) out(JSON.stringify(r, null, 2));
        else if (!r.ok) out("导入失败：" + r.code + " " + (r.error || ""));
        else out("已导入项目登记（" + r.mode + "）：项目 " + r.metaProjects + " 个，绑定根 " + r.boundRoots + " 个" + (r.mode === "merge" ? "，保留快照后新增 " + r.keptCurrent + " 个" : ""));
        if (!r.ok) process.exitCode = 1;
      }
    } else if (sub === "lookup") {
      const r = await lookupProject(mem, { path: typeof flags.path === "string" ? flags.path : "", dataDir: mem.dataDir });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("lookup 失败：" + r.code + " " + (r.error || ""));
      else out("rawPid=" + r.rawPid + "（" + r.rawCount + " 条）→ resolvedPid=" + r.resolvedPid + "（" + r.resolvedCount + " 条；source=" + r.source + "；root=" + r.resolvedRoot + "；registered=" + r.registered + "）");
      if (!r.ok) process.exitCode = 1;
    } else if (sub === "repair") {
      const r = flags.apply === true ? await applyProjectRepair(mem) : await planProjectRepair(mem);
      if (flags.json) out(JSON.stringify(r, null, 2));
      else {
        const s = r.after || r.before;
        out(`项目 ${s.totalProjects} 个：有路径 ${s.withPath}，无路径 ${s.recovered}，项目记录 ${s.projectRecords}`);
        out(`${r.dry ? "[dry 计划]" : "[已应用]"} 计划 ${r.plans.length} 条，跳过 ${r.skipped} 条${r.dry ? "；确认请加 --apply" : ""}`);
        for (const p of r.plans.slice(0, 20)) out(`  ${String(p.pid).slice(0, 8)}  ${p.size} 条  ${p.action}  ${p.path || ""}  ${p.evidence || ""}`);
        if (!r.plans.length) out("没有可自动修复的项目；其余无路径域需人工指派：memory projects assign --pid <id> --path <dir> --apply");
      }
    } else if (sub === "assign") {
      if (typeof flags.pid !== "string" || typeof flags.path !== "string") {
        out("用法：memory projects assign --pid <id> --path <dir> [--alias 名称] [--apply]");
        process.exit(2);
      }
      const r = await manualAssociate(mem, { pid: flags.pid, path: flags.path, apply: flags.apply === true, alias: flags.alias });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("指派失败：" + r.error);
      else if (r.dry) out(`[dry 计划] ${String(r.pid).slice(0, 8)} → ${r.path}（${r.records} 条）；确认请加 --apply`);
      else out(`[已指派] ${String(r.pid).slice(0, 8)} → ${r.path}（${r.records} 条）`);
    } else {
      const s = await projectStats(mem);
      if (flags.json) out(JSON.stringify(s, null, 2));
      else {
        out(`项目 ${s.totalProjects} 个：有路径 ${s.withPath}，无路径 ${s.recovered}，绑定根 ${s.bound || 0}，项目记录 ${s.projectRecords}`);
        for (const p of s.list.slice(0, 30)) out(`  ${p.pid.slice(0, 8)}  ${p.records} 条  ${p.bound ? "[bound] " : ""}${p.path || "(无路径)"}  ${p.projectName}`);
      }
    }
  } else if (cmd === "associate") {
    // 1.4.4 一键关联项目文件：从记录内容推断无路径桶的真实文件夹（dry/apply）
    // 1.4.7 整改（评审升级报告）：新增手工归位 `--pid <id> --path <dir> [--apply]`
    if (typeof flags.pid === "string" && typeof flags.path === "string") {
      const r = await manualAssociate(mem, { pid: flags.pid, path: flags.path, apply: flags.apply === true, alias: flags.alias });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.ok) out("归位失败：" + r.error);
      else if (r.dry) out(`[dry 计划] ${r.pid.slice(0, 8)} → ${r.path}（${r.records} 条${r.occupiedBy.length ? "；占用者 " + r.occupiedBy.map((x) => x.slice(0, 8)).join(",") + " 将并入" : ""}）；确认请加 --apply`);
      else out(`[已归位] ${r.pid.slice(0, 8)} → ${r.path}（${r.records} 条${r.mergedRecords ? "，并入 " + r.mergedRecords + " 条" : ""}）${r.backup && r.backup.file ? "；回滚备份 " + r.backup.file : ""}`);
    } else {
      const r = await associateProjects(mem, { apply: flags.apply === true });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (!r.plans.length) out(`没有可关联的桶（共 ${r.buckets} 个项目桶，其中 ${r.pathless} 个无路径，均无足够证据）`);
      else {
        out(`${r.dry ? "[dry 计划]" : "[已写入]"} 可关联 ${r.plans.length} / 无路径 ${r.pathless} 个：`);
        for (const p of r.plans.slice(0, 20)) {
          const act = p.action === "merge" ? `并入 ${p.targetPid.slice(0, 8)}` : "登记路径";
          out(`  ${p.pid.slice(0, 8)}  ${p.size} 条  ${act}  ${p.path || "(按相似度)"}  ${p.evidence}`);
        }
        if (r.plans.length > 20) out(`  … 其余 ${r.plans.length - 20} 个见 --json`);
      }
    }
  } else if (cmd === "ladder") {
    // 1.4.7 记忆蒸馏阶梯：P4 明细 → P3 要点 → P2 专题 → P1 规律 → P0 铁律（apply 默认自动 P0）
    const r = await distillLadder(mem, {
      dataDir: flags["data-dir"],
      apply: flags.apply === true,
      autoP0: flags["auto-p0"] === true,
      confirmP0: flags["confirm-p0"] === true,
      minSources: Number(flags["min-sources"]) || 3,
      minP3: Number(flags["min-p3"]) || 2,
      minP2: Number(flags["min-p2"]) || 2,
      globalMin: Number(flags["global-min"]) || 7,
    });
    let fixed = null;
    if (!r.dry) fixed = await mem.repairRules(); // 1.4.7：蒸馏后统一做 P0 冲突整流（蒸馏合并）
    cliAudit({
      type: "memory.ladder",
      action: r.dry ? "dry" : "apply",
      count: r.total || 0,
      detail: "p3=" + (r.p3 || 0) + " p2=" + (r.p2 || 0) + " p1=" + (r.p1 || 0) + " p0=" + (r.p0 || 0) + " kept=" + (r.keptProject || 0) + " low=" + (r.lowValue || 0) + " reconcile=" + (fixed ? (fixed.reconciled?.demoted || 0) : 0),
    });
    if (flags.json) out(JSON.stringify(fixed ? { ...r, reconciled: fixed.reconciled } : r, null, 2));
    else {
      out(`${r.dry ? "[dry 计划]" : "[已写入]"} P3=${r.p3} P2=${r.p2} P1=${r.p1} P0=${r.p0}（留项目级 ${r.keptProject}，价值不足拦下 ${r.lowValue}）`);
      if (fixed && fixed.reconciled && fixed.reconciled.demoted) out(`P0 冲突整流：合并 ${fixed.reconciled.groups} 组、降级 ${fixed.reconciled.demoted} 条到 P3（留痕）`);
      const plans = [].concat(r.p3Plans || [], r.p2Plans || [], r.p1Plans || []);
      for (const p of plans.slice(0, 12)) out(`  P${p.level} ${p.theme}  来源${p.sources}  价值${p.score}  → ${p.scope}`);
      if (r.candidatesP0.length) {
        out(`P0 铁律候选 ${r.candidatesP0.length} 条（默认只列候选；需 --confirm-p0 或 --auto-p0 才晋升）：`);
        for (const c of r.candidatesP0.slice(0, 10)) out(`  - ${c.id}  ${c.theme}  价值${c.score}`);
      }
      if (!r.total && !(r.p3Plans || []).length && !(r.p2Plans || []).length && !(r.p1Plans || []).length) out("没有可蒸馏的记忆（明细数量或价值未达门槛）");
    }
  } else if (cmd === "p0-candidates") {
    const isQuarantinePromote = flags["quarantine-promote"] !== undefined && flags["quarantine-promote"] !== false;
    if (flags["quarantine-restore"] !== undefined && flags["quarantine-restore"] !== false) {
      if (flags["quarantine-restore"] === true) {
        out("用法：memory p0-candidates --quarantine-restore <id[,id...]>（恢复已隔离候选，移到待确认候选表；缺值退出码 2）");
        process.exit(2);
      }
      const ids = String(flags["quarantine-restore"]).split(",").map((s) => s.trim()).filter(Boolean);
      const r = await restoreQuarantinedCandidates(mem, ids);
      cliAudit({ type: "p0.quarantine.restore", action: "restore", count: (r.results || []).filter((x) => x.ok).length, ids, ok: !!r.ok });
      if (flags.json) out(JSON.stringify(r));
      else if (r.ok) out("已恢复隔离候选：" + (r.results || []).filter((x) => x.ok).map((x) => x.id).join(", "));
      else out("恢复失败：" + JSON.stringify(r.results || r.error));
      process.exit(r.ok ? 0 : 1);
    }
    if (flags["quarantine-reisolate"] !== undefined && flags["quarantine-reisolate"] !== false) {
      if (flags["quarantine-reisolate"] === true) {
        out("用法：memory p0-candidates --quarantine-reisolate <id[,id...]>（重新隔离已恢复候选；缺值退出码 2）");
        process.exit(2);
      }
      const ids = String(flags["quarantine-reisolate"]).split(",").map((s) => s.trim()).filter(Boolean);
      const r = await reisolateQuarantinedCandidates(mem, ids);
      cliAudit({ type: "p0.quarantine.reisolate", action: "reisolate", count: (r.results || []).filter((x) => x.ok).length, ids, ok: !!r.ok });
      if (flags.json) out(JSON.stringify(r));
      else if (r.ok) out("已重新隔离：" + (r.results || []).filter((x) => x.ok).map((x) => x.id).join(", "));
      else out("重新隔离失败：" + JSON.stringify(r.results || r.error));
      process.exit(r.ok ? 0 : 1);
    }
    if (isQuarantinePromote) {
      if (flags["quarantine-promote"] === true) {
        out("用法：memory p0-candidates --quarantine-promote <id|all> --confirm（缺值退出码 2）");
        process.exit(2);
      }
      if (flags.confirm !== true) {
        out("拒绝：直接晋升隔离候选必须显式带 --confirm（缺值不写库）；用法：memory p0-candidates --quarantine-promote <id|all> --confirm");
        process.exit(2);
      }
      const arg = String(flags["quarantine-promote"]);
      const ids = arg === "all" ? ((await listP0Candidates(mem)).quarantinedCandidates || []).map((q) => String(q.id)) : arg.split(",").map((s) => s.trim()).filter(Boolean);
      const confirmedAt = new Date().toISOString();
      const r = await promoteQuarantinedCandidates(mem, ids, { confirmedBy: "user:cli", confirmedAt });
      const results = Array.isArray(r.results) ? r.results : [];
      const conflict = results.some((x) => x && x.error === P0_CONFLICT_PENDING);
      const lowHit = results.find((x) => x && x.error === "low-value");
      cliAudit({ type: "p0.quarantine.promote", action: "confirm", count: results.filter((x) => x.ok).length, ids, ok: r.ok === true && !conflict, detail: "confirmedBy=user:cli" + (conflict ? "；P0_CONFLICT_PENDING（需先裁决）" : "") + (lowHit ? "；low-value：" + (lowHit.detail || "低价值") : "") });
      if (flags.json) out(JSON.stringify(r));
      else if (r.ok) out("已直接晋升为 P0：" + results.filter((x) => x.ok).map((x) => x.id + (x.promoted ? "→" + x.promoted : "")).join(", "));
      else if (conflict) out("拒绝：P0_CONFLICT_PENDING（与现有 L0/L1 存在未裁决互斥冲突，不写库；请先运行 memory p0-candidates 或 GUI 冲突裁决面板 /api/p0/conflicts/resolve）");
      else if (lowHit) out("拒绝：low-value（低价值内容不可晋升为 P0：" + (lowHit.detail || "低价值") + "）");
      else out("直接晋升失败：" + JSON.stringify(results || r.error));
      process.exit(r.ok ? 0 : conflict ? 3 : 1);
    }
    if (!isQuarantinePromote && flags.confirm !== undefined && flags.confirm !== false) {
      // 1.5.13：--confirm <id|all> 必填值；裸 --confirm（缺值）退出码 2 不写库；成功写 confirmedBy=user:cli/confirmedAt 与审计。
      if (flags.confirm === true) {
        out("用法：memory p0-candidates --confirm <id|all>（必填值：候选 ID 或 all；缺值不写库）");
        process.exit(2);
      }
      const confirmedAt = new Date().toISOString();
      const r = await confirmP0Candidate(mem, flags.confirm, { replace: flags.replace === true, confirmedBy: "user:cli", confirmedAt });
      const results = Array.isArray(r.results) ? r.results : [];
      const conflict = results.some((x) => x && x.error === P0_CONFLICT_PENDING);
      const lowHit = results.find((x) => x && x.error === "low-value");
      cliAudit({
        type: "p0.confirm",
        action: "confirm",
        count: results.filter((x) => x.ok).length,
        ids: results.map((x) => x.id).filter(Boolean),
        ok: r.ok === true && !conflict,
        detail: "confirmedBy=user:cli" + (conflict ? "；P0_CONFLICT_PENDING（需先裁决）" : "") + (lowHit ? "；low-value:" + (lowHit.detail || lowHit.id || "低价值") : ""),
      });
      if (flags.json) out(JSON.stringify(r));
      else if (r.ok) out("已确认 P0 候选：" + r.results.map((x) => x.id + (x.promoted ? "→" + x.promoted : "")).join(", "));
      else if (conflict) out("拒绝：P0_CONFLICT_PENDING（与现有 L0/L1 存在未裁决互斥冲突，不写库；请先运行 memory p0-candidates 或 GUI 冲突裁决面板 /api/p0/conflicts/resolve）");
      else if (lowHit) out("拒绝：low-value（低价值内容不可晋升为 P0：" + (lowHit.detail || "低价值") + "）");
      else out("确认失败：" + (r.error || JSON.stringify(r.results)));
      process.exit(r.ok ? 0 : conflict ? 3 : 1);
    }
    if (flags["undo-reject"]) {
      const r = await undoRejectP0Candidate(mem, flags["undo-reject"]);
      if (flags.json) out(JSON.stringify(r));
      else out(r.ok ? "已恢复候选：" + r.restored : "恢复失败：" + r.error);
      process.exit(r.ok ? 0 : 1);
    }
    if (flags.coexist) {
      const r = await coexistP0Candidate(mem, flags.coexist);
      if (flags.json) out(JSON.stringify(r));
      else out(r.ok ? "已并存：" + r.promoted + " ↔ " + r.against : "并存失败：" + (r.error || ""));
      process.exit(r.ok ? 0 : 1);
    }
    if (flags.defer) {
      const r = await deferP0Candidate(mem, flags.defer, flags.days);
      if (flags.json) out(JSON.stringify(r));
      else out(r.ok ? "已暂缓候选：" + r.deferred + "（" + r.days + " 天）" : "暂缓失败：" + r.error);
      process.exit(r.ok ? 0 : 1);
    }
    if (flags.merge) {
      const ids = String(flags.merge).split(",").map((s) => s.trim()).filter(Boolean);
      const r = await mergeP0Candidates(mem, ids, flags.text);
      if (flags.json) out(JSON.stringify(r));
      else out(r.ok ? "已合并候选：" + (r.id || "") : "合并失败：" + (r.error || JSON.stringify(r)));
      process.exit(r.ok ? 0 : 1);
    }
    if (flags.resolve) {
      const [a, b] = String(flags.resolve).split(",").map((s) => s.trim());
      const r = await resolveP0Conflict(mem, a, b, flags.keep, flags.text);
      if (flags.json) out(JSON.stringify(r));
      else out(r.ok ? "已裁决冲突：" + r.mode : "裁决失败：" + r.error);
      process.exit(r.ok ? 0 : 1);
    }
    if (flags.reject) {
      const r = await rejectP0Candidate(mem, flags.reject);
      if (flags.json) out(JSON.stringify(r));
      else out(r.ok ? "已否决 P0 候选：" + r.rejected : "否决失败：" + r.error);
      process.exit(r.ok ? 0 : 1);
    }
    if (flags.nudge) {
      const r = await nudgeP0Candidates(mem);
      if (flags.json) out(JSON.stringify(r));
      else out(r.nudge ? `P0 候选 ${r.count} 条待确认（运行 memory p0-candidates 查看）` : "P0 候选提示：本次不提示（无候选或冷却中）");
      process.exit(r.ok ? 0 : 1);
    }
    const r = await listP0Candidates(mem);
    if (flags.json) out(JSON.stringify(r, null, 2));
    else {
      out(`P0 候选 ${r.count} 条（默认不生效；确认：--confirm <id|all>、否决：--reject <id>、暂缓：--defer <id>、并存：--coexist <id>、裁决：--resolve <A>,<B> --keep ...）`);
      for (const c of r.candidates.slice(0, 20)) out(`  - ${c.id}  ${c.theme}  价值${c.score}`);
      const qs = Array.isArray(r.quarantinedCandidates) ? r.quarantinedCandidates : [];
      if (qs.length) {
        out(`隔离候选 ${qs.length} 条（默认不生效、不自动删除；恢复：--quarantine-restore <id>、重新隔离：--quarantine-reisolate <id>、直接晋升：--quarantine-promote <id|all> --confirm）`);
        for (const q of qs.slice(0, 20)) out(`  - ${q.id}  ${q.theme}  原因：${q.reason || "测试/合成特征"}`);
      }
    }
  } else if (cmd === "priority") {
    // 1.5.12 B 方案：0=铁律 1–3=蒸馏层 4=明细 5=摘要 6=索引/归档；
    // 1.5.13：改级到 0/1 必须 --confirm（缺值退出码 2 不写库）+ 未裁决 L0/L1 冲突检查（冲突退出码 3 不写库）+ confirmedBy=user:cli/confirmedAt + 审计。
    const id = positional.find((x) => typeof x === "string" && x.startsWith("mem:"));
    const level = Number(positional.find((x) => /^\d+$/.test(String(x))));
    if (!id || !(level >= 0 && level <= 6)) {
      out("用法：memory priority <mem:id> <0-6>   （0=铁律，1–3=蒸馏层，4=明细，5=摘要，6=索引/归档；改级到 0/1 必须带 --confirm）");
    } else {
      try {
        if (mem.store && typeof mem.store.refresh === "function") mem.store.refresh(true);
      } catch {}
      const recNow = await mem.store.get(id);
      if (recNow && recNow.scope === "global" && level !== 0 && flags["allow-global-non-p0"] !== true) {
        out("拒绝：" + GLOBAL_NON_P0_ERROR);
        process.exit(1);
      }
      const needsConfirm = level === 0 || level === 1;
      if (needsConfirm && flags.confirm !== true) {
        out("拒绝：改级到 P0/P1 必须显式带 --confirm（缺值不写库）");
        process.exit(2);
      }
      if (needsConfirm && recNow) {
        const gate = await checkRuleConflictGate(mem, { id, text: String(recNow.text || ""), targetPriority: level });
        if (!gate.ok) {
          cliAudit({ type: "memory.priority", action: "P" + level, ok: false, detail: P0_CONFLICT_PENDING + "；需先裁决；请运行 memory p0-candidates 或 GUI 冲突裁决面板 /api/p0/conflicts/resolve" });
          out("拒绝：P0_CONFLICT_PENDING（与现有 L0/L1 存在未裁决互斥冲突，不写库；请先运行 memory p0-candidates 或 GUI 冲突裁决面板 /api/p0/conflicts/resolve）");
          process.exit(3);
        }
      }
      const confirmedAt = new Date().toISOString();
      const r = await mem.setPriority(id, level, needsConfirm ? { confirmedBy: "user:cli", confirmedAt } : {});
      if (r.ok) {
        if (needsConfirm) cliAudit({ type: "memory.priority", action: "P" + level, ok: true, ids: [id], detail: "confirmedBy=user:cli；id=" + id });
        if (flags.json) out(JSON.stringify({ ok: true, id: r.id, priority: r.record.priority, ...(r.unchanged ? { unchanged: true } : {}), ...(needsConfirm ? { confirmedBy: "user:cli", confirmedAt } : {}) }));
        else out(`已设为 P${r.record.priority}：${r.record.title || r.record.text.slice(0, 60)}`);
      } else if (r.error === "low-value") {
        cliAudit({ type: "memory.gate", action: "low-value", ok: false, ids: [id], detail: "priority→P0 被拒绝：" + (r.detail || "低价值") });
        if (flags.json) out(JSON.stringify({ ok: false, error: "low-value", detail: r.detail || "低价值" }));
        else out("拒绝：低价值内容不可设为 R0 全局铁律（" + (r.detail || "低价值") + "）");
        process.exit(4);
      } else {
        out("失败：" + (r.error || "未知"));
      }
    }
  } else if (cmd === "audit") {
    // 1.4.3：查询操作日志（与 GUI 日志页同一份 audit.log）
    const r = auditQuery(mem.dataDir, {
      type: typeof flags.type === "string" ? flags.type : "",
      action: typeof flags.action === "string" ? flags.action : "",
      agent: typeof flags.agent === "string" ? flags.agent : "",
      from: typeof flags.from === "string" ? flags.from : "",
      to: typeof flags.to === "string" ? flags.to : "",
      limit: Number(flags.limit) || 200,
    });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.items.length) out("没有匹配日志");
    else out(r.items.map((x) => `${x.tsLocal || x.ts}  ${x.type}\t${x.action}\t${x.agent || "-"}\t${x.count || ""}\t${x.detail || ""}`).join("\n"));
  } else if (cmd === "mark-agent") {
    // 1.4.3：注入命中后给记忆打 agent 标（去重，不记次数）；Pi/Loomy 走此命令。
    const agent = typeof flags.agent === "string" ? flags.agent.trim().toLowerCase() : "";
    const ids = positional.filter((x) => typeof x === "string" && x.startsWith("mem:"));
    if (!agent || !ids.length) {
      out("用法：memory mark-agent <id...> --agent <opencode|codex|workbuddy|pi|loomy>");
      process.exitCode = 1;
    } else {
      const r = await mem.markAgents(agent, ids);
      cliAudit({ type: "memory.markAgent", action: "mark", count: r.marked || 0, ids: ids.slice(0, 200), detail: "agent=" + agent + " missing=" + (r.missing || 0), ok: !!r.ok });
      out(flags.json ? JSON.stringify(r) : "已标记 " + (r.marked || 0) + " 条（agent=" + agent + "，缺失 " + (r.missing || 0) + "）");
    }
  } else if (cmd === "migrate") {
    // T309：migrate 已在打开 store 前分派（见文件上部）；此分支保留为防御性兜底。
    const r = await mem.migrate();
    cliAudit({ type: "project.migrate", action: "cli", count: (r.renamed || 0) + (r.versioned || 0), detail: "renamed=" + (r.renamed || 0) + " versioned=" + (r.versioned || 0) });
    out(flags.json ? JSON.stringify(r) : "迁移完成");
  } else if (cmd === "jobs") {
    const n = autoJobs({ items: Number(flags.items) || 0 });
    out(flags.json ? JSON.stringify({ jobs: n }) : `并行度 = ${n}（auto）`);
  } else if (cmd === "conversations") {
    const sub = positional[0] || "status";
    const convProjectDir = flags.project || process.cwd();
    const convDataDir = resolveDataDir(flags["data-dir"]);
    if (sub === "sync") {
      const r = await syncConversationConclusions({
        project: convProjectDir,
        dataDir: flags["data-dir"] || undefined,
        host: typeof flags.host === "string" ? flags.host : "cli",
        trigger: "cli",
        // 不带 --if-stale：总是完整同步（force 绕过 stale 优化）；带 --if-stale：窗口内无更新则跳过；--force 覆盖。
        force: flags.force === true || flags["if-stale"] !== true,
      });
      if (flags.json) out(JSON.stringify(r, null, 2));
      else if (r.disabled) {
        out("对话结论共享已关闭（autoConclusion=off；可用 memory config --apply '{\"autoConclusion\":\"on\"}' 显式开启）。");
      } else if (r.isolated || r.disabledReaders) {
        out("对话结论同步跳过（测试隔离/reader 禁用：" + (r.rootsReason || "none") + "）。");
      } else if (r.staleSkipped) {
        out("对话结论同步跳过（stale 窗口内且无更新；--force 可强制）。");
      } else if (!r.ok) {
        out("对话结论同步失败：" + ((r.warnings || []).join("; ") || "unknown"));
      } else {
        const sk = r.skipped || {};
        out(
          "对话结论同步完成：新增 " + (r.added || 0) + " 条；扫描会话 " + (r.scannedSessions || 0) + "、turn " + (r.scannedTurns || 0) +
            "；跳过 viaHandoff=" + (sk.viaHandoff || 0) + " echoDuplicate=" + (sk.echoDuplicate || 0) + " quota=" + (sk.quota || 0) +
            " stale=" + (sk.stale || 0) + "；用时 " + (r.durationMs || 0) + "ms" +
            ((r.warnings || []).length ? "；警告 " + r.warnings.length + " 条：" + r.warnings.slice(0, 3).join("; ") : ""),
        );
      }
      if (r && r.ok === false) process.exitCode = 1;
    } else if (sub === "status") {
      let opts = {};
      try {
        opts = await mem.readOptions(typeof flags.host === "string" ? flags.host : "cli");
      } catch {
        opts = {};
      }
      let state = null;
      let stateExists = false;
      try {
        state = JSON.parse(readFileSync(join(convDataDir, "logs", "conversation-sync-state.json"), "utf8"));
        stateExists = true;
      } catch {
        state = null;
      }
      const last = state && state.lastResult && typeof state.lastResult === "object" ? state.lastResult : null;
      const payload = {
        ok: true,
        autoConclusion: opts.autoConclusion === "on" ? "on" : "off",
        autoConclusionDailyMax: opts.autoConclusionDailyMax,
        autoConclusionMaxChars: opts.autoConclusionMaxChars,
        autoConclusionFirstTurn: opts.autoConclusionFirstTurn,
        autoConclusionFirstTurnMax: opts.autoConclusionFirstTurnMax,
        conversationSyncStaleSec: opts.conversationSyncStaleSec,
        conversationSyncBudgetMs: opts.conversationSyncBudgetMs,
        autoCaptureTtlDays: opts.autoCaptureTtlDays,
        stateExists,
        lastSyncAt: (state && Number(state.lastSyncAt)) || 0,
        lastResult: last,
        sessions: state && state.sessions ? Object.keys(state.sessions).length : 0,
        handoffs: state && state.handoffs ? Object.keys(state.handoffs).length : 0,
        seen: state && state.seen ? Object.keys(state.seen).length : 0,
        failures: readConversationSyncFailures(convDataDir),
      };
      if (flags.json) out(JSON.stringify(payload, null, 2));
      else {
        out(
          "对话结论共享：" + payload.autoConclusion + "；每日上限 " + payload.autoConclusionDailyMax + " / 裁剪 " + payload.autoConclusionMaxChars +
            " 字符 / 首轮注入 " + payload.autoConclusionFirstTurn + "（最多 " + payload.autoConclusionFirstTurnMax + " 条）；TTL " +
            payload.autoCaptureTtlDays + " 天",
        );
        if (stateExists) {
          out(
            "最近同步：" + (payload.lastSyncAt ? new Date(payload.lastSyncAt).toISOString() : "未知") + "；新增 " + ((last && last.added) || 0) +
              "；扫描会话 " + ((last && last.scannedSessions) || 0) + " / turn " + ((last && last.scannedTurns) || 0) + "；handoffs " +
              payload.handoffs + "；sessions " + payload.sessions,
          );
        } else {
          out("尚无同步状态（logs/conversation-sync-state.json 不存在）。");
        }
        if (payload.failures && payload.failures.count > 0) {
          out(
            "同步失败计数：" + payload.failures.count + "（连续 " + payload.failures.consecutive + "；最近 " +
              (payload.failures.lastAt ? new Date(payload.failures.lastAt).toISOString() : "未知") + " host=" +
              (payload.failures.lastHost || "?") + " reason=" + (payload.failures.lastReason || "?") + "）",
          );
        }
      }
    } else {
      out("未知 conversations 子命令：" + sub + "（支持 sync|status）");
      process.exitCode = 1;
    }
  } else if (cmd === "handoff") {
    const text = positional.join(" ").trim();
    const r = await createExplicitHandoff(mem, { text, source: "cli" });
    if (r.ok) cliAudit({ type: "memory.add", action: "handoff", count: r.deduped ? 0 : 1, ids: [r.id], ok: true });
    if (flags.json) out(JSON.stringify(r, null, 2));
    else if (!r.ok) out("handoff 拒绝：" + r.code + " " + r.reason);
    else if (r.deduped) out("已存在（幂等跳过）：" + r.id + "（TTL 内同文本重复提交）");
    else out("已写入显式 handoff：" + r.id + "（TTL " + r.ttlDays + " 天，过期时间 " + new Date(r.expiresAt).toISOString() + "）");
    if (!r.ok) process.exitCode = 1;
  } else if (cmd === "gui") {
    // 1.4.6（P0-1）：打开带本机凭据 fragment 的 GUI。凭据从 browser-auth.dat 读取，
    // 不经过任何 HTTP 响应，因此同机其他进程无法从首页拿到可用凭据。
    const dataRoot = resolveDataDir(flags["data-dir"]);
    const authPath = join(dataRoot, "browser-auth.dat");
    const cfg = await mem.config({});
    const portNum = Math.max(
      1024,
      Math.min(65535, Number(flags.port) || Number(cfg.params && cfg.params.guiPort) || 8784),
    );
    const guiScript = fileURLToPath(new URL("./gui-server.mjs", import.meta.url));
    const gatewayBin = fileURLToPath(new URL("../tools/alm-gateway/alm-gateway.exe", import.meta.url));
    const guiDir = fileURLToPath(new URL("../gui", import.meta.url));
    const pickFreePort = () => new Promise((resolve, reject) => {
      import("node:net").then((net) => {
        const s = net.createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
      }).catch(reject);
    });
    let oldGuiPidForAudit = 0, oldBackendPidForAudit = 0;
    if (flags.restart) {
      // P2-7：CLI 兜底恢复（memory config --apply + memory gui --restart）同受 restart 准入校验；
      // 不合法时不结束旧进程、保留当前运行态/风暴历史并写拒绝审计（actor=cli）。
      const admNow = cfg.params && cfg.params.nodeMemoryRestartAdmission;
      if (cfg.params && cfg.params.nodeMemoryRestartRequested === "restart" && admNow && admNow.applicable && !admNow.admitted) {
        cliAudit({ type: "node.restart.recovery-rejected", action: "rejected", ok: false, agent: "cli", detail: "actor=cli source=cli-restart requestedMode=restart softMB=" + String(admNow.softMB) + " hardMB=" + String(admNow.hardMB) + " startupRssMB=" + String(admNow.startupRssMB) + " reasons=" + admNow.reasons.join(",") + " effectiveMode=warn-only history=kept blocked=kept" });
        out("CLI 恢复被拒绝：restart 准入未通过（" + admNow.reasons.join(",") + "）；未重启旧进程，保留当前运行态与风暴历史。请先 memory config --apply 显式设置合法阈值（128≤soft<hard≤8192、hard≤物理内存75%、soft≥启动RSS×1.25）。");
        process.exit(1);
      }
      // 1.4.7：旧 GUI 进程可能仍带旧鉴权；显式重启以加载免凭据版本。
      // 1.5.14-fixed r3（U-35）：pid 与 backendPid 分开 try/catch（旧 gateway 已死不得跳过后端回收），
      // 并在拉起新实例前按同一 dataRoot 收敛孤儿 --backend-only 后端（命令行身份匹配，不靠旧 gui.pid 单点）。
      let oldPid = 0;
      let oldBpid = 0;
      try {
        const raw = JSON.parse(readFileSync(join(dataRoot, "gui.pid"), "utf8"));
        oldPid = Number(raw && raw.pid) || 0;
        oldBpid = Number(raw && raw.backendPid) || 0;
      } catch {}
      oldGuiPidForAudit = oldPid > 0 ? oldPid : 0;
      oldBackendPidForAudit = oldBpid > 0 ? oldBpid : 0;
      const killOne = (p) => { try { if (p > 0 && p !== process.pid) process.kill(p, "SIGTERM"); } catch {} };
      killOne(oldPid);
      if (oldBpid !== oldPid) killOne(oldBpid);
      try {
        const normDr = (s) => String(s || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        const want = normDr(resolve(dataRoot));
        let procList = [];
        if (process.platform === "win32") {
          const ps = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'gui-server\\.mjs' -and $_.CommandLine -match '--backend-only' } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; cmd=[string]$_.CommandLine } } | ConvertTo-Json -Compress";
          const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 20000, windowsHide: true });
          try { const j = JSON.parse(String(r.stdout || "").trim() || "[]"); procList = Array.isArray(j) ? j : [j]; } catch {}
        } else {
          const r = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 15000 });
          for (const line of String(r.stdout || "").split(/\r?\n/)) {
            const m = line.trim().match(/^(\d+)\s+(.*)$/);
            if (m) procList.push({ pid: Number(m[1]), cmd: m[2] });
          }
        }
        for (const p of procList) {
          const cmd = String((p && p.cmd) || "");
          if (!/gui-server\.mjs/i.test(cmd) || !/--backend-only/i.test(cmd)) continue;
          const dm = cmd.match(/--data-dir\s+("[^"]+"|\S+)/i);
          const dr = dm ? dm[1].replace(/^"|"$/g, "") : "";
          if (!dr || normDr(resolve(dr)) !== want) continue;
          const pid = Number(p && p.pid) || 0;
          if (!pid || pid === process.pid || pid === oldPid || pid === oldBpid) continue;
          try { process.kill(pid, "SIGTERM"); } catch {}
        }
      } catch {}
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 200));
        try {
          await fetch("http://127.0.0.1:" + portNum + "/health", { signal: AbortSignal.timeout(500) });
        } catch {
          break;
        }
      }
    }
    const healthy = async () => {
      try {
        const r = await fetch("http://127.0.0.1:" + portNum + "/health", { signal: AbortSignal.timeout(1200) });
        const j = await r.json();
        return !!(j && j.name === "agent-memory");
      } catch {
        return false;
      }
    };
    if (!(await healthy())) {
      const authArgs = flags.auth === true ? [] : ["--no-auth"];
      const useRust = process.platform === "win32" && existsSync(gatewayBin);
      if (useRust) {
        try {
          const backendPort = await pickFreePort();
          const backend = spawn(process.execPath, [guiScript, "--backend-only", "--host", "127.0.0.1", "--port", String(backendPort), "--public-port", String(portNum), "--data-dir", dataRoot, "--project", flags.project || process.cwd(), ...authArgs], { detached: true, stdio: "ignore", windowsHide: true });
          backend.unref();
          const gw = spawn(gatewayBin, ["--host", "127.0.0.1", "--port", String(portNum), "--gui-dir", guiDir, "--backend-port", String(backendPort), "--data-dir", dataRoot, "--project", flags.project || process.cwd(), "--product-version", VERSION, ...authArgs], { detached: true, stdio: "ignore", windowsHide: true });
          gw.unref();
          try { writeFileSync(join(dataRoot, "gui.pid"), JSON.stringify({ pid: gw.pid, backendPid: backend.pid, backendPort, version: VERSION, port: portNum, at: Date.now(), server: "rust" }), "utf8"); } catch {}
          for (let i = 0; i < 24 && !(await healthy()); i++) await new Promise((r) => setTimeout(r, 200));
          if (!(await healthy())) {
            // 启动阶段失败允许回退 Node 入口（运行中不切换）
            try { if (gw.pid) process.kill(gw.pid, "SIGTERM"); } catch {}
            try { if (backend.pid) process.kill(backend.pid, "SIGTERM"); } catch {}
            const child = spawn(process.execPath, [guiScript, "--port", String(portNum), "--data-dir", dataRoot, "--project", flags.project || process.cwd(), ...authArgs], { detached: true, stdio: "ignore", windowsHide: true });
            child.unref();
            for (let i = 0; i < 24 && !(await healthy()); i++) await new Promise((r) => setTimeout(r, 200));
          }
        } catch {}
      } else {
        try {
          const child = spawn(process.execPath, [guiScript, "--port", String(portNum), "--data-dir", dataRoot, "--project", flags.project || process.cwd(), ...authArgs], { detached: true, stdio: "ignore", windowsHide: true });
          child.unref();
        } catch {}
        for (let i = 0; i < 24 && !(await healthy()); i++) await new Promise((r) => setTimeout(r, 250));
      }
    }
    let rotatedProof = "";
    if (flags.rotate) {
      // 1.4.6（评审 P3-1）：调 GUI 热轮换端点，旧会话立即失效，不重启进程。
      const originBase = "http://127.0.0.1:" + portNum;
      try {
        const cur = readFileSync(authPath, "utf8").trim();
        const sres = await fetch(originBase + "/api/session", {
          method: "POST",
          headers: { "content-type": "application/json", origin: originBase },
          body: JSON.stringify({ browser: cur }),
        });
        const sj = await sres.json().catch(() => ({}));
        if (!sres.ok || !sj.token) throw new Error(sj.error || "HTTP " + sres.status);
        const rres = await fetch(originBase + "/api/gui/rotate", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + sj.token, origin: originBase },
          body: "{}",
        });
        const rj = await rres.json().catch(() => ({}));
        if (!rres.ok || !rj.url) throw new Error(rj.error || "HTTP " + rres.status);
        rotatedProof = String(rj.url).split("#k=")[1] || "";
      } catch (err) {
        out("凭据轮换失败：" + String(err && err.message ? err.message : err));
        process.exitCode = 1;
      }
      cliAudit({ type: "gui.rotate", action: "rotate", agent: "cli", detail: "port=" + portNum });
      if (!flags.json && rotatedProof) out("GUI 凭据已轮换，旧会话已失效");
    }
    if (flags.restart) {
      // P2-7：新后端（网关/后端）/health 就绪后才清空风暴历史并提交恢复审计；不就绪则保留历史并记失败。
      const histFile = join(dataRoot, "logs", "node-restarts.json");
      let histBefore = [];
      try { const a = JSON.parse(readFileSync(histFile, "utf8")); if (Array.isArray(a)) histBefore = a; } catch {}
      if (await healthy()) {
        let cleared = false;
        try { mkdirSync(join(dataRoot, "logs"), { recursive: true }); writeFileSync(histFile, "[]", "utf8"); cleared = true; } catch {}
        let newGuiPid = 0, newBackendPid = 0;
        try { const rawNew = JSON.parse(readFileSync(join(dataRoot, "gui.pid"), "utf8")); newGuiPid = Number(rawNew && rawNew.pid) || 0; newBackendPid = Number(rawNew && rawNew.backendPid) || 0; } catch {}
        cliAudit({ type: "node.restart.recovery-committed", action: "committed", agent: "cli", detail: "actor=cli source=cli-restart oldPid=" + oldGuiPidForAudit + " oldBackendPid=" + oldBackendPidForAudit + " newPid=" + newGuiPid + " newBackendPid=" + newBackendPid + " port=" + portNum + " health=ok blocked=false historyCleared=" + histBefore.length + " cleared=" + cleared });
      } else {
        cliAudit({ type: "node.restart.recovery-failed", action: "failed", ok: false, agent: "cli", detail: "actor=cli source=cli-restart reason=health-not-ready oldPid=" + oldGuiPidForAudit + " port=" + portNum + " history=kept count=" + histBefore.length + " blocked=kept" });
        process.exitCode = 1;
      }
    }
    if (flags.auth !== true) {
      // 1.4.7：默认免凭据、仅回环；不需要 browser-auth.dat，也不应因缺凭据返回非零。
      const url = "http://127.0.0.1:" + portNum + "/";
      if (flags.json) {
        out(JSON.stringify({ url, port: portNum, auth: false }));
      } else {
        out(url);
        if (!flags["no-open"]) {
          try {
            const opener =
              process.platform === "win32"
                ? ["cmd", ["/c", "start", "", url]]
                : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
            spawn(opener[0], opener[1], { detached: true, stdio: "ignore", windowsHide: true }).unref();
          } catch {}
        }
      }
      cliAudit({ type: "gui.open", action: "open", agent: "cli", detail: "port=" + portNum + " auth=false" });
    } else {
      let proof = rotatedProof;
      if (!proof) {
        try {
          proof = readFileSync(authPath, "utf8").trim();
        } catch {}
      }
      if (!proof) {
        out("GUI 凭据未生成：" + authPath + " 不存在（先运行 start-gui.cmd 或重新安装）");
        process.exitCode = 1;
      } else {
        const url = "http://127.0.0.1:" + portNum + "/#k=" + proof;
        if (flags.json) {
          out(JSON.stringify({ url, port: portNum, auth: true }));
        } else {
          out(url);
          if (!flags["no-open"]) {
            try {
              const opener =
                process.platform === "win32"
                  ? ["cmd", ["/c", "start", "", url]]
                  : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
              spawn(opener[0], opener[1], { detached: true, stdio: "ignore", windowsHide: true }).unref();
            } catch {}
          }
        }
        cliAudit({ type: "gui.open", action: "open", agent: "cli", detail: "port=" + portNum });
      }
    }
  } else {
    out("agent-memory CLI\n\n" +
      "  memory add \"内容\" [--kind fact|note|user|tool] [--scope global|project] [--title 标题] [--tags a,b] [--tool-log]\n" +
      "             [--priority 2|3|4] [--q1 --q2 --q3]（P0/P1 走候选，P5/P6 走 capture；全局只留 P0，scope=global 非 P0 需 --allow-global-non-p0；kind=tool 默认普通记录，--tool-log 写工具流水审计 A 层+30 天 TTL）\n" +
      "  memory priority <mem:id> <0-6>   （0=铁律，1–3=蒸馏层，4=明细，5=摘要，6=索引/归档；改级到 0/1 必须带 --confirm，缺值退出码 2，未裁决 L0/L1 冲突退出码 3；全局非 0 需 --allow-global-non-p0）\n" +
      "  memory p0-candidates [--json] | --confirm <id|all> | --reject <id> | --undo-reject <id> | --defer <id> [--days 7]\n" +
      "             | --merge <idA>,<idB> | --coexist <id> | --resolve <idA>,<idB> --keep keep-a|keep-b|merge|defer|reject\n" +
      "             | --quarantine-restore <id> | --quarantine-reisolate <id> | --quarantine-promote <id|all> --confirm（隔离候选；缺值/缺 confirm 退出码 2；L0/L1 冲突退出码 3）\n" +
      "             [--sync]（完整事务 + 建向量）[--embed]（快写 + 建向量）[--conflict]（相似检查）\n" +
      "  memory disable <id...> | memory enable <id...>（全局清单忽略/恢复启用，审计 memory.disable/enable）\n" +
      "  记忆分层（v7 官方）：R0 全局铁律 / R1 项目铁律 / M 项目记忆 / T 场景策略 / H 用户画像 / G 治理与蒸馏 / A 原始归档；旧 P0–P6 仅作兼容别名\n" +
      "  memory search \"关键词\" [--layer R0|R1|M|T|H|G|A] [--condition \"layer=R0,scope=global,kind=fact,tag=...,status=active\"] [--scope all|global|project] [--limit 20] [--json]\n" +
      "  memory list [--layer ...] [--condition \"layer=M,kind=fact,status=active\"] [--limit 20] [--scope ...] [--status active|disabled|all] [--json]\n" +
      "  memory forget <mem:id> --confirm（删除前自动生成部分备份；缺 --confirm 退出码 2 不删）\n" +
      "  memory stats [--json]\n" +
      "  memory config [--apply '{\"hotWindow\":5000}'] [--clear] [--agent codex|opencode|pi|workbuddy|loomy]\n" +
      "  memory selfcheck [--fix] [--agent all|opencode|codex|workbuddy|pi|loomy] [--json]（doctor + 缓存命中审计）\n" +
      "  memory logs status|tail|rotate|clean [--file 相对路径] [--lines 200] [--yes] [--json]（clean 默认 dry-run）\n" +
      "  memory logs config [--json]\n" +
      "  memory mcp list [--query Q] [--status on|off] [--running running|stopped|error] [--transport remote|stdio] [--refresh] [--json]\n" +
      "  memory mcp toggle <id> --on|--off | edit <id> --name N --description D --agents a,b --autostart on|off\n" +
      "  memory mcp latest [--repo Chenxg-2024/plugin-glm] [--refresh] [--json]\n" +
      "  memory mcp install --github Chenxg-2024/plugin-glm --agents opencode,codex --yes [--force] [--autostart] [--sha256 H] [--no-run-installer] [--allow-downgrade] [--allow-zipball] [--dry-run] [--json]\n" +
      "  memory mcp install --dir <zip|dir> --agents opencode --yes [--force] [--autostart] [--confirm-l3] [--no-run-installer] [--dry-run] [--json]\n" +
      "  memory mcp capabilities [--json]\n" +
      "  memory mcp log [--lines N] [--json]\n" +
      "  memory mcp probe <id> [--deep] [--json]\n" +
      "  memory mcp inspect [--json]\n" +
      "  memory mcp adopt --dir <预留target> --agents opencode [--yes] [--autostart] [--dry-run] [--json]\n" +
      "  memory mcp rollback <id> --yes [--dry-run] [--restore-config] [--json]\n" +
      "  memory mcp delete|uninstall <id> --yes [--keep-skill] | refresh | start <id> | stop <id> | toggle <id> --on|--off | global --on|--off\n" +
  "  memory mcp validate <dir|id> [--profile official|local|dev] [--tier L0-L3] [--json]（默认 official 标准合规）\n" +
  "  memory mcp admit <dir|id> [--profile official|local|dev] [--tier L0-L3] [--yes] [--confirm-l3] [--dry-run] [--legacy-identity] [--json]（official 标准合规自动准入；allowlist 仅可选信任提示；L3 需 --yes + --confirm-l3）\n" +
  "  memory mcp tools <id> [--json]\n" +
  "  memory mcp ticket list|show|revoke [<id>] [--yes] [--json]\n" +
  "  memory mcp pause <id> --yes [--json] | resume <id> --yes [--json] | upgrade <dir|id> --yes [--confirm-l3] [--no-run-installer] [--dry-run] [--json]\n" +
  "  memory mcp test-token [<id>|--path <dir>] [--ttl N] [--json] | test [<id>|<path>] [--suites manifest,error-envelope,...] [--yes] [--dry-run] [--json]\n" +
  "  memory mcp reconcile | revalidate <id> --yes | ops [--limit N] | capabilities [--json]\n" +
      "  memory tune [--apply] [--if-empty] [--profile cache|balanced|quality|auto] [--agent codex|opencode|pi|workbuddy|loomy] [--json]\n" +
      "  memory cache-audit [--agent all|opencode|codex|workbuddy|pi|loomy] [--limit 300] [--since 24h|last-tune] [--db 路径] [--json]\n" +
      "  memory cache-standard [--agent all|...] [--limit 5000] [--json]（按 64k/128k/192k/262k/400k/1M 分档判定）\n" +
      "  memory tune ... [--context 128k]（按上下文档位推荐注入参数）\n" +
      "  memory conflicts [--threshold 0.7] [--limit 30] [--json]\n" +
      "  memory merge <id1> <id2> [...] [--dry-run] [--json]（自动合并蒸馏）\n" +
      "  memory merge-similar [--threshold 0.7] [--limit 30] [--apply] [--json]\n" +
      "  memory digest [--items 20] [--file 路径]\n" +
      "  memory import [--source all|codex,workbuddy,opencode,pi,hindsight] [--mode 30d|90d] [--from 2026-01-01] [--to 2026-11-20]\n" +
      "                [--scope all|global|project] [--hindsight-url http://127.0.0.1:8888] [--bank ID] [--list-banks]\n" +
      "                [--hermes-home DIR] [--dry-run] [--yes] [--json]\n" +
      "  memory export [--out memory-bundle.zip] [--json]\n" +
      "  memory import-bundle --bundle {zip} [--json]\n" +
      "  memory backup [--kind daily|weekly|monthly] [--list] [--json]\n" +
      "  memory restore --file {备份路径} [--yes]\n" +
      "  memory doctor [--fix] [--secrets] [--json]\n" +
      "  memory recover [--file {备份路径}] [--yes]\n" +
      "  memory purge [--scope project|global] [--yes] [--json]\n" +
      "  memory gc [--json] [--wal [--yes]] | [--clean --yes]（--wal：只读演练/只归档；--clean：删除所有 wal-archive）\n" +
      "  memory coldread [--days 30] [--json]（只读冷读审计）\n" +
      "  memory vec [--backfill] [--limit 20] [--json]\n" +
      "  memory redact [\"文本\"] [--mode balanced|strict|off] [--apply] [--json]\n" +
      "  memory rules [--limit 20] [--json]\n" +
      "  memory p0-check [--json]（P0 铁律在场与索引完整性；失败返回非零）\n" +
      "  memory p0-bootstrap [--json]（空库/缺条时写入模板 P0，不覆盖已有）\n" +
      "  memory repair-rules [--json]（按真实记录重建 P0 索引）\n" +
      "  memory governance init|check|sync|classify|upgrade ...（三件套/覆盖率/旧项目迁移）\n" +
      "  memory governance consistency --project <dir> [--json] [--package <dir>] [--runtime <dir>] [--release]\n" +
      "  memory mcp list|detect|latest|install|adopt|enable|disable|autostart|start|stop|uninstall ...（MCP 插件管理）\n" +
      "  memory projects stats|repair [--apply]|assign --pid <id> --path <dir> [--apply]\n" +
      "  memory projects bind --path <dir> [--pid <pid>] [--name N] [--force] [--allow-missing] | unbind --path <dir> [--remove-registry]\n" +
      "  memory projects export --out <snapshot.json> | import --file <snapshot.json> [--replace] --yes | lookup --path <dir>\n" +
      "  memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive ...（三层账）\n" +
      "  memory rollback --list | --to <runtime-*>（一键回滚）\n" +
      "  memory orphans [--apply] [--json]（梳理无项目归属记忆；--apply 归入 P5）\n" +
      "  memory migration-status [--json]（非旧版升级提示：其他项目/外部记忆源）\n" +
      "  memory skill list|install|set-priority|disable|enable|index ...\n" +
      "  memory habits [--min 3] [--mark] [--json]\n" +
      "  memory distill [--items 40] [--from FILE] [--cross-project] [--min-projects 2] [--promote] [--json]\n" +
      "  memory distill auto [--apply] [--p5-only] [--max 20] [--lock-dir DIR] | undo <runId> | status\n" +
      "  memory capture status|turn --text T|cleanup [--dry-run] | memory cleanup [--dry-run]（过期临时清理；删前统计并备份）\n" +
      "  memory conversations sync [--project <dir>] [--if-stale] [--force] [--host cli] [--json]（只读宿主会话库同步项目结论；autoConclusion=off 默认跳过）\n" +
      "  memory conversations status [--project <dir>] [--json]（只读 count/状态，不显示正文）\n" +
      "  memory handoff \"结论\" [--project <dir>] [--json]（显式交接 1–4000 字符；TTL 内同文本幂等；source=cli）\n" +
      "  memory mark-agent <id...> --agent <name>（注入命中后打调用 agent 标）\n" +
      "  memory migrate（旧记录自动迁移：补 projectName / runtime.version）\n" +
      "  memory audit [--type X] [--action Y] [--agent Z] [--from 2026-01-01] [--to 2026-12-31] [--limit 200] [--json]\n" +
      "  memory jobs [--items N] [--json]\n" +
      "  memory gui [--port 8784] [--no-open] [--json]（打开带本机凭据的 GUI 链接）\n" +
      "  memory help\n\n" +
      "--project {目录} 指定项目（默认当前目录）");
  }
} catch (err) {
  out("错误：" + String(err && err.message ? err.message : err));
  process.exitCode = 1;
} finally {
  try {
    if (["add", "import", "import-bundle", "restore"].indexOf(cmd) >= 0) {
      await autoBackupIfDue(mem, { dataDir: flags["data-dir"] });
    }
  } catch {
    // 备份失败不影响主流程
  }
  mem.flush();
}
