// 1.5.2：三层账 CLI 测试（临时项目，不碰真实库）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../engine/governance.mjs";
import {
  ledgerAdd,
  ledgerArchive,
  ledgerCheckJson,
  ledgerDelete,
  ledgerJson,
  ledgerMove,
  ledgerQuery,
  ledgerScan,
  ledgerSnapshot,
} from "../engine/ledger.mjs";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
};

const dir = mkdtempSync(join(tmpdir(), "am-ledger-"));
const other = mkdtempSync(join(tmpdir(), "am-ledger-other-"));
try {
  for (const p of [dir, other]) {
    const r = initProject({ project: p, name: p.split(/[\\/]/).pop(), version: "1.5.2" });
    check("init 临时项目 " + p.split(/[\\/]/).pop(), r.ok, r.errors.join(";"));
  }
  const md = join(dir, "docs", "资产台账.md");
  const header = readFileSync(md, "utf8");
  check("台账含项目标识", header.includes("> 项目：") && header.includes("根路径哈希："), "");

  const scan1 = ledgerScan({ project: dir });
  check("scan 初始 missing=0", scan1.ok && scan1.missing.length === 0, JSON.stringify(scan1.missing));

  const j1 = ledgerJson({ project: dir });
  check("json 生成", j1.ok && existsSync(join(dir, "docs", "资产台账.json")), j1.error || "");
  const c1 = ledgerCheckJson({ project: dir });
  check("json 与 md 一致", c1.ok, (c1.problems || []).join(";"));
  const parsedJson = JSON.parse(readFileSync(join(dir, "docs", "资产台账.json"), "utf8"));
  check("json schema 与项目标识", parsedJson.schema === "agent-memory-ledger/1" && parsedJson.project.hash.length === 12, "");

  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "note-a.md"), "# A\n", "utf8");
  const add = ledgerAdd({ project: dir, row: { name: "note-a.md", type: "文档", position: "docs/note-a.md", desc: "测试文档 A", fn: "测试", keywords: "note;A" }, reason: "测试新增" });
  check("add 分配 A-0004", add.ok && add.seq === "A-0004", add.error || "");
  const addDup = ledgerAdd({ project: dir, row: { name: "note-a.md", type: "文档", position: "docs/note-a.md" } });
  check("add 重复拒绝", addDup.ok === false && /重复资产/.test(addDup.error), addDup.error || "");
  const scan2 = ledgerScan({ project: dir });
  check("add 后 scan missing=0", scan2.ok && scan2.missing.length === 0, JSON.stringify(scan2.missing));

  const mv = ledgerMove({ project: dir, seq: "A-0004", to: "docs/note-b.md", reason: "测试移动" });
  check("move 更新位置", mv.ok && mv.from === "docs/note-a.md" && mv.to === "docs/note-b.md", mv.error || "");
  const mvMissing = ledgerMove({ project: dir, seq: "A-9999", to: "docs/x.md" });
  check("move 缺序号拒绝", mvMissing.ok === false, "");

  const q = ledgerQuery({ project: dir, keyword: "note-b" });
  check("query 关键词命中", q.ok && q.total === 1 && q.rows[0]["序号"] === "A-0004", "total=" + (q.total || 0));
  const qv = ledgerQuery({ project: dir, validity: "生效" });
  check("query 按有效性", qv.ok && qv.rows.every((r) => r["有效性"] === "生效"), "");

  const snap = ledgerSnapshot({ project: dir });
  check("snapshot 生成快照", snap.ok && existsSync(join(dir, "history", "ledger")), snap.error || "");
  const auditFiles = existsSync(join(dir, "history", "ledger")) ? readdirSync(join(dir, "history", "ledger")).filter((n) => n.startsWith("audit-")) : [];
  check("审计 jsonl 存在", auditFiles.length > 0, auditFiles.join(","));

  mkdirSync(join(dir, "output"), { recursive: true });
  writeFileSync(join(dir, "docs", "1.5.1-DELIVERY.md"), "# 1.5.1 交付\n", "utf8");
  writeFileSync(join(dir, "output", "pkg-1.5.1-20260101." + "z" + "ip"), "stub", "utf8");
  const addDoc = ledgerAdd({ project: dir, row: { name: "1.5.1-DELIVERY.md", type: "文档", position: "docs/1.5.1-DELIVERY.md", keywords: "交付" } });
  check("add 旧版文档", addDoc.ok, addDoc.error || "");
  const dry = ledgerArchive({ project: dir, version: "1.5.1", dryRun: true });
  check("archive dry-run 列出 2 项", dry.ok && dry.plan.length === 2, "plan=" + (dry.plan || []).length);
  const applied = ledgerArchive({ project: dir, version: "1.5.1", apply: true });
  check("archive 移动文件", applied.ok && applied.moved.length === 2 && !existsSync(join(dir, "docs", "1.5.1-DELIVERY.md")), applied.error || "");
  const mdAfter = readFileSync(md, "utf8");
  check("archive 更新台账有效性", mdAfter.includes("历史归档") && mdAfter.includes("history/1.5.1/1.5.1-DELIVERY.md"), "");
  const j2 = ledgerJson({ project: dir });
  const c2 = ledgerCheckJson({ project: dir });
  check("archive 后 json 重新生成一致", j2.ok && c2.ok, (c2.problems || []).join(";"));

  const del = ledgerDelete({ project: dir, seq: "A-0004", reason: "测试删除" });
  check("delete 改历史归档", del.ok && del.validity === "历史归档", del.error || "");
  const delBad = ledgerDelete({ project: dir, seq: "A-0004", validity: "生效" });
  check("delete 非法有效性拒绝", delBad.ok === false, "");

  // 跨项目：把 A 的台账复制到 B，B 写入必须拒绝。
  writeFileSync(join(other, "docs", "资产台账.md"), readFileSync(md, "utf8"), "utf8");
  const cross = ledgerAdd({ project: other, row: { name: "x.md", type: "文档", position: "docs/x.md" } });
  check("跨项目写入拒绝", cross.ok === false && /不一致/.test(cross.error), cross.error || "");

  const noRoot = ledgerScan({ project: join(dir, "docs") });
  check("非项目根拒绝", noRoot.ok === false, noRoot.error || "");
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
}

console.log(fail ? `LEDGER FAIL ${fail}` : "LEDGER OK");
process.exit(fail ? 1 : 0);
