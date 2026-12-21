// 数据目录 / 日志目录 / GUI 开关的单一解析入口。
//
// 为什么要这一层（1.4.7 三轮整改，实测根因）：
// 测试进程过去直接落到真实库与真实日志——本机抓到过测试往 ~/.agent-memory 写条目
// （records/2026-12.jsonl 里出现 ses_test0001、p_4fd89e3cd04010b4「片段填充/本仓库用 pnpm」等测试条目），
// 还往 %TEMP%\opencode\local-memory.log 灌测试噪音、并自启动 GUI。
// 现在测试跑批把沙箱变量设进子进程（AGENT_MEMORY_DIR / AGENT_MEMORY_LOG_DIR / AGENT_MEMORY_NO_GUI），
// 整条链路（引擎、插件、审计、备份、习惯、hook）统一改道沙箱；宿主不设这些变量，行为不变。
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, writeFileSync, lstatSync, realpathSync, renameSync, rmSync, readFileSync, copyFileSync, existsSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";

const { env } = process;

function setOrEmpty(v) {
  return typeof v === "string" && v.trim() ? v.trim() : "";
}

/** 沙箱数据目录（未设变量时为空字符串）。 */
export function sandboxDataDir() {
  return setOrEmpty(env.AGENT_MEMORY_DIR);
}

/** 真实数据目录（宿主默认位置）。 */
export function realDataDir() {
  return join(homedir(), ".agent-memory");
}

function samePath(a, b) {
  const norm = (s) => String(s).replace(/[\\/]+$/g, "").replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * 解析数据目录。
 * 规则（1.4.7 三轮）：显式传进来的目录照旧用（测试自己的临时目录不受影响）；
 * 只有「没传参数」或「传的就是真实数据目录」这两种会落到真实库的情形，才在沙箱变量存在时改道沙箱。
 */
export function resolveDataDir(explicit) {
  const given = typeof explicit === "string" && explicit.trim() ? explicit.trim() : "";
  const real = realDataDir();
  if (given && !samePath(given, real)) return given;
  // v0.4 协议：显式参数（非真实路径） > AGENT_MEMORY_DATA_DIR（受管子进程注入） > AGENT_MEMORY_DIR（沙箱） > 默认。
  const managedData = setOrEmpty(env.AGENT_MEMORY_DATA_DIR);
  if (managedData) return managedData;
  const sandbox = sandboxDataDir();
  if (sandbox) return sandbox;
  return given || real;
}

/** 插件调试日志目录：数据目录 logs/plugin；可由 AGENT_MEMORY_LOG_DIR 覆盖（测试沙箱）。 */
export function pluginLogDir() {
  return setOrEmpty(env.AGENT_MEMORY_LOG_DIR) || join(resolveDataDir(), "logs", "plugin");
}

/** 旧日志目录（只读兼容 / 历史清理），不再作为默认写入位置。 */
export function legacyPluginLogDir() {
  return join(tmpdir(), "opencode");
}

/**
 * 迁移旧日志目录中的待导入文件/日志到新目录（首次调用一次）：
 * - 优先 rename；跨盘失败则 copy + unlink。
 * - 新路径已存在则跳过，不覆盖。
 * 返回 { movedImport, movedLog, legacyDir, targetDir }。
 */
export function migrateLegacyPluginFiles(opts = {}) {
  const explicitLegacy = typeof opts.legacyDir === "string" && opts.legacyDir.trim() ? opts.legacyDir.trim() : "";
  const legacyDir = explicitLegacy || legacyPluginLogDir();
  const targetDir = opts.targetDir || pluginLogDir();
  const result = { movedImport: false, movedLog: false, legacyDir, targetDir };
  // 沙箱默认不碰真实 %TEMP%/opencode，只有显式传 legacyDir 才允许（测试）。
  if (!explicitLegacy && inSandbox()) return result;
  if (String(legacyDir).toLowerCase() === String(targetDir).toLowerCase()) return result;
  try {
    mkdirSync(targetDir, { recursive: true });
  } catch {
    return result;
  }
  const pairs = [
    ["local-memory-import.jsonl", "movedImport"],
    ["local-memory.log", "movedLog"],
  ];
  for (const [name, key] of pairs) {
    const src = join(legacyDir, name);
    const dst = join(targetDir, name);
    if (!existsSync(src) || existsSync(dst)) continue;
    try {
      renameSync(src, dst);
      result[key] = true;
    } catch {
      try {
        copyFileSync(src, dst);
        unlinkSync(src);
        result[key] = true;
      } catch {}
    }
  }
  return result;
}
export function pluginLogFile() {
  return join(pluginLogDir(), "local-memory.log");
}
export function pluginDebugFlag() {
  return join(pluginLogDir(), "local-memory.debug");
}
/** 导入器文件路径也随日志目录改道，避免测试抢真实待导入文件。 */
export function pluginImportPath() {
  return join(pluginLogDir(), "local-memory-import.jsonl");
}

/** 测试隔离变量（AGENT_MEMORY_TEST=1）。 */
export function testIsolationEnv() {
  return env.AGENT_MEMORY_TEST === "1";
}

/** 沙箱里禁止自启动 GUI：测试不得拉起真实 GUI 进程。 */
export function guiDisabled() {
  return env.AGENT_MEMORY_NO_GUI === "1";
}

/** 是否处于沙箱（任一变量设定即为沙箱）。 */
export function inSandbox() {
  return Boolean(sandboxDataDir() || setOrEmpty(env.AGENT_MEMORY_LOG_DIR) || guiDisabled());
}

/**
 * 开沙箱（跑批用）：把数据目录、插件日志目录、GUI 开关一次性设进本进程，
 * 子进程继承后即可让整条链路离真实库与真实日志。返回沙箱路径供打印/清理。
 */
export function openSandbox(root) {
  const data = join(root, "data");
  const logs = join(root, "logs");
  env.AGENT_MEMORY_DIR = data;
  env.AGENT_MEMORY_LOG_DIR = logs;
  env.AGENT_MEMORY_NO_GUI = "1";
  // 1.5.13：测试模式（禁止自动结论同步读取真实宿主会话库；子进程继承）。
  env.AGENT_MEMORY_TEST = "1";
  mkdirSync(data, { recursive: true });
  mkdirSync(logs, { recursive: true });
  return { root, data, logs };
}

/** 给单个测试换沙箱子目录（跑批逐项调用，测试之间互不污染）。 */
export function setSandboxDataDir(dir) {
  env.AGENT_MEMORY_DIR = dir;
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 统一临时根（1.5.6 P0-5）：<数据目录>/tmp。 */
export function tmpRoot() {
  return join(resolveDataDir(), "tmp");
}

function tempSegment(value, fallback) {
  let s = String(value || "")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 40)
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!s) s = fallback;
  // Windows 保留设备名不做目录名。
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = "_" + s;
  return s;
}

function assertNoLink(dir, label) {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error("临时根不能是符号链接: " + label);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
}

function assertInside(dir, root) {
  const norm = (p) => realpathSync(p).replace(/\\/g, "/").toLowerCase();
  const d = norm(dir);
  const r = norm(root);
  if (d !== r && !d.startsWith(r + "/")) throw new Error("临时目录逃逸统一根: " + dir);
}

/**
 * 在统一临时根下创建带所有权标记的临时目录。
 * 目录：tmp/<host>/<purpose>-<pid>-<rand>/.alm-owner.json
 * - 128-bit 随机名 + 独占 mkdir（EEXIST 重试）
 * - owner 用 .tmp + rename 原子落盘；失败回删目录
 * - tmp 根与 host 目录拒绝符号链接；目录 realpath 必须仍在统一根内
 * - TTL 默认 24h，导入/导出/打包 6h；long 任务可 touchTempDir() 续期
 */
export function makeTempDir(host = "plugin", purpose = "tmp") {
  const h = tempSegment(host, "plugin");
  const p = tempSegment(purpose, "tmp");
  const root = join(tmpRoot(), h);
  assertNoLink(tmpRoot(), "tmp");
  assertNoLink(root, h);
  mkdirSync(root, { recursive: true });
  let dir = "";
  for (let i = 0; i < 5; i++) {
    const candidate = join(root, `${p}-${process.pid}-${randomBytes(16).toString("hex")}`);
    try {
      mkdirSync(candidate);
      dir = candidate;
      break;
    } catch (err) {
      if (err && err.code === "ENOENT") {
        // root 被并发清理：重建后继续本次重试。
        try {
          mkdirSync(root, { recursive: true });
        } catch {}
        continue;
      }
      if (!err || err.code !== "EEXIST") throw err;
    }
  }
  if (!dir) throw new Error("临时目录创建失败：随机名连续冲突");
  try {
    assertInside(dir, tmpRoot());
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
  const now = Date.now();
  const ttlMs = /import|export|bundle/.test(p) ? 6 * 3600000 : 24 * 3600000;
  const owner = {
    v: 1,
    owner: "alm",
    host: h,
    purpose: p,
    pid: process.pid,
    // 进程启动时间由 uptime 反推，受时钟漂移影响约秒级；A3 与系统启动时间比对容差 ≥2s。
    procStartedAt: new Date(now - process.uptime() * 1000).toISOString(),
    createdAt: new Date(now).toISOString(),
    heartbeatAt: new Date(now).toISOString(),
    ttlMs,
  };
  const finalFile = join(dir, ".alm-owner.json");
  try {
    writeFileSync(finalFile + ".tmp", JSON.stringify(owner, null, 2) + "\n", "utf8");
    renameSync(finalFile + ".tmp", finalFile);
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
  return dir;
}

/** 长任务续期：更新 owner 的 heartbeatAt；失败返回 false，不抛。 */
export function touchTempDir(dir) {
  const file = join(dir, ".alm-owner.json");
  try {
    const owner = JSON.parse(readFileSync(file, "utf8"));
    owner.heartbeatAt = new Date().toISOString();
    writeFileSync(file + ".tmp", JSON.stringify(owner, null, 2) + "\n", "utf8");
    renameSync(file + ".tmp", file);
    return true;
  } catch {
    return false;
  }
}
