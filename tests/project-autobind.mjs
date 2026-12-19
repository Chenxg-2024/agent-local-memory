// 1.5.12 P0 第一批：统一项目身份 / 显式绑定 / 读不写登记 / 不继承未绑定祖先 / 旧桶 lookup / 快照回滚。
// 运行：node tests/project-autobind.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import {
  ROOT_MARKERS,
  detectProjectRoot,
  isBroadDirectory,
  pidOfDirRaw,
  resolveProjectIdentity,
  writeBoundRoots,
  readBoundRoots,
} from "../engine/project-identity.mjs";
import { bindProject, unbindProject, exportProjects, importProjects, lookupProject } from "../engine/project-bind.mjs";
import { __olmTestHooks as pluginHooks } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  :: " + detail : ""));
  if (ok) pass++;
  else fail++;
};
const cli = fileURLToPath(new URL("../engine/cli.mjs", import.meta.url));
function runCli(args, dataDir) {
  const r = spawnSync(process.execPath, [cli, ...args, "--data-dir", dataDir, "--json"], {
    encoding: "utf8",
    timeout: 30000,
  });
  let j = null;
  try {
    j = JSON.parse(String(r.stdout || "").trim());
  } catch {}
  return { code: r.status, out: j, raw: String(r.stdout || ""), err: String(r.stderr || "") };
}
const mk = (prefix) => mkdtempSync(join(tmpdir(), prefix));

try {
  // ── 1) 根标记与 marker 选择 ──
  check("ROOT_MARKERS 含 .alm-project.json", ROOT_MARKERS.includes(".alm-project.json"));
  check("ROOT_MARKERS 不含 00_项目唯一入口.md", !ROOT_MARKERS.includes("00_项目唯一入口.md"), ROOT_MARKERS.join(","));
  const rootA = mk("am-pa-root-");
  writeFileSync(join(rootA, ".alm-project.json"), JSON.stringify({ name: "fixture-root" }), "utf8");
  const childM = join(rootA, "child");
  mkdirSync(join(childM, "deep"), { recursive: true });
  writeFileSync(join(childM, "package.json"), "{}", "utf8");
  const sib = join(rootA, "sibling");
  mkdirSync(sib, { recursive: true });
  check("子目录 marker 优先（更近者）", detectProjectRoot(join(childM, "deep")) === childM, detectProjectRoot(join(childM, "deep")));
  check("同根另一分支归根 marker", detectProjectRoot(sib) === rootA, detectProjectRoot(sib));

  const plain = mk("am-pa-plain-");
  mkdirSync(join(plain, "sub"), { recursive: true });
  writeFileSync(join(plain, "00_项目唯一入口.md"), "# 入口", "utf8");
  check("仅 00_项目唯一入口.md 不算根标记", detectProjectRoot(join(plain, "sub")) === join(plain, "sub"), detectProjectRoot(join(plain, "sub")));

  const nineRoot = mk("am-pa-nine-");
  writeFileSync(join(nineRoot, ".alm-project.json"), JSON.stringify({ name: "999数据分析" }), "utf8");
  const legacy = join(nineRoot, "历史弃用", "脚手架_v1_20260914");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "00_项目唯一入口.md"), "# 旧脚手架入口", "utf8");
  check("999 fixture：旧脚手架内的 00_项目唯一入口.md 不误判", detectProjectRoot(legacy) === nineRoot, detectProjectRoot(legacy));
  check("999 fixture：子目录归 .alm-project.json 根", detectProjectRoot(join(nineRoot, "项目进度")) === nineRoot);
  const nineCopy = mk("am-pa-nine-copy-");
  writeFileSync(join(nineCopy, ".alm-project.json"), JSON.stringify({ name: "999数据分析" }), "utf8");
  check("marker 只写名字不写 id：复制目录后按新路径算 pid", pidOfDirRaw(nineRoot) !== pidOfDirRaw(nineCopy), pidOfDirRaw(nineRoot) + " vs " + pidOfDirRaw(nineCopy));

  // ── 2) 绑定根解析（最深绑定 / 更深 marker 优先 / 显式绑定覆盖浅 marker / 宽泛目录） ──
  const dataDir1 = mk("am-pa-data1-");
  const rootB = mk("am-pa-rootB-");
  const subB = join(rootB, "sub", "deep");
  mkdirSync(subB, { recursive: true });
  writeBoundRoots(dataDir1, [{ path: rootB, pid: "boundpid00000001", name: "B" }]);
  const rB = resolveProjectIdentity(subB, { dataDir: dataDir1 });
  check("bound 根子目录归绑定 pid", rB.pid === "boundpid00000001" && rB.root === rootB && rB.source === "bound", JSON.stringify(rB));
  const childBound = join(rootB, "sub", "nested");
  mkdirSync(join(childBound, "x"), { recursive: true });
  writeFileSync(join(childBound, ".alm-project.json"), JSON.stringify({ name: "nested" }), "utf8");
  const rNested = resolveProjectIdentity(join(childBound, "x"), { dataDir: dataDir1 });
  check("更深的根标记优先于上层绑定", rNested.pid === pidOfDirRaw(childBound) && rNested.source === "marker", JSON.stringify(rNested));

  const markerRoot = mk("am-pa-markerroot-");
  writeFileSync(join(markerRoot, "package.json"), "{}", "utf8");
  const deepBound = join(markerRoot, "subproj");
  mkdirSync(join(deepBound, "a"), { recursive: true });
  writeBoundRoots(dataDir1 + "-2", [{ path: deepBound, pid: "deepbound00000002", name: "deep" }]);
  const rDeep = resolveProjectIdentity(join(deepBound, "a"), { dataDir: dataDir1 + "-2" });
  check("显式深层绑定优先于浅层根标记", rDeep.pid === "deepbound00000002" && rDeep.source === "bound", JSON.stringify(rDeep));
  const parentBound = mk("am-pa-parentbound-");
  const childBound2 = join(parentBound, "childbound");
  mkdirSync(join(childBound2, "gc"), { recursive: true });
  writeBoundRoots(dataDir1 + "-3", [
    { path: parentBound, pid: "parentbound000003", name: "P" },
    { path: childBound2, pid: "childbound0000004", name: "C" },
  ]);
  check("多绑定取最深", resolveProjectIdentity(join(childBound2, "gc"), { dataDir: dataDir1 + "-3" }).pid === "childbound0000004");

  check("宽泛目录：盘符根", isBroadDirectory("C:\\"));
  check("宽泛目录：home", isBroadDirectory(tmpdir().replace(/\\AppData\\Local\\Temp$/i, "")), tmpdir());
  check("宽泛目录：Temp", isBroadDirectory(tmpdir()));
  const dataDirBroad = mk("am-pa-broad-");
  const memBroad = openMemory({ projectDir: mk("am-pa-broadp-"), dataDir: dataDirBroad });
  const bindHome = await bindProject(memBroad, { path: tmpdir(), dataDir: dataDirBroad });
  check("bind 拒绝宽泛目录", bindHome.ok === false && bindHome.code === "BIND_BROAD", JSON.stringify({ code: bindHome.code }));
  const missingPath = join(mk("am-pa-missing-"), "old-bucket-path");
  const bindMissingNoFlag = await bindProject(memBroad, { path: missingPath, pid: "legacyold0000001", dataDir: dataDirBroad, force: true });
  check("bind 不存在路径默认拒绝", bindMissingNoFlag.ok === false && bindMissingNoFlag.code === "BIND_PATH_INVALID", JSON.stringify({ code: bindMissingNoFlag.code }));
  const bindMissing = await bindProject(memBroad, { path: missingPath, pid: "legacyold0000001", dataDir: dataDirBroad, force: true, allowMissing: true });
  const missingResolved = resolveProjectIdentity(join(missingPath, "sub"), { dataDir: dataDirBroad });
  check("旧异常桶路径已不存在：--pid + --allow-missing 可恢复绑定", bindMissing.ok === true && bindMissing.warnings.some((w) => w.code === "BIND_PATH_MISSING") && missingResolved.pid === "legacyold0000001" && missingResolved.source === "bound", JSON.stringify({ ok: bindMissing.ok, code: bindMissing.code, pid: missingResolved.pid, src: missingResolved.source }));

  // ── 3) 读取不登记；写入才登记 ──
  const dataDir2 = mk("am-pa-data2-");
  const projX = mk("am-pa-projX-");
  const subX = join(projX, "a", "b");
  mkdirSync(subX, { recursive: true });
  const memRead = openMemory({ projectDir: subX, dataDir: dataDir2 });
  check("无 marker/绑定：pid=hash(cwd)", memRead.pid === pidOfDirRaw(subX) && memRead.identitySource === "cwd", memRead.pid + "/" + memRead.identitySource);
  const rStats = runCli(["stats", "--project", subX], dataDir2);
  check("CLI stats 可读且标 cwd/未登记/0 条", rStats.out && rStats.out.projectId === pidOfDirRaw(subX) && rStats.out.projectSource === "cwd" && rStats.out.projectRegistered === false && rStats.out.projectCount === 0, JSON.stringify({ id: rStats.out && rStats.out.projectId, src: rStats.out && rStats.out.projectSource, reg: rStats.out && rStats.out.projectRegistered, n: rStats.out && rStats.out.projectCount }));
  check("CLI stats 文本含 0 条提示", runCliText(["stats", "--project", subX], dataDir2).includes("未登记"));
  const rProjAfterRead = runCli(["projects"], dataDir2);
  check("读取不写 meta:projects（projects 空）", rProjAfterRead.out && rProjAfterRead.out.list.length === 0, String(rProjAfterRead.out && rProjAfterRead.out.list.length));
  await memRead.add({ text: "写入后登记测试：项目 X 事实", kind: "fact" });
  memRead.flush();
  const rStats2 = runCli(["stats", "--project", subX], dataDir2);
  check("写入后自动登记并计数", rStats2.out && rStats2.out.projectRegistered === true && rStats2.out.projectCount === 1, JSON.stringify({ reg: rStats2.out && rStats2.out.projectRegistered, n: rStats2.out && rStats2.out.projectCount }));

  // ── 4) 只有未绑定祖先已登记：不继承、不注入、只提示；写入登记为新项目 ──
  const dataDir3 = mk("am-pa-data3-");
  const parentP = mk("am-pa-parentP-");
  const childC = join(parentP, "child");
  const grandG = join(childC, "gc");
  mkdirSync(grandG, { recursive: true });
  const memP = openMemory({ projectDir: parentP, dataDir: dataDir3 });
  await memP.add({ text: "父项目事实：不向未绑定子目录注入", kind: "fact" });
  memP.flush();
  const parentPid = pidOfDirRaw(parentP);
  const memC = openMemory({ projectDir: childC, dataDir: dataDir3 });
  const stC = await memC.stats();
  check("未绑定子目录 pid=hash(child) 不继承父 pid", memC.pid === pidOfDirRaw(childC) && memC.pid !== parentPid && stC.projectSource === "cwd", memC.pid + "/" + stC.projectSource);
  check("未绑定子目录 0 条 + 上级提示", stC.projectCount === 0 && stC.ancestorProject && stC.ancestorProject.pid === parentPid && stC.ancestorProject.count === 1, JSON.stringify(stC.ancestorProject));
  const cliC = runCli(["stats", "--project", childC], dataDir3);
  check("CLI stats 同口径（不继承 + ancestorProject）", cliC.out && cliC.out.projectId === pidOfDirRaw(childC) && cliC.out.ancestorProject && cliC.out.ancestorProject.pid === parentPid, JSON.stringify(cliC.out && cliC.out.ancestorProject));
  check("CLI stats 文本含上级提示", runCliText(["stats", "--project", childC], dataDir3).includes("上级项目"));
  const addC = runCli(["add", "子项目独立事实：写入只进 child 自己的项目域", "--scope", "project", "--project", childC, "--kind", "fact", "--priority", "3", "--q1", "--q2", "--q3"], dataDir3);
  check("CLI 在未绑定子目录写入成功", addC.code === 0 && addC.out && addC.out.record && addC.out.record.projectID === pidOfDirRaw(childC), addC.err.slice(0, 120));
  const memP2 = openMemory({ projectDir: parentP, dataDir: dataDir3 });
  const stP2 = await memP2.stats();
  check("父项目未被污染（仍 1 条）", stP2.projectCount === 1, String(stP2.projectCount));
  const memG = openMemory({ projectDir: grandG, dataDir: dataDir3 });
  const stG = await memG.stats();
  check("孙目录不继承已登记但未绑定的 child", memG.pid === pidOfDirRaw(grandG) && stG.projectCount === 0 && stG.ancestorProject && stG.ancestorProject.pid === pidOfDirRaw(childC), JSON.stringify({ pid: memG.pid, anc: stG.ancestorProject }));

  // ── 5) 999-like：CLI bind → 四入口同 pid → 写读 → lookup → 导出/导入 → 解绑 ──
  const dataDir4 = mk("am-pa-data4-");
  const root999 = mk("am-pa-root999-");
  const sub999 = join(root999, "项目进度");
  mkdirSync(sub999, { recursive: true });
  const bind999 = runCli(["projects", "bind", "--path", root999], dataDir4);
  const pid999 = pidOfDirRaw(root999);
  check("CLI projects bind 成功", bind999.out && bind999.out.ok === true && bind999.out.pid === pid999, JSON.stringify(bind999.out && { ok: bind999.out.ok, pid: bind999.out.pid, code: bind999.out.code }));
  check("bound 文件落盘", readBoundRoots(dataDir4).some((b) => b.pid === pid999 && b.path === root999));
  const pjBound = runCli(["projects"], dataDir4);
  const item999 = pjBound.out && pjBound.out.list.find((x) => x.pid === pid999);
  check("projects 列表含 999-like 且 bound=true", !!(item999 && item999.bound === true), JSON.stringify(item999 || null));
  const sRoot = runCli(["stats", "--project", root999], dataDir4);
  const sSub = runCli(["stats", "--project", sub999], dataDir4);
  check("CLI stats：根与子目录同 pid/bound", sRoot.out.projectId === pid999 && sSub.out.projectId === pid999 && sSub.out.projectSource === "bound" && sSub.out.projectBound === true, JSON.stringify({ r: sRoot.out.projectId, s: sSub.out.projectId, src: sSub.out.projectSource }));
  check("读取子目录不写 meta（仍只 1 个登记项目）", (() => { const pj = runCli(["projects"], dataDir4).out; return pj.list.length === 1 && pj.list[0].pid === pid999 && pj.list[0].path === root999; })());
  const add999 = runCli(["add", "999-like 回填记录：跨 agent 同桶验证", "--scope", "project", "--project", sub999, "--kind", "fact", "--priority", "3", "--q1", "--q2", "--q3"], dataDir4);
  check("从绑定根子目录写入归 999-like pid", add999.out && add999.out.record && add999.out.record.projectID === pid999, add999.err.slice(0, 120));
  const memE = openMemory({ projectDir: sub999, dataDir: dataDir4 });
  check("入口1 engine：同 pid/source=bound", memE.pid === pid999 && memE.identitySource === "bound", memE.pid + "/" + memE.identitySource);
  const cliId = runCli(["stats", "--project", sub999], dataDir4).out.projectId;
  check("入口2 CLI：同 pid", cliId === pid999, cliId);
  const guiId = resolveProjectIdentity(sub999, { dataDir: dataDir4 });
  check("入口3 GUI（同一 resolveProjectIdentity）：同 pid", guiId.pid === pid999, JSON.stringify(guiId));
  check("GUI 服务源码已改用统一解析（不再直接 projectIdOf(path)）", (() => { const s = readFileSync(new URL("../engine/gui-server.mjs", import.meta.url), "utf8"); return s.includes("resolveProjectIdentity(projectDir, { dataDir: dd })") && s.includes("guiProjectIdentity(") && !s.includes("projectIdOf(projectDir)"); })());
  const pluginId = pluginHooks.projectIdentityOf({ location: { directory: sub999 }, options: {} }, dataDir4);
  check("入口4 插件（统一模块）：同 pid/source=bound", pluginId && pluginId.pid === pid999 && pluginId.source === "bound", JSON.stringify(pluginId));
  const st999 = await memE.stats();
  const meta999 = (await memE.store.get("meta:projects"))[pid999];
  check("写入登记 bound 根 path 不被子目录改写", st999.projectRegistered === true && meta999.path === root999, JSON.stringify(meta999));

  // 旧桶 lookup（raw detectRoot:false 写入）
  const memRaw = openMemory({ projectDir: sub999, dataDir: dataDir4, detectRoot: false });
  await memRaw.add({ text: "旧桶原始记录：按路径直接 hash 落入 raw pid", kind: "note" });
  memRaw.flush();
  const lk = await lookupProject(memE, { path: sub999, dataDir: dataDir4 });
  check("projects lookup：rawPid 与 resolvedPid 分开计数", lk.ok && lk.rawPid === pidOfDirRaw(sub999) && lk.rawCount === 1 && lk.resolvedPid === pid999 && lk.resolvedCount === 1, JSON.stringify(lk));
  const lkCli = runCli(["projects", "lookup", "--path", sub999], dataDir4);
  check("CLI projects lookup 可用", lkCli.out && lkCli.out.ok && lkCli.out.rawCount === 1 && lkCli.out.resolvedCount === 1, JSON.stringify(lkCli.out));

  // 导出 / 导入（merge 默认保留快照后新增；replace 整体替换；--yes 确认）
  const snapFile = join(mk("am-pa-snap-"), "projects-snapshot.json");
  const exp = await exportProjects(memE, { out: snapFile, dataDir: dataDir4 });
  check("projects export 写快照", exp.ok && existsSync(snapFile) && exp.metaProjects === 2 && exp.boundRoots === 1, JSON.stringify({ meta: exp.metaProjects, bound: exp.boundRoots }));
  const newP = mk("am-pa-newP-");
  const memNewP = openMemory({ projectDir: newP, dataDir: dataDir4 });
  await memNewP.add({ text: "快照后新增项目：merge 导入应保留", kind: "fact" });
  memNewP.flush();
  const impNoYes = runCli(["projects", "import", "--file", snapFile], dataDir4);
  check("CLI import 缺 --yes 拒绝", impNoYes.out && impNoYes.out.ok === false && impNoYes.out.code === "IMPORT_NEEDS_YES", JSON.stringify(impNoYes.out));
  const impMerge = await importProjects(memE, { file: snapFile, dataDir: dataDir4 });
  const afterMerge = await memE.store.get("meta:projects");
  check("import 默认合并保留快照后新增项目", impMerge.ok && impMerge.mode === "merge" && !!afterMerge[pidOfDirRaw(newP)] && !!afterMerge[pid999], JSON.stringify({ ok: impMerge.ok, mode: impMerge.mode, kept: impMerge.keptCurrent, keys: Object.keys(afterMerge || {}) }));
  const impReplaceCli = runCli(["projects", "import", "--file", snapFile, "--replace", "--yes"], dataDir4);
  memE.store.refresh(true);
  const afterReplace = await memE.store.get("meta:projects");
  check("import --replace 整体替换（新增项目被移除）", impReplaceCli.out && impReplaceCli.out.ok && !afterReplace[pidOfDirRaw(newP)] && !!afterReplace[pid999], JSON.stringify({ keys: Object.keys(afterReplace || {}), out: impReplaceCli.out && impReplaceCli.out.mode }));

  // 解绑：有记录时 --remove-registry 拒绝；空桶可移除登记
  const unbindNonEmpty = runCli(["projects", "unbind", "--path", root999, "--remove-registry"], dataDir4);
  check("unbind --remove-registry 有记录时拒绝", unbindNonEmpty.out && unbindNonEmpty.out.ok === false && unbindNonEmpty.out.code === "UNBIND_PROJECT_NOT_EMPTY", JSON.stringify(unbindNonEmpty.out && unbindNonEmpty.out.code));
  const unbindOk = runCli(["projects", "unbind", "--path", root999], dataDir4);
  check("unbind 只移除绑定不改数据", unbindOk.out && unbindOk.out.ok && readBoundRoots(dataDir4).length === 0 && !!(await memE.store.get("meta:projects"))[pid999]);
  const emptyRoot = mk("am-pa-emptyRoot-");
  const emptyBind = runCli(["projects", "bind", "--path", emptyRoot], dataDir4);
  const emptyPid = emptyBind.out.pid;
  const emptyUnbind = runCli(["projects", "unbind", "--path", emptyRoot, "--remove-registry"], dataDir4);
  memE.store.refresh(true);
  const afterEmptyUnbind = (await memE.store.get("meta:projects")) || {};
  check("unbind 空桶 --remove-registry 移除登记", emptyUnbind.out && emptyUnbind.out.ok && emptyUnbind.out.registryRemoved === true && !afterEmptyUnbind[emptyPid], JSON.stringify(emptyUnbind.out));

  // 上级覆盖冲突：bind 父路径（其下已有登记项目）需 --force
  const ancParent = mk("am-pa-ancParent-");
  const ancChild = join(ancParent, "regchild");
  mkdirSync(ancChild, { recursive: true });
  const memAnc = openMemory({ projectDir: ancChild, dataDir: dataDir4 });
  await memAnc.add({ text: "已登记子项目记录", kind: "fact" });
  memAnc.flush();
  const forceBind = await bindProject(memE, { path: ancParent, dataDir: dataDir4 });
  check("bind 上级路径默认需确认（BIND_NEEDS_FORCE）", forceBind.ok === false && forceBind.code === "BIND_NEEDS_FORCE" && Array.isArray(forceBind.warnings) && forceBind.warnings.some((w) => w.code === "BIND_ANCESTOR_OF_REGISTERED"), JSON.stringify(forceBind.warnings || forceBind.code));
  const forceBind2 = await bindProject(memE, { path: ancParent, dataDir: dataDir4, force: true });
  check("bind 上级带 --force 可确认", forceBind2.ok === true && readBoundRoots(dataDir4).some((b) => b.path === ancParent), JSON.stringify({ ok: forceBind2.ok, code: forceBind2.code }));
  await unbindProject(memE, { path: ancParent, dataDir: dataDir4 });

  // 旧异常桶恢复：浅 marker 下的深层路径用 bind --pid 恢复可见
  const markerRootX = mk("am-pa-markerX-");
  writeFileSync(join(markerRootX, "AGENTS.md"), "# marker", "utf8");
  const oldSub = join(markerRootX, "oldproj");
  mkdirSync(join(oldSub, "sub"), { recursive: true });
  const bindOld = await bindProject(memE, { path: oldSub, pid: "oldbucket12345678", dataDir: dataDir4, force: true });
  const oldResolved = resolveProjectIdentity(join(oldSub, "sub"), { dataDir: dataDir4 });
  const markerResolved = resolveProjectIdentity(markerRootX, { dataDir: dataDir4 });
  check("旧异常桶 bind --pid：深层绑定覆盖浅 marker 恢复可见", bindOld.ok && oldResolved.source === "bound" && oldResolved.pid === "oldbucket12345678", JSON.stringify(oldResolved));
  check("浅 marker 根自身仍按 marker 解析", markerResolved.source === "marker" && markerResolved.pid === pidOfDirRaw(markerRootX), JSON.stringify(markerResolved));
  await unbindProject(memE, { path: oldSub, dataDir: dataDir4 });

  // ── 6) 纯函数：clip 行为不需要；四入口源码统一检查 ──
  check("插件源码不再定义第二套 ROOT_MARKERS/detectProjectRoot", !readFileSync(new URL("../local-memory.ts", import.meta.url), "utf8").includes("const ROOT_MARKERS"));
} catch (err) {
  console.log("FAIL  测试异常：" + (err && err.stack ? err.stack : String(err)));
  fail++;
}

function runCliText(args, dataDir) {
  const r = spawnSync(process.execPath, [cli, ...args, "--data-dir", dataDir], { encoding: "utf8", timeout: 30000 });
  return String(r.stdout || "");
}

console.log(`\nPROJECT AUTOBIND ${fail === 0 ? "OK" : "FAIL"}（${pass}/${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);
