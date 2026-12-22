// alm-mcp-v1 v1.4 Manifest 完整校验与哈希（A06；规范 §3/§5/§6 H1–H5/H11/H12）
// 纯函数/只读：不写盘、不启动进程、不访问网络；treeHash 只读 sourceDir。
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, lstatSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

export const STANDARD = "alm-mcp-v1";
export const STANDARD_VERSION = "1.5";
export const PRODUCT_VERSION = "1.5.14";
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
    if (field.endsWith("envPassthrough") || field.endsWith("agents") || field.endsWith("permissions") || field.endsWith("protocolVersions") || field.endsWith("tools") || field.endsWith("triggers")) return;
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

/** 严格 treeHash（v1.3 定义）：全部普通文件含 mcp-plugin.json；排除 runtimePaths 顶层条目；拒绝符号链接/重解析点；文件≤10000/≤200MiB。 */
export function computeTreeHash(sourceDir, options = {}) {
  const root = resolve(String(sourceDir || ""));
  const blockers = [];
  const rps = (Array.isArray(options.runtimePaths) && options.runtimePaths.length ? options.runtimePaths : ["config.json", "output"])
    .map(normSep).map((x) => x.replace(/\/+$/, "").toLowerCase()).filter(Boolean);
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
  const profile = PROFILES.includes(options.profile) ? options.profile : (legacy ? "local" : (PROFILES.includes(m.profile) ? m.profile : "local"));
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
  else for (const p of rps) if (!safeRel(p)) { pathsOk = false; add("path-unsafe", "runtimePaths", "runtimePaths 非法：" + String(p)); }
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
      for (const a of (Array.isArray(step.args) ? step.args.map(String) : [])) {
        if (/[;&|<>]/.test(a) || /^(?:[A-Za-z]:|[\\/]|~)/.test(a) || /(^|[\\/])\.\.([\\/]|$)/.test(a)) { add("path-unsafe", field + ".args", "参数含 shell 元字符或越界路径"); ok = false; break; }
      }
      if (scriptCandidates(step).length > 1) { add("manifest-invalid", field + ".args", "必须恰好一个脚本 token（发现多个候选脚本）"); ok = false; }
      checkDeclaredSha(add, options.sourceDir || "", step, field);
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
  // installer（v1.5.1：一次性 installer 允许平台安装器宿主；不再套用运行期 lifecycle 的 shell 包装禁令）
  if (m.installer !== undefined && !loose) {
    const inst = m.installer;
    if (!isObj(inst) || !Array.isArray(inst.args) || inst.args.some((a) => typeof a !== "string" || /[;&|<>]/.test(String(a)))) add("manifest-invalid", "installer", "installer 非法");
    else {
      if (typeof inst.command !== "string" || !inst.command.trim()) add("manifest-invalid", "installer.command", "installer 缺少 command");
      if (inst.cwd !== undefined && (typeof inst.cwd !== "string" || !(inst.cwd === "." || safeRel(inst.cwd)))) add("path-unsafe", "installer.cwd", "installer.cwd 仅 '.' 或插件根内安全相对路径");
      if (inst.timeoutMs !== undefined && !isInt(inst.timeoutMs, 1, 600000)) add("manifest-invalid", "installer.timeoutMs", "installer.timeoutMs 非法");
      for (const raw of inst.args) {
        const s = normSep(raw).trim();
        if (!s || s.startsWith("-") || /^\/[A-Za-z]$/.test(s)) continue;
        if (/^(?:[A-Za-z]:|[\\/]|~)/.test(s) || /(^|[\\/])\.\.([\\/]|$)/.test(s)) { add("path-unsafe", "installer.args", "installer 参数含越界路径"); break; }
      }
      if (inst.sha256 !== undefined && !(typeof inst.sha256 === "string" && SHA_RE.test(inst.sha256))) add("manifest-invalid", "installer.sha256", "installer.sha256 必须为 64 位十六进制");
      if (profile === "official" && !(typeof inst.sha256 === "string" && SHA_RE.test(inst.sha256))) add("manifest-invalid", "installer.sha256", "official 新准入声明 installer 必须提供 64 位 sha256");
      if (scriptCandidates(inst).length > 1) add("manifest-invalid", "installer.args", "必须恰好一个脚本 token（发现多个候选脚本）");
      const baseCmd = normSep(inst.command).trim().split("/").pop().toLowerCase();
      if (SHELL_NAMES.has(baseCmd) && !/^cmd(\.exe)?$/.test(baseCmd)) {
        const hostFlags = new Set(["-noprofile", "-noninteractive", "-executionpolicy", "bypass", "-file", "-yes", "-writemcp", "-managed"]);
        const lcArgs = inst.args.map((a) => String(a).trim().toLowerCase());
        const badFlags = lcArgs.filter((a) => a.startsWith("-") && !hostFlags.has(a));
        if (badFlags.length) add("manifest-invalid", "installer.args", "平台安装器宿主仅允许 -File 脚本形态与固定非内联参数；不允许内联执行/额外开关：" + badFlags.slice(0, 4).join(","));
      }
      checkDeclaredSha(add, options.sourceDir || "", inst, "installer");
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
