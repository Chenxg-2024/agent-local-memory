// Author: Ansel Chen
// 1.6.0 修复轮 F8/T801：cleanup-history 工具沙盘测试（dry-run 精确清单无通配符/白名单断言/pre-1.6.0-ux-fix-* 不匹配旧归档规则/引用校验豁免/trash 完整路径/execute 先建 clean 备份再逐路径删+复检+幂等）。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, renameSync, readFileSync, utimesSync, statSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import {
  buildCleanupPlan, runCleanup, assertWhitelistSafe, isLegacyPreArchive, checkPluginsBackupReferenced, whitelistHit, ensureCleanBackup, scanExternalReferences, CLEANUP_SCHEMA, RECEIPT_SCHEMA, PROJECT_VERSION,
} from "../tools/cleanup-history.mjs";
import { runTar } from "../engine/tar.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const w = (base, rel, content = "x\n") => { const p = join(base, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, content, "utf8"); return p; };
const now = new Date("2026-12-26T08:50:00.000Z");
const old = new Date(now.getTime() - 2 * 24 * 3600 * 1000);
const touchOld = (p) => { utimesSync(p, old, old); };

const base = mkdtempSync(join(tmpdir(), "am-cleanup-"));
const root = join(base, "repo"), home = join(base, "home"), tempDir = join(base, "temp");
const am = join(home, ".agent-memory"), oc = join(home, ".config", "opencode");
try {
  // ---------- fixture：root ----------
  w(root, "docs/guide.md");
  w(root, "output/1.5.10-selfcheck/a.txt");
  w(root, "output/agent-local-memory-1.5.11/b.txt");
  w(root, "output/agent-local-memory-1.5.14-github/c.txt");
  w(root, "output/workbuddy-recovery-20261208/d.txt");
  w(root, "output/v7-f6-a.log");
  w(root, "output/v7-f6-b-final.log");
  w(root, "output/v7-f6-final-review-packet.md");
  w(root, "output/v7-160-run.log");
  w(root, "output/agent-local-memory-1.6.0-20261226.zip", "zip");
  w(root, "output/cleanup-injected.json", "{}");
  w(root, "history/ledger/l.json", "[]");
  w(root, "history/archive/cleanup-20261226/g.bin");
  w(root, "history/archive/snapshots/s.zip");
  w(root, "history/archive/evidence/e.log");
  w(root, "history/archive/manual-tests-1.5.11/m.txt");
  w(root, "history/archive/manual-tools-1.5.11/t.txt");
  w(root, "history/archive/proxy-branch/p.txt");
  w(root, "history/archive/pre-1.5.14-old/x.txt");
  w(root, "history/archive/pre-1.5.14-20261221/x.txt");
  w(root, "history/archive/pre-1.6.0-upgrade-20261226/y.txt");
  w(root, "history/archive/pre-1.6.0-ux-fix-migration/safe.json", "{\"ok\":true}\n");
  w(root, "history/archive/pre-1.6.0-ux-fix-20261226/rollback.zip", "rb");
  w(root, "history/archive/gates/g.json", "{}");
  w(root, "history/archive/reviews/r.json", "{}");
  w(root, "history/archive/u16-loomy-20261208/u.txt");
  w(root, "history/archive/deploy-1.5.0.log");
  w(root, "history/runtime-archive/ra.txt");
  w(root, "history/packages/pkg.zip");
  w(root, "history/backups/bk.txt");
  w(root, "history/1.5.7-selfcheck/log.txt");
  w(root, "trash/agent-memory-loomy.json.local-20261215");
  w(root, "trash/fastcheck-clean-result-20261220.json");
  mkdirSync(join(root, "trash", "pre-1.5.10"), { recursive: true });
  w(root, ".test-sandbox/sb.txt");
  // ---------- fixture：home/.agent-memory ----------
  w(am, "memory.shard/shard.jsonl", "{\"id\":\"m1\"}\n");
  w(am, "memory.shard/tombstones.jsonl", "{\"id\":\"t1\"}\n");
  w(am, "opts.json", "{\"hotWindow\":2000}\n");
  w(am, "runtime.json", "{\"port\":8784}\n");
  w(am, "patrol.json", "{}\n");
  w(am, "project-bound.json", "{}\n");
  w(am, "p0-baseline.json", "{}\n");
  w(am, "mcp-plugins.json", JSON.stringify({ plugins: { "plugin-glm": { id: "plugin-glm", version: "0.11.6", rollback: { backupDir: join(am, "backup", "plugin-glm-abc123"), archiveDir: join(am, "backup", "plugin-glm-abc123") } } } }, null, 2) + "\n");
  w(am, "backups/daily/2026-12-26.tgz", "d1");
  w(am, "backups/daily/2026-12-07.tgz", "d2");
  w(am, "backups/partial/partial-1.tar.gz", "p1");
  w(am, "backups/monthly/2026-12.tgz", "m1");
  w(am, "backups/pre-cleanup-20261226021314/a.bin", "pc");
  w(am, "backups/p0-baseline-20261226025408-2712.json", "{}");
  w(am, "backups/clean/keep.tgz", "keep");
  w(am, "backup/plugin-glm-abc123/f1.txt", "referenced-backup");
  w(am, "backup/pre-autopurge-20261220/f2.txt", "old-backup");
  w(am, "skills/registry.json", "{\"items\":[]}\n");
  w(am, "skills/global/g/SKILL.md", "---\nname: g\n---\n");
  const staleBak = w(am, "skills/.lock.stale-111.bak", "{}");
  const staleTmp = w(am, "skills/registry.json.1.abc.tmp", "{}");
  const freshBak = w(am, "skills/new.bak", "{}");
  touchOld(staleBak); touchOld(staleTmp);
  w(am, "logs/audit.log", "audit\n");
  w(am, "logs/audit.log.1", "old-audit\n");
  w(am, "logs/cleanup.jsonl", "{}\n");
  w(am, "logs/system-observe.jsonl.1.1.1.1", "old-observe\n");
  const tmpOldDir = join(am, "tmp", "agent-local-memory");
  w(tmpOldDir, "a.txt");
  touchOld(tmpOldDir);
  const tmpNewDir = join(am, "tmp", "new-dir");
  w(tmpNewDir, "a.txt");
  touchOld(join(tmpNewDir, "a.txt"));
  utimesSync(tmpNewDir, now, now);
  const tmpCleanup = join(am, "tmp", "cleanup");
  w(tmpCleanup, "state.json", "{}\n");
  utimesSync(tmpCleanup, now, now);
  const lcOld = w(am, "tmp/lc-1.req", "req");
  touchOld(lcOld);
  const aliveDir = join(am, "tmp", "alive-lock");
  w(aliveDir, ".lock", JSON.stringify({ pid: process.pid }) + "\n");
  touchOld(aliveDir);
  w(oc, "plugins/agent-local-memory/index.js", "console.log('ok');\n");
  w(oc, "plugins/plugins-backup/old.txt", "old-plugin-backup");
  w(oc, "plugins-backup/extra.txt", "extra-old-backup");
  // ---------- fixture：temp ----------
  w(tempDir, "opencode/pkg-old/a.txt");
  w(tempDir, "opencode/keep.txt");

  // ===== 1) 旧归档规则：pre-1.6.0-ux-fix-* 必须保留 =====
  const rules = {
    mig: isLegacyPreArchive("pre-1.6.0-ux-fix-migration"),
    roll: isLegacyPreArchive("pre-1.6.0-ux-fix-20261226"),
    upg: isLegacyPreArchive("pre-1.6.0-upgrade-x"),
    old14: isLegacyPreArchive("pre-1.5.14-old"),
    other: isLegacyPreArchive("cleanup-20261226"),
  };
  check("isLegacyPreArchive：pre-1.6.0-ux-fix-migration / pre-1.6.0-ux-fix-20261226 不匹配旧归档规则；pre-1.6.0-upgrade-x / pre-1.5.14-old 匹配", rules.mig === false && rules.roll === false && rules.upg === true && rules.old14 === true && rules.other === false, JSON.stringify(rules));

  // ===== 2) dry-run 清单 =====
  const planOut = join(root, "output", "cleanup-history-dryrun-20261226.json");
  const dry = runCleanup({ mode: "dryrun", root, home, tempDir, now, out: planOut });
  const plan = JSON.parse(readFileSync(planOut, "utf8"));
  const paths = plan.items.map((x) => x.path);
  const rel = (p) => p.replace(/\\/g, "/").slice(root.replace(/\\/g, "/").length + 1);
  const hasItem = (suffix) => paths.some((p) => p.replace(/\\/g, "/").endsWith(suffix));
  check("dryrun 写出清单 JSON（schema/at/summary/items/exempt/excluded/whitelist/refChecks/checks）", plan.schema === CLEANUP_SCHEMA && plan.mode === "dryrun" && plan.projectVersion === PROJECT_VERSION && dry.ok === true && dry.out === planOut && Array.isArray(plan.items) && plan.items.length > 25 && plan.summary.deleteItems === plan.items.length && plan.summary.deleteBytes > 0 && plan.summary.garbageBackupItems >= 5, JSON.stringify(plan.summary));
  check("清单全为显式绝对路径无通配符（无 * ? [ ] { }；checks.noWildcard/whitelistSafe/legacyPreExcluded 全 true；id 唯一 D-xxx）", plan.items.every((it) => /^(?:[A-Za-z]:[\\/]|\/)/.test(it.path) && !/[*?\[\]{}]/.test(it.path) && it.action === "delete" && typeof it.kind === "string" && typeof it.bytes === "number" && typeof it.files === "number") && plan.checks.noWildcard === true && plan.checks.whitelistSafe === true && plan.checks.legacyPreExcluded === true && new Set(plan.items.map((x) => x.id)).size === plan.items.length);
  check("dry-run 不删除磁盘：旧目录/文件仍在（history/packages、backups/daily、plugins/plugins-backup、tmp/old-dir 等）", existsSync(join(root, "history", "packages", "pkg.zip")) && existsSync(join(am, "backups", "daily", "2026-12-26.tgz")) && existsSync(join(oc, "plugins", "plugins-backup", "old.txt")) && existsSync(join(tmpOldDir, "a.txt")) && !existsSync(join(am, "backups", "clean", "2026-12-26.tgz")));

  // ===== 3) 清单覆盖与 garbage 标记 =====
  check("运行时 backups：daily/partial/monthly 子项 + pre-cleanup-20261226021314 + p0-baseline-*.json 均列入（garbage=true 备份/清理归档）", hasItem("backups/daily/2026-12-26.tgz") && hasItem("backups/daily/2026-12-07.tgz") && hasItem("backups/partial/partial-1.tar.gz") && hasItem("backups/monthly/2026-12.tgz") && hasItem("backups/pre-cleanup-20261226021314") && hasItem("backups/p0-baseline-20261226025408-2712.json") && plan.items.find((x) => x.path.endsWith("pre-cleanup-20261226021314")).garbage === true && plan.items.find((x) => x.path.endsWith("2026-12-26.tgz")).garbage === true && plan.items.find((x) => x.path.endsWith("p0-baseline-20261226025408-2712.json")).garbage === false);
  check("history 精确清单：cleanup-20261226（garbage=true）/snapshots/evidence/manual-tests-1.5.11/manual-tools-1.5.11/proxy-branch/runtime-archive/packages/backups/1.5.7-selfcheck + 已复核 37 项 pre-*（pre-1.5.14-20261221、pre-1.6.0-upgrade-20261226）；未在复核名单的 legacy pre（pre-1.5.14-old）→ excluded 待复核不删", ["history/archive/cleanup-20261226", "history/archive/snapshots", "history/archive/evidence", "history/archive/manual-tests-1.5.11", "history/archive/manual-tools-1.5.11", "history/archive/proxy-branch", "history/runtime-archive", "history/packages", "history/backups", "history/1.5.7-selfcheck", "history/archive/pre-1.5.14-20261221", "history/archive/pre-1.6.0-upgrade-20261226"].every((r) => hasItem(r)) && plan.items.find((x) => x.path.endsWith("cleanup-20261226")).garbage === true && plan.items.find((x) => x.path.endsWith("packages")).garbage === false && !hasItem("history/archive/pre-1.5.14-old") && plan.excluded.some((x) => x.path.endsWith("pre-1.5.14-old") && x.reason.includes("未在本轮复核")), "n=" + paths.length);
  check("pre-1.6.0-ux-fix-migration 与 pre-1.6.0-ux-fix-20261226 不在删除清单，且在 excluded（白名单保护）", !hasItem("pre-1.6.0-ux-fix-migration") && !hasItem("pre-1.6.0-ux-fix-20261226") && plan.whitelist.find((x) => x.id === "safe-backup-migration" && x.exists === true && x.required === true) && plan.whitelist.find((x) => x.id === "safe-backup-rollback" && x.required === false));
  check("trash/ 写完整路径（trash/pre-1.5.10 目录 + 两个文件，绝对路径非仅名称）", hasItem("/trash/pre-1.5.10") && hasItem("/trash/agent-memory-loomy.json.local-20261215") && hasItem("/trash/fastcheck-clean-result-20261220.json") && plan.items.filter((x) => x.category === "trash").every((x) => rel(x.path).startsWith("trash/") && x.path.replace(/\\/g, "/").includes("/trash/")));
  check("output 旧交付 4 目录 + v7-f6-*.log 入清单；v7-f6-final-review-packet.md 与白名单（cleanup-*.json、v7-160-*、当前 1.6.0 zip）保留", ["1.5.10-selfcheck", "agent-local-memory-1.5.11", "agent-local-memory-1.5.14-github", "workbuddy-recovery-20261208", "v7-f6-a.log", "v7-f6-b-final.log"].every((n) => hasItem("output/" + n)) && !hasItem("v7-f6-final-review-packet.md") && !hasItem("output/cleanup-injected.json") && !hasItem("output/v7-160-run.log") && !hasItem("output/agent-local-memory-1.6.0-20261226.zip") && plan.excluded.some((x) => x.path.endsWith("v7-f6-final-review-packet.md")), JSON.stringify({ dirs: ["1.5.10-selfcheck", "agent-local-memory-1.5.11", "agent-local-memory-1.5.14-github", "workbuddy-recovery-20261208", "v7-f6-a.log", "v7-f6-b-final.log"].map((n) => [n, hasItem("output/" + n)]), mdIn: hasItem("v7-f6-final-review-packet.md"), cleanupIn: hasItem("output/cleanup-injected.json"), v7160In: hasItem("output/v7-160-run.log"), zipIn: hasItem("output/agent-local-memory-1.6.0-20261226.zip"), mdExcluded: plan.excluded.some((x) => x.path.endsWith("v7-f6-final-review-packet.md")), exTail: plan.excluded.map((x) => x.path.slice(-36)) }));
  check("temp %TEMP%/opencode/pkg-* 入清单、keep.txt 不入；.test-sandbox 入清单；stale skills（.lock.stale-*.bak 与 registry.json.*.tmp）入清单、new.bak 保留", hasItem("opencode/pkg-old") && !hasItem("opencode/keep.txt") && hasItem(".test-sandbox") && hasItem("skills/.lock.stale-111.bak") && hasItem("skills/registry.json.1.abc.tmp") && !hasItem("skills/new.bak") && plan.excluded.some((x) => x.path.endsWith("new.bak")));
  check("tmp 一级项：agent-local-memory 与 lc-1.req（>24h 无活跃锁）入清单；new-dir/cleanup（≤24h）与 alive-lock（pid 存活锁）保留 excluded", hasItem("tmp/agent-local-memory") && hasItem("tmp/lc-1.req") && !hasItem("tmp/new-dir") && !hasItem("tmp/cleanup") && !hasItem("tmp/alive-lock") && plan.excluded.some((x) => x.path.endsWith("alive-lock") && x.reason.includes("活跃锁")) && plan.excluded.some((x) => x.path.endsWith("new-dir") && x.reason.includes("≤24h")));
  check("logs 旧轮转 audit.log.1 与 system-observe.jsonl.1.1.1.1 入清单；当前 audit.log/cleanup.jsonl 保留", hasItem("logs/audit.log.1") && hasItem("logs/system-observe.jsonl.1.1.1.1") && !hasItem("logs/audit.log") && !hasItem("logs/cleanup.jsonl"));

  // ===== 4) 引用校验 / 白名单断言 =====
  const pbExempt = plan.exempt.find((x) => x.path.endsWith("plugins-backup") || x.path.includes("plugin-glm"));
  check("引用校验：backup/plugin-glm-abc123 被 mcp-plugins rollback.backupDir 引用 → exempt（保留不删）；pre-autopurge-20261220 无引用 → 删除；plugins/plugins-backup 无引用 → 删除", !!plan.exempt.find((x) => x.path.endsWith("plugin-glm-abc123") && x.reason.includes("plugin-glm") && x.reason.includes("rollback.backupDir")) && !hasItem("backup/plugin-glm-abc123") && hasItem("backup/pre-autopurge-20261220") && hasItem("plugins/plugins-backup") && plan.refChecks.pluginsBackupReferenced === false && plan.refChecks.backupDirRefs.some((x) => x.name === "plugin-glm-abc123" && x.plugin === "plugin-glm"), JSON.stringify(plan.refChecks));
  check("未在 D8 清单的并行旧备份目录 opencode/plugins-backup 进入 excluded（保留，不删）；backups/clean/keep.tgz 保留；gates/reviews/deploy log 保留", plan.excluded.some((x) => x.path.replace(/\\/g, "/").endsWith("opencode/plugins-backup") && x.reason.includes("不在 D8 精确清单")) && !hasItem("opencode/plugins-backup") && !hasItem("backups/clean/keep.tgz") && !hasItem("history/archive/gates") && !hasItem("history/archive/reviews") && !hasItem("history/archive/deploy-1.5.0.log"), JSON.stringify({ pbEx: plan.excluded.filter((x) => x.path.includes("plugins-backup")).map((x) => ({ p: x.path.slice(-30), r: x.reason.slice(0, 20) })), keepIn: hasItem("backups/clean/keep.tgz"), gatesIn: hasItem("history/archive/gates"), reviewsIn: hasItem("history/archive/reviews"), deployIn: hasItem("history/archive/deploy-1.5.0.log"), pbIn: hasItem("opencode/plugins-backup") }));
  const wlProbe = {
    docs: whitelistHit(join(root, "docs", "guide.md"), { root, home, tempDir }),
    ledger: whitelistHit(join(root, "history", "ledger", "l.json"), { root, home, tempDir }),
    shard: whitelistHit(join(am, "memory.shard", "shard.jsonl"), { root, home, tempDir }),
    skillData: whitelistHit(join(am, "skills", "global", "g", "SKILL.md"), { root, home, tempDir }),
    skillStaleBak: whitelistHit(staleBak, { root, home, tempDir }),
    skillTmp: whitelistHit(staleTmp, { root, home, tempDir }),
    pluginCurrent: whitelistHit(join(oc, "plugins", "agent-local-memory", "index.js"), { root, home, tempDir }),
  };
  check("whitelistHit：docs/history-ledger/memory.shard/skills 在用数据/当前插件命中白名单；skills 下 .lock.stale-*.bak 与 *.tmp 垃圾放行（返回空）", wlProbe.docs === "docs" && wlProbe.ledger === "history-ledger" && wlProbe.shard === "memory-shard" && wlProbe.skillData === "skills-data" && wlProbe.skillStaleBak === "" && wlProbe.skillTmp === "" && wlProbe.pluginCurrent === "plugin-current", JSON.stringify(wlProbe));
  const tampered = { schema: plan.schema, items: [...plan.items, { id: "D-999", category: "hack", path: join(root, "docs", "guide.md"), kind: "file", action: "delete" }] };
  const tw = assertWhitelistSafe(tampered, { root, home, tempDir });
  check("白名单断言：人为把 docs/guide.md 加入删除清单 → assertWhitelistSafe.ok=false（whitelist:docs）", tw.ok === false && tw.violations.some((v) => v.reason === "whitelist:docs"));
  const wild = assertWhitelistSafe({ items: [{ id: "D-998", path: join(root, "output", "v7-f6-*.log") }] }, { root, home, tempDir });
  check("白名单断言：通配符路径 → ok=false（wildcard）", wild.ok === false && wild.violations.some((v) => v.reason === "wildcard"));
  const arcBad = assertWhitelistSafe({ items: [{ id: "D-997", path: join(root, "history", "archive", "reviews") }] }, { root, home, tempDir });
  check("白名单断言：history/archive 下非显式名且非已复核 pre（reviews）→ ok=false", arcBad.ok === false && arcBad.violations.some((v) => v.reason === "archive-not-explicit-and-not-reviewed-pre"));
  const outRoot = assertWhitelistSafe({ items: [{ id: "D-996", path: join(base, "outside.txt") }] }, { root, home, tempDir });
  const relBad = assertWhitelistSafe({ items: [{ id: "D-995", path: "relative/evil.txt" }] }, { root, home, tempDir });
  const exDup = assertWhitelistSafe({ items: [{ id: "D-994", path: join(am, "backup", "plugin-glm-abc123") }], exempt: [{ path: join(am, "backup", "plugin-glm-abc123") }] }, { root, home, tempDir });
  check("白名单断言负向：允许根外路径 → outside-allowed-roots；相对路径 → not-absolute；exempt 同时出现在删除清单 → exempt-also-delete", outRoot.ok === false && outRoot.violations.some((v) => v.reason === "outside-allowed-roots") && relBad.ok === false && relBad.violations.some((v) => v.reason === "not-absolute") && exDup.ok === false && exDup.violations.some((v) => v.reason === "exempt-also-delete"), JSON.stringify({ outRoot: outRoot.violations.map((v) => v.reason), relBad: relBad.violations.map((v) => v.reason), exDup: exDup.violations.map((v) => v.reason) }));
  // 引用命中时 plugins-backup 变 exempt（独立 mini fixture）
  const base2 = mkdtempSync(join(tmpdir(), "am-cleanup-ref-"));
  try {
    const r2 = join(base2, "repo"), h2 = join(base2, "home"), t2 = join(base2, "temp");
    mkdirSync(join(r2, "docs"), { recursive: true });
    mkdirSync(join(r2, "output"), { recursive: true });
    mkdirSync(t2, { recursive: true });
    w(h2, ".config/opencode/plugins/agent-local-memory/index.js", "const p = '../plugins-backup/old'; console.log(p);\n");
    w(h2, ".config/opencode/plugins/plugins-backup/old.txt", "old");
    w(h2, ".agent-memory/opts.json", "{}");
    const p2 = buildCleanupPlan({ root: r2, home: h2, tempDir: t2, now });
    check("plugins-backup 被现有插件文本引用 → exempt 保留（不列入删除）；checkPluginsBackupReferenced.referenced=true", p2.exempt.some((x) => x.path.endsWith("plugins-backup") && x.reason.includes("被现有插件/配置文本引用")) && !p2.items.some((x) => x.path.endsWith("plugins-backup")) && checkPluginsBackupReferenced(h2).referenced === true);
  } finally {
    try { rmSync(base2, { recursive: true, force: true }); } catch {}
  }

  // ===== 5) execute 门禁 =====
  const noConfirm = runCleanup({ mode: "execute", confirm: false, planFile: planOut, root, home, tempDir, now });
  const noPlan = runCleanup({ mode: "execute", confirm: true, planFile: join(base, "nope.json"), root, home, tempDir, now });
  const badSchema = runCleanup({ mode: "execute", confirm: true, planFile: (() => { const f = join(base, "badplan.json"); writeFileSync(f, JSON.stringify({ schema: "x", items: [] })); return f; })(), root, home, tempDir, now });
  check("execute 门禁：缺 confirm → confirm-required；缺 plan → plan-required；schema 不符 → plan-invalid", noConfirm.ok === false && noConfirm.code === "confirm-required" && noPlan.ok === false && noPlan.code === "plan-required" && badSchema.ok === false && badSchema.code === "plan-invalid");
  const tamperFile = join(base, "tampered-plan.json");
  writeFileSync(tamperFile, JSON.stringify(tampered), "utf8");
  const tamperRun = runCleanup({ mode: "execute", confirm: true, planFile: tamperFile, root, home, tempDir, now });
  check("execute 白名单复核：篡改清单加入 docs → whitelist-violation 拒绝执行（docs 仍在）", tamperRun.ok === false && tamperRun.code === "whitelist-violation" && existsSync(join(root, "docs", "guide.md")) && existsSync(join(root, "history", "packages", "pkg.zip")));
  const safeDir = join(root, "history", "archive", "pre-1.6.0-ux-fix-migration");
  const safeTmp = join(base, "safe-moved");
  renameSync(safeDir, safeTmp);
  const noSafe = runCleanup({ mode: "execute", confirm: true, planFile: planOut, root, home, tempDir, now });
  renameSync(safeTmp, safeDir);
  check("execute 前置：缺 F1/F2 安全备份（pre-1.6.0-ux-fix-migration）→ safe-backup-missing 拒绝（未删除任何项）", noSafe.ok === false && noSafe.code === "safe-backup-missing" && existsSync(join(root, "history", "packages", "pkg.zip")) && existsSync(join(am, "backups", "daily", "2026-12-26.tgz")));

  // ===== 6) execute 正常流程：先建 clean 备份 → 逐路径删除 → 复检 =====
  const planSha = sha(readFileSync(planOut));
  const shaBad = runCleanup({ mode: "execute", confirm: true, planFile: planOut, planSha256: "0".repeat(64), root, home, tempDir, now });
  check("execute planSha256 校验：与已复核清单 sha 不一致 → plan-sha-mismatch 拒绝（未删任何项）", shaBad.ok === false && shaBad.code === "plan-sha-mismatch" && existsSync(join(root, "history", "packages", "pkg.zip")));
  // P2-4：外部引用扫描命中计划删除项 → external-reference-detected 拒绝
  const refProbe = join(oc, "plugins", "agent-local-memory", "ref-probe.js");
  writeFileSync(refProbe, "const old = 'pre-autopurge-20261220';\n", "utf8");
  const refRun = runCleanup({ mode: "execute", confirm: true, planFile: planOut, planSha256: planSha, root, home, tempDir, now });
  rmSync(refProbe, { force: true });
  check("P2-4 execute 前外部引用扫描：现有插件文本引用 pre-autopurge-20261220 → external-reference-detected 拒绝且零删除", refRun.ok === false && refRun.code === "external-reference-detected" && Array.isArray(refRun.hits) && refRun.hits.some((h) => String(h.needle).includes("pre-autopurge-20261220")) && existsSync(join(root, "history", "packages", "pkg.zip")), JSON.stringify({ refRun }));
  const tmpProbe = join(oc, "plugins", "agent-local-memory", "tmp-probe.js");
  writeFileSync(tmpProbe, "const d = 'agent/.agent-memory/tmp/agent-local-memory';\n", "utf8");
  const tmpRefHits = scanExternalReferences({ root, home, tempDir }, plan);
  rmSync(tmpProbe, { force: true });
  check("P2-1 tmp 引用扫描：现有插件文本引用 tmp/agent-local-memory → scanExternalReferences 命中（execute 将拒绝）；移除后 0 命中", tmpRefHits.some((h) => String(h.needle).includes("tmp/agent-local-memory")) && scanExternalReferences({ root, home, tempDir }, plan).length === 0, JSON.stringify(tmpRefHits));
  const receiptOut = join(root, "output", "cleanup-history-20261226.json");
  const ex = runCleanup({ mode: "execute", confirm: true, planFile: planOut, planSha256: planSha, root, home, tempDir, now, receipt: receiptOut });
  const receipt = JSON.parse(readFileSync(receiptOut, "utf8"));
  const cleanFile = join(am, "backups", "clean", "2026-12-26.tgz");
  check("execute 成功：回执写出（schema/healthy:true/deleted=清单条数/remaining=[]/errors=[]/whitelistOk:true）", ex.ok === true && ex.healthy === true && receipt.schema === RECEIPT_SCHEMA && receipt.mode === "execute" && receipt.deleted === plan.items.length && receipt.deletedFiles === plan.summary.deleteFiles && receipt.remaining.length === 0 && receipt.errors.length === 0 && receipt.whitelistOk === true && receipt.healthy === true && receipt.skippedMissing === 0, JSON.stringify({ ok: ex.ok, deleted: receipt.deleted, freed: receipt.freedBytes, healthy: receipt.healthy }));
  check("删除后清单所有项均不存在（目标 0 残留）；freedBytes = 清单 deleteBytes", plan.items.every((it) => !existsSync(it.path)) && receipt.freedBytes === plan.summary.deleteBytes && receipt.deletedItems.length === plan.items.length, JSON.stringify({ freed: receipt.freedBytes, planBytes: plan.summary.deleteBytes }));
  const keepPaths = [
    join(root, "docs", "guide.md"), join(am, "memory.shard", "shard.jsonl"), join(am, "opts.json"), join(am, "runtime.json"), join(am, "mcp-plugins.json"), join(am, "patrol.json"), join(am, "project-bound.json"), join(am, "p0-baseline.json"),
    join(am, "skills", "registry.json"), join(am, "skills", "global", "g", "SKILL.md"), join(am, "skills", "new.bak"), join(root, "history", "ledger", "l.json"), join(root, "history", "archive", "pre-1.6.0-ux-fix-migration", "safe.json"), join(root, "history", "archive", "pre-1.6.0-ux-fix-20261226", "rollback.zip"), join(root, "output", "cleanup-injected.json"), join(root, "output", "v7-160-run.log"), join(root, "output", "agent-local-memory-1.6.0-20261226.zip"), join(oc, "plugins", "agent-local-memory", "index.js"),
    join(am, "backup", "plugin-glm-abc123", "f1.txt"), join(am, "backups", "clean", "keep.tgz"), join(oc, "plugins-backup", "extra.txt"), join(tmpNewDir, "a.txt"), join(tmpCleanup, "state.json"), join(aliveDir, ".lock"), join(root, "output", "v7-f6-final-review-packet.md"), join(root, "history", "archive", "gates", "g.json"),
  ];
  check("复检：白名单（docs/memory.shard/opts/runtime/mcp-plugins/skills 在用数据/ledger/pre-1.6.0-ux-fix-* 两个/output 回执与 1.6.0 zip/当前插件）全部保留存在", keepPaths.every((p) => existsSync(p)), JSON.stringify(keepPaths.filter((p) => !existsSync(p)).slice(0, 4)));
  check("复检：exempt（backup/plugin-glm-abc123）与 excluded（opencode/plugins-backup、tmp/new-dir/cleanup/alive-lock、backups/clean/keep.tgz、gates）保留存在", existsSync(join(am, "backup", "plugin-glm-abc123", "f1.txt")) && existsSync(join(oc, "plugins-backup", "extra.txt")) && existsSync(join(tmpNewDir, "a.txt")) && existsSync(join(tmpCleanup, "state.json")) && existsSync(join(aliveDir, ".lock")) && existsSync(join(am, "backups", "clean", "keep.tgz")));
  let cleanMeta = null, cleanList = [];
  try {
    const exDir = join(base, "clean-extract");
    mkdirSync(exDir, { recursive: true });
    cleanList = String(runTar(["-tzf", cleanFile]) || "").split(/\r?\n/).filter(Boolean);
    runTar(["-xzf", cleanFile, "-C", exDir]);
    cleanMeta = JSON.parse(readFileSync(join(exDir, "manifest.json"), "utf8"));
  } catch (e) { console.log("clean extract err", String(e.message || e)); }
  const cleanSha = existsSync(cleanFile) ? sha(readFileSync(cleanFile)) : "";
  check("先建 clean 备份：backups/clean/2026-12-26.tgz 存在非空，manifest version=1.6.0/kind=clean/name=agent-memory-clean-backup，含 memory.shard（含 tombstones.jsonl）/opts.json/manifest.json；回执 sha256/verified/hasTombstones 一致", existsSync(cleanFile) && statSync(cleanFile).size > 0 && receipt.cleanBackup.path === cleanFile && receipt.cleanBackup.existing === false && receipt.cleanBackup.sha256 === cleanSha && receipt.cleanBackup.version === "1.6.0" && receipt.cleanBackup.verified === true && receipt.cleanBackup.hasTombstones === true && receipt.planSha256 === planSha && receipt.deleteMode === "rename-then-rm-dirs" && receipt.externalRefCheck.hits === 0 && !!cleanMeta && cleanMeta.version === "1.6.0" && cleanMeta.kind === "clean" && cleanMeta.name === "agent-memory-clean-backup" && cleanMeta.included.includes("memory.shard") && cleanList.includes("memory.shard/shard.jsonl") && cleanList.includes("memory.shard/tombstones.jsonl") && cleanList.includes("manifest.json"), JSON.stringify({ sha: cleanSha.slice(0, 12), meta: cleanMeta && { v: cleanMeta.version, k: cleanMeta.kind, inc: cleanMeta.included }, cb: { v: receipt.cleanBackup.verified, t: receipt.cleanBackup.hasTombstones } }));
  check("回执白名单/健康/豁免保留字段：whitelistOk:true、exemptPreserved 全部 exists、whitelistMissingRequired=[]", receipt.whitelistOk === true && receipt.whitelistMissingRequired.length === 0 && receipt.exemptPreserved.length === 1 && receipt.exemptPreserved[0].exists === true);

  // ===== 7) 幂等二次 execute =====
  const ex2 = runCleanup({ mode: "execute", confirm: true, planFile: planOut, planSha256: planSha, root, home, tempDir, now, receipt: join(base, "receipt2.json") });
  const r2 = JSON.parse(readFileSync(join(base, "receipt2.json"), "utf8"));
  check("幂等二次 execute：清单项全部 skippedMissing、deleted=0、clean 备份复用 existing:true、仍 healthy", ex2.ok === true && ex2.deleted === 0 && ex2.skippedMissing === plan.items.length && r2.deleted === 0 && r2.skippedMissing === plan.items.length && r2.cleanBackup.existing === true && r2.cleanBackup.sha256 === cleanSha && r2.healthy === true, JSON.stringify({ ok: ex2.ok, skipped: ex2.skippedMissing, cb: r2.cleanBackup && { e: r2.cleanBackup.existing } }));

  // ===== 8) ensureCleanBackup 边界（P2-2：必须 memory.shard；仅 opts.json 不足以创建） =====
  const emptyHome = join(base, "empty-home");
  mkdirSync(emptyHome, { recursive: true });
  const empty = ensureCleanBackup({ home: emptyHome, now });
  const optsOnlyHome = join(base, "opt-only-home");
  mkdirSync(join(optsOnlyHome, ".agent-memory"), { recursive: true });
  writeFileSync(join(optsOnlyHome, ".agent-memory", "opts.json"), "{}\n", "utf8");
  const optsOnly = ensureCleanBackup({ home: optsOnlyHome, now });
  check("ensureCleanBackup（P2-2）：缺 memory.shard → clean-backup-no-shard（即使有 opts.json 也拒绝创建不含记忆库的备份）", empty.ok === false && empty.code === "clean-backup-no-shard" && optsOnly.ok === false && optsOnly.code === "clean-backup-no-shard");
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
if (fail) { console.log("FAILURES=" + fail); process.exit(1); }
console.log("BACKUP CLEANUP OK");
