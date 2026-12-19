// 1.5.11：交付/包完整性治理检查（不负责 WAL 数据判定）。
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { repoRootOf } from "../engine/project-paths.mjs";

const REQUIRED = [
  "local-memory.ts",
  "package.json",
  "project-meta.json",
  "engine/cli.mjs",
  "engine/gui-server.mjs",
  "engine/mcp-plugins.mjs",
  "engine/log-governance.mjs",
  "engine/protected-paths.mjs",
  "tools/change-gate.mjs",
  "tools/install-manifest.json",
  "tools/selfcheck-package.mjs",
];

function argsOf(argv) {
  const out = { home: join(homedir(), ".agent-memory") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--package") out.package = argv[++i];
    else if (a === "--home") out.home = argv[++i];
    else if (a === "--installer") out.installer = true;
    else if (a === "--precopy") out.precopy = true;
    else if (a === "--json") out.json = true;
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function pkgChecks(dir) {
  const root = resolve(dir);
  const checks = [];
  for (const rel of REQUIRED) {
    const f = join(root, rel);
    let ok = false;
    let detail = "missing";
    try { const st = statSync(f); ok = st.isFile() && st.size > 0; detail = ok ? String(st.size) : "empty"; } catch {}
    checks.push({ id: "file:" + rel, ok, detail });
  }
  const meta = readJson(join(root, "project-meta.json"));
  const pkg = readJson(join(root, "package.json"));
  const mv = String(meta && meta.version || "");
  const pv = String(pkg && pkg.version || "");
  checks.push({ id: "version:project-meta", ok: !!mv, detail: mv });
  checks.push({ id: "version:package-json", ok: !!pv, detail: pv });
  checks.push({ id: "version:match", ok: !!mv && !!pv && mv === pv, detail: mv + " / " + pv });
  const repo = repoRootOf(root);
  const candidates = [
    join(root, "REVIEW-" + mv + ".md"),
    join(root, "docs", "REVIEW-" + mv + ".md"),
    join(repo, "docs", "REVIEW-" + mv + ".md"),
  ];
  const review = candidates.find((p) => existsSync(p)) || candidates[0];
  checks.push({ id: "review:current", ok: !!mv && existsSync(review), detail: review });
  return { ok: checks.every((c) => c.ok), checks, version: mv };
}

function installState(home) {
  const file = join(resolve(home), ".agent-memory", "install-state.json");
  if (!existsSync(file)) return { file, state: null };
  return { file, state: readJson(file) };
}

export function deliveryGovernanceCheck(options = {}) {
  const result = { ok: true, mode: options.package ? "package" : "home", checks: [], errors: [], warnings: [] };
  if (options.package) {
    const r = pkgChecks(options.package);
    result.checks = r.checks;
    result.version = r.version;
    if (!r.ok) {
      result.ok = false;
      result.errors = r.checks.filter((c) => !c.ok).map((c) => c.id + " -> " + c.detail);
    }
    return result;
  }
  const st = installState(options.home);
  result.checks.push({ id: "install-state", ok: true, detail: st.state ? JSON.stringify(st.state) : "absent" });
  if (st.state && st.state.status === "data-repair-needed") {
    if (options.installer === true) {
      result.warnings.push("install-state=data-repair-needed：安装器模式允许重试，WAL 通过后清除");
    } else {
      result.ok = false;
      result.errors.push("install-state=data-repair-needed");
      result.fix = [
        "memory doctor --fix",
        "memory rollback",
        "重跑安装器完成登记（install.ps1 / install.sh）",
      ];
    }
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = argsOf(process.argv.slice(2));
  const r = deliveryGovernanceCheck(a);
  if (a.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log("delivery-governance-check " + (r.ok ? "PASS" : "FAIL") + " mode=" + r.mode);
    for (const c of r.checks) console.log("  " + (c.ok ? "ok  " : "fail") + " " + c.id + " :: " + c.detail);
    for (const e of r.errors) console.log("  error: " + e);
    for (const w of r.warnings) console.log("  warn: " + w);
    for (const f of r.fix || []) console.log("  fix: " + f);
  }
  process.exit(r.ok ? 0 : 1);
}
