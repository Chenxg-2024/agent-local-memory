// 1.5.2：一键回滚。从 ~/.config/agent-local-memory/backups/runtime-<ts>/ 恢复运行时。
// 只做文件恢复与校验；不删除备份，不动数据目录 ~/.agent-memory。
import { existsSync, readdirSync, readFileSync, cpSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export function backupsRoot(home = homedir()) {
  return join(home, ".config", "agent-local-memory", "backups");
}

export function defaultRuntime(home = homedir()) {
  return join(home, ".config", "opencode", "plugins", "agent-local-memory");
}

function readMeta(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "project-meta.json"), "utf8"));
  } catch {
    return {};
  }
}

export function listRuntimeBackups(home = homedir()) {
  const root = backupsRoot(home);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^runtime-/.test(e.name))
    .map((e) => {
      const dir = join(root, e.name);
      const meta = readMeta(dir);
      const hasMeta = existsSync(join(dir, "project-meta.json"));
      const hasEntry = existsSync(join(dir, "local-memory.ts"));
      return {
        name: e.name,
        path: dir,
        version: String(meta.version || ""),
        mtime: statSync(dir).mtimeMs,
        valid: hasMeta && hasEntry,
        reason: hasMeta && hasEntry ? "" : [!hasMeta ? "缺 project-meta.json" : "", !hasEntry ? "缺 local-memory.ts" : ""].filter(Boolean).join("、"),
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

export function rollbackRuntime({ home = homedir(), backup = "", runtime = "" } = {}) {
  const list = listRuntimeBackups(home);
  const target = backup
    ? list.find((b) => b.name === backup || b.path === backup)
    : list.find((b) => b.valid);
  if (!target) return { ok: false, error: "未找到可用备份（需要 runtime-* 且含 project-meta.json/local-memory.ts）" };
  if (!target.valid) return { ok: false, error: "备份不完整：" + target.name };
  const rt = runtime || defaultRuntime(home);
  if (!existsSync(rt)) return { ok: false, error: "运行时目录不存在：" + rt };
  cpSync(target.path, rt, { recursive: true, force: true });
  const meta = readMeta(rt);
  return { ok: true, backup: target.name, runtime: rt, version: String(meta.version || "") };
}
