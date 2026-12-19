// hook-bridge：UserPromptSubmit 注入 + 自动写入 + 失败不阻塞
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemory } from "../engine/memory-engine.mjs";
import { defaultLogDir } from "../engine/log.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dataDir = mkdtempSync(join(tmpdir(), "am-hook-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-hook-proj-"));
const bridge = fileURLToPath(new URL("../engine/hook-bridge.mjs", import.meta.url));
const mem = openMemory({ projectDir, dataDir });
await mem.config({ apply: { autoCapture: "prompt" } });
await mem.add({ text: "发布代号 RELEASE ZEBRA 是 8842，必须使用 pnpm 构建", kind: "fact" });
await mem.add({ text: "铁律：所有回复必须使用中文", kind: "fact", scope: "global", tags: ["iron"] });

function run(event) {
  const r = spawnSync(process.execPath, [bridge, "--data-dir", dataDir], {
    input: JSON.stringify(event),
    encoding: "utf8",
    timeout: 20000,
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

const before = (await mem.stats()).projectCount;
const r1 = run({ prompt: "RELEASE ZEBRA 的发布代号是多少", cwd: projectDir });
let out = null;
try {
  out = JSON.parse(r1.stdout.trim());
} catch {
  out = null;
}
check("bridge 退出码 0", r1.code === 0, String(r1.code) + " " + r1.stderr.slice(0, 80));
check("输出 JSON 且 continue=true", out && out.continue === true, r1.stdout.slice(0, 80));
check("注入内容包含命中", out && out.hookSpecificOutput && /RELEASE ZEBRA/.test(out.hookSpecificOutput.additionalContext), out && out.hookSpecificOutput && out.hookSpecificOutput.additionalContext.slice(0, 100));

const after = (await mem.stats()).projectCount;
check("自动写入用户 prompt", after === before + 1, `before=${before} after=${after}`);

const r2 = run({ prompt: "第二个问题：备份目录在哪", cwd: projectDir });
let out2 = null;
try {
  out2 = JSON.parse(r2.stdout.trim());
} catch {
  out2 = null;
}
check("无命中也返回 continue", r2.code === 0 && out2 && out2.continue === true, r2.stdout.slice(0, 80));
check("无命中也有铁律注入", out2 && out2.hookSpecificOutput && /铁律/.test(out2.hookSpecificOutput.additionalContext), out2 && out2.hookSpecificOutput && out2.hookSpecificOutput.additionalContext.slice(0, 80));

// 预算与短 prompt：注入总长受 contextBudget 限制；寒暄不写库。
await mem.config({ apply: { contextBudget: 1000, contextMaxItems: 1 } });
await mem.add({ text: "超长铁律 " + "X".repeat(3000), kind: "fact", scope: "global", tags: ["iron"] });
const budgetRun = run({ prompt: "RELEASE ZEBRA 预算检查", cwd: projectDir });
let budgetOut = null;
try { budgetOut = JSON.parse(budgetRun.stdout.trim()); } catch {}
const ctxText = (budgetOut && budgetOut.hookSpecificOutput && budgetOut.hookSpecificOutput.additionalContext) || "";
check("hook 注入受 contextBudget 限制", ctxText.length <= 1060, "len=" + ctxText.length);

const beforeShort = (await mem.stats()).projectCount;
run({ prompt: "ok", cwd: projectDir });
const afterShort = (await mem.stats()).projectCount;
check("短 prompt 不写库", afterShort === beforeShort, `before=${beforeShort} after=${afterShort}`);

// R3：--auto-embed 只起后台补向量，不阻塞 hook 返回
const embData = mkdtempSync(join(tmpdir(), "am-hook-emb-data-"));
const embProj = mkdtempSync(join(tmpdir(), "am-hook-emb-proj-"));
const embMem = openMemory({ projectDir: embProj, dataDir: embData });
await embMem.config({ apply: { autoCapture: "prompt" } });
embMem.flush();
const embRun = spawnSync(process.execPath, [bridge, "--data-dir", embData, "--auto-embed"], {
  input: JSON.stringify({ prompt: "后台补向量测试 AUTO EMBED 7788", cwd: embProj }),
  encoding: "utf8",
  timeout: 20000,
});
check(
  "auto-embed 不阻塞 hook 且写入限流戳",
  embRun.status === 0 && existsSync(join(embData, "vec-backfill.stamp")),
  "code=" + embRun.status + " stamp=" + existsSync(join(embData, "vec-backfill.stamp")),
);

// 1.5.12 P0：事件缺 cwd / cwd 不存在 → 记录 WARN 并跳过项目域读写（不回退 process.cwd）；--project 可显式指定。
const missData = mkdtempSync(join(tmpdir(), "am-hook-miss-"));
const missProj = mkdtempSync(join(tmpdir(), "am-hook-missproj-"));
const missMem = openMemory({ projectDir: missProj, dataDir: missData });
await missMem.config({ apply: { autoCapture: "prompt" } });
await missMem.add({ text: "目录缺失测试：已有项目事实不应被触发写入", kind: "fact" });
missMem.flush();
const missBefore = (await missMem.stats()).projectCount;
const missRun = spawnSync(process.execPath, [bridge, "--data-dir", missData], {
  input: JSON.stringify({ prompt: "没有目录的事件：应跳过项目域读写而不是写进宿主安装目录" }),
  encoding: "utf8",
  timeout: 20000,
});
let missOut = null;
try { missOut = JSON.parse(missRun.stdout.trim()); } catch {}
check("缺 cwd：退出码 0 且仅输出 continue", missRun.status === 0 && missOut && missOut.continue === true && !missOut.hookSpecificOutput, missRun.stdout.slice(0, 100));
const missMem2 = openMemory({ projectDir: missProj, dataDir: missData });
const missAfter = (await missMem2.stats()).projectCount;
check("缺 cwd：不写任何项目记录", missAfter === missBefore, `before=${missBefore} after=${missAfter}`);
const badCwdRun = spawnSync(process.execPath, [bridge, "--data-dir", missData], {
  input: JSON.stringify({ prompt: "不存在目录的事件：应跳过项目域读写", cwd: join(missData, "no-such-dir") }),
  encoding: "utf8",
  timeout: 20000,
});
let badCwdOut = null;
try { badCwdOut = JSON.parse(badCwdRun.stdout.trim()); } catch {}
const missMem3 = openMemory({ projectDir: missProj, dataDir: missData });
check("cwd 不存在：同样跳过且不写记录", badCwdRun.status === 0 && badCwdOut && badCwdOut.continue === true && (await missMem3.stats()).projectCount === missBefore, badCwdRun.stdout.slice(0, 80));
const missLog = join(defaultLogDir(), "agent-memory.log");
check("缺 cwd：日志记 hook.cwd-missing WARN", existsSync(missLog) && readFileSync(missLog, "utf8").includes("hook.cwd-missing"), missLog);
const explicitProj = mkdtempSync(join(tmpdir(), "am-hook-explicit-"));
const explicitRun = spawnSync(process.execPath, [bridge, "--data-dir", missData, "--project", explicitProj], {
  input: JSON.stringify({ prompt: "显式项目参数测试：事件没有 cwd 也要写进 --project 指定的桶" }),
  encoding: "utf8",
  timeout: 20000,
});
const explicitMem = openMemory({ projectDir: explicitProj, dataDir: missData });
const explicitSt = await explicitMem.stats();
check("缺 cwd 但 --project 有效：写入指定项目桶", explicitRun.status === 0 && explicitSt.projectCount === 1, JSON.stringify({ code: explicitRun.status, n: explicitSt.projectCount, err: explicitRun.stderr.slice(0, 80) }));

mem.flush();
console.log(fail === 0 ? "\nHOOK OK" : "\nHOOK FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);