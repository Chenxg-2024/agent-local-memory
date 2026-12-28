import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PLUGIN = new URL("../local-memory.ts", import.meta.url);

function makeStorage() {
  const map = new Map();
  const calls = { get: 0, set: 0, remove: 0, scan: 0 };
  return {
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

function makeCtx(projectID, storage) {
  const hooks = {};
  const addedTools = [];
  const dir = "<local-path>" + projectID;
  const ctx = {
    location: { directory: dir, project: { id: projectID, directory: dir, canonical: dir } },
    options: { storage: "host" },
    storage: storage.api,
    session: { async hook(name, cb) { hooks["session:" + name] = cb; return { dispose: async () => {} }; } },
    tool: {
      async hook(name, cb) { hooks["tool:" + name] = cb; return { dispose: async () => {} }; },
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
  return { ctx, hooks, addedTools };
}

const storage = makeStorage();
const { ctx, hooks, addedTools } = makeCtx("proj_probe", storage);
const def = (await import(PLUGIN.href)).default;
await def.setup(ctx);
const tool = addedTools[0];
for (const text of [
  "部署约定：发布代号 ZEBRA 是 8842，必须使用 pnpm 构建",
  "备份约定：每日备份放在 ~/.agent-memory/backups/daily",
  "排障约定：先看 logs/agent-memory.log 的 ERROR 行",
]) {
  await tool.execute({ action: "add", q1: true, q2: true, q3: true, text });
}

const eventOf = (n) => ({
  sessionID: "probe-session",
  model: {},
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: `第${n}轮：备份和发布约定是什么？` }] }],
  options: {},
  agent: "build",
  tools: {},
});

// 预热一次，让语料缓存建立
await hooks["session:context"](eventOf(0));

const rows = [];
for (let i = 1; i <= 5; i++) {
  const before = storage.calls.scan;
  await hooks["session:context"](eventOf(i));
  const after = storage.calls.scan;
  rows.push({ round: i, scans: after - before, hit: after - before === 0 });
}
console.log(JSON.stringify(rows));
const hits = rows.filter((r) => r.hit).length;
console.log(`corpus hit ${hits}/5`);