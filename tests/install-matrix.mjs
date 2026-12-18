// 1.5.3：安装清单/文件一致性。
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [join(here, "..", "tools", "check-install-matrix.mjs")], { encoding: "utf8" });
console.log(r.stdout.trim());
if (r.status !== 0) process.exit(1);
console.log("INSTALL MATRIX OK");
