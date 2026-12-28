// Author: Ansel · Chen
// 1.6.0-fixed-r2 T106 public snapshot builder wrapper (rules/config + build logic live in public_snapshot_builder.py + public-snapshot-rules.json).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = path.join(HERE, "public_snapshot_builder.py");
const RULES_FILE = path.join(HERE, "public-snapshot-rules.json");
const RULES = JSON.parse(fs.readFileSync(RULES_FILE, "utf8"));
function loadReplacements() {
  const rel = RULES.policyFile;
  if (!rel) return RULES.replacements || [];
  const p = path.resolve(path.join(HERE, ".."), rel);
  if (!fs.existsSync(p)) return RULES.replacements || [];
  const pol = JSON.parse(fs.readFileSync(p, "utf8"));
  return [...(pol.replacements || []), ...(RULES.replacements || [])];
}
const REPLACEMENTS = loadReplacements();

function runPython(args) {
  let last = null;
  for (const cmd of ["python", "python3"]) {
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    if (!r.error || r.error.code !== "ENOENT") return r;
    last = r;
  }
  return last || { status: 1, stdout: "", stderr: "python not found" };
}

export const PUBLIC_SNAPSHOT_RULES = Object.freeze({
  skip: (RULES.skip || []).slice(),
  skillName: (REPLACEMENTS[0] || {}).from || "",
  testName: (REPLACEMENTS[1] || {}).from || "",
  hiddenName: (REPLACEMENTS[0] || {}).from || "",
  hiddenTest: (REPLACEMENTS[1] || {}).from || "",
});

export function buildPublicSnapshot({ source, out, manifestPath, dryRun = false } = {}) {
  const args = [PY, "--source", String(source || path.join(HERE, "..")), "--out", String(out || "")];
  if (manifestPath) args.push("--manifest", String(manifestPath));
  if (dryRun) args.push("--dry-run");
  const r = runPython(args);
  if (r.status !== 0) throw new Error("public snapshot build failed: " + (r.stderr || r.stdout || "").slice(0, 300));
  let parsed = {};
  try { parsed = JSON.parse(r.stdout); } catch {}
  const mPath = path.resolve(String(manifestPath || path.join(String(out || ""), "manifest.json")));
  const manifest = fs.existsSync(mPath) ? JSON.parse(fs.readFileSync(mPath, "utf8")) : null;
  return { ok: true, out: path.resolve(String(out || "")), manifestPath: mPath, manifest, dryRun: !!dryRun, result: parsed };
}

export function verifyPublicSnapshot({ out, manifestPath } = {}) {
  const args = [PY, "--verify", "--out", String(out || "")];
  if (manifestPath) args.push("--manifest", String(manifestPath));
  const r = runPython(args);
  let parsed = { ok: false, bad: 0 };
  try { parsed = JSON.parse(r.stdout); } catch {}
  const mPath = path.resolve(String(manifestPath || path.join(String(out || ""), "manifest.json")));
  const manifest = fs.existsSync(mPath) ? JSON.parse(fs.readFileSync(mPath, "utf8")) : null;
  return { ...parsed, manifest };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      flags[k] = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : true;
    }
  }
  const source = flags.source ? String(flags.source) : path.join(HERE, "..");
  const out = flags.out ? String(flags.out) : "";
  if (!out) {
    console.error("usage: node tools/build-public-snapshot.mjs --source <src> --out <snapshot> [--manifest <path>] [--verify] [--dry-run]");
    process.exit(2);
  }
  try {
    if (flags.verify) {
      const v = verifyPublicSnapshot({ out, manifestPath: flags.manifest ? String(flags.manifest) : undefined });
      console.log(JSON.stringify({ ok: v.ok, bad: v.bad, issues: v.issues || [], files: v.files == null ? null : v.files, manifestPresent: !!v.manifest }, null, 2));
      process.exit(v.ok ? 0 : 1);
    }
    const r = buildPublicSnapshot({ source, out, manifestPath: flags.manifest ? String(flags.manifest) : undefined, dryRun: flags["dry-run"] === true });
    console.log(JSON.stringify({ ok: r.ok, out: r.out, manifest: r.manifestPath, counts: r.manifest && r.manifest.counts }, null, 2));
    process.exit(0);
  } catch (e) {
    console.error("build-public-snapshot FAIL: " + (e && e.message || e));
    process.exit(1);
  }
}
