// 1.4.7 三轮整改：缓存前缀保护（system-only 注入 / append-only 稳定顺序 / 冷读冻结）。
import { __olmTestHooks as h } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const T = (name, cond, info) => {
  if (cond) {
    pass++;
    console.log("PASS  " + name + (info ? "  :: " + info : ""));
  } else {
    fail++;
    console.log("FAIL  " + name + (info ? "  :: " + info : ""));
  }
};

const MARKER = "[agent-memory-context]";

// ── 1) system 通道：字节级零改动 ──
const sys = [{ type: "text", text: "宿主原始 system（永不改动）" }];
const msgs = [
  { role: "user", content: [{ type: "text", text: "第一轮用户消息" }] },
  { role: "assistant", content: [{ type: "text", text: "回答" }], tokens: { input: 1200, output: 40, cache: { read: 110000 } } },
];
const beforeMsgs = JSON.stringify(msgs);

const a1 = h.applySystemBlock(sys, MARKER, "条目A\n条目B");
T("首次注入：system 增一段", a1.applied && a1.changed && sys.length === 2, "len=" + sys.length);
const refFirst = sys[1];

const a2 = h.applySystemBlock(sys, MARKER, "条目A\n条目B");
T("同文本再注入：零改动（changed=false）", a2.applied && a2.changed === false, "changed=" + a2.changed);
T("同文本再注入：system 数组长度不变", sys.length === 2, "len=" + sys.length);
T("同文本再注入：同一段落是同一个对象（未被重写）", sys[1] === refFirst);
T("marker 段位置固定（不追加第二份）", sys.filter((p) => String(p.text || "").includes(MARKER)).length === 1);

const a3 = h.applySystemBlock(sys, MARKER, "条目A\n条目B\n条目C（新增在末尾）");
T("内容变化：原位替换、不追加新段", a3.changed && a3.index === 1 && sys.length === 2, "index=" + a3.index + " len=" + sys.length);
T("前缀稳定：旧条目仍在最前", String(sys[1].text).startsWith(MARKER + "\n条目A\n条目B"), String(sys[1].text).slice(0, 40));
T("applySystemBlock 从不接触 messages", JSON.stringify(msgs) === beforeMsgs);

const noSys = h.applySystemBlock(undefined, MARKER, "x");
T("无 system 通道：拒绝写入（不返回 applied）", noSys.applied === false);

// ── 2) append-only 稳定顺序 ──
h.injectLedger.clear();
const s1 = h.stableInjectIds("s1", ["a", "b"], 4);
T("首轮顺序 = 本轮召回顺序", s1.ids.join(",") === "a,b", s1.ids.join(","));
const s2 = h.stableInjectIds("s1", ["b", "a"], 4);
T("本轮打分顺序变了也不重排（旧顺序保持）", s2.ids.join(",") === "a,b", s2.ids.join(","));
T("顺序未变 → changed=false", s2.changed === false);
const s3 = h.stableInjectIds("s1", ["b", "a", "c"], 4);
T("新条目追加末尾（前缀不变）", s3.ids.join(",") === "a,b,c", s3.ids.join(","));
const s4 = h.stableInjectIds("s1", ["c", "x", "y"], 3);
T("本轮未召回的旧条目让位（不注入无关条目，保召回准确率）", s4.ids.join(",") === "c,x,y", s4.ids.join(","));
T("召回顺序变化不重排（仍按 ledger 顺序）", (() => {
  h.injectLedger.clear();
  h.stableInjectIds("s4", ["m", "n"], 3);
  return h.stableInjectIds("s4", ["n", "m"], 3).ids.join(",") === "m,n";
})(), h.ledgerOf("s4").ids.join(","));
const s4b = h.stableInjectIds("s4", ["m", "n", "p", "q"], 3);
T("超出槽位时淘汰计数正确（新增被丢弃）", s4b.droppedNew === 1, "droppedNew=" + s4b.droppedNew + " ids=" + s4b.ids.join(","));
const s5 = h.stableInjectIds("s1", ["b"], 3);
T("旧条目本轮未召回则让位（不注入无关条目）", s5.ids.join(",") === "b", s5.ids.join(","));

// ── 3) 复用率观测与冻结 ──
const coldMsgs = [
  { role: "user", content: [{ type: "text", text: "q" }] },
  { role: "assistant", content: [{ type: "text", text: "a" }], tokens: { input: 107227, cache: { read: 0 } } },
];
const warmMsgs = [
  { role: "assistant", content: [{ type: "text", text: "a" }], tokens: { input: 965, cache: { read: 116925 } } },
];
const cold = h.readPrevCache(coldMsgs);
const warm = h.readPrevCache(warmMsgs);
T("读到 provider 复用数据：冷读轮 read=0", cold && cold.read === 0 && cold.denom === 107227, JSON.stringify(cold));
T("读到 provider 复用数据：暖轮 hit≈99%", warm && warm.hit > 0.99, warm ? (warm.hit * 100).toFixed(2) + "%" : "null");

h.injectLedger.clear();
const f1 = h.shouldFreezeInject("s2", cold, 150000);
T("冷读轮 → 冻结注入", f1.freeze === true, f1.reason);
const f2 = h.shouldFreezeInject("s2", null, 151000);
T("冷却期内拿不到复用数据也继续冻结（不猜）", f2.freeze === true, f2.reason);
const f2b = h.shouldFreezeInject("s2", cold, 152000);
const led = h.ledgerOf("s2");
T("连续冷读拉长冷却（coldStreak 递增）", f2b.freeze === true && led.coldStreak >= 2, "streak=" + led.coldStreak);

h.injectLedger.clear();
const f3 = h.shouldFreezeInject("s3", warm, 150000);
T("暖轮 → 不冻结（正常注入）", f3.freeze === false);
const f4 = h.shouldFreezeInject("s3", null, 150000);
T("拿不到 tokens（宿主未暴露）→ 不误伤注入", f4.freeze === false);

// ── 4) 哈希稳定：同内容必须同哈希 ──
const t1 = "条目A\n条目B\n条目C";
const t2 = "条目A\n条目B\n条目C";
T("同内容哈希一致（可判定零改动）", h.hashText32(t1) === h.hashText32(t2), h.hashText32(t1));
T("不同内容哈希不同", h.hashText32(t1) !== h.hashText32(t1 + " "));

// ── 5) 实测根因回归：绝不再走 user 消息改写路径 ──
const src = (await import("node:fs")).readFileSync(new URL("../local-memory.ts", import.meta.url), "utf8");
T("onContext 不再 append 注入块到 user 消息", !/appendTextToMessage\(slot/.test(src) && !/appendTextToMessage\(last/.test(src));
T("onContext 不再 prepend/unshift 铁律到 messages", !/prependTextToMessage\(last/.test(src) && !/event\.messages\.unshift/.test(src));
T("历史块只走消息通道（system 不再写入）", /appendContextToLatestUser\(msgs, MEM_BLOCK_TAG, block\)/.test(src) && !/applySystemBlock\(event\.system, MEM_BLOCK_TAG, block\)/.test(src));
T("P0 走 applySystemBlock", /applySystemBlock\(event\.system, marker, ruleText\)/.test(src));
T("无 system 时明确跳过而非改写", /拒绝改写 messages 前缀/.test(src));
T("注入位置标签只有 system-* 三种", ["replaced-user", "tail-user", "appended-user", "system-fallback"].every((k) => !src.includes('"' + k + '"')));

// ── 6) 宿主指令变更感知（实测：紧跟通知的轮冷读率 25.2%，普通轮 1.9%）──
const noticeMsgs = [
  { role: "assistant", content: [{ type: "text", text: "上一轮回答" }], tokens: { input: 268, cache: { read: 152933 } } },
  { role: "system", content: [{ type: "text", text: "The Code Mode tool catalog has changed.\n\nThe following tool namespaces are no longer available: browser." }] },
];
const noticeText = h.detectNoticeChange(noticeMsgs);
T("检测到宿主指令变更通知", noticeText.includes("tool catalog has changed"), noticeText);
T("普通用户消息不误报", h.detectNoticeChange([{ role: "user", content: [{ type: "text", text: "继续修测试" }] }]) === "");
T("我自己的回答里出现同样字面不算（role 必须是 system）", h.detectNoticeChange([{ role: "assistant", content: [{ type: "text", text: "The Code Mode tool catalog has changed" }] }]) === "");
T("历史远处的旧通知不触发（只看最近 8 条）", (() => {
  const big = [];
  for (let i = 0; i < 20; i++) big.push({ role: "assistant", content: [{ type: "text", text: "轮次 " + i }] });
  big[3].role = "system";
  big[3].content = [{ type: "text", text: "Instructions updated: core/date" }];
  return h.detectNoticeChange(big) === "";
})());
h.injectLedger.clear();
const nf = h.shouldFreezeInject("s5", warm, 150000, "The Code Mode tool catalog has changed");
T("指令变更轮 → 冻结注入（即使上一轮是暖轮）", nf.freeze === true, nf.reason);
T("指令变更冷却不少于 60 秒", h.ledgerOf("s5").frozeUntil > Date.now() + 60000, "frozeUntil-now=" + (h.ledgerOf("s5").frozeUntil - Date.now()));
h.injectLedger.clear();
const nf2 = h.shouldFreezeInject("s6", warm, 150000, "");
T("无通知且上一轮暖 → 正常注入", nf2.freeze === false);

console.log("\n================ 汇总 ================");
console.log(`总计 ${pass + fail} 项，失败 ${fail} 项`);
if (fail) process.exit(1);
console.log("CACHE GUARD OK");
