// 全链路一致性检查：根文档 ↔ 工作副本 ↔ 解压包 ↔ 运行时安装目录 ↔ 各宿主已装 skill。
// 用法：node tools/full-consistency.mjs [packageDir] [expectedZipSha256] [runtimeDir] [--predeploy]
//   packageDir     解压后的交付包目录（含 CHANGELOG.md 等）；缺省跳过包内比对
//   expectedZipSha 实际 zip 的 SHA-256；缺省跳过 DELIVERY 记录核对
//   runtimeDir     运行时安装目录；缺省用本机标准安装路径
//   --predeploy    部署前模式：跳过“运行时↔工作副本”比较并标 SKIP（部署后必须去掉本参数重跑）
// 退出码：0=全部一致；1=存在差异。
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { repoRootOf, docsDirOf, findDoc, scriptsDirOf } from "../engine/project-paths.mjs";

const W = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = repoRootOf(W);
const DOCS = docsDirOf(W);
const argAfter = (name, def) => {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
// 位置参数：跳过 --flag 与其值（--home/--data-dir/--runtime/--zip/--package），兼容旧用法 [pkg] [zip] [runtimeDir] --predeploy。
const positional = [];
{
  const flagWithValue = new Set(["--home", "--data-dir", "--runtime", "--zip", "--package"]);
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (flagWithValue.has(a)) {
      i++;
      continue;
    }
    if (String(a).startsWith("--")) continue;
    positional.push(a);
  }
}
const posArg = (i) => positional[i - 2] || "";
const HOME = resolve(argAfter("home", homedir()));
const DATA_DIR = resolve(argAfter("data-dir", join(HOME, ".agent-memory")));
// 运行时目录默认从当前用户推导，不写死作者机器；可用第 3 个位置参数或 --runtime 覆盖。
const RT = posArg(4) || argAfter("runtime", "") || join(HOME, ".config", "opencode", "plugins", "agent-local-memory");
const PKG = posArg(2) ? resolve(posArg(2)) : "";
const EXPECT_ZIP = String(posArg(3) || argAfter("zip", "")).toUpperCase();
const PREDEPLOY = process.argv.includes("--predeploy");
const SKIP_RUNTIME = process.argv.includes("--skip-runtime");
// 1.6.0 F6：读 registry.hostState——已排除同步/已归档的托管 skill 对宿主比对列豁免（EXEMPT，不计 DIFF）。
let hostState = {};
try {
  const regFile = join(DATA_DIR, "skills", "registry.json");
  if (existsSync(regFile)) {
    const reg = JSON.parse(readFileSync(regFile, "utf8"));
    if (reg && reg.hostState && typeof reg.hostState === "object") hostState = reg.hostState;
  }
} catch {}
let exempt = 0;
const hostStateOf = (hostKey) => {
  const hn = String(hostKey).startsWith("loomy") ? "loomy" : String(hostKey);
  const cur = hostState[hn] && typeof hostState[hn] === "object" ? hostState[hn] : {};
  const excluded = Array.isArray(cur.excluded) ? cur.excluded : [];
  const archived = cur.archived && typeof cur.archived === "object" ? cur.archived : {};
  return { excluded, archived };
};
const META = JSON.parse(readFileSync(join(W, "project-meta.json"), "utf8"));
const DELIVERY_DOC = String(META.version) + "-DELIVERY.md";

// 1.5.2：构建串由 repack/安装器注入，源码是 dev；比较 local-memory.ts 时忽略构建串行，只比 P0 代码。
const consistentContent = (p) => {
  const text = readFileSync(p, "utf8");
  return /local-memory\.ts$/.test(p) ? text.replace(/PLUGIN_BUILD\s*=\s*"[^"]*"/, 'PLUGIN_BUILD = "X"') : text;
};
const sha = (p) => createHash("sha256").update(consistentContent(p)).digest("hex").slice(0, 16);
let bad = 0;
let skipped = 0;
const cmp = (name, paths) => {
  const present = paths.filter((p) => existsSync(p));
  if (!present.length) {
    skipped++;
    console.log("SKIP  " + name + "（文件不存在）");
    return;
  }
  const hashes = paths.map((p) => (existsSync(p) ? sha(p) : "MISSING"));
  const same = new Set(hashes).size === 1 && hashes[0] !== "MISSING";
  if (!same) bad++;
  console.log((same ? "SAME" : "DIFF") + "  " + name + "  " + hashes.join(" == "));
};

const accept = [findDoc(W, "REVIEW-" + String(META.version) + ".md")];
if (PKG) accept.push(join(PKG, "REVIEW-" + String(META.version) + ".md"));
cmp("REVIEW 工作副本" + (PKG ? "↔包" : ""), accept);
cmp("BLUEPRINT 工作副本" + (PKG ? "↔包" : ""), [findDoc(W, "BLUEPRINT.md"), ...(PKG ? [join(PKG, "BLUEPRINT.md")] : [])]);
for (const file of ["CHANGELOG.md", "README.md", "BLUEPRINT.md", "VERSIONING.md"]) {
  cmp(file + " 工作副本↔包", PKG ? [findDoc(W, file), join(PKG, file)] : [findDoc(W, file)]);
}
cmp("SKILL(project-blueprint) 工作副本↔包", PKG ? [join(W, "skills/project-blueprint/SKILL.md"), join(PKG, "skills/project-blueprint/SKILL.md")] : [join(W, "skills/project-blueprint/SKILL.md")]);
cmp("SKILL(journal) 工作副本↔包", PKG ? [join(W, "skills/agent-local-memory-journal/SKILL.md"), join(PKG, "skills/agent-local-memory-journal/SKILL.md")] : [join(W, "skills/agent-local-memory-journal/SKILL.md")]);
for (const f of ["local-memory.ts", "engine/shard.mjs", "engine/memory-engine.mjs", "engine/gui-server.mjs", "engine/length-standard.mjs", "engine/habits.mjs", "gui/app.js", "tests/run-all.mjs", "tools/full-consistency.mjs"]) {
  cmp(f + " 工作副本↔包", PKG ? [join(W, f), join(PKG, f)] : [join(W, f)]);
}
for (const f of ["install.ps1", "install.sh"]) {
  const src = join(scriptsDirOf(W), f);
  cmp(f + " 源码↔包", PKG ? [src, join(PKG, f)] : [src]);
}
if (!PKG) {
  skipped++;
  console.log("SKIP  包内比对（未传 packageDir）");
}

// 运行时安装目录（--predeploy 时跳过：部署前运行时必然是旧版）
if (PREDEPLOY || SKIP_RUNTIME) {
  skipped++;
  console.log(
    "SKIP  运行时安装目录（" + (PREDEPLOY ? "--predeploy：待部署；部署后去掉本参数重跑" : "--skip-runtime：仅宿主豁免校验") + "）",
  );
} else {
  cmp("CHANGELOG 运行时↔工作副本", [join(RT, "CHANGELOG.md"), findDoc(W, "CHANGELOG.md")]);
  cmp("BLUEPRINT 运行时↔工作副本", [join(RT, "BLUEPRINT.md"), findDoc(W, "BLUEPRINT.md")]);
  cmp("install.ps1 运行时↔工作副本", [join(RT, "install.ps1"), join(scriptsDirOf(W), "install.ps1")]);
  cmp("gui/app.js 运行时↔工作副本", [join(RT, "gui/app.js"), join(W, "gui/app.js")]);
  for (const s of ["agent-local-memory-journal", "project-governance"]) {
    cmp("运行时插件skills " + s + " ↔ 工作副本", [join(RT, "skills", s, "SKILL.md"), join(W, "skills", s, "SKILL.md")]);
    cmp("薄启动器 " + s + " 运行时↔工作副本", [join(RT, "skills", s, "bin", "governance.mjs"), join(W, "skills", s, "bin", "governance.mjs")]);
  }

  }
  if (!PREDEPLOY) {
  // 各宿主已装 skill（存在才比；含中文分类目录副本）。
  // 路径从当前用户推导；Loomy 根目录带随机 id，用扫描而非写死。
  const hosts = {
    opencode: join(HOME, ".config", "opencode", "skills"),
    codex: join(HOME, ".codex", "skills"),
    hermes: join(HOME, ".hermes", "skills", "productivity"),
    pi: join(HOME, ".pi", "agent", "skills"),
    workbuddy: join(HOME, ".workbuddy", "skills"),
  };
  // 1.6.0 F6：临时 HOME 沙盘不扫描真实公共 Loomy 目录（仅真实 HOME 才扫，与 engine/skills.mjs 一致）。
  const isRealHome = resolve(HOME).toLowerCase() === resolve(homedir()).toLowerCase();
  if (isRealHome) {
    for (const root of [join("<local-path>")]) {
      try {
        for (const e of readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          const p = join(root, e.name, "opencode", "skills");
          if (existsSync(p)) hosts["loomy-" + e.name] = p;
        }
      } catch {}
    }
  }
  const cn = "记忆与蒸馏";
  const nodeExe = process.platform === "win32"
    ? join(RT, "runtime", "win32-x64", "node.exe")
    : join(RT, "runtime", process.arch === "arm64" ? "linux-arm64" : "linux-x64", "node");
  const govEntry = join(HOME, ".agent-memory", "bin", process.platform === "win32" ? "governance.cmd" : "governance");
  const shaText = (t) => createHash("sha256").update(String(t), "utf8").digest("hex").slice(0, 16);
  // 1.5.7：sync 会向宿主 SKILL.md 注入 alm-managed/alm-id/alm-version/alm-source，比较前统一剥离。
  const stripAlm = (t) =>
    String(t || "")
      .split(/\r?\n/)
      .filter((l) => !/^alm-(managed|id|version|source):/.test(l))
      .join("\n");
  const expectedSkillHash = (s) => {
    const src = stripAlm(
      readFileSync(join(W, "skills", s, "SKILL.md"), "utf8")
        .split("{包目录}").join(RT)
        .split("{RUNTIME}").join(RT)
        .split("{NODE}").join(nodeExe)
        .split("{GOVERNANCE}").join(govEntry),
    );
    return shaText(src);
  };
  for (const [h, p] of Object.entries(hosts)) {
    for (const s of ["agent-local-memory-journal", "project-governance"]) {
      const hsState = hostStateOf(h);
      const hsExcluded = hsState.excluded.includes(s);
      const hsArchived = !!hsState.archived[s];
      const presentFiles = [join(p, s), join(p, cn, s)].map((d) => join(d, "SKILL.md")).filter((f) => existsSync(f));
      if (hsExcluded) {
        exempt++;
        console.log("EXEMPT  已装 " + s + " " + h + "（hostState 排除）  " + (presentFiles.length ? sha(presentFiles[0]) : "absent"));
        continue;
      }
      if (hsArchived && presentFiles.length === 0) {
        exempt++;
        console.log("EXEMPT  已装 " + s + " " + h + "（hostState 归档·宿主无副本）  absent");
        continue;
      }
      // P2-7：archived 但宿主仍有副本时不豁免，继续比对（不同判 DIFF；相同则 SAME）。
      for (const dir of [join(p, s), join(p, cn, s)]) {
        const f = join(dir, "SKILL.md");
        if (!existsSync(f)) continue;
        const same = shaText(stripAlm(readFileSync(f, "utf8"))) === expectedSkillHash(s);
        if (!same) bad++;
        console.log((same ? "SAME" : "DIFF") + "  已装 " + s + " " + h + " ↔ 工作副本（注入归一化）  " + sha(f) + " == " + expectedSkillHash(s));
      }
    }
  }
}

// 当前版本的交付记录：根目录任一 *DELIVERY*.md 里出现实际包哈希即可（兼容旧包记录并存）
if (EXPECT_ZIP) {
  let found = "";
  try {
    for (const name of readdirSync(DOCS).filter((f) => /DELIVERY.*\.md$/i.test(f))) {
      try {
        if (readFileSync(join(DOCS, name), "utf8").toUpperCase().includes(EXPECT_ZIP)) {
          found = name;
          break;
        }
      } catch {}
    }
  } catch {}
  const ok = !!found;
  if (!ok) bad++;
  console.log((ok ? "SAME" : "DIFF") + "  DELIVERY 记录（" + (found || "未找到") + "）与实际一致（" + EXPECT_ZIP.slice(0, 16) + "…）");
} else {
  skipped++;
  console.log("SKIP  包哈希记录核对（未传 expectedZipSha256）");
}

console.log(
  bad === 0
    ? "ALL CONSISTENT" + (skipped || exempt ? "（" + (skipped ? "跳过 " + skipped + " 项" : "") + (skipped && exempt ? "，" : "") + (exempt ? "豁免 " + exempt + " 项" : "") + "）" : "")
    : "INCONSISTENT count=" + bad,
);
process.exit(bad ? 1 : 0);
