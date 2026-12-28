// Author: Ansel · Chen
// 1.6.0-fixed-r2 M3 T309：后台迁移 worker（独立子进程、加锁幂等、标记最新零写、写 receipt/版本标记）。
import { resolveDataDir } from "./paths.mjs";
import { auditLog } from "./audit.mjs";
import { runMigrationRuntime } from "./migration-runtime.mjs";

const argv = process.argv.slice(2);
const argOf = (name, def = "") => {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith("--") ? argv[i + 1] : def;
};
const dataDir = resolveDataDir(argOf("data-dir", ""));
const projectDir = argOf("project", process.cwd());
const reason = argOf("reason", "background-worker");
const agentArg = argOf("agent", (/startup-hook|opencode|plugin/i.test(reason) ? "opencode" : /cli/i.test(reason) ? "cli" : "gui"));
const force = argv.includes("--force");
let out = { ok: false, skipped: true, error: "" };
try {
  const r = await runMigrationRuntime({ dataDir, projectDir, apply: true, force, reason });
  if (r && r.ok !== false) {
    const res = r.result || {};
    out = {
      ...r,
      skipped: r.skipped === true || res.skipped === true,
      renamed: Number(res.renamed) || 0,
      versioned: Number(res.versioned) || 0,
      normalized: Number(res.normalized) || 0,
    };
    if (r.ran === true) {
      auditLog(dataDir, {
        type: "project.migrate",
        action: "auto",
        agent: agentArg,
        ok: true,
        count: out.renamed + out.versioned,
        detail: "stores=1 projectName=" + out.renamed + " runtime=" + out.versioned + " normalized=" + out.normalized + " worker=subprocess reason=" + reason,
      });
    }
  } else {
    out = { ok: false, skipped: false, error: String((r && r.error) || "migration-failed"), ...r };
  }
} catch (e) {
  out = { ok: false, skipped: false, error: String((e && e.message) || e) };
}
process.stdout.write(JSON.stringify(out) + "\n");
process.exit(out.ok ? 0 : 1);
