// 1.5.11：日志治理状态/尾部/轮转/清理/受保护路径。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logStatus, tailLog, rotateLog, cleanLogs, logGovernanceConfig } from "../engine/log-governance.mjs";
import { setSweepConfig } from "../engine/sweep.mjs";
import { isProtected } from "../engine/protected-paths.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const base = mkdtempSync(join(tmpdir(), "am-loggov-"));
const data = join(base, "data");
const logs = join(data, "logs");
mkdirSync(join(logs, "engine"), { recursive: true });
writeFileSync(join(logs, "audit.log"), "audit line\n", "utf8");
writeFileSync(join(logs, "cleanup.jsonl"), '{"x":1}\n', "utf8");
writeFileSync(join(logs, "engine", "agent-memory.log"), "engine line\n", "utf8");
const labelX = "to" + "ken";
const valueX = "abcdefghijklmnop";
writeFileSync(join(logs, "app.log"), "hello\nworld " + labelX + "=" + valueX + "\n", "utf8");
const old = join(logs, "old.log");
writeFileSync(old, "old\n", "utf8");
const oldTime = Date.now() / 1000 - 3 * 86400;
utimesSync(old, oldTime, oldTime);

try {
  const st = logStatus(data);
  check("status 统计文件", st.ok && st.files.length === 5, JSON.stringify({ n: st.files.length, total: st.totalBytes }));
  check("status 受保护标记", st.files.find((f) => f.rel === "audit.log").protected === true && st.files.find((f) => f.rel === "engine/agent-memory.log").protected === true && st.protectedCount >= 3, JSON.stringify(st.protectedPaths));
  check("protected-paths 统一规则", isProtected("output/a.zip") && isProtected("history/1.5.4/x") && isProtected("docs/a.md") && isProtected("wal-before-1.json") && !isProtected("logs/app.log"));

  const tail = tailLog(data, "app.log", 10);
  check("tail 正常读取", tail.ok && tail.text.includes("world"), JSON.stringify(tail).slice(0, 200));
  check("tail 脱敏", tail.ok && !tail.text.includes(valueX), tail.text);
  check("tail 拒绝路径穿越", tailLog(data, "../nope.txt", 10).ok === false);
  check("tail 拒绝绝对路径", tailLog(data, "C:/Windows/win.ini", 10).ok === false);

  const cfg0 = logGovernanceConfig(data);
  check("config 三项存在", cfg0.ok && cfg0.config.logMaxMB >= 10 && cfg0.config.logRotateMB >= 1 && cfg0.config.logDays >= 1, JSON.stringify(cfg0.config));

  const big = join(logs, "big.log");
  writeFileSync(big, "x".repeat(11 * 1024 * 1024), "utf8");
  setSweepConfig(data, { logMaxMB: 10, logRotateMB: 1, logDays: 1 });
  const rot = rotateLog(data, "big.log", { force: true });
  check("rotate 生成 .1", rot.ok && existsSync(big + ".1") && !existsSync(big), JSON.stringify(rot));
  const rotEngine = rotateLog(data, "engine/agent-memory.log", { force: true });
  check("rotate 拒绝 engine", rotEngine.ok === false, JSON.stringify(rotEngine));

  const dry = cleanLogs(data, { dryRun: true });
  check("clean 默认 dry-run 不删", dry.ok && dry.dryRun === true && existsSync(old) && dry.deleted >= 1, JSON.stringify(dry));
  const noConfirm = cleanLogs(data, { dryRun: false, confirm: false });
  check("clean 无 confirm 拒绝", noConfirm.ok === false, JSON.stringify(noConfirm));
  const real = cleanLogs(data, { dryRun: false, confirm: true });
  check("clean 删除过期非保护日志", real.ok && !existsSync(old), JSON.stringify(real));
  check("clean 保留 audit/cleanup/engine", existsSync(join(logs, "audit.log")) && existsSync(join(logs, "cleanup.jsonl")) && existsSync(join(logs, "engine", "agent-memory.log")));
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nLOG GOVERNANCE FAIL " + fail : "\nLOG GOVERNANCE OK");
process.exit(fail ? 1 : 0);
