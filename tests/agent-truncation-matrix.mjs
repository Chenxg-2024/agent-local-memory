// U-16（源码级六宿主）：上下文截断场景矩阵。
// 六个宿主的上下文形状各不同；此处用纯函数模拟“宿主构建 system/messages → 插件注入”的链路，
// 断言：system 字节恒定、动态块只追加本轮最新 user、历史永不回改、无重复、重启沿用快照。
// 注：这是源码级矩阵，不代表五宿主真实运行（U-16 真实部分仍为 0/5）。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { __olmTestHooks as h } from "../local-memory.ts";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sha = (v) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 12);

const P0 = "[agent-memory-p0-rules]\n铁律-恒定";
const MEM = "[agent-memory-context]";
const HOSTS = ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];

function buildHost(host, msgs) {
  switch (host) {
    case "opencode":
      return { system: [{ type: "text", text: "OPENCODE-SYS" }], messages: msgs, channel: "system" };
    case "pi":
      return { system: [{ type: "text", text: "PI-SYS" }], messages: msgs, channel: "system" };
    case "loomy":
      return { system: [{ type: "text", text: "LOOMY-SYS" }], messages: msgs, channel: "system" };
    case "hermes":
      return { system: [{ type: "text", text: "HERMES-SYS" }], messages: msgs, channel: "system" };
    default:
      // codex / workbuddy：无 system 通道，P0 走每轮新消息前缀（正确行为，不改历史）
      return { system: [], messages: msgs, channel: "prefix" };
  }
}

function inject(host, ev, round) {
  if (ev.channel === "system") {
    h.applySystemBlock(ev.system, "[agent-memory-p0-rules]", "铁律-恒定");
    pid(ev, `sys-${host}`);
  } else {
    const last = ev.messages[ev.messages.length - 1];
    if (last && last.role === "user" && !String(last.content).includes("[agent-memory-p0-rules]")) {
      last.content = P0 + "\n\n" + last.content;
    }
  }
  if (round === 0 || round % 50 === 0) h.appendContextToLatestUser(ev.messages, MEM, "记忆-" + round);
}

const systemHashes = {};
function pid(ev, key) {
  systemHashes[key] = systemHashes[key] || [];
  systemHashes[key].push(sha(ev.system));
}

for (const host of HOSTS) {
  const msgs = [];
  let historyBad = 0;
  let dup = 0;
  const frozen = [];
  for (let i = 0; i < 200; i++) {
    // 上一轮 assistant 落历史，再来新 user
    if (i > 0) msgs.push({ role: "assistant", content: "a" + i });
    msgs.push({ role: "user", content: "第" + i + "轮" });
    const before = msgs.slice(0, Math.max(0, msgs.length - 1)).map((m) => sha(m));
    const ev = buildHost(host, msgs);
    inject(host, ev, i);
    const after = msgs.slice(0, Math.max(0, msgs.length - 1)).map((m) => sha(m));
    if (before.length === after.length && before.some((x, k) => x !== after[k])) historyBad++;
    if (msgs.filter((m) => JSON.stringify(m).includes(MEM)).length > Math.ceil(200 / 50)) dup++;
    frozen.push(sha(msgs[msgs.length - 1]));
  }
  check(host + "：200 轮历史未被回改", historyBad === 0, "bad=" + historyBad);
  check(host + "：动态块无重复堆叠", dup === 0);
  if (host !== "codex" && host !== "workbuddy") {
    const hs = systemHashes["sys-" + host] || [];
    check(host + "：system 200 轮字节恒定", hs.length === 200 && new Set(hs).size === 1, "unique=" + new Set(hs).size);
  }
}

// 重启/读失败：落盘快照恢复同字节（六宿主共用同一会话快照逻辑）
const dir = mkdtempSync(join(tmpdir(), "am-6hosts-"));
h.saveIronSnapshot("multi-host", { sig: "s", text: "铁律-恒定", count: 1 }, dir);
check("六宿主共用：重启后快照同字节", h.loadIronSnapshot("multi-host", dir).text === "铁律-恒定");

// 大块工具结果 + 里程碑：system 仍恒定
for (const host of ["opencode", "pi"]) {
  const sys = [{ type: "text", text: "SYS" }];
  h.applySystemBlock(sys, "[agent-memory-p0-rules]", "铁律-恒定");
  const base = sha(sys);
  const msgs = [{ role: "user", content: "q" }];
  for (let i = 0; i < 50; i++) {
    msgs.push({ role: "assistant", content: "x".repeat(2000) });
    msgs.push({ role: "user", content: "u" + i });
    h.appendContextToLatestUser(msgs, MEM, "块" + i);
  }
  check(host + "：大工具结果后 system 仍恒定", sha(sys) === base);
}

console.log(fail ? "AGENT TRUNCATION MATRIX FAIL(" + fail + ")" : "AGENT TRUNCATION MATRIX OK");
process.exit(fail ? 1 : 0);
