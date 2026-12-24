// 1.5.9：文档/运行时/包一致性检查（四类故障 + 合法历史）。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConsistency } from "../engine/consistency.mjs";

let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

const base = mkdtempSync(join(tmpdir(), "am-consistency-"));
const docs = join(base, "docs");
const w = (rel, text) => {
  const p = join(base, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text, "utf8");
};
const writeBase = (version = "1.5.9") => {
  w("project-meta.json", JSON.stringify({ version }, null, 2));
  w("package.json", JSON.stringify({ name: "demo", version }, null, 2));
  w("tools/install-manifest.json", JSON.stringify({ version }, null, 2));
  w("docs/README.md", "# demo " + version + "\n\n支持 memory mcp 与 glm_wait(timeoutSec)。\n");
  w("docs/BLUEPRINT.md", "# demo " + version + " 计划\n");
  w("docs/CHANGELOG.md", "## " + version + "（2026-12-14）\n\n- init\n");
  w("skills/agent-local-memory-journal/SKILL.md", "---\nname: demo\nversion: " + version + "\n---\n# demo\n");
  w("docs/consistency.json", JSON.stringify({
    schema: 1,
    docs: ["README.md", "BLUEPRINT.md", "CHANGELOG.md"],
    commands: ["memory mcp"],
    mcpTools: ["glm_wait"],
    docsCoverage: { "README.md": ["memory mcp", "glm_wait"], "BLUEPRINT.md": ["demo"] },
    toolSignatures: { glm_wait: ["timeoutSec"] },
    packageDocsExceptions: [{ glob: "REVIEW-*.md", reason: "review later", addedIn: "1.5.9", reviewedBy: "review" }],
    historyCheck: ["OLD-*.md"],
  }, null, 2));
};

try {
  writeBase();
  let r = runConsistency(base);
  check("合法项目 PASS", r.ok === true, JSON.stringify(r.failed));
  w("package.json", JSON.stringify({ name: "demo", version: "1.5.8" }, null, 2));
  r = runConsistency(base);
  check("版本不一致 FAIL", r.ok === false && r.failed.some((x) => x.name.includes("package.json")), JSON.stringify(r.failed.map((x) => x.name)));
  writeBase();
  w("docs/README.md", "# demo 1.5.9\n");
  r = runConsistency(base);
  check("版本一致但 README 缺工具 FAIL", r.ok === false && r.failed.some((x) => x.name.includes("glm_wait")), JSON.stringify(r.failed.map((x) => x.name)));
  writeBase();
  w("docs/README.md", "# demo 1.5.9\n\n支持 glm_wait。\n");
  r = runConsistency(base);
  check("工具提及但缺参数 FAIL", r.ok === false && r.failed.some((x) => x.name.includes("工具参数 glm_wait")), JSON.stringify(r.failed.map((x) => x.name)));
  writeBase();
  w("docs/OLD-0.8.8.md", "# old 0.8.8\n");
  r = runConsistency(base);
  check("旧文档未标历史 FAIL", r.ok === false && r.failed.some((x) => x.name.includes("历史文档标记")), JSON.stringify(r.failed.map((x) => x.name)));
  w("docs/OLD-0.8.8.md", "# [历史归档] old 0.8.8\n");
  r = runConsistency(base);
  check("旧文档标历史 PASS", r.ok === true, JSON.stringify(r.failed));
  writeBase();
  w("docs/consistency.json", JSON.stringify({ ...JSON.parse(readFileSync(join(docs, "consistency.json"), "utf8")), packageDocsExceptions: ["REVIEW-*.md"] }, null, 2));
  r = runConsistency(base);
  check("裸字符串例外 FAIL", r.ok === false && r.failed.some((x) => x.name.includes("例外治理")), JSON.stringify(r.failed.map((x) => x.name)));
} finally {
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}

console.log(fail ? "\nCONSISTENCY FAIL " + fail : "\nCONSISTENCY OK");
process.exit(fail ? 1 : 0);
