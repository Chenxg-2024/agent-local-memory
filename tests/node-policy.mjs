// 1.5.11-fixed：系统 Node 优先 / 包内兜底 规则与静态契约。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isSupportedNodeVersion, chooseNodeMode, validateSystemNodeMarker, MIN_NODE_VERSION } from "../engine/node-resolve.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const read = (p) => readFileSync(join(process.cwd(), p), "utf8");

check("最低版本常量", MIN_NODE_VERSION === "22.5.0", MIN_NODE_VERSION);
check("Node 20 不支持", !isSupportedNodeVersion("20.19.0"));
check("Node 22.4 不支持", !isSupportedNodeVersion("22.4.9"));
check("Node 22.5 支持", isSupportedNodeVersion("22.5.0"));
check("Node 24 支持", isSupportedNodeVersion("v24.21.0"));

const sys = chooseNodeMode({ systemPath: "<local-path>", systemVersion: "24.1.0", bundledExists: true });
check("系统可用选 system", sys.mode === "system" && sys.nodePath === "<local-path>", JSON.stringify(sys));
const old = chooseNodeMode({ systemPath: "<local-path>", systemVersion: "22.4.0", bundledExists: true });
check("系统过旧回退 bundled", old.mode === "bundled", JSON.stringify(old));
const force = chooseNodeMode({ systemPath: "<local-path>", systemVersion: "24.1.0", bundledExists: true, forceBundled: true });
check("强制包内", force.mode === "bundled", JSON.stringify(force));
const none = chooseNodeMode({ systemPath: "", systemVersion: "", bundledExists: false });
check("两者皆无 -> none", none.mode === "none", JSON.stringify(none));

check("marker 合法", validateSystemNodeMarker({ mode: "system", path: "<local-path>", version: "24.1.0" }).ok === true);
check("marker 旧版本拒绝", validateSystemNodeMarker({ mode: "system", path: "<local-path>", version: "20.0.0" }).ok === false);

const manifest = JSON.parse(read("tools/install-manifest.json"));
check("manifest packageChecks 含 node.exe", (manifest.packageChecks || []).includes("runtime/win32-x64/node.exe"));
check("manifest runtimeChecks 不含 node.exe", !(manifest.runtimeChecks || []).some((x) => String(x).includes("node.exe")));

const winLauncher = read("memory.cmd");
check("包根 memory.cmd 系统优先", winLauncher.includes("process.versions.node") && winLauncher.includes("runtime\\win32-x64\\node.exe"));
const ps = readScript("../../scripts/install.ps1");
const sh = readScript("../../scripts/install.sh");
check("install.ps1 使用 node-run/marker", ps.includes("node-run.cmd") && ps.includes("system-node.json") && ps.includes("UseBundledNode"));
const iPend = ps.indexOf("node-auto-gate-pending.json");
const iP0 = ps.indexOf("p0-baseline apply");
check("install.ps1 先写新装 pending 标记再执行安装后检查（F1/R1 顺序）", iPend > 0 && iP0 > iPend, "pendingAt=" + iPend + " p0At=" + iP0);
check("install.sh 系统优先/回退", sh.includes("USING_SYSTEM_NODE") && sh.includes("system-node.json") && sh.includes("--bundled-node"));
check("change-gate 读取 marker", read("tools/change-gate.mjs").includes("validateSystemNodeMarker"));
check("selfcheck-package 读取 marker", read("tools/selfcheck-package.mjs").includes("validateSystemNodeMarker"));
check("doctor 运行期复验", read("engine/health.mjs").includes("system-node-unavailable"));

function readScript(rel) {
  try { return readFileSync(join(process.cwd(), rel), "utf8"); } catch { return ""; }
}

console.log(fail ? "\nNODE POLICY FAIL " + fail : "\nNODE POLICY OK");
process.exit(fail ? 1 : 0);
