// 1.5.14-fixed r3（U-35）：GUI 进程收敛检查（agent-memory GUI 后端/网关/孤儿端口）。
// 用法：
//   node tools/gui-process-check.mjs                      只读检查（本机真实环境）
//   node tools/gui-process-check.mjs --json               机器可读
//   node tools/gui-process-check.mjs --home <dir>         指定 HomeRoot（默认当前用户 home）
//   node tools/gui-process-check.mjs --clean-orphans      列出可清理的孤儿后端（dry-run，不杀）
//   node tools/gui-process-check.mjs --clean-orphans --apply  按命令行+dataRoot 身份匹配置信终止
// 判据（UPGRADE-SPEC U-35）：
//   - 每个 dataRoot 最多 1 个 `gui-server.mjs --backend-only` 后端；
//   - 不存在未被 live gui.pid/gateway 引用的后端（GUI 停止时不要求 gui.pid 存活，但不得有残留后端）；
//   - 测试沙箱（临时目录/.test-sandbox）中的后端 = 0；
//   - 无孤儿回环端口：监听回环端口且 owner 是 ALM 后端/网关，但不在当前 live gui.pid 的 pid/backendPid 中；
//   - GUI 运行时：gui.pid 的 pid（网关）与 backendPid 均存活且命令行身份匹配；gui.pid 指向已退出实例不单独判 FAIL，按孤儿后端处理。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (name, def = "") => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const jsonOut = has("--json");

export const normPath = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
export const isBackendCmd = (cmd) => /gui-server\.mjs/i.test(String(cmd || "")) && /--backend-only/i.test(String(cmd || ""));
export const isGatewayProc = (p) => {
  const name = String((p && p.name) || "").toLowerCase();
  const cmd = String((p && p.cmd) || "");
  if (name === "alm-gateway.exe") return true;
  if (/alm-gateway/i.test(cmd)) return true;
  return /cli\.mjs/i.test(cmd) && /(^|\s)gui(\s|$)/i.test(cmd) && !/--backend-only/i.test(cmd);
};
export const dataRootOf = (cmd) => {
  const m = String(cmd || "").match(/--data-dir\s+("[^"]+"|\S+)/i);
  return m ? normPath(m[1].replace(/^"|"$/g, "")) : "";
};

export function evaluateProcesses(input, opts = {}) {
  const home = resolve(opts.home || homedir());
  const homeNorm = normPath(home);
  const realRoot = normPath(join(home, ".agent-memory"));
  const tempNorm = normPath(tmpdir());
  const procs = Array.isArray(input && input.processes) ? input.processes : [];
  const listeners = Array.isArray(input && input.listeners) ? input.listeners : [];
  const guiPid = input && input.guiPid && typeof input.guiPid === "object" ? input.guiPid : null;
  const isSandboxRoot = (d) => {
    const n = normPath(d);
    if (!n) return false;
    if (n.startsWith(tempNorm + "/") || n === tempNorm) return true;
    return /\/\.test-sandbox(\/|$)/.test(n) || /\/am-nodegov-/.test(n) || /\/alm-fastcheck/.test(n) || /\/appdata\/local\/temp\//.test(n);
  };
  const backends = procs.filter((p) => isBackendCmd(p.cmd)).map((p) => ({ ...p, dataRoot: dataRootOf(p.cmd) }));
  const errors = [];
  const guiPidObj = guiPid && Number(guiPid.pid) > 0 ? guiPid : null;
  let liveGatewayPid = 0;
  let liveBackendPid = 0;
  if (guiPidObj) {
    const gp = procs.find((p) => Number(p.pid) === Number(guiPidObj.pid));
    if (gp && isGatewayProc(gp)) liveGatewayPid = Number(gp.pid);
  }
  if (liveGatewayPid && Number(guiPidObj.backendPid) > 0) {
    const bp = procs.find((p) => Number(p.pid) === Number(guiPidObj.backendPid));
    if (bp && isBackendCmd(bp.cmd)) liveBackendPid = Number(bp.pid);
  }
  const sandboxBackends = backends.filter((b) => isSandboxRoot(b.dataRoot));
  const realBackends = backends.filter((b) => !isSandboxRoot(b.dataRoot));
  if (sandboxBackends.length) {
    errors.push("测试沙箱后端残留 " + sandboxBackends.length + " 个: " + sandboxBackends.map((b) => b.pid + "@" + b.dataRoot).join(", "));
  }
  const byRoot = new Map();
  for (const b of realBackends) {
    const k = b.dataRoot || "(unknown-dataRoot)";
    if (!byRoot.has(k)) byRoot.set(k, []);
    byRoot.get(k).push(b);
  }
  for (const [root, arr] of byRoot) {
    if (arr.length > 1) errors.push("同一 dataRoot 存在多个 --backend-only 后端 (" + arr.length + "): " + root + " :: pids=" + arr.map((b) => b.pid).join(","));
  }
  // 孤儿判定只针对当前 home 的 dataRoot；其它 dataRoot 视为独立实例（只要求每 root ≤1 个后端）。
  const homeRootBackends = realBackends.filter((b) => b.dataRoot === realRoot);
  const otherRootBackends = realBackends.filter((b) => b.dataRoot !== realRoot);
  const orphans = homeRootBackends.filter((b) => Number(b.pid) !== liveBackendPid);
  if (orphans.length) {
    errors.push("存在未被 live gui.pid/gateway 引用的孤儿后端 " + orphans.length + " 个: " + orphans.map((b) => b.pid + "@" + (b.dataRoot || "?")).join(", "));
  }
  if (liveGatewayPid) {
    if (!liveBackendPid) errors.push("GUI 运行中（gateway pid " + liveGatewayPid + "）但 gui.pid.backendPid 不存活或命令行不匹配");
    else {
      const lb = backends.find((b) => Number(b.pid) === liveBackendPid);
      if (lb && lb.dataRoot !== realRoot) errors.push("当前 backend 的 dataRoot 与 home 不匹配: " + lb.dataRoot + " != " + realRoot);
    }
  }
  // 孤儿端口：监听 owner 是 ALM 后端/网关，但不在 live gui.pid 的 pid/backendPid 中。
  const almPids = new Set();
  for (const p of procs) {
    if (isBackendCmd(p.cmd) || isGatewayProc(p)) almPids.add(Number(p.pid));
  }
  const livePids = new Set([liveGatewayPid, liveBackendPid].filter((n) => n > 0));
  // 其它 dataRoot 的独立实例（每 root≤1）不按孤儿端口处理。
  const otherAllowedPids = new Set(otherRootBackends.map((b) => Number(b.pid)));
  const orphanPorts = listeners.filter((l) => almPids.has(Number(l.pid)) && !livePids.has(Number(l.pid)) && !otherAllowedPids.has(Number(l.pid)));
  if (orphanPorts.length) {
    errors.push("孤儿回环端口 " + orphanPorts.length + " 个: " + orphanPorts.map((l) => l.port + "(pid " + l.pid + ")").join(", "));
  }
  const cleanable = Array.from(new Set([...orphans.map((b) => Number(b.pid)), ...sandboxBackends.map((b) => Number(b.pid))])).filter((pid) => pid > 0 && !livePids.has(pid));
  return {
    ok: errors.length === 0,
    home,
    realRoot,
    errors,
    cleanablePids: cleanable,
    summary: {
      backendOnlyTotal: backends.length,
      realRoots: byRoot.size,
      liveGatewayPid,
      liveBackendPid,
      orphans: orphans.length,
      sandboxBackends: sandboxBackends.length,
      orphanPorts: orphanPorts.length,
    },
  };
}

function collectWindows() {
  const ps = `
$ErrorActionPreference='SilentlyContinue'
$procs = Get-CimInstance Win32_Process | Where-Object {
  ($_.Name -match '^(node|alm-gateway)\\.exe$') -or ([string]$_.CommandLine -match 'gui-server\\.mjs|alm-gateway|cli\\.mjs')
} | ForEach-Object {
  [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=[string]$_.Name; cmd=[string]$_.CommandLine }
}
$lis = Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ port=[int]$_.LocalPort; pid=[int]$_.OwningProcess } }
[pscustomobject]@{ processes=@($procs); listeners=@($lis) } | ConvertTo-Json -Depth 4 -Compress
`;
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  let j = null;
  try {
    let txt = String(r.stdout || "").trim();
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    j = JSON.parse(txt);
  } catch {}
  if (!j) throw new Error("PowerShell 进程采集失败：exit=" + r.status + " " + String(r.stderr || r.stdout || "").slice(0, 200));
  const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  return { processes: arr(j.processes).map((p) => ({ pid: Number(p.pid) || 0, ppid: Number(p.ppid) || 0, name: String(p.name || ""), cmd: String(p.cmd || "") })), listeners: arr(j.listeners).map((l) => ({ port: Number(l.port) || 0, pid: Number(l.pid) || 0 })) };
}

function collect() {
  if (process.platform === "win32") return collectWindows();
  // 非 Windows：只做进程级检查（无网关/端口信息时 listeners 为空）。
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 30000 });
  if (r.status !== 0) throw new Error("ps 不可用");
  const processes = String(r.stdout || "").split(/\r?\n/).filter(Boolean).map((line) => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), name: "node", cmd: m[3] } : null;
  }).filter(Boolean).filter((p) => /gui-server\.mjs|alm-gateway|cli\.mjs/.test(p.cmd));
  return { processes, listeners: [] };
}

function readGuiPid(home) {
  const f = join(home, ".agent-memory", "gui.pid");
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; }
}

function readInput(home) {
  const data = collect();
  return { ...data, guiPid: readGuiPid(home) };
}

function main() {
  const home = resolve(opt("--home", homedir()));
  const cleanMode = has("--clean-orphans");
  const apply = has("--apply");
  let input;
  try { input = readInput(home); } catch (e) {
    if (jsonOut) console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
    else console.error("FAIL  gui-process-check 采集失败：" + String(e.message || e));
    process.exit(2);
  }
  const ev = evaluateProcesses(input, { home });
  if (cleanMode) {
    const victims = input.processes.filter((p) => ev.cleanablePids.includes(Number(p.pid)));
    const lines = victims.map((p) => p.pid + " :: " + String(p.cmd || "").slice(0, 160));
    if (jsonOut) console.log(JSON.stringify({ clean: true, apply, home, wouldKill: victims.map((p) => p.pid), lines, evaluate: ev }, null, 2));
    else {
      console.log((apply ? "清理" : "dry-run 可清理") + " 孤儿后端 " + victims.length + " 个：");
      for (const l of lines) console.log("  " + l);
      if (!apply) console.log("（未终止；加 --apply 才按命令行/dataRoot 身份匹配实际终止）");
    }
    if (!apply) process.exit(ev.ok ? 0 : 1);
    let killed = 0;
    for (const p of victims) {
      try { process.kill(Number(p.pid), "SIGTERM"); killed++; } catch {}
    }
    if (!jsonOut) console.log("已终止 " + killed + "/" + victims.length + " 个（保留当前 live gateway/backend）");
    if (!apply) process.exit(0);
    const after = evaluateProcesses(readInput(home), { home });
    if (jsonOut) console.log(JSON.stringify({ after }, null, 2));
    else console.log(after.ok ? "清理后：U-35 GUI 进程收敛 OK" : "清理后仍不通过：" + after.errors.join(" | "));
    process.exit(after.ok ? 0 : 1);
  }
  if (jsonOut) console.log(JSON.stringify(ev, null, 2));
  else {
    console.log((ev.ok ? "PASS  " : "FAIL  ") + "gui-process-check (U-35) home=" + ev.home);
    console.log("  backend-only 总数=" + ev.summary.backendOnlyTotal + " dataRoot=" + ev.summary.realRoots + " liveGateway=" + ev.summary.liveGatewayPid + " liveBackend=" + ev.summary.liveBackendPid + " 孤儿后端=" + ev.summary.orphans + " 沙箱后端=" + ev.summary.sandboxBackends + " 孤儿端口=" + ev.summary.orphanPorts);
    for (const e of ev.errors) console.log("  - " + e);
    if (ev.cleanablePids.length) console.log("  可清理 pids: " + ev.cleanablePids.join(",") + "（--clean-orphans 先 dry-run，再加 --apply）");
    console.log(ev.ok ? "GUI-PROCESS OK" : "GUI-PROCESS FAIL");
  }
  process.exit(ev.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
