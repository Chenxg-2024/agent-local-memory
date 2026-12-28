// 1.5.14-fixed r3（U-37）install-postcheck 回归（临时 HomeRoot/Runtime 夹具，--skip-health，不碰真实安装）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tool = join(here, "..", "tools", "install-postcheck.mjs");
const V = "1.5.14";
const L = "1.5.14-fixed-r2";
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 240) : ""));
  if (!ok) fail++;
};
const dir = mkdtempSync(join(tmpdir(), "am-postcheck-"));
const home = join(dir, "home");
const rt = join(home, ".config", "opencode", "plugins", "agent-local-memory");
const w = (p, obj) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2), "utf8"); };
const run = () => {
  const r = spawnSync(process.execPath, [tool, "--home", home, "--runtime", rt, "--skip-health", "--json"], { encoding: "utf8", timeout: 60000 });
  let j = null;
  try { j = JSON.parse(String(r.stdout || "")); } catch {}
  return { code: r.status, j, out: String(r.stdout || "") + String(r.stderr || "") };
};
const failedNames = (j) => ((j && j.checks) || []).filter((c) => c.blocking && !c.ok).map((c) => c.name);
try {
  w(join(rt, "project-meta.json"), { version: V, releaseLabel: L });
  w(join(rt, "install.cmd"), "dummy");
  w(join(rt, "install.sh"), "dummy");
  const ptr = { version: V, releaseLabel: L, path: rt };
  w(join(rt, "runtime.json"), ptr);
  w(join(home, ".config", "agent-local-memory", "runtime.json"), ptr);
  w(join(home, ".agent-memory", "runtime.json"), ptr);
  const ok0 = run();
  check("正常夹具通过（三处指针/install.cmd/install.sh/install-state absent）", ok0.code === 0 && ok0.j && ok0.j.ok === true, failedNames(ok0.j).join(","));

  // 负例 1：~/.agent-memory/runtime.json 缺 releaseLabel
  w(join(home, ".agent-memory", "runtime.json"), { version: V, path: rt });
  const bad1 = run();
  check("指针缺 releaseLabel 判 FAIL", bad1.code !== 0 && failedNames(bad1.j).some((n) => n.includes(".agent-memory")), failedNames(bad1.j).join(","));
  w(join(home, ".agent-memory", "runtime.json"), ptr);

  // 负例 2：WorkBuddy plugin.json version 不匹配（已安装时）
  const pj = join(home, ".workbuddy", "plugins", "agent-local-memory", ".codebuddy-plugin", "plugin.json");
  w(pj, { name: "agent-local-memory", version: "1.5.13" });
  const bad2 = run();
  check("WorkBuddy plugin.json version 不匹配判 FAIL", bad2.code !== 0 && failedNames(bad2.j).some((n) => n.includes("WorkBuddy plugin.json")), failedNames(bad2.j).join(","));
  w(pj, { name: "agent-local-memory", version: V });
  check("WorkBuddy plugin.json version 修正后通过", run().code === 0, "");

  // 正例：WAL 失败契约 install-state（data-repair-needed + releaseLabel/version/runtime）
  const sp = join(home, ".agent-memory", "install-state.json");
  w(sp, { version: V, releaseLabel: L, status: "data-repair-needed", reason: "x", runtime: rt });
  const okWal = run();
  check("install-state WAL 失败契约正例通过", okWal.code === 0 && okWal.j && okWal.j.ok === true, failedNames(okWal.j).join(","));
  // 负例 3：install-state 字符串漂移（status 错）
  w(sp, { version: V, releaseLabel: L, status: "ok", runtime: rt });
  const bad3 = run();
  check("install-state status 字符串漂移判 FAIL", bad3.code !== 0 && failedNames(bad3.j).some((n) => n.includes("install-state")), failedNames(bad3.j).join(","));
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nINSTALL POSTCHECK TEST FAIL " + fail : "\nINSTALL POSTCHECK TEST OK");
process.exit(fail ? 1 : 0);
