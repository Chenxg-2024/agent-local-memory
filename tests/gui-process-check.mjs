// 1.5.14-fixed r3（U-35）gui-process-check 判定回归（纯函数 fixtures，不依赖本机进程/不杀进程）。
import { evaluateProcesses } from "../tools/gui-process-check.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + String(detail).slice(0, 220) : ""));
  if (!ok) fail++;
};
const home = "C:\\Users\\Tester";
const realRoot = "<local-path>";
const otherRoot = "<local-path>";
const gw = (pid) => ({ pid, ppid: 1, name: "alm-gateway.exe", cmd: '"C:\\bin\\alm-gateway.exe" --host 127.0.0.1 --port 8784 --backend-port 50000 --data-dir ' + realRoot });
const be = (pid, dataRoot) => ({ pid, ppid: 1, name: "node.exe", cmd: '"C:\\Program Files\\nodejs\\node.exe" "<local-path>" --backend-only --host 127.0.0.1 --port 50000 --data-dir ' + dataRoot + ' --project C:\\p' });
const guiPid = { pid: 100, backendPid: 101, backendPort: 50000, port: 8784 };

// 1. 正常收敛：live gateway + 1 个同 dataRoot backend + 1 个其它 dataRoot 独立实例（各 root≤1），端口都在 live 集合。
{
  const ev = evaluateProcesses(
    {
      processes: [gw(100), be(101, realRoot), be(102, otherRoot)],
      listeners: [{ port: 8784, pid: 100 }, { port: 50000, pid: 101 }, { port: 50001, pid: 102 }, { port: 9030, pid: 18008 }],
      guiPid,
    },
    { home },
  );
  check("多 dataRoot 正例（真实 root 1 + 其它 root 1 + 插件端口不算孤儿）", ev.ok, ev.errors.join(" | "));
}
// 2. 同 dataRoot 多个后端（含 1 个 live）→ 失败
{
  const ev = evaluateProcesses({ processes: [gw(100), be(101, realRoot), be(103, realRoot)], listeners: [{ port: 50000, pid: 101 }, { port: 50001, pid: 103 }], guiPid }, { home });
  check("同 dataRoot 多个 backend 判 FAIL", !ev.ok && ev.errors.some((e) => /多个 --backend-only/.test(e)) && ev.cleanablePids.includes(103) && !ev.cleanablePids.includes(101), ev.errors.join(" | "));
}
// 3. 测试沙箱后端残留（临时目录/.test-sandbox）→ 失败
{
  const sandboxRoot = "<local-path>";
  const ev = evaluateProcesses({ processes: [gw(100), be(101, realRoot), be(104, sandboxRoot)], listeners: [{ port: 50000, pid: 101 }, { port: 50002, pid: 104 }], guiPid }, { home });
  check("测试沙箱后端残留判 FAIL", !ev.ok && ev.errors.some((e) => /测试沙箱后端残留 1 个/.test(e)) && ev.cleanablePids.includes(104), ev.errors.join(" | "));
}
// 4. GUI 已停止（gui.pid 陈旧指向已退出 gateway）且无后端 → 通过（不因陈旧 gui.pid 判 FAIL）
{
  const ev = evaluateProcesses({ processes: [{ pid: 200, ppid: 1, name: "node.exe", cmd: "other tool" }], listeners: [], guiPid }, { home });
  check("GUI 停止 + 陈旧 gui.pid + 无后端 → PASS", ev.ok, ev.errors.join(" | "));
}
// 5. GUI 已停止但残留真实 dataRoot 后端 → 孤儿 FAIL，且可清理，但不含 live pid
{
  const ev = evaluateProcesses({ processes: [be(105, realRoot)], listeners: [{ port: 50005, pid: 105 }], guiPid }, { home });
  check("GUI 停止 + 残留后端判孤儿 FAIL", !ev.ok && ev.errors.some((e) => /孤儿后端 1 个/.test(e)) && ev.cleanablePids.includes(105), ev.errors.join(" | "));
}
// 6. GUI 运行但 backendPid 不存活 → 失败
{
  const ev = evaluateProcesses({ processes: [gw(100), be(106, realRoot)], listeners: [{ port: 50000, pid: 100 }], guiPid: { pid: 100, backendPid: 999, port: 8784 } }, { home });
  check("GUI 运行但 gui.pid.backendPid 不存活判 FAIL", !ev.ok && ev.errors.some((e) => /backendPid 不存活/.test(e)), ev.errors.join(" | "));
}
// 7. 孤儿端口：listener owner 是 ALM 后端但不在 live gui.pid（后端进程不在进程列表时的残留端口）→ 失败
{
  const ev = evaluateProcesses({ processes: [gw(100), be(101, realRoot), be(107, realRoot)], listeners: [{ port: 50000, pid: 101 }, { port: 50007, pid: 107 }], guiPid }, { home });
  check("孤儿端口判 FAIL", !ev.ok && ev.errors.some((e) => /孤儿回环端口 1 个/.test(e)) && /50007/.test(ev.errors.join(" ")), ev.errors.join(" | "));
}

console.log(fail ? "\nGUI PROCESS CHECK TEST FAIL " + fail : "\nGUI PROCESS CHECK TEST OK");
process.exit(fail ? 1 : 0);
