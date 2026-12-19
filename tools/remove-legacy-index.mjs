// 清理记忆库的 legacy 索引目录 index/（早期版本产物，1.4.7 全代码无读写方）。
// 安全前提：purge-test-pollution.mjs 已把 index/ 整体备份进 backups/pre-cleanup-<时间戳>/，这里只删库内副本。
// 用法：node tools/remove-legacy-index.mjs [--data-dir <dir>]
import { existsSync, rmSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const i = argv.indexOf("--data-dir");
const dataDir = i >= 0 && argv[i + 1] ? argv[i + 1] : join(homedir(), ".agent-memory");
const dir = join(dataDir, "memory.shard", "index");

if (!existsSync(dir)) {
  console.log("无 index/ 目录（已清理或从未生成）");
  process.exit(0);
}
const backupsRoot = join(dataDir, "backups");
const backed = readdirSync(backupsRoot).some((d) => d.startsWith("pre-cleanup-") && existsSync(join(backupsRoot, d, "index")));
if (!backed) {
  console.error("中止：没有 pre-cleanup-* 备份包含 index/，拒绝删除。");
  process.exit(1);
}
const files = [];
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name));
    else files.push(join(d, e.name));
  }
};
walk(dir);
rmSync(dir, { recursive: true, force: true });
console.log(`已删除 legacy index/：${files.length} 个文件（备份保留在 backups/pre-cleanup-*）`);
