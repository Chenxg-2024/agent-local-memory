import { createRegistry, resolveProject, mergeProjects, rebindProject, listOrphans, resolveOrphan, mapLegacyRecords, snapshotRegistry, restoreRegistry, normPath, projectIdFor, fingerprintOf, contentFingerprint } from "../engine/v7/project-identity.mjs";

let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };

const reg0 = createRegistry([
  { name: "美妆分析", path: "<local-path>", aliases: ["<local-path>"], fingerprint: "fp_beauty" },
  { name: "研发工具", path: "<local-path>", fingerprint: "fp_dev" },
  { name: "克隆A", path: "<local-path>", aliases: [], fingerprint: "fp_same" },
  { name: "克隆B", path: "<local-path>", aliases: [], fingerprint: "fp_same" },
]);
const beauty = resolveProject("<local-path>", reg0).project;
check("exact path resolves stable project", beauty && beauty.id === projectIdFor("<local-path>"));
check("alias resolves same project", resolveProject("<local-path>", reg0).project.id === beauty.id);
check("subdir resolves project root", resolveProject("<local-path>", reg0).method === "subdir" && resolveProject("<local-path>", reg0).project.id === beauty.id);
check("unregistered path not found", resolveProject("<local-path>", reg0).ok === false);
const m = mergeProjects(reg0, "<local-path>", "<local-path>");
check("same-path merge unions aliases and marks merged", m.ok && m.project.aliases.includes(normPath("<local-path>")) && m.registry.projects[m.merged].status === "merged" && resolveProject("<local-path>", m.registry).project.id === beauty.id);
const snap = snapshotRegistry(m.registry);
const r1 = rebindProject(m.registry, "<local-path>", "<local-path>", { fingerprint: "fp_beauty" });
check("rename rebind keeps project id + adds alias", r1.ok && r1.status === "rebound" && r1.project.id === beauty.id && r1.project.aliases.includes(normPath("<local-path>")) && r1.project.path === normPath("<local-path>"));
const rMulti = rebindProject(reg0, "<local-path>", "<local-path>", { fingerprint: "fp_same" });
check("fingerprint multiple -> orphan queue (no auto bind)", rMulti.ok === false && rMulti.status === "orphan" && rMulti.reason === "fingerprint-multiple" && rMulti.registry.orphanQueue.length === 1);
const rUnsim = rebindProject(reg0, "<local-path>", "<local-path>", { fingerprint: "fp_dev", basenameSame: false });
check("fingerprint unique but unsimilar path -> orphan", rUnsim.ok === false && rUnsim.reason === "path-unsimilar");
const idx = reg0.orphanQueue.length;
const regWithOrphan = rebindProject(reg0, "<local-path>", "<local-path>", { fingerprint: "fp_same" }).registry;
const resolved = resolveOrphan(regWithOrphan, 0, "new");
check("orphan can be resolved to new project", resolved.ok && resolved.project && resolved.project.path === normPath("<local-path>"));
const restored = restoreRegistry(snap);
check("snapshot/restore roundtrip", JSON.stringify(restored) === JSON.stringify(m.registry));
const legacy = mapLegacyRecords([{ id: "r1", projectPath: "<local-path>" }, { id: "r2", projectName: "未知项目" }, { id: "r3", projectName: "研发工具" }], m.registry);
check("legacy mapping maps path/name and queues unmapped conflict", legacy.out.length === 2 && legacy.out.some((x) => x.id === "r1" && x.mappedBy === "exact-or-alias") && legacy.out.some((x) => x.id === "r3" && x.mappedBy === "name") && legacy.conflicts.some((c) => c.recordId === "r2"));
check("normPath normalizes windows slashes/drive case", normPath("D:\\Work\\X\\") === "<local-path>" && normPath("D:\\Work\\Beauty\\") === normPath("<local-path>"));
const regDup = createRegistry([{ name: "SameA", path: "<local-path>" }, { name: "SameB", path: "<local-path>" }]);
check("duplicate same-path registration collapses to one active project", Object.values(regDup.projects).filter((p) => p.status === "active").length === 1 && resolveProject("<local-path>", regDup).ok);
const mAgain = mergeProjects(m.registry, "<local-path>", "<local-path>");
check("merge is idempotent after alias union", mAgain.ok && mAgain.unchanged === true);
const legacyManual = mapLegacyRecords([{ id: "manual1", projectPath: "<local-path>", provenance: "manual", text: "人工保存记录必须原样保留" }], m.registry);
check("legacy migration preserves manual record fields", legacyManual.out.length === 1 && legacyManual.out[0].provenance === "manual" && legacyManual.out[0].text === "人工保存记录必须原样保留" && legacyManual.out[0].projectID === beauty.id);
const regFp = createRegistry([{ name: "内容指纹项目", path: "<local-path>", gitRemote: "https://git.example.com/team/Repo.git", packageName: "repo-app" }, { name: "另一项目", path: "<local-path>", gitRemote: "https://git.example.com/team/other.git" }]);
const fpProj = resolveProject("<local-path>", regFp).project;
check("P1-3 content fingerprint decoupled from path", fpProj.fingerprint.startsWith("fp_") && fpProj.fingerprint === contentFingerprint({ gitRemote: "https://git.example.com/team/REPO.git", packageName: "repo-app" }));
check("P1-3 displayPath keeps original spelling", fpProj.displayPath === "<local-path>" && fpProj.path === "<local-path>");
const rebindFp = rebindProject(regFp, "<local-path>", "<local-path>", { fingerprint: fpProj.fingerprint });
check("P1-3 rename rebind works with content fingerprint", rebindFp.ok && rebindFp.status === "rebound" && rebindFp.project.id === fpProj.id && rebindFp.project.path === normPath("<local-path>"));
const legacyById = mapLegacyRecords([{ id: "id1", projectID: beauty.id, text: "按稳定项目ID映射的记录" }], m.registry);
check("P2 fix: legacy mapping resolves stable projectID directly", legacyById.out.length === 1 && legacyById.out[0].mappedBy === "id" && legacyById.out[0].projectID === beauty.id);
const orphanExisting = rebindProject(reg0, "<local-path>", "<local-path>", { fingerprint: "fp_x" }).registry;
const newExisting = resolveOrphan(orphanExisting, 0, "new");
check("P2 fix: resolveOrphan new rejects existing project id (no overwrite)", newExisting.ok === false && newExisting.error === "project-id-exists");
const orphanBind = rebindProject(reg0, "<local-path>", "<local-path>", { fingerprint: "fp_x" }).registry;
const oldPathBefore = orphanBind.projects[beauty.id].path;
const bound = resolveOrphan(orphanBind, 0, "bind", beauty.id);
check("P2 fix: resolveOrphan bind keeps canonical path, adds alias", bound.ok && bound.registry.projects[beauty.id].path === oldPathBefore && bound.registry.projects[beauty.id].aliases.includes(normPath("<local-path>")));
console.log(fail === 0 ? "V7 IDENTITY OK" : "V7 IDENTITY FAIL " + fail);
process.exitCode = fail ? 1 : 0;
