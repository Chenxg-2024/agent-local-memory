// Author: Ansel Chen
// 1.6.0 修复轮 F6/T601：宿主 Skill 管理（6 宿主扫描/缓存/跳过 _archive*）+ hostState 排除/归档 + 三级目录归档/唤出 + 同步不复活 + install/强制同步解除排除 + 仅托管可归档 + 未登记归档只读 + full-consistency 豁免 + 热列表 ≤300ms（临时 HOME/dataDir/project，不碰真实宿主）。
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import net from "node:net";
import { addSkill, approveSkill, skillPaths } from "../engine/skill-registry.mjs";
import { runTar } from "../engine/tar.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const W = join(HERE, "..");
let fail = 0;
const check = (name, ok, detail = "") => { console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : "")); if (!ok) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const root = mkdtempSync(join(tmpdir(), "am-hostskills-"));
const home = join(root, "home"), data = join(root, "data"), proj = join(root, "proj");
mkdirSync(proj, { recursive: true }); mkdirSync(data, { recursive: true });
const roots = {
  opencode: join(home, ".config", "opencode", "skills"),
  workbuddy: join(home, ".workbuddy", "skills"),
  codex: join(home, ".codex", "skills"),
  pi: join(home, ".pi", "agent", "skills"),
  hermes: join(home, ".hermes", "skills"),
  loomy: join(home, ".local", "share", "loomy", "skills"),
};
for (const r of Object.values(roots)) mkdirSync(r, { recursive: true });
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const writeSkill = (dir, name, { managedId = "", desc = "" } = {}) => {
  mkdirSync(dir, { recursive: true });
  const body = `---\nname: ${name}\ndescription: ${desc || name + " 描述"}\n---\n\n# ${name}\n\n正文 ${name}\n`;
  const file = join(dir, "SKILL.md");
  writeFileSync(file, body, "utf8");
  if (managedId) {
    writeFileSync(join(dir, ".alm-managed.json"), JSON.stringify({ managed: true, id: managedId, name: managedId, version: 1, source: "user", files: ["SKILL.md"], hashes: { "SKILL.md": sha(readFileSync(file)) } }) + "\n", "utf8");
  }
};
writeSkill(join(roots.opencode, "plain-a"), "plain-a", { desc: "opencode 非托管技能" });
writeSkill(join(roots.opencode, "记忆与蒸馏", "managed-b"), "managed-b", { managedId: "managed-b", desc: "opencode 托管分类技能" });
writeSkill(join(roots.opencode, "root-managed"), "root-managed", { managedId: "root-managed", desc: "opencode 根级托管技能" });
writeSkill(join(roots.opencode, "dup-host"), "dup-host", { managedId: "dup-host-a", desc: "opencode 直接同名托管" });
writeSkill(join(roots.opencode, "cat-y", "dup-host"), "dup-host", { managedId: "dup-host-b", desc: "opencode 分类同名托管" });
writeSkill(join(roots.opencode, "wb-plain"), "wb-plain", { desc: "opencode 同名冲突导入" });
const loomy2 = join(home, ".config", "loomy-opencode", "skills");
mkdirSync(loomy2, { recursive: true });
roots.loomy2 = loomy2;
writeSkill(join(loomy2, "loomy-two"), "loomy-two", { managedId: "loomy-two", desc: "loomy 第二根托管技能" });
writeSkill(join(roots.opencode, "_archive-old", "legacy-x"), "legacy-x");
writeSkill(join(roots.opencode, ".backups", "backup-x"), "backup-x");
writeSkill(join(roots.codex, "cat-x", "managed-c"), "managed-c", { managedId: "managed-c" });
writeSkill(join(roots.workbuddy, "wb-plain"), "wb-plain");
writeSkill(join(roots.pi, "pi-managed"), "pi-managed", { managedId: "pi-managed" });
writeSkill(join(roots.hermes, "prod", "hermes-managed"), "hermes-managed", { managedId: "hermes-managed" });
writeSkill(join(roots.loomy, "loomy-plain"), "loomy-plain");
writeSkill(join(roots.opencode, "记忆与蒸馏", "_archive-cat", "hidden-y"), "hidden-y");

// 本机 registry 预置 local-one（用于 install / 同步不复活 / 强制同步解除排除）
const localOne = addSkill(data, { name: "local-one", level: "p1", scope: "global", description: "本机技能用于安装到宿主。", whenToUse: "宿主安装测试专用。", triggers: ["宿主安装测试"], body: "# local one\n\n本机技能正文。\n" });
approveSkill(data, localOne.id, { level: "p1", by: "user" });

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [join(W, "engine", "gui-server.mjs"), "--backend-only", "--port", String(port), "--data-dir", data, "--project", proj, "--skills-home", home, "--no-auth"], { stdio: "ignore", windowsHide: true });
const api = async (path, opts = {}) => {
  const headers = Object.assign({}, opts.body ? { "content-type": "application/json", origin: base } : {}, opts.headers || {});
  let r;
  try { r = await fetch(base + path, Object.assign({}, opts, { headers })); } catch { return { status: 0, json: null }; }
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
};
const post = (path, obj) => api(path, { method: "POST", body: JSON.stringify(obj) });
const hsAction = (obj) => post("/api/host-skills/action", obj);
try {
  let ready = false;
  for (let i = 0; i < 80; i++) { const h = await api("/health"); if (h.status === 200 && h.json && h.json.ok) { ready = true; break; } await sleep(150); }
  check("GUI 沙盘启动（临时 dataDir/project/skills-home）", ready, "port=" + port);
  if (ready) {
    // 1) GET /api/host-skills：6 宿主、分类目录、managed 识别、跳过 _archive*/.backups；热列表 ≤300ms
    const t0 = Date.now();
    const g1 = await api("/api/host-skills");
    const coldMs = Date.now() - t0;
    const hs = g1.json || {};
    const items = hs.items || [];
    const byHostName = (host, name) => items.find((x) => x.host === host && x.name === name);
    const hostKeys = Object.keys(hs.hosts || {});
    const hm = byHostName("opencode", "managed-b"), pm = byHostName("opencode", "plain-a"), lx = byHostName("opencode", "legacy-x"), bx = byHostName("opencode", "backup-x"), hy = byHostName("opencode", "hidden-y");
    check("GET /api/host-skills：6 宿主键齐全（opencode/codex/workbuddy/pi/hermes/loomy），含 roots", g1.status === 200 && hs.ok === true && ["opencode", "codex", "workbuddy", "pi", "hermes", "loomy"].every((h) => hostKeys.includes(h)) && Array.isArray(hs.hosts.opencode.roots) && hs.hosts.opencode.roots.length >= 1, JSON.stringify(hostKeys));
    check("扫描：分类目录技能与直接子目录技能均识别；managed 由 .alm-managed.json 判定；description 来自 frontmatter", !!hm && hm.managed === true && hm.category === "记忆与蒸馏" && hm.almId === "managed-b" && String(hm.description).includes("opencode 托管分类技能") && !!pm && pm.managed === false && pm.category === "" && String(pm.description).includes("opencode 非托管技能") && !!byHostName("codex", "managed-c") && byHostName("codex", "managed-c").managed === true && byHostName("codex", "managed-c").category === "cat-x" && !!byHostName("workbuddy", "wb-plain") && !!byHostName("pi", "pi-managed") && byHostName("pi", "pi-managed").managed === true && !!byHostName("hermes", "hermes-managed") && byHostName("hermes", "hermes-managed").category === "prod" && !!byHostName("loomy", "loomy-plain"), JSON.stringify({ hm: hm && { managed: hm.managed, cat: hm.category, almId: hm.almId }, pm: pm && { managed: pm.managed } }));
    check("扫描跳过 _archive* 与 .backups 目录（legacy-x/backup-x/hidden-y 不出现）", !lx && !bx && !hy && items.every((x) => !String(x.category || "").startsWith("_archive") && !String(x.name || "").startsWith("_archive")), JSON.stringify(items.map((x) => x.host + ":" + x.category + "/" + x.name)));
    check("hostState 初始结构：6 宿主均含 excluded 数组与 archived 对象", ["opencode", "codex", "workbuddy", "pi", "hermes", "loomy"].every((h) => hs.hostState && hs.hostState[h] && Array.isArray(hs.hostState[h].excluded) && hs.hostState[h].archived && typeof hs.hostState[h].archived === "object"), JSON.stringify(hs.hostState && hs.hostState.opencode));
    const t1 = Date.now();
    const g2 = await api("/api/host-skills");
    const hotMs = Date.now() - t1;
    check("热列表 ≤300ms（本机工程基线）且结果一致", g2.status === 200 && hotMs <= 300 && (g2.json.items || []).length === items.length, JSON.stringify({ coldMs, hotMs, n: items.length }));

    // 2) 缓存 mtime 失效：新增 skill 后 30s 内立即出现
    writeSkill(join(roots.opencode, "new-skill"), "new-skill");
    const g3 = await api("/api/host-skills");
    check("缓存 mtime 失效：新增 opencode/new-skill 后立即出现在列表", g3.status === 200 && (g3.json.items || []).some((x) => x.host === "opencode" && x.name === "new-skill"), JSON.stringify({ hot: (g3.json.items || []).length }));

    // 3) action 参数校验
    const noC = await hsAction({ action: "archive", host: "opencode", name: "managed-b" });
    const badA = await hsAction({ confirm: true, action: "explode", host: "opencode", name: "managed-b" });
    const badH = await hsAction({ confirm: true, action: "archive", host: "nohost", name: "managed-b" });
    check("POST /api/host-skills/action 参数校验：缺 confirm/未知 action/未知 host → 400", noC.status === 400 && badA.status === 400 && badH.status === 400, JSON.stringify([noC.status, badA.status, badH.status]));

    // 4) 非托管：archive/delete 拒绝；exclude 允许且不删宿主目录
    const archPlain = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "plain-a" });
    const archPlainRes = archPlain.json && archPlain.json.results && archPlain.json.results[0];
    const delPlain = await hsAction({ confirm: true, action: "delete", host: "opencode", name: "plain-a" });
    check("仅托管可归档/删除：非托管 plain-a archive/delete 拒绝（ok=false，宿主目录保留，无 tar）", archPlain.status === 200 && archPlain.json.ok === false && !!archPlainRes && archPlainRes.ok === false && String(archPlainRes.error || "").includes("非托管") && delPlain.status === 200 && delPlain.json.ok === false && existsSync(join(roots.opencode, "plain-a", "SKILL.md")) && !existsSync(join(skillPaths(data).root, "_archive", "hosts", "opencode", "general", "plain-a.tar.gz")), JSON.stringify(archPlainRes));
    const excPlain = await hsAction({ confirm: true, action: "exclude", host: "opencode", name: "plain-a" });
    const gExc = await api("/api/host-skills");
    const plainNow = (gExc.json.items || []).find((x) => x.host === "opencode" && x.name === "plain-a");
    check("非托管可排除同步（exclude）：hostState.opencode.excluded 含 plain-a、item.excluded=true、宿主目录保留", excPlain.status === 200 && excPlain.json.ok === true && (gExc.json.hostState.opencode.excluded || []).includes("plain-a") && !!plainNow && plainNow.excluded === true && existsSync(join(roots.opencode, "plain-a", "SKILL.md")), JSON.stringify({ excluded: gExc.json.hostState.opencode.excluded }));

    // 5) 托管归档：_archive/hosts/opencode/记忆与蒸馏/managed-b.tar.gz + index + 原目录移除 + hostState.archived
    const archB = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "managed-b" });
    const tarB = join(skillPaths(data).root, "_archive", "hosts", "opencode", "记忆与蒸馏", "managed-b.tar.gz");
    const idxFile = join(skillPaths(data).root, "_archive", "index.json");
    const idxB = existsSync(idxFile) ? JSON.parse(readFileSync(idxFile, "utf8")) : { entries: [] };
    const entryB = (idxB.entries || []).find((e) => e.host === "opencode" && e.name === "managed-b");
    check("archive 托管技能：tar.gz 落盘 _archive/hosts/<host>/<category>/<name>.tar.gz、宿主原目录移除", archB.status === 200 && archB.json.ok === true && existsSync(tarB) && !existsSync(join(roots.opencode, "记忆与蒸馏", "managed-b")), JSON.stringify(archB.json && archB.json.results));
    check("_archive/index.json 登记 host 条目（host/tier1=hosts/<host>/category/name/archive/sha256/bytes/at）", !!entryB && entryB.host === "opencode" && entryB.tier1 === "hosts/opencode" && entryB.category === "记忆与蒸馏" && entryB.archive === "_archive/hosts/opencode/记忆与蒸馏/managed-b.tar.gz" && /^[0-9a-f]{64}$/.test(String(entryB.sha256 || "")) && Number(entryB.bytes) > 0 && typeof entryB.at === "string", JSON.stringify(entryB && { host: entryB.host, tier1: entryB.tier1, cat: entryB.category }));
    const gAfterArch = await api("/api/host-skills");
    check("归档后：hostState.opencode.archived[managed-b] 有记录；items 不含 managed-b；archive.entries 含该归档条目", !!(gAfterArch.json.hostState.opencode.archived || {})["managed-b"] && String(((gAfterArch.json.hostState.opencode.archived || {})["managed-b"] || {}).archive || "").includes("_archive/hosts/opencode/") && !(gAfterArch.json.items || []).some((x) => x.host === "opencode" && x.name === "managed-b") && ((gAfterArch.json.archive && gAfterArch.json.archive.entries) || []).some((e) => e.host === "opencode" && e.name === "managed-b"), JSON.stringify({ archived: gAfterArch.json.hostState.opencode.archived }));

    // 6) restore 唤出：恢复宿主原目录（category 目录）并清理 tar/index/hostState.archived
    const restB = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "managed-b" });
    const gAfterRest = await api("/api/host-skills");
    check("restore 唤出：原目录 记忆与蒸馏/managed-b/SKILL.md 恢复、tar 与 index 条目清理、archived 清除、items 重新包含（managed=true）", restB.status === 200 && restB.json.ok === true && existsSync(join(roots.opencode, "记忆与蒸馏", "managed-b", "SKILL.md")) && readFileSync(join(roots.opencode, "记忆与蒸馏", "managed-b", "SKILL.md"), "utf8").includes("# managed-b") && !existsSync(tarB) && !(((gAfterRest.json.hostState.opencode.archived) || {})["managed-b"]) && (gAfterRest.json.items || []).some((x) => x.host === "opencode" && x.name === "managed-b" && x.managed === true), JSON.stringify(restB.json && restB.json.results));

    // P1-1：根级（无分类）托管技能归档 → index/hostState/返回值 category 为空串（tar 路径段 general）→ restore 回 <root>/<name>
    const skillsRoot = skillPaths(data).root;
    const archR = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "root-managed" });
    const idxR = JSON.parse(readFileSync(idxFile, "utf8"));
    const entryR = (idxR.entries || []).find((e) => e.host === "opencode" && e.name === "root-managed");
    const tarR = join(skillsRoot, "_archive", "hosts", "opencode", "general", "root-managed.tar.gz");
    const tarRExists = existsSync(tarR);
    const hostDirGoneR = !existsSync(join(roots.opencode, "root-managed"));
    const restR = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "root-managed" });
    const gAfterR = await api("/api/host-skills");
    check("P1-1：根级托管技能归档 index.category 为空串（tar 路径段 general）+ restore 还原到 <root>/<name>（非 general/<name>）", archR.status === 200 && archR.json.ok === true && !!entryR && entryR.category === "" && entryR.archive === "_archive/hosts/opencode/general/root-managed.tar.gz" && archR.json.results[0].category === "" && tarRExists && hostDirGoneR && !existsSync(tarR) && restR.status === 200 && restR.json.ok === true && existsSync(join(roots.opencode, "root-managed", "SKILL.md")) && !existsSync(join(roots.opencode, "general", "root-managed")) && (gAfterR.json.items || []).some((x) => x.host === "opencode" && x.name === "root-managed" && x.category === ""), JSON.stringify({ entryCategory: entryR && entryR.category, arch: archR.json.results, rest: restR.json && restR.json.results }));

    // P2-3：多 root（loomy 两根）归档记录原 root，restore 回原 root
    const archL2 = await hsAction({ confirm: true, action: "archive", host: "loomy", name: "loomy-two" });
    const idxL2 = JSON.parse(readFileSync(idxFile, "utf8"));
    const entryL2 = (idxL2.entries || []).find((e) => e.host === "loomy" && e.name === "loomy-two");
    const tarL2 = join(skillsRoot, "_archive", "hosts", "loomy", "general", "loomy-two.tar.gz");
    const tarL2Exists = existsSync(tarL2);
    const restL2 = await hsAction({ confirm: true, action: "restore", host: "loomy", name: "loomy-two" });
    check("P2-3：多 root（loomy 两根）归档记录原 root，restore 还原回原 root（非首个 root）", archL2.status === 200 && archL2.json.ok === true && !!entryL2 && String(entryL2.root || "").toLowerCase().includes("loomy-opencode") && tarL2Exists && !existsSync(tarL2) && restL2.status === 200 && restL2.json.ok === true && existsSync(join(loomy2, "loomy-two", "SKILL.md")) && !existsSync(join(roots.loomy, "loomy-two")), JSON.stringify({ root: entryL2 && entryL2.root, rest: restL2.json && restL2.json.results }));

    // P2-4：同宿主同名（直接+分类）不带 category → 同名歧义；带 category 精确归档并唤出
    const archDupAmbig = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "dup-host" });
    const dupResA = archDupAmbig.json && archDupAmbig.json.results && archDupAmbig.json.results[0];
    const archDupCat = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "dup-host", category: "cat-y" });
    const dupResC = archDupCat.json && archDupCat.json.results && archDupCat.json.results[0];
    const restDupCat = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "dup-host", category: "cat-y" });
    check("P2-4：同宿主同名（直接+分类）不带 category → 报同名歧义；带 category=cat-y 精确归档并唤出", archDupAmbig.status === 200 && archDupAmbig.json.ok === false && !!dupResA && dupResA.ok === false && String(dupResA.error || "").includes("同名歧义") && archDupCat.status === 200 && archDupCat.json.ok === true && !!dupResC && dupResC.ok === true && existsSync(join(roots.opencode, "dup-host", "SKILL.md")) && restDupCat.status === 200 && restDupCat.json.ok === true && existsSync(join(roots.opencode, "cat-y", "dup-host", "SKILL.md")) && readFileSync(join(roots.opencode, "cat-y", "dup-host", "SKILL.md"), "utf8").includes("# dup-host"), JSON.stringify({ a: dupResA, c: dupResC, r: restDupCat.json && restDupCat.json.results }));

    // P2-6：restore 负向安全用例（sha256 不符 / tar 条目 ../evil / 缺 SKILL.md / 临时目录清理）
    const f6tmp = join(root, "f6tmp");
    mkdirSync(f6tmp, { recursive: true });
    const tarHeader = (name, size) => {
      const b = Buffer.alloc(512, 0);
      b.write(name, 0, 100, "utf8");
      b.write("0000644\0", 100, 8, "ascii");
      b.write("0000000\0", 108, 8, "ascii");
      b.write("0000000\0", 116, 8, "ascii");
      b.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
      b.write("00000000000\0", 136, 12, "ascii");
      b.fill(0x20, 148, 156);
      b.write("0", 156, 1, "ascii");
      b.write("ustar\0", 257, 6, "ascii");
      b.write("00", 263, 2, "ascii");
      let sum = 0;
      for (const x of b) sum += x;
      b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
      return b;
    };
    const makeTarGz = (files) => {
      const parts = [];
      for (const [name, text] of files) {
        const content = Buffer.from(text, "utf8");
        parts.push(tarHeader(name, content.length));
        const c = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
        content.copy(c);
        parts.push(c);
      }
      parts.push(Buffer.alloc(1024, 0));
      return gzipSync(Buffer.concat(parts));
    };
    const putArchEntry = (e) => {
      const cur = JSON.parse(readFileSync(idxFile, "utf8"));
      cur.entries = (cur.entries || []).filter((x) => !(x.host === e.host && x.name === e.name)).concat([e]);
      writeFileSync(idxFile, JSON.stringify(cur, null, 2) + "\n", "utf8");
    };
    const goodBuf = makeTarGz([["goodsec/SKILL.md", "# goodsec\n"]]);
    const goodTar = join(skillsRoot, "_archive", "hosts", "opencode", "general", "goodsec.tar.gz");
    mkdirSync(dirname(goodTar), { recursive: true });
    writeFileSync(goodTar, goodBuf);
    const goodSha = createHash("sha256").update(goodBuf).digest("hex");
    putArchEntry({ host: "opencode", tier1: "hosts/opencode", category: "", name: "goodsec", archive: "_archive/hosts/opencode/general/goodsec.tar.gz", sha256: "0".repeat(64), bytes: goodBuf.length, at: new Date().toISOString(), root: roots.opencode });
    const rBadSha = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "goodsec" });
    const rBadShaRes = rBadSha.json && rBadSha.json.results && rBadSha.json.results[0];
    check("P2-6 负向：restore sha256 不符拒绝（不写宿主、不残留 .restoreHost）", rBadSha.status === 200 && rBadSha.json.ok === false && !!rBadShaRes && rBadShaRes.ok === false && String(rBadShaRes.error || "").includes("sha256") && !existsSync(join(roots.opencode, "goodsec")) && !readdirSync(skillsRoot).some((n) => n.startsWith(".restoreHost-")), JSON.stringify(rBadShaRes));
    putArchEntry({ host: "opencode", tier1: "hosts/opencode", category: "", name: "goodsec", archive: "_archive/hosts/opencode/general/goodsec.tar.gz", sha256: goodSha, bytes: goodBuf.length, at: new Date().toISOString(), root: roots.opencode });
    const rGood = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "goodsec" });
    const goodRestored = rGood.status === 200 && rGood.json.ok === true && existsSync(join(roots.opencode, "goodsec", "SKILL.md"));
    rmSync(join(roots.opencode, "goodsec"), { recursive: true, force: true });
    const evilBuf = makeTarGz([["../evil.txt", "evil"], ["evilsec/SKILL.md", "# evilsec\n"]]);
    const evilTar = join(skillsRoot, "_archive", "hosts", "opencode", "general", "evilsec.tar.gz");
    writeFileSync(evilTar, evilBuf);
    putArchEntry({ host: "opencode", tier1: "hosts/opencode", category: "", name: "evilsec", archive: "_archive/hosts/opencode/general/evilsec.tar.gz", sha256: createHash("sha256").update(evilBuf).digest("hex"), bytes: evilBuf.length, at: new Date().toISOString(), root: roots.opencode });
    const rEvil = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "evilsec" });
    const rEvilRes = rEvil.json && rEvil.json.results && rEvil.json.results[0];
    const evilEscaped = existsSync(join(root, "evil.txt")) || existsSync(join(home, "evil.txt")) || existsSync(join(skillsRoot, "evil.txt"));
    const badBuf = makeTarGz([["noskill/readme.txt", "no skill here"]]);
    const badTar = join(skillsRoot, "_archive", "hosts", "opencode", "general", "noskill.tar.gz");
    writeFileSync(badTar, badBuf);
    putArchEntry({ host: "opencode", tier1: "hosts/opencode", category: "", name: "noskill", archive: "_archive/hosts/opencode/general/noskill.tar.gz", sha256: createHash("sha256").update(badBuf).digest("hex"), bytes: badBuf.length, at: new Date().toISOString(), root: roots.opencode });
    const rNo = await hsAction({ confirm: true, action: "restore", host: "opencode", name: "noskill" });
    const rNoRes = rNo.json && rNo.json.results && rNo.json.results[0];
    check("P2-6 负向：tar 条目 ../evil 拒绝解包（不越界写）+ 缺 SKILL.md 拒绝 + 正常 sha 可还原 + 无临时目录残留", goodRestored && rEvil.status === 200 && rEvil.json.ok === false && !!rEvilRes && rEvilRes.ok === false && String(rEvilRes.error || "").includes("非法路径") && !evilEscaped && !existsSync(join(roots.opencode, "evilsec")) && rNo.status === 200 && rNo.json.ok === false && !!rNoRes && rNoRes.ok === false && String(rNoRes.error || "").includes("SKILL.md") && !existsSync(join(roots.opencode, "noskill")) && !readdirSync(skillsRoot).some((n) => n.startsWith(".restoreHost-")), JSON.stringify({ good: goodRestored, evil: rEvilRes, no: rNoRes }));

    // 7) install 本机 registry 技能到宿主；archive 后普通同步不复活；强制同步解除排除并记 restoredAt
    const inst = await hsAction({ confirm: true, action: "install", host: "opencode", name: "local-one" });
    const hostFile = join(roots.opencode, "local-one", "SKILL.md");
    const marker = existsSync(join(roots.opencode, "local-one", ".alm-managed.json")) ? JSON.parse(readFileSync(join(roots.opencode, "local-one", ".alm-managed.json"), "utf8")) : null;
    check("action install：本机 local-one 同步到 opencode 宿主（SKILL.md + .alm-managed.json marker id=local-one）", inst.status === 200 && inst.json.ok === true && existsSync(hostFile) && !!marker && marker.managed === true && marker.id === "local-one", JSON.stringify(inst.json && inst.json.results));
    const archLocal = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "local-one" });
    const tarLocal = join(skillPaths(data).root, "_archive", "hosts", "opencode", "general", "local-one.tar.gz");
    check("archive 已同步托管技能 local-one：宿主副本移除 + tar + archived 记录", archLocal.status === 200 && archLocal.json.ok === true && !existsSync(join(roots.opencode, "local-one")) && existsSync(tarLocal), JSON.stringify(archLocal.json && archLocal.json.results));
    const syncNormal = await post("/api/skill-registry/sync", { confirm: true, name: "local-one", scope: "global" });
    const syncNormalRows = ((syncNormal.json && syncNormal.json.results && syncNormal.json.results[0] && syncNormal.json.results[0].results) || []);
    const syncOpenRow = syncNormalRows.find((r) => r.host === "opencode");
    check("同步不复活：归档后普通同步对 opencode 返回 skipped=excluded 且宿主目录不重建", syncNormal.status === 200 && !!syncOpenRow && syncOpenRow.skipped === "excluded" && !existsSync(join(roots.opencode, "local-one")), JSON.stringify({ st: syncNormal.status, row: syncOpenRow, rows: syncNormal.json && syncNormal.json.results, exists: existsSync(join(roots.opencode, "local-one")) }).slice(0, 700));
    const syncForce = await post("/api/skill-registry/sync", { confirm: true, name: "local-one", scope: "global", force: true });
    const gForce = await api("/api/host-skills");
    const openHs = gForce.json.hostState.opencode || {};
    const forceArchiveEntries = (gForce.json.archive && gForce.json.archive.entries) || [];
    check("强制同步显式解除排除：从 archived 移除并记 restoredAt，宿主目录重现；P2-1：同步清理归档 index 条目与 tar", syncForce.status === 200 && existsSync(join(roots.opencode, "local-one", "SKILL.md")) && !(openHs.archived || {})["local-one"] && !!(openHs.restoredAt || {})["local-one"] && !forceArchiveEntries.some((e) => e.host === "opencode" && e.name === "local-one") && !existsSync(tarLocal), JSON.stringify({ archived: Object.keys(openHs.archived || {}), restoredAt: openHs.restoredAt, entries: forceArchiveEntries.length, tar: existsSync(tarLocal) }));
    // P2-1：归档后直接用 install 解除 archived——应清 index/tar 并恢复宿主副本
    const archAgain = await hsAction({ confirm: true, action: "archive", host: "opencode", name: "local-one" });
    const tarLocalAgain = existsSync(tarLocal);
    const instArch = await hsAction({ confirm: true, action: "install", host: "opencode", name: "local-one" });
    const gInstArch = await api("/api/host-skills");
    const instArchEntries = (gInstArch.json.archive && gInstArch.json.archive.entries) || [];
    check("P2-1：install 解除 archived 时同步清理 _archive/index.json 条目与 tar（hostState/index/tar 三处一致）", archAgain.status === 200 && archAgain.json.ok === true && tarLocalAgain && instArch.status === 200 && instArch.json.ok === true && !((gInstArch.json.hostState.opencode.archived) || {})["local-one"] && !existsSync(tarLocal) && !instArchEntries.some((e) => e.host === "opencode" && e.name === "local-one") && existsSync(join(roots.opencode, "local-one", "SKILL.md")), JSON.stringify({ archAgain: { st: archAgain.status, ok: archAgain.json && archAgain.json.ok, res: archAgain.json && archAgain.json.results }, instOk: instArch.json && instArch.json.ok, archived: gInstArch.json.hostState.opencode.archived || {}, tar: existsSync(tarLocal), entries: instArchEntries.map((e) => e.name), hostExists: existsSync(join(roots.opencode, "local-one", "SKILL.md")) }).slice(0, 700));
    const excLocal = await hsAction({ confirm: true, action: "exclude", host: "opencode", name: "local-one" });
    const gExL = await api("/api/host-skills");
    {
      const regFile2 = skillPaths(data).registry;
      const regObj2 = JSON.parse(readFileSync(regFile2, "utf8"));
      if (regObj2.hostState && regObj2.hostState.opencode && regObj2.hostState.opencode.restoredAt) delete regObj2.hostState.opencode.restoredAt["local-one"];
      writeFileSync(regFile2, JSON.stringify(regObj2, null, 2) + "\n", "utf8");
    }
    // P2-5：同步失败（非受管冲突副本）时不解除 excluded（避免下次普通同步静默复活）
    rmSync(join(roots.opencode, "local-one"), { recursive: true, force: true });
    writeSkill(join(roots.opencode, "local-one"), "local-one", { desc: "非受管冲突副本（应阻止 install 解除排除）" });
    const instFail = await hsAction({ confirm: true, action: "install", host: "opencode", name: "local-one" });
    const instFailRes = instFail.json && instFail.json.results && instFail.json.results[0];
    const gInstFail = await api("/api/host-skills");
    const failHs = gInstFail.json.hostState.opencode || {};
    check("P2-5：install 同步冲突失败不解除 excluded（hostState 保持原样，无新增 restoredAt）", excLocal.status === 200 && excLocal.json.ok === true && (gExL.json.hostState.opencode.excluded || []).includes("local-one") && instFail.status === 200 && instFail.json.ok === false && !!instFailRes && instFailRes.ok === false && String(instFailRes.error || "").includes("hostState 保持原样") && (failHs.excluded || []).includes("local-one") && !(failHs.restoredAt || {})["local-one"], JSON.stringify({ res: instFailRes, excluded: failHs.excluded, restoredAt: failHs.restoredAt }));
    const instFailForce = await hsAction({ confirm: true, action: "install", host: "opencode", name: "local-one", force: true });
    const instFailForceRes = instFailForce.json && instFailForce.json.results && instFailForce.json.results[0];
    const gInstFailForce = await api("/api/host-skills");
    const failForceHs = gInstFailForce.json.hostState.opencode || {};
    check("P3-1：install 带 force:true 也不走强制解除（冲突仍失败，excluded 保持、无 restoredAt）", instFailForce.status === 200 && instFailForce.json.ok === false && !!instFailForceRes && instFailForceRes.ok === false && (failForceHs.excluded || []).includes("local-one") && !(failForceHs.restoredAt || {})["local-one"], JSON.stringify({ res: instFailForceRes, excluded: failForceHs.excluded, restoredAt: failForceHs.restoredAt }));
    rmSync(join(roots.opencode, "local-one"), { recursive: true, force: true });
    const inst2 = await hsAction({ confirm: true, action: "install", host: "opencode", name: "local-one" });
    const gInst2 = await api("/api/host-skills");
    check("action install 显式解除 excluded（excluded 移除、restoredAt 记录）并同步宿主副本", inst2.status === 200 && inst2.json.ok === true && !((gInst2.json.hostState.opencode.excluded) || []).includes("local-one") && !!(gInst2.json.hostState.opencode.restoredAt || {})["local-one"] && existsSync(join(roots.opencode, "local-one", "SKILL.md")), JSON.stringify(inst2.json && inst2.json.results));

    // 8) import 宿主技能到本机 registry（P1 global active）
    const imp = await hsAction({ confirm: true, action: "import", host: "workbuddy", name: "wb-plain" });
    const lreg = await api("/api/skill-registry?scope=global");
    const impItem = ((lreg.json && lreg.json.items) || []).find((x) => x.name === "wb-plain");
    check("action import：workbuddy/wb-plain 导入本机 registry（P1 global active，source 记录 host）", imp.status === 200 && imp.json.ok === true && !!impItem && impItem.status === "active" && impItem.level === 1 && impItem.scope === "global" && String(impItem.source || "").includes("host:workbuddy") && existsSync(join(roots.workbuddy, "wb-plain", "SKILL.md")), JSON.stringify(imp.json && imp.json.results));
    const impAgain = await hsAction({ confirm: true, action: "import", host: "workbuddy", name: "wb-plain" });
    const impConflict = await hsAction({ confirm: true, action: "import", host: "opencode", name: "wb-plain" });
    const impConflictRes = impConflict.json && impConflict.json.results && impConflict.json.results[0];
    const lreg2 = await api("/api/skill-registry?scope=global");
    const impItem2 = ((lreg2.json && lreg2.json.items) || []).find((x) => x.name === "wb-plain");
    const wbFile = join(roots.workbuddy, "wb-plain", "SKILL.md");
    check("P2-8 import：同源重复导入幂等更新成功（updated=true）；不同宿主同名导入冲突拒绝且本机来源/正文不被覆盖", impAgain.status === 200 && impAgain.json.ok === true && impAgain.json.results[0].updated === true && impConflict.status === 200 && impConflict.json.ok === false && !!impConflictRes && impConflictRes.ok === false && String(impConflictRes.error || "").includes("同名") && !!impItem2 && String(impItem2.source || "") === "host:workbuddy" && existsSync(wbFile), JSON.stringify({ again: impAgain.json && impAgain.json.results, conflict: impConflictRes }));

    // 9) 未登记归档只读列出
    const unregDir = join(skillPaths(data).root, "_archive", "hosts", "opencode", "general");
    mkdirSync(unregDir, { recursive: true });
    writeFileSync(join(unregDir, "orphan.tar.gz"), "not-a-real-tar", "utf8");
    const gUnreg = await api("/api/host-skills");
    const unreg = (gUnreg.json.archive && gUnreg.json.archive.unregistered) || [];
    check("未登记归档只读列出：_archive/hosts/opencode/general/orphan.tar.gz 出现在 archive.unregistered，不报错", gUnreg.status === 200 && unreg.some((x) => String(x.path || "").replace(/\\/g, "/").includes("_archive/hosts/opencode/general/orphan.tar.gz")), JSON.stringify(unreg));

    // 10) full-consistency 豁免（hostState excluded/archived）
    const tamper1 = join(roots.opencode, "记忆与蒸馏", "project-governance", "SKILL.md");
    mkdirSync(dirname(tamper1), { recursive: true });
    writeFileSync(tamper1, "# tampered project-governance\n", "utf8");
    const fcBin = join(W, "tools", "full-consistency.mjs");
    const fc0 = spawnSync(process.execPath, [fcBin, "--skip-runtime", "--home", home, "--data-dir", data], { encoding: "utf8", timeout: 60000 });
    const excLm = await hsAction({ confirm: true, action: "exclude", host: "opencode", name: "project-governance" });
    const fc1 = spawnSync(process.execPath, [fcBin, "--skip-runtime", "--home", home, "--data-dir", data], { encoding: "utf8", timeout: 60000 });
    const out1 = String(fc1.stdout || "");
    check("full-consistency：未豁免时已装 project-governance 被篡改 → DIFF/退出码 1；hostState.excluded 后列 EXEMPT 且 ALL CONSISTENT", fc0.status === 1 && /DIFF\s+已装 project-governance opencode/.test(String(fc0.stdout || "")) && excLm.status === 200 && excLm.json.ok === true && fc1.status === 0 && /EXEMPT\s+已装 project-governance opencode/.test(out1) && /ALL CONSISTENT/.test(out1), JSON.stringify({ st0: fc0.status, st1: fc1.status, diff1: out1.split(/\r?\n/).filter((l) => l.startsWith("DIFF")).slice(0, 6), line: (out1.split(/\r?\n/).find((l) => l.includes("EXEMPT")) || "").slice(0, 100), err: String(fc1.stderr || "").slice(0, 200) }).slice(0, 900));
    // P2-7：archived 仅在宿主无副本时豁免；宿主仍有副本不豁免（篡改仍 DIFF）
    const regFile = skillPaths(data).registry;
    const regObj = JSON.parse(readFileSync(regFile, "utf8"));
    regObj.hostState = regObj.hostState || {};
    regObj.hostState.codex = regObj.hostState.codex || { excluded: [], archived: {} };
    regObj.hostState.codex.archived = Object.assign({}, regObj.hostState.codex.archived || {}, { "agent-local-memory-journal": { archive: "_archive/hosts/codex/记忆与蒸馏/agent-local-memory-journal.tar.gz", at: new Date().toISOString() } });
    writeFileSync(regFile, JSON.stringify(regObj, null, 2) + "\n", "utf8");
    const fc2 = spawnSync(process.execPath, [fcBin, "--skip-runtime", "--home", home, "--data-dir", data], { encoding: "utf8", timeout: 60000 });
    const out2 = String(fc2.stdout || "");
    const tamper2 = join(roots.codex, "agent-local-memory-journal", "SKILL.md");
    mkdirSync(dirname(tamper2), { recursive: true });
    writeFileSync(tamper2, "# tampered journal\n", "utf8");
    const fc3 = spawnSync(process.execPath, [fcBin, "--skip-runtime", "--home", home, "--data-dir", data], { encoding: "utf8", timeout: 60000 });
    const out3 = String(fc3.stdout || "");
    check("P2-7 full-consistency：hostState.archived 且宿主无副本 → EXEMPT/exit 0；宿主仍有（篡改）副本时不豁免 → DIFF/exit 1", fc2.status === 0 && /EXEMPT\s+已装 agent-local-memory-journal codex/.test(out2) && /ALL CONSISTENT/.test(out2) && fc3.status === 1 && /DIFF\s+已装 agent-local-memory-journal codex/.test(out3), JSON.stringify({ st2: fc2.status, st3: fc3.status, line2: (out2.split(/\r?\n/).find((l) => l.includes("EXEMPT") && l.includes("journal")) || "").slice(0, 140), diff3: out3.split(/\r?\n/).filter((l) => l.startsWith("DIFF")).slice(0, 4) }));
    // 11) 前端 Skill 页 Tab（本机库 | Skill 市场 | 6 宿主 | 归档）+ 宿主页/归档页静态断言 + renderSkillTabs 沙盘回执
    const app = readFileSync(join(W, "gui", "app.js"), "utf8");
    const tabsFnStart = app.indexOf("function renderSkillTabs(st) {");
    const tabsFnEnd = tabsFnStart >= 0 ? app.indexOf("\n}", tabsFnStart) : -1;
    let tabsHtml = "";
    try {
      const tabsFn = new Function(app.slice(tabsFnStart, tabsFnEnd + 2) + "\nreturn renderSkillTabs;")();
      tabsHtml = String(tabsFn ? tabsFn({ tab: "hosts" }) : "");
    } catch {}
    console.log("DOM 回执 :: " + JSON.stringify({ tabsHtmlLen: tabsHtml.length, hasHostsActive: /primary[^>]*data-skill-tab="hosts"/.test(tabsHtml) }));
    check("前端 Skill 页 Tab：本机库 | Skill 市场 | 宿主 | 归档（renderSkillTabs 沙盘回执含 4 个 data-skill-tab，当前 tab 高亮）", tabsHtml.includes('data-skill-tab="local"') && tabsHtml.includes("本机库") && tabsHtml.includes('data-skill-tab="market"') && tabsHtml.includes("Skill 市场") && tabsHtml.includes('data-skill-tab="hosts"') && tabsHtml.includes("宿主") && tabsHtml.includes('data-skill-tab="archive"') && tabsHtml.includes("归档") && /primary[^>]*data-skill-tab="hosts"/.test(tabsHtml), tabsHtml.slice(0, 200));
    // 1.6.0-fixed-r2 T501：宿主 Skill 双视图渲染块抽到 gui/host-skill-view.js，前端宿主页断言合并检查 app.js 与该模块
    const hostUi = app + "\n" + readFileSync(join(HERE, "..", "gui", "host-skill-view.js"), "utf8");
    check("前端宿主页：懒加载缓存（loadHostSkills 15s + /api/host-skills）、6 宿主切换 data-host-tab、卡片 checkbox/全选/反选/已选 N、批量 hostBulkAct + /api/host-skills/action、导入本机/归档/排除同步/取消排除/安装本机技能、单卡 action 传 category 消歧", hostUi.includes("async function loadHostSkills(force)") && hostUi.includes('api("/api/host-skills")') && hostUi.includes("state.hostSkillsCache") && ["data-host-tab", "host-skill-check", "hostSelAll", "hostSelInv", "hostSelCount", "hostBulkAct", "hostBulkGo", "hostInstallSel", "hostInstallBtn", "data-category"].every((s) => hostUi.includes(s)) && hostUi.includes('api("/api/host-skills/action"') && ['data-host-act="import"', 'data-host-act="archive"', 'data-host-act="exclude"', 'data-host-act="unexclude"'].every((s) => hostUi.includes(s)) && hostUi.includes("renderSkillHostsTab") && hostUi.includes("category !== undefined") && hostUi.includes("b.dataset.category"));
    check("前端归档页：宿主归档 entries + 本机归档 retired + 未登记归档只读（unregistered）+ 批量唤出（restore/本机 unarchive）", app.includes("async function renderSkillArchiveTab") && app.includes("arch.unregistered") && app.includes("data-arch-restore") && app.includes("data-local-unarchive") && app.includes("archRestoreBatch") && app.includes("archSelAll") && app.includes("archSelInv") && app.includes("未登记归档") && app.includes("_archive/hosts/") && app.includes("_archive/global/"));
  }
} finally {
  try { child.kill(); } catch {}
  await sleep(200);
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(fail === 0 ? "HOST SKILLS OK" : "HOST SKILLS FAIL " + fail);
process.exitCode = fail ? 1 : 0;
