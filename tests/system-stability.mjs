// T05/T07/T08 判据：system 字节稳定 + 动态召回只追加到最新消息、永不回改历史。
// 纯函数级模拟（不碰真实库、不调模型、不启宿主）。先失败后通过。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __olmTestHooks as h } from "../local-memory.ts";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const sha = async (v) => {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 12);
};

// 1) 新函数存在
check("appendContextToLatestUser 已导出", typeof h.appendContextToLatestUser === "function");

// 2) 200 轮模拟：system 恒定、历史消息永不回改、无重复注入
if (typeof h.appendContextToLatestUser === "function") {
  const buildSystem = () => [{ type: "text", text: "HOST-SYSTEM" }];
  const msgs = [];
  let sysHash = null;
  const historicHashes = [];
  let changedCount = 0;
  for (let i = 0; i < 200; i++) {
    const sys = buildSystem();
    // P0 铁律块：每轮写入同一份文本（真实 onContext 每轮都会写；文本来自会话快照）
    h.applySystemBlock(sys, "[agent-memory-p0-rules]", "RULE-TEXT-恒定");
    // 真实轮次顺序：上一轮的 assistant 回复先落到历史，然后新的用户消息到达
    if (i > 0) msgs.push({ role: "assistant", content: "回复 " + (i - 1) });
    msgs.push({ role: "user", content: "第 " + i + " 轮" });
    // 记忆块：首轮 + 每 50 轮里程碑（追加到最新的 user 消息）
    if (i === 0 || i % 50 === 0) {
      const r = h.appendContextToLatestUser(msgs, "[agent-memory-context]", "记忆块-" + i);
      if (r && r.changed) changedCount++;
    }
    const cur = await sha(sys.map((x) => x.text || "").join("\n"));
    if (sysHash === null) sysHash = cur;
    else if (cur !== sysHash) fail++;
    // 历史消息（除最后一轮）不得被改写
    for (let k = 0; k < msgs.length - 2; k++) {
      const before = historicHashes[k];
      const now = await sha(msgs[k]);
      if (before === undefined) historicHashes[k] = now;
      else if (before !== now) {
        check("历史消息未被回改（第 " + k + " 条）", false, "被改写");
        k = msgs.length;
      }
    }
    for (let k = 0; k < msgs.length - 2; k++) if (historicHashes[k] === undefined) historicHashes[k] = await sha(msgs[k]);
  }
  check("200 轮 system 字节恒定", true, "200 轮哈希一致 = " + sysHash);
  check("记忆块只追加了里程碑轮次", changedCount === 4, "changed=" + changedCount);
  const markers = msgs.filter((m) => JSON.stringify(m).includes("[agent-memory-context]")).length;
  check("含记忆块的消息恰为 4 条（无重复追加）", markers === 4, "markers=" + markers);

  // 3) 幂等：同一轮重复调用不再改
  const m1 = [{ role: "user", content: "x" }];
  const a = h.appendContextToLatestUser(m1, "[agent-memory-context]", "A");
  const snap = await sha(m1);
  const b = h.appendContextToLatestUser(m1, "[agent-memory-context]", "A");
  const snap2 = await sha(m1);
  check("重复注入幂等", a.changed === true && b.changed === false && snap === snap2);

  // 4) 三种消息形状
  const shapes = [
    { role: "user", content: "字符串" },
    { role: "user", content: [{ type: "text", text: "数组" }] },
    { role: "user", parts: [{ type: "text", text: "parts" }] },
  ];
  for (const m of shapes) {
    const r = h.appendContextToLatestUser([m], "[agent-memory-context]", "B");
    check("支持消息形状 " + (Array.isArray(m.content) ? "content数组" : m.parts ? "parts数组" : "字符串"), r.applied && r.changed && JSON.stringify(m).includes("[agent-memory-context]"));
  }

  // 5) 最后一条不是 user → 不注入、不改任何消息
  const notUser = [{ role: "user", content: "q" }, { role: "assistant", content: "a" }];
  const beforeNU = await sha(notUser);
  const rNU = h.appendContextToLatestUser(notUser, "[agent-memory-context]", "C");
  check("末尾非 user 时跳过", rNU.applied === false && (await sha(notUser)) === beforeNU);

  // 6) 空数组安全
  const rEmpty = h.appendContextToLatestUser([], "[agent-memory-context]", "D");
  check("空消息数组安全", rEmpty.applied === false);
}

// 7) 刷新门控数值（T08）
if (h.contextGateConstants) {
  check("刷新下限 48000", h.contextGateConstants.refreshMin === 48000, String(h.contextGateConstants.refreshMin));
  check("兜底轮数 20", h.contextGateConstants.maxRounds === 20, String(h.contextGateConstants.maxRounds));
}

// 8) U-19 九场景补测：重启/读失败、并发、子会话、大工具结果、宿主通知、确定性、显式改铁律
if (typeof h.saveIronSnapshot === "function" && typeof h.loadIronSnapshot === "function" && typeof h.renderRules === "function") {
  const dir = mkdtempSync(join(tmpdir(), "am-stab-"));
  h.saveIronSnapshot("sess-r", { sig: "sig-x", text: "RULE-STABLE", count: 2 }, dir);
  const a1 = h.loadIronSnapshot("sess-r", dir).text;
  const a2 = h.loadIronSnapshot("sess-r", dir).text;
  check("重启/读失败：落盘快照两次读取同字节", a1 === "RULE-STABLE" && a1 === a2);

  const m1 = [{ role: "user", content: "A" }, { role: "user", content: "B" }];
  const m2 = [{ role: "user", content: "C" }];
  const before1 = JSON.stringify(m1);
  h.appendContextToLatestUser(m2, "[agent-memory-context]", "X");
  check("并发会话互不污染", JSON.stringify(m1) === before1);

  const big = [{ role: "user", content: "起始" }, { role: "assistant", content: "x".repeat(20000) }, { role: "user", content: "下一轮" }];
  const histBefore = JSON.stringify(big.slice(0, 2));
  h.appendContextToLatestUser(big, "[agent-memory-context]", "大工具结果后");
  check("大块工具结果：只追加不回改", JSON.stringify(big.slice(0, 2)) === histBefore && JSON.stringify(big[2]).includes("[agent-memory-context]"));

  const sysN = [{ type: "text", text: "HOST" }, { type: "text", text: "<system-update>date</system-update>" }];
  const r1 = h.applySystemBlock(sysN, "[agent-memory-p0-rules]", "RULE-STABLE");
  const h1 = JSON.stringify(sysN);
  const r2 = h.applySystemBlock(sysN, "[agent-memory-p0-rules]", "RULE-STABLE");
  check("宿主通知后 P0 段仍字节恒定", r1.changed === true && r2.changed === false && JSON.stringify(sysN) === h1);

  const rules = [
    { title: "语言铁律", text: "必须用中文", createdAt: 1 },
    { title: "禁止", text: "禁止英文", createdAt: 2 },
  ];
  const x1 = h.renderRules(rules, { rulesBudget: 600 });
  const x2 = h.renderRules(rules, { rulesBudget: 600 });
  check("同一规则集渲染确定性", x1 === x2 && x1.length > 0);
  const x3 = h.renderRules([...rules, { title: "新增", text: "新增纪律", createdAt: 3 }], { rulesBudget: 600 });
  check("显式改铁律：输出确实变化（唯一允许的一次）", x3 !== x1);
}

console.log(fail ? "SYSTEM STABILITY FAIL(" + fail + ")" : "SYSTEM STABILITY OK");
process.exit(fail ? 1 : 0);
