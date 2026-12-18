// 端到端 hook 注入实测：直接调用 codex/workbuddy 共用的 hook 启动器，
// 用已知记忆查询检查 additionalContext 是否命中预期条目、闲聊是否不注入。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 默认为当前用户，可用参数覆盖；不写死作者机器。
const HOME = process.argv[2] || homedir();
const LAUNCHER = join(HOME, ".agent-memory", "bin", "hook-launcher.mjs");
const NODE = join(HOME, ".config", "opencode", "plugins", "agent-local-memory", "runtime", "win32-x64", "node.exe");
const CWD = process.argv[3] || process.cwd();

if (!existsSync(LAUNCHER)) {
  console.log("缺少 hook 启动器: " + LAUNCHER);
  process.exit(2);
}
const pointer = JSON.parse(readFileSync(HOME + "/.agent-memory/runtime.json", "utf8"));
const root = String(pointer.path || "");
console.log("runtime.json -> " + root);
console.log("运行时存在=" + existsSync(root + "/engine/hook-bridge.mjs"));

const cases = [
  { q: "评审报告 写法 是什么", want: ["评审", "报告"], name: "相关查询1" },
  { q: "先报问题点 是什么意思", want: ["先报问题点"], name: "相关查询2" },
  { q: "今晚吃什么比较好", want: [], name: "无关查询" },
];

let pass = 0;
for (const c of cases) {
  const r = spawnSync(NODE, [LAUNCHER, "--host", "codex", "--auto-embed"], {
    input: JSON.stringify({ prompt: c.q, cwd: CWD, session_id: "e2e-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) }),
    encoding: "utf8",
    timeout: 90000,
    windowsHide: true,
  });
  let ctx = "";
  try {
    const j = JSON.parse(String(r.stdout || "{}"));
    ctx = String((j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || "");
  } catch {}
  const hit = c.want.length ? c.want.every((w) => ctx.includes(w)) : true;
  // 历史条目行形如 "- [项目] ..." / "- [全局] ..."；无关查询应只有铁律行、没有历史条目。
  const hasHistory = /-\s*\[(项目|全局|会话)\]/.test(ctx);
  const ok = c.want.length ? hit && hasHistory : !hasHistory;
  if (ok) pass++;
  console.log(
    (ok ? "PASS  " : "FAIL  ") +
      c.name +
      "  q=" + c.q +
      "  注入字符=" + ctx.length +
      "  预览=" + JSON.stringify(ctx.slice(0, 80)),
  );
}
console.log("\n端到端注入准确率=" + ((pass / cases.length) * 100).toFixed(1) + "%（" + pass + "/" + cases.length + "）");
process.exit(pass === cases.length ? 0 : 1);
