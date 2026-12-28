// Author: Ansel · Chen
// 1.6.0-fixed-r2 T101：Skill 标识精确扫描（排除核心插件/包名/历史日志；输出路径/行/token/分类）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".git", "node_modules", ".test-sandbox", "runtime", "models", "output", "backup", "backups"]);
const EXTS = new Set([".md", ".txt", ".json", ".mjs", ".js", ".cjs", ".ts", ".tsx", ".yml", ".yaml", ".toml", ".ps1", ".sh", ".cmd", ".bat", ".rs", ".html", ".css", ".xml"]);
const RETIRED_NAME = ["local", "memory"].join("-");
const PATTERNS = [
  { token: "skills/" + RETIRED_NAME, re: new RegExp("skills[/\\\\]" + RETIRED_NAME, "g") },
  { token: RETIRED_NAME + "/SKILL", re: new RegExp(RETIRED_NAME + "[/\\\\]SKILL", "g") },
  { token: '"' + RETIRED_NAME + '"', re: new RegExp('["\']' + RETIRED_NAME + '["\']', "g") },
];

function classify(rel, line, token) {
  const p = rel.replace(/\\/g, "/");
  if (p.startsWith("history/")) return "historical-archive";
  if (p.startsWith("logs/") || p.startsWith("output/")) return "log-or-output-historical";
  if (p.startsWith("docs/")) return "policy-reference";
  if (p === "tools/scan-skill-tokens.mjs") return "scanner-self";
  if (p === "package.json") return "excluded-core-package-keyword";
  if (p.startsWith("tests/") && /!\s*[a-zA-Z]|!idxHasLine|!existsSync|不含|不写|not\s|负向|已移出|removed/i.test(line)) return "negative-fixture";
  if (/local-memory\.ts/.test(line) || /agent-local-memory/.test(line)) return "excluded-core-file-or-package";
  if (token.startsWith("skills/") || token.includes("/SKILL")) return "active-skill-residue";
  return "excluded-core-plugin-name";
}

export function scanSkillTokens(root) {
  const base = path.resolve(String(root || path.join(path.dirname(fileURLToPath(import.meta.url)), "..")));
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(base, abs).replace(/\\/g, "/");
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || rel === "docs" || rel === "backups") continue;
        walk(abs);
        continue;
      }
      if (!ent.isFile() || !EXTS.has(path.extname(ent.name).toLowerCase())) continue;
      let text = "";
      try { text = fs.readFileSync(abs, "utf8"); } catch { continue; }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        for (const pat of PATTERNS) {
          pat.re.lastIndex = 0;
          if (!pat.re.test(lines[i])) continue;
          hits.push({ path: rel, line: i + 1, token: pat.token, category: classify(rel, lines[i], pat.token) });
        }
      }
    }
  };
  walk(base);
  const counts = {};
  for (const h of hits) counts[h.category] = (counts[h.category] || 0) + 1;
  const activeResidue = hits.filter((h) => h.category === "active-skill-residue");
  const skillsDir = path.join(base, "skills");
  const presentSkills = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : [];
  const checks = {
    retiredSkillDirAbsent: !fs.existsSync(path.join(skillsDir, RETIRED_NAME)),
    journalSkillPresent: fs.existsSync(path.join(skillsDir, "agent-local-memory-journal", "SKILL.md")),
    corePluginEntryPresent: fs.existsSync(path.join(base, "local-memory.ts")),
    activeResidueZero: activeResidue.length === 0,
  };
  return { ok: checks.retiredSkillDirAbsent && checks.journalSkillPresent && checks.corePluginEntryPresent && checks.activeResidueZero, root: base, counts, hits, checks, presentSkills };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const rootArg = args.find((a) => !a.startsWith("--")) || "";
  const r = scanSkillTokens(rootArg || undefined);
  if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    console.log("SCAN-SKILL-TOKENS ok=" + r.ok + " hits=" + r.hits.length + " counts=" + JSON.stringify(r.counts));
    for (const h of r.hits) console.log(`  ${h.category}  ${h.path}:${h.line}  ${h.token}`);
    console.log("checks=" + JSON.stringify(r.checks) + " skills=" + r.presentSkills.join(","));
  }
  process.exit(r.ok ? 0 : 1);
}
