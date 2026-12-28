// 1.5.12 B 方案：P0–P6 层级 + 取消轮次闸改按需相关性召回 + 全局只留 P0 纯函数/完整注入路径回归。
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRIORITY_MIN,
  PRIORITY_MAX,
  validPriorityLevel,
  clampPriorityLevel,
  priorityAutoEligible,
  priorityAllowed,
  priorityScoreFactor,
  isGlobalNonP0,
} from "../engine/priority-policy.mjs";
import { openMemory } from "../engine/memory-engine.mjs";
import { cleanupExpired } from "../engine/capture.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

// ── 1) 0–6 层级范围与纯函数 ──
check("范围 PRIORITY_MIN=0 / MAX=6", PRIORITY_MIN === 0 && PRIORITY_MAX === 6, PRIORITY_MIN + ".." + PRIORITY_MAX);
check("validPriorityLevel：0–6 合法，7/9/-1 非法", validPriorityLevel(0) === 0 && validPriorityLevel(6) === 6 && validPriorityLevel(7) === null && validPriorityLevel(9) === null && validPriorityLevel(-1) === null, "");
check("clampPriorityLevel：9 回落 4，2.4 取 2", clampPriorityLevel(9, 4) === 4 && clampPriorityLevel(2.4, 4) === 2, "");
check("isGlobalNonP0：global+P4 true；global+P0 false；project+P4 false", isGlobalNonP0("global", 4) === true && isGlobalNonP0("global", 0) === false && isGlobalNonP0("project", 4) === false, "");

// ── 2) 取消轮次闸：第 3/5/6/7 轮（旧规则 P1 必拒）P1–P4 仍允许 ──
for (const r of [3, 5, 6, 7]) {
  check(
    `第 ${r} 轮 P1–P4 均有资格（取消轮次闸）`,
    [1, 2, 3, 4].every((p) => priorityAllowed({ priority: p }, r) === true),
    [1, 2, 3, 4].map((p) => p + "=" + priorityAllowed({ priority: p }, r)).join(","),
  );
}
check("P5/P6 任意轮不通过", [1, 3, 5, 7, 8].every((r) => [5, 6].every((p) => priorityAllowed({ priority: p }, r) === false)), "");
check("无 priority 旧记录按旧行为参与", priorityAllowed({}, 6) === true && priorityAllowed({ priority: undefined }, 5) === true, "");
check("priorityAutoEligible：1–4 true，5/6 false，0 false", [1, 2, 3, 4].every((p) => priorityAutoEligible(p) === true) && priorityAutoEligible(5) === false && priorityAutoEligible(6) === false && priorityAutoEligible(0) === false, "");
// 改前对照（证明测试非空）：旧轮次闸在 3/5/6/7 轮会拒绝 P1
const oldAllowed = (p, r) => {
  if (p === 4) return true;
  if (p >= 5) return false;
  const every = p === 1 ? 4 : p === 2 ? 8 : p === 3 ? 16 : 32;
  return r <= 1 || r % every === 0;
};
check("对照：旧轮次闸第 3 轮拒 P1、第 4 轮才放行", oldAllowed(1, 3) === false && oldAllowed(1, 4) === true, "");

// ── 3) 优先级系数（仅排序加权）──
check("系数 P1>P2>P3>P4=1", priorityScoreFactor(1) === 1.25 && priorityScoreFactor(2) === 1.15 && priorityScoreFactor(3) === 1.08 && priorityScoreFactor(4) === 1 && priorityScoreFactor(0) === 1 && priorityScoreFactor(6) === 1, "");

// ── 4) __olmTestHooks：scoreEntry 优先级加权 + 无关查询为 0 ──
const pluginUrl = new URL("../local-memory.ts", import.meta.url);
const mod = await import(pluginUrl.href);
const hooks = mod.__olmTestHooks;
const now = Date.now();
const opts = { globalWeight: 0.85, halfLifeDays: 14 };
const mkRec = (p) => ({ id: "mem:score_p" + p, kind: "fact", scope: "project", priority: p, title: "构建规范", text: "构建规范：统一 pnpm 工作区并锁定 lockfile 版本", ts: now });
const s1 = hooks.scoreEntry(mkRec(1), ["构建", "pnpm"], now, opts);
const s4 = hooks.scoreEntry(mkRec(4), ["构建", "pnpm"], now, opts);
check("scoreEntry：相同文本 P1 得分 > P4", s1 > s4 && s4 > 0, `s1=${s1} s4=${s4}`);
check("scoreEntry：无关查询为 0", hooks.scoreEntry(mkRec(1), ["天气"], now, opts) === 0, "");
check("hooks.priorityAllowed 已导出且取消轮次闸", typeof hooks.priorityAllowed === "function" && hooks.priorityAllowed({ priority: 1 }, 6) === true, "");

// ── 5) 完整注入路径：第 1–7 轮；第 3/5/6/7 轮相关 P1 进块，不相关 P1 不进 ──
function makeStorage() {
  const map = new Map();
  return {
    map,
    api: {
      async get(key) {
        const v = map.get(key);
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
      },
      async set(key, value) {
        map.set(key, JSON.parse(JSON.stringify(value)));
      },
      async remove(key) {
        map.delete(key);
      },
      async scan({ prefix, after, limit }) {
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
function makeCtx(projectID, storage) {
  const hooksMap = {};
  const addedTools = [];
  const dir = "<local-path>" + projectID;
  const ctx = {
    location: { directory: dir, project: { id: projectID, directory: dir, canonical: dir } },
    options: { storage: "host" },
    storage: storage.api,
    session: { async hook(name, cb) { hooksMap["session:" + name] = cb; return { dispose: async () => {} }; } },
    tool: {
      async hook(name, cb) { hooksMap["tool:" + name] = cb; return { dispose: async () => {} }; },
      async transform(cb) {
        cb({ list: () => addedTools.map((t, i) => ({ ...t, id: String(i) })), get: (id) => addedTools[Number(id)], namespace: () => {}, add: (t) => addedTools.push(t), update: () => {}, remove: () => {} });
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, hooks: hooksMap, addedTools };
}
const tmp = mkdtempSync(join(tmpdir(), "am-priorecall-"));
try {
  const storage = makeStorage();
  storage.map.set("meta:opts", { v: 1, set: { autoCapture: "off", contextGate: true, freezeAfterTokens: 0, cacheTtlMs: 5000 } });
  const { ctx, hooks: h, addedTools } = makeCtx("proj_demo", storage);
  await mod.default.setup(ctx);
  check("setup 注册了 session:context", typeof h["session:context"] === "function", "");
  const add = async (text) => {
    await addedTools[0].execute({ action: "add", q1: true, q2: true, q3: true, kind: "fact", text });
    for (const [k, v] of storage.map) {
      if (k.startsWith("mem:") && v && typeof v.text === "string" && v.text.includes(text.slice(0, 12))) return k;
    }
    return "";
  };
  const idRelP1 = await add("构建规范：必须统一 pnpm 工作区并锁定 lockfile 版本");
  const idUnrelP1 = await add("部署流程：先停服务再发布并校验端口占用情况");
  const idRelP4 = await add("构建明细：提交前必须运行全量回归测试并保留日志");
  check("三条测试记录写入（相关 P1 / 不相关 P1 / 相关 P4）", !!idRelP1 && !!idUnrelP1 && !!idRelP4, [idRelP1, idUnrelP1, idRelP4].join(","));
  if (storage.map.get(idRelP1)) storage.map.get(idRelP1).priority = 1;
  if (storage.map.get(idUnrelP1)) storage.map.get(idUnrelP1).priority = 1;
  if (storage.map.get(idRelP4)) storage.map.get(idRelP4).priority = 4;
  check("测试记录 priority 改写生效（P1/P1/P4）", storage.map.get(idRelP1)?.priority === 1 && storage.map.get(idUnrelP1)?.priority === 1 && storage.map.get(idRelP4)?.priority === 4, JSON.stringify([storage.map.get(idRelP1)?.priority, storage.map.get(idUnrelP1)?.priority, storage.map.get(idRelP4)?.priority]));

  const q = "构建规范 pnpm 依赖怎么统一";
  const rounds = {};
  for (let round = 1; round <= 7; round++) {
    const ev = {
      sessionID: "s-prio-recall",
      model: { providerID: "p", modelID: "deepseek-v3" },
      system: [{ type: "text", text: "SYSTEM-ORIGINAL" }],
      messages: [
        // 每轮增长的大文本（非 system，避免宿主指令变更探测触发冻结），使 gate.turn 递增且 since >= refreshTokens。
        { role: "assistant", content: [{ type: "text", text: "x".repeat(420000 * round) }] },
        { role: "user", id: "u" + round, content: [{ type: "text", text: q }] },
      ],
      options: {},
      agent: "opencode",
      tools: {},
    };
    await h["session:context"](ev);
    const last = ev.messages[ev.messages.length - 1];
    const txt = (last.content || []).map((p) => (p && p.text) || "").join("\n");
    rounds[round] = {
      hasBlock: txt.includes("[agent-memory-context]"),
      hasRelP1: txt.includes("构建规范：必须统一 pnpm"),
      hasUnrelP1: txt.includes("部署流程：先停服务再发布"),
    };
  }
  check("第 1 轮已有注入块", rounds[1].hasBlock === true, JSON.stringify(rounds[1]));
  for (const r of [3, 5, 6, 7]) {
    check(`第 ${r} 轮注入块包含相关 P1（取消轮次闸）`, rounds[r].hasBlock === true && rounds[r].hasRelP1 === true, JSON.stringify(rounds[r]));
  }
  check("不相关 P1 在所有轮次都不进块（按需相关性）", [1, 2, 3, 4, 5, 6, 7].every((r) => rounds[r].hasUnrelP1 === false), JSON.stringify(rounds));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ── 6) hook-bridge 同口径（静态断言：独立 priorityAllowed 已接入 priority-policy）──
const hb = readFileSync(fileURLToPath(new URL("../engine/hook-bridge.mjs", import.meta.url)), "utf8");
check("hook-bridge 使用 priorityPolicyAllowed 且旧轮次取模已删", hb.includes("priorityPolicyAllowed(record)") && !hb.includes("Math.ceil(base / n)"), "");

// ── 7) cleanupExpired 不删 legacy-low（旧 P7–P9 迁 P6 归档）──
const dir = mkdtempSync(join(tmpdir(), "am-prio-clean-"));
try {
  const mem = openMemory({ projectDir: join(dir, "proj"), dataDir: join(dir, "data"), detectRoot: false });
  const past = Date.now() - 1000;
  const r6 = await mem.add({ text: "普通 P6 过期摘要条目", kind: "note", priority: 6, expiresAt: past, ephemeral: true, tags: ["p6"] });
  const rleg = await mem.add({ text: "旧 P9 迁 P6 归档条目", kind: "note", priority: 6, expiresAt: past, ephemeral: true, tags: ["legacy-low", "archived"] });
  const id6 = r6 && r6.id;
  const idLeg = rleg && rleg.id;
  check("两条 P6 测试记录写入", !!id6 && !!idLeg, [id6, idLeg].join(","));
  const r = await cleanupExpired(mem, Date.now());
  check("cleanupExpired：过期普通 P6 被清、legacy-low 保留", r.removed === 1 && mem.store.map.has(idLeg) && !mem.store.map.has(id6), JSON.stringify({ removed: r.removed, legacyStill: mem.store.map.has(idLeg), normalGone: !mem.store.map.has(id6) }));
  mem.flush();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fail ? `PRIORITY RECALL FAIL ${fail}` : "PRIORITY RECALL OK");
process.exit(fail ? 1 : 0);
