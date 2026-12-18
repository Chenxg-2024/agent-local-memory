// 1.5.11：post-pack-clean 白名单/负向保留/锁跳过。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPostPackClean, planPostPackClean } from "../tools/post-pack-clean.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const base = mkdtempSync(join(tmpdir(), "am-ppc-"));
const src = join(base, "src");
const stage = join(base, "alm-stage-9.9.9");
mkdirSync(join(src, ".test-sandbox"), { recursive: true });
mkdirSync(join(src, "logs"), { recursive: true });
writeFileSync(join(src, "logs", "tmp-keep.log"), "keep", "utf8");
mkdirSync(join(src, "output"), { recursive: true });
writeFileSync(join(src, "output", "keep.zip"), "keep", "utf8");
mkdirSync(join(src, "history"), { recursive: true });
writeFileSync(join(src, "history", "keep.zip"), "keep", "utf8");
mkdirSync(join(src, "docs"), { recursive: true });
writeFileSync(join(src, "docs", "keep.md"), "keep", "utf8");
mkdirSync(stage, { recursive: true });
writeFileSync(join(stage, "x.bin"), "12345", "utf8");

try {
  const plan = planPostPackClean({ version: "9.9.9", stageDir: stage, sourceRoot: src });
  check("计划只含 stage + sandbox", plan.length === 2 && plan.some((p) => p.kind === "stage") && plan.some((p) => p.kind === "sandbox"), JSON.stringify(plan.map((p) => p.path)));
  const dry = runPostPackClean({ version: "9.9.9", stageDir: stage, sourceRoot: src, apply: false });
  check("默认 dry-run 不删", dry.dryRun === true && existsSync(stage) && existsSync(join(src, ".test-sandbox")), JSON.stringify(dry));
  const apply = runPostPackClean({ version: "9.9.9", stageDir: stage, sourceRoot: src, apply: true });
  check("apply 删除 stage 与 sandbox", apply.dryRun === false && !existsSync(stage) && !existsSync(join(src, ".test-sandbox")), JSON.stringify(apply));
  check("负向保留 logs/tmp-*", existsSync(join(src, "logs", "tmp-keep.log")));
  check("负向保留 output/history/docs", existsSync(join(src, "output", "keep.zip")) && existsSync(join(src, "history", "keep.zip")) && existsSync(join(src, "docs", "keep.md")));

  mkdirSync(join(src, ".test-sandbox"), { recursive: true });
  writeFileSync(join(src, ".test-sandbox", ".lock"), "1", "utf8");
  const locked = runPostPackClean({ version: "9.9.9", stageDir: stage, sourceRoot: src, apply: true });
  check("测试锁存在时跳过 sandbox", locked.skipped.some((s) => s.kind === "sandbox") && existsSync(join(src, ".test-sandbox", ".lock")), JSON.stringify(locked.skipped));
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nPOST PACK CLEAN FAIL " + fail : "\nPOST PACK CLEAN OK");
process.exit(fail ? 1 : 0);
