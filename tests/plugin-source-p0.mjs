// 1.4.7 回归：插件入口必须包含 P0 system 注入代码，且安装副本与包内根文件一致。
// 背景：包内 plugins/agent-local-memory/local-memory.ts 旧副本曾覆盖根文件，导致 P0 完全不注入。
import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const rootEntry = join(root, "local-memory.ts");
const nestedEntry = join(root, "plugins", "agent-local-memory", "local-memory.ts");
const installedEntry = join(homedir(), ".config", "opencode", "plugins", "agent-local-memory", "local-memory.ts");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const versionOf = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, "project-meta.json"), "utf8")).version;
  } catch {
    return "";
  }
};

check("根 local-memory.ts 存在", existsSync(rootEntry));
const rootText = readFileSync(rootEntry, "utf8");
check("根文件含 P0 marker", rootText.includes("[agent-memory-p0-rules]"));
check("根文件走 system 通道注入（applySystemBlock）", rootText.includes("applySystemBlock(event.system, marker, ruleText)"));
check("根文件不再改写 messages 前缀（无 unshift/prepend 注入）", !rootText.includes("event.messages.unshift") && !/prependTextToMessage\(last/.test(rootText));
check("根文件有 P0 注入日志", rootText.includes("P0 铁律注入 system"));
check("根文件有 build 标识", rootText.includes("PLUGIN_BUILD"));
check("安装器扫描重复插件", readFileSync(join(scriptsDirOf(root), "install.ps1"), "utf8").includes("Disable-DuplicatePlugins"));
check("根文件有历史注入去重", rootText.includes("seenThemes"));
check("根文件过滤测试探针", rootText.includes("ZEBRA-") && rootText.includes("PITEST"));
check("根文件不是旧小文件", statSync(rootEntry).size > 160000, statSync(rootEntry).size + " bytes");

if (existsSync(nestedEntry)) {
  check("包内嵌套副本与根文件一致", sha(nestedEntry) === sha(rootEntry), sha(nestedEntry).slice(0, 12));
} else {
  console.log("SKIP 包内没有 plugins 嵌套副本");
}

if (existsSync(installedEntry)) {
  const text = readFileSync(installedEntry, "utf8");
  check("已安装插件含 P0 marker", text.includes("[agent-memory-p0-rules]"));
  check("已安装插件走 system 通道注入", text.includes("applySystemBlock(event.system, marker, ruleText)"));
  check("已安装插件不再改写 messages 前缀", !text.includes("event.messages.unshift") && !/prependTextToMessage\(last/.test(text));
  const installedBuild = (readFileSync(installedEntry, "utf8").match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
  const rootBuild = (readFileSync(rootEntry, "utf8").match(/PLUGIN_BUILD\s*=\s*"([^"]+)"/) || [])[1] || "";
  if (installedBuild && rootBuild && installedBuild !== rootBuild) {
    console.log(`SKIP 已安装插件构建串 ${installedBuild} ≠ 工作副本 ${rootBuild}（待部署；部署时由 full-consistency 强制一致）`);
  } else {
    check("已安装插件与根文件一致", sha(installedEntry) === sha(rootEntry), sha(installedEntry).slice(0, 12));
  }
  check("已安装插件不是旧小文件", statSync(installedEntry).size > 160000, statSync(installedEntry).size + " bytes");
} else {
  console.log("SKIP 本机未安装 OpenCode 插件");
}

console.log(fail ? `PLUGIN SOURCE P0 FAIL ${fail}` : "PLUGIN SOURCE P0 OK");
process.exit(fail ? 1 : 0);
