// Pi 端到端注入实测：import Pi 扩展，模拟 context 事件。
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Pi 扩展位置随用户变化；用当前用户路径动态导入，不写死作者机器。
const extPath = process.argv[2] || join(homedir(), ".pi", "agent", "extensions", "agent-memory.ts");
const register = (await import(pathToFileURL(extPath).href)).default;

const hooks = {};
const api = {
  registerCommand() {},
  on(name, fn) {
    hooks[name] = fn;
  },
};
api["exec"] = (cmd, args, opts) => {
  const r = spawnSync(cmd === "node" ? process.execPath : cmd, args, {
    encoding: "utf8",
    timeout: (opts && opts.timeout) || 8000,
    windowsHide: true,
  });
  return { code: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
};

register(api);
console.log("hooks: " + Object.keys(hooks).join(", "));

const cases = [
  { q: "评审报告 写法 是什么", want: ["评审", "报告"], name: "相关查询1" },
  { q: "先报问题点 是什么意思", want: ["先报问题点"], name: "相关查询2" },
  { q: "今晚吃什么比较好", want: [], name: "闲聊查询" },
];

let pass = 0;
for (const c of cases) {
  const event = { messages: [{ role: "user", content: [{ type: "text", text: c.q }] }] };
  let res = null;
  try {
    res = await hooks["context"](event, { signal: null });
  } catch (e) {
    console.log("调用异常 " + (e && e.message));
  }
  const msgs = res && Array.isArray(res.messages) ? res.messages : [];
  const last = msgs.length ? msgs[msgs.length - 1] : null;
  const text = last && Array.isArray(last.content) ? last.content.map((p) => (p && p.text) || "").join("") : "";
  const hasHistory = /-\s*\[(项目|全局|会话)\]/.test(text);
  const hit = c.want.length ? c.want.every((w) => text.includes(w)) : true;
  const ok = c.want.length ? hit && hasHistory : !hasHistory;
  if (ok) pass++;
  console.log((ok ? "PASS  " : "FAIL  ") + c.name + "  q=" + c.q + "  新增消息=" + (msgs.length - 1) + "  注入字符=" + text.length + "  预览=" + JSON.stringify(text.slice(0, 60)));
}
console.log("\nPi 端到端注入准确率=" + ((pass / cases.length) * 100).toFixed(1) + "%（" + pass + "/" + cases.length + "）");
process.exit(pass === cases.length ? 0 : 1);
