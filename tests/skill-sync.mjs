// 1.5.6 C2：Skill 审批/同步/退役回归（冲突、用户改动、哈希、P0 准入、reject、rebuild、隔离）。
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, cpSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerBuiltins,
  listSkills,
  getSkill,
  addSkill,
  approveSkill,
  rejectSkill,
  updateSkill,
  retireSkill,
  markUsed,
  rebuildRegistry,
  skillPaths,
} from "../engine/skill-registry.mjs";
import { injectManaged, syncSkill, unsyncSkill, syncBuiltinSkills } from "../engine/skill-sync.mjs";

const root = mkdtempSync(join(tmpdir(), "am-skillsync-"));
const data = join(root, "data");
const builtinRoot = join(root, "builtin");
cpSync(fileURLToPath(new URL("../skills", import.meta.url)), builtinRoot, { recursive: true });
const helper = join(builtinRoot, "project-governance", "scripts", "helper.mjs");
mkdirSync(join(builtinRoot, "project-governance", "scripts"), { recursive: true });
writeFileSync(helper, "export const ok = true;\n", "utf8");
registerBuiltins(data, builtinRoot);

const hostA = join(root, "hostA", "skills");
const hostB = join(root, "hostB", "skills");
mkdirSync(hostA, { recursive: true });
mkdirSync(hostB, { recursive: true });
const targets = [
  { host: "a", root: hostA },
  { host: "b", root: hostB },
];
const fileA = join(hostA, "project-governance", "SKILL.md");
const fileB = join(hostB, "project-governance", "SKILL.md");

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const throws = (fn, match) => {
  try {
    fn();
    return false;
  } catch (err) {
    return !match || String((err && err.message) || err).includes(match);
  }
};
const short = (r) => JSON.stringify({ removed: r.removed, skipped: r.skipped, missing: r.missing });

try {
  const injected = injectManaged("---\nname: x\ndescription: d\n---\n# Body\n", { id: "x", version: 2, source: "user" });
  check(
    "inject 保留原字段",
    injected.includes("name: x") && injected.includes("alm-managed: true") && injected.includes("alm-version: 2") && injected.endsWith("# Body\n"),
    "",
  );
  const twice = injectManaged(injected, { id: "x", version: 2, source: "user" });
  check("注入幂等", (twice.match(/alm-managed:/g) || []).length === 1 && (twice.match(/alm-id:/g) || []).length === 1, "");

  const r1 = syncSkill(data, "project-governance", { targets, builtinRoot });
  check("builtin 同步 2 宿主", r1.ok === true && r1.results.filter((x) => x.ok).length === 2, JSON.stringify(r1.results));
  check("同步文件存在", existsSync(fileA) && existsSync(fileB), "");
  const synced = readFileSync(fileA, "utf8");
  check(
    "标记 alm-managed/id/version",
    /alm-managed:\s*true/.test(synced) && synced.includes("alm-id: project-governance") && /alm-version:\s*1/.test(synced),
    "",
  );
  check("scripts 一并同步", existsSync(join(hostA, "project-governance", "scripts", "helper.mjs")), "");
  const marker = JSON.parse(readFileSync(join(hostA, "project-governance", ".alm-managed.json"), "utf8"));
  check(
    "目录标记 files/hashes",
    marker.managed === true && marker.files.includes("scripts/helper.mjs") && /^[a-f0-9]{64}$/.test(marker.hashes["SKILL.md"]),
    JSON.stringify(marker.files),
  );
  check("sync 记录写入 registry", Object.keys(getSkill(data, "project-governance").sync).length === 2, "");

  const again = syncSkill(data, "project-governance", { targets, builtinRoot });
  check("重复同步幂等", again.ok === true && (readFileSync(fileA, "utf8").match(/alm-managed:/g) || []).length === 1, "");

  const own = addSkill(data, {
    name: "conflict-skill",
    level: "p1",
    scope: "global",
    description: "conflict",
    triggers: ["conflict"],
    body: "# registry\n",
  });
  approveSkill(data, own.id);
  mkdirSync(join(hostA, "conflict-skill"), { recursive: true });
  writeFileSync(join(hostA, "conflict-skill", "SKILL.md"), "# user owned\n", "utf8");
  const r2 = syncSkill(data, "conflict-skill", { targets });
  check(
    "冲突跳过不覆盖",
    r2.results.find((x) => x.host === "a").skipped === "conflict" &&
      r2.results.find((x) => x.host === "b").ok === true &&
      readFileSync(join(hostA, "conflict-skill", "SKILL.md"), "utf8") === "# user owned\n",
    JSON.stringify(r2.results),
  );

  addSkill(data, {
    name: "force-skill",
    level: "p1",
    scope: "global",
    description: "force adopt",
    triggers: ["force"],
    body: "# force\n",
  });
  approveSkill(data, "force-skill");
  mkdirSync(join(hostA, "force-skill"), { recursive: true });
  writeFileSync(join(hostA, "force-skill", "SKILL.md"), "# legacy copy\n", "utf8");
  const rf0 = syncSkill(data, "force-skill", { targets: [{ host: "a", root: hostA }] });
  check("无标记默认跳过", rf0.results[0] && rf0.results[0].skipped === "conflict", JSON.stringify(rf0.results[0] || {}));
  const rf1 = syncSkill(data, "force-skill", { targets: [{ host: "a", root: hostA }], force: true });
  const fr = rf1.results[0] || {};
  check(
    "force 接管并备份",
    fr.ok === true && !!fr.adopted && existsSync(fr.adopted) && readFileSync(join(hostA, "force-skill", "SKILL.md"), "utf8").includes("alm-managed"),
    JSON.stringify(fr).slice(0, 220),
  );

  addSkill(data, {
    name: "cand-skill",
    level: "p1",
    scope: "global",
    description: "cand",
    triggers: ["cand"],
    body: "# cand\n",
  });
  const r3 = syncSkill(data, "cand-skill", { targets });
  check("候选不可同步", r3.ok === false && /未批准/.test(r3.error), String(r3.error));

  const u1 = unsyncSkill(data, "conflict-skill", { targets });
  check(
    "unsync 删标记留用户文件",
    u1.removed.length === 1 &&
      u1.skipped.length === 1 &&
      !existsSync(join(hostB, "conflict-skill")) &&
      existsSync(join(hostA, "conflict-skill", "SKILL.md")),
    short(u1),
  );

  writeFileSync(fileA, readFileSync(fileA, "utf8") + "\nUSER EDIT\n", "utf8");
  const resync = syncSkill(data, "project-governance", { targets: [{ host: "a", root: hostA }] });
  check(
    "用户改动后重同步不覆盖",
    resync.results[0].skipped === "modified" && readFileSync(fileA, "utf8").includes("USER EDIT"),
    JSON.stringify(resync.results),
  );
  const u2 = unsyncSkill(data, "project-governance", { hosts: ["a"], targets: [{ host: "a", root: hostA }] });
  check("用户改动 unsync 保留", u2.skipped.length === 1 && existsSync(fileA), short(u2));
  check("按 host 限定 unsync", existsSync(fileB), "");

  const u3 = unsyncSkill(data, "project-governance", { hosts: ["b"] });
  check("unsync 清理标记目录", u3.removed.length === 1 && !existsSync(join(hostB, "project-governance")), short(u3));

  syncSkill(data, "conflict-skill", { targets: [{ host: "b", root: hostB }] });
  const dirB = join(hostB, "conflict-skill");
  const fileB2 = join(dirB, "SKILL.md");
  rmSync(join(dirB, ".alm-managed.json"), { force: true });
  const noMarker = unsyncSkill(data, "conflict-skill", { targets: [{ host: "b", root: hostB }] });
  check("无 marker 不删（只报告）", noMarker.skipped.includes(fileB2) && existsSync(fileB2), short(noMarker));

  syncSkill(data, "conflict-skill", { targets: [{ host: "b", root: hostB }] });
  rmSync(join(dirB, ".alm-managed.json"), { force: true });
  writeFileSync(fileB2, readFileSync(fileB2, "utf8") + "\nORPHAN EDIT\n", "utf8");
  const orphanSync = syncSkill(data, "conflict-skill", { targets: [{ host: "b", root: hostB }] });
  check(
    "orphan 用户改动重同步不覆盖",
    orphanSync.results[0].skipped === "modified" && readFileSync(fileB2, "utf8").includes("ORPHAN EDIT"),
    JSON.stringify(orphanSync.results),
  );

  rmSync(dirB, { recursive: true, force: true });
  syncSkill(data, "conflict-skill", { targets: [{ host: "b", root: hostB }] });
  const forged = JSON.parse(readFileSync(join(dirB, ".alm-managed.json"), "utf8"));
  forged.files = ["."];
  forged.hashes["."] = "x";
  writeFileSync(join(dirB, ".alm-managed.json"), JSON.stringify(forged) + "\n", "utf8");
  const forgedRun = unsyncSkill(data, "conflict-skill", { targets: [{ host: "b", root: hostB }] });
  check("伪造 files 不递归删", forgedRun.skipped.includes(fileB2) && existsSync(dirB) && existsSync(fileB2), short(forgedRun));

  const hashless = addSkill(data, {
    name: "hashless-skill",
    level: "p1",
    scope: "global",
    description: "hashless",
    triggers: ["hashless"],
    body: "# hashless\n",
  });
  approveSkill(data, hashless.id);
  syncSkill(data, "hashless-skill", { targets: [{ host: "a", root: hostA }] });
  const hashlessDir = join(hostA, "hashless-skill");
  const hashlessMarker = JSON.parse(readFileSync(join(hashlessDir, ".alm-managed.json"), "utf8"));
  delete hashlessMarker.hashes["SKILL.md"];
  writeFileSync(join(hashlessDir, ".alm-managed.json"), JSON.stringify(hashlessMarker) + "\n", "utf8");
  const hashlessRun = syncSkill(data, "hashless-skill", { targets: [{ host: "a", root: hostA }] });
  check("缺 SKILL.md hash 不可验证", hashlessRun.results[0].skipped === "unverifiable", JSON.stringify(hashlessRun.results));

  rmSync(hashlessDir, { recursive: true, force: true });
  syncSkill(data, "hashless-skill", { targets: [{ host: "a", root: hostA }] });
  rmSync(join(hashlessDir, "SKILL.md"), { force: true });
  const revive = syncSkill(data, "hashless-skill", { targets: [{ host: "a", root: hostA }] });
  check("SKILL.md 缺失不复活", revive.results[0].skipped === "modified", JSON.stringify(revive.results));

  const beforeMissing = Object.keys(getSkill(data, "hashless-skill").sync || {}).length;
  const missingRun = unsyncSkill(data, "hashless-skill", { targets: [{ host: "a", root: hostA }] });
  check(
    "目标缺失清同步记录",
    missingRun.missing.length === 1 && Object.keys(getSkill(data, "hashless-skill").sync || {}).length === beforeMissing - 1,
    short(missingRun),
  );

  const retireMe = addSkill(data, {
    name: "retire-me",
    level: "p1",
    scope: "global",
    description: "retire",
    triggers: ["retire"],
    body: "# retire\n",
  });
  approveSkill(data, retireMe.id);
  syncSkill(data, "retire-me", { targets: [{ host: "a", root: hostA }] });
  unsyncSkill(data, "retire-me", { hosts: ["a"], targets: [{ host: "a", root: hostA }] });
  const retired = retireSkill(data, "retire-me");
  check("退役状态 + 宿主移除", retired.status === "retired" && retired.bodyPath.startsWith("_archive/") && !existsSync(join(hostA, "retire-me")), retired.bodyPath);

  const projTarget = join(root, "proj", ".opencode", "skills");
  mkdirSync(projTarget, { recursive: true });
  const proj = addSkill(data, {
    name: "proj-skill",
    level: "p1",
    scope: "project",
    projectId: "p_demo",
    description: "proj",
    triggers: ["proj"],
    body: "# proj\n",
  });
  approveSkill(data, "proj-skill", { projectId: "p_demo" });
  const rp = syncSkill(data, "proj-skill", { targets: [{ host: "opencode", root: projTarget }], projectId: "p_demo" });
  const projSync = getSkill(data, "proj-skill", { projectId: "p_demo" });
  check(
    "项目级同步 + 记录键隔离",
    rp.ok === true && existsSync(join(projTarget, "proj-skill", "SKILL.md")) && Object.keys(projSync.sync).some((k) => k === "opencode#p_demo"),
    JSON.stringify(Object.keys(projSync.sync)),
  );
  check(
    "项目级读取隔离",
    getSkill(data, "proj-skill") === null && getSkill(data, "proj-skill", { projectId: "p_demo" }) !== null && proj.projectId === "p_demo",
    "",
  );
  const up = unsyncSkill(data, "proj-skill", { targets: [{ host: "opencode", root: projTarget }], projectId: "p_demo" });
  check("项目级 unsync", up.removed.length === 1 && !existsSync(join(projTarget, "proj-skill")), short(up));

  const p0base = {
    name: "p0-candidate",
    level: "p0",
    scope: "global",
    description: "p0",
    triggers: ["a", "b", "c"],
    body: "# p0\nrule\n",
  };
  addSkill(data, p0base);
  check("P0 缺证据拒绝", throws(() => approveSkill(data, "p0-candidate", { level: "p0" }), "证据"), "");

  addSkill(data, { ...p0base, name: "p0-trig", triggers: ["only-one"] });
  check("P0 触发词不足拒绝", throws(() => approveSkill(data, "p0-trig", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] }), "触发词"), "");

  addSkill(data, {
    ...p0base,
    name: "p0-long",
    body: "# p0\n" + Array.from({ length: 205 }, (_, i) => "line " + i).join("\n"),
  });
  check(
    "P0 超 200 行拒绝",
    throws(() => approveSkill(data, "p0-long", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] }), "200 行"),
    "",
  );

  addSkill(data, { ...p0base, name: "p0-path", body: "# p0\n项目在 C:\\work\\demo\n" });
  check(
    "P0 盘符路径拒绝",
    throws(() => approveSkill(data, "p0-path", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] }), "项目路径"),
    "",
  );

  addSkill(data, { ...p0base, name: "p0-unix", body: "# p0\n部署在 /work/demo\n" });
  check(
    "P0 Unix 路径拒绝",
    throws(() => approveSkill(data, "p0-unix", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] }), "项目路径"),
    "",
  );

  addSkill(data, { ...p0base, name: "p0-home", body: "# p0\n目录 ~/proj\n" });
  check(
    "P0 home 路径拒绝",
    throws(() => approveSkill(data, "p0-home", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] }), "项目路径"),
    "",
  );

  addSkill(data, { ...p0base, name: "p0-short-ev" });
  check(
    "P0 空壳证据拒绝",
    throws(() => approveSkill(data, "p0-short-ev", { level: "p0", evidence: ["x", "y", "z"] }), "有效验证证据"),
    "",
  );

  const good = addSkill(data, { ...p0base, name: "p0-good" });
  const goodApproved = approveSkill(data, "p0-good", { level: "p0", evidence: ["proj-a", "proj-b", "proj-c"] });
  check(
    "P0 满足准入通过",
    goodApproved.status === "active" && goodApproved.level === 0 && goodApproved.evidence.length === 3 && good.status === "candidate",
    "",
  );

  check(
    "P0 更新正文重过准入",
    throws(() => updateSkill(data, "p0-good", { body: "# p0\nD:\\work\\demo\n" }), "项目路径"),
    "",
  );
  check(
    "P0 更新触发词重过准入",
    throws(() => updateSkill(data, "p0-good", { triggers: ["only"] }), "触发词"),
    "",
  );
  check("P0 更新失败不改原文", getSkill(data, "p0-good").text.includes("rule") && getSkill(data, "p0-good").triggers.length === 3, "");

  const rej = addSkill(data, { ...p0base, name: "reject-me", level: "p1", triggers: ["rej"] });
  const rejected = rejectSkill(data, "reject-me");
  check("reject 状态", rejected.status === "rejected" && rej.status === "candidate", "");
  check("reject 默认不可见", !listSkills(data).some((s) => s.name === "reject-me"), "");
  check("reject 可审计查看", listSkills(data, { includeRejected: true }).some((s) => s.name === "reject-me"), "");
  check("rejected 不可批准", throws(() => approveSkill(data, "reject-me"), "已拒绝"), "");
  check("rejected 不计数", markUsed(data, "reject-me") === null, "");

  const fake = addSkill(data, {
    name: "fake-p0",
    level: "p1",
    scope: "global",
    description: "fake",
    triggers: ["f1", "f2", "f3"],
    body: "# fake\n",
  });
  approveSkill(data, fake.id);
  const fakeMetaFile = join(skillPaths(data).root, "global", "fake-p0", ".skill-meta.json");
  const fakeMeta = JSON.parse(readFileSync(fakeMetaFile, "utf8"));
  fakeMeta.level = 0;
  fakeMeta.status = "active";
  fakeMeta.source = "builtin";
  fakeMeta.evidence = [];
  writeFileSync(fakeMetaFile, JSON.stringify(fakeMeta) + "\n", "utf8");

  rebuildRegistry(data, { force: true });
  const fakeAfter = getSkill(data, "fake-p0", { includeRetired: true });
  check(
    "rebuild 不复活未准入 P0（伪造 source）",
    !!fakeAfter && fakeAfter.status === "candidate" && fakeAfter.level === 1 && fakeAfter.source === "user" && fakeAfter.approvedBy === "",
    JSON.stringify(fakeAfter ? { status: fakeAfter.status, level: fakeAfter.level, source: fakeAfter.source } : null),
  );

  const retiredAfter = getSkill(data, "retire-me", { includeRetired: true });
  check(
    "rebuild 恢复退役条目与正文",
    !!retiredAfter && retiredAfter.status === "retired" && retiredAfter.text.includes("# retire"),
    JSON.stringify(retiredAfter ? { status: retiredAfter.status, bodyPath: retiredAfter.bodyPath } : null),
  );

  const goodAfter = getSkill(data, "p0-good");
  check("rebuild 已批准 P0 保持", !!goodAfter && goodAfter.status === "active" && goodAfter.level === 0, "");

  // 1.5.9：builtin 同步（哈希变化才覆盖 / 用户改过保留 / 无标记同名不覆盖）
  {
    const hostC = join(root, "hostC", "skills");
    const hostD = join(root, "hostD", "skills");
    const targets = [{ host: "C", root: hostC }, { host: "D", root: hostD }];
    const first = syncBuiltinSkills(data, { targets, builtinRoot });
    check("builtin 首次同步", first.ok && first.synced >= 1, JSON.stringify({ synced: first.synced, skipped: first.skipped, failed: first.failed }));
    const pg = join(hostC, "project-governance", "SKILL.md");
    const beforeEdit = readFileSync(pg, "utf8");
    writeFileSync(pg, beforeEdit + "\n<!-- user edit -->\n", "utf8");
    const second = syncBuiltinSkills(data, { targets, builtinRoot });
    check("用户改过的受管副本保留", readFileSync(pg, "utf8").includes("user edit"), JSON.stringify({ synced: second.synced, userModified: second.userModified }));
    const owned = join(hostD, "project-governance", "SKILL.md");
    mkdirSync(join(hostD, "project-governance"), { recursive: true });
    writeFileSync(owned, "# user owned\n", "utf8");
    const third = syncBuiltinSkills(data, { targets: [{ host: "D", root: hostD }], builtinRoot });
    check("无标记同名不覆盖", readFileSync(owned, "utf8") === "# user owned\n", JSON.stringify({ skipped: third.skipped, userModified: third.userModified }));
  }

  const stats = listSkills(data, { includeRetired: true }).length;
  check("退役默认隐藏/可审计", !listSkills(data).some((s) => s.name === "retire-me") && stats > 0, String(stats));
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}

console.log("\n通过 " + pass + "/" + (pass + fail));
if (fail) process.exit(1);
else console.log("SKILL SYNC OK(" + pass + ")");
