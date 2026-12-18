// T14/T15：陈旧进程判定 + 插件重载事件（纯函数与临时目录，不碰真实库/进程）。
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeStaleProcesses, appendReloadEvent, pluginMtime } from "../engine/runtime-guard.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const M = 1_800_000_000_000;
check("无陈旧进程", judgeStaleProcesses([{ pid: 1, name: "OpenCode", startedAt: M + 1000 }], M).ok === true);
const v = judgeStaleProcesses([{ pid: 1, name: "OpenCode", startedAt: M - 1000 }, { pid: 2, name: "opencode-cli", startedAt: M + 5 }], M);
check("识别陈旧进程", v.ok === false && v.stale.length === 1 && v.stale[0].pid === 1, JSON.stringify(v.stale));
check("空列表安全", judgeStaleProcesses([], M).ok === true && judgeStaleProcesses(null, M).ok === true);
check("无 mtime 不误判", judgeStaleProcesses([{ pid: 1, name: "x", startedAt: 1 }], 0).ok === true);
check("插件入口 mtime 可读", pluginMtime() > 0, String(pluginMtime()));

const dir = mkdtempSync(join(tmpdir(), "am-reload-"));
check("重载事件写入", appendReloadEvent(dir, { build: "1.4.8 整改", pid: 123 }) === true);
appendReloadEvent(dir, { build: "1.4.8 整改", pid: 124 });
const lines = readFileSync(join(dir, "plugin-reload.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
check("重载事件追加而非覆盖", lines.length === 2 && lines[1].pid === 124 && lines[0].build === "1.4.8 整改");

console.log(fail ? "RUNTIME GUARD FAIL(" + fail + ")" : "RUNTIME GUARD OK");
process.exit(fail ? 1 : 0);
