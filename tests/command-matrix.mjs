// 1.5.3：命令/参数/README 一致性。
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [join(here, "..", "tools", "check-command-matrix.mjs")], { encoding: "utf8" });
console.log(r.stdout.trim());
if (r.status !== 0) process.exit(1);
console.log("COMMAND MATRIX OK");
