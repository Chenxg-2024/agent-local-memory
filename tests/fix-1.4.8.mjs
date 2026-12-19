// 1.4.8 回归：窗口补齐、墓碑影子、WAL 清理、注入预算分档、跨层去重、宿主注入块过滤。
// 全部在临时目录里跑，不碰真实记忆库。
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalStore } from "../engine/shard.mjs";
import { __olmTestHooks as h } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass++;
    console.log("PASS  " + name);
  } else {
    fail++;
    console.log("FAIL  " + name + (detail ? "  :: " + detail : ""));
  }
};

const M = "mem" + ":";
const tmpRoot = () => mkdtempSync(join(tmpdir(), "olm148-"));

/** 造一条最小可载入的记录（kind=note，项目域）。 */
const rec = (i, pid = "p_test") => ({
  id: M + "u_fix_" + i,
  kind: "note",
  scope: "project",
  projectID: pid,
  priority: 4,
  ts: 1700000000000 + i,
  title: "测试记录 " + i,
  text: "测试内容 " + i + "，用于窗口补齐回归。",
});

const writeMany = async (store, n, pid) => {
  await store.transaction(async (tx) => {
    for (let i = 0; i < n; i++) tx.set(rec(i, pid).id, rec(i, pid));
  });
};

// ── A. 窗口补齐：窗口丢了，载入时要按分片重建 ──
{
  const base = join(tmpRoot(), "m");
  const s1 = new JournalStore(base);
  await s1.ensureLoaded();
  await writeMany(s1, 60);
  const statePath = join(base + ".shard", "state.json");
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  const recentPrefix = "meta" + ":recent" + ":";
  const factsPrefix = "meta" + ":facts" + ":";
  let removed = 0;
  for (const k of Object.keys(st)) {
    if (k.startsWith(recentPrefix) || k.startsWith(factsPrefix)) {
      delete st[k];
      removed++;
    }
  }
  writeFileSync(statePath, JSON.stringify(st), "utf8");
  const s2 = new JournalStore(base);
  s2.loadSync();
  const win = s2.map.get(recentPrefix + "p:p_test");
  const n = Array.isArray(win) ? win.length : 0;
  check("A1 窗口丢失后载入自动重建", n >= 60, `移除窗口键=${removed} 重建后窗口=${n}`);
  const count = Number(s2.map.get("meta" + ":count" + ":p:p_test") || 0);
  check("A2 计数与窗口一致", count >= 60, `count=${count}`);
}

// ── B. 墓碑：普通写入不再追加影子；删除写 r；复活写 s ──
{
  const base = join(tmpRoot(), "m");
  const s = new JournalStore(base);
  await s.ensureLoaded();
  await writeMany(s, 5);
  const tomb = join(base + ".shard", "tombstones.jsonl");
  const rows = () => (existsSync(tomb) ? readFileSync(tomb, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0);
  check("B1 普通写入不追加影子记录", rows() === 0, `行数=${rows()}`);

  await s.transaction(async (tx) => tx.remove(rec(0).id));
  check("B2 删除写一条 r 记录", rows() === 1, `行数=${rows()}`);

  await s.transaction(async (tx) => tx.set(rec(0).id, rec(0)));
  check("B3 复活写一条 s 记录", rows() === 2, `行数=${rows()}`);

  await writeMany(s, 3);
  check("B4 后续普通写入不再增长", rows() === 2, `行数=${rows()}`);
}

// ── C. WAL：compact 清理历史文件，保留当天 ──
{
  const base = join(tmpRoot(), "m");
  const s = new JournalStore(base);
  await s.ensureLoaded();
  const walDir = join(base + ".shard", "wal");
  mkdirSync(walDir, { recursive: true });
  const today = new Date();
  const day = (d) => d.toISOString().slice(0, 10) + ".jsonl";
  const todayName = day(today);
  const oldName = "2000-01-01.jsonl";
  writeFileSync(join(walDir, oldName), "{}\n", "utf8");
  writeFileSync(join(walDir, todayName), "{}\n", "utf8");
  const archived = await s.archiveWal({ auto: false });
  const left = readdirSync(walDir);
  check("C1 历史 WAL 已归档", !left.includes(oldName), left.join(","));
  check("C2 当天 WAL 一并归档", !left.includes(todayName) && existsSync(join(archived.archivedDir, todayName)), left.join(","));
}

// ── D. 注入预算按档收紧 ──
{
  check("D1 192k 档预算=500", h.deltaBudgetOf(192000) === 500, String(h.deltaBudgetOf(192000)));
  check("D2 64k 档预算=300", h.deltaBudgetOf(64000) === 300, String(h.deltaBudgetOf(64000)));
  const plan = h.contextPlan(150000);
  check("D3 150k 上下文预算被压到 500", plan.budgetTokens <= 500, "budget=" + plan.budgetTokens);
}

// ── E. 跨层同内容去重（前缀差异也能识别） ──
{
  const factText = "个人背景\n中文母语，技术讨论中英文术语自然混用。沟通风格极简高效，惯用命令式指令。";
  const noteText = "中文母语，技术讨论中英文术语自然混用。沟通风格极简高效，惯用命令式指令。";
  const seen = new Set([h.headKeyOf(factText)]);
  check("E1 同内容跨层判定为重复", h.isDuplicateText(h.headKeyOf(noteText), seen), h.headKeyOf(noteText).slice(0, 24));
  const other = h.headKeyOf("安装器需要补 --project 参数，否则项目域会落到错误目录。");
  check("E2 不同内容不误判", !h.isDuplicateText(other, seen), other.slice(0, 24));
}

// ── F. 宿主注入块不进捕获 ──
{
  check("F1 目标提示被过滤", h.isHostInjectedText("A goal is now active for this session. Work toward it across turns."));
  check("F2 untrusted_objective 被过滤", h.isHostInjectedText("<untrusted_objective>\n继续任务"));
  check("F3 工具包装被过滤", h.isHostInjectedText('<shell id="sh_abc" state="completed" command="cd x">'));
  check("F4 正常用户问题不被过滤", !h.isHostInjectedText("安装器为什么老是提示重复插件入口？"));
}

console.log("\n结果：" + pass + "/" + (pass + fail) + " 通过，失败 " + fail);
if (fail) process.exit(1);
