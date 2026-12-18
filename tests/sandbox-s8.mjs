// 1.5.3：S8 跨机/旧数据迁移沙盘（复用 cross-machine）。
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [join(here, "cross-machine.mjs")], { encoding: "utf8" });
console.log(r.stdout.trim());
if (r.status === 77) {
  console.log("SANDBOX S8 SKIPPED");
  process.exit(77);
}
if (r.status !== 0) process.exit(1);
console.log("SANDBOX S8 OK");
