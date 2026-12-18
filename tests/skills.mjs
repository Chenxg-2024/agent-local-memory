// skill 管理：list/install/priority/index/disable/enable
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSkills, installSkill, setPriority, disableSkill, enableSkill, rebuildIndex } from "../engine/skills.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const home = mkdtempSync(join(tmpdir(), "am-skill-home-"));
const piRoot = join(home, ".pi", "agent", "skills");
const codexRoot = join(home, ".codex", "skills");
mkdirSync(piRoot, { recursive: true });
mkdirSync(codexRoot, { recursive: true });
const roots = [
  { host: "pi", root: piRoot },
  { host: "codex", root: codexRoot },
];

const src = join(home, "draft");
mkdirSync(src, { recursive: true });
writeFileSync(join(src, "SKILL.md"), "---\nname: test-skill\ndescription: test skill for manager\n---\n\n# test\n", "utf8");

const inst = installSkill(src, { roots, category: "productivity" });
check("安装到两个宿主", inst.targets.length === 2, JSON.stringify(inst.targets));
check("文件已落盘", existsSync(join(piRoot, "productivity", "test-skill", "SKILL.md")), "");

const list1 = listSkills({ roots });
check("list 找到两个宿主的 skill", list1.length === 2 && list1.every((s) => s.name === "test-skill"), JSON.stringify(list1.map((s) => [s.host, s.name])));

const pr = setPriority("test-skill", 7, { roots });
check("priority 写入", pr.updated === 2 && listSkills({ roots })[0].priority === 7, JSON.stringify(pr));

const idx = rebuildIndex({ roots, dataDir: join(home, ".agent-memory") });
check("索引生成", existsSync(idx.path) && idx.skills === 2, JSON.stringify(idx));

const dis = disableSkill("test-skill", { roots });
check("disable 移到 _archive", dis.moved.length === 2 && listSkills({ roots }).length === 0, JSON.stringify(dis.moved));

const en = enableSkill("test-skill", { roots });
check("enable 从 _archive 恢复", en.restored.length === 2 && listSkills({ roots }).length === 2, JSON.stringify(en.restored));

const evilSrc = join(home, "evil-draft");
mkdirSync(evilSrc, { recursive: true });
writeFileSync(join(evilSrc, "SKILL.md"), "---\nname: ../../escape\ndescription: traversal\n---\n\n# evil\n", "utf8");
const evil = installSkill(evilSrc, { roots, category: "../../escape" });
const escaped = join(home, "escape");
check("installSkill 阻止路径穿越", !existsSync(escaped) && evil.targets.every((p) => p.startsWith(piRoot) || p.startsWith(codexRoot)), JSON.stringify(evil.targets));

console.log(fail === 0 ? "\nSKILLS OK" : "\nSKILLS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);