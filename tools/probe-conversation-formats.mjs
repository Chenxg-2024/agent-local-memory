// 1.5.13 第 0 步只读探针：扫描 5 个宿主会话格式，输出字段名/条数/时延/哈希（绝不打印正文）。
// 用法：
//   node tools/probe-conversation-formats.mjs [--out <json>] [--max-sessions N] [--roots-json <json>]
// 默认读取真实白名单宿主根（只读）；--roots-json 可传 fixture 根（对象：{opencode,loomy,codex,workbuddy,pi}）。
// 测试/未显式传 roots 且处于测试隔离状态时自动返回空 hosts，绝不访问真实宿主路径。
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOST_IDS,
  READER_FIELD_ASSUMPTIONS,
  testIsolationActive,
  __test as csTest,
} from "../engine/conversation-sync.mjs";

function sha16(text) {
  return createHash("sha256").update(String(text == null ? "" : text)).digest("hex").slice(0, 16);
}

function shortErr(err) {
  return String((err && err.message) || err || "error").replace(/\s+/g, " ").slice(0, 120);
}

function readHead(file, maxBytes) {
  let fd = null;
  try {
    const st = statSync(file);
    const length = Math.min(maxBytes, st.size);
    if (length <= 0) return "";
    const buf = Buffer.alloc(length);
    fd = openSync(file, "r");
    readSync(fd, buf, 0, length, 0);
    return buf.toString();
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function latestFromTurns(turns, now) {
  let latest = null;
  let turnCount = 0;
  let assistantCount = 0;
  let markerUserMessages = 0;
  for (const t of turns || []) {
    turnCount++;
    if (!t || !t.assistantText) continue;
    assistantCount++;
    if (t.hasMarker) markerUserMessages++;
    const ts = Number(t.assistantTs) || 0;
    if (!latest || ts >= latest.ts) latest = { text: String(t.assistantText), ts };
  }
  return {
    turnCount,
    assistantCount,
    markerUserMessages,
    latestAssistant: latest
      ? {
          length: latest.text.length,
          sha256: sha16(latest.text),
          ts: latest.ts,
          ageMs: latest.ts > 0 ? Math.max(0, now - latest.ts) : null,
        }
      : null,
  };
}

function collectFieldNamesFromHead(file) {
  const names = new Set();
  const nested = new Set();
  const head = readHead(file, 64 * 1024);
  let parsed = 0;
  for (const line of head.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    parsed++;
    for (const k of Object.keys(obj).slice(0, 30)) names.add(k);
    if (obj.message && typeof obj.message === "object") {
      for (const k of Object.keys(obj.message).slice(0, 20)) nested.add("message." + k);
    }
    if (obj.payload && typeof obj.payload === "object" && names.size < 30) {
      for (const k of Object.keys(obj.payload).slice(0, 20)) nested.add("payload." + k);
    }
    if (parsed >= 8) break;
  }
  return { fieldNames: [...names].slice(0, 40), nestedFieldNames: [...nested].slice(0, 40) };
}

async function probeSqliteHost(host, entries, now, maxSessions, warnings) {
  const dbs = csTest.findSqliteDbs(host, entries);
  const DbCtor = await csTest.loadSqlite();
  const schemaInfo = [];
  const indexes = [];
  const hostResult = {
    host,
    enabled: true,
    sourceType: "sqlite-readonly",
    sourceCount: dbs.length,
    sessionCount: 0,
    unmappedFiles: 0,
    schema: schemaInfo,
    indexes,
    sampledSessions: 0,
    turnCount: 0,
    assistantCount: 0,
    markerUserMessages: 0,
    latestAssistant: null,
    assumptions: READER_FIELD_ASSUMPTIONS[host] || null,
  };
  if (!DbCtor) {
    hostResult.enabled = false;
    hostResult.reason = "node-sqlite-unavailable";
    return hostResult;
  }
  const metas = [];
  for (const dbFile of dbs) {
    let db = null;
    try {
      db = new DbCtor(dbFile, { readOnly: true });
      const schema = csTest.inspectSqlite(db);
      schemaInfo.push({
        source: basename(dbFile),
        tables: Object.keys(schema.tables)
          .slice(0, 30)
          .map((table) => ({ table, columns: (schema.tables[table] || []).slice(0, 24) })),
      });
      try {
        const idxRows = db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type='index'").all();
        for (const row of idxRows.slice(0, 40)) indexes.push({ name: String(row.name), table: String(row.tbl_name) });
      } catch {}
    } catch (err) {
      warnings.push(host + ":db-open-error:" + shortErr(err));
      continue;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
    const map = {};
    map[host] = [dbFile];
    try {
      const dbMetas = await csTest.enumerateHostSessions(map, warnings);
      metas.push(...dbMetas);
    } catch (err) {
      warnings.push(host + ":enumerate-error:" + shortErr(err));
    }
  }
  hostResult.sessionCount = metas.length;
  metas.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
  const samples = metas.slice(0, Math.max(1, maxSessions));
  hostResult.sampledSessions = samples.length;
  const dbCache = new Map();
  dbCache.DatabaseSync = DbCtor;
  const live = [];
  try {
    for (const meta of samples) {
      const read = csTest.readSqliteSessionTurns(host, meta, null, dbCache);
      if (read && !read.error && !read.missing) live.push(...(read.turns || []));
    }
  } finally {
    for (const entry of dbCache.values()) {
      if (entry && entry.db) {
        try {
          entry.db.close();
        } catch {}
      }
    }
  }
  const counts = latestFromTurns(live, now);
  hostResult.turnCount = counts.turnCount;
  hostResult.assistantCount = counts.assistantCount;
  hostResult.markerUserMessages = counts.markerUserMessages;
  hostResult.latestAssistant = counts.latestAssistant;
  const dbMtime = dbs.reduce((m, f) => Math.max(m, mtimeOf(f), mtimeOf(f + "-wal")), 0);
  hostResult.storeMtimeMs = dbMtime || null;
  hostResult.storeMtimeDeltaMs = hostResult.latestAssistant && hostResult.latestAssistant.ts && dbMtime ? Math.round(dbMtime - hostResult.latestAssistant.ts) : null;
  return hostResult;
}

function probeJsonlHost(host, entries, now, maxSessions, warnings) {
  const files = csTest.findJsonlFiles(entries);
  const metas = [];
  let unmapped = 0;
  for (const file of files) {
    try {
      const meta = csTest.readJsonlMeta(host, file);
      if (meta && meta.projectCwd) metas.push(meta);
      else unmapped++;
    } catch (err) {
      warnings.push(host + ":meta-error:" + shortErr(err));
    }
  }
  const fieldUnion = new Set();
  const nestedUnion = new Set();
  for (const f of files.slice(0, 3)) {
    const got = collectFieldNamesFromHead(f);
    for (const n of got.fieldNames) fieldUnion.add(n);
    for (const n of got.nestedFieldNames) nestedUnion.add(n);
  }
  metas.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
  const samples = metas.slice(0, Math.max(1, maxSessions));
  const live = [];
  for (const meta of samples) {
    const read = csTest.readJsonlSessionTurns(host, meta, null, null);
    if (read && !read.error) live.push(...(read.turns || []));
  }
  const counts = latestFromTurns(live, now);
  const latestMtime = samples.reduce((m, meta) => Math.max(m, Number(meta.mtimeMs) || mtimeOf(meta.file)), 0);
  const hostResult = {
    host,
    enabled: true,
    sourceType: "jsonl",
    sourceCount: files.length,
    sessionCount: metas.length,
    unmappedFiles: unmapped,
    fieldNames: [...fieldUnion].slice(0, 40),
    nestedFieldNames: [...nestedUnion].slice(0, 40),
    sampledSessions: samples.length,
    turnCount: counts.turnCount,
    assistantCount: counts.assistantCount,
    markerUserMessages: counts.markerUserMessages,
    latestAssistant: counts.latestAssistant,
    assumptions: READER_FIELD_ASSUMPTIONS[host] || null,
  };
  hostResult.storeMtimeMs = latestMtime || null;
  hostResult.storeMtimeDeltaMs =
    hostResult.latestAssistant && hostResult.latestAssistant.ts && latestMtime
      ? Math.round(latestMtime - hostResult.latestAssistant.ts)
      : null;
  return hostResult;
}

/**
 * 只读探针（不打印正文）。返回结构化结果：
 * { generatedAt, mode, privacy, hosts: {host: {...}}, enabledReaders, enabledCount, notes, warnings }
 */
export async function probeConversationFormats(options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const maxSessions = Math.max(1, Math.min(10, Number(options.maxSessions) || 3));
  const warnings = [];
  let hostsMap = {};
  let mode = "real-default";
  if (options.roots !== undefined) {
    const parsed = csTest.rootsFromValue(options.roots);
    if (parsed.disabled) {
      hostsMap = {};
      mode = "roots-none";
      warnings.push(parsed.reason || "roots-none");
    } else {
      hostsMap = parsed.hosts;
      mode = "explicit-roots";
    }
  } else if (testIsolationActive()) {
    hostsMap = {};
    mode = "test-isolation";
    warnings.push("test-isolation-no-roots");
  } else {
    hostsMap = csTest.defaultHostRoots();
  }
  const result = {
    generatedAt: new Date(now).toISOString(),
    mode,
    privacy: "仅输出字段名/条数/时延/哈希，不包含任何消息正文；宿主库只读",
    hosts: {},
    enabledReaders: [],
    enabledCount: 0,
    notes: [
      "样本最多取最近 maxSessions 个会话；条数为采样值",
      "落盘时延以最近 assistant 文本时间戳与当前时间/库 mtime 估算（latestAssistant.ageMs / storeMtimeDeltaMs）；turn 结束可读时延需宿主端到端验证",
      "markerUserMessages>0 表示会话库用户消息可见 handoff marker（可判断 onContext/transform 改写是否持久化）",
      "Loomy 路径归属与钩子存在性仍需人工确认；启用 reader<2 时功能标部分实现",
      "fixture 关键字段名须与本探针输出/READER_FIELD_ASSUMPTIONS 一致",
    ],
    warnings,
  };
  for (const host of HOST_IDS) {
    const entries = hostsMap[host] || [];
    if (!entries.length) {
      result.hosts[host] = { host, enabled: false, sourceCount: 0, sessionCount: 0, reason: mode === "explicit-roots" ? "no-roots" : mode };
      continue;
    }
    const t0 = Date.now();
    try {
      const probed =
        host === "opencode" || host === "loomy"
          ? await probeSqliteHost(host, entries, now, maxSessions, warnings)
          : probeJsonlHost(host, entries, now, maxSessions, warnings);
      probed.elapsedMs = Date.now() - t0;
      result.hosts[host] = probed;
      if (probed.sourceCount > 0) result.enabledReaders.push(host);
    } catch (err) {
      warnings.push(host + ":probe-error:" + shortErr(err));
      result.hosts[host] = { host, enabled: false, error: shortErr(err), elapsedMs: Date.now() - t0 };
    }
  }
  result.enabledCount = result.enabledReaders.length;
  return result;
}

function usageText() {
  return [
    "用法：node tools/probe-conversation-formats.mjs [--out <json>] [--max-sessions N] [--roots-json <json>]",
    "  --out <json>         同时把探针 JSON 写入文件（目录自动创建）",
    "  --max-sessions N     每个宿主采样的最近会话数（1–10，默认 3）",
    "  --roots-json <json>  覆盖 5 宿主根（fixture 测试用）；不传则只读真实白名单根",
    "输出只含字段名/条数/时延/哈希，不含正文。",
  ].join("\n");
}

function parseCli(argv) {
  const out = { outPath: "", rootsJson: "", maxSessions: 3, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out.outPath = String(argv[++i] || "");
    else if (a === "--roots-json") out.rootsJson = String(argv[++i] || "");
    else if (a === "--max-sessions") out.maxSessions = Number(argv[++i] || 3);
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log(usageText());
    process.exit(0);
  }
  try {
    let roots;
    if (cli.rootsJson) roots = JSON.parse(cli.rootsJson);
    const result = await probeConversationFormats({ roots, maxSessions: cli.maxSessions });
    const text = JSON.stringify(result, null, 2);
    console.log(text);
    if (cli.outPath) {
      const target = resolve(cli.outPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text + "\n", "utf8");
    }
    process.exit(0);
  } catch (err) {
    console.error("probe error: " + shortErr(err));
    process.exit(1);
  }
}
