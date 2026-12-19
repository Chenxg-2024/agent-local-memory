// 自诊断与自愈：检查存储/锁/计数/向量/备份/模型，给出可执行的修复建议
import { existsSync, statSync, readFileSync, unlinkSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { resolveDataDir } from "./paths.mjs";
import { fileURLToPath } from "node:url";
import { listBackups, restoreBackup } from "./backup.mjs";
import { verifyModelIntegrity } from "./memory-engine.mjs";
import { scanSecrets } from "./redact.mjs";
import { isSupportedNodeVersion, MIN_NODE_VERSION } from "./node-resolve.mjs";

const LOCK_STALE_MS = 15000;
const MAX_ORPHAN_RATIO = 0.2;

function engineDir() {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return "";
  }
}

function checkModel() {
  const dir = engineDir();
  if (!dir) return { ok: true, detail: "跳过（路径不可解析）" };
  const base = join(dir, "..", "models", "bge-small-zh-v1.5");
  const files = ["config.json", "wordpiece.json", join("onnx", "model_quantized.onnx")];
  const missing = files.filter((f) => !existsSync(join(base, f)));
  const runtime = existsSync(join(dir, "..", "node_modules", "onnxruntime-node", "package.json"));
  let integrity = { ok: true, skipped: true, reason: "" };
  if (!missing.length) integrity = verifyModelIntegrity(base);
  return {
    ok: missing.length === 0 && runtime && integrity.ok,
    detail: missing.length
      ? "缺少模型文件: " + missing.join(", ")
      : !runtime
        ? "缺少 onnxruntime-node（将退回纯关键词）"
        : !integrity.ok
          ? "模型校验失败: " + integrity.reason
          : integrity.skipped
            ? "模型与运行时齐全（无 manifest，跳过校验）"
            : "模型与运行时齐全（sha256 通过）",
    autoFix: false,
  };
}

/** 体检：返回 { ok, problems:[{id,severity,detail,fix}] }。 */
export async function doctor(mem, store, options = {}) {
  const problems = [];
  const notes = [];
  const dataDir = resolveDataDir(options.dataDir);

  // 0) 1.5.11-fixed：已安装运行时若采用系统 Node，复验当前实际路径与版本。
  try {
    const dir = engineDir();
    const markerFile = dir ? join(dir, "..", "runtime", "system-node.json") : "";
    if (markerFile && existsSync(markerFile)) {
      let mk = null;
      try { mk = JSON.parse(readFileSync(markerFile, "utf8")); } catch {}
      let current = "";
      let ok = false;
      if (mk && mk.path && existsSync(String(mk.path))) {
        try {
          const rr = spawnSync(String(mk.path), ["-p", "process.versions.node"], { encoding: "utf8", timeout: 5000, windowsHide: true });
          current = String(rr.stdout || "").trim();
          ok = rr.status === 0 && isSupportedNodeVersion(current);
        } catch {}
      }
      if (!ok) {
        problems.push({
          id: "system-node-unavailable",
          severity: "medium",
          detail: "运行时采用系统 Node，但当前不可用或版本低于 " + MIN_NODE_VERSION + "（记录 " + String(mk && mk.version || "?") + "，实际 " + (current || "缺失") + "）",
          fix: "安装 Node.js ≥" + MIN_NODE_VERSION + " 后重试，或重跑安装器（-UseBundledNode）恢复包内 Node",
          autoFix: false,
        });
      }
    }
  } catch {}

  // 1) 快照/分片 meta 完整性
  try {
    const snapPath = store.snapPath || store.metaPath;
    if (snapPath) {
      const st = statSync(snapPath);
      if (st.size > 0) JSON.parse(readFileSync(snapPath, "utf8"));
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      problems.push({
        id: "snapshot-corrupt",
        severity: "high",
        detail: "快照无法解析（" + String(err.message || err).slice(0, 80) + "）",
        fix: "memory doctor --fix（按日志重建）",
        autoFix: true,
      });
    }
  }
  if (store.needsRepair) {
    problems.push({
      id: "needs-repair",
      severity: "high",
      detail: store.repairNote || "存储被标记为需修复",
      fix: "memory doctor --fix",
      autoFix: true,
    });
  }

  // 2) 锁残留
  try {
    const st = statSync(store.lockPath);
    const age = Date.now() - st.mtimeMs;
    const staleMs = Number(store.lockStaleMs) > 0 ? Number(store.lockStaleMs) : LOCK_STALE_MS;
    if (age > staleMs) {
      problems.push({
        id: "stale-lock",
        severity: "medium",
        detail: "锁文件已存在 " + Math.round(age / 1000) + " 秒（可能是崩溃残留）",
        fix: "memory doctor --fix（抢占过期锁）",
        autoFix: true,
      });
    }
  } catch {
    // 无锁正常
  }

  // 3) 计数与窗口一致性
  store.refresh(true);
  const optRaw = store.map.get("meta:opts");
  const optSet = optRaw && typeof optRaw === "object" && optRaw.set && typeof optRaw.set === "object" ? optRaw.set : optRaw || {};
  const recentCap = Math.max(1, Number(optSet.hotWindow) || 5000);
  const factCap = Math.max(1, Number(optSet.factMax) || 2000);
  const countMismatch = () => {
    let n = 0;
    const domainCounts = typeof store.recordCountsByDomain === "function" ? store.recordCountsByDomain() : null;
    for (const [k, v] of store.map) {
      if (!k.startsWith("meta:count:")) continue;
      const dom = k.slice("meta:count:".length);
      const recent = store.map.get("meta:recent:" + dom);
      const facts = store.map.get("meta:facts:" + dom);
      const recentLen = Array.isArray(recent) ? recent.length : 0;
      const factLen = Array.isArray(facts) ? facts.length : 0;
      const actual = domainCounts ? Number(domainCounts[dom] || 0) : recentLen + factLen;
      const count = Number(v) || 0;
      // 真实记录数口径不受 hotWindow/factMax 封顶影响；活跃写者下 state 可能落后 1 条，留 1 条容差。
      const tolerance = domainCounts ? 1 : Math.max(64, Math.round(actual * 0.02));
      if (Math.abs(count - actual) > tolerance) n++;
    }
    return n;
  };
  let mismatch = countMismatch();
  if (mismatch > 0) {
    // 提交顺序是 records → state；活跃写者可能让首轮读到“新记录+旧计数”。重载一次再判。
    store.refresh(true);
    mismatch = countMismatch();
  }
  if (mismatch > 0) {
    problems.push({
      id: "count-mismatch",
      severity: "medium",
      detail: mismatch + " 个域的计数与窗口不一致",
      fix: "memory doctor --fix（重算计数/窗口）",
      autoFix: true,
    });
  }
  // 1.5.11 P3#1：meta.counts.records 删除后滞后，doctor 告警并可修复。
  try {
    const actualTotal = typeof store.recordCount === "function" ? store.recordCount() : null;
    const metaTotal = store.meta && store.meta.counts ? Number(store.meta.counts.records) : null;
    if (actualTotal !== null && metaTotal !== null && metaTotal !== actualTotal) {
      problems.push({
        id: "meta-counts-lag",
        severity: "low",
        detail: "meta.counts.records=" + metaTotal + "，实际=" + actualTotal + "（删除后计数滞后）",
        fix: "memory doctor --fix（重算 meta.counts）",
        autoFix: true,
      });
    }
  } catch {}

  // 3.1) 压缩失败 / 日志超限
  const journal = typeof store.compactStatus === "function" ? store.compactStatus() : null;
  if (journal) {
    if (journal.compactFailures > 0) {
      problems.push({
        id: "compact-failed",
        severity: "low",
        detail: "日志压缩失败 " + journal.compactFailures + " 次" + (journal.lastCompactError ? "（最近：" + journal.lastCompactError + "）" : ""),
        fix: "检查磁盘/杀毒占用；下次读写或 `memory gc` 会自动重试",
        autoFix: false,
      });
    }
    const maxWal = Number(journal.maxJournalBytes) || 0;
    const oldBytes = Number(journal.oldBytes) || 0;
    const todayBytes = Number(journal.todayBytes) || 0;
    if (maxWal > 0 && oldBytes > maxWal) {
      problems.push({
        id: "wal-bloat",
        severity: "medium",
        detail:
          "历史 WAL " +
          Math.round(oldBytes / 1024 / 1024) +
          "MB 超过阈值 " +
          Math.round(maxWal / 1024 / 1024) +
          "MB（总计 " +
          Math.round(journal.journalBytes / 1024 / 1024) +
          "MB，今日 " +
          Math.round(todayBytes / 1024 / 1024) +
          "MB）",
        fix: "先备份 state/meta/records，再运行 memory gc --wal --yes（只归档）；确认后 memory gc --wal --clean",
        autoFix: false,
      });
    } else if (maxWal > 0 && todayBytes > maxWal) {
      notes.push(
        "今日 WAL " +
          Math.round(todayBytes / 1024 / 1024) +
          "MB 超过阈值；审计日志，手动 gc --wal --yes 会整目录归档（含今日）",
      );
    }
    if (Number(journal.oversizeOps) > 0) {
      problems.push({
        id: "wal-oversize-op",
        severity: "low",
        detail: "有 " + journal.oversizeOps + " 条超过 256KB 的 WAL op 未写审计日志（records/state 已落盘）",
        fix: "检查超大写入来源；必要时拆分单条记录",
        autoFix: false,
      });
    }
  }

  // 4) 孤儿向量
  let vecCount = 0;
  let orphan = 0;
  for (const k of store.map.keys()) {
    if (k.startsWith("vec:") && k !== "vec:meta") {
      vecCount++;
      if (!store.map.has(k.slice(4))) orphan++;
    }
  }
  if (vecCount > 0 && orphan / vecCount > MAX_ORPHAN_RATIO) {
    problems.push({
      id: "orphan-vectors",
      severity: "low",
      detail: orphan + "/" + vecCount + " 条向量没有对应条目",
      fix: "memory gc",
      autoFix: false,
    });
  } else if (orphan > 0) {
    notes.push("孤儿向量 " + orphan + " 条（占比低，可 `memory gc` 清理）");
  }

  // 5) 备份
  if (options.secrets === true) {
    store.refresh(true);
    let flagged = 0;
    const samples = [];
    for (const [k, v] of store.map) {
      if (!k.startsWith("mem:") || !v || typeof v !== "object" || typeof v.text !== "string") continue;
      const rules = scanSecrets((v.title || "") + "\n" + v.text);
      if (!rules.length) continue;
      flagged++;
      if (samples.length < 10) samples.push({ id: k, rules: [...new Set(rules)].slice(0, 5) });
    }
    if (flagged) {
      problems.push({
        id: "secrets-found",
        severity: "high",
        detail: flagged + " 条历史记忆疑似包含秘密（样本：" + samples.map((x) => x.id).join(", ") + "）",
        fix: "memory redact --apply",
        autoFix: false,
      });
    } else {
      notes.push("秘密扫描：未发现高置信秘密");
    }
  }

  const backups = listBackups(dataDir);
  if (!backups.length) {
    notes.push("还没有备份；建议执行 `memory backup`（之后每天自动一次）");
  } else {
    const latest = backups[0];
    const day = latest.name.slice(0, 10);
    const ageDays = Math.round((Date.now() - new Date(day + "T00:00:00").getTime()) / 86400000);
    if (ageDays > 7) {
      problems.push({
        id: "backup-stale",
        severity: "medium",
        detail: "最近备份是 " + day + "（" + ageDays + " 天前）",
        fix: "memory backup",
        autoFix: false,
      });
    }
  }

  // 6) 模型/运行时
  const model = checkModel();
  if (!model.ok) {
    problems.push({
      id: "model-or-runtime",
      severity: "low",
      detail: model.detail,
      fix: "重新解压包内的 models 与 node_modules（或继续用纯关键词）",
      autoFix: false,
    });
  }

  // 7) 多版本插件目录（只统计有可加载入口的目录，避免把已禁用的旧运行时误报为重复插件）
  try {
    const home = options.home || homedir();
    const pdir = join(home, ".config", "opencode", "plugins");
    if (existsSync(pdir)) {
      const entries = readdirSync(pdir);
      const names = entries.filter((n) => {
        if (!/local-memory|agent-local-memory/.test(n)) return false;
        const p = join(pdir, n);
        try {
          if (statSync(p).isDirectory()) {
            return existsSync(join(p, "local-memory.ts")) || existsSync(join(p, "local-memory.js"));
          }
        } catch {
          return false;
        }
        return /^(local-memory|agent-memory)\.(ts|js)$/.test(n) || n === "agent-local-memory";
      });
      if (names.length > 1) {
        problems.push({
          id: "multiple-plugin-dirs",
          level: "medium",
          severity: "medium",
          detail: "发现多个可加载的记忆插件目录：" + names.join(", "),
          fix: "只保留一个 agent-local-memory 运行时（最新版本），其余移出 plugins 目录",
          autoFix: false,
        });
      }
    }
  } catch {
    // ignore
  }

  // 8) 1.5.12 P0：项目绑定/自动捕获提示 + 最近 hook.cwd-missing 警告（仅提示，不阻断体检）。
  try {
    const st = await mem.stats();
    if (!st.projectRegistered && st.projectCount === 0) {
      notes.push(
        "project-unbound：当前项目域 0 条且未登记绑定（" + st.projectId + "）；可 memory projects bind --path <项目根> 或显式 memory add --scope project 写入",
      );
    }
    if (st.autoCapture === "off") {
      notes.push("auto-capture-off：autoCapture=off（不自动捕获；需要时 memory config --apply '{\"autoCapture\":\"prompt\"}'）");
    }
    try {
      const logFile = join(dataDir, "logs", "engine", "agent-memory.log");
      if (existsSync(logFile)) {
        const raw = readFileSync(logFile, "utf8").split(/\r?\n/).slice(-2000);
        const n = raw.filter((line) => line.includes("hook.cwd-missing")).length;
        if (n > 0) notes.push("hook.cwd-missing：近期日志出现 " + n + " 次 hook 事件缺目录（已跳过项目域读写，不再回退宿主安装目录）");
      }
    } catch {}
    // 1.5.13：对话结论同步超时/连续失败计数（logs/conversation-sync-failures.json；无正文）。
    try {
      const ff = join(dataDir, "logs", "conversation-sync-failures.json");
      if (existsSync(ff)) {
        const fj = JSON.parse(readFileSync(ff, "utf8"));
        const cnt = Math.max(0, Number(fj && fj.count) || 0);
        const cons = Math.max(0, Number(fj && fj.consecutive) || 0);
        if (cnt > 0) {
          notes.push(
            "conversation-sync-failures：累计 " + cnt + " 次、连续 " + cons + " 次超时/失败（最近 host=" +
              String((fj && fj.lastHost) || "?") + " reason=" + String((fj && fj.lastReason) || "?") +
              "）；可运行 memory conversations status 查看；检查宿主/provider 超时或临时关闭 autoConclusion",
          );
        }
      }
    } catch {}
  } catch {}

  let fixed = null;
  if (options.fix === true && problems.some((p) => p.autoFix)) {
    try {
      fixed = await store.repair();
      problems.length = 0;
      problems.push(
        ...(await doctor(mem, store, { dataDir })).problems,
      );
    } catch (err) {
      notes.push("自动修复失败: " + String(err).slice(0, 120));
    }
  }

  return { ok: problems.length === 0, problems, notes, fixed };
}

/** 从最新备份恢复（缺省 dry-run）。 */
export async function recoverLatest(mem, options = {}) {
  const dataDir = resolveDataDir(options.dataDir);
  let file = options.file;
  if (!file) {
    const list = listBackups(dataDir);
    if (!list.length) throw new Error("没有任何备份可恢复；先用 memory backup 创建");
    file = list[0].path;
  }
  return await restoreBackup(mem, file, { yes: options.yes === true });
}