// alm-fastcheck Rust 工具测试：selftest/inventory/selfcheck/consistency/fix(dry-run+apply+拒改+备份)/clean(拒绝越界+apply)/regress smoke
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const exe = join(root, "tools", "alm-fastcheck", "alm-fastcheck.exe");
check("二进制存在", existsSync(exe), exe);
const run = (args, opts = {}) => {
  const r = spawnSync(exe, args, { encoding: "utf8", windowsHide: true, timeout: 120000, ...opts });
  let json = null; try { json = JSON.parse(String(r.stdout || "").trim()); } catch {}
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), json };
};
if (!existsSync(exe)) { console.log("FASTCHECK TEST FAIL"); process.exit(1); }
const st = run(["selftest"]);
check("selftest NIST SHA-256 ok", st.status === 0 && st.json && st.json.ok === true, st.stdout.trim());
const base = mkdtempSync(join(tmpdir(), "alfast-"));
try {
  const invOut = join(base, "inventory.json");
  const rulesOut = join(base, "rules.json");
  const inv = run(["inventory", "--root", root, "--out", invOut, "--rules-out", rulesOut]);
  let arr = []; try { arr = JSON.parse(readFileSync(invOut, "utf8")); } catch {}
  const rules = readFileSync(rulesOut, "utf8");
  check("inventory 解析 LOCAL 清单（副作用/超时/独占/规则）", inv.status === 0 && arr.length >= 100 && arr[0].name === "smoke" && arr[0].mode === "parallel" && arr[0].exclusive === false && typeof arr[0].command === "string" && typeof arr[0].usesFixedPort === "boolean" && /"ruleset":"fastcheck-rules-1"/.test(rules), "count=" + arr.length);
  const sc = run(["selfcheck", "--root", root, "--json"]);
  check("selfcheck 真实仓库 ok", sc.status === 0 && sc.json && sc.json.ok === true, sc.stdout.slice(0, 160));
  const cs = run(["consistency", "--root", root, "--json"]);
  check("consistency 真实仓库 ok", cs.status === 0 && cs.json && cs.json.ok === true, cs.stdout.slice(0, 160));
  // fixture: fix + consistency
  const fx = join(base, "fixture");
  mkdirSync(join(fx, "skills", "demo"), { recursive: true });
  mkdirSync(join(fx, "docs"), { recursive: true });
  writeFileSync(join(fx, "project-meta.json"), JSON.stringify({ name: "demo", version: "9.9.9" }, null, 2));
  writeFileSync(join(fx, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2) + "\n");
  writeFileSync(join(fx, "skills", "demo", "SKILL.md"), "---\nname: demo\nversion: 1.0.0\n---\nbody\n");
  writeFileSync(join(fx, "docs", "资产台账.md"), "| A-0001 | x |\n");
  writeFileSync(join(fx, "docs", "资产台账.json"), JSON.stringify({ rows: [{ "序号": "A-0001" }], changes: [] }, null, 2));
  writeFileSync(join(fx, "docs", "README.md"), "# agent-local-memory 1.0.0\n\n> 当前版本：**1.0.0** · 见历史\n\n### 1.0.0 历史发布\n");
  writeFileSync(join(fx, "docs", "CHANGELOG.md"), "## 1.0.0（历史）\n- 旧发布记录 1.0.0\n");
  writeFileSync(join(fx, "progress.md"), "# p\n");
  const dry = run(["fix", "--root", fx]);
  check("fix dry-run 列出 package/skills/README 三处当前版本字段且不改文件", dry.status === 0 && dry.json && dry.json.dryRun === true && dry.json.files.length === 3 && JSON.parse(readFileSync(join(fx, "package.json"), "utf8")).version === "1.0.0", dry.stdout.slice(0, 240));
  const bad = run(["fix", "--root", fx, "--apply", "--expect-files", "1"]);
  check("fix --apply expect-files 不匹配拒绝", bad.status === 2 && bad.json && bad.json.code === "expect-files-mismatch" && JSON.parse(readFileSync(join(fx, "package.json"), "utf8")).version === "1.0.0", bad.stdout.trim());
  const ap = run(["fix", "--root", fx, "--apply", "--expect-files", "3"]);
  const pkgv = JSON.parse(readFileSync(join(fx, "package.json"), "utf8")).version;
  const sk = readFileSync(join(fx, "skills", "demo", "SKILL.md"), "utf8");
  const rm = readFileSync(join(fx, "docs", "README.md"), "utf8");
  const cl = readFileSync(join(fx, "docs", "CHANGELOG.md"), "utf8");
  check("fix --apply 只改白名单当前版本字段，历史段/CHANGELOG 不变，并生成备份+journal+done", ap.status === 0 && ap.json && ap.json.ok === true && ap.json.applied === 3 && ap.json.level1Ok === true && pkgv === "9.9.9" && /version: 9\.9\.9/.test(sk) && /^# agent-local-memory 9\.9\.9/.test(rm) && rm.includes("当前版本：**9.9.9**") && rm.includes("### 1.0.0 历史发布") && cl.includes("## 1.0.0（历史）") && existsSync(join(ap.json.backupDir, "ops.json")) && existsSync(join(ap.json.backupDir, "done")), ap.stdout.slice(0, 260));
  const cfix = run(["consistency", "--root", fx, "--json"]);
  check("fix 后 consistency 一级通过", cfix.status === 0 && cfix.json && cfix.json.ok === true, cfix.stdout.slice(0, 160));
  // clean: only temp list
  const cdir = join(homedir(), ".agent-memory", "tmp", "alm-fastcheck-test-" + process.pid);
  mkdirSync(cdir, { recursive: true });
  const tf = join(cdir, "junk.txt");
  writeFileSync(tf, "x");
  const man1 = join(base, "clean-manifest.txt");
  writeFileSync(man1, tf + "\n");
  const cdry = run(["clean", "--manifest", man1]);
  check("clean dry-run 不删", cdry.status === 0 && cdry.json && cdry.json.dryRun === true && existsSync(tf), cdry.stdout.trim());
  const cap = run(["clean", "--manifest", man1, "--apply"]);
  check("clean --apply 删除清单内文件", cap.status === 0 && cap.json && cap.json.ok === true && !existsSync(tf), cap.stdout.trim());
  const outside = join(base, "outside.txt");
  writeFileSync(outside, "keep");
  const man2 = join(base, "clean-manifest-bad.txt");
  writeFileSync(man2, outside + "\n");
  const cbad = run(["clean", "--manifest", man2, "--apply"]);
  check("clean 拒绝临时根之外路径且不删除", cbad.status === 1 && cbad.json && cbad.json.refused === 1 && existsSync(outside), cbad.stdout.trim());
  // clean 默认保护 fix 备份（一致性通过+确认前不删），--allow-backups 才放行
  const bkdir = join(homedir(), ".agent-memory", "tmp", "alm-fastcheck", "backup-test-" + process.pid);
  mkdirSync(bkdir, { recursive: true });
  const bkfile = join(bkdir, "x.bak");
  writeFileSync(bkfile, "b");
  const man3 = join(base, "clean-manifest-backup.txt");
  writeFileSync(man3, bkfile + "\n");
  const cback = run(["clean", "--manifest", man3, "--apply"]);
  check("clean 默认拒绝删除 fix 备份", cback.status === 1 && cback.json && cback.json.refused === 1 && existsSync(bkfile), cback.stdout.trim());
  const cback2 = run(["clean", "--manifest", man3, "--apply", "--allow-backups"]);
  check("clean --allow-backups 按清单删除备份", cback2.status === 0 && cback2.json && cback2.json.ok === true && !existsSync(bkfile), cback2.stdout.trim());
  // 缓存目录/版本头/损坏重建/--no-cache 不落盘
  const cdirA = join(base, "cache-a");
  const cw1 = run(["consistency", "--root", root, "--runtime", root, "--cache-dir", cdirA, "--json"]);
  const cfA = join(cdirA, "hash-cache.tsv");
  const cacheText = existsSync(cfA) ? readFileSync(cfA, "utf8") : "";
  check("consistency 写版本化缓存头(fastcheck-cache)", /^#alm-fastcheck-cache-v1\ttool=1\.0\.0\truleset=fastcheck-rules-1/.test(cacheText), "cwExit=" + cw1.status + " cache=" + cacheText.length);
  writeFileSync(cfA, "corrupted\n");
  run(["consistency", "--root", root, "--runtime", root, "--cache-dir", cdirA, "--json"]);
  const cacheText2 = existsSync(cfA) ? readFileSync(cfA, "utf8") : "";
  check("缓存损坏自动重建版本头", /^#alm-fastcheck-cache-v1\ttool=1\.0\.0\truleset=fastcheck-rules-1/.test(cacheText2), cacheText2.slice(0, 80));
  const cdirB = join(base, "cache-nocache");
  run(["consistency", "--root", root, "--runtime", root, "--cache-dir", cdirB, "--no-cache", "--json"]);
  check("--no-cache 不写缓存文件", !existsSync(join(cdirB, "hash-cache.tsv")), cdirB);
  // bench D 指标
  const bOut = join(base, "bench.json");
  const bm = run(["bench", "--root", root, "--iterations", "3", "--cold-iterations", "2", "--cache-dir", join(base, "cache-bench"), "--out", bOut]);
  let bj = null; try { bj = JSON.parse(readFileSync(bOut, "utf8")); } catch {}
  const bRow = run(["bench", "--root", root, "--iterations", "2", "--cold-iterations", "1"]);
  check("bench 输出 D 指标(≤200ms 热缓存, health 单列排除)", bm.status === 0 && bj && bj.ok === true && bj.dTargetMs === 200 && bj.healthExcluded === true && bj.healthMs === null && bj.dCombinedMs && bj.dCombinedMs.median <= 200 && typeof bj.dPass === "boolean" && bRow.status === 0 && bRow.json && typeof bRow.json.selfcheckMs.median === "number" && /fastcheck-cache-/.test(bRow.json.cacheDir || ""), bRow.stdout.slice(0, 240));
  // regress smoke
  const rg = run(["regress", "--root", root, "--only", "smoke", "--threads", "1", "--json"]);
  check("regress smoke PASS", rg.status === 0 && rg.json && rg.json.ok === true && rg.json.pass === 1 && rg.json.fail === 0, rg.stdout.slice(0, 200));
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
  try { rmSync(join(homedir(), ".agent-memory", "tmp", "alm-fastcheck-test-" + process.pid), { recursive: true, force: true }); } catch {}
  try { rmSync(join(homedir(), ".agent-memory", "tmp", "alm-fastcheck", "backup-test-" + process.pid), { recursive: true, force: true }); } catch {}
}
console.log(fail ? "ALM FASTCHECK TEST FAIL " + fail : "ALM FASTCHECK TEST OK");
process.exit(fail ? 1 : 0);
