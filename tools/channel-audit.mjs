// 1.5.13 第一组确定性修复 P1/W1：只读通道审计工具。
// 用法：node tools/channel-audit.mjs --data-dir <dir> [--json]
// 约束：只读、不打印正文、不创建/修改/删除任何文件；读取真实记忆库需用户当轮明确许可。
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  verificationOf,
  sourceKindOf,
  ordinaryRecallEligible,
  handoffEligible,
  distillIntakeEligible,
  isSuperseded,
  isAutoConclusionRecord,
} from "../engine/memory-consumption-policy.mjs";

function walkJsonl(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walkJsonl(p, out);
    else if (/\.jsonl$/i.test(name)) out.push(p);
  }
  return out;
}

export function auditDataDir(dataDir, { now = Date.now() } = {}) {
  const recordsDir = join(dataDir, "memory.shard", "records");
  const files = walkJsonl(recordsDir);
  const byVerification = {};
  const bySourceKind = {};
  const byPriority = {};
  const counts = {
    files: files.length,
    records: 0,
    ordinaryEligible: 0,
    handoffEligible: 0,
    distillSourceP4P3: 0,
    distillSourceP3P2: 0,
    distillSourceP2P1: 0,
    distillSourceP1P0Candidate: 0,
    autoConclusion: 0,
    superseded: 0,
    unconfirmed: 0,
  };
  for (const f of files) {
    let raw = "";
    try { raw = readFileSync(f, "utf8"); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || typeof rec !== "object" || typeof rec.id !== "string" || typeof rec.text !== "string") continue;
      counts.records++;
      const v = verificationOf(rec);
      byVerification[v] = (byVerification[v] || 0) + 1;
      const sk = sourceKindOf(rec);
      bySourceKind[sk] = (bySourceKind[sk] || 0) + 1;
      const p = Number.isFinite(Number(rec.priority)) ? String(Number(rec.priority)) : "none";
      byPriority[p] = (byPriority[p] || 0) + 1;
      if (ordinaryRecallEligible(rec, { now })) counts.ordinaryEligible++;
      if (handoffEligible(rec, { now })) counts.handoffEligible++;
      if (distillIntakeEligible(rec, { level: 3 })) counts.distillSourceP4P3++;
      if (distillIntakeEligible(rec, { level: 2 })) counts.distillSourceP3P2++;
      if (distillIntakeEligible(rec, { level: 1 })) counts.distillSourceP2P1++;
      if (distillIntakeEligible(rec, { level: 0 })) counts.distillSourceP1P0Candidate++;
      if (isAutoConclusionRecord(rec)) counts.autoConclusion++;
      if (isSuperseded(rec)) counts.superseded++;
      if (rec.candidateStatus === "unconfirmed" || v === "unverified") counts.unconfirmed++;
    }
  }
  return { ok: true, readOnly: true, dataDir, checkedAt: new Date(now).toISOString(), counts, byVerification, bySourceKind, byPriority };
}

function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--data-dir");
  const dataDir = i >= 0 && argv[i + 1] ? argv[i + 1] : "";
  if (!dataDir || argv.includes("--help")) {
    console.log("用法：node tools/channel-audit.mjs --data-dir <dir> [--json]（只读、不打印正文；真实库读取需用户当轮明确许可）");
    process.exit(dataDir ? 0 : 2);
  }
  const result = auditDataDir(dataDir);
  if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log("只读通道审计（不打印正文）");
    console.log("records=" + result.counts.records + " files=" + result.counts.files);
    console.log("ordinaryEligible=" + result.counts.ordinaryEligible + " handoffEligible=" + result.counts.handoffEligible);
    console.log("distill sources=" + JSON.stringify({ p4p3: result.counts.distillSourceP4P3, p3p2: result.counts.distillSourceP3P2, p2p1: result.counts.distillSourceP2P1, p1p0: result.counts.distillSourceP1P0Candidate }));
    console.log("verification=" + JSON.stringify(result.byVerification) + " sourceKind=" + JSON.stringify(result.bySourceKind));
  }
  process.exit(0);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
