// alm-mcp-v1 v1.4 Manifest 完整校验与哈希（A06；规范 §3/§5/§6 H1–H5/H11/H12）
// 纯函数/只读：不写盘、不启动进程、不访问网络；treeHash 只读 sourceDir。
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, lstatSync, existsSync, realpathSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { env as hostEnv } from "node:process";
import { VERSION } from "./version.mjs";

export const STANDARD = "alm-mcp-v1";
export const STANDARD_VERSION = "1.5";
export const PRODUCT_VERSION = VERSION;
export const RESERVED_IDS = new Set(["memory", "memory_handoff", "alm", "system"]);
export const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];
export const PERMISSIONS = ["network.loopback", "fs.plugin_root", "skill.manage", "agents.manage", "network.external"];
export const TIERS = ["L0", "L1", "L2", "L3"];
export const PROFILES = ["official", "local", "dev"];
export const H2_MAX_FILES = 10000;
export const H2_MAX_BYTES = 200 * 1024 * 1024;
const ID_RE = /^[a-z][a-z0-9._-]{2,47}$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[a-f0-9]{64}$/i;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHELL_NAMES = new Set(["cmd.exe", "cmd", "powershell.exe", "powershell", "pwsh.exe", "pwsh"]);
const SHELL_EXT_RE = /\.(cmd|bat|ps1)$/i;
const SECRET_KEY_RE = /^(?:password|passwd|pwd|secret|clientsecret|token|accesstoken|refreshtoken|idtoken|apikey|api_key|authorization|cookie|privatekey|private_key)$/i;
const SECRET_VAL_RES = [
  /(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie)\s*[:=]\s*\S+/i,
  /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const normSep = (s) => String(s || "").replace(/\\/g, "/");
const safeRel = (p) => {
  const s = normSep(p);
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.startsWith("~") || /%[A-Za-z_]+%/.test(s)) return false;
  return s.split("/").every((x) => x && x !== "." && x !== "..");
};
const underRuntime = (rel, rps) => {
  const r = normSep(rel);
  for (const rp of rps) {
    const base = normSep(rp).replace(/\/+$/, "");
    if (base && (r === base || r.startsWith(base + "/"))) return true;
  }
  return false;
};

/** RFC 8785 JCS（JSON 域子集）：不支持 undefined/function/BigInt/NaN/Infinity，-0→0。 */
export function jcsStringify(value) {
  const ser = (v) => {
    if (v === null) return "null";
    const t = typeof v;
    if (t === "boolean") return v ? "true" : "false";
    if (t === "number") {
      if (!Number.isFinite(v)) throw new Error("JCS 不支持 NaN/Infinity");
      return Object.is(v, -0) ? "0" : JSON.stringify(v);
    }
    if (t === "string") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map((x) => {
      if (x === undefined || typeof x === "function" || typeof x === "symbol") throw new Error("JCS 不支持 undefined/function/symbol");
      return ser(x);
    }).join(",") + "]";
    if (t === "object") {
      if (typeof v.toJSON === "function") throw new Error("JCS 输入不调用 toJSON");
      const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
      return "{" + keys.map((k) => JSON.stringify(k) + ":" + ser(v[k])).join(",") + "}";
    }
    throw new Error("JCS 不支持类型：" + t);
  };
  return ser(value);
}
export function manifestHashOf(manifest) {
  return sha256Hex(jcsStringify(manifest));
}

function shellWrapped(step) {
  if (!isObj(step)) return "";
  const base = normSep(step.command).trim().split("/").pop().toLowerCase();
  if (SHELL_NAMES.has(base) || SHELL_EXT_RE.test(base)) return "command=" + base;
  const args = Array.isArray(step.args) ? step.args.map(String) : [];
  for (const a of args) {
    const ab = normSep(a).trim().split("/").pop().toLowerCase();
    if (SHELL_EXT_RE.test(ab)) return "arg=" + ab;
  }
  return "";
}
const SCRIPT_EXT_RE = /\.(?:ps1|bat|cmd|sh|js|mjs|cjs|py|exe)$/i;
const SCRIPT_ONLY_EXT_RE = /\.(?:ps1|bat|cmd|sh|js|mjs|cjs|py|exe)$/i;
const RUNTIME_NAMES = new Set([...SHELL_NAMES, "node", "node.exe", "python", "python3", "sh", "bash"]);
/** 定位步骤/安装器引用的受控件内脚本相对路径候选（支持 node/powershell 直接入口 .js/.mjs/.cjs/.ps1/.sh/.bat/.cmd/.exe）；
 *  仅用于文件存在与 sha256 校验，不改变 argv。 */
export function scriptCandidates(step) {
  const out = [];
  const cmd = normSep(step && step.command).trim();
  const cb = cmd.split("/").pop().toLowerCase();
  if (cmd && !RUNTIME_NAMES.has(cb) && safeRel(cmd) && SCRIPT_ONLY_EXT_RE.test(cmd)) out.push(cmd);
  const args = Array.isArray(step && step.args) ? step.args.map(String) : [];
  for (const raw of args) {
    const s = normSep(raw).trim();
    if (!s || s.startsWith("-") || s.startsWith("/")) continue;
    if (/[;&|<>]/.test(s) || !safeRel(s) || !SCRIPT_EXT_RE.test(s)) continue;
    out.push(s);
  }
  return [...new Set(out)];
}
function fileShaIfInside(root, rel) {
  try {
    if (!root || !safeRel(rel)) return "";
    const abs = resolve(root, rel);
    const rr = resolve(root);
    const inside = abs === rr || abs.startsWith(rr + "\\") || abs.startsWith(rr + "/");
    if (!inside || !existsSync(abs)) return "";
    const st = lstatSync(abs);
    if (!st.isFile()) return "";
    return sha256Hex(readFileSync(abs));
  } catch { return ""; }
}
function checkDeclaredSha(add, root, step, field) {
  if (typeof step.sha256 !== "string" || !SHA_RE.test(step.sha256) || !root) return;
  const cands = scriptCandidates(step);
  let found = "";
  let actual = "";
  for (const c of cands) {
    const h = fileShaIfInside(root, c);
    if (h) { found = c; actual = h; break; }
  }
  if (!found) { add("manifest-invalid", field + ".sha256", "无法定位脚本文件以校验 sha256"); return; }
  if (actual !== String(step.sha256).toLowerCase()) add("digest-mismatch", field + ".sha256", "sha256 与实际脚本文件哈希不一致");
}

function scanSecrets(value, field, out, depth = 0) {
  if (depth > 12 || out.length >= 8) return;
  if (typeof value === "string") {
    for (const re of SECRET_VAL_RES) if (re.test(value)) { out.push({ code: "secret-detected", field, message: "疑似内嵌凭据形态" }); break; }
    return;
  }
  if (Array.isArray(value)) {
    // v1.5.2（A4）：仅跳过已由枚举/ENV_RE 校验的数组；triggers/tools/protocolVersions 等一律扫描。
    const leaf = field.split(".").pop();
    if (field === "envPassthrough" || (field === "agents" && leaf === "agents") || (field === "permissions" && leaf === "permissions")) return;
    value.forEach((v, i) => scanSecrets(v, field + "[" + i + "]", out, depth + 1));
    return;
  }
  if (!isObj(value)) return;
  for (const [k, v] of Object.entries(value)) {
    const f = field ? field + "." + k : k;
    if (k === "sha256" || field.endsWith("envPassthrough")) continue;
    if (SECRET_KEY_RE.test(k)) { out.push({ code: "secret-detected", field: f, message: "禁止凭据/密钥字段：" + k }); continue; }
    scanSecrets(v, f, out, depth + 1);
  }
}

/** ===== v1.5.2 / v2 运行期数据路径（A3/B4/N4 单一实现） ===== */
export const RUNTIME_PROTECTED_TOPS = new Set(["scripts", "engine", "bin", "src", "lib", "node_modules", ".git", "tools", "programfiles", "skills", "app", "dist", "build", "test", "tests"]);
export const RUNTIME_PROTECTED_FILES = new Set(["mcp-plugin.json", "package.json", "package-lock.json", "npm-shrinkwrap.json", "config.example.json"]);
export const RUNTIME_DATA_DIRS = new Set(["output", "out", "logs", "log", "data", "state", "states", "cache", "caches", "tmp", "temp", "var", "runtime", "sessions", "session", "storage", "store", "queue", "queues", "backups", "backup", "artifacts", "reports", "uploads", "downloads"]);
export const RUNTIME_DATA_FILE_RE = /^[a-z0-9][a-z0-9._-]*\.(?:json|jsonl|ndjson|pid|lock|log|txt|md|csv|ya?ml|toml|ini|conf|cfg)$/i;
function runtimeDeclaredTops(manifest) {
  const out = new Set();
  const add = (p) => { const s = normSep(String(p || "").trim()); if (s && safeRel(s) && s.split("/")[0]) out.add(s.split("/")[0].toLowerCase()); };
  const scanStep = (step) => {
    if (!isObj(step)) return;
    add(step.command);
    if (Array.isArray(step.args)) for (const a of step.args) { const s = normSep(String(a || "").trim()); if (s && safeRel(s) && SCRIPT_EXT_RE.test(s)) add(s); }
  };
  if (isObj(manifest)) {
    for (const step of Object.values(isObj(manifest.lifecycle) ? manifest.lifecycle : {})) scanStep(step);
    if (manifest.installer) scanStep(manifest.installer);
    if (manifest.skill && manifest.skill.path) add(manifest.skill.path);
  }
  return out;
}
/** runtimePaths 仅允许运行期数据根白名单；禁止清单/源码/已声明脚本顶层；统一大小写/尾点/冒号/短名别名（N4）。 */
export function validateRuntimePaths(rps, manifest = {}, options = {}) {
  const blockers = [];
  const out = [];
  if (!Array.isArray(rps) || !rps.length) return { ok: false, blockers: [{ code: "path-unsafe", field: "runtimePaths", message: "runtimePaths 必须是非空数组" }], rps: ["config.json", "output"] };
  const declaredTops = runtimeDeclaredTops(manifest);
  const sourceDir = options.sourceDir ? resolve(String(options.sourceDir)) : "";
  const push = (p, why) => blockers.push({ code: "path-unsafe", field: "runtimePaths", message: "runtimePaths 非法：" + String(p) + "（" + why + "）" });
  for (const p of rps) {
    const raw = String(p == null ? "" : p).trim();
    if (!raw) { push(p, "为空"); continue; }
    if (raw.includes("\u0000")) { push(p, "含 NUL"); continue; }
    if (/^(?:[A-Za-z]:|[\\/]|~)/.test(raw)) { push(p, "必须是相对路径"); continue; }
    const norm = normSep(raw);
    const segs = norm.split("/");
    if (segs.some((seg) => !seg || seg === "." || seg === "..")) { push(p, "含非法路径段"); continue; }
    if (segs.some((seg) => /[<>:"|?*\u0000-\u001f]/.test(seg) || /[ .]$/.test(seg) || /~\d+$/.test(seg))) { push(p, "含非法路径字符/尾点/短名别名"); continue; }
    const top = segs[0].toLowerCase();
    if (RUNTIME_PROTECTED_TOPS.has(top) || RUNTIME_PROTECTED_FILES.has(top)) { push(p, "禁止排除源码/清单路径"); continue; }
    if (declaredTops.has(top)) { push(p, "禁止排除已声明脚本/技能所在路径"); continue; }
    const isDataDir = RUNTIME_DATA_DIRS.has(top);
    const isDataFile = segs.length === 1 && RUNTIME_DATA_FILE_RE.test(top);
    if (!isDataDir && !isDataFile) { push(p, "仅允许运行期数据路径白名单"); continue; }
    if (sourceDir && existsSync(join(sourceDir, segs[0]))) {
      try {
        const rr = realpathSync(join(sourceDir, segs[0]));
        const relTop = relative(sourceDir, rr).replace(/\\/g, "/").split("/")[0].toLowerCase();
        const realOk = RUNTIME_DATA_DIRS.has(relTop) || (relTop.includes(".") && RUNTIME_DATA_FILE_RE.test(relTop));
        if (RUNTIME_PROTECTED_TOPS.has(relTop) || RUNTIME_PROTECTED_FILES.has(relTop) || declaredTops.has(relTop) || !realOk) { push(p, "真实路径非运行期数据路径"); continue; }
      } catch { push(p, "路径解析失败"); continue; }
    }
    out.push(norm.replace(/\/+$/, ""));
  }
  return { ok: blockers.length === 0, blockers, rps: out };
}

/** 严格 treeHash（v1.3 定义）：全部普通文件含 mcp-plugin.json；排除 runtimePaths 顶层条目；拒绝符号链接/重解析点；文件≤10000/≤200MiB。 */
const SCRIPT_TOKEN_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const NODE_SCRIPT_RE = /\.(?:mjs|js|cjs)$/i;
const PS_SCRIPT_RE = /\.ps1$/i;
const CMD_SCRIPT_RE = /\.(?:bat|cmd)$/i;
const HOST_PS = new Set(["power" + "shell.exe", "power" + "shell"]);
const HOST_PWSH = new Set(["pw" + "sh.exe", "pw" + "sh"]);
const HOST_CMD = new Set(["c" + "md.exe", "c" + "md"]);
const PS_TAIL_FLAGS = new Set(["-noninteractive", "-yes", "-writemcp", "-managed"]);

function scriptToken(value) {
  const raw = normSep(String(value == null ? "" : value).trim());
  if (!raw || !safeRel(raw) || !SCRIPT_TOKEN_RE.test(raw)) return "";
  return raw;
}
function sameExecPath(a, b) {
  try { return resolve(String(a)).replace(/\\/g, "/").toLowerCase() === resolve(String(b)).replace(/\\/g, "/").toLowerCase(); } catch { return false; }
}
function isControlledNodeCommand(raw) {
  const s = String(raw || "").trim();
  if (!s) return false;
  if (/^node(?:\.exe)?$/i.test(s)) return true;
  if (/^(?:[A-Za-z]:|[\\/])/.test(s) && sameExecPath(s, process.execPath)) return true;
  return false;
}
function systemRoot() {
  return String(hostEnv.SystemRoot || hostEnv.windir || hostEnv.WINDIR || (process.platform === "win32" ? "C:\\Windows" : ""));
}
/** 受控宿主/运行时绝对路径解析（N2：不走 PATH 裸名解析）。 */
export function resolveHostExecutable(host) {
  if (host === "node") return { ok: true, path: process.execPath };
  if (host === "powershell") {
    if (process.platform !== "win32") return { ok: false, error: "受控 PowerShell 宿主仅 Windows 支持" };
    const p = join(systemRoot(), "System32", "WindowsPowerShell", "v1.0", "power" + "shell.exe");
    return existsSync(p) ? { ok: true, path: p } : { ok: false, error: "受控 PowerShell 宿主不存在" };
  }
  if (host === "pwsh") {
    if (process.platform !== "win32") return existsSync("/usr/bin/pw" + "sh") ? { ok: true, path: "/usr/bin/pw" + "sh" } : { ok: false, error: "受控 pwsh 不存在" };
    const cands = [join(hostEnv.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pw" + "sh.exe"), join(systemRoot(), "System32", "PowerShell", "7", "pw" + "sh.exe")];
    const found = cands.find((p) => existsSync(p));
    return found ? { ok: true, path: found } : { ok: false, error: "受控 pwsh 不存在" };
  }
  if (host === "cmd") {
    if (process.platform !== "win32") return { ok: false, error: "受控 cmd 宿主仅 Windows 支持" };
    const p = join(systemRoot(), "System32", "c" + "md.exe");
    return existsSync(p) ? { ok: true, path: p } : { ok: false, error: "受控 cmd 宿主不存在" };
  }
  return { ok: false, error: "未知执行宿主：" + String(host || "") };
}
/** A5：参数统一检查（含 --flag=value 的 = 后值段；拒绝 shell 元字符/绝对/UNC/../%VAR%/file/data/外网 URL）。 */
export function argUnsafeReason(value) {
  const raw = String(value == null ? "" : value);
  if (raw.length > 8192) return "参数过长";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "参数含控制字符";
  if (/[;&|<>]/.test(raw)) return "参数含 shell 元字符";
  if (/^\/[A-Za-z]$/.test(raw.trim())) return "";
  if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(raw)) return "参数含环境变量展开";
  const eq = raw.indexOf("=");
  const vals = eq >= 0 ? [raw, raw.slice(eq + 1)] : [raw];
  for (const v of vals) {
    const s = normSep(v).trim();
    if (!s) continue;
    if (/^(?:[A-Za-z]:|[\\/]|~)/.test(s)) return "参数含绝对/越界路径";
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s) || /^(?:file|data):/i.test(s)) return "参数禁止 URL/file/data 形态";
    if (s.split("/").some((seg) => seg === "..")) return "参数含 .. 路径段";
  }
  return "";
}

/** A1/A2/A6/B1/B3/B14：唯一执行计划（校验与运行时/安装器共用）。 */
export function buildExecutionPlan(step, options = {}) {
  const kind = options.kind === "installer" ? "installer" : "lifecycle";
  const field = String(options.label || (kind === "installer" ? "installer" : "lifecycle"));
  const root = options.root ? resolve(String(options.root)) : "";
  const blockers = [];
  const add = (code, f, message) => { const m = String(message || code); if (!blockers.some((b) => b.code === code && b.field === f && b.message === m)) blockers.push({ code, field: f, message: m }); };
  const plan = { kind, host: "", commandRel: "", scriptRel: "", argv: [], cwd: String((isObj(step) && step.cwd) || "."), root, shaTargetRel: "" };
  if (!isObj(step)) { add("manifest-invalid", field, "步骤必须是对象"); return { ok: false, blockers, plan: null }; }
  if (typeof step.command !== "string" || !step.command.trim()) { add("manifest-invalid", field + ".command", "缺少 command"); return { ok: false, blockers, plan: null }; }
  if (!Array.isArray(step.args) || step.args.some((a) => typeof a !== "string")) { add("manifest-invalid", field + ".args", "args 必须字符串数组"); return { ok: false, blockers, plan: null }; }
  const cmdRaw = step.command.trim();
  const argsArr = step.args.slice();
  const shaRaw = step.sha256;
  const shaStr = typeof shaRaw === "string" ? shaRaw.toLowerCase() : "";
  const shaValid = SHA_RE.test(shaStr);
  if (shaRaw !== undefined && !shaValid) add("manifest-invalid", field + ".sha256", "sha256 必须为 64 位十六进制");
  if (options.requireSha && !shaValid) add("manifest-invalid", field + ".sha256", kind === "installer" ? "installer 必须声明 64 位 sha256" : "lifecycle 必须声明 64 位 sha256");
  const targetField = shaValid ? field + ".sha256" : field + ".args";
  const verifyTarget = (rel, missingField) => {
    if (!root || !rel) return;
    let abs = "";
    try {
      const base = resolve(root);
      abs = resolve(base, rel);
      if (!(abs === base || abs.startsWith(base + "\\") || abs.startsWith(base + "/"))) { add("path-unsafe", missingField, "脚本/命令越界"); return; }
      const rr = realpathSync(base);
      if (!existsSync(abs)) { add("manifest-invalid", missingField, "无法定位脚本文件以校验 sha256：" + rel); return; }
      const st = lstatSync(abs);
      if (!st.isFile()) { add("manifest-invalid", missingField, "脚本/命令必须是普通文件：" + rel); return; }
      const ra = realpathSync(abs);
      if (!(ra === rr || ra.startsWith(rr + "\\") || ra.startsWith(rr + "/"))) { add("path-unsafe", missingField, "脚本/命令真实路径越界"); return; }
      if (shaValid && sha256Hex(readFileSync(abs)) !== shaStr) add("digest-mismatch", field + ".sha256", "sha256 与实际脚本文件哈希不一致");
    } catch { add("manifest-invalid", missingField, "无法定位脚本文件以校验 sha256：" + rel); }
  };
  const baseLower = cmdRaw.toLowerCase();
  if (isControlledNodeCommand(cmdRaw)) {
    plan.host = "node";
    const script = scriptToken(argsArr[0]);
    if (!script || !NODE_SCRIPT_RE.test(script)) {
      add("manifest-invalid", field + ".args", "node 形态仅允许 args[0] 为根内安全相对 .js/.mjs/.cjs 主脚本；禁止 -e/--eval/-p/--print/-c/--require/--import 等内联或预载选项");
      return { ok: false, blockers, plan: null };
    }
    for (let i = 1; i < argsArr.length; i++) { const why = argUnsafeReason(argsArr[i]); if (why) add("path-unsafe", field + ".args", why + "（args[" + i + "]）"); }
    const cands = scriptCandidates({ command: cmdRaw, args: argsArr });
    if (cands.length !== 1 || scriptToken(cands[0]) !== script) add("manifest-invalid", field + ".args", "必须恰好一个脚本 token 且为实际执行主脚本（args[0]）");
    plan.scriptRel = script;
    plan.argv = [script, ...argsArr.slice(1)];
    plan.shaTargetRel = script;
    verifyTarget(script, targetField);
    return { ok: blockers.length === 0, blockers, plan: blockers.length ? null : plan };
  }
  if (HOST_PS.has(baseLower) || HOST_PWSH.has(baseLower) || HOST_CMD.has(baseLower)) {
    const isPs = HOST_PS.has(baseLower) || HOST_PWSH.has(baseLower);
    if (kind === "lifecycle") {
      add("shell-wrapper-forbidden", field, "运行期 lifecycle 禁止 shell 包装：command=" + cmdRaw);
      return { ok: false, blockers, plan: null };
    }
    if (isPs) {
      plan.host = HOST_PS.has(baseLower) ? "powershell" : "pwsh";
      plan.commandRel = plan.host;
      const la = argsArr.map((a) => a.trim().toLowerCase());
      const tailOk = la.length >= 5 && la.slice(5).every((x) => PS_TAIL_FLAGS.has(x));
      if (!(tailOk && la[0] === "-noprofile" && la[1] === "-executionpolicy" && la[2] === "bypass" && la[3] === "-file")) {
        add("manifest-invalid", field + ".args", "平台安装器宿主仅允许固定 -File 模板（-NoProfile -ExecutionPolicy Bypass -File 脚本）；禁止内联执行/额外开关");
        return { ok: false, blockers, plan: null };
      }
      const script = scriptToken(argsArr[4]);
      if (!script || !PS_SCRIPT_RE.test(script)) { add("path-unsafe", field + ".args", "ps -File 必须是根内安全相对 .ps1 脚本"); return { ok: false, blockers, plan: null }; }
      const cands = scriptCandidates({ command: cmdRaw, args: argsArr });
      if (cands.length !== 1 || scriptToken(cands[0]) !== script) add("manifest-invalid", field + ".args", "必须恰好一个脚本 token 且为 -File 指定的实际脚本");
      plan.scriptRel = script;
      plan.argv = argsArr.slice();
      plan.shaTargetRel = script;
      verifyTarget(script, targetField);
      return { ok: blockers.length === 0, blockers, plan: blockers.length ? null : plan };
    }
    plan.host = "cmd";
    plan.commandRel = "cmd";
    const la = argsArr.map((a) => a.trim().toLowerCase());
    if (!(argsArr.length === 2 && la[0] === "/c")) {
      add("manifest-invalid", field + ".args", "cmd 宿主仅允许固定形态 cmd /c 根内脚本（禁止 /k、内联命令与额外参数）");
      return { ok: false, blockers, plan: null };
    }
    const script = scriptToken(argsArr[1]);
    if (!script || !CMD_SCRIPT_RE.test(script)) { add("path-unsafe", field + ".args", "cmd /c 必须是根内安全相对脚本（.bat/.cmd）"); return { ok: false, blockers, plan: null }; }
    const cands = scriptCandidates({ command: cmdRaw, args: argsArr });
    if (cands.length !== 1 || scriptToken(cands[0]) !== script) add("manifest-invalid", field + ".args", "必须恰好一个脚本 token 且为 /c 指定的实际脚本");
    plan.scriptRel = script;
    plan.argv = argsArr.slice();
    plan.shaTargetRel = script;
    verifyTarget(script, targetField);
    return { ok: blockers.length === 0, blockers, plan: blockers.length ? null : plan };
  }
  const rootExe = scriptToken(cmdRaw);
  if (rootExe && /\.exe$/i.test(rootExe)) {
    plan.host = "exe";
    plan.commandRel = rootExe;
    plan.shaTargetRel = rootExe;
    for (let i = 0; i < argsArr.length; i++) { const why = argUnsafeReason(argsArr[i]); if (why) add("path-unsafe", field + ".args", why + "（args[" + i + "]）"); }
    const cands = scriptCandidates({ command: cmdRaw, args: argsArr });
    if (cands.length !== 1 || scriptToken(cands[0]) !== rootExe) add("manifest-invalid", field + ".args", "必须恰好一个脚本/入口 token 且与 command 一致");
    plan.argv = argsArr.slice();
    verifyTarget(rootExe, targetField);
    return { ok: blockers.length === 0, blockers, plan: blockers.length ? null : plan };
  }
  add("path-unsafe", field + ".command", (kind === "installer" ? "installer.command 必须为受控 node 运行时、平台宿主固定令牌或插件根内 .exe 安全相对路径" : "lifecycle 命令必须为受控 node 运行时或插件根内 .exe 安全相对路径；禁止 shell 包装/根外绝对路径/未知宿主") + "：" + cmdRaw.slice(0, 120));
  return { ok: false, blockers, plan: null };
}
/** 将已验证执行计划映射为受控绝对可执行路径 + 原样 argv（N2：不依赖 PATH 裸名）。 */
export function materializeExecutionPlan(plan) {
  if (!plan || !plan.host) return { ok: false, error: "缺少执行计划" };
  if (plan.host === "node") return { ok: true, command: process.execPath, args: Array.isArray(plan.argv) ? plan.argv.slice() : [] };
  if (plan.host === "powershell" || plan.host === "pwsh" || plan.host === "cmd") {
    const h = resolveHostExecutable(plan.host);
    if (!h.ok) return { ok: false, error: h.error || "受控宿主不可用" };
    return { ok: true, command: h.path, args: Array.isArray(plan.argv) ? plan.argv.slice() : [] };
  }
  if (plan.host === "exe") {
    if (!plan.root || !plan.commandRel) return { ok: false, error: "缺少根内入口路径" };
    return { ok: true, command: resolve(plan.root, plan.commandRel), args: Array.isArray(plan.argv) ? plan.argv.slice() : [] };
  }
  return { ok: false, error: "未知执行宿主：" + String(plan.host) };
}

/** 严格 treeHash（v1.3 定义）：全部普通文件含 mcp-plugin.json；排除 runtimePaths 顶层条目；拒绝符号链接/重解析点；文件≤10000/≤200MiB。 */
export function computeTreeHash(sourceDir, options = {}) {
  const root = resolve(String(sourceDir || ""));
  const blockers = [];
  const rps = (Array.isArray(options.runtimePaths) && options.runtimePaths.length ? options.runtimePaths : ["config.json", "output"])
    .map(normSep).map((x) => x.replace(/\/+$/, "").toLowerCase()).filter(Boolean)
    .filter((x) => {
      const segs = x.split("/");
      const top = segs[0];
      if (!top || RUNTIME_PROTECTED_TOPS.has(top) || RUNTIME_PROTECTED_FILES.has(top)) return false;
      return RUNTIME_DATA_DIRS.has(top) || (segs.length === 1 && RUNTIME_DATA_FILE_RE.test(top));
    });
  const rpTop = new Set(rps.map((x) => x.split("/")[0]));
  const entries = [];
  let files = 0, bytes = 0;
  const walk = (dir, rel, isRoot) => {
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { blockers.push({ code: "path-unsafe", field: "sourceDir", message: "无法读取目录" }); return; }
    for (const ent of ents) {
      if (blockers.length) return;
      const r = rel ? rel + "/" + ent.name : ent.name;
      if (isRoot && rpTop.has(ent.name.toLowerCase())) continue;
      const abs = join(dir, ent.name);
      let st;
      try { st = lstatSync(abs); } catch { blockers.push({ code: "path-unsafe", field: r, message: "无法 lstat" }); return; }
      if (st.isSymbolicLink()) { blockers.push({ code: "path-unsafe", field: r, message: "发现符号链接/重解析点" }); return; }
      if (st.isDirectory()) { walk(abs, r, false); if (blockers.length) return; continue; }
      if (!st.isFile()) continue;
      // 规范 H3：treeHash 跳过 .preseed.json/.lock（运行期锁文件不参与源码树哈希）；
      // v1.5.1 R7：仅跳过精确形态 ALM run-lock 原子临时文件 .lock.<pid>.<rand>.tmp（不跳过任意 .lock.*）。
      const baseName = ent.name.toLowerCase();
      if (baseName === ".lock" || baseName === ".preseed.json" || /^\.lock\.\d+\.[a-z0-9]+\.tmp$/i.test(ent.name)) continue;
      files++; bytes += st.size;
      if (files > H2_MAX_FILES || bytes > H2_MAX_BYTES) { blockers.push({ code: "extract-limit-exceeded", field: r, message: "超出文件数/字节上限（" + H2_MAX_FILES + "/" + H2_MAX_BYTES + "）" }); return; }
      const h = sha256Hex(readFileSync(abs));
      entries.push(r + "\0" + h);
    }
  };
  walk(root, "", true);
  if (blockers.length) return { ok: false, treeHash: "", files, bytes, blockers };
  entries.sort();
  const treeHash = sha256Hex(Buffer.from(entries.join("\n"), "utf8"));
  return { ok: true, treeHash, files, bytes, blockers: [] };
}

/**
 * 完整清单校验。返回 {ok, legacy, legacyCompat, profile, tier, pauseMode, pauseLevel, manifestHash, treeHash?, blockers, warnings, checks, normalized}。
 * options: { legacy?, profile?:official|local|dev, tier?:L0-L3, confirmL3?, legacyIdentity?, legacyCarryOver?, sourceDir?, computeTreeHash? }
 */
export function validateManifestFull(manifest, options = {}) {
  const legacy = options.legacy === true;
  const blockers = [], warnings = [], checks = {};
  const add = (code, field, message) => { if (blockers.length < 80) blockers.push({ code, field, message: String(message || code) }); };
  const warn = (code, field, message) => { if (warnings.length < 80) warnings.push({ code, field, message: String(message || code) }); };
  const mark = (k, ok) => { checks[k] = !!ok; return !!ok; };
  const m = isObj(manifest) ? manifest : {};
  const profile = PROFILES.includes(options.profile) ? options.profile : (legacy ? "local" : "official");
  if (!mark("schema", Number(m.schema) === 1)) add("manifest-invalid", "schema", "schema 必须为数值 1");
  const idOk = ID_RE.test(String(m.id || "")) && !RESERVED_IDS.has(String(m.id || ""));
  if (!mark("id", idOk)) add("manifest-invalid", "id", "id 格式非法或为保留字");
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 120) add("manifest-invalid", "name", "name 必填且 ≤120 字符");
  if (m.displayName !== undefined && (typeof m.displayName !== "string" || m.displayName.length > 200)) add("manifest-invalid", "displayName", "displayName 必须 ≤200 字符");
  if (m.description !== undefined && (typeof m.description !== "string" || m.description.length > 500)) add("manifest-invalid", "description", "description 必须 ≤500 字符");
  if (!mark("version", SEMVER_RE.test(String(m.version || "")))) add("manifest-invalid", "version", "version 必须严格 semver x.y.z");
  if (m.transport !== "remote") add("transport-unsupported", "transport", "v1 仅支持 remote（stdio 仅遗留只读展示）");
  // 路径/凭据基础扫描（legacy 也做；静态失败由调用方落 legacy_unverified）
  const sec = [];
  scanSecrets(m, "", sec);
  if (!mark("secrets", sec.length === 0)) blockers.push(...sec);
  // URL / health / port / identity / pause 判定
  const missingPauseDecl = m.pauseMode === undefined && m.pauseLevel === undefined;
  const legacyCompat = !legacy && missingPauseDecl;
  const loose = legacy || legacyCompat;
  if (legacyCompat) {
    if (profile === "official") add("manifest-invalid", "pauseMode", "official 新准入必须声明 pauseMode:native + pauseLevel:B");
    else warn("legacy-local-compat", "pauseMode", "schema:1 未声明 v1.4 字段：仅允许 local 新装/adopt，结果为 legacy_degraded+carryOverOnly:true，需显式确认与审计");
  }
  // url
  let mu = null, urlOk = false, urlPort = 0;
  try { mu = new URL(String(m.url || "")); } catch { mu = null; }
  if (mu) {
    const protocolOk = mu.protocol === "http:";
    const hostOk = mu.hostname === "127.0.0.1";
    const portStr = String(m.url).match(/^http:\/\/127\.0\.0\.1:(\d{1,5})(\/|$)/)?.[1] || "";
    urlPort = Number(portStr);
    const portOk = isInt(urlPort, 1, 65535);
    const noExtra = !mu.username && !mu.password && !mu.search && !mu.hash;
    if (loose) urlOk = protocolOk && hostOk && portOk && noExtra;
    else urlOk = protocolOk && hostOk && portOk && noExtra && mu.pathname === "/mcp";
  }
  if (!mark("url", urlOk)) add("endpoint-not-loopback", "url", loose ? "legacy url 必须 http://127.0.0.1:<port>/…（仅回环字面量+整数端口）" : "新准入 url 必须 http://127.0.0.1:<port>/mcp（无 userinfo/query/fragment）");
  if (!loose) {
    // port 在 schema:1 语法层可选；声明时必须与 url 一致，未声明时由 url 端口推导（H5 仍校验回环+整数端口）。
    if (m.port !== undefined && !isInt(m.port, 1, 65535)) add("manifest-invalid", "port", "port 必须为 1–65535 整数");
    else if (m.port !== undefined && urlOk && Number(m.port) !== urlPort) add("manifest-invalid", "port", "port 必须与 url 端口一致");
  } else if (m.port !== undefined && (!isInt(m.port, 1, 65535) || (urlOk && Number(m.port) !== urlPort))) add("manifest-invalid", "port", "port 非法或与 url 不一致");
  // health
  const h = m.health;
  let healthOk = true;
  if (!isObj(h)) { healthOk = false; if (!loose) add("manifest-invalid", "health", "remote 新准入必须声明 health"); }
  else {
    if (h.type !== "http" || h.expect !== 200) { healthOk = false; add("manifest-invalid", "health", "health 必须 {type:'http',expect:200}"); }
    let hu = null;
    try { hu = new URL(String(h.url || "")); } catch {}
    if (!hu || hu.protocol !== "http:" || hu.hostname !== "127.0.0.1" || !hu.port) { healthOk = false; add("endpoint-not-loopback", "health.url", "health.url 必须同回环同端口"); }
    else if (urlOk && (hu.hostname !== mu.hostname || Number(hu.port) !== urlPort)) { healthOk = false; add("manifest-invalid", "health.url", "health 必须与 url 同 host/port"); }
    if (h.expectBody !== undefined && !isObj(h.expectBody)) { healthOk = false; add("manifest-invalid", "health.expectBody", "expectBody 必须是对象"); }
    if (!loose) {
      if (h.sameOrigin !== true) { healthOk = false; add("manifest-invalid", "health.sameOrigin", "新准入 health.sameOrigin 必须为 true"); }
      if (!isObj(h.expectBody) || String(h.expectBody.plugin || "") !== String(m.id || "")) { healthOk = false; add("manifest-invalid", "health.expectBody", "新准入 expectBody.plugin 必须等于 id"); }
    }
  }
  mark("health", healthOk);
  // pauseMode / pauseLevel
  const pauseMode = m.pauseMode === undefined ? "stop-only" : String(m.pauseMode);
  const pauseLevel = m.pauseLevel === undefined ? (pauseMode === "native" ? "B" : "A") : String(m.pauseLevel);
  const pauseValid = ["native", "stop-only"].includes(pauseMode) && ["A", "B"].includes(pauseLevel);
  mark("pauseMode", pauseValid);
  if (!pauseValid) add("manifest-invalid", "pauseMode", "pauseMode 仅 native|stop-only，pauseLevel 仅 A|B");
  if (!loose) {
    if (pauseMode === "native" && pauseLevel !== "B") add("manifest-invalid", "pauseLevel", "native 必须 pauseLevel:B");
    if (pauseMode === "stop-only" && pauseLevel !== "A") add("manifest-invalid", "pauseLevel", "stop-only 必须 pauseLevel:A");
    if (profile === "official" && pauseMode !== "native") add("manifest-invalid", "pauseMode", "official 新准入必须 pauseMode:native + pauseLevel:B");
  }
  // lifecycle
  const lc = isObj(m.lifecycle) ? m.lifecycle : {};
  const rps = Array.isArray(m.runtimePaths) && m.runtimePaths.length ? m.runtimePaths : ["config.json", "output"];
  let pathsOk = true;
  if (m.runtimePaths !== undefined && !Array.isArray(m.runtimePaths)) { pathsOk = false; add("path-unsafe", "runtimePaths", "runtimePaths 必须是数组"); }
  else {
    const rpRes = validateRuntimePaths(rps, m, { sourceDir: options.sourceDir || "" });
    if (!rpRes.ok) { pathsOk = false; for (const b of rpRes.blockers) add(b.code, b.field, b.message); }
  }
  const checkStep = (name, step, requireSha) => {
    const field = "lifecycle." + name;
    if (!isObj(step)) { add("lifecycle-missing", field, "缺少生命周期步骤 " + name); return false; }
    let ok = true;
    if (typeof step.command !== "string" || !step.command.trim()) { add("manifest-invalid", field + ".command", "缺少 command"); ok = false; }
    if (!Array.isArray(step.args) || step.args.some((a) => typeof a !== "string")) { add("manifest-invalid", field + ".args", "args 必须字符串数组"); ok = false; }
    if (typeof step.cwd !== "string" || !(step.cwd === "." || safeRel(step.cwd))) { add("path-unsafe", field + ".cwd", "cwd 仅 '.' 或插件根内安全相对路径"); ok = false; }
    if (!isInt(step.timeoutMs, 1, 600000)) { add("manifest-invalid", field + ".timeoutMs", "timeoutMs 非法"); ok = false; }
    if (step.sha256 !== undefined && !(typeof step.sha256 === "string" && SHA_RE.test(step.sha256))) { add("manifest-invalid", field + ".sha256", "sha256 必须为 64 位十六进制"); ok = false; }
    if (requireSha && !(typeof step.sha256 === "string" && SHA_RE.test(step.sha256))) { add("manifest-invalid", field + ".sha256", "必须声明 64 位 sha256"); ok = false; }
    if (!loose) {
      const sw = shellWrapped(step);
      if (sw) { add("shell-wrapper-forbidden", field, "新准入禁止 shell 包装：" + sw); ok = false; }
      else {
        const pr = buildExecutionPlan(step, { kind: "lifecycle", root: options.sourceDir || "", label: field, requireSha: false });
        if (!pr.ok) { ok = false; for (const b of pr.blockers) add(b.code, b.field, b.message); }
      }
    }
    return ok;
  };
  const needPause = !loose && pauseMode === "native";
  if (!loose || lc.start !== undefined) { if (!checkStep("start", lc.start, !loose)) pathsOk = false; }
  if (!loose || lc.stop !== undefined) { if (!checkStep("stop", lc.stop, !loose)) pathsOk = false; }
  if (needPause) {
    checkStep("pause", lc.pause, true);
    checkStep("resume", lc.resume, true);
  } else {
    if (lc.pause !== undefined) checkStep("pause", lc.pause, !loose);
    if (lc.resume !== undefined) checkStep("resume", lc.resume, !loose);
  }
  mark("lifecycle", blockers.filter((b) => b.field && b.field.startsWith("lifecycle.")).length === 0);
  // queue
  let queueOk = true;
  const qp = m.queue && m.queue.persistence;
  if (!loose && pauseMode === "stop-only") {
    queueOk = !!(isObj(qp) && safeRel(qp.path) && underRuntime(qp.path, rps) && qp.format === "json");
    if (!queueOk) add("queue-persistence-missing", "queue.persistence", "stop-only 新准入/升级必须声明 {path,format:'json'} 且 path 位于 runtimePaths 内");
  } else if (qp !== undefined) {
    queueOk = !!(isObj(qp) && safeRel(qp.path) && underRuntime(qp.path, rps) && qp.format === "json");
    if (!queueOk) add("path-unsafe", "queue.persistence", "queue.persistence 非法");
  }
  mark("queue", queueOk);
  // installer：统一执行计划（A1/A5/A6/B1/B3/B14）；仅固定宿主模板/受控 node/根内 .exe，sha 绑定实际执行对象
  if (m.installer !== undefined && !loose) {
    const inst = m.installer;
    if (!isObj(inst) || !Array.isArray(inst.args) || inst.args.some((a) => typeof a !== "string")) add("manifest-invalid", "installer", "installer 非法");
    else {
      if (typeof inst.command !== "string" || !inst.command.trim()) add("manifest-invalid", "installer.command", "installer 缺少 command");
      if (inst.cwd !== undefined && (typeof inst.cwd !== "string" || !(inst.cwd === "." || safeRel(inst.cwd)))) add("path-unsafe", "installer.cwd", "installer.cwd 仅 '.' 或插件根内安全相对路径");
      if (inst.timeoutMs !== undefined && !isInt(inst.timeoutMs, 1, 600000)) add("manifest-invalid", "installer.timeoutMs", "installer.timeoutMs 非法");
      if (inst.sha256 !== undefined && !(typeof inst.sha256 === "string" && SHA_RE.test(inst.sha256))) add("manifest-invalid", "installer.sha256", "installer.sha256 必须为 64 位十六进制");
      if (profile === "official" && !(typeof inst.sha256 === "string" && SHA_RE.test(inst.sha256))) add("manifest-invalid", "installer.sha256", "official 新准入声明 installer 必须提供 64 位 sha256");
      const pr = buildExecutionPlan(inst, { kind: "installer", root: options.sourceDir || "", label: "installer", requireSha: false });
      if (!pr.ok) for (const b of pr.blockers) add(b.code, b.field, b.message);
    }
  }
  // skill / agents / env / limits / timeouts / capabilities / admission
  if (m.skill !== undefined && m.skill !== null) {
    if (!isObj(m.skill) || !safeRel(m.skill.path)) add("path-unsafe", "skill.path", "skill.path 必须是包内相对路径");
    if (isObj(m.skill) && m.skill.level !== undefined && !isInt(m.skill.level, 0, 9)) add("manifest-invalid", "skill.level", "skill.level 0–9");
    if (isObj(m.skill) && m.skill.scope !== undefined && !["global", "project"].includes(m.skill.scope)) add("manifest-invalid", "skill.scope", "skill.scope 非法");
  }
  if (m.agents !== undefined) {
    if (!Array.isArray(m.agents) || m.agents.some((a) => !HOSTS.includes(a)) || new Set(m.agents).size !== m.agents.length) add("manifest-invalid", "agents", "agents 非法/重复");
  }
  if (m.autostartDefault !== undefined && typeof m.autostartDefault !== "boolean") add("manifest-invalid", "autostartDefault", "布尔");
  if (m.timeouts !== undefined) {
    if (!isObj(m.timeouts)) add("manifest-invalid", "timeouts", "对象");
    else for (const [k, v] of Object.entries(m.timeouts)) {
      const ranges = { healthMs: [500, 60000], connectMs: [500, 60000], stopGraceMs: [200, 5000], startMs: [500, 60000], toolTimeoutMs: [1000, 60000] };
      if (!ranges[k]) add("manifest-invalid", "timeouts." + k, "未知超时字段");
      else if (!isInt(v, ranges[k][0], ranges[k][1])) add("manifest-invalid", "timeouts." + k, "超时越界");
    }
  }
  if (m.envPassthrough !== undefined) {
    if (!Array.isArray(m.envPassthrough) || m.envPassthrough.some((n) => typeof n !== "string" || !ENV_RE.test(n)) || new Set(m.envPassthrough).size !== m.envPassthrough.length) add("manifest-invalid", "envPassthrough", "仅允许合法环境变量名（不存值）");
  }
  if (m.limits !== undefined) {
    if (!isObj(m.limits)) add("manifest-invalid", "limits", "对象");
    else {
      if (m.limits.maxBodyBytes !== undefined && !isInt(m.limits.maxBodyBytes, 1, 64 * 1024 * 1024)) add("manifest-invalid", "limits.maxBodyBytes", "≤64MiB");
      if (m.limits.toolTimeoutMs !== undefined && !isInt(m.limits.toolTimeoutMs, 1000, 60000)) add("manifest-invalid", "limits.toolTimeoutMs", "1000–60000");
    }
  }
  if (m.capabilities !== undefined) {
    if (!isObj(m.capabilities)) add("manifest-invalid", "capabilities", "对象");
    else {
      if (m.capabilities.protocolVersions !== undefined && !Array.isArray(m.capabilities.protocolVersions)) add("manifest-invalid", "capabilities.protocolVersions", "数组");
      if (m.capabilities.tools !== undefined && !Array.isArray(m.capabilities.tools)) add("manifest-invalid", "capabilities.tools", "数组");
      if (m.capabilities.destructiveTools !== undefined && typeof m.capabilities.destructiveTools !== "boolean") add("manifest-invalid", "capabilities.destructiveTools", "布尔");
    }
  }
  let minTier = "";
  if (m.admission !== undefined) {
    if (!isObj(m.admission) || (m.admission.minTier !== undefined && !TIERS.includes(m.admission.minTier))) add("manifest-invalid", "admission.minTier", "minTier 必须 L0–L3");
    else if (m.admission.minTier) minTier = m.admission.minTier;
  }
  // profile × tier × permissions
  const reqTier = TIERS.includes(options.tier) ? options.tier : (minTier || "");
  const maxTier = profile === "dev" ? "L1" : (profile === "official" ? "L3" : "L2");
  const tierRank = (t) => TIERS.indexOf(t);
  let effTier = TIERS.includes(reqTier) ? reqTier : (profile === "dev" ? "L1" : "L2");
  if (reqTier && tierRank(reqTier) > tierRank(maxTier)) {
    if (profile === "dev" && tierRank(reqTier) >= 2) add("admission-failed", options.tier ? "tier" : "admission.minTier", "dev 最高 L1，声明 L2+ 拒绝");
    else add("permission-scope-invalid", options.tier ? "tier" : "admission.minTier", "超出 profile 允许的最高档位 " + maxTier);
    effTier = maxTier;
  }
  const perms = m.permissions === undefined ? ["network.loopback", "fs.plugin_root"] : m.permissions;
  let permOk = true;
  if (!Array.isArray(perms) || perms.some((p) => !PERMISSIONS.includes(p))) { permOk = false; add("permission-scope-invalid", "permissions", "权限枚举非法"); }
  else {
    if (!perms.includes("network.loopback") || !perms.includes("fs.plugin_root")) { permOk = false; add("permission-scope-invalid", "permissions", "必须含 network.loopback 与 fs.plugin_root"); }
    if (perms.includes("network.external")) { permOk = false; add("permission-scope-invalid", "permissions", "network.external 在 v1 一律拒绝"); }
    if (perms.includes("skill.manage") || perms.includes("agents.manage")) {
      if (profile === "dev" || effTier !== "L3") { permOk = false; add("permission-scope-invalid", "permissions", "skill/agents 管理需 L3 且 profile≠dev"); }
    }
  }
  mark("permissions", permOk);
  // identity
  let identityMode = "nonce";
  if (m.identity !== undefined) {
    if (!isObj(m.identity) || (m.identity.mode !== undefined && !["legacy", "nonce"].includes(m.identity.mode))) { add("manifest-invalid", "identity.mode", "仅 legacy|nonce"); identityMode = "legacy"; }
    else identityMode = m.identity.mode || "nonce";
  }
  if (loose) { identityMode = isObj(m.identity) && m.identity.mode === "nonce" ? "nonce" : "legacy"; }
  else if (identityMode === "legacy") {
    if (profile === "official" && options.legacyCarryOver !== true) add("manifest-invalid", "identity.mode", "official 新准入必须 nonce");
    else if (profile === "official" && options.legacyCarryOver === true) warn("legacy-identity-warning", "identity.mode", "legacyCarryOver 升级显式 legacy identity");
    else if (options.legacyIdentity === true) warn("legacy-identity-warning", "identity.mode", "显式 --legacy-identity：警告并审计");
    else add("manifest-invalid", "identity.mode", "local/dev 使用 legacy 必须显式 --legacy-identity");
  }
  mark("identity", !blockers.some((b) => b.field === "identity.mode"));
  mark("paths", pathsOk && !blockers.some((b) => b.code === "path-unsafe"));
  // hashes
  let manifestHash = "";
  try { manifestHash = manifestHashOf(m); } catch (e) { add("manifest-invalid", "manifest", "JCS 规范化失败：" + String((e && e.message) || e)); }
  let treeHash = "";
  if (options.sourceDir) {
    const tr = computeTreeHash(options.sourceDir, { runtimePaths: rps });
    if (!tr.ok) { blockers.push(...tr.blockers); treeHash = ""; }
    else treeHash = tr.treeHash;
    mark("treeHash", !!treeHash);
  }
  mark("manifestHash", !!manifestHash);
  const ok = blockers.length === 0;
  return {
    ok, legacy, legacyCompat, profile, tier: effTier,
    pauseMode: loose ? "stop-only" : pauseMode,
    pauseLevel: loose ? "A" : pauseLevel,
    identityMode,
    manifestHash, ...(options.sourceDir ? { treeHash } : {}),
    blockers, warnings, checks,
    normalized: {
      runtimePaths: rps,
      identityMode,
      permissions: Array.isArray(perms) ? perms : [],
      pauseMode: loose ? "stop-only" : pauseMode,
      pauseLevel: loose ? "A" : pauseLevel,
      carryOverOnly: legacy || legacyCompat,
    },
  };
}
