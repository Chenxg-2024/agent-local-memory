// 1.5.14-fixed r3（U-37）：安装后状态一致性自动检查。
// 用法：
//   node tools/install-postcheck.mjs [--home <HomeRoot>] [--runtime <RuntimeDir>] [--port 8784] [--skip-health] [--json]
// 判据（UPGRADE-SPEC U-37）：
//   - 三处 runtime.json（<runtime>/runtime.json、<home>/.config/agent-local-memory/runtime.json、<home>/.agent-memory/runtime.json）
//     的 version 与 releaseLabel 一致；指针 path 存在且指向 <runtime>；
//   - 运行时根含 install.cmd / install.sh；project-meta.json 可读；
//   - WorkBuddy plugin.json 仅在存在（已装 WorkBuddy）时要求 version=当前 version；
//   - install-state.json：成功→absent；存在时必须是 WAL 失败状态（status=data-repair-needed + releaseLabel/version/runtime 正确）；
//   - /health：GUI 运行中时 name=agent-memory 且 version=当前 version；未启动→skip（不判 FAIL）。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (name, def = "") => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const jsonOut = has("--json");
const home = resolve(opt("--home", homedir()));
const runtime = resolve(opt("--runtime", join(home, ".config", "opencode", "plugins", "agent-local-memory")));
const port = Number(opt("--port", "8784")) || 8784;
const skipHealth = has("--skip-health");

const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const readJson = (p) => {
  try {
    let txt = readFileSync(p, "utf8");
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    return JSON.parse(txt);
  } catch { return null; }
};
const checks = [];
const add = (name, ok, detail = "", blocking = true) => {
  checks.push({ name, ok: !!ok, detail: String(detail), blocking: !!blocking });
};

const metaPath = join(runtime, "project-meta.json");
const meta = readJson(metaPath);
const version = String((meta && meta.version) || "");
const label = String((meta && meta.releaseLabel) || version);
add("运行时 project-meta.json 可读", !!meta && !!version, metaPath, true);

const expectPtr = (labelName, file) => {
  const j = readJson(file);
  if (!j) return add(labelName, false, file + " 缺失或损坏");
  const okV = String(j.version || "") === version;
  const okL = String(j.releaseLabel || "") === label;
  const okP = !!j.path && existsSync(j.path) && norm(j.path) === norm(runtime);
  add(labelName, okV && okL && okP, "version=" + j.version + " releaseLabel=" + j.releaseLabel + " path=" + j.path + " (期望 " + version + "/" + label + ")");
};
expectPtr("指针 <runtime>/runtime.json", join(runtime, "runtime.json"));
expectPtr("指针 ~/.config/agent-local-memory/runtime.json", join(home, ".config", "agent-local-memory", "runtime.json"));
expectPtr("指针 ~/.agent-memory/runtime.json", join(home, ".agent-memory", "runtime.json"));

// 1.6.0 修复轮 D9：buildTag / packageSha256 辨识（与 DELIVERY 记录值比对；旧包无 buildTag 时 skip 非阻断）。
const runtimeJsons = [
  { name: "<runtime>", j: readJson(join(runtime, "runtime.json")) },
  { name: "~/.config", j: readJson(join(home, ".config", "agent-local-memory", "runtime.json")) },
  { name: "~/.agent-memory", j: readJson(join(home, ".agent-memory", "runtime.json")) },
];
const metaBuildTag = String((meta && meta.buildTag) || "");
if (metaBuildTag) {
  const tagsOk = runtimeJsons.every((x) => x.j && String(x.j.buildTag || "") === metaBuildTag);
  add("buildTag 标识（三处 runtime.json）", tagsOk, "期望 " + metaBuildTag + "；实际 " + runtimeJsons.map((x) => x.name + "=" + String((x.j && x.j.buildTag) || "")).join(" "));
} else {
  add("buildTag 标识", true, "skip（project-meta 无 buildTag：旧包）", false);
}
let expectedSha = String(opt("--expected-sha", "")).trim().toLowerCase();
let deliverySrc = "--expected-sha";
if (!expectedSha) {
  const here = dirname(fileURLToPath(import.meta.url));
  const delivCandidates = [resolve(here, "..", "..", "..", "docs", version + "-DELIVERY.md"), resolve(here, "..", "..", "docs", version + "-DELIVERY.md")];
  const delivFile = delivCandidates.find((p) => existsSync(p)) || "";
  if (delivFile) {
    try {
      const txt = readFileSync(delivFile, "utf8");
      const block = (txt.match(/<!-- DOC-NUMBERS:BEGIN -->([\s\S]*?)<!-- DOC-NUMBERS:END -->/) || [])[1] || "";
      const m = block.match(/交付包[\s\S]*?SHA-256\s*`([0-9a-f]{64})`/i) || txt.match(/交付包[^\n]*SHA-256\s*`?([0-9a-f]{64})`?/i);
      if (m) {
        expectedSha = m[1].toLowerCase();
        deliverySrc = delivFile;
      }
    } catch {}
  }
}
const runtimeShas = runtimeJsons.map((x) => String((x.j && x.j.packageSha256) || "").toLowerCase());
if (expectedSha && metaBuildTag) {
  add("packageSha256 与 DELIVERY 记录一致", runtimeShas.every((s) => s === expectedSha), "期望 " + expectedSha.slice(0, 16) + "…（" + deliverySrc + "）；实际 " + runtimeJsons.map((x, i) => x.name + "=" + (runtimeShas[i] ? runtimeShas[i].slice(0, 16) + "…" : "(空)")).join(" "));
} else if (runtimeShas.some(Boolean)) {
  add("packageSha256（无期望值可比对）", true, "runtime 有 packageSha256，DELIVERY/参数无期望 SHA：skip", false);
} else {
  add("packageSha256", true, "skip（未记录）", false);
}

add("运行时含 install.cmd", existsSync(join(runtime, "install.cmd")), join(runtime, "install.cmd"));
add("运行时含 install.sh", existsSync(join(runtime, "install.sh")), join(runtime, "install.sh"));

// WorkBuddy plugin.json：仅已安装时检查。
const wbPlugin = join(home, ".workbuddy", "plugins", "agent-local-memory", ".codebuddy-plugin", "plugin.json");
if (existsSync(wbPlugin)) {
  const wj = readJson(wbPlugin);
  add("WorkBuddy plugin.json version", !!wj && String(wj.version || "") === version, "version=" + (wj && wj.version) + " 期望 " + version);
}

// install-state：成功 absent；存在则必须是 WAL 失败契约。
const statePath = join(home, ".agent-memory", "install-state.json");
if (existsSync(statePath)) {
  const sj = readJson(statePath);
  const okState =
    !!sj &&
    String(sj.status || "") === "data-repair-needed" &&
    String(sj.version || "") === version &&
    String(sj.releaseLabel || "") === label &&
    (!sj.runtime || norm(sj.runtime) === norm(runtime));
  add("install-state WAL 失败契约", okState, JSON.stringify(sj && { status: sj.status, version: sj.version, releaseLabel: sj.releaseLabel, runtime: sj.runtime }));
} else {
  add("install-state 已清理（absent）", true, "absent");
}

async function healthCheck() {
  if (skipHealth) {
    add("/health", true, "skip（--skip-health）", false);
    return;
  }
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    if (j && j.name === "agent-memory") {
      add("/health version", String(j.version || "") === version, "name=" + j.name + " version=" + j.version + " 期望 " + version);
    } else {
      add("/health", true, "端口有响应但不是 agent-memory（skip，不判 FAIL）", false);
    }
  } catch {
    add("/health", true, "GUI 未启动/不可达（skip，不判 FAIL）", false);
  }
}
await healthCheck();

const failed = checks.filter((c) => c.blocking && !c.ok);
const ok = failed.length === 0;
if (jsonOut) console.log(JSON.stringify({ ok, home, runtime, checks }, null, 2));
else {
  for (const c of checks) console.log((c.ok ? "PASS  " : "FAIL  ") + c.name + (c.detail ? "  :: " + c.detail : ""));
  console.log(ok ? "INSTALL POSTCHECK OK(" + checks.length + ")" : "INSTALL POSTCHECK FAIL(" + failed.length + ")");
}
process.exit(ok ? 0 : 1);
