// Hindsight bank discovery + import tests (no real Hindsight needed)
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import {
  listHindsightBanks,
  matchBank,
  detectHindsightConfig,
  collectMemories,
  importMemories,
} from "../engine/importer.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const banks = [
  { bank_id: "hermes_memory", fact_count: 3, last_write_at: "2026-11-18T08:15:33Z" },
  { bank_id: "team_repo", fact_count: 1, last_write_at: "2026-11-17T00:00:00Z" },
];
const memories = [];
for (let i = 0; i < 1100; i++) {
  memories.push({
    id: "m-" + i,
    text: i === 0 ? "重复文本用于去重" : "记忆条目 " + i + " 关于部署与备份",
    date: "2026-11-1" + (i % 9) + "T00:00:00Z",
    fact_type: i % 7 === 0 ? "observation" : "world",
  });
}
memories.push({ id: "m-dup", text: "重复文本用于去重", date: "2026-11-18T00:00:00Z" });

let bankMode = "multi";
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/v1/default/banks") {
    const list = bankMode === "one" ? [banks[0]] : bankMode === "none" ? [] : banks;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ banks: list, total: list.length }));
    return;
  }
  const m = url.pathname.match(/^\/v1\/default\/banks\/([^/]+)\/memories\/list$/);
  if (m) {
    const bank = decodeURIComponent(m[1]);
    if (bank !== "hermes_memory" && bank !== "team_repo") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "Bank not found" }));
      return;
    }
    const limit = Number(url.searchParams.get("limit") || 500);
    const offset = Number(url.searchParams.get("offset") || 0);
    const items = memories.slice(offset, offset + limit);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items, total: memories.length }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ detail: "not found" }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const listed = await listHindsightBanks({ url: base });
check("列出全部 bank", listed.length === 2 && listed[0].id === "hermes_memory", JSON.stringify(listed));
check("bank 映射事实数与时间", listed[0].facts === 3 && listed[0].lastWrite.startsWith("2026-11-18"), JSON.stringify(listed[0]));

check("精确匹配 bank", (matchBank(banks, "team_repo").id || matchBank(banks, "team_repo").bank_id) === "team_repo", "");
check("唯一前缀匹配 bank", (matchBank(banks, "hermes").id || matchBank(banks, "hermes").bank_id) === "hermes_memory", "hermes_memory");
check("唯一前缀 team 命中 team_repo", (matchBank(banks, "team").id || matchBank(banks, "team").bank_id) === "team_repo", "");
check("多前缀歧义不猜", matchBank([{ id: "team_a" }, { id: "team_b" }], "team") === null, "");
check("不存在返回 null", matchBank(banks, "nope") === null, "");

// Hermes config detection (JSON and YAML)
const home = mkdtempSync(join(tmpdir(), "am-hs-home-"));
mkdirSync(join(home, "hindsight"), { recursive: true });
writeFileSync(join(home, "hindsight", "config.json"), JSON.stringify({ api_url: "http://hs:8888", bank_id: "hermes_memory" }));
const dJson = detectHindsightConfig({ hermesHome: home, home });
check("从 Hermes JSON 配置识别", dJson && dJson.url === "http://hs:8888" && dJson.bank === "hermes_memory", JSON.stringify(dJson));

const home2 = mkdtempSync(join(tmpdir(), "am-hs-home2-"));
writeFileSync(join(home2, "config.yaml"), "memory:\n  provider: hindsight\n  hindsight:\n    url: http://yaml-hs:8888\n    bank_id: repo_bank\nmodel:\n  provider: x\n");
const dYaml = detectHindsightConfig({ hermesHome: home2, home });
check("从 config.yaml 识别", dYaml && dYaml.url === "http://yaml-hs:8888" && dYaml.bank === "repo_bank", JSON.stringify(dYaml));

// collect: explicit bank, pagination
const collected = await collectMemories({ sources: ["hindsight"], hindsightUrl: base, hindsightBank: "hermes_memory" });
check("分页采集完整（1101 条）", collected.length === 1101, "got=" + collected.length);
check("时间与来源映射", collected[0].ts > 0 && collected[0].source === "hindsight", JSON.stringify({ ts: collected[0].ts, source: collected[0].source }));

// unique bank auto-select
bankMode = "one";
const auto = await collectMemories({ sources: ["hindsight"], hindsightUrl: base });
check("唯一 bank 自动选择", auto.length === 1101, "got=" + auto.length);

// ambiguous bank must fail loudly
bankMode = "multi";
let ambiguous = null;
try {
  await collectMemories({ sources: ["hindsight"], hindsightUrl: base });
} catch (err) {
  ambiguous = err;
}
check("多 bank 不静默猜测", ambiguous && ambiguous.code === "HINDSIGHT_BANK" && ambiguous.candidates.length === 2, ambiguous && ambiguous.message);

// import + dedupe
bankMode = "multi";
const dataDir = mkdtempSync(join(tmpdir(), "am-hs-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-hs-proj-"));
const mem = openMemory({ projectDir, dataDir });
const stats1 = await importMemories(mem, collected, {});
const stats2 = await importMemories(mem, collected, {});
check("导入写入 1100 条（1 条重复）", stats1.written === 1100 && stats1.duplicates === 1, JSON.stringify({ w: stats1.written, d: stats1.duplicates }));
check("重复导入全部判重", stats2.written === 0 && stats2.duplicates === 1101, JSON.stringify({ w: stats2.written, d: stats2.duplicates }));
const st = await mem.stats();
check("库内条目与写入一致", st.visible === 1100, "visible=" + st.visible);

// no URL -> source is skipped silently for "all", explicit error is CLI-level
const empty = await collectMemories({ sources: ["hindsight"], hindsightUrl: "" });
check("无地址时返回空集合", empty.length === 0, "got=" + empty.length);

// "all" must not pull Hindsight without an explicit source + confirmed bank
const allSources = await collectMemories({ sources: ["all"], home, hindsightUrl: base });
check("source=all 不含 Hindsight", allSources.every((r) => r.source !== "hindsight"), "n=" + allSources.length);

mem.flush();
server.close();
console.log(fail === 0 ? "\nHINDSIGHT OK" : "\nHINDSIGHT FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);