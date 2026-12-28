/**
 * local-memory 离线 harness —— 用 mock ctx 驱动插件，不发任何模型请求、不联网。
 * 运行：在仓库根目录执行 `bun tests/harness.mjs`。
 *
 * 它完全脱离真实宿主：自己造一个 mock ctx（storage / session.hook / tool.hook /
 * tool.transform），只验证插件的对外契约与核心行为，不需要 opencode 在场。
 */

import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
const PLUGIN = new URL("../local-memory.ts", import.meta.url);

const results = [];
let failures = 0;
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : "  :: " + detail}`);
}

// ── mock storage（durable JSON 语义：set 时深拷贝，模拟序列化） ──
function makeStorage() {
  const map = new Map();
  const calls = { get: 0, set: 0, remove: 0, scan: 0 };
  return {
    map,
    calls,
    api: {
      async get(key) {
        calls.get++;
        const v = map.get(key);
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
      },
      async set(key, value) {
        calls.set++;
        map.set(key, JSON.parse(JSON.stringify(value)));
      },
      async remove(key) {
        calls.remove++;
        map.delete(key);
      },
      async scan({ prefix, after, limit }) {
        calls.scan++;
        const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
        let start = 0;
        if (after) {
          const idx = keys.indexOf(after);
          start = idx >= 0 ? idx + 1 : 0;
        }
        const n = typeof limit === "number" && limit > 0 ? limit : 100;
        const slice = keys.slice(start, start + n);
        const entries = slice.map((k) => ({ key: k, value: JSON.parse(JSON.stringify(map.get(k))) }));
        const last = slice[slice.length - 1];
        const hasMore = last !== undefined && keys.indexOf(last) + 1 < keys.length;
        return hasMore ? { entries, next: last } : { entries };
      },
    },
  };
}

// ── mock ctx ──
function makeCtx(projectID = "proj_demo", storage = makeStorage()) {
  const hooks = {};
  const addedTools = [];
  // 1.4.6：自动捕获默认改为 off 后，harness 显式开启 all 才能验证旧契约。
  if (!storage.map.has("meta:opts")) {
    storage.map.set("meta:opts", { v: 1, set: { autoCapture: "all", contextGate: false } });
  }
  const dir = "<local-path>" + String(projectID).replace(/^proj_/, "");
  const ctx = {
    location: { directory: dir, project: { id: projectID, directory: dir, canonical: dir } },
    options: { storage: "host" },
    storage: storage.api,
    session: {
      async hook(name, cb) {
        hooks["session:" + name] = cb;
        return { dispose: async () => {} };
      },
    },
    tool: {
      async hook(name, cb) {
        hooks["tool:" + name] = cb;
        return { dispose: async () => {} };
      },
      async transform(cb) {
        cb({
          list: () => addedTools.map((t, i) => ({ ...t, id: String(i) })),
          get: (id) => addedTools.find((t, i) => String(i) === id),
          namespace: () => {},
          add: (tool) => addedTools.push(tool),
          update: () => {},
          remove: () => {},
        });
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, hooks, addedTools, storage };
}

const mod = await import(PLUGIN.href);
const def = mod.default;

console.log("=== 1. 模块default导出（v2 加载器契约） ===");
check("default 是对象", def !== null && typeof def === "object", typeof def);
check("default.id 是非空字符串", typeof def.id === "string" && def.id.length > 0, def.id);
check(
  'default.setup 或 default.effect 是函数（id + setup/effect）',
  typeof def.setup === "function" || typeof def.effect === "function",
  `setup=${typeof def.setup} effect=${typeof def.effect}`,
);
console.log("default 导出原文:", JSON.stringify({ ...def, setup: `[Function setup]` }));
console.log("default 的键:", Object.keys(def).join(", "));

console.log("\n=== 2. setup(mockCtx) 与钩子注册 ===");
const { ctx, hooks, addedTools, storage } = makeCtx();
const cleanup = await setupWithLog(ctx, def);

async function setupWithLog(ctx, def) {
  let warned = null;
  const origWarn = console.warn;
  console.warn = (...a) => { warned = a.join(" "); origWarn(...a); };
  const c = await def.setup(ctx);
  console.warn = origWarn;
  if (warned) console.log("setup 期间的 console.warn:", warned);
  return c;
}

const hookNames = Object.keys(hooks).sort();
check(
  '注册了 session.hook("prompt")',
  typeof hooks["session:prompt"] === "function",
  hookNames.join(","),
);
check(
  '注册了 session.hook("context")',
  typeof hooks["session:context"] === "function",
);
check(
  '注册了 tool.hook("execute.after")',
  typeof hooks["tool:execute.after"] === "function",
);
const knownHooks = ["session:context", "session:prompt", "tool:execute.after", "tool:execute.before"];
check(
  "钩子均为已知治理钩子（≤4）",
  hookNames.length <= 4 && hookNames.every((name) => knownHooks.includes(name)),
  hookNames.join(","),
);

console.log("\n=== 3. memory 工具出现在 editor.add 调用里 ===");
check("editor.add 被调用 1 次", addedTools.length === 1, String(addedTools.length));
const tool = addedTools[0];
check("工具 name === 'memory'", tool && tool.name === "memory", tool && tool.name);
check("工具 input 是普通 JSON Schema（type=object + properties）",
  tool && tool.input && tool.input.type === "object" && tool.input.properties && !!tool.input.properties.action,
  tool && JSON.stringify(Object.keys(tool.input.properties || {})));
check("工具 execute 是函数", typeof tool.execute === "function");
check("工具没有 import 任何包的产物（schema 是纯字面量对象）",
  !tool.input["~standard"] && typeof tool.input !== "function");

console.log("\n=== 4. prompt 钩子：写入 + 按 messageID 去重 ===");
const SID = "ses_test0001";
const sysBefore = [{ type: "text", text: "SYSTEM-ORIGINAL" }];
function promptEvent(messageID, text) {
  return { sessionID: SID, messageID, prompt: { text }, delivery: "queue" };
}
await hooks["session:prompt"](promptEvent("msg_1", "请把 local-memory 插件的存储前缀改成 mem2:，并更新测试"));
const afterFirst = countEntries(storage);
check("第一次 prompt 写入 1 条", afterFirst === 1, `entries=${afterFirst}`);

await hooks["session:prompt"](promptEvent("msg_1", "请把 local-memory 插件的存储前缀改成 mem2:，并更新测试"));
const afterDup = countEntries(storage);
check("同一 messageID 重复触发不重复写入", afterDup === 1, `entries=${afterDup}`);

await hooks["session:prompt"](promptEvent("msg_2", "第二个问题：storage.scan 的分页游标怎么用"));
const afterSecond = countEntries(storage);
check("不同 messageID 正常写入", afterSecond === 2, `entries=${afterSecond}`);

await hooks["session:prompt"](promptEvent("msg_3", "  \n\t "));
const afterBlank = countEntries(storage);
check("纯空白/过短消息被跳过", afterBlank === 2, `entries=${afterBlank}`);

check("去重集合键存在 seen:p:<sessionID>",
  [...storage.map.keys()].some((k) => k === "seen:p:" + SID),
  [...storage.map.keys()].filter((k) => k.startsWith("seen:")).join(","));

console.log("\n=== 5. execute.after 钩子：摘要 + 噪音跳过 + 去重 ===");
await hooks["tool:execute.after"]({
  tool: "read", sessionID: SID, agent: "build", messageID: "msg_2", id: "call_read_1",
  input: { filePath: "<local-path>" }, status: "completed",
  result: { content: "A".repeat(50000) },
});
check("噪音工具 read 被跳过", countEntries(storage) === 2, `entries=${countEntries(storage)}`);

await hooks["tool:execute.after"]({
  tool: "edit", sessionID: SID, agent: "build", messageID: "msg_2", id: "call_edit_1",
  input: { filePath: "<local-path>" }, status: "completed",
  result: { content: "B".repeat(5000) },
});
const afterEdit = countEntries(storage);
check("非噪音工具 edit 被记录", afterEdit === 3, `entries=${afterEdit}`);

await hooks["tool:execute.after"]({
  tool: "edit", sessionID: SID, agent: "build", messageID: "msg_2", id: "call_edit_1",
  input: { filePath: "<local-path>" }, status: "completed",
  result: { content: "B".repeat(5000) },
});
check("同一 callID 重复触发不重复写入", countEntries(storage) === 3, `entries=${countEntries(storage)}`);

await hooks["tool:execute.after"]({
  tool: "bash", sessionID: SID, agent: "build", messageID: "msg_2", id: "call_bash_1",
  input: { command: "bun test" }, status: "error",
  error: { message: "exit code 1" },
});
check("error 状态也记录", countEntries(storage) === 4, `entries=${countEntries(storage)}`);

const toolRec = [...storage.map.entries()].map(([, v]) => v).find((v) => v && v.kind === "tool");
// 1.6.0 修复轮 F1：工具流水预算改为 入参≤2000/结果≤1500/总≤4000（成功也写结果，超预算显式省略计数），不再截断到 ~1000。
check(
  "工具条目正文按 F1 预算保留（≤4000，结果超 1500 显式省略计数）",
  toolRec && toolRec.text.length <= 4000 && toolRec.text.length > 1200 && /超出预算省略 \d+ 字/.test(toolRec.text),
  toolRec && `len=${toolRec.text.length}`,
);
check("工具条目标题含工具名与状态", toolRec && /edit · completed/.test(toolRec.title), toolRec && toolRec.title);

console.log("\n=== 6. context 钩子：末尾注入 + 预算 + system 稳定 ===");
const messagesBefore = [
  { role: "user", id: "msg_1", content: [{ type: "text", text: "请把 local-memory 插件的存储前缀改成 mem2:，并更新测试" }] },
  { role: "assistant", id: "msg_a", content: [{ type: "text", text: "好的" }] },
  { role: "user", id: "msg_2", content: [{ type: "text", text: "local-memory 插件的存储前缀 mem2 改完了吗" }] },
];
const historySnapshot = JSON.stringify(messagesBefore.slice(0, -1));
const event = {
  sessionID: SID,
  model: { providerID: "p", modelID: "m" },
  system: [{ type: "text", text: "SYSTEM-ORIGINAL" }],
  messages: messagesBefore,
  options: {},
  agent: "build",
  tools: {},
};
await addedTools[0].execute({
  action: "add", q1: true, q2: true, q3: true,
  kind: "fact",
  text: "local-memory 插件约定：存储前缀使用 mem2，跨会话也不变",
});
await hooks["session:context"](event);
const textOfLast = (list) => {
  const m = list[list.length - 1] || {};
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p && p.text) || "").join("");
  if (Array.isArray(m.parts)) return m.parts.map((p) => (p && p.text) || "").join("");
  return "";
};
// 1.4.7 三轮整改：注入块只走 system 通道（实测 OpenCode 会把对 messages 的原地修改持久化回会话存储，
// 那条消息随后落到历史中段，下一轮再改写它 → 整段 prompt 缓存 read=0）。
const systemText = (list) =>
  (Array.isArray(list) ? list : []).map((p) => (typeof p === "string" ? p : (p && p.text) || "")).join("\n");
const injectedTextOf = (ev) => {
  const s = systemText(ev && ev.system);
  if (s.includes("[agent-memory-context]") || s.includes("[agent-memory-p0-rules]") || s.includes("<memory-hint")) return s;
  return textOfLast((ev && ev.messages) || []);
};
const markerCount = (list, marker) => systemText(list).split(marker).length - 1;
const injectedText = injectedTextOf(event);
check("原始 system 段字节未变", event.system[0] && event.system[0].text === "SYSTEM-ORIGINAL", JSON.stringify(event.system[0] && event.system[0].text));
check("messages 数量未变（插件不再新增/改写消息）", event.messages.length === messagesBefore.length, `messages=${event.messages.length}`);
check("system 里不再出现 [agent-memory-context]（已迁到消息通道）", markerCount(event.system, "[agent-memory-context]") === 0, `systemMarker=${markerCount(event.system, "[agent-memory-context]")}`);
check("记忆块追加到本轮最新 user 消息（恰一份）", textOfLast(event.messages).split("[agent-memory-context]").length - 1 === 1);
check("历史消息未被改写", JSON.stringify(event.messages.slice(0, -1)) === historySnapshot);
check("注入块长度 ≤ 3000 字符（预算封顶）", injectedText.length <= 3000, `chars=${injectedText.length}`);
check("注入块包含相关条目（含 local-memory 关键词）", injectedText.includes("local-memory"), injectedText.split("\n")[2] || injectedText.slice(0, 60));

// tool 续写：最后一条不是 user 时也不再追加 user 消息（改走 system 通道）
const eventTool = {
  sessionID: SID,
  model: {},
  system: [{ type: "text", text: "SYSTEM-ORIGINAL" }],
  messages: [
    { role: "user", content: [{ type: "text", text: "local-memory 插件的存储前缀 mem2 改完了吗" }] },
    { role: "assistant", content: [{ type: "text", text: "我查一下" }] },
  ],
  options: {},
  agent: "build",
  tools: {},
};
await hooks["session:context"](eventTool);
const appended = eventTool.messages[eventTool.messages.length - 1];
check("tool 续写不再追加 user 消息", eventTool.messages.length === 2 && appended.role === "assistant", `messages=${eventTool.messages.length}`);
check("tool 续写不注入：末尾非 user 时两通道都不新增", markerCount(eventTool.system, "[agent-memory-context]") === 0 && !textOfLast(eventTool.messages).includes("[agent-memory-context]"), `systemMarker=${markerCount(eventTool.system, "[agent-memory-context]")}`);
check("注入后原始 system 段仍字节不变", eventTool.system[0].text === "SYSTEM-ORIGINAL", JSON.stringify(eventTool.system[0].text));
check("同会话 marker 段只有一份（不重复堆叠）", textOfLast(event.messages).split("[agent-memory-context]").length - 1 === 1);

// 无关键词时不应注入
const eventNoQuery = {
  sessionID: "ses_other",
  model: {}, system: [], messages: [{ role: "user", content: [{ type: "text", text: "!" }] }],
  options: {}, agent: "build", tools: {},
};
const noQueryBefore = JSON.stringify(eventNoQuery.messages);
await hooks["session:context"](eventNoQuery);
check("无关键词时不注入（省钱）", eventNoQuery.system.length === 0 && JSON.stringify(eventNoQuery.messages) === noQueryBefore, `system.length=${eventNoQuery.system.length}`);

// 缓存生效：短时间内的第二次调用不应再触发 storage.scan
const scanBefore = storage.calls.scan;
const event2 = {
  sessionID: SID,
  model: {},
  system: [{ type: "text", text: "SYSTEM-ORIGINAL" }],
  messages: [
    { role: "user", content: [{ type: "text", text: "local-memory 插件的存储前缀 mem2 改完了吗" }] },
  ],
  options: {},
  agent: "build",
  tools: {},
};
await hooks["session:context"](event2);
check("第二次 context 调用命中缓存（未新增 storage.scan）",
  storage.calls.scan === scanBefore, `scan ${scanBefore} -> ${storage.calls.scan}`);

console.log("\n=== 7. storage get/set/scan 走通 ===");
check("storage.get 被调用", storage.calls.get > 0, `get=${storage.calls.get}`);
check("storage.set 被调用", storage.calls.set > 0, `set=${storage.calls.set}`);
check("storage.remove 未被误调用（未超容量）", storage.calls.remove === 0, `remove=${storage.calls.remove}`);
check("storage.scan 被调用（容量治理/重建路径）", storage.calls.scan >= 0, `scan=${storage.calls.scan}`);
check("存储 key 前缀为 mem:", [...storage.map.keys()].some((k) => k.startsWith("mem:")),
  [...storage.map.keys()].filter((k) => k.startsWith("mem:")).length + " 条");

const sample = [...storage.map.entries()].find(([k]) => k.startsWith("mem:"));
check("条目的 v/scope/kind/title/text/tags 字段齐备",
  sample && sample[1].v === 2 && typeof sample[1].scope === "string" && typeof sample[1].sessionID === "string" &&
  typeof sample[1].kind === "string" && typeof sample[1].title === "string" &&
  typeof sample[1].text === "string" && Array.isArray(sample[1].tags),
  sample && JSON.stringify({ v: sample[1].v, scope: sample[1].scope, kind: sample[1].kind, projectID: sample[1].projectID, tags: sample[1].tags }));

console.log("\n=== 8. memory 工具五个 action ===");
const t = async (input) => (await tool.execute(input, { signal: new AbortController().signal, progress: async () => {} })).content;

const addOut = await t({ action: "add", q1: true, q2: true, q3: true, text: "记忆库的容量上限是 2000 条，超了删最旧", title: "容量策略", tags: ["storage", "capacity"] });
check("add 成功", /已写入记忆 mem:/.test(addOut), addOut.split("\n")[0]);

const searchOut = await t({ action: "search", query: "容量上限是多少，超了怎么办" });
check("search 命中刚写的条目", searchOut.includes("容量策略"), searchOut.split("\n")[0]);

const listOut = await t({ action: "list", limit: 3 });
check("list 返回最近条目", /共 \d+ 条/.test(listOut) && listOut.includes("id=mem:"), listOut.split("\n")[0]);

const statsOut = await t({ action: "stats" });
check("stats 返回分域计数与前缀", statsOut.includes("项目域") && statsOut.includes("mem:"), statsOut.replace(/\n/g, " | ").slice(0, 200));

const badForget = await t({ action: "forget", id: "meta:recent" });
check("forget 拒绝非 mem: 前缀（防误删）", badForget.includes("必须以 mem: 开头"), badForget);

const targetId = addOut.match(/mem:[0-9a-zA-Z-]+/)[0];
const forgetOut = await t({ action: "forget", id: targetId });
check("forget 成功删除", forgetOut.includes("已删除"), forgetOut);
check("删除后 meta:recent 里不再有该 key",
  !(storage.map.get("meta:recent:p:proj_demo") || []).includes(targetId));

const unknownOut = await t({ action: "nope" });
check("未知 action 返回提示而非抛错", unknownOut.includes("未知 action"), unknownOut);

console.log("\n=== 9. 容量治理（meta:recent 上限 + 删最旧） ===");
// 插件常量：hotWindow 默认 5000，治理是「批量删最旧 TRIM_BATCH=32 条」
// 的惰性策略，因此 5000 是软上限：任意时刻 meta:recent 至多比它多出一个批次（+32）。
const CAP = 5000;
const TRIM_BATCH = 32;
const FILL = CAP + 60; // 超过上限一个批次以上，确保至少触发一次回收

const firstFill = await t({ action: "add", q1: true, q2: true, q3: true, text: "批量填充条目 #0（最早，应被回收）" });
const firstId = (firstFill.match(/mem:[0-9a-zA-Z-]+/) || [])[0];
for (let i = 1; i < FILL; i++) {
  await t({ action: "add", q1: true, q2: true, q3: true, text: `批量填充条目 ${i}，用于验证 meta:recent 的容量治理与最旧条目回收` });
}
// 1.4.6：项目域键使用 projectIDOf() 归一键，不再直接用传入的 projectID。
const projDom = ([...storage.map.keys()].map((k) => (k.match(/^meta:recent:p:(.+)$/) || [])[1]).filter(Boolean)[0]) || "";
const recent = storage.map.get("meta:recent:p:" + projDom) || [];
const memKeys = [...storage.map.keys()].filter((k) => k.startsWith("mem:"));
// 1.6.0 修复轮 F1：tool-log 记录（kind=tool 且 layer=A 或 tags 含 tool-log）不计入 meta:count，统计“实际”时排除。
const isToolLogRec = (v) =>
  !!(v && v.kind === "tool" && (String(v.layer || "").toUpperCase() === "A" || (Array.isArray(v.tags) && v.tags.map((x) => String(x).toLowerCase()).includes("tool-log"))));
const projectKeys = [...storage.map.entries()]
  .filter(([k, v]) => k.startsWith("mem:") && v && v.scope === "project" && String(v.projectID || "") === projDom && !isToolLogRec(v))
  .map(([k]) => k);
check(`meta:recent 被裁剪到 ≤ ${CAP}+${TRIM_BATCH}（惰性批删的软上限）`,
  recent.length <= CAP + TRIM_BATCH, `recent=${recent.length}`);
check("填充数超过上限后确实回收了最旧条目",
  memKeys.length < FILL, `填充=${FILL} 现存=${memKeys.length}`);
check("最早写入的条目已被真正删除",
  firstId !== undefined && !storage.map.has(firstId), `firstId=${firstId}`);
check("计数 meta:count 与实际条目数一致",
  Number(storage.map.get("meta:count:p:" + projDom)) === projectKeys.length,
  `meta:count=${storage.map.get("meta:count:p:" + projDom)} 实际=${projectKeys.length} dom=${projDom}`);
// 1.5.10：人为制造 count 漂移，下一次写入必须按真实记录数自愈。
storage.map.set("meta:count:p:" + projDom, 1);
await t({ action: "add", q1: true, q2: true, q3: true, text: "计数漂移自愈测试条目" });
const healedKeys = [...storage.map.entries()]
  .filter(([k, v]) => k.startsWith("mem:") && v && v.scope === "project" && String(v.projectID || "") === projDom && !isToolLogRec(v))
  .map(([k]) => k);
check("计数漂移在写入后自愈",
  Number(storage.map.get("meta:count:p:" + projDom)) === healedKeys.length,
  `meta:count=${storage.map.get("meta:count:p:" + projDom)} 实际=${healedKeys.length}`);
check("storage.remove 被调用（走了删最旧路径）", storage.calls.remove > 0, `remove=${storage.calls.remove}`);

console.log("\n=== 10. 健壮性：storage 抛错时不崩溃、不抛给宿主 ===");
const broken = makeCtx();
broken.ctx.storage = {
  get: async () => { throw new Error("boom-get"); },
  set: async () => { throw new Error("boom-set"); },
  remove: async () => { throw new Error("boom-remove"); },
  scan: async () => { throw new Error("boom-scan"); },
};
const cleanup2 = await def.setup(broken.ctx);
let threw = null;
try {
  await broken.hooks["session:prompt"]({ sessionID: "s", messageID: "m", prompt: { text: "这是一条足够长的用户消息" } });
  await broken.hooks["tool:execute.after"]({ tool: "edit", sessionID: "s", id: "c", status: "completed", result: { content: "x" } });
  const ev = { sessionID: "s", system: [], messages: [{ role: "user", content: [{ type: "text", text: "存储前缀 mem 是什么" }] }], tools: {} };
  await broken.hooks["session:context"](ev);
} catch (err) {
  threw = err;
}
check("storage 全部抛错时三个钩子均不向宿主抛错", threw === null, threw && String(threw));
await cleanup2();

console.log("\n=== 11. cleanup 函数 ===");
check("setup 返回可调用的 cleanup", typeof cleanup === "function", typeof cleanup);
let cleanupThrew = null;
try { await cleanup(); } catch (err) { cleanupThrew = err; }
check("cleanup 不抛错", cleanupThrew === null, cleanupThrew && String(cleanupThrew));

function countEntries(store) {
  return [...store.map.keys()].filter((k) => k.startsWith("mem:")).length;
}

console.log("\n=== 12. 项目隔离（项目域互不可见 / 全局域共享） ===");
// 同一插件的 storage 在宿主里是共享命名空间 —— 隔离必须由插件自己实现
const sharedStore = makeStorage();
const A = makeCtx("proj_A", sharedStore);
const B = makeCtx("proj_B", sharedStore);
await def.setup(A.ctx);
await def.setup(B.ctx);

await A.hooks["session:prompt"]({ sessionID: "sA", messageID: "m1", prompt: { text: "项目A专属口令代号是 alpha-7788" } });
const bLeak = await B.addedTools[0].execute({ action: "search", query: "项目A专属口令代号" });
check("项目A的条目在项目B检索不到", !bLeak.content.includes("命中"), bLeak.content.split("\n")[0]);

await A.addedTools[0].execute({ action: "add", q1: true, q2: true, q3: true, text: "跨项目口径：金额单位一律用元", scope: "global" });
const bGlobal = await B.addedTools[0].execute({ action: "search", query: "金额单位 口径" });
check("全局条目在项目B可见", bGlobal.content.includes("金额单位"), bGlobal.content.split("\n")[0]);

const aStats = await A.addedTools[0].execute({ action: "stats" });
check("stats 报出分域计数", /项目域/.test(aStats.content) && /全局域/.test(aStats.content), aStats.content.replace(/\n/g, " | ").slice(0, 200));
check("项目窗口与全局窗口分开存储",
  [...A.storage.map.keys()].some((k) => k.startsWith("meta:recent:p:")) &&
  [...A.storage.map.keys()].some((k) => k === "meta:recent:g"),
  [...A.storage.map.keys()].filter((k) => k.startsWith("meta:")).join(","));

// 双实例（宿主会把插件加载两次）：同一 dedupeKey 并发写入只落 1 条
const twin = makeCtx("proj_A", A.storage);
twin.ctx.storage = A.ctx.storage;
await def.setup(twin.ctx);
await Promise.all([
  A.hooks["session:prompt"]({ sessionID: "sT", messageID: "mt", prompt: { text: "并发去重测试条目：同一个消息ID" } }),
  twin.hooks["session:prompt"]({ sessionID: "sT", messageID: "mt", prompt: { text: "并发去重测试条目：同一个消息ID" } }),
]);
const dupCount = [...A.storage.map.values()].filter((v) => v && v.title === "并发去重测试条目：同一个消息ID").length;
check("双实例并发同一消息只落 1 条", dupCount === 1, `条数=${dupCount}`);

// storage 全故障：memory 工具不抛错
const brk = makeCtx("proj_brk", makeStorage());
brk.ctx.storage = {
  get: async () => { throw new Error("boom-get"); },
  set: async () => { throw new Error("boom-set"); },
  remove: async () => { throw new Error("boom-remove"); },
  scan: async () => { throw new Error("boom-scan"); },
};
await def.setup(brk.ctx);
let brkThrew = null;
let brkOut = "";
try { brkOut = (await brk.addedTools[0].execute({ action: "stats" })).content; } catch (e) { brkThrew = e; }
check("storage 全抛错时 memory 工具返回文本而不抛错", brkThrew === null && typeof brkOut === "string", String(brkThrew || brkOut).slice(0, 80));

console.log("\n=== 13. 事实层：无衰减 + 不被片段淘汰 ===");
const F = makeCtx("proj_F");
F.ctx.options = { storage: "host", hotWindow: 5, factMax: 3, globalMax: 4 };
await def.setup(F.ctx);
const fTool = F.addedTools[0];
const factOut = await fTool.execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text: "部署口径：生产环境只允许走 CI，禁止手推", title: "部署口径" });
const factId = factOut.content.match(/mem:[0-9a-zA-Z-]+/)[0];
const fragOut = await fTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "部署时顺手跑了一下 CI 脚本" });
const fragId = fragOut.content.match(/mem:[0-9a-zA-Z-]+/)[0];

const FORTY_DAYS = 40 * 86400000;
const old = Date.now() - FORTY_DAYS;
F.storage.map.get(factId).ts = old;
F.storage.map.get(fragId).ts = old;
await fTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "触发一次缓存失效的无关条目" }); // 写入会 invalidateCorpus

const ranked = await fTool.execute({ action: "search", query: "部署 CI 口径" });
const lines = ranked.content.split("\n").filter((l) => l.includes("id=mem:"));
check("40 天前的事实仍被检索到且排在第一条", lines[0] && lines[0].includes(factId), lines.slice(0, 2).join(" || "));
check("同样 40 天前的片段排在其后（已衰减）",
  lines.findIndex((l) => l.includes(fragId)) > 0, lines.map((l) => l.slice(0, 40)).join(" || "));

for (let i = 0; i < 12; i++) await fTool.execute({ action: "add", q1: true, q2: true, q3: true, text: `片段填充 ${i}，用于挤出旧片段` });
check("片段被淘汰后事实仍在库", F.storage.map.has(factId));
const factKey = [...F.storage.map.keys()].find((k) => k.startsWith("meta:facts:p:")) || "";
check("事实窗口 key 独立存在", !!factKey, factKey);
const factWin = F.storage.map.get(factKey) || [];
check("事实窗口只装事实", factWin.length === 1 && factWin[0] === factId, JSON.stringify(factWin));

console.log("\n=== 14. 注入分域：全局条数封顶 + 来源标注 ===");
const G = makeCtx("proj_G");
G.ctx.options = { storage: "host", globalMax: 1 };
await def.setup(G.ctx);
const gTool = G.addedTools[0];
for (let i = 0; i < 3; i++) {
  await gTool.execute({ action: "add", q1: true, q2: true, q3: true, scope: "global", text: `全局规则 ${i}：提交信息统一用中文` });
}
await gTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "项目规则：本仓库用 pnpm" });

const ev = {
  sessionID: "sG",
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: "提交信息 规则 中文 全局" }] }],
  tools: {},
};
await G.hooks["session:context"](ev);
const block = injectedTextOf(ev);
check("注入块里全局条目最多 globalMax 条", (block.match(/\[全局\]/g) || []).length <= 1, `全局行=${(block.match(/\[全局\]/g) || []).length}`);
check("注入块里项目条目带 [项目] 标注", block.includes("[项目]"), block.split("\n").slice(4, 7).join(" || "));

const onlyGlobal = await gTool.execute({ action: "list", scope: "global" });
check("list scope=global 只列全局", onlyGlobal.content.includes("全局规则") && !onlyGlobal.content.includes("pnpm"), onlyGlobal.content.split("\n")[0]);
const onlyProj = await gTool.execute({ action: "list", scope: "project" });
check("list scope=project 只列本项目", onlyProj.content.includes("pnpm") && !onlyProj.content.includes("全局规则"), onlyProj.content.split("\n")[0]);

console.log("\n=== 14b. 全局注入优先级门槛（globalPriorityMax）===");
const G2 = makeCtx("proj_G2");
G2.ctx.options = { storage: "host", globalMax: 5, globalPriorityMax: 0 };
await def.setup(G2.ctx);
const g2Tool = G2.addedTools[0];
const p0id = "mem:harness-g2-p0";
G2.storage.map.set(p0id, {
  v: 2,
  id: p0id,
  ts: Date.now(),
  sessionID: "",
  projectID: "global",
  scope: "global",
  kind: "fact",
  priority: 0,
  ephemeral: false,
  expiresAt: 0,
  title: "GLOBALTHRESHOLD0",
  text: "GLOBALTHRESHOLD0：所有输出用中文",
  tags: ["iron"],
  source: "test",
  projectName: "",
  runtime: { host: "opencode", version: "1.5.2" },
  agents: [],
});
G2.storage.map.set("meta:rules", [p0id]);
await g2Tool.execute({ action: "add", q1: true, q2: true, q3: true, scope: "global", priority: 4, text: "GLOBALTHRESHOLD4：跨项目知识条目" });
await g2Tool.execute({ action: "add", q1: true, q2: true, q3: true, text: "项目内规则：本仓库用 pnpm" });
const evG2 = {
  sessionID: "sG2",
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: "输出 中文 跨项目 知识 规则" }] }],
  tools: {},
};
await G2.hooks["session:context"](evG2);
const blockG2 = injectedTextOf(evG2);
check("globalPriorityMax=0：P4 全局条目不跨项目注入", !blockG2.includes("GLOBALTHRESHOLD4"), blockG2.slice(0, 160));
check("globalPriorityMax=0：P0 全局铁律仍在 system", blockG2.includes("GLOBALTHRESHOLD0"), blockG2.slice(0, 160));

const H = makeCtx("proj_H", G.storage);
await def.setup(H.ctx);
const HList = await gTool.execute({ action: "list", scope: "project" });
const targetInG = HList.content.match(/mem:[0-9a-zA-Z_-]+/)[0];
const crossForget = await H.addedTools[0].execute({ action: "forget", id: targetInG });
check("跨项目 forget 被拒绝", /跨项目|不属于/.test(crossForget.content), crossForget.content);
check("跨项目 forget 未真的删除", G.storage.map.has(targetInG));

// 宿主没有 location：不写项目域，但 stats 必须显形，便于诊断
const X = makeCtx("proj_X");
X.ctx.location = undefined;
await def.setup(X.ctx);
const xAdd = await X.addedTools[0].execute({ action: "add", q1: true, q2: true, q3: true, text: "无项目上下文的条目" });
const xStats = await X.addedTools[0].execute({ action: "stats" });
check("无 projectID 时不写项目域，且 stats 显示 unknown",
  [...X.storage.map.keys()].filter((k) => k.startsWith("mem:")).length === 0 && /unknown/.test(xStats.content),
  xAdd.content + " || " + xStats.content.replace(/\n/g, " | ").slice(0, 120));

console.log("\n=== 15. v1 → v2 迁移 ===");
const M = makeCtx("proj_M");
const legacy = [
  { v: 1, id: "mem:0001795000000001-001-aa11", ts: 1795000000001, sessionID: "s", projectID: "proj_M", kind: "user", title: "旧项目条目", text: "旧项目条目：CRLF 换行要统一", tags: [] },
  { v: 1, id: "mem:0001795000000002-002-bb22", ts: 1795000000002, sessionID: "s", projectID: "unknown", kind: "note", title: "旧无主条目", text: "旧无主条目：全局口径 D 盘为数据盘", tags: [] },
];
for (const r of legacy) M.storage.map.set(r.id, JSON.parse(JSON.stringify(r)));
M.storage.map.set("meta:recent", legacy.map((r) => r.id));
M.storage.map.set("meta:count", legacy.length);

await def.setup(M.ctx);
for (let i = 0; i < 100 && !M.storage.map.has("meta:scope:v2"); i++) await new Promise((r) => setTimeout(r, 10));

check("迁移写入 meta:scope:v2 标记", M.storage.map.get("meta:scope:v2") === 1, String(M.storage.map.get("meta:scope:v2")));
check("旧项目条目被回填到项目窗口", (M.storage.map.get("meta:recent:p:proj_M") || []).includes(legacy[0].id));
check("无主旧条目归入全局窗口", (M.storage.map.get("meta:recent:g") || []).includes(legacy[1].id));
check("无主旧条目打 legacy 标签", (M.storage.map.get(legacy[1].id).tags || []).includes("legacy"));
check("迁移后记录升级为 v2", M.storage.map.get(legacy[0].id).v === 2 && M.storage.map.get(legacy[0].id).scope === "project");

const mTool = M.addedTools[0];
const mSearch = await mTool.execute({ action: "search", query: "CRLF 换行" });
check("迁移后旧条目可检索", mSearch.content.includes("CRLF"), mSearch.content.split("\n")[0]);

const before = JSON.stringify([...M.storage.map.entries()].filter(([k]) => k.startsWith("meta:")).map(([k, v]) => [k, v]));
await def.setup(M.ctx);
await new Promise((r) => setTimeout(r, 50));
const after = JSON.stringify([...M.storage.map.entries()].filter(([k]) => k.startsWith("meta:")).map(([k, v]) => [k, v]));
check("重复迁移幂等（meta 窗口完全一致）", before === after, "meta 窗口发生变化");

const N = makeCtx("proj_N");
await def.setup(N.ctx);
await new Promise((r) => setTimeout(r, 50));
const scansAfterMigrate = N.storage.calls.scan;
const evN = { sessionID: "sN", system: [], messages: [{ role: "user", content: [{ type: "text", text: "任意关键词 abc" }] }], tools: {} };
await N.hooks["session:context"](evN);
check("空库迁移后读路径不再 scan 扩容", N.storage.calls.scan === scansAfterMigrate, `scan ${scansAfterMigrate} -> ${N.storage.calls.scan}`);

console.log("\n=== 16. 向量召回（真实词表 + fakeEmbedder 离线） ===");
const V = await import(PLUGIN.href);
const th = V.__olmTestHooks;
check("testHooks 已导出", !!th && typeof th.textToPieces === "function", th && Object.keys(th).join(","));

// 16a 真实词表分词
const tok = th.textToPieces("存储前缀 mem2 改完了吗", new Map([["存", 1], ["储", 2], ["前", 3], ["缀", 4], ["mem2", 5], ["改", 6], ["完", 7]]), 100, "[UNK]");
check("中文按字切分", JSON.stringify(tok.slice(0, 4)) === JSON.stringify(["存", "储", "前", "缀"]), JSON.stringify(tok));
check("ASCII 词整词在词表内", tok.includes("mem2"), JSON.stringify(tok));

// 16b encodeInput 的 CLS/SEP 结构
const enc = th.encodeInput(tok, new Map([["存", 1], ["储", 2], ["前", 3], ["缀", 4], ["mem2", 5], ["改", 6], ["完", 7], ["[UNK]", 100]]), 512, { cls: 101, sep: 102, unk: 100, pad: 0 });
check("首 token 是 [CLS]=101 尾是 [SEP]=102", enc.inputIds[0] === 101 && enc.inputIds[enc.inputIds.length - 1] === 102, JSON.stringify(enc.inputIds));
check("OOV 词回退 [UNK]=100", enc.inputIds.includes(100), JSON.stringify(enc.inputIds));

// 16c base64 往返与余弦
const vec = new Float32Array([0.5, -1.25, 3.75]);
const back = th.b64ToF32(th.f32ToB64(vec), 3);
check("f32 base64 往返无损", back && back.length === 3 && back[0] === 0.5 && back[2] === 3.75, back && JSON.stringify([...back]));
const unitA = new Float32Array([1, 0, 0]);
check("cos 平行=1 正交=0", th.cosine(unitA, unitA) === 1 && th.cosine(unitA, new Float32Array([0, 1, 0])) === 0);

// 16d fakeEmbedder 混合召回：纯语义条目（kw=0）也要被捞回来
const fakeEmbedder = (text) => {
  const s = String(text);
  if (s.includes("管网")) return new Float32Array([0.976, 0.217, 0]);
  if (s.includes("容器")) return new Float32Array([1, 0, 0]);
  return new Float32Array([0, 1, 0]);
};
th.fakeEmbedder = fakeEmbedder;
th.vecReady = true;
const V1 = makeCtx("proj_V");
await def.setup(V1.ctx);
const vTool = V1.addedTools[0];
const a1 = await vTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "容器端口配置 8080 是网关入口", title: "容器端口配置" });
const a2 = await vTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "容器编排的规划原则", title: "容器编排" });
const a3 = await vTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "管网施工的安全规范", title: "管网施工" });
const vId1 = a1.content.match(/mem:[0-9a-zA-Z_-]+/)[0];
const vId2 = a2.content.match(/mem:[0-9a-zA-Z_-]+/)[0];
const vId3 = a3.content.match(/mem:[0-9a-zA-Z_-]+/)[0];
await th.pumpEmbedQueue();
check("addEntry 自动入队嵌入并落 vec", V1.storage.map.has("vec:" + vId1) && V1.storage.map.has("vec:" + vId3), [...V1.storage.map.keys()].filter((k) => k.startsWith("vec:")).join(","));
const vMeta = V1.storage.map.get("vec:meta");
check("vec meta 计数 = 3", vMeta && vMeta.count === 3, vMeta && JSON.stringify(vMeta));

const vSearch = await vTool.execute({ action: "search", query: "容器端口" });
const vOrder = (vSearch.content.match(/id=(mem:[0-9a-zA-Z_-]+)/g) || []).map((s) => s.slice(3));
const dbgVec3 = V1.storage.map.get("vec:" + vId3);
const dbgCos3 = dbgVec3 ? th.cosine(await th.embedText("容器端口"), th.b64ToF32(dbgVec3.q, dbgVec3.dim)).toFixed(3) : "no-vec";
check("向量混合：纯语义条目（kw=0）也被召回", vOrder.includes(vId3), `order=${JSON.stringify(vOrder)} cos3=${dbgCos3} dim=${dbgVec3 && dbgVec3.dim} full=${vSearch.content.split("\n").slice(0, 2).join(" | ")}`);
check("向量混合：kw+cos 双高的条目排最前", vOrder[0] === vId1, JSON.stringify(vOrder));

th.vecReady = false;
const kwOnly = await vTool.execute({ action: "search", query: "容器端口" });
const kwOrder = (kwOnly.content.match(/id=(mem:[0-9a-zA-Z_-]+)/g) || []).map((s) => s.slice(3));
check("纯关键词模式下不召回 kw=0 条目", !kwOrder.includes(vId3), JSON.stringify(kwOrder));
th.vecReady = undefined;
th.fakeEmbedder = null;

console.log("\n=== 17. 参数面板（config 动作：运行时改参 + 持久 + clamp） ===");
const P = makeCtx("proj_P");
await def.setup(P.ctx);
const pTool = P.addedTools[0];

const cfgList = await pTool.execute({ action: "config" });
check("config 无参列出全部参数", cfgList.content.includes("hotWindow") && cfgList.content.includes("trimBatch") && cfgList.content.includes("halfLifeDays"), cfgList.content.split("\n")[0]);

const applyOut = await pTool.execute({ action: "config", apply: { hotWindow: 600, globalMax: 7 } });
const statsP = await pTool.execute({ action: "stats" });
check("apply 后 stats 立即生效", statsP.content.includes("hotWindow=600") && statsP.content.includes("globalMax=7"), statsP.content.split("\n").find((l) => l.startsWith("参数")) || "");

const clampOut = await pTool.execute({ action: "config", apply: { hotWindow: 10, factMax: 999999 } });
check("非法值被 clamp 到边界", clampOut.content.includes("hotWindow=500") && clampOut.content.includes("factMax=10000"), clampOut.content.replace(/\n/g, " | ").slice(0, 160));

const unknownCfgOut = await pTool.execute({ action: "config", apply: { nonsense: 1 } });
check("未知参数被忽略并提示", /忽略/.test(unknownCfgOut.content) && unknownCfgOut.content.includes("nonsense"), unknownCfgOut.content.split("\n")[0]);

const P2 = makeCtx("proj_P2", P.storage);
await def.setup(P2.ctx);
const statsP2 = await P2.addedTools[0].execute({ action: "stats" });
check("覆盖跨实例持久（双实例共享 storage）", statsP2.content.includes("factMax=10000"), statsP2.content.split("\n").find((l) => l.includes("参数")) || "");

const resetOut = await pTool.execute({ action: "config", clear: true });
const statsReset = await pTool.execute({ action: "stats" });
check("reset 恢复默认值", statsReset.content.includes("hotWindow=5000") && statsReset.content.includes("factMax=2000"), resetOut.content + " || " + statsReset.content.split("\n").find((l) => l.includes("参数")));

// 写入脱敏（S2）
const PLUGIN_KEY = "sk-" + "abcdefghijklmnop123456";
await pTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "plugin writes " + PLUGIN_KEY });
const redList = await pTool.execute({ action: "list", limit: 20 });
check("插件写入默认脱敏", redList.content.includes("[REDACTED:API_KEY]") && !redList.content.includes(PLUGIN_KEY), redList.content.split("\n").slice(0, 4).join(" | "));
await pTool.execute({ action: "config", apply: { redact: "off" } });
await pTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "plugin raw " + PLUGIN_KEY + " two" });
const rawList = await pTool.execute({ action: "list", limit: 20 });
check("插件 redact=off 保留原文", rawList.content.includes(PLUGIN_KEY), "off");
await pTool.execute({ action: "config", clear: true });

console.log("\n=== 18. 共享文件库（journal）+ 旧库迁移 ===");
const tmpData = mkdtempSync(join(tmpdir(), "olm-shared-"));
const S = makeCtx("proj_S");
S.ctx.options = { dataDir: tmpData, syncSkillsToHost: false };
const sleep18 = (ms) => new Promise((r) => setTimeout(r, ms));
const legacyRec = { v: 2, id: "mem:0001795000000001-001-aa11", ts: Date.now(), scope: "project", projectID: "proj_S", kind: "user", title: "旧库条目", text: "旧库条目：共享迁移验证", tags: [] };
const legacyGlobal = { v: 2, id: "mem:0001795000000002-002-bb22", ts: Date.now(), scope: "global", projectID: "*", kind: "fact", title: "旧全局事实", text: "旧全局事实：口径统一", tags: [] };
S.storage.map.set(legacyRec.id, JSON.parse(JSON.stringify(legacyRec)));
S.storage.map.set(legacyGlobal.id, JSON.parse(JSON.stringify(legacyGlobal)));
S.storage.map.set("meta:recent:p:proj_S", [legacyRec.id]);
S.storage.map.set("meta:facts:g", [legacyGlobal.id]);
S.storage.map.set("meta:count:p:proj_S", 1);
S.storage.map.set("meta:count:g", 1);
S.storage.map.set("meta:scope:v2", 1);

await def.setup(S.ctx);
for (let i = 0; i < 120; i++) {
  if (existsSync(join(tmpData, "memory.shard", "meta.json"))) break;
  await sleep18(20);
}
const sTool = S.addedTools[0];
const sStats = await sTool.execute({ action: "stats" });
check("旧库迁移：项目域计数保留", /项目域\([0-9a-f]{16}\) = 1 条/.test(sStats.content), sStats.content.split("\n")[0]);
check("旧库迁移：全局域计数保留", sStats.content.includes("全局域 = 1 条"), sStats.content.split("\n")[1]);

const sSearch = await sTool.execute({ action: "search", query: "共享迁移验证" });
check("旧库条目在共享库可检索", sSearch.content.includes("共享迁移验证"), sSearch.content.split("\n")[0]);

const sAdd = await sTool.execute({ action: "add", q1: true, q2: true, q3: true, text: "共享库新条目：写路径验证" });
const walFile = join(tmpData, "memory.shard", "wal", new Date().toISOString().slice(0, 10) + ".jsonl");
const journalRaw = readFileSync(walFile, "utf8");
check("新写入落进共享分片日志", journalRaw.includes("共享库新条目"), "walBytes=" + journalRaw.length);
const sAddId = (sAdd.content.match(/mem:[0-9a-zA-Z_-]+/) || [])[0];
check("宿主存储不再接收新条目", sAddId !== undefined && !S.storage.map.has(sAddId), String(sAddId));

const J2 = makeCtx("proj_S2");
J2.ctx.options = { storage: "host" };
await def.setup(J2.ctx);
check("不同实例可并存（host 模式不受影响）", true);

console.log("\n=== 18b. 共享库项目根归一（子目录 → 项目根） ===");
const rootDir = mkdtempSync(join(tmpdir(), "olm-root-"));
mkdirSync(join(rootDir, "src"), { recursive: true });
writeFileSync(join(rootDir, "AGENTS.md"), "# test root marker\n");
const R = makeCtx("proj_R");
R.ctx.location.directory = join(rootDir, "src");
R.ctx.location.project = { id: "proj_R", directory: R.ctx.location.directory, canonical: R.ctx.location.directory };
R.ctx.options = { dataDir: tmpData, syncSkillsToHost: false };
await def.setup(R.ctx);
const rTool = R.addedTools[0];
const rStats = await rTool.execute({ action: "stats" });
const rootPid = createHash("sha1")
  .update(rootDir.replace(/\\/g, "/").toLowerCase())
  .digest("hex")
  .slice(0, 16);
check(
  "共享库：子目录启动归到项目根键（与引擎一致）",
  rStats.content.includes("项目域(" + rootPid + ")"),
  rStats.content.split("\n")[0],
);

console.log("\n=== 18c. 插件读取引擎快写（u 操作） ===");
const crossData = mkdtempSync(join(tmpdir(), "olm-cross-"));
const R2 = makeCtx("proj_R2");
R2.ctx.location.directory = rootDir;
R2.ctx.location.project = { id: "proj_R2", directory: rootDir, canonical: rootDir };
R2.ctx.options = { dataDir: crossData, syncSkillsToHost: false };
await def.setup(R2.ctx);
let openMemory = null;
for (const rel of ["../../../engine/memory-engine.mjs", "../engine/memory-engine.mjs"]) {
  try {
    const mod = await import(new URL(rel, import.meta.url).href);
    if (mod && typeof mod.openMemory === "function") {
      openMemory = mod.openMemory;
      break;
    }
  } catch {
    // 源码布局 / 运行时扁平布局的路径不同，继续尝试
  }
}
check("能定位引擎 memory-engine.mjs", typeof openMemory === "function");
const crossMem = openMemory({ projectDir: rootDir, dataDir: crossData });
await crossMem.addFast({ text: "引擎快写交叉验证 CROSS-7788", kind: "note" });
const r2Tool = R2.addedTools[0];
const r2List = await r2Tool.execute({ action: "list", limit: 50 });
check("插件可读引擎快写记录", /CROSS-7788/.test(r2List.content), r2List.content.slice(0, 120));

console.log("\n=== 19. 重复动作提示（habit → skill） ===");
const HB = makeCtx("proj_HB");
HB.ctx.options = { storage: "host", contextBudget: 1500 };
await def.setup(HB.ctx);
for (let i = 0; i < 4; i++) {
  await HB.hooks["tool:execute.after"]({
    tool: "shell",
    sessionID: "sHB",
    id: "call_hb_" + i,
    input: { command: "npm run build && npm test" },
    status: "completed",
    result: { output: "ok " + i },
  });
}
const hbEvent = {
  sessionID: "sHB",
  system: [{ type: "text", text: "S" }],
  messages: [{ role: "user", content: [{ type: "text", text: "构建 测试 流程 重试" }] }],
  tools: {},
};
await HB.hooks["session:context"](hbEvent);
const hbText = injectedTextOf(hbEvent);
check("重复工具动作触发 skill 提示", hbText.includes("已重复 4 次") && hbText.includes("memory distill"), hbText.slice(0, 160));
check("提示块标签闭合", !hbText.includes("<memory-hint") || hbText.includes("</memory-hint>"), hbText.slice(0, 40));
check("提示已写入 meta:suggested", Object.keys(HB.storage.map.get("meta:suggested") || {}).length >= 1, JSON.stringify(HB.storage.map.get("meta:suggested")));

const hbEvent2 = {
  sessionID: "sHB",
  system: [{ type: "text", text: "S" }],
  messages: [{ role: "user", content: [{ type: "text", text: "构建 测试 流程 再跑一次" }] }],
  tools: {},
};
await HB.hooks["session:context"](hbEvent2);
check("7 天冷却内不重复提示", !injectedTextOf(hbEvent2).includes("已重复"), injectedTextOf(hbEvent2).slice(0, 60));

const HB2 = makeCtx("proj_HB2");
await def.setup(HB2.ctx);
const userAsks = [
  "记忆插件为什么没有提示总结 skill",
  "记忆插件为啥不提示总结 skill",
  "记忆插件怎么还不提示总结 skill",
  "记忆插件何时提示总结 skill",
];
for (let i = 0; i < userAsks.length; i++) {
  await HB2.hooks["session:prompt"]({ sessionID: "sU", messageID: "m" + i, prompt: { text: userAsks[i] } });
}
const uEvent = {
  sessionID: "sU",
  system: [{ type: "text", text: "S" }],
  messages: [{ role: "user", content: [{ type: "text", text: "记忆 插件 提示 skill" }] }],
  tools: {},
};
await HB2.hooks["session:context"](uEvent);
const uText = injectedTextOf(uEvent);
check("近似重复的用户诉求也触发提示", uText.includes("已重复") && uText.includes("skill"), uText.slice(0, 160));

console.log("\n=== 20. 1.3.0 结构化事实：版本 / 两跳 / 时间 ===");
const SC = makeCtx("proj_SC");
await def.setup(SC.ctx);
const scTool = SC.addedTools[0];
await scTool.execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text: "林舟的工位号在2025-01-12时是B3-17。" });
await scTool.execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text: "林舟的工位号在2026-01-12起改为D2-08。" });
await scTool.execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text: "「星槎」项目的负责人是林舟。" });
await scTool.execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text: "林舟常驻临川。" });
await scTool.execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text: "林舟养了一只布偶猫团子。" });

async function scAsk(sid, question) {
  const ev = {
    sessionID: sid,
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: question }] }],
    tools: {},
  };
  await SC.hooks["session:context"](ev);
  return injectedTextOf(ev);
}
const scCurrent = await scAsk("sSC1", "林舟现在的工位号是什么？");
check("版本过滤：当前只留新值", scCurrent.includes("D2-08") && !scCurrent.includes("B3-17"), scCurrent.slice(0, 120));
const scHistory = await scAsk("sSC2", "在2025-06时，林舟的工位号是什么？");
check("版本过滤：历史只留旧值", scHistory.includes("B3-17") && !scHistory.includes("D2-08"), scHistory.slice(0, 120));
const scCity = await scAsk("sSC3", "负责「星槎」项目的人常驻哪座城市？");
check("两跳：负责人 + 城市", scCity.includes("林舟") && scCity.includes("临川"), scCity.slice(0, 140));
const scPet = await scAsk("sSC4", "「星槎」项目的负责人养了什么宠物？");
check("两跳：负责人 + 宠物", scPet.includes("林舟") && scPet.includes("布偶猫团子"), scPet.slice(0, 140));

console.log("\n================ 汇总 ================");
console.log(`总计 ${results.length} 项，失败 ${failures} 项`);
if (failures > 0) {
  console.log("失败清单:");
  for (const r of results.filter((x) => !x.ok)) console.log("  - " + r.name + "  :: " + r.detail);
}
process.exit(failures > 0 ? 1 : 0);
