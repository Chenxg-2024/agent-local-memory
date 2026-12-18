// Skill 使用次数：从本机 OpenCode 会话库统计 skill 工具调用，作为优先级分层依据。
// 结果缓存 60s；只读打开数据库，不写入任何宿主数据。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveDataDir } from "./paths.mjs";

let cached = { ts: 0, counts: {} };

function candidateDbs() {
  const home = homedir();
  const out = [
    join(home, ".local", "share", "opencode", "opencode.db"),
    join(home, ".config", "opencode", "opencode.db"),
    join(home, ".opencode", "opencode.db"),
    join(home, ".local", "share", "loomy", "opencode", "opencode.db"),
    join(home, ".local", "share", "loomy", "opencode.db"),
  ];
  try {
    for (const e of readdirSync("C:\\Users\\Public\\Loomy", { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      out.push(join("C:\\Users\\Public\\Loomy", e.name, "opencode", "opencode.db"));
      out.push(join("C:\\Users\\Public\\Loomy", e.name, "opencode", "opencode", "opencode.db"));
    }
  } catch {}
  const seen = new Set();
  return out.filter((p) => {
    if (seen.has(p) || !existsSync(p)) return false;
    seen.add(p);
    return true;
  });
}

function mergeLedger(counts) {
  // 预留：宿主插件以后可把 skill.invoke 累计写到这里（JSON: { name: count }）。
  const file = join(resolveDataDir(), "_skills", "usage.json");
  try {
    if (!existsSync(file) || statSync(file).size > 1024 * 1024) return;
    const j = JSON.parse(readFileSync(file, "utf8"));
    for (const [k, v] of Object.entries(j || {})) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) counts[k] = (counts[k] || 0) + n;
    }
  } catch {}
}

export async function skillUsageCounts() {
  if (Date.now() - cached.ts < 60000) return cached.counts;
  const counts = {};
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return cached.counts;
  }
  for (const file of candidateDbs()) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const rows = db
        .prepare("select data from session_part where type='tool' and data like '%\"name\":\"skill\"%'")
        .all();
      for (const row of rows) {
        let d;
        try {
          d = JSON.parse(String(row.data));
        } catch {
          continue;
        }
        if (!d || d.name !== "skill") continue;
        const input = (d.state && d.state.input) || {};
        const key = String(input.name || input.id || "").trim();
        if (key) counts[key] = (counts[key] || 0) + 1;
      }
    } catch {
      // DB 被占用 / 旧 schema：跳过该库
    } finally {
      try {
        if (db) db.close();
      } catch {}
    }
  }
  mergeLedger(counts);
  cached = { ts: Date.now(), counts };
  return counts;
}
