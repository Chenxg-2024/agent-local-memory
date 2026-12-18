// 1.5.11：WAL/数据治理检查（只判数据，不判包完整性）。
import { existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function argsOf(argv) {
  const out = { home: homedir() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--home") out.home = argv[++i];
    else if (a === "--data") out.data = argv[++i];
    else if (a === "--json") out.json = true;
    else if (a === "--skip-doctor") out.skipDoctor = true;
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function walBytes(data) {
  let bytes = 0;
  let files = 0;
  try {
    for (const name of readdirSync(data)) {
      if (!/^wal-before[-_.]/i.test(name)) continue;
      try { const st = statSync(join(data, name)); bytes += st.size; files++; } catch {}
    }
  } catch {}
  return { bytes, files };
}

function runCli(pkgRoot, cliArgs) {
  const cli = join(pkgRoot, "engine", "cli.mjs");
  if (!existsSync(cli)) return { ok: false, error: "cli.mjs missing" };
  const r = spawnSync(process.execPath, [cli, ...cliArgs], {
    cwd: pkgRoot,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout || "")); } catch {}
  return { ok: r.status === 0, status: r.status, json, stdout: String(r.stdout || "").slice(-3000), stderr: String(r.stderr || "").slice(-2000) };
}

export function walGovernanceCheck(options = {}) {
  const data = resolve(options.data || join(options.home || homedir(), ".agent-memory"));
  const pkgRoot = options.pkgRoot || resolve(fileURLToPath(import.meta.url), "..", "..");
  const result = { ok: true, status: "pass", data, hard: [], warnings: [], checks: [] };
  const state = join(data, "memory.shard", "state.json");
  const meta = join(data, "memory.shard", "meta.json");
  if (!existsSync(data) || (!existsSync(state) && !existsSync(meta))) {
    result.status = "skipped";
    result.reason = "no-store";
    result.checks.push({ id: "store", ok: true, detail: "no-store（全新安装）" });
    return result;
  }
  for (const [id, file] of [["state", state], ["meta", meta]]) {
    if (!existsSync(file)) { result.checks.push({ id, ok: true, detail: "absent" }); continue; }
    const j = readJson(file);
    const ok = j && typeof j === "object";
    result.checks.push({ id, ok, detail: ok ? String(statSync(file).size) + "B" : "JSON 解析失败" });
    if (!ok) result.hard.push(id + "-read-failed");
  }
  if (!options.skipDoctor) {
    const doctor = runCli(pkgRoot, ["doctor", "--json", "--data-dir", data]);
    result.doctor = { ok: doctor.ok, status: doctor.status };
    if (!doctor.json) result.warnings.push("doctor JSON 不可解析（可能为旧版本），跳过 doctor 硬判定");
    else if (doctor.json.ok !== true) {
      const problems = Array.isArray(doctor.json.problems) ? doctor.json.problems : [];
      const soft = new Set(["wal-oversize-op", "wal-bloat", "count-mismatch", "meta-counts-lag"]);
      const hard = problems.filter((p) => !soft.has(String(p.id || "")));
      if (hard.length) result.hard.push("doctor-failed:" + hard.slice(0, 3).map((p) => p.id || p.severity || "?").join(","));
      else result.warnings.push("doctor 仅有 WAL 可恢复告警：" + problems.map((p) => p.id || "?").slice(0, 3).join(","));
    }
    const p0 = runCli(pkgRoot, ["p0-check", "--json", "--data-dir", data]);
    result.p0 = { ok: p0.ok };
    if (!p0.ok) result.warnings.push("p0-check 未通过（WARN，不阻断安装）");
  }
  const wal = walBytes(data);
  result.wal = wal;
  if (wal.bytes > 512 * 1024 * 1024) result.warnings.push("wal-before 超过 512MB，建议 memory gc --wal");
  if (result.hard.length) { result.ok = false; result.status = "fail"; }
  else if (result.warnings.length) result.status = "warn";
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = argsOf(process.argv.slice(2));
  const r = walGovernanceCheck(a);
  if (a.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log("wal-governance-check " + r.status.toUpperCase());
    console.log("  data: " + r.data);
    for (const c of r.checks) console.log("  " + (c.ok ? "ok  " : "fail") + " " + c.id + " :: " + c.detail);
    for (const e of r.hard) console.log("  hard: " + e);
    for (const w of r.warnings) console.log("  warn: " + w);
  }
  process.exit(r.status === "fail" ? 1 : 0);
}
