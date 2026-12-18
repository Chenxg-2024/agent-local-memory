// 项目识别：子目录向上找根标记；无标记保持原目录
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, projectIdOf, detectProjectRoot } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const root = mkdtempSync(join(tmpdir(), "am-root-"));
writeFileSync(join(root, "package.json"), '{"name":"x"}', "utf8");
const sub = join(root, "src", "deep");
mkdirSync(sub, { recursive: true });
const dataDir = mkdtempSync(join(tmpdir(), "am-root-data-"));

check("detectProjectRoot 找到 package.json 根", detectProjectRoot(sub) === root, detectProjectRoot(sub));
const mem = openMemory({ projectDir: sub, dataDir });
check("子目录映射到项目根", mem.projectDir === root, mem.projectDir);
check("项目 id 与根一致", mem.pid === projectIdOf(root), mem.pid + " vs " + projectIdOf(root));

const plain = mkdtempSync(join(tmpdir(), "am-plain-"));
const sub2 = join(plain, "a", "b");
mkdirSync(sub2, { recursive: true });
const mem2 = openMemory({ projectDir: sub2, dataDir });
check("无标记保持原目录", mem2.projectDir === sub2, mem2.projectDir);

mem.flush();
mem2.flush();
console.log(fail === 0 ? "\nPROJECT ROOT OK" : "\nPROJECT ROOT FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);