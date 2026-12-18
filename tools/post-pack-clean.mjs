// 1.5.11：打包成功后精确清理 stage 与 .test-sandbox；默认 dry-run。
import { existsSync, rmSync, statSync, readdirSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { isProtected } from "../engine/protected-paths.mjs";

function argsOf(argv) {
  const out = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--dry-run") out.apply = false;
    else if (a === "--version") out.version = argv[++i];
    else if (a === "--stage-dir") out.stageDir = argv[++i];
    else if (a === "--source-root") out.sourceRoot = argv[++i];
    else if (a === "--json") out.json = true;
  }
  return out;
}

function treeBytes(p) {
  let bytes = 0;
  let files = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else { bytes += statSync(f).size; files++; }
    }
  };
  walk(p);
  return { bytes, files };
}

export function planPostPackClean({ version, stageDir, sourceRoot = process.cwd() } = {}) {
  const targets = [];
  const v = String(version || "").trim();
  if (v) {
    const stage = stageDir ? resolve(stageDir) : join(tmpdir(), "alm-stage-" + v);
    targets.push({ kind: "stage", path: stage, allowed: basename(stage) === "alm-stage-" + v });
  }
  const sandbox = join(resolve(sourceRoot), ".test-sandbox");
  targets.push({ kind: "sandbox", path: sandbox, allowed: basename(sandbox) === ".test-sandbox" });
  return targets.filter((t) => t.allowed && existsSync(t.path) && !isProtected(t.path, sourceRoot));
}

export function runPostPackClean(options = {}) {
  const targets = planPostPackClean(options);
  const items = [];
  let bytes = 0;
  let skipped = [];
  for (const t of targets) {
    if (t.kind === "sandbox" && existsSync(join(t.path, ".lock"))) {
      skipped.push({ ...t, reason: "测试进程锁存在" });
      continue;
    }
    let size = 0;
    try { size = treeBytes(t.path).bytes; } catch {}
    if (options.apply) {
      try { rmSync(t.path, { recursive: true, force: true }); } catch (e) {
        skipped.push({ ...t, reason: String((e && e.message) || e) });
        continue;
      }
    }
    bytes += size;
    items.push({ kind: t.kind, path: t.path, bytes: size, applied: options.apply === true });
  }
  return { ok: true, dryRun: options.apply !== true, items, skipped, bytes, targets: targets.map((t) => t.path) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = argsOf(process.argv.slice(2));
  const r = runPostPackClean({ version: a.version, stageDir: a.stageDir, sourceRoot: a.sourceRoot, apply: a.apply });
  if (a.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log((r.dryRun ? "[dry] " : "[apply] ") + "post-pack-clean");
    for (const it of r.items) console.log("  " + it.kind + ": " + it.path + " (" + it.bytes + "B)");
    for (const s of r.skipped) console.log("  skip: " + s.path + " :: " + s.reason);
  }
  process.exit(r.ok ? 0 : 2);
}
