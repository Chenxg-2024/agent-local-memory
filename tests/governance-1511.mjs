import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../docs/PLAN.md", import.meta.url)) && !__pubExists(new URL("../PLAN.md", import.meta.url))) {
  console.log("SKIP governance-1511 依赖内部治理文档（PLAN/REVIEW，公开源码仓未分发）");
  process.exit(77);
}
// 1.5.11：交付治理 + WAL 治理检查（install-state 默认拒绝 / installer 重试 / no-store 跳过）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliveryGovernanceCheck } from "../tools/delivery-governance-check.mjs";
import { walGovernanceCheck } from "../tools/wal-governance-check.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};
const root = mkdtempSync(join(tmpdir(), "am-gov1511-"));
const home = join(root, "home");
const data = join(home, ".agent-memory");
mkdirSync(home, { recursive: true });

try {
  const expectedVersion = JSON.parse(readFileSync("project-meta.json", "utf8")).version;
  const pkg = deliveryGovernanceCheck({ package: process.cwd() });
  check("交付检查：当前包/仓通过", pkg.ok === true && pkg.version === expectedVersion, JSON.stringify({ ok: pkg.ok, v: pkg.version, want: expectedVersion, errors: pkg.errors }));

  const noStore = walGovernanceCheck({ home, skipDoctor: true });
  check("WAL：无 store 跳过", noStore.status === "skipped" && noStore.reason === "no-store", JSON.stringify(noStore));

  mkdirSync(join(data, "memory.shard"), { recursive: true });
  writeFileSync(join(data, "memory.shard", "state.json"), "{}", "utf8");
  writeFileSync(join(data, "memory.shard", "meta.json"), "{}", "utf8");
  const wal = walGovernanceCheck({ home, skipDoctor: true });
  check("WAL：state/meta 可解析", wal.status === "pass" && wal.ok === true, JSON.stringify(wal));
  writeFileSync(join(data, "memory.shard", "state.json"), "{broken", "utf8");
  const bad = walGovernanceCheck({ home, skipDoctor: true });
  check("WAL：state 损坏 hard fail", bad.status === "fail" && bad.hard.includes("state-read-failed"), JSON.stringify(bad));

  writeFileSync(join(data, "install-state.json"), JSON.stringify({ version: "1.5.11", status: "data-repair-needed", reason: "x" }), "utf8");
  const blocked = deliveryGovernanceCheck({ home });
  check("install-state 默认阻断", blocked.ok === false && blocked.errors.includes("install-state=data-repair-needed") && Array.isArray(blocked.fix), JSON.stringify(blocked.errors));
  const retry = deliveryGovernanceCheck({ home, installer: true, precopy: true });
  check("installer 模式允许重试", retry.ok === true && retry.warnings.length >= 1, JSON.stringify(retry.warnings));
  rmSync(join(data, "install-state.json"), { force: true });
  const cleared = deliveryGovernanceCheck({ home, installer: true });
  check("state 清理后通过", cleared.ok === true, JSON.stringify(cleared));
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
console.log(fail ? "\nGOVERNANCE 1511 FAIL " + fail : "\nGOVERNANCE 1511 OK");
process.exit(fail ? 1 : 0);
